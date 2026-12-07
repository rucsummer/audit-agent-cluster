// 建图编排：corpus→TextUnit→抽取→归一化→图→社区→报告→简报→版本化存储→ingest→CURRENT。
// 为什么：图＝缓存的纯函数——每次从全量抽取缓存整体重算（不做减法补丁），同缓存必同表；
// 增量红利在抽取缓存（未变单元零调用）与报告复用（Jaccard＋无 dirty）；蓝绿版本＋CURRENT 原子切换。
// 边界：manifest/表/sidecar 全确定性（无时间戳/耗时入版本内容——重建字节级相等可断言）；
// 成本/耗时/diff 落版本目录外 builds/<version>.json；预算闸超限即停（fail-closed 报父）。
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./util.mjs";
import { scanCorpus, loadStructure, loadSpans, diffManifest } from "./corpus.mjs";
import { makeTextUnits, DEFAULT_CHUNK, DEFAULT_QUALITY } from "./text-units.mjs";
import { createModelClient, DEFAULT_MODEL } from "./model.mjs";
import { extractAll } from "./extract.mjs";
import { normalizeEntities } from "./normalize.mjs";
import { buildGraph } from "./graph.mjs";
import { hierarchicalCommunities } from "./community.mjs";
import { summarizeDescriptions, communityReports } from "./summarize.mjs";
import { buildBrief } from "./brief.mjs";
import * as PROMPTS from "./prompts.mjs";
import { storeLayout, inputFingerprint, versionIdOf, prepareVersion, writeParquet, ingestVersion, switchCurrent, readCurrent, loadTables, readSidecar } from "./store.mjs";

const GRADE_RANK = { ok: 2, low: 1, junk: 0 };

export function promptFingerprint() {
  return sha256(JSON.stringify(PROMPTS)).slice(0, 16);
}

/**
 * 描述漂移检测：抽取缓存全命中时描述仍可能变（desc_summary/归一化回执重解析、裁决变更——
 * 一期实跑 parseJsonTail 修复后 93 份报告即因此陈旧复用）。对上一版逐实体/逐关系比描述：
 * 变了或新增 → 实体标 dirty（关系变标两端），社区报告拒复用重生成。prev 无表 → 空集（全新建）。
 */
export function descriptionDrift(prevTables, entities, relationships) {
  const dirty = new Set();
  if (!prevTables) return dirty;
  const prevEnt = new Map((prevTables.entities ?? []).map((e) => [e.id, e.description]));
  for (const e of entities) {
    const old = prevEnt.get(e.id);
    if (old === undefined || old !== e.description) dirty.add(e.id);
  }
  const prevRel = new Map((prevTables.relationships ?? []).map((r) => [r.id, r.description]));
  for (const r of relationships) {
    const old = prevRel.get(r.id);
    if (old === undefined || old !== r.description) { dirty.add(r.source); dirty.add(r.target); }
  }
  return dirty;
}
/**
 * 建图/更新主入口（同一代码路径——增量＝重建）。
 * stages: "all"（默认）｜"brief"（P2a 只简报）｜"graph"（图＋简报，简报经缓存复用）
 * budget: {maxTokens, maxMs} 软闸——阶段间检查，超限抛 BUILD_BUDGET_EXCEEDED（已落缓存不丢）。
 */
