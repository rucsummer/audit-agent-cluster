// 稳定缺陷身份与回流闭环（1.0.0 P3 flow-v2 引入，方案 §7 质量缺陷回流）
// 为什么需要它：feedback-auto 的消费指纹只有（源+id）一维——同 checkId 跨对象折叠、
// 跨段同号吞新缺陷、同 id 复发被永久屏蔽、坏回执静默通过（D02/D03/D04/D05/D06 实伤）。
// 本模块把缺陷当独立对象管：defectId=DR-<sha8(checkId|对象|来源)> 稳定身份，
// 消费按（指纹+对象版本）二维屏蔽，历史关闭不自动重开，坏回执登记阻断补签。
// 纪律：fail 不论级别全登记（P0/P1 阻断，低级别留痕进 triage 不静默丢，D01）；
// 身份归一化只认「精确 id 引用 > 同 checkId+同对象」，身份不确定进 pendingLinks 待人工关联，
// 不按文本相似度吞并（D04）；返工达上限保持开放转待裁，不销项不降级（D08）。
// 形态：runDir/defects.jsonl append-only，状态=全量重放（同 job-ledger 口径）；
// 坏尾行跳过按未消费；全量记录按 seq 末写生效，关闭记录不再改写，复发以 recurrenceOf 链接后继缺陷。
// 边界：本模块不做跨文件事务；owner 归口与依赖重建由调用方按 defectId 核（方案 §7.5）。
import { readFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getPackage, readArtifactBinding } from "./issue-package.mjs";
import { classifyDefectLayer } from "./defect-triage.mjs"; // 分流（2026-12-02）：销项闸同口径认提取层已核验项为非阻断
import { readBoundJobResult } from "./job-ledger.mjs";
import { listDecisions, verifyDecisionTrustedRef } from "./gates.mjs"; // R1：人工销项同样核验可信凭据
import { isV3Run, submitIssueEvent } from "./issue-events.mjs"; // C03 §3.1：v3 模式缺陷业务状态经事件提交器
import { readIssueView, rebuildProjections } from "./issue-view.mjs"; // v3 读=权威视图缺陷集；机制行仍留旧账文件（投影保留）
import { canonicalJSON } from "./artifact-snapshot.mjs";

export const DEFECTS_FILE = "defects.jsonl";

// 状态机：open（开放）→ awaiting-human（达返工上限待裁，仍算未决）→ closed（当前版本验收关闭）。
// closed 的历史关闭版本不可由程序撤销；后续失败另立后继缺陷照常返工，不以历史关闭作自动豁免。
export const DEFECT_STATUS = ["open", "awaiting-human", "closed"];

const sha = (s) => createHash("sha256").update(s).digest("hex");
const nowIso = (now) => new Date(now ?? Date.now()).toISOString();

/** 稳定缺陷身份：同一 checkId 在不同对象/不同来源 = 不同 defectId（D02/D03 不折叠） */
export const defectIdOf = ({ checkId, objectId, source }) =>
  `DR-${sha(`${checkId}|${objectId}|${source}`).slice(0, 8).toUpperCase()}`;

/** 阻断级：P0/P1/否决——只有这类缺陷阻断质量通过与发布（F01 执行/质量分离的去向判定） */
export const isBlocking = (it) => it.level === "P0" || it.level === "P1" || it.veto === true;

const pathOf = (runDir) => join(runDir, DEFECTS_FILE);

function appendLine(runDir, obj) {
  mkdirSync(dirname(pathOf(runDir)), { recursive: true });
  appendFileSync(pathOf(runDir), JSON.stringify(obj) + "\n", "utf-8");
}

/** 全量重放：defect 按 seq 末写生效（历史状态不做自动迁移）；
 *  consume 按（fp+objectVersion）首写生效；pendingLink 先登记后 resolve 覆盖。坏尾行跳过。
 *  C03 v3：缺陷业务状态（defects Map）以权威事件视图为准（commit 落即生效，不依赖投影）；
 *  机制行（review-attempt/pending/consume/resolve）仍读旧账文件（投影重建时原样保留）。 */
export function readDefects(runDir) {
  const legacy = readDefectsLegacy(runDir);
  if (!isV3Run(runDir)) return legacy;
  const view = readIssueView({ runDir });
  return { ...legacy, defects: view.defects, seq: Math.max(legacy.seq, view.commitSeq) };
}
function readDefectsLegacy(runDir) {
  const defects = new Map();
  const consumes = new Map(); // key: fp|version
  const pending = new Map();  // key: pendingKey
  const reviewAttempts = new Map();
  let seq = 0;
  if (!existsSync(pathOf(runDir))) return { defects, consumes, pending, reviewAttempts, seq };
  for (const line of readFileSync(pathOf(runDir), "utf-8").split(/\r?\n/).filter(Boolean)) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; } // 坏尾行按未消费（崩溃半提交）
    if (!rec?.op) continue;
    if (rec.op === "review-attempt" && rec.attempt?.attemptId) {
      reviewAttempts.set(rec.attempt.attemptId, rec.attempt);
    } else if (rec.op === "defect" && rec.defect?.defectId) {
      seq = Math.max(seq, rec.defect.seq ?? 0);
      defects.set(rec.defect.defectId, rec.defect);
    } else if (rec.op === "consume" && rec.fp != null) {
      seq = Math.max(seq, rec.seq ?? 0);
      const key = `${rec.fp}|${String(rec.objectVersion ?? "")}`;
      if (!consumes.has(key)) consumes.set(key, { fp: rec.fp, objectVersion: rec.objectVersion ?? null, defectId: rec.defectId ?? null, at: rec.at });
    } else if (rec.op === "pending" && rec.key) {
      seq = Math.max(seq, rec.seq ?? 0);
      if (pending.get(rec.key)?.status !== "resolved") pending.set(rec.key, { ...rec.entry, key: rec.key, status: "pending", seq: rec.seq });
    } else if (rec.op === "resolve" && rec.key) {
      seq = Math.max(seq, rec.seq ?? 0);
      const cur = pending.get(rec.key);
      if (cur) pending.set(rec.key, { ...cur, status: "resolved", resolution: rec.resolution, resolvedAt: rec.at, seq: rec.seq });
    }
  }
  return { defects, consumes, pending, reviewAttempts, seq };
}
/** 业务修订级准入账：双复核/HRC共享一次attempt，产物哈希和规则号不能另开预算。 */
export function reviewBudget(runDir, packageId, issueRevision) {
  const attempts = [...readDefects(runDir).reviewAttempts.values()].filter((a) => a.versions[packageId] === issueRevision);
  // 通过的复核不算返工轮次：好包随批重验不能被坏包或多轮审改耗尽预算。
  const used = attempts.filter((a) => !(a.passed ?? []).includes(packageId)).length;
  return { used, limit: 3, attempts, latest: attempts.at(-1) ?? null };
}

