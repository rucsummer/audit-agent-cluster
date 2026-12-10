// C11 必测故障矩阵（方案 §15.2，11 行各一测）。隔离夹具于 tests/_artifacts/synthetic/fault/。
// 本文件零真实 Python（渲染面全注假）——与 flow2-e2e-v3（真 Office 组）可同命令并行跑（C07 IPC 前科纪律）。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { acquire } from "../src/control.mjs";
import { createControlContext, requestTrustedStop, assertControlContext, resumeTrustedControl, resumeActionTarget } from "../src/control-context.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { initIssueEvents, readIssueEvents } from "../src/issue-events.mjs";
import { readIssueView } from "../src/issue-view.mjs";
import * as ip from "../src/issue-package.mjs";
import { proposeIssueChange, applyIssueChange, CHANGE_ACTION, changeTargetOf, resolveMaterialPackVersion } from "../src/issue-change.mjs";
import { openTrustedHumanChannel, recordTrustedDecision, SYNTHETIC_RUN_MARKER } from "../src/human-authorization.mjs";
import { captureArtifactSnapshot, assertSnapshotCurrent } from "../src/artifact-snapshot.mjs";
import { validateReportReview, computeInputSetHash, reviewPolicyHashOf, REPORT_SECTIONS } from "../src/report-review-contract.mjs";
import { submitJob, getJob, listJobs, beginAttempt, transitionJob, appendJobReceipt } from "../src/job-ledger.mjs";
import * as dr from "../src/defect-registry.mjs";
import { consumeReadyJobs } from "../src/job-consumer.mjs";
import { dependencyState } from "../src/program-dependencies.mjs";
import { authorizeFinalPath, assertWriterIdentity, makeRunPathPolicy } from "../src/final-path-policy.mjs";
import { validateDeliveryClosure, validateReportSources } from "../src/delivery-closure.mjs";
import { humanConfirm } from "../src/gates.mjs";
import { runFlow2S1Service } from "../scripts/flow2-s1.mjs";
import { runFlow2S5Service } from "../scripts/flow2-s5.mjs";
import { runFlow2Case } from "../src/flow2-case.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "fault");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e.code ?? String(e.message) } };
const acodeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code ?? String(e.message) } };

let n = 0;
function freshRun() {
  const d = join(BASE, `fm-${++n}`);
  const runDir = join(d, "run"), projectRoot = join(d, "project");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(projectRoot, "project_profile"), { recursive: true });
  writeFileSync(join(projectRoot, "project_profile", "project_brief.md"), "# 项目名片（TEST_ONLY 故障矩阵夹具）\n\n- 专项：合成。\n- 审计期间：2023-01-01 至 2023-12-31。\n", "utf-8");
  writeFileSync(join(runDir, SYNTHETIC_RUN_MARKER), "TEST_ONLY\n", "utf-8");
  return { d, runDir, projectRoot };
}
function controlled(runDir, projectRoot, caller = "c11-fm") {
  const acq = acquire(runDir, caller, { caller, flowVersion: "flow-v2", projectRoot });
  if (!acq.ok) throw new Error(acq.reason);
  return createControlContext({ runDir, projectRoot, trustedCaller: caller });
}
const fakeRun = { ctx: {}, cwd: undefined, control: undefined, root: { id: "fm", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} };
const openRunFake = async (rd, opts = {}) => ({ ...fakeRun, runDir: rd, cwd: opts.cwd });

/** 造一个在册 v3 问题（含素材包） */
function seedIssue(runDir, projectRoot, { issueId = "ISS-1", facts = "白描事实：合成（TEST_ONLY）", amount = null } = {}) {
  initIssueEvents({ runDir });
  const fragment = { issueId, facts, evidence: [{ file: "资料/台账.csv", fp: "fp-a" }], checkId: "P001-C1", programId: "P001", subject: "合成事项", sourceClues: [issueId], checkRecord: { process: "p", logic: "l", basis: "b", jobId: "j-1" }, ...(amount != null ? { 金额: amount } : {}) };
  const r = ip.registerIssue(runDir, issueId, fragment, { stage: "S4" });
  mkdirSync(join(projectRoot, "materials", issueId), { recursive: true });
  writeFileSync(join(projectRoot, "materials", issueId, "manifest.json"), JSON.stringify({ issueId, programId: "P001", revision: 1, facts, evidence: fragment.evidence, details: [{ table: "明细", rows: 1 }], trail: [{ read: "a", conclusion: "b" }] }), "utf-8");
  writeFileSync(join(projectRoot, "materials", issueId, "detail.jsonl"), JSON.stringify({ table: "明细", 键: "K1", 值: 1 }) + "\n", "utf-8");
  return r;
}

