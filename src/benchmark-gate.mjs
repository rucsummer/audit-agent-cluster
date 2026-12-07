// 基准正确性审查闸（gold anchor）——《docs/sop/基准正确性审查闸设计_20261124.md》实施件。
//
// 病根（M-01 实案，2026-11-24 调查）：机读闸与复核只有「公式重算」（silver anchor，证计算可复现），
// 对「基准选得对不对」沉默。服务月数折算按台账自载应出勤天数算出多计 17,510.00 元，
// 按招标文件第五章 4.2（3）约定的每月 22 天算是 178,310.00 元——差 10.18 倍，
// 而两套算法各自公式重算都是 0 错误。口径错误是基准选择的审计判断问题，不是算术问题：
// 重算能证「算得对」，证不了「算的是对的那个」。
//
// 本模块是三处闸的唯一判据源（S3 validateCheck ／ S2 执行单元闸 ／ verifier 复核协议），
// 各闸不得各自实现——同一口径在两个文件里各写一遍，就是这个仓反复出现漂移的成因。
//
// 两类判据：
//   A 基准来源权威性（gold anchor）：多计／差异论断必须挂权威来源基准（合同／招标文件／投标文件／
//     制度／法规），并给条款号＋原文摘录；以被审计单位单方记录（台账／自报／自制汇总表）充当基准
//     即判不符 → REFUSE。折算类另受 DH-07 约束：折算基数取值优先级＝合同明确约定＞自然日 30
//     ＞计薪天数 21.75＞默认 30；约定分母不得降为「备选」，不得以台账自载天数充当分母。
//   B 答案前置禁令（answer-first acceptance）：验收标准＝「判断风险成立＋基准正确」，
//     不是「复现上游写死的数字」。程序候选／执行单元的验收口径里出现结果数值
//     （偏离行数、净差月数、金额合计、占比）即拦——数值属执行产出，不属验收标准。
//
// 只收紧不放宽：本模块所有判据都是「不过即拒」，没有静默降级通道。基准取不到权威出处时，
// 合法出路是降 suspect（疑点）或 insufficient（资料不足＋gap 写明缺什么找谁要），
// 不是把台账当成基准硬报 confirmed——这正是 M-01 把敞口写成认定金额的路径。

// ── 判据 A：基准来源权威性 ────────────────────────────────────────────────

/** 权威来源关键词：合同／招标／制度／法规一类「双方约定或外部强制」的来源。
 *  为什么不含台账、结算单：前者是被审计单位（或其供应商）单方编制，后者本身即被审对象——
 *  拿被审对象当自己的基准＝循环论证（M-01 实案：结算月数逐月照抄台账，
 *  以台账为基准的比对结构上必然零差异，「结算照抄台账」这件事根本测不出来）。 */
export const AUTHORITATIVE_SOURCE_RE = /合同|协议|招标文件|投标文件|投标承诺|投标响应|中标通知|偏离表|澄清函|报价表|价格条款|费用条款|制度|办法|规定|细则|规范|准则|法规|法律|条例|国家标准|行业标准|预算批复|概算批复|立项批复|主管部门|会议纪要|董事会决议|股东会决议|章程/;

/** 合同／招标一类「约定」来源（比 AUTHORITATIVE_SOURCE_RE 更窄）。
 *  折算基数是合同条款事项——制度与法规给不出「每月按几天折算」，故 DH-07 折算口径只认这一档
 *  （规则层 IT外包结算.yaml DH-07 计算逻辑：合同明确约定＞自然日 30＞计薪天数 21.75＞默认 30）。 */
export const CONTRACT_SOURCE_RE = /合同|协议|招标文件|投标文件|投标承诺|投标响应|中标通知|偏离表|澄清函|报价表|价格条款|费用条款|约定/;

/** 被审计单位单方记录：不得充当基准（可作被审对象、可作线索、可作差异的一侧）。 */
export const SELF_RECORD_RE = /台账|自载|自报|自制|自行填|自行编制|单方|被审计单位提供|供应商提供|汇总表|登记簿|明细账|序时账|内部记录|系统导出|填报|抄表|签到表|工时表/;

/** 折算类语汇（DH-07 触发词）：命中即要求声明折算分母，且分母出处须是合同／招标约定。
 *  刻意不收「月数」这类宽词——账龄月数、租期月数与折算口径无关，收进来只会制造假阳性。 */
