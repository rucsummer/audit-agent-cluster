// spawn python（python + utf-8 捕获输出）共享辅助：src/discipline-gates.mjs runToolGate 与
// src/audit-tools.mjs runPy 两处同构模板合并于此。
// 逐处核对后语义差异保留为参数，不为消重改变任何行为：
//   nullExitCode：close 事件 code 为 null 时的兜底（runToolGate=1 / runPy 原样透传 null）
//   spawnErrorCode：spawn error 事件的兜底 code（runToolGate=1 / runPy=-1）
//   stderrSep：stderr 并入输出文本的分隔（runToolGate="\n" / runPy="\n[stderr]\n"）
// 显式 encoding/shell:false/windowsHide 对两方均与原语义等价（spawn 缺省即 utf-8 字符串、shell:false）。
// 未并入的两处（语义差距大，合并得不偿失，见各文件注记）：
//   src/gates.mjs runMachineGates——任意 cmd（node/py 通用闸）、不捕获输出、spawn 同步抛错兜底；
//   src/deliverables.mjs py——spawnSync 同步 + stdin 喂 payload + maxBuffer 16MB。
import { spawn } from "node:child_process";
import { PY } from "./py-cmd.mjs";

/**
 * spawn `python <script> ...argv` 并捕获 stdout/stderr，resolve { code, text }（不 reject）。
 * 显式 utf-8：外部 Python 工具在 Windows GBK 下有前科（同 src/gates.mjs 口径）。
 */
export function spawnPyCapture(script, argv, { cwd, nullExitCode = null, spawnErrorCode = -1, stderrSep = "\n[stderr]\n" } = {}) {
  return new Promise((resolve) => {
    // PYTHONIOENCODING 显式钉 UTF-8：子进程 stdout 编码跟随父进程环境会在中文 Windows 上
    // 退化成 GBK——中文返回值乱码、JSON 断言 flaky（串联/单独跑结果不一致实踩）
    const p = spawn(PY.cmd, [...PY.args, script, ...argv], { cwd, encoding: "utf-8", shell: false, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let out = "", err = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("close", (c) => resolve({ code: c ?? nullExitCode, text: out + (err ? `${stderrSep}${err}` : ""), out, err }));
    p.on("error", (e) => resolve({ code: spawnErrorCode, text: `spawn 失败: ${e.message}`, out: "", err: String(e.message) }));
  });
}
