// 旁路/豁免强制落账 selftest（评审 H1 修复配套件）
// bookBypass：--skip-* 类旁路必须同时落 decisions 账（D-xx 首写生效）+ RunLedger receipt，缺账即抛错；
// 重跑同 d 幂等（catch 已存在，不重复写账）。
// 只写 os.tmpdir，零网络。
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRun, RunLedger } from "../src/host.mjs";
import { bookBypass, receiptExemption, decide } from "../src/gates.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const t = mkdtempSync(join(tmpdir(), "bypass-acct-"));
const run = await openRun(join(t, "runs/x"), { cwd: join(t, "proj") });

await bookBypass(run, { d: "D-TEST-SKIP-01", stage: "S7-exit", gate: "skip-verify", text: "测试旁路落账" });
const ledgerFile = () => readFileSync(join(t, "runs/x", "盲测_decisions.jsonl"), "utf-8");
ok("bookBypass 落 decisions 账", ledgerFile().includes("D-TEST-SKIP-01"));
const receipts = () => run.root.commit(async (tx) => {
  const doc = await tx.doc(RunLedger, run.root.id);
  return JSON.parse(JSON.stringify(doc.receipts)); // commit 内深拷贝（overlay 结算后追踪对象不可用）
}, run.ctx);
const r1 = await receipts();
ok("bookBypass 落 RunLedger receipt（mode=bypass）", r1.some((x) => x.decision === "D-TEST-SKIP-01" && x.mode === "bypass"));

await bookBypass(run, { d: "D-TEST-SKIP-01", stage: "S7-exit", gate: "skip-verify", text: "重复落账（重跑幂等）" });
ok("同 d 重跑幂等（decisions 账不重复）", ledgerFile().split("D-TEST-SKIP-01").length - 1 === 1);

// 账已存在时 decide 单独调用仍拒（首写生效不被 bookBypass 破坏）
let dupRejected = false;
try { decide(join(t, "runs/x"), { d: "D-TEST-SKIP-01", stage: "S7-exit", text: "x" }); } catch (e) { dupRejected = /已存在/.test(e.message); }
ok("首写生效不被旁路破坏（重复 d 仍拒）", dupRejected);

await receiptExemption(run, { stage: "S8-exit", gate: "S8-vcoverage", d: "D-TEST-EX-01" });
const r2 = await receipts();
ok("receiptExemption 落 receipt（mode=exempted）", r2.some((x) => x.decision === "D-TEST-EX-01" && x.mode === "exempted"));

ok("盲测项目根无渗透落账", !existsSync(join(t, "proj", "盲测_decisions.jsonl")));

await run.harness.close(run.ctx);
rmSync(t, { recursive: true, force: true });
console.log(`\n旁路落账：${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
