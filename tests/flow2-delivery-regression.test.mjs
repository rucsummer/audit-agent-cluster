// 交付 runner 回归只注入假 host；批准是隔离夹具数据，不调用人工确认或真实审计。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { runFlow2Delivery } from "../scripts/flow2-delivery.mjs";
import { appendCheck } from "../scripts/flow2-s3.mjs";
import { acquire, readLease, stop } from "../src/control.mjs";
import { assertControlContext } from "../src/control-context.mjs";
import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs";
import { syntheticConfirm } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { computeInputSetHash, REPORT_SECTIONS, reviewPolicyHashOf } from "../src/report-review-contract.mjs";
import { submitJob, transitionJob, markConsumed, listJobs } from "../src/job-ledger.mjs";
import { spawnPyCapture } from "../src/py-spawn.mjs";

const base = fileURLToPath(new URL(".", import.meta.url));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const put = (file, text) => { mkdirSync(resolve(file, ".."), { recursive: true }); writeFileSync(file, text); };
const json = (file, obj) => put(file, JSON.stringify(obj));
const human = (no) => no === "06" ? "# 核查底稿导读\n\n逐问题查阅 ISS-1 与 ISS-2 的核对明细和全量数据页。作用是核对保证金，来源为本期台账，方法为逐笔核算。\n" : no === "06附" ? "# 问题底稿导读\n\nFD-1 与 FD-2 支撑审计发现，证据汇总含影像定值与独立重算，开头一行注明并归来源核查底稿。\n" : `## 读我\n本期台账核查已完成，两项问题分别保留原问题号与对应证据。\n\n## 明细\n|序号|问题|事实与依据|批准与证据定位|\n|---|---|---|---|\n|ISS-1|保证金差异|本期少记100元。依据合同应留保证金。建议核对补记。|H-FIX-G4；台账第一行|\n|ISS-2|保证金差异|本期少记200元。依据合同应留保证金。建议核对补记。|H-FIX-G4；台账第二行|\n`;

