// AI 驱动分域（2026-11-26）：研判步骤派发/幂等/fail-closed/显式链条覆盖/知识库指纹 全零模型验证。
// 真身链路：S2 实读链后派 flow2-s2:domain-plan（plan-writer）→ analysis/s2-domain-plan.json →
// deriveDomains 读研判域划分；研判失败/产物缺失/域数越界一律 GATE 停线，不套默认域表。
// 用法：node --test tests/s2-domain-plan-test.mjs
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runFlow2S2, deriveDomains, parseScopeChain, knowledgeFingerprint } from "../scripts/flow2-s2.mjs";
import { acquire } from "../src/control.mjs";
import { getJob } from "../src/job-ledger.mjs";
import { writeFakeDomainPlan, FAKE_DOMAINS, FAKE_AUDIT_TYPE } from "./s2-domain-plan-fixture.mjs";
import { lightSummaryViaDispatch } from "./s2-light-summary-fixture.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";

const briefOf = (scope) => `# 项目名片\n\n- 被审计单位：某某商贸有限公司。\n- 审计范围：${scope}\n- 审计期间：2023-01-01 至 2023-12-31。\n`;
const PLAN = "# 审计方案\n\n## 三、审计重点及审计程序\n\nP001 采购订单与入库核对：核查订单与入库一致性，执行明细见附表。\n\n" + "本方案基于已阅读的资料编制，风险判断逐条对应阅读结论。".repeat(20) + "\n";
const APP = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n核查思路：按月份方向核对采购订单与入库记录的一致性；验收口径：全量十二个月逐月有核对结论与依据，覆盖无空，异常月份单列，数量必带分母。\n";
const PROGRAMS = JSON.stringify({ programs: [{ id: "P001", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "自测" }] });
const UNITS = JSON.stringify({ units: [{ unitId: "P001-U1", programId: "P001", 所属程序名称: "采购订单与入库核对", 前置依赖: [], 输入素材: "ERP 数据", 验收口径: "勾稽一致", 产物: "核对明细" }] });
const domSlug = (d) => d.replace(/[^\w一-鿿-]+/g, "");

