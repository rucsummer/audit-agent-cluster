// 审计工具原生包装：高频 Python 审计工具从裸 bash spawn 收编为 defineTool，拿到 schema 校验、
// 结构化 tool result、usage 上报、replay 分级落点四项；defaultReads 由 host 注入 instructions。
// replay 分级纪律：全部工具均纯计算/文件契约类（查账与记账，不外发不签发）→ 标 "safe"；
// 未来新增外发/签发类工具必须标 never。
// 结构化回执（接 pi-durable 1.2.0 structuredOutput，harness/types.d.ts:253）：治 eval H2"回执靠 prompt 约定 +
// 事后机检可能退化"——工具回执从"文本约定"升级为"签发即校验"。declareTool 声明 structuredOutputSchema 后
// Harness 在工具边界校验（harness/tool.js:413-425：model 调用违例 = structuredOutput 丢弃 + runtime.report
// 上报 host，模型调用本身不受影响；isError 结果允许不带 structuredOutput，tool.js:455）。
// 失效模式：行号锚定上游 dist，升级 pi-durable 须重新核对 tool.js 校验段。
// 程序侧消费路径：本仓 JS 直接调 execute 的返回值（或后续 nested calls）从 structuredOutput 读；
// 读不到回落文本解析（口径不变，不许 fail-open 变 fail-silent）。
// 配 schema 的工具 = 回执有程序侧消费价值的（verifier_gate 闸回执）；
// contact_supervisor / jupyter 不加：回执无人程序消费，schema 是负担。
// 注：{checked, unchecked} 覆盖回执活在 agent 答复正文里（review-guard.mjs 机检对象），不经工具层，不受本条覆盖。
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "@earendil-works/pi-ai";
import { appendFileSync, existsSync, mkdirSync, writeFileSync, openSync, writeSync, fsyncSync, closeSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, join, resolve, dirname } from "node:path";
import { getJob } from "./job-ledger.mjs"; // json_write 落点绑定：派单台账 outputClaim 是唯一产物落点来源
import { TOOLS_DIR } from "./discipline-gates.mjs"; // 单源（评审 M11）
import { authorizeFinalPath } from "./final-path-policy.mjs"; // C04：参数检查层/底层文件访问层与注册表钩子同一规则
// spawnPyCapture：spawn python 模板共享件（复评 P3a 抽件）
import { spawnPyCapture } from "./py-spawn.mjs";

// 工作区绑定（评审 N1）：verifier_gate 一律由 makeVerifierGateTool(run) 按 run.cwd 绑定——
// 旧实现缺省硬编码到历史项目目录且全仓无人设 AUDIT_WS，不传 cwd 就会闸到旧项目；
// 不再保留任何固定项目缺省，无绑定且无显式 AUDIT_WS 时 fail-closed。

// spawn 本体走 py-spawn.mjs 共享件；缺省参数口径即本函数语义
// （close code=null 原样透传、spawn error 记 -1、stderr 以 "\n[stderr]\n" 并入）
function runPy(script, argv, cwd) {
  return spawnPyCapture(`${TOOLS_DIR}/${script}`, argv, { cwd });
}

const auditTool = (name, description, script, { receipt, wsProvider } = {}) =>
  defineTool({
    name,
    description: `${description}（等价于 bash: python tools/${script} …；cwd 参数缺省为本轮工作区）`,
    parameters: Type.Object({
      argv: Type.Array(Type.String(), { description: "命令行参数数组（不含脚本名）" }),
      cwd: Type.Optional(Type.String({ description: "工作目录，缺省本轮项目工作区" })),
    }),
    // 有回执 schema 的工具声明之——Harness 签发即校验
    ...(receipt ? { structuredOutputSchema: receipt.schema } : {}),
    replay: "safe",
    execute: async (args) => {
      // C04 参数检查层：cwd 必须落在项目工作区内（与注册表钩子/底层文件访问同一 authorizeFinalPath 规则）
      const ws = wsProvider?.() ?? process.env.AUDIT_WS;
      if (!ws) throw new Error(`[final-path] ${name} 无工作区绑定（须按 run 装配或显式 AUDIT_WS），缺省不回落任何固定项目（评审 N1）`);
      let cwd = ws;
      if (args.cwd) {
        const gate = authorizeFinalPath({ target: args.cwd, action: "read", projectRoot: ws, readRoots: [ws] });
        if (!gate.ok) throw new Error(`[final-path] 工具工作目录越界（${gate.code}）：${gate.reason}`);
        cwd = gate.path;
      }
      const r = await runPy(script, args.argv ?? [], cwd);
      // pi-durable 1.2.0 breaking：ToolExecutionResult.content → output（1.1.0 为 content，不改则模型侧拿不到工具输出）；
      // 失效模式：升级 pi-durable 须重核该字段名
      const base = { output: [{ type: "text", text: `[${script}] exit=${r.code}\n${r.text.slice(0, 8000)}` }] };
      if (!receipt) return base;
      // 回执 derive：exit≠0（脚本已自报错误到 stderr/stdout）→ isError，不带 structuredOutput（schema 允许，tool.js:455）
      if (r.code !== 0) return { ...base, isError: true };
      const rec = receipt.derive(r.text);
      if (rec) return { ...base, structuredOutput: rec };
      // exit=0 但回执推导不出结构化收据 = 签发无效（fail-closed）：标 isError + 诊断，不给"看起来成功"的假回执
      return {
        ...base,
        isError: true,
        diagnostics: [{ severity: "error", code: "invalid_receipt", message: `${script} exit=0 但回执无法推导为结构化收据（derive 落空）` }],
      };
    },
  });


