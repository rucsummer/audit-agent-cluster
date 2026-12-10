// gap⑤ 回归：index-check 同号缺号（历史项目实案 ISS-9/ISS-21 同核查单 P15-U1-C2 双开号→闭合断裂；
// ISS-2 降资料不足被排除→流水缺号）。修（设计内，不自动改号吞并，**旧获准片段不迁移**既有安全语义）：
// 实质改判仍发新号（旧号保留不动）＋作废保留号纯由有效账派生（deriveVoidedIssues）＋index-check 闭合/缺号豁免。
// 注：复用原号换版（supersedeIssueFacts）会迁移旧获准片段，与 s3-evidence-binding-regression「旧获准片段不迁移」
// 安全语义冲突，故不采用；改用作废保留＋有效账派生豁免（任务明示的「作废保留行＋闭合闸豁免」口径）。
// 用法：node --test tests/gap5-issue-number-reuse-regression.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S3, readChecks } from "../scripts/flow2-s3.mjs";
import { deriveVoidedIssues } from "../scripts/flow2-s5.mjs";
import * as ip from "../src/issue-package.mjs";
import { checkUniqueOccurrences, assertIntegrity } from "../src/index-check.mjs";
import { acquire } from "../src/control.mjs";
import { whenXlsxIdle } from "../src/deliverables.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "gap5-issue-number-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;

// ── 单元：index-check 豁免（作废号豁免，非作废仍抓，闸不减）──
test("index-check：作废保留号豁免流水缺号与闭合（非作废仍抓）", () => {
  assert.equal(checkUniqueOccurrences([{ id: "ISS-1" }, { id: "ISS-3" }], { voided: ["ISS-2"] }).filter((v) => v.rule === "serial-gap").length, 0);
  assert.ok(checkUniqueOccurrences([{ id: "ISS-1" }, { id: "ISS-3" }]).some((v) => v.rule === "serial-gap"), "未作废缺号仍抓");
  assert.ok(checkUniqueOccurrences([{ id: "ISS-1" }, { id: "ISS-4" }], { voided: ["ISS-2"] }).some((v) => v.rule === "serial-gap"), "ISS-3 未作废仍抓");
  const lists = {
    核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1", "处置(进问题清单ISS-xxx/关闭/转资料索取M-xxx)": "进问题清单ISS-21" }],
    问题清单: [{ "问题编号(ISS-xxx)": "ISS-9" }],
  };
  assert.ok(assertIntegrity(lists).some((v) => v.rule === "closure"), "无豁免闭合断裂仍抓");
  const exempt = assertIntegrity({ ...lists, voidedIssues: ["ISS-9"] });
  assert.ok(!exempt.some((v) => v.rule === "closure" && v.id === "ISS-9"), "作废号 ISS-9 来源断裂豁免");
});

// ── 单元：deriveVoidedIssues 有效账派生（不改问题包账）──
test("deriveVoidedIssues：降级/被新号取代判作废；当前号与跨 run 策展件保留；不改问题包账", () => {
  const runDir = join(ROOT, `d${++seq}`); mkdirSync(runDir, { recursive: true });
  const reg = (id, checkId, programId) => ip.registerIssue(runDir, id, { issueId: id, checkId, programId, conclusion: "confirmed", facts: "f" }, { stage: "S3" });
  reg("ISS-2", "P23-U1-C2", "P23"); // 降级
  reg("ISS-9", "P15-U1-C2", "P15"); // 被 ISS-21 取代
  reg("ISS-21", "P15-U1-C2", "P15"); // 当前号
  reg("ISS-5", "P99-C1", "P99"); // 跨 run 策展（有效账无此单）
  const line = (op, rec) => JSON.stringify({ op, rec }) + "\n";
  writeFileSync(join(runDir, "s3-checks.jsonl"),
    line("check", { programId: "P23", checkId: "P23-U1-C2", conclusion: "confirmed", issueId: "ISS-2" }) +
    line("supersede", { programId: "P23", checkId: "P23-U1-C2", conclusion: "insufficient" }) +
    line("check", { programId: "P15", checkId: "P15-U1-C2", conclusion: "confirmed", issueId: "ISS-9" }) +
    line("supersede", { programId: "P15", checkId: "P15-U1-C2", conclusion: "confirmed", issueId: "ISS-21" }), "utf-8");
  const before = readFileSync(join(runDir, ip.PACKAGES_FILE), "utf-8");
  const voided = deriveVoidedIssues(runDir);
  assert.ok(voided.includes("ISS-2"), "降级判作废");
  assert.ok(voided.includes("ISS-9"), "被新号取代判作废");
  assert.ok(!voided.includes("ISS-21"), "当前号保留");
  assert.ok(!voided.includes("ISS-5"), "跨 run 策展件保留不判作废");
  assert.equal(readFileSync(join(runDir, ip.PACKAGES_FILE), "utf-8"), before, "派生不改问题包账（旧获准片段不迁移）");
});

