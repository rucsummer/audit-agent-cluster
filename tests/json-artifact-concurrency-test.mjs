// P0-A json-artifact 并发安全测试（多储隔离＋compose 多储，feat/jsonartifact-concurrency）：
// 根因＝append readdir→max+1→rename 跨进程 TOCTOU（Windows rename 覆盖即替换→抢号互覆静默丢块双方 ok）。
// 修法 A＝并行写手各独立储＋compose 收多储按储名序→块名序合并；append 核心写路径逐字节不动。
// 覆盖：旧版丢块确定性复现（da06bd9 夹具＋屏障预载）/新版同夹具零丢块/无干预并发压力计数闭合/
//       多储合并序/跨储重复 id/跨储顶层键冲突/储根闸/真实产物新旧 A/B 逐字节/append 源码段逐字节不动/
//       多储 stdout 有界。
// 用法：node --test tests/json-artifact-concurrency-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const TOOL = fileURLToPath(new URL("../tools/json-artifact.mjs", import.meta.url));
const LEGACY = fileURLToPath(new URL("./fixtures/json-artifact/legacy-da06bd9.mjs", import.meta.url));
const PRELOAD = new URL("./fixtures/json-artifact/race-preload.mjs", import.meta.url).href;
const REAL_PROGRAMS = fileURLToPath(new URL("./fixtures/json-artifact/real-programs.json", import.meta.url));
const REAL_UNITS = fileURLToPath(new URL("./fixtures/json-artifact/real-units.json", import.meta.url));

const parseOut = (stdout) => { try { return JSON.parse((stdout ?? "").trim().split(/\r?\n/).pop()); } catch { return null; } };
const runSync = (tool, ...args) => {
  const r = spawnSync(process.execPath, [tool, ...args], { encoding: "utf-8", windowsHide: true });
  return { code: r.status, out: parseOut(r.stdout), stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
};
const runAsync = (tool, ...args) => new Promise((res) => {
  const p = spawn(process.execPath, [tool, ...args], { windowsHide: true });
  let stdout = "", stderr = "";
  p.stdout.on("data", (d) => (stdout += d));
  p.stderr.on("data", (d) => (stderr += d));
  p.on("close", (code) => res({ code, out: parseOut(stdout), stdout, stderr }));
});
const mk = (t) => {
  const base = mkdtempSync(join(tmpdir(), "ja-conc-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
};
const writeChunk = (base, name, obj) => {
  const p = join(base, name);
  writeFileSync(p, JSON.stringify(obj), "utf-8");
  return p;
};
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const waitReady = (dir, n) => {
  const deadline = Date.now() + 60000;
  while (readdirSync(dir).filter((x) => x.startsWith("ready-")).length < n) {
    assert.ok(Date.now() < deadline, "写手就绪超时");
    Atomics.wait(sleeper, 0, 0, 10);
  }
  writeFileSync(join(dir, "go"), "1");
};
const chunkNames = (store) => readdirSync(store).filter((n) => /^\d{4}\.json$/.test(n)).sort();

test("根因复现（旧版 da06bd9）：同储双写手并发 append，双方 ok 却静默丢块", async (t) => {
  const base2 = mk(t);
  const store2 = join(base2, "race-store");
  const kids2 = ["P01", "P02"].map((id) => {
    const chunk = writeChunk(base2, `${id}.json`, { programs: [{ id }] });
    return new Promise((res) => {
      const p = spawn(process.execPath, ["--import", PRELOAD, LEGACY, "append", "--store", store2, "--chunk", chunk, "--array-key", "programs"], {
        env: { ...process.env, RACE_DIR: base2, RACE_STORE: "race-store", RACE_DELAY_MS: "400" }, windowsHide: true,
      });
      let stdout = "", stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (code) => res({ id, code, out: parseOut(stdout), stderr }));
    });
  });
  waitReady(base2, 2);
  const rs = await Promise.all(kids2);
  for (const r of rs) {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out.ok, true, "旧版丢块时双方仍回执 ok（静默）");
    assert.equal(r.out.chunk, "0001.json", "两写手抢到同一编号");
  }
  assert.equal(chunkNames(store2).length, 1, "2 次 ok append 只剩 1 块＝丢块");
  const out = join(base2, "programs.json");
  const c = runSync(LEGACY, "compose", "--store", store2, "--out", out, "--array-key", "programs", "--id-key", "id");
  assert.equal(c.code, 0);
  assert.equal(c.out.count, 1, "compose 只收 1 条，另一条无声消失");
});

test("修法 A（新版同夹具）：双写手各独立储＋compose 多储，零丢块计数闭合", async (t) => {
  const base = mk(t);
  const root = join(base, "units");
  const kids = ["P01", "P02"].map((id) => {
    const store = join(root, id);
    const chunk = writeChunk(base, `${id}.json`, { programs: [{ id }] });
    return new Promise((res) => {
      const p = spawn(process.execPath, ["--import", PRELOAD, TOOL, "append", "--store", store, "--chunk", chunk, "--array-key", "programs"], {
        env: { ...process.env, RACE_DIR: base, RACE_STORE: "units", RACE_DELAY_MS: "400" }, windowsHide: true,
      });
      let stdout = "", stderr = "";
      p.stdout.on("data", (d) => (stdout += d));
      p.stderr.on("data", (d) => (stderr += d));
      p.on("close", (code) => res({ id, code, out: parseOut(stdout), stderr }));
    });
  });
  waitReady(base, 2);
  const rs = await Promise.all(kids);
  for (const r of rs) {
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.out.ok, true);
    assert.equal(chunkNames(join(root, r.id)).length, 1, "各储 1 块互不干扰");
  }
  const out = join(base, "programs.json");
  const c = runSync(TOOL, "compose", "--stores-root", root, "--out", out, "--array-key", "programs", "--id-key", "id");
  assert.equal(c.code, 0, c.stderr);
  assert.equal(c.out.count, 2, "2 写手×1 块全收");
  assert.equal(c.out.stores, 2);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf-8")).programs.map((p) => p.id), ["P01", "P02"], "储名序");
});

