// 问题包成套与版本（1.0.0 P3 flow-v2 引入，方案 §5 按问题成套）
// 为什么需要它：flow-v1 的问题入册、底稿、复核、G4 是分段异步的——清单先过 G4、
// 再补底稿再停 G5-prep，半套与旧版错配全靠人盯（J09/J10 实伤）。
// 本模块把「一个问题 = 一个工作包」落成运行记录：清单行与底稿绑定同一 issueRevision，
// 双向齐套才允许推进可送审，人审改动后旧批准随包版本失效（J11）。
// 纪律：每形成一个事实已证实问题立即登记成套任务，不等全项目清单、不等 G4（J08）；
// 任一半套完成只记录进度，不解锁联合停点；仅审批元数据变更不伪增业务修订（J11）；
// 零证实问题出真实零问题说明，不伪造底稿凑数量（J14）；发布分层：
// 候选（隔离）→可送审（assertPackageCompleteness 全绿）→人工已审（humanConfirm 账绑定 packageRevision，
// 旧批准不能放行新包，E05）。
// 形态：runDir/issue-packages.jsonl append-only 重放（同 job-ledger 口径，坏尾行跳过）。
// 业务事实（问题内容本身）仍归业务台账——本模块只记运行/验收态（两权威分离，方案 §8）。
import { readFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { listOpen, validateVerificationReceipt } from "./defect-registry.mjs"; // 验收证据与阻断缺陷归口，此处只消费
import { readBoundJobResult } from "./job-ledger.mjs";
import { listDecisions, verifyDecisionTrustedRef, detectFlow } from "./gates.mjs"; // R1：批准绑定核验可信凭据（flow-v2）
import { publishedOccurrences, issueOccurrence, checkUniqueOccurrences } from "./index-check.mjs";
import { isDeepStrictEqual } from "node:util";
import { isV3Run, submitIssueEvent } from "./issue-events.mjs"; // C03 §3.1：v3 模式写路径统一经事件提交器
import { readIssueView, rebuildProjections } from "./issue-view.mjs"; // v3 模式读路径=权威视图；旧账文件仅投影
import { canonicalJSON } from "./artifact-snapshot.mjs";

export const PACKAGES_FILE = "issue-packages.jsonl";

// 包状态机（方案 §5.3 次序）：待编制→编制中→待复核→需返工→可送审→待人工→人工已审改。
// 非纯单调：需返工→编制中 是合法回退（返工后再成套）；其余只允许前进。
export const PACKAGE_STATES = ["待编制", "编制中", "待复核", "需返工", "可送审", "待人工", "人工已审改"];
const FORWARD = {
  "待编制": ["编制中"],
  "编制中": ["待复核", "需返工"],
  "待复核": ["可送审", "需返工"],
  "需返工": ["编制中"],
  "可送审": ["待人工"],
  "待人工": ["人工已审改"],
  "人工已审改": [],
};

// 核查结果分类（C2-11/T0b）：内部质量事项不进业务底稿链（S4 分流归口 defect-registry）。
// 白名单校验 + 缺省 business_finding：老片段无 kind 字段按业务对待（不动历史数据、不影响 factsFp）。
export const ISSUE_KINDS = ["business_finding", "check_result", "quality_defect", "material_gap"];
export const normalizeIssueKind = (kind) => (ISSUE_KINDS.includes(kind) ? kind : "business_finding");

const sha = (s) => createHash("sha256").update(s).digest("hex");
const nowIso = (now) => new Date(now ?? Date.now()).toISOString();
const pathOf = (runDir) => join(runDir, PACKAGES_FILE);

function appendLine(runDir, obj) {
  mkdirSync(dirname(pathOf(runDir)), { recursive: true });
  appendFileSync(pathOf(runDir), JSON.stringify(obj) + "\n", "utf-8");
}

/** 全量重放：issue 与 package 各按末写生效（seq 只作审计序）；坏尾行跳过。
 *  v3 模式（§3.1）：改读权威事件视图——commit 已落而投影未更新时，读者仍见同一新事实；
 *  旧账文件（issue-packages.jsonl）只是可重建兼容投影，保存 appliedSeq，不作批准依据。 */
export function readPackages(runDir) {
  if (isV3Run(runDir)) {
    const v = readIssueView({ runDir });
    return { issues: v.issues, packages: v.packages, seq: v.commitSeq };
  }
  return readPackagesLegacy(runDir);
}
function readPackagesLegacy(runDir) {
  const issues = new Map();
  const packages = new Map();
  let seq = 0;
  if (!existsSync(pathOf(runDir))) return { issues, packages, seq };
  for (const line of readFileSync(pathOf(runDir), "utf-8").split(/\r?\n/).filter(Boolean)) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; } // 坏尾行按未消费
    if (rec?.op === "issue" && rec.issue?.issueId) {
      seq = Math.max(seq, rec.issue.seq ?? 0);
      issues.set(rec.issue.issueId, rec.issue);
    } else if (rec?.op === "package" && rec.pkg?.packageId) {
      seq = Math.max(seq, rec.pkg.seq ?? 0);
      packages.set(rec.pkg.packageId, rec.pkg);
    }
  }
  return { issues, packages, seq };
}

