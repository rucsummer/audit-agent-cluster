// flow-v2 S4 成套段 selftest（零模型：mkdtemp 夹具 + 假 host/假 dispatch + reviewDeliverable 间谍走真 review flow-v2 strict）
// 验收点覆盖：
//   J08  已证实问题片段一入目录即登记成套（首跑后包已存在）
//   J09  半套（scribe 缺清单行）→ 机读闸停线，G4 零调用
//   J10  正常批：清单↔底稿↔回执齐套 → 可送审 → G4 联合停点（整批只停一次）
//   J11  G4 审改反馈 → issueRevision 换版、旧批准失效、清单底稿同版再生重验后再送审
//   J14  零问题分支（真实覆盖/证否/待核）+ 追加问题（新片段入批，G4 重停）
//   E01  跨段缺陷归口：owner=分析角色 + job-ledger 可执行任务（deps=复核任务），依赖未过 G4 不解锁
//   E04  影响范围可证明→局部重验；不可证明→扩大复核整批并留痕
//   D01  P3 非阻断缺陷登记留痕不阻断本包（有去向=triage）
//   D08  返工停线：复核 fail 包转需返工、缺陷保持开放，重跑幂等
//   BUG-7 受理后从未执行完（无 dispatch-done 回执的 failed，如被契约硬超时掐断）→ 重跑换 -rN 号重派，
//         旧号 failed 原留痕不动（终态不可逆）；再重跑按轮次后缀+同规格匹配复用 r1，不开新轮；
//         有执行回执的 failed 拒自动重派（防重复执行）
//   WP-C  候选 md 挪 analysis/（中间件）；主清单定稿渲染 deliverables/问题清单.xlsx 人读交付件，渲染失败 GATE 停线
// 运行：node scripts/flow2-s4-selftest.mjs
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "../tests/synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "../tests/review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runFlow2S4, batchTag, freezeFragment } from "./flow2-s4.mjs";
import { demoteJob } from "../src/completion-contract.mjs";
import { acquire } from "../src/control.mjs";
import { humanConfirm } from "../src/gates.mjs";
import { listJobs } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import { checkUniqueOccurrences, assertIntegrity } from "../src/index-check.mjs";
import { writePaper, paperText, paperRel } from "../tests/xlsx-paper-fixture.mjs";
import { findingsAnswer } from "../tests/findings-fixture.mjs"; // 交付 redesign：并归段共享夹具

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "flow2-s4-"));

const FRAG = (amount) => ({ facts: `白描事实：某合同少记保证金 ${amount} 元`, evidence: [{ file: "evidence/a.xlsx", fp: `fp-${amount}` }], programId: "P01" });

/** 素材包夹具：底稿派发前的 validatePack 闸要真包（fail-closed 是新口径） */
const mkPack = (root, issueId, programId = "P01") => {
  mkdirSync(join(root, "evidence"), { recursive: true });
  writeFileSync(join(root, "evidence", "a.xlsx"), "x");
  mkdirSync(join(root, "materials", issueId), { recursive: true });
  writeFileSync(join(root, "materials", issueId, "manifest.json"), JSON.stringify({
    issueId, programId, revision: 1,
    facts: `白描事实：${issueId} 的成套素材（夹具）`,
    evidence: [{ file: "evidence/a.xlsx" }],
    details: [{ table: "核对明细", rows: 1, columns: ["键", "值"] }],
    trail: [{ read: "夹具资料 p1", conclusion: "夹具结论" }],
  }, null, 1), "utf-8");
  writeFileSync(join(root, "materials", issueId, "detail.jsonl"), JSON.stringify({ table: "核对明细", 键: "k", 值: 1 }) + "\n", "utf-8");
};

// T0a/C2-11 反例：旧实现 slice(0,1500) 静默截断，作者拿残缺输入重建分析链
{
  const longFrag = FRAG("九".repeat(800)); // JSON 序列化后远超 1500 字符
  const full = freezeFragment(longFrag);
  ok("T0a 超1500字符片段全文入提示词（不静默截断）", full === JSON.stringify(longFrag));
  const huge = freezeFragment({ blob: "字".repeat(25000) });
  ok("T0a 病态超长(>20K)显式标注截断", huge.includes("已截断") && huge.includes("原 ") && huge.length > 20000);
}

const mkProject = (name) => {
  const root = join(t, name);
  mkdirSync(root, { recursive: true });
  return root;
};
const mkRun = (name, root) => {
  const runDir = join(t, `${name}-run`);
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  if (!r.ok) throw new Error(r.reason);
  return runDir;
};
/** 人工确认须带当前批次标签：成员/版本一变旧确认不命中（E05/J11） */
const confirm = (runDir, matter, tag) => syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: tag ? `${matter}｜批次 ${tag}` : matter, approver: "selftest-op" }); // R1：合成可信通道
const tagOf = (runDir) => batchTag(runDir, ip.listPackages(runDir).map((p) => p.packageId));

