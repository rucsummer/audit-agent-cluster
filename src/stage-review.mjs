// A3 补齐质量链（2026-12-07 正确性整改）：S1/S2 与 S4 并归段（FD）此前无独立复核/QA 回执——
// 作者成稿＋人审之间没有独立检查岗，「缺任一独立回执、回执过期、FD 来源号正确但金额/公式错误」都能放行。
// 本模块＝段级双复核的统一机器（复用 S4 verifyBatch 的既有口径，不另造审批系统）：
// - verifier 与 QA 双独立回执；可独立检查的部分并行派发（Promise.all）；QA 项依赖 verifier 结果的
//   （qaDependsOnVerifier:true）等 verifier 落定后携其回执再派——不假装已取得。
// - 回执严格校验复用 defect-registry.validateVerificationReceipt（done/字段/coverage 原样回显；
//   对象换版→内容指纹换→复核任务换新号→旧版回执不冒充新版已验，「回执过期」由此机器化）。
// - 阻断 fail（P0/P1/veto）登记 defect-registry（source=verifier/qa:<stage lowercase>），green:false——
//   调用方停线不放行；缺陷留痕供返工/人工裁定，不静默吞。
// - 只编排与登记，不替复核岗下结论；复核内容正确性归 verifier/QA，本模块管「该做的都做了没」。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonTail } from "./trailing-json.mjs";
import * as dr from "./defect-registry.mjs";
import { noteTelemetry } from "./flow2-telemetry.mjs";

const sha = (s) => createHash("sha256").update(String(s)).digest("hex");

/** 读复核回执文本：reused 时从绑定快照回读（同号同参复用不重派，但回执要拿得到才算数）。 */
const receiptText = (res) => {
  if (res?.text) return res.text;
  if (res?.reused && res?.snapshot) { try { return readFileSync(res.snapshot, "utf-8"); } catch { /* 快照读不到按缺回执处理 */ } }
  return "";
};

/**
 * 段级双独立复核。参数：
 *   run/deps/dispatchJob：宿主句柄与依赖；dispatchJob(run, runDir, spec, deps, {snapshot}) 为调用段的派发器
 *     （spec.receiptRequired:false——回执好坏由 validateVerificationReceipt 严格判定，循 S5 先例不走契约硬闸）。
 *   stage：业务段（"S1"/"S2"/"S4"…，落缺陷账 stage 字段原样）；objectId：复核对象身份（缺陷账挂接点）；
 *   owner：缺陷缺省归口（回执项可自带 owner 覆盖）；
 *   verifyPrompt/qaPrompt：两岗派发词（必须各自指示原样回显 coverage）；
 *   coverage：复核对象版本清单（数组，两岗回显一致才算数——内容与版本任一漂移即不过）；
 *   qaDependsOnVerifier：QA 检查项依赖 verifier 结果时为 true（QA 等 verifier 落定后携回执再派）。
 * 返回 { green, vFails, qFails, vValid, qValid, blocking, vJobId, qJobId }。
 */
