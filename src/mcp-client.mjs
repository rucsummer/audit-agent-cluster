// Jupyter 执行通道的真 MCP 桥接（评审 20261014 负责人裁定）：pi CLI 本身有 MCP（config/mcp.json
// 的 jupyter-mcp 条目，stdio 传输），应走真 MCP，不经 py 子进程中转。
// pi-durable 1.2.0 无 MCP 客户端 transport（已实查 dist 全包），故手写最小 stdio JSON-RPC 2.0 客户端，
// 不新增 npm 依赖（package.json 只钉 3 个 earendil 包是治理纪律）。
// 协议依据：MCP spec 的 stdio transport = 进程 stdin/stdout 上传行分隔（newline-delimited）JSON-RPC 2.0 消息：
//   客户端 → initialize 请求 → 收 result → notifications/initialized 通知 → tools/list（缓存）→ tools/call；
//   响应按 id 匹配；server 的 stderr 与协议消息分离，单独收集进错误信息（不作为消息解析）。
// 配置来源：运行时读 pi 的 mcp.json（与 smoke-glm.mjs 桥 models.json 的同源先例）——
//   JUPYTER_TOKEN 因此只在运行时进内存，不进仓库任何文件/commit。
// fail-closed：spawn 失败 / initialize 超时 / server 崩溃 → 全部 throw（可行动错误信息），不静默降级。
import { spawn } from "node:child_process";
import { readFileSync, existsSync, accessSync, constants } from "node:fs";
import { join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "./version.mjs";

const MCP_CONFIG_PATH = process.env.AUDIT_MCP_CONFIG ?? fileURLToPath(new URL("../config/mcp.json", import.meta.url));
const PROTOCOL_VERSION = "2025-06-18";
const STDERR_CAP = 4000; // stderr 收集上限（防刷屏，错误信息里只带尾部）
/** 命令解析：裸命令名按 PATH 找（Windows 补 PATHEXT 后缀）；找不到返回 null（fail-closed 由调用方报）。
 *  背景：mcp.json 的 command 允许写裸名（如 jupyter-mcp-server），existsSync(裸名) 恒 false，
 *  必须按 PATH 解析成绝对路径再 spawn，否则示例配置在任何机器上都跑不起来。 */
function resolveCommand(command) {
  if (!command) return null;
  if (command.includes("/") || command.includes("\\")) return existsSync(command) ? command : null;
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = join(dir, command + ext);
      try { accessSync(candidate, constants.X_OK); return candidate; } catch { /* 继续找 */ }
    }
  }
  return null;
}

export class McpStdioClient {
  /** 连接并握手完成才返回；任何一步失败都 throw（fail-closed） */
  static async connect({ command, args = [], env = {}, name = "mcp-server", initTimeoutMs = 30_000, callTimeoutMs = 300_000 }) {
    const client = new McpStdioClient({ command, args, env, name, callTimeoutMs });
    await client.#handshake(initTimeoutMs);
    return client;
  }

  constructor({ command, args, env, name, callTimeoutMs }) {
    this.name = name;
    this.callTimeoutMs = callTimeoutMs;
    this.pending = new Map(); // id → { resolve, reject, timer, method }
    this.nextId = 1;
    this.stderrBuf = "";
    this.dead = null; // server 崩溃/关闭原因（fail-closed 标记）
    this.tools = null; // tools/list 缓存
    this.#spawn(command, args, env);
    // 子进程句柄 unref：不拦宿主进程自然退出；exit 时兜底 SIGKILL（防 jupyter-mcp-server 残留）
    this.child.unref();
    for (const s of [this.child.stdin, this.child.stdout, this.child.stderr]) s?.unref?.();
    this.onExitKill = () => { try { this.child.kill("SIGKILL"); } catch {} };
    process.once("exit", this.onExitKill);
  }

