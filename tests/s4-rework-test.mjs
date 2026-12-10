import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, renameSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { runFlow2S4 } from "../scripts/flow2-s4.mjs";
import { acquire } from "../src/control.mjs";
import * as dr from "../src/defect-registry.mjs";
import * as ip from "../src/issue-package.mjs";
import { submitJob, transitionJob, getJob, inputHash } from "../src/job-ledger.mjs";
import { humanConfirm, decide } from "../src/gates.mjs";
import { paperRel, writePaper, paperText, sheetNames, renameFirstSheet } from "./xlsx-paper-fixture.mjs";
import { findingsAnswer } from "./findings-fixture.mjs"; // 交付 redesign：并归段共享夹具

const GOOD_NOTE = "合同与原始凭证一致，保证金少记1000元，证据第1页";

function fixture(t, options = {}) {
  const base = mkdtempSync(join(tmpdir(), "s4-rework-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "project"), runDir = join(base, "run");
  for (const dir of [root, runDir, join(root, "materials", "ISS-A"), join(root, "evidence"), join(root, "deliverables"), join(root, "analysis")]) mkdirSync(dir, { recursive: true });
  acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  writeFileSync(join(root, "evidence", "a.txt"), "自测原始凭证");
  const detailRows = options.detailRows ?? 1;
  writeFileSync(join(root, "materials", "ISS-A", "manifest.json"), JSON.stringify({ issueId: "ISS-A", programId: "P01", revision: 1, facts: "自测保证金少记1000元", evidence: [{ file: "evidence/a.txt" }], details: [{ table: "原始记录", rows: detailRows, columns: ["编号", "金额"] }], trail: [{ read: "自测凭证第1页", conclusion: "保证金少记1000元" }] }));
  writeFileSync(join(root, "materials", "ISS-A", "detail.jsonl"), Array.from({ length: detailRows }, (_, i) => JSON.stringify({ table: "原始记录", 编号: `A${i + 1}`, 金额: 1000 * (i + 1) }) + "\n").join(""));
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
  const GOOD = GOOD_NOTE;
  const calls = [], observations = [], reviewOpts = [], abandons = [];
  let verifierCalls = 0, reworkCalls = 0, reviews = 0, firstCoverage;
  const failItem = { checkId: "V-A", level: "P1", issueId: "ISS-A", owner: "working-paper-writer", text: "核对明细仍含待修复文字，须以原始凭证重写" };
  const deps = {
    openRun: async () => ({ runDir, cwd: root, ctx: {}, close: async () => {} }),
    paperProbes: async () => [], // A1 必需能力桩（假探针零命中，等价旧 if(deps.paperProbes) 跳过）
    answerText: async (_run, settled) => settled.answer,
    // 清单 xlsx 出厂渲染仿真（照 flow2-s4-selftest 口径）：按脚本名落占位件，不真跑 python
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
        mkdirSync(join(root, "analysis"), { recursive: true }); // 候选 md 归 analysis/（2026-11-25 裁定：中间件不进 deliverables/）
        writeFileSync(join(root, "analysis", "问题清单候选.md"), `# 自测问题清单候选\n\n- L-ISS-A｜${text}\n${options.mixed ? `- L-ISS-B｜${text}\n` : ""}`);
        answer = { done: true, rows: [{ issueId: "ISS-A", rowId: "L-ISS-A", text }, ...(options.mixed ? [{ issueId: "ISS-B", rowId: "L-ISS-B", text }] : [])] };
      } else if (requestId.startsWith("flow2-s4:wp:")) {
        // 写手只编提示词列出的问题：随批保留的已验收件不得被重写。
        const wpN = calls.filter((c) => c.requestId.startsWith("flow2-s4:wp:")).length; // 含本次
        const wps = [];
        if (prompt.includes("ISS-A（")) {
          const file = options.writeA ? options.writeA(root) : writePaper(root, "ISS-A", options.goodPaper ? GOOD : "待修复；原始凭证金额1000元；本件仅供自动测试");
          wps.push({ issueId: "ISS-A", wpId: "WP-ISS-A", file });
        }
        if (options.mixed && prompt.includes("ISS-B（")) {
          // B3 回归可按 wp 轮次指定 B 件行为：write（默认）/ skip（不落盘不回报，清掉残件）/ empty（交空文件）
          const mode = options.bPaper ? options.bPaper(wpN) : "write";
          const bRel = paperRel("ISS-B");
          if (mode === "write") wps.push({ issueId: "ISS-B", wpId: "WP-ISS-B", file: writePaper(root, "ISS-B", "本件始终合格；合同与原始凭证完全一致；不能因A件失败而被改写") });
          else if (mode === "empty") { mkdirSync(join(root, "analysis", "底稿"), { recursive: true }); writeFileSync(join(root, bRel), ""); wps.push({ issueId: "ISS-B", wpId: "WP-ISS-B", file: bRel }); }
          else rmSync(join(root, bRel), { force: true });
        }
        answer = { done: true, wps };
      } else if (requestId.startsWith("flow2-s4:rework:")) {
        reworkCalls++;
        if (options.reworkPaper) options.reworkPaper(root, reworkCalls);
        else if (options.repair !== false) writePaper(root, "ISS-A", options.changingRules
          ? `待修复规则${reworkCalls + 1}；原始凭证金额1000元；已真正修复前一规则`
          : GOOD);
        answer = { done: true };
      } else if (requestId.startsWith("flow2-s4:verify:")) {
        const line = prompt.split("\n").find((value) => value.startsWith("验收对象版本："));
        const coverage = line ? JSON.parse(line.slice("验收对象版本：".length)) : [];
        const defects = [...dr.readDefects(runDir).defects.values()].filter((d) => d.objectId === "pkg:PKG-ISS-A");
        observations.push({ agent, defects, coverage });
        if (agent === "qa-gatekeeper") {
          if (options.qaAbortAfterRework && reworkCalls) return { status: "unanswered", reason: "自测QA未执行完" };
          if (options.interruptQa && options.interruptRound === verifierCalls) throw new Error("自测进程在双复核受理后中断");
          answer = { done: true, coverage, fail_items: [] };
        } else {
          verifierCalls++;
          firstCoverage ??= coverage;
          const failed = paperText(paper).includes("待修复");
          const item = options.changingRules ? { ...failItem, checkId: `RULE-${reworkCalls + 1}`, text: `实际文件暴露规则${reworkCalls + 1}，修复本项` } : failItem;
          answer = { done: true, coverage: options.staleCoverage && reworkCalls ? firstCoverage : coverage, checks: failed ? [item] : [] };
          if (options.verifierAnswer) answer = options.verifierAnswer(answer, { verifierCalls, reworkCalls });
          if (options.interruptRound === verifierCalls) throw new Error("自测进程在双复核受理后中断");
          if (options.mutateAfterVerify && reworkCalls) writePaper(root, "ISS-A", "重验派发后文件被更改：待修复；原始凭证金额1000元");
        }
      } else {
        const fx = findingsAnswer({ requestId, prompt, root }); // 交付 redesign：并归段共享夹具
        { const _rb = handleReviewDispatch(agent, requestId, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执
        if (!fx) throw new Error(`意外自测派发：${requestId}`);
        answer = fx;
      }
      return { status: "done", conversationId: `test-${requestId}`, answer: JSON.stringify(answer) };
    },
    abandonRequest: async (_run, rid) => { abandons.push({ rid, status: getJob(runDir, rid)?.status, beforeCalls: calls.length }); return "idle"; },
  };
  return {
    root, runDir, paper, calls, observations, fragments, reviewOpts, abandons,
    run: () => runFlow2S4(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--issues-json", fragments], deps),
    counts: () => ({ verifierCalls, reworkCalls, reviews }),
  };
}

test("作者真的改文件后仍阻断，双复核通过才关闭当前文件版本", async (t) => {
  const f = fixture(t);
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true);
  const second = f.observations.filter((o) => o.agent === "verifier")[1];
  assert.ok(second.defects.some((d) => d.status !== "closed" && d.blocking), "作者done不能提前销项");
  const defect = [...dr.readDefects(f.runDir).defects.values()].find((d) => d.checkId === "V-A");
  assert.equal(defect.status, "closed");
  assert.equal(defect.closedAtVersion, second.coverage[0]?.objectVersion);
  const fp = createHash("sha256").update(readFileSync(f.paper)).digest("hex").slice(0, 16);
  assert.ok(defect.closedAtVersion?.includes(fp), "关闭版本必须绑定重验文件内容");
  assert.equal(f.counts().reworkCalls, 1);
});

const CHECKLIST = join("analysis", "核查清单.md"); // S3/S4 共有人读台账落 analysis/（2026-11-25 裁定：md 不进 deliverables/）
// 10-30 裁定第8条：达返工上限不停线，未决项记入核查清单随 G4 联合停点交人工，且不随批准送审。
function assertCappedAtG4(f, result, { reviews = 1 } = {}) {
  assert.notEqual(result.awaitingRework, true, "达上限不得停线");
  assert.equal(f.counts().reviews, reviews, "须随G4联合停点交人工");
  assert.deepEqual(result.capped, ["ISS-A"]);
  assert.equal(dr.assertNotBlocked(f.runDir, { objectId: "pkg:PKG-ISS-A" }).ok, false);
  const pending = dr.listOpen(f.runDir, { objectId: "pkg:PKG-ISS-A", blocking: true });
  assert.ok(pending.length && pending.every((d) => d.status === "awaiting-human"));
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").state, "需返工");
  const list = readFileSync(join(f.root, CHECKLIST), "utf-8");
  assert.ok(list.includes("ISS-A") && pending.every((d) => list.includes(d.defectId) && list.includes(d.checkId)), "未决项须在核查清单显形");
  assert.ok(f.reviewOpts.at(-1).deliverables.includes(CHECKLIST), "核查清单须随G4送人工");
}

test("作者仅回done且未改文件，三次真实复核失败后带核查清单进G4，不停线也不销项", async (t) => {
  const f = fixture(t, { repair: false, reviewDeliverable: async (run) => ({ approved: true, decision: syntheticConfirm(run.runDir, { stage: "S4", g: "G4", matter: "合成 G4 批准（夹具）", approver: "op" }).d, clearedBy: "human" }) });
  const result = await f.run();
  assertCappedAtG4(f, result);
  const defect = [...dr.readDefects(f.runDir).defects.values()].find((d) => d.checkId === "V-A");
  assert.equal(defect.status, "awaiting-human");
  assert.equal(defect.rounds, 3);
  assert.ok(readFileSync(join(f.root, CHECKLIST), "utf-8").includes(defect.text));
  assert.ok(paperText(f.paper).includes("待修复"));
  assert.equal(ip.currentApproval(f.runDir, "PKG-ISS-A"), null, "未决问题不随批准送审");
});

test("达上限后人工关闭全部缺陷，重跑不卡死：仍随核查清单进G4、不再复核", async (t) => {
  const f = fixture(t, { repair: false });
  await f.run();
  const file = join(f.runDir, "defects.jsonl");
  for (const d of dr.listOpen(f.runDir, { objectId: "pkg:PKG-ISS-A" })) {
    writeFileSync(file, readFileSync(file, "utf-8") + JSON.stringify({ op: "defect", defect: { ...d, status: "closed", history: [...d.history, { from: d.status, to: "closed", note: "人工裁定" }] } }) + "\n");
  }
  const before = f.counts();
  const result = await f.run();
  assert.notEqual(result.awaitingRework, true, "人工已裁定不能变成永久停线");
  assert.deepEqual(result.capped, ["ISS-A"]);
  assert.equal(f.counts().verifierCalls, before.verifierCalls, "三轮用尽不开第四轮");
  assert.equal(f.counts().reviews, before.reviews + 1);
  assert.ok(readFileSync(join(f.root, CHECKLIST), "utf-8").includes("ISS-A"));
  assert.ok(f.reviewOpts.at(-1).deliverables.includes(CHECKLIST));
  assert.equal(ip.currentApproval(f.runDir, "PKG-ISS-A"), null);
});

test("跨段缺陷停线后无变化重跑只回放不扣轮；外部返工完成后真实重验", async (t) => {
  const state = { fixed: false };
  const f = fixture(t, { verifierAnswer: (answer) => state.fixed ? { ...answer, checks: [] } : { ...answer, checks: answer.checks.map((c) => ({ ...c, owner: "audit-scientist" })) } });
  const first = await f.run();
  assert.equal(first.awaitingRework, true);
  const calls1 = f.counts().verifierCalls;
  assert.equal((await f.run()).awaitingRework, true);
  assert.equal(f.counts().verifierCalls, calls1, "无变化重跑不重复复核");
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 1);
  const defect = dr.listOpen(f.runDir, { objectId: "pkg:PKG-ISS-A", blocking: true })[0];
  const jobId = `flow2-s4:rework:${defect.defectId}`;
  assert.equal(transitionJob(f.runDir, jobId, "running").ok, true);
  assert.equal(transitionJob(f.runDir, jobId, "done").ok, true);
  state.fixed = true;
  const third = await f.run();
  assert.equal(f.counts().verifierCalls, calls1 + 1, "外部返工完成须真实重验");
  assert.equal(dr.readDefects(f.runDir).defects.get(defect.defectId).status, "closed");
  assert.equal(third.review?.awaitingClearance, true);
});

test("跨段缺陷经人工关闭后重跑真实重验，不回放旧失败", async (t) => {
  const state = { fixed: false };
  const f = fixture(t, { verifierAnswer: (answer) => state.fixed ? { ...answer, checks: [] } : { ...answer, checks: answer.checks.map((c) => ({ ...c, owner: "audit-scientist" })) } });
  await f.run();
  const calls1 = f.counts().verifierCalls;
  const d = dr.listOpen(f.runDir, { objectId: "pkg:PKG-ISS-A", blocking: true })[0];
  const file = join(f.runDir, "defects.jsonl");
  writeFileSync(file, readFileSync(file, "utf-8") + JSON.stringify({ op: "defect", defect: { ...d, status: "closed", history: [...d.history, { from: d.status, to: "closed", note: "人工裁定" }] } }) + "\n");
  state.fixed = true;
  const result = await f.run();
  assert.equal(f.counts().verifierCalls, calls1 + 1);
  assert.equal(result.review?.awaitingClearance, true);
});

test("核查清单待裁段幂等替换，保留前段核查内容", async (t) => {
  const f = fixture(t, { repair: false });
  writeFileSync(join(f.root, CHECKLIST), "# 核查清单（S3）\n\n## CHK-1（P01｜结论 confirmed）\n- 过程：自测\n");
  await f.run();
  writeFileSync(join(f.root, CHECKLIST), readFileSync(join(f.root, CHECKLIST), "utf-8") + "\n## CHK-2（人工补记）\n- 后续\n");
  await f.run();
  const list = readFileSync(join(f.root, CHECKLIST), "utf-8");
  assert.ok(list.startsWith("# 核查清单（S3）\n\n## CHK-1（P01｜结论 confirmed）\n- 过程：自测\n"));
  assert.equal(list.split("## CHK-2（人工补记）").length - 1, 1, "待裁段之后的内容不得被截掉");
  const defect = [...dr.readDefects(f.runDir).defects.values()].find((d) => d.checkId === "V-A");
  assert.equal(list.split(defect.defectId).length - 1, 1, "重跑不重复追加");
});

test("核查清单带BOM且待裁段居首、其后接三级标题时，重跑不重复也不吞后文", async (t) => {
  const f = fixture(t, { repair: false });
  writeFileSync(join(f.root, CHECKLIST), "\uFEFF");
  await f.run();
  writeFileSync(join(f.root, CHECKLIST), readFileSync(join(f.root, CHECKLIST), "utf-8") + "### 附注（人工）\n- 保留\n");
  await f.run();
  const list = readFileSync(join(f.root, CHECKLIST), "utf-8");
  assert.ok(list.startsWith("\uFEFF## S4 返工达上限待裁事项"));
  assert.equal(list.split("## S4 返工达上限待裁事项").length - 1, 1);
  assert.ok(list.includes("### 附注（人工）\n- 保留\n"));
});

const crossCheck = (id) => ({ checkId: `V-${id}`, level: "P1", issueId: id, owner: "audit-scientist", text: `跨段${id}须分析侧改口径` });
function addIssueB(f, options, programId) {
  mkdirSync(join(f.root, "materials", "ISS-B"), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(f.root, "materials", "ISS-A", "manifest.json"), "utf-8"));
  writeFileSync(join(f.root, "materials", "ISS-B", "manifest.json"), JSON.stringify({ ...manifest, issueId: "ISS-B", programId }));
  writeFileSync(join(f.root, "materials", "ISS-B", "detail.jsonl"), readFileSync(join(f.root, "materials", "ISS-A", "detail.jsonl")));
  const items = JSON.parse(readFileSync(f.fragments, "utf-8"));
  writeFileSync(f.fragments, JSON.stringify([...items, { ...items[0], issueId: "ISS-B", programId }]));
  options.mixed = true;
}

