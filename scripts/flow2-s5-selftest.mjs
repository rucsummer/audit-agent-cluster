// flow-v2 S5 报告段 selftest（零模型：mkdtemp 夹具 + 假 host/假 dispatch + reviewDeliverable 间谍走真 review flow-v2 strict）
// 验收点覆盖：
//   §5.5 无 --report-order 只列获准包清单、不产报告；有指令也只消费「人工已审改」且批准绑定当前版本的包
//   E02  复核 fail 全进缺陷账（rpt: 作用域）+ 跨段归口带 deps 任务；上游换版再生后旧报告作废留痕、按新获准版本重出
//   E03  资料缺口 → materials-registry demand + 阻塞任务记解阻条件
//   G5   联合送审一次停点；审改翻内容版（contentRev），旧 G5 确认不命中新内容版
//   G6   沟通完成确认与批准分离：只认人工通道且时序在 G5 批准之后的确认账；runner 不自签
//   J15  报告内容与获准 packageRevision 绑定（prompt 断言批准账与版本）
// 运行：node scripts/flow2-s5-selftest.mjs
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "../tests/synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "../tests/review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { PY } from "../src/py-cmd.mjs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { runFlow2S5, approvedPackages, reportTagOf, s5ExitGate } from "./flow2-s5.mjs";
import { write疑点清单, whenXlsxIdle } from "../src/deliverables.mjs";
import { acquire, readLease } from "../src/control.mjs";
import { spawnSync } from "node:child_process";
import { humanConfirm, listDecisions } from "../src/gates.mjs";
import { listJobs } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import * as reg from "../src/materials-registry.mjs";
import { computeInputSetHash } from "../src/report-review-contract.mjs"; // C02 夹具：假 render 计算输入集合摘要
import { createHash } from "node:crypto";
const sha = (s) => createHash("sha256").update(s).digest("hex");

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "flow2-s5-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mkProject = (name) => { const root = join(t, name); mkdirSync(root, { recursive: true }); return root; };
const mkRun = (name, root) => {
  const runDir = join(t, `${name}-run`);
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  if (!r.ok) throw new Error(r.reason);
  return runDir;
};
/** 走完 S4 后半机制的获准包：入册→行+底稿→回执→可送审→人工批准 */
const mkApproved = (runDir, issueId) => {
  const r = ip.registerIssue(runDir, issueId, { facts: `白描事实：${issueId} 少记保证金`, evidence: [{ file: "evidence/a.xlsx", fp: `fp-${issueId}` }] });
  const pid = r.package.packageId;
  ip.attachListRow(runDir, pid, { rowId: `L-${issueId}`, fp: "row-1", issueRevision: 1 });
  ip.attachWorkingPaper(runDir, pid, { wpId: `WP-${issueId}`, file: `analysis/底稿/底稿_${issueId}_自测事项.xlsx`, fp: "wp-1", issueRevision: 1 });
  ip.recordReceipt(runDir, pid, { kind: "verifier", ok: true, fp: "v1", issueRevision: 1 });
  ip.recordReceipt(runDir, pid, { kind: "qa", ok: true, fp: "q1", issueRevision: 1 });
  ip.promoteToReviewable(runDir, pid);
  ip.recordHumanApproval(runDir, pid, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${`H-${issueId}PASS`}`, approver: "op" }).d, approver: "op" });
  seedFindings(readLease(runDir).identity.projectRoot, [issueId]); // 交付 redesign：S5 消费 S4 并归结构＋FD 问题底稿
  return pid;
};
// 交付 redesign 夹具：并归结构（每 ISS 一个子发现）＋逐 FD 问题底稿（首表含并归溯源行，真实 xlsx）
const seedFindings = (root, issueIds) => {
  mkdirSync(join(root, "analysis", "问题底稿"), { recursive: true });
  const structure = { version: 1, groups: [{ aspect: "自测管理方面", findings: issueIds.map((id, i) => ({ fdId: `FD-${i + 1}`, title: `${id} 少记保证金`, narrative: `${id} 少记保证金事实白描：账面记录与合同约定存在差异，差异值与负面影响见问题底稿证据汇总。`, sourceIssues: [id] })) }] };
  writeFileSync(join(root, "analysis", "审计发现结构.json"), JSON.stringify(structure, null, 2), "utf-8");
  const files = issueIds.map((id, i) => ({ path: join(root, "analysis", "问题底稿", `问题底稿_FD-${i + 1}_自测事项.xlsx`), trace: `本发现由核查底稿 ${id} 并归而来` }));
  const py = "import sys,json,openpyxl\nfor f in json.loads(sys.argv[1]):\n wb=openpyxl.Workbook();ws=wb.active;ws.title='发现概述';ws.append(['并归溯源']);ws.append([f['trace']]);wb.save(f['path'])";
  const r = spawnSync(PY.cmd, [...PY.args, "-c", py, JSON.stringify(files)], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`seedFindings xlsx 失败：${r.stderr}`);
};
const confirm = (runDir, g, matter, tag) => syntheticGateConfirm(runDir, { stage: "S5", g, matter: tag ? `${matter}｜批次 ${tag}` : matter, approver: "selftest-op" }); // R1：合成可信通道（G6 自动解析精确绑定）

const reviewCalls = [];
const mkDeps = (root, cfg = {}) => {
  const calls = { dispatch: [] };
  let verifyServed = 0; // fail 回执只出一次：返工/重出后代表出具方已重签（同 S4 夹具口径）
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    calls.dispatch.push({ agent, requestId: rid, prompt });
    // S5 分节撰写（2026-11-25 起整篇 flow2-s5:draft: 派发退役，照 tests/c11-e2e-dispatch.mjs / tests/s5-final-report-v3.test.mjs 模式）：
    // 交付 redesign：审计发现由 runner 机械装配自 S4 并归结构（runDir/中间稿/审计发现.md 作 docx 渲染源稿）；
    // ppt 落 analysis/PPT汇报内容.md（内部素材）；deliverables 只出 docx（fake render 产出）
    // 交付 redesign：审计发现＝S4 并归结构机械装配（无逐节派发）；G5 审改走 flow2-s5:rev 修订派发。
    if (rid.startsWith("flow2-s5:rev:")) {
      const draftFile = join(run.runDir, "中间稿", "审计发现.md");
      const md = readFileSync(draftFile, "utf-8");
      writeFileSync(draftFile, md + "\n（G5 审改已按意见收敛措辞，事实与数字未动。）\n", "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ rev: "审计发现.md", done: true }) };
    }
    if (rid.startsWith("flow2-s5:ppt:")) {
      mkdirSync(join(root, "analysis"), { recursive: true });
      writeFileSync(join(root, "analysis", "PPT汇报内容.md"),
        `# PPT 汇报内容\n\n## 发现概览\n\n- ISS-1 少记保证金：事实白描 + 证据引用。\n`, "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ ppt: "analysis/PPT汇报内容.md", done: true }) };
    }
    if (rid.startsWith("flow2-s5:verify:")) {
      verifyServed++;
      const fails = verifyServed === 1 ? (cfg.verifyFails ?? []) : [];
      // C02 契约：回显 prompt 绑定头（真实 verifier 逐项核现值后回显；此处夹具按头原样回显）
      const lines = String(prompt).split("\n");
      const headerLine = lines.find((l) => l.startsWith('{"reviewPolicyHash"'));
      const header = JSON.parse(headerLine);
      const tagLine = lines.find((l) => l.startsWith("报告版本："));
      const receipt = {
        schemaVersion: 3, done: true, reportRevision: tagLine.slice("报告版本：".length).trim(), reviewPolicyHash: header.reviewPolicyHash,
        coverage: { inputSetHash: header.inputSetHash, packageBindings: header.packageBindings, artifacts: header.artifacts, issueIds: header.issueIds, sections: header.sections },
        checks: fails,
      };
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify(receipt) };
    }
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  const fakeOpen = async (runDir, opts = {}) => ({
    ctx: {}, cwd: opts.cwd, runDir, control: undefined,
    root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } },
    close: async () => {},
  });
  const reviewSpy = async (run, opts) => { reviewCalls.push({ stage: opts.stage, g: opts.g }); return realReview(run, opts); };
  // C02：假 render/inspect（调度单测组）——fake docx 含源稿文本，锚点机检可走；真实渲染组在 tests/s5-final-report-v3.test.mjs
  const fakeRenderReport = async ({ projectRoot, sourceFile, outputFile, reportInputs }) => {
    mkdirSync(dirname(outputFile), { recursive: true }); // 出厂目录由渲染方保证（原 draft 分支顺手建目录的职责随分节化移到此处）
    const src = readFileSync(sourceFile, "utf-8");
    writeFileSync(outputFile, `FAKE-DOCX\n${src}`, "utf-8");
    return { file: outputFile, sourceHash: sha(readFileSync(sourceFile)), inputSetHash: computeInputSetHash(reportInputs) };
  };
  const fakeInspectReport = async ({ file, expectContentContains = [] }) => {
    const text = existsSync(file) ? readFileSync(file, "utf-8") : "";
    const missing = expectContentContains.filter((a) => a && !text.includes(a));
    return { contentPassed: missing.length === 0, layoutState: missing.length ? "failed" : "unverified", issues: missing.map((m) => `缺锚点 ${m}`) };
  };
  return { deps: { openRun: fakeOpen, dispatch: fakeDispatch, answerText: async (r, s) => s.answer ?? "", reviewDeliverable: reviewSpy, now: () => Date.now(), renderReport: fakeRenderReport, inspectReport: fakeInspectReport }, calls };
};
const dispatchCount = (calls, pred) => calls.dispatch.filter((d) => pred(d.requestId)).length;
// C02：G5 人工确认的 matter 须含出厂件快照标签（批次+snapshotHash；C01 绑定口径）
const snapTagOf = (runDir, pid) => { const s = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8")); return `${reportTagOf(runDir, [pid], s.contentRev ?? 0)}｜snap:${s.snapshotHash}`; };

// ══════════ 夹具 A：无指令只列清单不产报告（§5.5）══════════
{
  console.log("夹具 A：无 --report-order 不产报告");
  const root = mkProject("A");
  const runDir = mkRun("A", root);
  const pid = mkApproved(runDir, "ISS-1");
  const { deps, calls } = mkDeps(root);
  const r = await runFlow2S5(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("listedOnly 返回获准包清单", r.listedOnly === true && r.approved.length === 1 && r.approved[0].packageId === pid && r.approved[0].packageRevision === 1 && r.approved[0].approval === ip.currentApproval(runDir, pid).d);
  ok("不产报告（中间稿/PPT 均不存在）", !existsSync(join(runDir, "中间稿", "审计发现.md")) && !existsSync(join(root, "analysis", "PPT汇报内容.md")));
  ok("零派发（查看草稿不出报告）", calls.dispatch.length === 0);
  ok("报告版本状态未建", !existsSync(join(runDir, "s5-report.json")));
}

// ══════════ 夹具 B：状态不够/版本不符 → 拒 ══════════
{
  console.log("夹具 B：非获准包拒出报告");
  const root = mkProject("B");
  const runDir = mkRun("B", root);
  const r0 = ip.registerIssue(runDir, "ISS-1", { facts: "x", evidence: [] });
  ip.attachListRow(runDir, r0.package.packageId, { rowId: "L-ISS-1", fp: "a", issueRevision: 1 });
  ip.attachWorkingPaper(runDir, r0.package.packageId, { wpId: "WP-ISS-1", file: "analysis/底稿/底稿_ISS-1_自测事项.xlsx", fp: "b", issueRevision: 1 });
  ip.recordReceipt(runDir, r0.package.packageId, { kind: "verifier", ok: true, fp: "v", issueRevision: 1 });
  ip.recordReceipt(runDir, r0.package.packageId, { kind: "qa", ok: true, fp: "q", issueRevision: 1 });
  ip.promoteToReviewable(runDir, r0.package.packageId); // 可送审但未经人工批准
  const { deps } = mkDeps(root);
  let err = null;
  await runFlow2S5(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "出报告"], deps).catch((e) => { err = e; });
  ok("可送审（未人工已审改）→ 拒", err && err.code === "REJECTED" && /无「人工已审改」/.test(err.message));
  // 批准后换版 → 旧批准失效 → 也算状态不够
  ip.recordHumanApproval(runDir, r0.package.packageId, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-TMP1"}`, approver: "op" }).d, approver: "op" });
  ip.bumpIssueRevision(runDir, "ISS-1", { reason: "人改金额" }); // 批准清空、回编制
  let err2 = null;
  await runFlow2S5(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "出报告"], deps).catch((e) => { err2 = e; });
  ok("换版后旧批准不放行 → 拒（E05/J15）", err2 && /无「人工已审改」/.test(err2.message) && approvedPackages(runDir).length === 0);
}

// ══════════ 夹具 C：全链路（起草→复核→G5 一次停点→人工确认→G6 分离）══════════
{
  console.log("夹具 C：全链路与 G5/G6 分离");
  const root = mkProject("C");
  const runDir = mkRun("C", root);
  const pid = mkApproved(runDir, "ISS-1");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "按获准问题出具专项审计报告"];
  const { deps, calls } = mkDeps(root);
  const g5Before = reviewCalls.filter((c) => c.g === "G5").length;
  const r1 = await runFlow2S5(argv, deps);
  ok("机械装配一轮（零逐节派发+PPT）+复核一次后 G5 停线", dispatchCount(calls, (r) => r.startsWith("flow2-s5:sec:")) === 0 && dispatchCount(calls, (r) => r.startsWith("flow2-s5:ppt:")) === 1 && dispatchCount(calls, (r) => r.startsWith("flow2-s5:verify:")) === 1 && r1.review?.awaitingClearance === true);
  ok("G5 停点一次", reviewCalls.filter((c) => c.g === "G5").length === g5Before + 1);
  ok("审计发现中间稿+PPT 落盘", existsSync(join(runDir, "中间稿", "审计发现.md")) && existsSync(join(root, "analysis", "PPT汇报内容.md")));
  const verifyPrompt = calls.dispatch.find((d) => d.requestId.startsWith("flow2-s5:verify:"))?.prompt ?? "";
  ok("J15 绑定：复核 prompt 含批准账与获准版本（机械装配后由复核绑定头承载）", verifyPrompt.includes(ip.currentApproval(runDir, pid).d) && verifyPrompt.includes("ISS-1：v1/p1"));
  const tag0 = reportTagOf(runDir, [pid], 0);
  confirm(runDir, "G5", "报告批准", snapTagOf(runDir, pid));
  const r2 = await runFlow2S5(argv, deps);
  ok("G5 人工确认后通过", r2.review?.approved === true && r2.g5 != null);
  ok("G6 未确认 → awaitingCommunication（沟通≠批准）", r2.awaitingCommunication === true && /G6/.test(r2.guidance ?? ""));
  ok("G5 后重跑零重复起草（版本未变）", dispatchCount(calls, (r) => r.startsWith("flow2-s5:ppt:")) === 1 && dispatchCount(calls, (r) => r.startsWith("flow2-s5:rev:")) === 0);
  await sleep(3);
  // A2：G6 绑定当前报告版本（批次位即报告版本）＋确切 G5 决定号
  confirm(runDir, "G6", `报告沟通完成确认｜基于 G5 决定 ${listDecisions(runDir).find((d) => d.gate === "G5" && d.channel === "human")?.d}`, tag0);
  const r3 = await runFlow2S5(argv, deps);
  ok("G6 确认后整条链完成（ok+g6 账）", r3.ok === true && typeof r3.g6 === "string" && r3.reportRevision === tag0);
}

