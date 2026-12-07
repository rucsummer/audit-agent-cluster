// 抽取层：逐 TextUnit 实体/关系抽取（gleaning 循环忠实于官方 _process_document）。
// 为什么：抽取占建图成本 ~75%——gleaning 默认0、表格密集窗定点1、禁2（p0c 实测 g2 零新增纯浪费）；
// 逐单元持久化缓存 {unit_id: 抽取结果}＝图的事实源（图＝缓存的函数，dirty 重算不做减法补丁）。
// 边界：缓存键含配置指纹（模板/类型表/模型/gleaning/maxTokens），配置变即失效；junk 窗不抽取。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { sha256, runPool } from "./util.mjs";
import { EXTRACT_PROMPT, CONTINUE_PROMPT, LOOP_PROMPT, ENTITY_TYPES } from "./prompts.mjs";

export const extractConfigFp = ({ model, gleaning, maxTokens, entityTypes = ENTITY_TYPES }) =>
  sha256(JSON.stringify({ template: EXTRACT_PROMPT, cont: CONTINUE_PROMPT, loop: LOOP_PROMPT, entityTypes, model, gleaning, maxTokens })).slice(0, 16);

const cleanStr = (s) => String(s ?? "").trim().replace(/^"+|"+$/g, "").trim();

/** 解析抽取输出（借官方 _process_result 逻辑；中文名不 upper） */
export function parseRecords(text, sourceId) {
  const entities = [], relationships = [], bad = [];
  const pushRec = (rec) => {
    const at = rec.split("<|>");
    if (at[0] === '"entity"' && at.length >= 4) {
      entities.push({ title: cleanStr(at[1]), type: cleanStr(at[2]), description: cleanStr(at[3]), source_id: sourceId });
    } else if (at[0] === '"relationship"' && at.length >= 5) {
      const w = parseFloat(at[at.length - 1]);
      relationships.push({ source: cleanStr(at[1]), target: cleanStr(at[2]), description: cleanStr(at[3]), weight: Number.isFinite(w) ? w : 1.0, source_id: sourceId });
    } else if (rec) bad.push(rec.slice(0, 120));
  };
  // 先按 COMPLETE 切（gleaning 多轮拼接处无 ## 分隔），再按 ## 切记录
  for (const seg of String(text).split("<|COMPLETE|>")) {
    for (const raw of seg.split("##")) {
      const rec = raw.trim().replace(/^\(+/, "").replace(/\)+$/, "").trim();
      if (rec) pushRec(rec);
    }
  }
  return { entities, relationships, bad };
}

/** gleaning 策略：默认0；表格密集窗定点1；上限1（禁2——p0c LOOP 全 N 实证） */
export const gleaningFor = (occ, base = 0) => Math.min(1, Math.max(base, occ?.table?.dense ? 1 : 0));

/**
 * 抽取一个单元（含 gleaning 循环）。client＝model.mjs createModelClient。
 * 截断（finish_reason=length）升一档 maxTokens 重跑一次；仍截断如实标记。
 */
export async function extractUnit(unitId, text, client, { gleaning = 0, maxTokens = 8192, entityTypes = ENTITY_TYPES } = {}) {
  const rounds = Math.min(1, Math.max(0, gleaning));
  const first = EXTRACT_PROMPT.replace("{entity_types}", () => entityTypes.join(",")).replace("{input_text}", () => text);
  const run = async (mt) => {
    const messages = [{ role: "user", content: first }];
    const calls = [];
    let r = await client.call(messages, { maxTokens: mt, stage: "extract", tag: unitId });
    calls.push({ stage: "extract", usage: r.usage, ms: r.ms, finishReason: r.finishReason, cached: r.cached });
    let results = r.content;
    let truncated = r.finishReason === "length";
    messages.push({ role: "assistant", content: r.content });
    for (let i = 0; i < rounds && !truncated; i++) {
      messages.push({ role: "user", content: CONTINUE_PROMPT });
      r = await client.call(messages, { maxTokens: mt, stage: `continue${i + 1}`, tag: unitId });
      calls.push({ stage: `continue${i + 1}`, usage: r.usage, ms: r.ms, finishReason: r.finishReason, cached: r.cached });
      results += r.content;
      truncated = truncated || r.finishReason === "length";
      messages.push({ role: "assistant", content: r.content });
      if (i < rounds - 1) {
        messages.push({ role: "user", content: LOOP_PROMPT });
        r = await client.call(messages, { maxTokens: 8, stage: `loop${i + 1}`, tag: unitId });
        calls.push({ stage: `loop${i + 1}`, usage: r.usage, ms: r.ms, finishReason: r.finishReason, cached: r.cached });
        messages.push({ role: "assistant", content: r.content });
        if (!r.content.trim().startsWith("Y")) break;
      }
    }
    return { results, calls, truncated };
  };
  let out = await run(maxTokens);
  if (out.truncated && maxTokens < 16384) out = await run(16384);
  const parsed = parseRecords(out.results, unitId);
  return { unit_id: unitId, ...parsed, calls: out.calls, truncated: out.truncated, raw: out.results };
}

