// C07 整案控制（方案 §11/§3.3）：runFlow2Case 四动作 + case-state.json/事件账 + 控制上下文门禁。
// 夹具自建自清于 tests/_artifacts/synthetic/c07/。零模型：可写动作用合成依赖另案驱动（见 cross-rework 测试）。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
// （dirname 供假 spawnPy 落件）
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runFlow2Case } from "../src/flow2-case.mjs";
import { acquire, readLease } from "../src/control.mjs";
import { createControlContext } from "../src/control-context.mjs";
import { hostname } from "node:os";
import { createHash } from "node:crypto";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { runFlow2S1Service } from "../scripts/flow2-s1.mjs";
import { humanConfirm } from "../src/gates.mjs";
import { resumeTrustedControl, resumeActionTarget } from "../src/control-context.mjs";
import { openTrustedHumanChannel, recordTrustedDecision } from "../src/human-authorization.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import { writeFakeDomainPlan } from "./s2-domain-plan-fixture.mjs";
import { lightSummaryViaDispatch } from "./s2-light-summary-fixture.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "c07");

let n = 0;
function freshCase() {
  const d = join(BASE, `case-${++n}`);
  const runDir = join(d, "run");
  const projectRoot = join(d, "project");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { d, runDir, projectRoot };
}

/** 建租约 + 宿主控制上下文（可写动作的门票） */
function leaseAndCtx(runDir, projectRoot, caller = "test-main") {
  const acq = acquire(runDir, caller, { caller, flowVersion: "flow-v2", projectRoot });
  if (!acq.ok) throw new Error(`测试夹具建租约失败：${acq.reason}`);
  return createControlContext({ runDir, projectRoot, trustedCaller: caller });
}

const codeOf = async (fn) => { try { await fn(); return null; } catch (e) { return e.code ?? String(e.message); } };

test("status 空案：只读回报 not_started，不产生任何文件、不需要控制上下文", async () => {
  const { d, runDir, projectRoot } = freshCase();
  const r = await runFlow2Case({ projectRoot, runDir, action: "status" });
  assert.equal(r.stage, null);
  assert.equal(r.state, "not_started");
  assert.deepEqual(r.pending, []);
  assert.equal(existsSync(join(runDir, "case-state.json")), false, "status 不得落状态文件");
  assert.equal(existsSync(join(projectRoot, ".flow2-run.lock")), false, "status 不得取项目锁");
  rmSync(d, { recursive: true, force: true });
});

test("status 坏状态报错：case-state.json 损坏即拒绝，不当没运行过重新开始", async () => {
  const { d, runDir, projectRoot } = freshCase();
  writeFileSync(join(runDir, "case-state.json"), "{ 这不是 JSON", "utf-8");
  const code = await codeOf(() => runFlow2Case({ projectRoot, runDir, action: "status" }));
  assert.equal(code, "CASE_STATE_CORRUPT");
  rmSync(d, { recursive: true, force: true });
});

test("可写动作只接受宿主创建且仍有效的 controlContext：缺省/伪造对象一律拒", async () => {
  const { d, runDir, projectRoot } = freshCase();
  const c1 = await codeOf(() => runFlow2Case({ projectRoot, runDir, action: "start" }));
  assert.equal(c1, "CONTROL_CONTEXT_FORGED");
  const forged = { holder: "test-main", generation: 0, runDir, projectRoot, signal: new AbortController().signal };
  const c2 = await codeOf(() => runFlow2Case({ projectRoot, runDir, action: "start", controlContext: forged }));
  assert.equal(c2, "CONTROL_CONTEXT_FORGED");
  const c3 = await codeOf(() => runFlow2Case({ projectRoot, runDir, action: "resume", controlContext: forged }));
  assert.equal(c3, "CONTROL_CONTEXT_FORGED");
  const c4 = await codeOf(() => runFlow2Case({ projectRoot, runDir, action: "stop", controlContext: forged, reportOrder: null }));
  assert.equal(c4, "CONTROL_CONTEXT_FORGED");
  rmSync(d, { recursive: true, force: true });
});

test("action 非法即拒（不写任何状态）", async () => {
  const { d, runDir, projectRoot } = freshCase();
  const controlContext = leaseAndCtx(runDir, projectRoot);
  const code = await codeOf(() => runFlow2Case({ projectRoot, runDir, action: "restart", controlContext }));
  assert.equal(code, "CASE_ACTION_UNKNOWN");
  assert.equal(existsSync(join(runDir, "case-state.json")), false);
  rmSync(d, { recursive: true, force: true });
});

