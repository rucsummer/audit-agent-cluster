// 流程卡（业务流程上下文，立项方案 §3.1）：三段式获取＋条款引用闸＋人确认＋差距路由。
// 三段式：①人给了→直接用（origin=human，记来源）②没给→AI 梳理，每句带条款引用（origin=ai，引用闸 fail-closed）
//   ③梳理不出→登记差距（复用 materials-registry 缺口队列）＋访谈提纲——梳理不出本身就是信息不足的发现。
// 确认人（§10 默认④待用户确认）：AI 梳理带条款引用＋人确认（status draft→confirmed 须署名）；
//   与新资料矛盾→conflicts 并排呈现走 project-scribe 裁决通道（本模块只登记不裁决）。
// 边界：本模块只做校验/确认/路由（确定性）；梳理内容本身归 AI（agent 写卡），定性归人。
import { enqueueGap } from "../materials-registry.mjs";

export const CARD_SCHEMA = "materialize-card/v1";

/** 流程卡校验（manifest 式必填＋引用闸，缺即 fail）。返回 {ok, errors[]}。 */
export function validateCard(card) {
  const errors = [];
  if (!card || typeof card !== "object") return { ok: false, errors: ["卡必须是对象"] };
  if (card.schema !== CARD_SCHEMA) errors.push(`schema 须 ${CARD_SCHEMA}`);
  for (const f of ["card_id", "process", "goal"]) if (!card[f] || !String(card[f]).trim()) errors.push(`缺 ${f}`);
  if (!["human", "ai"].includes(card.origin)) errors.push("origin 须 human/ai（三段式①②；③梳理不出走 gaps）");
  if (!Array.isArray(card.stages)) errors.push("缺 stages[]");
  for (const [i, s] of (card.stages ?? []).entries()) {
    if (!s.stage || !String(s.stage).trim()) errors.push(`stages[${i}] 缺环节名`);
    if (!s.statement || !String(s.statement).trim()) errors.push(`stages[${i}] 缺 statement（这个环节怎么回事）`);
    if (!s.controller || !String(s.controller).trim()) errors.push(`stages[${i}] 缺 controller（谁控制——梳理不出应进 gaps 不硬填）`);
    if (!s.data_material || !String(s.data_material).trim()) errors.push(`stages[${i}] 缺 data_material（数据落在哪份资料）`);
    if (card.origin === "ai") {
      // 引用闸：AI 梳理每句带条款引用（"先付后付：出自合同第X条"）；无引用不收（fail-closed）
      const ref = s.clause_ref;
      if (!ref || !ref.doc || !String(ref.doc).trim() || !ref.locator || !String(ref.locator).trim() || !ref.quote || !String(ref.quote).trim()) {
        errors.push(`stages[${i}] AI 梳理须带 clause_ref{doc,locator,quote}（条款引用闸）`);
      }
    } else if (!s.source || !String(s.source).trim()) {
      errors.push(`stages[${i}] 人给卡须记 source（谁给的）`);
    }
  }
  for (const [i, g] of (card.gaps ?? []).entries()) {
    for (const f of ["what", "affects", "ask"]) if (!g[f] || !String(g[f]).trim()) errors.push(`gaps[${i}] 缺 ${f}（缺什么/影响哪个判断/补什么资料或访谈问什么）`);
  }
  for (const [i, c] of (card.conflicts ?? []).entries()) {
    if (!c.statement_a || !c.statement_b) errors.push(`conflicts[${i}] 须并排呈现双方（statement_a/statement_b）`);
  }
  if (card.status === "confirmed" && (!card.confirmed_by || !String(card.confirmed_by).trim())) errors.push("confirmed 卡须署名 confirmed_by（人确认）");
  if (card.status && !["draft", "confirmed"].includes(card.status)) errors.push("status 须 draft/confirmed");
  return { ok: !errors.length, errors };
}

/** 人确认（§10 默认④）：校验过才可确认；署名必填；幂等（同署名重复确认=reused）。
 *  返回 {ok, card}——确认后的卡对象（调用方落盘）；AI 不得自裁（by 须是人，CLI 层要求 --by）。 */
export function confirmCard(card, { by, at = null }) {
  if (!by || !String(by).trim()) return { ok: false, reason: "确认必须署名（by）——流程卡确认归人" };
  const v = validateCard(card);
  if (!v.ok) return { ok: false, reason: `卡不合格，先修：${v.errors.join("；")}` };
  if (card.status === "confirmed" && card.confirmed_by === String(by).trim()) return { ok: true, card, reused: true };
  return { ok: true, card: { ...card, status: "confirmed", confirmed_by: String(by).trim(), confirmed_at: at ?? new Date().toISOString() }, reused: false };
}

/** 差距路由（三段式③＋卡内 gaps）：复用资料待登记队列（enqueueGap）＋访谈提纲（P27 路径）。
 *  projectRoot＝项目根（队列落 资料清单/）；返回 {gapIds, outline}。提纲文本由调用方落盘。 */
export function cardGaps(card, { projectRoot, programId = null, source = "流程卡", agent = "materialize", now } = {}) {
  const v = validateCard(card);
  if (!v.ok) return { ok: false, reason: `卡不合格：${v.errors.join("；")}` };
  const gaps = card.gaps ?? [];
  const gapIds = [];
  for (const g of gaps) {
    const r = enqueueGap(projectRoot, {
      gap: { 资料名: g.what, 缺什么: g.what, 找谁要: g.ask, note: `影响判断：${g.affects}` },
      programId, source, agent,
    }, { now });
    if (r.ok) gapIds.push(r.gapId);
  }
  const lines = [`# 访谈提纲 · ${card.process}（${card.card_id}）`, "",
    `> 来源：流程卡梳理不出/缺口登记（三段式③）。共 ${gaps.length} 条。AI 出提纲→人执行→纪要回流入资料→重放配方更新宽表。`, ""];
  gaps.forEach((g, i) => {
    lines.push(`## ${i + 1}. ${g.what}`, `- 影响哪个判断：${g.affects}`, `- 访谈问什么：${g.ask}`, `- 补什么资料：${g.material ?? g.what}`, "");
  });
  if (card.conflicts?.length) {
    lines.push("## 事实矛盾（并排呈现，请人裁决——project-scribe 通道）", "");
    for (const c of card.conflicts) lines.push(`- 甲说：${c.statement_a}`, `  乙说：${c.statement_b}`, `  来源：${(c.sources ?? []).join("；")}`, "");
  }
  return { ok: true, gapIds, outline: lines.join("\n") };
}