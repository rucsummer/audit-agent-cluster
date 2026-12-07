// 完成契约根治（2026-11-28，依据 docs/sop/完成契约根治_实施方案_20261125.md＋外部评审必改点）：
// 会话正常结束 ≠ 任务完成。三重契约＝会话 done ∧（派发词要回执时）尾行 JSON done===true ∧（声明 outputClaim 时）产物在盘且可解析。
// 不满足不得记 done、不得挂 dispatch-done 回执 → 既有"无执行回执→换号重派"恢复机制接管。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  CONTRACT_VERSION, RECEIPT_ASK_RE, wantsReceipt, verifyCompletion, settleDispatch,
  contractRetryPolicy, retryDecision, withContractRetry, demoteJob, contractError, latestRound,
} from "../src/completion-contract.mjs";
import { submitJob, transitionJob, getJob } from "../src/job-ledger.mjs";

const ASK = "你是 x。做事。\n回执最后一行 JSON：{\"segment\":\"x\",\"done\":true}";
const mkTmp = () => mkdtempSync(join(tmpdir(), "contract-"));

/** 建一个"已受理并转 running"的任务（派发进行中的现场） */
function runningJob(runDir, spec) {
  const acc = submitJob(runDir, spec);
  assert.ok(acc.ok, acc.reason);
  const t = transitionJob(runDir, spec.jobId, "running");
  assert.ok(t.ok, t.reason);
  return acc.job;
}
const lastReceipt = (runDir, jobId) => getJob(runDir, jobId).receipts.at(-1);
const hasDoneReceipt = (runDir, jobId) => getJob(runDir, jobId).receipts.some((r) => r.gate === "dispatch" && r.status === "done");

test("契约判定：回执要求识别与三重判定", () => {
  assert.equal(wantsReceipt({ input: ASK }), true);
  assert.equal(wantsReceipt({ input: '写 PPT。\n回复最后一行 {"ppt":"a.md","done":true}' }), true);
  assert.equal(wantsReceipt({ input: "完成后输出最后一行 JSON 回执。" }), true);
  assert.equal(wantsReceipt({ input: "只写文件，不要回执。" }), false);
  assert.equal(wantsReceipt({ input: "只写文件。", receiptRequired: true }), true, "规格显式要求优先于提示词识别");
  assert.equal(RECEIPT_ASK_RE.test("回执缺最后一行 JSON（回执契约未履行）"), true);

  const root = mkTmp();
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "a.json"), JSON.stringify({ ok: 1 }));
  writeFileSync(join(root, "deliverables", "a.md"), "正文");
  writeFileSync(join(root, "deliverables", "bad.json"), "{坏 JSON");
  writeFileSync(join(root, "deliverables", "empty.md"), "");
  mkdirSync(join(root, "deliverables", "emptydir")); // outputClaim 可以是目录（S4 底稿目录）：空目录＝什么都没产出
  mkdirSync(join(root, "deliverables", "fulldir")); writeFileSync(join(root, "deliverables", "fulldir", "x.md"), "有产出");
  const cases = [
    ["全满足", { input: ASK, outputClaim: "deliverables/a.json" }, '正文\n{"segment":"x","done":true}', (v) => v.ok && v.violations.length === 0],
    ["done:false＝诚实回执但未完成", { input: ASK, outputClaim: "deliverables/a.json" }, '正文\n{"segment":"x","done":false}', (v) => !v.ok && v.class === "hard" && v.violations[0].kind === "receipt-false"],
    ["派发词要 done 而尾行缺 done", { input: ASK, outputClaim: "deliverables/a.json" }, '正文\n{"segment":"x"}', (v) => !v.ok && v.violations[0].kind === "receipt-false"],
    ["尾行无 JSON", { input: ASK, outputClaim: "deliverables/a.json" }, "正文，没有尾行", (v) => !v.ok && v.class === "soft" && v.violations[0].kind === "receipt-missing"],
    ["声明产物缺失", { input: ASK, outputClaim: "deliverables/缺.json" }, '正文\n{"segment":"x","done":true}', (v) => !v.ok && v.class === "hard" && v.violations[0].kind === "artifact-missing"],
    ["产物坏 JSON", { input: ASK, outputClaim: "deliverables/bad.json" }, '正文\n{"segment":"x","done":true}', (v) => !v.ok && v.violations[0].kind === "artifact-unparsable"],
    ["产物空文件", { input: ASK, outputClaim: "deliverables/empty.md" }, '正文\n{"segment":"x","done":true}', (v) => !v.ok && v.violations[0].kind === "artifact-empty"],
    ["产物是空目录", { input: ASK, outputClaim: "deliverables/emptydir" }, '正文\n{"segment":"x","done":true}', (v) => !v.ok && v.class === "hard" && v.violations[0].kind === "artifact-empty"],
    ["产物是非空目录（S4 底稿目录口径）", { input: ASK, outputClaim: "deliverables/fulldir" }, '正文\n{"segment":"x","done":true}', (v) => v.ok],
    ["md 产物只验存在", { input: ASK, outputClaim: "deliverables/a.md" }, '正文\n{"done":true}', (v) => v.ok],
    ["派发词不要回执：只验产物", { input: "只写文件。", outputClaim: "deliverables/a.json" }, "没有回执的正文", (v) => v.ok],
    ["不要回执且 done:false 也不算违约（未要求回执）", { input: "只写文件。", outputClaim: "deliverables/a.json" }, '{"done":false}', (v) => v.ok],
  ];
  for (const [name, spec, text, pred] of cases) {
    const v = verifyCompletion({ spec, text, projectRoot: root });
    assert.ok(pred(v), `${name}：得到 ${JSON.stringify(v)}`);
  }
  const noRoot = verifyCompletion({ spec: { input: ASK, outputClaim: "deliverables/a.json" }, text: '{"done":true}' });
  assert.ok(noRoot.ok && noRoot.skipped?.includes("artifact"), "相对产物路径无从解析（无项目根/无租约）→ 跳过产物核验并显式标注");
});

