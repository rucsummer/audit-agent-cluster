// 资料主清单全局去重/合并/受众机制测试（2026-11-21 用户裁定）：
// 多 agent 不同命名收敛同一条；审计内部件不入外发清单；reconcile 只按规范键全等合并（防误并不同资料）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as reg from "../src/materials-registry.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "mat-canon-"));

test("canonicalMaterialKey：路径/扩展名/括号注记/数量后缀/限定前缀/同义词归一", () => {
  const k = reg.canonicalMaterialKey;
  assert.equal(k("资料/结算单"), k("采购结算单6份（含采购订单）"), "路径名≡语义名（结算单）");
  assert.equal(k("采购结算单（含PO单）6份"), k("采购结算单6份（含采购订单）"), "括号注记+PO单同义");
  assert.equal(k("资料/劳动合同"), k("派驻人员劳动合同23份"), "路径≡语义（劳动合同）");
  assert.notEqual(k("资料/投标文件"), k("投标文件（示例集团贸易公司2023年度IT服务外包项目）"), "主体与年度不是可删除的注记");
  assert.notEqual(k("投标文件（示例集团贸易公司2023年度IT服务外包项目）"), k("投标文件（示例集团贸易公司2024年度IT服务外包项目）"), "不同年度项目不得合并");
  assert.notEqual(k("投标文件（甲公司2023年度IT服务外包项目）"), k("投标文件（乙公司2023年度IT服务外包项目）"), "不同主体项目不得合并");
  assert.equal(k("22年_某参照_历史参照.xlsx"), "22年某参照历史参照", "扩展名+标点剥离但保留年度");
  assert.notEqual(k("22年_某参照_历史参照.xlsx"), k("23年_某参照_历史参照.xlsx"), "不同年度不得合并");
  assert.equal(k("派驻人员社会保险个人参保证明"), k("派驻人员社保个人参保证明"), "社会保险与社保按既有同义词映射");
});

test("canonicalMaterialKey 安全：不同资料不被归一为同键", () => {
  const k = reg.canonicalMaterialKey;
  assert.notEqual(k("劳动合同"), k("简历"), "劳动合同≠简历");
  assert.notEqual(k("采购结算单"), k("采购合同"), "结算单≠合同");
  assert.notEqual(k("尚未提供劳动合同的派驻人员劳动合同"), k("派驻人员劳动合同23份"), "尚缺合同≠在卷合同（键不同）");
  assert.notEqual(k("各期结算的审核审批记录"), k("付款审批单"), "结算审批≠付款审批");
});

test("classifyAudience：审计内部工作文档识别；采购方留存；默认被审计单位", () => {
  assert.equal(reg.classifyAudience("审计团队任务书及配套复核表、数据字典"), reg.AUDIENCE.INTERNAL);
  assert.equal(reg.classifyAudience("资料/审计团队任务包"), reg.AUDIENCE.INTERNAL);
  assert.equal(reg.classifyAudience("审计业务逻辑"), reg.AUDIENCE.INTERNAL);
  assert.equal(reg.classifyAudience("采购结算单6份"), reg.AUDIENCE.AUDITEE);
  assert.equal(reg.classifyAudience("供应商准入审查记录", "采购方留存，请书面告知留存单位"), reg.AUDIENCE.PROCUREMENT);
  // 沟通协调事项（通用）：对接人/联络人/访谈安排不入资料清单；访谈提纲/记录等文书仍属资料
  assert.equal(reg.classifyAudience("对接人与资料提供联络人的姓名、职务、联系方式"), reg.AUDIENCE.COORDINATION);
  assert.equal(reg.classifyAudience("访谈安排（信息化管理、采购、用工管理等相关人员）"), reg.AUDIENCE.COORDINATION);
  assert.equal(reg.classifyAudience("访谈提纲"), reg.AUDIENCE.AUDITEE, "访谈提纲是文书资料，不属沟通协调");
});

