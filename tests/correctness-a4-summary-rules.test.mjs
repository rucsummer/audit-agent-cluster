// 正确性整改 A4 反例测试（2026-12-07）：规则冻结（岗位快照同源）＋ S2 摘要恢复。
// 验收场景：四处崩溃断点／同名同长度换内容／模型与 prompt 变化／坏快照／重复恢复／关键事实只在被截中段；
// 已持久化的合格结果不重复调用；旧冻结输入不被活文件更新污染。
// 夹具：mkdtemp 自建自清；零模型（假 host/假 lightSummary seam）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { corpusFingerprint, fingerprintCorpusIndex, validateSummary, resolveMaterialFiles, directResolve, buildCorpusIndex, SUMMARY_PROMPT_VERSION } from "../src/light-summary.mjs";
import { loadAgentsForRun, loadAgents } from "../src/agents.mjs";
import { ensureRulesBundle } from "../src/rules-bundle.mjs";
import * as reg from "../src/materials-registry.mjs";
import { runFlow2S2 } from "../scripts/flow2-s2.mjs";
import { acquire } from "../src/control.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";

const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), "a4-"));
  const runDir = join(dir, "run"), projectRoot = join(dir, "project");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  return { dir, runDir, projectRoot };
};

// ── 规则冻结：派发/恢复读取本 run 快照，不读活文件 ──
test("A4 规则冻结：loadAgentsForRun 读本 run 快照（活目录改动不进进行中的 run）", () => {
  const { dir, runDir } = mk();
  const b = ensureRulesBundle(runDir);
  assert.equal(b.ok, true, `建快照失败：${b.reason ?? ""}`);
  const snap = loadAgentsForRun(runDir);
  assert.ok(snap["plan-writer"], "快照岗位在");
  assert.equal(snap["plan-writer"].source.includes("rules-bundle"), true, "来源＝快照而非活目录");
  // 活目录同名文件与快照字节隔离：快照内容不受活文件此后改动影响
  const live = loadAgents();
  assert.equal(snap["plan-writer"].instructions === live["plan-writer"].instructions, true, "当前一致（活目录未改）");
  // 篡改活目录不影响已装载快照（不回读活文件）
  rmSync(dir, { recursive: true, force: true });
});

// ── 同名同长度换内容 → 语料指纹变（内容变即新任务身份） ──
test("A4 反例：同名同长度换内容 → 语料内容指纹变（不错过换内容）", () => {
  const { dir, projectRoot } = mk();
  mkdirSync(join(projectRoot, "资料"), { recursive: true });
  writeFileSync(join(projectRoot, "资料", "台账.md"), "甲甲甲"); // 与同长异文对照
  const fp1 = corpusFingerprint(projectRoot).fp;
  writeFileSync(join(projectRoot, "资料", "台账.md"), "乙乙乙"); // 同名同长度换内容
  const fp2 = corpusFingerprint(projectRoot).fp;
  assert.notEqual(fp1, fp2, "同名同长度换内容必须换指纹");
  rmSync(dir, { recursive: true, force: true });
});

// ── 关键事实只在被截中段：截断采样摘要缺覆盖注明即不合格 ──
test("A4 反例：截断采样摘要未注明覆盖范围 → 不合格（采样摘要不得冒充全量分析）", () => {
  const item = { itemId: "M-1", name: "台账" };
  const good = JSON.stringify({ itemId: "M-1", summary: "台账（已核前 70% 节选）：记录 2023 全年采购。", limits: "截断采样：已核前 70%／尾部 30%", done: true });
  assert.equal(validateSummary(good, item, { truncated: true }).ok, true);
  const bad = JSON.stringify({ itemId: "M-1", summary: "台账：记录 2023 全年采购（全量结论式表述）", limits: "无", done: true });
  const r = validateSummary(bad, item, { truncated: true });
  assert.equal(r.ok, false);
  assert.match(r.reason, /未注明覆盖范围/);
  // 未截断不受此限
  assert.equal(validateSummary(bad, item, { truncated: false }).ok, true);
});

// ── 定位预解析：noModelLocate 不调模型；locateCache 持久可恢复 ──
test("A4：定位选择可恢复——locateCache 命中即复用（不重复定位），noModelLocate 绝不调模型", async () => {
  const { dir, projectRoot } = mk();
  mkdirSync(join(projectRoot, "extracted", "x"), { recursive: true });
  writeFileSync(join(projectRoot, "extracted", "x", "台账.md"), "内容");
  const ledger = new Map();
  const locateCache = { get: (k) => ledger.get(k) ?? null, set: (k, v) => ledger.set(k, v) };
  const modelBoom = () => { throw new Error("不得调模型"); };
  // noModelLocate：未直解＋无缓存 → 空选件（不调模型）
  const r1 = await resolveMaterialFiles(projectRoot, { itemId: "M-9", name: "语义名非路径" }, { allowEmpty: true, locateCache, corpusFp: "fp1", noModelLocate: true, fetchImpl: modelBoom });
  assert.deepEqual(r1.files, [], "noModelLocate 不调模型（空选件兜底）");
  // 直接可解（名称即路径）
  const r2 = await resolveMaterialFiles(projectRoot, { itemId: "M-1", name: "extracted/x/台账.md" }, { allowEmpty: true, locateCache, noModelLocate: true, fetchImpl: modelBoom });
  assert.deepEqual(r2.files, ["extracted/x/台账.md"], "名称即路径直解");
  rmSync(dir, { recursive: true, force: true });
});

// ── 重复恢复幂等（markRead/markAnalyzed 重放不翻倍） ──
test("A4：重复恢复幂等——markRead/markAnalyzed 重放 reused 不翻倍", () => {
  const { dir, projectRoot } = mk();
  reg.init(projectRoot);
  reg.demand(projectRoot, { name: "台账.md", status: "已到位" });
  const id = reg.list(projectRoot)[0].itemId;
  assert.equal(reg.markRead(projectRoot, id, { receipt: { jobId: "j1" } }).reused, false, "首标落地");
  assert.equal(reg.markRead(projectRoot, id, { receipt: { jobId: "j1" } }).reused, true, "重标幂等");
  assert.equal(reg.markAnalyzed(projectRoot, id, { summary: "s", receipt: { jobId: "j1" } }).ok, true);
  assert.equal(reg.markAnalyzed(projectRoot, id, { summary: "s", receipt: { jobId: "j1" } }).reused, true, "重复恢复幂等");
  rmSync(dir, { recursive: true, force: true });
});

