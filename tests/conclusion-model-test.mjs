// 结论模型统一回归（2026-11-30，feat/conclusion-model）：
//   机闸层C——finding 与 confirmed 同卡 negativeImpact+consequenceEvidence，闸在问题清单出生处（发 ISS 号前）；
//   语义层3态——状态收敛证实/证伪/信息不足，finding 合理性身份走差异类型列；
//   三清单闭环——覆盖闸（核查==疑点）+ 闭合闸（问题清单==核查承诺）；问题清单五要素列接齐。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateCheck } from "../scripts/flow2-s3.mjs";
import { assertIntegrity } from "../src/index-check.mjs";
import { write问题清单, ISSUE_COLUMNS, readSheetRows } from "../src/deliverables.mjs";

// 合格基准夹具（差异论断须挂权威基准，gold 闸）——与 s3-subject-consequence-gate-test 同源口径
const BM = {
  basis: "服务月数＝实际服务天数÷22（每月按22天折算）", source: "招标文件第五章4.2（3）",
  ref: "第五章4.2（3）", quote: "每天费用标准＝整月费用标准／22", denominator: "22天／月（招标文件约定）",
};
const PACK = {
  facts: "白描事实：3名在岗人员专业背景与岗位要求不一致", evidence: [{ file: "extracted/x.md" }],
  trail: [{ read: "人员花名册", conclusion: "专业与岗位差异明显" }], detailTables: [{ table: "明细", rows: 3, columns: ["姓名"] }],
  benchmark: BM,
};

// ── 机闸层C：finding 同闸 + 闸位置（三要件不齐不得发 ISS）──
test("finding 缺 negativeImpact 拒（免检通道关闭，闸在发号前）", () => {
  const r = validateCheck("P01", { ...PACK, checkId: "P01-C1", conclusion: "finding", subjectEntity: "被审计单位", consequenceEvidence: "错配人员实际上岗交付考勤", doubtBasis: "专业与岗位匹配性存疑" });
  assert.equal(r.ok, false); assert.match(r.reason, /negativeImpact/);
});
test("finding 缺 consequenceEvidence 拒（自述风险/风险论证不能过闸）", () => {
  const r = validateCheck("P01", { ...PACK, checkId: "P01-C1", conclusion: "finding", subjectEntity: "被审计单位", negativeImpact: "服务质量风险", doubtBasis: "专业与岗位匹配性存疑" });
  assert.equal(r.ok, false); assert.match(r.reason, /consequenceEvidence/);
});
test("finding 三要件齐 → 过闸（入问题通道，资格与 confirmed 同门槛）", () => {
  const r = validateCheck("P01", { ...PACK, checkId: "P01-C1", conclusion: "finding", subjectEntity: "被审计单位", negativeImpact: "服务质量风险已物化（错配人员实际上岗交付）", consequenceEvidence: "错配人员考勤/排班/交付记录", doubtBasis: "音乐学专业从事IT岗，匹配性存疑" });
  assert.equal(r.ok, true);
});
test("退件语明示降级去处（insufficient/refuted，不再降 suspect 终局）", () => {
  const r = validateCheck("P01", { ...PACK, checkId: "P01-C1", conclusion: "finding", subjectEntity: "被审计单位", negativeImpact: "服务质量风险" });
  assert.equal(r.ok, false); assert.match(r.reason, /insufficient|refuted/);
});

