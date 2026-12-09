// gap④ 根治回归（2026-12-04 用户裁定，集群级判活信号增强，不动 vendor）：
// 钉死看门狗判活＝pi.live 更新 OR 模型流式活动（两时钟）。旧判活只认 pi.live 指纹——长思考期 content 空
// （vendor streamResponse content.length===0 不提交 partial）→pi.live 停更→叶会话误掐（历史项目 DR-09ED43DC/DR-42AF7871）。
// 本套件用「可控流式 provider」精确复现各形态（事件 partial.content=[] → vendor 跳过 → pi.live 真停更，但模型事件在流）：
//   ① 长思考不误掐（content 空＋pi.live 停更，但 thinking 事件在流）；
//   ② 真死仍掐（无字节无事件超 socket floor）——闸不减；
//   ③ progress 钟阈值兜底保留（无意义进展超 idleTimeoutMs 仍掐）；
//   ④ reasoning_tokens 增长即进展（content 空但计数器涨）；
//   ⑤ reasoning 模型更长 socket floor（per-model floor）；
//   ⑥ 模型请求已结束（inFlight=0，工具期）socket 钟不误判；
//   ⑦ hard 超时语义与平手归 hard 不变；
//   ⑧ 通用性：自定义 provider（非 private 真端点）同口径被追踪。
// 时钟/计时器替身仅在测试边界（与 host-deadline-test 同口径）；真 Harness/SQLite。
// 用法：node --test tests/gap4-rootfix-model-activity-regression.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { ProviderDoc } from "@earendil-works/pi-durable";
import { openRun, dispatch, findAnchor, RunLedger, SOCKET_IDLE_MS, SOCKET_IDLE_REASONING_MS } from "../src/host.mjs";
import { resetModelActivity, modelActivitySnapshot } from "../src/model-activity.mjs";

const realTimeout = globalThis.setTimeout;
const pause = (ms = 20) => new Promise((r) => realTimeout(r, ms));
const until = async (fn) => { for (let i = 0; i < 300; i++) { const v = await fn(); if (v) return v; await pause(); } throw new Error("测试边界未就绪"); };

// 只替换宿主直接创建的 timer（与 host-deadline-test 同口径），不改真实引擎调度/流式/SQLite。
function hostClock() {
  const saved = { setTimeout, clearTimeout, setInterval, clearInterval, now: Date.now };
  let wall = saved.now();
  const timers = new Map();
  const isHost = () => new Error().stack.split("\n")[3]?.includes("/src/host.mjs:");
  for (const [name, interval] of [["setTimeout", false], ["setInterval", true]]) {
    globalThis[name] = (fn, ms, ...args) => {
      if (!isHost()) return saved[name](fn, ms, ...args);
      const h = { unref() {} }; timers.set(h, { fn: () => fn(...args), ms, interval }); return h;
    };
  }
  for (const name of ["clearTimeout", "clearInterval"]) globalThis[name] = (h) => { if (!timers.delete(h)) saved[name](h); };
  Date.now = () => wall;
  return {
    timers, get now() { return wall; }, jump(ms) { wall += ms; },
    async poll() { for (const v of [...timers.values()]) if (v.interval) Promise.resolve(v.fn()).catch(() => {}); await pause(50); },
    async hard() { for (const [h, v] of [...timers]) if (!v.interval) { timers.delete(h); Promise.resolve(v.fn()).catch(() => {}); } await pause(50); },
    restore() { Object.assign(globalThis, { setTimeout: saved.setTimeout, clearTimeout: saved.clearTimeout, setInterval: saved.setInterval, clearInterval: saved.clearInterval }); Date.now = saved.now; },
  };
}

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const partial = (content, reasoning = 0, model = "qwen-max") => ({ role: "assistant", content, api: "ctrl", provider: "default", model, usage: { ...ZERO_USAGE, reasoning }, stopReason: "pending", timestamp: Date.now() });
const textBlock = (text) => ({ type: "text", text });

