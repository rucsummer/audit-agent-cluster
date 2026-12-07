// 物化层存储：不可变版本目录＋蓝绿 CURRENT 指针＋冻结词典＋runner ingest。
// 为什么：照抄 graphrag/store.mjs 模式（material-pack-version 纪律：写完回读校验/同内容幂等/异内容拒写）；
// 版本 id＝输入指纹＋内容哈希（内容寻址：同输入同产出→幂等复用；判断变更→新版本目录，不覆写旧版）。
// 边界：JSONL＝全保真事实源；parquet/duckdb＝查询视图（单元格≤500字符截断＋指针，全文走 JSONL/sidecar）。
// ae.duckdb 只由 runner 经 scripts/ae.py ingest 写入（单写者）；agent 全部只读（立项方案 P3）。
// 词典＝语义判断只付一次（P5 过闸才入缓存）：人工裁决确认后 append-only 冻结，重跑身份映射直接应用。
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync, appendFileSync } from "node:fs";
import { PY } from "../py-cmd.mjs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { sha256, stableStringify } from "../graphrag/util.mjs";

export const STORE_SCHEMA = "materialize-store/v1";
export const DICT_SCHEMA = "materialize-dict/v1";

export function storeLayout(outRoot) {
  const root = join(outRoot, "analysis", "materialize");
  return {
    root,
    versions: join(root, ".versions"),
    current: join(root, "CURRENT"),
    dictionary: join(root, "dictionary.jsonl"),
    cards: join(root, "cards"),
    interviews: join(root, "interviews"),
    builds: join(root, "builds"),
  };
}

/** 版本 id＝输入指纹＋全部内容哈希（表组＋sidecar＋manifest，内容寻址蓝绿；覆盖 sidecar 防"表同文不同"撞号） */
export function versionIdOf(inputFp, tables, sidecar = {}, manifest = {}) {
  const contentHash = sha256(stableStringify({ tables, sidecar, manifest }));
  return `MT-${sha256(inputFp + contentHash).slice(0, 16)}`;
}

/** 落版本目录（幂等）：tables/*.jsonl（全保真）＋sidecar/**＋manifest.json。
 *  已存在且逐字节一致→复用；不一致→MATERIALIZE_VERSION_CONFLICT（不静默覆写）。 */