// ══════════ 夹具 D：E02 复核 fail 回流 → 上游再生 → 旧报告作废重出 ══════════
{
  console.log("夹具 D：跨段 fail 回流与按新获准版本重出");
  const root = mkProject("D");
  const runDir = mkRun("D", root);
  const pid = mkApproved(runDir, "ISS-1");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "出报告"];
  const { deps, calls } = mkDeps(root, {
    verifyFails: [{ checkId: "R-01", level: "P0", text: "报告引用的金额与获准底稿不符", issueId: "ISS-1", targets: ["cross"], owner: "audit-scientist" }],
  });
  const r1 = await runFlow2S5(argv, deps);
  ok("阻断 fail → 停线待返工（不宣布质量通过）", r1.awaitingRework === true);
  const open = dr.listOpen(runDir, { stage: "S5" });
  ok("缺陷登记在 rpt: 作用域（与 S4 pkg: 区分，D03）", open.length === 1 && open[0].objectId.startsWith(`rpt:`) && open[0].owner === "audit-scientist");
  const rework = listJobs(runDir).find((j) => j.jobId.startsWith("flow2-s5:rework:"));
  ok("E02：跨段缺陷形成带 deps 可执行任务", !!rework && rework.deps.some((d) => d.startsWith("flow2-s5:verify:")) && rework.agent === "audit-scientist");
  const tagV1 = r1.reportRevision;
  // 上游同版再生：S4 语义——换版、同版再生、重验、重新获准
  const b = ip.bumpIssueRevision(runDir, "ISS-1", { reason: "复核 fail 上游修正" });
  ip.attachListRow(runDir, pid, { rowId: "L-ISS-1", fp: "row-2", issueRevision: 2 });
  ip.attachWorkingPaper(runDir, pid, { wpId: "WP-ISS-1", file: "analysis/底稿/底稿_ISS-1_自测事项.xlsx", fp: "wp-2", issueRevision: 2 });
  ip.recordReceipt(runDir, pid, { kind: "verifier", ok: true, fp: "v2", issueRevision: 2 });
  ip.recordReceipt(runDir, pid, { kind: "qa", ok: true, fp: "q2", issueRevision: 2 });
  ip.promoteToReviewable(runDir, pid);
  ip.recordHumanApproval(runDir, pid, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-ISS-1REAPPR"}`, approver: "op" }).d, approver: "op" });
  const r2 = await runFlow2S5(argv, deps);
  ok("旧报告版本作废留痕（obsolete 账）", readFileSync(join(runDir, "s5-report-obsolete.jsonl"), "utf-8").split(/\r?\n/).filter(Boolean).some((l) => JSON.parse(l).reportRevision === tagV1 && /作废/.test(JSON.parse(l).reason)));
  ok("按新获准版本重出（新 reportRevision + 二次装配 PPT）", r2.reportRevision !== tagV1 && r2.reportRevision.includes(":c0") === false && dispatchCount(calls, (r) => r.startsWith("flow2-s5:ppt:")) === 2);
  ok("重出后回到 G5 停线（awaitingClearance）", r2.review?.awaitingClearance === true);
  const lastVerify = calls.dispatch.filter((d) => d.requestId.startsWith("flow2-s5:verify:")).at(-1)?.prompt ?? "";
  ok("新复核 prompt 绑新批准账与 v2/p2", lastVerify.includes(ip.currentApproval(runDir, pid).d) && lastVerify.includes("ISS-1：v2/p2"));
  const oldDefect = dr.readDefects(runDir).defects.get(open[0].defectId);
  ok("旧报告作废不冒充质量验收，缺陷留原历史", JSON.stringify(oldDefect) === JSON.stringify(open[0]));
}

