// 素材包明细行路径存在性闸（2026-11-10，p5-t1 双 p 笔误实案）：
// detail.jsonl 路径类列（源件/路径/来源/文件/path/file/source）逐 token 断存在性，
// 绝对路径按原样、相对路径按项目根→extracted/ 两序解析，URL 跳过。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePack, writeManifest, readManifest, validatePack, deriveColumnsByTable } from "../src/material-pack.mjs";

const issueId = "ISS-PATHGATE";
const baseManifest = () => ({
  programId: "P01", revision: 1,
  facts: "核对原始记录后确认三项差异。",
  evidence: [{ file: "source.txt" }],
  details: [{ table: "全量明细", rows: 1 }],
  trail: [{ read: "source.txt 第1行", conclusion: "原始记录包含三项数据。" }],
});

function setup(mutateRows) {
  const root = mkdtempSync(join(tmpdir(), "pack-pathgate-"));
  writeFileSync(join(root, "source.txt"), "原始记录");
  mkdirSync(join(root, "extracted", "投标", "全量"), { recursive: true });
  writeFileSync(join(root, "extracted", "投标", "全量", "p0451.pdf.md"), "页内容");
  const rows = mutateRows();
  writePack(root, issueId, baseManifest(), rows);
  return root;
}

test("路径列正常：项目根相对路径存在即过", () => {
  const root = mkdtempSync(join(tmpdir(), "pack-pathgate-"));
  try {
    writeFileSync(join(root, "source.txt"), "x");
    mkdirSync(join(root, "extracted"), { recursive: true });
    writePack(root, issueId, baseManifest(), [{ table: "全量明细", 序号: 1, 源件: "source.txt" }]);
    const r = validatePack(root, issueId);
    assert.deepEqual(r.failures.filter((f) => f.includes("路径不存在")), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("双 p 笔误被拦：fail-closed 且报行列位", () => {
  const root = mkdtempSync(join(tmpdir(), "pack-pathgate-"));
  try {
    writeFileSync(join(root, "source.txt"), "x");
    mkdirSync(join(root, "extracted", "投标", "全量"), { recursive: true });
    writeFileSync(join(root, "extracted", "投标", "全量", "p0451.pdf.md"), "页内容");
    writePack(root, issueId, baseManifest(), [{ table: "全量明细", 序号: 1, 源件: "extracted/投标/全量/pp0451.pdf.md" }]);
    const r = validatePack(root, issueId);
    const pf = r.failures.filter((f) => f.includes("路径不存在"));
    assert.equal(r.ok, false);
    assert.equal(pf.length, 1);
    assert.match(pf[0], /「源件」列路径不存在：extracted\/投标\/全量\/pp0451\.pdf\.md/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("相对 extracted/ 基址的路径按 extracted/ 解析即过", () => {
  const root = setup(() => [{ table: "全量明细", 序号: 1, 件_路径相对extracted: "投标/全量/p0451.pdf.md" }]);
  try {
    const r = validatePack(root, issueId);
    assert.deepEqual(r.failures.filter((f) => f.includes("路径不存在")), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("绝对路径按原样验证（存在即过、不存在即拦）", () => {
  const root = mkdtempSync(join(tmpdir(), "pack-pathgate-"));
  try {
    writeFileSync(join(root, "source.txt"), "x");
    writePack(root, issueId, baseManifest(), [{ table: "全量明细", 序号: 1, 取证路径: join(root, "source.txt") }]);
    assert.deepEqual(validatePack(root, issueId).failures.filter((f) => f.includes("路径不存在")), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
  const root2 = setup(() => [{ table: "全量明细", 序号: 1, 取证路径: "C:/绝不存在/pp0001.pdf" }]);
  try {
    assert.equal(validatePack(root2, issueId).failures.filter((f) => f.includes("路径不存在")).length, 1);
  } finally { rmSync(root2, { recursive: true, force: true }); }
});

test("URL 跳过；非路径列名不含路径检查", () => {
  const root = setup(() => [{ table: "全量明细", 序号: 1, 来源网址: "https://example.com/a/b.pdf", 备注: " extracted/不存在目录/x.pdf 但列名不是路径类" }]);
  try {
    const r = validatePack(root, issueId);
    assert.deepEqual(r.failures.filter((f) => f.includes("路径不存在")), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("断链超过 20 条封顶并声明余数（闸 stdout 有界）", () => {
  const root = setup(() => [
    { table: "全量明细", 序号: 1, 源件: Array.from({ length: 25 }, (_, i) => `不存在/路径/fake${i}.pdf.md`).join("、") },
  ]);
  try {
    const r = validatePack(root, issueId);
    const pf = r.failures.filter((f) => f.includes("路径不存在") || f.includes("路径断链另有"));
    assert.equal(pf.filter((f) => f.includes("路径不存在")).length, 20);
    assert.match(pf.at(-1), /路径断链另有 5 条/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
// ── 列集自动派生（2026-12-01 父批 redesign：manifest.details[].columns 从 detail 实际键机械派生）──
test("deriveColumnsByTable：跨行首现序、排除分组键 table、含来源定位列", () => {
  const bt = deriveColumnsByTable([
    { table: "T1", a: 1, b: 2, 来源: "x" },
    { table: "T1", b: 3, c: 4, 来源: "y" },
    { table: "T2", z: 9 },
  ]);
  assert.deepEqual(bt.get("T1"), ["a", "b", "来源", "c"]);
  assert.deepEqual(bt.get("T2"), ["z"]);
});

test("writePack：声明列与明细不符→自动派生覆写为明细实际键全集（ISS-5/6 实案根治）", () => {
  const root = mkdtempSync(join(tmpdir(), "pack-derive-"));
  try {
    writeFileSync(join(root, "source.txt"), "原始记录");
    const man = baseManifest();
    // 故意声明冗长带单位列名＋漏来源列（模拟模型声明/明细分离）
    man.details = [{ table: "全量明细", rows: 2, columns: ["序号（号）", "金额（元）", "不存在的列"] }];
    const rows = [
      { table: "全量明细", 序号: 1, 金额: 100, 来源: "source.txt" },
      { table: "全量明细", 序号: 2, 金额: 200, 来源: "source.txt", 备注: "x" },
    ];
    writePack(root, issueId, man, rows);
    const got = readManifest(root, issueId);
    assert.deepEqual(got.details[0].columns, ["序号", "金额", "来源", "备注"], "声明列被明细实际键全集覆写");
    // 兜底闸：派生后列集一致，validatePack 过（路径列来源存在）
    const r = validatePack(root, issueId);
    assert.equal(r.ok, true, JSON.stringify(r.failures));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("writeManifest：从已落盘 detail.jsonl 派生列（S3 证实落包路径）", () => {
  const root = mkdtempSync(join(tmpdir(), "pack-derive-wm-"));
  try {
    writeFileSync(join(root, "source.txt"), "原始记录");
    const rows = [
      { table: "全量明细", 序号: 1, 源件: "source.txt" },
      { table: "全量明细", 序号: 2, 源件: "source.txt", 取证路径: "source.txt" },
    ];
    // 先落 detail（模拟执行岗 write 工具），再 writeManifest（声明列故意错）
    writePack(root, issueId, baseManifest(), rows);
    const man = baseManifest();
    man.details = [{ table: "全量明细", rows: 2, columns: ["错误声明"] }];
    writeManifest(root, issueId, man);
    const got = readManifest(root, issueId);
    assert.deepEqual(got.details[0].columns, ["序号", "源件", "取证路径"]);
    assert.equal(validatePack(root, issueId).ok, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("通用性：派生零项目特化词，换表名/列名照派生", () => {
  const bt = deriveColumnsByTable([
    { table: "任意表", 甲: 1, 乙: 2 },
    { table: "任意表", 丙: 3 },
  ]);
  assert.deepEqual(bt.get("任意表"), ["甲", "乙", "丙"]);
});
test("writePack：detail 有而 manifest 漏声明的表自动补登记（防黑数闸保留，ISS-2 实案）", () => {
  const root = mkdtempSync(join(tmpdir(), "pack-tblsync-"));
  try {
    writeFileSync(join(root, "source.txt"), "原始记录");
    const man = baseManifest();
    man.details = [{ table: "全量明细", rows: 1, columns: ["序号"] }]; // 漏声明 拟合明细 表
    const rows = [
      { table: "全量明细", 序号: 1, 源件: "source.txt" },
      { table: "拟合明细", 行号: 1, 公式: "a", 源件: "source.txt" },
      { table: "拟合明细", 行号: 2, 公式: "b", 源件: "source.txt" },
    ];
    writePack(root, issueId, man, rows);
    const got = readManifest(root, issueId);
    const fit = got.details.find((d) => d.table === "拟合明细");
    assert.ok(fit, "漏声明表自动补登记");
    assert.equal(fit.rows, 2);
    assert.deepEqual(fit.columns, ["行号", "公式", "源件"]);
    const r = validatePack(root, issueId);
    assert.equal(r.ok, true, JSON.stringify(r.failures));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
