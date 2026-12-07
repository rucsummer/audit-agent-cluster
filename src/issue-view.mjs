// C03 §3.1 权威视图与兼容投影：
// - readIssueView：重放 issue-events-v3.jsonl（可有迁移基座 issue-base-v3.json）得权威状态；
//   atSeq 冻结读取（缺省=最新头）；事件载荷携带完整事后对象（newIssue/pkgFull/defect），应用=替换。
// - 投影重建：旧账文件（issue-packages.jsonl / defects.jsonl）只是可重建兼容投影，末行记 appliedSeq；
//   判门读者不读投影（读视图），投影落后只能重建、不得作批准依据（§3.1）。
// - migrateRunToV3：旧运行迁移只在副本操作——源目录只读零改动；无可靠旧账拒绝自动迁移。
// 依赖方向纪律：本模块只依赖 issue-events/artifact-snapshot，不回引 issue-package/defect-registry
// （那两个模块的 v3 读路径委托本模块；回引即成环）。投影文件名是稳定契约串，与源模块保持一致由测试守。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { BASE_FILE, EVENTS_FILE, isV3Run, readIssueEvents } from "./issue-events.mjs";

// 与 issue-package.mjs PACKAGES_FILE / defect-registry.mjs DEFECTS_FILE 同串（测试守同步，防漂移成第二权威）
export const PACKAGES_PROJECTION_FILE = "issue-packages.jsonl";
export const DEFECTS_PROJECTION_FILE = "defects.jsonl";

const sha256 = (s) => createHash("sha256").update(String(s), "utf-8").digest("hex");

export class IssueViewError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new IssueViewError(code, `[${code}] ${message}`); };

/** 基座载入：无基座=genesis 空态；有基座须自报 commitSeq=0 且字段形态齐全（坏基座 fail-closed）。 */
function loadBase(runDir) {
  const file = join(runDir, BASE_FILE);
  if (!existsSync(file)) return { commitSeq: 0, issues: new Map(), packages: new Map(), defects: new Map(), materialBindings: new Map(), baseHash: null };
  let base;
  try { base = JSON.parse(readFileSync(file, "utf-8")); }
  catch (e) { fail("BASE_CORRUPT", `迁移基座不可解析（fail-closed）：${e.message}`); }
  if (base?.schemaVersion !== 1 || base.commitSeq !== 0 || !Array.isArray(base.issues) || !Array.isArray(base.packages) || !Array.isArray(base.defects))
    fail("BASE_CORRUPT", "迁移基座形态不符（schemaVersion/commitSeq/issues/packages/defects 必填）");
  return {
    commitSeq: 0,
    issues: new Map(base.issues.map((i) => [i.issueId, i])),
    packages: new Map(base.packages.map((p) => [p.packageId, p])),
    defects: new Map(base.defects.map((d) => [d.defectId, d])),
    materialBindings: new Map((base.materialBindings ?? []).map((b) => [b.issueId, [...(b.bindings ?? [])]])),
    baseHash: sha256(readFileSync(file, "utf-8")),
  };
}

/**
 * 权威视图：{commitSeq, issues, packages, approvals, defects, materialBindings, truncated, headHash}
 * approvals 从包当前状态派生（同 currentApproval 口径：只认绑定当前 packageRevision 的人工账）——
 * 旧批准失效不靠另账，靠包对象换版后 approvals 清空+invalidApprovals 留痕（事件载荷携带）。
 */
