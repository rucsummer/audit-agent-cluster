// C02 §6 报告复核严格收口契约测试：红灯全拒、空 checks 须完整 coverage、上游升版即失效、
// 真实渲染组（真 py + 真 docx + 真机检）。夹具 tests/_artifacts/synthetic/c02/。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  validateReportReview, parseReportReviewReceipt, computeInputSetHash, canonicalReportInputs,
  renderReportOffice, inspectReportOffice, ReportReviewError, REPORT_SECTIONS,
} from "../src/report-review-contract.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "c02");
let n = 0;
const freshDir = () => { const d = join(BASE, `case-${++n}`); rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true }); return d; };

const INPUTS = () => ({
  projectId: "PROJECT-TEST", runId: "RUN-TEST", subject: "测试被审计单位",
  periodStart: "2024-01-01", periodEnd: "2024-12-31", commitSeq: 10,
  packages: [{ issueId: "ISS-A", issueRevision: 2, packageId: "PKG-ISS-A", packageRevision: 3, factsFp: "a".repeat(64), packVersionId: "MP-2", approvalRef: "DEC-1" }],
});
const goodReceipt = () => ({
  schemaVersion: 3, done: true, reportRevision: "RPT-1", reviewPolicyHash: "9".repeat(64),
  coverage: {
    inputSetHash: computeInputSetHash(INPUTS()),
    packageBindings: [{ issueId: "ISS-A", issueRevision: 2, packageId: "PKG-ISS-A", packageRevision: 3, factsFp: "a".repeat(64), packVersionId: "MP-2", approvalRef: "DEC-1" }],
    artifacts: [{ file: "deliverables/report.docx", sha256: "b".repeat(64) }],
    issueIds: ["ISS-A"], sections: [...REPORT_SECTIONS],
  },
  checks: [],
});
const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e.code ?? String(e.message); } };

test("红灯全拒：null/{} /仅checks空壳/done=false/旧版本/坏schema/口径不符", () => {
  const base = { reportRevision: "RPT-1", requiredIssueIds: ["ISS-A"], reportInputs: INPUTS(), reviewPolicyHash: "9".repeat(64) };
  assert.equal(codeOf(() => validateReportReview(null, base)), "REVIEW_EMPTY");
  assert.equal(codeOf(() => validateReportReview({}, base)), "REVIEW_SCHEMA");
  assert.equal(codeOf(() => validateReportReview({ checks: [] }, base)), "REVIEW_SCHEMA", "仅 {checks:[]} 空壳拒收");
  assert.equal(codeOf(() => validateReportReview({ ...goodReceipt(), done: false }, base)), "REVIEW_NOT_DONE");
  assert.equal(codeOf(() => validateReportReview({ ...goodReceipt(), reportRevision: "RPT-0" }, base)), "REPORT_REVISION_STALE");
  assert.equal(codeOf(() => validateReportReview({ ...goodReceipt(), schemaVersion: 2 }, base)), "REVIEW_SCHEMA");
  assert.equal(codeOf(() => validateReportReview({ ...goodReceipt(), reviewPolicyHash: "8".repeat(64) }, base)), "REVIEW_POLICY_MISMATCH");
});

test("覆盖完整性：漏问题/漏文档/inputSetHash 不符/包绑定过期/章节缺/ issueIds 缺 全拒", () => {
  const base = { reportRevision: "RPT-1", requiredIssueIds: ["ISS-A"], reportInputs: INPUTS(), artifactBindings: [{ file: "deliverables/report.docx", sha256: "b".repeat(64) }] };
  assert.equal(validateReportReview(goodReceipt(), base), true, "完整 coverage+空 checks 合法通过");
  const noIssue = goodReceipt(); noIssue.coverage.packageBindings = []; noIssue.coverage.issueIds = [];
  assert.equal(codeOf(() => validateReportReview(noIssue, base)), "COVERAGE_ISSUE_MISSING");
  const noArt = goodReceipt(); noArt.coverage.artifacts = [];
  assert.equal(codeOf(() => validateReportReview(noArt, base)), "COVERAGE_ARTIFACT_MISSING");
  const badHash = goodReceipt(); badHash.coverage.inputSetHash = "0".repeat(64);
  assert.equal(codeOf(() => validateReportReview(badHash, base)), "INPUT_SET_CHANGED");
  const stalePkg = goodReceipt(); stalePkg.coverage.packageBindings[0].packageRevision = 2;
  assert.equal(codeOf(() => validateReportReview(stalePkg, base)), "PACKAGE_BINDING_STALE");
  const noSec = goodReceipt(); noSec.coverage.sections = ["overview"];
  assert.equal(codeOf(() => validateReportReview(noSec, base)), "COVERAGE_SECTIONS_MISSING");
  // checks 形态
  const badCheck = goodReceipt(); badCheck.checks = [{ checkId: "R-1", level: "P9", text: "x" }];
  assert.equal(codeOf(() => validateReportReview(badCheck, base)), "CHECKS_SHAPE");
  const goodCheck = goodReceipt(); goodCheck.checks = [{ checkId: "R-1", level: "P2", text: "措辞", owner: "report-writer", targets: [] }];
  assert.equal(validateReportReview(goodCheck, base), true);
});

