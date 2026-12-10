// 资料缺口归人审专项（终版方案 §8，2026-11-27 第五波）：
//   ① 元数据级缺口：planPrompt 从主清单全量元数据＋关键资料摘要判缺类/缺期间，明文不深读（深读核缺口归执行阶段）；
//   ② 判定归人审：缺口只是建议（normalizePlanGaps），随 G1 停线送审（interrupt＋checkpoint），确认前主清单零新增；
//   ③ 确认后才落账：registerConfirmedGaps 只登记建议类（拟索取），demand 幂等 resume 不双费；
//   ④ 写保护：投影/返工窗口主清单被越权改写即恢复（keepPrograms/keepFile 同款）；
//   ⑤ 返工缺口面更新：建议清单随方案同版更新，实读失败留痕不丢。
// 运行：node --test tests/s2-gap-human-test.mjs
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S2, planPrompt, normalizePlanGaps, registerConfirmedGaps } from "../scripts/flow2-s2.mjs";
import { acquire } from "../src/control.mjs";
import { humanConfirm } from "../src/gates.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as reg from "../src/materials-registry.mjs";
import { writeFakeDomainPlan } from "./s2-domain-plan-fixture.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";

const facts = { 被审计单位: "某某商贸有限公司", 审计范围: "2023 年度采购业务全流程", 审计期间: "2023-01-01 至 2023-12-31" };
const programs = [{ id: "P01", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "M-001 摘要" }];
const registryMeta = [
  { itemId: "M-001", name: "采购台账", 类型: "台账", 期间: "2023 年度", status: "已分析" },
  { itemId: "M-002", name: "供应商名录", 类型: "名录", 期间: "", status: "已到位" },
];
const plan = (extra = {}) => planPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, userNote: undefined, currentPlan: undefined, priorYears: [], analyzed: [], gaps: [], programs, domains: [], domainPlan: null, auditType: null, overview: [], registryMeta, ...extra });

// ── ① 元数据级缺口提示词 ──
test("planPrompt：缺口研判明文元数据级（主清单全量元数据判缺类/缺期间，不深读；深读核缺口归执行阶段）", () => {
  const p = plan();
  assert.ok(p.includes("资料缺口研判（元数据级，终版方案 §8）"), "元数据级定位明文");
  assert.ok(p.includes("缺哪类资料、缺哪个期间"), "缺类/缺期间判据");
  assert.ok(p.includes("不为核缺口深读资料（深读核缺口归执行阶段）"), "不深读纪律");
  assert.ok(p.includes("资料主清单元数据（全量）"), "全量元数据表（含已分析件）");
  assert.ok(p.includes("M-001《采购台账》（台账｜期间：2023 年度｜清单状态：已分析）"), "元数据行含类型/期间/状态");
  assert.ok(p.includes("M-002《供应商名录》（名录｜期间：未标注｜清单状态：已到位）"), "缺期间如实标未标注");
  assert.ok(p.includes('"gaps":[{"资料名":"","类型":"","期间":"","缺什么":"","找谁要":"","影响程序":""}]'), "回执缺口结构化（可落账字段）");
});

test("planPrompt：缺口只是建议——判定归 G1 人工确认，确认前不入主清单、禁自行登记/修改主清单", () => {
  const p = plan();
  assert.ok(p.includes("缺口只是建议，判定归 G1 人工确认"), "建议定位＋归人审");
  assert.ok(p.includes("确认前不入资料主清单"), "确认前零落账");
  assert.ok(p.includes("不得自行登记或修改资料主清单"), "禁 agent 自改主清单");
  assert.ok(!p.includes('方案如实标"草稿"'), "旧草稿状态措辞已改建议口径");
});

test("planPrompt：空主清单渲染无登记行，不编造元数据", () => {
  const p = plan({ registryMeta: [] });
  assert.ok(p.includes("资料主清单当前无登记条目"), "空册如实声明");
  assert.ok(!p.includes("资料主清单元数据（全量）"), "空册不渲染元数据表");
});

