// 摘要层：多描述合并摘要（批量）＋社区报告（逐层：子先父后，父用子报告）。
// 为什么：跨窗合并摘要是真实工序（p0c §5.5）但批量打包省模板开销；社区报告是 global 问答的
// 预计算原料——数字磨圆告诫（单事实 72%）→报告只作导航，findings 强制 unit 引用、数值回源校验。
// 边界：报告复用＝成员 Jaccard≥0.8＋无 dirty 成员＋子社区全复用（研究§1.2 三策略之①）；
// size<llmMinSize（默认4）社区机械报告零调用（size=1 单实体标题；size2-3 列实体＋关系）——
// 审计图稀疏、小社区占调用数大头但信息量低，LLM 归纳留给 size≥4；机械报告确定性重生成不走复用，
// 子报告内容变则父不得复用旧报告（保「增量＝重建」）；引用越界过滤留痕；不做定性定级（审计纪律）。
import { runPool } from "./util.mjs";
import { DESC_SUMMARY_PROMPT, COMMUNITY_REPORT_PROMPT } from "./prompts.mjs";
import { parseJsonTail } from "./model.mjs";
import { communityReuse } from "./community.mjs";

const clip = (s, n) => (String(s ?? "").length > n ? String(s).slice(0, n) + "…〔截断〕" : String(s ?? ""));

/**
 * 多描述合并：descriptions>1 且拼接超阈值才调用；批量按字符预算打包。
 * 原位更新 description（descriptions 全保真保留）；返回 {summarized, calls}
 */
export async function summarizeDescriptions(entities, relationships, client, { threshold = 800, batchChars = 6000, concurrency = 4 } = {}) {
  const items = [];
  for (const obj of [...entities, ...relationships]) {
    if ((obj.descriptions?.length ?? 0) > 1 && obj.description.length > threshold) {
      items.push({ obj, text: clip(obj.description, 2000) });
    }
  }
  items.sort((a, b) => (a.obj.id < b.obj.id ? -1 : 1));
  const batches = [];
  let cur = [], curChars = 0;
  for (const it of items) {
    if (cur.length && curChars + it.text.length > batchChars) { batches.push(cur); cur = []; curChars = 0; }
    cur.push(it); curChars += it.text.length;
  }
  if (cur.length) batches.push(cur);
  let summarized = 0;
  const jobs = batches.map((batch, bi) => async () => {
    const itemsText = batch.map((it, i) => `【${i}】(${it.obj.title ?? it.obj.id})\n${it.text}`).join("\n\n");
    const prompt = DESC_SUMMARY_PROMPT.replace("{items}", () => itemsText);
    const r = await client.call([{ role: "user", content: prompt }], { maxTokens: 4096, stage: "desc_summary", tag: `batch${bi}` });
    const ans = parseJsonTail(r.content);
    for (const it of batch) {
      const v = ans?.items?.find((x) => x.i === batch.indexOf(it));
      if (v?.description && String(v.description).trim()) {
        it.obj.description = String(v.description).trim();
        it.obj.description_summarized = true;
        summarized++;
      } // 缺回执保留拼接原描述（不静默丢事实）
    }
  });
  await runPool(jobs, concurrency);
  return { summarized, batches: batches.length };
}

/** 社区报告上下文：成员实体行＋关系行（带 unit 编号供 findings 引用）；父社区用子报告摘要 */
export function reportContext(com, entities, relationships, childReports, budgetChars = 12000) {
  const entById = new Map(entities.map((e) => [e.id, e]));
  const memberSet = new Set(com.entity_ids);
  const lines = [];
  if (childReports?.length) {
    lines.push("## 子社区报告");
    for (const cr of childReports) lines.push(`### ${cr.title}\n${clip(cr.summary, 400)}`);
  }
  lines.push("## 成员实体（编号｜名称｜类型｜描述｜来源单元）");
  const members = com.entity_ids.map((id) => entById.get(id)).filter(Boolean).sort((a, b) => b.degree - a.degree || (a.id < b.id ? -1 : 1));
  for (const e of members) {
    lines.push(`${e.id}｜${e.title}｜${e.type}｜${clip(e.description, 200)}｜units:${e.text_unit_ids.slice(0, 5).join(",")}`);
  }
  lines.push("## 社区内关系");
  const inner = relationships.filter((r) => memberSet.has(r.source) && memberSet.has(r.target)).sort((a, b) => b.weight - a.weight || (a.id < b.id ? -1 : 1));
  for (const r of inner) {
    lines.push(`${entById.get(r.source)?.title} — ${entById.get(r.target)?.title}：${clip(r.description, 150)}｜units:${r.text_unit_ids.slice(0, 3).join(",")}`);
  }
  let text = lines.join("\n");
  if (text.length > budgetChars) text = text.slice(0, budgetChars) + "\n…〔上下文超预算截断，成员按度排序优先保留〕";
  return text;
}

