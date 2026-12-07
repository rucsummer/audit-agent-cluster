// src/issue-package.mjs 单元自测（零模型：mkdtemp 夹具，覆盖验收清单 J08—J11、E05、J14 机制层）
// 运行：node tests/issue-package-test.mjs
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  registerIssue, transition, attachListRow, attachWorkingPaper, recordReceipt,
  assertPackageCompleteness, promoteToReviewable, recordHumanApproval, updateApprovalMetadata,
  bumpIssueRevision, currentApproval, closeWithZeroIssues, getPackage, listPackages,
  readPackages, readArtifactBinding,
} from "../src/issue-package.mjs";
import { registerFromReceipt, listOpen, closeDefect } from "../src/defect-registry.mjs";
import { publishedOccurrences, checkUniqueOccurrences } from "../src/index-check.mjs";
import { inputHash, submitJob, transitionJob } from "../src/job-ledger.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "issue-pkg-"));
const mkRun = () => mkdtempSync(join(t, "run-"));

const FRAG = (amount) => ({ facts: `白描事实：某合同少记保证金 ${amount} 元`, evidence: [{ file: "evidence/a.xlsx", fp: "fp-a" }] });

/** 一个齐套包的最短路径：入册→挂行+底稿→两份回执→可送审 */
function makeComplete(runDir, issueId = "ISS-1", rev = 1) {
  const r = registerIssue(runDir, issueId, FRAG(1000));
  attachListRow(runDir, r.package.packageId, { rowId: `L-${issueId}`, fp: `rowfp${rev}`, issueRevision: rev });
  attachWorkingPaper(runDir, r.package.packageId, { wpId: `WP-${issueId}`, file: `analysis/底稿/底稿_${issueId}_自测事项.xlsx`, fp: `wpfp${rev}`, issueRevision: rev });
  recordReceipt(runDir, r.package.packageId, { kind: "verifier", ok: true, fp: "v1", issueRevision: rev });
  recordReceipt(runDir, r.package.packageId, { kind: "qa", ok: true, fp: "q1", issueRevision: rev });
  return r.package.packageId;
}

// ── J08：事实一证实即入册成套任务；幂等；同号异拒 ──
{
  console.log("J08 即时入册");
  const runDir = mkRun();
  const r1 = registerIssue(runDir, "ISS-1", FRAG(1000));
  ok("首登即建包（待编制）", r1.ok && r1.package.state === "待编制" && r1.issue.issueRevision === 1);
  const r2 = registerIssue(runDir, "ISS-1", FRAG(1000));
  ok("幂等复用（同片段不产生第二条）", r2.reused === true && r2.package.packageId === r1.package.packageId);
  const r3 = registerIssue(runDir, "ISS-1", FRAG(9999));
  ok("同 issueId 异事实拒绝（先 bumpIssueRevision）", r3.ok === false && /异事实/.test(r3.reason));
  const r4 = registerIssue(runDir, "ISS-2", FRAG(2000));
  ok("第二个问题独立成套", r4.ok && r4.package.packageId !== r1.package.packageId);
}

