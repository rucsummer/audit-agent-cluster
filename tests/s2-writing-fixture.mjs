// P1-a/O3 写作并行假 host 写手适配器（零模型）：新派发契约的写手侧仿真，各 S2 套件共用。
// 契约：flow2-s2:merge:＝骨架（只写 programs.json，含合并来源）；flow2-s2:units:bNN:<fp>＝批量单元写手
// （原子写独立批文件）；flow2-s2:units:rework:＝退件回修；
// O3 方案：flow2-s2:plan:skel:＝骨架（方案-骨架.md＋唯一标记＋回执 aspects/gaps）；flow2-s2:plan:sec:aNN:＝方面节；
//   flow2-s2:plan:polish:＝独立抛光（no-op 回执）；
// O3 附表基底：flow2-s2:appbase:<key>:＝独立表部件（agg/data/cov/matrix/policy，按 T 号写节）；flow2-s2:t13:bNN:＝T13 程序节。
// runner 侧 compose/拼接/闸是真代码，不在本夹具仿真范围。回执走 settled.text 直文。
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PLAN_ASPECT_MARKER, APP_BASE_GROUPS } from "../scripts/flow2-s2.mjs";
import { leafDraftAbs } from "../src/t13-leaf-decompose.mjs"; // 叶子拆合夹具：map 草稿片段落盘路径

const defaultUnit = (p) => ({
  unitId: `${p.id}-U1`, programId: p.id, 所属程序名称: p.事项名称, 前置依赖: [],
  输入素材: "业务数据", 验收口径: "全量记录逐条有核对结论与依据，覆盖无空", 产物: "核对明细",
});
const defaultSection = (p) => `### ${p.id} ${p.事项名称}\n\n核查思路：按月份方向核对采购订单与入库记录的一致性；验收口径：全量十二个月逐月有核对结论与依据，覆盖无空，异常月份单列。\n`;

/** 域产物候选补齐：保证每个夹具程序名在该域有候选（合并来源闸按 域+事项名称 逐字解析）。 */
export function topUpDomainCandidates(root, programs) {
  const dir = join(root, "analysis", "s2-domains");
  if (!existsSync(dir)) return;
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const abs = join(dir, f);
    let d; try { d = JSON.parse(readFileSync(abs, "utf-8")); } catch { continue; }
    if (!Array.isArray(d.程序候选)) continue;
    let changed = false;
    for (const p of programs) {
      if (!d.程序候选.some((c) => c?.事项名称 === p.事项名称)) {
        d.程序候选.push({ 事项名称: p.事项名称, 风险依据: "夹具", 目标: "核对", 步骤: ["取数", "勾稽"], 所需数据: "业务数据", 预期证据: "核对明细", 责任角色: "audit-scientist", 前置依赖: [] });
        changed = true;
      }
    }
    if (changed) writeFileSync(abs, JSON.stringify(d), "utf-8");
  }
}

const firstDomain = (root) => {
  const dir = join(root, "analysis", "s2-domains");
  if (!existsSync(dir)) return null;
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    try { return JSON.parse(readFileSync(join(dir, f), "utf-8")).domain ?? null; } catch { /* 下一件 */ }
  }
  return null;
};

/** 夹具方面归类：programs 全员带审计重点方面→按字段分组；否则单一方面覆盖全部。返回 [{方面名,节头,程序:[ids]}]。 */
export function fixtureAspects(progs) {
  const fixed = progs.length && progs.every((p) => String(p?.审计重点方面 ?? "").trim());
  const groups = [];
  if (fixed) {
    const byName = new Map();
    for (const p of progs) {
      const n = String(p.审计重点方面).trim();
      if (!byName.has(n)) { byName.set(n, []); groups.push(n); }
      byName.get(n).push(p.id);
    }
    return groups.map((n, i) => ({ 方面名: n, 节头: `### （${i + 2}）${n}`, 程序: byName.get(n) }));
  }
  return progs.length ? [{ 方面名: "综合核查方面", 节头: "### （二）综合核查方面", 程序: progs.map((p) => p.id) }] : [];
}

