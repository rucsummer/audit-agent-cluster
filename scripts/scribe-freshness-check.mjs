#!/usr/bin/env node
// scribe 时效巡检（2026-11-08 用户裁定）：把"档案在维护"变成可机检断言。
// 告警项：project_brief 与最新 run 活动脱节超 24h / glossary 或 stakeholders 超 7 天未动 / open_questions 只增不减。
// 用法：node scripts/scribe-freshness-check.mjs --project-root <项目根>  → exit 0 全好 / exit 1 有告警
import { existsSync, statSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const DAY = 24 * 3600 * 1000;

/** 项目最新 run 活动时间：runs/<run>/jobs.jsonl 的最大 mtime。 */
function latestRunActivity(projectRoot) {
  const runsDir = join(projectRoot, "runs");
  if (!existsSync(runsDir)) return null;
  let latest = 0;
  for (const r of readdirSync(runsDir)) {
    const jf = join(runsDir, r, "jobs.jsonl");
    if (existsSync(jf)) latest = Math.max(latest, statSync(jf).mtimeMs);
  }
  return latest || null;
}

/** open_questions.md 闭合标记统计（删除线/闭合日期）。 */
function openQuestionsHealth(projectRoot) {
  const p = join(projectRoot, "project_profile", "open_questions.md");
  if (!existsSync(p)) return { exists: false, open: 0, closed: 0 };
  const text = readFileSync(p, "utf-8");
  const closed = (text.match(/~~|闭合|已关闭|已解决|已定值/g) ?? []).length;
  const open = (text.match(/^-|\n- /g) ?? []).length;
  return { exists: true, open, closed };
}

export function freshnessCheck(projectRoot, { now = Date.now() } = {}) {
  const warnings = [];
  const profDir = join(projectRoot, "project_profile");
  // ① project_brief 脱节
  const brief = join(profDir, "project_brief.md");
  const latestRun = latestRunActivity(projectRoot);
  if (existsSync(brief) && latestRun) {
    const briefMtime = statSync(brief).mtimeMs;
    const gapH = (latestRun - briefMtime) / 3600_000;
    if (latestRun > briefMtime && gapH > 24) warnings.push(`project_brief.md 与最新 run 活动脱节 ${gapH.toFixed(1)}h（>24h）——档案没跟上 run 进展`);
  }
  // ② glossary/stakeholders 超 7 天未动
  for (const f of ["glossary.md", "stakeholders.md"]) {
    const fp = join(profDir, f);
    if (existsSync(fp)) {
      const ageD = (now - statSync(fp).mtimeMs) / DAY;
      if (ageD > 7) warnings.push(`${f} 已 ${ageD.toFixed(1)} 天未动（>7 天）——术语/相关方台账可能停滞`);
    }
  }
  // ③ open_questions 只增不减
  const oq = openQuestionsHealth(projectRoot);
  if (oq.exists && oq.open > 20 && oq.closed === 0) warnings.push(`open_questions.md 只进不出：${o.open} 条开放项、0 处闭合标记——疑"只增不减"`);
  return { ok: warnings.length === 0, warnings };
}

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const projectRoot = arg(process.argv.slice(2), "project-root");
  if (!projectRoot) { console.error("缺 --project-root"); process.exit(2); }
  const r = freshnessCheck(projectRoot);
  if (r.ok) { console.log("scribe 时效巡检：全部正常"); process.exit(0); }
  for (const w of r.warnings) console.error(`[告警] ${w}`);
  process.exit(1);
}
