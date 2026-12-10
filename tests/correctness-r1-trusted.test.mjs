// R1 反例测试：可信人工批准不能通过「缺字段/错绑/撤销/错门/错版本/非可信批量授权」绕过。
// 全部经最终消费入口核验：checkpointCleared / reviewDeliverable / findG6Confirmation /
// approvedPackages / recordHumanApproval / closeDefect / findBlanketAuthorization / pi-ctl authorize。
// 夹具：mkdtemp 自建自清；零模型；合成授权只走 tests/synthetic-human.mjs 显式合成入口。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syntheticConfirm, syntheticAuthorize, syntheticRevoke, declareSyntheticRun } from "./synthetic-human.mjs";
import { humanConfirm, decide, listDecisions, verifyDecisionTrustedRef, findBlanketAuthorization, confirmTrustedBinding } from "../src/gates.mjs";
import { checkpointCleared, reviewDeliverable } from "../src/review.mjs";
import { approvedPackages, findG6Confirmation } from "../scripts/flow2-s5.mjs";
import * as ip from "../src/issue-package.mjs";
import { registerFromReceipt, closeDefect } from "../src/defect-registry.mjs";
import { acquire } from "../src/control.mjs";
import { runCtl } from "../scripts/pi-ctl.mjs";
import { HUMAN_CHANNEL_ENV, SYNTHETIC_RUN_MARKER } from "../src/human-authorization.mjs";
import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs";

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "r1-trusted-"));
  const runDir = join(dir, "run"), projectRoot = join(dir, "project");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { dir, runDir, projectRoot };
};
const strictCase = (runDir, projectRoot) => {
  assert.equal(acquire(runDir, "t-main", { caller: "t-main", flowVersion: "flow-v2", projectRoot }).ok, true);
};
const fakeRun = (runDir, projectRoot) => ({ cwd: projectRoot, runDir, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) } });

test("R1 反例：缺 trustedRef 的 human 决定——记录侧拒＋消费侧不认（forge via decide 也不清账）", async () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  // 记录侧：humanConfirm 缺凭据即抛
  assert.throws(() => humanConfirm(runDir, { stage: "S1", g: "G2", matter: "t 通过确认", approver: "x" }), /TRUSTED_REF_REQUIRED|缺可信授权引用/);
  // 消费侧：绕过 humanConfirm 直接 decide 伪造 human 通过账（无 trustedRef）→ 不计入清账
  decide(runDir, { d: "H-FORGED1", stage: "S1", gate: "G2", text: "G2 人工确认通过｜matter=t 通过确认", channel: "human", flowVersion: "flow-v2", type: "confirm", approver: "x", matter: "t 通过确认" });
  assert.equal(checkpointCleared(runDir, projectRoot, "S1", { strict: true, g: "G2" }), false, "缺凭据伪造账不清账");
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  writeFileSync(join(projectRoot, "deliverables", "资料清单.xlsx"), "字节", "utf-8");
  const inputs = () => ({ facts: {} });
  const snap = await captureArtifactSnapshot({ projectRoot, files: [join("deliverables", "资料清单.xlsx")], sourceRevision: "G2", inputBindings: inputs() });
  const r = await reviewDeliverable(fakeRun(runDir, projectRoot), { stage: "S1", g: "G2", label: "t", deliverables: [join("deliverables", "资料清单.xlsx")], artifactSnapshot: () => snap, currentInputBindings: inputs, revise: async () => {} });
  assert.equal(r.approved, false, "reviewDeliverable 消费入口不认缺凭据账");
  assert.equal(r.awaitingClearance, true);
  rmSync(dir, { recursive: true, force: true });
});

