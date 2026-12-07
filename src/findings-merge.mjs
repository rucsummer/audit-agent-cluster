// 交付结构 redesign（2026-12-03 用户审准）：审计发现 / 问题底稿 / 核查底稿 三线。
// 本模块＝并归引擎的契约层（通用零项目词，换项目照跑）：
//   ① 并归提示词：AI 按三要素（同控制环节/同差异双方/同期间数据基数）把证实 ISS 集归到管理方面，
//      独立增量事实保留为子发现；合理即可，无需人裁（用户裁定，推翻旧"裁定权在人"）。
//   ② 结构机闸：覆盖分区（每个证实 ISS 恰好归入一个子发现，不缺不重不越域）＋金额同源只列一次
//      （同一金额跨子发现重复出现即拒，禁跨发现相加的第一道机闸）＋形态校验。
//   ③ FD 编号机械派号（FD-1~N 按组序/子发现序，AI 不派号，编号三处一致由程序保证）。
//   ④ 审计发现 md 机械装配：周小结抬头（审计发现/审计项目/审计期间/发现时点）＋主要审计发现
//      （管理方面分组 1/2/3＋子发现（1）（2），标题点本质＋金额＋事实叙述＋详情见问题底稿 FD-x）
//      ＋问题底稿索引（FD↔ISS 编号追溯，只写问题不写报告框架）。
//   ⑤ 问题底稿（FD-x）编制提示词＋形态闸＋并归溯源闸（开头一行"本发现由核查底稿 ISS-x/y/z 并归而来"）。
// 核查底稿＝现逐 ISS 底稿（编号保留 ISS-x，源目录不动，交付层改名分放）。
// 人介入时点：出完审计发现＋问题底稿之后（定性/缺陷级别/损失认定归人）；并归自动不等人裁。
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, isAbsolute, relative, resolve } from "node:path";
import { ISSUE_ID } from "./index-check.mjs";
import { readSheetRows } from "./deliverables.mjs";
import { TOOLS_DIR } from "./discipline-gates.mjs";

export const FINDINGS_STRUCTURE_REL = join("analysis", "审计发现结构.json");
export const FD_PAPER_DIR = "analysis/问题底稿";
export const FINDINGS_DOC_REL = join("deliverables", "审计发现.docx");
export const FINDINGS_DRAFT_NAME = join("中间稿", "审计发现.md");
export const FD_ID = /^FD-\d+$/;