const TITLES = { 1: "资料到位与阅读覆盖", 2: "关键数据照录一", 3: "关键数据照录二", 4: "关键数据照录三", 5: "关键数据照录四", 6: "关键数据照录五", 7: "风险点与程序覆盖对照表", 8: "程序与审计域及合并来源覆盖对照表", 9: "金额与口径异常汇总", 10: "资料缺口与程序影响映射", 11: "方法取舍对账与执行口径", 12: "制度依据检索记录" };
const partText = (tables) => tables.map((n) => `## T${n} ${TITLES[n]}\n\n| 栏目 | 内容 |\n|---|---|\n| 夹具 | 覆盖审计期间，数字带分母。 |\n`).join("\n");

/** 包装既有假 dispatch：拦截新契约派发，其余（read/domain-plan/dom/plan 返工路/hrc…）原样委托。
 *  opts：root/runDir 必填；programs＝骨架产物数组；unitsOf(pid,{rework})；sections(pid)＝T13 节文本；
 *   mergeSources(p)；merge；aspects＝方案方面归类覆盖（缺省 fixtureAspects）；planSections(aspect)＝方面节文本覆盖。 */
export function withWritingContract(fakeDispatch, { root, runDir, programs, unitsOf, sections, base, mergeSources, merge, aspects, planSections, planGaps, onIntercept, writePlan = true } = {}) {
  const progs = programs ?? [];
  const aspectsOf = () => aspects ?? fixtureAspects(progs);
  const skelGaps = () => planGaps ?? [];
  const unitsFor = (pid, rework) => {
    if (unitsOf) return unitsOf(pid, { rework });
    const p = progs.find((x) => x.id === pid);
    return p ? [defaultUnit(p)] : [];
  };
  const batchPids = (prompt) => {
    const m = /本批程序清单：([^\n]+)/.exec(prompt);
    if (!m) throw new Error("写手夹具：派单未含本批程序清单");
    return m[1].trim().split("、").filter(Boolean);
  };
  const writeBatch = (prompt, rework) => {
    const pids = batchPids(prompt);
    const m = /产物文件：(\S+)/.exec(prompt);
    if (!m) throw new Error("写手夹具：派单未含产物文件路径");
    const file = m[1];
    mkdirSync(join(file, ".."), { recursive: true });
    const byProgram = {};
    const units = [];
    for (const pid of pids) { const us = unitsFor(pid, rework); byProgram[pid] = us.length; units.push(...us); }
    writeFileSync(file, JSON.stringify({ units }, null, 1), "utf-8");
    return { total: units.length, byProgram };
  };
  return async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (onIntercept) onIntercept(rid, agent);
    if (rid.startsWith("flow2-s2:dom:")) {
      const res = await fakeDispatch(run, agent, prompt, opts);
      if (progs.length) topUpDomainCandidates(root, progs);
      return res;
    }
    if (rid.startsWith("flow2-s2:merge:") && programs) {
      if (merge) { const scripted = merge(rid); if (scripted) return scripted; }
      const dom = firstDomain(root);
      const withSrc = progs.map((p) => ({ ...p, 合并来源: p.合并来源 ?? (mergeSources ? mergeSources(p) : [{ 域: dom, 事项名称: p.事项名称 }]) }));
      mkdirSync(join(root, "deliverables"), { recursive: true });
      writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, programs: withSrc }), "utf-8");
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-merge", programs: withSrc.length, files: [{ file: "deliverables/programs.json", count: withSrc.length }], done: true }) };
    }
    if (rid.startsWith("flow2-s2:units:rework:")) {
      const { total, byProgram } = writeBatch(prompt, true);
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-unit-expand", units: total, byProgram, done: true }) };
    }
    if (rid.startsWith("flow2-s2:units:")) {
      const { total, byProgram } = writeBatch(prompt, false);
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-unit-expand", units: total, byProgram, done: true }) };
    }
    // ── O3 方案骨架：写 方案-骨架.md（唯一标记）＋回执 aspects/gaps ──
    if (rid.startsWith("flow2-s2:plan:skel:")) {
      mkdirSync(join(runDir, "中间稿"), { recursive: true });
      const asp = aspectsOf();
      const skel = `# 审计方案（O3 夹具）\n\n## 一、项目概况与管控现状\n\n本方案基于已实读资料编制，业务模式与管理链条逐环写明，资料数据仅作佐证引用。`.repeat(1) + `\n\n## 二、业务风险点研判及审计目标\n\n` + "风险研判逐条挂阅读结论，每条附风险权重与所需证据深度，只研判被审计单位自身控制风险。".repeat(6) + `\n\n## 三、审计重点及审计程序\n\n（一）方面划分与依据：按风险权重组织核心方面与辅助核查项。\n\n${PLAN_ASPECT_MARKER}\n\n（收口）程序总量与执行安排：全部程序见附表 T13。\n\n## 四、审计范围与期间\n\n审计范围与期间照项目事实。\n\n## 五、审计人员及计划安排\n\n占位待人填实。\n`;
      if (writePlan) writeFileSync(join(runDir, "中间稿", "方案-骨架.md"), skel, "utf-8");
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan-skeleton", aspects: asp, gaps: skelGaps(), done: true }) };
    }
    // ── O3 方案方面节：节头逐字＋覆盖本方面程序 ──
    if (rid.startsWith("flow2-s2:plan:sec:")) {
      const head = /节头（首行逐字照抄，禁改）：([^\n]+)/.exec(prompt)?.[1]?.trim();
      const pids = /本方面程序清单：([^\n]+)/.exec(prompt)?.[1]?.trim().split("、").filter(Boolean) ?? [];
      const file = /产物文件：(\S+)/.exec(prompt)?.[1];
      mkdirSync(join(file, ".."), { recursive: true });
      const asp = aspectsOf().find((a) => a.节头 === head) ?? { 方面名: head, 程序: pids };
      let body;
      if (planSections) body = planSections(asp);
      else body = `${head}\n\n` + pids.map((pid) => { const p = progs.find((x) => x.id === pid); return `${pid}《${p?.事项名称 ?? pid}》：按方向核对，风险依据挂实读结论，执行明细见附表 T13。`; }).join("\n") + "\n";
      writeFileSync(file, body, "utf-8");
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan-section", aspect: asp.方面名, programs: pids.length, done: true }) };
    }
    // ── O3 方案抛光：no-op（拼接件已在盘），回执 done ──
    if (rid.startsWith("flow2-s2:plan:polish:")) {
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-plan-polish", done: true }) };
    }
    // ── O3 附表基底部件：按 key 写本部件 T 节 ──
    if (rid.startsWith("flow2-s2:appbase:")) {
      const key = rid.split(":")[2];
      const group = APP_BASE_GROUPS.find((g) => g.key === key);
      mkdirSync(join(runDir, "中间稿"), { recursive: true });
      writeFileSync(join(runDir, "中间稿", `附表-base-${key}.md`), partText(group ? group.tables : [1]), "utf-8");
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-app-base-part", key, tables: group ? group.tables.length : 1, done: true }) };
    }
    // ── 叶子拆合派单（feat/t13-leaf-decompose）：map 写单元草稿片段，reduce 写最终节（与单遍同产物语义）──
    if (rid.startsWith("flow2-s2:t13:leaf:")) {
      const parts = rid.split(":"); // flow2-s2:t13:leaf:<pid>:map:<unitId>:<hash> | :reduce:<hash>
      const pid = parts[3];
      if (parts[4] === "map") {
        const unitId = parts[5];
        const file = leafDraftAbs(runDir, pid, unitId);
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, `## ${unitId} 草稿\n\n- 核查思路：本单元方向核对。\n- 验收口径：全量逐条有结论与依据。\n`, "utf-8");
        return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-t13-leaf-map", pid, unitId, done: true }) };
      }
      mkdirSync(join(runDir, "中间稿", "附表-T13"), { recursive: true });
      const p = progs.find((x) => x.id === pid);
      writeFileSync(join(runDir, "中间稿", "附表-T13", `${pid}.md`), sections ? sections(pid) : (p ? defaultSection(p) : defaultSection({ id: pid, 事项名称: pid })), "utf-8");
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-t13-leaf-reduce", pid, done: true }) };
    }
    if (rid.startsWith("flow2-s2:t13:")) {
      const pids = batchPids(prompt);
      mkdirSync(join(runDir, "中间稿", "附表-T13"), { recursive: true });
      const byProgram = {};
      for (const pid of pids) {
        const p = progs.find((x) => x.id === pid);
        writeFileSync(join(runDir, "中间稿", "附表-T13", `${pid}.md`), sections ? sections(pid) : (p ? defaultSection(p) : defaultSection({ id: pid, 事项名称: pid })), "utf-8");
        byProgram[pid] = 1;
      }
      return { status: "done", conversationId: `c-${rid}`, text: JSON.stringify({ segment: "flow2-s2-t13", sections: pids.length, byProgram, done: true }) };
    }
    return fakeDispatch(run, agent, prompt, opts);
  };
}