const reviewCalls = [];
const mkDeps = (root, cfg = {}) => {
  const calls = { dispatch: [], spawnPy: [] };
  const written = new Set();
  const notes = new Map();
  const coverageOf = (prompt) => JSON.parse(prompt.split("\n").find((l) => l.startsWith("验收对象版本："))?.slice("验收对象版本：".length) ?? "[]");
  const issueIdsOf = (prompt) => [...prompt.matchAll(/(ISS-[A-Za-z0-9-]+)（v(\d+)）/g)].map((m) => ({ issueId: m[1], rev: Number(m[2]) }));
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    calls.dispatch.push({ agent, requestId: rid, prompt });
    if (rid.startsWith("flow2-s4:merge:")) {
      const rows = issueIdsOf(prompt)
        .filter((e) => !(cfg.dropRowFor === e.issueId))
        .map((e) => ({ issueId: e.issueId, rowId: `L-${e.issueId}`, text: `白描事实 ${e.issueId}` }));
      mkdirSync(join(root, "analysis"), { recursive: true });
      const published = cfg.published ? cfg.published(rows) : `# 问题清单候选\n\n${rows.map((r) => `- ${r.rowId}｜${r.text}`).join("\n")}\n`;
      writeFileSync(join(root, "analysis", "问题清单候选.md"), published, "utf-8");
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: cfg.mergeAnswer ?? JSON.stringify({ segment: "flow2-s4", rows: cfg.responseRows ?? rows, done: true }) };
    }
    if (rid.startsWith("flow2-s4:wp:")) {
      // 2026-10-24 按程序打包：jobId=flow2-s4:wp:<pid>:<批指纹>[-rN]；问题清单从提示词解析
      const ids = [...new Set([...prompt.matchAll(/(ISS-[A-Za-z0-9-]+)（线索号[^）]*）：/g)].map((m) => m[1]))]; // #4-#6 配套：提示词改「问题号（线索号 …）：」格式
      if (cfg.wpAbortOnceFor && ids.includes(cfg.wpAbortOnceFor) && !cfg._wpAborted) {
        cfg._wpAborted = true; // 首次派发被硬超时掐断：无执行回执、不落盘（BUG-7 实案形状）
        return { agent, conversationId: `conv-abort-${rid}`, requestId: rid, status: "unanswered", reason: "aborted（硬超时掐断）" };
      }
      const wps = ids.map((issueId) => {
        const markers = written.has(issueId) ? [] : (cfg.verifyFails ?? []).filter((f) => !f.issueId || f.issueId === issueId).map((f) => `待修复:${f.checkId}`);
        written.add(issueId);
        const note = `结论层白描 + 查证过程叙事链。素材包整合制（夹具）。${markers.join("；")}`;
        notes.set(issueId, note);
        return { issueId, wpId: `WP-${issueId}`, file: writePaper(root, issueId, note) };
      });
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ wps, done: true }) };
    }
    if (rid.startsWith("flow2-s4:verify:") && rid.endsWith(":qa")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ fail_items: cfg.qaFails ?? [], coverage: coverageOf(prompt), done: true }) };
    }
    if (rid.startsWith("flow2-s4:verify:")) {
      const checked = coverageOf(prompt).map((c) => c.issueId);
      const fails = (cfg.verifyFails ?? []).filter((f) => {
        if (f.issueId && !checked.includes(f.issueId)) return false;
        const ids = f.issueId ? [f.issueId] : checked;
        return ids.some((id) => paperText(join(root, paperRel(id))).includes(`待修复:${f.checkId}`));
      });
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ checks: fails, coverage: coverageOf(prompt), done: true }) };
    }
    if (rid.startsWith("flow2-s4:rework:")) {
      const id = rid.match(/DR-[A-F0-9]+/)?.[0];
      const defect = dr.readDefects(run.runDir).defects.get(id);
      const issueId = ip.getPackage(run.runDir, defect.objectId.slice(4))?.issueId;
      const note = notes.get(issueId).replace(`待修复:${defect.checkId}`, `已核对修复:${defect.checkId}`);
      notes.set(issueId, note);
      writePaper(root, issueId, note);
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s4", rework: rid, done: true }) };
    }
    const fx = findingsAnswer({ requestId: rid, prompt, root }); // 交付 redesign：并归段共享夹具
    if (fx) return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify(fx) };
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  const fakeAnswerText = async (run, settled) => settled.answer ?? "";
  const fakeOpen = async (runDir, opts = {}) => ({
    ctx: {}, cwd: opts.cwd, runDir, control: undefined,
    root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } },
    close: async () => {},
  });
  const reviewSpy = async (run, opts) => { reviewCalls.push({ stage: opts.stage, g: opts.g, deliverables: opts.deliverables.length, files: opts.deliverables }); return realReview(run, opts); };
  // 清单 xlsx 出厂渲染仿真（照 flow2-selftest 的 s2 渲染 stub）：按脚本名落占位 xlsx，不真跑 python
  const fakeSpawnPy = async (script, argv) => {
    calls.spawnPy.push({ script: String(script).split(/[\\/]/).pop(), argv: argv.map((a) => String(a).split(/[\\/]/).pop()) });
    if (cfg.renderFail) return { code: 1, text: "boom", out: "", err: "boom" };
    const out = argv[1];
    mkdirSync(join(out, ".."), { recursive: true });
    writeFileSync(out, "fake-render-placeholder", "utf-8");
    return { code: 0, text: "OK fake", out: "OK fake", err: "" };
  };
  return { deps: { openRun: fakeOpen, dispatch: fakeDispatch, answerText: fakeAnswerText, abandonRequest: async () => "idle", reviewDeliverable: reviewSpy, now: () => Date.now(), spawnPy: fakeSpawnPy, paperProbes: async () => [] /* A1 必需能力桩（假探针零命中） */ }, calls };
};
const dispatchCount = (calls, pred) => calls.dispatch.filter((d) => pred(d.requestId)).length;
// verify 任务按批次指纹命名（f130d12），判"验了谁"要看提示词内容而非 jobId
const verifyCallsOf = (calls) => calls.dispatch.filter((d) => d.requestId.startsWith("flow2-s4:verify:") && !d.requestId.endsWith(":qa"));