// ══════════ 夹具 E：G5 审改翻内容版，旧确认不命中 ══════════
{
  console.log("夹具 E：G5 审改与内容版");
  const root = mkProject("E");
  const runDir = mkRun("E", root);
  const pid = mkApproved(runDir, "ISS-1");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "出报告"];
  const { deps, calls } = mkDeps(root);
  const r1 = await runFlow2S5(argv, deps);
  const tag0 = reportTagOf(runDir, [pid], 0);
  confirm(runDir, "G5", "报告批准", snapTagOf(runDir, pid));
  await runFlow2S5(argv, deps); // G5 通过
  mkdirSync(join(root, "反馈"), { recursive: true });
  writeFileSync(join(root, "反馈", "S5.md"), "报告第 1 节措辞太满，金额保留两位小数即可。\n", "utf-8");
  const r2 = await runFlow2S5(argv, deps);
  const revisionCalls={ revise:dispatchCount(calls,r=>r.startsWith("flow2-s5:rev:")), ppt:dispatchCount(calls,r=>r.startsWith("flow2-s5:ppt:")), verify:dispatchCount(calls,r=>r.startsWith(`flow2-s5:verify:${reportTagOf(runDir,[pid],1)}:`)) };
  ok(`G5 审改 → 修订派发（内容版 c1：rev 一次+PPT）+ 对内容版重验 ${JSON.stringify(revisionCalls)}`, revisionCalls.revise===1 && revisionCalls.ppt===2 && revisionCalls.verify===1);
  ok("G5 审改修订落在当前源稿（审改留痕在中间稿）", readFileSync(join(runDir, "中间稿", "审计发现.md"), "utf-8").includes("G5 审改已按意见收敛措辞"));
  ok("内容版翻版后旧 G5 确认不命中 → 再停线（F03/E05）", r2.review?.awaitingClearance === true && r2.reportRevision === reportTagOf(runDir, [pid], 1));
  confirm(runDir, "G5", "报告批准", snapTagOf(runDir, pid));
  await sleep(3);
  confirm(runDir, "G6", `报告沟通完成确认｜基于 G5 决定 ${listDecisions(runDir).filter((d) => d.gate === "G5" && d.channel === "human").at(-1)?.d}`, reportTagOf(runDir, [pid], 1)); // A2：绑定当前报告版本＋确切 G5 决定（取最新 G5）
  const r3 = await runFlow2S5(argv, deps);
  ok("新内容版 G5+G6 后完成", r3.ok === true && r3.reportRevision === reportTagOf(runDir, [pid], 1));
}

