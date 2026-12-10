// C03 §7 事实/素材版本审改测试：人工意见真正改事实（100→80 关键案）、素材和问题包同版、
// 授权绑定具体提议（无授权 waiting_human/旧 hash 拒收/跨动作拒收）、字段白名单与数字凭证纪律。
// 硬验收：仅版本变而事实未变必失败；material 两文件不同版必失败。
// 夹具自建自清于 tests/_artifacts/synthetic/c03/change/。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { acquire } from "../src/control.mjs";
import { createControlContext } from "../src/control-context.mjs";
import { openTrustedHumanChannel, recordTrustedDecision, hashAuthorizationTarget } from "../src/human-authorization.mjs";
import { initIssueEvents } from "../src/issue-events.mjs";
import { readIssueView } from "../src/issue-view.mjs";
import * as ip from "../src/issue-package.mjs";
import { writePack } from "../src/material-pack.mjs";
import { proposeIssueChange, applyIssueChange, resolveMaterialPackVersion, proposalHashOf, CHANGE_ACTION, IssueChangeError } from "../src/issue-change.mjs";
import { packVersionsDir } from "../src/material-pack-version.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "c03", "change");
const sha = (s) => createHash("sha256").update(s).digest("hex");
let n = 0;

/** 完整夹具：v3 run + 合成问题（金额 100）+ 线索键 CLUE-A 素材包 + 控制上下文 + 测试人工通道 */
function freshCase() {
  const d = join(BASE, `case-${++n}`);
  const runDir = join(d, "run");
  const projectRoot = join(d, "proj");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(runDir, ".synthetic-run"), JSON.stringify({ kind: "synthetic", note: "C03 change 夹具" }));
  acquire(runDir, "test-main", { caller: "test-main", flowVersion: "flow-v2" });
  initIssueEvents({ runDir });
  const ctx = createControlContext({ runDir, projectRoot, trustedCaller: "test-main" });
  const fragment = {
    subject: "押金台账与凭证不符", facts: "本期台账 100.00 元，本期凭证 80.00 元，差额 20.00 元",
    amount: 100.0, periodStart: "2024-01-01", periodEnd: "2024-12-31",
    evidence: [{ file: "evidence/台账.csv" }], sourceClues: ["CLUE-A"], checkId: "CHA-1",
  };
  const r = ip.registerIssue(runDir, "ISS-1", fragment);
  if (!r.ok) throw new Error(r.reason);
  // 素材包挂在线索键（非 ISS 号——sourceClues[0] 寻址口径）
  mkdirSync(join(projectRoot, "evidence"), { recursive: true });
  writeFileSync(join(projectRoot, "evidence", "台账.csv"), "项目,金额\n押金,100.00\n", "utf-8");
  writePack(projectRoot, "CLUE-A", {
    programId: "P01", revision: 1,
    facts: "本期台账 100.00 元，本期凭证 80.00 元，差额 20.00 元",
    evidence: [{ file: "evidence/台账.csv" }],
    details: [{ table: "台账", rows: 1 }],
    trail: [{ read: "台账.csv", conclusion: "登记 100.00" }],
  }, [{ table: "台账", 项目: "押金", 金额: 100.0, 来源: "evidence/台账.csv" }]);
  return { d, runDir, projectRoot, ctx, issue: r.issue, pkg: r.package };
}

/** 测试通道批准指定提议 */
function approve(runDir, issueId, proposalHash) {
  const ch = openTrustedHumanChannel({ mode: "test", actor: "测试员乙" });
  const r = recordTrustedDecision({
    runDir, action: CHANGE_ACTION, target: `issue://${issueId}`,
    proposalHash, decision: "approved", humanContext: ch.context({ evidence: "G4 审改批准" }),
  });
  return { decisionId: r.decisionId };
}

