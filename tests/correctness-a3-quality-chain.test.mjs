// 正确性整改 A3 反例测试（2026-12-07）：补齐质量链（S1/S2 verifier+QA、S4 并归段 FD 复核、S5 QA）
// ＋ S2 人读机扫预算耗尽阻断放行。
// 验收口径：缺任一独立回执、回执过期、FD 来源号正确但金额/公式错误、HRC 非零——均不放行。
// 夹具：mkdtemp 自建自清；零模型（假 dispatchJob/假 host）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageReview } from "../src/stage-review.mjs";
import * as dr from "../src/defect-registry.mjs";
import { submitJob, transitionJob, getJob } from "../src/job-ledger.mjs";
import { settleDispatch } from "../src/completion-contract.mjs";
import { runFlow2S1Service } from "../scripts/flow2-s1.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { acquire } from "../src/control.mjs";
import { handleReviewDispatch } from "./review-fake-dispatch.mjs";

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "a3-quality-"));
  const runDir = join(dir, "run"), projectRoot = join(dir, "project");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { dir, runDir, projectRoot };
};

/** 最小 dispatchJob（含复用+快照，同生产语义）：deps.dispatch 答案即回执 */
const mkDispatchJob = () => async (run, runDir, spec, deps, { snapshot } = {}) => {
  const cur = getJob(runDir, spec.jobId);
  if (cur?.status === "done") return { ok: true, reused: true, text: "", snapshot };
  submitJob(runDir, spec);
  transitionJob(runDir, spec.jobId, "running");
  const settled = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId });
  const text = settled.status === "done" ? (settled.text ?? settled.answer ?? "") : "";
  const r = settleDispatch(runDir, spec, { sessionOk: settled.status === "done", text, settled, startedAt: Date.now() });
  if (!r.ok) throw Object.assign(new Error(r.reason), { code: "FAILED" });
  if (snapshot) writeFileSync(snapshot, text, "utf-8");
  return { ...r, reused: false, text, snapshot };
};

const cleanAnswer = (agent, prompt) => {
  const cov = JSON.parse(prompt.split("\n").find((l) => l.startsWith("验收对象版本：")).slice("验收对象版本：".length));
  return JSON.stringify(agent === "verifier" ? { checks: [], coverage: cov, done: true } : { fail_items: [], coverage: cov, done: true });
};

// ── 并行性：可独立检查的部分并行派发（两岗都在飞才可同时见到） ──
test("A3：verifier 与 QA 可独立部分并行（两岗同时处于在飞）", async () => {
  const { dir, runDir } = mk();
  const inflight = new Set();
  let peak = 0;
  const deps = {
    dispatch: async (run, agent, input) => {
      inflight.add(agent);
      peak = Math.max(peak, inflight.size);
      await new Promise((r) => setTimeout(r, 30));
      inflight.delete(agent);
      return { status: "done", answer: cleanAnswer(agent, input) };
    },
  };
  const r = await stageReview({ run: { runDir }, runDir, deps, dispatchJob: mkDispatchJob(), stage: "S2", objectId: "s2:plan-package", verifyPrompt: "v\n验收对象版本：[{\"o\":1}]", qaPrompt: "q\n验收对象版本：[{\"o\":1}]", coverage: [{ o: 1 }] });
  assert.equal(r.green, true);
  assert.equal(peak, 2, "两岗并行（可独立检查部分并行）");
  rmSync(dir, { recursive: true, force: true });
});

test("A3：QA 依赖 verifier 结果时串行——QA 在 verifier 落定后才派发，且携其回执（不假装已取得）", async () => {
  const { dir, runDir } = mk();
  const order = [];
  const deps = {
    dispatch: async (run, agent, input) => {
      order.push(agent);
      if (agent === "qa-gatekeeper") assert.ok(input.includes("verifier 独立复核回执"), "QA 输入携带 verifier 已落定回执");
      return { status: "done", answer: cleanAnswer(agent, input) };
    },
  };
  const r = await stageReview({ run: { runDir }, runDir, deps, dispatchJob: mkDispatchJob(), stage: "S5", objectId: "s5:report:R1", verifyPrompt: "v\n验收对象版本：[{\"o\":1}]", qaPrompt: "q\n验收对象版本：[{\"o\":1}]", coverage: [{ o: 1 }], qaDependsOnVerifier: true });
  assert.equal(r.green, true);
  assert.deepEqual(order, ["verifier", "qa-gatekeeper"], "QA 等 verifier 结果后完成");
  rmSync(dir, { recursive: true, force: true });
});

