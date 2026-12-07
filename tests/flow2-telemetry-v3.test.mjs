// C10 完整计量（方案 §14）：recordTelemetry/summarizeTelemetry 六维分账 + 事件去重 + 缓存键 + 并发登记 + 降档判定式。
// 夹具自建自清于 tests/_artifacts/cluster2-v3/c10/。零模型、零计费：费用未知一律 null+原因，不估算。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  recordTelemetry, readTelemetryLog, summarizeTelemetry, TELEMETRY_KINDS,
  parseCacheKey, assertParseCacheable, checkConcurrencyPlan, registerModelDowngrade,
} from "../src/flow2-telemetry.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const BASE = join(HERE, "_artifacts", "cluster2-v3", "c10");
let n = 0;
const freshDir = () => {
  const d = join(BASE, `t-${++n}`);
  rmSync(d, { recursive: true, force: true });
  mkdirSync(d, { recursive: true });
  return d;
};

const ev = (over = {}) => ({
  eventId: "e1", projectId: "p1", runId: "r1", jobId: null, attemptId: null,
  kind: "model", start: 1000, end: 1600,
  usage: { input: 100, output: 50, reasoning: 10 }, cost: null, ...over,
});

test("合成三轮模型+一次工具+一次人工等待：六维分账，三轮全计（不只看最后 assistant 回复）", () => {
  const s = summarizeTelemetry([
    ev({ eventId: "m1", usage: { input: 100, output: 40, reasoning: 5 }, start: 0, end: 100 }),
    ev({ eventId: "m2", usage: { input: 200, output: 60, reasoning: 0 }, start: 100, end: 300 }),
    ev({ eventId: "m3", usage: { input: 50, output: 20 }, start: 300, end: 350 }),
    ev({ eventId: "t1", kind: "tool", usage: null, start: 1000, end: 1400 }),
    ev({ eventId: "h1", kind: "human_review", usage: null, start: 5000, end: 8000 }),
  ]);
  assert.equal(s.kinds.model.count, 3, "三轮模型全计入账，不只看最后一轮");
  assert.deepEqual(s.kinds.model.usage, { input: 350, output: 120, reasoning: 5 });
  assert.equal(s.kinds.model.durationMs, 350); // 100+200+50
  assert.equal(s.kinds.tool.count, 1);
  assert.equal(s.kinds.tool.durationMs, 400);
  assert.equal(s.kinds.human_review.count, 1);
  assert.equal(s.kinds.human_review.durationMs, 3000);
  assert.equal(s.kinds.office.count, 0, "六维全初始化，消费方不判 undefined");
  assert.equal(s.totals.events, 5);
  assert.equal(s.totals.tokens.input, 350);
  assert.equal(s.totals.tokens.output, 120);
  assert.equal(s.totals.tokens.reasoning, 5);
  assert.equal(s.totals.durationMs, 3750); // 350+400+3000
});

test("重复上报不翻倍：record 层幂等 + summarize 层去重双保险", () => {
  const d = freshDir();
  const r1 = recordTelemetry(ev({ eventId: "m1" }), { runDir: d });
  assert.equal(r1.ok, true);
  assert.equal(r1.deduped, false);
  const r2 = recordTelemetry(ev({ eventId: "m1" }), { runDir: d });
  assert.equal(r2.deduped, true, "同 eventId 重复上报：不再落账");
  assert.equal(readTelemetryLog(d).length, 1, "账里只有一行");
  // summarize 对含重复 eventId 的输入（异源合并/重放场景）同样去重
  const s = summarizeTelemetry([ev({ eventId: "x" }), ev({ eventId: "x" }), ev({ eventId: "y" })]);
  assert.equal(s.totals.events, 2, "重复事件只计一次");
  assert.equal(s.totals.duplicated, 1, "被去重丢弃数入账可查");
  assert.equal(s.totals.tokens.input, 200, "token 不随重复翻倍");
});

