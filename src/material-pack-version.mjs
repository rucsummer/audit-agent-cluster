// C03 §7.2 不可变素材版本：materials/<materialKey>/.versions/<packVersionId>/ 下整块落
// manifest.json + detail.jsonl + corrections.jsonl（更正留痕：原值/原因/证据/计算凭证）。
// 纪律：
// - 写完回读校验 hash 才算备好；prepare 文件不生效（只有事件 commit 生效）。
// - 版本目录已存在且内容一致 → 幂等复用；内容不一致 → PACK_VERSION_CONFLICT（不静默覆写）。
// - 更正提取值不改原件：当前活动目录由 applyIssueChange 在 commit 后同步（旧版本留在 .versions 可审读）。
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

export class PackVersionError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new PackVersionError(code, `[${code}] ${message}`); };
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

export const packDirOfKey = (projectRoot, materialKey) => join(projectRoot, "materials", materialKey);
export const packVersionsDir = (projectRoot, materialKey) => join(packDirOfKey(projectRoot, materialKey), ".versions");
export const packVersionDir = (projectRoot, materialKey, packVersionId) => join(packVersionsDir(projectRoot, materialKey), packVersionId);

/** 既有版本号列表（MP-<n> 升序）；无版本目录 → 空 */
export function listPackVersions(projectRoot, materialKey) {
  const dir = packVersionsDir(projectRoot, materialKey);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^MP-\d+$/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
}

export function nextPackVersionId(projectRoot, materialKey) {
  const list = listPackVersions(projectRoot, materialKey);
  return `MP-${(list.length ? Number(list.at(-1).slice(3)) : 0) + 1}`;
}

/** 基线固化：当前活动包原样字节复制为 MP-<next>（旧值留历史；无活动包返回 null） */
export function freezeBaseline(projectRoot, materialKey, { now } = {}) {
  const live = packDirOfKey(projectRoot, materialKey);
  const manP = join(live, "manifest.json");
  if (!existsSync(manP)) return null;
  const detP = join(live, "detail.jsonl");
  const id = nextPackVersionId(projectRoot, materialKey);
  const dir = packVersionDir(projectRoot, materialKey, id);
  mkdirSync(dir, { recursive: true });
  copyFileSync(manP, join(dir, "manifest.json"));
  if (existsSync(detP)) copyFileSync(detP, join(dir, "detail.jsonl"));
  writeFileSync(join(dir, "corrections.jsonl"), "", "utf-8"); // 基线无更正
  const sourceHashes = hashVersionDir(dir);
  return { packVersionId: id, dir, sourceHashes, baseline: true, at: now ?? new Date().toISOString() };
}

const hashVersionDir = (dir) => {
  const h = [];
  for (const f of ["manifest.json", "detail.jsonl"]) {
    const p = join(dir, f);
    h.push(existsSync(p) ? sha256(readFileSync(p)) : null);
  }
  return h;
};

/**
 * 准备新版本（幂等）：manifest（对象）+ detailRows（对象数组）+ corrections（数组）整块写入。
 * 写完回读校验 hash；目录已存在时按字节比对——一致复用 / 不一致 PACK_VERSION_CONFLICT。
 * → { packVersionId, dir, manifestPath, detailPath, correctionsPath, sourceHashes:[shaManifest,shaDetail] }
 */
export function preparePackVersion({ projectRoot, materialKey, packVersionId, manifest, detailRows, corrections = [] }) {
  if (!projectRoot || !materialKey || !packVersionId) fail("PACK_VERSION_ARGS", "projectRoot/materialKey/packVersionId 必填");
  if (!/^MP-\d+$/.test(packVersionId)) fail("PACK_VERSION_ARGS", `packVersionId 形态非法：${packVersionId}（MP-<n>）`);
  if (manifest == null || typeof manifest !== "object") fail("PACK_VERSION_ARGS", "manifest 必须是对象");
  if (!Array.isArray(detailRows)) fail("PACK_VERSION_ARGS", "detailRows 必须是数组");
  const manText = JSON.stringify(manifest, null, 1);
  const detText = detailRows.map((r) => JSON.stringify(r)).join("\n") + (detailRows.length ? "\n" : "");
  const corrText = corrections.map((r) => JSON.stringify(r)).join("\n") + (corrections.length ? "\n" : "");
  const dir = packVersionDir(projectRoot, materialKey, packVersionId);
  const manP = join(dir, "manifest.json");
  const detP = join(dir, "detail.jsonl");
  const corrP = join(dir, "corrections.jsonl");
  if (existsSync(manP)) {
    const same = readFileSync(manP, "utf-8") === manText
      && (existsSync(detP) ? readFileSync(detP, "utf-8") : "") === detText
      && (existsSync(corrP) ? readFileSync(corrP, "utf-8") : "") === corrText;
    if (!same) fail("PACK_VERSION_CONFLICT", `版本目录已存在且内容不同：${dir}——不静默覆写（同版本号不同内容=账目冲突）`);
    return { packVersionId, dir, manifestPath: manP, detailPath: detP, correctionsPath: corrP, sourceHashes: hashVersionDir(dir), reused: true };
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(manP, manText, "utf-8");
  writeFileSync(detP, detText, "utf-8");
  writeFileSync(corrP, corrText, "utf-8");
  // 写完回读校验（回读不符=半写，fail-closed）
  if (readFileSync(manP, "utf-8") !== manText || readFileSync(detP, "utf-8") !== detText || readFileSync(corrP, "utf-8") !== corrText)
    fail("PACK_VERSION_VERIFY", `版本目录回读校验失败：${dir}`);
  return { packVersionId, dir, manifestPath: manP, detailPath: detP, correctionsPath: corrP, sourceHashes: hashVersionDir(dir), reused: false };
}

/** 读既有版本（不存在返回 null；调用方判 MATERIAL_VERSION_MISMATCH） */
export function readPackVersion({ projectRoot, materialKey, packVersionId }) {
  const dir = packVersionDir(projectRoot, materialKey, packVersionId);
  const manP = join(dir, "manifest.json");
  if (!existsSync(manP)) return null;
  const detP = join(dir, "detail.jsonl");
  return {
    packVersionId, dir, manifestPath: manP, detailPath: detP,
    manifest: JSON.parse(readFileSync(manP, "utf-8")),
    detailText: existsSync(detP) ? readFileSync(detP, "utf-8") : "",
    sourceHashes: hashVersionDir(dir),
  };
}

/** 将版本目录内容同步到活动目录（commit 后的便利同步；失败不推翻已落 commit，由调用方标记） */
export function syncLivePack(projectRoot, materialKey, packVersionId) {
  const v = readPackVersion({ projectRoot, materialKey, packVersionId });
  if (!v) fail("PACK_VERSION_MISSING", `同步源缺失：${packVersionId}`);
  const live = packDirOfKey(projectRoot, materialKey);
  mkdirSync(live, { recursive: true });
  copyFileSync(v.manifestPath, join(live, "manifest.json"));
  if (existsSync(v.detailPath)) copyFileSync(v.detailPath, join(live, "detail.jsonl"));
  return { ok: true, live };
}