test("解析纪律：坏 JSON/空文本/无尾行 JSON → REVIEW_PARSE_INCOMPLETE（不当零缺陷）", () => {
  assert.equal(parseReportReviewReceipt("").code, "REVIEW_PARSE_INCOMPLETE");
  assert.equal(parseReportReviewReceipt("没有 JSON").code, "REVIEW_PARSE_INCOMPLETE");
  assert.equal(parseReportReviewReceipt("前文\n{bad json").code, "REVIEW_PARSE_INCOMPLETE");
  assert.equal(parseReportReviewReceipt("[1,2]").code, "REVIEW_PARSE_INCOMPLETE");
  const p = parseReportReviewReceipt(`前文说明\n${JSON.stringify(goodReceipt())}`);
  assert.equal(p.ok, true);
});

test("inputSetHash 口径：packages 乱序同指纹（canonicalJSON 排序）；内容变则指纹变", () => {
  const a = INPUTS();
  const b = INPUTS();
  b.packages = [...b.packages].reverse();
  assert.equal(computeInputSetHash(a), computeInputSetHash(b));
  const c = INPUTS(); c.packages[0].factsFp = "c".repeat(64);
  assert.notEqual(computeInputSetHash(a), computeInputSetHash(c), "上游事实指纹变 → 输入集合摘要变（升版即失效）");
  const d = INPUTS(); d.periodEnd = "2025-06-30";
  assert.notEqual(computeInputSetHash(a), computeInputSetHash(d), "期间进绑定");
  // INPUTS_SHAPE：缺期间/主体即拒
  const e = INPUTS(); delete e.subject;
  assert.equal(codeOf(() => canonicalReportInputs(e)), "INPUTS_SHAPE");
});

// ── 真实渲染组（真 python + python-docx；假依赖不替代本组）──
test("真实渲染：md→docx 实际产出；内容锚点机检；改金额后 sourceHash 变、快照侧失效", async () => {
  const dir = freshDir();
  const md = join(dir, "审计报告.md");
  writeFileSync(md, "# 专项审计报告\n\n## 审计发现\n\n1. ISS-A 少记保证金 100.00 元。\n\n| 项目 | 金额 |\n| --- | --- |\n| 保证金 | 100.00 |\n", "utf-8");
  const out = join(dir, "审计报告.docx");
  const rr = await renderReportOffice({ projectRoot: dir, sourceFile: md, outputFile: out, reportInputs: INPUTS() });
  assert.equal(existsSync(out), true, "DOCX 实际产出");
  assert.equal(rr.inputSetHash, computeInputSetHash(INPUTS()));
  assert.match(rr.sourceHash, /^[0-9a-f]{64}$/);
  const insp = await inspectReportOffice({ file: out, expectedSourceHash: rr.sourceHash, expectedInputSetHash: rr.inputSetHash, expectContentContains: ["ISS-A", "100.00", "保证金"], expectLayout: true });
  assert.equal(insp.contentPassed, true, `机检锚点全中：${insp.issues.join("；")}`);
  assert.equal(insp.layoutState, "passed");
  // 缺锚点 → contentPassed=false
  const insp2 = await inspectReportOffice({ file: out, expectContentContains: ["不存在的锚点XYZ"] });
  assert.equal(insp2.contentPassed, false);
  assert.equal(insp2.layoutState, "unverified", "未要求版式探针时如实报 unverified（不假称）");
  // 改金额 → sourceHash 变（报告与源稿同版纪律的物理基础）
  writeFileSync(md, "# 专项审计报告\n\n## 审计发现\n\n1. ISS-A 少记保证金 80.00 元。\n", "utf-8");
  const rr2 = await renderReportOffice({ projectRoot: dir, sourceFile: md, outputFile: out, reportInputs: INPUTS() });
  assert.notEqual(rr2.sourceHash, rr.sourceHash, "改金额后源稿指纹变");
  const insp3 = await inspectReportOffice({ file: out, expectContentContains: ["80.00"] });
  assert.equal(insp3.contentPassed, true, "重渲染后 docx 文本实际变为 80");
});

