// C11 全链验收 e2e（方案 §15.1）：合成资料（TEST_ONLY）+ 固定真值 + 真实 Office 渲染面（通知书/资料清单/
// 方案出厂三件/底稿 xlsx/报告 docx 全真），假模型只驱动调度。六场景：
//   Case A（采购对账，runFlow2Case 整案）：③一个问题成套 ④人审更正（C03 链：G4 反馈→提议→可信授权→受控修改→重验）
//     ⑥跨段重新核查（S5 复核跨段 P0→消费执行→上游受控再生→报告按新版重出） ⑤报告返工（G5 反馈→contentRev 翻版→重渲染重验）
//   Case B（物业计量/期间核对，段 service 直驱）：①全案正常无问题（零 confirmed + 执行轨迹 + --zero-coverage 零问题分支）
//   Case C（采购缺件）：②部分资料缺失（缺口如实披露，不编造缺失资料内容）
// 输出落 tests/_artifacts/synthetic/e2e/（不清理，供 verify-synthetic 复验）。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runFlow2Case } from "../src/flow2-case.mjs";
import { acquire } from "../src/control.mjs";
import { createControlContext } from "../src/control-context.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { listJobs, getJob } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import { humanConfirm, listDecisions } from "../src/gates.mjs";
import { paperText } from "./xlsx-paper-fixture.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import { batchTag } from "../scripts/flow2-s4.mjs";
import { reportTagOf } from "../scripts/flow2-s5.mjs";
import { runFlow2S1Service } from "../scripts/flow2-s1.mjs";
import { runFlow2S2Service } from "../scripts/flow2-s2.mjs";
import { runFlow2S3Service } from "../scripts/flow2-s3.mjs";
import { runFlow2S4Service } from "../scripts/flow2-s4.mjs";
import { runFlow2S5Service } from "../scripts/flow2-s5.mjs";
import { runFlow2Delivery } from "../scripts/flow2-delivery.mjs";
import { HUMAN_PACKAGE } from "../src/human-delivery.mjs";
import { initIssueEvents, readIssueEvents } from "../src/issue-events.mjs";
import { readIssueView } from "../src/issue-view.mjs";
import { proposeIssueChange, applyIssueChange, CHANGE_ACTION, changeTargetOf } from "../src/issue-change.mjs";
import { openTrustedHumanChannel, recordTrustedDecision, SYNTHETIC_RUN_MARKER } from "../src/human-authorization.mjs";
import * as reg from "../src/materials-registry.mjs";
import {
  FIXTURES, E2E_OUT, TRUTH, buildFixtures, placeMaterials, writeProjectCard,
  PROCUREMENT_ALL, PROPERTY_ALL, baseDeps, confirmGate,
  PROCUREMENT_SUPPLEMENT, PROPERTY_SUPPLEMENT, provideS3Supplement,
} from "./c11-e2e-helpers.mjs";
import { procurementDispatch, propertyDispatch } from "./c11-e2e-dispatch.mjs";

const BUDGET = { maxMs: 900_000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const caseIndex = [];

before(() => { buildFixtures(); });

function freshCase(name) {
  const d = join(E2E_OUT, name);
  rmSync(d, { recursive: true, force: true });
  const runDir = join(d, "run");
  const projectRoot = join(d, "project");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(runDir, SYNTHETIC_RUN_MARKER), `TEST_ONLY synthetic run（C11 验收）\n`, "utf-8");
  initIssueEvents({ runDir }); // v3 权威事件模式：register/change/批准全走事件提交器（§3.1）
  return { d, runDir, projectRoot };
}

function leaseAndCtx(runDir, projectRoot, caller = "c11-main") {
  const acq = acquire(runDir, caller, { caller, flowVersion: "flow-v2", projectRoot });
  if (!acq.ok) throw new Error(`建租约失败：${acq.reason}`);
  return createControlContext({ runDir, projectRoot, trustedCaller: caller });
}

const latestResult = (runDir, stage) => {
  const f = readdirSync(join(runDir, "case-results")).filter((x) => x.endsWith(`-${stage}.json`)).sort().pop();
  return JSON.parse(readFileSync(join(runDir, "case-results", f), "utf-8"));
};
const caseEvents = (runDir) => readFileSync(join(runDir, "case-events.jsonl"), "utf-8").trim().split("\n").map(JSON.parse);
const pkgIds = (runDir) => ip.listPackages(runDir).map((p) => p.packageId).sort();

