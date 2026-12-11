// V3 施工测试汇总器（方案 C00/C11）：显式枚举基线套件与 C01—C11 新增测试，
// 按各测试原有运行方式 spawn 子进程（node / node --test / npm test），
// 逐套件落日志，缺文件或空测试集退出非零。
// 若存在 analysis/implementation-v3/C00/baseline.json，按基线区分「已有失败/新回归/环境缺失」。
// 用法：node scripts/test-synthetic.mjs（文件名历史遗留，与项目代号无关） [--json <输出路径>] [--only <逗号分隔名>]
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]):\//, "$1:/")), "..");
const DEFAULT_LOGDIR = path.join(repo, "analysis/implementation-v3/C00/logs/aggregator");
const BASELINE = path.join(repo, "analysis/implementation-v3/C00/baseline.json");

// mode: plain=node <file>；tap=node --test <file>；npm=npm test
const MANIFEST = [
  // ── 基线旧套件（C00 清单 + 后续任务引用的相邻套件）──
  { name: "npm-test", mode: "npm", origin: "baseline" },
  { name: "control-lease", mode: "plain", file: "tests/control-lease-test.mjs", origin: "baseline" },
  { name: "guardrails", mode: "tap", file: "tests/guardrails-test.mjs", origin: "baseline" },
  { name: "s2-hrc-rework", mode: "plain", file: "tests/s2-hrc-rework-test.mjs", origin: "baseline" },
  { name: "s4-rework", mode: "plain", file: "tests/s4-rework-test.mjs", origin: "baseline" },
  { name: "s4-defect-triage", mode: "plain", file: "tests/s4-defect-triage-test.mjs", origin: "s4-triage" },
  { name: "flow2-s5-selftest", mode: "plain", file: "scripts/flow2-s5-selftest.mjs", origin: "baseline" },
  { name: "flow2-s3-selftest", mode: "plain", file: "scripts/flow2-s3-selftest.mjs", origin: "baseline" },
  { name: "flow2-s4-selftest", mode: "plain", file: "scripts/flow2-s4-selftest.mjs", origin: "baseline" },
  { name: "job-ledger", mode: "plain", file: "tests/job-ledger-test.mjs", origin: "baseline" },
  { name: "program-task", mode: "plain", file: "tests/program-task-test.mjs", origin: "baseline" },
  { name: "flow2-pilot-selftest", mode: "plain", file: "scripts/flow2-pilot-selftest.mjs", origin: "baseline" },
  // ── C01 最终文件绑定 ──
  { name: "artifact-snapshot-v3", mode: "tap", file: "tests/artifact-snapshot-v3.test.mjs", origin: "C01" },
  { name: "s2-final-files-v3", mode: "tap", file: "tests/s2-final-files-v3.test.mjs", origin: "C01" },
  // ── C02 严格报告复核 ──
  { name: "report-review-contract-v3", mode: "tap", file: "tests/report-review-contract-v3.test.mjs", origin: "C02" },
  { name: "s5-final-report-v3", mode: "tap", file: "tests/s5-final-report-v3.test.mjs", origin: "C02" },
  // ── C03 事实/素材版本审改（含 §3.1 权威事件视图）──
  { name: "issue-change-v3", mode: "tap", file: "tests/issue-change-v3.test.mjs", origin: "C03" },
  { name: "issue-change-recovery-v3", mode: "tap", file: "tests/issue-change-recovery-v3.test.mjs", origin: "C03" },
  { name: "issue-view-v3", mode: "tap", file: "tests/issue-view-v3.test.mjs", origin: "C03" },
  // ── C04 权限/单写者（含 §3.3 控制上下文、§3.4 可信人工授权）──
  { name: "final-path-policy-v3", mode: "tap", file: "tests/final-path-policy-v3.test.mjs", origin: "C04" },
  { name: "control-context-v3", mode: "tap", file: "tests/control-context-v3.test.mjs", origin: "C04" },
  { name: "human-authorization-v3", mode: "tap", file: "tests/human-authorization-v3.test.mjs", origin: "C04" },
  // ── C05 可重放任务队列 ──
  { name: "job-consumer-v3", mode: "tap", file: "tests/job-consumer-v3.test.mjs", origin: "C05" },
  // ── C06 宿主恢复/依赖 ──
  { name: "program-dependencies-v3", mode: "tap", file: "tests/program-dependencies-v3.test.mjs", origin: "C06" },
  { name: "host-recovery-v3", mode: "tap", file: "tests/host-recovery-v3.test.mjs", origin: "C06" },
  // ── C07 整案与跨段返工 ──
  { name: "flow2-case-v3", mode: "tap", file: "tests/flow2-case-v3.test.mjs", origin: "C07" },
  { name: "flow2-cross-rework-v3", mode: "tap", file: "tests/flow2-cross-rework-v3.test.mjs", origin: "C07" },
  // ── C08 通用资料/依据 ──
  { name: "intake-profile-v3", mode: "tap", file: "tests/intake-profile-v3.test.mjs", origin: "C08" },
  { name: "policy-applicability-v3", mode: "tap", file: "tests/policy-applicability-v3.test.mjs", origin: "C08" },
  { name: "rule-scope-v3", mode: "tap", file: "tests/rule-scope-v3.test.mjs", origin: "C08" },
  // ── C09 齐套/流水复核 ──
  { name: "delivery-closure-v3", mode: "tap", file: "tests/delivery-closure-v3.test.mjs", origin: "C09" },
  { name: "s4-stream-review-v3", mode: "tap", file: "tests/s4-stream-review-v3.test.mjs", origin: "C09" },
  // ── C10 费用/复盘 ──
  { name: "flow2-telemetry-v3", mode: "tap", file: "tests/flow2-telemetry-v3.test.mjs", origin: "C10" },
  { name: "retrospective-dispatch-v3", mode: "tap", file: "tests/retrospective-dispatch-v3.test.mjs", origin: "C10" },
  // ── C11 全链验收 ──
  { name: "flow2-e2e-v3", mode: "tap", file: "tests/flow2-e2e-v3.test.mjs", origin: "C11" },
  { name: "flow2-fault-matrix-v3", mode: "tap", file: "tests/flow2-fault-matrix-v3.test.mjs", origin: "C11" },
  // ── 合并落地（merge 方案 §7/§8）：合并语义 + 受控 amend 接合 + 主仓既有 amend 回归 ──
  { name: "merge-pilot-semantics", mode: "tap", file: "tests/merge-pilot-semantics.test.mjs", origin: "MERGE" },
  { name: "merge-check-amend", mode: "tap", file: "tests/merge-check-amend.test.mjs", origin: "MERGE" },
  { name: "pi-ctl-amend", mode: "plain", file: "tests/pi-ctl-amend-test.mjs", origin: "MERGE" },
  // ── 历史实案修复回归 ──
  { name: "s1-facts-colon", mode: "tap", file: "tests/s1-facts-colon.test.mjs", origin: "REAL-DH" },
  { name: "materials-canonical", mode: "tap", file: "tests/materials-canonical.test.mjs", origin: "REAL-DH" },
  { name: "human-delivery", mode: "tap", file: "tests/human-delivery.test.mjs", origin: "REAL-DH" },
  { name: "s3-gap-render", mode: "tap", file: "tests/s3-gap-render.test.mjs", origin: "REAL-DH" },
  { name: "xlsx-logic-assembly", mode: "tap", file: "tests/xlsx-logic-assembly-test.mjs", origin: "REAL-DH" },
  { name: "scheduler-workstealing", mode: "tap", file: "tests/scheduler-workstealing-test.mjs", origin: "REAL-DH" },
  { name: "s3-subject-consequence-gate", mode: "tap", file: "tests/s3-subject-consequence-gate-test.mjs", origin: "REAL-DH" },
  // ── 本次合并逐行评审修复：新反例与相邻既有能力一并验收，不漏登记 ──
  { name: "materials-merge-regression", mode: "tap", file: "tests/materials-merge-regression.test.mjs", origin: "MERGE-REVIEW" },
  { name: "s1-template-regression", mode: "tap", file: "tests/s1-template-regression.test.mjs", origin: "MERGE-REVIEW" },
  { name: "s2-role-language-regression", mode: "tap", file: "tests/s2-role-language-regression.test.mjs", origin: "MERGE-REVIEW" },
  { name: "flow2-delivery-regression", mode: "tap", file: "tests/flow2-delivery-regression.test.mjs", origin: "MERGE-REVIEW" },
  { name: "s3-evidence-binding-regression", mode: "tap", file: "tests/s3-evidence-binding-regression.test.mjs", origin: "MERGE-REVIEW" },
  { name: "s3-idle-timeout-regression", mode: "plain", file: "tests/s3-idle-timeout-regression.test.mjs", origin: "MERGE-REVIEW" },
  { name: "s5-result-binding-regression", mode: "tap", file: "tests/s5-result-binding-regression.test.mjs", origin: "MERGE-REVIEW" },
  { name: "role-guard", mode: "plain", file: "tests/role-guard-test.mjs", origin: "MERGE-REVIEW" },
  { name: "materials-registry", mode: "plain", file: "tests/materials-registry-test.mjs", origin: "MERGE-REVIEW" },
  { name: "materials-columns", mode: "tap", file: "tests/materials-columns-test.mjs", origin: "MERGE-REVIEW" },
  { name: "flow2-selftest", mode: "plain", file: "scripts/flow2-selftest.mjs", origin: "MERGE-REVIEW" },
  // ── 完成契约（C1–C5）与 B3/B9＋闸序裁定回归（2026-11-28 补登记，原先只单跑不入聚合门禁）──
  { name: "completion-contract", mode: "tap", file: "tests/completion-contract.test.mjs", origin: "CONTRACT-B3B9" },
  { name: "s3-artifact-missing-recovery", mode: "tap", file: "tests/s3-artifact-missing-recovery.test.mjs", origin: "CONTRACT-B3B9" },
  // ── 完成契约（C6 实读登记面 / C7 大 JSON 分块截断根因）──
  { name: "read-registration", mode: "tap", file: "tests/read-registration-test.mjs", origin: "CONTRACT-C6C7" },
  { name: "s3-read-registration", mode: "tap", file: "tests/s3-read-registration.test.mjs", origin: "CONTRACT-C6C7" },
  { name: "s2-light-summary", mode: "tap", file: "tests/s2-light-summary-test.mjs", origin: "CONTRACT-C6C7" },
  { name: "json-artifact", mode: "tap", file: "tests/json-artifact-test.mjs", origin: "CONTRACT-C6C7" },
  // ── 2026-11-30 四支合并补登记（lossless-brief／guard-align／humanread-deliverables／conclusion-model 新增套件，不漏登记）──
  { name: "s2-lossless-brief", mode: "tap", file: "tests/s2-lossless-brief-test.mjs", origin: "MERGE-20261130" },
  { name: "s2-domain-plan", mode: "tap", file: "tests/s2-domain-plan-test.mjs", origin: "MERGE-20261130" },
  { name: "human-read-deliverables", mode: "tap", file: "tests/human-read-deliverables.test.mjs", origin: "MERGE-20261130" },
  { name: "materials-human-view", mode: "tap", file: "tests/materials-human-view.test.mjs", origin: "MERGE-20261130" },
  { name: "conclusion-model", mode: "tap", file: "tests/conclusion-model-test.mjs", origin: "MERGE-20261130" },
  { name: "flow2-s3-split", mode: "tap", file: "tests/flow2-s3-split-test.mjs", origin: "MERGE-20261130" },
  { name: "normalize-check", mode: "tap", file: "tests/normalize-check-test.mjs", origin: "MERGE-20261130" },
  { name: "gap1-stable-jobid", mode: "tap", file: "tests/gap1-stable-jobid-regression.test.mjs", origin: "GAPFIX-A" },
  { name: "gap2-supersede-fragment", mode: "tap", file: "tests/gap2-supersede-fragment-regression.test.mjs", origin: "GAPFIX-A" },
  { name: "gap3-evidence-pure-path", mode: "tap", file: "tests/gap3-evidence-pure-path-regression.test.mjs", origin: "GAPFIX-A" },
  { name: "gap4-rework-idle-watchdog", mode: "tap", file: "tests/gap4-rework-idle-watchdog-regression.test.mjs", origin: "GAPFIX-A" },
  { name: "gap5-issue-number-reuse", mode: "tap", file: "tests/gap5-issue-number-reuse-regression.test.mjs", origin: "GAPFIX-A" },
  { name: "delivery-redesign", mode: "tap", file: "tests/delivery-redesign-test.mjs", origin: "DELIVERY-C" }, // 批C合并补登记（批C新增套件原未入聚合门禁，只增不减）
  { name: "layer2-extraction-rework", mode: "tap", file: "tests/layer2-extraction-rework.test.mjs", origin: "LAYER2-B5" }, // Layer2 残余重提闭环（设计稿§4，2026-12-04）：缺陷→重提job/park/非抢占FIFO/checkpoint续跑/稳定jobId/孤儿收尸/有界/重提率/通用性
  { name: "natureclue-ab", mode: "tap", file: "tests/natureclue-ab-regression.test.mjs", origin: "NATURE-CLUE" }, // 定性线索 natureClue A/B 实证（2026-12-04 用户审准：旧片段字节不变/新片段三侧线索流转/发现层提示词条件渲染；基线 21fe013 不在仓即 skip）
  { name: "gap4-rootfix-model-activity", mode: "tap", file: "tests/gap4-rootfix-model-activity-regression.test.mjs", origin: "GAPFIX-ROOT" }, // gap④根治（判活信号增强·两时钟）补登记，只增不减
  // ── 正确性整改批（R1-R9，只增不减）──
  { name: "correctness-a1-telemetry", mode: "tap", file: "tests/correctness-a1-telemetry.test.mjs", origin: "CORRECTNESS-B1" }, // A1 装配单源+入口能力核验+整案零问题显式传参+py 期限收口；第 0 步计量（排队/模型/缓存/重试/人审/429/汇总报告）
  { name: "correctness-a2-approval-binding", mode: "tap", file: "tests/correctness-a2-approval-binding.test.mjs", origin: "CORRECTNESS-B1" }, // A2 有效来源排除作废号＋G2/G4 快照绑定＋G6 绑定报告版本与确切 G5＋人工确认接可信授权
  { name: "correctness-a3-quality-chain", mode: "tap", file: "tests/correctness-a3-quality-chain.test.mjs", origin: "CORRECTNESS-B1" }, // A3 段级双复核链（S1/S2 verifier+QA、S4 FD 复核、S5 QA）＋人读机扫预算耗尽阻断
  { name: "correctness-a4-summary-rules", mode: "tap", file: "tests/correctness-a4-summary-rules.test.mjs", origin: "CORRECTNESS-B1" }, // A4 规则冻结（岗位快照同源）＋S2 摘要恢复（身份绑定/逐件持久化/对账/定位账本）
  { name: "correctness-a5-blackboard", mode: "tap", file: "tests/correctness-a5-blackboard.test.mjs", origin: "CORRECTNESS-B1" }, // A5 黑板写入边界（受控追加入口/幂等/临界区/证否与证据强制/覆盖写拦截）
  { name: "correctness-b-scheduling", mode: "tap", file: "tests/correctness-b-scheduling.test.mjs", origin: "CORRECTNESS-B1" }, // B：S4 三个局部等待点（复核槽就绪后领取/编制工位即释/FD 有界并行）调度反例与保序
  { name: "correctness-r1-trusted", mode: "tap", file: "tests/correctness-r1-trusted.test.mjs", origin: "CORRECTNESS-R1" }, // R1：可信人工批准 fail-closed（缺凭据/错绑/撤销/错门/错版本/非可信 blanket/testOnly 边界；全部经最终消费入口）
  { name: "correctness-r2-zero-coverage", mode: "tap", file: "tests/correctness-r2-zero-coverage.test.mjs", origin: "CORRECTNESS-R1" }, // R2：证实问题缺片段＝账实不符阻断（整案装配＋S4 自身双层）；suspect/未执行显形；合法零问题保留
  { name: "correctness-r7-acceptance-chain", mode: "tap", file: "tests/correctness-r7-acceptance-chain.test.mjs", origin: "CORRECTNESS-R1" }, // R7：统一验收链——历史阻断缺陷现行版本复验闭合/回执无效不闭合/版本换号旧回执不冒充（QA-only 含 S5 形）
  { name: "correctness-r8-cleanup", mode: "tap", file: "tests/correctness-r8-cleanup.test.mjs", origin: "CORRECTNESS-R1" }, // R8：py-spawn 终止确认退出（killConfirmed/killUnconfirmed 显形，不按名全局杀）＋人审计量按版本/轮次/决定身份去重
  { name: "correctness-r9-review-fixes", mode: "tap", file: "tests/correctness-r9-review-fixes.test.mjs", origin: "CORRECTNESS-R1" }, // R9：独立聚焦复核裁出 1阻断+4重要项修复反例（stream防崩/复用resultFp/S5QA作用域闭合/BATCH_PREFIX/guard组合旁路）
  { name: "correctness-f1-realtest-followups", mode: "tap", file: "tests/correctness-f1-realtest-followups.test.mjs", origin: "CORRECTNESS-R1" }, // F1：三件实测后续根因修（agg inline结论防上下文溢出/S1占位语去内部代号/域粒度禁mega域）
  { name: "t13-leaf-decompose", mode: "tap", file: "tests/t13-leaf-decompose.test.mjs", origin: "MERGE-T13-LEAF" }, // T13 叶子写手 map-reduce 动态拆合（超密程序收敛，feat/t13-leaf-decompose 712ce3c 并入，补注册）
];

