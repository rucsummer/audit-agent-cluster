// C05 队列消费者（方案 §3.2 任务attempt/派发意图/对账协议 + §9）：队列不仅落账，还能按原输入执行。
// 形态：一次有界消费（对账所有非终态 attempt → 扫就绪任务派发），不无限轮询；每轮起止都重核控制代次
// 与停止栅栏（assertControlContext），claim 由单写者（持有 controlContext 的进程）原子完成。
// 幂等链：payloadHash（输入身份）→ requestId=jobId@attemptId（宿主持久幂等锚）→ resultHash（结果身份）
// → consumedOperationId=consume:<jobId>:<attemptId>（消费幂等键，重放消费是无操作）。
// 披露：外部模型服务不支持幂等时，补派发依赖宿主持久锚（同 requestId 命中同一会话）去重，
// 不宣称 HTTP 绝对只发一次——宿主锚丢失且意图已落的极端窗口存在潜在重复计费，如实记于账本回执。
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, openSync, fsyncSync, writeSync, closeSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import {
  listJobs, getJob, readJobPayload, transitionJob, appendJobReceipt, patchJob,
  beginAttempt, markResultSaved, markConsumed, markAttemptEnd, payloadFileName,
} from "./job-ledger.mjs";
import { assertControlContext } from "./control-context.mjs";
import { inspectRequest as hostInspectRequest, answerText } from "./host.mjs";

export const MAX_FORMAT_CORRECTIONS = 2; // 默认格式更正 2 次
export const MAX_EXEC_ATTEMPTS = 3;      // 明确失败的执行尝试最多 3 次

const sha256 = (s) => createHash("sha256").update(s).digest("hex");