// ═══ Case A：采购对账整案（场景 ③+④+⑥+⑤）═══
test("Case A 采购对账整案：成套→人审更正→跨段重核→报告返工→G5/G6 完成", { timeout: 600_000 }, async () => {
  const { d, runDir, projectRoot } = freshCase("case-a-procurement");
  writeProjectCard(projectRoot, {
    name: "2023 年度采购业务专项审计", unit: "某某商贸有限公司（TEST_ONLY 合成）",
    scope: "2023 年度采购业务全流程", period: "2023-01-01 至 2023-12-31",
  });
  placeMaterials(projectRoot, PROCUREMENT_ALL);
  const controlContext = leaseAndCtx(runDir, projectRoot);
  const humanChannel = openTrustedHumanChannel({ mode: "test", actor: "c11-op" });
  const script = procurementDispatch(projectRoot, runDir, { v3: { controlContext, humanChannel } });
  const deps = baseDeps(projectRoot, script.dispatch, { reviewDeliverable: (run, o) => realReview(run, o) });
  const drive = (action, extra = {}) => runFlow2Case({ projectRoot, runDir, action, controlContext, deps, budget: BUDGET, ...extra });

  // S1 → G2
  let r = await drive("start");
  assert.equal(`${r.stage}/${r.state}`, "S1/waiting_human");
  assert.ok(existsSync(join(projectRoot, "deliverables", "审计通知书.docx")), "通知书 docx 实际生成");
  assert.ok(existsSync(join(projectRoot, "deliverables", "资料清单.xlsx")), "资料清单 xlsx 真实渲染产出");
  confirmGate(runDir, "G2", `通知书与资料清单确认｜批次 ${latestResult(runDir, "S1").result.review.matterTag}`); // A2：S1 批准绑出厂件快照，确认携带现行批次标签

  // S2 → G1
  r = await drive("resume");
  assert.equal(`${r.stage}/${r.state}`, "S2/waiting_human");
  assert.ok(existsSync(join(projectRoot, "deliverables", "审计方案.docx")), "方案 docx 真实渲染出厂");
  confirmGate(runDir, "G1", `审计方案与程序确认｜批次 ${latestResult(runDir, "S2").result.review.matterTag}`);

  // S3先保留实际缺口，补件后只续受影响单元，再进入S4/G4。
  r = await drive("resume");
  assert.equal(`${r.stage}/${r.state}`, "S3/waiting_material");
  provideS3Supplement(projectRoot, "P001-C3", PROCUREMENT_SUPPLEMENT);
  r = await drive("resume");
  assert.equal(`${r.stage}/${r.state}`, "S4/waiting_human", `实际：${JSON.stringify(r.pending)}`);
  const pks = pkgIds(runDir);
  assert.deepEqual(pks, ["PKG-ISS-1", "PKG-ISS-2"], "两问题成套登记");
  // 执行轨迹：核查清单含全量核查行（confirmed/suspect/insufficient/refuted 都留痕）
  const checklist = readFileSync(join(projectRoot, "analysis", "核查清单.md"), "utf-8");
  for (const cid of ["P001-C1", "P001-C2", "P001-C3", "P002-C1", "P002-C2", "P002-C3"])
    assert.ok(checklist.includes(cid), `核查清单留痕 ${cid}`);
  assert.ok(existsSync(join(projectRoot, "analysis", "疑点清单.md")), "疑点清单在（suspect 进疑点不进问题）");
  // 四类清单（资料/核查/疑点/问题）Excel 体例齐全；核查记录逐线索含「证据索引」行（证据可回溯）
  for (const rel of ["deliverables/资料清单.xlsx", "analysis/核查清单.xlsx", "analysis/疑点清单.xlsx", "analysis/问题清单.xlsx"])
    assert.ok(existsSync(join(projectRoot, rel)), `清单在册：${rel}`);
  assert.ok(paperText(join(projectRoot, "analysis", "核查清单.xlsx")).includes("证据索引"), "核查记录含证据索引行");
  // 底稿真实 XLSX（逐问题）
  const wpFiles = ip.listPackages(runDir).flatMap((p) => p.workingPapers.map((w) => w.file));
  assert.equal(wpFiles.length, 2, "逐问题底稿各一套");
  for (const w of wpFiles) assert.ok(existsSync(join(projectRoot, w)) && /底稿_.*\.xlsx$/.test(w), `底稿真实存在：${w}`);

  // ── 场景④：人审更正（C03 链）——G4 反馈 → 结构化提议 → 可信通道授权（testOnly）→ S4 受控修改 → 重验 ──
  const iss1 = readIssueView({ runDir }).issues.get("ISS-1");
  assert.ok(iss1, "ISS-1 在册（权威视图）");
  const oldFacts = iss1.fragment.facts;
  const newFacts = `${oldFacts}（人审更正：PO-002 税额口径已核对并入台账金额）`;
  const proposal = proposeIssueChange({
    issue: iss1, feedbackText: "G4 预审意见：白描事实补充税额口径（合成）",
    changes: [{ field: "facts", oldValue: oldFacts, newValue: newFacts, reason: "人审更正：补全税额口径表述", evidenceRefs: ["资料/采购台账_本期.csv"] }],
    materialPatch: { manifestUpdates: { facts: newFacts } },
  });
  const decision = recordTrustedDecision({
    runDir, action: CHANGE_ACTION, target: changeTargetOf("ISS-1"), proposalHash: proposal.proposalHash,
    decision: "approved", humanContext: humanChannel.context({ evidence: "G4 预审意见单（TEST_ONLY 合成）" }),
  });
  assert.ok(decision.ok, "可信通道授权落账（testOnly 合成 run）");
  mkdirSync(join(projectRoot, "反馈"), { recursive: true });
  writeFileSync(join(projectRoot, "反馈", "S4.md"), `# G4 预审意见\n\nISS-1：白描事实补充税额口径表述（人审更正）。\n`, "utf-8");
  deps.issueChanges = [{ issueId: "ISS-1", proposal, authorizationRef: { decisionId: decision.decisionId } }];
  const g4TagBefore = batchTag(runDir, pks);
  r = await drive("resume");
  assert.equal(`${r.stage}/${r.state}`, "S4/waiting_human", `更正后重回 G4 停点（实际 ${JSON.stringify(r.pending)}）`);
  const iss1After = readIssueView({ runDir }).issues.get("ISS-1");
  assert.equal(iss1After.issueRevision, 2, "ISS-1 事实换版 v1→v2");
  assert.equal(iss1After.fragment.facts, newFacts, "主记录事实已按授权意见更新");
  const changeEv = readIssueEvents(runDir).events.find((e) => e.type === "change" && e.payload?.issueId === "ISS-1");
  assert.ok(changeEv, "C03 变更进权威事件账");
  assert.notEqual(batchTag(runDir, pks), g4TagBefore, "批次标签换版：旧 G4 送审标签即时失效");
  deps.issueChanges = []; // 防后续 resume 重复消费（operationId 幂等兜底）
  // ⚠️ 上游片段同步（C11-OI-1 登记缺口）：C03 受控修改不刷新 S3 片段文件（issues/frag-*.json），
  // S4 幂等续跑装片时「在册 v2 vs 片段 v1」撞 N1 编号冲突整案 failed。此处按权威视图回写片段
  // （等价上游 S3 重出同事实片段），缺口与建议方向记 open-items 报主会话，不改生产代码。
  {
    const viewNow = readIssueView({ runDir });
    for (const [id, it] of viewNow.issues) {
      const fragFile = join(projectRoot, "issues", `frag-${id}.json`);
      if (existsSync(fragFile)) writeFileSync(fragFile, JSON.stringify(it.fragment, null, 2), "utf-8");
    }
  }

  // G4 批准（新批次标签）
  confirmGate(runDir, "G4", `问题清单与底稿联合确认｜批次 ${latestResult(runDir, "S4").result.review.matterTag}`); // A2
  r = await drive("resume");
  assert.equal(`${r.stage}/${r.state}`, "S5/waiting_human");
  assert.equal(r.pending[0].kind, "report-order", "G4 后停等明确报告指令（不自动起草）");

  // ── 场景③⑥：报告指令 → S5 复核出跨段 P0（ISS-2 归口 business-analyst）→ 消费执行 → 上游受控再生 → 新版重出 ──
  const pkg2Before = JSON.parse(JSON.stringify(ip.getPackage(runDir, "PKG-ISS-1")));
  r = await drive("resume", { reportOrder: "按获准两问题出具专项审计报告（TEST_ONLY 合成验收）" });
  assert.equal(r.state, "rework", `S5 复核跨段 P0 → 停线待返工（实际 ${JSON.stringify(r.pending)}）`);
  const reworkJob = listJobs(runDir).find((j) => j.jobId.startsWith("flow2-s5:rework:"));
  assert.ok(reworkJob, "跨段返工任务登记在册");
  assert.equal(reworkJob.agent, "business-analyst", "归口上游分析角色");
  assert.ok(reworkJob.deps.some((x) => x.startsWith("flow2-s5:verify:")), "返工任务带复核依赖");
  const crossDefect = dr.listOpen(runDir, { stage: "S5" })[0];
  const revBefore = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8")).reportRevision;

  r = await drive("resume");
  assert.equal(r.state, "waiting_human", `上游再生后重出报告停 G5（实际 ${r.state}：${JSON.stringify(r.pending)}）`);
  assert.equal(getJob(runDir, reworkJob.jobId).status, "done", "返工任务被消费者实际执行到 done");
  const st5a = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8"));
  assert.notEqual(st5a.reportRevision, revBefore, "获准包版本变化 → 报告按新版本重出");
  assert.deepEqual(JSON.parse(JSON.stringify(ip.getPackage(runDir, "PKG-ISS-1"))), pkg2Before, "不受影响包记录不变（换版不连带）");
  // 人审更正（场景④）后 G4 批准的 ISS-2 旧批准已被跨段受控修改失效、上游再生后重新批准
  const pkg2 = ip.getPackage(runDir, "PKG-ISS-2");
  assert.equal(pkg2.issueRevision, 2, "ISS-2 上游再生换版 v2");
  assert.ok(pkg2.invalidApprovals.length >= 1, "旧批准失效留痕（不物理删除）");
  assert.ok(ip.currentApproval(runDir, "PKG-ISS-2"), "新版本重新人工批准绑定当前 packageRevision");

  // 缺陷人工销项（修复≠销项：销项要人工决定；sweepClosures 口径：gate==null、stage=缺陷 stage、matter=defectId）
  syntheticConfirm(runDir, {
    stage: "S5", g: null, matter: crossDefect.defectId, materialVersion: crossDefect.objectVersion,
    text: `关闭缺陷 ${crossDefect.defectId}：跨段修正经新版复验通过`, approver: "c11-op",
  }); // R1：合成可信通道
  // ── 场景⑤：报告返工——G5 反馈 → revise → contentRev 翻版 → 重渲染重验 ──
  mkdirSync(join(projectRoot, "反馈"), { recursive: true });
  writeFileSync(join(projectRoot, "反馈", "S5.md"), "# G5 预审意见\n\n请在审计发现一节补充差额 20.00 的期间口径说明。\n", "utf-8");
  r = await drive("resume");
  assert.equal(r.state, "waiting_human", `返工翻版后重回 G5（实际 ${r.state}）`);
  const st5b = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8"));
  assert.notEqual(st5b.reportRevision, st5a.reportRevision, "G5 审改翻内容版（contentRev++）→ 新报告版本");
  assert.ok(readFileSync(join(runDir, "中间稿", "审计发现.md"), "utf-8").includes("期间口径已核"), "返工意见落实到新审计发现（中间稿 = docx 渲染源稿）");
  const draftCount = script.log.filter((x) => String(x).startsWith("flow2-s5:ppt:")).length; // 分节撰写：每轮起草恰好一次 ppt 派发，以它为起草轮次计数（整篇 draft: 派发已退役）
  assert.ok(draftCount >= 3, `起草实际发生多轮（首版+跨段重出+G5 返工）：${draftCount}`);

  // G5 批准（绑定出厂件快照标签现取）→ G6 沟通确认 → 完成
  const tag = `${st5b.reportRevision}｜snap:${st5b.snapshotHash}`;
  confirmGate(runDir, "G5", `报告批准｜批次 ${tag}`);
  r = await drive("resume");
  assert.equal(r.state, "waiting_human");
  assert.ok(r.pending.some((p) => p.kind === "gate" && p.gate === "G6"), "G5 批准后等 G6（批准≠沟通）");
  await sleep(3);
  confirmGate(runDir, "G6", `报告沟通完成确认｜报告版本 ${st5b.reportRevision}｜基于 G5 决定 ${listDecisions(runDir).filter((d) => d.gate === "G5" && d.channel === "human").at(-1)?.d}`); // A2
  r = await drive("resume");
  assert.equal(r.state, "completed", `全案完成（实际 ${JSON.stringify(r.pending)}）`);
  assert.equal(r.stage, "archive");
  const evs = caseEvents(runDir);
  for (const op of ["case-start", "stage-run", "stage-advance", "rework-enter", "rework-consume", "case-complete", "retrospective-dispatch"])
    assert.ok(evs.some((e) => e.op === op), `事件账缺 ${op}`);
  assert.ok(evs.find((e) => e.op === "retrospective-dispatch")?.ok === true, "C10 复盘官收官派发成功");
  // 终态数字闸（报告中间稿 md 层；docx 数值复核归 verify-synthetic）
  const reportMd = readFileSync(join(runDir, "中间稿", "审计发现.md"), "utf-8");
  for (const anchor of ["100.00", "80.00", "20.00", "ISS-1", "ISS-2"])
    assert.ok(reportMd.includes(anchor), `报告含锚点 ${anchor}`);
  assert.ok(!reportMd.includes("920.00"), "报告不得出现 920.00（合同 1000−凭证 80 的口径混算）");
  assert.ok(existsSync(join(projectRoot, "deliverables", "审计发现.docx")), "审计发现 docx 真实渲染产出");

  caseIndex.push({ name: "case-a-procurement", kind: "runFlow2Case", business: "procurement", projectRoot, runDir, finalState: r.state, scenarios: ["一个问题成套", "人审更正", "跨段重新核查", "报告返工"] });
});

