// 完成契约（2026-11-28 契约根治 C1/C4/C5）：会话正常结束 ≠ 任务完成。
// 缺陷实案（M-08 merge -r1）：agent 诚实回执 done:false＋产物未落盘，派单器仍记 done → 闸停线 → 恢复死胡同。
// 三重契约＝会话 done ∧（派发词要回执时）尾行 JSON done===true ∧（声明 outputClaim/outputClaims 时）产物在盘且可解析
// （通配声明另须修改时间晚于本链首次派发——旧文件不得冒充本轮交付）。
// 纪律：done:false 如实登记受阻，不推定为缺资料、不自动重派；回执字段不能改变权限或审批。
// 真正的缺件/格式问题保留业务闸诊断与有界返工；派发前旧件冒充当轮产物首次即停线。
// 受阻和已耗尽的重试预算跨进程保留；查明原因后走现有 job-demote 显式处置口。
// receiptRequired:false 的业务审查回执仍由业务闸解释，不将审查不通过当作执行受阻。
// 契约版本随回执保存；旧账不重写。落账带 expectedStatus，避免覆盖其他执行者的结果。
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readLease } from "./control.mjs";
import { predispatchViolation } from "./predispatch.mjs";
import { readJobs, transitionJob, getJob, appendJobReceipt, inputHash } from "./job-ledger.mjs";
import { recordDispatchTelemetry, noteTelemetry } from "./flow2-telemetry.mjs"; // 第 0 步计量：派发/重试事件单点（best-effort 观察面，不挡业务）
import { parseJsonTail } from "./trailing-json.mjs";

export const CONTRACT_VERSION = "completion-contract/v3"; // v3：诚实未完成记受阻；旧件冒充首次停线
export const CONTRACT_ERROR_CODE = "CONTRACT_VIOLATION";

