// 疑点素材包：每个已证实问题一套"底稿就绪"素材（提速重设计方案 2026-10-24 §5 S3/S4）
// 为什么独立成模块：试点实证——S3 只落"结论+证据引用"，底稿岗被迫把分析重跑一遍
// （单份底稿 376 次 bash 探路、627 断言构建脚本大会战）。素材包把"信息前面定好"落成
// 机器可验的硬规格：AI 只读 manifest 写叙事，detail.jsonl 全量明细由拼装脚本原样并入底稿，
// 明细搬运零 AI 参与（方案原则 1/2）。
// 与 materials-registry 的分工：那边管"项目有哪些资料、读没读"（资料清单台账）；
// 本模块管"某个疑点的成套素材齐不齐"（底稿原料闸）——两个权威，不混。
// 形态：projectRoot/materials/<issueId>/manifest.json + detail.jsonl（+ 渲染脚本产出 明细.xlsx）；
// 校验只读不写、不抛——失败返回 failures[] 列表，调用方决定停线还是报缺（fail-closed 由调用方定）。
// 边界：不做跨文件事务；revision 与 issue-package 台账的一致性由调用方对账（本模块不反向依赖）。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export const PACK_DIR = "materials";
export const MANIFEST_FILE = "manifest.json";
export const DETAIL_FILE = "detail.jsonl";

/** manifest 必填字段：缺任一项即"素材未成套"，下游不得开编（方案 §5 S3 机器闸） */
export const MANIFEST_REQUIRED = ["issueId", "programId", "revision", "facts", "evidence", "details", "trail"];

export const packDirOf = (projectRoot, issueId) => join(projectRoot, PACK_DIR, issueId);
const manifestPathOf = (projectRoot, issueId) => join(packDirOf(projectRoot, issueId), MANIFEST_FILE);
const detailPathOf = (projectRoot, issueId) => join(packDirOf(projectRoot, issueId), DETAIL_FILE);

/** 读 manifest（缺/坏返回 null，由调用方决定语义） */
export function readManifest(projectRoot, issueId) {
  const p = manifestPathOf(projectRoot, issueId);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf-8")); }
  catch { return null; }
}

export function readDetail(projectRoot, issueId) {
  const p = detailPathOf(projectRoot, issueId);
  if (!existsSync(p)) return { rows: [], invalidLines: [] };
  try { return decodeDetail(readFileSync(p, "utf-8")); }
  catch (e) { return { rows: [], invalidLines: [{ line: 0, error: e.message }] }; }
}

function decodeDetail(text) {
  const rows = [], invalidLines = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("明细必须是记录对象");
      if (row.table !== undefined && (typeof row.table !== "string" || !row.table.trim())) throw new Error("table 必须是非空表名");
      rows.push(row);
    } catch (e) { invalidLines.push({ line: i + 1, error: e.message }); }
  }
  return { rows, invalidLines };
}

/** 列集自动派生（2026-12-01 父批 redesign）：manifest.details[].columns 从 detail 实际键全集机械派生，
 *  消除「模型声明列 vs 明细实际键」分离不一致的物理可能（ISS-5/ISS-6 实案：声明冗长带单位/漏来源定位列，
 *  三次 S3 重跑 manifest 不更新）。列序＝跨行首现序（与 assemble-wp source_tables 的 columns 推导同口径），
 *  排除分组键 table。assemble-wp 列集闸保留作兜底（派生后必一致）。仅派生 columns，table/rows 仍来自回执经 validatePack 校验。 */
export function deriveColumnsByTable(detailRows) {
  const byTable = new Map();
  for (const row of detailRows ?? []) {
    const t = row?.table ?? "_default";
    let cols = byTable.get(t);
    if (!cols) { cols = []; byTable.set(t, cols); }
    for (const key of Object.keys(row)) {
      if (key !== "table" && !cols.includes(key)) cols.push(key);
    }
  }
  return byTable;
}

/** 用 detail 实际数据机械同步 manifest.details（父批 redesign 扩展）：
 *  ① 每表 columns 从实际键全集派生；② rows 同步实际行数；③ detail 有而 manifest 漏声明的表自动补登记
 *  （防黑数闸保留——validatePack 仍校验声明表全集==明细表全集、行数一致；此处补全消除模型漏声明分离）。
 *  按表名匹配；manifest 声明而明细无的表保留原条目交 validatePack 报零行（真缺数不掩盖）。 */
function syncDetailColumns(man, detailRows) {
  const byTable = deriveColumnsByTable(detailRows);
  const countByTable = new Map();
  for (const row of detailRows ?? []) {
    const t = row?.table ?? "_default";
    countByTable.set(t, (countByTable.get(t) ?? 0) + 1);
  }
  const details = Array.isArray(man.details) ? man.details : [];
  const declared = new Set(details.map((d) => d?.table));
  for (const d of details) {
    const cols = byTable.get(d?.table);
    if (cols) d.columns = [...cols];
    if (countByTable.has(d?.table)) d.rows = countByTable.get(d.table);
  }
  for (const [t, cols] of byTable.entries()) {
    if (!declared.has(t)) details.push({ table: t, rows: countByTable.get(t) ?? 0, columns: [...cols] });
  }
  man.details = details;
  return man;
}
/** evidence 规整：字符串 → {file} 对象（S3 执行岗回执常见偏差，p5-f6 实案 40/173 包）；
 *  对象缺 file 但有 path/ref 的同名映射。只规整形态，不验证存在性（validatePack 负责）。 */
