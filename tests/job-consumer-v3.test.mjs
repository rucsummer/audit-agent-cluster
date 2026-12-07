// C05 队列不仅落账还能按原输入执行（方案 §3.2 任务attempt/派发意图/对账协议 + §9）。
// 核心断言哲学：只有 readyJobs 返回数组不算通过——必须看到 dispatch 被真实调用、结果落盘、
// 幂等消费（consumedOperationId）、销项回执齐全。崩溃恢复四处必测，每处恢复最多一个有效结果。
// 夹具自建自清于 tests/_artifacts/cluster2-v3/c05/。所有 now 注入假时钟，不真 sleep。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve, sep } from "node:path";
import { createHash } from "node:crypto";
import {
  submitJob, transitionJob, getJob, listJobs, readBoundJobResult,
  readJobPayload, beginAttempt, appendJobReceipt, markResultSaved, markConsumed,
} from "../src/job-ledger.mjs";
import { consumeReadyJobs } from "../src/job-consumer.mjs";
import { acquire } from "../src/control.mjs";
import { createControlContext, requestTrustedStop } from "../src/control-context.mjs";
import { runCtl } from "../scripts/pi-ctl.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "cluster2-v3", "c05");
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e.code ?? String(e.message); } };
const acodeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code ?? String(e.message); } };

let n = 0;
function freshRun() {
  const d = join(BASE, `case-${++n}`);
  const runDir = join(d, "run");
  const projectRoot = join(d, "proj");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(runDir, ".synthetic-run"), JSON.stringify({ kind: "synthetic", note: "C05 测试夹具" }));
  return { d, runDir, projectRoot };
}
const ID = (caller) => ({ caller, flowVersion: "flow-v2" });
function controlled(runDir, projectRoot, caller = "c05-tester") {
  acquire(runDir, caller, ID(caller));
  return createControlContext({ runDir, projectRoot, trustedCaller: caller });
}
const BUDGET = { maxMs: 600_000 };

/** 假 dispatch：记录调用，返回可配的落定结果 */
function fakeDispatch(log, byRequestId = {}) {
  return async (run, agent, prompt, opts) => {
    log.push({ agent, prompt, requestId: opts?.requestId, timeoutMs: opts?.timeoutMs });
    const r = byRequestId[opts?.requestId] ?? { status: "done", answer: `回答:${prompt}` };
    return { conversationId: `conv-${opts?.requestId}`, ...r };
  };
}
const absentInspect = async () => ({ state: "absent", conversationId: null, taskId: null, resultRef: null });

// ---------------------------------------------------------------- §9 头号测试
test("依赖链路：提交依赖任务→依赖完成→消费者实际调用 dispatch 一次（不止 readyJobs 返回数组）", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "DEP-A", agent: "doc-extractor", input: "提取合同A全文" }, { now: 1000, operationId: "op-a" });
  submitJob(runDir, { jobId: "USE-B", agent: "contract-analyst", input: "分析合同A条款", deps: ["DEP-A"] }, { now: 1001, operationId: "op-b" });
  assert.equal(getJob(runDir, "USE-B").status, "queued"); // 依赖未完成 → 排队

  const calls = [];
  const r1 = await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 2000 });
  assert.deepEqual(calls.map((c) => c.requestId), ["DEP-A@1"], "第一轮只派发 DEP-A");
  assert.deepEqual(r1.started, ["DEP-A"]);
  assert.deepEqual(r1.completed, ["DEP-A"]);
  assert.equal(getJob(runDir, "DEP-A").status, "done");
  assert.equal(getJob(runDir, "USE-B").status, "queued", "依赖未完成不派发");
  assert.ok(r1.waiting.some((w) => w.jobId === "USE-B" && /依赖/.test(w.reason)), "USE-B 等待原因可读");

  const r2 = await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 3000 });
  assert.equal(calls.length, 2, "第二轮实际调用 dispatch 一次");
  assert.equal(calls[1].prompt, "分析合同A条款", "按原输入 payload 派发，不是空任务");
  assert.equal(calls[1].agent, "contract-analyst");
  assert.deepEqual(r2.completed, ["USE-B"]);
  const jobB = getJob(runDir, "USE-B");
  assert.equal(jobB.status, "done");
  assert.equal(jobB.consumedOperationId, "consume:USE-B:1", "幂等消费键");
  // 销项证明：dispatch 回执 + 结果快照 + readBoundJobResult 绑定可验
  const rc = jobB.receipts.find((r) => r.gate === "dispatch" && r.status === "done");
  assert.ok(rc && rc.snapshot && rc.snapshotFp === rc.resultHash && rc.inputHash === jobB.inputHash);
  const text = readBoundJobResult(runDir, { jobId: "USE-B", inputHash: jobB.inputHash, resultHash: jobB.resultHash, snapshot: rc.snapshot, snapshotFp: rc.snapshotFp }, "contract-analyst");
  assert.ok(text.includes("分析合同A条款"), "结果快照含真实回答");
});