// ══════════ 夹具 A：正常批两问题（J08/J10）+ G4 一次停 + 人工确认 + 追加（J14）══════════
{
  console.log("夹具 A：全链路两问题成套 → G4 联合停点一次");
  const root = mkProject("A");
  const runDir = mkRun("A", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  writeFileSync(join(issuesDir, "frag-2.json"), JSON.stringify({ issueId: "ISS-2", ...FRAG(2000) }));
  mkPack(root, "ISS-1"); mkPack(root, "ISS-2");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
  const { deps, calls } = mkDeps(root);

  const r1 = await runFlow2S4(argv, deps);
  ok("首跑 awaitingClearance（flow-v2 strict：无反馈≠通过）", r1.review?.awaitingClearance === true);
  const g4CallsA = reviewCalls.filter((c) => c.stage === "S4" && c.g === "G4");
  ok("G4 联合停点整批只停一次（两问题一次停点）", g4CallsA.length === 1);
  ok("联合停点材料含清单+两套核查底稿+两套问题底稿（交付 redesign）", g4CallsA[0]?.deliverables === 5);
  ok("J08：两问题即时入册成套（首跑即建包）", ip.listPackages(runDir).length === 2);
  ok("J10：齐套全绿 → 两包可送审", ip.listPackages(runDir).every((p) => p.state === "可送审"));
  ok("归并编号 1 次 + 底稿按程序 1 批（两问题同程序 P01 合并，2026-10-24 打包制）", dispatchCount(calls, (r) => r.startsWith("flow2-s4:merge:")) === 1 && dispatchCount(calls, (r) => r.startsWith("flow2-s4:wp:")) === 1);
  ok("verifier+qa 独立复核各一次", dispatchCount(calls, (r) => r.startsWith("flow2-s4:verify:") && !r.endsWith(":qa")) === 1 && dispatchCount(calls, (r) => r.startsWith("flow2-s4:verify:") && r.endsWith(":qa")) === 1);
  ok("A3：并归段 FD 独立复核+QA 各一次（ISS 旧复核不替代 FD 新增内容复核）", dispatchCount(calls, (r) => r.startsWith("flow2-s4:review:") && !r.endsWith(":qa")) === 1 && dispatchCount(calls, (r) => r.startsWith("flow2-s4:review:") && r.endsWith(":qa")) === 1);
  ok("候选 md 挪出交付目录（analysis/ 中间件，2026-11-25 裁定）", existsSync(join(root, "analysis", "问题清单候选.md")) && !existsSync(join(root, "deliverables", "问题清单候选.md")));
  ok("问题清单.xlsx 出厂渲染落盘且非空（人读交付件）", calls.spawnPy.some((s) => s.script === "render-appendix-xlsx.py") && existsSync(join(root, "deliverables", "问题清单.xlsx")) && readFileSync(join(root, "deliverables", "问题清单.xlsx")).length > 0);
  ok("G4 送审件为 xlsx 而非候选 md（deliverables 只出 Word/Excel）", g4CallsA[0]?.files?.[0].endsWith(join("deliverables", "问题清单.xlsx")) && g4CallsA[0].files.every((f) => f.endsWith(".xlsx")));

  confirm(runDir, "问题清单与底稿联合确认", r1.review?.matterTag ?? tagOf(runDir)); // A2：批次标签从段结果现取（含快照后缀）
  const r2 = await runFlow2S4(argv, deps);
  ok("人工确认后重跑通过（clearedBy=human）", r2.review?.approved === true && r2.review?.clearedBy === "human");
  ok("重跑零重复派发（同号同参复用）", dispatchCount(calls, (r) => r.startsWith("flow2-s4:merge:")) === 1 && dispatchCount(calls, (r) => r.startsWith("flow2-s4:wp:")) === 1);

  // J14 追加：新片段加入本批，批次标签变化 → G4 必须重停（旧确认不放行新批，E05）
  const g4CountBefore = reviewCalls.filter((c) => c.stage === "S4").length;
  writeFileSync(join(issuesDir, "frag-3.json"), JSON.stringify({ issueId: "ISS-3", ...FRAG(3000) }));
  mkPack(root, "ISS-3");
  const r3 = await runFlow2S4(argv, deps);
  ok("追加问题即时入册（第三批）", ip.listPackages(runDir).length === 3 && ip.getPackage(runDir, "PKG-ISS-3")?.state === "可送审");
  ok("追加批 G4 再停一次（覆盖对账扩展，旧确认不命中新批）", r3.review?.awaitingClearance === true && reviewCalls.filter((c) => c.stage === "S4").length === g4CountBefore + 1);
  confirm(runDir, "追加问题确认", r3.review?.matterTag ?? tagOf(runDir)); // A2
  const r4 = await runFlow2S4(argv, deps);
  ok("追加批人工确认后通过", r4.review?.approved === true);
}

// ══════════ 夹具 R7：FD 复核期间字节被改 → 复核后字节重核停线（G4 只用已复核版本）══════════
{
  console.log("夹具 R7：FD 复核期间文件被改 → 字节重核停线（不重捕新字节就视为已验）");
  const root = mkProject("R7");
  const runDir = mkRun("R7", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  mkPack(root, "ISS-1");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
  const { deps } = mkDeps(root);
  const origDispatch = deps.dispatch;
  let mutated = false;
  deps.dispatch = async (run, agent, input, opts = {}) => {
    const rid = String(opts.requestId ?? "");
    if (rid.startsWith("flow2-s4:review:s4_findings_batch") && !rid.endsWith(":qa") && !mutated) {
      mutated = true; // 复核进行中篡改 FD 底稿字节（复核后重核必须发现）
      appendFileSync(join(root, "analysis", "问题底稿", "问题底稿_FD-1_自测事项.xlsx"), "tamper");
    }
    return origDispatch(run, agent, input, opts);
  };
  let err = null;
  const g4Before = reviewCalls.filter((c) => c.stage === "S4" && c.g === "G4").length;
  await runFlow2S4(argv, deps).catch((e) => { err = e; });
  ok("R7：复核后字节有变 → GATE 停线（现行版本未经复核不送 G4）", mutated && err && /复核后字节有变/.test(err.message));
  ok("R7：未放行 G4 停点（字节重核先于送审）", reviewCalls.filter((c) => c.stage === "S4" && c.g === "G4").length === g4Before);
}
// ══════════ 夹具 P：FD 问题底稿出厂探针命中 → GATE 停线（A1 探针失败反例）══════════
{
  console.log("夹具 P：FD 出厂探针命中停线（A1：探针不再被静默跳过，命中即拦）");
  const root = mkProject("P");
  const runDir = mkRun("P", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  mkPack(root, "ISS-1");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
  const { deps } = mkDeps(root);
  // 只对 FD 问题底稿命中（ISS 核查底稿干净）：探针命中=出厂闸硬拦
  deps.paperProbes = async (rootArg, abs) => String(abs).includes("问题底稿") ? [{ checkId: "INVALID-HRC", text: "探针命中：FD 底稿含违禁词" }] : [];
  const g4Before = reviewCalls.filter((c) => c.stage === "S4").length;
  let err = null;
  try { await runFlow2S4(argv, deps); } catch (e) { err = e; }
  ok("FD 出厂探针命中即 GATE 停线（半套不送审）", err?.code === "GATE" && /出厂探针命中/.test(String(err?.message)));
  ok("探针命中后 G4 零调用（不送审）", reviewCalls.filter((c) => c.stage === "S4").length === g4Before);
}

// ══════════ 夹具 B：半套（scribe 缺清单行，J09）══════════
{
  console.log("夹具 B：半套不送审");
  const root = mkProject("B");
  const runDir = mkRun("B", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  writeFileSync(join(issuesDir, "frag-2.json"), JSON.stringify({ issueId: "ISS-2", ...FRAG(2000) }));
  const { deps } = mkDeps(root, { dropRowFor: "ISS-2" });
  const before = reviewCalls.length;
  let err = null;
  await runFlow2S4(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir], deps).catch((e) => { err = e; });
  ok("缺清单行 → 停线（半套不送审，J09）", err && /半套不送审/.test(err.message));
  ok("半套 G4 零调用", reviewCalls.length === before);
}

// ══════════ 夹具 B2：问题清单.xlsx 渲染失败 → GATE 停线（出厂件缺失不送审）══════════
{
  console.log("夹具 B2：问题清单.xlsx 渲染失败停线");
  const root = mkProject("B2");
  const runDir = mkRun("B2", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  mkPack(root, "ISS-1");
  const { deps } = mkDeps(root, { renderFail: true });
  const before = reviewCalls.length;
  let err = null;
  await runFlow2S4(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir], deps).catch((e) => { err = e; });
  ok("渲染失败 → GATE 停线（出厂件缺失不送审）", err?.code === "GATE" && /问题清单 Excel 出厂失败/.test(err.message));
  ok("渲染失败 G4 零调用、零出厂件", reviewCalls.length === before && !existsSync(join(root, "deliverables", "问题清单.xlsx")));
}

// ══════════ 夹具 C：复核 fail → 需返工停线 + 跨段缺陷归口（E01/D08）══════════
{
  console.log("夹具 C：复核 fail 与跨段归口");
  const root = mkProject("C");
  const runDir = mkRun("C", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  mkPack(root, "ISS-1");
  const { deps } = mkDeps(root, {
    verifyFails: [
      { checkId: "V-9", level: "P0", text: "底稿引用的合同条款与原件不符", issueId: "ISS-1", targets: ["cross"], owner: "audit-scientist", impactProven: false },
    ],
  });
  const before = reviewCalls.length;
  const r = await runFlow2S4(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir], deps);
  ok("复核 fail → 停线待返工（不宣布质量通过，F01）", r.ok === false && r.awaitingRework === true);
  ok("包转需返工（缺陷保持开放，D08 不销项）", ip.getPackage(runDir, "PKG-ISS-1")?.state === "需返工");
  const open = dr.listOpen(runDir, { stage: "S4" });
  ok("缺陷登记在册且阻断", open.length === 1 && open[0].blocking === true);
  ok("G4 未解锁（联合停点前停线）", reviewCalls.length === before);
  const reworkJobs = listJobs(runDir).filter((j) => j.jobId.startsWith("flow2-s4:rework:"));
  ok("E01：跨段缺陷形成可执行任务（非一行说明）", reworkJobs.length === 1);
  ok("归口 owner=分析角色（audit-scientist）", reworkJobs[0]?.agent === "audit-scientist");
  ok("依赖=复核任务（依赖未过下游不放行）", reworkJobs[0]?.deps.some((d) => d.startsWith("flow2-s4:verify:")) === true);
  // 重跑幂等：同回执同版本重投 → 不翻倍、仍停线
  const r2 = await runFlow2S4(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir], deps);
  ok("重跑幂等（仍待返工、缺陷不翻倍）", r2.awaitingRework === true && dr.listOpen(runDir).length === 1);
}

// ══════════ 夹具 D：零问题分支（J14）══════════
{
  console.log("夹具 D：零问题分支");
  const root = mkProject("D");
  const runDir = mkRun("D", root);
  const { deps } = mkDeps(root);
  const r = await runFlow2S4([
    "--project-root", root, "--run-dir", runDir, "--caller", "pi-main",
    "--zero-coverage", "已执行 P001—P012 全量程序（流水勾稽、合同核对、制度比对）",
    "--exclusion", "线索 X-3 证否：全量 217 份合同无此类条款",
    "--pending", "供应商函证未回，挂资料清单 M-009",
  ], deps);
  ok("零问题说明出包且送 G4（J14）", r.zero === true && r.review?.awaitingClearance === true);
  const z = ip.listPackages(runDir).find((p) => p.zeroIssues);
  ok("零问题包真实覆盖/证否/待核显形", !!z && z.coverage.exclusions.length === 1 && z.coverage.pending.length === 1);
  ok("不伪造底稿（零 WP）", z.workingPapers.length === 0);
  ok("零问题说明人读件落盘（analysis/ 沟通件，不进交付目录）", existsSync(join(root, "analysis", "S4-零问题说明.md")) && !existsSync(join(root, "deliverables", "S4-零问题说明.md")));
  ok("无输入且无覆盖 → 明确报缺（不默认跑）", await runFlow2S4(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).then(() => false).catch((e) => /不伪造底稿/.test(e.message)));
}

// ══════════ 夹具 E：G4 审改 → 换版再生（J11）══════════
{
  console.log("夹具 E：人审改动同版再生");
  const root = mkProject("E");
  const runDir = mkRun("E", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  mkPack(root, "ISS-1");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
  const { deps, calls } = mkDeps(root);
  const rE1 = await runFlow2S4(argv, deps);
  confirm(runDir, "首轮确认", rE1.review?.matterTag ?? tagOf(runDir)); // A2
  await runFlow2S4(argv, deps);
  ok("首批准落定（人工已审改）", ip.getPackage(runDir, "PKG-ISS-1")?.state === "人工已审改");
  // 人审改动 ISS-1 金额 → 反馈箱
  mkdirSync(join(root, "反馈"), { recursive: true });
  writeFileSync(join(root, "反馈", "S4.md"), "ISS-1 金额有误：应为 1200 元，清单与底稿一起改。\n", "utf-8");
  const r2 = await runFlow2S4(argv, deps);
  ok("审改后停线等再确认（旧批准失效，J11）", r2.review?.awaitingClearance === true);
  const issue = ip.readPackages(runDir).issues.get("ISS-1");
  const pkg = ip.getPackage(runDir, "PKG-ISS-1");
  ok("issueRevision 换版（v2）", issue.issueRevision === 2);
  ok("旧批准失效留痕", pkg.invalidApprovals.length === 1 && pkg.approvals.length === 0);
  const wpE = dispatchCount(calls, (r) => r.startsWith("flow2-s4:wp:P01:"));
  ok("清单底稿同版再生（g4r1 归并 + wp 换版批派发），wp 批数=" + wpE, dispatchCount(calls, (r) => r.startsWith("flow2-s4:merge:g4r1:")) === 1 && wpE === 2);
  ok("换版后重验（新 verify 任务）", verifyCallsOf(calls).filter((d) => d.prompt.includes("ISS-1") && d.prompt.includes("（v2）")).length === 1);
  ok("再生成后回到可送审", pkg.state === "可送审");
  confirm(runDir, "换版后确认", r2.review?.matterTag ?? tagOf(runDir)); // A2
  const r3 = await runFlow2S4(argv, deps);
  ok("新包人工确认后通过（新批准绑定新 packageRevision，E05）", r3.review?.approved === true && ip.currentApproval(runDir, "PKG-ISS-1")?.packageRevision === pkg.packageRevision);
}

// ══════════ 夹具 F：E04 局部重验 vs 扩大复核 ══════════
{
  console.log("夹具 F：影响范围可证明→局部重验；不可证明→扩大复核");
  // F1：P3 非阻断缺陷 impactProven=true，人审只点 ISS-2 → 只重验 ISS-2
  {
    const root = mkProject("F1");
    const runDir = mkRun("F1", root);
    const issuesDir = join(root, "issues");
    mkdirSync(issuesDir, { recursive: true });
    writeFileSync(join(issuesDir, "f1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
    writeFileSync(join(issuesDir, "f2.json"), JSON.stringify({ issueId: "ISS-2", ...FRAG(2000) }));
    mkPack(root, "ISS-1"); mkPack(root, "ISS-2");
    const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
    const { deps, calls } = mkDeps(root, {
      verifyFails: [{ checkId: "V-15", level: "P3", text: "措辞建议", issueId: "ISS-1", impactProven: true }],
    });
    const r1 = await runFlow2S4(argv, deps);
    const open1 = dr.listOpen(runDir, { stage: "S4" });
    ok("P3 非阻断缺陷登记留痕（D01）不阻断本包", open1.length === 1 && open1[0].impactProven === true && ip.getPackage(runDir, "PKG-ISS-1")?.state === "可送审" && r1.review?.awaitingClearance === true);
    mkdirSync(join(root, "反馈"), { recursive: true });
    writeFileSync(join(root, "反馈", "S4.md"), "ISS-2 金额边界写清。\n", "utf-8");
    const r2 = await runFlow2S4(argv, deps);
    ok("E04 影响可证明 → 局部重验：只重验被点的 ISS-2", verifyCallsOf(calls).filter((d) => d.prompt.includes("ISS-2") && d.prompt.includes("（v2）")).length === 1
      && verifyCallsOf(calls).filter((d) => d.prompt.includes("ISS-1")).length === 1); // ISS-1 仍只有首跑那一次
  }
  // F2：impactProven=false → 不可证明范围，扩大复核整批并留痕
  {
    const root = mkProject("F2");
    const runDir = mkRun("F2", root);
    const issuesDir = join(root, "issues");
    mkdirSync(issuesDir, { recursive: true });
    writeFileSync(join(issuesDir, "f1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
    writeFileSync(join(issuesDir, "f2.json"), JSON.stringify({ issueId: "ISS-2", ...FRAG(2000) }));
    mkPack(root, "ISS-1"); mkPack(root, "ISS-2");
    const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
    const { deps, calls } = mkDeps(root, {
      verifyFails: [{ checkId: "V-16", level: "P3", text: "来源标注不全", issueId: "ISS-1", impactProven: false }],
    });
    await runFlow2S4(argv, deps);
    mkdirSync(join(root, "反馈"), { recursive: true });
    writeFileSync(join(root, "反馈", "S4.md"), "ISS-2 金额边界写清。\n", "utf-8");
    await runFlow2S4(argv, deps);
    ok("E04 不可证明 → 扩大复核整批（ISS-1 重验任务再次派发）", verifyCallsOf(calls).filter((d) => d.prompt.includes("ISS-1") && d.prompt.includes("ISS-2")).length === 2);
    ok("扩大复核含未改包 ISS-1（不自行缩验）", dr.listOpen(runDir, { stage: "S4" }).length === 1);
  }
}

// ══════════ 夹具 G：受理后从未执行完（无回执 failed/卡 running）→ 作废换号重派（BUG-7）══════════
{
  console.log("夹具 G：wp 被硬超时掐断 failed → 重跑换 -rN 号重派");
  const root = mkProject("G");
  const runDir = mkRun("G", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  mkPack(root, "ISS-1");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
  const { deps, calls } = mkDeps(root, { wpAbortOnceFor: "ISS-1" });
  const baseId = () => calls.dispatch.find((d) => d.requestId.startsWith("flow2-s4:wp:"))?.requestId ?? "";
  const err = await runFlow2S4(argv, deps).then(() => null).catch((e) => e);
  ok("首跑停线（派发未 done，err=FAILED）", err?.code === "FAILED");
  ok("首跑 wp 只派一次", dispatchCount(calls, (r) => r.startsWith("flow2-s4:wp:")) === 1);
  const r2 = await runFlow2S4(argv, deps);
  ok("重跑：无执行回执的 failed 换 -r1 号重派并跑到 G4", dispatchCount(calls, (r) => r === `${baseId()}-r1`) === 1 && r2.review?.awaitingClearance === true);
  const j1 = listJobs(runDir).find((j) => j.jobId === baseId());
  const jr1 = listJobs(runDir).find((j) => j.jobId === `${baseId()}-r1`);
  ok("旧号保持 failed 原留痕（终态不可逆）+ r1 换号重派在册", j1?.status === "failed" && /硬超时/.test(j1?.failReason ?? "") && jr1?.status === "done");
  ok("merge 不重复派发", dispatchCount(calls, (r) => r.startsWith("flow2-s4:merge:")) === 1);
  confirm(runDir, "恢复后再确认", r2.review?.matterTag ?? tagOf(runDir)); // A2
  const r3 = await runFlow2S4(argv, deps);
  ok("确认后通过", r3.review?.approved === true);
  ok("再重跑沿 supersede 链复用 r1（不无限开新轮）", dispatchCount(calls, (r) => r === `${baseId()}-r1`) === 1 && dispatchCount(calls, (r) => r === `${baseId()}-r2`) === 0);
}

// ══════════ 夹具 Q：FD 来源映射正确但金额错——并归段独立复核拦下，不进 G4（A3 集成反例）══════════
{
  console.log("夹具 Q：FD 复核拦金额错误（A3）");
  const root = mkProject("Q");
  const runDir = mkRun("Q", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  mkPack(root, "ISS-1");
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
  const { deps } = mkDeps(root);
  const inner = deps.dispatch;
  deps.dispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (agent === "verifier" && String(rid).startsWith("flow2-s4:review:")) {
      const cov = JSON.parse(prompt.split("\n").find((l) => l.startsWith("验收对象版本：")).slice("验收对象版本：".length));
      return { agent, conversationId: "c-fdq", requestId: rid, status: "done", answer: JSON.stringify({ checks: [{ checkId: "V-FD-1", level: "P0", text: "FD-1 金额与获准包不符（记录额 1000 vs 底稿 900）" }], coverage: cov, done: true }) };
    }
    return inner(run, agent, prompt, opts);
  };
  const g4Before = reviewCalls.filter((c) => c.stage === "S4").length;
  let err = null;
  try { await runFlow2S4(argv, deps); } catch (e) { err = e; }
  ok("FD 金额/公式错误被并归段独立复核拦下（GATE，不进 G4）", err?.code === "GATE" && /并归段独立复核/.test(String(err?.message ?? "")));
  ok("FD 复核拦截后 G4 零调用", reviewCalls.filter((c) => c.stage === "S4").length === g4Before);
  ok("阻断缺陷登记在册（stage S4，归口底稿写手）", [...dr.readDefects(runDir).defects.values()].some((d) => d.checkId === "V-FD-1" && d.stage === "S4"));
}

// ══════════ 夹具 H：内部质量事项分流（T0b/C2-11）——不编底稿、归口缺陷、白名单回退 ══════════
{
  console.log("夹具 H：quality_defect 不编底稿、归口 defect-registry、非法类别回退业务");
  const root = mkProject("H");
  const runDir = mkRun("H", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-H1", ...FRAG(1100) })); // 无 kind → 业务
  writeFileSync(join(issuesDir, "frag-2.json"), JSON.stringify({ issueId: "ISS-H2", kind: "quality_defect", ...FRAG(2200) })); // 内部质量
  writeFileSync(join(issuesDir, "frag-3.json"), JSON.stringify({ issueId: "ISS-H3", kind: "乱写类别", ...FRAG(3300) })); // 非法 → 回退业务
  mkPack(root, "ISS-H1"); mkPack(root, "ISS-H3"); // H2 质量事项不编底稿，无需素材包
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir];
  const { deps, calls } = mkDeps(root);
  const r1 = await runFlow2S4(argv, deps);
  ok("T0b 首跑照常停 G4（业务两件套送审）", r1.review?.awaitingClearance === true);
  ok("T0b 内部事项不派底稿（H1+H3 同程序 P01 合成 1 批；提示词不含 ISS-H2）", dispatchCount(calls, (x) => x.startsWith("flow2-s4:wp:")) === 1
    && !calls.dispatch.some((d) => d.requestId.startsWith("flow2-s4:wp:") && d.prompt.includes("ISS-H2")));
  ok("T0b 三问题全部留痕入册（核查底表不丢项）", ip.listPackages(runDir).length === 3);
  const routed = [...dr.readDefects(runDir).defects.values()].filter((d) => d.source === "s4:分流");
  ok("T0b 内部事项归口 defect-registry", routed.length === 1 && routed[0].objectId === "pkg:PKG-ISS-H2");
  const defectsBefore = dr.readDefects(runDir).defects.size;
  const h2 = [...ip.readPackages(runDir).issues.values()].find((i) => i.issueId === "ISS-H2");
  const sameText = `内部质量事项不入业务底稿：ISS-H2（${String(h2?.fragment?.facts ?? "").slice(0, 120)}）`; // 与分流代码同一模板
  const again = dr.registerFromReceipt(runDir, { checkId: routed[0].checkId, text: sameText }, { objectId: routed[0].objectId, objectVersion: routed[0].objectVersion ?? null, source: "s4:分流", stage: "S4" });
  ok("T0b 归口幂等（同版本同正文重投不重复登记）", again.reused === true && dr.readDefects(runDir).defects.size === defectsBefore);
  ok("T0b 非法类别回退 business_finding", [...ip.readPackages(runDir).issues.values()].find((i) => i.issueId === "ISS-H3")?.kind === "business_finding");
}

// ══════════ 夹具 I：本段缺陷自动返工闭环（提速节点 6b——当场派修+重验，不停线等人）══════════
{
  console.log("夹具 I：wp-writer 阻断缺陷 → 自动返工 → 重验绿 → 直接进 G4");
  const root = mkProject("I");
  const runDir = mkRun("I", root);
  const issuesDir = join(root, "issues");
  mkdirSync(issuesDir, { recursive: true });
  writeFileSync(join(issuesDir, "frag-1.json"), JSON.stringify({ issueId: "ISS-1", ...FRAG(1000) }));
  mkPack(root, "ISS-1");
  const { deps, calls } = mkDeps(root, {
    verifyFails: [{ checkId: "V-20", level: "P1", text: "底稿金额与明细不符", issueId: "ISS-1", owner: "working-paper-writer" }],
  });
  const r1 = await runFlow2S4(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-dir", issuesDir], deps);
  ok("自动返工后一轮到 G4（不再停线待返工）", r1.review?.awaitingClearance === true);
  ok("返工任务派发且在册（job-ledger）", listJobs(runDir).some((j) => j.jobId.startsWith("flow2-s4:rework:") && j.status === "done"));
  ok("缺陷仅在双复核验收后关闭", dr.listOpen(runDir, { stage: "S4" }).filter((d) => d.blocking).length === 0);
  ok("包回到可送审", ip.getPackage(runDir, "PKG-ISS-1")?.state === "可送审");
  ok("verify 两轮到（初验 fail + 重验绿）", verifyCallsOf(calls).length === 2);
  const text = paperText(join(root, paperRel("ISS-1")));
  ok("N4 假返工真正改动落盘文件", text.includes("已核对修复:V-20") && !text.includes("待修复:V-20"));
  const defect = [...dr.readDefects(runDir).defects.values()].find((d) => d.checkId === "V-20");
  const fingerprint = createHash("sha256").update(readFileSync(join(root, paperRel("ISS-1")))).digest("hex").slice(0, 16);
  ok("N4 closedAtVersion绑定修复后真实文件", defect.closedAtVersion?.includes(fingerprint));
}

// N1：闸必须看输入与真实发布行，不拿模型回执替代文件，也不在检测前吞掉重号。
const n1Run = async (name, fragments, cfg = {}, prepare = () => {}) => {
  const root = mkProject(`N1-${name}`);
  const runDir = mkRun(`N1-${name}`, root);
  const file = join(root, "fragments.json");
  writeFileSync(file, JSON.stringify(fragments));
  for (const f of fragments) mkPack(root, f.issueId, f.programId);
  mkdirSync(join(root, "project_profile"), { recursive: true });
  writeFileSync(join(root, "project_profile", "open_questions.md"), "原有待裁条目：不得覆盖\n");
  prepare(runDir);
  const before = reviewCalls.length;
  const { deps, calls } = mkDeps(root, cfg);
  const argv = ["--project-root", root, "--run-dir", runDir, "--issues-json", file];
  let result = null, error = null;
  try { result = await runFlow2S4(argv, deps); }
  catch (e) { error = e; }
  return { root, runDir, result, error, calls, deps, argv, reviews: reviewCalls.length - before };
};
const n1Frag = (issueId = "ISS-N1") => ({ issueId, ...FRAG(1000), checkRecord: { checkId: "CHA-1", step: "核对保证金" } });
const n1Table = (body) => `| 问题编号 | 清单行号 | programId | 核查步骤 | issueRevision | 白描事实 | 证据引用 |\n| --- | --- | --- | --- | --- | --- | --- |\n${body}\n`;
const n1Line = (pid = "P01", step = "核对保证金", facts = "保证金少记1000元", rev = "1") => `| ISS-N1 | L-ISS-N1 | ${pid} | ${step} | ${rev} | ${facts} | evidence/a.xlsx |`;
const n1Stopped = (name, r, code = "GATE") => {
  ok(`N1 ${name} → ${code}`, r.error?.code === code);
  // 归并/编制并行化（2026-11-04）后 WP 可能在归并闸抛错前已派发（用早退旗标止损）——硬不变量收紧为：G4 零送审、零清单行挂接、候选不标可送审
  ok(`N1 ${name} G4 零调用、零清单行挂接、候选不标可送审`, r.reviews === 0 && ip.listPackages(r.runDir).every((p) => p.state !== "可送审" && p.listRows.length === 0));
};
console.log("夹具 N1：编号唯一性、全文归并、发布行绑定");
{
  const base = { id: "ISS-N1", rowId: "L-ISS-N1", programId: "P01", check: "保证金核对", facts: "少记1000元", source: "甲" };
  ok("N1 导出规则2候选检查：唯一、重复同事项均合法", checkUniqueOccurrences([base, { ...base, source: "乙" }], { candidate: true }).length === 0);
  const conflict = checkUniqueOccurrences([base, { ...base, facts: "返还2000元", source: "乙" }, { ...base, programId: "P02", source: "丙" }], { candidate: true });
  ok("N1 导出规则2保留全部occurrences", conflict[0]?.rule === "dup-id" && conflict[0]?.occurrences.length === 3);
  // 合并修（2026-11-20）：跨清单同号（疑点 SUS-1 ↔ 核查 核查单号=SUS-1）是设计内关联链接，不再是 dup-id；
  // 控制未弱化——同一清单内同号不同事实仍抓（下断反例）；跨清单撞号语义改判理由：核查清单的核查单号即疑点号。
  ok("N1 完整性闸修正：跨清单 SUS 链接不误伤（不再是 dup-id）", !assertIntegrity({ 疑点清单: [{ "疑点编号(SUS-xxx)": "SUS-1" }], 核查清单: [{ "核查单号(=疑点号SUS-xxx)": "SUS-1" }] }).some((v) => v.rule === "dup-id"));
  ok("N1 控制未弱化反例：同一清单内同号不同事实仍抓 dup-id", assertIntegrity({ 疑点清单: [{ "疑点编号(SUS-xxx)": "SUS-1", "标题(事项+异常点)": "甲" }, { "疑点编号(SUS-xxx)": "SUS-1", "标题(事项+异常点)": "乙" }] }).some((v) => v.rule === "dup-id"));
  ok("N1 候选子集不推断完整流水缺号", checkUniqueOccurrences([{ id: "ISS-1" }, { id: "ISS-3" }], { candidate: true }).length === 0);
  ok("N1 完整登记仍严格抓ISS-1/ISS-3缺号", assertIntegrity({ 问题清单: [{ "问题编号(ISS-xxx)": "ISS-1" }, { "问题编号(ISS-xxx)": "ISS-3" }] }).some((v) => v.rule === "serial-gap"));
}
{
  const r = await n1Run("数字流水内部质量分流", [n1Frag("ISS-1"), { ...n1Frag("ISS-2"), kind: "quality_defect" }, n1Frag("ISS-3")]);
  ok("N1 business1/quality2/business3不误拦并停G4", !r.error && r.result?.review?.awaitingClearance === true && r.reviews === 1);
  ok("N1 分流仅编业务底稿", ["ISS-1", "ISS-3"].every((id) => existsSync(join(r.root, paperRel(id)))) && !existsSync(join(r.root, paperRel("ISS-2"))));
  const pkg2 = ip.getPackage(r.runDir, "PKG-ISS-2");
  ok("N1 质量问题仍在册归口且不入业务候选", ip.listPackages(r.runDir).length === 3 && pkg2?.workingPapers.length === 0 && pkg2?.listRows.length === 0 && [...dr.readDefects(r.runDir).defects.values()].some((d) => d.objectId === "pkg:PKG-ISS-2"));
}
for (const [name, published] of [
  ["无外侧pipe表格的重复行", n1Table(`${n1Line()}\n${n1Line("P02")}`).split("\n").map((l) => l.replace(/^\|\s*|\s*\|$/g, "")).join("\n")],
  ["事实含编号不能当表头吞重复", n1Table(`${n1Line()}\n${n1Line("P02", "核对保证金", "编号")}`)],
  ["发布跨问题复用rowId", n1Table(`${n1Line()}\n${n1Line().replace("ISS-N1 |", "ISS-N2 |")}`)],
  ["传统表头程序与事实摘要撞号", "| 编号 | 程序 | 核查步骤 | 白描事实摘要 | 证据 |\n| --- | --- | --- | --- | --- |\n| ISS-N1 | P01 | 核对保证金 | 保证金少记1000元 | evidence/a.xlsx |\n| ISS-N1 | P02 | 核对保证金 | 保证金少记1000元 | evidence/a.xlsx |\n"],
]) {
  const r = await n1Run(name, name.includes("跨问题") ? [n1Frag(), n1Frag("ISS-N2")] : [n1Frag()], { published: () => published });
  n1Stopped(name, r);
  ok(`N1 ${name} 留具体冲突日志`, readFileSync(join(r.root, "project_profile", "open_questions.md"), "utf-8").includes("analysis/问题清单候选.md:"));
}
{
  const r = await n1Run("两套列表同事项合法", [n1Frag()], { published: () => `## 甲\n${n1Table(n1Line())}\n## 乙\n${n1Table(n1Line())}` });
  ok("N1 两套列表同ID同事项正常且一问题一底稿", !r.error && ip.getPackage(r.runDir, "PKG-ISS-N1")?.workingPapers.length === 1);
}
{
  const line = n1Line("P01", "核对保证金", "明确输入修订的事实1200元", "2");
  const r = await n1Run("合法输入明确修订", [{ ...n1Frag(), issueRevision: 1 }, { ...n1Frag(), issueRevision: 2, facts: "明确输入修订的事实1200元" }], { published: () => n1Table(line) });
  const issue = ip.readPackages(r.runDir).issues.get("ISS-N1");
  const pkg = ip.getPackage(r.runDir, "PKG-ISS-N1");
  ok("N1 输入同逻辑显式两次修订合法、仅登记当前片段", !r.error && ip.listPackages(r.runDir).length === 1 && issue?.fragment.facts === "明确输入修订的事实1200元");
  ok("N1 初始登记issue/package均v2且实际v2行齐套", issue?.issueRevision === 2 && pkg?.issueRevision === 2 && pkg?.listRows[0]?.issueRevision === 2 && pkg?.workingPapers[0]?.issueRevision === 2 && pkg?.listRows[0]?.fp === createHash("sha256").update(line).digest("hex").slice(0, 16));
  ok("N1 初始v2只待人工确认、不伪造批准", r.result?.review?.awaitingClearance === true && pkg?.packageRevision === 1 && pkg?.approvals.length === 0 && ip.currentApproval(r.runDir, "PKG-ISS-N1") === null);
  const dispatched = r.calls.dispatch.length;
  const rerun = await runFlow2S4(r.argv, r.deps).catch(() => null);
  ok("N1 初始v2重跑不生成第二包或重复派发", rerun?.review?.awaitingClearance === true && ip.listPackages(r.runDir).length === 1 && ip.getPackage(r.runDir, "PKG-ISS-N1")?.issueRevision === 2 && r.calls.dispatch.length === dispatched);
}
for (const [i, revision] of [0, null, 1.5, "vbad", "2e0", []].entries()) {
  const name = `输入坏修订-${i}`;
  const r = await n1Run(name, [n1Frag("ISS-VALID"), { ...n1Frag(), issueRevision: revision }]);
  n1Stopped(name, r);
  ok(`N1 ${name}整批登记前拒绝零半包`, !existsSync(join(r.runDir, ip.PACKAGES_FILE)) && ip.readPackages(r.runDir).issues.size === 0 && listJobs(r.runDir).length === 0 && r.calls.dispatch.length === 0);
}
{
  const r = await n1Run("在册异事实显式v2不得自动bump", [{ ...n1Frag(), issueRevision: 2, facts: "改为1200元" }], {}, (runDir) => ip.registerIssue(runDir, "ISS-N1", n1Frag()));
  n1Stopped("在册异事实显式v2", r);
  const saved = ip.readPackages(r.runDir);
  const pkg = ip.getPackage(r.runDir, "PKG-ISS-N1");
  ok("N1 在册异事实拒绝后原事实/版本/批准不变", saved.seq === 2 && saved.issues.get("ISS-N1")?.fragment.facts === n1Frag().facts && pkg?.issueRevision === 1 && pkg?.packageRevision === 1 && pkg?.approvals.length === 0);
}
for (const [name, line] of [
  ["两套清单跨程序同号", n1Line("P02")],
  ["同程序不同核查步骤", n1Line("P01", "核对返还")],
  ["同版不同实际事实", n1Line("P01", "核对保证金", "已返还2000元")],
  ["不同修订跨程序仍撞号", n1Line("P02", "核对保证金", "少记1200元", "2")],
]) {
  const r = await n1Run(name, [n1Frag()], { published: () => `## 清单甲\n${n1Table(n1Line())}\n## 清单乙\n${n1Table(line)}` });
  n1Stopped(name, r);
  const log = readFileSync(join(r.root, "project_profile", "open_questions.md"), "utf-8");
  ok(`N1 ${name} 追加具体冲突来源与事实`, log.startsWith("原有待裁条目：不得覆盖\n") && log.includes("ISS-N1") && log.includes("P01") && log.includes("核对保证金") && log.includes("保证金少记1000元") && log.includes("analysis/问题清单候选.md:") && log.includes(line.includes("P02") ? "P02" : line.includes("核对返还") ? "核对返还" : "已返还2000元"));
}
{
  const r = await n1Run("保留三个撞号occurrences", [n1Frag()], { published: () => n1Table(`${n1Line()}\n${n1Line("P02")}\n${n1Line("P03")}`) });
  n1Stopped("三个occurrences", r);
  const log = readFileSync(join(r.root, "project_profile", "open_questions.md"), "utf-8");
  ok("N1 冲突日志保留全部occurrences不Map覆盖", ["P01", "P02", "P03"].every((s) => log.includes(s)));
}
for (const [name, changed] of [
  ["输入跨程序撞ID", { programId: "P02" }],
  ["输入核查步骤撞ID", { checkRecord: { checkId: "CHA-2", step: "核对返还" } }],
  ["输入同号异事实不得推为修订", { facts: "已返还2000元" }],
]) {
  const r = await n1Run(name, [n1Frag(), { ...n1Frag(), ...changed }]);
  n1Stopped(name, r);
  ok(`N1 ${name} 输入登记前停线（零受理/派发）`, ip.listPackages(r.runDir).length === 0 && listJobs(r.runDir).length === 0 && r.calls.dispatch.length === 0);
  const log = readFileSync(join(r.root, "project_profile", "open_questions.md"), "utf-8");
  ok(`N1 ${name} 日志含输入两处source`, log.includes("fragments.json#0") && log.includes("fragments.json#1"));
}
{
  const r = await n1Run("已登记输入撞号", [{ ...n1Frag(), programId: "P02" }], {}, (runDir) => ip.registerIssue(runDir, "ISS-N1", n1Frag()));
  n1Stopped("已登记输入撞号", r);
  ok("N1 已登记冲突保留ledger和新输入来源", readFileSync(join(r.root, "project_profile", "open_questions.md"), "utf-8").includes("issue-packages.jsonl"));
}
{
  const r = await n1Run("同rowId不同issue", [n1Frag(), n1Frag("ISS-N2")], {
    responseRows: [{ issueId: "ISS-N1", rowId: "L-ISS-N1", text: "简述1" }, { issueId: "ISS-N2", rowId: "L-ISS-N1", text: "简述2" }],
  });
  n1Stopped("同rowId不同issue", r);
  ok("N1 rowId冲突有具体日志", readFileSync(join(r.root, "project_profile", "open_questions.md"), "utf-8").includes("L-ISS-N1"));
}
{
  const long = { ...n1Frag(), facts: `完整事实${"甲".repeat(850)}结尾证据不得丢失` };
  const r = await n1Run("完整片段", [long]);
  ok("N1 唯一正常输入通过、不要求四清单齐全", !r.error && r.result?.review?.awaitingClearance === true);
  ok("N1 mergePrompt 包含>600片段全文", r.calls.dispatch.find((d) => d.requestId.startsWith("flow2-s4:merge:"))?.prompt.includes(JSON.stringify(long)));
}
{
  const line = n1Line("P01", "核对保证金", "合同A\\|B少记1000元，核查全文和证据定位不能只绑定JSON简述");
  const r = await n1Run("转义pipe发布全文hash", [n1Frag()], { published: () => n1Table(line) });
  ok("N1 标准pipe表格与转义pipe合法", !r.error && r.result?.review?.awaitingClearance === true);
  const bound = ip.getPackage(r.runDir, "PKG-ISS-N1")?.listRows[0];
  const fullHash = createHash("sha256").update(line).digest("hex").slice(0, 16);
  const shortHash = createHash("sha256").update(JSON.stringify({ issueId: "ISS-N1", rowId: "L-ISS-N1", text: "白描事实 ISS-N1" })).digest("hex").slice(0, 16);
  ok("N1 绑定actual full row hash而非JSON短text", bound?.fp === fullHash && bound?.fp !== shortHash);
}
{
  const line = "- L-ISS-N1｜发布全文：核对合同保证金与银行回单，少记1000元｜evidence/a.xlsx";
  const r = await n1Run("bullet全文hash", [n1Frag()], { published: () => `# 问题清单候选\n\n${line}\n` });
  ok("N1 兼容bullet L-ISS...｜text并绑定全文", !r.error && ip.getPackage(r.runDir, "PKG-ISS-N1")?.listRows[0]?.fp === createHash("sha256").update(line).digest("hex").slice(0, 16));
}
{
  const raw = `  ${n1Line()}  `;
  const r = await n1Run("实际行含空白", [n1Frag()], { published: () => n1Table(raw) });
  ok("N1 full row hash保留实际发布行前后空白", !r.error && ip.getPackage(r.runDir, "PKG-ISS-N1")?.listRows[0]?.fp === createHash("sha256").update(raw).digest("hex").slice(0, 16));
}
for (const [name, line] of [["发布单行program与输入撞号", n1Line("P02")], ["发布单行check与输入撞号", n1Line("P01", "核对返还")]]) {
  const r = await n1Run(name, [n1Frag()], { published: () => n1Table(line) });
  n1Stopped(name, r);
  const log = readFileSync(join(r.root, "project_profile", "open_questions.md"), "utf-8");
  ok(`N1 ${name} 输入和发布两处冲突都留痕`, log.includes("issue-packages.jsonl") && log.includes("analysis/问题清单候选.md:"));
}
for (const [name, line] of [["相同P02发布行撞在册", n1Line("P02")], ["相同错误核查步骤撞在册", n1Line("P01", "核对返还")]]) {
  const r = await n1Run(name, [n1Frag()], { published: () => n1Table(`${line}\n${line}`) });
  n1Stopped(name, r);
  const log = readFileSync(join(r.root, "project_profile", "open_questions.md"), "utf-8");
  ok(`N1 ${name}保留baseline及全部真实行号并append`, log.startsWith("原有待裁条目：不得覆盖\n") && log.includes("issue-packages.jsonl") && log.includes("analysis/问题清单候选.md:3") && log.includes("analysis/问题清单候选.md:4") && log.includes("P01") && log.includes(name.includes("P02") ? "P02" : "核对返还"));
}
for (const [name, first, second] of [
  ["互异错误程序不能先抛丢在册", n1Line("P02"), n1Line("P03")],
  ["互异错误步骤不能先抛丢在册", n1Line("P01", "核对返还"), n1Line("P01", "核对合同")],
]) {
  const r = await n1Run(name, [n1Frag()], { published: () => n1Table(`${first}\n${second}`) });
  n1Stopped(name, r);
  const log = readFileSync(join(r.root, "project_profile", "open_questions.md"), "utf-8");
  ok(`N1 ${name}聚合三方全部来源且不覆盖`, log.startsWith("原有待裁条目：不得覆盖\n") && log.includes("issue-packages.jsonl") && log.includes("analysis/问题清单候选.md:3") && log.includes("analysis/问题清单候选.md:4") && log.includes("P01") && log.includes("核对保证金"));
}
{
  const r = await n1Run("同号明确修订",  [n1Frag()], { published: () => `## 历史v1\n${n1Table(n1Line())}\n## 当前v2\n${n1Table(n1Line("P01", "核对保证金", "补充事实1200元", "2"))}` }, (runDir) => {
    ip.registerIssue(runDir, "ISS-N1", n1Frag());
    ip.bumpIssueRevision(runDir, "ISS-N1", { reason: "合法人审修订" });
  });
  ok("N1 同逻辑问题明确不同issueRevision修订不误伤", !r.error && r.result?.review?.awaitingClearance === true && ip.getPackage(r.runDir, "PKG-ISS-N1")?.listRows[0]?.issueRevision === 2);
  ok("N1 同号修订仅绑定当前发布行全文", ip.getPackage(r.runDir, "PKG-ISS-N1")?.listRows[0]?.fp === createHash("sha256").update(n1Line("P01", "核对保证金", "补充事实1200元", "2")).digest("hex").slice(0, 16));
}
for (const [name, cfg, code] of [
  ["多余未注册行", { published: () => `# 候选\n- L-ISS-N1｜合法事实\n- L-ISS-EXTRA｜未经受理的多余事实和原始证据\n` }],
  ["发布缺行JSON仍齐", { published: () => "# 问题清单候选\n\n只有标题和说明而没有编号行。此内容刻意超过五十字节，不能按文件长度当成合格清单。\n" }],
  ["发布与受理rowId失配", { published: () => n1Table(n1Line().replace("L-ISS-N1", "L-OTHER")) }],
  ["JSON无rows不得默默空数组", { mergeAnswer: '{"done":true}' }],
  // 诚实未完成登记受阻，不走归并受理或自动换号；以下专项验证跨运行与明确放行。
  ["JSON未done", { mergeAnswer: '{"rows":[{"issueId":"ISS-N1","rowId":"L-ISS-N1","text":"短事实"}],"done":false}' }, "DISPATCH_BLOCKED"],
  ["发布错误版本", { published: () => n1Table(n1Line("P01", "核对保证金", "事实", "3")) }],
]) {
  const r = await n1Run(name, [n1Frag()], cfg);
  n1Stopped(name, r, code);
}
{ // 诚实未完成保持受阻；原任务不假完成，跨运行不重派，明确处置后换号继续。
  const r = await n1Run("JSON未done-受阻链", [n1Frag()], { mergeAnswer: '{"rows":[{"issueId":"ISS-N1","rowId":"L-ISS-N1","text":"短事实"}],"done":false}' });
  const merges = r.calls.dispatch.filter(d => d.requestId.startsWith("flow2-s4:merge:")).map(d => d.requestId);
  ok("N1 JSON未done：首次受阻且只派发一次", merges.length === 1 && r.error?.code === "DISPATCH_BLOCKED");
  ok("N1 JSON未done：账面blocked、无dispatch-done回执", merges.every(id => { const j=listJobs(r.runDir).find(x=>x.jobId===id); return j?.status==="blocked" && !j.receipts.some(x=>x.gate==="dispatch"&&x.status==="done"); }));
  const before=r.calls.dispatch.length;
  let error=null; try { await runFlow2S4(r.argv,r.deps); } catch(e) { error=e; }
  ok("N1 JSON未done：同一运行续跑不派发、不送审", error?.code==="DISPATCH_BLOCKED" && r.calls.dispatch.length===before);
  const released=demoteJob(r.runDir,merges[0],{reason:"已查明并修正输入，明确继续"});
  const corrected=mkDeps(r.root);
  const next=await runFlow2S4(r.argv,corrected.deps);
  ok("N1 JSON未done：明确放行后新轮完成并送审", released.ok && next.review?.awaitingClearance===true && listJobs(r.runDir).find(j=>j.jobId===released.redispatchAs)?.status==="done");
  ok("N1 JSON未done：放行不改原受阻历史", listJobs(r.runDir).find(j=>j.jobId===merges[0])?.status==="blocked");
}

{
  const root = mkProject("N1-G4-full-list"), runDir = mkRun("N1-G4-full-list", root);
  const file = join(root, "fragments.json");
  writeFileSync(file, JSON.stringify([n1Frag(), n1Frag("ISS-N2")]));
  mkPack(root, "ISS-N1"); mkPack(root, "ISS-N2");
  const { deps, calls } = mkDeps(root);
  const argv = ["--project-root", root, "--run-dir", runDir, "--issues-json", file];
  await runFlow2S4(argv, deps);
  mkdirSync(join(root, "反馈"), { recursive: true });
  writeFileSync(join(root, "反馈", "S4.md"), "ISS-N2 白描补齐。\n");
  await runFlow2S4(argv, deps);
  const published = readFileSync(join(root, "analysis", "问题清单候选.md"), "utf-8");
  ok("N1 人审局部换版发布仍覆盖全批未改行", published.includes("L-ISS-N1") && published.includes("L-ISS-N2"));
  // #4-#6 配套：提示词格式改「问题号（线索号 …）：」，断言随改
  ok("N1 人审局部换版未改问题底稿不重派", calls.dispatch.filter((d) => d.requestId.startsWith("flow2-s4:wp:") && d.prompt.includes("ISS-N1（线索号")).length === 1);
}

rmSync(t, { recursive: true, force: true });
console.log(`\nflow2-s4-selftest：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
