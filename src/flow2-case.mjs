// C07 整案控制与跨段返工闭环（方案 §11 接口 + §3.3 控制上下文协议）：
// runFlow2Case({projectRoot,runDir,action,reportOrder,controlContext,deps,budget}) → {stage,state,pending,artifacts}
// - action=start/resume/status/stop；stage=S1..S5/archive；
//   state=running/waiting_human/waiting_material/rework/stopped/failed/completed（另有 not_started：status 对无状态文件的诚实回报，不伪造运行痕迹）。
// - 可写动作（start/resume/stop）只接受宿主创建且仍有效的 controlContext（每次 assertControlContext 重核持久代次+停止栅栏）；
//   status 只读：不取项目锁、不建上下文、不启 Jupyter、不 resume、不派发、不落任何文件。
// - stop 走可信控制通道 requestTrustedStop（短锁原子栅栏+代次），不触碰、不等待业务项目长锁。
// - 整案 runner 持同一把项目锁（acquireProjectRunLock 一次）调各段 service（runFlow2SNService），锁句柄作为内部锁上下文传入；
//   service 盘证锁由本进程持有（scripts/flow2-s1.mjs assertHeldProjectLock），严禁双重 acquire，不提供 --skip-lock。
// - 状态存 runDir/case-state.json（tmp+rename 原子写）+ 追加事件 runDir/case-events.jsonl：
//   各段输入指纹 inputFp、结果引用 resultRef/resultHash、批准引用 approvalRef、预算 budget、未决 pending。
//   状态读坏报 CASE_STATE_CORRUPT，不当没运行过重新开始。
// - 等待人工/资料即停点并释放项目锁（同步机器，返回时无在飞任务）；resume 重新取锁续跑。
// - 缺陷归口沿用段内既有口径（计算错回 S3 责任岗/证据缺口回资料队列/素材错走 C03 受控修改/表达版式留 S4/S5 作者），
//   本层不新增归口规则，只消费段返回的 awaitingRework/crossJobs 并接 C05 consumeReadyJobs 实际执行。
// - 旧 _chain.ps1/watchdog 仅为存量运行兼容，本模块不调用、不在活 run 热切换。
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { acquireProjectRunLock } from "./run-lock.mjs";
import { assertControlContext, requestTrustedStop } from "./control-context.mjs";
import { listJobs } from "./job-ledger.mjs";
import { consumeReadyJobs } from "./job-consumer.mjs";
import { listDecisions } from "./gates.mjs";
import * as dr from "./defect-registry.mjs";
import { onCaseComplete, recordTelemetry } from "./flow2-telemetry.mjs"; // C10 §14：收官派复盘官 + 遥测事件镜像落账
import { runFlow2S1Service } from "../scripts/flow2-s1.mjs";
import { runFlow2S2Service } from "../scripts/flow2-s2.mjs";
import { runFlow2S3Service, readChecks } from "../scripts/flow2-s3.mjs";
import { runFlow2S4Service } from "../scripts/flow2-s4.mjs";
import { runFlow2S5Service } from "../scripts/flow2-s5.mjs";

const STATE_FILE = "case-state.json";
const EVENTS_FILE = "case-events.jsonl";
const RESULTS_DIR = "case-results";
const STAGES = ["S1", "S2", "S3", "S4", "S5"];
const STAGE_VALUES = [...STAGES, "archive", null];
const STATE_VALUES = ["running", "waiting_human", "waiting_material", "rework", "stopped", "failed", "completed", "not_started"];
const NEXT_STAGE = { S1: "S2", S2: "S3", S3: "S4", S4: "S5", S5: "archive" };
const STAGE_GATE = { S1: "G2", S2: "G1", S4: "G4", S5: "G5" }; // 阶段依赖链既有门禁（S3 核查无 G 停点；G6 在 S5 内单独判）
const SERVICES = { S1: runFlow2S1Service, S2: runFlow2S2Service, S3: runFlow2S3Service, S4: runFlow2S4Service, S5: runFlow2S5Service };

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const nowIso = (now) => new Date(now ?? Date.now()).toISOString();

export class CaseError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new CaseError(code, message); };

