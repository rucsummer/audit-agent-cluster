// C04 可信人工授权测试（方案 §3.4）：伪造 human 对象/跨动作/旧 hash/已撤销/testOnly 进生产全部拒收；
// 无可信通道报 HUMAN_CHANNEL_UNAVAILABLE，不退回默认批准；账本损坏 fail-closed。
// 夹具自建自清于 tests/_artifacts/cluster2-v3/c04/human-auth/。不读取、不靠近任何真实密钥或凭据。
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  openTrustedHumanChannel, recordTrustedDecision, requireTrustedDecision, revokeTrustedDecision,
  hashAuthorizationTarget, HUMAN_LEDGER_FILE,
} from "../src/human-authorization.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "cluster2-v3", "c04", "human-auth");
const sha = (s) => createHash("sha256").update(String(s)).digest("hex");
const throwCode = (fn) => { try { fn(); return null; } catch (e) { return e.code ?? String(e.message); } };

let n = 0;
function freshRun({ synthetic = true } = {}) {
  const runDir = join(BASE, `case-${++n}`);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  if (synthetic) writeFileSync(join(runDir, ".synthetic-run"), JSON.stringify({ kind: "synthetic", note: "C04 测试夹具" }));
  return runDir;
}

const testChannel = (actor = "测试员甲") => openTrustedHumanChannel({ mode: "test", actor });
const record = (runDir, over = {}) => recordTrustedDecision({
  runDir, action: "publish-report", target: "report:R1", proposalHash: sha("proposal-v1"),
  decision: "approved", humanContext: testChannel().context({ evidence: "C04 测试批条" }), ...over,
});
const requireOf = (runDir, decisionId, over = {}) => requireTrustedDecision({
  runDir, authorizationRef: { decisionId }, action: "publish-report",
  targetHash: hashAuthorizationTarget("report:R1"), proposalHash: sha("proposal-v1"), ...over,
});

test("合成通道：记录→查询闭环；决定内容可回读", () => {
  const runDir = freshRun();
  const rec = record(runDir);
  assert.equal(rec.ok, true);
  assert.ok(rec.decisionId.startsWith("DEC-"));
  const r = requireOf(runDir, rec.decisionId);
  assert.equal(r.ok, true);
  assert.equal(r.decision.actor, "测试员甲");
  assert.equal(r.decision.channel, "human");
  assert.equal(r.decision.testOnly, true);
});
test("伪造 human 对象拒收（裸对象/JSON 克隆/空值）", () => {
  const runDir = freshRun();
  const base = { runDir, action: "a", target: "t", proposalHash: sha("p"), decision: "approved" };
  assert.equal(throwCode(() => recordTrustedDecision({ ...base, humanContext: { channel: "human", actor: "假冒者" } })), "HUMAN_CONTEXT_UNTRUSTED");
  const real = testChannel().context({});
  assert.equal(throwCode(() => recordTrustedDecision({ ...base, humanContext: JSON.parse(JSON.stringify(real)) })), "HUMAN_CONTEXT_UNTRUSTED", "JSON 往返丢标记=伪造");
  assert.equal(throwCode(() => recordTrustedDecision({ ...base, humanContext: null })), "HUMAN_CONTEXT_UNTRUSTED");
  assert.equal(throwCode(() => recordTrustedDecision({ ...base, humanContext: undefined })), "HUMAN_CONTEXT_UNTRUSTED");
});

test("无可信通道：报 HUMAN_CHANNEL_UNAVAILABLE，不退回默认批准", () => {
  const saved = process.env.AUDIT2_HUMAN_CHANNEL;
  delete process.env.AUDIT2_HUMAN_CHANNEL;
  try {
    assert.equal(throwCode(() => openTrustedHumanChannel({ mode: "local-cli", actor: "x" })), "HUMAN_CHANNEL_UNAVAILABLE");
    const runDir = freshRun({ synthetic: false });
    const r = requireOf(runDir, "DEC-不存在");
    assert.equal(r.ok, false, "无记录不默认批准");
    assert.equal(r.code, "AUTHORIZATION_NOT_FOUND");
  } finally {
    if (saved === undefined) delete process.env.AUDIT2_HUMAN_CHANNEL; else process.env.AUDIT2_HUMAN_CHANNEL = saved;
  }
});

test("跨动作决定拒收", () => {
  const runDir = freshRun();
  const rec = record(runDir);
  const r = requireOf(runDir, rec.decisionId, { action: "modify-facts" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "ACTION_MISMATCH");
});

test("旧 hash 授权拒收（proposalHash/targetHash 双向绑定）", () => {
  const runDir = freshRun();
  const rec = record(runDir);
  const stale = requireOf(runDir, rec.decisionId, { proposalHash: sha("proposal-v2") });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "PROPOSAL_HASH_MISMATCH");
  const wrongTarget = requireOf(runDir, rec.decisionId, { targetHash: hashAuthorizationTarget("report:R2") });
  assert.equal(wrongTarget.ok, false);
  assert.equal(wrongTarget.code, "TARGET_MISMATCH");
});