const CHANGE_80 = () => ({
  changes: [
    { field: "amount", oldValue: 100.0, newValue: 80.0, reason: "人工意见：以凭证为准更正台账登记", evidenceRefs: ["evidence/台账.csv"], calculationProofId: "CALC-1" },
    { field: "facts", oldValue: "本期台账 100.00 元，本期凭证 80.00 元，差额 20.00 元", newValue: "本期台账 80.00 元（按凭证更正），本期凭证 80.00 元，差额 0.00 元", reason: "事实描述同步更正", evidenceRefs: ["evidence/台账.csv"] },
  ],
  materialPatch: {
    manifestUpdates: { facts: "本期台账 80.00 元（按凭证更正），本期凭证 80.00 元，差额 0.00 元" },
    detailCorrections: [{ table: "台账", field: "金额", oldValue: 100.0, newValue: 80.0, reason: "以凭证为准", evidenceRefs: ["evidence/台账.csv"], calculationProofId: "CALC-1" }],
  },
});

test("关键案：100→80 有凭有据——主事实/计算/素材/底稿链同版，旧 100 留历史，旧批准失效", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  // 先走出一条旧批准（齐套→可送审→待人工→批准），供「旧批准失效」验证
  ip.attachListRow(runDir, "PKG-ISS-1", { rowId: "r1", issueRevision: 1 });
  ip.attachWorkingPaper(runDir, "PKG-ISS-1", { wpId: "w1", issueRevision: 1 });
  ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "verifier", ok: true });
  ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "qa", ok: true });
  ip.promoteToReviewable(runDir, "PKG-ISS-1");
  ip.advanceTo(runDir, "PKG-ISS-1", "待人工");
  const oldD = syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: "合成包批准 D-OLD", approver: "测试员" }).d; // R1
  ip.recordHumanApproval(runDir, "PKG-ISS-1", { d: oldD, approver: "测试员" });
  const before = { ...ip.readPackages(runDir).issues.get("ISS-1"), packVersionId: null };
  assert.equal(before.issueRevision, 1);

  const view0 = readIssueView({ runDir });
  const proposal = proposeIssueChange({ issue: view0.issues.get("ISS-1"), feedbackText: "金额以凭证为准改 80", ...CHANGE_80() });
  const auth = approve(runDir, "ISS-1", proposal.proposalHash);
  const after = applyIssueChange({ runDir, projectRoot, operationId: "op-c1", proposal, authorizationRef: auth, controlContext: ctx });

  // 方案 §7.3 断言形状
  assert.equal(after.issueRevision, before.issueRevision + 1);
  assert.equal(after.duplicate, false);
  assert.notEqual(after.packVersionId, before.packVersionId);
  assert.equal(after.packVersionId, "MP-2", "首改先生成基线 MP-1 再落新新版 MP-2");
  assert.deepEqual(after.affected, ["PKG-ISS-1"]);

  // 主事实与计算口径全为 80
  const view = readIssueView({ runDir });
  const issue = view.issues.get("ISS-1");
  assert.equal(issue.fragment.amount, 80.0);
  assert.match(issue.fragment.facts, /80\.00/);
  assert.notEqual(issue.factsFp, before.factsFp, "事实指纹必须随内容变（仅版本变事实不变必失败的反面）");
  const pkg = view.packages.get("PKG-ISS-1");
  assert.equal(pkg.packageRevision, 2);
  assert.equal(pkg.state, "编制中", "回编制：清单底稿同版再生后才可再送审");
  // 旧批准失效留痕（不物理删除）
  assert.equal(pkg.approvals.length, 0);
  assert.equal(pkg.invalidApprovals.at(-1).d, oldD);
  assert.equal(ip.currentApproval(runDir, "PKG-ISS-1"), null, "旧批准不放行新包");
  // 旧版清单行/底稿挂接被拒（同版纪律）
  const stale = ip.attachListRow(runDir, "PKG-ISS-1", { rowId: "r2", issueRevision: 1 });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /版本错配/);

  // 素材同版：MP-2 全为 80；MP-1 保留旧 100
  const v2 = resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 2, packVersionId: "MP-2" });
  const man2 = JSON.parse(readFileSync(v2.manifestPath, "utf-8"));
  assert.match(man2.facts, /80\.00/);
  const det2 = readFileSync(v2.detailPath, "utf-8");
  assert.match(det2, /80/);
  assert.equal(/100\.0/.test(det2), false, "明细不得残留旧值");
  const v1 = resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 1, packVersionId: "MP-1" });
  assert.match(readFileSync(v1.detailPath, "utf-8"), /100/, "旧版本原样保留（历史可审读）");
  // 更正留痕：原值/原因/证据
  const corr = readFileSync(join(packVersionsDir(projectRoot, "CLUE-A"), "MP-2", "corrections.jsonl"), "utf-8");
  assert.match(corr, /"oldValue":100/);
  assert.match(corr, /CALC-1/);

  // 崩溃重放：同 operationId 同内容 → duplicate，不重复加版本
  const replayed = applyIssueChange({ runDir, projectRoot, operationId: "op-c1", proposal, authorizationRef: auth, controlContext: ctx });
  assert.equal(replayed.duplicate, true);
  assert.equal(replayed.issueRevision, after.issueRevision);
  assert.equal(readIssueView({ runDir }).issues.get("ISS-1").issueRevision, 2, "重放不重复加版本");
});

