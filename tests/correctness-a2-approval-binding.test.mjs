// 正确性整改 A2 反例测试（2026-12-07）：有效来源与人工批准绑定。
// 覆盖：①approvedPackages 按有效核查账排除「旧 G4 批准后降级/换号」的作废保留号（旧包/批准原样保留不迁移）；
// ②G2/G4 快照绑定（仅改字节/仅改上游输入→旧确认不命中；同材料重启→合法批准复用）；
// ③G6 绑定当前报告版本＋确切 G5 决定（不只比较时间；缺 G5 记录拒绝；错版本 G6 拒绝）；
// ④人工确认接可信授权机制（伪造 human 对象拒；无终端通道声明拒；错绑 trustedRef 不计入清账）。
// 夹具：mkdtemp 自建自清；零模型。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approvedPackages, findG6Confirmation } from "../scripts/flow2-s5.mjs";
import { appendCheck } from "../scripts/flow2-s3.mjs";
import * as ip from "../src/issue-package.mjs";
import { humanConfirm, listDecisions, verifyDecisionTrustedRef } from "../src/gates.mjs";
import { recordTrustedDecision, openTrustedHumanChannel, requireTrustedDecision, revokeTrustedDecision, HUMAN_CHANNEL_ENV } from "../src/human-authorization.mjs";
import { reviewDeliverable, checkpointCleared } from "../src/review.mjs";
import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs";
import { acquire } from "../src/control.mjs";
import { runCtl } from "../scripts/pi-ctl.mjs";
import { createHash } from "node:crypto";

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "a2-bind-"));
  const runDir = join(dir, "run"), projectRoot = join(dir, "project");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { dir, runDir, projectRoot };
};
const fakeRun = (runDir, projectRoot) => ({ cwd: projectRoot, runDir, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) } });

// ── ① 有效来源：旧 G4 批准后降级（supersede confirmed→insufficient）→ 排除出有效来源，旧包原样保留 ──
test("A2 反例：旧 G4 批准后降级的问题不再构成报告有效来源（旧包/批准原样保留，不迁移不删除）", () => {
  const { dir, runDir } = mk();
  // 两个已批准包：ISS-1 保有效；ISS-2 批准后被改判降级（insufficient）
  for (const id of ["ISS-1", "ISS-2"]) {
    const r = ip.registerIssue(runDir, id, { issueId: id, facts: `事实${id}`, evidence: [], programId: "P01", checkId: `${id}-C1`, conclusion: "confirmed" }, { stage: "S4" });
    assert.equal(r.ok, true);
    assert.equal(ip.advanceTo(runDir, r.package.packageId, "可送审").ok, true);
    assert.equal(ip.recordHumanApproval(runDir, r.package.packageId, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${`H-G4-${id}`}`, approver: "测试员" }).d, approver: "测试员" }).ok, true);
  }
  // 核查有效账：ISS-1 confirmed 有效；ISS-2 supersede 降级 insufficient
  appendCheck(runDir, { programId: "P01", checkId: "ISS-1-C1", issueId: "ISS-1", conclusion: "confirmed", facts: "事实ISS-1", jobId: "j1", at: "2026-01-01T00:00:00Z" }, "check");
  appendCheck(runDir, { programId: "P01", checkId: "ISS-2-C1", issueId: "ISS-2", conclusion: "confirmed", facts: "事实ISS-2", jobId: "j1", at: "2026-01-01T00:00:00Z" }, "check");
  appendCheck(runDir, { programId: "P01", checkId: "ISS-2-C1", issueId: "ISS-2", conclusion: "insufficient", gap: "缺社保明细", jobId: "j2", at: "2026-01-02T00:00:00Z", supersedes: { conclusion: "confirmed", jobId: "j1" } }, "supersede");

  const got = approvedPackages(runDir).map((p) => p.pkg.issueId);
  assert.deepEqual(got, ["ISS-1"], "降级问题排除出有效来源");
  // 旧包与批准原样保留（不迁移不删除）
  const pkg2 = ip.getPackage(runDir, "PKG-ISS-2") ?? ip.listPackages(runDir).find((p) => p.issueId === "ISS-2");
  assert.equal(pkg2.state, "人工已审改", "旧包状态不动");
  assert.equal(pkg2.approvals.length, 1, "旧批准保留");
  rmSync(dir, { recursive: true, force: true });
});

test("A2：无核查记录的跨轮策展件不擅自判废（保留在有效来源）", () => {
  const { dir, runDir } = mk();
  const r = ip.registerIssue(runDir, "ISS-9", { issueId: "ISS-9", facts: "跨轮策展件", evidence: [], programId: "P09", checkId: "P09-C1", conclusion: "confirmed" }, { stage: "S4" });
  ip.advanceTo(runDir, r.package.packageId, "可送审");
  ip.recordHumanApproval(runDir, r.package.packageId, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-X"}`, approver: "测试员" }).d, approver: "测试员" });
  // 有效账无任何记录
  const got = approvedPackages(runDir).map((p) => p.pkg.issueId);
  assert.deepEqual(got, ["ISS-9"], "账外策展件不判废");
  rmSync(dir, { recursive: true, force: true });
});

