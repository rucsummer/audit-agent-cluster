// 解析件表格化（parse-once 复用）：md 管道表/HTML 表/人员块 → 带出处的行（零模型，行不过 LLM）。
// 为什么：宽表拼装要吃结构化行；解析件（l1_text）已有表格形态，机械提取即可，不重判不重抽。
// 通用性：格式与列角色全部 spec 驱动（运行配置）；代码只认通用形态（## 标题/管道表/<table>/页标记/正则块），
//   零项目词——列名/块正则/文件 glob 都在 spec 里，换项目换资料类型照跑。
// 出处纪律：每行带 _file/_page/_section/_table/_row（行级出处，宽表 _prov 的原料；数字回源锚）。
// 边界：只读解析件；产出 jsonl 由 CLI（runner）落盘＋ingest。HTML rowspan>1 不做跨行展开（诚实局限，spec 选表规避）。
import { readFileSync } from "node:fs";
import { normPeriod, normPeriodRange } from "./wide.mjs";

const decodeEntities = (s) => s.replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const stripTags = (s) => decodeEntities(s.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();

/** 管道表：## 标题分节（期间从标题归一）；首行表头；分隔行跳过。 */
export function extractPipe(text, spec = {}) {
  const rows = [];
  const sections = [];
  let cur = { title: null, lines: [] };
  for (const line of text.split(/\r?\n/)) {
    const h = line.match(/^##\s+(.+?)\s*$/) || line.match(/^<!--\s*sheet[:]\s*(.+?)\s*-->$/);
    if (h) { sections.push(cur); cur = { title: h[1], lines: [] }; continue; }
    cur.lines.push(line);
  }
  sections.push(cur);
  for (const sec of sections) {
    const tableLines = sec.lines.filter((l) => l.trim().startsWith("|") && l.trim().endsWith("|"));
    if (!tableLines.length) continue;
    const cells = tableLines.map((l) => l.trim().slice(1, -1).split("|").map((c) => c.trim()));
    const body = cells.filter((cs) => !cs.every((c) => /^:?-{2,}:?$/.test(c)));
    if (!body.length) continue;
    const header = body[0];
    const period = spec.period?.from === "constant" ? normPeriod(spec.period.value) : normPeriod(sec.title);
    body.slice(1).forEach((cs, i) => {
      const row = { _section: sec.title ?? "", _period: period, _row: i + 1 };
      header.forEach((h, j) => { row[h || `c${j}`] = cs[j] ?? null; });
      rows.push(row);
    });
  }
  return rows;
}

/** HTML 表：<table> 块按 spec 选择（table_index 或 header_contains）；colspan 展开为重复单元格；页标记出处。 */
export function extractHtml(text, spec = {}) {
  const rows = [];
  // 页标记位置索引（出处）
  const pages = [];
  const pageRe = /<!--\s*page\s+(\d+)\s*-->/g;
  let pm;
  while ((pm = pageRe.exec(text))) pages.push({ at: pm.index, page: Number(pm[1]) });
  const pageAt = (pos) => { let p = null; for (const x of pages) { if (x.at <= pos) p = x.page; else break; } return p; };
  const tableRe = /<table[^>]*>([\s\S]*?)<\/table>/g;
  let tm, ti = 0;
  while ((tm = tableRe.exec(text))) {
    const inner = tm[1];
    const trs = [...inner.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => m[1]);
    const grid = trs.map((tr) => {
      const cells = [];
      for (const cm of tr.matchAll(/<t[dh]([^>]*)>([\s\S]*?)<\/t[dh]>/g)) {
        const colspan = Number((cm[1].match(/colspan\s*=\s*"?(\d+)/) ?? [])[1] ?? 1);
        const val = stripTags(cm[2]);
        for (let k = 0; k < Math.max(1, colspan); k++) cells.push(val);
      }
      return cells;
    });
    const headerRaw = grid[0] ?? [];
    // 列角色映射（认列判断物化进 spec：OCR 表头变体→规范列名；首个命中 pattern 生效）
    const header = headerRaw.map((h) => {
      for (const m of spec.header_map ?? []) if (new RegExp(m.pattern).test(h)) return m.as;
      return h;
    });
    const selected = spec.table_index != null ? ti === spec.table_index
      : spec.header_contains ? spec.header_contains.every((h) => header.some((c) => c.includes(h)))
      : true;
    if (selected && grid.length > 1) {
      let period = null, rawPeriod = null;
      if (spec.period?.from === "constant") rawPeriod = spec.period.value;
      else if (spec.period?.from === "preceding") {
        // 全文前缀最近一次匹配（多月文件：各数据表前有自己的信息表「结算期间：…」，信息在表内不在表间隙）
        const before = text.slice(0, tm.index);
        const all = [...before.matchAll(new RegExp(spec.period.pattern, "g"))];
        if (all.length) rawPeriod = all.at(-1)[0];
      }
      if (rawPeriod != null) {
        period = normPeriod(rawPeriod);
        if (spec.period?.range) {
          const r = normPeriodRange(rawPeriod);
          if (r) { period = r.start; }
        }
      }
      const rangeInfo = spec.period?.range && rawPeriod != null ? normPeriodRange(rawPeriod) : null;
      grid.slice(1).forEach((cs, i) => {
        const row = { _table: ti, _page: pageAt(tm.index), _row: i + 1, _period: period };
        if (rangeInfo) { row._period_start = rangeInfo.start; row._period_end = rangeInfo.end; row._period_label = rangeInfo.label; }
        header.forEach((h, j) => { row[h || `c${j}`] = cs[j] ?? null; });
        const filters = spec.row_filter ? (Array.isArray(spec.row_filter) ? spec.row_filter : [spec.row_filter]) : [];
        if (filters.some((f) => !new RegExp(f.pattern).test(String(row[f.column] ?? "")))) return;
        rows.push(row);
      });
    }
    ti++;
  }
  return rows;
}

/** 人员块（参保证明类）：block_start 正则（命名组→列）切块；fields 首匹配；multi 全匹配并列。正则全在 spec。 */
export function extractBlocks(text, spec = {}) {
  if (!spec.block_start) throw new Error("blocks 格式须给 block_start 正则（spec）");
  const re = new RegExp(spec.block_start, "g");
  const starts = [...text.matchAll(re)];
  const rows = [];
  starts.forEach((m, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].index : text.length;
    const block = text.slice(m.index, end);
    const row = { _block: i + 1, ...(m.groups ?? {}) };
    for (const f of spec.fields ?? []) {
      const fm = block.match(new RegExp(f.pattern));
      row[f.as] = fm ? (fm.groups?.value ?? fm[1] ?? fm[0]) : null;
    }
    for (const f of spec.multi ?? []) {
      const all = [...block.matchAll(new RegExp(f.pattern, "g"))].map((x) => x.groups?.value ?? x[1] ?? x[0]);
      row[f.as] = all.length ? [...new Set(all)].join("；") : null;
    }
    rows.push(row);
  });
  return rows;
}

/** 驱动：specs=[{name, file, format: pipe|html|blocks, period?, …}]；root 为解析件根（只读）。
 *  返回 Map(name→rows)；每行补 _file（相对路径）。 */
export function tabularize(specs, { root }) {
  const out = new Map();
  for (const spec of specs) {
    const abs = spec.file.startsWith("/") || /^[A-Za-z]:/.test(spec.file) ? spec.file : `${root}/${spec.file}`;
    const text = readFileSync(abs, "utf-8");
    const rows = spec.format === "html" ? extractHtml(text, spec)
      : spec.format === "blocks" ? extractBlocks(text, spec)
      : extractPipe(text, spec);
    for (const r of rows) r._file = spec.file;
    // 文件名要素（合同类散文件：文件名含人名等要素；正则全在 spec，通用机制）
    if (spec.filename_fields) {
      const base = spec.file.split(/[\\/]/).pop();
      for (const r of rows) for (const f of spec.filename_fields) {
        const m = base.match(new RegExp(f.pattern));
        r[f.as] = m ? (m.groups?.value ?? m[1] ?? m[0]) : null;
      }
    }
    // 期间列：spec.period.from=column 时从行内列归一（覆盖 _period）
    if (spec.period?.from === "column") for (const r of rows) r._period = normPeriod(r[spec.period.column]);
    out.set(spec.name, rows);
  }
  return out;
}