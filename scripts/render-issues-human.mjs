// 问题清单人读渲染器（2026-11-29 人读化批，cluster2 侧；audit-agents issue_render 共享仓只读不改）。
// 唯一通道：问题片段（issues/frag-*.json）＋ programs.json ＋ 主清单.json ＋ 底稿问题建议 → 人读 问题清单.xlsx。
// 三 sheet：读我导读（首表，机扫受检）／问题清单（纯中文八列，标题点明本质）／机器支撑（编号/原始证据路径指纹，机扫豁免区）。
// 投影/闸规则单源 src/issues-human-view.mjs；语言净化单源 src/human-language.mjs；写出器单源 src/xlsx-min.mjs。
// 机读闸（回读逐格）＋人读出口闸（fail-closed）：不过闸销毁 tmp 不出厂。
// 用法：node scripts/render-issues-human.mjs --project-root <项目根> [--out <xlsx路径>] [--frag-dir issues]
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { tablesToXlsx, dumpXlsx, assertGridMatch } from "../src/xlsx-min.mjs";
import {
  ISSUE_HEADERS, MACHINE_HEADERS, SHEET_GUIDE, SHEET_MAIN, SHEET_MACHINE,
  projectIssues, issuesHumanGate, formatIssueGateIssues, ISSUE_GATE_CODE,
} from "../src/issues-human-view.mjs";

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const issueSeq = (id) => { const m = /(\d+)/.exec(String(id)); return m ? Number(m[1]) : 9999; };

/** 资料编号→业务名（去路径/扩展名/括号补充），供 M-xxx 净化替换。 */
export function materialNames(projectRoot) {
  const names = new Map();
  const p = join(projectRoot, "资料清单", "主清单.json");
  if (!existsSync(p)) return names;
  const reg = JSON.parse(readFileSync(p, "utf-8"));
  for (const it of reg.items ?? []) {
    let name = String(it.name ?? "").split(/[\\/]/).pop().replace(/\.[A-Za-z0-9]+$/, "");
    name = name.replace(/（[^）]*）/g, "").replace(/\([^)]*\)/g, "").trim();
    if (it.itemId && name) names.set(it.itemId, name);
  }
  return names;
}

/** 底稿「问题建议」页的「建议方向」行 → 管理建议素材（真实底稿数据，不编造）。 */
async function wpSuggestionOf(projectRoot, issueId) {
  const dir = join(projectRoot, "analysis", "底稿");
  if (!existsSync(dir)) return "";
  const file = readdirSync(dir).find((f) => f.startsWith(`底稿_${issueId}_`) && f.endsWith(".xlsx"));
  if (!file) return "";
  try {
    const { sheets } = await dumpXlsx(join(dir, file));
    const ws = sheets["问题建议"];
    if (!ws) return "";
    const row = ws.find((r) => String(r[0] ?? "").trim() === "建议方向");
    return row ? String(row[1] ?? "") : "";
  } catch { return ""; }
}

export async function renderIssuesHuman(projectRoot, opts = {}) {
  const fragDir = join(projectRoot, opts.fragDir ?? "issues");
  const out = opts.out ?? join(projectRoot, "deliverables", "问题清单.xlsx");
  if (!existsSync(fragDir)) throw Object.assign(new Error(`问题片段目录缺失：${fragDir}`), { code: ISSUE_GATE_CODE });
  const fragFiles = readdirSync(fragDir).filter((f) => /^frag-.*\.json$/.test(f));
  const issues = fragFiles.map((f) => JSON.parse(readFileSync(join(fragDir, f), "utf-8")))
    .sort((a, b) => issueSeq(a.issueId) - issueSeq(b.issueId));
  if (!issues.length) throw Object.assign(new Error(`无问题片段（${fragDir}）——不以空清单出厂`), { code: ISSUE_GATE_CODE });
  const progRaw = JSON.parse(readFileSync(join(projectRoot, "deliverables", "programs.json"), "utf-8"));
  const progs = progRaw.programs ?? progRaw;
  const progById = new Map(progs.map((p) => [p.id, p]));
  const names = materialNames(projectRoot);
  const wpSug = new Map();
  for (const f of issues) wpSug.set(f.issueId, await wpSuggestionOf(projectRoot, f.issueId));
  const ctxOf = (f) => ({ program: progById.get(f.programId), names, wpSuggestion: wpSug.get(f.issueId) ?? "" });
  const { mainRows, machineRows, guide } = projectIssues(issues, ctxOf);
  const tables = [
    { name: SHEET_GUIDE, headers: ["问题清单（人读版）"], rows: guide.slice(1).map((l) => [l]) },
    { name: SHEET_MAIN, headers: ISSUE_HEADERS, rows: mainRows },
    { name: SHEET_MACHINE, headers: MACHINE_HEADERS, rows: machineRows },
  ];
  const tmp = out.replace(/\.xlsx$/, ".tmp.xlsx");
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(tmp, tablesToXlsx(tables));
  try {
    const { sheets } = await dumpXlsx(tmp);
    const errs = assertGridMatch(tables, sheets);
    if (errs.length) throw new Error(`问题清单.xlsx 机读闸 FAIL：${errs.join("；")}`);
    const gate = issuesHumanGate({ issues, mainGrid: sheets[SHEET_MAIN], machineGrid: sheets[SHEET_MACHINE] });
    if (!gate.pass) {
      throw Object.assign(
        new Error(`问题清单.xlsx 人读出口闸 FAIL（fail-closed，不合格件不出厂）：\n${formatIssueGateIssues(gate.issues)}`),
        { code: ISSUE_GATE_CODE, issues: gate.issues },
      );
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  renameSync(tmp, out);
  return { ok: true, path: out, count: issues.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const projectRoot = arg(process.argv.slice(2), "project-root");
  if (!projectRoot) { console.error("[render-issues-human] 停线：缺 --project-root"); process.exit(2); }
  renderIssuesHuman(projectRoot, { out: arg(process.argv.slice(2), "out"), fragDir: arg(process.argv.slice(2), "frag-dir") })
    .then((r) => console.log(JSON.stringify(r)))
    .catch((e) => { console.error(`[render-issues-human] ${e.message}`); process.exit(1); });
}