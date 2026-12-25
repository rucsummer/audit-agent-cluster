// 资料主清单：全项目唯一资料业务台账（1.0.0 P2 flow-v2 引入，方案 §4.1"全项目只有一个资料主记录"）
// 为什么是独立文件台账而不是 job 账：资料状态（读没读、分析没分析）是业务事实，运行权威
// （jobs.jsonl）只管执行态——两权威分离（方案 §8），J05 的"可回溯到实际阅读"靠 receipt 引用对账。
// 不变式：状态机 拟索取→已索取→已到位→已读→已分析 单向；守卫违规一律返回 {ok:false,reason} 不抛；
// 外发视图与内部视图由同一记录函数派生，不手工维护两份权威（视图零版本漂移）。
// 边界：本模块不做跨文件事务——与运行库的对账由调用方按 receipt.jobId 核；单写者假设
// （主会话串行调度）下 tmp+rename 只防崩溃半写，不防并发写。
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { canonicalJSON } from "./artifact-snapshot.mjs";

export const MATERIAL_STATUS = ["拟索取", "已索取", "已到位", "已读", "已分析"];
export const LEDGER_DIR = "资料清单";
export const GAP_QUEUE_DIR = "资料清单";
export const LEDGER_FILE = "主清单.json"; // 唯一主记录；外发/内部视图是派生品不落盘

const ledgerPath = (projectRoot) => join(projectRoot, LEDGER_DIR, LEDGER_FILE);

const nowIso = (now) => new Date(now ?? Date.now()).toISOString();

function load(projectRoot) {
  const p = ledgerPath(projectRoot);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf-8")); }
  catch { return null; } // 坏文件按无台账处理：争用期崩溃残留，init/demand 重建（version 从 1 重计）
}

function mustLoad(projectRoot) {
  const rec = load(projectRoot);
  if (!rec) throw new Error(`资料主清单不存在：${ledgerPath(projectRoot)}（先 init 或 demand 自动建册）`);
  return rec;
}

