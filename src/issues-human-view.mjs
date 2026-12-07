// 问题清单人读投影＋出口闸（2026-11-29 人读化批，cluster2 侧渲染；audit-agents issue_render 属共享仓只读不改）。
// 单一规则源：渲染器 scripts/render-issues-human.mjs 与测试都从本模块取投影/闸规则，禁另造旁路。
// 权威纪律：docs/sop/交付物写作规范.md（说完整/括号纪律/人机分开/编号退附录）；语言净化单源 src/human-language.mjs。
// 边界：只做显示层投影与净化——问题片段（issues/frag-*.json 或运行账 issue-packages）机器语义一字不动；
// 编号/原始证据路径全量退「机器支撑」sheet（机扫豁免区），主表纯中文人话。
import { sanitizeText, JARGON_SUB } from "./human-language.mjs";

export const ISSUE_GATE_CODE = "ISSUES_HUMAN_GATE";
export const SHEET_GUIDE = "读我";
export const SHEET_MAIN = "问题清单";
export const SHEET_MACHINE = "机器支撑"; // 机扫明确豁免的机读支撑表（human_readable_check 跳过）
// 主表列名纯中文（禁英文/中英夹杂）；编号退机器支撑 sheet。
export const ISSUE_HEADERS = ["序号", "问题标题", "所属方面", "问题详述（事实与依据）", "影响与后果", "定性状态", "管理建议", "来源程序"];
export const MACHINE_HEADERS = ["问题编号", "清单行号", "来源程序号", "核查步骤号", "问题版本", "结论态", "证据引用（原始路径与指纹）"];

const STATUS_CN = {
  confirmed: "事实已确认，定性待审计负责人审定",
  finding: "合理性存疑，定性待审计负责人审定",
  pending: "待核疑点",
  preliminary: "初步成立待定性",
  excluded: "已排除",
  fieldwork: "待现场核查",
};
const SUGGESTION_PLACEHOLDER = "改进方向待定性审定后由审计组出具（本清单不预填）";

const clean = (s) => String(s ?? "").replace(/（[^）]*）/g, "").replace(/\([^)]*\)/g, "").trim();
const len = (s) => [...String(s ?? "")].length;

/** 问题标题：直接点明「这是个啥问题」（非白描事实堆砌）。
 *  优先 fragment.title（写手显式标题）；否则证实问题取负面影响首句（冒号前论断），
 *  存疑问题取存疑依据首分句；再退事项主题（去括号）。通用规则，零项目词。 */
export function deriveTitle(f) {
  if (f.title && len(f.title) >= 6) return f.title;
  if (f.conclusion === "confirmed" && f.negativeImpact) {
    const head = String(f.negativeImpact).split("：")[0];
    if (len(head) >= 8 && len(head) <= 60) return head;
    const sent = String(f.negativeImpact).split("。")[0];
    if (len(sent) >= 8 && len(sent) <= 60) return sent;
  }
  if (f.doubtBasis) {
    const clause = String(f.doubtBasis).split("，")[0];
    if (len(clause) >= 8 && len(clause) <= 60) return clause;
  }
  return clean(f.subject || f.issueId || "");
}

/** 单问题人读投影。ctx={program, names:Map(itemId→业务名), wpSuggestion}。
 *  返回 {main:[8列], machine:[7列]}。主表纯中文人话；编号/路径/指纹全量进 machine。 */
export function projectIssue(f, ctx = {}) {
  const { program, names = new Map(), wpSuggestion = "" } = ctx;
  const opts = { names };
  const title = sanitizeText(deriveTitle(f), { ...opts, routing: false });
  const aspect = sanitizeText(program?.审计重点方面 || program?.事项名称 || "", opts);
  const facts = sanitizeText(f.facts, opts);
  const basis = f.benchmark?.basis || f.checkRecord?.basis || "";
  const source = f.benchmark?.source || "";
  let detail = facts;
  if (basis) detail += `\n判定依据：${sanitizeText(basis, opts)}`;
  if (source) detail += `\n依据来源：${sanitizeText(source, opts)}`;
  const impactRaw = f.negativeImpact || f.doubtBasis || "";
  let impact = sanitizeText(impactRaw, opts);
  if (f.consequenceEvidence) impact += `\n佐证：${sanitizeText(f.consequenceEvidence, opts)}`;
  if (!impact) impact = "本问题不涉及金额认定，影响见问题详述。";
  const status = STATUS_CN[f.conclusion] || "待定性";
  const suggestion = sanitizeText(f.suggestion || wpSuggestion || SUGGESTION_PLACEHOLDER, opts);
  const programName = sanitizeText(program?.事项名称 || "", opts);
  const main = [0, title, aspect, detail, impact, status, suggestion, programName];
  const evidenceText = (f.evidence ?? []).map((e) => `${e.file}#${e.loc ?? ""}（${e.note ?? ""}；指纹 ${e.fp ?? ""}）`).join("\n");
  const machine = [f.issueId, `L-${f.issueId}`, f.programId ?? "", f.checkId ?? "", String(f.issueRevision ?? 1), f.conclusion ?? "", evidenceText];
  return { main, machine };
}

