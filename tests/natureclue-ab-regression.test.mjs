// 定性线索 natureClue A/B 实证回归（2026-12-04 用户审准，feat/nature-clue）：
// 基线＝21fe013（v0.9.22，改动前 main）vs 工作区新代码，同一夹具两侧真管道对碰——
//   ① 旧式核查（无 natureClue）：frag-ISS-1.json / s3-checks.jsonl / 素材包 manifest 逐字节一致
//      （条件展开不写缺省键 → factsFp 不漂移，旧片段兼容）；
//   ② 新式核查（带 natureClue）：新代码片段/rec 三侧线索流转；旧代码同输入丢字段（改前无此通道）；
//   ③ 发现层提示词：无线索输入旧/新 buildFindingsMergePrompt / buildFindingPaperPrompt 逐字节一致
//      （jobId/inputHash 不漂移）；带线索输入新版渲染三侧白描＋定性参考，旧版无。
// 基线代码经 git archive 21fe013 落临时树（scripts/src/agents/规则层/package.json），node_modules junction 指本仓
// 同一 baseline（不装依赖）；git/基线提交/tar 不可用时 skip（不静默假通过）。
// 运行：node --test tests/natureclue-ab-regression.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { acquire } from "../src/control.mjs";
import * as newS3 from "../scripts/flow2-s3.mjs";
import * as newFM from "../src/findings-merge.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = resolve(HERE, "..");
const BASELINE = "21fe013"; // v0.9.22（natureClue 改动前 main）
const NOW = Date.UTC(2026, 11, 4, 12, 0, 0); // 固定时钟：rec.at / manifest.updatedAt 两侧一致

const EV = "evidence/核对明细.xlsx";
const PROGRAM = { id: "P001", 事项名称: "业务登记核对", 程序步骤: ["取台账", "勾稽流水"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01" };
const UNIT = { unitId: "P001-U1", programId: "P001", 单元内容: "x", 验收口径: "y", 产物: "z" };
// 合格 confirmed 夹具（gold 基准闸四件＋claims 挂证据；与 s3-selftest FOUR_STATE_CHECKS[0] 同口径，通用零项目词）
const BASE_CHECK = {
  checkId: "P001-C1", subject: "登记一致性", conclusion: "confirmed",
  process: "取台账全量与银行流水逐笔勾稽", logic: "3 份合同少记登记，差异可重算复现", basis: "台账.xlsx；银行对账单.xlsx",
  facts: "白描事实：A/B/C 三份合同少记合计 30 万元（2023 年度）",
  evidence: [{ file: EV }],
  trail: [{ read: "读 evidence/核对明细.xlsx 全量", conclusion: "差异可复现" }],
  detailTables: [{ table: "核对明细", rows: 1 }],
  subjectEntity: "被审计单位",
  negativeImpact: "被审计单位少记合计 30 万元，账面不完整",
  consequenceEvidence: "银行流水与台账逐笔勾稽：款项已到账但未入台账",
  benchmark: {
    basis: "每份合同实收金额应等于合同约定应收额，并据实登记入台账，逐份比对",
    source: "业务合同（2023 年度）", ref: "第 5 条第 2 款",
    quote: "承租方应于合同签订后十个工作日内足额缴纳，出租方应据实登记入账",
    claims: [{ claim: "A/B/C 三份合同少记合计 30 万元", evidence: EV }],
  },
};
const CLUE = {
  requirement: "《控制管理办法》第5条要求对该环节设置复核控制（原文摘录：经办与复核须分岗）",
  carrier: "业务台账设有「复核人」栏位",
  execution: "2023年度台账「复核人」栏位均为空，未见复核留痕",
};

function mkProject(root, runDir) {
  mkdirSync(join(root, "project_profile"), { recursive: true });
  mkdirSync(join(root, "deliverables"), { recursive: true });
  mkdirSync(join(root, "evidence"), { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ programs: [PROGRAM] }), "utf-8");
  writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify({ units: [UNIT] }), "utf-8");
  writeFileSync(join(root, EV), "natureclue-ab synthetic evidence only\n", "utf-8");
  // 明细行预落（模拟执行岗落盘件）：素材包过闸 → packFailures 空，排除临时目录绝对路径混入对碰
  mkdirSync(join(root, "materials", "ISS-P001-C1"), { recursive: true });
  writeFileSync(join(root, "materials", "ISS-P001-C1", "detail.jsonl"), JSON.stringify({ table: "核对明细", 合同: "A", 差额: 100000 }) + "\n", "utf-8");
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  if (!r.ok) throw new Error(r.reason);
}

