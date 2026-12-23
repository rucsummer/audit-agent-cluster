// P1-c lossless brief 专项（派单给全＋write-only 工具限制＋原子独立文件写）——机器可判验收：
//   ① brief 装配 fail-closed（缺必含节拒发）＋无损自检（九节齐全/闸判据/规则/路径非空/冷写手第一动作无歧义）；
//   ② 闸判据作为数据（从 benchmark-gate/completion-contract 同一常量派生，非源码指针）；
//   ③ 规则 inline 机制通用（引用编号∩规则层册内编号→yaml 全文块；换项目夹具/零命中显式声明）；
//   ④ 写手工具限制（ALARA：unit-writer/section-writer 工具表无 read/bash/edit/检索；NATIVE_AUDIT_TOOLS 同口径）；
//   ⑤ json_write 工具（台账落点绑定/schema 校验/原子写/越界拒/超限拒/回执 sha）；
//   ⑥ 路径写根（extraWriteRoots 修 PATH_ESCAPES_ROOT；section-writer 写白名单收敛）；
//   ⑦ 通用性（装配模块/写手契约零项目词）；
//   ⑧ 派单 A/B（夹具 f75eb23 旧派单并排：旧缺闸判据数据/规则inline/stop，新给全）；
//   ⑨ runDir 入口绝对化（两处 resolve）。
// 运行：node --test tests/s2-lossless-brief-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import {
  assembleWriterBrief, briefMisses, stopLines, inlineRulesFor, referencedRuleIds, extractRuleBlock, RULES_ZERO_HIT_LINE, BRIEF_SECTION_KEYS,
  extractDenominatorFacts, briefConversionMisses,
} from "../src/writer-brief.mjs";
import { UNIT_GATE_CRITERIA, unitGateCriteriaLines, ANSWER_PATTERNS, CONVERSION_RE } from "../src/benchmark-gate.mjs";
import { COMPLETION_CRITERIA_LINES } from "../src/completion-contract.mjs";
import { UNITS_CLOSURE_CRITERIA_LINES, unitExpandPrompt, t13SectionPrompt, s2T13FormatGate, s2UnitLengthGate, batchPrograms, LENGTH_BUDGET_CRITERIA_LINES } from "../scripts/flow2-s2.mjs";
import { makeJsonWriteTool } from "../src/audit-tools.mjs";
import { makeRunPathPolicy, authorizeFinalPath } from "../src/final-path-policy.mjs";
import { allowlistReason, WRITE_ALLOWLIST } from "../src/guard.mjs";
import { NATIVE_AUDIT_TOOLS } from "../src/host.mjs";
import { loadAgents } from "../src/agents.mjs";
import { submitJob, getJob } from "../src/job-ledger.mjs";
import { acquire } from "../src/control.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");
const RULES = join(REPO, "规则层");

const fullBrief = (over = {}) => ({
  objective: "把程序拆成执行单元", facts: "被审计单位：夹具。", inputs: ["骨架：{}"],
  rules: ["规则全文"], gateCriteria: ["判据行"], ownedPaths: ["产物文件：/x/P01.json"],
  outputSpec: ["{\"units\":[]}"], acceptance: ["回执 done:true"], stop: stopLines("json_write"), ...over,
});

// ── ① brief 装配 fail-closed＋无损自检 ──
test("brief 装配：缺必含节拒发（GATE）；九节齐全过；rules 空数组→显式零命中声明", () => {
  for (const k of ["objective", "inputs", "gateCriteria", "ownedPaths", "outputSpec", "acceptance", "stop"]) {
    const b = fullBrief({ [k]: "" });
    assert.ok(briefMisses(b).includes(k), `缺 ${k} 应自检报缺`);
    assert.throws(() => assembleWriterBrief(b), (e) => e.code === "GATE" && /lossless brief 装配 FAIL/.test(e.message));
  }
  assert.deepEqual(briefMisses(fullBrief()), [], "齐全 brief 零缺项");
  const md = assembleWriterBrief(fullBrief());
  for (const sec of ["一、任务目标", "三、输入切片", "四、适用规则", "五、闸判据", "六、产物落点", "七、输出格式", "八、验收与回执", "九、停止与受阻"]) {
    assert.ok(md.includes(sec), `brief 含节 ${sec}`);
  }
  assert.ok(md.includes("第一动作"), "冷写手第一动作无歧义指令在件");
  const zero = assembleWriterBrief(fullBrief({ rules: [] }));
  assert.ok(zero.includes(RULES_ZERO_HIT_LINE), "rules 空→显式零命中（决策完备，非沉默）");
  assert.ok(briefMisses(fullBrief({ rules: [] })).length === 0, "rules 空数组合法");
  assert.ok(briefMisses(fullBrief({ rules: "非数组" })).some((m) => m.startsWith("rules")), "rules 非数组报缺");
});

