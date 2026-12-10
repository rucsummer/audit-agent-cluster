// S1 资料清单人读投影＋出口闸测试（2026-11-28 用户裁定："以后跑出来就要合格"）。
// 规范单源：docs/sop/交付物写作规范.md「S1 资料清单人读出口闸」＋docs/输出物格式契约.md §②。
// 覆盖：33+28 镜像夹具行数断言／机器列零暴露（主表状态人读词、路径/扩展名清零）／期间取值／
// 拟索取理由逐字／摘要诚实占位／双登记附录全量／身份冲突不合并／不合格夹具被拦（fail-closed 不出厂）／
// S1 不过闸→具体诊断＋预算内重派（≤2 轮）→预算用尽停线。
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderMaterialsXlsx, dumpXlsx } from "../scripts/render-materials-xlsx.mjs";
import * as reg from "../src/materials-registry.mjs";
import {
  projectHumanRows, aggregateMainRows, materialsHumanGate, groupProvided, formatGateIssues,
  SUMMARY_PLACEHOLDER, HUMAN_GATE_CODE, LIST_HEADERS, SHEET_MAIN, SHEET_DETAIL, SHEET_APPENDIX,
} from "../src/materials-human-view.mjs";
import { runFlow2S1Service } from "../scripts/flow2-s1.mjs";
import { acquire } from "../src/control.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";

const artifacts = join(tmpdir(), "materials-human-view-test");
function fresh() {
  mkdirSync(artifacts, { recursive: true });
  const root = mkdtempSync(join(artifacts, "case-"));
  mkdirSync(join(root, "资料清单"), { recursive: true });
  reg.init(root);
  return root;
}
const cleanup = (root) => rmSync(root, { recursive: true, force: true });

// ── 33 物理文件（双登记：直登无类型/期间 ＋ agent 登记带类型/期间/备注）＋ 28 拟索取 ──
function mirrorFixture(root) {
  const files = [];
  for (let i = 1; i <= 23; i++) files.push({ path: `资料/劳动合同/劳动合同_人员${i}.pdf`, 类型: "人员用工", 期间: "以合同载明期限为准", note: `承接方与外包人员签订的劳动合同（人员${i}）；核实劳动关系、岗位、出生年月与工龄。` });
  for (let i = 1; i <= 6; i++) files.push({ path: `资料/结算单/结算单_第${i}期.pdf`, 类型: "结算付款", 期间: `2023-0${i}-01~2023-0${i}-28`, note: `被审计单位采购结算单（第${i}期），载服务人员名单、职位、费用标准与结算金额。` });
  files.push({ path: "资料/投标文件/投标件_历史项目.pdf", 类型: "采购程序", 期间: "2023年（投标时点）", note: "承接方投标文件，含报价与职级单价、派驻人员配置与承诺。" });
  files.push({ path: "资料/社保证明/社保证明.pdf", 类型: "社保合规", 期间: "2023-09", note: "社会保险个人参保证明，核参保单位与在职期间。" });
  files.push({ path: "资料/2023年历史项目服务时间台账.xlsx", 类型: "考勤工时", 期间: "2023-06~2024-04、2024-09", note: "承接方编制的按月服务人员出勤与服务时间台账。" });
  files.push({ path: "资料/22年_参照件.xlsx", 类型: "结算付款", 期间: "2022-02~2023-01", note: "2022年度同类项目结算明细，可作单价横向比对参照件。" });
  for (const f of files) {
    reg.demand(root, { name: f.path, source: "已有登记", status: "已到位" }); // 直登（无类型/期间）
    reg.demand(root, { name: f.path, 类型: f.类型, 期间: f.期间, note: f.note, source: "已有登记", status: "已到位" }); // agent 登记
  }
  const demands = [];
  for (let i = 1; i <= 28; i++) {
    const d = { name: `索取资料_${i}（业务名）`, 类型: "制度文件", 期间: "2023-06~2024-09 适用版本", note: `索取理由_${i}：现有资料缺该件，无法核对对应环节把关是否执行。` };
    reg.demand(root, { ...d, source: "拟索取" });
    demands.push(d);
  }
  return { files, demands };
}

