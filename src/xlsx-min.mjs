// 最小 xlsx 写出＋openpyxl 回读（单源共享模块）。
// 从 scripts/render-materials-xlsx.mjs 抽出（2026-11-29 人读化批），供资料清单/问题清单等人读 Excel 渲染器共用，禁另造旁路。
// stored ZIP（不压缩，CRC32 自检；条目名均 ASCII，中文全在数据里）＋ inlineStr，Excel/WPS/openpyxl 均可开。
// 回读走 python + openpyxl（spawnPyCapture 同口径）；SpreadsheetML 2003 不支持 openpyxl 回读，弃。
import { spawnPyCapture } from "./py-spawn.mjs";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

export const xmlEsc = (s) => String(s).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const colLetter = (i) => { let s = ""; i += 1; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };
const dispLen = (s) => { let w = 0; for (const ch of String(s)) w += ch.codePointAt(0) > 0x2e80 ? 2 : 1; return w; };

export function sheetXml({ headers, rows, widths }) {
  const nCols = headers.length;
  const nRows = rows.length + 1;
  const ref = `A1:${colLetter(nCols - 1)}${nRows}`;
  const cell = (r, cIdx, v, bold) => {
    const addr = `${colLetter(cIdx)}${r}`;
    if (v === null || v === undefined || v === "") return `<c r="${addr}"/>`;  // 空值也占位（不占位列错位）
    if (typeof v === "number") return `<c r="${addr}"${bold ? ' s="1"' : ""}><v>${v}</v></c>`;
    return `<c r="${addr}" t="inlineStr"${bold ? ' s="1"' : ""}><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`;
  };
  const rowXml = (r, vals, bold) =>
    `<row r="${r}">${vals.map((v, i) => cell(r, i, v, bold)).join("")}</row>`;
  const cols = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
    + `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
    + `<dimension ref="${ref}"/>`
    + `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    + `<sheetFormatPr defaultRowHeight="14"/><cols>${cols}</cols><sheetData>`
    + rowXml(1, headers, true) + rows.map((vals, i) => rowXml(i + 2, vals, false)).join("")
    + `</sheetData><autoFilter ref="${ref}"/></worksheet>`;
}

export function autoWidths(headers, rows) {
  return headers.map((h, i) => {
    let w = dispLen(h);
    for (const row of rows) w = Math.max(w, dispLen(row[i] ?? ""));
    return Math.min(Math.max(w + 2, 8), 50); // 列宽封顶 50：摘要类长列不靠宽列硬撑，能看即可
  });
}

export function buildXlsx(parts) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, xml] of parts) {
    const data = Buffer.from(xml, "utf-8");
    const crc = crc32(data);
    const nameBuf = Buffer.from(name, "ascii");
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6); lh.writeUInt16LE(0, 8);
    lh.writeUInt16LE(0, 10); lh.writeUInt16LE(0x21, 12); // mod time/date 固定值即可（无解压语义）
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26); lh.writeUInt16LE(0, 28);
    chunks.push(lh, nameBuf, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10); cd.writeUInt16LE(0, 12); cd.writeUInt16LE(0x21, 14);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
    offset += lh.length + nameBuf.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(parts.length, 8); eocd.writeUInt16LE(parts.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

// 多 sheet 包结构：Override/sheets/rels 按表数动态生成
const contentTypes = (n) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
  + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
  + `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`
  + `<Default Extension="xml" ContentType="application/xml"/>`
  + `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`
  + Array.from({ length: n }, (_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")
  + `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`;
const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
  + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
  + `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
const workbookXml = (names) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
  + `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`
  + `<sheets>${names.map((nm, i) => `<sheet name="${xmlEsc(nm)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`;
const workbookRels = (n) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
  + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
  + Array.from({ length: n }, (_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")
  + `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`
  + `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">`
  + `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>`
  + `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>`
  + `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>`
  + `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>`
  + `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>`;

/** 由 tables=[{name,headers,rows}] 组装完整 xlsx 字节（自动列宽）。 */
export function tablesToXlsx(tables) {
  const parts = [
    ["[Content_Types].xml", contentTypes(tables.length)],
    ["_rels/.rels", RELS],
    ["xl/workbook.xml", workbookXml(tables.map((t) => t.name))],
    ["xl/_rels/workbook.xml.rels", workbookRels(tables.length)],
    ["xl/styles.xml", STYLES],
    ...tables.map((t, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml({ ...t, widths: autoWidths(t.headers, t.rows) })]),
  ];
  return buildXlsx(parts);
}

// ── openpyxl 回读（spawnPyCapture 同口径；-c 内联代码，xlsx 路径走 argv）──
const DUMP_PY = [
  "import sys, json, openpyxl",
  "wb = openpyxl.load_workbook(sys.argv[1], read_only=True)",
  "out = {}",
  "for name in wb.sheetnames:",
  "    ws = wb[name]",
  "    out[name] = [[('' if c is None else str(c)) for c in row] for row in ws.iter_rows(values_only=True)]",
  // ensure_ascii=True：Windows 管道 stdout 是 GBK 代码页，中文直出必乱码；\\uXXXX 转义由 node 侧 JSON.parse 还原
  "print('JSON:' + json.dumps(out, ensure_ascii=True))",
].join("\n");

export async function dumpXlsx(xlsxPath) {
  const r = await spawnPyCapture("-c", [DUMP_PY, xlsxPath], { timeoutMs: 10 * 60 * 1000 }); // A1：回读期限——挂住不当通过
  if (r.code !== 0) throw new Error(`openpyxl 回读失败（rc=${r.code}）：${r.text.slice(-300)}`);
  const line = r.text.split(/\r?\n/).find((l) => l.startsWith("JSON:"));
  if (!line) throw new Error(`openpyxl 回读无 JSON 行：${r.text.slice(-300)}`);
  return { sheets: JSON.parse(line.slice(5)) };
}

/** 机读闸：回读比对 sheet 集/表头/逐格值——不一致即抛错（fail-closed，交付件不许带漂移出厂）。 */
export function assertGridMatch(tables, sheets) {
  const errs = [];
  for (const { name, headers, rows } of tables) {
    const got = sheets[name];
    if (!got) { errs.push(`缺 sheet ${name}`); continue; }
    if (got.length !== rows.length + 1) { errs.push(`${name} 行数不符：回读 ${got.length - 1} 行，视图 ${rows.length} 行`); continue; }
    if (JSON.stringify(got[0]) !== JSON.stringify(headers)) { errs.push(`${name} 表头不符：${JSON.stringify(got[0])}`); continue; }
    for (let i = 0; i < rows.length; i++) {
      if (JSON.stringify(got[i + 1]) !== JSON.stringify(rows[i].map((v) => String(v ?? "")))) {
        errs.push(`${name} 第 ${i + 2} 行与源不一致：${JSON.stringify(got[i + 1])} != ${JSON.stringify(rows[i])}`);
        break;
      }
    }
  }
  const extra = Object.keys(sheets).filter((n) => !tables.some((t) => t.name === n));
  if (extra.length) errs.push(`多余 sheet：${extra.join("、")}`);
  return errs;
}