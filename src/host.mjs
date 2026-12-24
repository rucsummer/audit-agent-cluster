// audit-agent-cluster host：pi-durable 编排载体
// 职责：段编排 = host 代码（child conversations + fanout），机器闸/恢复 = pi-durable 原生机制
// 纪律：人工门禁人审在段边界由人触发，host 不代替；agent 间禁互聊，通信唯一介质 = Documents + 文件
import { mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { setTimeout as sleep } from "node:timers/promises";
import { defineDoc, defineTask, createRegistry, Harness, defineExtension, LiveDoc, ProviderDoc, configure } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools, createBashTool, createEditTool, createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { loadProviderModels, parseModelRef } from "./models.mjs";
import { trackModelActivity, modelActivitySnapshot } from "./model-activity.mjs"; // gap④ 根治：模型流式活动判活信号（两时钟），见该模块头注
import { loadAgents, loadAgentsForRun } from "./agents.mjs"; // A4：loadAgentsForRun＝本 run 已验证岗位快照
import { makePathGuard } from "./guard.mjs";
import { makeGuardrails } from "./guardrails.mjs";
import { briefWeight, briefWeightViolation, recordBriefWeight } from "./brief-weight.mjs";
import { Subagent, subagentTool } from "./subagent-tool.mjs"; // 复核委派工具（官方示例 22 移植）。作用：verifier 把"回源重算"这类会撑爆主会话的动作派给独立子会话执行，主会话只收结论。仅装配给 verifier。注意：光在 registry 声明不够，工具对象还须同时进入该 agent 的 tools 名单——运行时 filterTools 按名过滤，名字不在名单里模型就看不到它。
import { makeReadTools, makeRenderPdfPageTool } from "./audit-read-tools.mjs"; // 只读取证三件套（xlsx_read/search_files/render_pdf_page）——替代 agent 手写 openpyxl/grep 的即兴脚本（试点 bash 实证）；工具内部自带 guard 闸（原生工具不经过 PathGuard 扩展）
import { makeAuditTools, makeVerifierGateTool, makeContactSupervisorTool, makeJupyterTool, makeJsonWriteTool } from "./audit-tools.mjs";
import { connectJupyterMcp } from "./mcp-client.mjs"; // audit-scientist 的 Jupyter 执行通道：走真 MCP，桥接 pi mcp.json 里配置的 jupyter-mcp server（早期 py 子进程方案已废弃移除）。
import { recordTelemetry } from "./flow2-telemetry.mjs"; // C10 §14：六维事件账登记口，见 openRun return 前挂接
import { classifyFault, isServiceFault } from "./fault-taxonomy.mjs"; // 故障分类与服务暂态重试使用同一口径。
import { assertCanDispatch } from "./control.mjs"; // 1.0.0 P1 flow-v2：调度权前置断言（run.control 挂起时生效；flow-v1 旧 runner 不挂，行为不变）
import { RECEIPT_ASK_RE } from "./completion-contract.mjs"; // 回执登记口径与完成契约同源（缺尾行时护栏先强制续一次）
import { assertWriterIdentity, makeRunPathPolicy } from "./final-path-policy.mjs"; // C04：最终路径策略 + 写者身份（代次复用 control 验证）
import { createControlContext } from "./control-context.mjs"; // C04：控制上下文（§3.3，C07 消费的接线点）
import { ensureRulesBundle, verifyRulesBundle, rulesInjectionFor } from "./rules-bundle.mjs"; // run 级规则快照：openRun 建立并校验（执行入口 fail-closed），agentConfigFor 注入段从快照渲染——派单会话只认快照版规则，杜绝规则文件漂移进进行中的 run

/** 原生审计工具名单表：按"契约正文真的会调用"来决定该岗可见哪些工具名，而不是全量下发（最小工具集纪律——
 *  多发一个工具 = 多一份提示噪声 + 多一个越权面）。名单范围以 grep 契约正文实证，不靠猜测。
 *
 *  执行面边界（run-level 署名事故的根因）：pi-durable 的 agent.tools 只存名字、执行时按名回
 *  registry 取实例——本表按岗构造的工具实例只起名单过滤作用，真正执行的是 openRun 里
 *  registry.install 注册的实例（jupyter 绑 run.mcpJupyter、contact_supervisor 落点绑 runDir）。
 *  改署名/落点须改 registry 侧构造，改本表无效。
 *
 *  两类工具名单范围：
 *  - contact_supervisor（向上移交闸）：14 个 agent（15 现役 − 复盘官）——六条 lane＋scribe /
 *    verifier / qa / report / wp-writer / audit-scientist＋unit/section 两 write-only 写手；
 *    复盘官正文无移交纪律，故不进名单。
 *  - jupyter：仅 audit-scientist（唯一需要 Jupyter 内核的 agent；其余 agent 跑代码走 bash）。
 *  名单消费发生在 agentConfigFor：NATIVE_AUDIT_TOOLS[agentName]?.(run)。 */
export const NATIVE_AUDIT_TOOLS = (() => {
  // 只读取证工具面（audit-read-tools.mjs）：xlsx_read/search_files/read_parsed/ae_query 四件全岗给（纯读，含复核岗）；render_pdf_page 只给非复核岗
  // （复核角色写白名单收敛至 verification//qa/，渲染落 analysis/ 会违限）。
  const lane = (agentName, extra = () => []) => (run) => [...extra(run), ...makeReadTools(run), makeRenderPdfPageTool(run, agentName), makeContactSupervisorTool(run.runDir, agentName)];
  const laneNoRender = (agentName, extra = () => []) => (run) => [...extra(run), ...makeReadTools(run), makeContactSupervisorTool(run.runDir, agentName)];
  return {
  "project-scribe": (run) => [...makeReadTools(run), makeRenderPdfPageTool(run, "project-scribe"), makeContactSupervisorTool(run.runDir, "project-scribe")],
  "verifier": laneNoRender("verifier", (run) => [makeVerifierGateTool(run)]),
  "qa-gatekeeper": laneNoRender("qa-gatekeeper"),
  "report-writer": lane("report-writer"),
  "working-paper-writer": lane("working-paper-writer"),
  "policy-checker": lane("policy-checker"),
  "business-analyst": lane("business-analyst"),
  "plan-writer": lane("plan-writer"),
  "doc-extractor": lane("doc-extractor"),
  "synthesis-analyst": lane("synthesis-analyst"),
  "contract-analyst": lane("contract-analyst"),
  "audit-scientist": lane("audit-scientist", (run) => [makeJupyterTool(run.mcpJupyter, { runDir: run.runDir })]),
  // 写手无 bash/检索/渲染工具；unit-writer 只写，section-writer 的 read 仅由过程闸允许附表原料及部件。
  "unit-writer": (run) => [makeJsonWriteTool({ runDir: run.runDir, cwd: run.cwd }), makeContactSupervisorTool(run.runDir, "unit-writer")],
  "section-writer": (run) => [makeContactSupervisorTool(run.runDir, "section-writer")],
  "复盘官": (run) => [...makeReadTools(run)], // 只读取证两件（search_files/xlsx_read）；正文无移交纪律不带 contact_supervisor；渲染落 analysis/ 违其复盘/ 写白名单，不装 render
  };
})();

const ctx = BACKGROUND_CONTEXT;

/** 契约工具名 → 工具对象的映射表：pi-durable 的 agent.tools 收的是工具对象、内部按名字存。
 *  入参键已是规范名——frontmatter 里写的 replace 由 agents.mjs 的 TOOL_MAP 归一为 edit 后才到这里，
 *  故本表只认 read / write / edit / bash 四个键。 */
export const TOOL_OBJECTS = {
  read: createReadTool(),
  write: createWriteTool(),
  edit: createEditTool(),
  bash: createBashTool(),
};

// 文档缓存驱逐窗设为 8 小时（对应框架 HarnessSettings.documentRetentionMs；默认仅 10 分钟）。
// 这是针对上游缺陷的缓解补丁而非根治——失效场景与取值理由见 openRun settings 处注释。
// 单独导出为常量，供自测断言取值没被误改。
export const DOCUMENT_RETENTION_MS = 8 * 60 * 60 * 1000; // 28_800_000

// 空闲看门狗阈值：pi.live 停更超过该时长即判挂死并 abort 会话。
// 依据：流式生成期间引擎每 ~100ms 提交一次 partial（generation.js progress.partialIntervalMs），
// 工具运行期间持续写 slot 进度——健康会话不可能 15 分钟零更新；而实跑最长合法单轮约 9 分钟
// （fx_writes 取证：>20k 字符的重写轮最长 530s）。误杀代价可控：runner 侧按瞬时故障同会话续跑。
export const IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 900_000
// gap④ 根治（2026-12-04 用户裁定）：socket-idle 钟阈值——模型请求在飞但完全无字节（且整体进展也静默）超此 floor 即判死 socket。
// 与 progress 钟（IDLE_TIMEOUT_MS/契约 idleTimeoutMs）分开：socket 钟抓"死连接"（短），progress 钟抓"无意义进展"（长）。
// 定标依据（_gap4root_scratch/probe_gateway.mjs 活体实证）：本网关思考期字节 ~50ms 一发、maxChunkGap≈2.3s，
// 故 5min 已是 >100x 余量；reasoning 模型给更长 floor（hermes per-model floor，防极长思考/网关缓冲误判）。
// 真死（无字节＋无进展超 floor）仍掐，闸不减；活祖先有子树/pi.live 进展时不判死（保既有子树保护语义）。
export const SOCKET_IDLE_MS = 5 * 60 * 1000; // 300_000 非 reasoning 模型
export const SOCKET_IDLE_REASONING_MS = 10 * 60 * 1000; // 600_000 reasoning 模型（qwen-max thinking 等）
const socketIdleFloor = (act) => (act?.reasoningModel ? SOCKET_IDLE_REASONING_MS : SOCKET_IDLE_MS);

/** 段产物登记：run 级回执与阶段账（文件契约仍落盘）——非疑点黑板（那是 project_profile/hypothesis_ledger.jsonl，归各 lane 契约的黑板工序） */
export const RunLedger = defineDoc({
  kind: "app.run-ledger",
  version: 1,
  scope: "conversation",
  history: "rewindable",
  fork: "initial",
  initial: () => ({ stages: [], receipts: [], deadlines: {} }),
});

const deadlineKey = (conversationId, requestId) => JSON.stringify([conversationId, requestId]);
// 只落定长指纹，不把增长中的 partial 文本复制进持久黑板。
const liveFingerprint = (value) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
const timeoutReason = (reason, firedBy) => `${reason ?? ""}${firedBy ? `（${firedBy === "idle-watchdog" ? "空闲看门狗掐断" : "硬超时掐断"}）` : ""}`;

// 墙钟先判到期再接纳进展，避免恢复后的首个快照把已过期请求救活；平手归硬期限。
// gap④ 根治：三期限取最早——hard / progress(idle) / socket-idle。socket 钟仅在自身模型请求在飞时评估，
// 且以 max(lastByteAt, lastProgressAt) 起算：整体进展（子树/pi.live/模型活动）任一活着即重置，保活祖先保护语义。
// sampleFresh＝本次有非基线的子树/pi.live 指纹变化（samples 在判到期之后才落 lastProgressAt，故 socket 钟须显式接纳，
// 否则活祖先会在子树进展落账前被自己的 hung socket 误掐）。idle 钟仍守"先判到期再接纳进展"原序，不动 resume 保护。
// 返回 {firedBy, clock}：clock 区分 socket-idle / progress-idle 落账诊断；hard-timeout 语义与平手归 hard 不变。
function expiredBy(b, now, act, sampleFresh = false) {
  if (b.firedBy) return { firedBy: b.firedBy };
  const idleAt = b.lastProgressAt + b.idleTimeoutMs;
  const socketBase = sampleFresh ? now : Math.max(act?.lastByteAt ?? 0, b.lastProgressAt);
  const socketAt = act && act.inFlight > 0 ? socketBase + socketIdleFloor(act) : Infinity;
  if (now < Math.min(b.deadlineAt, idleAt, socketAt)) return {};
  if (b.deadlineAt <= Math.min(idleAt, socketAt)) return { firedBy: "hard-timeout" };
  return socketAt < idleAt ? { firedBy: "idle-watchdog", clock: "socket-idle" } : { firedBy: "idle-watchdog", clock: "progress-idle" };
}

// conversation→sessionId 反查（ProviderDoc 每会话持久、sessionId 稳定）：缓存避免每帧重复读文档。
// tx.doc 缺失时按 initial() 建——与 vendor ensureProviderSessionId 同语义，后续模型请求复用同一 sessionId。
// 读不到信号回落旧判活（仅 pi.live）——保守方向：宁可少救不误放真死。
async function modelActivityFor(tx, run, conversationId) {
  try {
    const cache = (run._providerSessionIds ??= new Map());
    let sid = cache.get(conversationId);
    if (sid === undefined) {
      sid = (await tx.doc(ProviderDoc, conversationId)).sessionId;
      cache.set(conversationId, sid);
    }
    return sid ? modelActivitySnapshot(sid) : undefined;
  } catch { return undefined; }
}

async function deadlineTx(tx, run, identity, { now = Date.now(), samples = {}, baseline = false, evaluate = true } = {}) {
  const ledger = await tx.doc(RunLedger, run.root.id);
  const key = deadlineKey(identity.conversationId, identity.requestId);
  ledger.deadlines ??= {};
  const budgets = ledger.deadlines;
  budgets[key] ??= { ...identity, liveFps: {} };
  // 赋值表达式返回未跟踪的右值，后续修改必须重取 tx.doc 草稿，首次已过期时也要原子落盘。
  const b = budgets[key];
  // gap④ 根治：模型有意义流式活动（thinking/text/toolcall 增量、reasoning_tokens 增长）也算进展——
  // pi.live 停更不再是唯一判死依据（vendor content 空不提交 partial 的长思考期由此保活）。
  // 活动是真实墙钟时间戳（非伪造 now）且只来自本进程在飞流：真闲置请求不会被救活，resume 后内存态空→回落持久预算。
  // 故可在判到期之前接纳（与 samples 的"先判到期再接纳"基线语义不冲突——samples 防的是恢复后首快照赠时）。
  let act;
  if (evaluate && !b.settled && !b.firedBy) {
    act = await modelActivityFor(tx, run, identity.conversationId);
    if (act && act.lastMeaningfulAt > b.lastProgressAt) b.lastProgressAt = act.lastMeaningfulAt;
  }
  // 本次 incoming samples 是否含非基线的真实指纹变化（子树/pi.live 进展）——供 socket 钟在落账前接纳，保活祖先。
  let sampleFresh = false;
  if (!baseline) for (const [id, fp] of Object.entries(samples)) { const old = b.liveFps?.[id]; if (old !== undefined && old !== fp) { sampleFresh = true; break; } }
  let newlyFired = false;
  const verdict = b.settled || !evaluate ? { firedBy: b.firedBy } : expiredBy(b, now, act, sampleFresh);
  if (verdict.firedBy && !b.firedBy) {
    b.firedBy = verdict.firedBy;
    b.firedAt = now;
    if (verdict.clock) b.idleClock = verdict.clock; // 诊断：哪只钟触发（socket-idle / progress-idle）
    newlyFired = true; // tx.doc 的同一事务把首次触发锁定，abort 必须在提交完成之后。
  }
  if (!b.firedBy && !b.settled) {
    const fps = b.liveFps ??= {};
    for (const [id, fp] of Object.entries(samples)) {
      if (!baseline && fps[id] !== undefined && fps[id] !== fp) b.lastProgressAt = Math.max(b.lastProgressAt, now);
      fps[id] = fp; // 新 watch/新发现子会话只建立基线，不赠送空闲时间。
    }
  }
  return { budget: JSON.parse(JSON.stringify(b)), newlyFired };
}

async function updateDeadline(run, identity, options) {
  return run.root.commit((tx) => deadlineTx(tx, run, identity, options), run.ctx);
}

// 本卡的常驻资源集中登记；先置 stopped，再等待扫描/订阅创建落定，防 finally 后重新挂回 watch。
function deadlineScope(run) {
  const scopes = run._deadlineScopes ??= new Set();
  const scope = {
    stopped: !!run._closed, timers: new Set(), watches: new Set(), pending: new Set(),
    track(promise) {
      const p = Promise.resolve(promise);
      scope.pending.add(p);
      p.then(() => scope.pending.delete(p), () => scope.pending.delete(p));
      return p;
    },
    timer(handle) { if (scope.stopped) { clearTimeout(handle); clearInterval(handle); } else scope.timers.add(handle); handle.unref?.(); return handle; },
    async watch(id, listener) {
      if (scope.stopped) return;
      const w = await run.harness.watchDoc(LiveDoc, id, run.ctx);
      if (!w) return;
      if (scope.stopped) { await w.stop(); return; }
      scope.watches.add(w);
      // CommittedWatch 的初值在 value，start 只递送后续帧；不能把首个真实更新当初值吞掉。
      await listener(w.value, true);
      if (scope.stopped) return;
      w.start((value) => {
        if (scope.stopped) return;
        return scope.track(listener(value, false)).catch((e) => console.error(`[host] 期限观测失败: ${String(e?.message ?? e).slice(0, 200)}`));
      });
      return w;
    },
    async stop() {
      if (scope.closing) return scope.closing;
      scope.stopped = true;
      scope.closing = (async () => {
        for (const h of scope.timers) { clearTimeout(h); clearInterval(h); }
        scope.timers.clear();
        for (const w of scope.watches) await w.stop().catch(() => {});
        scope.watches.clear();
        await Promise.allSettled([...scope.pending]);
        scopes.delete(scope);
      })();
      return scope.closing;
    },
  };
  scopes.add(scope);
  return scope;
}

// 同会话排队输入若有自身未落定预算，就是另一条请求，由它自己的期限管；无预算的才随本请求范围撤销。
const ownBudget = (deadlines, submission) => {
  const b = submission.requestId === undefined ? undefined : deadlines?.[deadlineKey(submission.conversationId, submission.requestId)];
  return !!b && !b.settled;
};

// abortTask、模型故障结束 run 都不跑边界，留下的独立排队请求要等下一次提交才落位；补一条模型不可见的 write 触发最终边界。
// 只在排队的全是自有预算请求时补：属于被掐请求范围的残留输入须由清扫撤掉，不能借边界跑起来。
async function placeStranded(run, conv, rid, context) {
  if (run._closed || (await run.harness.snapshot(LiveDoc, conv.id, context))?.run) return;
  const submissions = (await run.harness.inspect(context)).submissions;
  const queued = submissions.filter((s) => s.type === "input" && s.status === "queued" && s.conversationId === conv.id);
  const deadlines = (await run.harness.snapshot(RunLedger, run.root.id, context))?.deadlines;
  if (!queued.length || !queued.every((s) => ownBudget(deadlines, s))) return;
  // 按待落位的那条排队请求取键：同一触发方可能先后两次遇到搁浅，按触发方取键第二次会被当重放吞掉。
  // 同键已有任何状态的提交就接链换键：排队的会随 run 一起搁浅，已在工具检查点落定的不起后续输入，同键重提都只会被去重吞掉。
  // inspect 只列 queued/placed，须按键直查；并发方读到同一状态仍算出同一键，多出的空 write 无害。
  const requestId = await run.root.commit(async (tx) => {
    let key = `requeue:${queued[0].id}`;
    for (let s; (s = await tx.submissionByRequest(conv.id, key));) key = `${key}:${s.id}`;
    return key;
  }, context);
  if (run._closed) return;
  await conv.submit({ type: "write", requestId, entry: { kind: "audit.requeue", data: { after: rid }, model: [] } }, context);
}

// 掐断已生效后，请求已落定，调用方的再检查直接收尾不会回来补位；清扫与补位只能就地有限重试。
async function sweepAndPlace(run, conv, rid, taskId, context) {
  for (let attempt = 0; ; attempt++) {
    try {
      // 预算先于 submit 落盘，所以先列队列再读预算：列表里每条独立请求的预算都已可见。
      const queued = (await run.harness.inspect(context)).submissions.filter((s) => s.type === "input" && s.status === "queued" && s.conversationId === conv.id);
      const deadlines = (await run.harness.snapshot(RunLedger, run.root.id, context))?.deadlines;
      for (const s of queued) if (!ownBudget(deadlines, s)) await run.harness.abortSubmission(s.id, context, conv.id);
      // 标记即返回会让 program poll 在工具排空前空转；与 conv.abort 一样等本 generation 及其子工作落定。
      await run.harness.waitForTask(taskId, context);
      await placeStranded(run, conv, rid, context);
      return;
    } catch (e) {
      if (attempt >= 2 || run._closed) throw e;
      await sleep(50 * (attempt + 1));
    }
  }
}

async function abortDeadline(run, conv, identity, checked, context = run.ctx) {
  if (!checked.budget.firedBy || checked.budget.settled || run._closed || conv.id === run.root.id) return;
  const key = deadlineKey(identity.conversationId, identity.requestId);
  const aborts = run._deadlineAborts ??= new Map();
  if (aborts.has(key)) return aborts.get(key);
  const p = (async () => {
    let logged = false;
    const log = () => { if (logged) return; logged = true; if (checked.newlyFired) console.error(`[host] ${identity.agentName ?? "?"}(${identity.requestId}) ${checked.budget.firedBy === "idle-watchdog" ? `空闲看门狗触发：${checked.budget.idleClock === "socket-idle" ? "模型 socket 无字节（死连接）" : "pi.live 停更且无模型活动"}` : "硬超时"}，abort 会话 ${conv.id}`); };
    if (identity.requestId.startsWith("resume-task:")) {
      log();
      await run.harness.abortTask(identity.requestId.slice("resume-task:".length), context);
      return;
    }
    // 只掐本 request 所在的 generation：输入落定或交接时旧 task 同一提交内终结，abortTask 碰不到后续请求。
    for (let attempt = 0; attempt < 64; attempt++) {
      if (run._closed) return;
      const submission = (await run.harness.inspect(context)).submissions.find((s) => s.type === "input" && s.conversationId === conv.id && s.requestId === identity.requestId);
      // 上一轮可能 abort 成功后在补位前失败，重试走到这里时仍要补位。
      if (!submission) return placeStranded(run, conv, identity.requestId, context);
      if (submission.status === "queued") {
        const result = await run.harness.abortSubmission(submission.id, context, conv.id);
        if (result !== "already_placed") return;
        continue;
      }
      // 读失败直接抛，交下一轮期限检查重试；吞掉会在同一刻空转满 64 次。
      const live = (await run.harness.snapshot(LiveDoc, conv.id, context))?.run;
      if (!live?.inputs?.includes(submission.id)) { await sleep(Math.min(10 * (attempt + 1), 200)); continue; }
      log();
      if (await run.harness.abortTask(live.taskId, context) !== "marked") continue;
      await sweepAndPlace(run, conv, identity.requestId, live.taskId, context);
      return;
    }
    throw new Error(`期限取消未能锁定 ${identity.requestId} 的 generation`);
  })();
  aborts.set(key, p);
  // 失败可再检查重试，首次归因仍由持久文档锁定。
  p.catch(() => { if (aborts.get(key) === p) aborts.delete(key); });
  return p;
}

async function finishDeadline(run, identity) {
  let budget;
  await run.root.commit(async (tx) => {
    const b = (await tx.doc(RunLedger, run.root.id)).deadlines?.[deadlineKey(identity.conversationId, identity.requestId)];
    if (b) { b.settled = true; budget = JSON.parse(JSON.stringify(b)); }
  }, run.ctx);
  run._deadlineAborts?.delete(deadlineKey(identity.conversationId, identity.requestId));
  return budget;
}

export async function openRun(runDir, { cwd = process.cwd(), readOnly = false, _storageRetried = false, models: modelsOverride, mcp = true, control, _harnessOpen, extraWriteRoots = [] } = {}) {
  // C04：控制身份形状校验——可写打开的 control 必须 {holder, generation≥1}；readOnly 纯查询不得携带控制身份
  if (readOnly && control) throw new Error("[control] openRun 拒绝：readOnly（纯查询）入口不得携带控制身份（C04）");
  if (control !== undefined && (!control || typeof control.holder !== "string" || !control.holder.trim() || !Number.isSafeInteger(control.generation) || control.generation < 1))
    throw new Error("[control] openRun 拒绝：control 选项须为 {holder: 非空字符串, generation: ≥1 整数}（C04）");
  mkdirSync(runDir, { recursive: true });
  // 规则快照在执行入口 fail-closed：先 ensure（缺则建）再 verify，不过即拒开。
  // 一次性迁移语义：无快照的旧 run 首次经本路径打开即补建快照，之后的 resume 与派单都只读这份。
  // readOnly 纯查询完全跳过——查询面零执行承诺，不落任何文件；且此处先于 mcp/harness 开启，拒开无资源要收。
  if (!readOnly) {
    const bundle = await ensureRulesBundle(runDir);
    if (!bundle.ok) throw new Error(`[rules] openRun 拒绝：规则快照不可用——${bundle.reason ?? "ensureRulesBundle 未给出原因"}`);
    const verdict = await verifyRulesBundle(runDir);
    if (!verdict.ok) throw new Error(`[rules] openRun 拒绝：规则快照校验不通过——${(verdict.mismatches ?? []).slice(0, 5).join("; ") || "verifyRulesBundle 未给出明细"}`);
  }
  const models = trackModelActivity(modelsOverride ?? loadProviderModels()); // models 可注入：真 harness 自测用 faux provider（tests/program-task-test.mjs）；trackModelActivity 挂判活追踪（gap④ 根治，faux/自定义 provider 同口径）
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(Subagent);   // 工具声明来源是 registry（CodingTools 从已装配扩展渲染声明段）——不 install 模型就看不到 subagent（冒烟实证）。会话级是否可用仍由 dispatch 按 agent 控制：只有 verifier 的 tools 名单含它，filterTools 按名过滤，其余 agent 拿不到。
  // 过程闸：write/edit/bash 调用时禁写/禁读拦截（fail-closed），复核岗写白名单按派发抬头识别；
  // C04：挂 run 级最终路径策略——write/edit/read 的路径参数过 authorizeFinalPath（真实落点裁决），
  // 写收敛至项目根、宿主权威账（control.json/停止短锁/人工授权账）canonical 级禁读写。
  registry.install(makePathGuard(undefined, { finalPath: makeRunPathPolicy({ projectRoot: resolve(cwd), runDir, extraWriteRoots }), runDir }));
  const gr = makeGuardrails({ runDir }); // 护栏扩展（2026-11-13）：工具响应超限落盘/重复动作检测/预算分账遥测/回执强契约——pi-durable 钩子承载，全岗会话生效
  registry.install(gr.guardrails);
  registry.install(makeAuditTools({ cwd: resolve(cwd) }));  // 审计工具原生包装（replay:safe，schema/结构化输出/usage 落点；verifier_gate 按本轮项目根绑定工作区，评审 N1）
  // durable 派发任务（cluster.program）：S3 程序执行单元——dispatch/poll/retry 三相、sleepUntil 持久等待、
  // 看门狗状态进 checkpoint。闭包经 runRef 取 run（registry 装配早于 run 对象就位，相位执行时 run 已齐）。
  const runRef = { current: null };
  const programTask = makeProgramTask(runRef);
  registry.install(defineExtension({ name: "audit-program-task", tasks: [programTask, DispatchTask] })); // DispatchTask 一并注册：锚任务的 anchor 相位才真正可跑（缺定义会被调度器标 blocked）
  // jupyter-mcp server 随 run 生命周期启停（openRun 启动 / 句柄 close 回收 / 进程 exit 兜底 SIGKILL）。
  // 连接失败（server exe 缺失、mcp.json 缺条目）直接 throw——Jupyter 通道 fail-closed，不允许静默降级成假可用。
  // 例外：readOnly（纯查询入口，1.0.0 P1 flow-v2 C01——查询不得拉起执行面：不启 jupyter、
  // 不 resume 续跑、不补挂超时；jupyter 工具不装配，因为 readOnly 模式下根本不发生 dispatch）。
  // mcp:false 仅供自测（真 harness + faux 模型，不起 jupyter 子进程）。
  const mcpJupyter = (readOnly || mcp === false) ? { close: async () => {} } : await connectJupyterMcp();
  // 连接防线：从这里到 return 之间任何一步抛错，都先收掉 mcp 子进程再抛（否则进程泄漏、下次启动残留句柄）
  const fail = async (e) => { await Promise.resolve(mcpJupyter.close?.()).catch(() => {}); throw e; };
  // handoff 工具（contact_supervisor / jupyter）install 进 registry——执行面实际跑的就是这里的实例：
  // pi-durable 的 agent.tools 只存名字、按名回 registry 取，NATIVE_AUDIT_TOOLS 按 agent 构造的实例只起名单过滤作用。
  // 故 contact_supervisor 不绑死发信人，执行时从调用会话的派发抬头取。
  // readOnly 下跳过：jupyter 工具绑定 mcpJupyter stub，装了也是假声明（C01 查询面零执行承诺）。
  if (!readOnly) registry.install(defineExtension({ name: "handoff-tools", tools: [makeJupyterTool(mcpJupyter, { runDir }), makeContactSupervisorTool(runDir), makeJsonWriteTool({ runDir, cwd: resolve(cwd) })] }));
  // 只读工具面同理：不进 registry 就永远到不了 agent 手里；read_parsed/ae_query 纯读无岗位差异，render 的写白名单按调用方岗位在执行时核对
  registry.install(defineExtension({ name: "read-tools", tools: [...makeReadTools({ cwd: resolve(cwd) }), makeRenderPdfPageTool({ cwd: resolve(cwd) })] }));
  // C06：Harness.open 经 _harnessOpen 可注入（测试故障注入：首开失败/次开成功）；realOpen 作第 4 参供钩内回退真实现
  const realOpen = (storage, opts, context) => Harness.open(storage, opts, context);
  const harnessOpen = _harnessOpen ? (s, o, c) => _harnessOpen(s, o, c, realOpen) : realOpen;
  let harness;
  const storage = await openNodeSqliteStorage(join(runDir, "session.sqlite")); // C06：句柄持有在 openRun 本地，失败路径显式关闭（Windows 文件锁实案）
  try {
    harness = await harnessOpen(storage, {
    models,
    registry,
    env: () => new NodeExecutionEnv({ cwd: resolve(cwd) }),
    settings: {
      // 流首包超时（多次宿主死亡、一次并行会话挂死 37 分钟的实测记录）：
      // 该取值只覆盖"等响应头"阶段——openai SDK 拿到响应头即 clearTimeout，流中途断流不在保护内；
      // 中流挂死由 dispatch 侧空闲看门狗兜底（pi.live 停更即掐，见 awaitSubmission）。
      stream: { timeoutMs: 300_000 },
      retry: { maxRetries: 3 },
      // 压缩策略上调（注意：pi-durable 只有 harness 级统一策略，无法按会话单独覆盖）。
      // 取值对齐主力模型 qwen-max 档——干活 agent 与 host/root 任务默认都是 default/qwen-max：
      // 阻塞线 = 256k - 64k = 192k；后台压缩从 160k 起跑（显式设 backgroundTokens=32768，数值同框架默认）；
      // 最近 32k 原文保留。
      // 为什么 reserve 从旧值 16384 翻倍到 64000：旧值下摘要输出上限只有约 0.8×16384≈13k，长会话根本写不完
      // 总结（曾出现一组 verifier 全灭于 "Summarization hit the token limit"）；翻倍后上限约 0.8×64000=51200
      // （仍会被 model.maxTokens 封顶）。
      compaction: { reserveTokens: 64_000, keepRecentTokens: 32_000, backgroundTokens: 32_768 },
      // 文档缓存驱逐窗放宽到 8h（见上 DOCUMENT_RETENTION_MS）——治 pi.live 懒重载 PathError
      // （1.2.0 首现、1.3.0 该路径未变且上游仍无修复，见 patches/README.md）：
      // 流式 partial 不落库，pi.live 的内存态一旦跨过默认 10min 驱逐窗口被回收，再与持久化的 base "{}" 分叉，
      // delta planner 对 "{}" base 应用内存里的路径 op 就抛 PathError，整条会话 SessionFailed。
      // 取值理由：8h > 单段最长预算（audit-scientist 3h / S4 1.5h），一个长 run 内不触发驱逐、pi.live 内存态自洽。
      // 这不是根治：调 0 更糟（用完即逐，更频繁从 base 重建、加剧分叉面），调大只是降低概率，真正修复待上游。
      documentRetentionMs: DOCUMENT_RETENTION_MS,
    },
    // 让 pi-durable 的 report 显形：structuredOutput 违例（工具回执签发即校验，见 audit-tools.mjs 头注）、
    // hook/监听器抛错等"不使调用失败"的软错误都走 onReport 上报；不打印出来，这类问题官方修没修我们都无从察觉。
    onReport: (e) => console.error(`[host] pi-durable report: ${String(e?.message ?? e).slice(0, 300)}`),
    }, ctx);
  } catch (e) {
    // storage 自愈（1.0.0 试点两轮实跑踩坑）：进程被强杀后 WAL 半重放，重开报
    // "ID … already belongs"/"storage error"——checkpoint TRUNCATE 即恢复且数据零丢失。
    // 收掉本进程已拉的 mcp 子进程后递归重开一次；非 storage 错或已重试过则原样上抛。
    if (_storageRetried || !/already belongs|storage error/i.test(String(e?.message ?? e))) { await storage.closeDatabase?.().catch(() => {}); await fail(e); }
    else {
      await storage.closeDatabase?.().catch(() => {}); // 先关首句柄再放 walCheckpoint 另开连接（Windows 句柄锁实案）
      await Promise.resolve(mcpJupyter.close?.()).catch(() => {});
      await walCheckpoint(runDir);
      // C06：递归重开的返回就是完整 run——直接原样返回，选项（含 control）全量透传。
      // 旧实现把递归返回的 run 赋给 harness 继续装配（run 被当 Harness 用、control 被丢弃），形态不一致。
      return openRun(runDir, { cwd, readOnly, _storageRetried: true, models: modelsOverride, mcp, control, _harnessOpen, extraWriteRoots });
    }
  }
  // runRef 先就位再 resume：续跑回来的 program 任务相位随时可能开火，闭包不能拿到空 run
  runRef.current = { harness, runDir, cwd: resolve(cwd), ctx, mcpJupyter, readOnly, control: undefined, _compactionWatches: new Map(), _deadlineScopes: new Set(), _guardrails: gr };
  // root/资源登记先齐，再检查遗留期限及 resume，任务相位不能见到半装配的 run。
  const root = await harness.root(ctx, { agent: { model: parseModelRef(process.env.AUDIT_ROOT_MODEL ?? "default/qwen-max") } }).catch(fail);
  // 早期 run 目录里的 index.json 是历史遗物：本文件早就不读也不写它，权威状态只在 session.sqlite。
  // resume 孤儿任务补超时：dispatch-wait 路径的超时定时器随父进程一同死掉，harness.resume() 续跑起来的
  // 在飞子任务因此失去任何终止保护（挂死的子任务能无限跑）。openRun 后逐条补挂熔断（见 armResumeTimeouts）。
  // 控制权租约 control（1.0.0 P1 flow-v2）：pi-ctl bind 成功后挂上 {holder, generation}，
  // dispatch 前置断言唯一调度权（B01/G05）；旧 runner（flow-v1）不挂 → 断言不生效，行为不变。
  const run = Object.assign(runRef.current, {
    root, readOnly, programTask,
    // compaction 观测句柄按会话登记，close 时统一摘（watch 不摘会一直占着 pi.live 内存态）
    close: async () => {
      run._closed = true;
      await Promise.all([...run._deadlineScopes].map((s) => s.stop()));
      for (const w of run._compactionWatches.values()) { try { await w.stop(); } catch { /* 观测旁路不拦关闭 */ } }
      run._compactionWatches.clear();
      run._deadlineAborts?.clear();
      await mcpJupyter.close();
    },
  });
  // C04：控制身份在 resume 之前装配（可写打开不得先 resume 再挂 control）——核验失败不 resume 不放行；
  // 旧路径（pi-ctl 先 openRun 后挂 run.control）仍兼容，断言在 dispatch 前置生效，消费侧迁移归 C05/C06/C07。
  if (control) {
    const w = assertWriterIdentity({ holder: control.holder, generation: control.generation, runDir });
    if (!w.ok) { await run.close(); await fail(new Error(`[control] openRun 写者身份核验失败（resume 前）：${w.reason}`)); }
    run.control = { holder: control.holder, generation: control.generation };
    try { run.controlContext = createControlContext({ runDir, projectRoot: resolve(cwd), trustedCaller: control.holder }); }
    catch (e) { await run.close(); await fail(e); }
  }
  // viewer 不检查执行期限、不补 timer，也不启动调度。
  if (!readOnly) {
    try { await armResumeTimeouts(run); harness.resume(); }
    catch (e) { await run.close(); await fail(e); }
  }
  // C10 §14：usage 差分挂账钩子（最小侵入）——token 差分由 guardrails ③ afterResponse 落 budget-telemetry.jsonl；
  // 本钩子把六维事件账登记口挂到 run：模型之外的 tool/office/wait/retry/human_review 由执行方显式登记，各维分账不混。
  run.recordTelemetry = (event) => recordTelemetry(event, { runDir });
  return run;
}

/** WAL checkpoint 自愈（node:sqlite 内建，无外部依赖）：pi-durable 内存重放与 WAL 半重放
 *  冲突时报 "already belongs"，TRUNCATE 归并即恢复（试点两轮实证：checkpoint
 *  后 integrity ok、账实对平、数据零丢失）。失败仅告警——重开仍会抛错，不静默。 */
async function walCheckpoint(runDir) {
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(runDir, "session.sqlite"));
    try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); }
    finally { db.close(); }
    console.error("[host] storage 自愈：WAL checkpoint 完成，重开 run");
  } catch (e) {
    console.error(`[host] storage 自愈失败：${String(e?.message ?? e).slice(0, 200)}`);
  }
}

