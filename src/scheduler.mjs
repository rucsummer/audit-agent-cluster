// 纯调度层：滑动窗口并发池（零 IO，可单测）
// 设计依据 eval/并发压测_20261012.md：稳态并发 6、灵活滑窗（完成即补位）、per-agent 限流。
// 纪律：本模块不碰 dispatch/存储/文件——worker 怎么派发由调用方决定（run-pilot 用 host.dispatch）。
// 并发模型：
//   - 滑动窗口：任一任务完成立即补位，在飞数 ≤ concurrency 且尽量满（"始终 5–6 个在跑"）；
//   - per-agent 上限：item.agent ?? item.lane 归队，同 agent 在飞达 perAgentCap 时**队列头部阻塞**等新槽
//     （治"一批全派同归口 agent 实际串行仍占满并发槽"）。
// 纪律：不做尾巴斩杀（tail-kill）——用户已否决，勿在本层重新引入。

/**
 * @param {Array} items 任务队列（保序；agent 归队取 item.agent ?? item.lane，皆无则不受 per-agent 上限约束）
 * @param {object} opts
 * @param {(item: any, slot: {id, idx, agent, inFlight}) => Promise<object>} opts.worker
 *   返回值即结果对象（建议带 { agent } 回执）。
 * @param {number} [opts.concurrency=6] 在飞上限（压测稳态 6）
 * @param {number} [opts.perAgentCap=2] 同 agent 在飞上限
 * @param {(evt) => void} [opts.onEvent] 事件流：start / done / metrics（供 runner 落日志）
 * @returns {Promise<{results: Array, metrics: {done, wallMs, durations, peak}}>}
 */
export async function runPool(items, { worker, concurrency = 6, perAgentCap = 2, workStealing = false, stopOnFault = false, onEvent = () => {} } = {}) {
  if (typeof worker !== "function") throw new Error("runPool: worker 必须是函数");
  const queue = items.slice();
  const results = new Array(items.length);
  const durations = [];          // 正常完成任务的耗时
  const inFlight = new Map();    // idx -> rec
  const agentCounts = new Map(); // agent -> 在飞数
  let done = 0, peak = 0, launched = 0;
  let stopped = false; // R5：stopOnFault 首败停派——只收口在飞，未启动组不再派发（结果记 not-run）
  const wallStart = Date.now();

  const emit = (evt) => { try { onEvent(evt); } catch { /* 观测旁路不阻塞主链 */ } };
  const agentOf = (item) => item?.agent ?? item?.lane ?? null;

  let resolveAll;
  const poolDone = new Promise((r) => { resolveAll = r; });

  function launch(item, idx) {
    const agent = agentOf(item);
    const rec = { item, idx, agent, startMs: Date.now() };
    const slot = {
      id: item?.id ?? `item-${idx}`,
      idx,
      agent,
      get inFlight() { return inFlight.size; },
    };
    inFlight.set(idx, rec);
    if (agent) agentCounts.set(agent, (agentCounts.get(agent) ?? 0) + 1);
    peak = Math.max(peak, inFlight.size);
    emit({ type: "start", id: slot.id, agent, inFlight: inFlight.size, done });
    Promise.resolve()
      .then(() => worker(item, slot))
      .then((value) => settle(rec, value), (err) => settle(rec, { status: "faulted", reason: String(err?.message ?? err) }));
  }

  function tryLaunch() {
    // 头部阻塞语义：队首 agent 达上限即整队等新槽，不跳过（保 item 顺序、防同 agent 饥饿反转）
    while (!stopped && inFlight.size < concurrency && queue.length) {
      let pick = 0;
      if (workStealing) {
        // 工作窃取：扫描队列领首个 agent 未达上限的任务（独立任务不保序、动态负载均衡，避免头部阻塞致 worker 空闲）
        pick = queue.findIndex((it) => { const a = agentOf(it); return !a || (agentCounts.get(a) ?? 0) < perAgentCap; });
        if (pick < 0) return; // 全达上限，等新槽
      } else {
        // 头部阻塞语义：队首 agent 达上限即整队等新槽，不跳过（保 item 顺序、防同 agent 饥饿反转）
        const a = agentOf(queue[0]);
        if (a && (agentCounts.get(a) ?? 0) >= perAgentCap) return;
      }
      const [item] = queue.splice(pick, 1);
      launch(item, launched++);
    }
  }

  function settle(rec, value) {
    if (!inFlight.has(rec.idx)) return; // 已 finish 后的迟到 settle 丢弃
    inFlight.delete(rec.idx);
    if (rec.agent) agentCounts.set(rec.agent, (agentCounts.get(rec.agent) ?? 0) - 1);
    const elapsedMs = Date.now() - rec.startMs;
    let out = value && typeof value === "object" ? value : { status: "done", value };
    if (stopOnFault && out.status === "faulted" && !stopped) { stopped = true; queue.length = 0; } // R5：首败即停领新（在飞继续收口）
    if (out.status === "done" || out.status === undefined) {
      if (out.status === undefined) out = { ...out, status: "done" };
      done++;
      durations.push(elapsedMs);
    }
    results[rec.idx] = out;
    emit({ type: "done", id: rec.item?.id, agent: rec.agent, status: out.status, elapsedMs, inFlight: inFlight.size, done });
    emit({ type: "metrics", inFlight: inFlight.size, done, avgMs: Math.round(durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : 0), wallMs: Date.now() - wallStart });
    tryLaunch();
    if (inFlight.size === 0 && (queue.length === 0 || stopped)) finish();
  }

  function finish() {
    for (let i = 0; i < results.length; i++) if (results[i] === undefined) results[i] = { status: "not-run" };
    resolveAll({ results, metrics: { done, wallMs: Date.now() - wallStart, durations: durations.slice(), peak } });
  }

  tryLaunch();
  if (inFlight.size === 0 && queue.length === 0) finish(); // 空队列兜底
  return poolDone;
}
