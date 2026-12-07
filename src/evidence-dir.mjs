// M3 证据目录 pending 判定（评审 M3）：补缺模式下证据目录随组恒重派（receiptFor 对目录
// 返回 null → 每次全量进 verifyPending），违背省配额目标。
// 判定口径：目录有配对底稿回执（底稿_<id>_*.xlsx → verification/<stem>.json）且目录
// mtime ≤ 回执 mtime（签发后未被改动）→ 不 pending；回执缺失/目录签发后被改动/无配对 → pending。
import { existsSync, statSync } from "node:fs";

export function evidenceDirPending({ dirPath, receiptPath }) {
  if (!existsSync(dirPath)) return false; // 目录不存在：产出缺失由件末机闸拦，不在补缺层重复派
  if (!receiptPath || !existsSync(receiptPath)) return true; // 无配对回执 = 待复核
  try {
    return statSync(dirPath).mtimeMs > statSync(receiptPath).mtimeMs; // 签发后被改动 → 重派
  } catch {
    return true; // stat 异常保守重派
  }
}
