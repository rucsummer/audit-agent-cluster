// 宽表（拼一次的视图，立项方案 §3.3）：按审计问题编址，多源按 实体×期间 拼装。
// 为什么：对齐与拼装判断物化成配方（recipe），verifier 按配方重放不重判（P4）；拼一次处处复用（P2）。
// 纪律：行不过 LLM（本模块纯确定性代码）；缺口显式成状态列（可算/单点/不可算(缺X)），不许静默丢弃——
//   身份配不上的行进 unresolved 留痕（§9.4 缺口显式率）；行级出处 _prov 随表存（P6 过程留痕，落底稿不带）。
// 检索三级消费（§4）：L1 表卡（本模块自动生成）→ L2 切片（ae_query SQL 一把筛）→ L3 行级出处（_prov/配方）。
// 边界：assembleWide 纯函数（配方＋源行＋身份映射进→宽表出）；读库/落盘/ingest 归 CLI（runner 单写者）。
import { stableStringify } from "../graphrag/util.mjs";
import { identityIndex } from "./identity.mjs";

export const RECIPE_SCHEMA = "materialize-wide/v1";
export const TABLE_CARD_SCHEMA = "materialize-table-card/v1";

/** 期间归一（通用中文/ISO/紧凑形态→YYYY-MM；区间取起月；不可解析→null 不猜） */
export function normPeriod(v) {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || /^(none|null|nan)$/i.test(s)) return null;
  // 双形态全扫描取首个合法匹配（防 "202309-202309" 被分隔形态切出 "2309-20" 假匹配）
  const re = /(\d{4})\s*[年\-/.]\s*(\d{1,2})|(\d{4})(\d{2})(?!\d)/g;
  let m;
  while ((m = re.exec(s))) {
    const y = Number(m[1] ?? m[3]), mo = Number(m[2] ?? m[4]);
    if (y >= 1900 && y <= 2199 && mo >= 1 && mo <= 12) return `${m[1] ?? m[3]}-${String(mo).padStart(2, "0")}`;
  }
  return null;
}

/** 期间区间归一（结算期间「X年X月X日至Y年Y月Y日」→{start,end,label}；OCR 空白容错；单日/单月→start=end） */
export function normPeriodRange(v) {
  if (v == null) return null;
  const s = String(v).trim();
  const dates = [...s.matchAll(/(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})/g)];
  const f = (m) => `${m[1]}-${String(Number(m[2])).padStart(2, "0")}`;
  if (dates.length >= 2) {
    const start = f(dates[0]), end = f(dates.at(-1));
    if (start > end) return null;
    return { start, end, label: `${start}~${end}` };
  }
  const m = normPeriod(s);
  return m ? { start: m, end: m, label: `${m}~${m}` } : null;
}

// ── 计算列：安全算术表达式（+ - * / 括号；标识符可含中文/下划线；无 eval）──
function tokenize(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) { i++; continue; }
    if ("+-*/()".includes(ch)) { tokens.push({ t: ch }); i++; continue; }
    const num = expr.slice(i).match(/^\d+(\.\d+)?/);
    if (num) { tokens.push({ t: "num", v: Number(num[0]) }); i += num[0].length; continue; }
    const ident = expr.slice(i).match(/^[^\s+\-*/()]+/);
    if (ident) { tokens.push({ t: "id", v: ident[0] }); i += ident[0].length; continue; }
    throw new Error(`表达式无法识别字符：${ch}`);
  }
  return tokens;
}

/** 求值：null 传染（缺数不算数，不填 0 冒充）；除零→null；结果四舍五入到 round 位（默认 2） */
export function evalExpr(expr, row, round = 2) {
  const tokens = tokenize(expr);
  const prec = { "+": 1, "-": 1, "*": 2, "/": 2 };
  const out = [], ops = [];
  for (const tk of tokens) {
    if (tk.t === "num" || tk.t === "id") out.push(tk);
    else if (tk.t === "(") ops.push(tk);
    else if (tk.t === ")") {
      while (ops.length && ops.at(-1).t !== "(") out.push(ops.pop());
      if (!ops.length) throw new Error("表达式括号不配对");
      ops.pop();
    } else {
      while (ops.length && ops.at(-1).t !== "(" && prec[ops.at(-1).t] >= prec[tk.t]) out.push(ops.pop());
      ops.push(tk);
    }
  }
  while (ops.length) { const o = ops.pop(); if (o.t === "(") throw new Error("表达式括号不配对"); out.push(o); }
  const st = [];
  for (const tk of out) {
    if (tk.t === "num") st.push(tk.v);
    else if (tk.t === "id") {
      const raw = row[tk.v];
      const n = raw == null ? null : Number(String(raw).replace(/[,，\s]/g, ""));
      st.push(Number.isFinite(n) ? n : null);
    } else {
      if (st.length < 2) throw new Error("表达式不合法（操作数不足）");
      const b = st.pop(), a = st.pop();
      if (a == null || b == null) { st.push(null); continue; }
      let r;
      if (tk.t === "+") r = a + b; else if (tk.t === "-") r = a - b; else if (tk.t === "*") r = a * b;
      else r = b === 0 ? null : a / b;
      st.push(r);
    }
  }
  if (st.length !== 1) throw new Error("表达式不合法（操作数/算子不匹配）");
  const v = st[0];
  if (v == null || !Number.isFinite(v)) return null;
  const f = 10 ** round;
  return Math.round(v * f) / f;
}

