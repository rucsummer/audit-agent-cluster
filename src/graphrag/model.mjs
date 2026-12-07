// 模型层：hub 直调（与 light-summary callTextModel 同构）＋响应缓存＋逐调用台账。
// 为什么：缓存键含 model id＋完整请求内容（prompt 改一个字符即失效，不静默供旧答案）；
// 密钥经 providerConnection 单一读取口只进内存；台账逐调用 usage 落 jsonl 供成本核算。
// 边界：缓存命中不发起网络调用；温度 0 冻结采样（建图确定性前提）；落盘由调用方单写者。
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { providerConnection } from "../models.mjs";
import { sha256, stableStringify } from "./util.mjs";

export const DEFAULT_MODEL = "qwen2.5-32b-instruct"; // p0c 实测主力（28.7 tok/s、数值忠实）；旗舰只做级联升级

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 请求指纹（缓存键）：model＋messages＋maxTokens 全量入键 */
export const requestKey = (model, messages, maxTokens) => sha256(stableStringify({ model, messages, maxTokens }));

export function createModelClient({
  connection, model = DEFAULT_MODEL, cacheDir = null, ledgerPath = null,
  fetchImpl = fetch, timeoutMs = 420_000, retries = 2, temperature = 0, // 8192 出 token @28.7tok/s≈285s，留足余量
} = {}) {
  const conn = connection ?? providerConnection();
  const url = conn.baseUrl.replace(/\/+$/, "") + "/chat/completions";
  if (cacheDir) mkdirSync(cacheDir, { recursive: true });
  const stats = { calls: 0, cached: 0, prompt: 0, completion: 0, ms: 0, errors: 0 };

  const log = (rec) => { if (ledgerPath) appendFileSync(ledgerPath, JSON.stringify(rec) + "\n", "utf-8"); };

  /** messages → {content, usage, ms, finishReason, cached}；缓存命中零网络 */
  async function call(messages, { maxTokens = 8192, stage = "call", tag = "" } = {}) {
    const key = requestKey(model, messages, maxTokens);
    const cachePath = cacheDir ? join(cacheDir, `${key}.json`) : null;
    if (cachePath && existsSync(cachePath)) {
      try {
        const hit = JSON.parse(readFileSync(cachePath, "utf-8"));
        if (hit.model === model) {
          stats.cached++;
          log({ stage, tag, key, cached: true, model, usage: hit.usage, ts: Date.now() });
          return { ...hit, cached: true };
        }
      } catch { /* 损坏条目不静默供旧数据：落到真实调用并重写 */ }
    }
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      const t0 = Date.now();
      try {
        const resp = await fetchImpl(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${conn.apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
        const data = await resp.json();
        const msg = data?.choices?.[0]?.message;
        const content = Array.isArray(msg?.content) ? msg.content.map((c) => c?.text ?? "").join("") : String(msg?.content ?? "");
        if (!content.trim()) throw new Error("模型返回空文本");
        const usage = {
          prompt: data?.usage?.prompt_tokens ?? null,
          completion: data?.usage?.completion_tokens ?? null,
          total: data?.usage?.total_tokens ?? null,
        };
        const rec = { content, usage, model, ms: Date.now() - t0, finishReason: data?.choices?.[0]?.finish_reason ?? null };
        if (cachePath) {
          const tmp = cachePath + ".tmp";
          writeFileSync(tmp, JSON.stringify(rec), "utf-8");
          renameSync(tmp, cachePath);
        }
        stats.calls++; stats.prompt += usage.prompt ?? 0; stats.completion += usage.completion ?? 0; stats.ms += rec.ms;
        log({ stage, tag, key, cached: false, model, usage, ms: rec.ms, finishReason: rec.finishReason, ts: Date.now() });
        return { ...rec, cached: false };
      } catch (e) {
        lastErr = e;
        if (attempt < retries) await sleep(5000 * 2 ** attempt);
      }
    }
    stats.errors++;
    log({ stage, tag, key, error: String(lastErr?.message ?? lastErr), ts: Date.now() });
    throw new Error(`模型调用失败（重试${retries}次）：${lastErr?.message ?? lastErr}`);
  }

  return { call, stats, model };
}

/** 回执 JSON 提取（light-summary 单行约定＋多行/代码围栏容错）。
 *  为什么：hub 模型有时把 JSON 美化成多行或包 ```json 围栏，"最后一行以{起首"会漏；
 *  用字符串感知的括号配平扫描取最后一个顶层 {...} 块，单行/多行/围栏一律可解析。 */
export function parseJsonTail(text) {
  let s = String(text ?? "");
  // 剥代码围栏（```json … ``` 或 ``` … ```）
  s = s.replace(/```(?:json|JSON)?\s*/g, "").replace(/```/g, "");
  // 先试单行约定（最快路径，与 light-summary 同构）
  const line = s.split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{") && l.trim().endsWith("}"));
  if (line) { try { return JSON.parse(line.trim()); } catch { /* 落到配平扫描 */ } }
  // 字符串感知配平扫描：取最后一个顶层对象
  let depth = 0, start = -1, inStr = false, esc = false, last = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === "{") { if (depth === 0) start = i; depth++; }
    else if (c === "}") { depth--; if (depth === 0 && start >= 0) { last = s.slice(start, i + 1); start = -1; } }
  }
  if (last) { try { return JSON.parse(last); } catch { return null; } }
  return null;
}