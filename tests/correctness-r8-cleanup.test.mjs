// R8 反例测试：收尾整改——
// ①py-spawn kill 请求≠已退出：超时/取消须确认退出（killConfirmed），未确认如实显形（killUnconfirmed）；
// ②人审计量按材料版本+轮次+决定身份去重：复用批准不重复计时、不回算历史首停。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnPyCapture } from "../src/py-spawn.mjs";
import { readTelemetryLog } from "../src/flow2-telemetry.mjs";
import { reviewDeliverable } from "../src/review.mjs";
import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs";
import { acquire } from "../src/control.mjs";
import { syntheticConfirm } from "./synthetic-human.mjs";

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "r8-"));
  mkdirSync(dir, { recursive: true });
  return dir;
};
const HEARTBEAT_PY = `import time,sys
p=sys.argv[1]
for i in range(300):
    open(p,"w").write(str(i))
    time.sleep(0.15)
`;

test("R8：超时 kill 后确认退出（killConfirmed），子进程心跳停止（不留孤儿写同路径）", async () => {
  const dir = mk();
  const script = join(dir, "hb.py");
  const hb = join(dir, "hb.txt");
  writeFileSync(script, HEARTBEAT_PY, "utf-8");
  const t0 = Date.now();
  const r = await spawnPyCapture(script, [hb], { cwd: dir, timeoutMs: 600 });
  assert.equal(r.code, "TIMEOUT", "超时 fail-closed");
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - t0 < 8000, "限时收口（不无限挂）");
  assert.equal(r.killConfirmed, true, "close 确认退出后才声称已终止");
  assert.match(r.text, /退出已确认/);
  // 心跳停止＝子进程（含 py 启动器子树）确实退出，不再写同路径
  await new Promise((res) => setTimeout(res, 500));
  const a = existsSync(hb) ? readFileSync(hb, "utf-8") : "";
  await new Promise((res) => setTimeout(res, 600));
  const b = existsSync(hb) ? readFileSync(hb, "utf-8") : "";
  assert.equal(a, b, "心跳停止（无孤儿进程继续写）");
  rmSync(dir, { recursive: true, force: true });
});

test("R8：abort 取消同样确认退出；正常执行不受影响", async () => {
  const dir = mk();
  const script = join(dir, "hb.py");
  const hb = join(dir, "hb2.txt");
  writeFileSync(script, HEARTBEAT_PY, "utf-8");
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const r = await spawnPyCapture(script, [hb], { cwd: dir, signal: ac.signal });
  assert.equal(r.code, "ABORTED");
  assert.equal(r.killConfirmed, true, "取消也须确认退出");
  const ok = await spawnPyCapture("-c", ["print('ok')"], { cwd: dir });
  assert.equal(ok.code, 0, "正常执行语义不变");
  rmSync(dir, { recursive: true, force: true });
});

// ── 人审计量去重（经 reviewDeliverable 真实消费路径）──
const fakeRun = (runDir, projectRoot) => ({ cwd: projectRoot, runDir, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) } });
test("R8：人审等待按材料版本+决定身份去重——复用批准不重复计时；换版本新挂账", async () => {
  const dir = mk();
  const runDir = join(dir, "run"), projectRoot = join(dir, "project");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  assert.equal(acquire(runDir, "t-main", { caller: "t-main", flowVersion: "flow-v2", projectRoot }).ok, true);
  writeFileSync(join(projectRoot, "deliverables", "资料清单.xlsx"), "字节甲", "utf-8");
  const inputs = () => ({ facts: { 被审计单位: "甲" } });
  let snap = await captureArtifactSnapshot({ projectRoot, files: [join("deliverables", "资料清单.xlsx")], sourceRevision: "G2", inputBindings: inputs() });
  const run = fakeRun(runDir, projectRoot);
  const opts = () => ({ stage: "S1", g: "G2", label: "t", deliverables: [join("deliverables", "资料清单.xlsx")], artifactSnapshot: () => snap, currentInputBindings: inputs, revise: async () => {}, matterTag: () => `批A｜snap:${snap.snapshotHash}` });
  const r1 = await reviewDeliverable(run, opts());
  assert.equal(r1.awaitingClearance, true);
  const tag = r1.matterTag;
  syntheticConfirm(runDir, { stage: "S1", g: "G2", matter: `t 通过确认｜批次 ${tag}`, approver: "测试员" });
  const r2 = await reviewDeliverable(run, opts());
  assert.equal(r2.approved, true);
  const r3 = await reviewDeliverable(run, opts()); // 无变化续跑：复用同一批准
  assert.equal(r3.approved, true);
  assert.equal(r3.decision, r2.decision, "复用同一决定");
  const log = readTelemetryLog(runDir);
  const begins = log.filter((e) => String(e.eventId).startsWith("human-wait:S1:G2:"));
  const dones = log.filter((e) => String(e.eventId).startsWith("human-done:S1:G2:"));
  assert.equal(begins.length, 1, "同版本同轮 wait-begin 只记首次");
  assert.equal(dones.length, 1, "复用同一批准不重复计 done（决定身份幂等）");
  assert.ok(dones[0].durationMs < 60_000, "时长按本版本首停→确认，不回算历史");
  // 换材料版本 → 新挂账（旧版本等待不湮灭、新版本独立计时）
  writeFileSync(join(projectRoot, "deliverables", "资料清单.xlsx"), "字节乙", "utf-8");
  snap = await captureArtifactSnapshot({ projectRoot, files: [join("deliverables", "资料清单.xlsx")], sourceRevision: "G2", inputBindings: inputs() });
  const r4 = await reviewDeliverable(run, opts());
  assert.equal(r4.awaitingClearance, true, "换版本旧批准不命中");
  const log2 = readTelemetryLog(runDir);
  const begins2 = log2.filter((e) => String(e.eventId).startsWith("human-wait:S1:G2:"));
  assert.equal(begins2.length, 2, "新版本独立挂账");
  assert.notEqual(begins2[0].eventId, begins2[1].eventId);
  rmSync(dir, { recursive: true, force: true });
});