// ---------------------------------------------------------------- payload 落账
test("payload 落账：spec.input 全文写入 runDir/payloads，重启后可读回继续", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  const input = "跨段返工：缺陷 DEF-1 需要重算保证金利息，口径见底表B";
  const acc = submitJob(runDir, { jobId: "P1", agent: "verifier", input }, { now: 1000 });
  const job = acc.job;
  assert.equal(job.attemptId, 1);
  assert.equal(job.requestId, "P1@1");
  assert.equal(job.payloadHash, sha(input));
  assert.ok(job.payloadRef, "有 payloadRef");
  const abs = resolve(job.payloadRef);
  assert.ok(abs.startsWith(resolve(runDir) + sep), "payloadRef 限定在 run 工作区内");
  assert.ok(/payloads[/\\]P1-1\.json$/.test(abs), "payloads/<jobId>-<attemptId>.json 形态");
  // 模拟重启：全新进程视角只凭账本+payload 文件恢复输入
  const back = readJobPayload(runDir, getJob(runDir, "P1"));
  assert.equal(back.ok, true);
  assert.equal(back.input, input);
  // 篡改 payload 文件 → hash 失配拒执行
  writeFileSync(abs, JSON.stringify({ jobId: "P1", attemptId: 1, input: "被篡改的输入" }));
  const bad = readJobPayload(runDir, getJob(runDir, "P1"));
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "PAYLOAD_HASH_MISMATCH");
  // payloadRef 越出 runDir → submit 拒绝
  const outside = join(runDir, "..", "escape.json");
  writeFileSync(outside, "{}");
  const rej = submitJob(runDir, { jobId: "P2", agent: "verifier", input: "x", payloadRef: outside }, { now: 1002 });
  assert.equal(rej.ok, false);
  assert.match(rej.reason, /工作区|payload/i);
});

test("旧任务只有 inputHash 无 payload：标 LEGACY_PAYLOAD_MISSING 隔离，不凭 hash 或模型猜原任务", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  // 手工写一条旧形态 job 账行（无 payloadRef/attemptId）
  appendFileSync(join(runDir, "jobs.jsonl"), JSON.stringify({
    op: "job", at: new Date(1000).toISOString(),
    job: { jobId: "LEG-1", stableNo: 1, agent: "doc-extractor", action: null, inputHash: "deadbeef", deps: [], acceptance: [], receipts: [], status: "queued", createdAt: new Date(1000).toISOString(), updatedAt: new Date(1000).toISOString() },
  }) + "\n");
  const read = readJobPayload(runDir, getJob(runDir, "LEG-1"));
  assert.equal(read.ok, false);
  assert.equal(read.code, "LEGACY_PAYLOAD_MISSING");
  const calls = [];
  const r = await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 2000 });
  assert.equal(calls.length, 0, "缺 payload 不派发（不能猜）");
  assert.equal(getJob(runDir, "LEG-1").status, "quarantined");
  assert.match(getJob(runDir, "LEG-1").blockReason ?? getJob(runDir, "LEG-1").failReason ?? "", /LEGACY_PAYLOAD_MISSING/);
  assert.ok(r.waiting.some((w) => w.jobId === "LEG-1" && /LEGACY_PAYLOAD_MISSING/.test(w.reason)));
});