test("批级缺陷随达上限进核查清单与G4，不停线，且不批准任何包", async (t) => {
  const f = fixture(t, { repair: false, reviewDeliverable: async (run) => ({ approved: true, decision: syntheticConfirm(run.runDir, { stage: "S4", g: "G4", matter: "合成 G4 批准（夹具）", approver: "op" }).d, clearedBy: "human" }),
    verifierAnswer: (answer) => answer.checks.length ? { ...answer, checks: [...answer.checks, { checkId: "V-G", level: "P1", owner: "working-paper-writer", text: "批级：清单格式不合规" }] } : answer });
  const result = await f.run();
  assert.notEqual(result.awaitingRework, true, "批级未决不得让达上限的批停线");
  assert.deepEqual(result.capped, ["ISS-A"]);
  const g = dr.listOpen(f.runDir, { objectId: "s4:batch:P01", blocking: true });
  assert.ok(g.length && g.every((d) => d.status === "awaiting-human"));
  const list = readFileSync(join(f.root, CHECKLIST), "utf-8");
  assert.ok(g.every((d) => list.includes(d.defectId) && list.includes(d.checkId)), "批级未决项须在核查清单显形");
  assert.ok(f.reviewOpts.at(-1).deliverables.includes(CHECKLIST));
  assert.equal(ip.currentApproval(f.runDir, "PKG-ISS-A"), null);
  assert.equal(result.approvalHeld, true, "批准被扣住须在结果里显形");
  const before = f.counts();
  assert.notEqual((await f.run()).awaitingRework, true);
  assert.equal(f.counts().verifierCalls, before.verifierCalls, "无变化重跑不再复核");
});

test("别组复核登记的批级缺陷不改本组状态指纹，无变化重跑两组都不扣轮", async (t) => {
  const options = { verifierAnswer: (answer) => ({ ...answer, checks: answer.coverage.some((c) => c.issueId === "ISS-A")
    ? [crossCheck("ISS-A")] : [crossCheck("ISS-B"), { checkId: "V-G", level: "P1", owner: "audit-scientist", text: "批级阻断事项" }] }) };
  const f = fixture(t, options);
  addIssueB(f, options, "P02");
  assert.equal((await f.run()).awaitingRework, true);
  const calls = f.counts().verifierCalls;
  for (let i = 0; i < 2; i++) await f.run();
  assert.equal(f.counts().verifierCalls, calls, "无变化重跑不得真实重验");
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 1, "P02 的批级缺陷不能烧 P01 的预算");
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-B", 1).used, 1);
  const [g] = dr.listOpen(f.runDir, { objectId: "s4:batch:P02", blocking: true });
  assert.ok(g, "批级事项归属登记它的组");
  for (const packageIds of [undefined, ["PKG-ISS-A"], ["PKG-ISS-A", "PKG-ISS-B"]]) {
    assert.equal(dr.closeDefect(f.runDir, g.defectId, { projectRoot: f.root, packageIds }).ok, false, `未经全组通过回执不得销批级项：${packageIds}`);
  }
});

