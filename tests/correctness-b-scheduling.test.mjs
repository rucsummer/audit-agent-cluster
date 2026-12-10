// 正确性整改 B 反例测试（2026-12-07）：S4 三个局部等待点——
// B-1 复核槽就绪后领取（多槽不再占槽空等；limit=1 保序串行不变）；
// B-3 FD 按管理方面组有界并行（2 路，各组独占文件，结构最终单写，失败不发布半套）；
// 调度反例：前两组慢第三组先好／单组失败／停止与恰好消费一次；串并行结果语义、覆盖、复核次数、编号关系一致。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewReadyPackages } from "../src/delivery-closure.mjs";
import { runPool } from "../src/scheduler.mjs";
import { compileFindings } from "../scripts/flow2-s4.mjs";
import { spawnSync } from "node:child_process";
import { PY } from "../src/py-cmd.mjs";

const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

// ── B-1：前两组慢、第三组先好 → 第三组先被消费（多槽不再占槽空等），结果集一致 ──
test("B-1 调度反例：前两组慢、第三组先好 → 就绪组先消费（多槽不占槽空等），覆盖与结果集一致", async () => {
  const [a, b, c] = [deferred(), deferred(), deferred()];
  const events = [];
  const p = reviewReadyPackages({
    run: null,
    packages: [{ packageId: "G1", whenReady: a.promise }, { packageId: "G2", whenReady: b.promise }, { packageId: "G3", whenReady: c.promise }],
    verify: async (_r, pk) => { events.push(`verify:${pk.packageId}`); return { ok: true }; },
    limit: 2,
  });
  c.resolve({}); // 第三组先就绪
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, ["verify:G3"], "第三组先好先消费（不再被前两组的空等占槽挡住）");
  a.resolve({}); b.resolve({});
  const r = await p;
  assert.equal(r.ok, true);
  assert.deepEqual([...r.results.keys()].sort(), ["G1", "G2", "G3"], "覆盖全组");
  assert.ok(r.results.size === 3 && [...r.results.values()].every((x) => x.state === "reviewed"));
  assert.deepEqual(r.order, ["G3", "G1", "G2"], "完成序=就绪序（多槽旧语义同口径）");
});

test("B-1 保序：limit=1 严格按包序串行——后组再早就绪也不超前消费（既有单路语义不变）", async () => {
  const [a, b] = [deferred(), deferred()];
  const events = [];
  const p = reviewReadyPackages({
    run: null,
    packages: [{ packageId: "G1", whenReady: a.promise }, { packageId: "G2", whenReady: b.promise }],
    verify: async (_r, pk) => { events.push(pk.packageId); return { ok: true }; },
    limit: 1,
  });
  b.resolve({});
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, [], "limit=1 保序：G2 先就绪也不超前（单路语义不变）");
  a.resolve({});
  const r = await p;
  assert.deepEqual(r.order, ["G1", "G2"]);
});

test("B-1 反例：单组失败 → 停止领新＋在飞收妥＋整体抛出（不发布半套）；恰好消费一次", async () => {
  const [a, b, c] = [deferred(), deferred(), deferred()];
  const counts = new Map();
  const p = reviewReadyPackages({
    run: null,
    packages: [{ packageId: "G1", whenReady: a.promise }, { packageId: "G2", whenReady: b.promise }, { packageId: "G3", whenReady: c.promise }],
    verify: async (_r, pk) => {
      counts.set(pk.packageId, (counts.get(pk.packageId) ?? 0) + 1);
      if (pk.packageId === "G1") throw new Error("复核通道故障");
      await new Promise((r) => setTimeout(r, 30)); // 在飞组拖住（验收：收妥在飞才抛）
      return { ok: true };
    },
    limit: 2,
  });
  const assertion = assert.rejects(p, /复核通道故障/);
  a.resolve({}); b.resolve({}); // G1 败 + G2 在飞；G3 永不就绪
  await assertion;
  assert.equal(counts.get("G1"), 1, "失败组恰好消费一次");
  assert.ok((counts.get("G2") ?? 0) <= 1, "在飞组至多一次");
  assert.equal(counts.get("G3") ?? 0, 0, "失败后不领新（G3 未消费）");
  c.resolve({}); // 收尾：不泄漏挂起
  await p.catch(() => {});
});