// planMode: ok=正常研判落盘 | fail=派发失败 | missing=done 但不落盘 | invalid=落盘 planOverride
function fixture(t, { scope = "2023 年度采购业务全流程。", planMode = "ok", planOverride = null } = {}) {
  const base = mkdtempSync(join(tmpdir(), "s2-dp-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), briefOf(scope), "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  const calls = [];
  const done = (rid, answer) => ({ status: "done", conversationId: `c-${rid}`, answer: JSON.stringify(answer) });
  const deps = {
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => s.answer,
    lightSummary: lightSummaryViaDispatch((...a) => deps.dispatch(...a)), // 实读链轻量摘要 seam：路由回下方假 dispatch 的 read 分支
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => {},
    spawnPy: async (script, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
    inspectOffice: async () => ({ ok: true, fake: true }),
    hrcGate: async () => ({ pass: true, exitCode: 0 }),
    reviewDeliverable: async () => ({ approved: false, awaitingClearance: true, decision: null }),
    dispatch: null, // 下方包装后注入（新契约写手走 withWritingContract；calls 在外层记录全部派发）
  };
  const PROG_ARR = [{ id: "P001", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "自测" }];
  const handler = async (_run, agent, prompt, { requestId } = {}) => {
      mkdirSync(join(root, "deliverables"), { recursive: true });
      if (requestId.startsWith("flow2-s2:read:")) return done(requestId, { summary: "已通读全件：覆盖 2023 全年，关键数据与目录核对一致。", limits: "无", done: true });
      if (requestId.startsWith("flow2-s2:domain-plan:")) {
        if (planMode === "fail") return { status: "model_error", reason: "夹具注入：研判派发失败", conversationId: "c-fail" };
        if (planMode === "ok") writeFakeDomainPlan(root);
        if (planMode === "invalid") {
          mkdirSync(join(root, "analysis"), { recursive: true });
          writeFileSync(join(root, "analysis", "s2-domain-plan.json"), JSON.stringify(planOverride), "utf-8");
        }
        return done(requestId, { segment: "flow2-s2-domain-plan", domains: 5, done: true }); // missing：故意不落盘
      }
      if (requestId.startsWith("flow2-s2:dom:")) {
        const slug = requestId.split(":")[2];
        mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
        writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`),
          JSON.stringify({ domain: slug, 风险研判: [{ 风险点: "入库记录与订单不符未被审出", 依据: "M-001", 风险权重: "核心", 证据深度: "深：追溯到原始入库单与发票" }], 分析结论: [], 程序候选: [{ 事项名称: "采购订单与入库核对", 风险依据: "自测", 目标: "核对", 步骤: ["取数", "勾稽"], 所需数据: "ERP 数据", 预期证据: "明细", 风险权重: "核心", 证据深度: "中：台账明细级核对，异常行追原始单据", 责任角色: "audit-scientist", 前置依赖: [] }] }), "utf-8");
        return done(requestId, { segment: "flow2-s2-dom", domain: slug, proposals: 1, done: true });
      }
      if (requestId.startsWith("flow2-s2:plan:") || requestId.startsWith("flow2-s2:hrc:")) {
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN, "utf-8");
        return done(requestId, { done: true, gaps: [] });
      }
      if (requestId.startsWith("flow2-s2:app:") || requestId.startsWith("flow2-s2:hrca:")) { // 返工路（align/rN/hrc）：整件改写
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "附表.md"), APP, "utf-8");
        return done(requestId, { done: true });
      }
    { const _rb = handleReviewDispatch(agent, requestId, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  const wrapped = withWritingContract(handler, { root, runDir, programs: PROG_ARR });
  deps.dispatch = async (run, agent, prompt, opts = {}) => { calls.push({ agent, prompt, requestId: opts.requestId }); return wrapped(run, agent, prompt, opts); };
  return {
    root, runDir, calls,
    run: (extra = []) => runFlow2S2(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", ...extra], deps),
    dpCalls: () => calls.filter((c) => c.requestId.startsWith("flow2-s2:domain-plan:")),
    domCalls: () => calls.filter((c) => c.requestId.startsWith("flow2-s2:dom:")),
  };
}

test("无显式链条：实读后先派 AI 分域研判（plan-writer），分域分析按研判域跑", async (t) => {
  const f = fixture(t);
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true, "走到 G1 停点");
  assert.equal(f.dpCalls().length, 1);
  assert.equal(f.dpCalls()[0].agent, "plan-writer");
  const dpIdx = f.calls.indexOf(f.dpCalls()[0]);
  assert.ok(dpIdx < f.calls.indexOf(f.domCalls()[0]), "研判先于分域分析");
  assert.equal(f.domCalls().length, FAKE_DOMAINS.length);
  assert.deepEqual(f.domCalls().map((c) => c.requestId.split(":")[2]).sort(), FAKE_DOMAINS.map(domSlug).sort());
  // 派单要素：三事实＋知识库检索＋纲领原则＋域数约束＋四要素
  const p = f.dpCalls()[0].prompt;
  for (const s of ["某某商贸有限公司", "2023-01-01 至 2023-12-31", "kb_search.py", "industry", "风险导向", "主体限定", "义务驱动", "2—8", "覆盖业务环节", "分域理由", "检索留痕", "s2-domain-plan.json", "先判断这是什么审计", "auditType", "判断依据", "关键资料", "风险权重", "资料齐全≠风险重要"])
    assert.ok(p.includes(s), `研判派单缺要素 ${s}`);
  // 台账：研判 job done，inputHash 可回溯
  const job = getJob(f.runDir, f.dpCalls()[0].requestId);
  assert.equal(job.status, "done");
  assert.ok(job.inputHash);
  // 域划分依据进双路投影派单（G1 审得到）
  const planP = f.calls.find((c) => c.requestId.startsWith("flow2-s2:plan:")).prompt;
  assert.ok(planP.includes("审计域划分") && planP.includes(FAKE_DOMAINS[0]) && planP.includes("分域理由"), "方案派单须带域划分依据");
  const appMd = readFileSync(join(f.runDir, "中间稿", "附表.md"), "utf-8"); // T15 改机械投影：断言落在拼接产物上（比派单断言更硬）
  assert.ok(appMd.includes("T15 审计域划分与依据") && appMd.includes(FAKE_DOMAINS[0]), "附表拼接件须含 T15 域划分投影");
  // 类型与证据深度沿链路下放：分域派单带类型＋深度映射，方案派单带类型＋深度提示，附表 T13 带深度提示
  const domP = f.domCalls()[0].prompt;
  assert.ok(domP.includes("证据深度") && domP.includes(FAKE_AUDIT_TYPE.类型), "分域派单须带证据深度映射与审计类型");
  assert.ok(planP.includes(FAKE_AUDIT_TYPE.类型) && planP.includes("证据深度"), "方案派单须带审计类型与证据深度提示");
  const t13P = f.calls.find((c) => c.requestId.startsWith("flow2-s2:t13:")).prompt;
  assert.ok(t13P.includes("证据深度提示"), "附表 T13 逐程序派单须带证据深度提示");
  // 风险权重沿链路下放：分域派单带权重纪律，方案/附表投影渲染夹具权重（核心/辅助分级可见）
  assert.ok(domP.includes("风险权重") && domP.includes("资料齐全≠风险重要"), "分域派单须带风险权重纪律");
  assert.ok(planP.includes("风险权重：核心") && planP.includes("风险权重：辅助"), "方案派单须渲染核心/辅助分级");
  assert.ok(appMd.includes("核心") && appMd.includes("辅助") && appMd.includes("T15"), "附表 T15 投影须渲染核心/辅助权重");
});

test("resume 幂等：重跑同命令复用研判与分域，不重派", async (t) => {
  const f = fixture(t);
  await f.run();
  await f.run();
  assert.equal(f.dpCalls().length, 1, "同输入同指纹复用研判");
  assert.equal(f.domCalls().length, FAKE_DOMAINS.length, "分域零重派");
});

test("inputHash 含用户注记：--user-note 变化＝新研判任务", async (t) => {
  const f = fixture(t);
  await f.run();
  await f.run(["--user-note", "补充：本期新增两份结算单"]);
  assert.equal(f.dpCalls().length, 2);
  assert.notEqual(f.dpCalls()[0].requestId, f.dpCalls()[1].requestId);
});

test("研判派发失败：GATE 停线报人，不套默认域表，零分域派发", async (t) => {
  const f = fixture(t, { planMode: "fail" });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /AI 分域研判失败/.test(e.message) && /不套默认域表/.test(e.message));
  assert.equal(f.domCalls().length, 0);
});

test("研判 done 但产物未落盘：GATE 停线（账实不符不放行）", async (t) => {
  const f = fixture(t, { planMode: "missing" });
  // C1 共享落账后产物缺失多在契约层先拦（artifact-missing 回执），GATE 文案随之携带契约原因——两种停线文案都认，fail-closed 意图不变
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /产物缺失或结构非法|artifact-missing/.test(e.message));
  assert.equal(f.domCalls().length, 0);
});

const entry = (name) => ({ 域名: name, 覆盖业务环节: `${name}环节`, 风险依据: "M-001", 分域理由: "夹具" });

test("域数越界（1 域 / 9 域）：GATE 停线，不静默套默认", async (t) => {
  for (const names of [["唯一域"], Array.from({ length: 9 }, (_, i) => `域${i + 1}`)]) {
    const f = fixture(t, { planMode: "invalid", planOverride: { domains: names.map(entry) } });
    await assert.rejects(f.run(), (e) => e.code === "GATE" && /越界/.test(e.message));
    assert.equal(f.domCalls().length, 0);
  }
});

test("四要素缺项（无分域理由）：GATE 停线——无依据的域划分不送审", async (t) => {
  const bad = { domains: [entry("甲域"), { 域名: "乙域", 覆盖业务环节: "乙环节", 风险依据: "M-001" }] };
  const f = fixture(t, { planMode: "invalid", planOverride: bad });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /缺「分域理由」/.test(e.message));
});

test("auditType 缺失：GATE 停线——类型决定取知识，无依据不送审", async (t) => {
  const f = fixture(t, { planMode: "invalid", planOverride: { domains: [entry("甲域"), entry("乙域")] } });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /auditType/.test(e.message) && /类型/.test(e.message));
  assert.equal(f.domCalls().length, 0);
});

test("auditType 缺判断依据：GATE 停线", async (t) => {
  const f = fixture(t, { planMode: "invalid", planOverride: { auditType: { 类型: "采购合规专项审计" }, domains: [entry("甲域"), entry("乙域")] } });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /判断依据/.test(e.message));
  assert.equal(f.domCalls().length, 0);
});

test("结构非法（domains 非数组）：GATE 停线", async (t) => {
  const f = fixture(t, { planMode: "invalid", planOverride: { domains: "甲→乙" } });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /产物缺失或结构非法/.test(e.message));
});

test("显式链条优先：人写了链条不派研判，按链条分域", async (t) => {
  const f = fixture(t, { scope: "商业物业管理链条＝招商→运营→推广。" });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  assert.equal(f.dpCalls().length, 0, "显式链条不派 AI 研判");
  assert.deepEqual(f.domCalls().map((c) => c.requestId.split(":")[2]), ["招商", "运营", "推广"]);
});

test("显式链条域数越界：GATE 停线（旧版会静默套默认域表）", async (t) => {
  const f = fixture(t, { scope: "管理链条＝仅一个环节。" });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /越界/.test(e.message));
  assert.equal(f.dpCalls().length, 0);
  assert.equal(f.domCalls().length, 0);
});

test("deriveDomains 纯函数：合法研判返回域名；重名拒绝；显式链条优先于研判", () => {
  const facts = { 审计范围: "2023 年度采购业务全流程" };
  const plan = { domains: [entry(" 甲域 "), entry("乙域")] };
  assert.deepEqual(deriveDomains(facts, plan), ["甲域", "乙域"]);
  assert.throws(() => deriveDomains(facts, { domains: [entry("甲域"), entry("甲域")] }), (e) => e.code === "GATE" && /重复/.test(e.message));
  assert.throws(() => deriveDomains(facts, null), (e) => e.code === "GATE");
  assert.deepEqual(deriveDomains({ 审计范围: "链条＝A→B→C" }, plan), ["A", "B", "C"]);
  assert.equal(parseScopeChain(facts), null);
  assert.deepEqual(parseScopeChain({ 审计范围: "链条＝A→B" }), ["A", "B"]);
});

test("knowledgeFingerprint：库内容变→指纹变；库缺失留痕不抛错；同内容稳定", () => {
  const base = mkdtempSync(join(tmpdir(), "s2-kbfp-"));
  try {
    const dir = join(base, "industry");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "商业物业.yaml"), "items: [招商]\n", "utf-8");
    const fp1 = knowledgeFingerprint(dir);
    assert.equal(fp1, knowledgeFingerprint(dir), "同内容同指纹（resume 复用前提）");
    assert.match(fp1, /^[0-9a-f]{12}$/);
    writeFileSync(join(dir, "商业物业.yaml"), "items: [招商, 运营]\n", "utf-8");
    assert.notEqual(knowledgeFingerprint(dir), fp1, "库内容变→新指纹→重研判");
    const fpMissing = knowledgeFingerprint(join(base, "不存在"));
    assert.match(fpMissing, /^[0-9a-f]{12}$/, "库缺失优雅降级留痕，不抛错");
    assert.notEqual(fpMissing, fp1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ── C7 截断根因接线（完成契约）：统稿派发词必须指到真实在盘的分块工具，两件分写＋逐件回执 ──
test("C7：统稿派发词经分块工具落盘——工具在盘、append/compose 两步、块上限、逐件回执、回修另起新块目录", async (t) => {
  const f = fixture(t);
  await f.run();
  const mergeP = f.calls.find((c) => c.requestId.startsWith("flow2-s2:merge:")).prompt;
  const tool = fileURLToPath(new URL("../tools/json-artifact.mjs", import.meta.url));
  assert.ok(existsSync(tool), "派发词引用的分块工具必须真实在盘");
  assert.ok(mergeP.includes(`node ${tool} append --store`), "派发词须给出 append 实调命令（绝对路径）");
  assert.ok(mergeP.includes(`node ${tool} compose --store`), "派发词须给出 compose 实调命令（绝对路径）");
  for (const s of ["≤8000", "--array-key programs", "--id-key id", "另起新块目录", "不得复用旧块", '"files":[{"file":"deliverables/programs.json"'])
    assert.ok(mergeP.includes(s), `统稿骨架派发词缺 C7 落盘纪律要素 ${s}`);
  // O1（P1-c）：单元展开派单经 json_write 原子写独立文件——落点绑定＋禁碰他文件＋整件合成归 runner
  const unitP = f.calls.find((c) => c.requestId.startsWith("flow2-s2:units:")).prompt;
  assert.ok(unitP.includes("json_write"), "单元展开派单须给出 json_write 专用写工具");
  for (const s of ["≤32000", "只许写本批这一个文件", "不执行整件合成", "产物文件："])
    assert.ok(unitP.includes(s), `单元展开派发词缺独立文件写纪律要素 ${s}`);
  assert.ok(!mergeP.includes("必须分两次 write 各自落盘"), "旧单次大 write 纪律须已被分块纪律取代");
});