// ══════════ 夹具 F：E03 资料缺口登记 ══════════
{
  console.log("夹具 F：资料缺口追加需求与阻塞任务");
  const root = mkProject("F");
  const runDir = mkRun("F", root);
  mkApproved(runDir, "ISS-1");
  const { deps } = mkDeps(root);
  const r = await runFlow2S5([
    "--project-root", root, "--run-dir", runDir, "--caller", "pi-main",
    "--material-gap", "供应商往来函证回函|报告引用需补证|doc-extractor|收到被审计单位回函",
  ], deps);
  ok("缺口不影响查看清单（listedOnly + gaps 记录）", r.listedOnly === true && r.gaps.length === 1 && r.gaps[0].name === "供应商往来函证回函");
  const queue = reg.readGapQueue(root, { status: "待处理" });
  const qItem = queue.find((g) => g.source === "报告阶段缺口");
  ok("缺口登记待登记队列（B 方案：scribe 消费落账，不直接 demand）", !!qItem && (qItem.gap?.资料名 === "供应商往来函证回函"));
  const gapJob = listJobs(runDir).find((j) => j.jobId.startsWith("flow2-s5:gap:"));
  ok("阻塞任务带解阻条件（不伪造措辞掩盖）", gapJob?.status === "blocked" && /解阻条件：收到被审计单位回函/.test(gapJob.blockReason ?? gapJob.failReason ?? ""));
}