test("R1 反例：错绑引用（跨门/跨事项）——记录侧拒＋伪造消费不认", () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  const g2 = syntheticConfirm(runDir, { stage: "S1", g: "G2", matter: "t 通过确认", approver: "op" });
  // 拿 G2 的可信引用去落 G1 确认 → 动作不符，记录侧拒
  assert.throws(() => humanConfirm(runDir, { stage: "S2", g: "G1", matter: "t 通过确认", approver: "op", trustedRef: g2.trustedRef }), /ACTION_MISMATCH|核验不过/);
  // 伪造 decide：G1 账挂 G2 的 trustedRef → 消费侧核验不过
  decide(runDir, { d: "H-FORGED2", stage: "S2", gate: "G1", text: "G1 人工确认通过｜matter=t 通过确认", channel: "human", flowVersion: "flow-v2", type: "confirm", approver: "op", matter: "t 通过确认", trustedRef: g2.trustedRef });
  assert.equal(verifyDecisionTrustedRef(runDir, listDecisions(runDir).find((d) => d.d === "H-FORGED2")), false);
  assert.equal(checkpointCleared(runDir, projectRoot, "S2", { strict: true, g: "G1" }), false, "错门引用不清账");
  // 错事项：同门不同 matter 的引用也不认
  const other = syntheticConfirm(runDir, { stage: "S1", g: "G2", matter: "别的事项", approver: "op" });
  decide(runDir, { d: "H-FORGED3", stage: "S1", gate: "G2", text: "G2 人工确认通过｜matter=t 通过确认", channel: "human", flowVersion: "flow-v2", type: "confirm", approver: "op", matter: "t 通过确认", trustedRef: other.trustedRef });
  assert.equal(verifyDecisionTrustedRef(runDir, listDecisions(runDir).find((d) => d.d === "H-FORGED3")), false, "错事项引用核验不过");
  rmSync(dir, { recursive: true, force: true });
});

test("R1 反例：撤销即时生效——G4 清账撤销后失效；G6/G5 撤销后 findG6Confirmation 拒绝", async () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  const g4 = syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: "t 通过确认", approver: "op" });
  assert.equal(checkpointCleared(runDir, projectRoot, "S4", { strict: true, g: "G4" }), true);
  assert.equal(syntheticRevoke(runDir, g4.trustedRef).ok, true);
  assert.equal(checkpointCleared(runDir, projectRoot, "S4", { strict: true, g: "G4" }), false, "撤销后清账失效");
  // G5/G6 链
  const g5 = syntheticConfirm(runDir, { stage: "S5", g: "G5", matter: "报告批准｜批次 RPT-1", approver: "op" });
  const g6 = syntheticConfirm(runDir, { stage: "S5", g: "G6", matter: "报告沟通完成确认", approver: "op", bindings: { reportRevision: "RPT-1", g5Decision: g5.d } });
  // 时序：G6 须晚于 G5——同毫秒落账时补 1ms（真实账由真实钟保证）
  const file = join(runDir, "盲测_decisions.jsonl");
  const lines = readFileSync(file, "utf-8").split("\n").filter(Boolean);
  const last = JSON.parse(lines[lines.length - 1]);
  last.at = new Date(Date.parse(listDecisions(runDir).find((d) => d.d === g5.d).at) + 1000).toISOString();
  lines[lines.length - 1] = JSON.stringify(last);
  writeFileSync(file, lines.join("\n") + "\n", "utf-8");
  assert.equal(findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5.d }).g6?.d, g6.d, "正确绑定先命中");
  assert.equal(syntheticRevoke(runDir, g6.trustedRef).ok, true);
  assert.equal(findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5.d }).g6, null, "撤销 G6 后拒绝");
  // 撤销 G5 → G5 记录不再是有效批准 → 任何 G6 不命中
  const g6b = syntheticConfirm(runDir, { stage: "S5", g: "G6", matter: "报告沟通完成确认", approver: "op", bindings: { reportRevision: "RPT-1", g5Decision: g5.d } });
  assert.equal(syntheticRevoke(runDir, g5.trustedRef).ok, true);
  const miss = findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5.d });
  assert.equal(miss.g6, null, "撤销 G5 后 G6 拒绝");
  assert.equal(miss.g5Missing, true);
  rmSync(dir, { recursive: true, force: true });
});

