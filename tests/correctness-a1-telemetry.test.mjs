// 正确性整改 A1＋第 0 步计量 反例测试（2026-12-07）：
// A1 病灶回放：整案 CLI 手拼 deps 缺 execProgram/findLiveProgramTask/abandonRequest/paperProbes——
// 单段 CLI（各段 defaultDeps 兜底齐全）能跑，整案（flow2-case 把缺件 deps 传给各段 service）必炸。
// 修复＝生产装配单源 productionDeps()＋各段 service 入口 assertStageDeps fail-closed。
// 第 0 步计量：派发排队/模型/缓存命中/重试/人审等待/工具与 Office 埋点＋ summarizeRunTelemetry 汇总
// （墙钟与累计工时分列、费用未知不填零、失败与恢复开销入账）。
// 夹具：mkdtemp 自建自清；零模型（假 host/假派发）；py-spawn 时限测试用真实 Python 短命令。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { productionDeps, assertStageDeps, STAGE_REQUIRED_CAPS } from "../src/flow2-deps.mjs";
import { stageArgv } from "../src/flow2-case.mjs";
import { appendCheck } from "../scripts/flow2-s3.mjs";
import { spawnPyCapture } from "../src/py-spawn.mjs";
import { recordDispatchTelemetry, summarizeRunTelemetry, readTelemetryLog, noteTelemetry } from "../src/flow2-telemetry.mjs";
import { settleDispatch } from "../src/completion-contract.mjs";
import { submitJob, transitionJob, getJob } from "../src/job-ledger.mjs";

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "a1-telemetry-"));
  return { dir, runDir: join(dir, "run"), projectRoot: join(dir, "project") };
};

// ── A1-1 装配完整性：生产工厂过全部段的能力核验（整案与单段同源的证据） ──
test("A1：productionDeps() 通过全部五段入口能力核验", () => {
  const deps = productionDeps();
  for (const stage of Object.keys(STAGE_REQUIRED_CAPS)) {
    assert.equal(assertStageDeps(stage, deps), true, `${stage} 生产装配必须过能力核验`);
  }
});

// ── A1-2 病灶反例：旧整案 CLI 手拼形状（缺 execProgram/findLiveProgramTask/abandonRequest/paperProbes）被拒 ──
test("A1 反例：旧整案 CLI 手拼 deps 形状在 S2/S3/S4 入口被 fail-closed 拒（缺什么报什么）", () => {
  // 旧 scripts/flow2-case.mjs 的逐字形状（修复前）
  const legacyCliShape = { openRun: () => {}, dispatch: () => {}, answerText: () => {}, reviewDeliverable: () => {}, now: Date.now, renderReport: () => {}, inspectReport: () => {} };
  const code = (stage) => { try { assertStageDeps(stage, legacyCliShape); return null; } catch (e) { return e; } };
  assert.equal(code("S1"), null, "S1 必需能力旧形状本就齐（G2 链不受影响）");
  assert.equal(code("S5"), null, "S5 必需能力旧形状本就齐（render/inspect 已在旧 CLI）");
  const s2 = code("S2");
  assert.equal(s2.code, "DEPS_CAPABILITY_MISSING");
  assert.deepEqual(s2.missing, ["abandonRequest"]);
  const s3 = code("S3");
  assert.deepEqual(s3.missing.sort(), ["abandonRequest", "execProgram", "findLiveProgramTask"]);
  const s4 = code("S4");
  assert.deepEqual(s4.missing.sort(), ["abandonRequest", "paperProbes", "spawnPy"]);
  assert.match(s4.message, /单段同一工厂/);
});

test("A1：缺能力报错不是深炸 TypeError——入口报 DEPS_CAPABILITY_MISSING 且点名缺失项", () => {
  try { assertStageDeps("S3", {}); assert.fail("应抛"); }
  catch (e) {
    assert.equal(e.code, "DEPS_CAPABILITY_MISSING");
    assert.ok(e.missing.includes("execProgram") && e.missing.includes("findLiveProgramTask") && e.missing.includes("abandonRequest"));
  }
  try { assertStageDeps("S9", {}); assert.fail("应抛"); }
  catch (e) { assert.equal(e.code, "DEPS_STAGE_UNKNOWN"); }
});

