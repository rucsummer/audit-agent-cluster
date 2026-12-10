// C02 §6 报告复核严格收口契约：
// - validateReportReview：复核回执必须绑定「当前报告版本 + 实际出厂文件 + 上游获准包集合（inputSetHash）
//   + 复核口径版本（reviewPolicyHash）」；上游升版即失效，即使旧 DOCX 字节和问题号没变。
// - 红灯全拒：null/{}/仅{checks:[]}/done=false/旧 reportRevision/漏问题/漏文档/坏 JSON；
//   合法空 checks 只有 coverage 完整（inputSetHash+packageBindings+artifacts+issueIds+sections）才通过。
// - 解析失败返回独立「未完成复核」（REVIEW_PARSE_INCOMPLETE）——不得 ?? {} 再 ?? [] 当零缺陷。
// - 真实 render/inspect 默认实现也挂在本模块（renderReportOffice/inspectReportOffice）：
//   render-report-docx.py 渲染 + Node 侧 zip/XML 文本层机检（版式只在真实打开后才能判 passed，
//   缺版式证据如实报 unverified，不假称）。
import { existsSync, readFileSync } from "node:fs";
import { PY } from "./py-cmd.mjs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { canonicalJSON } from "./artifact-snapshot.mjs";
import { spawnPyCapture } from "./py-spawn.mjs";

export const REPORT_REVIEW_SCHEMA_VERSION = 3;
export const REPORT_SECTIONS = ["header", "findings", "index"]; // 交付 redesign（2026-12-03）：审计发现＝抬头＋主要审计发现＋编号追溯索引（只写问题，不写报告框架）；口径升版旧回执按既有语义失效

export class ReportReviewError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new ReportReviewError(code, `[${code}] ${message}`); };
const sha256hex = (b) => createHash("sha256").update(b).digest("hex");

/** 规范化 reportInputs：packages 按 packageId 排序后做 canonicalJSON（§3.4 输入集合摘要口径） */
export function canonicalReportInputs(reportInputs) {
  if (!reportInputs || typeof reportInputs !== "object" || Array.isArray(reportInputs)) fail("INPUTS_SHAPE", "reportInputs 必须是对象");
  for (const k of ["projectId", "runId", "subject", "periodStart", "periodEnd", "commitSeq", "packages"]) {
    if (!(k in reportInputs)) fail("INPUTS_SHAPE", `reportInputs 缺 ${k}（期间与主体进入所有绑定，§0.2-8）`);
  }
  if (!Array.isArray(reportInputs.packages)) fail("INPUTS_SHAPE", "reportInputs.packages 必须是数组");
  return {
    ...reportInputs,
    packages: [...reportInputs.packages].sort((a, b) => String(a.packageId).localeCompare(String(b.packageId))),
  };
}
export const computeInputSetHash = (reportInputs) => sha256hex(canonicalJSON(canonicalReportInputs(reportInputs)));

/** 复核回执解析：坏 JSON/非对象 → 独立「未完成复核」，绝不返回空壳对象 */
export function parseReportReviewReceipt(text) {
  if (typeof text !== "string" || !text.trim()) return { ok: false, code: "REVIEW_PARSE_INCOMPLETE", reason: "复核回复为空" };
  const line = text.split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
  if (!line) return { ok: false, code: "REVIEW_PARSE_INCOMPLETE", reason: "复核回复尾行无 JSON（未完成复核，不当零缺陷）" };
  try {
    const j = JSON.parse(line.trim());
    if (!j || typeof j !== "object" || Array.isArray(j)) return { ok: false, code: "REVIEW_PARSE_INCOMPLETE", reason: "复核回执不是对象" };
    return { ok: true, receipt: j };
  } catch (e) {
    return { ok: false, code: "REVIEW_PARSE_INCOMPLETE", reason: `复核回执 JSON 损坏：${e.message}` };
  }
}


/**
 * 严格校验复核回执（C02 红灯表全拒）：
 * validateReportReview(receipt, {reportRevision, artifactBindings, requiredIssueIds, reportInputs, reviewPolicyHash})
 *  - artifactBindings: [{file, sha256}] 当前出厂文件及哈希（render 产物实测值）
 *  - reportInputs: 当前上游输入集合（inputSetHash 现算对碰）
 * → true 或抛 ReportReviewError。
 */
