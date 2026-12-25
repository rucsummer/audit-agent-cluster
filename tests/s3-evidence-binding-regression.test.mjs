// 只用隔离源件和假 host；正常片段必须由生产 S3 产生，不补造兼容片段或调用审批接口。
import { syntheticConfirm } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { acquire } from "../src/control.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { initIssueEvents } from "../src/issue-events.mjs";
import * as ip from "../src/issue-package.mjs";
import { readManifest } from "../src/material-pack.mjs";
import { whenXlsxIdle } from "../src/deliverables.mjs";
import { runFlow2S3Service, readChecks, registerUnitsFromSnapshots } from "../scripts/flow2-s3.mjs";
import { runFlow2Delivery } from "../scripts/flow2-delivery.mjs";
import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs";
import { computeInputSetHash, REPORT_SECTIONS, reviewPolicyHashOf } from "../src/report-review-contract.mjs";
import { submitJob, transitionJob, markConsumed } from "../src/job-ledger.mjs";

const BASE = fileURLToPath(new URL("./_artifacts/merge-20261122/", import.meta.url));
const SOURCE = "evidence/台账.csv";
const CONTENT = "项目,金额\n押金,100.00\n尾部完整证据锚点\n";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const put = (file, bytes) => { mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, bytes); };
const json = (file, value) => put(file, JSON.stringify(value));
const program = { id: "P001", 事项名称: "保证金收退核对", 程序步骤: ["取台账", "勾稽流水"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01" };
const check = (over = {}) => ({
  checkId: "P001-C1", subject: "保证金收退差异", conclusion: "confirmed",
  // 论断字段（logic/negativeImpact）刻意不含差异论断词——本回归只测证据指纹绑定，不测基准闸（另由 flow2-s3-selftest 覆盖）。
  process: "全量读取台账并逐笔核对", logic: "两笔登记口径不同，逐笔勾稽可复现", basis: "台账与凭证",
  facts: "白描事实：本期台账100元，凭证80元，差额20元。",
  evidence: [{ file: SOURCE, loc: "第2行", note: "保留原始定位与说明" }],
  trail: [{ read: `${SOURCE} 第2行`, conclusion: "差额20元" }],
  detailTables: [{ table: "核对明细", rows: 1 }],
  // 本线机读闸必填（PACK_MIN）：主体限定与已证实结论的后果；negativeImpact 不写差异论断词与金额，不进 gold 基准闸。
  subjectEntity: "被审计单位", negativeImpact: "被审计单位保证金台账登记不完整",
  consequenceEvidence: "台账与凭证逐笔勾稽，逐笔差额见核对明细",
  ...over,
});

function fixture(t, { v3 = false } = {}) {
  const dir = mkdtempSync(join(BASE, "s3-binding-"));
  const root = join(dir, "项目"), runDir = join(dir, "run");
  mkdirSync(root); mkdirSync(runDir);
  put(join(root, SOURCE), CONTENT);
  put(join(root, "project_profile", "project_brief.md"), "被审计单位：甲公司\n审计范围：管理链条＝采购→结算。\n审计期间：2024-01-01 至 2024-12-31\n");
  json(join(root, "deliverables", "programs.json"), { programs: [program] });
  writeFileSync(join(runDir, ".synthetic-run"), "S3 evidence binding regression fixture");
  assert.equal(acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root }).ok, true);
  if (v3) initIssueEvents({ runDir });
  const lock = acquireProjectRunLock(root, { script: "s3-binding-test", runDir });
  t.after(async () => {
    await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx"));
    await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx"));
    lock.release();
  });
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--concurrency", "1"];
  const drive = async (checks, extra = []) => {
    for (const c of checks) if (["confirmed", "finding"].includes(c.conclusion)) {
      const clue = `ISS-${c.checkId.toUpperCase()}`;
      put(join(root, "materials", clue, "detail.jsonl"), '{"table":"核对明细","金额":20}\n');
    }
    const deps = {
      openRun: async () => ({ runDir, cwd: root, root: { id: "fake-root", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, ctx: {}, close: async () => {} }),
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
      findLiveProgramTask: async () => undefined,
      execProgram: async (_run, spec) => {
        if (!spec.jobId.startsWith("flow2-s3:exec:") && !spec.jobId.startsWith("flow2-s3:scribe-gap:")) throw new Error(`意外派发 ${spec.jobId}`);
        return { ok: true, settled: { status: "done", answer: JSON.stringify({ programId: program.id, checks, done: true }) }, retries: 0 };
      },
      answerText: async (_run, settled) => settled.answer,
      now: () => Date.parse("2026-11-22T00:00:00Z"),
    };
    return runFlow2S3Service([...argv, ...extra], deps, lock);
  };
  return { root, runDir, argv, drive };
}

function produced(fx, checkId = "P001-C1") {
  const rec = readChecks(fx.runDir).get(`P001|${checkId}`);
  assert.ok(rec, "生产核查账必须存在");
  const { issues, packages } = ip.readPackages(fx.runDir);
  const issue = issues.get(rec.issueId), pkg = packages.get(rec.packageId);
  const fragment = JSON.parse(readFileSync(join(fx.root, "issues", `frag-${rec.issueId}.json`), "utf-8"));
  return { rec, issue, pkg, fragment, manifest: readManifest(fx.root, rec.clueId) };
}
function assertBound(fx, expected = sha(Buffer.from(CONTENT)), checkId) {
  const p = produced(fx, checkId);
  const evidence = [{ file: SOURCE, loc: "第2行", note: "保留原始定位与说明", fp: expected }];
  for (const e of [p.rec.evidence, p.issue.fragment.evidence, p.fragment.evidence, p.manifest.evidence]) assert.deepEqual(e, evidence);
  assert.equal(p.issue.factsFp, sha(JSON.stringify(p.fragment)).slice(0, 16), "factsFp 必须绑定已冻结的生产片段");
  assert.deepEqual(p.pkg.evidenceFps, [expected], "权威包注册不能先记路径后补指纹");
  assert.equal(p.rec.packOk, true);
  return p;
}
function assertUnregistered(fx) {
  assert.equal(readChecks(fx.runDir).size, 0);
  assert.equal(ip.readPackages(fx.runDir).issues.size, 0, "证据退件不能先立空问题包");
  assert.equal(ip.mintIssueId(fx.runDir), 1, "证据退件不占问题流水号");
  assert.equal(existsSync(join(fx.root, "issues", "frag-ISS-1.json")), false);
  assert.equal(readManifest(fx.root, "ISS-P001-C1"), null);
}

for (const v3 of [false, true]) for (const conclusion of ["confirmed", "finding"]) {
  test(`${v3 ? "V3" : "旧账"} ${conclusion}：真实file/loc回执在登记前冻结完整SHA256`, async (t) => {
    const fx = fixture(t, { v3 });
    const r = await fx.drive([check({ conclusion, ...(conclusion === "finding" ? { doubtBasis: "业务口径合理性存疑，待进一步核对" } : {}) })]);
    assert.equal(r.ok, true);
    assertBound(fx);
  });
}

for (const supplied of ["0".repeat(64), "fp-1", null, sha(Buffer.from(CONTENT)).slice(0, 16) + "f".repeat(48)]) {
  test(`agent伪造/冲突fp拒绝：${String(supplied).slice(0, 18)}`, async (t) => {
    const fx = fixture(t);
    await assert.rejects(() => fx.drive([check({ evidence: [{ file: SOURCE, fp: supplied }] })]), (e) => e.code === "GATE" && /证据|evidence|指纹|fp/i.test(e.message));
    assertUnregistered(fx);
  });
}

for (const length of [16, 64]) test(`agent合法${length}位fp经实测验证后统一保存完整SHA256`, async (t) => {
  const fx = fixture(t);
  await fx.drive([check({ evidence: [{ path: SOURCE, loc: "第2行", note: "保留原始定位与说明", fp: sha(Buffer.from(CONTENT)).slice(0, length).toUpperCase() }] })]);
  assertBound(fx);
});

test("源件回执后篡改：给定旧SHA256不能登记或发号", async (t) => {
  const fx = fixture(t);
  put(join(fx.root, SOURCE), CONTENT + "篡改后的源件\n");
  await assert.rejects(() => fx.drive([check({ evidence: [{ file: SOURCE, fp: sha(Buffer.from(CONTENT)) }] })]), (e) => e.code === "GATE");
  assertUnregistered(fx);
});

for (const file of ["evidence/不存在.csv", "evidence", "engine:run-123", "../outside.csv", "evidence/台账.csv:stream"]) {
  test(`confirmed非真实项目内普通证据拒绝：${file}`, async (t) => {
    const fx = fixture(t);
    put(join(fx.root, "..", "outside.csv"), "仅隔离夹具的项目外文件\n");
    await assert.rejects(() => fx.drive([check({ evidence: [{ file }] })]), (e) => e.code === "GATE");
    assertUnregistered(fx);
  });
}

test("项目内junction逃逸不读取项目外夹具文件", async (t) => {
  const fx = fixture(t);
  const outside = join(fx.root, "..", "outside");
  put(join(outside, "source.csv"), CONTENT);
  symlinkSync(outside, join(fx.root, "escape"), "junction");
  await assert.rejects(() => fx.drive([check({ evidence: [{ file: "escape/source.csv" }] })]), (e) => e.code === "GATE");
  assertUnregistered(fx);
});

test("finding缺证据与同批末条缺证据均在任何权威注册前退件", async (t) => {
  const fx = fixture(t);
  await assert.rejects(() => fx.drive([check(), check({ checkId: "P001-C2", conclusion: "finding", evidence: [], doubtBasis: "业务合理性存疑" })]), (e) => e.code === "GATE");
  assertUnregistered(fx);
});

test("同结论复用不后台迁移旧批准；实质更新supersede才冻结新源事实", async (t) => {
  const fx = fixture(t);
  await fx.drive([check()]);
  const original = produced(fx);
  // 唯一人工构造的片段是明确的旧缺hash历史样本，不用它替代正常生产或声称当前批准。
  const legacy = { ...original.issue.fragment, evidence: [{ file: SOURCE, loc: "第2行", note: "旧批准未冻结hash" }] };
  const oldIssue = { ...original.issue, fragment: legacy, factsFp: sha(JSON.stringify(legacy)).slice(0, 16) };
  const oldPkg = { ...original.pkg, state: "人工已审改", evidenceFps: [SOURCE], approvals: [{ d: "FIX-OLD", issueRevision: 1, packageRevision: 1, at: "2026-11-21T00:00:00Z" }] };
  put(join(fx.runDir, ip.PACKAGES_FILE), readFileSync(join(fx.runDir, ip.PACKAGES_FILE), "utf-8") + JSON.stringify({ op: "issue", issue: oldIssue }) + "\n" + JSON.stringify({ op: "package", pkg: oldPkg }) + "\n");
  json(join(fx.root, "issues", "frag-ISS-1.json"), legacy);
  const manPath = join(fx.root, "materials", original.rec.clueId, "manifest.json");
  json(manPath, { ...original.manifest, evidence: legacy.evidence });
  const checkLines = readFileSync(join(fx.runDir, "s3-checks.jsonl"), "utf-8").trim().split("\n");
  const oldRec = { ...JSON.parse(checkLines[0]).rec, evidence: legacy.evidence };
  put(join(fx.runDir, "s3-checks.jsonl"), JSON.stringify({ op: "check", rec: oldRec }) + "\n");
  const paths = [join(fx.runDir, ip.PACKAGES_FILE), join(fx.runDir, "s3-checks.jsonl"), join(fx.root, "issues", "frag-ISS-1.json"), manPath];
  const before = paths.map((p) => readFileSync(p));
  put(join(fx.root, SOURCE), CONTENT + "本轮新资料\n");
  await fx.drive([check()], ["--retry-note", "P001:同结论复用"]);
  paths.forEach((p, i) => assert.deepEqual(readFileSync(p), before[i], "不得现场给旧批准补hash"));
  await fx.drive([check({ facts: "白描事实：新回函显示台账100元，凭证70元，差额30元。" })], ["--retry-note", "P001:新资料实质变化"]);
  const current = assertBound(fx, sha(Buffer.from(CONTENT + "本轮新资料\n")));
  assert.equal(current.rec.issueId, "ISS-2");
  assert.equal(current.rec.supersedes.conclusion, "confirmed");
  assert.equal(current.pkg.approvals.length, 0, "新冻结不是G4批准，不继承旧批准");
  assert.deepEqual(ip.readPackages(fx.runDir).issues.get("ISS-1"), oldIssue, "旧获准片段不迁移");
});

test("同结论更换来源时登记新证据，不沿用旧来源", async (t) => {
  const fx = fixture(t);
  await fx.drive([check()]);
  const other = "evidence/other.csv";
  put(join(fx.root, other), "Synthetic evidence,100\n");
  await fx.drive([check({ evidence: [{ file: other, loc: "第1行" }] })], ["--retry-note", "P001:补充来源"]);
  const current = produced(fx);
  assert.equal(current.rec.evidence[0].file, other);
  assert.equal(current.rec.evidence[0].fp, sha(Buffer.from("Synthetic evidence,100\n")));
  assert.equal(current.pkg.approvals.length, 0, "新证据不自动继承人工批准");
});

test("快照再登记走生产管道，冻结证据而非使用旧manifest补造", async (t) => {
  const fx = fixture(t);
  const c = check();
  put(join(fx.root, "materials", "ISS-P001-C1", "detail.jsonl"), '{"table":"核对明细","金额":20}\n');
  json(join(fx.runDir, "flow2-s3-snaps", "exec-P001.json"), { checks: [c], done: true });
  const r = await registerUnitsFromSnapshots([...fx.argv, "--register-unit", "P001"], { now: () => Date.parse("2026-11-22T00:00:00Z") });
  assert.equal(r.ok, true);
  assertBound(fx);
});

// 补齐隔离下游前置，只构造测试批准元数据与假任务回执；绝不改写 S3 已登记片段。
async function deliveryFixture(fx) {
  const { root, runDir } = fx, p = produced(fx);
  const human = "## 读我\n来源为本期台账，方法为逐笔核算保证金，保留全量证据和原始定位。\n\n## 明细\n|问题|事实与依据|批准与证据定位|\n|---|---|---|\n|ISS-1|本期台账100元，凭证80元，差额20元。建议核对补记。|FIX-G4；第2行|\n";
  json(join(root, "deliverables", "units.json"), { units: [{ unitId: "U001" }] });
  // 本线 S2：md 渲染源稿在 runDir 中间稿（不进交付目录）；域划分研判文件进 G1 批准绑定
  put(join(runDir, "中间稿", "审计方案.md"), "# 审计方案\n本期保证金按合同逐笔核对。\n");
  put(join(runDir, "中间稿", "附表.md"), human);
  for (const domain of ["采购", "结算"]) json(join(root, "analysis", "s2-domains", `${domain}.json`), { 程序候选: [program] });
  json(join(root, "analysis", "s2-domain-plan.json"), { auditType: { 类型: "采购专项", 判断依据: "夹具" }, domains: ["采购", "结算"].map((域名) => ({ 域名, 覆盖业务环节: "夹具", 风险依据: "夹具", 分域理由: "夹具" })) });
  const wpFile = "analysis/底稿/底稿_ISS-1_保证金.xlsx";
  const sourceRels = ["中间稿/审计方案.md", "中间稿/附表.md", "deliverables/programs.json", "deliverables/units.json"];
  const sourceBytes = (f) => readFileSync(join(f.startsWith("中间稿/") ? runDir : root, f));
  const outputs = ["deliverables/审计方案.docx", "deliverables/方案附表.xlsx", "deliverables/审计程序明细.xlsx"];
  for (const f of [...outputs, wpFile, "analysis/问题底稿/问题底稿_FD-1_保证金.xlsx", "deliverables/审计发现.docx", "deliverables/审计通知书.docx"]) put(join(root, f), `仅隔离路径夹具：${f}`); // 00 通知书＝交付契约 S1 出厂件，缺件先于证据闸停线；FD 问题底稿＝交付 redesign 06附
  json(join(runDir, "flow2-s2-render-state.json"), { sources: Object.fromEntries(sourceRels.map((f) => [f, sha(sourceBytes(f))])), outputs: Object.fromEntries(outputs.map((f) => [f, sha(readFileSync(join(root, f)))])) });
  const s2Job = "flow2-s2:plan:12345678";
  submitJob(runDir, { jobId: s2Job, agent: "plan-writer", input: "隔离方案任务" });
  transitionJob(runDir, s2Job, "done", { receipt: { gate: "dispatch", status: "done" } });
  const s2Bindings = {
    facts: { 被审计单位: "甲公司", 审计范围: "管理链条＝采购→结算。", 审计期间: "2024-01-01 至 2024-12-31" }, materials: [],
    domains: ["采购", "结算"].map((d) => ({ file: `analysis/s2-domains/${d}.json`, sha256: sha(readFileSync(join(root, "analysis", "s2-domains", `${d}.json`))) })).sort((a, b) => a.file < b.file ? -1 : 1),
    domainPlan: { domains: ["采购", "结算"], sha256: sha(readFileSync(join(root, "analysis", "s2-domain-plan.json"))) },
    programs: [{ id: program.id, 事项名称: program.事项名称 }], units: ["U001"],
  };
  const s2Snap = await captureArtifactSnapshot({ projectRoot: root, files: [...outputs, "deliverables/programs.json"], sourceRevision: "S2方案批:12345678", inputBindings: s2Bindings });
  const pkg = { ...p.pkg, state: "人工已审改", listRows: [{ rowId: "L-ISS-1", fp: "row", issueRevision: 1 }], workingPapers: [{ wpId: "WP-ISS-1", file: wpFile, fp: sha(readFileSync(join(root, wpFile))), issueRevision: 1 }], receipts: { verifier: [{ ok: true, issueRevision: 1, packageRevision: 1 }], qa: [{ ok: true, issueRevision: 1, packageRevision: 1 }] }, approvals: [{ d: "FIX-G4", issueRevision: 1, packageRevision: 1, at: "2026-11-22T01:00:00Z" }] };
  put(join(runDir, ip.PACKAGES_FILE), readFileSync(join(runDir, ip.PACKAGES_FILE), "utf-8") + JSON.stringify({ op: "package", pkg }) + "\n");
  const tag = sha("PKG-ISS-1:v1/p1").slice(0, 12).toUpperCase();
  const packages = [{ issueId: "ISS-1", issueRevision: 1, packageId: "PKG-ISS-1", packageRevision: 1, factsFp: p.issue.factsFp, packVersionId: null, approvalRef: "FIX-G4" }];
  const fdFile = "analysis/问题底稿/问题底稿_FD-1_保证金.xlsx";
  json(join(root, "analysis", "审计发现结构.json"), { version: 1, groups: [{ aspect: "保证金管理", findings: [{ fdId: "FD-1", title: "ISS-1 保证金差异", narrative: "ISS-1 本期台账与凭证保证金差异，差异值与负面影响见问题底稿证据汇总。", sourceIssues: ["ISS-1"], fp: sha(readFileSync(join(root, fdFile))) }] }] });
  const reportInputs = { projectId: "项目", runId: "run", subject: "项目", periodStart: "未登记", periodEnd: "未登记", commitSeq: null, findingsFp: sha(readFileSync(join(root, "analysis", "审计发现结构.json"))), packages };
  const bindTask = (jobId, agent, input, answer, snap) => {
    submitJob(runDir, { jobId, agent, input });
    put(snap, answer);
    markConsumed(runDir, jobId, { attemptId: 1, resultRef: snap, resultHash: sha(answer) });
  };
  bindTask("flow2-s4:wp:P001:fixture", "working-paper-writer", "ISS-1（v1）", JSON.stringify({ done: true, wps: [{ issueId: "ISS-1", wpId: "WP-ISS-1", file: wpFile }] }), join(runDir, "flow2-s4-snaps", "wp.json"));
  // 交付 redesign：FD 问题底稿编制回执（实测绑定；结构件已在 reportInputs 前落盘）
  bindTask("flow2-s4:fdwp:g0:fixture", "working-paper-writer", "FD-1 问题底稿编制", JSON.stringify({ done: true, fdPapers: [{ fdId: "FD-1", file: fdFile }] }), join(runDir, "flow2-s4-snaps", "fdwp.json"));
  // 本线架构：报告源稿在 runDir 中间稿，PPT 素材在 analysis/，快照只收项目根内 PPT＋出厂 docx；
  // 绑定头 artifacts 与 S5 artifactBindingsOf 同口径（渲染源稿绝对路径正斜杠居首）。
  put(join(runDir, "中间稿", "审计发现.md"), "# 审计发现\nISS-1 保证金差异，按获准事实出具。详情见问题底稿 FD-1。\n");
  put(join(root, "analysis", "PPT汇报内容.md"), "# 汇报\nISS-1 保证金差异。\n");
  const reportFiles = ["analysis/PPT汇报内容.md", "deliverables/审计发现.docx"];
  const snap = await captureArtifactSnapshot({ projectRoot: root, files: reportFiles, sourceRevision: tag, inputBindings: reportInputs });
  json(join(runDir, "s5-report.json"), { reportRevision: tag, baseTag: tag, contentRev: 0, packages: { "PKG-ISS-1": 1 }, inputSetHash: computeInputSetHash(reportInputs), snapshotHash: snap.snapshotHash, layoutState: "unverified" });
  const draftFile = join(runDir, "中间稿", "审计发现.md");
  const header = { reviewPolicyHash: reviewPolicyHashOf(), inputSetHash: computeInputSetHash(reportInputs), packageBindings: packages, artifacts: [{ file: draftFile.replace(/\\/g, "/"), sha256: sha(readFileSync(draftFile)) }, ...reportFiles.map((file) => ({ file, sha256: sha(readFileSync(join(root, file))) }))], issueIds: ["ISS-1"], sections: REPORT_SECTIONS };
  bindTask(`flow2-s5:verify:${tag}:${sha(JSON.stringify(header)).slice(0, 8)}`, "verifier", `【绑定头】\n${JSON.stringify(header)}`, JSON.stringify({ schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash, coverage: { inputSetHash: header.inputSetHash, packageBindings: packages, artifacts: header.artifacts, issueIds: header.issueIds, sections: REPORT_SECTIONS }, checks: [] }), join(runDir, "flow2-s5-snaps", "verify.json"));
  const tg1 = syntheticConfirm(runDir, { stage: "S2", g: "G1", matter: `方案批准｜S2方案批:12345678｜snap:${s2Snap.snapshotHash}`, approver: "仅隔离夹具" });
  const tg4 = syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `获准问题｜${tag}`, approver: "仅隔离夹具" });
  const tg5 = syntheticConfirm(runDir, { stage: "S5", g: "G5", matter: `报告批准｜${tag}｜snap:${snap.snapshotHash}`, approver: "仅隔离夹具" });
  const tg6 = syntheticConfirm(runDir, { stage: "S5", g: "G6", matter: "报告沟通完成确认", approver: "仅隔离夹具", bindings: { reportRevision: tag, g5Decision: "FIX-G5" } });
  const decisions = [
    { d: "FIX-G1", stage: "S2", gate: "G1", matter: `方案批准｜S2方案批:12345678｜snap:${s2Snap.snapshotHash}`, at: "2026-11-21T00:00:00Z", trustedRef: tg1.trustedRef },
    { d: "FIX-G4", stage: "S4", gate: "G4", matter: `获准问题｜${tag}`, at: "2026-11-22T01:00:00Z", trustedRef: tg4.trustedRef },
    { d: "FIX-G5", stage: "S5", gate: "G5", matter: `报告批准｜${tag}｜snap:${snap.snapshotHash}`, at: "2026-11-22T02:00:00Z", trustedRef: tg5.trustedRef },
    { d: "FIX-G6", stage: "S5", gate: "G6", matter: "报告沟通完成确认", at: "2026-11-22T03:00:00Z", trustedRef: tg6.trustedRef, bindings: { reportRevision: tag, g5Decision: "FIX-G5" } },
  ].map((d) => ({ ...d, channel: "human", flowVersion: "flow-v2", type: "confirm", approver: "仅隔离夹具", text: "仅夹具确认通过" }));
  put(join(runDir, "盲测_decisions.jsonl"), decisions.map(JSON.stringify).join("\n") + "\n");
  const prompts = [];
  const deps = {
    openRun: async (_dir, opts) => ({ runDir, cwd: opts.cwd, close: async () => {} }),
    dispatch: async (_run, _agent, input) => { prompts.push(input); return { status: "done", conversationId: "fake-delivery", answer: input.includes("底稿导读") ? "# 底稿导读\n\n逐问题查阅 ISS-1 保证金差异和全量数据页。来源为台账，方法为逐笔核算。\n" : human }; },
    answerText: async (_run, settled) => settled.answer,
    spawnPy: async (_script, args) => { put(args[1], readFileSync(args[0])); return { code: 0 }; },
    inspectOffice: async () => ({ ok: true }),
  };
  return { argv: ["--project-root", root, "--run-dir", runDir, "--out-dir", join(root, "交付")], deps, prompts };
}

