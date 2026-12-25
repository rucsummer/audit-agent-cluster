// 独立人读交付阶段：仅消费当前获准 S2/S5 与成套问题，不启动 S5、不代签批准。
// 每次派发、消费、渲染和发布均复核控制上下文及实测来源；无法还原旧批准绑定时停线。
import { readFileSync, writeFileSync, existsSync, mkdirSync, lstatSync } from "node:fs";
import { join, resolve, basename, relative, sep, extname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { openRun, dispatch, answerText } from "../src/host.mjs";
import { createControlContext, assertControlContext } from "../src/control-context.mjs";
import { submitJob, transitionJob, markConsumed, listJobs, readJobPayload, readBoundJobResult, inputHash as jobInputHash, appendJobReceipt } from "../src/job-ledger.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { HUMAN_PACKAGE, buildHumanPrompt, assembleHumanDelivery, validateHumanPackage, assertHumanMarkdown, assertDeliveryPath, humanTreeFiles, copyHumanTree, validateHumanTree, isPackagedPaper } from "../src/human-delivery.mjs";
import { readFindingsStructure, assertStructureCovers, findingPaperFiles, FINDINGS_STRUCTURE_REL, FINDINGS_DRAFT_NAME, FINDINGS_DOC_REL } from "../src/findings-merge.mjs"; // 交付 redesign：FD 问题底稿绑定＋审计发现件名
import { canonicalJSON, captureArtifactSnapshot, assertSnapshotCurrent } from "../src/artifact-snapshot.mjs";
import { approvedPackages, reportTagOf, findG6Confirmation } from "./flow2-s5.mjs"; // R1：G6 精确绑定同源（结构化 bindings，不用文字包含）
import { deriveDomains } from "./flow2-s2.mjs";
import { readMinimalFacts } from "./flow2-s1.mjs";
import { readChecks } from "./flow2-s3.mjs";
import { computeInputSetHash, parseReportReviewReceipt, validateReportReview, reviewPolicyHashOf, REPORT_SECTIONS } from "../src/report-review-contract.mjs";
import { listDecisions } from "../src/gates.mjs";
import { isV3Run, readIssueEvents } from "../src/issue-events.mjs";
import { readIssueView } from "../src/issue-view.mjs";
import { resolveMaterialPackVersion } from "../src/issue-change.mjs";
import { listOpen, DEFECTS_FILE } from "../src/defect-registry.mjs";
import { validateReportSources } from "../src/delivery-closure.mjs";
import { spawnPyCapture } from "../src/py-spawn.mjs";
import * as reg from "../src/materials-registry.mjs";
import * as ip from "../src/issue-package.mjs";

const arg = (a, k) => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : undefined; };
const need = (a, k) => { const v = arg(a, k); if (!v) throw new Error(`缺 --${k}`); return v; };
const HERE = fileURLToPath(new URL(".", import.meta.url));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const fail = (s) => { throw new Error(`人读交付拒绝：${s}`); };
const same = (a, b) => canonicalJSON(a) === canonicalJSON(b);
const upstreamJobs = (runDir) => listJobs(runDir).filter((j) => /^flow2-s[245]:/.test(j.jobId));
const trusted = (d, stage, gate) => d.stage === stage && d.gate === gate && d.channel === "human" && d.flowVersion === "flow-v2" && d.type === "confirm" && d.approver && /通过/.test(d.text ?? "") && Number.isFinite(Date.parse(d.at));
const tagHit = (d, tag) => {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exact = new RegExp(`(^|[^A-Za-z0-9:._-])${escaped}(?![A-Za-z0-9:._-])`);
  return exact.test(String(d.matter ?? "")) || exact.test(String(d.text ?? ""));
};

function checkControl(context) {
  const { lease } = assertControlContext(context);
  if (lease.identity?.flowVersion !== "flow-v2") fail("须 flow-v2 租约");
  if (typeof lease.identity?.projectRoot !== "string" || resolve(lease.identity.projectRoot) !== context.projectRoot) fail("租约项目身份缺失或错配");
  return lease;
}
function confined(root, file) {
  const abs = assertDeliveryPath(resolve(root, file));
  if (!abs.startsWith(resolve(root) + sep)) fail(`来源路径越出项目/运行目录：${file}`);
  return abs;
}
function profileFiles(root) {
  const dir = confined(root, "project_profile");
  return humanTreeFiles(dir).filter((f) => /\.(md|json|txt)$/i.test(f));
}

// Python 库真实打开 Office；这只证明文本/工作表可读，不宣称界面版式已验。
async function inspectOffice({ file, kind, requireGuide = false }) {
  const code = kind === "docx"
    ? "import sys;from docx import Document;d=Document(sys.argv[1]);s=[p.text for p in d.paragraphs];s += [c.text for t in d.tables for r in t.rows for c in r.cells];assert any(x.strip() for x in s),'正文为空'"
    : "import sys;from openpyxl import load_workbook;w=load_workbook(sys.argv[1],read_only=True,data_only=False);assert w.sheetnames;assert any(v is not None and str(v).strip() for s in w for r in s.values for v in r),'工作表为空';assert sys.argv[2]!='1' or w.sheetnames[0]=='读我','首表缺读我'";
  const r = await spawnPyCapture("-c", [code, file, requireGuide ? "1" : "0"], { cwd: resolve(file, "..") });
  if (r.code !== 0) fail(`Office 不可读/导读不合格：${file}｜${r.text}`);
  return { ok: true };
}

