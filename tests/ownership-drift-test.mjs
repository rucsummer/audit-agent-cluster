// 归属口径漂移检查 · 终态（2026-11-07 G4 施工收尾）
// 历史：施工前 7 项检查/13 条豁免（清单见 git 历史 e6f0cf5）。施工完成后逐项复核：
//   旧口径固化点已全部消除——原 pattern 命中的代码均已是新口径的正确行为（问题号 ISS-1 流水、素材包挂线索号、
//   底稿/清单行挂问题号、行↔问题 1:1），无法再区分新旧，检查项使命完成，全部摘除（7/7 清零）。
// 保留一条永久防线：问题号唯一出口是 mintIssueId（ISS-1 流水）——S3/任何环节不得再从 checkId 直出 ISS-<checkId>。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (!["_archive", "_retired", "node_modules"].includes(name)) walk(p, out); }
    else if (/\.(mjs|js)$/.test(name)) out.push(p);
  }
  return out;
}

const FORBIDDEN = [
  { id: "clue-as-issue-id", desc: "线索号（checkId）直出为问题号 ISS-<checkId>——问题号唯一出口是 mintIssueId（ISS-1 流水，施工单 #1/#3）", pattern: /const issueId = `ISS-\$\{String\(c\.checkId\)/ },
];

const hits = [];
for (const scope of ["src", "scripts", "agents"]) {
  for (const f of walk(join(ROOT, scope))) {
    const rel = relative(ROOT, f).replaceAll("\\", "/");
    readFileSync(f, "utf-8").split(/\r?\n/).forEach((line, i) => {
      for (const check of FORBIDDEN) if (check.pattern.test(line)) hits.push(`${check.id} @ ${rel}:${i + 1} —— ${check.desc}`);
    });
  }
}

test("归属口径防线：问题号不得从线索号直出（唯一出口 mintIssueId）", () => {
  assert.deepEqual(hits, [], `发现 ${hits.length} 处旧口径回流：\n${hits.join("\n")}`);
});