test("共享落账：会话失败 / 契约满足 / 契约违约三态的账面形态", () => {
  const runDir = mkTmp();
  const root = mkTmp();
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "a.json"), JSON.stringify({ ok: 1 }));
  writeFileSync(join(root, "deliverables", "false.json"), JSON.stringify({ half: 1 })); // 产物在、回执诚实说没做完

  // ① 会话本身失败：failed＋回执 status＝会话终态（原语义保留）
  const s1 = { jobId: "t:fail", agent: "x", input: ASK, outputClaim: "deliverables/a.json" };
  runningJob(runDir, s1);
  const r1 = settleDispatch(runDir, s1, { sessionOk: false, settled: { status: "error", reason: "网络断" }, projectRoot: root });
  assert.equal(r1.ok, false); assert.equal(r1.kind, "session-failed");
  assert.equal(getJob(runDir, "t:fail").status, "failed");
  assert.equal(lastReceipt(runDir, "t:fail").status, "error");

  // ② 契约满足：done＋dispatch-done 回执＋契约版本
  const s2 = { jobId: "t:ok", agent: "x", input: ASK, outputClaim: "deliverables/a.json" };
  runningJob(runDir, s2);
  const r2 = settleDispatch(runDir, s2, { sessionOk: true, text: '正文\n{"done":true}', settled: { status: "done", conversationId: "c1" }, projectRoot: root });
  assert.equal(r2.ok, true);
  assert.equal(getJob(runDir, "t:ok").status, "done");
  assert.equal(lastReceipt(runDir, "t:ok").status, "done");
  assert.equal(lastReceipt(runDir, "t:ok").contract, CONTRACT_VERSION, "done 回执带契约版本（规则口径可追溯）");

  // ③ 契约违约：会话 done 也不得记 done；failed＋违约回执（无 dispatch-done → 恢复机制可换号）
  for (const [id, text, kind] of [
    ["t:false", '做完了一部分\n{"done":false}', "receipt-false"],
    ["t:miss", '{"done":true}', "artifact-missing"],
  ]) {
    const s = { jobId: id, agent: "x", input: ASK, outputClaim: `deliverables/${id.split(":")[1]}.json` };
    runningJob(runDir, s);
    const r = settleDispatch(runDir, s, { sessionOk: true, text, settled: { status: "done", conversationId: "c2" }, projectRoot: root });
    assert.equal(r.ok, false); assert.equal(r.kind, "contract-violation");
    const j = getJob(runDir, id);
    assert.equal(j.status, "failed", `${id} 不得记 done`);
    assert.equal(hasDoneReceipt(runDir, id), false, `${id} 不得挂 dispatch-done 回执`);
    assert.match(j.failReason, /契约违约/);
    const rc = lastReceipt(runDir, id);
    assert.equal(rc.status, kind);
    assert.equal(rc.contract, CONTRACT_VERSION);
    assert.ok(rc.violations.some((v) => v.kind === kind));
  }
});

