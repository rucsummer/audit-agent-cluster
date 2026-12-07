// P1-c 写作并行专项（lossless brief＋write-only＋原子独立批文件写＋批量粒度＋长度预算；保留并行提速）——机器可判验收：
//   ① 并发单元计数闭合（N 程序×M 单元全收，真 json_write 原子独立批文件并发＋runner 定稿，峰值 4 路）；
//   ② 投影段会话峰值恰 4（plan＋base＋T13 共享槽，守 429 甜点）；
//   ③ 闸拦截夹具（合并来源闸/闭合闸/基准闸/长度预算闸/T13 受理闸/定稿拒重拒空）＋退件按批定向重派；
//   ④ 同版性传播（units 回修换版→T13 派单消费回修后口径；拼接在定稿后）；
//   ⑤ 通用性（新派单/投影零项目特化词＋换审计类型夹具照跑；规则 inline 机制通用）；
//   ⑥ 旧版并排 A/B（git show 8c99157:flow2-s2.mjs 真实产物回放：programs/units/T13/T14 语义一致＋闸同过；
//      提速为延迟模型仿真——recon 实测时耗按比例缩放，真模型提速待验收重跑实证）；
//   ⑦ resume（零模型重派、units 重合成字节稳定、拼接件保返工成果）。
// 运行：node --test tests/s2-writing-parallel-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  runFlow2S2, unitExpandPrompt, appBasePrompt, t13SectionPrompt,
  projectT14Md, projectT15Md, assembleAppendixMd, s2UnitsClosureGate, missProgramId,
  makeSemaphore, s2AlignGate, s2UnitBenchmarkGate, s2UnitLengthGate, batchPrograms,
} from "../scripts/flow2-s2.mjs";
import { makeJsonWriteTool } from "../src/audit-tools.mjs";
import { acquire } from "../src/control.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as reg from "../src/materials-registry.mjs";
import { fixtureAspects } from "./s2-writing-fixture.mjs";
import { PLAN_ASPECT_MARKER, APP_BASE_GROUPS } from "../scripts/flow2-s2.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const FIX = join(HERE, "fixtures", "writing-parallel");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 通用夹具：显式链条域（零 domain-plan 派发）＋真 json_write 独立批文件写手＋峰值计数 ──
const mkPrograms = (n, prefix = "核对事项") => Array.from({ length: n }, (_, i) => ({
  id: `P${String(i + 1).padStart(2, "0")}`, 事项名称: `${prefix}${i + 1}`, 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "夹具依据",
}));
const mkUnits = (p, m, extra = {}) => Array.from({ length: m }, (_, k) => ({
  unitId: `${p.id}-U${k + 1}`, programId: p.id, 所属程序名称: p.事项名称, 单元任务: `任务${k + 1}`, 单元内容: `内容${k + 1}`,
  前置依赖: [], 输入素材: "业务资料", 验收口径: "全量记录逐条有核对结论与依据，覆盖无空", 产物: "核对明细", ...extra,
}));
const sectionOf = (p) => `### ${p.id} ${p.事项名称}\n\n核查思路：按月份方向核对采购订单与入库记录的一致性；验收口径：全量十二个月逐月有核对结论与依据，覆盖无空，异常月份单列。\n`;
const planOf = (programs) => "# 审计方案（并行夹具）\n\n## 三、审计重点及审计程序\n\n" + programs.map((p) => `${p.id}《${p.事项名称}》：按方向核对，执行明细见附表。`).join("\n") + "\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论。".repeat(12) + "\n";
const BASE_MD = "# 方案附表\n\n## T1 资料到位与阅读覆盖\n\n全部资料已到位并实读，覆盖审计期间。\n";
const batchPids = (prompt) => /本批程序清单：([^\n]+)/.exec(prompt)[1].trim().split("、").filter(Boolean);