export const CONVERSION_RE = /折算|人月|人天|服务月数|服务时间（月）|服务时间\(月\)|计薪天数|应出勤天数|每天费用标准|整月费用标准|人天单价|(?:÷|除以|\/)\s*\d+(?:\.\d+)?\s*天/;

/** 以被审计单位自载天数充当折算分母的写法（DH-07 违规主形态）。 */
export const SELF_DENOMINATOR_RE = /应出勤天数|实际出勤天数|自载天数|填报天数|台账(?:记载|填写|自载)?(?:的)?(?:应出勤|出勤|实际)?天数|出勤天数/;

/** 差异／多计论断触发词：命中即进入基准闸（结论为 confirmed／finding 时）。
 *  只在论断字段上判（negativeImpact／logic／doubtBasis），不在 facts 上判——
 *  facts 是白描事实，写「台账合计 134.26 月」是描述不是论断；论断是「多计／不符／偏离」。 */
export const DIFFERENCE_CLAIM_RE = /多计|少计|多付|少付|虚增|虚报|虚列|偏高|偏低|偏离|不符|不一致|差异|差额|放大|缩小|超标|超付|超标准|超范围|超合同|短缺|流失|多结|少结/;

/** 权威来源判定：来源必须命中权威词，且不得混入被审计单位单方记录词。
 *  两个条件都要——只查「命中权威词」会被「供应商服务协议台账」这类拼写蒙混过关。 */
export function classifyBenchmarkSource(source) {
  const s = String(source ?? "").trim();
  if (!s) return { authoritative: false, selfRecord: false, empty: true };
  return { authoritative: AUTHORITATIVE_SOURCE_RE.test(s), selfRecord: SELF_RECORD_RE.test(s), empty: false };
}

/** 是否折算类论断（决定要不要额外要求折算分母与合同出处）。 */
export const isConversionClaim = (...texts) => CONVERSION_RE.test(texts.map((t) => String(t ?? "")).join(" "));

/** 差异被「量出来」的单位——金额（元／万元）或差值计量（月／天／%／条／行／笔／人／次）。
 *  文件计数量词（份／张／本／页）刻意不在内：落款空白、缺页、影像未登记这类**文书合规瑕疵**，
 *  其基准由 basis 字段与银样锚三类目标管，不进 gold 闸——否则每条文书瑕疵都要挂条款号＋原文摘录，
 *  闸会被淹，真正的口径偷换（M-01）反而埋进噪音。这条边界写进交付说明，不藏。 */
const DIFF_QUANT_RE = /\d[\d,]*(?:\.\d+)?\s*(?:万元|元|个月|月|天|%|％|条|行|笔|人|次)/;

/** 是否差异／多计论断（决定要不要进基准闸）。差异语汇只看论断字段（negativeImpact/logic/doubtBasis），
 *  不看白描事实——facts 里的「不符」可能只是转述被审对象自己的说法。
 *  两条触发路，命中其一即进闸：
 *  ① 差异语汇 ＋ 该差异被量化（M-01 形态：negativeImpact「结算服务费多计 17,510.00 元」）；
 *  ② 折算语汇 ＋ 差异语汇（折算口径本身即争议点，金额未落也要先声明分母与出处）。 */
export function isDifferenceClaim(c) {
  const t = [c?.negativeImpact, c?.logic, c?.doubtBasis].map((x) => String(x ?? "")).join(" ");
  if (!DIFFERENCE_CLAIM_RE.test(t)) return false;
  const all = [t, c?.facts, c?.subject].map((x) => String(x ?? "")).join(" ");
  return DIFF_QUANT_RE.test(all) || CONVERSION_RE.test(all);
}

// ── 金额论断的原子化与归一 ────────────────────────────────────────────────

const AMOUNT_RE = /(\d[\d,]*(?:\.\d+)?)\s*(万元|元)/g;

/** 金额归一：去千分位、万元折元、去尾零，使「17,510.00 元」与「17510 元」判为同一论断金额。
 *  返回可比较的字符串集合（不用数值集合——避免 0.1+0.2 式浮点尾巴影响相等判断）。 */
