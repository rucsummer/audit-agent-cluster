import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { spawnPyCapture } from "../src/py-spawn.mjs"; // A1：显式装配（不靠缺省回落）
// C09 流水消费（方案 §13-4/5）：完成组即进入后续（冻结输入→机检→双复核）的消费，
// 不等所有组编完；未就绪/失败包不假写已复核；变更后旧通过记录不得沿用（快照指纹对账）。
import test from "node:test";
import { PY } from "../src/py-cmd.mjs";
import assert from "node:assert/strict";
import { reviewReadyPackages } from "../src/delivery-closure.mjs";

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test("流水：A 组编完即被双复核消费，不等待仍未编完的 B 组", async () => {
  const a = deferred(), b = deferred();
  const events = [];
  const run = { runId: "run-test" };
  const promise = reviewReadyPackages({
    run,
    packages: [
      { packageId: "PKG-A", whenReady: a.promise },
      { packageId: "PKG-B", whenReady: b.promise },
    ],
    verify: async (_run, p) => { events.push(`verify:${p.packageId}`); return { ok: true }; },
    qa: async (_run, p) => { events.push(`qa:${p.packageId}`); return { ok: true }; },
    limit: 2,
  });
  a.resolve({ wpFile: "wp-a.xlsx" });
  // 让 A 的 verify/qa 微任务跑完后再观察：B 的就绪承诺仍挂起
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ["verify:PKG-A", "qa:PKG-A"]); // A 已完整走完复核
  b.resolve({ wpFile: "wp-b.xlsx" });
  const r = await promise;
  assert.equal(r.ok, true);
  assert.deepEqual(r.order, ["PKG-A", "PKG-B"]);
  assert.equal(r.results.get("PKG-B").state, "reviewed");
});

test("流水：limit=1 严格串行，后组再早就绪也不超前消费", async () => {
  const a = deferred(), b = deferred();
  const events = [];
  const promise = reviewReadyPackages({
    run: null,
    packages: [{ packageId: "PKG-A", whenReady: a.promise }, { packageId: "PKG-B", whenReady: b.promise }],
    verify: async (_r, p) => { events.push(`verify:${p.packageId}`); return { ok: true }; },
    qa: async () => ({ ok: true }),
    limit: 1,
  });
  b.resolve({}); // B 先就绪
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, []); // A 未就绪，B 不得越序（串行消费点明确）
  a.resolve({});
  const r = await promise;
  assert.equal(r.ok, true);
  assert.deepEqual(r.order, ["PKG-A", "PKG-B"]);
});

test("流水：组就绪失败如实记 not_ready，不拖累其他组、不假写已复核", async () => {
  const a = deferred(), b = deferred();
  const promise = reviewReadyPackages({
    run: null,
    packages: [{ packageId: "PKG-A", whenReady: a.promise }, { packageId: "PKG-B", whenReady: b.promise }],
    verify: async () => ({ ok: true }),
    fault: "record", // 记录模式：单组故障留痕不中止，专测隔离性
    limit: 2,
  });
  a.reject(new Error("编制失败：素材包不完备"));
  b.resolve({});
  const r = await promise;
  assert.equal(r.ok, false);
  assert.equal(r.results.get("PKG-A").state, "not_ready");
  assert.match(r.results.get("PKG-A").reason, /素材包不完备/);
  assert.equal(r.results.get("PKG-B").state, "reviewed");
  assert.deepEqual(r.order, ["PKG-B"]); // 通过名单里只有真过的
});

test("流水：verify/qa 任一不过即 failed，不进入通过名单", async () => {
  const r = await reviewReadyPackages({
    run: null,
    packages: [
      { packageId: "PKG-V", whenReady: Promise.resolve({}) },
      { packageId: "PKG-Q", whenReady: Promise.resolve({}) },
    ],
    verify: async (_r, p) => ({ ok: p.packageId !== "PKG-V" }),
    qa: async (_r, p) => ({ ok: p.packageId !== "PKG-Q" }),
    limit: 2,
  });
  assert.equal(r.ok, false);
  assert.equal(r.results.get("PKG-V").state, "failed");
  assert.equal(r.results.get("PKG-Q").state, "failed");
  assert.deepEqual(r.order, []);
});

test("流水：verify 抛错记 failed 且其余组照常消费", async () => {
  const r = await reviewReadyPackages({
    run: null,
    packages: [
      { packageId: "PKG-X", whenReady: Promise.resolve({}) },
      { packageId: "PKG-Y", whenReady: Promise.resolve({}) },
    ],
    verify: async (_r, p) => { if (p.packageId === "PKG-X") throw new Error("复核通道故障"); return { ok: true }; },
    fault: "record",
    limit: 2,
  });
  assert.equal(r.results.get("PKG-X").state, "failed");
  assert.match(r.results.get("PKG-X").reason, /复核通道故障/);
  assert.equal(r.results.get("PKG-Y").state, "reviewed");
});

test("流水：空批次不算通过（ok=false，空输入不允许冒充全覆盖）", async () => {
  const r = await reviewReadyPackages({ run: null, packages: [], verify: async () => ({ ok: true }) });
  assert.equal(r.ok, false);
  assert.equal(r.results.size, 0);
});

test("流水：默认 abort 模式——verify 抛执行故障即中止并整体抛出（不停留在记录层）", async () => {
  const a = deferred(), b = deferred();
  const promise = reviewReadyPackages({
    run: null,
    packages: [{ packageId: "PKG-A", whenReady: a.promise }, { packageId: "PKG-B", whenReady: b.promise }],
    verify: async (_r, p) => { if (p.packageId === "PKG-A") throw new Error("自测进程中断"); return { ok: true }; },
    limit: 2,
  });
  const assertion = assert.rejects(promise, /自测进程中断/);
  a.resolve({});
  b.resolve({});
  await assertion; // 执行故障必须像 S4 返工池一样抛出，不能吞掉继续跑
});

