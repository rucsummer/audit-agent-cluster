// v0.8.2 修复件冒烟测试（只读盘外语义，临时目录走 os.tmpdir；不动盲测运行目录）
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

// ── 1. guard.mjs 三层口径（H5/M9/红线）
const g = await import("../src/guard.mjs");
ok("FORBIDDEN 拦写 pilot_it23", !!g.guardReason("C:/x/pilot_it23/结算单.xlsx"));
ok("FORBIDDEN 拦读 eval", !!g.guardReason("/repo/eval/report.md"));
ok("extracted/ 全员写保护", !!g.protectedWriteReason("p1/extracted/结算单_记录.jsonl"));
ok("project_profile/ 全员写保护", !!g.protectedWriteReason("p1/project_profile/brief.md"));
ok("analysis/ 不在写保护", !g.protectedWriteReason("p1/analysis/lanes/P02.md"));
ok("verifier 白名单内 verification/ 放行", !g.allowlistReason("verifier", "p1/verification/P02.review.md"));
ok("verifier 写 analysis/ 被拦", !!g.allowlistReason("verifier", "p1/analysis/lanes/P02.md"));
ok("qa 白名单外被拦", !!g.allowlistReason("qa-gatekeeper", "p1/analysis/issues.json"));
ok("qa 白名单内 qa/ 放行", !g.allowlistReason("qa-gatekeeper", "p1/qa/s7-exit.check.md"));
ok("无白名单 agent 不受③约束", !g.allowlistReason("project-scribe", "p1/analysis/issues.json"));
ok("makePathGuard(agent) 工厂产出具名扩展", !!g.makePathGuard("verifier")?.name?.includes("verifier"));

// ── 2. gates.mjs decide 跨位置查重（M12）
const { decide, listDecisions } = await import("../src/gates.mjs");
const t = mkdtempSync(join(tmpdir(), "v082-"));
const runDir = join(t, "runs/x"), proj = join(t, "proj");
mkdirSync(runDir, { recursive: true }); mkdirSync(proj, { recursive: true });
decide(runDir, { d: "D-TEST-1", stage: "S1", text: "runDir 账本" });
decide(proj, { d: "D-TEST-2", stage: "S1", text: "项目根旧账本" }); // 模拟历史双位置
let dupHit = false;
try { decide(runDir, { d: "D-TEST-2", stage: "S1", text: "换位置重号" }, { alsoCheck: [proj] }); }
catch (e) { dupHit = /已存在/.test(e.message); }
ok("alsoCheck 跨位置拦重号", dupHit);
ok("listDecisions 合并两位置", listDecisions(runDir, { alsoCheck: [proj] }).length === 2);
ok("runDir 仍是唯一写位置（D-TEST-1 只落 runDir）",
  readFileSync(join(runDir, "盲测_decisions.jsonl"), "utf-8").includes("D-TEST-1") &&
  !readFileSync(join(proj, "盲测_decisions.jsonl"), "utf-8").includes("D-TEST-1"));

// ── 3. deliverables.mjs mintId 进程内在途登记（H2）
const d = await import("../src/deliverables.mjs");
const emptyRoot = mkdtempSync(join(tmpdir(), "v082m-"));
const m1 = d.mintId("M", { root: emptyRoot });
const m2 = d.mintId("M", { root: emptyRoot });
const m3 = d.mintId("SUS", { root: emptyRoot });
const m4 = d.mintId("SUS", { root: emptyRoot });
ok(`同轮 M 不重号（${m1}→${m2}）`, m1 === "M-01" && m2 === "M-02");
ok(`同轮 SUS 不重号（${m3}→${m4}）`, m3 === "SUS-001" && m4 === "SUS-002");

// ── 4. agents.mjs 装载 WARN + orchestrator 退役（M6/M7）
const a = await import("../src/agents.mjs");
const agents = a.loadAgents();
ok("orchestrator 不在装载清单（13 个 = 原 14 件 − orchestrator，含复盘官）", !("audit-orchestrator" in agents) && Object.keys(agents).length === 13);
ok("verifier 契约工具经映射存活", agents["verifier"].tools.length > 0);

// ── 5. verify-chain.mjs 接口
const vc = await import("../src/verify-chain.mjs");
ok("dispatchVerifyGroups 导出函数", typeof vc.dispatchVerifyGroups === "function");

// ── 6. discipline-gates 单源 + env 覆盖（M11）
const dg = await import("../src/discipline-gates.mjs");
ok("TOOLS_DIR 导出", typeof dg.TOOLS_DIR === "string" && dg.TOOLS_DIR.length > 0);
ok("REPO1 导出", typeof dg.REPO1 === "string" && dg.REPO1.length > 0);
process.env.AUDIT_TOOLS_DIR = "D:/override/tools";
const dg2 = await import("../src/discipline-gates.mjs?env=1");
ok("AUDIT_TOOLS_DIR 环境变量可覆盖", dg2.TOOLS_DIR === "D:/override/tools");

rmSync(t, { recursive: true, force: true }); rmSync(emptyRoot, { recursive: true, force: true });
console.log(`\n冒烟结果：${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
