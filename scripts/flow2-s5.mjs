// flow-v2 S5 报告与沟通段（1.0.0 P4 flow-v2 引入，方案 §5.5/§9"报告消费获准包"）
// 与旧 run-s8 的本质差异：报告只在明确指令（--report-order）后起草，且只消费"人工已审改"态
// 的问题包、内容绑定获准 packageRevision（§5.5"单纯查看草稿不构成出报告指令"；E05 旧批准不放新包）。
// 复核 fail 全进缺陷账（defect-registry，对象=rpt:<报告版本>，与 S4 的 pkg: 作用域天然区分，D03）；
// 跨段缺陷归口 owner 派带 deps 任务，依赖未过不宣布质量通过（E02）；上游换版再生后报告按新获准版本
// 重出，旧报告版本作废留痕。G5 送审一次停点；G6 沟通完成确认与批准分离——runner 不自签，
// 只认人工通道（channel:human）且时序在 G5 批准之后的 G6 确认账（F03）。
// 资料缺口走 materials-registry.demand 追加需求 + 阻塞任务记解阻条件（E03），不伪造措辞掩盖。
// 形态照 pi-ctl 薄接口模式：核心 runFlow2S5(argv, deps) 依赖注入，selftest 以假 host 零模型驱动。
// 用法：node scripts/flow2-s5.mjs --project-root <项目根> --run-dir <runDir> [--caller pi-main]
//       [--report-order "出报告指令原文"] [--material-gap "资料名|说明|责任角色|解阻条件"（可重复）]
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, appendFileSync, openSync, fsyncSync, closeSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { productionDeps, assertStageDeps } from "../src/flow2-deps.mjs"; // A1：生产依赖工厂＋入口能力核验
import { stageReview } from "../src/stage-review.mjs"; // A3：S5 补 QA（独立完整性检查）
import { recordDispatchTelemetry } from "../src/flow2-telemetry.mjs"; // 第 0 步计量：派发/复用命中入账
import { readLease, assertCanDispatch } from "../src/control.mjs";
import { readFindingsStructure, assertStructureCovers, assembleFindingsMarkdown, assembleZeroFindingsMarkdown, findingsHeader, allFindings, findingPaperFiles, FINDINGS_STRUCTURE_REL, FINDINGS_DOC_REL, FINDINGS_DRAFT_NAME, FD_PAPER_DIR } from "../src/findings-merge.mjs"; // 交付 redesign：审计发现三线
import { readMinimalFacts } from "./flow2-s1.mjs";
import { submitJob, transitionJob, getJob, markConsumed, readJobPayload, readBoundJobResult, inputHash } from "../src/job-ledger.mjs";
import { settleDispatch, withContractRetry, contractError, verifyCompletion, CONTRACT_VERSION } from "../src/completion-contract.mjs"; // 完成契约：共享落账＋换号重派预算
import { parseJsonTail } from "../src/trailing-json.mjs";
import { acceptExecWithRecovery, readChecks } from "./flow2-s3.mjs"; // 违约换号重派沿链复用（S3 exec 同款恢复受理）；readChecks＝有效账（gap⑤ 作废保留号派生）
import { rulesBundleStamp } from "../src/rules-bundle.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { assertHeldProjectLock } from "./flow2-s1.mjs"; // C07：stage service 锁上下文核验（与 S1 同闸）
import { humanConfirm, listDecisions, verifyDecisionTrustedRef, detectFlow } from "../src/gates.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import * as reg from "../src/materials-registry.mjs";
import { batchTag } from "./flow2-s4.mjs"; // 与 S4 同口径：批次对账标签 = 获准包版本集合的 sha
import { assertIntegrity } from "../src/index-check.mjs";

/** S5 出口闸（B5-① 2026-11-19 用户拍板接线，索引与编号规范 3.5 收口机检落地）：
 *  收口前跑引用完整性机检——断链/重号/枚举越界 fail-closed 停线；
 *  serial-gap（流水缺号）只告警不拦：p6 崩溃换号史造成的合法缺号不应误伤收口（应作废保留靠人工清账）。 */
/** gap⑤：作废保留号派生（纯函数，供回归直测）——**不改问题包账**（旧获准片段不迁移，既有安全语义），
 *  纯由有效账 readChecks 判：①改判降级（有效结论非 confirmed/finding，实案 ISS-2 降资料不足）；
 *  ②同核查单被新号取代（有效 issueId≠本号，实案 ISS-9→ISS-21 换版）。有效账无此核查单（跨 run 策展件）→ 保留不判作废。
 *  返回作废保留号数组，喂 index-check 闭合/流水缺号豁免（非漏登记/来源断裂，不自动改号吞并）。 */
export function deriveVoidedIssues(runDir) {
  const eff = readChecks(runDir);
  const voided = [];
  for (const [id, issue] of ip.readPackages(runDir).issues) {
    if (!/^ISS-\d+$/.test(id)) continue;
    const fr = issue.fragment ?? {};
    const e = eff.get(`${fr.programId}|${fr.checkId}`);
    if (!e) continue;
    if (e.conclusion !== "confirmed" && e.conclusion !== "finding") voided.push(id);
    else if (e.issueId && e.issueId !== id) voided.push(id);
  }
  return voided;
}
export function s5ExitGate(projectRoot, runDir = null) {
  const voidedIssues = runDir ? deriveVoidedIssues(runDir) : []; // gap⑤：作废保留号豁免（有效账派生，不改问题包账）
  const v = assertIntegrity({ root: projectRoot, voidedIssues });
  const gaps = v.filter((x) => x.rule === "serial-gap");
  const hard = v.filter((x) => x.rule !== "serial-gap");
  for (const g of gaps) console.warn(`[S5 出口闸·告警] ${g.message}`);
  if (hard.length) {
    const detail = hard.slice(0, 8).map((x) => `${x.rule}${x.id ? `｜${x.id}` : ""}：${x.message}`).join("\n  ");
    throw Object.assign(new Error(`S5 出口闸 FAIL：索引完整性机检 ${hard.length} 项违规——\n  ${detail}${hard.length > 8 ? `\n  …另有 ${hard.length - 8} 项` : ""}`), { code: "GATE" });
  }
  return { hard: 0, serialGapWarnings: gaps.length };
}

import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs"; // C01：出厂件快照（文件+上游输入集合绑定）
import { renderReportOffice, inspectReportOffice, computeInputSetHash, parseReportReviewReceipt, validateReportReview, reviewPolicyHashOf, REPORT_SECTIONS } from "../src/report-review-contract.mjs"; // C02：真实 DOCX 渲染/机检 + 输入集合摘要 + 复核严格契约
import { isV3Run } from "../src/issue-events.mjs";
import { readIssueView } from "../src/issue-view.mjs";
import { autoArchiveScribe } from "../src/scribe-auto.mjs"; // 门禁后归档自动化（2026-11-08）
import { validateReportSources } from "../src/delivery-closure.mjs"; // C09：报告只认获准包核验点补强（§13-6）

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const argsAll = (argv, k) => argv.flatMap((a, i) => (a === `--${k}` ? [argv[i + 1]] : []));
const need = (argv, k) => { const v = arg(argv, k); if (!v) throw new Error(`缺 --${k}`); return v; };
const sha = (s) => createHash("sha256").update(s).digest("hex");

