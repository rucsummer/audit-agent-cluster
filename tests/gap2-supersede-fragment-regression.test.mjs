// gap② 回归：supersede 不回写片段（历史项目全量实案 ISS-2：P23-U1-C2 confirmed→insufficient，
// frag-ISS-2.json 陈旧仍 confirmed → S4 据陈旧片段误报证实）。
// 钉死：①S3 supersede 改判回写旧 frag 标 superseded（保留原冻结 facts/conclusion，幂等、缺件不补造）；
//       ②S4 输入按有效账筛（readChecks supersede 优先）＋片段 superseded 标记双保险排除陈旧片段，有效/未知不误杀；
//       ③端到端：runFlow2S3 首跑 confirmed→retry-note 重跑 insufficient → frag 被标 → S4 筛除。
// 用法：node --test tests/gap2-supersede-fragment-regression.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { runFlow2S3, readChecks, markFragmentSuperseded } from "../scripts/flow2-s3.mjs";
import { filterStaleFragments } from "../scripts/flow2-s4.mjs";
import { acquire } from "../src/control.mjs";
import { whenXlsxIdle } from "../src/deliverables.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "gap2-supersede-frag-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;

// ── 单元：markFragmentSuperseded ──
test("markFragmentSuperseded：加标记保留原冻结事实，幂等，缺件不补造", () => {
  const root = join(ROOT, `m${++seq}`);
  mkdirSync(join(root, "issues"), { recursive: true });
  const frag = { issueId: "ISS-2", checkId: "P23-U1-C2", programId: "P23", conclusion: "confirmed", facts: "白描事实：折算分母多计 174,640 元" };
  writeFileSync(join(root, "issues", "frag-ISS-2.json"), JSON.stringify(frag, null, 2), "utf-8");
  markFragmentSuperseded(root, "ISS-2", { programId: "P23", checkId: "P23-U1-C2", effectiveConclusion: "insufficient", supersededByIssueId: null, jobId: "j1", now: 1700000000000 });
  const marked = JSON.parse(readFileSync(join(root, "issues", "frag-ISS-2.json"), "utf-8"));
  assert.equal(marked.superseded, true);
  assert.equal(marked.effectiveConclusion, "insufficient");
  assert.equal(marked.conclusion, "confirmed", "原冻结 conclusion 保留（不改历史事实）");
  assert.equal(marked.facts, frag.facts, "原 facts 保留");
  assert.equal(marked.supersededByCheckId, "P23-U1-C2");
  // 幂等：同参再标不重写（supersededAt 不变）
  const at1 = marked.supersededAt;
  markFragmentSuperseded(root, "ISS-2", { programId: "P23", checkId: "P23-U1-C2", effectiveConclusion: "insufficient", supersededByIssueId: null, jobId: "j1", now: 1700000000000 });
  assert.equal(JSON.parse(readFileSync(join(root, "issues", "frag-ISS-2.json"), "utf-8")).supersededAt, at1);
  // 缺件不补造
  markFragmentSuperseded(root, "ISS-99", { programId: "P23", checkId: "X", effectiveConclusion: "insufficient", supersededByIssueId: null, jobId: "j", now: 1 });
  assert.ok(!existsSync(join(root, "issues", "frag-ISS-99.json")));
});

// ── 单元：filterStaleFragments（S4 输入有效账筛）──
test("filterStaleFragments：superseded 标记＋有效账改判双保险排除；有效/未知不误杀", () => {
  const runDir = join(ROOT, `f${++seq}`);
  mkdirSync(runDir, { recursive: true });
  // 有效账：P23-U1-C2 supersede confirmed→insufficient（实案 ISS-2）；P13-U2-C1 仍 confirmed
  const line = (op, rec) => JSON.stringify({ op, rec }) + "\n";
  writeFileSync(join(runDir, "s3-checks.jsonl"),
    line("check", { programId: "P23", checkId: "P23-U1-C2", conclusion: "confirmed" }) +
    line("supersede", { programId: "P23", checkId: "P23-U1-C2", conclusion: "insufficient" }) +
    line("check", { programId: "P13", checkId: "P13-U2-C1", conclusion: "confirmed" }), "utf-8");
  const frags = [
    { issueId: "ISS-2", from: "a", fragment: { issueId: "ISS-2", programId: "P23", checkId: "P23-U1-C2", conclusion: "confirmed" } }, // 陈旧未标记→有效账兜底排除
    { issueId: "ISS-1", from: "b", fragment: { issueId: "ISS-1", programId: "P13", checkId: "P13-U2-C1", conclusion: "confirmed" } }, // 有效→保留
    { issueId: "ISS-7", from: "c", fragment: { issueId: "ISS-7", programId: "P99", checkId: "P99-C1", conclusion: "confirmed", superseded: true, effectiveConclusion: "refuted" } }, // 已标记→排除
    { issueId: "ISS-8", from: "d", fragment: { issueId: "ISS-8", programId: "P88", checkId: "P88-C1", conclusion: "confirmed" } }, // 有效账无此单（跨 run 策展）→保留不误杀
  ];
  const { kept, stale } = filterStaleFragments(frags, runDir);
  assert.deepEqual(kept.map((f) => f.issueId), ["ISS-1", "ISS-8"]);
  assert.equal(stale.length, 2);
  const iss2 = stale.find((s) => s.issueId === "ISS-2");
  assert.match(iss2.why, /有效账改判 insufficient/);
  assert.equal(iss2.effectiveConclusion, "insufficient");
  assert.match(stale.find((s) => s.issueId === "ISS-7").why, /superseded/);
});

