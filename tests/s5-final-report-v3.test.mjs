// C02 S5 最终报告测试：调度组（假依赖）+ 严格拒收组 + 真实渲染组（真 py/docx，不可替代）。
// 夹具 tests/_artifacts/<运行产物>/c02/s5/（selftest 用 tmpdir，本套件用仓内隔离目录便于留痕）。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { runFlow2S5 } from "../scripts/flow2-s5.mjs";
import { demoteJob } from "../src/completion-contract.mjs";
import { acquire } from "../src/control.mjs";
import { listJobs } from "../src/job-ledger.mjs";
import { humanConfirm } from "../src/gates.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import { computeInputSetHash, renderReportOffice, inspectReportOffice } from "../src/report-review-contract.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "c02", "s5");
const sha = (s) => createHash("sha256").update(s).digest("hex");
let n = 0;

function mkCase(cfg = {}) {
  const d = join(BASE, `case-${++n}`);
  const root = join(d, "proj");
  const runDir = join(d, "run");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(root, "deliverables"), { recursive: true }); // 交付目录：真实渲染器不建目录（生产链 S1/S2 已建）；md 中间稿落 runDir/中间稿，不进这里
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-1_自测事项.xlsx"), "fake-wp", "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  const r = ip.registerIssue(runDir, "ISS-1", { facts: "白描事实：ISS-1 少记保证金 100.00 元", evidence: [{ file: "evidence/a.xlsx", fp: "fp1" }], periodStart: "2024-01-01", periodEnd: "2024-12-31" });
  const pid = r.package.packageId;
  ip.attachListRow(runDir, pid, { rowId: "L-ISS-1", fp: "row-1", issueRevision: 1 });
  ip.attachWorkingPaper(runDir, pid, { wpId: "WP-ISS-1", file: "analysis/底稿/底稿_ISS-1_自测事项.xlsx", fp: "wp-1", issueRevision: 1 });
  ip.recordReceipt(runDir, pid, { kind: "verifier", ok: true, fp: "v1", issueRevision: 1 });
  ip.recordReceipt(runDir, pid, { kind: "qa", ok: true, fp: "q1", issueRevision: 1 });
  ip.promoteToReviewable(runDir, pid);
  ip.recordHumanApproval(runDir, pid, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-ISS-1PASS"}`, approver: "op" }).d, approver: "op" });
  // 交付 redesign：S5 机械装配自并归结构——夹具种结构＋FD 问题底稿（S5 只核在盘与编号，不重写）
  mkdirSync(join(root, "analysis", "问题底稿"), { recursive: true });
  writeFileSync(join(root, "analysis", "审计发现结构.json"), JSON.stringify({ version: 1, groups: [{ aspect: "自测管理方面", findings: [{ fdId: "FD-1", title: "ISS-1 少记保证金", narrative: "ISS-1 少记保证金 100.00 元，账面记录与合同约定存在差异，差异值与负面影响见问题底稿证据汇总。", sourceIssues: ["ISS-1"] }] }] }), "utf-8");
  writeFileSync(join(root, "analysis", "问题底稿", "问题底稿_FD-1_自测事项.xlsx"), "fake-fd", "utf-8");

  let verifyServed = 0;
  const reviewCalls = [];
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    // 交付 redesign：审计发现由 runner 机械装配自 S4 并归结构（无逐节派发）；ppt 落 analysis/（内部素材）。
    // 完成契约夹具：pptScript 按序给出"不落盘的回执"（如诚实 done:false），用尽后回到正常落盘分支。
    if (rid.startsWith("flow2-s5:ppt:")) {
      const scripted = (cfg.pptScript ?? []).shift();
      if (scripted) return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: scripted };
      mkdirSync(join(root, "analysis"), { recursive: true });
      writeFileSync(join(root, "analysis", "PPT汇报内容.md"), `# PPT 汇报内容\n\n- ISS-1 少记保证金 100.00 元。\n`, "utf-8");
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ ppt: "analysis/PPT汇报内容.md", done: true }) };
    }
    if (rid.startsWith("flow2-s5:verify:")) {
      verifyServed++;
      if (cfg.verifyRaw) return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: cfg.verifyRaw };
      const lines = String(prompt).split("\n");
      const header = JSON.parse(lines.find((l) => l.startsWith('{"reviewPolicyHash"')));
      const tag = lines.find((l) => l.startsWith("报告版本：")).slice(5).trim();
      const receipt = { schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash, coverage: { inputSetHash: header.inputSetHash, packageBindings: header.packageBindings, artifacts: header.artifacts, issueIds: header.issueIds, sections: header.sections }, checks: verifyServed === 1 ? (cfg.verifyFails ?? []) : [] };
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify(receipt) };
    }
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  const fakeOpen = async (runDir, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir, control: undefined, root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } }, close: async () => {} });
  const reviewSpy = async (run, opts) => { reviewCalls.push(opts); return realReview(run, opts); };
  const fakeRender = async ({ projectRoot, sourceFile, outputFile, reportInputs }) => {
    mkdirSync(dirname(outputFile), { recursive: true }); // 出厂目录由渲染方保证（原 draft 分支顺手建目录的职责随分节化移到此处）
    writeFileSync(outputFile, `FAKE-DOCX\n${readFileSync(sourceFile, "utf-8")}`, "utf-8");
    return { file: outputFile, sourceHash: sha(readFileSync(sourceFile)), inputSetHash: computeInputSetHash(reportInputs) };
  };
  const fakeInspect = async ({ file, expectContentContains = [] }) => {
    const text = existsSync(file) ? readFileSync(file, "utf-8") : "";
    const missing = expectContentContains.filter((a) => a && !text.includes(a));
    return { contentPassed: missing.length === 0, layoutState: missing.length ? "failed" : "unverified", issues: missing.map((m) => `缺 ${m}`) };
  };
  const deps = {
    openRun: fakeOpen, dispatch: fakeDispatch, answerText: async (r, s) => s.answer ?? "", reviewDeliverable: reviewSpy, now: () => Date.now(),
    renderReport: cfg.realRender ? renderReportOffice : fakeRender,
    inspectReport: cfg.realRender ? inspectReportOffice : fakeInspect,
  };
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "按获准问题出具专项审计报告"];
  return { d, root, runDir, pid, deps, argv, reviewCalls };
}
const snapTagOf = (runDir, pid) => { const s = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8")); return `${s.reportRevision}｜snap:${s.snapshotHash}`; };

test("调度组：最终 DOCX 必出并进送审清单；报告状态绑 inputSetHash+snapshotHash；G5 批准带快照标签", async () => {
  const { root, runDir, pid, deps, argv, reviewCalls } = mkCase();
  const r1 = await runFlow2S5(argv, deps);
  assert.equal(r1.review?.awaitingClearance, true, "G5 停线等确认");
  assert.equal(existsSync(join(root, "deliverables", "审计发现.docx")), true, "最终 DOCX 必出（中间 MD 不代替）");
  const g5 = reviewCalls.find((c) => c.g === "G5");
  assert.ok(g5.deliverables.some((d) => d.endsWith("审计发现.docx")), "docx 在送审 deliverables");
  assert.equal(typeof g5.artifactSnapshot, "function", "批准分支接 artifactSnapshot");
  const st = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8"));
  assert.match(st.inputSetHash, /^[0-9a-f]{64}$/);
  assert.match(st.snapshotHash, /^[0-9a-f]{64}$/);
  // 确认（带快照标签）→ 通过
  syntheticConfirm(runDir, { stage: "S5", g: "G5", matter: `报告批准｜批次 ${snapTagOf(runDir, pid)}`, approver: "selftest-op" });
  const r2 = await runFlow2S5(argv, deps);
  assert.equal(r2.review?.approved, true, "快照+批次标签命中后 G5 通过");
  assert.equal(r2.awaitingCommunication, true, "G6 未确认不冒充完成");
});

test("严格拒收：旧形态回执（无 coverage）→ 契约拒收+阻断缺陷；坏 JSON → 未完成复核阻断", async () => {
  // 旧形态 {checks:[],done:true}：无 schemaVersion/coverage——旧批准不穿透新契约
  const bad = mkCase({ verifyRaw: JSON.stringify({ checks: [], done: true }) });
  const r1 = await runFlow2S5(bad.argv, bad.deps);
  assert.equal(r1.awaitingRework, true);
  assert.equal(r1.contractRejected, true);
  let open = dr.listOpen(bad.runDir, { stage: "S5", blocking: true });
  assert.ok(open.some((d) => d.checkId === "REVIEW-CONTRACT-FAIL"), "契约拒收登记阻断缺陷");
  // 坏 JSON：解析失败=未完成复核，不当零缺陷
  const worse = mkCase({ verifyRaw: "复核写了散文但没有结构化回执" });
  const r2 = await runFlow2S5(worse.argv, worse.deps);
  assert.equal(r2.awaitingRework, true);
  assert.equal(r2.reviewIncomplete, true);
  open = dr.listOpen(worse.runDir, { stage: "S5", blocking: true });
  assert.ok(open.some((d) => d.checkId === "REVIEW-INCOMPLETE"), "未完成复核登记阻断");
});

test("真实渲染组：真 docx 产出含问题号锚点；源稿被外部改动后快照指纹变、旧 G5 确认不命中", async () => {
  const c = mkCase({ realRender: true });
  const r1 = await runFlow2S5(c.argv, c.deps);
  assert.equal(r1.review?.awaitingClearance, true);
  const docx = join(c.root, "deliverables", "审计发现.docx");
  assert.equal(existsSync(docx), true, "真实 DOCX 落盘");
  const textProbe = await inspectReportOffice({ file: docx, expectContentContains: ["ISS-1", "100.00", "保证金"] });
  assert.equal(textProbe.contentPassed, true, `真实 docx 文本层含问题号与金额：${textProbe.issues.join("；")}`);
  const st1 = JSON.parse(readFileSync(join(c.runDir, "s5-report.json"), "utf-8"));
  // 外部改动源稿（runDir 中间稿 = docx 渲染源稿，被绕开回路段改）→ 快照重算即变；旧确认标签不命中
  writeFileSync(join(c.runDir, "中间稿", "审计发现.md"), readFileSync(join(c.runDir, "中间稿", "审计发现.md"), "utf-8").replace("100.00", "80.00"), "utf-8");
  syntheticConfirm(c.runDir, { stage: "S5", g: "G5", matter: `报告批准｜批次 ${snapTagOf(c.runDir, c.pid)}`, approver: "selftest-op" });
  const r2 = await runFlow2S5(c.argv, c.deps);
  const st2 = JSON.parse(readFileSync(join(c.runDir, "s5-report.json"), "utf-8"));
  assert.notEqual(st2.snapshotHash, st1.snapshotHash, "源稿改动 → 快照指纹变");
  assert.equal(r2.review?.awaitingClearance, true, "旧确认（绑旧快照标签）不命中新快照——停线等重新确认");
  assert.notEqual(r2.review?.approved, true);
});

test("零问题受控分支：零问题说明包经批准后可出报告（覆盖说明进 prompt），无批准不产出", async () => {
  const d = join(BASE, `case-zero`); const root = join(d, "proj"); const runDir = join(d, "run");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(root, { recursive: true }); mkdirSync(runDir, { recursive: true });
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  const z = ip.closeWithZeroIssues(runDir, { coverage: "程序 P01-P03 全执行，台账 100% 核对", pending: ["供应商函证未回"] });
  assert.equal(z.ok, true);
  // 未批准 → 拒
  const c1 = mkCase0(root, runDir);
  await assert.rejects(() => runFlow2S5(c1.argv, c1.deps), /无「人工已审改」/);
  // 批准 → 可出（受控分支：覆盖+披露+人工批准齐备）
  ip.recordHumanApproval(runDir, z.pkg.packageId, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-ZERO"}`, approver: "op" }).d, approver: "op" });
  const c2 = mkCase0(root, runDir);
  const r = await runFlow2S5(c2.argv, c2.deps);
  assert.equal(r.review?.awaitingClearance, true, "零问题报告到 G5 停线");
  // 交付 redesign：零问题包机械装配（无逐节派发）——覆盖说明＋缺口披露进中间稿 + docx 出厂
  assert.deepEqual(c2.secKeys, [], "零问题包无逐节派发（机械装配）");
  assert.ok(readFileSync(join(runDir, "中间稿", "审计发现.md"), "utf-8").includes("程序 P01-P03 全执行"), "覆盖说明进审计发现中间稿");
  assert.ok(existsSync(join(runDir, "中间稿", "审计发现.md")), "审计发现中间稿装配落盘（runDir/中间稿）");
  assert.ok(existsSync(join(root, "deliverables", "审计发现.docx")), "零问题审计发现 docx 出厂");

  function mkCase0(root, runDir) {
    const reviewCalls = [];
    const fakeDispatch = async (run, agent, prompt, opts = {}) => {
      const rid = opts.requestId ?? "";
      if (rid.startsWith("flow2-s5:sec:")) {
        const rest = rid.slice("flow2-s5:sec:".length);
        const key = rest.split(":").pop();
        const tag = rest.slice(0, rest.length - key.length - 1);
        const body = key === "90-conclusion"
          ? `## 三、报告口径与限制\n\n本轮核查未见证实问题（程序覆盖与缺口披露见零问题说明）。\n`
          : `## ${key} 节\n\n零问题受控分支夹具内容（TEST_ONLY），程序覆盖与缺口披露以批准账为准。\n`;
        mkdirSync(join(runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_")), { recursive: true });
        writeFileSync(join(runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_"), `${key}.md`), body, "utf-8");
        return { agent, conversationId: "c", requestId: rid, status: "done", answer: JSON.stringify({ section: key, done: true }), prompt };
      }
      if (rid.startsWith("flow2-s5:ppt:")) {
        mkdirSync(join(root, "analysis"), { recursive: true });
        writeFileSync(join(root, "analysis", "PPT汇报内容.md"), `# PPT 汇报内容\n\n## 结论\n\n- 本轮核查未见证实问题（程序覆盖与缺口披露见报告正文）。\n`, "utf-8");
        return { agent, conversationId: "c", requestId: rid, status: "done", answer: JSON.stringify({ ppt: "analysis/PPT汇报内容.md", done: true }), prompt };
      }
      if (rid.startsWith("flow2-s5:verify:")) {
        const lines = String(prompt).split("\n");
        const header = JSON.parse(lines.find((l) => l.startsWith('{"reviewPolicyHash"')));
        const tag = lines.find((l) => l.startsWith("报告版本：")).slice(5).trim();
        return { agent, conversationId: "c", requestId: rid, status: "done", answer: JSON.stringify({ schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash, coverage: { inputSetHash: header.inputSetHash, packageBindings: header.packageBindings, artifacts: header.artifacts, issueIds: header.issueIds, sections: header.sections }, checks: [] }) };
      }
      { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

    };
    const fakeOpen = async (runDir, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir, control: undefined, root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } }, close: async () => {} });
    const secKeys = [];
    const deps = {
      openRun: fakeOpen, dispatch: async (run, agent, prompt, opts = {}) => { const r = await fakeDispatch(run, agent, prompt, opts); if (String(opts.requestId).startsWith("flow2-s5:sec:")) secKeys.push(String(opts.requestId).split(":").pop()); return r; },
      answerText: async (r, s) => s.answer ?? "", reviewDeliverable: async (run, opts) => { reviewCalls.push(opts); return realReview(run, opts); }, now: () => Date.now(),
      renderReport: async ({ sourceFile, outputFile, reportInputs }) => { mkdirSync(dirname(outputFile), { recursive: true }); writeFileSync(outputFile, readFileSync(sourceFile, "utf-8"), "utf-8"); return { file: outputFile, sourceHash: sha(readFileSync(sourceFile)), inputSetHash: computeInputSetHash(reportInputs) }; },
      inspectReport: async () => ({ contentPassed: true, layoutState: "unverified", issues: [] }),
    };
    return { deps, argv: ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "出零问题报告"], reviewCalls, secKeys };
  }
});

// ── 完成契约接入 S5 派单器（2026-11-28，docs/sop/完成契约根治_实施方案_20261125.md C1）──
// 会话正常结束 ≠ 任务完成：PPT诚实未完成须受阻，不自动换号或送审。
test("完成契约：PPT诚实未完成即受阻，明确放行后才送审", async () => {
  const c=mkCase({pptScript:[JSON.stringify({ppt:"analysis/PPT汇报内容.md",done:false,reason:"只写了个开头"})]});
  for(let i=0;i<2;i++) await assert.rejects(()=>runFlow2S5(c.argv,c.deps),e=>e.code==="DISPATCH_BLOCKED");
  const jobs=listJobs(c.runDir).filter(j=>j.jobId.startsWith("flow2-s5:ppt:")); assert.equal(jobs.length,1); assert.equal(jobs[0].status,"blocked");
  assert.ok(!jobs[0].receipts.some(r=>r.gate==="dispatch"&&r.status==="done"));
  assert.ok(!existsSync(join(c.root,"deliverables","审计发现.docx")));
  assert.ok(demoteJob(c.runDir,jobs[0].jobId,{reason:"已查明并修正输入，放行继续"}).ok);
  const next=await runFlow2S5(c.argv,c.deps); assert.equal(next.review?.awaitingClearance,true);
  assert.equal(listJobs(c.runDir).find(j=>j.jobId===`${jobs[0].jobId}-r1`)?.status,"done");
  assert.equal(listJobs(c.runDir).find(j=>j.jobId===jobs[0].jobId)?.status,"blocked");
});
