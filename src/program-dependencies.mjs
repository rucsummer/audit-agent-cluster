// C06 程序/单元依赖判定（方案 §10）：
//   dependencyState({programs, units, unitResults}) → {readyUnitIds, waiting, blocked, completedProgramIds}
//
// 依赖描述显式形态：{kind:'program'|'unit', id}。
// 旧字符串适配：在已知 ID 表（programIds ∪ unitIds）里唯一解析——
//   唯一命中 program → {kind:'program'}；唯一命中 unit → {kind:'unit'}；
//   同时命中且不是同体（unitId===programId 的隐式主单元）→ DEP_AMBIGUOUS；都不命中 → DEP_UNKNOWN。
//
// 语义：
// - unit 就绪 ⇔ 其全部依赖被满足（unit 成功/经批准豁免；program 的全部必需单元成功/经批准豁免）。
// - unit 被阻（blocked）⇔ 任一依赖永不可能成功：依赖的 unit 失败、依赖的 program 含失败必需单元、
//   或依赖对象自身已被阻（级联——blocked 沿依赖链传播，不死等）。
// - waiting ⇔ 未就绪且未被阻（还有上游未决，正常等待）。
// - completedProgramIds：只从「全部必需单元成功/经批准豁免」得出——
//   禁止「doneOk 只存 unitId 却查询 programId」的旧错位（S3 单元模式死锁根因）。
// - 环（含经 program 依赖绕回的环）→ DEP_CYCLE，fail-closed。
//
// 状态口径：'ok'/'done'/'success'/'exempt'/'approved-exempt' 视为成功（exempt 系=经批准豁免）；
// 'failed'/'error' 视为失败；其余（running/pending/缺省）视为未决。

const SUCCESS = new Set(["ok", "done", "success", "exempt", "approved-exempt"]);
const FAILURE = new Set(["failed", "error"]);

export class DependencyError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new DependencyError(code, message); };

const statusOf = (v) => {
  const s = typeof v === "string" ? v : v && typeof v === "object" ? v.status : undefined;
  return typeof s === "string" ? s : "pending";
};

function resultsMap(unitResults) {
  if (unitResults instanceof Map) return unitResults;
  if (Array.isArray(unitResults)) return new Map(unitResults);
  if (unitResults && typeof unitResults === "object") return new Map(Object.entries(unitResults));
  if (unitResults === undefined || unitResults === null) return new Map();
  fail("DEP_ARGS", "unitResults 须为 Map / [unitId,status][] / 普通对象");
}

