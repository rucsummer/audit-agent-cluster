// pi-ctl job-demote（完成契约 C5 人工补偿）回归：done→failed 留 supersede 痕并指向下一轮号、幂等、非 done 拒、未 bind 拒、缺理由拒
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCtl } from "../scripts/pi-ctl.mjs";
import { dispatchJob as s5Dispatch } from "../scripts/flow2-s5.mjs";
import { demoteJob } from "../src/completion-contract.mjs";
import { acquire } from "../src/control.mjs";
import { submitJob, transitionJob, getJob, readEvents } from "../src/job-ledger.mjs";

const mk = () => {
  const t = mkdtempSync(join(tmpdir(), "pictl-demote-"));
  const root = join(t, "proj"); mkdirSync(root, { recursive: true });
  const runDir = join(t, "run"); mkdirSync(runDir, { recursive: true });
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  return { t, root, runDir };
};
const submit = (runDir, jobId) => {
  const a = submitJob(runDir, { jobId, agent: "plan-writer", input: `写 ${jobId}\n最后一行输出 JSON 回执 {"done":true}` });
  assert.equal(a.ok, true, a.reason);
  transitionJob(runDir, jobId, "running");
};
const demoteArgs = (runDir, root, extra = []) => ["job-demote", "--run-dir", runDir, "--project-root", root, "--caller", "pi-main", "--job-id", "flow2-s2:merge-x", ...extra];