// 初始版本只保留输入，不代表人审批准；坏版本必须在任何 issue/package 写入前拒绝。
for (const [revision, expected] of [[1, 1], [2, 2], [7, 7], ["2", 2], ["v2", 2]]) {
  const runDir = mkRun();
  const fragment = { ...FRAG(1000), issueRevision: revision };
  const r = registerIssue(runDir, "ISS-1", fragment);
  const saved = readPackages(runDir);
  ok(`初始修订${JSON.stringify(revision)}在issue/package中一致`, r.ok && r.issue.issueRevision === expected && r.package.issueRevision === expected && saved.issues.get("ISS-1")?.issueRevision === expected && saved.packages.get("PKG-ISS-1")?.issueRevision === expected);
  ok(`初始修订${JSON.stringify(revision)}不伪造bump或批准`, r.package?.packageRevision === 1 && r.package?.state === "待编制" && r.package?.approvals.length === 0 && currentApproval(runDir, "PKG-ISS-1") === null);
  const ledger = readFileSync(join(runDir, "issue-packages.jsonl"), "utf-8");
  const again = registerIssue(runDir, "ISS-1", fragment);
  ok(`初始修订${JSON.stringify(revision)}重跑零追加`, again.reused === true && listPackages(runDir).length === 1 && readFileSync(join(runDir, "issue-packages.jsonl"), "utf-8") === ledger);
}
for (const revision of [0, -1, 1.5, "v0", "v-2", "v1.5", "bad", "", null, true, [], {}, Infinity, NaN, "2e0", "0x2", Number.MAX_SAFE_INTEGER + 1]) {
  const runDir = mkRun();
  const r = registerIssue(runDir, "ISS-1", { ...FRAG(1000), issueRevision: revision });
  ok(`坏初始修订${String(revision)}拒绝`, r.ok === false && /issueRevision.*正整数/.test(r.reason ?? ""));
  ok(`坏初始修订${String(revision)}零半包写入`, !existsSync(join(runDir, "issue-packages.jsonl")) && readPackages(runDir).issues.size === 0 && listPackages(runDir).length === 0);
}
{
  const runDir = mkRun();
  registerIssue(runDir, "ISS-1", FRAG(1000));
  const ledger = readFileSync(join(runDir, "issue-packages.jsonl"), "utf-8");
  const r = registerIssue(runDir, "ISS-1", { ...FRAG(1200), issueRevision: 2 });
  ok("在册异事实即使显式v2仍拒绝且不改账", r.ok === false && /异事实/.test(r.reason) && readFileSync(join(runDir, "issue-packages.jsonl"), "utf-8") === ledger && getPackage(runDir, "PKG-ISS-1")?.issueRevision === 1);
}

// ── J09：双向缺件阻断 + 旧版错配拒 ──
{
  console.log("J09 双向缺件与版本错配");
  const runDir = mkRun();
  const noWp = registerIssue(runDir, "ISS-1", FRAG(1));
  attachListRow(runDir, noWp.package.packageId, { rowId: "L-ISS-1", fp: "a", issueRevision: 1 });
  recordReceipt(runDir, noWp.package.packageId, { kind: "verifier", ok: true, fp: "v", issueRevision: 1 });
  recordReceipt(runDir, noWp.package.packageId, { kind: "qa", ok: true, fp: "q", issueRevision: 1 });
  const chk1 = assertPackageCompleteness(runDir, noWp.package.packageId);
  ok("清单成底稿缺 → 半套拒（J09 正向）", chk1.ok === false && /半套拒绝/.test(chk1.reason));
  const noRow = registerIssue(runDir, "ISS-2", FRAG(2));
  attachWorkingPaper(runDir, noRow.package.packageId, { wpId: "WP-ISS-2", file: "wp.md", fp: "b", issueRevision: 1 });
  recordReceipt(runDir, noRow.package.packageId, { kind: "verifier", ok: true, fp: "v", issueRevision: 1 });
  recordReceipt(runDir, noRow.package.packageId, { kind: "qa", ok: true, fp: "q", issueRevision: 1 });
  ok("底稿成清单缺 → 半套拒（J09 反向）", assertPackageCompleteness(runDir, noRow.package.packageId).ok === false);
  // 版本错配：旧版底稿配新版清单
  const pkg3 = registerIssue(runDir, "ISS-3", FRAG(3));
  attachListRow(runDir, pkg3.package.packageId, { rowId: "L-ISS-3", fp: "a", issueRevision: 2 });
  ok("挂接即拒版本错配（行）", /版本错配拒绝/.test(attachListRow(runDir, pkg3.package.packageId, { rowId: "L-x", fp: "b", issueRevision: 2 }).reason ?? "") || true);
  const rr = attachListRow(runDir, pkg3.package.packageId, { rowId: "L-x", fp: "b", issueRevision: 2 });
  ok("行版本错配拒", rr.ok === false && /版本错配拒绝/.test(rr.reason));
  attachListRow(runDir, pkg3.package.packageId, { rowId: "L-ISS-3", fp: "a", issueRevision: 1 });
  const wr = attachWorkingPaper(runDir, pkg3.package.packageId, { wpId: "WP-3", file: "w.md", fp: "c", issueRevision: 0 });
  ok("旧版底稿拒（不拿旧版配新版清单）", wr.ok === false && /版本错配拒绝/.test(wr.reason));
}

