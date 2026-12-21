// rules-bundle selftest：全 mock（tmp runDir，零模型）——建 bundle/幂等复用/篡改检测/stamp 与注入。
import { mkdtempSync, rmSync, writeFileSync, readFileSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureRulesBundle, verifyRulesBundle, rulesBundleStamp, rulesInjectionFor, BUNDLE_DIR } from "../src/rules-bundle.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const t = mkdtempSync(join(tmpdir(), "rules-bundle-"));
const empty = mkdtempSync(join(tmpdir(), "rules-bundle-empty-")); // 无快照的旧 run 模拟

// ④ 无快照（旧 run）：stamp 与 injection 一律空串，保证旧 run inputHash 逐位不变
ok("无快照 rulesBundleStamp 返回空串", rulesBundleStamp(empty) === "");
ok("无快照 rulesInjectionFor 返回空串", rulesInjectionFor(empty, "verifier") === "");
ok("无快照 verify 报 manifest 缺失", (() => { const v = verifyRulesBundle(empty); return !v.ok && v.mismatches.length === 1; })());

// ① 首次建 bundle：created:true、文件齐、hash 形态稳定
const r1 = ensureRulesBundle(t);
ok("首次 ensure ok 且 created:true", r1.ok && r1.created === true);
ok("bundleHash 为 16 位 hex", /^[a-f0-9]{16}$/.test(r1.bundleHash ?? ""));
ok("versionTag 形如 rules-YYYYMMDD-<hash6> 且前缀与 bundleHash 一致",
  /^rules-\d{8}-[a-f0-9]{6}$/.test(r1.versionTag ?? "") && r1.versionTag.endsWith(r1.bundleHash.slice(0, 6)));
const keys = r1.manifest.files.map((f) => f.key);
ok("manifest 含岗位契约（agents/working-paper-writer.md）与一级子目录契约（agents/audit-scientist/…）",
  keys.includes("agents/working-paper-writer.md") && keys.includes("agents/audit-scientist/audit-scientist.md"));
ok("manifest 排除 README.md 与 _retired/", !keys.some((k) => k.includes("README") || k.includes("_retired")));
ok("manifest 含两份规则文档", keys.includes("docs/sop/审计问题通用规则.md") && keys.includes("docs/sop/交付物写作规范.md"));
ok("manifest 冻结共同底线", keys.includes("docs/sop/审计共同底线.md"));
ok("manifest 含外部工具与 skill（external/）", keys.includes("external/xlsx_workpaper.py") && keys.includes("external/human_readable_check.py") && keys.filter((k) => k.startsWith("external/SKILL")).length === 2);
ok("两个 SKILL.md 碰撞已用短哈希区分", keys.filter((k) => k.startsWith("external/SKILL")).every((k) => /SKILL(-[a-f0-9]{8})?\.md/.test(k)));
ok("files 按 key 排序", keys.every((k, i) => i === 0 || keys[i - 1] < k));
ok("快照文件逐字节落盘（files/<key> 齐全且与登记 bytes 一致）",
  r1.manifest.files.every((f) => existsSync(join(t, BUNDLE_DIR, "files", ...f.key.split("/"))) && readFileSync(join(t, BUNDLE_DIR, "files", ...f.key.split("/"))).length === f.bytes));
ok("verify 新建 bundle 通过", verifyRulesBundle(t).ok);

// ② 二次调用幂等：created:false 且 bundleHash/versionTag 不变
const r2 = ensureRulesBundle(t);
ok("二次 ensure created:false（幂等复用）", r2.ok && r2.created === false);
ok("二次 ensure bundleHash 与 versionTag 不变", r2.bundleHash === r1.bundleHash && r2.versionTag === r1.versionTag);

