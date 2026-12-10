// C03 §7.2/§3.1 崩溃与恢复测试：素材准备中断、commit 后投影中断、重复恢复、两问题只改其一、
// 改期间使旧批准失效而旧绑定仍可历史审读。夹具自建自清于 tests/_artifacts/synthetic/c03/recovery/。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { acquire } from "../src/control.mjs";
import { createControlContext } from "../src/control-context.mjs";
import { openTrustedHumanChannel, recordTrustedDecision } from "../src/human-authorization.mjs";
import { initIssueEvents } from "../src/issue-events.mjs";
import { readIssueView, rebuildProjections } from "../src/issue-view.mjs";
import * as ip from "../src/issue-package.mjs";
import { writePack } from "../src/material-pack.mjs";
import { proposeIssueChange, applyIssueChange, resolveMaterialPackVersion, CHANGE_ACTION } from "../src/issue-change.mjs";
import { freezeBaseline, packVersionsDir, preparePackVersion } from "../src/material-pack-version.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "c03", "recovery");
let n = 0;

function freshCase({ issueId = "ISS-1", clue = "CLUE-A", amount = 100.0 } = {}) {
  const d = join(BASE, `case-${++n}`);
  const runDir = join(d, "run");
  const projectRoot = join(d, "proj");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(runDir, ".synthetic-run"), JSON.stringify({ kind: "synthetic", note: "C03 recovery 夹具" }));
  acquire(runDir, "test-main", { caller: "test-main", flowVersion: "flow-v2" });
  initIssueEvents({ runDir });
  const ctx = createControlContext({ runDir, projectRoot, trustedCaller: "test-main" });
  mkdirSync(join(projectRoot, "evidence"), { recursive: true });
  writeFileSync(join(projectRoot, "evidence", "台账.csv"), "项目,金额\n押金,100.00\n", "utf-8");
  const fragment = {
    subject: `事项${issueId}`, facts: `本期台账 ${amount.toFixed(2)} 元`, amount,
    periodStart: "2024-01-01", periodEnd: "2024-12-31",
    evidence: [{ file: "evidence/台账.csv" }], sourceClues: [clue], checkId: "CHA-1",
  };
  const r = ip.registerIssue(runDir, issueId, fragment);
  if (!r.ok) throw new Error(r.reason);
  writePack(projectRoot, clue, {
    programId: "P01", revision: 1, facts: `本期台账 ${amount.toFixed(2)} 元`,
    evidence: [{ file: "evidence/台账.csv" }], details: [{ table: "台账", rows: 1 }],
    trail: [{ read: "台账.csv", conclusion: `登记 ${amount.toFixed(2)}` }],
  }, [{ table: "台账", 项目: "押金", 金额: amount, 来源: "evidence/台账.csv" }]);
  return { d, runDir, projectRoot, ctx };
}

function approve(runDir, issueId, proposalHash) {
  const ch = openTrustedHumanChannel({ mode: "test", actor: "测试员丙" });
  return { decisionId: recordTrustedDecision({ runDir, action: CHANGE_ACTION, target: `issue://${issueId}`, proposalHash, decision: "approved", humanContext: ch.context({}) }).decisionId };
}

const PATCH_80 = (oldFacts) => ({
  changes: [
    { field: "amount", oldValue: 100.0, newValue: 80.0, reason: "凭证更正", evidenceRefs: ["evidence/台账.csv"], calculationProofId: "CALC-1" },
    { field: "facts", oldValue: oldFacts, newValue: "本期台账 80.00 元", reason: "同步", evidenceRefs: ["evidence/台账.csv"] },
  ],
  materialPatch: {
    manifestUpdates: { facts: "本期台账 80.00 元" },
    detailCorrections: [{ table: "台账", field: "金额", oldValue: 100.0, newValue: 80.0, reason: "凭证更正", evidenceRefs: ["evidence/台账.csv"], calculationProofId: "CALC-1" }],
  },
});

