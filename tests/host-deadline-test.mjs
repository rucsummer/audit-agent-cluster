// N2 行为回归：只用临时项目、真实 Harness/SQLite 与 faux 模型；时钟/计时器替身仅在测试边界。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { LiveDoc, InboxDoc, defineTask } from "@earendil-works/pi-durable";
import { openRun, dispatch, dispatchContinue, findAnchor, abandonRequest, RunLedger, armResumeTimeouts, watchCompactionFailures } from "../src/host.mjs";

const realTimeout = globalThis.setTimeout;
const pause = (ms = 20) => new Promise((r) => realTimeout(r, ms));
const until = async (fn) => {
  for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await pause(); }
  throw new Error("测试边界未就绪");
};
const hung = () => (_ctx, opts) => new Promise((_resolve, reject) => {
  if (opts?.signal?.aborted) return reject(new Error("aborted"));
  opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
});
const answer = () => fauxAssistantMessage([fauxText("完成")]);
const modelsFor = (responses) => {
  const faux = fauxProvider({ provider: "default", tokensPerSecond: 100000, models: [
    { id: "qwen-max", contextWindow: 256000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    { id: "deepseek-reasoner", contextWindow: 128000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  ] });
  faux.setResponses(responses);
  const models = createModels(); models.setProvider(faux.provider); return models;
};
const ledger = (run) => run.root.commit(async (tx) => JSON.parse(JSON.stringify(await tx.doc(RunLedger, run.root.id))), run.ctx);
const budget = async (run, rid) => Object.values((await ledger(run)).deadlines ?? {}).find((b) => b.requestId === rid);

// 只替换宿主直接创建的 timer，不改变真实引擎的调度、流式响应或 SQLite commit。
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
  for (const name of ["clearTimeout", "clearInterval"]) globalThis[name] = (h) => {
    if (!timers.delete(h)) saved[name](h);
  };
  Date.now = () => wall;
  return {
    timers, get now() { return wall; }, jump(ms) { wall += ms; },
    async poll() { for (const v of [...timers.values()]) if (v.interval) Promise.resolve(v.fn()).catch(() => {}); await pause(50); },
    async hard() { for (const [h, v] of [...timers]) if (!v.interval) { timers.delete(h); Promise.resolve(v.fn()).catch(() => {}); } await pause(50); },
    restore() { Object.assign(globalThis, { setTimeout: saved.setTimeout, clearTimeout: saved.clearTimeout, setInterval: saved.setInterval, clearInterval: saved.clearInterval }); Date.now = saved.now; },
  };
}

async function fixture(t, responses = [hung()]) {
  const dir = mkdtempSync(join(tmpdir(), "n2-host-"));
  const clock = hostClock();
  const run = await openRun(join(dir, "run"), { cwd: dir, models: modelsFor(responses), mcp: false });
  const watches = new Set();
  const watchDoc = run.harness.watchDoc.bind(run.harness);
  run.harness.watchDoc = async (...args) => {
    const w = await watchDoc(...args);
    if (!w) return w;
    watches.add(w);
    const stop = w.stop.bind(w);
    w.stop = async () => { watches.delete(w); return stop(); };
    return w;
  };
  const logs = [];
  const error = console.error;
  console.error = (...args) => { logs.push(args.join(" ")); error(...args); };
  t.after(async () => {
    await run.close().catch(() => {});
    // RED 的旧实现有未登记的 watch/timer，由测试边界兜底回收，不能污染下一用例。
    for (const w of watches) await w.stop().catch(() => {});
    clock.restore(); console.error = error;
    await run.harness.close(run.ctx).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return { run, clock, watches, logs, dir };
}
async function start(f, rid = "request", extra = {}) {
  const p = dispatch(f.run, "business-analyst", "测试", { requestId: rid, timeoutMs: 100000, idleTimeoutMs: 10000, ...extra });
  p.catch(() => {});
  const anchor = await until(() => findAnchor(f.run, rid));
  const convId = await until(async () => (await f.run.root.commit((tx) => tx.scanConversations({ ownerTaskId: anchor.id }, 1), f.run.ctx)).items[0]?.id);
  const conv = await f.run.harness.conversation(convId, f.run.ctx);
  await until(() => f.clock.timers.size >= 2);
  const recurring = [...f.clock.timers.values()].filter((timer) => timer.interval);
  assert.equal(recurring.length, 1, "子树发现与期限检查共用一个兜底定时器");
  assert.equal(recurring[0].ms, 30000, "统一兜底每 30 秒执行，不再保留 5 秒全树扫描");
  await pause(50);
  return { p, conv, rid };
}

// 延迟外部 abort 完成，让第二条期限回调到达；预算/落账仍走真实 SQLite。
function holdAborts(run) {
  const pending = [];
  const firedBeforeAbort = [];
  const wrap = (conv) => {
    if (!conv || conv.__held) return conv;
    conv.__held = true;
    const abort = conv.abort.bind(conv);
    conv.abort = async (...args) => {
      firedBeforeAbort.push(Object.values((await ledger(run)).deadlines ?? {}).map((b) => b.firedBy));
      await new Promise((r) => pending.push(r));
      return abort(...args);
    };
    return conv;
  };
  const conversation = run.harness.conversation.bind(run.harness);
  const create = run.harness.createConversation.bind(run.harness);
  run.harness.conversation = async (...a) => wrap(await conversation(...a));
  run.harness.createConversation = async (...a) => wrap(await create(...a));
  return { firedBeforeAbort, release() { for (const r of pending.splice(0)) r(); } };
}

test("idle 首次掐断持久化后，hard 回调不得改写结果、日志及 receipt", async (t) => {
  const f = await fixture(t); const held = holdAborts(f.run);
  t.after(() => held.release());
  const { p } = await start(f);
  f.clock.jump(11000); await f.clock.poll();
  f.clock.jump(100000); await f.clock.hard();
  held.release();
  const result = await p;
  assert.match(result.reason, /空闲看门狗/);
  const fault = (await ledger(f.run)).receipts.find((r) => r.mode === "fault");
  assert.equal(fault.firedBy, "idle-watchdog");
  assert.equal(fault.reason, result.reason);
  assert.equal(fault.class, "abort"); // 分类器仍用 raw reason，firedBy 独立记录。
  assert.ok(held.firedBeforeAbort.every((a) => a.includes("idle-watchdog")));
  const again = await dispatch(f.run, "business-analyst", "重取", { requestId: "request", timeoutMs: 900000 });
  assert.equal(again.firedBy, "idle-watchdog");
  assert.equal(again.reason, result.reason);
  assert.equal((await ledger(f.run)).receipts.filter((r) => r.mode === "fault").length, 1);
  assert.equal(f.logs.filter((s) => /abort 会话/.test(s)).length, 1);
});

for (const [name, hard, idle, want] of [["idle 较早", 100000, 10000, "idle-watchdog"], ["hard 较早", 10000, 100000, "hard-timeout"], ["平手", 10000, 10000, "hard-timeout"]]) {
  test(`睡眠跨越两条期限，首次 poll 选择${name}而非 timer 顺序`, async (t) => {
    const f = await fixture(t); const { p } = await start(f, "request", { timeoutMs: hard, idleTimeoutMs: idle });
    f.clock.jump(200000); await f.clock.poll();
    const result = await Promise.race([p, pause(300).then(() => null)]);
    assert.ok(result, "首次 poll 必须直接 abort，不能等 hard timer");
    assert.equal((await budget(f.run, "request"))?.firedBy, want);
    assert.match(result.reason, want === "idle-watchdog" ? /空闲看门狗/ : /硬超时/);
  });
}

test("同一 request 重取不得重新赠送预算，dispatchContinue 新 request 有新预算", async (t) => {
  const f = await fixture(t, [answer(), answer()]);
  const a = await dispatch(f.run, "business-analyst", "测试", { requestId: "same", timeoutMs: 10000 });
  const before = await budget(f.run, "same"); assert.ok(before, "普通提交必须持久化预算");
  f.clock.jump(8000);
  const again = await dispatch(f.run, "business-analyst", "测试", { requestId: "same", timeoutMs: 90000 });
  assert.equal(again.conversationId, a.conversationId);
  assert.equal((await budget(f.run, "same")).deadlineAt, before.deadlineAt);
  await dispatchContinue(f.run, a.conversationId, "business-analyst", "续跑", { requestId: "new", timeoutMs: 10000 });
  assert.equal((await budget(f.run, "new")).startedAt, f.clock.now);
  assert.equal((await budget(f.run, "new")).deadlineAt, f.clock.now + 10000);
  assert.equal(f.clock.timers.size, 0);
  assert.equal(f.watches.size, 0);
});

test("重新挂 watch 的初始快照不能续命，父 LiveDoc 真变化必须持久化且不延长 hard", async (t) => {
  const f = await fixture(t); const { p, conv } = await start(f);
  const before = await budget(f.run, "request"); assert.ok(before);
  f.clock.jump(7000);
  await watchCompactionFailures(f.run, conv, { agentName: "business-analyst", rid: "request" });
  await pause();
  assert.equal((await budget(f.run, "request")).lastProgressAt, before.lastProgressAt);
  await conv.commit(async (tx) => { (await tx.doc(LiveDoc, conv.id)).probe = 1; }, f.run.ctx);
  await f.clock.poll();
  const progress = await budget(f.run, "request");
  assert.equal(progress.lastProgressAt, f.clock.now);
  assert.equal(progress.deadlineAt, before.deadlineAt);
  f.clock.jump(7000); await f.clock.poll();
  assert.equal((await budget(f.run, "request")).firedBy, undefined);
  f.clock.jump(100000); await f.clock.hard(); await p;
});

const Probe = defineTask({ name: "n2.probe", version: 1, initial: () => ({ phase: "idle" }), phases: { idle: async () => {} } });
test("子会话初始快照不续命，真实进展 rollup 落盘且不延长 hard", async (t) => {
  const f = await fixture(t);
  const conv = await f.run.harness.createConversation({ ownership: { kind: "conversation", conversationId: f.run.root.id }, agent: { model: { provider: "default", modelId: "qwen-max" } } }, f.run.ctx);
  const child = await conv.commit(async (tx) => {
    const taskId = await tx.createTask(Probe, {}, { ownership: { kind: "conversation", conversationId: conv.id }, conversationId: conv.id, abandonOnRestart: true });
    return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
  }, f.run.ctx);
  await f.run.root.commit(async (tx) => { (await tx.doc(LiveDoc, child)).probe = 0; }, f.run.ctx);
  const p = dispatchContinue(f.run, conv.id, "business-analyst", "测试", { requestId: "child", timeoutMs: 100000, idleTimeoutMs: 10000 }); p.catch(() => {});
  await until(() => f.clock.timers.size >= 2); await pause(50);
  const before = await budget(f.run, "child"); assert.ok(before);
  assert.ok(before.liveFps[String(child)] !== undefined, "子会话的初值必须建立基线");
  f.clock.jump(7000); await f.clock.poll();
  assert.equal((await budget(f.run, "child")).lastProgressAt, before.lastProgressAt);
  await f.run.root.commit(async (tx) => { (await tx.doc(LiveDoc, child)).probe = 2; }, f.run.ctx);
  await f.clock.poll();
  assert.equal((await budget(f.run, "child")).lastProgressAt, f.clock.now);
  f.clock.jump(7000); await f.clock.poll();
  assert.equal((await budget(f.run, "child")).firedBy, undefined);
  assert.equal((await budget(f.run, "child")).deadlineAt, before.deadlineAt);
  f.clock.jump(100000); await f.clock.hard(); await p;
});

test("close 回收在飞 dispatch 的 timers/watches，晚完成的扫描不能重新挂 watch", async (t) => {
  const f = await fixture(t); const { p } = await start(f);
  await f.run.close();
  await f.clock.poll();
  assert.equal(f.clock.timers.size, 0);
  assert.equal(f.watches.size, 0);
  await f.run.harness.close(f.run.ctx);
  await p.catch(() => {});
});

test("wait 抛错时也摘掉父子 watches 与所有 timers", async (t) => {
  const f = await fixture(t);
  // C06 后派发路径经 tx.commit 建会话+harness.conversation(id) 取回（createConversation 不再是派发缝）——
  // 探针改挂 harness.conversation：wait 抛错的注入语义不变（仍测「落定失败即清理」的真实行为）。
  const getConv = f.run.harness.conversation.bind(f.run.harness);
  f.run.harness.conversation = async (...a) => {
    const conv = await getConv(...a); const submit = conv.submit.bind(conv);
    conv.submit = async (...args) => { const s = await submit(...args); s.wait = async () => { throw new Error("wait failed"); }; return s; };
    return conv;
  };
  await assert.rejects(dispatch(f.run, "business-analyst", "测试", { requestId: "error" }), /wait failed/);
  await pause(50);
  assert.equal(f.clock.timers.size, 0);
  assert.equal(f.watches.size, 0);
});

for (const [name, timeoutMs, idleTimeoutMs, fired, leap] of [["idle 先过期", 100000, 10000, "idle-watchdog", 200000], ["平手 hard", 10000, 10000, "hard-timeout", 200000], ["仅 idle 过期", 100000, 10000, "idle-watchdog", 20000]]) {
  test(`program 首次恢复 poll 不用新快照续命：${name}`, async (t) => {
    const f = await fixture(t);
    const taskId = await f.run.root.commit((tx) => tx.createTask(f.run.programTask, { jobId: "program", agent: "business-analyst", prompt: "测试", timeoutMs, idleTimeoutMs, pollMs: 50, maxRetries: 0 }, { ownership: { kind: "conversation", conversationId: f.run.root.id } }), f.run.ctx);
    const cp = await until(async () => { const r = await f.run.harness.getTask(taskId, f.run.ctx); return r?.state?.checkpoint?.phase === "poll" ? r.state.checkpoint : null; });
    f.clock.jump(leap);
    const aborted = await until(async () => { const r = await f.run.harness.getTask(taskId, f.run.ctx); return r?.state?.checkpoint?.fired || r?.state?.status === "terminal" ? r : null; });
    assert.equal(aborted.state.checkpoint?.fired ?? aborted.state.outcome?.result?.firedBy, fired);
    const rec = await until(async () => { f.clock.jump(100); const r = await f.run.harness.getTask(taskId, f.run.ctx); return r?.state?.status === "terminal" ? r : null; });
    assert.equal(rec.state.outcome.result.firedBy, fired);
    assert.match(rec.state.outcome.result.reason, fired === "idle-watchdog" ? /空闲看门狗/ : /硬超时/);
    const fault = (await ledger(f.run)).receipts.find((r) => r.mode === "fault");
    assert.equal(fault.reason, rec.state.outcome.result.reason);
    assert.equal((await budget(f.run, "program")).deadlineAt, cp.deadlineAt);
  });
}

test("旧 program 仅有 checkpoint 时，resume 不得用子 generation 角色预算覆盖期限", async (t) => {
  const f = await fixture(t);
  const taskId = await f.run.root.commit((tx) => tx.createTask(f.run.programTask, { jobId: "legacy-program", agent: "business-analyst", prompt: "测试", timeoutMs: 100000, idleTimeoutMs: 10000, pollMs: 5000, maxRetries: 0 }, { ownership: { kind: "conversation", conversationId: f.run.root.id } }), f.run.ctx);
  const cp = await until(async () => { const r = await f.run.harness.getTask(taskId, f.run.ctx); return r?.state?.checkpoint?.phase === "poll" ? r.state.checkpoint : null; });
  await f.run.root.commit(async (tx) => { delete (await tx.doc(RunLedger, f.run.root.id)).deadlines[JSON.stringify([cp.conversationId, cp.requestId])]; }, f.run.ctx);
  f.clock.jump(20000);
  await armResumeTimeouts(f.run);
  const b = await budget(f.run, "legacy-program");
  assert.equal(b.deadlineAt, cp.deadlineAt);
  assert.equal(b.firedBy, "idle-watchdog");
});

test("program 子会话真进展持续 rollup 到 checkpoint，但 hard 不延期", async (t) => {
  const f = await fixture(t);
  const taskId = await f.run.root.commit((tx) => tx.createTask(f.run.programTask, { jobId: "program-child", agent: "business-analyst", prompt: "测试", timeoutMs: 30000, idleTimeoutMs: 10000, pollMs: 50, maxRetries: 0 }, { ownership: { kind: "conversation", conversationId: f.run.root.id } }), f.run.ctx);
  const cp = await until(async () => { const r = await f.run.harness.getTask(taskId, f.run.ctx); return r?.state?.checkpoint?.phase === "poll" ? r.state.checkpoint : null; });
  const conv = await f.run.harness.conversation(cp.conversationId, f.run.ctx);
  const child = await conv.commit(async (tx) => {
    const owner = await tx.createTask(Probe, {}, { ownership: { kind: "conversation", conversationId: conv.id }, conversationId: conv.id, abandonOnRestart: true });
    return (await tx.createConversation({ ownership: { kind: "task", taskId: owner } })).id;
  }, f.run.ctx);
  await f.run.root.commit(async (tx) => { (await tx.doc(LiveDoc, child)).probe = 0; }, f.run.ctx);
  f.clock.jump(100);
  await until(async () => (await budget(f.run, "program-child")).liveFps[String(child)] !== undefined);
  for (let i = 1; i <= 4; i++) {
    f.clock.jump(7000);
    await f.run.root.commit(async (tx) => { (await tx.doc(LiveDoc, child)).probe = i; }, f.run.ctx);
    await until(async () => (await budget(f.run, "program-child")).lastProgressAt === f.clock.now);
    const current = await f.run.harness.getTask(taskId, f.run.ctx);
    assert.equal(current.state.checkpoint.lastProgressAt, f.clock.now);
    assert.equal(current.state.checkpoint.fired, undefined);
    assert.equal(current.state.checkpoint.deadlineAt, cp.deadlineAt);
  }
  f.clock.jump(2000);
  const terminal = await until(async () => { const r = await f.run.harness.getTask(taskId, f.run.ctx); return r.state.status === "terminal" ? r : null; });
  assert.equal(terminal.state.outcome.result.firedBy, "hard-timeout");
});

test("resume 立即核对持久记录，不重置已过期预算且不 abort root", async (t) => {
  const f = await fixture(t); const { p } = await start(f);
  const before = await budget(f.run, "request"); assert.ok(before);
  f.clock.jump(200000);
  await armResumeTimeouts(f.run);
  const result = await Promise.race([p, pause(300).then(() => null)]);
  assert.ok(result, "补挂入口应立即检查而非创建零延迟 timer 后返回");
  assert.equal((await budget(f.run, "request")).deadlineAt, before.deadlineAt);
  assert.equal((await budget(f.run, "request")).firedBy, "idle-watchdog");
  assert.equal((await f.run.harness.inspect(f.run.ctx)).tasks.some((x) => x.record.conversationId === f.run.root.id && x.state.kind === "aborted"), false);
});

test("持续真实进展只延长 idle，hard 绝对期限仍准时掐断", async (t) => {
  const f = await fixture(t); const { p, conv } = await start(f, "progress", { timeoutMs: 30000 });
  for (let i = 1; i <= 4; i++) {
    f.clock.jump(7000);
    await conv.commit(async (tx) => { (await tx.doc(LiveDoc, conv.id)).probe = i; }, f.run.ctx);
    await f.clock.poll();
    assert.equal((await budget(f.run, "progress")).firedBy, undefined);
  }
  f.clock.jump(3000); await f.clock.poll();
  const result = await p;
  assert.equal(result.firedBy, "hard-timeout");
  assert.match(result.reason, /硬超时/);
  assert.equal(f.clock.timers.size, 0);
  assert.equal(f.watches.size, 0);
});

test("真实 close→reopen→同 request 重取，不重置已过期在飞预算", async (t) => {
  const f = await fixture(t); const { p } = await start(f, "recover");
  const before = await budget(f.run, "recover");
  await f.run.close(); await f.run.harness.close(f.run.ctx); await p.catch(() => {});
  f.clock.jump(200000);
  const run2 = await openRun(join(f.dir, "run"), { cwd: f.dir, models: modelsFor([hung()]), mcp: false });
  try {
    const result = await dispatch(run2, "business-analyst", "重取", { requestId: "recover", timeoutMs: 900000 });
    assert.equal((await budget(run2, "recover")).deadlineAt, before.deadlineAt);
    assert.equal(result.firedBy, "idle-watchdog");
    assert.match(result.reason, /空闲看门狗/);
    assert.equal(f.clock.timers.size, 0);
  } finally { await run2.close(); await run2.harness.close(run2.ctx); }
});

test("真实 close→reopen：续起的旧会话由 abandonRequest 停住，停后无在跑也无排队", async (t) => {
  const f = await fixture(t); const { p } = await start(f, "orphan");
  await f.run.close(); await f.run.harness.close(f.run.ctx); await p.catch(() => {});
  const run2 = await openRun(join(f.dir, "run"), { cwd: f.dir, models: modelsFor([hung()]), mcp: false });
  try {
    assert.equal(await abandonRequest(run2, "无此请求"), "none");
    const anchor = await findAnchor(run2, "orphan");
    const convId = (await run2.root.commit((tx) => tx.scanConversations({ ownerTaskId: anchor.id }, 1), run2.ctx)).items[0].id;
    await until(async () => (await run2.harness.snapshot(LiveDoc, convId, run2.ctx))?.run);
    assert.equal(await abandonRequest(run2, "orphan"), "aborted");
    assert.equal((await run2.harness.snapshot(LiveDoc, convId, run2.ctx))?.run, undefined);
    assert.equal((await run2.harness.inspect(run2.ctx)).submissions.some((s) => s.conversationId === convId && ["queued", "placed"].includes(s.status)), false);
    assert.equal(await abandonRequest(run2, "orphan"), "idle");
  } finally { await run2.close(); await run2.harness.close(run2.ctx); }
});

test("legacy 无预算按 rec.startedAt+角色兜底，已过期立即 abort 且 root 不被掐", async (t) => {
  const f = await fixture(t, [hung(), hung()]);
  const conv = await f.run.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "default", modelId: "qwen-max" } } }, f.run.ctx);
  const sub = await conv.submit({ type: "input", content: "测试", requestId: "legacy" }, f.run.ctx);
  const rootSub = await f.run.root.submit({ type: "input", content: "假 root 模型", requestId: "root-test" }, f.run.ctx);
  const tasks = await until(async () => { const ins = await f.run.harness.inspect(f.run.ctx); return ins.tasks.filter((x) => x.record.kind === "pi.generation").length === 2 ? ins.tasks : null; });
  const started = tasks.find((x) => x.record.conversationId === conv.id).record.startedAt;
  f.clock.jump(20000);
  await armResumeTimeouts(f.run, { timeoutMs: 10000 });
  assert.equal((await sub.status(f.run.ctx)).status, "unanswered");
  assert.equal((await rootSub.status(f.run.ctx)).status, "placed");
  assert.equal((await budget(f.run, "legacy")).deadlineAt, started + 10000);
  assert.equal((await budget(f.run, "legacy")).firedBy, "hard-timeout");
  const fault = (await ledger(f.run)).receipts.find((r) => r.requestId === "legacy" && r.mode === "fault");
  assert.equal(fault?.firedBy, "hard-timeout", "无宿主 waiter 的恢复熔断也必须落故障 receipt");
  assert.equal(fault?.reason, "aborted（硬超时掐断）");
});

