// C6 实读登记面（完成契约，docs/普通Pi会话编排_详细解决方案.md）：
// 会话正常结束 ≠ 实读完成。普查 #11/#12 实案：S2/S3 实读链曾把会话终态无条件 markRead＋markAnalyzed
// （parseJsonTail ?? {} 兜底后 summary 可为空串），提取失败但会话 done 的资料被标「已分析」，
// 下游拿空摘要进派发词。本模块是 markRead/markAnalyzed 之前的单点核验（S2/S3 共用，免得两处判法漂移）：
//   回执 done:true ∧ 摘要非空 ∧（声明解析产物指针时）指针真实在盘且非空。
// parser_version/confidence 与 P1 解析 sidecar 合流（audit-read-tools parserMeta 单点口径），有才带不编造。
// 会话链（S3 补读）无解析产物指针时只验回执与摘要——不要求会话链凭空造指针。
import { existsSync, statSync } from "node:fs";
import { resolve, relative, sep } from "node:path";
import { parserMetaForFiles } from "./audit-read-tools.mjs";

const relOf = (f) => String(f?.rel ?? f ?? "").replace(/\\/g, "/");

/** 实读登记核验（markRead/markAnalyzed 之前调用）。
 *  answer＝尾行 JSON 回执（parseJsonTail 原始结果，不得先 ?? {} 兜底——兜底会把缺回执伪装成空摘要合格件）；
 *  files＝回执声明的解析产物指针（轻量链 res.files；未声明/空数组＝无指针，跳过产物核验）。
 *  → { ok:true, files?, parser? }｜{ ok:false, reason }。reason 有界：坏件取样 5 件＋「另有 N 件」。 */
export function verifyReadRegistration(projectRoot, item, { answer, files } = {}) {
  if (!answer || typeof answer !== "object" || answer.done !== true)
    return { ok: false, reason: "实读回执缺 done:true（会话结束≠实读完成，不得标已读/已分析）" };
  if (answer.itemId !== undefined && answer.itemId !== item.itemId)
    return { ok: false, reason: `实读回执 itemId 失配（${answer.itemId} ≠ ${item.itemId}）` };
  if (!String(answer.summary ?? "").trim())
    return { ok: false, reason: "实读摘要为空——空摘要不得标已分析" };
  const root = resolve(projectRoot);
  const rels = [...new Set((files ?? []).map(relOf).filter(Boolean))];
  const bad = [];
  for (const rel of rels) {
    const abs = resolve(root, rel);
    if (abs !== root && !abs.startsWith(root + sep)) { bad.push(`${rel}（越出项目根）`); continue; }
    if (!existsSync(abs)) { bad.push(`${rel}（不在盘）`); continue; }
    const st = statSync(abs);
    if (!st.isFile()) bad.push(`${rel}（非文件）`);
    else if (st.size === 0) bad.push(`${rel}（空文件）`);
  }
  if (bad.length)
    return { ok: false, reason: `解析产物指针核验未过：${bad.slice(0, 5).join("、")}${bad.length > 5 ? `（另有 ${bad.length - 5} 件）` : ""}` };
  const parser = parserMetaForFiles(root, rels);
  return { ok: true, ...(rels.length ? { files: rels.map((rel) => relative(root, resolve(root, rel)).replace(/\\/g, "/")) } : {}), ...(parser.length ? { parser } : {}) };
}
