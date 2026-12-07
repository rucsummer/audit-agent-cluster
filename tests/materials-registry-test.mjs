// 资料主清单 selftest（零模型：mkdtemp 隔离夹具，方案 §4.1 语义逐条断言）
// 覆盖：状态机守卫（未到位不可标已读 / 未读不可标已分析）、双视图同源派生一致、
// 切片挂回原件计数、version 单调 + 审计行、同状态重复标记幂等 reused、需求重复登记幂等。
// 运行：node tests/materials-registry-test.mjs
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as reg from "../src/materials-registry.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const root = () => mkdtempSync(join(tmpdir(), "matreg-"));

// ── 建册与 demand ──
{
  const r = root();
  const i1 = reg.init(r);
  ok("init 建册 version=1", i1.ok && i1.record.version === 1 && !i1.reused);
  const i2 = reg.init(r);
  ok("init 幂等（复用现册不翻倍 version）", i2.reused === true && i2.record.version === 1);

  const d1 = reg.demand(r, { name: "银行开户清单", note: "全量流水核对用" });
  ok("demand 默认拟索取", d1.ok && d1.item.status === "拟索取" && d1.item.itemId === "M-001");
  const d2 = reg.demand(r, { name: "银行开户清单", note: "重复登记同-name+source" });
  ok("同 name+source 重复 demand 幂等复用（不产 M-002）", d2.reused === true && d2.item.itemId === "M-001");
  const d3 = reg.demand(r, { name: "银行开户清单", source: "已有登记", status: "已到位" });
  ok("同 name 异 source 也幂等复用（2026-10-25 查重裁定：按名称查重，不追加；旧断言误写成 name+source 键）", d3.ok && d3.reused === true && d3.item.itemId === "M-001");
  ok("缺 name 的 demand 返回 {ok:false} 不抛", reg.demand(r, {}).ok === false);
  ok("初始状态非法被拒", reg.demand(r, { name: "X", status: "已分析" }).ok === false);
  rmSync(r, { recursive: true, force: true });
}

// ── 状态机守卫：违规一律 {ok:false,reason}，不抛 ──
{
  const r = root();
  reg.init(r);
  const a = reg.demand(r, { name: "会议纪要汇编" }); // 拟索取
  const b = reg.demand(r, { name: "科目余额表", status: "已到位" }); // 直登已到位（已有原件）

  const rd = reg.markRead(r, a.item.itemId);
  ok("未到位不可标已读（拟索取→拒，理由点名）", rd.ok === false && /未到位不可标已读/.test(rd.reason));
  const ra = reg.markAnalyzed(r, b.item.itemId, { summary: "没读就填摘要" });
  ok("未读不可标已分析（已到位→拒）", ra.ok === false && /未读不可标已分析/.test(ra.reason));

  ok("跳过已索取直接标到位被拒（三种记录不混同）", reg.markReceived(r, a.item.itemId).ok === false);
  ok("markRequested 从已到位状态被拒", reg.markRequested(r, b.item.itemId).ok === false);
  ok("未知 itemId 返回 {ok:false}", reg.markRead(r, "M-999").ok === false);

  // 正常链：拟索取→已索取→已到位→已读→已分析
  ok("markRequested", reg.markRequested(r, a.item.itemId, { by: "主会话" }).ok);
  ok("markRequested 同状态重复 = reused", reg.markRequested(r, a.item.itemId).reused === true);
  ok("markReceived", reg.markReceived(r, a.item.itemId).ok);
  ok("markReceived 同状态重复 = reused", reg.markReceived(r, a.item.itemId).reused === true);
  ok("markRead 带 receipt", reg.markRead(r, a.item.itemId, { receipt: { jobId: "flow2-s2:read:M-001" } }).ok);
  ok("markRead 同状态重复 = reused", reg.markRead(r, a.item.itemId).reused === true);
  const an = reg.markAnalyzed(r, a.item.itemId, { summary: "覆盖全期，3 个月缺页", links: { programs: ["P001"], issues: ["ISS-01"] } });
  ok("markAnalyzed 带摘要+关联", an.ok && an.item.summary === "覆盖全期，3 个月缺页" && an.item.links.programs[0] === "P001");
  ok("markAnalyzed 同状态重复 = reused（不翻倍回执）", reg.markAnalyzed(r, a.item.itemId).reused === true && reg.get(r, a.item.itemId).receipts.analyzed.length === 1);
  ok("已分析后 markReceived 状态回退被拒", reg.markReceived(r, a.item.itemId).ok === false);
  rmSync(r, { recursive: true, force: true });
}