for (const ending of ["finally", "close"]) {
  test(`异步 watch 创建晚于 ${ending}，不得再 start 或遗留扫描 timer`, async (t) => {
    let finishModel;
    const f = await fixture(t, [() => new Promise((resolve) => { finishModel = () => resolve(answer()); })]);
    const { p, conv } = await start(f);
    const child = await conv.commit(async (tx) => {
      const taskId = await tx.createTask(Probe, {}, { ownership: { kind: "conversation", conversationId: conv.id }, conversationId: conv.id, abandonOnRestart: true });
      return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
    }, f.run.ctx);
    await f.run.root.commit(async (tx) => { (await tx.doc(LiveDoc, child)).probe = 0; }, f.run.ctx);
    const original = f.run.harness.watchDoc.bind(f.run.harness);
    let release, requested = false, starts = 0;
    f.run.harness.watchDoc = async (...args) => {
      const w = await original(...args);
      if (args[1] === child) {
        requested = true;
        await new Promise((r) => { release = r; });
        const start = w.start.bind(w); w.start = (...a) => { starts++; return start(...a); };
      }
      return w;
    };
    await f.clock.poll(); await until(() => requested);
    let done;
    if (ending === "finally") { finishModel(); done = p; }
    else done = f.run.close();
    await pause(50); release(); await done;
    assert.equal(starts, 0);
    assert.equal(f.clock.timers.size, 0);
    assert.equal(f.watches.size, 0);
    if (ending === "close") { finishModel(); await p.catch(() => {}); await f.run.harness.close(f.run.ctx); }
  });
}