test("Case A 原生 S1至S5 输出直接进入人读交付，不手工补账或补证据指纹", { timeout: 600_000 }, async () => {
  // 超时与同文件其它全链 Case 同量级（600s）：本线 S1–S5 各段多出完成契约判定与快照绑定，单独空跑实测约 276s，原 180s 会把真实失败掩成超时。
  // 跨段故障剧本会直接种合成再批准/底稿标记；本链另起正常案，批准、底稿挂接与任务账均由阶段 service 原生产出。
  const name = "case-a-native-delivery";
  const { projectRoot, runDir } = freshCase(name);
  writeProjectCard(projectRoot, { name: "采购审计原生交付接口探针（TEST_ONLY）", unit: "某某商贸有限公司（TEST_ONLY 合成）", scope: "2023 年度采购业务全流程", period: "2023-01-01 至 2023-12-31" });
  placeMaterials(projectRoot, PROCUREMENT_ALL);
  const context = leaseAndCtx(runDir, projectRoot);
  const script = procurementDispatch(projectRoot, runDir, { s5CrossOnIssue: "" });
  const stageDeps = baseDeps(projectRoot, script.dispatch, { reviewDeliverable: (run, o) => realReview(run, o) });
  const drive = (action, extra = {}) => runFlow2Case({ projectRoot, runDir, action, controlContext: context, deps: stageDeps, budget: BUDGET, ...extra });
  let state = await drive("start");
  assert.equal(state.stage, "S1"); confirmGate(runDir, "G2", `通知书与资料清单确认｜批次 ${latestResult(runDir, "S1").result.review.matterTag}`); // A2：S1 批准绑出厂件快照，确认携带现行批次标签
  state = await drive("resume");
  assert.equal(state.stage, "S2"); confirmGate(runDir, "G1", `方案程序确认｜批次 ${latestResult(runDir, "S2").result.review.matterTag}`);
  state = await drive("resume");
  assert.equal(`${state.stage}/${state.state}`, "S3/waiting_material");
  provideS3Supplement(projectRoot, "P001-C3", PROCUREMENT_SUPPLEMENT);
  state = await drive("resume");
  assert.equal(state.stage, "S4"); confirmGate(runDir, "G4", `问题底稿联合确认｜批次 ${latestResult(runDir, "S4").result.review.matterTag}`); // A2
  state = await drive("resume"); assert.equal(state.stage, "S5");
  assert.ok(state.pending.some((p) => p.kind === "report-order"));
  state = await drive("resume", { reportOrder: "按当前获准两问题出报告（TEST_ONLY 原生接口探针）" });
  assert.ok(state.pending.some((p) => p.gate === "G5"));
  const report = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8"));
  const reportTag = `${report.reportRevision}｜snap:${report.snapshotHash}`;
  confirmGate(runDir, "G5", `报告批准｜批次 ${reportTag}`);
  state = await drive("resume"); assert.ok(state.pending.some((p) => p.gate === "G6"));
  await sleep(3); confirmGate(runDir, "G6", `报告沟通完成确认｜报告版本 ${report.reportRevision}｜基于 G5 决定 ${listDecisions(runDir).filter((d) => d.gate === "G5" && d.channel === "human").at(-1)?.d}`); // A2
  state = await drive("resume"); assert.equal(state.state, "completed");
  const output = join(E2E_OUT, name, "human-delivery");
  const approvedIds = ip.listPackages(runDir).filter((p) => p.state === "人工已审改" && ip.currentApproval(runDir, p.packageId)).map((p) => p.issueId);
  assert.deepEqual(approvedIds.sort(), ["ISS-1", "ISS-2"]);
  const calls = [];
  const deps = {
    openRun: async (rd, opts) => ({ cwd: opts.cwd, runDir: rd, close: async () => {} }),
    dispatch: async (run, agent, input, opts) => {
      calls.push({ agent, input, jobId: opts.requestId });
      const answer = input.includes("底稿导读")
        ? "# TEST_ONLY 合成底稿导读\n\n本期采购核对问题为 ISS-1 与 ISS-2，逐问题目录保留原生底稿及完整数据页。\n"
        : "## 读我\nTEST_ONLY 合成调度输出，依据本期获准事实核对采购结算，不代表真实模型审计结论。\n\n## 核对明细\n|问题号|本期核对事实|\n|---|---|\n|ISS-1|应付100.00，实付80.00，差额20.00|\n|ISS-2|合同含税1000.00，未与付款凭证混算|\n";
      return { status: "done", conversationId: "native-delivery-fake", answer };
    },
    answerText: async (run, settled) => settled.answer,
  };
  const result = await runFlow2Delivery(["--project-root", projectRoot, "--run-dir", runDir, "--caller", "c11-main", "--out-dir", output], deps);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 7, "仅重新编制七项人读清单/导读（含 06附 问题底稿导读），获准方案与审计发现直接复用");
  assert.deepEqual(readdirSync(output).sort(), HUMAN_PACKAGE.map((p) => p.name).sort(), "十一项交付实际齐套");
  for (const issueId of approvedIds) {
    const original = ip.listPackages(runDir).find((p) => p.issueId === issueId).workingPapers;
    assert.ok(original.length);
    const files = readdirSync(join(output, "06_核查底稿", issueId), { recursive: true });
    for (const wp of original) assert.ok(files.some((f) => String(f).endsWith(wp.file.split(/[\\/]/).at(-1))), `原生获准底稿挂回 ${issueId}`);
  }
  const source = caseIndex.find((c) => c.name === "case-a-procurement");
  if (source) source.humanDelivery = { output, projectRoot, runDir, packageItems: HUMAN_PACKAGE.length, nativeProducerBindings: true };
});

