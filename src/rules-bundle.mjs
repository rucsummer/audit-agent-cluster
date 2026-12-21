// run 级规则快照：run 启动时把规则 bundle（岗位契约/规则文档/外部工具/skill）内容快照进
// runDir/rules-bundle/，本 run 内所有派发与 resume 只读快照；bundleHash 经 rulesBundleStamp
// 并入派单 input，规则升级只影响下一个 run（不改规则源就不会漂移旧 run 的 inputHash）。
// 纪律：manifest.json 最后原子落盘，是快照的提交点——files/ 有残留而 manifest 缺失 = 崩溃半成品，
// 允许重建；manifest 存在而内容失配 = 快照被改（事故），fail-closed 报 mismatches，不静默重建。
// 边界：本模块只保证"快照与 manifest 逐字节一致"，不负责规则源本身的正确性；
// rulesInjectionFor 禁止读活文件（读了就等于绕过快照，漂移会重新混入）。
import { readFileSync, readdirSync, existsSync, mkdirSync, openSync, fsyncSync, writeSync, closeSync, renameSync, statSync } from "node:fs";
import { join, dirname, basename, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

export const BUNDLE_DIR = "rules-bundle";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const COMMON_RULES = "docs/sop/审计共同底线.md";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
// 与 job-ledger inputHash 同截断口径（16 位hex）：bundleHash 要进派单 input 与其并列对账
const bundleHashOf = (files) => sha256(JSON.stringify(files)).slice(0, 16);

// 原子写（tmp→fsync→rename，同 job-ledger writeFileAtomic 口径）：快照是 resume 的对账依据，禁半截文件
function writeFileAtomic(abs, content) {
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try { writeSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, abs);
}

// bundle 源清单。入选标准：会改变 agent 行为、却不在 job spec.input 里的东西——它们变更时
// inputHash 不变，durable resume 会静默沿用新规则跑旧任务（漂移）。each why 见各项行内注。
function collectSources() {
  const sources = [];
  // ① 岗位契约 md：agent 的 instructions 本体。扫描口径对齐 agents.mjs loadAgents——
  // 顶层 *.md（排除 README.md）＋一级子目录的 *.md（排除 _retired/）；二级以下（references/ 等）
  // 是契约运行时按需取读的参考料，不进 fingerprint（否则资料增补会无谓炸掉所有在途 run）。
  const agentsDir = join(REPO_ROOT, "agents");
  for (const f of readdirSync(agentsDir)) {
    if (f === "_retired") continue;
    const abs = join(agentsDir, f);
    if (statSync(abs).isDirectory()) {
      for (const g of readdirSync(abs)) {
        if (g.endsWith(".md")) sources.push({ key: `agents/${f}/${g}`, src: join(abs, g) });
      }
    } else if (f.endsWith(".md") && f !== "README.md") {
      sources.push({ key: `agents/${f}`, src: abs });
    }
  }
  // ② 共同底线默认注入，详细规则按任务读取；全部同版冻结。
  for (const rel of [COMMON_RULES, "docs/sop/审计问题通用规则.md", "docs/sop/交付物写作规范.md"]) {
    sources.push({ key: rel, src: join(REPO_ROOT, rel) });
  }
  // ③ 跨仓工具脚本：xlsx 底稿生成与人读检查的行为定义在仓外脚本里，脚本改 = 工具行为改，
  // 同样绕开 inputHash——必须进指纹（绝对路径，源不随本仓 git 走）
  for (const abs of [
    join(REPO_ROOT, "tools/xlsx_workpaper.py"),
    join(REPO_ROOT, "tools/human_readable_check.py"),
  ]) sources.push({ key: null, src: abs });
  // ④ skill 契约：模型按 SKILL.md 行动，内容即行为规约（绝对路径，同上）
  for (const abs of [
    join(REPO_ROOT, "skills/xlsx/SKILL.md"),
    join(REPO_ROOT, "skills/de-AI-writing/SKILL.md"),
  ]) sources.push({ key: null, src: abs });
  // 仓外件 key = external/<basename>；basename 碰撞（两个 SKILL.md）时全体附 src 短哈希后缀，
  // 对碰撞组整体加后缀（而非只给后来者），保证 key 与源清单顺序无关、稳定可复算
  const externals = sources.filter((s) => s.key === null);
  const byBase = new Map();
  for (const s of externals) {
    const b = basename(s.src);
    if (!byBase.has(b)) byBase.set(b, []);
    byBase.get(b).push(s);
  }
  for (const [b, group] of byBase) {
    for (const s of group) {
      s.key = group.length === 1
        ? `external/${b}`
        : `external/${b.slice(0, b.length - extname(b).length)}-${sha256(s.src).slice(0, 8)}${extname(b)}`;
    }
  }
  return sources;
}

function readManifest(runDir) {
  const mp = join(runDir, BUNDLE_DIR, "manifest.json");
  if (!existsSync(mp)) return null;
  return JSON.parse(readFileSync(mp, "utf-8"));
}

// run 启动时调用：快照不存在则建，存在且校验通过则复用（幂等，resume 安全）
export function ensureRulesBundle(runDir) {
  const existing = readManifest(runDir);
  if (existing) {
    const v = verifyRulesBundle(runDir);
    if (v.ok) {
      return { ok: true, bundleHash: bundleHashOf(existing.files), versionTag: existing.versionTag, manifest: existing, created: false };
    }
    // 快照被改是事故不是重启理由：报 mismatches 交人处置，不静默重建（重建会把事故洗成"新规则"）
    return { ok: false, reason: `rules-bundle 快照与 manifest 失配（${v.mismatches.length} 处），疑似被篡改或损坏，拒复用拒重建`, mismatches: v.mismatches };
  }
  const sources = collectSources();
  // fail-closed：任一源缺失则整个 bundle 不建——半个 bundle 会让 verify 永假、resume 永挂
  const missing = sources.filter((s) => !existsSync(s.src));
  if (missing.length) return { ok: false, reason: `规则源缺失（${missing.length} 项）：${missing.map((s) => s.src).join("；")}` };
  const files = sources.map(({ key, src }) => {
    const buf = readFileSync(src);
    return { key, src: src.replaceAll("\\", "/"), sha256: sha256(buf), bytes: buf.length, _buf: buf };
  });
  files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const bundleHash = bundleHashOf(files.map(({ _buf, ...rest }) => rest));
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const versionTag = `rules-${ymd}-${bundleHash.slice(0, 6)}`; // 免递增管理：同日同内容同 tag
  const filesDir = join(runDir, BUNDLE_DIR, "files");
  for (const f of files) writeFileAtomic(join(filesDir, ...f.key.split("/")), f._buf);
  const manifest = {
    schemaVersion: 1, versionTag, createdAt: now.toISOString(),
    files: files.map(({ _buf, ...rest }) => rest),
  };
  // manifest 最后落盘 = 提交点：此前崩溃只留孤儿 files/，下次 ensure 正常重建
  writeFileAtomic(join(runDir, BUNDLE_DIR, "manifest.json"), JSON.stringify(manifest, null, 1));
  return { ok: true, bundleHash, versionTag, manifest, created: true };
}

// 逐字节核对 runDir/rules-bundle/files/ 与 manifest 登记 hash
export function verifyRulesBundle(runDir) {
  const manifest = readManifest(runDir);
  if (!manifest) return { ok: false, mismatches: [{ key: null, reason: "manifest.json 缺失" }] };
  const filesDir = join(runDir, BUNDLE_DIR, "files");
  const mismatches = [];
  const registered = new Set();
  for (const f of manifest.files ?? []) {
    registered.add(f.key);
    const abs = join(filesDir, ...f.key.split("/"));
    if (!existsSync(abs)) { mismatches.push({ key: f.key, reason: "快照文件缺失" }); continue; }
    const buf = readFileSync(abs);
    if (buf.length !== f.bytes || sha256(buf) !== f.sha256) {
      mismatches.push({ key: f.key, reason: `内容失配（登记 sha256=${f.sha256.slice(0, 8)}…/${f.bytes}B，实际 ${sha256(buf).slice(0, 8)}…/${buf.length}B）` });
    }
  }
  // 反向核对：files/ 里多出 manifest 未登记的文件同样是篡改痕迹（例如塞入冒名规则文件）
  if (existsSync(filesDir)) {
    const walk = (dir, prefix) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${e.name}` : e.name;
        if (e.isDirectory()) walk(join(dir, e.name), rel);
        else if (!registered.has(rel)) {
          mismatches.push({ key: rel, reason: "快照文件未在 manifest 登记" });
        }
      }
    };
    walk(filesDir, "");
  }
  return { ok: mismatches.length === 0, mismatches };
}

// 派单 input 尾部追加的印记行；无快照（旧 run）返回 ""——旧 run 的 inputHash 必须逐位不变，
// 否则同号同参复用（job-ledger C03）全部失效，这是 additive 兼容的关键
export function rulesBundleStamp(runDir) {
  const manifest = readManifest(runDir);
  if (!manifest) return "";
  return `\n[rules-bundle: ${manifest.versionTag} #${bundleHashOf(manifest.files)}]`;
}

// 从快照渲染规则提示；旧快照及无 read 的岗位保留详细规则内联。
export function rulesInjectionFor(runDir, agentName, canRead = false) {
  const manifest = readManifest(runDir);
  if (!manifest) return "";
  const filesDir = join(runDir, BUNDLE_DIR, "files");
  const readSnap = (key) => {
    const abs = join(filesDir, ...key.split("/"));
    if (!existsSync(abs)) throw new Error(`rules-bundle 快照缺文件：${key}（先 verifyRulesBundle 定位事故）`);
    return readFileSync(abs, "utf-8").trim();
  };
  const docs = ["docs/sop/审计问题通用规则.md"];
  // 写作规范只约束产出成文的岗位；其余岗位注入徒耗上下文
  if (agentName === "working-paper-writer" || agentName === "report-writer") {
    docs.push("docs/sop/交付物写作规范.md");
  }
  const hasCommonRules = manifest.files.some((file) => file.key === COMMON_RULES);
  if (hasCommonRules && canRead) {
    const references = [...docs];
    if (["project-scribe", "qa-gatekeeper"].includes(agentName)) {
      references.push("docs/sop/交付物写作规范.md");
    }
    const rules = references.map((key) => {
      readSnap(key);
      return "- " + resolve(filesDir, ...key.split("/")).replaceAll("\\", "/");
    });
    const heading = "\n\n---\n## 规则快照（" + manifest.versionTag + " #" + bundleHashOf(manifest.files) + "）";
    return heading + "\n\n" + readSnap(COMMON_RULES) +
      "\n\n## 按需规则\n在作出相关审计判断或编写、复核人读件之前，用 read 读取相应详细规则。以本 run 的冻结文件为准；不能读取时如实报告受阻，不能自行猜测规则。\n" +
      rules.join("\n");
  }
  const sections = docs.map((key) => `### ${basename(key)}\n\n${readSnap(key)}`);
  if (hasCommonRules) sections.unshift(readSnap(COMMON_RULES));
  return `\n\n---\n## 规则快照注入（${manifest.versionTag} #${bundleHashOf(manifest.files)}）\n以下规则文本取自本 run 的规则快照（rules-bundle/），与 bundleHash 绑定；运行期间以快照为准，不以仓内活文件为准。\n\n${sections.join("\n\n")}`;
}
