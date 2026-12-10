// 实读链轻量化专项回归（终版方案 §5 第二波）：
//   A. 执行器（src/light-summary.mjs，假 fetch 零网络）：语料白名单/直接定位/定位调用/越界拒收/
//      回执机检重写/HTTP 退避重试/截断采样标注/xlsx 转文本（真 python）。
//   B. durable 接线（runFlow2S2＋假 lightSummary）：台账 executor 回执/快照恢复不重派/旧格式快照兼容/
//      失败落缺口不停线/主清单单写者无丢失。
// 运行：node --test tests/s2-light-summary-test.mjs
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import { PY } from "../src/py-cmd.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  buildCorpusIndex, directResolve, summarizeMaterial, assembleCorpus, callTextModel,
  validateSummary, writerPrompt, LIGHT_SUMMARY_MODEL, CORPUS_CHAR_BUDGET,
} from "../src/light-summary.mjs";
import { runFlow2S2, readSnapshotPath } from "../scripts/flow2-s2.mjs";
import { corpusFingerprint } from "../src/light-summary.mjs";
import { acquire } from "../src/control.mjs";
import { getJob, listJobs } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as reg from "../src/materials-registry.mjs";
import { writeFakeDomainPlan } from "./s2-domain-plan-fixture.mjs";
import { lightSummaryViaDispatch } from "./s2-light-summary-fixture.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const CONN = { baseUrl: "http://fake.invalid/v1", apiKey: "test-key" };
const okResp = (text) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: text } }] }), text: async () => text });
const summaryJson = (itemId, summary = "定位摘要：覆盖 2023 全年共 12 个月，结算单 6 份/共 42 页。") =>
  `摘要正文说明。\n${JSON.stringify({ itemId, summary, limits: "无", done: true })}`;

