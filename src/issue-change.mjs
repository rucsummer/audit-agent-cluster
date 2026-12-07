// C03 §7 人工意见真正改事实（受控修改链）：proposal → 可信通道批准该 proposalHash → 权威事件提交。
// 为什么不是 bumpIssueRevision：旧口径只复制片段+revisionNote，事实不变版本自增（方案 §7 硬验收禁此）。
// 本模块纪律：
// - proposal 只是建议；authorizationRef 仅是 {decisionId}，必须经 requireTrustedDecision 查宿主权威记录；
//   无授权返回 waiting_human+AUTHORIZATION_REQUIRED+proposalHash，不构造 human 对象补授权。
// - 字段白名单：只许改片段既有业务字段；禁 id/projectId/approval/版本自改/sourceClues（素材寻址键）。
// - 数字变化须计算凭证（calculationProofId）或明确估计口径+来源（estimateBasis+evidenceRefs）。
// - 素材同版：materialKey=fragment.sourceClues[0] ?? issueId；首改先固化基线 MP-1（旧值留历史），
//   新版写 .versions/MP-<n>（manifest+detail+corrections 整块回读校验），commit 后同步活动目录。
// - 原子性：只有完整落盘的 change 事件生效；崩溃重放同 operationId 命中 duplicate 不重复加版本。
// - 来源不足/意见歧义不得改事实（changes 为空/新旧值相同=NO_FACT_CHANGE 拒绝）。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalJSON } from "./artifact-snapshot.mjs";
import { isV3Run, readIssueEvents, submitIssueEvent } from "./issue-events.mjs";
import { readIssueView, rebuildProjections } from "./issue-view.mjs";
import { assertControlContext } from "./control-context.mjs";
import { hashAuthorizationTarget, requireTrustedDecision } from "./human-authorization.mjs";
import { freezeBaseline, listPackVersions, packDirOfKey, packVersionDir, preparePackVersion, syncLivePack } from "./material-pack-version.mjs";

export class IssueChangeError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new IssueChangeError(code, `[${code}] ${message}`); };
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const sha256 = (b) => createHash("sha256").update(b).digest("hex");

/** 授权动作与目标口径：record/require 两侧必须用同一实现（禁止各算各的） */
export const CHANGE_ACTION = "issue.change";
export const changeTargetOf = (issueId) => `issue://${issueId}`;

/** 禁改字段：身份/归属/批准/版本/寻址键（版本自改=绕授权后门） */
export const FORBIDDEN_FIELDS = new Set([
  "id", "issueId", "projectId", "approvals", "invalidApprovals",
  "issueRevision", "packageRevision", "revisionNote", "seq", "createdAt", "updatedAt",
  "factsFp", "packageId", "stage", "kind", "sourceClues",
]);
/** 镜像纪律：改这些字段且素材包存在时，materialPatch 必须同步对应 manifest 字段 */
const MANIFEST_MIRROR_FIELDS = new Set(["facts", "subject", "period", "periodStart", "periodEnd"]);

/** 提议指纹：绑定 内容全集（issueId/expectedRevision/changes/materialPatch）——批的是「这一版」 */
export function proposalHashOf(proposal) {
  return createHash("sha256").update(canonicalJSON({
    issueId: proposal.issueId, expectedRevision: proposal.expectedRevision,
    changes: proposal.changes, materialPatch: proposal.materialPatch ?? null,
  })).digest("hex");
}