// ── ② G2/G4 快照绑定（经 reviewDeliverable 真实回路，flow-v2 strict）──
const strictCase = (runDir, projectRoot) => {
  const r = acquire(runDir, "t-main", { caller: "t-main", flowVersion: "flow-v2", projectRoot });
  assert.equal(r.ok, true);
};

test("A2 反例：仅改出厂件字节（G2 材料变化）→ 旧确认不命中，停线待重新确认；同材料重启复用合法批准", async () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  writeFileSync(join(projectRoot, "deliverables", "资料清单.xlsx"), "字节甲", "utf-8");
  const inputs = () => ({ facts: { 被审计单位: "甲" } });
  let snap = await captureArtifactSnapshot({ projectRoot, files: [join("deliverables", "资料清单.xlsx")], sourceRevision: "G2", inputBindings: inputs() });
  const run = fakeRun(runDir, projectRoot);
  const opts = () => ({ stage: "S1", g: "G2", label: "t", deliverables: [join("deliverables", "资料清单.xlsx")], artifactSnapshot: () => snap, currentInputBindings: inputs, revise: async () => {} });
  const r1 = await reviewDeliverable(run, opts());
  assert.equal(r1.awaitingClearance, true);
  const tag = r1.matterTag; // 含 snap:<hash>
  assert.ok(tag && tag.includes("snap:"), "停线指引携带批次快照标签");
  // 同材料重启：人工确认（matter 含批次标签）→ 复用合法批准，通过
  syntheticConfirm(runDir, { stage: "S1", g: "G2", matter: `t 通过确认｜批次 ${tag}`, approver: "测试员" }); // R1：合成可信通道
  const r2 = await reviewDeliverable(run, opts());
  assert.equal(r2.approved, true, "同材料重启复用合法批准");
  assert.equal(r2.clearedBy, "human");
  // 材料变化：仅改一个字节 → 批次标签换 → 旧确认不命中 → 停线
  writeFileSync(join(projectRoot, "deliverables", "资料清单.xlsx"), "字节乙", "utf-8");
  snap = await captureArtifactSnapshot({ projectRoot, files: [join("deliverables", "资料清单.xlsx")], sourceRevision: "G2", inputBindings: inputs() });
  const r3 = await reviewDeliverable(run, opts());
  assert.equal(r3.approved, false, "仅改字节旧批准不得沿用");
  assert.equal(r3.awaitingClearance, true);
  assert.notEqual(r3.matterTag, tag);
  rmSync(dir, { recursive: true, force: true });
});