test("job-demote：done→failed，留 supersede 痕并指向下一轮号；重复执行幂等", async () => {
  const { t, root, runDir } = mk();
  try {
    submit(runDir, "flow2-s2:merge-x");
    transitionJob(runDir, "flow2-s2:merge-x", "done", { receipt: { gate: "dispatch", status: "done" } });
    submit(runDir, "flow2-s2:merge-x-r1");
    transitionJob(runDir, "flow2-s2:merge-x-r1", "done", { receipt: { gate: "dispatch", status: "done" } });
    const r = JSON.parse(await runCtl(demoteArgs(runDir, root, ["--reason", "人工核对：合并台账缺 3 个程序、未实际完成", "--by", "审计员甲"])));
    assert.equal(r.ok, true);
    assert.equal(r.redispatchAs, "flow2-s2:merge-x-r2", "链上已有 -r1，降级指向下一空号");
    const j = getJob(runDir, "flow2-s2:merge-x");
    assert.equal(j.status, "failed");
    assert.match(j.failReason, /人工降级（审计员甲）：人工核对/);
    const sup = j.receipts.findLast((x) => x.gate === "supersede");
    assert.equal(sup.supersededBy, "flow2-s2:merge-x-r2");
    assert.equal(sup.demotedBy, "审计员甲");
    assert.ok(j.receipts.some((x) => x.gate === "dispatch" && x.status === "done"), "历史 dispatch-done 回执不改写");
    const ev = readEvents(runDir).find((e) => e.type === "job_demoted");
    assert.equal(ev.jobId, "flow2-s2:merge-x");
    assert.equal(ev.data.redispatchAs, "flow2-s2:merge-x-r2");
    const r2 = JSON.parse(await runCtl(demoteArgs(runDir, root, ["--reason", "手滑再点一次"])));
    assert.equal(r2.reused, true, "已降级任务重复执行=幂等");
    assert.equal(r2.redispatchAs, "flow2-s2:merge-x-r2");
    assert.equal(readEvents(runDir).filter((e) => e.type === "job_demoted").length, 1, "幂等不重复记事件");
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("job-demote：failed 任务人工放行——不改状态与原失败原因，只留 supersede 痕指向下一轮号；幂等", async () => {
  const { t, root, runDir } = mk();
  try {
    submit(runDir, "flow2-s5:sec:r1-overview");
    transitionJob(runDir, "flow2-s5:sec:r1-overview", "failed", { reason: "派发未 done：模拟生成失败", receipt: { gate: "dispatch", status: "failed" } });
    await assert.rejects(() => runCtl(demoteArgs(runDir, root)), /job-demote 须 --job-id/);
    const relArgs = (extra) => ["job-demote", "--run-dir", runDir, "--project-root", root, "--caller", "pi-main", "--job-id", "flow2-s5:sec:r1-overview", ...extra];
    const r = JSON.parse(await runCtl(relArgs(["--reason", "素材已补齐，放行重跑", "--by", "审计员乙"])));
    assert.equal(r.ok, true);
    assert.equal(r.released, true);
    assert.equal(r.redispatchAs, "flow2-s5:sec:r1-overview-r1");
    assert.match(r.next, /自动改派 flow2-s5:sec:r1-overview-r1/);
    const j = getJob(runDir, "flow2-s5:sec:r1-overview");
    assert.equal(j.status, "failed", "failed 终态不回退");
    assert.equal(j.failReason, "派发未 done：模拟生成失败", "原失败原因不改写");
    const sup = j.receipts.findLast((x) => x.gate === "supersede");
    assert.equal(sup.supersededBy, "flow2-s5:sec:r1-overview-r1");
    assert.equal(sup.demoteReason, "素材已补齐，放行重跑");
    assert.equal(readEvents(runDir).filter((e) => e.type === "job_demoted").length, 1);
    const again = JSON.parse(await runCtl(relArgs(["--reason", "手滑再点一次"])));
    assert.equal(again.reused, true);
    assert.equal(getJob(runDir, "flow2-s5:sec:r1-overview").receipts.filter((x) => x.gate === "supersede").length, 1, "幂等不翻倍留痕");
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("S5 失败任务：放行前重跑仍被拦（FM-09 不自动重跑）；放行后重跑沿 -r1 重派并落 done", async () => {
  const { t, root, runDir } = mk();
  try {
    const spec = { jobId: "flow2-s5:sec:r2-summary", agent: "report-writer", action: null, input: "写摘要\n最后一行输出 JSON 回执 {\"done\":true}" };
    const fail = { dispatch: async () => ({ status: "failed", answer: "", reason: "模拟生成失败" }), answerText: async (r, s) => s.answer ?? "" };
    await assert.rejects(() => s5Dispatch(0, runDir, spec, fail), /模拟生成失败/);
    assert.equal(getJob(runDir, spec.jobId).status, "failed");
    await assert.rejects(() => s5Dispatch(0, runDir, spec, fail), /已登记为 failed/, "未放行：同号 failed 不静默重跑");
    const ok = { dispatch: async () => ({ status: "done", answer: "摘要\n{\"done\":true}", conversationId: 7 }), answerText: async (r, s) => s.answer ?? "" };
    await assert.rejects(() => s5Dispatch(0, runDir, spec, ok), /已登记为 failed/, "哪怕这次能成功，未放行也不跑");
    const rel = demoteJob(runDir, spec.jobId, { reason: "素材已补齐", by: "审计员乙" });
    assert.equal(rel.redispatchAs, `${spec.jobId}-r1`);
    const res = await s5Dispatch(0, runDir, spec, ok);
    assert.equal(res.ok, true);
    assert.equal(res.jobId, `${spec.jobId}-r1`, "放行后改派到 -r1，原 failed 账不动");
    assert.equal(getJob(runDir, `${spec.jobId}-r1`).status, "done");
    assert.equal(getJob(runDir, spec.jobId).status, "failed");
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("job-demote：非 done 拒、缺理由拒、缺 job-id 拒、未知任务拒、非持有者拒", async () => {
  const { t, root, runDir } = mk();
  try {
    submit(runDir, "flow2-s2:merge-x"); // running
    await assert.rejects(() => runCtl(demoteArgs(runDir, root, ["--reason", "x"])), /仅 done／failed 可处置（当前 running）/);
    transitionJob(runDir, "flow2-s2:merge-x", "done");
    await assert.rejects(() => runCtl(demoteArgs(runDir, root)), /job-demote 须 --job-id <任务号> --reason/);
    await assert.rejects(() => runCtl(demoteArgs(runDir, root, ["--reason", "   "])), /job-demote 须 --job-id/);
    await assert.rejects(() => runCtl(["job-demote", "--run-dir", runDir, "--caller", "pi-main", "--job-id", "flow2-s2:nope", "--reason", "x"]), /未知 jobId/);
    await assert.rejects(() => runCtl(["job-demote", "--run-dir", runDir, "--caller", "别的会话", "--job-id", "flow2-s2:merge-x", "--reason", "x"]), /调度权归 pi-main/);
    assert.equal(getJob(runDir, "flow2-s2:merge-x").status, "done", "被拒的调用不落账");
  } finally { rmSync(t, { recursive: true, force: true }); }
});