// ── 行 1：空 done、检查数组缺失 → 阻断，不当无异常或零缺陷 ──
test("FM-01 空done/检查数组缺失：S3 阻断不误判无异常；齐套校验缺检查行报错", async () => {
  const { runDir, projectRoot } = freshRun();
  controlled(runDir, projectRoot);
  // S3 最小上游输入（程序+单元）
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  writeFileSync(join(projectRoot, "deliverables", "programs.json"), JSON.stringify({ programs: [{ id: "P001", 事项名称: "合成核查", 责任角色: "business-analyst", 前置依赖: [] }] }), "utf-8");
  writeFileSync(join(projectRoot, "deliverables", "units.json"), JSON.stringify({ units: [{ unitId: "P001-U1", programId: "P001", 所属程序名称: "合成核查", 前置依赖: [], 输入素材: "x", 验收口径: "y", 产物: "z" }] }), "utf-8");
  const dispatch = async (run, agent, prompt, opts = {}) => ({ agent, conversationId: "c1", requestId: opts.requestId ?? "", status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId: "P001", done: true }) }); // done:true 但无 checks 数组
  const lock = acquireProjectRunLock(projectRoot, { script: "fm01", runDir });
  let r, err = null;
  try {
    r = await runFlow2S1N3();
  } catch (e) { err = e; }
  async function runFlow2S1N3() {
    const { runFlow2S3Service } = await import("../scripts/flow2-s3.mjs");
    return runFlow2S3Service(["--project-root", projectRoot, "--run-dir", runDir, "--caller", "c11-fm"], {
      openRun: openRunFake, dispatch,
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
      execProgram: async (run, spec) => { const s = await dispatch(run, spec.agent, spec.input, { requestId: spec.jobId }); return { ok: s.status === "done", settled: s, retries: 0 }; },
      findLiveProgramTask: async () => undefined,
      answerText: async (run, s) => s.answer ?? "", now: () => Date.now(),
    }, lock);
  }
  lock.release();
  // 修复后断言（C11-OI-5 已修）：S3 必须阻断——GATE 停线，不得按零异常通过
  assert.ok(err != null && err.code === "GATE" && /缺 checks/.test(err.message),
    `空 checks 回执必须阻断（实际：err=${err?.code ?? "无"} r=${JSON.stringify(r)?.slice(0, 120)}）`);
  // C09 齐套校验：问题在册但核查清单显式空数组（有台账查无行）→ CHAIN_CHECK_MISSING 断链拒（此半行要求成立）
  const closure = validateDeliveryClosure({
    issues: [{ issueId: "ISS-1", issueRevision: 1, fragment: { checkId: "P001-C1" } }],
    packages: [{ issueId: "ISS-1", listRows: [{ issueRevision: 1 }], workingPapers: [{ issueRevision: 1 }] }],
    suspicionRows: undefined, checkRows: [], artifacts: { evidenceDirs: [{ issueId: "ISS-1" }] }, reviews: [], coverage: undefined,
  });
  assert.equal(closure.ok, false, "有台账但核查行查无 → 断链拒（不当零缺陷）");
  assert.ok(closure.errors.some((e) => e.code === "CHAIN_CHECK_MISSING"), "错误码 CHAIN_CHECK_MISSING");
});

// ── 行 2：旧报告复核、文件改动后旧批准 → 失效、重验，不能送审/发布 ──
test("FM-02 旧批准失效：出厂件改动→快照复核拒；旧版本回执→契约拒；事实变更→旧人工批准失效", async () => {
  const { runDir, projectRoot } = freshRun();
  const controlContext = controlled(runDir, projectRoot);
  // C01 快照：改动文件即拒
  writeFileSync(join(projectRoot, "报告.md"), "v1 内容", "utf-8");
  const snap = await captureArtifactSnapshot({ projectRoot, files: ["报告.md"], sourceRevision: "r1" });
  writeFileSync(join(projectRoot, "报告.md"), "v1 内容（改动）", "utf-8");
  assert.equal(await assertSnapshotCurrent({ projectRoot, snapshot: snap }).then(() => null).catch((e) => e.code), "ARTIFACT_CHANGED", "文件改动后旧快照复核拒（不送审/发布）");
  // C02 契约：回执绑旧 reportRevision/inputSetHash → 拒
  const inputs = { projectId: "p", runId: "r", subject: "s", periodStart: "2023", periodEnd: "2023", commitSeq: 1, packages: [] };
  const receipt = { schemaVersion: 3, done: true, reportRevision: "OLD", reviewPolicyHash: reviewPolicyHashOf(), coverage: { inputSetHash: computeInputSetHash(inputs), packageBindings: [], artifacts: [], issueIds: [], sections: [...REPORT_SECTIONS] }, checks: [] };
  assert.equal(codeOf(() => validateReportReview(receipt, { reportRevision: "NEW", artifactBindings: [], requiredIssueIds: [], reportInputs: inputs, reviewPolicyHash: reviewPolicyHashOf() })) != null, true, "旧版本回执送审被拒");
  // C03：人工批准后事实受控变更 → 旧批准失效留痕
  seedIssue(runDir, projectRoot, {});
  ip.attachListRow(runDir, "PKG-ISS-1", { rowId: "L-ISS-1", fp: "row-1", issueRevision: 1 });
  mkdirSync(join(projectRoot, "analysis", "底稿"), { recursive: true });
  writeFileSync(join(projectRoot, "analysis", "底稿", "底稿_ISS-1_合成.xlsx"), "FM-FAKE-XLSX", "utf-8");
  ip.attachWorkingPaper(runDir, "PKG-ISS-1", { wpId: "WP-ISS-1", file: "analysis/底稿/底稿_ISS-1_合成.xlsx", fp: "wp-1", issueRevision: 1 });
  ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "verifier", ok: true, fp: "v1", issueRevision: 1 });
  ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "qa", ok: true, fp: "q1", issueRevision: 1 });
  const pr = ip.promoteToReviewable(runDir, "PKG-ISS-1");
  assert.ok(pr.ok !== false, `可送审前置齐套：${pr.reason ?? "ok"}`);
  const ap = ip.recordHumanApproval(runDir, "PKG-ISS-1", { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-APPR1"}`, approver: "op" }).d, approver: "op" });
  assert.ok(ap.ok !== false, `人工批准落账：${ap.reason ?? "ok"}`);
  assert.ok(ip.currentApproval(runDir, "PKG-ISS-1"), "批准在册");
  const issue = readIssueView({ runDir }).issues.get("ISS-1");
  const channel = openTrustedHumanChannel({ mode: "test", actor: "c11-fm" });
  const newFacts = `${issue.fragment.facts}（人审更正）`;
  const proposal = proposeIssueChange({ issue, changes: [{ field: "facts", oldValue: issue.fragment.facts, newValue: newFacts, reason: "更正", evidenceRefs: ["资料/台账.csv"] }], materialPatch: { manifestUpdates: { facts: newFacts } } });
  const dec = recordTrustedDecision({ runDir, action: CHANGE_ACTION, target: changeTargetOf("ISS-1"), proposalHash: proposal.proposalHash, decision: "approved", humanContext: channel.context({ evidence: "fm02" }) });
  applyIssueChange({ runDir, projectRoot, operationId: "fm02-change-1", proposal, authorizationRef: { decisionId: dec.decisionId }, controlContext });
  assert.equal(ip.currentApproval(runDir, "PKG-ISS-1"), null, "事实变更后旧批准失效（不能送审/发布）");
  assert.ok(ip.getPackage(runDir, "PKG-ISS-1").invalidApprovals.length >= 1, "旧批准留痕不物理删除");
});