function fixture(t, {
  programs, domains = ["招标采购", "施工履约", "竣工结算"], unitsOf, sectionsOf, base = BASE_MD,
  mergeSources, delays = {}, receiptLie = false, realAppend = true,
} = {}) {
  const root0 = mkdtempSync(join(tmpdir(), "s2-wp-"));
  t.after(() => rmSync(root0, { recursive: true, force: true }));
  const root = join(root0, "project"), runDir = join(root0, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"),
    `# 项目名片\n\n- 被审计单位：并行夹具有限公司。\n- 审计范围：管理链条＝${domains.join("→")}。\n- 审计期间：2024-01-01 至 2024-12-31。\n`, "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  reg.init(root);
  const calls = [];
  const inflight = { units: 0, t13: 0, proj: 0 };
  const peak = { units: 0, t13: 0, proj: 0 };
  const bump = (k) => { inflight[k]++; peak[k] = Math.max(peak[k], inflight[k]); };
  const drop = (k) => { inflight[k]--; };
  const unitsFor = (pid, rework) => (unitsOf ? unitsOf(pid, { rework }) : mkUnits(programs.find((p) => p.id === pid), 2));
  const jsonWrite = makeJsonWriteTool({ runDir, cwd: root });
  const appendBatch = async (prompt, rework, rid) => {
    // P1-c 批量：落点＝brief「产物文件：<abs>」；真 json_write 工具原子写独立批文件（台账绑定＋schema＋tmp→rename）
    const pids = batchPids(prompt);
    const file = /产物文件：(\S+)/.exec(prompt)[1];
    const byProgram = {};
    const units = [];
    for (const pid of pids) { const us = unitsFor(pid, rework); byProgram[pid] = us.length; units.push(...us); }
    if (realAppend && units.length) {
      const api = { agent: async () => ({ instructions: `[agent: unit-writer | dispatch: ${rid}]` }) };
      const r = await jsonWrite.execute({ content: { units }, arrayKey: "units" }, api, {});
      assert.equal(r.structuredOutput.count, units.length, "json_write 回执条数");
      assert.ok(existsSync(file), "独立批文件已原子落盘");
    } else {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ units }, null, 1), "utf-8"); // 空单元/仿真直写
    }
    if (receiptLie) byProgram[pids[0]] = (byProgram[pids[0]] ?? 0) + 1; // 计数谎报（闭合闸拦截）
    return { total: units.length, byProgram };
  };
  const deps = {
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => s.answer ?? "",
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => {},
    spawnPy: async (_s, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake-office", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
    hrcGate: async () => ({ pass: true, exitCode: 0 }),
    inspectOffice: async () => ({ ok: true, fake: true }),
    reviewDeliverable: (run, o) => realReview(run, o),
    now: () => Date.now(),
    dispatch: async (_run, agent, prompt, { requestId } = {}) => {
      calls.push({ agent, prompt, requestId });
      const rid = requestId;
      if (rid.startsWith("flow2-s2:dom:")) {
        const slug = rid.split(":")[2];
        mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
        writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`), JSON.stringify({
          domain: slug, 风险研判: [{ 风险点: "夹具风险", 依据: "M-001", 风险权重: "核心" }], 分析结论: [],
          程序候选: programs.map((p) => ({ 事项名称: p.事项名称, 风险依据: "夹具依据", 目标: "核清", 步骤: ["取数", "比对"], 所需数据: "业务资料", 预期证据: "核对明细", 责任角色: "audit-scientist", 前置依赖: [] })),
        }), "utf-8");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-dom", domain: slug, proposals: programs.length, done: true }) };
      }
      if (rid.startsWith("flow2-s2:merge:")) {
        const withSrc = programs.map((p) => ({ ...p, 合并来源: mergeSources ? mergeSources(p) : [{ 域: domains[0], 事项名称: p.事项名称 }] }));
        mkdirSync(join(root, "deliverables"), { recursive: true });
        writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, programs: withSrc }), "utf-8");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-merge", programs: withSrc.length, done: true }) };
      }
      if (rid.startsWith("flow2-s2:units:")) {
        const rework = rid.startsWith("flow2-s2:units:rework:");
        bump("units");
        if (delays.units) await delay(delays.units);
        const { total, byProgram } = await appendBatch(prompt, rework, rid);
        drop("units");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-unit-expand", units: total, byProgram, done: true }) };
      }
      if (rid.startsWith("flow2-s2:plan:skel:")) {
        bump("proj");
        if (delays.plan) await delay(delays.plan);
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        const asp = fixtureAspects(programs);
        const skel = `# 审计方案（O3 夹具）\n\n## 一、项目概况与管控现状\n\n本方案基于已实读资料编制，业务模式与管理链条逐环写明。\n\n## 二、业务风险点研判及审计目标\n\n` + "风险研判逐条挂阅读结论，每条附风险权重与所需证据深度。".repeat(6) + `\n\n## 三、审计重点及审计程序\n\n（一）方面划分与依据：按风险权重组织。\n\n${PLAN_ASPECT_MARKER}\n\n（收口）程序总量与执行安排：全部程序见附表 T13。\n\n## 四、审计范围与期间\n\n照项目事实。\n\n## 五、审计人员及计划安排\n\n占位待人填实。\n`;
        writeFileSync(join(runDir, "中间稿", "方案-骨架.md"), skel, "utf-8");
        drop("proj");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan-skeleton", aspects: asp, gaps: [], done: true }) };
      }
      if (rid.startsWith("flow2-s2:plan:sec:")) {
        bump("proj");
        if (delays.plan) await delay(delays.plan);
        const head = /节头（首行逐字照抄，禁改）：([^\n]+)/.exec(prompt)?.[1]?.trim();
        const pids = /本方面程序清单：([^\n]+)/.exec(prompt)?.[1]?.trim().split("、").filter(Boolean) ?? [];
        const file = /产物文件：(\S+)/.exec(prompt)?.[1];
        mkdirSync(join(file, ".."), { recursive: true });
        const body = `${head}\n\n` + pids.map((pid) => { const p = programs.find((x) => x.id === pid); return `${pid}《${p?.事项名称 ?? pid}》：按方向核对，风险依据挂实读结论，执行明细见附表 T13。`; }).join("\n") + "\n";
        writeFileSync(file, body, "utf-8");
        drop("proj");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan-section", programs: pids.length, done: true }) };
      }
      if (rid.startsWith("flow2-s2:plan:polish:")) {
        bump("proj");
        if (delays.plan) await delay(delays.plan);
        drop("proj");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan-polish", done: true }) };
      }
      if (rid.startsWith("flow2-s2:plan:align") || /^flow2-s2:plan:r\d/.test(rid)) { // 方案返工路：整件改写
        bump("proj");
        if (delays.plan) await delay(delays.plan);
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), planOf(programs), "utf-8");
        drop("proj");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan", gaps: [], done: true }) };
      }
      if (rid.startsWith("flow2-s2:appbase:")) {
        bump("proj");
        if (delays.base) await delay(delays.base);
        const key = rid.split(":")[2];
        const group = APP_BASE_GROUPS.find((g) => g.key === key);
        const tables = group ? group.tables : [1];
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        const txt = tables.map((n) => `## T${n} 夹具表\n\n| 栏目 | 内容 |\n|---|---|\n| 夹具 | 覆盖审计期间，数字带分母。 |\n`).join("\n");
        writeFileSync(join(runDir, "中间稿", `附表-base-${key}.md`), txt, "utf-8");
        drop("proj");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-app-base-part", key, tables: tables.length, done: true }) };
      }
      if (rid.startsWith("flow2-s2:t13:")) {
        const pids = batchPids(prompt);
        bump("proj"); bump("t13");
        if (delays.t13) await delay(delays.t13);
        mkdirSync(join(runDir, "中间稿", "附表-T13"), { recursive: true });
        const byProgram = {};
        for (const pid of pids) {
          const p = programs.find((x) => x.id === pid);
          writeFileSync(join(runDir, "中间稿", "附表-T13", `${pid}.md`), sectionsOf ? sectionsOf(pid) : sectionOf(p), "utf-8");
          byProgram[pid] = 1;
        }
        drop("proj"); drop("t13");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-t13", sections: pids.length, byProgram, done: true }) };
      }
      if (rid.startsWith("flow2-s2:app:") || rid.startsWith("flow2-s2:hrca:")) { // 返工路：整件改写
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "附表.md"), BASE_MD + "\n## T13 程序执行明细\n\n" + programs.map(sectionOf).join("\n"), "utf-8");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ done: true }) };
      }
      if (rid.startsWith("flow2-s2:hrc:")) {
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), planOf(programs), "utf-8");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ done: true }) };
      }
      throw new Error(`意外派发：${rid}`);
    },
  };
  return {
    root, runDir, calls, peak, deps,
    run: (extra = []) => runFlow2S2(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", ...extra], deps),
    units: () => JSON.parse(readFileSync(join(root, "deliverables", "units.json"), "utf-8")).units,
    appendix: () => readFileSync(join(runDir, "中间稿", "附表.md"), "utf-8"),
  };
}

