// 合并 §6.3 受控接合服务：pi-ctl amend（旧 S3 账人工改判）与 V3 权威事件链的统一入口。
// 纪律：
// - 双模式：isV3Run(runDir) 判定。旧 run 保留原 amend 语义（supersede 留痕/快照同步/机读闸 fail-closed/
//   同结论幂等/升档从活动素材 manifest 回填），但写前必须核控制上下文（控制权/代次/停止栅栏）。
// - V3 run：expectedCheckRevision 乐观并发 + 可信授权（requireTrustedDecision，授权缺失/未知一律
//   waiting_human 停止，不自动标 human、不回退 legacy）+ 冻结素材绑定（resolveMaterialPackVersion）。
//   只有提交的 invalidate 事件生效；旧批准同时失效（移 invalidApprovals 留痕，不物理删除、不原地擦
//   历史 confirmed——s3-checks 账 append-only 全留痕）。
// - 升档（→confirmed/finding）须 facts/evidence/trail/detailTables 齐套；V3 只从冻结素材版本回填，
//   不无条件读活动 manifest。
// - p6-apply-* / reclassify-checks / 未跟踪 rescue 脚本在适配完成前对 V3 账必须写入拒绝：
//   统一走 assertLegacyWriteAllowed 闸（接线进各脚本前，本闸先供测试与调用方使用）。
// - 失败一律抛 CheckAmendError（带 code），不输出伪 success。
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJSON } from "./artifact-snapshot.mjs";
import { isV3Run, readIssueEvents, submitIssueEvent } from "./issue-events.mjs";
import { readIssueView, rebuildProjections } from "./issue-view.mjs";
import { assertControlContext } from "./control-context.mjs";
import { hashAuthorizationTarget, requireTrustedDecision } from "./human-authorization.mjs";
import { resolveMaterialPackVersion } from "./issue-change.mjs";
import { appendCheck, readChecks, validateCheck, writeHumanFiles, CONCLUSIONS } from "../scripts/flow2-s3.mjs";

export class CheckAmendError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new CheckAmendError(code, `[${code}] ${message}`); };
const sha256 = (s) => createHash("sha256").update(String(s)).digest("hex");

/** 授权动作与目标口径：record/require 两侧必须共用本实现（禁止各算各的） */
export const AMEND_ACTION = "check.amend";
export const amendTargetOf = (checkId) => `check://${checkId}`;

/**
 * 旧救场脚本写入闸：p6-apply-* / reclassify-checks / 未跟踪 rescue 脚本在适配完成前
 * 对 V3 账一律写入拒绝（只读建议可保留）。适配完成后由受控接合 amendCheck 承接。
 */
export function assertLegacyWriteAllowed(runDir, { tool = "legacy-script" } = {}) {
  if (isV3Run(runDir))
    fail("V3_WRITE_REFUSED", `${tool} 对 V3 账写入拒绝：amend/重分类须经受控接合 amendCheck（授权+事件提交），脚本直写通道已关闭`);
  return { ok: true };
}

/** 核查单修订号 = 账内该 key 的入账行数（op=check 首记为 1，每次 supersede +1；append-only 不改历史） */
export function checkRevisionOf(runDir, programId, checkId) {
  const p = join(runDir, "s3-checks.jsonl");
  if (!existsSync(p)) return 0;
  const key = `${programId}|${checkId}`;
  let n = 0;
  for (const line of readFileSync(p, "utf-8").split(/\r?\n/).filter(Boolean)) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (`${rec?.rec?.programId}|${rec?.rec?.checkId}` === key) n++;
  }
  return n;
}

/** 改判提议指纹：绑定 目标（checkId/programId）+ 基修订 + 提议内容——批的是「这一版」。
 *  不含 from（当时结论）：from 由 expectedCheckRevision 唯一确定（修订即状态）；若把 live 的 prev.conclusion
 *  算进去，提交后 from 已变，重放会算出不同指纹而误报冲突（幂等短路必须按已提交载荷的同一口径算）。 */
export function amendProposalHashOf({ checkId, programId, expectedCheckRevision, proposal }) {
  // 闸字段（主体/负面影响/后果证据/存疑依据）：只在提议显式给出时才进指纹——
  // 不带的旧提议指纹不变（历史事件重放幂等短路按同口径算，不因升级误报冲突）；带了则批准即绑定其内容。
  const GATE_KEYS = ["subjectEntity", "negativeImpact", "consequenceEvidence", "doubtBasis"];
  const gate = Object.fromEntries(GATE_KEYS.filter((k) => proposal[k] !== undefined).map((k) => [k, proposal[k]]));
  return sha256(canonicalJSON({
    checkId, programId, expectedCheckRevision: expectedCheckRevision ?? null,
    to: proposal.to, reason: proposal.reason,
    gap: proposal.gap ?? null, exclusion: proposal.exclusion ?? null, searchScope: proposal.searchScope ?? null,
    ...(Object.keys(gate).length ? { gate } : {}),
  }));
}

