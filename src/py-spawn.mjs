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
 *
 * 2026-12-07 A1 补期限与取消收口（宿主直调 Python 检查/渲染不得无限挂住）：
 * - timeoutMs：到时 kill 子进程并 resolve { code:"TIMEOUT", timedOut:true }——字符串 code 对所有
 *   `code !== 0` 的既有判定天然 fail-closed（超时不得当通过）；不传 = 行为与旧版一致（无时限）。
 * - signal（AbortSignal）：取消即 kill，resolve { code:"ABORTED", aborted:true }；同上 fail-closed。
 * - telemetry：{ runDir, jobId, kind:"tool"|"office" } 可选——执行时长/退出码落 flow2-telemetry 账
 *   （best-effort，观察面不挡主线；记录含耗时，工具挂住与超时成本可计量）。
 * R8（2026-12-08）：kill 请求≠已退出——终止请求后等 close 确认（Windows 按 PID 定向收子树，不按名全局杀）；
 * 宽限 5s 未确认退出则 killUnconfirmed:true 如实显形（调用方不得据此启动可能同路径写入的替代任务）。
 */
import { noteTelemetry } from "./flow2-telemetry.mjs";
export function spawnPyCapture(script, argv, { cwd, nullExitCode = null, spawnErrorCode = -1, stderrSep = "\n[stderr]\n", timeoutMs, signal, telemetry } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ code: "ABORTED", aborted: true, text: "spawn 前已取消（abort signal）", out: "", err: "" });
    const t0 = Date.now();
    // PYTHONIOENCODING 显式钉 UTF-8：子进程 stdout 编码跟随父进程环境会在中文 Windows 上
    // 退化成 GBK——中文返回值乱码、JSON 断言 flaky（串联/单独跑结果不一致实踩）
    const p = spawn(PY.cmd, [...PY.args, script, ...argv], { cwd, encoding: "utf-8", shell: false, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let out = "", err = "", done = false, timer = null;
    const finish = (rec) => {
      if (done) return; // 双落定守卫：kill 后 close 与 timeout 竞态只取先者
      done = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener?.("abort", onAbort);
      if (telemetry?.runDir) {
        noteTelemetry({ eventId: `py:${telemetry.jobId ?? script}:${t0}`, jobId: telemetry.jobId ?? null, kind: telemetry.kind ?? "tool", start: t0, end: Date.now(), note: `py ${String(script).split(/[\\/]/).pop()} exit=${rec.code}` }, { runDir: telemetry.runDir });
      }
      resolve(rec);
    };
    // R8：kill 请求≠进程已退出——先请求终止（Windows 下 Python 启动器子进程不随父死，按 PID 定向收子树，
    // 不按进程名全局杀），再等 close 确认退出；宽限期内未确认退出则如实报「退出未确认」，
    // 调用方不得据此启动可能同路径写入的替代任务（killUnconfirmed 显形）。
    const KILL_GRACE_MS = 5000;
    let killState = null;
    const requestKill = () => {
      try { p.kill(); } catch { /* best-effort */ }
      if (process.platform === "win32" && p.pid) {
        try { const tk = spawn("taskkill", ["/PID", String(p.pid), "/T", "/F"], { windowsHide: true, shell: false }); tk.on("error", () => {}); } catch { /* best-effort */ }
      }
    };
    const confirmKill = (code, label) => {
      if (killState || done) return;
      requestKill();
      killState = { code, label };
      killState.timer = setTimeout(() => {
        finish({ code, [label]: true, killUnconfirmed: true, text: `${out}${err ? `${stderrSep}${err}` : ""}\n[${label === "timedOut" ? `超时 ${timeoutMs}ms` : "已取消"}：kill 已请求，宽限 ${KILL_GRACE_MS}ms 内退出未确认——Python 启动器子树可能存活；人工确认退出前不得启动可能同路径写入的替代任务]`, out, err });
      }, KILL_GRACE_MS);
      killState.timer.unref?.();
    };
    const onAbort = () => confirmKill("ABORTED", "aborted");
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => confirmKill("TIMEOUT", "timedOut"), timeoutMs);
      timer.unref?.();
    }
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { err += d; });
    p.on("close", (c) => {
      if (killState) { // R8：kill 后 close 到达＝退出已确认（code 仍 TIMEOUT/ABORTED，fail-closed 不变）
        clearTimeout(killState.timer);
        const label = killState.label;
        finish({ code: killState.code, [label]: true, killConfirmed: true, text: `${out}${err ? `${stderrSep}${err}` : ""}\n[${label === "timedOut" ? `超时 ${timeoutMs}ms` : "已取消"}：子进程退出已确认（退出码 ${c ?? "null"}）——超时/取消不得当通过]`, out, err });
        return;
      }
      finish({ code: c ?? nullExitCode, text: out + (err ? `${stderrSep}${err}` : ""), out, err });
    });
    p.on("error", (e) => finish({ code: spawnErrorCode, text: `spawn 失败: ${e.message}`, out: "", err: String(e.message) }));
  });
}