async function fixture(t, { realOffice = false, nativeContract = false, evidenceFile = false, unapprovedCheck = false, v3Material = false, nestedPapers = false, clueNamespace = false } = {}) {
  const dir = mkdtempSync(join(base, ".delivery-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "项目"), runDir = join(dir, "run"), out = join(dir, "交付");
  mkdirSync(root); mkdirSync(runDir);
  const brief = "被审计单位：甲公司\n审计范围：管理链条＝采购→结算。\n审计期间：2024-01-01 至 2024-12-31\n" + "完整项目事实，禁止截断。\n".repeat(12) + "末尾事实：尾部完整锚点。\n";
  put(join(root, "project_profile", "project_brief.md"), brief);
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  const mats = { version: 1, nextSeq: 2, history: [], items: [{ itemId: "M-1", name: "本期保证金台账", status: "已分析", source: "本期资料", summary: "台账全量事实锚点", note: "原件第一至二行", links: { programs: ["P01"], issues: [] }, receipts: { read: [], analyzed: [] } }] };
  json(join(root, "资料清单", "主清单.json"), mats);
  const programs = [{ id: "P01", 事项名称: "保证金核对", 核查步骤: "全量步骤锚点" }], units = [{ unitId: "U01" }];
  json(join(root, "deliverables", "programs.json"), { programs });
  json(join(root, "deliverables", "units.json"), { units });
  // 本线 S2：md 渲染源稿在 runDir 中间稿（不进交付目录），json 账在项目根 deliverables
  put(join(runDir, "中间稿", "审计方案.md"), "# 审计方案\n本期保证金按合同逐笔核对，保留全部证据。执行明细见附表（方案附表.xlsx·T13）。\n");
  put(join(runDir, "中间稿", "附表.md"), human("02附"));
  for (const domain of ["采购", "结算"]) json(join(root, "analysis", "s2-domains", `${domain}.json`), { 程序候选: programs });
  json(join(root, "analysis", "s2-domain-plan.json"), { auditType: { 类型: "采购专项", 判断依据: "夹具" }, domains: ["采购", "结算"].map((域名) => ({ 域名, 覆盖业务环节: "夹具", 风险依据: "夹具", 分域理由: "夹具" })) });
  appendCheck(runDir, { programId: "P01", checkId: "P01-C1", conclusion: "confirmed", facts: "核查完整事实锚点", evidence: [{ file: "本期台账", loc: "第一行" }] });
  if (unapprovedCheck) appendCheck(runDir, { programId: "P01", checkId: "P01-C999", issueId: "ISS-999", conclusion: "suspect", facts: "未获准禁止锚点" });
  const evidenceRel = "evidence/本期保证金台账.md";
  if (evidenceFile) put(join(root, evidenceRel), "# 保证金台账\n完整证据原文锚点，第一行100元，第二行200元。\n");
  const wps = [1, 2].map((n) => nestedPapers ? `analysis/底稿/ISS-${n}/数据页/底稿_ISS-${n}_保证金.xlsx` : `analysis/底稿/底稿_ISS-${n}_保证金.xlsx`);
  const fdFiles = [1, 2].map((n) => `analysis/问题底稿/问题底稿_FD-${n}_保证金.xlsx`); // 交付 redesign：FD 问题底稿
  const officeFiles = ["deliverables/审计通知书.docx", "deliverables/审计方案.docx", "deliverables/方案附表.xlsx", "deliverables/审计程序明细.xlsx", "deliverables/审计发现.docx", ...wps, ...fdFiles];
  for (const f of officeFiles) put(join(root, f), `仅路径夹具：${f}，不证明 Office 可读性`);
  if (realOffice) {
    const py = "import sys,os;from docx import Document;from openpyxl import Workbook;root=sys.argv[1]\nfor rel in sys.argv[2:]:\n p=os.path.join(root,rel)\n if rel.endswith('.docx'):\n  d=Document();d.add_paragraph('审计方案与报告 ISS-1 ISS-2 保证金100元200元');d.save(p)\n else:\n  w=Workbook();w.active.title='核对明细';w.active.append(['来源：本期台账；方法：核对保证金']);w.create_sheet('全量明细').append(['保证金',100,200]);w.save(p)";
    const r = await spawnPyCapture("-c", [py, root, ...officeFiles], { cwd: root });
    assert.equal(r.code, 0, r.text);
  }
  const sourceRels = ["中间稿/审计方案.md", "中间稿/附表.md", "deliverables/programs.json", "deliverables/units.json"];
  const outputRels = ["deliverables/审计方案.docx", "deliverables/方案附表.xlsx", "deliverables/审计程序明细.xlsx"];
  const savedPath = (f) => nativeContract ? f.replaceAll("/", "\\") : f;
  const sourceBytes = (f) => readFileSync(join(f.startsWith("中间稿/") ? runDir : root, f));
  json(join(runDir, "flow2-s2-render-state.json"), { sources: Object.fromEntries(sourceRels.map((f) => [savedPath(f), sha(sourceBytes(f))])), outputs: Object.fromEntries(outputRels.map((f) => [savedPath(f), sha(readFileSync(join(root, f)))])) });
  submitJob(runDir, { jobId: "flow2-s2:plan:12345678", agent: "plan-writer", input: "假派发方案" });
  transitionJob(runDir, "flow2-s2:plan:12345678", "done", { receipt: { gate: "dispatch", status: "done" } });
  // 与 flow2-s2.s2InputBindings 同口径：分域研判文件本身也进 G1 批准绑定
  const s2Inputs = { facts: { 被审计单位: "甲公司", 审计范围: "管理链条＝采购→结算。", 审计期间: "2024-01-01 至 2024-12-31" }, materials: [{ itemId: "M-1", source: "本期资料", summary: "台账全量事实锚点" }], domains: ["采购", "结算"].map((n) => ({ file: `analysis/s2-domains/${n}.json`, sha256: sha(readFileSync(join(root, "analysis", "s2-domains", `${n}.json`))) })).sort((a, b) => a.file < b.file ? -1 : 1), domainPlan: { domains: ["采购", "结算"], sha256: sha(readFileSync(join(root, "analysis", "s2-domain-plan.json"))) }, programs: [{ id: "P01", 事项名称: "保证金核对" }], units: ["U01"] };
  const s2Snap = await captureArtifactSnapshot({ projectRoot: root, files: [...outputRels, "deliverables/programs.json"], sourceRevision: "S2方案批:12345678", inputBindings: s2Inputs });
  // R1：夹具批准经正规合成可信入口（trustedRef 真实可核验）；决定号保留夹具稳定号供锚点断言
  const tag = sha("PKG-ISS-1:v1/p1|PKG-ISS-2:v1/p1").slice(0, 12).toUpperCase();
  const tg1 = syntheticConfirm(runDir, { stage: "S2", g: "G1", matter: `方案批准｜S2方案批:12345678｜snap:${s2Snap.snapshotHash}`, approver: "仅夹具" });
  const tg4 = syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `获准问题｜${tag}`, approver: "仅夹具" });
  const records = [], packages = [];
  for (const n of [1, 2, 999]) {
    const issueId = `ISS-${n}`;
    const fragment = { subject: n === 999 ? "未获准禁止锚点" : "保证金", facts: n === 999 ? "未获准禁止锚点" : "完整白描事实。".repeat(32) + `末尾问题锚点${n}`, periodStart: "2024-01-01", periodEnd: "2024-12-31", ...(clueNamespace ? { sourceClues: [`ISS-P01-C${n}`] } : {}), evidence: [{ file: evidenceFile ? evidenceRel : "本期台账", ...(evidenceFile ? { fp: sha(readFileSync(join(root, evidenceRel))) } : {}), location: `第${n}行` }] };
    const issue = { issueId, issueRevision: 1, factsFp: sha(JSON.stringify(fragment)).slice(0, 16), packageId: `PKG-${issueId}`, fragment, seq: n };
    const pkg = { packageId: issue.packageId, issueId, issueRevision: 1, packageRevision: 1, state: n === 999 ? "待编制" : "人工已审改", listRows: [{ rowId: `L-${issueId}`, fp: "row", issueRevision: 1 }], workingPapers: n === 999 ? [] : [{ wpId: `WP-${issueId}`, file: wps[n - 1], fp: sha(readFileSync(join(root, wps[n - 1]))), issueRevision: 1 }], evidenceFps: ["台账"], receipts: { verifier: [{ ok: true, issueRevision: 1, packageRevision: 1 }], qa: [{ ok: true, issueRevision: 1, packageRevision: 1 }] }, approvals: n === 999 ? [] : [{ d: "H-FIX-G4", issueRevision: 1, packageRevision: 1, at: "2026-11-22T00:00:00Z" }], invalidApprovals: [], zeroIssues: false };
    records.push({ op: "issue", issue }, { op: "package", pkg });
    if (n !== 999) packages.push({ issueId, issueRevision: 1, packageId: pkg.packageId, packageRevision: 1, factsFp: issue.factsFp, packVersionId: null, approvalRef: "H-FIX-G4" });
  }
  put(join(runDir, "issue-packages.jsonl"), records.map(JSON.stringify).join("\n") + "\n");
  const wpJobId = "flow2-s4:wp:P01:fixture";
  submitJob(runDir, { jobId: wpJobId, agent: "working-paper-writer", input: "ISS-1（v1） ISS-2（v1）" });
  const wpText = JSON.stringify({ done: true, wps: wps.map((file, i) => ({ issueId: `ISS-${i + 1}`, wpId: `WP-ISS-${i + 1}`, file })) });
  const wpSnapshot = join(runDir, "flow2-s4-snaps", "wp-fixture.json"); put(wpSnapshot, wpText);
  markConsumed(runDir, wpJobId, { attemptId: 1, resultRef: wpSnapshot, resultHash: sha(wpText) });
  // 交付 redesign：并归结构＋FD 问题底稿编制回执（实测绑定，同 wpJob 口径）
  const structure = { version: 1, groups: [{ aspect: "保证金管理", findings: [1, 2].map((n) => ({ fdId: `FD-${n}`, title: `ISS-${n} 保证金差异`, narrative: `ISS-${n} 本期少记保证金，账面记录与合同约定存在差异，差异值与负面影响见问题底稿证据汇总。`, sourceIssues: [`ISS-${n}`], fp: sha(readFileSync(join(root, fdFiles[n - 1]))) })) }] };
  json(join(root, "analysis", "审计发现结构.json"), structure);
  const fdJobId = "flow2-s4:fdwp:g0:fixture";
  submitJob(runDir, { jobId: fdJobId, agent: "working-paper-writer", input: "FD-1 FD-2 问题底稿编制" });
  const fdText = JSON.stringify({ done: true, fdPapers: fdFiles.map((file, i) => ({ fdId: `FD-${i + 1}`, file })) });
  const fdSnapshot = join(runDir, "flow2-s4-snaps", "fdwp-fixture.json"); put(fdSnapshot, fdText);
  markConsumed(runDir, fdJobId, { attemptId: 1, resultRef: fdSnapshot, resultHash: sha(fdText) });
  // 本线架构：报告源稿在 runDir 中间稿（md 不进交付目录），PPT 素材在 analysis/，出厂件只有 docx
  mkdirSync(join(runDir, "中间稿"), { recursive: true });
  put(join(runDir, "中间稿", "审计发现.md"), "# 审计发现\nISS-1 与 ISS-2 保证金差异，按获准事实出具。详情见问题底稿 FD-1、FD-2。\n");
  put(join(root, "analysis", "PPT汇报内容.md"), "# 汇报\nISS-1 与 ISS-2 保证金差异。\n");
  const manifestPath = join(root, "materials", "SUS-1", ".versions", "MP-1", "manifest.json"), detailPath = join(root, "materials", "SUS-1", ".versions", "MP-1", "detail.jsonl");
  if (v3Material) {
    json(manifestPath, { materialKey: "SUS-1", conclusion: "冻结素材完整锚点" });
    put(detailPath, '{"金额":100,"说明":"全量冻结数据锚点"}\n');
    for (const p of packages) p.packVersionId = "MP-1";
    json(join(runDir, "issue-base-v3.json"), { schemaVersion: 1, commitSeq: 0, issues: records.filter((r) => r.issue).map((r) => r.issue), packages: records.filter((r) => r.pkg).map((r) => r.pkg), defects: [], materialBindings: packages.map((p) => ({ issueId: p.issueId, bindings: [{ issueId: p.issueId, issueRevision: 1, packVersionId: "MP-1", materialKey: "SUS-1", manifestPath, detailPath, sourceHashes: [sha(readFileSync(manifestPath)), sha(readFileSync(detailPath))] }] })) });
  }
  const reportInputs = { projectId: "项目", runId: "run", subject: "项目", periodStart: "2024-01-01", periodEnd: "2024-12-31", commitSeq: v3Material ? 0 : null, findingsFp: sha(readFileSync(join(root, "analysis", "审计发现结构.json"))), packages };
  // 固定手工核算的批次标签（tag 已在 packages 前计算——R1 批准绑定需要先有标签）。
  const reportFiles = ["analysis/PPT汇报内容.md", "deliverables/审计发现.docx"];
  const snapshot = await captureArtifactSnapshot({ projectRoot: root, files: reportFiles, sourceRevision: tag, inputBindings: reportInputs });
  const tg5 = syntheticConfirm(runDir, { stage: "S5", g: "G5", matter: `报告批准｜${tag}｜snap:${snapshot.snapshotHash}`, approver: "仅夹具" });
  const tg6 = syntheticConfirm(runDir, { stage: "S5", g: "G6", matter: "报告沟通完成确认", approver: "仅夹具", bindings: { reportRevision: tag, g5Decision: "H-FIX-G5" } });
  json(join(runDir, "s5-report.json"), { reportRevision: tag, baseTag: tag, contentRev: 0, packages: { "PKG-ISS-1": 1, "PKG-ISS-2": 1 }, inputSetHash: computeInputSetHash(reportInputs), snapshotHash: snapshot.snapshotHash, layoutState: "unverified" });
  // 绑定头顺序与 S5 artifactBindingsOf 一致：渲染源稿（runDir 中间稿绝对路径，正斜杠）→ PPT 素材 → 出厂 docx
  const draftFile = join(runDir, "中间稿", "审计发现.md");
  const header = { reviewPolicyHash: reviewPolicyHashOf(), inputSetHash: computeInputSetHash(reportInputs), packageBindings: packages, artifacts: [{ file: draftFile.replace(/\\/g, "/"), sha256: sha(readFileSync(draftFile)) }, ...reportFiles.map((file) => ({ file, sha256: sha(readFileSync(join(root, file))) }))], issueIds: ["ISS-1", "ISS-2"], sections: REPORT_SECTIONS };
  const vId = `flow2-s5:verify:${tag}:${sha(JSON.stringify(header)).slice(0, 8)}`;
  const vText = JSON.stringify({ schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash, coverage: { inputSetHash: header.inputSetHash, packageBindings: packages, artifacts: header.artifacts, issueIds: header.issueIds, sections: REPORT_SECTIONS }, checks: [] });
  submitJob(runDir, { jobId: vId, agent: "verifier", input: `【绑定头】\n${JSON.stringify(header)}` });
  const vSnapshot = join(runDir, "flow2-s5-snaps", `verify-${tag}.json`); put(vSnapshot, vText);
  markConsumed(runDir, vId, { attemptId: 1, resultRef: vSnapshot, resultHash: sha(vText) });
  const decisions = [
    { d: "H-FIX-G1", stage: "S2", gate: "G1", matter: `方案批准｜S2方案批:12345678｜snap:${s2Snap.snapshotHash}`, at: "2026-11-21T00:00:00Z", trustedRef: tg1.trustedRef },
    { d: "H-FIX-G4", stage: "S4", gate: "G4", matter: `获准问题｜${tag}`, at: "2026-11-22T00:00:00Z", trustedRef: tg4.trustedRef },
    { d: "H-FIX-G5", stage: "S5", gate: "G5", matter: `报告批准｜${tag}｜snap:${snapshot.snapshotHash}`, at: "2026-11-22T01:00:00Z", trustedRef: tg5.trustedRef },
    { d: "H-FIX-G6", stage: "S5", gate: "G6", matter: "报告沟通完成确认", at: "2026-11-22T02:00:00Z", trustedRef: tg6.trustedRef, bindings: { reportRevision: tag, g5Decision: "H-FIX-G5" } },
  ].map((d) => ({ ...d, channel: "human", flowVersion: "flow-v2", type: "confirm", approver: "仅夹具", text: "夹具人工确认通过" }));
  const saveDecisions = () => put(join(runDir, "盲测_decisions.jsonl"), decisions.map(JSON.stringify).join("\n") + "\n"); saveDecisions();
  const calls = [], opens = [], closed = [];
  const deps = {
    openRun: async (dir, opts) => { opens.push(opts); return { cwd: opts.cwd, runDir: dir, close: async () => { closed.push(true); } }; },
    dispatch: async (run, agent, input, opts) => { calls.push({ run, agent, input, ...opts }); const no = /产出 (01|02附|03|04|05|06附|06)/.exec(input)?.[1] ?? (input.includes("底稿导读") ? "06" : "?"); return { status: "done", conversationId: "fake", answer: human(no) }; },
    answerText: async (run, settled) => settled.answer,
    spawnPy: async (script, args) => { put(args[1], readFileSync(args[0])); return { code: 0 }; },
    inspectOffice: async () => ({ ok: true }),
  };
  if (realOffice) { delete deps.spawnPy; delete deps.inspectOffice; }
  const argv = ["--project-root", root, "--run-dir", runDir, "--out-dir", out];
  return { root, runDir, out, argv, deps, calls, opens, closed, decisions, saveDecisions, tag, wps, evidenceRel, manifestPath, detailPath };
}

