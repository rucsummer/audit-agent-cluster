// 轻量摘要夹具适配器（终版方案 §5 第二波）：把 deps.lightSummary 路由回既有假 dispatch 的
// flow2-s2:read: 分支——既有夹具的回执/计数断言原样保留，只换执行 seam，不重写各套假 host。
// resolveText：假 dispatch 的 answer 有两种形态（JSON 字符串直文 / answers 表键名），按夹具传入。
export const lightSummaryViaDispatch = (fakeDispatch, resolveText = (s) => s.answer ?? "") =>
  async (_projectRoot, item, { jobId } = {}) => {
    const settled = await fakeDispatch(null, item.agent ?? "doc-extractor", `轻量摘要夹具：${item.itemId}《${item.name}》`, { requestId: jobId });
    if (settled.status !== "done") throw new Error(`轻量摘要夹具派发未 done：${settled.status}｜${settled.reason ?? ""}`);
    return { text: await resolveText(settled), conversationId: settled.conversationId ?? null, model: "fixture-light", files: [] };
  };