// ══════════ 夹具 G：G6 时序分离（早落的 G6 不认）══════════
{
  console.log("夹具 G：沟通确认须晚于批准");
  const root = mkProject("G");
  const runDir = mkRun("G", root);
  const pid = mkApproved(runDir, "ISS-1");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "出报告"];
  const { deps } = mkDeps(root);
  const tag0 = reportTagOf(runDir, [pid], 0);
  confirm(runDir, "G6", "报告沟通完成确认", tag0); // 先落 G6（早于 G5 批准）
  await sleep(3);
  await runFlow2S5(argv, deps); // 到 G5 停线
  confirm(runDir, "G5", "报告批准", snapTagOf(runDir, pid));
  const r2 = await runFlow2S5(argv, deps);
  ok("早于 G5 的 G6 不认（仍 awaitingCommunication）", r2.review?.approved === true && r2.awaitingCommunication === true);
  await sleep(3);
  confirm(runDir, "G6", `报告沟通完成确认｜基于 G5 决定 ${listDecisions(runDir).filter((d) => d.gate === "G5" && d.channel === "human").at(-1)?.d}`, tag0); // A2：绑定当前报告版本＋确切 G5 决定
  const r3 = await runFlow2S5(argv, deps);
  ok("晚于 G5 的 G6 认账 → 完成", r3.ok === true);
}