  #spawn(command, args, env) {
    const resolved = resolveCommand(command);
    if (!resolved) {
      this.dead = `MCP server 可执行文件不存在：${command ?? "(mcp.json 未给 command)"}`;
      throw new Error(`${this.dead}——请核对 ${MCP_CONFIG_PATH} 的 ${this.name} 条目（jupyter 通道不可用，不静默降级）`);
    }
    try {
      // env 并入 process.env：PATH 等继承，mcp.json 条目的 env（JUPYTER_URL/TOKEN 等）只进子进程内存
      this.child = spawn(resolved, args, { env: { ...process.env, ...env }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      this.dead = `spawn 失败: ${e.message}`;
      throw new Error(`${this.dead}——jupyter 通道不可用（核对 ${command} 是否可执行）`);
    }
    let buf = "";
    this.child.stdout.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.#onMessage(line);
      }
    });
    this.child.stderr.on("data", (d) => {
      this.stderrBuf = (this.stderrBuf + d).slice(-STDERR_CAP); // 只留尾部
    });
    this.child.on("error", (e) => this.#die(`server 进程错误: ${e.message}`));
    this.child.on("close", (code, signal) => {
      if (!this.dead) this.#die(`server 进程退出 code=${code} signal=${signal ?? "无"}${this.stderrBuf ? `；stderr 尾部: ${this.stderrBuf.slice(-500)}` : ""}`);
    });
  }

  #onMessage(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { this.stderrBuf = (this.stderrBuf + `\n[无法解析的 stdout 行] ${line.slice(0, 200)}`).slice(-STDERR_CAP); return; }
    if (msg.id === undefined || msg.id === null) return; // 通知/广播：最小客户端不消费（日志也不打，防噪音）
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(`${this.name} ${p.method} 返回 JSON-RPC 错误 code=${msg.error.code}: ${msg.error.message}`));
    else p.resolve(msg.result);
  }

  #die(reason) {
    if (this.dead) return;
    this.dead = reason;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`${this.name} ${p.method} 未完成即 ${reason}（fail-closed，本次调用无效）`));
    }
    this.pending.clear();
  }

  #request(method, params, timeoutMs) {
    if (this.dead) return Promise.reject(new Error(`${this.name} 不可用（${this.dead}）——jupyter 通道 fail-closed，请回报而不是重试硬跑`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name} ${method} 超时（${timeoutMs}ms 无响应）——按通道故障如实回报`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (e) => {
        if (e) { clearTimeout(timer); this.pending.delete(id); reject(new Error(`${this.name} 写 stdin 失败: ${e.message}`)); }
      });
    });
  }

  #notify(method, params) {
    if (this.dead) return;
    try { this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"); } catch { /* close 后忽略 */ }
  }

  async #handshake(initTimeoutMs) {
    // initialize → notifications/initialized（MCP spec 握手序列；capabilities 声明为空 = 无 roots/sampling 需求）
    await this.#request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "audit-agent-cluster-mcp-client", version: VERSION },
    }, initTimeoutMs);
    this.#notify("notifications/initialized", {});
    const result = await this.#request("tools/list", {}, initTimeoutMs);
    this.tools = Array.isArray(result?.tools) ? result.tools : [];
  }

  /** action（短名，如 execute_code）→ server 实际工具名：优先精确匹配，否则后缀匹配 jupyter_execute_code 这类带前缀名 */
  resolveToolName(action) {
    if (!this.tools?.length) throw new Error(`${this.name} tools/list 为空——通道异常，fail-closed`);
    const exact = this.tools.find((t) => t.name === action);
    if (exact) return exact.name;
    const suffix = this.tools.find((t) => t.name.endsWith(`_${action}`) || t.name.endsWith(action));
    if (suffix) return suffix.name;
    throw new Error(`${this.name} 无 ${action} 工具（现有: ${this.tools.map((t) => t.name).join(", ")}）——fail-closed`);
  }

  /** tools/call：聚合 text content 块返回 { text, isError }；JSON-RPC error / 超时 / server 崩溃均 throw */
  async callTool(action, args = {}) {
    const name = this.resolveToolName(action);
    const result = await this.#request("tools/call", { name, arguments: args }, this.callTimeoutMs);
    const blocks = Array.isArray(result?.content) ? result.content : [];
    const text = blocks.filter((b) => b?.type === "text").map((b) => b.text ?? "").join("\n")
      || JSON.stringify(result ?? null);
    return { text, isError: result?.isError === true };
  }

  /** 显式关闭：杀子进程（openRun 句柄的 close 可调用；宿主进程 exit 另有兜底 SIGKILL） */
  async close() {
    process.removeListener("exit", this.onExitKill);
    try { this.child.kill("SIGKILL"); } catch {}
    this.#die("client.close()");
    this.dead = "client.close()";
  }
}

/** 运行时读 pi 的 mcp.json 拿 jupyter-mcp 条目（token 只进内存；与 smoke-glm.mjs 桥 models.json 同源先例） */
export function loadJupyterMcpConfig(path = MCP_CONFIG_PATH) {
  let cfg;
  try { cfg = JSON.parse(readFileSync(path, "utf-8")); }
  catch (e) { throw new Error(`读不到 pi MCP 配置 ${path}: ${e.message}——jupyter 通道无法建立，fail-closed`); }
  const entry = cfg?.mcpServers?.["jupyter-mcp"];
  if (!entry?.command) throw new Error(`${path} 缺 mcpServers.jupyter-mcp.command——jupyter 通道无法建立，fail-closed`);
  return { command: entry.command, args: entry.args ?? [], env: entry.env ?? {} };
}

/** jupyter-mcp 连接入口：openRun 时调用（server 进程随 run 生命周期启停） */
export async function connectJupyterMcp() {
  return McpStdioClient.connect({ ...loadJupyterMcpConfig(), name: "jupyter-mcp" });
}