test("台账乐观并发：任务已被别处落定时，本次回执不重复落账", () => {
  const runDir = mkTmp();
  const s = { jobId: "t:race", agent: "x", input: ASK };
  runningJob(runDir, s);
  transitionJob(runDir, s.jobId, "done", { receipt: { gate: "dispatch", status: "done" } }); // 另一路径先落定
  const before = JSON.stringify(getJob(runDir, s.jobId));
  const r = settleDispatch(runDir, s, { sessionOk: true, text: '{"done":true}', settled: { status: "done" } });
  assert.equal(r.kind, "ledger-conflict");
  assert.equal(JSON.stringify(getJob(runDir, s.jobId)), before, "冲突时账不动");
  const stale = transitionJob(runDir, s.jobId, "failed", { expectedStatus: "running" });
  assert.equal(stale.ok, false); assert.equal(stale.code, "LEDGER_STALE");
});

test("重试预算与分类：硬违约换号、同因连败停、软违约不烧重试、预算与总时长封顶", () => {
  const pol = contractRetryPolicy();
  assert.equal(pol.maxAttempts, 3);
  assert.ok(pol.maxTotalMs >= 78 * 60_000, "总时长封顶 ≥ merge 实测 26min×3");
  const hard = { ok: false, class: "hard", violations: [{ kind: "artifact-missing" }] };
  const soft = { ok: false, class: "soft", violations: [{ kind: "receipt-missing" }] };
  assert.equal(retryDecision({ violation: hard, attempt: 1, kinds: ["artifact-missing"], policy: pol, elapsedMs: 1000 }).retry, true);
  assert.equal(retryDecision({ violation: hard, attempt: 2, kinds: ["artifact-missing", "artifact-missing"], policy: pol, elapsedMs: 1000 }).retry, false, "同因连败＝准不可重试");
  assert.equal(retryDecision({ violation: soft, attempt: 1, kinds: ["receipt-missing"], policy: pol, elapsedMs: 1000 }).retry, false, "软违约转人工，不烧模型");
  assert.equal(retryDecision({ violation: hard, attempt: 3, kinds: ["a", "b", "a"], policy: pol, elapsedMs: 1000 }).retry, false, "次数预算用尽");
  assert.equal(retryDecision({ violation: hard, attempt: 1, kinds: ["artifact-missing"], policy: pol, elapsedMs: pol.maxTotalMs }).retry, false, "总时长封顶");
  assert.equal(contractRetryPolicy({ maxAttempts: 5 }).maxAttempts, 5, "预算可配置");
  process.env.CLUSTER2_CONTRACT_MAX_ATTEMPTS = "4";
  assert.equal(contractRetryPolicy().maxAttempts, 4, "环境变量可覆盖");
  delete process.env.CLUSTER2_CONTRACT_MAX_ATTEMPTS;
});

test("换号重派循环：违约→新号重跑；第二次满足→done；同因再败→停线升级人工", async () => {
  const runDir = mkTmp();
  const root = mkTmp();
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "a.json"), "{}");
  // 假恢复受理：首次原号，之后依次换 -r1/-r2（每条链各自计数）
  const mkAccept = () => { let n = 0; return (base) => ({ ...base, jobId: n++ === 0 ? base.jobId : `${base.jobId}-r${n - 1}` }); };
  const exec = async (spec) => {
    const text = exec.answers.shift();
    runningJob(runDir, spec);
    return settleDispatch(runDir, spec, { sessionOk: true, text, settled: { status: "done" }, projectRoot: root, startedAt: Date.now() });
  };
  exec.answers = ['{"done":false}', '{"done":true}']; // 第一次诚实说没做完 → 换号；第二次做完
  const base = { jobId: "loop:a", agent: "x", input: ASK, outputClaim: "deliverables/a.json" };
  const accA = mkAccept();
  let accepted = 0;
  const r = await withContractRetry({ runDir, baseSpec: base, accept: (b) => { accepted++; return accA(b); }, exec });
  assert.equal(r.ok, true);
  assert.equal(r.spec.jobId, "loop:a-r1", "第二轮换到 -r1");
  assert.equal(accepted, 2);
  assert.equal(getJob(runDir, "loop:a").status, "failed");
  assert.equal(getJob(runDir, "loop:a-r1").status, "done");

  // 同因连败：两次 done:false → 停
  exec.answers = ['{"done":false}', '{"done":false}'];
  const base2 = { jobId: "loop:b", agent: "x", input: ASK };
  const r2 = await withContractRetry({ runDir, baseSpec: base2, accept: mkAccept(), exec });
  assert.equal(r2.ok, false);
  assert.equal(r2.retry.retry, false);
  assert.match(r2.retry.why, /同因连败/);
  assert.equal(r2.spec.jobId, "loop:b-r1", "只重派一次即停，不烧第三次");
  const err = contractError(r2);
  assert.equal(err.code, "CONTRACT_VIOLATION");
  assert.match(err.message, /同因连败/, "停线异常须带处置原因（操作员看一眼知道下一步）");
  assert.match(err.message, /loop:b-r1/, "带停线任务号");
});