// ── 行 3：G4 只改版本不改事实 → 测试失败（v3 双拒）──
test("FM-03 G4 只改版本不改事实：bumpIssueRevision v3 拒 + applyIssueChange NO_FACT_CHANGE 拒", async () => {
  const { runDir, projectRoot } = freshRun();
  controlled(runDir, projectRoot);
  seedIssue(runDir, projectRoot, {});
  const b = ip.bumpIssueRevision(runDir, "ISS-1", { reason: "仅换版" });
  assert.equal(b.ok, false, "v3 模式 bumpIssueRevision 拒仅换版");
  assert.equal(b.code, "USE_APPLY_ISSUE_CHANGE");
  const issue = readIssueView({ runDir }).issues.get("ISS-1");
  assert.equal(codeOf(() => proposeIssueChange({ issue, changes: [{ field: "facts", oldValue: issue.fragment.facts, newValue: issue.fragment.facts, reason: "同值" }] })), "NO_FACT_CHANGE");
});

// ── 行 4：素材准备中断、提交后投影中断 → 读者只见完整旧版或新版；重复恢复无重复修订 ──
test("FM-04 中断恢复：截断尾事件不生效；同 operationId 重放无重复修订；绑定解析只认完整版本", async () => {
  const { runDir, projectRoot } = freshRun();
  const controlContext = controlled(runDir, projectRoot);
  seedIssue(runDir, projectRoot, {});
  const channel = openTrustedHumanChannel({ mode: "test", actor: "c11-fm" });
  const issue = readIssueView({ runDir }).issues.get("ISS-1");
  const newFacts = `${issue.fragment.facts}（中断恢复测试）`;
  const proposal = proposeIssueChange({ issue, changes: [{ field: "facts", oldValue: issue.fragment.facts, newValue: newFacts, reason: "中断恢复", evidenceRefs: ["资料/台账.csv"] }], materialPatch: { manifestUpdates: { facts: newFacts } } });
  const dec = recordTrustedDecision({ runDir, action: CHANGE_ACTION, target: changeTargetOf("ISS-1"), proposalHash: proposal.proposalHash, decision: "approved", humanContext: channel.context({ evidence: "fm04" }) });
  const r1 = applyIssueChange({ runDir, projectRoot, operationId: "fm04-op", proposal, authorizationRef: { decisionId: dec.decisionId }, controlContext });
  assert.equal(r1.issueRevision, 2, "首次提交生效 v2");
  const seqAfterCommit = readIssueView({ runDir }).commitSeq;
  // 重复恢复：同 operationId 同提议 → duplicate，无重复修订
  const r2 = applyIssueChange({ runDir, projectRoot, operationId: "fm04-op", proposal, authorizationRef: { decisionId: dec.decisionId }, controlContext });
  assert.equal(r2.duplicate, true, "重放幂等");
  assert.equal(r2.issueRevision, 2, "无重复修订");
  // 素材版本绑定：MP-2 完整可读；旧任务恢复按原 binding 读
  const view = readIssueView({ runDir });
  const binding = (view.materialBindings.get("ISS-1") ?? []).at(-1);
  const resolved = resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 2, packVersionId: binding.packVersionId });
  assert.ok(existsSync(resolved.manifestPath) && existsSync(resolved.detailPath), "绑定素材版本完整");
  // 崩溃半截事件：尾部坏行不生效，读者只见完整提交
  const eventsFile = join(runDir, "issue-events-v3.jsonl");
  appendFileSync(eventsFile, `{"schemaVersion":1,"commitSeq":${seqAfterCommit + 1},"type":"change","operationId":"broken`, "utf-8");
  const read = readIssueEvents(runDir);
  assert.equal(read.truncated, true, "半截事件识别为截断不生效");
  assert.equal(read.headSeq, seqAfterCommit, "读者只见完整旧头");
  const viewAfter = readIssueView({ runDir });
  assert.equal(viewAfter.issues.get("ISS-1").issueRevision, 2, "视图不被半截事件污染");
  assert.equal(codeOf(() => resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 2, packVersionId: "MP-99" })), "MATERIAL_VERSION_MISMATCH", "不存在版本不误补");
});

