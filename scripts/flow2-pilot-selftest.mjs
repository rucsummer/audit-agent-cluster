import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "../tests/synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "../tests/review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { spawnPyCapture } from "../src/py-spawn.mjs"; // A1：显式装配（不靠缺省回落）
// flow-v2 端到端试点 selftest（H03 机制层证据：S1→S2→S3→S4→S5 新业务顺序全链，零模型）
// 试点必备三场景走到各自正确终态（方案 §10）：
//   ① 本段质量缺陷：S4 verifier 对本段底稿出 P0 → 停线待返工 → 换版再生重验（F02）→ G4 通过
//   ② 跨段缺陷：S5 复核暴露上游（分析角色）缺陷 → 归口带 deps 任务 → 上游再生 → 报告按新获准版本重出
//   ③ 待人工决定：G2/G1/G4/G5/G6 全部走人工通道确认（channel:human），模型无自签
// 另有 J15 顺序证据：review 停点次序 = G2 → G1 → G4 → G5（新前半程 + 成套 + 报告链）。
// 运行：node scripts/flow2-pilot-selftest.mjs
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S1 } from "./flow2-s1.mjs";
import { runFlow2S2, s2HumanReadableGate } from "./flow2-s2.mjs";
import { runFlow2S3 } from "./flow2-s3.mjs";
import { runFlow2S4, batchTag } from "./flow2-s4.mjs";
import { runFlow2S5, reportTagOf } from "./flow2-s5.mjs";
import { acquire } from "../src/control.mjs";
import { humanConfirm, listDecisions } from "../src/gates.mjs";
import { listJobs, getJob } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as reg from "../src/materials-registry.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import { writePaper, paperRel } from "../tests/xlsx-paper-fixture.mjs";
import { findingsAnswer } from "../tests/findings-fixture.mjs"; // 交付 redesign：并归段共享夹具
import { writeFakeDomainPlan } from "../tests/s2-domain-plan-fixture.mjs";
import { lightSummaryViaDispatch } from "../tests/s2-light-summary-fixture.mjs";
import { computeInputSetHash } from "../src/report-review-contract.mjs"; // C02 夹具：假 render 输入集合摘要
import { createHash } from "node:crypto";
const shaPilot = (b) => createHash("sha256").update(b).digest("hex");

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "flow2-pilot-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 夹具项目与租约 ──
const root = join(t, "project");
mkdirSync(join(root, "project_profile"), { recursive: true });
writeFileSync(join(root, "project_profile", "project_brief.md"), [
  "# 项目名片 · flow2 试点", "",
  "## 一、项目身份", "",
  "- 专项：2023 年度采购业务专项审计。",
  "- 被审计单位：某某商贸有限公司。",
  "- 审计范围：2023 年度采购业务全流程。",
  "- 审计期间：2023-01-01 至 2023-12-31。", "",
].join("\n"), "utf-8");
mkdirSync(join(root, "资料"), { recursive: true });
writeFileSync(join(root, "资料", "银行对账单.xlsx"), "占位：银行对账单", "utf-8");
writeFileSync(join(root, "资料", "采购合同台账.xlsx"), "占位：合同台账", "utf-8");
const runDir = join(t, "run");
mkdirSync(runDir, { recursive: true });
const acq = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
if (!acq.ok) throw new Error(acq.reason);