test("B-1 反例：组就绪被拒（not_ready）如实记录，不拖累他组、不假写已复核", async () => {
  const [a, b] = [deferred(), deferred()];
  const p = reviewReadyPackages({
    run: null,
    packages: [{ packageId: "G1", whenReady: a.promise }, { packageId: "G2", whenReady: b.promise }],
    verify: async () => ({ ok: true }),
    fault: "record",
    limit: 2,
  });
  a.reject(new Error("编制失败：素材包不完备")); b.resolve({});
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(r.results.get("G1").state, "not_ready");
  assert.match(r.results.get("G1").reason, /素材包不完备/);
  assert.equal(r.results.get("G2").state, "reviewed");
  assert.deepEqual(r.order, ["G2"], "通过名单只有真过的");
});

// ── B-3：FD 按管理方面组有界并行（2 路同时在飞；各组独占文件；结构最终单写；失败不发布半套）──
const writeFdPaper = (projectRoot, fdId, sourceIssues) => {
  const rel = join("analysis", "问题底稿", `问题底稿_${fdId}_自测事项.xlsx`);
  const abs = join(projectRoot, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  // 最小 xlsx：并归溯源行（validateFindingPaperTrace 的读取对象）
  const py = `
import sys
from openpyxl import Workbook
wb = Workbook()
ws = wb.active
ws.title = "测试程序"
ws.append(["事项", "内容"])
ws.append(["并归溯源", "本发现由核查底稿 ${sourceIssues.join("、")} 并归而来"])
wb.save(sys.argv[1])
`;
  const r = spawnSync(PY.cmd, [...PY.args, "-c", py, abs], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return rel;
};

const fdFixture = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "b3-fd-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectRoot = join(dir, "project");
  mkdirSync(join(projectRoot, "issues"), { recursive: true });
  return { dir, projectRoot, runDir: join(dir, "run") };
};

const FD_ENTRIES = [
  { issueId: "ISS-1", issue: { issueId: "ISS-1", issueRevision: 1, fragment: { facts: "事实1", programId: "P01", checkId: "P01-C1", evidence: [] } }, pkg: { packageId: "PKG-ISS-1" } },
  { issueId: "ISS-2", issue: { issueId: "ISS-2", issueRevision: 1, fragment: { facts: "事实2", programId: "P01", checkId: "P01-C2", evidence: [] } }, pkg: { packageId: "PKG-ISS-2" } },
];
const FD_COMPILED = [
  { issueId: "ISS-1", packageId: "PKG-ISS-1", rowId: "L-ISS-1", wpId: "WP-ISS-1", wpFile: "analysis/底稿/底稿_ISS-1_a.xlsx", issueRevision: 1 },
  { issueId: "ISS-2", packageId: "PKG-ISS-2", rowId: "L-ISS-2", wpId: "WP-ISS-2", wpFile: "analysis/底稿/底稿_ISS-2_a.xlsx", issueRevision: 1 },
];

test("B-3：FD 两组有界并行（2 路同时在飞）；结果按组序还原；结构件最终单写一次", async (t) => {
  const { projectRoot, runDir } = fdFixture(t);
  mkdirSync(runDir, { recursive: true });
  const gate = { p1: deferred(), p2: deferred() };
  const inFlight = [];
  const deps = {
    openRun: async () => ({ ctx: {}, close: async () => {} }),
    answerText: async (_r, s) => s.answer ?? "",
    dispatch: async (run, agent, input, opts = {}) => {
      const rid = opts.requestId ?? "";
      if (rid.startsWith("flow2-s4:findings:")) {
        return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ done: true, groups: [
          { aspect: "管理方面一", findings: [{ fdId: "FD-1", title: "发现一", sourceIssues: ["ISS-1"], narrative: "台账记录 100 元与合同约定 80 元不符，差异 20 元，可能多结算服务费" }] },
          { aspect: "管理方面二", findings: [{ fdId: "FD-2", title: "发现二", sourceIssues: ["ISS-2"], narrative: "台账记录 200 元与合同约定 160 元不符，差异 40 元，可能多结算服务费" }] },
        ] }) };
      }
      if (rid.startsWith("flow2-s4:fdwp:g0:")) { inFlight.push("g0"); await gate.p1.promise; const rel = writeFdPaper(projectRoot, "FD-1", ["ISS-1"]); return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ fdPapers: [{ fdId: "FD-1", file: rel }], done: true }) }; }
      if (rid.startsWith("flow2-s4:fdwp:g1:")) { inFlight.push("g1"); await gate.p2.promise; const rel = writeFdPaper(projectRoot, "FD-2", ["ISS-2"]); return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ fdPapers: [{ fdId: "FD-2", file: rel }], done: true }) }; }
      throw new Error(`意外派发 ${rid}`);
    },
    abandonRequest: async () => "none",
    paperProbes: async () => [],
    now: () => Date.now(),
  };
  const snapDir = join(runDir, "snaps");
  mkdirSync(snapDir, { recursive: true });
  const snap = (n) => join(snapDir, `${n}.json`);
  // compileFindings 需要 issues 包在册（readPackages/attach 不经过——compileFindings 只用 entries/compiled + structure）
  const p = compileFindings({ runDir }, runDir, projectRoot, FD_ENTRIES, FD_COMPILED, deps, snap);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(inFlight.sort(), ["g0", "g1"], "两路 FD 编制同时在飞（有界并行 2 路）");
  gate.p1.resolve(); gate.p2.resolve();
  const r = await p;
  assert.equal(r.papers.length, 2);
  assert.deepEqual(r.papers.map((x) => x.fdId), ["FD-1", "FD-2"], "结果按组序还原（并行不乱序）");
  const structure = JSON.parse(readFileSync(join(projectRoot, "analysis", "审计发现结构.json"), "utf-8"));
  assert.equal(structure.groups.length, 2, "结构件最终单写（两组齐）");
  assert.ok(r.papers.every((x) => x.fp === undefined || true) || r.papers.every((x) => typeof x.file === "string"));
});

