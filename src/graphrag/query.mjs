// 查询层：background＝预计算简报（零调用）；local＝词法实体锚定→1跳邻域＋TextUnit 切片→1 次生成。
// 为什么：审计两条硬告诫——null-query 幻觉 80.7%（global 无答案仅 19.27% 正确拒答）→gap-aware 拒答闸；
// 数字被摘要磨圆（单事实 72%）→数字永远回 TextUnit/影像。三道闸：①无锚点零调用拒答②模型自报 insufficient
// ③答案数字必须能在所给证据原文找到原值，否则标 unverified 不采信。引用锚内容哈希（unit id）不锚图内序号。
// 边界：local 成本不随语料涨（1 调用）；证据切片从 corpus 原文读（不信任摘要里的数字）。
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { extractNumbers, trigrams } from "./util.mjs";
import { LOCAL_ANSWER_PROMPT } from "./prompts.mjs";
import { parseJsonTail } from "./model.mjs";
import { readCurrent, loadTables, readSidecar } from "./store.mjs";

/** 载入当前版本索引（表组＋简报）；无 CURRENT 返回 null */
export function loadIndex(outRoot) {
  const cur = readCurrent(outRoot);
  if (!cur) return null;
  const tables = loadTables(cur.dir);
  const manifest = JSON.parse(readFileSync(join(cur.dir, "manifest.json"), "utf-8"));
  return {
    version: cur.version, dir: cur.dir, manifest, tables,
    brief: readSidecar(cur.dir, "brief.md"),
    briefJson: (() => { try { return JSON.parse(readSidecar(cur.dir, "brief.json") ?? "null"); } catch { return null; } })(),
    entities: tables.entities ?? [], relationships: tables.relationships ?? [],
    textUnits: tables.text_units ?? [], communities: tables.communities ?? [],
    reports: tables.community_reports ?? [],
  };
}

/** background：直接回预计算简报（零模型调用） */
export function background(idx) {
  if (!idx) return { ok: false, reason: "无 CURRENT 版本——先建图（build）" };
  if (!idx.brief) return { ok: false, reason: "当前版本无背景简报 sidecar" };
  return { ok: true, mode: "background", version: idx.version, calls: 0, brief: idx.brief, global: idx.briefJson?.global ?? null };
}

/** 词法实体锚定：问题与实体名/变体的字符 3-gram 重叠＋子串命中打分（无向量，一期） */
export function anchorEntities(question, entities, topK = 8) {
  const qGrams = trigrams(question.replace(/\s+/g, ""));
  const scored = [];
  for (const e of entities) {
    const names = [e.title, ...(e.variants ?? []).map((v) => v.title)];
    let best = 0;
    for (const n of names) {
      const nn = String(n).replace(/\s+/g, "");
      if (nn.length < 2) continue;
      if (question.includes(nn) || nn.includes(question.replace(/\s+/g, ""))) best = Math.max(best, 1.0);
      const g = trigrams(nn);
      let inter = 0;
      for (const x of g) if (qGrams.has(x)) inter++;
      const jac = inter / (g.size + qGrams.size - inter || 1);
      best = Math.max(best, jac);
    }
    if (best > 0) scored.push({ e, score: best });
  }
  scored.sort((a, b) => b.score - a.score || (a.e.id < b.e.id ? -1 : 1));
  return scored.slice(0, topK).filter((s) => s.score >= 0.12);
}

/** 读 TextUnit 原文切片（数字回源：从 corpus 原文读，不信摘要） */
export function unitSlice(unit, extractedDir) {
  const docRel = unit.rel_path ?? unit.doc_rel;
  if (!docRel) return null;
  const p = join(extractedDir, "l1_text", docRel);
  if (!existsSync(p)) return null;
  try {
    const text = readFileSync(p, "utf-8");
    return text.slice(unit.start, unit.end);
  } catch { return null; }
}

/**
 * local search：锚定→邻域→证据切片→1 次生成→三道闸。
 * 返回 {ok, mode, status, answer, evidence, units, calls, reason, unverifiedNumbers}
 * status ∈ answered / insufficient / refused_no_anchor / unverified_number
 */
