// C06 宿主恢复事务测试（方案 §10）：
//   A. openRun 存储异常重开：首开失败/次开成功，返回对象形态必须一致（调用处不得把 run 当 Harness），
//      control 控制身份随重开保留；核一次 root 和一次 resume；既有账（WAL）不被自愈破坏；
//      非 storage 错不自愈；storage 错两开皆败要上抛（不无限重试）。
//   B. 普通 dispatch 建锚/建会话向 S3 事务靠齐：同 rid 重派单锚单会话；半建锚（有锚无会话）
//      挂回同一锚、禁止另建新锚；requestId 与会话一一对应。
//   C. 运行总 deadline 持久化：重启不重赠时间（持久 deadlineAt 跨重开不变）。
//   D. 取消传播与代次检查（独立，配 C04 assertControlContext/generation 口径）：
//      旧 owner 的迟到提交、回执与文件发布不得生效。
//   E. inspectRequest（C05 探针）作为 dispatch 前对实际锚/会话状态的检查口径。
// 用法：node --test tests/host-recovery-v3.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { openRun, dispatch, findAnchor, inspectRequest, RunLedger, DispatchTask } from "../src/host.mjs";
import { acquire, assertCanDispatch, isStaleGeneration, resumeOps } from "../src/control.mjs";
import { createControlContext, assertControlContext, requestTrustedStop } from "../src/control-context.mjs";
import { applyIssueChange } from "../src/issue-change.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "host-recovery-v3-"));
const answer = (text = "核查完成，无异常。") => fauxAssistantMessage([fauxText(text)]);
const hung = () => (_ctx, options) => new Promise((_res, rej) => {
  const sig = options?.signal;
  if (sig) { if (sig.aborted) rej(new Error("aborted")); sig.addEventListener("abort", () => rej(new Error("aborted"))); }
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** 翻页扫全 audit.dispatch 锚任务中该 rid 的全部锚（检测"另建新锚"的唯一可信口径） */
async function scanAnchors(run, rid) {
  const out = [];
  let cursor;
  do {
    const page = await run.root.commit((tx) => tx.scanTasks({ kind: "audit.dispatch" }, 100, cursor), run.ctx);
    out.push(...page.items.filter((t) => t.input?.rid === rid));
    cursor = page.next;
  } while (cursor);
  return out;
}

const closeRun = async (run) => { await run.close(); await run.harness.close(run.ctx); };

// ─── A1：首开 storage 失败、次开成功——形态一致，root/resume 各一次 ───
test("A1 openRun 存储异常重开：返回形态一致，root/resume 恰各一次", { timeout: 60000 }, async () => {
  const { models } = fauxModels([]);
  let opens = 0, roots = 0, resumes = 0;
  const hook = async (storage, opts, ctx, realOpen) => {
    opens++;
    if (opens === 1) throw new Error("storage error: ID 0199 already belongs to an open database（WAL 半重放）");
    const h = await realOpen(storage, opts, ctx);
    const origRoot = h.root.bind(h), origResume = h.resume.bind(h);
    h.root = (...a) => { roots++; return origRoot(...a); };
    h.resume = (...a) => { resumes++; return origResume(...a); };
    return h;
  };
  const run = await openRun(join(ROOT, "a1"), { cwd: ROOT, models, mcp: false, _harnessOpen: hook });
  assert.equal(opens, 2, "首开失败 + 重开一次");
  assert.equal(roots, 1, "root 只建一次");
  assert.equal(resumes, 1, "resume 只调一次");
  // 形态与正常 openRun 一致：run 是 run，harness 是 Harness（不得把 run 对象当 Harness）
  for (const k of ["harness", "root", "runDir", "cwd", "ctx", "programTask", "close", "mcpJupyter"]) assert.ok(run[k] !== undefined, `缺字段 ${k}`);
  assert.equal(typeof run.harness.waitForTask, "function", "harness 须是真 Harness");
  assert.equal(typeof run.root.commit, "function", "root 须是会话对象");
  assert.equal(run.readOnly, false);
  await closeRun(run);
});

// ─── A2：带 control 的重开——控制身份与控制上下文不丢（形态一致性的要害） ───
test("A2 存储异常重开保留 control 控制身份（重开前后形态一致）", { timeout: 60000 }, async () => {
  const runDir = join(ROOT, "a2");
  mkdirSync(runDir, { recursive: true });
  const acq = acquire(runDir, "holder-a2", { caller: "c06-test" });
  assert.ok(acq.ok, `bind 失败：${acq.reason}`);
  const { models } = fauxModels([]);
  let opens = 0;
  const hook = async (storage, opts, ctx, realOpen) => {
    opens++;
    if (opens === 1) throw new Error("storage error: already belongs");
    return realOpen(storage, opts, ctx);
  };
  const run = await openRun(runDir, { cwd: ROOT, models, mcp: false, control: { holder: "holder-a2", generation: 1 }, _harnessOpen: hook });
  assert.equal(opens, 2);
  assert.deepEqual(run.control, { holder: "holder-a2", generation: 1 }, "重开后 control 不得丢失");
  assert.ok(run.controlContext, "重开后 controlContext 须就位（resume 前装配）");
  assertControlContext(run.controlContext); // 旧代/伪造在此炸出；此处应通过
  await closeRun(run);
});

// ─── A3：自愈不破坏既有账（WAL checkpoint 后旧锚仍在） ───
test("A3 存储自愈不丢既有派发锚", { timeout: 60000 }, async () => {
  const runDir = join(ROOT, "a3");
  const rid = "c06:a3:anchor";
  const { models } = fauxModels([answer()]);
  const run1 = await openRun(runDir, { cwd: ROOT, models, mcp: false });
  const s = await dispatch(run1, "business-analyst", "测试：照实回答。", { requestId: rid });
  assert.equal(s.status, "done");
  await closeRun(run1);
  // 重开时注入一次 storage 失败 → walCheckpoint 后重开成功
  const { models: m2 } = fauxModels([]);
  let opens = 0;
  const hook = async (storage, opts, ctx, realOpen) => {
    opens++;
    if (opens === 1) throw new Error("storage error: ID already belongs");
    return realOpen(storage, opts, ctx);
  };
  const run2 = await openRun(runDir, { cwd: ROOT, models: m2, mcp: false, _harnessOpen: hook });
  assert.equal(opens, 2, "走了自愈重开");
  const anchor = await findAnchor(run2, rid);
  assert.ok(anchor, "自愈重开后旧锚仍在（WAL 未被破坏）");
  const insp = await inspectRequest(run2, { requestId: rid });
  assert.equal(insp.state, "done");
  assert.ok(insp.resultRef?.startsWith("entry:"), "结果引用可取回");
  await closeRun(run2);
});

// ─── A4/A5：不自愈的错原样上抛；storage 错两开皆败也上抛（不无限重试） ───
test("A4 非 storage 错不自愈、原样上抛且只开一次", { timeout: 60000 }, async () => {
  const { models } = fauxModels([]);
  let opens = 0;
  const hook = async () => { opens++; throw new Error("disk full（非 storage 自愈范围）"); };
  await assert.rejects(
    () => openRun(join(ROOT, "a4"), { cwd: ROOT, models, mcp: false, _harnessOpen: hook }),
    (e) => { assert.match(e.message, /disk full/); return true; },
  );
  assert.equal(opens, 1, "非 storage 错不得触发重试");
});

test("A5 storage 错两开皆败 → 上抛且恰两次（防无限重试）", { timeout: 60000 }, async () => {
  const { models } = fauxModels([]);
  let opens = 0;
  const hook = async () => { opens++; throw new Error("storage error: already belongs（持续损坏）"); };
  await assert.rejects(
    () => openRun(join(ROOT, "a5"), { cwd: ROOT, models, mcp: false, _harnessOpen: hook }),
    (e) => { assert.match(e.message, /storage error/); return true; },
  );
  assert.equal(opens, 2, "首开 + 重试各一次，不无限循环");
});

// ─── B：普通 dispatch 建锚/建会话事务（向 S3 靠齐） ───
test("B 普通 dispatch：同 rid 重派单锚单会话；半建锚挂回同一锚", { timeout: 90000 }, async () => {
  const runDir = join(ROOT, "b");
  const { models } = fauxModels([answer(), answer()]);
  const run = await openRun(runDir, { cwd: ROOT, models, mcp: false });
  try {
    // B1：同 rid 二次派发 → 单锚单会话（requestId↔会话一一对应）
    const rid1 = "c06:b:dup";
    const s1 = await dispatch(run, "business-analyst", "测试：照实回答。", { requestId: rid1 });
    assert.equal(s1.status, "done");
    const s2 = await dispatch(run, "business-analyst", "测试：照实回答。", { requestId: rid1 });
    assert.equal(s2.status, "done");
    assert.equal(s2.conversationId, s1.conversationId, "同 rid 复用同一会话");
    assert.equal((await scanAnchors(run, rid1)).length, 1, "同 rid 只许一个锚");

    // B2：半建锚（有锚无会话=建锚后崩溃窗口）→ 会话挂回同一锚，禁止另建新锚
    const rid2 = "c06:b:half";
    await run.root.commit(
      (tx) => tx.createTask(DispatchTask, { agent: "business-analyst", rid: rid2 }, { ownership: { kind: "conversation", conversationId: run.root.id } }),
      run.ctx,
    );
    assert.equal((await scanAnchors(run, rid2)).length, 1, "前置：半建锚已就位");
    const s3 = await dispatch(run, "business-analyst", "测试：照实回答。", { requestId: rid2 });
    assert.equal(s3.status, "done");
    const anchors2 = await scanAnchors(run, rid2);
    assert.equal(anchors2.length, 1, "发现空锚不得另建新锚（requestId↔会话一一对应）");
    const convs = await run.root.commit((tx) => tx.scanConversations({ ownerTaskId: anchors2[0].id }, 10), run.ctx);
    assert.ok(convs.items.some((c) => c.id === s3.conversationId), "新会话挂在既有锚下");

    // B3：不同 rid 各有各的锚/会话（不串号）
    assert.notEqual(s1.conversationId, s3.conversationId);
    const insp = await inspectRequest(run, { requestId: "c06:b:absent" });
    assert.equal(insp.state, "absent", "未派发 rid = absent");
  } finally {
    await closeRun(run);
  }
});

// ─── C：运行总 deadline 持久化——重启不重赠时间 ───
test("C deadline 跨重开不变（重启不重赠时间）", { timeout: 90000 }, async () => {
  const runDir = join(ROOT, "c");
  const rid = "c06:c:deadline";
  const { models } = fauxModels([hung()]);
  const run1 = await openRun(runDir, { cwd: ROOT, models, mcp: false });
  const pending = dispatch(run1, "business-analyst", "挂死任务。", { requestId: rid, timeoutMs: 600_000, idleTimeoutMs: 600_000 });
  pending.catch(() => {}); // 关闭旧 harness 会拒掉它——挂接防未处理拒绝
  let before;
  for (let i = 0; i < 100 && !before; i++) {
    await sleep(100);
    const anchor = await findAnchor(run1, rid).catch(() => undefined);
    if (!anchor) continue;
    const d = await run1.root.commit(async (tx) => JSON.parse(JSON.stringify((await tx.doc(RunLedger, run1.root.id)).deadlines ?? {})), run1.ctx);
    const hit = Object.values(d).find((x) => x.requestId === rid);
    if (hit) before = hit;
  }
  assert.ok(before, "重开前 deadline 已落盘");
  await closeRun(run1); // 挂死任务随进程死亡——但账在
  const { models: m2 } = fauxModels([]);
  const run2 = await openRun(runDir, { cwd: ROOT, models: m2, mcp: false }); // armResumeTimeouts 在此重挂
  const after = await run2.root.commit(async (tx) => JSON.parse(JSON.stringify((await tx.doc(RunLedger, run2.root.id)).deadlines ?? {})), run2.ctx);
  const kept = Object.entries(after).find(([, x]) => x.requestId === rid);
  assert.ok(kept, "重开后 deadline 账仍在");
  assert.equal(kept[1].deadlineAt, before.deadlineAt, "deadlineAt 跨重开不变（不重新赠时间）");
  assert.equal(kept[1].startedAt, before.startedAt, "startedAt 跨重开不变");
  await closeRun(run2);
});

// ─── D：取消传播与代次检查（独立测试，配 C04 口径） ───
test("D 取消传播与代次：旧 owner 迟到提交/回执/文件发布不得生效", { timeout: 30000 }, async () => {
  const runDir = join(ROOT, "d");
  mkdirSync(runDir, { recursive: true });
  assert.ok(acquire(runDir, "owner-a", { caller: "c06-test" }).ok);
  const ctxA = createControlContext({ runDir, projectRoot: ROOT, trustedCaller: "owner-a" });
  assert.equal(assertControlContext(ctxA).ok, true, "建上下文后写前断言通过");

  // 可信停止（G05 通道）：代次递增 + 取消传播到本进程上下文
  const stop = await requestTrustedStop({ runDir, trustedCaller: "owner-a", reason: "C06 测试停止" });
  assert.ok(stop.ok, `停止失败：${stop.reason}`);
  assert.ok(ctxA.signal.aborted, "取消传播：旧上下文 signal 触发");

  // 旧 owner 迟到提交（dispatch 口径）：代次不符 → 拒
  const lateDispatch = assertCanDispatch(runDir, "owner-a", { generation: 1 });
  assert.equal(lateDispatch.ok, false, "旧代次迟到派发拒绝");
  // 旧 owner 迟到回执（B02 口径）：代次判旧
  assert.equal(isStaleGeneration(runDir, 1), true, "旧代次回执判 stale");
  // 旧 owner 迟到写（文件发布口径，C03 写入口）：旧上下文直接炸出，不落盘
  assert.throws(
    () => applyIssueChange({ runDir, projectRoot: ROOT, operationId: "c06-late-1", proposal: {}, authorizationRef: { decisionId: "x" }, controlContext: ctxA }),
    (e) => ["CONTROL_GENERATION_STALE", "CONTROL_STOPPED", "CONTROL_LOST"].includes(e.code),
  );
  assert.ok(!existsSync(join(runDir, "issue-changes")), "旧代次写入未落任何文件");

  // 伪造上下文（序列化往返的字面量）不是授权证明
  assert.throws(
    () => assertControlContext({ holder: "owner-a", generation: 1, runDir, projectRoot: ROOT }),
    (e) => e.code === "CONTROL_CONTEXT_FORGED",
  );

  // 接管（显式 takeover，有人工授权语义的动作）：旧 owner 一切写入口全废；停止态不随接管解除
  const acq = acquire(runDir, "owner-b", { caller: "c06-test" }, { takeover: true });
  assert.ok(acq.ok && acq.lease.generation === 3, `接管代次应=3（stop 已增至 2），实得 ${acq.lease?.generation}`);
  assert.throws(() => assertControlContext(ctxA), (e) => ["CONTROL_LOST", "CONTROL_GENERATION_STALE"].includes(e.code));
  const ctxB = createControlContext({ runDir, projectRoot: ROOT, trustedCaller: "owner-b" });
  assert.throws(() => assertControlContext(ctxB), (e) => e.code === "CONTROL_STOPPED", "停止态不随接管自动解除");
  assert.ok(resumeOps(runDir, "owner-b").ok, "显式 resume 后放行");
  assert.equal(assertControlContext(ctxB).ok, true, "新 owner 显式恢复后写前断言通过");
});

// ─── E：inspectRequest 是 dispatch 前检查实际锚/会话状态的对账探针 ───
test("E inspectRequest：absent→done 的真实持久状态", { timeout: 60000 }, async () => {
  const runDir = join(ROOT, "e");
  const rid = "c06:e:inspect";
  const { models } = fauxModels([answer()]);
  const run = await openRun(runDir, { cwd: ROOT, models, mcp: false });
  try {
    assert.equal((await inspectRequest(run, { requestId: rid })).state, "absent");
    const s = await dispatch(run, "business-analyst", "测试：照实回答。", { requestId: rid });
    assert.equal(s.status, "done");
    const insp = await inspectRequest(run, { requestId: rid });
    assert.equal(insp.state, "done");
    assert.equal(insp.conversationId, s.conversationId, "inspect 与派发同会话（一一对应）");
    assert.ok(insp.taskId, "inspect 给出锚任务 id");
  } finally {
    await closeRun(run);
  }
});

test.after(() => { rmSync(ROOT, { recursive: true, force: true }); });
