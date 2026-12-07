// C04 控制上下文、stop 与 resume 协议测试（方案 §3.3）：
// 进程私有标记防伪、每次写前重核持久代次与停止栅栏、stop 短锁不等业务长锁、恢复须可信人工授权。
// 夹具自建自清于 tests/_artifacts/cluster2-v3/c04/ctx/。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { acquire, stop, resumeOps, readLease } from "../src/control.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { createControlContext, assertControlContext, requestTrustedStop, resumeTrustedControl, resumeActionTarget } from "../src/control-context.mjs";
import { openTrustedHumanChannel, recordTrustedDecision } from "../src/human-authorization.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "cluster2-v3", "c04", "ctx");
const ID = (caller) => ({ caller, flowVersion: "flow-v2" });
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const codeOf = (fn) => { try { fn(); return null; } catch (e) { return e.code ?? String(e.message); } };

let n = 0;
function freshRun() {
  const d = join(BASE, `case-${++n}`);
  const runDir = join(d, "run");
  const projectRoot = join(d, "proj");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  writeFileSync(join(runDir, ".synthetic-run"), JSON.stringify({ kind: "synthetic", note: "C04 测试夹具" }));
  return { d, runDir, projectRoot };
}

/** 可信（合成）人工通道批一条 control.resume 决定 */
function approveResume(runDir, proposalHash) {
  const ch = openTrustedHumanChannel({ mode: "test", actor: "测试员甲" });
  return recordTrustedDecision({
    runDir, action: "control.resume", target: resumeActionTarget(runDir),
    proposalHash, decision: "approved", humanContext: ch.context({ evidence: "C04 测试批条" }),
  });
}

test("无租约/持有者不符：拒绝创建上下文", () => {
  const { runDir, projectRoot } = freshRun();
  assert.equal(codeOf(() => createControlContext({ runDir, projectRoot, trustedCaller: "A" })), "CONTROL_NO_LEASE");
  acquire(runDir, "A", ID("A"));
  assert.equal(codeOf(() => createControlContext({ runDir, projectRoot, trustedCaller: "B" })), "CONTROL_HOLDER_MISMATCH");
  assert.equal(codeOf(() => createControlContext({ runDir, projectRoot, trustedCaller: "" })), "CONTROL_CONTEXT_ARGS");
});

test("创建与断言：字段齐全；外部接管后旧代次上下文失效（重核持久态）", () => {
  const { runDir, projectRoot } = freshRun();
  acquire(runDir, "A", ID("A"));
  const ctx = createControlContext({ runDir, projectRoot, trustedCaller: "A" });
  assert.equal(ctx.holder, "A");
  assert.equal(ctx.generation, 1);
  assert.equal(ctx.runDir, resolve(runDir));
  assert.ok(ctx.signal && typeof ctx.signal.aborted === "boolean", "带 signal");
  assert.ok(ctx.lockCapability, "带内部 lockCapability");
  assert.equal(assertControlContext(ctx).ok, true);
  // 外部接管 → 持有者易主 → 旧上下文写前断言拒绝（同主代次前进的 STALE 口径见「可信停止」用例）
  acquire(runDir, "B", ID("B"), { takeover: true });
  assert.equal(codeOf(() => assertControlContext(ctx)), "CONTROL_LOST");
  const ctxB = createControlContext({ runDir, projectRoot, trustedCaller: "B" });
  assert.equal(assertControlContext(ctxB).ok, true);
});

test("伪造上下文拒收：裸对象/JSON 往返克隆都不是授权证明", () => {
  const { runDir, projectRoot } = freshRun();
  acquire(runDir, "A", ID("A"));
  const ctx = createControlContext({ runDir, projectRoot, trustedCaller: "A" });
  assert.equal(codeOf(() => assertControlContext({ holder: "A", generation: 1, runDir, projectRoot })), "CONTROL_CONTEXT_FORGED");
  assert.equal(codeOf(() => assertControlContext(JSON.parse(JSON.stringify(ctx)))), "CONTROL_CONTEXT_FORGED");
  assert.equal(codeOf(() => assertControlContext(null)), "CONTROL_CONTEXT_FORGED");
  assert.equal(codeOf(() => assertControlContext("A")), "CONTROL_CONTEXT_FORGED");
});

test("同代次停止栅栏：stop 后写入口拒，显式 resume 后恢复", () => {
  const { runDir, projectRoot } = freshRun();
  acquire(runDir, "A", ID("A"));
  const ctx = createControlContext({ runDir, projectRoot, trustedCaller: "A" });
  stop(runDir, "A", "人工停止");
  assert.equal(codeOf(() => assertControlContext(ctx)), "CONTROL_STOPPED");
  resumeOps(runDir, "A");
  assert.equal(assertControlContext(ctx).ok, true);
});

