// lossless brief 装配（P1-c，2026-11-29）：runner 侧 context assembly——写手派单的唯一装配口。
//
// 病根（stage4_rerun_writer_forensics.json 实证）：并行写手 63 次 bash 不是研究探索，是"搞清自己的活儿"
// （读闸源码反推判据/读规则 yaml/读 SOP/摸环境）＝派单没给全。外部定论（research_派单给全_外部方案.md）：
// "the brief is all the worker knows"——orchestrator 探索到的东西，brief 不说 worker 就不知道。
// 修法＝无损交接（lossless handoff）：冷写手只凭 brief 能做出与发送者相同的决策，第一动作无歧义。
//
// 通用性纪律（用户硬约束）：本模块零项目词/零硬编码章节名/零审计类型特化——
// 字段 schema 项目无关；具体内容（哪条规则/哪个闸/哪些证据）由调用方从 gate 模块数据/项目配置/运行账加载。
// 规则 inline 机制：输入文本引用的规则编号 ∩ 规则层册内编号集（loadRuleIds 权威）→ 提取 yaml 全文块。
// 换项目＝换规则册内容，装配机制不变（schema 驱动，ACOP/opencode 9 段规格先例）。
//
// 判据单源纪律：闸判据行必须从 gate 模块常量派生（benchmark-gate UNIT_GATE_CRITERIA /
// completion-contract COMPLETION_CRITERIA_LINES / runner 闭合闸旁 criteria 行），本模块只渲染不定义判据。
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { loadRuleIds, RULE_ID_RE } from "./rule-ids.mjs"; // 编号集单源（_schema.md 版式约定，lint 守版式）

// ── brief 字段 schema（项目无关；必含节缺任一＝派单没给全，fail-closed 拒发）──
// rules 允许空数组（渲染显式零命中声明——"无附加规则"本身是决策完备的信息，不是沉默）；
// 其余必含节须非空（字符串 trim 非空 / 数组至少一条非空）。
const REQUIRED_TEXT = ["objective", "inputs", "gateCriteria", "ownedPaths", "outputSpec", "acceptance", "stop"];
export const BRIEF_SECTION_KEYS = ["objective", "facts", "inputs", "rules", "gateCriteria", "ownedPaths", "outputSpec", "acceptance", "stop"];

const nonEmpty = (v) => Array.isArray(v)
  ? v.some((x) => String(x ?? "").trim())
  : !!String(v ?? "").trim();

/** 无损自检（机器可判）：返回缺项清单（空＝合格）。rules 须是数组（空数组合法→零命中声明）。 */
export function briefMisses(brief) {
  const misses = [];
  for (const k of REQUIRED_TEXT) if (!nonEmpty(brief?.[k])) misses.push(k);
  if (!Array.isArray(brief?.rules)) misses.push("rules（须数组：适用规则行或空数组＝显式零命中）");
  return misses;
}

export const RULES_ZERO_HIT_LINE = "规则层扫描零命中：本任务输入未引用任何规则层册内编号，无附加规则约束（基准纪律见「闸判据」节）。";

const asLines = (v) => (Array.isArray(v) ? v : [v]).map((x) => String(x ?? "")).filter((x) => x.trim());

/** 装配 lossless brief：缺必含节即抛（code=GATE）——派单没给全＝写手被迫探索，拒发。 */
export function assembleWriterBrief(brief) {
  const misses = briefMisses(brief);
  if (misses.length) {
    throw Object.assign(new Error(`lossless brief 装配 FAIL：缺必含节 ${misses.join("、")}——派单没给全＝写手被迫探索，拒发`), { code: "GATE" });
  }
  const sec = (title, body) => `## ${title}\n${asLines(body).join("\n")}`;
  return [
    `# 任务派单（lossless brief：本单即全部上下文，第一动作＝按「输出格式与写入方式」直接产出）`,
    sec("一、任务目标", brief.objective),
    ...(nonEmpty(brief.facts) ? [sec("二、项目事实", brief.facts)] : []),
    sec("三、输入切片（本任务全部输入）", brief.inputs),
    sec("四、适用规则（全文 inline）", brief.rules.length ? brief.rules : [RULES_ZERO_HIT_LINE]),
    sec("五、闸判据（机器验收标准，作为数据给出——无需读任何源码）", brief.gateCriteria),
    sec("六、产物落点（只许写这些路径）", brief.ownedPaths),
    sec("七、输出格式与写入方式", brief.outputSpec),
    sec("八、验收与回执协议", brief.acceptance),
    sec("九、停止与受阻指令", brief.stop),
  ].join("\n\n");
}

