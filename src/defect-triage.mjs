// S4 复核环缺陷分流（2026-12-02 用户裁定：提取层缺陷反复 rework 是弯路，数据质量本就不完美，
// 底稿 rework 治不了提取根因）。缺陷分两层，处置分流、闸不减：
//   extraction（提取层）：OCR 误读/提取失效/引擎底表未同步影像定值/源件杂字符——根子在解析/提取。
//     处置＝关键数字影像定值核验＋列「审计限制＋待人工补证」，不进 rework 循环；
//     关键数影像定值核验通过的不阻断出报告（审计限制披露），未核验的保持阻断待人工补证。
//   workpaper（底稿自身）：装配/格式/列集/口径/机读禁词——底稿 rework 可治，走既有定向返工环，闸照拦。
// 防误分流（分类判据机器可判，不信自由文本）：
//   ① 机读检查项（INVALID-*：装配复验/出厂探针/坏回执）恒底稿层，声明提取层无效；
//   ② owner 为本段作者（working-paper-writer/project-scribe）＝底稿可治，恒底稿层；
//   ③ 声明提取层必须给 sourceRef＝实际存在的源件/提取件相对路径（不越项目根、不指向底稿/交付件/清单台账）——
//      缺/假/指向底稿一律打回底稿层照常返工（底稿缺陷不能伪装提取层逃避 rework）；
//   ④ 关键数影像定值 imageCheck.ref 同样机器验存在性＋非底稿路径，验不过＝未核验（保持阻断待人工）。
// 身份/状态机纪律不变：分流只改处置路由与阻断判定，登记/销项/预算/人工裁定仍归 defect-registry。
import { existsSync } from "node:fs";
import { join, isAbsolute, relative, resolve } from "node:path";

export const LAYER_EXTRACTION = "extraction";
export const LAYER_WORKPAPER = "workpaper";

// 底稿/交付/台账路径：sourceRef 与 imageCheck.ref 指向这些＝不是源件提取问题（防误分流判据③④）。
const WORKPAPER_DIRS = ["analysis/底稿", "deliverables", "working_papers"];
const LEDGER_BASENAMES = ["问题清单候选", "核查清单", "疑点清单", "审计限制清单", "问题清单"];
const AUTHOR_OWNERS = new Set(["working-paper-writer", "project-scribe"]);

const norm = (p) => String(p).replaceAll("\\", "/").replace(/^\.\//, "");

/** 指向是否落在项目根内、实际存在、且不是底稿/交付/台账件（即真源件/提取件）。 */
export function isSourceRef(projectRoot, ref) {
  if (typeof ref !== "string" || !ref.trim()) return false;
  const raw = ref.trim();
  if (isAbsolute(raw)) return false; // 契约＝纯相对路径（定位叙述写 text，不混进路径）
  const rel = relative(resolve(projectRoot), resolve(join(projectRoot, raw)));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const n = norm(rel);
  if (WORKPAPER_DIRS.some((d) => n === d || n.startsWith(`${d}/`))) return false;
  const base = n.split("/").pop() ?? "";
  if (LEDGER_BASENAMES.some((b) => base.startsWith(b))) return false;
  return existsSync(join(projectRoot, raw));
}

/**
 * 缺陷分层（机器可判）：返回 {layer, imageVerified, reason}。
 * it＝verifier/qa 回执检查项（或机读复验 invalid 项）；未声明 layer 一律 workpaper（向后兼容）。
 * reason 仅在「声明提取层但被打回底稿层」时给出（留痕进缺陷 text 附注，供人工核对分类）。
 */
export function classifyDefectLayer(it, { projectRoot }) {
  const wp = (reason = null) => ({ layer: LAYER_WORKPAPER, imageVerified: false, reason });
  if (!it || it.layer !== LAYER_EXTRACTION) return wp();
  const checkId = String(it.checkId ?? it.id ?? "");
  if (checkId.startsWith("INVALID-")) return wp("机读检查项（装配/格式/口径/探针）属底稿闸，不得标提取层");
  if (AUTHOR_OWNERS.has(it.owner)) return wp("owner 为本段作者＝底稿可治缺陷，不得标提取层");
  if (!isSourceRef(projectRoot, it.sourceRef)) return wp("提取层声明缺有效源件指向（sourceRef 须为实际存在的源件/提取件相对路径，不得指向底稿/交付件）——按底稿缺陷返工");
  const img = it.imageCheck;
  const imageVerified = !!img && img.verified === true && isSourceRef(projectRoot, img.ref);
  return { layer: LAYER_EXTRACTION, imageVerified, reason: null };
}

/** 分流后的有效阻断判定：提取层＋关键数影像定值核验通过 → 不阻断（审计限制披露）；其余按级别原判（闸不减）。 */
export function effectiveBlocking(it, triage, isBlocking) {
  if (triage?.layer === LAYER_EXTRACTION && triage.imageVerified) return false;
  return isBlocking(it);
}