export async function buildIndex({
  extractedDir, outRoot, include = [],
  model = DEFAULT_MODEL, concurrency = 4, gleaning = 0, maxTokens = 8192,
  chunk = DEFAULT_CHUNK, quality = DEFAULT_QUALITY, communityOpts = {},
  stages = "all", ingest = true, connection, fetchImpl,
  normalizeOpts = {}, briefOpts = {}, reportOpts = {}, budget = null, onProgress = () => {},
}) {
  const t0 = Date.now();
  const L = storeLayout(outRoot);
  mkdirSync(L.cache, { recursive: true });
  const reportCfg = { llmMinSize: 4, ...reportOpts }; // 归一化：缺省与显式默认同指纹（重建幂等）
  const config = { model, gleaning, maxTokens, chunk, quality, communityOpts, reportOpts: reportCfg, include: [...include].sort(), prompt_fp: promptFingerprint(), stages };
  const checkBudget = (stage) => {
    if (!budget) return;
    if (budget.maxTokens && client.stats.prompt + client.stats.completion > budget.maxTokens) {
      throw Object.assign(new Error(`预算闸：${stage} 后 token 超上限 ${budget.maxTokens}（已用 ${client.stats.prompt + client.stats.completion}）——停下报父，缓存已落可续跑`), { code: "BUILD_BUDGET_EXCEEDED" });
    }
    if (budget.maxMs && Date.now() - t0 > budget.maxMs) {
      throw Object.assign(new Error(`预算闸：${stage} 后耗时超上限 ${budget.maxMs}ms——停下报父，缓存已落可续跑`), { code: "BUILD_BUDGET_EXCEEDED" });
    }
  };

  // 1) 语料＋TextUnit
  const docs = scanCorpus(extractedDir, include);
  if (!docs.length) throw new Error(`语料为空（include=${include.join(",") || "全部"}）——无件可建`);
  const occurrencesByDoc = new Map();
  const uniqueTexts = new Map();
  const unitMeta = new Map(); // id → {quality(最优), table(任一密集), occurrences}
  for (const doc of docs) {
    const text = readFileSync(doc.l1_abs, "utf-8");
    const { occurrences, uniqueTexts: ut } = makeTextUnits(doc, text, { structure: loadStructure(doc), spans: loadSpans(doc), chunk, quality });
    occurrencesByDoc.set(doc.doc_id, occurrences);
    for (const [id, t] of ut) if (!uniqueTexts.has(id)) uniqueTexts.set(id, t);
    for (const occ of occurrences) {
      const m = unitMeta.get(occ.id) ?? { quality: occ.quality, table: occ.table, occurrences: [] };
      if (GRADE_RANK[occ.quality.grade] > GRADE_RANK[m.quality.grade]) m.quality = occ.quality;
      m.table = { ...m.table, dense: m.table.dense || occ.table.dense };
      m.occurrences.push(occ);
      unitMeta.set(occ.id, m);
    }
  }
  const textOf = (id) => uniqueTexts.get(id) ?? null;
  onProgress({ stage: "text_units", docs: docs.length, units: uniqueTexts.size });

  // 2) 上版对账（增量报告用；图本身永远全量重算）
  const prev = readCurrent(outRoot);
  const prevTables = prev ? loadTables(prev.dir) : null;
  const prevDocs = prev?.manifest?.docs ?? prevTables?.documents ?? null;
  const diff = prevDocs ? diffManifest(prevDocs.map((d) => ({ doc_id: d.doc_id ?? d.id, content_hash: d.content_hash })), docs) : null;

  const client = createModelClient({ connection, model, cacheDir: join(L.cache, "responses"), ledgerPath: join(L.cache, "calls.jsonl"), fetchImpl });

  // 3) 背景简报（P2a；stages=graph 时也跑——未变件经响应缓存零调用）
  let brief = null;
  if (stages !== "graph") {
    brief = await buildBrief(docs, occurrencesByDoc, textOf, client, { concurrency, ...briefOpts, onProgress: (d, n) => onProgress({ stage: "brief_map", done: d, total: n }) });
    checkBudget("brief");
    onProgress({ stage: "brief_done", docs: brief.docs.length });
  } else if (prev) {
    const md = readSidecar(prev.dir, "brief.md");
    const js = readSidecar(prev.dir, "brief.json");
    if (md && js) brief = { markdown: md, ...JSON.parse(js) };
  }

  // 4) 图管线
  let graphOut = null, norm = null, extraction = null, coms = null, reportsOut = null, descStats = null;
  if (stages !== "brief") {
    const units = [...uniqueTexts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([id, text]) => ({ id, text, occ: unitMeta.get(id) }));
    extraction = await extractAll(units, client, L.cache, { concurrency, gleaning, maxTokens, onProgress: (d, n) => onProgress({ stage: "extract", done: d, total: n }) });
    checkBudget("extract");
    if (extraction.errors.length) onProgress({ stage: "extract_errors", errors: extraction.errors.length });

    const unitResults = [...extraction.results.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([id, r]) => ({ unit_id: id, entities: r.entities, relationships: r.relationships }));
    const mentions = unitResults.flatMap((u) => u.entities ?? []);
    norm = await normalizeEntities(mentions, { client, ...normalizeOpts });
    checkBudget("normalize");
    graphOut = buildGraph(unitResults, norm);
    descStats = await summarizeDescriptions(graphOut.entities, graphOut.relationships, client, { concurrency });
    checkBudget("desc_summary");
    coms = hierarchicalCommunities(graphOut.entities, graphOut.relationships, communityOpts);
    // dirty 实体＝本次缓存 miss 单元涉及的实体＋描述漂移实体（保守：可能多生成报告，绝不复用过期报告）
    const dirtyEntities = new Set();
    for (const e of graphOut.entities) if (e.text_unit_ids.some((u) => extraction.freshIds.has(u))) dirtyEntities.add(e.id);
    for (const id of descriptionDrift(prevTables, graphOut.entities, graphOut.relationships)) dirtyEntities.add(id);
    const prevForReuse = prevTables?.communities?.length ? {
      communities: prevTables.communities,
      // 复用报告须带全文（sidecar），否则复用件丢 findings——从上一版 sidecar 读回
      reports: new Map((prevTables.community_reports ?? []).map((r) => [r.community_id, { ...r, full_content: readSidecar(prev.dir, `reports/${r.community_id}.md`) ?? r.full_content }])),
    } : null;
    reportsOut = await communityReports(coms.communities, graphOut.entities, graphOut.relationships, client, { prev: prevForReuse, dirtyEntities, concurrency, ...reportCfg });
    checkBudget("community_reports");
    onProgress({ stage: "graph_done", entities: graphOut.entities.length, relationships: graphOut.relationships.length, communities: coms.communities.length });
  }

  // 5) 表组装配（全确定性；全保真 JSONL）
  const reportById = reportsOut?.reports ?? new Map();
  const tables = {
    documents: docs.map((d) => {
      const occs = occurrencesByDoc.get(d.doc_id);
      return {
        id: d.doc_id, rel_path: d.rel_path, domain: d.domain, content_hash: d.content_hash, chars: d.chars,
        n_units: occs.length,
        junk_units: occs.filter((o) => o.quality.grade === "junk").length,
        low_units: occs.filter((o) => o.quality.grade === "low").length,
      };
    }),
    text_units: docs.flatMap((d) => occurrencesByDoc.get(d.doc_id).map((o) => ({
      id: o.id, doc_id: d.doc_id, rel_path: d.rel_path, chunk_index: o.chunk_index, start: o.start, end: o.end,
      n_chars: o.n_chars, n_tokens_est: o.n_tokens_est,
      quality_grade: o.quality.grade, quality_basis: o.quality.basis, mean_score: o.quality.mean_score, low_frac: o.quality.low_frac,
      table_dense: o.table.dense, sections: o.sections,
    }))),
    entities: (graphOut?.entities ?? []).map((e) => ({
      id: e.id, title: e.title, type: e.type, description: e.description,
      description_summarized: !!e.description_summarized, n_descriptions: e.descriptions.length,
      degree: e.degree, variants: e.variants, flags: e.flags,
      text_unit_ids: e.text_unit_ids, community_ids: coms?.entityCommunities.get(e.id) ?? [],
    })),
    relationships: (graphOut?.relationships ?? []).map((r) => ({
      id: r.id, source: r.source, target: r.target, weight: r.weight, description: r.description,
      n_descriptions: r.descriptions.length, rank: r.rank, text_unit_ids: r.text_unit_ids,
    })),
    communities: (coms?.communities ?? []).map((c) => ({
      id: c.id, level: c.level, parent: c.parent, children: c.children, size: c.size,
      title: reportById.get(c.id)?.title ?? null,
      entity_ids: c.entity_ids, relationship_ids: c.relationship_ids, text_unit_ids: c.text_unit_ids,
    })),
    community_reports: [...reportById.values()].sort((a, b) => (a.community_id < b.community_id ? -1 : 1)).map((r) => ({
      community_id: r.community_id, level: r.level, title: r.title, summary: r.summary,
      findings: r.findings ?? [], rank: r.rank ?? 0, size: r.size ?? 0,
      mechanical: !!r.mechanical, // reused 是构建历史属性不入表（保「增量＝重建」字节级确定性），计数进 builds 报告
      full_content_ref: `sidecar/reports/${r.community_id}.md`,
    })),
  };

  // 6) sidecar（全文走这里；确定性内容）
  const sidecar = {};
  if (brief) {
    sidecar["brief.md"] = brief.markdown;
    sidecar["brief.json"] = JSON.stringify({ docs: brief.docs, domains: brief.domains, global: brief.global }, null, 1);
  }
  for (const [id, r] of reportById) sidecar[`reports/${id}.md`] = r.full_content ?? `# ${r.title}\n\n${r.summary ?? ""}\n`;
  if (norm) sidecar["adjudications.jsonl"] = norm.adjudications.map((a) => JSON.stringify(a)).join("\n") + (norm.adjudications.length ? "\n" : "");
  const gaps = {
    junk_units: (extraction?.skipped ?? []).map((s) => ({ unit_id: s.id, reason: s.reason, occurrences: unitMeta.get(s.id)?.occurrences.map((o) => ({ doc_id: o.doc_id, rel_path: docs.find((d) => d.doc_id === o.doc_id)?.rel_path, start: o.start, end: o.end })) })),
    extract_errors: extraction?.errors ?? [],
    dangling_relationships: graphOut?.dangling ?? [],
    dropped_entities: norm?.dropped ?? [],
    brief_parse_failed: (brief?.docs ?? []).filter((d) => d.parse_failed_parts).map((d) => ({ rel_path: d.rel_path, parts: d.parse_failed_parts })),
  };
  sidecar["gaps.json"] = JSON.stringify(gaps, null, 1);

  // 7) 版本化落盘（内容寻址蓝绿）＋parquet＋ingest＋CURRENT
  const inputFp = inputFingerprint(docs, config);
  const manifest = {
    input_fp: inputFp, extracted_dir: extractedDir, config,
    docs: docs.map((d) => ({ doc_id: d.doc_id, rel_path: d.rel_path, domain: d.domain, content_hash: d.content_hash, chars: d.chars })),
    stats: {
      docs: docs.length, units: uniqueTexts.size,
      entities: tables.entities.length, relationships: tables.relationships.length,
      communities: tables.communities.length, reports: tables.community_reports.length,
      junk_units: gaps.junk_units.length, dangling: gaps.dangling_relationships.length,
      adjudications: norm?.adjudications.length ?? 0,
    },
  };
  const versionId = versionIdOf(inputFp, tables, sidecar, manifest);
  const prepared = prepareVersion(outRoot, versionId, { tables, sidecar, manifest });
  let parquetInfo = null, ingested = null;
  if (Object.values(tables).some((rows) => rows.length)) {
    parquetInfo = writeParquet(prepared.dir);
    if (ingest) {
      const dbPath = join(outRoot, "analysis", "审计引擎", "ae.duckdb");
      mkdirSync(join(dbPath, ".."), { recursive: true });
      ingested = ingestVersion(prepared.dir, dbPath);
    }
  }
  const cost = { ...client.stats, wall_ms: Date.now() - t0 };
  switchCurrent(outRoot, versionId, { stats: manifest.stats, cost });
  // 构建报告（版本目录外：成本/耗时/diff 等非确定性元数据）
  mkdirSync(join(L.root, "builds"), { recursive: true });
  const buildReport = { version: versionId, reused_version: prepared.reused, at: new Date().toISOString(), diff, cost, stages, reports_stats: reportsOut?.stats ?? null, desc_summary: descStats, gaps_summary: { junk: gaps.junk_units.length, extract_errors: gaps.extract_errors.length, dangling: gaps.dangling_relationships.length }, parquet: parquetInfo, ingested };
  writeFileSync(join(L.root, "builds", `${versionId}.json`), JSON.stringify(buildReport, null, 1), "utf-8");
  return { version: versionId, dir: prepared.dir, reused: prepared.reused, stats: manifest.stats, cost, diff, gaps, buildReport };
}