export function readIssueView({ runDir, atSeq } = {}) {
  if (!isV3Run(runDir)) fail("NOT_V3_RUN", `${runDir} 非 v3 模式（无 ${EVENTS_FILE}/${BASE_FILE}）——旧 run 走旧账路径，不混跑`);
  const state = loadBase(runDir);
  const { events, truncated } = readIssueEvents(runDir); // 链断裂在中段即抛 CHAIN_CORRUPT
  for (const ev of events) {
    if (atSeq != null && ev.commitSeq > atSeq) break; // 冻结读取：只放到指定序号
    const p = ev.payload ?? {};
    switch (ev.type) {
      case "register":
        if (p.issue?.issueId) state.issues.set(p.issue.issueId, p.issue);
        if (p.pkg?.packageId) state.packages.set(p.pkg.packageId, p.pkg);
        break;
      case "change":
        if (p.newIssue?.issueId) state.issues.set(p.newIssue.issueId, p.newIssue);
        if (p.pkgFull?.packageId) state.packages.set(p.pkgFull.packageId, p.pkgFull);
        for (const b of p.bindingsAdded ?? []) {
          const list = state.materialBindings.get(b.issueId) ?? [];
          if (!list.some((x) => x.issueRevision === b.issueRevision && x.packVersionId === b.packVersionId)) list.push(b);
          state.materialBindings.set(b.issueId, list);
        }
        break;
      case "package_transition": case "review": case "approval": case "invalidate":
        if (p.pkgFull?.packageId) state.packages.set(p.pkgFull.packageId, p.pkgFull);
        break;
      case "defect_register": case "defect_transition":
        if (p.defect?.defectId) state.defects.set(p.defect.defectId, p.defect);
        break;
      default: break; // 未知类型已被提交器类型闸挡住；防御性跳过
    }
    state.commitSeq = ev.commitSeq;
  }
  const approvals = new Map();
  for (const pkg of state.packages.values()) {
    const cur = (pkg.approvals ?? []).find((a) => a.packageRevision === pkg.packageRevision);
    if (cur) approvals.set(pkg.packageId, cur);
  }
  const headHash = events.length ? events.at(-1).eventHash : null;
  return { commitSeq: state.commitSeq, issues: state.issues, packages: state.packages, approvals, defects: state.defects, materialBindings: state.materialBindings, truncated, headHash, baseHash: state.baseHash };
}

/** 原子写（tmp+rename；内容回读校验后才落位——防崩溃半写投影） */
function writeAtomic(file, text) {
  mkdirSync(join(file, ".."), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, text, "utf-8");
  if (readFileSync(tmp, "utf-8") !== text) fail("PROJECTION_WRITE_VERIFY", `投影回读不符：${file}`);
  renameSync(tmp, file);
}

/**
 * 兼容投影重建（幂等）：把权威视图落成旧格式账文件。
 * - issue-packages.jsonl：全量重写（issue/package 行 + projection-meta）。
 * - defects.jsonl：保留机制行（review-attempt/pending/consume/resolve——复核预算与幂等键的现行存储），
 *   业务缺陷行由视图全量替换；无缺陷且无机制行则不建文件。
 * → { appliedSeq, packagesFile, defectsFile|null }
 */
export function rebuildProjections(runDir, { now } = {}) {
  const view = readIssueView({ runDir });
  const at = now ?? new Date().toISOString();
  const meta = { op: "projection-meta", appliedSeq: view.commitSeq, headHash: view.headHash, authoritative: EVENTS_FILE, at };
  const pkgLines = [];
  for (const issue of view.issues.values()) pkgLines.push(JSON.stringify({ op: "issue", issue, at: issue.updatedAt ?? at }));
  for (const pkg of view.packages.values()) pkgLines.push(JSON.stringify({ op: "package", pkg, at: pkg.updatedAt ?? at }));
  pkgLines.push(JSON.stringify(meta));
  const packagesFile = join(runDir, PACKAGES_PROJECTION_FILE);
  writeAtomic(packagesFile, pkgLines.join("\n") + "\n");

  const defectsFile = join(runDir, DEFECTS_PROJECTION_FILE);
  const MECHANISM_OPS = new Set(["review-attempt", "pending", "resolve", "consume"]);
  let mechanism = [];
  if (existsSync(defectsFile)) {
    for (const line of readFileSync(defectsFile, "utf-8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      let rec = null;
      try { rec = JSON.parse(line); } catch { continue; } // 旧坏尾行：投影重建天然修复（权威在事件）
      if (MECHANISM_OPS.has(rec?.op)) mechanism.push(line);
    }
  }
  const defectLines = [...view.defects.values()].map((d) => JSON.stringify({ op: "defect", defect: d, at: d.updatedAt ?? at }));
  let defectsFileWritten = null;
  if (mechanism.length || defectLines.length) {
    writeAtomic(defectsFile, [...mechanism, ...defectLines, JSON.stringify(meta)].join("\n") + "\n");
    defectsFileWritten = defectsFile;
  }
  return { appliedSeq: view.commitSeq, packagesFile, defectsFile: defectsFileWritten };
}

/** 旧格式重放（迁移用；与 issue-package 读口径同义但独立实现——防循环依赖+冻结迁移时点口径） */
function replayLegacyPackages(text) {
  const issues = new Map(); const packages = new Map(); let seq = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec; try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.op === "issue" && rec.issue?.issueId) { seq = Math.max(seq, rec.issue.seq ?? 0); issues.set(rec.issue.issueId, rec.issue); }
    else if (rec?.op === "package" && rec.pkg?.packageId) { seq = Math.max(seq, rec.pkg.seq ?? 0); packages.set(rec.pkg.packageId, rec.pkg); }
  }
  return { issues, packages, seq };
}
function replayLegacyDefects(text) {
  const defects = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let rec; try { rec = JSON.parse(line); } catch { continue; }
    if (rec?.op === "defect" && rec.defect?.defectId) defects.set(rec.defect.defectId, rec.defect);
  }
  return defects;
}