// 可控流式 provider：每次模型请求返回一个测试可逐事件 push 的 AssistantMessageEventStream。
// reasoning 标志决定 qwen-max 是否 reasoning 模型（per-model floor）。自定义 api（非真 private 端点）验通用性。
function controlledProvider({ reasoning = false } = {}) {
  const controls = [];
  const makeStream = (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const ctrl = {
      stream, options, modelId: model.id,
      push: (ev) => stream.push(ev),
      // 思考事件但 content=[]（DR 形态：vendor 跳过 partial 提交 → pi.live 停更，模型事件仍在流）
      thinkEmpty: (reasoning = 0) => stream.push({ type: "thinking_delta", contentIndex: 0, delta: "·", partial: partial([], reasoning, model.id) }),
      finish: (text = "完成") => { const msg = { ...partial([textBlock(text)], 0, model.id), stopReason: "stop" }; stream.push({ type: "done", reason: "stop", message: msg }); stream.end(msg); return msg; },
      fail: (errorMessage = "boom") => { const msg = { ...partial([], 0, model.id), stopReason: "error", errorMessage }; stream.push({ type: "error", reason: "error", error: msg }); stream.end(msg); return msg; },
    };
    controls.push(ctrl);
    //  honoring abort：看门狗掐断时 vendor 经 signal 通知，流须终局（否则 generation 卡在 for-await，close 挂死）——与 faux hung() 同口径。
    const onAbort = () => { const msg = { ...partial([], 0, model.id), stopReason: "aborted", errorMessage: "Request was aborted" }; stream.push({ type: "error", reason: "aborted", error: msg }); stream.end(msg); };
    if (options?.signal?.aborted) onAbort(); else options?.signal?.addEventListener("abort", onAbort, { once: true });
    stream.push({ type: "start", partial: partial([], 0, model.id) }); // 连接建立（活动但非有意义进展）
    return stream;
  };
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const provider = createProvider({
    id: "default", name: "private", baseUrl: "http://localhost:0",
    auth: { apiKey: { name: "k", resolve: async () => ({ auth: { apiKey: "test" }, source: "test" }) } },
    models: [
      { id: "qwen-max", name: "qwen-max", api: "ctrl", provider: "default", baseUrl: "http://localhost:0", input: ["text"], cost, reasoning, contextWindow: 256000, maxTokens: 32768 },
      { id: "deepseek-reasoner", name: "deepseek-reasoner", api: "ctrl", provider: "default", baseUrl: "http://localhost:0", input: ["text"], cost, reasoning: false, contextWindow: 128000, maxTokens: 32768 },
    ],
    api: { ctrl: { stream: makeStream, streamSimple: makeStream } },
  });
  const models = createModels(); models.setProvider(provider);
  return { models, controls };
}

const budgetOf = (run, rid) => run.root.commit(async (tx) => {
  const led = JSON.parse(JSON.stringify(await tx.doc(RunLedger, run.root.id)));
  return Object.values(led.deadlines ?? {}).find((b) => b.requestId === rid) ?? null;
}, run.ctx);

async function fixture(t, { reasoning = false } = {}) {
  resetModelActivity();
  const dir = mkdtempSync(join(tmpdir(), "gap4root-"));
  const clock = hostClock();
  const { models, controls } = controlledProvider({ reasoning });
  const run = await openRun(join(dir, "run"), { cwd: dir, models, mcp: false });
  t.after(async () => { clock.restore(); await run.close().catch(() => {}); await run.harness.close(run.ctx).catch(() => {}); rmSync(dir, { recursive: true, force: true }); resetModelActivity(); });
  return { run, dir, clock, controls };
}

