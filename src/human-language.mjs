// 人读语言净化单源（2026-11-29 人读化批＋底稿黑话扩范围）。
// 权威纪律：docs/sop/交付物写作规范.md §3.1（人机分开）＋《人读件写作规范》；机扫词表对齐 audit-agents/tools/human_readable_check.py（只读对齐，不改该仓）。
// 供 cluster2 侧人读渲染器（问题清单/底稿清洗/资料清单显示层）共用，禁另造旁路。通用词表，零项目词。
// 边界：只做显示层语言净化，不改机读账（issues.json/主清单/frag 片段）语义；编号/路径全量退机读附录。

// 档案黑话／审计禁机器词 → 人话（含用户额外 flagged 的 记载/照录，机扫词表只禁所载/表载，本表更严）。
// 长词在前，避免子串先替换破坏长词。
export const JARGON_SUB = [
  ["零命中", "未查出"],
  ["偏离行", "不符记录"],
  ["勾稽", "核对"],
  ["闭合", "核实完整"],
  ["兜底", "保障"],
  ["留痕", "留存记录"],
  ["矩阵", "对照表"],
  ["命中", "查出"],
  ["字段", "栏目"],
  ["输入", "录入"],
  ["不在卷", "未提供"],
  ["在卷无", "已提供资料中无"],
  ["无卷内", "资料中无"],
  ["卷内", "资料中"],
  ["在卷", "已提供资料中"],
  ["照录", "原文核对"],
  ["所载", "记录"],
  ["表载", "表中记录"],
  ["自载", "记录"],
  ["记载", "记录"],
];

// 英文状态词 → 中文（与 issue_render.py STATUS 映射同精神）。
export const STATUS_SUB = [
  ["awaiting_human", "需人工执行"],
  ["preliminary", "初步成立待定性"],
  ["confirmed", "已确认"],
  ["excluded", "已排除"],
  ["pending", "待核疑点"],
  ["estimate", "推算金额"],
  ["partial", "部分完成"],
  ["completed", "已完成"],
  ["failed", "未完成"],
  ["blocking", "阻断"],
  ["blocker", "阻断项"],
  ["finding", "合理性存疑"],
];

// 在册 agent 岗名 → 中文岗位（与 flow2-s2.mjs#HUMAN_ROLE_NAMES 同文＋常见协作岗）。
export const ROLE_SUB = [
  ["working-paper-writer", "底稿编制岗"],
  ["synthesis-analyst", "跨域合成岗"],
  ["contract-analyst", "合同条款分析岗"],
  ["business-analyst", "业务实质分析岗"],
  ["policy-checker", "制度比对岗"],
  ["doc-extractor", "文档提取岗"],
  ["report-writer", "报告编制岗"],
  ["plan-writer", "方案编制岗"],
  ["project-scribe", "档案登记岗"],
  ["qa-gatekeeper", "质量检查岗"],
  ["audit-scientist", "数据分析岗"],
  ["verifier", "独立复核岗"],
  ["orchestrator", "编排岗"],
  ["scribe", "档案登记岗"],
];

// OOXML/技术黑话 → 人话（通用技术词表，非项目特化；底稿/问题事实里的文件属性术语）。
export const TECH_SUB = [
  ["docProps/core.xml", "文件属性信息"],
  ["cp:lastModifiedBy", "最后保存者"],
  ["dcterms:modified", "最后保存时间"],
  ["dcterms:created", "创建时间"],
  ["dc:creator", "创建者"],
  ["sheetProtection", "工作表保护"],
  ["workbook.xml", "工作簿结构信息"],
  ["definedNames", "定义名称"],
  ["共享字符串", "文本内容"],
  ["media、drawing、comment、vml部件", "嵌入图片、图形、批注等部件"],
  ["包内", "文件内"],
];

const FORMAT_RE = /\.(jsonl?|xlsx|docx|csv|md|png|jpg|jpeg|txt|pdf)\b/gi;
const PATH_SEG_RE = /(analysis|extracted|verification|project_profile|materials|tools|_work|l1_text|l2_struct|渲染取证)\/[^\s；、，。）)】」]*/g;
const ROUTING_RE = /归\s*P\d+|本单元|本核查不|本程序是\s*P\d+/;
const N_ROW_RE = /(?<![第0-9０-９一二两三四五六七八九十百千万零])([0-9０-９]+|[一二两三四五六七八九十百千万零]+)\s*行/g;
const AXIS_RE = /轴(?![线承瓦套])/g;
const N_JIAN_RE = /(第\s*)?([0-9０-９]+|[一二两三四五六七八九十百千万零]+)\s*件/g;
const DH_CODE_RE = /(?<![A-Za-z0-9_])DH-?\d[\w-]*/gi;
const D0_CODE_RE = /\bD-0\d+\b/g;