// ── 缺任一独立回执不放行 ──
test("A3 反例：缺 QA 独立回执（坏回执）→ 阻断缺陷登记、green=false（不放行）", async () => {
  const { dir, runDir } = mk();
  const deps = {
    dispatch: async (run, agent, input) => agent === "qa-gatekeeper"
      ? { status: "done", answer: "没有回执尾行" } // 坏回执
      : { status: "done", answer: cleanAnswer(agent, input) },
  };
  const r = await stageReview({ run: { runDir }, runDir, deps, dispatchJob: mkDispatchJob(), stage: "S2", objectId: "s2:plan-package", verifyPrompt: "v\n验收对象版本：[{\"o\":1}]", qaPrompt: "q\n验收对象版本：[{\"o\":1}]", coverage: [{ o: 1 }] });
  assert.equal(r.green, false);
  assert.equal(r.qValid.ok === true, false, "QA 回执无效（ok 不真）");
  const defects = [...dr.readDefects(runDir).defects.values()];
  assert.ok(defects.some((d) => d.checkId === "INVALID-QA" && d.source === "qa:s2"), "缺 QA 回执登记阻断缺陷（不静默吞）");
  rmSync(dir, { recursive: true, force: true });
});

test("A3 反例：缺 verifier 独立回执 → 阻断（不放行）", async () => {
  const { dir, runDir } = mk();
  const deps = {
    dispatch: async (run, agent, input) => agent === "verifier"
      ? { status: "done", answer: "{\"done\":true}" } // 缺 checks/coverage
      : { status: "done", answer: cleanAnswer(agent, input) },
  };
  const r = await stageReview({ run: { runDir }, runDir, deps, dispatchJob: mkDispatchJob(), stage: "S1", objectId: "s1:notice-materials", verifyPrompt: "v\n验收对象版本：[{\"o\":1}]", qaPrompt: "q\n验收对象版本：[{\"o\":1}]", coverage: [{ o: 1 }] });
  assert.equal(r.green, false);
  assert.equal(r.vValid.ok === true, false, "verifier 回执无效（ok 不真）");
  assert.ok([...dr.readDefects(runDir).defects.values()].some((d) => d.checkId === "INVALID-VERIFIER" && d.source === "verifier:s1"));
  rmSync(dir, { recursive: true, force: true });
});

// ── 回执过期：对象换版 → 新复核任务（旧回执不冒充新版已验） ──
test("A3 反例：复核对象换版 → 复核任务换新号重派（旧版回执不冒充新版已验）", async () => {
  const { dir, runDir } = mk();
  const dispatched = [];
  const deps = { dispatch: async (run, agent, input) => { dispatched.push(input.length); return { status: "done", answer: cleanAnswer(agent, input) }; } };
  const dj = mkDispatchJob();
  const base = { run: { runDir }, runDir, deps, dispatchJob: dj, stage: "S2", objectId: "s2:plan-package", verifyPrompt: "v\n验收对象版本：[{\"o\":1}]", qaPrompt: "q\n验收对象版本：[{\"o\":1}]", coverage: [{ o: 1 }] };
  const r1 = await stageReview(base);
  if (r1.green !== true) console.error("R1 NOT GREEN:", JSON.stringify({ vValid: r1.vValid, qValid: r1.qValid, blocking: r1.blocking, vFails: r1.vFails, qFails: r1.qFails }));
  assert.equal(r1.green, true);
  const n1 = dispatched.length;
  // 同对象同版重跑：同号同参复用（不重复派发）
  await stageReview(base);
  assert.equal(dispatched.length, n1, "同版复用不重派");
  // 对象换版（内容变：coverage 与派发词同源一起变）→ 新复核任务真实重派
  const cov2 = [{ o: 2 }];
  const r2 = await stageReview({ ...base, verifyPrompt: "v2\n验收对象版本：" + JSON.stringify(cov2), qaPrompt: "q2\n验收对象版本：" + JSON.stringify(cov2), coverage: cov2 });
  assert.equal(r2.green, true);
  assert.ok(dispatched.length > n1, "换版即真实重派（旧回执不顶替）");
  rmSync(dir, { recursive: true, force: true });
});

