// C03 §3.1 权威事件/投影/冻结读取协议测试。
// 必测三案：①commit 已落、兼容投影未更新时判门读者仍见同一新事实及旧批准失效；
// ②旧复核排队后新事实提交，旧任务恢复读旧素材而不能批准新包（绑定解析在 issue-change 套件）；
// ③截断尾事件不产生半个新版本。夹具自建自清于 tests/_artifacts/synthetic/c03/。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { acquire } from "../src/control.mjs";
import { initIssueEvents, submitIssueEvent, readIssueEvents, isV3Run, EVENTS_FILE, BASE_FILE, IssueEventError } from "../src/issue-events.mjs";
import { readIssueView, rebuildProjections, migrateRunToV3 } from "../src/issue-view.mjs";
import * as ip from "../src/issue-package.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "c03", "view");
let n = 0;
function freshRun() {
  const d = join(BASE, `case-${++n}`);
  const runDir = join(d, "run");
  const projectRoot = join(d, "proj");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(runDir, ".synthetic-run"), JSON.stringify({ kind: "synthetic", note: "C03 view 夹具" }));
  acquire(runDir, "test-main", { caller: "test-main", flowVersion: "flow-v2" });
  return { d, runDir, projectRoot };
}
const FRAG = () => ({ subject: "测试事项", facts: "本期台账金额 100.00 元", amount: 100.0, evidence: [{ fp: "ev1" }], checkId: "CHA-1" });

// ── 模式判定与初始化 ──
test("非 v3 run：isV3Run=false，readPackages 走旧账文件路径（向后兼容）", () => {
  const { runDir } = freshRun();
  assert.equal(isV3Run(runDir), false);
  // 旧路径直接写账文件（模拟未迁移存量）
  const r = ip.registerIssue(runDir, "ISS-1", FRAG());
  assert.equal(r.ok, true);
  assert.equal(existsSync(join(runDir, EVENTS_FILE)), false, "旧模式不得产生事件文件（两种写入规则不混跑）");
  assert.equal(ip.readPackages(runDir).issues.get("ISS-1").issueRevision, 1);
});

test("initIssueEvents 后进入 v3 模式；重复初始化拒绝", () => {
  const { runDir } = freshRun();
  initIssueEvents({ runDir });
  assert.equal(isV3Run(runDir), true);
  assert.throws(() => initIssueEvents({ runDir }), /ALREADY|INIT/);
});

// ── §3.1 必测①：commit 已落、投影未更新，判门读者仍见新事实与旧批准失效 ──
test("commit 落盘后投影文件缺失/落后：readPackages 仍从事件见新事实（投影只是兼容物）", () => {
  const { runDir } = freshRun();
  initIssueEvents({ runDir });
  const r = ip.registerIssue(runDir, "ISS-1", FRAG());
  assert.equal(r.ok, true);
  const proj = join(runDir, ip.PACKAGES_FILE);
  assert.equal(existsSync(proj), true, "commit 后投影已重建");
  // 模拟「commit 已落、投影未更新」：删掉投影文件
  rmSync(proj);
  const again = ip.readPackages(runDir);
  assert.equal(again.issues.get("ISS-1")?.fragment?.amount, 100.0, "投影缺失时读者仍从权威事件读到同一事实");
  assert.equal(again.packages.get("PKG-ISS-1").state, "待编制");
});