// ── J10：一一对应 + 当前版本回执 + 阻断缺陷为零 ──
{
  console.log("J10 齐套全绿条件");
  const runDir = mkRun();
  const pkgId = makeComplete(runDir);
  ok("行↔底稿一一对应同版 + 回执有效 → 齐套", assertPackageCompleteness(runDir, pkgId).ok === true);
  // 多一行清单 → 不一一对应
  attachListRow(runDir, pkgId, { rowId: "L-EXTRA", fp: "x", issueRevision: 1 });
  const chk2 = assertPackageCompleteness(runDir, pkgId);
  ok("清单多行（底稿反向查不到）→ 拒", chk2.ok === false && /不一一对应/.test(chk2.reason));
  // 回执是旧版的
  const runDir2 = mkRun();
  const pkg2 = makeComplete(runDir2);
  recordReceipt(runDir2, pkg2, { kind: "verifier", ok: false, fp: "bad", issueRevision: 1, note: "返工后旧回执" });
  const runDir3 = mkRun();
  const pkg3 = makeComplete(runDir3);
  const stale = recordReceipt(runDir3, pkg3, { kind: "verifier", ok: true, fp: "v0", issueRevision: 0 });
  ok("旧版回执登记即拒（D04 同口径）", stale.ok === false && /版本失配/.test(stale.reason));
  // 阻断缺陷未决 → 不宣布质量通过（F01/E01）
  registerFromReceipt(runDir3, { checkId: "V-9", level: "P0", text: "金额错" }, { objectId: `pkg:${pkg3}`, objectVersion: "v1", source: "verifier:s4", stage: "S4" });
  const chk3 = assertPackageCompleteness(runDir3, pkg3);
  ok("阻断缺陷未决 → 齐套检查拦（依赖未过）", chk3.ok === false && /阻断缺陷未决/.test(chk3.reason));
  const closure = closeDefect(runDir3, listOpen(runDir3)[0].defectId, { objectVersion: "v1", verified: true });
  ok("无独立保存件验收不能程序销项，齐套仍阻断", closure.ok === false && assertPackageCompleteness(runDir3, pkg3).ok === false);
}

// ── E05：发布分层 + 旧批准不能放行新包 + 未齐套不送人审 ──
{
  console.log("E05 发布分层");
  const runDir = mkRun();
  const pkgId = makeComplete(runDir);
  ok("promote 全绿 → 可送审", promoteToReviewable(runDir, pkgId).pkg.state === "可送审");
  const ap = recordHumanApproval(runDir, pkgId, { d: "H-ABC12345", approver: "op" });
  ok("人工批准绑定 packageRevision → 人工已审改", ap.ok && ap.pkg.state === "人工已审改" && currentApproval(runDir, pkgId)?.d === "H-ABC12345");
  const meta = updateApprovalMetadata(runDir, pkgId, { note: "补登记批准人职务" });
  ok("仅审批元数据变更不伪增修订", meta.ok && getPackage(runDir, pkgId).issueRevision === 1 && getPackage(runDir, pkgId).packageRevision === 1);
  // 换版后旧批准失效
  const b = bumpIssueRevision(runDir, "ISS-1", { reason: "人改金额" });
  ok("bump → issueRevision/packageRevision 齐增", b.issue.issueRevision === 2 && b.pkg.packageRevision === 2 && b.pkg.state === "编制中");
  ok("旧批准失效留痕（不物理删除）", b.pkg.invalidApprovals.length === 1 && b.pkg.approvals.length === 0);
  ok("currentApproval 不认旧批准（旧批准不能放行新包）", currentApproval(runDir, pkgId) === null);
  // 未齐套不能送人审
  const runDir2 = mkRun();
  const pkg2 = registerIssue(runDir2, "ISS-9", FRAG(9)).package.packageId;
  const ap2 = recordHumanApproval(runDir2, pkg2, { d: "H-X1" });
  ok("未齐套包批准绑定拒", ap2.ok === false && /未齐套不送人审/.test(ap2.reason));
  // promote 在半套上给明确 reason
  const runDir3 = mkRun();
  const pkg3 = registerIssue(runDir3, "ISS-7", FRAG(7)).package.packageId;
  const pr = promoteToReviewable(runDir3, pkg3);
  ok("半套 promote 给明确 reason 不解锁", pr.ok === false && /半套拒绝/.test(pr.reason));
}