test("token 差分≠费用与工具耗时：usage 只聚合 model 维；费用未知 cost=null+原因", () => {
  const s = summarizeTelemetry([
    ev({ eventId: "m1" }),
    ev({ eventId: "t1", kind: "tool", usage: { input: 999, output: 1 }, start: 0, end: 10 }),
  ]);
  assert.equal(s.totals.tokens.input, 100, "tool 维误带的 usage 不进 token 聚合");
  assert.equal(s.kinds.tool.durationMs, 10, "工具耗时是独立维度，不从 token 推");
  assert.equal(s.kinds.model.costUsd, null, "未接计费模型：费用未知不估算");
  assert.match(s.kinds.model.costNote, /费用未知|未接计费模型/);
  assert.equal(s.totals.costUsd, null);
  assert.match(s.totals.costNote, /费用未知|未接计费模型/);
});

test("已知费用如实加总；任一事件费用未知则该维费用=null（不半猜半算）", () => {
  const s = summarizeTelemetry([
    ev({ eventId: "m1", cost: { usd: 0.01 } }),
    ev({ eventId: "m2", cost: { usd: 0.02 } }),
    ev({ eventId: "t1", kind: "tool", usage: null, start: 0, end: 5, cost: null }),
  ]);
  assert.equal(s.kinds.model.costUsd, 0.03, "全维度费用齐备才出和");
  assert.equal(s.kinds.tool.costUsd, null, "工具维费用未知：null 不填零");
  assert.equal(s.totals.costUsd, null, "任一维费用未知 → 总费用未知");
});

test("参数校验：缺 eventId / 未知 kind / 时间倒置一律拒", () => {
  assert.throws(() => recordTelemetry(ev({ eventId: "" })), (e) => e.code === "TELEMETRY_EVENT_INVALID");
  assert.throws(() => recordTelemetry(ev({ kind: "magic" })), (e) => e.code === "TELEMETRY_KIND_UNKNOWN");
  assert.throws(() => recordTelemetry(ev({ start: 100, end: 50 })), (e) => e.code === "TELEMETRY_TIME_INVALID");
  assert.throws(() => recordTelemetry(ev({ start: null })), (e) => e.code === "TELEMETRY_TIME_INVALID");
});

test("预算/计量跨重启保留：落账后仅从盘重读，汇总一致（等价持久账）", () => {
  const d = freshDir();
  recordTelemetry(ev({ eventId: "a" }), { runDir: d });
  recordTelemetry(ev({ eventId: "b", kind: "tool", usage: null, start: 0, end: 5 }), { runDir: d });
  assert.equal(existsSync(join(d, "flow2-telemetry.jsonl")), true, "持久账文件真实存在");
  // 模拟重启：不持有任何内存态，只从盘读
  const s = summarizeTelemetry(readTelemetryLog(d));
  assert.equal(s.totals.events, 2);
  assert.equal(s.kinds.model.count, 1);
  assert.equal(s.kinds.tool.count, 1);
});

test("重试事件单独入账，不覆盖被重试的原事件（持续失败停可恢复状态，不缩排期不删记录）", () => {
  const s = summarizeTelemetry([
    ev({ eventId: "t1", kind: "tool", usage: null, start: 0, end: 10 }),
    ev({ eventId: "t1-retry-1", kind: "retry", usage: null, start: 20, end: 30, jobId: "j1", attemptId: 2 }),
  ]);
  assert.equal(s.kinds.tool.count, 1);
  assert.equal(s.kinds.retry.count, 1);
  assert.equal(s.totals.events, 2, "原事件与重试事件都保留在账");
});

