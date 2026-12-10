// S2 并发回归（终版方案 §4 第一波）：
//   ① runPool per-agent 上限语义：归队（item.agent）是上限生效前提；漏配 perAgentCap 默认 2 会把
//      全派同 agent 的池压到 2 路；perAgentCap:4 匹配 concurrency:4 才满 4 路。
//   ② flow2-s2 接线实证：实读池（轻量直调 seam，终版方案 §5 并发 8）与分域分析池
//      （全派 business-analyst，并发 4）峰值并发须满额——假 host 带延迟派发，在飞计数测峰值，不靠读代码猜。
// 运行：node --test tests/s2-concurrency-test.mjs
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPool } from "../src/scheduler.mjs";
import { runFlow2S2 } from "../scripts/flow2-s2.mjs";
import { acquire } from "../src/control.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as reg from "../src/materials-registry.mjs";
import { writeFakeDomainPlan } from "./s2-domain-plan-fixture.mjs";
import { lightSummaryViaDispatch } from "./s2-light-summary-fixture.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ── ① 调度层语义（修复前后对比的机读留痕）──
test("归队＋漏配 perAgentCap（默认 2）：全派同 agent 实际只剩 2 路（修复前隐患形状）", async () => {
  let peak = 0, cur = 0;
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, agent: "doc-extractor" }));
  await runPool(items, {
    concurrency: 4, // 故意漏配 perAgentCap
    worker: async () => { cur++; peak = Math.max(peak, cur); await delay(10); cur--; return { status: "done" }; },
  });
  assert.equal(peak, 2, `默认上限 2 应压到 2 路：${peak}`);
});

test("归队＋perAgentCap:4：满 4 路（修复后形状）", async () => {
  let peak = 0, cur = 0;
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, agent: "doc-extractor" }));
  const r = await runPool(items, {
    concurrency: 4, perAgentCap: 4,
    worker: async () => { cur++; peak = Math.max(peak, cur); await delay(10); cur--; return { status: "done" }; },
  });
  assert.equal(r.metrics.done, 8);
  assert.equal(peak, 4, `上限匹配并发应满 4 路：${peak}`);
});

test("不归队（池条目无 agent）：per-agent 上限静默不生效——归队是上限生效的前提", async () => {
  let peak = 0, cur = 0;
  const items = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, item: { agent: "doc-extractor" } }));
  await runPool(items, {
    concurrency: 4, perAgentCap: 2, // 条目不带 agent/lane，上限无从归队
    worker: async () => { cur++; peak = Math.max(peak, cur); await delay(10); cur--; return { status: "done" }; },
  });
  assert.equal(peak, 4, `无归队时上限不生效（修复前 S2 池的实际形状）：${peak}`);
});

// ── ② flow2-s2 接线实证：假 host 延迟派发，测实读池/分域池峰值 ──
const BRIEF = "# 项目名片\n\n- 被审计单位：某某商贸有限公司。\n- 审计范围：2023 年度采购业务全流程。\n- 审计期间：2023-01-01 至 2023-12-31。\n";
const PLAN_MD = "# 审计方案（并发夹具）\n\n## 三、审计重点及审计程序\n\nP001 采购订单与入库核对：核查采购订单与入库记录的一致性，执行明细见附表。\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论。".repeat(20) + "\n";
const APP_MD = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n核查思路：按月份方向核对采购订单与入库记录的一致性；验收口径：全量十二个月逐月有核对结论与依据，覆盖无空，异常月份单列。\n";

