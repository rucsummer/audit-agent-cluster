// 物化层 CLI（runner 侧入口）：tabularize / identity / adjudicate / wide / replay / card / trace / status / check。
// 为什么：四类件（流程卡/身份映射/宽表/差距登记）一个入口；判断产物物化按问题编址，拼一次处处复用。
// 边界：解析件/源库只读；产物全落 --out 根（analysis/materialize/＋analysis/审计引擎/ae.duckdb）；
// 引擎库只由本 CLI（runner）经 ae.py ingest 写入（单写者）；agent 消费走 ae_query（L2 切片）＋card/trace（L1/L3）。
// §10 默认值（待用户确认）：①试点试点项目IT外包人员×金额链 ②核心深核/辅助浅核 ③按问题编址跟项目 ④AI梳理带引用+人确认。
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { PY as PYCMD } from "../src/py-cmd.mjs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { sha256, stableStringify } from "../src/graphrag/util.mjs";
import { storeLayout, versionIdOf, prepareVersion, writeParquet, ingestTables, switchCurrent, readCurrent, loadTables, readSidecar, readDictionary, appendAdjudication, dictionaryFingerprint } from "../src/materialize/store.mjs";
import { buildIdentityMap, collectMentions, graphPriorMentions } from "../src/materialize/identity.mjs";
import { assembleWide, replayCompare, validateRecipe } from "../src/materialize/wide.mjs";
import { validateCard, confirmCard, cardGaps } from "../src/materialize/card.mjs";
import { tabularize } from "../src/materialize/tabularize.mjs";

const argv = process.argv.slice(2);
const cmd = argv[0];
const sub = argv[1];
const arg = (name, dflt = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);
const out = (s) => process.stdout.write(JSON.stringify(s, null, 1) + "\n");
const need = (name) => { const v = arg(name); if (!v) { console.error(`缺 --${name}`); process.exit(2); } return resolve(v); };
const readJson = (p) => JSON.parse(readFileSync(p, "utf-8"));
const readJsonl = (p) => existsSync(p) ? readFileSync(p, "utf-8").split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l)) : [];
const writeJsonl = (p, rows) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""), "utf-8"); };
const normName = (s) => String(s).replace(/[^\w一-鿿]/g, "_").slice(0, 60);
const PY = [PYCMD.cmd, PYCMD.args];

/** 只读全量导出源表（materialize-store.py export）→ {rows, content_fp}；导出件留 builds/exports 作输入证据 */
function exportTable(db, table, outRoot, { sql = null, tag = null } = {}) {
  const L = storeLayout(outRoot);
  const file = join(L.builds, "exports", `${tag ?? normName(table)}.jsonl`);
  const script = join(import.meta.dirname, "materialize-store.py");
  const r = spawnSync(PY[0], [...PY[1], script, "export", db, "--sql", sql ?? `SELECT * FROM "${table.replace(/"/g, "")}"`, "--out", file], { encoding: "utf-8", timeout: 600_000 });
  if (r.status !== 0) throw new Error(`export 失败（${table}）：${(r.stderr || r.stdout || "").slice(-500)}`);
  const meta = JSON.parse(r.stdout.trim().split("\n").at(-1));
  return { rows: readJsonl(file), content_fp: meta.content_fp, file };
}

function finishVersion(outRoot, versionId, prepared, { db, ingest, kind, extraManifest = {} }) {
  const pq = writeParquet(prepared.dir);
  let ingested = null;
  if (ingest && db) ingested = ingestTables(prepared.dir, db);
  const L = storeLayout(outRoot);
  mkdirSync(L.builds, { recursive: true });
  writeFileSync(join(L.builds, `${versionId}.json`), JSON.stringify({ kind, at: new Date().toISOString(), parquet: pq, ingested, ...extraManifest }, null, 1), "utf-8");
  return { parquet: pq, ingested };
}