// ── ① 并发单元计数闭合（真 json_write 原子独立批文件，批量粒度）──
test("O1：16 程序×3 单元真 json_write 原子独立批文件并发全收（48/48），4 批峰值满 4 路，批文件隔离", async (t) => {
  const programs = mkPrograms(16);
  const f = fixture(t, { programs, unitsOf: (pid) => mkUnits(programs.find((p) => p.id === pid), 3), delays: { units: 15 } });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true, "全链跑到 G1");
  const units = f.units();
  assert.equal(units.length, 48, "N 程序×M 单元全收");
  for (const p of programs) assert.equal(units.filter((u) => u.programId === p.id).length, 3, `${p.id} 3 单元`);
  assert.equal(f.peak.units, 4, `单元展开峰值应满 4：${f.peak.units}`);
  const files = readdirSync(join(f.root, "analysis", "s2-merge-chunks", "units")).filter((n) => n.endsWith(".json"));
  assert.equal(files.length, 4, "每批一个独立文件（16 程序/批 4＝4 批）");
  assert.deepEqual(s2UnitsClosureGate(units, programs), [], "闭合闸零缺项");
  assert.ok(f.calls.filter((c) => c.requestId.startsWith("flow2-s2:units:")).every((c) => c.agent === "unit-writer"), "单元写手＝unit-writer");
});

// ── ② 投影段会话峰值恰 4 ──
test("O2：8 程序投影段 plan＋base＋T13 共享 4 槽——峰值恰 4，T13 批量全收", async (t) => {
  const programs = mkPrograms(8);
  const f = fixture(t, { programs, delays: { plan: 80, base: 60, t13: 20 } });
  await f.run();
  assert.equal(f.peak.proj, 4, `投影段会话峰值应恰 4（429 甜点）：${f.peak.proj}`);
  assert.equal(f.calls.filter((c) => c.requestId.startsWith("flow2-s2:t13:")).length, 2, "T13 批量派发（8 程序/批 4＝2 批）");
  assert.ok(f.calls.filter((c) => c.requestId.startsWith("flow2-s2:t13:")).every((c) => c.agent === "section-writer"), "T13 写手＝section-writer");
  const md = f.appendix();
  for (const p of programs) assert.ok(md.includes(`### ${p.id} ${p.事项名称}`), `拼接件含 ${p.id} 节`);
  assert.ok(md.includes("## T14 执行单元拆分") && md.includes("## T15 审计域划分与依据"), "T14/T15 机械投影在件");
  assert.deepEqual(s2AlignGate(f.runDir, programs), [], "对齐闸整件过");
});

// ── ③ 闸拦截＋退件按批定向重派 ──
test("闭合闸：名称漂移/孤儿/悬空/缺程序 → 只重派命中批，修后清零", async (t) => {
  const programs = mkPrograms(8); // 2 批；缺陷全在批 0（P01-P04），批 1 干净
  const bad = {
    P01: (u) => ({ ...u, 所属程序名称: "漂移名称" }),
    P02: (u) => ({ ...u, programId: "P99" }),
    P03: (u) => ({ ...u, 前置依赖: ["P03-U9"] }),
  };
  const f = fixture(t, {
    programs,
    unitsOf: (pid, { rework }) => {
      if (pid === "P04") return rework ? mkUnits(programs[3], 2) : []; // 缺程序单元（空）
      const us = mkUnits(programs.find((p) => p.id === pid), 2);
      return rework || !bad[pid] ? us : [bad[pid](us[0]), us[1]];
    },
  });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true, "回修后全链到 G1");
  const reworks = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:units:rework:"));
  assert.equal(reworks.length, 1, "只重派命中批（批 0）");
  assert.ok(reworks[0].requestId.includes(":b00:"), "命中批＝b00");
  assert.deepEqual(s2UnitsClosureGate(f.units(), programs), [], "修后闭合闸清零");
  assert.equal(f.units().length, 16);
});