function writeFileAtomic(abs, content) {
  const tmp = `${abs}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try { writeSync(fd, content, "utf-8"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, abs);
}

/** 落定结果分类：format=格式更正（截断/格式错）；transient=临时失败可另建 attempt；terminal=明确失败 */
export function defaultClassifyFailure(settled) {
  const text = `${settled?.status ?? ""} ${settled?.reason ?? ""} ${settled?.detail ?? ""}`;
  if (settled?.status === "truncated" || /截断|格式|format/i.test(text)) return "format";
  if (/timeout|rate.?limit|unanswered|abort|overload|connection|econn|429|5\d\d|超时|限流/i.test(text)) return "transient";
  return "terminal";
}

/** 运行总预算必须显式给出（runBudget 参数或 runDir/run.config.json#budget），否则 RUN_BUDGET_REQUIRED 不无限等。
 *  已有任务期限语义保留：job.budget 是单次派发 timeoutMs，迁移/重试不重赠时间。 */
function resolveRunBudget(runDir, runBudget, now) {
  let b = runBudget;
  if (!b && existsSync(join(runDir, "run.config.json"))) {
    try { b = JSON.parse(readFileSync(join(runDir, "run.config.json"), "utf-8"))?.budget; } catch { /* 坏配置按未给处理 */ }
  }
  if (!b || (b.deadlineAt == null && b.maxMs == null && b.maxCost == null)) {
    const e = new Error("运行总时间/费用预算未在运行配置显式给出（runBudget.{deadlineAt|maxMs|maxCost} 或 runDir/run.config.json#budget）——不无限等");
    e.code = "RUN_BUDGET_REQUIRED";
    throw e;
  }
  return { deadlineAt: b.deadlineAt ?? (b.maxMs != null ? now + b.maxMs : null), maxCost: b.maxCost ?? null };
}

/** 默认结果收回：从原会话取回答案文本（resultRef 形如 entry:<answerEntryId>）。取不到就报错，不让模型重做一份。 */
async function defaultRecoverResult(run, { conversationId, resultRef }) {
  const answer = typeof resultRef === "string" && resultRef.startsWith("entry:") ? resultRef.slice(6) : undefined;
  const text = await answerText(run, { conversationId, answer });
  if (!text) throw new Error(`无法从原会话收回结果（conversationId=${conversationId ?? "?"}, resultRef=${resultRef ?? "?"}）`);
  return text;
}

/**
 * 一次有界消费：先对账所有非终态 attempt，再扫就绪任务派发。
 * @returns {Promise<{started:string[], completed:string[], failed:{jobId,reason}[], waiting:{jobId,reason}[], reconciled:{jobId,action}[]}>}
 */
export async function consumeReadyJobs({
  run, runDir, controlContext, dispatch, inspect, recoverResult,
  maxConcurrent = 6, signal, now = Date.now(), operationId,
  runBudget, maxExecAttempts = MAX_EXEC_ATTEMPTS, maxFormatCorrections = MAX_FORMAT_CORRECTIONS,
  classifyFailure = defaultClassifyFailure,
} = {}) {
  assertControlContext(controlContext); // 取任务前重核持久代次+停止栅栏
  const out = { started: [], completed: [], failed: [], waiting: [], reconciled: [] };
  if (signal?.aborted) { out.waiting.push({ jobId: null, reason: "signal 已中止，本轮不消费" }); return out; }
  const budget = resolveRunBudget(runDir, runBudget, now);
  const insp = inspect ?? ((r, q) => hostInspectRequest(r, q));
  const recover = recoverResult ?? defaultRecoverResult;
  const opBase = operationId ?? `c05-${now}`;
  const waited = new Set();
  const wait = (jobId, reason) => { if (!waited.has(jobId)) { waited.add(jobId); out.waiting.push({ jobId, reason }); } };

  const budgetOpen = () => budget.deadlineAt == null || now <= budget.deadlineAt;

  /** 保存结果文件 → markResultSaved → markConsumed（同一权威提交） */
  const settleDone = (job, answerText_, info) => {
    const dir = join(runDir, "results");
    mkdirSync(dir, { recursive: true });
    const ref = resolve(dir, payloadFileName(job.jobId, job.attemptId));
    const content = JSON.stringify({ jobId: job.jobId, attemptId: job.attemptId, requestId: job.requestId, answer: answerText_, conversationId: info?.conversationId ?? null, savedAt: new Date(now).toISOString() }, null, 1);
    writeFileAtomic(ref, content);
    const resultHash = sha256(content);
    markResultSaved(runDir, job.jobId, { attemptId: job.attemptId, resultRef: ref, resultHash, now, operationId: `${opBase}:save:${job.jobId}` });
    const mc = markConsumed(runDir, job.jobId, { attemptId: job.attemptId, resultRef: ref, resultHash, now, operationId: `${opBase}:consume:${job.jobId}` });
    if (!mc.ok) { out.failed.push({ jobId: job.jobId, reason: mc.reason }); return; }
    if (!mc.reused) out.completed.push(job.jobId);
  };

  /** 本地已有结果 → 验 resultHash 后幂等消费（对账④） */
  const consumeSaved = (job) => {
    const abs = resolve(runDir, String(job.resultRef));
    if (!abs.startsWith(resolve(runDir) + sep) || !existsSync(abs)) {
      patchJob(runDir, job.jobId, { reconcileState: "awaiting_reconcile" }, { now, operationId: `${opBase}:rc:${job.jobId}` });
      wait(job.jobId, `结果文件不可读（${job.resultRef}），保持 awaiting_reconcile 待对账`);
      return;
    }
    if (sha256(readFileSync(abs, "utf-8")) !== job.resultHash) {
      patchJob(runDir, job.jobId, { reconcileState: "awaiting_reconcile" }, { now, operationId: `${opBase}:rc:${job.jobId}` });
      wait(job.jobId, `结果 hash 失配（${job.resultRef}），不消费不补成功，待对账`);
      return;
    }
    const mc = markConsumed(runDir, job.jobId, { attemptId: job.attemptId, resultRef: job.resultRef, resultHash: job.resultHash, now, operationId: `${opBase}:consume:${job.jobId}` });
    if (mc.ok && !mc.reused) out.completed.push(job.jobId);
    else if (!mc.ok) out.failed.push({ jobId: job.jobId, reason: mc.reason });
  };

  /** 执行当前 attempt（claim→意图→dispatch→落定）。返回 true=终态已定。 */
  const executeAttempt = async (job0) => {
    let job = job0;
    for (;;) {
      assertControlContext(controlContext); // 每个任务派发前重核代次
      if (signal?.aborted) { wait(job.jobId, "signal 已中止"); return true; }
      if (!budgetOpen()) { wait(job.jobId, "运行预算到期，停止新派发"); return true; }
      const payload = readJobPayload(runDir, job);
      if (!payload.ok) { // 旧账/丢失/失配：隔离，不凭 hash 或模型猜原任务
        transitionJob(runDir, job.jobId, "quarantined", { reason: `${payload.code}：${payload.reason}`, now, operationId: `${opBase}:q:${job.jobId}` });
        wait(job.jobId, `${payload.code}：${payload.reason}`);
        return true;
      }
      if (job.status !== "running") { // claim：单写者原子（本进程持有 controlContext，串行读放追加）
        const cl = transitionJob(runDir, job.jobId, "running", {
          now, operationId: `${opBase}:claim:${job.jobId}`,
          receipt: { gate: "claim", receiptId: `claim:${job.jobId}:${job.attemptId}`, attemptId: job.attemptId, requestId: job.requestId, holderGeneration: controlContext.generation },
        });
        if (!cl.ok) { out.failed.push({ jobId: job.jobId, reason: cl.reason }); return true; }
        job = cl.job;
      }
      // dispatch 前落提交绑定（意图登记幂等：崩溃重放不翻倍）
      appendJobReceipt(runDir, job.jobId, { gate: "dispatch-intent", receiptId: `intent:${job.jobId}:${job.attemptId}`, attemptId: job.attemptId, requestId: job.requestId, payloadHash: job.payloadHash, inputHash: job.inputHash }, { now, operationId: `${opBase}:intent:${job.jobId}` });
      let settled;
      try {
        settled = await dispatch(run, job.agent, payload.input, { requestId: job.requestId, timeoutMs: job.budget ?? undefined });
      } catch (e) {
        if (e?.code && String(e.code).startsWith("CONTROL_")) throw e; // 控制权问题往上抛，不当任务失败
        settled = { status: "failed", reason: `派发抛错：${String(e?.message ?? e).slice(0, 200)}` };
      }
      out.started.push(job.jobId);
      if (settled?.status === "done") { settleDone(getJob(runDir, job.jobId) ?? job, settled.answer ?? "", settled); return true; }
      const cls = classifyFailure(settled);
      const cur = getJob(runDir, job.jobId) ?? job;
      const reason = settled?.reason ?? settled?.status ?? "未知失败";
      if (cls === "format" && (cur.formatCorrections ?? 0) < maxFormatCorrections && cur.attemptId < maxExecAttempts) {
        patchJob(runDir, job.jobId, { formatCorrections: (cur.formatCorrections ?? 0) + 1 }, { now, operationId: `${opBase}:fmt:${job.jobId}` });
        markAttemptEnd(runDir, job.jobId, { attemptId: cur.attemptId, status: "failed", reason: `格式更正：${reason}`, now, operationId: `${opBase}:ae:${job.jobId}` });
        const na = beginAttempt(runDir, job.jobId, { kind: "format-correction", reason, now, operationId: `${opBase}:next:${job.jobId}` });
        if (!na.ok) { out.failed.push({ jobId: job.jobId, reason: na.reason }); return true; }
        job = na.job; continue; // 格式更正：同轮换 attempt 重派
      }
      if (cls === "transient" && cur.attemptId < maxExecAttempts && budgetOpen()) {
        markAttemptEnd(runDir, job.jobId, { attemptId: cur.attemptId, status: "failed", reason, now, operationId: `${opBase}:ae:${job.jobId}` });
        const na = beginAttempt(runDir, job.jobId, { kind: "exec-retry", reason, now, operationId: `${opBase}:next:${job.jobId}` });
        if (!na.ok) { out.failed.push({ jobId: job.jobId, reason: na.reason }); return true; }
        job = na.job; continue; // 临时失败：显式另建 attempt（保留逻辑 jobId 与 parent）
      }
      markAttemptEnd(runDir, job.jobId, { attemptId: cur.attemptId, status: "failed", reason, terminalStatus: "failed", now, operationId: `${opBase}:end:${job.jobId}` });
      patchJob(runDir, job.jobId, { failReason: `${reason}（${cls === "format" ? "格式更正上限" : cls === "transient" ? "执行尝试上限" : "明确失败"}）` }, { now, operationId: `${opBase}:fr:${job.jobId}` });
      out.failed.push({ jobId: job.jobId, reason });
      return true;
    }
  };

  // ---------- 阶段一：对账所有非终态 attempt（running = 已 claim 在飞），先于就绪扫描
  for (const job of listJobs(runDir).filter((j) => j.status === "running")) {
    if (signal?.aborted) break;
    const attemptId = job.attemptId ?? 1;
    const requestId = job.requestId ?? `${job.jobId}@${attemptId}`;
    if (!job.receipts.some((r) => r.gate === "dispatch-intent" && r.attemptId === attemptId)) {
      assertControlContext(controlContext); // 重核租约
      appendJobReceipt(runDir, job.jobId, { gate: "dispatch-intent", receiptId: `intent:${job.jobId}:${attemptId}`, attemptId, requestId, payloadHash: job.payloadHash ?? null, inputHash: job.inputHash ?? null }, { now, operationId: `${opBase}:intent:${job.jobId}` });
      out.reconciled.push({ jobId: job.jobId, action: `补登记派发意图（同 attempt ${attemptId}，不新 attempt）` });
    }
    const info = await insp(run, { requestId });
    const cur = getJob(runDir, job.jobId) ?? job;
    switch (info?.state) {
      case "absent": // 已落意图、宿主无锚 → 同 requestId 补派发（宿主持久幂等锚去重）
        out.reconciled.push({ jobId: job.jobId, action: `宿主无锚，同 requestId ${requestId} 补派发` });
        await executeAttempt(cur);
        break;
      case "running": // 续等原任务，不另派
        wait(job.jobId, `原任务在飞（${requestId}），续等不另派`);
        break;
      case "done":
        if (cur.resultRef && cur.resultHash) { consumeSaved(cur); break; } // 结果已保存：验 hash 幂等消费
        try { // 结果未落本地：从原会话收回校验后消费，不让模型重做
          const text = await recover(run, { conversationId: info.conversationId, resultRef: info.resultRef, requestId });
          out.reconciled.push({ jobId: job.jobId, action: `从原会话 ${info.conversationId} 收回结果并消费` });
          settleDone(cur, text, info);
        } catch (e) {
          patchJob(runDir, job.jobId, { reconcileState: "awaiting_reconcile" }, { now, operationId: `${opBase}:rc:${job.jobId}` });
          wait(job.jobId, `结果收回失败（${String(e?.message ?? e).slice(0, 120)}），保持 awaiting_reconcile 待对账`);
        }
        break;
      case "failed": { // 保留终态；预算与授权内显式建下一 attempt
        const cls = classifyFailure({ status: "failed", reason: info.reason });
        if (cur.attemptId < maxExecAttempts && (cls !== "format" || (cur.formatCorrections ?? 0) < maxFormatCorrections) && budgetOpen()) {
          if (cls === "format") patchJob(runDir, job.jobId, { formatCorrections: (cur.formatCorrections ?? 0) + 1 }, { now, operationId: `${opBase}:fmt:${job.jobId}` });
          markAttemptEnd(runDir, job.jobId, { attemptId, status: "failed", reason: info.reason, now, operationId: `${opBase}:ae:${job.jobId}` });
          const na = beginAttempt(runDir, job.jobId, { kind: cls === "format" ? "format-correction" : "exec-retry", reason: info.reason, now, operationId: `${opBase}:next:${job.jobId}` });
          if (!na.ok) { out.failed.push({ jobId: job.jobId, reason: na.reason }); break; }
          out.reconciled.push({ jobId: job.jobId, action: `宿主侧失败，显式新建 attempt ${na.job.attemptId}（parent=${attemptId}）` });
          await executeAttempt(na.job);
        } else {
          markAttemptEnd(runDir, job.jobId, { attemptId, status: "failed", reason: info.reason, terminalStatus: "failed", now, operationId: `${opBase}:end:${job.jobId}` });
          out.failed.push({ jobId: job.jobId, reason: info.reason ?? "宿主侧失败且已达尝试上限" });
        }
        break;
      }
      case "cancelled": // 取消不得自动重跑：保留终态
        markAttemptEnd(runDir, job.jobId, { attemptId, status: "cancelled", reason: info.reason, terminalStatus: "cancelled", now, operationId: `${opBase}:end:${job.jobId}` });
        wait(job.jobId, `已取消（${info.reason ?? "cancelled"}），不自动重跑`);
        break;
      default: // unknown：保持 awaiting_reconcile 待办，不认为没任务后重投
        patchJob(runDir, job.jobId, { reconcileState: "awaiting_reconcile" }, { now, operationId: `${opBase}:rc:${job.jobId}` });
        wait(job.jobId, `awaiting_reconcile：宿主状态不可读（${info?.reason ?? "unknown"}），不重投`);
    }
  }

  // ---------- 阶段二：就绪扫描（取 readyJobs 前后都重核控制代次）
  assertControlContext(controlContext);
  const all = listJobs(runDir);
  const byId = new Map(all.map((j) => [j.jobId, j]));
  // 失败依赖不能当成功满足：落 blocked（幂等）
  for (const j of all.filter((j) => ["received", "queued"].includes(j.status))) {
    const depFails = (j.deps ?? []).filter((d) => byId.get(d)?.status === "failed");
    if (depFails.length) transitionJob(runDir, j.jobId, "blocked", { reason: `依赖失败：${depFails.join(",")}`, now, operationId: `${opBase}:block:${j.jobId}` });
  }
  const fresh = listJobs(runDir);
  const freshById = new Map(fresh.map((j) => [j.jobId, j]));
  const runningCount = fresh.filter((j) => j.status === "running").length;
  const room = Math.max(maxConcurrent - runningCount, 0);
  const eligible = fresh
    .filter((j) => ["received", "queued"].includes(j.status) && (j.deps ?? []).every((d) => freshById.get(d)?.status === "done"))
    .sort((a, b) => (a.stableNo ?? 0) - (b.stableNo ?? 0));
  const toRun = eligible.slice(0, room);
  for (const j of eligible.slice(room)) wait(j.jobId, `并发已满（${runningCount + toRun.length}/${maxConcurrent}），排队等待，不标 done`);
  for (const job of toRun) await executeAttempt(job);

  // ---------- 收尾：所有非终态且本轮未触碰的任务给可读等待原因（不标 done）
  for (const j of listJobs(runDir)) {
    if (["done", "failed"].includes(j.status)) continue;
    if (out.started.includes(j.jobId) || out.completed.includes(j.jobId) || out.failed.some((f) => f.jobId === j.jobId) || waited.has(j.jobId)) continue;
    if (j.status === "cancelled") wait(j.jobId, "已取消，不自动重跑");
    else if (j.status === "quarantined") wait(j.jobId, j.failReason ?? j.blockReason ?? "已隔离");
    else if (j.status === "blocked") wait(j.jobId, j.blockReason ?? "受阻");
    else if (j.status === "running") wait(j.jobId, `在飞（${j.requestId ?? "?"}），续等`);
    else {
      const depOpen = (j.deps ?? []).filter((d) => freshById.get(d)?.status !== "done");
      wait(j.jobId, depOpen.length ? `依赖未完成：${depOpen.join(",")}` : `排队等待（${j.status}）`);
    }
  }
  return out;
}
