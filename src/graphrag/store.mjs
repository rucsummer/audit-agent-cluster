// 存储层：不可变版本目录＋蓝绿 CURRENT 指针＋parquet 表组＋runner ingest。
// 为什么：material-pack-version 模式（写完回读校验/同内容幂等/异内容拒写）；版本 id＝输入指纹＋
// 表内容哈希（内容寻址：同输入同产出→幂等复用；模型微扰→新版本目录，不覆写旧版）；
// 引用锚内容哈希不锚图内序号。ae.duckdb 只由 runner 经 scripts/ae.py ingest 写入（单写者）。
// 边界：JSONL＝全保真事实源；parquet/duckdb＝查询视图（单元格≤500字符截断＋指针），全文走 sidecar。
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, renameSync } from "node:fs";
import { PY } from "../py-cmd.mjs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { sha256, stableStringify } from "./util.mjs";

export const STORE_SCHEMA = "graphrag-store/v1";

export function storeLayout(outRoot) {
  const root = join(outRoot, "analysis", "graphrag");
  return { root, cache: join(root, ".cache"), versions: join(root, ".versions"), current: join(root, "CURRENT") };
}

/** 输入指纹：docs 内容哈希集＋建图配置（模型/切块/质量闸/模板指纹） */
export function inputFingerprint(docs, config) {
  return sha256(stableStringify({
    docs: docs.map((d) => ({ doc_id: d.doc_id, rel_path: d.rel_path, content_hash: d.content_hash })).sort((a, b) => (a.doc_id < b.doc_id ? -1 : 1)),
    config,
  }));
}

/** 版本 id＝输入指纹＋全部内容哈希（表组＋sidecar＋manifest，内容寻址蓝绿）。
 *  为什么：简报/报告全文在 sidecar，只哈希表组会让"表同文不同"撞同一版本号→冲突；版本须覆盖全部内容。 */
export function versionIdOf(inputFp, tables, sidecar = {}, manifest = {}) {
  const contentHash = sha256(stableStringify({ tables, sidecar, manifest }));
  return `GR-${sha256(inputFp + contentHash).slice(0, 16)}`;
}

/**
 * 落版本目录（幂等）：tables/*.jsonl（全保真）＋sidecar/**＋manifest.json。
 * 已存在且逐字节一致→复用；不一致→GRAPH_VERSION_CONFLICT（不静默覆写）。
 */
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
        throw Object.assign(new Error(`版本目录已存在且内容不同：${dir}/${rel}——不静默覆写`), { code: "GRAPH_VERSION_CONFLICT" });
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
    if (readFileSync(p, "utf-8") !== text) throw Object.assign(new Error(`版本回读校验失败：${p}`), { code: "GRAPH_VERSION_VERIFY" });
  }
  return { versionId, dir, reused: false };
}

/** parquet 表组（duckdb COPY，查询视图单元格≤500截断）＋行数校验；python 本机 duckdb */
export function writeParquet(versionDir, { python = PY.cmd, pyArgs = PY.args } = {}) {
  const script = join(import.meta.dirname, "..", "..", "scripts", "graphrag-store.py");
  const r = spawnSync(python, [...pyArgs, script, "parquet", versionDir], { encoding: "utf-8", timeout: 300_000 });
  if (r.status !== 0) throw new Error(`parquet 写入失败：${(r.stderr || r.stdout || "").slice(-500)}`);
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
}

/** runner ingest：逐表经 scripts/ae.py ingest（单写者串行；引擎库只由 runner 写） */
export function ingestVersion(versionDir, dbPath, { python = PY.cmd, pyArgs = PY.args } = {}) {
  const ae = join(import.meta.dirname, "..", "..", "scripts", "ae.py");
  const tablesDir = join(versionDir, "tables");
  const written = [];
  for (const f of readdirSync(tablesDir).filter((f) => f.endsWith(".parquet")).sort()) {
    const table = `gr_${f.slice(0, -8)}`;
    const r = spawnSync(python, [...pyArgs, ae, "ingest", join(tablesDir, f), "--table", table, "--db", dbPath], { encoding: "utf-8", timeout: 300_000 });
    if (r.status !== 0) throw new Error(`ingest 失败（${table}）：${(r.stderr || r.stdout || "").slice(-500)}`);
    written.push(JSON.parse(r.stdout.trim().split("\n").at(-1)));
  }
  return written;
}

/** CURRENT 指针原子切换（蓝绿）：tmp 写→rename；读方永远看到完整旧版或完整新版 */
export function switchCurrent(outRoot, versionId, extra = {}) {
  const L = storeLayout(outRoot);
  mkdirSync(L.root, { recursive: true });
  const payload = JSON.stringify({ schema: STORE_SCHEMA, version: versionId, at: new Date().toISOString(), ...extra }, null, 1);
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
    const dir = join(L.versions, cur.version);
    if (!existsSync(join(dir, "manifest.json"))) return null;
    return { ...cur, dir };
  } catch { return null; }
}

/** 读版本表组（JSONL 全保真；查询路径用） */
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