// ── ② 闸判据作为数据（单源派生）──
test("闸判据数据：从 gate 模块同一常量派生（答案前置命中形态＝ANSWER_PATTERNS；折算触发＝CONVERSION_RE）", () => {
  assert.deepEqual(UNIT_GATE_CRITERIA.answerFirst.hitKinds, ANSWER_PATTERNS.map((p) => p.kind), "命中形态单源");
  assert.equal(UNIT_GATE_CRITERIA.conversion.triggerRe, CONVERSION_RE.source, "折算触发正则单源");
  const lines = unitGateCriteriaLines().join("\n");
  for (const kind of UNIT_GATE_CRITERIA.answerFirst.hitKinds) assert.ok(lines.includes(kind), `判据行含命中形态 ${kind}`);
  assert.ok(lines.includes(CONVERSION_RE.source), "判据行含折算触发正则（数据，非源码指针）");
  assert.ok(lines.includes("合同明确约定＞自然日 30＞计薪天数 21.75＞默认 30"), "折算分母优先级在件");
  assert.ok(COMPLETION_CRITERIA_LINES.join("\n").includes("done:true"), "完成契约判据在件");
  assert.ok(UNITS_CLOSURE_CRITERIA_LINES.join("\n").includes("每程序至少 1 单元"), "闭合闸判据在件");
});