/** 解析某个任务该用的超时时限：从任务所在会话的 instructions 头 `[agent: NAME | dispatch: rid]`
 *  反解出 agent 名，读其契约 timeoutMs；头缺失、会话已回收或该 agent 无契约时限时用 fallback。
 *  startedAt 有值（pi-durable ≥1.1.0 打点）→ 调用方只算剩余额度；无值 → 按全量时限。 */
async function taskTimeoutMs(run, rec, fallback) {
  try {
    const conv = await run.harness.conversation(rec.conversationId, run.ctx);
    const agent = await conv.agent(run.ctx);
    const m = /^\[agent:\s*([^|]+?)\s*\|/.exec(agent?.instructions ?? "");
    if (m) {
      const spec = loadAgentsForRun(run.runDir)[m[1]];
      if (spec?.timeoutMs) return { timeoutMs: spec.timeoutMs, agent: m[1] };
    }
  } catch { /* 会话不可读 → 兜底 */ }
  return { timeoutMs: fallback, agent: null };
}

/** 恢复前核对所有普通请求的持久预算，旧任务按 startedAt + 角色预算兼容。
 *  placed 熔断会话，queued 只撤自身 input；全部过期范围预标完才允许 API 启用全局调度。
 *  root 与 background ownership 子树不补普通熔断；活祖先只替代没有自身预算的旧 idle 探活。
 *  真正熔断前再核请求是否在飞，资源归 run.close 管理。 */
export async function armResumeTimeouts(run, { now = Date.now(), timeoutMs = 3_600_000 } = {}) {
  if (run.readOnly || run._closed) return [];
  const scope = deadlineScope(run);
  try {
    return await scope.track((async () => {
      const ins = await run.harness.inspect(run.ctx);
      const persisted = await run.harness.snapshot(RunLedger, run.root.id, run.ctx);
      const reader = { commit: (fn, context) => run.root.commit(fn, context), snapshot: (doc, id, context) => run.harness.snapshot(doc, id, context) };
      const candidates = [];
      const armed = [];
      const seen = new Set();
      const ordinaryTasks = new Set();
      const ordinaryConversations = new Set();
      await run.root.commit(async (tx) => {
        for (const t of ins.tasks) if (!await hasBackgroundOwner(tx, { taskId: t.record.id })) ordinaryTasks.add(t.record.id);
        for (const s of ins.submissions ?? []) if (!await hasBackgroundOwner(tx, { conversationId: s.conversationId })) ordinaryConversations.add(s.conversationId);
      }, run.ctx);
      // 排队 input 尚无 generation task，不能从 placed 或 tasks 反推它的独立期限。
      for (const submissionRec of ins.submissions ?? []) {
        if (scope.stopped) break;
        if (submissionRec.type !== "input" || submissionRec.conversationId === run.root.id || !ordinaryConversations.has(submissionRec.conversationId)) continue;
        const key = deadlineKey(submissionRec.conversationId, submissionRec.requestId);
        const identity = persisted?.deadlines?.[key];
        if (!identity || identity.settled) continue;
        const conv = await run.harness.conversation(submissionRec.conversationId, run.ctx);
        if (!conv) continue;
        seen.add(key);
        const rec = ins.tasks.find((t) => ordinaryTasks.has(t.record.id) && t.record.conversationId === conv.id)?.record;
        const descendants = await subtreeIds(reader, conv.id, run.ctx, true);
        candidates.push({ rec, identity, conv, submissionRec, descendants, protected: true });
      }
      for (const t of ins.tasks) {
        if (scope.stopped) break;
        const rec = t.record;
        if (t.state.kind === "blocked" || !ordinaryTasks.has(rec.id) || rec.conversationId === run.root.id) continue;
        const submissionRec = ins.submissions?.find((s) => s.type === "input" && s.conversationId === rec.conversationId && s.status === "placed");
        // program 本体挂在 root，但预算属于其子会话请求；旧库只有 checkpoint 时也不能被角色兜底覆盖。
        const program = ins.tasks.find((x) => x.record.kind === "audit.program" && x.record.state?.checkpoint?.conversationId === rec.conversationId && (!submissionRec?.requestId || x.record.state.checkpoint.requestId === submissionRec.requestId));
        const cp = program?.record.state.checkpoint ?? t.state.checkpoint ?? rec.state?.checkpoint;
        const requestId = submissionRec?.requestId ?? cp?.requestId ?? `resume-task:${rec.id}`;
        const key = deadlineKey(rec.conversationId, requestId);
        if (seen.has(key)) continue;
        seen.add(key);
        const { timeoutMs: taskMs, agent } = await taskTimeoutMs(run, rec, timeoutMs);
        const base = typeof rec.startedAt === "number" ? rec.startedAt : now;
        const identity = { conversationId: rec.conversationId, requestId, agentName: program?.record.input.agent ?? agent ?? "?", startedAt: cp?.startedAt ?? base, deadlineAt: cp?.deadlineAt ?? base + taskMs, lastProgressAt: cp?.lastProgressAt ?? cp?.lastChangeAt ?? base, idleTimeoutMs: program?.record.input.idleTimeoutMs ?? loadAgentsForRun(run.runDir)[agent]?.idleTimeoutMs ?? IDLE_TIMEOUT_MS, ...(cp?.fired ? { firedBy: cp.fired } : {}) };
        const conv = await run.harness.conversation(rec.conversationId, run.ctx);
        if (!conv || scope.stopped) continue;
        const descendants = await subtreeIds(reader, conv.id, run.ctx, true);
        const ancestorBudget = persisted?.deadlines?.[key];
        candidates.push({ rec, identity, conv, submissionRec, descendants, protected: !!program || (!!ancestorBudget && !ancestorBudget.settled) });
      }
      const selected = candidates;
      for (const candidate of selected) {
        if (scope.stopped) return armed;
        // 活祖先只消除旧 idle 兜底；把它推至 hard 平手，旧 hard 本身仍须检查与监控。
        if (!candidate.protected && candidates.some((ancestor) => ancestor !== candidate && ancestor.protected && ancestor.descendants.includes(candidate.conv.id))) {
          candidate.identity.idleTimeoutMs = Math.max(candidate.identity.deadlineAt - candidate.identity.lastProgressAt, 0);
        }
        candidate.checked = await updateDeadline(run, candidate.identity);
      }
      // Conversation.abort 会启用全局调度，恢复前先用不启调度的 API 标完全部过期范围。
      for (const candidate of selected) {
        if (scope.stopped) return armed;
        if (!candidate.checked.budget.firedBy || candidate.checked.budget.settled) continue;
        if (candidate.submissionRec?.status === "queued") {
          await run.harness.abortSubmission(candidate.submissionRec.id, run.ctx, candidate.conv.id);
          continue;
        }
        const ids = new Set([candidate.conv.id, ...candidate.descendants]);
        for (const submission of ins.submissions ?? []) {
          if (submission.type !== "input" || submission.status !== "queued" || !ids.has(submission.conversationId)) continue;
          if (submission.conversationId === candidate.conv.id && ownBudget(persisted?.deadlines, submission)) continue;
          await run.harness.abortSubmission(submission.id, run.ctx);
        }
        for (const task of ins.tasks) {
          if (ordinaryTasks.has(task.record.id) && ids.has(task.record.conversationId)) await run.harness.abortTask(task.record.id, run.ctx);
        }
      }
      for (const { rec, identity, conv, submissionRec, checked } of selected) {
        if (scope.stopped) break;
        const requestId = identity.requestId;
        const agent = identity.agentName;
        const submission = submissionRec ? await run.harness.submission(submissionRec.id, run.ctx) : undefined;
        const active = async () => {
          if (submission) { const s = await submission.status(run.ctx); return s.status === "placed" || s.status === "queued"; }
          return (await run.harness.inspect(run.ctx)).tasks.some((x) => x.record.id === rec.id);
        };
        let settledWork;
        const onSettled = () => settledWork ??= (async () => {
          if (!submission) { if (requestId.startsWith("resume-task:")) run._deadlineAborts?.delete(deadlineKey(conv.id, requestId)); return; }
          const s = await submission.status(run.ctx);
          if (s.status !== "done" && s.status !== "unanswered") return;
          const b = await finishDeadline(run, identity);
          if (s.status === "unanswered" && b?.firedBy) await recordDispatchFault(run, { agentName: b.agentName, rid: requestId, conversationId: conv.id, cls: classifyFault(s.reason, s.detail), reason: timeoutReason(s.reason, b.firedBy), detail: s.detail, firedBy: b.firedBy });
        })();
        const heal = submission && (async () => { if ((await submission.status(run.ctx)).status === "queued") await placeStranded(run, conv, requestId, run.ctx); });
        const monitor = await monitorDeadline(run, conv, identity, active, onSettled, checked, heal);
        if (scope.stopped) await monitor.scope.stop();
        armed.push({ taskId: rec?.id, remain: Math.max(monitor.budget.deadlineAt - now, 0), agent });
      }
      return armed;
    })());
  } finally { await scope.stop(); }
}

/** 派发会话：每次派发一个独立 conversation——上下文彻底隔离（fresh 纪律：
 *  agent 看不到本次派发以外的任何历史，锚定/前见污染/跨段泄漏这类问题从结构上消失）。
 *  崩溃重放走官方 subagent 模式：每次派发先建一个锚任务（ownerTaskId 可查）挂住本派发的 conversation，
 *  重启用 scanConversations({ownerTaskId}) 找回；submit 的 requestId 是 exactly-once，重试必取回同一 submission。
 *  同一 rid 的并发派发经 dispatchLocks 串行化——教训来自早期一次"同 agent 竞态双执行"事故，
 *  故锁粒度从"每 agent"收紧到"每 rid"（不同 rid 之间仍可并行）。 */
/** 派发锚任务：本体立即完成的持久任务，唯一职责是给派发 conversation 一个可查找的
 *  ownerTaskId（框架要求 task 所有权引用的任务必须存在；顺带让"一次派发"成为可审计的持久实体） */
export const DispatchTask = defineTask({
  name: "audit.dispatch",
  version: 1,
  initial: () => ({ phase: "anchor" }),
  phases: {
    anchor: async (task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { rid: task.input.rid } } }), context);
    },
  },
});

