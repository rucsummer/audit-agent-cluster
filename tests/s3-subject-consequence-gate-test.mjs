import { test } from "node:test";
import assert from "node:assert/strict";
import { validateCheck } from "../scripts/flow2-s3.mjs";

// 基准闸（2026-11-25）后，confirmed 的差异论断须带 benchmark——本夹具 logic「偏高」＋facts「21 条」
// 属量化差异，会进 gold 闸。这里给一份合格基准（招标文件第五章 4.2（3）÷22），
// 使本文件的既有断言继续只考"主体闸／实际后果闸"，不被新闸掩盖。
const base = {
  checkId: "P01-C1", subject: "结算单服务月数", process: "逐条复算", logic: "偏高", basis: "结算单",
  facts: "21 条偏高", evidence: [{ file: "extracted/x.md" }],
  trail: [{ read: "结算单", conclusion: "偏高" }], detailTables: [{ table: "明细", rows: 21, columns: ["姓名"] }],
  benchmark: {
    basis: "服务月数＝实际服务天数 ÷ 22（每月按 22 天折算）", source: "招标文件第五章 4.2（3）",
    ref: "第五章 4.2（3）", quote: "每天费用标准＝整月费用标准／22", denominator: "22 天／月（招标文件约定）",
  },
};
test("主体闸：confirmed 缺 subjectEntity 拒", () => {
  const r = validateCheck("P01", { ...base, conclusion: "confirmed", negativeImpact: "多计", consequenceEvidence: "结算单付款" });
  assert.equal(r.ok, false); assert.match(r.reason, /subjectEntity/);
});

test("主体闸：confirmed 主体第三方拒（供应商内部事归 defects）", () => {
  const r = validateCheck("P01", { ...base, conclusion: "confirmed", subjectEntity: "第三方", negativeImpact: "多计", consequenceEvidence: "结算单" });
  assert.equal(r.ok, false); assert.match(r.reason, /第三方/);
});

test("实际后果闸：confirmed 缺 negativeImpact 拒", () => {
  const r = validateCheck("P01", { ...base, conclusion: "confirmed", subjectEntity: "被审计单位", consequenceEvidence: "结算单" });
  assert.equal(r.ok, false); assert.match(r.reason, /negativeImpact/);
});

test("实际后果闸：confirmed 缺 consequenceEvidence 拒（重算一致不算证实）", () => {
  const r = validateCheck("P01", { ...base, conclusion: "confirmed", subjectEntity: "被审计单位", negativeImpact: "多计" });
  assert.equal(r.ok, false); assert.match(r.reason, /consequenceEvidence/);
});

test("confirmed 主体＋负面影响＋实际后果证据齐 → 过", () => {
  const r = validateCheck("P01", { ...base, conclusion: "confirmed", subjectEntity: "被审计单位", negativeImpact: "多计服务费", consequenceEvidence: "结算单据此付款" });
  assert.equal(r.ok, true);
});

test("finding 缺 subjectEntity 拒", () => {
  const r = validateCheck("P01", { ...base, conclusion: "finding", doubtBasis: "合理性存疑" });
  assert.equal(r.ok, false); assert.match(r.reason, /subjectEntity/);
});

test("suspect 免主体/后果字段（疑点待验证）→ 过", () => {
  const r = validateCheck("P01", { checkId: "P01-C2", conclusion: "suspect", subject: "线索", process: "发现", logic: "待验证", basis: "台账" });
  assert.equal(r.ok, true);
});
// ── 2026-11-30 结论模型统一：后果闸扩面 confirmed||finding 同卡（方案C机闸层）──
test("后果闸扩面：finding 缺 negativeImpact 拒（同 confirmed 门槛，免检通道关闭）", () => {
  const r = validateCheck("P01", { ...base, conclusion: "finding", subjectEntity: "被审计单位", consequenceEvidence: "错配人员实际上岗交付考勤", doubtBasis: "专业与岗位匹配性存疑" });
  assert.equal(r.ok, false); assert.match(r.reason, /negativeImpact/);
});

test("后果闸扩面：finding 缺 consequenceEvidence 拒（风险论证/自述风险不能过闸）", () => {
  const r = validateCheck("P01", { ...base, conclusion: "finding", subjectEntity: "被审计单位", negativeImpact: "服务质量风险", doubtBasis: "专业与岗位匹配性存疑" });
  assert.equal(r.ok, false); assert.match(r.reason, /consequenceEvidence/);
});

test("finding 三要件齐（差异＋负面影响＋后果证据）＋doubtBasis → 过（入问题通道，状态列证实/差异类型合理性）", () => {
  const r = validateCheck("P01", { ...base, conclusion: "finding", subjectEntity: "被审计单位", negativeImpact: "服务质量风险已物化（错配人员实际上岗交付）", consequenceEvidence: "错配人员考勤/排班/交付记录", doubtBasis: "音乐学专业从事IT岗，专业与岗位匹配性存疑" });
  assert.equal(r.ok, true);
});

test("finding 三要件齐但缺 doubtBasis 拒（合理性身份字段仍必填，11-19 裁定意图保）", () => {
  const r = validateCheck("P01", { ...base, conclusion: "finding", subjectEntity: "被审计单位", negativeImpact: "服务质量风险", consequenceEvidence: "实际上岗交付记录" });
  assert.equal(r.ok, false); assert.match(r.reason, /doubtBasis/);
});

test("finding 非金额后果（评标公正）＋实际评标证据 → 过（零金额影响不得剔除，通用规则第3条）", () => {
  const r = validateCheck("P01", { ...base, conclusion: "finding", subjectEntity: "被审计单位", negativeImpact: "评标公正受损（造假嫌疑投标文件实际参与评标并计分）", consequenceEvidence: "该投标文件实际参与评标并计分的评标记录", doubtBasis: "投标简历业绩真实性存疑" });
  assert.equal(r.ok, true);
});
