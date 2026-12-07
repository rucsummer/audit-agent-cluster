// 新旧流程版本隔离与历史未决导入（v0.8.25 P4 flow-v2 引入，方案 §10.2/H02/J15）
// 为什么需要它：切换 flow-v2 时历史轮次的未决意见/移交/裁决必须逐项有去向——
// 重复意见不重复计数、已归档但未验收的问题仍保留开放、旧轮次原件不改写（H02）；
// 旧 S/G、rid、反馈和裁决只作带来源映射（sourceRef=旧 stage/rid），旧通过不能放行新包（J15）。
// 纪律：本模块只读旧轮次文件——原件指纹（sha256+bytes）在导入记录里留痕，任何改写都能被
// 核对发现；导入幂等（同 key 不重复登记）；旧批准一律以 invalidated+legacyImport 标记登记，
// 等价 issue-package invalidApprovals 语义（留痕不物理删除、永不作现行批准）。
// 边界：本模块不判定未决项的业务归属（归口由主会话按 defect-registry/任务账办）；
// verifyNoCrossWrite 只管 flow-v1 冻结目录的写后校验，不是运行时写拦截（写拦截靠 guard/权限面）。
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, appendFileSync, readdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { createHash } from "node:crypto";

export const IMPORT_FILE = "legacy-import.jsonl";
export const FROZEN_SNAPSHOT_FILE = "frozen-snapshot.json";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const shaFile = (p) => sha(readFileSync(p));
const importPath = (runDir) => join(runDir, IMPORT_FILE);
const nowIso = (now) => new Date(now ?? Date.now()).toISOString();

/** 全量重放 legacy-import.jsonl：pending/approval 各按 key 末写生效，坏尾行跳过（同 job-ledger 口径） */
export function readImports(runDir) {
  const pending = new Map();
  const approvals = new Map();
  if (!existsSync(importPath(runDir))) return { pending, approvals };
  for (const line of readFileSync(importPath(runDir), "utf-8").split(/\r?\n/).filter(Boolean)) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; } // 坏尾行按未消费
    if (rec?.op === "pending" && rec.key) pending.set(rec.key, rec.item);
    else if (rec?.op === "legacy-approval" && rec.key) approvals.set(rec.key, rec.item);
  }
  return { pending, approvals };
}

function appendImport(runDir, op, key, item, now) {
  mkdirSync(dirname(importPath(runDir)), { recursive: true });
  appendFileSync(importPath(runDir), JSON.stringify({ op, key, item: { ...item, importedAt: nowIso(now) }, at: nowIso(now) }) + "\n", "utf-8");
}

const fpOf = (file, content) => ({ fileSha256: sha(content), bytes: Buffer.byteLength(content, "utf-8") });

/**
 * 导入 flow-v1 轮次未决项（幂等；只读不改写）。
 * @returns {ok, imported, reused, approvals} — imported=新登记条数，reused=重复跳过条数。
 */
export function importLegacyPending({ legacyDir, runDir, now } = {}) {
  if (!legacyDir || !existsSync(legacyDir)) return { ok: false, reason: `旧轮次目录不存在：${legacyDir}` };
  const { pending, approvals } = readImports(runDir);
  let imported = 0, reused = 0;
  const seen = new Set();
  const addPending = (kind, sourceRef, summary, file, content, extra = {}) => {
    const key = `${kind}|${sourceRef}|${sha(summary).slice(0, 10)}`;
    if (seen.has(key) || pending.has(key)) { reused++; return; } // 重复意见不重复计数（H02）
    seen.add(key);
    appendImport(runDir, "pending", key, { kind, sourceRef, summary, legacyImport: true, status: "open", ...fpOf(file, content), ...extra }, now);
    imported++;
  };
  const addApproval = (d, sourceRef, text, file, content) => {
    const key = `legacy-approval|${d}`;
    if (seen.has(key) || approvals.has(key)) { reused++; return; }
    seen.add(key);
    // 旧通过不能放行新包：一律以失效态登记（J15）——只作来源映射，永不作现行批准
    appendImport(runDir, "legacy-approval", key, { d, sourceRef, text, invalidated: true, legacyImport: true, reason: "旧轮次批准不随流程版本迁移（J15）", ...fpOf(file, content) }, now);
    imported++;
  };

  // ① 反馈箱未处理意见 + 已归档未验收意见（两者都保留开放——归档≠验收，H02）
  const boxDir = join(legacyDir, "反馈");
  if (existsSync(boxDir)) {
    for (const f of readdirSync(boxDir, { withFileTypes: true })) {
      if (!f.isFile() || !f.name.endsWith(".md")) continue;
      const p = join(boxDir, f.name);
      const content = readFileSync(p, "utf-8");
      addPending("feedback-opinion", `反馈/${f.name}`, content.slice(0, 300), p, content);
    }
    const archDir = join(boxDir, "已处理");
    if (existsSync(archDir)) {
      for (const f of readdirSync(archDir, { withFileTypes: true })) {
        if (!f.isFile() || !f.name.endsWith(".md")) continue;
        const p = join(archDir, f.name);
        const content = readFileSync(p, "utf-8");
        addPending("archived-feedback", `反馈/已处理/${f.name}`, content.slice(0, 300), p, content, { note: "已归档但未验收——保留开放" });
      }
    }
  }
  // ② handoff 未清移交（有 clearance 则只导 clearedAt 之后的）
  const handoffFile = join(legacyDir, "feedback", "handoff.jsonl");
  if (existsSync(handoffFile)) {
    const content = readFileSync(handoffFile, "utf-8");
    let clearedAt = null;
    const clrFile = join(legacyDir, "feedback", "handoff-clearance.json");
    if (existsSync(clrFile)) { try { clearedAt = JSON.parse(readFileSync(clrFile, "utf-8"))?.clearedAt ?? null; } catch { clearedAt = null; } }
    content.split(/\r?\n/).filter(Boolean).forEach((line, i) => {
      let e;
      try { e = JSON.parse(line); } catch { e = { at: "", reason: line.slice(0, 120), parseError: true }; }
      if (clearedAt && e.at && e.at <= clearedAt) return; // 已清移交只作背景，不重复登未决
      addPending("handoff", `feedback/handoff.jsonl#${i + 1}`, `移交（${e.agent ?? "?"}）：${String(e.reason ?? "").slice(0, 200)}`, handoffFile, content, { at: e.at ?? null });
    });
  }
  // ③ 裁决账：通过类 → 失效旧批准；其余裁决 → 参考记录（历史定性依据，不重新裁决）
  const decFile = join(legacyDir, "盲测_decisions.jsonl");
  if (existsSync(decFile)) {
    const content = readFileSync(decFile, "utf-8");
    content.split(/\r?\n/).filter(Boolean).forEach((line, i) => {
      let d;
      try { d = JSON.parse(line); } catch { return; }
      const sourceRef = `盲测_decisions.jsonl#${d.d ?? i + 1}`;
      if (/通过/.test(d.text ?? "") && !/返工达上限|停线待裁/.test(d.text ?? "")) {
        addApproval(d.d, sourceRef, String(d.text).slice(0, 200), decFile, content);
      } else {
        addPending("decision-reference", sourceRef, String(d.text ?? "").slice(0, 200), decFile, content, { status: "reference" });
      }
    });
  }
  return { ok: true, imported, reused, approvals: imported ? imported - 0 : 0 };
}

