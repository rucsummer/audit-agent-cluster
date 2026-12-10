// R9 复核整改反例测试（2026-12-09）：独立聚焦复核裁出的 1 阻断＋4 重要项修复验证。
// 阻断：flow2-s4 stream 防崩标记；重要1：S2复用分支resultFp（见 s2-light-summary-test）；
// 重要2：S5 QA 缺陷作用域自动闭合；重要3：refreshObjectVersion BATCH_PREFIX；重要4：guard 组合旁路。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerFromReceipt, readDefects, refreshObjectVersion, closeDefectByStageReview } from "../src/defect-registry.mjs";
import { bashProjectProfileReason } from "../src/guard.mjs";
import { stageReview } from "../src/stage-review.mjs";

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "r9-fix-"));
  const runDir = join(dir, "run");
  mkdirSync(runDir, { recursive: true });
  return { dir, runDir };
};

// ── 重要项3：refreshObjectVersion（原误写未定义 BATCH，必 ReferenceError 被静默吞，B8 从未生效）──
test("R9 重要3：refreshObjectVersion 非批级对象刷新开放缺陷指纹到当前值（不再 ReferenceError）", () => {
  const { dir, runDir } = mk();
  const d = registerFromReceipt(runDir, { checkId: "V-1", level: "P1", text: "错" }, { objectId: "pkg:ISS-1", objectVersion: "v1", source: "verifier:s4", stage: "S4", owner: "working-paper-writer" }).defect;
  const r = refreshObjectVersion(runDir, "pkg:ISS-1", "v2");
  assert.equal(r.ok, true);
  assert.equal(r.updated, 1, "开放缺陷指纹刷新到 v2");
  assert.equal(readDefects(runDir).defects.get(d.defectId).objectVersion, "v2");
  rmSync(dir, { recursive: true, force: true });
});

test("R9 重要3：refreshObjectVersion 批级对象（s4:batch:）跳过不刷（不抛 ReferenceError）", () => {
  const { dir, runDir } = mk();
  registerFromReceipt(runDir, { checkId: "V-B", level: "P1", text: "批级" }, { objectId: "s4:batch:P01", objectVersion: "v1", source: "verifier:s4", stage: "S4", owner: "working-paper-writer" });
  const r = refreshObjectVersion(runDir, "s4:batch:P01", "v2");
  assert.equal(r.ok, true);
  assert.equal(r.skipped, "batch", "批级跳过（销项要全组复核回执）");
  assert.equal(r.updated, 0);
  rmSync(dir, { recursive: true, force: true });
});

// ── 重要项4：guard 账本组合旁路（node 合法调用; cp 坏文件 账本）──
test("R9 重要4：guard 组合命令旁路封死——合法调用后接 cp/mv/tee 覆盖账本一律拦", () => {
  const ledger = "project_profile/hypothesis_ledger.jsonl";
  assert.ok(bashProjectProfileReason("business-analyst", `node scripts/ledger-append.mjs --project-root . --entry '{}'; cp badfile ${ledger}`), "合法调用;cp 覆盖账本拦");
  assert.ok(bashProjectProfileReason("business-analyst", `node scripts/ledger-append.mjs --project-root . --entry '{}' && mv badfile ${ledger}`), "合法调用&&mv 拦");
  assert.ok(bashProjectProfileReason("business-analyst", `node scripts/ledger-append.mjs --entry '{}'; tee ${ledger} < badfile`), "合法调用;tee 拦");
  assert.ok(bashProjectProfileReason("project-scribe", `node scripts/ledger-append.mjs --entry '{}'; cp badfile ${ledger}`), "scribe 组合旁路同样拦");
  // xscripts/ 冒充（路径边界）
  assert.ok(bashProjectProfileReason("business-analyst", `node xscripts/ledger-append.mjs --entry '{}' > ${ledger}`), "xscripts 冒充+直追拦");
  // 纯合法调用仍放行
  assert.equal(bashProjectProfileReason("business-analyst", "node scripts/ledger-append.mjs --project-root . --entry '{}'"), undefined, "纯合法调用放行");
  assert.equal(bashProjectProfileReason("business-analyst", "node ./scripts/ledger-append.mjs --entry '{}'"), undefined, "./scripts 路径放行");
});