const mkCorpusProject = (t) => {
  const root = mkdtempSync(join(tmpdir(), "light-sum-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "extracted", "jiesuan", "l1_text"), { recursive: true });
  writeFileSync(join(root, "extracted", "jiesuan", "l1_text", "a.pdf.md"), "结算单甲：2023 年 6 月，张强 31000 元/月。", "utf-8");
  writeFileSync(join(root, "extracted", "jiesuan", "l1_text", "b.pdf.md"), "结算单乙：2023 年 7—9 月。", "utf-8");
  // 白名单外：旧解析/图片/前轮结论/不可直读原件
  mkdirSync(join(root, "extracted", "jiesuan", "_stale_fp20261120"), { recursive: true });
  writeFileSync(join(root, "extracted", "jiesuan", "_stale_fp20261120", "old.md"), "旧解析", "utf-8");
  mkdirSync(join(root, "extracted", "jiesuan", "imgs"), { recursive: true });
  writeFileSync(join(root, "extracted", "jiesuan", "imgs", "note.md"), "图片区文字", "utf-8");
  mkdirSync(join(root, "analysis"), { recursive: true });
  writeFileSync(join(root, "analysis", "prev.md"), "前轮结论 GAP-1", "utf-8");
  mkdirSync(join(root, "资料"), { recursive: true });
  writeFileSync(join(root, "资料", "台账.xlsx"), "fake-xlsx-bytes", "utf-8");
  writeFileSync(join(root, "资料", "原件.pdf"), "fake-pdf", "utf-8");
  return root;
};

// ── A1. 语料白名单索引 ──
test("语料索引只收白名单：extracted 文本＋资料表格/文本；_stale/imgs/前轮产物/pdf 原件一律不入", (t) => {
  const root = mkCorpusProject(t);
  const rels = buildCorpusIndex(root).map((e) => e.rel);
  assert.deepEqual(rels, ["extracted/jiesuan/l1_text/a.pdf.md", "extracted/jiesuan/l1_text/b.pdf.md", "资料/台账.xlsx"]);
});

// ── A2. 名称即路径：直接定位免调用 ──
test("directResolve：名称即语料路径/原件路径→解析文本；语义名走定位调用", (t) => {
  const root = mkCorpusProject(t);
  const byRel = new Map(buildCorpusIndex(root).map((e) => [e.rel, e]));
  assert.deepEqual(directResolve({ name: "资料/台账.xlsx" }, byRel), ["资料/台账.xlsx"]);
  assert.deepEqual(directResolve({ name: "资料/结算单/a.pdf" }, byRel), ["extracted/jiesuan/l1_text/a.pdf.md"]);
  assert.deepEqual(directResolve({ name: "采购结算单（含PO单）6份" }, byRel), []);
});

// ── A3. 语义名两道直调：定位→摘要；提示词隔离（索引无禁区路径，附文只有本资料）──
test("语义名：定位调用＋摘要调用各一次；摘要提示词含质量纪律且不含前轮产物", async (t) => {
  const root = mkCorpusProject(t);
  const prompts = [];
  const fetchImpl = async (_url, init) => {
    const prompt = JSON.parse(init.body).messages[0].content;
    prompts.push(prompt);
    if (prompts.length === 1) return okResp(JSON.stringify({ files: ["extracted/jiesuan/l1_text/a.pdf.md", "extracted/jiesuan/l1_text/b.pdf.md"], missing: "" }));
    return okResp(summaryJson("M-002"));
  };
  const out = await summarizeMaterial(root, { itemId: "M-002", name: "采购结算单（含PO单）6份", source: "已有登记" }, { connection: CONN, fetchImpl });
  assert.equal(prompts.length, 2);
  assert.ok(prompts[0].includes("extracted/jiesuan/l1_text/a.pdf.md"), "定位提示词带索引");
  assert.ok(!prompts[0].includes("analysis/") && !prompts[0].includes("_stale"), "定位索引不含禁区");
  for (const phrase of ["≤300 字", "四要素", "客观完整", "隔离纪律", "哪一页", "GAP-xx"]) {
    assert.ok(prompts[1].includes(phrase), `摘要提示词缺纪律短语：${phrase}`);
  }
  assert.ok(prompts[1].includes("张强 31000 元/月"), "附文含本资料解析文本");
  assert.ok(!prompts[1].includes("前轮结论 GAP-1"), "附文不含前轮产物");
  assert.equal(out.model, LIGHT_SUMMARY_MODEL);
  assert.deepEqual(out.files.map((f) => f.rel), ["extracted/jiesuan/l1_text/a.pdf.md", "extracted/jiesuan/l1_text/b.pdf.md"]);
  assert.ok(validateSummary(out.text, { itemId: "M-002" }).ok);
});

// ── A4. 定位选择越出白名单＝拒收（结构性隔离）──
test("定位选择越出语料索引（如 analysis/ 前轮产物）一律拒收", async (t) => {
  const root = mkCorpusProject(t);
  const fetchImpl = async () => okResp(JSON.stringify({ files: ["analysis/prev.md"], missing: "" }));
  await assert.rejects(
    summarizeMaterial(root, { itemId: "M-001", name: "某语义名资料" }, { connection: CONN, fetchImpl }),
    /越出语料白名单/);
});

// ── A5. 定位零命中＝如实报缺，不猜内容 ──
test("定位零命中：抛缺（带 missing 说明），不编造摘要", async (t) => {
  const root = mkCorpusProject(t);
  const fetchImpl = async () => okResp(JSON.stringify({ files: [], missing: "卷内无合同正本解析文本" }));
  await assert.rejects(
    summarizeMaterial(root, { itemId: "M-006", name: "服务外包合同正本" }, { connection: CONN, fetchImpl }),
    /解析文本未定位到（卷内无合同正本解析文本）/);
});

// ── A6. 回执机检：不合格带反馈重写；三轮仍不合格抛错 ──
test("摘要回执不合格（前轮编号/空摘要/done 缺失）带反馈重写，合格即收", async (t) => {
  const root = mkCorpusProject(t);
  const prompts = [];
  const bad = [
    summaryJson("M-001", "见 GAP-1 结论"), // 隔离违规
    JSON.stringify({ itemId: "M-001", summary: "", limits: "", done: true }), // 空摘要
  ];
  const fetchImpl = async (_url, init) => {
    prompts.push(JSON.parse(init.body).messages[0].content);
    return okResp(prompts.length <= bad.length ? bad[prompts.length - 1] : summaryJson("M-001"));
  };
  const out = await summarizeMaterial(root, { itemId: "M-001", name: "资料/台账.xlsx" }, { connection: CONN, fetchImpl, spawnPy: async () => ({ code: 0, out: "## 工作表：台账（共 1 行）\n表头", text: "" }) });
  assert.equal(prompts.length, 3);
  assert.ok(prompts[1].includes("上一轮回执不合格") && prompts[1].includes("隔离纪律违规"));
  assert.ok(prompts[2].includes("summary 为空"));
  assert.ok(out.text.includes("定位摘要"));
});

test("摘要回执三轮仍不合格：抛错落失败（不静默收编）", async (t) => {
  const root = mkCorpusProject(t);
  const fetchImpl = async () => okResp("没有 JSON 回执");
  await assert.rejects(
    summarizeMaterial(root, { itemId: "M-001", name: "资料/台账.xlsx" }, { connection: CONN, fetchImpl, spawnPy: async () => ({ code: 0, out: "表文本", text: "" }) }),
    /重写 2 轮后仍不合格/);
});

// ── A7. HTTP 退避重试（call_l2_text 同构）──
test("直调 HTTP 失败指数退避重试；耗尽抛错带末次原因", async () => {
  const sleeps = [];
  let calls = 0;
  const fetchImpl = async () => { calls++; if (calls < 3) throw new Error("ECONNRESET"); return okResp("ok 文本"); };
  const text = await callTextModel("提示词", { connection: CONN, fetchImpl, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(text, "ok 文本");
  assert.deepEqual(sleeps, [5000, 10000]);
  await assert.rejects(
    callTextModel("提示词", { connection: CONN, fetchImpl: async () => ({ ok: false, status: 429, text: async () => "rate limited" }), sleep: async () => {} }),
    /重试 2 次后放弃.*HTTP 429/s);
});

// ── A8. 截断采样显式标注（数量带分母纪律的输入侧保障）──
test("附文超预算：头尾采样＋显式截断标注，files 回执记录 truncated", async (t) => {
  const root = mkCorpusProject(t);
  const big = "字".repeat(CORPUS_CHAR_BUDGET + 50_000);
  writeFileSync(join(root, "extracted", "jiesuan", "l1_text", "a.pdf.md"), big, "utf-8");
  const corpus = await assembleCorpus(root, ["extracted/jiesuan/l1_text/a.pdf.md"]);
  assert.equal(corpus[0].truncated, true);
  assert.equal(corpus[0].chars, big.length);
  assert.ok(corpus[0].text.includes(`中段截断：原文共 ${big.length} 字符`));
  const prompt = writerPrompt({ itemId: "M-001", name: "大文件" }, corpus);
  assert.ok(prompt.includes("已截断采样") && prompt.includes("覆盖范围如实注明"));
});

// ── A9. xlsx 转文本真跑（openpyxl read-only；每表限行显式标注）──
test("dump-xlsx-text.py：工作表名＋行数分母＋限行标注（真 python）", async (t) => {
  const root = mkCorpusProject(t);
  const xlsx = join(root, "资料", "台账.xlsx");
  const code = `
import sys
from openpyxl import Workbook
wb = Workbook(); ws = wb.active; ws.title = "服务时间"
ws.append(["姓名","月份","天数"])
for i in range(450): ws.append([f"人{i}", "2023-07", 22])
wb.save(sys.argv[1])
`;
  const r = spawnSync(PY.cmd, [...PY.args, "-B", "-c", code, xlsx], { encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  assert.equal(r.status, 0, r.stderr);
  const corpus = await assembleCorpus(root, ["资料/台账.xlsx"]);
  assert.ok(corpus[0].text.includes("## 工作表：服务时间（共 451 行）"));
  assert.ok(corpus[0].text.includes("〔另有 51 行未展示（每表限 400 行）〕"));
});

// ── B. durable 接线：runFlow2S2＋假 lightSummary ──
const BRIEF = "# 项目名片\n\n- 被审计单位：某某商贸有限公司。\n- 审计范围：2023 年度采购业务全流程。\n- 审计期间：2023-01-01 至 2023-12-31。\n";
const PLAN_MD = "# 审计方案（轻量夹具）\n\n## 三、审计重点及审计程序\n\nP001 采购订单与入库核对：核查采购订单与入库记录的一致性，执行明细见附表。\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论。".repeat(20) + "\n";
const APP_MD = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n核查思路：按月份方向核对采购订单与入库记录的一致性；验收口径：全量十二个月逐月有核对结论与依据，覆盖无空，异常月份单列。\n";

const mkS2Fixture = (t, names) => {
  const base = mkdtempSync(join(tmpdir(), "s2-light-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), BRIEF, "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  reg.init(root);
  for (const n of names) reg.demand(root, { name: n, status: "已到位" });
  const answers = {
    "ans-domain-plan": JSON.stringify({ segment: "flow2-s2-domain-plan", domains: 5, done: true }),
    "ans-dom": JSON.stringify({ segment: "flow2-s2-dom", domain: "夹具域", proposals: 1, done: true }),
    "ans-merge": JSON.stringify({ segment: "flow2-s2-merge", programs: 1, done: true }),
    "ans-plan": JSON.stringify({ segment: "flow2-s2", plan: "deliverables/审计方案.md", gaps: [], done: true }),
  };
  const deps = {
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => answers[s.answer] ?? "",
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => {},
    spawnPy: async (_script, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake-office", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
    hrcGate: async () => ({ pass: true, exitCode: 0 }),
    inspectOffice: async () => ({ ok: true, fake: true }),
    reviewDeliverable: (run, o) => realReview(run, o),
    now: () => Date.now(),
    lightSummaryModel: "fixture-light", // R6：显式模型身份（不以 seam 存在推导）
    dispatch: null, // 下方包装后注入（新契约写手走 withWritingContract）
  };
  const PROG_ARR = [{ id: "P001", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "夹具" }];
  const handler = async (_run, agent, _prompt, { requestId } = {}) => {
      if (requestId.startsWith("flow2-s2:read:")) throw new Error(`实读不得再走完整会话派发：${requestId}`);
      if (requestId.startsWith("flow2-s2:domain-plan:")) { writeFakeDomainPlan(root); return { status: "done", conversationId: "c-dp", answer: "ans-domain-plan" }; }
      if (requestId.startsWith("flow2-s2:dom:")) {
        const slug = requestId.split(":")[2];
        mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
        writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`),
          JSON.stringify({ domain: slug, 风险研判: [], 分析结论: [], 程序候选: [{ 事项名称: "采购订单与入库核对", 风险依据: "夹具", 目标: "核对", 步骤: ["取数", "勾稽"], 所需数据: "ERP 数据", 预期证据: "明细", 责任角色: "audit-scientist", 前置依赖: [] }] }), "utf-8");
        return { status: "done", conversationId: `c-${requestId}`, answer: "ans-dom" };
      }
      if (agent === "plan-writer" && requestId.startsWith("flow2-s2:plan:")) {
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN_MD, "utf-8");
        return { status: "done", conversationId: "c-plan", answer: "ans-plan" };
      }
      if (agent === "audit-scientist" && requestId.startsWith("flow2-s2:app:")) { // 返工路（align/rN）：整件改写
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "附表.md"), APP_MD, "utf-8");
        return { status: "done", conversationId: "c-app", answer: "ans-plan" };
      }
    { const _rb = handleReviewDispatch(agent, requestId, _prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  deps.dispatch = withWritingContract(handler, { root, runDir, programs: PROG_ARR });
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"];
  return { root, runDir, deps, argv };
};

const fakeLight = (calls, { failFor = new Set(), delayMs = 0, answerOf, skipFile = false } = {}) => async (root, item, { jobId } = {}) => {
  calls.push({ itemId: item.itemId, jobId });
  if (delayMs) await delay(delayMs);
  if (failFor.has(item.itemId)) throw new Error("夹具注入：解析文本缺失");
  const rel = `fixture-parsed/x/${item.itemId}.md`; // A4：夹具解析产物落非语料目录（语料指纹跨 run 稳定，恢复幂等才可测）
  // C6：回执声明的解析产物指针须真实在盘非空——夹具同契约（skipFile 注入"指针不在盘"反例）
  if (!skipFile) { mkdirSync(join(root, "fixture-parsed", "x"), { recursive: true }); writeFileSync(join(root, rel), `夹具解析文本：${item.name}`, "utf-8"); }
  return { text: answerOf ? answerOf(item) : summaryJson(item.itemId), model: "fixture-light", files: [{ rel, chars: 100, truncated: false }] };
};

test("durable：轻量实读进 jobs.jsonl（executor/model/files 回执），主清单回执可追溯，快照带执行形态", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲", "采购结算资料乙", "采购结算资料丙"]);
  const calls = [];
  f.deps.lightSummary = fakeLight(calls);
  const r = await runFlow2S2(f.argv, f.deps);
  assert.equal(r.review?.awaitingClearance, true, "全链跑到 G1");
  assert.equal(calls.length, 3);
  for (const it of reg.list(f.root)) {
    const job = listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:${it.itemId}:`)); // A4：身份带指纹后缀
    assert.ok(job, `${it.itemId} 实读任务在册`);
    const jobId = job.jobId;
    assert.equal(job.status, "done", `${jobId} 台账 done`);
    const rc = job.receipts.find((x) => x.gate === "dispatch" && x.status === "done");
    assert.equal(rc.executor, "light-summary");
    assert.equal(rc.model, "fixture-light");
    assert.equal(rc.conversationId, null, "轻量直调无会话");
    assert.ok(Array.isArray(rc.files) && rc.files.length === 1);
    assert.equal(it.status, "已分析");
    const arc = it.receipts.analyzed[0];
    assert.equal(arc.jobId, jobId, "主清单回执挂实读 jobId（J05）");
    assert.equal(arc.executor, "light-summary");
    const snap = JSON.parse(readFileSync(readSnapshotPath(f.runDir, jobId), "utf-8")); // R6：快照按任务身份命名
    assert.equal(snap.executor, "light-summary");
    assert.ok(snap.text.includes("定位摘要"));
  }
});

test("快照恢复：job done＋快照在盘而主清单未推进（崩溃窗口）→ 重跑照快照恢复，零重调", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲", "采购结算资料乙"]);
  const calls = [];
  f.deps.lightSummary = fakeLight(calls);
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls.length, 2);
  // 模拟崩溃窗口：主清单回退到已到位（job 账 done 与快照不动）——重跑须照快照恢复，不重调模型
  const ledgerPath = join(f.root, "资料清单", "主清单.json");
  const rec = JSON.parse(readFileSync(ledgerPath, "utf-8"));
  const target = rec.items.find((i) => i.name === "采购结算资料乙");
  target.status = "已到位";
  target.summary = null;
  target.receipts.read = [];
  target.receipts.analyzed = [];
  writeFileSync(ledgerPath, JSON.stringify(rec, null, 2), "utf-8");
  const calls2 = [];
  f.deps.lightSummary = fakeLight(calls2);
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls2.length, 0, "done 复用照快照恢复，零重调");
  const it = reg.list(f.root).find((i) => i.name === "采购结算资料乙");
  assert.equal(it.status, "已分析");
  assert.ok(it.summary.includes("定位摘要"));
  assert.equal(it.receipts.analyzed[0].executor, "light-summary");
});

test("旧格式快照（agent 会话链产物，无 executor 字段）兼容恢复", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  const calls = [];
  f.deps.lightSummary = fakeLight(calls);
  await runFlow2S2(f.argv, f.deps);
  const it0 = reg.list(f.root)[0];
  const job0 = listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:${it0.itemId}:`));
  const snapPath = readSnapshotPath(f.runDir, job0.jobId); // R6：快照按任务身份命名
  writeFileSync(snapPath, JSON.stringify({ text: summaryJson(it0.itemId, "旧会话链摘要：覆盖 2023 全年。"), conversationId: "c-old-agent", corpusFp: corpusFingerprint(f.root).fp }, null, 2), "utf-8"); // 旧格式无 jobId/contentFp → 语料指纹兜底（仅旧 run）
  const ledgerPath = join(f.root, "资料清单", "主清单.json");
  const rec = JSON.parse(readFileSync(ledgerPath, "utf-8"));
  rec.items[0].status = "已到位";
  rec.items[0].summary = null;
  rec.items[0].receipts.read = [];
  rec.items[0].receipts.analyzed = [];
  writeFileSync(ledgerPath, JSON.stringify(rec, null, 2), "utf-8");
  const calls2 = [];
  f.deps.lightSummary = fakeLight(calls2);
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls2.length, 0);
  const it = reg.list(f.root)[0];
  assert.equal(it.status, "已分析");
  assert.ok(it.summary.includes("旧会话链摘要"));
  assert.equal(it.receipts.analyzed[0].conversationId, "c-old-agent");
});

test("轻量实读失败：job failed 留因、主清单不推进、缺口清单如实列件（不停线）", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲", "采购结算资料乙"]);
  const calls = [];
  const items = reg.list(f.root);
  const failId = items.find((i) => i.name === "采购结算资料乙").itemId;
  f.deps.lightSummary = fakeLight(calls, { failFor: new Set([failId]) });
  const r = await runFlow2S2(f.argv, f.deps);
  assert.equal(r.review?.awaitingClearance, true, "单件实读失败不停线");
  const job = listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:${failId}:`)); // A4：身份带指纹后缀
  assert.ok(job, "失败件任务在册");
  assert.equal(job.status, "failed");
  assert.ok(job.failReason.includes("轻量摘要失败"));
  const failed = reg.list(f.root).find((i) => i.itemId === failId);
  assert.equal(failed.status, "已到位", "失败件不冒充已读/已分析");
  const gapFile = readFileSync(join(f.root, "analysis", "资料缺口清单.md"), "utf-8");
  assert.ok(gapFile.includes("采购结算资料乙") && gapFile.includes("解析文本缺失"));
  assert.equal(reg.list(f.root).filter((i) => i.status === "已分析").length, 1);
});

test("单写者竞态：8 件并发轻量实读（乱序完成）主清单零丢失，版本单调", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲", "采购结算资料乙", "采购结算资料丙", "采购结算资料丁", "采购结算资料戊", "采购结算资料己", "采购结算资料庚", "采购结算资料辛"]);
  const calls = [];
  let n = 0;
  f.deps.lightSummary = async (root, item, opts) => fakeLight(calls, { delayMs: (8 - (n++ % 8)) * 3 })(root, item, opts);
  await runFlow2S2(f.argv, f.deps);
  const items = reg.list(f.root);
  assert.equal(items.filter((i) => i.status === "已分析").length, 8, "8 件全部已分析（主线程串行落账无丢失）");
  for (const it of items) {
    assert.equal(it.receipts.read.length, 1);
    assert.equal(it.receipts.analyzed.length, 1);
  }
  const rec = JSON.parse(readFileSync(join(f.root, "资料清单", "主清单.json"), "utf-8"));
  assert.equal(rec.items.length, 8);
  assert.equal(listJobs(f.runDir, { status: "done" }).filter((j) => j.jobId.startsWith("flow2-s2:read:")).length, 8);
});

