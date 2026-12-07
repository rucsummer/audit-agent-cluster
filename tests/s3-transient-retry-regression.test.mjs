// TEST_ONLY：dispatchJob 瞬时重试回归——真实 job-ledger 落账 + 脚本化 deps，不调用模型、不真实退避。
// 覆盖：重挂路径瞬时失败查活续等、普通路径确认死后换号、非瞬时立即停、人工停止不复活、封顶 5 次。
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
function findRepo(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf-8")).name === "audit-agent-cluster") return dir;
    if (dirname(dir) === dir) throw new Error("TEST_ONLY：向上未找到 audit-agent-cluster/package.json");
  }
}
const REPO = findRepo(dirname(SELF));
const BASE = join(REPO, "tests", "_artifacts", "merge-20261122");
assert.ok(statSync(join(REPO, "tests")).isDirectory(), "夹具父目录必须是仓库 tests");
mkdirSync(BASE, { recursive: true });

const { dispatchJob } = await import(pathToFileURL(join(REPO, "scripts", "flow2-s3.mjs")).href);
const { submitJob, transitionJob, getJob, readJobs } = await import(pathToFileURL(join(REPO, "src", "job-ledger.mjs")).href);

const BASE_ID = "flow2-s3:exec:P001:transient";
const TRANSIENT = { ok: false, settled: { status: "error", reason: "Connection error", detail: "fetch failed", conversationId: "TEST_ONLY-lane" } };
const DONE = { ok: true, settled: { status: "done", reason: undefined, conversationId: "TEST_ONLY-lane", answer: "TEST_ONLY 核查回执" }, retries: 0 };

function fixture(t, mode) {
  assert.ok(statSync(BASE).isDirectory(), "夹具只允许落已存在的合并 artifacts 目录");
  const dir = mkdtempSync(join(BASE, `s3-transient-${mode}-`));
  const runDir = join(dir, "run");
  mkdirSync(runDir);
  t.diagnostic(`TEST_ONLY fixture: ${dir}`);
  const spec = { jobId: BASE_ID, agent: "business-analyst", action: null, input: `TEST_ONLY ${mode} 核查提示词` };
  const run = { TEST_ONLY: true, mode };
  const calls = { exec: [], live: [], sleeps: [] };
  return { dir, runDir, spec, run, calls };
}

function makeDeps(fx, script, { live = false } = {}) {
  return {
    execProgram: async (run, spec) => {
      assert.equal(run, fx.run);
      fx.calls.exec.push(spec.jobId);
      return script[Math.min(fx.calls.exec.length - 1, script.length - 1)];
    },
    findLiveProgramTask: async (run, jobId) => {
      fx.calls.live.push(jobId);
      return live ? { id: "TEST_ONLY-live-task" } : undefined;
    },
    answerText: async (run, settled) => {
      assert.equal(settled.status, "done");
      return settled.answer;
    },
    sleep: async (ms) => { fx.calls.sleeps.push(ms); },
  };
}

test("TEST_ONLY 重挂路径：瞬时失败但任务仍活——保持running重挂等待，不换号不双跑", { concurrency: false }, async (t) => {
  const fx = fixture(t, "reattach-alive");
  assert.equal(submitJob(fx.runDir, fx.spec).ok, true);
  assert.equal(transitionJob(fx.runDir, BASE_ID, "running").ok, true);
  const deps = makeDeps(fx, [TRANSIENT, DONE], { live: true });
  const holder = {};
  const result = await dispatchJob(fx.run, fx.runDir, fx.spec, deps, { holder });
  assert.equal(result.reused, false);
  assert.equal(result.settled.status, "done");
  assert.deepEqual(fx.calls.exec, [BASE_ID, BASE_ID], "两次都是同号重挂等待");
  assert.deepEqual(fx.calls.sleeps, [30000]);
  assert.equal(readJobs(fx.runDir).jobs.size, 1, "不换号、不登记额外任务");
  assert.equal(getJob(fx.runDir, BASE_ID).status, "done");
  assert.equal(holder.jobId, BASE_ID);
});

test("TEST_ONLY 普通派发：瞬时失败且任务已死——落failed后恢复换号，新号跑成", { concurrency: false }, async (t) => {
  const fx = fixture(t, "redispatch-dead");
  const deps = makeDeps(fx, [TRANSIENT, DONE]);
  const holder = {};
  const result = await dispatchJob(fx.run, fx.runDir, fx.spec, deps, { holder });
  assert.equal(result.settled.status, "done");
  assert.deepEqual(fx.calls.exec, [BASE_ID, `${BASE_ID}-r1`]);
  assert.deepEqual(fx.calls.sleeps, [30000]);
  assert.equal(readJobs(fx.runDir).jobs.size, 2);
  const base = getJob(fx.runDir, BASE_ID);
  assert.equal(base.status, "failed");
  assert.match(base.failReason ?? "", /瞬时网络错误原地重试1/);
  assert.equal(getJob(fx.runDir, `${BASE_ID}-r1`).status, "done");
  assert.equal(holder.jobId, `${BASE_ID}-r1`, "fail-fast abort 需要拿到最终换号后的 jobId");
});

test("TEST_ONLY 非瞬时失败：立即停线，不重试不退避", { concurrency: false }, async (t) => {
  const fx = fixture(t, "hard-fail");
  const deps = makeDeps(fx, [{ ok: false, settled: { status: "error", reason: "契约校验失败：confirmed 缺 facts" } }]);
  await assert.rejects(
    dispatchJob(fx.run, fx.runDir, fx.spec, deps),
    (e) => e.code === "FAILED" && /契约校验失败/.test(e.message),
  );
  assert.equal(fx.calls.exec.length, 1);
  assert.deepEqual(fx.calls.sleeps, []);
  assert.equal(getJob(fx.runDir, BASE_ID).status, "failed");
});

test("TEST_ONLY 人工停止/aborted：不是瞬时故障，绝不自动复活", { concurrency: false }, async (t) => {
  const fx = fixture(t, "aborted");
  const deps = makeDeps(fx, [{ ok: false, settled: { status: "unanswered", reason: "aborted（fail-fast 或人工停止）" } }], { live: true });
  await assert.rejects(
    dispatchJob(fx.run, fx.runDir, fx.spec, deps),
    (e) => e.code === "FAILED" && /aborted/.test(e.message),
  );
  assert.equal(fx.calls.exec.length, 1, "人工停止不得触发任何重试");
  assert.deepEqual(fx.calls.sleeps, []);
});

test("TEST_ONLY 连续瞬时失败：封顶5次、退避30→120s，最终停线并留痕", { concurrency: false }, async (t) => {
  const fx = fixture(t, "cap");
  const deps = makeDeps(fx, [TRANSIENT]);
  await assert.rejects(
    dispatchJob(fx.run, fx.runDir, fx.spec, deps),
    (e) => e.code === "FAILED" && /Connection error/.test(e.message),
  );
  assert.deepEqual(fx.calls.exec, [BASE_ID, `${BASE_ID}-r1`, `${BASE_ID}-r2`, `${BASE_ID}-r3`, `${BASE_ID}-r4`]);
  assert.deepEqual(fx.calls.sleeps, [30000, 60000, 90000, 120000]);
  assert.equal(readJobs(fx.runDir).jobs.size, 5);
  assert.equal(getJob(fx.runDir, `${BASE_ID}-r4`).status, "failed");
});