// C02：renderReport/inspectReport 默认连真实 Office 工具（render-report-docx.py + python-docx 机检）；
// 测试可注假，但独立真实渲染组在 tests/s5-final-report-v3.test.mjs（假依赖不替代真实组）。
const defaultDeps = () => productionDeps(); // A1：生产装配单源（src/flow2-deps.mjs），整案与单段同一工厂

const REPORT_STATE = "s5-report.json";           // 当前报告版本记录（tmp+rename 单文件态）
const obsoletePath = (runDir) => join(runDir, "s5-report-obsolete.jsonl"); // 作废报告留痕（append-only）

function loadReportState(runDir) {
  const p = join(runDir, REPORT_STATE);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return null; } // 坏文件按无报告处理：重出一份
}
function saveReportState(runDir, state) {
  const p = join(runDir, REPORT_STATE);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
  renameSync(tmp, p);
}
function markObsolete(runDir, state, reason, now) {
  appendFileSync(obsoletePath(runDir), JSON.stringify({
    reportRevision: state.reportRevision, contentRev: state.contentRev ?? 0,
    packages: state.packages, invalidatedAt: new Date(now ?? Date.now()).toISOString(), reason,
  }) + "\n", "utf-8");
}

/** 获准包 = 人工已审改 且 现行批准绑定当前 packageRevision（E05：状态不够/版本不符一律拒）
 *  A2 补强：再按有效核查账（readChecks，supersede 优先）排除作废保留号——旧 G4 批准后降级/换号的问题
 *  不再构成报告的有效来源；旧包与旧批准原样保留（不迁移不删除），只是不再被当作当前有效来源消费。
 *  没有对应核查记录的跨轮策展件不擅自判废（deriveVoidedIssues 对账外件返回空，自然保留）。 */
export function approvedPackages(runDir) {
  const voided = new Set(deriveVoidedIssues(runDir));
  const excluded = [];
  // R1：批准消费核验可信凭据——批准决定须在裁决账可查、human 通道、trustedRef 未撤销且绑定相符；
  // 缺凭据的旧批准保留历史但不放行（flow-v1 盲测语义不变）。
  const strict = detectFlow(runDir) === "flow-v2";
  const decisions = strict ? listDecisions(runDir) : null;
  const trustedApproval = (p) => {
    const a = ip.currentApproval(runDir, p.packageId);
    if (!a) return false;
    if (!strict) return true;
    const dec = decisions.find((x) => x.d === a.d);
    return !!dec && dec.channel === "human" && verifyDecisionTrustedRef(runDir, dec);
  };
  const out = ip.listPackages(runDir)
    .filter((p) => p.state === "人工已审改" && trustedApproval(p))
    .filter((p) => {
      if (!p.issueId || !voided.has(p.issueId)) return true; // 零问题说明包（无 issueId）与账外策展件不受影响
      excluded.push(p.issueId);
      return false;
    })
    .map((p) => ({ pkg: p, approval: ip.currentApproval(runDir, p.packageId) }));
  if (excluded.length) console.error(`[S5] 有效来源排除作废保留号（旧批准原样保留，不删除不迁移）：${excluded.join("、")}`); // 显形不静默
  return out;
}

/** R1：G6 沟通确认判定（导出供直测）——只认人工通道、时序在 G5 之后、且结构化 bindings 精确等于
 *  当前报告版本与确切 G5 决定号（不用文字 includes 代替精确匹配）；G5 记录本身也须是可信人工批准。
 *  g5Decision 给了但账里查无有效记录 → g5Rec=null → 任何 G6 不命中（缺 G5 记录必须拒绝）。 */
export function findG6Confirmation(runDir, { reportRevision, g5Decision } = {}) {
  const g5Rec = g5Decision
    ? listDecisions(runDir).find((d) => d.d === g5Decision && d.gate === "G5" && d.channel === "human" && d.flowVersion === "flow-v2" && verifyDecisionTrustedRef(runDir, d)) ?? null
    : null;
  const hit = (d) => {
    if (d.gate !== "G6" || d.channel !== "human" || d.flowVersion !== "flow-v2") return false;
    if (d.bindings?.reportRevision !== reportRevision || d.bindings?.g5Decision !== g5Decision) return false; // 精确绑定，缺 bindings 的旧式 G6 不认
    return g5Rec != null && d.at > g5Rec.at && verifyDecisionTrustedRef(runDir, d);
  };
  return { g6: listDecisions(runDir).find(hit) ?? null, g5Rec, g5Missing: !!g5Decision && !g5Rec };
}

/** 报告版本 = 获准包修订集合的对账标签；内容返工再叠 contentRev（G5 审改后不重置批次、只翻内容版） */
export function reportTagOf(runDir, packageIds, contentRev = 0) {
  return `${batchTag(runDir, packageIds)}${contentRev ? `:c${contentRev}` : ""}`;
}

// 旧整篇 reportPrompt 已随交付 redesign 退役（2026-12-03）：审计发现叙述在 S4 并归段由 AI 写成，
// S5 机械装配＋渲染（draft 内），G5 审改走 flow2-s5:rev 修订派发。

// C02：复核 prompt 携带绑定头（当前版本/口径指纹/输入集合/包绑定/出厂文件/章节）——
// verifier 逐项核现值后原样回显进 coverage，机器侧再由 validateReportReview 对碰（人不核即不过）。
function verifyReportPrompt(projectRoot, approved, reportRevision, bindingHeader) {
  return [
    `你是 verifier。当前为 flow-v2 S5：报告独立复核（对当前版本，不把作者自检当独立复核）。`,
    `复核对象：deliverables/审计发现.docx（出厂件）＋ runDir/中间稿/审计发现.md（docx 渲染源稿）＋ analysis/PPT汇报内容.md（内部素材）＋ analysis/问题底稿/（FD 问题底稿，并归溯源行须与结构一致）；发现表述必须逐条对得上获准包当前版本（issueRevision/packageRevision 与批准账），金额同源只列一次、禁跨发现相加。`,
    ...approved.map(({ pkg, approval }) => `- ${pkg.issueId ?? `${pkg.packageId}（零问题说明包）`}：v${pkg.issueRevision}/p${pkg.packageRevision}｜批准账 ${approval.d}｜底稿 ${(pkg.workingPapers[0]?.file ?? "?")}`),
    `报告版本：${reportRevision}`,
    `【绑定头】逐项核对其与当前实际一致（上游获准包/出厂文件/输入集合摘要），原样回显进 coverage；不一致即 fail：`,
    JSON.stringify(bindingHeader),
    `fail 项给结构化检查号（checkId）、级别（P0/P1 阻断）、整改要求、targets（cross=跨段）与 owner（上游责任角色）。`,
    `回复最后一行 JSON（schemaVersion=3）：{"schemaVersion":3,"done":true,"reportRevision":"${reportRevision}","reviewPolicyHash":"${bindingHeader.reviewPolicyHash}","coverage":{"inputSetHash":"…","packageBindings":[…],"artifacts":[…],"issueIds":[…],"sections":[…]},"checks":[{"checkId":"R-01","level":"P0","text":"…","targets":["cross"],"owner":"audit-scientist","issueId":"<issueId 或省略>"}]}`,
    `无 fail 时 checks 给空数组，但 coverage 必须完整回显——空壳 {checks:[]} 不过闸。`,
  ].join("\n");
}