test("resume 补挂资源随真实提交结束立即摘除，不等下一轮 timer", async (t) => {
  let finishModel;
  const f = await fixture(t, [() => new Promise((resolve) => { finishModel = () => resolve(answer()); })]);
  const conv = await f.run.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: "default", modelId: "qwen-max" } } }, f.run.ctx);
  const sub = await conv.submit({ type: "input", content: "测试", requestId: "resume-finish" }, f.run.ctx);
  await until(() => finishModel);
  await armResumeTimeouts(f.run);
  assert.ok(f.clock.timers.size > 0);
  finishModel(); await sub.wait(f.run.ctx); await pause(50);
  assert.equal(f.clock.timers.size, 0);
  assert.equal(f.watches.size, 0);
});

test("readOnly 重开只能查询，不能恢复模型或补挂 timer", async (t) => {
  const f = await fixture(t, [answer()]);
  await dispatch(f.run, "business-analyst", "测试", { requestId: "done" });
  await f.run.close(); await f.run.harness.close(f.run.ctx);
  const ro = await openRun(join(f.dir, "run"), { cwd: f.dir, models: modelsFor([() => { throw new Error("readOnly executed"); }]), mcp: false, readOnly: true });
  try {
    await assert.rejects(dispatch(ro, "business-analyst", "测试"), /readOnly/);
    assert.equal(f.clock.timers.size, 0);
    assert.ok(await budget(ro, "done"));
  } finally { await ro.close(); await ro.harness.close(ro.ctx); }
});

