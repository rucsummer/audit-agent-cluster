// 完成契约接入 S3 派单器（C1/C4，docs/普通Pi会话编排_详细解决方案.md）：
// 会话正常结束 ≠ 任务完成。S3 exec 派发词要回执（done:true），agent 回 done:false 时：
//   不得记 done → 违约落 failed（无 dispatch-done 回执）→ 换号重派（预算内）；第二次做完 → -r1 记 done、结论入账；
//   同因连败两次 → 停线升级人工（CONTRACT_VIOLATION，不烧第三次）；尾行无 JSON（软违约）→ 每轮都不记 done，
//   交给 S3 既有"机读闸自动更正"（≤2 轮带注记重派，2026-10-25 实案证明有效）兜底；仍不过才停线转人工。
// 用法：node --test tests/s3-completion-contract.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S3, readChecks } from "../scripts/flow2-s3.mjs";
import { acquire } from "../src/control.mjs";
import { listJobs } from "../src/job-ledger.mjs";
import { whenXlsxIdle } from "../src/deliverables.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "s3-contract-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;

function mkCase() {
  const n = ++seq;
  const root = join(ROOT, `p${n}`);
  const runDir = join(ROOT, `r${n}`);
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [
    { id: "P001", 事项名称: "保证金收退核对", 程序步骤: ["取合同台账"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001" },
  ] }), "utf-8");
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  assert.ok(r.ok, r.reason);
  return { root, runDir };
}

const CHECK = { checkId: "P001-C2", subject: "重复收取疑点", conclusion: "suspect", process: "逐笔比对", logic: "时间紧邻凭证缺失，待验证", basis: "银行对账单.xlsx" };
const goodOf = (unit) => JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: unit, checks: [{ ...CHECK, checkId: `${unit}-C2` }], done: true });

/** 假派发：read 类照常回 done:true；exec 按"单元号→回答序列"回话（序列用尽回合格回执）。
 *  注意假回答别含"截断"字样——S3 把它当"任务太大"信号触发拆半重派。 */
function mkDeps(byUnit = {}) {
  const calls = [];
  const queues = Object.fromEntries(Object.entries(byUnit).map(([k, v]) => [k, [...v]]));
  const dispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    calls.push({ agent, rid });
    if (rid.startsWith("flow2-s3:read:")) return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ itemId: rid.slice(14), summary: "已通读全件", limits: "无", done: true }) };
    if (rid.startsWith("flow2-s3:exec:")) {
      const unit = rid.slice("flow2-s3:exec:".length).split(":")[0];
      const a = (queues[unit] ?? []).shift() ?? goodOf(unit);
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: a };
    }
    throw new Error(`假 dispatch 收到意外派发：${agent}｜${rid}`);
  };
  const deps = {
    openRun: async (runDir, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir, root: { id: "fake-root", commit: async (fn) => { await fn({ doc: async () => ({ receipts: [] }) }); } }, close: async () => {} }),
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
    dispatch, answerText: async (r, s) => s.answer ?? "",
    execProgram: async (run, spec) => { const s = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId }); return { ok: s.status === "done", settled: s, retries: 0 }; },
    findLiveProgramTask: async () => undefined,
    now: () => Date.now(),
  };
  return { deps, calls };
}
const execCalls = (calls) => calls.filter((c) => c.rid.startsWith("flow2-s3:exec:"));
const drain = async (root) => { await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx")).catch(() => {}); await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx")).catch(() => {}); };

test("S3 exec：done:false → 不记 done、换号重派；第二次做完 → -r1 记 done、结论入账", async () => {
  const { root, runDir } = mkCase();
  const honest = "只做了一半，写盘中断\n" + JSON.stringify({ segment: "flow2-s3", programId: "P001", checks: [], done: false, reason: "写盘中断" });
  const { deps, calls } = mkDeps({ P001: [honest] });
  const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  await drain(root);
  assert.equal(r.ok, true, "线不停：换号后做完");
  assert.equal(execCalls(calls).length, 2, "恰好重派一次");
  const jobs = listJobs(runDir).filter((j) => j.jobId.startsWith("flow2-s3:exec:"));
  const base = jobs.find((j) => !/-r\d+$/.test(j.jobId));
  const r1 = jobs.find((j) => j.jobId === `${base.jobId}-r1`);
  assert.equal(base.status, "failed", "诚实回执 done:false 不得记 done");
  assert.match(base.failReason ?? "", /契约违约.*receipt-false/);
  assert.equal((base.receipts ?? []).some((x) => x.gate === "dispatch" && x.status === "done"), false, "无 dispatch-done 回执");
  assert.ok(r1 && r1.status === "done", "-r1 记 done");
  assert.equal(readChecks(runDir).get("P001|P001-C2")?.conclusion, "suspect", "重派后的结论入账");
});

test("S3 exec：同因连败两次 done:false → 停线升级人工（CONTRACT_VIOLATION），不烧第三次", async () => {
  const { root, runDir } = mkCase();
  const honest = JSON.stringify({ segment: "flow2-s3", programId: "P001", checks: [], done: false, reason: "资料不在" });
  const { deps, calls } = mkDeps({ P001: [honest, honest] });
  let err = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { err = e; });
  assert.ok(err, "须停线");
  assert.equal(err.code, "CONTRACT_VIOLATION");
  assert.match(err.message, /同因连败/);
  assert.match(err.message, /转人工|升级人工/, "停线语指明归人");
  assert.equal(execCalls(calls).length, 2, "只跑两次");
  assert.ok(listJobs(runDir).filter((j) => j.jobId.startsWith("flow2-s3:exec:")).every((j) => j.status === "failed"), "无一记 done");
  assert.equal(readChecks(runDir).size, 0, "无结论入账");
});

test("S3 exec：尾行无 JSON（软违约）→ 每轮都不记 done、交给既有机读闸自动更正（≤2 轮）；仍不过才停线转人工", async () => {
  const { root, runDir } = mkCase();
  const { deps, calls } = mkDeps({ P001: ["我做完了，结论都在上面。", "这次也没有回执。", "还是只有正文。"] });
  let err = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { err = e; });
  assert.ok(err && err.code === "CONTRACT_VIOLATION", `须以契约违约停线：${err?.code} ${err?.message}`);
  assert.match(err.message, /软违约.*receipt-missing/);
  assert.equal(execCalls(calls).length, 3, "原派发＋两轮带注记更正，不更多");
  const jobs = listJobs(runDir).filter((j) => j.jobId.startsWith("flow2-s3:exec:"));
  assert.equal(jobs.length, 3);
  assert.ok(jobs.every((j) => j.status === "failed"), "无回执的会话一轮都不得记 done");
  assert.equal(readChecks(runDir).size, 0);
});