test("flow2-s2 实读池峰值满 8（轻量直调）＋分域池峰值满 4（perAgentCap 接线回归）", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "s2-conc-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), BRIEF, "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  reg.init(root);
  for (const tag of ["甲","乙","丙","丁","戊","己","庚","辛"]) reg.demand(root, { name: `采购结算资料${tag}`, status: "已到位" }); // 名各异：规范键去重不吞件

  const inflight = { read: 0, dom: 0 }, peak = { read: 0, dom: 0 };
  const answers = {
    "ans-read": JSON.stringify({ summary: "定位摘要：覆盖 2023 全年，共 12 个月。", limits: "无", done: true }),
    "ans-domain-plan": JSON.stringify({ segment: "flow2-s2-domain-plan", domains: 5, done: true }),
    "ans-dom": JSON.stringify({ segment: "flow2-s2-dom", domain: "夹具域", proposals: 1, done: true }),
    "ans-merge": JSON.stringify({ segment: "flow2-s2-merge", programs: 1, done: true }),
    "ans-plan": JSON.stringify({ segment: "flow2-s2", plan: "deliverables/审计方案.md", gaps: [], done: true }),
  };
  const deps = {
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => answers[s.answer] ?? "",
    // 实读链轻量摘要 seam：路由回下方假 dispatch 的 read 分支（延迟＋在飞计数原样测峰值）
    lightSummary: lightSummaryViaDispatch((...a) => deps.dispatch(...a), (s) => answers[s.answer] ?? ""),
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => {},
    spawnPy: async (_script, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake-office", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
    hrcGate: async () => ({ pass: true, exitCode: 0 }),
    inspectOffice: async () => ({ ok: true, fake: true }),
    reviewDeliverable: (run, o) => realReview(run, o),
    now: () => Date.now(),
    dispatch: null, // 下方包装后注入（新契约写手走 withWritingContract）
  };
  const PROGRAMS_FIX = [{ id: "P001", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "夹具" }];
  const fakeDispatch = async (_run, agent, _prompt, { requestId } = {}) => {
      const kind = requestId.startsWith("flow2-s2:read:") ? "read" : requestId.startsWith("flow2-s2:dom:") ? "dom" : null;
      if (kind) { inflight[kind]++; peak[kind] = Math.max(peak[kind], inflight[kind]); }
      await delay(15); // 制造在飞窗口：串行派发测不出峰值
      if (kind) inflight[kind]--;
      if (requestId.startsWith("flow2-s2:read:")) return { status: "done", conversationId: `c-${requestId}`, answer: "ans-read" };
      if (requestId.startsWith("flow2-s2:domain-plan:")) { writeFakeDomainPlan(root); return { status: "done", conversationId: "c-dp", answer: "ans-domain-plan" }; }
      if (requestId.startsWith("flow2-s2:dom:")) {
        const slug = requestId.split(":")[2];
        mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
        writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`),
          JSON.stringify({ domain: slug, 风险研判: [], 分析结论: [], 程序候选: [{ 事项名称: "采购订单与入库核对", 风险依据: "夹具", 目标: "核对", 步骤: ["取数", "勾稽"], 所需数据: "ERP 数据", 预期证据: "明细", 责任角色: "audit-scientist", 前置依赖: [] }] }), "utf-8");
        return { status: "done", conversationId: `c-${requestId}`, answer: "ans-dom" };
      }
      if (agent === "plan-writer" && requestId.startsWith("flow2-s2:plan:")) {
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN_MD, "utf-8");
        return { status: "done", conversationId: "c-plan", answer: "ans-plan" };
      }
      if (agent === "audit-scientist" && requestId.startsWith("flow2-s2:app:")) { // 返工路（align/rN）：整件改写
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "附表.md"), APP_MD, "utf-8");
        return { status: "done", conversationId: "c-app", answer: "ans-plan" };
      }
    { const _rb = handleReviewDispatch(agent, requestId, _prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  deps.dispatch = withWritingContract(fakeDispatch, { root, runDir, programs: PROGRAMS_FIX });
  const r = await runFlow2S2(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  assert.equal(r.review?.awaitingClearance, true, "跑到 G1 停线（全链未断）");
  assert.equal(peak.read, 8, `实读池峰值应满 8（轻量直调无会话开销，8 件全归 doc-extractor 队）：${peak.read}`);
  assert.equal(peak.dom, 4, `分域池峰值应满 4（5 域全派 business-analyst）：${peak.dom}`);
  assert.equal(reg.list(root).filter((i) => i.status === "已分析").length, 8, "并发实读后 8 件全部已分析（主线程串行落账无丢失）");
});