export function amountTokens(text) {
  const out = new Set();
  for (const m of String(text ?? "").matchAll(AMOUNT_RE)) {
    let v = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(v)) continue;
    if (m[2] === "万元") v *= 10000;
    out.add(String(Math.round(v * 100) / 100));
  }
  return out;
}

/** 论断证据是否挂得上：原子论断的 evidence 必须能落到本条核查的 evidence 清单里。
 *  双向子串匹配——论断侧常带定位后缀（"extracted/x.md 第 3 页"），清单侧常只给路径。 */
export function evidenceResolves(claimEvidence, evidenceList = []) {
  const ce = String(claimEvidence ?? "").trim();
  if (!ce) return false;
  return evidenceList.some((e) => {
    const f = String(typeof e === "string" ? e : (e?.file ?? e?.path ?? "")).trim();
    return !!f && (ce.includes(f) || f.includes(ce));
  });
}

// ── 判据 A 主函数：基准正确性审查（gold 闸） ───────────────────────────────

/** 原文摘录最短长度：低于此长度视为「没摘原文，只写了个条款号」。
 *  条款号可以被编造，原文摘录要能被人一眼比对——8 字是「每天费用标准」这类关键短语的下限。 */
const MIN_QUOTE = 8;

/**
 * 基准正确性审查（gold anchor）。对 confirmed／finding 的差异论断强制四件：
 *   基准口径 basis ／ 来源 source（权威且非单方记录）／ 条款号 ref ／ 原文摘录 quote；
 * 折算类另加折算分母 denominator（出处须合同／招标约定，不得取台账自载天数）；
 * 带金额的论断另加 claims 原子论断数组（逐条挂 evidence，且金额须被论断覆盖）。
 *
 * 返回 { ok:true } 或 { ok:false, reason }。reason 一律以「基准闸 REFUSE」起头——
 * 与 silver 侧（公式重算）的退件语区分开，人和机器都能一眼看出这是哪一类不过。
 *
 * @param {string} where 定位串（programId/checkId），只用于报错信息
 * @param {object} c 核查回执（已过 normalizeCheck）
 */
