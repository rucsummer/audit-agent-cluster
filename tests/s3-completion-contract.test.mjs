// S3 完成契约：诚实未完成保留受阻；软回执缺陷仍由机读闸有界更正。
// 用法：node --test tests/s3-completion-contract.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S3, readChecks } from "../scripts/flow2-s3.mjs";
import { demoteJob } from "../src/completion-contract.mjs";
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

test("S3 诚实未完成受阻；跨运行不重派、不登记结论；明确放行后执行", async () => {
  const { root, runDir } = mkCase();
  const honest=JSON.stringify({segment:"flow2-s3",programId:"P001",checks:[],done:false,reason:"所需输入未随单"});
  const {deps,calls}=mkDeps({P001:[honest]});
  const argv=["--project-root",root,"--run-dir",runDir,"--caller","pi-main"];
  for(let i=0;i<2;i++) await assert.rejects(()=>runFlow2S3(argv,deps),e=>e.code==="DISPATCH_BLOCKED");
  await drain(root); assert.equal(execCalls(calls).length,1); assert.equal(readChecks(runDir).size,0);
  const jobs=listJobs(runDir).filter(j=>j.jobId.startsWith("flow2-s3:exec:")); assert.equal(jobs.length,1); assert.equal(jobs[0].status,"blocked");
  assert.ok(demoteJob(runDir,jobs[0].jobId,{reason:"已核实并修正输入"}).ok);
  assert.equal((await runFlow2S3(argv,deps)).ok,true); await drain(root);
  assert.equal(execCalls(calls).length,2); assert.equal(readChecks(runDir).get("P001|P001-C2")?.conclusion,"suspect");
  assert.equal(listJobs(runDir).find(j=>j.jobId===jobs[0].jobId).status,"blocked");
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

test("done:false原因提及截断也不能绕过受阻而自动拆半", async () => {
  const {root,runDir}=mkCase(); const honest=JSON.stringify({done:false,reason:"所需资料未随单，原文含截断标记"});
  const {deps,calls}=mkDeps({P001:[honest]});
  await assert.rejects(()=>runFlow2S3(["--project-root",root,"--run-dir",runDir,"--caller","pi-main"],deps),e=>e.code==="DISPATCH_BLOCKED");
  await drain(root); assert.equal(execCalls(calls).length,1); assert.equal(readChecks(runDir).size,0);
});
