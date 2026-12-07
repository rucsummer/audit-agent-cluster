// 基准正确性审查闸（gold anchor）单元测试——src/benchmark-gate.mjs 的判据自证。
// 夹具全部取自 M-01 实案原文（p1_dh-v3-real/deliverables/units.json 的 P09-U1／P09-U2、
// 规则层/IT外包结算.yaml 的 DH-07），不用合成串——合成串只能证明正则能匹配我想象中的写法，
// 真实原文才能证明这道闸拦得住那次真实漏过。
// 用法：node --test tests/benchmark-gate-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  answerFirstHits, amountTokens, classifyBenchmarkSource, evidenceResolves, isConversionClaim,
  isDifferenceClaim, primaryDenominator, proposalAnswerFirstMisses, reviewBenchmarkBasis,
  unitAnswerFirstMisses, unitBenchmarkMisses, validateBenchmarkBasis, VERDICT_LADDER,
} from "../src/benchmark-gate.mjs";

// ── M-01 实案原文（答案前置 + 基准被偷换的三重降维现场） ──────────────────
const U2_CONTENT = "按台账逐月表全量重算150条服务天数除以应出勤天数，与所载服务时间（月）比对，标注差值绝对值大于0.005月的21条偏离行并按月按人分组；同时以22天/月为备选分母并列一套结果，两套口径差异分列不合并（台账各月应出勤18~23天，与22天/月仅2023-11、2024-01两个月相符）";
const U2_ACCEPT = "150/150 条有重算值与差值；21 条偏离行（20 条偏高合计 +0.68 月、1 条偏低 -0.01 月、净 +0.67 月；台账合计134.26月 vs 直算133.59月）可复算；两套分母结果分列且汇总页并列不合并；重算公式写入表头";
const U1_ACCEPT = "22 天/月为唯一适用分母的条款出处（条款号加页码加原文摘录）入表头；两套冲突口径显式排除并留痕";
const UNIT_U1 = { unitId: "P09-U1", programId: "P09", 单元内容: "取招标文件第五章 4.2（3）折算条款原文入表头", 验收口径: U1_ACCEPT };
const UNIT_U2 = { unitId: "P09-U2", programId: "P09", 单元内容: U2_CONTENT, 验收口径: U2_ACCEPT };

// ── 判据 B：答案前置禁令 ────────────────────────────────────────────────────

test("答案前置：M-01 P09-U2 验收口径原文被拦（21 条偏离行／净 +0.67 月／134.26 vs 133.59）", () => {
  const hits = answerFirstHits(U2_ACCEPT, "验收口径");
  assert.ok(hits.length >= 3, `应至少命中 3 处结果数值，实测 ${hits.length}：${JSON.stringify(hits.map((h) => h.match))}`);
  const joined = hits.map((h) => h.match).join("|");
  assert.match(joined, /21\s*条偏离/);
  assert.match(joined, /净\s*\+?0\.67\s*月/);
  assert.match(joined, /合计134\.26月|134\.26月\s*vs/);
});

test("答案前置：M-01 P09-U2 单元内容原文被拦（21 条偏离行写在「做什么」里同样是答案）", () => {
  const hits = answerFirstHits(U2_CONTENT, "单元内容");
  assert.ok(hits.some((h) => /21\s*条偏离/.test(h.match)), JSON.stringify(hits.map((h) => h.match)));
});

test("答案前置：阈值与总体规模不算答案（差异率＞5%、｜差｜＞0.005 月、全量 150 条、每月 22 天）", () => {
  const legit = "全量 150 条须逐条有重算值与差值；按每月 22 天折算服务月数；阈值：差异率＞5% 标记，｜差｜＞0.005 月；抽样 30 单覆盖率不低于 95%；不符行须逐条列示并追溯到结算单";
  assert.deepEqual(answerFirstHits(legit, "验收口径"), []);
});