test("33+28 镜像：主表按类聚合 6 已提供＋28 拟索取，文件明细 33＋28 一文件一行，附录 94 全量双登记", async () => {
  const root = fresh();
  try {
    const { files, demands } = mirrorFixture(root);
    const items = reg.internalView(root).items.filter(reg.isExternalMaterial);
    assert.equal(items.length, 94, "机器账 94 条（33×2＋28），登记语义不动");
    const r = await renderMaterialsXlsx(root);
    assert.equal(r.ok, true);
    const { sheets } = await dumpXlsx(r.path);
    assert.deepEqual(Object.keys(sheets), [SHEET_MAIN, SHEET_DETAIL, SHEET_APPENDIX]);
    const main = sheets[SHEET_MAIN].slice(1);
    const detail = sheets[SHEET_DETAIL].slice(1);
    const app = sheets[SHEET_APPENDIX].slice(1);
    // 主表按业务类聚合：劳动合同23份＋结算单6份＋投标/社保/台账/参照件各 1 行＝6 已提供；不 inflate 件数
    assert.equal(main.filter((x) => x[4] === "已提供").length, 6, "已提供区按类聚合 6 行（23 劳动合同→1 行、6 结算单→1 行）");
    assert.equal(main.filter((x) => x[4] === "拟索取").length, 28);
    assert.equal(main.length, 34, "主表 34 行＝6＋28");
    const byName = new Map(main.map((x) => [x[1], x]));
    assert.ok(byName.has("劳动合同23份"), "劳动合同聚合一行「劳动合同23份」");
    assert.ok(byName.has("结算单6份"), "结算单聚合一行「结算单6份」");
    assert.equal(byName.get("劳动合同23份")[2], "人员用工");
    assert.equal(byName.get("结算单6份")[2], "结算付款");
    assert.match(byName.get("劳动合同23份")[5], /共23份/, "聚合摘要诚实报件数并指向明细");
    // 件数守恒：聚合类件数合计＝物理文件 33，不 inflate 不丢件
    const { classes } = aggregateMainRows(items);
    assert.equal(classes.reduce((n, c) => n + c.count, 0), 33, "聚合件数合计＝33 物理文件");
    // 文件明细一物理文件一行：每个文件词干恰出现一次（双登记合并显示）
    assert.equal(detail.length, 61, "文件明细 61 行＝33＋28");
    assert.equal(detail.filter((x) => x[4] === "已提供").length, 33, "明细已提供 33 行，双登记不得双行");
    for (const f of files) {
      const stem = f.path.split("/").pop().replace(/\.[A-Za-z0-9]+$/, "");
      assert.equal(detail.filter((x) => x[1] === stem).length, 1, `${stem} 明细恰一行`);
    }
    assert.equal(app.length, 94, "机器附录全量 94 行（含双登记）");
    // 机器列零暴露（主表＋明细）：无路径、无扩展名、状态只许人读词、itemId 末列
    for (const row of [...main, ...detail]) {
      assert.ok(!/[\\/]/.test(row[1]), `业务名称非路径：${row[1]}`);
      assert.ok(!/\.[A-Za-z0-9]{1,5}$/.test(row[1]), `业务名称去扩展名：${row[1]}`);
      assert.ok(["已提供", "拟索取", "已索取-待返回"].includes(row[4]), `状态人读词：${row[4]}`);
      assert.match(row[9], /^M-\d+$/, "itemId 末列机读尾列");
    }
    // 期间取值断言（明细取同文件 agent 登记值）
    const detailByName = new Map(detail.map((x) => [x[1], x]));
    assert.equal(detailByName.get("2023年历史项目服务时间台账")[3], "2023-06~2024-04、2024-09");
    assert.equal(detailByName.get("22年_参照件")[3], "2022-02~2023-01");
    assert.equal(detailByName.get("劳动合同_人员1")[3], "以合同载明期限为准");
    assert.equal(detailByName.get("22年_参照件")[2], "结算付款");
    assert.ok(detailByName.get("22年_参照件")[8].includes("参照"), "参照件备注含参照件说明");
    // 摘要诚实占位（S1 分析未跑）——明细逐份占位
    for (const row of detail.filter((x) => x[4] === "已提供")) assert.equal(row[5], SUMMARY_PLACEHOLDER);
    // 拟索取理由逐字（模型业务语言不许改写）——主表拟索取区
    const demandRows = main.filter((x) => x[4] === "拟索取");
    for (let i = 0; i < 28; i++) assert.equal(demandRows[i][8], demands[i].note, `索取理由_${i + 1} 逐字`);
    // 附录双登记齐全：每文件两条 itemId 都在
    const appIds = new Set(app.map((x) => x[9]));
    for (const it of items) assert.ok(appIds.has(it.itemId), `附录含 ${it.itemId}`);
    assert.ok(app.some((x) => x[1].startsWith("资料/")), "附录保留原始路径（机器投影语义不动）");
  } finally { cleanup(root); }
});