const gateError = (message) => Object.assign(new Error(`机读闸 FAIL：${message}——半套不送审`), { code: "GATE" });
const relPath = (p) => String(p).replaceAll("\\", "/").replace(/^\.\//, "");

/** 冻结片段入提示词：只拦病态超长，截断显式标注（同 S4 freezeFragment 纪律，不静默丢内容）。 */
const freeze = (value, cap = 20000) => {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return text.length <= cap ? text : `${text.slice(0, cap)}…（超长已截断：原 ${text.length} 字符）`;
};

/**
 * 并归引擎提示词（AI 裁量，零项目词）。输入＝证实 ISS 集（事实/差异双方/控制环节/期间/金额/证据）。
 * 输出 JSON：groups[{aspect, findings[{title, narrative, sourceIssues}]}]；FD 号由程序派，AI 不写。
 */
export function buildFindingsMergePrompt(entries) {
  // 定性线索（2026-12-04 用户审准）：片段带 natureClue 才渲染线索段与定性参考指引——
  // 无线索的旧输入提示词字节不变（jobId/inputHash 不漂移，旧 run 续跑不受扰）。
  const hasClue = entries.some((e) => (e.issue?.fragment ?? e.fragment ?? {}).natureClue);
  return [
    `你是 project-scribe。当前任务：审计发现并归（报告编排层，AI 裁量，合理即可，无需人工裁定）。`,
    `输入为「事实已证实」问题集（每条含事实、比对基准、差异、负面影响、期间、证据引用）。任务：按管理方面把这些问题并归为若干审计发现/子发现。`,
    `并归三要素：同一控制环节、同一差异双方、同一期间与数据基数的问题归同一个管理方面；有独立增量事实的保留为该方面下的子发现。不按文本相似度吞并，逐对核对三要素后再归。`,
    `问题集：`,
    ...entries.map((e) => {
      const f = e.issue?.fragment ?? e.fragment ?? {};
      return [
        `- ${e.issueId}（核查单 ${f.checkId ?? "?"}，程序 ${f.programId ?? "?"}）`,
        `  事项：${freeze(f.subject ?? "", 600)}`,
        `  事实：${freeze(f.facts ?? "")}`,
        `  基准：${freeze(f.benchmark ?? "", 3000)}`,
        `  差异：${freeze(f.difference ?? "", 1500)}`,
        `  负面影响：${freeze(f.negativeImpact ?? "", 1500)}`,
        ...(f.natureClue ? [`  定性线索（三侧白描）：制度侧 ${freeze(f.natureClue.requirement ?? "", 600)}；载体侧 ${freeze(f.natureClue.carrier ?? "", 600)}；执行侧 ${freeze(f.natureClue.execution ?? "", 600)}`] : []),
        `  期间：${f.periodStart ?? "未登记"} 至 ${f.periodEnd ?? "未登记"}`,
      ].join("\n");
    }),
    ``,
    `产出要求：`,
    `1. 管理方面名＝控制环节的人话命名（如"结算确认控制"式，按本案事实定，不套模板）；每个管理方面下若干子发现。`,
    `2. 每个子发现：title＝标题点本质＋金额（记录额/测算值，非损失认定；无金额影响的写风险本质）；narrative＝事实叙述（差异双方＋差异值＋负面影响，自包含≥3 句，纯人话审计语言，禁机器词/英文字段名/程序内部编号裸用）；sourceIssues＝来源问题号列表。`,
    `3. 覆盖分区：每个输入问题号恰好归入一个子发现，不缺、不重、不新增未输入的问题号。一条问题横跨多个方面时归入其主要增量所在方面，其余方面叙述可互引但不重复列金额。`,
    `4. 金额同源只列一次：同一笔金额（同一数据基数）只在一个子发现的 title/narrative 出现，禁止跨子发现重复列示，禁止把不同子发现的金额相加；多口径差额分列不相加、不取均值；测算值标明"测算/估算"，敞口标明"敞口"。`,
    `5. 不定性定级、不认定损失（归人工）；资料不足如实写缺口，不虚构证实；事实与金额照输入片段原文口径，不改写数字。`,
    ...(hasClue ? [`定性参考：带「定性线索（三侧白描）」的问题，发现层定性直接引用该线索（制度有无要求/载体有无栏位/执行有无记录）作白描依据，不重新读证据；定性类别仍归人工/发现层结论，线索本身不是定性断语。`] : []),
    `6. narrative 不写"FD-"编号、不写"详情见"（由程序统一追加）；不写核查过程/版本号/门禁/仓库路径。`,
    `完成后回复最后一行 JSON（不要输出其他 JSON）：`,
    `{"segment":"flow2-s4-findings","groups":[{"aspect":"<管理方面名>","findings":[{"title":"<标题点本质＋金额>","narrative":"<事实叙述>","sourceIssues":["<问题号>"]}]}],"done":true}`,
  ].join("\n");
}

/** 金额 token 提取（元/万元；剔除 0 值——零额记载可在多个发现合法出现）。 */
export function amountTokens(text) {
  const out = new Set();
  for (const m of String(text ?? "").matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(万元|元)/g)) {
    const n = Number(m[1].replaceAll(",", "")) * (m[2] === "万元" ? 10000 : 1);
    if (Number.isFinite(n) && n !== 0) out.add(`${n}${m[2] === "万元" ? "万元" : "元"}`);
  }
  return out;
}

/**
 * 结构机闸＋机械派号：AI 回执 groups → 规范化结构（fdId=FD-1~N）。
 * 覆盖分区/形态/金额同源只列一次，任一不过即 GATE（fail-closed，半套不送审）。
 */