test("v3 模式批准入账→后续 change 类事件使旧批准失效；currentApproval 不再放行", () => {
  const { runDir } = freshRun();
  initIssueEvents({ runDir });
  ip.registerIssue(runDir, "ISS-1", FRAG());
  // 无文件齐套链：挂清单行/底稿（无 file 形态）+ 双回执 → 可送审 → 待人工 → 批准
  ip.attachListRow(runDir, "PKG-ISS-1", { rowId: "r1", issueRevision: 1 });
  ip.attachWorkingPaper(runDir, "PKG-ISS-1", { wpId: "w1", issueRevision: 1 });
  ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "verifier", ok: true });
  ip.recordReceipt(runDir, "PKG-ISS-1", { kind: "qa", ok: true });
  const comp = ip.assertPackageCompleteness(runDir, "PKG-ISS-1");
  assert.equal(comp.ok, true, comp.reason);
  assert.equal(ip.promoteToReviewable(runDir, "PKG-ISS-1").ok, true);
  assert.equal(ip.advanceTo(runDir, "PKG-ISS-1", "待人工").ok, true);
  const apD = syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: "合成包批准 D-1", approver: "测试员" }).d; // R1：真实合成决定号
  const ap = ip.recordHumanApproval(runDir, "PKG-ISS-1", { d: apD, approver: "测试员" });
  assert.equal(ap.ok, true);
  assert.equal(ip.currentApproval(runDir, "PKG-ISS-1")?.d, apD);
  // change 事件：事实 100→80（完整新状态 + 旧批准失效列表，由 C03 applyIssueChange 产生的同型载荷）
  const view = readIssueView({ runDir });
  const issue = view.issues.get("ISS-1");
  const pkg = view.packages.get("PKG-ISS-1");
  const newIssue = { ...issue, issueRevision: 2, fragment: { ...issue.fragment, amount: 80.0, facts: "本期台账金额 80.00 元", revisionNote: "人审更正" }, factsFp: "fp2" };
  submitIssueEvent({
    runDir, type: "change", operationId: "op-change-1",
    payload: {
      issueId: "ISS-1", packageId: "PKG-ISS-1", newIssue,
      newPackageRevision: pkg.packageRevision + 1,
      invalidatedApprovals: pkg.approvals,
      pkgFull: { ...pkg, issueRevision: 2, packageRevision: pkg.packageRevision + 1, state: "编制中", approvals: [], invalidApprovals: [...pkg.invalidApprovals, ...pkg.approvals.map((a) => ({ ...a, invalidatedAt: "t", invalidateReason: "人审改动" }))] },
    },
  });
  assert.equal(ip.currentApproval(runDir, "PKG-ISS-1"), null, "旧批准失效：不放行新包");
  assert.equal(ip.readPackages(runDir).packages.get("PKG-ISS-1").state, "编制中");
  // 投影文件删除后批准失效仍可见（读者不依赖投影）
  rmSync(join(runDir, ip.PACKAGES_FILE));
  assert.equal(ip.currentApproval(runDir, "PKG-ISS-1"), null);
  assert.equal(ip.readPackages(runDir).issues.get("ISS-1").fragment.amount, 80.0);
});

// ── §3.1 必测③：截断尾事件不产生半个新版本 ──
test("截断尾事件：半个 JSON 行不生效、坏片段保留、读者只见完整旧版", () => {
  const { runDir } = freshRun();
  initIssueEvents({ runDir });
  ip.registerIssue(runDir, "ISS-1", FRAG());
  const file = join(runDir, EVENTS_FILE);
  const before = readFileSync(file, "utf-8");
  // 追加半个 change 事件（崩溃半写）
  appendFileSync(file, '{"schemaVersion":1,"commitSeq":2,"type":"change","operationId":"op-x","payload":{"issueId":"ISS-1"', "utf-8");
  const r = readIssueEvents(runDir);
  assert.equal(r.truncated, true, "截断被识别");
  assert.equal(r.events.length, 1, "半截事件不进重放");
  assert.ok(r.corruptTail?.bytes > 0, "坏片段有记录");
  // 文件原样保留（不静默重建）
  assert.equal(readFileSync(file, "utf-8").length > before.length, true, "坏片段保留在账尾待修复");
  const view = readIssueView({ runDir });
  assert.equal(view.issues.get("ISS-1").issueRevision, 1, "不产生半个新版本");
  assert.equal(view.truncated, true, "view 携带截断标记供状态显示");
});

test("中段篡改/链断裂：fail-closed 抛 CHAIN_CORRUPT，不静默当空账重建", () => {
  const { runDir } = freshRun();
  initIssueEvents({ runDir });
  ip.registerIssue(runDir, "ISS-1", FRAG());
  ip.transition(runDir, "PKG-ISS-1", "编制中", { reason: "t" });
  const file = join(runDir, EVENTS_FILE);
  const lines = readFileSync(file, "utf-8").split("\n");
  const ev1 = JSON.parse(lines[0]);
  ev1.payload.issue.fragment.amount = 999; // 篡改首事件载荷
  lines[0] = JSON.stringify(ev1);
  writeFileSync(file, lines.join("\n"), "utf-8");
  let code = null;
  try { readIssueEvents(runDir); } catch (e) { code = e.code; }
  assert.equal(code, "CHAIN_CORRUPT");
});

// ── atSeq 冻结读取 ──
test("atSeq 冻结：只重放到指定 commitSeq；缺省取最新头", () => {
  const { runDir } = freshRun();
  initIssueEvents({ runDir });
  ip.registerIssue(runDir, "ISS-1", FRAG());
  ip.transition(runDir, "PKG-ISS-1", "编制中", { reason: "t" });
  const { events } = readIssueEvents(runDir);
  const v1 = readIssueView({ runDir, atSeq: events[0].commitSeq });
  assert.equal(v1.packages.get("PKG-ISS-1").state, "待编制", "冻结在首事件后");
  const v2 = readIssueView({ runDir });
  assert.equal(v2.packages.get("PKG-ISS-1").state, "编制中");
  assert.equal(v2.commitSeq, 2);
});