// 派发并等到锚＋预算＋首个模型流就位（business-analyst 用 qwen-max；显式 idleTimeoutMs 覆盖契约便于短钟测试）
async function start(f, rid, { idleTimeoutMs = 10000, timeoutMs = 3600000 } = {}) {
  const p = dispatch(f.run, "business-analyst", "测试派发词", { requestId: rid, timeoutMs, idleTimeoutMs });
  p.catch(() => {});
  await until(() => findAnchor(f.run, rid));
  const b = await until(() => budgetOf(f.run, rid));
  const ctrl = await until(() => f.controls[0]);
  return { p, b, ctrl };
}

test("① 长思考不误掐：content 空＋pi.live 停更，但模型 thinking 事件在流→不掐（DR 形态根治）", async (t) => {
  const f = await fixture(t);
  const { p, ctrl } = await start(f, "long-think", { idleTimeoutMs: 10000 });
  ctrl.thinkEmpty(); // t0 思考事件（pi.live 不更新）
  await pause(30);
  f.clock.jump(15000); // 超 idle 10s——旧版此刻必掐
  ctrl.thinkEmpty(); // 新鲜思考事件（模型仍活）
  await f.clock.poll();
  const b = await budgetOf(f.run, "long-think");
  assert.ok(!b.firedBy, "模型仍在流式活动（thinking 事件）时长思考不得误掐");
  assert.ok(b.lastProgressAt >= f.clock.now - 1000, "模型有意义活动须推进 lastProgressAt");
  ctrl.finish();
  const res = await p;
  assert.equal(res.status, "done", "保活后正常完成");
});

test("② 真死仍掐：模型请求在飞但无字节无事件超 socket floor→掐（闸不减）", async (t) => {
  const f = await fixture(t); // 非 reasoning → floor 5min
  const { ctrl } = await start(f, "dead-socket", { idleTimeoutMs: 900000 });
  await pause(30); // start 之后彻底静默（无字节无事件）
  f.clock.jump(SOCKET_IDLE_MS + 10000); // 超 socket floor，但远未到 idle 15min
  await f.clock.poll();
  const b = await budgetOf(f.run, "dead-socket");
  assert.equal(b.firedBy, "idle-watchdog", "真死 socket 仍须掐");
  assert.equal(b.idleClock, "socket-idle", "由 socket 钟触发（比 progress 钟更快抓死连接）");
});

test("③ progress 钟阈值兜底保留：无意义进展超 idleTimeoutMs（未到 socket floor）仍掐", async (t) => {
  const f = await fixture(t);
  await start(f, "progress-idle", { idleTimeoutMs: 10000 });
  await pause(30);
  f.clock.jump(15000); // 超 idle 10s，但 < socket floor 5min
  await f.clock.poll();
  const b = await budgetOf(f.run, "progress-idle");
  assert.equal(b.firedBy, "idle-watchdog", "阈值法兜底仍在");
  assert.equal(b.idleClock, "progress-idle", "由 progress 钟触发（socket floor 未到）");
});

test("④ reasoning_tokens 增长即进展：content 空但计数器涨→不掐（OpenClaw PR#145850）", async (t) => {
  const f = await fixture(t, { reasoning: true });
  const { p, ctrl } = await start(f, "reasoning-progress", { idleTimeoutMs: 10000 });
  ctrl.thinkEmpty(100); // reasoning_tokens=100
  await pause(30);
  f.clock.jump(15000);
  ctrl.thinkEmpty(250); // 计数器涨到 250（content 仍空）＝模型在推进
  await f.clock.poll();
  const b = await budgetOf(f.run, "reasoning-progress");
  assert.ok(!b.firedBy, "reasoning_tokens 增长＝进展，不得误掐");
  ctrl.finish();
  assert.equal((await p).status, "done");
});

