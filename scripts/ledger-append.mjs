#!/usr/bin/env node
// hypothesis_ledger.jsonl 追加工具（2026-11-08 用户裁定：schema 定死，进 ledger 前过闸，不合规拒绝写入）。
// 各 lane 黑板工序一律用本工具追加（替代裸 bash 追加），schema 校验不过即拒。
// A5（2026-12-07 正确性整改）收敛到受控追加入口：
// - 同 msg_id 同内容幂等（重复追加不翻倍）；同 msg_id 异内容拒绝（防撞号偷换）。
// - 去重检查与追加在同一单写者临界区（锁文件互斥，不是"先读后写"裸奔）。
// - 证否条目强制带 falsification（排除依据＋检索范围，与现役黑板契约/check_ledger.py 同字段同口径）；
//   status_change 含 supported 的条目强制带非空 evidence_refs（无据不宣称成立）。
// - 只追加：覆盖/截断/替换不在本工具语义内（write/edit 整文件覆盖由 guard 拦）。
// 用法：node scripts/ledger-append.mjs --project-root <项目根> --entry '<JSON>'  （或 --file <含JSON的文件>）
import { readFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

const LEDGER_REL = join("project_profile", "hypothesis_ledger.jsonl");

// 各条目类型的 schema（必填字段 + 类型要求）。公共：author/type/suspicion_id/msg_id/timestamp/claim。
const SCHEMAS = {
  "提出": { require: ["author", "type", "suspicion_id", "msg_id", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "推理": { require: ["author", "type", "suspicion_id", "msg_id", "parent_msg", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "验证尝试": { require: ["author", "type", "suspicion_id", "msg_id", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "验证": { require: ["author", "type", "suspicion_id", "msg_id", "timestamp", "claim"], optional: ["parent_msg", "evidence_refs", "handoff", "status_change"] },
  "移交": { require: ["author", "type", "suspicion_id", "msg_id", "parent_msg", "timestamp", "segment", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "收口": { require: ["author", "type", "suspicion_id", "msg_id", "parent_msg", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "证否": { require: ["author", "type", "suspicion_id", "msg_id", "parent_msg", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
};

const ALLOWED_TYPES = Object.keys(SCHEMAS);

/** 校验条目。返回 { ok, reason }。 */
export function validateLedgerEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, reason: "条目非对象" };
  const t = entry.type;
  if (!ALLOWED_TYPES.includes(t)) return { ok: false, reason: `type 非法：${t}（允许：${ALLOWED_TYPES.join("/")}）` };
  const schema = SCHEMAS[t];
  for (const k of schema.require) {
    const v = entry[k];
    if (v === undefined || v === null || String(v).trim() === "") return { ok: false, reason: `缺必填字段 ${k}（type=${t}）` };
  }
  if (typeof entry.msg_id !== "string" || !entry.msg_id.trim()) return { ok: false, reason: "msg_id 须为非空字符串" };
  if (!/^\d{4}-\d{2}-\d{2}T/.test(String(entry.timestamp))) return { ok: false, reason: "timestamp 须为 ISO 时间" };
  // R3：对齐现役黑板契约（设计_疑点黑板与推理账本.md §3 / check_ledger.py / 各岗位契约）——
  // type=证否 必填 falsification（排除依据＋检索范围，同字段同口径）；不混用 S3 核查回执的 exclusion/searchScope schema。
  if (t === "证否") {
    if (!String(entry.falsification ?? "").trim()) return { ok: false, reason: "证否条目缺 falsification（排除依据＋检索范围必填——为什么不算问题、查了哪些地方/多少记录；无排除依据不得证否）" };
  }
  // R3：msg_id 纪律与共享检查工具同口径——H-<疑点id>-<三位以上序号>，前缀必须等于 suspicion_id
  //（连续性在追加临界区内核：首见 001、不跳号不重号）。
  const mid = String(entry.msg_id);
  const m = mid.match(/^(H-[A-Za-z0-9]+)-(\d{3,})$/);
  if (!m) return { ok: false, reason: `msg_id 风格违规：${mid}（应为 H-<疑点id>-<三位序号>，与 check_ledger.py 同口径）` };
  if (m[1] !== String(entry.suspicion_id)) return { ok: false, reason: `msg_id 前缀与 suspicion_id 不一致：${mid} vs ${entry.suspicion_id}` };
  // A5：supported 结论强制证据引用（无据不宣称成立）
  const sc = String(entry.status_change ?? "");
  if (/supported|证实|成立/.test(sc)) {
    const refs = entry.evidence_refs;
    if (!Array.isArray(refs) || !refs.length || refs.some((r) => !String(r ?? "").trim()))
      return { ok: false, reason: "supported/证实类状态变更须带非空 evidence_refs（无据不宣称成立）" };
  }
  return { ok: true };
}

// A5：内容指纹（规范化序列化——键序无关同一内容同指纹）
const contentFp = (entry) => {
  const norm = (v) => Array.isArray(v) ? v.map(norm) : (v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])])) : v);
  return createHash("sha256").update(JSON.stringify(norm(entry))).digest("hex");
};

/** 读既有条目（判 msg_id 幂等用；坏行跳过不拦——账本容错既有口径） */
const readLedgerEntries = (p) => {
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf-8").split(/\r?\n/).filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
};

/** 单写者临界区：锁文件互斥（wx 独占创建，已存在即他写者持锁；退避重试至超时）。
 *  覆盖本进程并发与跨进程并发（各 lane 经 bash 起独立进程追加）。超时拒写（不裸奔）。
 *  R3：持锁进程崩溃恢复——锁内容 {pid,at}；持锁 pid 已死且过宽限期才回收 stale 锁，
 *  活进程持有的锁绝不删（pid 存活探测 EPERM 也算活）；空/坏锁文件按 mtime 宽限期判定。 */
export function withLedgerLock(projectRoot, fn, { timeoutMs = 10_000, staleGraceMs = 2_000 } = {}) {
  const lockPath = join(projectRoot, LEDGER_REL + ".lock");
  mkdirSync(dirname(lockPath), { recursive: true });
  const t0 = Date.now();
  for (;;) {
    try {
      const fd = openSync2(lockPath, "wx"); // wx 独占创建：已存在即他写者持锁（EEXIST）
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); // 崩溃恢复凭据：谁持锁、何时起
        return fn();
      } finally { closeSync2(fd); rmSync(lockPath, { force: true }); }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (tryReapStaleLock(lockPath, staleGraceMs)) continue; // 持锁者已死＝回收重试；活锁不动
      if (Date.now() - t0 > timeoutMs) throw new Error(`账本写锁超时（${timeoutMs}ms）：他写者持锁未释——拒绝绕过互斥裸写`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // 同步退避 50ms（本函数是同步工具链一环）
    }
  }
}
/** stale 锁回收：仅当持锁 pid 已死（或锁文件空/坏）且超过宽限期。活进程持有的锁一律不删。 */
function tryReapStaleLock(lockPath, graceMs) {
  let info = null;
  try { info = JSON.parse(readFileSync(lockPath, "utf-8")); } catch { /* 空/坏锁文件：按 mtime 判 */ }
  if (info?.pid) {
    let alive;
    try { process.kill(info.pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; } // EPERM＝进程在但无权限＝活
    if (alive) return false;
  }
  let born = info?.at;
  if (!born) { try { born = statSync(lockPath).mtimeMs; } catch { return true; } } // 锁已消失＝可重试创建
  if (Date.now() - born < graceMs) return false; // 宽限期：刚创建的锁（pid 尚未写入）不误回收
  rmSync(lockPath, { force: true });
  return true;
}
// 锁文件原子创建/关闭（openSync "wx"：存在即 EEXIST）
import { openSync as openSync2, closeSync as closeSync2, rmSync, writeSync, statSync } from "node:fs";

/** 追加（校验通过才写；同 msg_id 幂等：同内容 reused 不翻倍、异内容拒绝防撞号）。
 *  查重与追加在同一单写者临界区内（锁文件互斥）。返回 { ok, reason?, reused? }。 */
export function appendLedgerEntry(projectRoot, entry) {
  const v = validateLedgerEntry(entry);
  if (!v.ok) return { ok: false, reason: `schema 校验拒写：${v.reason}` };
  const p = join(projectRoot, LEDGER_REL);
  return withLedgerLock(projectRoot, () => {
    const entries = readLedgerEntries(p);
    const existing = entries.find((e) => e.msg_id === entry.msg_id);
    if (existing) {
      if (contentFp(existing) === contentFp(entry)) return { ok: true, reused: true, path: p }; // 同 msg_id 同内容：幂等不重写
      return { ok: false, reason: `msg_id 撞号异内容（${entry.msg_id}）：拒绝（防撞号偷换）——另起新 msg_id` }; // 同 msg_id 异内容：拒绝
    }
    // R3：序号连续性与 check_ledger.py 同口径——本疑点首见 001、后续递增不跳号（临界区内核，跨进程不漂移）
    const seq = Number(entry.msg_id.match(/-(\d{3,})$/)?.[1]);
    const expect = entries.filter((e) => e.suspicion_id === entry.suspicion_id).length + 1;
    if (seq !== expect) return { ok: false, reason: `msg_id 序号不连续：${entry.msg_id}（疑点 ${entry.suspicion_id} 下一序号应为 ${String(expect).padStart(3, "0")}，不跳号不重号）` };
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, JSON.stringify(entry) + "\n", "utf-8");
    return { ok: true, path: p, reused: false };
  });
}

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const projectRoot = arg(process.argv.slice(2), "project-root");
  const entryRaw = arg(process.argv.slice(2), "entry");
  const entryFile = arg(process.argv.slice(2), "file");
  if (!projectRoot) { console.error("缺 --project-root"); process.exit(2); }
  let entry;
  try {
    entry = JSON.parse(entryFile ? readFileSync(entryFile, "utf-8") : entryRaw);
  } catch (e) { console.error(`条目 JSON 解析失败：${e.message}`); process.exit(2); }
  const r = appendLedgerEntry(projectRoot, entry);
  if (!r.ok) { console.error(r.reason); process.exit(1); }
  console.log(JSON.stringify({ ok: true, reused: r.reused === true }));
}
