// 工具链路径单源（评审 M11）：TOOLS_DIR/REPO1 只在此定义，全仓 import；
// 工具链已收编进本仓 tools/，REPO1 默认=本仓根（自包含，无外部仓依赖）；
// 环境变量 AUDIT_TOOLS_DIR / AUDIT_REPO1 可覆盖（跨机部署不用改码）
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
// spawn python 模板共享件：python 专用 + 捕获 stdout/stderr
import { spawnPyCapture } from "./py-spawn.mjs";

export const REPO1 = process.env.AUDIT_REPO1 ?? fileURLToPath(new URL("..", import.meta.url));
export const TOOLS_DIR = process.env.AUDIT_TOOLS_DIR ?? `${REPO1}/tools`; // 本仓审计工具链（tools/），只读调用
export const POLICY_KB_DIR = process.env.AUDIT_POLICY_KB_DIR ?? ""; // 制度库（AI 分域研判检索源，只读；未配置=空，提示词降级为"制度库未配置"）

// TOOLS_DIR 钉版留痕：工具链变更会静默改变闸语义；模块级缓存只查一次，
// 目录缺失/非 git 仓/git 不可用一律 "unknown" 优雅降级，不抛错。
let _toolsDirStamp;
export function toolsDirStamp() {
  if (_toolsDirStamp === undefined) {
    _toolsDirStamp = "unknown";
    try {
      if (existsSync(REPO1)) {
        const sha = execFileSync("git", ["-C", REPO1, "rev-parse", "--short", "HEAD"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        if (sha) _toolsDirStamp = sha;
      }
    } catch { /* 降级 unknown */ }
  }
  return _toolsDirStamp;
}

/**
 * 跑单条机检工具闸：spawn 显式 utf-8（Python 工具 Windows GBK 前科，同 src/gates.mjs 口径），
 * 与 runMachineGates 的区别是捕获 stdout/stderr——工具报错原文要进 STATUS.md 回执。
 * 返回 { gate, exitCode, pass, output, toolsDir }；spawn 失败/异常关闭按 fail-closed 记 exitCode=1。
 * toolsDir = 工具链目录当轮 commit short-sha（钉版留痕，查不到 = "unknown"）；
 * spawn 本体走 py-spawn.mjs 共享件，nullExitCode/spawnErrorCode/stderrSep 保持调用方指定语义。
 */
export async function runToolGate(gate, script, argv, cwd, { timeoutMs = 20 * 60 * 1000 } = {}) { // A1：闸期限——挂住按 fail-closed（TIMEOUT≠0 即不过），不当通过
  const r = await spawnPyCapture(`${TOOLS_DIR}/${script}`, argv, { cwd, nullExitCode: 1, spawnErrorCode: 1, stderrSep: "\n", timeoutMs });
  return { gate, exitCode: r.code, pass: r.code === 0, output: r.text.trim().slice(-2000), toolsDir: toolsDirStamp() };
}

// ── C08（方案 §12）依赖契约统一解析 ──────────────────────────────────────────
// 共享工具路径/版本或文件 hash/Python 版本/入口命令/返回格式统一登记于 规则层/dependency-contract.json，
// 各岗位一律经 resolveDependency 取，禁止硬写个人路径；契约缺失/坏 JSON/条目缺字段 fail-closed 明确报缺。
// 契约内路径为登记口径；跨机部署仍由 AUDIT_REPO1/AUDIT_TOOLS_DIR 环境变量覆盖（上方单源不变）。
const SRC_DIR = fileURLToPath(new URL(".", import.meta.url));
let _depContract;
export function dependencyContractPath() {
  return join(SRC_DIR, "..", "规则层", "dependency-contract.json");
}
export function loadDependencyContract({ reload = false } = {}) {
  if (_depContract && !reload) return _depContract;
  const p = dependencyContractPath();
  if (!existsSync(p)) throw new Error(`依赖契约缺失：${p}——共享工具路径/版本/入口命令/返回格式须先登记（方案 §12）`);
  let doc;
  try {
    doc = JSON.parse(readFileSync(p, "utf-8"));
  } catch (e) {
    throw new Error(`依赖契约不是合法 JSON：${p}——${e.message}`);
  }
  const deps = doc?.dependencies;
  if (!deps || typeof deps !== "object" || Array.isArray(deps) || !Object.keys(deps).length) {
    throw new Error(`依赖契约无 dependencies 条目：${p}`);
  }
  for (const [name, d] of Object.entries(deps)) {
    if (!d?.kind) throw new Error(`依赖契约条目 ${name} 缺 kind：${p}`);
  }
  _depContract = doc;
  return doc;
}
/** 取单条依赖登记；未登记明确报错，不回落默认路径。 */
export function resolveDependency(name) {
  const d = loadDependencyContract().dependencies[name];
  if (!d) throw new Error(`依赖契约未登记 ${name}——禁止各岗位硬写个人路径，先登记 ${dependencyContractPath()}`);
  return d;
}
