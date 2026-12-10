// 门禁层：机器闸 fail-closed 链 + 人工门禁人审 + D-xx 豁免裁决（首写生效）
// 纪律：机器闸 FAIL 即停线；豁免只走 D-xx 裁决 memo，不复辟「闸红灯照跑」；
// 人工门禁人审位置不变，host 不代替人批准，decision 绑定 materialsVersion
import { spawn } from "node:child_process";
import { readFileSync, existsSync, appendFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { RunLedger } from "./host.mjs";
import { readLease } from "./control.mjs"; // 1.0.0 P1 flow-v2：流程版本从控制权租约身份读取（F03/F04 判定依据）
import { listJobs } from "./job-ledger.mjs"; // 1.0.0 P1：发布检查读执行态任务账（F05），不读业务台账
import { requireTrustedDecision, hashAuthorizationTarget } from "./human-authorization.mjs"; // A2：人工确认可信引用核验（伪造/错绑不计入清账）

const sha = (s) => createHash("sha256").update(s).digest("hex");

/** 段级机器闸：每条 = { name, cmd, cwd? }；任一非零退出即 FAIL（fail-closed）。
 *  不并入 py-spawn.mjs 共享件：本函数是任意 cmd 通用闸（node/py 皆可）、不捕获输出、有 spawn 同步抛错
 *  兜底，与共享件（python 专用 + 捕获 stdout/stderr）语义差距大，硬并会改变行为。 */
export async function runMachineGates(run, stage, gates) {
  const results = [];
  for (const g of gates) {
    const code = await new Promise((resolve) => {
      // 显式 utf-8：外部 Python 工具在 Windows GBK 下有前科
      // node 一律用 process.execPath：宿主若从 Git Bash 启动，PATH 是 /c/... 风格，
      // spawn("node") 会 ENOENT 且 gates 把它当 exit 1——r3 批1八闸全灭实案（2026-10-12）
      const argv0 = g.cmd[0] === "node" ? process.execPath : g.cmd[0];
      // spawn 同步抛错兜底（errno -4094 UNKNOWN，Windows 杀软/锁瞬断实案 2026-10-17）：
      // 同步 throw 不触发异步 error 事件，不兜会直接崩宿主进程；语义不变——起不来 = 该闸 fail-closed 记 1
      let p;
      try {
        p = spawn(argv0, g.cmd.slice(1), { cwd: g.cwd ?? run.cwd, encoding: "utf-8", shell: false });
      }
      catch {
        resolve(1);
        return;
      }
      p.on("close", (c) => resolve(c ?? 1));
      p.on("error", () => resolve(1));
    });
    results.push({ gate: g.name, stage, exitCode: code, pass: code === 0, at: new Date().toISOString() });
  }
  await run.root.commit(async (tx) => {
    (await tx.doc(RunLedger, run.root.id)).receipts.push(...results);
  }, run.ctx);
  return results;
}

/** 账本行读取（M12：历史上账本分落 <runDir>/ 与项目根两处；写已单源 runDir，查须跨位置防重号） */
function ledgerLines(dir) {
  const file = join(dir, "盲测_decisions.jsonl");
  return existsSync(file) ? readFileSync(file, "utf-8").trim().split(/\r?\n/).filter(Boolean) : [];
}

/** D-xx 裁决账本：<runDir>/盲测_decisions.jsonl，sha 链 + 首写生效（同 D 编号第二次写入即拒绝）。
 *  opts.alsoCheck：额外目录列表——写入前对这些位置的同名账本也做重号检查（评审 M12：
 *  唯一写位置 = runDir，但旧轮次曾有项目根账本，查重必须跨位置，否则换位置可绕过首写生效） */
export function decide(runDir, { d, stage, text, ...rest }, { alsoCheck = [] } = {}) {
  const file = join(runDir, "盲测_decisions.jsonl");
  const lines = ledgerLines(runDir);
  const otherHit = alsoCheck.filter((dir) => dir !== runDir).some((dir) => ledgerLines(dir).some((l) => JSON.parse(l).d === d));
  if (lines.some((l) => JSON.parse(l).d === d) || otherHit) throw new Error(`裁决 ${d} 已存在（首写生效，拒绝覆盖）`);
  const prev = lines.length ? sha(lines[lines.length - 1]) : "GENESIS";
  const rec = { d, stage, text, at: new Date().toISOString(), prev, ...rest };
  appendFileSync(file, JSON.stringify(rec) + "\n", "utf-8");
  return rec;
}

export function listDecisions(runDir, { alsoCheck = [] } = {}) {
  const seen = new Set();
  const out = [];
  for (const dir of [runDir, ...alsoCheck.filter((d) => d !== runDir)]) {
    for (const l of ledgerLines(dir)) {
      const rec = JSON.parse(l);
      if (seen.has(rec.d)) continue; // 跨位置重号去重：runDir 优先（唯一写位置）
      seen.add(rec.d);
      out.push(rec);
    }
  }
  return out;
}

/** 闸被拦时的豁免查询：存在覆盖该 stage+gate 的 D-xx 裁决才放行 */
export function findExemption(runDir, stage, gateName, opts = {}) {
  return listDecisions(runDir, opts).find((r) => r.stage === stage && (r.gate === gateName || r.gate === "*"));
}

/**
 * 人审门禁（人工门禁宿主侧实现）。
 * 批准必须给明确原文 + 绑定 materialsVersion；落两处证据：decisions 账本 + RunLedger。
 * opts.auto：盲测默认自裁授权文件存在时，以文件原文为审批意见（「盲测裁决_G1默认」机制）
 */
export async function humanGate(run, { g, stage, materialsVersion, approveText, auto = false }) {
  if (!approveText && !auto) throw new Error(`${g} 无审批原文，不放行（继续≠批准）`);
  let text = approveText;
  if (auto) {
    // 1.0.0 P1 F04：flow-v2 禁用盲测默认自裁——自裁授权只在 flow-v1 有效；
    // flow-v2 的测试运行须先经人工通道落 blanket 授权（pi-ctl authorize，人显式输入）。
    const runDir = runDirOf(run);
    if (detectFlow(runDir) === "flow-v2") {
      const blanket = findBlanketAuthorization(runDir, g);
      if (!blanket) throw new Error(`${g} flow-v2 禁用盲测默认自裁（F04）：无反馈/默认文件不构成批准；请经人工入口确认（pi-ctl confirm-human）或为测试运行落 scoped 授权（pi-ctl authorize --scope ${g}）`);
      text = `[flow-v2 blanket 授权 ${blanket.d}] ${approveText ?? ""}`;
    } else {
      const authFile = [join(runDir, "盲测裁决_G1默认.md"), join(run.cwd ?? runDir, "盲测裁决_G1默认.md")]
        .find((f) => existsSync(f));
      if (!authFile) throw new Error(`${g} 自裁授权文件缺失（runDir 与项目根均未见 盲测裁决_G1默认.md）`);
      text = `[盲测默认自裁] ${readFileSync(authFile, "utf-8").slice(0, 200)}`;
    }
  }
  if (!text?.trim()) throw new Error(`${g} 审批原文为空，不放行`);
  const rec = decide(runDirOf(run), { d: `${g}-${sha(text + materialsVersion).slice(0, 8).toUpperCase()}`, stage, text: `${g} 批准｜materials=${materialsVersion}｜${text.trim()}`, channel: auto ? "model" : "human" }, { alsoCheck: run.cwd ? [run.cwd] : [] });
  await run.root.commit(async (tx) => {
    (await tx.doc(RunLedger, run.root.id)).receipts.push({ gate: g, stage, materialsVersion, decision: rec.d, at: new Date().toISOString() });
  }, run.ctx);
  return rec;
}

/** 旁路强制落账（评审 H1 修复）：--skip-* 类旁路发生时必须留两道痕——
 *  decisions 账（D-xx 首写生效，重跑幂等 catch 已存在）+ RunLedger receipt。
 *  落账失败即抛错：旁路不许零留痕过闸。 */
export async function bookBypass(run, { d, stage, gate, text }) {
  try {
    decide(runDirOf(run), { d, stage, gate, text }, { alsoCheck: run.cwd ? [run.cwd] : [] });
  } catch (e) {
    if (!/已存在/.test(String(e.message))) throw e; // 重跑幂等：账已落过
  }
  await run.root.commit(async (tx) => {
    (await tx.doc(RunLedger, run.root.id)).receipts.push({ gate, stage, decision: d, mode: "bypass", at: new Date().toISOString() });
  }, run.ctx);
  return d;
}

/** D-xx 豁免放行的 RunLedger receipt（findExemption 命中后调用；decisions 账由豁免写入方负责，这里补运行留痕） */
export async function receiptExemption(run, { stage, gate, d }) {
  await run.root.commit(async (tx) => {
    (await tx.doc(RunLedger, run.root.id)).receipts.push({ gate, stage, decision: d, mode: "exempted", at: new Date().toISOString() });
  }, run.ctx);
}

// ── handoff.jsonl 接进闸链（复评 #1 P0）——contact_supervisor 是 agent 唯一上行通道，
// 此前写了无人消费（死信，HITL 语义空转）。段出口检查：自上次检查以来的新移交条目显式落 RunLedger
// receipt 并返回待清清单；未清移交跨段仍然挂着（下一段检查继续 warn+落 receipt），清账前不消失。
// 人介入三档：默认档不阻断但全程留痕；--manual 档 blocked=true 作为停等理由
// （runner 据以 exit 0 停等，不做交互式 stdin 阻塞——runner 无头跑）。
// 清账动作（显式、非交互）：人在 runs/<run>/feedback/ 落 handoff-clearance.json（{"clearedAt":"<ISO8601>"}），
// at <= clearedAt 的条目视为已清；落 clearance 本身也落一条 receipt（谁清的、清到哪）。
const handoffFile = (run) => join(runDirOf(run), "feedback", "handoff.jsonl");
const handoffOffsetFile = (run) => join(runDirOf(run), "feedback", ".handoff-offset"); // 已检查到的行数断点（重跑/跨段幂等）
const handoffClearanceFile = (run) => join(runDirOf(run), "feedback", "handoff-clearance.json");

/** 读 clearance 文件的 clearedAt（无文件/坏 JSON → null） */
function handoffClearedAt(run) {
  const f = handoffClearanceFile(run);
  if (!existsSync(f)) return null;
  try { return JSON.parse(readFileSync(f, "utf-8"))?.clearedAt ?? null; }
  catch { return null; } // 坏文件按无 clearance 处理（fail-closed：不清账）
}

/**
 * 段出口 handoff 检查。opts: { stage, manual }
 * 返回 { newCount, pending, blocked }——newCount=本次新见条目数（offset 断点，重复检查不重复计）；
 * pending=未清移交全集（跨段持续可见）；blocked = manual 且 pending 非空（runner 停等）。
 */
export async function checkHandoffs(run, { stage, manual = false } = {}) {
  const file = handoffFile(run);
  mkdirSync(dirname(file), { recursive: true }); // 零移交时段出口也要写 offset 断点，feedback/ 目录可能尚不存在（pilot-run-r3 实跑 ENOENT）
  const lines = existsSync(file) ? readFileSync(file, "utf-8").split(/\r?\n/).filter(Boolean) : [];
  let offset = 0;
  if (existsSync(handoffOffsetFile(run))) offset = Number(readFileSync(handoffOffsetFile(run), "utf-8")) || 0;
  if (lines.length < offset) offset = 0; // 文件被截断/换写 → 断点作废从头计
  writeFileSync(handoffOffsetFile(run), String(lines.length), "utf-8");
  const fresh = lines.slice(offset).map((l) => {
    try { return JSON.parse(l); } catch { return { at: "", agent: "unknown", reason: l.slice(0, 120), parseError: true }; }
  });
  const clearedAt = handoffClearedAt(run);
  const uncleared = lines.map((l) => {
    try { return JSON.parse(l); } catch { return { at: "", agent: "unknown", reason: l.slice(0, 120), parseError: true }; }
  }).filter((e) => !(clearedAt && e.at && e.at <= clearedAt));
  const receipts = [];
  if (fresh.length) {
    receipts.push({ gate: "handoff", stage, newHandoffs: fresh.length, at: new Date().toISOString(),
      agents: [...new Set(fresh.map((e) => e.agent ?? "?"))].join("/") });
  }
  const pendingAgents = [...new Set(uncleared.map((e) => e.agent ?? "?"))].join("/");
  if (uncleared.length) {
    receipts.push({ gate: "handoff", stage, pendingHandoffs: uncleared.length,
      oldest: uncleared[0]?.at ?? "", agents: pendingAgents,
      note: "未清移交：清账=feedback/handoff-clearance.json 落 {\"clearedAt\":\"<ISO8601>\"} 后重跑", at: new Date().toISOString() });
  }
  if (receipts.length) {
    await run.root.commit(async (tx) => {
      (await tx.doc(RunLedger, run.root.id)).receipts.push(...receipts);
    }, run.ctx);
  }
  if (uncleared.length) {
    console.log(`\n[待处理移交·${stage}] 有 ${uncleared.length} 条 agent 移交的事项还没人处理（最早 ${uncleared[0]?.at || "时间不明"}，来自 ${pendingAgents}）——逐条见 ${file}；处理完在 ${handoffClearanceFile(run)} 写 {"clearedAt":"<处理到的时间>"} 清账；清账前每次过段都会再提醒。`);
  }
  return { newCount: fresh.length, pending: uncleared, blocked: manual && uncleared.length > 0 };
}

const runDirOf = (run) => run.runDir;

// ── 1.0.0 P1 flow-v2 人工确认边界（F03/F04/F05）────────────────────────────
/** 运行流程版本：以控制权租约登记为准（pi-ctl bind 时写入），无租约/旧轮次 = flow-v1。
 *  flow-v1 保留既有盲测默认口径（用户常驻指令）；flow-v2 启用人工通道确认（F04）。 */
export function detectFlow(runDir) {
  return readLease(runDir)?.identity?.flowVersion ?? "flow-v1";
}

/** 人工确认入口（唯一人工通道）：操作员经 pi-ctl confirm-human/authorize 显式落账——
 *  channel:"human" 是本层对"人真的确认过"的机器可验表达；agent/模型路径落账一律 channel:"model"，
 *  二者在 checkpointCleared strict 判定里严格分流（F03：模型构造 approveText≠批准）。 */
/** R1：可信绑定单源——记录侧（pi-ctl/合成夹具）与消费侧（verifyDecisionTrustedRef）必须用同一实现，
 *  禁止各算各的。confirm 绑 动作×(段|门|事项)×(事项|材料版本|结构化 bindings)；blanket 绑 动作×范围×(范围|过期)。 */
export function confirmTrustedBinding({ stage, g, matter, materialVersion, bindings } = {}) {
  const st = stage ?? g ?? "";
  const sortedBindings = bindings && typeof bindings === "object"
    ? JSON.stringify(Object.fromEntries(Object.entries(bindings).sort(([a], [b]) => (a < b ? -1 : 1))))
    : "";
  return {
    action: `gate-confirm:${g ?? stage ?? ""}`,
    target: `${st}|${g ?? ""}|${matter ?? ""}`,
    proposalHash: sha(`${matter ?? ""}|${materialVersion ?? ""}${sortedBindings ? `|${sortedBindings}` : ""}`),
  };
}
export function blanketTrustedBinding({ scope, expiresAt } = {}) {
  const sc = (scope ?? []).join(",");
  return { action: "gate-authorize", target: sc, proposalHash: sha(`${sc}|${expiresAt ?? ""}`) };
}

export function humanConfirm(runDir, { stage, g, matter, approver, materialVersion, text, type = "confirm", scope, expiresAt, trustedRef, bindings }, { alsoCheck = [] } = {}) {
  const flowVersion = "flow-v2";
  // R1：缺可信凭据的人工确认在记录侧即拒绝（fail-closed）——不以兼容旧账为由放行；
  // 旧账保留历史，但消费侧 verifyDecisionTrustedRef 同样不认（不补造引用、不迁移新材料）。
  if (!trustedRef) throw Object.assign(new Error("人工确认缺可信授权引用（trustedRef）——须经操作员可信通道（pi-ctl confirm-human/authorize）或显式合成测试通道落账"), { code: "TRUSTED_REF_REQUIRED" });
  const binding = type === "blanket"
    ? blanketTrustedBinding({ scope, expiresAt })
    : confirmTrustedBinding({ stage, g, matter, materialVersion, bindings });
  const v = requireTrustedDecision({ runDir, authorizationRef: { decisionId: trustedRef }, action: binding.action, targetHash: hashAuthorizationTarget(binding.target), proposalHash: binding.proposalHash });
  if (!v.ok) throw Object.assign(new Error(`可信授权核验不过（${v.code}）：${v.reason}`), { code: v.code });
  const body = type === "blanket"
    ? `blanket 授权｜scope=${(scope ?? []).join("/")}｜expires=${expiresAt ?? "长期"}｜${text ?? ""}`
    : `${g ?? stage} 人工确认通过｜matter=${matter ?? ""}｜materials=${materialVersion ?? ""}｜${text ?? ""}`;
  const d = `H-${sha(body + approver + Date.now()).slice(0, 8).toUpperCase()}`;
  return decide(runDir, { d, stage: stage ?? g, gate: g, text: body, channel: "human", flowVersion, type, approver, matter, materialVersion, scope, expiresAt, trustedRef, ...(bindings ? { bindings } : {}) }, { alsoCheck });
}

/** blanket 授权查询：覆盖指定 gate、未过期、human 通道的授权记录（F04：测试运行的显式人工授权面） */
export function findBlanketAuthorization(runDir, g, { now = Date.now() } = {}) {
  return listDecisions(runDir).find((r) =>
    r.channel === "human" && r.type === "blanket" && (r.scope ?? []).includes(g) &&
    (!r.expiresAt || new Date(r.expiresAt).getTime() > now) &&
    verifyDecisionTrustedRef(runDir, r)); // R1：blanket 同样须可信凭据（未经可信通道的批量授权不算）
}

/** F05 发布侧检查：送审候选/正式材料发布前断言——
 *  ① 控制权未停止（G05）；② 目标输出的执行态任务无 blocked/quarantined（阻断缺陷不发布质量通过）。
 *  业务事实缺陷由业务台账与复核链管，本检查只管运行/验收态（G07 两权威分离）。 */
export function assertPublishable({ runDir, outputClaim, generation, now = Date.now() } = {}) {
  const lease = readLease(runDir);
  if (lease?.stopped) return { ok: false, reason: `已停止：${lease.stopReason ?? "未说明"}（停止态不发布）` };
  if (generation != null && lease && generation !== lease.generation) {
    return { ok: false, reason: `代次过期：请求 generation=${generation}，当前 ${lease.generation}（旧控制权结果只进待核）` };
  }
  if (outputClaim) {
    const bad = listJobs(runDir).find((j) => j.outputClaim === outputClaim && ["blocked", "quarantined"].includes(j.status));
    if (bad) return { ok: false, reason: `阻断缺陷未决：${bad.jobId}（${bad.status}：${bad.blockReason ?? bad.failReason ?? ""}）不发布` };
  }
  return { ok: true };
}

/** R1：人工确认账的可信引用核验（fail-closed）——human 通道的决定必须携带 trustedRef，且授权账本里
 *  有未撤销、动作/对象/批次指纹全对上的批准；缺凭据/伪造/错绑/撤销一律不计入清账。
 *  旧账（无 trustedRef 的历史 human 记录）保留历史但不自动放行——新材料须重新经可信通道确认。
 *  非 human 通道记录（flow-v1 模型默认账）由 strict 分流治理，本函数不改其语义。 */
export function verifyDecisionTrustedRef(runDir, d) {
  if (d?.channel !== "human") return true;
  if (!d?.trustedRef) return false;
  const binding = d.type === "blanket"
    ? blanketTrustedBinding({ scope: d.scope, expiresAt: d.expiresAt })
    : confirmTrustedBinding({ stage: d.stage, g: d.gate, matter: d.matter, materialVersion: d.materialVersion, bindings: d.bindings });
  return requireTrustedDecision({
    runDir, authorizationRef: { decisionId: d.trustedRef },
    action: binding.action,
    targetHash: hashAuthorizationTarget(binding.target),
    proposalHash: binding.proposalHash,
  }).ok;
}