/** 配方校验（manifest 式必填，缺即 fail——§9.1 机器可判） */
export function validateRecipe(recipe) {
  const errors = [];
  if (!recipe || typeof recipe !== "object") return { ok: false, errors: ["配方必须是对象"] };
  if (recipe.schema !== RECIPE_SCHEMA) errors.push(`schema 须 ${RECIPE_SCHEMA}`);
  if (!recipe.question_id || !String(recipe.question_id).trim()) errors.push("缺 question_id（按问题编址）");
  if (!recipe.question || !String(recipe.question).trim()) errors.push("缺 question（回答什么问题，人读）");
  const roles = new Set();
  if (!Array.isArray(recipe.sources) || !recipe.sources.length) errors.push("缺 sources（≥1 源）");
  for (const [i, s] of (recipe.sources ?? []).entries()) {
    if (!s.role) errors.push(`sources[${i}] 缺 role`);
    if (roles.has(s.role)) errors.push(`sources[${i}] role 重复：${s.role}`);
    roles.add(s.role);
    if (!s.table) errors.push(`sources[${i}] 缺 table`);
    if (!s.entity_column && !s.id_column) errors.push(`sources[${i}] 须给 entity_column 或 id_column（身份解析入口）`);
    if (!Array.isArray(s.columns) || !s.columns.length) errors.push(`sources[${i}] 缺 columns`);
    for (const [j, c] of (s.columns ?? []).entries()) {
      if (!c.src || !c.as) errors.push(`sources[${i}].columns[${j}] 须给 src/as`);
      if (c.agg && !["sum", "first", "list", "count"].includes(c.agg)) errors.push(`sources[${i}].columns[${j}] agg 须 sum/first/list/count`);
    }
    if (s.period_scope && !["row", "entity"].includes(s.period_scope)) errors.push(`sources[${i}] period_scope 须 row/entity`);
    if (s.period_kind && !["month", "range"].includes(s.period_kind)) errors.push(`sources[${i}] period_kind 须 month/range`);
  }
  if (recipe.period_alignment?.range_role && !roles.has(recipe.period_alignment.range_role)) errors.push("period_alignment.range_role 含未定义源");
  for (const r of recipe.required_roles ?? []) if (!roles.has(r)) errors.push(`required_roles 含未定义源：${r}`);
  for (const [i, c] of (recipe.compute ?? []).entries()) {
    if (!c.as || !c.expr) { errors.push(`compute[${i}] 须给 as/expr`); continue; }
    try { tokenize(c.expr); } catch (e) { errors.push(`compute[${i}] 表达式错误：${e.message}`); }
  }
  return { ok: !errors.length, errors };
}

const numOr = (v) => {
  const n = v == null ? NaN : Number(String(v).replace(/[,，\s]/g, ""));
  return Number.isFinite(n) ? n : null;
};

function aggregate(values, agg) {
  const clean = values.filter((v) => v != null && String(v).trim() !== "");
  if (!clean.length) return null;
  const mode = agg ?? (clean.every((v) => numOr(v) != null) ? "sum" : "list");
  if (mode === "count") return clean.length;
  if (mode === "first") return clean[0];
  if (mode === "sum") {
    const nums = clean.map(numOr);
    if (nums.some((n) => n == null)) return clean.join("；"); // 混入非数值→不硬算，原文并列留痕
    return Math.round(nums.reduce((a, b) => a + b, 0) * 1e6) / 1e6;
  }
  return [...new Set(clean.map(String))].join("；");
}

/**
 * 宽表拼装（纯函数，确定性）。
 * recipe 见 validateRecipe；sources＝Map(role→rows[])；identityRows＝身份映射表行。
 * 返回 {rows, card, unresolved, stats}。rows 每行＝一实体一期间；_prov＝行级出处（过程层）。
 */