test("分析后摘要照录（S2 起自然填充，对齐旧版终版形态）", async () => {
  const root = fresh();
  try {
    reg.demand(root, { name: "资料/结算单/甲.pdf", source: "已有登记", status: "已到位" });
    const a = reg.demand(root, { name: "资料/结算单/甲.pdf", 类型: "结算付款", 期间: "2023-06", note: "结算单。", source: "已有登记", status: "已到位" });
    reg.markRead(root, a.item.itemId, {});
    reg.markAnalyzed(root, a.item.itemId, { summary: "已核对原卷：金额与台账一致" });
    const r = await renderMaterialsXlsx(root);
    const { sheets } = await dumpXlsx(r.path);
    const row = sheets[SHEET_MAIN][1];
    assert.equal(row[5], "已核对原卷：金额与台账一致", "有分析摘要照录，不再占位");
    assert.equal(row[6], "是");
    assert.equal(row[4], "已提供");
  } finally { cleanup(root); }
});
test("双扩展名实案（.pdf.pdf）：业务名剥净尾部扩展名，闸放行", async () => {
  const root = fresh();
  try {
    reg.demand(root, { name: "资料/劳动合同/劳动合同续签-固定期限-林云鹏.pdf.pdf", source: "已有登记", status: "已到位" });
    reg.demand(root, { name: "资料/劳动合同/劳动合同续签-固定期限-林云鹏.pdf.pdf", 类型: "人员用工", 期间: "以合同载明期限为准", note: "林云鹏续签件。", source: "已有登记", status: "已到位" });
    const r = await renderMaterialsXlsx(root);
    const { sheets } = await dumpXlsx(r.path);
    assert.equal(sheets[SHEET_MAIN][1][1], "劳动合同续签-固定期限-林云鹏", "双扩展名剥净");
  } finally { cleanup(root); }
});

test("身份冲突不合并：同名不同已知期间明细保留两行（与严格去重同精神），主表按类聚合，闸如实放行", async () => {
  const root = fresh();
  try {
    reg.demand(root, { name: "资料/结算单/同名.pdf", 类型: "结算付款", 期间: "2023年度", note: "2023 年度结算。", source: "已有登记", status: "已到位" });
    reg.demand(root, { name: "资料/结算单/同名.pdf", 类型: "结算付款", 期间: "2024年度", note: "2024 年度结算。", source: "已有登记", status: "已到位" });
    const groups = groupProvided(reg.internalView(root).items);
    assert.equal(groups[0].mergeable, false, "已知期间冲突不可合并");
    const r = await renderMaterialsXlsx(root);
    const { sheets } = await dumpXlsx(r.path);
    const detailProvided = sheets[SHEET_DETAIL].slice(1).filter((x) => x[4] === "已提供");
    assert.equal(detailProvided.length, 2, "明细身份冲突保留两行，不靠改名消失");
    assert.deepEqual(detailProvided.map((x) => x[3]).sort(), ["2023年度", "2024年度"]);
    const mainProvided = sheets[SHEET_MAIN].slice(1).filter((x) => x[4] === "已提供");
    assert.equal(mainProvided.length, 1, "主表同类聚合一行");
    assert.equal(mainProvided[0][1], "结算单2份");
    assert.equal(mainProvided[0][3], "2023年度、2024年度", "主表期间并集如实呈现");
  } finally { cleanup(root); }
});

test("不合格夹具被拦：拟索取理由为空 → fail-closed 不出厂（无交付件、无 tmp 残留）", async () => {
  const root = fresh();
  try {
    reg.demand(root, { name: "合同原件", 类型: "合同协议", 期间: "2023", note: "", source: "拟索取" });
    await assert.rejects(renderMaterialsXlsx(root), (e) => {
      assert.equal(e.code, HUMAN_GATE_CODE);
      assert.match(e.message, /G7索取理由/);
      assert.match(e.message, /合同原件/);
      assert.ok(Array.isArray(e.issues) && e.issues.length >= 1);
      return true;
    });
    assert.equal(existsSync(join(root, "deliverables", "资料清单.xlsx")), false, "不合格件出不了厂");
    assert.equal(existsSync(join(root, "deliverables", "资料清单.tmp.xlsx")), false, "tmp 销毁不留半成品");
  } finally { cleanup(root); }
});

