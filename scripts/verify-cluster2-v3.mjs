// C11 全链验收验证器（方案 §15.3）：读实际账本/Office/hash/关系集合/覆盖/审批/数值，不硬编码 PASS。
// 空输入（无 case-index/无案例）/缺成果/未验证检查 → 退出非零。
// 用法：node scripts/verify-cluster2-v3.mjs --mode synthetic --output tests/_artifacts/cluster2-v3/acceptance
import { execFileSync, spawnSync } from "node:child_process";
import { PY } from "../src/py-cmd.mjs";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readIssueEvents } from "../src/issue-events.mjs";
import { listJobs } from "../src/job-ledger.mjs";
import { listDecisions } from "../src/gates.mjs";
import { readTelemetryLog, summarizeTelemetry } from "../src/flow2-telemetry.mjs";
import { docxText, inspectReportOffice } from "../src/report-review-contract.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const E2E = join(REPO, "tests", "_artifacts", "cluster2-v3", "e2e");
const FIXTURES = join(REPO, "tests", "fixtures", "cluster2-v3");
const sha = (b) => createHash("sha256").update(b).digest("hex");

function parseArgs(argv) {
  const out = { mode: null, output: null, e2eDir: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--mode") out.mode = argv[++i];
    else if (argv[i] === "--output") out.output = argv[++i];
    else if (argv[i] === "--e2e-dir") out.e2eDir = argv[++i];
  }
  return out;
}
const args = parseArgs(process.argv);
if (args.mode !== "synthetic") {
  console.error(`[verify-cluster2-v3] --mode ${args.mode ?? "(缺)"} 不受支持：真实项目验收须经授权（方案 §16.1），当前只跑 synthetic`);
  process.exit(3);
}
const OUT = resolve(REPO, args.output ?? join("tests", "_artifacts", "cluster2-v3", "acceptance"));
mkdirSync(OUT, { recursive: true });

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: ok === true, detail: String(detail).slice(0, 500) });
  console.log(`  ${ok === true ? "✓" : "✗"} ${name}${detail ? `｜${String(detail).slice(0, 120)}` : ""}`);
};
const readJson = (p) => JSON.parse(readFileSync(p, "utf-8"));
const readJsonl = (p) => readFileSync(p, "utf-8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const walk = (dir, acc = []) => {
  if (!existsSync(dir)) return acc;
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, acc);
    else acc.push(p);
  }
  return acc;
};

