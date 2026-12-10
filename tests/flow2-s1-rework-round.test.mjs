// S1 返工轮次回归（2026-12-08 真实项目实案）：第二轮人审意见被误当已处理旧意见。
// 缺陷机制：review.mjs 起始轮次 n=已归档意见数，第二轮 n=2 → revise 的 jobId :r2 撞首轮 done
// 任务 → 同号同参复用，新意见未执行、意见被归档吞掉。
// 钉住：review 传给 revise 的轮次号 = 本次实际执行轮次（archived+1）；消费方（flow2-s1）
// 的 revise jobId 必须按该轮次递增，不得复用已执行轮次的任务号。
// 假 host 零模型驱动；夹具：首轮意见已归档（S1-r1.md）+ 反馈箱新意见。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acquire } from "../src/control.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { runFlow2S1Service } from "../scripts/flow2-s1.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import { submitJob, transitionJob } from "../src/job-ledger.mjs";
import { baseDeps } from "./c11-e2e-helpers.mjs";
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // R7 合并：段级双复核岗合格回执

function seedProject() {
  const root = mkdtempSync(join(tmpdir(), "s1-round-"));
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(join(root, "资料"), { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), [
    "# 项目名片 · 测试",
    "- 被审计单位：测试单位",
    "- 审计范围：测试范围",
    "- 审计期间：2025-01-01 至 2025-12-31",
  ].join("\n"), "utf-8");
  // 首轮意见已归档（模拟 r1 已执行完毕、停在等人确认的状态）
  mkdirSync(join(root, "反馈", "已处理"), { recursive: true });
  writeFileSync(join(root, "反馈", "已处理", "S1-r1.md"), "# 第一轮意见（已执行）", "utf-8");
  // 第二轮新意见进箱
  writeFileSync(join(root, "反馈", "S1.md"), "# 第二轮意见\n\n删除某项并修正备注框架。", "utf-8");
  return root;
}

// 合格回执：notice 占位 + 单条 items（人读闸需要的最小字段集）
const receiptText = JSON.stringify({
  segment: "flow2-s1", 项目名: "测试项目",
  notice: "deliverables/审计通知书.docx",
  items: [{ name: "测试资料甲", 类型: "台账记录", 期间: "2025-01~2025-12", note: "测试用途说明", existing: false }],
  done: true,
});

test("S1 第二轮反馈：revise 任务号须递增（:r2），不得复用已执行轮次（:r1）", async () => {
  const projectRoot = seedProject();
  const runDir = join(projectRoot, "_run");
  mkdirSync(runDir, { recursive: true });
  acquire(runDir, "t-main", { caller: "t-main", flowVersion: "flow-v2", projectRoot });
  const lock = acquireProjectRunLock(projectRoot, { script: "flow2-s1", runDir });

  // 模拟首轮任务已 done（实案：zgsp-s1r2 的 :r1 done + 归档 S1-r1.md）
  submitJob(runDir, { jobId: "flow2-s1:notice-draft:r1", agent: "plan-writer", input: "首轮意见派单", outputClaim: "deliverables/审计通知书.docx" });
  transitionJob(runDir, "flow2-s1:notice-draft:r1", "running");
  transitionJob(runDir, "flow2-s1:notice-draft:r1", "done");

  const dispatched = [];
  const fakeDispatch = async (run, agent, prompt, opt = {}) => {
    dispatched.push(opt.requestId);
    const rb = handleReviewDispatch(agent, opt.requestId, prompt); // R7 合并：复核岗（verifier/QA）返回合格绿回执，避免 runS1Review 因无效回执 GATE 停线
    if (rb) return rb;
    // 完成契约钉产物在盘（c11 dispatch 同形态）；2000 字节闸
    mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
    writeFileSync(join(projectRoot, "deliverables", "审计通知书.docx"), "x".repeat(4096));
    return { status: "done", answer: receiptText };
  };
  const deps = baseDeps(projectRoot, fakeDispatch, {
    reviewDeliverable: realReview, // 真审改回路（含缺陷路径）
    renderMaterialsXlsx: async () => {
      mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
      writeFileSync(join(projectRoot, "deliverables", "资料清单.xlsx"), "x".repeat(4096));
    },
  });

  try {
    await runFlow2S1Service(
      ["--project-root", projectRoot, "--run-dir", runDir, "--caller", "t-main"],
      deps, lock,
    ).catch((e) => { console.log("[service-error]", e.code ?? "", e.message); });
  } finally { lock?.release?.(); }

  const rework = dispatched.filter((id) => String(id).startsWith("flow2-s1:notice-draft:r"));
  assert.ok(rework.includes("flow2-s1:notice-draft:r2"),
    `第二轮意见必须派 :r2 新任务；实际派发序列=${JSON.stringify(dispatched)}（:r1 复用=新意见被吞）`);
});