test("本组批级缺陷外部返工完成后，干净重验即销项送审，通过的复核不扣轮", async (t) => {
  const state = { fixed: false };
  const f = fixture(t, { goodPaper: true, verifierAnswer: (answer) => state.fixed ? { ...answer, checks: [] } : { ...answer, checks: [{ checkId: "V-G", level: "P1", owner: "audit-scientist", text: "批级：清单格式不合规" }] } });
  assert.equal((await f.run()).awaitingRework, true);
  const [g] = [...dr.readDefects(f.runDir).defects.values()].filter((d) => d.checkId === "V-G");
  const jobId = `flow2-s4:rework:${g.defectId}`;
  transitionJob(f.runDir, jobId, "running"); transitionJob(f.runDir, jobId, "done");
  state.fixed = true;
  const calls = f.counts().verifierCalls;
  const result = await f.run();
  assert.equal(f.counts().verifierCalls, calls + 1);
  assert.ok(f.calls.filter((c) => c.agent === "verifier" && String(c.requestId ?? "").startsWith("flow2-s4:verify:")).at(-1).prompt.includes(g.defectId), "批级缺陷须进重验范围");
  assert.equal(dr.readDefects(f.runDir).defects.get(g.defectId).status, "closed");
  assert.equal(result.review?.awaitingClearance, true);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 1);
});

test("复核派发中断属执行故障：恢复回放通过即送审，不扣轮也不派返工", async (t) => {
  const options = { goodPaper: true, interruptRound: 1 };
  const f = fixture(t, options);
  await assert.rejects(f.run(), /自测进程/);
  delete options.interruptRound;
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 0);
  assert.equal(f.counts().reworkCalls, 0);
  assert.deepEqual(dr.listOpen(f.runDir, { objectId: "pkg:PKG-ISS-A" }), []);
});

test("组内A达上限剔出后，只复核B不能销组级批事项：随核查清单进G4且全批不批准", async (t) => {
  const state = { fixed: false };
  const f = fixture(t, { goodPaper: true, mixed: true, reviewDeliverable: async (run) => ({ approved: true, decision: syntheticConfirm(run.runDir, { stage: "S4", g: "G4", matter: "合成 G4 批准（夹具）", approver: "op" }).d, clearedBy: "human" }),
    verifierAnswer: (answer) => state.fixed ? { ...answer, checks: [] } : { ...answer, checks: [{ checkId: "V-G", level: "P1", owner: "audit-scientist", text: "批级：A与B行口径不一致" }] } });
  assert.equal((await f.run()).awaitingRework, true);
  const [g] = dr.listOpen(f.runDir, { objectId: "s4:batch:P01", blocking: true });
  assert.ok(g);
  for (const id of ["sim-1", "sim-2"]) dr.admitReviewAttempt(f.runDir, { packageIds: ["PKG-ISS-A"], attemptId: id, data: { sim: id } });
  transitionJob(f.runDir, `flow2-s4:rework:${g.defectId}`, "running"); transitionJob(f.runDir, `flow2-s4:rework:${g.defectId}`, "done");
  state.fixed = true;
  const result = await f.run();
  const last = f.calls.filter((c) => c.agent === "verifier" && String(c.requestId ?? "").startsWith("flow2-s4:verify:")).at(-1).prompt;
  assert.ok(last.includes("ISS-B：") && !last.includes("ISS-A："), "达上限的A不再复核");
  assert.notEqual(result.awaitingRework, true, "不停线");
  assert.deepEqual(result.capped, ["ISS-A"]);
  assert.equal(dr.readDefects(f.runDir).defects.get(g.defectId).status, "awaiting-human", "只复核部分包不得销组级事项");
  assert.ok(readFileSync(join(f.root, CHECKLIST), "utf-8").includes(g.defectId));
  assert.equal(result.approvalHeld, true);
  assert.equal(ip.currentApproval(f.runDir, "PKG-ISS-B"), null);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-B", 1).used, 1, "B本轮通过不扣轮");
});

test("组级批事项待裁时G4只改A，也须全组重验才能销项，B不得凭部分复核批准", async (t) => {
  const state = { fixed: false, revise: false };
  const f = fixture(t, { goodPaper: true, mixed: true,
    reviewDeliverable: async (_run, o) => {
      if (state.revise) { state.revise = false; state.mark = f.calls.length; await o.revise("请改 ISS-A 的表述", 1); }
      return { approved: true, decision: syntheticConfirm(_run.runDir, { stage: "S4", g: "G4", matter: "合成 G4 批准（夹具）", approver: "op" }).d, clearedBy: "human" };
    },
    verifierAnswer: (answer) => state.fixed ? { ...answer, checks: [] } : { ...answer, checks: [{ checkId: "V-G", level: "P1", owner: "audit-scientist", impactProven: true, text: "批级：A与B行口径不一致" }] } });
  assert.equal((await f.run()).awaitingRework, true);
  const [g] = dr.listOpen(f.runDir, { objectId: "s4:batch:P01", blocking: true });
  for (const id of ["sim-1", "sim-2"]) dr.admitReviewAttempt(f.runDir, { packageIds: ["PKG-ISS-A"], attemptId: id, data: { sim: id } });
  transitionJob(f.runDir, `flow2-s4:rework:${g.defectId}`, "running"); transitionJob(f.runDir, `flow2-s4:rework:${g.defectId}`, "done");
  state.fixed = true; state.revise = true;
  await f.run();
  const after = f.calls.slice(state.mark).filter((c) => c.agent === "verifier" && String(c.requestId ?? "").startsWith("flow2-s4:verify:")).map((c) => c.prompt);
  assert.ok(after.length && after.every((p) => p.includes("ISS-A：") && p.includes("ISS-B：")), "批级未决时改稿重验须覆盖全组");
  assert.equal(dr.readDefects(f.runDir).defects.get(g.defectId).status, "closed", "全组干净重验才销项");
  assert.ok(ip.currentApproval(f.runDir, "PKG-ISS-B"), "全组重验销项后B随批批准");
});

test("组级批事项按登记时的全组包销项：只交部分包的回执不能销", async (t) => {
  const f = fixture(t, { goodPaper: true, mixed: true, verifierAnswer: (answer) => ({ ...answer, checks: [] }) });
  await f.run();
  const g = dr.registerFromReceipt(f.runDir, { checkId: "V-G", level: "P1", text: "批级事项" }, { objectId: "s4:batch:P01", objectVersion: "x", source: "verifier:s4", stage: "S4", owner: "audit-scientist", attemptId: "a1", scopePackages: ["PKG-ISS-A", "PKG-ISS-B"] }).defect;
  assert.deepEqual(g.scopePackages, ["PKG-ISS-A", "PKG-ISS-B"]);
  const again = dr.registerFromReceipt(f.runDir, { checkId: "V-G", level: "P1", text: "批级事项二" }, { objectId: "s4:batch:P01", objectVersion: "y", source: "verifier:s4", stage: "S4", owner: "audit-scientist", attemptId: "a2", scopePackages: ["PKG-ISS-B"] }).defect;
  assert.deepEqual(again.scopePackages, ["PKG-ISS-A", "PKG-ISS-B"], "再登记只能扩不能缩");
});

test("组级批事项未决时同组已完整的包随组重验：只复核A不会永久停线", async (t) => {
  const state = { phase: 0 };
  const x0 = { checkId: "V-G", level: "P1", owner: "audit-scientist", text: "批级：A与B行口径不一致" };
  const f = fixture(t, { goodPaper: true, mixed: true, reviewDeliverable: async (run) => ({ approved: true, decision: syntheticConfirm(run.runDir, { stage: "S4", g: "G4", matter: "合成 G4 批准（夹具）", approver: "op" }).d, clearedBy: "human" }),
    verifierAnswer: (answer) => state.phase === 0 ? { ...answer, checks: [x0] }
      : state.phase === 1 ? { ...answer, checks: answer.coverage.some((c) => c.issueId === "ISS-A") ? [crossCheck("ISS-A")] : [] }
      : { ...answer, checks: [] } });
  await f.run();
  const [x] = dr.listOpen(f.runDir, { objectId: "s4:batch:P01", blocking: true });
  transitionJob(f.runDir, `flow2-s4:rework:${x.defectId}`, "running"); transitionJob(f.runDir, `flow2-s4:rework:${x.defectId}`, "done");
  state.phase = 1;
  await f.run();
  for (const d of dr.listOpen(f.runDir, { objectId: "pkg:PKG-ISS-A", blocking: true })) {
    transitionJob(f.runDir, `flow2-s4:rework:${d.defectId}`, "running"); transitionJob(f.runDir, `flow2-s4:rework:${d.defectId}`, "done");
  }
  state.phase = 2;
  const result = await f.run();
  const last = f.calls.filter((c) => c.agent === "verifier" && String(c.requestId ?? "").startsWith("flow2-s4:verify:")).at(-1).prompt;
  assert.ok(last.includes("ISS-A：") && last.includes("ISS-B："), "组级事项须由覆盖全组的复核处理");
  assert.equal(dr.readDefects(f.runDir).defects.get(x.defectId).status, "closed");
  assert.notEqual(result.awaitingRework, true);
  assert.ok(ip.currentApproval(f.runDir, "PKG-ISS-B"));
});

test("组级批事项登记时的问题移出本批后，程序销不了：不停线，随核查清单交G4且不批准", async (t) => {
  const state = { fixed: false };
  const options = { goodPaper: true, mixed: true, reviewDeliverable: async (run) => ({ approved: true, decision: syntheticConfirm(run.runDir, { stage: "S4", g: "G4", matter: "合成 G4 批准（夹具）", approver: "op" }).d, clearedBy: "human" }),
    verifierAnswer: (answer) => state.fixed ? { ...answer, checks: [] } : { ...answer, checks: [{ checkId: "V-G", level: "P1", owner: "audit-scientist", text: "批级：A与B行口径不一致" }] } };
  const f = fixture(t, options);
  await f.run();
  const [x] = dr.listOpen(f.runDir, { objectId: "s4:batch:P01", blocking: true });
  transitionJob(f.runDir, `flow2-s4:rework:${x.defectId}`, "running"); transitionJob(f.runDir, `flow2-s4:rework:${x.defectId}`, "done");
  state.fixed = true; options.mixed = false;
  writeFileSync(f.fragments, JSON.stringify(JSON.parse(readFileSync(f.fragments, "utf-8")).filter((i) => i.issueId !== "ISS-B")));
  const result = await f.run();
  assert.notEqual(result.awaitingRework, true, "程序销不了的批级项不得停线");
  assert.equal(result.approvalHeld, true);
  assert.equal(dr.readDefects(f.runDir).defects.get(x.defectId).status, "awaiting-human");
  assert.ok(readFileSync(join(f.root, CHECKLIST), "utf-8").includes(x.defectId));
  assert.ok(f.reviewOpts.at(-1).deliverables.includes(CHECKLIST));
  assert.equal(ip.currentApproval(f.runDir, "PKG-ISS-A"), null);
});