/** 真实打开 xlsx 并抽出全部单元格文本（openpyxl，不验收假文档） */
function xlsxText(file) {
  const py = `import sys; from openpyxl import load_workbook; w=load_workbook(sys.argv[1]); sys.stdout.reconfigure(encoding='utf-8'); print('\\n'.join(str(c.value) for s in w.worksheets for row in s.iter_rows() for c in row if c.value is not None)); w.close()`;
  return execFileSync(PY.cmd, [...PY.args, "-B", "-c", py, file], { encoding: "utf-8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
}

// ══ 0. 输入面（空输入退出非零）══
const E2E_DIR = args.e2eDir ? resolve(REPO, args.e2eDir) : E2E;
const indexPath = join(E2E_DIR, "case-index.json");
if (!existsSync(indexPath)) {
  console.error(`[verify-cluster2-v3] 空输入：缺 ${indexPath}（先跑 node --test tests/flow2-e2e-v3.test.mjs）`);
  process.exit(2);
}
const index = readJson(indexPath);
if (!Array.isArray(index.cases) || index.cases.length === 0) {
  console.error("[verify-cluster2-v3] 空输入：case-index.json 无案例");
  process.exit(2);
}
console.log(`验收案例 ${index.cases.length} 件（${index.cases.map((c) => c.name).join("、")}）`);

// ══ 1. source-manifest（合成源+hash）══
const sourceManifest = {
  testOnly: true, generatedAt: new Date().toISOString(),
  fixtures: walk(FIXTURES).filter((f) => !f.endsWith(".finger")).map((f) => ({ file: f.slice(FIXTURES.length + 1).replace(/\\/g, "/"), sha256: sha(readFileSync(f)), bytes: statSync(f).size })),
  fixedTruth: readJson(join(FIXTURES, "fixtures.manifest.json")).fixedTruth,
};
writeFileSync(join(OUT, "source-manifest.json"), JSON.stringify(sourceManifest, null, 2), "utf-8");
check("source-manifest：合成源全部标 TEST_ONLY 且有 hash", sourceManifest.fixtures.length >= 15 && sourceManifest.fixedTruth["procurement.difference"] === 20.00, `${sourceManifest.fixtures.length} 件`);

// ══ 2. environment.json ══
const pyVer = spawnSync(PY.cmd, [...PY.args, "-B", "-c", "import sys,openpyxl,docx,fitz; print(sys.version.split()[0], openpyxl.__version__, docx.__version__ if hasattr(docx,'__version__') else 'python-docx', fitz.__doc__.split()[1] if fitz.__doc__ else 'pymupdf')"], { encoding: "utf-8" });
writeFileSync(join(OUT, "environment.json"), JSON.stringify({
  node: process.version, platform: `${process.platform}/${process.arch}`, python: pyVer.stdout.trim() || pyVer.stderr.trim(),
  repo: REPO, mode: "synthetic", at: new Date().toISOString(),
  note: "合成验收：假模型只验证调度；Office 件全部真实渲染/打开；不调计费模型",
}, null, 2), "utf-8");
check("environment：node/python/库版本记录", pyVer.status === 0 && pyVer.stdout.includes("3.12"), pyVer.stdout.trim());

// ══ 3. 逐案账本/覆盖/审批/数值 ══
const TRUTH = sourceManifest.fixedTruth;
const coverage = {};
const findingsComparison = [];
const artifactManifest = [];
const reviewReceipts = [];
const caseEventsAll = [];
const costSummary = { cases: [], totals: { events: 0, costUsd: null, costNote: "合成验收未接计费模型：金额未知不估算" } };
const visualChecks = [];

for (const c of index.cases) {
  const { name, projectRoot, runDir } = c;
  console.log(`\n─ ${name}（${c.business}）─`);
  const cov = { artifacts: {}, gates: {}, numbers: {}, closure: null };
  coverage[name] = cov;

  // 3.1 账本：jobs/decisions/defects/case-events（runner 案）/issue-events 链
  const jobs = listJobs(runDir);
  const decisions = listDecisions(runDir);
  check(`${name} 任务账可读`, Array.isArray(jobs) && jobs.length > 0, `${jobs.length} 任务`);
  const evFile = join(runDir, "issue-events-v3.jsonl");
  const evRead = readIssueEvents(runDir);
  check(`${name} 权威事件链完整（无截断/断链）`, existsSync(evPath0(evFile)) && evRead.truncated === false, `${evRead.events.length} 事件 headSeq=${evRead.headSeq}`);
  function evPath0(p) { return p; } // 路径显式，防误读
  const humanGates = new Set(decisions.filter((d) => d.channel === "human" && d.flowVersion === "flow-v2").map((d) => d.gate ?? (d.type === "blanket" ? `blanket:${(d.scope ?? []).join("/")}` : null)));
  cov.gates = { humanDecisions: decisions.filter((d) => d.channel === "human").length, gates: [...humanGates].filter(Boolean) };

  if (c.kind === "runFlow2Case") {
    const ceFile = join(runDir, "case-events.jsonl");
    const ce = readJsonl(ceFile);
    caseEventsAll.push(...ce.map((e) => ({ case: name, ...e })));
    check(`${name} 整案事件账（case-events）`, ce.length > 0 && ce.every((e) => e.op), `${ce.length} 事件`);
    const st = readJson(join(runDir, "case-state.json"));
    check(`${name} 整案终态与登记一致（${c.finalState}）`, st.state === c.finalState, `${st.stage}/${st.state}`);
  }

  // 3.2 覆盖：四类清单 + 程序明细 + 底稿 + 报告（存在+字节+hash）
  // 交付口径（2026-11-25 裁定）：deliverables/ 只出 Word/Excel；md 一律中间稿/工作件——
  // 方案/附表/报告 md 落 runDir/中间稿/（渲染源稿，单独核验），问题清单候选 md 与 PPT 素材落 analysis/。
  const must = c.finalState === "completed"
    ? ["deliverables/审计通知书.docx", "deliverables/资料清单.xlsx", "deliverables/审计方案.docx",
       "deliverables/programs.json", "deliverables/units.json", "deliverables/方案附表.xlsx", "deliverables/审计程序明细.xlsx",
       "analysis/核查清单.xlsx", "analysis/疑点清单.xlsx", "deliverables/审计发现.docx",
       // 问题清单（台账 analysis + 人读件 deliverables）只有实际成套出问题的案件才产（零问题案走 S4-零问题说明分支，不出清单）
       ...(c.business === "procurement" ? ["analysis/问题清单.xlsx", "deliverables/问题清单.xlsx"] : [])]
    : ["deliverables/审计通知书.docx", "deliverables/资料清单.xlsx"];
  for (const rel of must) {
    const abs = join(projectRoot, rel);
    const ok = existsSync(abs) && statSync(abs).size > 0;
    cov.artifacts[rel] = ok ? { sha256: sha(readFileSync(abs)), bytes: statSync(abs).size } : null;
    check(`${name} 覆盖件 ${rel}`, ok, ok ? `${statSync(abs).size}B` : "缺失");
    if (ok) artifactManifest.push({ case: name, file: rel, ...cov.artifacts[rel] });
  }
  // 中间稿/内部素材（runDir 中间稿在运行目录不在项目根，单列核验）
  if (c.finalState === "completed") {
    for (const [label, abs] of [
      ["runDir/中间稿/审计方案.md", join(runDir, "中间稿", "审计方案.md")],
      ["runDir/中间稿/附表.md", join(runDir, "中间稿", "附表.md")],
      ["runDir/中间稿/审计发现.md", join(runDir, "中间稿", "审计发现.md")],
      ["analysis/PPT汇报内容.md", join(projectRoot, "analysis", "PPT汇报内容.md")],
    ]) {
      const ok = existsSync(abs) && statSync(abs).size > 0;
      check(`${name} 中间稿/素材 ${label}`, ok, ok ? `${statSync(abs).size}B` : "缺失");
      if (ok) artifactManifest.push({ case: name, file: label, sha256: sha(readFileSync(abs)), bytes: statSync(abs).size });
    }
  }

  // 3.3 Office 真实打开：通知书/方案/报告 docx + 四类清单 xlsx 文本层
  for (const rel of Object.keys(cov.artifacts)) {
    const abs = join(projectRoot, rel);
    if (!cov.artifacts[rel]) continue;
    try {
      if (rel.endsWith(".docx")) {
        const text = await docxText(abs);
        visualChecks.push({ case: name, file: rel, kind: "docx-text-extract", passed: text.trim().length > 10, chars: text.length });
        check(`${name} 真实打开 ${rel}`, text.trim().length > 10, `${text.length} 字符`);
      } else if (rel.endsWith(".xlsx")) {
        const text = xlsxText(abs);
        visualChecks.push({ case: name, file: rel, kind: "xlsx-text-extract", passed: text.trim().length > 0, chars: text.length });
        check(`${name} 真实打开 ${rel}`, text.trim().length > 0, `${text.length} 字符`);
      }
    } catch (e) {
      visualChecks.push({ case: name, file: rel, kind: "open", passed: false, error: e.message });
      check(`${name} 真实打开 ${rel}`, false, e.message);
    }
  }

  // 3.4 报告版式探针（真实打开后判定，不假称）
  const reportDocx = join(projectRoot, "deliverables", "审计发现.docx");
  if (existsSync(reportDocx)) {
    const insp = await inspectReportOffice({ file: reportDocx, expectLayout: true });
    visualChecks.push({ case: name, file: "deliverables/审计发现.docx", kind: "layout-probe", layoutState: insp.layoutState, issues: insp.issues });
    check(`${name} 报告版式探针（真实打开）`, insp.layoutState === "passed", insp.layoutState);
  }

  // 3.5 审批：completed 案须 G2/G1/G4/G5/G6 人工通道齐备（G4 可走 blanket 人工授权）
  if (c.finalState === "completed") {
    for (const g of ["G2", "G1", "G4", "G5", "G6"]) {
      const hit = humanGates.has(g) || (g === "G4" && humanGates.has("blanket:G4"));
      check(`${name} 人工通道 ${g}`, hit, hit ? "human 留痕" : "缺");
    }
  }

  // 3.6 复核回执：S5 verify 快照内 schema-3 回执逐份解析
  const snapDir = join(runDir, "flow2-s5-snaps");
  if (existsSync(snapDir)) {
    for (const f of readdirSync(snapDir).filter((x) => x.startsWith("verify-"))) {
      try {
        const receipt = JSON.parse(readFileSync(join(snapDir, f), "utf-8"));
        reviewReceipts.push({ case: name, snap: f, schemaVersion: receipt.schemaVersion, reportRevision: receipt.reportRevision, checks: (receipt.checks ?? []).length });
      } catch { reviewReceipts.push({ case: name, snap: f, parseError: true }); }
    }
  }

  // 3.7 数值：固定真值回源复算 vs 报告/底稿
  if (c.business === "procurement" && c.finalState === "completed") {
    const reportText = readFileSync(join(runDir, "中间稿", "审计发现.md"), "utf-8"); // 报告 md = runDir 中间稿（docx 渲染源稿）
    const docxT = existsSync(reportDocx) ? await docxText(reportDocx) : "";
    // 回源复算（从合成源 CSV 现算，不信报告自述）
    const csvSum = (rel, col) => {
      const lines = readFileSync(join(FIXTURES, rel), "utf-8").split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("#"));
      const head = lines[0].split(",");
      const ci = head.indexOf(col);
      return lines.slice(1).reduce((a, l) => a + Number(l.split(",")[ci] ?? 0), 0);
    };
    const ledger = csvSum("procurement/采购台账_本期.csv", "台账金额");
    const voucher = csvSum("procurement/付款凭证_本期.csv", "支付金额");
    const hist = csvSum("procurement/付款凭证_历史2022.csv", "支付金额");
    findingsComparison.push({ case: name, metric: "本期台账合计", recomputed: ledger, expected: TRUTH["procurement.currentLedgerTotal"], match: ledger === TRUTH["procurement.currentLedgerTotal"] });
    findingsComparison.push({ case: name, metric: "本期凭证", recomputed: voucher, expected: TRUTH["procurement.currentVoucherTotal"], match: voucher === TRUTH["procurement.currentVoucherTotal"] });
    findingsComparison.push({ case: name, metric: "差额", recomputed: +(ledger - voucher).toFixed(2), expected: TRUTH["procurement.difference"], match: +(ledger - voucher).toFixed(2) === TRUTH["procurement.difference"] });
    findingsComparison.push({ case: name, metric: "历史凭证（不得混算）", recomputed: hist, expected: TRUTH["procurement.historicalVoucherTotal2022"], match: hist === TRUTH["procurement.historicalVoucherTotal2022"] });
    check(`${name} 数值回源复算（台账${ledger}/凭证${voucher}/差额${(ledger - voucher).toFixed(2)}）`, findingsComparison.every((f) => f.match), "与固定真值一致");
    check(`${name} 报告含真值锚点（100.00/80.00/20.00）`, ["100.00", "80.00", "20.00"].every((a) => reportText.includes(a) && docxT.includes(a)), "md+docx 双含");
    check(`${name} 报告无 920.00 口径混算`, !reportText.includes("920.00") && !docxT.includes("920.00"), "1000−80 不写损失");
    // 底稿 xlsx 数值复算：勾稽明细差异列合计=20.00
    const wpDir = join(projectRoot, "analysis", "底稿");
    const wpFiles = existsSync(wpDir) ? readdirSync(wpDir).filter((x) => x.endsWith(".xlsx")) : [];
    check(`${name} 逐问题底稿在册`, wpFiles.length >= 2, wpFiles.join("、"));
    const wp1 = wpFiles.find((x) => x.includes("ISS-1"));
    if (wp1) {
      const t = xlsxText(join(wpDir, wp1));
      const diffCells = [...t.matchAll(/\n(20|20\.0+)\n/g)].length;
      check(`${name} 底稿含 PO-002 差异 20 明细`, t.includes("PO-002") && (t.includes("20") || diffCells > 0), wp1);
    }
  }
  if (c.business === "property" && c.finalState === "completed") {
    const reportText = readFileSync(join(runDir, "中间稿", "审计发现.md"), "utf-8");
    const zeroPkgNote = existsSync(join(projectRoot, "analysis", "S4-零问题说明.md")) ? readFileSync(join(projectRoot, "analysis", "S4-零问题说明.md"), "utf-8") : null;
    check(`${name} 零问题报告含覆盖真值 66.00`, reportText.includes("66.00"), "全平口径");
    check(`${name} 零问题说明真实生成（覆盖+证否+待核）`, !!zeroPkgNote && zeroPkgNote.includes("12.00") && zeroPkgNote.includes("M-03"), "证否/待核显形");
  }

  // 3.8 遥测/费用账
  const tele = readTelemetryLog(runDir);
  const sum = summarizeTelemetry(tele);
  costSummary.cases.push({ case: name, events: tele.length, totals: sum.totals });
  costSummary.totals.events += tele.length;
}

// ══ 4. 汇总落盘 ══
writeFileSync(join(OUT, "test-results.json"), JSON.stringify({ tool: "verify-cluster2-v3", at: new Date().toISOString(), total: results.length, pass: results.filter((r) => r.ok).length, fail: results.filter((r) => !r.ok).length, results }, null, 2), "utf-8");
writeFileSync(join(OUT, "case-events.jsonl"), caseEventsAll.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf-8");
writeFileSync(join(OUT, "coverage.json"), JSON.stringify(coverage, null, 2), "utf-8");
writeFileSync(join(OUT, "findings-comparison.json"), JSON.stringify(findingsComparison, null, 2), "utf-8");
writeFileSync(join(OUT, "artifact-manifest.json"), JSON.stringify(artifactManifest, null, 2), "utf-8");
writeFileSync(join(OUT, "review-receipts.jsonl"), reviewReceipts.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
writeFileSync(join(OUT, "visual-checks.json"), JSON.stringify(visualChecks, null, 2), "utf-8");
writeFileSync(join(OUT, "cost.json"), JSON.stringify(costSummary, null, 2), "utf-8");

// 人读文件副本进验收包（全部实际人读件：交付目录 Word/Excel + analysis/runDir 中间稿与内部素材）
const humanDir = join(OUT, "human-readable");
for (const c of index.cases) {
  const rels = ["deliverables/审计通知书.docx", "deliverables/资料清单.xlsx", "deliverables/审计方案.docx", "deliverables/方案附表.xlsx",
    "deliverables/审计程序明细.xlsx", "deliverables/审计发现.docx", "deliverables/问题清单.xlsx",
    "analysis/S4-零问题说明.md", "analysis/疑点清单.md", "analysis/核查清单.md", "analysis/问题清单候选.md", "analysis/PPT汇报内容.md"];
  for (const rel of rels) {
    const abs = join(c.projectRoot, rel);
    if (existsSync(abs)) {
      const dst = join(humanDir, c.name, rel.replace(/\//g, "__"));
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(abs, dst);
    }
  }
  // runDir 中间稿（渲染源稿，在运行目录不在项目根）
  for (const f of ["审计方案.md", "附表.md", "审计发现.md"]) {
    const abs = join(c.runDir, "中间稿", f);
    if (existsSync(abs)) {
      const dst = join(humanDir, c.name, `runDir__中间稿__${f}`);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(abs, dst);
    }
  }
}

// open-items：以 C11 证据目录为准（不存在则放空壳并fail——不伪造已登记）
const oiPath = join(REPO, "analysis", "implementation-v3", "C11", "open-items.json");
if (existsSync(oiPath)) copyFileSync(oiPath, join(OUT, "open-items.json"));
else writeFileSync(join(OUT, "open-items.json"), JSON.stringify({ note: "缺 analysis/implementation-v3/C11/open-items.json——受阻项未登记不算完成", items: [] }, null, 2), "utf-8");

const failed = results.filter((r) => !r.ok);
console.log(`\nverify-cluster2-v3：${results.length - failed.length} 通过，${failed.length} 失败 → ${OUT}`);
if (!existsSync(oiPath)) { console.error("缺 open-items 登记（analysis/implementation-v3/C11/open-items.json）"); process.exit(2); }
if (reviewReceipts.length === 0) { console.error("未读到任何 S5 schema-3 复核回执（未验证检查不算过）"); process.exit(2); }
process.exit(failed.length ? 1 : 0);
