// C04 可信人工授权（方案 §3.4）：审批/恢复等动作的宿主权威决定账。
// 设计要点：
// - 人工上下文的真实性由进程私有标记（WeakSet 对象身份）证明，模型/调用方自报的 channel:'human'
//   字符串字段不是授权证明；伪造 human 对象（裸对象/序列化往返克隆）一律拒收。
// - 可信通道：mode 'local-cli'（生产）要求操作员终端显式声明 AUDIT2_HUMAN_CHANNEL=local-cli——
//   agent 宿主进程及其派生子进程不携带该声明，故生产 agent 无法铸出生产级上下文；无声明报
//   HUMAN_CHANNEL_UNAVAILABLE，不得退回默认批准。mode 'test' 产出 testOnly 上下文，只许写入带
//   .synthetic-run 标记的合成 run（记录时拒 + 查询时复核双层）。
// - 授权查询只认 {decisionId} 引用：核动作/目标指纹/提议指纹/未撤销/可信 actor；调用者自带
//   approved 字段不替代查询（形状不符即 INVALID_REF）。
// - 账本为追加式哈希链 JSONL（prevHash/recordHash），损坏/篡改 fail-closed（LEDGER_CORRUPT），
//   不静默跳过、不默认批准。
// 已知边界（如实记录）：进程私有标记挡得住模型工具调用层的伪造；同机同用户的任意代码执行
// （如 agent 经 bash 起 node -e 直接 import 本模块）靠 guard 的审批面写保护 + 环境声明缺失 +
// 执行隔离闸收敛，根治需 OS 级身份隔离——环境欠缺在 C04 open-items 如实登记。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

export const HUMAN_LEDGER_FILE = "human-authorizations.jsonl";
export const SYNTHETIC_RUN_MARKER = ".synthetic-run";
export const HUMAN_CHANNEL_ENV = "AUDIT2_HUMAN_CHANNEL";

const GENESIS = "0".repeat(64);
const sha256 = (s) => createHash("sha256").update(String(s), "utf-8").digest("hex");
const sortKeys = (v) =>
  Array.isArray(v) ? v.map(sortKeys)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]))
      : v;
const canonical = (v) => JSON.stringify(sortKeys(v));

/** 授权目标指纹：调用侧与记录侧必须用同一实现（禁止各算各的） */
export const hashAuthorizationTarget = (target) => sha256(String(target));

export class HumanAuthError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new HumanAuthError(code, message); };

const TRUSTED_CHANNELS = new WeakSet();
const TRUSTED_CONTEXTS = new WeakSet();

export const isSyntheticRun = (runDir) => existsSync(join(runDir, SYNTHETIC_RUN_MARKER));

/**
 * 打开可信人工通道（仅宿主已认证人工入口可调用）：
 * mode 'local-cli'（生产，须操作员终端环境声明）| 'test'（合成，产出 testOnly 上下文）。
 * 通道对象本身即能力证明（进程私有标记）；context({evidence}) 铸逐次决定的人工上下文。
 */
export function openTrustedHumanChannel({ mode, actor } = {}) {
  if (typeof actor !== "string" || !actor.trim()) fail("HUMAN_CHANNEL_ARGS", "actor 必填（可信人工通道必须登记操作员身份）");
  if (mode !== "test" && mode !== "local-cli") fail("HUMAN_CHANNEL_ARGS", `未知通道模式：${mode ?? "缺省"}`);
  if (mode === "local-cli" && process.env[HUMAN_CHANNEL_ENV] !== "local-cli")
    fail("HUMAN_CHANNEL_UNAVAILABLE", `本进程无可信人工通道（local-cli 需操作员终端显式声明 ${HUMAN_CHANNEL_ENV}=local-cli）；没有可信通道不得退回默认批准`);
  const channel = {
    mode, actor, testOnly: mode === "test",
    context: ({ evidence } = {}) => {
      const ctx = { channel: "human", actor, testOnly: channel.testOnly, evidence: String(evidence ?? ""), at: new Date().toISOString() };
      TRUSTED_CONTEXTS.add(ctx);
      return ctx;
    },
  };
  TRUSTED_CHANNELS.add(channel);
  return channel;
}

const ledgerPath = (runDir) => join(runDir, HUMAN_LEDGER_FILE);

