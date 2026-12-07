// C03 §3.1 权威事件提交器（单写者、链校验、flush 落盘）：
// 新运行的业务事实/包状态/批准/缺陷以 issue-events-v3.jsonl 为唯一权威；旧账文件只是可重建投影。
// 为什么追加+哈希链：事件即历史——任何改不动旧事件，篡改会在读取时断链 fail-closed。
// 崩溃语义：只有完整落盘（write+fsync 成功）的 commit 生效；半截尾行不生效、不删除、不静默重建，
// 读取时标 truncated 并保留坏片段字节数供修复。
// 幂等：operationId 为业务去重键——同 ID 同内容返回 duplicate，同 ID 异内容抛 CHANGE_OPERATION_CONFLICT。
import { appendFileSync, existsSync, mkdirSync, openSync, writeSync, fsyncSync, closeSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJSON } from "./artifact-snapshot.mjs"; // C01：递归键序稳定序列化（单一实现，不各算各的）

export const EVENTS_FILE = "issue-events-v3.jsonl";
export const BASE_FILE = "issue-base-v3.json";
export const LOCK_FILE = "issue-events-v3.lock";
export const EVENT_TYPES = ["register", "change", "package_transition", "review", "approval", "invalidate", "defect_register", "defect_transition"];
export const GENESIS_HASH = "0".repeat(64);

export class IssueEventError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new IssueEventError(code, `[${code}] ${message}`); };
const sha256 = (s) => createHash("sha256").update(String(s), "utf-8").digest("hex");
const pathOf = (runDir) => join(runDir, EVENTS_FILE);
const baseOf = (runDir) => join(runDir, BASE_FILE);

/** v3 模式判定：事件文件或迁移基座任一存在即 v3；两种写入规则不混跑（§3.1）。 */
export const isV3Run = (runDir) => existsSync(pathOf(runDir)) || existsSync(baseOf(runDir));

/**
 * 初始化 v3 模式。新 run：空事件文件（genesis）。迁移 run：由 issue-view.migrateRunToV3 写 base 后调用。
 * 已是 v3 拒绝（INIT_ALREADY_V3）——不覆盖任何既有事件。
 */
export function initIssueEvents({ runDir } = {}) {
  if (!runDir) fail("EVENTS_ARGS", "runDir 必填");
  if (isV3Run(runDir)) fail("INIT_ALREADY_V3", `${runDir} 已是 v3 模式（事件或基座文件存在）——不重复初始化`);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(pathOf(runDir), "", "utf-8");
  return { ok: true, file: pathOf(runDir) };
}

/** 事件指纹：schemaVersion/commitSeq/type/operationId/previousEventHash/payloadHash/payload/at 全进哈希。 */
const eventHashOf = (e) => sha256(canonicalJSON({
  schemaVersion: e.schemaVersion, commitSeq: e.commitSeq, type: e.type, operationId: e.operationId,
  previousEventHash: e.previousEventHash, payloadHash: e.payloadHash, payload: e.payload ?? null, payloadRef: e.payloadRef ?? null, at: e.at,
}));

/**
 * 读取事件账：链校验（commitSeq 连续 + previousEventHash 衔接 + eventHash 自洽）。
 * - 中段任何不符 → 抛 CHAIN_CORRUPT（fail-closed，不静默跳过）。
 * - 尾部半截行（不可解析/缺字段/哈希不符且位于最末）→ 不生效，返回 truncated:true + corruptTail（字节数），文件原样保留。
 * - 空账/缺文件 → 空事件集（headSeq=0，headHash=GENESIS）。
 */
export function readIssueEvents(runDir) {
  const file = pathOf(runDir);
  if (!existsSync(file)) return { events: [], headSeq: 0, headHash: GENESIS_HASH, truncated: false };
  const raw = readFileSync(file, "utf-8");
  const lines = raw.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop(); // 正常收尾换行不算截断
  const events = [];
  let prevHash = GENESIS_HASH;
  for (const [i, line] of lines.entries()) {
    const isLast = i === lines.length - 1;
    let ev = null;
    try { ev = JSON.parse(line); } catch { ev = null; }
    const badShape = !ev || ev.schemaVersion !== 1 || !EVENT_TYPES.includes(ev.type)
      || !Number.isSafeInteger(ev.commitSeq) || typeof ev.operationId !== "string" || !ev.operationId
      || typeof ev.previousEventHash !== "string" || typeof ev.payloadHash !== "string" || typeof ev.eventHash !== "string";
    if (badShape) {
      if (isLast) return { events, headSeq: events.at(-1)?.commitSeq ?? 0, headHash: prevHash, truncated: true, corruptTail: { line: i + 1, bytes: Buffer.byteLength(line), reason: "尾部事件不可解析/形态不全（崩溃半写）——不生效、待修复" } };
      fail("CHAIN_CORRUPT", `事件账第 ${i + 1} 行不可解析/形态不全且不在账尾（fail-closed，拒绝继续）`);
    }
    if (ev.commitSeq !== events.length + 1 || ev.previousEventHash !== prevHash || eventHashOf(ev) !== ev.eventHash) {
      if (isLast) return { events, headSeq: events.at(-1)?.commitSeq ?? 0, headHash: events.length ? events.at(-1).eventHash : GENESIS_HASH, truncated: true, corruptTail: { line: i + 1, bytes: Buffer.byteLength(line), reason: "尾部事件链/哈希不符（半截提交）——不生效、待修复" } };
      fail("CHAIN_CORRUPT", `事件账第 ${i + 1} 行链断裂（commitSeq=${ev.commitSeq} 应为 ${events.length + 1}，或 previousEventHash/eventHash 不符）`);
    }
    events.push(ev);
    prevHash = ev.eventHash;
  }
  return { events, headSeq: events.at(-1)?.commitSeq ?? 0, headHash: events.at(-1)?.eventHash ?? GENESIS_HASH, truncated: false };
}