/** 快照同步（原 pi-ctl amend 语义：快照是 lane 原始回执存档，改判后结论同步+留痕；找不到不阻断——账为准） */
function syncSnapshot(runDir, checkId, to, reason) {
  const snapDir = join(runDir, "flow2-s3-snaps");
  if (!existsSync(snapDir)) return null;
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
    return p;
  }
  return null;
}

/** 升档成套字段回填——旧 run：活动素材 manifest（原语义）；返回被回填的字段名列表 */
function backfillFromLiveManifest(rec, projectRoot, checkId) {
  const manPath = join(projectRoot, "materials", `ISS-${String(checkId).replace(/[^\w-]/g, "")}`, "manifest.json");
  if (!existsSync(manPath)) return [];
  const filled = [];
  try {
    const man = JSON.parse(readFileSync(manPath, "utf-8"));
    if (!(rec.trail ?? []).length && (man.trail ?? []).length) { rec.trail = man.trail; filled.push("trail"); }
    if (!(rec.detailTables ?? []).length && (man.details ?? []).length) { rec.detailTables = man.details; filled.push("detailTables"); }
    if (!String(rec.facts ?? "").trim() && String(man.facts ?? "").trim()) { rec.facts = man.facts; filled.push("facts"); }
    if (!(rec.evidence ?? []).length && (man.evidence ?? []).length) { rec.evidence = man.evidence; filled.push("evidence"); }
  } catch { /* 读不动不补，闸照样拦 */ }
  return filled;
}

/** 升档成套字段回填——V3：只从冻结素材版本回填（绑定解析+hash 核验），不读活动 manifest */
function backfillFromFrozenPack(rec, { runDir, projectRoot, issueId }) {
  const view = readIssueView({ runDir });
  const bindings = view.materialBindings.get(issueId) ?? [];
  if (!bindings.length)
    fail("MATERIAL_VERSION_MISMATCH", `升档回填无冻结素材绑定：${issueId} 无任何 materialBinding——V3 不读活动 manifest 凑数`);
  const latest = bindings.at(-1); // 绑定按事件序追加，末位=最近冻结版
  const resolved = resolveMaterialPackVersion({
    runDir, projectRoot, issueId, issueRevision: latest.issueRevision, packVersionId: latest.packVersionId,
  }); // 文件缺失/hash 篡改在此炸出（fail-closed）
  const man = JSON.parse(readFileSync(resolved.manifestPath, "utf-8"));
  const filled = [];
  if (!(rec.trail ?? []).length && (man.trail ?? []).length) { rec.trail = man.trail; filled.push("trail"); }
  if (!(rec.detailTables ?? []).length && (man.details ?? []).length) { rec.detailTables = man.details; filled.push("detailTables"); }
  if (!String(rec.facts ?? "").trim() && String(man.facts ?? "").trim()) { rec.facts = man.facts; filled.push("facts"); }
  if (!(rec.evidence ?? []).length && (man.evidence ?? []).length) { rec.evidence = man.evidence; filled.push("evidence"); }
  return { filled, packVersionId: resolved.packVersionId };
}

const needsFullSet = (to) => to === "confirmed" || to === "finding";

/**
 * 受控改判（统一入口）。
 * proposal = { to, reason, gap?, exclusion?, searchScope? }（to ∈ CONCLUSIONS）。
 * → { checkRevision, issueRevision, packageRevision, affected, duplicate, proposalHash, warnings }
 * 授权缺失/未知（V3）→ { state:"waiting_human", code:"AUTHORIZATION_REQUIRED", proposalHash }（不抛、不生效）。
 */