// ── 切片挂回原件 + 版本单调 + 审计行 ──
{
  const r = root();
  reg.init(r);
  const b = reg.demand(r, { name: "合同台账扫描件.pdf", status: "已到位" });
  const before = readFileSync(join(r, "资料清单", "主清单.json"), "utf-8");
  const v0 = JSON.parse(before).version;
  for (let n = 0; n < 5; n++) ok(`registerSlice 第 ${n + 1} 片挂回原件`, reg.registerSlice(r, b.item.itemId).item.slices === n + 1);
  ok("千切片仍是同一份登记（册内条目数不变）", reg.list(r).length === 1);
  ok("未到位原件拒挂切片", reg.registerSlice(r, reg.demand(r, { name: "未到件" }).item.itemId).ok === false);
  const after = JSON.parse(readFileSync(join(r, "资料清单", "主清单.json"), "utf-8"));
  ok("version 单调递增（快照后 1 demand + 5 slice 各 +1）", after.version === v0 + 6);
  ok("history 每次变更写 {op,at} 审计行", after.history.length === v0 + 6 && after.history.every((h) => h.op && h.at));
  ok("history 记录 itemId 定位", after.history.filter((h) => h.itemId === b.item.itemId).length === 6);
  rmSync(r, { recursive: true, force: true });
}

// ── 双视图同源派生一致 ──
{
  const r = root();
  reg.init(r);
  reg.markAnalyzed(r, (() => {
    const d = reg.demand(r, { name: "组织架构图", note: "职责分工核对", form: "电子版组织架构图（含职责栏）", status: "已到位" });
    reg.markRead(r, d.item.itemId);
    return d.item.itemId;
  })(), { summary: "内部摘要" });
  reg.demand(r, { name: "ERP 导出数据", note: "拟索取" });

  const ext = reg.externalView(r);
  const intern = reg.internalView(r);
  ok("期望提供形式（form）随外发视图派生", ext.items.find((i) => i.name === "组织架构图").form === "电子版组织架构图（含职责栏）"
    && ext.items.find((i) => i.name === "ERP 导出数据").form === "");
  ok("双视图同源同版", ext.version === intern.version);
  const extMap = new Map(ext.items.map((i) => [i.itemId, i]));
  const internMap = new Map(intern.items.map((i) => [i.itemId, i]));
  ok("双视图条目一一对应", ext.items.length === intern.items.length &&
    [...extMap.keys()].every((id) => internMap.has(id) && internMap.get(id).name === extMap.get(id).name));
  const readId = [...internMap.values()].find((i) => i.status === "已分析").itemId;
  ok("外发视图藏内部进度（已分析→已提供，契约 §② 到位状态口径）", extMap.get(readId).status === "已提供");
  ok("外发视图不含摘要/回执/关联字段", ext.items.every((i) => !("summary" in i) && !("receipts" in i) && !("links" in i)));
  ok("内部视图补摘要/已读已分析/关联", internMap.get(readId).summary === "内部摘要" && Array.isArray(internMap.get(readId).links.programs));
  ok("拟索取条目两视图同态", extMap.get([...internMap.values()].find((i) => i.status === "拟索取").itemId).status === "拟索取");
  rmSync(r, { recursive: true, force: true });
}

// ── list/get ──
{
  const r = root();
  reg.init(r);
  reg.demand(r, { name: "A", status: "已到位" });
  reg.demand(r, { name: "B" });
  ok("list 全量", reg.list(r).length === 2);
  ok("list 按状态过滤", reg.list(r, { status: "拟索取" }).length === 1);
  ok("get 命中", reg.get(r, "M-001").name === "A");
  rmSync(r, { recursive: true, force: true });
}

console.log(`\nmaterials-registry-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
