// 完成契约（2026-11-28 契约根治 C1/C4/C5）：会话正常结束 ≠ 任务完成。
// 缺陷实案（M-08 merge -r1）：agent 诚实回执 done:false＋产物未落盘，派单器仍记 done → 闸停线 → 恢复死胡同。
// 三重契约＝会话 done ∧（派发词要回执时）尾行 JSON done===true ∧（声明 outputClaim/outputClaims 时）产物在盘且可解析
// （通配声明另须修改时间晚于本链首次派发——旧文件不得冒充本轮交付）。
// 纪律：
// - 契约不满足 → 记 failed、不挂 dispatch-done 回执（reason 写明缺什么）→ 既有"无执行回执→换号重派"恢复机制接管。
//   done:false 是合法的诚实回执信号，不改写、不当成功，转重派或升级人工（OpenAI：只认 done:true 等于奖励假回执）。
// - 违约分类：硬违约（receipt-false/artifact-*，客观可复核）→ 换号重派（预算内）；软违约（receipt-missing，
//   可能是提示词/解析问题）→ 不烧模型重试，停线转人工复核。同因连败＝准不可重试，停线升级人工。
// - 闸序裁定（2026-11-28 用户批准，权威口径见 docs/普通Pi会话编排_详细解决方案.md §6）：
//   机械缺陷（缺件/错格式/错文件名/回执缺字段）由业务受理闸先出具体诊断＋预算内返工；硬违约（假完成、
//   产物偷换、越权）契约硬闸停线升级人工。派发词本已申明产物要求，闸是模型偶发违约的兜底而非替代说明。
//   落地＝spec.acceptGate（可选同步函数）：artifact-missing 违约时先回调业务闸，抛 GATE 则按 business-gate
//   落账（具体诊断入 reason，不换号重试）；不抛则契约违约照旧。verify/qa 类循 S5 先例 receiptRequired:false，
//   坏回执由业务自身严格契约（validateVerificationReceipt）登记阻断。
// - 契约版本随回执写入账（CONTRACT_VERSION）：判定规则改版后，新旧回执口径可分（Temporal versioning 同理）。
// - 台账乐观并发：落账带 expectedStatus，任务已被别处落定则本次不重复落账（先落者为准）。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readLease } from "./control.mjs";
import { predispatchViolation } from "./predispatch.mjs";
import { readJobs, transitionJob, getJob, appendJobReceipt, inputHash } from "./job-ledger.mjs";
import { recordDispatchTelemetry, noteTelemetry } from "./flow2-telemetry.mjs"; // 第 0 步计量：派发/重试事件单点（best-effort 观察面，不挡业务）
import { parseJsonTail } from "./trailing-json.mjs";

export const CONTRACT_VERSION = "completion-contract/v2"; // v2：同批多声明（outputClaims）＋通配产物修改时间判定
export const CONTRACT_ERROR_CODE = "CONTRACT_VIOLATION";

