// 护栏扩展（2026-11-13 用户裁定）：pi-durable 钩子承载四件——
// ①工具响应超限落盘（afterTool：上下文只留路径+头部，治 context rot）
// ②重复副作用检测（beforeTool：写入/执行/派发同参连刷 N 次判定空转；合法重读不阻断）
// ③预算分账遥测（afterResponse：usage.reasoning 分账+stopReason 落账，截断一眼见因）
// ④回执强契约（onYield：登记过的派发缺 JSON 尾行→引擎侧强制续一次，不悄悄落空）
// 全部机制层、零业务语义；state 随 run 内存活，遥测落 runDir/budget-telemetry.jsonl。
import { createHash } from "node:crypto";
import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineExtension, hook, ToolTask, GenerationTask } from "@earendil-works/pi-durable";

const textOf = (result) => (result?.output ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
const READ_ONLY_TOOLS = new Set(["read", "xlsx_read", "search_files", "read_parsed", "ae_query"]);

export function makeGuardrails({ runDir, offloadThreshold = 20000, repeatCap = 3 } = {}) {
  const state = { repeat: new Map(), receiptConvs: new Set(), continued: new Set(), offloadN: 0 };
  const offloadDir = join(runDir, "offload");
  const telemetryPath = join(runDir, "budget-telemetry.jsonl");
  const appendTelemetry = (rec) => {
    try { mkdirSync(runDir, { recursive: true }); appendFileSync(telemetryPath, JSON.stringify(rec) + "\n", "utf-8"); } catch { /* 遥测失败不挡主线 */ }
  };

  const guardrails = defineExtension({
    name: "audit-guardrails",
    hooks: [
      // ①工具响应超限落盘
      hook(ToolTask, {
        afterTool: (call, result, api) => {
          const text = textOf(result);
          if (text.length <= offloadThreshold) return undefined;
          try {
            mkdirSync(offloadDir, { recursive: true });
            const n = ++state.offloadN;
            const fp = join(offloadDir, `${api.conversationId}-${n}.txt`);
            writeFileSync(fp, text, "utf-8");
            const head = text.slice(0, Math.min(2000, Math.max(500, Math.floor(offloadThreshold / 10)))); // 头部随阈值比例伸缩
            return { ...result, output: [{ type: "text", text: `${head}\n\n[护栏：该工具返回 ${text.length} 字符超阈值 ${offloadThreshold}，全文已落盘 ${fp}——按需分段读，勿一次性回拉]` }] };
          } catch { return undefined; } // 落盘失败放行原样（护栏不造新故障）
        },
        // ②重复副作用检测：只读复核可重读；未知工具按有副作用处理，避免误放。
        beforeTool: (call, api) => {
          if (READ_ONLY_TOOLS.has(call.name)) return undefined;
          const key = `${call.name}:${createHash("sha256").update(JSON.stringify(call.arguments ?? {})).digest("hex").slice(0, 12)}`;
          const m = state.repeat.get(api.conversationId) ?? new Map();
          const n = (m.get(key) ?? 0) + 1;
          m.set(key, n);
          state.repeat.set(api.conversationId, m);
          if (n > repeatCap) {
            return { block: `[护栏] 同一工具同一参数已重复 ${n} 次（${call.name}），判定空转——停止该动作：换个查法、换数据源，或在回执里如实写明卡在哪。` };
          }
          return undefined;
        },
      }),
      // ③预算分账遥测
      hook(GenerationTask, {
        afterResponse: (message, api) => {
          const thinkingChars = (message.content ?? []).filter((b) => b.type === "thinking").reduce((s, b) => s + (b.thinking?.length ?? 0), 0);
          appendTelemetry({
            at: new Date().toISOString(), conv: api.conversationId, model: message.model ?? message.responseModel,
            stopReason: message.stopReason, input: message.usage?.input, output: message.usage?.output,
            reasoning: message.usage?.reasoning ?? null, thinkingChars,
          });
        },
        // ④回执强契约：登记的派发缺 JSON 尾行 → 强制续一次（只续一次，防死循环）。
        // 值校验（2026-11-28 C3）：尾行可解析且 done===false 是诚实回执——不强制续（逼改写＝奖励假回执）；
        // 未完成的处置归落账层（completion-contract：记 failed 换号重派/升级人工）。续跑提示词不带 done:true 样例。
        onYield: (answer, api) => {
          if (!state.receiptConvs.has(api.conversationId)) return undefined;
          const tail = (answer.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n").slice(-2000);
          if (/\{[^{}]*"(done|checks|summary|items)"[\s\S]*\}\s*$/.test(tail)) {
            const line = tail.split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
            let doc = null;
            try { doc = JSON.parse(line.trim()); } catch { /* 坏 JSON 按缺尾行处理，走强制续 */ }
            if (doc) return undefined; // 可解析尾行（含 done:false 诚实回执）放行
          }
          if (state.continued.has(api.conversationId)) return undefined; // 只续一次
          state.continued.add(api.conversationId);
          return { continue: "系统拦截：本会话回执缺最后一行 JSON（回执契约未履行）。现在只补最后一行 JSON 回执（其余不动）：没做完就如实写 done:false 并说明卡在哪，做完了才写 done:true。" };
        },
      }),
    ],
  });
  return { guardrails, state, requireReceipt: (convId) => state.receiptConvs.add(convId) };
}
