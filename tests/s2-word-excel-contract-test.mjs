// Word/Excel 验收契约重塑回归（终版方案 §6）：
//   ① planPrompt（Word 粗层）：方向＋风险依据，禁逐条明细/机械步骤/阈值表；
//   ② appPrompt（Excel T13）：核查思路粗 guidance＋验收口径合格契约（管「齐」不管「对」）＋资料指针导航；
//      写死的操作步骤①②③已删；
//   ③ 对齐闸：T13 逐节机检「核查思路」「验收口径」两要素（结构覆盖，通用闸可查），节边界不串扰。
// 运行：node --test tests/s2-word-excel-contract-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planPrompt, appPrompt, s2AlignGate } from "../scripts/flow2-s2.mjs";

const facts = { 被审计单位: "某某商贸有限公司", 审计范围: "2023 年度采购业务全流程", 审计期间: "2023-01-01 至 2023-12-31" };
const programs = [{ id: "P01", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "M-001 摘要" }];

// ── ① Word 粗层 ──
test("planPrompt：粗层方向＋风险依据，禁机械步骤/逐条明细/阈值表", () => {
  const p = planPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, userNote: undefined, currentPlan: undefined, priorYears: [], analyzed: [], gaps: [], programs, domains: [], domainPlan: null });
  assert.ok(p.includes("按审计重点方面粗写"), "保留按方面粗写");
  assert.ok(p.includes("不写逐条明细、不写机械操作步骤、不写阈值表"), "Word 三禁明文");
  assert.ok(p.includes("查什么方向／为什么查（风险依据）／大致思路"), "粗层＝方向＋风险依据＋大致思路");
  assert.ok(p.includes("核查思路（方向性 guidance，不写死操作步骤）"), "执行要素指向核查思路而非步骤");
  assert.ok(p.includes("验收口径（结构/覆盖合格契约）"), "执行要素指向验收口径契约");
  assert.ok(!p.includes("步骤①②③"), "写死步骤①②③已删");
  assert.ok(p.includes("怎么查由执行 agent 自主判断"), "AI-native 自主纪律");
});

// ── ② Excel T13 合格契约 ──
test("appPrompt：T13 核查思路粗 guidance＋验收口径合格契约＋资料指针导航，删写死步骤", () => {
  const p = appPrompt({ projectRoot: "夹具根", runDir: "夹具run", facts, programs, domainFiles: [], analyzed: [], domains: [], domainPlan: null });
  assert.ok(!p.includes("精炼步骤①②③"), "写死的精炼步骤①②③已删");
  assert.ok(p.includes("核查思路＝**粗 guidance**"), "核查思路定位粗 guidance");
  assert.ok(p.includes("不写死操作步骤①②③"), "禁机械步骤明文");
  assert.ok(p.includes("验收口径＝**合格契约（细）**"), "验收口径定位合格契约");
  assert.ok(p.includes("契约管「齐」不管「对」"), "验收口径定位：管齐不管对");
  assert.ok(p.includes("不写死分母/阈值/计算方法"), "不写死分母/阈值/方法（留 agent 判断）");
  assert.ok(p.includes("verifier 独立重算"), "核「对」归 verifier 独立重算");
  assert.ok(p.includes("不预填结果数值"), "答案前置禁令保留");
  assert.ok(p.includes("全量 150 行每行有重算值＋依据＋差异＋判定，全覆盖无空，异常行单列"), "结构/覆盖契约样例在派单里");
  assert.ok(p.includes("资料指针＝导航非指令"), "资料指针导航非指令");
  assert.ok(p.includes("抽样原则"), "抽样原则要素在");
  assert.ok(p.includes("T13 每节必须含「核查思路」与「验收口径」两要素"), "两要素机检告知写手");
});

