// C10 完整计量、受控提速与复盘（方案 §14）：
// - recordTelemetry：事件账登记（eventId 幂等去重，重复上报不翻倍）；落 runDir/flow2-telemetry.jsonl 持久账（跨重启保留）。
// - summarizeTelemetry：按 模型/工具/Office/等待/重试/人审 六维分账；usage 只聚合 model 维——token 差分≠费用与工具耗时；
//   费用任一未知 → 该维 costUsd=null + costNote 原因（未接计费模型不估算、不填零）。
// - parseCacheKey/assertParseCacheable：相同资料版本只解析一次的键（内容 hash+方法/规则版本+期间+口径）；
//   批准/判断类值禁入解析缓存（专业复核独立回源，不缓存旧批准或旧判断）。
// - checkConcurrencyPlan：五维并发配置面只登记不强制；增加并发前必须确认唯一写者与不同输出路径。
// - registerModelDowngrade：降档判定式登记——同题质量退步即 reject，不执行降档本身。
// - dispatchRetrospective/onCaseComplete：收官后显式派复盘官——经 job-ledger 受理、payload 五件齐备、归口人必填；
//   候选规则与故障改进 outputClass=candidate，不直接入制度或生产规则。
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { submitJob } from "./job-ledger.mjs";

export const TELEMETRY_FILE = "flow2-telemetry.jsonl";
export const TELEMETRY_KINDS = ["model", "tool", "office", "wait", "retry", "human_review"];
// 专业复核/批准/判断独立回源（§14：不能缓存旧批准或旧判断）；extraction/parse/normalize 属解析结果可缓存。
export const CACHEABLE_VALUE_KINDS = ["extraction", "parse", "normalize"];
export const CONCURRENCY_DIMENSIONS = ["model", "dbWriter", "cpu", "jupyter", "office"];

const UNKNOWN_COST_NOTE = "费用未知：未接计费模型，token 差分≠费用（不估算、不填零）";

export class TelemetryError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new TelemetryError(code, message); };

const msOf = (v, field) => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") { const t = Date.parse(v); if (Number.isFinite(t)) return t; }
  fail("TELEMETRY_TIME_INVALID", `${field} 缺失或不可解析（须 epoch ms 或 ISO 时间）：${v}`);
};

function validateEvent(event) {
  if (!event || typeof event !== "object" || Array.isArray(event)) fail("TELEMETRY_EVENT_INVALID", "事件须为对象");
  if (typeof event.eventId !== "string" || !event.eventId.trim()) fail("TELEMETRY_EVENT_INVALID", "eventId 必填（去重口径锚）");
  if (!TELEMETRY_KINDS.includes(event.kind)) fail("TELEMETRY_KIND_UNKNOWN", `未知 kind=${event.kind}（六维：${TELEMETRY_KINDS.join("/")}）`);
  const start = msOf(event.start, "start");
  const end = msOf(event.end, "end");
  if (end < start) fail("TELEMETRY_TIME_INVALID", `end 早于 start（${event.start} → ${event.end}）：时间倒置不入账`);
  return { start, end };
}

/**
 * recordTelemetry({eventId,projectId,runId,jobId,attemptId,kind,start,end,usage,cost}, {runDir})
 * → {ok, deduped, ref?}
 * 有 runDir 时落持久账并幂等（同 eventId 已入账即 deduped 不重复追加）；无 runDir 只校验不存。
 */
export function recordTelemetry(event, { runDir } = {}) {
  const { start, end } = validateEvent(event);
  const rec = {
    eventId: event.eventId, projectId: event.projectId ?? null, runId: event.runId ?? null,
    jobId: event.jobId ?? null, attemptId: event.attemptId ?? null, kind: event.kind,
    start, end, durationMs: end - start,
    stage: event.stage ?? null, inputVersion: event.inputVersion ?? null, // 阶段/输入版本随事件（计量口径：job/attempt/阶段/输入版本四件套）
    start, end, durationMs: end - start,
    usage: event.usage ?? null, cost: event.cost ?? null,
    ...(event.note ? { note: event.note } : {}),
  };
  const existing = readTelemetryLog(runDir);
  if (existing.some((e) => e.eventId === rec.eventId)) return { ok: true, deduped: true, stored: false };
  mkdirSync(runDir, { recursive: true });
  appendFileSync(join(runDir, TELEMETRY_FILE), JSON.stringify(rec) + "\n", "utf-8");
  return { ok: true, deduped: false, stored: true, ref: TELEMETRY_FILE };
}