// ── 存量重演（试点项目 ISS-2/ISS-3，示意非改判；冻结片段字节不动，走人工收口重定性）──
test("存量 ISS-2 重演：六期无甲方章 finding 补后果证据（签署页原件＋据以付款）→ 过闸可转证实", () => {
  const r = validateCheck("P01", { ...PACK, checkId: "P01-C2", conclusion: "finding", subjectEntity: "被审计单位",
    negativeImpact: "结算确认控制失效（六期结算单无甲方章仍被确认并据以付款，签批授权无佐证）",
    consequenceEvidence: "六期结算单签署页原件（甲方盖章栏无章）＋结算流程据以付款记录",
    doubtBasis: "六期结算单甲方盖章栏均无章，结算确认形式存疑" });
  assert.equal(r.ok, true, "ISS-2 缺的是字段不是事实，补三要件即过闸");
});
test("存量 ISS-3 重演：台账期间后被改 finding 影响未证实（无后果证据）→ 闸拒，降信息不足＋取证方向", () => {
  const r = validateCheck("P01", { ...PACK, checkId: "P01-C3", conclusion: "finding", subjectEntity: "被审计单位",
    negativeImpact: "结算依据真实性风险（内容是否被改、结算是否受影响均未证实）",
    doubtBasis: "台账属性载期间后被保存、保存者＝招标人联系人，编制主体归属存疑" });
  assert.equal(r.ok, false, "ISS-3 纯风险论证无实际行为证据，不得进问题清单");
  assert.match(r.reason, /consequenceEvidence/);
});