test("跨运行预算：上一轮运行留下的违约回执计入同因连败与总时长", async () => {
  const runDir = mkTmp();
  // 上一轮：base 已因 receipt-false 违约落 failed（回执带 startedAt）
  const base = { jobId: "cross:a", agent: "x", input: ASK };
  runningJob(runDir, base);
  const t0 = Date.now() - 30 * 60_000;
  settleDispatch(runDir, base, { sessionOk: true, text: '{"done":false}', settled: { status: "done" }, startedAt: t0 });
  const exec = async (spec) => {
    runningJob(runDir, spec);
    return settleDispatch(runDir, spec, { sessionOk: true, text: '{"done":false}', settled: { status: "done" }, startedAt: Date.now() });
  };
  const r = await withContractRetry({ runDir, baseSpec: base, accept: () => ({ ...base, jobId: "cross:a-r1" }), exec });
  assert.equal(r.retry.retry, false, "本轮再一次 done:false 即同因连败");
  assert.equal(r.retry.attempt, 2, "attempt 含上一轮");
});

test("人工补偿 job-demote：done→failed 留痕可换号重派；重复降级幂等；非 done 拒绝", () => {
  const runDir = mkTmp();
  const s = { jobId: "dm:a", agent: "x", input: "干活" };
  runningJob(runDir, s);
  const notDone = demoteJob(runDir, s.jobId, { reason: "还没完成谈不上降级", by: "人" });
  assert.equal(notDone.ok, false);
  assert.equal(getJob(runDir, s.jobId).status, "running", "非 done 不动账");

  transitionJob(runDir, s.jobId, "done", { receipt: { gate: "dispatch", status: "done" } });
  const noReason = demoteJob(runDir, s.jobId, { by: "人" });
  assert.equal(noReason.ok, false, "须写明理由");
  const r = demoteJob(runDir, s.jobId, { reason: "产物内容经人工核验不成立", by: "操作员" });
  assert.equal(r.ok, true);
  assert.equal(r.redispatchAs, "dm:a-r1");
  const j = getJob(runDir, s.jobId);
  assert.equal(j.status, "failed");
  assert.match(j.failReason, /人工降级.*产物内容经人工核验不成立/);
  const rc = lastReceipt(runDir, s.jobId);
  assert.equal(rc.gate, "supersede");
  assert.equal(rc.supersededBy, "dm:a-r1");
  assert.equal(rc.demotedBy, "操作员");
  const again = demoteJob(runDir, s.jobId, { reason: "产物内容经人工核验不成立", by: "操作员" });
  assert.equal(again.ok, true);
  assert.equal(again.reused, true, "重复降级幂等，不翻倍留痕");
  assert.equal(getJob(runDir, s.jobId).receipts.filter((x) => x.gate === "supersede").length, 1);
});

test("产物判定：租约登记的项目根是相对路径（旧账形态）时按当前目录补全，不因拼出相对路径误判缺失", () => {
  const root = mkTmp();
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), '{"programs":[]}');
  const relRoot = relative(process.cwd(), root); // 旧运行租约里登记的就是这种相对根（历史回放实见：p1_pilot_cluster4）
  const spec = { jobId: "rel:a", agent: "plan-writer", input: "写文件。", outputClaim: "deliverables/programs.json" };
  assert.equal(verifyCompletion({ spec, text: "", projectRoot: relRoot }).ok, true);
  const noFile = verifyCompletion({ spec: { ...spec, outputClaim: "deliverables/units.json" }, text: "", projectRoot: relRoot });
  assert.deepEqual(noFile.violations.map((v) => v.kind), ["artifact-missing"], "相对根下真缺件照样判缺失");
});