test("旧版无组号批级缺陷不拦组复核也不停线：随核查清单进G4，人工关闭后批准生效", async (t) => {
  const f = fixture(t, { goodPaper: true, reviewDeliverable: async (run) => ({ approved: true, decision: syntheticConfirm(run.runDir, { stage: "S4", g: "G4", matter: "合成 G4 批准（夹具）", approver: "op" }).d, clearedBy: "human" }) });
  const old = dr.registerFromReceipt(f.runDir, { checkId: "V-OLD", level: "P1", text: "旧版批级事项" }, { objectId: "s4:batch", objectVersion: "flow2-s4:verify:old", source: "verifier:s4", stage: "S4", owner: "audit-scientist" }).defect;
  const r1 = await f.run();
  assert.notEqual(r1.awaitingRework, true, "旧版批级未决不得停线");
  assert.equal(r1.approvalHeld, true);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 0, "旧版批级事项不得烧组预算");
  assert.equal(dr.readDefects(f.runDir).defects.get(old.defectId).status, "awaiting-human");
  assert.ok(readFileSync(join(f.root, CHECKLIST), "utf-8").includes(old.defectId), "旧版批级事项须在核查清单显形");
  assert.ok(f.reviewOpts.at(-1).deliverables.includes(CHECKLIST));
  assert.equal(ip.currentApproval(f.runDir, "PKG-ISS-A"), null);
  const calls = f.counts().verifierCalls;
  const cur = dr.readDefects(f.runDir).defects.get(old.defectId);
  const file = join(f.runDir, "defects.jsonl");
  writeFileSync(file, readFileSync(file, "utf-8") + JSON.stringify({ op: "defect", defect: { ...cur, status: "closed", history: [...cur.history, { from: cur.status, to: "closed", note: "人工裁定" }] } }) + "\n");
  const r2 = await f.run();
  assert.equal(f.counts().verifierCalls, calls, "人工关闭旧版事项不须重验");
  assert.notEqual(r2.approvalHeld, true);
  assert.ok(ip.currentApproval(f.runDir, "PKG-ISS-A"), "人工关闭后批准生效");
});

test("跨段返工任务只开始未完成，重跑仍回放不扣轮", async (t) => {
  const f = fixture(t, { verifierAnswer: (answer) => ({ ...answer, checks: answer.checks.map((c) => ({ ...c, owner: "audit-scientist" })) }) });
  await f.run();
  const calls = f.counts().verifierCalls;
  const d = dr.listOpen(f.runDir, { objectId: "pkg:PKG-ISS-A", blocking: true })[0];
  assert.equal(transitionJob(f.runDir, `flow2-s4:rework:${d.defectId}`, "running").ok, true);
  await f.run();
  assert.equal(f.counts().verifierCalls, calls);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 1);
});

test("别组新登记的批级留痕项不让本组无变化重跑白烧预算", async (t) => {
  const options = { verifierAnswer: (answer) => ({ ...answer, checks: answer.coverage.some((c) => c.issueId === "ISS-A")
    ? [crossCheck("ISS-A")] : [crossCheck("ISS-B"), { checkId: "V-G", level: "P2", owner: "audit-scientist", text: "批级留痕事项" }] }) };
  const f = fixture(t, options);
  addIssueB(f, options, "P02");
  await f.run();
  const calls = f.counts().verifierCalls;
  await f.run();
  await f.run();
  assert.equal(f.counts().verifierCalls, calls);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 1);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-B", 1).used, 1);
});

test("同组混批里A达上限后无变化重跑，回放整批记录，不白烧B的预算", async (t) => {
  const options = { verifierAnswer: (answer) => ({ ...answer, checks: answer.coverage.map((c) => crossCheck(c.issueId)) }) };
  const f = fixture(t, options);
  await f.run();
  const d = dr.listOpen(f.runDir, { objectId: "pkg:PKG-ISS-A", blocking: true })[0];
  transitionJob(f.runDir, `flow2-s4:rework:${d.defectId}`, "running");
  transitionJob(f.runDir, `flow2-s4:rework:${d.defectId}`, "done");
  await f.run();
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 2);
  addIssueB(f, options, "P01");
  await f.run();
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 3);
  const calls = f.counts().verifierCalls, usedB = dr.reviewBudget(f.runDir, "PKG-ISS-B", 1).used;
  await f.run();
  await f.run();
  assert.equal(f.counts().verifierCalls, calls, "无变化重跑不得新开复核");
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-B", 1).used, usedB);
});

test("返工后verifier通过但QA未完成，缺陷仍阻断", async (t) => {
  const f = fixture(t, { qaAbortAfterRework: true });
  await assert.rejects(f.run(), /自测QA未执行完/);
  assert.equal(f.counts().reviews, 0);
  assert.equal(dr.assertNotBlocked(f.runDir, { objectId: "pkg:PKG-ISS-A" }).ok, false);
  assert.notEqual([...dr.readDefects(f.runDir).defects.values()][0]?.status, "closed");
});

test("旧文件版本的通过回执不能关闭新文件版本缺陷", async (t) => {
  const f = fixture(t, { staleCoverage: true });
  assertCappedAtG4(f, await f.run());
});

test("A包返工输入不捞B包阻断缺陷", async (t) => {
  const f = fixture(t);
  const foreign = dr.registerFromReceipt(f.runDir, { checkId: "V-B", level: "P1", text: "B包不应在A包返工中派发" }, { objectId: "pkg:PKG-ISS-B", objectVersion: "v1", source: "verifier:s4", stage: "S4", owner: "working-paper-writer" }).defect;
  await f.run();
  const reworks = f.calls.filter((c) => c.requestId.startsWith("flow2-s4:rework:"));
  assert.equal(reworks.length, 1);
  assert.ok(reworks.every((c) => !c.prompt.includes(foreign.defectId) && !c.prompt.includes("B包")));
  assert.deepEqual(dr.readDefects(f.runDir).defects.get(foreign.defectId), foreign);
});

test("不同重验轮保留不同快照，不覆写首轮失败证据", async (t) => {
  const f = fixture(t);
  await f.run();
  const dir = join(f.runDir, "flow2-s4-snaps");
  const names = readdirSync(dir).filter((name) => name.startsWith("verify-"));
  assert.equal(names.length, 2);
  assert.ok(names.some((name) => name.endsWith("-r1.json")));
  assert.ok(names.some((name) => name.endsWith("-r2.json")));
  const initial = JSON.parse(readFileSync(join(dir, names.find((name) => name.endsWith("-r1.json"))), "utf-8"));
  assert.equal(initial.checks.length, 1);
});

test("已人工关闭的缺陷复发另立新缺陷返工，原关闭记录原样保留", async (t) => {
  const f = fixture(t);
  const original = dr.registerFromReceipt(f.runDir, { checkId: "V-A", level: "P1", text: "人工已裁定事项" }, { objectId: "pkg:PKG-ISS-A", objectVersion: "old", source: "verifier:s4", stage: "S4", owner: "working-paper-writer" }).defect;
  writeFileSync(join(f.runDir, "defects.jsonl"), JSON.stringify({ op: "defect", defect: { ...original, status: "closed", closedAtVersion: "old", history: [...original.history, { from: "open", to: "closed", note: "人工裁定" }] } }) + "\n");
  const closed = dr.readDefects(f.runDir).defects.get(original.defectId);
  const result = await f.run();
  assert.deepEqual(dr.readDefects(f.runDir).defects.get(original.defectId), closed, "代码不得改动或重开人工关闭记录");
  const successor = [...dr.readDefects(f.runDir).defects.values()].find((d) => d.recurrenceOf === original.defectId);
  assert.ok(successor && successor.defectId !== original.defectId);
  assert.equal(successor.status, "closed", "新缺陷经真实重验才关闭");
  assert.equal(f.counts().reworkCalls, 1);
  assert.equal(result.review?.awaitingClearance, true);
  assert.equal(f.counts().reviews, 1);
});

test("复发链只延伸未决末端：再次复发不在同一关闭记录上分叉", (t) => {
  const f = fixture(t);
  const opts = { objectId: "pkg:A", source: "verifier:s4", stage: "S4" };
  const first = dr.registerFromReceipt(f.runDir, { checkId: "CHAIN", level: "P1", text: "首次" }, { ...opts, objectVersion: "v1", attemptId: "a1" }).defect;
  const close = (d, v) => writeFileSync(join(f.runDir, "defects.jsonl"), readFileSync(join(f.runDir, "defects.jsonl"), "utf-8") + JSON.stringify({ op: "defect", defect: { ...d, status: "closed", closedAtVersion: v } }) + "\n");
  close(first, "v1");
  const second = dr.registerFromReceipt(f.runDir, { checkId: "CHAIN", level: "P1", text: "复发" }, { ...opts, objectVersion: "v2", attemptId: "a2" });
  assert.equal(second.defect.recurrenceOf, first.defectId);
  assert.notEqual(second.blocked, true);
  const again = dr.registerFromReceipt(f.runDir, { checkId: "CHAIN", level: "P1", text: "复发" }, { ...opts, objectVersion: "v2", attemptId: "a3" });
  assert.equal(again.defect.defectId, second.defect.defectId, "未决末端累轮");
  assert.equal(again.defect.rounds, 2);
  assert.equal(dr.registerFromReceipt(f.runDir, { checkId: "CHAIN", level: "P1", text: "复发" }, { ...opts, objectVersion: "v2", attemptId: "a3" }).reused, true);
  close(again.defect, "v2");
  const third = dr.registerFromReceipt(f.runDir, { checkId: "CHAIN", level: "P1", text: "三次" }, { ...opts, objectVersion: "v3", attemptId: "a4", }).defect;
  assert.equal(third.recurrenceOf, second.defect.defectId);
  assert.equal(dr.listPendingLinks(f.runDir).length, 0, "链式身份不是歧义");
  assert.equal(dr.registerFromReceipt(f.runDir, { defectId: first.defectId, checkId: "CHAIN", level: "P1", text: "引用旧号" }, { ...opts, objectVersion: "v3", attemptId: "a5" }).defect.defectId, third.defectId, "引用链上旧号归到未决末端");
  assert.equal(dr.listOpen(f.runDir, { objectId: "pkg:A" }).length, 1);
});