// verifier_gate 脚本输出是人读文本（无 JSON），结构化回执由包装层从 PASS/FAIL 标记行推导——
// 推导规则与 verifier_gate.py 的 print 口径逐字绑定（L142 FAIL 行 / L148 PASS 行），外部工具改格式时
// derive 落空 → isError（fail-closed），不会静默产出错回执。导出供自测离线验证推导规则。
export function deriveVerifierGateReceipt(text) {
  if (/^\[GATE FAIL\]/m.test(text)) {
    const m = text.match(/\[GATE FAIL\] 缺=(\d+) 无指纹=(\d+) 指纹不符=(\d+)/);
    if (!m) return null; // FAIL 但格式不符 → 不猜
    return { gate: "verifier_gate", pass: false, missing: Number(m[1]), nofp: Number(m[2]), tampered: Number(m[3]) };
  }
  const p = text.match(/\[GATE PASS\] (\d+) 个产出物/);
  if (!p) return null;
  return { gate: "verifier_gate", pass: true, deliverables: Number(p[1]) };
}

const verifierGateReceiptSchema = Type.Object({
  gate: Type.Literal("verifier_gate"),
  pass: Type.Boolean(),
  missing: Type.Optional(Type.Number()),     // 缺 verifier 留痕数（FAIL）
  nofp: Type.Optional(Type.Number()),        // 无 sha256 指纹数（FAIL）
  tampered: Type.Optional(Type.Number()),    // 指纹不符数（FAIL）
  deliverables: Type.Optional(Type.Number()),// PASS 时产出物数
});

export const makeVerifierGateTool = (run) => auditTool("verifier_gate", "verifier 回执闸（本仓工具链 tools/verifier_gate.py，只读；缺省 cwd=本轮项目根）", "verifier_gate.py",
  { receipt: { schema: verifierGateReceiptSchema, derive: deriveVerifierGateReceipt }, wsProvider: () => run.cwd });

// 评审 20261014 裁定：契约正文与能力脱节必须机制化补上（不是改措辞），contact_supervisor / jupyter 两工具真配：
//
// contact_supervisor：契约正文里各 lane 的移交纪律（"移交走账本 handoff 字段 + contact_supervisor 知会父会话"）
// 原先只靠派发 prompt 的 bash 口径兜底——纯提示词约定无机制保证，故按 pi-durable defineTool 真配。
// 落点约定：runs/<run>/feedback/handoff.jsonl（新建）。不复用 review.mjs 的人意见反馈箱（<项目根>/反馈/<stage>.md）——
// 那是按人读件 stage 分文件的 markdown 意见箱，与 agent 移交 JSON 行格式/粒度都不合。
// fail-closed：任何写入失败必须 throw（agent 不能误以为"已移交"）；成功返回里明确"继续收尾手头任务，不要空等"。
// pi-durable 按名存工具、按名回 registry 取实例，派发时按 agent 绑定的实例到不了执行面；
// 不传 agentName 时从调用会话的派发抬头 "[agent: X | dispatch: rid]" 取发信人。
async function callerAgentName(api, c) {
  const instructions = (await api?.agent?.(c).catch(() => undefined))?.instructions ?? "";
  return /^\[agent: ([^\s|\]]+)/.exec(instructions)?.[1] ?? "unknown";
}

