// C08（方案 §12）＋三分法（feat/rule-layer-reference）：validateProgramRuleScope 契约测试。
// 口径（2026-11-30 用户裁定）：①风险模板降参考——规则层是候选清单非必选菜单，程序可不挂 rule_id
//       （OFF-自定义直接立项：catalog 缺号 / exploratory 免逐程序批准 / legacy 均放行）；
//       ②溯源保留——引用的 rule_id 必须真实存在，禁编造/近似编号（RULE_NOT_FOUND）；
//       ③口径裁定（DH-07 折算分母 / benchmark 权威来源）另闸硬约束，本闸不放宽（见 benchmark-gate-test.mjs）。
//       exploratory/OFF-自定义须 origin/steps/acceptance/budget 四件（内容结构底线）；human 形成待办；
//       不删方法库已有有效范围（范围外引用须说明）；候选规则入库当通用规则仍须验证+人工批准。
import test from "node:test";
import assert from "node:assert/strict";
import { validateProgramRuleScope } from "../src/policy-applicability.mjs";

const RULES = new Set(["AM-CHK-01", "IT-01-01", "WY-03"]);
const META = { "WY-03": { scope: ["物业"] } };

test("catalog 程序引用真实存在的 rule_id → 通过", () => {
  const r = validateProgramRuleScope({ programs: [{ id: "P01", type: "catalog", rule_id: "AM-CHK-01", 事项名称: "x" }], ruleIds: RULES });
  assert.equal(r.ok, true);
  assert.deepEqual(r.violations, []);
});

test("catalog 程序引用不存在的 rule_id → 违规，且不改写程序（禁伪造近似编号）", () => {
  const p = { id: "P02", type: "catalog", rule_id: "AM-CHK-99", 事项名称: "x" };
  const r = validateProgramRuleScope({ programs: [p], ruleIds: RULES });
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.programId === "P02" && v.code === "RULE_NOT_FOUND"));
  assert.equal(p.rule_id, "AM-CHK-99"); // 原样保留，不自动改成相近真实编号
});

test("三分法·风险模板降参考：catalog 无 rule_id → OFF-自定义放行（不强制每程序必挂模板）", () => {
  const r = validateProgramRuleScope({ programs: [{ id: "P03", type: "catalog", 事项名称: "x" }], ruleIds: RULES });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
  assert.deepEqual(r.violations, []);
});

test("exploratory 程序：无 rule_id 合法，须四要素（批准可选，OFF-自定义直接立项）", () => {
  const good = validateProgramRuleScope({
    programs: [{ id: "P04", type: "exploratory", origin: "S2分域分析发现异常波动", steps: ["取数", "比对"], acceptance: "波动成因落清", budget: "2人时", approvalRef: "G1-20261119" }],
    ruleIds: RULES,
  });
  assert.equal(good.ok, true, JSON.stringify(good.violations));
});

test("exploratory 缺 budget → 违规（四件内容结构底线）；缺批准 → 放行（OFF-自定义直接立项）", () => {
  const noBudget = validateProgramRuleScope({
    programs: [{ id: "P05", type: "exploratory", origin: "o", steps: ["s"], acceptance: "a", approvalRef: "G1" }],
    ruleIds: RULES,
  });
  assert.ok(noBudget.violations.some((v) => v.code === "EXPLORATORY_FIELD_MISSING" && /budget/.test(v.detail)));
  // 三分法：不再逐程序人工批准——四件齐全即可，无 approvalRef/approved 也放行（方案整体 G1 审批覆盖）
  const noApproval = validateProgramRuleScope({
    programs: [{ id: "P06", type: "exploratory", origin: "o", steps: ["s"], acceptance: "a", budget: "1人时" }],
    ruleIds: RULES,
  });
  assert.equal(noApproval.ok, true, JSON.stringify(noApproval.violations));
  assert.ok(!noApproval.violations.some((v) => v.code === "EXPLORATORY_UNAPPROVED"));
});

test("human 程序不判违规，但形成人工待办", () => {
  const r = validateProgramRuleScope({ programs: [{ id: "P07", type: "human", 事项名称: "现场盘点监盘" }], ruleIds: RULES });
  assert.equal(r.ok, true);
  assert.ok(r.todos.some((t) => t.programId === "P07" && t.type === "human"));
});

