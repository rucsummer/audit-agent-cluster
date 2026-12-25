// Layer2 残余重提闭环（设计稿《提取质量源头治理＋残余重提》§4，2026-12-04 B5）：
// S3 外部交叉验证发现提取错（内部锚点查不出的残余）→ 缺陷回执（layer=extraction）→
// runner 建重提 job 派资料员 → S3 单元 park（零耗等待）→ 重提 done → checkpoint 断点续跑。
// 映射 Temporal Resumable Activity：bad input 外部修正 → park → corrective Signal → 带修正输入续跑非重头。
// 复用既有：job-ledger（稳定 jobId/operationId/inputVersion/payload）、defect-registry（maxRounds/D04/awaiting-human）、
// defect-triage（isSourceRef 实存闸）、dispatchJob（崩溃重挂/收尸孤儿/完成契约）。本模块只做 Layer2 专属机制：
// 缺陷回执机读闸 / 稳定重提任务键 / 重提派发词 / checkpoint 存取与指纹差 / park 账回放 / 重提率监控。
// 纪律：零项目词（定位与锚点由回执给出，机制不预设文档类型）；闸不减；失败不悄悄重跑（abstain/failed 待人工）。
import { readFileSync, existsSync, mkdirSync, appendFileSync, statSync, openSync, writeSync, fsyncSync, closeSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { isSourceRef } from "./defect-triage.mjs";
import { inputVersion, bumpInputVersion } from "./job-ledger.mjs";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const norm = (p) => String(p).replaceAll("\\", "/").replace(/^\.\//, "");

export const REREAD_JOB_PREFIX = "flow2-s3:reread:";
export const MAX_REREAD_ROUNDS = 3; // 与 defect-registry maxRounds 默认同口径：重提有界，达上限待人工
export const REREAD_RATE_THRESHOLD = 0.05; // 重提率报警阈值（Layer2 频繁触发＝Layer1 源头没兜住，修源头归人）
export const PARKS_FILE = "flow2-s3-parks.jsonl";
const CHECKPOINT_DIR = "flow2-s3-checkpoints";

/** 提取件版本账键（job-ledger versions）：修好才 bump，跨 resume 稳定——重提任务键的 parse_version 来源。 */
export const extractVersionKey = (sourceFile) => `extract:${norm(sourceFile)}`;

/** 缺陷回执机读闸（fail-closed）：source_file 实存（defect-triage 同口径，不越项目根、不指底稿）、
 *  page/table 至少一个定位、defect/expected/evidence 必填。spans 坐标可选（进 payload 不进任务键）。 */
export function validateExtractionDefect(projectRoot, item) {
  if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, reason: "缺陷回执项不是对象" };
  const sf = item.source_file ?? item.sourceRef;
  if (typeof sf !== "string" || !sf.trim()) return { ok: false, reason: "缺 source_file（源件项目内相对路径）" };
  if (!isSourceRef(projectRoot, sf)) return { ok: false, reason: `source_file 不是实存源件/提取件相对路径（不越项目根、不指底稿/交付件）：${sf}` };
  const pageOk = Number.isInteger(item.page) && item.page >= 1;
  const tableOk = typeof item.table === "string" && item.table.trim();
  if (!pageOk && !tableOk) return { ok: false, reason: `缺定位（${sf}）：page（正整数）/table（表名）至少给一个` };
  if (item.page !== undefined && !pageOk) return { ok: false, reason: `page 非法（${sf}）：${JSON.stringify(item.page)}（须正整数页码）` };
  if (!String(item.defect ?? "").trim()) return { ok: false, reason: `缺 defect（${sf}）：错在哪（白描）` };
  if (!String(item.expected ?? "").trim()) return { ok: false, reason: `缺 expected（${sf}）：应该是什么（外部锚点依据）` };
  const ev = item.evidence;
  if (!(typeof ev === "string" ? ev.trim() : Array.isArray(ev) && ev.length)) return { ok: false, reason: `缺 evidence（${sf}）：外部交叉证据（文件＋定位）` };
  if (item.spans !== undefined && !Array.isArray(item.spans)) return { ok: false, reason: `spans 须为坐标数组（${sf}）` };
  return { ok: true };
}

/** 稳定重提任务键＝hash(source_file＋page:table 定位集＋parse_version＋round)，不含易变内容
 *  （spans 坐标/缺陷叙述/外部证据文本只进 payload）——避开 engineNote 漂移孤儿双派 bug（gap①同族）。
 *  逻辑族前缀含源件 slug：orphanFamilyOf 收尸只波及同源件旧轮，不误伤别源件重提。 */
export function rereadJobIdOf({ sourceFile, items, parseVersion, round }) {
  const sf = norm(sourceFile);
  const loci = [...new Set((items ?? []).map((i) => `${Number.isInteger(i.page) ? i.page : ""}:${String(i.table ?? "").trim()}`))].sort();
  const key = sha(`${sf}|${loci.join(",")}|${parseVersion ?? "0"}|${round ?? 1}`).slice(0, 12);
  const slug = `${(sf.split("/").pop() ?? sf).replace(/[^\w.-]+/g, "_").slice(0, 40)}-${sha(sf).slice(0, 8)}`; // 全路径短哈希防中文清洗后同名碰撞（收尸族须每源件唯一）
  return `${REREAD_JOB_PREFIX}${slug}:${key}`;
}

/** 重提派发词（资料员 reread action，批粒度：一次重提一份源件全部坏表）。
 *  复用 Layer1 解析层能力（确定性锚点校验＋VL 重提有界环＋abstain），不自行实现提取逻辑；
 *  原子写＋manifest inputVersion 登记＋校验回执 sidecar 由解析层内建，此处契约要求并机验回执。 */
export function buildRereadSpec(projectRoot, { sourceFile, items, parseVersion, round, jobId }) {
  const sf = norm(sourceFile);
  const lines = [
    `你是文档提取角色（doc-extractor）。当前任务：残余重提（action=reread）——核查执行经外部交叉验证发现提取件与源件不符（内部一致性锚点查不出的残余缺陷），按下列定位精确重提并 durable 落盘。`,
    `项目根即本会话工作目录，读写限项目根内；源件只读，不得修改源件。`,
    `重提对象（批粒度：同一源件的全部坏表一次处理，不按格拆任务）：`,
    `- 源件：${sf}`,
    `- 当前解析版本：${parseVersion ?? "0"}；本轮＝第 ${round ?? 1} 轮残余重提（有界 ≤${MAX_REREAD_ROUNDS} 轮，达上限转人工）。`,
    `缺陷定位清单：`,
    ...items.map((i, n) => `  ${n + 1}. 页 ${i.page ?? "?"}／表 ${i.table ?? "?"}${Array.isArray(i.spans) && i.spans.length ? `／spans ${JSON.stringify(i.spans)}` : ""}：缺陷「${String(i.defect)}」；应为「${String(i.expected)}」；外部证据：${typeof i.evidence === "string" ? i.evidence : JSON.stringify(i.evidence)}`),
    `要求：`,
    `1. 按你的契约「批量提取（pipeline CLI，唯一通道）」调用解析层重提该源件——质量闸默认开（确定性内部锚点校验→VL 高dpi/旋转重提有界环→仍挂 abstain）；坏表可用 --anchor-plan 指定锚点族；已修好件需强制重解析用 --reparse-repaired。不自行实现提取逻辑，AUDIT_API_KEY 只从环境变量读。`,
    `2. 对缺陷定位的页/表/spans 重提后必须再过同一确定性校验（独立第二方，不是自评「我对不对」）；修不好的字段如实 abstain（标 low_confidence），禁编值、禁落垃圾冒充干净。`,
    `3. 原子写提取件（tmp→flush→replace）；manifest 登记 inputVersion bump（re-extracted 标记，解析层内建，resume 认它不覆盖）；校验回执（锚点结果/重提轮次/abstain 项）落 sidecar 可追溯。`,
    `4. 有界轮次内仍挂 → abstain：verified 给 false 并列 abstained，转人工补录，不硬凑。`,
    `回执最后一行 JSON：`,
    `{"segment":"extraction-reread","sourceRef":"${sf}","reextracted":[{"file":"修好提取件项目内相对路径","page":页码,"table":"表名"}],"verified":true,"abstained":[],"receiptFile":"校验回执sidecar相对路径","done":true}`,
  ];
  return { jobId, agent: "doc-extractor", action: "reread", input: lines.join("\n"), inputKey: extractVersionKey(sf), inputVersion: Number(parseVersion ?? 0) };
}

/** 零修复但完整留痕的明确 abstain，单元可转待办。校验 sidecar 与原回执同源、同定位；
 *  不授予任何成功、版本更新或缺陷关闭权限。其他坏回执继续由原机读闸拒收。 */
function recordedRereadAbstention(projectRoot, ans, sourceFile) {
  if (ans.segment !== "extraction-reread" || ans.verified !== false || !Array.isArray(ans.reextracted) || ans.reextracted.length ||
      typeof sourceFile !== "string" || typeof ans.sourceRef !== "string" || norm(ans.sourceRef) !== norm(sourceFile) ||
      !isSourceRef(projectRoot, ans.receiptFile) || !Array.isArray(ans.abstained) || !ans.abstained.length) return false;
  const validItem = item => item && typeof item === "object" && !Array.isArray(item) &&
    typeof item.file === "string" && isSourceRef(projectRoot, item.file) &&
    ((Number.isInteger(item.page) && item.page >= 1) || (typeof item.table === "string" && item.table.trim())) &&
    typeof item.reason === "string" && item.reason.trim();
  if (!ans.abstained.every(validItem)) return false;
  let sidecar;
  try { sidecar = JSON.parse(readFileSync(join(projectRoot, ans.receiptFile), "utf-8")); } catch { return false; }
  if (sidecar?.segment !== "extraction-reread" || sidecar.verified !== false || !Array.isArray(sidecar.reextracted) || sidecar.reextracted.length ||
      typeof sidecar.sourceRef !== "string" || norm(sidecar.sourceRef) !== norm(sourceFile) ||
      !Array.isArray(sidecar.abstained) || sidecar.abstained.length !== ans.abstained.length || !sidecar.abstained.every(validItem)) return false;
  const location = item => JSON.stringify([norm(item.file), item.page ?? null, item.table ?? null, item.field ?? null]);
  const expected = ans.abstained.map(location).sort();
  const observed = sidecar.abstained.map(location).sort();
  return expected.every((loc, i) => loc === observed[i]);
}

/** 重提回执机读闸（fail-closed）：done:true＋reextracted 逐件实存非空＋verified:true（abstain＝未修好，待人工不冒充成功）。 */
export function validateRereadReceipt(projectRoot, ans, { sourceFile } = {}) {
  if (!ans || typeof ans !== "object" || Array.isArray(ans)) return { ok: false, reason: "重提回执不是对象（JSON 损坏或缺失）" };
  if (ans.done !== true) return { ok: false, reason: `重提回执缺 done:true（${ans.reason ?? "未完成"}）` };
  if (sourceFile && ans.sourceRef !== undefined && norm(ans.sourceRef) !== norm(sourceFile)) return { ok: false, reason: `重提回执 sourceRef 失配：声明 ${ans.sourceRef} ≠ 任务源件 ${sourceFile}` };
  const rx = ans.reextracted;
  // 有定位、原因和同源未修复校验回执的明确 abstain，仍属未决。
  if (recordedRereadAbstention(projectRoot, ans, sourceFile)) {
    return { ok: false, recordedAbstain: true, reason: `残余重提未修复（abstained ${ans.abstained.length} 项，校验回执 ${ans.receiptFile}）——待人工或提取层处理` };
  }
  if (!Array.isArray(rx) || !rx.length) return { ok: false, reason: "重提回执缺 reextracted（修好提取件清单）——没有产物不算修好" };
  for (const r of rx) {
    const f = typeof r === "string" ? r : r?.file;
    if (!isSourceRef(projectRoot, f)) return { ok: false, reason: `reextracted 文件不是实存提取件相对路径：${f}` };
    try { if (!statSync(join(projectRoot, f)).size) return { ok: false, reason: `reextracted 文件为空：${f}` }; }
    catch { return { ok: false, reason: `reextracted 文件不可读：${f}` }; }
  }
  if (ans.receiptFile !== undefined && !isSourceRef(projectRoot, ans.receiptFile)) return { ok: false, reason: `校验回执 sidecar 不在盘：${ans.receiptFile}` };
  if (ans.verified !== true || (Array.isArray(ans.abstained) && ans.abstained.length)) {
    return { ok: false, abstain: true, reason: `重提未全修好（verified=${ans.verified}${ans.abstained?.length ? `，abstained ${ans.abstained.length} 项` : ""}）——abstain 待人工补录，不静默当成功` };
  }
  return { ok: true };
}

/** 修好登记：提取件版本账 bump（单调 +1，operationId 幂等由调用方给 jobId 派生）。返回新版本号。 */
export function bumpExtractVersion(runDir, sourceFile, { operationId, now } = {}) {
  const key = extractVersionKey(sourceFile);
  const next = Number(inputVersion(runDir, key) ?? 0) + 1;
  bumpInputVersion(runDir, key, next, { operationId, now });
  return next;
}

// ── checkpoint：park 前存核查进度/已得结论/数据指纹；重派时读回续跑（不重头），指纹变只重读受影响部分 ──
const checkpointPath = (runDir, unitId) => join(runDir, CHECKPOINT_DIR, `${String(unitId).replace(/[^\w.-]+/g, "_")}.json`);

function writeFileAtomic(abs, content) {
  const tmp = `${abs}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try { writeSync(fd, content, "utf-8"); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, abs);
}

export function saveCheckpoint(runDir, unitId, data) {
  mkdirSync(join(runDir, CHECKPOINT_DIR), { recursive: true });
  const rec = { ...data, unitId, savedAt: new Date().toISOString() };
  writeFileAtomic(checkpointPath(runDir, unitId), JSON.stringify(rec, null, 1));
  return { ok: true, checkpointRef: checkpointPath(runDir, unitId), checkpoint: rec };
}

export function loadCheckpoint(runDir, unitId) {
  const p = checkpointPath(runDir, unitId);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return null; } // 坏件按无 checkpoint（如实从头，不伪造断点）
}

/** 指纹差：checkpoint.dataFp 里各文件当前 hash vs 存档 hash → 变化/缺失清单（只重读这些）。 */
export function checkpointStaleFiles(projectRoot, checkpoint) {
  const out = [];
  for (const [rel, old] of Object.entries(checkpoint?.dataFp ?? {})) {
    let now = null;
    try { now = sha(readFileSync(join(projectRoot, rel))).slice(0, 12); } catch { /* 缺失如实标 */ }
    if (now !== old) out.push({ rel, was: old, now });
  }
  return out;
}

/** 断点续跑派发注记（进 prompt → 任务指纹变 → 新号真续跑；已入账结论由登记层同 checkId 复用）。 */
export function continuationNote(checkpoint, { stale = [], repaired = [], round } = {}) {
  return [
    `【断点续跑·残余重提第 ${round ?? checkpoint?.round ?? 1} 轮完成】本单元此前因提取残余缺陷 park 等待资料员重提，现重提已完成——从断点继续核查，不重头。`,
    `上次断点进度：${String(checkpoint?.progress ?? "（未登记）")}`,
    ...(checkpoint?.conclusions?.length ? [`已得结论要点：${checkpoint.conclusions.map((c) => String(c)).join("；")}`] : []),
    `已入账的同 checkId 结论由编排器原样复用——不要重核已登记项；本次回执给新完成的 checks（本单元全覆盖须完成，零新发现也要 refuted/insufficient 留痕成条）。`,
    ...(repaired.length ? [`已修好源件与新提取件（按新件核对）：${repaired.map((r) => `${r.sourceFile} → ${(r.files ?? []).map((f) => `${f.file}${f.hash ? `（hash ${f.hash}）` : ""}`).join("、") || "（见主清单回执）"}`).join("；")}`] : []),
    ...(stale.length ? [`数据指纹已变文件（只重读这些；未变文件不重读）：${stale.map((s) => `${s.rel}${s.now ? `（新 hash ${s.now}）` : "（现缺失）"}`).join("；")}`] : [`数据指纹未变文件不重读。`]),
    `基于新提取件按外部锚点复核此前缺陷项；仍发现提取错再回 blockedOnExtraction（重提有界 ≤${MAX_REREAD_ROUNDS} 轮，达上限转人工，不重复投递同一缺陷凑轮次）。`,
  ].join("\n");
}

// ── park 账（append-only JSONL，重放同 job-ledger 口径）：park→release（redispatch/await-human/covered）──
export function appendPark(runDir, rec) {
  mkdirSync(runDir, { recursive: true });
  appendFileSync(join(runDir, PARKS_FILE), JSON.stringify({ op: "park", at: new Date().toISOString(), ...rec }) + "\n", "utf-8");
}
export function appendParkRelease(runDir, unitId, { via, jobId, note } = {}) {
  appendFileSync(join(runDir, PARKS_FILE), JSON.stringify({ op: "release", unitId, via, jobId: jobId ?? null, note: note ?? null, at: new Date().toISOString() }) + "\n", "utf-8");
}
/** 回放：active＝末条 park 未被 release 的单元；counts＝各单元累计 park 轮次（重提有界与重提率的 durable 依据）。 */
export function readParks(runDir) {
  const active = new Map();
  const counts = new Map();
  const p = join(runDir, PARKS_FILE);
  if (!existsSync(p)) return { active, counts };
  for (const line of readFileSync(p, "utf-8").split(/\r?\n/).filter(Boolean)) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; } // 坏尾行按未消费
    if (rec?.op === "park" && rec.unitId) {
      active.set(rec.unitId, rec);
      counts.set(rec.unitId, (counts.get(rec.unitId) ?? 0) + 1);
    } else if (rec?.op === "release" && rec.unitId) {
      active.delete(rec.unitId);
    }
  }
  return { active, counts };
}

/** 重提率监控（advisory 报警，不停线）：park 过的单元数 / 执行单元总数；超阈值＝Layer1 源头没兜住，
 *  回去修源头（设计稿 §4.5），不是加下游编排。全量落 json 供人核对。 */
export function rereadRateStats(runDir, { unitIds = [], threshold = REREAD_RATE_THRESHOLD } = {}) {
  const { counts } = readParks(runDir);
  const inScope = new Set(unitIds);
  const parked = [...counts.keys()].filter((id) => inScope.has(id));
  const total = unitIds.length;
  const rate = total ? parked.length / total : 0;
  return {
    unitsTotal: total, unitsParked: parked.length, rate: Number(rate.toFixed(4)), threshold,
    alarm: total > 0 && rate > threshold,
    roundsTotal: [...counts.entries()].filter(([id]) => inScope.has(id)).reduce((s, [, n]) => s + n, 0),
    parkedUnits: parked.sort(),
  };
}