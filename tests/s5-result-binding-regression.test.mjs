// 真实 S5 派发/阶段驱动，只有 host 与 Office 边界注假；批准仅静态隔离夹具，不调用人工批准接口。
import { syntheticConfirm } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, appendFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { dispatchJob, runFlow2S5Service } from "../scripts/flow2-s5.mjs";
import { runFlow2Delivery } from "../scripts/flow2-delivery.mjs";
import { acquire } from "../src/control.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { getJob, listJobs, readBoundJobResult, readJobPayload, submitJob, transitionJob } from "../src/job-ledger.mjs";
import { autoArchiveScribe } from "../src/scribe-auto.mjs";
import { computeInputSetHash } from "../src/report-review-contract.mjs";
import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs";

const BASE = fileURLToPath(new URL("./_artifacts/merge-20261122/", import.meta.url));
const sha = (s) => createHash("sha256").update(s).digest("hex");
const put = (file, text) => { mkdirSync(resolve(file, ".."), { recursive: true }); writeFileSync(file, text, "utf-8"); };
const json = (file, value) => put(file, JSON.stringify(value));
const completed = (job) => job.receipts.findLast((r) => r.gate === "dispatch" && r.status === "done");
// 一次起草的任务数（交付 redesign 机械装配）：PPT 摘要件＋独立复核（审计发现正文由 runner 从并归结构装配，无逐节派发）
const STAGE_JOBS = 3; // A3：+S5 QA 复核任务（ppt＋verify＋qa）
const boundText = (runDir, job) => {
  const rc = completed(job);
  return readBoundJobResult(runDir, { jobId: job.jobId, inputHash: job.inputHash, resultHash: rc?.resultHash, snapshot: rc?.snapshot, snapshotFp: rc?.snapshotFp }, job.agent);
};
function fixture() {
  const dir = mkdtempSync(join(BASE, "s5-binding-"));
  const root = join(dir, "proj"), runDir = join(dir, "run");
  mkdirSync(root); mkdirSync(runDir);
  put(join(runDir, ".synthetic-run"), '{"kind":"synthetic"}');
  const calls = [];
  const deps = {
    dispatch: async (run, agent, input, opts) => {
      calls.push({ agent, input, ...opts });
      return { status: "done", agent, conversationId: `fake-${opts.requestId}`, requestId: opts.requestId, answer: `实际答案：${input}\n{"done":true}` };
    },
    answerText: async (run, settled) => settled.answer,
  };
  const spec = { jobId: "flow2-s5:verify:fixture:one", agent: "verifier", action: null, input: "独立复核输入 α" };
  const alias = join(runDir, "flow2-s5-snaps", "verify-fixture.json");
  mkdirSync(resolve(alias, ".."), { recursive: true });
  return { dir, root, runDir, calls, deps, spec, alias };
}

// 缺 markConsumed 或任何绑定字段，应在实际 readBoundJobResult 消费处失败。
test("fresh 派发实际答案可消费；首条 done 原子包含结果、回执与 consumed attempt", async () => {
  const c = fixture();
  const result = await dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias });
  const job = getJob(c.runDir, c.spec.jobId), rc = completed(job);
  assert.equal(boundText(c.runDir, job), "实际答案：独立复核输入 α\n{\"done\":true}");
  assert.equal(result.text, boundText(c.runDir, job));
  assert.match(job.resultHash, /^[a-f0-9]{64}$/);
  assert.equal(job.resultHash, sha(readFileSync(job.resultRef)));
  assert.equal(rc.resultHash, job.resultHash);
  assert.notEqual(resolve(job.resultRef), resolve(c.alias), "可覆盖阶段别名不是权威结果");
  assert.equal(readFileSync(c.alias, "utf-8"), result.text, "阶段别名仍供旧调用方读取");
  const doneRows = readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8").trim().split(/\r?\n/).map(JSON.parse).filter((r) => r.job?.status === "done");
  assert.equal(doneRows.length, 1);
  assert.equal(doneRows[0].job.resultRef, rc.snapshot);
  assert.equal(doneRows[0].job.consumedOperationId, `consume:${job.jobId}:1`);
  assert.equal(doneRows[0].job.attempts[0].status, "consumed");
});