test("可信停止：业务长锁持有时立即设栅栏并递增代次，旧代写入口全拒", async () => {
  const { runDir, projectRoot } = freshRun();
  acquire(runDir, "A", ID("A"));
  const lock = acquireProjectRunLock(projectRoot, { script: "c04-test", runDir });
  try {
    const ctx = createControlContext({ runDir, projectRoot, trustedCaller: "A" });
    const t0 = Date.now();
    const r = await requestTrustedStop({ runDir, trustedCaller: "A", reason: "人工停止（业务锁持有中）" });
    const elapsed = Date.now() - t0;
    assert.equal(r.ok, true);
    assert.equal(r.generation, 2, "停止即递增代次");
    assert.ok(elapsed < 3000, `停止不等业务长锁（耗时 ${elapsed}ms）`);
    const lease = readLease(runDir);
    assert.equal(lease.stopped, true);
    assert.equal(lease.generation, 2);
    assert.equal(ctx.signal.aborted, true, "本进程上下文 signal 触发");
    assert.equal(codeOf(() => assertControlContext(ctx)), "CONTROL_GENERATION_STALE", "旧代次上下文写入口拒");
    const ctxAfter = createControlContext({ runDir, projectRoot, trustedCaller: "A" }); // 停后可建（holder 仍匹配）
    assert.equal(codeOf(() => assertControlContext(ctxAfter)), "CONTROL_STOPPED", "停止态持久：新上下文断言即拒");
  } finally {
    lock.release();
  }
});

test("停止短锁：非持有者拒停；reason 必填", async () => {
  const { runDir } = freshRun();
  acquire(runDir, "A", ID("A"));
  const bad = await requestTrustedStop({ runDir, trustedCaller: "B", reason: "x" });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "CONTROL_HOLDER_MISMATCH");
  const noReason = await requestTrustedStop({ runDir, trustedCaller: "A", reason: "" });
  assert.equal(noReason.ok, false);
});

test("恢复须可信人工授权：无授权/错 hash 拒，授权后新上下文才有效，旧对象不复用", async () => {
  const { runDir, projectRoot } = freshRun();
  acquire(runDir, "A", ID("A"));
  const ctxOld = createControlContext({ runDir, projectRoot, trustedCaller: "A" });
  await requestTrustedStop({ runDir, trustedCaller: "A", reason: "停" });
  // 无授权
  const noAuth = await resumeTrustedControl({ runDir, projectRoot, trustedCaller: "A", authorizationRef: { decisionId: "DEC-无" }, proposalHash: sha("p") });
  assert.equal(noAuth.ok, false);
  assert.equal(readLease(runDir).stopped, true, "无授权不解除停止");
  // 授权 proposalHash 与本次续接不符 → 拒
  const rec = approveResume(runDir, sha("proposal-v1"));
  assert.equal(rec.ok, true);
  const wrongHash = await resumeTrustedControl({ runDir, projectRoot, trustedCaller: "A", authorizationRef: { decisionId: rec.decisionId }, proposalHash: sha("proposal-v2") });
  assert.equal(wrongHash.ok, false);
  assert.equal(wrongHash.code, "PROPOSAL_HASH_MISMATCH");
  assert.equal(readLease(runDir).stopped, true);
  // 正确授权 → 恢复并返回全新上下文对象
  const ok = await resumeTrustedControl({ runDir, projectRoot, trustedCaller: "A", authorizationRef: { decisionId: rec.decisionId }, proposalHash: sha("proposal-v1") });
  assert.equal(ok.ok, true);
  assert.notEqual(ok.context, ctxOld, "重新构造上下文，不复用旧对象");
  assert.equal(assertControlContext(ok.context).ok, true);
  assert.equal(codeOf(() => assertControlContext(ctxOld)), "CONTROL_GENERATION_STALE", "旧对象永久失效");
});

test("交接：新 runner 合法 resume 继续，无双取锁死锁", async () => {
  const { runDir, projectRoot } = freshRun();
  acquire(runDir, "A", ID("A"));
  const lockA = acquireProjectRunLock(projectRoot, { script: "c04-test-A", runDir });
  await requestTrustedStop({ runDir, trustedCaller: "A", reason: "整案停止待人工" });
  lockA.release(); // 等待人工路径：释放业务长锁
  // 新 runner 重新取得业务锁（不卡死）+ 接管租约（停止决定保留）
  const lockB = acquireProjectRunLock(projectRoot, { script: "c04-test-B", runDir });
  try {
    const tk = acquire(runDir, "B", ID("B"), { takeover: true });
    assert.equal(tk.ok, true);
    assert.equal(tk.lease.stopped, true, "接管不解除停止");
    const ctxB = createControlContext({ runDir, projectRoot, trustedCaller: "B" });
    assert.equal(codeOf(() => assertControlContext(ctxB)), "CONTROL_STOPPED");
    const rec = approveResume(runDir, sha("resume-B"));
    const rs = await resumeTrustedControl({ runDir, projectRoot, trustedCaller: "B", authorizationRef: { decisionId: rec.decisionId }, proposalHash: sha("resume-B") });
    assert.equal(rs.ok, true);
    assert.equal(assertControlContext(rs.context).ok, true);
  } finally {
    lockB.release();
  }
});