const dispatchLocks = new Map();
export async function dispatch(run, agentName, prompt, { requestId, timeoutMs, idleTimeoutMs } = {}) {
  const agents = loadAgentsForRun(run.runDir); // A4：派发读快照（模型/工具/预算与 instructions 同源同版）
  const spec = agents[agentName];
  if (!spec) throw new Error(`未知 agent: ${agentName}（可选: ${Object.keys(agents).join(", ")}）`);
  // flow-v2 控制权断言（B01 唯一调度 / G05 停止后拒派 / 租约过期拒派）：仅当 pi-ctl bind 挂了
  // run.control 才生效；旧 runner 不挂 → 零行为变化。fail-closed：读不了租约按拒绝处理。
  if (run.control) {
    const gate = assertCanDispatch(run.runDir, run.control.holder, { generation: run.control.generation }); // C04：代次随断言（旧代次拒派）
    if (!gate.ok) throw new Error(`[control] 派发拒绝：${gate.reason}`);
  }
  if (run.readOnly) throw new Error("[control] 派发拒绝：readOnly（纯查询）入口禁止派发（C01）");
  if (run._closed) throw new Error("[control] 派发拒绝：run 已关闭");
  const rid = requestId ?? `dispatch:${agentName}:${Date.now()}`;
  const weight = briefWeight(prompt, spec.contextWindow);
  recordBriefWeight(run.runDir, { requestId: rid, agent: agentName, ...weight });
  const overweight = briefWeightViolation(agentName, prompt, spec.contextWindow);
  if (overweight) {
    const existing = await inspectRequest(run, { requestId: rid });
    if (!["done", "running"].includes(existing.state)) throw Object.assign(new Error(overweight.reason), { code: overweight.code });
  }
  const prev = dispatchLocks.get(rid) ?? Promise.resolve();
  const next = prev.then(async () => {
    let settled = await dispatchUnsafe(run, agentName, spec, prompt, rid, timeoutMs, idleTimeoutMs);
    const backoff = run.retryBackoffMs ?? HOST_RETRY_BACKOFF_MS;
    for (let attempt = 0; attempt < backoff.length && !run._closed && settled.status !== "done" && isServiceFault(settled.reason, settled.detail); attempt++) {
      await sleep(backoff[attempt]);
      if (run._closed) break;
      try {
        settled = await dispatchContinue(run, settled.conversationId, agentName, continuePrompt(), { requestId: `${rid}:retry:${attempt + 1}`, timeoutMs, idleTimeoutMs });
      } catch (error) {
        if (!String(error?.message ?? "").startsWith("[control]")) throw error;
        break;
      }
    }
    return settled;
  });
  // 锁只持有到 next 落定即释放，防止长 run 下 dispatchLocks 无界增长
  const stored = next.catch(() => {});
  dispatchLocks.set(rid, stored);
  stored.finally(() => { if (dispatchLocks.get(rid) === stored) dispatchLocks.delete(rid); });
  return next;
}