/** 主runner单写者先准入再派发；同pair重放零追加，未经受控换版不得冒用新修订。 */
export function admitReviewAttempt(runDir, { packageIds, issueRevision, attemptId, data } = {}) {
  if (!attemptId || !Array.isArray(packageIds) || !packageIds.length || new Set(packageIds).size !== packageIds.length) return { ok: false, reason: "缺明确复核对象/attemptId" };
  const versions = {};
  for (const id of packageIds) {
    const pkg = getPackage(runDir, id);
    if (!pkg || (issueRevision !== undefined && issueRevision !== pkg.issueRevision)) return { ok: false, reason: "复核准入版本未受理" };
    versions[id] = pkg.issueRevision;
  }
  const prior = readDefects(runDir).reviewAttempts.get(attemptId);
  if (prior) return isDeepStrictEqual(prior.versions, versions) && isDeepStrictEqual(prior.data, data)
    ? { ok: true, reused: true, attempt: prior } : { ok: false, reason: "同复核attempt异参拒绝" };
  if (packageIds.some((id) => reviewBudget(runDir, id, versions[id]).used >= 3)) return { ok: false, awaitingHuman: true, reason: "问题当前业务修订三轮共享预算耗尽" };
  const attempt = { attemptId, versions, data, state: "admitted", at: new Date().toISOString() };
  appendLine(runDir, { op: "review-attempt", attempt });
  return { ok: true, attempt };
}

/** reviewed后崩溃可重放原pair；修复完成才允许下一次真实检查消耗新准入。 */
export function settleReviewAttempt(runDir, attemptId, state, { passed, stateFp } = {}) {
  const prior = readDefects(runDir).reviewAttempts.get(attemptId);
  const states = ["admitted", "reviewed", "repaired"];
  if (!prior || !states.includes(state) || states.indexOf(state) < states.indexOf(prior.state)) return { ok: false };
  if (prior.state === state) return { ok: true, reused: true, attempt: prior };
  const attempt = { ...prior, state, ...(passed ? { passed: passed.filter((id) => id in prior.versions) } : {}), ...(stateFp ? { stateFp } : {}) };
  appendLine(runDir, { op: "review-attempt", attempt });
  return { ok: true, attempt };
}

export function markReviewExhausted(runDir, packageId) {
  markAwaitingHuman(runDir, `pkg:${packageId}`, "当前问题修订共享三轮预算耗尽");
}

export function markAwaitingHuman(runDir, objectId, note) {
  for (const cur of listOpen(runDir, { objectId, blocking: true })) {
    if (cur.status !== "awaiting-human") saveDefect(runDir, { ...cur, status: "awaiting-human",
      history: [...cur.history, { at: new Date().toISOString(), from: cur.status, to: "awaiting-human", note }] });
  }
}

// C03 v3：缺陷业务状态经事件提交器（defect_register 首次登记 / defect_transition 状态迁移），
// 提交后重建兼容投影（缺陷行全量替换、机制行保留）；operationId 内容派生——崩溃同输入重放命中 duplicate。
const saveDefect = (runDir, defect, { now, eventType } = {}) => {
  const d = { ...defect, updatedAt: nowIso(now) };
  if (isV3Run(runDir)) {
    const type = eventType === "defect_register" ? "defect_register" : "defect_transition";
    const operationId = `${type}:${d.defectId}:${sha(canonicalJSON(d)).slice(0, 12)}`;
    submitIssueEvent({ runDir, type, operationId, payload: { defect: d }, at: d.updatedAt });
    try { rebuildProjections(runDir, { now: d.updatedAt }); } catch { /* 投影落后可重建；权威在事件 */ }
    return d;
  }
  appendLine(runDir, { op: "defect", defect: d, at: d.updatedAt });
  return d;
};
/** 回执校验（D06：缺/坏 JSON、必需字段缺失、范围不全 = 回执失败）。
 *  绝不返回「空问题默认通过」——坏回执一律 {blocked:true, reason} 要求补签。 */