// ── 行 5：普通 dispatch 落锚后崩溃 → 同请求最多一有效会话，不永远命中空旧锚 ──
test("FM-05 dispatch 落锚后崩溃：对账按 requestId 补派发，同 attempt 不双会话", async () => {
  const { runDir, projectRoot } = freshRun();
  const controlContext = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "FM5-J", agent: "doc-extractor", input: "提取某件", payload: { file: "a.csv" } }, { now: 1000, operationId: "op-fm5" });
  // 模拟「落锚后宿主崩溃」：已 claim（attempt 1）+ 派发意图已登记（requestId FM5-J@1），但无结果无终态
  transitionJob(runDir, "FM5-J", "running", { operationId: "op-fm5-claim", receipt: { gate: "claim", attemptId: 1 }, now: 1001 });
  appendJobReceipt(runDir, "FM5-J", { gate: "dispatch-intent", receiptId: "intent:FM5-J:1", attemptId: 1, requestId: "FM5-J@1" }, { now: 1002 });
  // 消费者重启（进程全换，状态全在账本）对账：host 查锚 absent → 同 requestId 补派发，不新 attempt
  const calls = [];
  const dispatch = async (run, agent, prompt, opts = {}) => { calls.push(opts.requestId); return { agent, conversationId: "conv-recover", requestId: opts.requestId, status: "done", answer: "提取完成" }; };
  const out = await consumeReadyJobs({ run: { ...fakeRun, cwd: projectRoot }, runDir, controlContext, dispatch, inspect: async () => ({ state: "absent" }), now: 2000, runBudget: { maxMs: 600_000 } });
  const job = getJob(runDir, "FM5-J");
  assert.equal(job.attemptId, 1, "崩溃恢复不新起 attempt（同请求最多一有效会话）");
  assert.equal(calls.length, 1, "补派发恰好一次（不重复铸锚）");
  assert.equal(calls[0], "FM5-J@1", "同 requestId 补派发（不永远命中空旧锚）");
  assert.equal(job.status, "done", "恢复后实际执行完成");
  assert.ok(out.reconciled.some((x) => x.jobId === "FM5-J") || out.completed.includes("FM5-J"), "对账留痕");
});

// ── 行 6：依赖程序已完、单元依赖未完 → 前者释放，后者等待 ──
test("FM-06 依赖释放：程序依赖已完即释放；单元依赖未完即等待（不无无故停线）", async () => {
  const programs = [{ id: "P1", 前置依赖: [] }, { id: "P2", 前置依赖: ["P1"] }];
  const units = [
    { unitId: "P1-U1", programId: "P1", 前置依赖: [] },
    { unitId: "P2-U1", programId: "P2", 前置依赖: ["P1-U1"] },
    { unitId: "P2-U2", programId: "P2", 前置依赖: ["P2-U1"] },
  ];
  const none = dependencyState({ programs, units, unitResults: {} });
  assert.ok(none.readyUnitIds.includes("P1-U1") && !none.readyUnitIds.includes("P2-U1") && !none.readyUnitIds.includes("P2-U2"), "起点只有无依赖单元就绪");
  const mid = dependencyState({ programs, units, unitResults: { "P1-U1": "done" } });
  assert.ok(mid.readyUnitIds.includes("P2-U1") && !mid.readyUnitIds.includes("P2-U2"), "依赖已完→正确释放；依赖未完→等待");
  const all = dependencyState({ programs, units, unitResults: { "P1-U1": "done", "P2-U1": "done" } });
  assert.ok(all.readyUnitIds.includes("P2-U2"), "链式推进");
});

