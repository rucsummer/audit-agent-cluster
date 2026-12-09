// program 任务（audit.program）真引擎自测：真 Harness + faux 模型，覆盖四条——
//   1. happy：派发→回答→done
//   2. 看门狗：挂死（无流）→ idle-watchdog 掐断 → 持久退避 → 同会话续跑成功（retries=1）
//   3. 崩溃重挂：任务睡在 poll 时关掉 harness 再开，任务自己醒来补账（findProgramTask）
//   4. 硬超时：超 deadline → hard-timeout 掐断；maxRetries=0 → 终败落账（firedBy 留痕）
// 用法：node tests/program-task-test.mjs
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { openRun, findProgramTask, findAnchor, dispatch, RunLedger, subtreeLiveFp } from "../src/host.mjs";
import { LiveDoc, defineTask } from "@earendil-works/pi-durable";

// 合成子会话链用的探针任务类型（createTask 只认 defineTask 定义的类型，不接受裸字符串 kind）
const ProbeTask = defineTask({
  name: "audit.probe",
  version: 1,
  initial: () => ({}),
  phases: { idle: async () => {} },
});

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t = mkdtempSync(join(tmpdir(), "program-task-"));
// commit 里读出的文档草稿是被跟踪对象，带出事务即 "settled overlay"——必须深拷贝后再出事务
const readLedger = async (run) => run.root.commit(async (tx) => JSON.parse(JSON.stringify((await tx.doc(RunLedger, run.root.id)).receipts ?? [])), run.ctx);

const ANSWER = `核查完成，无异常。\n{"segment":"flow2-s3","programId":"P999","checks":[],"done":true}`;
const answer = (text = ANSWER) => fauxAssistantMessage([fauxText(text)]);
/** 挂死但配合 abort 的响应：永不吐字，signal 一断即拒（模拟网关流挂死——TCP 层可被 fetch abort） */
const hung = () => (_ctx, options) => new Promise((_res, rej) => {
  const sig = options?.signal;
  if (sig) { if (sig.aborted) rej(new Error("aborted")); sig.addEventListener("abort", () => rej(new Error("aborted"))); }
});
const slow = (ms) => async () => { await sleep(ms); return answer(); };

