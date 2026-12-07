// 物化层一期测试（机器可判）：身份归一/冻结词典/复核带/宽表拼装/出处/缺口/重放/流程卡/表格化/存储/CLI e2e/通用性。
// 用法：node tests/materialize-test.mjs [--no-python]（--no-python 跳过 parquet/duckdb/CLI 实库段）
// 零网络零模型（身份映射 client=null，语义档全落人工——保守纪律本身被测）；
// parquet/ingest/export 段走真实 python duckdb（本机已有，零新依赖）。夹具全通用名（张三/李四…），零项目词。
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { PY } from "../src/py-cmd.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { sha256, stableStringify } from "../src/graphrag/util.mjs";
import { normalizeIdNumber, buildIdentityMap, collectMentions, graphPriorMentions, identityIndex } from "../src/materialize/identity.mjs";
import { normPeriod, normPeriodRange, evalExpr, validateRecipe, assembleWide, replayCompare } from "../src/materialize/wide.mjs";
import { validateCard, confirmCard, cardGaps } from "../src/materialize/card.mjs";
import { extractPipe, extractHtml, extractBlocks, tabularize } from "../src/materialize/tabularize.mjs";
import { storeLayout, versionIdOf, prepareVersion, switchCurrent, readCurrent, loadTables, readDictionary, appendAdjudication } from "../src/materialize/store.mjs";

