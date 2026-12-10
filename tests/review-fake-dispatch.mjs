// 测试夹具共享件（A3）：段级双复核（stageReview，flow2-sN:review:*）的假派发分支——
// 各假 dispatch 在「意外派发即炸」之前先走本分支：解析派发词里的「验收对象版本：<json>」行原样回显 coverage
// （回执契约与真岗一致；本分支只出干净回执，要验拦截行为的测试自行覆盖假 dispatch）。
export function reviewCoverageOf(prompt) {
  const line = String(prompt ?? "").split("\n").find((l) => l.startsWith("验收对象版本："));
  if (!line) return null;
  try { return JSON.parse(line.slice("验收对象版本：".length)); } catch { return null; }
}

/** 命中复核派发（flow2-sN:review:<obj>:<fp>[:qa]）返回 done 答案；不命中返回 null（调用方照旧炸）。 */
export function handleReviewDispatch(agent, rid, prompt) {
  if (!/^flow2-s\d+:review:/.test(String(rid ?? ""))) return null;
  if (agent !== "verifier" && agent !== "qa-gatekeeper") return null;
  const coverage = reviewCoverageOf(prompt);
  if (!coverage) return { status: "done", answer: JSON.stringify({ done: false, reason: "夹具解析不到 coverage" }) };
  const body = String(rid).endsWith(":qa")
    ? { fail_items: [], coverage, done: true }
    : { checks: [], coverage, done: true };
  return { status: "done", conversationId: `conv-${rid}`, answer: JSON.stringify(body), text: JSON.stringify(body) }; // text+answer 双写：settled.text 优先链与 answerText 透传链都能取到
}