for (const kind of ["停止", "失权", "flow-v1", "项目身份错配"]) test(`入口${kind}不打开 host 且释放项目锁`, async (t) => {
  const c = await fixture(t); const lease = readLease(c.runDir);
  if (kind === "停止") stop(c.runDir, "pi-main");
  if (kind === "失权") lease.holder = "other";
  if (kind === "flow-v1") lease.identity.flowVersion = "flow-v1";
  if (kind === "项目身份错配") lease.identity.projectRoot = join(c.root, "other");
  if (kind !== "停止") json(join(c.runDir, "control.json"), lease);
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /停止|持有|调度|flow-v2|项目/);
  assert.equal(c.opens.length, 0);
  assert.equal(existsSync(join(c.root, ".flow2-run.lock")), false);
});

test("openRun 早期失败也释放锁", async (t) => {
  const c = await fixture(t); c.deps.openRun = async () => { throw new Error("假 host 打开失败"); };
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /打开失败/);
  assert.equal(existsSync(join(c.root, ".flow2-run.lock")), false);
});

for (const g of ["G1", "G4", "G5", "G6"]) test(`缺 ${g} 当前批准/确认 fail-closed 不派发`, async (t) => {
  const c = await fixture(t); c.decisions.splice(c.decisions.findIndex((d) => d.gate === g), 1); c.saveDecisions();
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /批准|确认|获准|G[1456]/); // R1：缺 G4 时批准消费核验拒（无当前获准问题包）同为 fail-closed
  assert.equal(c.calls.length, 0); assert.equal(existsSync(join(c.root, ".flow2-run.lock")), false);
});