function fauxModels(steps) {
  const faux = fauxProvider({
    provider: "default", tokensPerSecond: 100000,
    models: [
      { id: "qwen-max", contextWindow: 256000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { id: "deepseek-reasoner", contextWindow: 128000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ],
  });
  faux.setResponses(steps);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, faux };
}

const open = (runDir, models) => openRun(runDir, { cwd: t, models, mcp: false });

async function spawnAndWait(run, jobId, extra = {}) {
  const taskId = await run.root.commit(
    (tx) => tx.createTask(run.programTask, { jobId, agent: "business-analyst", prompt: "测试程序：照实回答即可。", ...extra }, { ownership: { kind: "conversation", conversationId: run.root.id } }),
    run.ctx,
  );
  const rec = await run.harness.waitForTask(taskId, run.ctx);
  return { taskId, outcome: rec.state?.outcome ?? {} };
}

// ── 1. happy ──
{
  console.log("1. happy：派发→done");
  const { models } = fauxModels([answer()]);
  const run = await open(join(t, "r1"), models);
  const { outcome } = await spawnAndWait(run, "flow2-s3:exec:P999:happy");
  ok("任务完成且 done", outcome.status === "completed" && outcome.result?.status === "done");
  ok("零重试", outcome.result?.retries === 0);
  ok("会话留痕（conversationId 可回收）", !!outcome.result?.conversationId);
  await run.close();
  await run.harness.close(run.ctx);
}

// ── 2. 看门狗掐断 → 同会话续跑成功 ──
{
  console.log("2. idle-watchdog → 续跑重试");
  const { models } = fauxModels([hung(), answer()]);
  const run = await open(join(t, "r2"), models);
  const { outcome } = await spawnAndWait(run, "flow2-s3:exec:P999:watchdog", { idleTimeoutMs: 1200, pollMs: 300, backoffMs: [200], timeoutMs: 60_000 });
  ok("首轮挂死被掐、续跑后 done", outcome.status === "completed" && outcome.result?.status === "done");
  ok("重试计数 = 1", outcome.result?.retries === 1);
  // RunLedger 应有首轮的故障回执（class=abort，firedBy=idle-watchdog）
  const ledger = await readLedger(run);
  const fault = (ledger ?? []).find((r) => r.mode === "fault");
  ok("首轮故障落账（firedBy=idle-watchdog）", !!fault && fault.firedBy === "idle-watchdog" && fault.class === "abort");
  await run.close();
  await run.harness.close(run.ctx);
}

// ── 3. 崩溃重挂：任务睡眠中关 harness，重开后自己醒来补账 ──
{
  console.log("3. 崩溃重挂（close→reopen→resume）");
  const { models } = fauxModels([slow(800)]);
  const runDir = join(t, "r3");
  const run = await open(runDir, models);
  const spawn = spawnAndWait(run, "flow2-s3:exec:P999:crash");
  const spawnSettled = spawn.catch(() => null); // 关闭旧 harness 会拒掉它的 waitForTask——立即挂接住，不收就是未处理拒绝
  await sleep(1200); // 回答已落定、任务睡在 poll（close 与在飞生成竞合是引擎糙点，不在本测试目标内）
  const liveBefore = await findProgramTask(run, "flow2-s3:exec:P999:crash");
  ok("睡眠中的任务可被发现（live）", liveBefore?.live === true);
  await run.close();
  await run.harness.close(run.ctx); // 任务睡眠持久化在库
  const { models: models2 } = fauxModels([]); // 不再需要新响应
  const run2 = await open(runDir, models2); // openRun 内 resume：任务醒来自行补账
  const found = await findProgramTask(run2, "flow2-s3:exec:P999:crash", { liveOnly: false });
  ok("重开后任务仍在账且可重挂", !!found);
  const rec = await run2.harness.waitForTask(found.task.id, run2.ctx);
  const outcome = rec.state?.outcome ?? {};
  ok("重开后任务走完且 done（会话零重建）", outcome.status === "completed" && outcome.result?.status === "done" && outcome.result?.retries === 0);
  await spawnSettled;
  await run2.close();
  await run2.harness.close(run2.ctx);
}

// ── 4. 硬超时 + 零重试预算 → 终败留痕 ──
{
  console.log("4. hard-timeout → 终败");
  const { models } = fauxModels([hung()]);
  const run = await open(join(t, "r4"), models);
  const { outcome } = await spawnAndWait(run, "flow2-s3:exec:P999:timeout", { timeoutMs: 1000, pollMs: 200, maxRetries: 0 });
  ok("任务终了但 done 以外（unanswered）", outcome.status === "completed" && outcome.result?.status === "unanswered");
  ok("firedBy=hard-timeout 留痕", outcome.result?.firedBy === "hard-timeout");
  const ledger = await readLedger(run);
  ok("RunLedger 故障回执带掐断来源", (ledger ?? []).some((r) => r.mode === "fault" && r.firedBy === "hard-timeout"));
  await run.close();
  await run.harness.close(run.ctx);
}

// ── 5/6. 子树探活（BUG-8）：父停更、子会话有进展 → 看门狗不掐。两条派发路径各一条 ──
/** 在 parentId 名下挂合成子会话链（任务→会话，同 Subagent 建法）并写子 LiveDoc 探针——模拟委派期间子会话有进展 */
const probeChild = async (run, parentId, n) => {
  const found = await run.root.commit(async (tx) => { // 读事务（引擎禁止先写后读，找/建分两个事务）
    const t = (await tx.scanTasks({ conversationId: parentId }, 50)).items
      .find((x) => x.input?.rid === `probe-${parentId}`);
    return t ? (await tx.scanConversations({ ownerTaskId: t.id }, 1)).items[0]?.id ?? null : null;
  }, run.ctx);
  // 建链要在父会话自己的事务里：task.conversationId 取创建上下文，从 root 建会导致子树扫描按 conversationId 找不到
  const childId = found ?? await (await run.harness.conversation(parentId, run.ctx)).commit(async (tx) => {
    const taskId = await tx.createTask(ProbeTask, { agent: "probe", rid: `probe-${parentId}` }, { ownership: { kind: "conversation", conversationId: parentId }, conversationId: parentId, abandonOnRestart: true });
    return (await tx.createConversation({ ownership: { kind: "task", taskId } })).id;
  }, run.ctx);
  await run.root.commit(async (tx) => {
    const d = await tx.doc(LiveDoc, childId);
    d.probe = { n, at: Date.now() }; // 任何字段变化都改变 LiveDoc 指纹
  }, run.ctx);
  return childId;
};

// 5：poll 路径 subtreeLiveFp 直测（假 runtime）。真引擎端到端不做：合成"父会话名下任务"须在
//    父会话在飞期间对其 commit——faux 引擎里这会挂住；真 subagent 链由引擎自己在会话上下文建
//    （task.conversationId=父），扫描语义与 host 路径（测试 6 已覆盖）相同。
{
  console.log("5. 子树探活：poll 路径 subtreeLiveFp 直测");
  const snapshots = new Map([[7, { seq: 0 }]]);
  const fakeTx = {
    scanTasks: async () => ({ items: [{ id: 5 }], next: undefined }),
    scanConversations: async () => ({ items: [{ id: 7 }] }),
  };
  const fakeRuntime = {
    commit: async (fn) => { await fn(fakeTx); },
    snapshot: async (_doc, id) => snapshots.get(id),
  };
  const fp1 = await subtreeLiveFp(fakeRuntime, 9, {});
  snapshots.set(7, { seq: 1 });
  const fp2 = await subtreeLiveFp(fakeRuntime, 9, {});
  ok("子会话 LiveDoc 变化 → 指纹变化", fp1 !== "" && fp1 !== fp2);
  const brokenRt = {
    commit: async (fn) => { await fn({ scanTasks: async () => { throw new Error("x"); }, scanConversations: async () => ({ items: [] }) }); },
    snapshot: async () => ({}),
  };
  ok("扫描失败 → 空串（父 Doc 判定仍生效，不阻断）", (await subtreeLiveFp(brokenRt, 9, {})) === "");
}

// 6：宿主 dispatch 路径（awaitSubmission 的 _liveActivity rollup）
{
  console.log("6. 子树探活：host dispatch（awaitSubmission 路径）");
  const { models } = fauxModels([slow(25000)]);
  const run = await open(join(t, "r6"), models);
  const rid = "flow2-s4:verify:host-subtree-probe";
  const settledP = dispatch(run, "business-analyst", "慢任务，别催。", { requestId: rid, idleTimeoutMs: 8000 });
  let parentId;
  for (let i = 0; i < 100 && !parentId; i++) {
    await sleep(100);
    const a = await findAnchor(run, rid);
    if (a) parentId = (await run.root.commit((tx) => tx.scanConversations({ ownerTaskId: a.id }, 1), run.ctx)).items[0]?.id;
  }
  ok("派发会话已建立（锚任务找回）", !!parentId);
  for (let i = 0; i < 70; i++) { await probeChild(run, parentId, i); await sleep(400); } // 覆盖 5s 发现窗 + 8s 看门狗阈值
  const settled = await settledP;
  ok("子树有进展 → 看门狗未掐、done", settled.status === "done");
  await run.close();
  await run.harness.close(run.ctx);
}

rmSync(t, { recursive: true, force: true });
console.log(`\nprogram-task-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
