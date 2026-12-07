// C2 存量死角解锁测试（docs/sop/完成契约根治_实施方案_20261125.md C2；M-08 merge -r1 实案）：
// acceptExecWithRecovery 的 done＋sameSpec 复用分支在 return 前核验 outputClaim 产物存在性——
//   产物在盘 → 照旧复用快照；缺失 → 不复用，supersede 留痕换 -rN 重派（回执注 artifact-missing-after-done）。
// 边界：相对 outputClaim 以租约 identity.projectRoot 为基；无从解析（无租约/未登记 projectRoot）跳过核验保旧语义；
//       无 outputClaim 的 job 不核验；真失败（failed 有 dispatch-done 回执且无 supersede 留痕）仍拒自动换号。
// 用法：node --test tests/s3-artifact-missing-recovery.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptExecWithRecovery } from "../scripts/flow2-s3.mjs";
import { acquire } from "../src/control.mjs";
import { submitJob, transitionJob, getJob } from "../src/job-ledger.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "s3-artifact-missing-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));

let seq = 0;
/** 建 runDir＋项目根＋flow-v2 租约（identity.projectRoot 供相对 outputClaim 解析）；withRoot=false 模拟未登记 projectRoot 的旧租约 */
function mkCase({ withRoot = true } = {}) {
  const n = ++seq;
  const projectRoot = join(ROOT, `p${n}`);
  const runDir = join(ROOT, `r${n}`);
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  const identity = { caller: "pi-main", flowVersion: "flow-v2", ...(withRoot ? { projectRoot } : {}) };
  const r = acquire(runDir, "pi-main", identity);
  assert.ok(r.ok, r.reason);
  return { projectRoot, runDir };
}

/** 受理并模拟一次"会话终态 done"落账（dispatchJob 口径：dispatch-done 回执） */
function ranDone(runDir, spec) {
  const acc = submitJob(runDir, spec);
  assert.ok(acc.ok, acc.reason);
  transitionJob(runDir, spec.jobId, "running");
  transitionJob(runDir, spec.jobId, "done", { receipt: { gate: "dispatch", status: "done", conversationId: 1 } });
}

const mkSpec = (jobId, input, outputClaim) => ({ jobId, agent: "plan-writer", action: null, input, ...(outputClaim ? { outputClaim } : {}) });
const writeArtifact = (projectRoot, rel) => writeFileSync(join(projectRoot, rel), JSON.stringify({ programs: [{ id: "P01" }] }), "utf-8");

test("done＋产物在盘（相对 outputClaim）→ 照旧复用同号，无 supersede", () => {
  const { projectRoot, runDir } = mkCase();
  const spec = mkSpec("flow2-s2:merge:aaaa1111", "统稿输入", "deliverables/programs.json");
  ranDone(runDir, spec);
  writeArtifact(projectRoot, "deliverables/programs.json");
  const target = acceptExecWithRecovery(runDir, spec);
  assert.equal(target.jobId, spec.jobId);
  assert.equal(getJob(runDir, spec.jobId).status, "done");
  assert.ok(!getJob(runDir, spec.jobId).receipts.some((r) => r.gate === "supersede"));
});

test("done＋产物缺失（相对 outputClaim）→ supersede 留痕换 -r1；产物补齐后沿链复用 -r1 不开 -r2", () => {
  const { projectRoot, runDir } = mkCase();
  const spec = mkSpec("flow2-s2:merge:bbbb2222", "统稿输入", "deliverables/programs.json");
  ranDone(runDir, spec); // 会话 done 但 write 截断：deliverables/ 空（M-08 merge -r1 现场）
  const target = acceptExecWithRecovery(runDir, spec);
  assert.equal(target.jobId, `${spec.jobId}-r1`);
  const old = getJob(runDir, spec.jobId);
  assert.equal(old.status, "failed");
  assert.match(old.failReason, /产物缺失/);
  const rc = old.receipts.find((r) => r.gate === "supersede");
  assert.equal(rc.supersededBy, `${spec.jobId}-r1`);
  assert.match(rc.note, /artifact-missing-after-done/);
  assert.equal(getJob(runDir, target.jobId).status, "received"); // 新号已受理待派发
  // 模拟 -r1 执行成功且产物落盘 → 重跑沿 supersede 链复用 -r1（幂等，不无限开新轮）
  transitionJob(runDir, target.jobId, "running");
  transitionJob(runDir, target.jobId, "done", { receipt: { gate: "dispatch", status: "done", conversationId: 2 } });
  writeArtifact(projectRoot, "deliverables/programs.json");
  const again = acceptExecWithRecovery(runDir, spec);
  assert.equal(again.jobId, `${spec.jobId}-r1`);
  assert.equal(getJob(runDir, `${spec.jobId}-r2`), null);
});

test("done＋产物缺失（绝对 outputClaim）→ 同样换号", () => {
  const { projectRoot, runDir } = mkCase();
  const abs = join(projectRoot, "中间稿", "审计方案.md");
  const spec = mkSpec("flow2-s2:plan:cccc3333", "投影输入", abs);
  ranDone(runDir, spec);
  const target = acceptExecWithRecovery(runDir, spec);
  assert.equal(target.jobId, `${spec.jobId}-r1`);
  assert.match(getJob(runDir, spec.jobId).failReason, /产物缺失/);
});

test("无 outputClaim → 不核验，照旧复用（S3 exec 等旧口径不变）", () => {
  const { runDir } = mkCase();
  const spec = mkSpec("flow2-s3:exec:P001:dddd4444", "核查输入", null);
  ranDone(runDir, spec);
  assert.equal(acceptExecWithRecovery(runDir, spec).jobId, spec.jobId);
});

