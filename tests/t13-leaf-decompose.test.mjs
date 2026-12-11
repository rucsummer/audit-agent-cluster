// T13 叶子写手动态拆合回归（feat/t13-leaf-decompose，2026-12-09）：
// 钉住：①超密分流阈值（单元≥4）②map 扇出并发 capped＋barrier（ALL map 完成才 reduce）
// ③reduce 出口契约与单遍同判据（真 t13SectionMisses）④map 失败不合并（GATE）
// ⑤伪批条目形状可入 t13Jobs 复用回修环 ⑥普通程序不受影响。
// 假 host 零模型驱动；运行：node --test tests/t13-leaf-decompose.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DENSE_UNIT_THRESHOLD, LEAF_FRAGMENT_MAX_CHARS, isDenseProgram, partitionDensePrograms,
  leafDraftAbs, t13LeafMapPrompt, t13LeafReducePrompt, runT13LeafPool,
} from "../src/t13-leaf-decompose.mjs";
import { t13SectionMisses } from "../scripts/flow2-s2.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const RULES = join(HERE, "..", "规则层");
const facts = { 被审计单位: "夹具有限公司", 审计范围: "测试范围", 审计期间: "2024 年度" };
const mkProgram = (id) => ({ id, 事项名称: `核对事项${id}`, 责任角色: "business-analyst", 前置依赖: [], 风险依据: "夹具依据" });
const mkUnits = (pid, n) => Array.from({ length: n }, (_, k) => ({ unitId: `${pid}-U${k + 1}`, programId: pid, 单元任务: `任务${k + 1}`, 单元内容: `内容${k + 1}`, 验收口径: "全量逐条有结论与依据" }));
const sectionOf = (p) => `### ${p.id} ${p.事项名称}\n\n- 风险权重：核心\n- 核查思路：按方向核对台账与原始记录一致性。\n- 验收口径：全量逐条有核对结论与依据，覆盖无空，异常单列。\n`;

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "t13-leaf-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runDir = join(root, "run");
  mkdirSync(join(runDir, "中间稿", "附表-T13"), { recursive: true });
  return { root, runDir };
}

test("分流阈值：单元≥4 超密走叶子管线，3 单元保持单遍", () => {
  assert.equal(DENSE_UNIT_THRESHOLD, 4);
  assert.equal(isDenseProgram(mkUnits("P1", 4)), true);
  assert.equal(isDenseProgram(mkUnits("P1", 3)), false);
  assert.equal(isDenseProgram(undefined), false);
  const programs = [mkProgram("P1"), mkProgram("P2"), mkProgram("P3")];
  const unitsOf = (pid) => (pid === "P1" ? mkUnits(pid, 4) : mkUnits(pid, 2));
  const { densePrograms, normalPrograms } = partitionDensePrograms(programs, unitsOf);
  assert.deepEqual(densePrograms.map((p) => p.id), ["P1"]);
  assert.deepEqual(normalPrograms.map((p) => p.id), ["P2", "P3"]);
});

test("map/reduce 派单契约：子题具体＋落盘路径唯一＋片段限长；reduce 只删不增＋逐要素预算", () => {
  const { runDir } = sandbox({ after: () => {} });
  const item = { program: mkProgram("P15"), units: mkUnits("P15", 4), sources: [] };
  const map = t13LeafMapPrompt({ facts, item, unit: item.units[0], runDir, rulesDir: RULES });
  assert.ok(map.includes("P15-U1"), "map 须点名唯一子题单元");
  assert.ok(map.includes(leafDraftAbs(runDir, "P15", "P15-U1")), "map 落盘路径唯一");
  assert.ok(map.includes(String(LEAF_FRAGMENT_MAX_CHARS)), "map 带片段限长");
  assert.ok(!map.includes("附表-T13/P15.md") && !map.includes("附表-T13\\P15.md"), "map 不碰最终节文件");
  const frags = item.units.map((u) => ({ unitId: u.unitId, abs: leafDraftAbs(runDir, "P15", u.unitId), text: `- 核查思路：${u.unitId} 方向核对。\n` }));
  const reduce = t13LeafReducePrompt({ facts, item, runDir, maxChars: 1800, maxLines: 40, rulesDir: RULES, fragments: frags });
  assert.ok(reduce.includes("只删减"), "reduce 只删不增");
  assert.ok(reduce.includes("风险依据 ≤150"), "reduce 逐要素预算");
  assert.ok(reduce.includes("### P15 核对事项P15"), "reduce 节头逐字基准");
  assert.ok(reduce.includes("P15-U1 方向核对"), "片段正文 inline 注入（write-only 岗无 read）");
  assert.ok(!reduce.includes("逐一 read"), "不得令 write-only 岗读盘");
  for (const u of item.units) assert.ok(reduce.includes(leafDraftAbs(runDir, "P15", u.unitId)), "reduce 列全片段出处");
});

