// 断连续跑回归（2026-12-14 用户裁定「做自动重试」）：模型服务断连（detail "Connection error."）属临时故障，
// 非持久派发路径在原会话按节奏续跑；确定性故障（上下文超长等）不重试。
// 框架自带 3 次快速重试（每次派发最多消耗 4 个应答），新加的慢重试在其用尽之后才接管。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { openRun, dispatch, RunLedger } from "../src/host.mjs";

const answer = () => fauxAssistantMessage([fauxText("完成")]);
const modelsFor = (responses) => {
  const faux = fauxProvider({ provider: "default", tokensPerSecond: 100000, models: [
    { id: "qwen-max", contextWindow: 256000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  ] });
  faux.setResponses(responses);
  const models = createModels(); models.setProvider(faux.provider); return models;
};
async function fixture(t, responses) {
  const dir = mkdtempSync(join(tmpdir(), "host-retry-"));
  const run = await openRun(join(dir, "run"), { cwd: dir, models: modelsFor(responses), mcp: false });
  run.retryBackoffMs = [1, 1];
  t.after(async () => {
    await run.close().catch(() => {});
    await run.harness.close(run.ctx).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return run;
}
const ledger = (run) => run.root.commit(async (tx) => JSON.parse(JSON.stringify(await tx.doc(RunLedger, run.root.id))), run.ctx);
const state = { calls: 0 };
const fail = async () => { state.calls++; throw new Error("Connection error."); };
const succeed = async () => { state.calls++; return answer(); };
const send = (run, requestId) => dispatch(run, "business-analyst", "测试", { requestId, timeoutMs: 100000, idleTimeoutMs: 10000 });

test("连接错误：框架快速重试用尽后，原会话自动续跑，第二次成功即完成", async (t) => {
  state.calls = 0;
  const run = await fixture(t, [fail, fail, fail, fail, succeed]);
  const r = await send(run, "retry-conn");
  assert.equal(r.status, "done", `应续跑成功：${JSON.stringify({ reason: r.reason, detail: r.detail })}`);
  assert.equal(state.calls, 5, "首次 + 框架 3 次快速重试 + 1 次慢续跑");
  const faults = (await ledger(run)).receipts.filter((x) => x.mode === "fault" && x.class === "connection");
  assert.equal(faults.length, 1, "慢续跑前的失败按连接类落账");
  const callsAfterSuccess = state.calls;
  const reused = await send(run, "retry-conn");
  assert.equal(reused.status, "done", "重复读取同一派发应复用已完成续跑");
  assert.equal(state.calls, callsAfterSuccess, "已完成后不得再次调用模型");
  await run.close();
  await run.harness.close(run.ctx);
  const reopened = await openRun(run.runDir, { cwd: run.cwd, models: modelsFor([succeed]), mcp: false });
  reopened.retryBackoffMs = [1, 1];
  t.after(async () => { await reopened.close().catch(() => {}); await reopened.harness.close(reopened.ctx).catch(() => {}); });
  const recovered = await send(reopened, "retry-conn");
  assert.equal(recovered.status, "done", "重启后复用已完成续跑");
  assert.equal(state.calls, callsAfterSuccess, "重启后不得重复执行已完成任务");
  await reopened.close();
  await reopened.harness.close(reopened.ctx);
});

test("连接错误：重试次数用尽后如实报失败，不冒充完成", async (t) => {
  state.calls = 0;
  const run = await fixture(t, Array.from({ length: 12 }, () => fail));
  const r = await send(run, "retry-exhaust");
  assert.notEqual(r.status, "done");
  assert.equal(state.calls, 12, "首次 + 两次续跑，各消耗框架 4 次尝试后停止");
  assert.match(String(r.detail), /Connection error/);
  const faults = (await ledger(run)).receipts.filter((x) => x.mode === "fault" && x.class === "connection");
  assert.equal(faults.length, 3, "每次失败都留痕");
});

test("确定性故障不重试", async (t) => {
  state.calls = 0;
  const run = await fixture(t, [async () => { state.calls++; throw new Error("context length exceeded"); }, succeed]);
  const r = await send(run, "no-retry");
  assert.notEqual(r.status, "done");
  assert.equal(state.calls, 1);
});

test("等待重试时关闭并重开：保留原会话和请求身份，续跑后不重复执行", { timeout: 60000 }, async (t) => {
  state.calls = 0;
  const run = await fixture(t, [fail, fail, fail, fail, succeed]);
  run.retryBackoffMs = [3000, 1];
  const pending = send(run, "retry-interrupted");
  let failedReceipt;
  for (let i = 0; i < 400; i++) {
    failedReceipt = (await ledger(run)).receipts.find((x) => x.mode === "fault" && x.class === "connection");
    if (failedReceipt) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(failedReceipt, "原派发服务错误已落账");
  await run.close();
  const stopped = await pending;
  assert.notEqual(stopped.status, "done");
  assert.equal(state.calls, 4, "关闭后等待结束不得继续调用模型");
  await run.harness.close(run.ctx);
  const reopened = await openRun(run.runDir, { cwd: run.cwd, models: modelsFor([succeed]), mcp: false });
  reopened.retryBackoffMs = [1, 1];
  try {
    const recovered = await send(reopened, "retry-interrupted");
    assert.equal(recovered.status, "done");
    assert.equal(recovered.conversationId, stopped.conversationId);
    assert.equal(state.calls, 5, "恢复时只追加一次模型调用");
    const reused = await send(reopened, "retry-interrupted");
    assert.equal(reused.status, "done");
    assert.equal(state.calls, 5);
  } finally {
    await reopened.close();
    await reopened.harness.close(reopened.ctx);
  }
});

test("等待重试时进程被终止：重启沿原会话接续", { timeout: 60000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "host-retry-crash-"));
  const runDir = join(dir, "run");
  const helper = join(dir, "crash-helper.mjs");
  const hostUrl = pathToFileURL(join(process.cwd(), "src", "host.mjs")).href;
  const modelsUrl = import.meta.resolve("@earendil-works/pi-ai/models");
  const fauxUrl = import.meta.resolve("@earendil-works/pi-ai/providers/faux");
  writeFileSync(helper, `
import { openRun, dispatch, RunLedger } from ${JSON.stringify(hostUrl)};
import { createModels } from ${JSON.stringify(modelsUrl)};
import { fauxProvider } from ${JSON.stringify(fauxUrl)};
const f = fauxProvider({ provider: "default", tokensPerSecond: 100000, models: [{ id: "qwen-max", contextWindow: 256000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
f.setResponses(Array.from({length: 4}, () => async () => { throw new Error("Connection error."); }));
const models = createModels(); models.setProvider(f.provider);
const run = await openRun(${JSON.stringify(runDir)}, { cwd: ${JSON.stringify(dir)}, models, mcp: false });
run.retryBackoffMs = [60000];
dispatch(run, "business-analyst", "测试", { requestId: "crash-retry", timeoutMs: 100000, idleTimeoutMs: 10000 }).catch(() => {});
setInterval(async () => {
  const l = await run.root.commit(async (tx) => JSON.parse(JSON.stringify(await tx.doc(RunLedger, run.root.id))), run.ctx);
  if (l.receipts.some((x) => x.mode === "fault" && x.class === "connection")) { console.log("BACKOFF_READY"); process.stdout.write(""); }
}, 100);
`, "utf8");
  const child = spawn(process.execPath, [helper], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("helper did not enter backoff")), 40000);
    child.stdout.on("data", (chunk) => {
      if (String(chunk).includes("BACKOFF_READY")) { clearTimeout(timeout); resolve(); }
    });
    child.once("error", reject);
    child.once("exit", () => { clearTimeout(timeout); reject(new Error("helper exited before backoff: " + stderr.slice(-500))); });
  });
  child.kill();
  await exited;
  const reopened = await openRun(runDir, { cwd: dir, models: modelsFor([succeed]), mcp: false });
  reopened.retryBackoffMs = [1];
  state.calls = 0;
  try {
    const result = await send(reopened, "crash-retry");
    assert.equal(result.status, "done");
    assert.equal(state.calls, 1);
    assert.equal((await send(reopened, "crash-retry")).status, "done");
    assert.equal(state.calls, 1);
  } finally {
    await reopened.close();
    await reopened.harness.close(reopened.ctx);
    rmSync(dir, { recursive: true, force: true });
  }
});
