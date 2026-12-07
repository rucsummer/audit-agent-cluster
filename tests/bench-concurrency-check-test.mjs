// P0-B：bench-concurrency 参数化＋通用性自检（不跑模型、不建 run、零依赖 duckdb）
// 用法：node tests/bench-concurrency-check-test.mjs
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPT = join(REPO, "scripts", "bench-concurrency.mjs");
let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 400)}` : ""}`); }
};

const r1 = spawnSync(process.execPath, [SCRIPT, "--check"], { encoding: "utf-8" });
ok("--check 通用性自检通过（零硬编码项目路径）", r1.status === 0, (r1.stdout ?? "") + (r1.stderr ?? ""));
const r2 = spawnSync(process.execPath, [SCRIPT], { encoding: "utf-8" });
ok("缺 --root fail-closed（exit 2＋用法提示）", r2.status === 2 && /--root/.test(r2.stderr ?? ""), (r2.stdout ?? "") + (r2.stderr ?? ""));
const r3 = spawnSync(process.execPath, [SCRIPT, "--root", join(REPO, "nonexistent-dir-xyz")], { encoding: "utf-8" });
ok("--root 不存在拒跑（exit 2）", r3.status === 2 && /不存在/.test(r3.stderr ?? ""), (r3.stdout ?? "") + (r3.stderr ?? ""));
const src = readFileSync(SCRIPT, "utf-8").split(/\r?\n/).filter((l) => !l.trimStart().startsWith("//")).join("\n");
ok("代码行零盘符绝对路径（机器可判断言）", !/[A-Za-z]:[\\/]/.test(src));
ok("代码行零旧项目硬编码（p1_pilot/特定 checkout 路径）", !/p1_pilot|audit-agent-cluster[\\/]/.test(src));

console.log(`\nbench-concurrency-check-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);