export function prepareVersion(outRoot, versionId, { tables, sidecar = {}, manifest }) {
  const L = storeLayout(outRoot);
  const dir = join(L.versions, versionId);
  const files = new Map();
  for (const [name, rows] of Object.entries(tables)) {
    files.set(join("tables", `${name}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
  }
  for (const [rel, content] of Object.entries(sidecar)) files.set(join("sidecar", rel), content);
  files.set("manifest.json", JSON.stringify({ schema: STORE_SCHEMA, version: versionId, ...manifest }, null, 1));
  if (existsSync(dir)) {
    for (const [rel, text] of files) {
      const p = join(dir, rel);
      if (!existsSync(p) || readFileSync(p, "utf-8") !== text) {
        throw Object.assign(new Error(`版本目录已存在且内容不同：${dir}/${rel}——不静默覆写`), { code: "MATERIALIZE_VERSION_CONFLICT" });
      }
    }
    return { versionId, dir, reused: true };
  }
  for (const [rel, text] of files) {
    const p = join(dir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    const tmp = p + ".tmp";
    writeFileSync(tmp, text, "utf-8");
    renameSync(tmp, p);
    if (readFileSync(p, "utf-8") !== text) throw Object.assign(new Error(`版本回读校验失败：${p}`), { code: "MATERIALIZE_VERSION_VERIFY" });
  }
  return { versionId, dir, reused: false };
}

/** parquet 表组：复用 graphrag-store.py（通用 jsonl→parquet，单元格≤500截断＋行数回读校验） */
export function writeParquet(versionDir, { python = PY.cmd, pyArgs = PY.args } = {}) {
  const script = join(import.meta.dirname, "..", "..", "scripts", "graphrag-store.py");
  const r = spawnSync(python, [...pyArgs, script, "parquet", versionDir], { encoding: "utf-8", timeout: 300_000 });
  if (r.status !== 0) throw new Error(`parquet 写入失败：${(r.stderr || r.stdout || "").slice(-500)}`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
}

/** runner ingest：逐表经 scripts/ae.py ingest（单写者串行；mt_ 前缀；引擎库只由 runner 写） */
export function ingestTables(versionDir, dbPath, { python = PY.cmd, pyArgs = PY.args, prefix = "mt_" } = {}) {
  const ae = join(import.meta.dirname, "..", "..", "scripts", "ae.py");
  const tablesDir = join(versionDir, "tables");
  const written = [];
  for (const f of readdirSync(tablesDir).filter((f) => f.endsWith(".parquet")).sort()) {
    const table = `${prefix}${f.slice(0, -8)}`;
    const r = spawnSync(python, [...pyArgs, ae, "ingest", join(tablesDir, f), "--table", table, "--db", dbPath], { encoding: "utf-8", timeout: 300_000 });
    if (r.status !== 0) throw new Error(`ingest 失败（${table}）：${(r.stderr || r.stdout || "").slice(-500)}`);
    written.push(JSON.parse(r.stdout.trim().split("\n").at(-1)));
  }
  return written;
}

/** CURRENT 指针原子切换（蓝绿）：物化层多件并存→指针是 {identity, wide:{qid:ver}, cards:[…]} 映射。
 *  tmp 写→rename；读方永远看到完整旧版或完整新版。 */
export function switchCurrent(outRoot, patch) {
  const L = storeLayout(outRoot);
  mkdirSync(L.root, { recursive: true });
  const prev = readCurrent(outRoot) ?? {};
  delete prev.identityDir; delete prev.wideDirs; // 派生键不落指针（读时重算）
  const next = { ...prev, ...patch, wide: { ...(prev.wide ?? {}), ...(patch.wide ?? {}) } };
  const payload = JSON.stringify({ schema: STORE_SCHEMA, ...next, at: new Date().toISOString() }, null, 1);
  const tmp = L.current + ".tmp";
  writeFileSync(tmp, payload, "utf-8");
  renameSync(tmp, L.current);
  return JSON.parse(payload);
}

export function readCurrent(outRoot) {
  const L = storeLayout(outRoot);
  if (!existsSync(L.current)) return null;
  try {
    const cur = JSON.parse(readFileSync(L.current, "utf-8"));
    const out = { ...cur };
    if (cur.identity) out.identityDir = join(L.versions, cur.identity);
    if (cur.wide) out.wideDirs = Object.fromEntries(Object.entries(cur.wide).map(([q, v]) => [q, join(L.versions, v)]));
    return out;
  } catch { return null; }
}

/** 读版本表组（JSONL 全保真；重放/追溯路径用） */
export function loadTables(versionDir) {
  const dir = join(versionDir, "tables");
  const tables = {};
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
    const text = readFileSync(join(dir, f), "utf-8").trim();
    tables[f.slice(0, -6)] = text ? text.split("\n").map((l) => JSON.parse(l)) : [];
  }
  return tables;
}

export function readSidecar(versionDir, rel) {
  const p = join(versionDir, "sidecar", rel);
  return existsSync(p) ? readFileSync(p, "utf-8") : null;
}

// ── 冻结词典（语义判断只付一次；append-only，人工裁决才入）──

export function readDictionary(outRoot) {
  const L = storeLayout(outRoot);
  if (!existsSync(L.dictionary)) return [];
  const out = [];
  for (const line of readFileSync(L.dictionary, "utf-8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 坏行跳过（崩溃半写残留） */ }
  }
  return out;
}

/** 人工裁决入词典（P5 过闸才入缓存）。守卫：by 必填（人）；verdict∈same/diff；keys≥2（same）或＝2（diff）。
 *  幂等：同内容（键集+verdict+canonical）已存在→复用不重复 append。返回 {ok, entry, reused}。 */
export function appendAdjudication(outRoot, { keys, verdict, canonical_name = null, by, basis = "", at = null }) {
  if (!by || !String(by).trim()) return { ok: false, reason: "裁决必须署名（by）——语义判断冻结归人，AI 不得自裁" };
  if (!["same", "diff"].includes(verdict)) return { ok: false, reason: `verdict 须 same/diff，收到 ${verdict}` };
  const ks = [...new Set((keys ?? []).map(String))].sort();
  if (verdict === "same" && ks.length < 2) return { ok: false, reason: "same 裁决须≥2 个键" };
  if (verdict === "diff" && ks.length !== 2) return { ok: false, reason: "diff 裁决须恰 2 个键（永不合并登记）" };
  const entry = {
    schema: DICT_SCHEMA, keys: ks, verdict, canonical_name,
    by: String(by).trim(), basis: String(basis ?? ""), at: at ?? new Date().toISOString(),
    entry_id: `ADJ-${sha256(stableStringify({ keys: ks, verdict, canonical_name })).slice(0, 12)}`,
  };
  const existing = readDictionary(outRoot);
  const dup = existing.find((e) => e.entry_id === entry.entry_id);
  if (dup) return { ok: true, entry: dup, reused: true };
  const L = storeLayout(outRoot);
  mkdirSync(L.root, { recursive: true });
  appendFileSync(L.dictionary, JSON.stringify(entry) + "\n", "utf-8");
  return { ok: true, entry, reused: false };
}

/** 词典指纹（进身份映射输入指纹：词典变→新版本，判断可重放） */
export function dictionaryFingerprint(entries) {
  return sha256(stableStringify(entries.map((e) => ({ keys: e.keys, verdict: e.verdict, canonical_name: e.canonical_name }))));
}