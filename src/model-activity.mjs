// gap④ 根治（2026-12-04 用户裁定，集群级判活信号增强，不动 vendor）：
// 看门狗旧判活只认 pi.live(LiveDoc) 指纹变化。vendor pi-durable streamResponse 只在 content.length>0
// 提交 partial——长思考期若 content 为空（或网关缓冲/partial 提交失败），pi.live 停更→叶会话被空闲闸误掐
// （历史项目 rework DR-09ED43DC/DR-42AF7871 实案）。本模块在 host 侧（models 装配层）包装模型流，
// 把"模型仍在流式活动"记成判活信号，供 host 看门狗消费。全部机制层、零业务语义，与 guardrails 同口径。
//
// 业界对齐（父补充）：OpenClaw PR#145850 reasoning_tokens as progress / providerkit two-clocks /
// hermes per-model reasoning floor / Temporal heartbeat。两时钟：
//   ① socket-idle 钟——完全无字节＝死 socket（短超时，任何字节/事件重置）；
//   ② progress 钟——有意义进展（thinking/text/toolcall 增量、reasoning_tokens 增长、pi.live）长超时。
// 本网关定标（_gap4root_scratch/probe_gateway.mjs 活体实证）：reasoning_content 流式（思考期字节 ~50ms 一发，
//   maxChunkGap≈2.3s），reasoning_tokens 只在终局 usage chunk 到达（OpenAI 兼容 include_usage 特性）——
//   故 mid-stream 主力＝字节/事件活动时间戳，reasoning_tokens 作增长即进展的补充信号（增量 usage 的 API 上它就是主信号）。
//
// 关联键：pi-durable ensureProviderSessionId 给每个 conversation 一个持久 sessionId（ProviderDoc），
//   随每次模型请求 options.sessionId 下发。本模块按 sessionId 记活动；host 经 ProviderDoc 反查 conversation→sessionId。
// 活动registry 是进程内内存态（判活是易逝信号）：模型流与看门狗同进程；崩溃重开后流重新发起、重新记录，
//   持久预算（RunLedger.lastProgressAt）仍是跨进程兜底。真死（无字节＋无进展超阈值）仍掐，闸不减。

const registry = new Map(); // sessionId -> entry
const MAX_ENTRIES = 4096; // 长 run 防无界增长：超限时淘汰最旧的非在飞条目
const WRAPPED = Symbol.for("cluster2.modelActivity.wrapped");

// 有意义进展事件（pi-ai 流事件类型）：思考/正文/工具调用的开始与增量。start=连接建立（活动但非进展），done/error=终局。
const MEANINGFUL = new Set([
  "thinking_start", "thinking_delta", "thinking_end",
  "text_start", "text_delta", "text_end",
  "toolcall_start", "toolcall_delta", "toolcall_end",
]);

function prune() {
  if (registry.size <= MAX_ENTRIES) return;
  const idle = [...registry.values()].filter((e) => e.inFlight === 0).sort((a, b) => a.lastActivityAt - b.lastActivityAt);
  for (const e of idle) { if (registry.size <= MAX_ENTRIES) break; registry.delete(e.sid); }
}

function beginRequest(sid, model, options) {
  let entry = registry.get(sid);
  if (!entry) {
    entry = { sid, inFlight: 0, lastByteAt: 0, lastActivityAt: 0, lastMeaningfulAt: 0, reasoningTokens: 0, lastReasoningProgressAt: 0, reasoningModel: false };
    registry.set(sid, entry);
    prune();
  }
  entry.inFlight++;
  // reasoning 模型专用更长 stale floor（hermes per-model floor）：模型能力 reasoning 且本次思考未关。
  entry.reasoningModel = !!model?.reasoning && options?.reasoning !== "off";
  const now = Date.now();
  entry.lastByteAt = now; // 请求发起即计一次活动（覆盖等响应头阶段，与 stream.timeoutMs 同口径）
  entry.lastActivityAt = now;
  return { entry, ended: false };
}

function endRequest(token) {
  if (!token || token.ended) return;
  token.ended = true;
  token.entry.inFlight = Math.max(0, token.entry.inFlight - 1);
}

