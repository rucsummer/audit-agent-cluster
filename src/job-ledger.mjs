// 任务权威 job ledger + 事件 outbox（v0.8.25 P1 flow-v2；C02/C03/C04/C05、G01/G02/G06/G07）
// 为什么需要它：flow-v2 要求"受理先持久登记再派发、同号同参复用、同号异参拒绝、输入版本过期拒旧、
// 拒绝/排队须给原因"（方案 §6.2），且运行库权威记执行状态、业务台账权威记事实（§8 两权威分离）。
// 形态：runDir 下 append-only JSONL（jobs.jsonl / events.jsonl），状态=全量重放（单 run 量级小，
// 重放足够）；每条变更带 operationId，半提交（落盘未关单）靠重放时容忍坏尾行恢复（G01/G06）。
// 边界：JSONL 不做跨文件事务——跨业务文件与运行库的对账由调用方按 operationId 核（方案 §8），
// 本模块只保证自身可重放；并发提交的同机争用靠 read-replay-append 顺序执行（单进程内串行）。
import { readFileSync, appendFileSync, existsSync, renameSync, writeFileSync, mkdirSync, openSync, fsyncSync, writeSync, closeSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";

export const JOBS_FILE = "jobs.jsonl";
export const EVENTS_FILE = "events.jsonl";

export const JOB_STATUS = ["received", "queued", "running", "done", "failed", "blocked", "quarantined", "cancelled"];

const jobsPath = (runDir) => join(runDir, JOBS_FILE);
const eventsPath = (runDir) => join(runDir, EVENTS_FILE);

// 文件级 sha（输入身份）：同号异参判定的依据（C03）
export const inputHash = (input) =>
  createHash("sha256").update(typeof input === "string" ? input : JSON.stringify(input ?? null)).digest("hex").slice(0, 16);

/** gap①：逻辑任务族前缀＝jobId 去掉尾部哈希段（及恢复轮 -rN 后缀）保留到末个冒号。
 *  如 flow2-s3:exec:P10-U1:0e349c68[-r1] → flow2-s3:exec:P10-U1:（尾冒号定界，P10-U1 不误匹配 P10-U10）；
 *  flow2-s4:rework:DR-XXXX:<hash> → flow2-s4:rework:DR-XXXX:。供 resume 重派前按逻辑任务收尸哈希漂移 running 孤儿。 */
export const orphanFamilyOf = (jobId) => {
  const base = String(jobId).replace(/-r\d+$/, "");
  const i = base.lastIndexOf(":");
  return i > 0 ? base.slice(0, i + 1) : null;
};
/** 重放 jobs.jsonl → Map<jobId, job>。坏尾行（崩溃半提交）跳过——按未消费处理（G01）。 */
export function readJobs(runDir) {
  const map = new Map();
  const versions = {};
  if (!existsSync(jobsPath(runDir))) return { jobs: map, versions };
  const lines = readFileSync(jobsPath(runDir), "utf-8").split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; } // 坏行按未消费
    if (rec.op === "version" && rec.key) versions[rec.key] = rec.version;
    if (rec.op !== "job" || !rec.job?.jobId) continue;
    const prev = map.get(rec.job.jobId);
    // 首写生效 + 同 attempt 单调更新：已 done 的 job 不被旧状态覆盖（迟到旧回执不覆盖新状态，D04 同口径）。
    // C05 例外：attemptId 递增的记录是显式新 attempt（beginAttempt 重排队），权威高于状态单调；
    // attemptId 不增而状态回退的仍是迟到旧回执，拒。
    const recAttempt = rec.job.attemptId ?? 1;
    const prevAttempt = prev?.attemptId ?? 1;
    if (prev && recAttempt <= prevAttempt && rank(prev.status) > rank(rec.job.status)) continue;
    map.set(rec.job.jobId, rec.job);
  }
  return { jobs: map, versions };
}
const rank = (s) => JOB_STATUS.indexOf(s);

/** 同号同参判定用规范化：只比"任务定义"字段，不比运行时字段（status/receipts 等） */
const specOf = (j) => JSON.stringify({
  agent: j.agent, action: j.action ?? null, inputHash: j.inputHash,
  inputKey: j.inputKey ?? null, inputVersion: j.inputVersion ?? null,
  outputClaim: j.outputClaim ?? null, deps: j.deps ?? [], acceptance: j.acceptance ?? [], budget: j.budget ?? null,
});

