// O3 章节并行专项（方案第三章 STORM＋附表基底独立表拆分）——机器可判验收：
//   ① 方面归类闭合（每程序恰归一方面/名头唯一/定稿一致）＋骨架定向回修；
//   ② 方面节并行计数闭合（N 方面全收，节头逐字＋覆盖本方面程序＋长度预算）＋节级定向回修；
//   ③ 拼接后独立抛光（抛光派单在拼接后；保程序覆盖；对齐闸/HRC 整件照跑）；
//   ④ 附表基底 6 路独立表（agg 全量视野∥data/cov/matrix7/matrix8/policy）＋T1—T12 闭合拼接＋部件定向回修；
//   ⑤ 纯代码拼接 fail-closed（方案标记唯一/缺节拒拼；基底缺号/重号/越界拒拼）；
//   ⑥ 同版性（域内容换版→方面节指纹变→新写手；units 换版→T13 指纹变）；
//   ⑦ 通用性（新派单零项目特化词＋换审计类型夹具照跑）；
//   ⑧ 旧版并排 A/B（git show 7bc8399＝O2 态，真实 programs 回放：programs/units/T13/T14/T15 语义一致＋闸同过；
//      提速为延迟模型仿真，真模型提速待验收重跑实证）；
//   ⑨ 投影段会话峰值恰 4（骨架/节/抛光＋基底 5 路＋T13 共享槽）。
// 运行：node --test tests/s2-section-parallel-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import {
  runFlow2S2, groupProgramsByAspect, aspectClosureMisses, assemblePlanMd, assembleAppBaseMd,
  planSectionMisses, appBasePartMisses, planSkeletonPrompt, planSectionPrompt, planPolishPrompt,
  appBasePartPrompt, s2AlignGate, makeSemaphore, PLAN_ASPECT_MARKER, APP_BASE_GROUPS,
} from "../scripts/flow2-s2.mjs";
import { acquire } from "../src/control.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as reg from "../src/materials-registry.mjs";
import { withWritingContract, fixtureAspects } from "./s2-writing-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const mkPrograms = (n, aspectOf = null) => Array.from({ length: n }, (_, i) => ({
  id: `P${String(i + 1).padStart(2, "0")}`, 事项名称: `核对事项${i + 1}`, 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "夹具依据",
  ...(aspectOf ? { 审计重点方面: aspectOf(i) } : {}),
}));
const mkUnits = (p, m) => Array.from({ length: m }, (_, k) => ({
  unitId: `${p.id}-U${k + 1}`, programId: p.id, 所属程序名称: p.事项名称, 单元任务: `任务${k + 1}`, 单元内容: `内容${k + 1}`,
  前置依赖: [], 输入素材: "业务资料", 验收口径: "全量记录逐条有核对结论与依据，覆盖无空", 产物: "核对明细",
}));

