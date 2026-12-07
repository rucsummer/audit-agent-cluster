// 段末底稿索引自动重生成（2026-11-10 施工，p5-t1 缺陷 V-10/QA-S4-IDX-CLAIM 根因：
// 批级索引件靠手维护，返工换版后读数停在旧快照）。口径：索引只载可机验的身份与新鲜度
// （文件名/字节数/修改时刻/sha256），不手抄读数；每次停线点由 runner 重跑覆盖写同名件，
// 陈旧在结构上不可能。读数汇总由批级 _summary 类脚本另出，不进本索引。
// 用法：node scripts/build-paper-index.mjs --project-root <根> [--run-tag p5-t1]
import { readdirSync, readFileSync, statSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

const sha = (buf) => createHash("sha256").update(buf).digest("hex");

/** 生成/覆盖 底稿索引_<runTag>.md，返回 { file, papers, rows }。只读底稿目录，不写他件。 */
export function buildPaperIndex(projectRoot, { runTag = "run", now } = {}) {
  const root = resolve(projectRoot);
  const dir = join(root, "analysis", "底稿");
  const at = new Date(now ?? Date.now()).toISOString();
  if (!existsSync(dir)) return { ok: false, reason: `底稿目录不存在：${dir}` };
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && /^底稿_.*\.xlsx$/i.test(d.name))
    .map((d) => d.name).sort();
  const rows = files.map((name) => {
    const abs = join(dir, name);
    const st = statSync(abs);
    return { name, size: st.size, mtime: st.mtime.toISOString(), fp: sha(readFileSync(abs)) };
  });
  const lines = [
    `# 底稿索引（机生件，${runTag}）`,
    ``,
    `> 本件由 scripts/build-paper-index.mjs 生成并于停线点覆盖重写（生成时刻 ${at}，共 ${rows.length} 件）。`,
    `> 只载身份与新鲜度（字节数/修改时刻/sha256），指纹与磁盘当前字节一一对应；读数汇总另见批级 _summary 件。`,
    ``,
    `| # | 底稿文件 | 字节数 | 修改时刻 | sha256 |`,
    `|---|---|---|---|---|`,
    ...rows.map((r, i) => `| ${i + 1} | ${r.name} | ${r.size} | ${r.mtime} | ${r.fp} |`),
    ``,
  ];
  const out = join(dir, `底稿索引_${runTag}.md`);
  const tmp = out + ".tmp";
  writeFileSync(tmp, lines.join("\n"), "utf-8");
  renameSync(tmp, out);
  return { ok: true, file: out, papers: rows.length, rows };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"))) {
  const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const projectRoot = arg("project-root");
  if (!projectRoot) { console.error("缺 --project-root"); process.exit(2); }
  const r = buildPaperIndex(projectRoot, { runTag: arg("run-tag") ?? "run" });
  if (!r.ok) { console.error(r.reason); process.exit(2); }
  console.log(`底稿索引已重生成：${r.file}（${r.papers} 件）`);
}