// ── C03 v3 写入路由：计算事后全量对象 → 事件提交器（operationId 幂等）→ 兼容投影重建。
// operationId 内容派生：崩溃后同输入重放命中 duplicate，不重复加版本；投影重建失败不掩藏 commit 成功。
function commitPkgV3(runDir, pkg, { type = "package_transition", now } = {}) {
  const operationId = `${type}:${pkg.packageId}:r${pkg.issueRevision ?? 0}p${pkg.packageRevision ?? 0}s${pkg.seq ?? 0}:${sha(canonicalJSON(pkg)).slice(0, 12)}`;
  const r = submitIssueEvent({ runDir, type, operationId, payload: { issueId: pkg.issueId ?? null, packageId: pkg.packageId, pkgFull: pkg }, at: nowIso(now) });
  let projectionStale = false;
  try { rebuildProjections(runDir, { now: nowIso(now) }); } catch { projectionStale = true; } // 投影落后可重建；权威在事件
  return { duplicate: r.duplicate, event: r.event, projectionStale };
}
const saveIssue = (runDir, issue) => { appendLine(runDir, { op: "issue", issue, at: issue.updatedAt }); return issue; };
const savePkg = (runDir, pkg) => { appendLine(runDir, { op: "package", pkg, at: pkg.updatedAt }); return pkg; };

// 仅缺省版本取1；允许十进制整数及v前缀，拒绝隐式类型转换和无法精确存储的版本。
export function initialIssueRevision(fragment) {
  const value = fragment.issueRevision;
  if (value === undefined) return 1;
  const revision = typeof value === "number" ? value : typeof value === "string" && /^v?\d+$/.test(value) ? Number(value.replace(/^v/, "")) : NaN;
  return Number.isSafeInteger(revision) && revision > 0 ? revision : NaN;
}

/**
 * 入册触发（J08）：每形成一个「事实已证实」问题即登记成套任务——不等全项目清单、不等 G4。
 * 幂等：同 issueId + 同事实指纹 = 复用；同 issueId 异事实 = 拒绝，登记路径无权自动换版。
 * 初始issueRevision保留输入（缺省1），不代表人审批准；片段照抄冻结，业务解读归业务台账。
 */
/** #1/#3 问题号独立流水（施工单，11-07 口径）：疑点证实立**并归前问题**时编排 ISS-1 起流水——
 *  runDir 级（末写生效取 max+1，重跑幂等）；线索号系 ID（ISS-P02-C4 形）不参与流水，仅作来源字段。 */