export function normalizeEvidence(evidence) {
  return (evidence ?? []).map((e) => {
    if (typeof e === "string") return { file: e };
    if (e && typeof e === "object" && !e.file) {
      const file = e.path ?? e.ref;
      if (file) { const { path, ref, ...rest } = e; return { ...rest, file }; }
    }
    return e;
  });
}

/** 只写 manifest（不动 detail.jsonl）——S3 证实落素材包用：detail.jsonl 由执行岗 write 工具落盘，
 *  runner 只补 manifest 并校验（writePack 会连 detail 一起覆写，不能用它） */
export function writeManifest(projectRoot, issueId, manifest, { now } = {}) {
  const dir = packDirOf(projectRoot, issueId);
  mkdirSync(dir, { recursive: true });
  const man = { ...manifest, issueId, updatedAt: new Date(now ?? Date.now()).toISOString() };
  // 列集自动派生（父批 redesign）：从已落盘 detail.jsonl 实际键全集覆写声明列，消除声明/明细分离不一致。
  man.details = (Array.isArray(man.details) ? man.details : []).map((d) => ({ ...d }));
  syncDetailColumns(man, readDetail(projectRoot, issueId).rows);
  const tmp = join(dir, MANIFEST_FILE + ".tmp");
  writeFileSync(tmp, JSON.stringify(man, null, 1), "utf-8");
  renameSync(tmp, manifestPathOf(projectRoot, issueId));
  return { ok: true, dir };
}

