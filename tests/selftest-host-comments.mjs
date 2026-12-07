// 自测：验证 host.mjs 的“注释重构”确实没碰坏代码、模块仍能正常加载运行。
// 用法：node selftest-host-comments.mjs [--against <rev>] [--skip-l2]
//   --against  对照版本，默认 HEAD（指提交前的注释重构用）
//   --skip-l2  本轮确实要改代码时用，只跑 L1 语法与 L3 加载面
// 退出码：0=全部通过（SKIP 不算失败）；1=有 FAIL。
//
// 设计依据：JS 解析器会整段丢弃注释，纯注释改动不可能改变运行语义。
// 因此真正的风险只有三类，本脚本逐一覆盖：
//   L1 语法层  —— 注释写坏（如 /* 未闭合、// 误吞代码）→ node --check 决定性地抓出。
//   L2 等价层  —— 我是否“顺手”改了代码行 → 对照版本与当前各剥注释后逐行比对，相等即证明只动注释。
//   L3 加载层  —— 模块能否真加载（顶层会执行 createReadTool/defineDoc/defineTask）+ 导出面未漂移。

import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// 相对脚本自身位置解析：<repo>/tests/selftest-host-comments.mjs -> <repo>/src/host.mjs
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOST = join(REPO, "src", "host.mjs");

// 参数：--against <rev> 指定对照版本（默认 HEAD）；--skip-l2 用于本轮确实要改代码的场景。
const argv = process.argv.slice(2);
const argOf = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? (argv[i + 1] ?? "") : null; };
const AGAINST = argOf("against") || "HEAD";
const SKIP_L2 = argv.includes("--skip-l2");

let failures = 0;
const ok = (m) => console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
const bad = (m) => { failures++; console.log(`  \x1b[31mFAIL\x1b[0m ${m}`); };
const info = (m) => console.log(`       ${m}`);

// 剥注释：先块注释（跨行、非贪婪），再行注释。
// 前提（本文件成立，已核对）：字符串 / 模板串 / 正则里均不含 "//" 或 "/*" 序列，
// 因此无需字符串上下文即可安全剥离。若将来文件引入含 // 的 URL 字面量，此函数需换成带词法状态的解析。
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}
// 归一化：剥注释 → 去每行首尾空白 → 丢空行，用于代码等价比对。
function codeFingerprint(src) {
  return stripComments(src)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join("\n");
}

console.log(`\n== selftest: ${HOST} ==\n`);

// ---- L1 语法层：node --check ----
console.log("[L1] 语法检查 (node --check)");
try {
  execSync(`node --check ${JSON.stringify(HOST)}`, { stdio: "pipe" });
  ok("host.mjs 语法合法");
} catch (e) {
  bad("host.mjs 语法错误");
  info(String(e.stderr || e.stdout || e.message).slice(0, 800));
}

// ---- L2 等价层：对照版本 vs 当前，剥注释后应逐行相等 ----
// 注意：本检查只在“工作区相对对照版本有改动”时才有意义。若两边已一致（改动已提交），
// 自比自恒真——必须报 SKIP 而不是 PASS，否则这条用例会退化成永远绿的摆设。
console.log(`\n[L2] 代码等价性（对照 ${AGAINST}：只应改动注释，代码行须逐行一致）`);
if (SKIP_L2) {
  info("跳过：--skip-l2（本轮确实要改代码）");
} else {
  let baseSrc = null;
  try {
    baseSrc = execSync(`git -C ${JSON.stringify(REPO)} show ${JSON.stringify(AGAINST)}:src/host.mjs`, {
      encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    info("跳过：非 git 仓库或取不到对照版本（" + String(e.message).split("\n")[0] + "）");
  }
  if (baseSrc !== null) {
    const hasDiff = (() => {
      try {
        execSync(`git -C ${JSON.stringify(REPO)} diff --quiet ${JSON.stringify(AGAINST)} -- src/host.mjs`, { stdio: "pipe" });
        return false;
      } catch { return true; }
    })();
    const before = codeFingerprint(baseSrc);
    const after = codeFingerprint(readFileSync(HOST, "utf8"));
    if (!hasDiff) {
      info(`跳过：工作区与 ${AGAINST} 无差异（改动已提交？自比自恒真）`);
    } else if (before === after) {
      ok("剥注释后代码逐行相等 → 仅注释被改动，代码零改动");
    } else {
      bad("代码指纹发生变化 → 需逐条核对，确认是预期改动（纯注释重构不应走到这里）");
      const b = before.split("\n"), a = after.split("\n");
      const max = Math.max(b.length, a.length);
      let shown = 0;
      for (let i = 0; i < max && shown < 20; i++) {
        if (b[i] !== a[i]) {
          info(`行差异 @${i + 1}:`);
          info(`  ${AGAINST} : ${b[i] ?? "<无>"}`);
          info(`  当前 : ${a[i] ?? "<无>"}`);
          shown++;
        }
      }
    }
  }
}

// ---- L3 加载层：动态 import + 导出面断言 ----
console.log("\n[L3] 模块加载 + 导出面（顶层副作用执行不抛错、导出未漂移）");
try {
  const mod = await import(pathToFileURL(HOST).href);
  const needFns = ["openRun", "dispatch", "fanout", "findAnchor", "armResumeTimeouts", "watchCompactionFailures", "answerText"];
  for (const f of needFns) {
    typeof mod[f] === "function" ? ok(`导出函数 ${f} 存在`) : bad(`导出函数 ${f} 缺失/非函数`);
  }
  // 注释里重点提到、且被自测断言依赖的常量：驱逐窗应为 8h
  mod.DOCUMENT_RETENTION_MS === 28_800_000
    ? ok(`DOCUMENT_RETENTION_MS = 28_800_000 (8h)`)
    : bad(`DOCUMENT_RETENTION_MS 漂移：实际 ${mod.DOCUMENT_RETENTION_MS}`);
  // 内置四件套工具名固定
  const tk = Object.keys(mod.TOOL_OBJECTS ?? {}).sort().join(",");
  tk === "bash,edit,read,write" ? ok(`TOOL_OBJECTS 键集 = bash,edit,read,write`) : bad(`TOOL_OBJECTS 键集漂移：${tk || "<空>"}`);
  // 两个 doc/task 定义对象应存在
  mod.RunLedger ? ok("RunLedger 定义存在") : bad("RunLedger 缺失");
} catch (e) {
  bad("模块加载抛出异常（import 期顶层代码执行失败）");
  info(String(e?.stack || e).slice(0, 1200));
}

console.log(`\n== 结果：${failures === 0 ? "\x1b[32m全部通过\x1b[0m" : `\x1b[31m${failures} 项失败\x1b[0m`} ==\n`);
process.exit(failures === 0 ? 0 : 1);