// ── ② 建议归一化 ──
test("normalizePlanGaps：结构化对象与旧文本形态都收，空名丢弃，一律 kind=资料缺口建议", () => {
  const gs = normalizePlanGaps([
    { 资料名: "采购合同清单", 类型: "合同", 期间: "2023 年度", 缺什么: "卷内未见采购合同正本", 找谁要: "被审计单位采购部", 影响程序: "P01" },
    "采购付款管理办法（未提供，制度依据待补）",
    { 资料名: "  " }, {}, "", null,
  ]);
  assert.equal(gs.length, 2);
  assert.deepEqual(gs[0], { itemId: null, kind: "资料缺口建议", name: "采购合同清单", 类型: "合同", 期间: "2023 年度", reason: "卷内未见采购合同正本", next: "被审计单位采购部", 影响程序: "P01" });
  assert.equal(gs[1].name, "采购付款管理办法（未提供，制度依据待补）");
  assert.equal(gs[1].kind, "资料缺口建议");
  assert.deepEqual(normalizePlanGaps(undefined), []);
  assert.deepEqual(normalizePlanGaps("不是数组"), []);
});

// ── ③ 确认后才落账（单元级）──
test("registerConfirmedGaps：只登记建议类（拟索取＋类型/期间＋G1 依据注记）；实读失败/分析失败不登记；重放幂等", () => {
  const root = mkdtempSync(join(tmpdir(), "gap-reg-"));
  try {
    reg.init(root);
    reg.demand(root, { name: "采购台账", status: "已到位" });
    const gaps = [
      ...normalizePlanGaps([{ 资料名: "采购合同清单", 类型: "合同", 期间: "2023 年度", 缺什么: "卷内未见", 找谁要: "采购部", 影响程序: "P01" }, "采购付款管理办法（未提供）"]),
      { itemId: "M-001", kind: "实读失败", name: "采购台账", reason: "解析文本缺失" },
      { itemId: null, kind: "分析失败", name: "分域分析：合同与订单", reason: "派发失败" },
    ];
    const out = registerConfirmedGaps(root, gaps, { decision: "G1-TEST0001" });
    assert.equal(out.length, 2, "只登记两条建议（机械留痕不登记）");
    assert.ok(out.every((r) => r.ok && !r.reused));
    const items = reg.list(root);
    assert.equal(items.length, 3);
    const contract = items.find((i) => i.name === "采购合同清单");
    assert.equal(contract.status, "拟索取");
    assert.equal(contract.source, "S2缺口建议（G1确认）");
    assert.equal(contract.类型, "合同");
    assert.equal(contract.期间, "2023 年度");
    assert.ok(contract.note.includes("G1确认缺口（G1-TEST0001）") && contract.note.includes("找谁要：采购部"));
    assert.ok(!items.some((i) => i.name.includes("分域分析")), "分析失败非资料需求不入册");
    const ver = JSON.parse(readFileSync(join(root, "资料清单", "主清单.json"), "utf-8")).version;
    const out2 = registerConfirmedGaps(root, gaps, { decision: "G1-TEST0001" });
    assert.ok(out2.every((r) => r.reused), "重放全复用");
    assert.equal(reg.list(root).length, 3, "重放不双登");
    assert.equal(JSON.parse(readFileSync(join(root, "资料清单", "主清单.json"), "utf-8")).version, ver, "重放零写入（resume 不双费）");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ── 假 host 端到端夹具（同 s2-light-summary 形态：轻量实读 seam＋真审改回路）──
const BRIEF = "# 项目名片\n\n- 被审计单位：某某商贸有限公司。\n- 审计范围：2023 年度采购业务全流程。\n- 审计期间：2023-01-01 至 2023-12-31。\n";
const PLAN_MD = "# 审计方案（缺口夹具）\n\n## 三、审计重点及审计程序\n\nP001 采购订单与入库核对：核查采购订单与入库记录的一致性，执行明细见附表。\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论。".repeat(20) + "\n";
const APP_MD = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n核查思路：按月份方向核对采购订单与入库记录的一致性；验收口径：全量十二个月逐月有核对结论与依据，覆盖无空，异常月份单列。\n";
const PROPOSAL = { 资料名: "采购合同清单", 类型: "合同", 期间: "2023 年度", 缺什么: "卷内未见采购合同正本", 找谁要: "被审计单位采购部", 影响程序: "P001" };
const planAnswer = (gaps) => JSON.stringify({ segment: "flow2-s2", plan: "deliverables/审计方案.md", gaps, done: true });

const mkFixture = (t, { planGaps = [PROPOSAL, "采购付款管理办法（未提供，制度依据待补）"], failRead = "采购结算资料乙", rogueLedgerWrite = false } = {}) => {
  const base = mkdtempSync(join(tmpdir(), "s2-gap-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), BRIEF, "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  reg.init(root);
  for (const n of ["采购结算资料甲", "采购结算资料乙"]) reg.demand(root, { name: n, status: "已到位" });
  const failItem = reg.list(root).find((i) => i.name === failRead);
  const state = { calls: [], lightCalls: [], xlsxRenders: 0, reworkGaps: null };
  const answers = {
    "ans-domain-plan": JSON.stringify({ segment: "flow2-s2-domain-plan", domains: 5, done: true }),
    "ans-dom": JSON.stringify({ segment: "flow2-s2-dom", domain: "夹具域", proposals: 1, done: true }),
    "ans-merge": JSON.stringify({ segment: "flow2-s2-merge", programs: 1, done: true }),
    "ans-plan": planAnswer(planGaps),
    "ans-scribe": JSON.stringify({ segment: "scribe-archive", stage: "S2", newFacts: 0, pending: 0, done: true }),
  };
  const deps = {
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => answers[s.answer] ?? "",
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => { state.xlsxRenders++; },
    spawnPy: async (_script, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake-office", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
    hrcGate: async () => ({ pass: true, exitCode: 0 }),
    inspectOffice: async () => ({ ok: true, fake: true }),
    reviewDeliverable: (run, o) => realReview(run, o),
    now: () => Date.now(),
    lightSummary: async (_root, item) => {
      state.lightCalls.push(item.itemId);
      if (failItem && item.itemId === failItem.itemId) throw new Error("夹具注入：解析文本缺失");
      return { text: `摘要正文。\n${JSON.stringify({ itemId: item.itemId, summary: "定位摘要：覆盖 2023 全年共 12 个月。", limits: "无", done: true })}`, model: "fixture-light", files: [] };
    },
    dispatch: null, // 下方包装后注入（新契约写手走 withWritingContract；state.calls 在外层记录）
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
      if (requestId === "flow2-s2:plan:r1") {
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN_MD, "utf-8");
        return { status: "done", conversationId: "c-plan-r1", answer: "ans-plan-r1" };
      }
      if (requestId === "flow2-s2:app:r1") {
        writeFileSync(join(runDir, "中间稿", "附表.md"), APP_MD, "utf-8");
        return { status: "done", conversationId: "c-app-r1", answer: "ans-plan-r1" };
      }
      if (agent === "plan-writer" && requestId.startsWith("flow2-s2:plan:")) {
        if (rogueLedgerWrite) reg.demand(root, { name: "越权登记件", source: "rogue" }); // 投影窗口越权写主清单：keepFile 须恢复
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN_MD, "utf-8");
        return { status: "done", conversationId: "c-plan", answer: "ans-plan" };
      }
      if (agent === "audit-scientist" && requestId.startsWith("flow2-s2:app:")) { // 返工路（align）：整件改写
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "附表.md"), APP_MD, "utf-8");
        return { status: "done", conversationId: "c-app", answer: "ans-plan" };
      }
      if (requestId.startsWith("flow2-scribe:archive:")) return { status: "done", conversationId: "c-scribe", answer: "ans-scribe" };
    { const _rb = handleReviewDispatch(agent, requestId, _prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  const wrapped = withWritingContract(handler, { root, runDir, programs: PROG_ARR, planGaps, onIntercept: (rid) => { if (rogueLedgerWrite && rid.startsWith("flow2-s2:plan:skel:")) reg.demand(root, { name: "越权登记件", source: "rogue" }); } });
  deps.dispatch = async (run, agent, prompt, opts = {}) => { state.calls.push(opts.requestId); return wrapped(run, agent, prompt, opts); };
  answers["ans-plan-r1"] = planAnswer(state.reworkGaps ?? [PROPOSAL]);
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"];
  const run = () => runFlow2S2(argv, deps);
  const confirm = (matterTag) => syntheticConfirm(runDir, { stage: "S2", g: "G1", matter: `审计方案与程序确认｜批次 ${matterTag}`, approver: "gap-op" });
  const gapFile = () => readFileSync(join(root, "analysis", "资料缺口清单.md"), "utf-8");
  const ledgerVersion = () => JSON.parse(readFileSync(join(root, "资料清单", "主清单.json"), "utf-8")).version;
  return { root, runDir, deps, state, run, confirm, gapFile, ledgerVersion, answers, failItem };
};

// ── ④ 端到端：建议停 G1 → 确认前零落账 → 确认后登记 → resume 不双费 ──
test("缺口建议停 G1（interrupt）：确认前主清单零新增；人工确认后登记拟索取；resume 零重派零双登", async (t) => {
  const f = mkFixture(t);
  const r1 = await f.run();
  assert.equal(r1.review?.awaitingClearance, true, "缺口建议随方案停 G1 等人工确认");
  assert.equal(r1.gaps.length, 3, "1 实读失败留痕＋2 建议");
  assert.ok(r1.gaps.some((g) => g.kind === "实读失败" && g.name === "采购结算资料乙"));
  assert.ok(r1.gaps.filter((g) => g.kind === "资料缺口建议").length === 2);
  const gf = f.gapFile();
  assert.ok(gf.includes("建议稿") && gf.includes("待人工确认") && gf.includes("判定归人工"), "建议稿口径");
  assert.ok(gf.includes("采购合同清单") && gf.includes("期间：2023 年度") && gf.includes("找谁要：被审计单位采购部"), "建议要素齐全");
  assert.ok(gf.includes("采购结算资料乙") && gf.includes("解析文本缺失"), "实读失败留痕分节保留");
  const items1 = reg.list(f.root);
  assert.equal(items1.length, 2, "确认前主清单零新增");
  assert.ok(!items1.some((i) => i.name.includes("采购合同清单") || i.name.includes("采购付款管理办法")), "建议未落账");
  assert.ok(!items1.some((i) => i.status === "拟索取"), "无拟索取新件");

  f.confirm(r1.review.matterTag);
  f.state.calls = []; f.state.lightCalls = [];
  const rendersBefore = f.state.xlsxRenders;
  const r2 = await f.run();
  assert.equal(r2.review?.approved, true, "人工确认后通过");
  const items2 = reg.list(f.root);
  assert.equal(items2.length, 4, "确认后两条建议登记入册");
  const contract = items2.find((i) => i.name === "采购合同清单");
  assert.equal(contract.status, "拟索取");
  assert.equal(contract.source, "S2缺口建议（G1确认）");
  assert.equal(contract.类型, "合同");
  assert.equal(contract.期间, "2023 年度");
  assert.ok(contract.note.includes("G1确认缺口"), "注记挂 G1 裁决依据");
  assert.ok(items2.find((i) => i.name.includes("采购付款管理办法")), "文本形态建议同样落账");
  assert.equal(items2.find((i) => i.name === "采购结算资料乙").status, "已到位", "实读失败件不重复登记不冒充已读");
  assert.equal(f.state.xlsxRenders, rendersBefore + 2, "失败件重试留痕重派生＋新登记重派生各一次");
  assert.deepEqual(f.state.lightCalls, [f.failItem.itemId], "resume 只重试失败件（neverRan 恢复语义），已完成件零重调");
  assert.ok(f.state.calls.every((rid) => rid.startsWith("flow2-scribe:archive:")), `确认跑除归档外零重派：${f.state.calls.join("、")}`);

  const ver = f.ledgerVersion();
  f.state.calls = []; f.state.lightCalls = [];
  const r3 = await f.run();
  assert.equal(r3.review?.approved, true, "checkpoint 命中续跑通过");
  assert.equal(reg.list(f.root).length, 4, "重跑不双登");
  assert.equal(f.ledgerVersion(), ver, "重跑主清单零写入");
  assert.equal(f.state.calls.length, 0, "重跑零派发（含归档幂等）");
  assert.deepEqual(f.state.lightCalls, [f.failItem.itemId], "重跑仅失败件恢复重试");
});

// ── ⑤ 返工缺口面更新：建议随方案同版更新，机械留痕不丢 ──
test("G1 返工：建议清单按返工回执更新（撤下的不登记），实读失败留痕保留；确认前仍零落账", async (t) => {
  const f = mkFixture(t);
  const r1 = await f.run();
  assert.equal(r1.review?.awaitingClearance, true);
  f.state.reworkGaps = [PROPOSAL]; // 返工撤下第二条建议
  f.answers["ans-plan-r1"] = JSON.stringify({ segment: "flow2-s2", plan: "deliverables/审计方案.md", gaps: [PROPOSAL], done: true });
  mkdirSync(join(f.root, "反馈"), { recursive: true });
  writeFileSync(join(f.root, "反馈", "S2.md"), "缺口建议第二条撤下：制度已在卷，不必索取。\n", "utf-8");
  const r2 = await f.run();
  assert.equal(r2.review?.awaitingClearance, true, "返工后仍须人工确认（F03）");
  assert.ok(f.state.calls.includes("flow2-s2:plan:r1"), "返工派发在案");
  const gf = f.gapFile();
  assert.ok(gf.includes("采购合同清单"), "保留的建议在");
  assert.ok(!gf.includes("采购付款管理办法"), "撤下的建议不在");
  assert.ok(gf.includes("采购结算资料乙") && gf.includes("解析文本缺失"), "机械留痕不随返工丢");
  assert.equal(reg.list(f.root).length, 2, "返工后确认前仍零落账");
  f.confirm(r2.review.matterTag);
  const r3 = await f.run();
  assert.equal(r3.review?.approved, true);
  const items = reg.list(f.root);
  assert.equal(items.length, 3, "只登记保留的一条建议");
  assert.ok(items.some((i) => i.name === "采购合同清单" && i.status === "拟索取"));
  assert.ok(!items.some((i) => i.name.includes("采购付款管理办法")), "撤下的建议不落账");
});

// ── ⑥ 写保护：投影窗口越权写主清单即恢复 ──
test("投影窗口主清单写保护：plan-writer 越权登记即被恢复（缺口判定归人审，agent 不得自改）", async (t) => {
  const f = mkFixture(t, { rogueLedgerWrite: true });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  const items = reg.list(f.root);
  assert.ok(!items.some((i) => i.name === "越权登记件"), "越权登记被恢复清除");
  assert.equal(items.length, 2);
});

// ── ⑦ 无缺口不出清单（既有口径回归）──
test("无缺口建议且无实读失败：不出资料缺口清单，主清单不动", async (t) => {
  const f = mkFixture(t, { planGaps: [], failRead: null });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  assert.equal(r.gaps.length, 0);
  assert.ok(!existsSync(join(f.root, "analysis", "资料缺口清单.md")), "无缺口不出清单");
  assert.equal(reg.list(f.root).length, 2);
});