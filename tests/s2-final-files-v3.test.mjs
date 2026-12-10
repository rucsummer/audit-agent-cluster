// C01/V3：S2 最终 Word/Excel 与人审批准绑定（审计 agent 集群方案 §5）
// 三条行为主线：
//   ① 生产顺序：源稿返工（对齐/人读机扫）完成 → renderPair → 真实 Office 读取/机检 → snapshot → 送审；
//      最后一步绝不允许"改了 MD 不重渲染"。调度层用事件序列与"渲染瞬间的源稿内容"断言，不靠函数名猜测。
//   ② 人审绑定：G1 确认标签 = 业务版本 + snapshotHash；确认前复核快照与当前上游集合；
//      上游变/出厂件变 → 旧确认不命中，不自动补新 hash 冒充通过。
//   ③ 真实渲染：真跑仓内 render-plan-docx.py / render-appendix-xlsx.py / render-procedures-xlsx.py（python），
//      改金额/程序后 Word、附表、程序明细的实际内容必须变——假 docx 不算数。
// 用法：node --test tests/s2-final-files-v3.test.mjs
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join, basename } from "node:path";
import { createHash } from "node:crypto";
import { runFlow2S2, s2OfficeInspect } from "../scripts/flow2-s2.mjs";
import { acquire } from "../src/control.mjs";
import { listJobs } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import { humanConfirm } from "../src/gates.mjs";
import { spawnPyCapture } from "../src/py-spawn.mjs";
import * as reg from "../src/materials-registry.mjs";
import { writeFakeDomainPlan } from "./s2-domain-plan-fixture.mjs";
import { lightSummaryViaDispatch } from "./s2-light-summary-fixture.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";

const PARENT = join(process.cwd(), "tests", "_artifacts", "synthetic", "c01");
mkdirSync(PARENT, { recursive: true });
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

const BRIEF = "# 项目名片\n\n- 被审计单位：某某商贸有限公司。\n- 审计范围：2023 年度采购业务全流程。\n- 审计期间：2023-01-01 至 2023-12-31。\n";
const PROGRAMS = JSON.stringify({ project_meta: {}, programs: [{ id: "P001", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "自测" }] });
const UNITS = JSON.stringify({ units: [{ unitId: "P001-U1", programId: "P001", 所属程序名称: "采购订单与入库核对", 前置依赖: [], 输入素材: "ERP 数据", 验收口径: "勾稽一致", 产物: "核对明细" }] });
const PLAN = (amt) => `# 审计方案\n\n## 三、审计重点及审计程序\n\nP001 采购订单与入库核对：核查订单与入库一致性，抽查金额 ${amt} 万元，执行明细见附表。\n\n` + "本方案基于已阅读的资料编制，风险判断逐条对应阅读结论。".repeat(20) + "\n";
const APP_CLEAN = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n核查思路：逐月核对派驻人员考勤与结算金额，关注跨期与异常月份；验收口径：全量十六个月逐月有核对结论与依据，覆盖无空，异常月份单列，数量必带分母。\n";
const APP_DIRTY = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n核查思路：以 l1_text 为输入跑规则，原件见 materials/detail.jsonl。\n验收口径：全量记录逐条有核对结论与依据，覆盖无空。\n";
const APP_REVISED = "# 方案附表\n\n## T13 程序执行明细\n\n### P001 采购订单与入库核对\n\n按 G1 意见改写：核查思路——逐季核对采购订单与入库单的一致性；验收口径：全量四个季度逐季有核对结论与依据，覆盖无空，异常季度单列，数量必带分母。\n";