test("闭合闸：写手回执计数谎报 → 计数不闭合拦截", async (t) => {
  const programs = mkPrograms(2);
  const f = fixture(t, { programs, receiptLie: true, unitsOf: (pid) => mkUnits(programs.find((p) => p.id === pid), 2) });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /计数不闭合/.test(e.message));
});

test("基准闸：答案前置命中 → 按批回修清零；持续命中 → 停线交人", async (t) => {
  const programs = mkPrograms(2);
  const answerFirst = { 验收口径: "37 条偏离行须逐条复核，净 +0.67 月" };
  const f = fixture(t, {
    programs,
    unitsOf: (pid, { rework }) => mkUnits(programs.find((p) => p.id === pid), 2, pid === "P01" && !rework ? answerFirst : {}),
  });
  await f.run();
  const reworks = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:units:rework:"));
  assert.equal(reworks.length, 1, "基准闸按批回修");
  assert.deepEqual(s2UnitBenchmarkGate(f.units()), [], "修后基准闸清零");
  const f2 = fixture(t, { programs, unitsOf: (pid) => mkUnits(programs.find((p) => p.id === pid), 2, pid === "P01" ? answerFirst : {}) });
  await assert.rejects(f2.run(), (e) => e.code === "GATE" && /执行单元闸 FAIL/.test(e.message));
});

test("长度预算闸：单元过度生成 → 按批回修；持续超预算 → 停线", async (t) => {
  const programs = mkPrograms(2);
  const bloat = { 单元内容: "冗长论述".repeat(300) }; // >900 字
  const f = fixture(t, {
    programs,
    unitsOf: (pid, { rework }) => mkUnits(programs.find((p) => p.id === pid), 2, pid === "P01" && !rework ? bloat : {}),
  });
  await f.run();
  assert.deepEqual(s2UnitLengthGate(f.units()), [], "修后长度预算闸清零");
  const f2 = fixture(t, { programs, unitsOf: (pid) => mkUnits(programs.find((p) => p.id === pid), 2, pid === "P01" ? bloat : {}) });
  await assert.rejects(f2.run(), (e) => e.code === "GATE" && /执行单元闸 FAIL/.test(e.message));
});

test("合并来源闸：漏登/错登 → 停线（证据切片无依据不派发）", async (t) => {
  const programs = mkPrograms(2);
  const f = fixture(t, { programs, mergeSources: () => [] });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /缺合并来源/.test(e.message));
  const f2 = fixture(t, { programs, mergeSources: (p) => [{ 域: "招标采购", 事项名称: p.事项名称 + "（不存在）" }] });
  await assert.rejects(f2.run(), (e) => e.code === "GATE" && /对不上分域产物/.test(e.message));
});

test("定稿安全网：跨文件重复 unitId 拒收（旧件不动）；全空拒收", async (t) => {
  const programs = mkPrograms(8); // 2 批；批 1 含与批 0 重复的 unitId
  const dup = { unitId: "P01-U1", programId: "P05", 所属程序名称: programs[4].事项名称, 前置依赖: [], 输入素材: "x", 验收口径: "全量覆盖无空", 产物: "y" };
  const f = fixture(t, { programs, unitsOf: (pid) => (pid === "P05" ? [dup] : mkUnits(programs.find((p) => p.id === pid), 1)) });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /单元定稿 FAIL/.test(e.message) && /重复 unitId/.test(e.message));
  const f2 = fixture(t, { programs, unitsOf: () => [] });
  await assert.rejects(f2.run(), (e) => e.code === "GATE" && /单元定稿 FAIL/.test(e.message));
});

test("T13 写手级受理闸：错节头/缺要素/超长 → 具体诊断停线（对齐闸判据前移＋长度预算）", async (t) => {
  const programs = mkPrograms(2);
  const f = fixture(t, { programs, sectionsOf: (pid) => (pid === "P01" ? "### P01 错误名称\n\n核查思路：方向。\n验收口径：全量覆盖无空。\n" : sectionOf(programs[1])) });
  await assert.rejects(f.run(), (e) => /附表 T13 机读闸 FAIL/.test(e.message) && /节头/.test(e.message));
  const f2 = fixture(t, { programs, sectionsOf: (pid) => (pid === "P02" ? `### P02 ${programs[1].事项名称}\n\n只有方向没有契约。\n` : sectionOf(programs[0])) });
  await assert.rejects(f2.run(), (e) => /附表 T13 机读闸 FAIL/.test(e.message) && /核查思路/.test(e.message));
  const f3 = fixture(t, { programs, sectionsOf: (pid) => (pid === "P01" ? sectionOf(programs[0]) + "冗长".repeat(1000) : sectionOf(programs[1])) });
  await assert.rejects(f3.run(), (e) => /附表 T13 机读闸 FAIL/.test(e.message) && /长度预算/.test(e.message));
});

// ── ④ 同版性传播 ──
test("同版性：units 回修换版 → T13 派单消费回修后口径，T14 投影同版", async (t) => {
  const programs = mkPrograms(1);
  const CLEAN = "全量逐条有重算值与差值，异常行单列追溯";
  const f = fixture(t, {
    programs,
    unitsOf: (pid, { rework }) => mkUnits(programs[0], 2, rework ? { 验收口径: CLEAN } : { 验收口径: "37 条偏离行须逐条复核" }),
  });
  await f.run();
  const t13 = f.calls.find((c) => c.requestId.startsWith("flow2-s2:t13:"));
  assert.ok(t13.prompt.includes(CLEAN), "T13 派单含回修后验收口径");
  assert.ok(!t13.prompt.includes("37 条偏离行"), "T13 派单不含回修前答案前置口径");
  assert.ok(f.appendix().includes(CLEAN), "T14 投影同版（回修后）");
  assert.ok(!f.appendix().includes("37 条偏离行"), "拼接件无回修前口径");
});