test("规则已有有效范围不删：范围外引用须说明，无说明判违规", () => {
  const bad = validateProgramRuleScope({ programs: [{ id: "P08", type: "catalog", rule_id: "WY-03", domain: "信息化项目" }], ruleIds: RULES, ruleMeta: META });
  assert.ok(bad.violations.some((v) => v.code === "RULE_SCOPE_NOTE_REQUIRED"));
  const good = validateProgramRuleScope({ programs: [{ id: "P08", type: "catalog", rule_id: "WY-03", domain: "信息化项目", scopeNote: "本项目虽非物业域，引用 WY-03 仅比照周期服务验收口径" }], ruleIds: RULES, ruleMeta: META });
  assert.equal(good.ok, true, JSON.stringify(good.violations));
});

test("新增规则候选：未经验证+人工批准不得入库当通用规则", () => {
  const bad = validateProgramRuleScope({ programs: [], ruleIds: RULES, candidateRules: [{ id: "NEW-01", text: "候选规则" }] });
  assert.ok(bad.violations.some((v) => v.code === "CANDIDATE_RULE_UNAPPROVED"));
  const good = validateProgramRuleScope({ programs: [], ruleIds: RULES, candidateRules: [{ id: "NEW-01", text: "候选规则", validated: true, approvedBy: "human" }] });
  assert.equal(good.ok, true);
  assert.ok(good.pendingRegistry.some((c) => c.id === "NEW-01")); // 进待登记清单
  assert.equal(good.ruleIds.has("NEW-01"), false); // 但不并入当轮可用规则集
});

test("历史无类型无 rule_id 程序：兼容放行并计数，不静默当 catalog", () => {
  const r = validateProgramRuleScope({ programs: [{ id: "P09", 事项名称: "旧格式程序" }], ruleIds: RULES });
  assert.equal(r.ok, true);
  assert.equal(r.summary.legacy, 1);
});
// ── 三分法专项（feat/rule-layer-reference，2026-11-30 用户裁定）──
test("三分法·OFF-自定义直接立项：untyped 无 rule_id（legacy 通道）放行，不必 null 交人", () => {
  const r = validateProgramRuleScope({ programs: [{ id: "OFF-01", 事项名称: "规则层未覆盖的新风险", origin: "S2 研判发现" }], ruleIds: RULES });
  assert.equal(r.ok, true, JSON.stringify(r.violations));
  assert.equal(r.summary.legacy, 1);
});

test("三分法·溯源保留：OFF-自定义不得借编造 rule_id 绕过（挂假号仍拦，不改写程序）", () => {
  const p = { id: "OFF-02", type: "catalog", rule_id: "DH-99", 事项名称: "x" };
  const r = validateProgramRuleScope({ programs: [p], ruleIds: RULES });
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.code === "RULE_NOT_FOUND"));
  assert.equal(p.rule_id, "DH-99"); // 原样保留，不自动改成相近真实编号
});

test("三分法·通用性：换规则集（物业册）OFF-自定义与溯源行为一致，不依赖具体编号/行业", () => {
  const WY = new Set(["WY-01", "WY-02"]);
  const off = validateProgramRuleScope({ programs: [{ id: "P10", type: "catalog", 事项名称: "物业新风险" }], ruleIds: WY });
  assert.equal(off.ok, true); // 无 rule_id → OFF-自定义放行
  const fake = validateProgramRuleScope({ programs: [{ id: "P11", type: "catalog", rule_id: "WY-99" }], ruleIds: WY });
  assert.ok(fake.violations.some((v) => v.code === "RULE_NOT_FOUND")); // 编造仍拦
  const real = validateProgramRuleScope({ programs: [{ id: "P12", type: "catalog", rule_id: "WY-01" }], ruleIds: WY });
  assert.equal(real.ok, true); // 真实引用放行
});

test("三分法·库完整性保留：候选规则入库当通用规则仍须验证+人工批准（≠程序级 OFF-自定义）", () => {
  const r = validateProgramRuleScope({ programs: [], ruleIds: RULES, candidateRules: [{ id: "NEW-02", text: "新规则候选" }] });
  assert.ok(r.violations.some((v) => v.code === "CANDIDATE_RULE_UNAPPROVED"));
});

test("三分法·口径裁定另闸：本闸只判模板引用/溯源/结构，不涉基准/折算（DH-07/benchmark 归 benchmark-gate）", () => {
  // OFF-自定义程序即便后续要折算/比对，本闸放行立项；口径对错由 benchmark-gate/基准闸另行硬拦（见 benchmark-gate-test.mjs）。
  const r = validateProgramRuleScope({ programs: [{ id: "P13", type: "exploratory", origin: "折算异常", steps: ["重算"], acceptance: "差异清单", budget: "2h" }], ruleIds: RULES });
  assert.equal(r.ok, true);
  assert.ok(!r.violations.some((v) => /基准|折算|denominator|benchmark/i.test(v.code)));
});