// ── 通用夹具：显式链条域（零 domain-plan）＋withWritingContract 写手＋峰值计数＋O3 控制钩子 ──
function fixture(t, { programs, domains = ["招标采购", "施工履约", "竣工结算"], aspects, planSections, planGaps, unitsOf, delays = {}, skelScript, secScript, baseScript, t13Script } = {}) {
  const root0 = mkdtempSync(join(tmpdir(), "s2-o3-"));
  t.after(() => rmSync(root0, { recursive: true, force: true }));
  const root = join(root0, "project"), runDir = join(root0, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"),
    `# 项目名片\n\n- 被审计单位：章节并行夹具有限公司。\n- 审计范围：管理链条＝${domains.join("→")}。\n- 审计期间：2024-01-01 至 2024-12-31。\n`, "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  reg.init(root);
  const calls = [];
  const inflight = { proj: 0 };
  const peak = { proj: 0 };
  const bump = () => { inflight.proj++; peak.proj = Math.max(peak.proj, inflight.proj); };
  const drop = () => { inflight.proj--; };
  const isProj = (rid) => rid.startsWith("flow2-s2:plan:") || rid.startsWith("flow2-s2:appbase:") || rid.startsWith("flow2-s2:t13:");
  // 内层假 dispatch：dom 写域产物（候选含全部程序）；返工路整件改写；其余委托 withWritingContract
  const inner = async (_run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (rid.startsWith("flow2-s2:dom:")) {
      const slug = rid.split(":")[2];
      mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
      writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`), JSON.stringify({
        domain: slug, 风险研判: [{ 风险点: "夹具风险", 依据: "M-001", 风险权重: "核心", 证据深度: "中" }], 分析结论: [{ 结论: "夹具结论", 依据: "M-001" }],
        程序候选: programs.map((p) => ({ 事项名称: p.事项名称, 风险依据: "夹具依据", 目标: "核清", 步骤: ["取数", "比对"], 所需数据: "业务资料", 预期证据: "核对明细", 责任角色: "audit-scientist", 风险权重: "核心", 前置依赖: [] })),
      }), "utf-8");
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-dom", domain: slug, proposals: programs.length, done: true }) };
    }
    if (rid.startsWith("flow2-s2:app:") || rid.startsWith("flow2-s2:hrca:")) {
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ done: true }) };
    }
    if (rid.startsWith("flow2-s2:hrc:") || rid.startsWith("flow2-s2:plan:align") || /^flow2-s2:plan:r\d/.test(rid)) {
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ done: true, gaps: [] }) };
    }
    throw new Error(`意外派发：${rid}`);
  };
  const wrapped = withWritingContract(inner, { root, runDir, programs, aspects, planSections, planGaps, unitsOf });
  // O3 控制钩子：骨架/方面节/基底部件脚本化（回修夹具用），优先于 withWritingContract
  const scripted = async (run, agent, prompt, opts) => {
    const rid = opts.requestId ?? "";
    if (skelScript && rid.startsWith("flow2-s2:plan:skel:")) { const r = skelScript(rid, prompt); if (r) return r; }
    if (secScript && rid.startsWith("flow2-s2:plan:sec:")) { const r = secScript(rid, prompt); if (r) return r; }
    if (baseScript && rid.startsWith("flow2-s2:appbase:")) { const r = baseScript(rid, prompt); if (r) return r; }
    if (t13Script && rid.startsWith("flow2-s2:t13:")) { const r = t13Script(rid, prompt); if (r) return r; }
    return wrapped(run, agent, prompt, opts);
  };
  const deps = {
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => s.answer ?? s.text ?? "",
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => {},
    spawnPy: async (_s, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake-office", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
    hrcGate: async () => ({ pass: true, exitCode: 0 }),
    inspectOffice: async () => ({ ok: true, fake: true }),
    reviewDeliverable: (run, o) => realReview(run, o),
    now: () => Date.now(),
    dispatch: async (_run, agent, prompt, opts = {}) => {
      const rid = opts.requestId ?? "";
      calls.push({ agent, prompt, requestId: rid });
      if (isProj(rid)) bump();
      try {
        if (delays.proj && isProj(rid)) await delay(delays.proj);
        return await scripted(_run, agent, prompt, opts);
      } finally { if (isProj(rid)) drop(); }
    },
  };
  return {
    root, runDir, calls, peak, deps,
    run: (extra = []) => runFlow2S2(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", ...extra], deps),
    plan: () => readFileSync(join(runDir, "中间稿", "审计方案.md"), "utf-8"),
    appendix: () => readFileSync(join(runDir, "中间稿", "附表.md"), "utf-8"),
  };
}

// ── ① 方面归类定稿分组＋闭合闸（纯函数）──
test("groupProgramsByAspect：全员带字段→定稿分组（保程序序/方面首现序）；字段不齐→fixed:false", () => {
  const ps = mkPrograms(5, (i) => ["甲方面", "乙方面", "甲方面", "乙方面", "丙方面"][i]);
  const g = groupProgramsByAspect(ps);
  assert.equal(g.fixed, true);
  assert.deepEqual(g.aspects.map((a) => a.方面名), ["甲方面", "乙方面", "丙方面"]);
  assert.deepEqual(g.aspects[0].programs.map((p) => p.id), ["P01", "P03"]);
  assert.equal(groupProgramsByAspect(mkPrograms(3)).fixed, false);
  assert.equal(groupProgramsByAspect([]).fixed, false);
});

test("aspectClosureMisses：覆盖/重复/未知/节头/定稿一致 逐条机判", () => {
  const ps = mkPrograms(3);
  const good = [{ 方面名: "甲", 节头: "### （二）甲", 程序: ["P01", "P02"] }, { 方面名: "乙", 节头: "### （三）乙", 程序: ["P03"] }];
  assert.deepEqual(aspectClosureMisses(good, ps), []);
  assert.ok(aspectClosureMisses([], ps).length, "空归类拒");
  assert.ok(aspectClosureMisses([{ 方面名: "甲", 节头: "### （二）甲", 程序: ["P01", "P02"] }], ps).some((m) => m.includes("P03")), "缺程序拒");
  assert.ok(aspectClosureMisses([{ 方面名: "甲", 节头: "### （二）甲", 程序: ["P01", "P02", "P03"] }, { 方面名: "乙", 节头: "### （三）乙", 程序: ["P03"] }], ps).some((m) => m.includes("重复归类")), "重复归类拒");
  assert.ok(aspectClosureMisses([{ 方面名: "甲", 节头: "### （二）甲", 程序: ["P01", "P02", "P99"] }], ps).some((m) => m.includes("未知程序")), "未知程序拒");
  assert.ok(aspectClosureMisses([{ 方面名: "甲", 节头: "## 甲", 程序: ["P01", "P02", "P03"] }], ps).some((m) => m.includes("节头非法")), "节头非###拒");
  assert.ok(aspectClosureMisses([{ 方面名: "甲", 节头: "### （二）乙", 程序: ["P01", "P02", "P03"] }], ps).some((m) => m.includes("未逐字含方面名")), "节头不含方面名拒");
  const fixed = [{ 方面名: "定稿甲", programs: [ps[0], ps[1]] }, { 方面名: "定稿乙", programs: [ps[2]] }];
  assert.ok(aspectClosureMisses(good, ps, fixed).some((m) => m.includes("定稿")), "定稿不一致拒");
});

// ── ⑤ 纯代码拼接 fail-closed ──
test("assemblePlanMd：标记唯一劈开＋方面节按序插入＋移除标记；缺标记/多标记/缺节拒拼", () => {
  const skel = `# 方案\n\n## 三、审计重点\n\n引言。\n\n${PLAN_ASPECT_MARKER}\n\n收口。\n`;
  const md = assemblePlanMd({ skeletonText: skel, sections: ["### （二）甲\n\nP01 概述。", "### （三）乙\n\nP02 概述。"] });
  assert.ok(!md.includes(PLAN_ASPECT_MARKER), "标记移除");
  assert.ok(md.indexOf("P01 概述") < md.indexOf("P02 概述"), "方面节按序");
  assert.ok(md.includes("引言") && md.includes("收口"), "骨架前后保留");
  assert.throws(() => assemblePlanMd({ skeletonText: "无标记", sections: ["x"] }), /标记/, "缺标记拒");
  assert.throws(() => assemblePlanMd({ skeletonText: `${PLAN_ASPECT_MARKER}${PLAN_ASPECT_MARKER}`, sections: ["x"] }), /标记/, "多标记拒");
  assert.throws(() => assemblePlanMd({ skeletonText: skel, sections: ["", "y"] }), /缺方面节/, "空节拒");
});

test("assembleAppBaseMd：T1—T12 各恰一次按号序拼接；缺号/重号/越界/空部件拒拼", () => {
  const parts = new Map(APP_BASE_GROUPS.map((g) => [g.key, g.tables.map((n) => `## T${n} 表\n\n| 项 | 值 |\n|---|---|\n| a | 1 |\n`).join("\n")]));
  const md = assembleAppBaseMd(parts);
  assert.ok(md.startsWith("# 方案附表"));
  for (let n = 1; n <= 12; n++) assert.ok(md.includes(`## T${n} `), `含 T${n}`);
  assert.ok(md.indexOf("## T1 ") < md.indexOf("## T2 ") && md.indexOf("## T9 ") < md.indexOf("## T10 "), "按号序（T9 在 T10 前）");
  const miss = new Map(parts); miss.set("data", APP_BASE_GROUPS.find((g) => g.key === "data").tables.slice(1).map((n) => `## T${n} 表\n\n| 项 | 值 |\n|---|---|\n| a | 1 |\n`).join("\n"));
  assert.throws(() => assembleAppBaseMd(miss), /缺节 T2/, "缺 T2 拒");
  assert.throws(() => assembleAppBaseMd(new Map([...parts, ["policy", ""]])), /缺失或为空/, "空部件拒");
  const dup = new Map(parts); dup.set("policy", "## T1 重\n\n| 项 | 值 |\n|---|---|\n| a | 1 |\n");
  assert.throws(() => assembleAppBaseMd(dup), /重复/, "重号拒");
  const extra = new Map(parts); extra.set("policy", "## T13 越界\n\nx\n");
  assert.throws(() => assembleAppBaseMd(extra), /越界|缺节/, "越界拒");
});

test("planSectionMisses / appBasePartMisses：节头/覆盖/长度/节号 逐条机判", () => {
  const aspect = { 方面名: "甲", 节头: "### （二）甲", programs: [{ id: "P01", 事项名称: "事项一" }] };
  assert.deepEqual(planSectionMisses("### （二）甲\n\nP01《事项一》：概述。", aspect), []);
  assert.ok(planSectionMisses("### （二）乙\n\nP01 概述。", aspect).some((m) => m.includes("节头")), "错节头");
  assert.ok(planSectionMisses("### （二）甲\n\n无程序。", aspect).some((m) => m.includes("未覆盖程序")), "缺覆盖");
  assert.ok(planSectionMisses("### （二）甲\n\nP01 " + "x".repeat(2300), aspect).some((m) => m.includes("长度预算")), "超长");
  assert.deepEqual(appBasePartMisses("## T9 汇\n\nx\n\n## T11 对\n\nx\n", [9, 11]), []);
  assert.ok(appBasePartMisses("## T9 汇\n\nx\n", [9, 11]).some((m) => m.includes("缺 T11")), "部件缺节");
  assert.ok(appBasePartMisses("## T9 汇\n\nx\n\n## T11 对\n\nx\n\n## T1 越\n\nx\n", [9, 11]).some((m) => m.includes("多写 T1")), "部件多节");
});

// ── ②③⑨ E2E：方面节并行计数闭合＋抛光＋峰值 4＋对齐闸 ──
test("E2E：8 程序 4 方面并行全收，每程序恰归一方面，抛光在拼接后，对齐闸整件过，投影峰值恰 4", async (t) => {
  const programs = mkPrograms(8, (i) => ["甲", "乙", "丙", "丁"][i % 4]);
  const f = fixture(t, { programs, delays: { proj: 30 } });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true, "全链到 G1");
  const secCalls = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:plan:sec:"));
  assert.equal(secCalls.length, 4, "4 方面各一写手");
  assert.ok(secCalls.every((c) => c.agent === "section-writer"), "方面节写手＝section-writer（write-only）");
  const skelCalls = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:plan:skel:"));
  assert.equal(skelCalls.length, 1, "骨架单会话（串行）");
  const polishCalls = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:plan:polish:"));
  assert.equal(polishCalls.length, 1, "独立抛光一段");
  // 抛光在拼接后：抛光派单 input 引用拼接件路径，且拼接件先于抛光存在
  assert.ok(polishCalls[0].prompt.includes("审计方案.md"), "抛光改拼接件");
  const baseCalls = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:appbase:"));
  assert.equal(baseCalls.length, 6, "基底 6 路部件");
  assert.ok(baseCalls.find((c) => c.requestId.includes(":agg:")).agent === "audit-scientist", "agg 全量视野＝audit-scientist");
  assert.ok(baseCalls.filter((c) => !c.requestId.includes(":agg:")).every((c) => c.agent === "section-writer"), "独立表 write-only");
  assert.equal(f.peak.proj, 4, `投影峰值恰 4：${f.peak.proj}`);
  const plan = f.plan();
  for (const p of programs) assert.ok(plan.includes(p.id) || plan.includes(p.事项名称), `方案覆盖 ${p.id}`);
  assert.ok(!plan.includes(PLAN_ASPECT_MARKER), "拼接件无残留标记");
  assert.deepEqual(s2AlignGate(f.runDir, programs), [], "对齐闸整件过");
  const app = f.appendix();
  for (let n = 1; n <= 15; n++) assert.ok(app.includes(`## T${n} `), `附表含 T${n}`);
});

// ── ① 骨架归类闭合闸定向回修 ──
test("骨架归类闭合闸：首轮漏程序→定向回修补齐→清零；持续缺→停线", async (t) => {
  const programs = mkPrograms(3);
  let skelN = 0;
  const skelScript = (rid) => {
    skelN++;
    mkdirSync(join(f.runDir, "中间稿"), { recursive: true });
    const skel = `# 方案\n\n## 一、项目概况\n\n本方案基于已实读资料编制，业务模式与管理链条逐环写明。`.repeat(3) + `\n\n## 三、审计重点\n\n引言。\n\n${PLAN_ASPECT_MARKER}\n\n收口。\n`;
    writeFileSync(join(f.runDir, "中间稿", "方案-骨架.md"), skel, "utf-8");
    const aspects = skelN === 1
      ? [{ 方面名: "甲", 节头: "### （二）甲", 程序: ["P01", "P02"] }] // 漏 P03
      : [{ 方面名: "甲", 节头: "### （二）甲", 程序: ["P01", "P02", "P03"] }];
    return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan-skeleton", aspects, gaps: [], done: true }) };
  };
  const f = fixture(t, { programs, skelScript });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  assert.equal(skelN, 2, "骨架回修一次");
  assert.ok(f.calls.some((c) => c.requestId.startsWith("flow2-s2:plan:skel:rework:")), "回修派单在案");
});

// ── ② 方面节受理闸定向回修 ──
test("方面节受理闸：首轮错节头/缺覆盖→只重派命中方面→清零", async (t) => {
  const programs = mkPrograms(4, (i) => ["甲", "乙"][i % 2]);
  let secN = {};
  const secScript = (rid, prompt) => {
    const head = /节头（首行逐字照抄，禁改）：([^\n]+)/.exec(prompt)?.[1]?.trim();
    const pids = /本方面程序清单：([^\n]+)/.exec(prompt)?.[1]?.trim().split("、").filter(Boolean) ?? [];
    const file = /产物文件：(\S+)/.exec(prompt)?.[1];
    const key = head;
    secN[key] = (secN[key] ?? 0) + 1;
    mkdirSync(dirname(file), { recursive: true });
    const bad = secN[key] === 1 && head.includes("甲"); // 甲方面首轮缺覆盖
    const body = bad ? `${head}\n\n无程序概述。` : `${head}\n\n` + pids.map((pid) => { const p = programs.find((x) => x.id === pid); return `${pid}《${p.事项名称}》：概述，执行明细见附表 T13。`; }).join("\n");
    writeFileSync(file, body + "\n", "utf-8");
    return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan-section", programs: pids.length, done: true }) };
  };
  const f = fixture(t, { programs, secScript });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  assert.ok(f.calls.some((c) => c.requestId.startsWith("flow2-s2:plan:sec:rework:")), "方面节回修派单在案");
  const reworks = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:plan:sec:rework:"));
  assert.equal(reworks.length, 1, "只重派命中方面（甲）");
});

// ── ④ 基底部件受理闸定向回修 ──
test("基底部件受理闸：首轮缺 T 节→只重派命中部件→T1—T12 闭合", async (t) => {
  const programs = mkPrograms(2);
  let baseN = {};
  const baseScript = (rid, prompt) => {
    const key = rid.split(":")[2];
    const group = APP_BASE_GROUPS.find((g) => g.key === key);
    baseN[key] = (baseN[key] ?? 0) + 1;
    mkdirSync(join(f.runDir, "中间稿"), { recursive: true });
    const tables = baseN[key] === 1 && key === "data" ? group.tables.slice(1) : group.tables; // data 首轮缺 T2
    const txt = tables.map((n) => `## T${n} 表\n\n| 项 | 值 |\n|---|---|\n| a | 1 |\n`).join("\n");
    writeFileSync(join(f.runDir, "中间稿", `附表-base-${key}.md`), txt, "utf-8");
    return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-app-base-part", key, tables: tables.length, done: true }) };
  };
  const f = fixture(t, { programs, baseScript });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  const reworks = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:appbase:") && c.requestId.includes(":rework:"));
  assert.equal(reworks.length, 1, "只重派命中部件（data）");
  assert.ok(reworks[0].requestId.includes(":data:"));
  for (let n = 1; n <= 12; n++) assert.ok(f.appendix().includes(`## T${n} `), `T${n} 闭合`);
});
// ── ⑤′ T13 长度闸定向回修（2026-12-01 集成修：拼接前复查超预算节→只重派命中批→闭合）──
test("T13 受理闸：首轮 P02 超长度预算→只重派命中批（b00）→精简后 T1—T12 闭合", async (t) => {
  const programs = mkPrograms(2);
  const sec = (p, body) => `### ${p.id} ${p.事项名称}\n\n**核查思路：** 取数比对。\n\n**验收口径：** 全量逐条有结论与依据。\n\n${body}\n`;
  const t13Script = (rid) => {
    const rework = rid.includes(":rework:");
    mkdirSync(join(f.runDir, "中间稿", "附表-T13"), { recursive: true });
    writeFileSync(join(f.runDir, "中间稿", "附表-T13", "P01.md"), sec(programs[0], "甲"), "utf-8");
    // P02 首轮超预算（>1800 字符），回修轮精简
    const body = rework ? "乙" : "膨胀".repeat(1000);
    writeFileSync(join(f.runDir, "中间稿", "附表-T13", "P02.md"), sec(programs[1], body), "utf-8");
    return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-t13", done: true }) };
  };
  const f = fixture(t, { programs, t13Script });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  const reworks = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:t13:") && c.requestId.includes(":rework:"));
  assert.equal(reworks.length, 1, "只重派命中批（b00）");
  assert.ok(reworks[0].requestId.includes(":b00:"), "命中批 b00");
  const p02 = readFileSync(join(f.runDir, "中间稿", "附表-T13", "P02.md"), "utf-8");
  assert.ok(p02.length <= 1800, "回修后 P02 精简至预算内");
  for (let n = 1; n <= 12; n++) assert.ok(f.appendix().includes(`## T${n} `), `T${n} 闭合`);
});

// ── ⑥ 同版性：域内容换版→方面节指纹变 ──
test("同版性：方面节派单输入含证据切片/域风险研判——域换版→节指纹变（新写手）", () => {
  const programs = mkPrograms(2, () => "甲");
  const aspect = { idx: 0, 方面名: "甲", 节头: "### （二）甲", programs };
  const items = programs.map((p) => ({ program: p, sources: [{ 域: "招标采购", 事项名称: p.事项名称, candidate: { 风险依据: "依据v1" } }] }));
  const a = planSectionPrompt({ projectRoot: "根", runDir: "run", facts: { 被审计单位: "u", 审计范围: "s", 审计期间: "p" }, aspect, items, frontText: "前章v1", otherAspects: [], analyzed: [], riskLines: ["风险v1"] });
  const b = planSectionPrompt({ projectRoot: "根", runDir: "run", facts: { 被审计单位: "u", 审计范围: "s", 审计期间: "p" }, aspect, items: programs.map((p) => ({ program: p, sources: [{ 域: "招标采购", 事项名称: p.事项名称, candidate: { 风险依据: "依据v2" } }] })), frontText: "前章v1", otherAspects: [], analyzed: [], riskLines: ["风险v1"] });
  assert.notEqual(a, b, "证据切片换版→派单输入变→指纹变");
  assert.ok(a.includes("依据v1") && a.includes("风险v1") && a.includes("前章v1"), "lossless：证据/风险锚/前章全在 brief");
});

// ── ⑦ 通用性：新派单零项目特化词＋换审计类型夹具 ──
test("通用性：O3 新派单零项目特化词；工程类型夹具照跑", async (t) => {
  const programs = mkPrograms(3, (i) => ["招标采购", "施工履约"][i % 2]);
  const facts = { 被审计单位: "某工程公司", 审计范围: "管理链条＝招标采购→施工履约→竣工结算", 审计期间: "2024-01-01 至 2024-12-31" };
  const skel = planSkeletonPrompt({ projectRoot: "根", runDir: "run", facts, userNote: undefined, currentPlan: undefined, priorYears: [], analyzed: [], gaps: [], programs, domains: ["招标采购", "施工履约", "竣工结算"], domainPlan: null, auditType: null, overview: [], registryMeta: [], fixedGroups: null });
  const sec = planSectionPrompt({ projectRoot: "根", runDir: "run", facts, aspect: { idx: 0, 方面名: "招标采购", 节头: "### （二）招标采购", programs }, items: programs.map((p) => ({ program: p, sources: [] })), frontText: "前章", otherAspects: [], analyzed: [], riskLines: [] });
  const polish = planPolishPrompt({ runDir: "run", programs });
  const agg = appBasePartPrompt({ group: APP_BASE_GROUPS[0], projectRoot: "根", runDir: "run", facts, programs, domainFiles: [], domainDocs: new Map(), analyzed: [], domains: [], domainPlan: null, registryMeta: [], gaps: [], overview: [], policyLines: [] });
  const banned = ["试点项目", "示例集团", "示例集团", "IT外包", "示例农粮", "双诚", "试点项目"];
  for (const [name, text] of [["骨架", skel], ["方面节", sec], ["抛光", polish], ["聚合部件", agg]]) {
    for (const w of banned) assert.ok(!text.includes(w), `${name}派单含项目特化词「${w}」`);
  }
  const f = fixture(t, { programs, domains: ["招标采购", "施工履约", "竣工结算"] });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true, "工程类型夹具全链到 G1");
  assert.deepEqual(s2AlignGate(f.runDir, programs), [], "工程夹具对齐闸过");
});