test("同 jobId 同 payload 幂等复用；同 jobId 异 payload 拒绝", async () => {
  const { runDir } = freshRun();
  const a1 = submitJob(runDir, { jobId: "S1", agent: "verifier", input: "同一输入" }, { now: 1000 });
  const a2 = submitJob(runDir, { jobId: "S1", agent: "verifier", input: "同一输入" }, { now: 1001 });
  assert.equal(a1.ok, true); assert.equal(a2.ok, true); assert.equal(a2.reused, true);
  const a3 = submitJob(runDir, { jobId: "S1", agent: "verifier", input: "不同输入" }, { now: 1002 });
  assert.equal(a3.ok, false);
  assert.match(a3.reason, /同号异参/);
});

// ---------------------------------------------------------------- §3.2 对账八类
test("对账①已 claim 未登记派发意图：重核租约补登记同 attempt 意图，不新 attempt", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "C1", agent: "verifier", input: "任务C1" }, { now: 1000 });
  transitionJob(runDir, "C1", "running", { operationId: "op-claim", receipt: { gate: "claim", attemptId: 1 }, now: 1001 }); // claim 后崩溃：无意图
  const calls = [];
  const r = await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 2000 });
  const job = getJob(runDir, "C1");
  assert.equal(job.attemptId, 1, "不新 attempt");
  assert.ok(job.receipts.some((x) => x.gate === "dispatch-intent" && x.attemptId === 1 && x.requestId === "C1@1"), "补登记意图");
  assert.equal(calls.length, 1, "意图无锚 → 同 requestId 补派发一次");
  assert.equal(calls[0].requestId, "C1@1");
  assert.equal(job.status, "done");
  assert.equal(r.reconciled.filter((x) => x.jobId === "C1").length >= 1, true);
});

test("对账②意图已落、inspect=absent：同 requestId 补派发（幂等锚）", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "C2", agent: "verifier", input: "任务C2" }, { now: 1000 });
  transitionJob(runDir, "C2", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  appendJobReceipt(runDir, "C2", { gate: "dispatch-intent", receiptId: "intent:C2:1", attemptId: 1, requestId: "C2@1" }, { now: 1002 });
  const calls = [];
  await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 2000 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].requestId, "C2@1", "同 requestId 补派发，不换新");
  assert.equal(getJob(runDir, "C2").status, "done");
});

test("对账③running：续等原任务，不另派", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "C3", agent: "verifier", input: "任务C3" }, { now: 1000 });
  transitionJob(runDir, "C3", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  appendJobReceipt(runDir, "C3", { gate: "dispatch-intent", receiptId: "intent:C3:1", attemptId: 1, requestId: "C3@1" }, { now: 1002 });
  const calls = [];
  const r = await consumeReadyJobs({
    run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls),
    inspect: async () => ({ state: "running", conversationId: "conv-C3@1", taskId: "t-1", resultRef: null }),
    runBudget: BUDGET, now: 2000,
  });
  assert.equal(calls.length, 0, "在飞不另派");
  assert.equal(getJob(runDir, "C3").status, "running");
  assert.ok(r.waiting.some((w) => w.jobId === "C3" && /在飞|续等/.test(w.reason)));
});