// ── 状态账：读坏报错（fail-closed），原子写 ──
export function loadCaseState(runDir) {
  const p = join(runDir, STATE_FILE);
  if (!existsSync(p)) return null;
  let state;
  try { state = JSON.parse(readFileSync(p, "utf-8")); }
  catch (e) { fail("CASE_STATE_CORRUPT", `case-state.json 不可解析（${e.message}）：状态读坏报错，不当没运行过重新开始`); }
  if (!state || typeof state !== "object" || Array.isArray(state) || state.version !== 1
      || !STAGE_VALUES.includes(state.stage) || !STATE_VALUES.includes(state.state)
      || !Array.isArray(state.pending) || typeof state.artifacts !== "object" || state.artifacts == null)
    fail("CASE_STATE_CORRUPT", `case-state.json 结构非法（version/stage/state/pending/artifacts 校验未过）：不猜、不重置`);
  return state;
}

function saveCaseState(runDir, state, now) {
  const p = join(runDir, STATE_FILE);
  mkdirSync(dirname(p), { recursive: true });
  const next = { ...state, updatedAt: nowIso(now) };
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), "utf-8");
  renameSync(tmp, p);
  return next;
}

function appendCaseEvent(runDir, ev) {
  const p = join(runDir, EVENTS_FILE);
  mkdirSync(dirname(p), { recursive: true });
  const line = JSON.stringify({ at: nowIso(), ...ev });
  appendFileSync(p, line + "\n", "utf-8");
  return line;
}

const snapshotOf = (state) => state == null
  ? { stage: null, state: "not_started", pending: [], artifacts: {}, note: "runDir 无 case-state.json：整案未启动（诚实回报，不伪造运行痕迹）" }
  : { stage: state.stage, state: state.state, pending: state.pending, artifacts: state.artifacts };

// ── 段调用：argv 装配 + 输入指纹 + 结果引用落盘 ──
// A1：S4 入参显式化——片段目录只在确有 frag-*.json 时传（空目录不等于零问题合格）；
// 零问题分支的覆盖/证否/待核说明从 S3 有效账（readChecks）显式派生，随 --zero-coverage/--exclusion/--pending
// 显式传递（S4 只在零问题分支消费它们；有片段时这些参数不影响主路径）。
// S3 有效账也是空的＝不能证明任何程序覆盖：fail-closed 报缺，不伪造零问题说明。
export function stageArgv(stage, { projectRoot, runDir, caller, reportOrder }) { // export 供 A1 反例测试直测（行为不变）
  const argv = ["--project-root", projectRoot, "--run-dir", runDir, "--caller", caller];
  if (stage === "S4") {
    const issuesDir = join(projectRoot, "issues");
    const frags = existsSync(issuesDir) ? readdirSync(issuesDir).filter((f) => /^frag-.*\.json$/.test(f)) : [];
    if (frags.length) argv.push("--issues-dir", issuesDir);
    const checks = [...readChecks(runDir).values()];
    if (!frags.length && !checks.length)
      fail("CASE_S4_NO_COVERAGE", "S4 无输入且 S3 有效账为空：不能证明已执行任何程序覆盖（空目录≠零问题合格）——回 S3 核查执行后再推进");
    // R2：有效账含 confirmed/finding 但片段文件缺失＝账实不符，阻断（不转零问题、不伪造覆盖）
    const confirmed = checks.filter((c) => ["confirmed", "finding"].includes(c.conclusion));
    if (confirmed.length && !frags.length)
      fail("CASE_S4_FRAGMENT_MISSING", `账实不符：有效核查账含 ${confirmed.length} 项 confirmed/finding（${confirmed.map((c) => c.checkId).join("、")}）但 issues/ 无片段文件——不转零问题；回 S3 补片段或人工核对后再推进`);
    if (checks.length) {
      const programs = new Set(checks.map((c) => c.programId));
      argv.push("--zero-coverage", `本轮共执行 ${programs.size} 条审计程序、${checks.length} 项核查（程序与逐条结论见核查清单/疑点清单）`);
      for (const c of checks.filter((c) => c.conclusion === "refuted"))
        argv.push("--exclusion", `${c.checkId}：${c.exclusion ?? "证否"}（检索范围：${c.searchScope ?? "见核查清单"}）`);
      for (const c of checks.filter((c) => c.conclusion === "insufficient"))
        argv.push("--pending", `${c.checkId}：${typeof c.gap === "object" && c.gap ? (c.gap.缺什么 ?? JSON.stringify(c.gap)) : (c.gap ?? "资料不足，待补")}`);
      // R2：suspect 疑点必须显形为待核，不遗漏、不冒充全部完成
      for (const c of checks.filter((c) => c.conclusion === "suspect"))
        argv.push("--pending", `${c.checkId}：疑点待核（${c.note ?? "见疑点清单"}）`);
    }
    // R2：未执行事项显形——programs.json 在册但有效账无核查记录的程序列入待核（零问题≠全覆盖无异常）
    const programsPath = join(projectRoot, "deliverables", "programs.json");
    if (existsSync(programsPath)) {
      let plan = null;
      try { plan = JSON.parse(readFileSync(programsPath, "utf-8")); } catch { plan = null; }
      if (plan == null) {
        argv.push("--pending", "programs.json 不可解析：未执行覆盖无法对账（人工核对程序清单）");
      } else {
        const list = Array.isArray(plan) ? plan : (plan.programs ?? []);
        const executed = new Set(checks.map((c) => c.programId));
        for (const p of list.filter((p) => p?.id && !executed.has(p.id)))
          argv.push("--pending", `${p.id}：未执行（有效核查账无该程序记录——显形待办，不冒充完成）`);
      }
    }
  }
  if (stage === "S5" && reportOrder) argv.push("--report-order", reportOrder);
  return argv;
}