test("无干预并发压力：4 写手×20 块各独立储，compose 计数闭合 80/80", async (t) => {
  const base = mk(t);
  const root = join(base, "units");
  const writers = ["P01", "P02", "P03", "P04"];
  const M = 20;
  await Promise.all(writers.map(async (w) => {
    const store = join(root, w);
    for (let i = 1; i <= M; i++) {
      const id = `${w}-U${String(i).padStart(2, "0")}`;
      const chunk = writeChunk(base, `${w}-${i}.json`, { units: [{ unitId: id, programId: w }] });
      const r = await runAsync(TOOL, "append", "--store", store, "--chunk", chunk, "--array-key", "units");
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.out.ok, true);
    }
  }));
  for (const w of writers) assert.equal(chunkNames(join(root, w)).length, M, `${w} 储 ${M} 块无丢`);
  const out = join(base, "units.json"), report = join(base, "manifest.json");
  const c = runSync(TOOL, "compose", "--stores-root", root, "--out", out, "--array-key", "units", "--id-key", "unitId", "--report", report);
  assert.equal(c.code, 0, c.stderr);
  assert.equal(c.out.count, writers.length * M, "N 写手×M 块全收");
  assert.equal(c.out.chunks, writers.length * M);
  const doc = JSON.parse(readFileSync(out, "utf-8"));
  const ids = doc.units.map((u) => u.unitId);
  assert.equal(new Set(ids).size, ids.length, "无重复");
  const expected = writers.flatMap((w) => Array.from({ length: M }, (_, i) => `${w}-U${String(i + 1).padStart(2, "0")}`));
  assert.deepEqual(ids, expected, "储名序→块名序确定性");
  const manifest = JSON.parse(readFileSync(report, "utf-8")).manifest;
  assert.equal(manifest.length, writers.length * M);
  assert.deepEqual([...new Set(manifest.map((m) => m.store))], writers, "manifest 带储标签");
});

test("多储合并序：--store 乱序传入仍按储名序→块名序；manifest 逐块带储名", (t) => {
  const base = mk(t);
  const mkStore = (name, ids) => {
    const store = join(base, name);
    mkdirSync(store, { recursive: true });
    ids.forEach((id, i) => writeFileSync(join(store, `${String(i + 1).padStart(4, "0")}.json`), JSON.stringify({ programs: [{ id }] }), "utf-8"));
    return store;
  };
  const s10 = mkStore("P10", ["P10-1", "P10-2"]);
  const s02 = mkStore("P02", ["P02-1"]);
  const s01 = mkStore("P01", ["P01-1", "P01-2"]);
  const out = join(base, "programs.json"), report = join(base, "manifest.json");
  const r = runSync(TOOL, "compose", "--store", s10, "--store", s01, "--store", s02, "--out", out, "--array-key", "programs", "--id-key", "id", "--report", report);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.out.count, 5);
  assert.equal(r.out.stores, 3);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf-8")).programs.map((p) => p.id), ["P01-1", "P01-2", "P02-1", "P10-1", "P10-2"]);
  const manifest = JSON.parse(readFileSync(report, "utf-8")).manifest;
  assert.deepEqual(manifest.map((m) => `${m.store}/${m.file}`), ["P01/0001.json", "P01/0002.json", "P02/0001.json", "P10/0001.json", "P10/0002.json"]);
});