for (const [name, verifierAnswer] of [
  ["missing done", ({ done, ...rest }) => rest],
  ["missing checks", ({ checks, ...rest }) => rest],
  ["missing coverage", ({ coverage, ...rest }) => rest],
  ["empty coverage", (answer) => ({ ...answer, coverage: [] })],
  ["malformed item", (answer) => ({ ...answer, checks: [null] })],
]) test(`无效回执 ${name} 必须登记阻断，达上限随核查清单进G4`, async (t) => {
  const f = fixture(t, { verifierAnswer });
  assertCappedAtG4(f, await f.run());
});

test("重验派发后文件变化拒绝验收", async (t) => {
  const f = fixture(t, { mutateAfterVerify: true });
  assertCappedAtG4(f, await f.run());
});

test("三轮预算持久化，重跑不能重置或重新派修", async (t) => {
  const f = fixture(t, { repair: false });
  await f.run();
  const before = f.counts();
  const result = await f.run();
  const defect = [...dr.readDefects(f.runDir).defects.values()].find((d) => d.checkId === "V-A");
  assertCappedAtG4(f, result, { reviews: 2 });
  assert.equal(defect.rounds, 3);
  assert.equal(defect.status, "awaiting-human");
  assert.deepEqual({ ...f.counts(), reviews: before.reviews }, before, "重跑零复核零派修");
});

test("程序done、obsolete与任意verified不能销项", (t) => {
  const f = fixture(t);
  const defect = dr.registerFromReceipt(f.runDir, { checkId: "GUARD", level: "P1", text: "未独立验收" }, { objectId: "pkg:PKG-ISS-A", objectVersion: "v1", source: "verifier:s4" }).defect;
  for (const resolution of ["done", "obsolete", "验收通过"]) {
    assert.equal(dr.closeDefect(f.runDir, defect.defectId, { objectVersion: "v1", resolution, verified: true }).ok, false);
  }
  assert.deepEqual(dr.readDefects(f.runDir).defects.get(defect.defectId), defect);
});

test("引用别包defectId不得改动别包对象", (t) => {
  const f = fixture(t);
  const foreign = dr.registerFromReceipt(f.runDir, { checkId: "ISOLATE", level: "P1", text: "B原缺陷" }, { objectId: "pkg:B", objectVersion: "v1", source: "verifier:s4" }).defect;
  const own = dr.registerFromReceipt(f.runDir, { defectId: foreign.defectId, checkId: "ISOLATE", level: "P1", text: "A引用错误" }, { objectId: "pkg:A", objectVersion: "v2", source: "verifier:s4" });
  assert.deepEqual(dr.readDefects(f.runDir).defects.get(foreign.defectId), foreign);
  assert.notEqual(own.defect?.defectId, foreign.defectId);
  assert.equal(own.defect?.objectId, "pkg:A");
  assert.equal(dr.listPendingLinks(f.runDir).length, 1);
});

test("相同失败文本不同实际attempt累轮，同attempt重放幂等", (t) => {
  const f = fixture(t);
  const receipt = { checkId: "ATTEMPT", level: "P1", text: "同文同版仍失败" };
  const opts = { objectId: "pkg:A", objectVersion: "v1", source: "verifier:s4", maxRounds: 3 };
  dr.registerFromReceipt(f.runDir, receipt, { ...opts, attemptId: "one" });
  const second = dr.registerFromReceipt(f.runDir, receipt, { ...opts, attemptId: "two" });
  assert.equal(second.defect.rounds, 2);
  assert.equal(dr.registerFromReceipt(f.runDir, receipt, { ...opts, attemptId: "two" }).reused, true);
  assert.equal(dr.registerFromReceipt(f.runDir, receipt, { ...opts, attemptId: "three" }).defect.status, "awaiting-human");
});

test("最新失败回执使旧通过失效", async (t) => {
  const f = fixture(t);
  await f.run();
  ip.recordReceipt(f.runDir, "PKG-ISS-A", { kind: "qa", ok: false, issueRevision: 1 });
  assert.equal(ip.assertPackageCompleteness(f.runDir, "PKG-ISS-A").ok, false);
});

test("通过后保存件外改，旧验收不再齐套", async (t) => {
  const f = fixture(t);
  await f.run();
  writeFileSync(f.paper, "# 自测底稿\n\n通过之后被外部修改，当前保存件必须独立重新核对，原凭证为1000元。\n");
  assert.equal(ip.assertPackageCompleteness(f.runDir, "PKG-ISS-A").ok, false);
});

test("新检查升为阻断级不能沿用原非阻断标记", (t) => {
  const f = fixture(t);
  const opts = { objectId: "pkg:A", objectVersion: "v1", source: "verifier:s4" };
  dr.registerFromReceipt(f.runDir, { checkId: "LEVEL", text: "原低级别", level: "P3" }, { ...opts, attemptId: "first" });
  dr.registerFromReceipt(f.runDir, { checkId: "LEVEL", text: "实际阻断", level: "P1" }, { ...opts, attemptId: "second" });
  assert.equal(dr.assertNotBlocked(f.runDir, { objectId: "pkg:A" }).ok, false);
});

// Excel 保存件逐字节不可复现（zip 时间戳），卡 running 的复核任务用同一夹具中断造出，不另起基线夹具抄任务号。
async function interruptedReview(t, options) {
  const f = fixture(t, options);
  await assert.rejects(f.run(), /自测进程/);
  return f;
}

test("恢复复核回执必须绑定真正执行的任务号", async (t) => {
  const f = await interruptedReview(t, { interruptRound: 1 });
  const initial = f.calls.find((c) => c.agent === "verifier" && String(c.requestId ?? "").startsWith("flow2-s4:verify:")).requestId;
  assert.equal(getJob(f.runDir, initial).status, "running");
  const before = f.calls.length;
  await f.run();
  const actual = f.calls.slice(before).find((c) => c.agent === "verifier" && String(c.requestId ?? "").startsWith("flow2-s4:verify:")).requestId;
  assert.equal(actual, `${initial}-r1`);
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").receipts.verifier[0].evidence.jobId, actual);
});

test("卡 running 的旧任务换号前先停住被续起的旧会话", async (t) => {
  const f = await interruptedReview(t, { interruptRound: 1 });
  const initial = f.calls.find((c) => c.agent === "verifier" && String(c.requestId ?? "").startsWith("flow2-s4:verify:")).requestId;
  await f.run();
  const a = f.abandons.find((x) => x.rid === initial);
  assert.ok(a, "换号前须停住旧会话");
  assert.equal(a.status, "running", "停住之前不先作废");
  assert.ok(a.beforeCalls <= f.calls.findIndex((c) => c.requestId === `${initial}-r1`), "新号派发在停住之后");
});

test("无attemptId旧回执重放保留原指纹，不额外累轮", (t) => {
  const f = fixture(t);
  const receipt = { checkId: "LEGACY", level: "P1", text: "旧回执正文" };
  const opts = { objectId: "pkg:A", objectVersion: "v1", source: "verifier:s4" };
  const original = dr.registerFromReceipt(f.runDir, receipt, opts).defect;
  const legacyHash = createHash("sha256").update("v1|旧回执正文").digest("hex").slice(0, 12);
  writeFileSync(join(f.runDir, "defects.jsonl"), JSON.stringify({ op: "defect", defect: { ...original, occurrences: [{ objectVersion: "v1", occurrenceHash: legacyHash }] } }) + "\n");
  const replay = dr.registerFromReceipt(f.runDir, receipt, opts);
  assert.equal(replay.reused, true);
  assert.equal(replay.defect.rounds, 1);
});

