// 标签括号里的冒号不是字段分隔符；值内注记须完整保留，否则收件主体会反转。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readMinimalFacts } from "../scripts/flow2-s1.mjs";

const artifacts = fileURLToPath(new URL("./_artifacts/merge-20261122/", import.meta.url));

function withBrief(text) {
  mkdirSync(artifacts, { recursive: true });
  const root = mkdtempSync(join(artifacts, "s1-facts-"));
  mkdirSync(join(root, "project_profile"), { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), text, "utf-8");
  return root;
}

test("值内括号注记冒号不截断标签值（被审计单位含委托方注记）", () => {
  const root = withBrief("- 被审计单位：示例软件股份公司（委托方：示例集团贸易公司）。\n- 审计期间：2023-06 ~ 2024-09。\n- 审计范围：七维度合规核查。\n");
  try {
    const { facts, missing } = readMinimalFacts(root);
    assert.equal(missing.length, 0);
    assert.match(facts.被审计单位, /^示例软件股份公司/, "收件单位必须是示例软件，不是括号注记里的示例集团贸易公司");
    assert.ok(facts.被审计单位.includes("委托方：示例集团贸易公司"), "注记保留在事实值里（完整记载，不丢信息）");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("标签型行（关键词在括号内、冒号在后）仍正确取值", () => {
  const root = withBrief("- 乙方（被审计对象供应商）：示例软件\n- 审计时间：2023 年度\n- 审计内容：外包合规\n");
  try {
    const { facts } = readMinimalFacts(root);
    assert.equal(facts.被审计单位, "示例软件");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("半角冒号与全角冒号同口径", () => {
  const root = withBrief("- 被审计单位: 甲公司（备注: 乙集团）\n- 审计期间: 2024\n- 审计范围: 测试\n");
  try {
    const { facts } = readMinimalFacts(root);
    assert.match(facts.被审计单位, /^甲公司/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const label of [
  "被审计单位（类型：供应商）：甲公司",
  "被审计单位(类型:供应商):甲公司",
  "被审计单位（类型(口径:供应商)：乙方）：甲公司",
  "乙方（被审计对象供应商：外包）：甲公司",
]) {
  test(`标签括号内冒号须跳过：${label}`, () => {
    const root = withBrief(`- ${label}\n- 审计期间（口径：年度）：2024\n- 审计范围（依据:合同）：外包核查\n`);
    try {
      const { facts, missing } = readMinimalFacts(root);
      assert.deepEqual(facts, { 被审计单位: "甲公司", 审计期间: "2024", 审计范围: "外包核查" });
      assert.deepEqual(missing, []);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("标签与值同时含括号冒号时，完整保留原值", () => {
  const root = withBrief("- 被审计单位（类型：供应商）：示例软件（委托方：示例集团贸易公司）\n- 审计期间：2024\n- 审计范围：核查\n");
  try {
    assert.equal(readMinimalFacts(root).facts.被审计单位, "示例软件（委托方：示例集团贸易公司）");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("只有标签注记而无明确主体或期间时必须报缺", () => {
  const root = withBrief("# 甲公司 2024 年审计\n- 被审计单位（类型：供应商）\n- 审计期间（口径：2024 年度）\n- 审计范围：核查\n");
  try {
    const { facts, missing } = readMinimalFacts(root);
    assert.equal(facts.被审计单位, null);
    assert.equal(facts.审计期间, null);
    assert.deepEqual(missing, ["被审计单位", "审计期间"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("明确空值不从标题或标签注记猜填主体及期间", () => {
  const root = withBrief("# 甲公司 2024 年审计\n- 被审计单位（类型：供应商）：\n- 审计期间（口径：2024 年度）：\n- 审计范围：核查\n");
  try {
    const { facts, missing } = readMinimalFacts(root);
    assert.equal(facts.被审计单位, null);
    assert.equal(facts.审计期间, null);
    assert.deepEqual(missing, ["被审计单位", "审计期间"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("既有无冒号的明确记载与专项标签仍可读取", () => {
  const root = withBrief("- 被审计单位 甲公司\n- 审计期间 2024\n- 专项：外包核查\n");
  try {
    assert.deepEqual(readMinimalFacts(root), {
      facts: { 被审计单位: "甲公司", 审计期间: "2024", 审计范围: "外包核查", 项目名称: "外包核查" }, missing: [],
    });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