for (const phase of ["queued", "before-submit"]) {
  test(`close 先于 ${phase} 时不得提交或调用模型`, async (t) => {
    let calls = 0;
    const f = await fixture(t, [() => { calls++; return answer(); }]);
    let release, admitted;
    if (phase === "before-submit") {
      const commit = f.run.root.commit.bind(f.run.root);
      f.run.root.commit = async (...args) => {
        const value = await commit(...args);
        if (!admitted && Object.keys((await ledger({ ...f.run, root: { ...f.run.root, commit } })).deadlines ?? {}).length) {
          admitted = true;
          await new Promise((r) => { release = r; });
        }
        return value;
      };
    }
    const p = dispatch(f.run, "business-analyst", "测试", { requestId: `closed-${phase}` });
    p.catch(() => {});
    if (phase === "before-submit") await until(() => release);
    await f.run.close();
    release?.();
    await assert.rejects(p, /关闭/);
    assert.equal(calls, 0);
    assert.equal((await f.run.harness.inspect(f.run.ctx)).submissions.length, 0);
    assert.equal(f.clock.timers.size, 0);
  });
}

test("reopen 子会话由祖先持久进展保护，不另按 startedAt 误判 idle", async (t) => {
  const f = await fixture(t, [hung(), hung()]);
  const { p, conv } = await start(f, "ancestor", { timeoutMs: 3600000, idleTimeoutMs: 900000 });
  const childId = await conv.commit(async (tx) => {
    const owner = await tx.createTask(Probe, {}, { ownership: { kind: "conversation", conversationId: conv.id }, conversationId: conv.id });
    return (await tx.createConversation({ ownership: { kind: "task", taskId: owner }, agent: { model: { provider: "default", modelId: "qwen-max" } } })).id;
  }, f.run.ctx);
  const child = await f.run.harness.conversation(childId, f.run.ctx);
  const sub = await child.submit({ type: "input", content: "子任务", requestId: "long-child" }, f.run.ctx);
  await until(async () => (await f.run.harness.inspect(f.run.ctx)).tasks.some((x) => x.record.conversationId === childId && x.record.startedAt));
  await f.clock.poll();
  for (let i = 1; i <= 3; i++) {
    f.clock.jump(420000);
    await child.commit(async (tx) => { (await tx.doc(LiveDoc, childId)).probe = i; }, f.run.ctx);
    await f.clock.poll();
    assert.equal((await budget(f.run, "ancestor")).lastProgressAt, f.clock.now);
  }
  const before = await budget(f.run, "ancestor");
  await f.run.close(); await f.run.harness.close(f.run.ctx); await p.catch(() => {});
  f.clock.jump(60000);
  const run2 = await openRun(join(f.dir, "run"), { cwd: f.dir, models: modelsFor([hung(), hung()]), mcp: false });
  try {
    assert.equal((await (await run2.harness.submission(sub.id, run2.ctx)).status(run2.ctx)).status, "placed");
    assert.equal((await budget(run2, "ancestor")).firedBy, undefined);
    assert.ok((await budget(run2, "ancestor")).lastProgressAt >= before.lastProgressAt);
  } finally { await run2.close(); await run2.harness.close(run2.ctx); }
});

test("进程直接退出后两条过期请求必须先全标取消，再允许恢复任何模型", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "n2-crash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = `
    import { openRun, dispatch, RunLedger } from './src/host.mjs';
    import { createModels } from '@earendil-works/pi-ai/models';
    import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
    const started = Date.now() - 200000; Date.now = () => started;
    let calls = 0;
    const faux = fauxProvider({ provider:'default', models:[
      {id:'qwen-max',contextWindow:256000,maxTokens:32768,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}},
      {id:'deepseek-reasoner',contextWindow:128000,maxTokens:32768,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}
    ] });
    const hang = (_ctx, opts) => new Promise((_resolve, reject) => { calls++; opts.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}); });
    faux.setResponses([hang,hang]); const models=createModels(); models.setProvider(faux.provider);
    const run=await openRun(process.argv[1],{cwd:process.argv[1],models,mcp:false});
    dispatch(run,'business-analyst','一',{requestId:'expired-a',timeoutMs:100000,idleTimeoutMs:10000}).catch(()=>{});
    dispatch(run,'business-analyst','二',{requestId:'expired-b',timeoutMs:100000,idleTimeoutMs:10000}).catch(()=>{});
    for(let i=0;i<100;i++) {
      const b=await run.root.commit(async tx=>JSON.parse(JSON.stringify(await tx.doc(RunLedger,run.root.id))),run.ctx);
      if(calls===2 && Object.keys(b.deadlines).length===2) { process.stdout.write('READY'); process.exit(0); }
      await new Promise(r=>setTimeout(r,20));
    }
    process.exit(2);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source, join(dir, "run")], {
    cwd: dirname(dirname(fileURLToPath(import.meta.url))), encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "READY");
  let calls = 0;
  const resume = (_ctx, opts) => { calls++; return hung()(_ctx, opts); };
  const run = await openRun(join(dir, "run"), { cwd: dir, models: modelsFor([resume, resume]), mcp: false });
  try {
    await pause(50);
    assert.equal(calls, 0, "不得在第二条取消前偷偷调用模型");
    assert.equal((await budget(run, "expired-a")).firedBy, "idle-watchdog");
    assert.equal((await budget(run, "expired-b")).firedBy, "idle-watchdog");
  } finally { await run.close(); await run.harness.close(run.ctx); }
});

async function ownedConversation(run, parent, background = false) {
  const id = await parent.commit(async (tx) => {
    const owner = await tx.createTask(Probe, {}, { ownership: { kind: "conversation", conversationId: parent.id }, conversationId: parent.id, background });
    return (await tx.createConversation({ ownership: { kind: "task", taskId: owner }, agent: { model: { provider: "default", modelId: "qwen-max" } } })).id;
  }, run.ctx);
  return run.harness.conversation(id, run.ctx);
}