const digest = (text) => createHash("sha256").update(text).digest("hex");
function pendingAcceptance(f) {
  const pkg = ip.getPackage(f.runDir, "PKG-ISS-A");
  const evidence = pkg.receipts.verifier.at(-1).evidence;
  const defect = dr.registerFromReceipt(f.runDir, { checkId: "BOUND", level: "P1", text: "必须验证实际任务绑定" }, { objectId: "pkg:PKG-ISS-A", objectVersion: evidence.coverage[0].objectVersion, source: "verifier:s4", stage: "S4" }).defect;
  const coverage = [{ ...evidence.coverage[0], defects: [{ defectId: defect.defectId, checkId: defect.checkId, text: defect.text }] }];
  for (const kind of ["verifier", "qa"]) {
    const input = `临时实际${kind}复核输入：${JSON.stringify(coverage)}`;
    const text = JSON.stringify({ done: true, coverage, [kind === "verifier" ? "checks" : "fail_items"]: [] });
    const snapshot = join(f.runDir, `actual-${kind}.json`), jobId = `actual-${kind}`;
    submitJob(f.runDir, { jobId, agent: kind === "verifier" ? "verifier" : "qa-gatekeeper", input });
    transitionJob(f.runDir, jobId, "running");
    writeFileSync(snapshot, text);
    transitionJob(f.runDir, jobId, "done", { receipt: { gate: "dispatch", status: "done", jobId, inputHash: inputHash(input), resultHash: digest(text), snapshot, snapshotFp: digest(text) } });
    ip.recordReceipt(f.runDir, pkg.packageId, { kind, ok: true, issueRevision: 1, evidence: { receipt: JSON.parse(text), coverage, jobId, inputHash: inputHash(input), resultHash: digest(text), snapshot, snapshotFp: digest(text), projectRoot: f.root } });
  }
  return { defect, close: () => dr.closeDefect(f.runDir, defect.defectId, { projectRoot: f.root, objectVersion: coverage[0].objectVersion }) };
}
for (const mutation of ["different-input", "same-role-result", "missing-result", "missing-snapshot", "receipt-input"]) {
  test(`N4 result binding refuses ${mutation} persisted done job`, async (t) => {
    const f = fixture(t);
    await f.run();
    const accepted = pendingAcceptance(f);
    const pkg = ip.getPackage(f.runDir, "PKG-ISS-A");
    const ev = pkg.receipts.verifier.at(-1).evidence;
    if (mutation === "different-input" || mutation === "same-role-result") {
      const jobId = "unrelated-verifier", input = mutation === "different-input" ? "完全无关的复核输入" : `临时实际verifier复核输入：${JSON.stringify(ev.coverage)}`;
      const text = mutation === "different-input" ? readFileSync(ev.snapshot, "utf-8") : '{"done":true,"checks":[],"coverage":[]}';
      const snapshot = join(f.runDir, "unrelated.json");
      writeFileSync(snapshot, text);
      submitJob(f.runDir, { jobId, agent: "verifier", input });
      transitionJob(f.runDir, jobId, "done", { receipt: { gate: "dispatch", status: "done", jobId, inputHash: inputHash(input), resultHash: digest(text), snapshot, snapshotFp: digest(text) } });
      ev.jobId = jobId; // Only the evidence jobId changes.
      ip.recordReceipt(f.runDir, pkg.packageId, { kind: "verifier", ok: true, issueRevision: 1, evidence: ev });
    } else {
      const job = getJob(f.runDir, ev.jobId), rc = job.receipts.at(-1);
      if (mutation === "missing-result") delete rc.resultHash;
      if (mutation === "missing-snapshot") delete rc.snapshot;
      if (mutation === "receipt-input") rc.inputHash = "wrong-input";
      writeFileSync(join(f.runDir, "jobs.jsonl"), JSON.stringify({ op: "job", job }) + "\n" + JSON.stringify({ op: "job", job: getJob(f.runDir, "actual-qa") }) + "\n");
    }
    const jobsBefore = readFileSync(join(f.runDir, "jobs.jsonl"), "utf-8");
    assert.equal(accepted.close().ok, false);
    assert.equal(ip.assertPackageCompleteness(f.runDir, pkg.packageId).ok, false);
    assert.equal(readFileSync(join(f.runDir, "jobs.jsonl"), "utf-8"), jobsBefore, "消费不得补造历史receipt");
  });
}

test("N4 actual dispatch persists inseparable result before returning", async (t) => {
  const f = fixture(t);
  await f.run();
  for (const kind of ["verifier", "qa"]) {
    const ev = ip.getPackage(f.runDir, "PKG-ISS-A").receipts[kind].at(-1).evidence;
    const job = getJob(f.runDir, ev.jobId), rc = job.receipts.at(-1);
    const call = f.calls.find((c) => c.requestId === ev.jobId);
    assert.equal(rc.inputHash, inputHash(call.prompt));
    assert.equal(rc.resultHash, digest(readFileSync(ev.snapshot, "utf-8")));
    assert.equal(rc.snapshot, ev.snapshot);
    assert.equal(rc.snapshotFp, rc.resultHash);
    assert.equal(ev.inputHash, job.inputHash);
  }
});

for (const kind of ["verifier", "qa"]) test(`N4 file-backed acceptance refuses missing ${kind} evidence`, async (t) => {
  const f = fixture(t);
  await f.run();
  ip.recordReceipt(f.runDir, "PKG-ISS-A", { kind, ok: true, issueRevision: 1 });
  const before = readFileSync(join(f.runDir, "jobs.jsonl"), "utf-8");
  assert.equal(ip.assertPackageCompleteness(f.runDir, "PKG-ISS-A").ok, false);
  assert.equal(readFileSync(join(f.runDir, "jobs.jsonl"), "utf-8"), before);
});

for (const mutation of ["append-conflict", "clear", "append-program", "append-row", "future-revision"]) {
  test(`N4 current occurrence binding refuses ${mutation}`, async (t) => {
    const f = fixture(t);
    await f.run();
    const accepted = pendingAcceptance(f);
    const file = join(f.root, "analysis", "问题清单候选.md"), before = readFileSync(file, "utf-8");
    const row = ip.getPackage(f.runDir, "PKG-ISS-A").listRows[0].text;
    const table = "\n| 问题编号 | 清单行号 | programId | issueRevision | 白描事实 |\n| --- | --- | --- | --- | --- |\n";
    writeFileSync(file, mutation === "clear" ? "# 清单已清空\n" : before + (mutation === "append-conflict" ? row.replace("1000", "9000") + "\n" : table + `| ISS-A | ${mutation === "append-row" ? "L-OTHER" : "L-ISS-A"} | ${mutation === "append-program" ? "P02" : "P01"} | ${mutation === "future-revision" ? 2 : 1} | ${row.split("｜")[1]} |\n`));
    assert.equal(accepted.close().ok, false);
    assert.equal(ip.assertPackageCompleteness(f.runDir, "PKG-ISS-A").ok, false);
  });
}

test("N4 identical occurrences and unrelated issue edits preserve valid expanded narrative", async (t) => {
  const f = fixture(t);
  await f.run();
  const accepted = pendingAcceptance(f);
  const file = join(f.root, "analysis", "问题清单候选.md");
  const before = readFileSync(file, "utf-8"), row = ip.getPackage(f.runDir, "PKG-ISS-A").listRows[0].text;
  writeFileSync(file, before + row + "\n- L-ISS-B｜另一个问题已从2000改为8000，不能影响A包\n");
  assert.equal(accepted.close().ok, true);
  assert.equal(ip.assertPackageCompleteness(f.runDir, "PKG-ISS-A").ok, true);
});

test("N4 issue budget survives changing rules and repeated actual repairs across runs", async (t) => {
  const f = fixture(t, { changingRules: true });
  await f.run();
  assert.equal(f.counts().verifierCalls, 3);
  assert.equal(f.counts().reworkCalls, 2);
  const before = f.counts();
  const second = await f.run();
  assertCappedAtG4(f, second, { reviews: 2 });
  assert.deepEqual({ ...f.counts(), reviews: before.reviews }, before, "更换checkId及文件哈希均不能重置三轮预算");
});

test("N4 restart replays admitted interrupted pair without double charging", async (t) => {
  const options = { changingRules: true, interruptRound: 2 };
  const f = fixture(t, options);
  await assert.rejects(f.run(), /自测进程/);
  delete options.interruptRound;
  const result = await f.run();
  assertCappedAtG4(f, result);
  assert.equal(f.calls.filter((c) => c.agent === "qa-gatekeeper" && String(c.requestId ?? "").startsWith("flow2-s4:verify:")).length, 3, "已完成QA必须重用，恢复pair只计一次（FD 并归复核 QA 不计入此口径）");
  assert.equal(f.counts().reworkCalls, 2);
});

test("N4 mixed A/B admits bad A three times, good B pass costs no budget and preserves B ledger", async (t) => {
  const options = { mixed: true, changingRules: true, interruptRound: 2 };
  const f = fixture(t, options);
  await assert.rejects(f.run(), /自测进程/);
  const before = ip.getPackage(f.runDir, "PKG-ISS-B");
  const paper = join(f.root, paperRel("ISS-B")), beforePaper = readFileSync(paper);
  delete options.interruptRound;
  await f.run();
  const result = await f.run();
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 3);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-B", 1).used, 0, "通过的复核不消耗返工预算");
  assert.deepEqual(result.capped, ["ISS-A"]);
  const b = ip.getPackage(f.runDir, "PKG-ISS-B");
  assert.deepEqual(b.receipts, before.receipts);
  assert.equal(b.state, "可送审", "合格B不被A的未决项拖住");
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").state, "需返工");
  assert.deepEqual(readFileSync(paper), beforePaper);
  assert.equal(f.calls.filter((c) => c.requestId.startsWith("flow2-s4:wp:") && c.agent === "working-paper-writer" && c.prompt.includes("ISS-B（")).length, 1);
  assert.ok(f.calls.filter((c) => c.requestId.startsWith("flow2-s4:rework:")).every((c) => !c.prompt.includes("ISS-B")));
});

test("N4 successful final review with both resumed-rN jobs closes valid current defect", async (t) => {
  const f = await interruptedReview(t, { interruptRound: 2, interruptQa: true });
  const finalCalls = f.calls.filter((c) => ["verifier", "qa-gatekeeper"].includes(c.agent) && c.prompt.includes('"defectId"'));
  assert.equal(finalCalls.length, 2);
  for (const call of finalCalls) assert.equal(getJob(f.runDir, call.requestId).status, "running");
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true);
  assert.equal([...dr.readDefects(f.runDir).defects.values()].find((d) => d.checkId === "V-A").status, "closed");
  for (const kind of ["verifier", "qa"]) {
    const ev = ip.getPackage(f.runDir, "PKG-ISS-A").receipts[kind].at(-1).evidence;
    assert.ok(ev.jobId.endsWith("-r1"));
    assert.equal(getJob(f.runDir, ev.jobId).receipts.at(-1).snapshot, ev.snapshot);
    assert.equal(getJob(f.runDir, ev.jobId).receipts.at(-1).resultHash, digest(readFileSync(ev.snapshot, "utf-8")));
  }
});

test("N4 interrupted third admission replays at cap but never admits fourth", async (t) => {
  const options = { changingRules: true, interruptRound: 3 };
  const f = fixture(t, options);
  await assert.rejects(f.run(), /自测进程/);
  delete options.interruptRound;
  assertCappedAtG4(f, await f.run());
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 3);
  assert.equal(f.calls.filter((c) => c.agent === "qa-gatekeeper" && String(c.requestId ?? "").startsWith("flow2-s4:verify:")).length, 3);
  const before = f.counts();
  await f.run();
  assert.deepEqual({ ...f.counts(), reviews: before.reviews }, before);
});