export function validateReceipt(receipt) {
  if (receipt == null || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { blocked: true, reason: "回执不是对象（JSON 损坏或整体缺失）——须补签结构化回执" };
  }
  if (receipt.parseError === true || receipt.valid === false) {
    return { blocked: true, reason: `回执自标无效（${receipt.reason ?? "parseError/valid=false"}）——须补签` };
  }
  const checkId = receipt.checkId ?? receipt.id;
  if (checkId == null || String(checkId).trim() === "") {
    return { blocked: true, reason: "回执缺 checkId/id（不知道是哪条检查规则出的）——须补签" };
  }
  if (receipt.text == null || String(receipt.text).trim() === "") {
    return { blocked: true, reason: `回执 ${checkId} 缺 text（没有整改要求正文）——须补签` };
  }
  if (receipt.coverage === "partial" || receipt.scopeComplete === false) {
    return { blocked: true, reason: `回执 ${checkId} 范围不全（coverage=partial）——补全检查范围后重签` };
  }
  return { ok: true };
}

/**
 * 身份归一化（D04）：优先出具方引用的精确 defectId；其次同 checkId+同对象；
 * 身份不确定（引用 id 查无此人 / 多候选无法唯一确定）→ 进 pendingLinks 待显式关联，
 * 不按文本相似度吞并。返回 { defectId, pendingKey? }。
 */
/** 复发链末端：关闭记录原样保留，复发另立的后继缺陷才是当前身份。 */
function tipOf(defects, id) {
  const seen = new Set();
  let cur = id;
  for (;;) {
    seen.add(cur);
    const next = [...defects.values()].find((d) => d.recurrenceOf === cur && !seen.has(d.defectId));
    if (!next) return cur;
    cur = next.defectId;
  }
}

export function linkDefects(runDir, { checkId, objectId, source, claimedDefectId }) {
  const { defects, pending } = readDefects(runDir);
  const cid = String(checkId);
  const chain = [...defects.values()].filter((d) => d.checkId === cid && d.objectId === objectId);
  const sameObject = chain.filter((d) => !chain.some((x) => x.recurrenceOf === d.defectId));
  if (claimedDefectId && defects.get(claimedDefectId)?.objectId === objectId) {
    return { defectId: tipOf(defects, claimedDefectId) }; // 精确引用仍须同对象，不能借别包 id 改写别包缺陷。
  }
  if (claimedDefectId) {
    // 未知或跨对象引用只能在当前对象中找候选；别包原记录保持不变，身份留待关联。
    const candidate = sameObject[0]?.defectId ?? null;
    const key = `PL-${sha(`${claimedDefectId}|${cid}|${objectId}|${candidate ?? "new"}`).slice(0, 8).toUpperCase()}`;
    if (!pending.has(key)) {
      appendLine(runDir, { op: "pending", key, seq: readDefects(runDir).seq + 1, at: new Date().toISOString(),
        entry: { claimedDefectId, checkId: cid, objectId, source, candidateDefectId: candidate, reason: "出具方引用的 defectId 不存在或不属于当前对象，待人工确认身份" } });
    }
    return { defectId: candidate ?? null, pendingKey: key };
  }
  if (sameObject.length === 1) return { defectId: sameObject[0].defectId };
  if (sameObject.length > 1) {
    const bySource = sameObject.filter((d) => d.source === source);
    if (bySource.length === 1) return { defectId: bySource[0].defectId };
    const ids = sameObject.map((d) => d.defectId).sort();
    const key = `PL-${sha(`${cid}|${objectId}|ambiguous|${ids.join("/")}`).slice(0, 8).toUpperCase()}`;
    if (!pending.has(key)) appendLine(runDir, { op: "pending", key, seq: readDefects(runDir).seq + 1, at: new Date().toISOString(),
      entry: { claimedDefectId: null, checkId: cid, objectId, source, candidateDefectId: null, reason: `同 checkId+同对象存在 ${sameObject.length} 条候选（${ids.join("/")}），无法唯一确定身份` } });
    return { defectId: null, pendingKey: key };
  }
  return { defectId: null }; // 无候选：同 checkId 在其他对象上的缺陷不折叠（D02）——建新身份
}

/**
 * 登记一个 fail 回执为缺陷（D01 全级别登记）。
 * @returns 坏回执 → {blocked:true, reason}（D06）；
 *          身份待关联 → {ok:true, defect|null, pendingKey}；
 *          重复投递 → {ok:true, defect, reused:true}（事件重投只处理一次，D04）；
 *          正常 → {ok:true, defect, reopened?, awaitingHuman?}。
 * opts: {objectId, objectVersion, source, stage, owner, maxRounds=3, now}
 * owner：缺陷归口责任角色（本段作者 or 跨段主会话指定，E01）。
 */