// Windows共享读锁会短暂拒绝覆盖式rename；有界等锁，不删旧件、不转非原子写。
function replaceLedgerFile(tmp, target) {
  let pause;
  for (let attempt = 0; ; attempt++) {
    try { return renameSync(tmp, target); }
    catch (e) {
      if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(e.code) || attempt >= 20) throw e;
      Atomics.wait(pause ??= new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

// 每次变更整文件 version+1 并追加 {op,at} 审计行——追加需求与状态流转都留痕，version 单调
function save(projectRoot, rec, op, itemId, now) {
  rec.version = (rec.version ?? 0) + 1;
  rec.history = [...(rec.history ?? []), { op, at: nowIso(now), ...(itemId ? { itemId } : {}) }];
  mkdirSync(join(projectRoot, LEDGER_DIR), { recursive: true });
  const tmp = ledgerPath(projectRoot) + `.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(rec, null, 2), "utf-8");
  replaceLedgerFile(tmp, ledgerPath(projectRoot));
  return rec;
}

const findItem = (rec, itemId) => rec.items.find((i) => i.itemId === itemId) ?? null;

/** 建册（幂等：已存在直接返回现册） */
export function init(projectRoot, { now } = {}) {
  const cur = load(projectRoot);
  if (cur) return { ok: true, record: cur, reused: true };
  const rec = { version: 0, nextSeq: 1, items: [], history: [] };
  save(projectRoot, rec, "init", null, now);
  return { ok: true, record: rec, reused: false };
}

/** 缺口→规范需求提炼（2026-11-08 用户拍板）：禁止把回执原文截字进 name（S3/S5 曾把机器话原文截 60 字进资料名称列）。
 *  入参 gap 可为结构化对象 {资料名,类型,期间,缺什么,找谁要}（agent 回执新格式）或文本（兜底清理）；
 *  产出 {name, 类型, 期间, note}：name=规范资料名（带期间口径、≥6 字），note=缺口上下文+涉及程序。 */
export function gapToMaterial(gap, { programId, checkId, source, default类型 = "", default期间 = "" } = {}) {
  const srcTag = source ?? "核查缺口";
  if (gap && typeof gap === "object") {
    const nm = String(gap.资料名 ?? gap.name ?? "").trim();
    const 类型 = String(gap.类型 ?? default类型 ?? "").trim();
    const 期间 = String(gap.期间 ?? default期间 ?? "").trim();
    const detail = String(gap.缺什么 ?? gap.detail ?? "").trim();
    const who = String(gap.找谁要 ?? "").trim();
    if (nm) {
      const name = 期间 && !nm.includes(期间) ? `${nm}（${期间}）` : nm;
      const note = [detail, who ? `找谁要：${who}` : "", `${programId ?? ""}${checkId ?? ""}`.replace(/^-|-$/g, "")].filter(Boolean).join("、"); // 人读件禁全角竖线（同 DR-7597C9D6：缺口备注进人读表）
      return { name, 类型, 期间, note };
    }
  }
  // 文本兜底：剥离程序号/机器话前缀（G-Pxx-XX、Px-Cx、PyMuPDF、渲染核验权等），提取首段为资料名候选
  let text = String(gap ?? "").trim();
  text = text.replace(/^[①②③④⑤⑥⑦⑧⑨⑩\s]*[GM]-?P?\d+[-—][A-Z]?\d+[:：]?\s*/, ""); // 剥 G-P01-01 类编号前缀
  text = text.replace(/^(原件|缺|缺口[:：]?|需父会话裁定[:：]?)/, "").trim();
  const firstSeg = text.split(/[。；;①②③]/).map((x) => x.trim()).find((x) => x.length >= 4) ?? text;
  let name = firstSeg.slice(0, 40).replace(/[，,。；;：:（(].*$/, "").trim(); // 取到首个标点
  if (name.length < 6) name = `${srcTag}：${name || firstSeg.slice(0, 20)}`; // 太短兜不住查重，带来源前缀
  if (default期间 && !name.includes(default期间)) name = `${name}（${default期间}）`;
  const note = `${programId ?? ""}${checkId ? "/" + checkId : ""}｜${String(gap ?? "").slice(0, 200)}`;
  return { name, 类型: default类型, 期间: default期间, note };
}

/** 待登记需求队列（2026-11-08 用户拍板 B 方案）：三处缺口（S3/S5）不直接 demand，先登记队列，
 *  scribe 消费（语义查重→规范名→剔除→demand 落账）。队列 append-only jsonl，允许积压（不堵主线）。 */
export const GAP_QUEUE_FILE = "资料待登记队列.jsonl";
const gapQueuePath = (projectRoot) => join(projectRoot, GAP_QUEUE_DIR, GAP_QUEUE_FILE);

/** 登记待登记需求（三处缺口收口）：原始缺口+来源程序/检查号+登记来源+时间。 */
const gapIdentity = ({ gap, programId, checkId, source }) => canonicalJSON({
  gap: gap ?? null, programId: programId ?? null, checkId: checkId ?? null, source: source ?? "核查缺口",
});
export function enqueueGap(projectRoot, { gap, programId, checkId, source, agent }, { now } = {}) {
  mkdirSync(join(projectRoot, GAP_QUEUE_DIR), { recursive: true });
  const identity = gapIdentity({ gap, programId, checkId, source });
  // 内容与来源决定需求身份，时间不决定；兼容已存在的旧时间盐编号，不重编历史号。
  const prior = readGapQueue(projectRoot).find((q) => gapIdentity(q) === identity);
  if (prior) return { ok: true, gapId: prior.gapId, reused: true };
  const entry = {
    gapId: `GAP-${createHash("sha256").update(identity).digest("hex").slice(0, 10).toUpperCase()}`,
    gap, programId: programId ?? null, checkId: checkId ?? null,
    source: source ?? "核查缺口", agent: agent ?? null,
    at: nowIso(now), status: "待处理",
  };
  appendFileSync(gapQueuePath(projectRoot), JSON.stringify(entry) + "\n", "utf-8");
  return { ok: true, gapId: entry.gapId };
}

/** 读待登记队列（scribe 消费用）。status 过滤：待处理/已处理/全部。 */
export function readGapQueue(projectRoot, { status } = {}) {
  const p = gapQueuePath(projectRoot);
  if (!existsSync(p)) return [];
  const byId = new Map(); // 重放：条目 + processed 事件合成最新状态
  for (const line of readFileSync(p, "utf-8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e.op === "processed") { const cur = byId.get(e.gapId); if (cur) { cur.status = "已处理"; cur.processResult = e.result; cur.processedAt = e.at; if (Array.isArray(e.itemIds)) cur.itemIds = e.itemIds; } }
      else if (e.gapId) byId.set(e.gapId, e);
    } catch { /* 坏行跳过 */ }
  }
  const out = [...byId.values()];
  return status ? out.filter((e) => e.status === status) : out;
}

/** 标记队列条目已处理（scribe 落账后）。 */
export function markGapProcessed(projectRoot, gapId, { result, itemIds, now } = {}) {
  const cur = readGapQueue(projectRoot).find((q) => q.gapId === gapId);
  if (!cur) return { ok: false, reason: `未知缺口 ${gapId}` };
  let bindings = cur.itemIds;
  if (itemIds !== undefined) {
    if (!Array.isArray(itemIds) || itemIds.some((id) => typeof id !== "string" || !id.trim()))
      return { ok: false, reason: "itemIds 须为资料主清单条目号数组" };
    bindings = [...new Set(itemIds)];
    const items = load(projectRoot)?.items ?? [];
    if (bindings.some((id) => !items.some((it) => it.itemId === id && !it.retired)))
      return { ok: false, reason: "缺口关联了不存在或已退役的资料条目" };
  }
  const text = result ?? "";
  if (cur.status === "已处理" && cur.processResult === text && canonicalJSON(cur.itemIds) === canonicalJSON(bindings))
    return { ok: true, reused: true };
  // 只登记需求与资料号的关联，不改变到位、实读、核实或批准状态。
  appendFileSync(gapQueuePath(projectRoot), JSON.stringify({ gapId, op: "processed", result: text,
    ...(bindings !== undefined ? { itemIds: bindings } : {}), at: nowIso(now) }) + "\n", "utf-8");
  return { ok: true };
}

// 审计组自有工作文档不向被审计单位索取；业务系统数据字典等不能仅凭文书名排除。
export const AUDIENCE = { AUDITEE: "被审计单位", PROCUREMENT: "采购方", INTERNAL: "审计内部", COORDINATION: "沟通协调", OTHER: "其他" };
const INTERNAL_DOC_RE = /(?:(?:审计团队|审计组|审计小组)(?:的|内部|自用|工作)?(?:任务书|任务包|复核表|复核与标准确认|数据字典|工作底稿|实施方案)|审计(?:业务逻辑|工作底稿|实施方案|任务书|复核表|复核与标准确认|数据字典))/;
// 联络与安排不是资料；访谈提纲/记录等文书仍属资料。
const COORDINATION_RE = /(对接人|联络人|联系方式|访谈安排|访谈计划|访谈日程)/;
/** 判定资料受众：审计内部工作文档→审计内部；采购方留存→采购方；其余默认被审计单位。可被 item.audience 显式覆盖。 */
export function classifyAudience(name, note = "") {
  const text = `${name ?? ""} ${note ?? ""}`;
  if (INTERNAL_DOC_RE.test(String(name ?? ""))) return AUDIENCE.INTERNAL;
  if (COORDINATION_RE.test(String(name ?? ""))) return AUDIENCE.COORDINATION;
  if (/(采购方留存|采购方统一归集|发包方留存|采购主体留存)/.test(text)) return AUDIENCE.PROCUREMENT;
  return AUDIENCE.AUDITEE;
}

// 规范键仅是结构匹配候选；年份、期间、主体与未知括号内容都是身份，不能当装饰删除。
const MATERIAL_SYNONYMS = [
  [/社会保险/g, "社保"],
  [/个人参保证明/g, "社保证明"],
  [/参保证明/g, "社保证明"],
  [/PO单/gi, "采购订单"],
];
const QUANTITY_NOTE = /^\s*(?:共计|合计|共|计|数量[:：]?)?\s*\d+\s*(?:份|页|个|张|册|件)\s*$/;
const isPathName = (name) => /[\\/]/.test(String(name ?? ""));
export function canonicalMaterialKey(name) {
  const parts = String(name ?? "").replace(/\\/g, "/").split("/");
  let s = parts.pop().replace(/\.(pdf|xlsx?|xlsm|docx?|csv|jsonl?|md|txt|png|jpe?g|zip)$/i, "");
  s = s.replace(/[（(]([^）)]*)[）)]/g, (whole, content) => QUANTITY_NOTE.test(content) ? "" : whole);
  s = s.replace(/\d+\s*(份|页|个|张|册|件)(?=$|[（(])/g, "");
  // 明确结算单的附带订单注记兼容既有登记；独立采购订单绝不改成结算单。
  s = s.replace(/^(采购)?结算单[（(]含(?:采购订单|PO单)[）)]$/i, "结算单");
  for (const [re, to] of MATERIAL_SYNONYMS) s = s.replace(re, to);
  // 日期、金额与编号的数字间分隔不是装饰：2023-1-12 不能拼成与 2023-11-2 相同的键。
  s = s.replace(/(\d)\s*([.\-－—/:_])\s*(?=\d)/g, "$1$2");
  s = s.replace(/[《》〈〉<>「」『』\s　·、，,。．.；;：:！!？?－—\-_/]/g,
    (ch, index, text) => /\d/.test(text[index - 1] ?? "") && /\d/.test(text[index + 1] ?? "") ? ch : "").toLowerCase();
  s = s.replace(/^采购(?=结算单)/, "").replace(/^派驻人员(?=劳动合同)/, "");
  // 只忽略纯容器目录；期间或主体目录不能因取 basename 丢失。
  const identityDirs = parts.filter((p) => p && !/^(?:资料|材料|原始资料|原始材料|原件|已有资料)$/.test(p));
  return [...identityDirs, s].join("/");
}

const fieldText = (value) => String(value ?? "").trim();
const statusRank = (item) => MATERIAL_STATUS.indexOf(item.status);
const nonempty = (value) => value !== undefined && value !== null && value !== "";
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const uniqueValues = (values) => [...new Map(values.map((v) => [JSON.stringify(v), v])).values()];
const effectiveAudience = (item) => item.audience || classifyAudience(item.name, item.note);

// 两边都未填期间仅允许结构幂等；未知不是已知期间的通配符，类型冲突也不能借空值桥接。
function compatibleContext(a, b) {
  return fieldText(a.期间) === fieldText(b.期间)
    && (!fieldText(a.类型) || !fieldText(b.类型) || fieldText(a.类型) === fieldText(b.类型));
}
function compatibleIdentity(a, b) {
  return canonicalMaterialKey(a.name) === canonicalMaterialKey(b.name) && compatibleContext(a, b);
}
function fieldConflict(a = {}, b = {}) {
  return Object.keys(b).some((k) => nonempty(a[k]) && nonempty(b[k])
    && !(Array.isArray(a[k]) && Array.isArray(b[k])) && !sameValue(a[k], b[k]));
}
function mergeFields(a = {}, b = {}) {
  const out = { ...a };
  for (const [k, value] of Object.entries(b)) {
    if (Array.isArray(value)) out[k] = uniqueValues([...(out[k] ?? []), ...value]);
    else if (!nonempty(out[k])) out[k] = value;
  }
  return out;
}
function safeToMerge(a, b, { explicitMerge = false } = {}) {
  if (!(explicitMerge ? compatibleContext(a, b) : compatibleIdentity(a, b)) || effectiveAudience(a) !== effectiveAudience(b)) return false;
  if (fieldConflict(a.links, b.links)) return false;
  if (statusRank(a) === statusRank(b)) {
    if (nonempty(a.summary) && nonempty(b.summary) && !sameValue(a.summary, b.summary)) return false;
    if (fieldConflict(a.receipts, b.receipts)) return false;
  }
  // 同一回执标识下的不同事实不能靠数组拼接冒充两份相容证据。
  for (const k of ["read", "analyzed"]) {
    for (const r of a.receipts?.[k] ?? []) {
      if (r.jobId && (b.receipts?.[k] ?? []).some((other) => other.jobId === r.jobId && !sameValue(r, other))) return false;
    }
  }
  return true;
}
function enrichMaterial(winner, other) {
  const before = JSON.stringify(winner);
  const origin = JSON.parse(JSON.stringify(other));
  if (isPathName(winner.name) && !isPathName(other.name) && String(other.name).trim().length >= 4) {
    winner.origins = uniqueValues([...(winner.origins ?? []), { name: winner.name, source: winner.source, agent: winner.agent }]);
    winner.name = other.name;
  }
  // replaceNote（2026-12-08 真实项目 S1 返工实案）：返工意见的 note 是修正后完整表述，替换而非拼接——
  // 缺省拼接保留多来源补充语义；显式 replaceNote:true 时旧 note 进 origins 快照不丢证据。
  if (other.note && other.replaceNote) winner.note = other.note;
  else if (other.note && !(winner.note ?? "").includes(other.note)) winner.note = [winner.note, other.note].filter(Boolean).join("；");
  for (const k of ["类型", "期间", "form", "source", "agent"]) if (!nonempty(winner[k]) && nonempty(other[k])) winner[k] = other[k];
  // 返工修订显式给值时覆盖口径字段（2026-12-08 单时点裁定实案：期间收拢必须能改写旧值）；
  // 只覆盖 类型/期间/form 三个口径字段，source/agent 是来源事实不由修订改写；旧值进 origins 快照。
  if (other.replaceNote) for (const k of ["类型", "期间", "form"]) if (nonempty(other[k])) winner[k] = other[k];
  winner.links = mergeFields(winner.links, other.links);
  if (!winner.audience) winner.audience = other.audience ?? classifyAudience(winner.name, winner.note);
  // 完整来源快照保留被并项的摘要、回执与附加字段，不以显示名替代事实来源。
  const addsOrigin = other.itemId || (other.source && other.source !== winner.source) || (other.agent && other.agent !== winner.agent);
  if (addsOrigin) winner.origins = uniqueValues([...(winner.origins ?? []), origin]);
  return JSON.stringify(winner) !== before;
}

/** 两个外发消费者共用只读口径；旧册缺受众才分类，不猜测已存值是否由用户设定。 */
export function isExternalMaterial(item) {
  const audience = effectiveAudience(item);
  return !item.retired && audience !== AUDIENCE.INTERNAL && audience !== AUDIENCE.COORDINATION;
}
/** 新需求不证明旧资料已到位/已读/已分析；实际发送另走 markRequested。
 *  类型只补空值，未知期间不与已知期间合并，显示名升级不能丢原证据。 */
export function demand(projectRoot, item, { now } = {}) {
  if (!item?.name || !String(item.name).trim()) return { ok: false, reason: "demand 须给非空 name" };
  const initial = item.status ?? "拟索取";
  if (!["拟索取", "已到位"].includes(initial)) {
    return { ok: false, reason: `demand 只接受初始状态 拟索取/已到位（已有原件直登），收到 ${initial}` };
  }
  const rec = load(projectRoot) ?? { version: 0, nextSeq: 1, items: [], history: [] };
  // 全等只是候选，期间/类型/受众或事实冲突时保留独立条目；不以新需求提升已存状态。
  const incoming = { ...item, status: initial };
  let hit = rec.items.find((i) => !i.retired && safeToMerge(i, incoming));
  // 修订认领（2026-12-08 单时点裁定实案）：replaceNote 显式修订按规范名认领唯一现役同名项——
  // 期间收拢是"改这一项的口径"不是"新资料需求"，不走 compatibleContext 分裂；同名多项命中即歧义，
  // 回落常规路径（宁分裂不猜并），由人审对账发现。
  if (!hit && incoming.replaceNote) {
    const sameName = rec.items.filter((i) => !i.retired && canonicalMaterialKey(i.name) === canonicalMaterialKey(incoming.name));
    if (sameName.length === 1) hit = sameName[0];
  }
  // 剔除决定不复活；明确 mergeInto 允许历史语义重定向，但不能跨显式期间/类型。
  if (!hit) {
    const retiredHit = rec.items.find((i) => i.retired && compatibleIdentity(i, incoming));
    if (retiredHit) {
      if (retiredHit.mergeInto) hit = rec.items.find((i) => i.itemId === retiredHit.mergeInto && !i.retired
        && safeToMerge(i, incoming, { explicitMerge: true })) ?? null;
      if (!hit) return { ok: true, item: retiredHit, reused: true, retired: true, alreadyAvailable: false };
    }
  }
  if (hit) {
    const changed = enrichMaterial(hit, incoming);
    if (changed) { hit.updatedAt = nowIso(now); save(projectRoot, rec, "demand-dedupe", hit.itemId, now); }
    return { ok: true, item: hit, reused: true, alreadyAvailable: ["已到位", "已读", "已分析"].includes(hit.status) };
  }
  const id = `M-${String(rec.nextSeq).padStart(3, "0")}`;
  rec.nextSeq += 1;
  const at = nowIso(now);
  const entry = {
    itemId: id, name: item.name, source: item.source ?? null, note: item.note ?? "",
    类型: item.类型 ?? "", 期间: item.期间 ?? "", // 契约 §② 列规格（可选，缺省空串，渲染侧容忍）
    form: item.form ?? "", // 期望提供形式（外发清单列）——xlsx 由视图派生，字段须在主记录里
    status: initial, agent: item.agent ?? null, summary: null, slices: 0,
    audience: item.audience ?? classifyAudience(item.name, item.note), // 受众分类（审计内部件不入外发清单）
    links: { programs: [], issues: [], ...(item.links ?? {}) },
    receipts: {
      requestedAt: null, requestedBy: null, receivedAt: initial === "已到位" ? at : null,
      read: [], analyzed: [],
    },
    createdAt: at, updatedAt: at,
  };
  rec.items.push(entry);
  save(projectRoot, rec, "demand", id, now);
  return { ok: true, item: entry, reused: false };
}

const GUARD_LATER = (itemId, status, op) => ({ ok: false, reason: `${op} 与当前状态冲突：${itemId} 已是 ${status}` });

/** 拟索取→已索取（实际发出请求时登记；同状态重复 = 幂等） */
/** 退役/合并条目（2026-11-08 缺口清洗用）：标记 retired=true + 合并去向 mergeInto + 原因，history 留痕；
 *  退役条目不落渲染（外发/内部视图过滤），账上不删（可追溯）。 */
export function retire(projectRoot, itemId, { reason, mergeInto = null, now } = {}) {
  const rec = mustLoad(projectRoot);
  const it = findItem(rec, itemId);
  if (!it) return { ok: false, reason: `条目不存在：${itemId}` };
  if (it.retired) return { ok: true, reused: true };
  it.retired = true;
  it.retireReason = reason ?? "";
  if (mergeInto) it.mergeInto = mergeInto;
  save(projectRoot, rec, "retire", itemId, now);
  return { ok: true, itemId };
}

/** 规范键只分候选组；身份/事实冲突保留两项，高状态回执与摘要优先于显示名。
 *  退役项账上不删，合并来源快照留在 winner；清洗幂等，不做语义近义猜测。 */
export function reconcile(projectRoot, { now } = {}) {
  const rec = mustLoad(projectRoot);
  // 没有可证派生标记时，已存受众按显式设定尊重；只有缺值才回填。
  let audienceChanged = false;
  for (const it of rec.items) {
    if (!it.audience) { it.audience = classifyAudience(it.name, it.note); audienceChanged = true; }
  }
  const groups = new Map();
  for (const it of rec.items) {
    if (it.retired) continue;
    const k = canonicalMaterialKey(it.name);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const rank = (it) => [-statusRank(it), isPathName(it.name) ? 1 : 0, it.itemId];
  const merged = [];
  for (const [k, items] of groups) {
    items.sort((a, b) => { const ra = rank(a), rb = rank(b); for (let i = 0; i < ra.length; i++) { if (ra[i] < rb[i]) return -1; if (ra[i] > rb[i]) return 1; } return 0; });
    const winners = [];
    for (const loser of items) {
      const winner = winners.find((it) => safeToMerge(it, loser));
      if (!winner) { winners.push(loser); continue; }
      const equalStatus = statusRank(winner) === statusRank(loser);
      enrichMaterial(winner, loser);
      winner.receipts = mergeFields(winner.receipts, loser.receipts);
      if (equalStatus && !nonempty(winner.summary) && nonempty(loser.summary)) winner.summary = loser.summary;
      // 没有切片标识证明互异时，不能累加计数；各原计数仍在来源快照。
      winner.slices = Math.max(winner.slices ?? 0, loser.slices ?? 0);
      loser.retired = true;
      loser.mergeInto = winner.itemId;
      loser.retireReason = `reconcile 规范键合并（${k}）`;
      winner.updatedAt = nowIso(now);
      merged.push({ from: loser.itemId, into: winner.itemId, key: k });
    }
  }
  if (merged.length || audienceChanged) save(projectRoot, rec, "reconcile", null, now);
  return { ok: true, merged, groups: groups.size };
}

export function markRequested(projectRoot, itemId, { now, by } = {}) {
  const rec = mustLoad(projectRoot);
  const it = findItem(rec, itemId);
  if (!it) return { ok: false, reason: `未知 itemId=${itemId}` };
  if (it.status === "已索取") return { ok: true, item: it, reused: true };
  if (it.status !== "拟索取") return GUARD_LATER(itemId, it.status, "markRequested");
  it.status = "已索取";
  it.receipts.requestedAt = nowIso(now);
  if (by) it.receipts.requestedBy = by;
  it.updatedAt = nowIso(now);
  save(projectRoot, rec, "markRequested", itemId, now);
  return { ok: true, item: it, reused: false };
}

/** 已索取→已到位（实际收到时登记） */
export function markReceived(projectRoot, itemId, { now } = {}) {
  const rec = mustLoad(projectRoot);
  const it = findItem(rec, itemId);
  if (!it) return { ok: false, reason: `未知 itemId=${itemId}` };
  if (it.status === "已到位") return { ok: true, item: it, reused: true };
  if (it.status !== "已索取") {
    if (it.status === "拟索取") {
      // 通知审改/实际发送/实际收到是三种记录（方案 §4.1）：跳过"已索取"直接标到位
      // 会让"是否真发出过请求"失真——必须显式先登记发送
      return { ok: false, reason: `尚未登记请求发送（先 markRequested 记发送，再标到位）：${itemId}` };
    }
    return GUARD_LATER(itemId, it.status, "markReceived");
  }
  // 已索取 → 已到位：实际收到时登记
  it.status = "已到位";
  it.receipts.receivedAt = nowIso(now);
  it.updatedAt = nowIso(now);
  save(projectRoot, rec, "markReceived", itemId, now);
  return { ok: true, item: it, reused: false };
}

/** 已到位→已读。守卫：未到位不可标已读（违规返回 {ok:false} 不抛） */
export function markRead(projectRoot, itemId, { now, receipt } = {}) {
  const rec = mustLoad(projectRoot);
  const it = findItem(rec, itemId);
  if (!it) return { ok: false, reason: `未知 itemId=${itemId}` };
  if (it.status === "已读" || it.status === "已分析") return { ok: true, item: it, reused: true };
  if (it.status !== "已到位") {
    return { ok: false, reason: `未到位不可标已读：${itemId} 当前 ${it.status}（原件在手是阅读的前提）` };
  }
  it.status = "已读";
  it.receipts.read = [...it.receipts.read, { at: nowIso(now), ...(receipt ?? {}) }];
  it.updatedAt = nowIso(now);
  save(projectRoot, rec, "markRead", itemId, now);
  return { ok: true, item: it, reused: false };
}

/** 已读→已分析，可带 summary/receipt/links。守卫：未读不可标已分析、不可填摘要 */
export function markAnalyzed(projectRoot, itemId, { now, summary, receipt, links } = {}) {
  const rec = mustLoad(projectRoot);
  const it = findItem(rec, itemId);
  if (!it) return { ok: false, reason: `未知 itemId=${itemId}` };
  if (it.status === "已分析") return { ok: true, item: it, reused: true };
  if (it.status !== "已读") {
    // J05 的反面禁令：只改目录清单不能标已分析——摘要必须挂在真实阅读之后
    return { ok: false, reason: `未读不可标已分析/填摘要：${itemId} 当前 ${it.status}` };
  }
  it.status = "已分析";
  if (summary !== undefined) it.summary = summary;
  it.receipts.analyzed = [...it.receipts.analyzed, { at: nowIso(now), ...(receipt ?? {}) }];
  if (links) it.links = { programs: [...new Set([...it.links.programs, ...(links.programs ?? [])])], issues: [...new Set([...it.links.issues, ...(links.issues ?? [])])] };
  it.updatedAt = nowIso(now);
  save(projectRoot, rec, "markAnalyzed", itemId, now);
  return { ok: true, item: it, reused: false };
}

/** 解析切片挂回原件：计数累在原件下——千切片仍是同一份索取/登记，不算千份资料 */
export function registerSlice(projectRoot, itemId, { now, sliceRef } = {}) {
  const rec = mustLoad(projectRoot);
  const it = findItem(rec, itemId);
  if (!it) return { ok: false, reason: `未知 itemId=${itemId}` };
  if (it.status === "拟索取" || it.status === "已索取") {
    return { ok: false, reason: `原件未到位，切片无所挂回：${itemId} 当前 ${it.status}` };
  }
  it.slices += 1;
  it.updatedAt = nowIso(now);
  save(projectRoot, rec, "registerSlice", itemId, now);
  return { ok: true, item: it };
}

export function get(projectRoot, itemId) {
  return findItem(mustLoad(projectRoot), itemId);
}

export function list(projectRoot, { status, includeRetired = false } = {}) {
  const rec = mustLoad(projectRoot);
  // retired 默认排除（退役=排除使用，防 S2/S3 等消费侧绕过剔除决定读已退役资料）；审计追溯用 includeRetired:true
  const active = includeRetired ? rec.items : rec.items.filter((i) => !i.retired);
  return status ? active.filter((i) => i.status === status) : [...active];
}

/** 到位状态对外口径（《输出物格式契约》§②：已提供/部分提供/已索取-待返回）。
 *  内部生命周期五态不动（状态机完整性）；外发/人读件一律映射后呈现。
 *  拟索取=清单尚未发出（契约未列此态，如实呈现，不冒充已索取）。 */
export const STATUS_DISPLAY = {
  拟索取: "拟索取",
  已索取: "已索取-待返回",
  已到位: "已提供",
  已读: "已提供",
  已分析: "已提供",
};
export const displayStatus = (status) => STATUS_DISPLAY[status] ?? status;

/** 外发视图：只显应提供内容——藏摘要/已读已分析/关联程序与疑点/回执明细；
 *  状态列走 STATUS_DISPLAY 映射（已读/已分析对外呈"已提供"：资料在不在手是对方关心的事，读没读是内部进度）；
 *  类型/期间为契约 §② 列（旧册条目缺省空串，渲染侧容忍）。 */
export function externalView(projectRoot) {
  const rec = mustLoad(projectRoot);
  return {
    version: rec.version, // 派生品带原册版本：对方按版本对账即可，视图本身不落盘
    items: rec.items.filter(isExternalMaterial).map((i) => ({
      itemId: i.itemId, name: i.name, note: i.note, form: i.form ?? "",
      类型: i.类型 ?? "", 期间: i.期间 ?? "",
      status: displayStatus(i.status),
    })),
  };
}

/** 内部视图：全量字段（补摘要/已读已分析/关联程序与疑点/回执），与外发视图同源同版 */
export function internalView(projectRoot) {
  const rec = mustLoad(projectRoot);
  return { version: rec.version, items: rec.items.filter((i) => !i.retired).map((i) => ({ ...i })) };
}