const reviewCalls = [];
// 复核 fail 只出一次：返工/换版后代表出具方已重签（同 S4/S5 selftest 口径）——按 jobId 过滤可控
const servedFails = new Set();
let s4FirstVerifyServed = false;
const dispatchLog = [];
const fakeDispatch = async (run, agent, prompt, opts = {}) => {
  const rid = opts.requestId ?? "";
  // dispatchLog 记录移到外层 recordingDispatch（新契约写手经包装器拦截）
  const key = (k) => { servedFails.add(k); return k; };
  const fresh = (k) => !servedFails.has(k);
  if (agent === "plan-writer" && rid.startsWith("flow2-s1:notice-draft")) {
    mkdirSync(join(root, "deliverables"), { recursive: true });
    writeFileSync(join(root, "deliverables", "审计通知书.docx"), Buffer.alloc(4096, 65)); // 假 docx：S1 验收只查存在与体量（≥2000 字节，11-05 docx 化口径）
    // 用户裁定：外发清单不写 md——资料清单.xlsx 由 runner 内真渲染产出（本 deps 未注假 render）
    return { agent, conversationId: "conv-notice", requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items: [{ name: "银行开户清单", note: "核对资金流水", existing: false }], done: true }) };
  }
  if (rid.startsWith("flow2-s2:read:")) {
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ summary: "已通读全件：覆盖 2023 全年，关键数据与目录核对一致，无缺页。", limits: "无", done: true }) };
  }
  if (agent === "plan-writer" && rid.startsWith("flow2-s2:domain-plan:")) {
    writeFakeDomainPlan(root); // AI 分域研判：域来源＝研判产物
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-domain-plan", domains: 5, done: true }) };
  }
  if (agent === "business-analyst" && rid.startsWith("flow2-s2:dom:")) {
    // S2 双路投影后域分析（G5 窗口欠账跟改）：写域产物 JSON 到 analysis/s2-domains/，回执带候选
    const domain = rid.slice("flow2-s2:dom:".length).split(":")[0];
    const slug = domain.replace(/[^\w一-鿿-]+/g, "");
    mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
    writeFileSync(join(root, "analysis", "s2-domains", slug + ".json"), JSON.stringify({
      domain, 风险研判: [{ 风险点: "保证金收退不及时", 依据: "M-001" }], 分析结论: [{ 结论: "台账与流水存在口径差", 依据: "M-001" }],
      程序候选: [{ 事项名称: `${domain}核查`, 风险依据: "M-001", 目标: "核清差异", 步骤: ["取数", "比对"], 所需数据: "台账", 预期证据: "核对明细", 责任角色: "business-analyst", 前置依赖: [] }],
    }, null, 2), "utf-8");
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-dom", domain, proposals: 1, done: true }) };
  }
  if (agent === "audit-scientist" && rid.startsWith("flow2-s2:app:")) {
    // S2 附表投影（G5 窗口欠账跟改）：附表 md 落 runDir/中间稿（xlsx 渲染源稿，不进 deliverables/，2026-11-25 裁定；T13 节数=programs 条数）
    mkdirSync(join(runDir, "中间稿"), { recursive: true });
    writeFileSync(join(runDir, "中间稿", "附表.md"), "# 方案附表\n\n## T1 资料到位与阅读覆盖\n\n| 项 | 值 |\n|---|---|\n| 到位 | 2 |\n\n## T13 程序执行明细\n\n### P001 保证金收退核对\n\n| 项 | 内容 |\n|---|---|\n| 核查思路 | 按收退方向核对保证金台账与银行流水的一致性 |\n| 验收口径 | 全量收退记录逐笔有核对结论与依据，覆盖无空，异常单列 |\n\n### P002 采购程序符合性\n\n| 项 | 内容 |\n|---|---|\n| 核查思路 | 沿采购审批链方向核查程序符合性 |\n| 验收口径 | 抽样项目逐项有审批链核对结论与依据，覆盖无空，异常单列 |\n", "utf-8");
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-app", tables: 2, done: true }) };
  }
  if (rid.startsWith("flow2-s2:hrc:") || rid.startsWith("flow2-s2:hrca:")) {
    // S2 人读机扫闸（G5 欠账跟改）：回执干净（零命中）
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-hrc", errors: 0, done: true }) };
  }
  if (agent === "plan-writer" && rid.startsWith("flow2-s2:merge:")) {
    // S2 统稿（G5 窗口欠账跟改）：读各域候选 → 合并写 programs.json + units.json（C01：契约两件，缺一不过统稿闸）
    mkdirSync(join(root, "deliverables"), { recursive: true });
    writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [
      { id: "P001", 事项名称: "保证金收退核对", 责任角色: "business-analyst", 前置依赖: [], 风险依据: "M-001" },
      { id: "P002", 事项名称: "采购程序符合性", 责任角色: "contract-analyst", 前置依赖: [], 风险依据: "M-002" },
    ] }), "utf-8");
    writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify({ units: [
      { unitId: "P001-U1", programId: "P001", 所属程序名称: "保证金收退核对", 前置依赖: [], 输入素材: "合同台账与银行流水", 验收口径: "逐笔勾稽一致", 产物: "核对明细" },
      { unitId: "P002-U1", programId: "P002", 所属程序名称: "采购程序符合性", 前置依赖: [], 输入素材: "审批记录", 验收口径: "审批链完整", 产物: "抽样检查底稿" },
    ] }), "utf-8");

    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2-merge", programs: 1, done: true }) };
  }
  if (agent === "plan-writer" && rid.startsWith("flow2-s2:plan")) {
    // 方案 md 落 runDir/中间稿（docx 渲染源稿，不进 deliverables/，2026-11-25 裁定）
    mkdirSync(join(runDir, "中间稿"), { recursive: true });
    writeFileSync(join(runDir, "中间稿", "审计方案.md"), "# 审计方案（试点）\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论，程序设计含抽样口径。".repeat(10) + "\n\n三、审计重点及审计程序：P001 保证金收退核对、P002 采购程序符合性（明细见附表 T13）。\n", "utf-8");

    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s2", plan: join(runDir, "中间稿", "审计方案.md").replace(/\\/g, "/"), programs: "deliverables/programs.json", gaps: [], done: true }) };
  }
  if (rid.startsWith("flow2-s3:exec:")) {
    // S3 核查：P001 证实 1 + 疑点 1；P002 证实 1——证实问题即时成套喂 S4（含素材包 trail/明细，2026-10-24 提速口径）
    // C01：S2 起 units.json 必有 → S3 走单元模式（exec rid 为单元号 P001-U1）——按所属程序取 mock 检查集
    const execKey = rid.slice("flow2-s3:exec:".length).split(":")[0];
    const programId = execKey.split("-U")[0];
    const mkTrail = (a, b) => [{ read: `${a} 全量`, conclusion: "发现差异线索" }, { read: `${b} 逐笔`, conclusion: "差异可复现" }];
    const checks = programId === "P001" ? [
      { checkId: "P001-C1", subject: "保证金收退一致性", conclusion: "confirmed",
        subjectEntity: "被审计单位", // 主体闸（2026-11-24 裁定）：confirmed 必填主体标注
        negativeImpact: "保证金应退未退义务滞留，供应商资金被占用", // 后果闸：负面影响必填（金额口径进 facts，不挂单位防越进 gold 基准闸 claims）
        consequenceEvidence: "银行对账单.xlsx 全量逐笔核对记录：3 份合同未见对应保证金收退流水",
        process: "取合同台账全量 217 份，与银行流水逐笔勾稽", logic: "3 份合同少记保证金，差异可重算复现", basis: "合同台账.xlsx·保证金页；银行对账单.xlsx", facts: "白描事实：A 合同少记保证金 10 万元（2023 年度）",
        benchmark: { basis: "保证金按合同约定金额与时限足额收取并登记入账", source: "采购合同（A 合同）保证金条款", ref: "第 5 条第 2 款", quote: "乙方应于合同签订后十日内足额缴纳履约保证金" }, // gold 基准闸（2026-11-25）：差异论断挂权威基准
        evidence: [{ file: "evidence/a.xlsx" }], trail: mkTrail("合同台账.xlsx#保证金页", "银行对账单.xlsx"), detailTables: [{ table: "核对明细", rows: 2 }] },
      { checkId: "P001-C2", subject: "重复收取疑点", conclusion: "suspect", process: "对同一供应商多笔收退逐笔比对", logic: "2 笔收退时间紧邻但凭证号缺失，待验证", basis: "银行对账单.xlsx" },
    ] : [
      { checkId: "P002-C1", subject: "采购程序符合性", conclusion: "confirmed",
        subjectEntity: "被审计单位",
        negativeImpact: "先采购后补批致审批控制失效，采购义务未经完整审批即履行",
        consequenceEvidence: "审批记录与合同签订逐笔时序比对：5 单审批完成日晚于订单签订日",
        process: "抽样 30 单检查审批链", logic: "5 单缺审批节点", basis: "审批记录", facts: "白描事实：B 订单采购程序倒置（2023 年 7-9 月）", evidence: [{ file: "evidence/b.xlsx" }], trail: mkTrail("审批记录导出", "审批链抽样 30 单"), detailTables: [{ table: "审批核对", rows: 2 }] },
    ];
    // 模拟执行岗落素材包 detail.jsonl + 证据文件（runner 侧 registerConfirmed 会补 manifest 并过闸）
    mkdirSync(join(root, "evidence"), { recursive: true });
    writeFileSync(join(root, "evidence", "a.xlsx"), "x");
    writeFileSync(join(root, "evidence", "b.xlsx"), "x");
    for (const c of checks) {
      if (c.conclusion !== "confirmed") continue;
      const clueId = `ISS-${String(c.checkId).replace(/[^\w-]/g, "").toUpperCase()}`; // 素材包按线索号目录（S4 按线索号寻址）
      mkdirSync(join(root, "materials", clueId), { recursive: true });
      const t = c.detailTables[0].table;
      writeFileSync(join(root, "materials", clueId, "manifest.json"), JSON.stringify({
        issueId: "ISS-1", programId: programId, revision: 1, facts: c.facts ?? "白描事实",
        evidence: c.evidence, details: [{ table: c.detailTables[0].table, rows: 2 }], trail: c.trail,
      }), "utf-8");
      writeFileSync(join(root, "materials", clueId, "detail.jsonl"),
        JSON.stringify({ table: t, 键: "K1", 值: 1 }) + "\n" + JSON.stringify({ table: t, 键: "K2", 值: 2 }) + "\n", "utf-8");
    }
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId, checks, done: true }) };
  }
  if (rid.startsWith("flow2-s4:merge:")) {
    const ids = [...prompt.matchAll(/(ISS-[A-Za-z0-9-]+)（v(\d+)）/g)].map((m) => m[1]);
    mkdirSync(join(root, "analysis"), { recursive: true }); // 候选 md 归 analysis/（中间件，2026-11-25 裁定）；人读件 deliverables/问题清单.xlsx 由 runner 真渲染
    writeFileSync(join(root, "analysis", "问题清单候选.md"), `# 问题清单候选\n\n${ids.map((id) => `- L-${id}｜白描事实：${id} 少记保证金，证据引用齐全。`).join("\n")}\n`, "utf-8");
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s4", rows: ids.map((id) => ({ issueId: id, rowId: `L-${id}`, text: `白描事实 ${id}` })), done: true }) };
  }
  if (rid.startsWith("flow2-s4:wp:")) {
    // 2026-10-24 按程序打包：从提示词解析问题清单，逐问题落底稿
    const pairs = [...prompt.matchAll(/(ISS-[0-9]+)（线索号 ([A-Za-z0-9-]+)）/g)].map((m) => ({ issueId: m[1], clue: m[2] }));
    const wps = pairs.map(({ issueId, clue }) => ({ issueId, wpId: `WP-${issueId}`, file: writePaper(root, clue, "白描事实与金额口径；叙事链完整，证据可回溯到原始资料", { fileId: issueId }) }));
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ wps, done: true }) };
  }
  // 验收回执须原样回显本轮验收对象版本（同 flow2-s4-selftest 夹具口径）
  const coverageOf = (text) => JSON.parse(text.split("\n").find((l) => l.startsWith("验收对象版本："))?.slice("验收对象版本：".length) ?? "[]");
  if (rid.startsWith("flow2-s4:verify:") && rid.endsWith(":qa")) {
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ fail_items: [], coverage: coverageOf(prompt), done: true }) };
  }
  if (rid.startsWith("flow2-s4:verify:")) {
    // 场景①：首轮复核对本段底稿出 P0（本段缺陷）；换版后的重验干净
    const fails = !s4FirstVerifyServed ? [{ checkId: "V-01", level: "P0", text: "WP-ISS-P001-C1 金额与底表不一致", issueId: "ISS-P001-C1", owner: "working-paper-writer" }] : [];
    s4FirstVerifyServed = true;
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ checks: fails, coverage: coverageOf(prompt), done: true }) };
  }
  // S5 分节撰写（2026-11-25 起整篇 flow2-s5:draft: 派发退役，照 tests/c11-e2e-dispatch.mjs 模式）：
  // sec 逐节落 runDir/report-sections/<消毒tag>/<key>.md（runner 装配进 runDir/中间稿/审计报告.md），
  // ppt 落 analysis/PPT汇报内容.md（内部素材）；deliverables 只出 docx（fake render 产出）
  if (rid.startsWith("flow2-s5:sec:")) {
    const rest = rid.slice("flow2-s5:sec:".length);
    const key = rest.split(":").pop();
    const tag = rest.slice(0, rest.length - key.length - 1).replace(/[^\w.-]/g, "_"); // 与 runner 同口径消毒（G5 返工 tag 带冒号，Windows 目录名禁冒号）
    const issueId = String(prompt).match(/获准 (ISS-[A-Za-z0-9-]+)/)?.[1] ?? null;
    const body = key === "00-overview"
      ? "# 专项审计报告（试点）\n\n## 一、基本情况与审计范围方式\n\n2023 年度采购业务全流程专项审计：合同台账与银行流水全量核对，程序按获准方案执行。\n"
      : key === "01-basis"
      ? "## 二、审计依据\n\n内部审计准则与公司采购管理制度；资料缺口已挂账披露。\n"
      : key === "90-conclusion"
      ? "## 三、报告口径与限制\n\n内容与获准包版本绑定；认定边界以获准包版本为准，定性定级归人工。\n"
      : `### 问题　${issueId} 白描\n\n${issueId} 少记保证金/采购程序倒置（批准账见清单）。事实与证据一致，定性以人工批准为准。\n`;
    mkdirSync(join(runDir, "report-sections", tag), { recursive: true });
    writeFileSync(join(runDir, "report-sections", tag, `${key}.md`), body, "utf-8");
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ section: key, done: true }) };
  }
  if (rid.startsWith("flow2-s5:ppt:")) {
    mkdirSync(join(root, "analysis"), { recursive: true });
    writeFileSync(join(root, "analysis", "PPT汇报内容.md"), "# PPT 汇报内容\n\n## 发现概览\n\n- ISS-1 / ISS-2 两事项白描与证据引用。\n", "utf-8");
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ ppt: "analysis/PPT汇报内容.md", done: true }) };
  }
  if (rid.startsWith("flow2-s5:verify:")) {
    // 场景②：报告复核暴露上游分析缺陷（跨段，owner=audit-scientist）——只出一次
    const fails = fresh("s5-cross") ? [{ checkId: "R-01", level: "P0", text: "ISS-P002-C1 事实依据不足：分析结论与原始合同矛盾", issueId: "ISS-P002-C1", targets: ["cross"], owner: "audit-scientist" }] : [];
    key("s5-cross");
    // C02 契约：回显 prompt 绑定头（coverage 全件）+ schema-3 回执
    const lines = String(prompt).split("\n");
    const header = JSON.parse(lines.find((l) => l.startsWith('{"reviewPolicyHash"')));
    const tag = lines.find((l) => l.startsWith("报告版本：")).slice(5).trim();
    const receipt = { schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash, coverage: { inputSetHash: header.inputSetHash, packageBindings: header.packageBindings, artifacts: header.artifacts, issueIds: header.issueIds, sections: header.sections }, checks: fails };
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify(receipt) };
  }
  if (rid.startsWith("flow2-s4:rework:")) {
    // 自动返工闭环（提速节点 6b）：夹具直接成功（真身是 wp-writer 改底稿落盘）
    return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s4", rework: rid, done: true }) };
  }
  const fx = findingsAnswer({ requestId: rid, prompt, root }); // 交付 redesign：并归段共享夹具
  if (fx) return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify(fx) };
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

};
// P1-a 新契约写手夹具：骨架两程序＋逐程序单元＋T13 节＋T1–T12 基底（runner 真 compose/拼接）
import { withWritingContract } from "../tests/s2-writing-fixture.mjs";
const PILOT_PROGRAMS = [
  { id: "P001", 事项名称: "保证金收退核对", 责任角色: "business-analyst", 前置依赖: [], 风险依据: "M-001" },
  { id: "P002", 事项名称: "采购程序符合性", 责任角色: "contract-analyst", 前置依赖: [], 风险依据: "M-002" },
];
const PILOT_UNITS = {
  P001: [{ unitId: "P001-U1", programId: "P001", 所属程序名称: "保证金收退核对", 前置依赖: [], 输入素材: "合同台账与银行流水", 验收口径: "逐笔核对一致", 产物: "核对明细" }], // 机械投影照录 units 值：夹具用词须人读合规（真跑含禁词时由 HRC 返工修拼接件）
  P002: [{ unitId: "P002-U1", programId: "P002", 所属程序名称: "采购程序符合性", 前置依赖: [], 输入素材: "审批记录", 验收口径: "审批链完整", 产物: "抽样检查底稿" }],
};
const PILOT_SECTIONS = {
  P001: "### P001 保证金收退核对\n\n| 项 | 内容 |\n|---|---|\n| 核查思路 | 按收退方向核对保证金台账与银行流水的一致性 |\n| 验收口径 | 全量收退记录逐笔有核对结论与依据，覆盖无空，异常单列 |\n",
  P002: "### P002 采购程序符合性\n\n| 项 | 内容 |\n|---|---|\n| 核查思路 | 沿采购审批链方向核查程序符合性 |\n| 验收口径 | 抽样项目逐项有审批链核对结论与依据，覆盖无空，异常单列 |\n",
};
const PILOT_BASE = "# 方案附表\n\n## T1 资料到位与阅读覆盖\n\n| 项 | 值 |\n|---|---|\n| 到位 | 2 |\n";
const pilotWrapped = withWritingContract(fakeDispatch, {
  root, runDir, programs: PILOT_PROGRAMS,
  unitsOf: (pid) => PILOT_UNITS[pid] ?? [],
  sections: (pid) => PILOT_SECTIONS[pid] ?? "",
  base: PILOT_BASE,
});
const recordingDispatch = async (run, agent, prompt, opts = {}) => { dispatchLog.push(opts.requestId ?? ""); return pilotWrapped(run, agent, prompt, opts); };
const deps = {
  openRun: async (rd, opts = {}) => ({
    ctx: {}, cwd: opts.cwd, runDir: rd, control: undefined,
    root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } },
    close: async () => {},
  }),
  dispatch: recordingDispatch,
  abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
  spawnPy: spawnPyCapture, // A1 必需能力（真实 spawnPy 显式传入，行为同旧缺省回落）
  paperProbes: async () => [], // A1 必需能力桩（假探针零命中）
  // 实读链轻量摘要 seam：路由回假 dispatch 的 read 分支
  lightSummary: lightSummaryViaDispatch(recordingDispatch),
  // S3 执行单元 seam（P2-native：真身是 durable program 任务；这里包假 dispatch 的单轮语义）
  execProgram: async (run, spec) => {
    const s = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId });
    return { ok: s.status === "done", settled: s, retries: 0 };
  },
  findLiveProgramTask: async () => undefined,
  answerText: async (run, settled) => settled.answer ?? "",
  reviewDeliverable: async (run, opts) => { reviewCalls.push(opts.g); return realReview(run, opts); },
  // C02 夹具桩：假 render/inspect（fake docx 含源稿文本，锚点机检可走）
  renderReport: async ({ projectRoot, sourceFile, outputFile, reportInputs }) => {
    writeFileSync(outputFile, `FAKE-DOCX\n${readFileSync(sourceFile, "utf-8")}`, "utf-8");
    return { file: outputFile, sourceHash: shaPilot(readFileSync(sourceFile)), inputSetHash: computeInputSetHash(reportInputs) };
  },
  inspectReport: async ({ file, expectContentContains = [] }) => {
    const text = existsSync(file) ? readFileSync(file, "utf-8") : "";
    const missing = expectContentContains.filter((a) => a && !text.includes(a));
    return { contentPassed: missing.length === 0, layoutState: missing.length ? "failed" : "unverified", issues: missing.map((m) => `缺锚点 ${m}`) };
  },
  now: () => Date.now(),
};
const confirm = (g, matter, tag) => syntheticGateConfirm(runDir, { stage: g === "G2" ? "S1" : g === "G1" ? "S2" : g === "G4" ? "S4" : "S5", g, matter: tag ? `${matter}｜批次 ${tag}` : matter, approver: "pilot-op" }); // R1：合成可信通道（G6 自动解析精确绑定）

