// C10 收官派复盘官（方案 §14）：dispatchRetrospective 经 job-ledger 受理 + payload 五件齐备 + 归口人必填；
// 候选规则/故障改进 outputClass=candidate 不直接入制度或生产规则。夹具自建自清于 tests/_artifacts/cluster2-v3/c10/。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { dispatchRetrospective, onCaseComplete, recordTelemetry, RETRO_CANDIDATE_DISCIPLINE } from "../src/flow2-telemetry.mjs";
import { listJobs, readJobPayload } from "../src/job-ledger.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "cluster2-v3", "c10", "retro");
let n = 0;
const freshDir = () => {
  const d = join(BASE, `t-${++n}`);
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
  return d;
};

const payload = (over = {}) => ({
  projectId: "p1", runId: "run-1",
  execution: { history: [{ stage: "S1", resultRef: "case-results/001-S1.json" }], telemetry: { totals: { events: 5 } } },
  defects: [{ defectId: "DR-1", note: "版式缺陷" }],
  refuted: [{ suspicionId: "S-1", basis: "凭证已提供" }],
  newFindings: [{ findingId: "F-1" }],
  costSummary: { costUsd: null, costNote: "费用未知：未接计费模型", tokens: { input: 350, output: 120, reasoning: 5 } },
  owner: "audit-lead-zhang",
  ...over,
});

const jobsOf = (runDir) => readFileSync(join(runDir, "jobs.jsonl"), "utf-8").trim().split("\n").map(JSON.parse);

test("payload 齐备+归口人 → 复盘任务经 job-ledger 受理落账，归口人与候选标记入 payload", () => {
  const d = freshDir();
  const r = dispatchRetrospective(d, payload());
  assert.equal(r.ok, true);
  assert.equal(r.jobId, "retro:run-1", "jobId 稳定（同案一号）");
  const jobs = listJobs(d);
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.equal(job.agent, "复盘官");
  assert.equal(job.action, "case-retrospective");
  assert.ok(["received", "queued", "running"].includes(job.status), "受理即入状态机");
  const body = readJobPayload(d, job);
  assert.equal(body.input.owner, "audit-lead-zhang", "归口人字段入 payload");
  assert.equal(body.input.outputClass, "candidate", "候选标记：不直接入制度或生产规则");
  assert.equal(body.input.discipline, RETRO_CANDIDATE_DISCIPLINE);
  assert.deepEqual(Object.keys(body.input).sort(), ["costSummary", "defects", "discipline", "execution", "newFindings", "outputClass", "owner", "projectId", "refuted", "runId"].sort(), "五件+归口人+候选纪律齐备");
  assert.ok(Array.isArray(job.acceptance) && job.acceptance.length >= 2, "验收口径随账");
});

test("payload 缺件 → RETRO_PAYLOAD_INCOMPLETE，账上一行不落", () => {
  const d = freshDir();
  const r = dispatchRetrospective(d, payload({ defects: undefined, costSummary: null }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /RETRO_PAYLOAD_INCOMPLETE/);
  assert.match(r.reason, /defects/);
  assert.match(r.reason, /costSummary/);
  assert.equal(listJobs(d).length, 0, "缺件不受理");
});

test("缺归口人 → RETRO_OWNER_REQUIRED，账上一行不落", () => {
  const d = freshDir();
  for (const owner of [undefined, null, "", "   "]) {
    const r = dispatchRetrospective(d, payload({ owner }));
    assert.equal(r.ok, false, `owner=${JSON.stringify(owner)} 拒`);
    assert.match(r.reason, /RETRO_OWNER_REQUIRED/);
  }
  assert.equal(listJobs(d).length, 0);
});

test("同案同参重复派发：job-ledger 同号同参复用，不重复执行", () => {
  const d = freshDir();
  const p = payload();
  const r1 = dispatchRetrospective(d, p);
  const r2 = dispatchRetrospective(d, p);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r2.reused, true, "同号同参 → 复用受理");
  assert.equal(listJobs(d).length, 1, "账上仍只有一条复盘任务");
  assert.equal(jobsOf(d).filter((l) => l.op === "job").length, 1, "jobs.jsonl 不重复落账行");
});

test("onCaseComplete 从 case-state 组装 payload：执行历史/缺陷/费用摘要进账，遥测持久账进费用摘要", () => {
  const d = freshDir();
  recordTelemetry({ eventId: "m1", kind: "model", start: 0, end: 100, usage: { input: 100, output: 50, reasoning: 5 }, cost: null }, { runDir: d });
  recordTelemetry({ eventId: "t1", kind: "tool", start: 100, end: 400, usage: null, cost: null }, { runDir: d });
  const state = {
    projectId: "p1", runId: "run-9",
    history: [{ stage: "S1", resultRef: "case-results/001-S1.json" }, { stage: "S5", resultRef: "case-results/005-S5.json" }],
    artifacts: { S1: { resultRef: "case-results/001-S1.json" } },
    retrospectiveOwner: "audit-lead-zhang",
    defects: [{ defectId: "DR-9" }], refuted: [], newFindings: [{ findingId: "F-9" }],
  };
  const r = onCaseComplete({ runDir: d, state, result: { reportRevision: "rpt-v3" } });
  assert.equal(r.ok, true);
  assert.equal(r.jobId, "retro:run-9");
  assert.equal(r.payload.execution.history.length, 2, "本案执行摘要入 payload");
  assert.equal(r.payload.execution.reportRevision, "rpt-v3");
  assert.deepEqual(r.payload.defects, [{ defectId: "DR-9" }], "缺陷入 payload");
  assert.equal(r.payload.costSummary.tokens.input, 100, "遥测费用摘要经持久账组装（重启后仍在）");
  assert.equal(r.payload.costSummary.costUsd, null, "未接计费模型：费用未知不估算");
  assert.match(r.payload.costSummary.costNote, /费用未知/);
  assert.equal(r.payload.costSummary.durationMs, 400);
  const job = listJobs(d)[0];
  assert.equal(readJobPayload(d, job).input.owner, "audit-lead-zhang");
});

test("onCaseComplete 无归口人 → 派发拒、ok:false 返回原因（不抛不炸整案，由调用方落事件+挂 pending）", () => {
  const d = freshDir();
  const r = onCaseComplete({ runDir: d, state: { runId: "run-10", history: [], artifacts: {} }, result: {} });
  assert.equal(r.ok, false);
  assert.match(r.reason, /RETRO_OWNER_REQUIRED/);
  assert.equal(listJobs(d).length, 0, "缺归口人不落账");
});

test("deps.dispatchRetrospective 替身可注入（接线自证：调用方给的派发函数被真实调用且收到完整 payload）", () => {
  const d = freshDir();
  const seen = [];
  const r = onCaseComplete({
    runDir: d,
    state: { runId: "run-11", history: [{ stage: "S1" }], artifacts: {}, retrospectiveOwner: "someone" },
    result: { reportRevision: "rpt-v1" },
    deps: { dispatchRetrospective: (rd, p) => { seen.push({ rd, p }); return { ok: true, jobId: "retro:run-10", reused: false }; } },
  });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].rd, d);
  assert.equal(seen[0].p.owner, "someone");
  assert.ok(seen[0].p.execution && seen[0].p.costSummary, "替身收到齐备 payload");
});