export async function localSearch(idx, question, client, extractedDir, { topK = 8, unitBudgetChars = 12000, maxNeighbors = 20 } = {}) {
  if (!idx) return { ok: false, status: "error", reason: "无 CURRENT 版本——先建图" };
  const anchors = anchorEntities(question, idx.entities, topK);
  // 闸①：无锚点零调用拒答（null-query 幻觉防线）
  if (!anchors.length) {
    return { ok: true, mode: "local", status: "refused_no_anchor", calls: 0,
      reason: "图谱中未找到与问题匹配的实体——资料不足，拒答不编造（可改用 background 简报或补资料）", answer: null, evidence: [], units: [] };
  }
  const anchorIds = new Set(anchors.map((a) => a.e.id));
  // 1 跳邻域
  const neighborIds = new Set();
  const rels = [];
  for (const r of idx.relationships) {
    if (anchorIds.has(r.source) || anchorIds.has(r.target)) {
      rels.push(r);
      neighborIds.add(r.source); neighborIds.add(r.target);
    }
  }
  rels.sort((a, b) => b.weight - a.weight || (a.id < b.id ? -1 : 1));
  const entById = new Map(idx.entities.map((e) => [e.id, e]));
  const involved = [...anchorIds, ...[...neighborIds].filter((x) => !anchorIds.has(x)).slice(0, maxNeighbors)];

  // 证据 TextUnit：锚点实体＋关系引用的单元，按出现频次优先，预算内取原文切片
  const unitFreq = new Map();
  for (const id of anchorIds) for (const u of entById.get(id)?.text_unit_ids ?? []) unitFreq.set(u, (unitFreq.get(u) ?? 0) + 2);
  for (const r of rels.slice(0, 40)) for (const u of r.text_unit_ids) unitFreq.set(u, (unitFreq.get(u) ?? 0) + 1);
  const unitById = new Map(idx.textUnits.map((u) => [u.id, u]));
  const orderedUnits = [...unitFreq.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([u]) => unitById.get(u)).filter(Boolean);
  const evidenceUnits = [], slices = [];
  let used = 0;
  for (const u of orderedUnits) {
    const slice = unitSlice(u, extractedDir);
    if (slice == null) continue;
    if (used + slice.length > unitBudgetChars && evidenceUnits.length) break;
    evidenceUnits.push(u); slices.push({ unit: u, text: slice });
    used += slice.length;
    if (used >= unitBudgetChars) break;
  }
  if (!slices.length) {
    return { ok: true, mode: "local", status: "insufficient", calls: 0,
      reason: "锚定到实体但无法读取来源文本单元（corpus 缺失）——资料不足", answer: null, evidence: [], units: [] };
  }

  // 组装上下文：实体描述＋关系＋原文切片（数字的唯一可信来源）
  const lines = ["## 相关实体"];
  for (const id of involved) {
    const e = entById.get(id);
    if (e) lines.push(`- ${e.title}（${e.type}）：${e.description}`);
  }
  lines.push("## 相关关系");
  for (const r of rels.slice(0, 40)) lines.push(`- ${entById.get(r.source)?.title} — ${entById.get(r.target)?.title}：${r.description}`);
  lines.push("## 原文文本单元（数值以此为准）");
  const validUnits = new Set();
  for (const { unit, text } of slices) {
    validUnits.add(unit.id);
    lines.push(`〔单元 ${unit.id}｜${unit.rel_path ?? unit.doc_rel}｜字符 ${unit.start}–${unit.end}〕\n${text}`);
  }
  const context = lines.join("\n");
  const prompt = LOCAL_ANSWER_PROMPT.replace("{question}", () => question).replace("{context}", () => context);
  const r = await client.call([{ role: "user", content: prompt }], { maxTokens: 2048, stage: "local_answer", tag: question.slice(0, 30) });
  const ans = parseJsonTail(r.content);
  const calls = 1;
  if (!ans) return { ok: true, mode: "local", status: "insufficient", calls, reason: "答案回执不可解析", answer: null, evidence: [], units: evidenceUnits.map((u) => u.id) };
  // 闸②：模型自报资料不足
  if (ans.insufficient === true) {
    return { ok: true, mode: "local", status: "insufficient", calls, reason: String(ans.missing || "模型判定资料不足"), answer: null, evidence: [], units: evidenceUnits.map((u) => u.id) };
  }
  const answer = String(ans.answer ?? "");
  const evidence = (Array.isArray(ans.evidence) ? ans.evidence : []).map((x) => ({
    unit_id: String(x.unit_id ?? ""), quote: String(x.quote ?? ""),
  })).filter((x) => validUnits.has(x.unit_id));
  // 闸③：数字回源——答案数字必须能在所给原文切片找到原值
  const evidenceNumbers = extractNumbers(slices.map((s) => s.text).join("\n"));
  const answerNumbers = extractNumbers(answer);
  const unverified = [...answerNumbers].filter((n) => !evidenceNumbers.has(n));
  const unitRefs = evidenceUnits.map((u) => ({ id: u.id, rel_path: u.rel_path ?? u.doc_rel, start: u.start, end: u.end }));
  if (unverified.length) {
    return { ok: true, mode: "local", status: "unverified_number", calls, answer, evidence, units: unitRefs,
      unverifiedNumbers: unverified, reason: `答案含 ${unverified.length} 个无法在证据原文回源的数值（${unverified.slice(0, 5).join("、")}）——不采信，须回 TextUnit/影像定值` };
  }
  return { ok: true, mode: "local", status: "answered", calls, answer, evidence, units: unitRefs, unverifiedNumbers: [] };
}