export function validateFindingsStructure(raw, issueIds) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.groups) || !raw.groups.length) throw gateError(`并归回执缺有效 groups（非空数组）`);
  const expected = new Set(issueIds);
  const seen = new Map();
  const groups = [];
  let n = 0;
  const amountOwner = new Map();
  for (const [gi, g] of raw.groups.entries()) {
    if (!g || typeof g.aspect !== "string" || !g.aspect.trim()) throw gateError(`groups[${gi}] 缺管理方面名 aspect`);
    if (!Array.isArray(g.findings) || !g.findings.length) throw gateError(`管理方面「${g.aspect}」缺子发现 findings`);
    const findings = [];
    for (const [fi, f] of g.findings.entries()) {
      const at = `「${g.aspect}」子发现[${fi}]`;
      if (!f || typeof f.title !== "string" || !f.title.trim()) throw gateError(`${at} 缺标题 title`);
      if (typeof f.narrative !== "string" || f.narrative.trim().length < 30) throw gateError(`${at} 事实叙述过短（须自包含：差异双方＋差异值＋负面影响）`);
      if (/FD-\d/.test(f.title) || /FD-\d/.test(f.narrative)) throw gateError(`${at} 标题/叙述含 FD 编号（编号由程序派，AI 不写）`);
      if (!Array.isArray(f.sourceIssues) || !f.sourceIssues.length) throw gateError(`${at} 缺来源问题号 sourceIssues`);
      for (const id of f.sourceIssues) {
        if (typeof id !== "string" || !ISSUE_ID.test(id)) throw gateError(`${at} 来源问题号非法：${id}`);
        if (!expected.has(id)) throw gateError(`${at} 来源问题号不在证实问题集：${id}`);
        if (seen.has(id)) throw gateError(`${id} 重复归入「${seen.get(id)}」与「${g.aspect}」（覆盖分区：每问题恰好一个子发现）`);
        seen.set(id, g.aspect);
      }
      n += 1;
      const fdId = `FD-${n}`;
      for (const a of amountTokens(`${f.title} ${f.narrative}`)) {
        if (amountOwner.has(a) && amountOwner.get(a) !== fdId) throw gateError(`金额 ${a} 同源重复列示于 ${amountOwner.get(a)} 与 ${fdId}（同源只列一次，禁跨发现相加）`);
        amountOwner.set(a, fdId);
      }
      findings.push({ fdId, title: f.title.trim(), narrative: f.narrative.trim(), sourceIssues: [...f.sourceIssues] });
    }
    groups.push({ aspect: g.aspect.trim(), findings });
  }
  const missing = [...expected].filter((id) => !seen.has(id));
  if (missing.length) throw gateError(`并归覆盖缺问题：${missing.join("、")}（每个证实问题必须归入一个子发现）`);
  return { version: 1, groups };
}

/** 结构覆盖闸（S5/交付消费侧）：结构分区必须与获准问题集完全一致（不缺不重不越域）。 */
export function assertStructureCovers(structure, issueIds) {
  const ids = (structure?.groups ?? []).flatMap((g) => g.findings.flatMap((f) => f.sourceIssues));
  const want = new Set(issueIds), got = new Set(ids);
  if (ids.length !== got.size) throw gateError(`审计发现结构来源问题号重复（覆盖分区被破坏）`);
  const missing = [...want].filter((id) => !got.has(id));
  const extra = [...got].filter((id) => !want.has(id));
  if (missing.length || extra.length) throw gateError(`审计发现结构与获准问题集不符：缺 ${missing.join("、") || "无"}；多 ${extra.join("、") || "无"}`);
  return true;
}

export function allFindings(structure) {
  return (structure?.groups ?? []).flatMap((g) => g.findings.map((f) => ({ ...f, aspect: g.aspect })));
}

/**
 * 审计发现 md 机械装配（周小结抬头＋管理方面分组＋子发现＋详情见FD＋编号追溯索引）。
 * header＝{project, periodStart, periodEnd, asOf}；只写问题，不写基本情况/范围方式框架。
 */