export function registerFromReceipt(runDir, receipt, { objectId, objectVersion = null, source, stage, owner = null, maxRounds = 3, now, attemptId, scopePackages, layer = null, imageVerified = false } = {}) {
  const v = validateReceipt(receipt);
  if (v.blocked) {
    const result = registerFromReceipt(runDir, { checkId: "INVALID-RECEIPT", level: "P1", text: v.reason }, { objectId, objectVersion, source, stage, owner, maxRounds, now, attemptId, scopePackages, layer: null, imageVerified: false }); // 坏回执＝机读底稿闸，不吃提取层分流
    return { ...result, blocked: true, reason: v.reason };
  }

  const checkId = String(receipt.checkId ?? receipt.id);
  const { defectId, pendingKey } = linkDefects(runDir, { checkId, objectId, source, claimedDefectId: receipt.defectId ?? null });
  const text = String(receipt.text);
  const occurrenceHash = sha(`${attemptId ? `${attemptId}|` : ""}${objectVersion ?? ""}|${text}`).slice(0, 12);
  // 缺陷分流（2026-12-02 用户裁定）：layer=extraction＝提取层缺陷（根子在解析/提取，底稿 rework 治不了），
  // 关键数影像定值核验通过（imageVerified）→ 不阻断（审计限制披露）；未核验保持阻断待人工补证。
  // 分类判据在 defect-triage（机器可判，防底稿缺陷伪装提取层）；本模块只承载标签与阻断判定。
  const triagedExtraction = layer === "extraction";
  const base = {
    checkId, objectId, objectVersion, source, stage: stage ?? null,
    level: receipt.level ?? null, veto: receipt.veto === true, targets: receipt.targets ?? null,
    impactProven: receipt.impactProven === true, // E04：影响范围可证明才可局部重验，否则扩大复核
    text, owner, ...(attemptId ? { attemptId } : {}),
    layer: layer ?? null, imageVerified: triagedExtraction && imageVerified === true,
    ...(triagedExtraction && typeof receipt.sourceRef === "string" ? { sourceRef: receipt.sourceRef } : {}),
    ...(triagedExtraction && typeof receipt.imageCheck?.ref === "string" ? { imageRef: receipt.imageCheck.ref } : {}),
    // 组级批缺陷记下登记它的复核覆盖的全组包：销项回执须覆盖这些包，部分包复核销不了。
    ...(scopePackages?.length ? { scopePackages: [...new Set(scopePackages)].sort() } : {}),
  };

  const { defects, seq } = readDefects(runDir);
  const existing = defectId ? defects.get(defectId) : null;
  if (!existing) {
    const id = defectId ?? defectIdOf({ checkId, objectId, source });
    if (defects.has(id)) {
      // 同身份已开放/已关：走下方统一迁移，不另建（幂等）
      return migrate(runDir, defects.get(tipOf(defects, id)), occurrenceHash, base, { maxRounds, now, pendingKey });
    }
    const d = saveDefect(runDir, {
      defectId: id, ...base,
      status: "open", rounds: 1, reopenedCount: 0,
      blocking: isBlocking(receipt) && !(triagedExtraction && imageVerified === true), closedAtVersion: null,
      occurrences: [{ at: nowIso(now), objectVersion, occurrenceHash, ...(attemptId ? { attemptId } : {}) }],
      history: [{ at: nowIso(now), from: null, to: "open", note: `首次登记（${source}）` }],
      seq: seq + 1,
    }, { now, eventType: "defect_register" });
    return { ok: true, defect: d, pendingKey };
  }
  return migrate(runDir, existing, occurrenceHash, base, { maxRounds, now, pendingKey });
}

/** 实际失败尝试累轮，消息重投幂等；已关闭记录原样保留，复发另立后继缺陷返工（不重开、不豁免）。 */
function migrate(runDir, cur, occurrenceHash, base, { maxRounds, now, pendingKey }) {
  const hit = (cur.occurrences ?? []).find((o) => o.occurrenceHash === occurrenceHash || (base.attemptId && o.attemptId === base.attemptId));
  // 旧版本曾把关闭后的复发证据追加在关闭记录上；这类证据重放时补立后继，否则会卡在无人可修。
  const closedAt = [...(cur.history ?? [])].reverse().find((h) => h.to === "closed" && h.from !== "closed")?.at;
  if (hit && !(cur.status === "closed" && closedAt && hit.at > closedAt)) return { ok: true, defect: cur, reused: true, pendingKey };
  if (cur.status === "closed") {
    const defectId = defectIdOf({ checkId: cur.checkId, objectId: cur.objectId, source: `${cur.source}|after:${cur.defectId}` });
    const { defects, seq } = readDefects(runDir);
    if (defects.has(defectId)) return migrate(runDir, defects.get(defectId), occurrenceHash, base, { maxRounds, now, pendingKey });
    const hitCap = 1 >= maxRounds;
    const d = saveDefect(runDir, {
      defectId, ...base, source: cur.source, recurrenceOf: cur.defectId,
      status: hitCap ? "awaiting-human" : "open", rounds: 1, reopenedCount: 0,
      blocking: isBlocking(base) && !(base.layer === "extraction" && base.imageVerified === true), closedAtVersion: null,
      occurrences: [{ at: nowIso(now), objectVersion: base.objectVersion, occurrenceHash, ...(base.attemptId ? { attemptId: base.attemptId } : {}) }],
      history: [{ at: nowIso(now), from: null, to: hitCap ? "awaiting-human" : "open", note: `原缺陷 ${cur.defectId} 已关闭（保留不动），复发另立返工` }],
      seq: seq + 1,
    }, { now, eventType: "defect_register" });
    return { ok: true, defect: d, recurrence: true, awaitingHuman: hitCap, pendingKey };
  }
  const occurrences = [...(cur.occurrences ?? []), { at: nowIso(now), objectVersion: base.objectVersion, occurrenceHash, ...(base.attemptId ? { attemptId: base.attemptId } : {}), evidence: base }];
  const rounds = (cur.rounds ?? 0) + 1;
  const hitCap = rounds >= maxRounds;
  // 防误分流（身份级）：已登记为底稿层（含 legacy 无 layer）的缺陷不得改口提取层逃避返工；
  // 提取层可升底稿层（保守向）；提取层后补关键数影像定值核验可降阻断（留 history 痕，不销项）。
  const finalLayer = cur.layer === "extraction" ? (base.layer === "workpaper" ? "workpaper" : "extraction") : (cur.layer ?? null);
  const finalImageVerified = finalLayer === "extraction" && (cur.imageVerified === true || base.imageVerified === true);
  // 改口被打回时 owner 也不随改口漂移（否则底稿缺陷挂到档案名下，返工环找不到作者白停线）。
  const finalOwner = finalLayer !== "extraction" && base.layer === "extraction" ? cur.owner : base.owner;
  let blocking = cur.blocking || isBlocking(base);
  let unblockNote = "";
  if (finalLayer === "extraction" && finalImageVerified && blocking) { blocking = false; unblockNote = "；关键数影像定值核验通过→转审计限制不阻断（分流裁定 2026-12-02）"; }
  const d = saveDefect(runDir, {
    ...cur, ...base, layer: finalLayer, imageVerified: finalImageVerified, owner: finalOwner, rounds, occurrences, blocking,
    ...(cur.scopePackages || base.scopePackages ? { scopePackages: [...new Set([...(cur.scopePackages ?? []), ...(base.scopePackages ?? [])])].sort() } : {}),
    status: hitCap ? "awaiting-human" : cur.status, // 达上限：保持未决转待裁，不销项不降级（D08）
    history: [...cur.history, { at: nowIso(now), from: cur.status, to: hitCap ? "awaiting-human" : cur.status, note: (hitCap ? `返工达上限（${maxRounds} 轮）转待裁` : `第 ${rounds} 轮 fail`) + unblockNote }],
  }, { now });
  return { ok: true, defect: d, awaitingHuman: hitCap, pendingKey };
}

