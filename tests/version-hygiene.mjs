// 版本卫生机检（发布版本单一权威的守门人）。
// 用法：node tests/version-hygiene.mjs
// 退出码：0=全部通过；1=有 FAIL。
//
// 背景（本仓实案）：同一个发布版本曾在 5 处各写各的——mcp-client 握手报 0.8.12、
// run-all 日志报 0.8.16、close-s4/guard/run-pilot 各留旧值；发版时没人记得全部同步，
// 于是"当前版本"在运行时输出里长期失真。AI 写码尤其容易顺手复制一个写死的版本号。
//
// 治理口径：package.json.version 是唯一权威（与 git tag 同源），运行时经 src/version.mjs 派生；
// VERSION 文件只是人读镜像 + agents/plan-writer.md 定位仓库根的哨兵。
//
// 三项检查：
//   V1 双声明一致：VERSION 文件与 package.json.version 相同（防两处声明各自漂移）。
//   V2 无运行时副本：src/ 与 scripts/ 的非注释代码不得出现发布版本字面量——
//      注释里的历史版本（引入坐标 + 原因，等价 @since）是合规的，剥注释后不算命中。
//   V3 派生正确：src/version.mjs 导出的 VERSION 等于 package.json.version 且为合法 semver。
//
// 明确豁免（各有独立约束，不是发布版本）：defineDoc/defineTask 的 schema 版本、
// MCP PROTOCOL_VERSION（外部规范）、materialsVersion（内容 sha 链）。
// 依赖版本从 package.json 动态读取后自动豁免，不靠手写白名单。

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_DIRS = ["src", "scripts"];
const SKIP_FILE = /-selftest\.mjs$/; // 自测脚本允许构造版本字面量做断言
// 前后不得紧邻数字、点号或 §：避免把 192.168.1.1 切出 192.168.1、把 §4.1.5 当版本号。
const SEMVER = /(?<![\d.§])\d+\.\d+\.\d+(?![\d.])/g;

let failures = 0;
const ok = (m) => console.log(`  \x1b[32mPASS\x1b[0m ${m}`);
const bad = (m) => { failures++; console.log(`  \x1b[31mFAIL\x1b[0m ${m}`); };
const info = (m) => console.log(`       ${m}`);

const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf-8"));

// 剥注释但逐字符保留换行，行号与原文件一致；字符串/模板串内的 "//"、"/*" 不触发注释状态。
// 正则字面量需整体跳过：字符类 ["'] 里的引号会误导字符串状态机（guard.mjs 实案）。
function stripComments(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  const atRegexStart = () => {
    const t = out.trimEnd();
    return !t || "=(:,![&|?{};".includes(t[t.length - 1]);
  };
  while (i < n) {
    const c = src[i], d = src[i + 1];
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") { out += " "; i++; }
    } else if (c === "/" && d === "*") {
      i += 2;
      out += "  ";
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < n) { out += "  "; i += 2; }
    } else if (c === "/" && atRegexStart()) {
      out += c; i++;
      let inClass = false;
      while (i < n) {
        const ch = src[i];
        if (ch === "\\") { out += ch + (src[i + 1] ?? ""); i += 2; continue; }
        out += ch; i++;
        if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) break;
      }
    } else if (c === '"' || c === "'" || c === "`") {
      const q = c;
      out += c; i++;
      while (i < n) {
        if (src[i] === "\\") { out += src[i] + (src[i + 1] ?? ""); i += 2; continue; }
        out += src[i];
        i++;
        if (src[i - 1] === q) break;
      }
    } else {
      out += c; i++;
    }
  }
  return out;
}

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== "node_modules") yield* walk(p); }
    else if (/\.(mjs|js)$/.test(e.name) && !SKIP_FILE.test(e.name)) yield p;
  }
}

console.log("\n== version-hygiene: 发布版本单一权威 ==\n");

// ---- V1：VERSION 镜像与 package.json 一致 ----
console.log("[V1] 双声明一致（VERSION 镜像 vs package.json.version）");
let mirror = null;
try {
  mirror = readFileSync(join(REPO, "VERSION"), "utf-8").trim();
} catch (e) {
  bad(`VERSION 文件读取失败：${String(e.message).split("\n")[0]}`);
}
if (mirror !== null) {
  mirror === pkg.version
    ? ok(`VERSION = package.json.version = ${pkg.version}`)
    : bad(`VERSION(${mirror || "<空>"}) ≠ package.json.version(${pkg.version})——发布时两处必须同步`);
}

// 根锁文件的项目元信息也是发布镜像；不修改依赖树，只核根声明避免安装后出现旧版本身份。
try {
  const lock = JSON.parse(readFileSync(join(REPO, "package-lock.json"), "utf-8"));
  for (const [label, value] of [["package-lock.version", lock.version], ["package-lock.packages[root].version", lock.packages?.[""]?.version]]) {
    value === pkg.version ? ok(`${label} = ${pkg.version}`) : bad(`${label}(${value ?? "缺"}) ≠ package.json.version(${pkg.version})`);
  }
} catch (e) {
  bad(`package-lock.json 根声明读取失败：${String(e.message).split("\n")[0]}`);
}

// ---- V2：非注释代码无发布版本字面量 ----
console.log("\n[V2] 无运行时副本（src/、scripts/ 剥注释后不得出现版本字面量）");
const depVersions = new Set(
  Object.values({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies })
    .filter((v) => typeof v === "string"),
);
let hits = 0;
for (const dir of SCAN_DIRS) {
  let files;
  try { files = [...walk(join(REPO, dir))]; } catch { continue; } // 目录不存在则跳过
  for (const file of files) {
    const lines = stripComments(readFileSync(file, "utf-8")).split("\n");
    lines.forEach((line, i) => {
      for (const m of line.matchAll(SEMVER)) {
        if (depVersions.has(m[0])) continue; // 依赖版本不是发布版本
        if (line.slice(0, m.index).includes("//")) continue; // 模板串内子代码的行注释（close-s4/补丁文本）
        hits++;
        bad(`${relative(REPO, file).replaceAll("\\", "/")}:${i + 1} 硬编码 ${m[0]}——应 import { VERSION } from "src/version.mjs" 派生`);
      }
    });
  }
}
if (hits === 0) ok("src/、scripts/ 非注释代码零版本字面量（注释里的历史注记不计）");

// ---- V3：派生点正确 ----
console.log("\n[V3] 派生正确（src/version.mjs 导出值）");
try {
  const mod = await import(pathToFileURL(join(REPO, "src", "version.mjs")).href);
  typeof mod.VERSION === "string" && /^\d+\.\d+\.\d+$/.test(mod.VERSION)
    ? ok(`src/version.mjs 导出 VERSION = ${mod.VERSION}（合法 semver）`)
    : bad(`src/version.mjs 导出的 VERSION 非法：${JSON.stringify(mod.VERSION)}`);
  mod.VERSION === pkg.version
    ? ok("VERSION 导出值与 package.json.version 一致")
    : bad(`VERSION 导出值(${mod.VERSION}) ≠ package.json.version(${pkg.version})`);
} catch (e) {
  bad(`src/version.mjs 加载失败：${String(e.message).split("\n")[0]}`);
}

const verdict = failures === 0 ? "\x1b[32m全部通过\x1b[0m" : `\x1b[31m${failures} 项失败\x1b[0m`;
console.log(`\n== 结果：${verdict} ==\n`);
process.exit(failures === 0 ? 0 : 1);