test("答案前置：M-01 P09-U1 验收口径（要求条款出处、不写结果数值）不被误伤", () => {
  assert.deepEqual(answerFirstHits(U1_ACCEPT, "验收口径"), []);
});

test("答案前置：既有 units 夹具口径（逐笔勾稽一致／审批链完整／勾稽一致）零命中", () => {
  for (const t of ["逐笔勾稽一致", "审批链完整", "勾稽一致", "y", "全量勾稽一致、期间归属正确", "期间归属正确、口径不混算"]) {
    assert.deepEqual(answerFirstHits(t, "验收口径"), [], `误伤：${t}`);
  }
});

test("答案前置：占比结果与多计金额同样拦（占结算总额 5.00%、多计 150,000.00 元）", () => {
  assert.ok(answerFirstHits("占结算总额 5.00%", "验收口径").some((h) => h.kind === "占比结果"));
  assert.ok(answerFirstHits("多计 150,000.00 元可复算", "验收口径").some((h) => /150,000\.00/.test(h.match)));
});

test("答案前置：单元级扫描给出可执行的退件语（点出字段与判据）", () => {
  const misses = unitAnswerFirstMisses([UNIT_U1, UNIT_U2]);
  assert.ok(misses.some((m) => m.startsWith("P09-U2·验收口径")), JSON.stringify(misses));
  assert.ok(misses.some((m) => m.startsWith("P09-U2·单元内容")), JSON.stringify(misses));
  assert.ok(!misses.some((m) => m.startsWith("P09-U1")), "U1 不应被答案前置拦");
  assert.match(misses[0], /判断风险成立＋基准正确/);
});

test("答案前置：程序候选侧同一判据（预期证据里预填结果数值也拦）", () => {
  const misses = proposalAnswerFirstMisses([{ 事项名称: "服务月数折算复核", 预期证据: "21 条偏离行明细表" }]);
  assert.equal(misses.length, 1);
  assert.match(misses[0], /服务月数折算复核/);
  assert.deepEqual(proposalAnswerFirstMisses([{ 事项名称: "x", 预期证据: "折算复核明细表（全量）" }]), []);
});

// ── 判据 A：折算口径（DH-07 合同÷22 优先） ──────────────────────────────────

test("DH-07：约定分母被降为「备选」报缺（M-01 原文「以22天/月为备选分母」）", () => {
  const misses = unitBenchmarkMisses([UNIT_U2]);
  assert.ok(misses.some((m) => /降为「备选」/.test(m)), JSON.stringify(misses));
  assert.ok(misses.some((m) => /DH-07/.test(m) && /合同明确约定＞自然日 30/.test(m)), "退件语须给出 DH-07 优先级原文");
});

test("DH-07：以台账自载应出勤天数为分母报缺（M-01 原文「服务天数除以应出勤天数」）", () => {
  const misses = unitBenchmarkMisses([UNIT_U2]);
  assert.ok(misses.some((m) => /折算分母取被审计单位单方记录的「应出勤天数」/.test(m)), JSON.stringify(misses));
});

test("DH-07：同一程序内单元折算分母冲突报缺（U1＝22天 vs U2＝应出勤天数）", () => {
  assert.equal(primaryDenominator(UNIT_U1), "22天");
  assert.equal(primaryDenominator(UNIT_U2), "应出勤天数");
  const misses = unitBenchmarkMisses([UNIT_U1, UNIT_U2]);
  assert.ok(misses.some((m) => m.startsWith("P09：同一程序内单元折算分母冲突")), JSON.stringify(misses));
});

test("DH-07：合规单元（合同÷22 为唯一分母、无备选降级）零报缺", () => {
  const ok1 = { unitId: "P09-U1", programId: "P09", 单元内容: "取合同约定折算条款原文", 验收口径: U1_ACCEPT };
  const ok2 = { unitId: "P09-U3", programId: "P09", 单元内容: "按每月 22 天折算服务月数＝实际服务天数 ÷ 22，与台账记载逐条比对", 验收口径: "全量 150 条有重算值；不符行须逐条追溯到结算单" };
  assert.deepEqual(unitBenchmarkMisses([ok1, ok2]), []);
  assert.equal(primaryDenominator(ok2), "22天");
});

