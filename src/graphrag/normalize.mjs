// 实体归一化后处理（contract_linker 三档裁决同构：自动/模型/人工）。
// 为什么：p0c 实证 15 种公司写法 100% 源自 OCR 而非模型改写——改 prompt 治不了，必须后处理；
// 角色词（甲方/招标人…）改型不删（关系还要用）；裸短编号丢弃；分公司≠总公司永不自动并。
// 边界：拿不准不并（留人工裁决清单）；模型档批量裁决有上限，超限落人工档；全程确定性。
import { foldWidth, similarity, trigrams } from "./util.mjs";
import { NORMALIZE_ADJUDICATE_PROMPT } from "./prompts.mjs";
import { parseJsonTail } from "./model.mjs";

// 通用商务角色词（跨行业通用，非项目词）：命中改型为 岗位/角色
export const ROLE_WORDS = new Set([
  "甲方", "乙方", "丙方", "招标人", "投标人", "供应商", "采购人", "采购方", "发包方", "承包方",
  "招标代理机构", "代理机构", "项目经理", "项目负责人", "负责人", "联系人", "法定代表人", "授权代表",
  "用人单位", "劳动者", "员工", "服务人员", "经办人", "审批人", "复核人", "编制人", "签收人",
]);
const BRANCH_SUFFIX = /(分公司|子公司|分部|办事处|部门|项目部|中心)$/;