test("产物判定：声明路径带通配符（文件名里的 *，事项简称派发前未知——S4 底稿 analysis/底稿/底稿_<问题号>_*.xlsx）", () => {
  const root = mkTmp();
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-1_保证金核对.xlsx"), "有内容");
  writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-9_空件.xlsx"), "");
  const spec = { jobId: "g:a", agent: "x", input: "写文件。", outputClaim: "analysis/底稿/底稿_ISS-1_*.xlsx" };
  assert.equal(verifyCompletion({ spec, text: "", projectRoot: root }).ok, true, "有匹配件即合格");
  const other = verifyCompletion({ spec: { ...spec, outputClaim: "analysis/底稿/底稿_ISS-2_*.xlsx" }, text: "", projectRoot: root });
  assert.deepEqual(other.violations.map((v) => v.kind), ["artifact-missing"], "本问题没有匹配件＝缺失（别的问题的底稿不算数）");
  const empty = verifyCompletion({ spec: { ...spec, outputClaim: "analysis/底稿/底稿_ISS-9_*.xlsx" }, text: "", projectRoot: root });
  assert.deepEqual(empty.violations.map((v) => v.kind), ["artifact-empty"], "匹配到的是空件＝空产物");
  const noDir = verifyCompletion({ spec: { ...spec, outputClaim: "analysis/缺目录/底稿_ISS-1_*.xlsx" }, text: "", projectRoot: root });
  assert.deepEqual(noDir.violations.map((v) => v.kind), ["artifact-missing"], "目录不存在＝缺失");
});

test("链尾查询 latestRound：沿 supersede 链走到最新一轮（S4 返工状态按链尾判 done，换号后不再误显未完成）", () => {
  const runDir = mkTmp();
  const s = { jobId: "chain:a", agent: "x", input: "返工" };
  runningJob(runDir, s);
  assert.equal(latestRound(runDir, s.jobId)?.jobId, s.jobId, "无换号：链尾就是自己");
  assert.equal(latestRound(runDir, "chain:none"), null, "未知任务 → null");
  transitionJob(runDir, s.jobId, "failed", { reason: "契约违约换号", receipt: { gate: "supersede", supersededBy: "chain:a-r1" } });
  const r1 = { ...s, jobId: "chain:a-r1" };
  runningJob(runDir, r1);
  transitionJob(runDir, r1.jobId, "failed", { receipt: { gate: "supersede", supersededBy: "chain:a-r2" } });
  const r2 = { ...s, jobId: "chain:a-r2" };
  runningJob(runDir, r2);
  transitionJob(runDir, r2.jobId, "done", { receipt: { gate: "dispatch", status: "done" } });
  const tail = latestRound(runDir, s.jobId);
  assert.equal(tail.jobId, "chain:a-r2", "两跳走到链尾");
  assert.equal(tail.status, "done");
  // 断链（留痕指向的目标号尚未受理）→ 停在最后一个存在的任务，不抛
  transitionJob(runDir, "chain:a-r2", "failed", { reason: "人工降级", receipt: { gate: "supersede", supersededBy: "chain:a-r3", demotedBy: "人" } });
  assert.equal(latestRound(runDir, s.jobId)?.jobId, "chain:a-r2");
  // 违约换号现场：首号 failed 且没有 supersede 留痕（同状态迁移落不了回执），-r1 是靠轮次匹配开出来的——照样要找得到
  const b = { jobId: "chain:b", agent: "x", input: "返工" };
  runningJob(runDir, b);
  transitionJob(runDir, b.jobId, "failed", { reason: "契约违约（hard）", receipt: { gate: "dispatch", status: "receipt-missing", contract: CONTRACT_VERSION } });
  const b1 = { ...b, jobId: "chain:b-r1" };
  runningJob(runDir, b1);
  transitionJob(runDir, b1.jobId, "done", { receipt: { gate: "dispatch", status: "done" } });
  assert.equal(getJob(runDir, b.jobId).receipts.some((r) => r.gate === "supersede"), false, "现场前提：首号无留痕");
  assert.equal(latestRound(runDir, b.jobId)?.status, "done");
  assert.equal(latestRound(runDir, b1.jobId)?.jobId, "chain:b-r1", "传链上任意一轮号都归一到同一条链");
  // 相近号不是同一条链（S4 另有 rework:<缺陷号>:<尝试哈希> 形态的任务号）
  runningJob(runDir, { ...b, jobId: "chain:b:abc123" });
  assert.equal(latestRound(runDir, b.jobId)?.status, "done");
});

