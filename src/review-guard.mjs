// R2 复核覆盖闸：verifier 回执标"无法复核/未独立复算"等弱凭表述的条目不得静默放行
// （r2 实证：verification/K01.review.md 标"未独立复算/无法复核"后照样通过）。
// "复核→更正入账"闭环：命中即停线，须 D-xx 豁免或补复核。
// 独立成模块（不动共享文件 src/gates.mjs），各 runner 按需接入。
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
// 结尾 JSON 扫描共享件：回执约定 JSON 在结尾、从后往前找，见 trailing-json.mjs
import { trailingJsonObjects } from "./trailing-json.mjs";

// 弱凭/未复算表述（命中即视为覆盖缺口；"待核.*放行"防"待核但放行"式表述漏网）
const GAP_PAT = /无法复核|未独立复算|无法验证|待核.*放行|未复算/;

// 弱凭表述命中即视为覆盖缺口，但两类不计 gap（其余命中仍走"命中即停线"，须 D-xx 豁免或补复核）：
// ① 零计数统计行（"| 无法复核 | 0 |"）——首轮实报 43 处误报中 38 处属此类；
// ② 客观能力边界（用户规矩：资料不足/需访谈/能力限制/OCR 数据质量/跨程序产物等客观局限，
//   非报告瞎写、非数字错）——豁免，对应"复核→更正入账"闭环里 OUT_OF_SCOPE/CAPABILITY 类，留 D-xx 兜底反例。
const SCOPE_PAT = /资料不足|数据源.*缺|源缺失|无原文|项目数据源不含|OCR|提取质量|受限于.*提取|能力限制|CAPABILITY|生产者产物|外部知识库|OUT_OF_SCOPE|需读.*独立验证|需访谈|需.*跨程序|obligation\.jsonl|义务条数|身份证号.*校验|历史业绩表|历史表.*贡献|投标历史表|注入素材.*外部/;

let _lastScopeExempted = [];
export function lastScopeExempted() { return _lastScopeExempted; }

// 扫描 <项目>/verification/*.review.md，返回违规条目列表 [{file, line, text}]；无违规返回 null。
// 豁免判定口径：行内含性质词 → 豁免；统计行 + 同文件有性质原因行 → 豁免；其余（无性质词非统计行）→ 仍 gap。
// （两类豁免的依据见上方 GAP_PAT/SCOPE_PAT 注释：零计数统计行误报实案 + 用户规矩性质豁免。）
export function assertVerifierCoverage(dir) {
  _lastScopeExempted = [];
  if (!existsSync(dir)) return null;
  const gaps = [];
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".review.md")).sort()) {
    const lines = readFileSync(join(dir, f), "utf-8").split(/\r?\n/);
    const hits = [];
    let fileScopeHit = false;
    lines.forEach((l, i) => {
      if (!GAP_PAT.test(l)) return;
      if (/\|\s*0\s*\|/.test(l)) return; // 零计数统计行豁免
      const scopeHit = SCOPE_PAT.test(l);
      if (scopeHit) fileScopeHit = true;
      const isStat = /\|\s*无法复核\s*\|/.test(l); // 表格式统计行，原因在别处
      hits.push({ line: i + 1, text: l.trim().slice(0, 120), scopeHit, isStat });
    });
    for (const h of hits) {
      if (h.scopeHit || (h.isStat && fileScopeHit)) {
        _lastScopeExempted.push({ file: f, line: h.line, text: h.text });
      } else {
        gaps.push({ file: f, line: h.line, text: h.text });
      }
    }
  }
  return gaps.length ? gaps : null;
}

// 违规列表 → 停线提示文案（各 runner 共用，保持口径一致）
export function coverageBlockMessage(gaps) {
  const head = `复核覆盖不足：verification 回执 ${gaps.length} 处标"无法复核/未独立复算/无法验证/未复算"，不得放行——须 D-xx 豁免或补复核（CORR 更正闭环口径）：`;
  return `${head}\n${gaps.slice(0, 10).map((g) => `  - ${g.file}:${g.line} ${g.text}`).join("\n")}${gaps.length > 10 ? `\n  …（共 ${gaps.length} 处）` : ""}`;
}

// ── 铁律三：覆盖完备性机检（"诚实失败"升级为"机制设防"）
// 回执约定（三 runner 的 verifier/qa prompt 已同步）：回执结尾一行 JSON 必含
//   "checked":  [<已核对象名>...]、"unchecked": [<未核对象名>...]——只写对象名，与派发清单逐字一致。
// 机检：全部回执的 checked∪unchecked == 对象全集（host 侧 glob 生成）。漏列/多列/格式坏 = FAIL（fail-closed）。

// 从单份回执文本解析 checked/unchecked；找不到含这两个键的可解析 JSON → null；字段类型不对 → {bad:true}。
// 扫描核走 trailing-json.mjs 共享件，此处只留 checked/unchecked 键要求与数组校验。
function parseReceiptObjects(text) {
  for (const j of trailingJsonObjects(text)) {
    if ("checked" in j || "unchecked" in j) {
      if (!Array.isArray(j.checked) || !Array.isArray(j.unchecked)) return { bad: true };
      return { checked: j.checked.map(String), unchecked: j.unchecked.map(String) };
    }
  }
  return null;
}

