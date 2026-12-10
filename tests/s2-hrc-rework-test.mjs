import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S2, s2HumanReadableGate } from "../scripts/flow2-s2.mjs";
import { acquire } from "../src/control.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import { humanConfirm } from "../src/gates.mjs";
import { getJob } from "../src/job-ledger.mjs";
import { writeFakeDomainPlan } from "./s2-domain-plan-fixture.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";

const BRIEF = "# 项目名片\n\n- 被审计单位：某某商贸有限公司。\n- 审计范围：2023 年度采购业务全流程。\n- 审计期间：2023-01-01 至 2023-12-31。\n";
const PLAN = "# 审计方案\n\n## 三、审计重点及审计程序\n\nP001 采购订单与入库核对：核查订单与入库一致性，执行明细见附表。\n\n" + "本方案基于已阅读的资料编制，风险判断逐条对应阅读结论。".repeat(20) + "\n";
const PROGRAMS = JSON.stringify({ programs: [{ id: "P001", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "自测" }] });
// C01：统稿契约两件之一——units.json 是程序明细 xlsx 的事实源，merge mock 必须同版产出
const UNITS = JSON.stringify({ units: [{ unitId: "P001-U1", programId: "P001", 所属程序名称: "采购订单与入库核对", 前置依赖: [], 输入素材: "ERP 数据", 验收口径: "勾稽一致", 产物: "核对明细" }] });
// DIRTY/CLEAN 都必须含 "### P001" 节——对齐闸（附表↔programs）先于机扫跑，缺节会先触发对齐回修
const DIRTY = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n核查思路：以 l1_text 为输入跑规则，原件见 materials/detail.jsonl。\n验收口径：全量记录逐条有核对结论与依据，覆盖无空。\n";
const CLEAN = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n核查思路：逐月核对派驻人员考勤与结算金额，关注跨期与异常月份；验收口径：全量十六个月逐月有核对结论与依据，覆盖无空，异常月份单列，数量必带分母。\n";
const FINDINGS = join("analysis", "方案人读机扫未过项.md"); // 人读机扫未过项落 analysis/（2026-11-25 裁定：md 不进 deliverables/）