test("DH-07：非折算类单元不接线（物业域「逐笔勾稽」不套 IT 外包口径纪律）", () => {
  assert.equal(primaryDenominator({ unitId: "P001-U1", programId: "P001", 单元内容: "采购台账与付款凭证逐笔勾稽", 验收口径: "勾稽一致" }), null);
  assert.deepEqual(unitBenchmarkMisses([{ unitId: "P001-U1", programId: "P001", 单元内容: "采购台账与付款凭证逐笔勾稽", 验收口径: "勾稽一致" }]), []);
});

test("折算语汇识别：收 DH-07 词族，不收「月数」这类宽词（账龄月数与折算无关）", () => {
  assert.equal(isConversionClaim("服务月数按 22 天折算"), true);
  assert.equal(isConversionClaim("人天单价＝整月费用标准 ÷ 折算基数"), true);
  assert.equal(isConversionClaim("实际服务天数 ÷ 22 天"), true);
  assert.equal(isConversionClaim("应收账款账龄月数分布"), false);
  assert.equal(isConversionClaim("租期月数与合同期一致"), false);
});

// ── 判据 A：基准来源权威性 ──────────────────────────────────────────────────

test("来源分类：合同／招标文件／制度＝权威；台账＝单方记录；「供应商服务协议台账」两者皆中→拒", () => {
  assert.deepEqual(classifyBenchmarkSource("招标文件第五章 4.2（3）"), { authoritative: true, selfRecord: false, empty: false });
  assert.deepEqual(classifyBenchmarkSource("《外包服务管理办法》第 12 条"), { authoritative: true, selfRecord: false, empty: false });
  assert.equal(classifyBenchmarkSource("2023 年历史项目服务时间台账").authoritative, false);
  assert.equal(classifyBenchmarkSource("2023 年历史项目服务时间台账").selfRecord, true);
  const mixed = classifyBenchmarkSource("供应商服务协议台账");
  assert.equal(mixed.authoritative, true);
  assert.equal(mixed.selfRecord, true, "拼上权威词的台账仍是台账，两条件都要判");
  assert.equal(classifyBenchmarkSource("").empty, true);
});

// 一条合格的 confirmed 差异论断（M-01 改写后应有的形态）：基准四件齐 + 折算分母 + 原子论断挂证据
const GOOD_BENCH = {
  basis: "服务月数＝实际服务天数 ÷ 22（每月按 22 天折算）",
  source: "招标文件第五章 4.2（3）",
  ref: "第五章 4.2（3）",
  quote: "每天费用标准＝整月费用标准／22",
  denominator: "22 天／月（招标文件约定）",
};
const baseCheck = {
  checkId: "P09-C1", subject: "服务月数折算口径", process: "按约定分母独立重算 150 条", logic: "台账折算分母与约定不一致",
  conclusion: "confirmed", subjectEntity: "被审计单位", negativeImpact: "结算服务费多计", consequenceEvidence: "结算单据此付款",
  facts: "白描事实：台账服务时间列合计 134.26 月", evidence: [{ file: "extracted/招标文件.md" }, { file: "analysis/P09/U4/in_js122.csv" }],
  trail: [{ read: "招标文件第五章", conclusion: "约定 22 天" }], detailTables: [{ table: "折算复核明细", rows: 150 }],
};

test("基准闸：confirmed 差异论断缺 benchmark → REFUSE（公式重算证不了基准对不对）", () => {
  const r = validateBenchmarkBasis("P09/P09-C1", baseCheck);
  assert.equal(r.ok, false);
  assert.match(r.reason, /^基准闸 REFUSE（P09\/P09-C1）/);
  assert.match(r.reason, /缺 benchmark 基准声明/);
  assert.match(r.reason, /降 suspect|降 insufficient/);
});

