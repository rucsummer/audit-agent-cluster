// TextUnit 层：结构感知切块＋内容寻址 id＋窗级质量闸。
// 为什么：结构对齐切块把增量编辑损伤限制在被改节内（研究§1.2/§4.3）；
// unit id＝文本内容哈希（同文跨件去重，抽取缓存按 id 命中）；
// 质量闸用解析层 spans 分数（通用信号，零项目词）——图不修 OCR，垃圾窗不入图但留痕报缺口。
import { contentId } from "./util.mjs";

export const DEFAULT_CHUNK = { charsPerWin: 2438, overlapChars: 203, charsPerToken: 2.03 }; // p0c probe 校准（1200 token/100 overlap 当量）
export const DEFAULT_QUALITY = { junkMean: 0.70, junkLowFrac: 0.5, lowMean: 0.85, lowFrac: 0.2, lowScore: 0.7, minMatched: 3 };

/** level-1 节边界（无 level-1 用最小层级；无结构整件一段）→ 全覆盖无缝拼接 */
export function sectionSpans(textLen, structure) {
  if (!structure?.length) return [{ start: 0, end: textLen, section: null }];
  const minLevel = Math.min(...structure.map((n) => n.level ?? 1));
  const tops = structure.filter((n) => (n.level ?? 1) === minLevel);
  const bounds = [...new Set([0, ...tops.map((n) => Math.max(0, Math.min(n.char_start, textLen))), textLen])].sort((a, b) => a - b);
  const spans = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    if (bounds[i + 1] <= bounds[i]) continue;
    const node = tops.find((n) => n.char_start === bounds[i]);
    spans.push({ start: bounds[i], end: bounds[i + 1], section: node ? { id: node.id, text: node.text, confidence: node.confidence ?? null } : null });
  }
  return spans.length ? spans : [{ start: 0, end: textLen, section: null }];
}

/** 结构感知切块：节内贪心打包至窗宽；超宽节内字符窗＋overlap。确定性（同文本同结构→同块） */
export function chunkDocument(text, structure, { charsPerWin, overlapChars } = DEFAULT_CHUNK) {
  const spans = sectionSpans(text.length, structure);
  const chunks = [];
  let acc = null; // {start,end,sections:[]}
  const flush = () => { if (acc && acc.end > acc.start) chunks.push(acc); acc = null; };
  const windowSplit = (start, end, section) => {
    const step = Math.max(1, charsPerWin - overlapChars);
    for (let s = start; s < end; s += step) {
      const e = Math.min(s + charsPerWin, end);
      if (text.slice(s, e).trim().length >= 50) chunks.push({ start: s, end: e, sections: section ? [section] : [] });
      if (e >= end) break;
    }
  };
  for (const sp of spans) {
    const len = sp.end - sp.start;
    if (len > charsPerWin) {
      flush();
      windowSplit(sp.start, sp.end, sp.section);
      continue;
    }
    if (acc && acc.end - acc.start + len > charsPerWin) flush();
    if (!acc) acc = { start: sp.start, end: sp.end, sections: sp.section ? [sp.section] : [] };
    else { acc.end = sp.end; if (sp.section) acc.sections.push(sp.section); }
  }
  flush();
  return chunks.filter((c) => text.slice(c.start, c.end).trim().length >= 50);
}

/** 窗级质量：spans 文本包含匹配→均分/低分占比；无 spans 走字符启发式。返回 {grade, basis, mean_score, low_frac, matched} */
export function windowQuality(winText, spans, q = DEFAULT_QUALITY) {
  if (spans?.length) {
    let sum = 0, low = 0, matched = 0;
    for (const s of spans) {
      const t = s.text.trim();
      if (t.length < 4) continue; // 短 span 子串误匹配率高，不计
      if (winText.includes(t)) {
        matched++; sum += s.score;
        if (s.score < q.lowScore) low++;
      }
    }
    if (matched >= q.minMatched) {
      const mean = sum / matched, frac = low / matched;
      const grade = mean < q.junkMean || frac > q.junkLowFrac ? "junk" : mean < q.lowMean || frac > q.lowFrac ? "low" : "ok";
      return { grade, basis: "spans", mean_score: +mean.toFixed(4), low_frac: +frac.toFixed(4), matched };
    }
  }
  // 启发式兜底：有意义字符（CJK＋字母数字）占非空白比；表格标记符不计噪声
  const body = winText.replace(/<[^>]{1,80}>/g, "").replace(/\s+/g, "");
  if (!body.length) return { grade: "junk", basis: "heuristic", mean_score: null, low_frac: null, matched: 0 };
  const meaningful = (body.match(/[\u4e00-\u9fffA-Za-z0-9]/g) ?? []).length;
  const ratio = meaningful / body.length;
  return { grade: ratio < 0.5 ? "junk" : ratio < 0.7 ? "low" : "ok", basis: "heuristic", mean_score: +ratio.toFixed(4), low_frac: null, matched: 0 };
}

/** 表格密度（gleaning 定点信号，通用结构特征非项目词） */
export function tableDensity(winText) {
  const td = (winText.match(/<td/g) ?? []).length;
  const pipeRows = winText.split(/\r?\n/).filter((l) => /^\s*\|.*\|\s*$/.test(l) && !/^\s*\|[\s:|-]+\|\s*$/.test(l)).length;
  return { td, pipeRows, dense: td > 20 || pipeRows > 15 };
}

/**
 * 一件文档 → text_unit 出现记录（含质量标记）。
 * 返回 {occurrences:[{id,doc_id,chunk_index,start,end,n_chars,n_tokens_est,quality,table,sections}], uniqueTexts:Map(id→text)}
 * junk 窗保留记录（缺口如实报），extract 阶段按 grade 跳过。
 */
export function makeTextUnits(doc, text, { structure = null, spans = null, chunk = DEFAULT_CHUNK, quality = DEFAULT_QUALITY } = {}) {
  const chunks = chunkDocument(text, structure, chunk);
  const occurrences = [];
  const uniqueTexts = new Map();
  chunks.forEach((c, i) => {
    const winText = text.slice(c.start, c.end);
    const id = contentId("tu-", winText);
    const q = windowQuality(winText, spans, quality);
    const td = tableDensity(winText);
    occurrences.push({
      id, doc_id: doc.doc_id, chunk_index: i, start: c.start, end: c.end,
      n_chars: winText.length, n_tokens_est: Math.round(winText.length / chunk.charsPerToken),
      quality: q, table: td, sections: c.sections.map((s) => s.id),
    });
    if (!uniqueTexts.has(id)) uniqueTexts.set(id, winText);
  });
  return { occurrences, uniqueTexts };
}