export function makeContactSupervisorTool(runDir, agentName) {
  // runDir 绝对化（2026-12-11 实案：相对 runDir 使 authorizeFinalPath 的 resolve(projectRoot, target)
  // 二次拼接出 runs/<run>/runs/<run>/feedback/… 触发 PATH_ESCAPES_ROOT，移交全灭）：工具创建时钉绝对根。
  const absRunDir = resolve(runDir);
  const feedbackDir = join(absRunDir, "feedback");
  const file = join(feedbackDir, "handoff.jsonl");
  return defineTool({
    name: "contact_supervisor",
    description: `向父会话（host/人）移交一条待决事项：追加写入本轮 run 的移交收件处 ${file}（JSON 行），并立即返回确认。写完继续收尾手头任务，不要空等答复。只用于必须有人知道或系统处理的事：工具/数据故障、编号撞车、越权写入或证件号等敏感信息外露、改派知会（含没有岗位接手的事项）。拿不准的业务判断和缺资料不走这里，按结论路线落：事实能证实→confirmed（只写事实，定性留给人）；证据不足判断不了、需要发函或访谈→insufficient，gap 写清缺什么、找谁要（自动进资料清单）；有线索未坐实→suspect；口径有几种→各口径结果并列写出。不在程序执行段的，这类事项写进段末回报「待用户决断」。`,
    parameters: Type.Object({
      reason: Type.String({ description: "移交事由（必填，一句话说清出了什么事、要什么处理；挂疑点 id 时写明 suspicion_id）" }),
      context_summary: Type.Optional(Type.String({ description: "上下文摘要：相关事实、已排除的原因、证据位置（文件/sheet/账本条目号）" })),
      expected_action: Type.Optional(Type.String({ description: "期望父会话采取的动作（如：修工具或数据 / 处理编号撞车 / 改派某 agent / 知悉越权或外露）" })),
    }),
    replay: "safe", // 纯追加写（不签发不外发）
    callers: "model", // 只给模型直接调（types.d.ts:255）——防未来工具组合时移交工具被脚本化滥用（不走 nested call）
    execute: async (args, api, c) => {
      const reason = String(args.reason ?? "").trim();
      if (!reason) throw new Error("contact_supervisor: reason 必填且不得为空（移交事由不能为空）");
      const rec = {
        at: new Date().toISOString(),
        agent: agentName ?? (await callerAgentName(api, c)),
        reason,
        context_summary: String(args.context_summary ?? ""),
        expected_action: String(args.expected_action ?? ""),
      };
      try {
        mkdirSync(feedbackDir, { recursive: true });
        // C04 底层文件访问层：写前最终路径裁决（与钩子层同一规则；调用即复核，写的是裁决返回的规范路径）
        const gate = authorizeFinalPath({ target: file, action: "write", projectRoot: absRunDir, writeRoots: [feedbackDir] });
        if (!gate.ok) throw new Error(`最终路径策略拒绝（${gate.code}）：${gate.reason}`);
        appendFileSync(gate.path, JSON.stringify(rec, null, 0) + "\n", "utf-8");
      } catch (e) {
        // fail-closed：写失败 = 未移交，必须让 agent 知道
        throw new Error(`contact_supervisor: 移交写入失败（视为未移交，请改用段末回报「待用户决断」兜底）: ${e.message}`);
      }
      return { output: [{ type: "text", text: `已移交父会话（${file}，reason=${reason.slice(0, 80)}）。请继续收尾手头任务，不要空等答复；答复经审改回路/段末回报回到你。` }] };
    },
  });
}