function appendLine(runDir, file, obj) {
  appendFileSync(join(runDir, file), JSON.stringify(obj) + "\n", "utf-8");
}

/** 登记输入材料版本（调用方在材料更新时 bump；submit 据此刻判"输入版本过期拒旧"，C05） */
export function bumpInputVersion(runDir, key, version, { now = Date.now(), operationId } = {}) {
  appendLine(runDir, JOBS_FILE, { op: "version", key, version, at: new Date(now).toISOString(), operationId });
  return { ok: true };
}

/** 受理（C02 先落账再返回；C03 同号同参复用/异参拒；C05 依赖/版本/占用/并发）。spec 见函数体解构。 */
export function submitJob(runDir, spec, { now = Date.now(), operationId = `op-${now}-${Math.random().toString(36).slice(2, 8)}` } = {}) {
  const { jobs, versions } = readJobs(runDir);
  const jobId = spec.jobId;
  if (!jobId) return { ok: false, reason: "缺 jobId" };
  const iHash = inputHash(spec.input);
  const existing = jobs.get(jobId);
  if (existing) {
    if (specOf(existing) === specOf({ ...spec, inputHash: iHash })) {
      return { ok: true, job: existing, reused: true }; // 同号同参 → 复用受理，不重复执行（C03）
    }
    return { ok: false, reason: `同号异参拒绝：jobId=${jobId} 已受理且任务定义不同（先 release 或换新号）` };
  }
  // C05：输入版本过期拒旧
  if (spec.inputKey && spec.inputVersion != null && versions[spec.inputKey] != null && spec.inputVersion < versions[spec.inputKey]) {
    return { ok: false, reason: `输入版本过期：${spec.inputKey} 当前 v${versions[spec.inputKey]}，请求带 v${spec.inputVersion}，拒旧请求` };
  }
  // C05：输出占用——活任务中同 outputClaim 不同 jobId 即占用
  if (spec.outputClaim) {
    for (const j of jobs.values()) {
      if (j.jobId !== jobId && j.outputClaim === spec.outputClaim && ["received", "queued", "running"].includes(j.status)) {
        return { ok: false, reason: `输出被占用：${spec.outputClaim} 由 ${j.jobId}（${j.status}）持有` };
      }
    }
  }
  // C05：依赖检查 + 并发满排队
  let status = "received";
  let blockReason;
  const depFails = (spec.deps ?? []).filter((d) => jobs.get(d)?.status === "failed");
  const depOpen = (spec.deps ?? []).filter((d) => jobs.get(d)?.status !== "done");
  if (depFails.length) { status = "blocked"; blockReason = `依赖失败：${depFails.join(",")}`; }
  else if (depOpen.length) { status = "queued"; blockReason = `依赖未完成：${depOpen.join(",")}`; }
  else {
    const maxConc = spec.maxConcurrent ?? 6;
    const running = [...jobs.values()].filter((j) => j.status === "running").length;
    if (running >= maxConc) { status = "queued"; blockReason = `并发已满（${running}/${maxConc}）`; }
  }
  // C05：可重放 payload 先落盘再落账行（账行永不引用不存在的 payload；崩溃窗口只留孤儿文件，无害）
  const payload = persistPayload(runDir, jobId, 1, spec);
  if (!payload.ok) return payload;
  const at = new Date(now).toISOString();
  const job = {
    jobId, stableNo: jobs.size + 1, agent: spec.agent, action: spec.action ?? null,
    inputHash: iHash, inputKey: spec.inputKey ?? null, inputVersion: spec.inputVersion ?? null,
    outputClaim: spec.outputClaim ?? null, deps: spec.deps ?? [], acceptance: spec.acceptance ?? [],
    budget: spec.budget ?? null, status, blockReason,
    generation: spec.generation ?? null, operationId,
    // C05 §3.2 attempt 字段：attemptId 宿主递增；requestId=jobId+attemptId 稳定生成，同 attempt 重启不变
    attemptId: 1, requestId: requestIdOf(jobId, 1),
    payloadHash: payload.payloadHash, payloadRef: payload.payloadRef,
    holderGeneration: spec.holderGeneration ?? spec.generation ?? null,
    resultRef: null, resultHash: null, consumedOperationId: null, reconcileState: null, formatCorrections: 0,
    attempts: [{ attemptId: 1, requestId: requestIdOf(jobId, 1), parentAttemptId: null, kind: "initial", status: "created", at }],
    receipts: [], createdAt: at, updatedAt: at,
  };
  appendLine(runDir, JOBS_FILE, { op: "job", job, at: job.createdAt });
  return { ok: true, job, reused: false };
}

