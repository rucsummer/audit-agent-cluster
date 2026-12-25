// scribe 触发自动化（2026-11-08 用户裁定：归档不靠人想起来派活）。
// ① 门禁后归档：G 门禁人工确认通过后自动派一次 scribe 归档任务（幂等：同 stage 同 decision 不重复派）。
// ② 待登记需求：资料待登记队列非空即自动调度 scribe（积压不阻塞主线，scribe 恢复后继续消化）。
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { listDecisions } from "./gates.mjs";
import * as reg from "./materials-registry.mjs";

const sha = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 12);

/** scribe 归档任务提示词（门禁后归档） */
function archivePrompt(projectRoot, stage, decision) {
  return [
    `你是 project-scribe（项目档案管理员）。当前为门禁后归档：${stage} 门禁刚人工确认通过。`,
    `项目根：${projectRoot}（全部用相对/绝对路径直读写，先读档案四件 project_brief.md/open_questions.md/stakeholders.md/glossary.md——存在才读，缺的如实登记）。`,
    `本门禁确认原文：${String(decision?.text ?? "").slice(0, 300)}`,
    ``,
    `归档动作（铁律：只归纳，不新定性、不新算金额）：`,
    `① 读本门禁以来各 agent 追加的 open_questions 与疑点账本（hypothesis_ledger.jsonl）新条目，把新确认的事实归纳进 project_brief.md（阶段推进/画像更新）；`,
    `② open_questions.md 里已闭合的标删除线+闭合日期+依据（不改写原文）；`,
    `③ glossary/stakeholders 核一轮补登（新术语标【待核实】、人员变动即更新）；`,
    `④ 归档审批原文、材料版本快照与本轮新增事实，回报新增事实数与待决问题数。`,
    `⑤ 消费资料待登记队列（资料清单/资料待登记队列.jsonl 非空时）：用 reg.readGapQueue/gapToMaterial/demand/markGapProcessed 逐条提炼落账；markGapProcessed 的 itemIds 填对应 demand 返回的真实 item.itemId（多份列齐，非资料项空数组并写明内部待办），仅关联需求，不据此变更到位/实读/核实状态。`,
    `完成后回复最后一行 JSON：{"segment":"scribe-archive","stage":"${stage}","newFacts":N,"pending":N,"done":true}`,
  ].join("\n");
}

/** 门禁后自动归档：review.approved 后调用。幂等：同 stage+decision 指纹不重复派。
 *  返回 { dispatched, reason }——失败不抛（归档不阻塞主线，sc暂缺则记待消化）。 */
export async function autoArchiveScribe(run, runDir, projectRoot, deps, { stage, decision, now, submit } = {}) {
  const fp = sha(`${stage}|${decision?.d ?? decision ?? ""}`);
  const jobId = `flow2-scribe:archive:${stage}:${fp}`;
  // 幂等：同指纹任务已 done/received 则不重复派
  const { listJobs } = await import("./job-ledger.mjs").catch(() => ({ listJobs: () => [] }));
  const existing = listJobs(runDir).find((j) => j.jobId === jobId);
  if (existing && (existing.status === "done" || existing.status === "running" || existing.status === "received")) {
    return { dispatched: false, reason: "已派过（幂等）" };
  }
  const spec = { jobId, agent: "project-scribe", action: null, input: archivePrompt(projectRoot, stage, decision), timeoutMs: 3_600_000 };
  try {
    if (!submit) throw new Error("缺 submit 派发回调（各段传自己的 dispatchJob）");
    await submit(spec);
    return { dispatched: true, jobId };
  } catch (e) {
    return { dispatched: false, reason: `派发失败（不阻塞主线，待 scribe 恢复后重跑续派）：${e.message}` };
  }
}

/** 待登记需求自动调度：资料清单有待登记/拟索取积压且 scribe 空闲时派一次。积压不阻塞主线。 */
export function pendingMaterialDispatch(projectRoot) {
  const items = reg.internalView(projectRoot).items;
  const pending = items.filter((i) => !i.retired && i.status === "拟索取");
  return { pendingCount: pending.length, shouldDispatch: pending.length > 0 };
}