async function runStage(env, stage) {
  const argv = stageArgv(stage, env);
  const inputFp = sha(`${stage}\n${argv.join(" ")}`);
  const jobsBefore = new Set((listJobs(env.runDir) ?? []).map((j) => j.jobId));
  const result = await SERVICES[stage](argv, env.deps, env.lock); // 锁句柄即内部锁上下文：service 不再取锁
  const jobsAfter = listJobs(env.runDir) ?? [];
  const newJobs = jobsAfter.filter((j) => !jobsBefore.has(j.jobId)).map((j) => j.jobId);
  const seq = (env.state.history?.length ?? 0) + 1;
  const dir = join(env.runDir, RESULTS_DIR);
  mkdirSync(dir, { recursive: true });
  const resultRef = join(RESULTS_DIR, `${String(seq).padStart(3, "0")}-${stage}.json`);
  const body = JSON.stringify({ stage, argv, inputFp, newJobs, result }, null, 2);
  writeFileSync(join(env.runDir, resultRef), body, "utf-8");
  const approvalRef = result?.review?.decision?.d ?? result?.g5?.d ?? result?.g6?.d ?? null;
  appendCaseEvent(env.runDir, { op: "stage-run", stage, inputFp, resultRef, resultHash: sha(body), approvalRef, newJobs });
  env.state.history = [...(env.state.history ?? []), { stage, inputFp, resultRef, resultHash: sha(body), approvalRef, at: nowIso(env.deps.now?.()) }];
  env.state.artifacts = { ...env.state.artifacts, [stage]: { inputFp, resultRef, resultHash: sha(body), approvalRef, newJobs } };
  return result;
}

