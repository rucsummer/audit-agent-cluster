// C07 跨段返工闭环（方案 §11 + §9 硬验收整案形态）：S5 复核出跨段缺陷 → submitJob 登记 →
// runFlow2Case resume 经 C05 consumeReadyJobs 实际执行返工任务（假 dispatch 内做上游再生）→
// 结果消费（markConsumed）→ 重跑报缺段按新获准版本重出报告 → 人工销项决定 → closeDefect 销项证明。
// 零模型：全部派发走假 host（pilot 同形夹具）；夹具自建自清于 tests/_artifacts/synthetic/c07/cross/。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { runFlow2Case } from "../src/flow2-case.mjs";
import { acquire } from "../src/control.mjs";
import { createControlContext } from "../src/control-context.mjs";
import { humanConfirm, listDecisions } from "../src/gates.mjs";
import { listJobs, getJob } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import { lightSummaryViaDispatch } from "./s2-light-summary-fixture.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import { writePaper } from "./xlsx-paper-fixture.mjs";
import { findingsAnswer } from "./findings-fixture.mjs"; // 交付 redesign：并归段共享夹具
import { writeFakeDomainPlan } from "./s2-domain-plan-fixture.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";
import { batchTag } from "../scripts/flow2-s4.mjs";
import { computeInputSetHash } from "../src/report-review-contract.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "c07", "cross");
const sha = (b) => createHash("sha256").update(b).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BUDGET = { maxMs: 600_000 };

const d0 = join(BASE, "case");
const runDir = join(d0, "run");
const projectRoot = join(d0, "project");

// ── 夹具项目（pilot 同形：两程序两问题，P002 将被跨段返工）──
function buildFixture() {
  rmSync(BASE, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(projectRoot, "project_profile"), { recursive: true });
  writeFileSync(join(projectRoot, "project_profile", "project_brief.md"), [
    "# 项目名片 · C07 跨段返工夹具", "", "## 一、项目身份", "",
    "- 专项：2023 年度采购业务专项审计。", "- 被审计单位：某某商贸有限公司。",
    "- 审计范围：2023 年度采购业务全流程。", "- 审计期间：2023-01-01 至 2023-12-31。", "",
  ].join("\n"), "utf-8");
  mkdirSync(join(projectRoot, "资料"), { recursive: true });
  writeFileSync(join(projectRoot, "资料", "银行对账单.xlsx"), "占位：银行对账单", "utf-8");
  writeFileSync(join(projectRoot, "资料", "采购合同台账.xlsx"), "占位：合同台账", "utf-8");
}

