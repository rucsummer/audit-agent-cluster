// GraphRAG 一期公共底座：内容哈希、确定性序列化、并发池、编辑距离。
// 为什么：图＝缓存的纯函数（增量＝重建可断言），一切 id/顺序必须确定性；
// 并发池与集群 runPool 同构（分析并行、落盘单写者由调用方保证）。
import { createHash } from "node:crypto";

export const sha256 = (s) => createHash("sha256").update(s, "utf-8").digest("hex");
/** 短内容哈希 id（引用锚，不锚图内序号——增删实体不漂移） */
export const contentId = (prefix, s) => `${prefix}${sha256(s).slice(0, 20)}`;

/** 确定性 JSON（键排序）：哈希与字节级回归断言的前提 */
export function stableStringify(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(",")}}`;
}

/** 并发池（p0c/集群同构）：jobs 为 thunk 数组；单 job 失败记录不中断池 */
export async function runPool(jobs, concurrency, onError = (e) => console.error(`[FAIL] ${e.message}`)) {
  let idx = 0, done = 0;
  const errors = [];
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (idx < jobs.length) {
      const j = jobs[idx++];
      try { await j(); } catch (e) { errors.push(e); onError(e); }
      done++;
    }
  });
  await Promise.all(workers);
  return { done, errors };
}

/** 归一化 Levenshtein 相似度（OCR 变体归并用；O(nm) 带行滚动） */
export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}
export const similarity = (a, b) => 1 - levenshtein(a, b) / Math.max(a.length, b.length, 1);

/** 固定种子 PRNG（社区检测确定性；Math.random 禁用于建图路径） */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 字符 3-gram 集（实体候选对分块索引，避免 O(n²) 全对编辑距离） */
export function trigrams(s) {
  const t = new Set();
  const x = ` ${s} `;
  for (let i = 0; i + 3 <= x.length; i++) t.add(x.slice(i, i + 3));
  return t;
}

/** 答案数字回源闸用的数字提取：≥2 位连续数字（含千分位/小数），忽略单个数字噪声 */
export function extractNumbers(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/\d[\d,，]*(?:\.\d+)?/g)) {
    const raw = m[0].replace(/[,，]/g, "");
    if (raw.replace(".", "").length >= 2) out.add(raw);
  }
  return out;
}

/** 全角→半角（ASCII 区）＋空白剥离：实体名规则归一化第一步，CJK 不动 */
export function foldWidth(s) {
  return String(s).replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/\u3000/g, " ");
}