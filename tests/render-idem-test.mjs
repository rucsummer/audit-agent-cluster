// N1 渲染幂等决策函数 selftest（RED 先行：src/render-idem.mjs 尚不存在，本件应先失败）
// 行为契约：spec sha 未变且 docx 已渲染（指纹一致）→ 跳过重渲；其余一律重渲。
// 实案（dh4-r1，eval/事故_dh4-r1-s8_20261014.md）：每次重跑都重渲 docx，python-docx
// 字节不稳定 → verifier 换心 FAIL 无法区分"真改"与"重渲漂移"。
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const sha = (s) => createHash("sha256").update(s).digest("hex");

const { isRenderFresh } = await import("../src/render-idem.mjs"); // RED：模块不存在 → 失败

const t = mkdtempSync(join(tmpdir(), "render-idem-"));
const docx = join(t, "报告.docx"), mark = join(t, ".渲染指纹");
const specA = sha("spec-v1"), specB = sha("spec-v2");

ok("docx 不存在 → 重渲（false）", isRenderFresh({ docxPath: docx, markPath: mark, specSha: specA }) === false);

writeFileSync(docx, "fake-docx");
ok("指纹文件缺失 → 重渲（false）", isRenderFresh({ docxPath: docx, markPath: mark, specSha: specA }) === false);

writeFileSync(mark, specA);
ok("指纹一致 → 跳过重渲（true）", isRenderFresh({ docxPath: docx, markPath: mark, specSha: specA }) === true);
ok("spec 已变（G5 返工后）→ 重渲（false）", isRenderFresh({ docxPath: docx, markPath: mark, specSha: specB }) === false);

writeFileSync(mark, specA + "  \n"); // 尾空白不应破坏匹配
ok("指纹行尾空白容忍（trim 后一致 → true）", isRenderFresh({ docxPath: docx, markPath: mark, specSha: specA }) === true);

rmSync(t, { recursive: true, force: true });
console.log(`\n渲染幂等决策：${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