test("R1 反例：G6 精确绑定——前缀碰撞/错版本/缺 bindings 的旧式 G6 一律拒绝", () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  const g5 = syntheticConfirm(runDir, { stage: "S5", g: "G5", matter: "报告批准｜批次 RPT-10", approver: "op" });
  const later = new Date(Date.parse(g5.at) + 1000).toISOString();
  const seedG6 = (bindings, matter = "报告沟通完成确认") => {
    const rec = syntheticConfirm(runDir, { stage: "S5", g: "G6", matter, approver: "op", ...(bindings ? { bindings } : {}) });
    const file = join(runDir, "盲测_decisions.jsonl");
    const lines = readFileSyncLines(file);
    const last = JSON.parse(lines[lines.length - 1]);
    last.at = later;
    lines[lines.length - 1] = JSON.stringify(last);
    writeFileSync(file, lines.join("\n") + "\n", "utf-8");
    return rec;
  };
  // 前缀碰撞：当前版本 RPT-1，确认绑的是 RPT-10（旧 includes() 会误命中）
  seedG6({ reportRevision: "RPT-10", g5Decision: g5.d });
  assert.equal(findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5.d }).g6, null, "前缀碰撞拒（精确匹配）");
  // 缺 bindings 的旧式 G6（matter 文字含版本也不认）
  seedG6(null, `报告沟通完成确认｜报告版本 RPT-1｜基于 G5 决定 ${g5.d}`);
  assert.equal(findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5.d }).g6, null, "文字包含不代替结构化精确绑定");
  // 正确绑定命中
  const good = seedG6({ reportRevision: "RPT-1", g5Decision: g5.d });
  assert.equal(findG6Confirmation(runDir, { reportRevision: "RPT-1", g5Decision: g5.d }).g6?.d, good.d);
  rmSync(dir, { recursive: true, force: true });
});
function readFileSyncLines(file) {
  return readFileSync(file, "utf-8").split("\n").filter(Boolean);
}

test("R1 反例：未经可信通道的 blanket 授权——消费不认；pi-ctl authorize 无终端声明拒", async () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  // 伪造 blanket（无 trustedRef）
  decide(runDir, { d: "H-BLANKET-FORGED", stage: "authorization", gate: "G4", text: "blanket 授权｜scope=G4｜expires=长期｜测试", channel: "human", flowVersion: "flow-v2", type: "blanket", scope: ["G4"], approver: "x" });
  assert.equal(findBlanketAuthorization(runDir, "G4"), undefined, "缺凭据 blanket 不算授权");
  assert.equal(checkpointCleared(runDir, projectRoot, "S4", { strict: true, g: "G4" }), false);
  // pi-ctl authorize 无终端声明 → 拒（与 confirm-human 同等可信通道）
  delete process.env[HUMAN_CHANNEL_ENV];
  await assert.rejects(
    () => runCtl(["authorize", "--run-dir", runDir, "--caller", "t-main", "--scope", "G4", "--project-root", projectRoot]),
    /无可信人工通道/,
  );
  // 合成可信 blanket → 消费命中
  syntheticAuthorize(runDir, { scope: ["G4"], approver: "op" });
  assert.equal(checkpointCleared(runDir, projectRoot, "S4", { strict: true, g: "G4" }), true, "可信 blanket 清账");
  rmSync(dir, { recursive: true, force: true });
});

test("R1 反例：testOnly 决定不得进生产 run（消费侧复核合成标记）", () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  const rec = syntheticConfirm(runDir, { stage: "S1", g: "G2", matter: "t 通过确认", approver: "op" });
  assert.equal(checkpointCleared(runDir, projectRoot, "S1", { strict: true, g: "G2" }), true);
  // 模拟生产 run（无合成标记）：同一账本消费侧复核拒绝
  rmSync(join(runDir, SYNTHETIC_RUN_MARKER));
  assert.equal(existsSync(join(runDir, SYNTHETIC_RUN_MARKER)), false);
  assert.equal(verifyDecisionTrustedRef(runDir, listDecisions(runDir).find((d) => d.d === rec.d)), false, "testOnly 决定进生产 run 拒");
  assert.equal(checkpointCleared(runDir, projectRoot, "S1", { strict: true, g: "G2" }), false);
  rmSync(dir, { recursive: true, force: true });
});

