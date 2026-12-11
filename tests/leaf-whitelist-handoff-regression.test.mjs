// 叶子白名单＋移交路径回归（2026-12-11 双 bug 实案，他会话复核确认叠加）：
// ① leaf map 片段落点 中间稿/附表-T13-drafts/ 不在 section-writer 写白名单 → 41 任务被自家写闸拦；
// ② contact_supervisor 相对 runDir 使 authorizeFinalPath resolve(projectRoot,target) 二次拼接越根 → 移交全灭。
// 运行：node --test tests/leaf-whitelist-handoff-regression.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { allowlistReason, WRITE_ALLOWLIST } from "../src/guard.mjs";
import { makeContactSupervisorTool } from "../src/audit-tools.mjs";

test("白名单：leaf drafts 落点放行、同前缀 evil 目录仍拦、T13 节落点不变", () => {
  assert.ok(WRITE_ALLOWLIST["section-writer"].includes("中间稿/附表-t13-drafts/"), "drafts 前缀须在名单");
  assert.equal(allowlistReason("section-writer", "中间稿/附表-T13-drafts/P15/P15-U1.md"), undefined, "map 片段落点放行");
  assert.equal(allowlistReason("section-writer", "中间稿/附表-T13/P15.md"), undefined, "reduce 节落点放行");
  assert.ok(allowlistReason("section-writer", "中间稿/附表-T13-drafts-evil/x.md"), "同前缀异目录仍拦");
  assert.ok(allowlistReason("section-writer", "deliverables/审计方案.docx"), "交付目录仍禁写手直写");
});

test("移交：相对 runDir 不再二次拼接越根，handoff 落盘成功", async () => {
  const abs = mkdtempSync(join(tmpdir(), "handoff-rel-"));
  const rel = relative(process.cwd(), abs); // 相对 runDir（实案形态）
  const tool = makeContactSupervisorTool(rel, "plan-writer");
  try {
    const r = await tool.execute({ reason: "回归：相对 runDir 移交须落盘" }, undefined, undefined);
    const f = join(abs, "feedback", "handoff.jsonl");
    assert.ok(existsSync(f), "handoff 须落在 runDir/feedback 下（不二次拼接）");
    assert.ok(readFileSync(f, "utf-8").includes("回归：相对 runDir 移交须落盘"));
    assert.ok(JSON.stringify(r).includes("已移交"));
  } finally { rmSync(abs, { recursive: true, force: true }); }
});