test("demand 全局去重：多 agent 不同命名收敛同一条 + 路径名升级语义名", () => {
  const root = fresh();
  try {
    reg.init(root);
    const a = reg.demand(root, { name: "采购结算单（含PO单）6份", status: "已到位", source: "已有登记" });
    const b = reg.demand(root, { name: "资料/结算单", status: "已到位", source: "已有登记" }); // 路径名
    const c = reg.demand(root, { name: "采购结算单6份（含采购订单）", status: "已到位", source: "S3缺口" }); // 另一 agent 语义名
    assert.equal(a.reused, false);
    assert.equal(b.reused, true, "路径名命中复用");
    assert.equal(c.reused, true, "另一 agent 语义名命中复用");
    assert.equal(b.item.itemId, a.item.itemId);
    assert.equal(c.item.itemId, a.item.itemId);
    const items = reg.list(root);
    assert.equal(items.length, 1, "三份命名只登一条");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("demand 自动受众分类 + 外发视图过滤审计内部件", () => {
  const root = fresh();
  try {
    reg.init(root);
    reg.demand(root, { name: "审计团队任务书及配套复核表、数据字典", status: "已到位" });
    reg.demand(root, { name: "采购结算单6份", status: "已到位" });
    reg.demand(root, { name: "信息技术服务外包合同正本", status: "拟索取" });
    reg.demand(root, { name: "对接人与资料提供联络人的姓名、职务、联系方式", status: "拟索取" }); // 沟通协调，不入清单
    const ext = reg.externalView(root);
    assert.equal(ext.items.length, 2, "外发清单不含审计内部任务书与沟通协调事项");
    assert.ok(!ext.items.some((i) => i.name.includes("任务书")), "任务书被过滤");
    assert.ok(!ext.items.some((i) => i.name.includes("对接人")), "对接人沟通协调被过滤");
    const intern = reg.internalView(root);
    assert.equal(intern.items.length, 4, "内部视图仍全量可追溯");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reconcile：规范键全等合并 existing 重复（retire+mergeInto 留痕），winner 取语义名", () => {
  const root = fresh();
  try {
    reg.init(root);
    // 直接构造重复（绕过 demand 去重，模拟历史多源台账）
    const rec = JSON.parse(readFileSync(join(root, "资料清单", "主清单.json"), "utf-8"));
    const mk = (id, name, status) => ({ itemId: id, name, status, source: "已有登记", note: "", 类型: "", 期间: "", form: "", agent: null, summary: null, slices: 0, links: { programs: [], issues: [] }, receipts: { requestedAt: null, requestedBy: null, receivedAt: null, read: [], analyzed: [] }, createdAt: "t", updatedAt: "t" });
    rec.items.push(mk("M-001", "采购结算单（含PO单）6份", "已到位"));
    rec.items.push(mk("M-002", "资料/结算单", "已到位"));
    rec.items.push(mk("M-003", "采购结算单6份（含采购订单）", "已到位"));
    rec.nextSeq = 4;
    writeFileSync(join(root, "资料清单", "主清单.json"), JSON.stringify(rec, null, 2));
    const r = reg.reconcile(root);
    assert.equal(r.merged.length, 2, "三条结算单合并掉两条");
    const active = reg.list(root).filter((i) => !i.retired);
    assert.equal(active.length, 1, "只剩一条结算单");
    assert.equal(active[0].name, "采购结算单（含PO单）6份", "winner 取语义名（非路径）");
    const retired = reg.list(root, { includeRetired: true }).filter((i) => i.retired);
    assert.ok(retired.every((i) => i.mergeInto === "M-001"), "loser 留 mergeInto 痕迹");
    // 幂等
    const r2 = reg.reconcile(root);
    assert.equal(r2.merged.length, 0, "再跑无新合并");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("reconcile 安全反例：在卷合同与尚缺合同不被误并（键不同）", () => {
  const root = fresh();
  try {
    reg.init(root);
    reg.demand(root, { name: "派驻人员劳动合同23份", status: "已到位" });
    reg.demand(root, { name: "尚未提供劳动合同的派驻人员劳动合同", status: "拟索取" });
    const r = reg.reconcile(root);
    assert.equal(r.merged.length, 0, "在卷23份与尚缺合同是不同资料，不合并");
    assert.equal(reg.list(root).filter((i) => !i.retired).length, 2, "两条都保留");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("demand 防复活：重登已退役名不新建（剔除尊重；mergeInto 重定向活条目）", () => {
  const root = fresh();
  try {
    reg.init(root);
    const a = reg.demand(root, { name: "采购结算单6份", status: "已到位" });
    const b = reg.demand(root, { name: "派驻人员社会保险个人参保证明", status: "已到位" });
    // 剔除 a（无 mergeInto，模拟某参照剔除）；合并 b→a 之外另设：b mergeInto a
    reg.retire(root, a.item.itemId, { reason: "用户剔除" });
    const b2 = reg.demand(root, { name: "派驻人员社保证明", status: "已到位" }); // 另一条活资料（合并目标）
    reg.retire(root, b.item.itemId, { reason: "语义合并", mergeInto: b2.item.itemId });
    const before = reg.list(root, { includeRetired: true }).length;
    // 重登已剔除的 a 名 → 不复活
    const ra = reg.demand(root, { name: "采购结算单（含PO单）6份", status: "已到位" });
    assert.equal(ra.retired, true, "剔除项重登返回 retired，不复活");
    // 重登已合并的 b 名 → 重定向到 b2
    const rb = reg.demand(root, { name: "派驻人员社会保险个人参保证明", status: "已到位" });
    assert.equal(rb.item.itemId, b2.item.itemId, "mergeInto 重定向到活条目");
    assert.equal(reg.list(root, { includeRetired: true }).length, before, "条目数不增（无复活）");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