/** 停止与受阻指令（通用模板，调用方传工具面描述）：第一动作无歧义＋受阻不探索。 */
export function stopLines(toolFace, { canRead = false } = {}) {
  return [
    canRead
      ? `工具面：${toolFace}。只读明确列出的本次附表原料和自身部件，无 bash/检索工具。`
      : `工具面：${toolFace}。没有 read/bash/检索工具——不要尝试读文件、跑命令、探索环境；本 brief 没给的就是本任务不需要的。`,
    canRead
      ? "第一动作＝查原料目录并按需读取，按「输出格式与写入方式」完成本部件。"
      : `第一动作＝按「输出格式与写入方式」直接产出内容并写入「产物落点」。不读 SOP/playbook/闸源码/规则文件/旧项目参照——所需规则与判据已全文在本 brief。`,
    `brief 缺关键输入、指令自相矛盾、落点不可写、工具连续报错：不猜测、不绕路——contact_supervisor 移交（写明缺什么/卡在哪），回执 done:false 写明受阻原因。诚实受阻好过假装完成。`,
  ];
}

// ── 规则 inline（零依赖行扫描，rule-ids.mjs 先例；版式由 规则层/_schema.md 约定、册内 lint 守）──

/** 输入文本里引用到的规则编号（∩ 规则层册内编号集——册外编号如方法号不属规则层，不收）。 */
export function referencedRuleIds(texts, rulesDir) {
  const known = loadRuleIds(rulesDir);
  const hit = new Set();
  for (const t of texts ?? []) {
    for (const m of String(t ?? "").matchAll(/[A-Za-z]{1,4}-[A-Za-z0-9-]+/g)) {
      if (RULE_ID_RE.test(m[0]) && known.has(m[0])) hit.add(m[0]);
    }
  }
  return [...hit].sort();
}

/** 从规则册 yaml 提取一条规则的全文块：自「- 编号: <id>」行起，到下一条「- 编号:」或缩进 ≤ 条目缩进的非空行止。 */
export function extractRuleBlock(yamlText, id) {
  const lines = String(yamlText ?? "").split(/\r?\n/);
  const head = new RegExp(`^\\s*-\\s*编号:\\s*${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`);
  const i = lines.findIndex((l) => head.test(l));
  if (i < 0) return null;
  const indent = lines[i].match(/^\s*/)[0].length;
  let j = i + 1;
  for (; j < lines.length; j++) {
    const l = lines[j];
    if (/^\s*-\s*编号:/.test(l)) break;
    if (l.trim() && l.match(/^\s*/)[0].length <= indent) break;
  }
  return lines.slice(i, j).join("\n").trimEnd();
}

/** 适用规则 inline：输入文本引用的册内编号 → yaml 全文块进 brief（写手无需另读规则文件）。
 *  rulesDir 缺失/零命中 → 空 lines（装配器渲染显式零命中声明）。机制通用：换项目换规则册，代码不变。 */
export function inlineRulesFor({ rulesDir, texts = [], extraIds = [] }) {
  const ids = [...new Set([...referencedRuleIds(texts, rulesDir), ...extraIds.filter((id) => loadRuleIds(rulesDir).has(id))])].sort();
  const blocks = [];
  if (ids.length && existsSync(rulesDir)) {
    for (const f of readdirSync(rulesDir).filter((x) => x.endsWith(".yaml")).sort()) {
      const text = readFileSync(join(rulesDir, f), "utf-8");
      for (const id of ids) {
        const block = extractRuleBlock(text, id);
        if (block) blocks.push({ id, file: f, text: block });
      }
    }
  }
  const lines = blocks.length
    ? [`适用规则 ${blocks.length} 条（取自项目规则层，全文如下——按此执行，无需另读规则文件）：`,
       ...blocks.flatMap((b) => [`### ${b.id}（规则册 ${b.file}）`, "```yaml", b.text, "```"])]
    : [];
  return { ids: blocks.map((b) => b.id), lines };
}
// ── 折算分母事实提取（P1-c lossless 闭合：write-only 写手无回查能力，brief 须给全合同分母事实）──
// 通用机制（零项目词/非硬编码值）：从权威源（extracted 合同/招标解析文本）按折算分母句式提取约定值＋条款原文＋出处；
// 换项目换源（任何含「整月费用标准/N」「每天费用标准=…/N」「每月N天」句式的合同文本都提取）。检索不到→如实记资料缺口，不硬造。
import { CONVERSION_RE } from "./benchmark-gate.mjs";

