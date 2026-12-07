// C08（方案 §12）：通用资料画像与项目名片。
// 铁律：分清 已收到/提取成功/阅读完成/分析完成 四态；坏行/漏页/低置信显式挂账，不省略后算覆盖完成；
//       跨项目数据只作明确历史参照，不混入本期覆盖；断点键=内容hash+解析器版本（不仅 mtime）；
//       专业画像含期间/币种/单位/记录或估计金额性质/关联键/有效范围；
//       项目名片只取 project_profile/project_brief.md 明确记载，缺档报缺，不凭文件名/目录名猜。
// 纯数据编排、零依赖、无网络；提取器/阅读器由调用方注入（外部 pipeline/内部服务），本模块不指定实现。

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const DEFAULT_REQUIRED_FIELDS = Object.freeze(["period", "currency", "unit", "amountNature"]);

/** 断点续跑键：内容 hash + 解析器版本。外部 pipeline 指纹（路径+size+mtime）不满足本口径，本仓自建。 */
export function checkpointKey({ contentHash, extractorVersion }) {
  return createHash("sha256").update(`${contentHash}|${extractorVersion}`, "utf-8").digest("hex");
}

const BRIEF_REL = "project_profile/project_brief.md";

/**
 * 项目名片权威读取：被审计单位/审计范围/审计期间只取 project_brief.md 明确记载。
 * 与 scripts/flow2-s1.mjs readMinimalFacts 同一档案、同一取行规则（标签行取最后一个冒号后内容），
 * 两处都只吃明确记载、不做推断；缺档/缺项进 missing，不返回空串冒充已读。
 */
export function readProjectCard(projectRoot) {
  const brief = join(projectRoot, "project_profile", "project_brief.md");
  const missing = [];
  if (!existsSync(brief)) return { subject: null, period: null, scope: null, missing: [BRIEF_REL], source: BRIEF_REL };
  const lines = readFileSync(brief, "utf-8").split(/\r?\n/);
  const pick = (keys) => {
    for (const line of lines) {
      const hit = keys.find((k) => line.includes(k));
      if (!hit) continue;
      const lastColon = Math.max(line.lastIndexOf("："), line.lastIndexOf(":"));
      const start = line.indexOf(hit) + hit.length;
      const body = (lastColon > start - 1 ? line.slice(lastColon + 1) : line.slice(start)).replace(/^[、\s\-—*]+/, "").trim();
      if (body) return body.replace(/\s+/g, " ");
    }
    return null;
  };
  const subject = pick(["被审计单位", "被审计对象", "审计对象"]);
  const scope = pick(["审计范围", "审计内容", "专项：", "专项:"]);
  const period = pick(["审计期间", "审计时间"]);
  for (const [k, v] of [["被审计单位", subject], ["审计范围", scope], ["审计期间", period]]) if (!v) missing.push(k);
  return { subject, period, scope, missing, source: BRIEF_REL };
}

/** 默认提取器：只读文件 bytes 取 sha256。无解析版本概念，版本固定 fs-sha256-raw；提取成功≠已读≠已分析。 */
async function defaultExtractor(abs) {
  if (!existsSync(abs)) return { ok: false, error: "文件不存在" };
  const buf = readFileSync(abs);
  return { ok: true, hash: createHash("sha256").update(buf).digest("hex"), version: "fs-sha256-raw", bytes: buf.length };
}

/**
 * 资料画像。
 * @param {object} p
 * @param {string} p.projectRoot 项目根
 * @param {Array} p.materialIndex 资料清单 [{id?,name,path,type?,referenceOnly?/crossProject?,note?}]
 * @param {Function} [p.extractor] async (absPath,item) => {ok,hash,version,text?,fields?,pages?,tables?,confidence?,badRows?,missingPages?,error?}
 * @param {Function} [p.reader] async (absPath,item) => string —— 提取器未给文本时的阅读通道
 * @param {object} [p.industry] {name, requiredFields, confidenceThreshold} —— 行业画像参数由调用方给，本函数不含行业分支
 * @returns {Promise<{projectCard, industry, documents, tables, coverage, gaps}>}
 */