test("done 缓存返回经验证的完整 text，零重派且任务账不变", async () => {
  const c = fixture();
  const fresh = await dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias });
  const ledger = readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8");
  const reused = await dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias });
  assert.equal(reused.reused, true);
  assert.equal(reused.text, fresh.text);
  assert.equal(c.calls.length, 1);
  assert.equal(readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8"), ledger);
});

test("同阶段别名被另一 job 覆盖不污染旧 job 的不可变结果", async () => {
  const c = fixture();
  const first = await dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias });
  const firstJob = getJob(c.runDir, c.spec.jobId);
  const other = { ...c.spec, jobId: "flow2-s5:verify:fixture:two", input: "另一份输入 β" };
  await dispatchJob({}, c.runDir, other, c.deps, { snapshot: c.alias });
  const otherJob = getJob(c.runDir, other.jobId);
  const reused = await dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias });
  assert.equal(reused.text, first.text);
  assert.notEqual(firstJob.resultRef, otherJob.resultRef);
  assert.equal(boundText(c.runDir, firstJob), first.text);
  assert.equal(boundText(c.runDir, otherJob), "实际答案：另一份输入 β\n{\"done\":true}");
  assert.equal(c.calls.length, 2);
});

for (const kind of ["篡改", "丢失"]) test(`权威答案快照${kind} fail-closed，不重派、不改账或修补历史`, async () => {
  const c = fixture();
  await dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias });
  const job = getJob(c.runDir, c.spec.jobId);
  // RED 时旧派发没有 resultRef，旧别名就是它唯一保存的答案。
  const file = job.resultRef ?? c.alias;
  if (kind === "篡改") put(file, "被改写的旧答案"); else unlinkSync(file);
  const ledger = readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8");
  await assert.rejects(() => dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias }));
  assert.equal(c.calls.length, 1);
  assert.equal(readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8"), ledger);
});

const poison = {
  "回执 jobId": (j, rc) => { rc.jobId = "another-job"; },
  "回执 inputHash": (j, rc) => { rc.inputHash = "0".repeat(16); },
  "短 resultHash": (j, rc) => { rc.resultHash = "a".repeat(16); },
  "snapshotFp": (j, rc) => { rc.snapshotFp = "0".repeat(64); },
  "无 snapshot": (j, rc) => { delete rc.snapshot; },
  "顶层 resultRef": (j) => { j.resultRef = null; },
  "顶层 resultHash": (j) => { j.resultHash = "0".repeat(64); },
};
for (const [kind, change] of Object.entries(poison)) test(`done 缓存 ${kind} 污染拒收，不补造证明`, async () => {
  const c = fixture();
  await dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias });
  const job = getJob(c.runDir, c.spec.jobId);
  change(job, completed(job));
  appendFileSync(join(c.runDir, "jobs.jsonl"), JSON.stringify({ op: "job", job }) + "\n");
  const ledger = readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8");
  await assert.rejects(() => dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias }));
  assert.equal(readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8"), ledger);
  assert.equal(c.calls.length, 1);
});

test("缓存输入 payload 篡改拒收，即使输入摘要与结果账未改", async () => {
  const c = fixture();
  await dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias });
  const job = getJob(c.runDir, c.spec.jobId);
  json(job.payloadRef, { input: "换过的输入" });
  await assert.rejects(() => dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias }));
  assert.equal(c.calls.length, 1);
});

