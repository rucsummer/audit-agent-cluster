// S1 完成契约接入回归（2026-11-28，契约根治 C1）：plan-writer 会话正常结束 ≠ 通知书完成。
// 诚实回执 done:false／假 done:true 但 docx 没落盘 → 不得记 done → 换号 -r1 重派；S1 照常走到 G2 送审。
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { runFlow2S1 } from "../scripts/flow2-s1.mjs";
import { acquire } from "../src/control.mjs";
import { listJobs } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "synthetic", "c-s1-contract");
const BRIEF = "- 被审计单位：某某商贸有限公司。\n- 审计范围：2023 年度采购业务全流程。\n- 审计期间：2023-01-01 至 2023-12-31。\n";
const goodReceipt = JSON.stringify({ segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items: [{ name: "ERP 导出的采购订单数据", note: "覆盖全期", existing: false }], done: true });
let n = 0;

function mkCase(cfg = {}) {
  const d = join(BASE, `case-${++n}`);
  const root = join(d, "proj");
  const runDir = join(d, "run");
  rmSync(d, { recursive: true, force: true });
  mkdirSync(join(root, "project_profile"), { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), BRIEF, "utf-8");
  mkdirSync(runDir, { recursive: true });
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  const calls = [];
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    calls.push(rid);
    if (rid.startsWith("flow2-s1:notice-draft")) {
      const isFirst = rid === "flow2-s1:notice-draft";
      if (isFirst && cfg.first) return { agent, conversationId: "c1", requestId: rid, status: "done", answer: cfg.first };
      mkdirSync(join(root, "deliverables"), { recursive: true });
      writeFileSync(join(root, "deliverables", "审计通知书.docx"), Buffer.alloc(4096, 65));
      return { agent, conversationId: "c2", requestId: rid, status: "done", answer: goodReceipt };
    }
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  const deps = {
    openRun: async (runDir, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir, control: undefined, root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } }, close: async () => {} }),
    dispatch: fakeDispatch, answerText: async (r, s) => s.answer ?? "",
    reviewDeliverable: async (run, opts) => realReview(run, opts),
    renderMaterialsXlsx: async (r) => { mkdirSync(join(r, "deliverables"), { recursive: true }); writeFileSync(join(r, "deliverables", "资料清单.xlsx"), "fake-xlsx-placeholder"); },
    spawnPy: async (script, argv) => { const out = argv[1]; mkdirSync(join(out, ".."), { recursive: true }); writeFileSync(out, "fake-render-placeholder", "utf-8"); return { code: 0, text: "OK fake", out: "OK fake", err: "" }; },
    hrcGate: async () => ({ pass: true, exitCode: 0 }), inspectOffice: async () => ({ ok: true, fake: true }), now: () => Date.now(),
  };
  return { d, root, runDir, calls, deps, argv: ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"] };
}
const noticeJobs = (runDir) => listJobs(runDir).filter((j) => j.jobId === "flow2-s1:notice-draft" || j.jobId.startsWith("flow2-s1:notice-draft-r"));

for (const [name, first, kinds] of [
  ["诚实回执 done:false", JSON.stringify({ segment: "flow2-s1", done: false, reason: "通知书只写了开头" }), ["receipt-false"]],
  ["假 done:true 但 docx 未落盘", JSON.stringify({ segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items: [], done: true }), ["artifact-missing"]],
]) {
  test(`S1 完成契约：${name} → 不记 done、换号 -r1；S1 照常到 G2 送审`, async () => {
    const c = mkCase({ first });
    const r = await runFlow2S1(c.argv, c.deps);
    assert.equal(r.review?.awaitingClearance, true, `线不停、走到 G2：${JSON.stringify(r).slice(0, 200)}`);
    const jobs = noticeJobs(c.runDir);
    const base = jobs.find((j) => j.jobId === "flow2-s1:notice-draft");
    const r1 = jobs.find((j) => j.jobId === "flow2-s1:notice-draft-r1");
    assert.equal(base.status, "failed");
    assert.match(base.failReason ?? "", new RegExp(kinds[0]));
    assert.equal((base.receipts ?? []).some((x) => x.gate === "dispatch" && x.status === "done"), false, "违约尝试无 dispatch-done 回执");
    assert.equal(r1?.status, "done");
    assert.equal(existsSync(join(c.root, "deliverables", "审计通知书.docx")), true);
  });
}
