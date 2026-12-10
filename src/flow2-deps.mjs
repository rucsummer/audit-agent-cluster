// 生产依赖装配单源（2026-12-07 正确性整改 A1）：
// 病灶：整案 CLI（scripts/flow2-case.mjs）手拼 deps 只给了 {openRun,dispatch,answerText,reviewDeliverable,now,
// renderReport,inspectReport}；各段 service 的「deps = defaultDeps()」是缺省参数不是合并——传入对象缺
// execProgram/findLiveProgramTask/abandonRequest/paperProbes 等能力时不会补齐，单段能跑不代表整案能跑
// （S3 deps.execProgram undefined 直炸、S2/S4 abandonRequest 裸调用、S4 出厂探针被静默跳过）。
// 治理：① 生产装配只有这一个工厂（整案 CLI 与各段 CLI 同源）；② 各段 service 入口 assertStageDeps
// fail-closed 核验必需能力，缺什么在入口报名字，不在深处炸 TypeError。
// 边界：测试仍以假 host 零模型驱动——用 productionDeps(overrides) 只替换模型/进程等副作用端
// （dispatch/openRun/spawnPy/paperProbes…），装配与能力断言逻辑本体不得替换。
import { openRun, dispatch, answerText, abandonRequest, findProgramTask } from "./host.mjs";
import { reviewDeliverable } from "./review.mjs";
import { renderReportOffice, inspectReportOffice } from "./report-review-contract.mjs";
import { spawnPyCapture } from "./py-spawn.mjs";
import { defaultPaperProbes } from "./paper-probes.mjs";
import { syncToConsole } from "./console-sync.mjs";

/** 默认执行单元：durable program 任务（audit.program，host.mjs）。自 scripts/flow2-s3.mjs 迁入单源，行为不变。
 *  重挂优先：崩溃重启后任务账在会话库（权威现场），jobs.jsonl 是旁记账——会话库里有该 jobId 的
 *  活任务就等它落定（不 supersede、不新开会话，P10 白丢 45 分钟的根因在此修掉）；终了任务直接补账。 */
export const defaultExecProgram = async (run, spec) => {
  const existing = await findProgramTask(run, spec.jobId, { liveOnly: false });
  let taskId = existing?.task.id;
  if (!taskId) {
    taskId = await run.root.commit(
      (tx) => tx.createTask(run.programTask, { jobId: spec.jobId, agent: spec.agent, prompt: spec.input + (spec.liveNote ?? ""), idleTimeoutMs: 45 * 60 * 1000 }, { ownership: { kind: "conversation", conversationId: run.root.id } }),
      run.ctx,
    );
  }
  (run._programTasks ??= new Map()).set(spec.jobId, taskId);
  const rec = await run.harness.waitForTask(taskId, run.ctx);
  const outcome = rec.state?.outcome ?? {};
  if (outcome.status === "aborted") return { ok: false, settled: { status: "unanswered", reason: "aborted（fail-fast 或人工停止）" }, retries: 0 };
  const result = outcome.result ?? {};
  return { ok: result.status === "done", settled: { status: result.status ?? "error", reason: result.reason, detail: result.detail, conversationId: result.conversationId, answer: result.answer }, retries: result.retries ?? 0 };
};

/** 生产依赖工厂：整案 runner（flow2-case）与各段 CLI（flow2-s1..s5）共用同一份装配。
 *  overrides 只供测试替换副作用端（模型/进程/控制台）；生产调用不得传 overrides。 */
export function productionDeps(overrides = {}) {
  return {
    openRun, dispatch, answerText, abandonRequest,
    findLiveProgramTask: (run, jobId) => findProgramTask(run, jobId, { liveOnly: true }),
    execProgram: defaultExecProgram,
    reviewDeliverable, now: Date.now,
    renderReport: renderReportOffice, inspectReport: inspectReportOffice,
    spawnPy: spawnPyCapture, paperProbes: defaultPaperProbes, syncToConsole,
    ...overrides,
  };
}

/** 各段 service 的必需能力（缺一项就在入口报名字，fail-closed）。
 *  口径＝段内不可降级路径的真实调用集：S2 abandonRequest（resume 收尸旧任务）、S3 execProgram/findLiveProgramTask
 *  （崩溃重挂与活任务恢复，缺了退化成盲重派仍存活旧写者）、S4 spawnPy/paperProbes（清单渲染与出厂探针）。 */
export const STAGE_REQUIRED_CAPS = {
  S1: ["openRun", "dispatch", "answerText", "reviewDeliverable"],
  S2: ["openRun", "dispatch", "answerText", "abandonRequest", "reviewDeliverable"],
  S3: ["openRun", "answerText", "execProgram", "findLiveProgramTask", "abandonRequest"],
  S4: ["openRun", "dispatch", "answerText", "abandonRequest", "reviewDeliverable", "spawnPy", "paperProbes"],
  S5: ["openRun", "dispatch", "answerText", "reviewDeliverable", "renderReport", "inspectReport"],
};

/** service 入口能力核验：缺能力即 DEPS_CAPABILITY_MISSING（单段能跑不证明整案能跑——整案缺能力在此现形）。 */
export function assertStageDeps(stage, deps) {
  const req = STAGE_REQUIRED_CAPS[stage];
  if (!req) throw Object.assign(new Error(`未知阶段 ${stage}（assertStageDeps 只认 ${Object.keys(STAGE_REQUIRED_CAPS).join("/")}）`), { code: "DEPS_STAGE_UNKNOWN" });
  const missing = req.filter((k) => typeof deps?.[k] !== "function");
  if (missing.length) {
    throw Object.assign(
      new Error(`[${stage}] 生产依赖装配缺能力：${missing.join("、")}——经 src/flow2-deps.mjs productionDeps() 装配（整案与单段同一工厂）；测试用 productionDeps(overrides) 只替换副作用端，不绕过本核验`),
      { code: "DEPS_CAPABILITY_MISSING", stage, missing },
    );
  }
  return true;
}