/** 读持久账（重放/重启视角：不持有内存态）。文件不存在 → []。坏行 fail-closed。 */
export function readTelemetryLog(runDir) {
  const p = join(runDir, TELEMETRY_FILE);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf-8").split("\n").filter((l) => l.trim()).map((l, i) => {
    try { return JSON.parse(l); } catch (e) { fail("TELEMETRY_LOG_CORRUPT", `${TELEMETRY_FILE} 第 ${i + 1} 行不可解析：${e.message}`); }
  });
}

const emptyUsage = () => ({ input: 0, output: 0, reasoning: 0 });
const emptyKind = () => ({ count: 0, durationMs: 0, usage: emptyUsage(), costUsd: 0, costNote: null, _costKnown: true });

/**
 * summarizeTelemetry(events) → { kinds: 六维分账, totals, duplicated }
 * 去重口径：eventId 唯一，重复只计第一次（不只看最后 assistant 回复——同 job 的多轮 model 事件 eventId 各异，全计）。
 * usage 只聚合 model 维；tool/office 等维的耗时是独立登记项，不从 token 推。
 */
export function summarizeTelemetry(events) {
  if (!Array.isArray(events)) fail("TELEMETRY_SUMMARY_ARGS", "events 须为数组");
  const kinds = Object.fromEntries(TELEMETRY_KINDS.map((k) => [k, emptyKind()]));
  const seen = new Set();
  let duplicated = 0;
  for (const raw of events) {
    const { start, end } = validateEvent(raw); // 汇总入口同口径校验：脏数据不静默进统计
    if (seen.has(raw.eventId)) { duplicated++; continue; }
    seen.add(raw.eventId);
    const k = kinds[raw.kind];
    k.count++;
    k.durationMs += end - start;
    if (raw.kind === "model" && raw.usage) { // usage 只归 model 维：token 差分≠工具耗时
      k.usage.input += raw.usage.input ?? 0;
      k.usage.output += raw.usage.output ?? 0;
      k.usage.reasoning += raw.usage.reasoning ?? 0;
    }
    if (raw.cost && typeof raw.cost.usd === "number" && Number.isFinite(raw.cost.usd)) k.costUsd += raw.cost.usd;
    else { k._costKnown = false; if (!k.costNote) k.costNote = raw.cost?.note ?? UNKNOWN_COST_NOTE; }
  }
  const totals = { events: seen.size, duplicated, durationMs: 0, tokens: emptyUsage(), costUsd: 0, costNote: null, _costKnown: true };
  for (const kind of TELEMETRY_KINDS) {
    const k = kinds[kind];
    totals.durationMs += k.durationMs;
    if (!k._costKnown) { totals._costKnown = false; if (!totals.costNote) totals.costNote = k.costNote; }
    else totals.costUsd += k.costUsd;
    if (!k._costKnown) k.costUsd = null; // 任一事件费用未知 → 该维费用 null（不半猜半算）
    delete k._costKnown;
    if (k.count === 0 && !k.costNote) { k.costUsd = null; k.costNote = "本维度无事件"; }
  }
  totals.tokens = kinds.model.usage; // 全案 token = model 维聚合（引用同一形态，消费方免拼）
  if (!totals._costKnown) totals.costUsd = null;
  delete totals._costKnown;
  return { kinds, totals };
}

/**
 * 解析缓存键：相同资料版本只解析一次。四件缺一直接拒——键不全的缓存比没有缓存更危险（错版本命中）。
 */
export function parseCacheKey({ contentHash, methodVersion, period, caliber } = {}) {
  const missing = [["contentHash", contentHash], ["methodVersion", methodVersion], ["period", period], ["caliber", caliber]]
    .filter(([, v]) => typeof v !== "string" || !v.trim()).map(([k]) => k);
  if (missing.length) fail("PARSE_CACHE_KEY_INCOMPLETE", `缓存键四件缺 ${missing.join("/")}：内容 hash+方法/规则版本+期间+口径缺一不可`);
  return `parse:${contentHash}:${methodVersion}:${period}:${caliber}`;
}

/** 解析缓存准入：只放行解析结果类；批准/判断/复核结论禁入（专业复核独立回源，不缓存旧批准或旧判断）。 */
export function assertParseCacheable({ valueKind } = {}) {
  if (!CACHEABLE_VALUE_KINDS.includes(valueKind))
    fail("CACHE_FORBIDDEN_KIND", `valueKind=${valueKind} 禁入解析缓存：只有 ${CACHEABLE_VALUE_KINDS.join("/")} 可缓存；批准与判断必须每次回源`);
  return { ok: true };
}

/**
 * 并发登记（只登记不强制；并发调控本身不归本模块）。
 * 增加并发的前置检查项：唯一写者已确认 + 不同输出路径已区分；缺一记 violation。
 */