/**
 * 旧运行迁移（只在副本；源目录只读零改动）：
 * 固化旧 issues/packages/开放与已决缺陷为基座（记源文件 hash 供对账），建空事件账，重建首份投影。
 * 拒绝：源已是 v3 / 目标已是 v3 / 源缺问题账文件（无可靠旧值不自动迁移，§3.1）。
 * → { ok, baseFile, counts:{issues,packages,defects}, sourceHashes }
 */
export function migrateRunToV3({ sourceRunDir, targetRunDir, now } = {}) {
  if (!sourceRunDir || !targetRunDir) fail("MIGRATE_ARGS", "sourceRunDir/targetRunDir 必填");
  if (isV3Run(sourceRunDir)) fail("MIGRATE_SOURCE_ALREADY_V3", "源已是 v3 模式——迁移只适用于旧账 run");
  if (isV3Run(targetRunDir)) fail("MIGRATE_TARGET_ALREADY_V3", "目标已有 v3 文件——不覆盖既有事件");
  const srcPkg = join(sourceRunDir, PACKAGES_PROJECTION_FILE);
  if (!existsSync(srcPkg)) fail("MIGRATE_NO_LEDGER", `源缺问题账 ${PACKAGES_PROJECTION_FILE}——无可靠旧值，拒绝自动迁移`);
  const pkgRaw = readFileSync(srcPkg, "utf-8");
  const { issues, packages } = replayLegacyPackages(pkgRaw);
  const srcDef = join(sourceRunDir, DEFECTS_PROJECTION_FILE);
  const defRaw = existsSync(srcDef) ? readFileSync(srcDef, "utf-8") : "";
  const defects = replayLegacyDefects(defRaw);
  const sourceHashes = { packages: sha256(pkgRaw), ...(defRaw ? { defects: sha256(defRaw) } : {}) };
  mkdirSync(targetRunDir, { recursive: true });
  const base = {
    schemaVersion: 1, commitSeq: 0, frozenAt: now ?? new Date().toISOString(),
    migratedFrom: sourceHashes,
    issues: [...issues.values()], packages: [...packages.values()], defects: [...defects.values()], materialBindings: [],
  };
  const baseFile = join(targetRunDir, BASE_FILE);
  writeFileSync(baseFile, JSON.stringify(base, null, 1), "utf-8");
  writeFileSync(join(targetRunDir, EVENTS_FILE), "", "utf-8"); // 空事件账（基座先落所以不走 initIssueEvents 的前置检查，事件序从 1 起）
  rebuildProjections(targetRunDir, { now });
  return { ok: true, baseFile, counts: { issues: issues.size, packages: packages.size, defects: defects.size }, sourceHashes };
}