test("无授权→waiting_human+AUTHORIZATION_REQUIRED+proposalHash；同 proposalHash 批准后续接；旧 hash 授权拒收", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  const view0 = readIssueView({ runDir });
  const proposal = proposeIssueChange({ issue: view0.issues.get("ISS-1"), feedbackText: "改 80", ...CHANGE_80() });
  // 无授权
  const w = applyIssueChange({ runDir, projectRoot, operationId: "op-c2", proposal, authorizationRef: { decisionId: "DEC-不存在" }, controlContext: ctx });
  assert.equal(w.state, "waiting_human");
  assert.equal(w.code, "AUTHORIZATION_REQUIRED");
  assert.equal(w.proposalHash, proposal.proposalHash);
  assert.equal(readIssueView({ runDir }).issues.get("ISS-1").issueRevision, 1, "未授权不产生任何变更");
  // 旧 hash 授权（批了别的提议内容）
  const staleAuth = approve(runDir, "ISS-1", sha("别的提议"));
  const w2 = applyIssueChange({ runDir, projectRoot, operationId: "op-c2b", proposal, authorizationRef: staleAuth, controlContext: ctx });
  assert.equal(w2.state, "waiting_human", "旧 hash/异 hash 授权拒收");
  // 跨动作授权（批准的是 control.resume 而非 issue.change）
  const ch = openTrustedHumanChannel({ mode: "test", actor: "测试员乙" });
  const cross = recordTrustedDecision({ runDir, action: "control.resume", target: `issue://ISS-1`, proposalHash: proposal.proposalHash, decision: "approved", humanContext: ch.context({}) });
  const w3 = applyIssueChange({ runDir, projectRoot, operationId: "op-c2c", proposal, authorizationRef: { decisionId: cross.decisionId }, controlContext: ctx });
  assert.equal(w3.state, "waiting_human", "跨动作决定拒收");
  // 同 proposalHash 正确授权 → 原操作续接成功
  const auth = approve(runDir, "ISS-1", proposal.proposalHash);
  const ok = applyIssueChange({ runDir, projectRoot, operationId: "op-c2", proposal, authorizationRef: auth, controlContext: ctx });
  assert.equal(ok.issueRevision, 2);
  assert.equal(ok.duplicate, false);
});