test("对账④done 且结果已保存：验 resultHash 幂等消费补成功状态；hash 失配不消费", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "C4", agent: "verifier", input: "任务C4" }, { now: 1000 });
  transitionJob(runDir, "C4", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  appendJobReceipt(runDir, "C4", { gate: "dispatch-intent", receiptId: "intent:C4:1", attemptId: 1, requestId: "C4@1" }, { now: 1002 });
  // 崩溃点③现场：结果已落本地，consume 未发生
  mkdirSync(join(runDir, "results"), { recursive: true });
  const resultRef = join(runDir, "results", "C4-1.json");
  writeFileSync(join(runDir, "results", "C4-1.json.tmp"), "x"); rmSync(join(runDir, "results", "C4-1.json.tmp"));
  writeFileSync(resultRef, JSON.stringify({ jobId: "C4", attemptId: 1, answer: "保存好的结果" }));
  markResultSaved(runDir, "C4", { attemptId: 1, resultRef, resultHash: sha(readFileSync(resultRef, "utf-8")), now: 1003 });
  const calls = [];
  const r = await consumeReadyJobs({
    run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls),
    inspect: async () => ({ state: "done", conversationId: "conv-C4@1", taskId: "t-1", resultRef: "entry:abc" }),
    runBudget: BUDGET, now: 2000,
  });
  assert.equal(calls.length, 0, "结果已在本地不重派");
  const job = getJob(runDir, "C4");
  assert.equal(job.status, "done");
  assert.equal(job.consumedOperationId, "consume:C4:1");
  assert.ok(r.completed.includes("C4"));
  // 再跑一轮：终态跳过，无二次消费
  const before = readFileSync(join(runDir, "jobs.jsonl"), "utf-8");
  await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 3000 });
  assert.equal(readFileSync(join(runDir, "jobs.jsonl"), "utf-8"), before, "重放无操作");
  // hash 失配分案：另造一任务，结果文件被改 → 不消费、待对账
  submitJob(runDir, { jobId: "C4X", agent: "verifier", input: "任务C4X" }, { now: 4000 });
  transitionJob(runDir, "C4X", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 + 4000 });
  appendJobReceipt(runDir, "C4X", { gate: "dispatch-intent", receiptId: "intent:C4X:1", attemptId: 1, requestId: "C4X@1" }, { now: 4002 });
  const refX = join(runDir, "results", "C4X-1.json");
  writeFileSync(refX, JSON.stringify({ answer: "真" }));
  markResultSaved(runDir, "C4X", { attemptId: 1, resultRef: refX, resultHash: sha("伪造的hash不匹配内容"), now: 4003 });
  const r2 = await consumeReadyJobs({
    run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls),
    inspect: async () => ({ state: "done", conversationId: "c", taskId: "t", resultRef: null }),
    runBudget: BUDGET, now: 5000,
  });
  assert.notEqual(getJob(runDir, "C4X").status, "done", "hash 失配不补成功");
  assert.ok(r2.waiting.some((w) => w.jobId === "C4X" && /失配/.test(w.reason)));
});

test("对账⑤done 但结果未落本地：从原会话收回校验后消费，不让模型重做", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "C5", agent: "verifier", input: "任务C5" }, { now: 1000 });
  transitionJob(runDir, "C5", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  appendJobReceipt(runDir, "C5", { gate: "dispatch-intent", receiptId: "intent:C5:1", attemptId: 1, requestId: "C5@1" }, { now: 1002 });
  const calls = [];
  const recoveries = [];
  const r = await consumeReadyJobs({
    run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls),
    inspect: async () => ({ state: "done", conversationId: "conv-C5@1", taskId: "t-1", resultRef: "entry:zzz" }),
    recoverResult: async (run, info) => { recoveries.push(info); return "从原会话收回的结果"; },
    runBudget: BUDGET, now: 2000,
  });
  assert.equal(calls.length, 0, "不重做");
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0].conversationId, "conv-C5@1", "从原会话收回");
  const job = getJob(runDir, "C5");
  assert.equal(job.status, "done");
  assert.equal(job.consumedOperationId, "consume:C5:1");
  assert.ok(readFileSync(job.resultRef, "utf-8").includes("从原会话收回的结果"), "收回内容落本地结果文件");
  assert.ok(r.completed.includes("C5"));
});