test("相对 outputClaim 但租约未登记 projectRoot → 无从核验，跳过保旧语义", () => {
  const { runDir } = mkCase({ withRoot: false });
  const spec = mkSpec("flow2-s2:merge:eeee5555", "统稿输入", "deliverables/programs.json");
  ranDone(runDir, spec);
  assert.equal(acceptExecWithRecovery(runDir, spec).jobId, spec.jobId);
});

test("真失败（failed 有 dispatch-done 回执、无 supersede 留痕）→ 仍拒自动换号", () => {
  const { runDir } = mkCase();
  const spec = mkSpec("flow2-s2:merge:ffff6666", "统稿输入", "deliverables/programs.json");
  ranDone(runDir, spec);
  transitionJob(runDir, spec.jobId, "failed", { reason: "执行后真失败" });
  assert.throws(() => acceptExecWithRecovery(runDir, spec), /已有执行回执/);
});

test("done＋规格漂移（input 变）→ 仍拒换号（防重复执行优先于产物核验）", () => {
  const { projectRoot, runDir } = mkCase();
  const spec = mkSpec("flow2-s2:merge:abcd7777", "统稿输入", "deliverables/programs.json");
  ranDone(runDir, spec);
  writeArtifact(projectRoot, "deliverables/programs.json");
  assert.throws(() => acceptExecWithRecovery(runDir, { ...spec, input: "漂移后的输入" }), /规格已漂移/);
});

test("恢复轮次已受理但从未派发（崩溃在受理后、转 running 前）→ 重跑复用该轮，不再新开一号（每次续跑多开 -rN 的根因）", () => {
  const { runDir } = mkCase();
  const spec = mkSpec("flow2-s5:sec:r1:abcd8888", "起草输入", null);
  const acc = submitJob(runDir, spec);
  assert.ok(acc.ok, acc.reason);
  transitionJob(runDir, spec.jobId, "running");
  transitionJob(runDir, spec.jobId, "failed", { reason: "派发未 done：模拟会话失败", receipt: { gate: "dispatch", status: "failed" } });
  const r1 = acceptExecWithRecovery(runDir, spec);
  assert.equal(r1.jobId, `${spec.jobId}-r1`);
  assert.equal(getJob(runDir, r1.jobId).status, "received", "-r1 已受理，尚未派发即崩溃");
  const r1Again = acceptExecWithRecovery(runDir, spec);
  assert.equal(r1Again.jobId, `${spec.jobId}-r1`, "同一轮直接复用");
  assert.equal(getJob(runDir, `${spec.jobId}-r2`), null, "不开 -r2");
  assert.equal(getJob(runDir, r1.jobId).status, "received", "状态不动");
});

test("done＋通配匹配件是链首次派发前的旧文件 → 拒复用换号（B9 旧件冒充）；重派写回 → 沿链复用", () => {
  const { projectRoot, runDir } = mkCase();
  mkdirSync(join(projectRoot, "analysis", "底稿"), { recursive: true });
  const abs = join(projectRoot, "analysis", "底稿", "底稿_ISS-1_事项.xlsx");
  writeFileSync(abs, "上一批旧件");
  const t0 = Date.now() - 60_000;
  const old = new Date(t0 - 10_000);
  utimesSync(abs, old, old);
  const spec = mkSpec("flow2-s4:wp:P01:ab12cd34", "编制输入", "analysis/底稿/底稿_ISS-1_*.xlsx");
  const acc = submitJob(runDir, spec);
  assert.ok(acc.ok, acc.reason);
  transitionJob(runDir, spec.jobId, "running");
  transitionJob(runDir, spec.jobId, "done", { receipt: { gate: "dispatch", status: "done", conversationId: 1, startedAt: new Date(t0).toISOString() } });
  const target = acceptExecWithRecovery(runDir, spec);
  assert.equal(target.jobId, `${spec.jobId}-r1`, "旧件压根没动，不算本轮交付→拒复用");
  assert.match(getJob(runDir, spec.jobId).failReason, /产物缺失/);
  transitionJob(runDir, target.jobId, "running");
  writeFileSync(abs, "重派写回"); // 返工写回原文件，mtime 自然更新
  transitionJob(runDir, target.jobId, "done", { receipt: { gate: "dispatch", status: "done", conversationId: 2, startedAt: new Date().toISOString() } });
  assert.equal(acceptExecWithRecovery(runDir, spec).jobId, `${spec.jobId}-r1`, "写回后沿链复用，不开 -r2");
});

test("done＋非首份声明（outputClaims）产物缺失 → 同样拒复用换号（B3 同批多声明）", () => {
  const { projectRoot, runDir } = mkCase();
  mkdirSync(join(projectRoot, "analysis", "底稿"), { recursive: true });
  writeFileSync(join(projectRoot, "analysis", "底稿", "底稿_ISS-1_事项.xlsx"), "首份在盘");
  const spec = { ...mkSpec("flow2-s4:wp:P01:ef56ab78", "编制输入", "analysis/底稿/底稿_ISS-1_*.xlsx"), outputClaims: ["analysis/底稿/底稿_ISS-2_*.xlsx"] };
  ranDone(runDir, spec); // 回执无 startedAt（旧台账形态）→ 跳过时间判定，只验存在性
  const target = acceptExecWithRecovery(runDir, spec);
  assert.equal(target.jobId, `${spec.jobId}-r1`);
  assert.match(getJob(runDir, spec.jobId).failReason, /产物缺失/);
});
