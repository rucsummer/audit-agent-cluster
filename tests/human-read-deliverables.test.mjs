// 人读化批测试（2026-11-29）：语言净化单源 / 问题清单人读投影＋闸 / 疑点质量闸。
// 通用夹具零项目词（甲公司/乙公司/某项目），验证机制通用内容随项目。
import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeText, sanitizeSheetName, subMaterialCodes, stripRouting } from "../src/human-language.mjs";
import { deriveTitle, projectIssue, projectIssues, issuesHumanGate, ISSUE_HEADERS, MACHINE_HEADERS } from "../src/issues-human-view.mjs";
import { suspicionDiagnosis, suspicionQualityGate } from "../src/suspicion-quality.mjs";

test("语言净化：档案黑话/英文状态词/agent名/格式名/路径/N行N件 全部转人话", () => {
  const src = "在卷无采购方签认记录，台账记载要素照录原件，confirmed 由 business-analyst 复核，见 analysis/P02/U1_表.csv，共12行240000元，3件合同。";
  const out = sanitizeText(src);
  for (const bad of ["在卷", "记载", "照录", "confirmed", "business-analyst", "analysis/", ".csv", "12行", "3件"]) {
    assert.ok(!out.includes(bad), `净化后不含「${bad}」：${out}`);
  }
  assert.ok(out.includes("已提供资料中无"), "在卷无→已提供资料中无");
  assert.ok(out.includes("业务实质分析岗"), "agent名→中文岗位");
  assert.ok(out.includes("12条"), "N行→N条");
  assert.ok(out.includes("3份"), "N件→N份");
});

test("语言净化：M编号→业务名、内部路由句删除、ISO日期→中文、超长括号flatten", () => {
  const names = new Map([["M-077", "月度考勤记录"]]);
  assert.equal(subMaterialCodes("缺 M-077 佐证", names), "缺 《月度考勤记录》 佐证");
  assert.ok(!stripRouting("台账缺职位栏。金额性质与折算重算归 P12/P19，本单元不出具金额。条款来源：合同附件一。").includes("归 P12"));
  const out = sanitizeText("文件属性载最后保存时间2026-02-01T12:04:21Z（这是一个超过十五个字的很长补充说明内容）");
  assert.ok(out.includes("2026年2月1日"), "ISO日期→中文");
  assert.ok(!/（[^）]{16,}）/.test(out), "超长括号已flatten");
});

test("sheet名去黑话：台账栏目照录→台账栏目原文核对", () => {
  assert.equal(sanitizeSheetName("台账栏目照录"), "台账栏目原文核对");
  assert.equal(sanitizeSheetName("约定记载要素基准"), "约定记录要素基准");
});

// 通用问题片段夹具（零项目词）
const fragConfirmed = {
  issueId: "ISS-1", programId: "P01", checkId: "P01-U1-C1", conclusion: "confirmed", issueRevision: 1,
  subject: "某项目结算确认程序（2024年度）",
  facts: "被审计单位甲公司取得的服务台账共12张月表，全表无身份证号与职位栏。合同约定结算单应载明经甲方确认的人员数量与职位。在卷无采购方要求更正的记录。金额性质与折算重算归 P12，本单元不出具金额。",
  negativeImpact: "采购方对服务人员身份与服务量的确认控制失效：结算金额仅以供应商自制台账为依据，无独立考勤佐证。",
  consequenceEvidence: "六份结算单服务时间列与台账逐行一致；缺 M-077 考勤签认。",
  benchmark: { basis: "合同附件一结算单格式要求职位与身份证号栏", source: "某项目合同附件一" },
  evidence: [{ file: "analysis/P01/U1_表.csv", loc: "全表", note: "栏目判定", fp: "abcd1234abcd1234abcd1234abcd1234" }],
};
const fragFinding = {
  issueId: "ISS-2", programId: "P02", checkId: "P02-U1-C1", conclusion: "finding", issueRevision: 1,
  subject: "结算单签署形式（2024年度）",
  facts: "六期结算单甲方盖章栏均无单位印章，仅手写签名。",
  doubtBasis: "结算单表式设甲方盖章栏而六期均未见甲方单位印章，签署人身份与签批授权无记录佐证。",
  evidence: [],
};

test("问题标题点明本质：证实取负面影响首句论断，存疑取存疑依据首分句（非白描事实）", () => {
  assert.equal(deriveTitle(fragConfirmed), "采购方对服务人员身份与服务量的确认控制失效");
  assert.equal(deriveTitle(fragFinding), "结算单表式设甲方盖章栏而六期均未见甲方单位印章");
  assert.ok(deriveTitle(fragConfirmed) !== fragConfirmed.facts.slice(0, 20), "标题非白描事实复述");
});

