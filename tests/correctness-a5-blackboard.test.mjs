// 正确性整改 A5/R3 反例测试：黑板写入边界——受控追加入口＋幂等＋单写者临界区＋证否/证据强制。
// R3：schema 对齐现役契约（falsification 字段、H-<疑点id>-NNN 序号纪律，与 check_ledger.py 同口径）；
// 跨进程并发改真实同时启动；补持锁崩溃恢复与活锁保护；guard 补 scribe 全放行/含字样冒充反例。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { appendLedgerEntry, validateLedgerEntry, withLedgerLock } from "../scripts/ledger-append.mjs";
import { bashProjectProfileReason, protectedWriteReason } from "../src/guard.mjs";

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "a5-bb-"));
  mkdirSync(join(dir, "project_profile"), { recursive: true });
  return dir;
};
const LEDGER = join("project_profile", "hypothesis_ledger.jsonl");
const entryOk = (over = {}) => ({ author: "business-analyst", type: "提出", suspicion_id: "H-SUSP1", msg_id: "H-SUSP1-001", timestamp: "2026-12-07T10:00:00Z", claim: "台账与流水存在口径差", ...over });
const linesOf = (dir) => readFileSync(join(dir, LEDGER), "utf-8").trim().split("\n").filter(Boolean);

test("A5：同 msg_id 同内容幂等（重复追加不翻倍，reused 标记）", () => {
  const dir = mk();
  const r1 = appendLedgerEntry(dir, entryOk());
  assert.equal(r1.ok, true);
  const r2 = appendLedgerEntry(dir, entryOk());
  assert.equal(r2.ok, true);
  assert.equal(r2.reused, true, "同 msg_id 同内容幂等");
  assert.equal(linesOf(dir).length, 1, "只落一行（不翻倍）");
  rmSync(dir, { recursive: true, force: true });
});

test("A5 反例：同 msg_id 异内容拒绝（防撞号偷换）", () => {
  const dir = mk();
  appendLedgerEntry(dir, entryOk());
  const r = appendLedgerEntry(dir, entryOk({ claim: "被偷换的内容" }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /撞号异内容/);
  assert.equal(linesOf(dir).length, 1, "原内容不动");
  rmSync(dir, { recursive: true, force: true });
});

test("A5/R3 反例：并发重复（同 msg_id 并发 8 路＋真实跨进程 4 路同时启动）→ 只落一行", async () => {
  const dir = mk();
  await Promise.all(Array.from({ length: 8 }, () => Promise.resolve().then(() => appendLedgerEntry(dir, entryOk()))));
  assert.equal(linesOf(dir).length, 1, "本进程并发重复只落一行");
  // 真实跨进程并发：4 个子进程同时启动（不是 spawnSync 逐个串行），等全部退出后核退出码与最终账本
  const dir2 = mk();
  const entry = JSON.stringify(entryOk());
  const kids = Array.from({ length: 4 }, () => new Promise((resolve) => {
    const p = spawn(process.execPath, ["scripts/ledger-append.mjs", "--project-root", dir2, "--entry", entry], { cwd: process.cwd(), windowsHide: true });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
  }));
  const results = await Promise.all(kids);
  for (const r of results) assert.equal(r.code, 0, `子进程退出码须 0：${r.err}`);
  assert.equal(linesOf(dir2).length, 1, "跨进程并发重复只落一行（去重与追加同临界区）");
  assert.ok(results.every((r) => JSON.parse(r.out).ok === true), "每路都有合法回执（追加或幂等复用）");
  rmSync(dir, { recursive: true, force: true });
  rmSync(dir2, { recursive: true, force: true });
});

test("R3：真实跨进程并发不同疑点追加——互斥不丢块（4 路同时启动，4 行齐全）", async () => {
  const dir = mk();
  const kids = ["H-A", "H-B", "H-C", "H-D"].map((sid) => new Promise((resolve) => {
    const entry = JSON.stringify(entryOk({ suspicion_id: sid, msg_id: `${sid}-001`, claim: `疑点 ${sid}` }));
    const p = spawn(process.execPath, ["scripts/ledger-append.mjs", "--project-root", dir, "--entry", entry], { cwd: process.cwd(), windowsHide: true });
    let err = "";
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, err, sid }));
  }));
  const results = await Promise.all(kids);
  for (const r of results) assert.equal(r.code, 0, `${r.sid} 退出码须 0：${r.err}`);
  const lines = linesOf(dir);
  assert.equal(lines.length, 4, "4 路并发追加不丢块");
  assert.deepEqual(lines.map((l) => JSON.parse(l).suspicion_id).sort(), ["H-A", "H-B", "H-C", "H-D"]);
  rmSync(dir, { recursive: true, force: true });
});