// ── 调度夹具：假 host/dispatch、内容派生假渲染（md 变 ⇒ 出厂件字节变，逼近真实渲染器）──
function fixture(t, { appFirst = APP_CLEAN, appRevised = APP_REVISED, writeUnits = true, realRender = false, realGates = false, mergeAnswers = [] } = {}) {
  const base = mkdtempSync(join(PARENT, "s2-final-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "project_profile", "project_brief.md"), BRIEF, "utf-8");
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  const appendix = join(runDir, "中间稿", "附表.md"); // md 中间稿落 runDir/中间稿（2026-11-25 裁定：不进 deliverables/）
  const events = [], reviewOpts = [];
  const fakeSpawnPy = async (script, argv) => {
    const srcOf = { "render-plan-docx.py": () => readFileSync(argv[0]), "render-appendix-xlsx.py": () => readFileSync(argv[0]), "render-procedures-xlsx.py": () => Buffer.concat([readFileSync(join(root, "deliverables", "programs.json")), readFileSync(join(root, "deliverables", "units.json"))]) };
    events.push({ kind: "render", script: basename(script), appAtRender: existsSync(appendix) ? readFileSync(appendix, "utf-8") : null });
    writeFileSync(argv[1], `FAKE-OFFICE src-sha:${sha(srcOf[basename(script)]()).slice(0, 16)}`, "utf-8");
    return { code: 0, text: "OK", out: "OK", err: "" };
  };
  const deps = {
    openRun: async (rd, o = {}) => ({ ctx: {}, cwd: o.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
    answerText: async (_run, s) => s.answer,
    lightSummary: lightSummaryViaDispatch((...a) => deps.dispatch(...a)), // 实读链轻量摘要 seam：路由回下方假 dispatch 的 read 分支
    abandonRequest: async () => "idle",
    renderMaterialsXlsx: async () => {},
    ...(realRender ? {} : { spawnPy: fakeSpawnPy }),
    ...(realGates ? {} : { hrcGate: async (root) => {
      // 内容敏感假机扫：扫到机器词才报（顺序测试依赖"脏稿触发返工、净稿放行"的真实行为分支）
      const findings = [];
      const scan = (abs, name) => { if (!existsSync(abs)) return; const t = readFileSync(abs, "utf-8"); if (/l1_text|\.jsonl|materials\//.test(t)) findings.push({ file: name, where: "全文", category: "指纹与格式名", match: ".jsonl", context: t.split("\n").find((l) => l.includes("jsonl")) ?? "" }); };
      scan(join(runDir, "中间稿", "审计方案.md"), "审计方案");
      scan(join(runDir, "中间稿", "附表.md"), "方案附表");
      return { gate: "S2-hrc", pass: !findings.length, exitCode: findings.length ? 1 : 0, findings, output: "" };
    } }),
    ...((realRender) ? {} : { inspectOffice: async () => { events.push({ kind: "inspect" }); return { ok: true, fake: true }; } }),
    reviewDeliverable: async (run, o) => {
      const r = await realReview(run, o);
      reviewOpts.push({ matterTag: typeof o.matterTag === "function" ? o.matterTag() : o.matterTag, snapshot: o.artifactSnapshot?.() ?? null, result: { approved: r.approved, awaitingClearance: r.awaitingClearance } });
      return r;
    },
    dispatch: null, // 下方包装后注入（新契约写手走 withWritingContract；events 在外层记录）
  };
  const PROG_ARR = [{ id: "P001", 事项名称: "采购订单与入库核对", 责任角色: "audit-scientist", 前置依赖: [], 风险依据: "自测" }];
  const secOf = (md) => md.slice(md.indexOf("### P001")); // 首稿附表＝base＋T13 节（appFirst 的节文本）＋T14/T15 投影
  const handler = async (_run, agent, prompt, { requestId } = {}) => {
      mkdirSync(join(runDir, "中间稿"), { recursive: true });
      mkdirSync(join(root, "deliverables"), { recursive: true }); // programs/units.json 仍落 deliverables（机读源件）
      if (requestId.startsWith("flow2-s2:domain-plan:")) {
        writeFakeDomainPlan(root); // AI 分域研判：域来源＝研判产物
      } else if (requestId.startsWith("flow2-s2:dom:")) {
        const slug = requestId.split(":")[2];
        mkdirSync(join(root, "analysis", "s2-domains"), { recursive: true });
        writeFileSync(join(root, "analysis", "s2-domains", `${slug}.json`),
          JSON.stringify({ domain: slug, 风险研判: [], 分析结论: [], 程序候选: [{ 事项名称: "采购订单与入库核对", 风险依据: "自测", 目标: "核对", 步骤: ["取数", "勾稽"], 所需数据: "ERP 数据", 预期证据: "明细", 责任角色: "audit-scientist", 前置依赖: [] }] }), "utf-8");
      } else if (requestId.startsWith("flow2-s2:plan:")) {
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN("100.00"), "utf-8");
      } else if (requestId.startsWith("flow2-s2:app:")) { // 返工路（align/rN）：整件改写
        writeFileSync(appendix, /^flow2-s2:app:r\d/.test(requestId) ? appRevised : appFirst, "utf-8");
      } else if (requestId.startsWith("flow2-s2:hrc:")) {
        writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN("100.00"), "utf-8");
      } else if (requestId.startsWith("flow2-s2:hrca:")) {
        writeFileSync(appendix, /g1r\d/.test(requestId) ? appRevised : APP_CLEAN, "utf-8");
      } else if (requestId.startsWith("flow2-scribe:")) {
        return { status: "done", conversationId: "c-scribe", answer: JSON.stringify({ done: true }) };
      } else { const _rb = handleReviewDispatch(agent, requestId, prompt); if (_rb) return { agent, ..._rb }; throw new Error(`意外派发：${requestId}`); } // A3 复核假回执
      return { status: "done", conversationId: `c-${requestId}`, answer: JSON.stringify({ done: true, gaps: [] }) };
  };
  const wrapped = withWritingContract(handler, {
    root, runDir, programs: PROG_ARR,
    sections: () => secOf(appFirst),
    planSections: (asp) => `${asp.节头}\n\n` + PROG_ARR.map((p) => `${p.id} ${p.事项名称}：核查订单与入库一致性，抽查金额 100.00 万元，执行明细见附表。`).join("\n") + "\n",
    unitsOf: writeUnits ? undefined : () => [], // writeUnits=false：单元展开全空 → compose 拒空 fail-closed
    merge: () => { const scripted = mergeAnswers.shift(); return scripted ? { status: "done", conversationId: "c-merge-scripted", answer: scripted } : null; },
  });
  deps.dispatch = async (run, agent, prompt, opts = {}) => { events.push({ kind: "dispatch", rid: opts.requestId }); return wrapped(run, agent, prompt, opts); };
  return {
    root, runDir, appendix, events, reviewOpts,
    run: (extra = []) => runFlow2S2(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", ...extra], deps),
    renders: () => events.filter((e) => e.kind === "render"),
    confirms: (tag) => syntheticConfirm(runDir, { stage: "S2", g: "G1", matter: `审计方案与程序确认｜批次 ${tag}`, approver: "op" }),
  };
}

test("顺序：人读机扫返工完成后才渲染出厂（渲染瞬间的源稿必须是返工后的成稿）", async (t) => {
  const f = fixture(t, { appFirst: APP_DIRTY });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true);
  const hrcaIdx = f.events.findIndex((e) => e.kind === "dispatch" && e.rid.startsWith("flow2-s2:hrca:"));
  assert.ok(hrcaIdx >= 0, "脏首稿须触发人读机扫返工");
  const firstRender = f.renders()[0];
  assert.ok(f.events.indexOf(firstRender) > hrcaIdx, "渲染发生在机扫返工之后");
  assert.ok(firstRender.appAtRender.includes("逐月核对"), "渲染时附表已是返工成稿，不是脏稿");
  assert.ok(!firstRender.appAtRender.includes("l1_text"));
  // 送审绑定：人审标签（回路组合后的返回值）含快照摘要，且快照绑定的是渲染后的出厂件字节
  const seen = f.reviewOpts.at(-1);
  assert.ok(seen.snapshot?.snapshotHash, "送审携带出厂件快照");
  assert.match(String(r.review.matterTag), /snap:/, "人审标签含快照摘要");
  assert.ok(String(r.review.matterTag).includes(seen.snapshot.snapshotHash), "标签内快照摘要即捕获值");
  const docxNow = readFileSync(join(f.root, "deliverables", "审计方案.docx"));
  const rec = seen.snapshot.artifacts.find((a) => a.file.endsWith("审计方案.docx"));
  assert.equal(rec.sha256, sha(docxNow), "快照绑定的是渲染后的出厂件字节");
});

test("绑定：无批次标签的人工确认不再算批准；带标签确认才批准", async (t) => {
  const f = fixture(t);
  const r1 = await f.run();
  assert.equal(r1.review?.awaitingClearance, true);
  assert.match(String(r1.review.matterTag), /snap:/, "停线须告知须携带的批次标签");
  syntheticConfirm(f.runDir, { stage: "S2", g: "G1", matter: "审计方案与程序确认", approver: "op" }); // 故意不带标签
  const r2 = await f.run();
  assert.notEqual(r2.review?.approved, true, "不带快照标签的旧式确认不得放行");
  f.confirms(r1.review.matterTag);
  const r3 = await f.run();
  assert.equal(r3.review?.approved, true);
  assert.equal(r3.review?.clearedBy, "human");
});

test("绑定：源稿/出厂件零变化的重跑不重复渲染（同版复用，快照稳定）", async (t) => {
  const f = fixture(t);
  const r1 = await f.run();
  f.confirms(r1.review.matterTag);
  const r2 = await f.run();
  assert.equal(r2.review?.approved, true);
  const n = f.renders().length;
  const r3 = await f.run();
  assert.equal(r3.review?.approved, true);
  assert.equal(f.renders().length, n, "同版重跑不再渲染（出厂件字节稳定，批准才稳定）");
});

test("绑定：G1 返工后重新走完整顺序（返工→机扫→重渲染→机检→新快照），旧确认对新版不命中", async (t) => {
  const f = fixture(t);
  const r1 = await f.run();
  const tag1 = r1.review.matterTag;
  f.confirms(tag1);
  assert.equal((await f.run()).review?.approved, true);
  mkdirSync(join(f.root, "反馈"), { recursive: true });
  writeFileSync(join(f.root, "反馈", "S2.md"), "附表按季口径改写。\n", "utf-8");
  const before = f.renders().length;
  const r2 = await f.run();
  assert.equal(r2.review?.awaitingClearance, true, "返工出新版后停线等重新确认");
  assert.notEqual(r2.review.matterTag, tag1, "新版新标签——旧批准不自动补新 hash");
  const appR = f.events.findIndex((e) => e.kind === "dispatch" && e.rid === "flow2-s2:app:r1");
  const rendersAfter = f.renders().filter((e) => f.events.indexOf(e) > appR);
  assert.ok(rendersAfter.length >= 3, "返工后三件出厂件重渲染");
  assert.ok(rendersAfter[0].appAtRender.includes("逐季核对"), "渲染的是返工成稿");
  assert.ok(f.renders().length > before);
  f.confirms(r2.review.matterTag);
  assert.equal((await f.run()).review?.approved, true, "新版经人确认后放行");
});

test("绑定：上游资料集合变化而源稿未变，旧确认同样失效（inputBindings 进标签）", async (t) => {
  const f = fixture(t);
  const r1 = await f.run();
  f.confirms(r1.review.matterTag);
  assert.equal((await f.run()).review?.approved, true);
  reg.demand(f.root, { name: "补充台账.xlsx", source: "被审计单位补交", status: "已到位" });
  const r3 = await f.run();
  assert.equal(r3.review?.awaitingClearance, true, "上游资料基线已变，旧批准不得放行");
  assert.notEqual(r3.review.matterTag, r1.review.matterTag);
});

test("绑定：出厂件被外部改写 → 检出与渲染记录不符 → 重渲染恢复批准版后才可能过", async (t) => {
  const f = fixture(t);
  const r1 = await f.run();
  f.confirms(r1.review.matterTag);
  assert.equal((await f.run()).review?.approved, true);
  const docx = join(f.root, "deliverables", "审计方案.docx");
  const good = readFileSync(docx);
  writeFileSync(docx, "被篡改的出厂件", "utf-8");
  const r3 = await f.run();
  assert.deepEqual(readFileSync(docx), good, "出厂件被恢复为批准版（渲染记录对账）");
  assert.equal(r3.review?.approved, true);
});

test("机读闸：单元展开全空即 fail-closed 停线（定稿拒空，不准拖到渲染期报错）", async (t) => {
  const f = fixture(t, { writeUnits: false });
  await assert.rejects(f.run(), /单元定稿 FAIL|多储合成 FAIL|执行单元清单机读闸 FAIL/);
});

test("绑定：已批准后 MD 工作记录被改写 ⇒ 出厂件随渲染改变 ⇒ 旧确认不命中", async (t) => {
  const f = fixture(t);
  const r1 = await f.run();
  f.confirms(r1.review.matterTag);
  assert.equal((await f.run()).review?.approved, true);
  writeFileSync(f.appendix, APP_DIRTY, "utf-8"); // 外部改写工作记录（内容派生渲染 ⇒ 出厂件字节必变）
  const r3 = await f.run();
  assert.equal(r3.review?.approved !== true, true, "出厂件已非批准版，不得沿用旧确认");
});

// ── 真实渲染层（真 python + 仓内生产渲染器；不用假件）──
const REPO = join(process.cwd());
test("真实渲染：改金额后 Word 实际改变；未重渲染被机检检出", async (t) => {
  const base = mkdtempSync(join(PARENT, "s2-real-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  mkdirSync(join(runDir, "中间稿"), { recursive: true }); // md 源稿落 runDir 中间稿（2026-11-25 裁定）
  mkdirSync(join(root, "deliverables"), { recursive: true });
  const programs = JSON.parse(PROGRAMS).programs, units = JSON.parse(UNITS).units;
  writeFileSync(join(root, "deliverables", "programs.json"), PROGRAMS, "utf-8");
  writeFileSync(join(root, "deliverables", "units.json"), UNITS, "utf-8");
  const md = join(runDir, "中间稿", "审计方案.md"), docx = join(root, "deliverables", "审计方案.docx");
  const appMd = join(runDir, "中间稿", "附表.md"), appXlsx = join(root, "deliverables", "方案附表.xlsx");
  const procXlsx = join(root, "deliverables", "审计程序明细.xlsx");
  // 三件套同版渲染（机检验收的是整套出厂件，缺件即 FAIL）
  const renderAll = async () => {
    writeFileSync(appMd, APP_CLEAN, "utf-8");
    for (const [script, args] of [
      ["render-plan-docx.py", [md, docx]],
      ["render-appendix-xlsx.py", [appMd, appXlsx]],
      ["render-procedures-xlsx.py", [root, procXlsx]],
    ]) {
      const r = await spawnPyCapture(join(REPO, "scripts", script), args, { cwd: root });
      assert.equal(r.code, 0, `真渲染 ${script}：${r.text.slice(-200)}`);
    }
  };
  writeFileSync(md, PLAN("100.00"), "utf-8");
  await renderAll();
  // 机检通过（真实读取 docx 内容对源稿）
  assert.doesNotThrow(() => s2OfficeInspect(root, runDir, { programs, units }));
  // 改金额不重渲染：机检必须检出"出厂件落后于源稿"
  writeFileSync(md, PLAN("800.00"), "utf-8");
  assert.throws(() => s2OfficeInspect(root, runDir, { programs, units }), /出厂件机检 FAIL/, "改了 MD 不重渲染不得蒙混");
  // 重渲染后：docx 实际含新金额、不含旧金额
  const r2 = await spawnPyCapture(join(REPO, "scripts", "render-plan-docx.py"), [md, docx], { cwd: root });
  assert.equal(r2.code, 0);
  assert.doesNotThrow(() => s2OfficeInspect(root, runDir, { programs, units }));
  const text = s2OfficeInspect.extractDocxText(readFileSync(docx));
  assert.ok(text.includes("800.00"), "Word 文本含新金额");
  assert.ok(!text.includes("100.00"), "Word 文本不再含旧金额");
});

test("真实渲染：附表加节/程序加条后 Excel 与程序明细实际改变", async (t) => {
  const base = mkdtempSync(join(PARENT, "s2-real-app-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  mkdirSync(join(runDir, "中间稿"), { recursive: true }); // md 源稿落 runDir 中间稿（2026-11-25 裁定）
  mkdirSync(join(root, "deliverables"), { recursive: true });
  const programs = JSON.parse(PROGRAMS).programs, units = JSON.parse(UNITS).units;
  writeFileSync(join(root, "deliverables", "programs.json"), PROGRAMS, "utf-8");
  writeFileSync(join(root, "deliverables", "units.json"), UNITS, "utf-8");
  // 三件套齐全是机检前提（缺件即 FAIL）——本测试主角是附表/明细，方案件随渲染
  writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN("100.00"), "utf-8");
  assert.equal((await spawnPyCapture(join(REPO, "scripts", "render-plan-docx.py"), [join(runDir, "中间稿", "审计方案.md"), join(root, "deliverables", "审计方案.docx")], { cwd: root })).code, 0);
  const appMd = join(runDir, "中间稿", "附表.md"), appXlsx = join(root, "deliverables", "方案附表.xlsx");
  writeFileSync(appMd, APP_CLEAN, "utf-8");
  assert.equal((await spawnPyCapture(join(REPO, "scripts", "render-appendix-xlsx.py"), [appMd, appXlsx], { cwd: root })).code, 0);
  const procXlsx = join(root, "deliverables", "审计程序明细.xlsx");
  assert.equal((await spawnPyCapture(join(REPO, "scripts", "render-procedures-xlsx.py"), [root, procXlsx], { cwd: root })).code, 0);
  const sheets1 = s2OfficeInspect.xlsxSheets(readFileSync(appXlsx));
  assert.deepEqual(sheets1.sort(), ["T13 程序执行明细", "前言"].sort(), "附表 sheet 与 md 节一一对应");
  assert.equal(s2OfficeInspect.sheetRows(readFileSync(procXlsx), "程序总览"), 1, "一程序一行");
  assert.equal(s2OfficeInspect.sheetRows(readFileSync(procXlsx), "程序执行明细"), 1, "一单元一行");
  // 加程序：programs/units 各加一条 → 明细实际变
  const p2 = { programs: [...programs, { id: "P002", 事项名称: "采购程序符合性", 责任角色: "contract-analyst", 前置依赖: [], 风险依据: "自测" }] };
  const u2 = { units: [...units, { unitId: "P002-U1", programId: "P002", 所属程序名称: "采购程序符合性", 前置依赖: [], 输入素材: "审批记录", 验收口径: "审批链完整", 产物: "检查底稿" }] };
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify(p2), "utf-8");
  writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify(u2), "utf-8");
  assert.throws(() => s2OfficeInspect(root, runDir, { programs: p2.programs, units: u2.units }), /出厂件机检 FAIL/, "程序加了没重渲染不得蒙混");
  // 重渲染受影响的件：程序明细 + 方案（正文须覆盖 P002）
  writeFileSync(join(runDir, "中间稿", "审计方案.md"), PLAN("100.00") + "P002 采购程序符合性：抽样检查审批链，执行明细见附表。\n", "utf-8");
  assert.equal((await spawnPyCapture(join(REPO, "scripts", "render-plan-docx.py"), [join(runDir, "中间稿", "审计方案.md"), join(root, "deliverables", "审计方案.docx")], { cwd: root })).code, 0);
  assert.equal((await spawnPyCapture(join(REPO, "scripts", "render-procedures-xlsx.py"), [root, procXlsx], { cwd: root })).code, 0);
  assert.equal(s2OfficeInspect.sheetRows(readFileSync(procXlsx), "程序总览"), 2, "程序明细实际改变");
  assert.equal(s2OfficeInspect.sheetRows(readFileSync(procXlsx), "程序执行明细"), 2);
  assert.doesNotThrow(() => s2OfficeInspect(root, runDir, { programs: p2.programs, units: u2.units }));
});

test("全链真渲染冒烟：假派发+真渲染+真机扫+真机检 → 快照送审 → 带标签人工确认通过", async (t) => {
  const f = fixture(t, { realRender: true, realGates: true });
  const r1 = await f.run();
  assert.equal(r1.review?.awaitingClearance, true, JSON.stringify(r1.review ?? r1));
  assert.match(String(r1.review.matterTag), /snap:/);
  for (const rel of ["deliverables/审计方案.docx", "deliverables/方案附表.xlsx", "deliverables/审计程序明细.xlsx"]) {
    const buf = readFileSync(join(f.root, rel));
    assert.equal(buf.subarray(0, 2).toString("latin1"), "PK", `${rel} 须为真实 Office 件`);
  }
  const docxText = s2OfficeInspect.extractDocxText(readFileSync(join(f.root, "deliverables", "审计方案.docx")));
  assert.ok(docxText.includes("P001") && docxText.includes("100.00"), "Word 正文与源稿同版");
  f.confirms(r1.review.matterTag);
  const r2 = await f.run();
  assert.equal(r2.review?.approved, true);
  assert.equal(r2.review?.clearedBy, "human");
});

// ── 完成契约接入 S2 派单器（2026-11-28，docs/普通Pi会话编排_详细解决方案.md C1/C4）──
// 会话正常结束 ≠ 任务完成：merge 回执 done:false、或回执 done:true 但声明的 programs.json 没落盘 → 不得记 done。
test("完成契约：merge 回执 done:false → 不记 done、换号重派；-r1 做完 → 流程照常走到送审", async (t) => {
  const f = fixture(t, { mergeAnswers: [JSON.stringify({ segment: "flow2-s2-merge", done: false, reason: "只合并了一部分" })] });
  const r = await f.run();
  assert.equal(r.review?.awaitingClearance, true, "换号后做完，线不停");
  const merges = listJobs(f.runDir).filter((j) => j.jobId.startsWith("flow2-s2:merge:"));
  const base = merges.find((j) => !/-r\d+$/.test(j.jobId));
  const r1 = merges.find((j) => j.jobId === `${base.jobId}-r1`);
  assert.equal(base.status, "failed", "诚实回执 done:false 不得记 done");
  assert.match(base.failReason ?? "", /契约违约.*receipt-false/);
  assert.equal((base.receipts ?? []).some((x) => x.gate === "dispatch" && x.status === "done"), false, "无 dispatch-done 回执");
  assert.equal(r1?.status, "done", "-r1 记 done");
  assert.equal(f.events.filter((e) => e.kind === "dispatch" && e.rid.startsWith("flow2-s2:merge:")).length, 2, "恰好重派一次");
});

test("完成契约：merge 假 done:true 但 programs.json 没落盘 → 同因两次即停线转人工，全程无一记 done", async (t) => {
  const f = fixture(t, { mergeAnswers: [1, 2].map(() => JSON.stringify({ segment: "flow2-s2-merge", programs: 1, done: true })) });
  let err = null;
  await f.run().catch((e) => { err = e; });
  assert.ok(err && err.code === "CONTRACT_VIOLATION", `须以契约违约停线：${err?.code} ${err?.message}`);
  assert.match(err.message, /artifact-missing/);
  assert.match(err.message, /同因连败/);
  const merges = listJobs(f.runDir).filter((j) => j.jobId.startsWith("flow2-s2:merge:"));
  assert.equal(merges.length, 2, "只跑两次，不烧第三次");
  assert.ok(merges.every((j) => j.status === "failed" && !(j.receipts ?? []).some((x) => x.gate === "dispatch" && x.status === "done")), "无一记 done、无 dispatch-done 回执");
});