// 捕获越过 background owner 的取消/兜底，且不把 background 的可见进展从 rollup 删除。
test("ordinary 取消与 resume 兜底不跨 background owner，和 native control 一致", async (t) => {
  for (const mode of ["native", "host"]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, [hung(), hung()]);
      const { p, conv } = await start(f, "ordinary-parent");
      const background = await ownedConversation(f.run, conv, true);
      const child = await ownedConversation(f.run, background);
      const placed = await child.submit({ type: "input", content: "后台普通子请求", requestId: "background-placed" }, f.run.ctx);
      const queued = await child.submit({ type: "input", content: "后台队列", requestId: "background-queued" }, f.run.ctx);
      await until(async () => (await placed.status(f.run.ctx)).status === "placed");
      await f.clock.poll();
      f.clock.jump(7000);
      await child.commit(async (tx) => { (await tx.doc(LiveDoc, child.id)).backgroundProgress = 1; }, f.run.ctx);
      await f.clock.poll();
      assert.equal((await budget(f.run, "ordinary-parent")).lastProgressAt, f.clock.now);
      if (mode === "native") await conv.abort(f.run.ctx);
      else { f.clock.jump(200000); await armResumeTimeouts(f.run, { timeoutMs: 10000 }); }
      await p;
      assert.equal((await placed.status(f.run.ctx)).status, "placed", "普通 generation 的 background 祖先必须受保护");
      assert.equal((await queued.status(f.run.ctx)).status, "queued");
      assert.equal(await budget(f.run, "background-placed"), undefined, "不可给 background 子树补普通旧预算");
    });
  }
});

// queued write 含 model-facing entry，不能用所有 queued submission 的粗粒度预标记取消。
test("过期 ordinary 范围只撤 input，普通及 background queued write 元数据与 native control 一致", async (t) => {
  for (const mode of ["native", "host"]) {
    await t.test(mode, async (t) => {
      const f = await fixture(t, [hung(), hung()]);
      const { p, conv } = await start(f, "write-parent");
      const child = await ownedConversation(f.run, conv, true);
      await child.submit({ type: "input", content: "后台", requestId: "write-background" }, f.run.ctx);
      const writes = [];
      for (const target of [conv, child]) {
        const entry = { kind: "n2.queued-write", model: [{ role: "user", content: [{ type: "text", text: "保留原文" }] }], data: { marker: target.id } };
        const sub = await target.submit({ type: "write", entry, requestId: `write-${target.id}` }, f.run.ctx);
        assert.equal((await sub.status(f.run.ctx)).status, "queued");
        const item = (await f.run.harness.snapshot(InboxDoc, target.id, f.run.ctx)).items.find((x) => x.id === sub.id);
        writes.push({ target, sub, item });
      }
      const input = await conv.submit({ type: "input", content: "须撤销", requestId: "withdraw-input" }, f.run.ctx);
      if (mode === "native") await conv.abort(f.run.ctx);
      else { f.clock.jump(200000); await armResumeTimeouts(f.run); }
      await p;
      assert.equal((await input.status(f.run.ctx)).status, "unanswered");
      for (const { target, sub, item } of writes) {
        assert.equal((await sub.status(f.run.ctx)).status, "queued", "queued write 不属于普通 input 撤销范围");
        assert.deepEqual((await f.run.harness.snapshot(InboxDoc, target.id, f.run.ctx)).items.find((x) => x.id === sub.id), item);
      }
    });
  }
});

// 真子进程直接退出，不调用 close；仅把临时预算的起点置于 200s 前，无 OS 挂起注入。
function crashBudgetFixture(t, { child = false, hard = 10000, idle = 100000, queuedHard = 10000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "n2-owned-crash-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = `
    import { openRun, dispatch, dispatchContinue, findAnchor, RunLedger } from './src/host.mjs';
    import { defineTask } from '@earendil-works/pi-durable';
    import { createModels } from '@earendil-works/pi-ai/models';
    import { fauxProvider } from '@earendil-works/pi-ai/providers/faux';
    const started=Date.now()-200000; Date.now=()=>started;
    let calls=0;
    const faux=fauxProvider({provider:'default',models:[
      {id:'qwen-max',contextWindow:256000,maxTokens:32768,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}},
      {id:'deepseek-reasoner',contextWindow:128000,maxTokens:32768,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}
    ]});
    const hang=(_ctx,opts)=>new Promise((_resolve,reject)=>{calls++;opts.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});});
    faux.setResponses([hang,hang]); const models=createModels();models.setProvider(faux.provider);
    const run=await openRun(process.argv[1],{cwd:process.argv[1],models,mcp:false});
    dispatch(run,'business-analyst','健康父请求',{requestId:'healthy-parent',timeoutMs:3600000,idleTimeoutMs:3600000}).catch(()=>{});
    let parent;
    for(let i=0;i<100;i++) {
      const a=await findAnchor(run,'healthy-parent');
      if(a) { const c=await run.root.commit(tx=>tx.scanConversations({ownerTaskId:a.id},1),run.ctx);if(c.items[0]) parent=await run.harness.conversation(c.items[0].id,run.ctx); }
      if(parent && calls===1) break;
      await new Promise(r=>setTimeout(r,20));
    }
    if(!parent || calls!==1) process.exit(2);
    let target=parent;
    if(${child}) {
      const Probe=defineTask({name:'n2.crash-owner',version:1,initial:()=>({phase:'idle'}),phases:{idle:async()=>{}}});
      const id=await parent.commit(async tx=>{
        const owner=await tx.createTask(Probe,{}, {ownership:{kind:'conversation',conversationId:parent.id},conversationId:parent.id});
        return (await tx.createConversation({ownership:{kind:'task',taskId:owner},agent:{model:{provider:'default',modelId:'qwen-max'}}})).id;
      },run.ctx);
      target=await run.harness.conversation(id,run.ctx);
    }
    // 让过期 placed peer 排在 queued 之前，检验首个 conv.abort 不会抢在后续撤回前开火。
    if(!${child} && ${queuedHard}===10000) {
      dispatch(run,'business-analyst','独立过期',{requestId:'expired-peer',timeoutMs:10000,idleTimeoutMs:3600000}).catch(()=>{});
      for(let i=0;i<100 && calls!==2;i++) await new Promise(r=>setTimeout(r,20));
    }
    dispatchContinue(run,target.id,'business-analyst','独立请求预算',{requestId:'own-request',timeoutMs:${child ? hard : queuedHard},idleTimeoutMs:${child ? idle : 3600000}}).catch(()=>{});
    for(let i=0;i<100;i++) {
      const ins=await run.harness.inspect(run.ctx);
      const b=await run.root.commit(async tx=>JSON.parse(JSON.stringify(await tx.doc(RunLedger,run.root.id))),run.ctx);
      const own=ins.submissions.find(s=>s.requestId==='own-request');
      const peerReady=${child} || ${queuedHard}!==10000 || ins.submissions.some(s=>s.requestId==='expired-peer' && s.status==='placed');
      if(own?.status===(${child}?'placed':'queued') && Object.values(b.deadlines).some(x=>x.requestId==='own-request') && peerReady && calls===2) {
        process.stdout.write(JSON.stringify({started,conversationId:target.id,submissionId:own.id,parentId:parent.id}));process.exit(0);
      }
      if(!${child} && ${queuedHard}!==10000 && own?.status==='queued' && Object.values(b.deadlines).some(x=>x.requestId==='own-request') && calls===1) {
        process.stdout.write(JSON.stringify({started,conversationId:target.id,submissionId:own.id,parentId:parent.id}));process.exit(0);
      }
      await new Promise(r=>setTimeout(r,20));
    }
    process.exit(3);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", source, join(dir, "run")], {
    cwd: dirname(dirname(fileURLToPath(import.meta.url))), encoding: "utf8", timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  return { dir, ...JSON.parse(result.stdout) };
}

for (const [name, hard, idle, firedBy] of [["hard 较早", 10000, 100000, "hard-timeout"], ["idle 较早", 100000, 10000, "idle-watchdog"], ["平手 hard", 10000, 10000, "hard-timeout"]]) {
  test(`crash reopen 活祖先不能抑制子请求自身预算：${name}`, async (t) => {
    const f = crashBudgetFixture(t, { child: true, hard, idle });
    let calls = 0;
    const resumed = () => { calls++; return answer(); };
    const run = await openRun(join(f.dir, "run"), { cwd: f.dir, models: modelsFor([resumed, resumed]), mcp: false });
    try {
      await until(async () => (await budget(run, "healthy-parent"))?.settled);
      assert.equal(calls, 1, "expired child 不得调用模型，健康父请求正常完成");
      assert.equal((await (await run.harness.submission(f.submissionId, run.ctx)).status(run.ctx)).status, "unanswered");
      const b = await budget(run, "own-request");
      assert.equal(b.deadlineAt, f.started + hard);
      assert.equal(b.firedBy, firedBy);
      assert.equal((await budget(run, "healthy-parent")).firedBy, undefined);
    } finally { await run.close(); await run.harness.close(run.ctx); }
  });
}