test("已撤销决定拒收", () => {
  const runDir = freshRun();
  const rec = record(runDir);
  const rv = revokeTrustedDecision({ runDir, decisionId: rec.decisionId, humanContext: testChannel().context({}), reason: "人撤回" });
  assert.equal(rv.ok, true);
  const r = requireOf(runDir, rec.decisionId);
  assert.equal(r.ok, false);
  assert.equal(r.code, "AUTHORIZATION_REVOKED");
});

test("decision=rejected 不算批准", () => {
  const runDir = freshRun();
  const rec = record(runDir, { decision: "rejected" });
  const r = requireOf(runDir, rec.decisionId);
  assert.equal(r.ok, false);
  assert.equal(r.code, "DECISION_NOT_APPROVED");
});

test("authorizationRef 形状：自带 approved 字段/缺 decisionId 一律拒", () => {
  const runDir = freshRun();
  const rec = record(runDir);
  for (const ref of [{ approved: true }, { decisionId: rec.decisionId, approved: true }, {}, { decisionId: 7 }]) {
    const r = requireOf(runDir, undefined, { authorizationRef: ref });
    assert.equal(r.ok, false, JSON.stringify(ref));
    assert.equal(r.code, "INVALID_REF", JSON.stringify(ref));
  }
});

test("合成模式 testOnly 决定不得进生产（记录时拒 + 账本搬运后查询仍拒）", () => {
  // 记录时拒：test 通道写给非合成 run
  const prod = freshRun({ synthetic: false });
  assert.equal(throwCode(() => record(prod)), "TEST_ONLY_IN_PRODUCTION");
  // 账本搬运：把合成 run 的账本拷进生产 run（模拟越界复制），查询仍拒
  const syn = freshRun({ synthetic: true });
  const rec = record(syn);
  const prod2 = freshRun({ synthetic: false });
  copyFileSync(join(syn, HUMAN_LEDGER_FILE), join(prod2, HUMAN_LEDGER_FILE));
  const r = requireOf(prod2, rec.decisionId);
  assert.equal(r.ok, false);
  assert.equal(r.code, "TEST_ONLY_IN_PRODUCTION");
});

test("生产通道（操作员终端显式声明）记录与查询闭环", () => {
  const saved = process.env.AUDIT2_HUMAN_CHANNEL;
  process.env.AUDIT2_HUMAN_CHANNEL = "local-cli";
  try {
    const ch = openTrustedHumanChannel({ mode: "local-cli", actor: "操作员" });
    const runDir = freshRun({ synthetic: false });
    const rec = recordTrustedDecision({
      runDir, action: "publish-report", target: "report:R1", proposalHash: sha("proposal-v1"),
      decision: "approved", humanContext: ch.context({ evidence: "操作员终端录入" }),
    });
    assert.equal(rec.ok, true);
    const line = JSON.parse(readFileSync(join(runDir, HUMAN_LEDGER_FILE), "utf-8").trim());
    assert.equal(line.testOnly, false, "生产决定不带 testOnly");
    assert.equal(requireOf(runDir, rec.decisionId).ok, true);
  } finally {
    if (saved === undefined) delete process.env.AUDIT2_HUMAN_CHANNEL; else process.env.AUDIT2_HUMAN_CHANNEL = saved;
  }
});

test("账本损坏/被篡改 fail-closed", () => {
  const runDir = freshRun();
  const rec = record(runDir);
  // 追加垃圾行
  appendFileSync(join(runDir, HUMAN_LEDGER_FILE), "garbage{{{\n");
  assert.equal(requireOf(runDir, rec.decisionId).code, "LEDGER_CORRUPT");
  assert.equal(throwCode(() => record(runDir)), "LEDGER_CORRUPT", "损坏账本拒绝继续追加");
  // 篡改既有记录字段（哈希链应识破）
  const runDir2 = freshRun();
  const rec2 = record(runDir2);
  const file = join(runDir2, HUMAN_LEDGER_FILE);
  const tampered = JSON.parse(readFileSync(file, "utf-8").trim());
  tampered.decision = "approved"; tampered.actor = "冒充者";
  writeFileSync(file, JSON.stringify(tampered) + "\n");
  assert.equal(requireOf(runDir2, rec2.decisionId).code, "LEDGER_CORRUPT");
});