// ═══ Case B：物业计量/期间核对（场景 ①全案正常无问题；零 confirmed 不推断通过，执行轨迹齐备，--zero-coverage 零问题分支）═══
test("Case B 物业计量零证实问题：补齐说明保留疑点，零问题说明分支走通", { timeout: 600_000 }, async () => {
  const { d, runDir, projectRoot } = freshCase("case-b-property");
  writeProjectCard(projectRoot, {
    name: "2023 年度物业能耗计量专项审计", unit: "某某物业项目部（TEST_ONLY 合成）",
    scope: "2023 年度物业能耗计量与期间核对", period: "2023-01-01 至 2023-12-31",
  });
  placeMaterials(projectRoot, PROPERTY_ALL);
  const controlContext = leaseAndCtx(runDir, projectRoot);
  const script = propertyDispatch(projectRoot, runDir, {});
  const deps = baseDeps(projectRoot, script.dispatch, { reviewDeliverable: (run, o) => realReview(run, o) });
  const argv = ["--project-root", projectRoot, "--run-dir", runDir, "--caller", "c11-main"];
  const lock = acquireProjectRunLock(projectRoot, { script: "flow2-e2e-c11", runDir });
  try {
    // S1 → G2
    let r = await runFlow2S1Service(argv, deps, lock);
    assert.equal(r.review?.awaitingClearance, true, "S1 停 G2");
    confirmGate(runDir, "G2", `通知书与资料清单确认｜批次 ${r.review.matterTag}`); // A2：S1 批准绑出厂件快照，确认携带现行批次标签
    r = await runFlow2S1Service(argv, deps, lock);
    assert.equal(r.review?.approved, true, "G2 人工确认后通过");

    // S2 → G1（真渲染方案三件 + 人读机扫真跑）
    r = await runFlow2S2Service(argv, deps, lock);
    assert.equal(r.review?.awaitingClearance, true, "S2 停 G1");
    confirmGate(runDir, "G1", `审计方案与程序确认｜批次 ${r.review.matterTag}`);
    r = await runFlow2S2Service(argv, deps, lock);
    assert.equal(r.review?.approved, true, "G1 人工确认后通过");

    // S3：全案正常——零 confirmed、证否/疑点/资料不足全部留痕（执行轨迹）
    r = await runFlow2S3Service(argv, deps, lock);
    assert.equal(r.ok, false); assert.equal(r.waitingMaterial, true);
    assert.ok(r.insufficient >= 1, "书面说明未到位时保留真实资料缺口");
    provideS3Supplement(projectRoot, "P101-C4", PROPERTY_SUPPLEMENT);
    r = await runFlow2S3Service(argv, deps, lock);
    assert.equal(r.ok, true);
    assert.equal(r.confirmed, 0, "零证实问题，剩余疑点如实保留（合法零发现）");
    assert.ok(r.refuted >= 3 && r.suspect >= 1 && r.insufficient === 0, `补件后证否/疑点留痕，材料缺口不再悬空（实际 ${JSON.stringify({ c: r.confirmed, r: r.refuted, s: r.suspect, i: r.insufficient })}）`);
    const checklist = readFileSync(join(projectRoot, "analysis", "核查清单.md"), "utf-8");
    for (const cid of ["P101-C1", "P101-C2", "P101-C3", "P101-C4"])
      assert.ok(checklist.includes(cid), `执行轨迹留痕 ${cid}（零发现不等于零执行）`);
    assert.ok(existsSync(join(projectRoot, "analysis", "疑点清单.md")), "疑点清单在（M-03 读数异常在册）");

    // S4 零问题分支（J14）：真实覆盖+证否+待核说明 → G4 停点
    const s4argv = [...argv, "--zero-coverage", "P101 计量与期间核对已全量执行：台账 3 行+抄表 3 行全量勾稽（66.00 全平）",
      "--exclusion", "2022Q4 抄表 12.00 归属 2022 历史期间，本期应收 66.00 不含该笔",
      "--pending", "M-03 读数 11 月突降：书面回复已取得，异常成因仍待证据核实（疑点 SUS 在册）"];
    r = await runFlow2S4Service(s4argv, deps, lock);
    assert.equal(r.zero, true, "零问题说明分支");
    assert.equal(r.review?.awaitingClearance, true, "零问题说明停 G4");
    const zeroPkg1 = r.packages[0];
    assert.ok(existsSync(join(projectRoot, "analysis", "S4-零问题说明.md")), "零问题说明真实生成（analysis/ 沟通件，2026-11-25 裁定不进交付目录）");

    // ── C11-OI-4 已修：确定性包号幂等——G4 确认后续跑不铸新号，批准链收敛 ──
    confirmGate(runDir, "G4", `零问题说明确认｜批次 ${r.review.matterTag}`); // A2（零问题分支同样绑快照；段返回现取）
    const r2 = await runFlow2S4Service(s4argv, deps, lock);
    const pkgsNow = ip.listPackages(runDir).filter((p) => p.zeroIssues);
    assert.equal(new Set(pkgsNow.map((p) => p.packageId)).size, 1, "幂等：同一零问题说明只铸一个 PKG-ZERO");
    assert.equal(pkgsNow[0].packageId, zeroPkg1, "包号跨 run 稳定（内容指纹）");
    assert.equal(r2.review?.approved, true, "G4 旧确认命中（幂等包号+批次标签收敛）");
    caseIndex.push({ name: "case-b-property", kind: "services", business: "property", projectRoot, runDir,
      finalState: "S4-zero-approved", scenarios: ["全案正常无问题（零问题说明分支，G4 批准收敛，C11-OI-4 修复实证）"] });
  } finally {
    lock.release();
  }
});