/** 写素材包（manifest + detail 一起落，tmp+rename 防崩溃半写；供 S3 执行岗与 selftest 复用） */
export function writePack(projectRoot, issueId, manifest, detailRows, { now } = {}) {
  const dir = packDirOf(projectRoot, issueId);
  mkdirSync(dir, { recursive: true });
  const man = { ...manifest, issueId, updatedAt: new Date(now ?? Date.now()).toISOString() };
  // 列集自动派生（父批 redesign）：从 detailRows 实际键全集覆写声明列（与 writeManifest 同口径）。
  man.details = (Array.isArray(man.details) ? man.details : []).map((d) => ({ ...d }));
  syncDetailColumns(man, detailRows);
  const tmpM = join(dir, MANIFEST_FILE + ".tmp");
  writeFileSync(tmpM, JSON.stringify(man, null, 1), "utf-8");
  renameSync(tmpM, manifestPathOf(projectRoot, issueId));
  const tmpD = join(dir, DETAIL_FILE + ".tmp");
  writeFileSync(tmpD, detailRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
  renameSync(tmpD, detailPathOf(projectRoot, issueId));
  return { ok: true, dir };
}

/** 机器闸：素材包完备性校验。返回 { ok, failures[] }——failures 为空才允许下游开编。
 *  口径（方案 §5 S3）：manifest 必填齐、证据引用逐条可解析、明细行数与声明一致、
 *  侦查轨迹非空且每条带"读了什么→结论"（核查清单时序链的用户裁定 2026-10-24）。 */
export function validatePack(projectRoot, issueId) {
  const failures = [];
  let manifestBytes, man;
  try {
    manifestBytes = readFileSync(manifestPathOf(projectRoot, issueId));
    man = JSON.parse(manifestBytes.toString("utf-8"));
  } catch { /* 缺失、不可读与坏 JSON 均由同一 fail-closed 入口报告。 */ }
  if (!man) return { ok: false, failures: [`素材包缺失或 manifest 损坏：${PACK_DIR}/${issueId}/${MANIFEST_FILE}`] };
  for (const k of MANIFEST_REQUIRED) {
    if (man[k] === undefined || man[k] === null || man[k] === "") failures.push(`manifest 缺必填字段：${k}`);
  }
  if (failures.length) return { ok: false, failures }; // 字段都不齐，后面的校验没有意义
  const missingText = (v) => typeof v !== "string" || !v.trim() || /待补|待确认|\bTBD\b/i.test(v);
  if (missingText(man.facts) || man.facts.trim().length < 10) failures.push("facts 结论白描过短、非法或含占位内容");
  const evidence = Array.isArray(man.evidence) ? man.evidence : [];
  const details = Array.isArray(man.details) ? man.details : [];
  if (!evidence.length) failures.push("evidence 证据定位清单为空或不是数组");
  if (!details.length) failures.push("details 明细表声明为空或不是数组");
  for (const [i, ev] of evidence.entries()) {
    if (typeof ev?.file !== "string" || !ev.file.trim()) { failures.push(`evidence[${i}] 缺有效 file 字段`); continue; }
    try {
      const stat = statSync(join(projectRoot, ev.file));
      if (!stat.isFile()) failures.push(`evidence[${i}] 引用是目录或非普通文件：${ev.file}`);
      else if (!stat.size) failures.push(`evidence[${i}] 引用是零字节文件：${ev.file}`);
    } catch { failures.push(`evidence[${i}] 引用不可解析：${ev.file}`); }
  }
  let detailBytes, detail;
  try {
    detailBytes = readFileSync(detailPathOf(projectRoot, issueId));
    detail = decodeDetail(detailBytes.toString("utf-8"));
  } catch (e) { detail = { rows: [], invalidLines: [{ line: 0, error: e.message }] }; }
  const { rows: detailRows, invalidLines } = detail;
  for (const d of invalidLines) failures.push(`${DETAIL_FILE} 第 ${d.line} 行损坏：${d.error}`);
  if (details.length && detailRows.length === 0) failures.push(`${DETAIL_FILE} 缺失或全坏行（details 声明了 ${details.length} 张表）`);
  const actualByTable = new Map();
  for (const r of detailRows) {
    const t = r.table ?? "_default";
    actualByTable.set(t, (actualByTable.get(t) ?? 0) + 1);
  }
  const declaredTables = new Set();
  for (const [i, d] of details.entries()) {
    if (typeof d?.table !== "string" || !d.table.trim()) { failures.push(`details[${i}] 缺 table 名`); continue; }
    if (declaredTables.has(d.table)) failures.push(`details[${i}] 重复声明表「${d.table}」`);
    declaredTables.add(d.table);
    const actual = actualByTable.get(d.table) ?? 0;
    if (!Number.isSafeInteger(d.rows) || d.rows < 1) failures.push(`details[${i}] 表「${d.table}」缺有效正整数行数`);
    else if (d.rows !== actual) {
      failures.push(`明细表「${d.table}」行数不符：声明 ${d.rows}，实际 ${actual}（明细即全量，行数不一致=素材没落全）`);
    }
    if (actual === 0) failures.push(`明细表「${d.table}」在 ${DETAIL_FILE} 中零行`);
  }
  for (const t of actualByTable.keys()) {
    if (!declaredTables.has(t)) failures.push(`detail.jsonl 含未声明的表「${t}」（manifest.details 须逐一登记，防黑数）`);
  }
  // 明细行路径类列存在性断言（2026-11-10 引入，p5-t1 双 p 笔误实案：素材包「源件」列手敲 pp0451.pdf.md，
  // 提取层实存 p0451.pdf.md，断链照抄进底稿）——列名命中 源件/路径/来源/文件/path/file/source 且值含
  // 项目相对路径形态的逐 token 断存在性；URL 跳过。路径列须从提取登记簿机读生成，禁手敲。
  {
    const PATH_COL_RE = /(源件|路径|来源|文件|path|file|source)/i;
    const PATH_TOKEN_RE = /[^\s,，、;；"'（）()[\]]+[/\\][^\s,，、;；"'（）()[\]]+\.(?:md|pdf|xlsx?|jsonl?|csv|txt|png|jpe?g|docx?|html?)/gi;
    const bad = [];
    // 解析序：①绝对路径按原样验（存量包有引用项目外原件的合法形态）②相对路径先按项目根，
    // 不中再按 extracted/ 基目录（有列自带「相对extracted」口径，如实列名声明基址）。
    const tryResolve = (tok) => {
      const t = tok.replace(/^\.\//, "");
      const cands = /^[A-Za-z]:[/\\]|^\//.test(t) ? [t] : [join(projectRoot, t), join(projectRoot, "extracted", t)];
      for (const c of cands) { try { if (statSync(c).isFile()) return true; } catch { /* 下一候选 */ } }
      return false;
    };
    for (const [ri, row] of detailRows.entries()) {
      for (const [col, val] of Object.entries(row)) {
        if (col === "table" || col === "checkId" || !PATH_COL_RE.test(col) || typeof val !== "string") continue;
        for (const tok of val.match(PATH_TOKEN_RE) ?? []) {
          if (/^https?:/i.test(tok)) continue;
          if (!tryResolve(tok)) bad.push(`第 ${ri + 1} 行「${col}」列路径不存在：${tok.slice(0, 120)}`);
        }
      }
    }
    for (const b of bad.slice(0, 20)) failures.push(`detail.jsonl ${b}`);
    if (bad.length > 20) failures.push(`detail.jsonl 路径断链另有 ${bad.length - 20} 条（全量见调用方落盘）`);
  }
  if (!Array.isArray(man.trail) || man.trail.length === 0) failures.push("trail 侦查轨迹为空或不是数组（核查清单时序链：读了什么→结论→再读什么→结论）");
  else {
    for (const [i, s] of man.trail.entries()) {
      if (missingText(s?.read) || missingText(s?.conclusion)) failures.push(`trail[${i}] 缺有效 read/conclusion 或含占位内容（第 ${i + 1} 步链条断）`);
    }
  }
  // Identity belongs to the exact parsed bytes, not a later filesystem reread.
  const identity = failures.length ? {} : { sourceHashes: [manifestBytes, detailBytes].map((bytes) => createHash("sha256").update(bytes).digest("hex")) };
  return { ok: failures.length === 0, failures, manifest: man, detailRows, invalidLines, ...identity };
}
