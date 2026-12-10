// 零模型回归：真实 S2 显示函数/runner/审改回路；仅外部派发和 Office 渲染、机扫注假。
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as s2 from "../scripts/flow2-s2.mjs";
import { resolveAgent } from "../scripts/flow2-s3.mjs";
import { acquire } from "../src/control.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { reviewDeliverable } from "../src/review.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";
const PARENT = fileURLToPath(new URL("./_artifacts/merge-20261122/", import.meta.url));
const PROGRAMS = [
  { id: "P01", 事项名称: "合同与结算勾稽", 责任角色: "contract-analyst（合同）＋audit-scientist", 前置依赖: [], 风险依据: "合同及结算单", 合并来源: [{ 域: "采购", 事项名称: "合同与结算勾稽" }] },
  { id: "P02", 事项名称: "业务实质核验", 责任角色: "business-analyst(采购 / 付款) + contract-analyst（合同）＋audit-scientist", 前置依赖: ["P01"], 风险依据: "采购审批记录", 合并来源: [{ 域: "采购", 事项名称: "业务实质核验" }] },
  { id: "P03", 事项名称: "全量数据核对", 责任角色: "audit-scientist（全量）＋verifier（只读）", 前置依赖: [], 风险依据: "业务台账", 合并来源: [{ 域: "结算", 事项名称: "全量数据核对" }] },
];
const PROGRAMS_BYTES = Buffer.from(JSON.stringify({ project_meta: {}, programs: PROGRAMS }, null, 2) + "\n");
const DISPLAY_ROWS = [
  "- P01《合同与结算勾稽》（合同条款分析岗（合同）＋数据分析岗）",
  "- P02《业务实质核验》（业务实质分析岗(采购 / 付款) + 合同条款分析岗（合同）＋数据分析岗）",
  "- P03《全量数据核对》（数据分析岗（全量）＋verifier（只读））",
];
const PLAN = "# 审计方案\n\nP01 合同与结算勾稽：由合同条款分析岗（合同）＋数据分析岗核对。\nP02 业务实质核验：由业务实质分析岗核验。\nP03 全量数据核对：由数据分析岗核对。\n\n" + "逐项核对业务资料，保留原件依据，执行明细见附表 T13。".repeat(12) + "\n";
const APP_SEC = (id, name, role) => `### ${id} ${name}\n责任角色：${role}\n核查思路：逐笔核对${name}相关台账与原件依据，异常项单列。\n验收口径：全量记录逐笔有核对结论与依据，覆盖无空，数量必带分母。\n\n`;
// 本线 T13 结构要素（核查思路/验收口径）随附：角色投影回归只看「责任角色」行，不测对齐闸本身。
const APP = "# 方案附表\n\n## T13 程序执行明细\n\n" + [["P01", "合同与结算勾稽", "合同条款分析岗（合同）＋数据分析岗"], ["P02", "业务实质核验", "业务实质分析岗(采购 / 付款) + 合同条款分析岗（合同）＋数据分析岗"], ["P03", "全量数据核对", "数据分析岗（全量）＋verifier（只读）"]].map(([id, name, role]) => APP_SEC(id, name, role)).join("");

function displayRole(role) {
  assert.equal(typeof s2.humanReadableRole, "function", "S2 须提供实际用于两路投影的纯角色显示函数");
  return s2.humanReadableRole(role);
}

test("在册三岗分别译为对应中文岗位，不互换岗位", () => {
  for (const [role, expected] of [
    ["contract-analyst", "合同条款分析岗"],
    ["business-analyst", "业务实质分析岗"],
    ["audit-scientist", "数据分析岗"],
  ]) assert.equal(displayRole(role), expected);
});

test("协作后缀中的在册岗也翻译，不能只翻译主岗", () => {
  assert.equal(displayRole("contract-analyst（合同）＋audit-scientist"), "合同条款分析岗（合同）＋数据分析岗");
  assert.equal(displayRole("audit-scientist＋business-analyst＋contract-analyst"), "数据分析岗＋业务实质分析岗＋合同条款分析岗");
});

test("限定语、全半角括号、分隔符、空格及主协作顺序逐字保留", () => {
  assert.equal(displayRole(" business-analyst(采购 / 付款) + contract-analyst（合同）＋audit-scientist（全量核对） "),
    " 业务实质分析岗(采购 / 付款) + 合同条款分析岗（合同）＋数据分析岗（全量核对） ");
});