export function validateBenchmarkBasis(where, c) {
  if (!c || typeof c !== "object") return { ok: true }; // 结构问题归 validateCheck 前段，本闸不重复判
  if (c.conclusion !== "confirmed" && c.conclusion !== "finding") return { ok: true };
  if (!isDifferenceClaim(c)) return { ok: true }; // 非差异论断（如纯义务未履行）不涉基准选择

  const refuse = (msg) => ({ ok: false, reason: `基准闸 REFUSE（${where}）：${msg}` });
  const b = c.benchmark;
  if (!b || typeof b !== "object" || Array.isArray(b)) {
    return refuse(`差异／多计论断缺 benchmark 基准声明——须给 {basis 基准口径, source 基准出处, ref 条款号或页码, quote 原文摘录}；`
      + `公式重算只证「算得对」，证不了「算的是对的那个基准」。取不到权威基准就降 suspect，或降 insufficient 并在 gap 写明缺哪件约定文件`);
  }
  const basis = String(b.basis ?? "").trim();
  const source = String(b.source ?? "").trim();
  const ref = String(b.ref ?? "").trim();
  const quote = String(b.quote ?? "").trim();
  if (!basis) return refuse("benchmark.basis 为空——须写明基准口径本身（如「服务月数＝实际服务天数 ÷ 22，每月按 22 天折算」），不能只写「按合同」");
  if (!source) return refuse("benchmark.source 为空——须写明基准出自哪一件权威来源（合同／招标文件／投标文件／制度／法规的名称），台账与被审计单位自报表不算");

  const cls = classifyBenchmarkSource(source);
  if (!cls.authoritative) {
    return refuse(`基准来源非权威（source=「${source}」）——比对基准须出自合同／招标文件／投标文件／制度／法规一类约定或外部强制来源；`
      + `以被审对象或单方记录为基准属循环论证，结论只能降 suspect`);
  }
  if (cls.selfRecord) {
    return refuse(`基准来源混入被审计单位单方记录（source=「${source}」）——source 只写基准出处那一件；`
      + `台账／自报／自制汇总表是被审对象不是基准，把它写进出处的基准声明一律不予采信`);
  }
  if (!ref) return refuse("benchmark.ref 为空——须给条款号／章节号／页码定位（如「第五章 4.2（3）」「第 12 条第 2 款」），无定位的基准无法回溯核证");
  if (quote.length < MIN_QUOTE) {
    return refuse(`benchmark.quote 原文摘录缺失或过短（${quote.length} 字 < ${MIN_QUOTE} 字）——须摘录基准条款原文，`
      + `只写条款号等于让人无从比对；摘录须与 ref 指向的同一处`);
  }

  // DH-07 折算口径：合同÷约定天数为最高优先级；制度／法规不足以充当折算分母出处
  const convTexts = [basis, c.subject, c.process, c.logic, c.negativeImpact, c.facts];
  if (isConversionClaim(...convTexts)) {
    const den = String(b.denominator ?? "").trim();
    if (!den) {
      return refuse("折算类论断缺 benchmark.denominator 折算分母——须写明分母取值与其出处（如「22 天／月，招标文件第五章 4.2（3）约定」）；"
        + "分母选错，公式重算全对也是错的（M-01 实案：台账分母 17,510.00 元 vs 招标 22 天分母 178,310.00 元）");
    }
    if (!CONTRACT_SOURCE_RE.test(source)) {
      return refuse(`折算分母出处不是合同／招标一类约定（source=「${source}」）——DH-07 折算基数取值优先级为「合同明确约定＞自然日 30＞计薪天数 21.75＞默认 30」，`
        + `折算基数是合同条款事项，制度／法规给不出「每月按几天折算」；约定文件未在卷的降 suspect 并写清是敞口不是认定金额`);
    }
    if (SELF_DENOMINATOR_RE.test(den) && !CONTRACT_SOURCE_RE.test(den)) {
      return refuse(`折算分母取被审计单位自载天数（denominator=「${den}」）——DH-07 约定优先，台账自载「应出勤天数」是被审对象不是基准；`
        + `确需以实际出勤天数折算的，须在 denominator 内写明该口径出自哪一条合同约定`);
    }
  }

  // claim-evidence grounding：带金额的论断必须分解为原子论断、逐条挂证据
  const amounts = amountTokens([c.negativeImpact, c.logic].map((x) => String(x ?? "")).join(" "));
  if (amounts.size) {
    const claims = b.claims;
    if (!Array.isArray(claims) || !claims.length) {
      return refuse(`论断含金额（${[...amounts].join("、")} 元）但缺 benchmark.claims 原子论断数组——`
        + `每个多计／差异金额须拆成一条原子论断并逐条挂证据：[{"claim":"…金额…","evidence":"证据文件（须在 evidence 清单内）"}]`);
    }
    const ev = c.evidence ?? [];
    for (let i = 0; i < claims.length; i++) {
      const cl = claims[i];
      if (!cl || typeof cl !== "object") return refuse(`benchmark.claims 第 ${i + 1} 条不是对象`);
      if (!String(cl.claim ?? "").trim()) return refuse(`benchmark.claims 第 ${i + 1} 条缺 claim 论断文本`);
      if (!String(cl.evidence ?? "").trim()) return refuse(`benchmark.claims 第 ${i + 1} 条缺 evidence——论断不挂证据等于没证据`);
      if (!evidenceResolves(cl.evidence, ev)) {
        return refuse(`benchmark.claims 第 ${i + 1} 条的证据「${String(cl.evidence).slice(0, 60)}」不在本条核查的 evidence 清单内——`
          + `论断证据必须是已登记的原始证据文件，不能指向未登记路径`);
      }
    }
    const claimText = claims.map((x) => String(x?.claim ?? "")).join(" ");
    const covered = amountTokens(claimText);
    const uncovered = [...amounts].filter((a) => !covered.has(a));
    if (uncovered.length) {
      return refuse(`论断金额未挂原子论断：${uncovered.join("、")} 元 未出现在 benchmark.claims 任何一条里——`
        + `金额论断与其证据须一一对应，未覆盖的金额要么补论断＋证据，要么从 negativeImpact/logic 里删掉`);
    }
  }
  return { ok: true };
}

// ── 判据 B：答案前置禁令 ────────────────────────────────────────────────────