test("夹具适配器：lightSummaryViaDispatch 路由回假 dispatch 的 read 分支（既有夹具口径）", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  const seen = [];
  const fakeDispatch = async (_run, agent, _prompt, { requestId }) => {
    seen.push({ agent, requestId });
    return { status: "done", conversationId: `c-${requestId}`, answer: summaryJson("M-001") };
  };
  f.deps.lightSummary = lightSummaryViaDispatch(fakeDispatch);
  await runFlow2S2(f.argv, f.deps);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].agent, "doc-extractor");
  assert.ok(seen[0].requestId.startsWith("flow2-s2:read:M-001:"), "路由回 read 分支（身份带指纹后缀）：" + seen[0].requestId); // A4
  assert.equal(reg.list(f.root)[0].status, "已分析");
});

// ── C6 实读登记面（契约根治第二批）：markRead/markAnalyzed 前验回执 done/摘要/解析产物指针 ──
test("C6：回执 done:true 但摘要为空 → 不标已读/已分析，缺口留痕；resume 照快照复验零重调", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲", "采购结算资料乙"]);
  const badId = reg.list(f.root).find((i) => i.name === "采购结算资料乙").itemId;
  const emptySummary = (item) => item.itemId === badId
    ? `正文。
${JSON.stringify({ itemId: item.itemId, summary: "", limits: "", done: true })}`
    : summaryJson(item.itemId);
  f.deps.lightSummary = fakeLight([], { answerOf: emptySummary });
  const r = await runFlow2S2(f.argv, f.deps);
  assert.equal(r.review?.awaitingClearance, true, "单件登记被拒不收线");
  assert.equal(listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:${badId}:`))?.status, "done", "契约层（done:true）过，登记面独立核验"); // A4：身份带指纹后缀
  assert.equal(reg.get(f.root, badId).status, "已到位", "空摘要不得冒充已读/已分析");
  const gapFile = readFileSync(join(f.root, "analysis", "资料缺口清单.md"), "utf-8");
  assert.ok(gapFile.includes("采购结算资料乙") && gapFile.includes("实读登记核验未过") && gapFile.includes("摘要为空"));
  assert.equal(reg.list(f.root).filter((i) => i.status === "已分析").length, 1);
  // resume：job done＋快照在盘 → 照快照复验，判定稳定、零重调、缺口原因不漂移
  const calls2 = [];
  f.deps.lightSummary = fakeLight(calls2, { answerOf: emptySummary });
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls2.length, 0, "登记被拒的 done job 也有快照，resume 零重调");
  assert.equal(reg.get(f.root, badId).status, "已到位");
  const gapFile2 = readFileSync(join(f.root, "analysis", "资料缺口清单.md"), "utf-8");
  assert.ok(gapFile2.includes("实读登记核验未过") && gapFile2.includes("摘要为空"));
});

test("C6：解析产物指针不在盘 → 不标已分析，缺口留痕（提取失败但会话 done 不再冒充已分析）", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  f.deps.lightSummary = fakeLight([], { skipFile: true });
  const r = await runFlow2S2(f.argv, f.deps);
  assert.equal(r.review?.awaitingClearance, true);
  const it = reg.list(f.root)[0];
  assert.equal(it.status, "已到位");
  const gapFile = readFileSync(join(f.root, "analysis", "资料缺口清单.md"), "utf-8");
  assert.ok(gapFile.includes("实读登记核验未过") && gapFile.includes("不在盘"));
});

test("C6：P1 sidecar 合流——l2 有 parser_version/confidence 时随 analyzed 回执入账", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  const rel = "extracted/jiesuan/l1_text/a.pdf.md";
  mkdirSync(join(f.root, "extracted", "jiesuan", "l1_text"), { recursive: true });
  mkdirSync(join(f.root, "extracted", "jiesuan", "l2_struct"), { recursive: true });
  writeFileSync(join(f.root, rel), "结算单解析文本", "utf-8");
  writeFileSync(join(f.root, "extracted", "jiesuan", "l2_struct", "a.pdf.json"), JSON.stringify({ parse: { parser_version: "mineru@2.5", pages: 12 }, confidence: 0.93 }), "utf-8");
  f.deps.lightSummary = async (_root, item) => ({ text: summaryJson(item.itemId), model: "fixture-light", files: [{ rel, chars: 9, truncated: false }] });
  await runFlow2S2(f.argv, f.deps);
  const it = reg.list(f.root)[0];
  assert.equal(it.status, "已分析");
  assert.deepEqual(it.receipts.analyzed[0].parser, [{ file: rel, parser_version: "mineru@2.5", pages: 12, confidence: 0.93 }]);
});

// ── A4 集成反例（2026-12-07 正确性整改）：崩溃窗口与快照对账 ──
test("A4 崩溃窗口：job done 而结果快照缺失 → 明确对账报缺，不补造历史证明", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  const calls = [];
  f.deps.lightSummary = fakeLight(calls);
  await runFlow2S2(f.argv, f.deps);
  const it = reg.list(f.root)[0];
  const jobX = listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:${it.itemId}:`));
  rmSync(readSnapshotPath(f.runDir, jobX.jobId), { force: true }); // 快照缺失（R6：任务身份命名）
  const ledgerPath = join(f.root, "资料清单", "主清单.json"); // 主清单回退（崩溃在登记前）
  const rec = JSON.parse(readFileSync(ledgerPath, "utf-8"));
  rec.items[0].status = "已到位"; rec.items[0].summary = null;
  rec.items[0].receipts.read = []; rec.items[0].receipts.analyzed = [];
  writeFileSync(ledgerPath, JSON.stringify(rec, null, 2), "utf-8");
  const calls2 = [];
  f.deps.lightSummary = fakeLight(calls2);
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls2.length, 0, "缺快照不重调模型（不赌一次）");
  const gapFile = readFileSync(join(f.root, "analysis", "资料缺口清单.md"), "utf-8");
  assert.ok(gapFile.includes("结果快照缺失") && gapFile.includes("不补造历史证明"), "缺口如实对账");
  assert.equal(reg.list(f.root)[0].status, "已到位", "不标已分析（不补造）");
});