/** 导入的未决项（open 态——reference 态另列） */
export function listImportedPending(runDir) {
  return [...readImports(runDir).pending.values()].filter((p) => p.status === "open");
}
export function listImportedReferences(runDir) {
  return [...readImports(runDir).pending.values()].filter((p) => p.status === "reference");
}
/** 旧批准记录（全部 invalidated——机器可验的"旧通过不放行新包"底账） */
export function listLegacyApprovals(runDir) {
  return [...readImports(runDir).approvals.values()];
}

/** 旧批准守卫：消费方在认任何"通过"前调它——命中失效旧批准即拒（J15 机制层出口） */
export function assertNotLegacyApproved(runDir, { matter } = {}) {
  const hit = listLegacyApprovals(runDir).find((a) => matter && String(a.text ?? "").includes(matter));
  if (hit) return { ok: false, reason: `旧轮次批准 ${hit.d} 不能放行新包（J15）：${hit.reason}`, legacy: hit };
  return { ok: true };
}

// ── flow-v2 运行不得写 flow-v1 冻结目录（s1-replay*/_archive_*）的写后校验 ──
const FROZEN_RE = /(^|[\\/])(s1-replay[^\\/]*|_archive_[^\\/]*)$/;
const SKIP_DIR = new Set(["node_modules", ".git"]);

function* walkFrozen(dir, projectRoot) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (FROZEN_RE.test(e.name)) {
        // 冻结子树整体入快照：目录本身 + 递归其内全部文件（改写任一文件都算写冻结目录）
        yield { path: relative(projectRoot, p), abs: p, isDir: true };
        for (const sub of walkAll(p, projectRoot)) yield sub;
      } else {
        yield* walkFrozen(p, projectRoot);
      }
    } else if (FROZEN_RE.test(e.name)) {
      yield { path: relative(projectRoot, p), abs: p, isDir: false };
    }
  }
}
function* walkAll(dir, projectRoot) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIR.has(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walkAll(p, projectRoot);
    else yield { path: relative(projectRoot, p), abs: p, isDir: false };
  }
}

/** 冻结目录快照：path → {sha256|dir, mtimeMs}（导入/绑定时采，写后校验比对） */
export function snapshotFrozenDirs(projectRoot) {
  const snap = {};
  if (!existsSync(projectRoot)) return snap;
  for (const f of walkFrozen(projectRoot, projectRoot)) {
    const st = statSync(f.abs);
    snap[f.path.replaceAll("\\", "/")] = f.isDir ? { dir: true, mtimeMs: Math.round(st.mtimeMs) } : { sha256: shaFile(f.abs), mtimeMs: Math.round(st.mtimeMs) };
  }
  return snap;
}
export function saveFrozenSnapshot(projectRoot, runDir) {
  const snap = snapshotFrozenDirs(projectRoot);
  const p = join(runDir, FROZEN_SNAPSHOT_FILE);
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ projectRoot, takenAt: new Date().toISOString(), entries: snap }, null, 2), "utf-8");
  renameSync(tmp, p);
  return snap;
}
export function loadFrozenSnapshot(runDir) {
  const p = join(runDir, FROZEN_SNAPSHOT_FILE);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return null; }
}

/** 禁写校验：快照后冻结目录有任何改/删/新增 → 违例清单（fail-closed：无快照视为未校验，不算通过） */
export function verifyNoCrossWrite(projectRoot, snapshot) {
  if (!snapshot) return { ok: false, reason: "无冻结目录快照——先 snapshotFrozenDirs/saveFrozenSnapshot", violations: [] };
  const entries = snapshot.entries ?? snapshot;
  const violations = [];
  const now = snapshotFrozenDirs(projectRoot);
  for (const [path, meta] of Object.entries(entries)) {
    const cur = now[path];
    if (!cur) { violations.push({ path, kind: "deleted" }); continue; }
    if (!meta.dir && cur.sha256 !== meta.sha256) violations.push({ path, kind: "modified" });
  }
  for (const path of Object.keys(now)) {
    if (!entries[path]) violations.push({ path, kind: "created" });
  }
  return violations.length ? { ok: false, violations } : { ok: true };
}
