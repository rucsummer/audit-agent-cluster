// C06 依赖类型测试（方案 §10）：dependencyState({programs, units, unitResults})
//   → {readyUnitIds, waiting, blocked, completedProgramIds}
// 行为反例全部先红：双单元程序完成才就绪 / 只完成一个不就绪 / 依赖失败 blocked /
// 环与未知 ID 拒绝 / completedProgramIds 从「全部必需单元成功或经批准豁免」得出，
// 不允许「doneOk 只存 unitId 却查询 programId」的旧错位。
// 用法：node --test tests/program-dependencies-v3.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { dependencyState } from "../src/program-dependencies.mjs";

const P = (id, deps = []) => ({ id, 前置依赖: deps });
const U = (unitId, programId, deps = []) => ({ unitId, programId, 前置依赖: deps });

// ── 反例 1：P01 两个单元全成功 → 依赖 program:P01 的 P02-U1 就绪 ──
test("program 依赖：全部必需单元成功后才就绪", () => {
  const programs = [P("P01"), P("P02")];
  const units = [U("P01-U1", "P01"), U("P01-U2", "P01"), U("P02-U1", "P02", [{ kind: "program", id: "P01" }])];
  const both = dependencyState({ programs, units, unitResults: { "P01-U1": "ok", "P01-U2": "ok" } });
  assert.deepEqual(both.readyUnitIds, ["P02-U1"]);
  assert.deepEqual(both.completedProgramIds, ["P01"]);
  assert.equal(both.waiting.length, 0);
  assert.equal(both.blocked.length, 0);
});

// ── 反例 2：只完成一个单元不就绪（doneOk 只存 unitId 却查 programId 的旧错位必须消失）──
test("program 依赖：只完成一个单元不就绪", () => {
  const programs = [P("P01"), P("P02")];
  const units = [U("P01-U1", "P01"), U("P01-U2", "P01"), U("P02-U1", "P02", [{ kind: "program", id: "P01" }])];
  const one = dependencyState({ programs, units, unitResults: { "P01-U1": "ok" } });
  assert.deepEqual(one.readyUnitIds, ["P01-U2"]); // P01-U2 自身无依赖，先就绪
  assert.equal(one.readyUnitIds.includes("P02-U1"), false);
  const w = one.waiting.find((x) => x.unitId === "P02-U1");
  assert.ok(w, "P02-U1 应在 waiting");
  assert.deepEqual(w.missing, [{ kind: "program", id: "P01" }]);
  assert.deepEqual(one.completedProgramIds, []);
});

// ── 反例 3：依赖失败要 blocked（含经 program 依赖的级联）──
test("依赖失败 → blocked，并沿依赖链级联", () => {
  const programs = [P("P01"), P("P02"), P("P03")];
  const units = [
    U("P01-U1", "P01"),
    U("P02-U1", "P02", [{ kind: "program", id: "P01" }]),
    U("P03-U1", "P03", [{ kind: "unit", id: "P02-U1" }]),
  ];
  const r = dependencyState({ programs, units, unitResults: { "P01-U1": "failed" } });
  assert.deepEqual(r.readyUnitIds, []);
  const b1 = r.blocked.find((x) => x.unitId === "P02-U1");
  const b2 = r.blocked.find((x) => x.unitId === "P03-U1");
  assert.ok(b1, "直接依赖失败单元者 blocked");
  assert.deepEqual(b1.failedDeps, [{ kind: "program", id: "P01" }]);
  assert.ok(b2, "依赖 blocked 单元者级联 blocked（上游永不可能成功）");
  assert.deepEqual(r.completedProgramIds, []);
});

// ── 反例 4：环拒绝（program 级与 unit 级都拦）──
test("依赖环拒绝：program 级环", () => {
  assert.throws(
    () => dependencyState({ programs: [P("P01", ["P02"]), P("P02", ["P01"])], units: null, unitResults: {} }),
    (e) => e.code === "DEP_CYCLE",
  );
});