/** 状态迁移（单调：rank 只增不减；旧状态迟到不覆盖新状态）。
 *  终态规则：failed → done/cancelled/blocked 不可逆（须新 jobId 重派）；done → failed 在代码上合法，
 *  供人工补偿降级（completion-contract demoteJob）与"done 但产物缺失"作废换号使用，不改历史回执。
 *  expectedStatus（可选）：乐观并发——当前状态不等于期望值说明已被别处落定，本次不落账（先落者为准）。 */
export function transitionJob(runDir, jobId, to, { operationId, reason, receipt, expectedStatus, now = Date.now() } = {}) {
  const { jobs } = readJobs(runDir);
  const cur = jobs.get(jobId);
  if (!cur) return { ok: false, reason: `未知 jobId=${jobId}` };
  if (!JOB_STATUS.includes(to)) return { ok: false, reason: `非法状态 ${to}` };
  if (expectedStatus && cur.status !== expectedStatus)
    return { ok: false, code: "LEDGER_STALE", reason: `并发写冲突：${jobId} 期望 ${expectedStatus}、实际 ${cur.status}——本次回执不落账（以先落者为准）` };
  if (cur.status === to) return { ok: true, job: cur, reused: true }; // 同状态重复迁移 = 幂等（重放不翻倍）
  if (rank(to) < rank(cur.status)) return { ok: false, reason: `状态回退拒绝：${cur.status} → ${to}（旧回执不覆盖新状态）` };
  if (to === "done" && cur.status === "failed") return { ok: false, reason: "failed 不可逆 → done（须新 jobId 重派）" };
  const job = { ...cur, status: to, updatedAt: new Date(now).toISOString() };
  if (reason !== undefined) job.failReason = reason;
  if (to === "running" || to === "received") delete job.blockReason;
  if (receipt) job.receipts = [...cur.receipts, { ...receipt, at: new Date(now).toISOString() }];
  appendLine(runDir, JOBS_FILE, { op: "job", job, at: job.updatedAt, operationId });
  return { ok: true, job };
}

export function getJob(runDir, jobId) { return readJobs(runDir).jobs.get(jobId) ?? null; }

/** 验收只消费完成时保存的输入/结果绑定；旧账缺字段不能靠验收证据补造。 */
export function readBoundJobResult(runDir, evidence, agent) {
  const job = getJob(runDir, evidence?.jobId);
  const rc = job?.receipts?.findLast((r) => r.gate === "dispatch" && r.status === "done");
  if (job?.status !== "done" || job.agent !== agent || !rc || rc.jobId !== job.jobId ||
      !evidence.inputHash || job.inputHash !== evidence.inputHash || rc.inputHash !== job.inputHash ||
      !/^[a-f0-9]{64}$/.test(rc.resultHash ?? "") || rc.resultHash !== evidence.resultHash ||
      !rc.snapshot || rc.snapshot !== evidence.snapshot || rc.snapshotFp !== evidence.snapshotFp || rc.snapshotFp !== rc.resultHash) {
    throw new Error("实际完成任务的输入/结果/快照绑定缺失或失配");
  }
  const text = readFileSync(rc.snapshot, "utf-8");
  if (createHash("sha256").update(text).digest("hex") !== rc.resultHash) throw new Error("完成任务快照内容失配");
  return text;
}

export function listJobs(runDir, { status } = {}) {
  const all = [...readJobs(runDir).jobs.values()];
  return status ? all.filter((j) => j.status === status) : all;
}

/** 可供执行的排队任务：依赖全 done 且并发未满（C05 的放行判定） */
export function readyJobs(runDir, { maxConcurrent = 6 } = {}) {
  const { jobs } = readJobs(runDir);
  const running = [...jobs.values()].filter((j) => j.status === "running").length;
  const room = Math.max(maxConcurrent - running, 0);
  return [...jobs.values()]
    .filter((j) => j.status === "queued" && (j.deps ?? []).every((d) => jobs.get(d)?.status === "done"))
    .slice(0, room);
}