test("未知岗不猜译，也不把未知完整岗名中的在册子串误译", () => {
  assert.equal(displayRole("contract-analyst（合同）＋verifier（只读）＋senior-contract-analyst＋audit-scientist-v2＋business-analyst_helper"),
    "合同条款分析岗（合同）＋verifier（只读）＋senior-contract-analyst＋audit-scientist-v2＋business-analyst_helper");
  assert.equal(displayRole("mystery-role＋人工（复核）＋toString"), "mystery-role＋人工（复核）＋toString");
});

test("已中文角色和空值稳定，显示投影可重复使用", () => {
  assert.equal(displayRole("合同条款分析岗（合同）＋数据分析岗"), "合同条款分析岗（合同）＋数据分析岗");
  assert.equal(displayRole(displayRole("contract-analyst（合同）＋audit-scientist")), "合同条款分析岗（合同）＋数据分析岗");
  for (const role of ["", null, undefined]) assert.equal(displayRole(role), "");
});

function fixture(t) {
  mkdirSync(PARENT, { recursive: true });
  const base = mkdtempSync(join(PARENT, "s2-role-"));
  const root = join(base, "project"), runDir = join(base, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir);
  writeFileSync(join(root, "project_profile", "project_brief.md"), "# 项目名片\n\n- 被审计单位：角色显示回归夹具公司。\n- 审计范围：管理链条＝采购→结算。\n- 审计期间：2024-01-01 至 2024-12-31。\n");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  const lock = acquireProjectRunLock(root, { script: "s2-role-regression", runDir });
  t.after(() => { lock.release(); rmSync(base, { recursive: true, force: true }); });
  const calls = [];
  const deps = {
    openRun: async (rd, opts) => ({ cwd: opts.cwd, runDir: rd, root: { id: "fixture", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, settled) => settled.answer,
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => {},
    hrcGate: async () => ({ pass: true, exitCode: 0, findings: [], output: "" }),
    // 本回归不验 Office 内容；出厂顺序/真渲染由 s2-final-files-v3.test.mjs 覆盖。
    spawnPy: async (_script, argv) => { writeFileSync(argv[1], "隔离夹具的出厂占位件"); return { code: 0, text: "OK" }; },
    inspectOffice: async () => ({ ok: true }),
    reviewDeliverable,
    dispatch: null, // 下方包装后注入（新契约写手走 withWritingContract；calls 在外层记录）
  };
  const handler = async (_run, agent, input, { requestId }) => {
      mkdirSync(join(root, "deliverables", "方案附表"), { recursive: true });
      if (requestId.startsWith("flow2-s2:dom:")) {
        const domain = requestId.split(":")[2];
        mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
        writeFileSync(join(root, "analysis", "s2-domains", `${domain}.json`), JSON.stringify({ domain, 风险研判: [], 分析结论: [], 程序候选: PROGRAMS }));
      } else if (requestId.startsWith("flow2-s2:plan:")) {
        mkdirSync(join(runDir, "中间稿"), { recursive: true }); writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN);
      } else if (requestId.startsWith("flow2-s2:app:")) { // 返工路（align/rN）：整件改写
        mkdirSync(join(runDir, "中间稿"), { recursive: true });
        writeFileSync(join(runDir, "中间稿", "附表.md"), APP);
      } else { const _rb = handleReviewDispatch(agent, requestId, input); if (_rb) return { agent, ..._rb }; throw new Error(`意外派发：${requestId}`); } // A3 复核假回执
      return { status: "done", conversationId: `fixture-${requestId}`, answer: '{"done":true,"gaps":[]}' };
  };
  const wrapped = withWritingContract(handler, {
    root, runDir, programs: PROGRAMS,
    merge: () => { // 骨架字节夹具：PROGRAMS_BYTES 原样落盘（含合并来源），投影/返工不得改写机读源
      mkdirSync(join(root, "deliverables"), { recursive: true });
      writeFileSync(join(root, "deliverables", "programs.json"), PROGRAMS_BYTES);
      return { status: "done", conversationId: "fixture-merge", text: JSON.stringify({ segment: "flow2-s2-merge", programs: PROGRAMS.length, done: true }) };
    },
    sections: (pid) => { const p = PROGRAMS.find((x) => x.id === pid); return APP_SEC(pid, p.事项名称, s2.humanReadableRole(p.责任角色)); },
  });
  deps.dispatch = async (run, agent, input, opts) => { calls.push({ agent, input, requestId: opts.requestId }); return wrapped(run, agent, input, opts); };
  return {
    root, runDir, calls,
    run: () => s2.runFlow2S2(["--project-root", root, "--run-dir", runDir], deps),
  };
}

function assertProjection(call) {
  assert.ok(call, "真实 runner 应派发投影任务");
  const rows = call.input.split(/\r?\n/).filter((line) => /^- P\d+《/.test(line)).map((line) => line.split("——")[0]);
  assert.deepEqual(rows, DISPLAY_ROWS, "编号/事项原字不动，完整主岗及协作岗投影为中文，未知岗原样保留");
  assert.match(call.input, /主岗.*协作岗.*(?:转换|中文)/, "转换口径必须包含协作岗");
  assert.match(call.input, /岗位对应关系.*(?:不|禁|保)/, "保护岗位对应关系，而不是禁止翻译");
  assert.match(call.input, /未知岗.*(?:原样|不猜)/, "未知岗不得猜译");
  assert.doesNotMatch(call.input, /编号\/事项\/责任角色一个字都不许漂移/, "禁止角色翻译的矛盾约束不得残留");
}

function assertMachineSource(f) {
  const bytes = readFileSync(join(f.root, "deliverables", "programs.json"));
  assert.deepEqual(bytes, PROGRAMS_BYTES, "生产投影不能改写 machine source（含格式与换行）");
  assert.deepEqual(JSON.parse(bytes).programs.map((p) => resolveAgent(p.责任角色)),
    ["contract-analyst", "business-analyst", "audit-scientist"], "S3 派发仍由 machine 角色解析原主岗，不把协作岗当主岗");
}

test("真实 runner 两路初始 prompt 展示中文角色，machine source 与派发主岗不变", async (t) => {
  const f = fixture(t);
  assert.equal((await f.run()).review?.awaitingClearance, true);
  await t.test("方案投影", () => {
    const call = f.calls.find((c) => c.requestId.startsWith("flow2-s2:plan:"));
    assert.equal(call?.agent, "plan-writer");
    assertProjection(call);
  });
  await t.test("附表基底投影（全量程序清单中文角色）", () => {
    const call = f.calls.find((c) => c.requestId.startsWith("flow2-s2:appbase:"));
    assert.equal(call?.agent, "audit-scientist");
    assertProjection(call);
  });
  await t.test("附表 T13 批量投影（本批中文角色＋节头逐字）", () => {
    const t13calls = f.calls.filter((c) => c.requestId.startsWith("flow2-s2:t13:"));
    assert.ok(t13calls.length >= 1, "T13 批量派发");
    const all = t13calls.map((c) => c.input ?? c.prompt).join("\n");
    for (const c of t13calls) assert.equal(c.agent, "section-writer");
    for (const p of PROGRAMS) {
      assert.ok(all.includes(p.责任角色), `${p.id} T13 派单须带机读角色原值（投影层翻译，机读源不改）`);
      assert.ok(all.includes(`### ${p.id} ${p.事项名称}`), `${p.id} T13 派单须给逐字节头`);
    }
    assert.match(all, /主岗.*协作岗.*(?:转换|中文)/, "T13 转换口径必须包含协作岗");
  });
  const appMd = readFileSync(join(f.runDir, "中间稿", "附表.md"), "utf-8");
  for (const p of PROGRAMS) assert.ok(appMd.includes(`责任角色：${s2.humanReadableRole(p.责任角色)}`), `${p.id} 拼接件 T13 须渲染中文角色`);
  assertMachineSource(f);
});

test("真实 G1 返工沿用两路中文角色口径，不回退为英文协作名或改写机读源", async (t) => {
  const f = fixture(t);
  assert.equal((await f.run()).review?.awaitingClearance, true);
  mkdirSync(join(f.root, "反馈"), { recursive: true });
  writeFileSync(join(f.root, "反馈", "S2.md"), "请补充业务核对口径，编号、事项和主协作关系不变。\n");
  assert.equal((await f.run()).review?.awaitingClearance, true);
  assertProjection(f.calls.find((c) => c.requestId === "flow2-s2:plan:r1"));
  assertProjection(f.calls.find((c) => c.requestId === "flow2-s2:app:r1"));
  assertMachineSource(f);
});
