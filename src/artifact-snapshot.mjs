// 出厂件快照与上游输入绑定（C01/V3；方案 §3.4/§3.5/§5）：人审批准的对象不只是"文件名存在"，
// 而是 出厂件字节（artifacts）＋源稿版本（sourceRevision）＋上游输入集合摘要（inputSetHash）三元组。
// 批准前复核 assertSnapshotCurrent：文件或上游任一侧变化，旧批准即失效（fail-closed，不自动补新 hash）。
// 失效模式边界：快照只管"同一版"对账，不管内容对错；内容机检归各段闸（如 S2 的 Office 机检）。
import { readFileSync, existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { createHash } from "node:crypto";

const sha256hex = (buf) => createHash("sha256").update(buf).digest("hex");

const err = (code, msg, extra = {}) => Object.assign(new Error(`${code}：${msg}`), { code, ...extra });

/** 递归按对象键排序的稳定序列化：同一输入集合与键序无关得到同一摘要（数组保序，调用方先排序）。 */
export function canonicalJSON(v) {
  if (v === undefined) return null; // 不入串：调用方不得把 undefined 当合法字段值
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => canonicalJSON(x) ?? "null").join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJSON(v[k]) ?? "null"}`).join(",")}}`;
}

/** 归一为项目内规范相对路径（正斜杠）；项目外/逃逸路径拒收。 */
function normRel(projectRoot, file) {
  if (!file || typeof file !== "string") throw err("ARTIFACT_PATH", "文件路径为空或非法");
  const root = resolve(projectRoot);
  const abs = resolve(root, file); // 相对根解析；绝对路径落根内也接受并归一
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw err("ARTIFACT_PATH_OUTSIDE", `快照只接受项目内规范路径：${file}`, { file });
  }
  return abs.slice(root.length + 1).split(sep).join("/");
}

/**
 * 捕获出厂件快照。
 * @param files 项目内相对（或根内绝对）路径；0 文件/重复（归一后）/缺件/空文件一律拒收。
 * @param sourceRevision 源稿业务版本（如统稿内容指纹）。
 * @param inputBindings 上游输入集合（S2 传方案/程序/资料基线，S5 传 reportInputs）；省略 = 不带上游摘要。
 * @returns { sourceRevision, inputSetHash, artifacts:[{file,sha256,bytes}]（按 file 排序）, snapshotHash }
 */
export async function captureArtifactSnapshot({ projectRoot, files, sourceRevision, inputBindings } = {}) {
  if (!Array.isArray(files) || files.length === 0) throw err("ARTIFACT_FILES_EMPTY", "快照文件集为空——无批准对象，不产出快照");
  const byRel = new Map();
  for (const f of files) {
    const rel = normRel(projectRoot, f);
    if (byRel.has(rel)) throw err("ARTIFACT_FILE_DUPLICATE", `归一后重复的文件：${rel}`, { file: rel });
    const abs = resolve(projectRoot, rel);
    if (!existsSync(abs)) throw err("ARTIFACT_MISSING", `快照文件缺失：${rel}`, { file: rel });
    const buf = readFileSync(abs);
    if (buf.length === 0) throw err("ARTIFACT_EMPTY_FILE", `快照文件为空（0 字节不算出厂件）：${rel}`, { file: rel });
    byRel.set(rel, { file: rel, sha256: sha256hex(buf), bytes: buf.length });
  }
  const artifacts = [...byRel.values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const inputSetHash = inputBindings === undefined ? null : sha256hex(canonicalJSON(inputBindings));
  const snapshotHash = sha256hex(canonicalJSON({ artifacts, inputSetHash, sourceRevision: sourceRevision ?? null }));
  return { sourceRevision: sourceRevision ?? null, inputSetHash, artifacts, snapshotHash };
}

/**
 * 批准/发布前复核：快照仍代表当前文件与当前上游集合才放行。
 * 快照带了 inputSetHash 时，调用方必须传 currentInputBindings 复核——无法证明上游未变即 fail-closed。
 * @returns true；不一致抛 ARTIFACT_CHANGED（文件缺失/字节变）或 ARTIFACT_INPUT_CHANGED（上游集合变/未复核）。
 */
export async function assertSnapshotCurrent({ projectRoot, snapshot, currentInputBindings } = {}) {
  if (!snapshot || !Array.isArray(snapshot.artifacts)) throw err("ARTIFACT_SNAPSHOT_INVALID", "缺快照或快照结构非法——无绑定对象不得放行");
  const curInputHash = currentInputBindings === undefined ? null : sha256hex(canonicalJSON(currentInputBindings));
  if ((snapshot.inputSetHash ?? null) !== curInputHash) {
    throw err("ARTIFACT_INPUT_CHANGED", "上游输入集合已变（或未复核当前集合）——文件未变也不沿用旧批准", {
      expected: snapshot.inputSetHash, actual: curInputHash,
    });
  }
  for (const a of snapshot.artifacts) {
    const abs = resolve(projectRoot, a.file);
    if (!existsSync(abs)) throw err("ARTIFACT_CHANGED", `出厂件缺失：${a.file}`, { file: a.file });
    const buf = readFileSync(abs);
    if (buf.length !== a.bytes || sha256hex(buf) !== a.sha256) {
      throw err("ARTIFACT_CHANGED", `出厂件已变更：${a.file}`, { file: a.file, expected: a.sha256, actual: sha256hex(buf) });
    }
  }
  return true;
}