/** 按 rid 找派发锚任务：以 storage 为权威（跨进程重启有效）。不查 index.json——它是人读旁路快照，
 *  不保证存在也不保证新，拿它做幂等判据会把“重跑”错误退化成“重派”。
 *  scanTasks 返回的 Page，续页字段是 `page.next`（形如 {items, next?}）。
 *  教训：早先实现误读了根本不存在的 page.hasMore/page.cursor，导致每轮只扫第一页 100 条；
 *  一旦锚任务超过 100 个，重跑就找不到旧会话，幂等续跑静默退化成重复派发（曾造成某条 lane 连续五次派发全灭）。 */
export async function findAnchor(run, rid) {
  let cursor = undefined;
  do {
    const page = await run.root.commit((tx) => tx.scanTasks({ kind: "audit.dispatch" }, 100, cursor), ctx);
    const hit = page.items.find((t) => t.input?.rid === rid);
    if (hit) return hit;
    cursor = page.next;
  } while (cursor);
  return undefined;
}

/** 弃用某 rid 的派发：撤掉其会话里排队的提交，掐断在跑的 generation 并等它落定。
 *  openRun 的 resume 会把上个进程没跑完的会话续起来；作废账上的旧任务前先停住它，旧会话才不会与新派发同时写同一文件。 */
