// gap④ 回归：rework 看门狗停更复发（历史项目实案 DR-09ED43DC/DR-42AF7871：working-paper-writer 返工长思考，
// 思考期 content 为空→vendor streamResponse 只在 content.length>0 提交 partial→pi.live 停更→叶会话无子树探活兜底
// →S4 dispatchJob 不传 idleTimeoutMs 落缺省 15min 空闲闸误掐）。
// 钉死：①长思考岗契约声明 generous idleTimeoutMs（写手 60min/复核·QA·scribe 45min），未声明岗 undefined；
//       ②host.dispatch 不传 idleTimeoutMs 时（S4 dispatchJob 口径）预算取契约值（写手 3600000 非缺省 900000）；
//       ③显式 idleTimeoutMs 仍优先（派发可覆盖）；④未声明岗回落缺省 IDLE_TIMEOUT_MS（A/B 对照）。
// 空闲闸触发/落账行为本身由 tests/host-deadline-test.mjs（51 项）覆盖；本套件钉阈值解析（gap④ 修的核心）。
// 用法：node --test tests/gap4-rework-idle-watchdog-regression.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { openRun, dispatch, findAnchor, RunLedger, IDLE_TIMEOUT_MS } from "../src/host.mjs";
import { loadAgents } from "../src/agents.mjs";

const pause = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => { for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await pause(); } throw new Error("测试边界未就绪"); };
// 挂起模型＝长思考（不产 content、pi.live 不更新），只在 abort 时 reject
const hung = () => (_ctx, opts) => new Promise((_resolve, reject) => {
  if (opts?.signal?.aborted) return reject(new Error("aborted"));
  opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
});
const modelsFor = () => {
  const faux = fauxProvider({ provider: "default", tokensPerSecond: 100000, models: [
    { id: "qwen-max", contextWindow: 256000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    { id: "deepseek-reasoner", contextWindow: 128000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  ] });
  faux.setResponses([hung(), hung(), hung(), hung(), hung(), hung()]);
  const models = createModels(); models.setProvider(faux.provider); return models;
};
const budgetOf = (run, rid) => run.root.commit(async (tx) => {
  const led = JSON.parse(JSON.stringify(await tx.doc(RunLedger, run.root.id))); // 深拷贝须在 commit 内（chord overlay 落定后不可读）
  return Object.values(led.deadlines ?? {}).find((b) => b.requestId === rid) ?? null;
}, run.ctx);

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "gap4-idle-"));
  const run = await openRun(join(dir, "run"), { cwd: dir, models: modelsFor(), mcp: false });
  t.after(async () => { await run.close().catch(() => {}); await run.harness.close(run.ctx).catch(() => {}); rmSync(dir, { recursive: true, force: true }); });
  return { run, dir };
}
// S4 dispatchJob 口径：不传 idleTimeoutMs（只 requestId/timeoutMs）——验契约兜底
async function startAgent(f, agent, rid, extra = {}) {
  const p = dispatch(f.run, agent, "测试派发词", { requestId: rid, timeoutMs: 600000, ...extra });
  p.catch(() => {});
  await until(() => findAnchor(f.run, rid));
  const b = await until(() => budgetOf(f.run, rid));
  return { p, b };
}

test("长思考岗契约声明 generous idleTimeoutMs，未声明岗 undefined（回落缺省）", () => {
  const a = loadAgents();
  assert.equal(a["working-paper-writer"].idleTimeoutMs, 3600000);
  assert.equal(a["verifier"].idleTimeoutMs, 2700000);
  assert.equal(a["qa-gatekeeper"].idleTimeoutMs, 2700000);
  assert.equal(a["project-scribe"].idleTimeoutMs, 2700000);
  assert.equal(a["business-analyst"].idleTimeoutMs, undefined);
  assert.ok(a["working-paper-writer"].idleTimeoutMs > IDLE_TIMEOUT_MS);
});

test("写手/复核派发不传 idleTimeoutMs→预算取契约 generous 阈值（非缺省 15min）", async (t) => {
  const f = await fixture(t);
  const w = await startAgent(f, "working-paper-writer", "rework-writer");
  assert.equal(w.b.idleTimeoutMs, 3600000, "写手须取契约 60min——20min 长思考 < 60min 不掐（旧缺省 15min 会误掐）");
  const v = await startAgent(f, "verifier", "verify-r3");
  assert.equal(v.b.idleTimeoutMs, 2700000, "复核须取契约 45min");
  // 短真实等待内（远小于契约阈值）不得触发——长思考期 pi.live 停更但阈值 generous
  await pause(300);
  assert.ok(!(await budgetOf(f.run, "rework-writer")).firedBy, "写手长思考停更不得误掐");
  assert.ok(!(await budgetOf(f.run, "verify-r3")).firedBy, "复核长思考停更不得误掐");
});

test("A/B 对照：未声明岗 business-analyst 不传 idleTimeoutMs→预算回落缺省 IDLE_TIMEOUT_MS", async (t) => {
  const f = await fixture(t);
  const ba = await startAgent(f, "business-analyst", "ba-default");
  assert.equal(ba.b.idleTimeoutMs, IDLE_TIMEOUT_MS, "未声明岗回落缺省 15min（对照：写手/复核有契约 generous 兜底）");
});

test("显式 idleTimeoutMs 仍优先于契约（派发可覆盖，闸不减）", async (t) => {
  const f = await fixture(t);
  const w = await startAgent(f, "working-paper-writer", "rw-override", { idleTimeoutMs: 123456 });
  assert.equal(w.b.idleTimeoutMs, 123456, "显式派发值优先于契约 3600000");
});