test("依赖环拒绝：unit 级环（含经 program 依赖绕回的环）", () => {
  const programs = [P("P01"), P("P02")];
  const units = [U("P01-U1", "P01", [{ kind: "unit", id: "P02-U1" }]), U("P02-U1", "P02", [{ kind: "unit", id: "P01-U1" }])];
  assert.throws(() => dependencyState({ programs, units, unitResults: {} }), (e) => e.code === "DEP_CYCLE");
  // 经 program 依赖绕回：P01-U1 依赖 program:P02，而 P02 的单元依赖 P01-U1
  const units2 = [U("P01-U1", "P01", [{ kind: "program", id: "P02" }]), U("P02-U1", "P02", [{ kind: "unit", id: "P01-U1" }])];
  assert.throws(() => dependencyState({ programs: [P("P01"), P("P02")], units: units2, unitResults: {} }), (e) => e.code === "DEP_CYCLE");
});

// ── 反例 5：未知 ID 拒绝（显式形态与旧字符串都一样）──
test("未知依赖 ID 拒绝", () => {
  assert.throws(
    () => dependencyState({ programs: [P("P01"), P("P02")], units: [U("P01-U1", "P01"), U("P02-U1", "P02", [{ kind: "program", id: "P99" }])], unitResults: {} }),
    (e) => e.code === "DEP_UNKNOWN",
  );
  assert.throws(
    () => dependencyState({ programs: [P("P01"), P("P02")], units: [U("P01-U1", "P01"), U("P02-U1", "P02", ["P98-U1"])], unitResults: {} }),
    (e) => e.code === "DEP_UNKNOWN",
  );
});

// ── 旧字符串适配：已知 ID 表唯一解析 ──
test("旧字符串依赖：唯一解析为 program 或 unit", () => {
  const programs = [P("P01"), P("P02"), P("P03")];
  const units = [
    U("P01-U1", "P01"), U("P01-U2", "P01"),
    U("P02-U1", "P02", ["P01"]),      // 字符串 "P01" 唯一命中 program
    U("P03-U1", "P03", ["P01-U1"]),   // 字符串 "P01-U1" 唯一命中 unit
  ];
  const r = dependencyState({ programs, units, unitResults: { "P01-U1": "ok" } });
  assert.deepEqual(r.readyUnitIds.sort(), ["P01-U2", "P03-U1"].sort()); // P03-U1 只依赖 P01-U1（已成功）
  assert.ok(r.waiting.some((x) => x.unitId === "P02-U1"), "P02-U1 等 P01 整程序完成");
});

// ── 旧字符串歧义报错：同名字符串既是 programId 又是他人 unitId ──
test("旧字符串依赖：歧义（同名为 program 与他人 unit）报错", () => {
  const programs = [P("P01"), P("P02")];
  const units = [U("P01", "P02"), U("P02-U1", "P02", ["P01"])]; // unitId "P01" 挂在 P02 下，与 program P01 撞名
  assert.throws(() => dependencyState({ programs, units, unitResults: {} }), (e) => e.code === "DEP_AMBIGUOUS");
});

// ── completedProgramIds：必需单元全部成功/经批准豁免 ──
test("completedProgramIds：必需单元全部成功或经批准豁免才计入", () => {
  const programs = [P("P01"), P("P02"), P("P03"), P("P04")];
  const units = [
    U("P01-U1", "P01"), U("P01-U2", "P01"),
    U("P02-U1", "P02"),
    { ...U("P03-U1", "P03"), required: false }, U("P03-U2", "P03"), // P03-U1 非必需
    U("P04-U1", "P04"),
  ];
  const r = dependencyState({
    programs, units,
    unitResults: { "P01-U1": "ok", "P01-U2": "approved-exempt", "P02-U1": { status: "exempt" }, "P03-U1": "failed", "P03-U2": "ok" },
  });
  assert.deepEqual(r.completedProgramIds.sort(), ["P01", "P02", "P03"].sort());
  assert.equal(r.completedProgramIds.includes("P04"), false); // 未完成
  // 非必需单元失败不拖死程序完成，但依赖它的下游仍 blocked
  assert.ok(!r.blocked.some((x) => x.unitId === "P03-U2"), "非必需兄弟失败不牵连已完成单元");
});