/** 去掉内部工序路由句（「金额性质与折算重算归 P12/P19，本单元不出具金额」这类集群分工话不进人读件）。 */
export function stripRouting(text) {
  return String(text ?? "")
    .split(/(?<=[。；;])/)
    .filter((s) => !ROUTING_RE.test(s))
    .join("");
}

/** M-xxx 资料编号 → 业务名称（《名称》）；names 为 itemId→业务名映射。范围「M-061 至 M-066」→「相应资料」。 */
export function subMaterialCodes(text, names = new Map()) {
  let s = String(text ?? "");
  s = s.replace(/M-\d+\s*至\s*M-\d+/g, "相应资料");
  s = s.replace(/M-\d+/g, (code) => {
    const name = names.get(code);
    return name ? `《${name}》` : "相应资料";
  });
  return s;
}

/** 超长括号（>15字） flatten 成逗号分句（括号纪律：长补充改正文，不装括号）；嵌套/短括号保留。 */
export function flattenLongBrackets(text) {
  return String(text ?? "").replace(/（([^（）]{16,})）/g, "，$1，");
}

/** ISO 日期时间 → 中文日期（2026-02-01T12:04:21Z → 2026年2月1日）；YYYY-MM → YYYY年M月。 */
export function humanDates(text) {
  let s = String(text ?? "");
  s = s.replace(/(\d{4})-(\d{2})-(\d{2})T[\d:]+Z?/g, (_, y, m, d) => `${y}年${Number(m)}月${Number(d)}日`);
  s = s.replace(/(\d{4})-(\d{2})-(\d{2})/g, (_, y, m, d) => `${y}年${Number(m)}月${Number(d)}日`);
  s = s.replace(/(\d{4})-(\d{2})/g, (_, y, m) => `${y}年${Number(m)}月`);
  return s;
}

/** 综合净化：路由句→技术词→黑话→状态词→岗名→资料编号→格式名/路径→量词→日期→长括号。
 *  opts: {names:Map, routing:boolean, dates:boolean, brackets:boolean}。默认全开。 */
export function sanitizeText(text, opts = {}) {
  const { names = new Map(), routing = true, dates = true, brackets = true } = opts;
  let s = String(text ?? "");
  if (routing) s = stripRouting(s);
  for (const [bad, good] of TECH_SUB) s = s.split(bad).join(good);
  for (const [bad, good] of JARGON_SUB) s = s.split(bad).join(good);
  for (const [bad, good] of STATUS_SUB) s = s.replace(new RegExp(`\\b${bad}\\b`, "gi"), good);
  for (const [bad, good] of ROLE_SUB) s = s.split(bad).join(good);
  s = subMaterialCodes(s, names);
  s = s.replace(PATH_SEG_RE, "工作底稿");
  s = s.replace(FORMAT_RE, "");
  s = s.replace(N_ROW_RE, "$1条");
  s = s.replace(AXIS_RE, "序列");
  s = s.replace(DH_CODE_RE, "相关事项").replace(D0_CODE_RE, "相关事项");
  s = s.replace(N_JIAN_RE, (_, di, n) => `${di ?? ""}${n}份`);
  if (dates) s = humanDates(s);
  if (brackets) s = flattenLongBrackets(s);
  s = s.replace(/，{2,}/g, "，").replace(/，([。、；）])/g, "$1").replace(/([（])，/g, "$1");
  return s.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**  sheet 名人读化：黑话替换＋格式名去除（底稿/清单 sheet 名纯中文人话）。 */
export function sanitizeSheetName(name) {
  let s = String(name ?? "");
  for (const [bad, good] of JARGON_SUB) s = s.split(bad).join(good);
  s = s.replace(FORMAT_RE, "");
  return s.trim();
}
/** 显示层轻净化（资料清单摘要/备注用）：档案黑话＋N行/N件量词＋DH/D-0x 内部案件码，不动路径/状态/日期/编号引用。 */
export function cleanDisplay(text) {
  let s = String(text ?? "");
  for (const [bad, good] of JARGON_SUB) s = s.split(bad).join(good);
  s = s.replace(N_ROW_RE, "$1条").replace(N_JIAN_RE, (_, di, n) => `${di ?? ""}${n}份`).replace(AXIS_RE, "序列");
  s = s.replace(DH_CODE_RE, "相关事项").replace(D0_CODE_RE, "相关事项");
  return s.replace(/，{2,}/g, "，").trim();
}