test("legacy done 只有状态与共享文件仍拒收，不迁移、不补 hash", async () => {
  const c = fixture();
  submitJob(c.runDir, c.spec);
  transitionJob(c.runDir, c.spec.jobId, "done", { receipt: { gate: "dispatch", status: "done", conversationId: "legacy" } });
  put(c.alias, '{"schemaVersion":3,"done":true,"checks":[]}');
  const ledger = readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8");
  await assert.rejects(() => dispatchJob({}, c.runDir, c.spec, c.deps, { snapshot: c.alias }));
  assert.equal(readFileSync(join(c.runDir, "jobs.jsonl"), "utf-8"), ledger);
  assert.equal(c.calls.length, 0);
});

test("autoArchiveScribe 无 snapshot 参数也保存独立实际答案绑定", async () => {
  const c = fixture();
  const result = await autoArchiveScribe({}, c.runDir, c.root, c.deps, { stage: "S5-G5", decision: "H-STATIC-FIXTURE", submit: (spec) => dispatchJob({}, c.runDir, spec, c.deps) });
  assert.equal(result.dispatched, true);
  const job = getJob(c.runDir, result.jobId);
  assert.equal(boundText(c.runDir, job), `实际答案：${c.calls[0].input}\n{\"done\":true}`);
  assert.match(job.resultHash, /^[a-f0-9]{64}$/);
  assert.equal(readJobPayload(c.runDir, job).ok, true);
});

test("派发 failed 不产生 done 绑定", async () => {
  const c = fixture();
  c.deps.dispatch = async () => ({ status: "failed", reason: "假 host 执行失败" });
  await assert.rejects(() => dispatchJob({}, c.runDir, c.spec, c.deps), /未 done/);
  const job = getJob(c.runDir, c.spec.jobId);
  assert.equal(job.status, "failed");
  assert.equal(job.resultRef, null);
  assert.equal(completed(job), undefined);
});

