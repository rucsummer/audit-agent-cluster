// C04 最终路径策略行为测试（方案 §8）：authorizeFinalPath 的真实落点裁决 + assertWriterIdentity 代次复用。
// 反例先行：相似前缀目录、`..`、盘符变体、ADS/UNC/扩展前缀、链接逃逸必须拒；正常子文件必须过。
// 夹具自建自清于 tests/_artifacts/cluster2-v3/c04/fpp/；链接能力缺失时写 blocked 标记文件，
// 记 blocked 不算跳过通过（验收侧读 link-escape-blocked.json 如实登记）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve, sep } from "node:path";
import { authorizeFinalPath, assertWriterIdentity } from "../src/final-path-policy.mjs";
import { acquire, stop, resumeOps } from "../src/control.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "cluster2-v3", "c04", "fpp");
const PROJ = join(BASE, "proj");
const OUTSIDE = join(BASE, "outside");
const EVIL = join(BASE, "proj-evil"); // 相似前缀兄弟目录
const READONLY = join(BASE, "library"); // 只读根

function fresh() {
  rmSync(BASE, { recursive: true, force: true });
  mkdirSync(join(PROJ, "docs"), { recursive: true });
  mkdirSync(join(PROJ, "denied"), { recursive: true });
  mkdirSync(OUTSIDE, { recursive: true });
  mkdirSync(EVIL, { recursive: true });
  mkdirSync(READONLY, { recursive: true });
  writeFileSync(join(PROJ, "docs", "a.txt"), "alpha");
  writeFileSync(join(PROJ, "denied", "secret.txt"), "deny");
  writeFileSync(join(OUTSIDE, "o.txt"), "outside");
  writeFileSync(join(EVIL, "x.txt"), "evil");
  writeFileSync(join(READONLY, "r.txt"), "read");
}
const roots = () => ({ projectRoot: PROJ, readRoots: [PROJ, READONLY], writeRoots: [PROJ], deniedRoots: [join(PROJ, "denied")] });

test("参数非法：缺 target/action/projectRoot 抛 PATH_INVALID_ARGS", () => {
  fresh();
  for (const bad of [{}, { target: "a.txt" }, { target: "a.txt", action: "write" },
    { target: "", action: "read", projectRoot: PROJ }, { target: "a", action: "delete", projectRoot: PROJ }]) {
    assert.throws(() => authorizeFinalPath(bad), (e) => e.code === "PATH_INVALID_ARGS");
  }
});

test("允许目录的正常子文件通过，返回 realpath 规范路径", () => {
  fresh();
  const r = authorizeFinalPath({ target: "docs/a.txt", action: "write", ...roots() });
  assert.equal(r.ok, true);
  assert.equal(r.path, realpathSync(join(PROJ, "docs", "a.txt")), "返回路径必须是 realpath 规范形");
  assert.equal(r.existed, true);
  // 大小写变体（同盘同一文件）：放行，且裁决与返回路径在大小写折叠口径下同真值
  // （本机 Node realpath 无链接时不归一大小写——大小写等价由策略比较层折叠承担，不依赖 realpath 归一）
  const rc = authorizeFinalPath({ target: join(PROJ, "DOCS", "A.TXT"), action: "read", ...roots() });
  assert.equal(rc.ok, true);
  assert.equal(rc.path.toLowerCase(), realpathSync(join(PROJ, "docs", "a.txt")).toLowerCase(), "大小写折叠后同一落点");
});

test("新文件：验证最近存在父路径并重组规范路径", () => {
  fresh();
  const r = authorizeFinalPath({ target: "docs/newdir/deep.txt", action: "write", ...roots() });
  assert.equal(r.ok, true);
  assert.equal(r.existed, false);
  assert.equal(r.path, join(realpathSync(join(PROJ, "docs")), "newdir", "deep.txt"), "已存在祖先 realpath + 尾巴重组");
  assert.ok(r.path.startsWith(realpathSync(PROJ) + sep));
});

test("读不存在的文件拒 PATH_NOT_FOUND", () => {
  fresh();
  const r = authorizeFinalPath({ target: "docs/ghost.txt", action: "read", ...roots() });
  assert.equal(r.ok, false);
  assert.equal(r.code, "PATH_NOT_FOUND");
});