// ── ⑤ 通用性 ──
test("通用性：新派单/投影零项目特化词；换审计类型（工程）夹具照跑", async (t) => {
  const programs = mkPrograms(2, "工程核查");
  const f = fixture(t, { programs, domains: ["招标采购", "施工履约", "竣工结算"] });
  await f.run();
  const emptyRules = mkdtempSync(join(tmpdir(), "s2-rules-empty-"));
  t.after(() => rmSync(emptyRules, { recursive: true, force: true }));
  const items = [{ program: programs[0], sources: [], benchNotes: [] }];
  const texts = [
    unitExpandPrompt({ projectRoot: "根", facts: {}, items, fileAbs: "文件", rulesDir: emptyRules }),
    appBasePrompt({ projectRoot: "根", runDir: "run", facts: {}, programs, domainFiles: [], analyzed: [] }),
    t13SectionPrompt({ projectRoot: "根", runDir: "run", facts: {}, items: [{ program: programs[0], units: [], sources: [] }], rulesDir: emptyRules }),
    projectT14Md([], programs), projectT15Md(["招标采购"], null),
  ];
  for (const s of texts) assert.ok(!/试点项目|IT外包|保证金|示例集团|示例集团|试点项目|示例农粮/.test(s), "新写作面零项目特化词");
  assert.ok(f.appendix().includes("工程核查1"), "换类型夹具产物照出");
});

// ── 纯函数：投影/拼接/信号量/分批/长度闸 ──
test("T14 投影：行序=程序序→U 数值序（U2 先于 U10），pipe 转义，逐行照录", () => {
  const programs = [{ id: "P01", 事项名称: "甲" }, { id: "P02", 事项名称: "乙" }];
  const u = (pid, n, extra = {}) => ({ unitId: `${pid}-U${n}`, programId: pid, 单元内容: `内容|带竖线\n换行`, 前置依赖: [`${pid}-U1`], 输入素材: "素材", 验收口径: "口径", 产物: "产物", ...extra });
  const units = [u("P02", 10), u("P01", 10), u("P01", 2), u("P02", 2)];
  const md = projectT14Md(units, programs);
  const rows = md.split("\n").filter((l) => l.startsWith("|") && !/^\|---/.test(l)).slice(1);
  assert.deepEqual(rows.map((r) => r.split("|")[1].trim()), ["P01-U2", "P01-U10", "P02-U2", "P02-U10"], "程序序→U 数值序");
  assert.ok(md.includes("内容\\|带竖线 换行"), "竖线转义＋换行压平");
});

test("T15 投影：AI 研判逐字段；显式链条取分域分析结构化字段，不编造", () => {
  const dp = { domains: [{ 域名: "甲域", 覆盖业务环节: "甲环节", 风险权重: "核心", 风险依据: "M-001", 分域理由: "研判理由" }] };
  const md = projectT15Md(["甲域"], dp);
  assert.ok(md.includes("甲环节") && md.includes("核心") && md.includes("M-001") && md.includes("研判理由"));
  const docs = new Map([["乙域", { 风险研判: [{ 依据: "M-002", 风险权重: "辅助" }, { 依据: "M-002", 风险权重: "辅助" }] }]]);
  const md2 = projectT15Md(["乙域"], null, docs);
  assert.ok(md2.includes("M-002") && md2.includes("辅助") && md2.includes("审计范围显式链条（人工指定）"));
  assert.ok(!md2.includes("M-002、M-002"), "依据去重");
});

test("拼接：缺节拒拼（fail-closed）；缺基底拒拼", () => {
  const programs = [{ id: "P01", 事项名称: "甲" }];
  assert.throws(() => assembleAppendixMd({ baseText: BASE_MD, sections: new Map(), programs, units: [], domains: [], domainPlan: null }), /缺程序节 P01/);
  assert.throws(() => assembleAppendixMd({ baseText: "", sections: new Map([["P01", "x"]]), programs, units: [], domains: [], domainPlan: null }), /基底缺失/);
});

test("信号量：FIFO 槽移交，峰值不超 N，异常释放不死锁", async () => {
  const sem = makeSemaphore(2);
  let cur = 0, peak = 0;
  const job = async (ms) => sem.run(async () => { cur++; peak = Math.max(peak, cur); await delay(ms); cur--; });
  await Promise.all([job(20), job(20), job(20), job(20)]);
  assert.equal(peak, 2);
  await assert.rejects(sem.run(async () => { throw new Error("x"); }));
  await sem.run(async () => {});
});

test("分批：保序、每批 ≤size、size≤0 全量一批；长度闸归程序", () => {
  const ps = mkPrograms(10);
  const b = batchPrograms(ps, 4);
  assert.deepEqual(b.map((x) => x.programs.length), [4, 4, 2]);
  assert.deepEqual(b.flatMap((x) => x.programs.map((p) => p.id)), ps.map((p) => p.id), "保序");
  assert.equal(batchPrograms(ps, 0).length, 1, "size≤0 全量一批");
  assert.deepEqual(s2UnitLengthGate(mkUnits(ps[0], 1)), [], "正常单元过长度闸");
  assert.equal(s2UnitLengthGate(mkUnits(ps[0], 1, { 单元内容: "长".repeat(1000) })).length, 1, "超预算报缺");
  assert.equal(missProgramId("P09-U2·验收口径：预填了结果数值"), "P09");
  assert.equal(missProgramId("P09：同一程序内单元折算分母冲突"), "P09");
  assert.equal(missProgramId("P03：无执行单元"), "P03");
  assert.equal(missProgramId("无法归程序的缺项"), null);
});