/** 规则归一化：全角→半角、空白剥离、括号统一、首尾标点剥离（CJK 本体不动） */
export function ruleNormalize(title) {
  let t = foldWidth(String(title ?? "")).replace(/\s+/g, "");
  t = t.replace(/（/g, "(").replace(/）/g, ")").replace(/【/g, "[").replace(/】/g, "]");
  t = t.replace(/^[·•\-—–:：,，.。;；"'“”‘’()（）]+|[·•\-—–:：,，.。;；"'“”‘’]+$/g, "");
  return t;
}

/** 类型清洗：角色词改型；裸短编号丢弃；长证号/编号归单据并标记。返回 {type, flags, drop} */
export function cleanType(title, type) {
  const flags = [];
  if (ROLE_WORDS.has(title)) return { type: "岗位/角色", flags: ["generic_role"], drop: false };
  if (/^\d{1,3}$/.test(title)) return { type, flags, drop: true };
  if (/^\d{17}[\dXx]$/.test(title)) return { type: "单据/文件", flags: ["identifier"], drop: false };
  if (/^[A-Za-z0-9\-]{8,}$/.test(title) && /\d/.test(title)) return { type: "单据/文件", flags: ["identifier"], drop: false };
  return { type, flags, drop: false };
}

/** 候选对分块：同型＋共享 ≥2 个 3-gram（避免 O(n²) 全对编辑距离） */
export function candidatePairs(names) {
  const index = new Map();
  for (const n of names) {
    for (const g of trigrams(n)) {
      if (!index.has(g)) index.set(g, []);
      index.get(g).push(n);
    }
  }
  const count = new Map();
  for (const group of index.values()) {
    for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
      const k = group[i] < group[j] ? `${group[i]}\u0000${group[j]}` : `${group[j]}\u0000${group[i]}`;
      count.set(k, (count.get(k) ?? 0) + 1);
    }
  }
  return [...count.entries()].filter(([, c]) => c >= 2).map(([k]) => k.split("\u0000")).sort();
}

/** 自动档守卫：分公司/子公司后缀包含关系永不自动并（不同法人/核算主体） */
export function branchGuard(a, b) {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return long.startsWith(short) && BRANCH_SUFFIX.test(long.slice(short.length));
}

/**
 * 归一化主流程。mentions＝[{title,type,description,source_id}]（按单元序）。
 * client 可选（模型档）；无 client 时模型档候选全部落人工档。
 * 返回 {clusters, aliasMap, adjudications, dropped}
 *  - clusters: [{key,title,type,variants:[{title,count}],mentions:[…],flags:[…]}]（按 key 排序）
 *  - aliasMap: Map("规则归一化名\u0000型" → cluster key)
 */
export async function normalizeEntities(mentions, { client = null, autoThreshold = 0.86, modelLow = 0.75, maxModelPairs = 200, pairBatch = 20 } = {}) {
  // 1) 规则归一化＋类型清洗 → 精确聚簇
  const byKey = new Map();
  const dropped = [];
  for (const m of mentions) {
    const title = ruleNormalize(m.title);
    if (!title) { dropped.push({ title: m.title, reason: "空名" }); continue; }
    const ct = cleanType(title, m.type || "未分类");
    if (ct.drop) { dropped.push({ title: m.title, reason: "裸短编号" }); continue; }
    const key = `${title}\u0000${ct.type}`;
    if (!byKey.has(key)) byKey.set(key, { title, type: ct.type, variants: new Map(), mentions: [], flags: new Set(ct.flags) });
    const c = byKey.get(key);
    c.variants.set(m.title, (c.variants.get(m.title) ?? 0) + 1);
    c.mentions.push({ ...m, norm_title: title });
    for (const f of ct.flags) c.flags.add(f);
  }

  // 2) 同型候选对 → 自动档 / 模型档 / 人工档
  const byType = new Map();
  for (const [key, c] of byKey) {
    if (!byType.has(c.type)) byType.set(c.type, []);
    byType.get(c.type).push(key);
  }
  const autoMerges = [], modelPairs = [], manual = [];
  for (const [type, keys] of [...byType.entries()].sort()) {
    const names = keys.map((k) => k.split("\u0000")[0]).sort();
    if (type === "人员") {
      // 人员短名 3-gram 分块失效（2字名零共享 gram）：按（长度＋首字）/（长度＋尾字）分桶出候选
      const seen = new Set();
      const buckets = new Map();
      for (const n of names) {
        for (const bk of [`L${n.length}F${n[0]}`, `L${n.length}T${n.at(-1)}`]) {
          if (!buckets.has(bk)) buckets.set(bk, []);
          buckets.get(bk).push(n);
        }
      }
      for (const group of buckets.values()) {
        for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
          const [a, b] = group[i] < group[j] ? [group[i], group[j]] : [group[j], group[i]];
          const pk = `${a}\u0000${b}`;
          if (seen.has(pk)) continue;
          seen.add(pk);
          if (a.length === b.length && a.length >= 2 && similarity(a, b) >= 0.5) {
            // 人员一字差可能是两个人——一律模型档/人工档，不自动并
            modelPairs.push({ a: `${a}\u0000${type}`, b: `${b}\u0000${type}`, sim: similarity(a, b), reason: "人员一字差" });
          }
        }
      }
      continue;
    }
    for (const [a, b] of candidatePairs(names)) {
      const sim = similarity(a, b);
      const ka = `${a}\u0000${type}`, kb = `${b}\u0000${type}`;
      if (a.length < 6 || b.length < 6) continue;
      if (branchGuard(a, b)) { manual.push({ a: ka, b: kb, sim, tier: "manual", reason: "总分机构包含关系，不自动并" }); continue; }
      if (sim >= autoThreshold) autoMerges.push({ a: ka, b: kb, sim });
      else if (sim >= modelLow) modelPairs.push({ a: ka, b: kb, sim, reason: "中间相似度" });
    }
  }

  // 3) 并查集（自动档）；canonical＝提及多者，平手取长者，再平手取字典序小
  const parent = new Map([...byKey.keys()].map((k) => [k, k]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const merge = (ka, kb) => {
    const ra = find(ka), rb = find(kb);
    if (ra === rb) return;
    const ca = byKey.get(ra), cb = byKey.get(rb);
    const na = ca.mentions.length, nb = cb.mentions.length;
    let keep = ra, drop = rb;
    if (nb > na || (nb === na && (cb.title.length > ca.title.length || (cb.title.length === ca.title.length && cb.title < ca.title)))) { keep = rb; drop = ra; }
    parent.set(drop, keep);
  };
  for (const m of autoMerges.sort((x, y) => (x.a + x.b < y.a + y.b ? -1 : 1))) merge(m.a, m.b);

  // 4) 模型档（批量裁决，缓存经 client；超限/无 client 落人工档）
  const adjudications = [...manual];
  const pairsSorted = modelPairs.sort((x, y) => (x.a + x.b < y.a + y.b ? -1 : 1));
  const toModel = client ? pairsSorted.slice(0, maxModelPairs) : [];
  for (const p of pairsSorted.slice(client ? maxModelPairs : 0)) adjudications.push({ ...p, tier: "manual", reason: p.reason + (client ? "（超模型档上限）" : "（无模型档）") });
  for (let i = 0; i < toModel.length; i += pairBatch) {
    const batch = toModel.slice(i, i + pairBatch);
    const pairsText = batch.map((p, j) => `${j}. [${p.a.split("\u0000")[1]}] 「${p.a.split("\u0000")[0]}」 vs 「${p.b.split("\u0000")[0]}」`).join("\n");
    const prompt = NORMALIZE_ADJUDICATE_PROMPT.replace("{pairs}", () => pairsText);
    let verdicts = null;
    try {
      const r = await client.call([{ role: "user", content: prompt }], { maxTokens: 2048, stage: "normalize", tag: `batch${i / pairBatch}` });
      verdicts = parseJsonTail(r.content)?.verdicts ?? null;
    } catch { /* 裁决失败保守落人工 */ }
    for (let j = 0; j < batch.length; j++) {
      const p = batch[j];
      const v = Array.isArray(verdicts) ? verdicts.find((x) => x.i === j) : null;
      if (v?.same === "Y") { merge(p.a, p.b); adjudications.push({ ...p, tier: "model", verdict: "Y", model_reason: String(v.reason ?? "").slice(0, 60) }); }
      else adjudications.push({ ...p, tier: v ? "model" : "manual", verdict: v?.same ?? null, model_reason: v ? String(v.reason ?? "").slice(0, 60) : "模型档裁决失败/缺回执，保守不并" });
    }
  }

  // 5) 汇总聚簇（确定性排序）
  const merged = new Map();
  for (const key of [...byKey.keys()].sort()) {
    const root = find(key);
    const c = byKey.get(key);
    if (!merged.has(root)) merged.set(root, { key: root, title: byKey.get(root).title, type: byKey.get(root).type, variants: new Map(), mentions: [], flags: new Set() });
    const m = merged.get(root);
    for (const [t, n] of c.variants) m.variants.set(t, (m.variants.get(t) ?? 0) + n);
    m.mentions.push(...c.mentions);
    for (const f of c.flags) m.flags.add(f);
  }
  const clusters = [...merged.values()].sort((a, b) => (a.key < b.key ? -1 : 1)).map((c) => ({
    key: c.key, title: c.title, type: c.type,
    variants: [...c.variants.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([title, count]) => ({ title, count })),
    mentions: c.mentions, flags: [...c.flags].sort(),
  }));
  const aliasMap = new Map();
  for (const c of clusters) for (const key of byKey.keys()) if (find(key) === c.key) aliasMap.set(key, c.key);
  return { clusters, aliasMap, adjudications, dropped };
}