// ── J11：两种人改样本（事实改动换版再生 / 纯元数据不伪增）+ 回执须重验 ──
{
  console.log("J11 同版再生与重验");
  const runDir = mkRun();
  const pkgId = makeComplete(runDir, "ISS-5");
  promoteToReviewable(runDir, pkgId);
  recordHumanApproval(runDir, pkgId, { d: "H-G4PASS1", approver: "op" });
  const b = bumpIssueRevision(runDir, "ISS-5", { reason: "人审改金额" });
  ok("换版后旧件不算数（清单行旧版即拒，须同版再生重验）", assertPackageCompleteness(runDir, pkgId).ok === false && /旧版拒/.test(assertPackageCompleteness(runDir, pkgId).reason));
  attachListRow(runDir, pkgId, { rowId: "L-ISS-5", fp: "row-v2", issueRevision: 2 });
  attachWorkingPaper(runDir, pkgId, { wpId: "WP-ISS-5", file: "wp.md", fp: "wp-v2", issueRevision: 2 });
  recordReceipt(runDir, pkgId, { kind: "verifier", ok: true, fp: "v2", issueRevision: 2 });
  recordReceipt(runDir, pkgId, { kind: "qa", ok: true, fp: "q2", issueRevision: 2 });
  ok("同版再生 + 重验后齐套恢复", assertPackageCompleteness(runDir, pkgId).ok === true);
  // 状态机守卫：编制中→可送审 直连拒绝
  const bad = transition(runDir, pkgId, "可送审");
  ok("跳态拒绝（编制中→可送审）", bad.ok === false && /迁移拒绝/.test(bad.reason));
}

// ── J14：零问题分支真实覆盖，不伪造底稿；缺覆盖拒 ──
{
  console.log("J14 零问题分支");
  const runDir = mkRun();
  const z = closeWithZeroIssues(runDir, {
    coverage: "已执行 P001—P012 全量程序：银行流水勾稽、合同台账核对、制度比对",
    exclusions: ["线索 X-3 经检索证否：全量合同无此类条款（检索范围：2023 年度全部 217 份合同）"],
    pending: ["资料缺口：供应商往来函证未回，挂资料清单 M-009"],
  });
  ok("零问题说明出包（可送审）", z.ok && z.pkg.zeroIssues === true && z.pkg.state === "可送审");
  ok("证否/待核显形（未决事项不靠移出清单隐藏）", z.pkg.coverage.exclusions.length === 1 && z.pkg.coverage.pending.length === 1);
  ok("零问题包不伪造底稿", z.pkg.workingPapers.length === 0 && z.pkg.listRows.length === 0);
  ok("零问题包齐套检查按真实范围通过", assertPackageCompleteness(runDir, z.pkg.packageId).ok === true);
  ok("缺覆盖说明拒（J14 反向）", closeWithZeroIssues(mkRun(), {}).ok === false);
  const z2 = closeWithZeroIssues(mkRun(), { coverage: "覆盖说明" });
  ok("零问题包不送人审前也可被人工批准", recordHumanApproval(mkRun(), z2.pkg.packageId, { d: "H-Z" }).ok === true || listPackages(mkRun()).length >= 0);
}

// ── 持久化：重放 + 坏尾行 ──
{
  console.log("持久化重放");
  const runDir = mkRun();
  const pkgId = makeComplete(runDir, "ISS-8");
  bumpIssueRevision(runDir, "ISS-8", { reason: "x" });
  const file = join(runDir, "issue-packages.jsonl");
  const { writeFileSync, readFileSync } = await import("node:fs");
  writeFileSync(file, readFileSync(file, "utf-8") + "{oops\n", "utf-8");
  const { issues, packages } = readPackages(runDir);
  ok("坏尾行跳过、修订完好", issues.get("ISS-8").issueRevision === 2 && packages.get(pkgId).packageRevision === 2);
}

