import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { spawnPyCapture } from "../src/py-spawn.mjs"; // A1：显式装配（不靠缺省回落）
// C11 全链验收共享夹具（方案 §15.1）：合成资料装载、真实 Office 写出、假模型派发脚本。
// 全部输出标 TEST_ONLY；固定真值以 fixtures.manifest.json 为唯一来源。
import { spawnSync } from "node:child_process";
import { PY } from "../src/py-cmd.mjs";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { computeInputSetHash, renderReportOffice, inspectReportOffice } from "../src/report-review-contract.mjs";
import { humanConfirm } from "../src/gates.mjs";
import { writePaper } from "./xlsx-paper-fixture.mjs";
import { lightSummaryViaDispatch } from "./s2-light-summary-fixture.mjs";
import * as reg from "../src/materials-registry.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const FIXTURES = join(HERE, "fixtures", "synthetic");
export const E2E_OUT = join(HERE, "_artifacts", "synthetic", "e2e");
export const MANIFEST = JSON.parse(readFileSync(join(FIXTURES, "fixtures.manifest.json"), "utf-8"));
export const TRUTH = MANIFEST.fixedTruth;
export const sha = (b) => createHash("sha256").update(b).digest("hex");
export const shaFile = (p) => sha(readFileSync(p));

/** 物化 fixtures（真实 Python 建 XLSX/PDF；幂等） */
export function buildFixtures() {
  const r = spawnSync("node", [join(FIXTURES, "build-fixtures.mjs")], { encoding: "utf-8", timeout: 180_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`build-fixtures 失败：${r.stdout}${r.stderr}`);
  return JSON.parse(r.stdout);
}

/** 把 fixtures 子集复制进项目 资料/（合成源全部自带 TEST_ONLY 标记） */
export function placeMaterials(projectRoot, rels) {
  const dst = join(projectRoot, "资料");
  mkdirSync(dst, { recursive: true });
  for (const rel of rels) {
    const src = join(FIXTURES, rel);
    if (!existsSync(src)) throw new Error(`fixture 缺失：${rel}（先跑 build-fixtures）`);
    copyFileSync(src, join(dst, rel.split("/").pop()));
  }
}

export const PROCUREMENT_ALL = MANIFEST.businesses.procurement.files.map((f) => f.path);
export const PROPERTY_ALL = MANIFEST.businesses.property.files.map((f) => f.path);

/** 项目名片（合成，TEST_ONLY） */
export function writeProjectCard(projectRoot, { name, unit, scope, period }) {
  mkdirSync(join(projectRoot, "project_profile"), { recursive: true });
  writeFileSync(join(projectRoot, "project_profile", "project_brief.md"), [
    `# 项目名片 · ${name}（TEST_ONLY 合成）`, "", "## 一、项目身份", "",
    `- 专项：${name}。`, `- 被审计单位：${unit}。`, `- 审计范围：${scope}。`, `- 审计期间：${period}。`, "",
  ].join("\n"), "utf-8");
}

/** 真实 DOCX 写出（python-docx；通知书等"模型产出"也要真 Office 件，方案 §15.1） */
export function writeRealDocx(outAbs, title, paras) {
  const code = `
import sys, json
from docx import Document
spec = json.loads(sys.stdin.read())
d = Document()
d.add_heading(spec["title"], 0)
for p in spec["paras"]: d.add_paragraph(p)
d.save(spec["out"])
print("ok")`;
  mkdirSync(dirname(outAbs), { recursive: true });
  const r = spawnSync(PY.cmd, [...PY.args, "-B", "-c", code], {
    input: JSON.stringify({ title, paras, out: outAbs }),
    encoding: "utf-8", timeout: 120_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  if (r.error) throw r.error;
  if (r.status !== 0 || !r.stdout.trim().endsWith("ok")) throw new Error(`docx 写出失败 ${outAbs}：${r.stdout}${r.stderr}`);
}

/** 真实通知书写出（通知书要素逐项齐备，签发日期留占位） */
export function writeNoticeDocx(outAbs, { projectName, unit, scope, period }) {
  writeRealDocx(outAbs, `专项审计通知书（${projectName}）`, [
    "TEST_ONLY 合成文书（C11 验收）——非真实项目文书",
    `项目名称：${projectName}`,
    `被审计单位：${unit}`,
    `审计范围和内容：${scope}`,
    `审计时间：${period}`,
    "需提供的资料及协助要求：按随附资料清单逐项提供，并指定联络人。",
    "审计组组长及成员名单：（合成测试，略）",
    "印章和签发日期：____（待人工签发时填实）",
  ]);
}

/** 可复现构建规范化：docx(zip) 条目时间戳钉平为固定值，字节随内容唯一确定（内容变则 hash 变） */
export function normalizeDocx(file) {
  const code = `
import sys, zipfile, shutil, json
src = sys.argv[1]; tmp = sys.argv[1] + ".norm"
FIXED = (2026, 1, 1, 0, 0, 0)
with zipfile.ZipFile(src, "r") as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
    for item in zin.infolist():
        data = zin.read(item.filename)
        item.date_time = FIXED
        zout.writestr(item, data)
shutil.move(tmp, src)
print("ok")`;
  const r = spawnSync(PY.cmd, [...PY.args, "-B", "-c", code, file], { encoding: "utf-8", timeout: 60_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  if (r.error) throw r.error;
  if (r.status !== 0 || !r.stdout.trim().endsWith("ok")) throw new Error(`docx 时间戳规范化失败 ${file}：${r.stdout}${r.stderr}`);
}

/** 假 host 公共 deps（Office 渲染面不注假=真实 Python；调度面全假模型） */
export function baseDeps(projectRoot, fakeDispatch, extra = {}) {
  return {
    openRun: async (rd, opts = {}) => ({
      ctx: {}, cwd: opts.cwd, runDir: rd, control: undefined,
      root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } },
      close: async () => {},
    }),
    dispatch: fakeDispatch,
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
    hrcGate: async () => ({ gate: "S2-hrc", pass: true, exitCode: 0, findings: [], output: "fake-hrc-pass" }), // e2e 不验人读机扫（hrc 有专项套件：s2-hrc-rework-test；合成草稿过真机扫只会误伤主线）
    spawnPy: spawnPyCapture, // A1 必需能力（真实 spawnPy 显式传入，行为同旧缺省回落）
    paperProbes: async () => [], // A1 必需能力桩（假探针零命中）
    // 实读链轻量摘要 seam：路由回假 dispatch 的 read 分支（回执/计数断言口径不变）
    lightSummary: lightSummaryViaDispatch(fakeDispatch),
    execProgram: async (run, spec) => {
      const s = await fakeDispatch(run, spec.agent, spec.input, { requestId: spec.jobId });
      return { ok: s.status === "done", settled: s, retries: 0 };
    },
    findLiveProgramTask: async () => undefined,
    answerText: async (run, settled) => settled.answer ?? "",
    reviewDeliverable: extra.reviewDeliverable,
    // S5 真实 Office 面（与 defaultDeps 同两函数；C11-OI-2：flow2-case CLI 生产 deps 缺这两件，S5 必炸——记 open-items）
    // renderReport 包一层可复现构建规范化：renderReportOffice 真渲染产出 docx 后，把 zip 条目时间戳钉平
    // （python-docx 写出带当前时间戳 → 每次渲染字节漂移 → C01 快照/G5 批次标签跨 run 永不命中；
    // 生产修复建议=render-report-docx.py 支持 SOURCE_DATE_EPOCH，记 C11-OI-3；本层不改生产文件）。
    renderReport: async (args) => {
      const r = await renderReportOffice(args);
      normalizeDocx(r.file);
      return r;
    },
    inspectReport: inspectReportOffice,
    inspect: async () => ({ state: "absent", conversationId: null, taskId: null, resultRef: null }), // C05 对账：无在飞请求
    retrospectiveOwner: "c11-op", // C10 复盘官归口人（合成）
    now: () => Date.now(),
    ...extra,
  };
}

export const okJson = (rid, agent, obj) => ({ agent, conversationId: `conv-${String(ridSafe(rid))}`, requestId: rid, status: "done", answer: JSON.stringify(obj) });
const ridSafe = (rid) => String(rid).replace(/[^\w-]+/g, "_").slice(0, 60) || "none";

/** 方案/附表文本（自然人读语言；避免机器词，须过人读机扫闸真跑） */
export const PLAN_TEXT = (title, programs) =>
  `# ${title}\n\n` + "本方案依据已实读资料编制，风险研判逐条挂阅读结论，程序设计含核对口径与抽样范围，责任到人。".repeat(8)
  + `\n\n三、审计重点及审计程序：${programs.map((p) => `${p.id} ${p.事项名称}`).join("、")}（明细见附表程序明细部分）。\n`;
export const APPENDIX_TEXT = (programs) =>
  "# 方案附表\n\n## 资料到位与阅读覆盖\n\n| 项 | 值 |\n|---|---|\n| 到位资料 | 已逐件通读 |\n\n## 程序执行明细\n\n"
  + programs.map((p) => `### ${p.id} ${p.事项名称}\n\n| 项 | 内容 |\n|---|---|\n| 核查思路 | 按业务链条方向核对一致性，关注跨期与异常 |\n| 验收口径 | 全量记录逐条有核对结论与依据，覆盖无空，异常单列 |\n`).join("\n");

/** 人审确认薄封装（与 pilot 同口径） */
export const confirmGate = (runDir, g, matter) =>
  syntheticGateConfirm(runDir, { stage: g === "G2" ? "S1" : g === "G1" ? "S2" : g === "G4" ? "S4" : "S5", g, matter, approver: "c11-op" }); // R1：合成可信通道（G6 自动解析精确绑定）

export { computeInputSetHash, writePaper };


// 仅在各隔离项目的S3缺口出现后提供；不预填新run答案，不动全局原始fixtures。
export const PROCUREMENT_SUPPLEMENT = [
  { file: "资料/HD002银行回单_补充.csv", text: "TEST_ONLY合成补件\n业务单号,核对结果\nPO-002,本期付款与原本期凭证一致，未见新增付款\n" },
  { file: "资料/乙供应商回函_补充.txt", text: `TEST_ONLY合成补件：截至2023年度期末，PO-002未付余额${Number(TRUTH["procurement.difference"]).toFixed(2)}，与原台账及凭证核对差额一致。仅确认余款状态，不改变原已登记事项。\n` },
];
export const PROPERTY_SUPPLEMENT = [
  { file: "资料/抄表员书面回复_M03_补充.txt", text: `TEST_ONLY合成补件：确认本期计量记录及期间，全量折算${Number(TRUTH["property.currentReceivableTotal"]).toFixed(2)}与台账一致。异常成因尚待证据核实，本回复不提供未经证实的解释。\n` },
];
export function provideS3Supplement(projectRoot, checkId, documents) {
  const gap = reg.readGapQueue(projectRoot).find((q) => q.checkId === checkId);
  if (!gap?.itemIds?.length) throw new Error(`合成缺口尚未关联资料条目：${checkId}`);
  for (const doc of documents) {
    mkdirSync(dirname(join(projectRoot, doc.file)), { recursive: true });
    writeFileSync(join(projectRoot, doc.file), doc.text, "utf-8");
  }
  for (const id of gap.itemIds) {
    const item = reg.get(projectRoot, id);
    if (item.status === "拟索取" && !reg.markRequested(projectRoot, id, { by: "C11合成测试实际发送" }).ok) throw new Error("合成资料发送登记失败");
    if (!reg.markReceived(projectRoot, id).ok) throw new Error("合成资料到位登记失败");
  }
}
