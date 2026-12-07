// S7-evidence-hrc 闸白名单（v0.8.24 二次拍板 B：源件指针豁免——docs/sop/交付物写作规范.md 适用范围节为准）
// 豁免语义：证据笔记全目录豁免「指针类」机扫命中（源件路径、证据数据指纹——照录原文即证据，
// 映射清单的指针列是工作内容，退索引反而毁掉可核查性）；清单类文件名追加豁免内部编号/门禁号
// （工作产物引用）。修辞类（符号/agent 角色署名/英文状态词）与全部 WARN 模式永不豁免——
// 那些由 scripts/fix-evidence-notes.mjs 确定性改写清零，新冒头的命中必须真实拦截。
//
// 注意：机扫器对附录/索引区的「内部编号」自降 WARN（类别名带「（附录区降级）」后缀），
// 本模块按「（」截断归宗，免得当普通内部编号误杀或漏放。

export const EXEMPT_EVIDENCE_CATEGORIES = new Set(["仓库路径", "指纹与格式名"]);
export const EXEMPT_INDEXLIST_CATEGORIES = new Set(["内部编号", "门禁与检查编号"]);
// 清单类文件名特征：映射清单/证据目录清单/资料覆盖台账等索引文体
const INDEXLIST_NAME = /清单|映射|目录|台账/;

const baseCategory = (c) => (c || "").split("（")[0];

/**
 * 单条 finding 是否命中豁免。finding 形同机扫 --json 输出：{file, line, level, category, match, context}
 * 只放行 level=ERROR 的指针类命中；WARN 永不豁免（不影响闸判定，也不计入豁免数）。
 */
export function isExemptEvidenceFinding(f) {
  if (!f || f.level !== "ERROR") return false;
  const cat = baseCategory(f.category);
  if (EXEMPT_EVIDENCE_CATEGORIES.has(cat)) return true; // 全证据目录：源件路径/证据数据指纹
  if (EXEMPT_INDEXLIST_CATEGORIES.has(cat) && INDEXLIST_NAME.test(f.file || "")) return true;
  return false;
}

/** 二分 findings：{kept, exempt}——kept 残留即闸 FAIL 依据，exempt 只进回执留痕。 */
export function splitEvidenceFindings(findings) {
  const kept = [], exempt = [];
  for (const f of findings || []) (isExemptEvidenceFinding(f) ? exempt : kept).push(f);
  return { kept, exempt };
}