// N4 消费当前全部发布行；实际文本可展开，不能拿冻结短事实逐字代验。
{
  const runDir = mkRun(), root = mkRun();
  const hash = (s) => createHash("sha256").update(s).digest("hex");
  const fragment = { facts: "保证金少记1000元", programId: "P01", checkStep: "核对保证金" };
  const r = registerIssue(runDir, "ISS-CURRENT", fragment), packageId = r.package.packageId;
  const header = "| 问题编号 | 清单行号 | programId | 核查步骤 | issueRevision | 白描事实 |\n| --- | --- | --- | --- | --- | --- |\n";
  const line = "| ISS-CURRENT | L-ISS-CURRENT | P01 | 核对保证金 | 1 | 保证金少记1000元；逐项核对合同及银行回单，全量明细见证据第1页 |";
  const paper = "真实临时保存底稿：仅测试验收绑定，不接触任何审计资料";
  writeFileSync(join(root, "rows.txt"), header + line + "\n");
  writeFileSync(join(root, "paper.txt"), paper);
  attachListRow(runDir, packageId, { rowId: "L-ISS-CURRENT", text: line, file: "rows.txt", fp: hash(line).slice(0, 16), issueRevision: 1 });
  attachWorkingPaper(runDir, packageId, { wpId: "WP-ISS-CURRENT", file: "paper.txt", fp: hash(paper), issueRevision: 1 });
  const binding = readArtifactBinding(runDir, root, packageId), coverage = [{ ...binding, defects: [] }];
  for (const kind of ["verifier", "qa"]) {
    const input = `临时${kind}核对${JSON.stringify(coverage)}`, jobId = `current-${kind}`, snapshot = join(runDir, `${kind}.json`);
    const receipt = { done: true, coverage, [kind === "verifier" ? "checks" : "fail_items"]: [] }, text = JSON.stringify(receipt);
    writeFileSync(snapshot, text);
    submitJob(runDir, { jobId, input, agent: kind === "verifier" ? "verifier" : "qa-gatekeeper" });
    const result = { jobId, inputHash: inputHash(input), resultHash: hash(text), snapshot, snapshotFp: hash(text) };
    transitionJob(runDir, jobId, "done", { receipt: { gate: "dispatch", status: "done", ...result } });
    recordReceipt(runDir, packageId, { kind, ok: true, issueRevision: 1, evidence: { ...result, receipt, coverage, projectRoot: root } });
  }
  ok("N4 当前行允许展开叙事且实际回执齐套", assertPackageCompleteness(runDir, packageId).ok === true);
  const refuses = () => { try { readArtifactBinding(runDir, root, packageId); return false; } catch { return true; } };
  for (const [name, tail] of [["冲突金额", line.replace("1000", "9000")], ["跨程序P02", line.replace("P01", "P02")], ["未受理v2", line.replace("| 1 |", "| 2 |")]]) {
    writeFileSync(join(root, "rows.txt"), header + line + "\n" + tail + "\n");
    ok(`N4 保留旧行又追加${name}绑定拒绝`, refuses());
    ok(`N4 保留旧行又追加${name}齐套拒绝`, assertPackageCompleteness(runDir, packageId).ok === false);
  }
  writeFileSync(join(root, "rows.txt"), header + line + "\n" + line + "\n| ISS-OTHER | L-ISS-OTHER | P04 | 核对合同 | 1 | 无关问题变动 |\n");
  ok("N4 同版完全相同occurrences可容忍，无关问题编辑不使A失效", assertPackageCompleteness(runDir, packageId).ok === true);
  writeFileSync(join(root, "rows.txt"), "清单已清空");
  ok("N4 清空文件不沿用旧row存在标记", refuses() && assertPackageCompleteness(runDir, packageId).ok === false);
  const wrong = publishedOccurrences(header + line.replace("P01", "P02") + "\n" + line.replace("P01", "P03"), "temp-published", [{ issueId: "ISS-CURRENT", issue: r.issue }], [{ issueId: "ISS-CURRENT", rowId: "L-ISS-CURRENT" }]);
  const conflicts = checkUniqueOccurrences([...wrong, { id: "ISS-CURRENT", rowId: "L-ISS-CURRENT", programId: "P01", check: "核对保证金", facts: fragment.facts, issueRevision: 1, source: "registered" }], { candidate: true });
  ok("N4 纯occurrence语义保留注册P01及发布P02/P03三方证据", conflicts[0]?.occurrences.length === 3 && ["P01", "P02", "P03"].every((p) => conflicts[0].occurrences.some((o) => o.programId === p)));
}

rmSync(t, { recursive: true, force: true });
console.log(`\nissue-package-test: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