test("对账⑥failed：预算内显式建下一 attempt 保留 jobId 与 parent；cancelled：不自动重跑", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "C6", agent: "verifier", input: "任务C6" }, { now: 1000 });
  transitionJob(runDir, "C6", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  appendJobReceipt(runDir, "C6", { gate: "dispatch-intent", receiptId: "intent:C6:1", attemptId: 1, requestId: "C6@1" }, { now: 1002 });
  const calls = [];
  const r = await consumeReadyJobs({
    run: {}, runDir, controlContext: ctx,
    dispatch: fakeDispatch(calls, { "C6@2": { status: "done", answer: "第二次成功" } }),
    inspect: async () => ({ state: "failed", conversationId: "conv-C6@1", taskId: "t-1", resultRef: null, reason: "timeout" }),
    runBudget: BUDGET, now: 2000,
  });
  const job = getJob(runDir, "C6");
  assert.equal(job.attemptId, 2, "显式下一 attempt");
  assert.equal(job.attempts.length, 2);
  assert.equal(job.attempts[1].parentAttemptId, 1, "parent 关系保留");
  assert.equal(job.attempts[0].status, "failed");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].requestId, "C6@2");
  assert.equal(job.status, "done");
  assert.ok(r.reconciled.some((x) => x.jobId === "C6" && /attempt/.test(x.action)));
  // cancelled 分案
  submitJob(runDir, { jobId: "C6C", agent: "verifier", input: "任务C6C" }, { now: 3000 });
  transitionJob(runDir, "C6C", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 3001 });
  appendJobReceipt(runDir, "C6C", { gate: "dispatch-intent", receiptId: "intent:C6C:1", attemptId: 1, requestId: "C6C@1" }, { now: 3002 });
  const calls2 = [];
  const r2 = await consumeReadyJobs({
    run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls2),
    inspect: async () => ({ state: "cancelled", conversationId: "conv-C6C@1", taskId: "t-2", resultRef: null, reason: "aborted" }),
    runBudget: BUDGET, now: 4000,
  });
  assert.equal(calls2.length, 0, "取消不得自动重跑");
  assert.equal(getJob(runDir, "C6C").status, "cancelled", "保留取消终态");
  assert.ok(r2.waiting.some((w) => w.jobId === "C6C" && /取消/.test(w.reason)));
});

test("对账⑦unknown：保持 awaiting_reconcile 待办，不认为没任务后重投", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "C7", agent: "verifier", input: "任务C7" }, { now: 1000 });
  transitionJob(runDir, "C7", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  appendJobReceipt(runDir, "C7", { gate: "dispatch-intent", receiptId: "intent:C7:1", attemptId: 1, requestId: "C7@1" }, { now: 1002 });
  const calls = [];
  const r = await consumeReadyJobs({
    run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls),
    inspect: async () => ({ state: "unknown", conversationId: null, taskId: null, resultRef: null, reason: "存储读不出" }),
    runBudget: BUDGET, now: 2000,
  });
  assert.equal(calls.length, 0, "unknown 不重投");
  const job = getJob(runDir, "C7");
  assert.equal(job.status, "running", "不谎报终态");
  assert.equal(job.reconcileState, "awaiting_reconcile");
  assert.ok(r.waiting.some((w) => w.jobId === "C7" && /awaiting_reconcile|待对账/.test(w.reason)));
});

// ---------------------------------------------------------------- 四处崩溃
test("崩溃点①claim 后崩溃：恢复补意图+补派发，全程最多一个有效结果", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "X1", agent: "verifier", input: "崩溃任务X1" }, { now: 1000 });
  transitionJob(runDir, "X1", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  // 进程死亡（意图未落、未派发）。恢复消费：
  const calls = [];
  await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 2000 });
  assert.equal(calls.length, 1);
  assert.equal(getJob(runDir, "X1").status, "done");
  assert.equal(readdirSync(join(runDir, "results")).filter((f) => f.startsWith("X1-")).length, 1, "最多一个有效结果");
  // 再恢复一次：幂等，无新派发
  await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 3000 });
  assert.equal(calls.length, 1);
});