export function assembleFindingsMarkdown(structure, header) {
  if (!structure?.groups?.length) throw gateError(`审计发现结构为空，不能装配阅读件`);
  const lines = [
    `# 审计发现`, ``,
    `审计项目：${header.project}`,
    `审计期间：${header.periodStart}至${header.periodEnd}`,
    `发现时点：${header.asOf}`, ``,
    `## 主要审计发现`, ``,
  ];
  structure.groups.forEach((g, gi) => {
    lines.push(`### ${gi + 1}、${g.aspect}`, ``);
    g.findings.forEach((f, fi) => {
      lines.push(`**（${fi + 1}）${f.title}**`, ``);
      const body = f.narrative.replace(/[。；;]\s*$/, "");
      lines.push(`${body}。详情见问题底稿 ${f.fdId}。`, ``);
    });
  });
  lines.push(`## 问题底稿索引（编号追溯）`, ``);
  lines.push(`| 发现编号 | 管理方面 | 来源核查底稿 |`, `| --- | --- | --- |`);
  for (const f of allFindings(structure)) lines.push(`| ${f.fdId} | ${f.aspect} | ${f.sourceIssues.join("、")} |`);
  lines.push(``);
  return lines.join("\n");
}

/** 零问题分支的审计发现 md（受控：真实覆盖说明＋缺口披露，不伪造发现）。 */
export function assembleZeroFindingsMarkdown(header, coverage) {
  return [
    `# 审计发现`, ``,
    `审计项目：${header.project}`,
    `审计期间：${header.periodStart}至${header.periodEnd}`,
    `发现时点：${header.asOf}`, ``,
    `## 主要审计发现`, ``,
    `本次审计未发现需报告的证实问题。`, ``,
    `程序覆盖：${coverage?.text ?? "未登记"}`, ``,
    ...(coverage?.pending?.length ? [`待核与缺口披露：`, ...coverage.pending.map((x) => `- ${x}`), ``] : []),
  ].join("\n");
}

/**
 * 问题底稿（FD-x）编制提示词：支撑并归发现的证据汇总（影像定值＋独立重算＋条款），
 * 开头一行简明并归溯源；三段式人读合格；定性待定性、损失待人工。
 */
export function buildFindingPaperPrompt(group, entries, compiled) {
  const wpOf = (id) => compiled.find((c) => c.issueId === id)?.wpFile ?? `analysis/底稿/底稿_${id}_*.xlsx`;
  const list = group.findings.map((f) => {
    const src = f.sourceIssues.map((id) => `${id}（核查底稿 ${wpOf(id)}）`).join("、");
    return `- ${f.fdId}：${f.title}｜来源：${src}｜底稿 ${FD_PAPER_DIR}/问题底稿_${f.fdId}_<事项简称>.xlsx`;
  }).join("\n");
  // 定性线索（三侧白描，S3 核查结论 natureClue 随片段）：供结论页定性参考直接引用、不重读证据；
  // 本组来源问题均无线索时零输出（旧输入提示词字节不变）。
  const clueLines = group.findings.flatMap((f) => f.sourceIssues.flatMap((id) => {
    const e = entries.find((x) => x.issueId === id);
    const nc = e?.issue?.fragment?.natureClue ?? e?.fragment?.natureClue;
    return nc ? [`- ${f.fdId}←${id}：制度侧 ${freeze(nc.requirement ?? "", 600)}；载体侧 ${freeze(nc.carrier ?? "", 600)}；执行侧 ${freeze(nc.execution ?? "", 600)}`] : [];
  }));
  return [
    `你是 working-paper-writer。当前任务：编制问题底稿（审计发现的证据汇总，一个子发现一份 Excel）。`,
    `工作目录即项目根：相对路径直读；找文件/搜内容一律用 search_files 工具，禁止 bash find/grep 式全盘搜索。`,
    `本批管理方面：${group.aspect}，共 ${group.findings.length} 个子发现：`,
    list,
    ``,
    `编制口径：`,
    `1. 问题底稿＝支撑该并归发现的证据汇总，不是核查过程重演（核查过程留痕在来源核查底稿，只读引用，不改写原件）。逐份读来源核查底稿与素材包，把支撑发现的原件影像定值、独立重算、条款依据汇总进来。`,
    `2. 用 python ${join(TOOLS_DIR, "xlsx_workpaper.py")} 按 spec 生成（开工先跑 --templates 读工具手册），spec 顶层 "structure":"logic"。固定页：发现概述（首）／证据汇总／独立重算与条款依据／结论与待人工事项／提取与复核说明（末）；中间页按发现类型加来源分表/比对/差异明细。`,
    `3. **发现概述页开头一行简明并归溯源：「本发现由核查底稿 ${group.findings[0].sourceIssues.join("、")} 并归而来」（按各子发现实际来源号写，一行，简明扼要）**；note 以「审计发现：谁＋什么资料＋什么偏差＋多少钱（或什么风险）」一句话领起并置 finding:true。`,
    `4. 三段式：A 原始（证据汇总页：原件影像定值摘录，带源件/页码/工作表定位）；B 过程（独立重算与条款依据页：计算列用公式＋跨页引用，禁硬编码派生值；条款带制度名/条款号/原文摘录）；C 结论（结论与待人工事项页：定性栏「待定性」、损失认定「待人工」）。每页 note＝标题＋来源＋期间＋口径，logic 行写「输入是哪／做什么／输出到哪」。`,
    ...(clueLines.length ? [
      `定性参考（三侧白描线索，来自核查结论登记的制度/载体/执行三侧事实）：在结论与待人工事项页附下列线索作定性白描依据，供人工定性直接引用、不重读证据；定性栏仍「待定性」，定性类别归人工，线索不是定性断语：`,
      ...clueLines,
    ] : []),
    `5. 金额同源只列一次：同一笔金额只在本底稿列示一次（合计与分解不重复计列）；多口径分列不相加；测算值/敞口标明性质。数字照来源核查底稿与素材包原文，不得臆造。`,
    `6. 审计语言禁机器词与档案黑话；sheet 名纯中文人话；来源问题号只在并归溯源行与追溯列出现，正文用审计语言。内部工序（机读登记/提取缺行）归提取与复核说明页，不构成被审计单位问题。`,
    `7. 交付前必跑复验：python ${join(TOOLS_DIR, "xlsx_workpaper.py")} --validate <底稿.xlsx>，ok:false 修到 true 再回复完成。`,
    `完成后回复最后一行 JSON（file 填实际保存的相对路径）：`,
    `{"fdPapers":[${group.findings.map((f) => `{"fdId":"${f.fdId}","file":"${FD_PAPER_DIR}/问题底稿_${f.fdId}_<事项简称>.xlsx"}`).join(",")}],"done":true}`,
  ].join("\n");
}

