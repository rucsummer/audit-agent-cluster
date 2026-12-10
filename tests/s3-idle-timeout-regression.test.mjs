// TEST_ONLY：隔离夹具 + native host module mock；执行真实 S3 默认派发/重挂/落账，不调用模型或等待 45 分钟。
// 向上定位仓库；不抽取源码、不改写生产模块、不替代 findProgramTask。
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const SELF = fileURLToPath(import.meta.url);
function findRepo(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf-8")).name === "audit-agent-cluster") return dir;
    if (dirname(dir) === dir) throw new Error("TEST_ONLY：向上未找到 audit-agent-cluster/package.json");
  }
}
const REPO = findRepo(dirname(SELF));
const BASE = join(REPO, "tests", "_artifacts", "merge-20261122");
assert.ok(statSync(join(REPO, "tests")).isDirectory(), "夹具父目录必须是仓库 tests");
mkdirSync(BASE, { recursive: true });
const moduleUrl = (relative) => pathToFileURL(join(REPO, relative));

if (!process.execArgv.includes("--experimental-test-module-mocks")) {
  // plain 汇总入口不能跳过 native mocks；真实子测试输出和失败码原样回传。
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--test", SELF], {
    cwd: REPO, encoding: "utf-8", maxBuffer: 16 * 1024 * 1024,
  });
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.error) throw child.error;
  if (child.signal) {
    process.kill(process.pid, child.signal);
    throw new Error(`TEST_ONLY：子测试被 ${child.signal} 终止`);
  }
  assert.ok(Number.isInteger(child.status), "子测试必须返回真实退出码");
  process.exitCode = child.status;
} else {
  const hostUrl = moduleUrl("src/host.mjs");
  // 只加载原导出，不调用原 openRun（不得装配真实模型、MCP 或会话库）。
  const realHost = await import(hostUrl.href);
  const { acquire } = await import(moduleUrl("src/control.mjs").href);
  const { acquireProjectRunLock } = await import(moduleUrl("src/run-lock.mjs").href);
  const { submitJob, transitionJob, getJob, readJobs, inputHash } = await import(moduleUrl("src/job-ledger.mjs").href);
  const { whenXlsxIdle } = await import(moduleUrl("src/deliverables.mjs").href);
  const { readPackages } = await import(moduleUrl("src/issue-package.mjs").href);
  const materials = await import(moduleUrl("src/materials-registry.mjs").href);
  const put = (file, text) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text, "utf-8"); };

  function fixture(t, mode) {
    assert.ok(statSync(BASE).isDirectory(), "夹具只允许落已存在的合并 artifacts 目录");
    const dir = mkdtempSync(join(BASE, `s3-idle-${mode}-`));
    const projectRoot = join(dir, "项目"), runDir = join(dir, "run");
    mkdirSync(projectRoot); mkdirSync(runDir);
    const program = {
      id: "P001", 事项名称: "保证金收退核对", 程序步骤: ["取台账", "勾稽流水"], 数据需求: [],
      责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01",
    };
    put(join(projectRoot, "project_profile", "project_brief.md"), "TEST_ONLY 隔离项目\n被审计单位：测试甲公司\n审计范围：采购→结算。\n审计期间：2024-01-01 至 2024-12-31\n");
    put(join(projectRoot, "deliverables", "programs.json"), JSON.stringify({ programs: [program] }));
    put(join(runDir, ".synthetic-run"), "TEST_ONLY S3 idle timeout regression；非真实资料/运行库\n");
    const lease = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot });
    assert.equal(lease.ok, true, lease.reason);
    const lockContext = acquireProjectRunLock(projectRoot, { script: "TEST_ONLY-s3-idle-timeout", runDir });
    t.after(async () => {
      try {
        await whenXlsxIdle(join(projectRoot, "analysis", "疑点清单.xlsx"));
        await whenXlsxIdle(join(projectRoot, "analysis", "核查清单.xlsx"));
      } finally { lockContext.release(); }
      assert.equal(existsSync(lockContext.lockPath), false, "排空 xlsx 后释放本夹具项目锁");
    });
    t.diagnostic(`TEST_ONLY fixture: ${dir}`);
    const check = {
      checkId: "P001-C1", subject: "TEST_ONLY 保证金收退待核线索", conclusion: "suspect",
      process: "仅用测试回执驱动真实入口", logic: "测试线索尚未证实，不登记问题或审批", basis: "TEST_ONLY 隔离夹具",
    };
    const answer = JSON.stringify({ segment: "flow2-s3", programId: program.id, checks: [check], done: true });
    const state = { tasks: [], commits: [], creates: [], scans: [], waits: [], opens: [], answers: [], closes: 0 };
    const ctx = { TEST_ONLY: true, mode };
    const run = {
      runDir, cwd: projectRoot, ctx,
      programTask: { name: "audit.program", TEST_ONLY: true },
      root: {
        id: `TEST_ONLY-root-${mode}`,
        commit: async (fn, context) => {
          const commit = { context, operations: [] };
          state.commits.push(commit);
          return fn({
            scanTasks: async (query, size, cursor) => {
              commit.operations.push("scanTasks");
              state.scans.push({ query, size, cursor, context });
              assert.deepEqual(query, { kind: "audit.program" });
              assert.equal(size, 100);
              assert.equal(cursor, undefined);
              return { items: state.tasks.filter((task) => task.kind === query.kind), next: undefined };
            },
            createTask: async (task, input, options) => {
              commit.operations.push("createTask");
              state.creates.push({ task, input: structuredClone(input), options: structuredClone(options), context });
              const id = "TEST_ONLY-new-tid";
              state.tasks.push({ id, kind: "audit.program", conversationId: run.root.id, input: structuredClone(input), state: { status: "running" } });
              return id;
            },
            doc: async (doc, conversationId) => {
              commit.operations.push("doc");
              assert.equal(doc, realHost.RunLedger);
              assert.equal(conversationId, run.root.id);
              return run.ledger;
            },
          });
        },
      },
      ledger: { stages: [], receipts: [], deadlines: {} },
      harness: {
        waitForTask: async (taskId, context) => {
          const task = state.tasks.find((item) => item.id === taskId);
          assert.ok(task, "wait 只可等待实际新建或预置的旧任务");
          state.waits.push({ taskId, context, priorStatus: task.state.status });
          assert.equal(task.state.status, "running", "不是成功后普通重跑：wait 前任务必须在飞");
          task.state = { status: "terminal", outcome: { status: "completed", result: { status: "done", answer, conversationId: `TEST_ONLY-lane-${mode}`, retries: 0 } } };
          return task;
        },
      },
      close: async () => { state.closes++; },
    };
    const argv = ["--project-root", projectRoot, "--run-dir", runDir, "--caller", "pi-main", "--concurrency", "1"];
    return { dir, projectRoot, runDir, program, check, answer, state, run, argv, lockContext };
  }

  // 两子测试共享同一 host mock 注册（cache:true 下后注册未必覆盖）——闭包一律读 currentFx 活动夹具，
  // 防跨子测试污染（夹具 assert 仍逐调用核对当前 runDir/projectRoot，强度不减）。
  let currentFx = null;
  async function loadEntry(t, fx) {
    currentFx = fx;
    t.mock.module(hostUrl, {
      cache: true,
      namedExports: {
        ...realHost,
        openRun: async (runDir, options) => {
          currentFx.state.opens.push({ runDir, options });
          assert.equal(runDir, currentFx.runDir);
          assert.deepEqual(options, { cwd: currentFx.projectRoot });
          return currentFx.run;
        },
        answerText: async (run, settled) => {
          currentFx.state.answers.push({ run, settled });
          assert.equal(run, currentFx.run);
          assert.equal(settled.status, "done");
          assert.equal(settled.answer, currentFx.answer);
          return settled.answer;
        },
      },
    });
    const mockedHost = await import(hostUrl.href);
    for (const [name, value] of Object.entries(realHost)) {
      if (name !== "openRun" && name !== "answerText") assert.equal(mockedHost[name], value, `保留真实 host 导出 ${name}`);
    }
    const entryUrl = moduleUrl("scripts/flow2-s3.mjs");
    entryUrl.searchParams.set("TEST_ONLY", fx.dir);
    return import(entryUrl.href);
  }

  function assertFreshInputs(fx, s3) {
    assert.equal(readJobs(fx.runDir).jobs.size, 0);
    assert.equal(s3.readChecks(fx.runDir).size, 0);
    assert.equal(existsSync(join(fx.runDir, "flow2-s3-snaps")), false, "不能预置成功快照冒充恢复");
    assert.equal(existsSync(join(fx.projectRoot, "analysis", "审计引擎", "ae.duckdb")), false, "真实 engineInventoryNote 的无库分支返回 null");
    assert.equal(s3.nsShiftOf(fx.projectRoot, fx.program), null);
  }

  function assertCompleted(fx, s3, spec, result, taskId) {
    assert.deepEqual(result, { ok: true, programs: 1, reads: 0, confirmed: 0, refuted: 0, insufficient: 0, suspect: 1, finding: 0, defects: 0, issues: [], reread: { unitsTotal: 1, unitsParked: 0, rate: 0, threshold: 0.05, alarm: false, roundsTotal: 0, parkedUnits: [] } }); // Layer2（2026-12-04）：返回面新增重提率监控块（无 park 时全零）
    assert.equal(fx.state.opens.length, 1);
    assert.equal(fx.state.closes, 1);
    assert.equal(fx.state.answers.length, 1);
    assert.deepEqual(fx.state.waits, [{ taskId, context: fx.run.ctx, priorStatus: "running" }]);
    assert.equal(fx.state.waits[0].context, fx.run.ctx);
    assert.equal(fx.run._programTasks.get(spec.jobId), taskId);
    assert.equal(readJobs(fx.runDir).jobs.size, 1, "重挂不换号或登记额外任务");
    const job = getJob(fx.runDir, spec.jobId);
    assert.equal(job.status, "done");
    assert.equal(job.agent, spec.agent);
    assert.equal(job.inputHash, inputHash(spec.input));
    assert.equal(job.receipts.length, 1);
    assert.equal(job.receipts[0].gate, "dispatch");
    assert.equal(job.receipts[0].status, "done");
    assert.equal(job.receipts[0].conversationId, `TEST_ONLY-lane-${fx.run.ctx.mode}`);
    const checks = s3.readChecks(fx.runDir);
    assert.equal(checks.size, 1, "非空 suspect 回执必须经生产核查管道入账");
    const rec = checks.get("P001|P001-C1");
    for (const [key, value] of Object.entries(fx.check)) assert.equal(rec[key], value);
    assert.equal(rec.programId, fx.program.id);
    assert.equal(rec.jobId, spec.jobId);
    assert.equal(rec.issueId, undefined);
    assert.equal(readPackages(fx.runDir).issues.size, 0);
    assert.equal(readPackages(fx.runDir).packages.size, 0);
    assert.equal(existsSync(join(fx.runDir, "盲测_decisions.jsonl")), false);
    assert.equal(existsSync(join(fx.projectRoot, "盲测_decisions.jsonl")), false);
    assert.deepEqual(fx.run.ledger.receipts, []);
    assert.deepEqual(materials.list(fx.projectRoot), [], "没有已分析资料或补读任务，派发输入与 buildExecSpec(program, []) 同源");
    assert.deepEqual(JSON.parse(readFileSync(join(fx.runDir, "flow2-s3-snaps", "exec-P001.json"), "utf-8")), JSON.parse(fx.answer));
  }

  test("TEST_ONLY S3真实入口：新建program任务必须携带2700000ms空闲预算", { concurrency: false }, async (t) => {
    const fx = fixture(t, "new");
    const s3 = await loadEntry(t, fx);
    assertFreshInputs(fx, s3);
    const spec = s3.buildExecSpec(fx.program, []);
    const result = await s3.runFlow2S3Service(fx.argv, undefined, fx.lockContext);
    assertCompleted(fx, s3, spec, result, "TEST_ONLY-new-tid");
    assert.equal(fx.state.scans.length, 1, "真实 findProgramTask 扫描 Page 后才新建");
    assert.equal(fx.state.creates.length, 1);
    const created = fx.state.creates[0];
    assert.equal(created.task, fx.run.programTask);
    assert.equal(created.context, fx.run.ctx, "仅 create 的 commit 使用 run.ctx；不要求 host 内扫描 ctx 相同");
    assert.deepEqual(created.options, { ownership: { kind: "conversation", conversationId: fx.run.root.id } });
    assert.deepEqual({ jobId: created.input.jobId, agent: created.input.agent, prompt: created.input.prompt }, { jobId: spec.jobId, agent: spec.agent, prompt: spec.input });
    assert.equal(created.input.idleTimeoutMs, 2_700_000, "真实 tx.createTask 输入缺失/错误：S3 空闲预算必须是 45 分钟");
  });

  test("TEST_ONLY S3真实入口：running账与活program旧tid重挂，不另建或换号", { concurrency: false }, async (t) => {
    const fx = fixture(t, "reattach");
    const s3 = await loadEntry(t, fx);
    assertFreshInputs(fx, s3);
    const spec = s3.buildExecSpec(fx.program, []);
    const accepted = submitJob(fx.runDir, spec);
    assert.equal(accepted.ok, true, accepted.reason);
    assert.equal(accepted.reused, false);
    assert.equal(transitionJob(fx.runDir, spec.jobId, "running").ok, true);
    fx.state.tasks.push({
      id: "TEST_ONLY-old-tid", kind: "audit.program", conversationId: fx.run.root.id,
      input: { jobId: spec.jobId, agent: spec.agent, prompt: spec.input },
      state: { status: "running", checkpoint: { phase: "poll", requestId: spec.jobId, conversationId: "TEST_ONLY-old-lane" } },
    });
    assert.equal(getJob(fx.runDir, spec.jobId).status, "running");
    assert.deepEqual(getJob(fx.runDir, spec.jobId).receipts, []);
    assert.equal(fx.state.tasks[0].input.idleTimeoutMs, undefined, "旧活任务保留旧输入，不能事后补造预算");
    const result = await s3.runFlow2S3Service(fx.argv, undefined, fx.lockContext);
    assertCompleted(fx, s3, spec, result, "TEST_ONLY-old-tid");
    assert.equal(fx.state.scans.length, 2, "真实 findLiveProgramTask 与 defaultExecProgram 各扫描并找到旧任务");
    assert.equal(fx.state.creates.length, 0);
    assert.equal(fx.state.commits.some((commit) => commit.operations.includes("createTask")), false);
  });
}
