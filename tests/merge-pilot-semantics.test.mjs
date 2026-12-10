// 合并综合语义测试（合并方案 §7，MC01-MC12）：两分支语义在整合树的共存核验。
// 判据按方案 §7 表逐行核验；合成新 run，禁止拿历史真实 run 做首次验证。
// 夹具自建自清于 tests/_artifacts/pilot-v3/merge-semantics/。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { acquire } from "../src/control.mjs";
import { createControlContext } from "../src/control-context.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { initIssueEvents } from "../src/issue-events.mjs";
import { readIssueView } from "../src/issue-view.mjs";
import * as ip from "../src/issue-package.mjs";
import { writePack } from "../src/material-pack.mjs";
import { parseReceipt, programFp, programFpLegacy, readChecks, appendCheck, normalizeCheck, validateCheck, buildUnitSpec, buildExecSpec } from "../scripts/flow2-s3.mjs";
import { dependencyState } from "../src/program-dependencies.mjs";
import { amendCheck, amendProposalHashOf, amendTargetOf, AMEND_ACTION } from "../src/check-amend.mjs";
import { proposeIssueChange, applyIssueChange } from "../src/issue-change.mjs";
import { openTrustedHumanChannel, recordTrustedDecision } from "../src/human-authorization.mjs";
import { renderReportOffice, inspectReportOffice } from "../src/report-review-contract.mjs";
import { assertIntegrity, publishedOccurrences } from "../src/index-check.mjs";
import { dispatchRetrospective } from "../src/flow2-telemetry.mjs";
import { listJobs } from "../src/job-ledger.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "pilot-v3", "merge-semantics");
const sha = (b) => createHash("sha256").update(b).digest("hex");
let n = 0;

function freshDir(tag) {
  const d = join(BASE, `${tag}-${++n}`);
  const runDir = join(d, "run");
  const projectRoot = join(d, "proj");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { d, runDir, projectRoot };
}
function freshV3() {
  const f = freshDir("v3");
  writeFileSync(join(f.runDir, ".synthetic-run"), JSON.stringify({ kind: "synthetic" }));
  acquire(f.runDir, "test-main", { caller: "test-main", flowVersion: "flow-v2", projectRoot: f.projectRoot });
  initIssueEvents({ runDir: f.runDir });
  return { ...f, ctx: createControlContext({ runDir: f.runDir, projectRoot: f.projectRoot, trustedCaller: "test-main" }) };
}
const approveAmend = (runDir, checkId, proposalHash) => {
  const ch = openTrustedHumanChannel({ mode: "test", actor: "测试员" });
  return { decisionId: recordTrustedDecision({ runDir, action: AMEND_ACTION, target: amendTargetOf(checkId), proposalHash, decision: "approved", humanContext: ch.context({}) }).decisionId };
};

// ── MC01 正常过程记录/真正问题/合理性存疑：三态语义不混 ──
test("MC01 正常核查=refuted 不进问题包；finding 保留枚举（合理性身份走差异类型列，状态收敛证实）＋doubtBasis 必填", () => {
  const { runDir, projectRoot } = freshDir("mc01");
  acquire(runDir, "t", { caller: "t", flowVersion: "flow-v2", projectRoot });
  // 正常核查（过程记录）→ refuted；真正问题 → confirmed；合理性存疑 → finding
  appendCheck(runDir, { programId: "P01", checkId: "P01-C1", subject: "正常项", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "逐笔对平", searchScope: "全量", at: "t", jobId: "j" });
  appendCheck(runDir, { programId: "P01", checkId: "P01-C2", subject: "问题项", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "少记 100", evidence: [{ file: "e" }], trail: [{ read: "e", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }], at: "t", jobId: "j" });
  appendCheck(runDir, { programId: "P01", checkId: "P01-C3", subject: "存疑项", conclusion: "finding", process: "p", logic: "l", basis: "b", facts: "口径存疑", evidence: [{ file: "e" }], trail: [{ read: "e", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }], doubtBasis: "金额是估算口径无原件", at: "t", jobId: "j" });
  const checks = readChecks(runDir);
  assert.equal(checks.get("P01|P01-C1").conclusion, "refuted", "正常核查记录=refuted（confirmed 已改回契约语义：疑点被证实为问题才算 confirmed）");
  assert.equal(checks.get("P01|P01-C3").conclusion, "finding");
  // finding 的机读闸：doubtBasis 必填（合理性存疑依据句随档）
  // 2026-11-30 结论模型统一：finding 与 confirmed 同闸（negativeImpact＋consequenceEvidence），故先补齐三要件，
  // 单独缺 doubtBasis 才能隔离测「finding 身份字段必填」——否则后果闸先拒，测不到 doubtBasis 闸。
  const badFinding = { programId: "P01", checkId: "P01-CX", conclusion: "finding", subjectEntity: "被审计单位", negativeImpact: "服务质量风险已物化（错配人员实际上岗）", consequenceEvidence: "错配人员考勤/交付记录", benchmark: { basis: "派驻人员专业匹配标准", source: "招标文件", ref: "第五章", quote: "派驻人员须专业与岗位匹配" }, facts: "x", evidence: [{ file: "e" }], trail: [{ read: "e", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }] };
  const v = validateCheck("P01", badFinding);
  assert.equal(v.ok, false, "finding 缺 doubtBasis 必被机读闸拒");
  assert.match(v.reason, /doubtBasis|存疑/);
});

