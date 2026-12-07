import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeHumanFiles } from "../scripts/flow2-s3.mjs";
import { whenXlsxIdle } from "../src/deliverables.mjs";

// 回归：人读核查/疑点清单 md 版结构化 gap 必须渲染成人读字段，禁 [object Object]（试点项目实案 144 处）。
const sample = [
  { checkId: "P01-U1-C1", programId: "P01", conclusion: "insufficient", subject: "合同正本", process: "核卷内有无", logic: "未到位", basis: "主清单M-006",
    gap: { 资料名: "信息技术服务外包合同正本", 类型: "合同协议", 期间: "2023-06~2024-09", 缺什么: "缺签署件正本及附件一结算单格式", 找谁要: "被审计单位" }, at: "2026-11-23T00:00:00Z", agent: "business-analyst" },
  { checkId: "P05-C3", programId: "P05", conclusion: "confirmed", subject: "业绩合同落款缺陷", process: "逐份核对", logic: "9份缺陷", basis: "投标文件第六章", facts: "9份落款日期空白或甲乙不一致", evidence: [{ file: "资料/投标文件/x.pdf", loc: "p60" }], at: "2026-11-23T00:00:00Z", agent: "contract-analyst" },
  { checkId: "P03-C1", programId: "P03", conclusion: "refuted", subject: "影像登记", process: "逐份核对", logic: "无缺口", basis: "登记簿", exclusion: "6/6齐备", searchScope: "全目录", at: "2026-11-23T00:00:00Z", agent: "business-analyst" },
];

test("md 核查/疑点清单：结构化 gap 渲染人读字段，无 [object Object]", () => {
  const dir = mkdtempSync(join(tmpdir(), "s3-gap-"));
  try {
    try { writeHumanFiles(dir, sample); } catch { /* xlsx 渲染可能依赖 python；md 已在 xlsx 前落盘，本测试只验 md */ }
    const checks = readFileSync(join(dir, "analysis", "核查清单.md"), "utf-8");
    const doubts = readFileSync(join(dir, "analysis", "疑点清单.md"), "utf-8");
    assert.ok(!checks.includes("[object Object]"), "核查清单 md 不得含 [object Object]");
    assert.ok(!doubts.includes("[object Object]"), "疑点清单 md 不得含 [object Object]");
    assert.ok(checks.includes("信息技术服务外包合同正本"), "gap 资料名应渲染");
    assert.ok(checks.includes("缺签署件正本及附件一结算单格式"), "gap 缺什么应渲染");
    assert.ok(checks.includes("向被审计单位索取"), "gap 找谁要应渲染");
    assert.ok(checks.includes("合同协议"), "gap 类型应渲染");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("逐条登记只重写 md（xlsx:false）：人读件随走随产照旧、SUS 号照发，但不触发 Excel 写闸链（每次登记 6 个 python 进程≈30s 的根因）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "s3-md-only-"));
  try {
    const rec = [{ checkId: "P02-C2", programId: "P02", conclusion: "insufficient", subject: "制度", process: "p", logic: "l", basis: "b", gap: "缺2023版制度", at: "2026-11-23T00:00:00Z", agent: "policy-checker" }];
    writeHumanFiles(dir, rec, { xlsx: false });
    assert.ok(existsSync(join(dir, "analysis", "核查清单.md")) && existsSync(join(dir, "analysis", "疑点清单.md")), "md 台账同步落盘（崩溃已走的可见）");
    assert.match(String(rec[0].susId ?? ""), /^SUS-\d+$/, "SUS 号在 md 阶段就发（编号顺序不因跳过 xlsx 而变）");
    await whenXlsxIdle(join(dir, "analysis", "疑点清单.xlsx"));
    await whenXlsxIdle(join(dir, "analysis", "核查清单.xlsx"));
    assert.ok(!existsSync(join(dir, "analysis", "疑点清单.xlsx")) && !existsSync(join(dir, "analysis", "核查清单.xlsx")), "逐条登记不写 Excel；收尾整表重写时才出");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("gap 为字符串时兼容直出", () => {
  const dir = mkdtempSync(join(tmpdir(), "s3-gap-str-"));
  try {
    const rec = [{ checkId: "P02-C1", programId: "P02", conclusion: "insufficient", subject: "制度", process: "p", logic: "l", basis: "b", gap: "缺2023版制度", at: "2026-11-23T00:00:00Z", agent: "policy-checker" }];
    try { writeHumanFiles(dir, rec); } catch { /* 同上 */ }
    const checks = readFileSync(join(dir, "analysis", "核查清单.md"), "utf-8");
    assert.ok(checks.includes("缺2023版制度"), "字符串 gap 直出");
    assert.ok(!checks.includes("[object Object]"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
