// 集群并发压测：混合 agent 短 lane 逐档加并发，找稳定拐点
// 指标：批墙钟/单 lane 墙钟、失败数(网关/超时)、宿主内存峰值、WAL 增长、usage(缓存占比)
// 用法：node scripts/bench-concurrency.mjs --root <项目根> [--data <jsonl/csv 数据文件>] [--max 8] [--run <runDir>]
//       node scripts/bench-concurrency.mjs --check   ← 通用性自检（零硬编码项目路径；不跑模型不建 run）
// P0-B 参数化（2026-11-28）：原 ROOT 硬编码指向旧项目——现 --root 必填（相对路径按进程 cwd 绝对化），
// --data 可选（缺省用固定种子合成数据，负载形态不变：bash+python 聚合→write 三行 md→一行回执）。
import { mkdirSync, statSync, readFileSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openRun, dispatch } from "../src/host.mjs";

const argStr = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : d; };
const arg = (k, d) => { const v = argStr(k); return v === undefined ? d : Number(v); };

// ── 通用性自检（机器可判）：剥注释后的代码行不得含绝对盘符路径 / 家目录路径 / 特定项目目录名 ──
if (process.argv.includes("--check")) {
  const src = readFileSync(fileURLToPath(import.meta.url), "utf-8");
  const code = src.split(/\r?\n/).map((l, i) => [i + 1, l]).filter(([, l]) => !l.trimStart().startsWith("//"));
  const pats = [[/[A-Za-z]:[\\/]/, "绝对盘符路径"], [/["'`](\/Users\/|\/home\/)/, "家目录绝对路径"], [/\bp1_[A-Za-z0-9_-]+/, "特定项目目录名"], [/workspace[\\/]/, "硬编码 workspace 路径"]];
  const hits = [];
  for (const [n, l] of code) for (const [re, why] of pats) if (re.test(l)) hits.push(`L${n} ${why}: ${l.trim().slice(0, 120)}`);
  if (hits.length) { console.error("通用性自检失败（硬编码项目路径）：\n" + hits.join("\n")); process.exit(1); }
  console.log("bench-concurrency 通用性自检通过：代码行零硬编码项目路径（--root/--data/--run 全参数化）");
  process.exit(0);
}

const rootArg = argStr("root") ?? argStr("project-root"); // --project-root 别名与 flow2 系脚本口径一致
if (!rootArg) {
  console.error("缺 --root <项目根>（压测负载落该项目 analysis/bench/；agent cwd＝项目根）。示例：node scripts/bench-concurrency.mjs --root <项目根> --max 4\n仅自检不跑模型：--check");
  process.exit(2);
}
const ROOT = resolve(rootArg);
if (!existsSync(ROOT)) { console.error(`--root 不存在：${ROOT}`); process.exit(2); }
const DATA = argStr("data") ? resolve(ROOT, argStr("data")) : null;
if (DATA && !existsSync(DATA)) { console.error(`--data 不存在：${DATA}`); process.exit(2); }
const MAXK = arg("max", 8);
const REPO = dirname(dirname(fileURLToPath(import.meta.url))); // 脚本所在仓库根（run 缺省落点，与启动 cwd 无关）
const RUN = resolve(argStr("run") ?? join(REPO, "runs", "bench-concurrency"));
mkdirSync(join(ROOT, "analysis", "bench"), { recursive: true });

// 混合负载轮换（不含 audit-scientist：它的瓶颈在 Jupyter 内核与内存，单独 bounded；本测的是模型网关/提交线这面公共墙）
const ROTATION = ["business-analyst", "doc-extractor", "contract-analyst", "policy-checker", "qa-gatekeeper", "business-analyst", "doc-extractor", "contract-analyst"];
const DATA_STEP = DATA
  ? `1. bash 用 python 读取 ${DATA} 前 300 行，按月聚合结算金额（pandas）。`
  : `1. bash 用 python/pandas 构造 300 行合成结算记录（random.seed(42)，日期均匀落 2023 年 1–12 月，金额 100–10000），按月聚合金额。`;
const TASK = (i) => `压测 lane ${i}（非审计任务，测集群并发承载，不用读项目档案）。执行：
${DATA_STEP}
2. 把结果写成 analysis/bench/lane-${i}.md：三行（口径/结果表/一句结论）。
3. 回复一行 BENCH-DONE ${i}。不要长篇推理，直接干。`;

const run = await openRun(RUN, { cwd: ROOT });
const memPeak = { v: 0 };
const memTimer = setInterval(() => { const r = process.memoryUsage().rss; if (r > memPeak.v) memPeak.v = r; }, 3000);
const wal = () => { try { return statSync(join(RUN, "session.sqlite-wal")).size; } catch { return 0; } };
const results = [];
let laneSeq = 0;

for (const K of [2, 4, 6, 8].filter((k) => k <= MAXK)) {
  const walBefore = wal();
  const u0 = await run.harness.usage(run.ctx);
  const t0 = Date.now();
  const batch = Array.from({ length: K }, () => ROTATION[laneSeq++ % ROTATION.length]);
  const settled = await Promise.allSettled(batch.map((a, i) =>
    dispatch(run, a, TASK(i), { requestId: `bench:k${K}:lane${i}`, timeoutMs: 900000 })));
  const wall = Date.now() - t0;
  const fails = settled.filter((s) => s.status === "rejected" || s.value.status !== "done")
    .map((s) => (s.status === "rejected" ? String(s.reason).slice(0, 80) : `${s.value.status}:${s.value.reason ?? ""}`));
  const u1 = await run.harness.usage(run.ctx);
  const delta = (m) => Object.values(m).reduce((n, v) => n + (v.totalTokens ?? 0), 0) - Object.values(u0.models ?? {}).reduce((n, v) => n + (v.totalTokens ?? 0), 0);
  const tok = delta(u1.models ?? {});
  const cache = Object.values(u1.models ?? {}).reduce((n, v) => n + (v.cacheRead ?? 0), 0) - Object.values(u0.models ?? {}).reduce((n, v) => n + (v.cacheRead ?? 0), 0);
  results.push({ K, wallSec: +(wall / 1000).toFixed(0), fails, memPeakMB: +(memPeak.v / 1048576).toFixed(0), walGrowKB: +((wal() - walBefore) / 1024).toFixed(0), tokens: tok, cacheRead: cache });
  console.log(`[K=${K}] wall=${(wall / 1000).toFixed(0)}s fails=${fails.length} mem=${(memPeak.v / 1048576).toFixed(0)}MB wal+${((wal() - walBefore) / 1024).toFixed(0)}KB tok=${tok} cache=${cache}`);
  await new Promise((r) => setTimeout(r, 15000)); // 档间冷却，避免上一档余温污染
}
clearInterval(memTimer);
console.log("\n=== 汇总 ===");
console.log(JSON.stringify(results, null, 2));
await run.harness.close(run.ctx);