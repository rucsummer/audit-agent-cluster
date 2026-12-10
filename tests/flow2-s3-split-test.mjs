// 截断拆半反馈环测试（2026-11-12）：exec 单元产出超预算截断 → 编排器二分重派 -a/-b 子单元 →
// 合并 checks 入册。假 host 零模型，验证：拆分触发/号段派生/合并/深度封顶。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquire } from "../src/control.mjs";

const t = mkdtempSync(join(tmpdir(), "flow2-s3-split-"));
const PACK_MIN = { trail: [{ read: "读 evidence/核对明细.xlsx 全量", conclusion: "差异可复现" }], detailTables: [{ table: "核对明细", rows: 1 }], subjectEntity: "被审计单位", negativeImpact: "半区差异致少记保证金，其他应付款账面不完整", consequenceEvidence: "银行流水与台账逐笔勾稽，差异已在实际业务记录留下可追溯痕迹" }; // 2026-11-30 补齐 11-24 主体闸/后果闸必填（原夹具停在 11-12 口径，既有失败一并修正）

function mkFixture() {
  const root = join(t, `p${Math.random().toString(36).slice(2, 7)}`);
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(join(root, "evidence"), { recursive: true });
  writeFileSync(join(root, "evidence", "核对明细.xlsx"), "x");
  writeFileSync(join(root, "project_profile", "project_brief.md"), "# 名片\n- 被审计单位：甲\n- 审计范围：x\n- 审计期间：2023\n", "utf-8");
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [
    { id: "P001", 事项名称: "保证金收退核对", 程序步骤: ["取台账", "勾稽流水"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01" },
  ] }), "utf-8");
  const runDir = join(root, "run");
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  if (!r.ok) throw new Error(r.reason);
  return { root, runDir };
}

function mkDeps({ truncateParents = true } = {}) {
  const calls = [];
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    calls.push(rid);
    if (rid.startsWith("flow2-s3:read:")) {
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ itemId: rid.slice(14), summary: "已通读全件：覆盖 2023 全年，无缺页。", limits: "无", done: true }) };
    }
    if (rid.startsWith("flow2-s3:exec:P001-a:") || rid.startsWith("flow2-s3:exec:P001-b:")) {
      const sub = rid.split(":")[2];
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({
        segment: "flow2-s3", programId: "P001",
        checks: [{ checkId: `${sub}-C1`, subject: `拆半${sub}`, conclusion: "confirmed", process: "覆盖本半", logic: `${sub} 覆盖第 1 半`, basis: "核对明细", facts: `白描事实：${sub} 半区差异 5 万元`, evidence: [{ file: "evidence/核对明细.xlsx" }], ...PACK_MIN, benchmark: { basis: "每份合同实收保证金应等于约定应收额并据实登记入台账", source: "保证金管理合同", ref: "第 5 条", quote: "承租方应足额缴纳保证金，出租方据实登记入账", claims: [{ claim: `${sub} 半区差异 5 万元`, evidence: "evidence/核对明细.xlsx" }] } }],
        done: true }) };
    }
    if (rid.startsWith("flow2-s3:exec:P001:") && truncateParents) {
      return { agent, conversationId: `c-${rid}`, requestId: rid, status: "error", reason: "maxTokens 截断（stopReason=length）" };
    }
    throw new Error(`假 dispatch 意外派发：${rid}`);
  };
  const deps = {
    openRun: async (runDir, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir, control: undefined, root: { id: "r", commit: async (fn) => { await fn({ doc: async () => ({ receipts: [] }) }); } }, close: async () => {} }),
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
    dispatch: fakeDispatch,
    answerText: async (r, s) => s.answer ?? "",
    execProgram: async (run, spec) => { const s = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId }); return { ok: s.status === "done", settled: s, retries: 0 }; },
    findLiveProgramTask: async () => undefined,
    reviewDeliverable: async () => ({ approved: true, rounds: 0 }),
    now: () => Date.now(),
  };
  return { deps, calls };
}

test("截断→拆半→两半合并入册（-a/-b 子单元）", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture();
  const { deps, calls } = mkDeps();
  const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  assert.equal(r.ok, true);
  const splits = calls.filter((c) => /exec:P001-[ab]:/.test(c));
  assert.equal(splits.length, 2, "应派发两个子单元");
  const ids = readFileSync(join(runDir, "s3-checks.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l).rec.checkId);
  assert.ok(ids.includes("P001-a-C1") && ids.includes("P001-b-C1"), `两半 checks 都在册：${ids}`);
});

test("子单元再截断→不再拆（封顶 1 层），停线交人工", async () => {
  const { runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
  const { root, runDir } = mkFixture();
  const { deps } = mkDeps();
  deps.dispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (rid.startsWith("flow2-s3:read:")) return { agent, conversationId: "c", requestId: rid, status: "done", answer: JSON.stringify({ itemId: rid.slice(14), summary: "已通读全件一百字以上覆盖全年关键数据目录核对一致无缺页", limits: "无", done: true }) };
    return { agent, conversationId: "c", requestId: rid, status: "error", reason: "maxTokens 截断（stopReason=length）" };
  };
  await assert.rejects(() => runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps), /截断|缺 checks|FAILED/);
});