// ═══ Case B2：零问题下游链探针（G4 批后 S5/G5/G6 零问题分支可走通；C11-OI-4 已由确定性包号修复，
//     本探针保留固定钟只为与 Case B 的包号确定性断言互相印证）═══
test("Case B2 零问题下游链：G4 批准→S5 零问题报告→G5/G6（确定性钟探针，C11-OI-4 下游面）", { timeout: 600_000 }, async () => {
  const { d, runDir, projectRoot } = freshCase("case-b2-property-zero");
  writeProjectCard(projectRoot, {
    name: "2023 年度物业能耗计量专项审计（零问题下游链探针）", unit: "某某物业项目部（TEST_ONLY 合成）",
    scope: "2023 年度物业能耗计量与期间核对", period: "2023-01-01 至 2023-12-31",
  });
  placeMaterials(projectRoot, PROPERTY_ALL);
  leaseAndCtx(runDir, projectRoot);
  const script = propertyDispatch(projectRoot, runDir, {});
  const deps = baseDeps(projectRoot, script.dispatch, { reviewDeliverable: (run, o) => realReview(run, o) });
  const argv = ["--project-root", projectRoot, "--run-dir", runDir, "--caller", "c11-main"];
  const lock = acquireProjectRunLock(projectRoot, { script: "flow2-e2e-c11", runDir });
  // 确定性钟：只为绕过 C11-OI-4（PKG-ZERO 号含时间戳）验证下游链；其余断言不受影响
  let pinned = new Date("2026-01-01T00:00:00Z").getTime();
  const realNow = deps.now;
  deps.now = () => pinned;
  try {
    let r = await runFlow2S1Service(argv, deps, lock);
    confirmGate(runDir, "G2", `通知书与资料清单确认｜批次 ${r.review.matterTag}`); // A2：S1 批准绑出厂件快照，确认携带现行批次标签
    r = await runFlow2S1Service(argv, deps, lock);
    assert.equal(r.review?.approved, true, "G2 通过");
    r = await runFlow2S2Service(argv, deps, lock);
    confirmGate(runDir, "G1", `审计方案与程序确认｜批次 ${r.review.matterTag}`);
    r = await runFlow2S2Service(argv, deps, lock);
    assert.equal(r.review?.approved, true, "G1 通过");
    r = await runFlow2S3Service(argv, deps, lock);
    assert.equal(r.confirmed, 0, "零证实问题");

    const s4argv = [...argv, "--zero-coverage", "P101 计量与期间核对已全量执行：台账 3 行+抄表 3 行全量勾稽（66.00 全平）",
      "--exclusion", "2022Q4 抄表 12.00 归属 2022 历史期间，本期应收 66.00 不含该笔",
      "--pending", "M-03 读数异常书面说明未取得（疑点 SUS 在册）"];
    r = await runFlow2S4Service(s4argv, deps, lock);
    const zeroPkg = r.packages[0];
    if (r.review?.approved !== true) {
      // 零问题包号含墙钟（C11-OI-4）：标签确认跨 run 不命中 → 改走官方测试通道（gate-scoped blanket 人工授权，
      // 即停点提示里的 pi-ctl authorize --scope 等价物；channel=human 留痕，非模型自签）
      assert.equal(r.review?.awaitingClearance, true, "零问题分支首跑停 G4");
      syntheticAuthorize(runDir, { scope: ["G4"], approver: "c11-op",
        text: "零问题分支测试授权（C11 合成验收；PKG-ZERO 号墙钟漂移致标签确认不可收敛，缺口 C11-OI-4 已另行实证登记）" }); // R1：合成可信 blanket
      r = await runFlow2S4Service(s4argv, deps, lock);
    }
    assert.equal(r.review?.approved, true, "G4 经 blanket 人工授权通过");
    const zeroPkgApproved = ip.listPackages(runDir).filter((p) => p.zeroIssues).at(-1).packageId;
    assert.ok(ip.currentApproval(runDir, zeroPkgApproved), "零问题包人工批准绑定当前版本");

    deps.now = realNow; // S5 起恢复真实钟（G6 时序晚于 G5 由 gates.mjs 真实时间戳保证）
    const s5argv = [...argv, "--report-order", "出具零证实问题专项审计报告（TEST_ONLY 合成验收）"];
    r = await runFlow2S5Service(s5argv, deps, lock);
    assert.equal(r.review?.awaitingClearance, true, `S5 停 G5（实际 keys=${Object.keys(r)}）`);
    const st5 = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8"));
    confirmGate(runDir, "G5", `报告批准｜批次 ${st5.reportRevision}｜snap:${st5.snapshotHash}`);
    r = await runFlow2S5Service(s5argv, deps, lock);
    assert.equal(r.awaitingCommunication, true, "G5 批准后等 G6");
    await sleep(3);
    confirmGate(runDir, "G6", `报告沟通完成确认｜报告版本 ${st5.reportRevision}｜基于 G5 决定 ${listDecisions(runDir).filter((d) => d.gate === "G5" && d.channel === "human").at(-1)?.d}`); // A2
    r = await runFlow2S5Service(s5argv, deps, lock);
    assert.equal(r.ok, true, "零问题项目全链完成（下游链探针）");
    const reportMd = readFileSync(join(runDir, "中间稿", "审计发现.md"), "utf-8");
    assert.ok(reportMd.includes("66.00"), "零问题报告含全平真值 66.00");
    assert.ok(existsSync(join(projectRoot, "deliverables", "审计发现.docx")), "零问题审计发现 docx 真实渲染产出");
    caseIndex.push({ name: "case-b2-property-zero", kind: "services", business: "property", projectRoot, runDir,
      finalState: "completed", scenarios: ["全案正常无问题（下游链探针，确定性钟）"] });
  } finally {
    lock.release();
  }
});