test("叶子管线：map 扇出 capped→barrier→reduce；出口过真受理闸；伪批条目可入回修环", async (t) => {
  const { runDir } = sandbox(t);
  const item = { program: mkProgram("P15"), units: mkUnits("P15", 5), sources: [] };
  const calls = [];
  let active = 0, peak = 0;
  const dispatchJob = async (run, rd, spec) => {
    active++; peak = Math.max(peak, active);
    calls.push({ jobId: spec.jobId, phase: spec.jobId.includes(":map:") ? "map" : "reduce", at: calls.length });
    await new Promise((r) => setTimeout(r, 15));
    if (spec.jobId.includes(":map:")) {
      mkdirSync(dirname(spec.outputClaim), { recursive: true });
      writeFileSync(spec.outputClaim, `## ${spec.jobId.split(":map:")[1].split(":")[0]} 草稿\n\n- 核查思路：本单元方向核对。\n`, "utf-8");
    } else {
      writeFileSync(spec.outputClaim, sectionOf(item.program), "utf-8");
    }
    active--;
    return { reused: false };
  };
  const slots = { run: (fn) => fn() };
  const gateOf = (p, abs) => {
    const ms = t13SectionMisses(p, abs);
    if (ms.length) throw Object.assign(new Error(ms.join("；")), { code: "GATE" });
  };
  const entries = await runT13LeafPool({
    run: {}, runDir, denseItems: [item], facts, deps: {}, slots, dispatchJob, gateOf,
    maxChars: 1800, maxLines: 40, rulesDir: RULES,
  });
  assert.equal(calls.filter((c) => c.phase === "map").length, 5, "每单元一个 map 写手");
  assert.equal(calls.filter((c) => c.phase === "reduce").length, 1, "单程序单 reduce 写手");
  const lastMap = Math.max(...calls.filter((c) => c.phase === "map").map((c) => c.at));
  const firstReduce = Math.min(...calls.filter((c) => c.phase === "reduce").map((c) => c.at));
  assert.ok(lastMap < firstReduce, "barrier：ALL map 完成才 reduce");
  assert.ok(peak <= 4, `并发 capped≤4，实际峰值 ${peak}`);
  assert.equal(entries.length, 1);
  const e = entries[0];
  assert.deepEqual(e.pids ?? [e.pid], ["P15"]);
  assert.ok(e.jobId.includes(":reduce:"), "伪批条目挂 reduce jobId（批池复用零模型）");
  assert.doesNotThrow(() => e.gate(), "出口过真 t13SectionMisses 受理闸");
});

test("map 失败＝片段不齐不合并（GATE 停线，reduce 零派发）", async (t) => {
  const { runDir } = sandbox(t);
  const item = { program: mkProgram("P15"), units: mkUnits("P15", 4), sources: [] };
  let reduceCalls = 0;
  const dispatchJob = async (run, rd, spec) => {
    if (spec.jobId.includes(":reduce:")) { reduceCalls++; return { reused: false }; }
    if (spec.jobId.includes("U2")) throw new Error("夹具：写手失败");
    mkdirSync(dirname(spec.outputClaim), { recursive: true });
    writeFileSync(spec.outputClaim, "## 草稿\n", "utf-8");
    return { reused: false };
  };
  await assert.rejects(
    () => runT13LeafPool({ run: {}, runDir, denseItems: [item], facts, deps: {}, slots: { run: (fn) => fn() }, dispatchJob, gateOf: () => {}, maxChars: 1800, maxLines: 40, rulesDir: RULES }),
    (e) => e.code === "GATE" && /map 失败/.test(e.message),
  );
  assert.equal(reduceCalls, 0, "map 不齐不得进 reduce");
});

test("reduce 超长＝受理闸拦（回修环接管，闸判据不减）", async (t) => {
  const { runDir } = sandbox(t);
  const item = { program: mkProgram("P15"), units: mkUnits("P15", 4), sources: [] };
  const dispatchJob = async (run, rd, spec) => {
    mkdirSync(dirname(spec.outputClaim), { recursive: true });
    if (spec.jobId.includes(":map:")) writeFileSync(spec.outputClaim, "## 草稿\n", "utf-8");
    else writeFileSync(spec.outputClaim, sectionOf(item.program) + "散文膨胀。".repeat(400), "utf-8");
    return { reused: false };
  };
  const gateOf = (p, abs) => {
    const ms = t13SectionMisses(p, abs);
    if (ms.length) throw Object.assign(new Error(ms.join("；")), { code: "GATE" });
  };
  const entries = await runT13LeafPool({ run: {}, runDir, denseItems: [item], facts, deps: {}, slots: { run: (fn) => fn() }, dispatchJob, gateOf, maxChars: 1800, maxLines: 40, rulesDir: RULES });
  assert.throws(() => entries[0].gate(), /超长度预算/, "超长节被真受理闸拦，交定向回修环");
});