// ── 夹具：最小项目（pilot 同形）+ S1/S2 假派发（零模型，意外派发即炸） ──
function pilotProject(projectRoot) {
  mkdirSync(join(projectRoot, "project_profile"), { recursive: true });
  writeFileSync(join(projectRoot, "project_profile", "project_brief.md"), [
    "# 项目名片 · C07 整案夹具", "", "## 一、项目身份", "",
    "- 专项：2023 年度采购业务专项审计。", "- 被审计单位：某某商贸有限公司。",
    "- 审计范围：2023 年度采购业务全流程。", "- 审计期间：2023-01-01 至 2023-12-31。", "",
  ].join("\n"), "utf-8");
  mkdirSync(join(projectRoot, "资料"), { recursive: true });
  writeFileSync(join(projectRoot, "资料", "银行对账单.xlsx"), "占位：银行对账单", "utf-8");
  writeFileSync(join(projectRoot, "资料", "采购合同台账.xlsx"), "占位：合同台账", "utf-8");
}

function makeDeps(projectRoot, runDir, extra = {}) {
  const dispatchLog = [];
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    dispatchLog.push(rid);
    if (agent === "plan-writer" && rid.startsWith("flow2-s1:notice-draft")) {
      mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
      writeFileSync(join(projectRoot, "deliverables", "审计通知书.docx"), Buffer.alloc(4096, 65)); // 假 docx（S1 验收只查存在与体量）
      return { agent, conversationId: "conv-notice", requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items: [{ name: "银行开户清单", note: "核对资金流水", existing: false }], done: true }) };
    }
    if (rid.startsWith("flow2-s2:read:")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ summary: "已通读全件：覆盖 2023 全年，关键数据与目录核对一致，无缺页。", limits: "无", done: true }) };
    }
    if (agent === "plan-writer" && rid.startsWith("flow2-s2:domain-plan:")) {
      writeFakeDomainPlan(projectRoot); // AI 分域研判：域来源＝研判产物
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-domain-plan", domains: 5, done: true }) };
    }
    if (agent === "business-analyst" && rid.startsWith("flow2-s2:dom:")) {
      const domain = rid.slice("flow2-s2:dom:".length).split(":")[0];
      const slug = domain.replace(/[^\w一-鿿-]+/g, "");
      mkdirSync(join(projectRoot, "analysis", "s2-domains"), { recursive: true });
      writeFileSync(join(projectRoot, "analysis", "s2-domains", slug + ".json"), JSON.stringify({
        domain, 风险研判: [{ 风险点: "保证金收退不及时", 依据: "M-001" }], 分析结论: [{ 结论: "台账与流水存在口径差", 依据: "M-001" }],
        程序候选: [{ 事项名称: `${domain}核查`, 风险依据: "M-001", 目标: "核清差异", 步骤: ["取数", "比对"], 所需数据: "台账", 预期证据: "核对明细", 责任角色: "business-analyst", 前置依赖: [] }],
      }, null, 2), "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-dom", domain, proposals: 1, done: true }) };
    }
    if (agent === "audit-scientist" && rid.startsWith("flow2-s2:app:")) {
      mkdirSync(join(run.runDir, "中间稿"), { recursive: true }); // md 中间稿落 runDir/中间稿（2026-11-25 裁定：不进 deliverables/）
      writeFileSync(join(run.runDir, "中间稿", "附表.md"), "# 方案附表\n\n## T1 资料到位与阅读覆盖\n\n| 项 | 值 |\n|---|---|\n| 到位 | 2 |\n\n## T13 程序执行明细\n\n### P001 保证金收退核对\n\n| 项 | 内容 |\n|---|---|\n| 核查思路 | 按收退方向核对保证金台账与银行流水的一致性 |\n| 验收口径 | 全量收退记录逐笔有核对结论与依据，覆盖无空，异常单列 |\n", "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-app", tables: 2, done: true }) };
    }
    if (rid.startsWith("flow2-s2:hrc:") || rid.startsWith("flow2-s2:hrca:")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-hrc", errors: 0, done: true }) };
    }
    if (agent === "plan-writer" && rid.startsWith("flow2-s2:plan")) {
      mkdirSync(join(run.runDir, "中间稿"), { recursive: true });
      writeFileSync(join(run.runDir, "中间稿", "审计方案.md"), "# 审计方案（C07 夹具）\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论，程序设计含抽样口径。".repeat(10) + "\n\n三、审计重点及审计程序：P001 保证金收退核对（明细见附表 T13）。\n", "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2", plan: join(run.runDir, "中间稿", "审计方案.md").replace(/\\/g, "/"), programs: "deliverables/programs.json", gaps: [], done: true }) };
    }
    if (extra[rid]) return extra[rid](run, agent, prompt, opts);
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  const deps = {
    openRun: async (rd, opts = {}) => ({
      ctx: {}, cwd: opts.cwd, runDir: rd, control: undefined,
      root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } },
      close: async () => {},
    }),
    dispatch: withWritingContract(fakeDispatch, { // P1-a/P1-c 新契约写手面（合并来源闸＋units/appbase/t13）：旧整件直写夹具缺合并来源→S2 闸停线（5 预存红根因①，修夹具不减闸）
      root: projectRoot, runDir,
      programs: [{ id: "P001", 事项名称: "保证金收退核对", 责任角色: "business-analyst", 前置依赖: [], 风险依据: "M-001" }],
      unitsOf: () => [{ unitId: "P001-U1", programId: "P001", 所属程序名称: "保证金收退核对", 前置依赖: [], 输入素材: "合同台账与银行流水", 验收口径: "逐笔勾稽一致", 产物: "核对明细" }],
    }),
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
    lightSummary: lightSummaryViaDispatch(fakeDispatch), // 实读链轻量摘要 seam：路由回假 dispatch 的 read 分支
    answerText: async (run, settled) => settled.answer ?? "",
    reviewDeliverable: async (run, opts) => realReview(run, opts),
    renderMaterialsXlsx: async (root) => { // C07 注假省 Python 渲染（真渲染覆盖归 pilot/selftest）
      mkdirSync(join(root, "deliverables"), { recursive: true });
      writeFileSync(join(root, "deliverables", "资料清单.xlsx"), "FAKE-XLSX");
    },
    spawnPy: async (script, args = []) => { // 假渲染器：按末参数落占位出厂件（renderPair 只查存在性）
      const out = args[args.length - 1];
      if (typeof out === "string" && /\.(docx|xlsx)$/i.test(out)) {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, `FAKE-RENDER ${script}`);
      }
      return { code: 0, text: "ok", out: "ok", err: "" };
    },
    hrcGate: async () => ({ gate: "S2-hrc", pass: true, exitCode: 0, findings: [], output: "fake-hrc" }),
    inspectOffice: async () => ({ ok: true, fake: true }), // 出厂件机检注假（真机检覆盖归 selftest/pilot）
    now: () => Date.now(),
  };
  return { deps, dispatchLog };
}

