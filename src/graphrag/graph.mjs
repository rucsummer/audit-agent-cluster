// 图构建：抽取缓存 → 实体/关系表（借 _graphrag_ref data_model 字段，自实现）。
// 为什么：图＝缓存的纯函数——同缓存集必产出字节级相同的表（增量＝重建可断言）；
// 不做减法补丁：删除/修改文档后从剩余缓存整体重算（研究§1.2 引用计数语义的函数式等价）。
// 边界：悬空关系（端点归一化后仍无实体）丢弃留痕，不造实体；端点歧义按提及数确定性消解并标记。
import { contentId } from "./util.mjs";
import { ruleNormalize } from "./normalize.mjs";

/** 端点消解：关系只带名不带型——先按同窗实体定型，再全图唯一名，再多型取提及多者（标记歧义） */
function resolveEndpoint(rawTitle, sourceId, norm, titleIndex, windowTypes) {
  const title = ruleNormalize(rawTitle);
  if (!title) return null;
  const wt = windowTypes.get(sourceId)?.get(title);
  if (wt) {
    const key = norm.aliasMap.get(`${title}\u0000${wt}`);
    if (key) return { key, ambiguous: false };
  }
  const candidates = titleIndex.get(title) ?? [];
  if (!candidates.length) return null;
  if (candidates.length === 1) return { key: candidates[0].key, ambiguous: false };
  const best = [...candidates].sort((a, b) => b.mentions.length - a.mentions.length || (a.key < b.key ? -1 : 1))[0];
  return { key: best.key, ambiguous: true };
}

/**
 * extractionResults＝Map(unit_id→{entities,relationships})（按 manifest 单元序传入数组保确定性）。
 * norm＝normalizeEntities 输出。返回 {entities, relationships, dangling, ambiguous, stats}。
 */
export function buildGraph(unitResults, norm) {
  const clustersByKey = norm.clusters;
  // 名→聚簇索引（含变体归一化名）：端点消解 O(1) 查，避免逐关系全表扫
  const titleIndex = new Map();
  for (const c of clustersByKey) {
    const names = new Set([c.title, ...c.variants.map((v) => ruleNormalize(v.title))]);
    for (const n of names) {
      if (!titleIndex.has(n)) titleIndex.set(n, []);
      titleIndex.get(n).push(c);
    }
  }
  // 同窗实体类型索引（端点消解第一优先）
  const windowTypes = new Map();
  for (const { unit_id, entities } of unitResults) {
    const m = new Map();
    for (const e of entities ?? []) {
      const t = ruleNormalize(e.title);
      if (t && !m.has(t)) m.set(t, e.type || "未分类");
    }
    windowTypes.set(unit_id, m);
  }

  // 实体表：描述去重保序（首次出现序），text_unit_ids 排序去重
  const entities = clustersByKey.map((c) => {
    const descs = [];
    const seen = new Set();
    const units = new Set();
    for (const m of c.mentions) {
      const d = String(m.description ?? "").trim();
      if (d && !seen.has(d)) { seen.add(d); descs.push(d); }
      units.add(m.source_id);
    }
    return {
      id: contentId("ent-", c.key),
      title: c.title,
      type: c.type,
      descriptions: descs,
      description: descs.join("；"),
      variants: c.variants,
      flags: c.flags,
      text_unit_ids: [...units].sort(),
      degree: 0,
    };
  });
  const entById = new Map(entities.map((e) => [e.id, e]));
  const keyToId = new Map(clustersByKey.map((c) => [c.key, contentId("ent-", c.key)]));

  // 关系表：无向去重（端点 id 排序），weight＝提及权重和（官方合并语义），描述去重保序
  const relByPair = new Map();
  const dangling = [], ambiguous = [];
  for (const { unit_id, relationships } of unitResults) {
    for (const r of relationships ?? []) {
      const s = resolveEndpoint(r.source, unit_id, norm, titleIndex, windowTypes);
      const t = resolveEndpoint(r.target, unit_id, norm, titleIndex, windowTypes);
      if (!s || !t) { dangling.push({ unit_id, source: r.source, target: r.target, missing: !s ? "source" : "target" }); continue; }
      if (s.key === t.key) continue; // 自环（归一化后同实体）不入图
      if (s.ambiguous || t.ambiguous) ambiguous.push({ unit_id, source: r.source, target: r.target });
      const [a, b] = [keyToId.get(s.key), keyToId.get(t.key)].sort();
      if (!relByPair.has(`${a}\u0000${b}`)) relByPair.set(`${a}\u0000${b}`, { source: a, target: b, weight: 0, descs: [], seen: new Set(), units: new Set() });
      const rel = relByPair.get(`${a}\u0000${b}`);
      rel.weight += Number.isFinite(r.weight) ? r.weight : 1;
      const d = String(r.description ?? "").trim();
      if (d && !rel.seen.has(d)) { rel.seen.add(d); rel.descs.push(d); }
      rel.units.add(unit_id);
    }
  }
  const relationships = [...relByPair.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([k, r]) => {
    entById.get(r.source).degree++;
    entById.get(r.target).degree++;
    return {
      id: contentId("rel-", k),
      source: r.source, target: r.target,
      weight: +r.weight.toFixed(3),
      descriptions: r.descs,
      description: r.descs.join("；"),
      text_unit_ids: [...r.units].sort(),
      rank: r.units.size,
    };
  });
  entities.sort((a, b) => (a.id < b.id ? -1 : 1));
  return {
    entities, relationships, dangling, ambiguous,
    stats: { entities: entities.length, relationships: relationships.length, dangling: dangling.length, ambiguous: ambiguous.length },
  };
}