test("A4 坏快照：结果快照损坏 → 报坏快照对账（不猜内容）", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  f.deps.lightSummary = fakeLight([]);
  await runFlow2S2(f.argv, f.deps);
  const it = reg.list(f.root)[0];
  const jobY = listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:${it.itemId}:`));
  writeFileSync(readSnapshotPath(f.runDir, jobY.jobId), "{ 这不是 JSON", "utf-8"); // R6：任务身份命名
  const ledgerPath = join(f.root, "资料清单", "主清单.json");
  const rec = JSON.parse(readFileSync(ledgerPath, "utf-8"));
  rec.items[0].status = "已到位"; rec.items[0].summary = null;
  rec.items[0].receipts.read = []; rec.items[0].receipts.analyzed = [];
  writeFileSync(ledgerPath, JSON.stringify(rec, null, 2), "utf-8");
  await runFlow2S2(f.argv, f.deps);
  const gapFile = readFileSync(join(f.root, "analysis", "资料缺口清单.md"), "utf-8");
  assert.ok(gapFile.includes("结果快照损坏"), "坏快照对账报缺");
});

test("A4 同名同长度换内容：选件可直解时内容变 → 新摘要任务身份真实重派（旧摘要不顶替）", async (t) => {
  const f = mkS2Fixture(t, []);
  mkdirSync(join(f.root, "extracted", "x"), { recursive: true });
  writeFileSync(join(f.root, "extracted", "x", "台账.md"), "内容甲", "utf-8");
  reg.demand(f.root, { name: "extracted/x/台账.md", status: "已到位" }); // 名称即路径（directResolve 直解）
  const callsA = [];
  f.deps.lightSummary = fakeLight(callsA);
  await runFlow2S2(f.argv, f.deps);
  assert.equal(callsA.length, 1);
  const idV1 = callsA[0].jobId;
  // 同名同长度换内容
  writeFileSync(join(f.root, "extracted", "x", "台账.md"), "内容乙", "utf-8");
  const ledgerPath = join(f.root, "资料清单", "主清单.json");
  const rec = JSON.parse(readFileSync(ledgerPath, "utf-8"));
  rec.items.find((i) => i.name === "extracted/x/台账.md").status = "已到位"; // 回退状态触发重跑该件
  writeFileSync(ledgerPath, JSON.stringify(rec, null, 2), "utf-8");
  await runFlow2S2(f.argv, f.deps);
  assert.equal(callsA.length, 2, "选件内容变即真实重派（旧摘要不顶替）");
  assert.notEqual(callsA[1].jobId, idV1, "新任务身份（新号）");
});
// ── R6：结果提交顺序／对账恢复／身份持久绑定（2026-12-08 复核整改）──
const resetItemToArrived = (f, name) => {
  const ledgerPath = join(f.root, "资料清单", "主清单.json");
  const rec = JSON.parse(readFileSync(ledgerPath, "utf-8"));
  const it = rec.items.find((i) => i.name === name);
  it.status = "已到位"; it.summary = null; it.receipts.read = []; it.receipts.analyzed = [];
  writeFileSync(ledgerPath, JSON.stringify(rec, null, 2), "utf-8");
};
const stripDoneLine = (runDir, jobId) => { // 夹具模拟崩溃：完成账未写（抹掉 done 账行，running 为最新态）
  const p = join(runDir, "jobs.jsonl");
  const lines = readFileSync(p, "utf-8").split(/\r?\n/).filter(Boolean);
  const kept = lines.filter((l) => { try { const r = JSON.parse(l); return !(r.op === "job" && r.job?.jobId === jobId && r.job.status === "done"); } catch { return true; } });
  writeFileSync(p, kept.join("\n") + "\n", "utf-8");
};

test("R6 对账恢复：结果快照在盘而完成账未写（崩溃窗口）→ 采快照补账，零重摘要、不永久卡死", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  const calls = [];
  f.deps.lightSummary = fakeLight(calls);
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls.length, 1);
  const it = reg.list(f.root)[0];
  const job = listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:${it.itemId}:`));
  assert.ok(existsSync(readSnapshotPath(f.runDir, job.jobId)), "结果快照先于完成账在盘");
  stripDoneLine(f.runDir, job.jobId); // 完成账未写（结果已存）
  resetItemToArrived(f, "采购结算资料甲");
  const calls2 = [];
  f.deps.lightSummary = fakeLight(calls2);
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls2.length, 0, "孤儿快照对账恢复，零重摘要");
  assert.equal(reg.list(f.root)[0].status, "已分析", "恢复后登记推进（不永久卡死）");
});