function parseArgs(argv) {
  const out = { json: null, only: null, logDir: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--json") out.json = argv[++i];
    else if (argv[i] === "--only") out.only = new Set(argv[++i].split(","));
    else if (argv[i] === "--log-dir") out.logDir = argv[++i]; // 合并整合树新增：日志目录可重定向，不覆写旧证据
  }
  return out;
}

function loadBaselineStatuses() {
  try {
    const j = JSON.parse(readFileSync(BASELINE, "utf8"));
    const m = new Map();
    for (const r of j.results ?? []) m.set(r.name, r.exitCode);
    return m;
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv);
// --log-dir 显式传值则全部日志/默认 latest 落该目录（不覆写 C00 旧证据）；缺省保持原 C00 路径
const LOGDIR = args.logDir ? path.resolve(args.logDir) : DEFAULT_LOGDIR;
mkdirSync(LOGDIR, { recursive: true });
const baseline = loadBaselineStatuses();
const entries = MANIFEST.filter((e) => !args.only || args.only.has(e.name));
if (entries.length === 0) {
  console.error("[test-suite] 空测试集：--only 过滤后无匹配项");
  process.exit(2);
}

const results = [];
let hasFailure = false;
for (const e of entries) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let argv, shell = false;
  if (e.mode === "npm") { argv = "npm test"; shell = true; }
  else if (e.mode === "tap") argv = `node --test ${e.file}`;
  else argv = `node ${e.file}`;

  let status, exitCode = null, note = "";
  if (e.file && !existsSync(path.join(repo, e.file))) {
    status = "missing";
    note = `文件不存在：${e.file}（方案 ${e.origin} 新增，未建=未完成）`;
    hasFailure = true;
  } else {
    const r = spawnSync(argv, { cwd: repo, shell: true, encoding: "utf8", timeout: 60 * 60 * 1000 });
    exitCode = r.status ?? (r.error ? -1 : 1);
    const logPath = path.join(LOGDIR, `${e.name}.log`);
    writeFileSync(logPath, `$ ${argv}\nexit=${exitCode}\n\n${r.stdout ?? ""}\n${r.stderr ?? ""}`, "utf8");
    if (exitCode === 0) status = "pass";
    else {
      status = "fail";
      hasFailure = true;
      if (r.error?.code === "ETIMEDOUT") note = "超时（60min）";
    }
  }
  // 与 C00 基线对照分类：已有失败 / 新回归 / 环境缺失（基线无记录则不分类）
  let classification = null;
  if (baseline && status === "fail") {
    classification = baseline.get(e.name) === 0 ? "new-regression" : baseline.has(e.name) ? "pre-existing-failure" : "no-baseline-record";
  }
  results.push({ name: e.name, origin: e.origin, cmd: argv, status, exitCode, classification, note, durationSec: Math.round((Date.now() - t0) / 1000), startedAt });
  console.log(`[${status.toUpperCase().padEnd(7)}] ${e.name} (${e.origin}) exit=${exitCode ?? "-"} ${classification ?? ""} ${note}`);
}

const out = { tool: "test-suite", repo, generatedAt: new Date().toISOString(), totals: { pass: results.filter(r => r.status === "pass").length, fail: results.filter(r => r.status === "fail").length, missing: results.filter(r => r.status === "missing").length }, baselineLoaded: !!baseline, results };
const jsonPath = args.json ?? path.join(LOGDIR, "latest.json");
mkdirSync(path.dirname(jsonPath), { recursive: true });
writeFileSync(jsonPath, JSON.stringify(out, null, 2), "utf8");
console.log(`\n合计 pass=${out.totals.pass} fail=${out.totals.fail} missing=${out.totals.missing} -> ${path.relative(repo, jsonPath)}`);
process.exit(hasFailure ? 1 : 0);
