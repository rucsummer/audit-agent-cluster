// gap① 回归：resume 哈希漂移孤儿双派（历史项目全量 S3 P10-U1/P15-U4 实案 + S4 rework 同族）。
// 钉死：①S3 exec jobId/inputHash 不吃 engineNote（易变引擎表清单经 liveNote 派发时注入，设计稿 §4.4 稳定标识）；
//       ②退件更正注记仍改 jobId（C11-OI-5 语义不丢）；③orphanFamilyOf 逻辑族前缀（尾冒号定界不误匹配）；
//       ④S4 reworkJobKey 不吃 verify attemptId（rounds+objectVersion+input 稳定键）；
//       ⑤dispatchJob 重派前收尸同族不同哈希 running 孤儿，自身链与 done 不误收。
// 用法：node --test tests/gap1-stable-jobid-regression.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUnitSpec, buildExecSpec, dispatchJob } from "../scripts/flow2-s3.mjs";
import { reworkJobKey } from "../scripts/flow2-s4.mjs";
import { inputHash, orphanFamilyOf, submitJob, transitionJob, getJob } from "../src/job-ledger.mjs";
import { acquire } from "../src/control.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "gap1-stable-jobid-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));

const program = { id: "P10", 事项名称: "结算服务量核对", 责任角色: "business-analyst", 风险依据: "M-001" };
const unit = { unitId: "P10-U1", programId: "P10", 单元内容: "核对服务量", 输入素材: "台账", 验收口径: "全量", 产物: "明细" };

test("S3 buildUnitSpec：engineNote 漂移不改 jobId/inputHash，清单经 liveNote 注入不进 input", () => {
  const before = buildUnitSpec(unit, program, [], [], "p01u3_settle_base（约122行）", new Map());
  const after = buildUnitSpec(unit, program, [], [], "p01u3_settle_base（约122行）、new_table（约5行）", new Map());
  assert.equal(before.jobId, after.jobId, "引擎表清单增减不得漂移 jobId（孤儿双派根因）");
  assert.equal(inputHash(before.input), inputHash(after.input), "inputHash 同稳（防 acceptExecWithRecovery 误判规格漂移换号）");
  assert.ok(before.liveNote.includes("p01u3_settle_base"), "liveNote 须携带引擎实表清单（派发词内容保留）");
  assert.ok(after.liveNote.includes("new_table"));
  assert.notEqual(before.liveNote, after.liveNote);
  assert.ok(!before.input.includes("p01u3_settle_base"), "引擎清单不进 input（任务指纹）");
});

test("S3 buildExecSpec：engineNote 漂移不改 jobId（程序级同纪律）", () => {
  const a = buildExecSpec(program, [], [], new Map(), null, "tableA（约10行）");
  const b = buildExecSpec(program, [], [], new Map(), null, "tableA（约10行）、tableB（约20行）");
  assert.equal(a.jobId, b.jobId);
  assert.equal(inputHash(a.input), inputHash(b.input));
  assert.ok(a.liveNote.includes("tableA") && !a.input.includes("tableA（约10行）"));
});

test("S3 退件更正注记仍改 jobId（C11-OI-5：注记进 prompt→新号真重跑，语义不丢）", () => {
  const base = buildUnitSpec(unit, program, [], [], "tableA", new Map());
  const noted = buildUnitSpec(unit, program, [], [], "tableA", new Map([["P10-U1", "evidence 改 {file,loc,note} 对象"]]));
  assert.notEqual(base.jobId, noted.jobId, "定向整改注记须换号真重跑");
  assert.ok(noted.input.includes("evidence 改"));
});