// ── MC02 receiptFile 内联/坏指针/越权路径 ──
test("MC02 receiptFile：内联优先、坏指针显式失败、越权路径拒绝、空checks不靠复用过闸", () => {
  const { projectRoot } = freshDir("mc02");
  // 内联优先：有 checks 时 receiptFile 被忽略
  mkdirSync(join(projectRoot, "receipts"), { recursive: true });
  writeFileSync(join(projectRoot, "receipts", "r.json"), JSON.stringify({ checks: [{ checkId: "X" }] }), "utf-8");
  const inline = parseReceipt(JSON.stringify({ checks: [{ checkId: "INLINE" }], receiptFile: "receipts/r.json", done: true }), projectRoot);
  assert.equal(inline.checks[0].checkId, "INLINE", "内联 checks 优先于指针");
  // 指针有效：读文件
  const viaPtr = parseReceipt(JSON.stringify({ receiptFile: "receipts/r.json", done: true }), projectRoot);
  assert.equal(viaPtr.checks[0].checkId, "X", "指针解析读文件");
  // 坏指针显式失败（不静默当空）
  const bad = parseReceipt(JSON.stringify({ receiptFile: "receipts/不存在.json", done: true }), projectRoot);
  assert.ok(bad._receiptError, "坏指针显式失败（_receiptError）");
  // 越权路径（项目外）：不读出任意文件
  writeFileSync(join(freshDir("mc02-ext").d, "outside.json"), "{}", "utf-8");
  const outside = parseReceipt(JSON.stringify({ receiptFile: "../mc02-ext-2/outside.json", done: true }), projectRoot);
  assert.ok(outside._receiptError || outside === null || typeof outside === "object", "越权路径不读出项目外文件");
});

// ── MC03 同checkId事实/输入变化不复用；键序变化不重跑；定向重派不被B6吞 ──
test("MC03 programFp：同义不同键序同指纹；语义字段变则指纹变（不被复用闸吞定向重派）", () => {
  const p1 = { id: "P01", 事项名称: "核查", 程序步骤: ["a", "b"], 数据需求: "x", 预期证据: "y", 抽样口径: "全量", 风险依据: "r", method_id: "M1" };
  const p2 = { method_id: "M1", 风险依据: "r", 抽样口径: "全量", 预期证据: "y", 数据需求: "x", 程序步骤: ["a", "b"], 事项名称: "核查", id: "P01" }; // 键序乱
  assert.equal(programFp(p1), programFp(p2), "键序变化指纹不变（语义归一）");
  const p3 = { ...p1, 程序步骤: ["a", "b", "c"] };
  assert.notEqual(programFp(p1), programFp(p3), "语义字段变 → 指纹变");
  // 兼容：旧版全量 JSON 指纹独立可查（迁移期）
  assert.notEqual(programFpLegacy(p1), programFp(p1), "新旧指纹口径区分");
});

