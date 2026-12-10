// flow-v2 前半程（S1/S2）selftest（零模型零真实项目：mkdtemp 夹具 + 假 host/假 dispatch + reviewDeliverable 间谍）
// 验收点覆盖：
//   J01  S1 无 programs/已批准方案照跑（夹具里压根没有 programs.json）
//   J02  拟索取不冒充已索取、到位不冒充已分析（S1 出口状态逐项断言）
//   J03  全程零 G3 调用：review 间谍 g 值只含 G2/G1 + 两 runner 源码不含 G3 字样
//   J04  无 --user-note 照常跑（S1/S2 均不带描述参数跑通）
//   J05  已到位→已分析链路：主清单回执带 jobId，可回溯到实际阅读（job 账 done）
//   J06  往年材料缺失不阻断；传入时登记 source=往年参考 并带主体/期间限制
//   J07  目录里出现"方案"字样不按文件名照抄——只有 --current-plan 显式传入才登记本期指定方案
// 运行：node scripts/flow2-selftest.mjs
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "../tests/synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "../tests/review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runFlow2S1, readMinimalFacts as readMinimalFactsS1 } from "./flow2-s1.mjs";
import { runFlow2S2, deriveDomains } from "./flow2-s2.mjs";
import { acquire } from "../src/control.mjs";
import { humanConfirm } from "../src/gates.mjs";
import { resultOf } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as reg from "../src/materials-registry.mjs";
import { writeFakeDomainPlan } from "../tests/s2-domain-plan-fixture.mjs";
import { lightSummaryViaDispatch } from "../tests/s2-light-summary-fixture.mjs";
import { withWritingContract } from "../tests/s2-writing-fixture.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "flow2-"));

const BRIEF = [
  "# 项目名片 · flow2 自测项目",
  "",
  "## 一、项目身份",
  "",
  "- 专项：2023 年度采购业务专项审计。",
  "- 被审计单位：某某商贸有限公司。",
  "- 审计范围：2023 年度采购业务全流程。",
  "- 审计期间：2023-01-01 至 2023-12-31。",
  "",
].join("\n");