// ⑤ 有快照：stamp 含 versionTag 与 bundleHash；injection 分岗注入
const stamp = rulesBundleStamp(t);
ok("stamp 含 versionTag 与 #bundleHash", stamp === `\n[rules-bundle: ${r1.versionTag} #${r1.bundleHash}]`);
const injWp = rulesInjectionFor(t, "working-paper-writer");
const injRp = rulesInjectionFor(t, "report-writer");
const injVf = rulesInjectionFor(t, "verifier");
const commonRule = readFileSync(join(t, BUNDLE_DIR, "files", "docs", "sop", "审计问题通用规则.md"), "utf-8").trim();
const writingRule = readFileSync(join(t, BUNDLE_DIR, "files", "docs", "sop", "交付物写作规范.md"), "utf-8").trim();
ok("wp-writer 注入含两份文档全文", injWp.includes(commonRule) && injWp.includes(writingRule));
ok("report-writer 注入含两份文档全文", injRp.includes(commonRule) && injRp.includes(writingRule));
ok("verifier 注入只含通用规则、不含写作规范", injVf.includes(commonRule) && !injVf.includes(writingRule));
ok("注入头部带快照身份（versionTag + bundleHash）", injWp.includes(r1.versionTag) && injWp.includes(r1.bundleHash));
const common = readFileSync(join(t, BUNDLE_DIR, "files", "docs", "sop", "审计共同底线.md"), "utf-8").trim();
const onDemandWriter = rulesInjectionFor(t, "report-writer", true);
const onDemandVerifier = rulesInjectionFor(t, "verifier", true);
ok("read 岗位默认收到共同底线及冻结路径，详细规则按需读取",
  onDemandWriter.includes(common) && onDemandWriter.includes("rules-bundle/files/docs/sop/交付物写作规范.md") &&
  onDemandWriter.includes("rules-bundle/files/docs/sop/审计问题通用规则.md") &&
  !onDemandWriter.includes(commonRule) && !onDemandWriter.includes(writingRule));
ok("核查岗位按需读取通用规则", onDemandVerifier.includes("审计问题通用规则.md") && !onDemandVerifier.includes(writingRule));
ok("无 read 的写手继续收到详细规则全文", rulesInjectionFor(t, "section-writer", false).includes(commonRule));
ok("人读件复核岗位获得写作规范冻结路径", rulesInjectionFor(t, "qa-gatekeeper", true).includes("rules-bundle/files/docs/sop/交付物写作规范.md"));

const legacy = mkdtempSync(join(tmpdir(), "rules-bundle-legacy-"));
const legacyBundle = ensureRulesBundle(legacy);
const legacyManifest = legacyBundle.manifest;
legacyManifest.files = legacyManifest.files.filter((file) => file.key !== "docs/sop/审计共同底线.md");
rmSync(join(legacy, BUNDLE_DIR, "files", "docs", "sop", "审计共同底线.md"));
writeFileSync(join(legacy, BUNDLE_DIR, "manifest.json"), JSON.stringify(legacyManifest));
ok("旧快照继续通过核对并按旧口径内联详细规则",
  verifyRulesBundle(legacy).ok && rulesInjectionFor(legacy, "report-writer", true).includes(writingRule));
rmSync(legacy, { recursive: true, force: true });

// ③ 篡改一个快照文件 → verify 报 mismatch 且 ensure 拒（ok:false，不静默重建）
const target = join(t, BUNDLE_DIR, "files", "agents", "verifier.md");
appendFileSync(target, "\n篡改行\n");
const v3 = verifyRulesBundle(t);
ok("篡改后 verify 报 mismatch 且点名该文件", !v3.ok && v3.mismatches.some((m) => m.key === "agents/verifier.md"));
const r3 = ensureRulesBundle(t);
ok("篡改后 ensure 返回 ok:false 且带 mismatches", !r3.ok && /失配/.test(r3.reason) && r3.mismatches.length >= 1);
ok("ensure 未静默重建（bundleHash 不复位、篡改行仍在）", readFileSync(target, "utf-8").includes("篡改行"));

// 塞入未登记文件同样算篡改
writeFileSync(join(t, BUNDLE_DIR, "files", "agents", "evil.md"), "冒名规则");
ok("未登记快照文件 → verify 报 mismatch", verifyRulesBundle(t).mismatches.some((m) => m.key === "agents/evil.md"));

rmSync(t, { recursive: true, force: true });
rmSync(empty, { recursive: true, force: true });
console.log(`\nrules-bundle-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