// 规则 bundle 印记并进派单 input：inputHash 随规则版本走（run 级快照同 run 内不变，同号同参复用不受影响）。
// 边界：旧 run 无快照时 stamp 为 ""——input 逐字节不变；已带印记的输入（崩溃恢复回放）不重复追加。
const stampDispatchInput = (runDir, input) => {
  const stamp = rulesBundleStamp(runDir);
  return stamp && !input.endsWith(stamp) ? input + stamp : input;
};

/** 受理→派发→回执→状态机。
 *  完成账只绑定独占答案文件（runDir/flow2-s5-snaps/results/<sha(jobId,attemptId)>.json）；阶段别名可覆盖，不能充当缓存或验收权威。
 *  复用只认绑定齐全的完成账（输入 payload／resultHash／快照逐项核对）——旧账缺字段不补造证明。
 *  完成契约（2026-11-28 C1/C4）：会话 done ≠ 任务完成——三重契约满足才写独占快照并一条账行落齐 done（markConsumed）；
 *  违约/会话失败走 settleDispatch 记 failed（不挂 done 回执）→ withContractRetry 预算内换号重派（≤3 轮、同因 2 次即停），
 *  停线抛 CONTRACT_VIOLATION。
 *  受理保留 S5 自己的纪律（FM-09）：首次受理沿用 submitJob——同号 failed 不静默重跑，生成失败的恢复须显式干预；
 *  只有带换号留痕（supersede）的 failed 链才沿链复用/再开新号，违约后的重派与跨运行续跑才走得通。 */
export async function dispatchJob(run, runDir, baseSpec, deps, { snapshot } = {}) {
  baseSpec = { ...baseSpec, input: stampDispatchInput(runDir, baseSpec.input) };
  let first = true;
  const accept = (b) => {
    if (first) {
      first = false;
      const accepted = submitJob(runDir, b);
      if (!accepted.ok) throw Object.assign(new Error(accepted.reason), { code: "REJECTED" });
      if (accepted.reused && accepted.job.status === "failed" && !(accepted.job.receipts ?? []).some((r) => r.gate === "supersede")) {
        throw Object.assign(new Error(`任务 ${b.jobId} 已登记为 failed：${accepted.job.failReason ?? ""}`), { code: "FAILED" });
      }
      if (!(accepted.reused && accepted.job.status === "failed")) return b;
    }
    return acceptExecWithRecovery(runDir, b);
  };
  const res = await withContractRetry({
    runDir, baseSpec, accept,
    exec: async (spec, { startedAt }) => {
      const job = getJob(runDir, spec.jobId);
      const actualSnapshot = resolve(runDir, "flow2-s5-snaps", "results", `${sha(JSON.stringify([spec.jobId, job.attemptId]))}.json`);
      const binding = (resultHash) => ({ jobId: spec.jobId, inputHash: inputHash(spec.input), resultHash, snapshot: actualSnapshot, snapshotFp: resultHash });
      if (job.status === "done") { // 复用：只认输入/结果/快照绑定齐全的完成账
        recordDispatchTelemetry(runDir, { jobId: spec.jobId, attemptId: job.attemptId ?? null, reused: true }); // cache-hit 计量
        const payload = readJobPayload(runDir, job);
        const rc = job.receipts.findLast((r) => r.gate === "dispatch" && r.status === "done");
        if (!payload.ok || inputHash(payload.input) !== job.inputHash || job.resultRef !== actualSnapshot || job.resultHash !== rc?.resultHash) {
          throw Object.assign(new Error(`任务 ${job.jobId} 缓存输入/结果绑定缺失或失配——不为旧账补造证明`), { code: "GATE" });
        }
        return { ok: true, jobId: spec.jobId, reused: true, settled: null, text: readBoundJobResult(runDir, binding(job.resultHash), spec.agent) };
      }
      const started = transitionJob(runDir, spec.jobId, "running");
      if (!started.ok) throw Object.assign(new Error(started.reason), { code: "REJECTED" });
      const settled = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId });
      const text = settled.status === "done" ? await deps.answerText(run, settled) : "";
      // 会话未 done／契约违约：settleDispatch 记 failed 并写明缺什么，不挂 done 回执（违约由 withContractRetry 决定是否换号）；
      // 契约满足则不在此落账——下方写独占快照后由 markConsumed 一条账行落齐 done
      if (settled.status !== "done" || !verifyCompletion({ spec, text, runDir }).ok) {
        return settleDispatch(runDir, spec, { sessionOk: settled.status === "done", text, settled, startedAt, reason: settled.reason });
      }
      mkdirSync(dirname(actualSnapshot), { recursive: true });
      // 独占创建并同步落盘：崩溃留下的孤儿文件也不覆写，不靠重跑补造历史结果。
      const fd = openSync(actualSnapshot, "wx");
      try { writeFileSync(fd, text, "utf-8"); fsyncSync(fd); } finally { closeSync(fd); }
      const resultHash = sha(readFileSync(actualSnapshot));
      if (snapshot) {
        if (resolve(snapshot) === actualSnapshot) throw Object.assign(new Error("阶段别名不能指向权威答案快照"), { code: "GATE" });
        mkdirSync(dirname(snapshot), { recursive: true });
        writeFileSync(snapshot, readFileSync(actualSnapshot));
      }
      if (getJob(runDir, spec.jobId)?.status !== "running") return { ok: false, kind: "ledger-conflict", jobId: spec.jobId, reason: "任务已被别处落定，本次不落账（先落者为准）" };
      // 一条权威账行落齐 done/attempt/回执/输入与结果绑定（回执带契约版本），不能先转 done 再补字段。
      recordDispatchTelemetry(runDir, { jobId: spec.jobId, attemptId: job.attemptId, createdAt: job.createdAt ?? null, startedAt, end: Date.now(), ok: true, status: "done" }); // 计量：S5 成功路径（不经 settleDispatch）
      const consumed = markConsumed(runDir, spec.jobId, { attemptId: job.attemptId, resultRef: actualSnapshot, resultHash, receipt: { conversationId: settled.conversationId ?? null, contract: CONTRACT_VERSION, startedAt: new Date(startedAt).toISOString() } });
      if (!consumed.ok) throw Object.assign(new Error(consumed.reason), { code: "FAILED" });
      return { ok: true, jobId: spec.jobId, reused: false, settled, text: readBoundJobResult(runDir, binding(resultHash), spec.agent) };
    },
  });
  if (!res.ok) throw contractError(res);
  return res;
}

