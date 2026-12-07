// 集群共享状态 Document：疑点状态机（「疑点→核查→证实/证否→才进问题」纪律）
// 状态机：open → checking → confirmed | refuted；confirmed → issue（仅人工标记）；任何态 → open（回炉）
// 全部转移经 host 提交原子 commit（Chord 文档），天然单写者+无锁
import { defineDoc } from "@earendil-works/pi-durable";

export const IssuesDoc = defineDoc({
  kind: "app.issues",
  version: 1,
  scope: "conversation",
  history: "rewindable", // 旧值可 rewind 审计
  fork: "initial",
  initial: () => ({ issues: [], seq: 0 }),
});

export const TRANSITIONS = {
  open: ["checking"],
  checking: ["confirmed", "refuted", "open"],
  confirmed: ["open"], // →issue 不在表内：仅人工特批（定性归人红线）
  refuted: ["open"],
  issue: [], // 终态：进问题清单后归 project-scribe 文件契约管
};

export async function addIssue(run, { title, source, evidenceRefs = [] }) {
  return run.root.commit(async (tx) => {
    const doc = await tx.doc(IssuesDoc, run.root.id);
    doc.seq += 1;
    const id = `SUS-${String(doc.seq).padStart(3, "0")}`;
    doc.issues.push({ id, title, source, status: "open", evidenceRefs, history: [{ at: new Date().toISOString(), to: "open", note: "登记" }] });
    return id;
  }, run.ctx);
}

/** 状态转移；confirmed→issue 仅 human=true（定性归人红线） */
export async function transition(run, id, to, { note = "", human = false } = {}) {
  return run.root.commit(async (tx) => {
    const doc = await tx.doc(IssuesDoc, run.root.id);
    const issue = doc.issues.find((i) => i.id === id);
    if (!issue) throw new Error(`疑点不存在: ${id}`);
    const allowed = TRANSITIONS[issue.status].includes(to) || (human && issue.status === "confirmed" && to === "issue");
    if (!allowed) throw new Error(`非法转移: ${issue.status} → ${to}（${id}）`);
    issue.status = to;
    issue.history.push({ at: new Date().toISOString(), to, note, human });
    return issue.status;
  }, run.ctx);
}