// ── 端到端：实质改判发新号＋旧号保留不动＋有效账派生豁免 ──
const PACK_MIN = {
  trail: [{ read: "读 evidence/核对明细.xlsx 全量", conclusion: "差异可复现" }], detailTables: [{ table: "核对明细", rows: 1 }],
  subjectEntity: "被审计单位",
  negativeImpact: "被审计单位自身控制运行失效，登记与审批义务未履行，存在合规风险",
  consequenceEvidence: "原始凭证与业务记录逐笔核对，控制失效已在实际业务记录中留下可追溯痕迹",
};
function mkCase() {
  const n = ++seq;
  const root = join(ROOT, `p${n}`); const runDir = join(ROOT, `pr${n}`);
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(join(root, "deliverables"), { recursive: true });
  mkdirSync(join(root, "evidence"), { recursive: true });
  writeFileSync(join(root, "evidence", "核对明细.xlsx"), "synthetic evidence\n", "utf-8");
  writeFileSync(join(root, "project_profile", "project_brief.md"), "# 名片\n- 被审计单位：甲\n- 审计范围：x\n- 审计期间：2023\n", "utf-8");
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [
    { id: "P001", 事项名称: "服务时间记录核对", 程序步骤: ["核服务时间"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01" },
  ] }), "utf-8");
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  assert.ok(r.ok, r.reason);
  return { root, runDir };
}
function mkDeps(queue) {
  const dispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (rid.startsWith("flow2-s3:read:")) return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ itemId: rid.slice(14), summary: "已通读全件", limits: "无", done: true }) };
    if (rid.startsWith("flow2-s3:exec:")) { const checks = queue.shift() ?? queue.last; return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId: "P001", checks, done: true }) }; }
    throw new Error(`意外派发：${agent}｜${rid}`);
  };
  const deps = {
    openRun: async (runDir, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir, root: { id: "fake-root", commit: async (fn) => { await fn({ doc: async () => ({ receipts: [] }) }); } }, close: async () => {} }),
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
    dispatch, answerText: async (r, s) => s.answer ?? "",
    execProgram: async (run, spec) => { const s = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId }); return { ok: s.status === "done", settled: s, retries: 0 }; },
    findLiveProgramTask: async () => undefined, now: () => Date.now(),
  };
  return deps;
}
const drain = async (root) => { await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx")).catch(() => {}); await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx")).catch(() => {}); };
const confirmed = (facts) => [{ checkId: "P001-C1", subject: "服务时间", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts, evidence: [{ file: "evidence/核对明细.xlsx" }], ...PACK_MIN }];

test("端到端：实质改判发新号 ISS-2＋旧号 ISS-1 保留不动＋有效账派生 ISS-1 作废（闭合豁免）", async () => {
  const { root, runDir } = mkCase();
  const q1 = [confirmed("白描事实甲")]; q1.last = q1[0];
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], mkDeps(q1)); await drain(root);
  const oldIssue = ip.readPackages(runDir).issues.get("ISS-1");
  const q2 = [confirmed("白描事实乙（来源路径修正）")]; q2.last = q2[0];
  const r2 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--retry-note", "P001:来源路径修正"], mkDeps(q2)); await drain(root);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(readChecks(runDir).get("P001|P001-C1")?.issueId, "ISS-2", "实质改判发新号 ISS-2");
  assert.deepEqual(ip.readPackages(runDir).issues.get("ISS-1"), oldIssue, "旧号 ISS-1 保留不动（旧获准片段不迁移安全语义）");
  const voided = deriveVoidedIssues(runDir);
  assert.ok(voided.includes("ISS-1"), "有效账派生 ISS-1 作废（被 ISS-2 取代）");
  assert.ok(!voided.includes("ISS-2"), "当前号 ISS-2 保留");
  // 闭合豁免：核查清单承诺 ISS-2、问题清单持 ISS-1（旧）→ ISS-1 作废豁免来源断裂
  const lists = { 核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1", "处置(进问题清单ISS-xxx/关闭/转资料索取M-xxx)": "进问题清单ISS-2" }], 问题清单: [{ "问题编号(ISS-xxx)": "ISS-1" }] };
  assert.ok(!assertIntegrity({ ...lists, voidedIssues: voided }).some((v) => v.rule === "closure" && v.id === "ISS-1"), "ISS-1 作废豁免闭合");
});

test("端到端：confirmed→insufficient 降级→旧号保留＋有效账派生作废（缺号豁免）", async () => {
  const { root, runDir } = mkCase();
  const q1 = [confirmed("白描事实甲")]; q1.last = q1[0];
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], mkDeps(q1)); await drain(root);
  const oldIssue = ip.readPackages(runDir).issues.get("ISS-1");
  const insuff = [{ checkId: "P001-C1", subject: "服务时间", conclusion: "insufficient", process: "p", logic: "l", basis: "b", gap: { 资料名: "合同正本", 缺什么: "正本未在卷", 找谁要: "被审计单位" } }];
  const q2 = [insuff]; q2.last = insuff;
  const r2 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--retry-note", "P001:改判资料不足"], mkDeps(q2)); await drain(root);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(readChecks(runDir).get("P001|P001-C1")?.conclusion, "insufficient");
  assert.deepEqual(ip.readPackages(runDir).issues.get("ISS-1"), oldIssue, "旧号保留不动（作废保留行，不删不改）");
  const voided = deriveVoidedIssues(runDir);
  assert.ok(voided.includes("ISS-1"), "降级有效账派生作废");
  assert.equal(checkUniqueOccurrences([{ id: "ISS-2" }], { voided }).filter((v) => v.rule === "serial-gap").length, 0, "ISS-1 作废豁免缺号");
});