/** 问题底稿形态闸：analysis/问题底稿/问题底稿_FD-<n>_<简称>.xlsx，项目根内，编号相符。 */
export function findingPaperFormGate(projectRoot, fdId, file) {
  if (!FD_ID.test(fdId)) throw gateError(`发现编号非法：${fdId}`);
  if (typeof file !== "string" || !file.trim()) throw gateError(`${fdId} 未回报问题底稿`);
  if (!/\.xlsx$/i.test(file)) throw gateError(`${fdId} 问题底稿形态不符：须交 Excel（${FD_PAPER_DIR}/问题底稿_${fdId}_<事项简称>.xlsx），收到 ${file}`);
  if (isAbsolute(file)) {
    const rel = relative(resolve(projectRoot), resolve(file));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw gateError(`${fdId} 问题底稿不在项目根内：${file}`);
    file = rel;
  }
  const rel = relPath(file), prefix = `${FD_PAPER_DIR}/问题底稿_${fdId}_`;
  if (!rel.startsWith(prefix) || rel.slice(FD_PAPER_DIR.length + 1).includes("/")) throw gateError(`${fdId} 问题底稿文件名与发现编号不符（须 ${prefix}<事项简称>.xlsx），收到 ${file}`);
  return rel;
}

/**
 * 并归溯源闸：首表须含一行「本发现由核查底稿 ISS-x、ISS-y 并归而来」，
 * 该行来源号集合与结构 sourceIssues 完全一致（不缺不多，ISS-1 不误匹配 ISS-10）。
 */
