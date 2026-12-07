// GraphRAG 一期测试（机器可判）：切块/抽取/归一化/图/社区/摘要/简报/存储/查询拒答闸/增量＝重建/通用性。
// 用法：node tests/graphrag-test.mjs [--no-python]（--no-python 跳过 parquet/duckdb 实库段）
// 假模型注入（零网络零 token）；parquet/ingest/WITH RECURSIVE 段走真实 python duckdb（本机已有，零新依赖）。
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from "node:fs";
import { PY } from "../src/py-cmd.mjs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { sha256, stableStringify, similarity, extractNumbers, foldWidth } from "../src/graphrag/util.mjs";
import { scanCorpus, diffManifest, globMatch, loadStructure, loadSpans } from "../src/graphrag/corpus.mjs";
import { makeTextUnits, chunkDocument, sectionSpans, windowQuality, tableDensity, DEFAULT_CHUNK } from "../src/graphrag/text-units.mjs";
import { parseRecords, gleaningFor, extractUnit, extractAll, extractConfigFp, readUnitCache } from "../src/graphrag/extract.mjs";
import { ruleNormalize, cleanType, branchGuard, normalizeEntities, ROLE_WORDS } from "../src/graphrag/normalize.mjs";
import { buildGraph } from "../src/graphrag/graph.mjs";
import { louvain, hierarchicalCommunities, communityReuse } from "../src/graphrag/community.mjs";
import { summarizeDescriptions, communityReports } from "../src/graphrag/summarize.mjs";
import { buildBrief } from "../src/graphrag/brief.mjs";
import { createModelClient } from "../src/graphrag/model.mjs";
import { storeLayout, inputFingerprint, versionIdOf, prepareVersion, switchCurrent, readCurrent, loadTables, readSidecar } from "../src/graphrag/store.mjs";
import { loadIndex, background, anchorEntities, localSearch, unitSlice } from "../src/graphrag/query.mjs";
import { buildIndex, descriptionDrift } from "../src/graphrag/build.mjs";
import { makeFixtureCorpus, makeFakeFetch, fakeConnection, fakeExtractOutput } from "./graphrag-fixture.mjs";

