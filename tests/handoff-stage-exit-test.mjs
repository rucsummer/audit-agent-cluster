// 现行流程段尾移交检查自测（零模型）：runs/<run>/feedback/handoff.jsonl 有未清移交时，
// 段出口（reviewDeliverable 管的 S1/S2/S4/S5 与 S3 收尾）须落 RunLedger 回执并在控制台点名提示；
// 默认档不拦截本段；清账文件覆盖后不再提示。
// 用法：node tests/handoff-stage-exit-test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquire } from "../src/control.mjs";
import { reviewDeliverable } from "../src/review.mjs";
import { runFlow2S3 } from "../scripts/flow2-s3.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "handoff-exit-"));

const mkProject = (name) => { const root = join(t, name); mkdirSync(join(root, "project_profile"), { recursive: true }); return root; };
const mkRun = (name, root) => {
  const runDir = join(t, `${name}-run`);
  mkdirSync(join(runDir, "feedback"), { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  if (!r.ok) throw new Error(r.reason);
  return runDir;
};
const seedHandoffs = (runDir) => writeFileSync(join(runDir, "feedback", "handoff.jsonl"), [
  { at: "2026-11-01T02:00:00.000Z", agent: "business-analyst", reason: "金额口径待裁定", context_summary: "", expected_action: "裁定" },
  { at: "2026-11-01T03:00:00.000Z", agent: "contract-analyst", reason: "缺合同原件", context_summary: "", expected_action: "发函索取" },
].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");

const fakeRun = (runDir, cwd, receipts) => ({
  ctx: {}, cwd, runDir, control: undefined,
  root: { id: "fake-root", commit: async (fn) => { const doc = { receipts }; await fn({ doc: async () => doc }); } },
  close: async () => {},
});

async function captureConsole(fn) {
  const lines = [];
  const orig = { log: console.log, error: console.error };
  console.log = (...a) => lines.push(a.join(" "));
  console.error = (...a) => lines.push(a.join(" "));
  try { return { value: await fn().catch((e) => e), out: lines.join("\n") }; }
  finally { Object.assign(console, orig); }
}

const pendingReceipt = (receipts, stage, n) => receipts.some((r) => r.gate === "handoff" && r.stage === stage && r.pendingHandoffs === n);

{
  console.log("reviewDeliverable 段出口：未清移交落回执 + 点名提示，不改变本段结果");
  const root = mkProject("R");
  const runDir = mkRun("R", root);
  seedHandoffs(runDir);
  const receipts = [];
  const { value, out } = await captureConsole(() => reviewDeliverable(fakeRun(runDir, root, receipts), { stage: "S1", g: "G2", label: "资料清单", deliverables: [] }));
  ok("落未清移交回执（S1，2 条）", pendingReceipt(receipts, "S1", 2));
  ok("控制台点名提示待处理移交", /待处理移交·S1/.test(out) && /2 条/.test(out));
  ok("提示带移交文件位置", out.includes(join(runDir, "feedback", "handoff.jsonl")));
  ok("默认档不拦截：本段仍按原逻辑停等人工确认", value?.awaitingClearance === true);

  writeFileSync(join(runDir, "feedback", "handoff-clearance.json"), JSON.stringify({ clearedAt: "2026-11-02T00:00:00.000Z" }), "utf-8");
  const receipts2 = [];
  const again = await captureConsole(() => reviewDeliverable(fakeRun(runDir, root, receipts2), { stage: "S1", g: "G2", label: "资料清单", deliverables: [] }));
  ok("清账后不再提示", !/待处理移交/.test(again.out) && !receipts2.some((r) => r.pendingHandoffs));
}

let EV_FP = ""; // 每场景实测证据指纹（freezeEvidence 要求 fp 为真实 SHA256 前缀）
const PACK_MIN = { trail: [{ read: "读 evidence/核对明细.xlsx 全量", conclusion: "差异可复现" }], detailTables: [{ table: "核对明细", rows: 1 }] };
const s3Deps = (fail) => ({
  openRun: async (runDir, opts = {}) => fakeRun(runDir, opts.cwd, s3Deps.receipts),
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
  dispatch: async () => { throw new Error("S3 夹具不应走 dispatch"); },
  answerText: async (r, s) => s.answer ?? "",
  execProgram: async (run, spec) => {
    if (fail) return { ok: false, settled: { status: "error", reason: "夹具注入失败" }, retries: 0 };
    const checks = [{ checkId: "P001-C1", subject: "保证金收退一致性", conclusion: "confirmed", subjectEntity: "被审计单位", negativeImpact: "少记 30 万元（少计类实际后果）", consequenceEvidence: "差异已传导到实际结算：结算单与台账勾稽见 evidence/核对明细.xlsx", benchmark: { basis: "保证金收退按合同约定金额与时限执行", source: "采购合同（TEST_ONLY 合成）", ref: "第 3 条第 2 款", quote: "乙方应于合同签订后五个工作日内缴纳保证金，退还时按合同第 3 条约定金额无息退还。", claims: [{ claim: "保证金少记 30 万元", evidence: "evidence/核对明细.xlsx" }] }, process: "全量勾稽", logic: "差异可重算", basis: "合同台账", facts: "白描事实：少记 30 万元", evidence: [{ file: "evidence/核对明细.xlsx", fp: EV_FP }], ...PACK_MIN }];
    return { ok: true, settled: { status: "done", conversationId: "c1", answer: JSON.stringify({ segment: "flow2-s3", programId: "P001", checks, done: true }) }, retries: 0 };
  },
  findLiveProgramTask: async () => undefined,
  now: () => Date.now(),
});
const writePrograms = (root) => {
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ programs: [
    { id: "P001", 事项名称: "保证金收退核对", 程序步骤: ["勾稽收退流水"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01" },
  ] }), "utf-8");
};

for (const [name, failRun] of [["S3 正常收尾", false], ["S3 停线收尾", true]]) {
  console.log(`${name}：未清移交同样落回执 + 点名提示`);
  const root = mkProject(name);
  const runDir = mkRun(name, root);
  writePrograms(root);
  mkdirSync(join(root, "evidence"), { recursive: true });
  writeFileSync(join(root, "evidence", "核对明细.xlsx"), "TEST_ONLY 合成证据占位（freezeEvidence 只要求非空普通文件）");
  EV_FP = createHash("sha256").update(readFileSync(join(root, "evidence", "核对明细.xlsx"))).digest("hex").slice(0, 16);
  seedHandoffs(runDir);
  s3Deps.receipts = [];
  const { value, out } = await captureConsole(() => runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], s3Deps(failRun)));
  ok(failRun ? "停线照旧（FAILED）" : "本段照常完成", failRun ? value?.code === "FAILED" : value?.ok === true);
  ok("落未清移交回执（S3，2 条）", pendingReceipt(s3Deps.receipts, "S3", 2));
  ok("控制台点名提示待处理移交", /待处理移交·S3/.test(out) && /2 条/.test(out));
}

rmSync(t, { recursive: true, force: true });
console.log(`\nhandoff-stage-exit-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