{
  const root = mkProject("N4-scope"), runDir = mkRun("N4-scope", root);
  mkApproved(runDir, "ISS-1");
  const { deps } = mkDeps(root);
  const argv = ["--project-root", root, "--run-dir", runDir, "--report-order", "自测出报告"];
  const first = await runFlow2S5(argv, deps);
  dr.registerFromReceipt(runDir, { checkId: "CURRENT", level: "P1", text: "当前报告尚未验收" }, { objectId: `rpt:${first.reportRevision}:batch`, objectVersion: first.reportRevision, source: "qa:s5", stage: "S5" });
  const before = reviewCalls.length;
  const second = await runFlow2S5(argv, deps);
  ok("N4 当前报告历史未决仍阻断，旧快照通过不能绕行", second.awaitingRework === true && reviewCalls.length === before);
}

// ══════════ B5-①：S5 出口闸（索引完整性机检）══════════
{
  console.log("B5-①：S5 出口闸");
  const root = mkdtempSync(join(tmpdir(), "s5gate-"));
  mkdirSync(join(root, "analysis"), { recursive: true });
  const clean = s5ExitGate(root); // 无清单=零违规
  ok("出口闸：无机读清单通过（serial-gap 告警 0）", clean.hard === 0 && clean.serialGapWarnings === 0);
  await write疑点清单([
    { "疑点编号(SUS-xxx)": "SUS-1", "标题(事项+异常点)": "甲", "状态(证实/证伪/信息缺失-待资料/信息缺失-待访谈)": "待核" },
    { "疑点编号(SUS-xxx)": "SUS-1", "标题(事项+异常点)": "乙", "状态(证实/证伪/信息缺失-待资料/信息缺失-待访谈)": "待核" },
  ], { root });
  await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx"));
  let err = null;
  try { s5ExitGate(root); } catch (e) { err = e; }
  ok("出口闸：SUS 重号 fail-closed", err && err.code === "GATE" && /编号重用/.test(err.message));
  rmSync(root, { recursive: true, force: true });
}

rmSync(t, { recursive: true, force: true });
console.log(`\nflow2-s5-selftest：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