export async function amendCheck({
  runDir, projectRoot, checkId, programId: programIdArg, expectedCheckRevision,
  proposal, authorizationRef, controlContext, operationId, now,
} = {}) {
  assertControlContext(controlContext); // 写前核控制权/代次/停止栅栏（伪造/过期/停止在此炸出）
  if (typeof operationId !== "string" || !operationId.trim()) fail("AMEND_ARGS", "operationId 必填（幂等去重键）");
  if (!checkId || !proposal?.to || !proposal?.reason) fail("AMEND_ARGS", "checkId 与 proposal.{to,reason} 必填");
  const root = projectRoot ? resolve(projectRoot) : controlContext.projectRoot;
  if (projectRoot && controlContext.projectRoot && resolve(projectRoot) !== controlContext.projectRoot)
    fail("CONTROL_PROJECT_MISMATCH", `项目根不符：控制上下文 ${controlContext.projectRoot} vs 本次 ${resolve(projectRoot)}`);
  const programId = programIdArg ?? String(checkId).match(/^(P\d+)/)?.[1];
  if (!programId) fail("AMEND_ARGS", "programId 缺省且无法从 checkId 推（须 P 编号起首）");
  if (!CONCLUSIONS.includes(proposal.to)) fail("AMEND_ARGS", `非法结论 ${proposal.to}（只接受 ${CONCLUSIONS.join("/")}）`);

  const v3 = isV3Run(runDir);
  const key = `${programId}|${checkId}`;
  const prev = readChecks(runDir).get(key);
  if (!prev) fail("CHECK_NOT_FOUND", `账内无 ${key}`);
  const curRevision = checkRevisionOf(runDir, programId, checkId);
  const at = now ?? new Date().toISOString();

  const proposalHash = amendProposalHashOf({ checkId, programId, expectedCheckRevision, proposal });

  if (v3) {
    // operationId 幂等纪律在最前（写去重键优先于业务幂等）：同 ID 同提议=duplicate；同 ID 异内容=冲突
    const prior = readIssueEvents(runDir).events.find((e) => e.type === "invalidate" && e.operationId === operationId);
    if (prior) {
      const p = prior.payload?.checkAmend;
      if (p && prior.payload.proposalHash === proposalHash)
        return { duplicate: true, checkRevision: p.checkRevision, issueRevision: p.issueRevision ?? null, packageRevision: p.packageRevision ?? null, affected: prior.payload.affected ?? [], proposalHash };
      fail("CHANGE_OPERATION_CONFLICT", `operationId=${operationId} 已提交过不同改判——同 ID 异内容拒绝，须用新 operationId`);
    }
    // 同结论幂等（新 operationId 但结论未变）：不生效、不要求授权、不落事件
    if (prev.conclusion === proposal.to) {
      const view = readIssueView({ runDir });
      const issue = prev.issueId ? view.issues.get(prev.issueId) : null;
      const pkg = issue ? view.packages.get(issue.packageId) : null;
      return { duplicate: true, checkRevision: curRevision, issueRevision: issue?.issueRevision ?? null, packageRevision: pkg?.packageRevision ?? null, affected: [], note: "同结论重复改判=幂等" };
    }
    // 乐观并发：expectedCheckRevision 必须命中当前修订（旧提议不套新版）
    if (expectedCheckRevision !== curRevision)
      fail("CHECK_REVISION_STALE", `提议基于 check-v${expectedCheckRevision}，当前 v${curRevision}——按最新账重提`);
    // 可信授权：授权缺失/未知一律停止（waiting_human），不自动标 human、不回退 legacy
    const auth = requireTrustedDecision({
      runDir, authorizationRef, action: AMEND_ACTION,
      targetHash: hashAuthorizationTarget(amendTargetOf(checkId)), proposalHash,
    });
    if (!auth.ok) return { state: "waiting_human", code: "AUTHORIZATION_REQUIRED", proposalHash, reason: auth.reason };
  } else if (prev.conclusion === proposal.to) {
    // 旧 run：同结论幂等（原语义保留）：不生效、不要求授权
    return { duplicate: true, checkRevision: curRevision, issueRevision: null, packageRevision: null, affected: [], note: "同结论重复改判=幂等" };
  }

  // 组装新账记录（supersede 语义：append-only，历史 confirmed 不原地擦掉）
  const rec = {
    ...prev, conclusion: proposal.to,
    at, jobId: `check-amend:${operationId}`,
    supersedes: { conclusion: prev.conclusion, jobId: prev.jobId, at: prev.at },
    note: `${prev.note ? prev.note + "；" : ""}【amend 人工改判 ${prev.conclusion}→${proposal.to}：${proposal.reason}】`,
  };
  // 主体闸/后果闸（2026-11-24 裁定）对人工改判同样生效：疑点→证实/合理性存疑时账内记录未必带主体标注、
  // 负面影响与实际后果证据（疑点档不强制），须由人工提议随附补齐——内容进提议哈希，授权即绑定这些内容；
  // 不附则过不了机读闸（不因人工授权放行）。只在提议显式给出时覆盖，账内已有的不抹。
  for (const k of ["subjectEntity", "negativeImpact", "consequenceEvidence", "doubtBasis"]) {
    if (proposal[k] !== undefined) rec[k] = proposal[k];
  }
  if (proposal.to === "insufficient") {
    if (!proposal.gap) fail("AMEND_ARGS", "改判 insufficient 须 proposal.gap（缺什么/找谁要）");
    rec.gap = proposal.gap;
  }
  if (proposal.to === "refuted") { // 主仓语义：正常核查/过程记录必须 refuted 并保留排除依据
    rec.exclusion = proposal.exclusion ?? rec.exclusion;
    rec.searchScope = proposal.searchScope ?? rec.searchScope;
    if (!rec.exclusion || !rec.searchScope) fail("AMEND_ARGS", "改判 refuted 须 exclusion 与 searchScope（或账内已有）");
  }

  // 升档齐套：facts/evidence/trail/detailTables 不齐先回填（V3 只认冻结素材版本），再被机读闸终验
  let materialVersion = rec.materialVersion ?? null;
  if (needsFullSet(proposal.to) && (!(rec.trail ?? []).length || !(rec.detailTables ?? []).length || !String(rec.facts ?? "").trim() || !(rec.evidence ?? []).length)) {
    if (v3) {
      if (!prev.issueId) fail("MATERIAL_VERSION_MISMATCH", `V3 升档须冻结素材绑定，但 ${key} 未关联 issue——不读活动 manifest`);
      const bf = backfillFromFrozenPack(rec, { runDir, projectRoot: root, issueId: prev.issueId });
      materialVersion = bf.packVersionId;
      rec.note = `${rec.note}【成套字段自冻结素材版本 ${bf.packVersionId} 回填：${bf.filled.join("/") || "无"}】`;
    } else {
      const filled = backfillFromLiveManifest(rec, root, checkId);
      if (filled.length) rec.note = `${rec.note}【成套字段自素材包 manifest 回填：${filled.join("/")}】`;
    }
  }
  rec.materialVersion = materialVersion; // 持久化：结论+对应 issueId+素材版本同账

  const v = validateCheck(programId, rec);
  if (!v.ok) fail("AMEND_GATE", `改判后过不了机读闸：${v.reason}`);

  // V3：包失效事件载荷（降档/撤回使底稿清单报告及批准失效；升档同样换版重来——同版纪律）
  let issueRevision = null, packageRevision = null, affected = [];
  if (v3) {
    const view = readIssueView({ runDir });
    const issue = prev.issueId ? view.issues.get(prev.issueId) : null;
    if (prev.issueId && !issue) fail("ISSUE_NOT_FOUND", `账载 issueId=${prev.issueId} 在权威视图不存在——停止，不按无问题处理`);
    issueRevision = issue?.issueRevision ?? null;
    let pkgFull = null;
    if (issue) {
      const pkg = view.packages.get(issue.packageId);
      if (pkg) {
        pkgFull = {
          ...pkg, issueRevision: (pkg.issueRevision ?? 0) + 1, packageRevision: pkg.packageRevision + 1, state: "编制中", approvals: [],
          invalidApprovals: [...(pkg.invalidApprovals ?? []), ...(pkg.approvals ?? []).map((a) => ({ ...a, invalidatedAt: at, invalidateReason: `check amend ${prev.conclusion}→${proposal.to}（${operationId}），旧批准失效` }))],
          updatedAt: at, seq: (pkg.seq ?? 0) + 1,
        };
        packageRevision = pkgFull.packageRevision;
        affected = [pkg.packageId];
      }
    }
    // 只有提交事件生效：先落事件，再刷新兼容投影与快照
    submitIssueEvent({
      runDir, type: "invalidate", operationId, at,
      payload: {
        checkAmend: {
          checkId, programId, key, from: prev.conclusion, to: proposal.to, reason: proposal.reason,
          checkRevision: curRevision + 1, issueRevision, packageRevision, materialVersion,
        },
        issueId: prev.issueId ?? null, pkgFull, affected, proposalHash,
        authorizationRef: { decisionId: authorizationRef.decisionId },
      },
    });
  }

  appendCheck(runDir, rec, "supersede"); // 兼容投影（双模式同账）
  let snapPatched = null;
  const warnings = [];
  try {
    snapPatched = syncSnapshot(runDir, checkId, proposal.to, proposal.reason);
  } catch (e) {
    warnings.push(`快照同步失败（账为准，不推翻提交）：${String(e.message ?? e)}`);
  }
  if (v3) rebuildProjections(runDir, { now: at });
  if (prev.issueId && !v3) warnings.push(`该条已入册问题包 ${prev.packageId ?? ""}/${prev.issueId}——包不自动撤销，须人工核对（S4/底稿引用一致性）`);
  writeHumanFiles(root, [...readChecks(runDir).values()]); // 人读件随写（finding 显示「合理性存疑」）
  try {
    const { whenXlsxIdle } = await import("../src/deliverables.mjs");
    await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx"));
    await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx"));
  } catch (e) { warnings.push(`人读件落盘待核：${String(e.message ?? e)}`); }

  return {
    duplicate: false, checkRevision: curRevision + 1, issueRevision, packageRevision,
    affected, proposalHash, snapshot: snapPatched, warnings,
  };
}