// ── 提交器幂等与冲突 ──
test("operationId 幂等：同内容 duplicate；同 ID 异内容 CHANGE_OPERATION_CONFLICT", () => {
  const { runDir } = freshRun();
  initIssueEvents({ runDir });
  const payload = { issueId: "ISS-1", pkgFull: { packageId: "PKG-ISS-1", state: "编制中" } };
  const e1 = submitIssueEvent({ runDir, type: "package_transition", operationId: "op-1", payload });
  assert.equal(e1.duplicate, false);
  const e2 = submitIssueEvent({ runDir, type: "package_transition", operationId: "op-1", payload });
  assert.equal(e2.duplicate, true);
  assert.equal(e2.event.eventHash, e1.event.eventHash);
  assert.throws(() => submitIssueEvent({ runDir, type: "package_transition", operationId: "op-1", payload: { ...payload, extra: 1 } }), (e) => e instanceof IssueEventError && e.code === "CHANGE_OPERATION_CONFLICT");
  assert.equal(readIssueEvents(runDir).events.length, 1, "冲突不产生第二事件");
});

// ── 投影重建与 appliedSeq ──
test("投影重建：兼容账文件末行带 appliedSeq；旧格式读者重放得同态", () => {
  const { runDir } = freshRun();
  initIssueEvents({ runDir });
  ip.registerIssue(runDir, "ISS-1", FRAG());
  ip.transition(runDir, "PKG-ISS-1", "编制中", { reason: "t" });
  const rp = rebuildProjections(runDir);
  assert.equal(rp.appliedSeq, 2);
  const raw = readFileSync(join(runDir, ip.PACKAGES_FILE), "utf-8").split(/\r?\n/).filter(Boolean);
  const meta = JSON.parse(raw.at(-1));
  assert.equal(meta.op, "projection-meta");
  assert.equal(meta.appliedSeq, 2);
  // 手工旧口径重放（逐行末写生效，不含事件认知）应得同态——证明投影对旧工具可读
  const issues = new Map(); const packages = new Map();
  for (const line of raw) {
    const rec = JSON.parse(line);
    if (rec?.op === "issue") issues.set(rec.issue.issueId, rec.issue);
    else if (rec?.op === "package") packages.set(rec.pkg.packageId, rec.pkg);
  }
  assert.equal(packages.get("PKG-ISS-1").state, "编制中");
  assert.equal(issues.get("ISS-1").fragment.amount, 100.0);
});

// ── 迁移：旧运行在副本固化 base，之后只消费权威事件；源不动 ──
test("migrateRunToV3：旧账固化为 base，源目录零改动，迁移后可继续提交", () => {
  const { runDir: src, d } = freshRun();
  ip.registerIssue(src, "ISS-1", FRAG()); // 旧模式写账
  const srcLedger = join(src, ip.PACKAGES_FILE);
  const srcBytesBefore = readFileSync(srcLedger);
  const dst = join(d, "migrated-run");
  mkdirSync(dst, { recursive: true });
  const m = migrateRunToV3({ sourceRunDir: src, targetRunDir: dst });
  assert.equal(m.ok, true);
  assert.equal(existsSync(join(dst, BASE_FILE)), true);
  assert.equal(isV3Run(dst), true);
  const view = readIssueView({ runDir: dst });
  assert.equal(view.issues.get("ISS-1").fragment.amount, 100.0, "base 继承旧事实");
  assert.equal(view.commitSeq, 0);
  // 迁移后继续提交
  const e = submitIssueEvent({ runDir: dst, type: "package_transition", operationId: "op-m1", payload: { issueId: "ISS-1", pkgFull: { ...view.packages.get("PKG-ISS-1"), state: "编制中" } } });
  assert.equal(e.event.previousEventHash.length, 64);
  assert.equal(readIssueView({ runDir: dst }).packages.get("PKG-ISS-1").state, "编制中");
  // 源目录零改动
  assert.deepEqual(readFileSync(srcLedger), srcBytesBefore);
  assert.equal(isV3Run(src), false, "源仍是旧模式（不混跑）");
});

test("迁移拒绝：源已是 v3 / 目标已有 v3 文件", () => {
  const { runDir: src, d } = freshRun();
  initIssueEvents({ runDir: src });
  const dst = join(d, "m2"); mkdirSync(dst, { recursive: true });
  assert.throws(() => migrateRunToV3({ sourceRunDir: src, targetRunDir: dst }), /ALREADY|V3/i);
});
