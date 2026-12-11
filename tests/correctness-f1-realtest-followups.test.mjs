// 实测后续修复反例测试（2026-12-09）：三件实测后续根因修复验证。
// F1 agg 上下文溢出：fullView 改 inline 全量结论切片＋禁逐一全读域文件（原 done:false 根因）。
// F2 S1 占位语泄漏内部代号：SUMMARY_PLACEHOLDER 去 "S2" 改业务语言。
// F3 分域过宽：domainPlanPrompt 加域粒度约束（禁 mega 域）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { appBasePartPrompt, APP_BASE_GROUPS, domainPlanPrompt } from "../scripts/flow2-s2.mjs";
import { SUMMARY_PLACEHOLDER } from "../src/materials-human-view.mjs";
import { cleanDisplay } from "../src/human-language.mjs";

const facts = { 被审计单位: "测试单位", 审计范围: "测试范围", 审计期间: "2025-01-01 至 2025-12-31" };
const domainDocs = new Map([
  ["域甲", { domain: "域甲", 分析结论: [{ 结论: "台账记录 100 元与合同 80 元不符，差异 20 元", 依据: "M-001" }], 风险研判: [{ 风险点: "多计服务费", 依据: "M-001", 风险权重: "核心", 证据深度: "高" }], 程序候选: [] }],
  ["域乙", { domain: "域乙", 分析结论: [{ 结论: "结算单缺验收支撑", 依据: "M-002" }], 风险研判: [], 程序候选: [] }],
]);

test("F1：agg fullView 派单 inline 全量分析结论（T9/T11 原料），不再强制逐一全读域文件", () => {
  const agg = appBasePartPrompt({ group: APP_BASE_GROUPS[0], projectRoot: "根", runDir: "run", facts, programs: [], domainFiles: ["analysis/s2-domains/域甲.json", "analysis/s2-domains/域乙.json"], domainDocs, analyzed: [], domains: ["域甲", "域乙"], domainPlan: null, registryMeta: [], gaps: [], overview: [], policyLines: [] });
  assert.ok(agg.includes("台账记录 100 元与合同 80 元不符"), "域甲分析结论 inline 进派单");
  assert.ok(agg.includes("结算单缺验收支撑"), "域乙分析结论 inline 进派单");
  assert.ok(agg.includes("【域甲】") && agg.includes("【域乙】"), "结论带域标签");
  assert.ok(agg.includes("多计服务费"), "风险研判 inline");
  assert.ok(/不要逐一全读/.test(agg), "明示禁逐一全读域文件（防上下文溢出）");
  assert.ok(!/逐一 read，全量视野/.test(agg), "不再强制逐一 read 全量");
});

test("F1：agg fullView 空 domainDocs 不炸（inline 切片空数组兜底）", () => {
  const agg = appBasePartPrompt({ group: APP_BASE_GROUPS[0], projectRoot: "根", runDir: "run", facts, programs: [], domainFiles: [], domainDocs: new Map(), analyzed: [], domains: [], domainPlan: null, registryMeta: [], gaps: [], overview: [], policyLines: [] });
  assert.ok(agg.includes("T9") && agg.includes("T11"), "空域仍出 T9/T11 结构");
});

test("F2：S1 摘要占位语去内部阶段代号（业务语言，机扫合格）", () => {
  assert.equal(SUMMARY_PLACEHOLDER, "待分析后补充");
  assert.ok(!/S2|S1|flow2|管线/.test(SUMMARY_PLACEHOLDER), "占位语不含内部阶段代号/管线词");
  assert.equal(cleanDisplay(SUMMARY_PLACEHOLDER), SUMMARY_PLACEHOLDER, "cleanDisplay 不改占位语");
});

test("F3：domainPlanPrompt 含域粒度约束（禁 mega 域，防下游上下文膨胀）", () => {
  const dp = domainPlanPrompt({ projectRoot: "根", facts, userNote: "", analyzed: [], policyLines: [], overview: [] });
  assert.ok(/域粒度/.test(dp), "含域粒度原则");
  assert.ok(/mega 域|超大域/.test(dp), "禁 mega/超大域");
  assert.ok(/聚焦一条业务链/.test(dp), "每域聚焦一条业务链");
});
// F1-续（2026-12-11）：data/matrix7 输出 maxTokens 截断同族修——分步写推广（agg 已验证有效）。
const mkPrompt = (key) => {
  const group = APP_BASE_GROUPS.find((g) => g.key === key);
  return appBasePartPrompt({ group, projectRoot: "根", runDir: "run", facts, programs: [{ id: "P01", 事项名称: "测试事项", 风险依据: "依据", 合并来源: "域甲", 责任角色: "主责" }], domainFiles: ["analysis/s2-domains/域甲.json"], domainDocs, analyzed: [], domains: ["域甲"], domainPlan: null, registryMeta: [], gaps: [], overview: [], policyLines: [] });
};
test("F1-续：data 派单含分步写（逐表 T2→T6 追加，禁单轮写5表）＋写入规则允许 read 回追加", () => {
  const p = mkPrompt("data");
  assert.ok(/分步写/.test(p), "data 含分步写指令");
  assert.ok(/T4→T5→T6|逐表追加/.test(p), "data 逐表追加");
  assert.ok(/禁单轮一次性构思＋生成5表/.test(p), "禁单轮写5表");
  assert.ok(/read 回该文件追加后续节/.test(p), "写入规则允许 read 回追加");
  assert.ok(!/长表也一次写完整 JSON/.test(p), "data 不再强制单轮一次写完整");
});
test("F1-续：matrix7 派单含分步写（T7 大表分块首批行→追加余行）", () => {
  const p = mkPrompt("matrix7");
  assert.ok(/分步写/.test(p), "matrix7 含分步写");
  assert.ok(/首批风险行|追加其余风险行/.test(p), "T7 分块写");
  assert.ok(/read 回该文件追加后续节/.test(p), "写入规则允许 read 回追加");
});
test("F1-续：cov/matrix8/policy 不被波及（无分步写、保单次写完整规则＝指纹稳定不重派已成功件）", () => {
  for (const key of ["cov", "matrix8", "policy"]) {
    const p = mkPrompt(key);
    assert.ok(!/分步写/.test(p), `${key} 无分步写指令`);
    assert.ok(/长表也一次写完整 JSON/.test(p), `${key} 保留单次写完整规则（指纹不变）`);
  }
});