test("orphanFamilyOf：逻辑族前缀去哈希/恢复轮，尾冒号定界不误匹配相邻单元", () => {
  assert.equal(orphanFamilyOf("flow2-s3:exec:P10-U1:0e349c68"), "flow2-s3:exec:P10-U1:");
  assert.equal(orphanFamilyOf("flow2-s3:exec:P10-U1:0e349c68-r1"), "flow2-s3:exec:P10-U1:");
  assert.equal(orphanFamilyOf("flow2-s4:rework:DR-AB12:abc123def456"), "flow2-s4:rework:DR-AB12:");
  assert.ok(!"flow2-s3:exec:P10-U10:aaaaaaaa".startsWith(orphanFamilyOf("flow2-s3:exec:P10-U1:bbbbbbbb")), "P10-U1 族不得误匹配 P10-U10");
  assert.ok(!"flow2-s3:exec:P10:aaaaaaaa".startsWith(orphanFamilyOf("flow2-s3:exec:P10-U1:bbbbbbbb")), "程序级 P10 与单元级 P10-U1 不同族");
});

test("S4 reworkJobKey：稳定键不吃 verify attemptId，随 rounds/objectVersion/input 变", () => {
  const d = { rounds: 2, objectVersion: "wpfp-v1" };
  const k = reworkJobKey(d, "缺陷返工输入");
  assert.equal(k, reworkJobKey(d, "缺陷返工输入"), "同缺陷同轮同工件→同键（resume 重挂不漂移）");
  assert.notEqual(reworkJobKey({ rounds: 3, objectVersion: "wpfp-v1" }, "缺陷返工输入"), k, "真实下一轮→新键真返工");
  assert.notEqual(reworkJobKey({ rounds: 2, objectVersion: "wpfp-v2" }, "缺陷返工输入"), k, "工件版本变→新键");
  assert.notEqual(reworkJobKey(d, "不同返工输入"), k, "返工输入变→新键");
  assert.equal(k.length, 12);
});

let seq = 0;
function mkCase() {
  const n = ++seq;
  const runDir = join(ROOT, `r${n}`);
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: join(ROOT, `p${n}`) });
  assert.ok(r.ok, r.reason);
  return { runDir };
}

test("dispatchJob 重派前收尸同族不同哈希 running 孤儿；done 与自身链不误收（gap① 兜底）", async () => {
  const { runDir } = mkCase();
  const orphanId = "flow2-s3:exec:P10-U1:bbbbbbbb"; // legacy 旧哈希孤儿（仍 running）
  const doneId = "flow2-s3:exec:P10-U1:cccccccc"; // 同族已 done（不得误收）
  submitJob(runDir, { jobId: orphanId, agent: "business-analyst", action: null, input: "旧派发词" });
  transitionJob(runDir, orphanId, "running");
  submitJob(runDir, { jobId: doneId, agent: "business-analyst", action: null, input: "旧派发词" });
  transitionJob(runDir, doneId, "running");
  transitionJob(runDir, doneId, "done", { receipt: { gate: "dispatch", status: "done" } });
  const spec = { jobId: "flow2-s3:exec:P10-U1:aaaaaaaa", agent: "business-analyst", action: null, input: "新派发词", receiptRequired: false };
  const abandoned = [];
  const deps = {
    execProgram: async () => ({ ok: true, settled: { status: "done", conversationId: 1 }, retries: 0 }),
    findLiveProgramTask: async () => undefined,
    answerText: async () => "",
    abandonRequest: async (run, rid) => { abandoned.push(rid); },
    sleep: async () => {},
    now: () => Date.now(),
  };
  const res = await dispatchJob({}, runDir, spec, deps, {});
  assert.ok(res.ok, JSON.stringify(res));
  assert.equal(getJob(runDir, orphanId).status, "failed", "running 孤儿须收尸落 failed");
  assert.match(getJob(runDir, orphanId).failReason, /哈希漂移孤儿收尸/);
  assert.ok(getJob(runDir, orphanId).receipts.some((r) => r.gate === "supersede" && r.note === "hash-drift-orphan-reap"));
  assert.ok(abandoned.includes(orphanId), "孤儿会话须被停住");
  assert.equal(getJob(runDir, doneId).status, "done", "同族 done 不误收");
  assert.ok(!abandoned.includes(doneId));
  assert.equal(getJob(runDir, spec.jobId).status, "done", "新号正常派发");
});