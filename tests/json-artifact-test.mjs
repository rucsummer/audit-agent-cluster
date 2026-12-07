// C7 大 JSON 分块 append＋原子 compose 单测（完成契约根治第二批）：
// 工具侧分块落盘治"模型单次大 write 被截断"（M-08 merge -r1 实案）。
// 覆盖：合并顺序/去重/坏块/空储/顶层键冲突/原子性（失败旧件逐字节不动）/stdout 有界（5 件 vs 500 件）。
// 用法：node --test tests/json-artifact-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const TOOL = fileURLToPath(new URL("../tools/json-artifact.mjs", import.meta.url));
const run = (...args) => {
  const r = spawnSync(process.execPath, [TOOL, ...args], { encoding: "utf-8", windowsHide: true });
  let out = null;
  try { out = JSON.parse((r.stdout ?? "").trim().split(/\r?\n/).pop()); } catch { /* 留 null 断言报 */ }
  return { code: r.status, out, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
const mk = (t) => {
  const base = mkdtempSync(join(tmpdir(), "json-artifact-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
};
const writeChunk = (base, name, obj) => {
  const p = join(base, name);
  writeFileSync(p, JSON.stringify(obj), "utf-8");
  return p;
};
const P = (id, extra = {}) => ({ id, 事项名称: `事项${id}`, 责任角色: "business-analyst", 前置依赖: [], 风险依据: "M-001", ...extra });

test("append→compose：块序合并、project_meta 保留、回执 count/sha256、--report 全量清单", (t) => {
  const base = mk(t);
  const store = join(base, "store"), out = join(base, "deliverables", "programs.json");
  const c1 = writeChunk(base, "c1.json", { project_meta: { 被审计单位: "某某公司" }, programs: [P("P01"), P("P02")] });
  const c2 = writeChunk(base, "c2.json", { programs: [P("P03")] });
  const c3 = writeChunk(base, "c3.json", { programs: [P("P04"), P("P05")] });
  for (const c of [c1, c2, c3]) {
    const r = run("append", "--store", store, "--chunk", c, "--array-key", "programs");
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out.ok, true);
  }
  const report = join(base, "manifest.json");
  const r = run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id", "--report", report);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.count, 5);
  assert.equal(r.out.chunks, 3);
  const doc = JSON.parse(readFileSync(out, "utf-8"));
  assert.deepEqual(doc.project_meta, { 被审计单位: "某某公司" });
  assert.deepEqual(doc.programs.map((p) => p.id), ["P01", "P02", "P03", "P04", "P05"], "块序稳定");
  assert.equal(r.out.sha256, createHash("sha256").update(readFileSync(out)).digest("hex"));
  const manifest = JSON.parse(readFileSync(report, "utf-8"));
  assert.equal(manifest.manifest.length, 3);
  assert.deepEqual(manifest.manifest.map((m) => m.count), [2, 1, 2]);
});

test("重复 id：拒收，旧 out 逐字节不动", (t) => {
  const base = mk(t);
  const store = join(base, "store"), out = join(base, "programs.json");
  writeFileSync(out, '{"old":true}', "utf-8");
  const before = readFileSync(out);
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "0001.json"), JSON.stringify({ programs: [P("P01")] }), "utf-8");
  writeFileSync(join(store, "0002.json"), JSON.stringify({ programs: [P("P01")] }), "utf-8");
  const r = run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id");
  assert.equal(r.code, 1);
  assert.equal(r.out.ok, false);
  assert.match(r.out.reason, /重复 id=P01/);
  assert.deepEqual(readFileSync(out), before, "失败不覆盖旧件");
});

test("坏 JSON 块/非对象块/数组段非数组：拒收，旧件不动", (t) => {
  const base = mk(t);
  const store = join(base, "store"), out = join(base, "programs.json");
  writeFileSync(out, "old", "utf-8");
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "0001.json"), "{broken", "utf-8");
  const r = run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id");
  assert.equal(r.code, 1);
  assert.match(r.out.reason, /0001.json 不是合法 JSON/);
  assert.equal(readFileSync(out, "utf-8"), "old");
  writeFileSync(join(store, "0001.json"), JSON.stringify([1, 2]), "utf-8");
  assert.match(run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id").out.reason, /须为 JSON 对象/);
  writeFileSync(join(store, "0001.json"), JSON.stringify({ programs: { not: "array" } }), "utf-8");
  assert.match(run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id").out.reason, /programs 须为数组/);
});

test("空储/缺储/空数组/缺 id 条目：一律拒收（不以空件交差）", (t) => {
  const base = mk(t);
  const out = join(base, "programs.json");
  const store = join(base, "store");
  assert.match(run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id").out.reason, /块目录不在盘/);
  mkdirSync(store, { recursive: true });
  assert.match(run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id").out.reason, /块目录为空/);
  writeFileSync(join(store, "0001.json"), JSON.stringify({ programs: [] }), "utf-8");
  assert.match(run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id").out.reason, /合成结果为空/);
  writeFileSync(join(store, "0001.json"), JSON.stringify({ programs: [{ 事项名称: "无编号" }] }), "utf-8");
  assert.match(run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id").out.reason, /条目缺 id/);
  assert.equal(existsSync(out), false, "拒收全程不产出");
});

test("顶层键同键异值：拒收（不静默覆盖）；同值重复放行", (t) => {
  const base = mk(t);
  const store = join(base, "store"), out = join(base, "programs.json");
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "0001.json"), JSON.stringify({ project_meta: { 被审计单位: "甲" }, programs: [P("P01")] }), "utf-8");
  writeFileSync(join(store, "0002.json"), JSON.stringify({ project_meta: { 被审计单位: "乙" }, programs: [P("P02")] }), "utf-8");
  const r = run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id");
  assert.equal(r.code, 1);
  assert.match(r.out.reason, /顶层键 project_meta 与先前块异值/);
  writeFileSync(join(store, "0002.json"), JSON.stringify({ project_meta: { 被审计单位: "甲" }, programs: [P("P02")] }), "utf-8");
  assert.equal(run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id").code, 0);
});

test("append 校验：坏块不入储；目标件不得落在块目录内；储内非块文件拒收", (t) => {
  const base = mk(t);
  const store = join(base, "store");
  const bad = writeChunk(base, "bad.json", { programs: "not-array" });
  const r = run("append", "--store", store, "--chunk", bad, "--array-key", "programs");
  assert.equal(r.code, 1);
  assert.equal(existsSync(store), false, "坏块拒收后不留储");
  const ok = writeChunk(base, "ok.json", { programs: [P("P01")] });
  assert.equal(run("append", "--store", store, "--chunk", ok, "--array-key", "programs").code, 0);
  const inner = run("compose", "--store", store, "--out", join(store, "programs.json"), "--array-key", "programs", "--id-key", "id");
  assert.equal(inner.code, 1);
  assert.match(inner.out.reason, /目标件不得落在块目录内/);
  writeFileSync(join(store, "notes.txt"), "stray", "utf-8");
  assert.match(run("compose", "--store", store, "--out", join(base, "programs.json"), "--array-key", "programs", "--id-key", "id").out.reason, /非块文件/);
});

test("stdout 有界回归：5 件 vs 500 件重复 id，stdout 长度差 <300 字符且封顶后明示另有 N 条", (t) => {
  const base = mk(t);
  const lens = [];
  for (const n of [5, 500]) {
    const store = join(base, `store-${n}`), out = join(base, `out-${n}.json`);
    mkdirSync(store, { recursive: true });
    for (let i = 0; i < n; i++) writeFileSync(join(store, `${String(i + 1).padStart(4, "0")}.json`), JSON.stringify({ programs: [P("P01")] }), "utf-8");
    const r = run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id");
    assert.equal(r.code, 1);
    assert.match(r.out.reason, n === 500 ? /另有 494 条/ : /重复 id=P01/);
    lens.push(r.stdout.length);
  }
  assert.ok(Math.abs(lens[1] - lens[0]) < 300, `5 件 vs 500 件 stdout 差 ${Math.abs(lens[1] - lens[0])} 字符`);
});

test("compose 成功后重跑幂等：同块同 out 再 compose，内容逐字节一致", (t) => {
  const base = mk(t);
  const store = join(base, "store"), out = join(base, "programs.json");
  const c = writeChunk(base, "c.json", { programs: [P("P01"), P("P02")] });
  run("append", "--store", store, "--chunk", c, "--array-key", "programs");
  assert.equal(run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id").code, 0);
  const first = readFileSync(out);
  assert.equal(run("compose", "--store", store, "--out", out, "--array-key", "programs", "--id-key", "id").code, 0);
  assert.deepEqual(readFileSync(out), first);
});
