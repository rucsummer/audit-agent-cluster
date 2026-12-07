// M1b 限流件豁免摘出 selftest（RED 先行：行为未实现，本件应先失败）
// 契约：弱凭表述的豁免（资料不足/访谈/能力限制）不适用于「限流」——限流是容量故障不是
// 能力边界，被 SCOPE_PAT 吞掉会让限流期缺件静默过闸（评审 M1 下半；dh4-r1 实案）。
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertVerifierCoverage } from "../src/review-guard.mjs";
import { skipDisposition } from "../src/fault-taxonomy.mjs"; // RED：函数尚不存在 → 本件应先失败

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const dir = join(mkdtempSync(join(tmpdir(), "scope-ex-")), "verification");
mkdirSync(dir, { recursive: true });

// 限流弱凭：不得被性质豁免（应仍为 gap）
writeFileSync(join(dir, "A.review.md"), "| 1 | 某结论 | 来源 | 重算 | 无法复核（限流 429，模型过载） |\n");
// 资料不足弱凭：照常被豁免（不算 gap）
writeFileSync(join(dir, "B.review.md"), "| 1 | 某结论 | 来源 | 重算 | 无法复核（资料不足，源数据缺字段） |\n");

const gaps = assertVerifierCoverage(dir) ?? [];
const gapFiles = gaps.map((g) => g.file);

ok("限流弱凭 → 仍算缺口（不被 SCOPE_PAT 豁免）", gapFiles.includes("A.review.md"));
ok("资料不足弱凭 → 豁免不回归（B 不算缺口）", !gapFiles.includes("B.review.md"));

// M1b 真靶：runner「跳过」处置——限流类故障不得标"能力限制"（应单列"限流跳过"并提示补跑）
ok("限流类的跳过处置 ≠ 能力限制", skipDisposition("rate-limit").label === "限流跳过");
ok("限流跳过带补跑警示", /补跑|D-xx/.test(skipDisposition("rate-limit").note));
ok("model-error 维持能力限制口径", skipDisposition("model-error").label === "能力限制跳过");
ok("unanswered 维持能力限制口径", skipDisposition("unanswered").label === "能力限制跳过");

rmSync(dir, { recursive: true, force: true });
console.log(`\n限流豁免摘出：${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