// ── 三清单闭环对账闸（index-check.assertIntegrity，纯机判）──
const DISP = "处置(进问题清单ISS-xxx/关闭/转资料索取M-xxx)";
test("覆盖闸：疑点 SUS-2 无核查行 → coverage 违规（所有疑点无一遗漏）", () => {
  const v = assertIntegrity({ 疑点清单: [{ "疑点编号(SUS-xxx)": "SUS-1" }, { "疑点编号(SUS-xxx)": "SUS-2" }], 核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1" }] });
  assert.ok(v.some((x) => x.rule === "coverage" && x.id === "SUS-2"));
});
test("覆盖闸：核查全覆盖疑点 → 无 coverage 违规", () => {
  const v = assertIntegrity({ 疑点清单: [{ "疑点编号(SUS-xxx)": "SUS-1" }], 核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1" }] });
  assert.ok(!v.some((x) => x.rule === "coverage"));
});
test("闭合闸：核查承诺进问题清单 ISS-2 但问题清单无 → closure 违规（承诺未兑现）", () => {
  const v = assertIntegrity({ 核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1", [DISP]: "进问题清单ISS-2" }], 问题清单: [{ "问题编号(ISS-xxx)": "ISS-1" }] });
  assert.ok(v.some((x) => x.rule === "closure" && x.id === "ISS-2"));
});
test("闭合闸：问题清单 ISS-9 无核查承诺 → closure 违规（来源断裂）", () => {
  const v = assertIntegrity({ 核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1", [DISP]: "关闭" }], 问题清单: [{ "问题编号(ISS-xxx)": "ISS-9" }] });
  assert.ok(v.some((x) => x.rule === "closure" && x.id === "ISS-9"));
});
test("闭合闸：承诺==兑现 → 无 closure 违规", () => {
  const v = assertIntegrity({ 核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1", [DISP]: "进问题清单ISS-1" }], 问题清单: [{ "问题编号(ISS-xxx)": "ISS-1" }] });
  assert.ok(!v.some((x) => x.rule === "closure"));
});
test("闭合闸：S4 未产问题清单（问题清单空）→ 不前置误判 closure", () => {
  const v = assertIntegrity({ 核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1", [DISP]: "进问题清单ISS-1" }] });
  assert.ok(!v.some((x) => x.rule === "closure"));
});

// ── 问题清单五要素列接齐（台账版 analysis/问题清单.xlsx，新列＋可填实）──
test("问题清单五要素列接齐：差距/差异类型新列在列集，标准/影响/归因可填实（非硬编码待查）", async () => {
  assert.ok(ISSUE_COLUMNS.includes("差距(约定/应然vs实际,差多少)"), "差距列入列集");
  assert.ok(ISSUE_COLUMNS.includes("差异类型(数据/合理性/违规违法)"), "差异类型列入列集");
  const root = mkdtempSync(join(tmpdir(), "p1e-issue-"));
  await write问题清单([{
    "问题编号(ISS-xxx)": "ISS-1", "标题(事项+后果/金额)": "六期结算单无甲方盖章确认",
    "事实(主体+动作+期间+金额,完整句)": "被审计单位六期结算单甲方盖章栏均无章（2023年度）",
    "标准(制度名称+条款号+条文原文摘录+版本/时效核对结论)": "结算管理办法 第5条 「结算须经甲方盖章确认」",
    "差距(约定/应然vs实际,差多少)": "约定须甲方盖章 vs 实际六期均无章",
    "影响(后果;金额类列问题金额+损失/敞口)": "结算确认控制失效；后果证据：签署页原件＋据以付款记录",
    "原因(已查实则写;未查实标待查)": "用印审批环节缺失", "差异类型(数据/合理性/违规违法)": "合理性",
    "来源核查单(CHA号)": "P01-C1", "证据定位": "evidence/结算单.xlsx", "登记时间": "t", "登记方(agent/host)": "host",
  }], { root });
  const rows = readSheetRows(join(root, "analysis", "问题清单.xlsx"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]["影响(后果;金额类列问题金额+损失/敞口)"], "结算确认控制失效；后果证据：签署页原件＋据以付款记录");
  assert.equal(rows[0]["标准(制度名称+条款号+条文原文摘录+版本/时效核对结论)"], "结算管理办法 第5条 「结算须经甲方盖章确认」");
  assert.equal(rows[0]["差异类型(数据/合理性/违规违法)"], "合理性");
  assert.equal(rows[0]["差距(约定/应然vs实际,差多少)"], "约定须甲方盖章 vs 实际六期均无章");
  assert.equal(rows[0]["原因(已查实则写;未查实标待查)"], "用印审批环节缺失");
});
// ── 定性线索 natureClue（2026-12-04 用户审准·可选字段：三侧白描，闸不减，定性归人/发现层结论）──
const CLUE = {
  requirement: "《控制管理办法》第5条要求设置复核控制（原文摘录：经办与复核须分岗）",
  carrier: "业务台账设「复核人」栏位",
  execution: "2023年度「复核人」栏位均为空，未见复核留痕",
};
const FINDING_BASE = { ...PACK, checkId: "P01-C5", conclusion: "finding", subjectEntity: "被审计单位", negativeImpact: "服务质量风险已物化（错配人员实际上岗交付）", consequenceEvidence: "错配人员考勤/排班/交付记录", doubtBasis: "音乐学专业从事IT岗，匹配性存疑" };
test("natureClue 缺省不强制（可选字段，闸不减——finding 三要件齐即过闸）", () => {
  assert.equal(validateCheck("P01", FINDING_BASE).ok, true);
});
test("natureClue 三侧白描齐全 → 过闸（线索随结论登记，不改变结论门槛）", () => {
  assert.equal(validateCheck("P01", { ...FINDING_BASE, natureClue: CLUE }).ok, true);
});
test("natureClue 填了缺一侧 → 拒（三侧齐全才成线索；整个字段缺省仍可不填）", () => {
  const r = validateCheck("P01", { ...FINDING_BASE, natureClue: { requirement: CLUE.requirement, carrier: CLUE.carrier } });
  assert.equal(r.ok, false); assert.match(r.reason, /execution/);
});
test("natureClue 定性断语 → 拒（设计缺失/执行失效/QUAL 词同口径；线索只许白描）", () => {
  for (const bad of [{ requirement: "制度对该控制设计缺失" }, { execution: "复核控制执行失效" }, { execution: "记录涉嫌造假" }]) {
    const r = validateCheck("P01", { ...FINDING_BASE, natureClue: { ...CLUE, ...bad } });
    assert.equal(r.ok, false); assert.match(r.reason, /定性断语/);
  }
});
test("natureClue 否定式白描 → 放行（未见执行失效/无栏位/未检索到——不误伤事实状态白描）", () => {
  const r = validateCheck("P01", { ...FINDING_BASE, natureClue: { requirement: "检索制度库未命中要求设此控制的条款", carrier: "台账无对应栏位", execution: "未见执行失效情形，复核栏位留空待核" } });
  assert.equal(r.ok, true);
});