test("问题人读投影：主表纯中文八列、编号/路径退机器支撑、定性待审定", () => {
  const program = { id: "P01", 事项名称: "台账编制要素核对" };
  const names = new Map([["M-077", "月度考勤记录"]]);
  const { main, machine } = projectIssue(fragConfirmed, { program, names });
  assert.equal(main.length, 8);
  assert.equal(main[5], "事实已确认，定性待审计负责人审定");
  assert.equal(main[7], "台账编制要素核对", "来源程序用业务名");
  assert.ok(!main.join("").includes("ISS-1"), "主表无问题编号");
  assert.ok(!main.join("").includes("analysis/"), "主表无仓库路径");
  assert.ok(!main.join("").includes("在卷"), "主表无档案黑话");
  assert.ok(main[3].includes("判定依据"), "详述含依据");
  assert.equal(machine[0], "ISS-1", "编号退机器支撑");
  assert.ok(machine[6].includes("analysis/P01/U1_表.csv"), "原始证据路径留机器支撑");
});

test("问题出口闸：合格投影过；机器词/编号裸用/空标题/英文列名被拦", () => {
  const issues = [fragConfirmed, fragFinding];
  const ctxOf = () => ({ program: { 事项名称: "某核查程序" }, names: new Map() });
  const { mainRows, machineRows } = projectIssues(issues, ctxOf);
  const strRows = (rows) => rows.map((r) => r.map((v) => String(v ?? "")));
  const mainGrid = [ISSUE_HEADERS, ...strRows(mainRows)];
  const machineGrid = [MACHINE_HEADERS, ...strRows(machineRows)];
  const base = { issues, mainGrid, machineGrid };
  assert.equal(issuesHumanGate(base).pass, true, "合格投影过闸");
  // 编号裸用主表
  const codeLeak = mainGrid.map((r, i) => (i === 1 ? [r[0], "ISS-1 控制失效", ...r.slice(2)] : r));
  assert.ok(issuesHumanGate({ ...base, mainGrid: codeLeak }).issues.some((x) => x.rule === "H4禁机器词"), "编号裸用被拦");
  // 黑话主表
  const jargon = mainGrid.map((r, i) => (i === 1 ? [r[0], r[1], r[2], "在卷无记录", ...r.slice(4)] : r));
  assert.ok(issuesHumanGate({ ...base, mainGrid: jargon }).issues.some((x) => x.rule === "H4禁机器词"), "黑话被拦");
  // 空标题
  const noTitle = mainGrid.map((r, i) => (i === 1 ? [r[0], "", ...r.slice(2)] : r));
  assert.ok(issuesHumanGate({ ...base, mainGrid: noTitle }).issues.some((x) => x.rule === "H2标题"), "空标题被拦");
  // 英文列名
  const enHeader = [["序号", "问题标题", "aspect", ...ISSUE_HEADERS.slice(3)], ...mainGrid.slice(1)];
  assert.ok(issuesHumanGate({ ...base, mainGrid: enHeader }).issues.some((x) => x.rule === "H1表头"), "英文列名被拦");
});

test("疑点质量闸：有具体差异过；无差异控制观察 flagged（宽松语义不套死模板）", () => {
  const good = { checkId: "P01-C1", conclusion: "suspect", subject: "投标承诺付款期30天与正式合同60天不一致", facts: "投标30天，合同60天，差30天" };
  assert.equal(suspicionDiagnosis(good), null, "有差异合格");
  const control = { checkId: "P02-C1", conclusion: "suspect", subject: "三侧记录记载要素可核验性", facts: "台账无编制人栏，可核验性不足" };
  const d = suspicionDiagnosis(control);
  assert.ok(d && d.rule.includes("控制观察"), "控制观察混入被flag");
  const noDiff = { checkId: "P03-C1", conclusion: "suspect", subject: "某项目结算情况", facts: "结算单共6份" };
  assert.ok(suspicionDiagnosis(noDiff), "无差异白描被flag");
  assert.equal(suspicionDiagnosis({ ...good, conclusion: "confirmed" }), null, "非suspect不在此闸判");
  const gate = suspicionQualityGate([good, control, noDiff]);
  assert.equal(gate.pass, false);
  assert.equal(gate.issues.length, 2);
});