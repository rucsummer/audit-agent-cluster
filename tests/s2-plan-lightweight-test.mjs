// 方案阶段轻量化专项（终版方案 §2，2026-11-27 第三波）：
//   ① 审计类型判断：domainPlanPrompt 先判类型（AI 判断非硬编码）、按类型取行业 yaml、产物 auditType 字段；
//      auditTypeOf 机读闸缺类型/缺依据 fail-closed；
//   ② 风险→证据深度映射：domPrompt 风险/程序标证据深度（ISA 315 固有风险谱系，方向性不写死步骤），
//      planPrompt 风险附深度、appPrompt T13 预期证据/验收口径附深度提示；
//   ③ 关键资料聚焦：三提示词共用关键资料深读＋其余元数据概览措辞，overview 渲染清单级信息。
// 运行：node --test tests/s2-plan-lightweight-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { domainPlanPrompt, domPrompt, planPrompt, appPrompt, auditTypeOf } from "../scripts/flow2-s2.mjs";

const facts = { 被审计单位: "某某商贸有限公司", 审计范围: "2023 年度采购业务全流程", 审计期间: "2023-01-01 至 2023-12-31" };
const programs = [{ id: "P01", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "M-001 摘要" }];
const auditType = { 类型: "采购合规专项审计", 判断依据: "项目背景为商贸公司采购业务全流程，资料为招标／合同／台账形态" };
const overview = [{ itemId: "M-009", name: "供应商名录", 类型: "台账", 期间: "2023 年度", status: "已到位" }];
const analyzed = [{ itemId: "M-001", name: "采购合同", source: "被审计单位提供", summary: "定位摘要占位" }];

const dp = (extra = {}) => domainPlanPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, userNote: undefined, analyzed, overview, ...extra });
const dom = (extra = {}) => domPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, domain: "合同与订单", userNote: undefined, analyzed, auditType, overview, ...extra });
const plan = (extra = {}) => planPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, userNote: undefined, currentPlan: undefined, priorYears: [], analyzed, gaps: [], programs, domains: [], domainPlan: null, auditType, overview, ...extra });

// ── ① 审计类型判断 ──
test("domainPlanPrompt：先判断审计类型（AI 判断非硬编码），按类型取行业 yaml，产物含 auditType", () => {
  const p = dp();
  assert.ok(p.includes("先判断这是什么审计"), "类型判断先于分域");
  assert.ok(p.includes("IT外包／工程／财务／经责"), "类型示例在派单里（示例非预设表）");
  assert.ok(p.includes("由你判断，无预设类型表"), "类型是 AI 判断非硬编码");
  assert.ok(p.includes("按你判断的审计类型与行业选对应事项库 yaml"), "kb_search 按类型取行业知识");
  assert.ok(p.includes('"auditType":{"类型":"","判断依据"'), "产物结构含 auditType 字段＋判断依据");
  assert.ok(p.includes("auditType 的 类型／判断依据 缺一不可"), "机读闸告知写手");
});

test("auditTypeOf：合法返回类型＋依据（trim）；缺类型/缺依据/空串一律 GATE 停线", () => {
  assert.deepEqual(auditTypeOf({ auditType: { 类型: " 采购合规专项审计 ", 判断依据: " 背景推断 " } }), auditTypeOf({ auditType: { 类型: "采购合规专项审计", 判断依据: "背景推断" } }));
  assert.equal(auditTypeOf({ auditType }).类型, "采购合规专项审计");
  for (const bad of [null, {}, { auditType: {} }, { auditType: { 类型: "财务审计" } }, { auditType: { 判断依据: "背景" } }, { auditType: { 类型: "  ", 判断依据: "背景" } }]) {
    assert.throws(() => auditTypeOf(bad), (e) => e.code === "GATE" && /auditType/.test(e.message), `应停线：${JSON.stringify(bad)}`);
  }
});

