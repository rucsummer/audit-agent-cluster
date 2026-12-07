// pi-ctl amend（B4-① 账+快照原子改判）回归：改判落账 supersede 留痕、快照同步、幂等、机读闸拒不合格改判
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCtl } from "../scripts/pi-ctl.mjs";
import { acquire } from "../src/control.mjs";
import { appendCheck, readChecks } from "../scripts/flow2-s3.mjs";

const mk = () => {
  const t = mkdtempSync(join(tmpdir(), "pictl-amend-"));
  const root = join(t, "proj"); mkdirSync(join(root, "project_profile"), { recursive: true });
  const runDir = join(t, "run"); mkdirSync(runDir, { recursive: true });
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  appendCheck(runDir, { programId: "P01", checkId: "P01-C1", subject: "保证金核对", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描事实", evidence: [{ file: "e.xlsx" }], at: new Date().toISOString(), jobId: "j1" });
  mkdirSync(join(runDir, "flow2-s3-snaps"), { recursive: true });
  writeFileSync(join(runDir, "flow2-s3-snaps", "exec-P01-U1.json"), `lane 叙述\n${JSON.stringify({ checks: [{ checkId: "P01-C1", conclusion: "confirmed", logic: "l" }], done: true })}`, "utf-8");
  return { t, root, runDir };
};
const amendArgs = (rd, root, extra = []) => ["amend", "--run-dir", rd, "--project-root", root, "--caller", "pi-main", "--check-id", "P01-C1", ...extra];

test("amend：账+快照原子改判 + 幂等", async () => {
  const { t, root, runDir } = mk();
  try {
    const r = JSON.parse(await runCtl(amendArgs(runDir, root, ["--to", "suspect", "--reason", "证据链不齐，降为疑点留痕"])));
    assert.equal(r.from, "confirmed"); assert.equal(r.to, "suspect");
    assert.ok(r.snapshot.endsWith("exec-P01-U1.json"));
    const rec = readChecks(runDir).get("P01|P01-C1");
    assert.equal(rec.conclusion, "suspect");
    assert.match(rec.note, /amend 人工改判 confirmed→suspect/);
    assert.equal(rec.supersedes.conclusion, "confirmed");
    const snap = JSON.parse(readFileSync(join(runDir, "flow2-s3-snaps", "exec-P01-U1.json"), "utf-8").trim().split("\n").pop());
    assert.equal(snap.checks[0].conclusion, "suspect");
    assert.match(snap.checks[0].logic, /amend 人工改判→suspect/);
    assert.ok(existsSync(join(runDir, "flow2-s3-snaps", "exec-P01-U1.json.bak-amend"))); // 改前备份
    assert.ok(existsSync(join(root, "analysis", "疑点清单.xlsx"))); // 人读件随写
    const r2 = JSON.parse(await runCtl(amendArgs(runDir, root, ["--to", "suspect", "--reason", "再点一次"])));
    assert.equal(r2.reused, true); // 同结论幂等
  } finally { rmSync(t, { recursive: true, force: true }); }
});

test("amend：改判后过不了机读闸即拒（fail-closed），缺参拒", async () => {
  const { t, root, runDir } = mk();
  try {
    await runCtl(amendArgs(runDir, root, ["--to", "suspect", "--reason", "先降为疑点"])); // 先降 suspect（confirmed→confirmed 是幂等重放，测不到闸）
    await assert.rejects(() => runCtl(amendArgs(runDir, root, ["--to", "confirmed", "--reason", "升级为证实"])), /过不了机读闸/); // 升回 confirmed 缺 trail/detailTables → 拒
    await assert.rejects(() => runCtl(amendArgs(runDir, root, ["--to", "insufficient", "--reason", "x"])), /--gap/);
    await assert.rejects(() => runCtl(amendArgs(runDir, root, ["--to", "suspect"])), /--reason/);
    await assert.rejects(() => runCtl(["amend", "--run-dir", runDir, "--project-root", root, "--caller", "pi-main", "--check-id", "P01-C9", "--to", "suspect", "--reason", "x"]), /账内无/);
  } finally { rmSync(t, { recursive: true, force: true }); }
});