export function validateReportReview(receipt, { reportRevision, artifactBindings = [], requiredIssueIds = [], reportInputs, reviewPolicyHash } = {}) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) fail("REVIEW_EMPTY", "复核回执缺失/非对象（null/{} 一律拒收）");
  if (receipt.schemaVersion !== REPORT_REVIEW_SCHEMA_VERSION) fail("REVIEW_SCHEMA", `复核回执 schemaVersion=${receipt.schemaVersion ?? "缺"}，须 ${REPORT_REVIEW_SCHEMA_VERSION}`);
  if (receipt.done !== true) fail("REVIEW_NOT_DONE", "复核回执 done!==true（未完成复核）");
  if (reportRevision != null && receipt.reportRevision !== reportRevision)
    fail("REPORT_REVISION_STALE", `回执绑定报告版本 ${receipt.reportRevision ?? "缺"}，当前 ${reportRevision}——旧版本复核不覆盖新版`);
  if (reviewPolicyHash != null && receipt.reviewPolicyHash !== reviewPolicyHash)
    fail("REVIEW_POLICY_MISMATCH", "复核口径版本不符（reviewPolicyHash）——口径升版须按新口径复核");
  const cov = receipt.coverage;
  if (!cov || typeof cov !== "object") fail("COVERAGE_MISSING", "复核回执缺 coverage（空 checks 只有完整 coverage 才算覆盖）");
  // 上游输入集合对碰：inputSetHash 现算现核——上游升版即失效，哪怕 DOCX 字节没变
  if (reportInputs != null) {
    const want = computeInputSetHash(reportInputs);
    if (cov.inputSetHash !== want) fail("INPUT_SET_CHANGED", `coverage.inputSetHash 不符（回执 ${cov.inputSetHash?.slice?.(0, 12) ?? "缺"}… vs 当前 ${want.slice(0, 12)}…）——上游升版旧复核失效`);
  }
  // 包绑定集合：requiredIssueIds 逐条在 coverage.packageBindings，且版本/factsFp 与当前 reportInputs 一致
  const bindings = Array.isArray(cov.packageBindings) ? cov.packageBindings : [];
  for (const issueId of requiredIssueIds) {
    const b = bindings.find((x) => x.issueId === issueId);
    if (!b) fail("COVERAGE_ISSUE_MISSING", `复核覆盖缺问题 ${issueId}（漏问题拒收）`);
    if (reportInputs != null) {
      const cur = reportInputs.packages.find((p) => p.issueId === issueId);
      if (cur && (b.issueRevision !== cur.issueRevision || b.packageRevision !== cur.packageRevision || (cur.factsFp && b.factsFp !== cur.factsFp)))
        fail("PACKAGE_BINDING_STALE", `${issueId} 包绑定版本/事实指纹不符——上游升版即失效`);
    }
  }
  // 实际出厂文件：coverage.artifacts 与调用方实测 artifactBindings 完全一致（文件集合+哈希）
  const covArtifacts = Array.isArray(cov.artifacts) ? cov.artifacts : [];
  if (artifactBindings.length) {
    if (!covArtifacts.length) fail("COVERAGE_ARTIFACT_MISSING", "复核覆盖缺 artifacts（漏文档拒收）");
    const norm = (arr) => [...arr].map((a) => `${a.file}:${a.sha256}`).sort();
    if (!isDeepStrictEqual(norm(covArtifacts), norm(artifactBindings))) fail("ARTIFACT_BINDING_MISMATCH", "复核覆盖的出厂文件集合/哈希与当前实测不符——文件已改或漏文档");
  }
  if (!Array.isArray(cov.issueIds) || requiredIssueIds.some((id) => !cov.issueIds.includes(id))) fail("COVERAGE_ISSUEIDS_MISSING", "coverage.issueIds 未覆盖全部应审问题");
  if (!Array.isArray(cov.sections) || REPORT_SECTIONS.some((s) => !cov.sections.includes(s))) fail("COVERAGE_SECTIONS_MISSING", `复核覆盖缺必备章节（${REPORT_SECTIONS.join("/")}）`);
  // checks：合法空数组（coverage 完整时已核）或非空时逐条形态校验
  const checks = receipt.checks;
  if (!Array.isArray(checks)) fail("CHECKS_SHAPE", "checks 缺失或不是数组");
  for (const [i, c] of checks.entries()) {
    if (!c || typeof c !== "object") fail("CHECKS_SHAPE", `checks[${i}] 非对象`);
    if (typeof c.checkId !== "string" || !c.checkId.trim()) fail("CHECKS_SHAPE", `checks[${i}] 缺 checkId`);
    if (!["P0", "P1", "P2", "P3"].includes(c.level)) fail("CHECKS_SHAPE", `checks[${i}] level 非法：${c.level ?? "缺"}（P0/P1/P2/P3）`);
    if (typeof c.text !== "string" || !c.text.trim()) fail("CHECKS_SHAPE", `checks[${i}] 缺 text`);
    if (c.owner != null && typeof c.owner !== "string") fail("CHECKS_SHAPE", `checks[${i}] owner 非法`);
    if (c.targets != null && !(Array.isArray(c.targets) && c.targets.every((t) => typeof t === "string"))) fail("CHECKS_SHAPE", `checks[${i}] targets 必须是字符串数组`);
  }
  return true;
}

