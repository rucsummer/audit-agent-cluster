// flow2-s3 守护外壳（P0 止血④，2026-10-22 批准）：runner 进程死亡/停线后自动重起同一任务，
// 替代"人工发现 + 手动续跑"（试点项目 P10 runner 死亡后整夜空转 11h46m 的修法）。
// 规矩（用户既定）：熔断就重启同一任务，参数原样透传，不缩排期不缩范围。
// 例外：exit 3 = REJECTED（规格漂移/已执行等须人工查明类）不自动重启——自动重启查不明白原因。
// 落账：<runDir>/s3-supervisor.log（每轮起停一行：时间、轮次、退出码），stdio 直传不接管道（bug清单#10 的教训）。
// 用法：node scripts/flow2-s3-supervised.mjs --project-root <项目根> --run-dir <runDir> [其余参数原样透传]
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_RESTARTS = 5;
const BACKOFF_BASE_MS = 60_000;

const argv = process.argv.slice(2);
const argOf = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const runDir = argOf("run-dir");
if (!runDir) { console.error("[supervisor] 缺 --run-dir"); process.exit(2); }
mkdirSync(runDir, { recursive: true });
const logPath = join(runDir, "s3-supervisor.log");
const log = (line) => {
  const s = `${new Date().toISOString()} ${line}`;
  appendFileSync(logPath, s + "\n", "utf-8");
  console.log(`[supervisor] ${line}`);
};
const script = join(dirname(fileURLToPath(import.meta.url)), "flow2-s3.mjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let attempt = 0;
for (;;) {
  attempt++;
  log(`第 ${attempt} 轮启动：node flow2-s3.mjs ${argv.join(" ")}`);
  const code = await new Promise((res) => {
    const p = spawn(process.execPath, [script, ...argv], { stdio: "inherit" });
    p.on("exit", (c, sig) => res(c ?? (sig ? `signal:${sig}` : 1)));
    p.on("error", (e) => { log(`spawn 失败：${e.message}`); res(1); });
  });
  log(`第 ${attempt} 轮退出：code=${code}`);
  if (code === 0) { log("正常完成，不再重启"); process.exit(0); }
  if (code === 3) { log("REJECTED（须人工查明）——不自动重启"); process.exit(3); }
  if (attempt > MAX_RESTARTS) { log(`已达重启上限 ${MAX_RESTARTS} 次，停守护，须人工介入`); process.exit(2); }
  const wait = BACKOFF_BASE_MS * attempt;
  log(`${Math.round(wait / 1000)}s 后原样重启同一任务`);
  await sleep(wait);
}
