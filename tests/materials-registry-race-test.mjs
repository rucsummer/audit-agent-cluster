// 主清单单写者竞态回归（终版方案 §4）：并发实读回执写不损坏主清单。
// 序列化现状（先验后说的"验"）：markRead/markAnalyzed/demand 全程同步（load→改→tmp+rename 无跨 await），
// 单进程内不可能交错；S2 回执写留主线程串行、S3 在 worker 内但同步段原子；跨进程由项目 run-lock 互斥。
// 本夹具把"并发写"压到极限形状（乱序微任务 + 混合写操作），断言台账无损：
//   状态全推进 / 回执不重不漏 / version 与 history 逐笔对账 / JSON 可解析 / 无 tmp 残留。
// 运行：node --test tests/materials-registry-race-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as reg from "../src/materials-registry.mjs";

const jitter = () => new Promise((r) => setTimeout(r, Math.floor(Math.random() * 5)));
const ledger = (root) => JSON.parse(readFileSync(join(root, "资料清单", "主清单.json"), "utf-8"));

test("S3 形状：并发 worker 各自 markRead+markAnalyzed（乱序微任务），台账无损", async () => {
  const root = mkdtempSync(join(tmpdir(), "matrace-"));
  try {
    reg.init(root);
    const ids = [];
    for (const tag of ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛", "壬", "癸", "子", "丑"]) {
      ids.push(reg.demand(root, { name: `结算资料${tag}`, status: "已到位" }).item.itemId);
    }
    await Promise.all(ids.map(async (itemId) => {
      await jitter(); // 乱序进入：模拟并发实读回执先后不一
      const receipt = { jobId: `flow2-s3:read:${itemId}`, conversationId: `c-${itemId}` };
      assert.equal(reg.markRead(root, itemId, { receipt }).ok, true);
      await jitter(); // markRead 与 markAnalyzed 之间也插微任务：最易竞态的形状
      assert.equal(reg.markAnalyzed(root, itemId, { summary: `摘要${itemId}`, receipt }).ok, true);
    }));
    const rec = ledger(root);
    assert.equal(rec.items.filter((i) => i.status === "已分析").length, 12, "12 件全部已分析，无丢失更新");
    for (const itemId of ids) {
      const it = rec.items.find((i) => i.itemId === itemId);
      assert.equal(it.receipts.read.length, 1, `${itemId} 阅读回执恰 1 条`);
      assert.equal(it.receipts.analyzed.length, 1, `${itemId} 分析回执恰 1 条`);
      assert.equal(it.summary, `摘要${itemId}`);
    }
    // version/history 逐笔对账：init 1 + demand 12 + (markRead+markAnalyzed)×12 = 37
    assert.equal(rec.version, 37, `version 逐笔单调：${rec.version}`);
    assert.equal(rec.history.length, 37, "history 与 version 同笔数");
    assert.equal(readdirSync(join(root, "资料清单")).filter((f) => f.includes(".tmp-")).length, 0, "无 tmp 残留");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("混合写竞态：demand 与 markRead/markAnalyzed 并发交错，条目与回执都不丢", async () => {
  const root = mkdtempSync(join(tmpdir(), "matrace-"));
  try {
    reg.init(root);
    const base = [];
    for (const tag of ["甲", "乙", "丙", "丁", "戊", "己"]) base.push(reg.demand(root, { name: `结算资料${tag}`, status: "已到位" }).item.itemId);
    const extra = ["庚", "辛", "壬", "癸", "子", "丑"];
    await Promise.all([
      ...base.map(async (itemId) => {
        await jitter();
        reg.markRead(root, itemId, { receipt: { jobId: `r-${itemId}` } });
        await jitter();
        reg.markAnalyzed(root, itemId, { summary: `摘要${itemId}`, receipt: { jobId: `r-${itemId}` } });
      }),
      ...extra.map(async (tag) => { await jitter(); reg.demand(root, { name: `结算资料${tag}`, status: "已到位" }); }),
    ]);
    const rec = ledger(root);
    assert.equal(rec.items.length, 12, "6 存量＋6 新登记一条不丢");
    assert.equal(rec.items.filter((i) => i.status === "已分析").length, 6);
    assert.equal(rec.version, 1 + 12 + 12, `version 对账：${rec.version}`);
    assert.equal(rec.history.length, rec.version);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("同件并发 markAnalyzed：幂等复用，分析回执不翻倍", async () => {
  const root = mkdtempSync(join(tmpdir(), "matrace-"));
  try {
    reg.init(root);
    const { item } = reg.demand(root, { name: "结算资料甲", status: "已到位" });
    reg.markRead(root, item.itemId, { receipt: { jobId: "r-1" } });
    const rs = await Promise.all(Array.from({ length: 8 }, async () => { await jitter(); return reg.markAnalyzed(root, item.itemId, { summary: "同一摘要", receipt: { jobId: "r-1" } }); }));
    assert.equal(rs.filter((r) => r.ok).length, 8);
    assert.equal(rs.filter((r) => r.reused).length, 7, "首写生效，其余 7 次幂等复用");
    assert.equal(ledger(root).items[0].receipts.analyzed.length, 1, "分析回执恰 1 条");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("S2 形状：池内只派发、主线程串行落账（并发池＋串行写组合无损）", async () => {
  const root = mkdtempSync(join(tmpdir(), "matrace-"));
  try {
    reg.init(root);
    const ids = [];
    for (const tag of ["甲", "乙", "丙", "丁", "戊", "己", "庚", "辛"]) ids.push(reg.demand(root, { name: `结算资料${tag}`, status: "已到位" }).item.itemId);
    // 池内并发"派发"（异步），结果回来后主线程串行 markRead/markAnalyzed——flow2-s2 现行纪律
    const results = await Promise.all(ids.map(async (itemId) => { await jitter(); return { itemId, summary: `摘要${itemId}` }; }));
    for (const r of results) {
      const receipt = { jobId: `flow2-s2:read:${r.itemId}` };
      reg.markRead(root, r.itemId, { receipt });
      reg.markAnalyzed(root, r.itemId, { summary: r.summary, receipt });
    }
    const rec = ledger(root);
    assert.equal(rec.items.filter((i) => i.status === "已分析").length, 8);
    assert.equal(rec.version, 1 + 8 + 16);
    assert.equal(rec.history.length, rec.version);
  } finally { rmSync(root, { recursive: true, force: true }); }
});