/** 读账本并验哈希链；不存在 = 空账；损坏/篡改抛 LEDGER_CORRUPT（fail-closed） */
function readLedger(runDir) {
  const file = ledgerPath(runDir);
  let raw;
  try { raw = readFileSync(file, "utf-8"); } catch (e) {
    if (e.code === "ENOENT") return { records: [], lastHash: GENESIS };
    fail("LEDGER_CORRUPT", `授权账本不可读（fail-closed）：${e.message}`);
  }
  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length);
  const records = [];
  let prev = GENESIS;
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { fail("LEDGER_CORRUPT", "授权账本含不可解析行（fail-closed，不静默跳过）"); }
    if (!rec || rec.schemaVersion !== 1 || rec.prevHash !== prev) fail("LEDGER_CORRUPT", "授权账本哈希链断裂（prevHash 不符）");
    const { recordHash, ...body } = rec;
    if (typeof recordHash !== "string" || recordHash !== sha256(canonical(body))) fail("LEDGER_CORRUPT", "授权账本记录指纹不符（篡改痕迹）");
    records.push(rec);
    prev = recordHash;
  }
  return { records, lastHash: prev };
}

function appendRecord(runDir, body) {
  const { lastHash } = readLedger(runDir); // 坏账拒绝继续追加
  const rec = { ...body, prevHash: lastHash };
  const recordHash = sha256(canonical(rec));
  mkdirSync(runDir, { recursive: true });
  appendFileSync(ledgerPath(runDir), JSON.stringify({ ...rec, recordHash }) + "\n", "utf-8");
  const back = readLedger(runDir);
  if (back.records[back.records.length - 1]?.recordHash !== recordHash) fail("LEDGER_CORRUPT", "追加后回读校验失败（账本尾部与写入不符）");
  return { record: rec, recordHash };
}

/**
 * 记录可信人工决定（仅宿主已认证人工入口）：绑定 动作×目标×提议指纹。
 * 伪造 humanContext 抛 HUMAN_CONTEXT_UNTRUSTED；testOnly 写生产 run 抛 TEST_ONLY_IN_PRODUCTION。
 */
export function recordTrustedDecision({ runDir, action, target, proposalHash, decision, humanContext } = {}) {
  if (typeof runDir !== "string" || !runDir.trim()) fail("HUMAN_AUTH_ARGS", "runDir 必填");
  if (typeof action !== "string" || !action.trim()) fail("HUMAN_AUTH_ARGS", "action 必填");
  if (typeof target !== "string" || !target.trim()) fail("HUMAN_AUTH_ARGS", "target 必填");
  if (!/^[0-9a-f]{64}$/.test(String(proposalHash))) fail("HUMAN_AUTH_ARGS", "proposalHash 必须是 sha256 十六进制（64 字符）——批准必须绑定具体提议版本");
  if (decision !== "approved" && decision !== "rejected") fail("HUMAN_AUTH_ARGS", "decision 必须是 approved/rejected");
  if (!TRUSTED_CONTEXTS.has(humanContext))
    fail("HUMAN_CONTEXT_UNTRUSTED", "humanContext 非可信通道签发：人工上下文只能由 openTrustedHumanChannel 的 context() 在本进程铸出，自报 channel='human' 不是授权证明");
  if (humanContext.testOnly && !isSyntheticRun(runDir))
    fail("TEST_ONLY_IN_PRODUCTION", "合成（testOnly）决定不得写入生产 run（无 .synthetic-run 标记）");
  const { record, recordHash } = appendRecord(runDir, {
    schemaVersion: 1, type: "decision", decisionId: `DEC-${randomUUID()}`, at: new Date().toISOString(),
    action, target, targetHash: hashAuthorizationTarget(target), proposalHash: String(proposalHash),
    decision, actor: humanContext.actor, channel: "human", testOnly: humanContext.testOnly === true,
    evidence: humanContext.evidence ?? "",
  });
  return { ok: true, decisionId: record.decisionId, recordHash };
}