test("G4多轮审改只点A时，B每轮通过不累计预算，三轮审改都能完成", async (t) => {
  const outcomes = [];
  const f = fixture(t, { mixed: true, goodPaper: true, reviewDeliverable: async (_run, o) => {
    for (let n = 1; n <= 3; n++) {
      try { await o.revise("请改 ISS-A 的表述", n); outcomes.push("ok"); } catch (e) { outcomes.push(e.message); }
    }
    return { awaitingClearance: true };
  } });
  await f.run();
  assert.deepEqual(outcomes, ["ok", "ok", "ok"]);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-B", 1).used, 0);
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").issueRevision, 4);
});

test("N4 controlled issueRevision starts new run budget without resetting old version", async (t) => {
  const options = { changingRules: true };
  const f = fixture(t, options);
  await f.run();
  ip.bumpIssueRevision(f.runDir, "ISS-A", { reason: "临时明确人工换版" });
  const before = f.counts().verifierCalls;
  await f.run();
  assert.equal(f.counts().verifierCalls - before, 3);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 1).used, 3);
  assert.equal(dr.reviewBudget(f.runDir, "PKG-ISS-A", 2).used, 3);
});

for (const objectId of ["rpt:synthetic:batch", "pkg:PKG-ISS-A"]) test(`N4 persisted human adjudication closes exact ${objectId}`, async (t) => {
  const f = fixture(t);
  if (objectId.startsWith("pkg:")) await f.run();
  const version = objectId.startsWith("pkg:") ? ip.readArtifactBinding(f.runDir, f.root, "PKG-ISS-A").objectVersion : "report-v1";
  const defect = dr.registerFromReceipt(f.runDir, { checkId: "HUMAN", level: "P1", text: "须人工裁定" }, { objectId, objectVersion: version, source: "qa", stage: "S4" }).defect;
  const decision = syntheticConfirm(f.runDir, { stage: "S4", matter: defect.defectId, materialVersion: version, approver: "synthetic-human", text: `关闭缺陷 ${defect.defectId}：人工逐项裁定` });
  assert.equal(dr.closeDefect(f.runDir, defect.defectId, { decisionId: decision.d, objectVersion: version, projectRoot: f.root }).ok, true);
  const closed = dr.readDefects(f.runDir).defects.get(defect.defectId);
  assert.equal(closed.closedAtVersion, version);
  const recurred = dr.registerFromReceipt(f.runDir, { checkId: "HUMAN", level: "P1", text: "新失败不被裁定自动豁免" }, { objectId, objectVersion: version, source: "qa", stage: "S4", attemptId: "later" });
  assert.equal(recurred.defect.recurrenceOf, defect.defectId, "复发另立新缺陷，不被裁定自动豁免");
  assert.equal(recurred.defect.status, "open");
  assert.equal(dr.assertNotBlocked(f.runDir, { objectId }).ok, false);
  assert.deepEqual(dr.readDefects(f.runDir).defects.get(defect.defectId), closed, "人工裁定的关闭原样保留");
});

for (const [name, directive] of [["pipe-negation", (id) => `不同意｜关闭缺陷 ${id}`], ["english", (id) => `close defect ${id}`], ["leading-space", (id) => ` 关闭缺陷 ${id}`]]) test(`N4 human closure refuses ${name} directive`, (t) => {
  const f = fixture(t);
  const defect = dr.registerFromReceipt(f.runDir, { checkId: "HUMAN", level: "P1", text: "须人工裁定" }, { objectId: "rpt:synthetic:batch", objectVersion: "report-v1", source: "qa", stage: "S4" }).defect;
  const decision = syntheticConfirm(f.runDir, { stage: "S4", matter: defect.defectId, materialVersion: "report-v1", approver: "synthetic-human", text: directive(defect.defectId) });
  assert.equal(dr.closeDefect(f.runDir, defect.defectId, { decisionId: decision.d, objectVersion: "report-v1" }).ok, false);
  assert.deepEqual(dr.readDefects(f.runDir).defects.get(defect.defectId), defect);
});

for (const mutation of ["issue-revision", "saved-file"]) test(`N4 human package closure cannot skip current artifact validation after ${mutation}`, async (t) => {
  const f = fixture(t);
  await f.run();
  const version = ip.readArtifactBinding(f.runDir, f.root, "PKG-ISS-A").objectVersion;
  const defect = dr.registerFromReceipt(f.runDir, { checkId: "HUMAN-STALE", level: "P1", text: "只裁定旧保存件" }, { objectId: "pkg:PKG-ISS-A", objectVersion: version, source: "qa", stage: "S4" }).defect;
  const decision = syntheticConfirm(f.runDir, { stage: "S4", matter: defect.defectId, materialVersion: version, approver: "synthetic-human", text: `关闭缺陷 ${defect.defectId}` });
  if (mutation === "issue-revision") ip.bumpIssueRevision(f.runDir, "ISS-A", { reason: "裁定后明确换版" });
  else writeFileSync(f.paper, "# 当前底稿\n\n人工裁定之后保存件已变更，旧裁定不覆盖此版本。\n");
  const decisionsBefore = readFileSync(join(f.runDir, "盲测_decisions.jsonl"), "utf-8");
  for (const projectRoot of [undefined, f.root]) {
    assert.equal(dr.closeDefect(f.runDir, defect.defectId, { decisionId: decision.d, objectVersion: version, projectRoot }).ok, false);
  }
  assert.deepEqual(dr.readDefects(f.runDir).defects.get(defect.defectId), defect);
  assert.equal(readFileSync(join(f.runDir, "盲测_decisions.jsonl"), "utf-8"), decisionsBefore);
});

for (const mutation of ["model", "flow-v1", "blanket", "gate", "other-defect", "stale", "wrong-stage", "expired", "no-directive", "no-approver", "caller-only"]) test(`N4 human closure refuses ${mutation}`, (t) => {
  const f = fixture(t);
  const defect = dr.registerFromReceipt(f.runDir, { checkId: "HUMAN", level: "P1", text: "未裁定" }, { objectId: "rpt:test:batch", objectVersion: "v1", source: "qa", stage: "S5" }).defect;
  const rec = { d: "H-SYNTHETIC", channel: "human", flowVersion: "flow-v2", stage: "S5", type: "confirm", matter: defect.defectId, materialVersion: "v1", approver: "synthetic-human", text: `关闭缺陷 ${defect.defectId}` };
  if (mutation === "model") rec.channel = "model";
  if (mutation === "flow-v1") rec.flowVersion = "flow-v1";
  if (mutation === "blanket") rec.type = "blanket";
  if (mutation === "gate") rec.gate = "G5";
  if (mutation === "other-defect") rec.matter = "DR-OTHER";
  if (mutation === "stale") rec.materialVersion = "v0";
  if (mutation === "wrong-stage") rec.stage = "S4";
  if (mutation === "expired") rec.expiresAt = "2000-01-01";
  if (mutation === "no-directive") rec.text = "人工确认通过";
  if (mutation === "no-approver") rec.approver = "";
  if (mutation !== "caller-only") decide(f.runDir, rec);
  assert.equal(dr.closeDefect(f.runDir, defect.defectId, { decisionId: rec.d, objectVersion: "v1", approval: rec, resolution: rec.text }).ok, false);
});

test("N7 底稿交 Excel：首表核对明细，程序装配全量明细与索引，返工后重新装配", async (t) => {
  const f = fixture(t);
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true);
  const names = sheetNames(f.paper);
  assert.equal(names[0], "核对明细");
  assert.ok(names.includes("全量明细—原始记录") && names.includes("明细索引"), JSON.stringify(names));
  assert.ok(!paperText(f.paper).includes("待修复"), "返工后的当前件须已装配并经重验");
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").workingPapers.at(-1).file.replaceAll("\\", "/"), paperRel("ISS-A"));
  const prompt = f.calls.find((c) => c.requestId.startsWith("flow2-s4:wp:")).prompt;
  // f0e4a34（2026-11-23 用户裁定）：wpPrompt 改逻辑链多页结构，"核对明细"首表引导词退役——断言随裁定更新为逻辑链固定页标记
  assert.ok(prompt.includes("analysis/底稿/底稿_ISS-A_") && prompt.includes("测试程序") && prompt.includes("缺陷认定") && prompt.includes("materials/ISS-A/"));
  assert.ok(!/ASSEMBLE|working_papers/.test(prompt), "提示词不得再引导写 Markdown 底稿");
});

test("N7 返工后底稿只剩样本行：机读复验登记缺陷再返工，不停线", async (t) => {
  const f = fixture(t, { detailRows: 3, reworkPaper: (root, n) => writePaper(root, "ISS-A", GOOD_NOTE, n === 1 ? { sampleRows: 1 } : {}) });
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true);
  assert.equal(f.counts().reworkCalls, 2);
  const defect = [...dr.readDefects(f.runDir).defects.values()].find((d) => d.checkId === "INVALID-ASSEMBLY");
  assert.ok(defect && /行数不符/.test(defect.text), "装配复验不过须登记为缺陷");
  assert.equal(defect.status, "closed");
  assert.ok(f.calls.find((c) => c.requestId.startsWith("flow2-s4:rework:") && c.prompt.includes("INVALID-ASSEMBLY")), "装配缺陷须交写手返工");
  assert.ok(sheetNames(f.paper).includes("全量明细—原始记录"));
});

const noVerify = (f) => assert.equal(f.counts().verifierCalls, 0, "底稿不合契约不得送复核");

test("N7 写手交 Markdown 底稿：明确报形态不符，不当作未落盘", async (t) => {
  const f = fixture(t, { writeA: (root) => {
    mkdirSync(join(root, "working_papers"), { recursive: true });
    writeFileSync(join(root, "working_papers", "WP-ISS-A.md"), "# 底稿\n\n" + "合同与原始凭证一致，保证金少记1000元。".repeat(5));
    return "working_papers/WP-ISS-A.md";
  } });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /形态不符/.test(e.message) && /\.xlsx/.test(e.message));
  noVerify(f);
});

