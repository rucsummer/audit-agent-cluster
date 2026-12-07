// 接线测试（gold 基准闸·2026-11-25）。
// 判据本身的对错在 tests/benchmark-gate-test.mjs 里逐条自证过；本文件只证一件事：
// **判据真的挂到了生产路径上**——S3 机读闸 validateCheck、S2 执行单元闸 s2UnitBenchmarkGate。
// 判据写对了但没接线，等于闸不存在（M-01 当时并不是没人知道口径要对，而是没有任何一道闸在看口径）。
// 用法：node --test tests/benchmark-gate-wiring-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { validateCheck } from "../scripts/flow2-s3.mjs";
import { s2UnitBenchmarkGate } from "../scripts/flow2-s2.mjs";

// 一条把既有各道闸（主体／实际后果／成套）全过掉的 confirmed 差异论断，
// 只留 benchmark 一个变量——这样断言失败时能确定是基准闸在说话，不是别的闸。
const CHECK = {
  checkId: "P09-C1", programId: "P09", conclusion: "confirmed",
  subject: "结算服务月数折算口径", process: "按招标文件约定分母独立重算台账逐月表 150 条",
  logic: "台账折算分母与招标文件约定不一致，服务月数被放大", basis: "招标文件第五章 4.2（3）",
  facts: "台账服务时间列合计 134.26 月，按约定 22 天分母独立重算合计 127.03 月",
  subjectEntity: "被审计单位", negativeImpact: "结算服务费多计 17,510.00 元",
  consequenceEvidence: "6 份结算单据此金额付款，付款凭证见证据",
  evidence: [{ file: "extracted/招标文件.md", loc: "第五章 4.2（3）" }, { file: "analysis/P09/U4/in_js122.csv" }],
  trail: [{ read: "招标文件第五章 4.2（3）", conclusion: "约定每月按 22 天折算" }],
  detailTables: [{ table: "折算复核明细", rows: 150, columns: ["月份", "服务天数", "重算月数", "台账月数", "差"] }],
};

// DH-07 合格基准：合同约定分母 22 天，四件齐，两个口径金额各挂一条原子论断
const GOOD = {
  basis: "服务月数＝实际服务天数 ÷ 22（每月按 22 天折算）",
  source: "招标文件第五章 4.2（3）", ref: "第五章 4.2（3）",
  quote: "每天费用标准＝整月费用标准／22",
  denominator: "22 天／月（招标文件第五章 4.2（3）约定）",
  claims: [{ claim: "按台账自载分母口径结算服务费多计 17,510.00 元", evidence: "analysis/P09/U4/in_js122.csv" }],
};

// ── S3 机读闸：基准不符 → REFUSE ────────────────────────────────────────────

test("S3 接线：合格基准（招标 ÷22）→ 过闸", () => {
  const r = validateCheck("P09", { ...CHECK, benchmark: GOOD });
  assert.deepEqual(r, { ok: true }, JSON.stringify(r));
});

test("S3 接线：缺 benchmark → 基准闸 REFUSE（其余字段全齐也拦）", () => {
  const r = validateCheck("P09", CHECK);
  assert.equal(r.ok, false);
  assert.match(r.reason, /^基准闸 REFUSE（P09\/P09-C1）/);
  assert.match(r.reason, /缺 benchmark 基准声明/);
});