test("原生素材线索命名空间不是未获准问题号，05保留批准域内追溯", async (t) => {
  const c = await fixture(t, { clueNamespace: true, unapprovedCheck: true });
  await runFlow2Delivery(c.argv, c.deps);
  const prompt = c.calls.find((x) => x.input.includes("产出 05_"))?.input;
  assert.ok(prompt?.includes("ISS-P01-C1"), "保留获准问题的原生素材线索号，不删除追溯事实");
  assert.ok(!prompt.includes("ISS-999"), "真正未获准问题号仍隔离");
});

test("核查清单消费真实 S3 重放：证实后证否不再输入旧证实", async (t) => {
  const c = await fixture(t);
  appendCheck(c.runDir, { programId: "P01", checkId: "P01-C1", conclusion: "refuted", exclusion: "后续全量核对无异常锚点", searchScope: "全期全量台账" }, "supersede");
  await runFlow2Delivery(c.argv, c.deps);
  const prompt = c.calls.find((x) => x.input.includes("产出 03_"))?.input;
  assert.ok(prompt?.includes("后续全量核对无异常锚点"), "现行证否进入核查清单");
  assert.ok(!prompt.includes("核查完整事实锚点"), "被推翻的旧证实不进入现行核查清单输入");
  assert.equal(readFileSync(join(c.runDir, "s3-checks.jsonl"), "utf-8").trim().split(/\r?\n/).length, 2, "历史账只读保留两行");
});