// ── ⑥ 旧版并排 A/B（真实产物回放）──
const loadReal = () => ({
  programsDoc: JSON.parse(readFileSync(join(FIX, "programs.json"), "utf-8")),
  units: JSON.parse(readFileSync(join(FIX, "units.json"), "utf-8")).units,
  domains: JSON.parse(readFileSync(join(FIX, "domains.json"), "utf-8")),
  domDocs: Object.fromEntries(JSON.parse(readFileSync(join(FIX, "domains.json"), "utf-8")).map((d) => [d, JSON.parse(readFileSync(join(FIX, `dom_${d}.json`), "utf-8"))])),
});
const realSectionOf = (p) => `### ${p.id} ${p.事项名称}\n\n风险权重：核心\n核查思路：沿${p.事项名称}方向核对约定与实际执行的一致性，关注异常项与跨期归属。\n验收口径：全量记录逐条有核对结论与依据，覆盖无空，异常单列，数量必带分母。\n所需数据：业务台账与约定文件\n抽样原则：全量。\n预期证据：核对明细与追溯记录\n责任角色：数据分析岗\n`;
const realPlanOf = (programs) => "# 审计方案（A/B 回放）\n\n## 三、审计重点及审计程序\n\n" + programs.map((p) => `${p.id}《${p.事项名称}》：按方向核对，执行明细见附表。`).join("\n") + "\n\n" + "本方案基于已实读资料编制，风险研判逐条挂阅读结论。".repeat(30) + "\n";
const realBase = "# 方案附表\n\n## T1 资料到位与阅读覆盖\n\n| 项 | 值 |\n|---|---|\n| 到位 | 6 |\n";
const oldT14 = (units, programs) => {
  const cell = (s) => String(s ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
  const lines = ["| 单元号 | 所属程序 | 单元内容 | 前置依赖 | 所需素材 | 验收口径 | 产物 |", "|---|---|---|---|---|---|---|"];
  for (const p of programs) for (const u of units.filter((x) => x.programId === p.id))
    lines.push(`| ${cell(u.unitId)} | ${cell(u.programId)} | ${cell(u.单元内容)} | ${cell((u.前置依赖 ?? []).join("、"))} | ${cell(u.输入素材)} | ${cell(u.验收口径)} | ${cell(u.产物)} |`);
  return lines.join("\n");
};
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

function abFixture(t, { old, real, delays = {} }) {
  const root0 = mkdtempSync(join(tmpdir(), "s2-ab-"));
  t.after(() => rmSync(root0, { recursive: true, force: true }));
  const root = join(root0, "project"), runDir = join(root0, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"),
    `# 项目名片\n\n- 被审计单位：A/B 回放有限公司。\n- 审计范围：管理链条＝${real.domains.join("→")}。\n- 审计期间：2023-06-01 至 2024-09-30。\n`, "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  reg.init(root);
  const programs = real.programsDoc.programs;
  const calls = [];
  const deps = {
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => s.answer ?? "",
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => {},
    spawnPy: async (_s, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake-office", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
    hrcGate: async () => ({ pass: true, exitCode: 0 }),
    inspectOffice: async () => ({ ok: true, fake: true }),
    reviewDeliverable: (run, o) => realReview(run, o),
    now: () => Date.now(),
    dispatch: async (_run, agent, prompt, { requestId } = {}) => {
      calls.push(requestId);
      const rid = requestId;
      const done = (text) => ({ status: "done", conversationId: `c-${rid}`, text: JSON.stringify(text) });
      if (rid.startsWith("flow2-s2:dom:")) {
        const slug = rid.split(":")[2];
        mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
        writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`), JSON.stringify({ ...real.domDocs[slug], domain: slug }), "utf-8");
        return done({ segment: "flow2-s2-dom", domain: slug, proposals: real.domDocs[slug].程序候选.length, done: true });
      }
      if (old && rid.startsWith("flow2-s2:merge:")) {
        if (delays.merge) await delay(delays.merge);
        mkdirSync(join(root, "deliverables"), { recursive: true });
        writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: real.programsDoc.project_meta, programs: programs.map(({ 合并来源, ...rest }) => rest) }), "utf-8");
        writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify({ units: real.units }), "utf-8");
        return done({ segment: "flow2-s2-merge", programs: programs.length, units: real.units.length, done: true });
      }
      if (!old && rid.startsWith("flow2-s2:merge:")) {
        if (delays.skeleton) await delay(delays.skeleton);
        mkdirSync(join(root, "deliverables"), { recursive: true });
        writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify(real.programsDoc), "utf-8");
        return done({ segment: "flow2-s2-merge", programs: programs.length, done: true });
      }
      if (!old && rid.startsWith("flow2-s2:units:")) {
        if (delays.expand) await delay(delays.expand);
        const pids = batchPids(prompt);
        const file = /产物文件：(\S+)/.exec(prompt)[1];
        mkdirSync(dirname(file), { recursive: true });
        const us = real.units.filter((u) => pids.includes(u.programId));
        const byProgram = {};
        for (const pid of pids) byProgram[pid] = real.units.filter((u) => u.programId === pid).length;
        writeFileSync(file, JSON.stringify({ units: us }, null, 1), "utf-8");
        return done({ segment: "flow2-s2-unit-expand", units: us.length, byProgram, done: true });
      }
      if (!old && rid.startsWith("flow2-s2:plan:skel:")) {
        if (delays.plan) await delay(delays.plan);
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        const asp = fixtureAspects(programs);
        const skel = `# 审计方案（A/B 回放）\n\n## 一、项目概况\n\n本方案基于已实读资料编制。\n\n## 二、业务风险点研判及审计目标\n\n` + "风险研判逐条挂阅读结论。".repeat(10) + `\n\n## 三、审计重点及审计程序\n\n（一）方面划分与依据。\n\n${PLAN_ASPECT_MARKER}\n\n（收口）程序总量与执行安排。\n\n## 四、审计范围与期间\n\n照项目事实。\n`;
        writeFileSync(join(runDir, "中间稿", "方案-骨架.md"), skel, "utf-8");
        return done({ segment: "flow2-s2-plan-skeleton", aspects: asp, gaps: [], done: true });
      }
      if (!old && rid.startsWith("flow2-s2:plan:sec:")) {
        if (delays.plan) await delay(delays.plan);
        const head = /节头（首行逐字照抄，禁改）：([^\n]+)/.exec(prompt)?.[1]?.trim();
        const pids = /本方面程序清单：([^\n]+)/.exec(prompt)?.[1]?.trim().split("、").filter(Boolean) ?? [];
        const file = /产物文件：(\S+)/.exec(prompt)?.[1];
        mkdirSync(dirname(file), { recursive: true });
        const body = `${head}\n\n` + pids.map((pid) => { const p = programs.find((x) => x.id === pid); return `${pid}《${p?.事项名称 ?? pid}》：按方向核对，执行明细见附表 T13。`; }).join("\n") + "\n";
        writeFileSync(file, body, "utf-8");
        return done({ segment: "flow2-s2-plan-section", programs: pids.length, done: true });
      }
      if (!old && rid.startsWith("flow2-s2:plan:polish:")) {
        if (delays.plan) await delay(delays.plan);
        return done({ segment: "flow2-s2-plan-polish", done: true });
      }
      if (rid.startsWith("flow2-s2:plan:align") || /^flow2-s2:plan:r\d/.test(rid) || (old && rid.startsWith("flow2-s2:plan:"))) {
        if (delays.plan) await delay(delays.plan);
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), realPlanOf(programs), "utf-8");
        return done({ segment: "flow2-s2-plan", gaps: [], done: true });
      }
      if (old && rid.startsWith("flow2-s2:app:")) {
        if (delays.app) await delay(delays.app);
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        const md = realBase + "\n## T13 程序执行明细\n\n" + programs.map(realSectionOf).join("\n") + "\n## T14 执行单元拆分\n\n" + oldT14(real.units, programs) + "\n\n## T15 审计域划分与依据\n\n| 域名 | 覆盖业务环节 | 风险权重 | 风险依据 | 分域理由 |\n|---|---|---|---|---|\n" + real.domains.map((d) => `| ${d} | ${d} | 未标注 | 未标注 | 审计范围显式链条（人工指定） |`).join("\n") + "\n";
        writeFileSync(join(runDir, "中间稿", "附表.md"), md, "utf-8");
        return done({ segment: "flow2-s2-app", tables: 15, done: true });
      }
      if (!old && rid.startsWith("flow2-s2:appbase:")) {
        if (delays.base) await delay(delays.base);
        const key = rid.split(":")[2];
        const group = APP_BASE_GROUPS.find((g) => g.key === key);
        const tables = group ? group.tables : [1];
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        const txt = tables.map((n) => `## T${n} 回放表\n\n| 项 | 值 |\n|---|---|\n| 夹具 | 6 |\n`).join("\n");
        writeFileSync(join(runDir, "中间稿", `附表-base-${key}.md`), txt, "utf-8");
        return done({ segment: "flow2-s2-app-base-part", key, tables: tables.length, done: true });
      }
      if (!old && rid.startsWith("flow2-s2:t13:")) {
        if (delays.t13) await delay(delays.t13);
        const pids = batchPids(prompt);
        mkdirSync(join(runDir, "中间稿", "附表-T13"), { recursive: true });
        const byProgram = {};
        for (const pid of pids) {
          writeFileSync(join(runDir, "中间稿", "附表-T13", `${pid}.md`), realSectionOf(programs.find((p) => p.id === pid)), "utf-8");
          byProgram[pid] = 1;
        }
        return done({ segment: "flow2-s2-t13", sections: pids.length, byProgram, done: true });
      }
      if (rid.startsWith("flow2-s2:app:") || rid.startsWith("flow2-s2:hrca:") || rid.startsWith("flow2-s2:hrc:")) return done({ done: true });
      throw new Error(`意外派发：${rid}`);
    },
  };
  return { root, runDir, calls, deps, programs, run: () => (old ? old.runFlow2S2 : runFlow2S2)(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps) };
}

test("A/B 语义一致：真实 28 程序/136 单元回放——programs 核心字段/units 全量/T13 节正文/T14 行逐字一致，闸同过", async (t) => {
  const real = loadReal();
  assert.equal(real.programsDoc.programs.length, 28);
  assert.equal(real.units.length, 136);
  const oldPath = join(REPO, "scripts", "_ab_old_flow2_s2.mjs");
  writeFileSync(oldPath, readFileSync(join(REPO, "tests/fixtures/legacy/flow2-s2-8c99157.mjs"), "utf-8"), "utf-8");
  t.after(() => rmSync(oldPath, { force: true }));
  const old = await import(pathToFileURL(oldPath).href);

  const fa = abFixture(t, { old: null, real });
  const ra = await fa.run();
  assert.equal(ra.review?.awaitingClearance, true, "新版全链到 G1");
  const fb = abFixture(t, { old, real });
  const rb = await fb.run();
  assert.equal(rb.review?.awaitingClearance, true, "旧版全链到 G1");

  const pa = JSON.parse(readFileSync(join(fa.root, "deliverables", "programs.json"), "utf-8")).programs;
  const pb = JSON.parse(readFileSync(join(fb.root, "deliverables", "programs.json"), "utf-8")).programs;
  assert.deepEqual(pa.map(({ 合并来源, ...r }) => r), pb, "programs 核心字段 A/B 一致");
  const ua = JSON.parse(readFileSync(join(fa.root, "deliverables", "units.json"), "utf-8")).units;
  const ub = JSON.parse(readFileSync(join(fb.root, "deliverables", "units.json"), "utf-8")).units;
  assert.deepEqual(ua, ub, "units 136 单元 A/B 逐字一致（含序）");
  assert.deepEqual(ua, real.units, "新版合成件＝真实原件");
  const ma = readFileSync(join(fa.runDir, "中间稿", "附表.md"), "utf-8");
  const mb = readFileSync(join(fb.runDir, "中间稿", "附表.md"), "utf-8");
  assert.deepEqual(t13Bodies(ma, real.programsDoc.programs), t13Bodies(mb, real.programsDoc.programs), "T13 28 节正文 A/B 一致");
  assert.deepEqual(pipeRows(ma, "T14"), pipeRows(mb, "T14"), "T14 136 行 A/B 逐格一致");
  assert.deepEqual(pipeRows(ma, "T15").slice(1).map((r) => r[0]), real.domains, "T15 域序＝链条序（去表头）");
  assert.deepEqual(s2AlignGate(fa.runDir, pa), [], "新版对齐闸过");
  assert.deepEqual(s2AlignGate(fb.runDir, pb), [], "旧版对齐闸过");
  assert.deepEqual(s2UnitBenchmarkGate(ua), [], "真实单元基准闸过");
  assert.deepEqual(s2UnitsClosureGate(ua, pa), [], "新版闭合闸过");
});

test("A/B 提速（延迟模型仿真，recon 实测时耗缩放）：O1+O2 关键路径显著缩短", async (t) => {
  const real = loadReal();
  const oldPath = join(REPO, "scripts", "_ab_old_flow2_s2_speed.mjs");
  writeFileSync(oldPath, readFileSync(join(REPO, "tests/fixtures/legacy/flow2-s2-8c99157.mjs"), "utf-8"), "utf-8");
  t.after(() => rmSync(oldPath, { force: true }));
  const old = await import(pathToFileURL(oldPath).href);
  const inProcessCompose = ({ files, outAbs, arrayKey, idKey }) => {
    const items = [];
    for (const f of files) items.push(...JSON.parse(readFileSync(f, "utf-8"))[arrayKey]);
    const ids = new Set(items.map((x) => x[idKey]));
    assert.equal(ids.size, items.length, "仿真定稿：id 唯一");
    writeFileSync(outAbs, JSON.stringify({ [arrayKey]: items }, null, 1), "utf-8");
    return { ok: true, count: items.length };
  };
  // O3 延迟模型按段标定：plan 段＝骨架＋方面节（8 方面 2 波）＋抛光，各阶段共用 delays.plan；
  // base 段＝5 部件 2 波共用 delays.base。仿真只证并行关键路径缩短，真模型提速待验收重跑实证。
  const fa = abFixture(t, { old: null, real, delays: { skeleton: 1500, expand: 200, base: 700, t13: 200, plan: 500 } });
  fa.deps.composeJson = inProcessCompose;
  const ta = Date.now();
  await fa.run();
  const newMs = Date.now() - ta;
  const fb = abFixture(t, { old, real, delays: { merge: 3960, app: 3300, plan: 2100 } });
  const tb = Date.now();
  await fb.run();
  const oldMs = Date.now() - tb;
  console.log(`  [A/B 仿真] 旧版 ${oldMs}ms → 新版 ${newMs}ms（${(newMs / oldMs).toFixed(2)}×；真模型提速待验收重跑实证）`);
  assert.ok(newMs < oldMs * 0.8, `新版关键路径应显著缩短：${newMs} vs ${oldMs}`);
});

// ── ⑦ resume ──
test("resume：重跑零模型重派，units 重合成字节稳定，拼接件保返工成果", async (t) => {
  const programs = mkPrograms(3);
  const f = fixture(t, {
    programs,
    unitsOf: (pid, { rework }) => mkUnits(programs.find((p) => p.id === pid), 2, pid === "P01" && !rework ? { 验收口径: "37 条偏离行须复核" } : {}),
  });
  await f.run();
  const unitsBytes = readFileSync(join(f.root, "deliverables", "units.json"));
  const callsBefore = f.calls.length;
  writeFileSync(join(f.runDir, "中间稿", "附表.md"), f.appendix() + "\n<!-- 人工返工留痕 -->\n", "utf-8");
  const r2 = await f.run();
  assert.equal(r2.review?.awaitingClearance, true);
  assert.equal(f.calls.length, callsBefore, "重跑零模型重派（全复用）");
  assert.deepEqual(readFileSync(join(f.root, "deliverables", "units.json")), unitsBytes, "units 重合成字节稳定（含回修重放）");
  assert.ok(f.appendix().includes("人工返工留痕"), "全复用不重拼——返工成果保留");
});