// jupyter：audit-scientist 的数据分析通道，走真 MCP——桥 pi CLI 的 jupyter-mcp server
// （config/mcp.json 条目，stdio 传输；配置运行时读取，JUPYTER_TOKEN 只进内存不进仓库）。
// 纪律：通道只此一条实现——py 子进程旧方案已按负责人裁定废除，不得复活双实现。
// 通道属性：server 进程随 run 生命周期（openRun 启、close 收）；工具 action 直接对 MCP 短名
// （execute_code/list_kernels/list_files/connect_to_jupyter，mcp-adapter.json 的 directTools 口径），
// 运行时经 tools/list 后缀匹配容错带前缀的真实工具名（如 jupyter_execute_code）。
// fail-closed：客户端连接失败 / JSON-RPC 错误 / 超时 / server 崩溃全部 throw（src/mcp-client.mjs），不静默降级。
// C04 诚实边界（方案 §8）：Python/shell/Jupyter 任意代码执行在本机无 OS 级低权限隔离时不得宣称安全——
// 生产环境 execute_code 入口默认阻断，除非：①合成 run（.synthetic-run 标记）；②配置了隔离执行后端
// （AUDIT2_EXEC_ISOLATION=os-user|container|vm）；③操作员知情兜底（AUDIT2_ALLOW_UNISOLATED_EXEC=1，
// 仅表示知情承担，不构成安全承诺）。只读动作（list_kernels/list_files/connect_to_jupyter）不拦。
export function assertExecutionIsolation({ runDir } = {}) {
  if (runDir && existsSync(join(runDir, ".synthetic-run"))) return { ok: true, mode: "synthetic" };
  const iso = process.env.AUDIT2_EXEC_ISOLATION;
  if (iso && ["os-user", "container", "vm"].includes(iso)) return { ok: true, mode: iso };
  if (process.env.AUDIT2_ALLOW_UNISOLATED_EXEC === "1") return { ok: true, mode: "operator-override" };
  return { ok: false, code: "EXEC_ISOLATION_UNAVAILABLE",
    reason: "任意代码执行缺少 OS 级隔离（本机单用户，无低权限执行身份/隔离后端）：不宣称该通道安全。生产须配置 AUDIT2_EXEC_ISOLATION=os-user|container|vm，或操作员知情兜底 AUDIT2_ALLOW_UNISOLATED_EXEC=1" };
}
export function makeJupyterTool(client, { runDir } = {}) {
  const ACTIONS = ["execute_code", "list_kernels", "list_files", "connect_to_jupyter"];
  return defineTool({
    name: "jupyter",
    description: "Jupyter 内核通道（真 MCP，桥 pi 的 jupyter-mcp server）。action 四选一：connect_to_jupyter（开工先连）/ list_kernels / list_files / execute_code（数据分析必须走这里，不许用 bash 本地 python 算数）。内核状态跨调用保留（同一 server 会话），断点靠 checkpoint 文件而非杀不杀内核。",
    parameters: Type.Object({
      action: Type.String({ description: `动作，四选一：${ACTIONS.join(" / ")}` }),
      code: Type.Optional(Type.String({ description: "execute_code 必填：要执行的 Python 代码（路径一律绝对路径）" })),
      kernel_id: Type.Optional(Type.String({ description: "execute_code 可选：目标内核 id（先 list_kernels 看现存；缺省由 server 决定）" })),
      timeout: Type.Optional(Type.Number({ description: "execute_code 可选：执行超时秒数（server 侧，常规 300，建模/置换检验/大表 600）" })),
    }),
    replay: "safe", // 纯计算（不外发不签发）
    callers: "model", // 只给模型直接调（types.d.ts:255）——防未来工具组合时执行通道被脚本化滥用（不走 nested call）
    execute: async (args) => {
      const action = String(args.action ?? "");
      if (!ACTIONS.includes(action)) throw new Error(`jupyter: action 必须是 ${ACTIONS.join("/")} 之一，收到 "${action}"`);
      if (action === "execute_code") {
        const iso = assertExecutionIsolation({ runDir }); // C04：无 OS 级隔离的生产 execute_code 入口阻断（诚实边界）
        if (!iso.ok) throw new Error(`jupyter: ${iso.reason}`);
        const code = String(args.code ?? "").trim();
        if (!code) throw new Error("jupyter: execute_code 的 code 必填且不得为空");
        const callArgs = { code };
        if (args.kernel_id) callArgs.kernel_id = String(args.kernel_id);
        if (args.timeout) callArgs.timeout = Number(args.timeout);
        const r = await client.callTool("execute_code", callArgs);
        const text = r.text.length > 8000 ? r.text.slice(0, 8000) + `\n[截断] 共 ${r.text.length} 字符，以上为前 8000` : r.text;
        return { output: [{ type: "text", text: `[jupyter/execute_code]${r.isError ? " server 标记 isError" : ""}\n${text}` }] };
      }
      const r = await client.callTool(action, {});
      return { output: [{ type: "text", text: `[jupyter/${action}]${r.isError ? " server 标记 isError" : ""}\n${r.text.slice(0, 8000)}` }] };
    },
  });
}

export const makeAuditTools = (run) => defineExtension({ name: "audit-tools", tools: [makeVerifierGateTool(run)] });
// ── json_write（P1-c lossless brief）：write-only 写手的唯一产物写通道（原子独立文件写）──────────
// 设计（ALARA 结构限制＋durable 简化，用户裁定终版）：单元写手工具表里没有 bash/read——产物经本工具
// 原子写入一个独立 JSON 文件（tmp→fsync→rename，无共享 append 竞态、无多储 compose 脚手架）。
// 落点自动从派单台账 outputClaim 解析（写手无法指向他文件）；content 内联产物对象，schema 校验（arrayKey 非空数组）；
// 回执含条数/sha256（写手据以报完成计数，闭合闸对账；sha 进版本绑定）。整件合成归 runner（按程序序读独立文件）。
const JSON_WRITE_MAX_BYTES = 32000; // 单程序独立文件上限（远小于整项目 JSON 截断危险区；C7 防截断纪律的程序级口径）