// ── C09 S5 核验点补强（§13-6）：报告只认获准包——真实 runFlow2S5 过闸 ──
import { runFlow2S5 } from "../scripts/flow2-s5.mjs";
import { acquire } from "../src/control.mjs";
import * as ip from "../src/issue-package.mjs";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

function s5GateFixture(t, { narrativeExtra = "", dropIssue = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), "c09-s5gate-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  for (const d of [root, runDir, join(root, "deliverables"), join(root, "analysis"), join(root, "analysis", "问题底稿")]) mkdirSync(d, { recursive: true });
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  const r1 = ip.registerIssue(runDir, "ISS-1", { facts: "白描事实：ISS-1 少记保证金", evidence: [{ file: "evidence/a.xlsx", fp: "fp1" }] });
  const pid = r1.package.packageId;
  ip.attachListRow(runDir, pid, { rowId: "L-ISS-1", fp: "row-1", issueRevision: 1 });
  ip.attachWorkingPaper(runDir, pid, { wpId: "WP-ISS-1", file: "analysis/底稿/底稿_ISS-1.xlsx", fp: "wp-1", issueRevision: 1 });
  ip.recordReceipt(runDir, pid, { kind: "verifier", ok: true, fp: "v1", issueRevision: 1 });
  ip.recordReceipt(runDir, pid, { kind: "qa", ok: true, fp: "q1", issueRevision: 1 });
  ip.promoteToReviewable(runDir, pid);
  ip.recordHumanApproval(runDir, pid, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-ISS-1PASS"}`, approver: "op" }).d, approver: "op" });
  // 交付 redesign：S5 机械装配自并归结构——夹具直接种结构＋FD 问题底稿（真实 xlsx，首表含溯源行）
  const structure = { version: 1, groups: [{ aspect: "自测管理方面", findings: [{ fdId: "FD-1", title: "ISS-1 少记保证金", narrative: `ISS-1 少记保证金事实白描，差异双方与差异值见问题底稿。${narrativeExtra}`, sourceIssues: dropIssue ? [] : ["ISS-1"] }] }] };
  writeFileSync(join(root, "analysis", "审计发现结构.json"), JSON.stringify(structure), "utf-8");
  const fdFile = join(root, "analysis", "问题底稿", "问题底稿_FD-1_自测事项.xlsx");
  const py = "import sys,openpyxl\nwb=openpyxl.Workbook();ws=wb.active;ws.title='发现概述';ws.append(['并归溯源']);ws.append(['本发现由核查底稿 ISS-1 并归而来']);wb.save(sys.argv[1])";
  const pr = spawnSync(PY.cmd, [...PY.args, "-c", py, fdFile], { encoding: "utf-8" });
  if (pr.status !== 0) throw new Error(`夹具 FD xlsx 失败：${pr.stderr}`);
  const deps = {
    openRun: async (rd, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir: rd, control: undefined, root: { id: "fake", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } }, close: async () => {} }),
    spawnPy: spawnPyCapture, // A1 必需能力（真实显式）
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
    paperProbes: async () => [], // A1 必需能力桩（假探针零命中，等价旧 if(deps.paperProbes) 跳过）
    dispatch: async (run, agent, prompt, opts = {}) => {
      const rid = opts.requestId ?? "";
      // 交付 redesign：审计发现由 runner 机械装配（无逐节派发）；ppt 派发合法，来源闸拦的是装配稿内容
      if (rid.startsWith("flow2-s5:ppt:")) {
        writeFileSync(join(root, "analysis", "PPT汇报内容.md"), "# PPT 汇报内容\n\nISS-1 少记保证金白描与证据引用。\n", "utf-8");
        return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ ppt: "analysis/PPT汇报内容.md", done: true }) };
      }
      throw new Error(`不应继续派发（闸应在渲染/复核前拦下）：${agent} ${rid}`);
    },
    answerText: async (r, s) => s.answer ?? "",
    reviewDeliverable: async () => { throw new Error("不应走到 G5：来源闸应先拦"); },
    renderReport: async () => { throw new Error("不应走到渲染：来源闸应先拦"); },
    inspectReport: async () => { throw new Error("不应走到机检：来源闸应先拦"); },
    now: () => Date.now(),
  };
  return { root, runDir, deps };
}

test("S5 来源闸：报告出现在册但未获准问题号（从未审草稿拿发现）→ GATE 拒", async (t) => {
  const { root, runDir, deps } = s5GateFixture(t, { narrativeExtra: "另发现 ISS-2 管理费异常（未审草稿发现）。" });
  ip.registerIssue(runDir, "ISS-2", { facts: "白描事实：ISS-2 管理费异常", evidence: [{ file: "evidence/b.xlsx", fp: "fp2" }] }); // 在册未获准
  await assert.rejects(
    runFlow2S5(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "出具报告"], deps),
    /报告来源闸 FAIL.*ISS-2/s,
  );
});

test("S5 结构覆盖闸：并归结构丢获准问题号（并归吞原编号）→ GATE 拒", async (t) => {
  const { root, runDir, deps } = s5GateFixture(t, { dropIssue: true });
  await assert.rejects(
    runFlow2S5(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--report-order", "出具报告"], deps),
    /审计发现结构与获准问题集不符.*ISS-1/s,
  );
});