/** 完整结果入口（C04）：受理 + 全部迁移 + 回执 + 失败原因——摘要不得当唯一验收证据 */
export function resultOf(runDir, jobId) {
  const j = getJob(runDir, jobId);
  if (!j) return null;
  return { jobId: j.jobId, status: j.status, agent: j.agent, operationId: j.operationId, receipts: j.receipts, failReason: j.failReason, outputClaim: j.outputClaim, updatedAt: j.updatedAt };
}

/** 事件 outbox（G02）：eventId 去重（重复投递只记一次），pos 单调，断线按位置补收 */
export function appendEvent(runDir, { eventId, type, jobId, data }, { now = Date.now() } = {}) {
  const events = readEvents(runDir);
  const dup = events.find((e) => e.eventId === eventId);
  if (dup) return { ok: true, event: dup, reused: true };
  const event = { pos: events.length + 1, eventId, type, jobId, at: new Date(now).toISOString(), ...(data ? { data } : {}) };
  appendLine(runDir, EVENTS_FILE, event);
  return { ok: true, event, reused: false };
}

export function readEvents(runDir, { afterPos = 0 } = {}) {
  if (!existsSync(eventsPath(runDir))) return [];
  const out = [];
  for (const line of readFileSync(eventsPath(runDir), "utf-8").split(/\r?\n/).filter(Boolean)) {
    try { const e = JSON.parse(line); if (e.pos > afterPos) out.push(e); } catch { /* 坏尾行跳过 */ }
  }
  return out;
}

/** 当前输入版本查询（pi-ctl submit 前对账用） */
export function inputVersion(runDir, key) {
  return readJobs(runDir).versions[key] ?? null;
}

// ---------------------------------------------------------------- C05 §3.2 attempt / payload / 消费
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const canonicalInput = (input) => (typeof input === "string" ? input : JSON.stringify(input ?? null));

/** requestId=jobId+attemptId 稳定生成：同 attempt 崩溃重启不变（宿主持久幂等锚靠它命中同一锚） */
export const requestIdOf = (jobId, attemptId) => `${jobId}@${attemptId}`;

/** payload 文件名：jobId 可含 ":" 等 Windows 非法字符（flow2-s4:merge:main:...），清洗后才落盘；
 *  清洗有信息损失时附 jobId 短哈希防碰撞，并限长（MAX_PATH）。 */
export function payloadFileName(jobId, attemptId) {
  const safe = String(jobId).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").slice(0, 80);
  const suffix = safe === jobId ? "" : `-${sha256(String(jobId)).slice(0, 8)}`;
  return `${safe}${suffix}-${attemptId}.json`;
}

