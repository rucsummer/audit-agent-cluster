// 「截取结尾 JSON」共享核：src/review-guard.mjs 的 parseReceiptObjects 扫描循环于此
// （回执约定 JSON 在结尾，从后往前找）。
// 消费侧差异留在各自文件：parseReceiptObjects 额外要求 checked/unchecked 键并做数组类型校验。

/**
 * 生成器：从文本末尾逐行往前，产出每个可解析的非数组 JSON 对象行（{...} 整行）。
 * 非 JSON 行跳过继续往前找；找完或无可解析对象即结束。
 */
export function* trailingJsonObjects(text) {
  const lines = String(text ?? "").split(/\r?\n/).reverse();
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) continue;
    try {
      const j = JSON.parse(t);
      if (j && typeof j === "object" && !Array.isArray(j)) yield j;
    } catch { /* 非 JSON 行，继续往前找 */ }
  }
}

/** 「末行 JSON」解析（派发回执约定：回执是最后一行）：从后往前找第一个以 { 起首的行并解析；
 *  找不到或解析失败 → null。各 flow 的派发回执解析与完成契约判定共用本实现（原 5 份同名副本收敛于此）。 */
export function parseJsonTail(text) {
  const line = String(text ?? "").split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
  if (!line) return null;
  try { return JSON.parse(line.trim()); } catch { return null; }
}