test("R6 身份稳定：无关语料增加不漂已有摘要任务身份（语义名＋执行侧自定位绑定）", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  const calls = [];
  f.deps.lightSummary = fakeLight(calls);
  await runFlow2S2(f.argv, f.deps);
  const idV1 = calls[0].jobId;
  // 无关资料增加（语料指纹变，但本件选件未变）
  mkdirSync(join(f.root, "extracted", "unrelated"), { recursive: true });
  writeFileSync(join(f.root, "extracted", "unrelated", "无关件.md"), "与本件无关", "utf-8");
  resetItemToArrived(f, "采购结算资料甲");
  const calls2 = [];
  f.deps.lightSummary = fakeLight(calls2);
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls2.length, 0, "无关语料增加不重摘要");
  const job = listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:`) && j.status === "done");
  assert.equal(job.jobId.replace(/-r\d+$/, ""), idV1.replace(/-r\d+$/, ""), "任务身份不漂（同号复用）");
});

test("R6 反例：绑定选件同名换内容 → 新任务身份真实重派；显式模型变化同样换新号", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  const calls = [];
  f.deps.lightSummary = fakeLight(calls);
  await runFlow2S2(f.argv, f.deps);
  const idV1 = calls[0].jobId;
  const it = reg.list(f.root)[0];
  // 执行侧自定位绑定的选件（fixture-parsed）同名换内容
  const bound = JSON.parse(readFileSync(join(f.runDir, "flow2-s2-reads", `identity-${it.itemId}.json`), "utf-8"));
  assert.ok(bound.files.length, "执行侧选件已绑回身份账本");
  writeFileSync(join(f.root, bound.files[0]), "换内容：同名异文", "utf-8");
  resetItemToArrived(f, "采购结算资料甲");
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls.length, 2, "选件内容变真实重派");
  assert.notEqual(calls[1].jobId.replace(/-r\d+$/, ""), idV1.replace(/-r\d+$/, ""), "新号");
  // 显式模型身份变化 → 新号（不以 seam 存在推导）
  resetItemToArrived(f, "采购结算资料甲");
  f.deps.lightSummaryModel = "another-model";
  await runFlow2S2(f.argv, f.deps);
  assert.equal(calls.length, 3, "模型变化重派");
  assert.notEqual(calls[2].jobId.replace(/-r\d+$/, ""), calls[1].jobId.replace(/-r\d+$/, ""), "模型变更新号");
});

test("R6：结果 hash 绑定进完成账（receipt.resultFp＝快照文本 sha256）", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  f.deps.lightSummary = fakeLight([]);
  await runFlow2S2(f.argv, f.deps);
  const it = reg.list(f.root)[0];
  const job = listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:${it.itemId}:`));
  const rc = job.receipts.find((x) => x.gate === "dispatch" && x.status === "done");
  const snap = JSON.parse(readFileSync(readSnapshotPath(f.runDir, job.jobId), "utf-8"));
  assert.ok(rc.resultFp, "完成账带结果 hash");
  assert.equal(rc.resultFp, snap.resultFp, "账/快照结果 hash 一致");
});
test("R9 重要1：复用分支验结果指纹——快照文本被篡改（resultFp 仍旧值）→ 拒绝采信报缺，不静默采信", async (t) => {
  const f = mkS2Fixture(t, ["采购结算资料甲"]);
  f.deps.lightSummary = fakeLight([]);
  await runFlow2S2(f.argv, f.deps);
  const it = reg.list(f.root)[0];
  const job = listJobs(f.runDir).find((j) => j.jobId.startsWith(`flow2-s2:read:${it.itemId}:`));
  const snapP = readSnapshotPath(f.runDir, job.jobId);
  const snap = JSON.parse(readFileSync(snapP, "utf-8"));
  snap.text = String(snap.text).replace("定位摘要", "篡改摘要"); // 改文本但保留旧 resultFp（模拟落盘后被外改）
  writeFileSync(snapP, JSON.stringify(snap), "utf-8");
  resetItemToArrived(f, "采购结算资料甲");
  const calls2 = [];
  f.deps.lightSummary = fakeLight(calls2);
  await runFlow2S2(f.argv, f.deps);
  const it2 = reg.list(f.root)[0];
  assert.notEqual(it2.status, "已分析", "篡改快照（resultFp 失配）不采信为已分析");
  const gapFile = readFileSync(join(f.root, "analysis", "资料缺口清单.md"), "utf-8");
  assert.ok(/身份失配|快照/.test(gapFile), "复用分支 resultFp 失配报缺留痕");
});