test("素材准备中断（prepare 后无 commit）：视图不含新绑定，预备目录不生效；恢复后续接同一版本号", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  const issue = readIssueView({ runDir }).issues.get("ISS-1");
  const proposal = proposeIssueChange({ issue, ...PATCH_80(issue.fragment.facts) });
  // 模拟崩溃点①：只做了基线固化+新版 prepare，未提交事件
  freezeBaseline(projectRoot, "CLUE-A");
  // 手工 prepare 的内容必须与 applyIssueChange 的确定性派生逐字节一致（含 writePack 注入的 issueId/沿用的 updatedAt）
  const liveMan = JSON.parse(readFileSync(join(projectRoot, "materials", "CLUE-A", "manifest.json"), "utf-8"));
  const pre = preparePackVersion({
    projectRoot, materialKey: "CLUE-A", packVersionId: "MP-2",
    manifest: { ...liveMan, facts: "本期台账 80.00 元", revision: (liveMan.revision ?? 1) + 1 },
    detailRows: [{ table: "台账", 项目: "押金", 金额: 80.0, 来源: "evidence/台账.csv" }],
    corrections: [{ rowIndex: 0, table: "台账", field: "金额", oldValue: 100, newValue: 80, reason: "凭证更正", evidenceRefs: ["evidence/台账.csv"], calculationProofId: "CALC-1" }],
  });
  assert.equal(existsSync(pre.manifestPath), true, "预备文件已落盘");
  const viewMid = readIssueView({ runDir });
  assert.equal(viewMid.issues.get("ISS-1").issueRevision, 1, "未 commit：视图不见新版本");
  assert.equal((viewMid.materialBindings.get("ISS-1") ?? []).length, 0, "未 commit 的 prepare 不进绑定（prepare 文件不生效）");
  assert.throws(() => resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 2, packVersionId: "MP-2" }), (e) => e.code === "MATERIAL_VERSION_MISMATCH");
  // 恢复：正式 apply——prepare 幂等复用同版本目录，事件提交生效，不重复加版本
  const r = applyIssueChange({ runDir, projectRoot, operationId: "op-r1", proposal, authorizationRef: approve(runDir, "ISS-1", proposal.proposalHash), controlContext: ctx });
  assert.equal(r.issueRevision, 2);
  assert.equal(r.packVersionId, "MP-2", "续接同一版本号（不产生 MP-3 鬼版本）");
  assert.equal(existsSync(join(packVersionsDir(projectRoot, "CLUE-A"), "MP-3")), false);
  // 再重放：duplicate
  const again = applyIssueChange({ runDir, projectRoot, operationId: "op-r1", proposal, authorizationRef: approve(runDir, "ISS-1", proposal.proposalHash), controlContext: ctx });
  assert.equal(again.duplicate, true);
  assert.equal(readIssueView({ runDir }).issues.get("ISS-1").issueRevision, 2, "重复恢复无重复修订");
});

test("commit 后投影中断：读者仍见完整新版（事件权威）；投影文件损坏可重建不留痕", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  const issue = readIssueView({ runDir }).issues.get("ISS-1");
  const proposal = proposeIssueChange({ issue, ...PATCH_80(issue.fragment.facts) });
  const r = applyIssueChange({ runDir, projectRoot, operationId: "op-r2", proposal, authorizationRef: approve(runDir, "ISS-1", proposal.proposalHash), controlContext: ctx });
  assert.equal(r.projectionStale, false);
  // 模拟崩溃点②：commit 落盘后投影未更新/被撕坏
  writeFileSync(join(runDir, "issue-packages.jsonl"), "这个是坏掉的投影{{{", "utf-8");
  const view = readIssueView({ runDir }); // 读者走事件，不受投影撕坏影响
  assert.equal(view.issues.get("ISS-1").fragment.amount, 80.0, "commit 已落：读者只见完整新版");
  assert.equal(ip.currentApproval(runDir, "PKG-ISS-1"), null);
  // 投影显式重建后含 appliedSeq=当前头
  const rp = rebuildProjections(runDir);
  const raw = readFileSync(join(runDir, "issue-packages.jsonl"), "utf-8");
  assert.match(raw, /"op":"projection-meta"/);
  assert.match(raw, /80\.00/, "重建投影含新事实");
  assert.equal(rp.appliedSeq, view.commitSeq);
});

