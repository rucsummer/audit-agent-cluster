// 背景简报（P2a）：map-reduce 分层摘要预计算 global——一次付处处复用。
// 为什么：global 现问 ≈41 调用/142k token 且随语料线性涨（研究§1.4）→索引时预计算摊薄；
// reduce 丢细节须保检索：简报只导航，每层带 doc/unit 引用，细节回 TextUnit/extracted。
// 层级＝语料目录结构（通用机制，不硬编码域名/项目词）；增量复用经响应缓存（同文同摘要零调用）。
import { runPool } from "./util.mjs";
import { BRIEF_MAP_PROMPT, BRIEF_REDUCE_PROMPT } from "./prompts.mjs";
import { parseJsonTail } from "./model.mjs";

const clip = (s, n) => (String(s ?? "").length > n ? String(s).slice(0, n) + "…〔截断〕" : String(s ?? ""));

/** 逐件 map 材料装配：单元文本＋编号标记（refs 只能选这些编号）；超预算分部 */
export function briefMaterialParts(occurrences, textOf, budgetChars = 24000) {
  const parts = [];
  let cur = [], curChars = 0;
  for (const occ of occurrences) {
    const t = textOf(occ.id);
    if (t == null) continue;
    const block = `\n〔文本单元 ${occ.id}（字符 ${occ.start}–${occ.end}${occ.quality?.grade !== "ok" ? `，质量 ${occ.quality?.grade}` : ""}）〕\n${t}`;
    if (cur.length && curChars + block.length > budgetChars) { parts.push(cur); cur = []; curChars = 0; }
    cur.push({ occ, block });
    curChars += block.length;
  }
  if (cur.length) parts.push(cur);
  return parts;
}

/**
 * 简报管线：docs（manifest 序）→ 逐件 map（分部合并）→ 按域 reduce → global reduce。
 * textOf(unitId)→文本；返回 {docs:[map摘要], domains:{域:reduce}, global:reduce, markdown}
 */
export async function buildBrief(docs, occurrencesByDoc, textOf, client, { budgetChars = 24000, concurrency = 4, onProgress } = {}) {
  const docSummaries = [];
  let done = 0;
  const jobs = docs.map((doc) => async () => {
    const occs = occurrencesByDoc.get(doc.doc_id) ?? [];
    const parts = briefMaterialParts(occs, textOf, budgetChars);
    const validUnits = new Set(occs.map((o) => o.id));
    const partSummaries = [];
    for (let pi = 0; pi < parts.length; pi++) {
      const material = parts[pi].map((b) => b.block).join("");
      const prompt = BRIEF_MAP_PROMPT
        .replace("{rel_path}", () => doc.rel_path + (parts.length > 1 ? `（第 ${pi + 1}/${parts.length} 部分）` : ""))
        .replace("{material}", () => material);
      const r = await client.call([{ role: "user", content: prompt }], { maxTokens: 2048, stage: "brief_map", tag: doc.doc_id });
      const ans = parseJsonTail(r.content);
      if (!ans) { partSummaries.push({ part: pi + 1, parse_failed: true, raw_tail: String(r.content).slice(-200) }); continue; }
      const refs = (Array.isArray(ans.refs) ? ans.refs : []).map((x) => ({
        topic: String(x.topic ?? ""), unit_ids: (Array.isArray(x.unit_ids) ? x.unit_ids : []).filter((u) => validUnits.has(u)),
      }));
      partSummaries.push({
        part: pi + 1, what: String(ans.what ?? ""), period: String(ans.period ?? ""),
        parties: Array.isArray(ans.parties) ? ans.parties.map(String) : [],
        contents: String(ans.contents ?? ""), notable: String(ans.notable ?? ""), refs,
      });
    }
    const okParts = partSummaries.filter((p) => !p.parse_failed);
    docSummaries.push({
      doc_id: doc.doc_id, rel_path: doc.rel_path, domain: doc.domain, content_hash: doc.content_hash,
      chars: doc.chars, parts: partSummaries.length,
      what: okParts.map((p) => p.what).filter(Boolean).join("；"),
      period: [...new Set(okParts.map((p) => p.period).filter(Boolean))].join("；"),
      parties: [...new Set(okParts.flatMap((p) => p.parties))],
      contents: okParts.map((p) => p.contents).filter(Boolean).join("；"),
      notable: okParts.map((p) => p.notable).filter(Boolean).join("；"),
      refs: okParts.flatMap((p) => p.refs),
      parse_failed_parts: partSummaries.filter((p) => p.parse_failed).length,
    });
    done++;
    if (onProgress && done % 5 === 0) onProgress(done, docs.length);
  });
  await runPool(jobs, concurrency);
  docSummaries.sort((a, b) => (a.rel_path < b.rel_path ? -1 : 1));

  // 域级 reduce（域＝目录名，空域＝根目录件；通用不硬编码）
  const byDomain = new Map();
  for (const d of docSummaries) {
    const k = d.domain || "（根目录）";
    if (!byDomain.has(k)) byDomain.set(k, []);
    byDomain.get(k).push(d);
  }
  const domains = {};
  for (const [name, items] of [...byDomain.entries()].sort()) {
    domains[name] = await reduceBrief(items.map(compactDocSummary), `${name} 资料域`, client, `domain:${name}`);
  }
  // global reduce
  const global = await reduceBrief(
    Object.entries(domains).map(([name, d]) => ({ scope: name, ...d })),
    "全部资料", client, "global",
  );
  return { docs: docSummaries, domains, global, markdown: renderBriefMd(docSummaries, domains, global) };
}

