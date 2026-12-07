// C08（方案 §12）：制度适用性判定 + 程序规则覆盖校验。
// 铁律：搜索路径不等于合法依据；引用保留出处与生效区间；全文不可取得/版本不明/主体不适用分别报告；
//       三分法（2026-11-30 用户裁定，feat/rule-layer-reference）：①风险模板降参考——规则层是候选清单非必选菜单，
//       程序可不挂 rule_id（OFF-自定义直接立项，不必 null 交人）；②口径裁定保留硬约束（OS-07 折算分母优先级、
//       benchmark 权威来源等，另闸强制，本函数不放宽）；③溯源保留——引用的 rule_id 必须真实存在，禁编造/近似编号。
//       catalog 挂模板才校验溯源；exploratory/OFF-自定义须四要素（内容结构底线，非人工门禁）；human 程序形成待办；
//       不删方法库已有有效范围；候选规则未经验证+人工批准不得入库当通用规则（库完整性≠程序级灵活）。
// 纯函数、零依赖、无网络——判定全部基于调用方给定的文本与元数据，取数/检索归上游。

export const POLICY_STATUS = Object.freeze([
  "unavailable",        // 来源不可用（未提供制度来源）
  "not_found",          // 制度未定位（只有检索线索，正式件未取得）
  "text_unavailable",   // 已定位但全文不可取得（扫描件无文本层/解析失败）
  "version_unresolved", // 版本/生效区间不明（含缺审计期间无法核对）
  "applicable",         // 适用
  "inapplicable",       // 不适用（主体或期间不适用，理由分别说明）
]);