export function assembleWide(recipe, { sources, identityRows }) {
  const v = validateRecipe(recipe);
  if (!v.ok) throw Object.assign(new Error(`配方不合格：${v.errors.join("；")}`), { code: "RECIPE_INVALID" });
  const idx = identityIndex(identityRows);
  const byKey = new Map(identityRows.map((r) => [r.person_key, r]));
  const required = new Set(recipe.required_roles ?? recipe.sources.filter((s) => s.required).map((s) => s.role));
  const allRoles = recipe.sources.map((s) => s.role);
  const unresolved = [];
  // bucket: `${person_key}\0${period}\0${role}` → {vals: Map(as→values[]), locators: []}
  const buckets = new Map();
  const entityScope = new Map(); // `${person_key}\0${role}` → bucket（全期源：合同存在性等）
  const roleStats = new Map(allRoles.map((r) => [r, { rows: 0, resolved: 0, persons: new Set() }]));
  // 期间对齐（立项方案 §3.3「期间怎么对齐」）：区间源（结算期间）为脊，月源归入所含区间；配方声明，确定性
  const ranges = [];
  const alignStats = { mapped: 0, unmapped: 0, ambiguous: 0 };
  const rangeRole = recipe.period_alignment?.range_role ?? null;
  if (rangeRole) {
    const rs = recipe.sources.find((x) => x.role === rangeRole);
    const seen = new Set();
    for (const row of sources.get(rangeRole) ?? []) {
      const label = rs.period_column ? row[rs.period_column] : null;
      const start = rs.range_start_column ? row[rs.range_start_column] : null;
      const end = rs.range_end_column ? row[rs.range_end_column] : null;
      if (label && start && end && !seen.has(label)) { seen.add(label); ranges.push({ label, start, end }); }
    }
    ranges.sort((a, b) => (a.label < b.label ? -1 : 1));
  }

  for (const s of recipe.sources) {
    const rows = sources.get(s.role) ?? [];
    const st = roleStats.get(s.role);
    rows.forEach((row, i) => {
      st.rows++;
      const locator = (s.locator_columns ?? []).map((c) => row[c]).filter((x) => x != null && String(x).trim()).join("｜") || `${s.table}#行${i + 1}`;
      const name = s.entity_column ? row[s.entity_column] : null;
      const idn = s.id_column ? row[s.id_column] : null;
      const res = idx.resolve({ id_number: idn, name });
      if (!res.person_key) {
        unresolved.push({ role: s.role, row_index: i, name: name == null ? null : String(name), id_number: idn == null ? null : String(idn), reason: res.via === "ambiguous" ? `同名多键待裁决（${res.candidates.length} 键）` : "身份映射未命中", locator, candidates: res.candidates ?? null });
        return;
      }
      st.resolved++; st.persons.add(res.person_key);
      const scope = s.period_scope ?? "row";
      let period = null;
      if (scope === "entity") period = "*";
      else if (s.period_kind === "range") {
        period = s.period_column ? row[s.period_column] : null;
        if (!period) { unresolved.push({ role: s.role, row_index: i, name: name == null ? null : String(name), reason: "期间区间不可解析", locator }); return; }
      } else {
        const month = normPeriod(s.period_column ? row[s.period_column] : null) ?? (s.period_value ? normPeriod(s.period_value) : null);
        if (!month) { unresolved.push({ role: s.role, row_index: i, name: name == null ? null : String(name), reason: "期间不可解析", locator }); return; }
        period = month;
        if (ranges.length) {
          const hit = ranges.filter((r) => r.start <= month && month <= r.end);
          if (hit.length === 1) { period = hit[0].label; alignStats.mapped++; }
          else { alignStats[hit.length > 1 ? "ambiguous" : "unmapped"]++; } // 多区间含同月/无区间→保留月键不猜
        }
      }
      const target = scope === "entity" ? entityScope : buckets;
      const k = scope === "entity" ? `${res.person_key}\u0000${s.role}` : `${res.person_key}\u0000${period}\u0000${s.role}`;
      if (!target.has(k)) target.set(k, { vals: new Map(), locators: [] });
      const b = target.get(k);
      for (const c of s.columns) {
        if (!b.vals.has(c.as)) b.vals.set(c.as, { values: [], agg: c.agg });
        b.vals.get(c.as).values.push(row[c.src]);
      }
      b.locators.push(locator);
    });
  }

  // 键全集（含全期源的人）
  const personPeriods = new Map(); // person_key → Set(period)
  for (const k of buckets.keys()) {
    const [pk, period] = k.split("\u0000");
    if (!personPeriods.has(pk)) personPeriods.set(pk, new Set());
    personPeriods.get(pk).add(period);
  }
  for (const k of entityScope.keys()) {
    const pk = k.split("\u0000")[0];
    if (!personPeriods.has(pk)) personPeriods.set(pk, new Set(["*"]));
  }

  const rows = [];
  for (const [pk, periods] of [...personPeriods.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    for (const period of [...periods].sort()) {
      const ident = byKey.get(pk);
      const row = { person_key: pk, canonical_name: ident?.canonical_name ?? pk, period };
      const present = [];
      const prov = {};
      for (const role of allRoles) {
        const b = buckets.get(`${pk}\u0000${period}\u0000${role}`) ?? entityScope.get(`${pk}\u0000${role}`);
        const s = recipe.sources.find((x) => x.role === role);
        if (b) {
          present.push(role);
          for (const c of s.columns) {
            const entry = b.vals.get(c.as);
            row[`${role}__${c.as}`] = entry ? aggregate(entry.values, entry.agg) : null;
          }
          prov[role] = b.locators.slice(0, 8);
        } else {
          for (const c of s.columns) row[`${role}__${c.as}`] = null;
        }
      }
      const missing = allRoles.filter((r) => !present.includes(r));
      const missingRequired = missing.filter((r) => required.has(r));
      row.status = missingRequired.length ? "不可算" : (present.length === 1 ? "单点" : "可算");
      row.missing_roles = missing;
      row.missing_detail = missingRequired.length ? `缺${missingRequired.join("/")}` : "";
      row.identity_review = ident?.review_status ?? "unknown";
      for (const c of recipe.compute ?? []) {
        try { row[c.as] = evalExpr(c.expr, row, c.round ?? 2); }
        catch { row[c.as] = null; }
      }
      row._prov = JSON.stringify(prov);
      rows.push(row);
    }
  }
  rows.sort((a, b) => (a.person_key + a.period < b.person_key + b.period ? -1 : 1));

  const statusDist = {};
  for (const r of rows) statusDist[r.status] = (statusDist[r.status] ?? 0) + 1;
  const periodsAll = rows.map((r) => r.period).filter((p) => p !== "*").sort();
  const rangeKeys = periodsAll.filter((p) => p.includes("~"));
  const periodRange = rangeKeys.length
    ? [rangeKeys[0].split("~")[0], rangeKeys.at(-1).split("~")[1]]
    : (periodsAll.length ? [periodsAll[0], periodsAll.at(-1)] : null);
  const card = {
    schema: TABLE_CARD_SCHEMA,
    question_id: recipe.question_id, question: recipe.question,
    grain: recipe.grain ?? { entity: "person", period: "month" },
    row_count: rows.length, persons: personPeriods.size,
    period_range: periodRange,
    period_alignment: rangeRole ? { range_role: rangeRole, ranges: ranges.length, ...alignStats } : null,
    columns: recipe.sources.flatMap((s) => s.columns.map((c) => ({ name: `${s.role}__${c.as}`, from_role: s.role, src_column: c.src, agg: c.agg ?? "auto" }))),
    compute_columns: (recipe.compute ?? []).map((c) => ({ name: c.as, expr: c.expr })),
    status_distribution: Object.fromEntries(Object.entries(statusDist).sort()),
    coverage: {
      by_role: Object.fromEntries([...roleStats.entries()].sort().map(([r, st]) => [r, { rows: st.rows, resolved: st.resolved, persons: st.persons.size }])),
      unresolved_rows: unresolved.length,
      identity_persons: identityRows.length,
    },
    identity_review_distribution: countBy(rows, (r) => r.identity_review),
    recipe_ref: "sidecar/recipe.json",
    provenance_ref: "行内 _prov 列（过程层；落底稿不带，立项方案 P6）",
    replay_hint: `node scripts/materialize.mjs replay --question ${recipe.question_id}`,
  };
  const stats = { rows: rows.length, persons: personPeriods.size, unresolved: unresolved.length, status_distribution: card.status_distribution };
  return { rows, card, unresolved, stats };
}

const countBy = (arr, f) => { const m = {}; for (const x of arr) { const k = f(x); m[k] = (m[k] ?? 0) + 1; } return Object.fromEntries(Object.entries(m).sort()); };

/** 重放等值比对（§9.2 verifier 重放路径核心断言）：逐行 stableStringify 全等。 */
export function replayCompare(storedRows, replayRows) {
  const diffs = [];
  const n = Math.max(storedRows.length, replayRows.length);
  for (let i = 0; i < n; i++) {
    const a = storedRows[i] == null ? null : stableStringify(storedRows[i]);
    const b = replayRows[i] == null ? null : stableStringify(replayRows[i]);
    if (a !== b) diffs.push({ index: i, stored: storedRows[i] ?? null, replay: replayRows[i] ?? null });
  }
  return { equal: !diffs.length, stored_rows: storedRows.length, replay_rows: replayRows.length, diff_count: diffs.length, first_diffs: diffs.slice(0, 5) };
}