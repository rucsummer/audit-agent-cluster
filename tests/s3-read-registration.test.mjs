// C6 实读登记面接入 S3 补读链（完成契约，docs/普通Pi会话编排_详细解决方案.md）：
// 会话 done ≠ 实读完成。补读回执 done:true 但摘要为空/回执 itemId 失配 → 不得 markRead/markAnalyzed，
// 按既有补读失败口径停线（不拿空摘要进派发词）；合格回执照常登记。
// 用法：node --test tests/s3-read-registration.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S3 } from "../scripts/flow2-s3.mjs";
import { acquire } from "../src/control.mjs";
import * as reg from "../src/materials-registry.mjs";
import { whenXlsxIdle } from "../src/deliverables.mjs";

const ROOT = mkdtempSync(join(tmpdir(), "s3-read-reg-"));
test.after(() => rmSync(ROOT, { recursive: true, force: true }));
let seq = 0;

function mkCase() {
  const n = ++seq;
  const root = join(ROOT, `p${n}`);
  const runDir = join(ROOT, `r${n}`);
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, programs: [
    { id: "P001", 事项名称: "保证金收退核对", 责任角色: "business-analyst", 前置依赖: [], 风险依据: "M-001" },
  ] }), "utf-8");
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  assert.ok(r.ok, r.reason);
  reg.init(root);
  reg.demand(root, { name: "资料/late.xlsx", source: "补件", status: "已到位" });
  return { root, runDir };
}

const CHECK = { checkId: "P001-C1", subject: "保证金核对", conclusion: "refuted", process: "抽样", logic: "审批链完整", basis: "审批记录", exclusion: "30 单全部有完整审批链", searchScope: "2023 年 7-9 月采购订单抽样 30 单" };
const goodExec = JSON.stringify({ segment: "flow2-s3", programId: "P001", checks: [CHECK], done: true });

function mkDeps(readAnswer) {
  const dispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (rid.startsWith("flow2-s3:read:")) return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: readAnswer(rid.slice(14)) };
    if (rid.startsWith("flow2-s3:exec:")) return { agent, conversationId: `c-${rid}`, requestId: rid, status: "done", answer: goodExec };
    throw new Error(`假 dispatch 收到意外派发：${agent}｜${rid}`);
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

test("S3 补读：done:true 但摘要为空 → 不标已读/已分析，补读失败停线", async () => {
  const { root, runDir } = mkCase();
  const deps = mkDeps((itemId) => JSON.stringify({ itemId, summary: "", limits: "", done: true }));
  let err = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { err = e; });
  await drain(root);
  assert.ok(err, "须停线");
  assert.match(err.message, /补读失败停线/);
  assert.match(err.message, /补读登记核验未过.*摘要为空/);
  assert.equal(reg.get(root, "M-001").status, "已到位", "空摘要不得冒充已读/已分析");
});

test("S3 补读：回执 itemId 失配 → 拒登记停线（别件摘要不得挂到本件）", async () => {
  const { root, runDir } = mkCase();
  const deps = mkDeps(() => JSON.stringify({ itemId: "M-999", summary: "别件摘要：覆盖 2023 全年。", limits: "无", done: true }));
  let err = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { err = e; });
  await drain(root);
  assert.ok(err && /itemId 失配/.test(err.message), err?.message);
  assert.equal(reg.get(root, "M-001").status, "已到位");
});

test("S3 补读：合格回执（done:true＋非空摘要，会话链无指针）照常登记，不要求凭空造指针", async () => {
  const { root, runDir } = mkCase();
  const deps = mkDeps((itemId) => JSON.stringify({ itemId, summary: "已通读全件：覆盖 2023 全年，关键数据与目录核对一致，无缺页。", limits: "无", done: true }));
  const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  await drain(root);
  assert.equal(r.ok, true);
  const it = reg.get(root, "M-001");
  assert.equal(it.status, "已分析");
  assert.equal(it.receipts.analyzed[0].jobId, "flow2-s3:read:M-001");
  assert.equal(it.receipts.analyzed[0].parser, undefined, "无 sidecar 不带 parser（不编造）");
});
