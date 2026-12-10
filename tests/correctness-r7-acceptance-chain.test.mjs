// R7 反例测试：首次/返工/最终送审同一完整验收链——
// 历史阻断缺陷须现行版本复验闭合（不只看本轮空数组）；回执无效不闭合；版本换→复核任务换号（旧回执不冒充）。
// 夹具：mkdtemp 自建自清；零模型（假 dispatchJob 直注回执）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageReview } from "../src/stage-review.mjs";
import * as dr from "../src/defect-registry.mjs";

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "r7-chain-"));
  const runDir = join(dir, "run");
  mkdirSync(runDir, { recursive: true });
  return { dir, runDir };
};
const COV = [{ object: "测试对象", v: 1 }];
const vOk = (coverage, checks = []) => ({ checks, coverage, done: true });
const qOk = (coverage, fail_items = []) => ({ fail_items, coverage, done: true });
/** 假派发器：按脚本回执；快照落盘（复用回读同源） */
const mkDispatch = (script) => {
  const seen = [];
  const fn = async (run, runDir, spec, deps, opts = {}) => {
    seen.push({ jobId: spec.jobId, agent: spec.agent });
    const ans = script(spec.jobId, spec.agent);
    if (opts.snapshot) writeFileSync(opts.snapshot, JSON.stringify(ans), "utf-8");
    return { text: JSON.stringify(ans), reused: false, snapshot: opts.snapshot };
  };
  fn.seen = seen;
  return fn;
};
const base = (runDir, dispatchJob, over = {}) => ({
  run: { runDir }, runDir, deps: {}, dispatchJob, stage: "S4", objectId: "t:obj", owner: "working-paper-writer",
  verifyPrompt: "验", qaPrompt: "查", coverage: COV, ...over,
});

test("R7：先失败后修复——历史阻断缺陷经现行版本干净双复核闭合（不因本轮空数组被忽略）", async () => {
  const { dir, runDir } = mk();
  let round = 1;
  const dj = mkDispatch((jobId, agent) => agent === "verifier"
    ? vOk(COV, round === 1 ? [{ checkId: "V-1", level: "P1", text: "金额错" }] : [])
    : qOk(COV));
  const r1 = await stageReview(base(runDir, dj));
  assert.equal(r1.green, false, "首轮阻断");
  const open1 = dr.listOpen(runDir, { stage: "S4", objectId: "t:obj", blocking: true });
  assert.equal(open1.length, 1, "缺陷登记");
  round = 2;
  const r2 = await stageReview(base(runDir, dj));
  assert.equal(r2.green, true, "修复后现行版本复验通过");
  assert.equal(dr.listOpen(runDir, { stage: "S4", objectId: "t:obj", blocking: true }).length, 0, "历史缺陷经复验闭合（非忽略）");
  const closed = dr.readDefects(runDir).defects.get(open1[0].defectId);
  assert.equal(closed.status, "closed");
  assert.ok(closed.history.at(-1).vJobId, "闭合留复核任务痕");
  rmSync(dir, { recursive: true, force: true });
});

test("R7 反例：本轮干净但 QA 回执无效（coverage 失配）→ 历史缺陷不闭合、保持阻断", async () => {
  const { dir, runDir } = mk();
  let round = 1;
  const dj = mkDispatch((jobId, agent) => {
    if (agent === "verifier") return vOk(COV, round === 1 ? [{ checkId: "V-1", level: "P1", text: "错" }] : []);
    return round === 1 ? qOk(COV) : { fail_items: [], coverage: [{ object: "测试对象", v: 999 }], done: true }; // 换版回执冒充
  });
  await stageReview(base(runDir, dj));
  round = 2;
  const r2 = await stageReview(base(runDir, dj));
  assert.equal(r2.green, false, "回执无效不算复核");
  const open2 = dr.listOpen(runDir, { stage: "S4", objectId: "t:obj", blocking: true });
  assert.ok(open2.some((d) => d.checkId === "V-1"), "历史缺陷保持开放（不因本轮空数组忽略）");
  assert.ok(open2.some((d) => d.checkId === "INVALID-QA"), "无效 QA 回执本身登记阻断");
  rmSync(dir, { recursive: true, force: true });
});

