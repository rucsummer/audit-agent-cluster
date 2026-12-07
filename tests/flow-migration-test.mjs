// src/flow-migration.mjs 单元自测（零模型：mkdtemp 夹具，覆盖验收清单 H02/J15 机制层）
// 运行：node tests/flow-migration-test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  importLegacyPending, listImportedPending, listImportedReferences, listLegacyApprovals,
  assertNotLegacyApproved, snapshotFrozenDirs, saveFrozenSnapshot, verifyNoCrossWrite,
} from "../src/flow-migration.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "flow-mig-"));
const shaFile = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

/** 搭一个 flow-v1 旧轮次目录：未处理意见/已归档意见/未清移交/裁决账（含一条通过） */
const mkLegacy = () => {
  const legacy = mkdtempSync(join(t, "legacy-"));
  mkdirSync(join(legacy, "反馈", "已处理"), { recursive: true });
  mkdirSync(join(legacy, "feedback"), { recursive: true });
  writeFileSync(join(legacy, "反馈", "S7.md"), "# S7 审改意见\n\n## 自动回流项 V-01\n- 要求：底稿金额与底表对齐\n", "utf-8");
  writeFileSync(join(legacy, "反馈", "已处理", "S7-r1.md"), "# 已处理 S7-r1\n\n人工意见：改引用。\n", "utf-8");
  writeFileSync(join(legacy, "feedback", "handoff.jsonl"), [
    JSON.stringify({ at: "2026-09-01T10:00:00Z", agent: "verifier", reason: "移交：底稿层证据缺" }),
    JSON.stringify({ at: "2026-09-05T10:00:00Z", agent: "qa-gatekeeper", reason: "移交：制度版本待核" }),
  ].join("\n") + "\n", "utf-8");
  writeFileSync(join(legacy, "feedback", "handoff-clearance.json"), JSON.stringify({ clearedAt: "2026-09-04T00:00:00Z" }), "utf-8");
  writeFileSync(join(legacy, "盲测_decisions.jsonl"), [
    JSON.stringify({ d: "D-G4A1B2C3", stage: "S7", text: "G4 批准｜materials=abc｜问题清单与底稿通过", channel: "model" }),
    JSON.stringify({ d: "D-G4D4E5F6", stage: "S7", text: "G4 返工达上限（3 轮）停线待裁｜materials=def", channel: "model" }),
  ].join("\n") + "\n", "utf-8");
  return legacy;
};

// ── 导入：来源映射/未清过滤/旧批准失效标记 ──
{
  console.log("H02 未决导入");
  const legacy = mkLegacy();
  const runDir = mkdtempSync(join(t, "run-"));
  const before = {
    opinion: shaFile(join(legacy, "反馈", "S7.md")),
    archived: shaFile(join(legacy, "反馈", "已处理", "S7-r1.md")),
    handoff: shaFile(join(legacy, "feedback", "handoff.jsonl")),
    decisions: shaFile(join(legacy, "盲测_decisions.jsonl")),
  };
  const r1 = importLegacyPending({ legacyDir: legacy, runDir });
  ok("导入成功", r1.ok === true);
  ok("登记条数=未处理意见+已归档+未清移交1条+旧批准1条+待裁参考1条", r1.imported === 5);
  const pending = listImportedPending(runDir);
  const kinds = pending.map((p) => p.kind).sort();
  ok("未决项带 kind 与 sourceRef 映射", JSON.stringify(kinds) === JSON.stringify(["archived-feedback", "feedback-opinion", "handoff"]));
  ok("sourceRef 指向旧 stage/文件", pending.some((p) => p.sourceRef === "反馈/S7.md") && pending.some((p) => p.sourceRef.startsWith("feedback/handoff.jsonl#")));
  ok("handoff 按 clearance 过滤（9-01 已清跳过、9-05 未清入册）", pending.filter((p) => p.kind === "handoff").length === 1 && /9-05/.test(pending.find((p) => p.kind === "handoff").at));
  const refs = listImportedReferences(runDir);
  ok("返工达上限裁决作参考记录（status=reference）", refs.length === 1 && refs[0].status === "reference");
  const la = listLegacyApprovals(runDir);
  ok("旧批准登记且 invalidated+legacyImport 标记", la.length === 1 && la[0].invalidated === true && la[0].legacyImport === true && la[0].d === "D-G4A1B2C3");
  ok("批准记录带原件指纹", typeof la[0].fileSha256 === "string" && la[0].fileSha256 === before.decisions);
  ok("已归档未验收意见保留开放", pending.find((p) => p.kind === "archived-feedback")?.status === "open");
  // 幂等：重复意见不重复计数
  const r2 = importLegacyPending({ legacyDir: legacy, runDir });
  ok("重复导入零新增（全部 reused）", r2.imported === 0 && r2.reused === 5 && listImportedPending(runDir).length === 3 && listLegacyApprovals(runDir).length === 1);
  // 旧文件零改写
  ok("旧轮次原件指纹一致（意见）", shaFile(join(legacy, "反馈", "S7.md")) === before.opinion);
  ok("旧轮次原件指纹一致（归档）", shaFile(join(legacy, "反馈", "已处理", "S7-r1.md")) === before.archived);
  ok("旧轮次原件指纹一致（移交）", shaFile(join(legacy, "feedback", "handoff.jsonl")) === before.handoff);
  // 旧批准守卫
  ok("assertNotLegacyApproved 命中旧通过 → 拒（J15 旧通过不放新包）", assertNotLegacyApproved(runDir, { matter: "G4 批准" }).ok === false);
  ok("assertNotLegacyApproved 未命中 → 放行", assertNotLegacyApproved(runDir, { matter: "完全不相关" }).ok === true);
  const missing = importLegacyPending({ legacyDir: join(t, "不存在"), runDir });
  ok("旧目录缺失明确报缺", missing.ok === false);
}

