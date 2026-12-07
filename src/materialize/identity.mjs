// 身份映射（thread-once）：跨源人员/实体身份归一——一次映射处处复用（立项方案 §3.2）。
// 为什么：对齐判断每程序重做一遍是实测痛点（认表 30–40min 大头）；语义判断确认后冻结成词典，只付一次。
// 复用：graphrag/normalize（规则归一化＋人员一字差不自动并＋三档裁决）；graphrag/util（内容寻址 id/相似度）。
// 键纪律：有效证件号＝最强确定性键（exact_id）；规则归一化名＝次级键（normalized）；
//   不同有效证件号永不自动并（同名不同证号→冲突复核行）；人工 diff 裁决最强（永不合并）；
//   人工 same 裁决可跨证件号（如换证），标 flags 留痕。拿不准不并，留人工裁决队列（contract_linker 三档同构）。
// 复核带（§10 默认②待用户确认）：核心风险深核（core：冲突/语义档/核心源→人裁决后才冻结）；
//   辅助浅核（aux：确定性档自动可用＋确定性抽样复核）。
// 边界：本模块纯函数（mentions 进→映射出），不写盘不读库；落盘/ingest 归 CLI（runner 单写者）。
import { ruleNormalize, normalizeEntities } from "../graphrag/normalize.mjs";
import { contentId, mulberry32 } from "../graphrag/util.mjs";

/** 证件号归一：剥空白/分隔符，X 大写；18 位合法才作键。噪声串中提取候选并标 noisy。 */
export function normalizeIdNumber(s) {
  if (s == null) return { id: null, noisy: false };
  const raw = String(s).trim();
  if (!raw || /^(none|null|nan|无|空)$/i.test(raw)) return { id: null, noisy: false };
  const compact = raw.replace(/[\s\-—–·.。]/g, "").toUpperCase();
  if (/^\d{17}[\dX]$/.test(compact)) return { id: compact, noisy: false };
  const m = compact.match(/\d{17}[\dX]/);
  if (m) return { id: m[0], noisy: true };
  return { id: null, noisy: false };
}

const nameKey = (norm) => `name:${norm}`;
const idKey = (id) => `id:${id}`;

/** 从表行收集 mentions（spec 驱动列映射，列名是运行配置不是代码——通用零项目词）。
 *  spec.sources: [{role, name_column, name_columns?, id_column?, locator_columns?, period_column?}]
 *  rowsByRole: Map(role → rows[])。一行可带多写法（name_columns/aliases）＋证件号＝预对齐源（如键映射表）。 */
export function collectMentions(rowsByRole, spec) {
  const mentions = [];
  for (const src of spec.sources ?? []) {
    const rows = rowsByRole.get(src.role) ?? [];
    rows.forEach((row, i) => {
      const names = [];
      if (src.name_column && row[src.name_column] != null) names.push(String(row[src.name_column]));
      for (const c of src.name_columns ?? []) if (row[c] != null && String(row[c]).trim()) names.push(String(row[c]));
      const clean = names.map((n) => n.trim()).filter(Boolean);
      if (!clean.length) return;
      const locator = (src.locator_columns ?? []).map((c) => row[c]).filter((v) => v != null && String(v).trim()).join("｜");
      mentions.push({
        name: clean[0], aliases: clean.slice(1),
        id_number: src.id_column ? row[src.id_column] : null,
        source_role: src.role,
        locator: locator || `${src.table ?? src.role}#行${i + 1}`,
        period: src.period_column ? row[src.period_column] : null,
      });
    });
  }
  return mentions;
}

/** P2 图先验：gr_entities 人员簇→mentions（变体＝别名，text_unit_ids＝出处）。图簇已归一，直接作先验键。 */
export function graphPriorMentions(entityRows, { typeFilter = "人员", role = "graph" } = {}) {
  const out = [];
  for (const e of entityRows ?? []) {
    if (typeFilter && e.type !== typeFilter) continue;
    const variants = Array.isArray(e.variants) ? e.variants.map((v) => v.title) : [];
    const units = Array.isArray(e.text_unit_ids) ? e.text_unit_ids : [];
    out.push({
      name: e.title, aliases: variants.filter((v) => v && v !== e.title),
      id_number: null, source_role: role,
      locator: units.length ? `text_units:${units.slice(0, 6).join(",")}` : `entity:${e.id}`,
      unit_id: units[0] ?? null, graph_entity_id: e.id ?? null,
    });
  }
  return out;
}