// ── recordReportReverification（defect-registry，C02 rpt 缺陷显式销项通道）──
import { acquire } from "../src/control.mjs";
import { createControlContext } from "../src/control-context.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";

function mkRun4Rpt() {
  const d = freshDir();
  const runDir = join(d, "run");
  const projectRoot = join(d, "proj");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  mkdirSync(join(projectRoot, "analysis", "底稿"), { recursive: true });
  writeFileSync(join(projectRoot, "analysis", "底稿", "wp.xlsx"), "fake-wp", "utf-8");
  writeFileSync(join(runDir, ".synthetic-run"), "{}");
  acquire(runDir, "test-main", { caller: "test-main", flowVersion: "flow-v2" });
  const controlContext = createControlContext({ runDir, projectRoot, trustedCaller: "test-main" });
  // 一个已批准包（上游）+ 一件当前版本 rpt 缺陷
  const r = ip.registerIssue(runDir, "ISS-A", { facts: "x 少记 100.00", evidence: [], periodStart: "2024-01-01", periodEnd: "2024-12-31" });
  ip.attachListRow(runDir, "PKG-ISS-A", { rowId: "r1", issueRevision: 1 });
  ip.attachWorkingPaper(runDir, "PKG-ISS-A", { wpId: "w1", file: "analysis/底稿/wp.xlsx", issueRevision: 1 });
  ip.recordReceipt(runDir, "PKG-ISS-A", { kind: "verifier", ok: true });
  ip.recordReceipt(runDir, "PKG-ISS-A", { kind: "qa", ok: true });
  ip.promoteToReviewable(runDir, "PKG-ISS-A");
  const decD = syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: "合成包批准 DEC-1", approver: "op" }).d; // R1
  ip.recordHumanApproval(runDir, "PKG-ISS-A", { d: decD, approver: "op" });
  writeFileSync(join(projectRoot, "deliverables", "审计报告.docx"), "# 报告\n\nISS-A 100.00 元。\n", "utf-8");
  const artifactBindings = [{ file: "deliverables/审计报告.docx", sha256: createHash("sha256").update(readFileSync(join(projectRoot, "deliverables", "审计报告.docx"))).digest("hex") }];
  const reportInputs = { projectId: "P", runId: "R", subject: "S", periodStart: "2024-01-01", periodEnd: "2024-12-31", commitSeq: null, packages: [{ issueId: "ISS-A", issueRevision: 1, packageId: "PKG-ISS-A", packageRevision: 1, factsFp: ip.getPackage(runDir, "PKG-ISS-A") ? ip.readPackages(runDir).issues.get("ISS-A").factsFp : null, packVersionId: null, approvalRef: decD }] };
  return { d, runDir, projectRoot, controlContext, artifactBindings, reportInputs };
}
const goodReverifyReceipt = (inputs, artifacts) => ({
  schemaVersion: 3, done: true, reportRevision: "RPT-1", reviewPolicyHash: undefined,
  coverage: { inputSetHash: computeInputSetHash(inputs), packageBindings: inputs.packages, artifacts, issueIds: ["ISS-A"], sections: [...REPORT_SECTIONS] },
  checks: [],
});