test("R3 反例：证否缺 falsification → 拒写（现役契约字段；exclusion/searchScope 是 S3 回执 schema，不混用）", () => {
  const dir = mk();
  const base = { author: "business-analyst", type: "证否", suspicion_id: "H-SUSP1", msg_id: "H-SUSP1-001", parent_msg: "H-SUSP1-000", timestamp: "2026-12-07T10:00:00Z", claim: "该疑点不成立" };
  assert.equal(appendLedgerEntry(dir, base).ok, false, "缺 falsification 拒");
  assert.match(appendLedgerEntry(dir, base).reason ?? "", /falsification/);
  assert.equal(appendLedgerEntry(dir, { ...base, exclusion: "全量勾稽一致", searchScope: "结算单全量 150 行" }).ok, false, "S3 字段不替代黑板契约字段");
  const ok = appendLedgerEntry(dir, { ...base, falsification: "排除依据：全量勾稽一致；检索范围：结算单全量 150 行" });
  assert.equal(ok.ok, true, "falsification 带排除依据+检索范围放行");
  rmSync(dir, { recursive: true, force: true });
});

test("R3 反例：msg_id 纪律——非 H- 风格/前缀不符/跳号均拒（与 check_ledger.py 同口径）", () => {
  const dir = mk();
  assert.equal(appendLedgerEntry(dir, entryOk({ msg_id: "m-1" })).ok, false, "非 H- 风格拒");
  assert.equal(appendLedgerEntry(dir, entryOk({ msg_id: "H-OTHER-001" })).ok, false, "前缀与 suspicion_id 不符拒");
  assert.equal(appendLedgerEntry(dir, entryOk({ msg_id: "H-SUSP1-002" })).ok, false, "首见跳号拒");
  assert.equal(appendLedgerEntry(dir, entryOk()).ok, true, "001 首见放行");
  assert.equal(appendLedgerEntry(dir, entryOk({ msg_id: "H-SUSP1-003", claim: "第二条" })).ok, false, "后续跳号拒");
  assert.equal(appendLedgerEntry(dir, entryOk({ msg_id: "H-SUSP1-002", claim: "第二条" })).ok, true, "连续序号放行");
  rmSync(dir, { recursive: true, force: true });
});

test("A5 反例：supported 结论缺证据引用 → 拒写", () => {
  const dir = mk();
  const base = { author: "audit-scientist", type: "验证", suspicion_id: "H-SUSP1", msg_id: "H-SUSP1-001", timestamp: "2026-12-07T10:00:00Z", claim: "差异证实", status_change: "supported" };
  assert.equal(appendLedgerEntry(dir, base).ok, false, "无证据引用拒写");
  const ok = appendLedgerEntry(dir, { ...base, evidence_refs: ["evidence/台账.xlsx#A3"] });
  assert.equal(ok.ok, true, "带证据引用放行");
  rmSync(dir, { recursive: true, force: true });
});