test("R7 反例：对象版本换 → 复核任务换新号（旧版回执不得复用冒充新版已验）", async () => {
  const { dir, runDir } = mk();
  const dj = mkDispatch((jobId, agent) => agent === "verifier" ? vOk(COV) : qOk(COV));
  const r1 = await stageReview(base(runDir, dj));
  const cov2 = [{ object: "测试对象", v: 2 }];
  const dj2 = mkDispatch((jobId, agent) => agent === "verifier" ? vOk(cov2) : qOk(cov2));
  const r2 = await stageReview(base(runDir, dj2, { coverage: cov2 }));
  assert.notEqual(r1.vJobId, r2.vJobId, "版本变→新任务号");
  assert.notEqual(r1.qJobId, r2.qJobId);
  assert.equal(r2.green, true);
  rmSync(dir, { recursive: true, force: true });
});

test("R7：closeDefectByStageReview——仍有阻断 fail/回执缺 done 不闭合；双干净回执才闭合", () => {
  const { dir, runDir } = mk();
  const d = dr.registerFromReceipt(runDir, { checkId: "V-X", level: "P1", text: "待修" }, { objectId: "t:obj", objectVersion: "fp1", source: "verifier:s4", stage: "S4", owner: "working-paper-writer" }).defect;
  const bad = dr.closeDefectByStageReview(runDir, d.defectId, { objectVersion: "fp2", coverage: COV, vReceipt: vOk(COV, [{ checkId: "V-X", level: "P1", text: "仍错" }]), qReceipt: qOk(COV) });
  assert.equal(bad.ok, false, "复验仍有阻断不闭合");
  const noDone = dr.closeDefectByStageReview(runDir, d.defectId, { objectVersion: "fp2", coverage: COV, vReceipt: { checks: [], coverage: COV }, qReceipt: qOk(COV) });
  assert.equal(noDone.ok, false, "verifier 回执缺 done 不闭合");
  const ok = dr.closeDefectByStageReview(runDir, d.defectId, { objectVersion: "fp2", coverage: COV, vReceipt: vOk(COV), qReceipt: qOk(COV), vJobId: "jv", qJobId: "jq" });
  assert.equal(ok.ok, true, "双干净回执闭合");
  assert.equal(ok.defect.closedAtVersion, "fp2", "闭合绑现行版本");
  rmSync(dir, { recursive: true, force: true });
});

test("R7：QA-only 模式（S5 形）——携已落定 verifier 回执可闭合历史 QA 缺陷；verifier 回执缺 done 不闭合", async () => {
  const { dir, runDir } = mk();
  let round = 1;
  const dj = mkDispatch((jobId, agent) => qOk(COV, round === 1 ? [{ id: "Q-1", level: "P1", text: "缺件" }] : []));
  const vText = JSON.stringify({ checks: [], coverage: [{ object: "报告", r: 1 }], done: true });
  const r1 = await stageReview(base(runDir, dj, { verifyPrompt: null, verifierReceiptText: vText }));
  assert.equal(r1.green, false);
  round = 2;
  const r2 = await stageReview(base(runDir, dj, { verifyPrompt: null, verifierReceiptText: vText }));
  assert.equal(r2.green, true, "QA-only 现行版本复验闭合历史缺陷");
  // verifier 回执缺 done → 不闭合
  const d2 = dr.registerFromReceipt(runDir, { checkId: "Q-2", level: "P1", text: "另一缺件" }, { objectId: "t:obj2", objectVersion: "fp1", source: "qa:s4", stage: "S4", owner: "working-paper-writer" }).defect;
  const dj3 = mkDispatch(() => qOk(COV));
  const r3 = await stageReview(base(runDir, dj3, { objectId: "t:obj2", verifyPrompt: null, verifierReceiptText: JSON.stringify({ checks: [] }) }));
  assert.equal(r3.green, false, "verifier 回执未落定（缺 done）不闭合");
  assert.equal(dr.readDefects(runDir).defects.get(d2.defectId).status, "open");
  rmSync(dir, { recursive: true, force: true });
});