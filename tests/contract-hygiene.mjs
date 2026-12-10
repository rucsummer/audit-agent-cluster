// 契约断言机检：锁"注释里的事实断言"与契约实测的一致性。
// 用法：node tests/contract-hygiene.mjs
// 退出码：0=全部通过；1=有 FAIL。
//
// 背景（本仓实案）：src/agents.mjs 注释曾声明 medium 降档 4 人（verifier/wp-writer、
// qa/report-writer），契约实测 5 人——project-scribe 降档未登记，注释在无人察觉时
// 变成过期名单。AI 把注释当契约读，读到的降档名单是错的。
//
// 治理口径（AGENTS.md：注释里的事实断言必须配机检）：三方必须全等——
//   注释（人读）= DOWNGRADE（本测试机读权威）= agents/*.md 实测（事实）。
//   任一侧变化必须同步其余两侧，漂移即 FAIL。
//
// 两项检查：
//   C1 注释声明 = 机读清单：从 src/agents.mjs 注释行提取降档名单，与 DOWNGRADE 全等。
//   C2 机读清单 = 契约实测：loadAgents() 解析 agents/*.md，实测 medium 集合与 DOWNGRADE 全等。
// 2026-11-21 评审扩三查（治"搬家/改名/装配超声明"三类漂移实案）：
//   C4 路径存在性：agents/*.md + 审计编排-playbook.md 内全部 C:/ 绝对路径必须真实存在
//     （Obsidian 库搬家后契约指旧路径的实案；README 修订记录是历史档案，不在检查面）。
//   C5 派发名在册：src/scripts 的 agent 字面量 + RETRO_AGENT 常量 ⊆ loadAgents() 名册
//     （retrospective-officer 断线实案；selftest 的非法名夹具是故意的，排除）。
//   C6 subagent 文档化：SUBAGENT_AGENTS 三岗契约正文必须提及 subagent（装配超声明实案）。

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgents } from "../src/agents.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

// 现网 medium 降档清单（唯一机读权威；与 src/agents.mjs 注释行、agents/*.md 契约三方同步）。
const DOWNGRADE = new Set([
  "verifier",
  "working-paper-writer",
  "qa-gatekeeper",
  "report-writer",
  "project-scribe",
  "section-writer",
]);

let failures = 0;
const ok = (m) => console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
const bad = (m) => { failures++; console.log(`  \x1b[31mFAIL\x1b[0m ${m}`); };

console.log("\n== contract-hygiene: 契约断言三方一致性 ==\n");