export async function abandonRequest(run, rid, context = run.ctx) {
  const anchor = await findAnchor(run, rid);
  if (!anchor) return "none";
  const page = await run.root.commit((tx) => tx.scanConversations({ ownerTaskId: anchor.id }, 1), ctx);
  const convId = page.items[0]?.id;
  if (!convId) return "none";
  for (let attempt = 0; attempt < 64; attempt++) {
    const pending = (await run.harness.inspect(context)).submissions.filter((s) => s.conversationId === convId && ["queued", "placed"].includes(s.status));
    for (const s of pending) if (s.status === "queued") await run.harness.abortSubmission(s.id, context, convId);
    const live = (await run.harness.snapshot(LiveDoc, convId, context))?.run;
    if (live) {
      await run.harness.abortTask(live.taskId, context);
      await run.harness.waitForTask(live.taskId, context);
      continue;
    }
    if (!pending.length) return attempt ? "aborted" : "idle";
    // 已落位但 generation 尚未挂上 LiveDoc：稍候再看，不能当作已停。
    if (pending.some((s) => s.status === "placed")) await sleep(Math.min(10 * (attempt + 1), 200));
  }
  throw new Error(`未能停住 ${rid} 的旧会话（${convId}），不作废以免两处同时写`);
}

/** 观测 pi.live.compactionFailure 并落账到 RunLedger：compaction 失败自 pi-durable 1.2.0 起会保持可见
 *  （直到下次成功摘要），长 lane（如 audit-scientist 3h）的 compaction 一旦炸，就从"完全不可见"变成一条
 *  RunLedger receipt；与 dispatchUnsafe 里的 truncated 分类互补。
 *  独立成函数是为了自测能用假 run/假 conv 离线驱动。按 taskId 去重，复用 RunLedger 现有 append 路径，不新开存储。 */
export async function watchCompactionFailures(run, conv, { agentName, rid }) {
  const seen = (run._compactionSeen ??= new Set());
  const watches = (run._compactionWatches ??= new Map());
  const prev = watches.get(conv.id);
  if (prev) { watches.delete(conv.id); await prev.stop().catch(() => {}); }
  if (run._closed || run.readOnly) return;
  const scope = deadlineScope(run);
  watches.set(conv.id, scope);
  const watch = await scope.track(scope.watch(conv.id, async (value) => {
    try {
      const f = value?.compactionFailure;
      if (!f || seen.has(f.taskId)) return;
      seen.add(f.taskId);
      await run.root.commit(async (tx) => {
        (await tx.doc(RunLedger, run.root.id)).receipts.push({
          gate: "dispatch", stage: "compactionFailure", agent: agentName, requestId: rid,
          taskId: f.taskId, reason: f.reason, error: String(f.error).slice(0, 200), at: new Date().toISOString(),
        });
      }, run.ctx);
      console.warn(`[host] ${agentName}(${rid}) compaction 失败落账: reason=${f.reason} error=${String(f.error).slice(0, 120)}`);
    } catch (e) {
      // 观测旁路不阻塞主链（与 fanout 的观测口径一致）
      console.error(`[host] compactionFailure 落账失败（观测丢失，不影响派发）: ${String(e?.message ?? e).slice(0, 200)}`);
    }
  })).catch(async (e) => { watches.delete(conv.id); await scope.stop(); throw e; });
  return watch;
}

const SUBAGENT_AGENTS = new Set(["verifier", "audit-scientist", "business-analyst"]); // 深挖委派（官方示例 22）：verifier 回源重算 precedent；2026-10-24 提速裁定推广至两分析岗（疑点深挖派子会话，防主会话膨胀）

/** 派发会话的 agent 装配（两条创建路径共用）：模型/思考档/写白名单/defaultReads/原生工具。
 *  返回 pi-durable 的 AgentChange——宿主级 createConversation 与任务内 configure(tx,…) 吃同一份。 */
function agentConfigFor(run, agentName, spec, rid) {
  // defaultReads 不能无条件注入：项目外的绝对路径（如 Obsidian 经验库索引）带进 prompt，既泄漏路径
  // 又绕过 read 闸的口径。故只保留解析后落在项目根内的条目，项目外条目打印告警后丢弃。
  const inScopeReads = (spec.defaultReads ?? []).filter((r) => {
    const rr = resolve(run.cwd, r);
    const ok = rr === run.cwd || rr.startsWith(run.cwd + sep);
    if (!ok) console.log(`[host] ${agentName} defaultReads 丢弃项目外路径：${r}`);
    return ok;
  });
  const defaultReads = inScopeReads.length
    ? `\n\n## 必读档案（开局先读；只读存在的文件）\n${inScopeReads.map((r) => `- ${r}`).join("\n")}`
    : "";
  const nativeTools = NATIVE_AUDIT_TOOLS[agentName]?.(run) ?? [];
  // 契约 frontmatter 声明的 jupyter / contact_supervisor，经 TOOL_MAP 保名后不在 TOOL_OBJECTS（内置 read/write/edit/bash 四件）里，
  // 名单由 NATIVE_AUDIT_TOOLS 按岗提供（执行实例统一回 registry 解析，见 NATIVE_AUDIT_TOOLS 头注）。若某 agent 正文声明了该工具却不在本表名单 = 声明与名单脱节，点名告警而非静默丢弃。
  const nativeNames = new Set(nativeTools.map((t) => t.name));
  const orphanDecl = spec.tools.filter((t) => !TOOL_OBJECTS[t] && !nativeNames.has(t));
  if (orphanDecl.length) console.warn(`[host] ${agentName} 契约声明了未装配的工具：${orphanDecl.join(",")}（声明与装配脱节）`);
  return {
    model: spec.model,
    thinkingLevel: spec.thinkingLevel,
    extensions: { add: [...(SUBAGENT_AGENTS.has(agentName) ? [Subagent] : [])] }, // 写白名单不在这里叠加（扩展按名取 registry，会话级实例会被丢弃）——由 registry 的 PathGuard 按派发抬头识别岗位；Subagent 装配给 verifier/两分析岗——回源重算与疑点深挖派子会话，防主会话膨胀
    // 规则从冻结快照渲染；无 read 的岗位保留全文内联。
    instructions: `[agent: ${agentName} | dispatch: ${rid}]\n${spec.instructions}${defaultReads}${rulesInjectionFor(run.runDir, agentName, spec.tools.includes("read") && agentName !== "section-writer")}`,
    tools: [...spec.tools.map((t) => TOOL_OBJECTS[t]).filter(Boolean), ...nativeTools, ...(SUBAGENT_AGENTS.has(agentName) ? [subagentTool] : [])],
    cwd: run.cwd,
  };
}

