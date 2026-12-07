// 只读取证工具面（提速重设计方案 §7，2026-10-24 起；P2a 感知工具面扩展 2026-11-27）：
// xlsx_read / search_files / render_pdf_page ＋ read_parsed / ae_query。
// 动机（试点实证）：45 份底稿的 bash 调用里，大量是在"手写 openpyxl 片段读表"和
// "bash grep 搜文本"——每次都是即兴脚本，慢且易错。收敛成原生工具：快、过路径闸、可自测。
// P2a（627 工具调用实测 bash 占 440）：感知类（读解析件/查结构化数据）再收敛两件——
// read_parsed 读 extracted/ 解析复用层，ae_query 只读查 ae.duckdb；read 主通道配 guard 软引导。
// 闸纪律：工具内部读写一律自带 guard.mjs 口径——原生工具不经过 PathGuard 扩展拦截
// （扩展只挂 read/write/edit/bash 四件），自带闸是硬要求不是可选：漏了=给绕闸开后门。
// 装配口径：xlsx_read/search_files/read_parsed/ae_query 给全部 lane + 复核岗；render_pdf_page 只给非复核岗
// （复核角色写白名单收敛至 verification//qa/，渲染落盘 analysis/ 会违限——只读复核不渲染）。
import { spawnPyCapture } from "./py-spawn.mjs";
import { guardReadReason, protectedWriteReason, approvalWriteReason, allowlistReason, callingAgentName } from "./guard.mjs";
import { resolve, join, dirname, sep, relative } from "node:path";
import { mkdirSync, readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { list as listMaterials } from "./materials-registry.mjs"; // 主清单 itemId→资料登记（read_parsed 定位源）
import { defineTool } from "@earendil-works/pi-durable";
import { Type } from "@earendil-works/pi-ai";

const cap = (n, dflt, max) => Math.min(Math.max(1, Number(n) || dflt), max);

/** xlsx_read 内核：列 sheet/维度，或读指定 sheet 的前 N 行（只读，py openpyxl 与既有渲染同口径） */
export async function xlsxRead(run, { path, sheet, maxRows, range }) {
  if (!path) return { ok: false, reason: "缺 path" };
  const abs = resolve(run.cwd, path);
  const g = guardReadReason(abs);
  if (g) return { ok: false, reason: g };
  const PY = String.raw`
import json, sys
from openpyxl import load_workbook
path, sheet, max_rows, rng = sys.argv[1], sys.argv[2] or None, int(sys.argv[3]), sys.argv[4] or None
wb = load_workbook(path, read_only=True, data_only=True)
if not sheet:
    print(json.dumps({"sheets": [{"name": ws.title, "maxRow": ws.max_row, "maxColumn": ws.max_column} for ws in wb.worksheets]}, ensure_ascii=False))
else:
    if sheet not in wb.sheetnames:
        print(json.dumps({"error": f"sheet 不存在：{sheet}；可用：{wb.sheetnames}"}, ensure_ascii=False)); sys.exit(0)
    ws = wb[sheet]
    out = []
    if rng:
        for row in ws[rng]:
            out.append([c.value for c in row])
            if len(out) >= max_rows: break
    else:
        for i, row in enumerate(ws.iter_rows(values_only=True)):
            if i >= max_rows: break
            out.append(list(row))
    print(json.dumps({"sheet": sheet, "returned": len(out), "rows": out}, ensure_ascii=False, default=str))
`;
  const r = await spawnPyCapture("-c", [PY, abs, sheet ?? "", String(cap(maxRows, 20, 200)), range ?? ""]);
  if (r.code !== 0) return { ok: false, reason: `xlsx 读取失败：${r.text?.slice(0, 300) ?? ""}` };
  try { return { ok: true, data: JSON.parse((r.out ?? r.text).trim().split(/\r?\n/).pop()) }; }
  catch { return { ok: false, reason: `xlsx 输出解析失败：${r.text?.slice(0, 200) ?? ""}` }; }
}

/** search_files 内核：rg 检索，cwd 限项目根内（只读；禁读根被 guardReadReason 拦）。
 *  两种模式（至少给其一）：
 *   - pattern：全文检索，返回 文件:行:内容；
 *   - name：按文件名子串找文件（rg --files 后过滤），解决"文件在哪"类定向查找——
 *     这是给 agent 的 find 替代，杜绝 bash `find /` 全盘扫挂死（F-03 实案两次）。
 *  path 必须解析到项目根内（绝对路径与 ../ 逃逸一律拒）；maxResults 默认 50 上限 200。 */
export async function searchFiles(run, { pattern, name, path, glob, maxResults }) {
  if (!pattern && !name) return { ok: false, reason: "缺 pattern（全文）或 name（文件名）至少其一" };
  const root = resolve(run.cwd, path ?? ".");
  const g = guardReadReason(root);
  if (g) return { ok: false, reason: g };
  // 项目根硬约束：resolve 后必须仍在 cwd 之内——防 ../../ 与绝对路径逃逸扫盘
  if (root !== run.cwd && !root.startsWith(run.cwd + sep)) {
    return { ok: false, reason: `path 越出项目根（${path ?? "."}）——search_files 只在项目内检索，禁止盘级搜索` };
  }
  const limit = cap(maxResults, 50, 200);
  const { spawnSync } = await import("node:child_process");
  const prefix = root.replace(/\//g, "\\") + "\\";
  const rel = (p) => (p.startsWith(prefix) ? p.slice(prefix.length) : p);
  if (name) {
    // rg --files 列出项目文件（尊重 .gitignore），按文件名子串过滤——文件名搜索不走内容正则
    const r = spawnSync("rg", ["--files", "--hidden", "-g", "!.git", root], { encoding: "utf-8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    if (r.error) return { ok: false, reason: `rg 不可用：${r.error.message}（search_files 依赖 ripgrep）` };
    const needle = String(name).toLowerCase();
    const hits = (r.stdout ?? "").split(/\r?\n/).filter(Boolean)
      .map(rel)
      .filter((p) => p.toLowerCase().includes(needle));
    return { ok: true, mode: "name", matches: hits.slice(0, limit), truncated: hits.length > limit }; // 截断如实上报（评审 N2：原硬编码 false，agent 会误以为找全了）
  }
  // 搜索根走显式路径参数而非子进程 cwd：kimi-code 自带 rg 15.0.0 在 Windows 下
  // cwd 递归命中为 0（tmp-rg-matrix 实证：同目录同参数，显式路径 exit 0 / cwd exit 1）
  const args = ["--line-number", "--no-heading", "--max-count", String(limit), "--", pattern];
  if (glob) args.unshift("--glob", glob);
  args.push(root);
  const r = spawnSync("rg", args, { encoding: "utf-8", windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  if (r.error) return { ok: false, reason: `rg 不可用：${r.error.message}（search_files 依赖 ripgrep）` };
  // rg 退出码 2 = 检索式或参数出错（1 才是无命中）；不报错会被当成"查无此项"
  if (r.status === 2 && !r.stdout) return { ok: false, reason: `rg 检索出错（检查正则写法）：${(r.stderr ?? "").trim().slice(0, 300)}` };
  const lines = (r.stdout ?? "").split(/\r?\n/).filter(Boolean).map(rel);
  return { ok: true, mode: "content", matches: lines.slice(0, limit), truncated: lines.length >= limit, exitCode: r.status ?? 0 };
}

/** render_pdf_page 内核：定向渲染一页为 PNG（取证用，供人/后续 VL 通道读），落 analysis/渲染取证/
 *  读侧过禁读闸；写侧过全员写保护+审批面+复核角色写白名单（非复核岗才装配本工具）。 */
export async function renderPdfPage(run, { pdf, page, dpi }) {
  if (!pdf || !page) return { ok: false, reason: "缺 pdf/page" };
  const abs = resolve(run.cwd, pdf);
  const g = guardReadReason(abs);
  if (g) return { ok: false, reason: g };
  const p = Math.max(1, Number(page) || 1);
  const d = cap(dpi, 150, 400);
  const outDir = join(run.cwd, "analysis", "渲染取证");
  const out = join(outDir, `${String(pdf).split(/[\\/]/).pop().replace(/\.pdf$/i, "")}_p${p}_${d}dpi.png`);
  for (const chk of [protectedWriteReason(out), approvalWriteReason(out)]) {
    if (chk) return { ok: false, reason: chk };
  }
  const al = allowlistReason(run.agentName, out);
  if (al) return { ok: false, reason: al };
  const PY = String.raw`
import json, sys
import fitz  # pymupdf
pdf, page_no, dpi, out = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
doc = fitz.open(pdf)
if not (1 <= page_no <= doc.page_count):
    print(json.dumps({"error": f"页码越界：{page_no}/{doc.page_count}"})); sys.exit(0)
pg = doc[page_no - 1]
pix = pg.get_pixmap(dpi=dpi)
pix.save(out)
print(json.dumps({"image": out, "pages": doc.page_count, "textChars": len(pg.get_text("text").strip())}, ensure_ascii=False))
`;
  mkdirSync(dirname(out), { recursive: true });
  const r = await spawnPyCapture("-c", [PY, abs, String(p), String(d), out]);
  if (r.code !== 0) return { ok: false, reason: `渲染失败：${r.text?.slice(0, 300) ?? ""}` };
  try {
    const data = JSON.parse((r.out ?? r.text).trim().split(/\r?\n/).pop());
    if (data.error) return { ok: false, reason: data.error };
    return { ok: true, data: { ...data, note: data.textChars > 0 ? "该页有文字层（可直接 read 提取件）；影像供公章/手写/字形核验" : "该页无文字层（扫描件）——影像须 VL 通道读取（接线见方案 §10 挂起项）" } };
  } catch { return { ok: false, reason: `渲染输出解析失败：${r.text?.slice(0, 200) ?? ""}` }; }
}

// 回执字段是 output（pi-durable 1.2.0 起）；直接返回字符串会被丢弃，模型拿到空结果
// ── read_parsed / ae_query（P2a 感知工具面，2026-11-27）──
// 动机：627 工具调用实测 bash 占 440，感知类（读解析件/查结构化数据）再收敛两件原生工具。
// 形态对表外部成熟做法：parse-once-persist＋按 docID 读 schema 化表征（Unstructured parse_id
// 复用 / LlamaParse typed items / GUIDE schema 契约）；NL-to-SQL 加固＝拆小工具＋只读白名单＋
// 强制 LIMIT＋报错带表清单与改法（LangChain SQL agent 四件套同型）。
// 边界：read_parsed 只读 extracted/ 解析复用层（不重 OCR 不重 parse——解析产层是 doc-extractor）；
// ae_query 只读连接（duckdb read_only，与 scripts/ae.py 检索口径同源）——引擎库只由 runner ingest。
const LAYER_NAMES = ["l1_text", "l2_struct", "spans", "structure"];
const LAYER_EXT = { l1_text: ".md", l2_struct: ".json", spans: ".json", structure: ".json" };
const L2_FULL_BUDGET = 30_000; // l2 全文随回执返回的字符预算；超限只回 schema 概览（全文走 read 工具）
const SPANS_ROWS_CAP = 200; // spans sidecar 返回行数上限（超限截断＋注明另有 N 条）
const STRUCTURE_NODES_CAP = 300; // 结构索引节点返回上限（超限截断＋注明另有 N 条，全量走 read）
const STRUCTURE_TOC_CAP = 60; // 印刷目录条目返回上限（同上）
const ITEM_ID_RE = /^m-(\d{1,5})$/i;
const EXTRACTED_LAYER_RE = /^extracted\/([^/]+)\/(l1_text|l2_struct|spans|structure)\/(.+)$/;
// runner 层优先布局（audit-agents pipeline/runner.py 实落）：extracted/l1_text/<子路径>/<名>.md、
// extracted/l2_struct/<子路径>/<名>.json；spans sidecar＝l2_struct/<子路径>/<名>.spans.json（_spans_path）。
// P0-B 路径统一（2026-11-28）：两种布局都认，spans 双约定兼容——域优先 spans/<名>.json（旧约定）
// 与 l2_struct/<名>.spans.json（runner 实落）；不改 runner（audit-agents 只读红线）。
// P1-b 结构索引 sidecar（2026-11-28 接线）：runner 落 layer-first extracted/structure/<子路径>/<原件名>.json
// （pipeline/runner.py _structure_path，与 l1/l2 同构 additive）；域优先 extracted/<域>/structure/<名>.json 同认。
// 内容＝通用标题树（文本/层级/页范围/字符区间/置信度）＋印刷目录（toc），只作导航，关键处仍影像定值。
const EXTRACTED_LAYERFIRST_RE = /^extracted\/(l1_text|l2_struct|structure)\/(.+)$/;
const SPANS_SUFFIX = ".spans.json";
/** 层内文件名 → 原件名：l2_struct 的 <名>.spans.json 按 runner 约定剥双后缀（.spans 不算原件名的一部分） */
const baseOf = (name, layer) => {
  if (layer === "l2_struct" && name.endsWith(SPANS_SUFFIX)) return name.slice(0, -SPANS_SUFFIX.length);
  const ext = LAYER_EXT[layer];
  return name.endsWith(ext) ? name.slice(0, -ext.length) : name;
};
// 候选形态：域优先 {domain, origBase}；层优先 {layerFirst:true, dir, origBase}（dir＝层目录内子路径，可为 ""）
const candKey = (c) => (c.layerFirst ? `@layer/${c.dir}/${c.origBase}` : `${c.domain}/${c.origBase}`);
const candDir = (c) => (c.layerFirst ? c.dir : c.domain);
/** 层文件定位（单点约定，读写两侧只此一处换算）：
 *  域优先：extracted/<域>/<层>/<原件名><ext>；spans 先 spans/<名>.json（旧约定），缺则换算 runner 实落路径。
 *  层优先：extracted/<层>/<子路径>/<原件名><ext>；spans 恒 l2_struct/<子路径>/<名>.spans.json。
 *  structure 两布局均走通用分支（extracted/structure/<子路径>/<名>.json ／ extracted/<域>/structure/<名>.json）。 */
function layerFile(cwd, c, layer) {
  if (c.layerFirst) {
    if (layer === "spans") return join(cwd, "extracted", "l2_struct", c.dir, `${c.origBase}${SPANS_SUFFIX}`);
    return join(cwd, "extracted", layer, c.dir, `${c.origBase}${LAYER_EXT[layer]}`);
  }
  if (layer === "spans") {
    const legacy = join(cwd, "extracted", c.domain, "spans", `${c.origBase}.json`);
    return existsSync(legacy) ? legacy : join(cwd, "extracted", c.domain, "l2_struct", `${c.origBase}${SPANS_SUFFIX}`);
  }
  return join(cwd, "extracted", c.domain, layer, `${c.origBase}${LAYER_EXT[layer]}`);
}
/** 解析件相对路径 → 候选（两种布局都认）；非 extracted 层路径返回 null */
function candFromRel(rel) {
  const m = EXTRACTED_LAYER_RE.exec(rel);
  if (m) return { domain: m[1], origBase: baseOf(m[3], m[2]) };
  const mf = EXTRACTED_LAYERFIRST_RE.exec(rel);
  if (mf) {
    const parts = mf[2].split("/");
    return { layerFirst: true, dir: parts.slice(0, -1).join("/"), origBase: baseOf(parts.at(-1), mf[1]) };
  }
  return null;
}
const toRel = (cwd, abs) => relative(cwd, abs).split(sep).join("/");

/** extracted/ 下有效解析域（跳过 _ 前缀旧件/隐藏目录——与 light-summary 语料白名单同口径） */
function extractedDomains(cwd) {
  try {
    return readdirSync(join(cwd, "extracted"), { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("_") && !e.name.startsWith("."))
      .map((e) => e.name);
  } catch { return []; }
}

/** 原件名 → 解析件候选：两种布局都扫（域优先三层任一在盘即算；层优先扫 l1/l2 层目录同名件，
 *  含 .spans.json sidecar——只有 spans 在盘的残件也定位，读时如实报缺层） */
function candidatesForBase(cwd, origBase) {
  const out = [];
  for (const domain of extractedDomains(cwd)) {
    if (LAYER_NAMES.some((l) => existsSync(layerFile(cwd, { domain, origBase }, l)))) out.push({ domain, origBase });
  }
  for (const layer of ["l1_text", "l2_struct", "structure"]) {
    const root = join(cwd, "extracted", layer);
    let entries;
    try { entries = readdirSync(root, { recursive: true, withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || baseOf(e.name, layer) !== origBase) continue;
      const dir = relative(root, e.parentPath ?? e.path ?? root).split(sep).join("/");
      out.push({ layerFirst: true, dir, origBase });
    }
  }
  return dedupeCandidates(out);
}
const dedupeCandidates = (cands) => {
  const seen = new Set();
  return cands.filter((c) => {
    const k = candKey(c);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

/** l2 解析件里的 parser 摘要（P1 的 parser_version/confidence 字段有才带，不编造）；l2 缺/坏返回 null——l2 层自身读取时才 schema-enforced 报错，l1 读取不受牵连。
 *  confidence 双口径：顶层 confidence（P1 旧约定）优先，缺则取 parse.confidence（runner 实落摘要：span_count/mean_score/low_score_spans 等）。 */
function parserMeta(cwd, c) {
  const f = layerFile(cwd, c, "l2_struct");
  if (!existsSync(f)) return null;
  try {
    const d = JSON.parse(readFileSync(f, "utf-8"));
    const parse = d?.parse;
    const meta = {};
    if (parse && typeof parse === "object") {
      meta.parser_version = String(parse.parser_version ?? [parse.engine, parse.paddlex_version, parse.vlm_model].filter(Boolean).join("@"));
      if (parse.pages !== undefined && parse.pages !== null) meta.pages = parse.pages;
      if (parse.tables !== undefined && parse.tables !== null) meta.tables = parse.tables;
      if (parse.confidence !== undefined) meta.confidence = parse.confidence;
    }
    if (d?.confidence !== undefined) meta.confidence = d.confidence;
    return Object.keys(meta).length ? meta : null;
  } catch { return null; }
}

/** C6 实读登记合流（read-registration）：回执 files → P1 parser_version/confidence sidecar 摘要。
 *  复用 parserMeta 单点口径（l2 缺/坏跳过，不编造）；非 extracted 解析件路径不入摘要；同原件去重。
 *  → [{file, parser_version?, pages?, tables?, confidence?}]（有才带；无 sidecar 的件不出现）。 */
export function parserMetaForFiles(cwd, files) {
  const out = [];
  const seen = new Set();
  for (const f of files ?? []) {
    const rel = String(f?.rel ?? f ?? "").replace(/\\/g, "/");
    const c = candFromRel(rel);
    if (!c) continue;
    const key = candKey(c);
    if (seen.has(key)) continue;
    seen.add(key);
    const meta = parserMeta(cwd, c);
    if (meta) out.push({ file: rel, ...meta });
  }
  return out;
}

/** itemId → 解析件候选：回执 files（轻量摘要链落账）优先，其次名称即路径/原件名（light-summary directResolve 同口径） */
function resolveByItem(run, item) {
  const rels = [...(item.receipts?.analyzed ?? []), ...(item.receipts?.read ?? [])]
    .flatMap((r) => (Array.isArray(r?.files) ? r.files : []))
    .map((f) => String(f?.rel ?? f ?? ""))
    .filter(Boolean);
  const candidates = [];
  for (const r of rels) {
    const c = candFromRel(r.replace(/\\/g, "/"));
    if (c) candidates.push(c);
  }
  if (candidates.length) return { ok: true, how: "主清单回执 files", item, candidates: dedupeCandidates(candidates) };
  const name = String(item.name ?? "").replace(/\\/g, "/");
  const base = name.split("/").pop() ?? "";
  if (base && /\.[A-Za-z0-9]+$/.test(base)) {
    const hits = candidatesForBase(run.cwd, base.replace(/\.(md|json)$/i, ""));
    if (hits.length) return { ok: true, how: "名称即原件名", item, candidates: hits };
  }
  const sheetHint = /\.(xlsx|xls|csv)\s*$/i.test(name) ? "；表格原件不走解析层，用 xlsx_read 读" : "；未解析 PDF 属提取层（doc-extractor）职责，可 search_files {name} 自查或读原件";
  return { ok: false, reason: `${item.itemId}《${String(item.name).slice(0, 80)}》在主清单有登记，但未定位到解析件——回执无 files、extracted/ 下无同名解析文本${sheetHint}` };
}

/** 路径 → 解析件候选：已是解析件路径直接拆层（层可换算）；否则按 basename 扫 extracted/ 各域 */
function resolveByPath(run, doc) {
  const abs = resolve(run.cwd, doc);
  const g = guardReadReason(abs);
  if (g) return { ok: false, reason: g };
  if (abs !== run.cwd && !abs.startsWith(run.cwd + sep)) {
    return { ok: false, reason: `doc 越出项目根（${doc}）——read_parsed 只读本项目 extracted/ 解析件` };
  }
  const rel = toRel(run.cwd, abs);
  const c = candFromRel(rel);
  if (c) return { ok: true, how: "解析件路径", candidates: [c] };
  let base = rel.split("/").pop() ?? "";
  if (base.endsWith(SPANS_SUFFIX)) base = base.slice(0, -SPANS_SUFFIX.length);
  else if (/\.(md|json)$/i.test(base)) base = base.replace(/\.(md|json)$/i, "");
  const hits = candidatesForBase(run.cwd, base);
  if (hits.length) return { ok: true, how: existsSync(abs) ? "原件定位" : "文件名定位", candidates: hits };
  return { ok: false, reason: `未定位到解析件：${doc}（extracted/ 各域无 ${base} 的 l1_text/l2_struct）——先 search_files {name:"${base}"} 确认；表格原件用 xlsx_read；未解析 PDF 属提取层职责` };
}

/** read_parsed 内核：doc（主清单 itemId 或路径）→ extracted/ 解析复用层读取。
 *  l1_text 截断有界（默认 20000 上限 200000，截断注明另有 N 字符）；l2_struct schema 化（JSON 坏件如实报错不静默）；
 *  spans sidecar 有才返回、无如实标注；structure 结构索引（P1-b）节点/目录有界返回；parser_version/confidence 摘要取 P1 字段有才带。
 *  多件命中走清单模式不静默采样（采样所见冒充全量是措辞陷阱；交互读取须指名其一）。 */
export function readParsed(run, { doc, layer, maxChars } = {}) {
  if (!doc) return { ok: false, reason: "缺 doc（主清单 itemId 如 M-003，或 extracted/ 解析件路径/原件名）" };
  if (layer !== undefined && !LAYER_NAMES.includes(layer)) {
    return { ok: false, reason: `layer 须为 l1_text / l2_struct / spans / structure（收到 ${JSON.stringify(layer)}）` };
  }
  const L = layer ?? "l1_text";
  const cwd = run.cwd;
  let resolved;
  if (ITEM_ID_RE.test(String(doc))) {
    const id = `M-${String(parseInt(String(doc).slice(2), 10)).padStart(3, "0")}`;
    let items;
    try {
      items = listMaterials(cwd);
    } catch {
      return { ok: false, reason: `主清单不存在（资料清单/主清单.json）——无法按 itemId 定位 ${id}，改传路径（extracted/<域>/l1_text/<原件名>.md）` };
    }
    const item = items.find((i) => i.itemId === id);
    if (!item) return { ok: false, reason: `未知 itemId：${id}（主清单现 ${items.length} 条无此号）——读 资料清单/主清单.json 或 search_files 确认编号` };
    resolved = resolveByItem(run, item);
  } else {
    resolved = resolveByPath(run, String(doc));
  }
  if (!resolved.ok) return resolved;
  const { candidates, how, item } = resolved;

  if (candidates.length > 1) {
    const matched = candidates.map((c) => {
      const layers = {};
      for (const l of LAYER_NAMES) {
        const f = layerFile(cwd, c, l);
        layers[l] = existsSync(f) ? { file: toRel(cwd, f), bytes: statSync(f).size } : null;
      }
      return { domain: candDir(c), ...(c.layerFirst ? { layout: "layer-first" } : {}), origBase: c.origBase, layers };
    });
    return { ok: true, mode: "list", how, layer: L, ...(item ? { item: { itemId: item.itemId, name: item.name } } : {}), matched, note: `对应 ${matched.length} 件解析件——${L} 层读取须 doc 指到具体一件（传其中一件的 l1_text 路径或原件名）` };
  }

  const cand = candidates[0];
  const { origBase } = cand;
  const file = layerFile(cwd, cand, L);
  const g = guardReadReason(file);
  if (g) return { ok: false, reason: g };
  if (!existsSync(file)) {
    const have = LAYER_NAMES.filter((l) => existsSync(layerFile(cwd, cand, l)));
    const hint = L === "spans"
      ? "spans sidecar（span score/bbox 层）属解析层产物，该件未落盘（spans/<名>.json 与 l2_struct/<名>.spans.json 两约定均查过）——影像/存疑格核验走 render_pdf_page 或登记缺口"
      : L === "structure"
        ? "结构索引 sidecar 属解析层产物，该件未落盘（旧解析件无此层）——重解析后补建；导航暂走 l1_text / search_files"
        : "该件此层未产出（解析覆盖不全）——l1 缺失回提取层补解析；原件核对走 doc-extractor/render_pdf_page";
    return { ok: false, reason: `${toRel(cwd, file)} 不存在（${origBase}；现有层：${have.join("、") || "无"}）——${hint}` };
  }
  const rel = toRel(cwd, file);
  const head = { ok: true, mode: "read", layer: L, how, ...(item ? { item: { itemId: item.itemId, name: item.name } } : {}), domain: candDir(cand), ...(cand.layerFirst ? { layout: "layer-first" } : {}), origBase, file: rel, parser: parserMeta(cwd, cand) };

  if (L === "l1_text") {
    const raw = readFileSync(file, "utf-8");
    const max = cap(maxChars, 20000, 200000);
    if (raw.length <= max) return { ...head, chars: raw.length, text: raw };
    return { ...head, chars: raw.length, truncated: true, returned: max, note: `另有 ${raw.length - max} 字符未载——续读用 read 工具读 ${rel}`, text: raw.slice(0, max) };
  }
  if (L === "l2_struct") {
    const raw = readFileSync(file, "utf-8");
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return { ok: false, reason: `l2 结构化件 JSON 解析失败（schema-enforced 不静默）：${rel}（${e.message}）——l2 已损坏须回解析层重产；l1_text 层不受影响（layer=l1_text 可读）` };
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return { ok: false, reason: `l2 结构化件形态异常（应为 JSON 对象，收到 ${Array.isArray(data) ? "数组" : typeof data}）：${rel}——schema-enforced 拒收` };
    }
    const preview = (v) => {
      const s = typeof v === "string" ? v : JSON.stringify(v);
      return s.length > 80 ? `${s.slice(0, 80)}…` : s;
    };
    const schema = Object.entries(data).map(([k, v]) => ({
      key: k,
      type: Array.isArray(v) ? `array(${v.length})` : v === null ? "null" : typeof v,
      ...(Array.isArray(v) ? (v.length ? { sample: preview(v[0]) } : {}) : (typeof v === "string" ? { sample: preview(v) } : {})),
    }));
    const out = { ...head, bytes: raw.length, schema, ...(data.confidence !== undefined ? { confidence: data.confidence } : {}) };
    return raw.length <= L2_FULL_BUDGET ? { ...out, data } : { ...out, note: `l2 件 ${raw.length} 字符超全文预算（${L2_FULL_BUDGET}）——只回 schema 概览；全文用 read 工具读 ${rel}` };
  }
  if (L === "structure") {
    // P1-b 结构索引：通用标题树（导航用，置信度携带；OCR 误读标题原样保留，关键处仍影像定值）
    const raw = readFileSync(file, "utf-8");
    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return { ok: false, reason: `结构索引件 JSON 解析失败：${rel}（${e.message}）——sidecar 已损坏须回解析层重产；l1_text 层不受影响` };
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return { ok: false, reason: `结构索引件形态异常（应为 JSON 对象，收到 ${Array.isArray(data) ? "数组" : typeof data}）：${rel}——schema-enforced 拒收` };
    }
    const nodes = Array.isArray(data.nodes) ? data.nodes : [];
    const clip = (s) => (typeof s === "string" && s.length > 120 ? `${s.slice(0, 120)}…〔另有 ${s.length - 120} 字符〕` : s);
    const shown = nodes.slice(0, STRUCTURE_NODES_CAP).map((n) => ({
      id: n.id, text: clip(n.text), level: n.level, signal: n.signal,
      page_start: n.page_start, page_end: n.page_end, char_start: n.char_start, char_end: n.char_end,
      confidence: n.confidence, ...(n.in_toc !== undefined ? { in_toc: n.in_toc } : {}),
    }));
    const tocEntries = Array.isArray(data.toc?.entries) ? data.toc.entries : [];
    const toc = data.toc ? {
      pages: data.toc.pages, entries_total: tocEntries.length,
      entries: tocEntries.slice(0, STRUCTURE_TOC_CAP).map((e) => ({ text: clip(e.text), page_hint: e.page_hint, page: e.page, confidence: e.confidence })),
      ...(tocEntries.length > STRUCTURE_TOC_CAP ? { note: `目录另有 ${tocEntries.length - STRUCTURE_TOC_CAP} 条未载——全量用 read 工具读 ${rel}` } : {}),
    } : null;
    const out = {
      ...head, schema: data.schema, source: data.source, page_count: data.page_count, stats: data.stats,
      node_total: nodes.length, returned: shown.length,
      ...(nodes.length > STRUCTURE_NODES_CAP ? { truncated: true, note: `另有 ${nodes.length - STRUCTURE_NODES_CAP} 节点未载——全量用 read 工具读 ${rel}` } : {}),
      nodes: shown, toc,
    };
    if (!nodes.length) out.empty_note = "该件解析未发现标题结构（nodes 空，表格类/无标题件属正常）——正文导航走 l1_text / search_files";
    return out;
  }
  // spans：数组或 {spans:[…]}；行数与单元格均有界
  const raw = readFileSync(file, "utf-8");
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { ok: false, reason: `spans 件 JSON 解析失败：${rel}（${e.message}）` };
  }
  const arr = Array.isArray(data) ? data : Array.isArray(data?.spans) ? data.spans : null;
  if (!arr) return { ok: false, reason: `spans 件形态异常（应为数组或 {spans:[…]}）：${rel}——schema-enforced 拒收` };
  const clip = (v) => {
    if (v === null || v === undefined) return null;
    const s = typeof v === "string" ? v : JSON.stringify(v);
    return s.length > 200 ? `${s.slice(0, 200)}…〔另有 ${s.length - 200} 字符〕` : s;
  };
  const pickSpan = (s) => {
    if (s === null || s === undefined) return null;
    if (typeof s !== "object" || Array.isArray(s)) return clip(s);
    const o = {};
    for (const k of ["text", "score", "bbox", "page"]) if (s[k] !== undefined) o[k] = k === "text" ? clip(s[k]) : s[k];
    return Object.keys(o).length ? o : clip(s);
  };
  const shown = arr.slice(0, SPANS_ROWS_CAP).map(pickSpan);
  return { ...head, total: arr.length, returned: shown.length, ...(arr.length > SPANS_ROWS_CAP ? { truncated: true, note: `另有 ${arr.length - SPANS_ROWS_CAP} 条未载` } : {}), spans: shown };
}

/** ae_query 内核：只读查询审计引擎库（analysis/审计引擎/ae.duckdb，与 scripts/ae.py 同库同只读口径）。
 *  只收单条只读语句（白名单 SELECT/WITH/SHOW/DESCRIBE——剥头注释后判起首，与 ae.py _strip_sql_head 同口径）；
 *  物理层兜底＝duckdb read_only 连接：白名单漏网的写语句（如 WITH…INSERT）连接层直接拒。
 *  为什么不做正文关键词扫描：字符串字面量/列名（如 created_at）会误伤合法查询，fail-closed 交给连接层更诚实。
 *  行数强制 LIMIT（默认 50 上限 200，超限截断＋精确总数「另有 N 行」）；报错附库中表清单与改法。 */
const SQL_READONLY_HEAD_RE = /^(select|with|show|describe|desc)\b/i;

function stripSqlHead(s) {
  let t = String(s ?? "").trimStart();
  for (;;) {
    if (t.startsWith("--")) {
      const i = t.indexOf("\n");
      t = i < 0 ? "" : t.slice(i + 1);
      continue;
    }
    if (t.startsWith("/*")) {
      const i = t.indexOf("*/");
      if (i < 0) return t;
      t = t.slice(i + 2);
      continue;
    }
    return t.trimStart();
  }
}

export async function aeQuery(run, { sql, limit } = {}) {
  const db = join(run.cwd, "analysis", "审计引擎", "ae.duckdb");
  const g = guardReadReason(db);
  if (g) return { ok: false, reason: g };
  const rowCap = cap(limit, 50, 200);
  let query = null;
  if (sql !== undefined && sql !== null && String(sql).trim() !== "") {
    const g2 = guardReadReason(String(sql)); // 同 bash 口径：SQL 串里的禁区路径（如 read_csv 指向 blind 产物）一并拦
    if (g2) return { ok: false, reason: g2 };
    const head = stripSqlHead(sql).trim().replace(/;+\s*$/, "").trim();
    if (!head) return { ok: false, reason: "sql 为空（只收单条只读语句；看表清单省略 sql 调用）" };
    if (!SQL_READONLY_HEAD_RE.test(head)) {
      return { ok: false, reason: `只收只读语句（白名单 SELECT / WITH / SHOW / DESCRIBE），收到「${head.slice(0, 40)}…」——DDL/DML（INSERT/UPDATE/DELETE/CREATE/DROP/ALTER/TRUNCATE/COPY/ATTACH 等）一律拒绝；引擎库只由 runner ingest（python scripts/ae.py ingest <文件> --table <表名>）` };
    }
    if (/;\s*\S/.test(head)) return { ok: false, reason: "只收单条语句（分号后还有内容）——多条拆开逐次调用" };
    query = head;
  }
  const PY = String.raw`
import json, sys, os
db, sql, cap = sys.argv[1], sys.argv[2], int(sys.argv[3])
def out(d):
    print(json.dumps(d, ensure_ascii=False, default=str))
try:
    import duckdb
except Exception as e:
    out({"ok": False, "reason": "duckdb 不可用：%s（ae_query 与 scripts/ae.py 同用 python 环境）" % e}); sys.exit(0)
if not os.path.exists(db):
    out({"ok": False, "reason": "引擎库不存在：%s——先 runner ingest 建库（python scripts/ae.py ingest <xlsx/csv/jsonl> --table <表名> --db analysis/审计引擎/ae.duckdb）" % db}); sys.exit(0)
try:
    con = duckdb.connect(db, read_only=True)
except Exception as e:
    out({"ok": False, "reason": "引擎库只读连接失败：%s: %s——库可能损坏或被写连接独占，稍后重试" % (type(e).__name__, str(e)[:200])}); sys.exit(0)
def tables():
    try:
        return [r[0] for r in con.execute("select table_name from duckdb_tables() order by table_name").fetchall()]
    except Exception:
        return []
if not sql:
    try:
        tbl = con.execute("select table_name, estimated_size from duckdb_tables() order by table_name").fetchall()
        colmap = {}
        for t, c in con.execute("select table_name, column_name from information_schema.columns where table_schema='main' order by table_name, ordinal_position").fetchall():
            colmap.setdefault(t, []).append(c)
        MAXT = 40
        d = {"ok": True, "mode": "list", "db": db, "tableCount": len(tbl),
             "tables": [{"table": t, "rows": e, "columns": colmap.get(t, [])[:30]} for t, e in tbl[:MAXT]]}
        if len(tbl) > MAXT:
            d["more"] = "另有 %d 张表（show tables 自查；run_* 为引擎运行单划痕表）" % (len(tbl) - MAXT)
        d["note"] = "查数据传 sql（单条 SELECT/WITH；列名含中文/括号须双引号）"
        out(d); sys.exit(0)
    except Exception as e:
        out({"ok": False, "reason": "表清单读取失败：%s: %s" % (type(e).__name__, str(e)[:200])}); sys.exit(0)
low = sql.lstrip().split(None, 1)[0].lower()
try:
    if low in ("show", "describe", "desc"):
        cur = con.execute(sql)
        cols = [x[0] for x in cur.description]
        rows = cur.fetchall()
        total, shown, truncated = len(rows), rows[:cap], len(rows) > cap
    else:
        cur = con.execute("select * from (" + sql + ") _ae_q limit " + str(cap + 1))
        cols = [x[0] for x in cur.description]
        rows = cur.fetchall()
        if len(rows) > cap:
            shown = rows[:cap]
            total = con.execute("select count(*) from (" + sql + ") _ae_c").fetchone()[0]
            truncated = True
        else:
            shown, total, truncated = rows, len(rows), False
    def cell(v):
        if v is None:
            return None
        if isinstance(v, (int, float, bool)):
            return v
        s = v if isinstance(v, str) else str(v)
        return s if len(s) <= 500 else s[:500] + "…〔另有 %d 字符〕" % (len(s) - 500)
    d = {"ok": True, "mode": "query", "columns": cols, "rowCount": total, "returned": len(shown), "truncated": truncated,
         "rows": [[cell(v) for v in row] for row in shown]}
    if truncated:
        d["more"] = "另有 %d 行" % (total - len(shown))
    out(d)
except Exception as e:
    t = tables()
    hint = ("库中现有表：" + "、".join(t[:40]) + ("（另有 %d 张）" % (len(t) - 40) if len(t) > 40 else "")) if t else "库中无表——先 ingest 建库"
    out({"ok": False, "reason": "%s: %s｜%s｜改法：表/列名用双引号（中文/带括号必须）；先不传 sql 看表清单；大结果加 LIMIT 分页" % (type(e).__name__, str(e)[:300], hint)})
`;
  const r = await spawnPyCapture("-c", [PY, db, query ?? "", String(rowCap)]);
  if (r.code !== 0) return { ok: false, reason: `ae_query 执行失败：${(r.text ?? "").slice(0, 300)}` };
  try {
    return JSON.parse((r.out ?? r.text).trim().split(/\r?\n/).pop());
  } catch {
    return { ok: false, reason: `ae_query 输出解析失败：${(r.text ?? "").slice(0, 200)}` };
  }
}
const jsonResult = (x) => ({ output: [{ type: "text", text: JSON.stringify(x, null, 1) }], ...(x?.ok === false ? { isError: true } : {}) });

/** 只读装配（含复核岗：纯读不过界；P2a 起 makeReadTools 含 read_parsed/ae_query，全岗同权） */
export const makeReadTools = (run) => [
  defineTool({
    name: "xlsx_read",
    description: "只读 Excel：不传 sheet 列出全部 sheet 及行列规模；传 sheet 读前 N 行（默认 20，上限 200）；传 range（如 A1:F50）读区域。替代手写 openpyxl 脚本。",
    parameters: Type.Object({ path: Type.String(), sheet: Type.Optional(Type.String()), maxRows: Type.Optional(Type.Number()), range: Type.Optional(Type.String()) }),
    execute: async (args, _api, c) => jsonResult(await xlsxRead({ cwd: run.cwd }, args ?? {})),
  }),
  defineTool({
    name: "search_files",
    description: "项目内检索（ripgrep，全岗统一搜索入口，替代 bash find/grep——盘级搜索会挂死被看门狗掐断）。两种模式：name=按文件名子串找文件（解决『文件在哪』）；pattern=全文检索返回 文件:行:内容。path 限项目根内子目录（默认根，越出即拒）；glob 过滤（如 *.md）；maxResults 默认 50 上限 200。",
    parameters: Type.Object({
      name: Type.Optional(Type.String()),
      pattern: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
      glob: Type.Optional(Type.String()),
      maxResults: Type.Optional(Type.Number()),
    }),
    execute: async (args, _api, c) => jsonResult(await searchFiles({ cwd: run.cwd }, args ?? {})),
  }),
  defineTool({
    name: "read_parsed",
    description: "读解析复用层——按主清单编号或路径取 extracted/ 下已解析产物（parse-once 复用：不重 OCR、不重 parse）。何时用：读某份已解析资料的正文或结构化字段（如『这份结算单里有哪些人/金额/日期』）——先 layer=l2_struct 看结构化字段，再 layer=l1_text 读正文；长文档定位章节先 layer=structure 查结构索引（标题树＋页范围＋字符区间）再定点读，不通读；跨资料找内容用 search_files。何时不用：读 Excel 底稿/清单原件用 xlsx_read（表格不走解析层）；查 ae.duckdb 结构化数据用 ae_query；查制度知识用 kb_search；公章/手写等影像核验用 render_pdf_page。参数：doc=主清单 itemId（如 M-003）或路径（extracted/<域>/l1_text/<原件名>.md 或 runner 层优先布局 extracted/l1_text/<子路径>/<原件名>.md、l2_struct 路径、原件名/原件路径均可——层自动换算）；layer=l1_text（默认：纯文本；maxChars 默认 20000、上限 200000，截断时注明另有 N 字符）｜l2_struct（结构化 JSON：schema 概览＋全文〔≤30000 字符时〕＋parser 版本摘要；JSON 损坏如实报错不静默）｜spans（span 级 score/bbox sidecar——解析层产物，兼容 spans/<名>.json 与 runner 实落 l2_struct/<名>.spans.json 双约定，落盘才有，无则如实标注）｜structure（结构索引 sidecar：通用标题树〔文本/层级/页范围/字符区间/置信度〕＋印刷目录 toc——解析层 additive 产物，旧解析件无此层如实报；导航用，OCR 误读标题带低置信度原样保留，关键处仍影像定值；节点默认回 300 条、目录 60 条，超限注明另有 N 条）；maxChars 仅 l1_text 生效。返回：单件=所请求层内容＋文件路径＋parser 摘要（parser_version/confidence 字段有才带）；多件命中（如『结算单6份』）=清单模式列全部解析件路径与各层可用性，须指名其一再读。报错都带下一步（表格原件用 xlsx_read／未解析件回提取层／未知编号先读主清单）。",
    parameters: Type.Object({
      doc: Type.String({ description: "主清单 itemId（如 M-003）或路径（解析件路径/原件名均可）" }),
      layer: Type.Optional(Type.String({ description: "解析层：l1_text（默认，正文文本）/ l2_struct（结构化 JSON）/ spans（span 级 sidecar）/ structure（结构索引：标题树＋页范围＋字符区间＋置信度＋印刷目录，长文档先查它导航再定点读正文）" })),
      maxChars: Type.Optional(Type.Number({ description: "l1_text 返回字符数（默认 20000，上限 200000）" })),
    }),
    execute: async (args) => jsonResult(await readParsed({ cwd: run.cwd }, args ?? {})),
  }),
  defineTool({
    name: "ae_query",
    description: "只读查询审计引擎库（analysis/审计引擎/ae.duckdb——与 scripts/ae.py 同库同只读连接）。何时用：查结构化数据（SELECT/WITH 查询/汇总/筛选）、复算前先探表与列（省略 sql=列全部表名+列名+行数）；SHOW TABLES / DESCRIBE 也走这里。何时不用：语义判断类核查（实质合理性/人岗匹配/造假嫌疑）不适用——引擎只做数，语义理解与归因归你；读 Excel 原件用 xlsx_read；读解析件用 read_parsed。参数：sql=单条只读语句，白名单 SELECT/WITH/SHOW/DESCRIBE（DDL/DML 一律拒——引擎库只由 runner 经 python scripts/ae.py ingest 写入）；表/列名含中文或括号必须双引号（如 select \"姓名\" from js122_full）；limit=返回行数，默认 50、上限 200——超出自动截断并注明『另有 N 行』，要更多就分页（ORDER BY＋LIMIT/OFFSET）或先聚合。返回：columns＋rows＋rowCount（单元格超 500 字符截断标注）。报错可行动：表不存在→附库中现有表清单；库不存在→提示先 ingest。",
    parameters: Type.Object({
      sql: Type.Optional(Type.String({ description: "单条只读 SQL（SELECT/WITH/SHOW/DESCRIBE）；省略则返回表清单＋列名" })),
      limit: Type.Optional(Type.Number({ description: "返回行数上限（默认 50，封顶 200）" })),
    }),
    execute: async (args) => jsonResult(await aeQuery({ cwd: run.cwd }, args ?? {})),
  }),
];

/** 渲染工具（仅非复核岗装配——复核角色写白名单不允许落盘 analysis/）；registry 实例不绑岗位，执行时按派发抬头取调用方核对写白名单 */
export const makeRenderPdfPageTool = (run, agentName) => defineTool({
  name: "render_pdf_page",
  description: "定向渲染 PDF 单页为 PNG（默认 150dpi，落 analysis/渲染取证/），用于公章/手写/字形等影像层核验；返回图片路径与该页文字层情况。原件区只读红线不变（只读原件、产物落项目内）。",
  parameters: Type.Object({ pdf: Type.String(), page: Type.Number(), dpi: Type.Optional(Type.Number()) }),
  execute: async (args, api, c) => jsonResult(await renderPdfPage({ cwd: run.cwd, agentName: agentName ?? await callingAgentName(api, c) }, args ?? {})),
});