export function dependencyState({ programs = [], units = null, unitResults } = {}) {
  if (!Array.isArray(programs)) fail("DEP_ARGS", "programs 须为数组");
  const results = resultsMap(unitResults);

  // ── 已知 ID 表与单元表 ──
  const programIds = new Set();
  for (const p of programs) {
    if (!p || typeof p.id !== "string" || !p.id.trim()) fail("DEP_ARGS", "程序缺 id——程序定义不完整");
    if (programIds.has(p.id)) fail("DEP_DUPLICATE", `程序 id 重复：${p.id}`);
    programIds.add(p.id);
  }

  // units 缺省 = 旧 programs-only 模式：每程序合成一个隐式主单元（unitId===programId，与程序同体）。
  const implicit = units === undefined || units === null;
  const unitList = implicit ? programs.map((p) => ({ unitId: p.id, programId: p.id, 前置依赖: [], required: p.required, _implicit: true })) : units;
  if (!Array.isArray(unitList)) fail("DEP_ARGS", "units 须为数组或缺省");

  const byUnit = new Map();
  for (const u of unitList) {
    if (!u || typeof u.unitId !== "string" || !u.unitId.trim()) fail("DEP_ARGS", "执行单元缺 unitId");
    if (byUnit.has(u.unitId)) fail("DEP_DUPLICATE", `执行单元 unitId 重复：${u.unitId}`);
    if (typeof u.programId !== "string" || !programIds.has(u.programId))
      fail("DEP_UNKNOWN", `执行单元 ${u.unitId ?? "?"} 挂到不存在的程序 ${u.programId ?? "?"}`);
    byUnit.set(u.unitId, u);
  }

  // 程序 → 其单元列表
  const unitsOfProgram = new Map([...programIds].map((id) => [id, []]));
  for (const u of unitList) unitsOfProgram.get(u.programId).push(u);

  const isPrincipal = (u) => u._implicit === true || u.unitId === u.programId; // 与程序同体的主单元：字符串命中它=命中程序

  // ── 依赖归一化：显式 {kind,id} 校验存在性；字符串在已知 ID 表唯一解析 ──
  const normalizeDep = (dep, ownerId) => {
    if (dep && typeof dep === "object" && !Array.isArray(dep)) {
      const { kind, id } = dep;
      if (kind !== "program" && kind !== "unit") fail("DEP_ARGS", `${ownerId} 的依赖 kind 非法：${String(kind)}（只认 program|unit）`);
      if (typeof id !== "string" || !id.trim()) fail("DEP_ARGS", `${ownerId} 的依赖缺 id`);
      if (kind === "program" && !programIds.has(id)) fail("DEP_UNKNOWN", `${ownerId} 的依赖 program:${id} 不存在`);
      if (kind === "unit" && !byUnit.has(id)) fail("DEP_UNKNOWN", `${ownerId} 的依赖 unit:${id} 不存在`);
      return { kind, id };
    }
    if (typeof dep === "string" && dep.trim()) {
      const asProgram = programIds.has(dep);
      const asUnit = byUnit.has(dep);
      if (asProgram && asUnit) {
        if (isPrincipal(byUnit.get(dep)) && byUnit.get(dep).programId === dep) return { kind: "program", id: dep }; // 同体主单元不歧义
        fail("DEP_AMBIGUOUS", `依赖 "${dep}" 歧义：既是程序 id 又是执行单元 id（归属程序 ${byUnit.get(dep).programId}）——改用显式 {kind, id}`);
      }
      if (asProgram) return { kind: "program", id: dep };
      if (asUnit) return { kind: "unit", id: dep };
      fail("DEP_UNKNOWN", `${ownerId} 的依赖 "${dep}" 在已知 ID 表（程序 ${programIds.size} 个 + 单元 ${byUnit.size} 个）中不存在`);
    }
    fail("DEP_ARGS", `${ownerId} 的依赖形态非法：${JSON.stringify(dep)}（只认 {kind,id} 或已知 ID 字符串）`);
  };

  // ── 每个单元的有效依赖 = 所属程序的程序级依赖 ∪ 单元自身依赖 ──
  const depsOf = new Map(); // unitId → [{kind,id}]
  for (const u of unitList) {
    const prog = programs.find((p) => p.id === u.programId);
    const inherited = (prog?.前置依赖 ?? []).map((d) => normalizeDep(d, `程序 ${u.programId}`));
    const own = (u.前置依赖 ?? []).map((d) => normalizeDep(d, `单元 ${u.unitId}`));
    depsOf.set(u.unitId, [...inherited, ...own]);
  }

  // ── 环检测：unit→unit 图（program 依赖展开为该程序全部单元）──
  const edgesOf = (unitId) => depsOf.get(unitId).flatMap((d) =>
    d.kind === "unit" ? [d.id] : unitsOfProgram.get(d.id).map((x) => x.unitId));
  {
    const color = new Map(); // 0=未访 1=在栈 2=完成
    const stack = [];
    const visit = (id) => {
      color.set(id, 1); stack.push(id);
      for (const next of edgesOf(id)) {
        const c = color.get(next) ?? 0;
        if (c === 1) {
          const cycle = [...stack.slice(stack.indexOf(next)), next].join(" → ");
          fail("DEP_CYCLE", `前置依赖成环：${cycle}——人工解开后再跑`);
        }
        if (c === 0) visit(next);
      }
      stack.pop(); color.set(id, 2);
    };
    for (const u of unitList) if ((color.get(u.unitId) ?? 0) === 0) visit(u.unitId);
  }

  // ── 状态判定 ──
  const unitOk = (id) => SUCCESS.has(statusOf(results.get(id)));
  const unitFailed = (id) => FAILURE.has(statusOf(results.get(id)));
  const isRequired = (u) => u.required !== false;
  const programComplete = (pid) => {
    const us = unitsOfProgram.get(pid).filter(isRequired);
    return us.length > 0 && us.every((u) => unitOk(u.unitId));
  };
  const programFailed = (pid) => unitsOfProgram.get(pid).some((u) => isRequired(u) && unitFailed(u.unitId));
  const depSatisfied = (d) => (d.kind === "unit" ? unitOk(d.id) : programComplete(d.id));
  const depFailed = (d) => (d.kind === "unit" ? unitFailed(d.id) : programFailed(d.id));

  // blocked 级联（不动点迭代：依赖 blocked 单元/含 blocked 必需单元的 program 也被阻）
  const blockedIds = new Set();
  for (;;) {
    let grew = false;
    for (const u of unitList) {
      if (blockedIds.has(u.unitId) || results.has(u.unitId)) continue; // 已有账（含 running/pending）= 已派发或已终决，不参与调度分类
      const blocked = depsOf.get(u.unitId).some((d) =>
        depFailed(d) || (d.kind === "unit" ? blockedIds.has(d.id) : unitsOfProgram.get(d.id).some((x) => isRequired(x) && blockedIds.has(x.unitId))));
      if (blocked) { blockedIds.add(u.unitId); grew = true; }
    }
    if (!grew) break;
  }

  const readyUnitIds = [];
  const waiting = [];
  const blocked = [];
  for (const u of unitList) {
    if (results.has(u.unitId)) continue; // 已有账（成功/失败/在飞）= 不属于待调度三分類
    const deps = depsOf.get(u.unitId);
    if (blockedIds.has(u.unitId)) {
      blocked.push({
        unitId: u.unitId,
        failedDeps: deps.filter((d) => depFailed(d) || (d.kind === "unit" ? blockedIds.has(d.id) : unitsOfProgram.get(d.id).some((x) => blockedIds.has(x.unitId)))),
        reason: "前置依赖失败或被阻——上游永不可能成功，本单元不再调度（fail-closed，待人工处置）",
      });
      continue;
    }
    const missing = deps.filter((d) => !depSatisfied(d));
    if (missing.length === 0) readyUnitIds.push(u.unitId);
    else waiting.push({ unitId: u.unitId, missing });
  }

  return { readyUnitIds, waiting, blocked, completedProgramIds: [...programIds].filter(programComplete) };
}