export function checkConcurrencyPlan({ limits, changes = [] } = {}) {
  if (!limits || typeof limits !== "object") fail("CONCURRENCY_ARGS", "limits 必填（五维配置面）");
  const violations = [];
  const normLimits = {};
  for (const dim of CONCURRENCY_DIMENSIONS) {
    const v = limits[dim];
    if (!Number.isSafeInteger(v) || v < 1) violations.push(`limits.${dim} 缺失或非正整数（五维须全登记，当前=${v}）`);
    else normLimits[dim] = v;
  }
  for (const c of changes ?? []) {
    if (!CONCURRENCY_DIMENSIONS.includes(c.dimension)) { violations.push(`未知维度 ${c.dimension}（配置面只认 ${CONCURRENCY_DIMENSIONS.join("/")}）`); continue; }
    if (typeof c.from !== "number" || typeof c.to !== "number") { violations.push(`${c.dimension} 变更缺 from/to`); continue; }
    if (c.to > c.from) { // 增加并发才需前置确认；降并发不引入写冲突
      if (c.singleWriterConfirmed !== true) violations.push(`${c.dimension} ${c.from}→${c.to}：增加并发前未确认唯一写者`);
      if (c.distinctOutputPaths !== true) violations.push(`${c.dimension} ${c.from}→${c.to}：增加并发前未确认不同输出路径`);
    }
  }
  return { ok: violations.length === 0, limits: normLimits, violations };
}

/**
 * 模型降档判定式登记：同题质量不退步才允许采用；缺前后对照数据即拒登记。本函数只出判定，不执行降档。
 */
export function registerModelDowngrade({ from, to, task, qualityBaseline, qualityAfter, note } = {}) {
  if (!from || !to || !task) fail("DOWNGRADE_EVIDENCE_INCOMPLETE", "from/to/task 必填");
  const score = (q) => (q && typeof q.score === "number" && Number.isFinite(q.score) ? q.score : null);
  const before = score(qualityBaseline);
  const after = score(qualityAfter);
  if (before == null || after == null)
    fail("DOWNGRADE_EVIDENCE_INCOMPLETE", "同题前后质量对照数据缺失：降档声称无对照不登记（每个提速声称都要有同题前后数据和质量对照）");
  if (after < before)
    return { ok: true, verdict: "reject", reason: `同题质量退步（${before} → ${after}）：降档不得采用`, from, to, task, ...(note ? { note } : {}) };
  return { ok: true, verdict: "adopt", reason: `同题质量未退步（${before} → ${after}）：允许降档（判定式登记，执行归调度方）`, from, to, task, ...(note ? { note } : {}) };
}

// ── 收官复盘官派发 ──

export const RETRO_AGENT = "复盘官";
export const RETRO_CANDIDATE_DISCIPLINE = "候选规则与故障改进不直接入制度或生产规则：归口人接收验证后才可转化";
const RETRO_REQUIRED = ["execution", "defects", "refuted", "newFindings", "costSummary"];

/**
 * dispatchRetrospective(runDir, payload) → {ok, jobId?, reused?, reason?}
 * payload 五件：execution（本案执行）/defects（缺陷）/refuted（证否）/newFindings（新增发现）/costSummary（费用摘要）+ owner（归口人）。
 * 空数组/空对象是合法事实（本案无缺陷），缺键才是缺件。归口人必填：候选必须有人接收验证。
 * jobId=retro:<runId> 稳定：同案同参重复派发走 job-ledger 同号同参复用，不重复执行。
 */
export function dispatchRetrospective(runDir, payload = {}, { now } = {}) {
  if (!runDir) fail("RETRO_ARGS", "runDir 必填（复盘任务经 job-ledger 受理落账）");
  const missing = RETRO_REQUIRED.filter((k) => payload[k] === undefined || payload[k] === null);
  if (missing.length) return { ok: false, reason: `RETRO_PAYLOAD_INCOMPLETE：复盘输入缺 ${missing.join("/")}（执行/缺陷/证否/新增发现/费用摘要五件齐备才派，空是事实、缺是事故）` };
  if (typeof payload.owner !== "string" || !payload.owner.trim())
    return { ok: false, reason: "RETRO_OWNER_REQUIRED：归口人必填——候选规则和故障改进必须有人接收验证，不直接入制度或生产规则" };
  const runId = payload.runId ?? "unknown-run";
  const jobId = `retro:${runId}`;
  const spec = {
    jobId, agent: RETRO_AGENT, action: "case-retrospective",
    input: {
      projectId: payload.projectId ?? null, runId,
      execution: payload.execution, defects: payload.defects, refuted: payload.refuted,
      newFindings: payload.newFindings, costSummary: payload.costSummary,
      owner: payload.owner, outputClass: "candidate", discipline: RETRO_CANDIDATE_DISCIPLINE,
    },
    outputClaim: `retrospective:${runId}`,
    acceptance: ["候选规则逐条标注来源案例与证据", "故障改进含复现步骤与验证口径", "outputClass=candidate：归口人验证前不得入制度或生产规则"],
  };
  const r = submitJob(runDir, spec, { now });
  if (!r.ok) return { ok: false, reason: `复盘任务受理被拒：${r.reason}` };
  return { ok: true, jobId, reused: r.reused === true };
}

