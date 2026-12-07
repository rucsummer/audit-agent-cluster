// 交付结构 redesign 专项测试（2026-12-03 用户审准）：并归引擎机闸 / 审计发现渲染 / 问题底稿溯源 / 编号一致 / 通用性。
// 运行：node tests/delivery-redesign-test.mjs
import { test } from "node:test";
import { PY } from "../src/py-cmd.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  buildFindingsMergePrompt, validateFindingsStructure, assertStructureCovers, allFindings,
  assembleFindingsMarkdown, assembleZeroFindingsMarkdown, amountTokens,
  buildFindingPaperPrompt, findingPaperFormGate, validateFindingPaperTrace,
  readFindingsStructure, findingPaperFiles, findingsHeader,
  FINDINGS_STRUCTURE_REL, FD_PAPER_DIR, FD_ID,
} from "../src/findings-merge.mjs";
import { HUMAN_PACKAGE } from "../src/human-delivery.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const fresh = () => mkdtempSync(join(tmpdir(), "delivery-redesign-"));
const narr = (id) => `${id} 事项事实白描：账面记录与合同约定存在差异，差异双方与差异值见证据，负面影响为账实不符。`;
const mkGroups = (ids) => [{ aspect: "管理方面甲", findings: ids.map((id) => ({ title: `${id} 事项`, narrative: narr(id), sourceIssues: [id] })) }];

// ── 并归引擎机闸：覆盖分区 ──
test("并归结构：覆盖分区——每个证实 ISS 恰好归入一个子发现，FD 机械派号", () => {
  const s = validateFindingsStructure({ groups: mkGroups(["ISS-1", "ISS-3", "ISS-10"]) }, ["ISS-1", "ISS-3", "ISS-10"]);
  assert.deepEqual(allFindings(s).map((f) => f.fdId), ["FD-1", "FD-2", "FD-3"]);
  assert.deepEqual(allFindings(s).map((f) => f.sourceIssues), [["ISS-1"], ["ISS-3"], ["ISS-10"]]);
});
test("并归结构：缺问题 / 多问题 / 重复归入 均 GATE 拒", () => {
  assert.throws(() => validateFindingsStructure({ groups: mkGroups(["ISS-1"]) }, ["ISS-1", "ISS-3"]), /覆盖缺问题.*ISS-3/);
  assert.throws(() => validateFindingsStructure({ groups: mkGroups(["ISS-1", "ISS-999"]) }, ["ISS-1"]), /不在证实问题集.*ISS-999/);
  const dup = { groups: [{ aspect: "甲", findings: [{ title: "t", narrative: narr("ISS-1"), sourceIssues: ["ISS-1", "ISS-1"] }] }] };
  assert.throws(() => validateFindingsStructure(dup, ["ISS-1"]), /重复归入/);
});
test("并归结构：一条 ISS 可归多子发现来源（并归），但跨子发现重复即拒", () => {
  const ok = { groups: [{ aspect: "甲", findings: [{ title: "t", narrative: narr("x"), sourceIssues: ["ISS-5", "ISS-16"] }] }] };
  const s = validateFindingsStructure(ok, ["ISS-5", "ISS-16"]);
  assert.deepEqual(s.groups[0].findings[0].sourceIssues, ["ISS-5", "ISS-16"]);
  const bad = { groups: [{ aspect: "甲", findings: [
    { title: "t1", narrative: narr("a"), sourceIssues: ["ISS-5"] },
    { title: "t2", narrative: narr("b"), sourceIssues: ["ISS-5"] },
  ] }] };
  assert.throws(() => validateFindingsStructure(bad, ["ISS-5"]), /重复归入/);
});
test("并归结构：金额同源只列一次——同一金额跨子发现重复即 GATE 拒", () => {
  const bad = { groups: [{ aspect: "甲", findings: [
    { title: "多计 150,000.00 元", narrative: narr("a"), sourceIssues: ["ISS-5"] },
    { title: "敞口 150,000.00 元", narrative: narr("b"), sourceIssues: ["ISS-16"] },
  ] }] };
  assert.throws(() => validateFindingsStructure(bad, ["ISS-5", "ISS-16"]), /同源重复列示/);
  // 同一子发现内合计与分解不视为跨发现重复
  const ok = { groups: [{ aspect: "甲", findings: [{ title: "合计 100 元", narrative: "分解 60 元与 40 元，" + narr("a"), sourceIssues: ["ISS-5"] }] }] };
  assert.doesNotThrow(() => validateFindingsStructure(ok, ["ISS-5"]));
});
test("并归结构：形态——缺 aspect/title/narrative/sourceIssues、叙述含 FD 号 均拒", () => {
  assert.throws(() => validateFindingsStructure({ groups: [] }, ["ISS-1"]), /groups/);
  assert.throws(() => validateFindingsStructure({ groups: [{ findings: [] }] }, ["ISS-1"]), /aspect/);
  assert.throws(() => validateFindingsStructure({ groups: [{ aspect: "甲", findings: [{ title: "t", narrative: "短", sourceIssues: ["ISS-1"] }] }] }, ["ISS-1"]), /叙述过短/);
  assert.throws(() => validateFindingsStructure({ groups: [{ aspect: "甲", findings: [{ title: "t", narrative: narr("a") + "见FD-1", sourceIssues: ["ISS-1"] }] }] }, ["ISS-1"]), /FD 编号/);
});
test("amountTokens：元/万元归一、剔零、千分位", () => {
  assert.deepEqual([...amountTokens("150,000.00 元与 1.5 万元及 0 元")].sort(), ["15000万元", "150000元"].sort());
});

