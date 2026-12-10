// R1 合成可信人工授权夹具（仅测试/自检使用；生产代码不得 import 本文件）。
// 口径：与 pi-ctl confirm-human/authorize 完全同链——openTrustedHumanChannel(mode:'test') →
// recordTrustedDecision（confirmTrustedBinding/blanketTrustedBinding 单源绑定）→ humanConfirm(trustedRef)。
// 合成环境显式声明：declareSyntheticRun 落 .synthetic-run 标记；testOnly 决定只许写入带标记的 run
// （记录侧 + 消费侧双层核验，见 human-authorization.mjs）。本文件即夹具的显式合成声明入口。
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { humanConfirm, confirmTrustedBinding, blanketTrustedBinding } from "../src/gates.mjs";
import { openTrustedHumanChannel, recordTrustedDecision, revokeTrustedDecision, SYNTHETIC_RUN_MARKER } from "../src/human-authorization.mjs";

/** 显式声明合成 run（幂等）：夹具 setup 调用；生产 run 不得由本入口标记 */
export function declareSyntheticRun(runDir) {
  const f = join(runDir, SYNTHETIC_RUN_MARKER);
  if (!existsSync(f)) writeFileSync(f, "synthetic test run（tests/synthetic-human.mjs 显式声明）\n", "utf-8");
  return runDir;
}

/** 合成人工确认：与生产 confirm-human 同绑定口径；args 同 humanConfirm（无需 trustedRef） */
export function syntheticConfirm(runDir, { stage, g, matter, approver = "synthetic-op", materialVersion, text, type = "confirm", scope, expiresAt, bindings } = {}, opts = {}) {
  declareSyntheticRun(runDir);
  const channel = openTrustedHumanChannel({ mode: "test", actor: approver });
  const binding = type === "blanket"
    ? blanketTrustedBinding({ scope, expiresAt })
    : confirmTrustedBinding({ stage, g, matter, materialVersion, bindings });
  const trusted = recordTrustedDecision({
    runDir, action: binding.action, target: binding.target, proposalHash: binding.proposalHash,
    decision: "approved",
    humanContext: channel.context({ evidence: `synthetic confirm ${stage ?? g}｜${matter ?? ""}`.slice(0, 200) }),
  });
  return humanConfirm(runDir, { stage, g, matter, approver, materialVersion, text, type, scope, expiresAt, trustedRef: trusted.decisionId, ...(bindings ? { bindings } : {}) }, opts);
}

/** 合成 scoped blanket 授权（测试运行面）：与 pi-ctl authorize 同链 */
export function syntheticAuthorize(runDir, { scope, approver = "synthetic-op", expires, text } = {}) {
  return syntheticConfirm(runDir, { stage: "authorization", g: scope?.[0], type: "blanket", scope, approver, expiresAt: expires, text: text ?? "测试运行 scoped 授权" });
}

/** 合成撤销（反例测试用）：撤销已记录的可信决定 */
export function syntheticRevoke(runDir, decisionId, { approver = "synthetic-op", reason = "测试撤销" } = {}) {
  const channel = openTrustedHumanChannel({ mode: "test", actor: approver });
  return revokeTrustedDecision({ runDir, decisionId, humanContext: channel.context({ evidence: reason }), reason });
}
/** 从 G6 matter 文本解析结构化绑定（夹具沿用既有 matter 文案；生产 pi-ctl 用显式 --report-revision/--g5-decision） */
export function g6BindingsFromMatter(matter) {
  const rev = String(matter ?? "").match(/报告版本\s*([^｜]+)/)?.[1]?.trim()
    ?? String(matter ?? "").match(/批次\s*([^｜]+)/)?.[1]?.trim(); // 夹具兼容：S5 批次标签即报告版本（reportTagOf）
  const g5 = String(matter ?? "").match(/基于 G5 决定\s*([^｜]+)/)?.[1]?.trim();
  return rev && g5 ? { reportRevision: rev, g5Decision: g5 } : undefined;
}

/** 门确认薄封装（夹具 confirm/confirmGate 同口径）：G6 自动从 matter 解析精确绑定 */
export function syntheticGateConfirm(runDir, { stage, g, matter, approver = "synthetic-op", materialVersion, text } = {}) {
  const bindings = g === "G6" ? g6BindingsFromMatter(matter) : undefined;
  return syntheticConfirm(runDir, { stage, g, matter, approver, materialVersion, text, ...(bindings ? { bindings } : {}) });
}