/** 结果数值模式：数字与「结果词」绑定出现即命中。
 *  为什么按「数字×结果词」的邻接判而不按「有没有数字」判：验收口径里合法的数字很多——
 *  总体规模（全量 150 条）、覆盖率（150/150 条有重算值）、阈值（差异率＞5%）、
 *  基准本身（每月 22 天）都是**输入侧**事实，必须能写；只有**结果侧**数值是答案前置。 */
export const ANSWER_PATTERNS = [
  { kind: "结果计数", re: /\d[\d,]*(?:\.\d+)?\s*(?:条|行|笔|人|个|项|份|张|月|元|%|％)\s*(?:的)?\s*(?:偏离|不符|异常|命中|多计|少计|虚增|虚报|偏高|偏低|差异|超标|超付|超标准|不一致|重复)/g },
  { kind: "结果量值", re: /(?:偏离|不符|异常|命中|多计|少计|虚增|虚报|偏高|偏低|差异|差额|超标|超付|净差|净增|净减)\s*(?:行|条|笔|人|个|项|份|张|金额|额)?\s*(?:共|合计|为|达|计|约)?\s*[+\-−]?\s*\d[\d,]*(?:\.\d+)?/g },
  { kind: "汇总量值", re: /(?:合计|总计|净|共|差额)\s*[+\-−]?\s*\d[\d,]*(?:\.\d+)?\s*(?:月|元|万元|条|行|笔|%|％)/g },
  { kind: "占比结果", re: /占[^\d，。；]{0,12}?\d[\d,]*(?:\.\d+)?\s*(?:%|％)/g }, // 字符类排除数字与句读、保留空格：「占结算总额 5.40%」的空格不能挡住命中
  { kind: "结果比对", re: /\d[\d,]*(?:\.\d+)?\s*(?:月|元)\s*(?:vs|VS|对比|相比|与|对)\s*[^\d]{0,8}\d[\d,]*(?:\.\d+)?\s*(?:月|元)/g },
];

/** 阈值语境豁免：紧邻比较符或阈值词的数字是规则参数（差异率＞5%、｜差｜＞0.005 月），不是答案。
 *  只看命中处**前 6 字的尾部**——窗口开太宽会把「大于 0.005 月的 21 条偏离行」整句豁免掉，
 *  而那正是 M-01 的答案前置原文。 */
function isThresholdContext(text, idx) {
  const pre = text.slice(Math.max(0, idx - 6), idx);
  return /[＞>≥≧≤≦<＜]\s*$/.test(pre) || /(阈值|容差|上限|下限|tolerance)\s*$/i.test(pre);
}

/**
 * 答案前置扫描：返回命中清单 [{kind, match, context, field}]，空数组＝合格。
 * @param {string} text 被扫文本（验收口径／单元内容／程序候选的风险依据等）
 * @param {string} field 字段名，只用于报错定位
 */
export function answerFirstHits(text, field = "") {
  const s = String(text ?? "");
  const hits = [];
  for (const { kind, re } of ANSWER_PATTERNS) {
    re.lastIndex = 0;
    for (const m of s.matchAll(new RegExp(re.source, "g"))) {
      if (isThresholdContext(s, m.index)) continue;
      hits.push({ kind, match: m[0], field, context: s.slice(Math.max(0, m.index - 20), m.index + m[0].length + 20) });
    }
  }
  return hits;
}

/** 执行单元的答案前置扫描：单元内容与验收口径都扫——M-01 实案两处都写了答案
 *  （单元内容「标注差值绝对值大于 0.005 月的 21 条偏离行」、验收口径「21 条偏离行…净 +0.67 月」）。 */
export function unitAnswerFirstMisses(units = []) {
  const misses = [];
  for (const u of units ?? []) {
    const id = u?.unitId ?? "?";
    for (const field of ["单元任务", "单元内容", "验收口径"]) { // 单元任务也纳入：真实 units.json（试点项目 P09-U2）三个字段都写过答案
      const hits = answerFirstHits(u?.[field], field);
      if (hits.length) {
        misses.push(`${id}·${field}：验收标准里预填了结果数值（${hits.map((h) => `${h.kind}「${h.match.trim()}」`).join("、")}）——`
          + `验收标准＝判断风险成立＋基准正确，不是复现上游写死的数字；结果数值属执行产出，只许写「须产出什么、须满足什么结构／覆盖／对账要求」`);
      }
    }
  }
  return misses;
}