/**
 * 社区报告（全部层级）。prev＝{reports:Map(comId→report), communities:[…]}（上一版，可空）。
 * dirtyEntities＝Set（增量时重抽单元涉及的实体 id）。返回 Map(comId→report)。
 */
export async function communityReports(communities, entities, relationships, client, { prev = null, dirtyEntities = new Set(), concurrency = 4, budgetChars = 8000, llmMinSize = 4 } = {}) {
  const reports = new Map();
  const reusedChildren = new Set();
  const entById = new Map(entities.map((e) => [e.id, e]));
  const maxLevel = Math.max(0, ...communities.map((c) => c.level));
  const prevComs = prev?.communities ?? [];
  const stats = { generated: 0, reused: 0, mechanical: 0, mechanicalSmall: 0, invalidRefs: 0 };
  // 子报告内容对上一版无变化才算「可复用子」——父报告 prompt 只嵌子 title＋summary，
  // 二者全等 ⇔ 父上下文不变 ⇔ 父复用旧报告与全新重建一致（阈值变更/子重生成时防陈旧父报告）。
  const markChild = (id, report) => {
    if (!prev) { reusedChildren.add(id); return; }
    const old = prev.reports.get(id);
    if (old && old.title === report.title && old.summary === report.summary) reusedChildren.add(id);
  };

  // 子先父后：层内并行、层间串行（父报告用子报告）
  for (let level = maxLevel; level >= 0; level--) {
    const coms = communities.filter((c) => c.level === level);
    const jobs = coms.map((com) => async () => {
      // 复用判定：同 id（成员哈希全等）或 Jaccard≥0.8 匹配，且无 dirty、子全复用
      const wantMechanical = com.size < llmMinSize;
      if (prev && (com.size === 1 || !wantMechanical)) {
        const candidates = prevComs.filter((p) => p.level === level);
        const match = candidates.find((p) => p.id === com.id)
          ?? candidates.map((p) => ({ p, j: jaccard(p.entity_ids, com.entity_ids) })).filter((x) => x.j >= 0.8).sort((a, b) => b.j - a.j)[0]?.p;
        const old = match ? prev.reports.get(match.id) : null;
        if (match && old && !!old.mechanical === wantMechanical && communityReuse(match, com.entity_ids, dirtyEntities, reusedChildren)) {
          reports.set(com.id, { ...old, community_id: com.id, reused: true });
          reusedChildren.add(com.id);
          stats.reused++;
          return;
        }
      }
      if (com.size === 1) {
        const e = entById.get(com.entity_ids[0]);
        reports.set(com.id, {
          community_id: com.id, level, title: clip(e?.title ?? com.id, 40),
          summary: clip(e?.description ?? "", 200), findings: [], rank: 0, size: 1, mechanical: true,
          full_content: `# ${e?.title ?? com.id}\n\n${e?.description ?? ""}\n\n来源单元：${(e?.text_unit_ids ?? []).join("、")}\n`,
        });
        markChild(com.id, reports.get(com.id));
        stats.mechanical++;
        return;
      }
      if (wantMechanical) {
        // size 2..llmMinSize-1：机械摘要（列实体＋关系）零调用；确定性重生成，不走复用
        const report = mechanicalSmallReport(com, level, entById, relationships);
        reports.set(com.id, report);
        markChild(com.id, report);
        stats.mechanical++;
        stats.mechanicalSmall++;
        return;
      }
      const childReports = com.children.map((id) => reports.get(id)).filter(Boolean);
      const context = reportContext(com, entities, relationships, childReports, budgetChars);
      const prompt = COMMUNITY_REPORT_PROMPT.replace("{context}", () => context);
      const r = await client.call([{ role: "user", content: prompt }], { maxTokens: 4096, stage: "community_report", tag: com.id });
      const ans = parseJsonTail(r.content);
      const validUnits = new Set(com.text_unit_ids);
      const findings = (Array.isArray(ans?.findings) ? ans.findings : []).map((f) => {
        const refs = (Array.isArray(f.unit_ids) ? f.unit_ids : []).filter((u) => validUnits.has(u));
        if (refs.length !== (f.unit_ids?.length ?? 0)) stats.invalidRefs++;
        return { text: String(f.text ?? ""), unit_ids: refs };
      }).filter((f) => f.text);
      const title = String(ans?.title ?? "").trim() || `社区 ${com.id.slice(4, 10)}`;
      const summary = String(ans?.summary ?? "").trim();
      const report = {
        community_id: com.id, level, title, summary, findings,
        rank: com.size + com.relationship_ids.length, size: com.size,
        full_content: renderReportMd(title, summary, findings, com),
      };
      reports.set(com.id, report);
      markChild(com.id, report);
      stats.generated++;
    });
    await runPool(jobs, concurrency);
  }
  return { reports, stats };
}