function recordEvent(token, ev) {
  const entry = token.entry;
  const now = Date.now();
  entry.lastActivityAt = now;
  entry.lastByteAt = now; // 事件蕴含字节已到达（faux/自定义 provider 无 HTTP 时由此喂 socket 钟）
  if (MEANINGFUL.has(ev.type)) entry.lastMeaningfulAt = now;
  // reasoning_tokens 增长即进展（OpenClaw PR#145850）：content 隐藏/为空时它仍涨＝模型在推进。
  const r = ev.partial?.usage?.reasoning;
  if (typeof r === "number" && r > entry.reasoningTokens) {
    entry.reasoningTokens = r;
    entry.lastReasoningProgressAt = now;
    entry.lastMeaningfulAt = now;
  }
  if (ev.type === "done" || ev.type === "error") endRequest(token);
}

// 包装 fetch：记每个 HTTP 响应字节 chunk（含 SSE keepalive 注释行——pi-ai 会丢弃但它们仍是 socket 活着的证据）。
function byteTrackingFetch(token, origFetch) {
  const entry = token.entry;
  return async (url, init) => {
    const res = await origFetch(url, init);
    entry.lastByteAt = Date.now(); // 响应头到达
    if (!res.body) return res;
    const ts = new TransformStream({
      transform(chunk, ctrl) { entry.lastByteAt = Date.now(); entry.lastActivityAt = Date.now(); ctrl.enqueue(chunk); },
    });
    const wrapped = new Response(res.body.pipeThrough(ts), { status: res.status, statusText: res.statusText, headers: res.headers });
    try { Object.defineProperty(wrapped, "url", { value: res.url }); } catch { /* url 只读兜底 */ }
    return wrapped;
  };
}

// 包装模型流对象：保留 pi-durable 消费的 asyncIterator + result() 接口，逐事件 tee 进 registry。
function wrapStream(token, stream) {
  const origIter = stream[Symbol.asyncIterator].bind(stream);
  return {
    [Symbol.asyncIterator]() {
      const it = origIter();
      return {
        next: async () => { const r = await it.next(); if (r.done) endRequest(token); else recordEvent(token, r.value); return r; },
        return: async (v) => { endRequest(token); return it.return ? it.return(v) : { done: true, value: v }; },
        throw: async (e) => { endRequest(token); if (it.throw) return it.throw(e); throw e; },
      };
    },
    result: () => Promise.resolve(stream.result()).finally(() => endRequest(token)),
  };
}

/** 给 Models 实例挂判活追踪（幂等）。在 openRun 装配 models 时调用——真 private provider 与测试 faux/自定义 provider 同口径。 */
export function trackModelActivity(models) {
  if (!models || models[WRAPPED]) return models;
  const wrap = (orig) => (model, context, options = {}) => {
    const sid = options?.sessionId;
    if (!sid) return orig(model, context, options); // 无关联键（非 pi-durable 直调）→ 原样透传，零行为变化
    const token = beginRequest(sid, model, options);
    let stream;
    try {
      const origFetch = options.fetch ?? globalThis.fetch;
      stream = orig(model, context, { ...options, fetch: byteTrackingFetch(token, origFetch) });
    } catch (e) { endRequest(token); throw e; }
    return wrapStream(token, stream);
  };
  models.streamSimple = wrap(models.streamSimple.bind(models));
  if (typeof models.stream === "function") models.stream = wrap(models.stream.bind(models));
  models[WRAPPED] = true;
  return models;
}

/** 取某 sessionId 的活动快照（host 看门狗消费）。无记录返回 undefined（resume 后内存态空＝回落持久预算兜底）。 */
export function modelActivitySnapshot(sessionId) {
  const e = registry.get(sessionId);
  if (!e) return undefined;
  return { inFlight: e.inFlight, lastByteAt: e.lastByteAt, lastActivityAt: e.lastActivityAt, lastMeaningfulAt: e.lastMeaningfulAt, reasoningTokens: e.reasoningTokens, lastReasoningProgressAt: e.lastReasoningProgressAt, reasoningModel: e.reasoningModel };
}

/** 测试/诊断用：清空 registry（隔离用例）。生产路径不调用。 */
export function resetModelActivity() { registry.clear(); }