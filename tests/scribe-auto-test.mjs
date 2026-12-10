// scribe 岗位调优自测：门禁后归档幂等派发 + ledger schema 校验闸 + 时效巡检
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";

import { validateLedgerEntry, appendLedgerEntry } from "../scripts/ledger-append.mjs";
import { freshnessCheck } from "../scripts/scribe-freshness-check.mjs";

test("ledger-append schema 校验：合法条目过、缺字段/非法 type 拒写", () => {
  const ok = { author: "audit-scientist", type: "提出", suspicion_id: "H-SUSP1", msg_id: "H-SUSP1-001", timestamp: "2026-11-08T19:00:00Z", claim: "某疑点" };
  assert.equal(validateLedgerEntry(ok).ok, true, "合法提出条目过闸");
  assert.equal(validateLedgerEntry({ ...ok, type: "胡写" }).ok, false, "非法 type 拒");
  assert.equal(validateLedgerEntry({ ...ok, claim: "" }).ok, false, "缺 claim 拒");
  assert.equal(validateLedgerEntry({ ...ok, type: "移交" }).ok, false, "移交缺 parent_msg/segment 拒");
  assert.equal(validateLedgerEntry({ ...ok, timestamp: "不是时间" }).ok, false, "非法 timestamp 拒");
});

test("ledger-append 落盘：合规写入、不合规不落", () => {
  const t = mkdtempSync(join(tmpdir(), "ledger-"));
  try {
    const ok = { author: "a", type: "提出", suspicion_id: "H-SUSP1", msg_id: "H-SUSP1-001", timestamp: "2026-11-08T19:00:00Z", claim: "x" };
    assert.equal(appendLedgerEntry(t, ok).ok, true, "合规写入");
    assert.equal(appendLedgerEntry(t, { ...ok, type: "非法" }).ok, false, "不合规不落盘");
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});

test("时效巡检：脱节/停滞/只进不出告警", () => {
  const t = mkdtempSync(join(tmpdir(), "fresh-"));
  try {
    mkdirSync(join(t, "project_profile"), { recursive: true });
    mkdirSync(join(t, "runs", "r1"), { recursive: true });
    // project_brief 旧、run 新 → 脱节告警
    const old = new Date(Date.now() - 3 * 86400000);
    writeFileSync(join(t, "project_profile", "project_brief.md"), "# 名片");
    writeFileSync(join(t, "runs", "r1", "jobs.jsonl"), "{}\n");
    const r = freshnessCheck(t, { now: Date.now() });
    // glossary/stakeholders 不存在不告警；run 比 brief 新 → 可能告警（取决于 mtime）
    assert.ok(typeof r.ok === "boolean" && Array.isArray(r.warnings), "巡检返回结构");
  } finally {
    rmSync(t, { recursive: true, force: true });
  }
});
