// 资料清单列结构 fail-closed 断言（2026-11-08 用户裁定）：产出表头必须==契约 §② 九列+itemId 机读尾列，
// 列缺失/自创列/顺序错即测试失败。防"实现与契约脱节存活一周"重演——列结构以契约 §② 为单一事实源。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderMaterialsXlsx, dumpXlsx } from "../scripts/render-materials-xlsx.mjs";
import * as reg from "../src/materials-registry.mjs";

// 契约 §② 九列（顺序严格）+ itemId 机读尾列——单一事实源
const CONTRACT_NINE = ["序号", "资料名称(原始文件)", "类型", "期间/口径", "到位状态", "摘要", "已分析", "关联程序/疑点", "备注", "itemId"];
// 契约明令禁止的契约外列（历史脱节根因）
const FORBIDDEN = ["用途说明", "期望提供形式", "来源"];

test("资料清单表头 == 契约九列且顺序一致（fail-closed 列断言）", async () => {
  const t = mkdtempSync(join(tmpdir(), "mat-col-"));
  try {
    mkdirSync(join(t, "资料清单"), { recursive: true });
    reg.init(t);
    reg.demand(t, { name: "服务合同正本及补充协议", 类型: "合同协议", 期间: "2023-06~2024-09", note: "确定服务范围", status: "拟索取" });
    reg.demand(t, { name: "投标文件及全部附件", 类型: "采购程序", 期间: "2023-05", note: "投标响应核对", status: "拟索取" });

    const r = await renderMaterialsXlsx(t);
    assert.equal(r.ok, true);

    const { sheets } = await dumpXlsx(r.path);
    const names = Object.keys(sheets);
    assert.deepEqual(names, ["资料清单", "文件明细", "机器附录"], "人读主表＋文件明细＋机器附录三 sheet（2026-11-28 人读化裁定，2026-11-29 按类聚合扩面，契约§②）");
    assert.deepEqual(sheets["机器附录"][0], CONTRACT_NINE, "机器附录表头==契约十列（全量原始投影）");
    const header = sheets["资料清单"][0];

    // fail-closed 列断言：表头必须逐字==契约九列+itemId
    assert.deepEqual(header, CONTRACT_NINE, `表头必须==契约九列+itemId 且顺序一致。实际：${JSON.stringify(header)}`);

    // 契约外列禁止出现
    for (const bad of FORBIDDEN) {
      assert.ok(!header.includes(bad), `契约外列「${bad}」禁止出现`);
    }
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

test("到位状态走 STATUS_DISPLAY 映射（拟索取如实呈现）", async () => {
  const t = mkdtempSync(join(tmpdir(), "mat-col-"));
  try {
    mkdirSync(join(t, "资料清单"), { recursive: true });
    reg.init(t);
    reg.demand(t, { name: "资料A", status: "拟索取", note: "核对资料A对应环节（人读闸：索取理由必填）" });
    reg.demand(t, { name: "资料B", status: "已到位" });
    const c = reg.demand(t, { name: "资料C", status: "已到位" });
    reg.markRead(t, c.item.itemId, {}); reg.markAnalyzed(t, c.item.itemId, { summary: '已通读' });  // demand 只收拟索取/已到位，已分析靠状态迁移
    const r = await renderMaterialsXlsx(t);
    const { sheets } = await dumpXlsx(r.path);
    const rows = sheets["资料清单"];
    const stCol = CONTRACT_NINE.indexOf("到位状态");
    assert.equal(rows[1][stCol], "已提供", "已到位→已提供（已提供区在前，一物理文件一行）");
    assert.equal(rows[2][stCol], "已提供", "已分析→已提供");
    assert.equal(rows[3][stCol], "拟索取", "拟索取如实呈现（拟索取区在后）");
    assert.equal(rows[1][5], "待S2实读后补", "S1 未分析摘要诚实占位，不得空白假象");
    assert.equal(rows[2][5], "已通读", "已分析摘要照录");
    const app = sheets["机器附录"];
    assert.deepEqual(app.slice(1).map((r) => r[9]), ["M-001", "M-002", "M-003"], "机器附录保留主清单原序全量投影");
    assert.equal(app[1][stCol], "拟索取", "附录状态映射与主清单一致");
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

test("缺口 demand 幂等：同一规范资料名登记两次只新增一行、第二次 reused、note 追加", async () => {
  const t = mkdtempSync(join(tmpdir(), "mat-gap-"));
  try {
    mkdirSync(join(t, "资料清单"), { recursive: true });
    reg.init(t);
    // 结构化缺口（agent 新回执格式）→ 规范资料名
    const gm = reg.gapToMaterial({ 资料名: "结算单原件", 类型: "结算付款", 期间: "2023-06~2024-09", 缺什么: "合计行大小写一致性原件定值", 找谁要: "被审计单位" }, { programId: "P01", checkId: "P01-C1", source: "S3 核查缺口" });
    assert.ok(gm.name.includes("结算单原件"), "提炼出规范资料名");
    assert.ok(gm.name.length >= 6, "规范名 ≥6 字（查重兜得住）");
    const r1 = reg.demand(t, { name: gm.name, note: gm.note, 类型: gm.类型, 期间: gm.期间, source: "S3 核查缺口" });
    const r2 = reg.demand(t, { name: gm.name, note: "P02/P02-C4｜另一处也缺同批", 类型: gm.类型, 期间: gm.期间, source: "S3 核查缺口" });
    const count = reg.internalView(t).items.length;
    assert.equal(count, 1, `同一规范资料名登记两次只新增一行，实际 ${count}`);
    assert.equal(r2.reused ?? r2.merged ?? false, true, "第二次 reused/merged=true");
    const item = reg.internalView(t).items[0];
    assert.ok((item.note ?? "").includes("P02"), "note 正确追加第二处缺口上下文");
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

test("B 方案全链：队列→scribe 消费逻辑→台账归并（同义需求只增一行）", async () => {
  const t = mkdtempSync(join(tmpdir(), "mat-chain-"));
  try {
    mkdirSync(join(t, "资料清单"), { recursive: true });
    reg.init(t);
    // 假队列：两条字面不同但语义同批的缺口（S3 单元登记）
    reg.enqueueGap(t, { gap: { 资料名: "结算单原件", 期间: "2023-06~2024-09", 缺什么: "合计行大小写一致性原件定值" }, programId: "P01", checkId: "P01-C1", source: "S3 核查缺口", agent: "business-analyst" });
    reg.enqueueGap(t, { gap: { 资料名: "结算单原件", 期间: "2023-06~2024-09", 缺什么: "表头合同编号与联系人原件定值" }, programId: "P02", checkId: "P02-C4", source: "S3 核查缺口", agent: "business-analyst" });
    const pending = reg.readGapQueue(t, { status: "待处理" });
    assert.equal(pending.length, 2, "队列登记 2 条");
    // 模拟 scribe 消费：逐条 gapToMaterial 提炼 → demand 落账 → markGapProcessed
    for (const q of pending) {
      const gm = reg.gapToMaterial(q.gap, { programId: q.programId, checkId: q.checkId, source: q.source });
      reg.demand(t, { name: gm.name, note: gm.note, 类型: gm.类型, 期间: gm.期间, source: q.source });
      reg.markGapProcessed(t, q.gapId, { result: "已落账" });
    }
    const items = reg.internalView(t).items;
    assert.equal(items.length, 1, `同义需求归并后只增一行，实际 ${items.length}`);
    assert.ok((items[0].note ?? "").includes("P01") || (items[0].note ?? "").includes("P02"), "note 含涉及程序");
    // 队列标记已处理
    const after = reg.readGapQueue(t).filter((q) => q.status === "待处理");
    assert.equal(after.length, 0, "队列全部标记已处理");
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});