/**
 * 收官钩子（flow2-case case-complete 分支调用）：组装复盘 payload → 派发。
 * 派发失败不炸整案（收官已完成）：返回 ok:false 由调用方落事件+挂 pending。
 */
export function onCaseComplete({ runDir, state, result, deps = {}, now } = {}) {
  const telemetry = summarizeTelemetry(readTelemetryLog(runDir));
  const payload = {
    projectId: state?.projectId ?? null,
    runId: state?.runId ?? deps.runId ?? (runDir ? basename(runDir) : null), // 整案 state 无 runId 字段：兜底 runDir 基名，保同案 id 稳定
    execution: {
      history: state?.history ?? [],
      artifacts: state?.artifacts ?? {},
      telemetry,
      reportRevision: result?.reportRevision ?? null,
    },
    defects: deps.listOpenDefects?.(runDir) ?? state?.defects ?? [],
    refuted: state?.refuted ?? deps.refuted ?? [],
    newFindings: state?.newFindings ?? deps.newFindings ?? [],
    costSummary: { costUsd: telemetry.totals.costUsd, costNote: telemetry.totals.costNote, tokens: telemetry.totals.tokens, durationMs: telemetry.totals.durationMs },
    owner: deps.retrospectiveOwner ?? state?.retrospectiveOwner ?? null,
  };
  const dispatchFn = deps.dispatchRetrospective ?? ((rd, p, opts) => dispatchRetrospective(rd, p, opts));
  const r = dispatchFn(runDir, payload, { now });
  return { ...r, payload };
}

// ── 第 0 步计量接线（2026-12-07 正确性整改批）：执行入口的真实埋点 + 运行级汇总报告 ──
// 纪律：遥测是观察面不是业务闸——记录失败只告警，绝不阻断/改变业务路径（同 guardrails ③ 口径）。

/** best-effort 登记：遥测写坏不挡主线（fail-open 仅限观察面；业务账仍 fail-closed）。 */
export function noteTelemetry(event, { runDir } = {}) {
  if (!runDir) return { ok: false, skipped: true };
  try { return recordTelemetry(event, { runDir }); }
  catch (e) { console.warn(`[telemetry] 登记失败（不挡主线）：${String(e?.message ?? e).slice(0, 140)}`); return { ok: false, reason: String(e?.message ?? e) }; }
}

/** 阶段从 jobId 前缀派生（flow2-sN:* → SN；其余 → other），报告分阶段口径用。 */
export const stageOfJobId = (jobId) => {
  const m = /^flow2-(s\d)/i.exec(String(jobId ?? ""));
  return m ? m[1].toUpperCase() : "other";
};

const RATE_LIMIT_RE = /429|rate.?limit|too many request|限流/i;

/**
 * 派发计量单点（settleDispatch / S5 markConsumed 路径 / 各 dispatchJob 复用分支共用）：
 * 一次派发落两条事件——排队（受理→开跑）与模型（开跑→落定）；复用命中只落零时长 cache-hit 事件。
 * usage 在派发层不可取得（消息级 usage 由 guardrails ③ 落 budget-telemetry.jsonl，按 conversationId 对碰），
 * 此处 usage 恒 null 而不填零——未知不填零。
 */