const eventsOf = (runDir) => readFileSync(join(runDir, "case-events.jsonl"), "utf-8").trim().split("\n").map(JSON.parse);

test("start 驱动 S1 至 G2 停点：状态账/事件账/结果引用齐备，停点释放项目锁", async () => {
  const { d, runDir, projectRoot } = freshCase();
  pilotProject(projectRoot);
  const controlContext = leaseAndCtx(runDir, projectRoot);
  const { deps } = makeDeps(projectRoot, runDir);
  const r = await runFlow2Case({ projectRoot, runDir, action: "start", controlContext, deps, budget: { maxMs: 600000 } });
  assert.equal(r.stage, "S1");
  assert.equal(r.state, "waiting_human");
  assert.equal(r.pending[0].gate, "G2");
  assert.equal(existsSync(join(projectRoot, ".flow2-run.lock")), false, "等待人工即释放项目锁（§3.3）");
  const st = JSON.parse(readFileSync(join(runDir, "case-state.json"), "utf-8"));
  assert.equal(st.version, 1);
  assert.ok(st.artifacts.S1?.inputFp && st.artifacts.S1?.resultRef && st.artifacts.S1?.resultHash, "各段输入指纹+结果引用入账");
  assert.equal(st.budget.runBudget.maxMs, 600000);
  const evs = eventsOf(runDir);
  assert.deepEqual(evs.map((e) => e.op), ["case-start", "stage-run"]);
  assert.equal(evs[1].stage, "S1");
  const res = JSON.parse(readFileSync(join(runDir, evs[1].resultRef), "utf-8"));
  assert.equal(res.result.review.awaitingClearance, true, "结果引用可回读段返回");
  const s = await runFlow2Case({ projectRoot, runDir, action: "status" });
  assert.equal(s.state, "waiting_human");
  assert.equal(s.pending[0].gate, "G2");
  rmSync(d, { recursive: true, force: true });
});