// ── 审计发现 md 机械装配：周小结抬头 + 分组 + 子发现 + 详情见FD + 索引 ──
test("审计发现 md：周小结抬头＋管理方面分组＋子发现＋详情见FD＋编号追溯索引", () => {
  const s = validateFindingsStructure({ groups: [
    { aspect: "结算确认控制", findings: [
      { title: "结算单不设核减栏", narrative: narr("ISS-1"), sourceIssues: ["ISS-1"] },
      { title: "折算复核失效 150,000.00 元", narrative: narr("ISS-5"), sourceIssues: ["ISS-5", "ISS-16"] },
    ] },
    { aspect: "服务量计量独立性", findings: [{ title: "计量来源零记录", narrative: narr("ISS-9"), sourceIssues: ["ISS-9"] }] },
  ] }, ["ISS-1", "ISS-5", "ISS-16", "ISS-9"]);
  const md = assembleFindingsMarkdown(s, { project: "某专项审计", periodStart: "2023-06", periodEnd: "2024-09", asOf: "2026年12月4日" });
  assert.match(md, /^# 审计发现/m);
  assert.match(md, /审计项目：某专项审计/);
  assert.match(md, /审计期间：2023-06至2024-09/);
  assert.match(md, /发现时点：2026年12月4日/);
  assert.match(md, /### 1、结算确认控制/);
  assert.match(md, /### 2、服务量计量独立性/);
  assert.match(md, /\*\*（1）结算单不设核减栏\*\*/);
  assert.match(md, /\*\*（2）折算复核失效 150,000.00 元\*\*/);
  assert.match(md, /详情见问题底稿 FD-1。/);
  assert.match(md, /详情见问题底稿 FD-2。/);
  assert.match(md, /详情见问题底稿 FD-3。/);
  assert.match(md, /\| FD-2 \| 结算确认控制 \| ISS-5、ISS-16 \|/);
  // 只写问题：不写报告框架
  assert.ok(!/基本情况|审计范围方式|审计依据/.test(md));
});
test("零问题审计发现 md：覆盖说明＋缺口披露，不伪造发现", () => {
  const md = assembleZeroFindingsMarkdown({ project: "某专项审计", periodStart: "2023", periodEnd: "2024", asOf: "2026年12月4日" }, { text: "程序全执行", pending: ["函证未回"] });
  assert.match(md, /本次审计未发现需报告的证实问题/);
  assert.match(md, /程序全执行/);
  assert.match(md, /函证未回/);
});

// ── 结构覆盖闸（S5/交付消费侧）──
test("assertStructureCovers：结构分区与获准集不符即拒", () => {
  const s = validateFindingsStructure({ groups: mkGroups(["ISS-1", "ISS-3"]) }, ["ISS-1", "ISS-3"]);
  assert.ok(assertStructureCovers(s, ["ISS-1", "ISS-3"]));
  assert.throws(() => assertStructureCovers(s, ["ISS-1"]), /多 ISS-3/);
  assert.throws(() => assertStructureCovers(s, ["ISS-1", "ISS-3", "ISS-9"]), /缺 ISS-9/);
});

// ── 问题底稿形态闸 + 并归溯源闸 ──
test("问题底稿形态闸：编号/路径/形态不符即拒", () => {
  const root = fresh();
  assert.equal(findingPaperFormGate(root, "FD-1", "analysis/问题底稿/问题底稿_FD-1_事项.xlsx"), "analysis/问题底稿/问题底稿_FD-1_事项.xlsx");
  assert.throws(() => findingPaperFormGate(root, "FD-1", "analysis/问题底稿/问题底稿_FD-2_事项.xlsx"), /编号不符/);
  assert.throws(() => findingPaperFormGate(root, "FD-1", "analysis/问题底稿/问题底稿_FD-1_事项.md"), /形态不符/);
  assert.throws(() => findingPaperFormGate(root, "FD-1", join(tmpdir(), "越界.xlsx")), /项目根内/);
  rmSync(root, { recursive: true, force: true });
});
test("问题底稿并归溯源闸：首表溯源行来源号集合与结构一致（ISS-1 不误匹配 ISS-10）", () => {
  const root = fresh();
  const dir = join(root, FD_PAPER_DIR); mkdirSync(dir, { recursive: true });
  const writeXlsx = (file, trace) => {
    const py = "import sys,openpyxl\nwb=openpyxl.Workbook();ws=wb.active;ws.title='发现概述';ws.append(['并归溯源']);ws.append([sys.argv[2]]);wb.save(sys.argv[1])";
    const r = spawnSync(PY.cmd, [...PY.args, "-c", py, join(dir, file), trace], { encoding: "utf-8" });
    assert.equal(r.status, 0, r.stderr);
  };
  const finding = { fdId: "FD-1", sourceIssues: ["ISS-1", "ISS-10"] };
  writeXlsx("问题底稿_FD-1_事项.xlsx", "本发现由核查底稿 ISS-1、ISS-10 并归而来");
  assert.ok(validateFindingPaperTrace(root, "analysis/问题底稿/问题底稿_FD-1_事项.xlsx", finding));
  // 溯源行缺 ISS-10 → 拒
  writeXlsx("问题底稿_FD-1_事项.xlsx", "本发现由核查底稿 ISS-1 并归而来");
  assert.throws(() => validateFindingPaperTrace(root, "analysis/问题底稿/问题底稿_FD-1_事项.xlsx", finding), /缺 ISS-10/);
  // 无溯源行 → 拒
  writeXlsx("问题底稿_FD-1_事项.xlsx", "本底稿汇总证据。");
  assert.throws(() => validateFindingPaperTrace(root, "analysis/问题底稿/问题底稿_FD-1_事项.xlsx", finding), /缺并归溯源行/);
  rmSync(root, { recursive: true, force: true });
});
test("findingPaperFiles：逐 FD 精确前缀匹配，缺件/重件拒", () => {
  const root = fresh();
  const dir = join(root, FD_PAPER_DIR); mkdirSync(dir, { recursive: true });
  const s = validateFindingsStructure({ groups: mkGroups(["ISS-1", "ISS-10"]) }, ["ISS-1", "ISS-10"]);
  writeFileSync(join(dir, "问题底稿_FD-1_甲.xlsx"), "x");
  writeFileSync(join(dir, "问题底稿_FD-2_乙.xlsx"), "x");
  const files = findingPaperFiles(root, s);
  assert.deepEqual(files.map((f) => f.fdId), ["FD-1", "FD-2"]);
  writeFileSync(join(dir, "问题底稿_FD-1_重.xlsx"), "x"); // FD-1 重件
  assert.throws(() => findingPaperFiles(root, s), /重件/);
  rmSync(root, { recursive: true, force: true });
});

// ── 编号三处一致 + 结构件读写 ──
test("编号三处一致：审计发现 FD 号 = 问题底稿文件名 FD 号 = 溯源行 ISS 号", () => {
  const root = fresh();
  const s = validateFindingsStructure({ groups: mkGroups(["ISS-1", "ISS-3"]) }, ["ISS-1", "ISS-3"]);
  mkdirSync(join(root, "analysis"), { recursive: true });
  writeFileSync(join(root, FINDINGS_STRUCTURE_REL), JSON.stringify(s), "utf-8");
  const back = readFindingsStructure(root);
  const md = assembleFindingsMarkdown(back, { project: "p", periodStart: "a", periodEnd: "b", asOf: "c" });
  for (const f of allFindings(back)) {
    assert.ok(FD_ID.test(f.fdId));
    assert.ok(md.includes(`详情见问题底稿 ${f.fdId}`), "审计发现含 FD 号");
    assert.ok(findingPaperFormGate(root, f.fdId, `${FD_PAPER_DIR}/问题底稿_${f.fdId}_事项.xlsx`).includes(`问题底稿_${f.fdId}_`), "底稿文件名含同号");
  }
  rmSync(root, { recursive: true, force: true });
});
test("readFindingsStructure：坏 JSON / 缺 groups / 非法 FD 号 即 GATE", () => {
  const root = fresh();
  mkdirSync(join(root, "analysis"), { recursive: true });
  assert.throws(() => readFindingsStructure(root), /缺审计发现结构件/);
  writeFileSync(join(root, FINDINGS_STRUCTURE_REL), "{坏");
  assert.throws(() => readFindingsStructure(root), /JSON 损坏/);
  writeFileSync(join(root, FINDINGS_STRUCTURE_REL), JSON.stringify({ groups: [] }));
  assert.throws(() => readFindingsStructure(root), /缺有效 groups/);
  writeFileSync(join(root, FINDINGS_STRUCTURE_REL), JSON.stringify({ groups: [{ aspect: "甲", findings: [{ fdId: "XX-1" }] }] }));
  assert.throws(() => readFindingsStructure(root), /发现编号非法/);
  rmSync(root, { recursive: true, force: true });
});

// ── 提示词通用性 + 抬头 ──
test("并归/问题底稿提示词：零项目词，含三要素与溯源口径", () => {
  const entries = [{ issueId: "ISS-1", issue: { fragment: { facts: "事实", checkId: "P01-C1", programId: "P01" } } }];
  const mp = buildFindingsMergePrompt(entries);
  assert.match(mp, /同一控制环节|同控制环节/);
  assert.match(mp, /无需人工裁定/);
  assert.match(mp, /金额同源只列一次/);
  const s = validateFindingsStructure({ groups: mkGroups(["ISS-1"]) }, ["ISS-1"]);
  const pp = buildFindingPaperPrompt(s.groups[0], entries, [{ issueId: "ISS-1", wpFile: "analysis/底稿/底稿_ISS-1_事项.xlsx" }]);
  assert.match(pp, /本发现由核查底稿/);
  assert.match(pp, /并归而来/);
  assert.match(pp, /待定性/);
});
test("findingsHeader：项目名缺省回落根名、期间取片段登记", () => {
  const h = findingsHeader({ projectRoot: "/x/某项目", issues: [{ fragment: { periodStart: "2023-06", periodEnd: "2024-09" } }], minimalFacts: {}, now: Date.UTC(2026, 11, 4) });
  assert.match(h.project, /某项目/);
  assert.equal(h.periodStart, "2023-06");
  assert.equal(h.periodEnd, "2024-09");
});

// ── 通用性：模块源码零项目词 ──
test("通用性：findings-merge 源码零项目专属词（换项目照跑）", () => {
  const src = readFileSync(join(HERE, "..", "src", "findings-merge.mjs"), "utf-8");
  for (const w of ["历史项目", "集团", "集团", "历史项目", "购物物业", "保证金"]) {
    assert.ok(!src.includes(w), `源码含项目词 ${w}`);
  }
});

// ── 交付契约：三线分放 ──
test("交付契约：07 审计发现 / 06 核查底稿 / 06附 问题底稿 分放，05 保留 ISS 索引", () => {
  const byNo = Object.fromEntries(HUMAN_PACKAGE.map((i) => [i.no, i]));
  assert.equal(byNo["07"].name, "07_审计发现.docx");
  assert.equal(byNo["07"].factoryFile, "deliverables/审计发现.docx");
  assert.equal(byNo["06"].name, "06_核查底稿");
  assert.equal(byNo["06附"].name, "06附_问题底稿");
  assert.equal(byNo["06附"].kind, "dir");
  assert.equal(byNo["05"].name, "05_问题清单.xlsx");
});
// ── 定性线索 natureClue（2026-12-04 用户审准）：发现层定性参考直接引用三侧白描，不重读证据；定性类别仍归人工 ──
test("定性线索引用：并归/问题底稿提示词渲染 natureClue 三侧白描＋定性参考指引", () => {
  const clue = { requirement: "《控制管理办法》第5条要求设复核控制", carrier: "台账设「复核人」栏位", execution: "2023年度未见复核记录" };
  const entries = [{ issueId: "ISS-1", issue: { fragment: { facts: "事实", checkId: "P01-C1", programId: "P01", natureClue: clue } } }];
  const mp = buildFindingsMergePrompt(entries);
  assert.match(mp, /定性线索（三侧白描）/);
  assert.match(mp, /《控制管理办法》第5条要求设复核控制/);
  assert.match(mp, /台账设「复核人」栏位/);
  assert.match(mp, /2023年度未见复核记录/);
  assert.match(mp, /不重新读证据/);
  assert.match(mp, /定性类别仍归人工/);
  assert.match(mp, /不定性定级、不认定损失（归人工）/); // 原闸不减：并归层仍不定性
  const s = validateFindingsStructure({ groups: mkGroups(["ISS-1"]) }, ["ISS-1"]);
  const pp = buildFindingPaperPrompt(s.groups[0], entries, [{ issueId: "ISS-1", wpFile: "analysis/底稿/底稿_ISS-1_事项.xlsx" }]);
  assert.match(pp, /定性参考（三侧白描线索/);
  assert.match(pp, /FD-1←ISS-1/);
  assert.match(pp, /2023年度未见复核记录/);
  assert.match(pp, /不重读证据/);
  assert.match(pp, /待定性/); // 定性栏仍「待定性」（定性归人工，线索只是白描依据）
});
test("旧片段兼容：无 natureClue 的输入提示词不含线索段（条件渲染，字节不变前提）", () => {
  const entries = [{ issueId: "ISS-1", issue: { fragment: { facts: "事实", checkId: "P01-C1", programId: "P01" } } }];
  const mp = buildFindingsMergePrompt(entries);
  assert.ok(!mp.includes("定性线索"), "无线索不渲染线索段");
  assert.ok(!mp.includes("定性参考"), "无线索不渲染定性参考指引");
  const s = validateFindingsStructure({ groups: mkGroups(["ISS-1"]) }, ["ISS-1"]);
  const pp = buildFindingPaperPrompt(s.groups[0], entries, []);
  assert.ok(!pp.includes("定性参考（三侧白描线索"), "无线索不渲染底稿定性参考段");
});