export async function runFlow2S5(argv, deps = defaultDeps()) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = need(argv, "run-dir");
  const lock = acquireProjectRunLock(projectRoot, { script: "flow2-s5", runDir }); // 项目级单写者：CLI 行为不变，自取锁再调 service
  return runFlow2S5Service(argv, deps, lock);
}

// C07（方案 §11）：阶段内部执行体抽为可复用 service；整案 runner 持同一把项目锁调入，严禁双重 acquire
export async function runFlow2S5Service(argv, deps = defaultDeps(), lockContext) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = need(argv, "run-dir");
  assertHeldProjectLock(projectRoot, lockContext);
  assertStageDeps("S5", deps); // A1：入口核验必需能力（renderReport/inspectReport 缺了＝最终件闸静默跳过）
  const caller = arg(argv, "caller") ?? "pi-main";
  const orderText = arg(argv, "report-order");
  const gaps = argsAll(argv, "material-gap");

  const lease = readLease(runDir);
  if (!lease || lease.holder !== caller) throw new Error(`无调度权：先 pi-ctl bind --run-dir ${runDir} --caller ${caller} --flow-version flow-v2`);
  if (lease.identity?.flowVersion !== "flow-v2") {
    throw new Error(`flow2 runner 须 flow-v2 租约（当前 ${lease.identity?.flowVersion ?? "未登记"}）——flow-v1 语义已随旧 runner 退役删除（旧 runner 已随历史清理删除）——请核实租约来源，以 flow-v2 重新 bind`);
  }
  const gate0 = assertCanDispatch(runDir, caller);
  if (!gate0.ok) throw new Error(gate0.reason);

  // ── E03：报告阶段发现的资料缺口 → 主清单追加需求 + 阻塞任务记解阻条件（显形，不措辞掩盖）──
  const gapRecords = [];
  if (gaps.length) {
    reg.init(projectRoot);
    for (const g of gaps) {
      const [name, note = "", owner = "doc-extractor", unblock = ""] = g.split("|").map((x) => x.trim());
      if (!name) continue;
      const d = reg.enqueueGap(projectRoot, { gap: { 资料名: name, 缺什么: note }, source: "报告阶段缺口", agent: owner }); // B 方案：登记队列，scribe 消费
      const jobId = `flow2-s5:gap:${sha(`${name}|${note}`).slice(0, 8)}`;
      const accepted = submitJob(runDir, { jobId, agent: String(owner).split(/[＋+（(]/)[0].trim() || "doc-extractor", action: "collect-material", input: stampDispatchInput(runDir, `补齐资料《${name}》：${note}${unblock ? `｜解阻条件：${unblock}` : ""}`) }); // 主责段归一，与 S3 gap 同口径（评审 M3）
      if (accepted.ok && !accepted.reused && unblock) transitionJob(runDir, jobId, "blocked", { reason: `解阻条件：${unblock}` });
      gapRecords.push({ name, itemId: d.item?.itemId ?? null, jobId, unblocked: !unblock });
    }
  }

  // ── 无明确指令：只列获准包清单，不产报告（§5.5 单纯查看草稿≠出报告指令）──
  const approved = approvedPackages(runDir);
  if (!orderText) {
    return { ok: true, listedOnly: true, approved: approved.map(({ pkg, approval }) => ({
      packageId: pkg.packageId, issueId: pkg.issueId, issueRevision: pkg.issueRevision,
      packageRevision: pkg.packageRevision, approval: approval.d,
    })), gaps: gapRecords, reportProduced: false };
  }
  if (!approved.length) {
    throw Object.assign(new Error("拒：无「人工已审改」且批准绑定当前版本的问题包——状态不够/版本不符不出报告（E05）；先完成 S4 成套与 G4 人工批准"), { code: "REJECTED" });
  }
  // C02 无问题项目受控分支：零问题说明包必须有真实程序覆盖+缺口披露（登记时强制），且已走人工批准——
  // 不为出报告塞假 ISS；覆盖说明文本进起草输入（口径：覆盖=执行证明，缺口=披露项）。
  if (approved.some(({ pkg }) => pkg.zeroIssues)) {
    const bad = approved.filter(({ pkg }) => pkg.zeroIssues && !(pkg.coverage?.text && String(pkg.coverage.text).trim()));
    if (bad.length) throw Object.assign(new Error(`零问题包缺真实覆盖说明：${bad.map((b) => b.pkg.packageId).join("、")}——不伪造覆盖出报告`), { code: "REJECTED" });
  }
  const run = await deps.openRun(runDir, { cwd: projectRoot });
  try {
    run.control = { holder: caller, generation: lease.generation };
    const snapDir = join(runDir, "flow2-s5-snaps");
    mkdirSync(snapDir, { recursive: true });
    const snap = (name) => join(snapDir, `${name.replace(/[^\w.-]+/g, "_")}.json`);
    const packageIds = approved.map(({ pkg }) => pkg.packageId);
    const bindOf = () => Object.fromEntries(approved.map(({ pkg }) => [pkg.packageId, pkg.packageRevision]));

    // ── 版本绑定/作废：获准集合变化（上游换版再生）→ 旧报告版本作废留痕，按新获准版本重出 ──
    let state = loadReportState(runDir);
    const currentTag = reportTagOf(runDir, packageIds);
    let contentRev = 0;
    if (state) {
      const changed = state.baseTag !== batchTag(runDir, packageIds);
      if (changed) {
        markObsolete(runDir, state, "获准包版本变化（上游换版再生），旧报告版本作废", deps.now?.());
        // 作废只隔离旧报告作用域，不构成质量验收；历史缺陷保持原状态与关闭版本。
        state = null;
      } else {
        contentRev = state.contentRev ?? 0;
      }
    }
    const reportRevision = () => reportTagOf(runDir, packageIds, contentRev);

    // 用户裁定 2026-11-25：md 一律是中间稿/工作件，不进 deliverables/（交付目录只出 Word/Excel，s1 通知书只交 docx 为先例）。
    // 报告 md 落 runDir 中间稿（装配产物+docx 渲染源稿）；runDir 未必在项目根内，中间稿一律走绝对路径，不进项目根相对清单。
    const reportDraftAbs = join(runDir, FINDINGS_DRAFT_NAME);
    const pptRel = join("analysis", "PPT汇报内容.md"); // PPT 汇报内容 = 内部素材，归 analysis/（项目根相对）
    const gateFiles = () => {
      for (const [label, abs] of [[FINDINGS_DRAFT_NAME + "（runDir 中间稿）", reportDraftAbs], [pptRel, join(projectRoot, pptRel)]]) {
        if (!existsSync(abs) || readFileSync(abs).length < 50) {
          throw Object.assign(new Error(`机读闸 FAIL：${label} 缺失或过短（report-writer 未落盘）`), { code: "GATE" });
        }
      }
      // C09 核验点补强（§13-6）：报告只认获准包——在册未获准问题号出现在人读件 = 从未审草稿拿额外发现；
      // 获准问题号未在报告正文出现 = 并归吞原编号（PPT 是摘要件：只查越源，不查吞号）。
      const ledgerIds = [...ip.readPackages(runDir).issues.keys()];
      const zeroIds = new Set(approved.filter((a) => a.pkg.zeroIssues).map((a) => a.pkg.issueId));
      const approvedIds = approved.map((a) => a.pkg.issueId).filter((id) => id && !zeroIds.has(id));
      const reportText = readFileSync(reportDraftAbs, "utf-8");
      const pptText = readFileSync(join(projectRoot, pptRel), "utf-8");
      const bad = [
        ...validateReportSources({ text: `${reportText}\n${pptText}`, approvedIssueIds: approvedIds, ledgerIssueIds: ledgerIds }).errors.filter((e) => e.code === "REPORT_FROM_UNAPPROVED"),
        ...validateReportSources({ text: reportText, approvedIssueIds: approvedIds, ledgerIssueIds: ledgerIds }).errors.filter((e) => e.code === "REPORT_MERGE_SWALLOWED_ID"),
      ];
      if (bad.length) throw Object.assign(new Error(`报告来源闸 FAIL：${bad.map((e) => e.message).join("；")}`), { code: "GATE" });
      // 交付 redesign 闸：结构覆盖获准集＋每子发现详情指针在正文＋问题底稿逐 FD 在盘（编号三处一致）。
      if (approvedIds.length) {
        const structure = findingsStructureOf();
        for (const f of allFindings(structure)) {
          if (!reportText.includes(`详情见问题底稿 ${f.fdId}`)) throw Object.assign(new Error(`审计发现缺子发现 ${f.fdId} 的详情指针（详情见问题底稿 ${f.fdId}）`), { code: "GATE" });
        }
        findingPaperFiles(projectRoot, structure); // 缺件/重件即 GATE
      }
    };

    // ── 交付 redesign（2026-12-03 用户审准）：审计发现＝S4 并归结构的机械装配（叙述已在并归段由 AI 写成，
    // 绑定获准事实），S5 只装配＋渲染＋修订，不再逐节重写（防叙述漂移获准事实）。G5 审改走 report-writer 只改被点项。──
    const findingsStructureOf = () => {
      const s = readFindingsStructure(projectRoot);
      assertStructureCovers(s, approved.filter((a) => !a.pkg.zeroIssues).map((a) => a.pkg.issueId));
      return s;
    };
    const headerOf = () => findingsHeader({ projectRoot, issues: [...ip.readPackages(runDir).issues.values()], minimalFacts: readMinimalFacts(projectRoot).facts, now: deps.now?.() });
    const draft = async (feedback, tag) => {
      const zero = approved.find((a) => a.pkg.zeroIssues);
      const md = zero
        ? assembleZeroFindingsMarkdown(headerOf(), zero.pkg.coverage)
        : assembleFindingsMarkdown(findingsStructureOf(), headerOf());
      mkdirSync(dirname(reportDraftAbs), { recursive: true });
      writeFileSync(reportDraftAbs, md + "\n", "utf-8");
      if (feedback) {
        // G5 审改：report-writer 在当前源稿上只改被点项（事实数字不得改、抬头与编号追溯索引不得删）
        await dispatchJob(run, runDir, {
          jobId: `flow2-s5:rev:${tag}`, agent: "report-writer", action: null,
          input: [
            `你是 report-writer。flow-v2 S5 审计发现审改：只改 ${reportDraftAbs} 中被点项，其余保持原样。`,
            `【G5 返工·人审意见】${feedback}`,
            `纪律：事实与数字照获准问题包与问题底稿，不臆造；不删抬头三行与问题底稿索引；不改 FD 编号与「详情见问题底稿 FD-x」；金额同源只列一次、禁跨发现相加；定性定级归人工。`,
            `修改后落盘原文件，回复最后一行 JSON：{"rev":"审计发现.md","done":true}`,
          ].join("\n"),
          outputClaim: reportDraftAbs,
        }, deps, { snapshot: snap(`rev-${tag}`) });
        if (!existsSync(reportDraftAbs) || readFileSync(reportDraftAbs).length < 50) throw Object.assign(new Error(`审计发现审改稿未落盘`), { code: "GATE" });
      }
      // PPT 摘要件（与审计发现同构，一次小派发）
      await dispatchJob(run, runDir, { jobId: `flow2-s5:ppt:${tag}`, agent: "report-writer", action: null, input: `你是 report-writer。基于已装配审计发现 ${reportDraftAbs} 写 PPT 汇报内容（逐发现要点摘要，与审计发现同构），落盘 ${join(projectRoot, pptRel)}。回复最后一行 {"ppt":"analysis/PPT汇报内容.md","done":true}`, outputClaim: pptRel }, deps, { snapshot: snap(`ppt-${tag}`) });
      return {};
    };


    // ── C02：报告输入集合（上游绑定）/出厂文件清单/最终件闸 ──
    const docxRel = FINDINGS_DOC_REL;
    const policyHash = reviewPolicyHashOf();
    const computeReportInputs = () => {
      const issues = ip.readPackages(runDir).issues;
      const bindings = isV3Run(runDir) ? readIssueView({ runDir }).materialBindings : new Map();
      return {
        projectId: projectRoot.split(/[\\/]/).pop(), runId: runDir.split(/[\\/]/).pop(),
        subject: projectRoot.split(/[\\/]/).pop(), // 主体以项目根名为准（项目名片归 S1；C08 接入后再对齐名片口径）
        periodStart: [...issues.values()].map((i) => i.fragment?.periodStart).filter(Boolean).sort()[0] ?? "未登记",
        periodEnd: [...issues.values()].map((i) => i.fragment?.periodEnd).filter(Boolean).sort().at(-1) ?? "未登记",
        commitSeq: isV3Run(runDir) ? readIssueView({ runDir }).commitSeq : null,
        // 交付 redesign：并归结构进输入集合绑定——结构换版（重并归）即旧报告批准失效（闸不减只补强）。
        findingsFp: existsSync(join(projectRoot, FINDINGS_STRUCTURE_REL)) ? sha(readFileSync(join(projectRoot, FINDINGS_STRUCTURE_REL))) : null,
        packages: approved.map(({ pkg, approval }) => {
          const bnd = (bindings.get(pkg.issueId) ?? []).filter((b) => b.issueRevision === pkg.issueRevision).at(-1) ?? null;
          return { issueId: pkg.issueId, issueRevision: pkg.issueRevision, packageId: pkg.packageId, packageRevision: pkg.packageRevision, factsFp: issues.get(pkg.issueId)?.factsFp ?? null, packVersionId: bnd?.packVersionId ?? null, approvalRef: approval?.d ?? null };
        }),
      };
    };
    // 绑定清单 = 中间稿（渲染源稿）+ PPT 素材 + 出厂件 docx；中间稿在 runDir（未必在项目根内），file 标签用正斜杠绝对路径保证 verifier 可定位、机侧可对碰
    const artifactBindingsOf = () => [
      { label: reportDraftAbs.replace(/\\/g, "/"), abs: reportDraftAbs },
      ...[pptRel, docxRel].map((rel) => ({ label: rel.replace(/\\/g, "/"), abs: join(projectRoot, rel) })),
    ].filter((a) => existsSync(a.abs)).map((a) => ({ file: a.label, sha256: sha(readFileSync(a.abs)) }));
    let lastFinal = null; // 最近一次最终件闸产物（review 现取）
    const finalArtifactsGate = async () => {
      // 最终 DOCX 必出：首次起草与每次 G5 返工都重新渲染+机检+快照；中间 MD 不代替
      const rr = await deps.renderReport({ projectRoot, sourceFile: reportDraftAbs, outputFile: join(projectRoot, docxRel), reportInputs: computeReportInputs() });
      const insp = await deps.inspectReport({
        file: join(projectRoot, docxRel), expectedSourceHash: rr.sourceHash, expectedInputSetHash: rr.inputSetHash,
        expectContentContains: [...approved.filter((a) => !a.pkg.zeroIssues).map((a) => a.pkg.issueId), ...(approved.some((a) => a.pkg.zeroIssues) ? [] : allFindings(readFindingsStructure(projectRoot)).map((f) => f.fdId))],
        expectLayout: false, // 版式只在真实打开后判 passed（C11 真实验收组）；此处置实报 unverified
      });
      if (!insp.contentPassed || insp.layoutState === "failed")
        throw Object.assign(new Error(`报告 DOCX 机检 FAIL：${(insp.issues ?? []).join("；")}`), { code: "GATE" });
      // 快照只收项目根内文件（normRel 拒根外路径）：runDir 中间稿不进快照；源稿字节经 render 的 sourceHash 锚进 docx，每次送审前重渲染+重快照，源稿改动随 docx 体现在快照上
      const snapshot = await captureArtifactSnapshot({ projectRoot, files: [pptRel, docxRel], sourceRevision: reportRevision(), inputBindings: computeReportInputs() });
      lastFinal = { snapshot, inputSetHash: rr.inputSetHash, layoutState: insp.layoutState };
      return lastFinal;
    };
    // 起草（版本未变且已起草则复用——同 tag 同参数，重跑幂等）
    if (!state || state.reportRevision !== reportRevision()) {
      await draft(null, reportRevision());
      gateFiles();
      const fin = await finalArtifactsGate(); // C02：最终 DOCX 必出+机检+快照（送审前）
      saveReportState(runDir, { reportRevision: reportRevision(), baseTag: batchTag(runDir, packageIds), contentRev, packages: bindOf(), orderHash: sha(orderText).slice(0, 12), inputSetHash: fin.inputSetHash, snapshotHash: fin.snapshot.snapshotHash, layoutState: fin.layoutState, createdAt: new Date(deps.now?.() ?? Date.now()).toISOString() });
      state = loadReportState(runDir);
    } else {
      gateFiles(); // 版本没变：人读件必须在（可能被外部动过——机读闸照跑）
      const fin2 = await finalArtifactsGate(); // 重跑也重核当前出厂件（快照随当前文件与上游现取）
      saveReportState(runDir, { ...state, inputSetHash: fin2.inputSetHash, snapshotHash: fin2.snapshot.snapshotHash, layoutState: fin2.layoutState, recheckedAt: new Date(deps.now?.() ?? Date.now()).toISOString() }); // 状态账跟随最新实测（确认标签据此现取）
    }

    // ── 独立复核（C02 严格契约）：绑定 当前版本+出厂文件+上游输入集合+口径指纹；
    // 坏回执=「未完成复核」登记阻断（不当零缺陷）；校验不过=登记阻断不生成批准 ──
    const bindingHeader = { reviewPolicyHash: policyHash, inputSetHash: computeInputSetHash(computeReportInputs()), packageBindings: computeReportInputs().packages, artifacts: artifactBindingsOf(), issueIds: approved.map((a) => a.pkg.issueId).filter(Boolean), sections: [...REPORT_SECTIONS] };
    // 复核任务号绑绑定头指纹：出厂件/上游变了 → 新任务号重验（同号异参会被任务账拒，那是正确的）
    const vJobId = `flow2-s5:verify:${reportRevision()}:${sha(JSON.stringify(bindingHeader)).slice(0, 8)}`;
    const vSnap = snap(`verify-${reportRevision()}`);
    const vRes = await dispatchJob(run, runDir, { jobId: vJobId, agent: "verifier", action: null, input: verifyReportPrompt(projectRoot, approved, reportRevision(), bindingHeader), receiptRequired: false }, deps, { snapshot: vSnap });
    // 复用也只认绑定校验过的权威答案快照（dispatchJob 复用即回读），阶段别名快照不再当缓存读
    const vParsed = parseReportReviewReceipt(vRes.text);
    const reworkReturn = (extra = {}) => ({ ok: false, awaitingRework: true, reportRevision: reportRevision(), openDefects: dr.listOpen(runDir, { stage: "S5", blocking: true }).filter((d) => d.objectId.startsWith(`rpt:${reportRevision()}:`)).map((d) => `${d.defectId}(${d.status})`), crossJobs: [], review: null, gaps: gapRecords, ...extra });
    if (!vParsed.ok) {
      dr.registerFromReceipt(runDir, { checkId: "REVIEW-INCOMPLETE", level: "P1", veto: true, text: `复核回执未完成（不当零缺陷）：${vParsed.reason}` }, { objectId: `rpt:${reportRevision()}:batch`, objectVersion: reportRevision(), source: "verifier:s5", stage: "S5", owner: "verifier" });
      return reworkReturn({ reviewIncomplete: true });
    }
    let vFails;
    try {
      validateReportReview(vParsed.receipt, { reportRevision: reportRevision(), artifactBindings: artifactBindingsOf(), requiredIssueIds: approved.map((a) => a.pkg.issueId).filter(Boolean), reportInputs: computeReportInputs(), reviewPolicyHash: policyHash });
      vFails = vParsed.receipt.checks;
    } catch (e) {
      dr.registerFromReceipt(runDir, { checkId: "REVIEW-CONTRACT-FAIL", level: "P1", veto: true, text: `复核回执契约拒收：${e.message}` }, { objectId: `rpt:${reportRevision()}:batch`, objectVersion: reportRevision(), source: "verifier:s5", stage: "S5", owner: "verifier" });
      return reworkReturn({ contractRejected: true, contractReason: e.message });
    }
    const crossJobs = [];
    for (const it of vFails) {
      const pkg = it.issueId ? approved.find((a) => a.pkg.issueId === it.issueId) : null;
      const objectId = pkg ? `rpt:${reportRevision()}:${pkg.pkg.packageId}` : `rpt:${reportRevision()}:batch`;
      const r = dr.registerFromReceipt(runDir, { ...it, checkId: it.checkId ?? it.id }, {
        objectId, objectVersion: reportRevision(), source: "verifier:s5", stage: "S5",
        owner: it.owner ?? "report-writer", maxRounds: 3,
      });
      const cross = it.targets === "cross" || (Array.isArray(it.targets) && it.targets.includes("cross")) || (it.owner && it.owner !== "report-writer");
      if (r.defect && cross) {
        const jobId = `flow2-s5:rework:${r.defect.defectId}`;
        const accepted = submitJob(runDir, { jobId, agent: it.owner ?? "audit-scientist", action: "rework", input: stampDispatchInput(runDir, `缺陷 ${r.defect.defectId}（${r.defect.checkId}）：${r.defect.text}`), deps: [vJobId] });
        if (accepted.ok) crossJobs.push(accepted.job);
      }
    }
    const blocking = vFails.filter((x) => x.level === "P0" || x.level === "P1" || x.veto === true);
    const currentOpen = dr.listOpen(runDir, { stage: "S5", blocking: true }).filter((d) => d.objectId.startsWith(`rpt:${reportRevision()}:`));
    if (blocking.length || currentOpen.length) {
      // 旧报告缺陷保留历史，只核当前报告作用域；依赖未过不宣布质量通过。
      return { ...reworkReturn(), crossJobs };
    }

    // ── A3/R7：S5 QA（独立完整性检查）——统一验收函数：首次与 G5 返工后都调用（不只重跑 verifier）。
    // coverage 绑定须覆盖 QA 宣称检查的全部对象：出厂件＋问题清单 xlsx＋逐获准 ISS 底稿＋FD 问题底稿＋PPT。
    const runS5Qa = async (verifierText) => {
      const qaArtifactRels = [
        join("deliverables", "问题清单.xlsx"),
        ...approved.flatMap(({ pkg }) => pkg.workingPapers.map((w) => w.file)),
        ...(approved.some((a) => a.pkg.zeroIssues) ? [] : findingPaperFiles(projectRoot, readFindingsStructure(projectRoot)).map((p) => p.file)),
      ];
      const s5Coverage = [{
        object: "审计发现+问题清单+PPT+获准包底稿+FD问题底稿",
        reportRevision: reportRevision(),
        inputSetHash: computeInputSetHash(computeReportInputs()),
        artifacts: [
          ...artifactBindingsOf(),
          ...qaArtifactRels.filter((rel) => existsSync(join(projectRoot, rel))).map((rel) => ({ file: rel.replace(/\\/g, "/"), sha256: sha(readFileSync(join(projectRoot, rel))) })),
        ],
      }];
      const s5Qa = await stageReview({
        run, runDir, deps, dispatchJob, stage: "S5", objectId: "s5:report:batch", owner: "report-writer", // R7：逻辑对象稳定号——历史内容版 QA 缺陷经现行版本复验闭合
        qaPrompt: [
          `你是 qa-gatekeeper。当前为 flow-v2 S5：审计发现包完整性机器检查（不重复 verifier 的内容复核）。`,
          `检查：出厂件（deliverables/审计发现.docx、deliverables/问题清单.xlsx）在盘非空；逐获准问题底稿在案；FD 问题底稿逐件在盘且与结构登记一致；报告内问题号与获准包集合一一对应；PPT 素材在盘。`,
          `验收对象版本：${JSON.stringify(s5Coverage)}`,
          `须原样回显 coverage；不引用作者自检或 verifier 结论代验。`,
          `回复最后一行 JSON：{"fail_items":[{"id":1,"level":"P1","text":"…"}],"coverage":${JSON.stringify(s5Coverage)},"done":true}（无 fail 给 fail_items 空数组，仍须完整 coverage 和 done）`,
        ].join("\n"),
        coverage: s5Coverage, verifierReceiptText: verifierText ?? "",
      });
      if (!s5Qa.green) {
        dr.registerFromReceipt(runDir, { checkId: "S5-QA-BLOCK", level: "P1", veto: true, text: `S5 QA 未通过：${s5Qa.blocking.join("、") || s5Qa.qValid.reason}` }, { objectId: "s5:report:batch", objectVersion: reportRevision(), source: "qa:s5", stage: "S5", owner: "report-writer", maxRounds: 3 }); // 复核重要项修：挂 stageReview 同作用域，同版本修复重跑经现行版本复验自动闭合（原 rpt:<rev>:batch 错篮子致永不自动闭合）
        return false;
      }
      return true;
    };
    if (!(await runS5Qa(vRes.text ?? ""))) return reworkReturn({ qaBlocked: true });

    // ── G5 送审：一次停点；审改只翻内容版（contentRev++），旧 G5 确认不命中新内容版 ──
    // G5 送审清单：出厂件 docx + 问题清单 xlsx（WP-C 口径写死 deliverables/问题清单.xlsx）+ PPT 素材（analysis 内部件，仍是 G5 受审内容故留清单）+ 各包底稿；
    // 报告 md 是 runDir 中间稿（渲染源），不进交付/送审清单。
    const deliverables = [docxRel, join("deliverables", "问题清单.xlsx"), pptRel, ...approved.flatMap(({ pkg }) => pkg.workingPapers.map((w) => w.file)), ...(approved.some((a) => a.pkg.zeroIssues) ? [] : findingPaperFiles(projectRoot, readFindingsStructure(projectRoot)).map((p) => p.file))];
    const review = await deps.reviewDeliverable(run, {
      stage: "S5", g: "G5", label: "审计发现+PPT 内容（G5）",
      deliverables, maxRounds: 3,
      matterTag: () => reportTagOf(runDir, packageIds, contentRev),
      // C01/C02：批准放行前核出厂件快照仍代表当前文件与当前上游集合——上游升版/文件改动即 staleArtifacts 停线
      artifactSnapshot: () => lastFinal?.snapshot ?? null,
      currentInputBindings: () => computeReportInputs(),
      revise: async (feedback, n) => {
        contentRev++;
        await draft(feedback, reportTagOf(runDir, packageIds, contentRev));
        gateFiles();
        const fin = await finalArtifactsGate(); // 返工后最终 DOCX 重出+机检+快照（中间 MD 不代替）
        saveReportState(runDir, { reportRevision: reportTagOf(runDir, packageIds, contentRev), baseTag: batchTag(runDir, packageIds), contentRev, packages: bindOf(), orderHash: sha(orderText).slice(0, 12), inputSetHash: fin.inputSetHash, snapshotHash: fin.snapshot.snapshotHash, layoutState: fin.layoutState, revisedAt: new Date(deps.now?.() ?? Date.now()).toISOString() });
        // 内容版已翻：按 C02 严格契约重验当前版本（F02）
        const rTag = reportTagOf(runDir, packageIds, contentRev);
        const rHeader = { reviewPolicyHash: policyHash, inputSetHash: computeInputSetHash(computeReportInputs()), packageBindings: computeReportInputs().packages, artifacts: artifactBindingsOf(), issueIds: approved.map((a) => a.pkg.issueId).filter(Boolean), sections: [...REPORT_SECTIONS] };
        const rvJobId = `flow2-s5:verify:${rTag}:${sha(JSON.stringify(rHeader)).slice(0, 8)}`;
        const rv = await dispatchJob(run, runDir, { jobId: rvJobId, agent: "verifier", action: null, input: verifyReportPrompt(projectRoot, approved, rTag, rHeader), receiptRequired: false }, deps, { snapshot: snap(`verify-${rTag}`) });
        const rvParsed = parseReportReviewReceipt(rv.text);
        if (!rvParsed.ok) {
          dr.registerFromReceipt(runDir, { checkId: "REVIEW-INCOMPLETE", level: "P1", veto: true, text: `复核回执未完成（不当零缺陷）：${rvParsed.reason}` }, { objectId: `rpt:${rTag}:batch`, objectVersion: rTag, source: "verifier:s5", stage: "S5", owner: "verifier" });
          throw Object.assign(new Error(`G5 审改 r${n} 后复核回执未完成——登记阻断，停线待返工`), { code: "REWORK" });
        }
        let rvFails;
        try {
          validateReportReview(rvParsed.receipt, { reportRevision: rTag, artifactBindings: artifactBindingsOf(), requiredIssueIds: approved.map((a) => a.pkg.issueId).filter(Boolean), reportInputs: computeReportInputs(), reviewPolicyHash: policyHash });
          rvFails = rvParsed.receipt.checks;
        } catch (e) {
          dr.registerFromReceipt(runDir, { checkId: "REVIEW-CONTRACT-FAIL", level: "P1", veto: true, text: `复核回执契约拒收：${e.message}` }, { objectId: `rpt:${rTag}:batch`, objectVersion: rTag, source: "verifier:s5", stage: "S5", owner: "verifier" });
          throw Object.assign(new Error(`G5 审改 r${n} 后复核契约拒收——登记阻断，停线待返工`), { code: "REWORK" });
        }
        const rvBlock = rvFails.filter((x) => x.level === "P0" || x.level === "P1" || x.veto === true);
        for (const it of rvFails) {
          dr.registerFromReceipt(runDir, { ...it, checkId: it.checkId ?? it.id }, {
            objectId: `rpt:${rTag}:batch`, objectVersion: rTag,
            source: "verifier:s5", stage: "S5", owner: it.owner ?? "report-writer", maxRounds: 3,
          });
        }
        if (rvBlock.length) {
          throw Object.assign(new Error(`G5 审改 r${n} 后重验仍有阻断 fail——缺陷保持开放，停线待返工`), { code: "REWORK" });
        }
        // R7：G5 返工后重新验收适用 QA（不只重跑 verifier）——与首次送审同一完整验收链
        const rvText = rv.text ?? (rv.reused && rv.snapshot ? readFileSync(rv.snapshot, "utf-8") : "");
        if (!(await runS5Qa(rvText))) throw Object.assign(new Error(`G5 审改 r${n} 后 QA 复验未过——停线待返工`), { code: "REWORK" });
      },
    });
    if (!review.approved) return { ok: false, reportRevision: reportRevision(), review, gaps: gapRecords };
    // 门禁后归档自动化：G5 批准即自动派 scribe 归档
    await autoArchiveScribe(run, runDir, projectRoot, deps, { stage: "S5-G5", decision: review.decision, submit: (spec) => dispatchJob(run, runDir, spec, deps, {}) });

    // ── G6 沟通完成确认：与批准分离——只认人工通道、时序在 G5 批准之后、且 matter/text 同时绑定
    // 当前报告版本与确切 G5 决定号的确认账（A2：不只比较时间）；runner 不自签。缺 G5 记录必须拒绝。 ──
    const { g6, g5Rec } = findG6Confirmation(runDir, { reportRevision: reportRevision(), g5Decision: review.decision });
    if (!g6) {
      const g5Missing = review.decision && !g5Rec;
      return { ok: false, awaitingCommunication: true, reportRevision: reportRevision(), g5: review.decision ?? null, review, gaps: gapRecords,
        guidance: g5Missing
          ? `G5 批准决定 ${review.decision} 在裁决账中查无记录——缺 G5 记录必须拒绝：人工查明批准来源后重落 G5 确认，再做 G6 沟通确认`
          : `G5 已批准但沟通完成未确认（沟通留痕≠报告批准）：人工执行报告沟通后落账 pi-ctl confirm-human --stage S5 --g G6 --matter "报告沟通完成确认" --report-revision ${reportRevision()} --g5-decision ${review.decision ?? "?"} --approver <人>，再重跑本命令` };
    }
    // 门禁后归档自动化：G6 沟通确认后即自动派 scribe 归档
    await autoArchiveScribe(run, runDir, projectRoot, deps, { stage: "S5-G6", decision: g6.d, submit: (spec) => dispatchJob(run, runDir, spec, deps, {}) });
    s5ExitGate(projectRoot, runDir); // B5-① 出口闸：收口前引用完整性机检（断链/重号/枚举越界 fail-closed；流水缺号只告警；gap⑤ 作废保留号豁免）
    return { ok: true, reportRevision: reportRevision(), g5: review.decision, g6: g6.d, approved: packageIds, gaps: gapRecords, review };
  } finally {
    await run.close?.();
  }
}