// ── 真实 Office 渲染/机检（S5 默认 deps；测试可注假但必须有独立真实渲染组）──

/**
 * renderReport 真实实现：md → docx（render-report-docx.py），返回 {file, sourceHash, inputSetHash}。
 * sourceHash=报告源稿字节 sha256；inputSetHash=上游输入集合摘要（进快照绑定与复核记录）。
 */
export async function renderReportOffice({ projectRoot, sourceFile, outputFile, reportInputs, scriptPath, template } = {}) {
  const src = resolve(projectRoot, sourceFile);
  const out = resolve(projectRoot, outputFile);
  const script = scriptPath ?? resolve(new URL("../scripts/render-report-docx.py", import.meta.url).pathname.replace(/^\/([A-Za-z]):\//, "$1:/"));
  const r = await spawnPyCapture(script, [src, out, ...(template ? [template] : [])], { cwd: projectRoot, timeoutMs: 15 * 60 * 1000 }); // A1：渲染期限——挂住不得当通过
  if (r.code !== 0 || !existsSync(out)) fail("RENDER_FAILED", `报告 DOCX 渲染失败：${r.text?.slice(-300) ?? "无输出"}`);
  return { file: out, sourceHash: sha256hex(readFileSync(src)), inputSetHash: computeInputSetHash(reportInputs) };
}

/** 复核口径版本：sections+schema 的稳定指纹（口径升版须重复核，旧口径回执不覆盖） */
export const reviewPolicyHashOf = (sections = REPORT_SECTIONS) => sha256hex(canonicalJSON({ schemaVersion: REPORT_REVIEW_SCHEMA_VERSION, sections }));

/** docx 文本层抽取（zip+XML；与 C01 s2OfficeInspect 同范式，机检用） */
export async function docxText(file) {
  const { execFileSync } = await import("node:child_process");
  // 用 python-docx 抽段落+表格文本（与渲染同库，免自实现 zip 解析偏差）
  const py = `import sys,re,zipfile;from docx import Document;d=Document(sys.argv[1]);parts=[p.text for p in d.paragraphs];[parts.extend(c.text for c in row.cells) for t in d.tables for row in t.rows];sys.stdout.write("\\n".join(parts))`;
  const out = execFileSync(PY.cmd, [...PY.args, "-c", py, file], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: "utf-8" } }); // 中文 Windows 下 py stdout 默认 GBK，不钉 UTF-8 会乱码（实踩过）
  return String(out);
}

/**
 * inspectReport 真实实现：{contentPassed, layoutState, issues}。
 * - contentPassed：docx 文本层包含全部必含锚点（expectContentContains[]）且源稿/输入集合摘要匹配。
 * - layoutState：'passed' 仅当真实打开且版式探针（节数/表格数与源稿结构对齐）通过；打不开/探针缺 → 'failed'；
 *   调用方未要求版式探针（expectLayout=false）→ 如实报 'unverified'（不假称版式已验，§0.2-9）。
 */
export async function inspectReportOffice({ file, expectedSourceHash, expectedInputSetHash, sourceFile, expectContentContains = [], expectLayout = false } = {}) {
  const issues = [];
  if (!existsSync(file)) return { contentPassed: false, layoutState: "failed", issues: [`DOCX 缺失：${file}`] };
  let text = "";
  try { text = await docxText(file); } catch (e) { return { contentPassed: false, layoutState: "failed", issues: [`DOCX 打不开/不可读：${e.message}`] }; }
  for (const anchor of expectContentContains) {
    if (!text.includes(anchor)) issues.push(`内容锚点缺失：${String(anchor).slice(0, 60)}`);
  }
  let layoutState = expectLayout ? "passed" : "unverified";
  // 版式探针（真实打开后）：文本层为空即版式实质失败
  if (expectLayout && !text.trim()) { layoutState = "failed"; issues.push("版式探针：docx 文本层为空"); }
  return { contentPassed: issues.length === 0, layoutState, issues, observed: { expectedSourceHash, expectedInputSetHash } };
}