// ── 假 host：pilot 全链派发形态 + 跨段返工任务内做上游再生 ──
function makeDeps() {
  const servedFails = new Set();
  let s4FirstVerifyServed = false;
  const key = (k) => { servedFails.add(k); return k; };
  const fresh = (k) => !servedFails.has(k);
  const dispatchLog = [];
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    dispatchLog.push(rid);
    if (agent === "plan-writer" && rid.startsWith("flow2-s1:notice-draft")) {
      mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
      writeFileSync(join(projectRoot, "deliverables", "审计通知书.docx"), Buffer.alloc(4096, 65));
      return { agent, conversationId: "conv-notice", requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items: [{ name: "银行开户清单", note: "核对资金流水", existing: false }], done: true }) };
    }
    if (rid.startsWith("flow2-s2:read:")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ summary: "已通读全件：覆盖 2023 全年，关键数据与目录核对一致，无缺页。", limits: "无", done: true }) };
    }
    if (agent === "plan-writer" && rid.startsWith("flow2-s2:domain-plan:")) {
      writeFakeDomainPlan(projectRoot); // AI 分域研判：域来源＝研判产物
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-domain-plan", domains: 5, done: true }) };
    }
    if (agent === "business-analyst" && rid.startsWith("flow2-s2:dom:")) {
      const domain = rid.slice("flow2-s2:dom:".length).split(":")[0];
      const slug = domain.replace(/[^\w一-鿿-]+/g, "");
      mkdirSync(join(projectRoot, "analysis", "s2-domains"), { recursive: true });
      writeFileSync(join(projectRoot, "analysis", "s2-domains", slug + ".json"), JSON.stringify({
        domain, 风险研判: [{ 风险点: "保证金收退不及时", 依据: "M-001" }], 分析结论: [{ 结论: "台账与流水存在口径差", 依据: "M-001" }],
        程序候选: [{ 事项名称: `${domain}核查`, 风险依据: "M-001", 目标: "核清差异", 步骤: ["取数", "比对"], 所需数据: "台账", 预期证据: "核对明细", 责任角色: "business-analyst", 前置依赖: [] }],
      }, null, 2), "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-dom", domain, proposals: 1, done: true }) };
    }
    if (agent === "audit-scientist" && rid.startsWith("flow2-s2:app:")) {
      mkdirSync(join(runDir, "中间稿"), { recursive: true }); // md 中间稿落 runDir/中间稿（2026-11-25 裁定：不进 deliverables/）
      writeFileSync(join(runDir, "中间稿", "附表.md"), "# 方案附表\n\n## T1 资料到位与阅读覆盖\n\n| 项 | 值 |\n|---|---|\n| 到位 | 2 |\n\n## T13 程序执行明细\n\n### P001 保证金收退核对\n\n| 项 | 内容 |\n|---|---|\n| 核查思路 | 按收退方向核对保证金台账与银行流水的一致性 |\n| 验收口径 | 全量收退记录逐笔有核对结论与依据，覆盖无空，异常单列 |\n\n### P002 采购程序符合性\n\n| 项 | 内容 |\n|---|---|\n| 核查思路 | 沿采购审批链方向核查程序符合性 |\n| 验收口径 | 抽样项目逐项有审批链核对结论与依据，覆盖无空，异常单列 |\n", "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-app", tables: 2, done: true }) };
    }
    if (rid.startsWith("flow2-s2:hrc:") || rid.startsWith("flow2-s2:hrca:")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-hrc", errors: 0, done: true }) };
    }
    if (agent === "plan-writer" && rid.startsWith("flow2-s2:plan")) {
      mkdirSync(join(runDir, "中间稿"), { recursive: true });
      writeFileSync(join(runDir, "中间稿", "审计方案.md"), "# 审计方案（C07 跨段夹具）\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论，程序设计含抽样口径。".repeat(10) + "\n\n三、审计重点及审计程序：P001 保证金收退核对、P002 采购程序符合性（明细见附表 T13）。\n", "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2", plan: join(runDir, "中间稿", "审计方案.md").replace(/\\/g, "/"), programs: "deliverables/programs.json", gaps: [], done: true }) };
    }
    if (rid.startsWith("flow2-s3:exec:")) {
      const execKey = rid.slice("flow2-s3:exec:".length).split(":")[0];
      const programId = execKey.split("-U")[0];
      const mkTrail = (a, b) => [{ read: `${a} 全量`, conclusion: "发现差异线索" }, { read: `${b} 逐笔`, conclusion: "差异可复现" }];
      const checks = programId === "P001" ? [
        { checkId: "P001-C1", subject: "保证金收退一致性", conclusion: "confirmed",
          subjectEntity: "被审计单位", // 主体闸（2026-11-24 裁定）：confirmed 必填主体标注
          negativeImpact: "保证金少记致担保义务悬空，退付纠纷风险滞留", // 后果闸必填；金额不进论断字段（facts 已带 10 万元触发 gold 闸，benchmark 四件如下）
          consequenceEvidence: "银行对账单.xlsx 流水逐笔核对：3 份合同未见对应保证金入账",
          benchmark: { basis: "保证金收取以合同约定金额为准，台账登记与合同约定逐份一致", source: "采购合同及付款管理办法", ref: "第三章 保证金条款", quote: "承包人应按合同约定足额缴纳保证金，登记口径与合同一致" },
          process: "取合同台账全量 217 份，与银行流水逐笔勾稽", logic: "3 份合同少记保证金，差异可重算复现", basis: "合同台账.xlsx·保证金页；银行对账单.xlsx", facts: "白描事实：A 合同少记保证金 10 万元（2023 年度）", evidence: [{ file: "evidence/a.xlsx" }], trail: mkTrail("合同台账.xlsx#保证金页", "银行对账单.xlsx"), detailTables: [{ table: "核对明细", rows: 2 }] },
        { checkId: "P001-C2", subject: "重复收取疑点", conclusion: "suspect", process: "对同一供应商多笔收退逐笔比对", logic: "2 笔收退时间紧邻但凭证号缺失，待验证", basis: "银行对账单.xlsx" },
      ] : [
        { checkId: "P002-C1", subject: "采购程序符合性", conclusion: "confirmed",
          subjectEntity: "被审计单位",
          negativeImpact: "审批链倒置致采购控制失效，先采购后补批义务未履行",
          consequenceEvidence: "审批记录抽样 30 单核对：5 单缺审批节点",
          process: "抽样 30 单检查审批链", logic: "5 单缺审批节点", basis: "审批记录", facts: "白描事实：B 订单采购程序倒置（2023 年 7-9 月）", evidence: [{ file: "evidence/b.xlsx" }], trail: mkTrail("审批记录导出", "审批链抽样 30 单"), detailTables: [{ table: "审批核对", rows: 2 }] },
      ];
      mkdirSync(join(projectRoot, "evidence"), { recursive: true });
      writeFileSync(join(projectRoot, "evidence", "a.xlsx"), "x");
      writeFileSync(join(projectRoot, "evidence", "b.xlsx"), "x");
      for (const c of checks) {
        if (c.conclusion !== "confirmed") continue;
        const clueId = `ISS-${String(c.checkId).replace(/[^\w-]/g, "").toUpperCase()}`;
        mkdirSync(join(projectRoot, "materials", clueId), { recursive: true });
        const t = c.detailTables[0].table;
        writeFileSync(join(projectRoot, "materials", clueId, "manifest.json"), JSON.stringify({
          issueId: "ISS-1", programId, revision: 1, facts: c.facts ?? "白描事实",
          evidence: c.evidence, details: [{ table: c.detailTables[0].table, rows: 2 }], trail: c.trail,
        }), "utf-8");
        writeFileSync(join(projectRoot, "materials", clueId, "detail.jsonl"),
          JSON.stringify({ table: t, 键: "K1", 值: 1 }) + "\n" + JSON.stringify({ table: t, 键: "K2", 值: 2 }) + "\n", "utf-8");
      }
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId, checks, done: true }) };
    }
    if (rid.startsWith("flow2-s4:merge:")) {
      const ids = [...String(prompt).matchAll(/(ISS-[A-Za-z0-9-]+)（v(\d+)）/g)].map((m) => m[1]);
      mkdirSync(join(projectRoot, "analysis"), { recursive: true }); // 候选 md 归 analysis/（中间件）；人读件由 runner 渲染 deliverables/问题清单.xlsx
      writeFileSync(join(projectRoot, "analysis", "问题清单候选.md"), `# 问题清单候选\n\n${ids.map((id) => `- L-${id}｜白描事实：${id} 少记保证金，证据引用齐全。`).join("\n")}\n`, "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s4", rows: ids.map((id) => ({ issueId: id, rowId: `L-${id}`, text: `白描事实 ${id}` })), done: true }) };
    }
    if (rid.startsWith("flow2-s4:wp:")) {
      const pairs = [...String(prompt).matchAll(/(ISS-[0-9]+)（线索号 ([A-Za-z0-9-]+)）/g)].map((m) => ({ issueId: m[1], clue: m[2] }));
      const wps = pairs.map(({ issueId, clue }) => ({ issueId, wpId: `WP-${issueId}`, file: writePaper(projectRoot, clue, "白描事实与金额口径；叙事链完整，证据可回溯到原始资料", { fileId: issueId }) }));
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ wps, done: true }) };
    }
    const coverageOf = (text) => JSON.parse(String(text).split("\n").find((l) => l.startsWith("验收对象版本："))?.slice("验收对象版本：".length) ?? "[]");
    if (rid.startsWith("flow2-s4:verify:") && rid.endsWith(":qa")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ fail_items: [], coverage: coverageOf(prompt), done: true }) };
    }
    if (rid.startsWith("flow2-s4:verify:")) {
      const fails = !s4FirstVerifyServed ? [{ checkId: "V-01", level: "P0", text: "WP-ISS-P001-C1 金额与底表不一致", issueId: "ISS-P001-C1", owner: "working-paper-writer" }] : [];
      s4FirstVerifyServed = true;
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ checks: fails, coverage: coverageOf(prompt), done: true }) };
    }
    if (rid.startsWith("flow2-s4:rework:")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s4", rework: rid, done: true }) };
    }
    // S5 分节撰写（2026-11-25 起整篇 draft 派发退役）：sec 逐节落 runDir/report-sections/<tag>/，ppt 落 analysis/
    if (rid.startsWith("flow2-s5:sec:")) {
      const rest = rid.slice("flow2-s5:sec:".length);
      const key = rest.split(":").pop();
      const tag = rest.slice(0, rest.length - key.length - 1);
      const issueId = String(prompt).match(/获准 (ISS-[A-Za-z0-9-]+)/)?.[1] ?? null;
      const body = key === "00-overview"
        ? "# 专项审计报告（跨段夹具）\n\n## 一、基本情况与审计范围方式\n\n2023 年度采购业务专项审计，两获准问题按批准账出具。\n"
        : key === "01-basis"
        ? "## 二、审计依据\n\n内部审计准则与公司采购管理制度。\n"
        : key === "90-conclusion"
        ? "## 三、报告口径与限制\n\n内容与获准包版本绑定；定性定级归人工。\n"
        : issueId === "ISS-1"
        ? "### 问题1　少记保证金\n\nISS-1 少记保证金。事实与证据一致，定性以人工批准为准。\n"
        : "### 问题2　采购程序倒置\n\nISS-2 采购程序倒置。事实与证据一致，定性以人工批准为准。\n";
      mkdirSync(join(runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_")), { recursive: true });
      writeFileSync(join(runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_"), `${key}.md`), body, "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ section: key, done: true }) };
    }
    if (rid.startsWith("flow2-s5:ppt:")) {
      mkdirSync(join(projectRoot, "analysis"), { recursive: true });
      writeFileSync(join(projectRoot, "analysis", "PPT汇报内容.md"), "# PPT 汇报内容\n\n## 发现概览\n\n- ISS-1 / ISS-2 两事项白描与证据引用。\n", "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ ppt: "analysis/PPT汇报内容.md", done: true }) };
    }
    if (rid.startsWith("flow2-s5:verify:")) {
      const fails = fresh("s5-cross") ? [{ checkId: "R-01", level: "P0", text: "ISS-P002-C1 事实依据不足：分析结论与原始合同矛盾", issueId: "ISS-P002-C1", targets: ["cross"], owner: "audit-scientist" }] : [];
      key("s5-cross");
      const lines = String(prompt).split("\n");
      const header = JSON.parse(lines.find((l) => l.startsWith('{"reviewPolicyHash"')));
      const tag = lines.find((l) => l.startsWith("报告版本：")).slice(5).trim();
      const receipt = { schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash, coverage: { inputSetHash: header.inputSetHash, packageBindings: header.packageBindings, artifacts: header.artifacts, issueIds: header.issueIds, sections: header.sections }, checks: fails };
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify(receipt) };
    }
    // 跨段返工任务（C05 消费者实际执行）：audit-scientist 做上游再生（ISS-2 换版+双回执+人工批准）
    if (agent === "audit-scientist" && String(prompt).includes("（R-01）") && String(prompt).startsWith("缺陷 ")) {
      ip.bumpIssueRevision(runDir, "ISS-2", { reason: "跨段返工：分析结论对齐原始合同" });
      ip.attachListRow(runDir, "PKG-ISS-2", { rowId: "L-ISS-2", fp: "row-2", issueRevision: 2 });
      ip.attachWorkingPaper(runDir, "PKG-ISS-2", { wpId: "WP-ISS-2", file: writePaper(projectRoot, "ISS-P002-C1", "返工再生：分析结论与原始合同对齐后的白描事实与金额口径", { fileId: "ISS-2" }), fp: "wp-2", issueRevision: 2 });
      ip.recordReceipt(runDir, "PKG-ISS-2", { kind: "verifier", ok: true, fp: "v2", issueRevision: 2 });
      ip.recordReceipt(runDir, "PKG-ISS-2", { kind: "qa", ok: true, fp: "q2", issueRevision: 2 });
      ip.promoteToReviewable(runDir, "PKG-ISS-2");
      ip.recordHumanApproval(runDir, "PKG-ISS-2", { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-ISS-2REAPPR"}`, approver: "op" }).d, approver: "op" });
      return { agent, conversationId: `conv-${rid || "rework"}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s5:rework", regenerated: "PKG-ISS-2@i2", done: true }) };
    }
    // scribe 门禁后归档任务：落 done（不让非终态 scribe 任务干扰消费对账）
    if (agent === "project-scribe" && rid.startsWith("flow2-scribe:")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "scribe-archive", newFacts: 0, pending: 0, done: true }) };
    }
    const fx = findingsAnswer({ requestId: rid, prompt, root: projectRoot }); // 交付 redesign：并归段共享夹具
    if (fx) return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify(fx) };
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  const deps = {
    openRun: async (rd, opts = {}) => ({
      ctx: {}, cwd: opts.cwd, runDir: rd, control: undefined,
      root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } },
      close: async () => {},
    }),
    dispatch: withWritingContract(fakeDispatch, { // P1-a/P1-c 新契约写手面（合并来源闸＋units/appbase/t13）：旧整件直写夹具缺合并来源→S2 闸停线（5 预存红根因①，修夹具不减闸）
      root: projectRoot, runDir,
      programs: [
        { id: "P001", 事项名称: "保证金收退核对", 责任角色: "business-analyst", 前置依赖: [], 风险依据: "M-001" },
        { id: "P002", 事项名称: "采购程序符合性", 责任角色: "contract-analyst", 前置依赖: [], 风险依据: "M-002" },
      ],
      unitsOf: (pid) => pid === "P001"
        ? [{ unitId: "P001-U1", programId: "P001", 所属程序名称: "保证金收退核对", 前置依赖: [], 输入素材: "合同台账与银行流水", 验收口径: "逐笔勾稽一致", 产物: "核对明细" }]
        : [{ unitId: "P002-U1", programId: "P002", 所属程序名称: "采购程序符合性", 前置依赖: [], 输入素材: "审批记录", 验收口径: "审批链完整", 产物: "抽样检查底稿" }],
    }),
    lightSummary: lightSummaryViaDispatch(fakeDispatch), // 实读链轻量摘要 seam：路由回假 dispatch 的 read 分支
    execProgram: async (run, spec) => { // S3 执行单元 seam（pilot 同形）
      const s = await fakeDispatch(run, spec.agent, spec.input, { requestId: spec.jobId });
      return { ok: s.status === "done", settled: s, retries: 0 };
    },
    findLiveProgramTask: async () => undefined,
    answerText: async (run, settled) => settled.answer ?? "",
    reviewDeliverable: async (run, opts) => realReview(run, opts),
    renderReport: async ({ sourceFile, outputFile, reportInputs }) => {
      writeFileSync(outputFile, `FAKE-DOCX\n${readFileSync(sourceFile, "utf-8")}`, "utf-8");
      return { file: outputFile, sourceHash: sha(readFileSync(sourceFile)), inputSetHash: computeInputSetHash(reportInputs) };
    },
    inspectReport: async ({ file, expectContentContains = [] }) => {
      const text = existsSync(file) ? readFileSync(file, "utf-8") : "";
      const missing = expectContentContains.filter((a) => a && !text.includes(a));
      return { contentPassed: missing.length === 0, layoutState: missing.length ? "failed" : "unverified", issues: missing.map((m) => `缺锚点 ${m}`) };
    },
    inspect: async () => ({ state: "absent", conversationId: null, taskId: null, resultRef: null }), // C05 对账：无在飞请求
    renderMaterialsXlsx: async (root) => { // C07 注假省 Python 渲染（真渲染覆盖归 pilot/selftest）
      mkdirSync(join(root, "deliverables"), { recursive: true });
      writeFileSync(join(root, "deliverables", "资料清单.xlsx"), "FAKE-XLSX");
    },
    spawnPy: async (script, args = []) => { // 假渲染器：落占位出厂件（s2 三件=[src,out]，s4 清单=[src,out,名]——取扩展名参数，不取定死位序）
      const out = args.find((a) => /\.(docx|xlsx)$/i.test(String(a)));
      if (typeof out === "string") {
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, `FAKE-RENDER ${script}`);
      }
      return { code: 0, text: "ok", out: "ok", err: "" };
    },
    paperProbes: async () => [], // A1 必需能力桩（假探针零命中）
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
    hrcGate: async () => ({ gate: "S2-hrc", pass: true, exitCode: 0, findings: [], output: "fake-hrc" }),
    inspectOffice: async () => ({ ok: true, fake: true }), // 出厂件机检注假（真机检覆盖归 selftest/pilot）
    now: () => Date.now(),
  };
  return { deps, dispatchLog };
}

const eventsOf = () => readFileSync(join(runDir, "case-events.jsonl"), "utf-8").trim().split("\n").map(JSON.parse);
const confirm = (g, matter) => syntheticGateConfirm(runDir, { stage: g === "G2" ? "S1" : g === "G1" ? "S2" : g === "G4" ? "S4" : "S5", g, matter, approver: "c07-op" }); // R1
const latestResult = (stage) => {
  const f = readdirSync(join(runDir, "case-results")).filter((x) => x.endsWith(`-${stage}.json`)).sort().pop();
  return JSON.parse(readFileSync(join(runDir, "case-results", f), "utf-8"));
};

test("跨段返工闭环：S5 复核缺陷→submitJob→consumeReadyJobs 执行→结果消费→新版复验→人工销项", { timeout: 300000 }, async () => {
  buildFixture();
  const acq = acquire(runDir, "test-main", { caller: "test-main", flowVersion: "flow-v2", projectRoot });
  if (!acq.ok) throw new Error(acq.reason);
  const controlContext = createControlContext({ runDir, projectRoot, trustedCaller: "test-main" });
  const { deps } = makeDeps();
  const drive = (action, extra = {}) => runFlow2Case({ projectRoot, runDir, action, controlContext, deps, budget: BUDGET, ...extra });

  // S1→G2
  let r = await drive("start");
  assert.equal(`${r.stage}/${r.state}`, "S1/waiting_human");
  confirm("G2", `通知书与资料清单确认｜批次 ${latestResult("S1").result.review.matterTag}`); // A2：S1 批准绑定出厂件快照，确认携带现行批次标签
  // S2→G1（人审标签从段结果引用现取，绑定出厂件快照口径）
  r = await drive("resume");
  assert.equal(`${r.stage}/${r.state}`, "S2/waiting_human");
  confirm("G1", `审计方案与程序确认｜批次 ${latestResult("S2").result.review.matterTag}`);
  // S3（核查无停点）→S4 成套→G4
  r = await drive("resume");
  assert.equal(`${r.stage}/${r.state}`, "S4/waiting_human");
  assert.equal(r.pending[0].gate, "G4");
  confirm("G4", `问题清单与底稿联合确认｜批次 ${latestResult("S4").result.review.matterTag}`); // A2：G4 批准绑定 ISS 版本＋发现结构＋出厂件字节，确认携带现行批次标签（快照后缀含在内）
  // G4 后无明确报告指令 → 停等指令（报告指令是阶段链一环，不自动起草）
  r = await drive("resume");
  assert.equal(`${r.stage}/${r.state}`, "S5/waiting_human");
  assert.equal(r.pending[0].kind, "report-order");

  // 不受影响基线：PKG-ISS-1 包版本与底稿字节（返工只许碰 ISS-2）
  const pkg1Before = JSON.parse(JSON.stringify(ip.getPackage(runDir, "PKG-ISS-1")));
  const wp1 = pkg1Before.workingPapers[0].file;
  const wp1ShaBefore = sha(readFileSync(join(projectRoot, wp1)));

  // 带明确报告指令 resume → S5 复核出跨段缺陷 → submitJob 登记 → 整案 rework
  r = await drive("resume", { reportOrder: "按获准两问题出具专项审计报告" });
  assert.equal(r.state, "rework");
  assert.equal(r.stage, "S5");
  const reworkJob = listJobs(runDir).find((j) => j.jobId.startsWith("flow2-s5:rework:"));
  assert.ok(reworkJob, "S5 复核出跨段缺陷后 submitJob 已登记");
  assert.equal(reworkJob.agent, "audit-scientist", "归口：跨段缺陷派给分析角色（E01）");
  assert.ok((reworkJob.deps ?? []).some((d) => d.startsWith("flow2-s5:verify:")), "返工任务带复核任务依赖");
  const crossDefect = dr.listOpen(runDir, { stage: "S5" })[0];
  assert.ok(crossDefect, "跨段缺陷在册");
  const revBefore = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8")).reportRevision;

  // resume：consumeReadyJobs 实际执行返工任务（假 dispatch 内上游再生）→ 结果消费 → 重跑 S5 按新获准版本重出 → G5 停线
  r = await drive("resume");
  assert.equal(r.state, "waiting_human", `返工后应停 G5（实际 ${r.state}：${JSON.stringify(r.pending)}）`);
  assert.equal(r.pending.find((p) => p.kind === "gate")?.gate, "G5");
  const doneJob = getJob(runDir, reworkJob.jobId);
  assert.equal(doneJob.status, "done", "返工任务被 consumeReadyJobs 实际执行到 done");
  assert.ok(doneJob.resultRef && doneJob.resultHash, "结果引用+hash 落账（结果消费证明）");
  const evs = eventsOf();
  const consumeEv = evs.find((e) => e.op === "rework-consume");
  assert.ok(consumeEv?.completed?.includes(reworkJob.jobId), "rework-consume 事件含已完成任务号");
  const revAfter = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8")).reportRevision;
  assert.notEqual(revAfter, revBefore, "上游再生后报告按新获准版本重出");
  // 未销项挂账：修复≠销项（销项要人工决定）
  assert.ok(r.pending.some((p) => p.kind === "defect-closure" && p.defectId === crossDefect.defectId), "未销项缺陷挂账 pending");
  // 不受影响成果保持：PKG-ISS-1 包与底稿字节不变
  assert.deepEqual(JSON.parse(JSON.stringify(ip.getPackage(runDir, "PKG-ISS-1"))), pkg1Before, "PKG-ISS-1 包记录不变（换版不连带）");
  assert.equal(sha(readFileSync(join(projectRoot, wp1))), wp1ShaBefore, "PKG-ISS-1 底稿字节 hash 不变");

  // G5 批准（绑定出厂件快照标签）→ 仍等 G6 沟通确认
  const st5 = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8"));
  const tag = `${st5.reportRevision}｜snap:${st5.snapshotHash}`;
  confirm("G5", `报告批准｜批次 ${tag}`);
  r = await drive("resume");
  assert.equal(r.state, "waiting_human");
  assert.ok(r.pending.some((p) => p.kind === "gate" && p.gate === "G6"), "G5 批准后等 G6（批准≠沟通）");

  // 人工销项决定 → resume 扫尾 closeDefect → 销项证明
  syntheticConfirm(runDir, { stage: "S5", g: null, matter: crossDefect.defectId, materialVersion: crossDefect.objectVersion, text: `关闭缺陷 ${crossDefect.defectId}：跨段修正经新版 ${revAfter} 复验通过`, approver: "c07-op" });
  r = await drive("resume");
  const closed = dr.readDefects(runDir).defects.get(crossDefect.defectId);
  assert.equal(closed.status, "closed", "销项证明：缺陷状态 closed");
  assert.ok(closed.closedDecision, "销项绑定人工决定号");
  const settleEv = eventsOf().find((e) => e.op === "rework-settle" && e.defectId === crossDefect.defectId && e.closed === true);
  assert.ok(settleEv, "case-events 有 rework-settle closed 事件");
  assert.ok(!r.pending.some((p) => p.kind === "defect-closure"), "销项后 pending 清账");

  // G6 沟通确认 → 全案完成（archive/completed）
  await sleep(3);
  // A2：G6 绑定当前报告版本＋确切 G5 决定号（不只比较时间）
  const g5Decision = listDecisions(runDir).find((d) => d.gate === "G5" && d.channel === "human");
  confirm("G6", `报告沟通完成确认｜报告版本 ${st5.reportRevision}｜基于 G5 决定 ${g5Decision.d}`);
  r = await drive("resume");
  assert.equal(r.state, "completed");
  assert.equal(r.stage, "archive");
  assert.ok(existsSync(join(projectRoot, "deliverables", "审计发现.docx")), "审计发现出厂件在位");
  assert.ok(eventsOf().some((e) => e.op === "case-complete"), "case-complete 事件落账");
  // 全链事件账完备：start/resume/stage-run×各段/rework-enter/rework-consume/rework-settle/case-complete
  const ops = new Set(eventsOf().map((e) => e.op));
  for (const op of ["case-start", "case-resume", "stage-run", "stage-advance", "rework-enter", "rework-consume", "rework-settle", "case-complete"])
    assert.ok(ops.has(op), `事件账缺 ${op}`);
});
