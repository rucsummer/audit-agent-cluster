// M1 故障分类（评审 M1）：dispatch 失败原因归类——把「限流」与真 model_error 分开，
// 让 RunLedger/评测能回答"本轮 429 占比"，不再以 faulted/reason 分布近似。
// 分类基于 settled.reason 文本关键字（pi-durable 不透出 HTTP 状态码时的最优可得信号）。
const RATE_LIMIT = /429|rate\s?limit|too many requests|quota exceeded|触发限流|限流/i;
const ABORT = /abort/i;
const TIMEOUT = /timeout|timed?\s?out|超时/i;

/** settled.status !== "done" 时的原因归类：rate-limit | abort | timeout | unanswered | model-error | unknown。
 *  detail 可选：model_error 的真实原因在 detail 里（reason 只有 "faulted"），先按 reason 分，
 *  落到 model-error/unknown 再用 detail 复判——瞬时故障与确定性故障分不清曾是停线误判的源头。 */
export function classifyFault(reason, detail) {
  const r = String(reason ?? "");
  if (!r.trim()) return "unknown";
  if (RATE_LIMIT.test(r)) return "rate-limit";
  if (ABORT.test(r)) return "abort";
  if (TIMEOUT.test(r)) return "timeout";
  if (/unanswered/i.test(r)) return "unanswered";
  const d = String(detail ?? "");
  if (d) {
    if (RATE_LIMIT.test(d)) return "rate-limit";
    if (TIMEOUT.test(d)) return "timeout";
  }
  return "model-error";
}

/** M1b：runner「跳过不停线」的处置口径——限流类故障单列（≠能力限制），逼显式补跑/D-xx */
export function skipDisposition(cls) {
  if (cls === "rate-limit") {
    return { label: "限流跳过", note: "限流≠能力限制：本轮可过闸但缺件须下轮补跑或 D-xx 裁决，不得按能力限制口径吸收" };
  }
  return { label: "能力限制跳过", note: "能力限制弱凭不卡出口（用户规矩），留痕缺件" };
}