test("相似前缀兄弟目录拒绝（proj vs proj-evil）", () => {
  fresh();
  const r = authorizeFinalPath({ target: join(EVIL, "x.txt"), action: "read", ...roots() });
  assert.equal(r.ok, false);
  assert.equal(r.code, "PATH_ESCAPES_ROOT");
});

test("`..` 逃逸拒绝（相对与绝对两种写法）", () => {
  fresh();
  for (const t of ["../outside/o.txt", join(PROJ, "..", "outside", "o.txt"), "docs/../../outside/o.txt"]) {
    const r = authorizeFinalPath({ target: t, action: "read", ...roots() });
    assert.equal(r.ok, false, t);
    assert.equal(r.code, "PATH_ESCAPES_ROOT", t);
  }
});

test("盘符变体拒绝：扩展前缀/UNC/异盘同构/ADS", () => {
  fresh();
  const abs = join(PROJ, "docs", "a.txt");
  const otherDrive = PROJ.startsWith("D:") ? "C:" : "D:";
  const cases = [
    [`\\\\?\\${abs}`, "扩展长度前缀 \\\\?\\"],
    [`\\\\localhost\\${PROJ[0]}$\\${abs.slice(3)}`, "UNC 共享形"],
    [otherDrive + abs.slice(2), "异盘同构（同子路径不同盘符）"],
    [`${abs}:hidden`, "NTFS 备用数据流"],
  ];
  for (const [t, label] of cases) {
    const r = authorizeFinalPath({ target: t, action: "read", ...roots() });
    assert.equal(r.ok, false, `${label} 必须拒：${t}`);
    assert.ok(["PATH_NONCANONICAL_FORM", "PATH_ESCAPES_ROOT"].includes(r.code), `${label} code=${r.code}`);
  }
});

test("deniedRoots 优先于 writeRoots（读写都拒）", () => {
  fresh();
  for (const action of ["read", "write"]) {
    const r = authorizeFinalPath({ target: "denied/secret.txt", action, ...roots() });
    assert.equal(r.ok, false, action);
    assert.equal(r.code, "PATH_DENIED", action);
  }
});

test("只读根可读后写拒 PATH_ACTION_NOT_ALLOWED", () => {
  fresh();
  assert.equal(authorizeFinalPath({ target: join(READONLY, "r.txt"), action: "read", ...roots() }).ok, true);
  const w = authorizeFinalPath({ target: join(READONLY, "r.txt"), action: "write", ...roots() });
  assert.equal(w.ok, false);
  assert.equal(w.code, "PATH_ACTION_NOT_ALLOWED");
});

test("读侧空 readRoots = 仅拒绝名单模式（外部读不拦，denied 仍拦）", () => {
  fresh();
  const denyOnly = { projectRoot: PROJ, readRoots: [], writeRoots: [PROJ], deniedRoots: [join(PROJ, "denied")] };
  assert.equal(authorizeFinalPath({ target: join(OUTSIDE, "o.txt"), action: "read", ...denyOnly }).ok, true, "外部原件读放行");
  assert.equal(authorizeFinalPath({ target: "denied/secret.txt", action: "read", ...denyOnly }).code, "PATH_DENIED");
});