test("崩溃点②host 接受后崩溃：续等→落定收回，不另派", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "X2", agent: "verifier", input: "崩溃任务X2" }, { now: 1000 });
  transitionJob(runDir, "X2", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  appendJobReceipt(runDir, "X2", { gate: "dispatch-intent", receiptId: "intent:X2:1", attemptId: 1, requestId: "X2@1" }, { now: 1002 });
  // 进程死亡时宿主侧仍在跑。第一次恢复：running → 续等
  let state = "running";
  const calls = [];
  const recoveries = [];
  const deps = {
    run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls),
    inspect: async () => ({ state, conversationId: "conv-X2@1", taskId: "t", resultRef: state === "done" ? "entry:1" : null }),
    recoverResult: async (run, info) => { recoveries.push(info); return "宿主侧已完成的结果"; },
    runBudget: BUDGET,
  };
  await consumeReadyJobs({ ...deps, now: 2000 });
  assert.equal(calls.length, 0);
  state = "done";
  await consumeReadyJobs({ ...deps, now: 3000 });
  assert.equal(calls.length, 0, "全程未另派");
  assert.equal(recoveries.length, 1);
  assert.equal(getJob(runDir, "X2").status, "done");
  assert.equal(getJob(runDir, "X2").consumedOperationId, "consume:X2:1");
});

test("崩溃点③本地结果保存后崩溃：恢复只消费不重派，结果唯一", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "X3", agent: "verifier", input: "崩溃任务X3" }, { now: 1000 });
  transitionJob(runDir, "X3", "running", { receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  appendJobReceipt(runDir, "X3", { gate: "dispatch-intent", receiptId: "intent:X3:1", attemptId: 1, requestId: "X3@1" }, { now: 1002 });
  mkdirSync(join(runDir, "results"), { recursive: true });
  const ref = join(runDir, "results", "X3-1.json");
  writeFileSync(ref, JSON.stringify({ jobId: "X3", attemptId: 1, answer: "已保存未消费" }));
  markResultSaved(runDir, "X3", { attemptId: 1, resultRef: ref, resultHash: sha(readFileSync(ref, "utf-8")), now: 1003 });
  // 崩溃。恢复：
  const calls = [];
  await consumeReadyJobs({
    run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls),
    inspect: async () => ({ state: "done", conversationId: "c", taskId: "t", resultRef: "entry:9" }),
    runBudget: BUDGET, now: 2000,
  });
  assert.equal(calls.length, 0, "不重派");
  assert.equal(getJob(runDir, "X3").status, "done");
  assert.equal(readdirSync(join(runDir, "results")).filter((f) => f.startsWith("X3-")).length, 1);
});

test("崩溃点④业务消费后崩溃：重放消费是无操作，不重复写账", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "X4", agent: "verifier", input: "崩溃任务X4" }, { now: 1000 });
  const calls = [];
  await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 2000 });
  assert.equal(getJob(runDir, "X4").status, "done");
  const ledger = readFileSync(join(runDir, "jobs.jsonl"), "utf-8");
  // 崩溃后重放：终态不进入对账也不进入就绪
  const r = await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 3000 });
  assert.equal(calls.length, 1, "不二次派发");
  assert.equal(readFileSync(join(runDir, "jobs.jsonl"), "utf-8"), ledger, "账本零新增");
  assert.deepEqual(r.completed, []);
});