/** 派发词是否要求"最后一行 JSON 回执"。与 host 护栏登记同一识别口径（缺尾行时护栏先强制续一次）。 */
export const RECEIPT_ASK_RE = /最后一行\s*(JSON|json|\{)/;
/** 派发词的回执样例是否含 "done":true —— 含则尾行必须 done===true；不含则只要求有可解析尾行（done:false 仍算未完成）。 */
const DONE_ASK_RE = /"done"\s*:\s*true/;

export const wantsReceipt = (spec) => spec.receiptRequired ?? RECEIPT_ASK_RE.test(String(spec.input ?? ""));

const roundId = (jobId) => String(jobId).replace(/-r\d+$/, "");

/** 任务的全部产物声明：outputClaim（主声明，台账输出占用以此为准）＋ outputClaims（同批其余成员，
 *  如 S4 非首份底稿）——任缺其一都是硬违约，共用同一换号重派预算。 */
export const claimsOf = (spec) => [spec.outputClaim, ...(spec.outputClaims ?? [])].filter(Boolean);

/** 本链首次派发时间（ms）：任务台账里本链（baseId 与 baseId-rN）各轮 dispatch 回执 startedAt 的最小值。
 *  通配产物"旧件冒充"判定的时间基准——重派轮次的合法产出不算旧件，只拒链首次派发之前的旧文件；
 *  无可解析回执时间（旧台账）→ null（跳过时间判定保旧语义）。 */
export function chainDispatchedAt(runDir, jobId) {
  const baseId = roundId(jobId);
  const times = [...readJobs(runDir).jobs.values()]
    .filter((j) => j.jobId === baseId || j.jobId.startsWith(`${baseId}-r`))
    .flatMap((j) => (j.receipts ?? []).filter((r) => r.gate === "dispatch" && r.startedAt).map((r) => Date.parse(r.startedAt)))
    .filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

/** outputClaim 绝对路径：绝对路径原样；相对路径以 projectRoot（或租约登记的项目根）为基；无从解析 → null。 */
export function claimAbsOf(spec, { runDir, projectRoot } = {}) {
  const claim = spec.outputClaim;
  if (!claim) return null;
  if (isAbsolute(claim)) return claim;
  const root = projectRoot ?? (runDir ? readLease(runDir)?.identity?.projectRoot : null);
  return root ? join(root, claim) : null;
}

/** 产物判定，单点（契约判定与恢复受理的"done 后产物核验"共用同一口径，免得两处判法漂移）。
 *  claim 支持文件名通配符 `*`（目录段不含 *）：用于派发前文件名未定全的产物——S4 底稿的"事项简称"由写手自拟
 *  （analysis/底稿/底稿_<问题号>_*.xlsx）。目录里没有任何匹配件＝缺失；匹配到空件＝空产物（写了一半）；
 *  已知 dispatchedAt（本链首次派发 ms）时匹配件还须修改时间晚于它——全是旧件＝artifact-stale。
 *  → null（合格或无从核验）｜{ kind, detail } */
export function claimViolation(claim, { runDir, projectRoot, dispatchedAt } = {}) {
  if (!claim) return null;
  const root = projectRoot ?? (runDir ? readLease(runDir)?.identity?.projectRoot : null);
  const cut = Math.max(claim.lastIndexOf("/"), claim.lastIndexOf("\\"));
  const star = claim.indexOf("*");
  if (star >= 0 && star > cut) { // * 只出现在末段文件名里（目录段不带通配）
    const [pre, suf] = [claim.slice(cut + 1, star), claim.slice(star + 1)];
    const dirRel = cut < 0 ? "." : claim.slice(0, cut);
    if (!root && !isAbsolute(claim)) return null;
    let names = [];
    try { names = readdirSync(isAbsolute(claim) ? dirRel : join(root, dirRel)); } catch { return { kind: "artifact-missing", detail: `outputClaim 产物目录不在盘：${dirRel}` }; }
    const hits = names.filter((n) => n.startsWith(pre) && n.endsWith(suf) && n.length >= pre.length + suf.length);
    if (!hits.length) return { kind: "artifact-missing", detail: `outputClaim 产物不在盘（${dirRel} 下无匹配 ${claim.slice(cut + 1)}）：${claim}` };
    // 旧件冒充判定：匹配件须晚于本链首次派发时间（权威来源＝任务台账 dispatch 回执 startedAt）。
    // 正常返工写回原文件 mtime 自然更新；压根没动的旧文件不算本轮交付。无从得知时间时跳过判定保旧语义。
    const fresh = Number.isFinite(dispatchedAt) ? hits.filter((n) => statSync(join(root, dirRel, n)).mtimeMs > dispatchedAt) : hits;
    if (!fresh.length) return { kind: "artifact-stale", detail: `outputClaim 匹配件全是旧文件（修改时间不晚于本链首次派发 ${new Date(dispatchedAt).toISOString()}）：${claim}` };
    const empty = fresh.find((n) => { const st = statSync(join(root, dirRel, n)); return st.isFile() && st.size === 0; }); // 通配声明只用于相对项目根的产物
    return empty ? { kind: "artifact-empty", detail: `outputClaim 产物是空文件：${dirRel}/${empty}` } : null;
  }
  const abs = claimAbsOf({ outputClaim: claim }, { runDir, projectRoot });
  if (!abs) return null;
  if (!existsSync(abs)) return { kind: "artifact-missing", detail: `outputClaim 产物不在盘：${claim}` };
  const st = statSync(abs);
  if (st.isFile() && st.size === 0) return { kind: "artifact-empty", detail: `outputClaim 产物是空文件：${claim}` };
  if (st.isDirectory() && readdirSync(abs).length === 0) return { kind: "artifact-empty", detail: `outputClaim 产物目录是空的：${claim}` };
  if (st.isFile() && /\.json$/i.test(abs)) {
    try { JSON.parse(readFileSync(abs, "utf-8")); } catch (e) { return { kind: "artifact-unparsable", detail: `outputClaim 产物不是合法 JSON：${claim}（${String(e.message).slice(0, 80)}）` }; }
  }
  return null;
}

/** 三重契约判定（会话已 done 的前提下调用的后两重）。→ { ok, violations:[{kind,detail}], class:"hard"|"soft", skipped? } */
export function verifyCompletion({ spec, text, runDir, projectRoot, dispatchedAt } = {}) {
  const violations = [];
  const skipped = [];
  if (wantsReceipt(spec)) {
    const tail = parseJsonTail(text);
    if (!tail) violations.push({ kind: "receipt-missing", detail: "尾行无 JSON 回执" });
    else if (tail.done === false) violations.push({ kind: "receipt-false", detail: `回执 done:false${tail.reason ? `（${String(tail.reason).slice(0, 120)}）` : ""}` });
    else if (tail.done !== true && DONE_ASK_RE.test(String(spec.input ?? "")))
      violations.push({ kind: "receipt-false", detail: `回执缺 done:true（派发词要求 done）${tail.reason ? `（${String(tail.reason).slice(0, 120)}）` : ""}` });
  }
  const claims = claimsOf(spec);
  if (!claims.length || !(projectRoot || (runDir ? readLease(runDir)?.identity?.projectRoot : null) || claims.some((c) => isAbsolute(c)))) skipped.push("artifact");
  else for (const claim of claims) {
    const claimBad = claimViolation(claim, { runDir, projectRoot, dispatchedAt });
    if (claimBad) violations.push(claimBad);
  }
  const hard = violations.some((v) => v.kind !== "receipt-missing");
  return { ok: violations.length === 0, violations, class: violations.length ? (hard ? "hard" : "soft") : null, ...(skipped.length ? { skipped } : {}) };
}

const iso = (t) => (t ? new Date(t).toISOString() : undefined);

/** 共享落账（各 flow 的 dispatchJob 收尾统一调这里）：会话结果 → 契约判定 → 状态机。
 *  → { ok:true, verdict }                                  契约满足：done＋dispatch-done 回执（带契约版本）
 *    { ok:false, kind:"session-failed" }                   会话未 done：failed＋回执 status＝会话终态
 *    { ok:false, kind:"contract-violation", violation }    会话 done 但契约不满足：failed＋违约回执，绝不记 done
 *    { ok:false, kind:"business-gate", gateError }         业务受理闸先拦（闸序裁定）：failed＋gate-rejected 回执，不重试
 *    { ok:false, kind:"ledger-conflict" }                  任务已被别处落定：本次不落账（乐观并发）
 *  receipt：调用方的附加回执字段（retries/executor/resultHash/snapshot 等），原样并入。 */
export function settleDispatch(runDir, spec, { sessionOk, text = "", settled = {}, runDir: rd, projectRoot, receipt = {}, startedAt, reason, now = Date.now() } = {}) {
  const jobId = spec.jobId;
  // 第 0 步计量：排队（受理→开跑）＋模型（开跑→落定）两事件；失败原因/违约分类进 note，恢复开销不剔除。
  const _job = getJob(runDir, jobId);
  recordDispatchTelemetry(runDir, {
    jobId, attemptId: _job?.attemptId ?? null, createdAt: _job?.createdAt ?? null,
    startedAt: Number.isFinite(startedAt) ? startedAt : null, end: now,
    ok: sessionOk, status: settled.status ?? (sessionOk ? "done" : "error"),
    note: sessionOk ? "" : `未落定：${reason ?? settled.reason ?? ""}`,
  });
  const base = { gate: "dispatch", conversationId: settled.conversationId, ...receipt, startedAt: iso(startedAt) };
  const fail = (to, opts) => transitionJob(runDir, jobId, to, { expectedStatus: "running", now, ...opts });
  const conflict = (t) => ({ ok: false, kind: "ledger-conflict", jobId, reason: t.reason });

  if (!sessionOk) {
    const t = fail("failed", { reason: reason ?? settled.reason, receipt: { ...base, status: settled.status ?? "error" } });
    if (!t.ok) return conflict(t);
    return { ok: false, kind: "session-failed", jobId, reason: reason ?? settled.reason,
      message: `派发未 done：${jobId}｜${settled.status ?? "error"}｜${reason ?? settled.reason ?? ""}` };
  }
  // 通配产物时间基准＝本链首次派发（台账回执）；本轮 startedAt 兜底（首轮回执尚未写入）。
  const chainStart = chainDispatchedAt(runDir, jobId);
  const dispatchedAt = Number.isFinite(startedAt) ? Math.min(startedAt, chainStart ?? startedAt) : chainStart ?? undefined;
  const v = verifyCompletion({ spec, text, runDir: rd ?? runDir, projectRoot, dispatchedAt });
  if (v.ok) {
    const t = fail("done", { ...(reason !== undefined ? { reason } : {}), receipt: { ...base, status: "done", contract: CONTRACT_VERSION } });
    if (!t.ok) return conflict(t);
    return { ok: true, jobId, verdict: v };
  }
  // 闸序裁定（2026-11-28）：artifact-missing 先给业务受理闸出具体诊断的机会（错形态/错文件名等机械缺陷
  // 报 GATE 而非笼统"产物缺失"）；业务闸不拦的（真缺件/未回报）仍走契约换号重派（B3 语义不变）。
  // artifact-stale/empty/unparsable 不经此口——偷换/半成品归契约硬闸。
  if (v.violations.some((x) => x.kind === "artifact-missing") && typeof spec.acceptGate === "function") {
    let gateErr = null;
    try { spec.acceptGate(text); } catch (e) { if (e?.code === "GATE") gateErr = e; else throw e; }
    if (gateErr) {
      const t = fail("failed", { reason: gateErr.message, receipt: { ...base, status: "gate-rejected", class: "hard", contract: CONTRACT_VERSION, violations: v.violations, gateReason: gateErr.message } });
      if (!t.ok) return conflict(t);
      return { ok: false, kind: "business-gate", jobId, reason: gateErr.message, message: gateErr.message, gateError: gateErr };
    }
  }
  const why = `契约违约（${v.class}/${CONTRACT_VERSION}）：${v.violations.map((x) => `${x.kind}（${x.detail}）`).join("；")}`;
  const t = fail("failed", {
    reason: why,
    receipt: { ...base, status: v.violations.map((x) => x.kind).join("+"), class: v.class, contract: CONTRACT_VERSION, violations: v.violations },
  });
  if (!t.ok) return conflict(t);
  return { ok: false, kind: "contract-violation", jobId, violation: v, reason: why, message: `${why}｜${jobId}` };
}

/** 把落账结果转成异常（停线用）。调用方：kind!=="ok" 一律抛，由 flow 的 fail-fast 停线。
 *  契约违约的 message 带"处置：…"（为何停/为何不再重派）——操作员看一眼知道下一步。 */
export function contractError(res) {
  if (res.kind === "business-gate" && res.gateError) return res.gateError; // 业务闸具体诊断原样上抛（code=GATE），不被契约错误包裹
  const msg = res.message ?? res.reason ?? "派发未完成";
  if (res.kind === "predispatch") return Object.assign(new Error(`${msg}｜修正派单后再试，未消耗模型`), { code: res.code ?? "PREDISPATCH" });
  return Object.assign(new Error(res.kind === "contract-violation" && res.retry ? `${msg}｜处置：${res.retry.why}` : msg), { code: res.kind === "contract-violation" ? CONTRACT_ERROR_CODE : "FAILED", ...(res.retry ? { retry: res.retry } : {}) });
}

// ─── C4 重试预算与分类（可配置：env CLUSTER2_CONTRACT_MAX_ATTEMPTS / CLUSTER2_CONTRACT_MAX_TOTAL_MIN）───
export function contractRetryPolicy(over = {}) {
  const envA = Number(process.env.CLUSTER2_CONTRACT_MAX_ATTEMPTS);
  const envM = Number(process.env.CLUSTER2_CONTRACT_MAX_TOTAL_MIN);
  return {
    // 3 轮含首次（LLM 编排通行默认）；总时长 90min＝merge 实测 26min×3＋余量
    maxAttempts: Number.isFinite(envA) && envA > 0 ? envA : 3,
    maxTotalMs: (Number.isFinite(envM) && envM > 0 ? envM : 90) * 60_000,
    sameCauseStop: 2, // 同因连败 2 次＝准不可重试（原样重跑收益低），停线升级人工
    ...over,
  };
}

const violationKey = (v) => [...new Set((v.violations ?? []).map((x) => x.kind))].sort().join("+");

/** 重派决策。attempt/kinds 含本次与既往（跨运行）；elapsedMs＝本链各次违约尝试的墙钟之和。 */
export function retryDecision({ violation, attempt, kinds = [], policy, elapsedMs = 0 }) {
  const pol = policy ?? contractRetryPolicy();
  const key = violationKey(violation);
  if (violation.class === "soft") return { retry: false, attempt, why: `软违约（${key}）：可能是提示词/解析问题，不烧模型重试，停线转人工复核` };
  if (attempt >= pol.maxAttempts) return { retry: false, attempt, why: `换号重派预算用尽（${attempt}/${pol.maxAttempts}）` };
  if (elapsedMs >= pol.maxTotalMs) return { retry: false, attempt, why: `重派总时长封顶（已用 ${Math.round(elapsedMs / 60_000)}min ≥ ${Math.round(pol.maxTotalMs / 60_000)}min）` };
  const n = kinds.filter((k) => k === key).length;
  if (n >= pol.sameCauseStop) return { retry: false, attempt, why: `同因连败 ${n} 次（${key}）：判为准不可重试，停线升级人工` };
  return { retry: true, attempt, why: `硬违约（${key}）换号重派（第 ${attempt} 次 → ${attempt + 1} 次）` };
}

/** 本链既往违约记录（跨运行）：[{key, ms}]，按受理先后。链＝baseId 与 baseId-rN。 */
export function chainViolations(runDir, baseJobId) {
  const baseId = roundId(baseJobId);
  const idx = (id) => (id === baseId ? 0 : Number(id.slice(baseId.length + 2)) || 0);
  return [...readJobs(runDir).jobs.values()]
    .filter((j) => j.jobId === baseId || j.jobId.startsWith(`${baseId}-r`))
    .sort((a, b) => idx(a.jobId) - idx(b.jobId))
    .flatMap((j) => (j.receipts ?? []).filter((r) => r.gate === "dispatch" && r.violations && r.contract)
      .map((r) => ({ key: [...new Set(r.violations.map((x) => x.kind))].sort().join("+"), ms: r.at && r.startedAt ? Math.max(0, Date.parse(r.at) - Date.parse(r.startedAt)) : 0 })));
}

/** 换号重派循环：exec(spec, {attempt, startedAt}) → 落账结果；违约且可重试 → accept(baseSpec) 换新号再跑。
 *  accept＝既有恢复受理（acceptExecWithRecovery：违约 job 无 dispatch-done 回执 → supersede 换 -rN）。
 *  返回 exec 的落账结果＋最终 spec；停线原因在 retry.why。 */
export async function withContractRetry({ runDir, baseSpec, accept, exec, policy, finalPath, now = Date.now }) {
  const prior = getJob(runDir, baseSpec.jobId);
  const reuse = prior?.status === "done" && prior.agent === baseSpec.agent &&
    prior.inputHash === inputHash(baseSpec.input) &&
    claimsOf(baseSpec).every((claim) => !claimViolation(claim, { runDir, dispatchedAt: chainDispatchedAt(runDir, baseSpec.jobId) }));
  const pre = reuse ? null : await predispatchViolation(baseSpec, undefined, { runDir, finalPath });
  if (pre) {
    noteTelemetry({ eventId: `predispatch:${baseSpec.jobId}`, jobId: baseSpec.jobId, kind: "retry", start: now(), end: now(), note: `派单前核对拦下（未发模型）：${pre.reason}` }, { runDir });
    return { ok: false, kind: "predispatch", code: pre.code, jobId: baseSpec.jobId, spec: baseSpec, reason: pre.reason, message: `${pre.reason}｜${baseSpec.jobId}` };
  }
  const kinds = chainViolations(runDir, baseSpec.jobId).map((p) => p.key); // 既往（跨运行）违约，按链序
  const priorMs = chainViolations(runDir, baseSpec.jobId).reduce((s, p) => s + p.ms, 0);
  let spec = accept(baseSpec);
  for (let local = 0; ; local++) {
    if (local >= 64) throw Object.assign(new Error(`换号重派循环超上限（>${local}）：${baseSpec.jobId}——判定逻辑异常，须人工查明`), { code: CONTRACT_ERROR_CODE });
    const startedAt = now();
    const r = await exec(spec, { attempt: kinds.length + 1, startedAt });
    if (r.ok || r.kind !== "contract-violation") return { ...r, spec };
    kinds.push(violationKey(r.violation));
    const elapsedMs = priorMs + Math.max(0, now() - startedAt);
    const d = retryDecision({ violation: r.violation, attempt: kinds.length, kinds, policy, elapsedMs });
    if (!d.retry) return { ...r, spec, retry: d };
    noteTelemetry({ eventId: `retry:${baseSpec.jobId}:${kinds.length}`, jobId: baseSpec.jobId, kind: "retry", start: startedAt, end: now(), note: `重派原因：${d.why}` }, { runDir }); // 计量：重试成本与原因入账
    spec = accept(baseSpec);
  }
}

// ─── C5 人工补偿：done → failed（Saga 显式补偿；append-only 留痕，不改历史回执）───
/** 链尾任务：任务链（首号＋-rN 各轮）里编号最大、确已受理的那个任务。
 *  调用方判"这条任务链现在到底什么状态"须看链尾——只看首号会把换号后已 done 的链误判成未完成
 *  （S4 返工状态指纹实案）。按编号取而不是只沿 supersede 留痕走：违约换号时首号已是 failed，
 *  同状态迁移落不了留痕（受理函数注释里的"靠轮次匹配保证幂等"），首号上没有指针可循。
 *  调用方传入的可能是链上任意一轮号，先归一到首号再找。未知任务 → null。 */
export function latestRound(runDir, jobId) {
  const cur = getJob(runDir, jobId);
  if (!cur) return null;
  const base = roundId(jobId);
  const idx = (id) => (id === base ? 0 : Number(id.slice(base.length + 2)) || 0);
  const isRound = (id) => id === base || (id.startsWith(`${base}-r`) && /^\d+$/.test(id.slice(base.length + 2)));
  let best = cur;
  for (const j of readJobs(runDir).jobs.values())
    if (isRound(j.jobId) && idx(j.jobId) > idx(best.jobId)) best = j;
  return best;
}

/** job-demote：人工查明后的受控处置，两种情形都落 supersede 回执指向下一轮号，之后重跑由恢复受理自动换号重派。
 *  ① done → failed：人工查明"记了 done 但其实没完成"（ Saga 显式补偿；dispatch-done 回执保留在账作历史，不改写）。
 *  ② failed（无 supersede 留痕）：人工放行——S5 FM-09 纪律下失败任务不自动重跑、恢复须显式干预，
 *     此前只有 done 能处置，failed 即死局；放行不改状态、不改原失败原因，只追加留痕。
 *  已在链上（已有 supersede 留痕）→ 幂等返回链去向，不翻倍留痕。
 *  → { ok, redispatchAs, reused? }；非终态／缺理由 → { ok:false, code, reason }。 */
export function demoteJob(runDir, jobId, { reason, by, now = Date.now() } = {}) {
  const cur = getJob(runDir, jobId);
  if (!cur) return { ok: false, code: "JOB_NOT_FOUND", reason: `未知 jobId=${jobId}` };
  if (!String(reason ?? "").trim()) return { ok: false, code: "DEMOTE_ARGS", reason: "job-demote 须写明降级理由（人工查明的结论）" };
  const prior = cur.status === "failed" ? (cur.receipts ?? []).findLast((r) => r.gate === "supersede") : null;
  if (prior) return { ok: true, reused: true, jobId, redispatchAs: prior.supersededBy };
  if (cur.status === "failed") {
    const baseId = roundId(jobId);
    let n = 1;
    while (getJob(runDir, `${baseId}-r${n}`)) n++;
    const redispatchAs = `${baseId}-r${n}`;
    // 状态不变（failed 终态不回退），只追加 supersede 留痕；原失败原因不改写。
    const a = appendJobReceipt(runDir, jobId, { gate: "supersede", supersededBy: redispatchAs, note: "manual-release（failed 任务经人工查明后放行换号重派）", demotedBy: by ?? "人工", demoteReason: String(reason).trim() }, { now });
    if (!a.ok) return { ok: false, code: "DEMOTE_REFUSED", reason: a.reason };
    return { ok: true, jobId, redispatchAs, released: true };
  }
  if (cur.status !== "done") {
    return { ok: false, code: "DEMOTE_NOT_DONE", reason: `仅 done／failed 可处置（当前 ${cur.status}）` };
  }
  const baseId = roundId(jobId);
  let n = 1;
  while (getJob(runDir, `${baseId}-r${n}`)) n++;
  const redispatchAs = `${baseId}-r${n}`;
  const t = transitionJob(runDir, jobId, "failed", {
    now,
    reason: `人工降级（${by ?? "人工"}）：${String(reason).trim()}`,
    receipt: { gate: "supersede", supersededBy: redispatchAs, note: "manual-demote（done 经人工查明不成立，作废换号）", demotedBy: by ?? "人工", demoteReason: String(reason).trim() },
  });
  if (!t.ok) return { ok: false, code: "DEMOTE_REFUSED", reason: t.reason };
  return { ok: true, jobId, redispatchAs };
}
// ── 完成契约判据作为数据（P1-c lossless brief）：写手派单 inline，无需读契约源码反推 ──
// 判据单源：描述与本模块 verifyCompletion/retryDecision 的实际行为一一对应（改行为须同步这里）。
export const COMPLETION_CRITERIA_LINES = [
  `完成契约（会话结束≠完成）：回执最后一行 JSON 且 done:true；派单声明的产物落点在盘、非空、JSON 可解析（目录声明＝目录非空）。`,
  `违约处置：硬违约（假完成/产物缺失/空件/不可解析）预算内自动换号重派（≤3 轮、同因 2 次停线、总时长封顶）；软违约（缺尾行 JSON）停线转人工。done:false 是合法的诚实回执——受阻时如实报，不假装完成。`,
];