test("recordReportReverification：当前版本+绑定完整才销项；上游升版/文件改动/伪造上下文全拒", () => {
  const { runDir, projectRoot, controlContext, artifactBindings, reportInputs } = mkRun4Rpt();
  // 登记一件当前版本 rpt 缺陷（veto 级阻断）
  const reg = dr.registerFromReceipt(runDir, { checkId: "R-01", level: "P1", text: "金额需复核" }, { objectId: "rpt:RPT-1:batch", objectVersion: "RPT-1", source: "verifier:s5", stage: "S5" });
  const defectId = reg.defect.defectId;
  // 伪造控制上下文 → 拒绝
  assert.throws(() => dr.recordReportReverification(runDir, { objectId: "rpt:RPT-1:batch", objectVersion: "RPT-1", receipt: goodReverifyReceipt(reportInputs, artifactBindings), artifactBindings, reportInputs, projectRoot, controlContext: { holder: "test-main" } }), (e) => e.code === "CONTROL_CONTEXT_FORGED");
  // 正确销项
  const ok = dr.recordReportReverification(runDir, { objectId: "rpt:RPT-1:batch", objectVersion: "RPT-1", receipt: goodReverifyReceipt(reportInputs, artifactBindings), artifactBindings, reportInputs, projectRoot, controlContext });
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(ok.closed, [defectId], "当前版本缺陷关闭");
  assert.equal(dr.readDefects(runDir).defects.get(defectId).status, "closed");

  // 场景 B：缺陷登记在旧版本 RPT-0，复验 RPT-1 → 不销旧项
  const s2 = mkRun4Rpt();
  const reg2 = dr.registerFromReceipt(s2.runDir, { checkId: "R-02", level: "P1", text: "旧版本缺陷" }, { objectId: "rpt:RPT-0:batch", objectVersion: "RPT-0", source: "verifier:s5", stage: "S5" });
  const rc2 = goodReverifyReceipt(s2.reportInputs, s2.artifactBindings);
  const r2 = dr.recordReportReverification(s2.runDir, { objectId: "rpt:RPT-0:batch", objectVersion: "RPT-0", receipt: { ...rc2, reportRevision: "RPT-0" }, artifactBindings: s2.artifactBindings, reportInputs: s2.reportInputs, projectRoot: s2.projectRoot, controlContext: s2.controlContext });
  assert.equal(r2.ok, true);
  // 再试「验证新版 RPT-1 想销 RPT-0 的旧缺陷」——objectVersion 传 RPT-1 时旧缺陷不得随销
  const reg3 = dr.registerFromReceipt(s2.runDir, { checkId: "R-03", level: "P1", text: "另一旧版本缺陷" }, { objectId: "rpt:RPT-1:batch", objectVersion: "RPT-0", source: "verifier:s5", stage: "S5" });
  const r3 = dr.recordReportReverification(s2.runDir, { objectId: "rpt:RPT-1:batch", objectVersion: "RPT-1", receipt: { ...goodReverifyReceipt(s2.reportInputs, s2.artifactBindings), reportRevision: "RPT-1" }, artifactBindings: s2.artifactBindings, reportInputs: s2.reportInputs, projectRoot: s2.projectRoot, controlContext: s2.controlContext });
  assert.equal(r3.ok, true);
  assert.deepEqual(r3.closed, [], "登记在旧版本的缺陷不随新版销项");
  assert.equal(r3.skipped[0].defectId, reg3.defect.defectId);
  assert.equal(dr.readDefects(s2.runDir).defects.get(reg3.defect.defectId).status, "open");

  // 场景 C：上游升版（换版后旧批准失效）→ 拒绝销项
  const s3 = mkRun4Rpt();
  dr.registerFromReceipt(s3.runDir, { checkId: "R-04", level: "P1", text: "x" }, { objectId: "rpt:RPT-1:batch", objectVersion: "RPT-1", source: "verifier:s5", stage: "S5" });
  ip.bumpIssueRevision(s3.runDir, "ISS-A", { reason: "人改事实" }); // packageRevision 1→2，批准清空
  const r4 = dr.recordReportReverification(s3.runDir, { objectId: "rpt:RPT-1:batch", objectVersion: "RPT-1", receipt: goodReverifyReceipt(s3.reportInputs, s3.artifactBindings), artifactBindings: s3.artifactBindings, reportInputs: s3.reportInputs, projectRoot: s3.projectRoot, controlContext: s3.controlContext });
  assert.equal(r4.ok, false, "上游升版后不复验销旧项");
  assert.match(r4.reason, /升版/);
  // 场景 D：出厂文件被改 → hash 不符拒绝
  const s4 = mkRun4Rpt();
  dr.registerFromReceipt(s4.runDir, { checkId: "R-05", level: "P1", text: "x" }, { objectId: "rpt:RPT-1:batch", objectVersion: "RPT-1", source: "verifier:s5", stage: "S5" });
  writeFileSync(join(s4.projectRoot, "deliverables", "审计报告.docx"), "# 报告\n\nISS-A 80.00 元（被改）。\n", "utf-8");
  const r5 = dr.recordReportReverification(s4.runDir, { objectId: "rpt:RPT-1:batch", objectVersion: "RPT-1", receipt: goodReverifyReceipt(s4.reportInputs, s4.artifactBindings), artifactBindings: s4.artifactBindings, reportInputs: s4.reportInputs, projectRoot: s4.projectRoot, controlContext: s4.controlContext });
  assert.equal(r5.ok, false);
  assert.match(r5.reason, /出厂文件已改/);
});