test("核查源账损坏不能被重放的跳坏行逻辑掩盖", async (t) => {
  const c = await fixture(t);
  put(join(c.runDir, "s3-checks.jsonl"), readFileSync(join(c.runDir, "s3-checks.jsonl"), "utf-8") + "{坏尾行\n");
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /核查账 JSONL 损坏/);
  assert.equal(c.calls.length, 0);
});

test("完整同版事实入输入、未获准 issue 不进入05、两问题保留两份原底稿", async (t) => {
  const c = await fixture(t); const r = await runFlow2Delivery(c.argv, c.deps);
  assert.equal(r.ok, true); assert.equal(c.calls.length, 7, "01也必须AI重写，不复用旧资料清单；06附问题底稿导读同批");
  assertControlContext(c.opens[0].controlContext);
  assert.equal(c.calls[0].run.control.context, c.opens[0].controlContext);
  const p = c.calls.find((x) => x.input.includes("产出 05_"))?.input;
  for (const anchor of ["尾部完整锚点", "台账全量事实锚点", "全量步骤锚点", "核查完整事实锚点", "末尾问题锚点1", "末尾问题锚点2", "H-FIX-G4", "第1行"]) assert.ok(p?.includes(anchor), anchor);
  assert.ok(!p.includes("ISS-999") && !p.includes("未获准禁止锚点"));
  const papers = join(c.out, "06_核查底稿");
  for (const n of [1, 2]) assert.deepEqual(readFileSync(join(papers, `ISS-${n}`, `底稿_ISS-${n}_保证金.xlsx`)), readFileSync(join(c.root, c.wps[n - 1])));
  // 2026-11-24 裁定「底稿不要读我」：导读源件留在运行目录的出厂件里（可追溯），交付包 06 只收逐问题正式底稿
  assert.ok(!existsSync(join(papers, "00_读我.md")), "读我不进交付包");
  assert.deepEqual(readdirSync(papers).sort(), ["ISS-1", "ISS-2"], "交付包底稿件只有逐问题底稿");
  assert.equal(readdirSync(c.out).length, 11);
  // 交付 redesign：06附 问题底稿逐 FD 平铺进包，字节等于源件
  for (const n of [1, 2]) assert.deepEqual(readFileSync(join(c.out, "06附_问题底稿", `问题底稿_FD-${n}_保证金.xlsx`)), readFileSync(join(c.root, `analysis/问题底稿/问题底稿_FD-${n}_保证金.xlsx`)));
  // 出厂件 00/02附2 直收字节绑定（不重写）；方案正文引用的附表在包内实存，不悬空。
  assert.deepEqual(readFileSync(join(c.out, "00_审计通知书.docx")), readFileSync(join(c.root, "deliverables", "审计通知书.docx")));
  assert.deepEqual(readFileSync(join(c.out, "02附2_方案附表.xlsx")), readFileSync(join(c.root, "deliverables", "方案附表.xlsx")));
  assert.match(readFileSync(join(c.runDir, "中间稿", "审计方案.md"), "utf-8"), /方案附表\.xlsx·T13/);
  const r2 = await runFlow2Delivery(c.argv, c.deps); assert.equal(r2.ok, true); assert.equal(c.calls.length, 7, "同输入done零重派");
});