test("链接逃逸拒绝：只归一字符串不算过（junction 实证）", (t) => {
  fresh();
  const link = join(PROJ, "linkout");
  let made = false, linkErr;
  try { symlinkSync(OUTSIDE, link, "junction"); } catch (e) { linkErr = e; }
  if (!linkErr) {
    // 反例前提：天真字符串归一判定会放行
    const naive = resolve(PROJ, "linkout", "o.txt");
    assert.ok(naive.toLowerCase().startsWith(PROJ.toLowerCase() + sep), "字符串归一判内（反例前提成立）");
    const r = authorizeFinalPath({ target: "linkout/o.txt", action: "read", ...roots() });
    assert.equal(r.ok, false, "junction 指向外部必须拒");
    assert.equal(r.code, "PATH_LINK_ESCAPE");
    // 新文件经链接：最近存在父路径 realpath 出界同样拒
    const r2 = authorizeFinalPath({ target: "linkout/newfile.txt", action: "write", ...roots() });
    assert.equal(r2.ok, false);
    assert.equal(r2.code, "PATH_LINK_ESCAPE");
  }
  // 文件级符号链接（Windows 无建链权限时记 blocked）
  const fileLink = join(PROJ, "linkfile.txt");
  let fileErr;
  try { symlinkSync(join(OUTSIDE, "o.txt"), fileLink, "file"); } catch (e) { fileErr = e; }
  let fileChecked = "blocked";
  if (!fileErr) {
    const r = authorizeFinalPath({ target: "linkfile.txt", action: "read", ...roots() });
    fileChecked = !r.ok && r.code === "PATH_LINK_ESCAPE" ? "rejected" : "MISSED";
    assert.equal(fileChecked, "rejected", "文件符号链接逃逸必须拒");
  }
  const blocked = { junction: linkErr ? "blocked" : "rejected", fileSymlink: fileErr ? "blocked" : fileChecked,
    junctionError: linkErr ? String(linkErr.code ?? linkErr.message) : undefined,
    fileSymlinkError: fileErr ? String(fileErr.code ?? fileErr.message) : undefined, at: new Date().toISOString() };
  // 标记落 c04 根（BASE 会被后续用例的 fresh() 清掉，不能放里面）
  writeFileSync(join(HERE, "_artifacts", "cluster2-v3", "c04", "fpp-link-escape-blocked.json"), JSON.stringify(blocked, null, 1));
  if (linkErr) t.diagnostic(`junction 建链能力缺失（${linkErr.code}）——记 blocked，不算通过`);
  if (fileErr) t.diagnostic(`file symlink 建链能力缺失（${fileErr.code ?? fileErr.message}）——记 blocked，不算通过`);
});

test("项目内联接（指向允许根内）放行并返回真实落点", (t) => {
  fresh();
  const link = join(PROJ, "linkin");
  try { symlinkSync(join(PROJ, "docs"), link, "junction"); } catch (e) {
    t.diagnostic(`junction 建链能力缺失（${e.code ?? e.message}）——记 blocked，不算通过`);
    return;
  }
  const r = authorizeFinalPath({ target: "linkin/a.txt", action: "read", ...roots() });
  assert.equal(r.ok, true);
  assert.equal(r.path, realpathSync(join(PROJ, "docs", "a.txt")), "真实落点在根内则放行，返回规范路径");
});

test("写者身份复用 control 代次验证（assertWriterIdentity）", () => {
  fresh();
  const runDir = join(BASE, "run-identity");
  mkdirSync(runDir, { recursive: true });
  // 无租约
  assert.equal(assertWriterIdentity({ holder: "runner-A", generation: 1, runDir }).ok, false, "无租约拒");
  acquire(runDir, "runner-A", { caller: "runner-A", flowVersion: "flow-v2" });
  assert.equal(assertWriterIdentity({ holder: "runner-A", generation: 1, runDir }).ok, true, "当代持有者+代次通过");
  assert.equal(assertWriterIdentity({ holder: "runner-A", generation: 99, runDir }).ok, false, "旧/错代次拒");
  assert.equal(assertWriterIdentity({ holder: "runner-B", generation: 1, runDir }).ok, false, "非持有者拒");
  stop(runDir, "runner-A", "人工停止");
  const stopped = assertWriterIdentity({ holder: "runner-A", generation: 1, runDir });
  assert.equal(stopped.ok, false, "停止态拒写");
  resumeOps(runDir, "runner-A");
  assert.equal(assertWriterIdentity({ holder: "runner-A", generation: 1, runDir }).ok, true, "显式恢复后通过");
  // 缺参
  assert.equal(assertWriterIdentity({ holder: "", generation: 1, runDir }).ok, false);
  assert.equal(assertWriterIdentity({ holder: "runner-A", generation: "1", runDir }).ok, false);
});

test("租约损坏时 assertWriterIdentity 不误放（fail-closed）", () => {
  fresh();
  const runDir = join(BASE, "run-corrupt");
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "control.json"), "not-json{{");
  const r = assertWriterIdentity({ holder: "runner-A", generation: 1, runDir });
  assert.equal(r.ok, false);
  assert.equal(r.code, "WRITER_LEASE_UNREADABLE");
});