export async function stageReview({ run, runDir, deps, dispatchJob, stage, objectId, owner = "project-scribe", verifyPrompt = null, qaPrompt, coverage, qaDependsOnVerifier = false, verifierReceiptText = null }) {
  if (!Array.isArray(coverage) || !coverage.length) throw Object.assign(new Error("stageReview 缺 coverage（复核对象版本清单必填——无对象不算复核）"), { code: "GATE" });
  const fp = sha(JSON.stringify({ verifyPrompt, qaPrompt, coverage })).slice(0, 12);
  const objSafe = String(objectId).replace(/[^\w.-]+/g, "_").slice(0, 48);
  const vJobId = `flow2-${stage.toLowerCase()}:review:${objSafe}:${fp}`;
  const qJobId = `${vJobId}:qa`;
  const t0 = Date.now();
  // 复核回执绑定独占快照（Windows 文件名去冒号）：resume 同号复用时回执从快照回读（不补造、不假称已验）
  const vSnap = join(runDir, `stage-review-${vJobId.replace(/[^\w.-]+/g, "_")}.json`);
  const qSnap = join(runDir, `stage-review-${qJobId.replace(/[^\w.-]+/g, "_")}.json`);
  const runVerify = () => dispatchJob(run, runDir, { jobId: vJobId, agent: "verifier", action: null, input: verifyPrompt, receiptRequired: false }, deps, { snapshot: vSnap });
  const runQa = (extra) => dispatchJob(run, runDir, { jobId: qJobId, agent: "qa-gatekeeper", action: null, input: qaPrompt + (extra ?? ""), receiptRequired: false }, deps, { snapshot: qSnap });
  let vRes, qRes;
  if (verifyPrompt == null) {
    // 只跑 QA（调用段已有更严 verifier 契约，如 S5）；QA 依赖项由 verifierReceiptText 显式提供（不假装已取得）
    vRes = null;
    qRes = await runQa(verifierReceiptText != null ? `\n【verifier 独立复核回执（已落定，供 QA 依赖项核对——不假装已取得）】\n${verifierReceiptText}` : null);
  } else if (qaDependsOnVerifier) {
    vRes = await runVerify();
    qRes = await runQa(`\n【verifier 独立复核回执（已落定，供 QA 依赖项核对——不假装已取得）】\n${receiptText(vRes)}`);
  } else {
    [vRes, qRes] = await Promise.all([runVerify(), runQa(null)]); // 可独立检查的部分并行
  }
  noteTelemetry({ eventId: `review-span:${vJobId}`, jobId: vJobId, kind: "wait", stage, start: t0, end: Date.now(), note: `段级双复核领取→落定（${stage}，qaDependsOnVerifier=${qaDependsOnVerifier}）` }, { runDir });
  const vAns = vRes ? parseJsonTail(receiptText(vRes)) : (verifierReceiptText ? parseJsonTail(verifierReceiptText) : null); // R7：QA-only 模式携已落定 verifier 回执（供历史缺陷复验闭合核验）
  const qAns = parseJsonTail(receiptText(qRes));
  const vValid = vRes ? dr.validateVerificationReceipt(vAns, "verifier", coverage) : { ok: true, skipped: true };
  const qValid = dr.validateVerificationReceipt(qAns, "qa", coverage);
  const vFails = vRes == null ? [] : vValid.ok ? [...(vAns.checks ?? [])] : [{ checkId: "INVALID-VERIFIER", level: "P1", text: `verifier 回执无效（缺回执/缺字段/coverage 失配都算没复核）：${vValid.reason}` }];
  const qFails = qValid.ok ? [...(qAns.fail_items ?? [])] : [{ checkId: "INVALID-QA", id: "INVALID-QA", level: "P1", text: `qa 回执无效（缺回执/缺字段/coverage 失配都算没检查）：${qValid.reason}` }];
  const blocking = [];
  for (const [kind, fails, jobId] of [["verifier", vFails, vJobId], ["qa", qFails, qJobId]]) {
    for (const it of fails) {
      const r = dr.registerFromReceipt(runDir, { ...it, checkId: it.checkId ?? it.id }, {
        objectId, objectVersion: fp, source: `${kind}:${stage.toLowerCase()}`, stage, owner: it.owner ?? owner, maxRounds: 3, attemptId: jobId,
      });
      if (it.level === "P0" || it.level === "P1" || it.veto === true) blocking.push(r.defect?.defectId ?? it.checkId ?? it.id);
    }
  }
  const green0 = vValid.ok === true && qValid.ok === true && blocking.length === 0; // 回执校验失败路径无 ok 字段（{blocked,reason}）——只认严格 true
  // R7：已登记阻断缺陷须通过现行版本的复验闭合——不能只看本轮空失败数组就忽略历史开放缺陷。
  // 本轮双复核干净时，凭当前版本双有效回执闭合本对象历史开放阻断缺陷；闭合不了（回执无效/仍有 fail）保持阻断。
  let priorOpen = dr.listOpen(runDir, { stage, objectId, blocking: true });
  if (green0 && priorOpen.length) {
    for (const d of priorOpen) {
      const r = dr.closeDefectByStageReview(runDir, d.defectId, { objectVersion: fp, coverage, vReceipt: vAns, qReceipt: qAns, vJobId, qJobId, verifierReceiptOnly: verifyPrompt == null });
      if (!r.ok) blocking.push(`${d.defectId}（历史缺陷复验闭合未过：${r.reason}）`);
    }
    priorOpen = dr.listOpen(runDir, { stage, objectId, blocking: true });
  }
  const green = green0 && priorOpen.length === 0;
  return { green, vFails, qFails, vValid, qValid, blocking, vJobId, qJobId };
}