for (const kind of ["停止", "代次", "源账"]) test(`派发返回后${kind}变化拒绝落答案并close/release`, async (t) => {
  const c = await fixture(t), original = c.deps.dispatch;
  c.deps.dispatch = async (...args) => {
    const settled = await original(...args);
    if (kind === "停止") stop(c.runDir, "pi-main");
    if (kind === "代次") { const l = readLease(c.runDir); l.generation++; json(join(c.runDir, "control.json"), l); }
    if (kind === "源账") put(join(c.runDir, "s3-checks.jsonl"), '{"changed":true}\n');
    return settled;
  };
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /停止|代次|源|变化|变更/);
  const done = listJobs(c.runDir).filter((j) => j.jobId.startsWith("flow2-delivery:") && j.status === "done");
  assert.equal(done.length, 0); assert.equal(c.closed.length, 1); assert.equal(existsSync(join(c.root, ".flow2-run.lock")), false);
  assert.equal(existsSync(c.out), false);
});

for (const answer of ['{"done":true}', "", '```json\n{"done":true}\n```', '# 回执\n{"done":true}']) test(`JSON/空/机器回执不能作为人读正文：${JSON.stringify(answer)}`, async (t) => {
  const c = await fixture(t); c.deps.answerText = async () => answer;
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /正文|机器|空|JSON/i);
  assert.equal(existsSync(c.out), false); assert.equal(c.closed.length, 1);
});

test("done缓存字节篡改拒绝，不拿本地markdown代替任务绑定", async (t) => {
  const c = await fixture(t); await runFlow2Delivery(c.argv, c.deps);
  const job = listJobs(c.runDir).find((j) => j.jobId.startsWith("flow2-delivery:") && j.status === "done");
  const snap = job.receipts.findLast((r) => r.gate === "dispatch" && r.status === "done")?.snapshot ?? join(c.runDir, "flow2-delivery", "02附.md");
  put(snap, human("03") + "缓存篡改");
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /绑定|快照|失配|缓存/);
});

for (const rel of ["deliverables/programs.json", "deliverables/审计方案.docx", "deliverables/方案附表.xlsx", "deliverables/审计发现.docx", "analysis/底稿/底稿_ISS-1_保证金.xlsx", "analysis/问题底稿/问题底稿_FD-1_保证金.xlsx", "analysis/审计发现结构.json"]) test(`上游获准件字节变化拒绝：${rel}`, async (t) => {
  const c = await fixture(t); put(join(c.root, rel), readFileSync(join(c.root, rel), "utf-8") + "变化");
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /绑定|快照|失配|变|解析|损坏/); assert.equal(c.calls.length, 0);
});

// 本线 S2：方案/附表 md 源稿在 runDir 中间稿，分域研判件进 G1 批准绑定——任一换版，旧 G1 批准不得沿用。
for (const [base, rel] of [["runDir", "中间稿/审计方案.md"], ["runDir", "中间稿/附表.md"], ["root", "analysis/s2-domain-plan.json"]]) test(`S2 批准绑定件换版拒绝：${rel}`, async (t) => {
  const c = await fixture(t); put(join(c[base], rel), readFileSync(join(c[base], rel), "utf-8") + "变化");
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /S2 源稿\/账换版|缺 S2 当前 G1|S2 分域研判件/); assert.equal(c.calls.length, 0);
});

test("G6必须绑定当前报告且晚于G5，旧沟通不能收口", async (t) => {
  const c = await fixture(t); c.decisions.at(-1).matter = "报告沟通完成确认｜报告版本 OLD"; c.decisions.at(-1).bindings = { reportRevision: "OLD", g5Decision: "H-FIX-G5" }; c.saveDecisions(); // R1：精确绑定口径
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /G6|沟通|绑定/); assert.equal(c.calls.length, 0);
});

test("真实保存契约：S2 Windows路径键与S5原始文件顺序可还原", async (t) => {
  const c = await fixture(t, { nativeContract: true });
  assert.equal((await runFlow2Delivery(c.argv, c.deps)).ok, true);
});

test("真实保存契约：S5绑定头不是快照排序后的数组", async (t) => {
  const c = await fixture(t); assert.equal((await runFlow2Delivery(c.argv, c.deps)).ok, true);
});

test("真实证据原文与冻结素材全文进入输入", async (t) => {
  const c = await fixture(t, { evidenceFile: true, v3Material: true });
  await runFlow2Delivery(c.argv, c.deps);
  for (const anchor of ["完整证据原文锚点", "冻结素材完整锚点", "全量冻结数据锚点"]) assert.ok(c.calls[0].input.includes(anchor), anchor);
});