export async function profileProjectMaterials({ projectRoot, materialIndex = [], extractor, reader, industry } = {}) {
  const requiredFields = industry?.requiredFields ?? DEFAULT_REQUIRED_FIELDS;
  const confThreshold = industry?.confidenceThreshold ?? 0.8;
  const ext = extractor ?? defaultExtractor;
  const documents = [];
  const tables = [];
  const gaps = [];

  for (const [i, item] of materialIndex.entries()) {
    const id = item.id ?? `M${String(i + 1).padStart(3, "0")}`;
    const abs = isAbsolute(item.path ?? "") ? item.path : join(projectRoot, item.path ?? "");
    const referenceOnly = Boolean(item.referenceOnly ?? item.crossProject);
    const doc = {
      id, name: item.name ?? null, path: item.path ?? null, type: item.type ?? null,
      referenceOnly, note: item.note ?? null,
      state: { received: true, extracted: false, read: false, analyzed: false },
      hash: null, extractorVersion: null, checkpointKey: null, fields: null, confidence: null,
    };

    let r;
    try {
      r = await ext(abs, item);
    } catch (e) {
      r = { ok: false, error: String(e?.message ?? e) };
    }
    if (!r?.ok) {
      gaps.push({ documentId: id, kind: "extraction_failed", detail: `${item.name}：提取失败——${r?.error ?? "未知原因"}（挂账，不计入覆盖）` });
      documents.push(doc);
      continue;
    }
    doc.state.extracted = true;
    doc.hash = r.hash ?? null;
    doc.extractorVersion = r.version ?? r.extractorVersion ?? "unknown";
    doc.checkpointKey = doc.hash ? checkpointKey({ contentHash: doc.hash, extractorVersion: doc.extractorVersion }) : null;
    if (r.pages != null) doc.pages = r.pages; // 页/工作表定位随原件保留
    if (r.sheets != null) doc.sheets = r.sheets;

    for (const t of r.tables ?? []) {
      tables.push({ documentId: id, name: t.name ?? null, rows: t.rows ?? null, badRows: Array.isArray(t.badRows) ? t.badRows.length : 0 });
    }

    let text = r.text;
    if ((text == null || text === "") && reader) {
      try { text = await reader(abs, item); } catch { text = null; }
    }
    doc.state.read = typeof text === "string" && text.trim().length > 0;

    if (Array.isArray(r.badRows) && r.badRows.length) {
      gaps.push({ documentId: id, kind: "bad_rows", detail: `${item.name}：坏行 ${r.badRows.map((b) => b?.row ?? JSON.stringify(b)).join("、")}${r.badRows[0]?.reason ? `（${r.badRows[0].reason}）` : ""}` });
    }
    if (Array.isArray(r.missingPages) && r.missingPages.length) {
      gaps.push({ documentId: id, kind: "missing_pages", detail: `${item.name}：漏页/缺工作表 ${r.missingPages.join("、")}` });
    }
    doc.confidence = r.confidence ?? null;
    if (doc.confidence != null && doc.confidence < confThreshold) {
      gaps.push({ documentId: id, kind: "low_confidence", detail: `${item.name}：提取置信度 ${doc.confidence} 低于阈值 ${confThreshold}，字段需人工复核后才算数` });
    }

    doc.fields = r.fields ?? {};
    const missingFields = requiredFields.filter((f) => doc.fields[f] == null || doc.fields[f] === "");
    if (missingFields.length) {
      gaps.push({ documentId: id, kind: "missing_field", detail: `${item.name}：专业画像缺字段 ${missingFields.join("、")}（行业必填：${requiredFields.join("、")}）` });
    } else {
      doc.state.analyzed = true;
    }
    documents.push(doc);
  }

  const current = documents.filter((d) => !d.referenceOnly);
  const coverage = {
    received: current.length,
    extracted: current.filter((d) => d.state.extracted).length,
    read: current.filter((d) => d.state.read).length,
    analyzed: current.filter((d) => d.state.analyzed).length,
    referenceOnly: documents.length - current.length, // 跨项目/历史参照不进本期覆盖分母
  };
  return { projectCard: readProjectCard(projectRoot), industry: industry?.name ?? null, documents, tables, coverage, gaps };
}
