// 社区分层：自实现确定性 Louvain（局部移动＋聚合两阶段）＋递归细分。
// 为什么：Leiden 上游依赖不装（红线）；Louvain 同族模块度聚类，固定种子＋节点按 id 排序＝
// 同图必同社区（增量＝重建断言的前提）；社区 id＝成员集内容哈希——引用不锚图内序号（增删不漂移）。
// 边界：细分不动点（Louvain 不再分）时按 id 序确定性均分兜底；孤点自成社区（size=1 报告走机械标题省调用）。
import { contentId, mulberry32 } from "./util.mjs";

/** Louvain 局部移动＋聚合。nodes＝[id]（已排序），edges＝[{source,target,weight}]。返回 Map(id→社区标签字符串) */
export function louvain(nodes, edges, seed = 42) {
  const adj = new Map(nodes.map((n) => [n, new Map()]));
  let m2 = 0;
  for (const e of edges) {
    if (e.source === e.target || !adj.has(e.source) || !adj.has(e.target)) continue;
    const w = e.weight ?? 1;
    adj.get(e.source).set(e.target, (adj.get(e.source).get(e.target) ?? 0) + w);
    adj.get(e.target).set(e.source, (adj.get(e.target).get(e.source) ?? 0) + w);
    m2 += 2 * w;
  }
  if (m2 === 0) return new Map(nodes.map((n, i) => [n, `c${i}`])); // 无边图：各点各社区（确定性）

  let currentNodes = [...nodes];
  let currentAdj = adj;
  let currentM2 = m2;
  let mapping = new Map(nodes.map((n) => [n, n])); // 原始节点 → 当前超节点
  const rng = mulberry32(seed);

  for (let level = 0; level < 10; level++) {
    const comm = new Map(currentNodes.map((n) => [n, n]));
    const k = new Map(currentNodes.map((n) => [n, [...currentAdj.get(n).values()].reduce((a, b) => a + b, 0)]));
    const tot = new Map(k); // 社区总度（初始＝各自度）
    // 局部移动：种子洗牌访问序，ΔQ>0 才动；扫到不动点
    let moved = true, passes = 0;
    while (moved && passes < 30) {
      moved = false; passes++;
      const order = [...currentNodes];
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
      for (const n of order) {
        const cn = comm.get(n);
        const kn = k.get(n);
        tot.set(cn, tot.get(cn) - kn);
        const neighborComms = new Map();
        for (const [nb, w] of currentAdj.get(n)) {
          const c = comm.get(nb);
          neighborComms.set(c, (neighborComms.get(c) ?? 0) + w);
        }
        let best = cn, bestGain = (neighborComms.get(cn) ?? 0) - (tot.get(cn) * kn) / currentM2;
        for (const [c, kin] of [...neighborComms.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
          if (c === cn) continue;
          const gain = kin - (tot.get(c) * kn) / currentM2;
          if (gain > bestGain + 1e-12) { best = c; bestGain = gain; }
        }
        comm.set(n, best);
        tot.set(best, (tot.get(best) ?? 0) + kn);
        if (best !== cn) moved = true;
      }
    }
    // 社区重编号（按成员最小 id 排序，确定性）
    const groups = new Map();
    for (const n of currentNodes) {
      const c = comm.get(n);
      if (!groups.has(c)) groups.set(c, []);
      groups.get(c).push(n);
    }
    const sorted = [...groups.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
    if (sorted.length === currentNodes.length) break; // 无聚合收益，收敛
    const relabel = new Map();
    sorted.forEach((members, i) => { for (const n of members) relabel.set(n, `L${level}c${i}`); });
    // 更新原始映射
    for (const [orig, superNode] of mapping) mapping.set(orig, relabel.get(superNode));
    // 聚合超图
    const superAdj = new Map(sorted.map((_, i) => [`L${level}c${i}`, new Map()]));
    let superM2 = 0;
    for (const [n, nbs] of currentAdj) {
      const ca = relabel.get(n);
      for (const [nb, w] of nbs) {
        const cb = relabel.get(nb);
        superAdj.get(ca).set(cb, (superAdj.get(ca).get(cb) ?? 0) + w);
        superM2 += w;
      }
    }
    currentNodes = [...superAdj.keys()];
    currentAdj = superAdj;
    currentM2 = superM2;
    if (sorted.length === 1) break;
  }
  return mapping;
}

/**
 * 分层社区：level 0 全图 Louvain；size>maxSize 的社区递归细分（诱导子图）。
 * 返回 {communities:[{id,level,parent,children,entity_ids,relationship_ids,text_unit_ids,size}], entityCommunities:Map(entId→[ids 由粗到细])}
 */
export function hierarchicalCommunities(entities, relationships, { maxSize = 12, maxDepth = 3, seed = 42 } = {}) {
  const entIds = entities.map((e) => e.id).sort();
  const adjEdges = relationships.map((r) => ({ source: r.source, target: r.target, weight: r.weight ?? 1 }));
  const communities = [];
  const entityCommunities = new Map(entIds.map((id) => [id, []]));

  const emit = (members, level, parent) => {
    members = [...members].sort();
    const id = contentId("com-", `${level}\u0000${members.join(",")}`);
    const memberSet = new Set(members);
    const innerRels = relationships.filter((r) => memberSet.has(r.source) && memberSet.has(r.target)).map((r) => r.id).sort();
    const units = new Set();
    for (const e of entities) if (memberSet.has(e.id)) for (const u of e.text_unit_ids) units.add(u);
    const com = { id, level, parent: parent ?? null, children: [], entity_ids: members, relationship_ids: innerRels, text_unit_ids: [...units].sort(), size: members.length };
    communities.push(com);
    for (const m of members) entityCommunities.get(m)?.push(id);
    if (parent) communities.find((c) => c.id === parent)?.children.push(id);
    if (members.length > maxSize && level < maxDepth) {
      const subEdges = adjEdges.filter((e) => memberSet.has(e.source) && memberSet.has(e.target));
      const labels = louvain(members, subEdges, seed + level + 1);
      const groups = new Map();
      for (const m of members) {
        const l = labels.get(m);
        if (!groups.has(l)) groups.set(l, []);
        groups.get(l).push(m);
      }
      let parts = [...groups.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
      if (parts.length <= 1) {
        // 细分不动点：按 id 序确定性均分（兜底，保持 maxSize 约束）
        const n = Math.ceil(members.length / maxSize);
        parts = Array.from({ length: n }, (_, i) => members.slice(i * Math.ceil(members.length / n), (i + 1) * Math.ceil(members.length / n)));
      }
      for (const p of parts) emit(p, level + 1, id);
    }
    return id;
  };

  const labels = louvain(entIds, adjEdges, seed);
  const groups = new Map();
  for (const id of entIds) {
    const l = labels.get(id);
    if (!groups.has(l)) groups.set(l, []);
    groups.get(l).push(id);
  }
  for (const members of [...groups.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) emit(members, 0, null);
  communities.sort((a, b) => a.level - b.level || (a.id < b.id ? -1 : 1));
  for (const c of communities) c.children.sort();
  return { communities, entityCommunities };
}

/** 社区报告复用判定（增量）：成员 Jaccard≥0.8 且无 dirty 成员且子社区全复用 → 复用旧报告 */
export function communityReuse(oldCom, newMembers, dirtyEntities, reusedChildren) {
  const oldSet = new Set(oldCom.entity_ids);
  const newSet = new Set(newMembers);
  if ([...newSet].some((m) => dirtyEntities.has(m))) return false;
  let inter = 0;
  for (const m of newSet) if (oldSet.has(m)) inter++;
  const jaccard = inter / (oldSet.size + newSet.size - inter || 1);
  if (jaccard < 0.8) return false;
  return (oldCom.children ?? []).every((c) => reusedChildren.has(c));
}