// 通用风险导向重balance专项（2026-11-27 第六波）：
//   ① 分域/程序由风险权重驱动：方法论＋背景判重要性占主导（约七成），资料只定可行性（约三成）；
//      明文「资料齐全≠风险重要，资料存在不决定风险权重；资料齐但风险边缘归辅助核查项，不单独成大域」；
//   ② 通用性：权重纪律不预设任何具体审计类型的核心/边缘风险，换类型由 AI 据类型知识重判；
//   ③ 核心/辅助分级：域/风险/程序带通用「风险权重」字段，与第三波证据深度配套（权重管该不该重点查，深度管查多深）；
//   ④ 投影承接：方案/附表渲染权重（有字段才渲染，显式链条不编造），T15 加列、T13 照录候选权重。
// 运行：node --test tests/s2-risk-weight-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { domainPlanPrompt, domPrompt, planPrompt, appPrompt } from "../scripts/flow2-s2.mjs";
import { writeFakeDomainPlan, FAKE_DOMAINS } from "./s2-domain-plan-fixture.mjs";

const facts = { 被审计单位: "某某商贸有限公司", 审计范围: "2023 年度采购业务全流程", 审计期间: "2023-01-01 至 2023-12-31" };
const analyzed = [{ itemId: "M-001", name: "采购合同", source: "被审计单位提供", summary: "定位摘要占位" }];
const auditType = { 类型: "采购合规专项审计", 判断依据: "项目背景为商贸公司采购业务全流程" };
const programs = [{ id: "P01", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "M-001 摘要" }];

const dp = () => domainPlanPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, userNote: undefined, analyzed, overview: [] });
const dom = () => domPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, domain: "合同与订单", userNote: undefined, analyzed, auditType, overview: [] });
const weightLineOf = (p) => p.split("\n").find((l) => l.startsWith("风险权重研判"));

// ── ① 风险权重驱动（输入权重：方法论主导，资料只定可行性）──
test("domainPlanPrompt：先据类型＋背景＋方法论＋KB 判核心风险与权重，资料降为可行性输入", () => {
  const p = dp();
  assert.ok(p.includes("先据审计类型＋项目背景＋审计方法论＋知识库行业知识"), "重要性研判的输入四件");
  assert.ok(p.includes("这一步占主导（约七成）"), "方法论＋背景判重要性占主导");
  assert.ok(p.includes("资料降为可行性输入（约三成）"), "资料只定可行性");
  assert.ok(p.includes("有无证据可查、证据在哪"), "可行性＝能查什么/证据在哪");
  assert.ok(p.includes('"风险权重":"核心／辅助"'), "域产物结构含风险权重字段");
});

test("资料不决定权重：两派单明文「资料齐全≠风险重要」，边缘事项归辅助核查不单独成大域/不立重点程序", () => {
  for (const [name, p] of [["domainPlanPrompt", dp()], ["domPrompt", dom()]]) {
    assert.ok(p.includes("资料齐全≠风险重要"), `${name} 缺资料齐全≠风险重要`);
    assert.ok(p.includes("资料存在不决定风险权重"), `${name} 缺资料存在不决定权重`);
    assert.ok(p.includes("资料齐但风险边缘的事项归辅助核查项，不单独成大域、不立重点程序"), `${name} 缺边缘归辅助措辞`);
  }
  assert.ok(dom().includes("核心风险立重点程序，边缘合规归辅助核查项，资料只供可行性与证据指针"), "程序候选同受权重驱动");
});

// ── ② 通用性自检（不硬编码任何具体类型的核心/边缘风险）──
test("通用性：权重纪律不预设具体风险清单，核心/辅助由 AI 据审计类型知识判断、换类型重判", () => {
  for (const p of [dp(), dom()]) {
    assert.ok(p.includes("不预设任何具体风险清单"), "明文不预设清单");
    assert.ok(p.includes("核心/辅助由你据审计类型知识判断"), "AI 据类型知识自判");
    assert.ok(p.includes("同一事项换一种审计类型权重就不同，须按本项目类型重判"), "换类型重判（社保边缘是判出的结果不是预设）");
    assert.ok(p.includes("不得套用其他类型的核心风险清单"), "禁跨类型套清单");
  }
});

test("通用性：权重纪律行零具体类型/风险名词，两派单同一措辞（单源常量）", () => {
  const a = weightLineOf(dp()), b = weightLineOf(dom());
  assert.ok(a && b, "两派单都有权重纪律行");
  assert.equal(a, b, "同一常量措辞，不分叉");
  for (const noun of ["社保", "公积金", "劳动合同", "IT外包", "工程", "物业", "商业", "结算", "招标", "薪酬", "存货"]) {
    assert.ok(!a.includes(noun), `权重纪律行出现具体类型/风险名词「${noun}」＝硬编码`);
  }
  // 全派单也不得出现具体类型风险断言（类型示例允许，风险断言不允许）
  for (const p of [dp(), dom()]) {
    assert.ok(!/社保/.test(p), "派单不得出现社保类具体风险断言");
    assert.ok(!/IT\s*外包[^。\n]{0,20}(核心|边缘|辅助)/.test(p), "不得断言某类型的核心/边缘风险");
  }
});