test("并发登记五维配置面：只登记不强制；增加并发缺唯一写者/不同输出路径确认即记 violation", () => {
  const limits = { model: 4, dbWriter: 1, cpu: 8, jupyter: 2, office: 1 };
  const r0 = checkConcurrencyPlan({ limits, changes: [] });
  assert.equal(r0.ok, true);
  assert.deepEqual(Object.keys(r0.limits).sort(), ["cpu", "dbWriter", "jupyter", "model", "office"]);
  // 增加并发：两项确认缺一即 violation（office 多开：写者唯一性+输出路径区分是前置）
  const r1 = checkConcurrencyPlan({ limits, changes: [{ dimension: "office", from: 1, to: 2, singleWriterConfirmed: false, distinctOutputPaths: true }] });
  assert.equal(r1.ok, false);
  assert.match(r1.violations[0], /唯一写者/);
  const r2 = checkConcurrencyPlan({ limits, changes: [{ dimension: "dbWriter", from: 1, to: 2, singleWriterConfirmed: true, distinctOutputPaths: false }] });
  assert.equal(r2.ok, false);
  assert.match(r2.violations[0], /输出路径/);
  // 两项齐备 → 登记通过
  const r3 = checkConcurrencyPlan({ limits, changes: [{ dimension: "office", from: 1, to: 2, singleWriterConfirmed: true, distinctOutputPaths: true }] });
  assert.equal(r3.ok, true);
  // 降低并发不需确认
  const r4 = checkConcurrencyPlan({ limits, changes: [{ dimension: "model", from: 4, to: 2 }] });
  assert.equal(r4.ok, true);
  // 维度外 → violation
  const r5 = checkConcurrencyPlan({ limits, changes: [{ dimension: "gpu", from: 1, to: 2, singleWriterConfirmed: true, distinctOutputPaths: true }] });
  assert.equal(r5.ok, false);
  assert.match(r5.violations[0], /未知维度/);
});

test("解析缓存键含内容 hash+方法/规则版本+期间+口径：四件缺一即拒；批准/判断类禁入缓存", () => {
  const base = { contentHash: "abc123", methodVersion: "extract-v3", period: "2023FY", caliber: "含税口径" };
  const k1 = parseCacheKey(base);
  assert.equal(k1, parseCacheKey({ ...base }), "同四件键稳定（相同资料版本只解析一次的前提）");
  assert.notEqual(parseCacheKey({ ...base, contentHash: "def456" }), k1, "内容变 → 键变");
  assert.notEqual(parseCacheKey({ ...base, methodVersion: "extract-v4" }), k1, "方法版本变 → 键变");
  assert.notEqual(parseCacheKey({ ...base, period: "2024FY" }), k1, "期间变 → 键变");
  assert.notEqual(parseCacheKey({ ...base, caliber: "不含税口径" }), k1, "口径变 → 键变");
  assert.throws(() => parseCacheKey({ contentHash: "abc" }), (e) => e.code === "PARSE_CACHE_KEY_INCOMPLETE");
  // 专业复核独立回源、不缓存旧批准或旧判断：approval/judgment 类值禁入解析缓存
  assert.throws(() => assertParseCacheable({ valueKind: "approval" }), (e) => e.code === "CACHE_FORBIDDEN_KIND");
  assert.throws(() => assertParseCacheable({ valueKind: "judgment" }), (e) => e.code === "CACHE_FORBIDDEN_KIND");
  assert.equal(assertParseCacheable({ valueKind: "extraction" }).ok, true);
  assert.equal(assertParseCacheable({ valueKind: "parse" }).ok, true);
});

test("模型降档只在同题质量不退步后采用（登记判定式，不执行降档）", () => {
  const adopt = registerModelDowngrade({ from: "qwen-max", to: "qwen3-lite", task: "P001-U1", qualityBaseline: { score: 0.9 }, qualityAfter: { score: 0.9 } });
  assert.equal(adopt.verdict, "adopt");
  const rej = registerModelDowngrade({ from: "qwen-max", to: "qwen3-lite", task: "P001-U1", qualityBaseline: { score: 0.9 }, qualityAfter: { score: 0.7 } });
  assert.equal(rej.verdict, "reject");
  assert.match(rej.reason, /质量退步/);
  assert.throws(() => registerModelDowngrade({ from: "a", to: "b", task: "t", qualityBaseline: null, qualityAfter: { score: 1 } }), (e) => e.code === "DOWNGRADE_EVIDENCE_INCOMPLETE", "缺同题前后对照数据即拒登记");
});