/** 派发词是否要求"最后一行 JSON 回执"。与 host 护栏登记同一识别口径（缺尾行时护栏先强制续一次）。 */
export const RECEIPT_ASK_RE = /最后一行\s*(JSON|json|\{)/;
/** 派发词的回执样例是否含 "done":true —— 含则尾行必须 done===true；不含则只要求有可解析尾行（done:false 仍算未完成）。 */
const DONE_ASK_RE = /"done"\s*:\s*true/;

export const wantsReceipt = (spec) => spec.receiptRequired ?? RECEIPT_ASK_RE.test(String(spec.input ?? ""));

// 业务号本身也可以 -rN 结尾（例如 S1 hrc-r1）。只认台账里有父任务的恢复号，
// 同一根下按数值轮次读取。旧版 failed 自动换号没有 supersede，也可能已按修正后的输入受理。
const lastDispatchOf = (job) => job?.receipts?.findLast((r) => r.gate === "dispatch");
const pendingRound = (job) => ["received", "queued"].includes(job.status) && !lastDispatchOf(job);
const releaseOf = (job) => job?.receipts?.findLast((r) => r.gate === "supersede" && /^manual-(release|demote)(?:（|$)/.test(r.note ?? ""));
export function recoveryChain(runDir, jobId) {
  const { jobs } = readJobs(runDir);
  const parent = String(jobId).replace(/-r[1-9]\d*$/, "");
  const baseId = jobs.has(parent) ? parent : jobId;
  const index = (id) => id === baseId ? 0 : typeof id === "string" && id.startsWith(`${baseId}-r`) &&
    /^[1-9]\d*$/.test(id.slice(baseId.length + 2)) ? Number(id.slice(baseId.length + 2)) : -1;
  const rounds = [...jobs.values()].filter((j) => index(j.jobId) >= 0).sort((a, b) => index(a.jobId) - index(b.jobId));
  const tail = rounds.at(-1);
  // 旧版可能刚受理换号就崩溃。没有派发过的轮次不能盖掉上次停线结论。
  const prior = rounds.findLast((j) => !pendingRound(j));
  // 兼容人工降级首号时已有后续 done 的旧账：明确指向的下一空号优先，不能跨过受阻或失败轮。
  const lastRelease = releaseOf(rounds.findLast(releaseOf));
  const from = index(lastRelease?.supersededBy);
  const release = releaseOf(prior) ?? (prior?.status === "done" && from > index(prior.jobId) ? lastRelease : null);
  const next = index(tail?.jobId) + 1;
  const ambiguous = () => { throw Object.assign(new Error(`任务 ${jobId} 恢复链不明确，须人工查明`), { code: "REJECTED" }); };
  const rootParent = String(baseId).replace(/-r[1-9]\d*$/, "");
  if (!Number.isSafeInteger(next) || (tail && !jobs.has(baseId)) ||
      (rootParent !== baseId && jobs.has(rootParent)) ||
      rounds.slice(0, -1).some(pendingRound) ||
      [...jobs.keys()].some((id) => id.startsWith(`${baseId}-r`) && /^[1-9]\d*-r[1-9]\d*$/.test(id.slice(baseId.length + 2)))) ambiguous();
  if (release && (index(release.supersededBy) <= index(prior.jobId) ||
      (tail !== prior && release.supersededBy !== tail.jobId))) ambiguous();
  const released = !!release;
  const receipt = lastDispatchOf(prior);
  const oldBlocked = receipt?.violations?.some((v) => v.kind === "receipt-false" && /^回执 done:false(?:（|$)/.test(v.detail ?? ""));
  const blocked = !released && (prior?.status === "blocked" || (prior?.status === "failed" && oldBlocked));
  const pointer = tail?.receipts?.findLast((r) => r.gate === "supersede")?.supersededBy;
  if (pointer && !blocked && (!Number.isSafeInteger(index(pointer)) || index(pointer) <= index(tail.jobId))) ambiguous();
  const nextJobId = released && tail === prior ? release.supersededBy : pointer ?? `${baseId}-r${next}`;
  const budgetRounds = rounds.filter((j) => index(j.jobId) >= from);
  return { rounds, budgetRounds, tail, prior, released, blocked, receipt, nextJobId };
}

/** 任务的全部产物声明：outputClaim（主声明，台账输出占用以此为准）＋ outputClaims（同批其余成员，
 *  如 S4 非首份底稿）——任缺其一都是硬违约，共用同一换号重派预算。 */
export const claimsOf = (spec) => [spec.outputClaim, ...(spec.outputClaims ?? [])].filter(Boolean);

/** 本链首次派发时间（ms）：任务台账里本链（baseId 与 baseId-rN）各轮 dispatch 回执 startedAt 的最小值。
 *  通配产物"旧件冒充"判定的时间基准——重派轮次的合法产出不算旧件，只拒链首次派发之前的旧文件；
 *  无可解析回执时间（旧台账）→ null（跳过时间判定保旧语义）。 */
export function chainDispatchedAt(runDir, jobId) {
  const times = recoveryChain(runDir, jobId).rounds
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

/** 三重契约判定（会话已 done 的前提下调用的后两重）。→ { ok, violations:[{kind,detail}], class:"hard"|"soft"|"blocked", blocked?, skipped? } */
export function verifyCompletion({ spec, text, runDir, projectRoot, dispatchedAt } = {}) {
  const violations = [];
  const skipped = [];
  if (wantsReceipt(spec)) {
    const tail = parseJsonTail(text);
    const reason = typeof tail?.reason === "string" ? tail.reason.trim() : "";
    if (!tail) violations.push({ kind: "receipt-missing", detail: "尾行无 JSON 回执" });
    else if (tail.done === false) return {
      ok: false, class: "blocked", violations: [],
      blocked: { reason: reason.slice(0, 500) || "执行者未完成任务，须查明受阻原因" },
    };
    else if (tail.done !== true && DONE_ASK_RE.test(String(spec.input ?? "")))
      violations.push({ kind: "receipt-false", detail: `回执缺 done:true（派发词要求 done）${reason ? `（${reason.slice(0, 120)}）` : ""}` });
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
 *    { ok:false, kind:"dispatch-blocked", blocked }       诚实未完成：blocked，不重派、不标缺资料或批准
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
  if (v.class === "blocked") {
    const why = `任务受阻：${v.blocked.reason}`;
    const t = fail("blocked", { reason: why, receipt: { ...base, status: "blocked", class: "blocked", contract: CONTRACT_VERSION, blocked: v.blocked } });
    if (!t.ok) return conflict(t);
    return { ok: false, kind: "dispatch-blocked", jobId, blocked: v.blocked, reason: why,
      message: `${why}｜${jobId}｜处置：核实并修正派单或输入后，以 job-demote --reason 明确放行；重跑不会自动重派` };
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
  const kindCode = { "contract-violation": CONTRACT_ERROR_CODE, "dispatch-blocked": "DISPATCH_BLOCKED" };
  return Object.assign(new Error(res.kind === "contract-violation" && res.retry ? `${msg}｜处置：${res.retry.why}` : res.kind === "predispatch" ? `${msg}｜处置：修正派单（产物位置或岗位）后重跑，未消耗模型` : msg), { code: kindCode[res.kind] ?? "FAILED", ...(res.retry ? { retry: res.retry } : {}) });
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
  if (violation.class === "blocked") return { retry: false, attempt, why: "任务受阻：核实并修正原因后明确放行" };
  if ((violation.violations ?? []).some((v) => v.kind === "artifact-stale")) return { retry: false, attempt, why: "产物为派发前旧件：停线升级人工查明，不自动换号重派" };
  if (violation.class === "soft") return { retry: false, attempt, why: `软违约（${key}）：可能是提示词/解析问题，不烧模型重试，停线转人工复核` };
  if (attempt >= pol.maxAttempts) return { retry: false, attempt, why: `换号重派预算用尽（${attempt}/${pol.maxAttempts}）` };
  if (elapsedMs >= pol.maxTotalMs) return { retry: false, attempt, why: `重派总时长封顶（已用 ${Math.round(elapsedMs / 60_000)}min ≥ ${Math.round(pol.maxTotalMs / 60_000)}min）` };
  const n = kinds.filter((k) => k === key).length;
  if (n >= pol.sameCauseStop) return { retry: false, attempt, why: `同因连败 ${n} 次（${key}）：判为准不可重试，停线升级人工` };
  return { retry: true, attempt, why: `硬违约（${key}）换号重派（第 ${attempt} 次 → ${attempt + 1} 次）` };
}

/** 本链既往违约记录（跨运行）：[{jobId, key, ms}]，按受理先后。链＝baseId 与 baseId-rN。 */
export function chainViolations(runDir, baseJobId) {
  return violationsOf(recoveryChain(runDir, baseJobId).rounds);
}
function violationsOf(rounds) {
  return rounds
    .flatMap((j) => (j.receipts ?? []).filter((r) => r.gate === "dispatch" && r.violations && r.contract)
      .map((r) => ({ jobId: j.jobId, key: [...new Set(r.violations.map((x) => x.kind))].sort().join("+"), ms: r.at && r.startedAt ? Math.max(0, Date.parse(r.at) - Date.parse(r.startedAt)) : 0 })));
}

/** 换号重派循环：exec(spec, {attempt, startedAt}) → 落账结果；违约且可重试 → accept(baseSpec) 换新号再跑。
 *  accept＝既有恢复受理（acceptExecWithRecovery：违约 job 无 dispatch-done 回执 → supersede 换 -rN）。
 *  返回 exec 的落账结果＋最终 spec；停线原因在 retry.why。 */
export async function withContractRetry({ runDir, baseSpec, accept, exec, policy, finalPath, now = Date.now }) {
  const priorJob = getJob(runDir, baseSpec.jobId);
  const reuse = priorJob?.status === "done" && priorJob.agent === baseSpec.agent &&
    priorJob.inputHash === inputHash(baseSpec.input) &&
    claimsOf(baseSpec).every((claim) => !claimViolation(claim, { runDir, dispatchedAt: chainDispatchedAt(runDir, baseSpec.jobId) }));
  const pre = reuse ? null : await predispatchViolation(baseSpec, undefined, { runDir, finalPath });
  if (pre) {
    noteTelemetry({ eventId: `predispatch:${baseSpec.jobId}`, jobId: baseSpec.jobId, kind: "retry", start: now(), end: now(), note: `派单前核对拦下（未发模型）：${pre.reason}` }, { runDir });
    return { ok: false, kind: "predispatch", code: pre.code, jobId: baseSpec.jobId, spec: baseSpec, reason: pre.reason, message: `${pre.reason}｜${baseSpec.jobId}` };
  }
  const { budgetRounds, prior: tail, released, blocked: stopped, receipt: lastDispatch } = recoveryChain(runDir, baseSpec.jobId);
  if (stopped) {
    const blocked = lastDispatch?.blocked ?? { reason: tail.failReason ?? tail.blockReason ?? "任务受阻，须查明原因" };
    return { ok: false, kind: "dispatch-blocked", jobId: tail.jobId, spec: { ...baseSpec, jobId: tail.jobId }, blocked,
      reason: blocked.reason, message: `任务受阻：${blocked.reason}｜${tail.jobId}｜处置：核实并修正派单或输入后，以 job-demote --reason 明确放行；未派发模型` };
  }
  // 只统计最近一次明确人工处置之后的轮次；已受理但未执行的目标轮也属新段。
  const prior = violationsOf(budgetRounds);
  const kinds = prior.map((p) => p.key);
  let elapsedMs = prior.reduce((s, p) => s + p.ms, 0);
  if (tail?.status === "failed" && !released && lastDispatch?.violations?.length && lastDispatch?.contract) {
    const violation = { ok: false, class: lastDispatch.class, violations: lastDispatch.violations };
    const retry = retryDecision({ violation, attempt: kinds.length, kinds, policy, elapsedMs });
    if (!retry.retry) return { ok: false, kind: "contract-violation", jobId: tail.jobId, spec: { ...baseSpec, jobId: tail.jobId }, violation, retry, message: tail.failReason };
  }
  // done 后复用也不能让恢复受理先把旧件静默作废重派。
  if (tail?.status === "done" && !released) {
    const stale = claimsOf(baseSpec).map((c) => claimViolation(c, { runDir, dispatchedAt: chainDispatchedAt(runDir, tail.jobId) })).find((v) => v?.kind === "artifact-stale");
    if (stale) {
      const violation = { ok: false, class: "hard", violations: [stale] };
      return { ok: false, kind: "contract-violation", jobId: tail.jobId, spec: { ...baseSpec, jobId: tail.jobId }, violation,
        retry: retryDecision({ violation, attempt: kinds.length, kinds, policy, elapsedMs }), message: stale.detail };
    }
  }
  let spec = accept(baseSpec);
  for (let local = 0; ; local++) {
    if (local >= 64) throw Object.assign(new Error(`换号重派循环超上限（>${local}）：${baseSpec.jobId}——判定逻辑异常，须人工查明`), { code: CONTRACT_ERROR_CODE });
    const startedAt = now();
    const r = await exec(spec, { attempt: kinds.length + 1, startedAt });
    if (r.ok || r.kind !== "contract-violation") return { ...r, spec };
    kinds.push(violationKey(r.violation));
    elapsedMs += Math.max(0, now() - startedAt);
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
  if (!getJob(runDir, jobId)) return null;
  return recoveryChain(runDir, jobId).tail;
}

/** job-demote：人工查明后的受控处置，两种情形都落 supersede 回执指向下一轮号，之后重跑由恢复受理自动换号重派。
 *  ① done → failed：人工查明"记了 done 但其实没完成"（ Saga 显式补偿；dispatch-done 回执保留在账作历史，不改写）。
 *  ② failed／blocked（无 supersede 留痕）：人工放行——S5 FM-09 纪律下失败任务不自动重跑、恢复须显式干预，
 *     此前只有 done 能处置，failed 即死局；放行不改状态、不改原失败原因，只追加留痕。
 *  已在链上（已有 supersede 留痕）→ 幂等返回链去向，不翻倍留痕。
 *  → { ok, redispatchAs, reused? }；非终态／缺理由 → { ok:false, code, reason }。 */
export function demoteJob(runDir, jobId, { reason, by, now = Date.now() } = {}) {
  const cur = getJob(runDir, jobId);
  if (!cur) return { ok: false, code: "JOB_NOT_FOUND", reason: `未知 jobId=${jobId}` };
  if (!String(reason ?? "").trim()) return { ok: false, code: "DEMOTE_ARGS", reason: "job-demote 须写明降级理由（人工查明的结论）" };
  const prior = ["failed", "blocked"].includes(cur.status) ? (cur.receipts ?? []).findLast((r) => r.gate === "supersede") : null;
  if (prior) return { ok: true, reused: true, jobId, redispatchAs: prior.supersededBy };
  const chain = recoveryChain(runDir, jobId);
  if (["failed", "blocked", "done"].includes(cur.status) && chain.prior?.jobId !== jobId &&
      !(cur.status === "done" && chain.prior?.status === "done" && chain.tail === chain.prior))
    return { ok: false, code: "DEMOTE_REFUSED", reason: `任务 ${jobId} 已有后续执行，请核实最新任务 ${chain.prior?.jobId}` };
  const redispatchAs = chain.tail === chain.prior ? chain.nextJobId : chain.tail.jobId;
  if (["failed", "blocked"].includes(cur.status)) {
    // 状态不变（failed/blocked 不回退），只追加 supersede 留痕；原受阻或失败原因不改写。
    const a = appendJobReceipt(runDir, jobId, { gate: "supersede", supersededBy: redispatchAs, note: `manual-release（${cur.status} 任务经人工查明后放行换号重派）`, demotedBy: by ?? "人工", demoteReason: String(reason).trim() }, { now });
    if (!a.ok) return { ok: false, code: "DEMOTE_REFUSED", reason: a.reason };
    return { ok: true, jobId, redispatchAs, released: true };
  }
  if (cur.status !== "done") {
    return { ok: false, code: "DEMOTE_NOT_DONE", reason: `仅 done／failed／blocked 可处置（当前 ${cur.status}）` };
  }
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
  `受阻时如实回 done:false 并写明原因：登记 blocked，不自动换号重派，核实修正后明确放行。产物为派发前旧件首次即停线查明；缺件/空件/不可解析保留具体诊断及有界返工（≤3 轮、同因 2 次停线、总时长封顶）；缺尾行 JSON 停线复核。`,
];