const compactDocSummary = (d) => ({
  rel_path: d.rel_path, what: clip(d.what, 200), period: clip(d.period, 100),
  parties: d.parties.slice(0, 8), contents: clip(d.contents, 300), notable: clip(d.notable, 200),
  refs: d.refs.slice(0, 12),
});

async function reduceBrief(items, scopeLabel, client, tag) {
  const prompt = BRIEF_REDUCE_PROMPT
    .replaceAll("{scope_label}", () => scopeLabel)
    .replace("{items}", () => JSON.stringify(items, null, 1));
  const r = await client.call([{ role: "user", content: prompt }], { maxTokens: 4096, stage: "brief_reduce", tag });
  const ans = parseJsonTail(r.content);
  if (!ans) return { overview: "", themes: [], gaps: [`reduce 回执不可解析（${scopeLabel}）`], parse_failed: true };
  // 引用白名单：doc_paths/unit_ids 只能来自下层
  // 引用白名单：doc_paths/unit_ids 只能来自下层（含下层 themes 内嵌引用——全局 reduce 输入是域简报，引用在 themes 里）
  const validDocs = new Set(items.flatMap((x) => [x.rel_path, ...(x.doc_paths ?? []), ...(x.themes ?? []).flatMap((t) => t.doc_paths ?? [])]).filter(Boolean));
  const validUnits = new Set(items.flatMap((x) => [...(x.unit_ids ?? []), ...(x.refs ?? []).flatMap((r) => r.unit_ids ?? []), ...(x.themes ?? []).flatMap((t) => t.unit_ids ?? [])]));
  const themes = (Array.isArray(ans.themes) ? ans.themes : []).map((t) => ({
    theme: String(t.theme ?? ""), detail: String(t.detail ?? ""),
    doc_paths: (Array.isArray(t.doc_paths) ? t.doc_paths : []).filter((p) => validDocs.has(p)),
    unit_ids: (Array.isArray(t.unit_ids) ? t.unit_ids : []).filter((u) => validUnits.has(u)),
  }));
  return { overview: String(ans.overview ?? ""), themes, gaps: Array.isArray(ans.gaps) ? ans.gaps.map(String) : [] };
}

/** 简报 md（人读导航件）：全局→域→件清单；引用保留供回源 */
export function renderBriefMd(docs, domains, global) {
  const lines = ["# 背景简报（预计算 global·导航件）", "",
    "> 本简报只作背景导航；细节与数值定值一律回引用文本单元/原件（read_parsed 定点读）。", "",
    "## 全局概览", global.overview || "（无）", ""];
  if (global.themes?.length) {
    lines.push("## 主题");
    for (const t of global.themes) {
      lines.push(`### ${t.theme}`, t.detail, `资料：${t.doc_paths.join("、") || "未标注"}｜单元：${t.unit_ids.slice(0, 6).join("、") || "未标注"}`, "");
    }
  }
  if (global.gaps?.length) lines.push("## 缺口与质量问题", ...global.gaps.map((g) => `- ${g}`), "");
  for (const [name, d] of Object.entries(domains)) {
    lines.push(`## 资料域：${name}`, d.overview || "（无）", "");
    for (const t of d.themes ?? []) lines.push(`- **${t.theme}**：${t.detail}（${t.doc_paths.join("、") || "未标注"}）`);
    if (d.gaps?.length) lines.push("缺口：", ...d.gaps.map((g) => `- ${g}`));
    lines.push("");
  }
  lines.push("## 资料清单（逐件导航）");
  for (const d of docs) {
    lines.push(`### ${d.rel_path}`, `${d.what || "（摘要缺失）"}｜期间：${d.period || "未标注"}｜主体：${d.parties.join("、") || "未标注"}`,
      d.notable ? `注意：${d.notable}` : "", "");
  }
  return lines.filter((l) => l !== undefined).join("\n");
}