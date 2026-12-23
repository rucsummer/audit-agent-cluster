import { appendFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_CONTEXT_WINDOW = 128000;
export const BRIEF_TOKENS_PER_CHAR = 0.75;
export const BRIEF_HEAVY_SHARE = 0.45;
export const BRIEF_BLOCK_SHARE = 0.8;

// A character-based estimate is deliberately conservative and does not replace the model's tokenizer.
export function briefWeight(prompt, contextWindow = DEFAULT_CONTEXT_WINDOW) {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : DEFAULT_CONTEXT_WINDOW;
  const chars = String(prompt ?? "").length;
  const estTokens = Math.ceil(chars * BRIEF_TOKENS_PER_CHAR);
  const share = estTokens / window;
  return { chars, estTokens, contextWindow: window, share, level: share >= BRIEF_BLOCK_SHARE ? "over" : share >= BRIEF_HEAVY_SHARE ? "heavy" : "ok" };
}

export function briefWeightViolation(agent, prompt, contextWindow) {
  const weight = briefWeight(prompt, contextWindow);
  if (weight.level !== "over") return null;
  return { code: "PREDISPATCH_WEIGHT", reason: `派单有误：岗位 ${agent} 任务书约 ${weight.estTokens} token，占上下文上限 ${weight.contextWindow} 的 ${Math.round(weight.share * 100)}%；请拆分任务书或使用受控原料文件` };
}

export function recordBriefWeight(runDir, record) {
  if (runDir) appendFileSync(join(runDir, "brief-weight.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n", "utf-8");
}