test("S3 接线：以台账为基准来源 → REFUSE（M-01 病根形态：拿被审对象当尺子）", () => {
  const r = validateCheck("P09", {
    ...CHECK,
    basis: "台账逐月表自载应出勤天数",
    benchmark: { ...GOOD, source: "2023 年试点项目服务时间台账", ref: "逐月表", quote: "台账各月应出勤天数 18~23 天", denominator: "台账自载应出勤天数" },
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /基准闸 REFUSE/);
  assert.match(r.reason, /基准来源非权威/);
});

test("S3 接线 DH-07：折算分母取台账自载天数 → REFUSE（合同约定优先，不得替代）", () => {
  const r = validateCheck("P09", { ...CHECK, benchmark: { ...GOOD, denominator: "台账各月应出勤天数（18~23 天）" } });
  assert.equal(r.ok, false);
  assert.match(r.reason, /折算分母取被审计单位自载天数/);
  assert.match(r.reason, /DH-07/);
});

test("S3 接线 DH-07：折算类缺 denominator → REFUSE，并在退件语里给出两口径金额差", () => {
  const { denominator, ...noDen } = GOOD;
  const r = validateCheck("P09", { ...CHECK, benchmark: noDen });
  assert.equal(r.ok, false);
  assert.match(r.reason, /缺 benchmark\.denominator 折算分母/);
  assert.match(r.reason, /17,510\.00 元 vs 招标 22 天分母 178,310\.00 元/, "退件语须把 M-01 的 10.18 倍差写出来，让执行岗知道代价");
});

test("S3 接线 DH-07：折算分母只给制度出处 → REFUSE（折算基数是合同条款事项）", () => {
  const r = validateCheck("P09", {
    ...CHECK,
    benchmark: { ...GOOD, source: "《信息技术服务外包管理办法》第 12 条", quote: "服务费用按月结算并考核" },
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /折算分母出处不是合同／招标一类约定/);
});

test("S3 接线 grounding：论断金额未挂原子论断 → REFUSE", () => {
  const { claims, ...noClaims } = GOOD;
  const r = validateCheck("P09", { ...CHECK, benchmark: noClaims });
  assert.equal(r.ok, false);
  assert.match(r.reason, /缺 benchmark\.claims 原子论断数组/);
});

test("S3 接线 grounding：claims 证据指向未登记路径 → REFUSE", () => {
  const r = validateCheck("P09", {
    ...CHECK,
    benchmark: { ...GOOD, claims: [{ claim: "多计 17,510.00 元", evidence: "analysis/别处/未登记.csv" }] },
  });
  assert.equal(r.ok, false);
  assert.match(r.reason, /不在本条核查的 evidence 清单内/);
});

test("S3 接线：降级出口可用——同一事实改报 suspect 不被基准闸拦（取不到约定文件时的合法出路）", () => {
  const r = validateCheck("P09", { checkId: "P09-C2", conclusion: "suspect", subject: "结算服务月数折算口径", process: "重算", logic: "分母口径待核", basis: "台账" });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test("S3 接线：非差异论断（义务未履行类 confirmed）不被基准闸拦", () => {
  const r = validateCheck("P01", {
    ...CHECK, checkId: "P01-C1", subject: "验收组织义务", logic: "未按约定组织验收",
    facts: "9 份业绩合同落款空白", negativeImpact: "验收义务未履行", consequenceEvidence: "结算单未经验收即付款",
  });
  assert.equal(r.ok, true, JSON.stringify(r));
});

// ── S2 执行单元闸：答案前置拦截 ＋ DH-07 优先级 ──────────────────────────────

test("S2 接线：验收口径预填结果数值 → 拦（M-01 P09-U2 原文）", () => {
  const units = [{
    unitId: "P09-U2", programId: "P09",
    单元内容: "按招标文件第五章 4.2（3）约定的每月 22 天，对台账逐月表 150 条全量重算服务月数，标注二者之差大于 0.005 月的 118 条不符记录",
    验收口径: "150/150 条有重算值与差值；118 条不符（记载偏高 102 条、偏低 16 条，净 +7.23 月）可复算；重算公式写入表头",
  }];
  const misses = s2UnitBenchmarkGate(units);
  assert.ok(misses.length >= 1, JSON.stringify(misses));
  assert.ok(misses.some((m) => m.startsWith("P09-U2·验收口径") && /118 条不符/.test(m)), JSON.stringify(misses));
  assert.match(misses[0], /判断风险成立＋基准正确/, "退件语须给出正确口径：验收标准＝判断风险成立＋基准正确");
});

test("S2 接线：同一单元只写产出与覆盖要求 → 放行（不误伤合规写法）", () => {
  const units = [{
    unitId: "P09-U2", programId: "P09",
    单元内容: "按招标文件第五章 4.2（3）约定的每月 22 天，对台账逐月表全量重算服务月数并与台账记载逐条比对，不符行按月按人分组",
    验收口径: "全量 150 条须逐条有重算值与差值；不符行须逐条追溯到结算单；重算公式与条款出处写入表头；阈值｜差｜＞0.005 月",
  }];
  assert.deepEqual(s2UnitBenchmarkGate(units), []);
});

test("S2 接线 DH-07：约定分母被降为「备选」→ 拦，并给出优先级原文", () => {
  const units = [{
    unitId: "P09-U2", programId: "P09",
    单元内容: "全量重算服务天数除以应出勤天数，同时以 22 天/月为备选分母并列一套结果，两套口径差异分列不合并",
    验收口径: "全量有重算值与差值；两套分母结果分列",
  }];
  const misses = s2UnitBenchmarkGate(units);
  assert.ok(misses.some((m) => /降为「备选」/.test(m)), JSON.stringify(misses));
  assert.ok(misses.some((m) => /DH-07/.test(m) && /合同明确约定＞自然日 30/.test(m)), JSON.stringify(misses));
  assert.ok(misses.some((m) => /折算分母取被审计单位单方记录的「应出勤天数」/.test(m)), JSON.stringify(misses));
});

test("S2 接线 DH-07：同一程序内两单元分母冲突 → 拦（U1 用 22 天、U2 用台账自载天数）", () => {
  const units = [
    { unitId: "P09-U1", programId: "P09", 单元内容: "取招标文件第五章 4.2（3）折算条款原文入表头", 验收口径: "22 天/月为唯一适用分母的条款出处（条款号加页码加原文摘录）入表头" },
    { unitId: "P09-U2", programId: "P09", 单元内容: "以台账自载应出勤天数为分母重算服务月数", 验收口径: "全量有重算值与差值" },
  ];
  const misses = s2UnitBenchmarkGate(units);
  assert.ok(misses.some((m) => m.startsWith("P09：同一程序内单元折算分母冲突")), JSON.stringify(misses));
});

test("S2 接线：不同程序之间的分母差异不报冲突（跨域口径本就可不同）", () => {
  const units = [
    { unitId: "P09-U1", programId: "P09", 单元内容: "服务月数按每月 22 天为分母折算", 验收口径: "全量有重算值" },
    { unitId: "P11-U1", programId: "P11", 单元内容: "人天折算以自然日 30 为分母", 验收口径: "全量有重算值" },
  ];
  assert.deepEqual(s2UnitBenchmarkGate(units).filter((m) => /冲突/.test(m)), []);
});