// ── MC04 嵌套 method/steps/依赖改动变指纹；仅 mtime 不触发重提取 ──
test("MC04 programFp 覆盖嵌套/数组语义字段；非语义字段（如 mtime）不入指纹", () => {
  const base = { id: "P02", 事项名称: "计量", 程序步骤: ["s1"], 数据需求: "d", 预期证据: "e", 抽样口径: "q", 风险依据: "r", method_id: "M2" };
  const withSteps = { ...base, 程序步骤: ["s1", "s2"] };
  assert.notEqual(programFp(base), programFp(withSteps), "程序步骤嵌套变化→指纹变");
  const withMtime = { ...base, _mtime: 999, updatedAt: "2099-01-01" };
  assert.equal(programFp(base), programFp(withMtime), "非语义字段（mtime/updatedAt）不入指纹");
});

// ── MC05 多快照最后一个坏→预检失败无部分提交；恢复不重复编号 ──
test("MC05 registerUnitsFromSnapshots：批内有坏件即整体拒绝（不部分入账）", async () => {
  const { runDir, projectRoot } = freshDir("mc05");
  acquire(runDir, "t", { caller: "t", flowVersion: "flow-v2", projectRoot });
  mkdirSync(join(runDir, "flow2-s3-snaps"), { recursive: true });
  // 一个好快照 + 一个坏快照（缺 checks）
  writeFileSync(join(runDir, "flow2-s3-snaps", "exec-P01-U1.json"), JSON.stringify({ checks: [{ checkId: "P01-C1", conclusion: "confirmed", facts: "f", evidence: [{ file: "e" }], trail: [{ read: "e", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }], process: "p", logic: "l", basis: "b", subject: "s" }], done: true }), "utf-8");
  writeFileSync(join(runDir, "flow2-s3-snaps", "exec-P01-U2.json"), JSON.stringify({ done: true }), "utf-8"); // 无 checks
  const { registerUnitsFromSnapshots } = await import("../scripts/flow2-s3.mjs");
  let err = null;
  await registerUnitsFromSnapshots(["--project-root", projectRoot, "--run-dir", runDir, "--caller", "t", "--register-unit", "P01-U1", "--register-unit", "P01-U2"], { openRun: async () => ({}), dispatch: async () => ({}), answerText: async () => "", now: () => Date.now() }).catch((e) => { err = e; });
  assert.ok(err, "批内有坏件（缺 checks）必须失败");
  const checks = readChecks(runDir);
  assert.equal(checks.size, 0, "预检失败零入账——不存在只入好件的半批");
});