// ── 判据 A 在 S2 侧的接线：折算口径（DH-07 合同÷约定天数优先） ──────────────

/** 分母 token 归一：去空白；裸数字补「天」（折算语汇里的除数就是天数，写法上常省略单位）。
 *  归一后才能跨单元比较——「÷ 22」与「22 天为唯一适用分母」必须判为同一分母，
 *  否则同一程序里两种写法会被误报成口径冲突。 */
function normDayToken(tok) {
  let t = String(tok).replace(/\s+/g, "");
  t = t.replace(/\/月$/, ""); // 「22天/月」与「22天」是同一分母，写法差异不算口径冲突
  return /^\d/.test(t) && !t.endsWith("天") ? `${t}天` : t;
}

/** 单元主分母提取：折算表达式里的除数，或「N 天为（唯一适用）分母」的声明。
 *  明确标为备选／参照的不作主分母——那正是 DH-07 违规形态，由 unitBenchmarkMisses 的 A 项单独报。 */
export function primaryDenominator(unit) {
  const text = `${unit?.单元任务 ?? ""} ${unit?.单元内容 ?? ""} ${unit?.验收口径 ?? ""}`;
  if (!CONVERSION_RE.test(text)) return null;
  const ALT = /备选|备用|参照|对照|次要|辅助|为副/;
  const cands = [];
  // 除数即分母。「/」须加 (?<![0-9.]) 前视——否则覆盖率写法「150/150 条」会被读成分母 150。
  const DIV = /(?<![0-9.])(?:÷|除以|\/)\s*(\d+(?:\.\d+)?\s*天(?:\s*\/\s*月)?|应出勤天数|实际出勤天数|计薪天数|自然日|工作日|\d+(?:\.\d+)?)/g;
  for (const m of text.matchAll(DIV)) {
    // 时→日折算（「每小时＝每天除以 8」）不是月折算分母，必须排除：否则 8 会被当成主分母，
    // 与同程序其他单元的 22 天误判成口径冲突。真实 P09-U1 原文把两种折算写在同一句里
    // （「每天费用标准等于整月费用标准除以 22、每小时等于每天除以 8」），不加这道排除就会误报。
    if (/(?:每天|每日|日)\s*$/.test(text.slice(Math.max(0, m.index - 6), m.index))) continue;
    cands.push({ tok: normDayToken(m[1]), i: m.index });
  }
  for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*天\s*(?:\/\s*月)?\s*(?:为|作)\s*(?:唯一适用|唯一|适用|主|基准|约定)?\s*分母/g)) cands.push({ tok: `${m[1]}天`, i: m.index });
  // 「以／按／用 …为分母」句式：中间常插「台账自载／记载／所载／的」，不容忍就提不出分母，
  // 于是同一程序内 22 天 vs 应出勤天数的冲突会漏报（本闸实测踩过：漏报后只剩"单方记录"一条缺项）。
  for (const m of text.matchAll(/(?:以|按|用)\s*(?:台账)?\s*(?:自载|记载|填写|所载)?\s*(?:的)?\s*(应出勤天数|实际出勤天数|出勤天数|计薪天数|自然日|工作日)\s*(?:为|作)?\s*(?:主)?分母?/g)) cands.push({ tok: m[1], i: m.index });
  if (!cands.length) return null;
  cands.sort((a, b) => a.i - b.i);
  const primary = cands.find((c) => !ALT.test(text.slice(Math.max(0, c.i - 12), c.i + 24)));
  return (primary ?? cands[0]).tok;
}

/**
 * 执行单元基准闸（S2 统稿后、投影前）：三项，全部只对折算类单元接线（DH-07 语汇触发），
 * 非折算单元零影响——避免把 IT 外包的口径纪律硬套到别的业务域上。
 *   A 约定分母被降为「备选」；B 以台账自载天数充当分母；C 同一程序内单元折算分母互相冲突。
 * @returns {string[]} 缺项清单（空＝合格）
 */
