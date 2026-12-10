// R2 反例测试：证实问题缺片段必须报缺件，不能转零问题；suspect/未执行事项显形。
// 组合路径：整案 stageArgv 装配 → 真实 runFlow2S4 消费（不只测参数函数正常路径）。
// 夹具：mkdtemp 自建自清；零模型；flow-v2 租约。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageArgv } from "../src/flow2-case.mjs";
import { runFlow2S4 } from "../scripts/flow2-s4.mjs";
import { appendCheck } from "../scripts/flow2-s3.mjs";
import * as ip from "../src/issue-package.mjs";
import { acquire } from "../src/control.mjs";
import { reviewDeliverable } from "../src/review.mjs";

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-zero-"));
  const runDir = join(dir, "run"), projectRoot = join(dir, "project");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  assert.equal(acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot }).ok, true);
  return { dir, runDir, projectRoot };
};
const fakeDeps = () => ({
  openRun: async (runDir, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir, control: undefined, root: { id: "fake", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
  dispatch: async () => { throw new Error("零问题分支不应有模型派发"); },
  answerText: async (run, settled) => settled.answer ?? "",
  abandonRequest: async () => "idle",
  reviewDeliverable: (run, opts) => reviewDeliverable(run, opts),
  now: () => Date.now(),
  spawnPy: async () => ({ code: 0, text: "OK", out: "", err: "" }),
  paperProbes: async () => [],
});
const seedCheck = (runDir, checkId, conclusion, extra = {}) =>
  appendCheck(runDir, { programId: checkId.match(/^(P\d+)/)?.[1] ?? "P01", checkId, issueId: `ISS-${checkId}`, conclusion, facts: `事实 ${checkId}`, jobId: `j-${checkId}`, at: "2026-01-01T00:00:00Z", ...extra }, "check");

test("R2 反例：有效账含 confirmed 但片段缺失——整案装配阻断（CASE_S4_FRAGMENT_MISSING），不传 --zero-coverage", () => {
  const { dir, runDir, projectRoot } = mk();
  seedCheck(runDir, "P01-C1", "confirmed");
  seedCheck(runDir, "P02-C1", "refuted", { exclusion: "全量核对无此类", searchScope: "2024 全年台账" });
  assert.throws(
    () => stageArgv("S4", { projectRoot, runDir, caller: "pi-main" }),
    (e) => e.code === "CASE_S4_FRAGMENT_MISSING" && /账实不符/.test(e.message),
  );
  rmSync(dir, { recursive: true, force: true });
});

test("R2 反例：finding 缺片段同样阻断；直连 S4（陈旧 --zero-coverage 装配）也被 S4 自身账实闸拒绝", async () => {
  const { dir, runDir, projectRoot } = mk();
  seedCheck(runDir, "P01-C1", "finding");
  assert.throws(() => stageArgv("S4", { projectRoot, runDir, caller: "pi-main" }), (e) => e.code === "CASE_S4_FRAGMENT_MISSING");
  // 模拟绕过整案装配的陈旧参数：S4 服务自身必须再核有效账（fail-closed，不转零问题）
  await assert.rejects(
    () => runFlow2S4(["--project-root", projectRoot, "--run-dir", runDir, "--caller", "pi-main", "--zero-coverage", "自称全覆盖"], fakeDeps()),
    /账实不符.*confirmed\/finding|账实不符/,
  );
  assert.equal(ip.listPackages(runDir).filter((p) => p.zeroIssues).length, 0, "不得落零问题包");
  rmSync(dir, { recursive: true, force: true });
});

test("R2 组合：suspect/insufficient/未执行程序显形为待核——整案装配→真实 S4 零问题分支消费", async () => {
  const { dir, runDir, projectRoot } = mk();
  seedCheck(runDir, "P01-C1", "refuted", { exclusion: "证否依据", searchScope: "全量合同" });
  seedCheck(runDir, "P02-C1", "suspect", { note: "金额勾稽差 3 天，待补流水" });
  seedCheck(runDir, "P03-C1", "insufficient", { gap: "缺社保明细" });
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  writeFileSync(join(projectRoot, "deliverables", "programs.json"), JSON.stringify({ programs: [{ id: "P01" }, { id: "P02" }, { id: "P03" }, { id: "P04" }] }), "utf-8");
  const argv = stageArgv("S4", { projectRoot, runDir, caller: "pi-main" });
  assert.ok(argv.includes("--zero-coverage"), "合法零问题分支保留");
  const pendingVals = argv.filter((_, i) => argv[i - 1] === "--pending");
  assert.ok(pendingVals.some((x) => x.startsWith("P02-C1：疑点待核")), "suspect 显形");
  assert.ok(pendingVals.some((x) => x.startsWith("P03-C1：")), "insufficient 显形");
  assert.ok(pendingVals.some((x) => x.startsWith("P04：未执行")), "未执行事项显形");
  // 组合消费：真实 S4 服务走零问题分支，待核全量进包
  const r = await runFlow2S4(argv, fakeDeps());
  assert.equal(r.zero, true);
  assert.equal(r.review?.awaitingClearance, true, "零问题说明仍送 G4（零问题≠免审）");
  const z = ip.listPackages(runDir).find((p) => p.zeroIssues);
  assert.ok(z.coverage.pending.some((x) => x.includes("P02-C1")), "suspect 进包待核");
  assert.ok(z.coverage.pending.some((x) => x.includes("P04：未执行")), "未执行事项进包待核");
  assert.equal(z.coverage.exclusions.length, 1, "证否记录带依据");
  rmSync(dir, { recursive: true, force: true });
});

test("R2：合法零问题（全 refuted）保留——覆盖/证否显形，不误伤", async () => {
  const { dir, runDir, projectRoot } = mk();
  seedCheck(runDir, "P01-C1", "refuted", { exclusion: "全量 217 份合同无此类条款", searchScope: "2024 全年合同台账" });
  const argv = stageArgv("S4", { projectRoot, runDir, caller: "pi-main" });
  assert.ok(argv.includes("--zero-coverage"));
  assert.ok(argv.some((x, i) => argv[i - 1] === "--exclusion" && x.includes("检索范围")), "证否带检索范围");
  const r = await runFlow2S4(argv, fakeDeps());
  assert.equal(r.zero, true);
  rmSync(dir, { recursive: true, force: true });
});

test("R2：空目录＋空账仍报 CASE_S4_NO_COVERAGE（既有 fail-closed 不减）", () => {
  const { dir, runDir, projectRoot } = mk();
  assert.throws(() => stageArgv("S4", { projectRoot, runDir, caller: "pi-main" }), (e) => e.code === "CASE_S4_NO_COVERAGE");
  rmSync(dir, { recursive: true, force: true });
});