test("两问题只改其一：另一问题事实指纹与素材字节不动（不受影响成果 hash 保持不变）", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  // 第二个问题（独立线索键素材）
  const frag2 = { subject: "事项ISS-2", facts: "第二项金额 55.00 元", amount: 55.0, periodStart: "2024-01-01", periodEnd: "2024-12-31", evidence: [{ file: "evidence/台账.csv" }], sourceClues: ["CLUE-B"], checkId: "CHA-2" };
  ip.registerIssue(runDir, "ISS-2", frag2);
  writePack(projectRoot, "CLUE-B", {
    programId: "P01", revision: 1, facts: "第二项金额 55.00 元",
    evidence: [{ file: "evidence/台账.csv" }], details: [{ table: "台账", rows: 1 }], trail: [{ read: "台账.csv", conclusion: "55" }],
  }, [{ table: "台账", 项目: "押金B", 金额: 55.0, 来源: "evidence/台账.csv" }]);
  const fpBefore = readIssueView({ runDir }).issues.get("ISS-2").factsFp;
  const manBBefore = readFileSync(join(projectRoot, "materials", "CLUE-B", "manifest.json"));
  const detBBefore = readFileSync(join(projectRoot, "materials", "CLUE-B", "detail.jsonl"));
  // 只改 ISS-1
  const issue1 = readIssueView({ runDir }).issues.get("ISS-1");
  const proposal = proposeIssueChange({ issue: issue1, ...PATCH_80(issue1.fragment.facts) });
  applyIssueChange({ runDir, projectRoot, operationId: "op-r3", proposal, authorizationRef: approve(runDir, "ISS-1", proposal.proposalHash), controlContext: ctx });
  const view = readIssueView({ runDir });
  assert.equal(view.issues.get("ISS-1").fragment.amount, 80.0);
  assert.equal(view.issues.get("ISS-2").factsFp, fpBefore, "ISS-2 事实指纹不动");
  assert.deepEqual(readFileSync(join(projectRoot, "materials", "CLUE-B", "manifest.json")), manBBefore, "ISS-2 素材 manifest 字节不动");
  assert.deepEqual(readFileSync(join(projectRoot, "materials", "CLUE-B", "detail.jsonl")), detBBefore, "ISS-2 素材 detail 字节不动");
  assert.equal(existsSync(join(packVersionsDir(projectRoot, "CLUE-B"))), false, "不受影响素材不产生版本目录");
});

test("改期间：旧批准失效（currentApproval=null、状态回编制）；旧绑定仍可历史审读；错配组合拒绝", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  // 走出一条旧批准
  ip.attachListRow(runDir, "PKG-ISS-1", { rowId: "r1", issueRevision: 1 });
  ip.attachWorkingPaper(runDir, "PKG-ISS-1", { wpId: "w1", issueRevision: 1 });
  ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "verifier", ok: true });
  ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "qa", ok: true });
  ip.promoteToReviewable(runDir, "PKG-ISS-1");
  ip.advanceTo(runDir, "PKG-ISS-1", "待人工");
  const periodD = syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: "合成包批准 D-PERIOD", approver: "测试员" }).d; // R1
  ip.recordHumanApproval(runDir, "PKG-ISS-1", { d: periodD, approver: "测试员" });
  // 改期间（periodEnd 是镜像字段，须 manifestUpdates 同步）
  const issue = readIssueView({ runDir }).issues.get("ISS-1");
  const proposal = proposeIssueChange({
    issue, feedbackText: "审计期间延到 2025 年",
    changes: [{ field: "periodEnd", oldValue: "2024-12-31", newValue: "2025-06-30", reason: "人工裁定扩期", evidenceRefs: ["evidence/台账.csv"] }],
    materialPatch: { manifestUpdates: { periodEnd: "2025-06-30" } },
  });
  const r = applyIssueChange({ runDir, projectRoot, operationId: "op-r4", proposal, authorizationRef: approve(runDir, "ISS-1", proposal.proposalHash), controlContext: ctx });
  assert.equal(r.issueRevision, 2);
  const view = readIssueView({ runDir });
  assert.equal(view.issues.get("ISS-1").fragment.periodEnd, "2025-06-30");
  assert.equal(ip.currentApproval(runDir, "PKG-ISS-1"), null, "期间变更使旧批准（旧政策/结果绑定）失效");
  assert.equal(view.packages.get("PKG-ISS-1").state, "编制中", "回编制重验后才可再送审");
  // 旧任务恢复按原 binding 读旧素材（历史可审读）
  const old = resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 1, packVersionId: "MP-1" });
  assert.match(readFileSync(old.manifestPath, "utf-8"), /100\.00/, "旧版素材保留旧值");
  // 但旧版结果不可晋级批准：批准绑定须对当前 packageRevision（v1 批准已进 invalidApprovals）
  const pkg = view.packages.get("PKG-ISS-1");
  assert.equal(pkg.packageRevision, 2);
  assert.equal(pkg.approvals.length, 0);
  assert.equal(pkg.invalidApprovals.at(-1).d, periodD);
});