// ---------------------------------------------------------------- 队列语义
test("并发满：返回可读等待原因，不标 done", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "Q1", agent: "verifier", input: "q1" }, { now: 1000 });
  submitJob(runDir, { jobId: "Q2", agent: "verifier", input: "q2" }, { now: 1001 });
  const calls = [];
  const r = await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, maxConcurrent: 1, runBudget: BUDGET, now: 2000 });
  assert.equal(calls.length, 1);
  assert.ok(["received", "queued"].includes(getJob(runDir, "Q2").status), "Q2 仍在队列");
  assert.ok(r.waiting.some((w) => w.jobId === "Q2" && /并发/.test(w.reason)), "队列满等待原因可读");
});

test("失败依赖不能当成功满足：依赖失败 → 阻塞不派发", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "F-A", agent: "verifier", input: "会失败" }, { now: 1000 });
  transitionJob(runDir, "F-A", "running", { now: 1001 });
  transitionJob(runDir, "F-A", "failed", { reason: "模型错误", now: 1002 });
  submitJob(runDir, { jobId: "F-B", agent: "verifier", input: "依赖失败者", deps: ["F-A"] }, { now: 1003 });
  assert.equal(getJob(runDir, "F-B").status, "blocked");
  const calls = [];
  const r = await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch(calls), inspect: absentInspect, runBudget: BUDGET, now: 2000 });
  assert.equal(calls.length, 0);
  assert.notEqual(getJob(runDir, "F-B").status, "done");
  assert.ok(r.waiting.some((w) => w.jobId === "F-B" && /依赖失败/.test(w.reason)));
});

test("临时失败另建 attempt 保留逻辑 jobId 与 parent；执行尝试上限 3 次后终败", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "R3", agent: "verifier", input: "一直超时" }, { now: 1000 });
  const log = [];
  const dfail = async (run, agent, prompt, opts) => { log.push(opts?.requestId); return { status: "failed", reason: "timeout", conversationId: `c-${opts?.requestId}` }; };
  for (let round = 0; round < 4; round++) {
    await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: dfail, inspect: absentInspect, runBudget: BUDGET, now: 2000 + round });
  }
  const job = getJob(runDir, "R3");
  assert.equal(job.status, "failed", "上限后终败");
  assert.equal(job.attempts.length, 3, "最多 3 次执行尝试");
  assert.deepEqual(log, ["R3@1", "R3@2", "R3@3"]);
  assert.equal(job.attempts[2].parentAttemptId, 2);
  assert.match(job.failReason, /timeout|尝试上限/);
});

test("格式更正默认 2 次：截断结果触发更正 attempt，超限终败", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "FMT", agent: "verifier", input: "总被截断" }, { now: 1000 });
  const log = [];
  const dtrunc = async (run, agent, prompt, opts) => { log.push(opts?.requestId); return { status: "truncated", reason: "maxTokens 截断（stopReason=length）", conversationId: `c-${opts?.requestId}` }; };
  for (let round = 0; round < 4; round++) {
    await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: dtrunc, inspect: absentInspect, runBudget: BUDGET, now: 2000 + round });
  }
  const j = getJob(runDir, "FMT");
  assert.equal(j.status, "failed");
  assert.equal(j.formatCorrections, 2, "格式更正上限 2");
  assert.deepEqual(log, ["FMT@1", "FMT@2", "FMT@3"]);
});

// ---------------------------------------------------------------- 控制与预算
test("控制上下文：伪造上下文拒绝；takeover 后旧代次消费拒（取任务前后都重核）", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot, "A");
  submitJob(runDir, { jobId: "G1", agent: "verifier", input: "g1" }, { now: 1000 });
  assert.equal(await acodeOf(() => consumeReadyJobs({ run: {}, runDir, controlContext: { holder: "A", generation: 1 }, dispatch: fakeDispatch([]), inspect: absentInspect, runBudget: BUDGET })), "CONTROL_CONTEXT_FORGED");
  acquire(runDir, "B", ID("B"), { takeover: true });
  assert.equal(await acodeOf(() => consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch([]), inspect: absentInspect, runBudget: BUDGET })), "CONTROL_LOST");
});