// ── A1-3 整案 S4 入参显式化：零问题覆盖/证否/待核从 S3 有效账派生；空目录+空账=拒 ──
test("A1 整案零问题：无片段时 S4 argv 显式携带覆盖/证否/待核说明（从 S3 有效账派生）", () => {
  const { dir, runDir, projectRoot } = mk();
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  // S3 有效账：一证否一资料不足（零证实）
  appendCheck(runDir, { programId: "P01", checkId: "P01-C1", conclusion: "refuted", exclusion: "全量逐条勾稽一致，差异为零", searchScope: "结算单全量", facts: null, jobId: "j1", at: new Date().toISOString() }, "check");
  appendCheck(runDir, { programId: "P02", checkId: "P02-C1", conclusion: "insufficient", gap: { 缺什么: "社保缴费明细", 找谁要: "人力资源部" }, jobId: "j2", at: new Date().toISOString() }, "check");
  const argv = stageArgv("S4", { projectRoot, runDir, caller: "t" });
  const zAt = argv.indexOf("--zero-coverage");
  assert.ok(zAt > 0, "无片段时须显式传 --zero-coverage（空目录不等于零问题合格）");
  assert.match(argv[zAt + 1], /2 条审计程序、2 项核查/);
  const exAt = argv.indexOf("--exclusion");
  assert.ok(exAt > 0 && argv[exAt + 1].includes("P01-C1") && argv[exAt + 1].includes("全量逐条勾稽一致"));
  const pdAt = argv.indexOf("--pending");
  assert.ok(pdAt > 0 && argv[pdAt + 1].includes("P02-C1") && argv[pdAt + 1].includes("社保缴费明细"));
  assert.equal(argv.includes("--issues-dir"), false, "无 frag 文件不传 --issues-dir（空目录不冒充输入）");
  rmSync(dir, { recursive: true, force: true });
});

test("A1 反例：无片段且 S3 有效账为空 → CASE_S4_NO_COVERAGE（不能证明程序覆盖，不伪造零问题说明）", () => {
  const { dir, runDir, projectRoot } = mk();
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(join(projectRoot, "issues"), { recursive: true }); // 空目录陷阱
  try {
    stageArgv("S4", { projectRoot, runDir, caller: "t" });
    assert.fail("应抛");
  } catch (e) {
    assert.equal(e.code, "CASE_S4_NO_COVERAGE");
    assert.match(e.message, /空目录≠零问题合格/);
  }
  rmSync(dir, { recursive: true, force: true });
});

test("A1：有真实片段时 S4 argv 走 --issues-dir（片段优先，覆盖说明随账附带不干扰主路径）", () => {
  const { dir, runDir, projectRoot } = mk();
  mkdirSync(runDir, { recursive: true });
  const issuesDir = join(projectRoot, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-ISS-1.json"), JSON.stringify({ issueId: "ISS-1", facts: "x" }), "utf-8");
  appendCheck(runDir, { programId: "P01", checkId: "P01-C1", conclusion: "confirmed", facts: "x", jobId: "j1", at: new Date().toISOString() }, "check");
  const argv = stageArgv("S4", { projectRoot, runDir, caller: "t" });
  assert.ok(argv.includes("--issues-dir"));
  assert.equal(argv[argv.indexOf("--issues-dir") + 1], issuesDir);
  rmSync(dir, { recursive: true, force: true });
});

// ── A1-4 工具挂住：超时不得当通过（TIMEOUT≠0），取消收口 ABORTED，正常命令不受影响 ──
test("A1 工具挂住：py 超时 → code=TIMEOUT（非 0，所有既有 `code!==0` 判定天然 fail-closed）", async () => {
  const r = await spawnPyCapture("-c", ["import time; time.sleep(30)"], { timeoutMs: 500 });
  assert.equal(r.code, "TIMEOUT");
  assert.equal(r.timedOut, true);
  assert.match(r.text, /超时 500ms/);
  assert.ok(r.code !== 0, "超时不得当通过");
});

test("A1 工具取消：abort signal → code=ABORTED（非 0）", async () => {
  const ac = new AbortController();
  const p = spawnPyCapture("-c", ["import time; time.sleep(30)"], { signal: ac.signal });
  setTimeout(() => ac.abort(), 100);
  const r = await p;
  assert.equal(r.code, "ABORTED");
  assert.equal(r.aborted, true);
});

test("A1 回归：正常 py 命令不受影响（code=0、输出原样、telemetry 入账）", async () => {
  const { dir, runDir } = mk();
  mkdirSync(runDir, { recursive: true });
  const r = await spawnPyCapture("-c", ["print('hello-a1')"], { telemetry: { runDir, jobId: "flow2-s4:render-list", kind: "office" } });
  assert.equal(r.code, 0);
  assert.match(r.text, /hello-a1/);
  const events = readTelemetryLog(runDir);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "office");
  assert.match(events[0].note, /exit=0/);
  assert.ok(events[0].durationMs >= 0);
  rmSync(dir, { recursive: true, force: true });
});