test("生产S3 → 真实delivery消费：完整冻结fp兼容，源件篡改后拒绝而不后台补hash", async (t) => {
  const fx = fixture(t);
  await fx.drive([check()]);
  const pipeline = await deliveryFixture(fx);
  const fragmentPath = join(fx.root, "issues", "frag-ISS-1.json"), frozen = readFileSync(fragmentPath);
  put(join(fx.root, SOURCE), CONTENT + "批准后源件篡改\n");
  await assert.rejects(() => runFlow2Delivery(pipeline.argv, pipeline.deps), /证据.*绑定|证据.*变化|证据.*失配/);
  assert.deepEqual(readFileSync(fragmentPath), frozen);
  put(join(fx.root, SOURCE), CONTENT);
  const r = await runFlow2Delivery(pipeline.argv, pipeline.deps);
  assert.equal(r.ok, true);
  assert.ok(pipeline.prompts.some((s) => s.includes("尾部完整证据锚点") && s.includes(sha(Buffer.from(CONTENT)))), "消费实测源全文及S3冻结指纹");
});

test("refuted/insufficient照常留痕，不把引擎引用强制改造成源文件", async (t) => {
  const fx = fixture(t);
  const r = await fx.drive([
    check({ conclusion: "refuted", evidence: [{ file: "engine:zero-match" }], exclusion: "全量逐笔对平", searchScope: "全期全部凭证" }),
    check({ checkId: "P001-C2", conclusion: "insufficient", evidence: [], gap: { 资料名: "供应商询证函回函", 缺什么: "未回函", 找谁要: "被审计单位" } }),
  ]);
  assert.equal(r.refuted, 1); assert.equal(r.insufficient, 1);
  assert.equal(ip.readPackages(fx.runDir).issues.size, 0);
  assert.deepEqual(readChecks(fx.runDir).get("P001|P001-C1").evidence, [{ file: "engine:zero-match" }]);
});