test("伪造控制上下文/非 v3 run 拒绝", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  const view0 = readIssueView({ runDir });
  const proposal = proposeIssueChange({ issue: view0.issues.get("ISS-1"), feedbackText: "改 80", ...CHANGE_80() });
  const auth = approve(runDir, "ISS-1", proposal.proposalHash);
  assert.throws(() => applyIssueChange({ runDir, projectRoot, operationId: "op-f1", proposal, authorizationRef: auth, controlContext: { holder: "test-main" } }), (e) => e.code === "CONTROL_CONTEXT_FORGED");
  // 非 v3 run：另建旧模式 run
  const d2 = join(BASE, `case-legacy`);
  rmSync(d2, { recursive: true, force: true });
  mkdirSync(join(d2, "run"), { recursive: true }); mkdirSync(join(d2, "proj"), { recursive: true });
  writeFileSync(join(d2, "run", ".synthetic-run"), "{}");
  acquire(join(d2, "run"), "test-main", { caller: "test-main", flowVersion: "flow-v2" });
  const lctx = createControlContext({ runDir: join(d2, "run"), projectRoot: join(d2, "proj"), trustedCaller: "test-main" });
  assert.throws(() => applyIssueChange({ runDir: join(d2, "run"), projectRoot: join(d2, "proj"), operationId: "op-f2", proposal, authorizationRef: auth, controlContext: lctx }), (e) => e.code === "NOT_V3_RUN");
});

test("守卫：expectedRevision 过期 / 旧值不匹配 / 禁改字段 / 未知字段 / 无凭证改数字 / 空变更 / 仅换版", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  const view0 = readIssueView({ runDir });
  const issue = view0.issues.get("ISS-1");
  const mk = (over) => proposeIssueChange({ issue, feedbackText: "t", ...over });
  // expectedRevision 过期
  const p1 = proposeIssueChange({ issue, ...CHANGE_80() });
  p1.expectedRevision = 99;
  let auth = approve(runDir, "ISS-1", proposalHashOf(p1));
  assert.throws(() => applyIssueChange({ runDir, projectRoot, operationId: "op-g1", proposal: p1, authorizationRef: auth, controlContext: ctx }), (e) => e.code === "CHANGE_REVISION_STALE");
  // 旧值不匹配
  assert.throws(() => mk({ changes: [{ field: "amount", oldValue: 999, newValue: 80, reason: "r", evidenceRefs: ["e"], calculationProofId: "c" }] }), (e) => e.code === "OLD_VALUE_MISMATCH");
  // 禁改字段
  for (const f of ["id", "issueId", "projectId", "approvals", "issueRevision", "sourceClues"]) {
    assert.throws(() => mk({ changes: [{ field: f, oldValue: undefined, newValue: 1, reason: "r" }] }), (e) => e.code === "FIELD_FORBIDDEN", f);
  }
  // 未知字段（片段中不存在）
  assert.throws(() => mk({ changes: [{ field: "不存在字段", oldValue: undefined, newValue: 1, reason: "r" }] }), (e) => e.code === "FIELD_UNKNOWN");
  // 数字变化无凭证
  assert.throws(() => mk({ changes: [{ field: "amount", oldValue: 100.0, newValue: 80.0, reason: "就是改" }] }), (e) => e.code === "CALC_PROOF_REQUIRED");
  // 估计口径+来源可替代计算凭证
  const est = mk({ changes: [{ field: "amount", oldValue: 100.0, newValue: 80.0, reason: "重估", estimateBasis: "按凭证重估", evidenceRefs: ["evidence/台账.csv"] }] });
  assert.equal(est.changes[0].field, "amount");
  // 空变更
  assert.throws(() => mk({ changes: [] }), (e) => e.code === "CHANGE_EMPTY");
  // 仅换版（新旧值相同=事实未变）
  assert.throws(() => mk({ changes: [{ field: "subject", oldValue: "押金台账与凭证不符", newValue: "押金台账与凭证不符", reason: "r" }] }), (e) => e.code === "NO_FACT_CHANGE");
});