test("类型沿链路下放：domPrompt/planPrompt 带类型与判断依据；无类型（显式链条路径）不渲染该行", () => {
  assert.ok(dom().includes(auditType.类型) && dom().includes(auditType.判断依据), "分域派单带类型定向取知识");
  assert.ok(plan().includes(auditType.类型) && plan().includes("项目概况」用人话写明审计类型"), "方案派单带类型且概况写明");
  assert.ok(!dom({ auditType: null }).includes("审计类型（AI 研判"), "无研判产物不编造类型行");
  assert.ok(!plan({ auditType: null }).includes("审计类型（AI 研判"), "同上（方案路）");
});

// ── ② 风险→证据深度映射 ──
test("domPrompt：风险/程序标证据深度（ISA 315 谱系，方向性不写死步骤，读多深下放 JIT）", () => {
  const p = dom();
  assert.ok(p.includes("风险→证据深度映射（ISA 315 固有风险谱系思路）"), "映射纪律明文");
  assert.ok(p.includes("固有风险越高"), "深度随固有风险升降");
  assert.ok(p.includes("只写方向性深度要求，不写死读取步骤"), "方向性非机械步骤");
  assert.ok(p.includes("由执行 agent JIT 据现场判断"), "读多深下放执行 JIT");
  assert.ok(p.includes('"风险研判":[{"风险点":"","依据":"itemId","风险权重":"核心／辅助","证据深度"'), "风险研判结构含证据深度（第六波起权重字段在前）");
  assert.ok(p.includes('"预期证据":"","风险权重":"核心／辅助","证据深度"'), "程序候选结构含证据深度（第六波起权重字段在前）");
});

test("planPrompt：每条风险附证据深度；执行要素预期证据附深度提示", () => {
  const p = plan();
  assert.ok(p.includes("每条风险附风险权重（核心/辅助）与所需证据深度——方向性提示"), "二章风险逐条附深度（第六波起附权重）");
  assert.ok(p.includes("读多深归执行自主判断"), "深度提示不定死读法");
  assert.ok(p.includes("预期证据（附证据深度提示，方向性）"), "执行要素带深度提示");
});

test("appPrompt：T13 证据深度提示按分域候选承接，方向性不写死读取步骤", () => {
  const p = appPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, programs, domainFiles: [], analyzed, domains: [], domainPlan: null });
  assert.ok(p.includes("证据深度提示＝方向性（风险→证据深度映射）"), "T13 深度提示定位");
  assert.ok(p.includes("按分域候选的「证据深度」附深度要求"), "承接分域候选字段（同源不漂移）");
  assert.ok(p.includes("不写死读取步骤，读多深由执行 agent JIT 判断"), "方向性纪律");
});

// ── ③ 关键资料聚焦＋元数据概览 ──
test("三提示词共用关键资料聚焦措辞：关键件深读＋其余元数据概览即可研判，不必等全部细读", () => {
  for (const [name, p] of [["domainPlanPrompt", dp()], ["domPrompt", dom()], ["planPrompt", plan()]]) {
    assert.ok(p.includes("关键资料聚焦"), `${name} 缺关键资料聚焦`);
    assert.ok(p.includes("招标文件／合同／台账结构／制度"), `${name} 缺关键资料范围`);
    assert.ok(p.includes("不必等全部资料细读"), `${name} 缺不等全部细读措辞`);
    assert.ok(p.includes("实读链已建复用缓存，直接消费"), `${name} 缺复用缓存消费措辞`);
  }
});

test("overview 渲染：未分析资料给清单级元数据（类型/期间/状态），空概览不渲染", () => {
  for (const p of [dp(), dom(), plan()]) {
    assert.ok(p.includes("未分析资料元数据概览"), "概览标题在");
    assert.ok(p.includes("M-009《供应商名录》（台账｜期间：2023 年度｜清单状态：已到位）"), "概览行含类型/期间/状态");
  }
  assert.ok(!dp({ overview: [] }).includes("未分析资料元数据概览"), "空概览不增行");
  assert.ok(!dom({ overview: [] }).includes("未分析资料元数据概览"), "同上（分域路）");
});