test("闸逐条机检：旁路双行/原始路径/机器状态词/空白摘要/改写理由均被拦（诊断含规则与位置）", () => {
  const items = [
    { itemId: "M-001", name: "资料/劳动合同/甲.pdf", status: "已到位", 类型: "", 期间: "", note: "", summary: null, links: { programs: [], issues: [] } },
    { itemId: "M-002", name: "资料/劳动合同/甲.pdf", status: "已到位", 类型: "人员用工", 期间: "以合同载明期限为准", note: "劳动合同。", summary: null, links: { programs: [], issues: [] } },
    { itemId: "M-003", name: "合同原件", status: "拟索取", 类型: "合同协议", 期间: "2023", note: "核对合同约定", summary: null, links: { programs: [], issues: [] } },
  ];
  const strRows = (rows) => rows.map((r) => r.map((v) => String(v ?? "")));
  const mainGrid = [LIST_HEADERS, ...strRows(aggregateMainRows(items).rows)];
  const detailGrid = [LIST_HEADERS, ...strRows(projectHumanRows(items).rows)];
  const app = [LIST_HEADERS, ...items.map((it, i) => [String(i + 1), it.name, it.类型, it.期间, reg.displayStatus(it.status), it.summary ?? "", "否", "", it.note, it.itemId])];
  const base = { items, mainGrid, detailGrid, appendixGrid: app };
  assert.equal(materialsHumanGate(base).pass, true, "合格投影过闸");
  // G3 主表旁路双行（把聚合/散件行再复制一份＝inflate 回归）
  const dupMain = [mainGrid[0], mainGrid[1], mainGrid[1], ...mainGrid.slice(2)];
  const g3 = materialsHumanGate({ ...base, mainGrid: dupMain });
  assert.ok(!g3.pass && g3.issues.some((i) => i.rule === "G3按类聚合"), "主表双行被拦");
  // G3 明细旁路双行（双登记双行回归）
  const dupDetail = [detailGrid[0], detailGrid[1], detailGrid[1], ...detailGrid.slice(2)];
  assert.ok(materialsHumanGate({ ...base, detailGrid: dupDetail }).issues.some((i) => i.rule === "G3一文件一行"), "明细双行被拦");
  // G2 原始路径
  const rawPath = mainGrid.map((r, i) => (i === 1 ? [r[0], "资料/劳动合同/甲.pdf", ...r.slice(2)] : r));
  assert.ok(materialsHumanGate({ ...base, mainGrid: rawPath }).issues.some((i) => i.rule === "G2业务名称"), "路径被拦");
  // G5 机器状态词
  const machineStatus = mainGrid.map((r, i) => (i === 1 ? [r[0], r[1], r[2], r[3], "已到位", ...r.slice(5)] : r));
  assert.ok(materialsHumanGate({ ...base, mainGrid: machineStatus }).issues.some((i) => i.rule === "G5机器列"), "机器状态词被拦");
  // G6 空白摘要（明细）
  const blankSummary = detailGrid.map((r, i) => (i === 1 ? [r[0], r[1], r[2], r[3], r[4], "", ...r.slice(6)] : r));
  assert.ok(materialsHumanGate({ ...base, detailGrid: blankSummary }).issues.some((i) => i.rule === "G6摘要诚实"), "空白摘要被拦");
  // G7 改写理由（主表拟索取区）
  const rewritten = mainGrid.map((r) => (r[9] === "M-003" ? [r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], "改写后的理由", r[9]] : r));
  assert.ok(materialsHumanGate({ ...base, mainGrid: rewritten }).issues.some((i) => i.rule === "G7索取理由"), "改写理由被拦");
  // G5 附录缺双登记
  const thinApp = [app[0], app[2], app[3]];
  assert.ok(materialsHumanGate({ ...base, appendixGrid: thinApp }).issues.some((i) => i.rule === "G5机器列"), "附录丢双登记被拦");
  assert.match(formatGateIssues(g3.issues), /G3按类聚合/, "诊断格式化供派单引用");
});
// ── S1 接线：不过闸→具体诊断＋预算内重派；预算用尽停线；非人读闸错误不重试 ──
const BRIEF = "- 被审计单位：甲公司\n- 审计期间：2024\n- 审计范围：外包核查\n";
function s1Fixture(t, { renderBehavior, itemsByRequest }) {
  mkdirSync(artifacts, { recursive: true });
  const root = mkdtempSync(join(artifacts, "s1-gate-"));
  const runDir = join(root, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), BRIEF, "utf-8");
  assert.equal(acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root }).ok, true);
  const lock = acquireProjectRunLock(root, { script: "s1-human-gate-test", runDir });
  t.after(() => { lock.release(); rmSync(root, { recursive: true, force: true }); });
  const calls = { dispatch: [], render: 0 };
  const deps = {
    openRun: async () => ({ close: async () => {} }),
    dispatch: async (run, agent, prompt, opts) => {
      { const _rb = handleReviewDispatch(agent, opts.requestId, prompt); if (_rb) { calls.dispatch.push({ agent, prompt, requestId: opts.requestId }); return _rb; } } // A3 复核假回执
      calls.dispatch.push({ agent, prompt, requestId: opts.requestId });
      mkdirSync(join(root, "deliverables"), { recursive: true });
      writeFileSync(join(root, "deliverables", "审计通知书.docx"), Buffer.alloc(4096, 65));
      const items = itemsByRequest(opts.requestId);
      return { status: "done", conversationId: "fake", requestId: opts.requestId, answer: JSON.stringify({ segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items, done: true }) };
    },
    answerText: async (run, settled) => settled.answer,
    reviewDeliverable: async () => ({ awaitingClearance: true, approved: false }),
    renderMaterialsXlsx: async () => { calls.render++; return renderBehavior(calls.render, root); },
    now: Date.now,
  };
  return { root, runDir, calls, run: () => runFlow2S1Service(["--project-root", root, "--run-dir", runDir], deps, lock) };
}
const gateError = () => Object.assign(
  new Error(`资料清单.xlsx 人读出口闸 FAIL：\n- [G7索取理由] 主表第1行：拟索取「合同原件」备注（索取理由）不得为空`),
  { code: HUMAN_GATE_CODE, issues: [{ rule: "G7索取理由", where: "主表第1行", detail: "拟索取「合同原件」备注（索取理由）不得为空" }] },
);
const fakeRenderOk = (root) => { mkdirSync(join(root, "deliverables"), { recursive: true }); writeFileSync(join(root, "deliverables", "资料清单.xlsx"), "fake-xlsx"); };