// 段结果 → 整案状态机迁移。返回 true=已到停点（本次调用返回）；false=继续推进下一段。
function mapResult(env, stage, result) {
  const s = env.state;
  if (result?.awaitingRework === true) { // 跨段/本段缺陷停线待返工（S4/S5 既有口径）
    const jobs = (result.crossJobs ?? []).map((j) => j.jobId ?? j);
    const defects = dr.listOpen(env.runDir, { blocking: true }).map((d) => d.defectId);
    s.state = "rework";
    s.rework = { stage, defects, jobs, enteredAt: nowIso(env.deps.now?.()) };
    s.defectWatch = [...new Set([...(s.defectWatch ?? []), ...defects])]; // 跨 resume 跟踪：销项决定可能晚到
    s.pending = [{ kind: "rework", stage, defects, jobs, note: "缺陷归口见段内登记；就绪返工任务由 resume 经 consumeReadyJobs 实际执行" }];
    appendCaseEvent(env.runDir, { op: "rework-enter", stage, defects, jobs });
    return true;
  }
  if (result?.review?.awaitingClearance === true) {
    s.state = "waiting_human";
    s.pending = [{ kind: "gate", stage, gate: STAGE_GATE[stage], note: `${stage} 停点待人工确认（沿用既有门禁定义，不新增自动批准）` }];
    return true;
  }
  if (result?.awaitingCommunication === true) { // G5 已批、G6 沟通确认未落账（批准≠沟通，分离）
    s.state = "waiting_human";
    s.pending = [{ kind: "gate", stage: "S5", gate: "G6", note: "G5 已批准，待人工沟通完成确认（channel:human 且时序晚于 G5）" }];
    return true;
  }
  if (Array.isArray(result?.gaps) && result.gaps.length && !result.ok) { // 资料缺口回资料队列（materials-registry 已在段内登记）
    s.state = "waiting_material";
    s.pending = result.gaps.map((g) => ({ kind: "material", stage, gap: g }));
    return true;
  }
  if (stage === "S5" && result?.ok === true && result?.g6) { // G6 落账 → 全案完成
    s.stage = "archive";
    s.state = "completed";
    s.pending = [];
    appendCaseEvent(env.runDir, { op: "case-complete", reportRevision: result.reportRevision ?? null });
    // C10 §14：收官后显式派复盘官（派发失败不炸整案——收官已完成；落事件+挂 pending 待人补派）
    const retro = onCaseComplete({ runDir: env.runDir, state: s, result, deps: env.deps, now: env.deps.now?.() });
    appendCaseEvent(env.runDir, { op: "retrospective-dispatch", ok: retro.ok, jobId: retro.jobId ?? null, reused: retro.reused ?? null, ...(retro.ok ? {} : { reason: retro.reason }) });
    if (!retro.ok) s.pending = [{ kind: "retrospective", note: `复盘官派发未完成：${retro.reason}；补派须指定归口人（deps.retrospectiveOwner）后重派` }];
    return true;
  }
  const approved = result?.review?.approved === true || result?.ok === true;
  if (approved && NEXT_STAGE[stage]) {
    s.stage = NEXT_STAGE[stage];
    s.state = "running";
    s.pending = [];
    appendCaseEvent(env.runDir, { op: "stage-advance", to: s.stage });
    return false; // 继续推进
  }
  // 未识别形态：不猜、不空转——停线待人核
  s.state = "waiting_human";
  s.pending = [{ kind: "review", stage, note: `段返回形态未识别（keys=${Object.keys(result ?? {}).join(",")}），停线待人工核对，不自动重跑` }];
  return true;
}

// 跨段返工闭环：consumeReadyJobs 实际执行就绪返工任务 → 结果消费 → 重跑报缺段 → 销项扫尾。
async function settleRework(env) {
  const s = env.state;
  const tracked = s.rework ?? { stage: s.stage, defects: [], jobs: [] };
  const consume = env.deps.consumeJobs ?? ((opts) => consumeReadyJobs(opts));
  const run = await env.deps.openRun(env.runDir, { cwd: env.projectRoot });
  const budget = s.budget?.runBudget ?? env.budget ?? null;
  const outcome = await consume({
    run, runDir: env.runDir, controlContext: env.controlContext,
    dispatch: env.deps.dispatch, inspect: env.deps.inspect, recoverResult: env.deps.recoverResult,
    runBudget: budget, now: env.deps.now?.() ?? Date.now(),
  });
  appendCaseEvent(env.runDir, { op: "rework-consume", stage: tracked.stage, started: outcome.started, completed: outcome.completed, failed: outcome.failed, waiting: outcome.waiting, reconciled: outcome.reconciled });
  // 结果消费后重跑报缺段（只重跑受影响段，不重复全部提取；不受影响成果 hash 由段内同版复用保证不变）
  const result = await runStage(env, tracked.stage);
  const atStop = mapResult(env, tracked.stage, result);
  sweepClosures(env);
  if (s.state === "rework") return true; // 仍在返工（新一轮缺陷/任务未就绪）——停点
  return atStop;
}

// 销项扫尾：跟踪缺陷仍开着且有精确人工销项决定 → closeDefect（defect-registry 决策路径口径）。
// 无决定静默不销（rpt 旧版本缺陷不随新文件自动销项是既有纪律）——由 refreshClosurePending 挂账待办。
function sweepClosures(env) {
  const watch = env.state.defectWatch ?? [];
  if (!watch.length) return;
  const open = new Map(dr.listOpen(env.runDir, {}).map((d) => [d.defectId, d]));
  const decisions = listDecisions(env.runDir);
  const remain = [];
  for (const defectId of watch) {
    const d = open.get(defectId);
    if (!d) { appendCaseEvent(env.runDir, { op: "rework-settle", defectId, closed: true, via: "already-closed" }); continue; }
    const decision = decisions.find((r) => r.channel === "human" && r.type === "confirm" && r.gate == null && r.stage === d.stage
      && (r.matter === defectId || r.matter === `${d.objectId}｜defect=${defectId}`));
    if (!decision) { remain.push(defectId); continue; }
    const r = dr.closeDefect(env.runDir, defectId, { projectRoot: env.projectRoot, objectVersion: d.objectVersion, decisionId: decision.d, resolution: "跨段返工已执行并经当前保存件复验，人工销项", now: env.deps.now?.() });
    appendCaseEvent(env.runDir, { op: "rework-settle", defectId, closed: r.ok === true, via: r.ok ? "human-decision" : "refused", reason: r.ok ? undefined : r.reason });
    if (!r.ok) remain.push(defectId);
  }
  env.state.defectWatch = remain;
}