test("基准闸：以台账为基准来源 → REFUSE（M-01 病根形态）", () => {
  const r = validateBenchmarkBasis("P09/P09-C1", {
    ...baseCheck,
    benchmark: { ...GOOD_BENCH, source: "2023 年历史项目服务时间台账", denominator: "台账自载应出勤天数" },
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /基准来源非权威/);
});

test("基准闸：来源拼上权威词的台账（「供应商服务协议台账」）→ REFUSE", () => {
  const r = validateBenchmarkBasis("P09/P09-C1", { ...baseCheck, benchmark: { ...GOOD_BENCH, source: "供应商服务协议台账" } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /混入被审计单位单方记录/);
});

test("基准闸：缺条款号 → REFUSE；原文摘录过短 → REFUSE", () => {
  assert.match(validateBenchmarkBasis("w", { ...baseCheck, benchmark: { ...GOOD_BENCH, ref: "" } }).reason, /ref 为空/);
  const short = validateBenchmarkBasis("w", { ...baseCheck, benchmark: { ...GOOD_BENCH, quote: "按 22 天" } });
  assert.equal(short.ok, false);
  assert.match(short.reason, /原文摘录缺失或过短/);
});

test("基准闸 DH-07：折算类缺 denominator → REFUSE", () => {
  const { denominator, ...noDen } = GOOD_BENCH;
  const r = validateBenchmarkBasis("P09/P09-C1", { ...baseCheck, benchmark: noDen });
  assert.equal(r.ok, false);
  assert.match(r.reason, /缺 benchmark\.denominator 折算分母/);
  assert.match(r.reason, /150,000 元 vs 招标 22 天分母 160,000 元/);
});

test("基准闸 DH-07：折算分母出处只给制度 → REFUSE（折算基数是合同条款事项）", () => {
  const r = validateBenchmarkBasis("P09/P09-C1", {
    ...baseCheck,
    benchmark: { ...GOOD_BENCH, source: "《外包服务管理办法》第 12 条", quote: "服务费用按月结算并考核" },
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /折算分母出处不是合同／招标一类约定/);
});

test("基准闸 DH-07：denominator 取台账自载应出勤天数 → REFUSE（约定优先）", () => {
  const r = validateBenchmarkBasis("P09/P09-C1", { ...baseCheck, benchmark: { ...GOOD_BENCH, denominator: "台账各月应出勤天数" } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /折算分母取被审计单位自载天数/);
});

test("基准闸：基准四件齐＋合同分母 → 过（M-01 改写后应有的形态）", () => {
  assert.deepEqual(validateBenchmarkBasis("P09/P09-C1", { ...baseCheck, benchmark: GOOD_BENCH }), { ok: true });
});

test("基准闸：非差异论断不接线（义务未履行类 confirmed 无须 benchmark）", () => {
  const c = { ...baseCheck, logic: "未按约定组织验收", negativeImpact: "验收义务未履行", conclusion: "confirmed" };
  assert.equal(isDifferenceClaim(c), false);
  assert.deepEqual(validateBenchmarkBasis("P01/P01-C1", c), { ok: true });
});

test("基准闸：suspect／refuted／insufficient 不接线（疑点与证否不受基准声明约束）", () => {
  for (const conclusion of ["suspect", "refuted", "insufficient"]) {
    assert.deepEqual(validateBenchmarkBasis("w", { ...baseCheck, conclusion }), { ok: true }, conclusion);
  }
});

test("基准闸：finding 的差异论断同样接线（合理性存疑也不能拿台账当尺子）", () => {
  const c = { ...baseCheck, conclusion: "finding", doubtBasis: "折算分母与约定口径不一致", negativeImpact: undefined, logic: undefined };
  assert.equal(isDifferenceClaim(c), true);
  assert.equal(validateBenchmarkBasis("w", c).ok, false);
  assert.deepEqual(validateBenchmarkBasis("w", { ...c, benchmark: { ...GOOD_BENCH, basis: "服务月数折算口径存疑（每月 22 天）" } }), { ok: true });
});

// ── 判据 A：claim-evidence grounding（多计论断挂证据） ──────────────────────

test("金额归一：千分位／万元／尾零归同一 token", () => {
  assert.deepEqual([...amountTokens("多计 150,000.00 元")], ["150000"]);
  assert.deepEqual([...amountTokens("多计 150000 元")], ["150000"]);
  assert.deepEqual([...amountTokens("多计 15 万元")], ["150000"]);
  assert.deepEqual([...amountTokens("净差 +0.67 月")], [], "无金额单位的数字不作金额论断");
  assert.deepEqual([...amountTokens("160,000.00 元与 150,000.00 元两口径")].sort(), ["150000", "160000"]);
});

test("grounding：论断含金额但缺 claims → REFUSE", () => {
  const r = validateBenchmarkBasis("P09/P09-C1", { ...baseCheck, negativeImpact: "结算服务费多计 150,000.00 元", benchmark: GOOD_BENCH });
  assert.equal(r.ok, false);
  assert.match(r.reason, /缺 benchmark\.claims 原子论断数组/);
  assert.match(r.reason, /150000/);
});

test("grounding：claims 证据指向未登记路径 → REFUSE（论断证据必须落在 evidence 清单内）", () => {
  const r = validateBenchmarkBasis("P09/P09-C1", {
    ...baseCheck, negativeImpact: "结算服务费多计 150,000.00 元",
    benchmark: { ...GOOD_BENCH, claims: [{ claim: "台账分母下多计 150,000.00 元", evidence: "analysis/别处/未登记.csv" }] },
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /不在本条核查的 evidence 清单内/);
});

test("grounding：金额未被任何原子论断覆盖 → REFUSE（两口径金额只挂了一个）", () => {
  const r = validateBenchmarkBasis("P09/P09-C1", {
    ...baseCheck, negativeImpact: "多计 150,000.00 元（台账分母）至 160,000.00 元（招标 22 天分母）",
    benchmark: { ...GOOD_BENCH, claims: [{ claim: "按招标 22 天分母多计 160,000.00 元", evidence: "analysis/P09/U4/in_js122.csv" }] },
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /论断金额未挂原子论断：150000 元/);
});

test("grounding：逐条原子论断各挂已登记证据 → 过", () => {
  const r = validateBenchmarkBasis("P09/P09-C1", {
    ...baseCheck, negativeImpact: "多计 150,000.00 元（台账分母）至 160,000.00 元（招标 22 天分母）",
    benchmark: {
      ...GOOD_BENCH,
      claims: [
        { claim: "按台账自载分母口径多计 150,000.00 元", evidence: "analysis/P09/U4/in_js122.csv" },
        { claim: "按招标文件 22 天分母口径多计 160,000.00 元", evidence: "extracted/招标文件.md 第五章" },
      ],
    },
  });
  assert.deepEqual(r, { ok: true });
});

test("grounding：claims 条目缺 claim 或缺 evidence → REFUSE", () => {
  const mk = (claims) => validateBenchmarkBasis("w", { ...baseCheck, negativeImpact: "多计 100 元", benchmark: { ...GOOD_BENCH, claims } });
  assert.match(mk([{ claim: "", evidence: "extracted/招标文件.md" }]).reason, /缺 claim 论断文本/);
  assert.match(mk([{ claim: "多计 100 元", evidence: "" }]).reason, /缺 evidence/);
  assert.match(mk(["多计 100 元"]).reason, /不是对象/);
});

test("grounding：证据匹配容忍定位后缀（清单给路径、论断给路径＋页）", () => {
  assert.equal(evidenceResolves("extracted/招标文件.md 第五章", [{ file: "extracted/招标文件.md" }]), true);
  assert.equal(evidenceResolves("extracted/招标文件.md", [{ file: "extracted/招标文件.md 第五章" }]), true);
  assert.equal(evidenceResolves("analysis/x.csv", [{ file: "extracted/招标文件.md" }]), false);
  assert.equal(evidenceResolves("", [{ file: "a" }]), false);
});

// ── verifier 侧：REFUSE 档与复核判据 ────────────────────────────────────────

test("verifier：REFUSE 在 verdict 阶梯最高位（基准错时重算再准也不能给通过）", () => {
  assert.equal(VERDICT_LADDER[0], "REFUSE");
  assert.deepEqual(VERDICT_LADDER, ["REFUSE", "不通过", "无法复核", "部分通过", "通过"]);
});

test("verifier：台账基准 → REFUSE 并给理由；招标条款基准 → 通过", () => {
  const bad = reviewBenchmarkBasis({ basis: "服务天数 ÷ 应出勤天数", source: "2023 年历史项目服务时间台账", ref: "", quote: "" });
  assert.equal(bad.verdict, "REFUSE");
  assert.ok(bad.reasons.length >= 3, JSON.stringify(bad.reasons));
  assert.ok(bad.reasons.some((r) => /非权威来源/.test(r)));
  assert.ok(bad.reasons.some((r) => /原文摘录/.test(r)));
  assert.ok(bad.reasons.some((r) => /自载天数/.test(r)));

  const good = reviewBenchmarkBasis({ basis: "服务月数＝实际服务天数 ÷ 22", source: "招标文件第五章 4.2（3）", ref: "第五章 4.2（3）", quote: "每天费用标准＝整月费用标准／22" });
  assert.deepEqual(good, { verdict: "通过", reasons: [] });
});

test("verifier：折算类基准只给制度出处 → REFUSE（DH-07 折算基数是合同条款事项）", () => {
  const r = reviewBenchmarkBasis({ basis: "服务月数折算", source: "《外包服务管理办法》第 12 条", ref: "第 12 条", quote: "服务费用按月结算并考核" });
  assert.equal(r.verdict, "REFUSE");
  assert.ok(r.reasons.some((x) => /DH-07/.test(x)), JSON.stringify(r.reasons));
});

// ── 真实交付件回归（不是合成串：跑在出厂的 p1_dh-v3-real/deliverables/units.json 上） ──────
// 这一节的作用与上面不同：上面证明判据对，这里证明判据落在真实产物上不会误伤／不会漏。
// 实测（2026-11-25，80 个执行单元）：答案前置命中 30 处、涉 15 个单元（P03-U3／P09-U2／P11-U3／
// P25-U1 等，验收口径里写着「118 条不符」「净 +7.23 月」「合计 2636040 元」这类结果数值）；
// 折算基准命中 0 处——该件的 P09 已按招标文件第五章 4.2（3）改成「每月 22 天…22 天为适用基准，
// 优先于台账记载值」，DH-07 违规形态在出厂前已被人工修掉。两个数字都要留档：
// 前者说明答案前置是系统性写法而非 P09 一处，后者说明基准闸对已改正的写法是真阴性不是漏报。

const REAL_UNITS = new URL("../p1_dh-v3-real/deliverables/units.json", import.meta.url);

test("真实件：时→日折算除数（每天除以 8）不被当成月折算分母（真实 P09-U1 原文）", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  let units;
  try { units = JSON.parse(readFileSync(fileURLToPath(REAL_UNITS), "utf8")).units; } catch { return; } // 件不在卷则跳过
  const u1 = units.find((u) => u.unitId === "P09-U1");
  assert.ok(u1, "真实件应含 P09-U1");
  assert.match(u1.单元内容, /每小时等于每天除以 8/, "夹具前提：真实 P09-U1 同句里有日折算与时折算两种除数");
  assert.equal(primaryDenominator(u1), "22天", "主分母须取月折算的 22，不得取时折算的 8");
});

test("真实件：DH-07 折算基准零缺（出厂件已改成招标 22 天口径），且折算单元主分母彼此一致", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  let units;
  try { units = JSON.parse(readFileSync(fileURLToPath(REAL_UNITS), "utf8")).units; } catch { return; }
  assert.deepEqual(unitBenchmarkMisses(units), [], "真实件不应有折算基准缺项：约定分母未被降级、未被台账自载天数替代、同程序内不冲突");
  const dens = new Set(units.map((u) => primaryDenominator(u)).filter(Boolean));
  for (const d of dens) assert.ok(/天$/.test(d) || /自然日|工作日|计薪天数/.test(d), `主分母解析异常：${d}`);
  assert.ok(![...dens].some((d) => /应出勤|出勤天数/.test(d)), `真实件不应以台账自载天数为分母，实测 ${[...dens]}`);
});

test("真实件：答案前置命中确实指向真实单元号（命中不是正则空转）", async () => {
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  let units;
  try { units = JSON.parse(readFileSync(fileURLToPath(REAL_UNITS), "utf8")).units; } catch { return; }
  const misses = unitAnswerFirstMisses(units);
  const ids = new Set(units.map((u) => u.unitId));
  for (const m of misses) assert.ok(ids.has(m.split("·")[0]), `命中串须以真实 unitId 开头：${m.slice(0, 40)}`);
  console.log(`[真实件] units=${units.length} 答案前置命中=${misses.length} 处，涉 ${new Set(misses.map((m) => m.split("·")[0])).size} 个单元；折算基准缺=0（出厂件已按 DH-07 修正）`);
});

// ── 闸的边界（明确写清什么不进 gold 闸，避免"到处都要挂条款原文"把闸淹掉） ──────────

test("边界：文书合规瑕疵不触发基准闸（真实 s3-gap-render 夹具形态：9 份落款空白／甲乙不一致）", () => {
  const c = {
    checkId: "P05-C3", programId: "P05", conclusion: "confirmed", subject: "业绩合同落款缺陷",
    process: "逐份核对", logic: "9份缺陷", basis: "投标文件第六章",
    facts: "9份落款日期空白或甲乙不一致", evidence: [{ file: "资料/投标文件/x.pdf", loc: "p60" }],
  };
  assert.equal(isDifferenceClaim(c), false, "「份」是文件计数量词不是差值计量单位，未量化的文书瑕疵不进 gold 闸");
  assert.deepEqual(validateBenchmarkBasis("P05/P05-C3", c), { ok: true });
});

test("边界：差异语汇一旦被量化即触发（同一句式加「元」就进闸）", () => {
  const unquantified = { conclusion: "confirmed", logic: "结算金额与合同不符", facts: "见底表" };
  assert.equal(isDifferenceClaim(unquantified), false);
  const quantified = { conclusion: "confirmed", logic: "结算金额与合同不符", facts: "差额 12,000.00 元" };
  assert.equal(isDifferenceClaim(quantified), true);
  assert.equal(validateBenchmarkBasis("w", quantified).ok, false);
});

test("边界：折算语汇＋差异语汇即触发，金额未落也要先声明分母（触发路②）", () => {
  const c = { conclusion: "confirmed", logic: "服务月数折算口径与约定不一致", facts: "两套分母结果不同" };
  assert.equal(isDifferenceClaim(c), true, "折算争议即使金额未量化也进闸——分母选错时金额随时会变");
  assert.match(validateBenchmarkBasis("w", c).reason, /缺 benchmark 基准声明/);
});

test("边界：facts 里转述被审对象说法的「不符」不单独触发（差异语汇只看论断字段）", () => {
  const c = { conclusion: "confirmed", logic: "审批链缺环节", facts: "台账记载与审批单不符，涉及 30 笔", negativeImpact: "审批控制未执行" };
  assert.equal(isDifferenceClaim(c), false);
  assert.deepEqual(validateBenchmarkBasis("w", c), { ok: true });
});