/** 快照离线登记（走 registerChecks 真管道；jobId=manual-register:P001-U1 两侧恒同，时钟固定） */
async function register(mod, root, runDir, checks) {
  const snapDir = join(runDir, "flow2-s3-snaps");
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(snapDir, "exec-P001-U1.json"), JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: "P001-U1", checks, done: true }), "utf-8");
  return mod.registerUnitsFromSnapshots(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--register-unit", "P001-U1"], { now: () => NOW });
}

const fragPath = (root) => join(root, "issues", "frag-ISS-1.json");
const checksPath = (runDir) => join(runDir, "s3-checks.jsonl");
const manifestPath = (root) => join(root, "materials", "ISS-P001-C1", "manifest.json");

test("natureClue A/B：旧片段字节不变 / 新片段三侧线索流转 / 发现层提示词条件渲染", { timeout: 600_000 }, async (t) => {
  // ── 基线树提取（git archive 21fe013；不可用即 skip，不假通过）──
  const gitOk = spawnSync("git", ["cat-file", "-e", `${BASELINE}^{commit}`], { cwd: REPO }).status === 0;
  if (!gitOk) return t.skip(`基线提交 ${BASELINE} 不在本仓（浅克隆/异机）——A/B 跳过`);
  const tempOld = mkdtempSync(join(tmpdir(), "natureclue-ab-old-"));
  const tarPath = join(tempOld, "baseline.tar");
  const arc = spawnSync("git", ["archive", "--format=tar", "-o", tarPath, BASELINE, "scripts", "src", "agents", "规则层", "package.json"], { cwd: REPO });
  if (arc.status !== 0) return t.skip(`git archive 失败：${arc.stderr}`);
  // GNU tar 须 --force-local：否则把「C:」冒号当远程主机前缀；中文文件名 GNU tar 按 UTF-8 正确提取
  // （bsdtar 无 --force-local 且对 git archive 中文名解码失败——探测版本，GNU 加旗标，bsdtar 裸跑）。
  const tarVer = spawnSync("tar", ["--version"], { encoding: "utf-8" });
  const isGnuTar = /GNU tar/.test(String(tarVer.stdout ?? ""));
  const ext = spawnSync("tar", [...(isGnuTar ? ["--force-local"] : []), "-xf", tarPath.replaceAll("\\", "/"), "-C", tempOld.replaceAll("\\", "/")]); // MSYS GNU tar 不认反斜杠路径，统一 forward-slash
  if (ext.status !== 0) return t.skip(`tar 提取失败：${ext.stderr}`);
  // node_modules junction 指本仓同一 baseline（不装依赖；清理时先卸 junction 再删树，保 baseline）
  symlinkSync(join(REPO, "node_modules"), join(tempOld, "node_modules"), "junction");
  const work = mkdtempSync(join(tmpdir(), "natureclue-ab-work-"));
  try {
    const oldS3 = await import(pathToFileURL(join(tempOld, "scripts", "flow2-s3.mjs")).href);
    const oldFM = await import(pathToFileURL(join(tempOld, "src", "findings-merge.mjs")).href);

    // ── ① 旧式核查（无 natureClue）：旧代码 vs 新代码，三件逐字节一致 ──
    const rootOld = join(work, "old-noclue"); const runOld = join(work, "old-noclue-run");
    const rootNew = join(work, "new-noclue"); const runNew = join(work, "new-noclue-run");
    mkProject(rootOld, runOld); mkProject(rootNew, runNew);
    const rOld = await register(oldS3, rootOld, runOld, [BASE_CHECK]);
    const rNew = await register(newS3, rootNew, runNew, [BASE_CHECK]);
    assert.ok(rOld.ok && rNew.ok, "两侧登记均成功");
    assert.ok(readFileSync(fragPath(rootOld)).equals(readFileSync(fragPath(rootNew))), "旧式核查 frag-ISS-1.json 逐字节一致（factsFp 不漂移）");
    assert.ok(readFileSync(checksPath(runOld)).equals(readFileSync(checksPath(runNew))), "旧式核查 s3-checks.jsonl 逐字节一致（rec 条件展开不写缺省键）");
    assert.ok(readFileSync(manifestPath(rootOld)).equals(readFileSync(manifestPath(rootNew))), "旧式核查素材包 manifest 逐字节一致");

    // ── ② 新式核查（带 natureClue）：新代码三侧线索流转；旧代码同输入丢字段 ──
    const rootClue = join(work, "new-clue"); const runClue = join(work, "new-clue-run");
    mkProject(rootClue, runClue);
    const rClue = await register(newS3, rootClue, runClue, [{ ...BASE_CHECK, natureClue: CLUE }]);
    assert.ok(rClue.ok);
    const fragClue = JSON.parse(readFileSync(fragPath(rootClue), "utf-8"));
    assert.deepEqual(fragClue.natureClue, CLUE, "新片段 natureClue 三侧齐全随片段流转");
    const recClue = newS3.readChecks(runClue).get("P001|P001-C1");
    assert.deepEqual(recClue.natureClue, CLUE, "rec 同步透传（s3-checks.jsonl）");
    const rootOldClue = join(work, "old-clue"); const runOldClue = join(work, "old-clue-run");
    mkProject(rootOldClue, runOldClue);
    const rOldClue = await register(oldS3, rootOldClue, runOldClue, [{ ...BASE_CHECK, natureClue: CLUE }]);
    assert.ok(rOldClue.ok, "旧代码不拦未知字段（可选字段向前兼容）");
    assert.ok(!("natureClue" in JSON.parse(readFileSync(fragPath(rootOldClue), "utf-8"))), "旧代码片段丢线索（改前无此通道——本改动的增量所在）");

    // ── ③ 发现层提示词 A/B：无线索字节一致；带线索新版渲染、旧版无 ──
    const fragNoClue = JSON.parse(readFileSync(fragPath(rootNew), "utf-8"));
    const entriesNo = [{ issueId: "ISS-1", issue: { fragment: fragNoClue } }];
    assert.equal(oldFM.buildFindingsMergePrompt(entriesNo), newFM.buildFindingsMergePrompt(entriesNo), "无线索并归提示词旧/新逐字节一致（inputHash 不漂移）");
    const group = newFM.validateFindingsStructure({ groups: [{ aspect: "管理方面甲", findings: [{ title: "ISS-1 事项", narrative: "事项事实白描：账面记录与合同约定存在差异，差异双方与差异值见证据，负面影响为账实不符。", sourceIssues: ["ISS-1"] }] }] }, ["ISS-1"]).groups[0];
    const compiled = [{ issueId: "ISS-1", wpFile: "analysis/底稿/底稿_ISS-1_事项.xlsx" }];
    assert.equal(oldFM.buildFindingPaperPrompt(group, entriesNo, compiled), newFM.buildFindingPaperPrompt(group, entriesNo, compiled), "无线索问题底稿提示词旧/新逐字节一致");
    const entriesClue = [{ issueId: "ISS-1", issue: { fragment: fragClue } }];
    const mpNew = newFM.buildFindingsMergePrompt(entriesClue);
    assert.match(mpNew, /定性线索（三侧白描）/);
    assert.match(mpNew, /不重新读证据/);
    assert.match(mpNew, /定性类别仍归人工/);
    assert.ok(mpNew.includes(CLUE.requirement) && mpNew.includes(CLUE.carrier) && mpNew.includes(CLUE.execution), "三侧白描全文进并归提示词");
    assert.ok(!oldFM.buildFindingsMergePrompt(entriesClue).includes("定性线索"), "旧版并归提示词无线索段");
    const ppNew = newFM.buildFindingPaperPrompt(group, entriesClue, compiled);
    assert.match(ppNew, /定性参考（三侧白描线索/);
    assert.match(ppNew, /FD-1←ISS-1/);
    assert.match(ppNew, /待定性/);
    assert.ok(!oldFM.buildFindingPaperPrompt(group, entriesClue, compiled).includes("定性参考（三侧白描线索"), "旧版底稿提示词无线索段");
  } finally {
    // 先卸 junction（保 baseline 不被递归删除），再清临时树
    try { if (existsSync(join(tempOld, "node_modules"))) rmSync(join(tempOld, "node_modules")); } catch { /* junction 卸载失败不掩真实断言结果 */ }
    rmSync(tempOld, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }
});