test("停止栅栏：stop 后消费拒，取消/停止不被自动出队解除", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot, "A");
  submitJob(runDir, { jobId: "S-T", agent: "verifier", input: "st" }, { now: 1000 });
  await requestTrustedStop({ runDir, trustedCaller: "A", reason: "人工停止" });
  assert.ok(["CONTROL_STOPPED", "CONTROL_GENERATION_STALE"].includes(await acodeOf(() => consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch([]), inspect: absentInspect, runBudget: BUDGET, now: 2000 }))), "停止栅栏/代次前进拒消费");
  assert.equal(getJob(runDir, "S-T").status, "received", "停止后任务不被自动出队执行");
});

test("预算缺省：未显式给出运行总预算报 RUN_BUDGET_REQUIRED，不无限等", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "B1", agent: "verifier", input: "b1" }, { now: 1000 });
  assert.equal(await acodeOf(() => consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: fakeDispatch([]), inspect: absentInspect })), "RUN_BUDGET_REQUIRED");
  // 预算到期：已开始的完成，未开始的等
  submitJob(runDir, { jobId: "B2", agent: "verifier", input: "b2" }, { now: 1001 });
  const slow = async (run, agent, prompt, opts) => ({ status: "done", answer: "好", conversationId: "c" });
  const r = await consumeReadyJobs({ run: {}, runDir, controlContext: ctx, dispatch: slow, inspect: absentInspect, maxConcurrent: 1, runBudget: { deadlineAt: 2500 }, now: 2000 });
  assert.ok(r.completed.length <= 1);
});

// ---------------------------------------------------------------- pi-ctl 重投
test("pi-ctl submit 重投已有任务：返回真实状态与下一步；给预算时驱动消费者", async () => {
  const { runDir, projectRoot } = freshRun();
  const calls = [];
  const consumeCalls = [];
  const deps = {
    openRun: async () => ({ control: null, runDir, close: async () => {} }),
    dispatch: fakeDispatch(calls),
    now: () => 1000,
    consumeReadyJobs: async (opts) => { consumeCalls.push(opts); return { started: ["W1"], completed: ["W1"], failed: [], waiting: [] }; },
  };
  const base = ["--run-dir", runDir, "--project-root", projectRoot, "--caller", "pi-main"];
  await runCtl(["bind", ...base], deps);
  // 依赖未完成 → 首次 submit 排队
  const q1 = JSON.parse(await runCtl(["submit", ...base, "--job-id", "W1", "--agent", "verifier", "--input", "等待依赖", "--deps", "NOPE"], deps));
  assert.equal(q1.queued, true);
  assert.ok(q1.nextStep, "排队也给出下一步");
  // 重投：返回真实状态而非仅"已受理"
  const q2 = JSON.parse(await runCtl(["submit", ...base, "--job-id", "W1", "--agent", "verifier", "--input", "等待依赖", "--deps", "NOPE"], deps));
  assert.equal(q2.reused, true);
  assert.equal(q2.status, "queued");
  assert.match(q2.nextStep, /依赖|排队|等待/);
  assert.equal(consumeCalls.length, 0, "依赖未满足不驱动");
  // 依赖补齐后重投 + 显式预算 → 驱动消费者一次
  submitJob(runDir, { jobId: "NOPE", agent: "verifier", input: "前置" }, { now: 900 });
  transitionJob(runDir, "NOPE", "running", { now: 901 });
  transitionJob(runDir, "NOPE", "done", { now: 902 });
  const q3 = JSON.parse(await runCtl(["submit", ...base, "--job-id", "W1", "--agent", "verifier", "--input", "等待依赖", "--deps", "NOPE", "--budget-ms", "60000"], deps));
  assert.equal(q3.reused, true);
  assert.equal(consumeCalls.length, 1, "必要时驱动消费者");
  assert.equal(consumeCalls[0].runBudget.maxMs, 60000);
  assert.ok(consumeCalls[0].controlContext, "消费者带控制上下文");
  assert.deepEqual(q3.consume.completed, ["W1"]);
});