/** 小社区机械报告（2≤size<llmMinSize）：列实体＋关系，零调用；同图必同文（确定性排序）。 */
export function mechanicalSmallReport(com, level, entById, relationships) {
  const memberSet = new Set(com.entity_ids);
  const members = com.entity_ids.map((id) => entById.get(id)).filter(Boolean).sort((a, b) => b.degree - a.degree || (a.id < b.id ? -1 : 1));
  const inner = relationships.filter((r) => memberSet.has(r.source) && memberSet.has(r.target)).sort((a, b) => b.weight - a.weight || (a.id < b.id ? -1 : 1));
  const title = clip(members.map((e) => e.title).join("、"), 60) || `社区 ${com.id.slice(4, 10)}`;
  const relText = inner.map((r) => `${entById.get(r.source)?.title ?? r.source}—${entById.get(r.target)?.title ?? r.target}`).join("；");
  const summary = clip(`成员${com.size}实体：${members.map((e) => `${e.title}（${e.type}）`).join("、")}${relText ? `。内部关系：${relText}` : "。无社区内关系"}`, 400);
  const full_content = [
    `# ${title}`, "",
    "机械摘要（成员数低于 LLM 报告阈值，零模型调用；只列事实不作归纳）。", "",
    "## 成员实体",
    ...members.map((e) => `- ${e.title}｜${e.type}｜${clip(e.description, 200)}（来源单元：${e.text_unit_ids.join("、") || "未标注"}）`), "",
    "## 社区内关系",
    ...(inner.length ? inner.map((r) => `- ${entById.get(r.source)?.title ?? r.source} — ${entById.get(r.target)?.title ?? r.target}：${clip(r.description, 150)}（来源单元：${r.text_unit_ids.join("、") || "未标注"}）`) : ["（无社区内关系）"]), "",
    "## 社区构成",
    `层级 ${level}｜成员 ${com.size} 实体｜内部关系 ${com.relationship_ids.length} 条`, "",
    "> 本报告只作导航与全景；数值定值一律回来源文本单元/原件影像。", "",
  ].join("\n");
  return { community_id: com.id, level, title, summary, findings: [], rank: com.size + com.relationship_ids.length, size: com.size, mechanical: true, full_content };
}
const jaccard = (a, b) => {
  const A = new Set(a), B = new Set(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter || 1);
};

export function renderReportMd(title, summary, findings, com) {
  return [
    `# ${title}`, "", summary, "",
    "## 关键事实", ...findings.map((f) => `- ${f.text}（来源单元：${f.unit_ids.join("、") || "未标注"}）`), "",
    `## 社区构成`, `层级 ${com.level}｜成员 ${com.size} 实体｜内部关系 ${com.relationship_ids.length} 条`,
    `成员：${com.entity_ids.join("、")}`, "",
    "> 本报告只作导航与全景；数值定值一律回来源文本单元/原件影像。", "",
  ].join("\n");
}