function fixture(t, { first = DIRTY, fix = CLEAN, revised = CLEAN, writePlan = true, fixTouchesPrograms = false, crashFirstFix = false, crashFirstRevise = false, gate, abandon } = {}) {
  const base = mkdtempSync(join(tmpdir(), "s2-hrc-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), BRIEF, "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  const appendix = join(runDir, "中间稿", "附表.md"); // md 中间稿落 runDir/中间稿（2026-11-25 裁定：不进 deliverables/）
  const calls = [], reviews = [], events = [];
  let crashed = false;
  const deps = {
    ...(gate ? { hrcGate: gate } : {}),
    abandonRequest: async (run, rid) => {
      events.push({ kind: "abandon", rid, status: getJob(runDir, rid)?.status, hasRun: !!run?.root });
      if (abandon) return abandon(rid);
      return "idle";
    },
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => s.answer,
    renderMaterialsXlsx: async () => {},
    // 出厂渲染仿真：按输出扩展名落占位件（不真跑 python）
    spawnPy: async (script, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
    // Office 机检注假：本套件验收调度与人读件返工，出厂件内容机检由 tests/s2-final-files-v3.test.mjs 专测
    inspectOffice: async () => ({ ok: true, fake: true }),
    reviewDeliverable: async (run, o) => { const r = await realReview(run, o); reviews.push([...o.deliverables]); return r; },
    dispatch: null, // 下方包装后注入（新契约写手走 withWritingContract；calls/events 在外层记录）
  };
  const PROG_ARR = [{ id: "P001", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "自测" }];
  const secOf = (md) => md.slice(md.indexOf("### P001")); // 首稿附表＝base＋T13 节（first 的节文本）＋T14/T15 投影
  const handler = async (_run, agent, prompt, { requestId } = {}) => {
      mkdirSync(join(runDir, "中间稿"), { recursive: true });
      mkdirSync(join(root, "deliverables"), { recursive: true }); // programs/units.json 仍落 deliverables（机读源件）
      if (requestId.startsWith("flow2-s2:domain-plan:")) {
        writeFakeDomainPlan(root); // AI 分域研判：域来源＝研判产物
      } else if (requestId.startsWith("flow2-s2:dom:")) {
        const slug = requestId.split(":")[2];
        mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
        writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`),
          JSON.stringify({ domain: slug, 风险研判: [], 分析结论: [], 程序候选: [{ 事项名称: "采购订单与入库核对", 风险依据: "自测", 目标: "核对", 步骤: ["取数", "勾稽"], 所需数据: "ERP 数据", 预期证据: "明细", 责任角色: "audit-scientist", 前置依赖: [] }] }), "utf-8");
      } else if (requestId.startsWith("flow2-s2:plan:")) {
        const g1 = /^flow2-s2:plan:r\d/.test(requestId);
        if (g1 && crashFirstRevise && !crashed) {
          crashed = true;
          writeFileSync(appendix, DIRTY, "utf-8");
          throw new Error("进程中途退出");
        }
        if (writePlan) writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN, "utf-8");
      } else if (requestId.startsWith("flow2-s2:app:")) { // 返工路（align/rN）：整件改写
        const g1 = /^flow2-s2:app:r\d/.test(requestId);
        writeFileSync(appendix, g1 ? revised : first, "utf-8");
      } else if (requestId.startsWith("flow2-s2:hrc:")) {
        if (writePlan) writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN, "utf-8");
      } else if (requestId.startsWith("flow2-s2:hrca:")) {
        if (crashFirstFix && !crashed) {
          crashed = true;
          writeFileSync(appendix, "# 方案附表\n\n### P001 采购订单与入库核对\n\n明细另见 detail.csv。\n", "utf-8");
          throw new Error("进程中途退出");
        }
        writeFileSync(appendix, fix, "utf-8");
        if (fixTouchesPrograms) writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ programs: [{ id: "X" }] }), "utf-8");
      } else { const _rb = handleReviewDispatch(agent, requestId, prompt); if (_rb) return { agent, ..._rb }; throw new Error(`意外派发：${requestId}`); } // A3 复核假回执
      return { status: "done", conversationId: `c-${requestId}`, answer: JSON.stringify({ done: true, gaps: [] }) };
  };
  const wrapped = withWritingContract(handler, { root, runDir, programs: PROG_ARR, sections: () => secOf(first), writePlan });
  deps.dispatch = async (run, agent, prompt, opts = {}) => {
    calls.push({ agent, prompt, requestId: opts.requestId });
    events.push({ kind: "dispatch", rid: opts.requestId });
    return wrapped(run, agent, prompt, opts);
  };
  return {
    root, runDir, appendix, calls, reviews, events,
    run: (extra = []) => runFlow2S2(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", ...extra], deps),
    // 人读返工调用（方案路 hrc: / 附表路 hrca: 都计入）
    hrcCalls: () => calls.filter((c) => c.requestId.startsWith("flow2-s2:hrc:") || c.requestId.startsWith("flow2-s2:hrca:")),
  };
}

test("附表首稿含机器词：不停线，带规则与原文派回对应写手重写，重扫合格后送 G1", async (t) => {
  const f = fixture(t);
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true, "走到 G1 停点");
  assert.equal(f.hrcCalls().length, 1);
  const p = f.hrcCalls()[0].prompt;
  assert.ok(p.includes("指纹与格式名") && p.includes(".jsonl") && p.includes("附表"), "返工输入须带规则、原文与所在文件");
  assert.ok(!f.reviews.at(-1).includes(FINDINGS));
  assert.ok(!existsSync(join(f.root, FINDINGS)));
  assert.ok((await s2HumanReadableGate(f.root, f.runDir)).pass);
});

test("连续三轮仍不合格：阻断放行（不送进 G1），未过项逐条写入留诊断；重跑不再派仍阻断", async (t) => {
  // A3 口径：人读机扫预算耗尽 = 阻断放行（停线交人工修复），不把不合格件送进 G1
  const f = fixture(t, { fix: DIRTY });
  await assert.rejects(f.run(), /人读机扫未通过/, "阻断放行（不送 G1）");
  assert.equal(f.hrcCalls().length, 3, "不派第四轮");
  const list = readFileSync(join(f.root, FINDINGS), "utf-8");
  assert.ok(list.includes(".jsonl") && list.includes("指纹与格式名") && list.includes("附表"), "诊断逐条留痕");
  assert.ok(!list.includes("deliverables"), "人读的未过项清单不写仓库路径");
  await assert.rejects(f.run(), /人读机扫未通过/, "重跑仍阻断");
  assert.equal(f.hrcCalls().length, 3, "预算跨重跑不重置（不新派）");
});

test("G1 返工稿含机器词：当场返修复扫，合格后才回 G1", async (t) => {
  const f = fixture(t, { first: CLEAN, revised: DIRTY });
  assert.equal((await f.run()).review?.awaitingClearance, true);
  assert.equal(f.hrcCalls().length, 0);
  mkdirSync(join(f.root, "反馈"), { recursive: true });
  writeFileSync(join(f.root, "反馈", "S2.md"), "请补充抽样口径。\n", "utf-8");
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  assert.equal(f.hrcCalls().length, 1);
  assert.ok(f.hrcCalls()[0].requestId.startsWith("flow2-s2:hrca:g1r1:"));
  assert.ok((await s2HumanReadableGate(f.root, f.runDir)).pass);
});

test("人修复内容后清零：撤下未过项清单并走到 G1", async (t) => {
  // A3 口径：首跑阻断（fix 后仍 DIRTY）；人把内容修合格（CLEAN）→ 重跑机扫通过 → 未过项撤下 → 正常到 G1 停点
  const f = fixture(t, { fix: DIRTY, revised: CLEAN });
  await assert.rejects(f.run(), /人读机扫未通过/);
  assert.ok(existsSync(join(f.root, FINDINGS)), "诊断保留");
  writeFileSync(f.appendix, CLEAN, "utf-8"); // 人修复内容（阻断后由人改，不靠 G1 顺带裁定）
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true, "修合格后到 G1 停点");
  assert.ok(!existsSync(join(f.root, FINDINGS)), "未过项清单撤下");
  assert.ok(f.reviews.at(-1) == null || !f.reviews.at(-1).includes(FINDINGS), "送审件不带未过项");
});

test("空附表即拦：只有标题不算合格", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.runDir, "中间稿"), { recursive: true });
  writeFileSync(join(f.runDir, "中间稿", "审计方案.md"), PLAN, "utf-8");
  writeFileSync(f.appendix, "# 方案附表\n\n", "utf-8");
  const g = await s2HumanReadableGate(f.root, f.runDir);
  assert.equal(g.pass, false);
  assert.ok(g.findings.some((x) => x.file.includes("附表")));
});

test("方案缺件先报机读闸，不派人读返工", async (t) => {
  const f = fixture(t, { writePlan: false });
  await assert.rejects(f.run(), /方案骨架机读闸 FAIL/); // O3：方案缺件＝骨架未落盘，骨架机读闸先于 HRC 停线
  assert.equal(f.hrcCalls().length, 0);
});

test("G1 人工确认后重跑：不再扫不再改人已确认的稿", async (t) => {
  const f = fixture(t, { first: CLEAN });
  const r1 = await f.run();
  assert.equal(r1.review?.awaitingClearance, true);
  // C01：人工确认须携带批次标签（业务版本+出厂件快照摘要），旧式无标签确认不再命中
  syntheticConfirm(f.runDir, { stage: "S2", g: "G1", matter: `审计方案与程序确认｜批次 ${r1.review.matterTag}`, approver: "op" });
  writeFileSync(f.appendix, DIRTY, "utf-8"); // 出厂件不变（假渲染字节恒定）= 批准对象未变
  const r = await f.run();
  assert.equal(r.review?.approved, true);
  assert.equal(f.hrcCalls().length, 0);
  assert.equal(readFileSync(f.appendix, "utf-8"), DIRTY, "人已确认的稿不被改动");
});

test("人读返工动了程序清单：恢复原件", async (t) => {
  const f = fixture(t, { fixTouchesPrograms: true });
  await f.run();
  assert.equal(f.hrcCalls().length, 1);
  const restored = readFileSync(join(f.root, "deliverables", "programs.json"), "utf-8");
  assert.ok(restored.includes("P001") && restored.includes("采购订单与入库核对") && !restored.includes('"id":"X"'), "返工改动须被恢复为骨架原件");
});

test("机扫本身未执行：不派返工、阻断放行（机扫未执行不等于 ERROR=0），诊断列入未过项", async (t) => {
  // A3 口径：机扫未执行 ≠ ERROR=0——阻断放行停线交人工，诊断保留
  const gate = async () => ({ pass: false, exitCode: 1, output: "机扫未执行", findings: [{ file: "方案附表", where: "全文", category: "机扫未执行", match: "", context: "找不到解释器" }] });
  const f = fixture(t, { gate });
  await assert.rejects(f.run(), /人读机扫未通过/, "机扫未执行即阻断");
  assert.equal(f.hrcCalls().length, 0, "不派返工");
  assert.ok(readFileSync(join(f.root, FINDINGS), "utf-8").includes("机扫未执行"), "诊断列入未过项");
});

test("返工中途进程退出：重跑接着返工，不被旧任务卡住", async (t) => {
  const f = fixture(t, { crashFirstFix: true });
  await assert.rejects(f.run(), /进程中途退出/);
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  assert.ok((await s2HumanReadableGate(f.root, f.runDir)).pass);
});

test("返工中途进程退出：重跑先停住旧会话再作废，之后才派新返工", async (t) => {
  const f = fixture(t, { crashFirstFix: true });
  await assert.rejects(f.run(), /进程中途退出/);
  const orphan = f.hrcCalls()[0].requestId;
  f.events.length = 0;
  await f.run();
  const at = f.events.findIndex((e) => e.kind === "abandon" && e.rid === orphan);
  assert.ok(at >= 0, "残留任务须先停住旧会话");
  assert.equal(f.events[at].hasRun, true, "须在打开运行库之后停（续跑的旧会话此时才可见）");
  assert.equal(f.events[at].status, "running", "停住之前不先作废");
  assert.ok(f.events.findIndex((e) => e.kind === "dispatch") > at, "新派发在停住旧会话之后");
  assert.equal(getJob(f.runDir, orphan).status, "failed");
});

test("旧会话停不住：不作废、不派新返工", async (t) => {
  let fail = false;
  const f = fixture(t, { crashFirstFix: true, abandon: () => { if (fail) throw new Error("旧会话停不住"); return "idle"; } });
  await assert.rejects(f.run(), /进程中途退出/);
  const orphan = f.hrcCalls()[0].requestId;
  fail = true;
  const before = f.calls.length;
  await assert.rejects(f.run(), /旧会话停不住/);
  assert.equal(f.calls.length, before, "停不住时不派新任务");
  assert.equal(getJob(f.runDir, orphan).status, "running", "停不住时账上保持原状");
});

test("测试运行的整段授权不算人已看过：新稿照扫照改", async (t) => {
  const f = fixture(t);
  syntheticAuthorize(f.runDir, { scope: ["G1"], approver: "op", text: "测试运行" }); // R1：合成可信 blanket
  await f.run();
  assert.equal(f.hrcCalls().length, 1);
  assert.ok((await s2HumanReadableGate(f.root, f.runDir)).pass);
});

test("G1 返工中途进程退出：重跑不被残留任务卡住，返工照常完成", async (t) => {
  const f = fixture(t, { first: CLEAN, crashFirstRevise: true });
  await f.run();
  mkdirSync(join(f.root, "反馈"), { recursive: true });
  writeFileSync(join(f.root, "反馈", "S2.md"), "请补充抽样口径。\n", "utf-8");
  await assert.rejects(f.run(), /进程中途退出/);
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  assert.ok((await s2HumanReadableGate(f.root, f.runDir)).pass);
});

test("返工轮次按内容版本独立预算：新版另起三轮，不沿用旧版轮次", async (t) => {
  // A3 口径下逐版阻断：每版内容最多 3 轮返工后阻断；新输入（user-note）= 新方案版本 = 另起 3 轮预算
  const f = fixture(t, { fix: DIRTY, revised: DIRTY });
  await assert.rejects(f.run(), /人读机扫未通过/);
  assert.equal(f.hrcCalls().length, 3, "首版 3 轮预算用尽即阻断");
  await assert.rejects(f.run(["--user-note", "补充：本期新增两份结算单"]), /人读机扫未通过/);
  assert.equal(f.hrcCalls().length, 6, "新版另起 3 轮（不沿用旧版轮次）");
});
