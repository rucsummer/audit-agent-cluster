// 审改回路：人读件出厂后的反馈箱驱动审改（B 档人介入点统一实现）
// 机制：每件人读件有一个反馈箱 <项目根>/反馈/<stage>.md——
//   文件不存在 = 默认通过（落 D-xx 账，盲测口径）；
//   文件存在   = 读出人意见 → 派返工（revise 只改被点项）→ 意见归档到
//                反馈/已处理/<stage>-r<N>.md（存在加后缀不覆盖）→ 再查反馈箱：
//                无新意见 → 落 D-xx「按意见返工 N 轮后通过」；
//                仍有新意见 → 继续循环，超 maxRounds（默认 3）→ 落 D-xx
//                「返工达上限停线待裁」，调用方停线 exit 2。
//   --manual 且反馈箱无意见 = 不自动通过：打印等待提示，调用方 exit 0 停等
//                （rid 幂等，重跑同命令即续跑）。
// 落账纪律同 humanGate：decide() 首写生效（重跑幂等，catch 已存在视为已落账）
// + RunLedger receipts push 一条；材料版本 = deliverables 内容 sha 链。
import { readFileSync, existsSync, mkdirSync, renameSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { decide, listDecisions, detectFlow, findBlanketAuthorization, checkHandoffs, verifyDecisionTrustedRef } from "./gates.mjs"; // A2：人工确认可信引用核验接入
import { RunLedger } from "./host.mjs";
import { assertSnapshotCurrent } from "./artifact-snapshot.mjs";
import { noteTelemetry, readTelemetryLog } from "./flow2-telemetry.mjs"; // 第 0 步计量：人审等待（停线→确认）入账
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** 人审批次标签 = 业务版本 + 出厂件快照摘要（C01：批准对象必须是"这批字节+这批上游"）；
 *  未接快照时原样返回业务标签（S1/S4/S5 现状不变）。 */
export const snapshotMatterTag = (base, snapshot) => (snapshot?.snapshotHash ? `${base ?? ""}｜snap:${snapshot.snapshotHash}` : base);

/** 已存在裁决视为已落账（首写生效，重跑幂等续跑）；其余异常照常抛。
 *  alsoCheck：项目根旧账本的跨位置查重（评审 M12，同 gates.mjs 口径） */
function bookDecision(runDir, rec, { alsoCheck = [] } = {}) {
  try { decide(runDir, rec, { alsoCheck }); }
  catch (e) { if (!/已存在/.test(String(e.message))) throw e; }
  return rec.d;
}

/**
 * 人读件审改回路。
 * @param run  openRun 句柄（用 run.cwd 定位反馈箱、run.runDir 落 D-xx 账、RunLedger 推 receipt）
 * @param opts { stage, g, label, deliverables:[项目根相对路径], round?, manual?, maxRounds=3, revise, requireClearance?, matterTag? }
 *        revise = async (feedbackText, roundNo) => void，由调用方提供「派返工+重跑自己的机读闸」逻辑。
 *        requireClearance（停点模式）：true 时反馈箱无意见≠默认通过——未清账（该 stage 无"通过"
 *        落账）返回 awaitingClearance 停线；清账二选一：①意见进反馈箱走返工回路；②首行"无意见"=人确认
 *        通过（归档 -r1 + 落"通过"账）。清账落账后重跑幂等（checkpointCleared 命中不再停）。
 *        matterTag：flow-v2 strict 下人工确认须携带的批次对账标签（字符串或每次判定现取的函数；
 *        人审改动/追加问题换批后旧确认不命中）。
 *        artifactSnapshot（C01 出厂件绑定）：captureArtifactSnapshot 的产物（对象或现取函数）。
 *        提供时人审标签自动叠加 snapshotHash（业务版本+快照双重对账），且所有批准分支在放行前
 *        以 assertSnapshotCurrent 复核当前文件与上游集合——不一致即返回 awaitingClearance
 *        （staleArtifacts:true），不给旧批准自动补新 hash。currentInputBindings 同理（对象或现取函数）。
 * @returns { approved, rounds, awaiting?, awaitingClearance?, clearedBy?, decision?, materials?, reason?, staleArtifacts? }
 */
// 第 0 步计量/R8：人审等待按 材料版本（matterTag）＋送审轮次＋决定身份 去重——
// wait-begin 每版本每轮只记首次；done 按决定身份幂等（复用同一批准不重复计时，不回算历史首停）。
const _humanWaitBegin = (runDir, stage, g, tag, round) => noteTelemetry({ eventId: `human-wait:${stage}:${g ?? "-"}:${tag ?? "-"}:r${round ?? 0}`, kind: "human_review", stage, inputVersion: tag ?? null, start: Date.now(), end: Date.now(), note: "wait-begin（停线等人工确认；按材料版本+轮次去重）" }, { runDir });
const _humanWaitEnd = (runDir, stage, g, tag, decision) => {
  const begins = readTelemetryLog(runDir).filter((e) => String(e.eventId ?? "").startsWith(`human-wait:${stage}:${g ?? "-"}:${tag ?? "-"}:`));
  const begin = begins.at(-1);
  const now = Date.now();
  noteTelemetry({ eventId: `human-done:${stage}:${g ?? "-"}:${decision ?? `nodec-${now}`}`, kind: "human_review", stage, inputVersion: tag ?? null, start: begin?.start ?? now, end: now, note: begin ? "人工确认完成（durationMs=本版本首次停线→确认）" : "人工确认完成（本版本无 wait-begin：复用/跨版本批准，时长按本次计，不回算历史首停）" }, { runDir });
};

export async function reviewDeliverable(run, opts) {
  const r = await reviewDeliverableInner(run, opts);
  const runDir = run?.runDir;
  if (runDir && opts && typeof opts === "object") {
    const tag = typeof opts.matterTag === "function" ? opts.matterTag() : opts.matterTag; // R8：材料版本现取（函数形态同停点判定）
    if (r?.awaitingClearance || r?.awaiting) _humanWaitBegin(runDir, opts.stage, opts.g, tag, r?.rounds); // 停等即挂账（人审等待不湮灭）
    if (r?.approved) _humanWaitEnd(runDir, opts.stage, opts.g, tag, r?.decision);
  }
  return r;
}

async function reviewDeliverableInner(run, { stage, g, label = stage, deliverables, round, manual = false, maxRounds = 3, revise, requireClearance = false, matterTag, artifactSnapshot, currentInputBindings }) {
  const projectRoot = run.cwd;
  const runDir = run.runDir;
  const boxDir = join(projectRoot, "反馈");
  const box = join(boxDir, `${stage}.md`);
  const archiveDir = join(boxDir, "已处理");

  // 材料版本 = deliverables 内容 sha 链（返工会重写人读件，落账前重算）
  const materialsOf = () => sha(deliverables.map((rel) => {
    const abs = join(projectRoot, rel);
    return existsSync(abs) ? sha(readFileSync(abs)) : `MISSING:${rel}`;
  }).join(""));

  const receipt = async (extra) => {
    // pi-durable 提交走 strict JSON：对象里带 undefined 值的键直接拒收（P4 实跑 S1 踩中：
    // flow-v2 人工确认分支传了 materialsVersion:undefined）。入账前剥掉 undefined 键。
    const clean = Object.fromEntries(Object.entries({ gate: g, stage, at: new Date().toISOString(), ...extra }).filter(([, v]) => v !== undefined));
    await run.root.commit(async (tx) => {
      (await tx.doc(RunLedger, run.root.id)).receipts.push(clean);
    }, run.ctx);
  };

  // 停点清账查询：该 stage 已有"通过"落账（D-xx 账）即视为已清（跨重跑幂等）
  // 1.0.0 P1 F03/F04：flow-v2（控制权租约登记）走 strict——只认人工通道确认；
  // 模型/默认通道落账不算批准，无反馈不默认通过。
  // opts.matterTag（1.0.0 P3 flow-v2）：人工确认的 matter 须含本批对账标签——
  // 批次成员/版本变化后旧确认不命中，防止"旧批准放行新包"（E05/J11；不传 = 不限定，行为不变）。
  // 可为函数：返工换批发生在审改回路内部，静态标签会在回路中途过期——每次清账判定现取。
  const flowVersion = detectFlow(runDir);
  // C01 出厂件绑定：快照由调用方捕获（渲染/机检完成后），可为现取函数（返工换版发生在回路内部，
  // 静态快照会中途过期）。凡批准放行前先核快照仍代表当前文件与当前上游集合。
  const snapNow = () => (typeof artifactSnapshot === "function" ? artifactSnapshot() : artifactSnapshot) ?? null;
  const bindingsNow = () => (typeof currentInputBindings === "function" ? currentInputBindings() : currentInputBindings);
  const verifyArtifacts = async () => {
    const snap = snapNow();
    if (!snap) return { ok: true }; // 未接快照的调用方行为不变
    try {
      await assertSnapshotCurrent({ projectRoot, snapshot: snap, currentInputBindings: bindingsNow() });
      return { ok: true };
    } catch (e) {
      if (/^ARTIFACT_/.test(String(e?.code ?? ""))) return { ok: false, reason: e.message, code: e.code };
      throw e;
    }
  };
  // 出厂件/上游已偏离送审快照：不批准、不自动补新 hash，停线让人按新批次标签重新确认
  const staleStop = (rounds, reason) => {
    console.log(`\n[审改回路] ${label}：${reason}——旧确认不得沿用；核对当前出厂件后按新批次重新确认（pi-ctl confirm-human --matter "…｜批次 ${tagNow()}"）`);
    return { approved: false, awaitingClearance: true, staleArtifacts: true, reason, rounds, box, flowVersion: detectFlow(runDir), matterTag: tagNow() };
  };
  const strict = flowVersion === "flow-v2";
  const tagNow = () => snapshotMatterTag(typeof matterTag === "function" ? matterTag() : matterTag, snapNow());
  const tagHit = (d) => { const tg = tagNow(); return !tg || String(d.matter ?? "").includes(tg) || String(d.text ?? "").includes(tg); };
  const cleared = () => checkpointCleared(runDir, projectRoot, stage, { strict, g, matterTag: tagNow() });
  const humanClearance = () => listDecisions(runDir, { alsoCheck: [projectRoot] })
    .find((d) => d.stage === stage && /通过/.test(d.text ?? "") && d.channel === "human" && d.flowVersion === "flow-v2" && tagHit(d) && verifyDecisionTrustedRef(runDir, d)) // A2：trustedRef 错绑/伪造不计入
    ?? (g ? findBlanketAuthorization(runDir, g) : undefined);

  await checkHandoffs(run, { stage });

  // b. --manual 且反馈箱无意见：停等人工（调用方据此 exit 0；重跑同命令续跑）
  if (manual && !existsSync(box)) {
    console.log(`\n[审改回路·等待反馈] ${label}：意见写入 反馈/${stage}.md 后重跑同命令续跑（--manual 模式不默认通过）`);
    return { approved: false, awaiting: true, rounds: 0, box };
  }

  // 停点模式：反馈箱无意见且该 stage 未清账 → 停线等清账（exit 0 由调用方处理；非交互）
  if (requireClearance && !existsSync(box) && !cleared()) {
    console.log(`\n[停点·${stage}] 本段为 --review 复核停点，尚未清账——停线（exit 0）。清账二选一：
  ① 有意见：写入 反馈/${stage}.md（逐条意见）→ 重跑本命令 → 走返工回路（上限 ${maxRounds} 轮，归档 反馈/已处理/${stage}-r<N>.md）→ 通过后自动续下一段；
  ② 无意见：反馈/${stage}.md 首行写"无意见" → 重跑本命令 → 归档 -r1 并落"通过"账 → 直接续下一段。
  （人随时介入不受影响：任何段丢 反馈/<段>.md，该段出口闸照旧 pickup。）`);
    return { approved: false, awaitingClearance: true, rounds: 0, box };
  }

  // a. 反馈箱不存在（非停点模式，或停点已清账）：默认通过，落 D-xx（盲测口径；flow-v1 专属——
  //    1.0.0 P1 F04：flow-v2 无反馈不默认通过，必须人工通道确认）
  if (!existsSync(box)) {
    if (strict && !cleared()) {
      const tg = tagNow();
      console.log(`\n[停点·${stage}] flow-v2：反馈箱无意见≠默认通过（F04）——停线等人工确认：pi-ctl confirm-human --stage ${stage} --matter "${label} 通过确认${tg ? `｜批次 ${tg}` : ""}" --approver <人>，或测试运行先 pi-ctl authorize --scope ${g}`);
      return { approved: false, awaitingClearance: true, rounds: 0, box, flowVersion, matterTag: tg };
    }
    if (strict) {
      const va = await verifyArtifacts();
      if (!va.ok) return staleStop(0, va.reason);
      const hc = humanClearance();
      await receipt({ decision: hc?.d, materialsVersion: undefined, mode: "human-confirmed" });
      console.log(`\n[审改回路] ${label}：人工确认账 ${hc?.d} 命中——通过（flow-v2，无新增模型落账）`);
      return { approved: true, rounds: 0, decision: hc?.d, clearedBy: "human" };
    }
    const mvA = await verifyArtifacts();
    if (!mvA.ok) return staleStop(0, mvA.reason);
    const mv = materialsOf();
    const d = bookDecision(runDir, { d: `${g}-${mv.slice(0, 8).toUpperCase()}`, stage, text: `${g} 默认通过（反馈箱无意见）｜materials=${mv}`, channel: "model", flowVersion }, { alsoCheck: [projectRoot] });
    await receipt({ decision: d, materialsVersion: mv, mode: "auto" });
    console.log(`\n[审改回路] ${label}：反馈箱无意见，${d} 默认通过落账（materials=${mv.slice(0, 12)}…）`);
    return { approved: true, rounds: 0, decision: d, materials: mv };
  }

  // c. 有意见：revise → 归档 → 再查反馈箱；超 maxRounds 停线待裁
  mkdirSync(archiveDir, { recursive: true });
  // 起始轮次：显式 round 优先，否则按已归档意见数续轮（跨重跑幂等续跑）
  const archived = readdirSync(archiveDir).filter((f) => new RegExp(`^${stage}-r\\d`).test(f)).length;
  let n = Number.isInteger(round) ? round : archived;
  while (true) {
    if (n >= maxRounds) {
      const mv = materialsOf();
      const dMax = bookDecision(runDir, { d: `${g}-${mv.slice(0, 8).toUpperCase()}`, stage, text: `${g} 返工达上限（${maxRounds} 轮）停线待裁｜materials=${mv}` }, { alsoCheck: [projectRoot] });
      await receipt({ decision: dMax, materialsVersion: mv, mode: "max-rounds", rounds: n });
      console.log(`\n[审改回路] ${label}：返工达上限 ${maxRounds} 轮仍有意见——停线待裁（${dMax} 落账；人须 D-xx 裁决后重跑）`);
      return { approved: false, awaiting: false, rounds: n, decision: dMax, materials: mv, reason: "max-rounds" };
    }
    n++;
    const text = readFileSync(box, "utf-8");
    // 停点清账②：首行"无意见" = 人确认通过（不返工；归档 -rN + 落"通过"账，重跑幂等）
    // 1.0.0 P1 F03：flow-v2 下"无意见"文本本身不构成批准（反馈箱是普通文件、agent 也可写），
    // 归档后仍须人工通道确认账命中；flow-v1 维持原语义。
    if (/^\s*无意见/.test(text)) {
      let target = join(archiveDir, `${stage}-r${n}.md`);
      for (let s = 2; existsSync(target); s++) target = join(archiveDir, `${stage}-r${n}-${s}.md`);
      renameSync(box, target);
      if (strict) {
        if (!cleared()) {
          console.log(`\n[停点·${stage}] flow-v2：已归档"无意见"，仍须人工通道确认（F03）——pi-ctl confirm-human --stage ${stage} --g ${g} --matter "${label} 通过确认${tagNow() ? `｜批次 ${tagNow()}` : ""}" --approver <人>`);
          return { approved: false, awaitingClearance: true, rounds: n, box, flowVersion, matterTag: tagNow() };
        }
        const va = await verifyArtifacts();
        if (!va.ok) return staleStop(n, va.reason);
        const hc = humanClearance();
        await receipt({ decision: hc?.d, mode: "human-confirmed", rounds: n });
        console.log(`\n[停点·${stage}] 人工确认账 ${hc?.d} 命中——通过（flow-v2，归档 ${stage}-r${n}.md）`);
        return { approved: true, rounds: n, clearedBy: "human", decision: hc?.d };
      }
      const vaC = await verifyArtifacts();
      if (!vaC.ok) return staleStop(n, vaC.reason);
      const mv = materialsOf();
      const dClear = bookDecision(runDir, { d: `${g}-${mv.slice(0, 8).toUpperCase()}`, stage, text: `${g} 停点清账·无意见通过｜materials=${mv}`, channel: "model", flowVersion }, { alsoCheck: [projectRoot] });
      await receipt({ decision: dClear, materialsVersion: mv, mode: "cleared", rounds: n });
      console.log(`\n[停点·${stage}] 反馈首行"无意见"——清账通过落账（${dClear}，归档 ${stage}-r${n}.md），续下一段`);
      return { approved: true, rounds: n, clearedBy: "无意见", decision: dClear, materials: mv };
    }
    console.log(`\n[审改回路] ${label}：读到反馈（第 ${n}/${maxRounds} 轮），派返工（只改被点项）`);
    await revise(text, n);
    // 归档意见：反馈/<stage>.md → 反馈/已处理/<stage>-r<n>.md（存在则加后缀，不覆盖）
    let target = join(archiveDir, `${stage}-r${n}.md`);
    for (let s = 2; existsSync(target); s++) target = join(archiveDir, `${stage}-r${n}-${s}.md`);
    renameSync(box, target);
    if (!existsSync(box)) {
      if (strict && !cleared()) {
        console.log(`\n[审改回路] ${label}：返工 ${n} 轮后反馈箱清空，但 flow-v2 仍须人工通道确认（F03/F04）——pi-ctl confirm-human --stage ${stage} --g ${g} --matter "${label} 通过确认${tagNow() ? `｜批次 ${tagNow()}` : ""}" --approver <人>`);
        return { approved: false, awaitingClearance: true, rounds: n, box, flowVersion, matterTag: tagNow() };
      }
      if (strict) {
        const va = await verifyArtifacts();
        if (!va.ok) return staleStop(n, va.reason);
        const hc = humanClearance();
        await receipt({ decision: hc?.d, mode: "human-confirmed", rounds: n });
        console.log(`[审改回路] ${label}：人工确认账 ${hc?.d} 命中——通过（flow-v2）`);
        return { approved: true, rounds: n, clearedBy: "human", decision: hc?.d };
      }
      const vaR = await verifyArtifacts();
      if (!vaR.ok) return staleStop(n, vaR.reason);
      const mv = materialsOf(); // 返工后材料链（revise 已重写人读件）
      const dOk = bookDecision(runDir, { d: `${g}-${mv.slice(0, 8).toUpperCase()}`, stage, text: `${g} 按意见返工 ${n} 轮后通过｜materials=${mv}`, channel: "model", flowVersion }, { alsoCheck: [projectRoot] });
      await receipt({ decision: dOk, materialsVersion: mv, mode: "revised", rounds: n });
      console.log(`[审改回路] ${label}：返工 ${n} 轮后反馈箱清空——${dOk} 落账通过（materials=${mv.slice(0, 12)}…）`);
      return { approved: true, rounds: n, decision: dOk, materials: mv };
    }
    console.log(`[审改回路] ${label}：返工后反馈箱出现新意见，进入下一轮`);
  }
}

/** 停点清账查询（run-all 与 reviewDeliverable 共用）：该 stage 在 D-xx 账已有"通过"落账即视为已清（幂等）。
 *  1.0.0 P1 F03/F04：strict=true（flow-v2）只认人工通道（channel:"human"）+ flow-v2 的通过账，
 *  或覆盖该 gate 的未过期 blanket 人工授权；模型/默认通道的落账一律不算批准。
 *  matterTag（1.0.0 P3 flow-v2）：限定人工确认 matter/text 含批次标签——换批后旧确认自动失效（E05/J11）。 */
export function checkpointCleared(runDir, projectRoot, stage, { strict = false, g, matterTag, now = Date.now() } = {}) {
  const hit = listDecisions(runDir, { alsoCheck: [projectRoot] })
    .some((d) => d.stage === stage && /通过/.test(d.text ?? "") &&
      (!strict || (d.channel === "human" && d.flowVersion === "flow-v2")) &&
      (!matterTag || String(d.matter ?? "").includes(matterTag) || String(d.text ?? "").includes(matterTag)) &&
      verifyDecisionTrustedRef(runDir, d)); // A2：trustedRef 错绑/伪造不计入
  if (hit) return true;
  if (strict && g) return !!findBlanketAuthorization(runDir, g, { now });
  return false;
}