// ── 第 0 步计量：settleDispatch 落排队+模型事件；汇总报告墙钟/工时分列、缓存命中、失败入账 ──
test("计量：settleDispatch 写排队+模型事件（job/阶段/时长齐备），summarizeRunTelemetry 汇总正确", () => {
  const { dir, runDir } = mk();
  mkdirSync(runDir, { recursive: true });
  const spec = { jobId: "flow2-s4:wp:P01:abc123", agent: "working-paper-writer", input: "无回执要求无产物声明的输入" };
  const accepted = submitJob(runDir, spec, { now: 1000 });
  assert.equal(accepted.ok, true);
  transitionJob(runDir, spec.jobId, "running", { now: 1500 });
  const r = settleDispatch(runDir, spec, { sessionOk: true, text: "done 文本", settled: { status: "done", conversationId: "c1" }, startedAt: 1500, now: 4000 });
  assert.equal(r.ok, true);
  const events = readTelemetryLog(runDir);
  const queue = events.find((e) => e.kind === "wait" && e.jobId === spec.jobId);
  const model = events.find((e) => e.kind === "model");
  assert.ok(queue, "排队事件入账");
  assert.equal(queue.durationMs, 500); // 受理(1000)→开跑(1500)
  assert.equal(queue.stage, "S4");
  assert.ok(model, "模型事件入账");
  assert.equal(model.durationMs, 2500); // 开跑(1500)→落定(4000)
  assert.equal(model.attemptId, 1);
  // 缓存命中（复用分支口径）
  recordDispatchTelemetry(runDir, { jobId: spec.jobId, reused: true, end: 4100 }); // 合成时间线显式给 end（生产缺省 Date.now()）
  const report = summarizeRunTelemetry(runDir);
  assert.equal(report.wall.wallMs, 3100); // 首事件 1000 → 末事件 4100
  assert.equal(report.workMs, 500 + 2500); // 累计工时分列
  assert.equal(report.cacheHits.count, 1);
  assert.equal(report.freshModelCalls, 1);
  assert.equal(report.byStage.S4.count, 3);
  assert.equal(report.costUsd, null, "费用未知不填零");
  assert.ok(report.usage.note.includes("token 差分≠费用"));
  rmSync(dir, { recursive: true, force: true });
});

test("计量反例：失败与重试开销入账（不从统计剔除）", () => {
  const { dir, runDir } = mk();
  mkdirSync(runDir, { recursive: true });
  const spec = { jobId: "flow2-s3:exec:P01-U1:ff00", agent: "business-analyst", input: "x" };
  submitJob(runDir, spec, { now: 100 });
  transitionJob(runDir, spec.jobId, "running", { now: 200 });
  const r = settleDispatch(runDir, spec, { sessionOk: false, settled: { status: "error", reason: "429 Too Many Requests" }, startedAt: 200, now: 900 });
  assert.equal(r.ok, false);
  noteTelemetry({ eventId: "retry:x:1", jobId: spec.jobId, kind: "retry", start: 900, end: 1900, note: "重派原因：硬违约（receipt-false）换号重派（第 1 次 → 2 次）" }, { runDir });
  const report = summarizeRunTelemetry(runDir);
  assert.equal(report.failures.count, 1, "失败派发计入 failures");
  assert.equal(report.throttled429.count, 1, "429 识别入账");
  assert.equal(report.kinds.retry.count, 1);
  assert.equal(report.kinds.retry.durationMs, 1000, "重试（恢复）开销入账");
  rmSync(dir, { recursive: true, force: true });
});

test("计量：人审等待——停线挂 wait-begin（幂等首次），批准落全程时长", async () => {
  const { dir, runDir, projectRoot } = mk();
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const { reviewDeliverable } = await import("../src/review.mjs");
  const { acquire } = await import("../src/control.mjs");
  const acq = acquire(runDir, "t-main", { caller: "t-main", flowVersion: "flow-v2", projectRoot });
  assert.equal(acq.ok, true);
  const run = { cwd: projectRoot, runDir, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) } };
  const r1 = await reviewDeliverable(run, { stage: "S1", g: "G2", label: "t", deliverables: [], revise: async () => {} });
  assert.equal(r1.awaitingClearance, true, "flow-v2 无确认即停线");
  const waits = readTelemetryLog(runDir).filter((e) => e.kind === "human_review");
  assert.equal(waits.length, 1);
  assert.match(waits[0].note, /wait-begin/);
  // 再停一次不重复记（eventId 幂等）
  await reviewDeliverable(run, { stage: "S1", g: "G2", label: "t", deliverables: [], revise: async () => {} });
  assert.equal(readTelemetryLog(runDir).filter((e) => e.kind === "human_review").length, 1);
  // 人工确认后批准 → 记录全程等待
  const { humanConfirm } = await import("../src/gates.mjs");
  syntheticConfirm(runDir, { stage: "S1", g: "G2", matter: "t 通过确认", approver: "测试员" });
  const r2 = await reviewDeliverable(run, { stage: "S1", g: "G2", label: "t", deliverables: [], revise: async () => {} });
  assert.equal(r2.approved, true);
  const done = readTelemetryLog(runDir).filter((e) => e.kind === "human_review" && /人工确认完成/.test(e.note ?? ""));
  assert.equal(done.length, 1);
  assert.ok(done[0].start <= done[0].end);
  rmSync(dir, { recursive: true, force: true });
});