const REPO = join(import.meta.dirname, "..");
const NO_PY = process.argv.includes("--no-python");
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  PASS ${name}`); }
  else { fail++; console.log(`  FAIL ${name}${extra ? "｜" + extra : ""}`); }
};
const section = (s) => console.log(`\n== ${s} ==`);
const WORK = join(tmpdir(), `gr_test_${process.pid}`);
rmSync(WORK, { recursive: true, force: true });
mkdirSync(WORK, { recursive: true });

const mkClient = (opts = {}, cacheDir = null) => {
  const { fetchImpl, state } = makeFakeFetch(opts);
  const client = createModelClient({ connection: fakeConnection, fetchImpl, cacheDir, ledgerPath: null });
  return { client, state, fetchImpl };
};

// ---------- T1 util ----------
section("T1 util：确定性序列化/数字提取/相似度");
ok("stableStringify 键排序", stableStringify({ b: 1, a: [2, { d: 3, c: 4 }] }) === '{"a":[2,{"c":4,"d":3}],"b":1}');
ok("extractNumbers 千分位/小数", [...extractNumbers("金额28,000元/月，15500元，0.5月，3天")].sort().join(",") === "0.5,15500,28000");
ok("extractNumbers 忽略单位数", extractNumbers("第3条 5人").size === 0);
ok("similarity 一字差", Math.abs(similarity("东联软件股份公司", "东联软股份公司") - 0.875) < 1e-9);
ok("foldWidth 全角转半角", foldWidth("ＡＢＣ（）") === "ABC()");
{
  const { parseJsonTail } = await import("../src/graphrag/model.mjs");
  ok("parseJsonTail 单行", parseJsonTail('前言\n{"a":1}')?.a === 1);
  ok("parseJsonTail 多行美化", parseJsonTail('{\n"a": 1,\n"b": [\n{\n"c": 2\n}\n]\n}')?.b?.[0]?.c === 2);
  ok("parseJsonTail 代码围栏", parseJsonTail('```json\n{"a": 1}\n```')?.a === 1);
  ok("parseJsonTail 字符串内括号不误判", parseJsonTail('{"s": "含{括号}的字符串", "n": 3}')?.n === 3);
  ok("parseJsonTail 多对象取末个", parseJsonTail('{"a":1}\n说明\n{"b":2}')?.b === 2);
  ok("parseJsonTail 无JSON返回null", parseJsonTail("没有JSON的纯文本") === null);
}

// ---------- T2 corpus ----------
section("T2 corpus：扫描/include/manifest 四分支");
const CORP = join(WORK, "corpus1");
makeFixtureCorpus(CORP);
const docs = scanCorpus(join(CORP, "extracted"));
ok("扫描 5 件", docs.length === 5, String(docs.length));
ok("doc_id 稳定自路径", docs.every((d) => d.doc_id === `doc-${sha256(d.rel_path).slice(0, 20)}`));
const docs2 = scanCorpus(join(CORP, "extracted"), ["结算单/*"]);
ok("include glob 过滤", docs2.length === 2 && docs2.every((d) => d.domain === "结算单"));
ok("globMatch 跨目录", globMatch("*.md", "台账.xlsx.md") && globMatch("结算单/*", "结算单/结算单A.pdf.md") && !globMatch("结算单/*", "劳动合同/合同甲.pdf.md"));
const d0 = docs.map((d) => ({ doc_id: d.doc_id, content_hash: d.content_hash }));
const d1 = d0.map((d, i) => (i === 1 ? { ...d, content_hash: "changed" } : d)).slice(1).concat([{ doc_id: "doc-new", content_hash: "n" }]);
const diff = diffManifest(d0, d1);
ok("四分支对账", diff.changed.length === 1 && diff.deleted.length === 1 && diff.added.length === 1 && diff.unchanged.length === 3, JSON.stringify(diff));
ok("结构 sidecar 读取", loadStructure(docs.find((d) => d.rel_path.includes("结算单A")))?.length === 2);
ok("spans sidecar 读取", loadSpans(docs.find((d) => d.rel_path.includes("结算单B")))?.length > 3);
ok("缺 sidecar 如实 null", loadStructure(docs.find((d) => d.rel_path.includes("合同甲"))) === null);

// ---------- T3 text-units ----------
section("T3 text-units：结构感知切块/内容寻址/质量闸");
const longText = "第一节内容。".repeat(900) + "第二节内容。".repeat(900);
const structure = [{ id: "h1", text: "一", level: 1, char_start: 0, char_end: 5400 }, { id: "h2", text: "二", level: 1, char_start: 5400, char_end: longText.length }];
const chunksA = chunkDocument(longText, structure, DEFAULT_CHUNK);
const chunksB = chunkDocument(longText, structure, DEFAULT_CHUNK);
ok("切块确定性", JSON.stringify(chunksA) === JSON.stringify(chunksB));
ok("节边界对齐（无跨节块）", chunksA.every((c) => !(c.start < 5400 && c.end > 5400)));
ok("全覆盖", chunksA[0].start === 0 && chunksA.at(-1).end === longText.length);
const spansCov = sectionSpans(100, [{ id: "a", level: 1, char_start: 20, char_end: 80 }]);
ok("preamble＋尾段覆盖", spansCov[0].start === 0 && spansCov.at(-1).end === 100 && spansCov.length === 2);
const docA = docs.find((d) => d.rel_path.includes("结算单A"));
const tuA = makeTextUnits(docA, readFileSync(docA.l1_abs, "utf-8"), { structure: loadStructure(docA) });
ok("unit id 内容寻址", tuA.occurrences.every((o) => o.id === `tu-${sha256(readFileSync(docA.l1_abs, "utf-8").slice(o.start, o.end)).slice(0, 20)}`));
const sameText = makeTextUnits({ doc_id: "doc-x" }, "完全相同的文本内容。".repeat(30));
const sameText2 = makeTextUnits({ doc_id: "doc-y" }, "完全相同的文本内容。".repeat(30));
ok("同文跨件同 id（去重）", sameText.occurrences[0].id === sameText2.occurrences[0].id);
const junkSpans = Array.from({ length: 10 }, (_, i) => ({ text: `垃圾单元格内容${i}号`, score: 0.59 }));
const junkWin = junkSpans.map((s) => s.text).join("\n");
ok("spans 质量闸 junk", windowQuality(junkWin, junkSpans).grade === "junk");
const okSpans = Array.from({ length: 10 }, (_, i) => ({ text: `正常单元格内容${i}号`, score: 0.98 }));
ok("spans 质量闸 ok", windowQuality(okSpans.map((s) => s.text).join("\n"), okSpans).grade === "ok");
ok("启发式兜底 junk", windowQuality("※◆◇★☆▲△○●□■", null).grade === "junk");
ok("启发式兜底 ok", windowQuality("正常的中文文本内容，包含数字123与字母abc。", null).grade === "ok");
ok("表格密度信号", tableDensity("<td>".repeat(25)).dense && tableDensity("| a | b |\n".repeat(20)).dense && !tableDensity("普通散文").dense);

// ---------- T4 extract ----------
section("T4 extract：解析/gleaning/截断/缓存");
const sampleOut = fakeExtractOutput("东联软件股份公司 张三 28,000元/月");
const parsed = parseRecords(sampleOut, "tu-test");
ok("解析实体/关系", parsed.entities.length >= 3 && parsed.relationships.length >= 2 && parsed.bad.length === 0);
const stuck = parseRecords('("entity"<|>测试公司<|>组织机构<|>描述)<|COMPLETE|>', "u");
ok("COMPLETE 粘连剥离", stuck.entities.length === 1 && stuck.entities[0].title === "测试公司");
ok("坏记录留痕", parseRecords("垃圾记录没有分隔符", "u").bad.length === 1);
ok("gleaning 表格定点1", gleaningFor({ table: { dense: true } }) === 1 && gleaningFor({ table: { dense: false } }) === 0);
ok("gleaning 禁2", gleaningFor({ table: { dense: true } }, 5) === 1);
{
  const { client, state } = mkClient();
  const r = await extractUnit("tu-g1", "东联软件股份公司 张三", client, { gleaning: 1 });
  ok("g1＝extract＋continue（无 LOOP）", state.byStage.extract === 1 && state.byStage.continue === 1 && !state.byStage.loop1);
  ok("g1 补充实体并入", r.entities.some((e) => e.title === "补充单据"));
}
{
  const { client, state } = mkClient({ truncateFirst: true });
  const r = await extractUnit("tu-trunc", "东联软件股份公司 张三", client, { gleaning: 0, maxTokens: 8192 });
  ok("截断升档重跑", state.calls.length === 2 && r.truncated === false && r.entities.length >= 2);
}
{
  const cacheDir = join(WORK, "cache_t4");
  const { client, state } = mkClient({}, join(cacheDir, "responses"));
  const units = [{ id: "tu-c1", text: "东联软件股份公司 张三", occ: { quality: { grade: "ok" }, table: { dense: false } } }];
  await extractAll(units, client, cacheDir, { concurrency: 1 });
  const callsAfterFirst = state.calls.length;
  const r2 = await extractAll(units, client, cacheDir, { concurrency: 1 });
  ok("单元缓存命中零调用", state.calls.length === callsAfterFirst && r2.freshIds.size === 0);
  ok("缓存可回读", readUnitCache(cacheDir, "tu-c1", extractConfigFp({ model: client.model, gleaning: 0, maxTokens: 8192 }))?.entities.length >= 2);
  const fpOther = extractConfigFp({ model: "other-model", gleaning: 0, maxTokens: 8192 });
  ok("配置指纹变→缓存失效", readUnitCache(cacheDir, "tu-c1", fpOther) === null);
  const junkUnits = [{ id: "tu-junk", text: "垃圾", occ: { quality: { grade: "junk", basis: "spans", mean_score: 0.6, low_frac: 0.9 }, table: {} } }];
  const rj = await extractAll(junkUnits, client, cacheDir, { concurrency: 1 });
  ok("junk 窗跳过留痕", rj.skipped.length === 1 && rj.results.size === 0);
}

// ---------- T5 normalize ----------
section("T5 normalize：规则/三档裁决/守卫");
ok("规则归一化全角括号", ruleNormalize("某数据（示例）公司 ") === "某数据(示例)公司");
ok("角色词改型", cleanType("甲方", "组织机构").type === "岗位/角色" && cleanType("招标人", "组织机构").flags.includes("generic_role"));
ok("裸短编号丢弃", cleanType("01", "单据/文件").drop === true);
ok("身份证归单据标记", cleanType("11010119900101004X", "人员").type === "单据/文件" && cleanType("11010119900101004X", "人员").flags.includes("identifier"));
ok("分公司守卫", branchGuard("东联软件股份公司", "东联软件股份公司滨海分公司") && !branchGuard("东联软件股份公司", "东联软股份公司"));
{
  const mentions = [
    { title: "东联软件股份公司", type: "组织机构", description: "d1", source_id: "u1" },
    { title: "东联软件股份公司", type: "组织机构", description: "d2", source_id: "u2" },
    { title: "东联软股份公司", type: "组织机构", description: "d3", source_id: "u3" },
    { title: "东联软件股份公司滨海分公司", type: "组织机构", description: "d4", source_id: "u4" },
    { title: "张三", type: "人员", description: "p1", source_id: "u1" },
    { title: "张王", type: "人员", description: "p2", source_id: "u3" },  // 与张三同长两字、首字同、尾字异（一字差）
    { title: "甲方", type: "组织机构", description: "r", source_id: "u1" },
    { title: "01", type: "单据/文件", description: "n", source_id: "u1" },
  ];
  const { client } = mkClient(); // 裁决全 N（保守）
  const norm = await normalizeEntities(mentions, { client });
  const org = norm.clusters.filter((c) => c.type === "组织机构");
  ok("OCR 变体自动并（≥0.86）", org.some((c) => c.title === "东联软件股份公司" && c.variants.some((v) => v.title === "东联软股份公司")));
  ok("分公司不并", org.some((c) => c.title === "东联软件股份公司滨海分公司"));
  ok("人员一字差不自动并（全N裁决）", norm.clusters.filter((c) => c.type === "人员").length === 2);
  ok("人员候选进模型档", norm.adjudications.some((a) => a.tier === "model" && a.reason === "人员一字差"));
  ok("角色词聚簇改型", norm.clusters.some((c) => c.title === "甲方" && c.type === "岗位/角色"));
  ok("裸编号丢弃留痕", norm.dropped.some((d) => d.title === "01"));
  const { client: clientY } = mkClient({ adjudicateSame: [0] });
  const normY = await normalizeEntities(mentions, { client: clientY });
  ok("模型档判Y→并", normY.clusters.filter((c) => c.type === "人员").length === 1);
  const normNoClient = await normalizeEntities(mentions, {});
  ok("无模型档→人工档留痕", normNoClient.adjudications.some((a) => a.tier === "manual" && a.reason.includes("无模型档")));
  ok("归一化确定性", stableStringify((await normalizeEntities(mentions, { client })).clusters.map((c) => [c.key, c.title, c.variants])) === stableStringify(norm.clusters.map((c) => [c.key, c.title, c.variants])));
}

// ---------- T6 graph ----------
section("T6 graph：合并/悬空/确定性");
{
  const mentions = [
    { title: "东联软件股份公司", type: "组织机构", description: "供应商", source_id: "u1" },
    { title: "东联软件股份公司", type: "组织机构", description: "乙方", source_id: "u2" },
    { title: "张三", type: "人员", description: "服务人员", source_id: "u1" },
    { title: "28,000元/月", type: "金额", description: "月单价", source_id: "u1" },
  ];
  const unitResults = [
    { unit_id: "u1", entities: mentions.filter((m) => m.source_id === "u1"), relationships: [
      { source: "张三", target: "东联软件股份公司", description: "服务关系", weight: 8, source_id: "u1" },
      { source: "张三", target: "28,000元/月", description: "结算单价", weight: 7, source_id: "u1" },
      { source: "张三", target: "不存在实体", description: "悬空", weight: 5, source_id: "u1" },
      { source: "张三", target: "张三", description: "自环", weight: 5, source_id: "u1" },
    ] },
    { unit_id: "u2", entities: mentions.filter((m) => m.source_id === "u2"), relationships: [
      { source: "东联软件股份公司", target: "张三", description: "反向同对", weight: 6, source_id: "u2" },
    ] },
  ];
  const norm = await normalizeEntities(mentions, {});
  const g = buildGraph(unitResults, norm);
  ok("实体描述合并去重", g.entities.find((e) => e.title === "东联软件股份公司").descriptions.length === 2);
  ok("无向关系去重＋权重和", g.relationships.length === 2 && g.relationships.find((r) => r.description.includes("服务关系")).weight === 14);
  ok("悬空丢弃留痕", g.dangling.length === 1 && g.dangling[0].target === "不存在实体");
  ok("自环不入图", !g.relationships.some((r) => r.source === r.target));
  ok("度计算", g.entities.find((e) => e.title === "张三").degree === 2);
  const g2 = buildGraph(unitResults, await normalizeEntities(mentions, {}));
  ok("图＝缓存纯函数（字节级）", stableStringify(g.entities) === stableStringify(g2.entities) && stableStringify(g.relationships) === stableStringify(g2.relationships));
}

// ---------- T7 community ----------
section("T7 community：确定性分层/内容哈希 id/复用判定");
{
  const nodes = Array.from({ length: 24 }, (_, i) => `e${String(i).padStart(2, "0")}`);
  const edges = [];
  for (let g = 0; g < 3; g++) for (let i = 0; i < 8; i++) for (let j = i + 1; j < 8; j++) edges.push({ source: nodes[g * 8 + i], target: nodes[g * 8 + j], weight: 5 });
  edges.push({ source: "e00", target: "e08", weight: 0.5 });
  const l1 = louvain(nodes, edges, 42);
  const l2 = louvain(nodes, edges, 42);
  ok("Louvain 确定性", stableStringify([...l1]) === stableStringify([...l2]));
  const groups = new Map();
  for (const [n, c] of l1) { if (!groups.has(c)) groups.set(c, []); groups.get(c).push(n); }
  ok("三团簇结构", groups.size === 3 && [...groups.values()].every((m) => m.length === 8));
  const entities = nodes.map((id) => ({ id, title: id, type: "组织机构", description: "", text_unit_ids: [`tu-${id}`], degree: 7 }));
  const rels = edges.map((e, i) => ({ id: `r${i}`, source: e.source, target: e.target, weight: e.weight, description: "", text_unit_ids: [] }));
  const h = hierarchicalCommunities(entities, rels, { maxSize: 6, maxDepth: 2 });
  ok("分层细分（size≤6 叶）", h.communities.filter((c) => c.children.length === 0).every((c) => c.size <= 6));
  ok("parent/children 一致", h.communities.every((c) => c.children.every((ch) => h.communities.find((x) => x.id === ch)?.parent === c.id)));
  ok("社区 id 内容哈希", h.communities.every((c) => c.id === `com-${sha256(`${c.level}\u0000${[...c.entity_ids].sort().join(",")}`).slice(0, 20)}`));
  const h2 = hierarchicalCommunities(entities, rels, { maxSize: 6, maxDepth: 2 });
  ok("分层确定性", stableStringify(h.communities) === stableStringify(h2.communities));
  ok("实体社区路径粗到细", [...h.entityCommunities.values()].every((path) => path.length >= 1 && h.communities.find((c) => c.id === path[0]).level === 0));
  const oldCom = { entity_ids: ["a", "b", "c", "d", "e"], children: [] };
  ok("复用：Jaccard≥0.8 无 dirty", communityReuse(oldCom, ["a", "b", "c", "d", "e"], new Set(), new Set()) === true);
  ok("复用：dirty 成员拒", communityReuse(oldCom, ["a", "b", "c", "d", "e"], new Set(["a"]), new Set()) === false);
  ok("复用：Jaccard<0.8 拒", communityReuse(oldCom, ["a", "b", "x", "y", "z"], new Set(), new Set()) === false);
}

// ---------- T8 summarize ----------
section("T8 summarize：描述合并/社区报告/复用/引用闸");
{
  const { client, state } = mkClient();
  const entities = [
    { id: "e1", title: "甲公司", type: "组织机构", descriptions: ["描述一".repeat(60), "描述二".repeat(60)], description: "描述一".repeat(60) + "；" + "描述二".repeat(60), text_unit_ids: ["tu-a"], degree: 1 },
    { id: "e2", title: "乙", type: "人员", descriptions: ["短"], description: "短", text_unit_ids: ["tu-b"], degree: 0 },
  ];
  const r = await summarizeDescriptions(entities, [], client, { threshold: 100 });
  ok("多描述超阈值才摘要", r.summarized === 1 && entities[0].description_summarized === true && !entities[1].description_summarized);
  ok("原始描述全保真", entities[0].descriptions.length === 2);
  const communities = [
    { id: "com-big", level: 0, parent: null, children: [], size: 2, entity_ids: ["e1", "e2"], relationship_ids: [], text_unit_ids: ["tu-a", "tu-b"] },
    { id: "com-one", level: 0, parent: null, children: [], size: 1, entity_ids: ["e2"], relationship_ids: [], text_unit_ids: ["tu-b"] },
  ];
  const { reports, stats } = await communityReports(communities, entities, [], client, { llmMinSize: 2 });
  ok("size=1 机械报告零调用", reports.get("com-one").mechanical === true && stats.mechanical === 1);
  ok("社区报告生成", reports.get("com-big").title === "测试社区主题" && stats.generated === 1);
  ok("越界 unit 引用过滤", reports.get("com-big").findings.every((f) => f.unit_ids.every((u) => ["tu-a", "tu-b"].includes(u))) && stats.invalidRefs >= 1);
  ok("报告全文含回源告诫", reports.get("com-big").full_content.includes("数值定值一律回来源文本单元"));
  // 复用：prev 同成员无 dirty
  const prev = { communities, reports: new Map([...reports].map(([id, r]) => [id, { ...r }])) };
  const { state: state2 } = mkClient();
  const client2 = createModelClient({ connection: fakeConnection, fetchImpl: makeFakeFetch().fetchImpl });
  const reuse = await communityReports(communities, entities, [], client2, { prev, dirtyEntities: new Set(), llmMinSize: 2 });
  ok("增量复用零生成", reuse.stats.reused === 2 && reuse.stats.generated === 0);
  const dirty = await communityReports(communities, entities, [], client2, { prev, dirtyEntities: new Set(["e1"]), llmMinSize: 2 });
  ok("dirty 成员拒复用", dirty.stats.generated === 1 && dirty.stats.reused === 1);
}
// ---------- T8b 社区报告 size 阈值（成本优化） ----------
section("T8b size 阈值：小社区机械/大社区 LLM/确定性/阈值变更拒复用");
{
  const ents = ["e1", "e2", "e3", "e4"].map((id, i) => ({ id, title: `成员${id}`, type: "组织机构", descriptions: ["d"], description: `描述${id}`, text_unit_ids: [`tu-${id}`], degree: i }));
  const rels = [{ id: "r1", source: "e1", target: "e2", weight: 3, description: "关系一", text_unit_ids: ["tu-e1"] }];
  const coms = [
    { id: "com-s2", level: 0, parent: null, children: [], size: 2, entity_ids: ["e1", "e2"], relationship_ids: ["r1"], text_unit_ids: ["tu-e1", "tu-e2"] },
    { id: "com-s3", level: 0, parent: null, children: [], size: 3, entity_ids: ["e1", "e2", "e3"], relationship_ids: ["r1"], text_unit_ids: ["tu-e1", "tu-e2", "tu-e3"] },
    { id: "com-b4", level: 0, parent: null, children: [], size: 4, entity_ids: ["e1", "e2", "e3", "e4"], relationship_ids: ["r1"], text_unit_ids: ["tu-e1", "tu-e2", "tu-e3", "tu-e4"] },
  ];
  const { client, state } = mkClient();
  const a = await communityReports(coms, ents, rels, client);
  ok("默认阈值4：size2-3 机械零调用", a.reports.get("com-s2").mechanical === true && a.reports.get("com-s3").mechanical === true && a.stats.mechanicalSmall === 2 && a.stats.mechanical === 2);
  ok("size≥4 仍 LLM", a.stats.generated === 1 && !a.reports.get("com-b4").mechanical && state.byStage.community_report === 1);
  ok("机械报告列实体＋关系＋回源告诫", a.reports.get("com-s2").full_content.includes("成员e1") && a.reports.get("com-s2").full_content.includes("关系一") && a.reports.get("com-s2").full_content.includes("tu-e1") && a.reports.get("com-s2").full_content.includes("数值定值一律回来源文本单元"));
  const b = await communityReports(coms, ents, rels, client);
  ok("机械报告确定性（字节级）", stableStringify([...a.reports]) === stableStringify([...b.reports]));
  // 阈值变更：上一版 size2-3 是 LLM 报告 → 不得复用，机械重生成零调用（保增量＝重建）
  const prevLLM = { communities: coms, reports: new Map(coms.map((c) => [c.id, { community_id: c.id, level: 0, title: "旧LLM标题", summary: "旧摘要", findings: [], rank: 9, size: c.size, mechanical: false, full_content: "# 旧" }])) };
  const { client: c2, state: s2 } = mkClient();
  const c = await communityReports(coms.slice(0, 2), ents, rels, c2, { prev: prevLLM });
  ok("阈值变→旧LLM小社区报告拒复用", c.stats.reused === 0 && c.stats.mechanicalSmall === 2 && (s2.byStage.community_report ?? 0) === 0);
  // 父社区含机械子：子内容对上一版不变→父可复用；子内容变（旧版是LLM）→父拒复用重生成
  const comsP = [
    { id: "com-s2", level: 1, parent: "com-p", children: [], size: 2, entity_ids: ["e1", "e2"], relationship_ids: ["r1"], text_unit_ids: ["tu-e1", "tu-e2"] },
    { id: "com-p", level: 0, parent: null, children: ["com-s2"], size: 4, entity_ids: ["e1", "e2", "e3", "e4"], relationship_ids: ["r1"], text_unit_ids: ["tu-e1", "tu-e2", "tu-e3", "tu-e4"] },
  ];
  const { client: c3 } = mkClient();
  const p1 = await communityReports(comsP, ents, rels, c3);
  const prevSame = { communities: comsP, reports: new Map([...p1.reports].map(([id, r]) => [id, { ...r }])) };
  const p2 = await communityReports(comsP, ents, rels, c3, { prev: prevSame });
  ok("子机械内容不变→父复用零生成", p2.stats.reused === 1 && p2.stats.generated === 0 && p2.reports.get("com-p").reused === true);
  const prevOldChild = { communities: comsP, reports: new Map([...p1.reports].map(([id, r]) => [id, id === "com-s2" ? { ...r, title: "旧LLM子标题", summary: "旧子摘要", mechanical: false } : { ...r }])) };
  const p3 = await communityReports(comsP, ents, rels, c3, { prev: prevOldChild });
  ok("子内容变→父拒复用重生成", p3.stats.generated === 1 && !p3.reports.get("com-p").reused);
}
// ---------- T8c 描述漂移 dirty（抽取缓存全命中时描述仍可能变） ----------
section("T8c 描述漂移：实体/关系描述变或新增→dirty，防陈旧复用");
{
  const prevT = { entities: [{ id: "e1", description: "旧" }, { id: "e2", description: "同" }], relationships: [{ id: "r1", source: "e2", target: "e3", description: "关系旧" }] };
  const ents = [{ id: "e1", description: "新" }, { id: "e2", description: "同" }, { id: "e4", description: "新增实体" }];
  const rels = [{ id: "r1", source: "e2", target: "e3", description: "关系新" }, { id: "r2", source: "e1", target: "e2", description: "新增关系" }];
  const d = descriptionDrift(prevT, ents, rels);
  ok("描述变/新增实体/关系变两端→dirty", d.has("e1") && d.has("e4") && d.has("e2") && d.has("e3") && d.size === 4);
  ok("无漂移→空集；无 prev→空集", descriptionDrift({ entities: ents, relationships: rels }, ents, rels).size === 0 && descriptionDrift(null, ents, rels).size === 0);
}

// ---------- T9 brief ----------
section("T9 brief：map-reduce/引用白名单");
{
  const { client } = mkClient();
  const docsB = scanCorpus(join(CORP, "extracted"));
  const occByDoc = new Map();
  const texts = new Map();
  for (const d of docsB) {
    const t = readFileSync(d.l1_abs, "utf-8");
    const { occurrences, uniqueTexts } = makeTextUnits(d, t, {});
    occByDoc.set(d.doc_id, occurrences);
    for (const [id, x] of uniqueTexts) texts.set(id, x);
  }
  const brief = await buildBrief(docsB, occByDoc, (id) => texts.get(id), client, { concurrency: 2 });
  ok("逐件 map 摘要", brief.docs.length === 5 && brief.docs.every((d) => d.what));
  ok("域级 reduce（目录结构通用）", Object.keys(brief.domains).length === 3);
ok("全局 reduce", brief.global.overview === "合成概览");
ok("全局主题保留下层内嵌引用", brief.global.themes.find((t) => t.theme === "主题一").doc_paths.length > 0);
  ok("引用白名单（越界过滤）", brief.global.themes.every((t) => t.doc_paths.every((p) => docsB.some((d) => d.rel_path === p))));
  ok("越界主题引用清空", brief.global.themes.find((t) => t.theme === "越界主题").unit_ids.length === 0);
  ok("简报 md 导航告诫", brief.markdown.includes("细节与数值定值一律回引用文本单元"));
  ok("简报 md 逐件清单", docsB.every((d) => brief.markdown.includes(d.rel_path)));
}

// ---------- T10 store（真实 duckdb） ----------
section("T10 store：版本幂等/冲突/CURRENT/parquet/ingest/WITH RECURSIVE");
{
  const outRoot = join(WORK, "store1");
  const tables = { demo: [{ id: "a", long: "字".repeat(800), n: 1 }, { id: "b", long: "短", n: 2 }] };
  const fp = inputFingerprint([{ doc_id: "d1", rel_path: "x.md", content_hash: "h1" }], { model: "m" });
  const vid = versionIdOf(fp, tables);
  const p1 = prepareVersion(outRoot, vid, { tables, sidecar: { "note.md": "全文" }, manifest: { input_fp: fp } });
  ok("版本落盘", existsSync(join(p1.dir, "tables", "demo.jsonl")) && !p1.reused);
  const p2 = prepareVersion(outRoot, vid, { tables, sidecar: { "note.md": "全文" }, manifest: { input_fp: fp } });
  ok("同内容幂等复用", p2.reused === true);
  let conflict = false;
  try { prepareVersion(outRoot, vid, { tables: { demo: [{ id: "a", long: "不同", n: 1 }] }, sidecar: { "note.md": "全文" }, manifest: { input_fp: fp } }); } catch (e) { conflict = e.code === "GRAPH_VERSION_CONFLICT"; }
  ok("异内容拒写", conflict);
  switchCurrent(outRoot, vid, { stats: { x: 1 } });
  ok("CURRENT 读回", readCurrent(outRoot)?.version === vid);
  ok("sidecar 读回", readSidecar(p1.dir, "note.md") === "全文");
  if (!NO_PY) {
    const { writeParquet, ingestVersion } = await import("../src/graphrag/store.mjs");
    const pq = writeParquet(p1.dir);
    ok("parquet 行数校验", pq.ok === true && pq.tables[0].rows === 2);
    const dbPath = join(outRoot, "analysis", "审计引擎", "ae.duckdb");
    mkdirSync(join(dbPath, ".."), { recursive: true });
    const ing = ingestVersion(p1.dir, dbPath);
    ok("runner ingest（ae.py parquet 分支）", ing.length === 1 && ing[0].ok === true && ing[0].rows === 2);
    const storePy = join(REPO, "scripts", "graphrag-store.py");
    const cell = spawnSync(PY.cmd, [...PY.args, storePy, "sql", dbPath, 'SELECT length(long) AS l FROM gr_demo WHERE id=\'a\''], { encoding: "utf-8" });
    ok("单元格≤500截断", JSON.parse(cell.stdout.trim()).rows[0][0] <= 500);
    const full = loadTables(p1.dir).demo.find((r) => r.id === "a").long;
    ok("JSONL 全保真（截断不丢事实）", full.length === 800);
    // WITH RECURSIVE 子查询包裹（P0-B 口径）：图 2 跳可达
    spawnSync(PY.cmd, [...PY.args, join(REPO, "scripts", "ae.py"), "ingest", join(p1.dir, "tables", "demo.jsonl"), "--table", "gr_edges_demo", "--db", dbPath], { encoding: "utf-8" });
    const edgesJsonl = join(WORK, "edges.jsonl");
    writeFileSync(edgesJsonl, [{ src: "a", dst: "b" }, { src: "b", dst: "c" }, { src: "c", dst: "a" }].map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
    spawnSync(PY.cmd, [...PY.args, join(REPO, "scripts", "ae.py"), "ingest", edgesJsonl, "--table", "edges", "--db", dbPath], { encoding: "utf-8" });
    const rec = spawnSync(PY.cmd, [...PY.args, storePy, "sql", dbPath, "select * from (WITH RECURSIVE reach(node) AS (SELECT 'a' UNION SELECT e.dst FROM edges e JOIN reach r ON e.src=r.node) SELECT node FROM reach) _q"], { encoding: "utf-8" });
    const recOut = JSON.parse(rec.stdout.trim());
    ok("WITH RECURSIVE 子查询包裹（环图终止）", recOut.ok === true && recOut.rowCount === 3);
  }
}

// ---------- T11 query ----------
section("T11 query：background/锚定/三道拒答闸/数字回源");
{
  const outRoot = join(WORK, "query1");
  const { fetchImpl } = makeFakeFetch();
  const r = await buildIndex({ extractedDir: join(CORP, "extracted"), outRoot, connection: fakeConnection, fetchImpl, ingest: false, concurrency: 2 });
  const idx = loadIndex(outRoot);
  ok("端到端建图（假模型）", r.stats.entities > 5 && r.stats.relationships > 3 && idx !== null);
  const bg = background(idx);
  ok("background 零调用回简报", bg.ok === true && bg.calls === 0 && bg.brief.includes("背景简报"));
  const anchors = anchorEntities("张三的结算金额是多少", idx.entities);
  ok("词法锚定命中人员", anchors.some((a) => a.e.title === "张三"));
  const { client: qc, state: qs } = mkClient();
  const noAnchor = await localSearch(idx, "量子计算机的纠缠态原理是什么xyz", qc, join(CORP, "extracted"));
  ok("闸①无锚点零调用拒答", noAnchor.status === "refused_no_anchor" && noAnchor.calls === 0 && qs.calls.length === 0);
  const answered = await localSearch(idx, "张三的结算金额是多少", qc, join(CORP, "extracted"));
  ok("local 1 调用 answered", answered.status === "answered" && answered.calls === 1);
  ok("证据带 unit 引用＋回源坐标", answered.evidence.length >= 1 && answered.units.every((u) => u.rel_path && Number.isFinite(u.start)));
  ok("数字回源通过（14000 在原文）", answered.unverifiedNumbers.length === 0);
  const { client: qc2 } = mkClient({ answerHandler: () => JSON.stringify({ insufficient: false, answer: "张三结算金额为 99999元。", evidence: [] }) });
  const fab = await localSearch(idx, "张三的结算金额是多少", qc2, join(CORP, "extracted"));
  ok("闸③编造数字标 unverified", fab.status === "unverified_number" && fab.unverifiedNumbers.includes("99999"));
  const { client: qc3 } = mkClient({ answerHandler: () => JSON.stringify({ insufficient: true, answer: "", evidence: [], missing: "缺少结算单原件" }) });
  const insuf = await localSearch(idx, "张三的结算金额是多少", qc3, join(CORP, "extracted"));
  ok("闸②模型自报资料不足", insuf.status === "insufficient" && insuf.reason.includes("缺少结算单原件"));
  const u0 = idx.textUnits[0];
  const slice = unitSlice(u0, join(CORP, "extracted"));
  ok("unit 回源切片＝原文", slice === readFileSync(join(CORP, "extracted", "l1_text", u0.rel_path), "utf-8").slice(u0.start, u0.end));
}

// ---------- T12 build 增量＝重建 ----------
section("T12 build：增量＝重建确定性/蓝绿/四分支");
{
  const outRoot = join(WORK, "incr1");
  const corp = join(WORK, "corpus_incr");
  makeFixtureCorpus(corp);
  const { fetchImpl, state } = makeFakeFetch();
  const opts = { extractedDir: join(corp, "extracted"), outRoot, connection: fakeConnection, fetchImpl, ingest: false, concurrency: 2 };
  const b1 = await buildIndex(opts);
  const calls1 = state.calls.length;
  const b2 = await buildIndex(opts);
  ok("重建零调用（全缓存命中）", state.calls.length === calls1);
  ok("重建同版本（字节级确定性）", b2.version === b1.version && b2.reused === true);
  // 改一件：结算单B 加一行 → 该件单元 dirty，其余缓存命中
  const target = join(corp, "extracted", "l1_text", "结算单", "结算单B.pdf.md");
  writeFileSync(target, readFileSync(target, "utf-8") + "\n| 4 | 王五 | 21 | 12,000元 |\n", "utf-8");
  const b3 = await buildIndex(opts);
  ok("改件→新版本（蓝绿）", b3.version !== b1.version && readCurrent(outRoot).version === b3.version);
  ok("旧版本目录保留（可回滚）", existsSync(b1.dir) && existsSync(join(b1.dir, "manifest.json")));
  ok("diff 四分支", b3.diff.changed.length === 1 && b3.diff.unchanged.length === 4 && b3.diff.added.length === 0);
  const freshCalls = state.calls.length - calls1;
  ok("增量只重抽改件（调用数远小于全量）", freshCalls > 0 && freshCalls < calls1, `fresh=${freshCalls} full=${calls1}`);
  // 增量＝重建：共享缓存的全新 out 根全量重建 → 图表字节级相等
  const outFresh = join(WORK, "incr_fresh");
  const L = storeLayout(outRoot);
  const copyDir = (src, dst) => { mkdirSync(dst, { recursive: true }); for (const e of readdirSync(src, { withFileTypes: true })) { if (e.isDirectory()) copyDir(join(src, e.name), join(dst, e.name)); else writeFileSync(join(dst, e.name), readFileSync(join(src, e.name))); } };
  copyDir(L.cache, storeLayout(outFresh).cache);
  const bFresh = await buildIndex({ ...opts, outRoot: outFresh });
  const tInc = loadTables(b3.dir), tFresh = loadTables(bFresh.dir);
  const graphTables = ["documents", "text_units", "entities", "relationships", "communities"];
  ok("增量＝重建（图表字节级相等）", graphTables.every((t) => stableStringify(tInc[t]) === stableStringify(tFresh[t])));
  ok("增量＝重建（同版本 id）", bFresh.version === b3.version);
  // 删件：合同乙删除 → 其实体/关系从图中消失（缓存重算，无减法补丁）
  rmSync(join(corp, "extracted", "l1_text", "劳动合同", "合同乙.pdf.md"));
  const b4 = await buildIndex(opts);
  ok("删件→新版本", b4.version !== b3.version && b4.diff.deleted.length === 1);
  const t4 = loadTables(b4.dir);
  ok("删件文档不在表", !t4.documents.some((d) => d.rel_path.includes("合同乙")));
  ok("删件单元不在表", !t4.text_units.some((u) => u.rel_path.includes("合同乙")));
  // 预算闸
  let budgetHit = false;
  try { await buildIndex({ ...opts, outRoot: join(WORK, "budget1"), budget: { maxTokens: 100 } }); } catch (e) { budgetHit = e.code === "BUILD_BUDGET_EXCEEDED"; }
  ok("预算闸超限即停", budgetHit);
}

// ---------- T13 通用性 ----------
section("T13 通用性：换项目换资料照跑/零项目词");
{
  const corp = join(WORK, "corpus_generic");
  const l1 = join(corp, "extracted", "l1_text", "invoices");
  mkdirSync(l1, { recursive: true });
  writeFileSync(join(l1, "inv001.pdf.md"), "Service settlement invoice\nCompany: Northwind Trading Ltd\nEngineer: Alice Johnson\nAmount: 35,000元/月\nPeriod: 2025年3月\n", "utf-8");
  writeFileSync(join(l1, "inv002.pdf.md"), "Northwind Trading Ltd 与 Alice Johnson 的服务结算确认，金额 35,000元/月，期间 2025年4月。\n", "utf-8");
  const { fetchImpl } = makeFakeFetch();
  const r = await buildIndex({ extractedDir: join(corp, "extracted"), outRoot: join(WORK, "generic_out"), connection: fakeConnection, fetchImpl, ingest: false, concurrency: 2 });
  ok("英文域名/混合语料照跑", r.stats.docs === 2 && r.stats.entities > 0);
  const check = spawnSync("node", [join(REPO, "scripts", "graphrag.mjs"), "check"], { encoding: "utf-8" });
  ok("CLI --check 零项目词/零硬编码路径", check.status === 0, check.stdout);
}

// ---------- T14 ae.py A/B（活体工具改动实证） ----------
section("T14 ae.py parquet 分支 A/B：旧格式行为不变");
if (!NO_PY) {
  const abDir = join(WORK, "ae_ab");
  mkdirSync(abDir, { recursive: true });
  const oldAe = join(abDir, "ae_old.py");
  const oldAeSrc = readFileSync(join(REPO, "tests/fixtures/legacy/ae-v0.9.16.py"), "utf-8"); // pinned pre-P2 基线（收编夹具，原 v0.9.16:scripts/ae.py），A/B 永久有意义
  writeFileSync(oldAe, oldAeSrc, "utf-8");
  const csv = join(abDir, "t.csv");
  writeFileSync(csv, "姓名,金额\n张三,100\n李四,200\n", "utf-8");
  const jsonl = join(abDir, "t.jsonl");
  writeFileSync(jsonl, '{"姓名":"张三","金额":100}\n{"姓名":"李四","金额":200}\n', "utf-8");
  const runAe = (script, file, table, db) => spawnSync(PY.cmd, [...PY.args, script, "ingest", file, "--table", table, "--db", db], { encoding: "utf-8" });
  let abOk = true;
  for (const [file, name] of [[csv, "csv"], [jsonl, "jsonl"]]) {
    const dbOld = join(abDir, `old_${name}.duckdb`), dbNew = join(abDir, `new_${name}.duckdb`);
    const ro = runAe(oldAe, file, "t", dbOld);
    const rn = runAe(join(REPO, "scripts", "ae.py"), file, "t", dbNew);
    const strip = (s) => s.replace(/"input_fp":\s*"[0-9a-f]+"/, '"input_fp":"X"');
    if (ro.status !== 0 || rn.status !== 0 || strip(ro.stdout) !== strip(rn.stdout)) abOk = false;
    const q = (db) => spawnSync(PY.cmd, [...PY.args, join(REPO, "scripts", "graphrag-store.py"), "sql", db, 'SELECT * FROM t ORDER BY "金额"'], { encoding: "utf-8" }).stdout;
    if (q(dbOld) !== q(dbNew)) abOk = false;
  }
  ok("csv/jsonl 旧格式 A/B 输出与库内容全等", abOk);
}

console.log(`\n==== graphrag-test: ${pass} PASS / ${fail} FAIL ====`);
rmSync(WORK, { recursive: true, force: true });
process.exit(fail ? 1 : 0);