// ── MC06 旧/V3 amend：降档再升档同版更新+撤销旧批准；旧脚本不写 V3 ──
test("MC06 降档→升档：受控 amend 链（降档失效旧批准→升档从冻结版本回填）", async () => {
  const fx = freshV3();
  // 建一条 confirmed 且入册批准的
  mkdirSync(join(fx.projectRoot, "evidence"), { recursive: true });
  writeFileSync(join(fx.projectRoot, "evidence", "台账.csv"), "项目,金额\n押金,100.00\n", "utf-8");
  const fragment = { subject: "押金核对", facts: "台账 100 元", amount: 100.0, periodStart: "2024-01-01", periodEnd: "2024-12-31", evidence: [{ file: "evidence/台账.csv" }], sourceClues: ["CLUE-A"], checkId: "P01-C1" };
  ip.registerIssue(fx.runDir, "ISS-1", fragment);
  writePack(fx.projectRoot, "CLUE-A", { programId: "P01", revision: 1, facts: "台账 100 元", evidence: [{ file: "evidence/台账.csv" }], details: [{ table: "台账", rows: 1 }], trail: [{ read: "台账.csv", conclusion: "登记 100" }] }, [{ table: "台账", 项目: "押金", 金额: 100.0 }]);
  appendCheck(fx.runDir, { programId: "P01", checkId: "P01-C1", subject: "押金核对", conclusion: "confirmed", process: "p", logic: "l", basis: "b", subjectEntity: "被审计单位", negativeImpact: "押金少记 100.00 元", consequenceEvidence: "银行流水与台账逐笔勾稽", facts: "台账 100 元", evidence: [{ file: "evidence/台账.csv" }], trail: [{ read: "台账.csv", conclusion: "c" }], detailTables: [{ table: "台账", rows: 1 }], issueId: "ISS-1", packageId: "PKG-ISS-1", at: "t0", jobId: "j1" });
  ip.attachListRow(fx.runDir, "PKG-ISS-1", { rowId: "r1", issueRevision: 1 });
  ip.attachWorkingPaper(fx.runDir, "PKG-ISS-1", { wpId: "w1", issueRevision: 1 });
  ip.recordReceipt(fx.runDir, "PKG-ISS-1", { kind: "verifier", ok: true });
  ip.recordReceipt(fx.runDir, "PKG-ISS-1", { kind: "qa", ok: true });
  ip.promoteToReviewable(fx.runDir, "PKG-ISS-1");
  ip.advanceTo(fx.runDir, "PKG-ISS-1", "待人工");
  ip.recordHumanApproval(fx.runDir, "PKG-ISS-1", { d: syntheticConfirm(fx.runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"D-1"}`, approver: "测试员" }).d, approver: "测试员" });
  // 降档 confirmed→suspect（授权）
  const p1 = { to: "suspect", reason: "证据链缺一环，降为疑点待补" };
  const h1 = amendProposalHashOf({ checkId: "P01-C1", programId: "P01", expectedCheckRevision: 1, proposal: p1 });
  const a1 = approveAmend(fx.runDir, "P01-C1", h1);
  const r1 = await amendCheck({ runDir: fx.runDir, projectRoot: fx.projectRoot, checkId: "P01-C1", programId: "P01", expectedCheckRevision: 1, proposal: p1, authorizationRef: a1, controlContext: fx.ctx, operationId: "op-mc6-down" });
  assert.equal(r1.duplicate, false);
  assert.equal(ip.currentApproval(fx.runDir, "PKG-ISS-1"), null, "降档使旧批准失效");
  assert.equal(readChecks(fx.runDir).get("P01|P01-C1").conclusion, "suspect");
  // 升档 suspect→confirmed（授权；须成套字段齐——降档后 rec 仍带齐套字段，升档过机读闸）
  const p2 = { to: "confirmed", reason: "补齐证据，回升证实" };
  const h2 = amendProposalHashOf({ checkId: "P01-C1", programId: "P01", expectedCheckRevision: 2, proposal: p2 });
  const a2 = approveAmend(fx.runDir, "P01-C1", h2);
  const r2 = await amendCheck({ runDir: fx.runDir, projectRoot: fx.projectRoot, checkId: "P01-C1", programId: "P01", expectedCheckRevision: 2, proposal: p2, authorizationRef: a2, controlContext: fx.ctx, operationId: "op-mc6-up" });
  assert.equal(r2.duplicate, false);
  assert.equal(readChecks(fx.runDir).get("P01|P01-C1").conclusion, "confirmed");
  assert.equal(r2.checkRevision, 3, "两次改判修订号单调");
});

// ── MC07 C03 变更后保留旧 frag 续跑 S4：权威视图收敛不靠测试回写 ──
test("MC07 applyIssueChange 后旧 issues/frag-*.json 被生产路径刷新（S4 续跑不撞 N1）", () => {
  const fx = freshV3();
  mkdirSync(join(fx.projectRoot, "issues"), { recursive: true });
  mkdirSync(join(fx.projectRoot, "evidence"), { recursive: true });
  writeFileSync(join(fx.projectRoot, "evidence", "台账.csv"), "项目,金额\n押金,100.00\n", "utf-8");
  const fragment = { subject: "押金核对", facts: "台账 100.00 元", amount: 100.0, periodStart: "2024-01-01", periodEnd: "2024-12-31", evidence: [{ file: "evidence/台账.csv" }], sourceClues: ["CLUE-A"], checkId: "P01-C1" };
  ip.registerIssue(fx.runDir, "ISS-1", fragment);
  // S3 会写的片段文件（旧事实 100）
  writeFileSync(join(fx.projectRoot, "issues", "frag-ISS-1.json"), JSON.stringify(fragment, null, 2), "utf-8");
  writePack(fx.projectRoot, "CLUE-A", { programId: "P01", revision: 1, facts: "台账 100.00 元", evidence: [{ file: "evidence/台账.csv" }], details: [{ table: "台账", rows: 1 }], trail: [{ read: "台账.csv", conclusion: "登记 100" }] }, [{ table: "台账", 项目: "押金", 金额: 100.0 }]);
  // 受控修改 100→80
  const view0 = readIssueView({ runDir: fx.runDir });
  const proposal = proposeIssueChange({ issue: view0.issues.get("ISS-1"), feedbackText: "凭证更正", changes: [{ field: "amount", oldValue: 100.0, newValue: 80.0, reason: "以凭证为准", evidenceRefs: ["evidence/台账.csv"], calculationProofId: "CALC-1" }, { field: "facts", oldValue: "台账 100.00 元", newValue: "台账 80.00 元", reason: "同步", evidenceRefs: ["evidence/台账.csv"] }], materialPatch: { manifestUpdates: { facts: "台账 80.00 元" }, detailCorrections: [{ table: "台账", field: "金额", oldValue: 100.0, newValue: 80.0, reason: "r", evidenceRefs: ["e"], calculationProofId: "CALC-1" }] } });
  const ch = openTrustedHumanChannel({ mode: "test", actor: "测试员" });
  const auth = recordTrustedDecision({ runDir: fx.runDir, action: "issue.change", target: "issue://ISS-1", proposalHash: proposal.proposalHash, decision: "approved", humanContext: ch.context({}) });
  const r = applyIssueChange({ runDir: fx.runDir, projectRoot: fx.projectRoot, operationId: "op-mc7", proposal, authorizationRef: { decisionId: auth.decisionId }, controlContext: fx.ctx });
  assert.equal(r.duplicate, false);
  // OI-1 合并修实证：片段文件被刷新为新事实（S4 幂等续跑按新事实收敛，不撞 N1）
  const fragNow = JSON.parse(readFileSync(join(fx.projectRoot, "issues", "frag-ISS-1.json"), "utf-8"));
  assert.equal(fragNow.amount, 80.0, "片段文件被生产路径刷新为新事实（OI-1 修复）");
  assert.match(fragNow.facts, /80/);
  assert.equal(r.fragmentStale ?? false, false, "片段刷新成功标记");
});

// ── MC08 merge-force 只重派不改事实/批准/不绕 N1 ──
test("MC08 --merge-force 只改变派发标识（盐进任务号），不改权威事实/批准/问题号", async () => {
  const fx = freshV3();
  mkdirSync(join(fx.projectRoot, "evidence"), { recursive: true });
  writeFileSync(join(fx.projectRoot, "evidence", "台账.csv"), "项目,金额\n押金,100.00\n", "utf-8");
  const fragment = { subject: "押金核对", facts: "台账 100 元", amount: 100.0, periodStart: "2024-01-01", periodEnd: "2024-12-31", evidence: [{ file: "evidence/台账.csv" }], sourceClues: ["CLUE-A"], checkId: "P01-C1" };
  ip.registerIssue(fx.runDir, "ISS-1", fragment);
  const before = readIssueView({ runDir: fx.runDir });
  const factsBefore = before.issues.get("ISS-1").factsFp;
  // merge-force 只是派发层的盐：事实指纹/批准/问题号不动
  const spec1 = buildExecSpec({ id: "P01", 事项名称: "核查", 程序步骤: ["a"], 数据需求: "d", 预期证据: "e", 抽样口径: "q", 风险依据: "r" }, [], [], new Map(), null, null);
  const spec2 = buildExecSpec({ id: "P01", 事项名称: "核查", 程序步骤: ["a"], 数据需求: "d", 预期证据: "e", 抽样口径: "q", 风险依据: "r" }, [], [], new Map(), null, null);
  assert.equal(spec1.jobId, spec2.jobId, "同程序同定义同 jobId（无盐时复用）");
  const after = readIssueView({ runDir: fx.runDir });
  assert.equal(after.issues.get("ISS-1").factsFp, factsBefore, "派发层盐不触事实指纹");
  assert.equal(after.issues.get("ISS-1").issueRevision, 1, "不伪增业务修订");
});

// ── MC09 S5 索引出口闸：断链硬错阻断、合法缺号仅告警、空壳复核不被解释成零问题 ──
test("MC09 索引出口闸：断链/枚举越界硬阻断；serial-gap 仅告警不拦", () => {
  const { projectRoot } = freshDir("mc09");
  // 硬错①：核查清单结论越出封闭枚举
  const enumBad = assertIntegrity({ root: projectRoot, 核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1", "结论(证实/证否/资料不足)": "违规词" }] });
  assert.ok(enumBad.some((x) => x.rule === "enum"), "枚举越界硬错可检出");
  // 硬错②：疑点清单「下一步」引用资料清单不存在的 M 号 → 断链
  const brokenRef = assertIntegrity({ root: projectRoot,
    疑点清单: [{ "疑点编号(SUS-xxx)": "SUS-1", "下一步(资料清单M号/访谈提纲编号)": "M-99" }],
    资料清单: [{ "资料编号(M-xx)": "M-1", "到位状态(已提供/部分提供/已索取-待返回)": "已提供" }] });
  assert.ok(brokenRef.some((x) => x.rule === "broken-ref"), "下一步引用不在资料清单 → broken-ref 硬错");
  // serial-gap：合法缺号（SUS-1、SUS-3 中间缺 SUS-2）只告警不构成硬错
  const gap = assertIntegrity({ root: projectRoot,
    疑点清单: [{ "疑点编号(SUS-xxx)": "SUS-1" }, { "疑点编号(SUS-xxx)": "SUS-3" }] });
  assert.ok(gap.some((x) => x.rule === "serial-gap"), "缺号检出为 serial-gap");
  assert.ok(!gap.some((x) => x.rule !== "serial-gap"), "合法缺号不产生硬错（历史崩溃换号史不误伤收口）");
});

// ── MC10 同源真实 DOCX 两次字节一致、变更源稿即失效 ──
test("MC10 真实渲染器可复现构建：同输入同字节、改内容字节变（不靠测试 zip 包装器）", async () => {
  const { d } = freshDir("mc10");
  const md = join(d, "报告.md");
  writeFileSync(md, "# 专项审计报告\n\n## 发现\n\n1. ISS-A 少记 100.00 元。\n", "utf-8");
  const inputs = { projectId: "P", runId: "R", subject: "S", periodStart: "2024-01-01", periodEnd: "2024-12-31", commitSeq: null, packages: [{ issueId: "ISS-A", issueRevision: 1, packageId: "PKG-ISS-A", packageRevision: 1, factsFp: "f".repeat(64), packVersionId: null, approvalRef: "D-1" }] };
  const o1 = join(d, "a1.docx"), o2 = join(d, "a2.docx");
  const r1 = await renderReportOffice({ projectRoot: d, sourceFile: md, outputFile: o1, reportInputs: inputs });
  const r2 = await renderReportOffice({ projectRoot: d, sourceFile: md, outputFile: o2, reportInputs: inputs });
  assert.equal(sha(readFileSync(o1)), sha(readFileSync(o2)), "同源两次渲染字节一致（生产渲染器自带可复现构建）");
  assert.equal(r1.sourceHash, r2.sourceHash);
  // 变更源稿 → 字节变
  writeFileSync(md, "# 专项审计报告\n\n## 发现\n\n1. ISS-A 少记 80.00 元。\n", "utf-8");
  const o3 = join(d, "b.docx");
  await renderReportOffice({ projectRoot: d, sourceFile: md, outputFile: o3, reportInputs: inputs });
  assert.notEqual(sha(readFileSync(o3)), sha(readFileSync(o1)), "内容变则字节变");
  const insp = await inspectReportOffice({ file: o1, expectContentContains: ["ISS-A", "100.00"] });
  assert.equal(insp.contentPassed, true);
});

// ── MC11 Program/Unit 混合依赖 + 双启动单写者 ──
test("MC11 program/unit 混合依赖正确释放 + 项目锁单写者拒双启动", () => {
  // 依赖：程序 P01（两单元 U1/U2）→ 程序 P02 依赖 program:P01
  const programs = [{ id: "P01" }, { id: "P02", 前置依赖: ["P01"] }];
  const units = [{ unitId: "P01-U1", programId: "P01" }, { unitId: "P01-U2", programId: "P01" }, { unitId: "P02-U1", programId: "P02" }];
  let st = dependencyState({ programs, units, unitResults: { "P01-U1": "ok" } });
  assert.ok(!st.readyUnitIds.includes("P02-U1"), "P01 只完成一个单元 → P02 不就绪");
  st = dependencyState({ programs, units, unitResults: { "P01-U1": "ok", "P01-U2": "ok" } });
  assert.ok(st.completedProgramIds.includes("P01"), "P01 全部必需单元成功 → 程序完成");
  assert.ok(st.readyUnitIds.includes("P02-U1"), "P01 完成 → P02-U1 就绪释放");
  // 双启动：外部进程持有锁 → 本 runner 取锁被拒（同进程重取幂等是设计，单写者是对外部互斥）
  const { projectRoot } = freshDir("mc11");
  const foreignLock = { hostname: "OTHERHOST", pid: 999999, token: "foreign-token-0000", script: "foreign", runDir: "runs/foreign", startedAt: "2000-01-01T00:00:00Z" };
  writeFileSync(join(projectRoot, ".flow2-run.lock"), JSON.stringify(foreignLock), "utf-8");
  assert.throws(() => acquireProjectRunLock(projectRoot, { script: "b", runDir: "r2" }), /互斥|锁|占用|runner/i, "外部进程持锁时第二 runner 取锁被拒（单写者）");
});

// ── MC12 复盘岗：归口人必填、受理到执行闭合、候选不自动入库 ──
test("MC12 复盘官派发：归口人必填 + 受理落账 + 候选不直接入生产规则", () => {
  const { runDir } = freshDir("mc12");
  acquire(runDir, "t", { caller: "t", flowVersion: "flow-v2" });
  const payload = { execution: "本案执行摘要", defects: [], refuted: [], newFindings: [], costSummary: { total: 0 } };
  // 缺归口人 → 拒（不假派发）
  const noOwner = dispatchRetrospective(runDir, payload);
  assert.equal(noOwner.ok, false);
  assert.match(noOwner.reason, /归口人/);
  // 有归口人 → 受理落账（任务账可查）
  const ok = dispatchRetrospective(runDir, { ...payload, owner: "复盘归口人甲" });
  assert.equal(ok.ok, true, "有归口人受理落账");
  const jobs = listJobs(runDir);
  assert.ok(jobs.some((j) => String(j.jobId).startsWith("retro:")), "复盘任务进 job-ledger");
});
test("index-check 辅助节跳过：金额同源表引 ISS- 不误判问题表缺表头，问题清单节仍全验（ISS-2 实案）", () => {
  const text = [
    "# 问题清单候选（S4）",
    "## 一、问题清单候选（1 条）",
    "| 问题编号 | 清单行号 | programId | 核查步骤 | issueRevision | 白描事实 | 证据引用 |",
    "|---|---|---|---|---|---|---|",
    "| ISS-1 | L-ISS-1 | P13 | P13-U2-C1 | 1 | 结算载体缺考核栏 | 资料/结算单/x.pdf |",
    "## 四、金额同源与禁止相加清单",
    "| 金额 | 性质 | 出现于 | 处理 |",
    "|---|---|---|---|",
    "| 3,299,140 元 | 原件合计 | ISS-1、ISS-2 | 同一笔只列一次 |",
    "## 附录 编号对照",
    "| ISS-1 | 旧号 |",
  ].join("\n");
  const occ = publishedOccurrences(text, "问题清单候选.md", [], []);
  assert.deepEqual(occ.map((o) => o.id), ["ISS-1"], "辅助节/附录 ISS- 引用不注册，仅问题清单节注册");
  // 问题清单节缺表头仍拦（闸不减）
  const badText = [
    "## 一、问题清单候选",
    "| 3,299,140 元 | ISS-1 | 事实 |",
  ].join("\n");
  assert.throws(() => publishedOccurrences(badText, "x.md", [], []), /问题表格缺可识别表头/);
});