const PLAN_MD = "# 审计方案（flow-v2 S2 自测件）\n\n## 三、审计重点及审计程序\n\nP001 采购订单与入库核对：核查采购订单与入库记录的一致性，执行明细见附表（方案附表.xlsx·T13）。\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论。".repeat(20) + "\n";
const APP_MD = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n核查思路：按月份方向核对采购订单与入库记录的一致性，关注跨期与缺页月份；验收口径：全量十二个月逐月有核对结论与依据，覆盖无空，异常月份单列；所需数据：ERP 导出数据；抽样原则：全量；预期证据：核对明细；责任角色：audit-scientist。\n";
const PROGRAMS_OK = JSON.stringify({
  project_meta: { 被审计单位: "某某商贸有限公司" },
  audit_scope: { 期间: "2023-01-01 至 2023-12-31" },
  programs: [{ id: "P001", 事项名称: "采购订单与入库核对", 程序步骤: ["取数", "勾稽"], 数据需求: ["ERP 导出数据"], 责任角色: "audit-scientist", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001 摘要", method_id: "AM-ANA-01" }],
}, null, 2);

// 假 host/dispatch/answerText；review 间谍记录 {stage,g} 后委托真 review.mjs（走 flow-v2 strict 路径）
// renderMaterialsXlsx 注假：本文件零外部依赖；xlsx 渲染正确性由 tests/materials-columns-test.mjs 专测（单版九列口径；旧双表 selftest 已随 2026-11-21 单版裁定退役）
const reviewCalls = [];
const mkDeps = (root, { noticeItems, badPlan = false } = {}) => {
  const calls = { open: [], dispatch: [], answerText: [], review: reviewCalls, render: [], spawnPy: [] };
  const answers = {
    "ans-notice": JSON.stringify({
      segment: "flow2-s1", notice: "deliverables/审计通知书.docx",
      items: noticeItems, done: true,
    }),
    "ans-read": JSON.stringify({ summary: "已通读全件：资料覆盖 2023 年 1 至 12 月，其中 3 个月份缺页，关键数据已与目录核对一致。", limits: "无缺项", done: true }),
    "ans-domain-plan": JSON.stringify({ segment: "flow2-s2-domain-plan", domains: 5, done: true }),
    "ans-dom": JSON.stringify({ segment: "flow2-s2-dom", domain: "自测域", proposals: 1, done: true }),
    "ans-merge": JSON.stringify({ segment: "flow2-s2-merge", programs: 1, done: true }),
    "ans-plan": JSON.stringify({ segment: "flow2-s2", plan: "runDir/中间稿/审计方案.md", gaps: [], done: true }),
  };
  const fakeOpen = async (runDir, opts = {}) => {
    calls.open.push({ runDir, cwd: opts.cwd, readOnly: !!opts.readOnly });
    return {
      ctx: {}, cwd: opts.cwd, runDir, control: undefined,
      root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } },
      close: async () => {},
    };
  };
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    // calls.dispatch 记录移到外层 recordingDispatch（新契约写手经包装器拦截，不在本函数内）
    const rid = opts.requestId ?? "";
    if (agent === "plan-writer" && rid.startsWith("flow2-s1:notice-draft")) {
      mkdirSync(join(root, "deliverables"), { recursive: true });
      writeFileSync(join(root, "deliverables", "审计通知书.docx"), Buffer.alloc(4096, 65)); // 假 docx：验收只查存在与体量（≥2000 字节），内容不读
      // 用户裁定：外发清单不写 md——资料清单.xlsx 由 render 间谍接线（本假 host 不真渲染）
      return { agent, conversationId: "conv-notice", requestId: rid, status: "done", answer: "ans-notice" };
    }
    if (rid.startsWith("flow2-s2:read:")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: "ans-read" };
    }
    if (rid.startsWith("flow2-s2:domain-plan:")) {
      writeFakeDomainPlan(root); // AI 分域研判：域来源＝研判产物（硬编码兜底域表已删除）
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: "ans-domain-plan" };
    }
    if (rid.startsWith("flow2-s2:dom:")) {
      const slug = rid.split(":")[2];
      mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
      writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`),
        JSON.stringify({ domain: slug, 风险研判: [], 分析结论: [], 程序候选: [{ 事项名称: "采购订单与入库核对", 风险依据: "自测", 目标: "核对", 步骤: ["取数", "勾稽"], 所需数据: "ERP 导出数据", 预期证据: "核对明细", 责任角色: "audit-scientist", 前置依赖: [] }] }), "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: "ans-dom" };
    }
    if (rid.startsWith("flow2-s2:merge:")) {
      mkdirSync(join(root, "deliverables"), { recursive: true });
      writeFileSync(join(root, "deliverables", "programs.json"), badPlan ? '{"programs":"not-an-array"}' : PROGRAMS_OK, "utf-8");
      // C01：统稿契约两件之一——units.json 同版产出（缺件在统稿闸即停线，不再拖到渲染期）
      if (!badPlan) writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify({ units: [{ unitId: "P001-U1", programId: "P001", 所属程序名称: "采购订单与入库核对", 前置依赖: [], 输入素材: "ERP 导出数据", 验收口径: "勾稽一致", 产物: "核对明细" }] }), "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: "ans-merge" };
    }
    if (agent === "plan-writer" && rid.startsWith("flow2-s2:plan:")) {
      mkdirSync(join(run.runDir, "中间稿"), { recursive: true }); // md 中间稿落 runDir/中间稿（2026-11-25 裁定：不进 deliverables/）
      writeFileSync(join(run.runDir, "中间稿", "审计方案.md"), PLAN_MD, "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: "ans-plan" };
    }
    if (agent === "audit-scientist" && rid.startsWith("flow2-s2:app:")) {
      mkdirSync(join(run.runDir, "中间稿"), { recursive: true });
      writeFileSync(join(run.runDir, "中间稿", "附表.md"), APP_MD, "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: "ans-plan" };
    }
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  const fakeAnswerText = async (run, settled) => answers[settled.answer] ?? (typeof settled.answer === "string" && settled.answer.startsWith("{") ? settled.answer : ""); // A3：复核回执（JSON 直文）透传，登记键照旧查表
  const reviewSpy = async (run, opts) => { calls.review.push({ stage: opts.stage, g: opts.g, deliverables: opts.deliverables }); return realReview(run, opts); };
  const renderSpy = async (r) => {
    calls.render.push(r);
    mkdirSync(join(r, "deliverables"), { recursive: true });
    writeFileSync(join(r, "deliverables", "资料清单.xlsx"), "fake-xlsx-placeholder"); // 仿真渲染契约：外发件必落盘（runner fail-closed 闸依赖）
  };
  // 出厂渲染（方案 docx／附表 xlsx）仿真：按脚本名落对应占位件，不真跑 python
  const fakeSpawnPy = async (script, argv) => {
    calls.spawnPy.push({ script: String(script).split(/[\\/]/).pop(), argv: argv.map((a) => String(a).split(/[\\/]/).pop()) });
    const out = argv[1];
    mkdirSync(join(out, ".."), { recursive: true });
    writeFileSync(out, "fake-render-placeholder", "utf-8");
    return { code: 0, text: "OK fake", out: "OK fake", err: "" };
  };
  // P1-a 新契约写手包装（骨架/逐程序单元/基底/T13）：runDir 从 run 对象取（mkDeps 不预知 runDir）
  const PROG_ARR = JSON.parse(PROGRAMS_OK).programs;
  const wrappedCache = new Map();
  const recordingDispatch = async (run, agent, prompt, opts = {}) => {
    calls.dispatch.push({ agent, requestId: opts.requestId, prompt });
    const rd = run?.runDir ?? null;
    if (!wrappedCache.has(rd)) wrappedCache.set(rd, withWritingContract(fakeDispatch, { root, runDir: rd, programs: badPlan ? null : PROG_ARR }));
    return wrappedCache.get(rd)(run, agent, prompt, opts);
  };
  return { deps: { openRun: fakeOpen, abandonRequest: async () => "none", /* A1 必需能力桩 */ dispatch: recordingDispatch, lightSummary: lightSummaryViaDispatch(recordingDispatch, (s) => fakeAnswerText(null, s)), answerText: fakeAnswerText, reviewDeliverable: reviewSpy, renderMaterialsXlsx: renderSpy, spawnPy: fakeSpawnPy, hrcGate: async () => ({ pass: true, exitCode: 0 }), inspectOffice: async () => ({ ok: true, fake: true }), now: () => Date.now() }, calls };
};

const mkProject = (name, { withMaterials = true, strayPlanFile = false } = {}) => {
  const root = join(t, name);
  mkdirSync(join(root, "project_profile"), { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), BRIEF, "utf-8");
  if (withMaterials) {
    mkdirSync(join(root, "资料", "会议纪要"), { recursive: true });
    writeFileSync(join(root, "资料", "银行对账单.xlsx"), "自测占位：银行对账单", "utf-8");
    writeFileSync(join(root, "资料", "会议纪要", "纪要-2023-07.md"), "自测占位：会议纪要", "utf-8");
  }
  if (strayPlanFile) {
    mkdirSync(join(root, "资料"), { recursive: true });
    writeFileSync(join(root, "资料", "往年审计方案.md"), "自测占位：一份名字带方案的旧文件", "utf-8");
  }
  return root;
};
const mkRun = (name, root) => {
  const runDir = join(t, `${name}-run`);
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  if (!r.ok) throw new Error(r.reason);
  return runDir;
};
const confirm = (runDir, stage, g, matter, tag) =>
  syntheticConfirm(runDir, { stage, g, matter: tag ? `${matter}｜批次 ${tag}` : matter, approver: "selftest-op" }); // R1：合成可信通道
const decisions = (runDir) => {
  const f = join(runDir, "盲测_decisions.jsonl");
  return existsSync(f) ? readFileSync(f, "utf-8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const dispatchCount = (calls, pred) => calls.dispatch.filter(pred).length;

// ══════════ 夹具 A：全链路（J01/J02/J04/J05 + 往年标注 J06 + J07 反例 + G3 零调用 J03）══════════
{
  console.log("夹具 A：S1→G2→S2→G1 全链路");
  const root = mkProject("A", { strayPlanFile: true }); // 资料/ 里有一份名字带"方案"的旧文件
  const runDir = mkRun("A", root);
  const noticeItems = [
    { name: "银行开户清单", note: "用于核对全量资金收付流水", existing: false },
    { name: "ERP 导出的采购订单数据", note: "覆盖审计期间全量", existing: false },
    { name: "资料/银行对账单.xlsx", existing: true },
  ];
  const { deps, calls } = mkDeps(root, { noticeItems });

  // J01/J04：无 programs、无用户描述，S1 照常跑（第一遍：flow-v2 strict，等人工确认）
  ok("夹具无 programs.json（J01 前提真实）", !existsSync(join(root, "programs.json")) && !existsSync(join(root, "analysis", "programs.json")));
  const r1 = await runFlow2S1(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("S1 首跑返回 awaitingClearance（flow-v2 strict：无反馈≠通过）", r1.review.awaitingClearance === true);
  ok("S1 未落任何模型通道默认通过账（F04）", decisions(runDir).filter((d) => /默认通过/.test(d.text)).length === 0);
  ok("S1 无 programs 仍派 plan-writer 起草（J01）", dispatchCount(calls, (d) => d.requestId === "flow2-s1:notice-draft") === 1);
  ok("S1 通知书 prompt 无 undefined 泄漏（J04 无描述照常）", !calls.dispatch[0].prompt.includes("undefined"));

  // J02：拟索取不冒充已索取；到位不冒充已读/已分析
  const items = reg.list(root);
  const byStatus = (s) => items.filter((i) => i.status === s).map((i) => i.name).sort();
  ok("已有原件直登已到位（3 件：对账单/纪要/往年方案）", byStatus("已到位").join() === ["资料/会议纪要/纪要-2023-07.md", "资料/银行对账单.xlsx", "资料/往年审计方案.md"].sort().join());
  ok("通知清单条目入册为拟索取（J02）", byStatus("拟索取").join() === ["ERP 导出的采购订单数据", "银行开户清单"].join());
  const sendTrace = JSON.parse(readFileSync(join(root, "资料清单", "发送留痕.json"), "utf-8"));
  ok("发送留痕占位 sentAt=null（审改通过≠已发送）", sendTrace.sentAt === null);
  const pending = JSON.parse(readFileSync(join(root, "资料清单", "待到位.json"), "utf-8"));
  ok("待到位清单=2 件拟索取（主清单派生快照）", pending.items.length === 2 && pending.items.every((i) => i.status === "拟索取"));
  ok("S1 出口触发资料清单 xlsx 渲染（且只对本项目根）", calls.render.length >= 1 && calls.render.every((r) => r === root));
  {
    const g2Call = reviewCalls.find((c) => c.g === "G2" && c.stage === "S1");
    ok("G2 送审件=通知书 md + 资料清单.xlsx（用户裁定：外发清单不用 md）",
      JSON.stringify(g2Call.deliverables) === JSON.stringify([join("deliverables", "审计通知书.docx"), join("deliverables", "资料清单.xlsx")])
        && !JSON.stringify(g2Call.deliverables).includes("初始资料清单"));
    ok("发送留痕占位指向 xlsx 外发件", /资料清单\.xlsx/.test(JSON.parse(readFileSync(join(root, "资料清单", "发送留痕.json"), "utf-8")).materialsList));
  }

  // G2 人工通道确认后重跑同命令（幂等：零重复派发）
  confirm(runDir, "S1", "G2", "审计通知书与资料清单确认", r1.review?.matterTag); // A2：S1 批准绑出厂件快照，确认携带现行批次标签（段返回现取）
  const r2 = await runFlow2S1(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("S1 重跑经人工确认账通过（clearedBy=human）", r2.review.approved === true && r2.review.clearedBy === "human");
  ok("S1 重跑零重复派发（job 账同号同参复用）", dispatchCount(calls, (d) => d.requestId === "flow2-s1:notice-draft") === 1);

  // 项目身份落定（2026-11-04 裁定）：AI 归纳项目名（假回执未给 → 事实兜底）+ 日期 + 轮次；续跑不重复计轮
  {
    const rd = JSON.parse(readFileSync(join(root, "project_profile", "round.json"), "utf-8"));
    const briefHead = readFileSync(join(root, "project_profile", "project_brief.md"), "utf-8").split("\n")[0];
    ok("S1 落定项目身份：轮次 1 + 名片行含日期与轮次", rd.lastRound === 1 && /（\d{4}-\d{2}-\d{2}·第1轮）/.test(briefHead));
    ok("S1 名片名按事实兜底（假回执无项目名 → 审计范围拼接）", /采购业务/.test(briefHead));
    ok("S1 返回带 identity（兜底名）", r1.identity?.round === 1 && typeof r1.identity?.name === "string");
    ok("S1 重跑沿用本轮身份（同 runDir 续跑不重复计轮）", r2.identity?.round === 1 && r2.identity?.reusedIdentity === true && JSON.parse(readFileSync(join(root, "project_profile", "round.json"), "utf-8")).lastRound === 1);
  }

  // S2：往年材料标注传入（J06 正向）——目录里"往年审计方案.md"已被当普通材料登记，绝非本期指定方案
  const renderBaseline = calls.render.length;
  const r3 = await runFlow2S2([
    "--project-root", root, "--run-dir", runDir, "--caller", "pi-main",
    "--prior-year", "2022 年度内审报告|主体相同；期间为 2022 年度，仅作历史参照，旧发现不得当本期事实",
  ], deps);
  ok("S2 首跑 awaitingClearance（G1 strict）", r3.review.awaitingClearance === true);
  ok("S2 实读批末一次性重渲染（2026-10-24 并行化：渲染从每件 2 次降为批末 1 次）", calls.render.length - renderBaseline === 1);
  const analyzed = reg.list(root).filter((i) => i.status === "已分析");
  ok("3 件已有材料 + 1 件往年材料全部实读至已分析", analyzed.length === 4);
  ok("往年材料登记 source=往年参考 且带主体/期间限制（J06）",
    analyzed.some((i) => i.source === "往年参考" && /2022 年度/.test(i.note)));
  ok("往年材料回执同挂阅读链（doc-extractor 派发 4 件）", dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:read:")) === 4);
  ok("目录里名字带方案的文件未被当本期指定方案（J07 反例）",
    !reg.list(root).some((i) => i.source === "本期指定方案"));
  {
    // J05：已分析回执可回溯到实际阅读（job 账 done + 摘要非空）
    const it = analyzed.find((i) => i.name === "资料/银行对账单.xlsx");
    const jobId = it.receipts.analyzed[0]?.jobId;
    ok("已分析回执带实读 jobId（J05）", /^flow2-s2:read:M-\d+:[0-9a-f]+$/.test(jobId ?? "") && it.summary.length > 0);
    ok("实读 job 在任务账为 done（回溯到实际阅读）", resultOf(runDir, jobId)?.status === "done");
  }
  ok("方案+程序+附表同版落盘（md 中间稿在 runDir，Word/Excel 出厂件在 deliverables）",
    existsSync(join(runDir, "中间稿", "审计方案.md")) && existsSync(join(root, "deliverables", "programs.json"))
    && existsSync(join(runDir, "中间稿", "附表.md")) && existsSync(join(root, "deliverables", "审计方案.docx")) && existsSync(join(root, "deliverables", "方案附表.xlsx")) && existsSync(join(root, "deliverables", "审计程序明细.xlsx")));
  ok("S2 出厂渲染各跑一次（方案 docx + 附表 xlsx）", calls.spawnPy.filter((s) => s.script === "render-plan-docx.py").length >= 1 && calls.spawnPy.filter((s) => s.script === "render-appendix-xlsx.py").length >= 1);
  const planDomains = () => deriveDomains(readMinimalFactsS1(root).facts, JSON.parse(readFileSync(join(root, "analysis", "s2-domain-plan.json"), "utf-8")));
  {
    const domN = planDomains().length;
    ok(`分域分析并发派发 ${domN} 域 + 统稿骨架 1 + 逐程序单元 1 + O3 投影（骨架1/方面节1/抛光1/基底6路各1/T13×1，无整件 plan）`, dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:dom:")) === domN
      && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:merge:")) === 1
      && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:units:")) === 1
      && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:plan:skel:")) === 1
      && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:plan:sec:")) === 1
      && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:plan:polish:")) === 1
      && ["agg", "data", "cov", "matrix7", "matrix8", "policy"].every((k) => dispatchCount(calls, (d) => d.requestId.startsWith(`flow2-s2:appbase:${k}:`)) === 1)
      && dispatchCount(calls, (d) => /^flow2-s2:plan:[0-9a-f]{8}$/.test(d.requestId)) === 0
      && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:t13:")) === 1);
  }
  ok("AI 分域研判派发 1 次（plan-writer，域来源=研判产物）",
    dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:domain-plan:") && d.agent === "plan-writer") === 1
    && existsSync(join(root, "analysis", "s2-domain-plan.json")));
  ok("无缺口时不出资料缺口清单", !existsSync(join(root, "deliverables", "资料缺口清单.md")));
  ok("无缺口时不出资料缺口清单", !existsSync(join(root, "analysis", "资料缺口清单.md")) && !existsSync(join(root, "deliverables", "资料缺口清单.md")));

  confirm(runDir, "S2", "G1", "审计方案与程序清单确认", r3.review?.matterTag); // C01：人审标签绑定出厂件快照
  const r4 = await runFlow2S2([
    "--project-root", root, "--run-dir", runDir, "--caller", "pi-main",
    "--prior-year", "2022 年度内审报告|主体相同；期间为 2022 年度，仅作历史参照，旧发现不得当本期事实",
  ], deps);
  ok("S2 重跑经人工确认账通过（clearedBy=human）", r4.review.approved === true && r4.review.clearedBy === "human");
  ok("S2 重跑零重复派发（实读 4 + 研判/域/统稿/O3 投影骨架/节/抛光/基底6路/T13 照数全不变）",
    dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:read:")) === 4 && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:dom:")) === planDomains().length
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:domain-plan:")) === 1
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:merge:")) === 1
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:units:")) === 1
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:plan:skel:")) === 1
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:plan:sec:")) === 1
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:plan:polish:")) === 1
    && ["agg", "data", "cov", "matrix7", "matrix8", "policy"].every((k) => dispatchCount(calls, (d) => d.requestId.startsWith(`flow2-s2:appbase:${k}:`)) === 1)
    && dispatchCount(calls, (d) => /^flow2-s2:plan:[0-9a-f]{8}$/.test(d.requestId)) === 0
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:t13:")) === 1);
}

// ══════════ 夹具 B：无往年材料（J06 负向）+ 无资料 + 程序清单机读闸反例 ══════════
{
  console.log("夹具 B：无往年/无资料不阻断 + 机读闸 fail-closed");
  const root = mkProject("B", { withMaterials: false });
  const runDir = mkRun("B", root);
  const noticeItems = [
    { name: "银行开户清单", note: "用于核对全量资金收付流水", existing: false },
    { name: "ERP 导出的采购订单数据", note: "覆盖审计期间全量", existing: false },
  ];
  const { deps, calls } = mkDeps(root, { noticeItems });
  const ra2 = await runFlow2S1(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  confirm(runDir, "S1", "G2", "审计通知书与资料清单确认", ra2.review?.matterTag); // A2：S1 批准绑出厂件快照
  const rb = await runFlow2S1(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("B：S1 无资料目录照常跑（已有盘点为空）", rb.ok === true && rb.existing === 0);

  const r = await runFlow2S2(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("B：无往年材料不阻断（J06 负向）", r.ok === true && !reg.list(root).some((i) => i.source === "往年参考"));
  ok("B：无已到位资料则零实读派发、方案照编（统稿1/O3 投影骨架1/节1/抛光1/基底6路各1/T13×1）",
    dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:read:")) === 0 && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:merge:")) === 1
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:plan:skel:")) === 1
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:plan:sec:")) === 1
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:plan:polish:")) === 1
    && ["agg", "data", "cov", "matrix7", "matrix8", "policy"].every((k) => dispatchCount(calls, (d) => d.requestId.startsWith(`flow2-s2:appbase:${k}:`)) === 1)
    && dispatchCount(calls, (d) => /^flow2-s2:plan:[0-9a-f]{8}$/.test(d.requestId)) === 0
    && dispatchCount(calls, (d) => d.requestId.startsWith("flow2-s2:t13:")) === 1);

  // 机读闸反例：programs.json 结构非法 → fail-closed 停线（换一个 runDir 隔离任务账）
  const rootD = mkProject("D", { withMaterials: false });
  const runDirD = mkRun("D", rootD);
  const bad = mkDeps(rootD, { noticeItems, badPlan: true });
  let gateErr = null;
  await runFlow2S2(["--project-root", rootD, "--run-dir", runDirD, "--caller", "pi-main"], bad.deps).catch((e) => { gateErr = e; });
  ok("D：programs.json 非法即机读闸停线（fail-closed）", gateErr && gateErr.code === "GATE" && /程序清单机读闸/.test(gateErr.message));
}

// ══════════ 夹具 E：--current-plan 显式传入才登记本期指定方案（J07 正向）══════════
{
  console.log("夹具 E：本期指定方案须显式传入");
  const root = mkProject("E");
  const planFile = join(root, "指定方案.docx");
  writeFileSync(planFile, "自测占位：本期指定方案", "utf-8");
  const runDir = mkRun("E", root);
  const { deps, calls } = mkDeps(root, { noticeItems: [{ name: "银行开户清单", note: "用途", existing: false }] });
  await runFlow2S2(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--current-plan", planFile], deps);
  const it = reg.list(root).find((i) => i.source === "本期指定方案");
  ok("--current-plan 传入才登记本期指定方案（J07）", !!it && /用户指令经 --current-plan 传入/.test(it.note));
  ok("本期指定方案按解析角色（plan-writer）实读", it.agent === "plan-writer" && dispatchCount(calls, (d) => d.requestId.startsWith(`flow2-s2:read:${it.itemId}:`) && d.agent === "plan-writer") === 1);
  // 反例：路径不存在 = 明确报缺，不猜
  let missErr = null;
  await runFlow2S2(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--current-plan", join(root, "不存在.docx")], deps).catch((e) => { missErr = e; });
  ok("--current-plan 路径不存在明确报缺", missErr && /路径不存在/.test(missErr.message));
}

// ══════════ J03：全程零 G3 调用 ══════════
{
  console.log("J03：零 G3 断言");
  ok("review 间谍全程只经手 G2/G1", reviewCalls.length > 0 && reviewCalls.every((c) => ["G2", "G1"].includes(c.g)));
  const here = dirname(fileURLToPath(import.meta.url));
  for (const f of ["flow2-s1.mjs", "flow2-s2.mjs"]) {
    ok(`${f} 源码无 G3 字样`, !readFileSync(join(here, f), "utf-8").includes("G3"));
  }
}

rmSync(t, { recursive: true, force: true });
console.log(`\nflow2-selftest：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