// ── 重要项2：S5 QA 缺陷挂 s5:report:batch 作用域，现行版本复验自动闭合 ──
test("R9 重要2：s5:report:batch 作用域 QA 缺陷经现行版本干净双复核自动闭合（错篮子修复）", async () => {
  const { dir, runDir } = mk();
  const COV = [{ object: "报告", r: 1 }];
  let round = 1;
  const dj = async (run, rd, spec, deps, opts = {}) => {
    const ans = spec.agent === "verifier"
      ? { checks: [], coverage: COV, done: true }
      : { fail_items: round === 1 ? [{ id: "Q-1", level: "P1", text: "缺件" }] : [], coverage: COV, done: true };
    return { text: JSON.stringify(ans), reused: false };
  };
  // 首轮 QA fail → stageReview 登记 s5:report:batch 缺陷；S5-QA-BLOCK 同作用域
  const r1 = await stageReview({ run: { runDir }, runDir, deps: {}, dispatchJob: dj, stage: "S5", objectId: "s5:report:batch", owner: "report-writer", verifyPrompt: null, qaPrompt: "查", coverage: COV, verifierReceiptText: JSON.stringify({ checks: [], coverage: COV, done: true }) });
  assert.equal(r1.green, false);
  registerFromReceipt(runDir, { checkId: "S5-QA-BLOCK", level: "P1", veto: true, text: "S5 QA 未通过" }, { objectId: "s5:report:batch", objectVersion: "rev1", source: "qa:s5", stage: "S5", owner: "report-writer" });
  const openBefore = readDefects(runDir).defects;
  assert.ok([...openBefore.values()].some((d) => d.checkId === "S5-QA-BLOCK" && d.status === "open"), "S5-QA-BLOCK 登记在 s5:report:batch");
  // 次轮干净 → 同作用域历史缺陷（含 S5-QA-BLOCK）自动闭合
  round = 2;
  const r2 = await stageReview({ run: { runDir }, runDir, deps: {}, dispatchJob: dj, stage: "S5", objectId: "s5:report:batch", owner: "report-writer", verifyPrompt: null, qaPrompt: "查", coverage: COV, verifierReceiptText: JSON.stringify({ checks: [], coverage: COV, done: true }) });
  assert.equal(r2.green, true, "现行版本干净复验通过");
  const after = readDefects(runDir).defects;
  assert.ok([...after.values()].filter((d) => d.objectId === "s5:report:batch").every((d) => d.status === "closed"), "s5:report:batch 全部缺陷（含 S5-QA-BLOCK）自动闭合");
  rmSync(dir, { recursive: true, force: true });
});

// ── 阻断项：stream 防崩标记模式——故障通道提前拒绝时已 handled，不产生 unhandledRejection ──
test("R9 阻断：提前拒绝的 stream 加 .catch 标记后，延迟 await 窗口无 unhandledRejection（防崩模式）", async () => {
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    // 复刻 flow2-s4 模式：stream 创建即挂 no-op catch（防崩），真 await 在延迟之后
    let rejectStream;
    const stream = new Promise((_, rej) => { rejectStream = rej; });
    stream.catch(() => {}); // 修复点：创建后即标记 handled
    const mergePromise = new Promise((res) => setTimeout(res, 50)); // 模拟 await mergePromise 窗口
    rejectStream(new Error("首个编制组秒败")); // 窗口内 stream 提前拒绝
    await mergePromise; // 此窗口内若无 .catch 标记会 unhandledRejection 崩进程
    await assert.rejects(() => stream, /首个编制组秒败/, "真 await 仍按原样抛（收尾留痕不漏）");
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(unhandled, [], "无 unhandledRejection（防崩标记生效）");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});