export function validateFindingPaperTrace(projectRoot, relFile, finding) {
  const abs = join(projectRoot, relFile);
  if (!existsSync(abs)) throw gateError(`${finding.fdId} 问题底稿未落盘：${relFile}`);
  let rows;
  try { rows = readSheetRows(abs); } catch (e) { throw gateError(`${finding.fdId} 问题底稿不可读：${e.message}`); }
  const texts = rows.flatMap((r) => Object.values(r).filter((v) => typeof v === "string"));
  const trace = texts.find((t) => t.includes("本发现由核查底稿") && t.includes("并归而来"));
  if (!trace) throw gateError(`${finding.fdId} 问题底稿缺并归溯源行（须「本发现由核查底稿 … 并归而来」）`);
  const got = new Set(trace.match(/ISS-[A-Za-z0-9-]+/g) ?? []);
  const want = new Set(finding.sourceIssues);
  const missing = [...want].filter((id) => !got.has(id));
  const extra = [...got].filter((id) => !want.has(id));
  if (missing.length || extra.length) throw gateError(`${finding.fdId} 并归溯源行来源号与结构不符：缺 ${missing.join("、") || "无"}；多 ${extra.join("、") || "无"}`);
  return true;
}

/** 读结构件（S5/交付消费侧）：坏 JSON/缺形态即 GATE，不默认空结构。 */
export function readFindingsStructure(projectRoot) {
  const abs = join(projectRoot, FINDINGS_STRUCTURE_REL);
  if (!existsSync(abs)) throw gateError(`缺审计发现结构件：${FINDINGS_STRUCTURE_REL}（S4 并归段未产出）`);
  let raw;
  try { raw = JSON.parse(readFileSync(abs, "utf-8")); } catch (e) { throw gateError(`审计发现结构件 JSON 损坏：${e.message}`); }
  if (!raw || !Array.isArray(raw.groups) || !raw.groups.length) throw gateError(`审计发现结构件缺有效 groups`);
  for (const g of raw.groups) for (const f of g.findings ?? []) {
    if (!FD_ID.test(f.fdId ?? "")) throw gateError(`审计发现结构件发现编号非法：${f.fdId ?? "缺"}`);
  }
  return raw;
}
/** 按结构找盘上问题底稿件（每 FD 一份，编号前缀精确匹配；缺件如实报缺）。 */
export function findingPaperFiles(projectRoot, structure) {
  const dir = join(projectRoot, FD_PAPER_DIR);
  const names = existsSync(dir) ? readdirSync(dir) : [];
  const out = [], missing = [];
  for (const f of allFindings(structure)) {
    const hit = names.filter((n) => n.startsWith(`问题底稿_${f.fdId}_`) && /\.xlsx$/i.test(n) && !n.startsWith("~$"));
    if (hit.length !== 1) { missing.push(`${f.fdId}（${hit.length ? "多件" : "缺件"}）`); continue; }
    out.push({ fdId: f.fdId, file: `${FD_PAPER_DIR}/${hit[0]}`, sourceIssues: f.sourceIssues, fp: f.fp ?? null });
  }
  if (missing.length) throw gateError(`问题底稿缺件/重件：${missing.join("、")}`);
  return out;
}

/** 抬头事实（通用）：项目名取项目名片，期间取片段登记/名片兜底，发现时点取当前日期。 */
export function findingsHeader({ projectRoot, issues, minimalFacts, now }) {
  const facts = minimalFacts ?? {};
  let project = (facts.项目名称 || facts.审计范围 || basenameOf(projectRoot)).replace(/[。；;]\s*$/, "");
  if (!/审计/.test(project)) project = `${project}专项审计`;
  const starts = issues.map((i) => i?.fragment?.periodStart).filter(Boolean).sort();
  const ends = issues.map((i) => i?.fragment?.periodEnd).filter(Boolean).sort();
  const period = facts.审计期间 ?? "";
  // 期间起止优先取片段登记；缺省从名片期间行提取形如「2023-06 ~ 2024-09」的首尾两个日期，避免把括号注记/跨期说明误当期间。
  const pm = period.match(/(\d{4}[-年/]\d{1,2}(?:[-月/]\d{1,2})?)\s*[~至—\-–]\s*(\d{4}[-年/]\d{1,2}(?:[-月/]\d{1,2})?)/);
  const periodStart = starts[0] ?? (pm ? pm[1] : "未登记");
  const periodEnd = ends.at(-1) ?? (pm ? pm[2] : "未登记");
  const d = new Date(now ?? Date.now());
  const asOf = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  return { project, periodStart, periodEnd, asOf };
}
const basenameOf = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() ?? "未登记";