/** 并查集＋证件号约束：不同有效证件号永不自动并；人工 diff 对永不并；人工 same 可跨证号（留痕）。 */
function makeUnion() {
  const parent = new Map();
  const ids = new Map();      // root → Set(有效证件号)
  const forbidden = [];       // [keyA, keyB] 人工 diff
  const ensure = (k) => { if (!parent.has(k)) { parent.set(k, k); ids.set(k, new Set(k.startsWith("id:") ? [k.slice(3)] : [])); } };
  const find = (x) => { ensure(x); while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const wouldMixIds = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra === rb) return false;
    const sa = ids.get(ra), sb = ids.get(rb);
    if (!sa.size || !sb.size) return false;
    for (const x of sb) if (!sa.has(x)) return true;
    return false;
  };
  const violatesDiff = (a, b) => {
    const ra = find(a), rb = find(b);
    return forbidden.some(([x, y]) => (find(x) === ra && find(y) === rb) || (find(x) === rb && find(y) === ra));
  };
  const merge = (a, b) => {
    ensure(a); ensure(b);
    const ra = find(a), rb = find(b);
    if (ra === rb) return true;
    const sa = ids.get(ra), sb = ids.get(rb);
    const merged = new Set([...sa, ...sb]);
    // 确定性根选择：键字典序小者为根（与提及数无关——根只影响内部，canonical 另算）
    const [keep, drop] = ra < rb ? [ra, rb] : [rb, ra];
    parent.set(drop, keep);
    ids.set(keep, merged); ids.delete(drop);
    return true;
  };
  return { ensure, find, merge, wouldMixIds, violatesDiff, forbidden, ids };
}

/**
 * 身份映射主流程（纯函数，确定性）。
 * mentions: [{name, aliases?, id_number?, source_role, locator, period?, unit_id?}]
 * opts: {entityType, dictionary（冻结词典 entries）, client（模型档可选）, coreRoles（核心源角色）,
 *        autoThreshold/modelLow/maxModelPairs（透传 normalizeEntities）, shallowSampleRate, seed}
 * 返回 {rows, adjudications, review, stats}：
 *  rows＝identity_map（person_key/canonical_name/id_numbers/aliases/method/confidence/review_tier/review_status/flags/evidence）
 *  adjudications＝人工裁决队列（含冲突行）；review＝{deep（core 待裁）, shallow_sample（aux 抽样）}
 */