export function unitBenchmarkMisses(units = []) {
  const misses = [];
  const list = Array.isArray(units) ? units : [];
  for (const u of list) {
    const id = u?.unitId ?? "?";
    const text = `${u?.单元任务 ?? ""} ${u?.单元内容 ?? ""} ${u?.验收口径 ?? ""} ${u?.输入素材 ?? ""}`;
    if (!CONVERSION_RE.test(text)) continue;
    const demoted = text.match(/(\d+(?:\.\d+)?)\s*天\s*(?:\/\s*月)?\s*(?:为|作|降为|列为|当作)?\s*(备选|备用|参照|对照|次要|辅助)/);
    if (demoted) {
      misses.push(`${id}：折算口径把约定分母（${demoted[1]} 天／月）降为「${demoted[2]}」——DH-07 折算基数取值优先级为「合同明确约定＞自然日 30＞计薪天数 21.75＞默认 30」，`
        + `合同／招标文件约定的分母是最高优先级，不得作备选口径；不采用的口径须显式排除并写明理由`);
    }
    const selfDen = text.match(/(?:÷|除以|\/|按|以|用)\s*(?:台账)?\s*(?:自载|记载|填写)?\s*(应出勤天数|实际出勤天数|出勤天数)/)
      || text.match(/(应出勤天数|实际出勤天数|出勤天数)\s*(?:为|作|充当)?\s*(?:主)?分母/);
    if (selfDen) {
      misses.push(`${id}：折算分母取被审计单位单方记录的「${selfDen[1]}」——台账／自报表不得充当基准（拿被审对象当基准＝自证清白），`
        + `折算分母须取合同或招标文件的约定值，并写明条款号与原文摘录`);
    }
  }
  const byProg = new Map();
  for (const u of list) {
    const d = primaryDenominator(u);
    if (!d) continue;
    const k = String(u?.programId ?? "?");
    if (!byProg.has(k)) byProg.set(k, []);
    byProg.get(k).push(`${u?.unitId ?? "?"}＝${d}`);
  }
  for (const [pid, items] of byProg) {
    const distinct = new Set(items.map((x) => x.split("＝")[1]));
    if (distinct.size > 1) {
      misses.push(`${pid}：同一程序内单元折算分母冲突（${items.join("；")}）——同一程序的基准须统一；`
        + `确有第二套口径的，须显式排除并写明理由，不得并列当两套答案交下游`);
    }
  }
  return misses;
}

/** 程序候选（分域产物）侧的基准纪律扫描：候选的风险依据／目标里预填结果数值同样属答案前置。
 *  与单元侧同一判据、同一措辞，只换定位串——判据不重复实现。 */
export function proposalAnswerFirstMisses(proposals = [], where = "程序候选") {
  const misses = [];
  for (const [i, p] of (Array.isArray(proposals) ? proposals : []).entries()) {
    const id = p?.事项名称 ? `${where}「${String(p.事项名称).slice(0, 24)}」` : `${where} 第 ${i + 1} 条`;
    for (const field of ["验收口径", "验收标准", "预期证据", "目标"]) {
      const hits = answerFirstHits(p?.[field], field);
      if (hits.length) {
        misses.push(`${id}·${field}：预填了结果数值（${hits.map((h) => `${h.kind}「${h.match.trim()}」`).join("、")}）——`
          + `验收标准＝判断风险成立＋基准正确；结果数值属执行产出，不属验收标准`);
      }
    }
  }
  return misses;
}

// ── verifier 侧：基准复核的 verdict 映射 ───────────────────────────────────

/** verifier 复核结论阶梯（《docs/sop/verifier复核协议.md》）：REFUSE 高于其余各档。
 *  为什么单列 REFUSE 而不并入「不通过」：不通过＝数字算错了（silver 层，重算即可判）；
 *  REFUSE＝基准选错了或基准无权威出处（gold 层），此时**重算再准也没有意义**，
 *  必须退回重新确定基准，不能靠改数字了结。两类问题的处置路径不同，混在一档会被当成算错改数字。 */
export const VERDICT_LADDER = ["REFUSE", "不通过", "无法复核", "部分通过", "通过"];

/** 基准复核判据（verifier 用同一口径，不各自实现）：给一段「基准声明」文本，判它能不能站住。
 *  @returns {{verdict:"REFUSE"|"通过", reasons:string[]}} */