if (cmd === "tabularize") {
  // spec: {root: 解析件根, specs: [{name, file, format, …}]}；产物 sources/<name>.jsonl＋ingest src_<name>
  const spec = readJson(need("spec"));
  const outRoot = need("out");
  const db = arg("db") ? resolve(arg("db")) : join(outRoot, "analysis", "审计引擎", "ae.duckdb");
  try {
    const tables = tabularize(spec.specs, { root: resolve(spec.root) });
    const L = storeLayout(outRoot);
    const written = [];
    for (const [name, rows] of tables) {
      const p = join(L.root, "sources", `${normName(name)}.jsonl`);
      writeJsonl(p, rows);
      let ing = null;
      if (!flag("no-ingest")) {
        const r = spawnSync(PY[0], [...PY[1], join(import.meta.dirname, "ae.py"), "ingest", p, "--table", `src_${normName(name)}`, "--db", db], { encoding: "utf-8", timeout: 300_000 });
        if (r.status !== 0) throw new Error(`ingest 失败（${name}）：${(r.stderr || r.stdout || "").slice(-500)}`);
        ing = JSON.parse(r.stdout.trim().split("\n").at(-1));
      }
      written.push({ name, rows: rows.length, file: p, ingested: ing });
    }
    out({ ok: true, tables: written });
  } catch (e) { out({ ok: false, reason: String(e.message ?? e) }); process.exit(1); }
} else if (cmd === "identity") {
  const outRoot = need("out");
  const db = arg("db") ? resolve(arg("db")) : join(outRoot, "analysis", "审计引擎", "ae.duckdb");
  try {
    let mentions = [];
    let spec = {};
    if (arg("spec")) spec = readJson(resolve(arg("spec")));
    if (arg("mentions")) mentions = readJsonl(resolve(arg("mentions")));
    else if (spec.sources) {
      // 收集模式：spec.sources[{role,table,name_column,…}] → 只读导出 → collectMentions
      const rowsByRole = new Map();
      for (const s of spec.sources) rowsByRole.set(s.role, exportTable(db, s.table, outRoot, { tag: `id_${normName(s.role)}` }).rows);
      mentions = collectMentions(rowsByRole, spec);
    } else { console.error("须给 --mentions 或 --spec（含 sources 收集映射）"); process.exit(2); }
    if (arg("graph")) {
      // P2 图先验（gr_entities 人员簇；图版本目录只读）
      const gdir = resolve(arg("graph"));
      const ents = loadTables(gdir).entities ?? loadTables(gdir).gr_entities ?? [];
      mentions = mentions.concat(graphPriorMentions(ents, { typeFilter: spec.entity_type ?? "人员" }));
    }
    const dictionary = readDictionary(outRoot);
    const r = await buildIdentityMap(mentions, {
      entityType: spec.entity_type ?? "人员", dictionary,
      coreRoles: spec.core_roles ?? [], shallowSampleRate: spec.shallow_sample_rate ?? 0.1,
      seed: spec.seed ?? 42, maxModelPairs: spec.max_model_pairs ?? 200,
      stopNames: spec.stop_names ?? [], stopPatterns: spec.stop_patterns ?? [],
    });
    const inputFp = sha256(stableStringify({ mentions: r.stats.mentions, spec, dict: dictionaryFingerprint(dictionary), mentions_fp: sha256(stableStringify(mentions)) }));
    const tables = { identity_map: r.rows };
    const sidecar = {
      "spec.json": JSON.stringify(spec, null, 1),
      "mentions.jsonl": mentions.map((m) => JSON.stringify(m)).join("\n") + (mentions.length ? "\n" : ""),
      "adjudications.jsonl": r.adjudications.map((a) => JSON.stringify(a)).join("\n") + (r.adjudications.length ? "\n" : ""),
      "conflicts.jsonl": r.conflicts.map((c) => JSON.stringify(c)).join("\n") + (r.conflicts.length ? "\n" : ""),
      "review.json": JSON.stringify(r.review, null, 1),
      "stats.json": JSON.stringify(r.stats, null, 1),
    };
    const versionId = versionIdOf(inputFp, tables, sidecar, { kind: "identity" });
    const prepared = prepareVersion(outRoot, versionId, { tables, sidecar, manifest: { kind: "identity", input_fp: inputFp, stats: r.stats } });
    const fin = finishVersion(outRoot, versionId, prepared, { db, ingest: !flag("no-ingest"), kind: "identity" });
    switchCurrent(outRoot, { identity: versionId });
    out({ ok: true, version: versionId, reused: prepared.reused, stats: r.stats, ingested: fin.ingested });
  } catch (e) { out({ ok: false, code: e.code ?? null, reason: String(e.message ?? e) }); process.exit(1); }
} else if (cmd === "adjudicate") {
  // 人工裁决入冻结词典（P5）；随后自动重放身份映射（词典变→新版本，确定性零模型）
  const outRoot = need("out");
  const keys = (arg("keys") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const r = appendAdjudication(outRoot, { keys, verdict: arg("verdict"), canonical_name: arg("canonical"), by: arg("by"), basis: arg("basis") ?? "" });
  if (!r.ok) { out(r); process.exit(1); }
  const cur = readCurrent(outRoot);
  let refreshed = null;
  if (cur?.identityDir && !flag("no-refresh")) {
    const spec = JSON.parse(readSidecar(cur.identityDir, "spec.json") ?? "{}");
    const mentions = readJsonl(join(cur.identityDir, "sidecar", "mentions.jsonl"));
    const dictionary = readDictionary(outRoot);
    const rr = await buildIdentityMap(mentions, { entityType: spec.entity_type ?? "人员", dictionary, coreRoles: spec.core_roles ?? [], shallowSampleRate: spec.shallow_sample_rate ?? 0.1, seed: spec.seed ?? 42, stopNames: spec.stop_names ?? [], stopPatterns: spec.stop_patterns ?? [] });
    const inputFp = sha256(stableStringify({ mentions: rr.stats.mentions, spec, dict: dictionaryFingerprint(dictionary), mentions_fp: sha256(stableStringify(mentions)) }));
    const tables = { identity_map: rr.rows };
    const sidecar = {
      "spec.json": JSON.stringify(spec, null, 1),
      "mentions.jsonl": mentions.map((m) => JSON.stringify(m)).join("\n") + (mentions.length ? "\n" : ""),
      "adjudications.jsonl": rr.adjudications.map((a) => JSON.stringify(a)).join("\n") + (rr.adjudications.length ? "\n" : ""),
      "conflicts.jsonl": rr.conflicts.map((c) => JSON.stringify(c)).join("\n") + (rr.conflicts.length ? "\n" : ""),
      "review.json": JSON.stringify(rr.review, null, 1),
      "stats.json": JSON.stringify(rr.stats, null, 1),
    };
    const versionId = versionIdOf(inputFp, tables, sidecar, { kind: "identity" });
    const prepared = prepareVersion(outRoot, versionId, { tables, sidecar, manifest: { kind: "identity", input_fp: inputFp, stats: rr.stats } });
    const db = arg("db") ? resolve(arg("db")) : join(outRoot, "analysis", "审计引擎", "ae.duckdb");
    finishVersion(outRoot, versionId, prepared, { db, ingest: !flag("no-ingest"), kind: "identity" });
    switchCurrent(outRoot, { identity: versionId });
    refreshed = { version: versionId, stats: rr.stats };
  }
  out({ ok: true, entry: r.entry, reused: r.reused, refreshed });
} else if (cmd === "wide") {
  const outRoot = need("out");
  const db = arg("db") ? resolve(arg("db")) : join(outRoot, "analysis", "审计引擎", "ae.duckdb");
  const recipe = readJson(need("recipe"));
  try {
    const v = validateRecipe(recipe);
    if (!v.ok) { out({ ok: false, code: "RECIPE_INVALID", errors: v.errors }); process.exit(1); }
    const cur = readCurrent(outRoot);
    const identityVersion = arg("identity-version") ?? cur?.identity;
    if (!identityVersion) { out({ ok: false, reason: "无身份映射版本——先 identity" }); process.exit(1); }
    const identityDir = arg("identity-version") ? join(storeLayout(outRoot).versions, identityVersion) : cur.identityDir;
    const identityRows = loadTables(identityDir).identity_map ?? [];
    const sources = new Map();
    const sourceFps = {};
    for (const s of recipe.sources) {
      const ex = exportTable(db, s.table, outRoot, { sql: s.sql ?? null, tag: `wide_${normName(recipe.question_id)}_${normName(s.role)}` });
      sources.set(s.role, ex.rows);
      sourceFps[s.role] = { table: s.table, content_fp: ex.content_fp, rows: ex.rows.length };
    }
    const r = assembleWide(recipe, { sources, identityRows });
    const inputFp = sha256(stableStringify({ recipe, identity_version: identityVersion, identity_fp: sha256(stableStringify(identityRows)), source_fps: sourceFps }));
    const tname = `wide_${normName(recipe.question_id)}`;
    const tables = { [tname]: r.rows };
    const sidecar = {
      "recipe.json": JSON.stringify(recipe, null, 1),
      "card.json": JSON.stringify(r.card, null, 1),
      "unresolved.jsonl": r.unresolved.map((u) => JSON.stringify(u)).join("\n") + (r.unresolved.length ? "\n" : ""),
    };
    const versionId = versionIdOf(inputFp, tables, sidecar, { kind: "wide", question_id: recipe.question_id });
    const prepared = prepareVersion(outRoot, versionId, { tables, sidecar, manifest: { kind: "wide", question_id: recipe.question_id, input_fp: inputFp, identity_version: identityVersion, source_fps: sourceFps, stats: r.stats } });
    const fin = finishVersion(outRoot, versionId, prepared, { db, ingest: !flag("no-ingest"), kind: "wide", extraManifest: { question_id: recipe.question_id } });
    switchCurrent(outRoot, { wide: { [recipe.question_id]: versionId } });
    out({ ok: true, version: versionId, reused: prepared.reused, question_id: recipe.question_id, table: `mt_${tname}`, stats: r.stats, card: r.card, ingested: fin.ingested });
  } catch (e) { out({ ok: false, code: e.code ?? null, reason: String(e.message ?? e) }); process.exit(1); }
} else if (cmd === "replay") {
  // verifier 重放路径（P4/§9.2）：按配方重算，逐行比对原表——重放便宜，重判贵
  const outRoot = need("out");
  const db = arg("db") ? resolve(arg("db")) : join(outRoot, "analysis", "审计引擎", "ae.duckdb");
  const qid = arg("question");
  const cur = readCurrent(outRoot);
  const version = arg("version") ?? (qid ? cur?.wide?.[qid] : null);
  if (!version) { out({ ok: false, reason: "缺 --question 或 --version" }); process.exit(2); }
  try {
    const dir = join(storeLayout(outRoot).versions, version);
    const manifest = readJson(join(dir, "manifest.json"));
    const recipe = JSON.parse(readSidecar(dir, "recipe.json"));
    const stored = loadTables(dir)[`wide_${normName(recipe.question_id)}`] ?? [];
    const identityRows = loadTables(join(storeLayout(outRoot).versions, manifest.identity_version)).identity_map ?? [];
    const sources = new Map();
    const sourceChanged = [];
    for (const s of recipe.sources) {
      const ex = exportTable(db, s.table, outRoot, { sql: s.sql ?? null, tag: `replay_${normName(recipe.question_id)}_${normName(s.role)}` });
      sources.set(s.role, ex.rows);
      const old = manifest.source_fps?.[s.role];
      if (old && old.content_fp !== ex.content_fp) sourceChanged.push({ role: s.role, old: old.content_fp, new: ex.content_fp });
    }
    const r = assembleWide(recipe, { sources, identityRows });
    const cmp = replayCompare(stored, r.rows);
    out({ ok: true, version, question_id: recipe.question_id, ...cmp, source_changed: sourceChanged, verdict: cmp.equal ? "重放等值" : "重放有差异——输入或配方已变，核对 source_changed" });
    if (!cmp.equal) process.exit(1);
  } catch (e) { out({ ok: false, reason: String(e.message ?? e) }); process.exit(1); }
} else if (cmd === "card" && sub === "validate") {
  const card = readJson(need("card"));
  const v = validateCard(card);
  out(v);
  if (!v.ok) process.exit(1);
} else if (cmd === "card" && sub === "save") {
  const outRoot = need("out");
  const card = readJson(need("card"));
  const v = validateCard(card);
  if (!v.ok) { out(v); process.exit(1); }
  const L = storeLayout(outRoot);
  mkdirSync(L.cards, { recursive: true });
  const p = join(L.cards, `${normName(card.card_id)}.json`);
  writeFileSync(p, JSON.stringify(card, null, 1), "utf-8");
  out({ ok: true, card_id: card.card_id, status: card.status ?? "draft", file: p });
} else if (cmd === "card" && sub === "confirm") {
  const outRoot = need("out");
  const card = readJson(need("card"));
  const r = confirmCard(card, { by: arg("by") });
  if (!r.ok) { out(r); process.exit(1); }
  const L = storeLayout(outRoot);
  mkdirSync(L.cards, { recursive: true });
  writeFileSync(join(L.cards, `${normName(r.card.card_id)}.json`), JSON.stringify(r.card, null, 1), "utf-8");
  out({ ok: true, card_id: r.card.card_id, status: r.card.status, confirmed_by: r.card.confirmed_by, reused: r.reused });
} else if (cmd === "card" && sub === "gap") {
  const outRoot = need("out");
  const projectRoot = arg("project-root") ? resolve(arg("project-root")) : outRoot;
  const card = readJson(need("card"));
  const r = cardGaps(card, { projectRoot, programId: arg("program-id"), source: "流程卡" }); // agent 缺省 materialize（runner 工具标识，非派发名，见 card.mjs）
  if (!r.ok) { out(r); process.exit(1); }
  const L = storeLayout(outRoot);
  mkdirSync(L.interviews, { recursive: true });
  const p = join(L.interviews, `${normName(card.card_id)}.md`);
  writeFileSync(p, r.outline, "utf-8");
  out({ ok: true, gapIds: r.gapIds, outline: p, queue: join(projectRoot, "资料清单") });
} else if (cmd === "card" && sub === "list") {
  const outRoot = need("out");
  const L = storeLayout(outRoot);
  const cards = existsSync(L.cards) ? readdirSync(L.cards).filter((f) => f.endsWith(".json")).sort().map((f) => { const c = readJson(join(L.cards, f)); return { card_id: c.card_id, process: c.process, origin: c.origin, status: c.status ?? "draft", confirmed_by: c.confirmed_by ?? null, stages: c.stages?.length ?? 0, gaps: c.gaps?.length ?? 0 }; }) : [];
  out({ ok: true, cards });
} else if (cmd === "card" && sub === "show") {
  const outRoot = need("out");
  const id = arg("id");
  const p = join(storeLayout(outRoot).cards, `${normName(id)}.json`);
  if (!existsSync(p)) { out({ ok: false, reason: `无此卡：${id}` }); process.exit(1); }
  out({ ok: true, card: readJson(p) });
} else if (cmd === "card-read") {
  // L1 表卡（宽表）：AI 理解宽表＝读表卡，不全读明细
  const outRoot = need("out");
  const qid = arg("question");
  const cur = readCurrent(outRoot);
  const version = arg("version") ?? cur?.wide?.[qid];
  if (!version) { out({ ok: false, reason: `无此问题宽表：${qid}` }); process.exit(1); }
  const card = JSON.parse(readSidecar(join(storeLayout(outRoot).versions, version), "card.json"));
  out({ ok: true, version, card });
} else if (cmd === "trace") {
  // L3 行级出处（过程层）：宽表行＋_prov＋配方＋身份映射行
  const outRoot = need("out");
  const qid = arg("question");
  const cur = readCurrent(outRoot);
  const version = arg("version") ?? cur?.wide?.[qid];
  const rowIdx = Number(arg("row") ?? "0");
  if (!version) { out({ ok: false, reason: `无此问题宽表：${qid}` }); process.exit(1); }
  const dir = join(storeLayout(outRoot).versions, version);
  const recipe = JSON.parse(readSidecar(dir, "recipe.json"));
  const rows = loadTables(dir)[`wide_${normName(qid)}`] ?? [];
  const row = rows[rowIdx];
  if (!row) { out({ ok: false, reason: `行号越界：${rowIdx}（共 ${rows.length} 行）` }); process.exit(1); }
  const manifest = readJson(join(dir, "manifest.json"));
  const ident = (loadTables(join(storeLayout(outRoot).versions, manifest.identity_version)).identity_map ?? []).find((r) => r.person_key === row.person_key) ?? null;
  out({ ok: true, version, row_index: rowIdx, row, provenance: JSON.parse(row._prov ?? "{}"), identity: ident, recipe_ref: "sidecar/recipe.json", source_fps: manifest.source_fps });
} else if (cmd === "status") {
  const outRoot = need("out");
  const L = storeLayout(outRoot);
  const cur = readCurrent(outRoot);
  const versions = existsSync(L.versions) ? readdirSync(L.versions).filter((v) => v.startsWith("MT-")).sort() : [];
  const cards = existsSync(L.cards) ? readdirSync(L.cards).filter((f) => f.endsWith(".json")).length : 0;
  out({ ok: true, current: cur ? { identity: cur.identity, wide: cur.wide, at: cur.at } : null, versions, dictionary_entries: readDictionary(outRoot).length, cards });
} else if (cmd === "check") {
  // 通用性自检：src/materialize 剥注释后代码行零硬编码路径/零项目词（graphrag check 同构）
  const dir = join(import.meta.dirname, "..", "src", "materialize");
  const PROJECT_WORDS = [/试点项目/, /示例集团/, /示例集团/, /<历史代号>/, /ZLDSX/, /p1_xy/];
  const PATH_PATTERNS = [/[A-Za-z]:[\\/]/, /C:\\Users/, /\/Users\//, /workspace[\\/]/];
  let hits = 0;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort()) {
    const src = readFileSync(join(dir, f), "utf-8");
    let inBlock = false;
    src.split(/\r?\n/).forEach((line, i) => {
      let code = line;
      if (inBlock) { const e = code.indexOf("*/"); if (e < 0) code = ""; else { code = code.slice(e + 2); inBlock = false; } }
      const b = code.indexOf("/*");
      if (b >= 0) { const e = code.indexOf("*/", b + 2); if (e < 0) { code = code.slice(0, b); inBlock = true; } else code = code.slice(0, b) + code.slice(e + 2); }
      const lc = code.indexOf("//");
      if (lc >= 0) code = code.slice(0, lc);
      for (const re of PROJECT_WORDS) if (re.test(code)) { console.error(`[项目词] ${f}:${i + 1} ${code.trim().slice(0, 80)}`); hits++; }
      for (const re of PATH_PATTERNS) if (re.test(code)) { console.error(`[硬编码路径] ${f}:${i + 1} ${code.trim().slice(0, 80)}`); hits++; }
    });
  }
  out({ ok: hits === 0, hits });
  if (hits) process.exit(1);
} else {
  console.error(`用法: materialize.mjs <tabularize|identity|adjudicate|wide|replay|card|card-read|trace|status|check> …
  tabularize --spec <json> --out <root> [--db <db>] [--no-ingest]
  identity   --out <root> (--mentions <jsonl> | --spec <json>) [--graph <图版本目录>] [--db] [--no-ingest]
  adjudicate --out <root> --keys k1,k2 --verdict same|diff --by <人> [--canonical 名] [--basis 依据] [--no-refresh]
  wide       --recipe <json> --out <root> [--db] [--identity-version MT-…] [--no-ingest]
  replay     --out <root> --question <qid> [--version MT-…] [--db]
  card       validate|save|confirm|gap|list|show …（confirm/gap 须 --by/--project-root）
  card-read  --out <root> --question <qid>          # L1 表卡
  trace      --out <root> --question <qid> --row N  # L3 行级出处
  status     --out <root>
  check                                           # 通用性自检
  L2 切片查询走既有 ae_query（mt_identity_map / mt_wide_* 只读 SQL 一把筛）`);
  process.exit(2);
}