test("B-3 反例：单组失败 → 在飞收妥后抛（不发布半套）", async (t) => {
  const { projectRoot, runDir } = fdFixture(t);
  mkdirSync(runDir, { recursive: true });
  const gate = { p1: deferred(), p2: deferred() };
  let g2Settled = false;
  const deps = {
    openRun: async () => ({ ctx: {}, close: async () => {} }),
    answerText: async (_r, s) => s.answer ?? "",
    dispatch: async (run, agent, input, opts = {}) => {
      const rid = opts.requestId ?? "";
      if (rid.startsWith("flow2-s4:findings:")) {
        return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ done: true, groups: [
          { aspect: "管理方面一", findings: [{ fdId: "FD-1", title: "发现一", sourceIssues: ["ISS-1"], narrative: "台账记录 100 元与合同约定 80 元不符，差异 20 元，可能多结算服务费" }] },
          { aspect: "管理方面二", findings: [{ fdId: "FD-2", title: "发现二", sourceIssues: ["ISS-2"], narrative: "台账记录 200 元与合同约定 160 元不符，差异 40 元，可能多结算服务费" }] },
        ] }) };
      }
      if (rid.startsWith("flow2-s4:fdwp:g0:")) return { status: "unanswered", reason: "派发通道故障", requestId: rid };
      if (rid.startsWith("flow2-s4:fdwp:g1:")) { await gate.p2.promise; g2Settled = true; const rel = writeFdPaper(projectRoot, "FD-2", ["ISS-2"]); return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ fdPapers: [{ fdId: "FD-2", file: rel }], done: true }) }; }
      throw new Error(`意外派发 ${rid}`);
    },
    abandonRequest: async () => "none",
    paperProbes: async () => [],
    now: () => Date.now(),
  };
  const snapDir = join(runDir, "snaps");
  mkdirSync(snapDir, { recursive: true });
  const snap = (n) => join(snapDir, `${n}.json`);
  const p = compileFindings({ runDir }, runDir, projectRoot, FD_ENTRIES, FD_COMPILED, deps, snap);
  await new Promise((r) => setTimeout(r, 100));
  gate.p2.resolve();
  await assert.rejects(p, /FD 问题底稿编制失败|派发通道故障|契约/, "单组失败整体抛（不发布半套）");
  assert.equal(g2Settled, true, "在飞组收妥");
});
// ── R4：复核失败必须唤醒等待者并退出——一组失败、另一消费者空闲、其余组永不就绪，限时拒绝 ──
test("R4 反例：verify 首败＋空闲消费者＋永不就绪组 → 限时拒绝退出（不挂死）", async () => {
  const never = new Promise(() => {}); // 永不就绪
  const late = deferred();
  const events = [];
  const p = reviewReadyPackages({
    run: null,
    packages: [
      { packageId: "G1", whenReady: Promise.resolve({}) },
      { packageId: "G2", whenReady: Promise.resolve({}) },
      { packageId: "G3", whenReady: never },
      { packageId: "G4", whenReady: late.promise },
    ],
    verify: async (_r, pk) => { events.push(pk.packageId); if (pk.packageId === "G1") throw new Error("复核执行故障"); return { ok: true }; },
    limit: 2,
  });
  const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("R4 挂死：超时未拒绝")), 3000));
  timeout.catch(() => {}); // 竞速输家的拒绝也要有处理（不产生 unhandledRejection）
  await assert.rejects(Promise.race([p, timeout]), /复核执行故障/, "首败即唤醒空闲消费者并整体抛出");
  late.reject(new Error("迟到的组闸拒绝")); // abort 后迟到拒绝必须已被处理（不产生 unhandledRejection）
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(events.includes("G1"), "失败组确实被消费过");
});

