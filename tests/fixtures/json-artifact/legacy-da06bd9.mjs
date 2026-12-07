// C7 截断根因（完成契约根治第二批，docs/sop/完成契约根治_实施方案_20261125.md）：
// merge 类大 JSON 产物（programs.json/units.json）改工具侧分块 append＋原子 compose——
// agent 每次只 write 一个小块（单次输出不超窗），工具把块合成整件，从源头消除"单次大 write 被截断"
// （M-08 merge -r1 实案：单次输出过长被截断，两件均未落盘）。照 xlsx_workpaper 的 spec 代写模式：
// agent 给内容块，工具负责落盘与校验。既有 S3 ADAPT 拆半环不动（那是执行单元回执的事后自适应）。
//
// 用法（agent bash 直调，零依赖）：
//   node tools/json-artifact.mjs append  --store <块目录> --chunk <块文件.json> [--array-key <键>]
//   node tools/json-artifact.mjs compose --store <块目录> --out <目标.json> --array-key <键> --id-key <键> [--report <清单.json>]
//
// 契约：
// - 块＝JSON 对象：数组段（--array-key，如 programs/units）＋可选顶层键（如 project_meta，放首块）。
// - append：块先过 JSON 解析/形状校验才入储；储内块按 0001.json… 编号，原子落盘（tmp＋fsync＋rename），不覆盖旧块。
// - compose：按块名序合并；数组段拼接、条目须带 --id-key 且全件唯一（重复 id 拒收）；
//   非数组顶层键同键异值拒收（不静默覆盖）；坏块/空数组/空储一律拒收。
// - 原子合成：同目录临时文件写全量→fsync→rename；任何失败旧 out 逐字节不动。
// - stdout 有界：单行 JSON 回执；错误明细取样 5 条＋「另有 N 条」；全量块清单落 --report。
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, renameSync, unlinkSync, openSync, fsyncSync, closeSync, statSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { createHash } from "node:crypto";

const CHUNK_RE = /^\d{4}\.json$/;
const SAMPLE = 5;

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const need = (argv, k) => { const v = arg(argv, k); if (!v) throw new Error(`缺 --${k}`); return v; };
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const bounded = (items) => `${items.slice(0, SAMPLE).join("；")}${items.length > SAMPLE ? `（另有 ${items.length - SAMPLE} 条）` : ""}`;