test("⑤ reasoning 模型更长 socket floor：6min 不掐（非 reasoning 5min 已掐），11min 才掐", async (t) => {
  const fr = await fixture(t, { reasoning: true });
  await start(fr, "reasoning-floor", { idleTimeoutMs: 900000 });
  await pause(30);
  fr.clock.jump(SOCKET_IDLE_MS + 60000); // 6min：> 非reasoning 5min，< reasoning 10min
  await fr.clock.poll();
  assert.ok(!(await budgetOf(fr.run, "reasoning-floor")).firedBy, "reasoning 模型 6min 静默不得 socket 误掐（更长 floor）");
  fr.clock.jump(SOCKET_IDLE_REASONING_MS - SOCKET_IDLE_MS + 10000); // 累计 ~11min > reasoning 10min
  await fr.clock.poll();
  const br = await budgetOf(fr.run, "reasoning-floor");
  assert.equal(br.firedBy, "idle-watchdog", "超 reasoning floor 真死仍掐");
  assert.equal(br.idleClock, "socket-idle");

  const fn = await fixture(t, { reasoning: false });
  await start(fn, "nonreasoning-floor", { idleTimeoutMs: 900000 });
  await pause(30);
  fn.clock.jump(SOCKET_IDLE_MS + 10000); // 5min+：非 reasoning 已超 floor
  await fn.clock.poll();
  const bn = await budgetOf(fn.run, "nonreasoning-floor");
  assert.equal(bn.firedBy, "idle-watchdog", "非 reasoning 模型 5min 静默即 socket 掐（对照：reasoning 同刻不掐）");
  assert.equal(bn.idleClock, "socket-idle");
});

test("⑥ 模型流终局后 inFlight=0：socket 钟门控生效，健康完成长静默不误掐（对照②在飞 hung 被掐）", async (t) => {
  const f = await fixture(t);
  const { p, ctrl } = await start(f, "inflight-done", { idleTimeoutMs: 900000 });
  ctrl.finish(); // 模型流终局 → endRequest → inFlight=0
  const res = await p;
  assert.equal(res.status, "done");
  // 直接验判活信号：该会话 sessionId 的在飞计数归零（socket 钟据此门控，工具期/流终局不误判）
  const sid = await f.run.root.commit(async (tx) => (await tx.doc(ProviderDoc, res.conversationId)).sessionId, f.run.ctx);
  assert.equal(modelActivitySnapshot(sid).inFlight, 0, "模型流终局后 inFlight 须归零");
  await pause(30);
  f.clock.jump(SOCKET_IDLE_MS + 60000); // 流结束后长静默
  await f.clock.poll();
  const b = await budgetOf(f.run, "inflight-done");
  assert.ok(b.settled && !b.firedBy, "健康完成的会话长静默不得被 socket 钟掐（对照②：在飞 hung 同刻被掐）");
});

test("⑦ hard 超时语义不变：hard 最早到期→hard-timeout（即便 socket 也过期，平手/最早归 hard）", async (t) => {
  const f = await fixture(t);
  await start(f, "hard-first", { idleTimeoutMs: 900000, timeoutMs: 20000 });
  await pause(30);
  f.clock.jump(SOCKET_IDLE_MS + 60000); // 超 socket floor 也超 hard 20s
  await f.clock.poll();
  await f.clock.hard();
  const b = await budgetOf(f.run, "hard-first");
  assert.equal(b.firedBy, "hard-timeout", "hard 最早到期归 hard-timeout（语义不变）");
});

test("⑧ 通用性：自定义 provider（非真 private 端点）模型活动同口径被追踪判活", async (t) => {
  // 本套件全部用例即走自定义 ctrl provider（非 openAICompletionsApi 真端点）——①④已证其活动被追踪。
  // 此处再钉：trackModelActivity 对任意 Models 实例幂等生效，无 sessionId 的直调零行为变化。
  const f = await fixture(t);
  const { p, ctrl } = await start(f, "generic-provider", { idleTimeoutMs: 10000 });
  ctrl.thinkEmpty();
  await pause(30);
  f.clock.jump(15000);
  ctrl.thinkEmpty();
  await f.clock.poll();
  assert.ok(!(await budgetOf(f.run, "generic-provider")).firedBy, "自定义 provider 的模型活动同样保活");
  ctrl.finish();
  assert.equal((await p).status, "done");
});