test("A2 反例：仅改上游输入（G4 发现结构指纹变化）→ 快照与现值失配，不放行", async () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  writeFileSync(join(projectRoot, "deliverables", "问题清单.xlsx"), "内容", "utf-8");
  let inputs = { packages: { "PKG-ISS-1": "v1/p1" }, findingsFp: "fp-甲" };
  const snap = await captureArtifactSnapshot({ projectRoot, files: [join("deliverables", "问题清单.xlsx")], sourceRevision: "G4", inputBindings: inputs });
  const run = fakeRun(runDir, projectRoot);
  const tag = `G4批｜snap:${snap.snapshotHash}`;
  syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `t 通过确认｜批次 ${tag}`, approver: "测试员" }); // R1
  const ok = await reviewDeliverable(run, { stage: "S4", g: "G4", label: "t", deliverables: [join("deliverables", "问题清单.xlsx")], artifactSnapshot: () => snap, currentInputBindings: () => inputs, revise: async () => {} });
  assert.equal(ok.approved, true);
  // 上游输入换（发现结构重并归）：文件字节未动也不放行（inputSetHash 失配）
  inputs = { packages: { "PKG-ISS-1": "v1/p1" }, findingsFp: "fp-乙" };
  const r = await reviewDeliverable(run, { stage: "S4", g: "G4", label: "t", deliverables: [join("deliverables", "问题清单.xlsx")], artifactSnapshot: () => snap, currentInputBindings: () => inputs, revise: async () => {} });
  assert.equal(r.approved, false);
  assert.equal(r.staleArtifacts, true);
  assert.match(r.reason, /上游输入集合已变/);
  rmSync(dir, { recursive: true, force: true });
});

// ── ③ G6 绑定 ──
const seedG5 = (runDir, projectRoot) => {
  strictCase(runDir, projectRoot);
  const g5 = syntheticConfirm(runDir, { stage: "S5", g: "G5", matter: "审计发现+PPT 通过确认｜批次 RPT-1", approver: "测试员", text: "G5 人工确认通过｜审计发现" }); // R1
  return g5.d;
};
const seedG6 = (runDir, matter, at = null) => {
  const rec = syntheticConfirm(runDir, { stage: "S5", g: "G6", matter, approver: "测试员", bindings: g6BindingsFromMatter(matter) }); // R1：G6 结构化精确绑定
  if (at) { // 测试需要控制时序：改写该条的 at（仅测试夹具内，真实账不经此口）
    const file = join(runDir, "盲测_decisions.jsonl");
    const lines = readFileSync(file, "utf-8").split("\n").filter(Boolean);
    const last = JSON.parse(lines[lines.length - 1]);
    last.at = at;
    lines[lines.length - 1] = JSON.stringify(last);
    writeFileSync(file, lines.join("\n") + "\n", "utf-8");
    rec.at = at;
  }
  return rec;
};

test("A2 反例：G6 错版本/缺 G5 引用/缺 G5 记录一律拒绝；正确绑定通过", () => {
  const { dir, runDir, projectRoot } = mk();
  const g5d = seedG5(runDir, projectRoot);
  const g5At = listDecisions(runDir).find((d) => d.d === g5d).at;
  const later = new Date(Date.parse(g5At) + 1000).toISOString();
  // 错版本 G6（绑定旧报告版本）
  seedG6(runDir, `报告沟通完成确认｜报告版本 旧版本RPT-0｜基于 G5 决定 ${g5d}`, later);
  assert.equal(findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5d }).g6, null, "错版本 G6 拒");
  // 缺 G5 引用的 G6
  seedG6(runDir, `报告沟通完成确认｜报告版本 RPT-1`, later);
  assert.equal(findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5d }).g6, null, "不引用确切 G5 决定拒");
  // 缺 G5 记录：g5Decision 给了但账里查无
  seedG6(runDir, `报告沟通完成确认｜报告版本 RPT-1｜基于 G5 决定 H-不存在`, later);
  const miss = findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: "H-不存在" });
  assert.equal(miss.g6, null, "缺 G5 记录必须拒绝");
  assert.equal(miss.g5Missing, true);
  // 时序倒置：G6 早于 G5
  seedG6(runDir, `报告沟通完成确认｜报告版本 RPT-1｜基于 G5 决定 ${g5d}`, new Date(Date.parse(g5At) - 1000).toISOString());
  assert.equal(findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5d }).g6, null, "G6 早于 G5 拒（时序仍是必要条件）");
  // 正确绑定
  const good = seedG6(runDir, `报告沟通完成确认｜报告版本 RPT-1｜基于 G5 决定 ${g5d}`, later);
  assert.equal(findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5d }).g6?.d, good.d, "当前报告＋确切 G5 决定绑定通过");
  rmSync(dir, { recursive: true, force: true });
});

