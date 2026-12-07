// N1 渲染幂等决策（2026-10-14 dh4-r1 事故防线）：spec sha 未变且 docx 已渲染 → 跳过重渲。
// 独立成模块以便 selftest 直接驱动（run-s8 闸定义内调用）。
import { existsSync, readFileSync } from "node:fs";

/** docx 存在且渲染指纹与当前 spec sha 一致 → true（跳过重渲）；其余一律 false（重渲） */
export function isRenderFresh({ docxPath, markPath, specSha }) {
  if (!specSha || !existsSync(docxPath) || !existsSync(markPath)) return false;
  try {
    return readFileSync(markPath, "utf-8").trim() === specSha;
  } catch {
    return false; // 指纹不可读 = 视为过期，重渲（保守方向）
  }
}
