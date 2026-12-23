// 模型接线：从 config/models.json（或环境变量 AUDIT_MODELS_CONFIG 指定的同构文件）
// 读取 OpenAI 兼容 provider 目录。provider id 由 AUDIT_PROVIDER 指定（默认 "default"）。
// 三个接入坑（pi-ai 1.3.0 实测）：①须 createProvider 静态目录（modelsStore 预灌不生效）
// ②auth 必须走 auth.apiKey.resolve ③model.cost 必须给数值费率，否则 harness generation faulted
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
/** models.json 路径单源：env AUDIT_MODELS_CONFIG > <仓库根>/config/models.json */
export const MODELS_CONFIG_PATH = process.env.AUDIT_MODELS_CONFIG ?? fileURLToPath(new URL("../config/models.json", import.meta.url));
/** 默认 provider id：env AUDIT_PROVIDER > "default"（config/models.json 里的 providers 键名） */
export const DEFAULT_PROVIDER = process.env.AUDIT_PROVIDER ?? "default";

/* 端点连接要素（baseUrl/apiKey/models 目录）：pi-ai 目录装配与轻量直调（light-summary）共用同一读取口，
 * key 只进内存不落任何产物。 */
export function providerConnection(providerId = DEFAULT_PROVIDER) {
  const modelsJson = JSON.parse(readFileSync(MODELS_CONFIG_PATH, "utf-8"));
  const conf = modelsJson.providers[providerId];
  if (!conf?.baseUrl || !conf?.apiKey) throw new Error(`${providerId} provider 配置缺失（${MODELS_CONFIG_PATH}）`);
  return { baseUrl: conf.baseUrl, apiKey: conf.apiKey, models: conf.models ?? [], compat: conf.compat ?? null, name: conf.name ?? providerId };
}

export function loadProviderModels(providerId = DEFAULT_PROVIDER) {
  const conf = providerConnection(providerId);
  const provider = createProvider({
    id: providerId,
    name: conf.name ?? providerId,
    baseUrl: conf.baseUrl,
    auth: {
      apiKey: {
        name: `${providerId} API key`,
        resolve: async ({ signal } = {}) => {
          signal?.throwIfAborted?.();
          return { auth: { apiKey: conf.apiKey }, source: "models.json" };
        },
      },
    },
    models: conf.models.map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      api: "openai-completions",
      provider: providerId,
      baseUrl: conf.baseUrl,
      input: m.input ?? ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: m.reasoning ?? false,
      contextWindow: m.contextWindow ?? 128000,
      // 推理模型 thinking 可能独占 8K；8192 上限实测把 plan-writer/scribe 类
      // 长思考任务整段截断（stopReason=length 仍报 done）。提到 32K 并配合 dispatch 截断检测。
      maxTokens: m.maxTokens ?? 32768,
      ...(conf.compat ? { compat: conf.compat } : {}),
    })),
    api: openAICompletionsApi(),
  });
  const models = createModels();
  models.setProvider(provider);
  return models;
}

/** "provider/model-id" → { provider, modelId }；不带斜杠时归默认 provider */
export function parseModelRef(ref, defaultProvider = DEFAULT_PROVIDER) {
  const [provider, modelId] = String(ref).includes("/")
    ? String(ref).split("/")
    : [defaultProvider, ref];
  return { provider, modelId };
}

/** Context limits are metadata from the configured provider, with the normal model default as fallback. */
export function contextWindowOf(modelRef) {
  try {
    const { provider, modelId } = typeof modelRef === "string" ? parseModelRef(modelRef) : modelRef;
    const value = providerConnection(provider).models.find((m) => m.id === modelId)?.contextWindow;
    return Number.isFinite(value) && value > 0 ? value : 128000;
  } catch {
    return 128000;
  }
}