// ── ③ 规则 inline 机制通用 ──
test("规则 inline：引用编号∩册内编号→yaml 全文块；换项目夹具照加载；零命中显式声明", () => {
  // 真实规则层：OS-07 被基准纪律引用 → 全文块进 brief（写手无需读 yaml）
  const dh = inlineRulesFor({ rulesDir: RULES, texts: ["折算口径见规则层 OS-07，合同÷22 优先"] });
  assert.ok(dh.ids.includes("OS-07"), "OS-07 被引用即加载");
  assert.ok(dh.lines.join("\n").includes("编号: OS-07"), "OS-07 全文块在件");
  assert.ok(dh.lines.join("\n").includes("IT外包结算.yaml"), "标注规则册来源");
  // 换项目夹具（商业物业/经责不同规则册）：机制不变，内容随项目
  const dir = mkdtempSync(join(tmpdir(), "s2-rules-"));
  try {
    writeFileSync(join(dir, "商业物业.yaml"), "册名: 商业物业\n规则:\n\n  - 编号: WY-01\n    风险点名称: 租金收缴\n    计算逻辑: 应收租金＝面积×单价\n\n  - 编号: WY-02\n    风险点名称: 押金退还\n", "utf-8");
    writeFileSync(join(dir, "经责.yaml"), "册名: 经责\n规则:\n\n  - 编号: JZ-01\n    风险点名称: 决策程序\n    计算逻辑: 三重一大\n", "utf-8");
    const wy = inlineRulesFor({ rulesDir: dir, texts: ["按 WY-01 核租金"] });
    assert.deepEqual(wy.ids, ["WY-01"], "只加载被引用的 WY-01");
    assert.ok(wy.lines.join("\n").includes("应收租金＝面积×单价") && !wy.lines.join("\n").includes("JZ-01"), "WY-01 全文，不串册");
    const jz = inlineRulesFor({ rulesDir: dir, texts: ["按 JZ-01 核决策"] });
    assert.deepEqual(jz.ids, ["JZ-01"], "经责项目加载 JZ-01");
    assert.ok(jz.lines.join("\n").includes("三重一大"), "JZ-01 全文");
    const none = inlineRulesFor({ rulesDir: dir, texts: ["无规则引用 AM-01 P01-U1"] });
    assert.deepEqual(none.ids, [], "册外编号（方法号/单元号）不收");
    assert.deepEqual(none.lines, [], "零命中→空 lines（装配器渲染显式声明）");
    // 块提取边界：到下一条编号止
    const block = extractRuleBlock(readFileSync(join(dir, "商业物业.yaml"), "utf-8"), "WY-01");
    assert.ok(block.includes("应收租金") && !block.includes("WY-02"), "块边界正确");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── ④ 写手工具限制（ALARA 结构）──
test("写手工具限制：unit-writer 仅写，section-writer 增受限 read，无 bash/edit/检索", () => {
  const agents = loadAgents();
  const uw = agents["unit-writer"], sw = agents["section-writer"];
  assert.ok(uw && sw, "两写手契约在册");
  assert.deepEqual(uw.tools, ["json_write", "contact_supervisor"], "unit-writer 只 json_write＋移交");
  assert.deepEqual(sw.tools, ["write", "read", "contact_supervisor"], "section-writer 只 write＋受限 read＋移交");
  for (const a of [uw, sw]) for (const forbidden of ["bash", "edit", "grep", "search_files", "xlsx_read", "read_parsed", "ae_query", "jupyter", "subagent"]) {
    assert.ok(!a.tools.includes(forbidden), `${a.name} 工具表无探索工具 ${forbidden}`);
  }
  assert.deepEqual(uw.defaultReads, [], "unit-writer 无必读档案（不强制读 SOP）");
  assert.deepEqual(sw.defaultReads, [], "section-writer 无必读档案");
  assert.ok(!/read.*playbook|第一件事.*read|完整读完/.test(uw.instructions), "unit-writer 正文无读 SOP 指令");
  // 原生工具名单（host 装配）：写手无只读取证三件套/渲染
  const fakeRun = { runDir: "/tmp/x", cwd: "/tmp/x", mcpJupyter: {} };
  for (const name of ["unit-writer", "section-writer"]) {
    const names = NATIVE_AUDIT_TOOLS[name](fakeRun).map((t) => t.name);
    for (const forbidden of ["search_files", "xlsx_read", "read_parsed", "ae_query", "render_pdf_page", "jupyter"]) {
      assert.ok(!names.includes(forbidden), `${name} 原生名单无 ${forbidden}`);
    }
    assert.ok(names.includes("contact_supervisor"), `${name} 有向上移交`);
  }
  assert.ok(NATIVE_AUDIT_TOOLS["unit-writer"](fakeRun).some((t) => t.name === "json_write"), "unit-writer 原生名单含 json_write");
});

// ── ⑤ json_write 工具 ──
test("json_write：台账落点绑定＋schema＋原子写＋回执 sha；越界/超限/空数组/无抬头拒", async () => {
  const root0 = mkdtempSync(join(tmpdir(), "s2-jw-"));
  try {
    const root = join(root0, "project"), runDir = join(root0, "run");
    mkdirSync(root, { recursive: true }); mkdirSync(runDir, { recursive: true });
    acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
    const rel = join("analysis", "s2-merge-chunks", "units", "P01-abc.json");
    submitJob(runDir, { jobId: "flow2-s2:units:P01:abc", agent: "unit-writer", input: "x", outputClaim: rel });
    const tool = makeJsonWriteTool({ runDir, cwd: root });
    const api = { agent: async () => ({ instructions: "[agent: unit-writer | dispatch: flow2-s2:units:P01:abc]" }) };
    const units = [{ unitId: "P01-U1", programId: "P01" }, { unitId: "P01-U2", programId: "P01" }];
    const r = await tool.execute({ content: { units }, arrayKey: "units" }, api, {});
    assert.equal(r.structuredOutput.count, 2);
    assert.equal(r.structuredOutput.file, join(root, rel));
    assert.ok(/^[0-9a-f]{64}$/.test(r.structuredOutput.sha256), "回执 sha256");
    assert.deepEqual(JSON.parse(readFileSync(join(root, rel), "utf-8")).units, units, "原子写落盘内容一致");
    assert.ok(!existsSync(join(root, rel) + `.tmp-${process.pid}`), "tmp 已 rename（无残留）");
    // 空数组拒
    await assert.rejects(tool.execute({ content: { units: [] }, arrayKey: "units" }, api, {}), /非空数组/);
    // 缺 arrayKey 段拒
    await assert.rejects(tool.execute({ content: { other: [1] }, arrayKey: "units" }, api, {}), /非空数组/);
    // 超限拒
    const big = { units: Array.from({ length: 2000 }, (_, i) => ({ unitId: `P01-U${i}`, 单元内容: "长措辞".repeat(20) })) };
    await assert.rejects(tool.execute({ content: big, arrayKey: "units" }, api, {}), /单文件上限/);
    // 无抬头拒
    await assert.rejects(tool.execute({ content: { units }, arrayKey: "units" }, { agent: async () => ({ instructions: "无抬头" }) }, {}), /无派发抬头/);
    // 落点越界拒（台账指向根外）
    submitJob(runDir, { jobId: "flow2-s2:units:P02:esc", agent: "unit-writer", input: "x", outputClaim: join(root0, "outside.json") });
    const api2 = { agent: async () => ({ instructions: "[agent: unit-writer | dispatch: flow2-s2:units:P02:esc]" }) };
    await assert.rejects(tool.execute({ content: { units }, arrayKey: "units" }, api2, {}), /越界/);
  } finally { rmSync(root0, { recursive: true, force: true }); }
});

// ── ⑥ 路径写根 ──
test("路径写根：extraWriteRoots 修 runDir/中间稿 PATH_ESCAPES_ROOT；section-writer 写白名单收敛本角色部件（T13＋O3 方面节/基底部件）", () => {
  const root = "/proj", runDir = "/runs/r1";
  const draft = join(runDir, "中间稿", "附表-T13", "P01.md");
  // 缺省：中间稿越根（预存缺陷复现）
  const old = makeRunPathPolicy({ projectRoot: root, runDir });
  assert.equal(authorizeFinalPath({ target: draft, action: "write", ...old }).ok, false, "缺省中间稿写拒（PATH_ESCAPES_ROOT）");
  // extraWriteRoots 登记草稿区→放行
  const pol = makeRunPathPolicy({ projectRoot: root, runDir, extraWriteRoots: [join(runDir, "中间稿")] });
  assert.equal(authorizeFinalPath({ target: draft, action: "write", ...pol }).ok, true, "登记草稿区后中间稿写放行");
  // deniedRoots 仍优先（control.json 禁写）
  assert.equal(authorizeFinalPath({ target: join(runDir, "control.json"), action: "write", ...pol }).ok, false, "宿主权威账仍禁写");
  // section-writer 写白名单：本角色部件落点（T13 目录＋leaf map 片段 drafts 目录＋O3 方面节目录＋O3 基底部件文件前缀）
  assert.deepEqual(WRITE_ALLOWLIST["section-writer"], ["中间稿/附表-t13/", "中间稿/附表-t13-drafts/", "中间稿/方案-第三章/", "中间稿/附表-base-"]);
  assert.equal(allowlistReason("section-writer", draft), undefined, "本角色部件目录放行");
  assert.equal(allowlistReason("section-writer", join(runDir, "中间稿", "方案-第三章", "a01.md")), undefined, "O3 方面节放行");
  assert.equal(allowlistReason("section-writer", join(runDir, "中间稿", "附表-base-cov.md")), undefined, "O3 基底部件放行");
  assert.ok(allowlistReason("section-writer", join(runDir, "中间稿", "审计方案.md")), "方案正文禁写（越白名单）");
  assert.ok(allowlistReason("section-writer", join(root, "deliverables", "x.json")), "交付目录禁写");
});

// ── ⑦ 通用性（装配模块/写手契约零项目词）──
test("通用性：writer-brief 模块/写手契约零项目特化词（机制通用，内容随项目）", () => {
  const files = [join(REPO, "src", "writer-brief.mjs"), join(REPO, "agents", "unit-writer.md"), join(REPO, "agents", "section-writer.md")];
  for (const f of files) {
    const text = readFileSync(f, "utf-8");
    assert.ok(!/历史项目|IT外包|保证金|集团|集团|历史项目|OS-\d|WY-\d|JZ-\d/.test(text), `${f} 零项目特化词/硬编码规则号`);
  }
});

// ── ⑧ 派单 A/B（旧派单缺项→新给全）──
test("派单 A/B：夹具 f75eb23 旧 unitExpand/t13 派单缺闸判据数据/规则inline/stop，新 brief 给全", async () => {
  const oldPath = join(REPO, "scripts", "_ab_old_brief.mjs");
  writeFileSync(oldPath, readFileSync(join(REPO, "tests/fixtures/legacy/flow2-s2-f75eb23.mjs"), "utf-8"), "utf-8");
  try {
    const old = await import(pathToFileURL(oldPath).href);
    const program = { id: "P01", 事项名称: "结算核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "依据", 合并来源: [{ 域: "结算", 事项名称: "结算核对" }] };
    const sources = [{ 域: "结算", 事项名称: "结算核对", candidate: { 事项名称: "结算核对", 核查思路: "折算人月", 所需数据: "台账", 预期证据: "明细" } }];
    const oldUnit = old.unitExpandPrompt({ projectRoot: "/p", facts: {}, program, sources, benchNotes: [], storeAbs: "/p/store" });
    const newUnit = unitExpandPrompt({ projectRoot: "/p", facts: {}, items: [{ program, sources, benchNotes: [] }], fileAbs: "/p/P01.json" });
    // 旧缺：闸判据作为数据节、规则全文 inline、停止受阻指令、json_write 落点
    assert.ok(!oldUnit.includes("闸判据（机器验收标准"), "旧派单无闸判据数据节");
    assert.ok(!oldUnit.includes("编号: OS-07"), "旧派单无规则全文 inline（写手被迫读 yaml）");
    assert.ok(!oldUnit.includes("停止与受阻"), "旧派单无 stop/blocked 指令");
    // 新给全
    assert.ok(newUnit.includes("闸判据（机器验收标准"), "新派单闸判据作为数据");
    assert.ok(newUnit.includes("编号: OS-07"), "新派单规则全文 inline");
    assert.ok(newUnit.includes("停止与受阻"), "新派单 stop/blocked");
    assert.ok(newUnit.includes("产物文件：/p/P01.json"), "新派单绝对落点");
    assert.ok(newUnit.includes(CONVERSION_RE.source), "新派单折算触发判据数据");
    // T13 同口径
    const oldT13 = old.t13SectionPrompt({ projectRoot: "/p", runDir: "/r", facts: {}, program, units: [], sources });
    const newT13 = t13SectionPrompt({ projectRoot: "/p", runDir: "/r", facts: {}, items: [{ program, units: [], sources }] });
    assert.ok(!oldT13.includes("闸判据（机器验收标准") && !oldT13.includes("停止与受阻"), "旧 T13 派单缺项");
    assert.ok(newT13.includes("闸判据（机器验收标准") && newT13.includes("停止与受阻") && newT13.includes("编号: OS-07"), "新 T13 派单给全");
  } finally { rmSync(oldPath, { force: true }); }
});

// ── ⑨ runDir 入口绝对化 ──
test("runDir 绝对化：runFlow2S2/runFlow2S2Service 两处入口 resolve(need(argv,run-dir))", () => {
  const src = readFileSync(join(REPO, "scripts", "flow2-s2.mjs"), "utf-8");
  const hits = src.match(/const runDir = resolve\(need\(argv, "run-dir"\)\)/g) ?? [];
  assert.equal(hits.length, 2, "两处入口 runDir 绝对化（上游 7f58e1f 同款）");
});
// ── ⑩ 最终规格：格式闸（T13 每项一行）＋方向性单元（任务≠内容）＋保实质＋批量 ──
test("最终规格：T13 格式闸治散文膨胀；单元任务==内容重复报缺；长度预算保实质；brief 含方向性/保实质指令", () => {
  // T13 格式闸：紧凑表格形过；70 行散文拒
  const compact = "### P01 甲\n\n风险权重：核心\n核查思路：方向。\n验收口径：全量覆盖无空。\n责任角色：数据分析岗\n";
  assert.equal(s2T13FormatGate(compact), null, "紧凑每项一行过格式闸");
  const prose = "### P01 甲\n" + "这是一段散文叙事论述。\n".repeat(60);
  assert.ok(s2T13FormatGate(prose), "70 行散文超格式预算报缺");
  // 单元任务==单元内容逐字重复报缺
  const dup = [{ unitId: "P01-U1", 单元任务: "核对台账", 单元内容: "核对台账", 验收口径: "全量覆盖", 输入素材: "x", 产物: "y" }];
  assert.ok(s2UnitLengthGate(dup).some((m) => /逐字重复/.test(m)), "任务==内容重复报缺");
  const ok = [{ unitId: "P01-U1", 单元任务: "目标＋风险方向", 单元内容: "编号辨析与三方核验关注点", 验收口径: "全量覆盖", 输入素材: "x", 产物: "y" }];
  assert.deepEqual(s2UnitLengthGate(ok), [], "方向性分工不重复过闸");
  // 保实质指令在 brief 判据节
  const crit = LENGTH_BUDGET_CRITERIA_LINES.join("\n");
  assert.ok(crit.includes("编号辨析") && crit.includes("三方核验"), "保实质指令在件");
  assert.ok(crit.includes("方向性") && crit.includes("不得逐字重复"), "方向性单元指令在件");
  // 批量粒度
  assert.deepEqual(batchPrograms(Array.from({ length: 33 }, (_, i) => ({ id: `P${i}` })), 4).map((b) => b.programs.length), [4, 4, 4, 4, 4, 4, 4, 4, 1], "33 程序→9 批");
});
// ── ⑪ 折算分母事实（lossless 闭合：write-only 写手无回查能力，brief 给全合同分母）──
test("折算分母事实：通用提取（值＋条款原文＋出处）；折算类 brief 必含事实节；无事实→显式资料缺口；零项目词", () => {
  const root0 = mkdtempSync(join(tmpdir(), "s2-denom-"));
  try {
    const root = join(root0, "proj");
    mkdirSync(join(root, "extracted", "l1_text", "合同"), { recursive: true });
    writeFileSync(join(root, "extracted", "l1_text", "合同", "某合同.pdf.md"),
      "第三章 费用标准。<td>（3）每天费用标准=该服务人员职位对应整月费用标准/30；每小时费用标准=每天费用标准/8</td>\n每月按 30 天折算。", "utf-8");
    const facts = extractDenominatorFacts(root);
    assert.ok(facts.some((f) => f.value === "30"), "提取约定分母值（非硬编码）");
    assert.ok(facts.some((f) => f.quote.includes("每天费用标准") && f.source.includes("某合同")), "条款原文＋出处");
    // 折算类 brief 含事实节
    const convItems = [{ program: { id: "P01", 事项名称: "服务月数折算基准核定" }, sources: [], benchNotes: [] }];
    const convBrief = unitExpandPrompt({ projectRoot: root, facts: {}, items: convItems, fileAbs: "/x/b00.json" });
    assert.ok(convBrief.includes("折算分母事实"), "折算类 brief 含分母事实节");
    assert.deepEqual(briefConversionMisses(convBrief, true), [], "折算类无损自检过");
    assert.ok(briefConversionMisses("无分母节的brief", true).length, "折算类缺事实节报缺");
    // 非折算类 brief 不含事实节
    const nonItems = [{ program: { id: "P02", 事项名称: "合同正本取得与条款基线固定" }, sources: [], benchNotes: [] }];
    const nonBrief = unitExpandPrompt({ projectRoot: root, facts: {}, items: nonItems, fileAbs: "/x/b01.json" });
    assert.ok(!nonBrief.includes("折算分母事实"), "非折算类不含分母事实节");
    assert.deepEqual(briefConversionMisses(nonBrief, false), [], "非折算类不要求");
    // 无事实→显式资料缺口（不硬造）
    const emptyRoot = join(root0, "empty");
    mkdirSync(join(emptyRoot, "extracted"), { recursive: true });
    const emptyBrief = unitExpandPrompt({ projectRoot: emptyRoot, facts: {}, items: convItems, fileAbs: "/x/b00.json" });
    assert.ok(emptyBrief.includes("资料缺口（insufficient）"), "无事实→显式资料缺口");
    assert.deepEqual(briefConversionMisses(emptyBrief, true), [], "缺口声明也算给全");
    // 通用性：提取机制零项目词
    const src = readFileSync(join(REPO, "src", "writer-brief.mjs"), "utf-8");
    assert.ok(!/历史项目|IT外包|集团|集团|22天|4\.2\(3\)/.test(src), "提取机制零项目词/非硬编码值");
  } finally { rmSync(root0, { recursive: true, force: true }); }
});