// 未销项缺陷挂账进 pending（每次落账前重算，不累积重复）
function refreshClosurePending(state, runDir) {
  const open = new Set(dr.listOpen(runDir, {}).map((d) => d.defectId));
  const watched = (state.defectWatch ?? []).filter((id) => open.has(id));
  state.pending = [...(state.pending ?? []).filter((p) => p.kind !== "defect-closure"),
    ...watched.map((defectId) => ({ kind: "defect-closure", defectId, note: "缺陷已修复待人工销项（humanConfirm：stage=缺陷 stage、gate 缺省、matter=defectId、materials=缺陷 objectVersion、text=关闭缺陷 <id>）" }))];
}

async function advance(env) {
  for (let guard = 0; guard < 12; guard++) {
    assertControlContext(env.controlContext); // 每步写前重核持久代次+停止栅栏
    if (env.controlContext.signal?.aborted) {
      env.state.state = "stopped";
      env.state.pending = [{ kind: "control", note: "可信停止栅栏已设置（signal 联动），安全点收口" }];
      appendCaseEvent(env.runDir, { op: "case-stopped", via: "signal" });
      return;
    }
    if (env.state.defectWatch?.length) sweepClosures(env); // 每次推进先扫销项（无决定静默，决定到位即销）
    const s = env.state;
    if (s.stage === "archive" || s.state === "completed" || s.state === "stopped") return;
    if (s.state === "rework") { if (await settleRework(env)) return; continue; }
    if (s.stage === "S5" && !env.reportOrder) { // 阶段依赖链：G4 白描审改 → 明确报告指令 → 报告复核/G5/G6
      s.state = "waiting_human";
      s.pending = [{ kind: "report-order", stage: "S5", note: "待明确报告指令（单纯查看草稿不构成出报告指令）；resume 时带 reportOrder" }];
      return;
    }
    if (!STAGES.includes(s.stage)) fail("CASE_STATE_CORRUPT", `未知阶段 ${s.stage}`);
    const result = await runStage(env, s.stage);
    if (mapResult(env, s.stage, result)) return;
  }
  fail("CASE_NO_PROGRESS", "整案推进 12 步未达停点：不空转，停线待人工核对");
}

/**
 * runFlow2Case({projectRoot, runDir, action, reportOrder, controlContext, deps, budget})
 * → {stage, state, pending, artifacts}
 */