const REPO = join(import.meta.dirname, "..");
const NO_PY = process.argv.includes("--no-python");
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra ? "｜" + extra : ""}`); }
};
const section = (s) => console.log(`\n== ${s} ==`);
const WORK = join(tmpdir(), `mt_test_${process.pid}`);
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

const ID_A = "11010119900101004X";
const ID_B = "110101199001010058";
const ID_C = "110101199001010066";
const ID_D = "110101199001010074";
const ID_E = "110101199001010082";

// ---------- T1 身份归一 ----------
section("T1 身份归一：证件号最强键/规则归一/同名不同证/一字差不自动并/确定性");
ok("证件号干净18位", normalizeIdNumber(ID_A).id === ID_A && !normalizeIdNumber(ID_A).noisy);
ok("证件号X大写", normalizeIdNumber("11010119900101004x").id === ID_A);
ok("证件号噪声提取标noisy", normalizeIdNumber(`备注${ID_A}号`).id === ID_A && normalizeIdNumber(`备注${ID_A}号`).noisy);
ok("证件号17位拒作键", normalizeIdNumber("21028219910305012").id === null);
ok("证件号空值拒", normalizeIdNumber("None").id === null && normalizeIdNumber(null).id === null);

const mentions1 = [
  { name: "张三", id_number: ID_A, source_role: "结算", locator: "结算单A#行1" },
  { name: "张 三", id_number: null, source_role: "台账", locator: "台账A#行1" },   // 空白变体→规则归一并
  { name: "張三", id_number: ID_A, source_role: "对应表", locator: "对应表#行1" }, // 繁体不归并（CJK本体不动）→经证号并
  { name: "李四", id_number: ID_B, source_role: "结算", locator: "结算单A#行2" },
  { name: "王五", id_number: ID_C, source_role: "台账", locator: "台账A#行3" },
  { name: "王五", id_number: ID_D, source_role: "结算", locator: "结算单A#行4" }, // 同名不同证号→两个人
  { name: "张叁", id_number: null, source_role: "结算", locator: "结算单A#行5" }, // 一字差→人工档不自动并
];
const r1 = await buildIdentityMap(mentions1, { coreRoles: ["结算", "台账"] });
const zhang = r1.rows.find((r) => r.id_numbers.includes(ID_A));
ok("证号聚簇跨写法", zhang && zhang.aliases.some((a) => a.name === "张 三") && zhang.aliases.some((a) => a.name === "張三"), JSON.stringify(zhang?.aliases));
ok("证号档method=exact_id", zhang?.method === "exact_id" && zhang?.confidence === "high");
const wangRows = r1.rows.filter((r) => r.canonical_name === "王五");
ok("同名不同证号拆两人", wangRows.length === 2 && wangRows.every((r) => r.id_numbers.length === 1));
ok("同名不同证号冲突留痕", r1.conflicts.some((c) => c.type === "同名不同证件号"));
ok("冲突行核心深核待裁", wangRows.every((r) => r.review_tier === "core" && r.review_status === "pending_human"));
const zhangsan = r1.rows.find((r) => r.canonical_name === "张叁");
ok("一字差不自动并", zhangsan && zhangsan.person_key !== zhang.person_key);
ok("一字差进人工裁决队列", r1.adjudications.some((a) => a.status === "pending_human" && a.keys.includes("name:张叁")));
ok("核心源参与→core带", r1.rows.every((r) => r.review_tier === "core"));
// 确定性：打乱输入序→同产出
const shuffled = [...mentions1].reverse();
const r1b = await buildIdentityMap(shuffled, { coreRoles: ["结算", "台账"] });
ok("输入序无关确定性", stableStringify(r1.rows) === stableStringify(r1b.rows));
// 歧义拒配
const idx1 = identityIndex(r1.rows);
ok("证号解析优先", idx1.resolve({ id_number: ID_A, name: "随便" }).person_key === zhang.person_key);
ok("同名多键歧义拒配", idx1.resolve({ name: "王五" }).via === "ambiguous");
ok("未命中不猜", idx1.resolve({ name: "不存在的人" }).via === "miss");
// 收集器与图先验（CLI 消费路径的纯函数直测）
const cm = collectMentions(new Map([["对应表", [{ 自然人: "张三", 台账写法: "张 三", 结算写法: "張三", 身份证号主键: ID_A, 定位: "R1" }]]]), { sources: [{ role: "对应表", name_column: "自然人", name_columns: ["台账写法", "结算写法"], id_column: "身份证号主键", locator_columns: ["定位"] }] });
ok("collectMentions多写法+证号+定位", cm.length === 1 && cm[0].aliases.length === 2 && cm[0].id_number === ID_A && cm[0].locator === "R1");
const gp = graphPriorMentions([{ id: "ent-1", title: "张三", type: "人员", variants: [{ title: "张 三", count: 2 }], text_unit_ids: ["tu-a", "tu-b"] }, { id: "ent-2", title: "某公司", type: "组织机构", variants: [], text_unit_ids: [] }], {});
ok("图先验只收人员+变体别名+unit出处", gp.length === 1 && gp[0].aliases[0] === "张 三" && gp[0].unit_id === "tu-a");
// 停用名：共享占位名不得假并不同人
const mentionsStop = [
  { name: "张三", id_number: ID_A, source_role: "对应表", locator: "c#1", aliases: ["无", "（空值）"] },
  { name: "李四", id_number: ID_B, source_role: "对应表", locator: "c#2", aliases: ["无"] },
  { name: null, id_number: ID_C, source_role: "结算", locator: "c#3", aliases: [] },
];
const rStop = await buildIdentityMap(mentionsStop, { stopPatterns: ["^无$", "空值"] });
ok("停用名过滤占位别名", rStop.rows.every((r) => !r.aliases.some((a) => a.name === "无" || a.name === "（空值）")));
ok("占位名不假并不同人", rStop.rows.find((r) => r.id_numbers.includes(ID_A))?.person_key !== rStop.rows.find((r) => r.id_numbers.includes(ID_B))?.person_key);
ok("全停用名但证号有效仍保留", rStop.rows.some((r) => r.id_numbers.includes(ID_C)));

// ---------- T2 冻结词典 ----------
section("T2 冻结词典：人工裁决才入/幂等/same合并/diff永不并/守卫");
const DICT_ROOT = join(WORK, "dict");
ok("无署名拒裁决", !appendAdjudication(DICT_ROOT, { keys: ["name:张三", "name:张叁"], verdict: "same", by: "" }).ok);
ok("same须≥2键", !appendAdjudication(DICT_ROOT, { keys: ["name:张三"], verdict: "same", by: "测试员" }).ok);
const adj1 = appendAdjudication(DICT_ROOT, { keys: ["name:张三", "name:张叁"], verdict: "same", canonical_name: "张三", by: "测试员", basis: "证号一致旁证" });
ok("裁决入词典", adj1.ok && adj1.entry.entry_id.startsWith("ADJ-"));
const adj2 = appendAdjudication(DICT_ROOT, { keys: ["name:张三", "name:张叁"], verdict: "same", canonical_name: "张三", by: "测试员" });
ok("同内容幂等复用", adj2.ok && adj2.reused);
const r2 = await buildIdentityMap(mentions1, { dictionary: readDictionary(DICT_ROOT), coreRoles: ["结算", "台账"] });
const frozen = r2.rows.find((r) => r.id_numbers.includes(ID_A));
ok("词典same生效合并", frozen.aliases.some((a) => a.name === "张叁") && frozen.method === "frozen");
ok("词典指定canonical名", frozen.canonical_name === "张三" && frozen.flags.includes("词典指定名"));
ok("冻结后不再待裁", frozen.review_status === "frozen");
// diff 裁决：同名同证号共现也永不并
const DICT_ROOT2 = join(WORK, "dict2");
appendAdjudication(DICT_ROOT2, { keys: [`id:${ID_A}`, "name:张三"], verdict: "diff", by: "测试员", basis: "测试永不并" });
const r2b = await buildIdentityMap(mentions1, { dictionary: readDictionary(DICT_ROOT2) });
ok("diff裁决永不并（证号共现也拆）", r2b.rows.filter((r) => r.canonical_name === "张三" || r.id_numbers.includes(ID_A)).length >= 2);
ok("diff与证号冲突留痕", r2b.conflicts.some((c) => c.type === "人工diff与证号冲突"));

// ---------- T3 复核带 ----------
section("T3 复核带：核心深核/辅助浅核/确定性抽样（§10默认②待确认）");
const mentions3 = [
  { name: "甲一", id_number: ID_A, source_role: "结算", locator: "s#1" },
  { name: "乙二", id_number: ID_B, source_role: "备注", locator: "b#1" },
  { name: "丙三", id_number: ID_C, source_role: "备注", locator: "b#2" },
];
const r3 = await buildIdentityMap(mentions3, { coreRoles: ["结算"], shallowSampleRate: 1.0, seed: 7 });
ok("核心源→core", r3.rows.find((r) => r.id_numbers.includes(ID_A)).review_tier === "core");
ok("辅助源→aux", r3.rows.filter((r) => r.review_tier === "aux").length === 2);
ok("aux确定性档自动可用", r3.rows.filter((r) => r.review_tier === "aux").every((r) => r.review_status === "auto_ok"));
ok("浅核抽样率1全抽", r3.review.shallow_sample.length === 2);
const r3b = await buildIdentityMap(mentions3, { coreRoles: ["结算"], shallowSampleRate: 1.0, seed: 7 });
ok("抽样确定性（同种子同样本）", stableStringify(r3.review) === stableStringify(r3b.review));

// ---------- T4 宽表拼装 ----------
section("T4 宽表：按问题编址/缺口状态列/行级出处/计算列/不静默丢弃");
const identRows = r1.rows;
const ledgerRows = [
  { 姓名: "张三", 期间: "2023年6月", 服务月数: "0.5", 文件: "台账.xlsx.md", 行号: "1" },
  { 姓名: "李四", 期间: "2023-06", 服务月数: "0.5", 文件: "台账.xlsx.md", 行号: "2" },
  { 姓名: "王五", 期间: "2023年7月", 服务月数: "1", 文件: "台账.xlsx.md", 行号: "3" },
];
const settleRows = [
  { 姓名: "张三", 身份证号: ID_A, 期间: "2023年6月", 整月标准: "30000", 结算金额: "15000", 文件: "结算A.pdf.md", 页: "2", 行号: "1" },
  { 姓名: "李四", 身份证号: ID_B, 期间: "2023年6月", 整月标准: "20000", 结算金额: "10000", 文件: "结算A.pdf.md", 页: "2", 行号: "2" },
  { 姓名: "张叁", 身份证号: null, 期间: "2023年6月", 整月标准: "28000", 结算金额: "14000", 文件: "结算A.pdf.md", 页: "2", 行号: "5" },
  { 姓名: "李四", 身份证号: ID_B, 期间: "2023年6月", 整月标准: "20000", 结算金额: "500", 文件: "结算B.pdf.md", 页: "1", 行号: "1" }, // 同人同月第二笔→sum
  { 姓名: "王五", 身份证号: ID_D, 期间: "2023年7月", 整月标准: "18000", 结算金额: "18000", 文件: "结算A.pdf.md", 页: "3", 行号: "1" }, // 只有结算侧（台账侧同名歧义）→不可算
];
const socialRows = [
  { 姓名: "张三", 证件号码: ID_A, 参保单位: "甲公司", 文件: "社保.pdf.md" },
  { 姓名: "钱七", 证件号码: ID_E, 参保单位: "乙公司", 文件: "社保.pdf.md" }, // 身份映射未收（只社保源）→wide unresolved
];
const recipe = {
  schema: "materialize-wide/v1",
  question_id: "settle-check", question: "人员×期间结算金额核对（测试）",
  grain: { entity: "person", period: "month" },
  sources: [
    { role: "台账", table: "src_ledger", entity_column: "姓名", period_column: "期间", columns: [{ src: "服务月数", as: "服务月数" }], locator_columns: ["文件", "行号"] },
    { role: "结算", table: "src_settle", entity_column: "姓名", id_column: "身份证号", period_column: "期间", columns: [{ src: "整月标准", as: "整月标准", agg: "first" }, { src: "结算金额", as: "结算金额" }], locator_columns: ["文件", "页", "行号"] },
    { role: "社保", table: "src_social", entity_column: "姓名", id_column: "证件号码", period_scope: "entity", columns: [{ src: "参保单位", as: "参保单位", agg: "first" }], locator_columns: ["文件"] },
  ],
  required_roles: ["台账", "结算"],
  compute: [{ as: "理论金额", expr: "结算__整月标准 * 台账__服务月数" }, { as: "差额", expr: "结算__结算金额 - 理论金额" }],
};
ok("配方校验过", validateRecipe(recipe).ok);
const badRecipe = { ...recipe, question_id: "", required_roles: ["不存在"] };
ok("配方缺必填fail", !validateRecipe(badRecipe).ok);
const w = assembleWide(recipe, { sources: new Map([["台账", ledgerRows], ["结算", settleRows], ["社保", socialRows]]), identityRows: identRows });
const zhangRow = w.rows.find((r) => r.person_key === zhang.person_key && r.period === "2023-06");
ok("张三行可算", zhangRow?.status === "可算", JSON.stringify(zhangRow));
ok("计算列理论金额", zhangRow?.理论金额 === 15000);
ok("同人同月多笔sum差额", w.rows.find((r) => r.canonical_name === "李四" && r.period === "2023-06")?.结算__结算金额 === 10500);
ok("李四差额500", w.rows.find((r) => r.canonical_name === "李四" && r.period === "2023-06")?.差额 === 500);
ok("缺必填→不可算+缺什么", w.rows.find((r) => r.canonical_name === "王五")?.status === "不可算" && w.rows.find((r) => r.canonical_name === "王五")?.missing_detail === "缺台账");
ok("单源行→单点或不可算", ["单点", "不可算"].includes(w.rows.find((r) => r.canonical_name === "张叁")?.status));
ok("全期源并入期间行", zhangRow?.社保__参保单位 === "甲公司");
ok("行级出处_prov", JSON.parse(zhangRow._prov).结算?.[0]?.includes("结算A.pdf.md") && JSON.parse(zhangRow._prov).台账?.[0]?.includes("台账.xlsx.md"));
ok("身份复核状态随表", zhangRow.identity_review === "pending_human" || zhangRow.identity_review === "auto_ok");
ok("未命中身份不静默丢弃", w.unresolved.some((u) => u.name === "钱七" && u.reason === "身份映射未命中"));
ok("同名歧义行进unresolved", w.unresolved.some((u) => u.name === "王五" && u.reason.includes("同名多键")));
ok("表卡覆盖率/状态分布", w.card.coverage.unresolved_rows === w.unresolved.length && w.card.status_distribution.不可算 >= 1 && w.card.question_id === "settle-check");
ok("表卡列→源映射", w.card.columns.every((c) => c.from_role && c.src_column));
// 王五台账行经同名歧义→unresolved，故王五(证号C)无台账行；验证不猜
ok("歧义不猜（王五证号C无宽表行或不可算）", !w.rows.some((r) => r.person_key === wangRows.find((x) => x.id_numbers.includes(ID_C))?.person_key && r.status === "可算"));

// ---------- T4b 期间对齐（月源归入区间脊） ----------
section("T4b 期间对齐：结算区间为脊/台账月归入/无区间月保留不猜");
const settleQ = [
  { 姓名: "张三", 身份证号: ID_A, _period_label: "2023-07~2023-09", _period_start: "2023-07", _period_end: "2023-09", 整月标准: "30000", 结算金额: "90000", 文件: "Q3.pdf.md", 页: "1", 行号: "1" },
];
const ledgerM = [
  { 姓名: "张三", 期间: "2023年7月", 服务月数: "1", 文件: "台账.md", 行号: "1" },
  { 姓名: "张三", 期间: "2023年8月", 服务月数: "1", 文件: "台账.md", 行号: "2" },
  { 姓名: "张三", 期间: "2023年9月", 服务月数: "0.5", 文件: "台账.md", 行号: "3" },
  { 姓名: "张三", 期间: "2023年10月", 服务月数: "1", 文件: "台账.md", 行号: "4" },
];
const recipeQ = {
  schema: "materialize-wide/v1", question_id: "q-align", question: "季度结算对月度台账（测试）",
  sources: [
    { role: "台账", table: "src_ledger", entity_column: "姓名", period_column: "期间", columns: [{ src: "服务月数", as: "服务月数" }], locator_columns: ["文件", "行号"] },
    { role: "结算", table: "src_settle", entity_column: "姓名", id_column: "身份证号", period_kind: "range", period_column: "_period_label", range_start_column: "_period_start", range_end_column: "_period_end", columns: [{ src: "整月标准", as: "整月标准", agg: "first" }, { src: "结算金额", as: "结算金额" }], locator_columns: ["文件", "页", "行号"] },
  ],
  period_alignment: { range_role: "结算" },
  required_roles: ["台账", "结算"],
  compute: [{ as: "理论金额", expr: "结算__整月标准 * 台账__服务月数" }, { as: "差额", expr: "结算__结算金额 - 理论金额" }],
};
const wq = assembleWide(recipeQ, { sources: new Map([["台账", ledgerM], ["结算", settleQ]]), identityRows: identRows });
const qRow = wq.rows.find((r) => r.period === "2023-07~2023-09");
ok("月源归入区间脊", qRow?.台账__服务月数 === 2.5 && qRow?.status === "可算");
ok("区间理论金额/差额", qRow?.理论金额 === 75000 && qRow?.差额 === 15000);
ok("无区间月保留月键不猜", wq.rows.some((r) => r.period === "2023-10" && r.status === "不可算" && r.missing_detail === "缺结算"));
ok("对齐统计入表卡", wq.card.period_alignment?.mapped === 3 && wq.card.period_alignment?.unmapped === 1 && wq.card.period_range?.[0] === "2023-07");
// ---------- T5 期间归一/表达式/重放 ----------
section("T5 期间归一/安全表达式/重放等值");
ok("期间中文", normPeriod("2023年6月") === "2023-06");
ok("期间ISO", normPeriod("2023-06-17") === "2023-06");
ok("期间紧凑", normPeriod("202306") === "2023-06");
ok("期间区间取起月", normPeriod("2023年6月17日至2023年6月30日") === "2023-06");
ok("期间社保区间", normPeriod("202309-202309") === "2023-09");
ok("期间非法月拒", normPeriod("2023年13月") === null);
ok("期间不可解析null", normPeriod("无期间") === null);
ok("区间归一中文", normPeriodRange("2023年6月17日至2023年6月30日")?.label === "2023-06~2023-06");
ok("区间归一OCR空白", normPeriodRange("2023年7月1日至2023  年9月30日")?.label === "2023-07~2023-09");
ok("区间归一单月兜底", normPeriodRange("2024年4月")?.label === "2024-04~2024-04");
ok("区间倒置拒", normPeriodRange("2023年9月1日至2023年7月1日") === null);
ok("表达式优先级", evalExpr("2 + 3 * 4", {}) === 14);
ok("表达式括号", evalExpr("(2 + 3) * 4", {}) === 20);
ok("表达式中文列名", evalExpr("结算金额 - 理论金额", { 结算金额: "15,000", 理论金额: 15000 }) === 0);
ok("表达式null传染", evalExpr("a + b", { a: 1, b: null }) === null);
ok("表达式除零null", evalExpr("a / b", { a: 1, b: 0 }) === null);
let threw = false; try { evalExpr("a +", { a: 1 }); } catch { threw = true; }
ok("表达式非法抛错", threw);
const cmp1 = replayCompare(w.rows, JSON.parse(JSON.stringify(w.rows)));
ok("重放等值", cmp1.equal && cmp1.diff_count === 0);
const mutated = JSON.parse(JSON.stringify(w.rows)); mutated[0].差额 = 999;
const cmp2 = replayCompare(w.rows, mutated);
ok("重放差异检出", !cmp2.equal && cmp2.diff_count === 1 && cmp2.first_diffs.length === 1);

// ---------- T6 流程卡 ----------
section("T6 流程卡：三段式/引用闸/人确认/差距路由");
const aiCard = {
  schema: "materialize-card/v1", card_id: "PROC-TEST", process: "测试服务结算流程", goal: "核清结算金额依据",
  origin: "ai", status: "draft",
  stages: [
    { stage: "月度结算", statement: "按整月标准×服务月数结算", controller: "甲方项目部", data_material: "结算单", clause_ref: { doc: "合同A.pdf", locator: "第3条", quote: "服务费按整月费用标准×服务时间计算" } },
  ],
  gaps: [{ what: "考勤确认制度文件", affects: "服务月数认定", ask: "考勤谁确认、依据什么制度", material: "考勤管理制度" }],
};
ok("AI卡带引用过闸", validateCard(aiCard).ok);
const noRef = JSON.parse(JSON.stringify(aiCard)); delete noRef.stages[0].clause_ref;
ok("AI卡无引用fail-closed", !validateCard(noRef).ok && validateCard(noRef).errors.some((e) => e.includes("clause_ref")));
const humanCard = { ...aiCard, origin: "human", stages: [{ stage: "月度结算", statement: "人给的流程", controller: "甲方", data_material: "结算单", source: "项目负责人口述" }] };
ok("人给卡记来源过闸", validateCard(humanCard).ok);
const humanNoSrc = JSON.parse(JSON.stringify(humanCard)); delete humanNoSrc.stages[0].source;
ok("人给卡无来源fail", !validateCard(humanNoSrc).ok);
ok("无署名拒确认", !confirmCard(aiCard, { by: "" }).ok);
const confirmed = confirmCard(aiCard, { by: "测试负责人" });
ok("人确认生效", confirmed.ok && confirmed.card.status === "confirmed" && confirmed.card.confirmed_by === "测试负责人");
ok("确认幂等", confirmCard(confirmed.card, { by: "测试负责人" }).reused);
const GAP_ROOT = join(WORK, "gaproot");
const gr = cardGaps(aiCard, { projectRoot: GAP_ROOT, programId: "P-TEST" });
ok("差距入待登记队列", gr.ok && gr.gapIds.length === 1);
const queueFile = join(GAP_ROOT, "资料清单", "资料待登记队列.jsonl");
ok("队列文件真实落盘", existsSync(queueFile) && readFileSync(queueFile, "utf-8").includes("考勤确认制度文件"));
ok("访谈提纲含三要素", gr.outline.includes("影响哪个判断") && gr.outline.includes("访谈问什么") && gr.outline.includes("补什么资料"));
const conflictCard = { ...aiCard, conflicts: [{ statement_a: "先付", statement_b: "后付", sources: ["合同A", "纪要B"] }] };
ok("矛盾并排呈现入提纲", cardGaps(conflictCard, { projectRoot: GAP_ROOT }).outline.includes("甲说：先付") && cardGaps(conflictCard, { projectRoot: GAP_ROOT }).outline.includes("乙说：后付"));

// ---------- T7 表格化 ----------
section("T7 表格化：管道表/HTML表/人员块（零模型，出处随行）");
const pipeText = "## 2023年6月\n| 序号 | 姓名 | 月数 |\n| --- | --- | --- |\n| 1 | 张三 | 0.5 |\n| 2 | 李四 | 1 |\n## 2023年7月\n| 序号 | 姓名 | 月数 |\n| --- | --- | --- |\n| 1 | 王五 | 1 |\n";
const pipeRows = extractPipe(pipeText, {});
ok("管道表分节期间", pipeRows.length === 3 && pipeRows[0]._period === "2023-06" && pipeRows[2]._period === "2023-07");
ok("管道表头作列名", pipeRows[0].姓名 === "张三" && pipeRows[0]._row === 1);
const htmlText = '<!-- page 1 -->\n<table><tr><td colspan="2">标题</td></tr></table>\n<!-- page 2 -->\n<table><tr><td>序号</td><td>姓名</td><td>金额</td></tr><tr><td>1</td><td>张三</td><td>15000</td></tr></table>';
const htmlRows = extractHtml(htmlText, { header_contains: ["姓名", "金额"] });
ok("HTML选表+页出处", htmlRows.length === 1 && htmlRows[0]._page === 2 && htmlRows[0].金额 === "15000");
const htmlMulti = '<table><tr><td>结算期间：2023年6月17日至2023年6月30日</td></tr></table><table><tr><td>姓名</td><td>金额</td></tr><tr><td>张三</td><td>1</td></tr></table><table><tr><td>结算期间：2023年7月1日至2023年7月31日</td></tr></table><table><tr><td>姓名</td><td>金额</td></tr><tr><td>张三</td><td>2</td></tr></table>';
const htmlMultiRows = extractHtml(htmlMulti, { header_contains: ["姓名", "金额"], period: { from: "preceding", pattern: "结算期间[：:]\\s*(\\d{4}年\\d{1,2}月)" } });
ok("HTML多月表前期间各归各", htmlMultiRows.length === 2 && htmlMultiRows[0]._period === "2023-06" && htmlMultiRows[1]._period === "2023-07");
const htmlNoise = '<table><tr><td>序号</td><td>姓名</td><td>金额</td></tr><tr><td>1</td><td>张三</td><td>15000</td></tr><tr><td></td><td>我</td><td></td></tr><tr><td>合计</td><td></td><td>15000</td></tr></table>';
const htmlFiltered = extractHtml(htmlNoise, { header_contains: ["姓名", "金额"], row_filter: { column: "序号", pattern: "^\\d+$" } });
ok("HTML行过滤剔噪声/合计", htmlFiltered.length === 1 && htmlFiltered[0].姓名 === "张三");
const htmlOcr = '<table><tr><td>号</td><td>服务人员姓名</td><td>服务费结算金额G5</td></tr><tr><td>1</td><td>张三</td><td>4340</td></tr><tr><td></td><td>我</td><td></td></tr></table>';
const htmlMapped = extractHtml(htmlOcr, { header_contains: ["服务人员姓名", "服务费结算金额"], header_map: [{ pattern: "^(序号|号)$", as: "序号" }, { pattern: "服务费结算金额", as: "服务费结算金额" }], row_filter: [{ column: "服务人员姓名", pattern: "^[\\u4e00-\\u9fff]{2,6}$" }, { column: "服务费结算金额", pattern: "^\\d+(\\.\\d+)?$" }] });
ok("OCR表头列角色映射+多条件行过滤", htmlMapped.length === 1 && htmlMapped[0].序号 === "1" && htmlMapped[0].服务费结算金额 === "4340");
const htmlRange = extractHtml(htmlMulti, { header_contains: ["姓名", "金额"], period: { from: "preceding", pattern: "结算期间[：:][^<\\n]{5,60}", range: true } });
ok("HTML区间期间三列", htmlRange[0]._period_label === "2023-06~2023-06" && htmlRange[1]._period_start === "2023-07" && htmlRange[1]._period_end === "2023-07");
const blockText = "张三（社保编码：123，证件号码：" + ID_A + "）养老\n202301-202306\n甲公司\n李四（社保编码：456，证件号码：" + ID_B + "）养老\n202302-202307\n乙公司\n";
const blockRows = extractBlocks(blockText, {
  block_start: "(?<name>[^\\s（]+)（社保编码：(?<social_code>\\d+)，证件号码：(?<id_number>\\d{17}[\\dXx])）",
  multi: [{ as: "参保期间", pattern: "(\\d{6}-\\d{6})" }],
  fields: [{ as: "单位", pattern: "\\n([^\\n]+公司)" }],
});
ok("人员块切块+命名组", blockRows.length === 2 && blockRows[0].name === "张三" && blockRows[0].id_number === ID_A);
ok("块内多匹配并列", blockRows[0].参保期间 === "202301-202306" && blockRows[1].单位 === "乙公司");
const TAB_ROOT = join(WORK, "tab");
mkdirSync(TAB_ROOT, { recursive: true });
writeFileSync(join(TAB_ROOT, "a.md"), pipeText, "utf-8");
const tabOut = tabularize([{ name: "ledger", file: "a.md", format: "pipe" }], { root: TAB_ROOT });
ok("tabularize驱动补_file", tabOut.get("ledger")[0]._file === "a.md");
writeFileSync(join(TAB_ROOT, "张三合同.pdf.md"), "甲方：某公司\n身份证号：" + ID_A + "\n", "utf-8");
const tabFn = tabularize([{ name: "contract", file: "张三合同.pdf.md", format: "blocks", block_start: "^", fields: [{ as: "身份证号", pattern: "(\\d{17}[\\dXx])" }], filename_fields: [{ as: "姓名候选", pattern: "^([\\u4e00-\\u9fff]{2,4})合同" }] }], { root: TAB_ROOT });
ok("文件名要素+整文件块", tabFn.get("contract")[0].姓名候选 === "张三" && tabFn.get("contract")[0].身份证号 === ID_A);

// ---------- T8 存储（版本/词典/CURRENT） ----------
section("T8 存储：内容寻址版本/幂等/冲突拒写/CURRENT蓝绿");
const STORE_ROOT = join(WORK, "store");
const tables8 = { identity_map: [{ person_key: "per-x", canonical_name: "张三" }] };
const sidecar8 = { "stats.json": JSON.stringify({ persons: 1 }) };
const ver8 = versionIdOf("fp8", tables8, sidecar8, { kind: "identity" });
ok("版本id前缀MT-", ver8.startsWith("MT-"));
const prep8 = prepareVersion(STORE_ROOT, ver8, { tables: tables8, sidecar: sidecar8, manifest: { kind: "identity" } });
ok("版本落盘回读", !prep8.reused && loadTables(prep8.dir).identity_map[0].canonical_name === "张三");
const prep8b = prepareVersion(STORE_ROOT, ver8, { tables: tables8, sidecar: sidecar8, manifest: { kind: "identity" } });
ok("同内容幂等复用", prep8b.reused);
let conflict8 = false;
try { prepareVersion(STORE_ROOT, ver8, { tables: { identity_map: [{ person_key: "per-x", canonical_name: "李四" }] }, sidecar: sidecar8, manifest: { kind: "identity" } }); }
catch (e) { conflict8 = e.code === "MATERIALIZE_VERSION_CONFLICT"; }
ok("异内容冲突拒写", conflict8);
switchCurrent(STORE_ROOT, { identity: ver8 });
switchCurrent(STORE_ROOT, { wide: { q1: "MT-w1" } });
const cur8 = readCurrent(STORE_ROOT);
ok("CURRENT多件并存", cur8.identity === ver8 && cur8.wide.q1 === "MT-w1" && cur8.identityDir === prep8.dir);
ok("CURRENT无派生键污染", !("identityDir" in JSON.parse(readFileSync(storeLayout(STORE_ROOT).current, "utf-8"))));

// ---------- T9 python 实库段（parquet/ingest/export/CLI e2e） ----------
if (!NO_PY) {
  section("T9 实库：parquet→ingest→mt_表只读查询＋CLI全链路");
  const py = (args) => spawnSync(PY.cmd, [...PY.args, ...args], { encoding: "utf-8", timeout: 300_000 });
  const node = (args) => spawnSync(process.execPath, [join(REPO, "scripts", "materialize.mjs"), ...args], { encoding: "utf-8", timeout: 300_000 });
  const E2E = join(WORK, "e2e");
  mkdirSync(E2E, { recursive: true });
  const db = join(E2E, "analysis", "审计引擎", "ae.duckdb");
  // 源表 jsonl → ae.py ingest（runner 单写者）
  const srcDir = join(E2E, "src");
  mkdirSync(srcDir, { recursive: true });
  writeFileSync(join(srcDir, "ledger.jsonl"), ledgerRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
  writeFileSync(join(srcDir, "settle.jsonl"), settleRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
  writeFileSync(join(srcDir, "social.jsonl"), socialRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
  for (const t of ["ledger", "settle", "social"]) {
    const r = py([join(REPO, "scripts", "ae.py"), "ingest", join(srcDir, `${t}.jsonl`), "--table", `src_${t}`, "--db", db]);
    ok(`ingest src_${t}`, r.status === 0, (r.stderr || r.stdout || "").slice(-200));
  }
  // identity（收集模式）
  const idSpec = {
    entity_type: "人员", core_roles: ["结算", "台账"],
    sources: [
      { role: "台账", table: "src_ledger", name_column: "姓名", period_column: "期间", locator_columns: ["文件", "行号"] },
      { role: "结算", table: "src_settle", name_column: "姓名", id_column: "身份证号", period_column: "期间", locator_columns: ["文件", "页", "行号"] },
    ],
  };
  const idSpecP = join(E2E, "id-spec.json");
  writeFileSync(idSpecP, JSON.stringify(idSpec), "utf-8");
  const ri = node(["identity", "--out", E2E, "--spec", idSpecP, "--db", db]);
  const riJ = JSON.parse(ri.stdout.trim() || "{}");
  ok("CLI identity ok", ri.status === 0 && riJ.ok, (ri.stdout || ri.stderr || "").slice(-300));
  ok("identity版本MT-", riJ.version?.startsWith("MT-"));
  // mt_identity_map 只读查询（L2 切片走 ae_query 同构 SQL）
  const q = py([join(REPO, "scripts", "graphrag-store.py"), "sql", db, "SELECT count(*) n FROM mt_identity_map"]);
  ok("mt_identity_map可查", q.status === 0 && JSON.parse(q.stdout.trim()).rows[0][0] === riJ.stats.persons, (q.stdout || q.stderr || "").slice(-200));
  // wide
  const recipeP = join(E2E, "recipe.json");
  writeFileSync(recipeP, JSON.stringify(recipe), "utf-8");
  const rw = node(["wide", "--recipe", recipeP, "--out", E2E, "--db", db]);
  const rwJ = JSON.parse(rw.stdout.trim() || "{}");
  ok("CLI wide ok", rw.status === 0 && rwJ.ok, (rw.stdout || rw.stderr || "").slice(-300));
  // T9 身份源（台账+结算，无对应表/无台账证号）与 T4 不同→期望行数须用 CLI 产出的身份映射本地重算对照
  const idRowsCli = loadTables(join(storeLayout(E2E).versions, riJ.version)).identity_map ?? [];
  const wCliExpect = assembleWide(recipe, { sources: new Map([["台账", ledgerRows], ["结算", settleRows], ["社保", socialRows]]), identityRows: idRowsCli });
  ok("宽表行数与纯函数一致（同身份输入）", rwJ.stats?.rows === wCliExpect.rows.length, `${rwJ.stats?.rows} vs ${wCliExpect.rows.length}`);
  const qw = py([join(REPO, "scripts", "graphrag-store.py"), "sql", db, `SELECT count(*) n FROM mt_wide_settle_check`]);
  ok("mt_wide_*可查", qw.status === 0 && JSON.parse(qw.stdout.trim()).rows[0][0] === wCliExpect.rows.length);
  // replay 等值
  const rr = node(["replay", "--out", E2E, "--question", "settle-check", "--db", db]);
  const rrJ = JSON.parse(rr.stdout.trim() || "{}");
  ok("CLI replay重放等值", rr.status === 0 && rrJ.equal, (rr.stdout || rr.stderr || "").slice(-300));
  // 幂等：同输入重跑 wide→同版本复用
  const rw2 = node(["wide", "--recipe", recipeP, "--out", E2E, "--db", db]);
  const rw2J = JSON.parse(rw2.stdout.trim() || "{}");
  ok("同输入幂等复用版本", rw2J.version === rwJ.version && rw2J.reused);
  // adjudicate → 词典冻结 → identity 自动重放新版本
  const ra = node(["adjudicate", "--out", E2E, "--keys", "name:张三,name:张叁", "--verdict", "same", "--canonical", "张三", "--by", "测试员", "--db", db]);
  const raJ = JSON.parse(ra.stdout.trim() || "{}");
  ok("CLI adjudicate ok+refresh", ra.status === 0 && raJ.ok && raJ.refreshed?.version !== riJ.version, (ra.stdout || ra.stderr || "").slice(-300));
  ok("词典落盘1条", readDictionary(E2E).length === 1);
  // card save/confirm/gap/trace/status
  const cardP = join(E2E, "card.json");
  writeFileSync(cardP, JSON.stringify(aiCard), "utf-8");
  const rc1 = node(["card", "save", "--card", cardP, "--out", E2E]);
  ok("card save", rc1.status === 0);
  const rc2 = node(["card", "confirm", "--card", cardP, "--out", E2E, "--by", "测试负责人"]);
  ok("card confirm", rc2.status === 0 && JSON.parse(rc2.stdout.trim()).status === "confirmed");
  const rc3 = node(["card", "gap", "--card", cardP, "--out", E2E, "--project-root", E2E]);
  ok("card gap入队列+提纲", rc3.status === 0 && existsSync(join(E2E, "资料清单", "资料待登记队列.jsonl")) && existsSync(join(E2E, "analysis", "materialize", "interviews", "PROC_TEST.md")));
  const rt = node(["trace", "--out", E2E, "--question", "settle-check", "--row", "0"]);
  const rtJ = JSON.parse(rt.stdout.trim() || "{}");
  ok("trace行级出处", rt.status === 0 && rtJ.row?._prov && rtJ.identity?.person_key === rtJ.row.person_key);
  const rcr = node(["card-read", "--out", E2E, "--question", "settle-check"]);
  ok("card-read表卡L1", rcr.status === 0 && JSON.parse(rcr.stdout.trim()).card.question_id === "settle-check");
  const rs = node(["status", "--out", E2E]);
  const rsJ = JSON.parse(rs.stdout.trim() || "{}");
  ok("status对账", rs.status === 0 && rsJ.dictionary_entries === 1 && rsJ.cards === 1 && rsJ.current.identity === raJ.refreshed.version);
  // export 助手只读守卫
  const badExp = py([join(REPO, "scripts", "materialize-store.py"), "export", db, "--sql", "DROP TABLE mt_identity_map", "--out", join(E2E, "x.jsonl")]);
  ok("export写语句物理拒", badExp.status !== 0);
} else {
  section("T9 实库段跳过（--no-python）");
}

// ---------- T10 通用性 ----------
section("T10 通用性：src/materialize 零项目词/零硬编码路径");
{
  const PROJECT_WORDS = [/历史项目/, /集团/, /集团/, /<历史代号>/, /ZLDSX/, /p1_xy/];
  const PATH_PATTERNS = [/[A-Za-z]:[\\/]/, /C:\\Users/, /\/Users\//, /workspace[\\/]/];
  let hits = 0;
  const dir = join(REPO, "src", "materialize");
  for (const f of ["store.mjs", "identity.mjs", "wide.mjs", "card.mjs", "tabularize.mjs"]) {
    const src = readFileSync(join(dir, f), "utf-8");
    let inBlock = false;
    src.split(/\r?\n/).forEach((line) => {
      let code = line;
      if (inBlock) { const e = code.indexOf("*/"); if (e < 0) code = ""; else { code = code.slice(e + 2); inBlock = false; } }
      const b = code.indexOf("/*");
      if (b >= 0) { const e = code.indexOf("*/", b + 2); if (e < 0) { code = code.slice(0, b); inBlock = true; } else code = code.slice(0, b) + code.slice(e + 2); }
      const lc = code.indexOf("//");
      if (lc >= 0) code = code.slice(0, lc);
      for (const re of PROJECT_WORDS) if (re.test(code)) hits++;
      for (const re of PATH_PATTERNS) if (re.test(code)) hits++;
    });
  }
  ok("代码行零项目词/零硬编码路径", hits === 0, String(hits));
}

console.log(`\n== 结果：${pass} PASS / ${fail} FAIL ==`);
rmSync(WORK, { recursive: true, force: true });
process.exit(fail ? 1 : 0);