test("resume 推进：G2 人工确认后过 S1 进 S2 停 G1（阶段依赖链不跳段）", async () => {
  const { d, runDir, projectRoot } = freshCase();
  pilotProject(projectRoot);
  const controlContext = leaseAndCtx(runDir, projectRoot);
  const { deps } = makeDeps(projectRoot, runDir);
  await runFlow2Case({ projectRoot, runDir, action: "start", controlContext, deps, budget: { maxMs: 600000 } });
  // A2：S1 批准绑定出厂件快照——人工确认须携带现行批次标签（从段结果引用现取，与人读停线指引同源）
  const s1File = readdirSync(join(runDir, "case-results")).filter((x) => x.endsWith("-S1.json")).sort().pop();
  const s1Tag = JSON.parse(readFileSync(join(runDir, "case-results", s1File), "utf-8")).result.review.matterTag;
  syntheticConfirm(runDir, { stage: "S1", g: "G2", matter: `通知书与资料清单确认｜批次 ${s1Tag}`, approver: "测试员甲" });
  const r = await runFlow2Case({ projectRoot, runDir, action: "resume", controlContext, deps, budget: { maxMs: 600000 } });
  assert.equal(r.stage, "S2");
  assert.equal(r.state, "waiting_human");
  assert.equal(r.pending[0].gate, "G1");
  const ops = eventsOf(runDir).map((e) => `${e.op}${e.stage ? `:${e.stage}` : ""}${e.to ? `:${e.to}` : ""}`);
  assert.ok(ops.includes("stage-advance:S2"), `事件账有 S1→S2 推进记录（实际：${ops.join(",")}）`);
  assert.ok(ops.filter((o) => o === "stage-run:S1").length === 2, "S1 跑两次（停点+确认后过闸）");
  assert.ok(JSON.parse(readFileSync(join(runDir, "case-state.json"), "utf-8")).artifacts.S2?.inputFp, "S2 输入指纹入账");
  rmSync(d, { recursive: true, force: true });
});

test("双重取锁防护：service 拒无锁/伪造锁上下文；他 runner 占用项目锁时 start 一行不落", async () => {
  const { d, runDir, projectRoot } = freshCase();
  pilotProject(projectRoot);
  const argv = ["--project-root", projectRoot, "--run-dir", runDir];
  // ① 无锁上下文
  assert.equal(await codeOf(() => runFlow2S1Service(argv, {}, null)), "SERVICE_LOCK_REQUIRED");
  // ② 伪造句柄：路径对但锁文件不存在 → 不可读
  const forged = { lockPath: join(projectRoot, ".flow2-run.lock"), release() {} };
  assert.equal(await codeOf(() => runFlow2S1Service(argv, {}, forged)), "SERVICE_LOCK_UNREADABLE");
  // ③ 锁文件由他进程持有（pid 不同）→ 拒
  writeFileSync(join(projectRoot, ".flow2-run.lock"), JSON.stringify({ hostname: hostname(), pid: 99999999, token: "x".repeat(8) }));
  assert.equal(await codeOf(() => runFlow2S1Service(argv, {}, forged)), "SERVICE_LOCK_NOT_HELD");
  // ④ 活 pid 外来 token 占用项目锁 → 整案 start 被互斥拒，且一行账不落
  writeFileSync(join(projectRoot, ".flow2-run.lock"), JSON.stringify({ hostname: hostname(), pid: process.pid, token: "foreign-token", script: "other-runner", runDir, startedAt: new Date().toISOString() }));
  const controlContext = leaseAndCtx(runDir, projectRoot);
  const code = await codeOf(() => runFlow2Case({ projectRoot, runDir, action: "start", controlContext, deps: makeDeps(projectRoot, runDir).deps }));
  assert.match(String(code), /互斥拒绝/);
  assert.equal(existsSync(join(runDir, "case-state.json")), false, "锁被拒：状态账不落");
  assert.equal(existsSync(join(runDir, "case-events.jsonl")), false, "锁被拒：事件账不落");
  rmSync(d, { recursive: true, force: true });
});

