// 合并综合·受控 amend 接合（方案 §6.3）：src/check-amend.mjs 单一服务入口
// - 旧 run：保留 pi-ctl amend 原语义（supersede 留痕/快照同步/机读闸 fail-closed/同结论幂等）+ 写前核控制上下文；
// - V3 run：expectedCheckRevision + 可信授权（requireTrustedDecision）+ 冻结素材绑定（resolveMaterialPackVersion），
//   提交事件生效、旧批准同时失效；升档从冻结素材版本回填（不读活动 manifest）；
// - 授权缺失/未知 → waiting_human 停止（不自动标 human、不回退 legacy）。
// 夹具自建自清于 tests/_artifacts/synthetic/merge/check-amend/。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { acquire } from "../src/control.mjs";
import { createControlContext } from "../src/control-context.mjs";
import { appendCheck, readChecks } from "../scripts/flow2-s3.mjs";
import { amendCheck, checkRevisionOf } from "../src/check-amend.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "merge", "check-amend");
let n = 0;

/** 旧模式夹具：租约 + 一条 confirmed 账 + 含该号快照（对齐 pi-ctl-amend 夹具） */
function freshLegacy() {
  const d = join(BASE, `legacy-${++n}`);
  const projectRoot = join(d, "proj");
  const runDir = join(d, "run");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(join(projectRoot, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  acquire(runDir, "test-main", { caller: "test-main", flowVersion: "flow-v2", projectRoot });
  const ctx = createControlContext({ runDir, projectRoot, trustedCaller: "test-main" });
  appendCheck(runDir, {
    programId: "P01", checkId: "P01-C1", subject: "保证金核对", conclusion: "confirmed",
    process: "p", logic: "l", basis: "b", facts: "白描事实", evidence: [{ file: "e.xlsx" }],
    trail: [{ read: "e.xlsx", conclusion: "登记一致" }], detailTables: [{ table: "台账", rows: 1 }],
    at: "2026-11-20T00:00:00.000Z", jobId: "j1",
  });
  mkdirSync(join(runDir, "flow2-s3-snaps"), { recursive: true });
  writeFileSync(join(runDir, "flow2-s3-snaps", "exec-P01-U1.json"),
    `lane 叙述\n${JSON.stringify({ checks: [{ checkId: "P01-C1", conclusion: "confirmed", logic: "l" }], done: true })}`, "utf-8");
  return { d, runDir, projectRoot, ctx };
}

test("旧 run：amend 保留原语义——supersede 留痕+快照同步+同结论幂等", async () => {
  const { runDir, projectRoot, ctx } = freshLegacy();
  const r = await amendCheck({
    runDir, projectRoot, checkId: "P01-C1", programId: "P01", expectedCheckRevision: 1,
    proposal: { to: "suspect", reason: "证据链不齐，降为疑点留痕" },
    controlContext: ctx, operationId: "op-legacy-1", now: "2026-11-20T01:00:00.000Z",
  });
  assert.equal(r.duplicate, false);
  assert.equal(r.checkRevision, 2);
  const rec = readChecks(runDir).get("P01|P01-C1");
  assert.equal(rec.conclusion, "suspect");
  assert.match(rec.note, /amend 人工改判 confirmed→suspect/);
  assert.equal(rec.supersedes.conclusion, "confirmed"); // 历史 confirmed 不原地擦掉
  const snap = JSON.parse(readFileSync(join(runDir, "flow2-s3-snaps", "exec-P01-U1.json"), "utf-8").trim().split("\n").pop());
  assert.equal(snap.checks[0].conclusion, "suspect");
  assert.ok(existsSync(join(runDir, "flow2-s3-snaps", "exec-P01-U1.json.bak-amend")));
  const r2 = await amendCheck({
    runDir, projectRoot, checkId: "P01-C1", programId: "P01", expectedCheckRevision: 2,
    proposal: { to: "suspect", reason: "再点一次" },
    controlContext: ctx, operationId: "op-legacy-2", now: "2026-11-20T01:01:00.000Z",
  });
  assert.equal(r2.duplicate, true, "同结论重复改判=幂等");
});

// ── V3 模式夹具与帮助函数 ──
import { initIssueEvents, readIssueEvents } from "../src/issue-events.mjs";
import { readIssueView } from "../src/issue-view.mjs";
import * as ip from "../src/issue-package.mjs";
import { writePack } from "../src/material-pack.mjs";
import { openTrustedHumanChannel, recordTrustedDecision } from "../src/human-authorization.mjs";
import { applyIssueChange, proposeIssueChange } from "../src/issue-change.mjs";
import { amendProposalHashOf, amendTargetOf, AMEND_ACTION, assertLegacyWriteAllowed, CheckAmendError } from "../src/check-amend.mjs";

/** V3 夹具：合成 run（.synthetic-run）+ 租约/上下文 + 事件链 + 一条 suspect 账（挂 ISS-1，缺成套字段，升档需回填）
 *  + 已登记问题 ISS-1/包 PKG-ISS-1 + 线索键 CLUE-A 素材包（trail/detail 齐） */
function freshV3({ checkConclusion = "suspect", fullSet = false } = {}) {
  const d = join(BASE, `v3-${++n}`);
  const projectRoot = join(d, "proj");
  const runDir = join(d, "run");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(runDir, ".synthetic-run"), JSON.stringify({ kind: "synthetic", note: "merge check-amend 夹具" }));
  acquire(runDir, "test-main", { caller: "test-main", flowVersion: "flow-v2", projectRoot });
  initIssueEvents({ runDir });
  const ctx = createControlContext({ runDir, projectRoot, trustedCaller: "test-main" });
  appendCheck(runDir, {
    programId: "P01", checkId: "P01-C1", subject: "押金台账与凭证核对", conclusion: checkConclusion,
    process: "p", logic: "l", basis: "b", facts: "本期台账 100.00 元，本期凭证 80.00 元，差额 20.00 元",
    evidence: [{ file: "evidence/台账.csv" }], issueId: "ISS-1", packageId: "PKG-ISS-1",
    ...(fullSet ? { trail: [{ read: "台账.csv", conclusion: "登记 100.00" }], detailTables: [{ table: "台账", rows: 1 }] } : {}),
    at: "2026-11-20T00:00:00.000Z", jobId: "j1",
  });
  const fragment = {
    subject: "押金台账与凭证不符", facts: "本期台账 100.00 元，本期凭证 80.00 元，差额 20.00 元",
    amount: 100.0, periodStart: "2024-01-01", periodEnd: "2024-12-31",
    evidence: [{ file: "evidence/台账.csv" }], sourceClues: ["CLUE-A"], checkId: "P01-C1",
  };
  const r = ip.registerIssue(runDir, "ISS-1", fragment);
  if (!r.ok) throw new Error(r.reason);
  mkdirSync(join(projectRoot, "evidence"), { recursive: true });
  writeFileSync(join(projectRoot, "evidence", "台账.csv"), "项目,金额\n押金,100.00\n", "utf-8");
  writePack(projectRoot, "CLUE-A", {
    programId: "P01", revision: 1,
    facts: "本期台账 100.00 元，本期凭证 80.00 元，差额 20.00 元",
    evidence: [{ file: "evidence/台账.csv" }],
    details: [{ table: "台账", rows: 1 }],
    trail: [{ read: "台账.csv", conclusion: "登记 100.00" }],
  }, [{ table: "台账", 项目: "押金", 金额: 100.0, 来源: "evidence/台账.csv" }]);
  return { d, runDir, projectRoot, ctx };
}

/** 计算改判 proposalHash（与服务等价口径：caller 先算 hash→人批→再调 amendCheck） */
function amendHash(runDir, { checkId, programId = "P01", expectedCheckRevision, proposal }) {
  const prev = readChecks(runDir).get(`${programId}|${checkId}`);
  return amendProposalHashOf({ checkId, programId, expectedCheckRevision, from: prev.conclusion, proposal });
}
/** 测试人工通道批准一次 check.amend 提议 */
function approveAmend(runDir, checkId, proposalHash) {
  const ch = openTrustedHumanChannel({ mode: "test", actor: "测试员丙" });
  const r = recordTrustedDecision({
    runDir, action: AMEND_ACTION, target: amendTargetOf(checkId),
    proposalHash, decision: "approved", humanContext: ch.context({ evidence: "G4 改判批准" }),
  });
  return { decisionId: r.decisionId };
}
const AMEND = (fx, over) => ({
  runDir: fx.runDir, projectRoot: fx.projectRoot, checkId: "P01-C1", programId: "P01",
  controlContext: fx.ctx, now: "2026-11-20T02:00:00.000Z", ...over,
});

test("V3：expectedCheckRevision 校验 + 可信授权（无授权/错 hash 停止，不生效）+ 提交后重放幂等", async () => {
  const fx = freshV3();
  const proposal = { to: "refuted", reason: "两通道核对一致，差异系暂估已冲销", exclusion: "台账与凭证逐笔核对一致", searchScope: "P01 全量 42 笔" };
  // 版本不符 → 拒绝
  await assert.rejects(() => amendCheck(AMEND(fx, { expectedCheckRevision: 99, proposal, operationId: "op-v3-a1" })), /CHECK_REVISION_STALE/);
  // 无授权 → waiting_human，不生效（账/事件零变化）
  const h1 = amendHash(fx.runDir, { checkId: "P01-C1", expectedCheckRevision: 1, proposal });
  const w = await amendCheck(AMEND(fx, { expectedCheckRevision: 1, proposal, operationId: "op-v3-a2" }));
  assert.equal(w.state, "waiting_human");
  assert.equal(w.code, "AUTHORIZATION_REQUIRED");
  assert.equal(w.proposalHash, h1);
  assert.equal(readChecks(fx.runDir).get("P01|P01-C1").conclusion, "suspect", "未授权不得落账");
  assert.equal(readIssueEvents(fx.runDir).events.filter((e) => e.type === "invalidate").length, 0);
  // 错误 proposalHash 的授权 → 仍 waiting_human
  const badAuth = approveAmend(fx.runDir, "P01-C1", "0".repeat(64));
  const w2 = await amendCheck(AMEND(fx, { expectedCheckRevision: 1, proposal, authorizationRef: badAuth, operationId: "op-v3-a2" }));
  assert.equal(w2.state, "waiting_human");
  // 正确批准 → 生效
  const auth = approveAmend(fx.runDir, "P01-C1", h1);
  const r = await amendCheck(AMEND(fx, { expectedCheckRevision: 1, proposal, authorizationRef: auth, operationId: "op-v3-a2" }));
  assert.equal(r.duplicate, false);
  assert.equal(r.checkRevision, 2);
  const rec = readChecks(fx.runDir).get("P01|P01-C1");
  assert.equal(rec.conclusion, "refuted");
  assert.equal(rec.exclusion, proposal.exclusion);
  // 重放：同 operationId 同提议 → duplicate；同 operationId 异提议 → 冲突
  const r2 = await amendCheck(AMEND(fx, { expectedCheckRevision: 1, proposal, authorizationRef: auth, operationId: "op-v3-a2" }));
  assert.equal(r2.duplicate, true);
  await assert.rejects(() => amendCheck(AMEND(fx, {
    expectedCheckRevision: 1, proposal: { ...proposal, reason: "另一个理由" }, authorizationRef: auth, operationId: "op-v3-a2",
  })), /CHANGE_OPERATION_CONFLICT/);
});

test("V3：升档齐套——无冻结绑定拒绝；建绑定后从冻结素材版本回填（不读活动 manifest）；冻结版被篡改拒绝", async () => {
  // 4a：无任何 materialBinding → 升档拒绝（不读活动 manifest 凑数）
  const fx0 = freshV3();
  const p0 = { to: "confirmed", reason: "证据补齐，升为证实" };
  const h0 = amendHash(fx0.runDir, { checkId: "P01-C1", expectedCheckRevision: 1, proposal: p0 });
  const a0 = approveAmend(fx0.runDir, "P01-C1", h0);
  await assert.rejects(() => amendCheck(AMEND(fx0, { expectedCheckRevision: 1, proposal: p0, authorizationRef: a0, operationId: "op-v3-b0" })), /MATERIAL_VERSION_MISMATCH/);

  // 4b：先经 applyIssueChange 建冻结绑定（MP-1 基线+MP-2 新版），再破坏活动 manifest，升档仍按冻结版回填
  const fx = freshV3();
  const view0 = readIssueView({ runDir: fx.runDir });
  const cp = proposeIssueChange({
    issue: view0.issues.get("ISS-1"), feedbackText: "金额以凭证为准",
    changes: [{ field: "facts", oldValue: "本期台账 100.00 元，本期凭证 80.00 元，差额 20.00 元", newValue: "本期台账 80.00 元（按凭证更正），差额 0.00 元", reason: "以凭证为准", evidenceRefs: ["evidence/台账.csv"] }],
    materialPatch: { manifestUpdates: { facts: "本期台账 80.00 元（按凭证更正），差额 0.00 元" } },
  });
  const chAuth = (() => {
    const ch = openTrustedHumanChannel({ mode: "test", actor: "测试员丙" });
    const r = recordTrustedDecision({ runDir: fx.runDir, action: "issue.change", target: "issue://ISS-1", proposalHash: cp.proposalHash, decision: "approved", humanContext: ch.context({ evidence: "G4" }) });
    return { decisionId: r.decisionId };
  })();
  const cr = applyIssueChange({ runDir: fx.runDir, projectRoot: fx.projectRoot, operationId: "op-c-pre", proposal: cp, authorizationRef: chAuth, controlContext: fx.ctx, now: "2026-11-20T01:30:00.000Z" });
  assert.equal(cr.packVersionId, "MP-2");
  // 破坏活动 manifest（抽走 trail）——回填若读活动版必然失败
  const liveMan = join(fx.projectRoot, "materials", "CLUE-A", "manifest.json");
  const man = JSON.parse(readFileSync(liveMan, "utf-8"));
  writeFileSync(liveMan, JSON.stringify({ ...man, trail: [] }), "utf-8");
  // 主体闸/后果闸（2026-11-24 裁定）对人工升档同样生效：提议不带主体/负面影响/后果证据 → 仍被闸拒，不因人工授权放行
  const p1bare = { to: "confirmed", reason: "证据补齐，升为证实" };
  const aBare = approveAmend(fx.runDir, "P01-C1", amendHash(fx.runDir, { checkId: "P01-C1", expectedCheckRevision: 1, proposal: p1bare }));
  await assert.rejects(
    () => amendCheck(AMEND(fx, { expectedCheckRevision: 1, proposal: p1bare, authorizationRef: aBare, operationId: "op-v3-b1-bare" })),
    /AMEND_GATE[\s\S]*subjectEntity/,
  );
  assert.equal(checkRevisionOf(fx.runDir, "P01", "P01-C1"), 1, "被闸拒的升档不落账（修订号不变）");
  // 人工升档证实须随提议补齐主体/负面影响/后果证据（授权哈希绑定这些内容），入账后随档
  const p1 = { to: "confirmed", reason: "证据补齐，升为证实", subjectEntity: "被审计单位", negativeImpact: "少记保证金 300.00 元", consequenceEvidence: "银行流水与合同台账逐笔勾稽，3 份合同少记" };
  const h1b = amendHash(fx.runDir, { checkId: "P01-C1", expectedCheckRevision: 1, proposal: p1 });
  const a1 = approveAmend(fx.runDir, "P01-C1", h1b);
  // 授权绑定提议全文：批准后偷改后果证据/主体 → 授权不认（waiting_human），不生效
  const tampered = { ...p1, consequenceEvidence: "（批准后偷改）无实际后果" };
  const wTamper = await amendCheck(AMEND(fx, { expectedCheckRevision: 1, proposal: tampered, authorizationRef: a1, operationId: "op-v3-b1-tamper" }));
  assert.equal(wTamper.state, "waiting_human", "提议内容与批准时不一致 → 授权失效");
  const tamper3 = { ...p1, subjectEntity: "第三方" };
  const wTamper3 = await amendCheck(AMEND(fx, { expectedCheckRevision: 1, proposal: tamper3, authorizationRef: a1, operationId: "op-v3-b1-tamper3" }));
  assert.equal(wTamper3.state, "waiting_human", "主体标注改动同样使授权失效");
  const r = await amendCheck(AMEND(fx, { expectedCheckRevision: 1, proposal: p1, authorizationRef: a1, operationId: "op-v3-b1" }));
  assert.equal(r.duplicate, false);
  const rec = readChecks(fx.runDir).get("P01|P01-C1");
  assert.equal(rec.conclusion, "confirmed");
  assert.equal(rec.subjectEntity, "被审计单位", "提议带入的主体标注随档");
  assert.equal(rec.negativeImpact, "少记保证金 300.00 元");
  assert.equal(rec.consequenceEvidence, "银行流水与合同台账逐笔勾稽，3 份合同少记");
  assert.equal(rec.materialVersion, "MP-2", "持久化素材版本绑定");
  assert.ok((rec.trail ?? []).length === 1 && rec.trail[0].read === "台账.csv", "trail 来自冻结版 MP-2 而非被掏空的活动 manifest");
  assert.match(rec.note, /冻结素材版本 MP-2 回填/);

  // 4c：冻结版本文件被篡改 → 升档回填 fail-closed
  const fx2 = freshV3();
  const vw = readIssueView({ runDir: fx2.runDir });
  const cp2 = proposeIssueChange({
    issue: vw.issues.get("ISS-1"), feedbackText: "建绑定",
    changes: [{ field: "facts", oldValue: "本期台账 100.00 元，本期凭证 80.00 元，差额 20.00 元", newValue: "本期台账 80.00 元（按凭证更正），差额 0.00 元", reason: "以凭证为准", evidenceRefs: ["evidence/台账.csv"] }],
    materialPatch: { manifestUpdates: { facts: "本期台账 80.00 元（按凭证更正），差额 0.00 元" } },
  });
  const ch2 = openTrustedHumanChannel({ mode: "test", actor: "测试员丙" });
  const a2 = recordTrustedDecision({ runDir: fx2.runDir, action: "issue.change", target: "issue://ISS-1", proposalHash: cp2.proposalHash, decision: "approved", humanContext: ch2.context({ evidence: "G4" }) });
  applyIssueChange({ runDir: fx2.runDir, projectRoot: fx2.projectRoot, operationId: "op-c-pre2", proposal: cp2, authorizationRef: { decisionId: a2.decisionId }, controlContext: fx2.ctx, now: "2026-11-20T01:31:00.000Z" });
  const { packVersionDir } = await import("../src/issue-change.mjs");
  const frozenMan = join(packVersionDir(fx2.projectRoot, "CLUE-A", "MP-2"), "manifest.json");
  writeFileSync(frozenMan, readFileSync(frozenMan, "utf-8") + " ", "utf-8"); // 篡改：多一个空格
  const p2 = { to: "confirmed", reason: "升档" };
  const h2 = amendHash(fx2.runDir, { checkId: "P01-C1", expectedCheckRevision: 1, proposal: p2 });
  const au2 = approveAmend(fx2.runDir, "P01-C1", h2);
  await assert.rejects(() => amendCheck(AMEND(fx2, { expectedCheckRevision: 1, proposal: p2, authorizationRef: au2, operationId: "op-v3-b2" })), /MATERIAL_VERSION_MISMATCH/);
});

test("V3：降档使底稿/清单/批准同版失效，历史 confirmed 不原地擦掉", async () => {
  const fx = freshV3({ checkConclusion: "confirmed", fullSet: true });
  // 走完一条真批准（清单行+底稿挂接+双回执+送审+待人工+批准）
  ip.attachListRow(fx.runDir, "PKG-ISS-1", { rowId: "r1", issueRevision: 1 });
  ip.attachWorkingPaper(fx.runDir, "PKG-ISS-1", { wpId: "w1", issueRevision: 1 });
  ip.recordReceipt(fx.runDir, "PKG-ISS-1", { kind: "verifier", ok: true });
  ip.recordReceipt(fx.runDir, "PKG-ISS-1", { kind: "qa", ok: true });
  ip.promoteToReviewable(fx.runDir, "PKG-ISS-1");
  ip.advanceTo(fx.runDir, "PKG-ISS-1", "待人工");
  const oldD = syntheticConfirm(fx.runDir, { stage: "S4", g: "G4", matter: "合成包批准 D-OLD", approver: "测试员" }).d; // R1
  ip.recordHumanApproval(fx.runDir, "PKG-ISS-1", { d: oldD, approver: "测试员" });
  assert.ok(ip.currentApproval(fx.runDir, "PKG-ISS-1"), "批准已生效");

  const proposal = { to: "refuted", reason: "期后回函证实系时间性差异", exclusion: "期后银行回函逐笔一致", searchScope: "P01 全量 42 笔" };
  const h = amendHash(fx.runDir, { checkId: "P01-C1", expectedCheckRevision: 1, proposal });
  const auth = approveAmend(fx.runDir, "P01-C1", h);
  const r = await amendCheck(AMEND(fx, { expectedCheckRevision: 1, proposal, authorizationRef: auth, operationId: "op-v3-c1" }));
  assert.equal(r.affected.join(","), "PKG-ISS-1");
  assert.equal(r.packageRevision, 2);

  // 批准失效：当前批准清空、旧批准留痕、包回编制中（底稿清单须同版重挂）
  assert.equal(ip.currentApproval(fx.runDir, "PKG-ISS-1"), null, "旧批准不放行新包");
  const pkg = readIssueView({ runDir: fx.runDir }).packages.get("PKG-ISS-1");
  assert.equal(pkg.state, "编制中");
  assert.equal(pkg.approvals.length, 0);
  assert.equal(pkg.invalidApprovals.at(-1).d, oldD);
  // 历史 confirmed 不原地擦掉：append-only 账首行仍是 confirmed
  const lines = readFileSync(join(fx.runDir, "s3-checks.jsonl"), "utf-8").split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).rec.conclusion, "confirmed");
  assert.equal(JSON.parse(lines[1]).rec.conclusion, "refuted");
  // 旧版底稿挂接被拒（同版纪律：底稿清单随包换版失效）
  const stale = ip.attachWorkingPaper(fx.runDir, "PKG-ISS-1", { wpId: "w2", issueRevision: 1 });
  assert.equal(stale.ok, false);
});