async function stageFixture(t) {
  const c = fixture();
  acquire(c.runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: c.root });
  const lock = acquireProjectRunLock(c.root, { script: "s5-binding-test", runDir: c.runDir });
  t.after(() => lock.release());
  const wp = "analysis/底稿/底稿_ISS-1_保证金.xlsx";
  put(join(c.root, wp), "隔离底稿数据页：保证金100元，来源本期台账，方法逐笔核对");
  const fragment = { facts: "ISS-1 少记保证金100元", evidence: [{ file: "本期台账" }], periodStart: "2024-01-01", periodEnd: "2024-12-31" };
  const issue = { issueId: "ISS-1", issueRevision: 1, factsFp: sha(JSON.stringify(fragment)).slice(0, 16), packageId: "PKG-ISS-1", fragment, seq: 1 };
  const pkg = { packageId: "PKG-ISS-1", issueId: "ISS-1", issueRevision: 1, packageRevision: 1, state: "人工已审改", listRows: [{ rowId: "L-ISS-1", fp: "row", issueRevision: 1 }], workingPapers: [{ wpId: "WP-ISS-1", file: wp, fp: sha(readFileSync(join(c.root, wp))), issueRevision: 1 }], evidenceFps: ["台账"], receipts: { verifier: [{ ok: true, issueRevision: 1, packageRevision: 1 }], qa: [{ ok: true, issueRevision: 1, packageRevision: 1 }] }, approvals: [{ d: "H-FIX-G4", issueRevision: 1, packageRevision: 1, at: "2026-11-22T00:00:00Z" }], invalidApprovals: [], zeroIssues: false };
  put(join(c.runDir, "issue-packages.jsonl"), [JSON.stringify({ op: "issue", issue }), JSON.stringify({ op: "package", pkg })].join("\n") + "\n");
  // R1：批准消费核验可信凭据——夹具 G4 批准经正规合成入口（决定号保留 H-FIX-G4 供锚点断言）
  const tg4 = syntheticConfirm(c.runDir, { stage: "S4", g: "G4", matter: "获准问题｜隔离夹具", approver: "仅静态夹具" });
  put(join(c.runDir, "盲测_decisions.jsonl"), JSON.stringify({ ...tg4, d: "H-FIX-G4" }) + "\n");
  // 交付 redesign：S5 机械装配需并归结构＋FD 问题底稿（夹具种入）
  put(join(c.root, "analysis", "问题底稿", "问题底稿_FD-1_保证金.xlsx"), "隔离FD底稿：保证金100元证据汇总，来源本期台账");
  put(join(c.root, "analysis", "审计发现结构.json"), JSON.stringify({ version: 1, groups: [{ aspect: "保证金管理", findings: [{ fdId: "FD-1", title: "ISS-1 少记保证金", narrative: "ISS-1 少记保证金100元，账面记录与合同约定存在差异，差异值与负面影响见问题底稿证据汇总。", sourceIssues: ["ISS-1"] }] }] }));
  const reviewCalls = [], answers = new Map();
  let feedback = null;
  const deps = {
    openRun: async () => ({ close: async () => {} }),
    dispatch: async (run, agent, input, opts) => {
      c.calls.push({ agent, input, ...opts });
      let answer;
      const rid = opts.requestId;
      if (rid.startsWith("flow2-s5:sec:")) {
        // 分节撰写（2026-11-25 起整篇 draft 派发退役）：逐节落 runDir/report-sections/<tag>/<key>.md，runner 装配进中间稿
        const rest = rid.slice("flow2-s5:sec:".length), key = rest.split(":").pop(), tag = rest.slice(0, rest.length - key.length - 1);
        const body = key.startsWith("10-finding-")
          ? "### 问题1　保证金核对\n\nISS-1 少记保证金100元。按获准问题逐条报告，事实与本期台账和合同依据对应，批准账 H-FIX-G4。\n"
          : `## ${key}\n\n隔离报告节（TEST_ONLY）：按获准包版本出具，事实白描不虚构。\n`;
        put(join(c.runDir, "report-sections", tag.replace(/[^\w.-]/g, "_"), `${key}.md`), body);
        answer = JSON.stringify({ section: key, done: true });
      } else if (rid.startsWith("flow2-s5:ppt:")) {
        put(join(c.root, "analysis", "PPT汇报内容.md"), "# PPT 汇报内容\n\nISS-1 少记保证金100元。事实与本期台账对应，保留原问题号及批准账 H-FIX-G4。\n");
        answer = JSON.stringify({ ppt: "analysis/PPT汇报内容.md", done: true });
      } else if (rid.startsWith("flow2-s5:rev:")) {
        const draftFile = join(c.runDir, "中间稿", "审计发现.md");
        put(draftFile, readFileSync(draftFile, "utf-8") + "\n（G5 审改已按意见收敛措辞，事实与数字未动。）\n");
        answer = JSON.stringify({ rev: "审计发现.md", done: true });
      } else if (rid.startsWith("flow2-s5:review:")) { // A3：S5 QA 复核假回执（coverage 原样回显）
        assert.equal(agent, "qa-gatekeeper");
        const covLine = input.split("\n").find((l) => l.startsWith("验收对象版本："));
        answer = JSON.stringify({ fail_items: [], coverage: JSON.parse(covLine.slice("验收对象版本：".length)), done: true });
      } else {
        assert.equal(agent, "verifier");
        const header = JSON.parse(input.split("\n").find((l) => l.startsWith('{"reviewPolicyHash"')));
        const tag = input.split("\n").find((l) => l.startsWith("报告版本：")).slice(5).trim();
        answer = JSON.stringify({ schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash, coverage: { inputSetHash: header.inputSetHash, packageBindings: header.packageBindings, artifacts: header.artifacts, issueIds: header.issueIds, sections: header.sections }, checks: [] });
      }
      answers.set(rid, answer);
      return { status: "done", conversationId: "fake-stage", requestId: rid, agent, answer };
    },
    answerText: async (run, settled) => settled.answer,
    renderReport: async ({ sourceFile, outputFile, reportInputs }) => {
      put(outputFile, `FAKE-DOCX\n${readFileSync(sourceFile, "utf-8")}`);
      return { sourceHash: sha(readFileSync(sourceFile)), inputSetHash: computeInputSetHash(reportInputs) };
    },
    inspectReport: async () => ({ contentPassed: true, layoutState: "unverified", issues: [] }),
    reviewDeliverable: async (run, opts) => { reviewCalls.push(opts); if (feedback) await opts.revise(feedback, 1); return { approved: false, awaitingClearance: true }; },
  };
  const argv = ["--project-root", c.root, "--run-dir", c.runDir, "--report-order", "隔离报告指令"];
  return { ...c, deps, lock, argv, wp, answers, reviewCalls, reviseNext: () => { feedback = "仅修改被点措辞"; }, run: () => runFlow2S5Service(argv, deps, lock) };
}