/** 撤销已记录决定（追加 revoke 记录；同样要求可信人工上下文） */
export function revokeTrustedDecision({ runDir, decisionId, humanContext, reason } = {}) {
  if (typeof runDir !== "string" || !runDir.trim()) fail("HUMAN_AUTH_ARGS", "runDir 必填");
  if (typeof decisionId !== "string" || !decisionId.trim()) fail("HUMAN_AUTH_ARGS", "decisionId 必填");
  if (!TRUSTED_CONTEXTS.has(humanContext)) fail("HUMAN_CONTEXT_UNTRUSTED", "humanContext 非可信通道签发");
  if (humanContext.testOnly && !isSyntheticRun(runDir)) fail("TEST_ONLY_IN_PRODUCTION", "合成（testOnly）撤销不得写入生产 run");
  const { records } = readLedger(runDir);
  if (!records.some((r) => r.type === "decision" && r.decisionId === decisionId))
    return { ok: false, code: "AUTHORIZATION_NOT_FOUND", reason: `决定 ${decisionId} 不存在` };
  const { recordHash } = appendRecord(runDir, {
    schemaVersion: 1, type: "revoke", decisionId, at: new Date().toISOString(),
    actor: humanContext.actor, channel: "human", testOnly: humanContext.testOnly === true, reason: String(reason ?? ""),
  });
  return { ok: true, recordHash };
}

/**
 * 查询宿主权威授权记录（消费侧唯一合法验证路径）：
 * authorizationRef 仅是 {decisionId}；核 动作/目标指纹/提议指纹/未撤销/可信 actor/testOnly 边界。
 * 任何不符返回 {ok:false, code, reason}——不退回默认批准。
 */
export function requireTrustedDecision({ runDir, authorizationRef, action, targetHash, proposalHash } = {}) {
  if (typeof runDir !== "string" || !runDir.trim()) return { ok: false, code: "INVALID_ARGS", reason: "runDir 必填" };
  if (!authorizationRef || typeof authorizationRef !== "object" || Array.isArray(authorizationRef)
    || typeof authorizationRef.decisionId !== "string" || !authorizationRef.decisionId.trim()
    || Object.keys(authorizationRef).some((k) => k !== "decisionId"))
    return { ok: false, code: "INVALID_REF", reason: "authorizationRef 仅是 {decisionId}（调用者自带 approved 字段不替代宿主权威查询）" };
  if (typeof action !== "string" || !action.trim()) return { ok: false, code: "INVALID_ARGS", reason: "action 必填" };
  if (!/^[0-9a-f]{64}$/.test(String(proposalHash))) return { ok: false, code: "INVALID_ARGS", reason: "proposalHash 必须是 sha256 十六进制（64 字符）" };
  if (targetHash !== undefined && !/^[0-9a-f]{64}$/.test(String(targetHash))) return { ok: false, code: "INVALID_ARGS", reason: "targetHash 必须是 sha256 十六进制（64 字符）" };
  let ledger;
  try { ledger = readLedger(runDir); } catch (e) { return { ok: false, code: e.code ?? "LEDGER_CORRUPT", reason: e.message }; }
  const rec = ledger.records.find((r) => r.type === "decision" && r.decisionId === authorizationRef.decisionId);
  if (!rec) return { ok: false, code: "AUTHORIZATION_NOT_FOUND", reason: `授权记录 ${authorizationRef.decisionId} 不存在（无默认批准）` };
  if (rec.decision !== "approved") return { ok: false, code: "DECISION_NOT_APPROVED", reason: `决定为 ${rec.decision}，不构成批准` };
  if (ledger.records.some((r) => r.type === "revoke" && r.decisionId === rec.decisionId))
    return { ok: false, code: "AUTHORIZATION_REVOKED", reason: `决定 ${rec.decisionId} 已撤销` };
  if (rec.action !== action) return { ok: false, code: "ACTION_MISMATCH", reason: `跨动作拒收：记录=${rec.action}，请求=${action}` };
  if (targetHash !== undefined && rec.targetHash !== targetHash) return { ok: false, code: "TARGET_MISMATCH", reason: "目标指纹不符（跨目标拒收）" };
  if (rec.proposalHash !== String(proposalHash)) return { ok: false, code: "PROPOSAL_HASH_MISMATCH", reason: "提议版本指纹不符（旧 hash 授权拒收）：批准只绑定被批准的那一版" };
  if (rec.testOnly && !isSyntheticRun(runDir)) return { ok: false, code: "TEST_ONLY_IN_PRODUCTION", reason: "合成（testOnly）决定不得进生产（无 .synthetic-run 标记）" };
  return { ok: true, decision: { decisionId: rec.decisionId, action: rec.action, target: rec.target, actor: rec.actor, channel: rec.channel, testOnly: rec.testOnly, at: rec.at } };
}
