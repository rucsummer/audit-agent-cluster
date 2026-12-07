// 仅用合成台账；身份不明或事实冲突不能靠改名消失，派生交付件不得写回主册。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as reg from "../src/materials-registry.mjs";
import { renderMaterialsXlsx, dumpXlsx } from "../scripts/render-materials-xlsx.mjs";

const artifacts = join(dirname(fileURLToPath(import.meta.url)), "_artifacts", "merge-20261122");
const at = "2026-01-01T00:00:00.000Z";
const ledger = (root) => join(root, reg.LEDGER_DIR, reg.LEDGER_FILE);
function fresh(t) {
  mkdirSync(artifacts, { recursive: true });
  const root = mkdtempSync(join(artifacts, "fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  reg.init(root, { now: at });
  return root;
}
function material(itemId, name, extra = {}) {
  return {
    itemId, name, source: "合成来源", note: "", 类型: "", 期间: "", form: "",
    status: "已到位", agent: null, summary: null, slices: 0,
    links: { programs: [], issues: [] },
    receipts: { requestedAt: null, requestedBy: null, receivedAt: at, read: [], analyzed: [] },
    createdAt: at, updatedAt: at, ...extra,
  };
}
function seed(root, items) {
  const rec = JSON.parse(readFileSync(ledger(root), "utf8"));
  rec.items = items;
  rec.nextSeq = items.length + 1;
  writeFileSync(ledger(root), JSON.stringify(rec, null, 2));
}

// 删除年度或整个括号、吞掉供应商主体、把订单映射结算单都会触发这些反例。
test("规范键保留年度、月份、括号身份和主体，仅剥数量", () => {
  const k = reg.canonicalMaterialKey;
  assert.equal(k("22年_某参照_历史参照.xlsx"), "22年某参照历史参照");
  assert.equal(k("劳动合同（共23份）.pdf"), "劳动合同");
  for (const [a, b] of [
    ["22年_某参照_历史参照.xlsx", "23年_某参照_历史参照.xlsx"],
    ["2023年度采购结算单", "2024年度采购结算单"],
    ["结算单（2023年度）", "结算单（2024年度）"],
    ["结算单（2023年1月）", "结算单（2023年2月）"],
    ["结算单（2023-1-12）", "结算单（2023-11-2）"],
    ["结算单（2023.1.12）", "结算单（2023.11.2）"],
    ["结算单（2023/1/12）", "结算单（2023/11/2）"],
    ["资料/2023年/结算单.pdf", "资料/2024年/结算单.pdf"],
    ["投标文件（甲公司2023年度项目）", "投标文件（乙公司2023年度项目）"],
    ["试点项目劳动合同", "劳动合同"],
    ["劳动合同（甲公司）", "劳动合同（乙公司）"],
    ["采购订单", "采购结算单"],
    ["PO单", "结算单"],
  ]) assert.notEqual(k(a), k(b), `${a} ≠ ${b}`);
  assert.equal(k("PO单"), "采购订单");
  assert.equal(k("资料/结算单.pdf"), k("采购结算单6份（含采购订单）"));
});

const identities = [
  ["不同显式期间", { 期间: "2023年度" }, { 期间: "2024年度" }],
  ["已知期间与未知期间", { 期间: "2023年度" }, {}],
  ["未知期间与已知期间", {}, { 期间: "2024年度" }],
  ["不同显式类型", { 类型: "采购订单" }, { 类型: "结算凭证" }],
];
for (const [label, a, b] of identities) {
  test(`demand 不合并同名${label}`, (t) => {
    const root = fresh(t);
    const first = reg.demand(root, { name: "结算资料", ...a });
    const second = reg.demand(root, { name: "结算资料", ...b });
    assert.equal(second.reused, false);
    assert.notEqual(second.item.itemId, first.item.itemId);
    assert.equal(reg.list(root).length, 2);
  });
  test(`reconcile 不合并同名${label}`, (t) => {
    const root = fresh(t);
    seed(root, [material("M-001", "结算资料", a), material("M-002", "结算资料", b)]);
    assert.equal(reg.reconcile(root).merged.length, 0);
    assert.equal(reg.list(root).length, 2);
  });
}

test("不同年度条目在 demand 和 reconcile 后均独立", (t) => {
  const root = fresh(t);
  reg.demand(root, { name: "结算单（2023年度）" });
  reg.demand(root, { name: "结算单（2024年度）" });
  assert.equal(reg.list(root).length, 2);
  assert.equal(reg.reconcile(root).merged.length, 0);
});

test("demand 不把日期数字拼接后相同的资料合并", (t) => {
  const root = fresh(t);
  const first = reg.demand(root, { name: "结算单（2023-1-12）" });
  const second = reg.demand(root, { name: "结算单（2023-11-2）" });
  assert.equal(second.reused, false);
  assert.notEqual(second.item.itemId, first.item.itemId);
  assert.equal(reg.list(root).length, 2);
});

test("reconcile 不退役不同日期的资料", (t) => {
  const root = fresh(t);
  seed(root, [material("M-001", "结算单（2023-1-12）"), material("M-002", "结算单（2023-11-2）")]);
  assert.equal(reg.reconcile(root).merged.length, 0);
  assert.equal(reg.list(root).length, 2);
});

test("demand 显示名升级不丢已分析证据，并保留关联和来源", (t) => {
  const root = fresh(t);
  const id = reg.demand(root, { name: "资料/结算单", status: "已到位", source: "原卷" }, { now: at }).item.itemId;
  reg.markRead(root, id, { now: at, receipt: { jobId: "read-original", file: "资料/结算单" } });
  reg.markAnalyzed(root, id, { now: at, summary: "已核对原卷", receipt: { jobId: "analyze-original" }, links: { programs: ["P01"] } });
  const result = reg.demand(root, { name: "采购结算单6份", source: "缺口复用", links: { programs: ["P02"], issues: ["I01"] } });
  assert.equal(result.reused, true);
  const it = reg.get(root, id);
  assert.equal(it.name, "采购结算单6份");
  assert.equal(it.status, "已分析");
  assert.equal(it.summary, "已核对原卷");
  assert.deepEqual(it.receipts.analyzed, [{ at, jobId: "analyze-original" }]);
  assert.deepEqual(it.links, { programs: ["P01", "P02"], issues: ["I01"] });
  assert.equal(it.source, "原卷");
  assert.ok(it.origins.some((entry) => entry.source === "缺口复用"));
});

test("reconcile 高状态胜出，语义名只升级显示，回执/摘要/切片/关联均保全", async (t) => {
  const root = fresh(t);
  seed(root, [
    material("M-001", "资料/结算单", {
      source: "已核实原卷", status: "已分析", summary: "已核对原卷", slices: 3,
      links: { programs: ["P01"], issues: ["I01"], evidence: ["E01"] },
      receipts: { requestedAt: at, requestedBy: "原请求人", receivedAt: at,
        read: [{ at, jobId: "read-original", file: "资料/结算单" }],
        analyzed: [{ at, jobId: "analyze-original", result: "核对完成" }] },
    }),
    material("M-002", "采购结算单6份", {
      status: "已读", source: "语义补登", summary: "低状态备注", slices: 1,
      note: "补充索引", 类型: "结算凭证", links: { programs: ["P02"], issues: [], evidence: ["E02"] },
      receipts: { requestedAt: null, requestedBy: null, receivedAt: at,
        read: [{ at, jobId: "read-second" }], analyzed: [] },
    }),
  ]);
  const result = reg.reconcile(root, { now: at });
  assert.deepEqual(result.merged.map(({ from, into }) => [from, into]), [["M-002", "M-001"]]);
  const it = reg.list(root)[0];
  assert.equal(it.name, "采购结算单6份");
  assert.equal(it.status, "已分析");
  assert.equal(it.summary, "已核对原卷");
  assert.equal(it.slices, 3, "不得把无法证明互异的切片计数相加");
  assert.equal(it.类型, "结算凭证");
  assert.equal(it.receipts.requestedBy, "原请求人");
  assert.deepEqual(it.receipts.analyzed, [{ at, jobId: "analyze-original", result: "核对完成" }]);
  assert.deepEqual(it.receipts.read.map((r) => r.jobId), ["read-original", "read-second"]);
  assert.deepEqual(it.links, { programs: ["P01", "P02"], issues: ["I01"], evidence: ["E01", "E02"] });
  assert.equal(it.source, "已核实原卷");
  assert.ok(it.origins.some((entry) => entry.itemId === "M-002" && entry.source === "语义补登" && entry.summary === "低状态备注"));
  assert.equal(reg.get(root, "M-002").mergeInto, "M-001");
  const before = readFileSync(ledger(root), "utf8");
  assert.equal(reg.reconcile(root).merged.length, 0);
  assert.equal(readFileSync(ledger(root), "utf8"), before, "幂等不写回");
  const rendered = await renderMaterialsXlsx(root);
  const { sheets } = await dumpXlsx(rendered.path);
  assert.equal(sheets.资料清单[1][5], "已核对原卷");
  assert.equal(sheets.资料清单[1][6], "是");
});

for (const [label, extraA, extraB] of [
  ["同级分析摘要冲突", { status: "已分析", summary: "结论甲" }, { status: "已分析", summary: "结论乙" }],
  ["同一回执标识事实冲突", { receipts: { read: [{ jobId: "same", result: "甲" }], analyzed: [] } }, { receipts: { read: [{ jobId: "same", result: "乙" }], analyzed: [] } }],
  ["显式受众冲突", { audience: reg.AUDIENCE.AUDITEE }, { audience: reg.AUDIENCE.INTERNAL }],
  ["关联标量冲突", { links: { programs: [], issues: [], evidenceVersion: "甲" } }, { links: { programs: [], issues: [], evidenceVersion: "乙" } }],
]) {
  test(`reconcile ${label}保留两项`, (t) => {
    const root = fresh(t);
    seed(root, [material("M-001", "资料/结算单", extraA), material("M-002", "采购结算单6份", extraB)]);
    assert.equal(reg.reconcile(root).merged.length, 0);
    assert.equal(reg.list(root).length, 2);
  });
}

test("退役防复活与期间隔离并存", (t) => {
  const root = fresh(t);
  const a = reg.demand(root, { name: "结算资料", 期间: "2023年度" });
  reg.retire(root, a.item.itemId, { reason: "用户剔除" });
  assert.equal(reg.demand(root, { name: "结算资料", 期间: "2023年度" }).retired, true);
  const different = reg.demand(root, { name: "结算资料", 期间: "2024年度" });
  assert.equal(different.reused, false);
  assert.equal(reg.list(root).length, 1);
});

test("只有明确审计工作资料归内部，业务系统字典/任务书/复核表仍可外发", () => {
  for (const name of ["ERP业务系统数据字典", "数据字典", "供应商项目任务书", "采购付款复核表"]) {
    assert.equal(reg.classifyAudience(name), reg.AUDIENCE.AUDITEE, name);
  }
  assert.equal(reg.classifyAudience("审计团队任务书及配套数据字典"), reg.AUDIENCE.INTERNAL);
  assert.equal(reg.classifyAudience("审计工作底稿"), reg.AUDIENCE.INTERNAL);
});

function legacy(root) {
  seed(root, [
    material("M-001", "审计团队任务书"),
    material("M-002", "ERP业务系统数据字典"),
    material("M-003", "审计团队任务书", { audience: reg.AUDIENCE.AUDITEE }),
    material("M-004", "对接人联系方式"),
    material("M-005", "供应商项目任务书"),
  ]);
}

test("externalView 缺受众只读分类，尊重显式受众且隐藏内部字段", (t) => {
  const root = fresh(t);
  legacy(root);
  const before = readFileSync(ledger(root), "utf8");
  const view = reg.externalView(root);
  assert.deepEqual(view.items.map((i) => i.itemId), ["M-002", "M-003", "M-005"]);
  assert.ok(view.items.every((i) => !('summary' in i) && !('receipts' in i) && !('links' in i)));
  assert.equal(readFileSync(ledger(root), "utf8"), before);
});

test("xlsx 旧册只读分类并真实回读，不渲染审计内部件、不排业务字典", async (t) => {
  const root = fresh(t);
  legacy(root);
  const before = readFileSync(ledger(root), "utf8");
  const result = await renderMaterialsXlsx(root);
  assert.equal(result.count, 3);
  const { sheets } = await dumpXlsx(result.path);
  assert.deepEqual(sheets.资料清单.slice(1).map((row) => row[9]), ["M-002", "M-003", "M-005"]);
  assert.equal(readFileSync(ledger(root), "utf8"), before, "渲染不得改主册/版本/历史");
});

test("reconcile 不覆盖用户显式外部受众", (t) => {
  const root = fresh(t);
  seed(root, [material("M-001", "审计团队任务书", { audience: reg.AUDIENCE.AUDITEE })]);
  reg.reconcile(root);
  assert.equal(reg.get(root, "M-001").audience, reg.AUDIENCE.AUDITEE);
});

test("提及审计组的业务资料不等于审计组工作文档", () => {
  assert.equal(reg.classifyAudience("提供给审计组的ERP业务系统数据字典"), reg.AUDIENCE.AUDITEE);
});

test("退役语义重定向不能吞掉显式受众冲突", (t) => {
  const root = fresh(t);
  const from = reg.demand(root, { name: "原登记结算凭证", audience: reg.AUDIENCE.AUDITEE }).item.itemId;
  const target = reg.demand(root, { name: "已清洗结算凭证", audience: reg.AUDIENCE.INTERNAL }).item.itemId;
  reg.retire(root, from, { reason: "明确语义映射", mergeInto: target });
  const before = readFileSync(ledger(root), "utf8");
  const again = reg.demand(root, { name: "原登记结算凭证", audience: reg.AUDIENCE.AUDITEE });
  assert.equal(again.retired, true);
  assert.equal(again.item.itemId, from);
  assert.equal(readFileSync(ledger(root), "utf8"), before);
});