test("S5 生产阶段起草与复核 fresh 完成账都可被实际结果消费者读取", async (t) => {
  const c = await stageFixture(t);
  const result = await c.run();
  assert.equal(result.review?.awaitingClearance, true);
  const jobs = listJobs(c.runDir).filter((j) => j.jobId.startsWith("flow2-s5:"));
  assert.equal(jobs.length, STAGE_JOBS);
  for (const job of jobs) assert.equal(boundText(c.runDir, job), c.answers.get(job.jobId));
});

test("S5 缓存 verifier 消费绑定 text，不读取被篡改的阶段别名", async (t) => {
  const c = await stageFixture(t);
  const first = await c.run();
  for (const f of readdirSync(join(c.runDir, "flow2-s5-snaps"))) if (f.endsWith(".json")) put(join(c.runDir, "flow2-s5-snaps", f), "别名被另一调用覆盖，不是回执");
  const second = await c.run();
  assert.equal(second.review?.awaitingClearance, true);
  assert.notEqual(second.reviewIncomplete, true);
  assert.equal(c.calls.length, STAGE_JOBS);
});

test("G5 revise 的缓存起草/复核也消费绑定 text，不读共享别名", async (t) => {
  const c = await stageFixture(t);
  await c.run();
  const stateFile = join(c.runDir, "s5-report.json"), original = readFileSync(stateFile, "utf-8");
  await c.reviewCalls[0].revise("仅修改被点措辞", 1);
  for (const f of readdirSync(join(c.runDir, "flow2-s5-snaps"))) if (f.endsWith(".json")) put(join(c.runDir, "flow2-s5-snaps", f), "别名污染");
  put(stateFile, original); // 合成崩溃恢复窗口，不迁移真实 run。
  c.reviseNext();
  const resumed = await c.run();
  assert.equal(resumed.review?.awaitingClearance, true);
  const rids = c.calls.map((x) => x.requestId);
  assert.equal(new Set(rids).size, rids.length, "缓存内容版起草与复核不重派（同一 jobId 不二次派发）");
});