test("crash reopen 先撤独立过期 queued input 再全局 resume，健康 placed 请求正常完成", async (t) => {
  const f = crashBudgetFixture(t);
  let calls = 0;
  const resumed = () => { calls++; return answer(); };
  const run = await openRun(join(f.dir, "run"), { cwd: f.dir, models: modelsFor([resumed, resumed, resumed]), mcp: false });
  try {
    await until(async () => (await budget(run, "healthy-parent"))?.settled);
    await pause(80);
    assert.equal(calls, 1, "过期 queued input 和 placed peer 都必须在首个 resume 之前取消");
    assert.equal((await (await run.harness.submission(f.submissionId, run.ctx)).status(run.ctx)).status, "unanswered");
    const b = await budget(run, "own-request");
    assert.equal(b.deadlineAt, f.started + 10000);
    assert.equal(b.firedBy, "hard-timeout");
    assert.equal(b.settled, true);
    assert.equal((await budget(run, "healthy-parent")).firedBy, undefined);
    assert.equal((await budget(run, "expired-peer")).firedBy, "hard-timeout");
    assert.equal((await ledger(run)).receipts.filter((r) => r.requestId === "own-request" && r.firedBy === "hard-timeout").length, 1);
  } finally { await run.close(); await run.harness.close(run.ctx); }
});

test("crash reopen 未过期 queued 续跑在父请求落定后仍按剩余原预算到期", async (t) => {
  const f = crashBudgetFixture(t, { queuedHard: 250000 });
  const clock = hostClock();
  let calls = 0;
  const run = await openRun(join(f.dir, "run"), { cwd: f.dir, models: modelsFor([() => { calls++; return answer(); }, (_ctx, opts) => { calls++; return hung()(_ctx, opts); }]), mcp: false });
  try {
    await until(() => calls === 2);
    await until(async () => (await budget(run, "healthy-parent"))?.settled);
    await pause(50);
    const before = await budget(run, "own-request");
    assert.equal(before.deadlineAt, f.started + 250000);
    assert.equal(before.firedBy, undefined);
    assert.ok(clock.timers.size > 0, "父请求结束不能撤掉 queued 自身期限资源");
    clock.jump(60000); await clock.hard(); await clock.poll();
    await until(async () => (await (await run.harness.submission(f.submissionId, run.ctx)).status(run.ctx)).status === "unanswered");
    assert.equal((await budget(run, "own-request")).firedBy, "hard-timeout");
    assert.equal((await budget(run, "own-request")).deadlineAt, before.deadlineAt);
    await pause(50);
    assert.equal(clock.timers.size, 0);
  } finally { await run.close(); clock.restore(); await run.harness.close(run.ctx); }
});