// H2（评审）：回执 schema 前置闸——verifier/qa 每组回执文本必须含可解析的结尾 JSON 且
// checked/unchecked 为数组（LLM 服从性前置为签发闸；dh4-r1 实案：verifier 写 deliverable 字段
// 缺 checked/unchecked → 覆盖机检 badFormat 误停线，根因拖到事后日志才发现）。
// receiptTexts: 回执文本数组（每组一条）。返回违规组索引数组（空数组 = 全合规）。
export function assertReceiptSchema(receiptTexts) {
  const texts = Array.isArray(receiptTexts) ? receiptTexts : [receiptTexts];
  const bad = [];
  texts.forEach((t, i) => {
    const p = parseReceiptObjects(t);
    if (!p || p.bad) bad.push(i + 1); // 组号从 1 起（与派发日志一致）
  });
  return bad;
}

// receiptText: 单份回执文本或文本数组（多组复核/多轮回执并集）。覆盖完备返回 null，否则返回缺口对象。
// 对象名比较按"去扩展名"口径——qa 回执写 "B01"、host glob 给 "B01.md" 曾全量误报（2026-10-12 实案）。
export function assertCoverage(receiptText, objectList, opts = {}) {
  const norm = (x) => String(x).trim().replace(/\.[a-z0-9]+$/i, "");
  const base = (x) => norm(x).split("/").pop();
  // opts.extraTexts = 回落回执源（如 qa/s8-exit.check.md）：实案 dh4-r1l 中 qa 把结尾回执 JSON 只写进
  // 检查表文件、答复正文里没有，机检只读 answerText 即判 badFormat + 全量漏列而误停线。
  // 回落不放宽口径：正文与文件任一含可解析回执即可，两处都没有仍 fail-closed。
  const texts = [...(Array.isArray(receiptText) ? receiptText : [receiptText]), ...(opts.extraTexts ?? [])];
  const universe = objectList.map(norm);
  const universeSet = new Set(universe);
  const baseCount = new Map(); // basename → 全集内出现次数；仅唯一时才允许裸名匹配，防同名歧义误放行
  for (const u of universe) baseCount.set(base(u), (baseCount.get(base(u)) ?? 0) + 1);
  const checked = new Set(), unchecked = new Set();
  let badFormat = false, parsedAny = false;
  for (const t of texts) {
    const p = parseReceiptObjects(t);
    if (!p) continue; // 该文本没有回执 JSON（可能只是答复正文）——不单独判坏格式
    if (p.bad) { badFormat = true; continue; }
    parsedAny = true;
    p.checked.forEach((x) => checked.add(norm(x)));
    p.unchecked.forEach((x) => unchecked.add(norm(x)));
  }
  if (!parsedAny) badFormat = true; // 所有来源都拿不到可解析回执 → fail-closed（加了回落源也不放宽）
  const union = new Set([...checked, ...unchecked]);
  const covers = (u) => union.has(u) || (baseCount.get(base(u)) === 1 && union.has(base(u))); // 全路径 或 唯一裸名
  const missing = universe.filter((u) => !covers(u)); // 漏列 = 没人核也没人登记未核（仍 fail-closed，真缺口照拦）
  const extra = [...union].filter((x) => !universeSet.has(x) && baseCount.get(x) !== 1); // 多列 = 口径漂移/把检查项当对象名
  // extra（多列）只告警不 fail——多列不可能掩盖漏列（missing 才是真缺口）；实案里 qa 把「内控初判带级(不适用)」
  // 等检查项写进 unchecked 曾触发误停线。告警经 opts.onWarn 回传调用方写 STATUS 留痕，不静默。
  if (badFormat || missing.length) return { badFormat, missing, extra, total: universeSet.size };
  if (extra.length && typeof opts.onWarn === "function") opts.onWarn(extra);
  return null;
}

// 覆盖缺口 → 停线提示文案（各 runner 共用）
export function coverageFailMessage(r) {
  const parts = [`覆盖完备性 FAIL（出口链派单铁律三）：已核∪未核 ≠ 对象全集（全集 ${r.total} 件，host 侧 glob 口径）`];
  if (r.badFormat) parts.push("  - 回执缺可解析结尾 JSON（含 checked/unchecked 数组）——fail-closed 视为覆盖缺口");
  if (r.missing.length) parts.push(`  - 漏列 ${r.missing.length} 件：${r.missing.slice(0, 10).join("、")}${r.missing.length > 10 ? " …" : ""}`);
  if (r.extra.length) parts.push(`  - 多列 ${r.extra.length} 件：${r.extra.slice(0, 10).join("、")}${r.extra.length > 10 ? " …" : ""}`);
  parts.push("处置：补复核/补查后重跑（同命令幂等续跑）；豁免须 D-xx 裁决。");
  return parts.join("\n");
}