/** 完整独立回执必须逐对象原样回显版本与待验缺陷；无数组/无done不是通过。 */
export function validateVerificationReceipt(receipt, kind, coverage) {
  const field = kind === "verifier" ? "checks" : "fail_items";
  const bad = (reason) => ({ blocked: true, reason });
  if (!receipt || receipt.done !== true || receipt.valid === false || receipt.parseError === true || !Array.isArray(receipt[field])) return bad(`${kind} 缺有效done/${field}`);
  if (!Array.isArray(coverage) || !coverage.length || !Array.isArray(receipt.coverage) || receipt.coverage.length !== coverage.length) return bad(`${kind} 缺完整coverage`);
  if (coverage.some((c) => receipt.coverage.filter((r) => isDeepStrictEqual(r, c)).length !== 1)) return bad(`${kind} coverage过期或对象/内容/版本失配`);
  if (receipt[field].some((it) => validateReceipt(it).blocked || (!["P0", "P1", "P2", "P3"].includes(it.level) && it.veto !== true) || (it.issueId && !coverage.some((c) => c.issueId === it.issueId)))) return bad(`${kind} 含坏检查项或越范围issueId`);
  return { ok: true };
}

/** 程序关闭只认已落盘双独立回执和当前保存件；作者done/作废/任意verified无效。 */
export function closeDefect(runDir, defectId, { objectVersion = null, resolution, now, projectRoot, decisionId, packageIds } = {}) {
  const { defects, seq } = readDefects(runDir);
  const cur = defects.get(defectId);
  if (!cur) return { ok: false, reason: `未知 defectId=${defectId}` };
  if (cur.status === "closed") return { ok: true, defect: cur, reused: true };
  const refused = () => ({ ok: false, reason: "销项拒绝：缺当前保存件匹配的独立verifier+QA持久回执或精确人工裁定" });
  if (decisionId) {
    let decision, currentVersion = cur.objectVersion;
    try {
      decision = listDecisions(runDir).find((r) => r.d === decisionId);
      if (cur.objectId.startsWith("pkg:")) {
        // 包裁定不能靠省略项目根沿用缺陷登记时的旧版本。
        if (!projectRoot) return refused();
        currentVersion = readArtifactBinding(runDir, projectRoot, cur.objectId.slice(4)).objectVersion;
      }
    } catch { return refused(); }
    const exactTarget = decision?.matter === defectId || decision?.matter === `${cur.objectId}｜defect=${defectId}`;
    // humanConfirm 的自动包装不是关闭指令；包装之后人输入的全文必须就是关闭指令（前置否定/英文/空白不算）。
    const wrapper = `${decision?.stage} 人工确认通过｜matter=${decision?.matter ?? ""}｜materials=${decision?.materialVersion ?? ""}｜`;
    const text = String(decision?.text ?? "");
    const directive = text.startsWith(wrapper) ? text.slice(wrapper.length) : null;
    const closing = directive === `关闭缺陷 ${defectId}` || !!directive?.startsWith(`关闭缺陷 ${defectId}：`);
    if (!decision || decision.channel !== "human" || decision.flowVersion !== "flow-v2" || decision.type !== "confirm" || !verifyDecisionTrustedRef(runDir, decision) ||
        decision.gate != null || decision.stage !== cur.stage || !String(decision.approver ?? "").trim() || !exactTarget || !closing ||
        objectVersion == null || objectVersion !== currentVersion || decision.materialVersion !== currentVersion ||
        (decision.expiresAt && !(Date.parse(decision.expiresAt) > (now ?? Date.now()))) ||
        [...defects.values()].some((d) => d.closedDecision === decisionId)) return refused();
    const defect = saveDefect(runDir, { ...cur, status: "closed", closedAtVersion: currentVersion, closedDecision: decisionId,
      history: [...cur.history, { at: nowIso(now), from: cur.status, to: "closed", note: decision.text, decisionId }], seq: seq + 1 }, { now });
    return { ok: true, defect };
  }
  if (!projectRoot) return refused();
  // 分流：提取层＋关键数影像定值核验通过的检查项非阻断（审计限制披露），不拦其余缺陷的双回执销项；
  // 分类走与复核环同一机器判据（defect-triage），未核验/底稿层项照拦（闸不减）。
  const itemBlocking = (f) => {
    if (!isBlocking(f)) return false;
    const t = projectRoot ? classifyDefectLayer(f, { projectRoot }) : null;
    return !(t?.layer === "extraction" && t.imageVerified);
  };
  const sameItem = (f) => itemBlocking(f) || String(f.checkId ?? f.id) === cur.checkId;
  const listed = (entry) => entry?.defects?.some((d) => d.defectId === defectId && d.checkId === cur.checkId && d.text === cur.text);
  if (cur.objectId.startsWith(`${BATCH_PREFIX}:`)) {
    // 组级批缺陷：同一次复核覆盖的全组包都须当前保存件双回执通过，且回执范围列了该缺陷、无未归属阻断项。
    if (!packageIds?.length || cur.scopePackages?.some((id) => !packageIds.includes(id))) return refused();
    const want = [...packageIds].sort();
    const jobs = new Set();
    for (const pid of packageIds) {
      const bound = boundReceipts(runDir, projectRoot, pid);
      if (!bound) return refused();
      for (const r of bound.receipts) {
        const pkgs = r.ev.coverage.filter((c) => c.packageId).map((c) => c.packageId).sort();
        if (!isDeepStrictEqual(pkgs, want) || !listed(r.ev.coverage.find((c) => c.batch === cur.objectId)) || r.fails.some((f) => !f.issueId && sameItem(f))) return refused();
        jobs.add(r.ev.jobId);
      }
    }
    if (jobs.size !== 2) return refused();
    const d = saveDefect(runDir, { ...cur, status: "closed", closedAtVersion: [...jobs].sort().join("|"),
      history: [...cur.history, { at: nowIso(now), from: cur.status, to: "closed", note: resolution ?? "全组当前保存件双独立验收通过" }], seq: seq + 1 }, { now });
    return { ok: true, defect: d };
  }
  if (!cur.objectId.startsWith("pkg:")) return refused();
  const bound = boundReceipts(runDir, projectRoot, cur.objectId.slice(4));
  if (!bound || bound.binding.objectVersion !== objectVersion) return refused();
  for (const r of bound.receipts) {
    if (!listed(r.covered) || r.fails.some((f) => (!f.issueId || f.issueId === bound.binding.issueId) && sameItem(f))) return refused();
  }
  const d = saveDefect(runDir, {
    ...cur, status: "closed", closedAtVersion: bound.binding.objectVersion,
    history: [...cur.history, { at: nowIso(now), from: cur.status, to: "closed", note: resolution ?? "当前保存件双独立验收通过" }], seq: seq + 1,
  }, { now });
  return { ok: true, defect: d };
}