test("在飞 queued 自身 hard 到期仅撤该请求，不 abort 健康 placed 父请求", async (t) => {
  let finish;
  const f = await fixture(t, [(_ctx, opts) => new Promise((resolve, reject) => {
    finish = () => resolve(answer());
    opts.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  })]);
  const { p, conv } = await start(f, "live-parent", { timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  const continuation = dispatchContinue(f.run, conv.id, "business-analyst", "队列", { requestId: "live-queued", timeoutMs: 10000, idleTimeoutMs: 100000 });
  continuation.catch(() => {});
  await until(async () => (await f.run.harness.inspect(f.run.ctx)).submissions.some((s) => s.requestId === "live-queued" && s.status === "queued"));
  f.clock.jump(20000); await f.clock.hard(); await f.clock.poll();
  const result = await continuation;
  assert.equal(result.firedBy, "hard-timeout");
  const parent = (await f.run.harness.inspect(f.run.ctx)).submissions.find((s) => s.requestId === "live-parent");
  assert.equal(parent?.status, "placed", "queued expiry 不得 conv.abort 健康当前请求");
  finish(); assert.equal((await p).status, "done");
});

// 祖先只能替代旧 idle 探活，不能连带抹掉 startedAt 派生的旧 hard 期限。
test("活祖先保护旧子任务 idle 时仍保留 legacy hard 熔断", async (t) => {
  const f = await fixture(t, [hung(), hung()]);
  const { conv } = await start(f, "legacy-hard-parent", { timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  const child = await ownedConversation(f.run, conv);
  await child.configure({ instructions: "测试旧任务：无角色契约，使用恢复 fallback。" }, f.run.ctx);
  const sub = await child.submit({ type: "input", content: "旧子任务", requestId: "legacy-hard-child" }, f.run.ctx);
  await until(async () => (await f.run.harness.inspect(f.run.ctx)).tasks.some((x) => x.record.conversationId === child.id && x.record.startedAt));
  f.clock.jump(20000);
  await armResumeTimeouts(f.run, { timeoutMs: 10000 });
  assert.equal((await sub.status(f.run.ctx)).status, "unanswered", "ancestor 不得吞掉旧 hard deadline");
  assert.equal((await budget(f.run, "legacy-hard-child")).firedBy, "hard-timeout");
  assert.equal((await f.run.harness.inspect(f.run.ctx)).submissions.find((s) => s.requestId === "legacy-hard-parent")?.status, "placed");
});

// 期限只属于本 request：检查到取消之间旧请求落定、同会话新请求开跑，取消不得落到新请求上。
test("旧请求期限的取消不得掐断检查后同会话新开的请求", async (t) => {
  let releaseA;
  let abortedB = false;
  const slowA = () => (_ctx, opts) => new Promise((resolve, reject) => {
    releaseA = () => resolve(answer());
    opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
  const hungB = () => (_ctx, opts) => new Promise((_resolve, reject) => {
    opts?.signal?.addEventListener("abort", () => { abortedB = true; reject(new Error("aborted")); }, { once: true });
  });
  const f = await fixture(t, [slowA(), hungB()]);
  const { conv } = await start(f, "A");
  const inspect = f.run.harness.inspect.bind(f.run.harness);
  const placed = async (rid) => (await inspect(f.run.ctx)).submissions.some((s) => s.requestId === rid && s.status === "placed");
  let raced = false;
  f.run.harness.inspect = async (...args) => {
    const stale = await inspect(...args);
    if (raced || !stale.submissions.some((s) => s.requestId === "A" && s.status === "placed") || !(await budget(f.run, "A"))?.firedBy) return stale;
    raced = true;
    releaseA();
    await until(async () => !(await inspect(f.run.ctx)).submissions.some((s) => s.requestId === "A"));
    dispatchContinue(f.run, conv.id, "business-analyst", "续跑", { requestId: "B", timeoutMs: 100000, idleTimeoutMs: 100000 }).catch(() => {});
    await until(() => placed("B"));
    return stale;
  };
  f.clock.jump(11000); await f.clock.poll();
  await until(() => raced);
  await pause(300);
  assert.equal(abortedB, false, "新请求的模型调用被旧期限中止");
  assert.ok(await placed("B"), "新请求必须仍在飞");
  assert.equal((await budget(f.run, "B"))?.firedBy, undefined);
});

test("resume 熔断过期 placed 请求时不得撤走同会话他人的未过期 queued 请求", async (t) => {
  const f = await fixture(t, [hung(), hung()]);
  const { conv } = await start(f, "expired-placed", { timeoutMs: 10000, idleTimeoutMs: 3600000 });
  const queued = dispatchContinue(f.run, conv.id, "business-analyst", "队列", { requestId: "healthy-queued", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  queued.catch(() => {});
  await until(async () => (await f.run.harness.inspect(f.run.ctx)).submissions.some((s) => s.requestId === "healthy-queued" && s.status === "queued"));
  f.clock.jump(20000);
  await armResumeTimeouts(f.run, { timeoutMs: 10000 });
  await until(async () => !(await f.run.harness.inspect(f.run.ctx)).submissions.some((s) => s.requestId === "expired-placed"));
  const healthy = (await f.run.harness.inspect(f.run.ctx)).submissions.find((s) => s.requestId === "healthy-queued");
  assert.ok(healthy, "他人未过期 queued 请求被一并撤走");
  assert.equal((await budget(f.run, "healthy-queued"))?.firedBy, undefined);
  await until(async () => (await f.run.harness.inspect(f.run.ctx)).submissions.some((s) => s.requestId === "healthy-queued" && s.status === "placed"));
});

test("在飞 placed 请求期限掐断时，同会话有自身预算的 queued 请求不随之撤销", async (t) => {
  const f = await fixture(t, [hung(), hung()]);
  const { p, conv } = await start(f, "live-expired", { timeoutMs: 100000, idleTimeoutMs: 10000 });
  const queued = dispatchContinue(f.run, conv.id, "business-analyst", "队列", { requestId: "live-healthy", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  queued.catch(() => {});
  await until(async () => (await f.run.harness.inspect(f.run.ctx)).submissions.some((s) => s.requestId === "live-healthy" && s.status === "queued"));
  f.clock.jump(11000); await f.clock.poll();
  assert.match((await p).reason, /空闲看门狗/);
  const healthy = (await f.run.harness.inspect(f.run.ctx)).submissions.find((s) => s.requestId === "live-healthy");
  assert.ok(healthy, "有自身预算的排队请求被旧期限撤走");
  assert.equal((await budget(f.run, "live-healthy"))?.firedBy, undefined);
});

// 工具不理会 abort 信号时，期限取消须等 generation 排空；只标记就返回会让 program poll 空转直至引擎判故障。
test("program 期限掐断遇到不响应中止的长工具，按超时落定而非 poll 空转故障", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "n2-spin-"));
  const run = await openRun(join(dir, "run"), { cwd: dir, mcp: false, models: modelsFor([
    fauxAssistantMessage([fauxToolCall("jupyter", { action: "list_kernels" })], { stopReason: "toolUse" }),
    answer(),
  ]) });
  t.after(async () => { await run.close().catch(() => {}); await run.harness.close(run.ctx).catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  run.mcpJupyter.callTool = async () => { await pause(1500); return { text: "ok", isError: false }; };
  const taskId = await run.root.commit((tx) => tx.createTask(run.programTask, { jobId: "n2:spin", agent: "audit-scientist", prompt: "x", timeoutMs: 300, pollMs: 100, maxRetries: 0 }, { ownership: { kind: "conversation", conversationId: run.root.id } }), run.ctx);
  const rec = await run.harness.waitForTask(taskId, run.ctx);
  assert.equal(rec.state.outcome.status, "completed", JSON.stringify(rec.state.outcome));
  assert.equal(rec.state.outcome.result.status, "unanswered");
  assert.equal(rec.state.outcome.result.firedBy, "hard-timeout");
});

// abortTask 结束 run 不跑边界：同会话有自身预算的 queued 请求若不接上，会一直排队到自己 idle 到期。
test("期限掐断后，同会话有自身预算的 queued 请求被接上跑完", async (t) => {
  const f = await fixture(t, [hung(), answer()]);
  const { p, conv } = await start(f, "stranding-A");
  const queued = dispatchContinue(f.run, conv.id, "business-analyst", "队列", { requestId: "stranding-B", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  queued.catch(() => {});
  await until(async () => (await f.run.harness.inspect(f.run.ctx)).submissions.some((s) => s.requestId === "stranding-B" && s.status === "queued"));
  f.clock.jump(11000); await f.clock.poll();
  assert.match((await p).reason, /空闲看门狗/);
  const result = await Promise.race([queued, pause(3000).then(() => "pending")]);
  assert.equal(result?.status, "done", `排队请求被搁浅：${JSON.stringify(result)}`);
  const entries = (await f.run.root.commit((tx) => tx.scanEntries({ conversationId: conv.id }, 100), f.run.ctx)).items;
  assert.deepEqual(entries.filter((e) => e.kind === "pi.user").map((e) => e.model[0].content).sort(), ["测试", "队列"].sort(), "接续不得多塞用户消息");
  assert.deepEqual(entries.filter((e) => e.kind === "audit.requeue").map((e) => e.model), [[]]);
});

// 清扫须先列 queued 再读预算：预算先于 submit 落盘，反过来读会把夹缝里新到的独立请求当成无预算撤走。
test("清扫与新请求夹缝：先读预算后列队列不得误撤独立请求", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "n2-sweep-"));
  const clock = hostClock();
  const run = await openRun(join(dir, "run"), { cwd: dir, mcp: false, models: modelsFor([
    fauxAssistantMessage([fauxToolCall("jupyter", { action: "list_kernels" })], { stopReason: "toolUse" }), hung(), hung(),
  ]) });
  t.after(async () => { await run.close().catch(() => {}); clock.restore(); await run.harness.close(run.ctx).catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  run.mcpJupyter.callTool = async () => { await pause(1500); return { text: "ok", isError: false }; };
  const p = dispatch(run, "audit-scientist", "测试", { requestId: "sweep-A", timeoutMs: 100000, idleTimeoutMs: 10000 });
  p.catch(() => {});
  const anchor = await until(() => findAnchor(run, "sweep-A"));
  const convId = await until(async () => (await run.root.commit((tx) => tx.scanConversations({ ownerTaskId: anchor.id }, 1), run.ctx)).items[0]?.id);
  const conv = await run.harness.conversation(convId, run.ctx);
  await until(async () => (await run.harness.snapshot(LiveDoc, conv.id, run.ctx))?.tools?.length);
  const subs = async () => (await run.harness.inspect(run.ctx)).submissions;
  const snap = run.harness.snapshot.bind(run.harness);
  let raced = false;
  let cResult;
  run.harness.snapshot = async (doc, id, ...rest) => {
    const v = await snap(doc, id, ...rest);
    if (raced || doc !== RunLedger || !Object.values(v?.deadlines ?? {}).some((b) => b.requestId === "sweep-A" && b.firedBy)) return v;
    raced = true;
    const c = dispatchContinue(run, conv.id, "audit-scientist", "新请求", { requestId: "sweep-C", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
    c.then((r) => { cResult = r; }, (e) => { cResult = String(e); });
    await until(async () => (await subs()).some((s) => s.requestId === "sweep-C"));
    return v;
  };
  clock.jump(11000); await clock.poll();
  assert.match((await p).reason, /空闲看门狗/);
  await pause(500);
  assert.equal(cResult, undefined, `独立请求被误撤：${JSON.stringify(cResult)}`);
  assert.ok((await subs()).some((s) => s.requestId === "sweep-C"));
});

// 同一条排队请求可能连续两次搁浅（前面两条都模型故障收尾）；接续键若按触发方固定，第二次会被当重放吞掉。
test("同一排队请求连续两次搁浅仍被接上", async (t) => {
  let releaseA, releaseC;
  const gateA = new Promise((r) => { releaseA = r; });
  const gateC = new Promise((r) => { releaseC = r; });
  const err = () => fauxAssistantMessage([fauxText("x")], { stopReason: "error" });
  const f = await fixture(t, [async () => { await gateA; return err(); }, async () => { await gateC; return err(); }, answer()]);
  const p = dispatch(f.run, "business-analyst", "A", { requestId: "twice-A", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  p.catch(() => {});
  const anchor = await until(() => findAnchor(f.run, "twice-A"));
  const convId = await until(async () => (await f.run.root.commit((tx) => tx.scanConversations({ ownerTaskId: anchor.id }, 1), f.run.ctx)).items[0]?.id);
  const conv = await f.run.harness.conversation(convId, f.run.ctx);
  await until(async () => (await f.run.harness.snapshot(LiveDoc, conv.id, f.run.ctx))?.run);
  // C 有自身预算但无宿主监视（如 program 任务直接提交），只能靠 B 的监视补位。
  const now = Date.now();
  await f.run.root.commit(async (tx) => { const l = await tx.doc(RunLedger, f.run.root.id); l.deadlines ??= {}; l.deadlines[JSON.stringify([conv.id, "twice-C"])] = { conversationId: conv.id, requestId: "twice-C", agentName: "x", startedAt: now, deadlineAt: now + 3600000, lastProgressAt: now, idleTimeoutMs: 3600000, liveFps: {} }; }, f.run.ctx);
  await conv.submit({ type: "input", content: "C", requestId: "twice-C" }, f.run.ctx);
  const b = dispatchContinue(f.run, conv.id, "business-analyst", "B", { requestId: "twice-B", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  let bRes; b.then((r) => { bRes = r; }, (e) => { bRes = String(e); });
  await until(async () => (await f.run.harness.inspect(f.run.ctx)).submissions.some((s) => s.requestId === "twice-B" && s.status === "queued"));
  releaseA(); await p;
  await until(async () => (await f.run.harness.inspect(f.run.ctx)).submissions.some((s) => s.requestId === "twice-C" && s.status === "placed"));
  releaseC();
  for (let i = 0; i < 30 && bRes === undefined; i++) { await f.clock.poll(); await pause(50); }
  assert.equal(bRes?.status, "done", `第二次搁浅未接上：${JSON.stringify(bRes ?? "pending")}`);
});

// 两路补位并发：后到的一路在 Q1 跑起来后才提交 requeue:Q2，该 write 只能排队；Q1 再故障收尾时它随 Q2 一起搁浅，同键重提会被去重吞掉。
test("并发补位留下的排队接续 write 搁浅后，后续补位换键接上", async (t) => {
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  const err = () => fauxAssistantMessage([fauxText("x")], { stopReason: "error" });
  const f = await fixture(t, [async () => { await gateA; return err(); }, async () => { await pause(300); return err(); }, answer()]);
  const p = dispatch(f.run, "business-analyst", "A", { requestId: "race-A", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  p.catch(() => {});
  const anchor = await until(() => findAnchor(f.run, "race-A"));
  const convId = await until(async () => (await f.run.root.commit((tx) => tx.scanConversations({ ownerTaskId: anchor.id }, 1), f.run.ctx)).items[0]?.id);
  await until(async () => (await f.run.harness.snapshot(LiveDoc, convId, f.run.ctx))?.run);
  const inspect = f.run.harness.inspect.bind(f.run.harness);
  const st = async (rid) => (await inspect(f.run.ctx)).submissions.find((s) => s.requestId === rid)?.status;
  const q1 = dispatchContinue(f.run, convId, "business-analyst", "Q1", { requestId: "race-Q1", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  q1.catch(() => {});
  await until(async () => (await st("race-Q1")) === "queued");
  const q2 = dispatchContinue(f.run, convId, "business-analyst", "Q2", { requestId: "race-Q2", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  let q2r; q2.then((r) => { q2r = r; }, (e) => { q2r = String(e); });
  await until(async () => (await st("race-Q2")) === "queued");
  let n = 0;
  f.run.harness.inspect = async (...args) => {
    const v = await inspect(...args);
    const both = ["race-Q1", "race-Q2"].every((rid) => v.submissions.some((s) => s.requestId === rid && s.status === "queued"));
    if (both && ++n === 2) { await until(async () => (await st("race-Q1")) === "placed"); return inspect(...args); }
    return v;
  };
  releaseA(); await p; await q1;
  assert.ok(n >= 2, "未复现两路并发补位");
  for (let i = 0; i < 40 && q2r === undefined; i++) { await f.clock.poll(); await pause(50); }
  assert.equal(q2r?.status, "done", `搁浅的接续未被换键接上：${JSON.stringify(q2r ?? "pending")}`);
});

// 排队的接续 write 在 Q1 的工具结果检查点被应用（done）但不起 Q2；Q1 再故障收尾，同键重提只会被去重吞掉。
test("接续 write 已在工具检查点落定而 Q2 仍排队时，后续补位换键接上", async (t) => {
  let releaseA;
  const gateA = new Promise((r) => { releaseA = r; });
  const err = () => fauxAssistantMessage([fauxText("x")], { stopReason: "error" });
  const f = await fixture(t, [async () => { await gateA; return err(); },
    fauxAssistantMessage([fauxToolCall("jupyter", { action: "list_kernels" })], { stopReason: "toolUse" }), err, answer()]);
  f.run.mcpJupyter.callTool = async () => { await pause(600); return { text: "ok", isError: false }; };
  const p = dispatch(f.run, "audit-scientist", "A", { requestId: "ck-A", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  p.catch(() => {});
  const anchor = await until(() => findAnchor(f.run, "ck-A"));
  const convId = await until(async () => (await f.run.root.commit((tx) => tx.scanConversations({ ownerTaskId: anchor.id }, 1), f.run.ctx)).items[0]?.id);
  await until(async () => (await f.run.harness.snapshot(LiveDoc, convId, f.run.ctx))?.run);
  const inspect = f.run.harness.inspect.bind(f.run.harness);
  const st = async (rid) => (await inspect(f.run.ctx)).submissions.find((s) => s.requestId === rid)?.status;
  const q1 = dispatchContinue(f.run, convId, "audit-scientist", "Q1", { requestId: "ck-Q1", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  q1.catch(() => {});
  await until(async () => (await st("ck-Q1")) === "queued");
  const q2 = dispatchContinue(f.run, convId, "audit-scientist", "Q2", { requestId: "ck-Q2", timeoutMs: 3600000, idleTimeoutMs: 3600000 });
  let q2r; q2.then((r) => { q2r = r; }, (e) => { q2r = String(e); });
  await until(async () => (await st("ck-Q2")) === "queued");
  let n = 0;
  f.run.harness.inspect = async (...args) => {
    const v = await inspect(...args);
    const both = ["ck-Q1", "ck-Q2"].every((rid) => v.submissions.some((s) => s.requestId === rid && s.status === "queued"));
    if (both && ++n === 2) { await until(async () => (await st("ck-Q1")) === "placed"); return inspect(...args); }
    return v;
  };
  releaseA(); await p; await q1;
  assert.ok(n >= 2, "未复现两路并发补位");
  for (let i = 0; i < 40 && q2r === undefined; i++) { await f.clock.poll(); await pause(50); }
  assert.equal(q2r?.status, "done", `已落定的接续 write 挡住了换键：${JSON.stringify(q2r ?? "pending")}`);
});

// abort 已生效后清扫读失败：请求已落定，调用方的再检查直接收尾，不会回到补位分支。
test("掐断后清扫读失败仍就地重试并接上独立排队请求", async (t) => {
  const f = await fixture(t, [hung(), answer()]);
  const { p, conv } = await start(f, "retry-A");
  const now = Date.now();
  await f.run.root.commit(async (tx) => { const l = await tx.doc(RunLedger, f.run.root.id); l.deadlines ??= {}; l.deadlines[JSON.stringify([conv.id, "retry-C"])] = { conversationId: conv.id, requestId: "retry-C", agentName: "x", startedAt: now, deadlineAt: now + 3600000, lastProgressAt: now, idleTimeoutMs: 3600000, liveFps: {} }; }, f.run.ctx);
  await conv.submit({ type: "input", content: "C", requestId: "retry-C" }, f.run.ctx);
  const snap = f.run.harness.snapshot.bind(f.run.harness);
  let injected = 0;
  f.run.harness.snapshot = async (doc, id, ...rest) => {
    const v = await snap(doc, id, ...rest);
    if (doc === RunLedger && !injected && Object.values(v?.deadlines ?? {}).some((b) => b.requestId === "retry-A" && b.firedBy)) { injected++; throw new Error("injected-sweep-read"); }
    return v;
  };
  f.clock.jump(11000); await f.clock.poll();
  assert.match((await p).reason, /空闲看门狗/);
  const st = async () => (await f.run.harness.inspect(f.run.ctx)).submissions.find((s) => s.requestId === "retry-C")?.status;
  for (let i = 0; i < 30 && (await st()) === "queued"; i++) { await f.clock.poll(); await pause(50); }
  assert.equal(injected, 1);
  assert.equal(await st(), "placed", "清扫失败后独立排队请求被搁浅");
});

test("LiveDoc 读失败时期限取消不得紧循环空转", async (t) => {
  const f = await fixture(t);
  const { p, conv } = await start(f, "spin-A");
  const snap = f.run.harness.snapshot.bind(f.run.harness);
  let liveReads = 0;
  f.run.harness.snapshot = async (doc, id, ...rest) => {
    if (doc === LiveDoc && id === conv.id) { liveReads++; throw new Error("injected"); }
    return snap(doc, id, ...rest);
  };
  f.clock.jump(11000); await f.clock.poll(); await pause(500);
  assert.ok(liveReads <= 3, `紧循环读了 ${liveReads} 次`);
  f.run.harness.snapshot = snap;
  f.clock.jump(1000); await f.clock.poll();
  const r = await Promise.race([p, pause(3000).then(() => "pending")]);
  assert.equal(r?.status, "unanswered");
});