function validateChange(issue, c) {
  if (!c || typeof c !== "object") fail("CHANGE_SHAPE", "changes 元素必须是对象");
  const { field, oldValue, newValue } = c;
  if (typeof field !== "string" || !field) fail("CHANGE_ARGS", "change.field 必填");
  if (FORBIDDEN_FIELDS.has(field)) fail("FIELD_FORBIDDEN", `禁改字段：${field}（身份/批准/版本/寻址键不得自改）`);
  if (!Object.prototype.hasOwnProperty.call(issue.fragment ?? {}, field)) fail("FIELD_UNKNOWN", `片段中不存在字段 ${field}——不新增未确认字段`);
  if (!isDeepStrictEqual(issue.fragment[field], oldValue)) fail("OLD_VALUE_MISMATCH", `${field} 旧值不符：声明 ${JSON.stringify(oldValue)} vs 在册 ${JSON.stringify(issue.fragment[field])}——按在册原值重提`);
  if (isDeepStrictEqual(oldValue, newValue)) fail("NO_FACT_CHANGE", `${field} 新旧值相同=事实未变：仅换版必失败（硬验收）`);
  if (typeof c.reason !== "string" || !c.reason.trim()) fail("CHANGE_ARGS", `${field} 缺修改理由`);
  const isNumeric = typeof oldValue === "number" || typeof newValue === "number";
  if (isNumeric && !c.calculationProofId && !(typeof c.estimateBasis === "string" && c.estimateBasis.trim() && Array.isArray(c.evidenceRefs) && c.evidenceRefs.length))
    fail("CALC_PROOF_REQUIRED", `数字变化须给计算凭证（calculationProofId）或明确估计口径+来源（estimateBasis+evidenceRefs）：${field}`);
  return { field, oldValue, newValue, reason: c.reason, evidenceRefs: c.evidenceRefs ?? [], ...(c.calculationProofId ? { calculationProofId: c.calculationProofId } : {}), ...(c.estimateBasis ? { estimateBasis: c.estimateBasis } : {}) };
}

/**
 * 生成修改提议（建议，不生效）：校验旧值/白名单/数字凭证，输出绑定用 proposalHash。
 * issue 须为当前视图中的在册问题（含 issueId/issueRevision/fragment）。
 */
export function proposeIssueChange({ issue, feedbackText, changes, materialPatch = null } = {}) {
  if (!issue?.issueId || !Number.isSafeInteger(issue.issueRevision)) fail("CHANGE_ARGS", "issue 必须是在册问题（含 issueId/issueRevision）");
  if (!Array.isArray(changes) || changes.length === 0) fail("CHANGE_EMPTY", "变更集为空=事实未变：来源不足或意见歧义不得改事实");
  const clean = changes.map((c) => validateChange(issue, c));
  const proposal = {
    issueId: issue.issueId, expectedRevision: issue.issueRevision,
    changes: clean, materialPatch,
    feedbackText: typeof feedbackText === "string" ? feedbackText : null, // 人工原意见留痕（不是证据，不替代 evidenceRefs）
  };
  return { ...proposal, proposalHash: proposalHashOf(proposal) };
}

/** 素材镜像校验：pack 存在时，镜像字段变更必须在 materialPatch 同步；数字字段变更须有明细更正 */
function checkMaterialSync(materialKey, hasPack, changes, materialPatch) {
  if (!hasPack) {
    if (materialPatch) fail("MATERIAL_MISSING", `素材包 materials/${materialKey} 不存在却给了 materialPatch——无基可改（先补素材或登记资料缺口）`);
    return;
  }
  const mu = materialPatch?.manifestUpdates ?? {};
  const dc = materialPatch?.detailCorrections ?? [];
  for (const c of changes) {
    if (MANIFEST_MIRROR_FIELDS.has(c.field) && !(c.field in mu))
      fail("MATERIAL_SYNC_REQUIRED", `改了镜像字段 ${c.field} 但 materialPatch.manifestUpdates 未同步——素材和问题包必须同版（硬验收）`);
    if ((typeof c.oldValue === "number" || typeof c.newValue === "number") && dc.length === 0)
      fail("MATERIAL_SYNC_REQUIRED", `改了数字字段 ${c.field} 但 materialPatch.detailCorrections 为空——明细须留更正痕（原值/原因/证据）`);
  }
}
/**
 * 应用修改（权威提交）：
 * → { issueId, issueRevision, packageRevision, packVersionId, duplicate, affected }
 * 无授权 → { state:'waiting_human', code:'AUTHORIZATION_REQUIRED', proposalHash }（不抛、不生效）
 */