test("人工放行 job-demote 对 failed 任务同样可用（S5 FM-09：失败不自动重跑，但须有显式干预口——原先只认 done，failed 即死局）", () => {
  const runDir = mkTmp();
  const s = { jobId: "rel:a", agent: "x", input: "出报告" };
  runningJob(runDir, s);
  transitionJob(runDir, s.jobId, "failed", { reason: "派发未 done：模拟生成失败", receipt: { gate: "dispatch", status: "failed" } });
  const noReason = demoteJob(runDir, s.jobId, { by: "操作员" });
  assert.equal(noReason.ok, false, "放行同样须写明人工查明的结论");
  const r = demoteJob(runDir, s.jobId, { reason: "素材已补齐，放行重跑", by: "操作员" });
  assert.equal(r.ok, true);
  assert.equal(r.redispatchAs, "rel:a-r1");
  const j = getJob(runDir, s.jobId);
  assert.equal(j.status, "failed", "状态不变（failed 终态不回退），只补 supersede 留痕");
  assert.equal(j.failReason, "派发未 done：模拟生成失败", "原失败原因不被改写");
  const rc = lastReceipt(runDir, s.jobId);
  assert.equal(rc.gate, "supersede");
  assert.equal(rc.supersededBy, "rel:a-r1");
  assert.equal(rc.demoteReason, "素材已补齐，放行重跑");
  const again = demoteJob(runDir, s.jobId, { reason: "素材已补齐，放行重跑", by: "操作员" });
  assert.equal(again.ok, true);
  assert.equal(again.reused, true, "重复放行幂等，不翻倍留痕");
  assert.equal(getJob(runDir, s.jobId).receipts.filter((x) => x.gate === "supersede").length, 1);
  // 非终态（running）仍拒：在飞任务不能被放行换号
  const s2 = { jobId: "rel:b", agent: "x", input: "出报告" };
  runningJob(runDir, s2);
  assert.equal(demoteJob(runDir, s2.jobId, { reason: "x" }).ok, false);
});

// ── B9：通配产物修改时间判定（旧文件不得冒充本轮交付；时间基准＝任务台账 dispatch 回执）──

test("通配产物时间判定：链首次派发前的旧文件→artifact-stale；返工写回原文件→通过；无从得知时间保旧语义", () => {
  const root = mkTmp();
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  const abs = join(root, "analysis", "底稿", "底稿_ISS-1_事项.xlsx");
  writeFileSync(abs, "上一轮旧内容");
  const t0 = Date.now() - 60_000;
  const old = new Date(t0 - 10_000);
  utimesSync(abs, old, old); // 旧件在派发前落盘，此后压根没动
  const spec = { jobId: "g:t", agent: "x", input: "写文件。", outputClaim: "analysis/底稿/底稿_ISS-1_*.xlsx" };
  const stale = verifyCompletion({ spec, text: "", projectRoot: root, dispatchedAt: t0 });
  assert.deepEqual(stale.violations.map((v) => v.kind), ["artifact-stale"]);
  assert.equal(stale.class, "hard", "旧件冒充是客观可复核的硬违约→预算内换号重派");
  writeFileSync(abs, "返工重写"); // 正常返工写回原文件，mtime 自然更新
  assert.equal(verifyCompletion({ spec, text: "", projectRoot: root, dispatchedAt: t0 }).ok, true);
  utimesSync(abs, old, old);
  assert.equal(verifyCompletion({ spec, text: "", projectRoot: root }).ok, true, "无从得知派发时间（旧调用方/旧台账）跳过时间判定保旧语义");
});

test("通配产物时间判定：新旧匹配件并存只按新件判（旧空件不再拖垮新交付）", () => {
  const root = mkTmp();
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  const oldAbs = join(root, "analysis", "底稿", "底稿_ISS-1_旧空件.xlsx");
  writeFileSync(oldAbs, "");
  const t0 = Date.now() - 60_000;
  const old = new Date(t0 - 10_000);
  utimesSync(oldAbs, old, old);
  const spec = { jobId: "g:mix", agent: "x", input: "写文件。", outputClaim: "analysis/底稿/底稿_ISS-1_*.xlsx" };
  assert.deepEqual(verifyCompletion({ spec, text: "", projectRoot: root, dispatchedAt: t0 }).violations.map((v) => v.kind), ["artifact-stale"], "只有旧空件→判旧件而非空产物");
  writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-1_新件.xlsx"), "本轮新交付");
  assert.equal(verifyCompletion({ spec, text: "", projectRoot: root, dispatchedAt: t0 }).ok, true);
});

test("settleDispatch 时间基准＝链首次派发（台账回执）：重派第 1 轮的合法产出不被第 2 轮误判旧件", () => {
  const runDir = mkTmp();
  const root = mkTmp();
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  const base = { jobId: "wp:chain", agent: "x", input: ASK, outputClaim: "analysis/底稿/底稿_ISS-1_*.xlsx", outputClaims: ["analysis/底稿/底稿_ISS-2_*.xlsx"] };
  runningJob(runDir, base);
  const t0 = Date.now() - 30_000;
  writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-1_事项.xlsx"), "第一轮产出"); // ISS-2 缺失
  const r1 = settleDispatch(runDir, base, { sessionOk: true, text: '{"done":true}', settled: { status: "done" }, projectRoot: root, startedAt: t0 });
  assert.equal(r1.kind, "contract-violation");
  assert.deepEqual(r1.violation.violations.map((v) => v.kind), ["artifact-missing"], "非首份声明缺失＝硬违约（B3：与首份缺失同口径）");
  const r1Spec = { ...base, jobId: "wp:chain-r1" };
  runningJob(runDir, r1Spec);
  writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-2_事项.xlsx"), "第二轮补齐"); // 写手只补缺失成员，ISS-1 未再动
  const r2 = settleDispatch(runDir, r1Spec, { sessionOk: true, text: '{"done":true}', settled: { status: "done" }, projectRoot: root, startedAt: Date.now() });
  assert.equal(r2.ok, true, "第 1 轮产物晚于链首次派发，不算旧件");
});