/** 逐单元缓存路径：.cache/units/<unit_id>/<config_fp>.json */
export const unitCachePath = (cacheRoot, unitId, configFp) => join(cacheRoot, "units", unitId, `${configFp}.json`);

export function readUnitCache(cacheRoot, unitId, configFp) {
  const p = unitCachePath(cacheRoot, unitId, configFp);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return null; } // 损坏条目视为 miss，重抽重写
}

export function writeUnitCache(cacheRoot, unitId, configFp, payload) {
  const p = unitCachePath(cacheRoot, unitId, configFp);
  mkdirSync(join(cacheRoot, "units", unitId), { recursive: true });
  const tmp = p + ".tmp";
  writeFileSync(tmp, JSON.stringify(payload), "utf-8");
  renameSync(tmp, p);
}

/**
 * 批量抽取（断点续跑）：units＝[{id, text, occ}]；junk 窗跳过留痕。
 * 返回 {results:Map(id→抽取结果), skipped:[{id,reason}], errors, stats}
 */
export async function extractAll(units, client, cacheRoot, { concurrency = 4, gleaning = 0, maxTokens = 8192, entityTypes = ENTITY_TYPES, onProgress } = {}) {
  const configFp = extractConfigFp({ model: client.model, gleaning, maxTokens, entityTypes });
  const results = new Map();
  const freshIds = new Set(); // 本次真实抽取（缓存 miss）的单元——增量 dirty 实体判定用
  const skipped = [], errors = [];
  let done = 0;
  const jobs = units.map((u) => async () => {
    if (u.occ?.quality?.grade === "junk") {
      skipped.push({ id: u.id, reason: `窗级质量闸 junk（${u.occ.quality.basis} mean=${u.occ.quality.mean_score} low_frac=${u.occ.quality.low_frac}）` });
      return;
    }
    const rounds = gleaningFor(u.occ, gleaning);
    const hit = readUnitCache(cacheRoot, u.id, extractConfigFp({ model: client.model, gleaning: rounds, maxTokens, entityTypes }));
    if (hit) { results.set(u.id, hit); }
    else {
      freshIds.add(u.id);
      try {
        const res = await extractUnit(u.id, u.text, client, { gleaning: rounds, maxTokens, entityTypes });
        const payload = { unit_id: u.id, entities: res.entities, relationships: res.relationships, bad: res.bad, calls: res.calls, truncated: res.truncated, gleaning: rounds };
        writeUnitCache(cacheRoot, u.id, extractConfigFp({ model: client.model, gleaning: rounds, maxTokens, entityTypes }), payload);
        results.set(u.id, payload);
      } catch (e) {
        errors.push({ id: u.id, error: String(e.message ?? e) });
      }
    }
    done++;
    if (onProgress && done % 10 === 0) onProgress(done, units.length);
  });
  const pool = await runPool(jobs, concurrency, (e) => errors.push({ error: String(e.message ?? e) }));
  return { results, freshIds, skipped, errors: errors.length ? errors : pool.errors.map((e) => ({ error: String(e.message ?? e) })), configFp };
}