// ═══ 场景 0+1：S1（通知书+资料清单先行）→ G2 ═══
console.log("试点链 ① S1→G2");
{
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"];
  const r1 = await runFlow2S1(argv, deps);
  ok("S1 首跑停线等人工（G2）", r1.review?.awaitingClearance === true);
  confirm("G2", "通知书与资料清单确认", r1.review?.matterTag); // A2：S1 批准绑出厂件快照，确认携带现行批次标签（段返回现取）
  const r2 = await runFlow2S1(argv, deps);
  ok("G2 人工确认后通过", r2.review?.approved === true && r2.review?.clearedBy === "human");
  ok("资料主清单建立（已有原件 2 件到位）", reg.list(root).filter((i) => i.status === "已到位").length === 2);
}

// ═══ 场景 2：S2（实读分析并入方案）→ G1 ═══
console.log("试点链 ② S2→G1");
{
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"];
  const r1 = await runFlow2S2(argv, deps);
  ok("S2 首跑停线等人工（G1）", r1.review?.awaitingClearance === true);
  ok("两件资料实读至已分析（可回溯阅读）", reg.list(root).filter((i) => i.status === "已分析").length === 2);
  confirm("G1", "审计方案与程序确认", r1.review?.matterTag); // C01：人审标签绑定出厂件快照
  const r2 = await runFlow2S2(argv, deps);
  ok("G1 人工确认后通过", r2.review?.approved === true);
  const appendix = join(runDir, "中间稿", "附表.md"), clean = readFileSync(appendix);
  ok("S2 人读机扫真跑：方案与附表均干净即过", (await s2HumanReadableGate(root, runDir)).pass);
  writeFileSync(appendix, "# 方案附表\n\n以 l1_text 为输入跑规则，原件见 materials/detail.jsonl。\n", "utf-8");
  ok("S2 人读机扫真跑：附表含机器词即拦", !(await s2HumanReadableGate(root, runDir)).pass);
  rmSync(appendix);
  ok("S2 人读机扫真跑：缺附表即拦", !(await s2HumanReadableGate(root, runDir)).pass);
  writeFileSync(appendix, clean);
}

