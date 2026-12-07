// 语料层：extracted/l1_text 扫描 → manifest（doc_id 稳定自路径＋content_hash 自文本）。
// 为什么：增量对账不信 mtime（研究§2.2 四分支）；include 模式是运行配置不是代码常量——
// 换项目换资料类型照跑，代码零项目词。结构索引/spans sidecar 缺失如实降级，不猜。
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { sha256, contentId } from "./util.mjs";

/** 扫描 extracted/l1_text 下全部 .md/.txt；include＝相对 l1_text 的 glob（* 跨目录），空＝全收 */
export function scanCorpus(extractedDir, include = []) {
  const l1 = join(extractedDir, "l1_text");
  if (!existsSync(l1)) throw new Error(`解析层缺失：${l1}——先跑解析（parse-once），建图不重解析`);
  const docs = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith("_") || e.name.startsWith(".") || e.name === "imgs") continue;
        walk(abs);
        continue;
      }
      if (!/\.(md|txt)$/i.test(e.name)) continue;
      const rel = relative(l1, abs).split(sep).join("/");
      if (include.length && !include.some((p) => globMatch(p, rel))) continue;
      const text = readFileSync(abs, "utf-8");
      const domain = rel.includes("/") ? rel.slice(0, rel.indexOf("/")) : "";
      docs.push({
        doc_id: contentId("doc-", rel), // 稳定 id 源自路径（绝不随机 UUID）
        rel_path: rel,
        domain,
        content_hash: sha256(text),
        chars: text.length,
        l1_abs: abs,
        structure_abs: sidecarPath(extractedDir, "structure", rel, ".json"),
        spans_abs: spansPath(extractedDir, rel),
      });
    }
  };
  walk(l1);
  return docs.sort((a, b) => (a.rel_path < b.rel_path ? -1 : 1));
}

/** glob：* 跨目录匹配（与 find 工具口径一致）；其余字符字面量 */
export function globMatch(pattern, rel) {
  const rx = new RegExp("^" + pattern.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$");
  return rx.test(rel);
}

/** 结构索引 sidecar：structure/<子路径>/<原件名>.json（原件名＝去 .md 后缀） */
export function sidecarPath(extractedDir, layer, rel, ext) {
  const base = rel.replace(/\.(md|txt)$/i, "");
  return join(extractedDir, layer, base + ext);
}
/** spans sidecar：runner 实落 l2_struct/<子路径>/<原件名>.spans.json（P0-B 统一口径） */
export function spansPath(extractedDir, rel) {
  return sidecarPath(extractedDir, "l2_struct", rel, ".spans.json");
}

/** 读结构索引（缺/损坏返回 null，如实降级字符窗）；nodes 按 char_start 排序 */
export function loadStructure(doc) {
  try {
    if (!doc.structure_abs || !existsSync(doc.structure_abs)) return null;
    const d = JSON.parse(readFileSync(doc.structure_abs, "utf-8"));
    if (!Array.isArray(d.nodes) || !d.nodes.length) return null;
    return d.nodes
      .filter((n) => Number.isFinite(n.char_start) && Number.isFinite(n.char_end) && n.char_end > n.char_start)
      .sort((a, b) => a.char_start - b.char_start || a.char_end - b.char_end);
  } catch { return null; }
}

/** 读 spans（缺/损坏返回 null）；只留带分数的文本 span */
export function loadSpans(doc) {
  try {
    if (!doc.spans_abs || !existsSync(doc.spans_abs)) return null;
    const d = JSON.parse(readFileSync(doc.spans_abs, "utf-8"));
    const spans = (Array.isArray(d) ? d : d.spans ?? []).filter((s) => typeof s.text === "string" && s.text.trim() && Number.isFinite(s.score));
    return spans.length ? spans : null;
  } catch { return null; }
}

/** manifest 四分支对账（新/不变/改/删）——doc_id 稳定，hash 判内容 */
export function diffManifest(oldDocs, newDocs) {
  const oldBy = new Map((oldDocs ?? []).map((d) => [d.doc_id, d]));
  const newBy = new Map(newDocs.map((d) => [d.doc_id, d]));
  const added = [], changed = [], unchanged = [], deleted = [];
  for (const d of newDocs) {
    const o = oldBy.get(d.doc_id);
    if (!o) added.push(d.doc_id);
    else if (o.content_hash !== d.content_hash) changed.push(d.doc_id);
    else unchanged.push(d.doc_id);
  }
  for (const d of oldDocs ?? []) if (!newBy.has(d.doc_id)) deleted.push(d.doc_id);
  return { added, changed, unchanged, deleted };
}

/** 语料文件指纹（stat 兜底校验用，不参与增量判定） */
export const fileSize = (p) => { try { return statSync(p).size; } catch { return -1; } };