test("stop 在业务项目长锁持有时立即设置栅栏（不等业务锁）；stopped 案 resume 被栅栏拒", async () => {
  const { d, runDir, projectRoot } = freshCase();
  pilotProject(projectRoot);
  const controlContext = leaseAndCtx(runDir, projectRoot);
  const { deps } = makeDeps(projectRoot, runDir);
  await runFlow2Case({ projectRoot, runDir, action: "start", controlContext, deps, budget: { maxMs: 600000 } });
  const gen0 = readLease(runDir).generation;
  const lock = acquireProjectRunLock(projectRoot, { script: "busy-runner", runDir }); // 模拟业务长锁在持
  const t0 = Date.now();
  const r = await runFlow2Case({ projectRoot, runDir, action: "stop", controlContext, reason: "人工叫停测试" });
  const elapsed = Date.now() - t0;
  assert.equal(r.state, "stopped");
  const lease = readLease(runDir);
  assert.equal(lease.stopped, true);
  assert.equal(lease.generation, gen0 + 1, "停止栅栏+代次递增");
  assert.equal(existsSync(join(projectRoot, ".flow2-run.lock")), true, "stop 不动业务项目长锁");
  assert.ok(elapsed < 2000, `stop 立即返回（${elapsed}ms，不等业务长锁）`);
  assert.equal(controlContext.signal.aborted, true, "本进程旧上下文 signal 联动触发");
  // 旧代次上下文一切写入口即拒
  assert.match(String(await codeOf(() => runFlow2Case({ projectRoot, runDir, action: "resume", controlContext }))), /^CONTROL_(GENERATION_STALE|STOPPED|LOST)/);
  // 停止态可建新上下文（持有者身份仍在），但 resume 被持久栅栏拒
  const ctx2 = createControlContext({ runDir, projectRoot, trustedCaller: "test-main" });
  assert.equal(await codeOf(() => runFlow2Case({ projectRoot, runDir, action: "resume", controlContext: ctx2 })), "CONTROL_STOPPED");
  // 可信人工恢复（C04 通道）→ 新代次上下文 → resume 继续（testOnly 决定须 .synthetic-run 合成标记）
  writeFileSync(join(runDir, ".synthetic-run"), JSON.stringify({ kind: "synthetic", note: "C07 测试夹具" }));
  const rec = recordTrustedDecision({
    runDir, action: "control.resume", target: resumeActionTarget(runDir),
    proposalHash: sha("c07-resume-1"), decision: "approved",
    humanContext: openTrustedHumanChannel({ mode: "test", actor: "测试员甲" }).context({ evidence: "C07 测试批条" }),
  });
  assert.equal(rec.ok, true);
  const rr = await resumeTrustedControl({ runDir, projectRoot, trustedCaller: "test-main", authorizationRef: { decisionId: rec.decisionId }, proposalHash: sha("c07-resume-1") });
  assert.equal(rr.ok, true);
  lock.release(); // 业务长锁此刻才释放：恢复后 resume 才能取到
  const r2 = await runFlow2Case({ projectRoot, runDir, action: "resume", controlContext: rr.context, deps, budget: { maxMs: 600000 } });
  assert.equal(r2.state, "waiting_human", "恢复后回到 S1/G2 停点（未被静默推进）");
  assert.equal(r2.stage, "S1");
  assert.equal(readLease(runDir).stopped, false);
  rmSync(d, { recursive: true, force: true });
});

test("目标 CLI 真实子进程：status 空案可跑（§11 目标命令，夹具原地保留）", async () => {
  const proj = join(BASE, "project"), run = join(BASE, "run"); // tests/_artifacts/synthetic/c07/{project,run}
  mkdirSync(proj, { recursive: true });
  mkdirSync(run, { recursive: true });
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(process.execPath, [join(HERE, "..", "scripts", "flow2-case.mjs"),
    "--action", "status", "--project-root", proj, "--run-dir", run, "--caller", "test-main"], { encoding: "utf-8" });
  const r = JSON.parse(out);
  assert.equal(r.state, "not_started");
  assert.equal(r.stage, null);
  assert.equal(existsSync(join(run, "case-state.json")), false, "status 只读不落账");
});