/** 写锁持有者存活探测（同 control-context 停止短锁口径：ESRCH 才可接管清理） */
function lockHolderAlive(lockPath) {
  let raw;
  try { raw = readFileSync(lockPath, "utf-8"); } catch { return true; }
  try {
    const { pid } = JSON.parse(raw);
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (e) { return e.code === "ESRCH" ? false : true; }
}

/** 单写者短锁（wx 原子创建；活者持锁有限等待，死锁留痕接管）。 */
async function withLock(runDir, fn) {
  const lock = join(runDir, LOCK_FILE);
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") fail("EVENTS_LOCK_ERROR", `事件账写锁创建失败：${e.message}`);
      if (!lockHolderAlive(lock)) { try { unlinkSync(lock); } catch { /* 下轮重试 */ } continue; }
      if (Date.now() > deadline) fail("EVENTS_LOCK_BUSY", "事件账写锁争用（活写者持有）——单写者约束，不并发写账");
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try { return await fn(); }
  finally { try { unlinkSync(lock); } catch { /* 留痕待清理，不偷锁 */ } }
}

/** 同步版单写者锁（供同步调用方；与异步版同文件互斥口径）。 */
function withLockSync(runDir, fn) {
  const lock = join(runDir, LOCK_FILE);
  const spinUntil = Date.now() + 5000;
  for (;;) {
    try {
      writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") fail("EVENTS_LOCK_ERROR", `事件账写锁创建失败：${e.message}`);
      if (!lockHolderAlive(lock)) { try { unlinkSync(lock); } catch { /* 下轮重试 */ } continue; }
      if (Date.now() > spinUntil) fail("EVENTS_LOCK_BUSY", "事件账写锁争用（活写者持有）——单写者约束，不并发写账");
      // 同步忙等（锁粒度=一次追加，持锁时间为毫秒级）
      const end = Date.now() + 25;
      while (Date.now() < end) { /* spin */ }
    }
  }
  try { return fn(); }
  finally { try { unlinkSync(lock); } catch { /* 留痕待清理 */ } }
}

/**
 * 提交权威事件（同步单写者）：
 * → { duplicate:false, event } | { duplicate:true, event }（同 operationId 同内容幂等重放）
 * 抛 IssueEventError：CHANGE_OPERATION_CONFLICT（同 ID 异内容）/ CHAIN_CORRUPT（账已损坏，拒绝续写）/ EVENTS_ARGS。
 * 落盘：追加单行 + fsync——只有 flush 成功的 commit 生效。
 */
export function submitIssueEvent({ runDir, type, operationId, payload, payloadRef, at } = {}) {
  if (!runDir) fail("EVENTS_ARGS", "runDir 必填");
  if (!EVENT_TYPES.includes(type)) fail("EVENTS_ARGS", `未知事件类型：${type ?? "缺省"}（${EVENT_TYPES.join("/")}）`);
  if (typeof operationId !== "string" || !operationId.trim()) fail("EVENTS_ARGS", "operationId 必填（幂等去重键）");
  if (payload == null && payloadRef == null) fail("EVENTS_ARGS", "payload 或不可变 payloadRef 必居其一——不能只写「发生修改」无法回放");
  return withLockSync(runDir, () => {
    const { events, headSeq, headHash, truncated } = readIssueEvents(runDir); // 含链校验：坏账拒绝续写
    const payloadHash = sha256(canonicalJSON(payload ?? null)) + (payloadRef ? `|ref:${sha256(canonicalJSON(payloadRef))}` : "");
    const dup = events.find((e) => e.operationId === operationId);
    if (dup) {
      if (dup.type === type && dup.payloadHash === payloadHash) return { duplicate: true, event: dup };
      fail("CHANGE_OPERATION_CONFLICT", `operationId=${operationId} 已提交过不同内容（旧 ${dup.eventHash.slice(0, 12)}…）——同 ID 异内容拒绝，须用新 operationId`);
    }
    if (truncated) fail("CHAIN_CORRUPT", `事件账尾部有半截事件（第 ${events.length + 1} 行）——先修复/截除坏片段再提交，不在坏尾后续写`);
    const event = {
      schemaVersion: 1, commitSeq: headSeq + 1, type, operationId,
      previousEventHash: headHash, payloadHash,
      ...(payload != null ? { payload } : { payloadRef }),
      at: at ?? new Date().toISOString(),
    };
    event.eventHash = eventHashOf(event);
    const line = JSON.stringify(event) + "\n";
    mkdirSync(runDir, { recursive: true });
    const fd = openSync(pathOf(runDir), "a");
    try {
      writeSync(fd, line);
      fsyncSync(fd); // 真 flush：fsync 成功才算 commit 生效
    } finally { closeSync(fd); }
    return { duplicate: false, event };
  });
}

/** 追加原始行（仅测试/修复工具用；生产代码不得调） */
export function _appendRawLineForRepair(runDir, line) {
  mkdirSync(runDir, { recursive: true });
  appendFileSync(pathOf(runDir), line, "utf-8");
}