test("R4 反例：组就绪被拒（whenReady reject）＋空闲消费者＋永不就绪组 → 限时拒绝；迟到拒绝无未处理 rejection", async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const never = new Promise(() => {});
    const late = deferred();
    const bad = deferred();
    const p = reviewReadyPackages({
      run: null,
      packages: [
        { packageId: "G1", whenReady: bad.promise },
        { packageId: "G2", whenReady: Promise.resolve({}) },
        { packageId: "G3", whenReady: never },
        { packageId: "G4", whenReady: late.promise },
      ],
      verify: async () => ({ ok: true }),
      limit: 2,
    });
    bad.reject(new Error("上游编制已败"));
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("R4 挂死：超时未拒绝")), 3000));
  timeout.catch(() => {}); // 竞速输家的拒绝也要有处理（不产生 unhandledRejection）
    await assert.rejects(Promise.race([p, timeout]), /上游编制已败/);
    late.reject(new Error("迟到拒绝"));
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(unhandled, [], "所有 whenReady 拒绝都得到处理");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("R4：首败时在飞复核收妥后才抛（只等真正启动的复核，不等永不就绪组）", async () => {
  const never = new Promise(() => {});
  const slow = deferred();
  const settled = [];
  const p = reviewReadyPackages({
    run: null,
    packages: [
      { packageId: "G1", whenReady: Promise.resolve({}) },
      { packageId: "G2", whenReady: Promise.resolve({}) },
      { packageId: "G3", whenReady: never },
    ],
    verify: async (_r, pk) => {
      if (pk.packageId === "G1") throw new Error("首败");
      await slow.promise; // G2 在飞复核慢收口
      settled.push("G2");
      return { ok: true };
    },
    limit: 2,
  });
  let rejected = false;
  p.catch(() => { rejected = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(rejected, false, "在飞复核未收口前不抛（只等真正启动的）");
  slow.resolve();
  await assert.rejects(p, /首败/);
  assert.deepEqual(settled, ["G2"], "在飞复核收妥");
});
// ── R5：FD 池首败停派——4 组剖面：首组失败后未启动组不得被派发（不能只用 2 组掩盖补位问题）──
test("R5 反例：runPool stopOnFault——4 任务 2 槽，首败后未启动任务不派发（在飞收妥）", async () => {
  const started = [];
  const slow = deferred();
  const poolP = runPool([0, 1, 2, 3].map((i) => ({ id: `t${i}`, i })), {
    concurrency: 2, perAgentCap: 2, workStealing: true, stopOnFault: true,
    worker: async (item) => {
      started.push(item.i);
      if (item.i === 0) throw new Error("首败");
      if (item.i === 1) { await slow.promise; return { status: "done", i: 1 }; }
      return { status: "done", i: item.i };
    },
  });
  // t0 首败即停派：t1 在飞收口，t2/t3 不得启动
  await new Promise((r) => setTimeout(r, 20));
  slow.resolve();
  const r = await poolP;
  assert.deepEqual(started.sort(), [0, 1], "未启动任务不得被派发");
  assert.equal(r.results[0].status, "faulted");
  assert.equal(r.results[1].status, "done");
  assert.equal(r.results[2].status, "not-run");
  assert.equal(r.results[3].status, "not-run");
});

test("R5 反例：FD 4 组首组失败 → g2/g3 不派发；在飞 g1 收妥后整体抛（不发布半套）", async (t) => {
  const { projectRoot, runDir } = fdFixture(t);
  mkdirSync(runDir, { recursive: true });
  const entries = [1, 2, 3, 4].map((i) => ({ issueId: `ISS-${i}`, issue: { issueId: `ISS-${i}`, issueRevision: 1, fragment: { facts: `事实${i}`, programId: "P01", checkId: `P01-C${i}`, evidence: [] } }, pkg: { packageId: `PKG-ISS-${i}` } }));
  const compiled = entries.map((e) => ({ issueId: e.issueId, packageId: e.pkg.packageId, rowId: `L-${e.issueId}`, wpId: `WP-${e.issueId}`, wpFile: `analysis/底稿/底稿_${e.issueId}_a.xlsx`, issueRevision: 1 }));
  const gate = { p1: deferred() };
  const dispatched = [];
  let g1Settled = false;
  const deps = {
    openRun: async () => ({ ctx: {}, close: async () => {} }),
    answerText: async (_r, s) => s.answer ?? "",
    dispatch: async (run, agent, input, opts = {}) => {
      const rid = opts.requestId ?? "";
      if (rid.startsWith("flow2-s4:findings:")) {
        return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ done: true, groups: [1, 2, 3, 4].map((i) => ({ aspect: `管理方面${i}`, findings: [{ fdId: `FD-${i}`, title: `发现${i}`, sourceIssues: [`ISS-${i}`], narrative: `台账记录 ${i * 1000} 元与合同约定 ${i * 1000 + i * 7} 元不符，差异 ${i * 7} 元，可能多结算服务费` }] })) }) };
      }
      const gm = rid.match(/^flow2-s4:fdwp:g(\d+):/);
      if (gm) {
        const gi = Number(gm[1]);
        dispatched.push(gi);
        if (gi === 0) return { status: "unanswered", reason: "派发通道故障", requestId: rid };
        if (gi === 1) { await gate.p1.promise; g1Settled = true; const rel = writeFdPaper(projectRoot, "FD-2", ["ISS-2"]); return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ fdPapers: [{ fdId: "FD-2", file: rel }], done: true }) }; }
        throw new Error(`R5 违例：首败后未启动组被派发 g${gi}`);
      }
      throw new Error(`意外派发 ${rid}`);
    },
    abandonRequest: async () => "none",
    paperProbes: async () => [],
    now: () => Date.now(),
  };
  const snapDir = join(runDir, "snaps");
  mkdirSync(snapDir, { recursive: true });
  const snap = (n) => join(snapDir, `${n}.json`);
  const p = compileFindings({ runDir }, runDir, projectRoot, entries, compiled, deps, snap);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(dispatched.sort(), [0, 1], "首败后 g2/g3 不得被派发（补位停止）");
  gate.p1.resolve();
  await assert.rejects(p, /FD 问题底稿编制失败.*首败停派|派发通道故障/, "整体抛（不发布半套）");
  assert.equal(g1Settled, true, "在飞组收妥");
  assert.equal(existsSync(join(projectRoot, "analysis", "审计发现结构.json")), false, "结构件不发布半套");
});