test("R1 反例：包批准消费入口——伪造决定绑定的包不进 approvedPackages；recordHumanApproval 记录侧拒", () => {
  const { dir, runDir, projectRoot } = mk();
  // 先在 flow-v1（无租约）落一个伪造批准（旧语义允许），再升 flow-v2 消费——必须被拒
  const r1 = ip.registerIssue(runDir, "ISS-1", { issueId: "ISS-1", facts: "事实1", evidence: [], programId: "P01", checkId: "ISS-1-C1", conclusion: "confirmed" }, { stage: "S4" });
  ip.advanceTo(runDir, r1.package.packageId, "可送审");
  assert.equal(ip.recordHumanApproval(runDir, r1.package.packageId, { d: "H-FORGED-PKG", approver: "op" }).ok, true, "flow-v1 旧语义落账（历史保留）");
  const r2 = ip.registerIssue(runDir, "ISS-2", { issueId: "ISS-2", facts: "事实2", evidence: [], programId: "P01", checkId: "ISS-2-C1", conclusion: "confirmed" }, { stage: "S4" });
  ip.advanceTo(runDir, r2.package.packageId, "可送审");
  strictCase(runDir, projectRoot); // 升 flow-v2
  // 记录侧：伪造决定拒绝绑定
  assert.equal(ip.recordHumanApproval(runDir, r2.package.packageId, { d: "H-FORGED-2", approver: "op" }).ok, false, "flow-v2 缺凭据批准绑定拒");
  // 消费侧：旧伪造批准保留历史但不放行
  assert.deepEqual(approvedPackages(runDir).map((p) => p.pkg.issueId), [], "伪造批准包不进有效来源");
  // 正规合成批准 → 命中
  const ok = syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: "问题包人工批准", approver: "op" });
  assert.equal(ip.recordHumanApproval(runDir, r2.package.packageId, { d: ok.d, approver: "op" }).ok, true);
  assert.deepEqual(approvedPackages(runDir).map((p) => p.pkg.issueId), ["ISS-2"], "可信批准包进有效来源");
  rmSync(dir, { recursive: true, force: true });
});

test("R1 反例：缺陷人工销项——缺凭据/撤销的裁定决定不能关闭缺陷", () => {
  const { dir, runDir, projectRoot } = mk();
  strictCase(runDir, projectRoot);
  const a = registerFromReceipt(runDir, { checkId: "H-R1", level: "P1", text: "待人工裁定" }, { objectId: "rpt:test", objectVersion: "v1", source: "qa", stage: "S5" }).defect;
  // 伪造 human 裁定（无 trustedRef）
  decide(runDir, { d: "H-CLOSE-FORGED", stage: "S5", text: `S5 人工确认通过｜matter=${a.objectId}｜defect=${a.defectId}｜materials=v1｜关闭缺陷 ${a.defectId}：逐项裁决`, channel: "human", flowVersion: "flow-v2", type: "confirm", approver: "op", matter: `${a.objectId}｜defect=${a.defectId}`, materialVersion: "v1" });
  assert.equal(closeDefect(runDir, a.defectId, { decisionId: "H-CLOSE-FORGED", objectVersion: "v1" }).ok, false, "缺凭据裁定不销项");
  // 正规合成裁定 → 可关闭
  const good = syntheticConfirm(runDir, { stage: "S5", matter: `${a.objectId}｜defect=${a.defectId}`, materialVersion: "v1", text: `关闭缺陷 ${a.defectId}：逐项裁决`, approver: "op" });
  assert.equal(closeDefect(runDir, a.defectId, { decisionId: good.d, objectVersion: "v1" }).ok, true);
  rmSync(dir, { recursive: true, force: true });
});