export async function runFlow2Case({ projectRoot, runDir, action, reportOrder = null, controlContext = null, deps = {}, budget = null, reason = null } = {}) {
  if (typeof projectRoot !== "string" || !projectRoot.trim() || typeof runDir !== "string" || !runDir.trim())
    fail("CASE_ARGS", "projectRoot/runDir 必填");
  const root = resolve(projectRoot);
  const dir = resolve(runDir);
  if (!["start", "resume", "status", "stop"].includes(action)) fail("CASE_ACTION_UNKNOWN", `未知 action=${action}（只接受 start/resume/status/stop）`);

  if (action === "status") { // 只读：不取锁、不建上下文、不派发、不落文件
    const state = loadCaseState(dir);
    return snapshotOf(state);
  }

  assertControlContext(controlContext); // 可写动作只认宿主签发且仍有效的上下文（伪造/旧代次/已停止在此炸出）

  if (action === "stop") { // 可信控制通道先设停止栅栏：不触碰、不等待业务项目长锁（§3.3）
    const r = await requestTrustedStop({ runDir: dir, trustedCaller: controlContext.holder, reason: reason ?? "整案停止（flow2-case stop）" });
    if (!r.ok) fail(r.code ?? "CASE_STOP_FAILED", r.reason ?? "停止失败");
    const state = loadCaseState(dir);
    if (state) {
      state.stoppedFrom = { stage: state.stage, state: state.state };
      state.state = "stopped";
      state.pending = [{ kind: "control", note: `已停止（generation→${r.generation}）；恢复须 resumeTrustedControl 人工授权后 resume` }];
      saveCaseState(dir, state);
      appendCaseEvent(dir, { op: "case-stopped", via: "trusted-stop", generation: r.generation });
      return snapshotOf(state);
    }
    return { stage: null, state: "stopped", pending: [], artifacts: {} };
  }

  // start/resume：取项目锁（同一把锁调各段 service）→ 推进到停点 → 释放锁（无在飞任务）
  // start/resume：先校验存在性 → 取项目锁（被拒即抛，一行不落）→ 再落账推进
  let state = loadCaseState(dir);
  if (action === "start" && state) fail("CASE_ALREADY_STARTED", "case-state.json 已存在：start 只开新案，续跑用 resume");
  if (action === "resume") {
    if (!state) fail("CASE_NOT_STARTED", "无 case-state.json：resume 只续已开之案，开案用 start");
    if (state.state === "completed") fail("CASE_NOT_RESUMABLE", "已 completed 的案不可 resume（归档终态）");
    if (state.state === "stopped") { // 可信恢复已完成（assertControlContext 通过=栅栏已解除且代次有效）：还原停前位置重评当前段
      appendCaseEvent(dir, { op: "case-resumed-from-stop", from: state.stoppedFrom ?? null });
      state.state = "running"; // 各段幂等：重评当前段即回停点（不跳段、不静默推进）
      state.pending = [];
      delete state.stoppedFrom;
    }
  }
  const lock = acquireProjectRunLock(root, { script: "flow2-case", runDir: dir }); // 整案 runner 持锁一次；同案它runner占用即拒（严禁双跑）
  if (action === "start") {
    state = {
      version: 1, stage: "S1", state: "running", pending: [], artifacts: {},
      budget: budget ? { runBudget: budget, costUsd: null, costNote: "未接计费模型：金额未知不估算，只记任务/预算形态" } : { runBudget: null, costUsd: null, costNote: "未给预算且未接计费模型" },
      history: [], createdAt: nowIso(deps.now?.()),
    };
    appendCaseEvent(dir, { op: "case-start", projectRoot: root, reportOrder: reportOrder ?? null });
  } else { // resume：正式恢复优先检查租约/停止/任务状态（assertControlContext 已核租约+停止栅栏+代次）
    appendCaseEvent(dir, { op: "case-resume", from: { stage: state.stage, state: state.state } });
    if (reportOrder) state.reportOrder = reportOrder;
  }
  const env = { projectRoot: root, runDir: dir, caller: controlContext.holder, reportOrder: reportOrder ?? state.reportOrder ?? null, controlContext, deps, budget, lock, state };
  try {
    await advance(env);
  } catch (e) {
    if (e?.code === "CONTROL_STOPPED" || controlContext.signal?.aborted) { // 运行中被可信停止：安全点收口
      state.state = "stopped";
      state.pending = [{ kind: "control", note: `运行中被可信停止：${e.message}` }];
      saveCaseState(dir, state, deps.now?.());
      appendCaseEvent(dir, { op: "case-stopped", via: "fence", reason: e.message });
      return snapshotOf(state);
    }
    state.state = "failed"; // 持续失败停在可恢复状态：错误入状态账，不吞、不假装完成
    state.pending = [{ kind: "error", note: e.message }];
    saveCaseState(dir, state, deps.now?.());
    appendCaseEvent(dir, { op: "case-failed", stage: state.stage, error: e.message, code: e.code ?? null });
    return snapshotOf(state);
  } finally {
    lock.release(); // 同步机器到停点后无在飞任务：释放项目锁（§3.3 等待人工/资料释放口径）
  }
  refreshClosurePending(state, dir);
  saveCaseState(dir, state, deps.now?.());
  return snapshotOf(state);
}

// C10 §14：整案侧遥测登记口——落 flow2-telemetry.jsonl 持久账（跨重启保留），同时镜像进 case-events.jsonl（一案一链审计轨迹）。
// 镜像只记关键字段（去重口径在 recordTelemetry：同 eventId 重复上报既不重复落账也不重复镜像）。
export function recordCaseTelemetry(runDir, event) {
  const r = recordTelemetry(event, { runDir });
  if (r.ok && !r.deduped) appendCaseEvent(runDir, { op: "telemetry", eventId: event.eventId, kind: event.kind, jobId: event.jobId ?? null, attemptId: event.attemptId ?? null, durationMs: (typeof event.end === "number" && typeof event.start === "number") ? event.end - event.start : null });
  return r;
}
