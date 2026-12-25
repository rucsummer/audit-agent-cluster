// pi-ctl：普通 Pi 主会话的薄接口 CLI（1.0.0 P1 flow-v2；方案 §6.2 操作语义的落地）
// 形态：shell 即传输（将来换 MCP 只换这层封装，任务权威不重建——方案 §6.1"只换接口封装"）；
// 权威 = control.json 租约 + jobs.jsonl 任务账（本仓单源），本文件不含任何第二任务状态。
// 纪律：全部路径锚定显式 --project-root/--run-dir，不读 process.cwd()（A01 绑定不随 cwd 改变）；
// 纯查询（status/events）走 readOnly openRun——不启 jupyter、不 resume、不派发（C01）。
// 人工边界：ask-human 只创建待办+事件，批准须人工入口确认（F03，步骤 4 在 gates 层收口）。
// 用法：node scripts/pi-ctl.mjs <bind|status|submit|result|review|ask-human|confirm-human|authorize|publish|stop|resume|events|release|amend|job-demote> [选项]
//   job-demote --job-id <任务号> --reason <人工查明的结论> [--by <操作人>]：任务记了 done 但人工查明没完成 → 降为 failed 并留痕，
//   重跑原命令时自动换号重派（failed／blocked 查明后可显式放行；历史回执不改写）。
import { openRun, dispatch } from "../src/host.mjs";
import { acquire, release, stop as leaseStop, resumeOps, heartbeat, assertCanDispatch, readLease } from "../src/control.mjs";
import { humanConfirm, assertPublishable, confirmTrustedBinding, blanketTrustedBinding } from "../src/gates.mjs"; // 1.0.0 P1：人工确认入口（F03/F04）+ 发布检查（F05）；R1：可信绑定单源
import { openTrustedHumanChannel, recordTrustedDecision } from "../src/human-authorization.mjs"; // A2：人工确认接可信授权机制
import { createHash } from "node:crypto";
import { submitJob, transitionJob, resultOf, appendEvent, readEvents, listJobs, getJob } from "../src/job-ledger.mjs";
import { demoteJob } from "../src/completion-contract.mjs"; // 完成契约 C5：done 的人工受控降级
import { createControlContext } from "../src/control-context.mjs"; // C04/C05：控制上下文+队列消费
import { consumeReadyJobs } from "../src/job-consumer.mjs";
import { mkdirSync, writeFileSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const has = (argv, k) => argv.includes(`--${k}`);

/** 可注入依赖（selftest 用假 openRun/dispatch 验证零副作用与调用序列） */
const defaultDeps = () => ({ openRun, dispatch, now: Date.now, consumeReadyJobs });

/** C05 重投语义：按真实状态给出下一步（不是"已受理"就无人处理） */
const nextStepForJob = (job) => {
  switch (job?.status) {
    case "done": return "已完成：用 pi-ctl result --job-id 查完整结果与回执（人工查明其实没完成 → pi-ctl job-demote --job-id <任务号> --reason <结论>）";
    case "failed": return `已失败（不自动重跑）：${job.failReason ?? "原因见账"}——查明后 pi-ctl job-demote --job-id <任务号> --reason <结论> 放行，重跑自动换号重派`;
    case "cancelled": return "已取消：不会被自动出队，须人工显式恢复";
    case "running": return "在飞：等原任务落定或由消费者对账（不重复派发）";
    case "blocked": return `受阻：${job.failReason ?? job.blockReason ?? "依赖未满足"}——核实修正后以 pi-ctl job-demote --job-id <任务号> --reason <结论> 明确放行`;
    case "quarantined": return `已隔离：${job.failReason ?? job.blockReason ?? "见账"}，须人工处置`;
    default: return job?.blockReason ? `排队中：${job.blockReason}` : "排队就绪：跑消费者消费，或本次 submit 显式给 --budget-ms 驱动一次";
  }
};

export async function runCtl(argv, deps = defaultDeps()) {
  const [cmd, ...rest] = argv;
  const runDir = arg(rest, "run-dir");
  const projectRoot = arg(rest, "project-root");
  const caller = arg(rest, "caller") ?? "pi-main";
  const flowVersion = arg(rest, "flow-version") ?? "flow-v2";
  const out = (obj) => JSON.stringify(obj, null, 1);

  const needRun = () => { if (!runDir) throw new Error("缺 --run-dir"); mkdirSync(runDir, { recursive: true }); };
  // 命令级前置：持有校验（bind/release 除外）——非持有者的任何操作直接拒绝（B01/B02）
  const assertHolder = () => {
    needRun();
    const lease = readLease(runDir);
    if (!lease?.holder) throw new Error("未 bind：先 pi-ctl bind 取得调度权");
    if (lease.holder !== caller) throw new Error(`调度权归 ${lease.holder}，${caller} 无权操作（须 takeover 接管）`);
    return lease;
  };
  // A01：项目根绑定一致性——显式传入的 projectRoot 必须与 bind 时登记的一致
  const checkProject = (lease) => {
    if (projectRoot && lease.identity?.projectRoot && projectRoot !== lease.identity.projectRoot) {
      throw new Error(`项目根不符：绑定时 ${lease.identity.projectRoot}，本次 ${projectRoot}（绑定不随 cwd 改变）`);
    }
  };

  switch (cmd) {
    case "bind": {
      needRun();
      const r = acquire(runDir, caller, { caller, flowVersion, projectRoot: projectRoot ?? process.cwd() }, {
        takeover: has(rest, "takeover"),
      });
      if (!r.ok) throw new Error(r.reason);
      return out({ bound: true, holder: r.lease.holder, generation: r.lease.generation, identity: r.lease.identity });
    }
    case "release": {
      needRun();
      const r = release(runDir, caller);
      if (!r.ok) throw new Error(r.reason);
      return out({ released: true, by: caller });
    }
    case "stop": {
      const lease = assertHolder(); checkProject(lease);
      const r = leaseStop(runDir, caller, arg(rest, "reason") ?? "用户明确停止");
      if (!r.ok) throw new Error(r.reason);
      appendEvent(runDir, { eventId: `stop-${r.lease.generation}-${deps.now()}`, type: "stopped", jobId: null });
      return out({ stopped: true, generation: r.lease.generation, reason: r.lease.stopReason });
    }
    case "resume": {
      const lease = assertHolder(); checkProject(lease);
      const r = resumeOps(runDir, caller);
      if (!r.ok) throw new Error(r.reason);
      appendEvent(runDir, { eventId: `resume-${r.lease.generation}-${deps.now()}`, type: "resumed", jobId: null });
      return out({ resumed: true, generation: r.lease.generation });
    }
    case "status": {
      const lease = assertHolder(); checkProject(lease);
      heartbeat(runDir, caller);
      // C01：readOnly 打开——selftest 用假 openRun 断言 resume/jupyter 零调用
      const run = await deps.openRun(runDir, { readOnly: true });
      try {
        const ins = await run.harness.inspect(run.ctx);
        return out({
          holder: lease.holder, generation: lease.generation, stopped: !!lease.stopped,
          inFlight: ins.tasks.map((t) => ({ id: t.record.id, kind: t.record.kind, state: t.state.kind })),
          jobs: listJobs(runDir).reduce((m, j) => ((m[j.status] = (m[j.status] ?? 0) + 1), m), {}),
        });
      } finally { await run.close(); }
    }
    case "events": {
      const lease = assertHolder(); checkProject(lease);
      return out({ events: readEvents(runDir, { afterPos: Number(arg(rest, "after") ?? 0) }) });
    }
    case "submit": {
      const lease = assertHolder(); checkProject(lease);
      const gate = assertCanDispatch(runDir, caller);
      if (!gate.ok) throw new Error(gate.reason); // G05/B02：停止态/旧代拒派
      const spec = {
        jobId: arg(rest, "job-id"), agent: arg(rest, "agent"), action: arg(rest, "action") ?? null,
        input: arg(rest, "input") ?? "", inputKey: arg(rest, "input-key"), inputVersion: arg(rest, "input-version") != null ? Number(arg(rest, "input-version")) : undefined,
        outputClaim: arg(rest, "output"), deps: (arg(rest, "deps") ?? "").split(",").filter(Boolean),
        acceptance: (arg(rest, "acceptance") ?? "").split(",").filter(Boolean),
        budget: arg(rest, "budget") != null ? Number(arg(rest, "budget")) : undefined,
        maxConcurrent: arg(rest, "max-concurrent") != null ? Number(arg(rest, "max-concurrent")) : undefined,
        generation: lease.generation,
      };
      if (!spec.jobId || !spec.agent) throw new Error("submit 须 --job-id 与 --agent");
      const accepted = submitJob(runDir, spec, { operationId: arg(rest, "operation-id") });
      if (!accepted.ok) { const e = new Error(accepted.reason); e.code = "REJECTED"; throw e; }
      if (accepted.reused) { // C03 同号同参 + C05 重投语义：返回真实状态与下一步，必要时驱动消费者一次
        const cur = getJob(runDir, spec.jobId) ?? accepted.job;
        let consume;
        const budgetMs = arg(rest, "budget-ms");
        const depsDone = (cur.deps ?? []).every((d) => getJob(runDir, d)?.status === "done");
        if (deps.consumeReadyJobs && budgetMs != null && ["received", "queued"].includes(cur.status) && depsDone) {
          const driveRun = await deps.openRun(runDir, { cwd: projectRoot ?? readLease(runDir)?.identity?.projectRoot });
          try {
            driveRun.control = { holder: caller, generation: lease.generation };
            const controlContext = createControlContext({ runDir, projectRoot: projectRoot ?? lease.identity?.projectRoot, trustedCaller: caller });
            consume = await deps.consumeReadyJobs({ run: driveRun, runDir, controlContext, dispatch: deps.dispatch, runBudget: { maxMs: Number(budgetMs) } });
          } finally { await driveRun.close(); }
        }
        const after = getJob(runDir, spec.jobId) ?? cur;
        return out({ reused: true, jobId: spec.jobId, status: after.status, blockReason: after.blockReason, nextStep: nextStepForJob(after), ...(consume ? { consume } : {}) });
      }
      if (accepted.job.status === "queued" || accepted.job.status === "blocked") {
        appendEvent(runDir, { eventId: `queued-${spec.jobId}-${deps.now()}`, type: "job_queued", jobId: spec.jobId, data: { reason: accepted.job.blockReason } });
        return out({ queued: true, jobId: spec.jobId, reason: accepted.job.blockReason, nextStep: nextStepForJob(accepted.job) });
      }
      // C02：已落账，现在才派发
      const run = await deps.openRun(runDir, { cwd: projectRoot ?? readLease(runDir)?.identity?.projectRoot });
      try {
        run.control = { holder: caller, generation: lease.generation }; // dispatch 前置断言接线
        transitionJob(runDir, spec.jobId, "running");
        const settled = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId, timeoutMs: accepted.job.budget });
        const okDone = settled.status === "done";
        transitionJob(runDir, spec.jobId, okDone ? "done" : "failed", {
          reason: settled.reason,
          receipt: { gate: "dispatch", status: settled.status, conversationId: settled.conversationId, answerEntryId: settled.answer },
        });
        appendEvent(runDir, { eventId: `done-${spec.jobId}-${deps.now()}`, type: okDone ? "job_done" : "job_failed", jobId: spec.jobId, data: { status: settled.status } });
        return out({ jobId: spec.jobId, status: okDone ? "done" : "failed", reason: settled.reason });
      } finally { await run.close(); }
    }
    case "result": {
      const lease = assertHolder(); checkProject(lease);
      const jobId = arg(rest, "job-id") ?? rest[0];
      const r = resultOf(runDir, jobId);
      if (!r) throw new Error(`未知 jobId=${jobId}`);
      return out(r); // C04：完整回执入口
    }
    case "review": { // 发起独立复核：派 verifier 检查材料对象+版本（方案 §6.2"发起复核"）
      const target = arg(rest, "target"), version = arg(rest, "version");
      if (!target) throw new Error("review 须 --target <材料对象>");
      return runCtl(["submit", "--run-dir", runDir, "--caller", caller, "--job-id", arg(rest, "job-id") ?? `review-${deps.now()}`,
        "--agent", "verifier", "--action", "review", "--input", `复核对象：${target}（版本 ${version ?? "当前"}）；回执须含 checked/unchecked 与逐项结论`,
        ...(projectRoot ? ["--project-root", projectRoot] : []), ...(has(rest, "operation-id") ? ["--operation-id", arg(rest, "operation-id")] : [])], deps);
    }
    case "confirm-human": { // F03 唯一人工通道：操作员显式确认（agent/模型路径写不出 channel:"human"）
      const lease = assertHolder(); checkProject(lease);
      const stage = arg(rest, "stage"), g = arg(rest, "g");
      const matter = arg(rest, "matter"), materialVersion = arg(rest, "material-version");
      const approver = arg(rest, "approver") ?? "operator";
      // A2：人工确认接可信授权机制——操作员终端须显式声明 AUDIT2_HUMAN_CHANNEL=local-cli
      // （agent 宿主进程及其派生子进程不携带该声明，伪造 human 对象在记录侧被拒）；
      // 可信决定绑定 动作×对象(段|门|事项)×批次指纹，decisionId 随确认账留痕供 checkpointCleared 核验。
      // A2/R1：人工确认接可信授权机制——操作员终端须显式声明 AUDIT2_HUMAN_CHANNEL=local-cli；
      // 绑定口径与消费侧同源（confirmTrustedBinding），G6 可携结构化 bindings（--report-revision/--g5-decision）。
      const bindings = {};
      if (arg(rest, "report-revision")) bindings.reportRevision = arg(rest, "report-revision");
      if (arg(rest, "g5-decision")) bindings.g5Decision = arg(rest, "g5-decision");
      const hasBindings = Object.keys(bindings).length > 0;
      const channel = openTrustedHumanChannel({ mode: "local-cli", actor: approver }); // 无终端声明抛 HUMAN_CHANNEL_UNAVAILABLE，不退回默认批准
      const binding = confirmTrustedBinding({ stage, g, matter, materialVersion, bindings: hasBindings ? bindings : undefined });
      const trusted = recordTrustedDecision({
        runDir, action: binding.action, target: binding.target, proposalHash: binding.proposalHash,
        decision: "approved",
        humanContext: channel.context({ evidence: `pi-ctl confirm-human ${stage ?? g}｜${matter ?? ""}`.slice(0, 200) }),
      });
      const rec = humanConfirm(runDir, {
        stage, g, matter, approver, materialVersion, text: arg(rest, "text"), trustedRef: trusted.decisionId,
        ...(hasBindings ? { bindings } : {}),
      });
      appendEvent(runDir, { eventId: `human-${rec.d}`, type: "human_confirmed", jobId: null, data: { d: rec.d, stage: rec.stage, trustedRef: trusted.decisionId } });
      return out({ confirmed: rec.d, channel: "human", trustedRef: trusted.decisionId });
    }
    case "authorize": { // F04 测试运行面：scoped blanket 人工授权（人显式输入，带范围与过期）
      const lease = assertHolder(); checkProject(lease);
      const scope = (arg(rest, "scope") ?? "").split(",").filter(Boolean);
      if (!scope.length) throw new Error("authorize 须 --scope G4,G5,...");
      // R1：authorize 与 confirm-human 同等可信通道——无终端声明不得落 blanket 授权（生产旁路封死）
      const approver = arg(rest, "approver") ?? "operator";
      const expiresAt = arg(rest, "expires");
      const channel = openTrustedHumanChannel({ mode: "local-cli", actor: approver });
      const binding = blanketTrustedBinding({ scope, expiresAt });
      const trusted = recordTrustedDecision({
        runDir, action: binding.action, target: binding.target, proposalHash: binding.proposalHash,
        decision: "approved",
        humanContext: channel.context({ evidence: `pi-ctl authorize scope=${scope.join(",")}`.slice(0, 200) }),
      });
      const rec = humanConfirm(runDir, {
        stage: "authorization", g: scope[0], type: "blanket", scope,
        approver, expiresAt, text: arg(rest, "text") ?? "测试运行 scoped 授权",
        trustedRef: trusted.decisionId,
      });
      appendEvent(runDir, { eventId: `authz-${rec.d}`, type: "blanket_authorized", jobId: null, data: { d: rec.d, scope } });
      return out({ authorized: rec.d, scope, expiresAt: rec.expiresAt ?? "长期" });
    }
    case "publish": { // F05：发布（送审候选/正式材料）前断言——阻断缺陷/停止态/旧代次拒绝
      const lease = assertHolder(); checkProject(lease);
      const check = assertPublishable({ runDir, outputClaim: arg(rest, "output"), generation: lease.generation });
      if (!check.ok) { const e = new Error(check.reason); e.code = "REJECTED"; throw e; }
      appendEvent(runDir, { eventId: `pub-${arg(rest, "output") ?? "all"}-${deps.now()}`, type: "published", jobId: null, data: { output: arg(rest, "output") ?? null, generation: lease.generation } });
      return out({ published: true, output: arg(rest, "output") ?? null, generation: lease.generation });
    }
    case "ask-human": { // F03：只创建待办，人工确认走 gates 人工通道（步骤 4），模型不能自签
      const lease = assertHolder(); checkProject(lease);
      const matter = arg(rest, "matter"), id = arg(rest, "id") ?? `HUMAN-${deps.now()}`;
      if (!matter) throw new Error("ask-human 须 --matter");
      const dir = join(runDir, "待办");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${id}.md`),
        `# 待人工决定 ${id}\n\n- 事项：${matter}\n- 问题/包版本：${arg(rest, "version") ?? "未指定"}\n- 选项：${arg(rest, "options") ?? "未指定"}\n- 证据：${arg(rest, "evidence") ?? "见任务链"}\n- 创建：${caller} @ ${new Date(deps.now()).toISOString()}\n\n> 人工确认入口：pi-ctl confirm-human（步骤 4 落地，须经人工通道）\n`, "utf-8");
      appendEvent(runDir, { eventId: `ask-${id}-${deps.now()}`, type: "human_needed", jobId: id, data: { matter } });
      return out({ created: id, note: "仅创建待办；批准须人工通道确认" });
    }
    case "amend": { // B4-①（2026-11-19）：S3 已入账结论的人工改判通道——账+快照原子改判
      const lease = assertHolder(); checkProject(lease);
      const checkId = arg(rest, "check-id"), to = arg(rest, "to"), reason = arg(rest, "reason");
      if (!checkId || !to || !reason) throw new Error("amend 须 --check-id <核查单号> --to <suspect|confirmed|refuted|insufficient|finding> --reason <改判理由>");
      const programId = arg(rest, "program") ?? checkId.match(/^(P\d+)/)?.[1];
      if (!programId) throw new Error("amend 须 --program <程序号>（或 checkId 以 P 编号起首自动推）");
      const { readChecks, validateCheck, appendCheck, writeHumanFiles, CONCLUSIONS } = await import("./flow2-s3.mjs");
      if (!CONCLUSIONS.includes(to)) throw new Error(`非法结论 ${to}（只接受 ${CONCLUSIONS.join("/")}）`);
      const key = `${programId}|${checkId}`;
      const prev = readChecks(runDir).get(key);
      if (!prev) throw new Error(`账内无 ${key}`);
      if (prev.conclusion === to) return out({ reused: true, key, conclusion: to, note: "同结论重复改判=幂等" });
      const rec = {
        ...prev, conclusion: to,
        at: new Date(deps.now()).toISOString(), jobId: `pi-ctl:amend:${deps.now()}`,
        supersedes: { conclusion: prev.conclusion, jobId: prev.jobId, at: prev.at },
        note: `${prev.note ? prev.note + "；" : ""}【amend 人工改判 ${prev.conclusion}→${to}：${reason}】`,
      };
      if (to === "insufficient") { const gap = arg(rest, "gap"); if (!gap) throw new Error("改判 insufficient 须 --gap（缺什么/找谁要）"); rec.gap = gap; }
      if (to === "refuted") {
        rec.exclusion = arg(rest, "exclusion") ?? rec.exclusion; rec.searchScope = arg(rest, "search-scope") ?? rec.searchScope;
        if (!rec.exclusion || !rec.searchScope) throw new Error("改判 refuted 须 --exclusion 与 --search-scope（或账内已有）");
      }
      // 升档 confirmed/finding 补齐：s3-checks 账不持久 trail/detailTables（在素材包 manifest），
      // 改判升级前先回素材包取（2026-11-20 p6 实案：降档后再升档撞「缺 trail」假 FAIL）。
      if ((to === "confirmed" || to === "finding") && (!(rec.trail ?? []).length || !(rec.detailTables ?? []).length)) {
        const manPath = join(projectRoot, "materials", `ISS-${String(checkId).replace(/[^\w-]/g, "")}`, "manifest.json");
        if (existsSync(manPath)) {
          try {
            const man = JSON.parse(readFileSync(manPath, "utf-8"));
            if (!(rec.trail ?? []).length && (man.trail ?? []).length) rec.trail = man.trail;
            if (!(rec.detailTables ?? []).length && (man.details ?? []).length) rec.detailTables = man.details;
            if (!String(rec.facts ?? "").trim() && String(man.facts ?? "").trim()) rec.facts = man.facts;
            if (!(rec.evidence ?? []).length && (man.evidence ?? []).length) rec.evidence = man.evidence;
            rec.note = `${rec.note ?? ""}【成套字段自素材包 manifest 回填】`;
          } catch { /* 读不动不补，闸照样拦 */ }
        }
      }
      const v = validateCheck(programId, rec);
      if (!v.ok) throw new Error(`改判后过不了机读闸：${v.reason}`);
      appendCheck(runDir, rec, "supersede");
      // 快照同步（内容一致面：快照是 lane 原始回执存档，改判后结论同步+留痕；找不到快照不阻断——账为准）
      let snapPatched = null;
      const snapDir = join(runDir, "flow2-s3-snaps");
      try {
        for (const f of readdirSync(snapDir).filter((x) => x.startsWith("exec-") && x.endsWith(".json"))) {
          const p = join(snapDir, f);
          const raw = readFileSync(p, "utf-8");
          if (!raw.includes(checkId)) continue;
          const lines = raw.split("\n");
          const idx = lines.findLastIndex((l) => l.trim().startsWith("{"));
          if (idx < 0) continue;
          let doc;
          try { doc = JSON.parse(lines[idx].trim()); } catch { continue; }
          const hit = (doc.checks ?? []).find((c) => c.checkId === checkId);
          if (!hit) continue;
          hit.conclusion = to;
          hit.logic = `${hit.logic ?? ""}【amend 人工改判→${to}：${reason}】`;
          lines[idx] = JSON.stringify(doc);
          writeFileSync(p + ".bak-amend", raw, "utf-8"); // 改前备份
          writeFileSync(p, lines.join("\n"), "utf-8");
          snapPatched = p;
          break;
        }
      } catch (e) { appendEvent(runDir, { eventId: `amend-snapsync-warn-${deps.now()}`, type: "amend_snapshot_warn", jobId: null, data: { checkId, error: String(e.message ?? e) } }); }
      const warnings = [];
      if (prev.issueId) warnings.push(`该条已入册问题包 ${prev.packageId ?? ""}/${prev.issueId}——包不自动撤销，须人工核对（S4/底稿引用一致性）`);
      writeHumanFiles(projectRoot, [...readChecks(runDir).values()]);
      const { whenXlsxIdle } = await import("../src/deliverables.mjs");
      await whenXlsxIdle(join(projectRoot, "analysis", "疑点清单.xlsx")); await whenXlsxIdle(join(projectRoot, "analysis", "核查清单.xlsx"));
      appendEvent(runDir, { eventId: `amend-${checkId}-${deps.now()}`, type: "check_amended", jobId: null, data: { key, from: prev.conclusion, to, reason, snapPatched } });
      return out({ amended: key, from: prev.conclusion, to, snapshot: snapPatched ?? "（未找到含该号的快照，仅账改判）", warnings });
    }
    case "job-demote": { // 完成契约 C5：人工处置口。done → 人工查明"记了 done 但其实没完成"→ 降 failed 留痕；
      // failed → 人工查明后放行（S5 FM-09：失败不自动重跑，须显式干预——此口即干预）。两者都落 supersede 痕，重跑自动换号重派。
      const lease = assertHolder(); checkProject(lease);
      const jobId = arg(rest, "job-id"), reason = arg(rest, "reason");
      if (!jobId || !String(reason ?? "").trim()) throw new Error("job-demote 须 --job-id <任务号> --reason <人工查明的结论> [--by <操作人>]");
      const r = demoteJob(runDir, jobId, { reason, by: arg(rest, "by"), now: deps.now() });
      if (!r.ok) throw Object.assign(new Error(r.reason), { code: r.code });
      if (!r.reused) {
        appendEvent(runDir, { eventId: `job-demote-${jobId}-${deps.now()}`, type: "job_demoted", jobId, data: { redispatchAs: r.redispatchAs, reason: String(reason).trim(), by: arg(rest, "by") ?? "人工" } });
      }
      return out({ ok: true, jobId, ...r, next: `重跑原命令：恢复受理自动改派 ${r.redispatchAs}（原回执保留在账作历史）` });
    }
    default:
      throw new Error(`未知命令 ${cmd}（可用: bind/status/submit/result/review/ask-human/confirm-human/authorize/publish/stop/resume/events/release/amend/job-demote）`);
  }
}

// CLI 薄封装：仅在被直接执行时跑（被 selftest import 时不触发）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCtl(process.argv.slice(2)).then((s) => { console.log(s); }).catch((e) => {
    console.error(`[pi-ctl] ${e.code === "REJECTED" ? "拒绝" : "错误"}：${e.message}`);
    process.exit(e.code === "REJECTED" ? 3 : 1);
  });
}