test("跨储重复 id：拒收，旧 out 逐字节不动（并行拼接安全网）", (t) => {
  const base = mk(t);
  const s1 = join(base, "P01"), s2 = join(base, "P02");
  mkdirSync(s1); mkdirSync(s2);
  writeFileSync(join(s1, "0001.json"), JSON.stringify({ programs: [{ id: "X01" }] }), "utf-8");
  writeFileSync(join(s2, "0001.json"), JSON.stringify({ programs: [{ id: "X01" }] }), "utf-8");
  const out = join(base, "programs.json");
  writeFileSync(out, '{"old":true}', "utf-8");
  const before = readFileSync(out);
  const r = runSync(TOOL, "compose", "--store", s1, "--store", s2, "--out", out, "--array-key", "programs", "--id-key", "id");
  assert.equal(r.code, 1);
  assert.match(r.out.reason, /重复 id=X01/);
  assert.deepEqual(readFileSync(out), before, "失败不覆盖旧件");
});

test("跨储顶层键异值：拒收；同值放行（project_meta 各储一致或只放首储）", (t) => {
  const base = mk(t);
  const s1 = join(base, "P01"), s2 = join(base, "P02");
  mkdirSync(s1); mkdirSync(s2);
  writeFileSync(join(s1, "0001.json"), JSON.stringify({ project_meta: { 被审计单位: "甲" }, programs: [{ id: "A" }] }), "utf-8");
  writeFileSync(join(s2, "0001.json"), JSON.stringify({ project_meta: { 被审计单位: "乙" }, programs: [{ id: "B" }] }), "utf-8");
  const out = join(base, "programs.json");
  const r = runSync(TOOL, "compose", "--store", s1, "--store", s2, "--out", out, "--array-key", "programs", "--id-key", "id");
  assert.equal(r.code, 1);
  assert.match(r.out.reason, /顶层键 project_meta 与先前块异值/);
  assert.equal(existsSync(out), false);
  writeFileSync(join(s2, "0001.json"), JSON.stringify({ project_meta: { 被审计单位: "甲" }, programs: [{ id: "B" }] }), "utf-8");
  assert.equal(runSync(TOOL, "compose", "--store", s1, "--store", s2, "--out", out, "--array-key", "programs", "--id-key", "id").code, 0);
});

test("储根/多储闸：空根、根含散文件、空子储、子储含散文件、out 落根或储内、重复传储、缺参 一律拒收", (t) => {
  const base = mk(t);
  const root = join(base, "units");
  const out = join(base, "units.json");
  const C = (...a) => runSync(TOOL, "compose", ...a, "--out", out, "--array-key", "units", "--id-key", "unitId");
  assert.match(C("--stores-root", root).out.reason, /储根目录不在盘/);
  mkdirSync(root);
  assert.match(C("--stores-root", root).out.reason, /储根为空/);
  writeFileSync(join(root, "notes.txt"), "stray", "utf-8");
  assert.match(C("--stores-root", root).out.reason, /储根含非目录条目/);
  rmSync(join(root, "notes.txt"));
  mkdirSync(join(root, "P01"));
  assert.match(C("--stores-root", root).out.reason, /块目录为空/);
  writeFileSync(join(root, "P01", "0001.json"), JSON.stringify({ units: [{ unitId: "U1" }] }), "utf-8");
  assert.equal(C("--stores-root", root).code, 0);
  writeFileSync(join(root, "P01", "stray.txt"), "x", "utf-8");
  assert.match(C("--stores-root", root).out.reason, /非块文件/);
  rmSync(join(root, "P01", "stray.txt"));
  // out 落储根内 / 落任一储内
  const rRoot = runSync(TOOL, "compose", "--stores-root", root, "--out", join(root, "units.json"), "--array-key", "units", "--id-key", "unitId");
  assert.match(rRoot.out.reason, /目标件不得落在储根内/);
  const rStore = runSync(TOOL, "compose", "--store", join(root, "P01"), "--out", join(root, "P01", "units.json"), "--array-key", "units", "--id-key", "unitId");
  assert.match(rStore.out.reason, /目标件不得落在块目录内/);
  // 重复传储 / 缺参
  assert.match(C("--store", join(root, "P01"), "--store", join(root, "P01")).out.reason, /块目录重复传入/);
  assert.match(C().out.reason, /缺 --store/);
});

