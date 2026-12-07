// GraphRAG 一期 CLI（runner 侧入口）：build / query / unit / status / check（SQL 图查询走 graphrag-store.py sql / ae_query）。
// 为什么：建图/查询/回源/对账一个入口；--check 通用性自检（零项目词/零硬编码路径，机器可判）。
// 边界：corpus 只读；产物全落 --out 根（analysis/graphrag/＋analysis/审计引擎/ae.duckdb）；
// 密钥经 src/models.mjs 单一读取口只进内存；引擎库只由本 CLI（runner）经 ae.py ingest 写入。
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildIndex } from "../src/graphrag/build.mjs";
import { loadIndex, background, localSearch, unitSlice } from "../src/graphrag/query.mjs";
import { createModelClient } from "../src/graphrag/model.mjs";
import { storeLayout, readCurrent } from "../src/graphrag/store.mjs";

const argv = process.argv.slice(2);
const cmd = argv[0];
const arg = (name, dflt = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : dflt;
};
const flag = (name) => argv.includes(`--${name}`);
const out = (s) => process.stdout.write(JSON.stringify(s, null, 1) + "\n");

function need(name) {
  const v = arg(name);
  if (!v) { console.error(`缺 --${name}`); process.exit(2); }
  return resolve(v);
}

if (cmd === "build") {
  const extractedDir = need("corpus");
  const outRoot = need("out");
  const include = (arg("include") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const budget = {};
  if (arg("budget-tokens")) budget.maxTokens = Number(arg("budget-tokens"));
  if (arg("budget-ms")) budget.maxMs = Number(arg("budget-ms"));
  const reportOpts = {};
  if (arg("llm-min-size")) reportOpts.llmMinSize = Number(arg("llm-min-size"));
  try {
    const r = await buildIndex({
      extractedDir, outRoot, include,
      stages: arg("stages", "all"),
      model: arg("model") ?? undefined,
      concurrency: Number(arg("concurrency", "4")),
      gleaning: Number(arg("gleaning", "0")),
      maxTokens: Number(arg("max-tokens", "8192")),
      ingest: !flag("no-ingest"),
      reportOpts,
      budget: Object.keys(budget).length ? budget : null,
      onProgress: (p) => console.error(`[progress] ${JSON.stringify(p)}`),
    });
    out({ ok: true, version: r.version, reused: r.reused, stats: r.stats, cost: r.cost, diff: r.diff, gaps_summary: r.buildReport.gaps_summary, reports_stats: r.buildReport.reports_stats });
  } catch (e) {
    out({ ok: false, code: e.code ?? null, reason: String(e.message ?? e) });
    process.exit(1);
  }
} else if (cmd === "query") {
  const outRoot = need("out");
  const mode = arg("mode", "background");
  const idx = loadIndex(outRoot);
  if (mode === "background") {
    out(background(idx));
  } else if (mode === "local") {
    const question = arg("question");
    if (!question) { console.error("缺 --question"); process.exit(2); }
    const extractedDir = resolve(arg("corpus") ?? idx?.manifest?.extracted_dir ?? ".");
    const L = storeLayout(outRoot);
    const client = createModelClient({ cacheDir: join(L.cache, "responses"), ledgerPath: join(L.cache, "calls.jsonl"), model: arg("model") ?? undefined });
    out(await localSearch(idx, question, client, extractedDir));
  } else {
    console.error(`未知 mode：${mode}（background|local）`); process.exit(2);
  }
} else if (cmd === "unit") {
  const outRoot = need("out");
  const id = arg("id");
  const idx = loadIndex(outRoot);
  if (!idx || !id) { console.error("缺索引或 --id"); process.exit(2); }
  const hits = idx.textUnits.filter((u) => u.id === id);
  if (!hits.length) { out({ ok: false, reason: `无此文本单元：${id}` }); process.exit(1); }
  const extractedDir = resolve(arg("corpus") ?? idx.manifest.extracted_dir);
  out({ ok: true, id, occurrences: hits.map((u) => ({ rel_path: u.rel_path, start: u.start, end: u.end, quality_grade: u.quality_grade })), text: unitSlice(hits[0], extractedDir) });
} else if (cmd === "status") {
  const outRoot = need("out");
  const L = storeLayout(outRoot);
  const cur = readCurrent(outRoot);
  const versions = existsSync(L.versions) ? readdirSync(L.versions).filter((v) => v.startsWith("GR-")).sort() : [];
  out({ ok: true, current: cur ? { version: cur.version, at: cur.at, stats: cur.stats ?? null, cost: cur.cost ?? null } : null, versions });
} else if (cmd === "check") {
  // 通用性自检：src/graphrag 剥注释后代码行零硬编码路径/零项目词（bench-concurrency --check 同构）
  const dir = join(import.meta.dirname, "..", "src", "graphrag");
  // 项目词黑名单＝业务主体/项目名（providerConnection 是集群 models.mjs 基础设施 API 名，非项目数据词，不入黑名单；端点/baseUrl 全在 models.json 外部配置）
  const PROJECT_WORDS = [/试点项目/, /示例集团/, /示例集团/, /<历史代号>/, /ZLDSX/, /p1_xy/];
  const PATH_PATTERNS = [/[A-Za-z]:[\\/]/, /C:\\Users/, /\/Users\//, /workspace[\\/]/];
  let hits = 0;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort()) {
    const src = readFileSync(join(dir, f), "utf-8");
    const lines = src.split(/\r?\n/);
    let inBlock = false;
    lines.forEach((line, i) => {
      let code = line;
      if (inBlock) { const e = code.indexOf("*/"); if (e < 0) { code = ""; } else { code = code.slice(e + 2); inBlock = false; } }
      const b = code.indexOf("/*");
      if (b >= 0) { const e = code.indexOf("*/", b + 2); if (e < 0) { code = code.slice(0, b); inBlock = true; } else code = code.slice(0, b) + code.slice(e + 2); }
      code = code.replace(/\/\/.*$/, "");
      for (const rx of [...PROJECT_WORDS, ...PATH_PATTERNS]) {
        if (rx.test(code)) { console.log(`FAIL ${f}:${i + 1} ${rx} → ${line.trim().slice(0, 100)}`); hits++; }
      }
    });
  }
  out({ ok: hits === 0, hits });
  process.exit(hits ? 1 : 0);
} else {
  console.error("用法: graphrag.mjs build --corpus <extractedDir> --out <outRoot> [--include g1,g2] [--stages all|brief|graph] [--model id] [--concurrency 4] [--gleaning 0] [--max-tokens 8192] [--llm-min-size 4] [--no-ingest] [--budget-tokens N] [--budget-ms N]");
  console.error("      graphrag.mjs query --out <outRoot> --mode background|local [--question …] [--corpus <extractedDir>]");
  console.error("      graphrag.mjs unit --out <outRoot> --id <tu-…> [--corpus …]   # 数字回源");
  console.error("      graphrag.mjs status --out <outRoot>");
  console.error("      graphrag.mjs check   # 通用性自检（零项目词/零硬编码路径）");
  process.exit(2);
}