// Office/PDF 证据先抽全文；抽取失败停线，不能用路径或二进制摘要冒充实读。
async function sourceText(file, b) {
  const ext = extname(file).toLowerCase();
  if ([".md", ".txt", ".csv", ".json", ".jsonl"].includes(ext)) return b.toString("utf-8");
  const py = "import sys,json;f=sys.argv[1];ext=sys.argv[2]\nif ext=='.docx':\n from docx import Document\n d=Document(f);v={'paragraphs':[p.text for p in d.paragraphs],'tables':[[[c.text for c in r.cells] for r in t.rows] for t in d.tables]}\nelif ext=='.xlsx':\n from openpyxl import load_workbook\n w=load_workbook(f,read_only=True,data_only=False);v={s.title:list(s.values) for s in w}\nelif ext=='.pdf':\n from pypdf import PdfReader\n v=[p.extract_text() for p in PdfReader(f).pages]\nelse: raise ValueError('不支持的证据格式')\nprint(json.dumps(v,ensure_ascii=False,default=str))";
  const r = await spawnPyCapture("-c", [py, file, ext], { cwd: resolve(file, "..") });
  if (r.code !== 0 || !r.text.trim()) fail(`证据全文无法实读：${file}｜${r.text}`);
  return r.text;
}

async function loadInputs(projectRoot, runDir) {
  const sources = new Map();
  const bytes = (root, file, optional = false) => {
    const abs = confined(root, file);
    if (optional && !existsSync(abs)) { sources.set(abs, null); return null; }
    if (!lstatSync(abs).isFile()) fail(`来源须普通文件：${file}`);
    const b = readFileSync(abs); sources.set(abs, sha(b)); return b;
  };
  const text = (root, file) => bytes(root, file).toString("utf-8");
  const json = (root, file) => { try { return JSON.parse(text(root, file)); } catch (e) { fail(`来源 JSON 解析/绑定失败 ${file}：${e.message}`); } };
  const profiles = profileFiles(projectRoot);
  const facts = profiles.map((f) => ({ file: relative(projectRoot, f).replaceAll("\\", "/"), text: text(projectRoot, f) }));
  const minimal = readMinimalFacts(projectRoot);
  if (minimal.missing.length) fail(`项目事实缺失：${minimal.missing.join("、")}`);
  const programsRecord = json(projectRoot, "deliverables/programs.json"), unitsRecord = json(projectRoot, "deliverables/units.json");
  if (!Array.isArray(programsRecord.programs) || !programsRecord.programs.length || !Array.isArray(unitsRecord.units) || !unitsRecord.units.length) fail("方案程序/单元账缺完整输入");
  const materials = json(projectRoot, `${reg.LEDGER_DIR}/${reg.LEDGER_FILE}`);
  if (!Array.isArray(materials.items)) fail("资料主册结构非法");
  const checksText = text(runDir, "s3-checks.jsonl");
  // 原始历史仍纳入字节绑定并严格校验；交付事实只取 S3 同源重放后的现行结论。
  for (const line of checksText.split(/\r?\n/).filter((l) => l.trim())) {
    try { JSON.parse(line); } catch { fail("源核查账 JSONL 损坏"); }
  }
  const checks = [...readChecks(runDir).values()];
  for (const f of [ip.PACKAGES_FILE, "issue-events-v3.jsonl", "issue-base-v3.json", DEFECTS_FILE]) bytes(runDir, f, true);
  if (isV3Run(runDir) && readIssueEvents(runDir).truncated) fail("问题权威事件账尾截断，来源未完整提交");
  const decisions = listDecisions(runDir);
  bytes(runDir, "盲测_decisions.jsonl");
  const approved = approvedPackages(runDir), all = ip.readPackages(runDir);
  if (!approved.length) fail("无当前获准问题包，须 S5 当前获准报告完成之后交付");
  for (const { pkg, approval } of approved) {
    if (approval.issueRevision !== pkg.issueRevision) fail(`问题批准修订失配：${pkg.packageId}`);
    const group = approved.filter((a) => a.approval.d === approval.d).map((a) => a.pkg.packageId);
    const g4 = decisions.find((d) => d.d === approval.d && trusted(d, "S4", "G4") && tagHit(d, reportTagOf(runDir, group)));
    if (!g4) fail(`缺当前真实 G4 批准绑定：${pkg.packageId}`);
    const complete = ip.assertPackageCompleteness(runDir, pkg.packageId);
    if (!complete.ok) fail(complete.reason);
    if (!pkg.zeroIssues) {
      const issue = all.issues.get(pkg.issueId);
      if (!issue || issue.issueRevision !== pkg.issueRevision || sha(JSON.stringify(issue.fragment)).slice(0, 16) !== issue.factsFp) fail(`问题片段同版事实指纹失配：${pkg.issueId}`);
      for (const row of pkg.listRows) if (row.file) bytes(projectRoot, row.file);
    }
  }
  const jobs = upstreamJobs(runDir);
  const boundResult = (job) => {
    const payload = readJobPayload(runDir, job);
    if (!payload.ok || job.inputHash !== jobInputHash(payload.input)) fail(`上游任务输入绑定失败：${job.jobId}`);
    bytes(runDir, payload.payloadRef);
    const rc = job.receipts?.findLast((r) => r.gate === "dispatch" && r.status === "done");
    if (job.status !== "done" || !rc) fail(`上游任务未完成：${job.jobId}`);
    // 旧完成账缺 hash/快照时无可证明的消费对象；不能给现有文件补算摘要后当作批准时结果。
    if (!rc.snapshot || !rc.resultHash) fail(`上游完成账缺结果/快照绑定（旧账须受控补齐）：${job.jobId}`);
    const snap = confined(runDir, rc.snapshot);
    const raw = readBoundJobResult(runDir, { jobId: job.jobId, inputHash: job.inputHash, resultHash: rc.resultHash, snapshot: rc.snapshot, snapshotFp: rc.snapshotFp }, job.agent);
    bytes(runDir, snap);
    return { raw, payload: payload.input };
  };

  const papers = [];
  for (const { pkg } of approved) {
    if (pkg.zeroIssues) continue;
    for (const wp of pkg.workingPapers) {
      const b = bytes(projectRoot, wp.file);
      if (wp.issueRevision !== pkg.issueRevision || wp.fp !== sha(b)) fail(`底稿字节/版本与获准挂接指纹失配：${wp.file}`);
      if (!/\.(xlsx|docx|md)$/i.test(wp.file)) fail(`底稿错误类型：${wp.file}`);
      let authored = false;
      for (const job of jobs.filter((j) => j.agent === "working-paper-writer" && j.status === "done")) {
        const rc = job.receipts?.findLast((r) => r.gate === "dispatch" && r.status === "done");
        if (!rc?.snapshot || !rc.resultHash) continue;
        const r = boundResult(job);
        const parsed = parseReportReviewReceipt(r.raw);
        if (parsed.ok && parsed.receipt.done === true && parsed.receipt.wps?.some((w) => w.issueId === pkg.issueId && resolve(projectRoot, w.file) === resolve(projectRoot, wp.file))) { authored = true; break; }
      }
      if (!authored) fail(`底稿缺已完成 AI 编制任务的实测绑定，不能凭文件名推定：${wp.file}`);
      if (!/^ISS-\d+$/.test(pkg.issueId)) fail(`底稿问题号非法：${pkg.issueId}`);
      const file = confined(projectRoot, wp.file), rel = relative(projectRoot, file).replaceAll("\\", "/");
      let tail = rel.replace(/^(?:analysis\/底稿|working_papers)\//, "");
      if (tail.startsWith(`${pkg.issueId}/`)) tail = tail.slice(pkg.issueId.length + 1);
      papers.push({ issueId: pkg.issueId, wp, file, destination: join(pkg.issueId, tail) });
    }
  }
  if (!papers.length) fail("获准包无可实测绑定的逐问题底稿；不拿只一份读我冒充成套（零问题包须另有受控交付契约）");
  if (new Set(papers.map((p) => p.destination)).size !== papers.length) fail("逐问题底稿目录/文件重名");

  // ── 交付 redesign：FD 问题底稿（支撑审计发现的证据汇总）——结构覆盖获准集＋逐件字节绑定＋编制回执实测绑定 ──
  const fdPapers = [];
  const nonZeroApproved = approved.filter((a) => !a.pkg.zeroIssues);
  if (nonZeroApproved.length) {
    bytes(projectRoot, FINDINGS_STRUCTURE_REL);
    const structure = readFindingsStructure(projectRoot);
    assertStructureCovers(structure, nonZeroApproved.map((a) => a.pkg.issueId));
    for (const p of findingPaperFiles(projectRoot, structure)) {
      const b = bytes(projectRoot, p.file);
      if (p.fp && p.fp !== sha(b)) fail(`问题底稿字节与并归结构登记指纹失配（上游换版旧批准失效）：${p.file}`);
      let authored = false;
      for (const job of jobs.filter((j) => j.agent === "working-paper-writer" && j.status === "done")) {
        const rc = job.receipts?.findLast((r) => r.gate === "dispatch" && r.status === "done");
        if (!rc?.snapshot || !rc.resultHash) continue;
        const r = boundResult(job);
        const parsed = parseReportReviewReceipt(r.raw);
        if (parsed.ok && parsed.receipt.done === true && parsed.receipt.fdPapers?.some((w) => w.fdId === p.fdId && resolve(projectRoot, w.file) === resolve(projectRoot, p.file))) { authored = true; break; }
      }
      if (!authored) fail(`问题底稿缺已完成 AI 编制任务的实测绑定，不能凭文件名推定：${p.file}`);
      fdPapers.push({ ...p, file: confined(projectRoot, p.file), fp: sha(b), destination: basename(p.file) });
    }
    if (new Set(fdPapers.map((p) => p.destination)).size !== fdPapers.length) fail("问题底稿目录/文件重名");
  }

  const renderState = json(runDir, "flow2-s2-render-state.json");
  // S2 按平台 join 保存键；只归一分隔符，冲突键不能择一放行。
  const normalizePaths = (map) => {
    if (!map || typeof map !== "object" || Array.isArray(map)) fail("S2 缺保存的出厂绑定");
    const pairs = Object.entries(map).map(([file, hash]) => [file.replaceAll("\\", "/"), hash]);
    if (new Set(pairs.map(([file]) => file)).size !== pairs.length) fail("S2 保存路径绑定重复");
    return Object.fromEntries(pairs);
  };
  renderState.sources = normalizePaths(renderState.sources);
  renderState.outputs = normalizePaths(renderState.outputs);
  // 与 flow2-s2.renderPair 同口径：md 渲染源稿在 runDir 中间稿（不进交付目录），json 账在项目根 deliverables。
  const s2Sources = [[runDir, "中间稿/审计方案.md"], [runDir, "中间稿/附表.md"], [projectRoot, "deliverables/programs.json"], [projectRoot, "deliverables/units.json"]];
  const s2Outputs = ["deliverables/审计方案.docx", "deliverables/方案附表.xlsx", "deliverables/审计程序明细.xlsx"];
  for (const [base, f] of s2Sources) if (sha(bytes(base, f)) !== renderState.sources?.[f]) fail(`S2 源稿/账换版，旧批准失效：${f}`);
  for (const f of s2Outputs) if (sha(bytes(projectRoot, f)) !== renderState.outputs?.[f]) fail(`S2 出厂件字节变化，旧批准失效：${f}`);
  // 交付契约出厂件（00 通知书/02 方案/02附2 附表/07 报告）一律绑定现行字节：缺件即停线，
  // 运行中换版由 safePoint 来源复核与 finalCheck 出厂件复核拦截（同既有出厂件缓存校验逻辑）。
  for (const item of HUMAN_PACKAGE.filter((i) => i.factory)) {
    if (!bytes(projectRoot, item.factoryFile, true)) fail(`缺 ${item.source} 出厂件（交付契约 ${item.name}）：${item.factoryFile}`);
  }
  // 与 flow2-s2.s2InputBindings 同口径（否则还原不出 G1 批准时的快照哈希）：域划分取 AI 研判产物，分域研判文件本身也进批准绑定。
  const domainPlanBytes = bytes(projectRoot, "analysis/s2-domain-plan.json", true);
  let domainPlan = null;
  if (domainPlanBytes) { try { domainPlan = JSON.parse(domainPlanBytes.toString("utf-8")); } catch (e) { fail(`S2 分域研判件解析失败 analysis/s2-domain-plan.json：${e.message}`); } }
  const domains = deriveDomains(minimal.facts, domainPlan);
  const domainFiles = domains.map((d) => `analysis/s2-domains/${d.replace(/[^\w一-鿿-]+/g, "")}.json`);
  if (!domainFiles.length) fail("S2 缺当前分域输入绑定");
  const registryItems = reg.list(projectRoot, { includeRetired: true });
  const idCounts = new Map();
  for (const item of registryItems) idCounts.set(item.itemId, (idCounts.get(item.itemId) ?? 0) + 1);
  const s2MaterialItems = registryItems.filter((i) => !i.retired && i.status === "已分析");
  if (s2MaterialItems.some((i) => typeof i.itemId !== "string" || !i.itemId.trim() || idCounts.get(i.itemId) !== 1))
    fail("资料主清单编号缺失或重复，无法确认G1输入范围");
  let s2Bindings = {
    facts: minimal.facts,
    materials: s2MaterialItems.map((i) => ({ itemId: i.itemId, source: i.source ?? "", summary: i.summary ?? "" })).sort((a, b) => a.itemId < b.itemId ? -1 : 1),
    domains: domainFiles.map((f) => { const b = bytes(projectRoot, f, true); return { file: f, sha256: b ? sha(b) : null }; }).sort((a, b) => a.file < b.file ? -1 : 1),
    domainPlan: { domains, sha256: domainPlanBytes ? sha(domainPlanBytes) : null },
    programs: programsRecord.programs.map((p) => ({ id: p.id, 事项名称: p.事项名称 })), units: unitsRecord.units.map((u) => u.unitId).sort(),
  };
  // 送审件 = 出厂 3 件 + programs.json（+缺口建议稿/机扫未过项：本线落 analysis/，不进 deliverables/）
  const s2Files = [...s2Outputs, "deliverables/programs.json"];
  if (bytes(projectRoot, "analysis/资料缺口清单.md", true)) s2Files.push("analysis/资料缺口清单.md");
  // 与 flow2-s2 g1Deliverables 同口径：人读机扫满轮未过的未过项清单随 G1 送审并进批准快照（HRC_FINDINGS_REL），
  // 消费侧漏这件就还原不出批准对象（fix5red 2026-11-30：原生 S1–S5→delivery 实案实证，闸不减只补齐重建集合）。
  if (bytes(projectRoot, "analysis/方案人读机扫未过项.md", true)) s2Files.push("analysis/方案人读机扫未过项.md");
  let s2Snapshot, g1;
  // O3：方案投影拆骨架/方面节/抛光三段，整件 flow2-s2:plan:<fp> job 不再派发——
  // bizTag 指纹改从 S2 G1 批准决定标签还原（决定 matter 含「S2方案批:<fp>｜snap:<hash>」），再重建快照核对。
  // 兼容旧版整件 plan job（resume 旧 run）：done 的整件 job 指纹也作候选。
  const s2RevCandidates = new Set();
  for (const d of decisions.filter((x) => trusted(x, "S2", "G1"))) {
    const m = /S2方案批:([a-f0-9]{8})｜snap:[a-f0-9]{64}/.exec(`${d.matter ?? ""} ${d.text ?? ""}`);
    if (m) s2RevCandidates.add(m[1]);
  }
  for (const job of jobs.filter((j) => /^flow2-s2:plan:[a-f0-9]{8}$/.test(j.jobId) && j.status === "done")) s2RevCandidates.add(job.jobId.split(":").at(-1));
  const trustedG1 = decisions.filter((d) => trusted(d, "S2", "G1"));
  const bindingCandidates = new Map([[canonicalJSON(s2Bindings), s2Bindings]]);
  // 后续S3补件不属于原G1范围。时间只产生候选范围，最终仍须完整命中原可信G1快照哈希。
  // 无时间证据的条目保留在候选中；原条目、方案、程序或域研判变化仍然失配，不扩展旧批准。
  for (const decision of trustedG1) {
    const approvedAt = Date.parse(decision.at);
    if (!Number.isFinite(approvedAt)) continue;
    const materials = s2MaterialItems.filter((i) => {
      const analyzedAt = Date.parse(i.receipts?.analyzed?.[0]?.at);
      return !Number.isFinite(analyzedAt) || analyzedAt <= approvedAt;
    }).map((i) => ({ itemId: i.itemId, source: i.source ?? "", summary: i.summary ?? "" })).sort((a, b) => a.itemId < b.itemId ? -1 : 1);
    const scoped = { ...s2Bindings, materials };
    bindingCandidates.set(canonicalJSON(scoped), scoped);
  }
  for (const rev of s2RevCandidates) {
    for (const bindings of bindingCandidates.values()) {
      const snapshot = await captureArtifactSnapshot({ projectRoot, files: s2Files, sourceRevision: `S2方案批:${rev}`, inputBindings: bindings });
      const d = trustedG1.find((x) => tagHit(x, `${snapshot.sourceRevision}｜snap:${snapshot.snapshotHash}`));
      if (d) { s2Snapshot = snapshot; s2Bindings = bindings; g1 = d; break; }
    }
    if (g1) break;
  }
  if (!g1) fail("缺 S2 当前 G1 批准/快照绑定，无法还原批准对象");

  const state = json(runDir, "s5-report.json"), ids = approved.map((a) => a.pkg.packageId);
  if (!Number.isSafeInteger(state.contentRev) || state.contentRev < 0 || state.reportRevision !== reportTagOf(runDir, ids, state.contentRev) || state.baseTag !== reportTagOf(runDir, ids) || !same(state.packages, Object.fromEntries(approved.map(({ pkg }) => [pkg.packageId, pkg.packageRevision])))) fail("S5 当前获准包集合/报告版本绑定变化");
  // 与 flow2-s5.computeReportInputs 同口径；不能用更好看的项目名/期间替换既有批准对象。
  const view = isV3Run(runDir) ? readIssueView({ runDir }) : null;
  const materialVersions = [], evidenceSources = [];
  for (const { pkg } of approved) {
    if (pkg.zeroIssues) continue;
    const binding = (view?.materialBindings.get(pkg.issueId) ?? []).filter((b) => b.issueRevision === pkg.issueRevision).at(-1);
    if (binding) {
      confined(projectRoot, binding.manifestPath); confined(projectRoot, binding.detailPath);
      const frozen = resolveMaterialPackVersion({ runDir, projectRoot, issueId: pkg.issueId, issueRevision: pkg.issueRevision, packVersionId: binding.packVersionId });
      materialVersions.push({ issueId: pkg.issueId, ...frozen, manifest: json(projectRoot, frozen.manifestPath), detailText: text(projectRoot, frozen.detailPath) });
    }
    const ev = all.issues.get(pkg.issueId).fragment.evidence;
    for (const e of (Array.isArray(ev) ? ev : ev ? [ev] : [])) {
      const file = typeof e === "string" ? e : e?.file;
      if (typeof file !== "string" || !file.trim()) fail(`获准问题缺明确证据定位：${pkg.issueId}`);
      const abs = confined(projectRoot, file);
      // 无扩展名且不指向盘上文件的值仅是描述定位，不宣称已经实读证据原件。
      if (!existsSync(abs) && !extname(file) && !/[\\/]/.test(file) && !e?.fp) continue;
      const b = bytes(projectRoot, file), expected = typeof e === "object" ? e.fp : null;
      if (!/^(?:[a-f0-9]{16}|[a-f0-9]{64})$/i.test(expected ?? "") || sha(b).slice(0, expected.length) !== expected.toLowerCase()) fail(`证据缺批准时字节绑定或文件已变化：${file}`);
      evidenceSources.push({ issueId: pkg.issueId, file, sha256: sha(b), text: await sourceText(abs, b) });
    }
  }
  const reportInputs = {
    projectId: basename(projectRoot), runId: basename(runDir), subject: basename(projectRoot),
    periodStart: [...all.issues.values()].map((i) => i.fragment?.periodStart).filter(Boolean).sort()[0] ?? "未登记",
    periodEnd: [...all.issues.values()].map((i) => i.fragment?.periodEnd).filter(Boolean).sort().at(-1) ?? "未登记",
    commitSeq: view?.commitSeq ?? null,
    findingsFp: existsSync(join(projectRoot, FINDINGS_STRUCTURE_REL)) ? sha(readFileSync(join(projectRoot, FINDINGS_STRUCTURE_REL))) : null, // 与 S5 computeReportInputs 同口径
    packages: approved.map(({ pkg, approval }) => {
      const b = (view?.materialBindings.get(pkg.issueId) ?? []).filter((b) => b.issueRevision === pkg.issueRevision).at(-1);
      return { issueId: pkg.issueId, issueRevision: pkg.issueRevision, packageId: pkg.packageId, packageRevision: pkg.packageRevision, factsFp: all.issues.get(pkg.issueId)?.factsFp ?? null, packVersionId: b?.packVersionId ?? null, approvalRef: approval.d };
    }),
  };
  if (state.inputSetHash !== computeInputSetHash(reportInputs)) fail("S5 当前报告输入集合变化，上游换版旧批准失效");
  // 与 S5 finalArtifactsGate 同口径：渲染源稿是 runDir 中间稿（md 不进交付目录），快照只收项目根内的 PPT 素材＋出厂 docx
  // （中间稿字节经 docx 的 sourceHash 锚进快照）；顺序亦同 S5，否则快照哈希对不上。
  const reportDraft = confined(runDir, FINDINGS_DRAFT_NAME);
  const reportFiles = [join("analysis", "PPT汇报内容.md"), FINDINGS_DOC_REL];
  bytes(runDir, FINDINGS_DRAFT_NAME);
  for (const f of reportFiles) bytes(projectRoot, f);
  const reportSnapshot = await captureArtifactSnapshot({ projectRoot, files: reportFiles, sourceRevision: state.reportRevision, inputBindings: reportInputs });
  if (reportSnapshot.snapshotHash !== state.snapshotHash) fail("S5 报告文件字节/快照绑定变化");
  const g5 = decisions.find((d) => trusted(d, "S5", "G5") && tagHit(d, `${state.reportRevision}｜snap:${state.snapshotHash}`));
  if (!g5) fail("缺 S5 当前 G5 报告批准绑定");
  const { g6 } = findG6Confirmation(runDir, { reportRevision: state.reportRevision, g5Decision: g5.d }); // R1：精确绑定当前报告＋确切 G5 决定＋时序（与 S5 收口同源）
  if (!g6) fail("缺 G6 当前报告沟通确认绑定（须晚于 G5）");
  if (listOpen(runDir, { stage: "S5", blocking: true }).some((d) => d.objectId?.startsWith(`rpt:${state.reportRevision}:`))) fail("S5 当前报告仍有开放阻断，未完成收口");
  // 任务输入数组保留「渲染源稿／汇报素材／DOCX」顺序（与 S5 artifactBindingsOf 一致），不等同于快照的文件排序。
  // file 标签一律正斜杠（与 S5 artifactBindingsOf 同口径，Windows 下 join 的反斜杠会让复核头对碰失配）
  const artifacts = [{ file: reportDraft.replace(/\\/g, "/"), sha256: sources.get(reportDraft) }, ...reportFiles.map((file) => ({ file: file.replace(/\\/g, "/"), sha256: sources.get(confined(projectRoot, file)) }))];
  const header = { reviewPolicyHash: reviewPolicyHashOf(), inputSetHash: computeInputSetHash(reportInputs), packageBindings: reportInputs.packages, artifacts, issueIds: approved.map((a) => a.pkg.issueId).filter(Boolean), sections: [...REPORT_SECTIONS] };
  let reportReview;
  for (const job of jobs.filter((j) => j.agent === "verifier" && j.status === "done" && j.jobId.startsWith(`flow2-s5:verify:${state.reportRevision}:`))) {
    const r = boundResult(job);
    const inputHeader = String(r.payload).split(/\r?\n/).map((line) => { try { return JSON.parse(line); } catch { return null; } }).find((v) => v?.reviewPolicyHash);
    if (!same(inputHeader, header)) continue;
    const parsed = parseReportReviewReceipt(r.raw);
    if (!parsed.ok) fail(parsed.reason);
    validateReportReview(parsed.receipt, { reportRevision: state.reportRevision, artifactBindings: artifacts, requiredIssueIds: header.issueIds, reportInputs, reviewPolicyHash: header.reviewPolicyHash });
    if (parsed.receipt.checks.some((c) => c.level === "P0" || c.level === "P1" || c.veto === true)) fail("S5 独立复核仍有阻断，不能外发");
    reportReview = parsed.receipt; break;
  }
  if (!reportReview) fail("缺 S5 当前输入/文件完整覆盖的实际复核回执");
  const issueIds = approved.filter((a) => !a.pkg.zeroIssues).map((a) => a.pkg.issueId);
  const reportSource = validateReportSources({ text: text(runDir, FINDINGS_DRAFT_NAME), approvedIssueIds: issueIds, ledgerIssueIds: [...all.issues.keys()] });
  if (!reportSource.ok) fail(reportSource.errors.map((e) => e.message).join("；"));
  const content = {
    facts, programs: programsRecord, units: unitsRecord, materials, externalMaterials: reg.externalView(projectRoot), checks,
    approved: approved.map(({ pkg, approval }) => ({ pkg, approval, fragment: all.issues.get(pkg.issueId)?.fragment ?? null })),
    approvals: decisions.filter((d) => [g1.d, g5.d, g6.d, ...approved.map((a) => a.approval.d)].includes(d.d)),
    reportInputs, reportReview, evidenceSources, materialVersions, workingPapers: papers.map((p) => ({ issueId: p.issueId, ...p.wp, destination: p.destination })),
    fdPapers: fdPapers.map((p) => ({ fdId: p.fdId, file: p.file, sourceIssues: p.sourceIssues, destination: p.destination })),
    sourceHashes: Object.fromEntries(sources), upstreamJobsHash: sha(canonicalJSON(jobs)),
  };
  return { content, sources, profiles, jobs, papers, fdPapers, issueIds, ledgerIssueIds: [...all.issues.keys()], s2Snapshot, s2Bindings, reportSnapshot, reportInputs };
}

export async function runFlow2Delivery(argv, deps = {}) {
  const projectRoot = resolve(need(argv, "project-root")), runDir = resolve(need(argv, "run-dir")), outDir = resolve(need(argv, "out-dir"));
  const caller = arg(argv, "caller") ?? "pi-main";
  const d = { openRun, dispatch, answerText, spawnPy: spawnPyCapture, inspectOffice, ...deps };
  let lock, run;
  try {
    lock = acquireProjectRunLock(projectRoot, { script: "flow2-delivery", runDir });
    const context = createControlContext({ runDir, projectRoot, trustedCaller: caller });
    checkControl(context);
    const inputs = await loadInputs(projectRoot, runDir);
    // ISS-P001-C1 等是原生素材线索命名空间；问题流水为 ISS-数字。
    // 台账内历史编号仍核批准域，不能删掉线索追溯，也不能放行真正未获准的问题。
    const outsideApproval = (v) => (canonicalJSON(v).match(/\bISS-[A-Za-z0-9-]+\b/g) ?? [])
      .some((id) => (/^ISS-\d+$/.test(id) || inputs.ledgerIssueIds.includes(id)) && !inputs.issueIds.includes(id));
    const prompts = Object.fromEntries(HUMAN_PACKAGE.filter((i) => !i.factory).map((item) => {
      // 完整核查账供03/04；05只消费批准域，不能把未批准线索作为问题写作输入。
      const content = item.no === "05" ? { ...inputs.content, checks: inputs.content.checks.filter((c) => !outsideApproval(c)) } : inputs.content;
      const prompt = buildHumanPrompt(item, { factsSummary: canonicalJSON(content.facts), ledgerSummary: canonicalJSON(content) });
      if (item.no === "05" && outsideApproval(prompt)) fail("05 输入含未获准问题引用，须先明确归属，不能自动改写事实");
      return [item.no, prompt];
    }));
    const inputHash = sha(canonicalJSON({ content: inputs.content, prompts }));
    const stage = confined(runDir, join("flow2-delivery", inputHash)), results = [];
    const safePoint = async () => {
      checkControl(context);
      for (const binding of results) { assertDeliveryPath(binding.snapshot); readBoundJobResult(runDir, binding, "report-writer"); }
      for (const [f, hash] of inputs.sources) {
        assertDeliveryPath(f);
        const current = existsSync(f) ? sha(readFileSync(f)) : null;
        if (current !== hash) fail(`来源字节变化：${f}`);
      }
      if (!same(profileFiles(projectRoot), inputs.profiles) || !same(upstreamJobs(runDir), inputs.jobs)) fail("来源事实/上游任务账变化");
      await assertSnapshotCurrent({ projectRoot, snapshot: inputs.s2Snapshot, currentInputBindings: inputs.s2Bindings });
      await assertSnapshotCurrent({ projectRoot, snapshot: inputs.reportSnapshot, currentInputBindings: inputs.reportInputs });
      checkControl(context);
    };
    await safePoint();
    // host 现接口认 control 而非 controlContext；两者都传，保证真实 host 在 resume 前已核身份。
    run = await d.openRun(runDir, { cwd: projectRoot, controlContext: context, control: { holder: context.holder, generation: context.generation } });
    run.control = { holder: context.holder, generation: context.generation, context };
    run.controlContext = context;
    await safePoint(); mkdirSync(stage, { recursive: true });
    // 出厂件直收（不重写）：路径单源于 HUMAN_PACKAGE.factoryFile；AI 重写件在派发循环里落 stage 后补入。
    const humanFiles = Object.fromEntries(HUMAN_PACKAGE.filter((i) => i.factory).map((i) => [i.no, join(projectRoot, i.factoryFile)]));
    const inspect = async (file, kind, requireGuide = false) => {
      if ((await d.inspectOffice({ file, kind, requireGuide }))?.ok !== true) fail(`Office 不可读：${file}`);
      await safePoint();
    };
    // 出厂件可读性实查（requireGuide=false：出厂件已过本段人读出口闸，附表首表是 T 表不是读我）。
    for (const item of HUMAN_PACKAGE.filter((i) => i.factory)) await inspect(humanFiles[item.no], item.kind);
    for (const p of inputs.papers) if (/\.(xlsx|docx)$/i.test(p.file)) await inspect(p.file, extname(p.file).slice(1).toLowerCase());
    for (const p of inputs.fdPapers) await inspect(p.file, "xlsx");
    const artifactBindings = new Map();
    const hashes = (file) => humanTreeFiles(file).map((f) => ({ file: f, sha256: sha(readFileSync(f)), bytes: readFileSync(f).length }));
    for (const item of HUMAN_PACKAGE) {
      if (item.factory) { artifactBindings.set(item.no, hashes(humanFiles[item.no])); continue; }
      await safePoint();
      const jobId = `flow2-delivery:${item.no}:${inputHash}`, md = assertDeliveryPath(join(stage, `${item.no}.md`));
      const spec = { jobId, agent: "report-writer", action: null, input: prompts[item.no], outputClaim: md, generation: context.generation };
      const acc = submitJob(runDir, spec);
      if (!acc.ok) fail(acc.reason);
      let text, job = acc.job;
      if (acc.reused) {
        if (job.status !== "done") fail(`本轮任务未完成，禁止自动重派：${jobId}（${job.status}）`);
        const payload = readJobPayload(runDir, job);
        if (!payload.ok || payload.input !== spec.input) fail("缓存输入绑定失配");
        const rc = job.receipts.findLast((r) => r.gate === "dispatch" && r.status === "done");
        if (job.resultRef !== md || job.resultHash !== rc?.resultHash) fail("缓存完成结果绑定缺失/失配");
        text = readBoundJobResult(runDir, { jobId, inputHash: jobInputHash(spec.input), resultHash: job.resultHash, snapshot: md, snapshotFp: rc?.snapshotFp }, spec.agent);
      } else {
        const started = transitionJob(runDir, jobId, "running"); if (!started.ok) fail(started.reason);
        await safePoint();
        const settled = await d.dispatch(run, spec.agent, spec.input, { requestId: jobId });
        await safePoint();
        if (settled.status !== "done") { transitionJob(runDir, jobId, "failed", { reason: settled.reason }); fail(`交付件 ${item.no} 派发未 done`); }
        text = await d.answerText(run, settled); await safePoint();
        assertHumanMarkdown(text, item);
        if (item.no === "05") {
          const v = validateReportSources({ text, approvedIssueIds: inputs.issueIds, ledgerIssueIds: inputs.ledgerIssueIds });
          if (!v.ok) fail(v.errors.map((e) => e.message).join("；"));
        }
        await safePoint();
        writeFileSync(md, text, { encoding: "utf-8", flag: "wx" });
        checkControl(context);
        const consumed = markConsumed(runDir, jobId, { attemptId: job.attemptId, resultRef: md, resultHash: sha(text), receipt: { conversationId: settled.conversationId ?? null } });
        if (!consumed.ok) fail(consumed.reason); job = consumed.job;
      }
      results.push({ jobId, inputHash: jobInputHash(spec.input), resultHash: sha(text), snapshot: md, snapshotFp: sha(text) });
      assertHumanMarkdown(text, item); await safePoint();
      const output = join(stage, item.name), saved = job.receipts.findLast((r) => r.gate === "human-artifact");
      if (saved) {
        if (!same(hashes(output), saved.files)) fail(`缓存 Office/底稿出厂件字节失配：${item.no}`);
      } else {
        if (existsSync(output)) fail(`本轮出厂件存在但无实测绑定，禁止覆写：${output}`);
        if (item.kind === "dir") {
          mkdirSync(output);
          writeFileSync(join(output, "00_读我.md"), text, { encoding: "utf-8", flag: "wx" });
          // 06＝逐 ISS 核查底稿；06附＝逐 FD 问题底稿（交付 redesign 分放，编号各自保留）
          const list = item.no === "06附" ? inputs.fdPapers : inputs.papers;
          for (const p of list) { await safePoint(); copyHumanTree(p.file, join(output, p.destination)); }
        } else {
          const script = item.kind === "docx" ? "render-plan-docx.py" : "render-appendix-xlsx.py";
          const r = await d.spawnPy(join(HERE, script), [md, output], { cwd: projectRoot });
          await safePoint();
          if (r.code !== 0 || !existsSync(output)) fail(`交付件 ${item.no} 渲染失败：${r.text ?? ""}`);
        }
        const v = validateHumanTree(output, item.kind); if (!v.ok) fail(v.errors.join("；"));
        await safePoint();
        if (item.kind !== "dir") await inspect(output, item.kind, item.kind === "xlsx");
        const rc = appendJobReceipt(runDir, jobId, { gate: "human-artifact", files: hashes(output), inputHash }); if (!rc.ok) fail(rc.reason);
      }
      if (item.kind !== "dir") await inspect(output, item.kind, item.kind === "xlsx");
      humanFiles[item.no] = output; artifactBindings.set(item.no, hashes(output));
    }
    const finalCheck = async () => {
      await safePoint();
      for (const [no, files] of artifactBindings) if (!same(hashes(humanFiles[no]), files)) fail(`最终出厂件字节变化：${no}`);
    };
    await finalCheck();
    // 底稿目录收录口径与打包器同源（isPackagedPaper：读我/md/临时件/备份件不进交付包）：逐问题先核「至少一份正式底稿进包」，
    // 缺了在这里停线说明是哪一问题，不留看似完整的包；字节比对也只比进包的件。
    const packagedIn = (item, src, file) => item.kind !== "dir" || isPackagedPaper(relative(src, file));
    for (const p of inputs.papers) if (!isPackagedPaper(p.destination)) fail(`获准问题无正式 Office 底稿可进交付包（读我/md/临时件/备份件不收）：${p.issueId} ${relative(projectRoot, p.file)}`);
    for (const p of inputs.fdPapers) if (!isPackagedPaper(p.destination)) fail(`获准发现无正式 Office 问题底稿可进交付包：${p.fdId} ${relative(projectRoot, p.file)}`);
    // 引用不悬空（通用，落点单源于契约 factoryFile，非特化文件名）：方案正文若引用某出厂件文件名，交付包必须实收该件。
    const planText = readFileSync(confined(runDir, join("中间稿", "审计方案.md")), "utf-8");
    for (const item of HUMAN_PACKAGE.filter((i) => i.factory && i.factoryFile)) {
      const base = basename(item.factoryFile);
      if (planText.includes(base) && !humanFiles[item.no]) fail(`方案正文引用 ${base}，但交付包缺 ${item.name}（悬空引用）`);
    }
    const asm = assembleHumanDelivery({ outDir, humanFiles });
    await finalCheck();
    const val = validateHumanPackage(outDir);
    for (const item of HUMAN_PACKAGE) {
      if (!humanFiles[item.no]) continue;
      const expected = hashes(humanFiles[item.no]).filter(({ file }) => packagedIn(item, humanFiles[item.no], file)).map(({ file, sha256, bytes }) => ({ file: relative(humanFiles[item.no], file), sha256, bytes }));
      const packaged = hashes(join(outDir, item.name)).map(({ file, sha256, bytes }) => ({ file: relative(join(outDir, item.name), file), sha256, bytes }));
      if (!same(expected, packaged)) fail(`打包字节/嵌套目录失配：${item.no}`);
    }
    return { ok: asm.ok && val.ok, packaged: asm.packaged, missing: asm.missing, errors: val.errors, outDir, inputHash, stage };
  } finally {
    try { await run?.close?.(); } finally { lock?.release(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFlow2Delivery(process.argv.slice(2)).then((r) => { console.log(JSON.stringify(r, null, 1)); process.exit(r.ok ? 0 : 1); })
    .catch((e) => { console.error(`[flow2-delivery] ${e.message}`); process.exit(2); });
}