const BATCH_PREFIX = "s4:batch";

/** 当前保存件的 verifier+QA 末次回执：通过、同修订、快照未篡改、范围原样回显且绑定当前文件；任一不符返回 null。 */
function boundReceipts(runDir, projectRoot, packageId) {
  const pkg = getPackage(runDir, packageId);
  let binding;
  try { binding = readArtifactBinding(runDir, projectRoot, packageId); } catch { return null; }
  const receipts = [];
  for (const kind of ["verifier", "qa"]) {
    const rec = pkg?.receipts[kind].at(-1), ev = rec?.evidence;
    if (!rec?.ok || !ev || rec.issueRevision !== binding.issueRevision || rec.packageRevision !== binding.packageRevision) return null;
    try {
      const saved = readBoundJobResult(runDir, ev, kind === "verifier" ? "verifier" : "qa-gatekeeper");
      const tail = saved.split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
      if (sha(saved) !== ev.snapshotFp || !isDeepStrictEqual(JSON.parse(tail), ev.receipt)) return null;
    } catch { return null; }
    if (!validateVerificationReceipt(ev.receipt, kind, ev.coverage).ok) return null;
    const covered = ev.coverage.find((c) => c.packageId === packageId);
    if (!covered || Object.entries(binding).some(([key, value]) => covered[key] !== value)) return null;
    receipts.push({ kind, ev, covered, fails: ev.receipt[kind === "verifier" ? "checks" : "fail_items"] });
  }
  return { binding, receipts };
}

/** 作者回执只追加返工轨迹，不改变阻断状态，也不消耗一次失败轮次。 */
/** B8 装配指纹刷新器（施工单 #20，根治复盘第 23 条）：底稿返工落定/换版后，
 *  把该对象全部开放缺陷的 objectVersion 刷新到当前值——否则下一轮两岗按旧指纹判 coverage 失配，返工链空转。
 *  只刷新开放缺陷；已关闭不动（closedAtVersion 是历史结论）；批级对象（s4:batch）不刷（销项要覆盖全组的复核回执）。 */
export function refreshObjectVersion(runDir, objectId, objectVersion, { now } = {}) {
  if (!objectId || !objectVersion) return { ok: false, reason: "refreshObjectVersion 须给非空 objectId/objectVersion" };
  if (objectId.startsWith(`${BATCH_PREFIX}:`)) return { ok: true, updated: 0, skipped: "batch" }; // 复核重要项修：原误写未定义变量 BATCH（必 ReferenceError 被上层静默吞，B8 刷新从未生效）
  const { defects } = readDefects(runDir);
  let updated = 0;
  for (const cur of defects.values()) {
    if (cur.objectId !== objectId || cur.status === "closed" || cur.objectVersion === objectVersion) continue;
    saveDefect(runDir, { ...cur, objectVersion,
      history: [...(cur.history ?? []), { at: nowIso(now), from: cur.status, to: cur.status, note: `B8 指纹刷新：objectVersion ${cur.objectVersion ?? "null"} → ${objectVersion}（返工落定后刷到当前保存件）` }] }, { now });
    updated++;
  }
  return { ok: true, updated };
}

