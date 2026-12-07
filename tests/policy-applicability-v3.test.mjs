// C08（方案 §12）：制度适用性判定 checkPolicyApplicability 契约测试。
// 口径：全文不可取得 / 检索不到 / 无文本层 / 版本不明 / 主体不适用 / 期间不适用 分别报告；
//       搜索路径不等于合法依据；引用保留出处与生效区间，引用原文必须真在全文里（防编造）。
import test from "node:test";
import assert from "node:assert/strict";
import { checkPolicyApplicability, POLICY_STATUS } from "../src/policy-applicability.mjs";

const TEXT = "第一条 本办法适用于集团所属各商业物业运营单位。\n第二条 租金保证金按两个月租金标准收取。\n第三条 本办法自2023年1月1日起施行。";
const SRC = {
  ref: "制度库/商业物业/保证金管理办法.md",
  located: true,
  effectiveFrom: "2023-01",
  effectiveTo: null, // 现行有效
  version: "YLG-2023-01",
  subjects: ["商业物业运营单位"],
};
const PERIOD = { from: "2023-06", to: "2024-09" };

test("六值状态机：状态枚举恰为方案 §12 规定的六个", () => {
  assert.deepEqual([...POLICY_STATUS].sort(), ["applicable", "inapplicable", "not_found", "text_unavailable", "unavailable", "version_unresolved"].sort());
});

test("无来源 → unavailable（制度库/来源不可用）", () => {
  const r = checkPolicyApplicability({ text: TEXT, source: null, subject: "某商业物业公司", period: PERIOD });
  assert.equal(r.status, "unavailable");
  assert.ok(r.reasons.length >= 1);
  assert.deepEqual(r.clauseRefs, []);
});

test("检索路径命中但文件未取得 → not_found（搜索路径不等于合法依据）", () => {
  const r = checkPolicyApplicability({
    text: null,
    source: { located: false, searchPath: "知识库搜索命中第3条", title: "保证金管理办法" },
    subject: "某商业物业公司",
    period: PERIOD,
  });
  assert.equal(r.status, "not_found");
  assert.ok(r.reasons.some((x) => /路径|检索/.test(x) && /不等于|不能作为/.test(x)), "须明示搜索路径≠合法依据");
});

test("文件取得但无文本层（扫描件）→ text_unavailable", () => {
  for (const t of [null, "", "   \n  "]) {
    const r = checkPolicyApplicability({ text: t, source: { ...SRC }, subject: "某商业物业公司", period: PERIOD });
    assert.equal(r.status, "text_unavailable", `text=${JSON.stringify(t)}`);
    assert.ok(r.reasons.some((x) => /文本|全文/.test(x)));
  }
});

test("有全文但无生效日期/版本信息 → version_unresolved", () => {
  const r = checkPolicyApplicability({ text: TEXT, source: { ref: SRC.ref, located: true }, subject: "某商业物业公司", period: PERIOD });
  assert.equal(r.status, "version_unresolved");
  assert.ok(r.reasons.some((x) => /生效|版本/.test(x)));
});

test("多个版本与审计期间重叠且未择定 → version_unresolved", () => {
  const r = checkPolicyApplicability({
    text: TEXT,
    source: {
      ref: SRC.ref, located: true,
      versions: [
        { version: "2022版", effectiveFrom: "2022-01", effectiveTo: "2023-12" },
        { version: "2023修订", effectiveFrom: "2023-06", effectiveTo: null },
      ],
    },
    subject: "某商业物业公司",
    period: PERIOD, // 2023-06~2024-09 与两版都重叠
  });
  assert.equal(r.status, "version_unresolved");
  assert.ok(r.reasons.some((x) => /多版本|版本/.test(x)));
});

test("版本列表与审计期间零重叠 → inapplicable（该期间无有效版本）", () => {
  const r = checkPolicyApplicability({
    text: TEXT,
    source: { ref: SRC.ref, located: true, versions: [{ version: "2019版", effectiveFrom: "2019-01", effectiveTo: "2020-12" }] },
    subject: "某商业物业公司",
    period: PERIOD,
  });
  assert.equal(r.status, "inapplicable");
  assert.ok(r.reasons.some((x) => /期间/.test(x)));
});

test("缺审计期间 → version_unresolved（无法核生效区间，不猜）", () => {
  const r = checkPolicyApplicability({ text: TEXT, source: { ...SRC }, subject: "某商业物业公司", period: null });
  assert.equal(r.status, "version_unresolved");
  assert.ok(r.reasons.some((x) => /期间/.test(x)));
});

test("主体不适用 → inapplicable（与期间问题分别报告）", () => {
  const r = checkPolicyApplicability({ text: TEXT, source: { ...SRC }, subject: "某信息化外包公司", period: PERIOD });
  assert.equal(r.status, "inapplicable");
  assert.ok(r.reasons.some((x) => /主体|适用范围/.test(x)));
});

test("期间不适用 → inapplicable", () => {
  const r = checkPolicyApplicability({ text: TEXT, source: { ...SRC, effectiveFrom: "2025-01" }, subject: "某商业物业运营单位", period: PERIOD });
  assert.equal(r.status, "inapplicable");
  assert.ok(r.reasons.some((x) => /期间|生效/.test(x)));
});

test("全部满足 → applicable；引用条款带出处与生效区间", () => {
  const r = checkPolicyApplicability({
    text: TEXT,
    source: { ...SRC, clauses: [{ clause: "第二条", quote: "租金保证金按两个月租金标准收取" }] },
    subject: "某商业物业运营单位",
    period: PERIOD,
  });
  assert.equal(r.status, "applicable");
  assert.equal(r.clauseRefs.length, 1);
  assert.equal(r.clauseRefs[0].clause, "第二条");
  assert.equal(r.clauseRefs[0].sourceRef, SRC.ref);
  assert.equal(r.clauseRefs[0].effectiveFrom, "2023-01");
  assert.equal(r.clauseRefs[0].effectiveTo, null);
});

test("引用原文不在全文中 → 剔除该条款并明示（防编造）", () => {
  const r = checkPolicyApplicability({
    text: TEXT,
    source: { ...SRC, clauses: [
      { clause: "第二条", quote: "租金保证金按两个月租金标准收取" },
      { clause: "第九条", quote: "逾期不退的按日万分之五支付违约金" }, // 全文无此句
    ] },
    subject: "某商业物业运营单位",
    period: PERIOD,
  });
  assert.equal(r.status, "applicable");
  assert.equal(r.clauseRefs.length, 1);
  assert.equal(r.clauseRefs[0].clause, "第二条");
  assert.ok(r.reasons.some((x) => /第九条/.test(x) && /未命中|剔除|编造/.test(x)));
});

test("制度只覆盖审计期间一段 → applicable 但明示部分覆盖", () => {
  const r = checkPolicyApplicability({ text: TEXT, source: { ...SRC, effectiveFrom: "2024-01" }, subject: "某商业物业运营单位", period: PERIOD });
  assert.equal(r.status, "applicable");
  assert.ok(r.reasons.some((x) => /部分/.test(x)));
});

test("制度未限定适用主体 → 不因主体判退，但理由留痕", () => {
  const { subjects, ...srcNoSubjects } = SRC;
  const r = checkPolicyApplicability({ text: TEXT, source: srcNoSubjects, subject: "任何单位", period: PERIOD });
  assert.equal(r.status, "applicable");
  assert.ok(r.reasons.some((x) => /未限定|未载明/.test(x)));
});