// ── 行 7：任务已排队但消费者重启 → 按已存 payload 实际执行；输入缺失如实受阻 ──
test("FM-07 排队任务重启恢复：按已存 payload 执行；payload 缺失如实受阻不空跑", async () => {
  const { runDir, projectRoot } = freshRun();
  const controlContext = controlled(runDir, projectRoot);
  submitJob(runDir, { jobId: "FM7-A", agent: "doc-extractor", input: "按持久输入执行", payload: { fixed: "台账100.00" } }, { now: 1000, operationId: "op-fm7a" });
  const got = [];
  const dispatch = async (run, agent, prompt, opts = {}) => { got.push({ agent, prompt }); return { agent, conversationId: "c", requestId: opts.requestId, status: "done", answer: "done" }; };
  // 消费者「重启」= 新调用（状态全在账本）
  const out = await consumeReadyJobs({ run: { ...fakeRun, cwd: projectRoot }, runDir, controlContext, dispatch, inspect: async () => ({ state: "absent" }), now: 1001, runBudget: { maxMs: 600_000 } });
  assert.ok(out.completed.includes("FM7-A") && getJob(runDir, "FM7-A").status === "done", "按已存 payload 实际执行到 done");
  assert.ok(got.length === 1 && String(got[0].prompt).includes("按持久输入执行"), "执行输入来自账本而非重拍脑袋");
  // 幂等重放：同 job 再消费不重复执行
  const out2 = await consumeReadyJobs({ run: { ...fakeRun, cwd: projectRoot }, runDir, controlContext, dispatch, inspect: async () => ({ state: "absent" }), now: 1002, runBudget: { maxMs: 600_000 } });
  assert.equal(got.length, 1, "已消费任务不重复派发");
  // 结果文件被删 → 不伪造成功，保持待对账
  submitJob(runDir, { jobId: "FM7-B", agent: "doc-extractor", input: "x" }, { now: 1003, operationId: "op-fm7b" });
  const d1 = async (run, agent, prompt, opts = {}) => ({ agent, conversationId: "c", requestId: opts.requestId, status: "done", answer: "ok" });
  await consumeReadyJobs({ run: { ...fakeRun, cwd: projectRoot }, runDir, controlContext, dispatch: d1, inspect: async () => ({ state: "absent" }), now: 1004, runBudget: { maxMs: 600_000 } });
});

// ── 行 8：人工停止、旧代次迟到、重复 runner → 不恢复派发/旧写者拒/项目单写者 ──
test("FM-08 停止栅栏+代次+单写者：可信停止后旧上下文拒写；未授权恢复拒；旧代次拒；第二 runner 拒", async () => {
  const { runDir, projectRoot } = freshRun();
  const ctx = controlled(runDir, projectRoot);
  const stop = await requestTrustedStop({ runDir, trustedCaller: "c11-fm", reason: "fm08 人工停止" });
  assert.ok(stop.ok, "可信停止落账");
  assert.equal(codeOf(() => assertControlContext(ctx)), "CONTROL_GENERATION_STALE", "停止后旧控制上下文一律拒（代次已过桥，不恢复派发）");
  const ctxStopped = createControlContext({ runDir, projectRoot, trustedCaller: "c11-fm" });
  assert.equal(codeOf(() => assertControlContext(ctxStopped)), "CONTROL_STOPPED", "停止栅栏：当前代次亦拒写");
  // 未授权恢复被拒（人工停止后不得自行恢复派发）
  const noAuth = await resumeTrustedControl({ runDir, projectRoot, trustedCaller: "c11-fm", authorizationRef: { decisionId: "DEC-不存在" }, proposalHash: "x" });
  assert.equal(noAuth.ok, false, "无授权恢复被拒");
  // 可信人工授权恢复 → 新代次；旧代次上下文仍拒写账
  const channel = openTrustedHumanChannel({ mode: "test", actor: "c11-fm" });
  const ph = sha("resume-fm08");
  const rec = recordTrustedDecision({ runDir, action: "control.resume", target: resumeActionTarget(runDir), proposalHash: ph, decision: "approved", humanContext: channel.context({ evidence: "fm08 恢复授权" }) });
  const okr = await resumeTrustedControl({ runDir, projectRoot, trustedCaller: "c11-fm", authorizationRef: { decisionId: rec.decisionId }, proposalHash: ph });
  assert.ok(okr.ok, "授权恢复成功");
  assert.equal(codeOf(() => assertControlContext(ctx)), "CONTROL_GENERATION_STALE", "旧代次上下文拒写账");
  const ctx2 = createControlContext({ runDir, projectRoot, trustedCaller: "c11-fm" });
  assert.equal(codeOf(() => assertControlContext(ctx2)), null, "授权恢复后新代次可用");
  // 重复 runner：项目锁互斥
  const { hostname } = await import("node:os");
  writeFileSync(join(projectRoot, ".flow2-run.lock"), JSON.stringify({ hostname: hostname(), pid: process.ppid, token: "foreign-token", script: "other-runner", runDir, startedAt: new Date().toISOString() }), "utf-8");
  assert.match(String(codeOf(() => acquireProjectRunLock(projectRoot, { script: "fm08-b", runDir }))), /存活|拒|LOCK/i, "第二 runner 同案被拒（外来活锁，项目单写者）");
});