export function applyIssueChange({ runDir, projectRoot, operationId, proposal, authorizationRef, controlContext, now } = {}) {
  assertControlContext(controlContext); // 伪造/代次过期/已停止在此炸出（写前重核持久态）
  if (!isV3Run(runDir)) fail("NOT_V3_RUN", "非 v3 模式 run——先迁移（副本固化基座）再启用受控修改");
  if (typeof operationId !== "string" || !operationId.trim()) fail("CHANGE_ARGS", "operationId 必填（幂等去重键）");
  if (!proposal?.issueId || !Array.isArray(proposal.changes) || !proposal.changes.length) fail("CHANGE_ARGS", "proposal 形态不全");
  const proposalHash = proposalHashOf(proposal);
  // 重放短路（在授权与状态校验之前）：同 operationId 的 change 事件已落账——
  // 同 proposalHash 按已提交内容原样回报（duplicate，不因当前修订前进误报 STALE）；异 proposalHash 报冲突。
  const prior = readIssueEvents(runDir).events.find((e) => e.type === "change" && e.operationId === operationId);
  if (prior) {
    if (prior.payload?.proposalHash === proposalHash) {
      const p = prior.payload;
      return { issueId: p.issueId, issueRevision: p.newIssueRevision, packageRevision: p.newPackageRevision, packVersionId: p.materialBinding?.packVersionId ?? null, duplicate: true, affected: p.affected ?? [], projectionStale: false, materialSyncStale: false };
    }
    fail("CHANGE_OPERATION_CONFLICT", `operationId=${operationId} 已提交过不同提议（旧 proposalHash ${prior.payload?.proposalHash?.slice(0, 12)}…）——同 ID 异内容拒绝`);
  }
  const auth = requireTrustedDecision({
    runDir, authorizationRef, action: CHANGE_ACTION,
    targetHash: hashAuthorizationTarget(changeTargetOf(proposal.issueId)), proposalHash,
  });
  if (!auth.ok) return { state: "waiting_human", code: "AUTHORIZATION_REQUIRED", proposalHash, reason: auth.reason };

  const view = readIssueView({ runDir }); // 权威头：过期视图不得提交
  const issue = view.issues.get(proposal.issueId);
  if (!issue) fail("ISSUE_NOT_FOUND", `未知问题 ${proposal.issueId}`);
  if (proposal.expectedRevision !== issue.issueRevision)
    fail("CHANGE_REVISION_STALE", `提议基于 v${proposal.expectedRevision}，当前 v${issue.issueRevision}——按最新事实重提（旧提议不套新版）`);
  const changes = proposal.changes.map((c) => validateChange(issue, c)); // 旧值/白名单复核（权威头口径）

  const materialKey = issue.fragment?.sourceClues?.[0] ?? issue.issueId;
  const liveDir = packDirOfKey(projectRoot, materialKey);
  const liveManifestPath = join(liveDir, "manifest.json");
  const hasPack = existsSync(liveManifestPath);
  checkMaterialSync(materialKey, hasPack, changes, proposal.materialPatch);

  const at = now ?? new Date().toISOString();
  const bindingsAdded = [];
  let packVersionId = null;
  let prepared = null;
  if (hasPack) {
    // 基线固化：首次修改前把当前活动包原样冻结为 MP-1（旧值留历史，旧任务恢复按原 binding 读旧版）
    if (listPackVersions(projectRoot, materialKey).length === 0) {
      const base = freezeBaseline(projectRoot, materialKey, { now: at });
      if (base) bindingsAdded.push({ issueId: issue.issueId, issueRevision: issue.issueRevision, packVersionId: base.packVersionId, materialKey, manifestPath: join(base.dir, "manifest.json"), detailPath: join(base.dir, "detail.jsonl"), sourceHashes: base.sourceHashes });
    }
    // 新版内容：manifestUpdates 覆盖 + detailCorrections 逐条匹配应用（原值/原因/证据进 corrections.jsonl）
    const curManifest = JSON.parse(readFileSync(liveManifestPath, "utf-8"));
    const curDetailPath = join(liveDir, "detail.jsonl");
    const curDetailText = existsSync(curDetailPath) ? readFileSync(curDetailPath, "utf-8") : "";
    const curRows = curDetailText.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
    // 确定性内容纪律：版本 manifest 不嵌入墙钟（updatedAt 沿用上版）——内容=(在册态+proposal)的纯函数，
    // 崩溃后重放生成逐字节相同内容，prepare 幂等复用才成立；提交时点由 change 事件 at 承载。
    const newManifest = { ...curManifest, ...(proposal.materialPatch?.manifestUpdates ?? {}), revision: (curManifest.revision ?? 1) + 1, updatedAt: curManifest.updatedAt ?? at };
    const newRows = curRows.map((r) => ({ ...r }));
    const corrections = [];
    for (const [i, dc] of (proposal.materialPatch?.detailCorrections ?? []).entries()) {
      if (!dc?.field) fail("CORRECTION_SHAPE", `detailCorrections[${i}] 缺 field`);
      let hits = 0;
      for (const [ri, row] of newRows.entries()) {
        if (dc.table && row_table(row) !== dc.table) continue;
        if (isDeepStrictEqual(row[dc.field], dc.oldValue)) {
          newRows[ri] = { ...row, [dc.field]: dc.newValue };
          corrections.push({ rowIndex: ri, table: row_table(row), field: dc.field, oldValue: dc.oldValue, newValue: dc.newValue, reason: dc.reason ?? null, evidenceRefs: dc.evidenceRefs ?? [], ...(dc.calculationProofId ? { calculationProofId: dc.calculationProofId } : {}) });
          hits++;
        }
      }
      if (hits === 0) fail("CORRECTION_NO_MATCH", `detailCorrections[${i}] 在明细中找不到 ${dc.field}=${JSON.stringify(dc.oldValue)}（表 ${dc.table ?? "任意"}）——不凭空更正`);
    }
    // 版本号绑定目标业务修订（MP-<新issueRevision>）：确定性分配——崩溃后重放算出同一版本号，
    // preparePackVersion 幂等复用已备目录，不产生鬼版本（区别于「扫目录取下一号」的非确定分配）。
    packVersionId = `MP-${issue.issueRevision + 1}`;
    prepared = preparePackVersion({ projectRoot, materialKey, packVersionId, manifest: newManifest, detailRows: newRows, corrections });
    bindingsAdded.push({ issueId: issue.issueId, issueRevision: issue.issueRevision + 1, packVersionId, materialKey, manifestPath: prepared.manifestPath, detailPath: prepared.detailPath, sourceHashes: prepared.sourceHashes });
  }

  const newFragment = { ...issue.fragment };
  for (const c of changes) newFragment[c.field] = c.newValue;
  newFragment.revisionNote = `C03 受控修改 ${operationId}（${changes.map((c) => c.field).join("/")}）`;
  const newIssue = { ...issue, issueRevision: issue.issueRevision + 1, fragment: newFragment, factsFp: sha(JSON.stringify(newFragment)).slice(0, 16), updatedAt: at };
  const pkg = view.packages.get(issue.packageId);
  const newPkg = pkg ? {
    ...pkg, issueRevision: newIssue.issueRevision, packageRevision: pkg.packageRevision + 1,
    state: "编制中", approvals: [], // 旧批准整体失效（不物理删除，移 invalidApprovals 留痕）
    invalidApprovals: [...(pkg.invalidApprovals ?? []), ...(pkg.approvals ?? []).map((a) => ({ ...a, invalidatedAt: at, invalidateReason: `C03 人审改动事实（${operationId}），旧批准失效` }))],
    updatedAt: at, seq: (pkg.seq ?? 0) + 1,
  } : null;
  const payload = {
    issueId: issue.issueId, packageId: issue.packageId ?? null, operationId,
    expectedRevision: proposal.expectedRevision, newIssueRevision: newIssue.issueRevision,
    newPackageRevision: newPkg?.packageRevision ?? null,
    oldFactsFp: issue.factsFp, newFactsFp: newIssue.factsFp,
    changes, materialPatch: proposal.materialPatch ?? null, feedbackText: proposal.feedbackText ?? null,
    materialBinding: prepared ? bindingsAdded.at(-1) : null, bindingsAdded,
    invalidatedApprovals: pkg?.approvals ?? [],
    authorizationRef: { decisionId: authorizationRef.decisionId },
    newIssue, pkgFull: newPkg, proposalHash, affected: newPkg ? [newPkg.packageId] : [],
  };
  let r;
  try {
    r = submitIssueEvent({ runDir, type: "change", operationId, payload, at });
  } catch (e) {
    if (e.code === "CHANGE_OPERATION_CONFLICT") throw e;
    throw e;
  }
  let projectionStale = false;
  try { rebuildProjections(runDir, { now: at }); } catch { projectionStale = true; }
  let materialSyncStale = false;
  if (prepared) {
    try { syncLivePack(projectRoot, materialKey, packVersionId); } catch { materialSyncStale = true; } // 活动目录同步失败不推翻 commit；权威绑定指向版本目录
  }
  // C11-OI-1 合并修（merge §6.4）：事实变更提交后同步刷新 S3 派生的片段文件——S4 幂等续跑按新事实收敛，
  // 不再拿旧 frag 撞 N1；只在片段文件已存在时刷新（S3 写过才刷），不新建。
  let fragmentStale = false;
  if (!r.duplicate) {
    try {
      const fragPath = join(projectRoot, "issues", `frag-${issue.issueId}.json`);
      if (existsSync(fragPath)) writeFileSync(fragPath, JSON.stringify(newIssue.fragment, null, 2), "utf-8");
    } catch { fragmentStale = true; }
  }
  if (r.duplicate) return { issueId: issue.issueId, issueRevision: newIssue.issueRevision, packageRevision: newPkg?.packageRevision ?? null, packVersionId, duplicate: true, affected: payload.affected, projectionStale, materialSyncStale };
  return { issueId: issue.issueId, issueRevision: newIssue.issueRevision, packageRevision: newPkg?.packageRevision ?? null, packVersionId, duplicate: false, affected: payload.affected, projectionStale, materialSyncStale, fragmentStale };
}