// ── ③ 核心/辅助分级（通用字段，与证据深度配套）──
test("domPrompt：风险研判与程序候选都带风险权重字段，与证据深度配套各标各的", () => {
  const p = dom();
  assert.ok(p.includes('"风险研判":[{"风险点":"","依据":"itemId","风险权重":"核心／辅助","证据深度"'), "风险研判结构：权重＋深度");
  assert.ok(p.includes('"预期证据":"","风险权重":"核心／辅助","证据深度"'), "程序候选结构：权重＋深度");
  assert.ok(p.includes("权重管该不该重点查，深度管查多深，各标各的、不得互相替代"), "权重×深度分工明文");
  assert.ok(p.includes("每条风险附「风险权重」（核心／辅助，据审计类型＋方法论判，资料齐全不改权重）"), "任务1 风险附权重");
  assert.ok(p.includes("每程序标「风险权重」承接对应风险"), "任务2 程序承接风险权重");
});

test("夹具分级样例：分域研判产物每域带风险权重，核心/辅助两种取值都供到", () => {
  const base = mkdtempSync(join(tmpdir(), "s2-rw-"));
  try {
    const plan = writeFakeDomainPlan(base);
    assert.equal(plan.domains.length, FAKE_DOMAINS.length);
    for (const d of plan.domains) assert.ok(["核心", "辅助"].includes(d.风险权重), `域「${d.域名}」权重取值非法`);
    assert.ok(plan.domains.some((d) => d.风险权重 === "核心"), "有核心域样例");
    assert.ok(plan.domains.some((d) => d.风险权重 === "辅助"), "有辅助域样例");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ── ④ 投影承接（权重到 G1 人审可见；无字段不编造）──
const domainPlan = { domains: [
  { 域名: "甲域", 覆盖业务环节: "甲环节", 风险依据: "M-001", 风险权重: "核心", 分域理由: "核心风险" },
  { 域名: "乙域", 覆盖业务环节: "乙环节", 风险依据: "M-001", 风险权重: "辅助", 分域理由: "辅助合规" },
] };
const plan = (dp2) => planPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, userNote: undefined, currentPlan: undefined, priorYears: [], analyzed, gaps: [], programs, domains: ["甲域", "乙域"], domainPlan: dp2, auditType, overview: [], registryMeta: [] });
const app = (dp2) => appPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, programs, domainFiles: [], analyzed, domains: ["甲域", "乙域"], domainPlan: dp2 });

test("planPrompt：域划分渲染核心/辅助分级；二章风险附权重、三章方面按权重组织", () => {
  const p = plan(domainPlan);
  assert.ok(p.includes("甲域：覆盖甲环节；风险权重：核心；"), "核心域渲染权重");
  assert.ok(p.includes("乙域：覆盖乙环节；风险权重：辅助；"), "辅助域渲染权重");
  assert.ok(p.includes("每条风险附风险权重（核心/辅助）与所需证据深度"), "二章权重＋深度配套");
  assert.ok(p.includes("方面归类按风险权重组织——核心风险域成重点方面，辅助合规归辅助核查项，不因资料齐全升格为重点"), "三章按权重布重点");
});

test("投影不编造：域产物无风险权重字段（显式链条/旧产物）时不渲染权重段", () => {
  const noWeight = { domains: domainPlan.domains.map(({ 风险权重, ...rest }) => rest) };
  assert.ok(!plan(noWeight).includes("风险权重："), "方案投影无字段不渲染");
  assert.ok(!app(noWeight).includes("风险权重："), "附表投影无字段不渲染");
});

test("appPrompt：T15 加风险权重列并渲染；T13 要素含权重、照录分域候选（与深度配套）", () => {
  const p = app(domainPlan);
  assert.ok(p.includes("甲域｜覆盖业务环节：甲环节｜风险权重：核心｜"), "T15 事实源行渲染权重");
  assert.ok(p.includes("每域一行：域名｜覆盖业务环节｜风险权重｜风险依据｜分域理由"), "T15 表列含权重");
  assert.ok(p.includes("判不出的写「未标注」"), "无研判不编造权重");
  assert.ok(p.includes("节内要素：风险权重／风险依据／目标"), "T13 要素含权重");
  assert.ok(p.includes("风险权重＝核心／辅助标识照录分域候选的「风险权重」（权重管该不该重点查，证据深度管查多深，两者配套）"), "T13 权重承接候选");
});