test("N7 底稿文件名与问题号不符即拒", async (t) => {
  const f = fixture(t, { writeA: (root) => {
    writePaper(root, "ISS-A", GOOD_NOTE);
    const wrong = "analysis/底稿/底稿_ISS-Z_自测事项.xlsx";
    renameSync(join(root, paperRel("ISS-A")), join(root, wrong));
    return wrong;
  } });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /问题号/.test(e.message));
  noVerify(f);
});

const assemblyDefect = (f) => [...dr.readDefects(f.runDir).defects.values()].find((d) => d.checkId === "INVALID-ASSEMBLY");

test("N7 首表不是核对明细：登记装配缺陷交写手返工，不停线", async (t) => {
  const f = fixture(t, { writeA: (root) => { const rel = writePaper(root, "ISS-A", GOOD_NOTE); renameFirstSheet(join(root, rel), "Sheet1"); return rel; } });
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true);
  const defect = assemblyDefect(f);
  assert.ok(defect && /核对明细/.test(defect.text), JSON.stringify(defect));
  assert.equal(defect.status, "closed");
  assert.ok(f.calls.some((c) => c.requestId.startsWith("flow2-s4:rework:") && c.prompt.includes("INVALID-ASSEMBLY")));
  assert.equal(sheetNames(f.paper)[0], "核对明细");
});

test("N7 A区只抄样本行：登记行数缺陷交写手返工，明细终须全量", async (t) => {
  const f = fixture(t, { detailRows: 3, writeA: (root) => writePaper(root, "ISS-A", GOOD_NOTE, { sampleRows: 1 }) });
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true);
  const defect = assemblyDefect(f);
  assert.ok(defect && /行数不符/.test(defect.text), JSON.stringify(defect));
  assert.equal(defect.status, "closed");
  assert.ok(sheetNames(f.paper).includes("全量明细—原始记录"));
});

const wpCalls = (f) => f.calls.filter((c) => c.requestId.startsWith("flow2-s4:wp:")).length;
const neverFixed = (root) => writePaper(root, "ISS-A", GOOD_NOTE, { sampleRows: 1 });

test("N7 装配缺陷三轮用尽转待裁，重跑不停线、不重派写手", async (t) => {
  const f = fixture(t, { detailRows: 3, writeA: neverFixed, reworkPaper: neverFixed });
  const first = await f.run();
  assert.deepEqual(first.capped, ["ISS-A"]);
  const before = { wp: wpCalls(f), rework: f.counts().reworkCalls, bytes: readFileSync(f.paper) };
  const again = await f.run();
  assert.deepEqual(again.capped, ["ISS-A"]);
  assert.equal(wpCalls(f), before.wp, "达上限的当前件随批保留，不得重派写手覆写");
  assert.equal(f.counts().reworkCalls, before.rework);
  assert.deepEqual(readFileSync(f.paper), before.bytes);
});

test("N7 混合批 A 达上限、B 已合格：重跑不重派写手，B 件不被改写", async (t) => {
  const f = fixture(t, { mixed: true, detailRows: 3, writeA: neverFixed, reworkPaper: neverFixed });
  const first = await f.run();
  assert.deepEqual(first.capped, ["ISS-A"]);
  const paperB = join(f.root, paperRel("ISS-B"));
  const before = { wp: wpCalls(f), b: readFileSync(paperB) };
  await f.run();
  assert.equal(wpCalls(f), before.wp);
  assert.deepEqual(readFileSync(paperB), before.b);
});

test("N7 新运行目录遇项目内历史 Markdown 底稿：停待人工，不派写手、不改旧件", async (t) => {
  const f = fixture(t);
  mkdirSync(join(f.root, "working_papers"), { recursive: true });
  const legacy = join(f.root, "working_papers", "WP-ISS-A.md");
  writeFileSync(legacy, "# 历史底稿\n\n" + "历史 Markdown 底稿内容，不得被程序改写或重做。".repeat(3));
  const before = readFileSync(legacy);
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /历史 Markdown/.test(e.message));
  assert.equal(wpCalls(f), 0);
  assert.deepEqual(readFileSync(legacy), before);
});

test("N7 回执给项目根内绝对路径：归一为相对路径受理", async (t) => {
  const f = fixture(t, { goodPaper: true, writeA: (root) => join(root, writePaper(root, "ISS-A", GOOD_NOTE)) });
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true);
  assert.equal(ip.getPackage(f.runDir, "PKG-ISS-A").workingPapers.at(-1).file, paperRel("ISS-A"));
});

test("N7 回执指向项目根外的文件即拒", async (t) => {
  const f = fixture(t, { writeA: (root) => {
    const rel = writePaper(root, "ISS-A", GOOD_NOTE), outside = join(root, "..", "outside", rel);
    mkdirSync(join(outside, ".."), { recursive: true });
    copyFileSync(join(root, rel), outside);
    return outside;
  } });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /项目根/.test(e.message));
  noVerify(f);
});

test("N7 事项简称为空的文件名即拒", async (t) => {
  const f = fixture(t, { writeA: (root) => {
    const rel = writePaper(root, "ISS-A", GOOD_NOTE), bare = "analysis/底稿/底稿_ISS-A_.xlsx";
    renameSync(join(root, rel), join(root, bare));
    return bare;
  } });
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /问题号/.test(e.message));
  noVerify(f);
});

test("N7 装配执行故障不算写手缺陷：恢复后重跑回放同一对复核，不扣轮", async (t) => {
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  const f = fixture(t, { goodPaper: true, verifierAnswer: (answer) => { process.env.PATH = ""; return answer; } });
  await assert.rejects(f.run(), (e) => e.code !== "GATE" && /执行故障/.test(e.message));
  process.env.PATH = path;
  assert.equal(assemblyDefect(f), undefined, "Python 起不来不得登记为底稿缺陷");
  const calls = f.counts().verifierCalls;
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true);
  assert.equal(f.counts().verifierCalls, calls, "回放同一对复核，不新开一轮");
});

test("N7 同版历史 Markdown 底稿不自动重做，停待人工处置", async (t) => {
  const f = fixture(t);
  const fragment = JSON.parse(readFileSync(f.fragments, "utf-8"))[0];
  const r = ip.registerIssue(f.runDir, "ISS-A", fragment, { stage: "S4" });
  assert.equal(r.ok, true, r.reason);
  mkdirSync(join(f.root, "working_papers"), { recursive: true });
  writeFileSync(join(f.root, "working_papers", "WP-ISS-A.md"), "# 历史底稿\n\n" + "历史 Markdown 底稿内容，不得被程序改写或重做。".repeat(3));
  const before = readFileSync(join(f.root, "working_papers", "WP-ISS-A.md"));
  assert.equal(ip.attachWorkingPaper(f.runDir, r.package.packageId, { wpId: "WP-ISS-A", file: "working_papers/WP-ISS-A.md", fp: "legacy", issueRevision: r.issue.issueRevision }).ok, true);
  await assert.rejects(f.run(), (e) => e.code === "GATE" && /历史 Markdown/.test(e.message));
  assert.ok(!f.calls.some((c) => c.requestId.startsWith("flow2-s4:wp:")), "不得自动派写手重做");
  assert.deepEqual(readFileSync(join(f.root, "working_papers", "WP-ISS-A.md")), before);
});

test("N7 S4 编排与装配脚本不再含 Markdown 底稿占位契约", () => {
  for (const file of ["../scripts/flow2-s4.mjs", "../scripts/assemble-wp.mjs"]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf-8");
    assert.ok(!/ASSEMBLE:|working_papers\/WP-/.test(source), file);
  }
});

// ── B3：非首份底稿缺失走预算内换号重派（与首份缺失/不合格重派同一套规矩），不再闸停线 ──

test("B3 非首份缺失→预算内换号重派：第 2 轮补齐即成套送复核，不停线", async (t) => {
  const f = fixture(t, { mixed: true, bPaper: (n) => (n === 1 ? "skip" : "write") });
  const result = await f.run();
  assert.equal(result.review?.awaitingClearance, true, "重派补齐后照常进 G4 联合停点");
  assert.equal(wpCalls(f), 2, "首号缺 B 件违约＋-r1 补齐，恰两次派发");
  const wpIds = f.calls.filter((c) => c.requestId.startsWith("flow2-s4:wp:")).map((c) => c.requestId);
  assert.equal(wpIds[1], `${wpIds[0]}-r1`, "换号走既有 -rN 恢复链");
  const base = getJob(f.runDir, wpIds[0]);
  assert.equal(base.status, "failed");
  assert.match(base.failReason, /契约违约.*artifact-missing/, "非首份缺失＝完成契约硬违约（非 acceptPaper 闸）");
  assert.equal(getJob(f.runDir, wpIds[1]).status, "done");
  assert.ok(readFileSync(join(f.root, paperRel("ISS-B"))).length > 0, "B 件第 2 轮真实落盘");
});

test("B3 非首份两轮均缺失→同因 2 次停线升级人工，不烧第三轮", async (t) => {
  const f = fixture(t, { mixed: true, bPaper: () => "skip" });
  await assert.rejects(f.run(), (e) => e.code === "CONTRACT_VIOLATION" && /同因连败/.test(e.message));
  assert.equal(wpCalls(f), 2, "同因连败 2 次即停，不烧第三轮");
  const wpIds = f.calls.filter((c) => c.requestId.startsWith("flow2-s4:wp:")).map((c) => c.requestId);
  assert.equal(getJob(f.runDir, `${wpIds[0]}-r2`), null, "不开 -r2");
  noVerify(f);
});

test("B3 非首份缺失/空件交替→烧满 3 轮预算封顶（与首份缺失同一预算）", async (t) => {
  const f = fixture(t, { mixed: true, bPaper: (n) => (n === 2 ? "empty" : "skip") });
  await assert.rejects(f.run(), (e) => e.code === "CONTRACT_VIOLATION" && /预算用尽（3\/3）/.test(e.message));
  assert.equal(wpCalls(f), 3, "原因交替不触发同因停，3 轮预算封顶");
  noVerify(f);
});