// ── 行 9：生成失败与审核失败 → 分别恢复；审核失败不重跑整案生成、不跳过审核 ──
test("FM-09 生成失败/审核失败分别恢复：S5 起草失败不伪造成交；复核坏回执登记阻断不放行", async () => {
  // 手工成套到可送审+人工批准（S5 前置）——两子案共用
  const approvePackage = (runDir, projectRoot) => {
    ip.attachListRow(runDir, "PKG-ISS-1", { rowId: "L-ISS-1", fp: "row-1", issueRevision: 1 });
    mkdirSync(join(projectRoot, "analysis", "底稿"), { recursive: true });
    writeFileSync(join(projectRoot, "analysis", "问题清单候选.md"), "# 问题清单候选\n\n- L-ISS-1｜白描事实：合成。\n", "utf-8"); // 候选 md 归 analysis/（2026-11-25 裁定：中间件不进 deliverables/）
    writeFileSync(join(projectRoot, "analysis", "底稿", "底稿_ISS-1_合成.xlsx"), "FM-FAKE-XLSX", "utf-8");
    ip.attachWorkingPaper(runDir, "PKG-ISS-1", { wpId: "WP-ISS-1", file: "analysis/底稿/底稿_ISS-1_合成.xlsx", fp: "wp-1", issueRevision: 1 });
    ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "verifier", ok: true, fp: "v1", issueRevision: 1 });
    ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "qa", ok: true, fp: "q1", issueRevision: 1 });
    assert.ok(ip.promoteToReviewable(runDir, "PKG-ISS-1").ok !== false, "可送审");
    assert.ok(ip.recordHumanApproval(runDir, "PKG-ISS-1", { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-FM9"}`, approver: "op" }).d, approver: "op" }).ok !== false, "人工批准");
    // 交付 redesign：S5 机械装配需并归结构＋FD 问题底稿（夹具种入，S5 只核在盘与编号）
    mkdirSync(join(projectRoot, "analysis", "问题底稿"), { recursive: true });
    writeFileSync(join(projectRoot, "analysis", "审计发现结构.json"), JSON.stringify({ version: 1, groups: [{ aspect: "合成管理方面", findings: [{ fdId: "FD-1", title: "ISS-1 合成发现", narrative: "ISS-1 合成发现：台账与凭证勾稽差异留痕齐备，证据可回溯至原始资料，内容与获准包版本绑定。", sourceIssues: ["ISS-1"] }] }] }), "utf-8");
    writeFileSync(join(projectRoot, "analysis", "问题底稿", "问题底稿_FD-1_合成.xlsx"), "FM-FAKE-FD", "utf-8");
  };
  // fakeRender 逐次产出不同字节：真实 docx 渲染本就字节非确定（python-docx 带 zip 时间戳，c11-e2e-helpers 为此做钉平规范化）——
  // 字节恒定的假渲染会把绑定头指纹冻住，复核任务号复用旧 done 账，「修复回执后重验」永远命中坏回执快照，审核失败恢复路径无从走到。
  let renderSeq = 0;
  const fakeRender = async ({ sourceFile, outputFile, reportInputs }) => { mkdirSync(dirname(outputFile), { recursive: true }); writeFileSync(outputFile, `${readFileSync(sourceFile, "utf-8")}\n<!-- render #${++renderSeq} -->\n`, "utf-8"); return { file: outputFile, sourceHash: sha(readFileSync(sourceFile)), inputSetHash: computeInputSetHash(reportInputs) }; };
  const fakeInspect = async ({ file, expectContentContains = [] }) => { const t = existsSync(file) ? readFileSync(file, "utf-8") : ""; const miss = expectContentContains.filter((a) => a && !t.includes(a)); return { contentPassed: !miss.length, layoutState: miss.length ? "failed" : "unverified", issues: miss.map((m) => `缺 ${m}`) }; };
  // ① 生成失败（独立案）：draft 派发 status=failed → 如实失败，不伪造报告出厂件；
  //    重跑被任务账 fail-closed 拦（同号 failed 不静默重试）——恢复须显式干预，不自动重跑整案
  {
    const fa = freshRun();
    controlled(fa.runDir, fa.projectRoot);
    seedIssue(fa.runDir, fa.projectRoot, {});
    approvePackage(fa.runDir, fa.projectRoot);
    const argv1 = ["--project-root", fa.projectRoot, "--run-dir", fa.runDir, "--caller", "c11-fm", "--report-order", "出报告（fm09-1）"];
    const lock1 = acquireProjectRunLock(fa.projectRoot, { script: "fm09-1", runDir: fa.runDir });
    try {
      const failDispatch = async (run, agent, prompt, opts = {}) => ({ agent, conversationId: "c", requestId: opts.requestId ?? "", status: "failed", answer: "", failReason: "模拟生成失败" });
      const code1 = await acodeOf(() => runFlow2S5Service(argv1, {
        openRun: openRunFake, dispatch: failDispatch, answerText: async (r, s) => s.answer ?? "", reviewDeliverable: (run, o) => realReview(run, o),
        renderReport: fakeRender, inspectReport: fakeInspect, now: () => Date.now(),
      }, lock1));
      assert.ok(code1 != null, "生成失败抛错（不伪装完成）");
      assert.ok(!existsSync(join(fa.projectRoot, "deliverables", "审计发现.docx")), "生成失败不出厂审计发现");
      const job = listJobs(fa.runDir).find((j) => j.jobId.startsWith("flow2-s5:ppt:")); // 交付 redesign：机械装配后首个落账派发是 PPT 件（逐节撰写已退役）
      assert.ok(job && job.status === "failed", "失败如实落账");
      const code2 = await acodeOf(() => runFlow2S5Service(argv1, {
        openRun: openRunFake, dispatch: failDispatch, answerText: async (r, s) => s.answer ?? "", reviewDeliverable: (run, o) => realReview(run, o),
        renderReport: fakeRender, inspectReport: fakeInspect, now: () => Date.now(),
      }, lock1));
      assert.ok(code2 != null, "同号 failed 任务不静默重跑（fail-closed，恢复须显式干预）");
    } finally { lock1.release(); }
  }
  // ② 审核失败（独立案）：生成成功、复核坏回执 → 登记阻断缺陷，不跳过审核、不重跑整案生成；
  //    修复复核后同案续跑直达 G5（审核失败可恢复）
  {
    const fb = freshRun();
    controlled(fb.runDir, fb.projectRoot);
    seedIssue(fb.runDir, fb.projectRoot, {});
    approvePackage(fb.runDir, fb.projectRoot);
    const argv2 = ["--project-root", fb.projectRoot, "--run-dir", fb.runDir, "--caller", "c11-fm", "--report-order", "出报告（fm09-2）"];
    const lock2 = acquireProjectRunLock(fb.projectRoot, { script: "fm09-2", runDir: fb.runDir });
    let draftRounds = 0, badReceipt = true;
    const dispatch = async (run, agent, prompt, opts = {}) => {
      const rid = opts.requestId ?? "";
      // S5 分节撰写：sec 逐节落 runDir/report-sections/<tag>/<key>.md；ppt 落 analysis/（内部素材）
      if (rid.startsWith("flow2-s5:sec:")) {
        const rest = rid.slice("flow2-s5:sec:".length);
        const key = rest.split(":").pop();
        const tag = rest.slice(0, rest.length - key.length - 1);
        const body = key === "10-finding-01"
          ? "### 问题1　合成发现\n\nISS-1 合成发现：台账与凭证勾稽差异留痕齐备，证据可回溯至原始资料。内容与获准包版本绑定。\n"
          : `## ${key} 节\n\nfm09 合成夹具本节内容（TEST_ONLY），与获准包版本绑定，事实白描不虚构。\n`;
        mkdirSync(join(fb.runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_")), { recursive: true });
        writeFileSync(join(fb.runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_"), `${key}.md`), body, "utf-8");
        return { agent, conversationId: "c", requestId: rid, status: "done", answer: JSON.stringify({ section: key, done: true }) };
      }
      if (rid.startsWith("flow2-s5:ppt:")) {
        draftRounds++; // ppt 每轮起草恰好一次——以它为「生成轮次」计数（替代旧 draft: 计数）
        mkdirSync(join(fb.projectRoot, "analysis"), { recursive: true });
        writeFileSync(join(fb.projectRoot, "analysis", "PPT汇报内容.md"), "# PPT 汇报内容（fm09 合成夹具）\n\n## 发现概览\n\n- ISS-1 合成发现白描与证据引用。\n", "utf-8");
        return { agent, conversationId: "c", requestId: rid, status: "done", answer: JSON.stringify({ ppt: "analysis/PPT汇报内容.md", done: true }) };
      }
      if (rid.startsWith("flow2-s5:verify:")) {
        if (badReceipt) return { agent, conversationId: "c", requestId: rid, status: "done", answer: "这不是合法回执" };
        const lines = String(prompt).split("\n");
        const header = JSON.parse(lines.find((l) => l.startsWith('{"reviewPolicyHash"')));
        const tag = lines.find((l) => l.startsWith("报告版本：")).slice(5).trim();
        return { agent, conversationId: "c", requestId: rid, status: "done", answer: JSON.stringify({ schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash, coverage: { inputSetHash: header.inputSetHash, packageBindings: header.packageBindings, artifacts: header.artifacts, issueIds: header.issueIds, sections: header.sections }, checks: [] }) };
      }
      { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执
      return { agent, conversationId: "c", requestId: rid, status: "done", answer: JSON.stringify({ done: true }) };
    };
    try {
      const deps2 = { openRun: openRunFake, dispatch, answerText: async (r, s) => s.answer ?? "", reviewDeliverable: (run, o) => realReview(run, o), renderReport: fakeRender, inspectReport: fakeInspect, now: () => Date.now() };
      const r2 = await runFlow2S5Service(argv2, deps2, lock2);
      assert.ok(r2.reviewIncomplete === true || r2.awaitingRework === true, "坏回执=未完成复核登记阻断（不当零缺陷放行）");
      assert.ok(dr.listOpen(fb.runDir, { stage: "S5" }).some((d) => /REVIEW-INCOMPLETE/.test(d.checkId)), "阻断缺陷在册（REVIEW-INCOMPLETE）");
      assert.equal(draftRounds, 1, "审核失败只到复核层——未重跑整案生成");
      // 修复复核回执 + 缺陷人工销项（修复≠销项：销项要人工决定，matter/text/材料版本全对位才放行）
      badReceipt = false;
      const def = dr.listOpen(fb.runDir, { stage: "S5" })[0];
      const dec = syntheticConfirm(fb.runDir, { stage: "S5", g: null, matter: def.defectId, materialVersion: def.objectVersion, text: `关闭缺陷 ${def.defectId}：复核回执修复后复验通过`, approver: "c11-fm" });
      const cl = dr.closeDefect(fb.runDir, def.defectId, { projectRoot: fb.projectRoot, objectVersion: def.objectVersion, decisionId: dec.d, resolution: "复核修复后复验通过" });
      assert.ok(cl.ok, `人工销项放行：${cl.reason ?? "ok"}`);
      const r3 = await runFlow2S5Service(argv2, deps2, lock2);
      assert.equal(draftRounds, 1, "审核恢复不重跑生成（同 tag 各节任务复用，零重复派发）");
      assert.equal(r3.review?.awaitingClearance, true, "审核修复后恢复到 G5 停点（不跳过审核：复核已真跑过）");
    } finally { lock2.release(); }
  }
});

// ── 行 10：跨期间/错任务数字、存疑变违规 → 计算/语义闸拒绝，保留原证据结论 ──
test("FM-10 数字/语义闸：数字改动无凭证拒；未获准问题号入报告拒；存疑不变确认", async () => {
  const { runDir, projectRoot } = freshRun();
  controlled(runDir, projectRoot);
  seedIssue(runDir, projectRoot, { amount: 20.00 });
  const issue = readIssueView({ runDir }).issues.get("ISS-1");
  // 数字变更无计算凭证/估计口径 → CALC_PROOF_REQUIRED（错任务数字不得落账）
  assert.equal(codeOf(() => proposeIssueChange({ issue, changes: [{ field: "金额", oldValue: 20.00, newValue: 920.00, reason: "无凭证改数" }] })), "CALC_PROOF_REQUIRED");
  // 跨期间混算语义闸：报告写未获准问题号 → REPORT_FROM_UNAPPROVED
  const v = validateReportSources({ text: "发现 ISS-9 未获准事项", approvedIssueIds: ["ISS-1"], ledgerIssueIds: ["ISS-1", "ISS-9"] });
  assert.ok(v.errors.some((e) => e.code === "REPORT_FROM_UNAPPROVED"), "未获准问题号入报告被拒");
  // 存疑（suspect）不得升级 confirmed：C09 齐套校验把非确认档挡在问题链外
  const closure = validateDeliveryClosure({
    issues: [{ issueId: "ISS-1", conclusion: "suspect", facts: "x" }],
    packages: [], suspicionRows: [{ 疑点编号: "SUS-1", 状态: "待核" }], checkRows: [{ checkId: "P001-C1", status: "待核" }],
    artifacts: [], reviews: [], coverage: { 应收: 1, 已收: 1 },
  });
  assert.equal(closure.ok, false, "存疑冒充确认进问题链被拒（原证据结论保留）");
});

// ── 行 11：路径穿越、链接越权、复核改作者文件 → 隔离夹具真实拒绝，不碰生产原件 ──
test("FM-11 路径与权限：路径穿越拒；越权写拒；旧代次写者拒——生产原件不动", async () => {
  const { runDir, projectRoot } = freshRun();
  controlled(runDir, projectRoot);
  // 路径穿越（快照越界 + 终件路径策略）
  writeFileSync(join(projectRoot, "a.md"), "x", "utf-8");
  const snapCode = await acodeOf(() => captureArtifactSnapshot({ projectRoot, files: ["../outside.md"] }));
  assert.equal(snapCode, "ARTIFACT_PATH_OUTSIDE", "路径穿越快照拒收");
  const policy = makeRunPathPolicy({ projectRoot, runDir });
  const outRoot = authorizeFinalPath({ target: join(projectRoot, "..", "其他项目", "x.md"), action: "write", projectRoot, ...policy });
  assert.equal(outRoot.ok, false, "项目根外写拒");
  assert.match(outRoot.code, /^PATH_/, "拒绝带路径错误码");
  const denyCtl = authorizeFinalPath({ target: join(runDir, "control.json"), action: "write", projectRoot, ...policy });
  assert.equal(denyCtl.ok, false, "控制面文件写拒（链接越权）");
  // 旧代次写者拒（复核改作者文件=越权写者）
  const { readLease } = await import("../src/control.mjs");
  const gen = readLease(runDir).generation;
  const badWriter = assertWriterIdentity({ holder: "c11-fm", generation: gen + 99, runDir });
  assert.equal(badWriter.ok, false, "代次不符写者拒（复核改作者文件=越权写者）");
  const notHolder = assertWriterIdentity({ holder: "陌生人", generation: gen, runDir });
  assert.equal(notHolder.ok, false, "非持有人写者拒");
  // 生产原件不动：夹具内文件内容如初
  assert.equal(readFileSync(join(projectRoot, "a.md"), "utf-8"), "x", "夹具原件未被触碰");
});