// ── FD 来源号正确但金额/公式错误：verifier 拦下并登记，调用段不放行 ──
test("A3 反例：FD 来源映射正确但金额错误 → verifier P0 阻断登记（不放行）", async () => {
  const { dir, runDir } = mk();
  const cov = [{ o: 1, issueId: "ISS-1" }]; // 回执项带 issueId 时须在覆盖集合内（validateVerificationReceipt 口径）
  const deps = {
    dispatch: async (run, agent, input) => agent === "verifier"
      ? { status: "done", answer: JSON.stringify({ checks: [{ checkId: "V-FD-1", level: "P0", text: "FD-1 金额与获准包不符（记录额 1000 vs 底稿 900）", issueId: "ISS-1" }], coverage: JSON.parse(input.split("\n").find((l) => l.startsWith("验收对象版本：")).slice("验收对象版本：".length)), done: true }) }
      : { status: "done", answer: cleanAnswer(agent, input) },
  };
  const r = await stageReview({ run: { runDir }, runDir, deps, dispatchJob: mkDispatchJob(), stage: "S4", objectId: "s4:findings:abc", owner: "working-paper-writer", verifyPrompt: "v\n验收对象版本：" + JSON.stringify(cov), qaPrompt: "q\n验收对象版本：" + JSON.stringify(cov), coverage: cov });
  assert.equal(r.green, false, "金额错误不放行");
  const d = [...dr.readDefects(runDir).defects.values()].find((x) => x.checkId === "V-FD-1");
  assert.ok(d && d.stage === "S4" && d.owner === "working-paper-writer", "缺陷登记归口底稿写手");
  rmSync(dir, { recursive: true, force: true });
});

// ── S1 集成：复核链缺失（夹具回执坏）→ S1 停线不进 G2 ──
test("A3 集成反例：S1 复核 QA 坏回执 → S1 停线（GATE），不进 G2", async () => {
  const { dir, runDir, projectRoot } = mk();
  mkdirSync(join(projectRoot, "project_profile"), { recursive: true });
  writeFileSync(join(projectRoot, "project_profile", "project_brief.md"), "# 项目名片 · t\n\n- 被审计单位：甲公司\n- 审计范围：采购\n- 审计期间：2023-01-01 至 2023-12-31\n", "utf-8");
  const acq = acquire(runDir, "t-main", { caller: "t-main", flowVersion: "flow-v2", projectRoot });
  assert.equal(acq.ok, true);
  const lock = acquireProjectRunLock(projectRoot, { script: "a3-test", runDir });
  try {
    const deps = {
      openRun: async (rd, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
      dispatch: async (run, agent, prompt, opts = {}) => {
        const rid = opts.requestId ?? "";
        if (agent === "qa-gatekeeper" && rid.startsWith("flow2-s1:review:")) return { agent, conversationId: "c", requestId: rid, status: "done", answer: "垃圾回执无尾行" };
        const rb = handleReviewDispatch(agent, rid, prompt);
        if (rb) return { agent, ...rb };
        // 通知书主派发
        mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
        writeFileSync(join(projectRoot, "deliverables", "审计通知书.docx"), Buffer.alloc(4096, 65));
        return { agent, conversationId: "c", requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items: [{ name: "台账", note: "核对", 类型: "台账记录", 期间: "2023" }], done: true }) };
      },
      answerText: async (run, st) => st.text ?? st.answer ?? "",
      abandonRequest: async () => "none",
      reviewDeliverable: async () => ({ approved: false, awaitingClearance: true }),
      renderMaterialsXlsx: async (root) => { writeFileSync(join(root, "deliverables", "资料清单.xlsx"), "fake-xlsx"); },
      now: () => Date.now(),
    };
    await assert.rejects(
      () => runFlow2S1Service(["--project-root", projectRoot, "--run-dir", runDir, "--caller", "t-main"], deps, lock),
      (e) => e.code === "GATE" && /S1 独立复核\/QA 未通过/.test(e.message),
      "QA 坏回执即停线（不进 G2）",
    );
    assert.ok([...dr.readDefects(runDir).defects.values()].some((d) => d.source === "qa:s1"), "阻断缺陷登记在册");
  } finally { lock.release(); }
  rmSync(dir, { recursive: true, force: true });
});