test("旧脚本对 V3 账写入拒绝；控制上下文伪造两模式皆拒；授权未知不落账", async () => {
  const fxV = freshV3();
  assert.throws(() => assertLegacyWriteAllowed(fxV.runDir, { tool: "p6-apply-round2" }), (e) => e instanceof CheckAmendError && e.code === "V3_WRITE_REFUSED");
  const fxL = freshLegacy();
  assert.deepEqual(assertLegacyWriteAllowed(fxL.runDir, { tool: "reclassify-checks" }), { ok: true });
  // 伪造控制上下文（自拼对象非本模块签发）→ 拒
  const forged = { holder: "test-main", generation: 1, runDir: fxL.runDir, projectRoot: fxL.projectRoot, signal: new AbortController().signal };
  await assert.rejects(() => amendCheck({
    runDir: fxL.runDir, projectRoot: fxL.projectRoot, checkId: "P01-C1", programId: "P01",
    proposal: { to: "suspect", reason: "x" }, controlContext: forged, operationId: "op-forged",
  }), (e) => e.code === "CONTROL_CONTEXT_FORGED");
  // 旧 run 无授权概念：有合法上下文即按原语义执行（降档留痕）
  const rL = await amendCheck({
    runDir: fxL.runDir, projectRoot: fxL.projectRoot, checkId: "P01-C1", programId: "P01", expectedCheckRevision: 1,
    proposal: { to: "suspect", reason: "降档留痕" }, controlContext: fxL.ctx, operationId: "op-legacy-noauth", now: "2026-11-20T03:00:00.000Z",
  });
  assert.equal(rL.duplicate, false);
});
