// 底稿索引机生件测试（2026-11-10）：身份+新鲜度口径，覆盖写防陈旧。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { buildPaperIndex } from "../scripts/build-paper-index.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");

function mk() {
  const root = mkdtempSync(join(tmpdir(), "paper-index-"));
  mkdirSync(join(root, "analysis", "底稿", "编制脚本"), { recursive: true });
  return root;
}

test("生成索引：只收 底稿_*.xlsx、指纹与磁盘一致、子目录文件不混入", () => {
  const root = mk();
  try {
    writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-1_甲.xlsx"), "paper-a");
    writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-2_乙.xlsx"), "paper-b");
    writeFileSync(join(root, "analysis", "底稿", "其他件.xlsx"), "not-a-paper");
    writeFileSync(join(root, "analysis", "底稿", "编制脚本", "底稿_ISS-9_子目录.xlsx"), "subdir-paper");
    const r = buildPaperIndex(root, { runTag: "t1", now: 0 });
    assert.equal(r.ok, true);
    assert.equal(r.papers, 2);
    const md = readFileSync(r.file, "utf-8");
    assert.match(md, /底稿_ISS-1_甲\.xlsx/);
    assert.match(md, new RegExp(sha(Buffer.from("paper-a"))));
    assert.ok(!md.includes("其他件"), "非底稿前缀文件不入索引");
    assert.ok(!md.includes("ISS-9"), "子目录不混入");
    assert.match(md, /生成时刻 1970-01-01T00:00:00/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("覆盖写防陈旧：文件改后重生成的索引指纹跟着变", () => {
  const root = mk();
  try {
    const p = join(root, "analysis", "底稿", "底稿_ISS-1_甲.xlsx");
    writeFileSync(p, "v1");
    const r1 = buildPaperIndex(root, { runTag: "t1" });
    writeFileSync(p, "v2-changed");
    const r2 = buildPaperIndex(root, { runTag: "t1" });
    assert.notEqual(r1.rows[0].fp, r2.rows[0].fp);
    assert.match(readFileSync(r2.file, "utf-8"), new RegExp(r2.rows[0].fp));
    assert.ok(!readFileSync(r2.file, "utf-8").includes(r1.rows[0].fp), "旧指纹被覆盖清出");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("底稿目录缺失：不崩，报 ok:false", () => {
  const root = mkdtempSync(join(tmpdir(), "paper-index-"));
  try {
    const r = buildPaperIndex(root, { runTag: "t1" });
    assert.equal(r.ok, false);
    assert.match(r.reason, /底稿目录不存在/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
