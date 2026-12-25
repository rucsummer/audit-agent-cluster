// Layer2 残余重提闭环测试（设计稿《提取质量源头治理＋残余重提》§4/§9，B5-B6）：
// 缺陷→重提 job 接线 / park 零耗 / 依赖满足非抢占 FIFO / checkpoint 断点续跑 / 稳定 jobId /
// resume（running 续等、done 续跑、failed fail-closed）/ 孤儿收尸 / 有界达上限待人工 / 重提率监控 / 通用性。
// 假 host 零模型（同 flow2-s3-split-test 模式）；全链路时序由 calls 序列断言。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { acquire } from "../src/control.mjs";
import { submitJob, transitionJob, getJob, readJobs, appendJobReceipt } from "../src/job-ledger.mjs";
import * as xr from "../src/extraction-rework.mjs";
import * as dr from "../src/defect-registry.mjs";

const t = mkdtempSync(join(tmpdir(), "layer2-rework-"));
const SRC = "资料/源件A.pdf";
const EXT = "extracted/l1_text/源件A.pdf.md";

function mkFixture({ units = ["U1", "U2"] } = {}) {
  const root = join(t, `p${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(join(root, "资料"), { recursive: true });
  mkdirSync(join(root, "extracted", "l1_text"), { recursive: true });
  mkdirSync(join(root, "evidence"), { recursive: true });
  writeFileSync(join(root, SRC), "%PDF-fake-source-bytes");
  writeFileSync(join(root, EXT), "乱码提取件：金额 00000/2000");
  writeFileSync(join(root, "evidence", "台账.xlsx"), "ledger");
  writeFileSync(join(root, "project_profile", "project_brief.md"), "# 名片\n- 被审计单位：甲\n- 审计范围：x\n- 审计期间：2023\n", "utf-8");
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ programs: [
    { id: "P001", 事项名称: "费用结算核对", 程序步骤: ["取台账", "勾稽结算"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "台账", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01" },
  ] }), "utf-8");
  writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify({ units: units.map((u) => ({ unitId: u, programId: "P001", 单元内容: `核对 ${u}`, 输入素材: "台账/结算", 验收口径: "全量一致", 产物: "checks" })) }), "utf-8");
  const runDir = join(root, "run");
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  if (!r.ok) throw new Error(r.reason);
  return { root, runDir };
}

const refuted = (checkId, extra = {}) => ({ checkId, subject: `核对 ${checkId}`, process: "全量勾稽", logic: "一致无异常", basis: "台账", conclusion: "refuted", exclusion: "核对一致，差异不存在", searchScope: "全量", ...extra });
const defectItem = (over = {}) => ({ checkId: "U1-C2", source_file: SRC, extracted: EXT, page: 4, table: "人员费用表", spans: [[10, 20, 300, 40]], defect: "金额列乱码 00000/2000", expected: "与台账单价×人数一致", evidence: "evidence/台账.xlsx 第2行", level: "P1", ...over });
const parkReceipt = (over = {}) => JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: "U1", checks: [refuted("U1-C1")], blockedOnExtraction: [defectItem()], checkpoint: { progress: "已核至第60行", conclusions: ["前60行与台账一致"], consumed: [EXT] }, done: true, ...over });
const rereadReceipt = () => JSON.stringify({ segment: "extraction-reread", sourceRef: SRC, reextracted: [{ file: EXT, page: 4, table: "人员费用表" }], verified: true, abstained: [], done: true });
const ABSTAIN_RECEIPT = "extracted/reread-check.json";
function explicitAbstain(root) {
  const answer = { segment: "extraction-reread", sourceRef: SRC, reextracted: [], verified: false,
    abstained: [{ file: EXT, page: 4, table: "人员费用表", field: "金额", reason: "原解析组件没有可核取值通道" }], receiptFile: ABSTAIN_RECEIPT, done: true };
  writeFileSync(join(root, ABSTAIN_RECEIPT), JSON.stringify(answer));
  return JSON.stringify(answer);
}


/** 假 host：U1 首轮 park → 重提修好（真实改写提取件）→ U1 续跑完成；U2 正常完成。calls 记时序。 */
function mkDeps({ parkRounds = 1, rereadBehavior = "fix", u1Behavior = "park-then-finish", concurrency } = {}) {
  const calls = [];
  let u1Parks = 0;
  let repairs = 0;
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    calls.push({ rid, at: calls.length, prompt });
    if (rid.startsWith("flow2-s3:reread:")) {
      if (rereadBehavior === "abstain") return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "extraction-reread", sourceRef: SRC, reextracted: [{ file: EXT }], verified: false, abstained: ["金额列"], done: true }) };
      if (rereadBehavior === "explicit-abstain") return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: explicitAbstain(run._projectRoot) };
      if (rereadBehavior === "missing-file") return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "extraction-reread", sourceRef: SRC, reextracted: [{ file: "extracted/不存在.md" }], verified: true, done: true }) };
      repairs++;
      writeFileSync(join(run._projectRoot, EXT), `修好提取件 v${repairs}：金额 21000`);
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: rereadReceipt() };
    }
    if (rid.startsWith("flow2-s3:exec:U1:")) {
      const isContinuation = prompt.includes("【断点续跑·残余重提第");
      if (u1Behavior === "bad-source-ref") {
        return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: parkReceipt({ blockedOnExtraction: [defectItem({ source_file: "资料/不存在.pdf" })] }) };
      }
      if (u1Behavior === "always-park" || (!isContinuation && u1Parks < parkRounds)) {
        u1Parks++;
        return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: parkReceipt({ blockedOnExtraction: [defectItem({ defect: `金额列乱码（第${u1Parks}次发现）` })] }) };
      }
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: "U1", checks: [refuted("U1-C2", { exclusion: "重提后与台账逐行一致" })], done: true }) };
    }
    if (rid.startsWith("flow2-s3:exec:U2:")) {
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: "U2", checks: [refuted("U2-C1")], done: true }) };
    }
    if (rid.startsWith("flow2-s3:exec:U3:")) {
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: "U3", checks: [refuted("U3-C1")], done: true }) };
    }
    throw new Error(`假 dispatch 意外派发：${rid}`);
  };
  const deps = {
    openRun: async (runDir, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir, _projectRoot: opts.cwd, control: undefined, root: { id: "r", commit: async (fn) => { await fn({ doc: async () => ({ receipts: [] }) }); } }, close: async () => {} }),
    dispatch: fakeDispatch,
    answerText: async (r, s) => s.answer ?? "",
    execProgram: async (run, spec) => { const s = await deps.dispatch(run, spec.agent, spec.input + (spec.liveNote ?? ""), { requestId: spec.jobId }); return { ok: s.status === "done", settled: s, retries: 0 }; },
    findLiveProgramTask: async () => undefined,
    abandonRequest: async () => {},
    now: () => Date.now(),
  };
  return { deps, calls, counters: () => ({ u1Parks, repairs }) };
}

const argvOf = (root, runDir, extra = []) => ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", ...extra];
const checksOf = (runDir) => readFileSync(join(runDir, "s3-checks.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l).rec);
const rereadJobsOf = (runDir) => [...readJobs(runDir).jobs.values()].filter((j) => j.jobId.startsWith("flow2-s3:reread:"));

// ── 模块级：稳定 jobId / 缺陷回执闸 / checkpoint 指纹差 / park 账回放 / 重提率 ──

test("稳定 jobId：hash(source_file+page+table+parse_version+round)，易变内容（spans/缺陷叙述）不进键", () => {
  const items = [defectItem()];
  const a = xr.rereadJobIdOf({ sourceFile: SRC, items, parseVersion: "0", round: 1 });
  const b = xr.rereadJobIdOf({ sourceFile: SRC, items: [defectItem({ spans: [[99, 99, 1, 1]], defect: "另一种叙述", evidence: "别的证据" })], parseVersion: "0", round: 1 });
  assert.equal(a, b, "spans/叙述漂移不改 jobId（防 resume 孤儿双派）");
  assert.notEqual(a, xr.rereadJobIdOf({ sourceFile: SRC, items, parseVersion: "1", round: 1 }), "parse_version 变＝新任务");
  assert.notEqual(a, xr.rereadJobIdOf({ sourceFile: SRC, items, parseVersion: "0", round: 2 }), "轮次变＝新任务");
  assert.ok(a.startsWith("flow2-s3:reread:"), "号族前缀");
  const other = xr.rereadJobIdOf({ sourceFile: "别的目录/源件A.pdf", items, parseVersion: "0", round: 1 });
  assert.notEqual(a.slice(0, a.lastIndexOf(":")), other.slice(0, other.lastIndexOf(":")), "同名不同路径源件收尸族不同（slug 含全路径哈希，防误伤）");
});

test("缺陷回执机读闸：sourceRef 实存/定位/defect/expected/evidence 必填，fail-closed", () => {
  const { root } = mkFixture();
  assert.ok(xr.validateExtractionDefect(root, defectItem()).ok);
  assert.match(xr.validateExtractionDefect(root, defectItem({ source_file: "资料/无.pdf" })).reason, /实存/);
  assert.match(xr.validateExtractionDefect(root, defectItem({ source_file: "deliverables/programs.json" })).reason, /实存|底稿/);
  assert.match(xr.validateExtractionDefect(root, defectItem({ page: undefined, table: undefined })).reason, /定位/);
  assert.match(xr.validateExtractionDefect(root, defectItem({ page: "四" })).reason, /page/);
  assert.match(xr.validateExtractionDefect(root, defectItem({ expected: "" })).reason, /expected/);
  assert.match(xr.validateExtractionDefect(root, defectItem({ evidence: "" })).reason, /evidence/);
  assert.match(xr.validateExtractionDefect(root, defectItem({ spans: "x" })).reason, /spans/);
});

test("checkpoint 存取＋指纹差：变了的文件进 stale 清单，未变不进", () => {
  const { root, runDir } = mkFixture();
  const fp = (rel) => createHash("sha256").update(readFileSync(join(root, rel))).digest("hex").slice(0, 12);
  xr.saveCheckpoint(runDir, "U1", { progress: "第60行", conclusions: ["前60行一致"], dataFp: { [EXT]: fp(EXT), [SRC]: fp(SRC) } });
  const ck = xr.loadCheckpoint(runDir, "U1");
  assert.equal(ck.progress, "第60行");
  writeFileSync(join(root, EXT), "修好了");
  const stale = xr.checkpointStaleFiles(root, ck);
  assert.deepEqual(stale.map((s) => s.rel), [EXT], "只有修好的提取件进 stale（源件未变不重读）");
  assert.equal(xr.loadCheckpoint(runDir, "无此单元"), null);
});

test("park 账回放：park→release 闭合，counts 累计轮次；重提率阈值判定", () => {
  const { runDir } = mkFixture();
  xr.appendPark(runDir, { unitId: "U1", round: 1, jobs: [{ jobId: "j1", sourceFile: SRC }] });
  assert.equal(xr.readParks(runDir).active.get("U1").round, 1);
  xr.appendParkRelease(runDir, "U1", { via: "redispatch" });
  assert.equal(xr.readParks(runDir).active.size, 0);
  xr.appendPark(runDir, { unitId: "U1", round: 2, jobs: [] });
  assert.equal(xr.readParks(runDir).counts.get("U1"), 2);
  const stats = xr.rereadRateStats(runDir, { unitIds: ["U1", "U2"], threshold: 0.05 });
  assert.equal(stats.unitsParked, 1);
  assert.equal(stats.rate, 0.5);
  assert.equal(stats.alarm, true);
  const quiet = xr.rereadRateStats(runDir, { unitIds: Array.from({ length: 40 }, (_, i) => `U${i}`).concat(["U1"]), threshold: 0.05 });
  assert.equal(quiet.alarm, false, "1/41≈2.4% 低于阈值不报警");
});

// ── 全链路：缺陷→重提 job→park→done→checkpoint 续跑 ──

test("全链路时序：U1 park→U2 并发完成→重提 done→U1 断点续跑（不重头）", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture();
  const { deps, calls } = mkDeps();
  const r = await runFlow2S3(argvOf(root, runDir, ["--concurrency", "2"]), deps);
  assert.equal(r.ok, true);
  // 接线：缺陷登记（layer=extraction，sourceRef 实存，阻断待修）
  const defects = [...dr.readDefects(runDir).defects.values()];
  assert.equal(defects.length, 1);
  assert.equal(defects[0].layer, "extraction");
  assert.equal(defects[0].sourceRef, SRC);
  assert.equal(defects[0].blocking, true, "未核验影像定值→保持阻断（闸不减）");
  // 重提 job：agent=doc-extractor，action=reread，payload 精确定位
  const rjs = rereadJobsOf(runDir);
  assert.equal(rjs.length, 1);
  assert.equal(rjs[0].agent, "doc-extractor");
  assert.equal(rjs[0].action, "reread");
  assert.equal(rjs[0].status, "done");
  const payload = JSON.parse(readFileSync(rjs[0].payloadRef, "utf-8")).input;
  for (const needle of [SRC, "页 4", "人员费用表", "[[10,20,300,40]]", "金额列乱码", "与台账单价×人数一致"]) assert.ok(payload.includes(needle), `payload 缺定位：${needle}`);
  // 时序：U1 首派 → U2 完成 → 重提 → U1 续跑（park 期间其他单元照跑）
  const seq = calls.map((c) => c.rid.startsWith("flow2-s3:reread:") ? "reread" : c.rid.startsWith("flow2-s3:exec:U1:") ? (c.prompt.includes("【断点续跑·残余重提第") ? "U1-cont" : "U1") : "U2");
  assert.deepEqual(seq, ["U1", "U2", "reread", "U1-cont"], `时序不符：${seq}`);
  // checkpoint：park 前落盘（进度/结论/指纹），续跑派发词带断点与指纹差
  const ck = xr.loadCheckpoint(runDir, "U1");
  assert.equal(ck.progress, "已核至第60行");
  assert.ok(ck.dataFp[EXT], "数据指纹存档");
  const contPrompt = calls.find((c) => c.rid.startsWith("flow2-s3:exec:U1:") && c.prompt.includes("【断点续跑·残余重提第")).prompt;
  assert.ok(contPrompt.includes("已核至第60行"), "续跑带断点进度");
  assert.ok(contPrompt.includes("只重读这些"), "指纹差只重读受影响部分");
  assert.ok(contPrompt.includes(EXT), "修好提取件进续跑注记");
  // 续跑不重头：U1-C1 只登记一次（park 时已入账），U1-C2 续跑后入账
  const recs = checksOf(runDir);
  assert.equal(recs.filter((x) => x.checkId === "U1-C1").length, 1);
  assert.ok(recs.some((x) => x.checkId === "U1-C2"));
  // 版本账 bump＋回执留痕；park 账闭合
  assert.equal(rjs[0].receipts.some((rc) => rc.gate === "extraction-reread" && rc.inputVersion === 1), true);
  assert.equal(xr.readParks(runDir).active.size, 0);
  assert.equal(r.reread.unitsParked, 1);
});

test("非抢占 FIFO（concurrency=1）：parked 零耗等待，就绪单元按 stableNo 先跑，腾槽后重提→续跑", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture({ units: ["U1", "U2", "U3"] });
  const { deps, calls } = mkDeps();
  const r = await runFlow2S3(argvOf(root, runDir, ["--concurrency", "1"]), deps);
  assert.equal(r.ok, true);
  const seq = calls.map((c) => c.rid.startsWith("flow2-s3:reread:") ? "reread" : c.rid.startsWith("flow2-s3:exec:U1:") ? (c.prompt.includes("【断点续跑·残余重提第") ? "U1-cont" : "U1") : c.rid.startsWith("flow2-s3:exec:U2:") ? "U2" : "U3");
  // U1 park 后不占槽：U2/U3 按原始序先跑；重提在腾槽后派；U1 续跑最后（依赖满足才 eligible）
  assert.deepEqual(seq, ["U1", "U2", "U3", "reread", "U1-cont"], `非抢占 FIFO 时序不符：${seq}`);
});

test("有界：重提 ≤3 轮，达上限仍挂→待人工（awaitingRework），不无限 bounce", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture({ units: ["U1"] });
  const { deps } = mkDeps({ u1Behavior: "always-park" });
  const r = await runFlow2S3(argvOf(root, runDir), deps);
  assert.equal(r.ok, false);
  assert.equal(r.awaitingRework, true);
  assert.equal(r.awaitingHuman[0].unitId, "U1");
  assert.equal(rereadJobsOf(runDir).length, xr.MAX_REREAD_ROUNDS, "重提任务恰 3 个（有界）");
  assert.equal(xr.readParks(runDir).counts.get("U1"), 3, "实际 park 3 轮；第 4 次提交达上限转待人工（不再 park）");
  assert.equal(xr.readParks(runDir).active.size, 0);
  const d = [...dr.readDefects(runDir).defects.values()][0];
  assert.ok(d.rounds >= 3, "缺陷轮次累计");
});

test("重提率监控：1/2 单元 park＝50%>5% 报警（advisory 不停线）；无 park 不报警", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const a = mkFixture();
  const r1 = await runFlow2S3(argvOf(a.root, a.runDir), mkDeps().deps);
  assert.equal(r1.ok, true);
  assert.equal(r1.reread.alarm, true);
  assert.ok(existsSync(join(a.runDir, "flow2-s3-reread-rate.json")), "监控全量落 json");
  const b = mkFixture();
  const { deps } = mkDeps({ u1Behavior: "finish", parkRounds: 0 });
  const r2 = await runFlow2S3(argvOf(b.root, b.runDir), deps);
  assert.equal(r2.reread.alarm, false);
  assert.equal(r2.reread.unitsParked, 0);
});

test("缺陷回执 sourceRef 假路径：机读闸拒→自动更正两轮仍不过→GATE 停线（不建重提 job）", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture({ units: ["U1"] });
  const { deps } = mkDeps({ u1Behavior: "bad-source-ref" });
  await assert.rejects(() => runFlow2S3(argvOf(root, runDir), deps), /blockedOnExtraction|实存/);
  assert.equal(rereadJobsOf(runDir).length, 0);
});

test("重提回执闸：abstain（verified:false）→fail-closed 待人工；产物缺失→拒（不静默当成功）", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  for (const behavior of ["abstain", "missing-file"]) {
    const { root, runDir } = mkFixture({ units: ["U1"] });
    const { deps } = mkDeps({ rereadBehavior: behavior });
    await assert.rejects(() => runFlow2S3(argvOf(root, runDir), deps), /重提回执机读闸 FAIL/);
    assert.equal(xr.readParks(runDir).active.size, 1, "park 保持（待人工处置，不悄悄重跑）");
  }
});

test("有同源校验留痕的零修复 abstain：只等待该单元，其他独立单元完成，原状态可恢复", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture({ units: ["U1", "U2", "U3"] });
  const path = join(root, "deliverables", "units.json");
  const input = JSON.parse(readFileSync(path, "utf-8"));
  input.units.find(u => u.unitId === "U3").前置依赖 = ["U1"];
  writeFileSync(path, JSON.stringify(input));
  const first = mkDeps({ rereadBehavior: "explicit-abstain" });
  const result = await runFlow2S3(argvOf(root, runDir), first.deps);
  assert.equal(result.ok, false);
  assert.equal(result.awaitingRework, true);
  assert.equal(result.awaitingHuman[0].unitId, "U1");
  assert.ok(checksOf(runDir).some(c => c.checkId === "U2-C1"), "独立单元真实执行");
  assert.ok(!checksOf(runDir).some(c => c.checkId === "U1-C2" || c.checkId === "U3-C1"), "缺陷及依赖不放行");
  const rid = rereadJobsOf(runDir)[0].jobId;
  const j = getJob(runDir, rid);
  assert.ok(j.receipts.some(r => r.gate === "extraction-reread-abstain" && r.verified === false));
  assert.ok(!j.receipts.some(r => r.gate === "extraction-reread"));
  assert.equal(xr.readParks(runDir).active.size, 1, "保留原断点与未决缺陷");
  const second = mkDeps({ rereadBehavior: "fix" });
  const replay = await runFlow2S3(argvOf(root, runDir), second.deps);
  assert.equal(replay.awaitingRework, true);
  assert.equal(replay.awaitingHuman[0].unitId, "U1");
  assert.equal(second.calls.length, 0, "原回执复用，不重做已核查部分或虚构重提成功");
  assert.equal(xr.readParks(runDir).active.size, 1);
});

test("零修复 abstain 校验件缺失或失配仍严格停线", () => {
  const { root } = mkFixture();
  const answer = JSON.parse(explicitAbstain(root));
  assert.equal(xr.validateRereadReceipt(root, answer, { sourceFile: SRC }).recordedAbstain, true);
  for (const invalid of [{ ...answer, receiptFile: "extracted/missing.json" }, { ...answer, sourceRef: "资料/别件.pdf" }, { ...answer, abstained: [{ ...answer.abstained[0], reason: "" }] }]) {
    const verdict = xr.validateRereadReceipt(root, invalid, { sourceFile: SRC });
    assert.equal(verdict.ok, false);
    assert.notEqual(verdict.recordedAbstain, true);
  }
  writeFileSync(join(root, ABSTAIN_RECEIPT), JSON.stringify({ ...answer, sourceRef: "资料/别件.pdf" }));
  assert.notEqual(xr.validateRereadReceipt(root, answer, { sourceFile: SRC }).recordedAbstain, true);
});

// ── resume：park 账回放＋稳定 jobId 复用＋孤儿收尸＋failed fail-closed ──

/** 手工铺一个「上轮 park 后崩溃」的现场：重提 job 已受理（状态可控）＋park 账＋checkpoint。 */
function seedPark(runDir, root, { jobStatus = "queued", jobId } = {}) {
  const items = [defectItem()];
  const rid = jobId ?? xr.rereadJobIdOf({ sourceFile: SRC, items, parseVersion: "0", round: 1 });
  const spec = xr.buildRereadSpec(root, { sourceFile: SRC, items, parseVersion: "0", round: 1, jobId: rid });
  submitJob(runDir, spec);
  if (jobStatus === "running") {
    transitionJob(runDir, rid, "running");
    appendJobReceipt(runDir, rid, { gate: "dispatch-intent", receiptId: `intent:${rid}:1`, attemptId: 1, requestId: `${rid}@1`, payloadHash: getJob(runDir, rid).payloadHash, inputHash: getJob(runDir, rid).inputHash });
  }
  if (jobStatus === "failed") transitionJob(runDir, rid, "failed", { reason: "上轮重提失败（夹具）" });
  if (jobStatus === "done" || jobStatus === "done-without-review") {
    transitionJob(runDir, rid, "running");
    transitionJob(runDir, rid, "done", { receipt: { gate: "dispatch", status: "done", jobId: rid, inputHash: getJob(runDir, rid).inputHash, resultHash: "x".repeat(64), snapshot: "x", snapshotFp: "x".repeat(64) } });
    if (jobStatus === "done") appendJobReceipt(runDir, rid, { gate: "extraction-reread", receiptId: `reread:${rid}`, inputVersion: 1, verified: true, files: [EXT] });
  }
  xr.saveCheckpoint(runDir, "U1", { programId: "P001", round: 1, progress: "已核至第60行", conclusions: ["前60行一致"], dataFp: { [EXT]: "oldfp" } });
  xr.appendPark(runDir, { unitId: "U1", programId: "P001", round: 1, jobs: [{ jobId: rid, sourceFile: SRC }], defects: [] });
  return rid;
}

test("恢复旧账：部分检查已登记、重提执行 done 但未验收，读取实际 abstain 回执并保留 park", async () => {
  const { runFlow2S3, appendCheck } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture();
  const rid = seedPark(runDir, root, { jobStatus: "done-without-review" });
  const snaps = join(runDir, "flow2-s3-snaps");
  mkdirSync(snaps, { recursive: true });
  writeFileSync(join(snaps, "exec-U1.json"), parkReceipt());
  writeFileSync(join(snaps, `reread-${rid.replace(/[^\w.-]+/g, "_")}.json`), explicitAbstain(root));
  appendCheck(runDir, { ...refuted("U1-C1"), programId: "P001", jobId: "legacy-partial-unit", at: new Date().toISOString() });
  const { deps, calls } = mkDeps();
  const result = await runFlow2S3(argvOf(root, runDir), deps);
  assert.equal(result.awaitingRework, true);
  assert.equal(result.awaitingHuman[0].unitId, "U1");
  assert.equal(xr.readParks(runDir).active.size, 1);
  assert.ok(getJob(runDir, rid).receipts.some(r => r.gate === "extraction-reread-abstain"));
  assert.ok(!getJob(runDir, rid).receipts.some(r => r.gate === "extraction-reread"));
  assert.equal(calls.filter(c => c.rid.includes("exec:U2")).length, 1);
  assert.equal(calls.filter(c => c.rid.includes("exec:U1") || c.rid.startsWith("flow2-s3:reread:")).length, 0);
  assert.equal(checksOf(runDir).filter(c => c.checkId === "U1-C1").length, 1);
});

test("resume：queued 重提 job 从 payload 重建续派（稳定 jobId 不重复受理）→续跑", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture();
  const rid = seedPark(runDir, root, { jobStatus: "queued" });
  const { deps, calls } = mkDeps();
  const r = await runFlow2S3(argvOf(root, runDir), deps);
  assert.equal(r.ok, true);
  const rjs = rereadJobsOf(runDir);
  assert.equal(rjs.length, 1, "同号复用不另建（operationId/payload 幂等）");
  assert.equal(rjs[0].jobId, rid);
  assert.ok(calls.some((c) => c.rid === rid), "重提续派");
  assert.ok(calls.some((c) => c.rid.startsWith("flow2-s3:exec:U1:") && c.prompt.includes("【断点续跑·残余重提第")), "续跑派发");
});

test("resume：running 重提孤儿（哈希漂移旧号）收尸——abandonRequest＋failed 留痕，新号续跑", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture();
  const items = [defectItem()];
  const rid = xr.rereadJobIdOf({ sourceFile: SRC, items, parseVersion: "0", round: 1 });
  const orphanId = `${rid.slice(0, rid.lastIndexOf(":") + 1)}deadbeef0000`; // 同族旧哈希孤儿
  submitJob(runDir, { jobId: orphanId, agent: "doc-extractor", action: "reread", input: "旧轮重提输入（漂移）" });
  transitionJob(runDir, orphanId, "running");
  seedPark(runDir, root, { jobStatus: "queued", jobId: rid });
  const abandoned = [];
  const { deps } = mkDeps();
  deps.abandonRequest = async (run, jobId) => { abandoned.push(jobId); };
  const r = await runFlow2S3(argvOf(root, runDir), deps);
  assert.equal(r.ok, true);
  assert.ok(abandoned.includes(orphanId), "旧孤儿会话被停");
  const oj = getJob(runDir, orphanId);
  assert.equal(oj.status, "failed");
  assert.ok(oj.receipts.some((rc) => rc.gate === "supersede" && rc.note === "hash-drift-orphan-reap"), "收尸留痕");
});

test("resume：重提 job failed→fail-closed 停线待裁（不悄悄重跑）", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture();
  seedPark(runDir, root, { jobStatus: "failed" });
  const { deps, calls } = mkDeps();
  await assert.rejects(() => runFlow2S3(argvOf(root, runDir), deps), /fail-closed/);
  assert.equal(calls.filter((c) => c.rid.startsWith("flow2-s3:reread:")).length, 0, "不重派失败任务");
});

test("resume：重提已 done→dep 满足直接续跑（不重提）", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture();
  writeFileSync(join(root, EXT), "修好提取件（上轮）");
  seedPark(runDir, root, { jobStatus: "done" });
  const { deps, calls } = mkDeps();
  const r = await runFlow2S3(argvOf(root, runDir), deps);
  assert.equal(r.ok, true);
  assert.equal(calls.filter((c) => c.rid.startsWith("flow2-s3:reread:")).length, 0, "done 不重提");
  assert.ok(calls.some((c) => c.rid.startsWith("flow2-s3:exec:U1:") && c.prompt.includes("【断点续跑·残余重提第")));
});

test("通用性：机制模块与重提派发词零项目词（定位/锚点由回执给出）", async () => {
  const moduleSrc = readFileSync(new URL("../src/extraction-rework.mjs", import.meta.url), "utf-8");
  const { root } = mkFixture();
  const spec = xr.buildRereadSpec(root, { sourceFile: SRC, items: [defectItem()], parseVersion: "0", round: 1, jobId: "flow2-s3:reread:x:y" });
  const banned = ["历史项目", "集团", "集团", "MinerU", "季真", "po单", "PO单"];
  for (const w of banned) {
    assert.ok(!moduleSrc.includes(w), `模块含项目词：${w}`);
  }
  // 派发词里的项目相关串只能来自回执定位（fixture 的源件名/表名），机制本身不预设
  assert.ok(spec.input.includes(SRC) && spec.input.includes("人员费用表"), "定位来自回执");
  const mechOnly = xr.buildRereadSpec(root, { sourceFile: "资料/别的源件.pdf", items: [defectItem({ source_file: "资料/别的源件.pdf", table: "另一张表", defect: "别的缺陷", expected: "别的预期", evidence: "别的证据" })], parseVersion: "0", round: 1, jobId: "flow2-s3:reread:x:z" });
  assert.ok(!mechOnly.input.includes("人员费用表"), "换项目文档不残留前一项目词");
});