const row_table = (row) => row?.table ?? "_default";

/**
 * 冻结绑定解析（§3.1）：按 {issueId, issueRevision, packVersionId, atSeq} 从权威视图找绑定并核文件 hash。
 * 缺/不匹配/文件被篡改 → MATERIAL_VERSION_MISMATCH；不自动补当前版本。
 */
export function resolveMaterialPackVersion({ runDir, projectRoot, issueId, issueRevision, packVersionId, atSeq } = {}) {
  const view = readIssueView({ runDir, atSeq: atSeq ?? undefined });
  const bindings = view.materialBindings.get(issueId) ?? [];
  const hit = bindings.find((b) => b.issueRevision === issueRevision && b.packVersionId === packVersionId);
  if (!hit) fail("MATERIAL_VERSION_MISMATCH", `无绑定 ${issueId}@issue-v${issueRevision}/pack-${packVersionId}（已登记：${bindings.map((b) => `v${b.issueRevision}/${b.packVersionId}`).join("、") || "无"}）——不自动补当前版本`);
  const manP = hit.manifestPath, detP = hit.detailPath;
  if (!existsSync(manP) || !existsSync(detP)) fail("MATERIAL_VERSION_MISMATCH", `绑定文件缺失：${manP} / ${detP}`);
  const actual = [sha256(readFileSync(manP)), sha256(readFileSync(detP))];
  if (actual[0] !== hit.sourceHashes[0] || actual[1] !== hit.sourceHashes[1])
    fail("MATERIAL_VERSION_MISMATCH", `绑定文件 hash 不符（篡改痕迹）：${packVersionId}`);
  return { materialKey: hit.materialKey, packVersionId: hit.packVersionId, manifestPath: manP, detailPath: detP, sourceHashes: [...hit.sourceHashes] };
}

// 供排障：版本目录真实路径（不入权威判定，仅供测试/人工核查定位）
export { packVersionDir };