export async function buildIdentityMap(mentions, opts = {}) {
  const {
    entityType = "人员", dictionary = [], client = null, coreRoles = [],
    shallowSampleRate = 0.1, seed = 42, maxModelPairs = 200, stopNames = [], stopPatterns = [],
  } = opts;
  const core = new Set(coreRoles);
  // 停用名过滤（占位符/噪声不是身份：「无」「（空值）」等共享占位名会把不同人假并——spec 声明，通用机制）
  const stopSet = new Set(stopNames);
  const stopRes = stopPatterns.map((p) => new RegExp(p));
  const isStop = (n) => { const t = String(n ?? "").trim(); return !t || stopSet.has(t) || stopRes.some((re) => re.test(t)); };
  mentions = mentions.map((m) => ({ ...m, name: isStop(m.name) ? null : m.name, aliases: (m.aliases ?? []).filter((a) => !isStop(a)) })).filter((m) => m.name || m.aliases.length || normalizeIdNumber(m.id_number).id);
  for (const m of mentions) if (!m.name) m.name = m.aliases.shift();
  // 确定性排序（内容寻址幂等前提：同 mention 集任何输入序→同产出）
  mentions = [...mentions].sort((a, b) => {
    const ka = `${a.source_role}\u0000${a.locator ?? ""}\u0000${a.name}`;
    const kb = `${b.source_role}\u0000${b.locator ?? ""}\u0000${b.name}`;
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  const U = makeUnion();
  const keyMentions = new Map();   // key → mentions[]（证据与 canonical 票）
  const keyRoles = new Map();      // key → Set(role)
  const conflicts = [];            // 冲突复核行（core 深核）
  const dictSame = dictionary.filter((e) => e.verdict === "same");
  const dictDiff = dictionary.filter((e) => e.verdict === "diff");

  const attach = (k, m) => {
    U.ensure(k);
    if (!keyMentions.has(k)) keyMentions.set(k, []);
    keyMentions.get(k).push(m);
    if (!keyRoles.has(k)) keyRoles.set(k, new Set());
    keyRoles.get(k).add(m.source_role);
  };

  // 1) 键登记：名键（归一化）＋证件号键；mention 内名↔证号共现链接
  const mentionKeys = [];
  for (const m of mentions) {
    const names = [m.name, ...(m.aliases ?? [])].map((n) => ruleNormalize(n)).filter(Boolean);
    const { id, noisy } = normalizeIdNumber(m.id_number);
    const nk = [...new Set(names)].map(nameKey);
    for (const k of nk) attach(k, m);
    if (id) {
      const ik = idKey(id);
      attach(ik, m);
      if (noisy) conflicts.push({ type: "证件号噪声", keys: [ik], detail: `原始值含噪声字符：${String(m.id_number).slice(0, 40)}`, source_role: m.source_role, locator: m.locator });
    }
    mentionKeys.push({ m, nk, ik: id ? idKey(id) : null, id });
  }

  // 2) 人工 diff 裁决＝最强约束（永不合并）
  for (const e of dictDiff) {
    for (const k of e.keys) U.ensure(k);
    if (e.keys.length === 2) U.forbidden.push([e.keys[0], e.keys[1]]);
  }

  // 3) 人工 same 裁决（冻结词典）——可跨证件号（换证等），标 flags
  const frozenKeys = new Set();
  for (const e of dictSame) {
    for (const k of e.keys) { U.ensure(k); frozenKeys.add(k); }
    for (let i = 1; i < e.keys.length; i++) {
      if (U.wouldMixIds(e.keys[0], e.keys[i])) {
        conflicts.push({ type: "人工same跨证件号", keys: [e.keys[0], e.keys[i]], detail: `词典裁决 ${e.entry_id}（${e.by}）确认同人，证件号不同——留痕`, source_role: "dictionary", locator: e.entry_id });
      }
      U.merge(e.keys[0], e.keys[i]);
    }
  }

  // 4) 证件号精确档（exact_id）：同证号的名键并；不同证号永不自动并（守卫）
  for (const { nk, ik } of mentionKeys) {
    if (!ik) continue;
    for (const k of nk) {
      if (U.violatesDiff(ik, k)) { conflicts.push({ type: "人工diff与证号冲突", keys: [ik, k], detail: "证号共现但人工裁决不同人——需复核证件号", source_role: "identity", locator: "" }); continue; }
      if (U.wouldMixIds(ik, k)) { conflicts.push({ type: "同名不同证件号", keys: [ik, k], detail: "名键已关联其他有效证件号——可能是两个人，不自动并，待人工裁决", source_role: "identity", locator: "" }); continue; }
      U.merge(ik, k);
    }
  }

  // 5) 规则归一化档（normalized）：同名键并（守卫：不同证号不并→同名不同证号冲突行）
  // 名键按归一化名聚（同键天然同簇）；跨写法别名经 mention 共现已连——此处补同名跨 mention 合并
  const nameGroups = new Map();
  for (const k of keyMentions.keys()) {
    if (!k.startsWith("name:")) continue;
    const norm = k.slice(5);
    if (!nameGroups.has(norm)) nameGroups.set(norm, []);
    nameGroups.get(norm).push(k);
  }
  // （同名跨 mention 天然同键；同名不同证号的拆分守卫已在第 4 步证号共现处执行）

  // 6) 模糊/语义档：复用 normalizeEntities 人员候选（一字差不自动并）；client 可选模型裁决
  const distinctNames = [...nameGroups.keys()].sort();
  const nameMentions = distinctNames.map((n) => ({ title: n, type: entityType, description: "", source_id: "identity" }));
  const norm = await normalizeEntities(nameMentions, { client, maxModelPairs });
  const adjudications = [];
  for (const a of norm.adjudications) {
    const ka = nameKey(a.a.split("\u0000")[0]), kb = nameKey(a.b.split("\u0000")[0]);
    if (!keyMentions.has(ka) || !keyMentions.has(kb)) continue;
    if (U.find(ka) === U.find(kb)) { adjudications.push({ ...a, keys: [ka, kb], status: "resolved_prior", review_tier: "core" }); continue; } // 证号/词典已并→不再待裁
    if (a.tier === "model" && a.verdict === "Y") {
      if (!U.violatesDiff(ka, kb) && !U.wouldMixIds(ka, kb)) {
        U.merge(ka, kb);
        adjudications.push({ ...a, keys: [ka, kb], status: "model_merged", review_tier: "core" });
        continue;
      }
      conflicts.push({ type: "模型裁决与证件号冲突", keys: [ka, kb], detail: "模型判同人但证件号约束拒绝——待人工", source_role: "identity", locator: "" });
    }
    adjudications.push({ ...a, keys: [ka, kb], status: a.tier === "manual" ? "pending_human" : `model_${a.verdict ?? "fail"}`, review_tier: "core" });
  }

  // 7) 汇总簇 → identity_map 行
  const comps = new Map(); // root → {keys, mentions, roles, ids}
  for (const k of keyMentions.keys()) {
    const r = U.find(k);
    if (!comps.has(r)) comps.set(r, { keys: [], mentions: [], roles: new Set(), ids: new Set() });
    const c = comps.get(r);
    c.keys.push(k);
    c.mentions.push(...keyMentions.get(k));
    for (const role of keyRoles.get(k)) c.roles.add(role);
    if (k.startsWith("id:")) c.ids.add(k.slice(3));
  }
  // mention 去重（同 mention 经多键挂同簇）
  for (const c of comps.values()) {
    const seen = new Set();
    c.mentions = c.mentions.filter((m) => { const id = `${m.source_role}\u0000${m.locator}\u0000${m.name}`; if (seen.has(id)) return false; seen.add(id); return true; });
  }

  const rows = [];
  const deep = [], shallowPool = [];
  for (const [root, c] of [...comps.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    // canonical：单证号→证号键；否则名键按提及数→长度→字典序（normalizeEntities 同规）
    const nameKeys = c.keys.filter((k) => k.startsWith("name:"));
    const idKeys = c.keys.filter((k) => k.startsWith("id:")).sort();
    let canonicalKey;
    if (idKeys.length === 1) canonicalKey = idKeys[0];
    else {
      const voted = nameKeys.map((k) => ({ k, n: keyMentions.get(k).length })).sort((a, b) => b.n - a.n || b.k.length - a.k.length || (a.k < b.k ? -1 : 1));
      canonicalKey = voted[0]?.k ?? idKeys[0] ?? root;
    }
    const person_key = contentId("per-", canonicalKey);
    // canonical_name：词典指定 > 提及最多的归一化名
    const dictEntry = dictSame.find((e) => e.keys.some((k) => U.find(k) === root));
    const nameVotes = new Map();
    for (const m of c.mentions) for (const n of [m.name, ...(m.aliases ?? [])]) { const t = ruleNormalize(n); if (t) nameVotes.set(t, (nameVotes.get(t) ?? 0) + 1); }
    const canonical_name = dictEntry?.canonical_name || [...nameVotes.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0] || canonicalKey.slice(5);
    // aliases：各源写法（原文）＋归一化名＋出处
    const aliasMap = new Map();
    for (const m of c.mentions) for (const n of [m.name, ...(m.aliases ?? [])]) {
      const raw = String(n).trim(); if (!raw) continue;
      if (!aliasMap.has(raw)) aliasMap.set(raw, { name: raw, norm: ruleNormalize(raw), count: 0, sources: new Set() });
      const a = aliasMap.get(raw); a.count++; a.sources.add(m.source_role);
    }
    const aliases = [...aliasMap.values()].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)).map((a) => ({ name: a.name, norm: a.norm, count: a.count, sources: [...a.sources].sort() }));
    // method / confidence
    const compConflicts = conflicts.filter((cf) => cf.keys.some((k) => U.find(k) === root));
    const hasFrozen = c.keys.some((k) => frozenKeys.has(k));
    const pendingAdj = adjudications.filter((a) => a.status === "pending_human" && a.keys.some((k) => U.find(k) === root));
    const method = hasFrozen ? "frozen" : idKeys.length ? "exact_id" : (aliases.length > 1 ? "normalized" : "single");
    const flags = [...new Set(compConflicts.map((cf) => cf.type))].sort();
    if (dictEntry?.canonical_name) flags.push("词典指定名");
    // 复核带判定：冲突/待裁→core 深核；核心源参与→core；其余 aux 浅核
    const tier = (compConflicts.length || pendingAdj.length) ? "core" : ([...c.roles].some((r) => core.has(r)) ? "core" : "aux");
    const review_status = pendingAdj.length || compConflicts.length ? "pending_human" : (hasFrozen ? "frozen" : "auto_ok");
    const confidence = compConflicts.length ? "low" : (idKeys.length ? "high" : (pendingAdj.length ? "low" : "medium"));
    const evidence = c.mentions.slice(0, 20).map((m) => ({ source_role: m.source_role, locator: String(m.locator ?? "").slice(0, 120), ...(m.unit_id ? { unit_id: m.unit_id } : {}) }));
    const row = {
      person_key, canonical_name, id_numbers: idKeys.map((k) => k.slice(3)),
      aliases, roles: [...c.roles].sort(), method, confidence,
      review_tier: tier, review_status, flags,
      mention_count: c.mentions.length, evidence, evidence_truncated: c.mentions.length > 20,
    };
    rows.push(row);
    if (tier === "core" && review_status === "pending_human") deep.push({ person_key, canonical_name, reason: flags.join("/") || "语义档待裁", keys: c.keys.sort() });
    if (tier === "aux" && review_status === "auto_ok") shallowPool.push({ person_key, canonical_name, keys: c.keys.sort() });
  }
  rows.sort((a, b) => (a.person_key < b.person_key ? -1 : 1));

  // 浅核抽样（确定性种子；立项方案 §10 默认②辅助浅核）
  const rnd = mulberry32(seed);
  const sampled = shallowPool.filter(() => rnd() < shallowSampleRate).sort((a, b) => (a.person_key < b.person_key ? -1 : 1));

  const stats = {
    mentions: mentions.length, persons: rows.length,
    by_method: countBy(rows, (r) => r.method), by_tier: countBy(rows, (r) => r.review_tier),
    by_status: countBy(rows, (r) => r.review_status),
    conflicts: conflicts.length, adjudications_pending: adjudications.filter((a) => a.status === "pending_human").length,
    dictionary_entries: dictionary.length, deep_queue: deep.length, shallow_sample: sampled.length,
  };
  return { rows, adjudications: adjudications.sort((a, b) => (a.keys.join() < b.keys.join() ? -1 : 1)), conflicts, review: { deep, shallow_sample: sampled }, stats };
}

const countBy = (arr, f) => { const m = {}; for (const x of arr) { const k = f(x); m[k] = (m[k] ?? 0) + 1; } return Object.fromEntries(Object.entries(m).sort()); };

/** 宽表消费索引：person_key 查找（证件号优先→归一化名；同名多键→歧义拒配，不猜）。 */
export function identityIndex(rows) {
  const byId = new Map(), byName = new Map();
  for (const r of rows) {
    for (const id of r.id_numbers) byId.set(id, r.person_key);
    for (const a of r.aliases) {
      if (!byName.has(a.norm)) byName.set(a.norm, new Set());
      byName.get(a.norm).add(r.person_key);
    }
    if (!byName.has(ruleNormalize(r.canonical_name))) byName.set(ruleNormalize(r.canonical_name), new Set());
    byName.get(ruleNormalize(r.canonical_name)).add(r.person_key);
  }
  return {
    resolve({ id_number = null, name = null }) {
      const { id } = normalizeIdNumber(id_number);
      if (id && byId.has(id)) return { person_key: byId.get(id), via: "id" };
      const norm = ruleNormalize(name);
      if (norm && byName.has(norm)) {
        const ks = [...byName.get(norm)];
        if (ks.length === 1) return { person_key: ks[0], via: "name" };
        return { person_key: null, via: "ambiguous", candidates: ks.sort() };
      }
      return { person_key: null, via: "miss" };
    },
  };
}