// S4 复核环缺陷分流回归（2026-12-02 用户裁定：提取层缺陷列审计限制不返工，底稿缺陷照常返工，闸不减）。
// 实案背景：fresh run S4G 复核环把提取层缺陷（2024 1-3月提取失效/9月合计误读/引擎底表未同步影像/源件杂字符）
// 当底稿可治缺陷反复 rework，~7.9h 三轮预算耗尽仍走现件 S5。本套件钉分流语义与防误分流判据。
// 形态照 s4-rework-test：假 host 零模型 + xlsx-paper-fixture 真 Excel。
import { syntheticConfirm } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S4 } from "../scripts/flow2-s4.mjs";
import { acquire } from "../src/control.mjs";
import * as dr from "../src/defect-registry.mjs";
import * as ip from "../src/issue-package.mjs";
import { classifyDefectLayer, isSourceRef, effectiveBlocking } from "../src/defect-triage.mjs";
import { paperRel, writePaper, paperText } from "./xlsx-paper-fixture.mjs";
import { findingsAnswer } from "./findings-fixture.mjs"; // 交付 redesign：并归段共享夹具

const GOOD_NOTE = "合同与原始凭证一致，保证金少记1000元，证据第1页";
const SRC_REL = "资料/结算单/2024年1-3月结算单.pdf"; // 源件影像（提取层缺陷的 sourceRef/影像定值依据）
const CHECKLIST = join("analysis", "核查清单.md");
const LIMITATIONS = join("analysis", "审计限制清单.md");

// 提取层缺陷检查项（实案形态：OCR 提取失效＋合计误读，根子在解析不在底稿）
const extractionItem = (extra = {}) => ({
  checkId: "V-EXTRACT", level: "P1", issueId: "ISS-A",
  text: "2024年1-3月结算单提取失效（OCR垃圾件0行）；9月合计误读2998600，影像定值299860",
  layer: "extraction", sourceRef: SRC_REL, ...extra,
});
const verifiedImage = { imageCheck: { verified: true, ref: SRC_REL } };