const DENOM_PATTERNS = [
  /整月费用标准\s*[\/÷]\s*(\d+(?:\.\d+)?)/g,
  /(?:每天费用标准|日费用标准|每天费用)\s*[＝=]\s*[^。\n；]{0,40}?[\/÷]\s*(\d+(?:\.\d+)?)/g,
  /(?:每月|月按|按月)\s*(?:按\s*)?(\d+(?:\.\d+)?)\s*天/g,
];
const denomCache = new Map();

/** 从项目 extracted 解析文本提取折算分母事实 [{value, quote, source}]（按 projectRoot 缓存；静态 corpus）。 */
export function extractDenominatorFacts(projectRoot) {
  if (denomCache.has(projectRoot)) return denomCache.get(projectRoot);
  const facts = [];
  const seen = new Set();
  const walk = (dir) => {
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.(md|txt)$/i.test(e.name)) continue;
      let txt;
      try { txt = readFileSync(p, "utf-8"); } catch { continue; }
      if (txt.length > 2_000_000) continue;
      for (const re of DENOM_PATTERNS) {
        for (const m of txt.matchAll(re)) {
          const value = m[1];
          const winStart = Math.max(0, m.index - 80);
          const winEnd = Math.min(txt.length, m.index + m[0].length + 80);
          const win = txt.slice(winStart, winEnd).replace(/<[^>]+>/g, "");
          const clauses = win.split(/[。；;]/);
          const needle = m[0].replace(/<[^>]+>/g, "");
          const rel = clauses.find((c) => c.includes(needle)) ?? win;
          const quote = rel.trim().slice(0, 160);
          const source = p.replace(/\\/g, "/").split("/extracted/")[1] ?? p;
          const key = `${value}|${source}`;
          if (seen.has(key)) continue;
          seen.add(key);
          facts.push({ value, quote, source });
        }
      }
    }
  };
  walk(join(projectRoot, "extracted"));
  facts.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  denomCache.set(projectRoot, facts);
  return facts;
}

/** 折算类判定（CONVERSION_RE 单源）：程序骨架/证据切片命中折算语汇即折算类。 */
export const isConversionText = (...texts) => CONVERSION_RE.test(texts.map((t) => String(t ?? "")).join(" "));

/** 折算分母事实 brief 行：有事实→权威源摘录（值＋条款原文＋出处）；无→显式资料缺口（insufficient，不硬造）。 */
export function denominatorFactLines(facts) {
  if (!facts.length) {
    return ["折算分母事实：权威源（extracted 合同/招标解析文本）未检索到约定折算分母——资料缺口（insufficient）：折算类单元不得以台账自载天数出数，须写明缺哪件约定文件、向谁索取。"];
  }
  return [
    "折算分母事实（权威源摘录——折算类单元据此取分母，按规则层优先级；条款原文＋出处如下，写进单元时引条款号＋原文）：",
    ...facts.map((f) => `- 分母 ${f.value} 天｜源 ${f.source}｜原文「${f.quote}」`),
  ];
}
/** 无损自检·折算类断言：折算类程序的 brief 必含「折算分母事实」节（事实或显式资料缺口），否则＝brief 没给全。 */
export function briefConversionMisses(briefText, hasConversion) {
  if (hasConversion && !String(briefText ?? "").includes("折算分母事实")) {
    return ["折算类程序 brief 缺「折算分母事实」节（合同分母事实或显式资料缺口）——write-only 写手无回查能力，缺此即没给全"];
  }
  return [];
}