/** 找或建某 rid 的派发会话（宿主级路径：dispatch/fanout 等进程内调用方用）；
 *  任务内路径不能调它（相位里调宿主级 commit/createConversation 会击穿存储写）——见 makeProgramTask。 */
async function ensureDispatchConversation(run, agentName, spec, rid) {
  // C06：找/建/装配收进同一 root.commit（向 S3 程序任务相位已有事务实现靠齐）——
  // 先 inspect 实际锚/会话状态：有锚有会话→复用；有锚无会话（建锚后崩溃窗口）→会话挂回同一锚；
  // 无锚→建锚+建会话+configure 同一事务。禁止发现空锚就永远另建新锚（保持 requestId↔会话一一对应）。
  let conversationId;
  await run.root.commit(async (tx) => {
    let anchorId;
    let cursor;
    do {
      const page = await tx.scanTasks({ kind: "audit.dispatch" }, 100, cursor);
      const hit = page.items.find((t) => t.input?.rid === rid);
      if (hit) {
        anchorId = hit.id;
        const convs = await tx.scanConversations({ ownerTaskId: anchorId }, 1);
        if (convs.items.length) { conversationId = convs.items[0].id; return; }
        break; // 有锚无会话（建锚后崩溃窗口）——会话挂回同一个锚，不开第二个
      }
      cursor = page.next;
    } while (cursor);
    anchorId ??= await tx.createTask(DispatchTask, { agent: agentName, rid }, { ownership: { kind: "conversation", conversationId: run.root.id } });
    const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchorId } });
    await configure(tx, child.id, agentConfigFor(run, agentName, spec, rid));
    conversationId = child.id;
  }, ctx);
  const conv = await run.harness.conversation(conversationId, ctx);
  // 挂 compactionFailure 观测：长 lane 的 compaction 一旦炸，落 RunLedger receipt（见 watchCompactionFailures）。
  // 放在找/建外——resume 复用旧会话时同样要挂，否则续跑后观测断链。
  await watchCompactionFailures(run, conv, { agentName, rid }).catch(() => {});
  return conv;
}

async function dispatchUnsafe(run, agentName, spec, prompt, rid, timeoutMs, idleTimeoutMs) {
  if (run._closed) throw new Error("[control] 派发拒绝：run 已关闭");
  const conv = await ensureDispatchConversation(run, agentName, spec, rid);
  // 回执强契约登记：提示词带"回执最后一行 JSON"的派发，缺尾行时护栏 onYield 强制续一次（不悄悄落空）
  if (run._guardrails && RECEIPT_ASK_RE.test(String(prompt))) run._guardrails.requireReceipt(conv.id);
  // gap④：空闲阈值优先取派发显式值，其次 agent 契约 idleTimeoutMs（长思考岗 generous），最后缺省 IDLE_TIMEOUT_MS。
  // 长思考期 content 为空 pi.live 不更新（vendor streamResponse 只在 content.length>0 提交 partial），叶会话无子树探活兜底，
  // 缺省 15min 会误掐底稿写手/复核（历史项目 rework DR-09ED43DC/DR-42AF7871 实案）——契约声明 generous 阈值防误掐。
  const identity = submissionBudget(conv, agentName, rid, timeoutMs ?? spec?.timeoutMs, idleTimeoutMs ?? spec?.idleTimeoutMs);
  try {
    await updateDeadline(run, identity, { evaluate: false }); // 提交之前落盘，submit 后崩溃也不能重新赠预算。
    if (run._closed) throw new Error("[control] 派发拒绝：run 已关闭");
    const submission = await conv.submit({ type: "input", content: prompt, requestId: rid }, ctx);
    return await awaitSubmission(run, conv, submission, identity);
  } finally { await stopCompactionWatch(run, conv.id); }
}

// ─── durable 派发任务（audit.program）：S3 程序的执行单元 ─────────────────
// 设计来源：pi-durable 官方示例 24-child-tasks（子任务 + on/policy 等待）与 23-subagent-background
// （requestId exactly-once、重启后续跑）。三相状态机：dispatch（建会话+提交）→ poll（sleepUntil 持久轮询，
// 不占 invocation，进程崩溃重开后睡眠自己醒来）→ retry（sleepUntil 持久退避后回 dispatch 发续跑提示）。
// 期限与首次归因（startedAt/deadlineAt/lastProgressAt/fired）进 checkpoint，真实进展指纹进 RunLedger。
// 与普通提交共用墙钟判定，恢复时必须先判到期再读当前快照。

/** 续跑提示：abort 后部分产出已留在会话 transcript（引擎 convertPartial 实证），中间文件也在盘上——
 *  明确告知 agent 从断点继续，是从"从零重做"省出整轮工时的关键一句。 */
export const continuePrompt = () => [
  "【断点续跑】上一轮执行被中断（超时或网关波动）。本会话里你已产出的中间内容与项目目录下的中间文件仍然有效。",
  "请先盘点已完成的步骤与产物，从断点继续完成本程序核查，不要从头重做已完成的部分；全部纪律与回执协议照旧，完成后输出最后一行 JSON 回执。",
].join("\n");

// 瞬时故障原地重试：限流/超时/看门狗掐断/网关闪断续跑重试，确定性故障（truncated、机读闸、业务报错）不停留。
export const MAX_TRANSIENT_RETRIES = 2;
export const RETRY_BACKOFF_MS = [30_000, 120_000];
const TRANSIENT_CLASSES = new Set(["rate-limit", "timeout", "abort", "unanswered", "connection"]);
export const HOST_RETRY_BACKOFF_MS = [60_000, 300_000, 900_000, 1_800_000, 3_600_000, 7_200_000];
// reason 只剩 "faulted" 时看 detail：连接重置/网关 5xx/fetch 失败都算瞬时
const TRANSIENT_DETAIL = /429|rate\s?limit|too many requests|timeout|timed?\s?out|econnreset|etimedout|econnrefused|socket|fetch failed|terminated|502|503|504|bad gateway|网关|限流/i;
export const isTransientFault = (s) => {
  if (!s || s.status === "done" || s.status === "truncated") return false;
  return TRANSIENT_CLASSES.has(classifyFault(s.reason, s.detail)) || TRANSIENT_DETAIL.test(`${s.reason ?? ""} ${s.detail ?? ""}`);
};

/** 故障回执落 RunLedger（tx 变体：任务相位里用 runtime.commit 调它；宿主路径用 recordDispatchFault） */
async function recordDispatchFaultTx(tx, run, { agentName, rid, cls, reason, detail, firedBy, conversationId }) {
  const ledger = await tx.doc(RunLedger, run.root.id);
  const b = conversationId !== undefined ? ledger.deadlines?.[deadlineKey(conversationId, rid)] : undefined;
  if (firedBy && b) {
    if (b.faultRecorded) return; // resume 熔断与重新取回 submission 可能同时收尸，同一掐断只签一条回执。
    b.faultRecorded = true;
  }
  ledger.receipts.push({ gate: "dispatch", agent: agentName, requestId: rid, mode: "fault", class: cls, reason: String(reason ?? "").slice(0, 200), ...(detail ? { detail: String(detail).slice(0, 300) } : {}), ...(firedBy ? { firedBy } : {}), at: new Date().toISOString(), ...(run.control ? { generation: run.control.generation } : {}) });
}

/** 故障回执落 RunLedger（宿主级路径：awaitSubmission 用） */
async function recordDispatchFault(run, args, context = ctx) {
  await run.root.commit((tx) => recordDispatchFaultTx(tx, run, args), context);
}

// background 属性只在 owner 上也能隔断 ordinary 范围；恢复须读持久 owner，不能仅看 live task 标志。
async function hasBackgroundOwner(tx, { taskId, conversationId }) {
  while (taskId !== undefined || conversationId !== undefined) {
    if (taskId !== undefined) {
      const task = await tx.task(taskId);
      if (!task) return false;
      if (task.background) return true;
      taskId = task.owner;
      conversationId = taskId === undefined ? task.conversationId : undefined;
    } else {
      const conv = await tx.conversation(conversationId);
      taskId = conv?.owner?.taskId;
      conversationId = undefined;
    }
  }
  return false;
}

/** 父会话委派期间，子树 LiveDoc 真变化也算进展，包括 background 可见进展。
 *  ordinary 仅供取消/旧预算筛选，不能收窄进展观测；runtime.commit 的扫描结果只能闭包带出。 */
async function subtreeIds(runtime, conversationId, context, ordinary = false) {
  const ids = new Set([conversationId]);
  await runtime.commit(async (tx) => {
    for (const parent of ids) {
      let cursor;
      do {
        const page = await tx.scanTasks({ conversationId: parent }, 100, cursor);
        for (const t of page.items) {
          if (ordinary && await hasBackgroundOwner(tx, { taskId: t.id })) continue;
          let next;
          do {
            const convs = await tx.scanConversations({ ownerTaskId: t.id }, 20, next);
            for (const c of convs.items) ids.add(c.id);
            next = convs.next;
          } while (next);
        }
        cursor = page.next;
      } while (cursor);
    }
  }, context); // 不返回业务值：runtime.commit 会把返回值当任务 state。
  ids.delete(conversationId);
  return [...ids].sort((a, b) => a - b);
}

export async function subtreeLiveFp(runtime, conversationId, context) {
  const ids = await subtreeIds(runtime, conversationId, context).catch(() => []);
  let fp = "";
  for (const id of ids) fp += "|" + JSON.stringify(await runtime.snapshot(LiveDoc, id, context).catch(() => null));
  return fp;
}

async function monitorDeadline(run, conv, identity, active, onSettled = async () => {}, initialCheck, heal) {
  const scope = deadlineScope(run);
  const retire = async () => { await onSettled(); void scope.stop(); };
  const reader = { commit: (fn, context) => run.root.commit(fn, context), snapshot: (doc, id, context) => run.harness.snapshot(doc, id, context) };
  const watched = new Set();
  let budget;
  let checking;
  const check = () => {
    if (scope.stopped) return Promise.resolve();
    if (checking) return checking;
    checking = (async () => {
      if (scope.stopped) return;
      if (!await active()) { await retire(); return; }
      const checked = await updateDeadline(run, identity);
      budget = checked.budget;
      if (!scope.stopped) await abortDeadline(run, conv, identity, checked);
      if (heal && !scope.stopped && !budget.firedBy) await heal();
    })().finally(() => { checking = undefined; });
    return checking;
  };
  const scan = async () => {
    if (scope.stopped) return;
    if (!await active()) { await retire(); return; }
    const ids = [conv.id, ...await subtreeIds(reader, conv.id, run.ctx)];
    for (const id of ids) {
      if (scope.stopped) return;
      if (watched.has(id)) continue;
      watched.add(id);
      const w = await scope.watch(id, async (value, baseline) => {
        if (scope.stopped) return;
        if (!await active()) { await retire(); return; }
        const checked = await updateDeadline(run, identity, { samples: { [id]: liveFingerprint(value) }, baseline });
        budget = checked.budget;
        if (!scope.stopped) await abortDeadline(run, conv, identity, checked);
        if (id === conv.id && heal && !value?.run && !scope.stopped && !budget.firedBy) await heal();
      });
      if (!w) watched.delete(id); // 子会话初建时 LiveDoc 可能尚不存在，下次发现窗必须重试。
    }
  };
  try {
    const checked = await updateDeadline(run, identity);
    checked.newlyFired ||= initialCheck?.newlyFired ?? false;
    budget = checked.budget;
    if (await active() && !scope.stopped) await abortDeadline(run, conv, identity, checked);
    else await retire();
    if (!scope.stopped) {
      await scope.track(scan());
      // 已知会话由 LiveDoc 事件驱动；30 秒统一兜底既发现后建子会话，也检查期限，不再每 5 秒重复扫全树。
      scope.timer(setInterval(() => { scope.track(Promise.all([scan(), check()])).catch((e) => console.error(`[host] 期限兜底检查失败: ${String(e?.message ?? e).slice(0, 200)}`)); }, 30_000));
      scope.timer(setTimeout(() => { scope.track(check()).catch(() => {}); }, Math.max(budget.deadlineAt - Date.now(), 0)));
    }
    return { scope, check, get budget() { return budget; } };
  } catch (e) { await scope.stop(); throw e; }
}