export function recordDispatchTelemetry(runDir, { jobId, attemptId = null, createdAt = null, startedAt = null, end = null, ok = null, status = null, note = "", reused = false, usage = null } = {}) {
  if (!runDir || !jobId) return;
  const stage = stageOfJobId(jobId);
  const endMs = end ?? Date.now();
  if (reused) {
    noteTelemetry({ eventId: `cache:${jobId}${attemptId ? `@a${attemptId}` : ""}`, jobId, attemptId, kind: "model", stage, start: endMs, end: endMs, usage: null, note: `cache-hit（同号同参复用/快照恢复，零重派零双费）` }, { runDir });
    return;
  }
  if (createdAt != null && startedAt != null && Number.isFinite(Date.parse(createdAt)) && startedAt >= Date.parse(createdAt)) {
    noteTelemetry({ eventId: `queue:${jobId}${attemptId ? `@a${attemptId}` : ""}`, jobId, attemptId, kind: "wait", stage, start: Date.parse(createdAt), end: startedAt, note: "排队（受理→开跑）" }, { runDir });
  }
  if (startedAt != null && endMs >= startedAt) {
    const bits = [status ?? (ok === true ? "done" : ok === false ? "failed" : null), note].filter(Boolean);
    const text = bits.join("｜");
    noteTelemetry({
      eventId: `model:${jobId}${attemptId ? `@a${attemptId}` : ""}:${startedAt}`, jobId, attemptId, kind: "model", stage,
      start: startedAt, end: endMs, usage,
      note: `${RATE_LIMIT_RE.test(text) ? "429/限流｜" : ""}${text}`.replace(/｜$/, ""),
    }, { runDir });
  }
}

/** 预算遥测（guardrails ③ budget-telemetry.jsonl）聚合：usage 的真实来源。坏行跳过（观察面不 fail-closed）。 */
export function readBudgetTelemetry(runDir) {
  const p = join(runDir, "budget-telemetry.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf-8").split(/\r?\n/).filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/**
 * 运行级计量报告（A/B 对照与段决算用）：
 * - 六维分账（summarizeTelemetry）＋ 墙钟（首事件 start → 末事件 end）与累计工时（各事件 durationMs 求和）分列；
 * - 分阶段（jobId 前缀）、缓存命中（cache-hit 事件数）、重试（kind=retry，含重派原因）、失败（模型事件非 done）、
 *   429/限流计数、人审等待（kind=human_review）分别报告；
 * - usage 取自 budget-telemetry.jsonl（消息级真实差分）并标注口径：token 差分≠费用，费用未知不填零；
 * - 失败及恢复开销全部在账（retry/failed 事件不从统计剔除）。
 */
export function summarizeRunTelemetry(runDir) {
  const events = readTelemetryLog(runDir);
  const summary = summarizeTelemetry(events);
  const starts = events.map((e) => e.start), ends = events.map((e) => e.end);
  const wallMs = events.length ? Math.max(...ends) - Math.min(...starts) : 0;
  const workMs = events.reduce((s, e) => s + e.durationMs, 0); // 累计工时（并行段会大于墙钟，不相加原则只约束跨维费用）
  const byStage = {};
  for (const e of events) {
    const st = e.stage ?? stageOfJobId(e.jobId);
    byStage[st] ??= { count: 0, durationMs: 0 };
    byStage[st].count++; byStage[st].durationMs += e.durationMs;
  }
  const cacheHits = events.filter((e) => /cache-hit/.test(e.note ?? ""));
  const failures = events.filter((e) => e.kind === "model" && !/cache-hit/.test(e.note ?? "") && !/(^|｜)done(｜|$)/.test(e.note ?? ""));
  const throttled = events.filter((e) => /429|限流/.test(e.note ?? ""));
  const budget = readBudgetTelemetry(runDir);
  const usage = budget.reduce((s, r) => ({ input: s.input + (r.input ?? 0), output: s.output + (r.output ?? 0), reasoning: s.reasoning + (r.reasoning ?? 0) }), { input: 0, output: 0, reasoning: 0 });
  const stopReasons = {};
  for (const r of budget) { const k = r.stopReason ?? "unknown"; stopReasons[k] = (stopReasons[k] ?? 0) + 1; }
  return {
    runDir,
    wall: events.length ? { start: new Date(Math.min(...starts)).toISOString(), end: new Date(Math.max(...ends)).toISOString(), wallMs } : { wallMs: 0 },
    workMs, // 累计工时（并行不归并）
    kinds: summary.kinds, totals: summary.totals,
    byStage,
    cacheHits: { count: cacheHits.length, savedNote: "缓存命中＝未重派（首跑/缓存命中/崩溃续跑由本字段与 fresh 模型事件分列）" },
    freshModelCalls: events.filter((e) => e.kind === "model" && !/cache-hit/.test(e.note ?? "")).length,
    failures: { count: failures.length, events: failures.map((e) => ({ jobId: e.jobId, note: e.note ?? null, durationMs: e.durationMs })) },
    throttled429: { count: throttled.length },
    humanReview: summary.kinds.human_review,
    usage: { ...usage, source: "budget-telemetry.jsonl（消息级差分）", note: "token 差分≠费用；费用未接计费模型，不估算不填零" },
    stopReasons,
    costUsd: null, costNote: "费用未知：未接计费模型（不估算、不填零）",
  };
}
