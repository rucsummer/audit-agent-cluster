// host.mjs 标准冒烟检查：语法合法、模块可加载、核心导出面未漂移。
// 行为回归由 host-deadline-test.mjs 等真实 Harness/SQLite 套件承担；
// 不把一次性的“相对 HEAD 只能改注释”核对永久放进标准测试。
import { execSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOST = join(REPO, "src", "host.mjs");

let failures = 0;
const ok = (m) => console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
const bad = (m) => { failures++; console.log(`  \x1b[31mFAIL\x1b[0m ${m}`); };
const info = (m) => console.log(`       ${m}`);

console.log(`\n== selftest: ${HOST} ==\n`);

console.log("[L1] 语法检查 (node --check)");
try {
  execSync(`node --check ${JSON.stringify(HOST)}`, { stdio: "pipe" });
  ok("host.mjs 语法合法");
} catch (e) {
  bad("host.mjs 语法错误");
  info(String(e.stderr || e.stdout || e.message).slice(0, 800));
}

console.log("\n[L2] 模块加载 + 导出面（顶层副作用执行不抛错、导出未漂移）");
try {
  const mod = await import(pathToFileURL(HOST).href);
  const needFns = ["openRun", "dispatch", "fanout", "findAnchor", "armResumeTimeouts", "watchCompactionFailures", "answerText"];
  for (const f of needFns) {
    typeof mod[f] === "function" ? ok(`导出函数 ${f} 存在`) : bad(`导出函数 ${f} 缺失/非函数`);
  }
  mod.DOCUMENT_RETENTION_MS === 28_800_000
    ? ok(`DOCUMENT_RETENTION_MS = 28_800_000 (8h)`)
    : bad(`DOCUMENT_RETENTION_MS 漂移：实际 ${mod.DOCUMENT_RETENTION_MS}`);
  const tk = Object.keys(mod.TOOL_OBJECTS ?? {}).sort().join(",");
  tk === "bash,edit,read,write" ? ok(`TOOL_OBJECTS 键集 = bash,edit,read,write`) : bad(`TOOL_OBJECTS 键集漂移：${tk || "<空>"}`);
  mod.RunLedger ? ok("RunLedger 定义存在") : bad("RunLedger 缺失");
} catch (e) {
  bad("模块加载抛出异常（import 期顶层代码执行失败）");
  info(String(e?.stack || e).slice(0, 1200));
}

console.log(`\n== 结果：${failures === 0 ? "\x1b[32m全部通过\x1b[0m" : `\x1b[31m${failures} 项失败\x1b[0m`} ==\n`);
process.exit(failures === 0 ? 0 : 1);