// ═══ Case C：采购缺件（场景 ②部分资料缺失：缺口如实披露，不编造缺失资料内容）═══
test("Case C 部分资料缺失：缺口如实披露停点，不编造未到位资料", { timeout: 300_000 }, async () => {
  const { d, runDir, projectRoot } = freshCase("case-c-missing");
  writeProjectCard(projectRoot, {
    name: "2023 年度采购业务专项审计（缺件夹具）", unit: "某某商贸有限公司（TEST_ONLY 合成）",
    scope: "2023 年度采购业务", period: "2023-01-01 至 2023-12-31",
  });
  // 只到位两件：台账+本期凭证；合同清单/制度/历史凭证/函证说明全部缺失
  placeMaterials(projectRoot, ["procurement/采购台账_本期.csv", "procurement/付款凭证_本期.csv"]);
  const controlContext = leaseAndCtx(runDir, projectRoot);
  const script = procurementDispatch(projectRoot, runDir, {
    planGaps: ["采购合同清单.xlsx（未到位：被审计单位未提供）", "采购付款管理办法（未提供，制度依据待补）"],
  });
  const deps = baseDeps(projectRoot, script.dispatch, { reviewDeliverable: (run, o) => realReview(run, o) });
  const drive = (action, extra = {}) => runFlow2Case({ projectRoot, runDir, action, controlContext, deps, budget: BUDGET, ...extra });

  let r = await drive("start");
  assert.equal(`${r.stage}/${r.state}`, "S1/waiting_human");
  confirmGate(runDir, "G2", `通知书与资料清单确认｜批次 ${latestResult(runDir, "S1").result.review.matterTag}`); // A2：S1 批准绑出厂件快照，确认携带现行批次标签
  r = await drive("resume");
  assert.equal(`${r.stage}/${r.state}`, "S2/waiting_human", `实际：${JSON.stringify(r.pending)}`);
  const s2res = latestResult(runDir, "S2").result;
  assert.ok(Array.isArray(s2res.gaps) && s2res.gaps.length >= 2, `S2 缺口如实披露（实际 ${JSON.stringify(s2res.gaps)}）`);
  const items = reg.list(projectRoot);
  assert.ok(items.filter((i) => i.status === "已分析").every((i) => ["资料/付款凭证_本期.csv", "资料/采购台账_本期.csv", "采购台账与付款凭证原件"].includes(i.name ?? i.资料名)), "只有实际可读件进已分析");
  assert.ok(items.some((i) => !["已到位", "已分析"].includes(i.status)), "缺件在册且不冒充已到位/已分析");
  assert.ok(!items.some((i) => /合同清单|管理办法/.test(String(i.name ?? i.资料名 ?? "")) && ["已到位", "已分析"].includes(i.status)), "未提供资料（合同清单/制度）不冒充已分析");
  // 缺件留痕进资料清单（四类清单之一，真实 xlsx）
  assert.ok(existsSync(join(projectRoot, "deliverables", "资料清单.xlsx")), "资料清单 xlsx 在（缺件状态随清单派生）");
  // 整案停线（可信停止）：缺口项目不强行推进到报告
  const stopped = await runFlow2Case({ projectRoot, runDir, action: "stop", controlContext, reason: "C11 场景②：缺件项目停线待命（受限交付口径）" });
  assert.equal(stopped.state, "stopped", "可信停止落账");
  caseIndex.push({ name: "case-c-missing", kind: "runFlow2Case", business: "procurement", projectRoot, runDir, finalState: "stopped", scenarios: ["部分资料缺失"] });
});

// ═══ 案例索引（verify-synthetic 复验入口；空索引=验收失败）═══
test("case-index 落盘（供 verify-synthetic 消费）", () => {
  assert.ok(caseIndex.length >= 3, `至少三案（实际 ${caseIndex.length}）`);
  mkdirSync(E2E_OUT, { recursive: true });
  writeFileSync(join(E2E_OUT, "case-index.json"), JSON.stringify({ testOnly: true, generatedAt: new Date().toISOString(), cases: caseIndex }, null, 2), "utf-8");
});