for (const what of ["证据", "manifest", "detail"]) test(`当前批准的${what}字节变化不可沿用旧批准`, async (t) => {
  const c = await fixture(t, { evidenceFile: true, v3Material: true });
  const f = what === "证据" ? join(c.root, c.evidenceRel) : what === "manifest" ? c.manifestPath : c.detailPath;
  put(f, readFileSync(f, "utf-8") + "换版");
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /证据|素材|版本|绑定|hash|篡改/i);
  assert.equal(c.calls.length, 0);
});

test("核查账里未批准issue仅供核查疑点，不进入05输入", async (t) => {
  const c = await fixture(t, { unapprovedCheck: true }); await runFlow2Delivery(c.argv, c.deps);
  const p = c.calls.find((x) => x.input.includes("产出 05_"))?.input;
  assert.ok(p && !p.includes("ISS-999") && !p.includes("未获准禁止锚点"));
  assert.ok(c.calls.find((x) => x.input.includes("产出 04_"))?.input.includes("未获准禁止锚点"));
});

test("逐问题原底稿的嵌套数据页目录不被压平", async (t) => {
  const c = await fixture(t, { nestedPapers: true }); await runFlow2Delivery(c.argv, c.deps);
  for (const n of [1, 2]) assert.deepEqual(readFileSync(join(c.out, "06_核查底稿", `ISS-${n}`, "数据页", `底稿_ISS-${n}_保证金.xlsx`)), readFileSync(join(c.root, c.wps[n - 1])));
});

test("close抛错仍释放项目锁", async (t) => {
  const c = await fixture(t), open = c.deps.openRun;
  c.deps.openRun = async (...a) => { const r = await open(...a); r.close = async () => { c.closed.push(true); throw new Error("假close失败"); }; return r; };
  c.deps.answerText = async () => "";
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /close失败/);
  assert.equal(c.closed.length, 1); assert.equal(existsSync(join(c.root, ".flow2-run.lock")), false);
});

for (const phase of ["读取答案", "渲染后"]) test(`${phase}来源变化拒绝打包并释放锁`, async (t) => {
  const c = await fixture(t);
  const mutate = () => put(join(c.runDir, "s3-checks.jsonl"), '{"changed":true}\n');
  if (phase === "读取答案") c.deps.answerText = async (run, settled) => { mutate(); return settled.answer; };
  else { const render = c.deps.spawnPy; c.deps.spawnPy = async (...a) => { const r = await render(...a); mutate(); return r; }; }
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /来源.*变化/);
  assert.equal(existsSync(c.out), false); assert.equal(c.closed.length, 1); assert.equal(existsSync(join(c.root, ".flow2-run.lock")), false);
});

test("S5当前报告新添开放阻断不被旧通过回执覆盖", async (t) => {
  const c = await fixture(t);
  put(join(c.runDir, "defects.jsonl"), JSON.stringify({ op: "defect", defect: { defectId: "DR-FIX", stage: "S5", objectId: `rpt:${c.tag}:batch`, status: "open", level: "P1", blocking: true } }) + "\n");
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /阻断|未决/); assert.equal(c.calls.length, 0);
});

test("S5完成账缺结果hash/快照绑定拒绝，不为旧账补造证明", async (t) => {
  const c = await fixture(t), job = listJobs(c.runDir).find((j) => j.jobId.startsWith("flow2-s5:verify:"));
  const rc = job.receipts.at(-1); delete rc.resultHash; delete rc.snapshotFp; delete rc.snapshot;
  put(join(c.runDir, "jobs.jsonl"), readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8") + JSON.stringify({ op: "job", job }) + "\n");
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /完成.*绑定|结果.*绑定|旧账/);
  assert.equal(c.opens.length, 0);
});

test("G6其他内容修订标签不能靠包含当前批次前缀通过", async (t) => {
  const c = await fixture(t); c.decisions.at(-1).matter = `报告沟通完成确认｜报告版本 ${c.tag}:c1`; c.decisions.at(-1).bindings = { reportRevision: `${c.tag}:c1`, g5Decision: "H-FIX-G5" }; c.saveDecisions(); // R1：前缀碰撞精确拒
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /G6|沟通/); assert.equal(c.opens.length, 0);
});

for (const what of ["已消费源稿", "较早Office"]) test(`最终打包前复核${what}，不能在后续派发中改写`, async (t) => {
  const c = await fixture(t), dispatch = c.deps.dispatch;
  c.deps.dispatch = async (...a) => {
    if (c.calls.length === 5) {
      const first = listJobs(c.runDir).find((j) => j.jobId.startsWith("flow2-delivery:") && j.status === "done");
      const f = what === "已消费源稿" ? first.resultRef : join(resolve(first.resultRef, ".."), "01_资料清单.xlsx");
      put(f, readFileSync(f, "utf-8") + "篡改");
    }
    return dispatch(...a);
  };
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /快照|绑定|出厂件.*变化/);
  assert.equal(existsSync(c.out), false); assert.equal(c.closed.length, 1);
});