export function reviewBenchmarkBasis({ basis = "", source = "", ref = "", quote = "", conversion = false } = {}) {
  const reasons = [];
  const cls = classifyBenchmarkSource(source);
  if (!String(basis).trim()) reasons.push("基准口径未写明（不知道拿什么当尺子）");
  if (cls.empty) reasons.push("基准出处未写明");
  else if (!cls.authoritative) reasons.push(`基准出处非权威来源（「${source}」不含合同／招标／制度／法规一类约定或强制来源）`);
  else if (cls.selfRecord) reasons.push(`基准出处混入被审计单位单方记录（「${source}」）——台账／自报表是被审对象不是基准`);
  if (!String(ref).trim()) reasons.push("缺条款号／章节号／页码定位，基准无法回溯核证");
  if (String(quote).trim().length < MIN_QUOTE) reasons.push(`缺基准条款原文摘录（${String(quote).trim().length} 字 < ${MIN_QUOTE} 字）`);
  if (conversion || isConversionClaim(basis, source)) {
    if (!CONTRACT_SOURCE_RE.test(String(source))) reasons.push("折算类基准的出处不是合同／招标一类约定（DH-07：折算基数是合同条款事项，制度给不出每月按几天折算）");
    const den = String(basis);
    if (SELF_DENOMINATOR_RE.test(den) && !CONTRACT_SOURCE_RE.test(den)) reasons.push("折算分母取被审计单位自载天数（DH-07 约定优先）");
  }
  return { verdict: reasons.length ? "REFUSE" : "通过", reasons };
}
// ── 闸判据作为数据（P1-c lossless brief）：写手派单 inline 的机器验收标准，从本模块同一常量派生 ──
// 纪律：判据单源——这里只暴露上方闸真正执行的判据，不另写一套；闸改判据这里跟着改（同文件同常量）。
// 写手拿到的是数据不是源码指针：无需读 benchmark-gate.mjs 反推（取证：读闸源码 9–14 轮/写手）。
export const UNIT_GATE_CRITERIA = {
  answerFirst: {
    scannedFields: ["单元任务", "单元内容", "验收口径"], // unitAnswerFirstMisses 实扫字段
    hitKinds: ANSWER_PATTERNS.map((p) => p.kind),
    exempt: "紧邻比较符（＞≥≤＜）或阈值词（阈值/容差/上限/下限）的数字属规则参数，不算答案",
  },
  conversion: {
    triggerRe: CONVERSION_RE.source, // isConversionClaim/unitBenchmarkMisses 同一触发正则
    denominatorPriority: ["合同明确约定", "自然日 30", "计薪天数 21.75", "默认 30"],
    forbidden: ["约定分母降为备选/参照", "台账自载天数（应出勤/实际出勤/出勤天数）充当分母", "同一程序内各单元主分母不一致"],
    sourceRequirement: "折算分母出处须合同/招标一类约定（制度/法规不足以充当分母出处）",
  },
};

/** 执行单元闸判据的人读行（brief「闸判据」节数据源）：答案前置＋折算口径＋基准权威性，全部派生自上方常量。 */
export function unitGateCriteriaLines() {
  const a = UNIT_GATE_CRITERIA.answerFirst;
  const c = UNIT_GATE_CRITERIA.conversion;
  return [
    `答案前置禁令（机扫字段：${a.scannedFields.join("／")}；命中形态：${a.hitKinds.join("、")}）：数字与结果词邻接即拦——结果数值属执行产出，不属验收标准；${a.exempt}。输入侧事实（总体规模/覆盖率要求/阈值/基准本身如「每月 22 天」）可以写。`,
    `折算口径（触发词正则：${c.triggerRe}）：命中折算语汇的单元，分母取值优先级＝${c.denominatorPriority.join("＞")}；禁止：${c.forbidden.join("；")}。${c.sourceRequirement}。引用规则编号的单元，分母/阈值/口径三要素须与规则层一致，确有偏离的须在该单元内写明偏离理由。`,
    `基准权威性：任何差异/多计/少计/偏离/不符判断，基准须出自合同/招标文件/投标文件/制度/法规一类约定或外部强制来源，并写明条款号与原文摘录；被审计单位单方记录（台账/自报表/自制汇总表/系统导出件）是被审对象不是基准。约定文件未在卷的写成资料缺口去索取，不得先用台账口径出数。`,
  ];
}