/** 整册投影：主表序号连续＋读我导读＋机器支撑全量。issues 按传入序（受理序）。 */
export function projectIssues(issues, ctxOf) {
  const mainRows = [];
  const machineRows = [];
  issues.forEach((f, i) => {
    const { main, machine } = projectIssue(f, ctxOf(f));
    mainRows.push([i + 1, ...main.slice(1)]);
    machineRows.push(machine);
  });
  const confirmed = issues.filter((f) => f.conclusion === "confirmed").length;
  const finding = issues.filter((f) => f.conclusion === "finding").length;
  const guide = [
    "问题清单（人读版）",
    "",
    `本表共 ${issues.length} 项问题：事实已确认 ${confirmed} 项、合理性存疑 ${finding} 项。`,
    "一、本表列什么：只列已经取得证据证实或合理性存疑的问题，每问题一条，列问题标题、所属方面、问题详述（事实与依据）、影响与后果、定性状态、管理建议与来源程序。",
    "二、怎么读：先看「问题标题」一句话了解这是什么问题；再读「问题详述」了解事实与判定依据；「影响与后果」说明为什么值得注意；「管理建议」给改进方向。",
    "三、定性纪律：本清单只整理事实与依据，问题定性、缺陷级别与损失认定归审计负责人审定，「定性状态」列如实标注待审定，不预填性质帽子。",
    "四、编号与证据：问题编号、来源程序号、核查步骤号与原始证据路径指纹全量在「机器支撑」表，供追溯；主表用业务名称，不写内部编号。",
    "五、金额口径：本表金额均为账面记录额，不是损失认定；不同问题涉及的人员和期间有重叠，各条金额禁止直接相加。",
  ];
  return { mainRows, machineRows, guide };
}

// 主表禁词（档案黑话＋英文状态词＋仓库路径＋格式名＋内部编号）——闸独立机检，与机扫同精神。
const BANNED_MAIN = [
  ...JARGON_SUB.map(([bad]) => bad),
  "pending", "preliminary", "confirmed", "excluded", "awaiting_human", "estimate", "partial", "finding",
  "analysis/", "extracted/", "verification/", "project_profile/", "materials/", "_work/",
  ".json", ".jsonl", ".xlsx", ".docx", ".csv", ".md", ".png",
];
const CODE_RE = /\b(ISS-\d+|L-ISS-\d+|P\d+-U\d+(-C\d+)?|SUS-\d+|WP-[A-Z]+-\d+)\b/;
const ASCII_HEADER_RE = /[A-Za-z]/;

/** 问题清单人读出口闸（fail-closed）。入参＝投影 issues＋回读后的主表/机器支撑网格（含表头行）。
 *  H1 表头纯中文契约｜H2 每问题有标题（非空、非白描事实复述、≥6字）｜H3 定性状态人读词
 *  H4 主表禁机器词/黑话/路径/格式名/内部编号（编号退机器支撑）｜H5 机器支撑全量含编号与证据。 */
export function issuesHumanGate({ issues, mainGrid, machineGrid }) {
  const issuesOut = [];
  const add = (rule, where, detail) => issuesOut.push({ rule, where, detail });
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!mainGrid?.length || !eq(mainGrid[0], ISSUE_HEADERS)) add("H1表头", "主表", `表头必须==契约八列纯中文，实际 ${JSON.stringify(mainGrid?.[0])}`);
  else if (ASCII_HEADER_RE.test(mainGrid[0].join(""))) add("H1表头", "主表", "列名禁英文/中英夹杂");
  if (!machineGrid?.length || !eq(machineGrid[0], MACHINE_HEADERS)) add("H1表头", "机器支撑", `表头必须==契约七列，实际 ${JSON.stringify(machineGrid?.[0])}`);
  const main = (mainGrid ?? []).slice(1);
  const machine = (machineGrid ?? []).slice(1);
  if (main.length !== issues.length) add("H2标题", "主表", `应 ${issues.length} 行（一问题一行），实际 ${main.length}`);
  main.forEach((r, i) => {
    const title = String(r[1] ?? "");
    if (len(title) < 6) add("H2标题", `主表第${r[0]}行`, `问题标题须≥6字直接点明问题，实际「${title}」`);
    const facts = String(issues[i]?.facts ?? "");
    if (facts && title === facts.slice(0, len(title))) add("H2标题", `主表第${r[0]}行`, "标题不得是白描事实开头复述，须点明问题本质");
    if (!/待审定|待定性|已确认|存疑|待核|已排除|待现场/.test(String(r[5] ?? ""))) add("H3定性", `主表第${r[0]}行`, `定性状态须人读词，实际「${r[5] ?? ""}」`);
    r.forEach((cell, ci) => {
      const s = String(cell ?? "");
      for (const bad of BANNED_MAIN) if (s.includes(bad)) add("H4禁机器词", `主表第${r[0]}行「${ISSUE_HEADERS[ci]}」`, `含禁词「${bad}」`);
      if (CODE_RE.test(s)) add("H4禁机器词", `主表第${r[0]}行「${ISSUE_HEADERS[ci]}」`, `内部编号裸用：${s.match(CODE_RE)[0]}（退机器支撑）`);
    });
  });
  // H5 机器支撑全量：每问题编号在附录，证据路径留痕
  const machineIds = machine.map((r) => r[0]);
  for (const f of issues) if (!machineIds.includes(f.issueId)) add("H5机器支撑", "机器支撑", `缺问题编号 ${f.issueId}（编号/证据全量留痕不得丢）`);
  return { pass: issuesOut.length === 0, issues: issuesOut };
}

export function formatIssueGateIssues(issues) {
  return issues.map((i) => `- [${i.rule}] ${i.where}：${i.detail}`).join("\n");
}