/** 原子写：同目录 tmp→fsync→rename（Windows 同卷 rename 覆盖即原子替换）；失败清 tmp，旧件不动。 */
function atomicWrite(abs, bytes) {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = join(dirname(abs), `.${basename(abs)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    writeFileSync(tmp, bytes);
    const fd = openSync(tmp, "r+"); // Windows：fsync 须可写句柄（"r" 会 EPERM）
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(tmp, abs);
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* 清理失败不掩盖主错 */ }
    throw e;
  }
}

const emit = (obj) => { process.stdout.write(JSON.stringify(obj) + "\n"); };
const fail = (op, code, reason) => { emit({ ok: false, op, code, reason: String(reason).slice(0, 600) }); process.exitCode = 1; };

function readChunk(abs) {
  let raw;
  try { raw = readFileSync(abs, "utf-8"); } catch (e) { throw new Error(`块文件读不到：${abs}（${e.message}）`); }
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, "")); } catch (e) { throw new Error(`块不是合法 JSON：${basename(abs)}（${String(e.message).slice(0, 80)}）`); }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error(`块须为 JSON 对象（顶层键＋数组段）：${basename(abs)}`);
  return { obj, bytes: Buffer.byteLength(raw, "utf-8") };
}

function append(argv) {
  const store = resolve(need(argv, "store"));
  const chunkAbs = resolve(need(argv, "chunk"));
  const arrayKey = arg(argv, "array-key");
  const { obj, bytes } = readChunk(chunkAbs);
  if (arrayKey && obj[arrayKey] !== undefined && !Array.isArray(obj[arrayKey]))
    throw new Error(`块内 ${arrayKey} 须为数组：${basename(chunkAbs)}`);
  mkdirSync(store, { recursive: true });
  const nums = readdirSync(store).filter((n) => CHUNK_RE.test(n)).map((n) => Number(n.slice(0, 4)));
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  if (next > 9999) throw new Error(`块目录已满（>9999 块）：${store}`);
  const name = `${String(next).padStart(4, "0")}.json`;
  atomicWrite(join(store, name), readFileSync(chunkAbs));
  emit({ ok: true, op: "append", store, chunk: name, bytes });
}

function compose(argv) {
  const store = resolve(need(argv, "store"));
  const out = resolve(need(argv, "out"));
  const arrayKey = need(argv, "array-key");
  const idKey = need(argv, "id-key");
  const report = arg(argv, "report");
  if (out === store || out.startsWith(store + "\\") || out.startsWith(store + "/"))
    throw new Error(`目标件不得落在块目录内（会被下一轮当块读入）：${out}`);
  if (!existsSync(store) || !statSync(store).isDirectory()) throw new Error(`块目录不在盘：${store}`);
  const entries = readdirSync(store).sort();
  const stray = entries.filter((n) => !CHUNK_RE.test(n));
  if (stray.length) throw new Error(`块目录含非块文件（只收 NNNN.json）：${bounded(stray)}`);
  const names = entries.filter((n) => CHUNK_RE.test(n));
  if (!names.length) throw new Error(`块目录为空（先 append 入块）：${store}`);

  const merged = {};
  const items = [];
  const manifest = [];
  const bad = [];
  for (const name of names) {
    const abs = join(store, name);
    let obj, raw;
    try { raw = readFileSync(abs, "utf-8"); obj = JSON.parse(raw.replace(/^\uFEFF/, "")); }
    catch (e) { bad.push(`${name} 不是合法 JSON（${String(e.message).slice(0, 60)}）`); continue; }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) { bad.push(`${name} 须为 JSON 对象`); continue; }
    const part = obj[arrayKey];
    if (part !== undefined && !Array.isArray(part)) { bad.push(`${name} 的 ${arrayKey} 须为数组`); continue; }
    for (const [k, v] of Object.entries(obj)) {
      if (k === arrayKey) continue;
      if (k in merged && JSON.stringify(merged[k]) !== JSON.stringify(v)) bad.push(`${name} 顶层键 ${k} 与先前块异值（不静默覆盖）`);
      else merged[k] = v;
    }
    const list = Array.isArray(part) ? part : [];
    manifest.push({ file: name, sha256: sha256(Buffer.from(raw, "utf-8")), count: list.length });
    items.push(...list);
  }
  if (bad.length) throw new Error(`块校验未过（旧件不动）：${bounded(bad)}`);
  const ids = new Map();
  const dup = [];
  for (const it of items) {
    const id = it && typeof it === "object" ? it[idKey] : undefined;
    if (id === undefined || id === null || String(id) === "") { dup.push(`条目缺 ${idKey}`); continue; }
    if (ids.has(String(id))) dup.push(`重复 ${idKey}=${id}`);
    else ids.set(String(id), true);
  }
  if (dup.length) throw new Error(`条目 ${idKey} 校验未过（旧件不动）：${bounded(dup)}`);
  if (!items.length) throw new Error(`合成结果为空（${arrayKey} 无条目）——不以空件交差`);

  const doc = { ...merged, [arrayKey]: items };
  const bytes = Buffer.from(JSON.stringify(doc, null, 2) + "\n", "utf-8");
  atomicWrite(out, bytes);
  const receipt = { ok: true, op: "compose", out, arrayKey, count: items.length, chunks: names.length, sha256: sha256(bytes) };
  if (report) atomicWrite(resolve(report), Buffer.from(JSON.stringify({ ...receipt, manifest }, null, 2) + "\n", "utf-8"));
  emit(receipt);
}

const argv = process.argv.slice(2);
const op = argv[0];
try {
  if (op === "append") append(argv);
  else if (op === "compose") compose(argv);
  else { fail(op ?? "?", "USAGE", "用法：json-artifact.mjs append --store <块目录> --chunk <块.json> [--array-key 键] | compose --store <块目录> --out <目标.json> --array-key 键 --id-key 键 [--report 清单.json]"); }
} catch (e) {
  fail(op, "REFUSED", e.message);
}
