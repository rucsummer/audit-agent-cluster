// A1/A2 出厂探针（施工单 #13/#14）：装配受理后自动跑 ①hrc 违禁词机扫（全表）②gray_check 灰错探针（scoped 本件）。
// 语义：命中 fail（caller 登记 INVALID 缺陷交返工，质量类不停线）；工具自身故障 fail-open（只告警，由下一道岗兜）——
// 探针是前置过滤，不是替代品。配置：项目根 config/wp-factory.json（可选）。
import { readFileSync, existsSync, rmSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { spawnPyCapture } from "./py-spawn.mjs";
import { TOOLS_DIR } from "./discipline-gates.mjs";

/** 出厂探针：对单件底稿跑 hrc+gray_check，返回缺陷项数组 [{checkId, text}]（空=干净）。 */
export async function defaultPaperProbes(projectRoot, absPaper) {
  const out = [];
  let cfg = {};
  try {
    const cfgPath = join(projectRoot, "config", "wp-factory.json");
    if (existsSync(cfgPath)) cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
  } catch { /* 配置坏了按默认跑，不因配置停线 */ }
  const probes = [
    // A1：官方机扫全表直跑（原受理闸只跑 3 张表，此处扩全簿——sheet 豁免将来由配置进 hrc 白名单）
    { checkId: "INVALID-HRC", script: "human_readable_check.py", args: [absPaper] },
  ];
  for (const probe of probes) {
    try {
      const r = await spawnPyCapture(join(TOOLS_DIR, probe.script), probe.args);
      if (r.code === 0) continue;
      const tail = String(r.out ?? "").trim().split(/\r?\n/).filter(Boolean).slice(-5).join("；") || String(r.err ?? "").trim().slice(-200);
      out.push({ checkId: probe.checkId, text: `${probe.script} 命中（exit ${r.code}）：${tail.slice(0, 300)}` });
    } catch (e) {
      console.warn(`[paper-probes] ${probe.script} 不可用（fail-open 不停线）：${String(e?.message ?? e).slice(0, 140)}`);
    }
  }

  // A2 灰错探针 scoped 本件（2026-11-10 修，p5-t1 移交 #18/#36 实案）：gray_check.py 首位实参按
  // 设计收项目目录（外部工具链仓 audit-agents 只读调用不改它），曾误传单件底稿路径→恒 exit 2，
  // 10 条 INVALID-GRAY 全是用法错误判。且该工具 C 面（单件 xlsx）最高只出 mid、--strict 只对
  // high 生效即 exit 恒 0，退出码表达不了"本件有灰错"——改为解析 --json 清单按 scope 过滤本件，
  // mid 及以上判缺陷；exit 2/非 0 一律视为工具故障 fail-open，不再登记缺陷（与探针总语义一致）。
  const relPaper = relative(projectRoot, absPaper).split(sep).join("/");
  if (/[\[\]*?]/.test(relPaper)) {
    console.warn(`[paper-probes] 底稿名含 glob 元字符，gray 探针跳过（fail-open）：${relPaper.slice(0, 120)}`);
    return out;
  }
  const grayJson = join(tmpdir(), `gray-probe-${randomUUID()}.json`);
  try {
    const r = await spawnPyCapture(join(TOOLS_DIR, "gray_check.py"), [
      projectRoot,
      "--xlsx-glob", relPaper,
      "--md-glob", "__probe_nomatch__/*.md", // B 面是 lane-reports 项目级检查，与单件无关，置不匹配模式排除
      "--json", grayJson, "--no-write",
    ]);
    if (r.code !== 0) {
      console.warn(`[paper-probes] gray_check.py 故障 exit ${r.code}（fail-open 不停线）：${String(r.err ?? r.out ?? "").trim().slice(-200)}`);
    } else if (existsSync(grayJson)) {
      const norm = (s) => String(s ?? "").split(sep).join("/");
      const findings = (JSON.parse(readFileSync(grayJson, "utf-8")).findings ?? [])
        .filter((f) => norm(f.scope) === relPaper || norm(f.where) === relPaper);
      const hits = findings.filter((f) => f.level === "high" || f.level === "mid");
      if (hits.length > 0) {
        const brief = hits.slice(0, 5).map((f) => `${f.rule}:${String(f.msg).slice(0, 60)}`).join("；");
        out.push({ checkId: "INVALID-GRAY", text: `gray_check 本件可疑 ${hits.length} 项（另 low ${findings.length - hits.length} 项只计数）：${brief}`.slice(0, 300) });
      }
    }
  } catch (e) {
    console.warn(`[paper-probes] gray_check.py 不可用（fail-open 不停线）：${String(e?.message ?? e).slice(0, 140)}`);
  } finally {
    try { rmSync(grayJson, { force: true }); } catch { /* 临时件清不掉不影响主线 */ }
  }
  return out;
}