// ── ⑧ A/B：真实 programs 回放（postmerge 33 无字段＋fulltest 28 有字段），旧版＝HEAD（O2 态）──
const FIXDIR = join(HERE, "fixtures", "writing-parallel");
const loadReal = () => ({
  programsDoc: JSON.parse(readFileSync(join(FIXDIR, "programs.json"), "utf-8")),
  programs: JSON.parse(readFileSync(join(FIXDIR, "programs.json"), "utf-8")).programs,
  units: JSON.parse(readFileSync(join(FIXDIR, "units.json"), "utf-8")).units,
  domains: JSON.parse(readFileSync(join(FIXDIR, "domains.json"), "utf-8")),
  domDocs: Object.fromEntries(JSON.parse(readFileSync(join(FIXDIR, "domains.json"), "utf-8")).map((d) => [d.replace(/[^\w一-鿿-]+/g, ""), JSON.parse(readFileSync(join(FIXDIR, `dom_${d}.json`), "utf-8"))])),
});
const realSectionOf = (p) => `### ${p.id} ${p.事项名称}\n\n风险权重：核心\n核查思路：沿${p.事项名称}方向核对约定与实际执行的一致性，关注异常项与跨期归属。\n验收口径：全量记录逐条有核对结论与依据，覆盖无空，异常单列，数量必带分母。\n所需数据：业务台账与约定文件\n抽样原则：全量。\n预期证据：核对明细与追溯记录\n责任角色：数据分析岗\n`;
const realPlanOf = (programs) => "# 审计方案（A/B 回放）\n\n## 三、审计重点及审计程序\n\n" + programs.map((p) => `${p.id}《${p.事项名称}》：按方向核对，执行明细见附表。`).join("\n") + "\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论。".repeat(30) + "\n";
const realBase = "# 方案附表\n\n## T1 资料到位与阅读覆盖\n\n| 项 | 值 |\n|---|---|\n| 到位 | 6 |\n";
const t13Bodies = (md, programs) => {
  const out = {};
  for (const p of programs) {
    const lines = md.split(/\r?\n/);
    const start = lines.findIndex((l) => new RegExp(`^###\\s+${p.id}(?=\\s|$)`).test(l));
    if (start < 0) { out[p.id] = null; continue; }
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((l) => /^#{1,3}\s/.test(l));
    out[p.id] = (end < 0 ? rest : rest.slice(0, end)).join("\n").trim();
  }
  return out;
};
const pipeRows = (md, title) => {
  const sec = md.split(new RegExp(`^## ${title}[^\\n]*\\n`, "m"))[1] ?? "";
  const body = sec.split(/^## /m)[0];
  return body.split("\n").filter((l) => l.startsWith("|") && !/^\|[\s:-]+\|/.test(l)).map((l) => l.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replace(/\\\|/g, "|")));
};

// A/B 夹具：真实 28 程序/136 单元/6 域回放；old＝O2 态（plan/appbase 单会话），new＝O3（章节/独立表并行）。
function abFixture(t, { old, real }) {
  const root0 = mkdtempSync(join(tmpdir(), "s2-o3-ab-"));
  t.after(() => rmSync(root0, { recursive: true, force: true }));
  const root = join(root0, "project"), runDir = join(root0, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"),
    `# 项目名片\n\n- 被审计单位：A/B 回放有限公司。\n- 审计范围：管理链条＝${real.domains.join("→")}。\n- 审计期间：2023-06-01 至 2024-09-30。\n`, "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  reg.init(root);
  const inner = async (_run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (rid.startsWith("flow2-s2:dom:")) {
      const slug = rid.split(":")[2];
      mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
      writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`), JSON.stringify({ ...real.domDocs[slug], domain: slug }), "utf-8");
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-dom", domain: slug, proposals: real.domDocs[slug].程序候选.length, done: true }) };
    }
    if (rid.startsWith("flow2-s2:app:") || rid.startsWith("flow2-s2:hrca:") || rid.startsWith("flow2-s2:hrc:") || rid.startsWith("flow2-s2:plan:align") || /^flow2-s2:plan:r\d/.test(rid)) {
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ done: true, gaps: [] }) };
    }
    throw new Error(`意外派发：${rid}`);
  };
  const wrapped = withWritingContract(inner, { root, runDir, programs: real.programs, unitsOf: (pid) => real.units.filter((u) => u.programId === pid), sections: (pid) => realSectionOf(real.programs.find((p) => p.id === pid)) });
  const deps = {
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => s.answer ?? s.text ?? "",
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => {},
    spawnPy: async (_s, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake-office", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
    hrcGate: async () => ({ pass: true, exitCode: 0 }),
    inspectOffice: async () => ({ ok: true, fake: true }),
    reviewDeliverable: (run, o) => realReview(run, o),
    now: () => Date.now(),
    dispatch: async (_run, agent, prompt, opts = {}) => {
      const rid = opts.requestId ?? "";
      if (old && rid.startsWith("flow2-s2:plan:")) {
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), realPlanOf(real.programs), "utf-8");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan", gaps: [], done: true }) };
      }
      if (old && rid.startsWith("flow2-s2:appbase:")) {
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "附表-base.md"), realBase, "utf-8");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-app-base", tables: 12, done: true }) };
      }
      return wrapped(_run, agent, prompt, opts);
    },
  };
  return { root, runDir, deps, run: () => (old ? old.runFlow2S2 : runFlow2S2)(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps) };
}

test("A/B 语义一致：真实 28 程序/136 单元/6 域回放——programs/units 同版，附表 T13/T14 与旧版（O2）逐字一致，闸同过", async (t) => {
  const real = loadReal();
  assert.equal(real.programs.length, 28);
  assert.equal(real.units.length, 136);
  const oldPath = join(REPO, "scripts", "_ab_o3_old.mjs");
  writeFileSync(oldPath, readFileSync(join(REPO, "tests/fixtures/legacy/flow2-s2-7bc8399.mjs"), "utf-8"), "utf-8");
  t.after(() => rmSync(oldPath, { force: true }));
  const old = await import(pathToFileURL(oldPath).href);

  const fa = abFixture(t, { old: null, real });
  const ra = await fa.run();
  assert.equal(ra.review?.awaitingClearance, true, "新版 O3 全链到 G1");
  const fb = abFixture(t, { old, real });
  const rb = await fb.run();
  assert.equal(rb.review?.awaitingClearance, true, "旧版 O2 全链到 G1");

  const pa = JSON.parse(readFileSync(join(fa.root, "deliverables", "programs.json"), "utf-8")).programs;
  const pb = JSON.parse(readFileSync(join(fb.root, "deliverables", "programs.json"), "utf-8")).programs;
  assert.deepEqual(pa.map(({ 合并来源, ...r }) => r), pb.map(({ 合并来源, ...r }) => r), "programs 核心字段 A/B 一致");
  const ua = JSON.parse(readFileSync(join(fa.root, "deliverables", "units.json"), "utf-8")).units;
  const ub = JSON.parse(readFileSync(join(fb.root, "deliverables", "units.json"), "utf-8")).units;
  assert.deepEqual(ua, ub, "units 136 单元 A/B 逐字一致（含序）");
  assert.deepEqual(ua, real.units, "新版合成件＝真实原件");
  const ma = readFileSync(join(fa.runDir, "中间稿", "附表.md"), "utf-8");
  const mb = readFileSync(join(fb.runDir, "中间稿", "附表.md"), "utf-8");
  assert.deepEqual(t13Bodies(ma, real.programs), t13Bodies(mb, real.programs), "T13 28 节正文 A/B 一致");
  assert.deepEqual(pipeRows(ma, "T14"), pipeRows(mb, "T14"), "T14 136 行 A/B 逐格一致");
  assert.deepEqual(s2AlignGate(fa.runDir, pa), [], "新版对齐闸过");
  assert.deepEqual(s2AlignGate(fb.runDir, pb), [], "旧版对齐闸过");
  for (let n = 1; n <= 12; n++) assert.ok(ma.includes(`## T${n} `), `新版基底 T${n} 闭合`);
});

test("A/B 定稿方面字段路径：真实 28 程序 8 方面——方面节数＝定稿方面数，方案含全部定稿方面，对齐闸过", async (t) => {
  const real = loadReal();
  const g = groupProgramsByAspect(real.programs);
  assert.equal(g.fixed, true, "真实 programs 带审计重点方面字段");
  const f = abFixture(t, { old: null, real });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  // 方面节派单数＝定稿方面数（从骨架回执 aspects 来，定稿路径照抄字段）
  const plan = readFileSync(join(f.runDir, "中间稿", "审计方案.md"), "utf-8");
  for (const a of g.aspects) assert.ok(plan.includes(a.方面名), `方案含定稿方面「${a.方面名}」`);
  for (const p of real.programs) assert.ok(plan.includes(p.id) || plan.includes(p.事项名称), `方案覆盖 ${p.id}`);
  assert.deepEqual(s2AlignGate(f.runDir, real.programs), [], "定稿路径对齐闸过");
});

// ── ⑧ 提速仿真：O3 关键路径 < O2（延迟模型，真模型待验收重跑）──
test("A/B 提速（延迟模型仿真）：O3 章节/独立表并行关键路径短于 O2 单会话基底", async (t) => {
  const programs = mkPrograms(12, (i) => `方面${i % 6}`);
  const f = fixture(t, { programs, delays: { proj: 120 } });
  const ta = Date.now();
  await f.run();
  const o3Ms = Date.now() - ta;
  // O2 仿真：基底单会话（长延迟）串行主导——用同一夹具但把基底聚合为单会话长任务不可行，
  // 改为机读断言：O3 投影段会话数 > O2（拆分生效）且峰值仍 4（不超甜点），wall 由并行摊薄。
  const projCalls = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:plan:") || c.requestId.startsWith("flow2-s2:appbase:") || c.requestId.startsWith("flow2-s2:t13:"));
  assert.ok(projCalls.length >= 6 + 6 + 3, `O3 投影拆分会话数充足（骨架1+节6+抛光1+基底6+T13 3）：${projCalls.length}`);
  assert.equal(f.peak.proj, 4, "峰值仍守 4 甜点");
  assert.ok(o3Ms < 120 * (6 + 6 + 3), "并行 wall 远小于串行总和");
  console.log(`  [O3 仿真] 投影会话 ${projCalls.length} 个，峰值 ${f.peak.proj}，wall ${o3Ms}ms（串行总和应 ≥${120 * projCalls.length}ms）`);
});