export function recordReworkTrace(runDir, defectId, { attemptId, note, now } = {}) {
  const cur = readDefects(runDir).defects.get(defectId);
  if (!cur || cur.status === "closed") return { ok: false };
  if ((cur.reworks ?? []).some((r) => r.attemptId === attemptId)) return { ok: true, reused: true, defect: cur };
  const defect = saveDefect(runDir, { ...cur, reworks: [...(cur.reworks ?? []), { attemptId, note, at: nowIso(now) }] }, { now });
  return { ok: true, defect };
}

/** 消费（审改通过后才标记——同 feedback-auto 纪律）：只屏蔽「同指纹+同对象版本」的重复投递；
 *  新版本上同指纹再现不被屏蔽（D03：消费带对象版本维度） */
export function consume(runDir, fp, { objectVersion = null, defectId = null, now } = {}) {
  const { consumes, seq } = readDefects(runDir);
  const key = `${fp}|${String(objectVersion ?? "")}`;
  if (consumes.has(key)) return { ok: true, reused: true };
  appendLine(runDir, { op: "consume", fp, objectVersion, defectId, at: nowIso(now), seq: seq + 1 });
  return { ok: true };
}

export function isConsumed(runDir, fp, objectVersion = null) {
  return readDefects(runDir).consumes.has(`${fp}|${String(objectVersion ?? "")}`);
}

/** 探针没有人工重开权限；真实新失败由registerFromReceipt追加证据交裁决。 */
export function reopenIfRecurs(runDir, defectId) {
  const cur = readDefects(runDir).defects.get(defectId);
  if (!cur) return { ok: false, reason: `未知 defectId=${defectId}` };
  return { ok: true, defect: cur, reopened: false };
}

/** 未决缺陷全集（open + awaiting-human——待裁未决仍是开放集合，D08 不销项）。
 *  filter: {stage, objectId, blocking?（true 只阻断级 / false 只非阻断级）} */
export function listOpen(runDir, { stage, objectId, blocking } = {}) {
  const out = [...readDefects(runDir).defects.values()]
    .filter((d) => d.status === "open" || d.status === "awaiting-human");
  return out.filter((d) =>
    (stage === undefined || d.stage === stage) &&
    (objectId === undefined || d.objectId === objectId) &&
    (blocking === undefined || d.blocking === blocking));
}

/** R7：段级双复核（stageReview）现行版本复验闭合——已登记阻断缺陷不能只因本轮空失败数组被忽略；
 *  闭合凭据＝当前版本 verifier+QA 双有效回执（coverage 原样回显、零阻断 fail），缺任一不闭合。
 *  与 closeDefect 的人工裁定/包双回执路径并列，只供段级复核机器调用（不替复核岗下结论）。 */
export function closeDefectByStageReview(runDir, defectId, { objectVersion, coverage, vReceipt, qReceipt, vJobId, qJobId, resolution, now, verifierReceiptOnly = false } = {}) {
  const { defects, seq } = readDefects(runDir);
  const cur = defects.get(defectId);
  if (!cur) return { ok: false, reason: `未知 defectId=${defectId}` };
  if (cur.status === "closed") return { ok: true, defect: cur, reused: true };
  if (!isBlocking(cur)) return { ok: false, reason: "非阻断缺陷不经本路径" };
  const v = verifierReceiptOnly
    ? (vReceipt && vReceipt.done === true ? { ok: true } : { ok: false, reason: "verifier 回执缺 done:true（QA-only 模式仍须已落定 verifier 回执）" })
    : validateVerificationReceipt(vReceipt, "verifier", coverage); // QA-only 段（S5）verifier 走更严报告契约，coverage 口径不同，只核回执落定与零阻断
  const q = validateVerificationReceipt(qReceipt, "qa", coverage);
  if (!v.ok || !q.ok) return { ok: false, reason: `现行版本复验回执无效：${v.reason ?? ""}${q.reason ?? ""}` };
  if ((vReceipt.checks ?? []).some(isBlocking) || (qReceipt.fail_items ?? []).some(isBlocking))
    return { ok: false, reason: "现行版本复验仍有阻断 fail——不闭合" };
  const d = saveDefect(runDir, { ...cur, status: "closed", closedAtVersion: objectVersion,
    history: [...cur.history, { at: nowIso(now), from: cur.status, to: "closed", note: resolution ?? "现行版本段级双复核通过闭合", vJobId, qJobId }], seq: seq + 1 }, { now });
  return { ok: true, defect: d };
}
/** 质量通过与发布前的阻断断言（F01：执行完成≠质量通过）：
 *  存在阻断级未决缺陷 → {ok:false, reason}；低级别缺陷不阻断但随 listOpen 可见（D01）。 */
export function assertNotBlocked(runDir, { stage, objectId } = {}) {
  const blockers = listOpen(runDir, { ...(stage !== undefined ? { stage } : {}), ...(objectId !== undefined ? { objectId } : {}), blocking: true });
  if (blockers.length) {
    return { ok: false, reason: `阻断缺陷未决：${blockers.map((d) => `${d.defectId}（${d.checkId}@${d.objectId}，${d.status}）`).join("；")}`, defects: blockers };
  }
  return { ok: true };
}