// ── ④ 人工确认接可信授权机制 ──
test("A2 反例：伪造 human 对象/序列化克隆 → HUMAN_CONTEXT_UNTRUSTED（记录侧拒）", () => {
  const { dir, runDir } = mk();
  writeFileSync(join(runDir, ".synthetic-run"), "test");
  const forged = { channel: "human", actor: "fake", testOnly: true, at: new Date().toISOString() };
  assert.throws(
    () => recordTrustedDecision({ runDir, action: "gate-confirm:G4", target: "S4|G4|m", proposalHash: sha("m"), decision: "approved", humanContext: forged }),
    /非可信通道签发/,
  );
  // 序列化往返克隆同样拒（进程私有标记不可克隆）
  const real = openTrustedHumanChannel({ mode: "test", actor: "真测试员" }).context({ evidence: "e" });
  const clone = JSON.parse(JSON.stringify(real));
  assert.throws(
    () => recordTrustedDecision({ runDir, action: "gate-confirm:G4", target: "S4|G4|m", proposalHash: sha("m"), decision: "approved", humanContext: clone }),
    /非可信通道签发/,
  );
  rmSync(dir, { recursive: true, force: true });
});

test("A2：pi-ctl confirm-human 无终端通道声明即拒（不退回默认批准）；声明后可信落账+清账核验闭环", async () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  delete process.env[HUMAN_CHANNEL_ENV];
  await assert.rejects(
    () => runCtl(["confirm-human", "--run-dir", runDir, "--caller", "t-main", "--stage", "S1", "--g", "G2", "--matter", "t 通过确认｜批次 X", "--project-root", projectRoot]),
    /无可信人工通道/,
  );
  // 操作员终端声明后：可信决定落账＋决定账带 trustedRef＋核验通过
  process.env[HUMAN_CHANNEL_ENV] = "local-cli";
  try {
    const out = await runCtl(["confirm-human", "--run-dir", runDir, "--caller", "t-main", "--stage", "S1", "--g", "G2", "--matter", "t 通过确认｜批次 X", "--project-root", projectRoot]);
    const parsed = JSON.parse(out);
    assert.ok(parsed.confirmed && parsed.trustedRef, "返回确认号+可信引用");
    const d = listDecisions(runDir).find((x) => x.d === parsed.confirmed);
    assert.equal(d.trustedRef, parsed.trustedRef);
    assert.equal(verifyDecisionTrustedRef(runDir, d), true);
    assert.equal(checkpointCleared(runDir, projectRoot, "S1", { strict: true, g: "G2" }), true, "清账链路闭环");
    // 错绑场景回放：手工落一条 trustedRef 指向不存在授权的决定 → 不计入清账
    assert.throws(() => humanConfirm(runDir, { stage: "S2", g: "G1", matter: "t 通过确认", approver: "x", trustedRef: "DEC-不存在" }), /核验不过|AUTHORIZATION_NOT_FOUND/, "R1：错绑 trustedRef 记录侧即拒");
    assert.equal(checkpointCleared(runDir, projectRoot, "S2", { strict: true, g: "G1" }), false, "错绑 trustedRef 不计入清账");
  } finally { delete process.env[HUMAN_CHANNEL_ENV]; }
  rmSync(dir, { recursive: true, force: true });
});

test("A2：可信决定的撤销即时生效（revoke 后核验不过）", () => {
  const { dir, runDir } = mk();
  writeFileSync(join(runDir, ".synthetic-run"), "test");
  const ch = openTrustedHumanChannel({ mode: "test", actor: "测试员" });
  const rec = recordTrustedDecision({ runDir, action: "gate-confirm:G4", target: "S4|G4|m", proposalHash: sha("m"), decision: "approved", humanContext: ch.context({ evidence: "e" }) });
  assert.equal(requireTrustedDecision({ runDir, authorizationRef: { decisionId: rec.decisionId }, action: "gate-confirm:G4", proposalHash: sha("m") }).ok, true);
  const rv = revokeTrustedDecision({ runDir, decisionId: rec.decisionId, humanContext: ch.context({ evidence: "撤回" }), reason: "测试撤销" });
  assert.equal(rv.ok, true);
  assert.equal(requireTrustedDecision({ runDir, authorizationRef: { decisionId: rec.decisionId }, action: "gate-confirm:G4", proposalHash: sha("m") }).code, "AUTHORIZATION_REVOKED");
  rmSync(dir, { recursive: true, force: true });
});