test("旧件冒充走换号重派循环：没动→换号；重派写回→done；两轮没动→同因停", async () => {
  const runDir = mkTmp();
  const root = mkTmp();
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  const abs = join(root, "analysis", "底稿", "底稿_ISS-1_事项.xlsx");
  writeFileSync(abs, "旧件");
  const old = new Date(Date.now() - 60_000);
  utimesSync(abs, old, old);
  const base = { jobId: "stale:a", agent: "x", input: ASK, outputClaim: "analysis/底稿/底稿_ISS-1_*.xlsx" };
  const mkAccept = () => { let n = 0; return (b) => ({ ...b, jobId: n++ === 0 ? b.jobId : `${b.jobId}-r${n - 1}` }); };
  let calls = 0;
  const exec = async (spec) => {
    calls++;
    if (calls === 2) { writeFileSync(abs, "重派写回"); const fresh = new Date(Date.now() + 1000); utimesSync(abs, fresh, fresh); } // 第 2 轮真实返工；显式置新 mtime——Windows 文件时钟粒度可滞后 Date.now()（实测负差），防毫秒级竞态假红
    runningJob(runDir, spec);
    return settleDispatch(runDir, spec, { sessionOk: true, text: '{"done":true}', settled: { status: "done" }, projectRoot: root, startedAt: Date.now() });
  };
  const r = await withContractRetry({ runDir, baseSpec: base, accept: mkAccept(), exec });
  assert.equal(r.ok, true);
  assert.equal(r.spec.jobId, "stale:a-r1");
  assert.ok(getJob(runDir, "stale:a").failReason.includes("artifact-stale"), "首号失败原因写明旧件冒充");
  // 另一条链始终不动旧件：两轮同因→停，不烧第三轮
  const abs2 = join(root, "analysis", "底稿", "底稿_ISS-2_事项.xlsx");
  writeFileSync(abs2, "旧件2"); utimesSync(abs2, old, old);
  const base2 = { ...base, jobId: "stale:b", outputClaim: "analysis/底稿/底稿_ISS-2_*.xlsx" };
  const exec2 = async (spec) => { runningJob(runDir, spec); return settleDispatch(runDir, spec, { sessionOk: true, text: '{"done":true}', settled: { status: "done" }, projectRoot: root, startedAt: Date.now() }); };
  const r2 = await withContractRetry({ runDir, baseSpec: base2, accept: mkAccept(), exec: exec2 });
  assert.equal(r2.ok, false);
  assert.match(r2.retry.why, /同因连败/);
  assert.equal(r2.spec.jobId, "stale:b-r1", "只重派一次即停，不烧第三轮");
});

test("非首份声明缺失：交替原因烧满 3 轮预算封顶（与首份缺失同一套预算规矩）", async () => {
  const runDir = mkTmp();
  const root = mkTmp();
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  const file2 = join(root, "analysis", "底稿", "底稿_ISS-2_事项.xlsx");
  const base = { jobId: "wp:budget", agent: "x", input: ASK, outputClaim: "analysis/底稿/底稿_ISS-1_*.xlsx", outputClaims: ["analysis/底稿/底稿_ISS-2_*.xlsx"] };
  let n = 0;
  const exec = async (spec) => {
    n++;
    writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-1_事项.xlsx"), `第${n}轮首份`);
    if (n === 2) writeFileSync(file2, ""); // 第 2 轮交空件（原因交替，不触发同因停）
    else if (existsSync(file2)) rmSync(file2);
    runningJob(runDir, spec);
    return settleDispatch(runDir, spec, { sessionOk: true, text: '{"done":true}', settled: { status: "done" }, projectRoot: root, startedAt: Date.now() });
  };
  const r = await withContractRetry({ runDir, baseSpec: base, accept: () => ({ ...base, jobId: n === 0 ? base.jobId : `${base.jobId}-r${n}` }), exec });
  assert.equal(r.ok, false);
  assert.equal(n, 3);
  assert.match(r.retry.why, /预算用尽（3\/3）/);
});
// ── 闸序裁定（2026-11-28 用户批准）：机械缺陷业务闸先出具体诊断；真缺件仍走契约换号重派；偷换归契约硬闸 ──