test("真实产物 A/B：programs/units 拆块后新旧单储 compose 逐字节一致；多储重组内容与原件一致", (t) => {
  const base = mk(t);
  for (const [file, arrayKey, idKey] of [[REAL_PROGRAMS, "programs", "id"], [REAL_UNITS, "units", "unitId"]]) {
    const real = JSON.parse(readFileSync(file, "utf-8"));
    const items = real[arrayKey];
    const topKeys = Object.keys(real).filter((k) => k !== arrayKey);
    // 拆 6 块：首块带全部顶层键；条目按原序均分
    const nChunks = 6, per = Math.ceil(items.length / nChunks);
    const chunks = [];
    for (let i = 0; i < nChunks; i++) {
      const part = items.slice(i * per, (i + 1) * per);
      if (!part.length) continue;
      const obj = i === 0 ? Object.fromEntries(topKeys.map((k) => [k, real[k]])) : {};
      obj[arrayKey] = part;
      chunks.push(obj);
    }
    // 单储：新旧 compose 逐字节比对（append 用新版——核心写路径与旧版逐字节相同，另有源码段断言）
    const store = join(base, `single-${arrayKey}`);
    chunks.forEach((obj, i) => {
      const c = writeChunk(base, `c-${arrayKey}-${i}.json`, obj);
      assert.equal(runSync(TOOL, "append", "--store", store, "--chunk", c, "--array-key", arrayKey).code, 0);
    });
    const outOld = join(base, `old-${arrayKey}.json`), outNew = join(base, `new-${arrayKey}.json`);
    const ro = runSync(LEGACY, "compose", "--store", store, "--out", outOld, "--array-key", arrayKey, "--id-key", idKey);
    const rn = runSync(TOOL, "compose", "--store", store, "--out", outNew, "--array-key", arrayKey, "--id-key", idKey);
    assert.equal(ro.code, 0, ro.stderr);
    assert.equal(rn.code, 0, rn.stderr);
    assert.equal(rn.out.count, items.length);
    assert.equal(rn.out.sha256, ro.out.sha256, "新旧回执 sha 一致");
    assert.deepEqual(readFileSync(outNew), readFileSync(outOld), "真实产物新旧 compose 逐字节一致");
    assert.deepEqual(JSON.parse(readFileSync(outNew, "utf-8")), real, "重组内容＝真实原件");
    // 多储：块按序分到 P01…Pnn 储，--stores-root 重组内容仍＝真实原件
    const root = join(base, `multi-${arrayKey}`);
    chunks.forEach((obj, i) => {
      const s = join(root, `P${String(i + 1).padStart(2, "0")}`);
      mkdirSync(s, { recursive: true });
      writeFileSync(join(s, "0001.json"), JSON.stringify(obj), "utf-8");
    });
    const outMulti = join(base, `multi-${arrayKey}.json`);
    const rm = runSync(TOOL, "compose", "--stores-root", root, "--out", outMulti, "--array-key", arrayKey, "--id-key", idKey);
    assert.equal(rm.code, 0, rm.stderr);
    assert.equal(rm.out.count, items.length);
    assert.deepEqual(JSON.parse(readFileSync(outMulti, "utf-8")), real, "多储重组内容＝真实原件");
  }
});

test("append 核心写路径 A/B：atomicWrite/emit/fail/readChunk/append 源码段与 da06bd9 逐字节相同", () => {
  const cut = (src) => {
    const s = src.replace(/\r\n/g, "\n"); // checkout EOL 归一（git autocrlf），比的是代码内容
    const a = s.indexOf("/** 原子写");
    const b = s.indexOf("function compose");
    assert.ok(a >= 0 && b > a, "源码段定位失败");
    return s.slice(a, b);
  };
  const now = readFileSync(TOOL, "utf-8");
  const old = readFileSync(LEGACY, "utf-8");
  assert.equal(cut(now), cut(old), "append 核心写路径（含原子写/读块/编号）逐字节不动");
});

test("多储 stdout 有界回归：5 vs 500 跨储重复 id，stdout 长度差 <300 字符且明示另有 N 条", (t) => {
  const base = mk(t);
  const lens = [];
  for (const n of [5, 500]) {
    const root = join(base, `root-${n}`);
    const perStore = Math.ceil(n / 5);
    let made = 0;
    for (let s = 0; s < 5 && made < n; s++) {
      const store = join(root, `P${String(s + 1).padStart(2, "0")}`);
      mkdirSync(store, { recursive: true });
      for (let i = 0; i < perStore && made < n; i++, made++)
        writeFileSync(join(store, `${String(i + 1).padStart(4, "0")}.json`), JSON.stringify({ programs: [{ id: "DUP" }] }), "utf-8");
    }
    const r = runSync(TOOL, "compose", "--stores-root", root, "--out", join(base, `out-${n}.json`), "--array-key", "programs", "--id-key", "id");
    assert.equal(r.code, 1);
    assert.match(r.out.reason, n === 500 ? /另有 494 条/ : /重复 id=DUP/);
    lens.push(r.stdout.length);
  }
  assert.ok(Math.abs(lens[1] - lens[0]) < 300, `5 件 vs 500 件 stdout 差 ${Math.abs(lens[1] - lens[0])} 字符`);
});