// ═══ 场景 2.5：S3 核查执行（三态结论 + 即时成套，无 G 停点）═══
console.log("试点链 ②.⑤ S3 核查执行");
const issuesDir = join(root, "issues"); // S3 证实问题的片段落点（S4 --issues-dir 消费）
{
  const reviewBefore = reviewCalls.length;
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"];
  const r1 = await runFlow2S3(argv, deps);
  ok("两程序核查完成（证实 2/疑点 1，零停点）", r1.ok && r1.confirmed === 2 && r1.suspect === 1 && reviewCalls.length === reviewBefore);
  ok("J08：证实问题即时成套（S3 阶段包已在册，不等 S4）", !!ip.getPackage(runDir, "PKG-ISS-1") && !!ip.getPackage(runDir, "PKG-ISS-2"));
  ok("疑点进疑点清单不进问题清单", existsSync(join(root, "analysis", "疑点清单.md")) && ip.listPackages(runDir).length === 2);
  ok("核查清单随走随产（过程+结论+逻辑+依据）", /## P001-C1（P001｜结论 confirmed）/.test(readFileSync(join(root, "analysis", "核查清单.md"), "utf-8")));
  const r2 = await runFlow2S3(argv, deps); // 幂等续跑
  ok("S3 重跑幂等（结论不翻倍）", r2.ok && r2.confirmed === 2 && r2.suspect === 1);
}

// ═══ 场景 3：S4 成套（本段质量缺陷→自动返工闭环→G4，提速节点 6）═══
console.log("试点链 ③ S4 成套与自动返工闭环");
const s4argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
{
  const r1 = await runFlow2S4(s4argv, deps);
  ok("本段缺陷（WP P0）→ 自动返工闭环一轮到 G4（不再停线等人）", r1.review?.awaitingClearance === true);
  ok("返工任务派发完成且缺陷自动关闭（owner=working-paper-writer）",
    listJobs(runDir).some((j) => j.jobId.startsWith("flow2-s4:rework:") && j.status === "done")
    && dr.listOpen(runDir, { stage: "S4" }).filter((d) => d.blocking).length === 0);
  const verifyIds = [...new Set(dispatchLog.filter((d) => d.startsWith("flow2-s4:verify:") && !d.endsWith(":qa")))];
  ok("随编随验：P001 初验 fail + 自动重验绿 + P002 初验绿（3 个 verify 任务）", verifyIds.length === 3);
  ok("未换版成员同版复用（carryover：换版不连带重写，wp 各程序批全程只派 1 次）",
    dispatchLog.filter((d) => d.startsWith("flow2-s4:wp:P001:")).length === 1
    && dispatchLog.filter((d) => d.startsWith("flow2-s4:wp:P002:")).length === 1);
  // A2：G4 批准绑 ISS 版本＋发现结构＋出厂件字节——确认须携带现行批次标签（先空跑一次取停点标签）
  { const pre = await runFlow2S4(s4argv, deps); confirm("G4", "问题清单与底稿联合确认", pre.review?.matterTag ?? batchTag(runDir, ["PKG-ISS-1", "PKG-ISS-2"])); }
  if (process.env.S2DBG) console.error("[DBG] 包状态:", ip.listPackages(runDir).map((p) => p.packageId + ":" + p.state).join(","));
  const r3 = await runFlow2S4(s4argv, deps);
  ok("G4 人工确认后两包人工已审改", r3.review?.approved === true && ip.listPackages(runDir).every((p) => p.state === "人工已审改"));
}

// ═══ 场景 4：S5 报告（跨段缺陷→归口→再生重出→G5/G6）═══
console.log("试点链 ④ S5 报告与跨段缺陷");
const s5argv = [...s4argv.slice(0, 4), "--report-order", "按获准两问题出具专项审计报告"];
{
  const r1 = await runFlow2S5(s5argv, deps);
  ok("跨段缺陷（分析角色）→ 停线待返工", r1.awaitingRework === true);
  const cross = listJobs(runDir).find((j) => j.jobId.startsWith("flow2-s5:rework:"));
  ok("归口 owner=audit-scientist 且 deps=报告复核任务（E01）", cross?.agent === "audit-scientist" && cross?.deps.some((d) => d.startsWith("flow2-s5:verify:")));
  // 上游再生（S4 语义修正）→ 报告按新获准版本重出
  const pid2 = "PKG-ISS-2";
  const crossDefect = dr.listOpen(runDir, { stage: "S5" })[0];
  ok("跨段缺陷无验收回执不能手工销项", dr.closeDefect(runDir, crossDefect.defectId, { objectVersion: r1.reportRevision, resolution: "上游修正，旧报告版本作废" }).ok === false);
  ip.bumpIssueRevision(runDir, "ISS-2", { reason: "跨段返工：分析结论对齐原始合同" });
  ip.attachListRow(runDir, pid2, { rowId: "L-ISS-2", fp: "row-2", issueRevision: 2 });
  ip.attachWorkingPaper(runDir, pid2, { wpId: "WP-ISS-2", file: paperRel("ISS-2"), fp: "wp-2", issueRevision: 2 });
  ip.recordReceipt(runDir, pid2, { kind: "verifier", ok: true, fp: "v2", issueRevision: 2 });
  ip.recordReceipt(runDir, pid2, { kind: "qa", ok: true, fp: "q2", issueRevision: 2 });
  ip.promoteToReviewable(runDir, pid2);
  ip.recordHumanApproval(runDir, pid2, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${"H-ISS-2REAPPR"}`, approver: "op" }).d, approver: "op" });
  const r2 = await runFlow2S5(s5argv, deps);
  ok("上游再生后报告按新获准版本重出（G5 停线）", r2.review?.awaitingClearance === true && r2.reportRevision !== r1.reportRevision);
  // C02：G5 确认标签须含出厂件快照（批次+snapshotHash；C01 绑定口径），从 s5-report.json 现取
  const st5 = JSON.parse(readFileSync(join(runDir, "s5-report.json"), "utf-8"));
  const tag = `${st5.reportRevision}｜snap:${st5.snapshotHash}`;
  confirm("G5", "报告批准", tag);
  const r3 = await runFlow2S5(s5argv, deps);
  ok("G5 批准后仍等 G6 沟通确认（分离）", r3.awaitingCommunication === true);
  await sleep(3);
  confirm("G6", `报告沟通完成确认｜报告版本 ${st5.reportRevision}｜基于 G5 决定 ${listDecisions(runDir).filter((d) => d.gate === "G5" && d.channel === "human").at(-1)?.d}`); // A2：G6 绑定当前报告版本＋确切 G5 决定
  const r4 = await runFlow2S5(s5argv, deps);
  ok("G6 确认后试点链完成", r4.ok === true && existsSync(join(root, "deliverables", "审计发现.docx")));
}

// ═══ 场景 5：终态对账（J15 顺序 + 三场景正确终态）═══
console.log("试点链 ⑤ 终态对账");
{
  const firstSeen = [...new Set(reviewCalls)];
  ok("J15：停点首现次序 G2→G1→G4→G5", firstSeen.join(" → ") === "G2 → G1 → G4 → G5");
  ok("本段缺陷终态 closed（返工+新版本验收）", dr.listOpen(runDir, { stage: "S4" }).length === 0 && [...dr.readDefects(runDir).defects.values()].some((d) => d.owner === "working-paper-writer" && d.status === "closed"));
  ok("旧报告上的跨段缺陷保留原历史、不冒充验收 + 归口任务存在", [...dr.readDefects(runDir).defects.values()].some((d) => d.owner === "audit-scientist" && d.status !== "closed" && d.objectId.startsWith("rpt:")) && listJobs(runDir).some((j) => j.jobId.startsWith("flow2-s5:rework:")));
  const decisionsFile = join(runDir, "盲测_decisions.jsonl");
  const humanDecisions = readFileSync(decisionsFile, "utf-8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)).filter((d) => d.channel === "human");
  ok("待人工决定全程走人工通道（G2/G1/G4/G5/G6 均 human，零 model 通道通过账）", ["G2", "G1", "G4", "G5", "G6"].every((g) => humanDecisions.some((d) => d.gate === g)) && humanDecisions.every((d) => d.flowVersion === "flow-v2" && d.trustedRef)); // R1：含合成包批准在内全部 human 账须带可信引用
  ok("执行/质量/批准三态分离：任务账 done、缺陷账 closed、批准账 human", listJobs(runDir).some((j) => j.jobId.startsWith("flow2-s5:ppt:")) && listJobs(runDir).filter((j) => j.jobId.startsWith("flow2-s5:rev:") || j.jobId.startsWith("flow2-s5:ppt:")).every((j) => j.status === "done"));
  const g5Rec = humanDecisions.find((d) => d.gate === "G5"), g6Rec = humanDecisions.find((d) => d.gate === "G6");
  ok("G6 沟通确认时序晚于 G5 批准（沟通≠批准，分离留痕）", !!g5Rec && !!g6Rec && g6Rec.at > g5Rec.at);
}

rmSync(t, { recursive: true, force: true });
console.log(`\nflow2-pilot-selftest：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