test("acceptGate：artifact-missing 先回调业务闸——抛 GATE → business-gate 落账不重试，具体诊断原样上抛", async () => {
  const runDir = mkTmp();
  const root = mkTmp();
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  writeFileSync(join(root, "analysis", "底稿", "底稿_ISS-1_事项.md"), "错形态件"); // 回报 md、声明要 xlsx → artifact-missing
  const gateErr = Object.assign(new Error("机读闸 FAIL：ISS-1 底稿形态不符"), { code: "GATE" });
  let gateCalls = 0, n = 0;
  const base = { jobId: "wp:gate", agent: "x", input: ASK, outputClaim: "analysis/底稿/底稿_ISS-1_*.xlsx", acceptGate: () => { gateCalls++; throw gateErr; } };
  const exec = async (spec) => { n++; runningJob(runDir, spec); return settleDispatch(runDir, spec, { sessionOk: true, text: '{"done":true}', settled: { status: "done" }, projectRoot: root, startedAt: Date.now() }); };
  const r = await withContractRetry({ runDir, baseSpec: base, accept: () => ({ ...base, jobId: n === 0 ? base.jobId : `${base.jobId}-r${n}` }), exec });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "business-gate");
  assert.equal(n, 1, "业务闸拦截不烧换号重试");
  assert.equal(gateCalls, 1);
  assert.equal(getJob(runDir, base.jobId).status, "failed");
  assert.match(getJob(runDir, base.jobId).failReason, /形态不符/, "具体诊断入 failReason");
  const rc = lastReceipt(runDir, base.jobId);
  assert.equal(rc.status, "gate-rejected");
  assert.ok(rc.violations.some((v) => v.kind === "artifact-missing"), "契约违约事实仍留痕");
  assert.equal(contractError(r), gateErr, "GATE 具体诊断原样上抛，不被契约错误包裹");
});

test("acceptGate：业务闸不拦（真缺件）→ 契约违约照旧，预算内换号重派（B3 语义不变）", async () => {
  const runDir = mkTmp();
  const root = mkTmp();
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  let gateCalls = 0, n = 0;
  const base = { jobId: "wp:miss", agent: "x", input: ASK, outputClaim: "analysis/底稿/底稿_ISS-1_*.xlsx", acceptGate: () => { gateCalls++; } };
  const exec = async (spec) => {
    n++;
    if (n === 2) { const f = join(root, "analysis", "底稿", "底稿_ISS-1_事项.xlsx"); writeFileSync(f, "第2轮补齐"); const fresh = new Date(Date.now() + 1000); utimesSync(f, fresh, fresh); } // 显式置新 mtime 防 Windows 文件时钟粒度竞态（同上）
    runningJob(runDir, spec);
    return settleDispatch(runDir, spec, { sessionOk: true, text: '{"done":true}', settled: { status: "done" }, projectRoot: root, startedAt: Date.now() });
  };
  const r = await withContractRetry({ runDir, baseSpec: base, accept: () => ({ ...base, jobId: n === 0 ? base.jobId : `${base.jobId}-r${n}` }), exec });
  assert.equal(r.ok, true, "第 2 轮补齐 → done");
  assert.equal(n, 2);
  assert.equal(gateCalls, 1, "只在 artifact-missing 那轮回调");
});

test("acceptGate：artifact-stale 不经业务闸（产物偷换归契约硬闸，B9 语义不变）", () => {
  const runDir = mkTmp();
  const root = mkTmp();
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  const old = new Date(Date.now() - 3600_000);
  const f = join(root, "analysis", "底稿", "底稿_ISS-1_事项.xlsx");
  writeFileSync(f, "旧件"); utimesSync(f, old, old);
  let gateCalls = 0;
  const base = { jobId: "wp:stale", agent: "x", input: ASK, outputClaim: "analysis/底稿/底稿_ISS-1_*.xlsx", acceptGate: () => { gateCalls++; } };
  runningJob(runDir, base);
  const r = settleDispatch(runDir, base, { sessionOk: true, text: '{"done":true}', settled: { status: "done" }, projectRoot: root, startedAt: Date.now() });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "contract-violation");
  assert.ok(r.violation.violations.some((v) => v.kind === "artifact-stale"));
  assert.equal(gateCalls, 0, "stale 不回调业务闸");
});