/** 待关联队列（D04：身份不确定显式待核，不按文本相似度吞并） */
export function listPendingLinks(runDir) {
  return [...readDefects(runDir).pending.values()].filter((p) => p.status === "pending");
}

/** 人工确认待关联项：resolution="same"（确认同一缺陷，此后归并到 candidate）/
 *  "distinct"（确认新缺陷，身份独立）/"dropped"（回执作废）。 */
export function resolvePendingLink(runDir, key, { resolution, now } = {}) {
  const { pending, seq } = readDefects(runDir);
  if (!pending.has(key)) return { ok: false, reason: `未知 pendingKey=${key}` };
  const cur = pending.get(key);
  if (cur.status === "resolved") return { ok: true, reused: true, link: cur };
  appendLine(runDir, { op: "resolve", key, resolution: resolution ?? "?", at: nowIso(now), seq: seq + 1 });
  return { ok: true, link: { ...cur, status: "resolved", resolution } };
}

// ── C02：rpt: 报告缺陷的显式复验销项（方案 §6）——现有 closeDefect 只认 pkg:/批对象的双回执或人工裁定，
// 报告缺陷走不通那条路；本条是 rpt 缺陷的明确支持，不是复用假设。
// 自动关闭只限：当前 rpt 版本 + 上游包/批准及实际文件绑定完整 + 复核回执过契约闸（§3.4 输入集合摘要现算对碰）。
import { currentApproval } from "./issue-package.mjs";
import { assertControlContext } from "./control-context.mjs";
import { validateReportReview, computeInputSetHash } from "./report-review-contract.mjs";

/**
 * recordReportReverification(runDir, {objectId, objectVersion, receipt, artifactBindings, reportInputs, projectRoot, controlContext, now})
 * → { ok:true, closed:[defectId], skipped:[{defectId,reason}] } | { ok:false, reason }
 * 校验序：控制上下文 → 回执契约（版本/覆盖/输入集合）→ 出厂文件实测 hash → 上游包/批准当前有效 → 关当前版本缺陷。
 */
export function recordReportReverification(runDir, { objectId, objectVersion, receipt, artifactBindings = [], reportInputs, projectRoot, controlContext, now } = {}) {
  assertControlContext(controlContext); // 写入口只认宿主控制上下文（伪造/旧代次/已停止在此炸出）
  if (!objectId || typeof objectId !== "string") return { ok: false, reason: "objectId 必填" };
  if (!objectId.startsWith("rpt:")) return { ok: false, reason: `recordReportReverification 只服务 rpt: 作用域缺陷（收到 ${objectId}）` };
  if (!objectVersion) return { ok: false, reason: "objectVersion（当前报告版本）必填——不验当前版本不销项" };
  // ① 回执契约：reportRevision 须等于当前版本；coverage 须完整；inputSetHash 现算对碰
  const requiredIssueIds = (reportInputs?.packages ?? []).map((p) => p.issueId);
  try {
    validateReportReview(receipt, { reportRevision: objectVersion, artifactBindings, requiredIssueIds, reportInputs });
  } catch (e) { return { ok: false, code: e.code ?? "REVIEW_INVALID", reason: `复核回执契约校验未过：${e.message}` }; }
  // ② 出厂文件实测：声明的 hash 必须与磁盘当前字节一致（不信声明）
  for (const a of artifactBindings) {
    const abs = join(projectRoot, a.file);
    if (!existsSync(abs)) return { ok: false, reason: `出厂文件缺失：${a.file}` };
    const actual = sha(readFileSync(abs));
    if (actual !== a.sha256) return { ok: false, reason: `出厂文件已改（${a.file}）：声明 ${a.sha256.slice(0, 12)}… ≠ 实测 ${actual.slice(0, 12)}…——旧批准不穿透新文件` };
  }
  // ③ 上游包/批准当前有效（从权威账现读；v3 run 由 readPackages/currentApproval 走事件视图）
  for (const p of reportInputs?.packages ?? []) {
    const pkg = getPackage(runDir, p.packageId);
    if (!pkg || pkg.packageRevision !== p.packageRevision || pkg.issueRevision !== p.issueRevision)
      return { ok: false, reason: `上游包已升版：${p.packageId} 在册 v${pkg?.issueRevision}/p${pkg?.packageRevision} ≠ 复验绑定 v${p.issueRevision}/p${p.packageRevision}` };
    const ap = currentApproval(runDir, p.packageId);
    if (!ap || (p.approvalRef && ap.d !== p.approvalRef)) return { ok: false, reason: `上游批准失效或不符：${p.packageId}（批准账 ${ap?.d ?? "无"}）` };
  }
  // ④ 只关「登记在当前版本」的开放缺陷；旧版本登记的缺陷不随新版销（保持开放待人工处置）
  const open = listOpen(runDir, {}).filter((d) => d.objectId === objectId);
  const closed = [], skipped = [];
  for (const d of open) {
    if (d.objectVersion !== objectVersion) {
      skipped.push({ defectId: d.defectId, reason: `缺陷登记版本 ${d.objectVersion ?? "无"} ≠ 复验版本 ${objectVersion}——不按「写了新文件」销旧项` });
      continue;
    }
    saveDefect(runDir, { ...d, status: "closed", closedAtVersion: objectVersion,
      history: [...(d.history ?? []), { at: nowIso(now), from: d.status, to: "closed", note: `报告复验通过销项（契约回执绑定 ${objectVersion}，inputSetHash ${computeInputSetHash(reportInputs).slice(0, 12)}…）` }], seq: readDefects(runDir).seq + 1 }, { now });
    closed.push(d.defectId);
  }
  return { ok: true, closed, skipped };
}