// ---- C1：注释声明 = 机读清单 ----
console.log("[C1] src/agents.mjs 注释降档名单 = DOWNGRADE");
{
  const src = readFileSync(join(REPO, "src", "agents.mjs"), "utf8");
  const line = src.split(/\r?\n/).find((l) => l.includes("medium 降档清单"));
  if (!line) {
    bad(`未找到降档清单注释——agents.mjs 须保留含"medium 降档清单：…"的行内注释（人读侧）`);
  } else {
    const m = line.match(/medium 降档清单[：:]\s*([^\n（(]+)/);
    const declared = m ? m[1].split(/[、,，]/).map((s) => s.trim()).filter(Boolean) : [];
    const declaredSet = new Set(declared);
    const missing = [...DOWNGRADE].filter((n) => !declaredSet.has(n));
    const extra = declared.filter((n) => !DOWNGRADE.has(n));
    if (!missing.length && !extra.length) {
      ok(`注释声明 ${declared.length} 人，与 DOWNGRADE 全等`);
    } else {
      if (missing.length) bad(`注释漏登记：${missing.join("、")}`);
      if (extra.length) bad(`注释多登记：${extra.join("、")}`);
      console.log(`       注释原行：${line.trim()}`);
    }
  }
}

// ---- C2：机读清单 = 契约实测 ----
console.log("\n[C2] loadAgents() 实测 medium 集合 = DOWNGRADE");
{
  const agents = loadAgents();
  const actual = new Set(
    Object.values(agents).filter((a) => a.thinkingLevel === "medium").map((a) => a.name),
  );
  const missing = [...DOWNGRADE].filter((n) => !actual.has(n));
  const extra = [...actual].filter((n) => !DOWNGRADE.has(n));
  if (!missing.length && !extra.length) {
    ok(`实测 medium ${actual.size} 人（${[...actual].sort().join("、")}），与 DOWNGRADE 全等`);
  } else {
    if (missing.length) bad(`清单声明降档但契约实测不是：${missing.join("、")}`);
    if (extra.length) bad(`契约实测降档但清单未登记：${extra.join("、")}`);
  }
}

function paperContractChecks(role) {
  const flow = role.slice(role.indexOf("## flow-v2 S4 成套输入语义"));
  const example = flow.match(/`(\{"wps":.*?\})`/);
  let receipt;
  try { receipt = JSON.parse(example?.[1] ?? "null"); } catch { receipt = null; }
  const humanScope = role.split(/\r?\n/).find((line) => line.startsWith("底稿人读 sheet")) ?? "";
  return [
    [receipt?.done === true && receipt.wps?.length === 1 &&
      /^analysis\/底稿\/底稿_[^/]+\.xlsx$/.test(receipt.wps[0].file), "完成回执只交付独立 Excel 文件"],
    [!/前\s*50\s*行|working_papers\/WP-|ASSEMBLE:/.test(role) &&
      /全部明细行/.test(role) && /原始顺序/.test(role), "全量明细不得截断或重排"],
    [flow.includes("flow2-s4:wp:<programId>:<fp>") &&
      /一次会话可能.*多份/.test(flow) && /每份独立文件/.test(flow), "程序批派发不改变一问题一底稿"],
    [/首屏「测试程序」页/.test(humanScope) && /索引/.test(humanScope) &&
      /来源/.test(humanScope) && /必检/.test(humanScope) &&
      !/合规层\/比对留痕\/索引 sheet 属机读/.test(role), "首屏（测试程序页）、索引及来源表都必检（2026-12-07 冲突裁定口径）"],
    [/共用.*三轮/.test(flow) && /只重写不合格/.test(flow) &&
      /用尽.*待裁/.test(flow), "人读与独立复核共用三轮局部返工预算"],
    [/装配.*重算.*人读.*独立复核/.test(flow) &&
      /openpyxl/.test(flow) && /首屏为「测试程序」页/.test(flow) && /固定页齐备/.test(flow), "成套验收包含真实 Excel 结构（逻辑链固定页）、重算及复核"],
    [role.includes("原始类型、重复行、空值与原始顺序"), "原始明细类型不转写"],
    [flow.includes("结构闸复用 xlsx_workpaper.py"), "结构验收复用共享校验器"],
    [flow.includes("跨重启、换规则与文件改写不清零"), "返工预算不随重启、规则或文件变化清零"],
    [flow.includes("不自动补签、豁免或重开历史裁定"), "不自动批准、豁免或重开历史裁定"],
  ];
}

console.log("\n[C3] working-paper-writer Excel 交付契约");
{
  const role = readFileSync(join(REPO, "agents", "working-paper-writer.md"), "utf8");
  for (const [condition, message] of paperContractChecks(role)) condition ? ok(message) : bad(message);
  const mutations = [
    ["原始类型、重复行、空值与原始顺序", "原始类型统一转文本、重复行、空值与原始顺序", "原始类型被改写"],
    ["结构闸复用 xlsx_workpaper.py", "结构闸另写结构校验", "另起结构校验器"],
    ["跨重启、换规则与文件改写不清零", "跨重启、换规则与文件改写返工预算清零", "返工预算清零"],
    ["不自动补签、豁免或重开历史裁定", "自动补签、自动豁免或重开历史裁定", "自动豁免"],
  ];
  for (const [before, after, name] of mutations) {
    const mutated = role.replace(before, after);
    const caught = mutated !== role && paperContractChecks(mutated).some(([condition]) => !condition);
    caught ? ok(`契约反例可检出：${name}`) : bad(`契约反例漏过：${name}`);
  }
}

// ---- C4：契约/playbook 绝对路径存在性 ----
console.log("\n[C4] 契约与 playbook 内 C:/ 绝对路径必须存在");
{
  const files = [];
  for (const f of readdirSync(join(REPO, "agents"))) {
    if (f.endsWith(".md") && f !== "README.md") files.push(join(REPO, "agents", f));
    else {
      try { if (readdirSync(join(REPO, "agents", f)).includes(`${f}.md`)) files.push(join(REPO, "agents", f, `${f}.md`)); } catch { /* 非目录跳过 */ }
    }
  }
  files.push(join(REPO, "docs", "sop", "审计编排-playbook.md"));
  const missing = [];
  const seen = new Set();
  for (const f of files) {
    for (const m of readFileSync(f, "utf8").matchAll(/C:\/[^\s`）），、；"'<>|—]+/g)) {
      const p = m[0].replace(/[.,。：:)]+$/, "");
      if (seen.has(p)) continue;
      seen.add(p);
      if (!existsSync(p)) missing.push(`${p}（${f.replace(REPO + "\\", "")}）`);
    }
  }
  if (!missing.length) ok(`${seen.size} 个唯一绝对路径全部存在`);
  else for (const m of missing) bad(`路径不存在：${m}`);
}

// ---- C5：派发名 ⊆ 契约名册 ----
console.log("\n[C5] 代码内 agent 派发名与 RETRO_AGENT 必须在册");
{
  const roster = new Set(Object.keys(loadAgents()));
  const NON_DISPATCH_LITERALS = new Set(["unknown"]); // gates.mjs 的解析失败占位字段，不是派发名
  const names = new Set();
  for (const dir of ["src", "scripts"]) {
    for (const f of readdirSync(join(REPO, dir))) {
      if (!f.endsWith(".mjs") || f.includes("selftest")) continue; // selftest 的非法名夹具是故意的
      const t = readFileSync(join(REPO, dir, f), "utf8");
      for (const m of t.matchAll(/agent:\s*"([^"]+)"/g)) names.add(m[1]);
      for (const m of t.matchAll(/dispatch\(\s*run\s*,\s*"([^"]+)"/g)) names.add(m[1]);
    }
  }
  const retro = readFileSync(join(REPO, "src", "flow2-telemetry.mjs"), "utf8").match(/RETRO_AGENT\s*=\s*"([^"]+)"/)?.[1];
  if (retro) names.add(retro);
  const badNames = [...names].filter((n) => !roster.has(n) && !NON_DISPATCH_LITERALS.has(n));
  if (!badNames.length) ok(`${names.size} 个派发名全部在册（含 RETRO_AGENT=${retro}）`);
  else for (const n of badNames) bad(`派发名不在契约名册：${n}`);
}

// ---- C6：SUBAGENT_AGENTS 三岗契约必须文档化 subagent ----
console.log("\n[C6] SUBAGENT_AGENTS 装配岗位契约正文须提及 subagent");
{
  const host = readFileSync(join(REPO, "src", "host.mjs"), "utf8");
  const sub = host.match(/SUBAGENT_AGENTS = new Set\(\[(.*?)\]\)/)?.[1]?.match(/"([^"]+)"/g)?.map((s) => s.slice(1, -1)) ?? [];
  for (const name of sub) {
    const flat = join(REPO, "agents", `${name}.md`);
    const body = readFileSync(existsSync(flat) ? flat : join(REPO, "agents", name, `${name}.md`), "utf8");
    body.includes("subagent") ? ok(`${name} 契约已登记 subagent 能力`) : bad(`${name} 装配了 subagent 但契约正文未提及`);
  }
}

const verdict = failures === 0 ? "\x1b[32m全部通过\x1b[0m" : `\x1b[31m${failures} 项失败\x1b[0m`;
console.log(`\n== 结果：${verdict} ==\n`);
process.exit(failures === 0 ? 0 : 1);