const jsonWriteReceiptSchema = Type.Object({
  ok: Type.Boolean(),
  file: Type.String(),
  count: Type.Number(),
  bytes: Type.Number(),
  sha256: Type.String(),
});

export function makeJsonWriteTool({ runDir, cwd } = {}) {
  return defineTool({
    name: "json_write",
    description: "产物原子写专用工具（write-only 写手唯一产物通道）：把本派单的产物对象原子写入一个独立 JSON 文件（tmp→fsync→rename）。落点自动从派单台账解析，无需也不接受路径参数；content＝产物对象（须含 arrayKey 非空数组段）；单文件 ≤32000 字符。回执含文件路径/条数/sha256——条数作完成回执计数。整件合成归 runner，不是本工具的事。",
    parameters: Type.Object({
      content: Type.Record(Type.String(), Type.Any(), { description: "产物对象，如 {\"units\":[…]}；须含 arrayKey 指定的非空数组段" }),
      arrayKey: Type.String({ description: "数组段键名（如 units）" }),
    }),
    structuredOutputSchema: jsonWriteReceiptSchema,
    replay: "safe", // 纯原子写（不签发不外发）
    callers: "model",
    execute: async (args, api, c) => {
      if (!runDir || !cwd) throw new Error("json_write: 工具未绑定 run（须按 run 装配 runDir/cwd）");
      // 落点绑定：调用会话派发抬头取 rid → 台账 outputClaim（runner 声明，写手不可指定他文件）
      const instructions = (await api?.agent?.(c).catch(() => undefined))?.instructions ?? "";
      const rid = /\|\s*dispatch:\s*([^\]]+)\]/.exec(instructions)?.[1]?.trim();
      if (!rid) throw new Error("json_write: 调用会话无派发抬头（本工具只供派单写手使用）");
      const job = getJob(runDir, rid);
      if (!job?.outputClaim) throw new Error(`json_write: 派单 ${rid} 未声明 outputClaim 产物文件——无从绑定落点，联系 runner（contact_supervisor）`);
      const fileAbs = isAbsolute(job.outputClaim) ? job.outputClaim : join(cwd, job.outputClaim);
      // C04 底层文件访问层：落点须落在项目根内（与钩子层同一规则；台账被篡改指向根外时 fail-closed）
      const gate = authorizeFinalPath({ target: fileAbs, action: "write", projectRoot: cwd, writeRoots: [cwd] });
      if (!gate.ok) throw new Error(`json_write: 产物落点越界（${gate.code}）：${gate.reason}`);
      const key = String(args.arrayKey ?? "").trim();
      const content = args.content;
      if (!key) throw new Error("json_write: arrayKey 必填");
      if (!content || typeof content !== "object" || Array.isArray(content)) throw new Error("json_write: content 必须是产物对象（如 {\"units\":[…]}）");
      const arr = content[key];
      if (!Array.isArray(arr) || !arr.length) throw new Error(`json_write: content.${key} 须是非空数组`);
      const bytes = JSON.stringify(content, null, 1);
      if (Buffer.byteLength(bytes, "utf-8") > JSON_WRITE_MAX_BYTES) {
        throw new Error(`json_write: 产物 ${Buffer.byteLength(bytes, "utf-8")}B 超 ${JSON_WRITE_MAX_BYTES}B 单文件上限（C7 防截断）——精简单元措辞后重试；连续失败走 contact_supervisor`);
      }
      // 原子写（tmp→fsync→rename，与 json-artifact atomicWrite 同口径）：并发写手各写独立文件，无共享竞态
      mkdirSync(dirname(gate.path), { recursive: true });
      const tmp = `${gate.path}.tmp-${process.pid}`;
      const fd = openSync(tmp, "w");
      try { writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, gate.path);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      return {
        output: [{ type: "text", text: `已原子写入：${gate.path}（${arr.length} 条，${Buffer.byteLength(bytes, "utf-8")}B，sha256=${sha256.slice(0, 12)}…）。条数作完成回执计数；整件合成归 runner。` }],
        structuredOutput: { ok: true, file: gate.path, count: arr.length, bytes: Buffer.byteLength(bytes, "utf-8"), sha256 },
      };
    },
  });
}
