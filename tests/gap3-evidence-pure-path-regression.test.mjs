// gap③ 回归：证据格式缺陷复发（历史项目全量实案 P17-U3-C2 confirmed / P29-U2-C3 finding：
// evidence 把定位/说明词空格拼 .pdf/.json 路径后 → freezeEvidence 整串当路径 PATH_NOT_FOUND fail-closed 停线）。
// 钉死：①evidenceFileViolation 纯路径判据（空格/全角描述括号/字符串元素/缺 file 拒，纯路径放行）；
//       ②validateCheck confirmed＋finding 同卡，违则拒（走定向更正重派，不流到冻结闸停线）；
//       ③端到端：runFlow2S3 坏证据→自动更正重派（≤2 轮）→干净证据 done，不停线、不静默。
// 用法：node --test tests/gap3-evidence-pure-path-regression.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S3, readChecks, validateCheck, evidenceFileViolation, normalizeCheck } from "../scripts/flow2-s3.mjs";
import { acquire } from "../src/control.mjs";
import { whenXlsxIdle } from "../src/deliverables.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "gap3-evidence-path-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;

const PACK_MIN = {
  trail: [{ read: "读 evidence/核对明细.xlsx 全量", conclusion: "差异可复现" }], detailTables: [{ table: "核对明细", rows: 1 }],
  subjectEntity: "被审计单位",
  negativeImpact: "被审计单位自身控制运行失效，登记与审批义务未履行，存在合规风险",
  consequenceEvidence: "原始凭证与业务记录逐笔核对，控制失效已在实际业务记录中留下可追溯痕迹",
};

// ── 单元：evidenceFileViolation 纯路径判据 ──
test("evidenceFileViolation：纯路径放行；拼空格/全角描述括号/字符串元素/缺 file 拒", () => {
  assert.equal(evidenceFileViolation("P/C", [{ file: "资料/结算单/23年_历史项目6月.pdf", loc: "第4页签署栏", note: "签署栏核对" }]), null);
  assert.equal(evidenceFileViolation("P/C", [{ file: "analysis/P29/run_15db9cff99.json" }]), null);
  assert.equal(evidenceFileViolation("P/C", []), null);
  // 实案 P17-U3-C2：空格拼定位词
  assert.match(evidenceFileViolation("P17/U3-C2", [{ file: "资料/结算单/23年_历史项目6月.pdf 第4页签署栏" }]), /纯路径禁拼描述/);
  // 实案 P29-U2-C3：全角括号拼说明
  assert.match(evidenceFileViolation("P29/U2-C3", [{ file: "run_15db9cff99.json（全150行三计法拟合）" }]), /纯路径禁拼描述/);
  assert.match(evidenceFileViolation("P29/U2-C3", [{ file: "台账xlsx 2023年12月工作表（结算）" }]), /纯路径禁拼描述/);
  assert.match(evidenceFileViolation("P/C", [{ file: "png（条款二4.2原文影像）" }]), /纯路径禁拼描述/);
  // 字符串元素 / 缺 file
  assert.match(evidenceFileViolation("P/C", ["资料/结算单/23年_历史项目6月.pdf"]), /对象数组/);
  assert.match(evidenceFileViolation("P/C", [{ loc: "第4页" }]), /缺 file/);
});

// ── 单元：validateCheck confirmed＋finding 同卡 ──
test("validateCheck：confirmed 拼描述 evidence 拒（实案 P17-U3-C2），干净放行", () => {
  const base = { checkId: "P17-U3-C2", subject: "结算签署栏核对", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描事实 f", ...PACK_MIN };
  const bad = validateCheck("P17", { ...base, evidence: [{ file: "资料/结算单/23年_历史项目6月.pdf 第4页签署栏" }] });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /纯路径禁拼描述/);
  const good = validateCheck("P17", { ...base, evidence: [{ file: "资料/结算单/23年_历史项目6月.pdf", loc: "第4页签署栏" }] });
  assert.equal(good.ok, true, good.reason);
});

test("validateCheck：finding 拼描述 evidence 拒（实案 P29-U2-C3），干净放行，空 evidence 仍放行", () => {
  const base = { checkId: "P29-U2-C3", subject: "结算金额推导链", conclusion: "finding", process: "p", logic: "l", basis: "b", facts: "白描事实 f", doubtBasis: "金额推导链不可复算，存疑待人工", ...PACK_MIN };
  const bad = validateCheck("P29", { ...base, evidence: [{ file: "run_15db9cff99.json（全150行三计法拟合）" }] });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /纯路径禁拼描述/);
  const good = validateCheck("P29", { ...base, evidence: [{ file: "analysis/P29/run_15db9cff99.json", loc: "全150行" }] });
  assert.equal(good.ok, true, good.reason);
  const empty = validateCheck("P29", { ...base, evidence: [] });
  assert.equal(empty.ok, true, "finding 空 evidence 以 facts 底线放行（p6 P11-C11 语义不丢）");
});

test("normalizeCheck 字符串拼描述元素→{file} 后仍被纯路径闸拒（不借归一化绕过）", () => {
  const c = { checkId: "P17-U3-C2", subject: "s", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描 f", evidence: ["资料/结算单/23年_历史项目6月.pdf 第4页签署栏"], ...PACK_MIN };
  normalizeCheck(c);
  assert.equal(c.evidence[0].file, "资料/结算单/23年_历史项目6月.pdf 第4页签署栏");
  const v = validateCheck("P17", c);
  assert.equal(v.ok, false);
  assert.match(v.reason, /纯路径禁拼描述/);
});

// ── 端到端：坏证据→定向更正重派→干净证据 done（不停线、不静默）──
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
    { id: "P001", 事项名称: "结算签署栏核对", 程序步骤: ["核签署栏"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01" },
  ] }), "utf-8");
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  assert.ok(r.ok, r.reason);
  return { root, runDir };
}
function mkDeps(queue) {
  const calls = [];
  const dispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (rid.startsWith("flow2-s3:read:")) return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ itemId: rid.slice(14), summary: "已通读全件", limits: "无", done: true }) };
    if (rid.startsWith("flow2-s3:exec:")) {
      calls.push({ rid, prompt });
      const checks = queue.shift() ?? queue.last;
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId: "P001", checks, done: true }) };
    }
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
  return { deps, calls };
}
const drain = async (root) => { await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx")).catch(() => {}); await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx")).catch(() => {}); };

test("端到端：confirmed 坏证据（拼描述）→机读闸拒＋自动更正重派→干净证据 done，不停线", async () => {
  const { root, runDir } = mkCase();
  const badChecks = [{ checkId: "P001-C1", subject: "签署栏", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描事实 f", evidence: [{ file: "evidence/核对明细.xlsx 第4页签署栏" }], ...PACK_MIN }];
  const goodChecks = [{ checkId: "P001-C1", subject: "签署栏", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描事实 f", evidence: [{ file: "evidence/核对明细.xlsx", loc: "第4页签署栏" }], ...PACK_MIN }];
  const queue = [badChecks, goodChecks]; queue.last = goodChecks;
  const { deps, calls } = mkDeps(queue);
  const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  await drain(root);
  assert.equal(r.ok, true, `线不停（定向更正重派兜住）：${JSON.stringify(r)}`);
  assert.equal(calls.length, 2, "恰好一次更正重派（坏→干净）");
  assert.match(calls[1].prompt, /纯路径禁拼描述/, "更正注记须带具体退件理据（定向回修，不静默）");
  assert.equal(readChecks(runDir).get("P001|P001-C1")?.conclusion, "confirmed", "干净证据结论入账");
});