/** "YYYY"/"YYYY-MM"/"YYYY-MM-DD"/"YYYY年M月" → 可比较月序号；from 侧缺月补 1 月，to 侧补 12 月 */
function monthIndex(v, side) {
  if (v == null || v === "") return null;
  const m = String(v).match(/(\d{4})\s*[年\-/.]?\s*(\d{1,2})?/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = m[2] ? Number(m[2]) : side === "to" ? 12 : 1;
  if (mo < 1 || mo > 12) return null;
  return y * 12 + (mo - 1);
}

const UNIVERSAL_SUBJECT = /全(集团|公司|范围|部)|各单位|所有(单位|公司|项目)/;

function subjectMatches(subjects, subject) {
  return subjects.some((s) => {
    const a = String(s).trim();
    const b = String(subject).trim();
    if (!a || !b) return false;
    return a.includes(b) || b.includes(a) || UNIVERSAL_SUBJECT.test(a);
  });
}

/**
 * 制度适用性判定。
 * @param {object} p
 * @param {string|null} p.text 制度全文（无文本层/未提取传 null 或空串）
 * @param {object|null} p.source 制度来源元数据：{ref, located, searchPath, effectiveFrom, effectiveTo, version,
 *                                versions:[{version,effectiveFrom,effectiveTo}], subjects:[], clauses:[{clause,quote}]}
 * @param {string|null} p.subject 被审计主体
 * @param {{from:string,to:string}|null} p.period 审计期间
 * @returns {{status:string, reasons:string[], clauseRefs:Array}}
 */
export function checkPolicyApplicability({ text, source, subject, period } = {}) {
  const reasons = [];
  const clauseRefs = [];

  if (!source) return done2("unavailable", ["未提供制度来源——制度库不可用或未给出制度件，不能凭记忆或常识引用条款"]);
  if (source.located === false) {
    const clue = source.searchPath ?? source.title ?? "未说明";
    return done2("not_found", [`制度正式件未取得（线索：${clue}）——检索路径/搜索命中不等于合法依据，须取得正式制度件后再核适用性`]);
  }
  if (text == null || String(text).trim() === "") {
    return done2("text_unavailable", ["制度件已定位但全文不可取得（扫描件无文本层或解析失败）——按「全文不可取得」挂账，不凭摘录/记忆推断条款内容"]);
  }

  // 版本与生效区间
  let effectiveFrom = source.effectiveFrom ?? null;
  let effectiveTo = source.effectiveTo ?? null;
  let version = source.version ?? null;
  if (Array.isArray(source.versions) && source.versions.length) {
    if (!period) return done2("version_unresolved", ["制度存在多个版本但未提供审计期间，无法择定当期有效版本"]);
    const from = monthIndex(period.from, "from");
    const to = monthIndex(period.to, "to");
    const overlapped = source.versions.filter((v) => {
      const vf = monthIndex(v.effectiveFrom, "from");
      const vt = v.effectiveTo == null ? Infinity : monthIndex(v.effectiveTo, "to");
      if (vf == null) return false;
      return from <= vt && to >= vf;
    });
    if (!overlapped.length) return done2("inapplicable", [`审计期间（${period.from}~${period.to}）内该制度无有效版本（已知版本均不覆盖），按期间不适用处理`]);
    if (overlapped.length > 1) {
      return done2("version_unresolved", [`审计期间横跨 ${overlapped.length} 个版本（${overlapped.map((v) => v.version ?? v.effectiveFrom).join("、")}）且未择定——版本不明，不得择一引用`]);
    }
    effectiveFrom = overlapped[0].effectiveFrom;
    effectiveTo = overlapped[0].effectiveTo ?? null;
    version = overlapped[0].version ?? version;
  }
  if (!effectiveFrom) return done2("version_unresolved", ["制度缺生效日期/版本标识——版本不明，引用前须先确认当期有效版本"]);
  if (!period) return done2("version_unresolved", ["未提供审计期间，无法核对制度生效区间——不猜期间，按版本未决处理"]);

  // 期间适用性
  const from = monthIndex(period.from, "from");
  const to = monthIndex(period.to, "to");
  const effFrom = monthIndex(effectiveFrom, "from");
  const effTo = effectiveTo == null ? Infinity : monthIndex(effectiveTo, "to");
  if (effFrom == null || from == null || to == null) {
    return done2("version_unresolved", [`生效区间或审计期间无法解析（effectiveFrom=${effectiveFrom}，period=${period?.from}~${period?.to}）——版本/期间未决`]);
  }
  const periodOverlaps = from <= effTo && to >= effFrom;

  // 主体适用性（与期间问题分别报告）
  let subjectOk = true;
  if (Array.isArray(source.subjects) && source.subjects.length) {
    if (subject) {
      subjectOk = subjectMatches(source.subjects, subject);
      if (!subjectOk) reasons.push(`主体不适用：制度适用范围为「${source.subjects.join("、")}」，被审计主体「${subject}」不在其内`);
    } else {
      reasons.push("未提供被审计主体，主体适用性未核（留痕）");
    }
  } else {
    reasons.push("制度未载明适用主体范围，按通用口径处理（留痕，不构成主体适用的确证）");
  }

  if (!periodOverlaps) {
    reasons.push(`期间不适用：制度生效区间 ${effectiveFrom}~${effectiveTo ?? "现行"} 与审计期间 ${period.from}~${period.to} 不重叠`);
    return done2("inapplicable");
  }
  if (!subjectOk) return done2("inapplicable");

  // 适用：部分覆盖明示；引用条款须原文命中并带出处与生效区间
  if (effFrom > from || effTo < to) {
    reasons.push(`部分覆盖：制度生效区间 ${effectiveFrom}~${effectiveTo ?? "现行"} 只覆盖审计期间 ${period.from}~${period.to} 的一段，期间外事项不得援引本制度`);
  }
  for (const c of source.clauses ?? []) {
    if (!c.quote) {
      reasons.push(`条款 ${c.clause ?? "?"} 未附原文摘录，不予引用（引用须保留原文）`);
      continue;
    }
    if (!String(text).includes(c.quote)) {
      reasons.push(`条款 ${c.clause ?? "?"} 引用原文未在制度全文中命中，已剔除（防编造）`);
      continue;
    }
    clauseRefs.push({ clause: c.clause ?? null, quote: c.quote, sourceRef: source.ref ?? null, effectiveFrom, effectiveTo, version });
  }
  if (!reasons.length) reasons.push("全文取得、版本明确、主体与期间均在适用范围内");
  return done2("applicable");

  function done2(status, msgs) { if (msgs) reasons.push(...msgs); return { status, reasons, clauseRefs }; }
}

export const RULE_SCOPE_CODES = Object.freeze([
  "RULE_NOT_FOUND",             // 引用的 rule_id 在规则层不存在（溯源保留，禁编造/近似编号）
  "EXPLORATORY_FIELD_MISSING",  // exploratory/OFF-自定义 缺 origin/steps/acceptance/budget（内容结构底线）
  "RULE_SCOPE_NOTE_REQUIRED",   // 规则已有有效范围，范围外引用未说明
  "CANDIDATE_RULE_UNAPPROVED",  // 候选规则未经验证+人工批准（入库当通用规则仍须人工批准）
  // retired（三分法·风险模板降参考）：CATALOG_RULE_ID_REQUIRED（不再强制每程序必挂模板，无 rule_id 即 OFF-自定义）、
  // EXPLORATORY_UNAPPROVED（OFF-自定义直接立项，方案整体经 G1 审批即覆盖，不逐程序人工批准）。
]);

/**
 * 程序规则范围校验（三分法）：风险模板＝参考候选（可不挂 rule_id，OFF-自定义直接立项）；
 * 溯源＝引用编号必须真实存在（禁编造）；口径裁定＝另闸硬约束（本函数不涉及）。覆盖率为复盘统计，非前置门禁。
 * @param {object} p
 * @param {Array} p.programs 程序清单（type: catalog/exploratory/human；无 rule_id 即 OFF-自定义放行；无 type 无 rule_id 计 legacy）
 * @param {Set<string>|string[]} p.ruleIds 规则层真实编号集
 * @param {Object<string,{scope?:string[]}>} [p.ruleMeta] 规则元数据（有效范围等，只读不删）
 * @param {Array} [p.candidateRules] 新增规则候选：须 validated+approvedBy 才进待登记清单，且不当轮入库
 * @returns {{ok:boolean, violations:Array, todos:Array, pendingRegistry:Array, ruleIds:Set, summary:Object}}
 */
export function validateProgramRuleScope({ programs = [], ruleIds, ruleMeta = {}, candidateRules = [] } = {}) {
  const ids = ruleIds instanceof Set ? new Set(ruleIds) : new Set(ruleIds ?? []);
  const violations = [];
  const todos = [];
  const pendingRegistry = [];
  const summary = { catalog: 0, exploratory: 0, human: 0, legacy: 0 };

  for (const p of programs) {
    const pid = p.id ?? p.programId ?? "?";
    const type = p.type ?? (p.rule_id ? "catalog" : "legacy");
    if (type === "legacy") { summary.legacy++; continue; } // legacy＝无 type 无 rule_id 的 OFF-自定义/旧格式，放行（三分法：不强制挂模板）
    summary[type] = (summary[type] ?? 0) + 1;

    if (type === "catalog") {
      // 三分法（风险模板降参考）：挂模板可选——有 rule_id 才校验溯源（真实存在＋范围说明）；
      // 无 rule_id 即 OFF-自定义（规则层是候选清单非必选菜单），直接放行，不再强制每程序必挂模板。
      if (p.rule_id) {
        if (!ids.has(p.rule_id)) {
          violations.push({ programId: pid, code: "RULE_NOT_FOUND", detail: `规则 ${p.rule_id} 不在规则层编号集内——不伪造、不改填近似编号；如属新规则请走候选登记（验证+人工批准）` });
          continue;
        }
        const scope = ruleMeta?.[p.rule_id]?.scope;
        if (Array.isArray(scope) && scope.length && p.domain && !scope.includes(p.domain) && !p.scopeNote) {
          violations.push({ programId: pid, code: "RULE_SCOPE_NOTE_REQUIRED", detail: `规则 ${p.rule_id} 已有有效范围「${scope.join("、")}」，程序域「${p.domain}」在其外——有效范围不删，范围外引用须给 scopeNote 说明（不适用须说明）` });
        }
      }
      continue;
    }

    if (type === "exploratory") {
      // 三分法：exploratory＝OFF-自定义新风险通道，AI 可直接立项，不再要求逐程序人工批准
      //（方案整体经 G1 审批即覆盖）；保留 origin/steps/acceptance/budget 四件作为内容结构底线（非人工门禁）。
      const need = { origin: p.origin, steps: Array.isArray(p.steps) && p.steps.length ? p.steps : null, acceptance: p.acceptance, budget: p.budget };
      for (const [k, v] of Object.entries(need)) {
        if (v == null || v === "") violations.push({ programId: pid, code: "EXPLORATORY_FIELD_MISSING", detail: `exploratory 程序缺 ${k}（origin/steps/acceptance/budget 四件齐全才可无 rule_id）` });
      }
      continue;
    }

    if (type === "human") {
      todos.push({ type: "human", programId: pid, note: p.事项名称 ?? p.name ?? "", reason: "human 程序不派机器执行，形成人工待办" });
      continue;
    }
    violations.push({ programId: pid, code: "EXPLORATORY_FIELD_MISSING", detail: `未知程序类型 ${type}（catalog/exploratory/human 之外不放行）` });
  }

  for (const c of candidateRules) {
    if (c.validated === true && c.approvedBy) {
      pendingRegistry.push({ id: c.id ?? null, approvedBy: c.approvedBy, note: "已验证+人工批准，待规则层 lint 入库——入库前不并入当轮可用规则集" });
    } else {
      violations.push({ programId: null, code: "CANDIDATE_RULE_UNAPPROVED", detail: `候选规则 ${c.id ?? "?"} 未经验证与人工批准，不能现场直接当所有项目通用规则` });
    }
  }

  return { ok: violations.length === 0, violations, todos, pendingRegistry, ruleIds: ids, summary };
}