// ── 单元级失败对 program 依赖者的 blocked 语义 ──
test("program 内含失败必需单元 → 依赖该 program 者 blocked", () => {
  const programs = [P("P01"), P("P02")];
  const units = [U("P01-U1", "P01"), U("P01-U2", "P01"), U("P02-U1", "P02", ["P01"])];
  const r = dependencyState({ programs, units, unitResults: { "P01-U1": "ok", "P01-U2": "failed" } });
  assert.ok(r.blocked.some((x) => x.unitId === "P02-U1"));
  assert.deepEqual(r.completedProgramIds, []);
});

// ── programs-only 旧模式（units 缺省）：程序即单元，字符串依赖按 program 解析 ──
test("旧 programs-only 模式：隐式单元与 program 同体，不自相歧义", () => {
  const r = dependencyState({ programs: [P("P01"), P("P02", ["P01"])], units: null, unitResults: { P01: "ok" } });
  assert.deepEqual(r.readyUnitIds, ["P02"]);
  assert.deepEqual(r.completedProgramIds, ["P01"]);
});

// ── unit 继承 program 级前置依赖 ──
test("unit 继承所属 program 的前置依赖", () => {
  const programs = [P("P01"), P("P02", ["P01"])];
  const units = [U("P01-U1", "P01"), U("P02-U1", "P02"), U("P02-U2", "P02")]; // 单元自身无依赖，靠 program 级
  const r0 = dependencyState({ programs, units, unitResults: {} });
  assert.deepEqual(r0.readyUnitIds, ["P01-U1"]);
  assert.equal(r0.waiting.length, 2);
  const r1 = dependencyState({ programs, units, unitResults: { "P01-U1": "ok" } });
  assert.deepEqual(r1.readyUnitIds.sort(), ["P02-U1", "P02-U2"].sort());
});

// ── unitResults 接受 Map / 数组对 / 对象三种形态 ──
test("unitResults 形态兼容：Map 与数组对与对象等价", () => {
  const programs = [P("P01")];
  const units = [U("P01-U1", "P01")];
  const asMap = dependencyState({ programs, units, unitResults: new Map([["P01-U1", "ok"]]) });
  const asArr = dependencyState({ programs, units, unitResults: [["P01-U1", "ok"]] });
  const asObj = dependencyState({ programs, units, unitResults: { "P01-U1": "ok" } });
  assert.deepEqual(asMap.completedProgramIds, ["P01"]);
  assert.deepEqual(asArr.completedProgramIds, ["P01"]);
  assert.deepEqual(asObj.completedProgramIds, ["P01"]);
});

// ── 悬挂输入校验：unit 挂到不存在的 program / unitId 重复 ──
test("输入非法：unit 挂未知 program 或 unitId 重复 → 报错", () => {
  assert.throws(
    () => dependencyState({ programs: [P("P01")], units: [U("PX-U1", "PX")], unitResults: {} }),
    (e) => e.code === "DEP_UNKNOWN",
  );
  assert.throws(
    () => dependencyState({ programs: [P("P01")], units: [U("P01-U1", "P01"), U("P01-U1", "P01")], unitResults: {} }),
    (e) => e.code === "DEP_DUPLICATE",
  );
});

// ── 失败状态集合：failed/error 算失败；进行中不算失败也不算成功 ──
test("状态口径：failed/error 失败，running/pending 未决", () => {
  const programs = [P("P01"), P("P02")];
  const units = [U("P01-U1", "P01"), U("P02-U1", "P02", ["P01"])];
  const r1 = dependencyState({ programs, units, unitResults: { "P01-U1": "error" } });
  assert.ok(r1.blocked.some((x) => x.unitId === "P02-U1"));
  const r2 = dependencyState({ programs, units, unitResults: { "P01-U1": "running" } });
  assert.equal(r2.readyUnitIds.length, 0);
  assert.equal(r2.blocked.length, 0);
  assert.ok(r2.waiting.some((x) => x.unitId === "P02-U1"));
});
