// M3 证据目录 pending 判定 selftest（RED 先行：src/evidence-dir.mjs 尚不存在，本件应先失败）
// 契约：补缺模式下证据目录不再恒重派——目录有配对底稿回执且签发后未被改动 → 不 pending；
// 回执缺失 / 目录在回执后被改动 / 无配对 → pending。（v0.8.6 省配额对策只做了一半的补全）
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const { evidenceDirPending } = await import("../src/evidence-dir.mjs"); // RED：模块不存在 → 失败

const t = mkdtempSync(join(tmpdir(), "evdir-"));
const dir = join(t, "证据", "ISS-001"), rc = join(t, "verification", "底稿_ISS-001_x.json");
mkdirSync(dir, { recursive: true }); mkdirSync(join(t, "verification"), { recursive: true });
writeFileSync(join(dir, "证据.md"), "e"); writeFileSync(rc, "{}");

const T0 = Date.now() / 1000 - 100, T1 = T0 + 50, T2 = T1 + 50;
utimesSync(dir, T0, T0); utimesSync(rc, T1, T1); // 回执晚于目录（签发覆盖当时目录）

ok("回执存在且目录未被改动 → 不 pending", evidenceDirPending({ dirPath: dir, receiptPath: rc }) === false);
ok("回执缺失 → pending", evidenceDirPending({ dirPath: dir, receiptPath: join(t, "no.json") }) === true);
ok("无配对回执（null）→ pending", evidenceDirPending({ dirPath: dir, receiptPath: null }) === true);

utimesSync(dir, T2, T2); // 签发后目录被改动
ok("目录在回执签发后被改动 → pending", evidenceDirPending({ dirPath: dir, receiptPath: rc }) === true);

ok("目录不存在 → 不 pending（产出缺失由机闸拦，不在补缺层重复派）",
  evidenceDirPending({ dirPath: join(t, "不存在"), receiptPath: rc }) === false);

rmSync(t, { recursive: true, force: true });
console.log(`\n证据目录 pending：${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
