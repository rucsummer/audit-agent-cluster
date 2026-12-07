// 控制台交付物同步触发（B 方案：段落产出即同步，替代手工跑 sync-deliverables）。
// 纪律：同步是"产出后通知"性质的辅助动作——失败只告警、绝不拖停主流程；
// 控制台路径不写死集群内部结构，经环境变量 CONSOLE_DIR 可改（默认本机控制台位置）。
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const CONSOLE_DIR = process.env.CONSOLE_DIR ?? "";
const SYNC_SCRIPT = join(CONSOLE_DIR, "adapter", "sync-deliverables.mjs");

/** 段落产物同步到控制台交付物中心。返回 {ok, reason}——失败不抛出。 */
export async function syncToConsole(projectRoot, { what = "段落产出" } = {}) {
  try {
    if (!CONSOLE_DIR) return { ok: false, reason: "控制台未配置（CONSOLE_DIR 环境变量）" };
    if (!existsSync(SYNC_SCRIPT)) return { ok: false, reason: `控制台同步脚本不存在：${SYNC_SCRIPT}` };
    const srcs = [join(projectRoot, "deliverables"), join(projectRoot, "analysis", "底稿")]
      .filter((d) => existsSync(d));
    if (!srcs.length) return { ok: false, reason: "无可同步目录" };
    const r = await new Promise((resolve) => {
      const child = spawn(process.execPath, [SYNC_SCRIPT, "--dataDir", join(CONSOLE_DIR, "data"), "--src", srcs.join(","), "--once"], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("error", (e) => resolve({ code: -1, out: String(e) }));
      child.on("close", (code) => resolve({ code, out }));
    });
    if (r.code !== 0) return { ok: false, reason: `同步退出码 ${r.code}：${r.out.slice(-300)}` };
    return { ok: true, reason: r.out.trim() };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
}