test("R3：持锁进程崩溃恢复——死 pid stale 锁可回收；活进程持有的锁不删", async () => {
  const dir = mk();
  const lockPath = join(dir, LEDGER + ".lock");
  // 死 pid：起一个立即退出的子进程，用它的 pid 造 stale 锁（at 已过宽限期）
  const deadPid = await new Promise((resolve) => {
    const p = spawn(process.execPath, ["-e", "0"], { windowsHide: true });
    p.on("close", () => resolve(p.pid));
  });
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid, at: Date.now() - 60_000 }));
  const r = appendLedgerEntry(dir, entryOk());
  assert.equal(r.ok, true, "stale 锁回收后正常追加");
  assert.equal(existsSync(lockPath), false, "追加完成锁已释");
  // 活锁：本进程 pid 持锁（模拟另一活写者）——短超时内必须拒写，且锁文件不被删
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
  assert.throws(
    () => withLedgerLock(dir, () => "不应执行", { timeoutMs: 300, staleGraceMs: 50 }),
    /账本写锁超时/,
  );
  assert.equal(existsSync(lockPath), true, "活进程持有的锁不得删除");
  const info = JSON.parse(readFileSync(lockPath, "utf-8"));
  assert.equal(info.pid, process.pid, "活锁内容不动");
  rmSync(lockPath, { force: true });
  // 空锁文件（崩溃在 pid 写入前）：过宽限期按 mtime 回收
  writeFileSync(lockPath, "");
  const old = new Date(Date.now() - 60_000);
  const { utimesSync } = await import("node:fs");
  utimesSync(lockPath, old, old);
  assert.equal(withLedgerLock(dir, () => "ok", { timeoutMs: 1000, staleGraceMs: 50 }), "ok", "空 stale 锁过宽限期回收");
  rmSync(dir, { recursive: true, force: true });
});

test("A5/R3 反例：覆盖写被拦（write/edit 拦；bash >> 直追拦；含 ledger-append 字样冒充拦；scribe 同样受账本纪律约束）", () => {
  assert.ok(protectedWriteReason("project_profile/hypothesis_ledger.jsonl")?.includes("ledger-append"), "write/edit 拦且指路受控入口");
  assert.ok(bashProjectProfileReason("business-analyst", "echo '{}' >> project_profile/hypothesis_ledger.jsonl")?.includes("受控追加入口"), "bash >> 直追拦");
  // R3：命令串含 ledger-append 字样但不是真实调用 → 拦（旧口径含字样即放行是漏洞）
  assert.ok(bashProjectProfileReason("business-analyst", "echo ledger-append >> project_profile/hypothesis_ledger.jsonl"), "含字样冒充拦");
  assert.ok(bashProjectProfileReason("business-analyst", "cat ledger-append.md > project_profile/hypothesis_ledger.jsonl"), "读他文件覆盖账本拦");
  // R3：scribe 不再全放行——直追账本同样拦；档案维护仍放行
  assert.ok(bashProjectProfileReason("project-scribe", "echo '{}' >> project_profile/hypothesis_ledger.jsonl"), "scribe 直追账本拦");
  assert.equal(bashProjectProfileReason("project-scribe", "echo '# 名片更新' >> project_profile/project_brief.md"), undefined, "scribe 档案维护放行");
  // 受控入口真实调用放行（命令含 project_profile 路径参数也放行）
  assert.equal(bashProjectProfileReason("business-analyst", "node scripts/ledger-append.mjs --project-root . --entry '{}'"), undefined, "受控入口经 bash 放行");
  assert.equal(bashProjectProfileReason("project-scribe", "node scripts/ledger-append.mjs --project-root . --entry '{}'"), undefined, "scribe 经受控入口放行");
  // 真实调用但同命令另带账本直追 → 拦
  assert.ok(bashProjectProfileReason("business-analyst", "node scripts/ledger-append.mjs --project-root . --entry '{}' && echo x >> project_profile/hypothesis_ledger.jsonl"), "调用+直追混合拦");
});

test("A5：合法追加不受损（schema 合规条目正常落盘）", () => {
  const dir = mk();
  const r = appendLedgerEntry(dir, entryOk({ type: "验证", evidence_refs: ["e1"], msg_id: "H-SUSP1-001" }));
  assert.equal(r.ok, true);
  assert.ok(readFileSync(join(dir, LEDGER), "utf-8").includes("H-SUSP1-001"));
  rmSync(dir, { recursive: true, force: true });
});

test("A5：CLI 端到端——追加/幂等/异内容拒绝", () => {
  const dir = mk();
  const cli = (entry) => spawnSync(process.execPath, ["scripts/ledger-append.mjs", "--project-root", dir, "--entry", JSON.stringify(entry)], { encoding: "utf-8" });
  const r1 = cli(entryOk());
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = cli(entryOk());
  assert.equal(r2.status, 0);
  assert.ok(JSON.parse(r2.stdout).reused === true, "CLI 幂等回报");
  const r3 = cli(entryOk({ claim: "异内容" }));
  assert.equal(r3.status, 1, "异内容拒绝退出非零");
  rmSync(dir, { recursive: true, force: true });
});