export function mintIssueId(runDir) {
  let max = 0;
  for (const id of readPackages(runDir).issues.keys()) {
    const m = /^ISS-(\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

export function registerIssue(runDir, issueId, fragment, { stage = "S4", now } = {}) {
  if (!issueId || !String(issueId).trim()) return { ok: false, reason: "registerIssue 须给非空 issueId" };
  if (fragment == null || typeof fragment !== "object") return { ok: false, reason: "registerIssue 须给问题片段（对象）" };
  const issueRevision = initialIssueRevision(fragment);
  if (!Number.isSafeInteger(issueRevision)) return { ok: false, reason: "registerIssue issueRevision 必须是明确正整数（可精确存储）" };
  const factsFp = sha(JSON.stringify(fragment)).slice(0, 16);
  const { issues, packages, seq } = readPackages(runDir);
  const existing = issues.get(issueId);
  if (existing) {
    if (existing.factsFp === factsFp) {
      return { ok: true, issue: existing, package: packages.get(existing.packageId), reused: true };
    }
    return { ok: false, reason: `同 issueId 异事实拒绝：${issueId} 已在册且片段指纹不同（v${existing.issueRevision}）；人审改动须先 bumpIssueRevision` };
  }
  const at = nowIso(now);
  const issue = {
    issueId, issueRevision, factsFp, stage,
    kind: normalizeIssueKind(fragment?.kind),
    packageId: `PKG-${issueId}`,
    fragment, // 冻结片段：清单与底稿共享同版输入（方案 §5.2）
    createdAt: at, updatedAt: at, seq: seq + 1,
  };
  const pkg = {
    packageId: issue.packageId, issueId, issueRevision, packageRevision: 1,
    state: "待编制", blockers: [],
    listRows: [],        // 清单行：[{rowId, issueRevision, fp}]
    workingPapers: [],   // 底稿：[{wpId, file, fp, issueRevision}]
    evidenceFps: (Array.isArray(fragment.evidence) ? fragment.evidence : fragment.evidence ? [fragment.evidence] : []).map((e) => e.fp ?? e.file ?? String(e)),
    receipts: { verifier: [], qa: [] }, // {at, fp, ok, packageRevision, issueRevision}
    approvals: [],       // 人工决定引用：[{d, packageRevision, at, invalidated?}]
    invalidApprovals: [],// 失效批准留痕（J11：旧批准不物理删除，防掩盖差异）
    zeroIssues: false, coverage: null,
    createdAt: at, updatedAt: at, seq: seq + 2,
  };
  if (isV3Run(runDir)) {
    // C03 v3：register 走事件提交器（operationId=issueId+事实指纹——同片段重投幂等，异片段已被上方预检拒绝）
    submitIssueEvent({ runDir, type: "register", operationId: `register:${issueId}:${factsFp}`, payload: { issue, pkg }, at });
    try { rebuildProjections(runDir, { now: at }); } catch { /* 投影落后可重建；权威在事件 */ }
    return { ok: true, issue, package: pkg, reused: false };
  }
  saveIssue(runDir, issue);
  savePkg(runDir, pkg);
  return { ok: true, issue, package: pkg, reused: false };
}

/** 状态推进（守卫表校验；半套只记进度不解锁——调用方用 assertPackageCompleteness 把关联合停点） */
export function transition(runDir, packageId, to, { reason, now } = {}) {
  const { packages } = readPackages(runDir);
  const cur = packages.get(packageId);
  if (!cur) return { ok: false, reason: `未知 packageId=${packageId}` };
  if (cur.state === to) return { ok: true, pkg: cur, reused: true };
  if (!(FORWARD[cur.state] ?? []).includes(to)) {
    return { ok: false, reason: `包状态迁移拒绝：${cur.state} → ${to}（${reason ?? "未说明"}）——旧批准/半套不得跳态解锁` };
  }
  const next = { ...cur, state: to, blockers: to === "需返工" && reason ? [...cur.blockers, { at: nowIso(now), reason }] : cur.blockers, updatedAt: nowIso(now), seq: cur.seq + 1 };
  if (isV3Run(runDir)) { commitPkgV3(runDir, next, { now }); return { ok: true, pkg: next }; }
  const pkg = savePkg(runDir, next);
  return { ok: true, pkg };
}

/** 挂清单行（scribe 编制）/挂底稿（wp-writer 编制）：必须与包当前 issueRevision 同版，否则拒（J09 旧版拒） */
export function attachListRow(runDir, packageId, { rowId, fp, issueRevision, file, text, now } = {}) {
  return attach(runDir, packageId, { coll: "listRows", item: { rowId, fp: fp ?? null, issueRevision, ...(file ? { file, text } : {}) }, key: "rowId", issueRevision, now });
}
export function attachWorkingPaper(runDir, packageId, { wpId, file, fp, issueRevision, now } = {}) {
  return attach(runDir, packageId, { coll: "workingPapers", item: { wpId, file: file ?? null, fp: fp ?? null, issueRevision }, key: "wpId", issueRevision, now });
}
function attach(runDir, packageId, { coll, item, key, issueRevision, now }) {
  if (!item[key]) return { ok: false, reason: `attach ${coll} 须给 ${key}` };
  const { packages } = readPackages(runDir);
  const cur = packages.get(packageId);
  if (!cur) return { ok: false, reason: `未知 packageId=${packageId}` };
  if (issueRevision !== cur.issueRevision) {
    return { ok: false, reason: `版本错配拒绝：${coll} 带 issueRevision=v${issueRevision}，包当前 v${cur.issueRevision}——不拿旧版底稿配新版清单（J09）` };
  }
  if (JSON.stringify(cur[coll].find((x) => x[key] === item[key])) === JSON.stringify(item)) return { ok: true, pkg: cur, reused: true };
  const rest = cur[coll].filter((x) => x[key] !== item[key]);
  const next = { ...cur, [coll]: [...rest, item], updatedAt: nowIso(now), seq: cur.seq + 1 };
  if (isV3Run(runDir)) { commitPkgV3(runDir, next, { now }); return { ok: true, pkg: next, replaced: rest.length !== cur[coll].length }; }
  const pkg = savePkg(runDir, next);
  return { ok: true, pkg, replaced: rest.length !== cur[coll].length };
}

/** 复核/QA 回执登记：回执对「当前包版本」有效才计入（旧版回执不覆盖新状态，D04 同口径） */
export function recordReceipt(runDir, packageId, { kind, ok, fp, issueRevision, note, now, evidence } = {}) {
  if (!["verifier", "qa"].includes(kind)) return { ok: false, reason: `未知回执类型 ${kind}（verifier/qa）` };
  const { packages } = readPackages(runDir);
  const cur = packages.get(packageId);
  if (!cur) return { ok: false, reason: `未知 packageId=${packageId}` };
  if (issueRevision !== undefined && issueRevision !== cur.issueRevision) {
    return { ok: false, reason: `回执版本失配：${kind} 回执对 v${issueRevision}，包当前 v${cur.issueRevision}——旧回执不计入新状态` };
  }
  const next = {
    ...cur,
    receipts: { ...cur.receipts, [kind]: [...cur.receipts[kind], { at: nowIso(now), ok: ok === true, fp: fp ?? null, packageRevision: cur.packageRevision, issueRevision: cur.issueRevision, note: note ?? null, ...(evidence ? { evidence } : {}) }] },
    updatedAt: nowIso(now), seq: cur.seq + 1,
  };
  if (isV3Run(runDir)) { commitPkgV3(runDir, next, { type: "review", now }); return { ok: true, pkg: next }; }
  const pkg = savePkg(runDir, next);
  return { ok: true, pkg };
}

/**
 * 双向齐套检查（J09/J10）+ 送审门槛（E05）：任一不满足 → {ok:false, reason}，联合停点不得解锁。
 *  ① 清单行 ↔ 底稿一一对应（双向可查：不漏、不重、不拿旧版配新版）；
 *  ② verifier/qa 回执对当前 issueRevision+packageRevision 存在且全 ok（当前版本有效）；
 *  ③ 阻断缺陷为零（defect-registry：objectId=pkg:<packageId> 的未决阻断缺陷）。
 * opts.zeroOk：true 时清单/底稿都为空也算齐套（零问题分支的真实覆盖说明，J14）；
 * opts.runDir 即缺陷账所在（与包同 runDir）。
 */
export function assertPackageCompleteness(runDir, packageId, { zeroOk = false } = {}) {
  const { packages } = readPackages(runDir);
  const cur = packages.get(packageId);
  if (!cur) return { ok: false, reason: `未知 packageId=${packageId}` };
  if (cur.zeroIssues) {
    return cur.coverage ? { ok: true, pkg: cur, zero: true } : { ok: false, reason: `零问题包缺真实覆盖说明：${packageId}（不伪造底稿，J14）` };
  }
  const rows = cur.listRows, wps = cur.workingPapers;
  if (!rows.length || !wps.length) {
    return { ok: false, reason: `半套拒绝：清单行 ${rows.length} 条 / 底稿 ${wps.length} 套——清单↔底稿双向齐套前不得进联合人审（J09）` };
  }
  const rowIds = new Set(rows.map((r) => r.rowId));
  const wpIds = new Set(wps.map((w) => w.wpId));
  if (rowIds.size !== rows.length) return { ok: false, reason: `清单行重复：${packageId} 有 ${rows.length - rowIds.size} 条重号` };
  if (wpIds.size !== wps.length) return { ok: false, reason: `底稿重复：${packageId} 有 ${wps.length - wpIds.size} 套重号` };
  const staleRow = rows.find((r) => r.issueRevision !== cur.issueRevision);
  if (staleRow) return { ok: false, reason: `清单行版本错配：${staleRow.rowId} 为 v${staleRow.issueRevision}，包当前 v${cur.issueRevision}（J09 旧版拒）` };
  const staleWp = wps.find((w) => w.issueRevision !== cur.issueRevision);
  if (staleWp) return { ok: false, reason: `底稿版本错配：${staleWp.wpId} 为 v${staleWp.issueRevision}，包当前 v${cur.issueRevision}（不拿旧版底稿配新版清单）` };
  if (rows.length !== wps.length) {
    return { ok: false, reason: `清单↔底稿不一一对应：${rows.length} 行清单 vs ${wps.length} 套底稿（反向查得到才算齐套，J10）` };
  }
  for (const kind of ["verifier", "qa"]) {
    const rs = cur.receipts[kind];
    const latest = rs.filter((r) => r.issueRevision === cur.issueRevision && r.packageRevision === cur.packageRevision).at(-1);
    if (!latest?.ok) return { ok: false, reason: `缺当前版本有效 ${kind} 回执：${packageId}@v${cur.issueRevision}/p${cur.packageRevision}（最新失败使旧通过失效，J10）` };
    // 实际保存件不能降回仅有ok标记的机制层回执，缺证据必须补验而非补造历史账。
    if (!latest.evidence && rows.some((r) => r.file)) return { ok: false, reason: `当前保存件缺${kind}实际任务验收证据：${packageId}` };
    if (latest.evidence) {
      const ev = latest.evidence;
      try {
        const saved = readBoundJobResult(runDir, ev, kind === "verifier" ? "verifier" : "qa-gatekeeper");
        const tail = saved.split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
        if (!isDeepStrictEqual(JSON.parse(tail), ev.receipt)) throw new Error("验收回执与完成结果失配");
        const binding = readArtifactBinding(runDir, ev.projectRoot, packageId);
        const covered = ev.coverage?.find((c) => c.packageId === packageId);
        if (!validateVerificationReceipt(ev.receipt, kind, ev.coverage).ok || !covered || Object.entries(binding).some(([k, v]) => covered[k] !== v)) throw new Error("验收绑定失配");
      } catch { return { ok: false, reason: `当前保存件缺匹配的${kind}验收：${packageId}` }; }
    }
  }
  const blockers = listOpen(runDir, { objectId: `pkg:${packageId}`, blocking: true });
  if (blockers.length) {
    return { ok: false, reason: `阻断缺陷未决：${blockers.map((d) => d.defectId).join("；")}——依赖未过，不宣布质量通过（E01/F01）`, defects: blockers };
  }
  return { ok: true, pkg: cur };
}

/** 沿状态机正路推进到目标态（BFS 最短路径；不存在的路径明确拒绝）。
 *  编制/复核中间态由事实代言（挂接与回执），调用方不为每个中间态强迫点击；
 *  但绝不跳守卫——任何路径都必须经 FORWARD 合法边。 */
export function advanceTo(runDir, packageId, target, { avoid = [], now } = {}) {
  const { packages } = readPackages(runDir);
  const start = packages.get(packageId);
  if (!start) return { ok: false, reason: `未知 packageId=${packageId}` };
  if (start.state === target) return { ok: true, pkg: start, reused: true };
  // BFS over FORWARD（跳过 avoid 中的边目标）
  const prev = new Map([[start.state, null]]);
  const queue = [start.state];
  while (queue.length) {
    const s = queue.shift();
    for (const nx of (FORWARD[s] ?? []).filter((x) => !avoid.includes(x))) {
      if (prev.has(nx)) continue;
      prev.set(nx, s);
      if (nx === target) { queue.length = 0; break; }
      queue.push(nx);
    }
  }
  if (!prev.has(target)) return { ok: false, reason: `包状态 ${start.state} 无通往 ${target} 的正路（先返工再送审）` };
  const path = [];
  for (let s = target; s !== null; s = prev.get(s)) path.unshift(s);
  let cur = start;
  for (const to of path) {
    const r = transition(runDir, packageId, to, { now });
    if (!r.ok) return r;
    cur = r.pkg;
  }
  return { ok: true, pkg: cur };
}

/**
 * 发布分层（E05）：候选（隔离，默认态）→可送审（齐套+质量回执全绿）→人工已审。
 * promoteToReviewable = assertPackageCompleteness 全绿后沿状态机正路推进到可送审
 * （需返工 不绕行——有未决缺陷时齐套检查已拦）；任何成员失败不发布半套。
 */
export function promoteToReviewable(runDir, packageId, { now } = {}) {
  const chk = assertPackageCompleteness(runDir, packageId);
  if (!chk.ok) return chk; // 明确 reason，不解锁
  return advanceTo(runDir, packageId, "可送审", { avoid: ["需返工"], now });
}

/**
 * 人工决定绑定（E05/F03）：humanConfirm 账绑定 packageRevision——旧批准不能放行新包。
 * 仅审批元数据变更（如补登记批准人）走 updateApprovalMetadata，不伪增业务修订（J11）。
 */
export function recordHumanApproval(runDir, packageId, { d, approver, now } = {}) {
  const { packages } = readPackages(runDir);
  const cur = packages.get(packageId);
  if (!cur) return { ok: false, reason: `未知 packageId=${packageId}` };
  // R1：批准绑定核验可信凭据（flow-v2）——决定须在裁决账可查、human 通道、trustedRef 有效；
  // 缺凭据拒绝绑定（旧批准保留历史，不迁移新包）；flow-v1 盲测语义不变。
  if (detectFlow(runDir) === "flow-v2") {
    const dec = listDecisions(runDir).find((x) => x.d === d);
    if (!dec || dec.channel !== "human" || !verifyDecisionTrustedRef(runDir, dec))
      return { ok: false, reason: `批准绑定拒绝：决定 ${d ?? "(缺)"} 无可信人工凭据（须经 pi-ctl confirm-human 或显式合成测试通道）` };
  }
  if (cur.state !== "待人工" && cur.state !== "可送审") {
    return { ok: false, reason: `批准绑定拒绝：包状态 ${cur.state}（须先 可送审/待人工）——未齐套不送人审` };
  }
  const next = {
    ...cur,
    approvals: [...cur.approvals, { d, approver: approver ?? null, packageRevision: cur.packageRevision, issueRevision: cur.issueRevision, at: nowIso(now) }],
    state: "人工已审改", updatedAt: nowIso(now), seq: cur.seq + 1,
  };
  if (isV3Run(runDir)) { commitPkgV3(runDir, next, { type: "approval", now }); return { ok: true, pkg: next }; }
  const pkg = savePkg(runDir, next);
  return { ok: true, pkg };
}

/** 仅审批元数据变更：不换业务修订，只补登记（J11 反向禁令——审批事件保留但不伪增 issueRevision） */
export function updateApprovalMetadata(runDir, packageId, { note, now } = {}) {
  const { packages } = readPackages(runDir);
  const cur = packages.get(packageId);
  if (!cur) return { ok: false, reason: `未知 packageId=${packageId}` };
  const last = cur.approvals[cur.approvals.length - 1];
  if (!last) return { ok: false, reason: "无批准可补登记（先 recordHumanApproval）" };
  const approvals = [...cur.approvals.slice(0, -1), { ...last, metadataNotes: [...(last.metadataNotes ?? []), { at: nowIso(now), note: note ?? "" }] }];
  const next = { ...cur, approvals, updatedAt: nowIso(now), seq: cur.seq + 1 };
  if (isV3Run(runDir)) { commitPkgV3(runDir, next, { type: "approval", now }); return { ok: true, pkg: next }; }
  return { ok: true, pkg: savePkg(runDir, next) };
}

/**
 * 人审改动后同版再生（J11）：事实/金额/依据/范围变动 → issueRevision+1、packageRevision+1——
 * 旧批准整体失效（移入 invalidApprovals 留痕，不物理删除）、清单底稿须同版重新挂接、回执须重验。
 * metadataOnly=true 时不走本函数（走 updateApprovalMetadata）。
 */
export function bumpIssueRevision(runDir, issueId, { reason, now } = {}) {
  const { issues, packages } = readPackages(runDir);
  const issue = issues.get(issueId);
  if (isV3Run(runDir)) {
    // C03 硬闸：v3 模式禁止「仅换版不改事实」（方案 §7 硬验收）——事实/口径变动一律走
    // applyIssueChange（授权+素材同版+事件提交）；审批元数据变更走 updateApprovalMetadata。
    return { ok: false, code: "USE_APPLY_ISSUE_CHANGE", reason: `v3 模式 bumpIssueRevision 不再可用：人审改动事实须经 applyIssueChange（proposal+可信授权+事件提交），仅换版视为失败` };
  }
  if (!issue) return { ok: false, reason: `未知 issueId=${issueId}` };
  const pkg = packages.get(issue.packageId);
  const at = nowIso(now);
  const newIssue = saveIssue(runDir, {
    ...issue, issueRevision: issue.issueRevision + 1, updatedAt: at,
    fragment: { ...issue.fragment, revisionNote: reason ?? null }, // 片段换版：再生成以新冻结片段为准
    seq: Math.max(issue.seq, pkg?.seq ?? 0) + 1,
  });
  if (!pkg) return { ok: true, issue: newIssue };
  const newPkg = savePkg(runDir, {
    ...pkg,
    issueRevision: newIssue.issueRevision, packageRevision: pkg.packageRevision + 1,
    state: "编制中", // 回编制：清单底稿同版再生、重验后再送审
    invalidApprovals: [...pkg.invalidApprovals, ...pkg.approvals.map((a) => ({ ...a, invalidatedAt: at, invalidateReason: reason ?? "人审改动，旧批准失效" }))],
    approvals: [],
    updatedAt: at, seq: newIssue.seq + 1,
  });
  return { ok: true, issue: newIssue, pkg: newPkg };
}

/** 现行有效批准：只认绑定「当前 packageRevision」的人工账（E05：旧批准不能放行新包） */
export function currentApproval(runDir, packageId) {
  const { packages } = readPackages(runDir);
  const cur = packages.get(packageId);
  if (!cur) return null;
  return cur.approvals.find((a) => a.packageRevision === cur.packageRevision) ?? null;
}

/**
 * 零问题分支（J14）：无证实问题时出真实零问题说明——程序覆盖、证否记录、待核记录显形，
 * 不伪造空底稿凑数量。包状态直接可送审（质量检查按真实范围验收）。
 */
export function closeWithZeroIssues(runDir, { coverage, exclusions = [], pending = [], stage = "S4", now } = {}) {
  if (!coverage || !String(coverage).trim()) {
    return { ok: false, reason: "零问题说明须给真实程序覆盖（不伪造底稿，J14）" };
  }
  const at = nowIso(now);
  const { seq, packages: existingPkgs } = readPackages(runDir);
  // C11-OI-4：包号只取内容指纹（去墙钟）——重跑同内容幂等同号，G4 批次标签跨 run 收敛；含墙钟则每跑铸新包、人审确认永不命中。
  const packageId = `PKG-ZERO-${sha(`${coverage}|${exclusions.length}|${pending.length}`).slice(0, 8).toUpperCase()}`;
  const existed = existingPkgs.get(packageId);
  if (existed) return { ok: true, pkg: existed, reused: true }; // 同内容重跑幂等：不覆盖既有状态（尤其人工已审改）
  const pkg = {
    packageId, issueId: null, issueRevision: 0, packageRevision: 1,
    state: "可送审", blockers: [], listRows: [], workingPapers: [], evidenceFps: [],
    receipts: { verifier: [], qa: [] }, approvals: [], invalidApprovals: [],
    zeroIssues: true,
    coverage: { text: coverage, exclusions, pending, stage }, // 未决事项显形，不靠移出清单隐藏失败
    createdAt: at, updatedAt: at, seq: seq + 1,
  };
  if (isV3Run(runDir)) {
    submitIssueEvent({ runDir, type: "register", operationId: `register:${packageId}`, payload: { pkg }, at });
    try { rebuildProjections(runDir, { now: at }); } catch { /* 投影落后可重建 */ }
    return { ok: true, pkg };
  }
  savePkg(runDir, pkg);
  return { ok: true, pkg };
}

export function getPackage(runDir, packageId) {
  return readPackages(runDir).packages.get(packageId) ?? null;
}

/** 验收版本绑定真实保存件；同版修复只更新挂接指纹，不虚增业务修订。 */
export function readArtifactBinding(runDir, projectRoot, packageId) {
  const pkg = getPackage(runDir, packageId);
  if (!pkg || pkg.listRows.length !== 1 || pkg.workingPapers.length !== 1) throw new Error(`验收对象不齐套：${packageId}`);
  const row = pkg.listRows[0], wp = pkg.workingPapers[0];
  if (row.issueRevision !== pkg.issueRevision || wp.issueRevision !== pkg.issueRevision || !row.file || typeof row.text !== "string" || !wp.file) throw new Error(`验收挂接版本/文件缺失：${packageId}`);
  const { issues, packages } = readPackages(runDir);
  const entries = [...issues.values()].map((issue) => ({ issueId: issue.issueId, issue }));
  const mappings = [...packages.values()].flatMap((p) => p.listRows.map((r) => ({ issueId: p.issueId, rowId: r.rowId })));
  const published = publishedOccurrences(readFileSync(join(projectRoot, row.file), "utf-8"), row.file, entries, mappings);
  const relevant = published.filter((r) => r.id === pkg.issueId);
  const issue = issues.get(pkg.issueId);
  const base = issueOccurrence(pkg.issueId, issue.fragment, PACKAGES_FILE, issue.issueRevision);
  const step = issue.fragment.checkStep ?? issue.fragment.checkRecord?.step ?? base.check;
  const checkId = issue.fragment.checkId;
  // 清单「核查步骤」列的合法形态：check 全文、checkStep、或 checkId（人读摘要的机读锚点）。
  const identityMismatch = relevant.some((r) => r.programId !== base.programId || (base.check && r.check !== base.check && r.check !== step && !(checkId && r.check === checkId)));
  const conflicts = checkUniqueOccurrences([...relevant, ...(identityMismatch ? [{ ...base, rowId: row.rowId }] : []),
    ...published.filter((r) => r.id !== pkg.issueId && r.rowId === row.rowId)], { candidate: true });
  const current = relevant.filter((r) => r.issueRevision == null || r.issueRevision === pkg.issueRevision);
  if (conflicts.length || relevant.some((r) => r.issueRevision > pkg.issueRevision) || !current.length ||
      current.some((r) => r.rowId !== row.rowId || r.text !== row.text)) throw new Error(`验收清单当前行缺失/歧义：${packageId}`);
  const wpFp = sha(readFileSync(join(projectRoot, wp.file)));
  const rowFp = sha(row.text).slice(0, 16);
  if (row.fp !== rowFp || wp.fp !== wpFp) throw new Error(`验收文件内容与挂接指纹失配：${packageId}`);
  return {
    packageId, issueId: pkg.issueId, issueRevision: pkg.issueRevision, packageRevision: pkg.packageRevision,
    wpId: wp.wpId, wpFile: wp.file, wpFp, rowId: row.rowId, rowFp,
    objectVersion: `v${pkg.issueRevision}/p${pkg.packageRevision}/wp:${wpFp.slice(0, 16)}/row:${rowFp}`,
  };
}
export function listPackages(runDir, { state } = {}) {
  const all = [...readPackages(runDir).packages.values()];
  return state ? all.filter((p) => p.state === state) : all;
}