test("fresh S5 生产结果到真实 delivery consumer 兼容（审批全为静态夹具）", async (t) => {
  const c = await stageFixture(t);
  await c.run();
  put(join(c.root, "project_profile", "project_brief.md"), "被审计单位：甲公司\n审计范围：管理链条＝采购→结算。\n审计期间：2024-01-01 至 2024-12-31\n");
  json(join(c.root, "资料清单", "主清单.json"), { version: 1, nextSeq: 2, history: [], items: [{ itemId: "M-1", name: "保证金台账", status: "已分析", source: "本期资料", summary: "全量事实", links: { programs: ["P01"], issues: [] }, receipts: { read: [], analyzed: [] } }] });
  json(join(c.root, "deliverables", "programs.json"), { programs: [{ id: "P01", 事项名称: "保证金核对" }] });
  json(join(c.root, "deliverables", "units.json"), { units: [{ unitId: "U01" }] });
  // 本线 S2：md 渲染源稿在 runDir 中间稿（不进交付目录）；分域研判件进 G1 批准绑定
  put(join(c.runDir, "中间稿", "审计方案.md"), "# 审计方案\n按本期台账与合同核对保证金");
  put(join(c.runDir, "中间稿", "附表.md"), "# 附表\n逐笔核对保证金");
  for (const domain of ["采购", "结算"]) json(join(c.root, "analysis", "s2-domains", `${domain}.json`), { 程序候选: [{ id: "P01" }] });
  json(join(c.root, "analysis", "s2-domain-plan.json"), { auditType: { 类型: "采购专项", 判断依据: "夹具" }, domains: ["采购", "结算"].map((域名) => ({ 域名, 覆盖业务环节: "夹具", 风险依据: "夹具", 分域理由: "夹具" })) });
  for (const file of ["deliverables/审计方案.docx", "deliverables/方案附表.xlsx", "deliverables/审计程序明细.xlsx", "deliverables/审计通知书.docx"]) put(join(c.root, file), `隔离 Office 夹具：${file}`); // 00 通知书＝交付契约 S1 出厂件（280424b 契约 8→10 件）
  put(join(c.runDir, "s3-checks.jsonl"), '{"programId":"P01","checkId":"P01-C1","conclusion":"核查完整事实","status":"confirmed"}\n');
  const sources = ["中间稿/审计方案.md", "中间稿/附表.md", "deliverables/programs.json", "deliverables/units.json"];
  const outputs = ["deliverables/审计方案.docx", "deliverables/方案附表.xlsx", "deliverables/审计程序明细.xlsx"];
  const sourceBytes = (f) => readFileSync(join(f.startsWith("中间稿/") ? c.runDir : c.root, f));
  json(join(c.runDir, "flow2-s2-render-state.json"), { sources: Object.fromEntries(sources.map((f) => [f, sha(sourceBytes(f))])), outputs: Object.fromEntries(outputs.map((f) => [f, sha(readFileSync(join(c.root, f)))])) });
  // 非 S5 上游也经真实生产 dispatchJob 生成完成账，不手工种兼容回执作为成功证据。
  const upstream = { dispatch: async (run, agent, input, opts) => ({ status: "done", conversationId: "fake-upstream", requestId: opts.requestId, answer: input }), answerText: async (run, s) => s.answer };
  await dispatchJob({}, c.runDir, { jobId: "flow2-s2:plan:12345678", agent: "plan-writer", input: "隔离方案完成" }, upstream);
  await dispatchJob({}, c.runDir, { jobId: "flow2-s4:wp:P01:fixture", agent: "working-paper-writer", input: JSON.stringify({ done: true, wps: [{ issueId: "ISS-1", wpId: "WP-ISS-1", file: c.wp }] }) }, upstream);
  await dispatchJob({}, c.runDir, { jobId: "flow2-s4:fdwp:g0:fixture", agent: "working-paper-writer", input: JSON.stringify({ done: true, fdPapers: [{ fdId: "FD-1", file: "analysis/问题底稿/问题底稿_FD-1_保证金.xlsx" }] }) }, upstream); // 交付 redesign：FD 问题底稿编制回执
  const s2Inputs = { facts: { 被审计单位: "甲公司", 审计范围: "管理链条＝采购→结算。", 审计期间: "2024-01-01 至 2024-12-31" }, materials: [{ itemId: "M-1", source: "本期资料", summary: "全量事实" }], domains: ["采购", "结算"].map((d) => ({ file: `analysis/s2-domains/${d}.json`, sha256: sha(readFileSync(join(c.root, "analysis", "s2-domains", `${d}.json`))) })).sort((a, b) => a.file < b.file ? -1 : 1), domainPlan: { domains: ["采购", "结算"], sha256: sha(readFileSync(join(c.root, "analysis", "s2-domain-plan.json"))) }, programs: [{ id: "P01", 事项名称: "保证金核对" }], units: ["U01"] };
  const s2Snapshot = await captureArtifactSnapshot({ projectRoot: c.root, files: [...outputs, "deliverables/programs.json"], sourceRevision: "S2方案批:12345678", inputBindings: s2Inputs });
  const st = JSON.parse(readFileSync(join(c.runDir, "s5-report.json"), "utf-8"));
  const tg1 = syntheticConfirm(c.runDir, { stage: "S2", g: "G1", matter: `方案批准｜S2方案批:12345678｜snap:${s2Snapshot.snapshotHash}`, approver: "仅静态夹具" });
  const tg4d = syntheticConfirm(c.runDir, { stage: "S4", g: "G4", matter: `获准问题｜${st.reportRevision}`, approver: "仅静态夹具" });
  const tg5 = syntheticConfirm(c.runDir, { stage: "S5", g: "G5", matter: `报告批准｜${st.reportRevision}｜snap:${st.snapshotHash}`, approver: "仅静态夹具" });
  const tg6 = syntheticConfirm(c.runDir, { stage: "S5", g: "G6", matter: "报告沟通完成确认", approver: "仅静态夹具", bindings: { reportRevision: st.reportRevision, g5Decision: "H-FIX-G5" } });
  const decisions = [
    { d: "H-FIX-G1", stage: "S2", gate: "G1", matter: `方案批准｜S2方案批:12345678｜snap:${s2Snapshot.snapshotHash}`, at: "2026-11-21T00:00:00Z", trustedRef: tg1.trustedRef },
    { d: "H-FIX-G4", stage: "S4", gate: "G4", matter: `获准问题｜${st.reportRevision}`, at: "2026-11-22T00:00:00Z", trustedRef: tg4d.trustedRef },
    { d: "H-FIX-G5", stage: "S5", gate: "G5", matter: `报告批准｜${st.reportRevision}｜snap:${st.snapshotHash}`, at: "2026-11-22T01:00:00Z", trustedRef: tg5.trustedRef },
    { d: "H-FIX-G6", stage: "S5", gate: "G6", matter: "报告沟通完成确认", at: "2026-11-22T02:00:00Z", trustedRef: tg6.trustedRef, bindings: { reportRevision: st.reportRevision, g5Decision: "H-FIX-G5" } },
  ].map((d) => ({ ...d, channel: "human", flowVersion: "flow-v2", type: "confirm", approver: "仅静态夹具", text: "夹具确认通过" }));
  put(join(c.runDir, "盲测_decisions.jsonl"), decisions.map(JSON.stringify).join("\n") + "\n");
  c.lock.release();
  const deliveryCalls = [];
  const deliveryDeps = {
    openRun: async () => ({ close: async () => {} }),
    dispatch: async (run, agent, input, opts) => {
      deliveryCalls.push(input);
      return { status: "done", conversationId: "fake-delivery", requestId: opts.requestId, answer: input.includes("底稿导读") ? "# 底稿导读\n\nISS-1 保证金核对：来源本期台账，方法逐笔核对，保留原问题号及全量明细数据页。\n" : "## 读我\n本期台账保证金核对，保留全部事实、依据与证据定位。\n\n## 明细\n|问题|事实与依据|批准与证据|\n|---|---|---|\n|ISS-1|本期少记100元，按合同留保证金，建议补记。|H-FIX-G4，本期台账第一行|\n" };
    },
    answerText: async (run, settled) => settled.answer,
    spawnPy: async (script, args) => { put(args[1], readFileSync(args[0], "utf-8")); return { code: 0 }; },
    inspectOffice: async () => ({ ok: true }),
  };
  const out = join(c.dir, "out"), argv = ["--project-root", c.root, "--run-dir", c.runDir, "--out-dir", out];
  const result = await runFlow2Delivery(argv, deliveryDeps);
  assert.equal(result.ok, true);
  assert.equal(deliveryCalls.length, 7);
  assert.equal((await runFlow2Delivery(argv, deliveryDeps)).ok, true);
  assert.equal(deliveryCalls.length, 7, "真实消费者缓存零重派");
  const verifier = listJobs(c.runDir).find((j) => j.jobId.startsWith("flow2-s5:verify:"));
  assert.equal(boundText(c.runDir, verifier), c.answers.get(verifier.jobId));
});