// ── ③ 对齐闸：T13 结构要素机检（契约管「齐」）──
const PLAN = "# 审计方案（契约夹具）\n\n## 三、审计重点及审计程序\n\nP01 采购订单与入库核对、P02 结算付款核对：方向与风险依据见正文。\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论。".repeat(20) + "\n";
// Excel 验收契约样例（一个程序的验收口径长这样：结构/覆盖要求，无预填结果数值、无写死算法）
const T13_GOOD = "核查思路：按月份方向核对结算金额与考勤记录的一致性，关注跨期与异常月份。\n验收口径：全量 150 行每行有重算值＋依据＋差异＋判定，全覆盖无空；异常行单列并逐条追溯到结算单；两套口径分列不合并。\n资料指针：M-001 结算台账（第 3—12 页明细表）、M-002 考勤汇总。\n抽样原则：全量。\n预期证据：逐行重算明细。\n责任角色：数据分析岗。";
const mkRoot = (t) => {
  const root = mkdtempSync(join(tmpdir(), "s2-contract-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "run", "中间稿"), { recursive: true }); // md 中间稿落 runDir/中间稿（2026-11-25 裁定：不进 deliverables/）
  writeFileSync(join(root, "run", "中间稿", "审计方案.md"), PLAN, "utf-8");
  return root;
};
const writeApp = (root, text) => writeFileSync(join(root, "run", "中间稿", "附表.md"), text, "utf-8");
const progs2 = [...programs, { id: "P02", 事项名称: "结算付款核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "M-002" }];

test("对齐闸：T13 两要素齐全 → 过", (t) => {
  const root = mkRoot(t);
  writeApp(root, `# 方案附表\n\n## T13 程序执行明细\n\n### P01 采购订单与入库核对\n\n${T13_GOOD}\n`);
  assert.deepEqual(s2AlignGate(join(root, "run"), programs), []);
});

test("对齐闸：缺「验收口径」→ 点名退件（Excel 退化成无验收标准的清单即漂移）", (t) => {
  const root = mkRoot(t);
  writeApp(root, "# 方案附表\n\n## T13 程序执行明细\n\n### P01 采购订单与入库核对\n\n核查思路：按月份方向核对。\n");
  const misses = s2AlignGate(join(root, "run"), programs);
  assert.equal(misses.length, 1);
  assert.match(misses[0], /P01 节缺「验收口径」/);
});

test("对齐闸：缺「核查思路」→ 点名退件", (t) => {
  const root = mkRoot(t);
  writeApp(root, "# 方案附表\n\n## T13 程序执行明细\n\n### P01 采购订单与入库核对\n\n验收口径：全量记录逐条有核对结论与依据，覆盖无空。\n");
  const misses = s2AlignGate(join(root, "run"), programs);
  assert.equal(misses.length, 1);
  assert.match(misses[0], /P01 节缺「核查思路」/);
});

test("对齐闸：节边界不串扰——P01 要素齐全不救 P02，T14 的验收口径不冒充 T13 要素", (t) => {
  const root = mkRoot(t);
  writeApp(root, `# 方案附表\n\n## T13 程序执行明细\n\n### P01 采购订单与入库核对\n\n${T13_GOOD}\n\n### P02 结算付款核对\n\n只有方向没有契约。\n\n## T14 执行单元拆分\n\n| 单元号 | 验收口径 |\n|---|---|\n| P02-U1 | 全量记录逐条有结论 |\n`);
  const misses = s2AlignGate(join(root, "run"), progs2);
  assert.equal(misses.length, 2, `P02 缺两要素各点一条：${misses.join("；")}`);
  assert.ok(misses.every((m) => m.includes("P02")));
});

test("对齐闸：缺程序节仍按原口径点名（既有行为不回归）", (t) => {
  const root = mkRoot(t);
  writeApp(root, "# 方案附表\n\n## T13 程序执行明细\n\n### P01 采购订单与入库核对\n\n核查思路：方向。\n验收口径：全量覆盖无空。\n");
  const misses = s2AlignGate(join(root, "run"), progs2);
  assert.equal(misses.length, 1);
  assert.match(misses[0], /缺程序节 P02/);
});