// humanConfirm 的薄封装入口供 CLI/操作员使用（本函数不落模型账，仅转发人工通道）
export { humanConfirm };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFlow2S5(process.argv.slice(2)).then((r) => {
    if (r.awaitingCommunication) { console.log(`停线等沟通确认（exit 0）：${r.guidance}`); process.exit(0); }
    if (r.review?.awaitingClearance) { console.log("停线等人工确认（exit 0）：人工通道确认后重跑同命令续跑"); process.exit(0); }
    if (r.review?.awaiting) { console.log("停线等反馈（exit 0）：写入 反馈/S5.md 后重跑同命令续跑"); process.exit(0); }
    if (r.awaitingRework) { console.log(`停线待返工（exit 0）：未决缺陷 ${(r.openDefects ?? []).join("、")} 关闭且获准包再生后重跑同命令（报告将按新获准版本重出）`); process.exit(0); }
    if (r.listedOnly) { console.log(JSON.stringify({ listedOnly: true, approved: r.approved, gaps: r.gaps }, null, 1)); process.exit(0); }
    console.log(JSON.stringify({ ok: r.ok, reportRevision: r.reportRevision, g5: r.g5 ?? null, g6: r.g6 ?? null, approved: r.approved, gaps: r.gaps }, null, 1));
  }).catch((e) => {
    console.error(`[flow2-s5] 停线：${e.message}`);
    process.exit(e.code === "REJECTED" ? 3 : 2);
  });
}