/** program 任务的落定判定：done（含截断检测）/ 瞬时→backoff 相位退避重试 / 终败落账。 */
async function finalizeProgramAttempt(task, runtime, context, run, conv, rec, cp) {
  // C04 迟到结果终局写账前重核持久代次与停止栅栏：旧代/停止后落定的结果标 controlStale（待核，不冒充当前代）
  const lateGate = run.control ? assertCanDispatch(run.runDir, run.control.holder, { generation: run.control.generation }) : { ok: true };
  const lateMark = lateGate.ok ? {} : { controlStale: true, controlStaleReason: String(lateGate.reason).slice(0, 200) };
  let truncated = false;
  if (rec.status === "done" && rec.answer !== undefined) {
    const { AssistantEntry } = await import("@earendil-works/pi-durable");
    let entry;
    await runtime.commit(async (tx) => { entry = await tx.entry(AssistantEntry, rec.answer); }, context); // 回调不得返回业务值（会被当任务下一状态——本文件的 dispatch 相位注释记了这个坑）
    truncated = (entry?.model ?? []).some((m) => m.stopReason === "length");
  }
  if (rec.status === "done" && !truncated) {
    return runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { status: "done", answer: rec.answer, conversationId: conv.id, retries: cp.attempt, ...lateMark } } }), context);
  }
  const status = truncated ? "truncated" : rec.status;
  const reason = truncated ? "maxTokens 截断（stopReason=length）" : timeoutReason(rec.reason, cp.fired);
  const cls = truncated ? "truncated" : classifyFault(rec.reason, rec.detail);
  await runtime.commit((tx) => recordDispatchFaultTx(tx, run, { agentName: task.input.agent, rid: cp.requestId, cls, reason, detail: rec.detail, firedBy: cp.fired, conversationId: conv.id }), context);
  const maxRetries = task.input.maxRetries ?? MAX_TRANSIENT_RETRIES;
  if (!truncated && cp.attempt < maxRetries && isTransientFault({ status, reason: rec.reason, detail: rec.detail })) {
    const backoff = (task.input.backoffMs ?? RETRY_BACKOFF_MS)[cp.attempt] ?? 120_000;
    // 持久退避：wakeAt 落 checkpoint——进程死在退避期，重开后睡剩余的（已过即醒）
    await runtime.commit(() => ({ status: "running", checkpoint: { phase: "backoff", attempt: cp.attempt + 1, conversationId: conv.id, wakeAt: runtime.now() + backoff } }), context);
    return;
  }
  await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { status, reason, detail: rec.detail, conversationId: conv.id, retries: cp.attempt, ...(cp.fired ? { firedBy: cp.fired } : {}), ...lateMark } } }), context);
}

function makeProgramTask(runRef) {
  return defineTask({
    name: "audit.program",
    version: 1,
    // input: { jobId, agent, prompt, timeoutMs?, idleTimeoutMs?, pollMs?, backoffMs?, maxRetries? }
    // 注意：pi-durable 1.3.0 的持久睡眠是 runtime.sleep(绝对时间)——醒来继续本相位；
    // 上游 main 分支的 sleepUntil（睡眠即换相位、不占 invocation）发布后可直接换。
    initial: () => ({ phase: "dispatch", attempt: 0 }),
    phases: {
      dispatch: async (task, runtime, context) => {
        const run = runRef.current;
        if (!run) throw new Error("run 尚未装配（openRun 未完成）");
        if (run.readOnly || run._closed) throw new Error("run 不允许执行");
        // 调度权断言与 dispatch 同口径（B01/G05；readOnly 不会走到这——只读入口不开调度）
        if (run.control) {
          const gate = assertCanDispatch(run.runDir, run.control.holder, { generation: run.control.generation }); // C04：代次随断言
          if (!gate.ok) throw new Error(`[control] 派发拒绝：${gate.reason}`);
        }
        const cp = task.state.checkpoint;
        const spec = loadAgentsForRun(run.runDir)[task.input.agent];
        if (!spec) throw Object.assign(new Error(`未知 agent: ${task.input.agent}`), { code: "PREDISPATCH_AGENT" });
        // 会话的找/建/装配全走本任务自己的 commit（示例 23 的 tx.createConversation + configure 模式）。
        // 相位里调宿主级 root.commit/harness.createConversation 会击穿存储写（probe 实测 SessionFailed）——
        // 这是任务路径不复用 ensureDispatchConversation 的原因，两条路径共享的是 agentConfigFor。
        // 注意：runtime.commit 的回调返回值非 undefined 会被当作任务的下一状态（调度器 #gated）——
        // 业务值只能经闭包带出，回调不得 return（probe 实测：return child.id 会把数字写成 state，status 变 null）。
        let conversationId;
        await runtime.commit(async (tx) => {
          let anchorId;
          let cursor;
          do {
            const page = await tx.scanTasks({ kind: "audit.dispatch" }, 100, cursor);
            const hit = page.items.find((t) => t.input?.rid === task.input.jobId);
            if (hit) {
              anchorId = hit.id;
              const convs = await tx.scanConversations({ ownerTaskId: anchorId }, 1);
              if (convs.items.length) { conversationId = convs.items[0].id; return; }
              break; // 有锚无会话（建锚后崩溃的窗口）——会话挂回同一个锚，不开第二个
            }
            cursor = page.next;
          } while (cursor);
          const oversized = briefWeightViolation(task.input.agent, task.input.prompt, spec.contextWindow);
          if (oversized) throw Object.assign(new Error(oversized.reason), { code: oversized.code });
          anchorId ??= await tx.createTask(DispatchTask, { agent: task.input.agent, rid: task.input.jobId }, { ownership: { kind: "conversation", conversationId: runtime.conversationId } });
          const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchorId } });
          await configure(tx, child.id, agentConfigFor(run, task.input.agent, spec, task.input.jobId));
          conversationId = child.id;
        }, context);
        // 首轮发程序原文，重试轮发续跑提示；requestId exactly-once——崩溃重跑本相位不会重复提交
        const requestId = cp.attempt === 0 ? task.input.jobId : `${task.input.jobId}#cont${cp.attempt}`;
        const conv = await runtime.conversation(conversationId, context);
        const identity = submissionBudget(conv, task.input.agent, requestId, task.input.timeoutMs ?? spec?.timeoutMs, task.input.idleTimeoutMs ?? spec?.idleTimeoutMs); // gap④：契约 idleTimeoutMs 兜底
        let checked;
        await runtime.commit(async (tx) => { checked = await deadlineTx(tx, run, identity, { evaluate: false }); }, context);
        await conv.submit({ type: "input", content: cp.attempt === 0 ? task.input.prompt : continuePrompt(), requestId }, context);
        const b = checked.budget;
        await runtime.commit(() => ({ status: "running", checkpoint: {
          phase: "poll", attempt: cp.attempt, conversationId, requestId,
          startedAt: b.startedAt, deadlineAt: b.deadlineAt, lastProgressAt: b.lastProgressAt,
          lastFp: "", lastChangeAt: b.lastProgressAt, ...(b.firedBy ? { fired: b.firedBy } : {}), nextAt: Date.now() + (task.input.pollMs ?? 30_000),
        } }), context);
      },
      poll: async (task, runtime, context) => {
        let cp = task.state.checkpoint;
        const run = runRef.current;
        if (run.readOnly || run._closed) throw new Error("run 不允许执行");
        const conv = await runtime.conversation(cp.conversationId, context);
        if (!conv) {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { status: "error", reason: "会话丢失（conversation 不存在）", retries: cp.attempt, conversationId: cp.conversationId } } }), context);
          return;
        }
        const base = cp.startedAt ?? cp.lastProgressAt ?? cp.lastChangeAt ?? Date.now();
        const identity = { conversationId: conv.id, requestId: cp.requestId, agentName: task.input.agent, startedAt: base, deadlineAt: cp.deadlineAt ?? base + (task.input.timeoutMs ?? loadAgentsForRun(run.runDir)[task.input.agent]?.timeoutMs ?? 3_600_000), lastProgressAt: cp.lastProgressAt ?? cp.lastChangeAt ?? base, idleTimeoutMs: task.input.idleTimeoutMs ?? loadAgentsForRun(run.runDir)[task.input.agent]?.idleTimeoutMs ?? IDLE_TIMEOUT_MS, ...(cp.fired ? { firedBy: cp.fired } : {}) };
        const submission = await conv.submit({ type: "input", content: cp.attempt === 0 ? task.input.prompt : continuePrompt(), requestId: cp.requestId }, context);
        const check = async (samples = {}) => {
          let checked;
          await runtime.commit(async (tx) => {
            checked = await deadlineTx(tx, run, identity, { samples });
            const b = checked.budget;
            cp = { ...cp, startedAt: b.startedAt, deadlineAt: b.deadlineAt, lastProgressAt: b.lastProgressAt, lastChangeAt: b.lastProgressAt, ...(b.firedBy ? { fired: b.firedBy } : {}) };
            return { status: "running", checkpoint: cp };
          }, context);
          // checkpoint 与文档都先提交，abort 中断相位也不会丢首次归因。
          await abortDeadline(run, conv, identity, checked, context);
        };
        let rec = await submission.status(context);
        if (rec.status !== "done" && rec.status !== "unanswered") await check();
        if (!cp.fired && cp.nextAt && Date.now() < cp.nextAt) await runtime.sleep(cp.nextAt, context);
        rec = await submission.status(context);
        if (rec.status === "done" || rec.status === "unanswered") {
          // resume 熔断可能先于本相位落定，归因从持久文档再取一次，不只信旧 checkpoint。
          await runtime.commit(async (tx) => {
            const b = (await tx.doc(RunLedger, run.root.id)).deadlines?.[deadlineKey(conv.id, cp.requestId)];
            if (b) { b.settled = true; if (b.firedBy) cp = { ...cp, fired: b.firedBy }; }
          }, context);
          run._deadlineAborts?.delete(deadlineKey(conv.id, cp.requestId));
          await finalizeProgramAttempt(task, runtime, context, run, conv, rec, cp);
          return;
        }
        // 唤醒后先判到期，再读取当前快照；首次/新增子会话快照只建立基线。
        await check();
        if (!cp.fired) {
          const live = await runtime.snapshot(LiveDoc, cp.conversationId, context).catch(() => undefined);
          const cf = live?.compactionFailure;
          if (cf && cf.taskId !== cp.seenCompactionFailure) {
            cp = { ...cp, seenCompactionFailure: cf.taskId };
            await runtime.commit((tx) => recordDispatchFaultTx(tx, run, { agentName: task.input.agent, rid: cp.requestId, cls: "compaction-failure", reason: cf.reason, detail: String(cf.error ?? "") }), context);
          }
          const samples = { [conv.id]: liveFingerprint(live) };
          for (const id of await subtreeIds(runtime, conv.id, context).catch(() => [])) {
            const value = await runtime.snapshot(LiveDoc, id, context).catch(() => undefined);
            if (value !== undefined) samples[id] = liveFingerprint(value);
          }
          await check(samples);
        }
        await runtime.commit(() => ({ status: "running", checkpoint: { ...cp, nextAt: Date.now() + (task.input.pollMs ?? 30_000) } }), context);
      },
      backoff: async (task, runtime, context) => {
        const cp = task.state.checkpoint;
        if (runtime.now() < cp.wakeAt) await runtime.sleep(cp.wakeAt, context);
        await runtime.commit(() => ({ status: "running", checkpoint: { phase: "dispatch", attempt: cp.attempt, conversationId: cp.conversationId } }), context);
      },
    },
    // fail-fast / 人工停止到达：掐掉会话（止损），任务落 terminal aborted
    abort: async (task, runtime, context) => {
      try {
        const convId = task.state.checkpoint?.conversationId;
        if (convId) await (await runtime.conversation(convId, context))?.abort(context);
      } catch { /* 尽力掐断，不拦终止 */ }
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });
}