// ── 冻结目录禁写校验 ──
{
  console.log("J15 冻结目录禁写校验");
  const root = mkdtempSync(join(t, "proj-"));
  mkdirSync(join(root, "_archive_2026H1"), { recursive: true });
  writeFileSync(join(root, "_archive_2026H1", "报告.md"), "# 旧报告\n", "utf-8");
  mkdirSync(join(root, "资料"), { recursive: true });
  const runDir = mkdtempSync(join(t, "run-"));
  const snap = saveFrozenSnapshot(root, runDir);
  ok("快照采集到冻结目录", snap["_archive_2026H1"].dir === true && snap["_archive_2026H1/报告.md"].sha256 === shaFile(join(root, "_archive_2026H1", "报告.md")));
  ok("干净状态通过", verifyNoCrossWrite(root, snap).ok === true);
  writeFileSync(join(root, "_archive_2026H1", "报告.md"), "# 旧报告（被改）\n", "utf-8");
  const v1 = verifyNoCrossWrite(root, snap);
  ok("改写冻结文件 → modified 违例", v1.ok === false && v1.violations.some((x) => x.kind === "modified"));
  writeFileSync(join(root, "_archive_2026H1", "报告.md"), "# 旧报告\n", "utf-8"); // 还原
  writeFileSync(join(root, "s1-replay-v2.json"), "{}", "utf-8");
  const v2 = verifyNoCrossWrite(root, snap);
  ok("新建 s1-replay* 文件 → created 违例", v2.ok === false && v2.violations.some((x) => x.kind === "created"));
  rmSync(join(root, "s1-replay-v2.json"));
  mkdirSync(join(root, "资料", "_archive_tmp"), { recursive: true });
  const v3 = verifyNoCrossWrite(root, snap);
  ok("嵌套 _archive_* 目录同样命中（created）", v3.ok === false && v3.violations.some((x) => x.kind === "created" && /_archive_tmp/.test(x.path)));
  rmSync(join(root, "资料", "_archive_tmp"), { recursive: true, force: true });
  ok("无快照 fail-closed（不算通过）", verifyNoCrossWrite(root, null).ok === false);
  // 非冻结目录改动不误伤
  writeFileSync(join(root, "资料", "新资料.xlsx"), "x", "utf-8");
  ok("普通目录新增不误伤", verifyNoCrossWrite(root, snap).ok === true);
}

rmSync(t, { recursive: true, force: true });
console.log(`\nflow-migration-test: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