test("真实 renderer 产物由 Office 库打开，导读和两份底稿数据页可读取（仍不验界面版式）", async (t) => {
  const c = await fixture(t, { realOffice: true }); const r = await runFlow2Delivery(c.argv, c.deps); assert.equal(r.ok, true);
  const py = "import sys,os;from docx import Document;from openpyxl import load_workbook;p=sys.argv[1];d=Document(os.path.join(p,'07_审计发现.docx'));assert 'ISS-1' in '\\n'.join(x.text for x in d.paragraphs)\nd=Document(os.path.join(p,'00_审计通知书.docx'));assert any(x.text.strip() for x in d.paragraphs)\nw=load_workbook(os.path.join(p,'02附2_方案附表.xlsx'));assert w.sheetnames and any(v is not None for s in w for r in s.values for v in r)\nfor n in ['01_资料清单.xlsx','02附_审计方案_程序清单.xlsx','03_核查清单.xlsx','04_疑点清单.xlsx','05_问题清单.xlsx']:\n w=load_workbook(os.path.join(p,n));assert w.sheetnames[0]=='读我';assert any('ISS-1' in str(v) for s in w for row in s.values for v in row)\nfor n in [1,2]:\n w=load_workbook(os.path.join(p,'06_核查底稿',f'ISS-{n}',f'底稿_ISS-{n}_保证金.xlsx'));assert '全量明细' in w.sheetnames;assert w['全量明细']['B1'].value==100\nfor n in [1,2]:\n w=load_workbook(os.path.join(p,'06附_问题底稿',f'问题底稿_FD-{n}_保证金.xlsx'));assert w.sheetnames and any(v is not None for s in w for r in s.values for v in r)\nprint('Office正文、导读、逐问题数据页可读')";
  const probe = await spawnPyCapture("-c", [py, c.out], { cwd: c.root }); assert.equal(probe.code, 0, probe.text); assert.match(probe.text, /数据页可读/);
});
test("00 通知书出厂件缺失 fail-closed，不派发不打包", async (t) => {
  const c = await fixture(t);
  rmSync(join(c.root, "deliverables", "审计通知书.docx"));
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /缺 S1 出厂件.*00_审计通知书\.docx/);
  assert.equal(c.calls.length, 0); assert.equal(existsSync(c.out), false);
  assert.equal(existsSync(join(c.root, ".flow2-run.lock")), false);
});

test("00 通知书运行中换版拒绝（出厂件字节绑定，同出厂件缓存校验逻辑）", async (t) => {
  const c = await fixture(t), dispatch = c.deps.dispatch;
  c.deps.dispatch = async (...a) => {
    put(join(c.root, "deliverables", "审计通知书.docx"), readFileSync(join(c.root, "deliverables", "审计通知书.docx"), "utf-8") + "换版");
    return dispatch(...a);
  };
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /来源字节变化|出厂件.*变化/);
  assert.equal(existsSync(c.out), false); assert.equal(c.closed.length, 1);
  assert.equal(existsSync(join(c.root, ".flow2-run.lock")), false);
});


function appendPostG1Material(c, { dated = true } = {}) {
  const path = join(c.root, "资料清单", "主清单.json");
  const book = JSON.parse(readFileSync(path, "utf-8"));
  const g1 = c.decisions.find((d) => d.stage === "S2" && d.gate === "G1");
  const at = new Date(Date.parse(g1.at) + 1000).toISOString();
  book.items.push({ itemId: "M-LATE", name: "补充银行回函", source: "S3补充资料", status: "已分析", summary: "新增回函用于S3追加核查，不属于原G1批准输入", links: { programs: ["P01"], issues: [] }, receipts: { analyzed: dated ? [{ at }] : [] } });
  json(path, book);
  return { path, book };
}

test("G1资料：批准后实际新增的资料不使未变方案批准失效", async (t) => {
  const c = await fixture(t); appendPostG1Material(c);
  const result = await runFlow2Delivery(c.argv, c.deps);
  assert.equal(result.ok, true); assert.ok(c.calls.length > 0);
});

test("G1资料：新增资料不能掩盖原批准输入内容的变化", async (t) => {
  const c = await fixture(t), { path, book } = appendPostG1Material(c);
  book.items[0].summary = "原批准输入的金额口径已变"; json(path, book);
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /G1|批准|绑定/);
  assert.equal(c.calls.length, 0);
});

test("G1资料：缺少时间证据的新条目不能推定已被排除于旧批准范围", async (t) => {
  const c = await fixture(t); appendPostG1Material(c, { dated: false });
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /G1|批准|绑定/);
  assert.equal(c.calls.length, 0);
});


test("G1资料：新增条目冒用旧资料号时拒绝，不能按时间切掉编号冲突", async (t) => {
  const c = await fixture(t), { path, book } = appendPostG1Material(c);
  book.items.at(-1).itemId = book.items[0].itemId; json(path, book);
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /G1|资料|编号|重复/);
  assert.equal(c.calls.length, 0);
});


test("G1资料：待收资料重号不能冒用原已分析条目", async (t) => {
  const c = await fixture(t), { path, book } = appendPostG1Material(c);
  Object.assign(book.items.at(-1), { itemId: book.items[0].itemId, status: "拟索取", receipts: { analyzed: [] } }); json(path, book);
  await assert.rejects(() => runFlow2Delivery(c.argv, c.deps), /G1|资料|编号|重复/);
  assert.equal(c.calls.length, 0);
});
