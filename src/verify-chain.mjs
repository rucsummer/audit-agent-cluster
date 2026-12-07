// 复核分组派发公共件（评审 L17：close-s4 双 worker 与 run-s7 串行原是两处重复实现，收敛于此；
// L15：run-s7 顺带升级为双 worker——close-s4 实证模式，per-dispatch 独立会话天然隔离，同 agent 真并行）。
// 只抽「分组派发」层（L3 裁决）：verifier→gate→qa 的完整闸序不再上抽——
// close-s4/run-s7/run-s8 三段闸序实质不同（S7 有 gray_check、S8 有 hrc/humanGate/preG6、S4 有
// S4-coverage/性质豁免），强行抽象会把差异耦进公共件，得不偿失。编排差异是段的语义，不是重复。
import { dispatch, answerText } from "./host.mjs";

/**
 * 复核对象分组后按 worker 池派发复核角色，收齐回执文本（供 assertCoverage 覆盖完备性机检）。
 * @param run  openRun 句柄
 * @param opts { groups: any[][], agent?: string, workers?: number,
 *               ridOf: (gi)=>string, promptOf: (chunk, gi)=>string,
 *               onGroup?: ({gi, chunk, res, elapsedMs, wid})=>void }
 * @returns receipts[gi] = 该组回执 answer 文本（取回失败为空串，由覆盖闸判定）
 */
export async function dispatchVerifyGroups(run, { groups, agent = "verifier", workers = 2, ridOf, promptOf, onGroup }) {
  const receipts = new Array(groups.length).fill("");
  const t0 = Date.now();
  let idx = 0;
  const worker = async (wid) => {
    while (idx < groups.length) {
      const gi = idx++;
      const res = await dispatch(run, agent, promptOf(groups[gi], gi), { requestId: ridOf(gi) });
      receipts[gi] = await answerText(run, res).catch(() => "");
      onGroup?.({ gi, chunk: groups[gi], res, elapsedMs: Date.now() - t0, wid });
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(workers, groups.length)) }, (_, i) => worker(i + 1)));
  return receipts;
}