test("素材同步纪律：pack 存在时改 facts 不给 manifestUpdates → MATERIAL_SYNC_REQUIRED；两文件同版落盘", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  const view0 = readIssueView({ runDir });
  const p = proposeIssueChange({
    issue: view0.issues.get("ISS-1"), feedbackText: "t",
    changes: CHANGE_80().changes, // 含 facts+amount
    materialPatch: { manifestUpdates: { facts: "本期台账 80.00 元（按凭证更正）" } }, // 故意缺 detailCorrections（amount 映射缺）
  });
  const auth = approve(runDir, "ISS-1", p.proposalHash);
  assert.throws(() => applyIssueChange({ runDir, projectRoot, operationId: "op-h1", proposal: p, authorizationRef: auth, controlContext: ctx }), (e) => e.code === "MATERIAL_SYNC_REQUIRED");
  // 两文件同版：成功路径里 manifest 与 detail 同属 MP-2（硬验收「两文件不同版必失败」由 sourceHashes 绑定守）
  const ok = applyIssueChange({ runDir, projectRoot, operationId: "op-h2", proposal: proposeIssueChange({ issue: view0.issues.get("ISS-1"), ...CHANGE_80() }), authorizationRef: approve(runDir, "ISS-1", proposalHashOf(proposeIssueChange({ issue: view0.issues.get("ISS-1"), ...CHANGE_80() }))), controlContext: ctx });
  const v = resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: ok.issueRevision, packVersionId: ok.packVersionId });
  assert.equal(v.sourceHashes.length, 2);
  assert.equal(sha(readFileSync(v.manifestPath, "utf-8")), v.sourceHashes[0]);
  assert.equal(sha(readFileSync(v.detailPath, "utf-8")), v.sourceHashes[1]);
});

test("resolveMaterialPackVersion：错配报 MATERIAL_VERSION_MISMATCH；篡改文件同码拒绝", () => {
  const { runDir, projectRoot, ctx } = freshCase();
  const view0 = readIssueView({ runDir });
  const proposal = proposeIssueChange({ issue: view0.issues.get("ISS-1"), ...CHANGE_80() });
  applyIssueChange({ runDir, projectRoot, operationId: "op-m1", proposal, authorizationRef: approve(runDir, "ISS-1", proposal.proposalHash), controlContext: ctx });
  // 版本组合错配
  assert.throws(() => resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 1, packVersionId: "MP-2" }), (e) => e.code === "MATERIAL_VERSION_MISMATCH");
  assert.throws(() => resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 2, packVersionId: "MP-1" }), (e) => e.code === "MATERIAL_VERSION_MISMATCH");
  // 篡改 MP-2 内容
  const v2 = resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 2, packVersionId: "MP-2" });
  writeFileSync(v2.manifestPath, JSON.stringify({ ...JSON.parse(readFileSync(v2.manifestPath, "utf-8")), facts: "被篡改 999" }, null, 1));
  assert.throws(() => resolveMaterialPackVersion({ runDir, projectRoot, issueId: "ISS-1", issueRevision: 2, packVersionId: "MP-2" }), (e) => e.code === "MATERIAL_VERSION_MISMATCH");
});

test("proposeIssueChange 产物可入授权绑定：proposalHash 稳定（同人复核的就是这版）", () => {
  const { runDir } = freshCase();
  const issue = readIssueView({ runDir }).issues.get("ISS-1");
  const a = proposeIssueChange({ issue, feedbackText: "改 80", ...CHANGE_80() });
  const b = proposeIssueChange({ issue, feedbackText: "改 80", ...CHANGE_80() });
  assert.equal(a.proposalHash, b.proposalHash, "同内容同指纹（授权绑定具体提议版本）");
  assert.equal(a.expectedRevision, 1);
  assert.equal(a.issueId, "ISS-1");
  const c = proposeIssueChange({ issue, feedbackText: "改 80", changes: CHANGE_80().changes, materialPatch: { manifestUpdates: { facts: "异" }, detailCorrections: CHANGE_80().materialPatch.detailCorrections } });
  assert.notEqual(c.proposalHash, a.proposalHash, "内容变则指纹变");
});
