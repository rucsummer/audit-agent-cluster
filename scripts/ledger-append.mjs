#!/usr/bin/env node
// hypothesis_ledger.jsonl 追加工具（2026-11-08 用户裁定：schema 定死，进 ledger 前过闸，不合规拒绝写入）。
// 各 lane 黑板工序一律用本工具追加（替代裸 bash 追加），schema 校验不过即拒。
// 用法：node scripts/ledger-append.mjs --project-root <项目根> --entry '<JSON>'  （或 --file <含JSON的文件>）
import { readFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";

const LEDGER_REL = join("project_profile", "hypothesis_ledger.jsonl");

// 各条目类型的 schema（必填字段 + 类型要求）。公共：author/type/suspicion_id/msg_id/timestamp/claim。
const SCHEMAS = {
  "提出": { require: ["author", "type", "suspicion_id", "msg_id", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "推理": { require: ["author", "type", "suspicion_id", "msg_id", "parent_msg", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "验证尝试": { require: ["author", "type", "suspicion_id", "msg_id", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "验证": { require: ["author", "type", "suspicion_id", "msg_id", "timestamp", "claim"], optional: ["parent_msg", "evidence_refs", "handoff", "status_change"] },
  "移交": { require: ["author", "type", "suspicion_id", "msg_id", "parent_msg", "timestamp", "segment", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "收口": { require: ["author", "type", "suspicion_id", "msg_id", "parent_msg", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
  "证否": { require: ["author", "type", "suspicion_id", "msg_id", "parent_msg", "timestamp", "claim"], optional: ["evidence_refs", "handoff", "status_change"] },
};

const ALLOWED_TYPES = Object.keys(SCHEMAS);

/** 校验条目。返回 { ok, reason }。 */
export function validateLedgerEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return { ok: false, reason: "条目非对象" };
  const t = entry.type;
  if (!ALLOWED_TYPES.includes(t)) return { ok: false, reason: `type 非法：${t}（允许：${ALLOWED_TYPES.join("/")}）` };
  const schema = SCHEMAS[t];
  for (const k of schema.require) {
    const v = entry[k];
    if (v === undefined || v === null || String(v).trim() === "") return { ok: false, reason: `缺必填字段 ${k}（type=${t}）` };
  }
  if (typeof entry.msg_id !== "string" || !entry.msg_id.trim()) return { ok: false, reason: "msg_id 须为非空字符串" };
  if (!/^\d{4}-\d{2}-\d{2}T/.test(String(entry.timestamp))) return { ok: false, reason: "timestamp 须为 ISO 时间" };
  return { ok: true };
}

/** 追加（校验通过才写）。返回 { ok, reason }。 */
export function appendLedgerEntry(projectRoot, entry) {
  const v = validateLedgerEntry(entry);
  if (!v.ok) return { ok: false, reason: `schema 校验拒写：${v.reason}` };
  const p = join(projectRoot, LEDGER_REL);
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify(entry) + "\n", "utf-8");
  return { ok: true, path: p };
}

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const projectRoot = arg(process.argv.slice(2), "project-root");
  const entryRaw = arg(process.argv.slice(2), "entry");
  const entryFile = arg(process.argv.slice(2), "file");
  if (!projectRoot) { console.error("缺 --project-root"); process.exit(2); }
  let entry;
  try {
    entry = JSON.parse(entryFile ? readFileSync(entryFile, "utf-8") : entryRaw);
  } catch (e) { console.error(`条目 JSON 解析失败：${e.message}`); process.exit(2); }
  const r = appendLedgerEntry(projectRoot, entry);
  if (!r.ok) { console.error(r.reason); process.exit(1); }
  console.log(JSON.stringify({ ok: true }));
}
