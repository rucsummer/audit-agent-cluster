import { test } from "node:test";
import assert from "node:assert/strict";
import { runPool } from "../src/scheduler.mjs";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test("workStealing：队首 agent 达上限不阻塞，领后续可领任务（独立任务动态均衡）", async () => {
  const started = [];
  // 队首两个同 agent A（perAgentCap=1），第三个 agent B；workStealing 应跳过 A 领 B
  const items = [{ id: "a1", agent: "A" }, { id: "a2", agent: "A" }, { id: "b1", agent: "B" }];
  const r = await runPool(items, {
    concurrency: 2, perAgentCap: 1, workStealing: true,
    worker: async (item) => { started.push(item.id); await delay(30); return { status: "done" }; },
  });
  assert.equal(r.metrics.done, 3);
  // a1 与 b1 应先于 a2 启动（b1 不被队首 A 阻塞）
  assert.ok(started.indexOf("b1") < started.indexOf("a2"), `b1 应先于 a2：${started}`);
});

test("默认保序：队首 agent 达上限整队等（头部阻塞语义不变）", async () => {
  const started = [];
  const items = [{ id: "a1", agent: "A" }, { id: "a2", agent: "A" }, { id: "b1", agent: "B" }];
  await runPool(items, {
    concurrency: 2, perAgentCap: 1, workStealing: false,
    worker: async (item) => { started.push(item.id); await delay(20); return { status: "done" }; },
  });
  // 保序：a2 在 b1 前（队首 A 阻塞，b1 等 a1 完成释放槽）
  assert.ok(started.indexOf("a2") < started.indexOf("b1"), `保序 a2 先于 b1：${started}`);
});

test("workStealing：无 agent 任务全并发领满（负载动态均衡）", async () => {
  let peak = 0, cur = 0;
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}` }));
  const r = await runPool(items, {
    concurrency: 4, workStealing: true,
    worker: async () => { cur++; peak = Math.max(peak, cur); await delay(15); cur--; return { status: "done" }; },
  });
  assert.equal(r.metrics.done, 8);
  assert.equal(peak, 4, `峰值并发应满 4：${peak}`);
});

test("workStealing：worker 故障记 faulted 不吞", async () => {
  const items = [{ id: "ok" }, { id: "bad" }];
  const r = await runPool(items, {
    concurrency: 2, workStealing: true,
    worker: async (item) => { if (item.id === "bad") throw new Error("boom"); return { status: "done" }; },
  });
  const bad = r.results.find((x) => x.status === "faulted");
  assert.ok(bad && /boom/.test(bad.reason));
});
