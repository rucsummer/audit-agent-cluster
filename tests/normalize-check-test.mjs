// 归一化八类实案回放测试（2026-11-15 熔断修复第二刀）：p6 21 起形态偏离的 10 起 lane 变体逐一正名后须过闸。
import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeCheck, validateCheck } from "../scripts/flow2-s3.mjs";

const LEGAL = ["suspect", "confirmed", "refuted", "insufficient", "finding"];

test("八类实案归一化后全过闸", () => {
  // 2026-11-30 结论模型统一：补齐 11-24/11-25 主体闸/后果闸/基准闸必填字段（原夹具停在 11-15 口径，
  // 缺 subjectEntity/negativeImpact/consequenceEvidence/benchmark 早已过不了闸——既有失败，随本次闸扩面一并修正）。
  // finding 与 confirmed 同闸（方案C），故 finding 夹具也补三要件；归一化变体字段照旧被正名。
  const GATE_OK = {
    subjectEntity: "被审计单位", negativeImpact: "多计服务费", consequenceEvidence: "结算单据此付款",
    benchmark: { basis: "服务月数＝实际服务天数÷22", source: "招标文件第五章4.2（3）", ref: "第五章4.2（3）", quote: "每天费用标准＝整月费用标准／22", denominator: "22天／月（招标文件约定）" },
  };
  const cases = [
    ["P01-U3 字段互换", { ...GATE_OK, checkId: "X-C1", status: "confirmed", title: "叙述", facts: "f", evidence: [{ file: "e" }], trail: [{ read: "r", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }] }],
    ["P10-U2 id/object", { ...GATE_OK, id: "X-C2", object: "主题", conclusion: "confirmed", facts: "f", evidence: [{ file: "e" }], trail: [{ read: "r", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }] }],
    ["P03-C13 basis数组", { ...GATE_OK, checkId: "X-C3", conclusion: "confirmed", facts: "f", basis: [{ file: "e" }], trail: [{ read: "r", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }] }],
    ["P09-U2 evidence字符串", { ...GATE_OK, checkId: "X-C4", conclusion: "confirmed", facts: "f", evidence: ["a/b.xlsx"], trail: [{ read: "r", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }] }],
    ["P06-U1 trail字符串", { ...GATE_OK, checkId: "X-C5", conclusion: "confirmed", facts: "f", evidence: [{ file: "e" }], trail: "读A→读B→归纳", detailTables: [{ table: "t", rows: 1 }] }],
    ["P09-U1 trail字符串数组", { ...GATE_OK, checkId: "X-C6", conclusion: "confirmed", facts: "f", evidence: [{ file: "e" }], trail: ["step1", "step2"], detailTables: [{ table: "t", rows: 1 }] }],
    ["P13-U2 gap缺资料名", { checkId: "X-C7", conclusion: "insufficient", gap: { 缺什么: "合同正本及补充协议；用于判定条款适用" } }],
    ["P11-C11 finding facts空", { ...GATE_OK, checkId: "X-C8", conclusion: "finding", doubtBasis: "声明件4件载不存在利害关系。在卷事实为连续承接。", trail: [{ read: "r", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }] }],
    ["P27-U3 键名映射", { ...GATE_OK, checkId: "X-C9", conclusion: "confirmed", title: "零命中检索留痕", keyFacts: "47词×5语料全留痕", runs: ["run_abc"], materialPack: "materials/ISS-X-C1/detail.jsonl", detailTables: [{ table: "t", rows: 47 }] }],
  ];
  for (const [name, raw] of cases) {
    const c = normalizeCheck(JSON.parse(JSON.stringify(raw)));
    const v = validateCheck("X", c);
    assert.ok(v.ok, `${name} 归一化后应过闸：${v.reason}`);
    assert.ok(Array.isArray(c._normalized) && c._normalized.length > 0, `${name} 应留正名记录`);
    assert.ok(LEGAL.includes(c.conclusion), `${name} 结论应为合法枚举`);
  }
});

test("合法回执零改动（幂等：不碰形态正确的）", () => {
  const raw = { checkId: "X-C9", conclusion: "confirmed", subject: "s", facts: "f", evidence: [{ file: "e" }], trail: [{ read: "r", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }] };
  const c = normalizeCheck(JSON.parse(JSON.stringify(raw)));
  assert.equal(c._normalized, undefined, "合法回执不应产生正名记录");
  assert.deepEqual(c, raw);
});

test("未知新变体仍被闸拒（fail-closed 不放松）", () => {
  const raw = { checkId: "X-C10", conclusion: "maybe" }; // 全新未知结论档
  const c = normalizeCheck(JSON.parse(JSON.stringify(raw)));
  const v = validateCheck("X", c);
  assert.ok(!v.ok, "未知结论档应仍被拒");
});