/** 按 jobId 找 program 任务（默认只认活的；liveOnly=false 时终了的也返回——用于"任务已终了但账本没来得及转"的补账）。
 *  崩溃重挂的关键：任务账在会话库（权威现场），jobs.jsonl 是旁记账——两账冲突时信任务。 */
export async function findProgramTask(run, jobId, { liveOnly = true } = {}) {
  let cursor;
  let terminal;
  do {
    const page = await run.root.commit((tx) => tx.scanTasks({ kind: "audit.program" }, 100, cursor), ctx);
    for (const t of page.items) {
      if (t.input?.jobId !== jobId) continue;
      const status = t.state?.status ?? t.state?.kind;
      if (status !== "terminal") return { task: t, live: true };
      terminal ??= t;
    }
    cursor = page.next;
  } while (cursor);
  return !liveOnly && terminal ? { task: terminal, live: false } : undefined;
}

/** 等一次提交落定：硬超时与空闲看门狗都用 conv.abort 掐（submission.abort 对已开跑的生成无效——
 *  placed 后只回 "already_placed"，见 pi-durable submissions.js；引擎内能停生成的杠杆是 Conversation.abort：
 *  中止会话域内在飞任务、本次提交落 unanswered(reason:"aborted")，已产出的部分作为 aborted 条目留在
 *  transcript 里，同会话续跑可见（pi-durable generation.js abort 处理器 + live.js convertPartial 实证）。
 *  父子 pi.live 的真实变化持久化为进展；watch 初值不算，timer 只加速同一绝对期限检查。
 *  P07 挂死 12h、P09 单轮 3948s 是只依赖进程内探活/计时失效的实案。 */
function submissionBudget(conv, agentName, rid, timeoutMs, idleTimeoutMs = IDLE_TIMEOUT_MS) {
  const startedAt = Date.now();
  return { conversationId: conv.id, requestId: rid, agentName, startedAt, deadlineAt: startedAt + (timeoutMs ?? 3_600_000), lastProgressAt: startedAt, idleTimeoutMs };
}

async function stopCompactionWatch(run, conversationId) {
  const scope = run._compactionWatches?.get(conversationId);
  if (scope) { run._compactionWatches.delete(conversationId); await scope.stop(); }
}

async function awaitSubmission(run, conv, submission, identity) {
  let monitor;
  const { agentName, requestId: rid } = identity;
  try {
    monitor = await monitorDeadline(run, conv, identity, async () => {
      const s = await submission.status(ctx);
      return s.status === "placed" || s.status === "queued";
    }, undefined, undefined, async () => { if ((await submission.status(ctx)).status === "queued") await placeStranded(run, conv, rid, ctx); });
    const settled = await submission.wait(ctx);
    // 已落定先摘观测，防结束边界的 LiveDoc 更新和 timer 在组装结果期间继续改预算。
    await monitor.scope.stop();
    const budget = await finishDeadline(run, identity);
    const firedBy = budget?.firedBy;
    let truncated = false;
    if (settled.status === "done" && settled.answer !== undefined) {
      const { AssistantEntry } = await import("@earendil-works/pi-durable");
      const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
      truncated = (entry?.model ?? []).some((msg) => msg.stopReason === "length");
    }
    const finalStatus = truncated ? "truncated" : settled.status;
    const reason = truncated ? "maxTokens 截断（stopReason=length）" : settled.status === "done" ? undefined : timeoutReason(settled.reason, firedBy);
    if (finalStatus !== "done") {
      // 分类器输入保持 raw reason/detail；可读 reason 与 firedBy 分别落账，不能让装饰文案改变分类。
      const cls = truncated ? "truncated" : classifyFault(settled.reason, settled.detail);
      await recordDispatchFault(run, { agentName, rid, cls, reason, detail: settled.detail, firedBy, conversationId: conv.id });
    }
    // C04 迟到结果写账/交付前重核持久代次与停止栅栏：旧代/停止后落定的结果不冒充当前代成果——
    // 标记 controlStale 并落诊断回执（观测留痕，不静默丢弃）；消费侧（C05/C06/C07）见到标记拒消费。
    let staleReason;
    if (run.control) {
      const gate = assertCanDispatch(run.runDir, run.control.holder, { generation: run.control.generation });
      if (!gate.ok) {
        staleReason = gate.reason;
        await run.root.commit(async (tx) => {
          (await tx.doc(RunLedger, run.root.id)).receipts.push({ gate: "control", agent: agentName, requestId: rid, mode: "late-result", reason: String(gate.reason).slice(0, 200), generation: run.control.generation, at: new Date().toISOString() });
        }, ctx).catch(() => {}); // 诊断旁路不拦主链
      }
    }
    return { agent: agentName, conversationId: conv.id, requestId: rid, status: finalStatus, answer: settled.status === "done" ? settled.answer : undefined, reason, detail: settled.detail, ...(firedBy ? { firedBy } : {}), ...(staleReason ? { controlStale: true, controlStaleReason: staleReason } : {}) };
  } finally {
    await monitor?.scope.stop();
    await stopCompactionWatch(run, conv.id);
  }
}

/** 同会话续跑（P0 止血②）：往既有会话发续跑输入（新 requestId），保住上下文与中间产物——
 *  runner 对瞬时故障原地重试用，不再 -rN 新开会话从零做（历史项目 P09 白丢 1h44m、P10 白丢 45m 的修法）。
 *  调度权/readOnly 断言与 dispatch 同口径；abort 后部分内容留在 transcript，续跑提示词让 agent 从断点继续。 */
export async function dispatchContinue(run, conversationId, agentName, prompt, { requestId, timeoutMs, idleTimeoutMs } = {}) {
  if (run.control) {
    const gate = assertCanDispatch(run.runDir, run.control.holder, { generation: run.control.generation }); // C04：代次随断言
    if (!gate.ok) throw new Error(`[control] 派发拒绝：${gate.reason}`);
  }
  if (run.readOnly) throw new Error("[control] 派发拒绝：readOnly（纯查询）入口禁止派发（C01）");
  if (run._closed) throw new Error("[control] 派发拒绝：run 已关闭");
  const conv = await run.harness.conversation(conversationId, ctx);
  const rid = requestId ?? `continue:${conversationId}:${Date.now()}`;
  const spec = loadAgentsForRun(run.runDir)[agentName];
  const weight = briefWeight(prompt, spec?.contextWindow);
  recordBriefWeight(run.runDir, { requestId: rid, agent: agentName, ...weight });
  const oversized = briefWeightViolation(agentName, prompt, spec?.contextWindow);
  if (oversized) {
    const prior = await run.root.commit((tx) => tx.submissionByRequest(conversationId, rid), ctx);
    if (!prior) throw Object.assign(new Error(oversized.reason), { code: oversized.code });
  }
  const identity = submissionBudget(conv, agentName, rid, timeoutMs ?? spec?.timeoutMs, idleTimeoutMs ?? spec?.idleTimeoutMs); // gap④：契约 idleTimeoutMs 兜底
  try {
    await watchCompactionFailures(run, conv, { agentName, rid });
    await updateDeadline(run, identity, { evaluate: false });
    if (run._closed) throw new Error("[control] 派发拒绝：run 已关闭");
    const submission = await conv.submit({ type: "input", content: prompt, requestId: rid }, ctx);
    return await awaitSubmission(run, conv, submission, identity);
  } finally { await stopCompactionWatch(run, conv.id); }
}

/** 段内并行 fanout（Promise.allSettled 批跑） */
export async function fanout(run, agentNames, prompt) {
  const results = await Promise.allSettled(agentNames.map((a) => dispatch(run, a, prompt)));
  const settled = results.map((r, i) =>
    r.status === "fulfilled" ? r.value : { agent: agentNames[i], requestId: `faulted:${agentNames[i]}:${Date.now()}`, status: "faulted", reason: String(r.reason) });
  await run.root.commit(async (tx) => {
    const ledger = await tx.doc(RunLedger, run.root.id);
    ledger.stages.push({ fanout: agentNames, at: new Date().toISOString() });
    for (const s of settled) {
      const rec = { agent: s.agent, requestId: s.requestId, status: s.status };
      if (s.reason !== undefined) rec.reason = s.reason;
      if (run.control) rec.generation = run.control.generation; // 1.0.0 P1：代次戳供 B02 迟到结果待核判定
      if (s.controlStale) { rec.controlStale = true; rec.controlStaleReason = s.controlStaleReason; } // C04：迟到结果标污染回执（消费侧拒消费）
      ledger.receipts.push(rec);
    }
  }, ctx);
  return settled;
}

/** 取回该对话已提交的最终回答文本（提交句柄持久，重启后可再 wait） */
export async function answerText(run, settled) {
  if (!settled?.answer) return "";
  const { AssistantEntry } = await import("@earendil-works/pi-durable");
  const conv = await run.harness.conversation(settled.conversationId ?? run.root.id, ctx);
  const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
  // entry.model = 消息数组；每条 message.content = 内容块数组（thinking / text）
  return (entry?.model ?? [])
    .flatMap((msg) => msg.content ?? [])
    .map((b) => (b.type === "text" ? (b.text ?? "") : ""))
    .join("")
    .trim();
}

/** C05 §3.2：按 requestId 检查一次派发的真实持久状态（对账协议的唯一宿主探针）。
 *  判定全走持久锚/会话：无锚=absent；有锚有在飞提交=running；落定 done/unanswered=done/failed/cancelled；
 *  读不出、有锚无会话、会话无提交记录=unknown（不可读时是 unknown，不是 absent——防止把"看不清"当"没有"而重投）。
 *  resultRef 形如 entry:<answerEntryId>，供消费者从原会话收回结果（answerText）。 */
export async function inspectRequest(run, { requestId } = {}) {
  if (!requestId) return { state: "unknown", conversationId: null, taskId: null, resultRef: null, reason: "缺 requestId" };
  try {
    const anchor = await findAnchor(run, requestId);
    if (!anchor) return { state: "absent", conversationId: null, taskId: null, resultRef: null };
    const convPage = await run.root.commit((tx) => tx.scanConversations({ ownerTaskId: anchor.id }, 1), ctx);
    const conversationId = convPage.items[0]?.id ?? null;
    if (!conversationId) return { state: "unknown", conversationId: null, taskId: anchor.id, resultRef: null, reason: "有锚无会话（建锚后崩溃窗口）" };
    // 权威探针：按键直查持久提交记录（submissionByRequest 全状态可查）。C05 初版用 harness.inspect——
    // 它只列 queued/placed（harness.js inspect 实现），落定提交查不到，done 会话被误判「无提交记录」unknown。
    const rec = await run.root.commit((tx) => tx.submissionByRequest(conversationId, requestId), ctx);
    if (!rec) return { state: "unknown", conversationId, taskId: anchor.id, resultRef: null, reason: "会话无提交记录（派发半建状态）" };
    if (rec.status === "queued" || rec.status === "placed") {
      return { state: "running", conversationId, taskId: anchor.id, resultRef: null };
    }
    if (rec.status === "done") {
      return { state: "done", conversationId, taskId: anchor.id, resultRef: rec.answer != null ? `entry:${rec.answer}` : null };
    }
    const cancelled = /abort|cancel/i.test(String(rec.reason ?? ""));
    return { state: cancelled ? "cancelled" : "failed", conversationId, taskId: anchor.id, resultRef: null, reason: rec.reason ?? rec.status };
  } catch (e) {
    return { state: "unknown", conversationId: null, taskId: null, resultRef: null, reason: String(e?.message ?? e).slice(0, 200) };
  }
}