/** 原子写（tmp→fsync→rename）：payload/结果文件是崩溃恢复依据，禁半截文件 */
function writeFileAtomic(abs, content) {
  const tmp = `${abs}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try { writeSync(fd, content, "utf-8"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, abs);
}

/** payload 落账：默认把 spec.input 全文写入 runDir/payloads/<jobId>-<attemptId>.json；
 *  调用方也可给 spec.payloadRef（不可变 payload 文件），但必须解析在该 run 工作区内。 */
function persistPayload(runDir, jobId, attemptId, spec) {
  if (spec.payloadRef != null) {
    const abs = resolve(String(spec.payloadRef));
    if (!abs.startsWith(resolve(runDir) + sep)) return { ok: false, reason: `payloadRef 越界：${spec.payloadRef} 不在该 run 工作区内（${runDir}）` };
    if (!existsSync(abs)) return { ok: false, reason: `payloadRef 不存在：${abs}` };
    const raw = readFileSync(abs, "utf-8");
    let input = raw;
    try { const p = JSON.parse(raw); if (p && p.input !== undefined) input = p.input; } catch { /* 裸文本 payload */ }
    return { ok: true, payloadRef: abs, payloadHash: sha256(canonicalInput(input)) };
  }
  const dir = join(runDir, "payloads");
  mkdirSync(dir, { recursive: true });
  const abs = resolve(dir, payloadFileName(jobId, attemptId));
  const input = spec.input ?? "";
  writeFileAtomic(abs, JSON.stringify({ jobId, attemptId, requestId: requestIdOf(jobId, attemptId), input }, null, 1));
  return { ok: true, payloadRef: abs, payloadHash: sha256(canonicalInput(input)) };
}

/** 读回可重放输入。旧账（只有 inputHash 无 payload）→ LEGACY_PAYLOAD_MISSING：不凭 hash 或模型猜原任务。 */
export function readJobPayload(runDir, job) {
  if (!job) return { ok: false, code: "JOB_NOT_FOUND", reason: "未知任务" };
  if (!job.payloadRef || !job.payloadHash) {
    return { ok: false, code: "LEGACY_PAYLOAD_MISSING", reason: `任务 ${job.jobId} 只有 inputHash 无 payload（旧账）：不凭 hash 或模型猜原任务，须人工按原来源重投` };
  }
  const abs = resolve(runDir, String(job.payloadRef));
  if (!abs.startsWith(resolve(runDir) + sep)) return { ok: false, code: "PAYLOAD_PATH_ESCAPE", reason: `payloadRef 越出 run 工作区：${job.payloadRef}` };
  if (!existsSync(abs)) return { ok: false, code: "PAYLOAD_MISSING", reason: `payload 文件丢失：${abs}` };
  const raw = readFileSync(abs, "utf-8");
  let input = raw;
  try { const p = JSON.parse(raw); if (p && p.input !== undefined) input = p.input; } catch { /* 裸文本 */ }
  if (sha256(canonicalInput(input)) !== job.payloadHash) return { ok: false, code: "PAYLOAD_HASH_MISMATCH", reason: `payload 内容与落账 hash 失配：${abs}` };
  return { ok: true, input, payloadRef: abs, payloadHash: job.payloadHash };
}

/** 追加回执（receiptId 幂等：重放不翻倍）。用于 dispatch 前落提交绑定等对账写。 */
export function appendJobReceipt(runDir, jobId, receipt, { now = Date.now(), operationId } = {}) {
  const cur = getJob(runDir, jobId);
  if (!cur) return { ok: false, reason: `未知 jobId=${jobId}` };
  if (receipt?.receiptId && cur.receipts.some((r) => r.receiptId === receipt.receiptId)) return { ok: true, job: cur, reused: true };
  const job = { ...cur, receipts: [...cur.receipts, { ...receipt, at: new Date(now).toISOString() }], updatedAt: new Date(now).toISOString() };
  appendLine(runDir, JOBS_FILE, { op: "job", job, at: job.updatedAt, operationId });
  return { ok: true, job, reused: false };
}

/** 字段级补丁（reconcileState / formatCorrections 等运行字段；状态迁移仍走 transitionJob） */
export function patchJob(runDir, jobId, fields, { now = Date.now(), operationId } = {}) {
  const cur = getJob(runDir, jobId);
  if (!cur) return { ok: false, reason: `未知 jobId=${jobId}` };
  const job = { ...cur, ...fields, updatedAt: new Date(now).toISOString() };
  appendLine(runDir, JOBS_FILE, { op: "job", job, at: job.updatedAt, operationId });
  return { ok: true, job };
}

/** 显式另建下一 attempt（临时失败/格式更正）：保留逻辑 jobId 与 parentAttemptId，不覆盖历史。
 *  这是"状态回退"的唯一合法例外：job 回 queued 等下一 attempt 派发——新 attempt 是显式动作，不是迟到旧回执。 */
export function beginAttempt(runDir, jobId, { now = Date.now(), operationId, kind = "exec-retry", reason } = {}) {
  const cur = getJob(runDir, jobId);
  if (!cur) return { ok: false, reason: `未知 jobId=${jobId}` };
  if (["done", "cancelled"].includes(cur.status)) return { ok: false, reason: `终态 ${cur.status} 不可再开 attempt` };
  const src = readJobPayload(runDir, cur);
  if (!src.ok) return { ok: false, code: src.code, reason: src.reason };
  const parentAttemptId = cur.attemptId ?? null;
  const attemptId = (parentAttemptId ?? 0) + 1;
  const requestId = requestIdOf(jobId, attemptId);
  const abs = resolve(runDir, "payloads", payloadFileName(jobId, attemptId));
  mkdirSync(join(runDir, "payloads"), { recursive: true });
  writeFileAtomic(abs, JSON.stringify({ jobId, attemptId, requestId, input: src.input }, null, 1));
  const at = new Date(now).toISOString();
  const attempt = { attemptId, requestId, parentAttemptId, kind, reason: reason ?? null, status: "created", at };
  const job = {
    ...cur, attemptId, requestId, payloadRef: abs,
    attempts: [...(cur.attempts ?? []), attempt],
    status: "queued", reconcileState: null,
    resultRef: null, resultHash: null, consumedOperationId: null,
    updatedAt: at,
  };
  delete job.blockReason;
  appendLine(runDir, JOBS_FILE, { op: "job", job, at, operationId });
  return { ok: true, job };
}

/** 结果已落本地（崩溃点③之前的状态）：attempt 级登记 resultRef+resultHash，consume 尚未发生 */
export function markResultSaved(runDir, jobId, { attemptId, resultRef, resultHash, now = Date.now(), operationId } = {}) {
  const cur = getJob(runDir, jobId);
  if (!cur) return { ok: false, reason: `未知 jobId=${jobId}` };
  if (attemptId !== cur.attemptId) return { ok: false, reason: `迟到的旧 attempt ${attemptId} 结果（当前 attempt ${cur.attemptId}），拒收` };
  if (cur.resultRef === resultRef && cur.resultHash === resultHash) return { ok: true, job: cur, reused: true };
  const job = {
    ...cur, resultRef, resultHash,
    attempts: (cur.attempts ?? []).map((a) => (a.attemptId === attemptId ? { ...a, status: "result_saved" } : a)),
    updatedAt: new Date(now).toISOString(),
  };
  appendLine(runDir, JOBS_FILE, { op: "job", job, at: job.updatedAt, operationId });
  return { ok: true, job };
}

/** 业务消费（同一权威提交）：resultRef/resultHash/consumedOperationId/回执/状态 done 一条账行落齐。
 *  consumedOperationId（默认 consume:<jobId>:<attemptId>）幂等：重放消费是无操作，不重复写账。 */
export function markConsumed(runDir, jobId, { attemptId, resultRef, resultHash, consumedOperationId, receipt, now = Date.now(), operationId } = {}) {
  const cur = getJob(runDir, jobId);
  if (!cur) return { ok: false, reason: `未知 jobId=${jobId}` };
  const op = consumedOperationId ?? `consume:${jobId}:${attemptId}`;
  if (cur.consumedOperationId === op && cur.status === "done") return { ok: true, job: cur, reused: true };
  if (attemptId !== cur.attemptId) return { ok: false, reason: `迟到旧 attempt ${attemptId} 的消费（当前 ${cur.attemptId}），拒收` };
  const at = new Date(now).toISOString();
  const rc = { gate: "dispatch", status: "done", jobId, inputHash: cur.inputHash, resultHash, snapshot: resultRef, snapshotFp: resultHash, attemptId, requestId: cur.requestId, ...(receipt ?? {}) };
  const job = {
    ...cur, status: "done", resultRef, resultHash, consumedOperationId: op, reconcileState: null,
    receipts: [...cur.receipts, { ...rc, at }],
    attempts: (cur.attempts ?? []).map((a) => (a.attemptId === attemptId ? { ...a, status: "consumed", endedAt: at } : a)),
    updatedAt: at,
  };
  delete job.blockReason;
  appendLine(runDir, JOBS_FILE, { op: "job", job, at, operationId });
  return { ok: true, job };
}

/** attempt 终局（failed/cancelled）：attempt 保留终态；terminalStatus 给定时逻辑 job 同落终态。 */
export function markAttemptEnd(runDir, jobId, { attemptId, status, reason, terminalStatus, now = Date.now(), operationId } = {}) {
  const cur = getJob(runDir, jobId);
  if (!cur) return { ok: false, reason: `未知 jobId=${jobId}` };
  const at = new Date(now).toISOString();
  const job = { ...cur, updatedAt: at };
  job.attempts = (cur.attempts ?? []).map((a) => (a.attemptId === attemptId ? { ...a, status, reason: reason ?? null, endedAt: at } : a));
  if (terminalStatus) {
    job.status = terminalStatus;
    if (reason !== undefined) job.failReason = reason;
  }
  appendLine(runDir, JOBS_FILE, { op: "job", job, at, operationId });
  return { ok: true, job };
}