test("S1 不过闸：带具体诊断预算内重派（hrc-r1），补正后过闸完成", async (t) => {
  const f = s1Fixture(t, {
    renderBehavior: (n, root) => { if (n === 1) throw gateError(); fakeRenderOk(root); },
    itemsByRequest: (rid) => rid.includes("hrc-r1")
      ? [{ name: "合同原件", 类型: "合同协议", 期间: "2023", note: "核对合同约定", existing: false }]
      : [{ name: "合同原件", 类型: "合同协议", 期间: "2023", note: "", existing: false }],
  });
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(f.calls.dispatch.filter((c) => String(c.requestId).startsWith("flow2-s1:notice-draft")).length, 2, "首派＋预算内返工一次（复核双岗不计入此口径）"); // A3
  assert.equal(f.calls.dispatch[1].requestId, "flow2-s1:notice-draft:hrc-r1");
  assert.match(f.calls.dispatch[1].prompt, /G7索取理由/, "具体诊断进派单");
  assert.match(f.calls.dispatch[1].prompt, /只改被点项/, "返工范围受限");
  const it = reg.list(f.root).find((x) => x.name === "合同原件");
  assert.ok(it.note.includes("核对合同约定"), "补正理由落账（demand 追加，不改账语义）");
});

test("S1 预算用尽（2 轮返工仍不过）：fail-closed 停线交人工，不无限重派", async (t) => {
  const f = s1Fixture(t, {
    renderBehavior: () => { throw gateError(); },
    itemsByRequest: () => [{ name: "合同原件", 类型: "合同协议", 期间: "2023", note: "", existing: false }],
  });
  await assert.rejects(f.run(), (e) => {
    assert.equal(e.code, HUMAN_GATE_CODE);
    assert.match(e.message, /2 轮返工仍未过/);
    assert.match(e.message, /G7索取理由/);
    return true;
  });
  assert.equal(f.calls.dispatch.length, 3, "首派＋2 轮返工，预算封顶");
  assert.equal(existsSync(join(f.root, "deliverables", "资料清单.xlsx")), false, "不合格件出不了厂");
});

test("S1 非人读闸错误（机读漂移/渲染故障）：照旧停线，不走业务闸重派", async (t) => {
  const f = s1Fixture(t, {
    renderBehavior: () => { throw new Error("资料清单.xlsx 机读闸 FAIL：行数不符"); },
    itemsByRequest: () => [{ name: "合同原件", note: "核对合同约定", existing: false }],
  });
  await assert.rejects(f.run(), /机读闸 FAIL/);
  assert.equal(f.calls.dispatch.length, 1, "不重派");
});