function fixture(t, options = {}) {
  const base = mkdtempSync(join(tmpdir(), "s4-triage-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  for (const dir of [root, runDir, join(root, "materials", "ISS-A"), join(root, "evidence"), join(root, "deliverables"), join(root, "analysis"), join(root, "资料", "结算单")]) mkdirSync(dir, { recursive: true });
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  writeFileSync(join(root, "evidence", "a.txt"), "自测原始凭证");
  writeFileSync(join(root, SRC_REL), "fake-source-image-bytes"); // 源件影像占位（机器判据只验存在性与路径归属）
  writeFileSync(join(root, "materials", "ISS-A", "manifest.json"), JSON.stringify({ issueId: "ISS-A", programId: "P01", revision: 1, facts: "自测保证金少记1000元", evidence: [{ file: "evidence/a.txt" }], details: [{ table: "原始记录", rows: 1, columns: ["编号", "金额"] }], trail: [{ read: "自测凭证第1页", conclusion: "保证金少记1000元" }] }));
  writeFileSync(join(root, "materials", "ISS-A", "detail.jsonl"), JSON.stringify({ table: "原始记录", 编号: "A1", 金额: 1000 }) + "\n");
  const fragments = join(root, "fragments.json");
  writeFileSync(fragments, JSON.stringify([{ issueId: "ISS-A", programId: "P01", facts: "自测保证金少记1000元", evidence: [{ file: "evidence/a.txt" }] }]));
  if (options.mixed) {
    mkdirSync(join(root, "materials", "ISS-B"));
    const manifest = JSON.parse(readFileSync(join(root, "materials", "ISS-A", "manifest.json"), "utf-8"));
    writeFileSync(join(root, "materials", "ISS-B", "manifest.json"), JSON.stringify({ ...manifest, issueId: "ISS-B" }));
    writeFileSync(join(root, "materials", "ISS-B", "detail.jsonl"), readFileSync(join(root, "materials", "ISS-A", "detail.jsonl")));
    const items = JSON.parse(readFileSync(fragments, "utf-8"));
    writeFileSync(fragments, JSON.stringify([...items, { ...items[0], issueId: "ISS-B" }]));
  }
  const paper = join(root, paperRel("ISS-A"));
  const calls = [], reviewOpts = [];
  let verifierCalls = 0, reworkCalls = 0, reviews = 0;
  const deps = {
    openRun: async () => ({ runDir, cwd: root, ctx: {}, close: async () => {} }),
    paperProbes: async () => [], // A1 必需能力桩（假探针零命中，等价旧 if(deps.paperProbes) 跳过）
    answerText: async (_run, settled) => settled.answer,
    spawnPy: async (script, argv) => {
      const out = argv.find((a) => /\.(docx|xlsx)$/i.test(String(a)));
      if (typeof out === "string") { mkdirSync(join(out, ".."), { recursive: true }); writeFileSync(out, "fake-render-placeholder", "utf-8"); }
      return { code: 0, text: "OK fake", out: "OK fake", err: "" };
    },
    reviewDeliverable: async (run, o) => { reviews++; reviewOpts.push(o); return options.reviewDeliverable ? options.reviewDeliverable(run, o) : { awaitingClearance: true }; },
    dispatch: async (_run, agent, prompt, { requestId } = {}) => {
      calls.push({ agent, prompt, requestId });
      let answer;
      if (requestId.startsWith("flow2-s4:merge:")) {
        const text = "自测保证金少记1000元；已逐项核对合同和原始凭证，证据定位为evidence/a.txt第1页";
        mkdirSync(join(root, "analysis"), { recursive: true });
        writeFileSync(join(root, "analysis", "问题清单候选.md"), `# 自测问题清单候选\n\n- L-ISS-A｜${text}\n${options.mixed ? `- L-ISS-B｜${text}\n` : ""}`);
        answer = { done: true, rows: [{ issueId: "ISS-A", rowId: "L-ISS-A", text }, ...(options.mixed ? [{ issueId: "ISS-B", rowId: "L-ISS-B", text }] : [])] };
      } else if (requestId.startsWith("flow2-s4:wp:")) {
        const wps = [];
        if (prompt.includes("ISS-A（")) wps.push({ issueId: "ISS-A", wpId: "WP-ISS-A", file: writePaper(root, "ISS-A", options.badPaper ? "待修复；原始凭证金额1000元；本件仅供自动测试" : GOOD_NOTE) });
        if (options.mixed && prompt.includes("ISS-B（")) wps.push({ issueId: "ISS-B", wpId: "WP-ISS-B", file: writePaper(root, "ISS-B", GOOD_NOTE) });
        answer = { done: true, wps };
      } else if (requestId.startsWith("flow2-s4:rework:")) {
        reworkCalls++;
        if (options.repair !== false) writePaper(root, "ISS-A", GOOD_NOTE);
        answer = { done: true };
      } else if (requestId.startsWith("flow2-s4:verify:")) {
        const line = prompt.split("\n").find((value) => value.startsWith("验收对象版本："));
        const coverage = line ? JSON.parse(line.slice("验收对象版本：".length)) : [];
        if (agent === "qa-gatekeeper") answer = { done: true, coverage, fail_items: options.qaItems ? options.qaItems({ verifierCalls, reworkCalls }) : [] };
        else {
          verifierCalls++;
          const paperBad = paperText(paper).includes("待修复");
          const wpItem = { checkId: "V-A", level: "P1", issueId: "ISS-A", owner: "working-paper-writer", text: "核对明细仍含待修复文字，须以原始凭证重写" };
          const checks = options.checks ? options.checks({ verifierCalls, reworkCalls, paperBad, wpItem }) : (paperBad ? [wpItem] : []);
          answer = { done: true, coverage, checks };
        }
      } else {
        const fx = findingsAnswer({ requestId, prompt, root }); // 交付 redesign：并归段共享夹具
        { const _rb = handleReviewDispatch(agent, requestId, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执
        if (!fx) throw new Error(`意外自测派发：${requestId}`);
        answer = fx;
      }
      return { status: "done", conversationId: `test-${requestId}`, answer: JSON.stringify(answer) };
    },
    abandonRequest: async () => "idle",
  };
  return {
    root, runDir, paper, calls, reviewOpts, fragments,
    run: () => runFlow2S4(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-json", fragments], deps),
    counts: () => ({ verifierCalls, reworkCalls, reviews }),
    defects: () => [...dr.readDefects(runDir).defects.values()],
  };
}

test("提取层缺陷＋关键数影像定值核验：不返工、不阻断、列审计限制清单随G4披露，包照常可送审", async (t) => {
  const f = fixture(t, { checks: () => [extractionItem(verifiedImage)] });
  const result = await f.run();
  assert.equal(f.counts().reworkCalls, 0, "提取层缺陷不得进底稿返工循环");
  assert.equal(f.counts().verifierCalls, 1, "影像定值核验通过一轮即放行，不烧复核预算");
  assert.notEqual(result.awaitingRework, true, "不停线待返工");
  assert.deepEqual(result.capped, []);
  const d = f.defects().find((x) => x.checkId === "V-EXTRACT");
  assert.equal(d.layer, "extraction");
  assert.equal(d.imageVerified, true);
  assert.equal(d.blocking, false, "关键数影像定值通过的提取层缺陷不阻断出报告");
  assert.equal(d.owner, "doc-extractor", "提取层归口档案，不归底稿写手");
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").state, "可送审");
  assert.ok(!f.calls.some((c) => c.requestId.startsWith("flow2-s4:rework:")), "不得派任何返工任务");
  const lim = readFileSync(join(f.root, LIMITATIONS), "utf-8");
  assert.ok(lim.includes(d.defectId) && lim.includes("影像定值") && lim.includes(SRC_REL), "审计限制清单须显形缺陷/源件/影像定值依据");
  assert.ok(f.reviewOpts.at(-1).deliverables.includes(LIMITATIONS), "审计限制清单须随G4送人工披露");
});

test("提取层缺陷未核验：不返工、保持阻断待人工补证，立即转待裁随G4（不烧三轮），不拖好包", async (t) => {
  const f = fixture(t, { mixed: true, checks: () => [extractionItem()], reviewDeliverable: async (run) => ({ approved: true, decision: syntheticConfirm(run.runDir, { stage: "S4", g: "G4", matter: "合成 G4 批准（夹具）", approver: "op" }).d, clearedBy: "human" }) });
  const result = await f.run();
  assert.equal(f.counts().reworkCalls, 0, "未核验的提取层缺陷也不返工（待人工补证）");
  assert.equal(f.counts().verifierCalls, 1, "只剩提取层阻断项即转待裁，不开第二三轮白烧");
  assert.notEqual(result.awaitingRework, true, "按 capped 同等语义随G4交人工，不停线");
  assert.deepEqual(result.capped, ["ISS-A"]);
  const d = f.defects().find((x) => x.checkId === "V-EXTRACT");
  assert.equal(d.layer, "extraction");
  assert.equal(d.blocking, true, "未核验保持阻断——闸不减");
  assert.equal(d.status, "awaiting-human");
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").state, "需返工");
  assert.equal(ip.currentApproval(f.runDir, "PKG-ISS-A"), null, "未决问题不随批准送审");
  assert.ok(["可送审", "人工已审改"].includes(ip.getPackage(f.runDir, "PKG-ISS-B").state), "好包不受提取层缺陷拖累");
  assert.ok(ip.currentApproval(f.runDir, "PKG-ISS-B"), "好包照常批准");
  const lim = readFileSync(join(f.root, LIMITATIONS), "utf-8");
  assert.ok(lim.includes("待人工补证"), "未核验项标待人工补证");
  const chk = readFileSync(join(f.root, CHECKLIST), "utf-8");
  assert.ok(chk.includes(d.defectId) && chk.includes("不返工"), "核查清单待裁段须含提取层分流提示");
  assert.ok(f.reviewOpts.at(-1).deliverables.includes(CHECKLIST) && f.reviewOpts.at(-1).deliverables.includes(LIMITATIONS));
});

test("底稿自身缺陷（缺省layer）照常定向返工，双复核通过才关闭——闸不减回归", async (t) => {
  const f = fixture(t, { badPaper: true });
  const result = await f.run();
  assert.equal(f.counts().reworkCalls, 1, "底稿缺陷须进既有返工环");
  assert.equal(result.review?.awaitingClearance, true);
  const d = f.defects().find((x) => x.checkId === "V-A");
  assert.equal(d.status, "closed");
  assert.notEqual(d.layer, "extraction");
  assert.ok(!existsSync(join(f.root, LIMITATIONS)), "纯底稿缺陷不产生审计限制清单");
});

test("防误分流①：sourceRef 指向底稿/不存在/缺失 → 打回底稿层照常返工", async (t) => {
  for (const [name, item] of [
    ["指向底稿", extractionItem({ ...verifiedImage, sourceRef: paperRel("ISS-A"), imageCheck: { verified: true, ref: paperRel("ISS-A") } })],
    ["源件不存在", extractionItem({ ...verifiedImage, sourceRef: "资料/不存在.pdf" })],
    ["缺sourceRef", (() => { const { sourceRef, ...rest } = extractionItem(verifiedImage); return rest; })()],
  ]) {
    const f = fixture(t, { checks: () => [item] });
    await f.run();
    assert.ok(f.counts().reworkCalls >= 1, `${name}：伪装提取层须被打回返工`);
    const d = f.defects().find((x) => x.checkId === "V-EXTRACT");
    assert.notEqual(d.layer, "extraction", `${name}：不得登记为提取层`);
    assert.ok(d.text.includes("分流打回底稿层"), `${name}：打回原因留痕`);
    assert.ok(!existsSync(join(f.root, LIMITATIONS)), `${name}：打回项不进审计限制清单`);
  }
});

test("防误分流②：owner为底稿写手/机读INVALID检查项声明提取层 → 恒底稿层", async (t) => {
  const f = fixture(t, { checks: () => [extractionItem({ ...verifiedImage, owner: "working-paper-writer" })] });
  await f.run();
  assert.ok(f.counts().reworkCalls >= 1, "本段作者可治＝底稿缺陷，须返工");
  assert.notEqual(f.defects().find((x) => x.checkId === "V-EXTRACT").layer, "extraction");
  // 机读检查项（装配复验/探针）声明提取层：分类器恒底稿层
  const root = f.root;
  const t1 = classifyDefectLayer({ checkId: "INVALID-ASSEMBLY", level: "P1", text: "x", layer: "extraction", sourceRef: SRC_REL, imageCheck: { verified: true, ref: SRC_REL } }, { projectRoot: root });
  assert.equal(t1.layer, "workpaper");
  assert.ok(t1.reason);
});

test("防误分流③：先登记底稿层后改口提取层 → 身份级拒绝，返工照旧到上限", async (t) => {
  const f = fixture(t, {
    badPaper: true, repair: false,
    checks: ({ verifierCalls, wpItem }) => verifierCalls === 1 ? [wpItem] : [{ ...wpItem, ...extractionItem(verifiedImage), checkId: "V-A", owner: "doc-extractor" }],
    reviewDeliverable: async (run) => ({ approved: true, decision: syntheticConfirm(run.runDir, { stage: "S4", g: "G4", matter: "合成 G4 批准（夹具）", approver: "op" }).d, clearedBy: "human" }),
  });
  const result = await f.run();
  const d = f.defects().find((x) => x.checkId === "V-A");
  assert.notEqual(d.layer, "extraction", "已登记底稿层的缺陷不得改口提取层逃避返工");
  assert.equal(d.blocking, true);
  assert.equal(f.counts().reworkCalls, 2, "返工环照旧（3轮复核2次返工）");
  assert.deepEqual(result.capped, ["ISS-A"]);
});

test("提取层未核验→人工关闭后补影像定值核验：复发项非阻断放行，全程零返工", async (t) => {
  const state = { verified: false };
  const f = fixture(t, { checks: () => [extractionItem(state.verified ? verifiedImage : {})] });
  const first = await f.run();
  assert.deepEqual(first.capped, ["ISS-A"]);
  assert.equal(f.counts().reworkCalls, 0);
  // 人工补证期间关闭旧缺陷（人工裁定通道，照 s4-rework-test 口径直写终态记录）
  const file = join(f.runDir, "defects.jsonl");
  for (const d of dr.listOpen(f.runDir, { objectId: "pkg:PKG-ISS-A" })) {
    writeFileSync(file, readFileSync(file, "utf-8") + JSON.stringify({ op: "defect", defect: { ...d, status: "closed", history: [...d.history, { from: d.status, to: "closed", note: "人工补证核验" }] } }) + "\n");
  }
  state.verified = true;
  const second = await f.run();
  assert.equal(f.counts().reworkCalls, 0, "补核验路径也不返工");
  assert.deepEqual(second.capped, []);
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").state, "可送审");
  const successor = f.defects().filter((x) => x.checkId === "V-EXTRACT").at(-1);
  assert.equal(successor.layer, "extraction");
  assert.equal(successor.blocking, false);
  assert.ok(readFileSync(join(f.root, LIMITATIONS), "utf-8").includes("影像定值"));
});

test("提取层与底稿缺陷并存：底稿缺陷返工修复，提取层留限制不互相拖累", async (t) => {
  const f = fixture(t, { badPaper: true, checks: ({ paperBad, wpItem }) => [...(paperBad ? [wpItem] : []), extractionItem(verifiedImage)] });
  const result = await f.run();
  assert.equal(f.counts().reworkCalls, 1, "只返工底稿缺陷");
  assert.equal(result.review?.awaitingClearance, true);
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").state, "可送审");
  const wp = f.defects().find((x) => x.checkId === "V-A");
  const ex = f.defects().find((x) => x.checkId === "V-EXTRACT");
  assert.equal(wp.status, "closed");
  assert.equal(ex.layer, "extraction");
  assert.equal(ex.blocking, false);
  assert.ok(readFileSync(join(f.root, LIMITATIONS), "utf-8").includes(ex.defectId));
});

test("审计限制清单幂等：重跑不重复追加，段外内容保留", async (t) => {
  const f = fixture(t, { checks: () => [extractionItem(verifiedImage)] });
  await f.run();
  const d = f.defects().find((x) => x.checkId === "V-EXTRACT");
  const file = join(f.root, LIMITATIONS);
  writeFileSync(file, readFileSync(file, "utf-8") + "\n# 人工附记\n- 补证安排\n");
  await f.run();
  const text = readFileSync(file, "utf-8");
  assert.equal(text.split(d.defectId).length - 1, 1, "重跑不重复登记行");
  assert.ok(text.includes("# 人工附记"), "段后人工内容不得被截掉");
});

test("分类器通用性（纯函数，不依赖项目形态）", (t) => {
  const base = mkdtempSync(join(tmpdir(), "s4-triage-unit-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, "extracted"), { recursive: true });
  mkdirSync(join(base, "analysis", "底稿"), { recursive: true });
  mkdirSync(join(base, "deliverables"), { recursive: true });
  writeFileSync(join(base, "extracted", "settle.md"), "x");
  writeFileSync(join(base, "analysis", "底稿", "底稿_ISS-A_事项.xlsx"), "x");
  writeFileSync(join(base, "deliverables", "问题清单.xlsx"), "x");
  const ok = { layer: "extraction", sourceRef: "extracted/settle.md" };
  assert.equal(classifyDefectLayer(ok, { projectRoot: base }).layer, "extraction");
  assert.equal(classifyDefectLayer({ ...ok, sourceRef: "extracted\\settle.md" }, { projectRoot: base }).layer, "extraction", "Windows 反斜杠路径同口径");
  assert.equal(classifyDefectLayer({ ...ok, sourceRef: join(base, "extracted", "settle.md") }, { projectRoot: base }).layer, "workpaper", "绝对路径拒");
  assert.equal(classifyDefectLayer({ ...ok, sourceRef: "../outside.md" }, { projectRoot: base }).layer, "workpaper", "越根界拒");
  assert.equal(classifyDefectLayer({ ...ok, sourceRef: "analysis/底稿/底稿_ISS-A_事项.xlsx" }, { projectRoot: base }).layer, "workpaper", "底稿路径拒");
  assert.equal(classifyDefectLayer({ ...ok, sourceRef: "deliverables/问题清单.xlsx" }, { projectRoot: base }).layer, "workpaper", "交付件路径拒");
  assert.equal(classifyDefectLayer({ checkId: "V-1", level: "P1", text: "x" }, { projectRoot: base }).layer, "workpaper", "缺省＝底稿层（向后兼容）");
  assert.equal(classifyDefectLayer({ ...ok, layer: "workpaper" }, { projectRoot: base }).layer, "workpaper");
  const v = classifyDefectLayer({ ...ok, imageCheck: { verified: true, ref: "extracted/settle.md" } }, { projectRoot: base });
  assert.equal(v.imageVerified, true);
  assert.equal(classifyDefectLayer({ ...ok, imageCheck: { verified: true, ref: "extracted/无.md" } }, { projectRoot: base }).imageVerified, false, "影像依据不存在＝未核验");
  assert.equal(classifyDefectLayer({ ...ok, imageCheck: { verified: false, ref: "extracted/settle.md" } }, { projectRoot: base }).imageVerified, false);
  assert.equal(classifyDefectLayer({ ...ok, imageCheck: { verified: true, ref: "analysis/底稿/底稿_ISS-A_事项.xlsx" } }, { projectRoot: base }).imageVerified, false, "影像依据指向底稿＝未核验");
  assert.equal(isSourceRef(base, "extracted/settle.md"), true);
  assert.equal(isSourceRef(base, ""), false);
  assert.equal(isSourceRef(base, null), false);
  // effectiveBlocking：提取层已核验不阻断；未核验/底稿层按级别原判（闸不减）
  const P1 = { level: "P1" };
  assert.equal(effectiveBlocking(P1, { layer: "extraction", imageVerified: true }, dr.isBlocking), false);
  assert.equal(effectiveBlocking(P1, { layer: "extraction", imageVerified: false }, dr.isBlocking), true);
  assert.equal(effectiveBlocking(P1, { layer: "workpaper", imageVerified: false }, dr.isBlocking), true);
  assert.equal(effectiveBlocking({ level: "P2" }, { layer: "workpaper" }, dr.isBlocking), false);
});

test("登记/迁移分层语义（registry 级）： verified 提取层非阻断、后补核验降阻断留痕、workpaper 不可改口", (t) => {
  const base = mkdtempSync(join(tmpdir(), "s4-triage-reg-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(base, { recursive: true });
  const opts = { objectId: "pkg:PKG-X", objectVersion: "v1", source: "verifier:s4", stage: "S4", owner: "doc-extractor" };
  // verified 提取层：P1 也非阻断
  const r1 = dr.registerFromReceipt(base, { checkId: "E-1", level: "P1", text: "提取失效", sourceRef: "资料/x.pdf" }, { ...opts, layer: "extraction", imageVerified: true });
  assert.equal(r1.defect.blocking, false);
  assert.equal(r1.defect.layer, "extraction");
  assert.equal(r1.defect.sourceRef, "资料/x.pdf");
  // 未核验提取层：阻断；后补核验（同对象新证据）降阻断并留 history 痕
  const r2 = dr.registerFromReceipt(base, { checkId: "E-2", level: "P1", text: "合计误读" }, { ...opts, layer: "extraction", imageVerified: false });
  assert.equal(r2.defect.blocking, true);
  const r3 = dr.registerFromReceipt(base, { checkId: "E-2", level: "P1", text: "合计误读（影像已核验）" }, { ...opts, layer: "extraction", imageVerified: true });
  assert.equal(r3.defect.blocking, false);
  assert.ok(r3.defect.history.some((h) => String(h.note).includes("影像定值核验通过")));
  assert.equal(r3.defect.status, "open", "降阻断不销项");
  // workpaper 登记后改口提取层：拒绝
  const r4 = dr.registerFromReceipt(base, { checkId: "W-1", level: "P1", text: "装配缺陷" }, { ...opts, owner: "working-paper-writer", layer: "workpaper" });
  const r5 = dr.registerFromReceipt(base, { checkId: "W-1", level: "P1", text: "装配缺陷（改口提取层）" }, { ...opts, layer: "extraction", imageVerified: true });
  assert.notEqual(r5.defect.layer, "extraction");
  assert.equal(r5.defect.blocking, true, "改口不得解除阻断");
  // legacy 无 layer 缺陷同样不得改口
  const r6 = dr.registerFromReceipt(base, { checkId: "L-1", level: "P1", text: "旧缺陷" }, opts);
  const r7 = dr.registerFromReceipt(base, { checkId: "L-1", level: "P1", text: "旧缺陷（改口）" }, { ...opts, layer: "extraction", imageVerified: true });
  assert.notEqual(r7.defect.layer, "extraction");
  assert.equal(r7.defect.blocking, true);
  assert.equal(r4.defect.layer, "workpaper");
  assert.equal(r6.defect.layer, null, "legacy 缺省不打标签（回放兼容）");
});