// ── 端到端：runFlow2S3 supersede 改判 → frag 回写 → S4 筛除 ──
const PACK_MIN = {
  trail: [{ read: "读 evidence/核对明细.xlsx 全量", conclusion: "差异可复现" }], detailTables: [{ table: "核对明细", rows: 1 }],
  subjectEntity: "被审计单位",
  negativeImpact: "被审计单位自身控制运行失效，登记与审批义务未履行，存在合规风险",
  consequenceEvidence: "原始凭证与业务记录逐笔核对，控制失效已在实际业务记录中留下可追溯痕迹",
};
function mkCase() {
  const n = ++seq;
  const root = join(ROOT, `p${n}`);
  const runDir = join(ROOT, `r${n}`);
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(join(root, "deliverables"), { recursive: true });
  mkdirSync(join(root, "evidence"), { recursive: true });
  writeFileSync(join(root, "evidence", "核对明细.xlsx"), "synthetic evidence\n", "utf-8");
  writeFileSync(join(root, "project_profile", "project_brief.md"), "# 名片\n- 被审计单位：甲\n- 审计范围：x\n- 审计期间：2023\n", "utf-8");
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [
    { id: "P001", 事项名称: "保证金收退核对", 程序步骤: ["取合同台账"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01" },
  ] }), "utf-8");
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  assert.ok(r.ok, r.reason);
  return { root, runDir };
}
function mkDeps(checks) {
  const dispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (rid.startsWith("flow2-s3:read:")) return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ itemId: rid.slice(14), summary: "已通读全件", limits: "无", done: true }) };
    if (rid.startsWith("flow2-s3:exec:")) return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId: "P001", checks, done: true }) };
    throw new Error(`意外派发：${agent}｜${rid}`);
  };
  const deps = {
    openRun: async (runDir, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir, root: { id: "fake-root", commit: async (fn) => { await fn({ doc: async () => ({ receipts: [] }) }); } }, close: async () => {} }),
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
    dispatch, answerText: async (r, s) => s.answer ?? "",
    execProgram: async (run, spec) => { const s = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId }); return { ok: s.status === "done", settled: s, retries: 0 }; },
    findLiveProgramTask: async () => undefined,
    now: () => Date.now(),
  };
  return deps;
}
const drain = async (root) => { await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx")).catch(() => {}); await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx")).catch(() => {}); };

test("端到端：confirmed 立案→retry-note 重跑 insufficient supersede → 旧 frag 标 superseded → S4 筛除", async () => {
  const { root, runDir } = mkCase();
  const confirmed = [{ checkId: "P001-C1", subject: "保证金核对", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描事实 f", evidence: [{ file: "evidence/核对明细.xlsx" }], ...PACK_MIN }];
  const r1 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], mkDeps(confirmed));
  await drain(root);
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(readChecks(runDir).get("P001|P001-C1")?.conclusion, "confirmed");
  const fragPath = join(root, "issues", "frag-ISS-1.json");
  assert.ok(existsSync(fragPath), "confirmed 立案须写片段");
  assert.equal(JSON.parse(readFileSync(fragPath, "utf-8")).conclusion, "confirmed");
  // 重跑改判 insufficient（--retry-note 点名豁免 B6 跳过）
  const insufficient = [{ checkId: "P001-C1", subject: "保证金核对", conclusion: "insufficient", process: "p", logic: "l", basis: "b", gap: { 资料名: "合同正本", 缺什么: "正本未在卷", 找谁要: "被审计单位" } }];
  const r2 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--retry-note", "P001:复核改判资料不足"], mkDeps(insufficient));
  await drain(root);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(readChecks(runDir).get("P001|P001-C1")?.conclusion, "insufficient", "有效账 supersede 优先");
  const marked = JSON.parse(readFileSync(fragPath, "utf-8"));
  assert.equal(marked.superseded, true, "gap②：旧片段须回写标 superseded（不再陈旧 confirmed）");
  assert.equal(marked.effectiveConclusion, "insufficient");
  assert.equal(marked.conclusion, "confirmed", "原冻结结论保留供人核对");
  // S4 输入筛除该陈旧片段
  const { kept, stale } = filterStaleFragments([{ issueId: "ISS-1", from: fragPath, fragment: marked }], runDir);
  assert.equal(kept.length, 0);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].issueId, "ISS-1");
});