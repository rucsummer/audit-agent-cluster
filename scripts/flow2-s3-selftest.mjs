// flow-v2 S3 核查执行 selftest（零模型：mkdtemp 夹具 + 假 host/假 dispatch，覆盖方案 §3.1 S3 行语义）
// 验收点：
//   三态分明  证实/证否/资料不足/疑点分别登记，疑点不进问题清单
//   证否留痕  证否必填排除依据+检索范围；缺即机读闸停线（fail-closed）
//   立即成套  confirmed 即 registerIssue（J08）——程序 2 派发失败时程序 1 的证实包已在册（不等全程序）
//   缺陷归口  质量缺陷进 defect-registry（与业务 ISS 身份分离，§5.1）
//   资料不足  挂主清单 demand + 阻塞任务记解阻条件，不强塞问题清单
//   零停点    全程零 reviewDeliverable 调用（S3 无 G）
//   幂等续跑  同命令重跑零重复派发、结论不翻倍
// 运行：node scripts/flow2-s3-selftest.mjs
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { PY } from "../src/py-cmd.mjs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { runFlow2S3, readChecks, validateCheck, buildExecSpec, nsShiftOf, registerUnitsFromSnapshots, parseReceipt, programFp } from "./flow2-s3.mjs";
import { createHash } from "node:crypto";
import { acquire } from "../src/control.mjs";
import { listJobs, getJob, submitJob, transitionJob } from "../src/job-ledger.mjs";
import { reviewDeliverable as realReview } from "../src/review.mjs";
import * as reg from "../src/materials-registry.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import { readSheetRows, whenXlsxIdle } from "../src/deliverables.mjs";
import { spawnSync } from "node:child_process";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "flow2-s3-"));
// confirmed/finding 成套必填字段最小集：trail 时序链 + 明细表声明（F-02 起机读闸强制）
// ＋ subjectEntity 主体标注（2026-11-24 实体优先闸，confirmed/finding 均必填）
// ＋ confirmed 的 negativeImpact / consequenceEvidence（2026-11-24 证据充分性闸）。
// 默认 negativeImpact 刻意不含「差异/多计/不符」等论断词与金额——否则进 gold 基准闸（src/benchmark-gate.mjs）
// 须另挂 benchmark；带真实差异/金额语义的夹具自行覆盖并补 benchmark（见 FOUR_STATE_CHECKS[0]）。
const PACK_MIN = {
  trail: [{ read: "读 evidence/核对明细.xlsx 全量", conclusion: "差异可复现" }], detailTables: [{ table: "核对明细", rows: 1 }],
  subjectEntity: "被审计单位",
  negativeImpact: "被审计单位自身控制运行失效，登记与审批义务未履行，存在合规风险",
  consequenceEvidence: "原始凭证与业务记录逐笔核对，控制失效已在实际业务记录中留下可追溯痕迹",
};

const mkProject = (name) => { const root = join(t, name); mkdirSync(join(root, "project_profile"), { recursive: true }); return root; };
// 仅由正向夹具显式落盘：不在 mkProject/dispatch 中自动补件、洗掉坏 fp 或救活未知证据。
// 内容是隔离临时根内的非空合成字节，不是真实原件/审批；省略 fp 让生产冻结，显式 fp 则实测全哈希。
const fixtureEvidence = (root, file, withFp = false) => {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `flow2-s3-selftest synthetic evidence only\n${file}\n`, "utf-8");
  return withFp ? { file, fp: createHash("sha256").update(readFileSync(path)).digest("hex") } : { file };
};
// 模块级常量（FOUR_STATE_CHECKS）里引用的合成证据没有局部 root，统一落这个模块级夹具根
const SHARED_FIXTURE_ROOT = mkProject("_shared-evidence");
const mkRun = (name, root) => {
  const runDir = join(t, `${name}-run`);
  mkdirSync(runDir, { recursive: true });
  const r = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
  if (!r.ok) throw new Error(r.reason);
  return runDir;
};
const PROGRAMS = (extra = []) => JSON.stringify({
  project_meta: {}, audit_scope: {},
  programs: [
    { id: "P001", 事项名称: "保证金收退核对", 程序步骤: ["取合同台账", "勾稽收退流水"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "核对明细", 抽样口径: "全量", 风险依据: "M-001", method_id: "AM-01" },
    { id: "P002", 事项名称: "采购程序符合性", 程序步骤: ["抽样检查审批链"], 数据需求: [], 责任角色: "contract-analyst", 预期证据: "审批记录", 抽样口径: "抽样", 风险依据: "M-002", method_id: "AM-02" },
    ...extra,
  ],
});
const writePrograms = (root, extra) => {
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), PROGRAMS(extra), "utf-8");
  return join(root, "deliverables", "programs.json");
};

const reviewCalls = [];
const mkDeps = (root, cfg = {}) => {
  const calls = { dispatch: [] };
  const fakeDispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    calls.dispatch.push({ agent, requestId: rid, prompt });
    if (rid.startsWith("flow2-s3:read:")) {
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ itemId: rid.slice(14), summary: "已通读全件：覆盖 2023 全年，关键数据与目录核对一致，无缺页。", limits: "无", done: true }) };
    }
    if (rid.startsWith("flow2-s3:exec:")) {
      const programId = rid.slice("flow2-s3:exec:".length).split(":")[0]; // jobId 带输入指纹，取程序段
      const checks = cfg.checksByProgram?.[programId] ?? [];
      if (cfg.failPrograms?.includes(programId)) return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "error", reason: "夹具注入失败" };
      return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3", programId, checks, done: true }) };
    }
    if (rid.startsWith("flow2-s3:scribe-gap:")) return { agent, requestId: rid, status: "error", reason: "夹具档案员暂不可用（验证待登记队列可积压，缺口仍显形）" };
    throw new Error(`假 dispatch 收到意外派发：${agent}｜${rid}`);
  };
  const fakeOpen = async (runDir, opts = {}) => ({
    ctx: {}, cwd: opts.cwd, runDir, control: undefined,
    root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } },
    close: async () => {},
  });
  const deps = {
    openRun: fakeOpen, dispatch: fakeDispatch, answerText: async (r, s) => s.answer ?? "",
    abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
    // 执行单元 seam：真身是 durable program 任务（tests/program-task-test.mjs 用真引擎覆盖）；
    // 这里包一层假 dispatch，单轮语义（重试/看门狗在任务内部，不在本层）。
    // 动态引 deps.dispatch：夹具覆盖 dispatch 插桩（如并发上限测量）必须生效。
    execProgram: async (run, spec) => {
      const s = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId });
      return { ok: s.status === "done", settled: s, retries: 0 };
    },
    findLiveProgramTask: async () => undefined,
    reviewDeliverable: async (run, opts) => { reviewCalls.push(opts.g); return realReview(run, opts); },
    now: () => Date.now(),
  };
  return { deps, calls };
};
const dispatchCount = (calls, pred) => calls.dispatch.filter((d) => pred(d.requestId)).length;

const FOUR_STATE_CHECKS = [
  // logic 含「差异」＋ facts 含金额 → 进 gold 基准闸：须挂权威基准四件＋金额原子论断 claims（benchmark-gate.mjs L75-80/L180-205）
  { checkId: "P001-C1", subject: "保证金收退一致性", conclusion: "confirmed", process: "取合同台账全量 217 份，与银行流水逐笔勾稽", logic: "3 份合同少记保证金，差异可重算复现", basis: "合同台账.xlsx·保证金页；银行对账单.xlsx", facts: "白描事实：A/B/C 三份合同少记保证金合计 30 万元（2023 年度）", evidence: [fixtureEvidence(SHARED_FIXTURE_ROOT, "evidence/核对明细.xlsx")], ...PACK_MIN,
    subjectEntity: "被审计单位", negativeImpact: "被审计单位少记保证金合计 30 万元，其他应付款账面不完整", consequenceEvidence: "银行流水与合同台账逐笔勾稽：3 份合同的保证金收款已在银行流水到账，但未入保证金台账",
    benchmark: { basis: "每份合同实收保证金应等于合同约定应收额，并据实登记入保证金台账，逐份比对", source: "保证金管理合同（2023 年度）", ref: "第 5 条第 2 款", quote: "承租方应于合同签订后十个工作日内足额缴纳保证金，出租方应据实登记入账", claims: [{ claim: "A/B/C 三份合同少记保证金合计 30 万元", evidence: "evidence/核对明细.xlsx" }] } },
  { checkId: "P001-C2", subject: "重复收取疑点", conclusion: "suspect", process: "对同一供应商多笔收退逐笔比对", logic: "2 笔收退时间紧邻但凭证号缺失，待验证", basis: "银行对账单.xlsx" },
  { checkId: "P001-C3", subject: "历史年度保证金", conclusion: "refuted", process: "检索 2022 年度保证金收退记录", logic: "未发现同类少记", basis: "往年台账", exclusion: "2022 年度全量 198 份合同均无少记记录，差异集中于 2023 年新上线系统", searchScope: "2022-01-01 至 2022-12-31 全部保证金收退凭证（198 份合同、412 笔流水）" },
  { checkId: "P001-C4", subject: "供应商函证余额", conclusion: "insufficient", process: "拟对前 10 大供应商函证", logic: "函证未回，无法证实或证否", basis: "—", gap: "缺 8 家供应商函证回函，需被审计单位协调取得" },
];

// ══════════ 夹具 A：三态分明 + 立即成套（不等全程序）+ 零停点 ══════════
{
  console.log("夹具 A：三态分明与即时成套");
  const root = mkProject("A");
  const runDir = mkRun("A", root);
  writePrograms(root);
  fixtureEvidence(root, FOUR_STATE_CHECKS[0].evidence[0].file);
  const reviewBefore = reviewCalls.length;
  const { deps, calls } = mkDeps(root, {
    checksByProgram: {
      P001: FOUR_STATE_CHECKS,
      P002: [{ checkId: "P002-C1", subject: "采购程序符合性", conclusion: "confirmed", process: "抽样 30 单检查审批链", logic: "5 单缺审批节点", basis: "审批记录", facts: "白描事实：5 份采购订单审批链缺失（2023 年 7-9 月）", evidence: [fixtureEvidence(root, "evidence/审批核对.xlsx")], ...PACK_MIN, negativeImpact: "5 单采购未经完整审批即下单，被审计单位审批控制失效，存在合规风险", consequenceEvidence: "调阅 5 单采购订单原件与 OA 审批记录：订单已下单且无对应审批节点留痕" }],
    },
    failPrograms: ["P002"], // 程序 2 派发失败——程序 1 的成果必须已落账
  });
  let err = null;
  const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { err = e; });
  ok("程序 2 派发失败 → 停线（查明重跑）", err && err.code === "FAILED");
  // J08：程序 1 的证实问题即时成套，不等全程序跑完
  const pkg = ip.getPackage(runDir, "PKG-ISS-1");
  ok("confirmed 即 registerIssue（J08，程序 2 失败时包已在册）", !!pkg && pkg.issueId === "ISS-1"); // #1/#3：ISS-1 独立流水，线索号 P001-C1 仅作来源字段
  ok("片段文件落 issues/ 供 S4 消费", existsSync(join(root, "issues", "frag-ISS-1.json")));
  ok("疑点（suspect）不进问题清单", ip.listPackages(runDir).length === 1 && !existsSync(join(root, "issues", "frag-ISS-P001-C2.json")));
  const all = [...readChecks(runDir).values()];
  ok("三态分明：证实/疑点/证否/资料不足各一条在册", all.length === 4 && ["confirmed", "suspect", "refuted", "insufficient"].every((c) => all.some((x) => x.conclusion === c)));
  const frozenFp = createHash("sha256").update(readFileSync(join(root, FOUR_STATE_CHECKS[0].evidence[0].file))).digest("hex");
  const frozenMan = JSON.parse(readFileSync(join(root, "materials/ISS-P001-C1/manifest.json"), "utf-8"));
  const frozenFrag = JSON.parse(readFileSync(join(root, "issues/frag-ISS-1.json"), "utf-8"));
  ok("未报 fp：核查/素材包/片段统一冻结真实源件完整 SHA256", all.find((c) => c.checkId === "P001-C1")?.evidence[0]?.fp === frozenFp
    && frozenMan.evidence[0]?.fp === frozenFp && frozenFrag.evidence[0]?.fp === frozenFp);
  const doubt = readFileSync(join(root, "analysis", "疑点清单.md"), "utf-8");
  ok("疑点清单分节呈现（待核/已证实/已证否/资料不足）", /待核疑点/.test(doubt) && /已证否（留痕）/.test(doubt) && /资料不足（挂主清单/.test(doubt));
  const check = readFileSync(join(root, "analysis", "核查清单.md"), "utf-8");
  ok("核查清单有过程+结论+逻辑+依据", /## P001-C1（P001｜结论 confirmed）/.test(check) && /过程：取合同台账全量 217 份/.test(check) && /逻辑：3 份合同少记保证金/.test(check) && /依据：合同台账\.xlsx·保证金页/.test(check));
  ok("证否留痕带排除依据+检索范围", /排除依据：2022 年度全量 198 份合同/.test(check) && /检索范围：2022-01-01/.test(check));
  ok("S3 全程零人工停点（无 review 调用）", reviewCalls.length === reviewBefore);
}

// ══════════ 夹具 B：机读闸 fail-closed（坏回执不默认通过）══════════
{
  console.log("夹具 B：机读闸 fail-closed");
  const mkBad = async (badChecks, pattern) => {
    const root = mkProject(`B-${Math.random().toString(36).slice(2, 7)}`);
    const runDir = mkRun(root.split(/[\\/]/).pop(), root);
    writePrograms(root, []);
    const bad = [{ id: "P001", 事项名称: "x", 程序步骤: ["s"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "e", 抽样口径: "全量", 风险依据: "r", method_id: "m" }, { id: "P002", 事项名称: "y", 程序步骤: ["s"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "e", 抽样口径: "全量", 风险依据: "r", method_id: "m" }];
    writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ programs: bad }), "utf-8");
    const { deps } = mkDeps(root, { checksByProgram: { P001: badChecks, P002: [{ checkId: "P002-C1", subject: "s", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "f", evidence: [fixtureEvidence(root, "e")], ...PACK_MIN }] } });
    const err = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => e);
    return err && err.code === "GATE" && pattern.test(err.message);
  };
  ok("证否缺排除依据 → GATE 停线", await mkBad([{ checkId: "P001-C1", subject: "s", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "", searchScope: "全量" }], /证否缺排除依据/));
  ok("证实缺证据 → GATE 停线", await mkBad([{ checkId: "P001-C1", subject: "s", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描", evidence: [] }], /证实结论缺白描事实或证据/));
  ok("结论非法枚举 → GATE 停线", await mkBad([{ checkId: "P001-C1", subject: "s", conclusion: "passed", process: "p", logic: "l", basis: "b" }], /结论非法/));
  ok("资料不足缺 gap → GATE 停线", await mkBad([{ checkId: "P001-C1", subject: "s", conclusion: "insufficient", process: "p", logic: "l", basis: "b", gap: "" }], /资料不足缺缺口说明/));
  ok("validateCheck 合法件放行", validateCheck("P001", FOUR_STATE_CHECKS[0]).ok === true);
  // 输入闸：缺程序文件/坏 JSON/空 programs
  const root = mkProject("B-input");
  const runDir = mkRun("B-input", root);
  const { deps } = mkDeps(root);
  let e1 = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { e1 = e; });
  ok("程序文件缺失明确报缺", e1 && e1.code === "GATE" && /程序文件缺失/.test(e1.message));
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), "{broken", "utf-8");
  let e2 = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { e2 = e; });
  ok("坏 JSON 明确报缺", e2 && /不是合法 JSON/.test(e2.message));
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ programs: [] }), "utf-8");
  let e3 = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { e3 = e; });
  ok("空 programs 不编造核查", e3 && /programs 为空/.test(e3.message));
}

// ══════════ 夹具 C：资料不足转 demand + 质量缺陷归口 + 幂等续跑 ══════════
{
  console.log("夹具 C：缺口/缺陷/幂等");
  const root = mkProject("C");
  const runDir = mkRun("C", root);
  writePrograms(root);
  // 一件 S2 后新到位的资料（已到位未分析）→ S3 先实读
  reg.init(root);
  reg.demand(root, { name: "资料/ late.xlsx", source: "补件", status: "已到位" });
  const { deps, calls } = mkDeps(root, {
    checksByProgram: {
      P001: [
        { checkId: "P001-C1", subject: "保证金核对", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描事实：少记 10 万元", evidence: [fixtureEvidence(root, "e.xlsx")], ...PACK_MIN,
          negativeImpact: "保证金少记 10 万元，其他应付款账面不完整", consequenceEvidence: "银行流水与合同台账逐笔勾稽：保证金收款已到账但未入台账",
          // 论断带金额 → 按 execPrompt 契约（flow2-s3.mjs L406）金额原子论断逐条挂已登记证据
          benchmark: { basis: "每份合同实收保证金应等于合同约定应收额并据实登记入账，逐份比对", source: "保证金管理合同", ref: "第 5 条第 2 款", quote: "承租方应于合同签订后十个工作日内足额缴纳保证金，出租方应据实登记入账", claims: [{ claim: "少记保证金合计 10 万元", evidence: "e.xlsx" }] } },
        { checkId: "P001-C4", subject: "函证余额", conclusion: "insufficient", process: "拟函证", logic: "未回函", basis: "—", gap: "缺 8 家供应商函证回函" },
        { checkId: "P001-C5", subject: "底表口径", conclusion: "confirmed", process: "重算", logic: "口径混用", basis: "底表", facts: "白描事实：金额口径混用", evidence: [fixtureEvidence(root, "e2.xlsx")], ...PACK_MIN, defects: [{ checkId: "CAL-01", level: "P1", text: "底表表头用左值右值而非业务含义" }] },
      ],
      P002: [{ checkId: "P002-C1", subject: "审批链", conclusion: "refuted", process: "抽样 30 单", logic: "审批链完整", basis: "审批记录", exclusion: "30 单全部有完整审批链", searchScope: "2023 年 7-9 月采购订单抽样 30 单" }],
    },
  });
  const r1 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("独立程序均执行，缺资料项保留等待（证实 2/证否 1/资料不足 1）", r1.ok === false && r1.waitingMaterial === true && r1.gaps.length === 1 && r1.confirmed === 2 && r1.refuted === 1 && r1.insufficient === 1);
  const gapQueued = reg.readGapQueue(root, { status: "待处理" }).find((q) => q.source === "S3 核查缺口"); // B 方案：缺口登记到待登记队列，scribe 消费落账（不直接进主清单）
  ok("资料不足登记到待登记需求队列（B 方案：scribe 消费落账，不硬塞问题清单）", !!gapQueued && ip.listPackages(runDir).length === 2);
  const gapJob = getJob(runDir, readChecks(runDir).get("P001|P001-C4")?.gapJobId);
  ok("缺口责任任务 blocked 带解阻条件", gapJob?.status === "blocked" && /解阻条件：缺 8 家供应商函证回函/.test(gapJob.failReason ?? gapJob.blockReason ?? ""));
  const defects = dr.listOpen(runDir, { stage: "S3" });
  ok("质量缺陷进 defect-registry（与 ISS 身份分离）", defects.length === 1 && defects[0].checkId === "CAL-01" && defects[0].objectId === "s3:P001" && !defects[0].defectId.includes("ISS"));
  const item = reg.get(root, "M-001");
  ok("新到位资料先实读（markRead/markAnalyzed 带 receipt）", item.status === "已分析" && item.receipts.analyzed[0]?.jobId === "flow2-s3:read:M-001" && dispatchCount(calls, (x) => x.startsWith("flow2-s3:read:")) === 1);
  // 幂等续跑（P1-c 新语义：带既往缺口的程序重派一次——缺口摘要进提示词让 agent 对账自己的缺口；其余程序复用）
  const dBefore = dispatchCount(calls, (x) => x.startsWith("flow2-s3:exec:"));
  const r2 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("重跑：结论不翻倍、问题包不翻倍", r2.ok === false && r2.waitingMaterial === true && readChecks(runDir).size === 4 && ip.listPackages(runDir).length === 2);
  ok("重跑零重复派发——既往缺口不再自动触发重派（2026-10-25 用户裁定：记账等资料，--retry-note 点名才重跑，见夹具 K）", dispatchCount(calls, (x) => x.startsWith("flow2-s3:exec:")) === dBefore
    && !calls.dispatch.some((d) => d.requestId.startsWith("flow2-s3:exec:P001:") && d.prompt.includes("缺 8 家供应商函证回函")));
  const dAfter2 = dispatchCount(calls, (x) => x.startsWith("flow2-s3:exec:"));
  const r3 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("第三轮全复用（零重复派发）", r3.ok === false && r3.waitingMaterial === true && dispatchCount(calls, (x) => x.startsWith("flow2-s3:exec:")) === dAfter2);
  ok("exec prompt 绑定责任角色与程序 id", calls.dispatch.find((d) => d.requestId.startsWith("flow2-s3:exec:P002:"))?.agent === "contract-analyst");
}

// ══════════ 夹具 D：崩溃后规格漂移 → supersede 恢复（历史项目实跑反例）══════════
{
  console.log("夹具 D：同号异参恢复语义（spec drift supersede）");
  const root = mkProject("D");
  const runDir = mkRun("D", root);
  writePrograms(root); // P001 business-analyst / P002 contract-analyst
  // 复现事故 mechanics：旧代码把复合角色串原样存进 agent 字段并受理（派发前崩溃，账卡 running），
  // 修复后同 prompt 指纹、agent 字段不同 → 同号异参
  const programs = JSON.parse(readFileSync(join(root, "deliverables", "programs.json"), "utf-8")).programs;
  const spec2 = buildExecSpec(programs[1], []);
  const stale = submitJob(runDir, { ...spec2, agent: "audit-scientist（finance）＋verifier" }); // 旧代码语义：raw 角色串
  transitionJob(runDir, spec2.jobId, "running");
  ok("预置：旧任务受理且卡 running（派发前崩溃现场）", stale.ok && getJob(runDir, spec2.jobId).status === "running");
  const { deps, calls } = mkDeps(root, {
    checksByProgram: {
      P001: [{ checkId: "P001-C1", subject: "s", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描事实 f", evidence: [fixtureEvidence(root, "e")], ...PACK_MIN }],
      P002: [{ checkId: "P002-C1", subject: "s", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "排除依据", searchScope: "检索范围" }],
    },
  });
  const r1 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  const oldJob = getJob(runDir, spec2.jobId);
  const newId = oldJob.receipts.find((x) => x.gate === "supersede")?.supersededBy;
  ok("漂移恢复：旧任务作废留痕（failed + supersede 回执）", oldJob.status === "failed" && /supersededBy=/.test(oldJob.failReason ?? "") && !!newId);
  ok("新确定性轮次号重受理并执行完成", newId === `${spec2.jobId}-r1` && getJob(runDir, newId)?.status === "done" && r1.ok === true);
  ok("P001 未漂移、全新派发一次（零重复）", dispatchCount(calls, (x) => x.startsWith("flow2-s3:exec:P001")) === 1);
  ok("两程序结论齐（证实+证否各一）", readChecks(runDir).size === 2);
  const d1 = dispatchCount(calls, (x) => x.startsWith("flow2-s3:exec:"));
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("恢复后重跑幂等（零重复派发）", dispatchCount(calls, (x) => x.startsWith("flow2-s3:exec:")) === d1);
}

// ══════════ 夹具 E：旧任务已执行 → 拒绝自动换号（防重复执行）══════════
{
  console.log("夹具 E：已执行旧任务拒自动换号");
  const root = mkProject("E");
  const runDir = mkRun("E", root);
  writePrograms(root);
  const programs = JSON.parse(readFileSync(join(root, "deliverables", "programs.json"), "utf-8")).programs;
  const spec1 = buildExecSpec(programs[0], []);
  submitJob(runDir, { ...spec1, agent: "stale-agent" });
  transitionJob(runDir, spec1.jobId, "running");
  // 模拟旧任务其实执行完了（dispatch done 回执在账）——崩溃点在转 done 前
  transitionJob(runDir, spec1.jobId, "done", { receipt: { gate: "dispatch", status: "done", conversationId: "conv-old" } });
  const { deps, calls } = mkDeps(root, {});
  let err = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { err = e; });
  ok("已执行旧任务 → 拒自动换号（须人工查明，REJECTED 原码保真）", err && err.code === "REJECTED" && /防重复执行/.test(err.message));
  ok("旧任务账原样（done 不被改动）", getJob(runDir, spec1.jobId).status === "done");
  ok("被拒程序零派发（同波其他程序照常跑、不陪绑）", !calls.dispatch.some((d) => d.requestId.startsWith("flow2-s3:exec:P001")));
}

// ══════════ 夹具 F：派发同步抛错 → 账落 failed 不留 running 假态 ══════════
{
  console.log("夹具 F：派发抛错卫生（无 running 假态）");
  const root = mkProject("F");
  const runDir = mkRun("F", root);
  writePrograms(root);
  const { deps } = mkDeps(root, { failPrograms: ["P001"] });
  let err = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { err = e; });
  ok("派发未 done → 停线", err && /派发未 done/.test(err.message));
  const spec1 = buildExecSpec(JSON.parse(readFileSync(join(root, "deliverables", "programs.json"), "utf-8")).programs[0], []);
  const j = getJob(runDir, spec1.jobId);
  ok("账落 failed 且带原因（非 running 假态，恢复判定可信）", j?.status === "failed" && !!j.failReason);
}

// ══════════ 夹具 G：瞬时失败（同号同参 failed、无执行回执）→ 重试恢复且幂等 ══════════
{
  console.log("夹具 G：瞬时基础设施失败重试（session 存储错误同案）");
  const root = mkProject("G");
  const runDir = mkRun("G", root);
  writePrograms(root);
  const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"];
  const failing = mkDeps(root, { failPrograms: ["P001", "P002"] });
  let err1 = null;
  await runFlow2S3(argv, failing.deps).catch((e) => { err1 = e; });
  ok("第一轮：派发失败停线", !!err1);
  const programs = JSON.parse(readFileSync(join(root, "deliverables", "programs.json"), "utf-8")).programs;
  const base1 = buildExecSpec(programs[0], []);
  ok("瞬时失败落 failed 且无执行回执（重试前提）", getJob(runDir, base1.jobId)?.status === "failed");
  const fixed = mkDeps(root, {
    checksByProgram: {
      P001: [{ checkId: "P001-C1", subject: "s", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描 f", evidence: [fixtureEvidence(root, "e")], ...PACK_MIN }],
      P002: [{ checkId: "P002-C1", subject: "s", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "排除", searchScope: "范围" }],
    },
  });
  const r2 = await runFlow2S3(argv, fixed.deps);
  ok("第二轮：无执行回执的 failed → 恢复轮次号重派成功", r2.ok === true && getJob(runDir, `${base1.jobId}-r1`)?.status === "done");
  const d = dispatchCount(fixed.calls, (x) => x.startsWith("flow2-s3:exec:"));
  const r3 = await runFlow2S3(argv, fixed.deps);
  ok("第三轮：沿恢复轮次复用（幂等零重复派发）", r3.ok === true && dispatchCount(fixed.calls, (x) => x.startsWith("flow2-s3:exec:")) === d);
}

// ══════════ 夹具 H：执行层续跑重试成功 → 账留 retries（重试本体在 program 任务内，真引擎行为见 tests/program-task-test.mjs）══════════
{
  console.log("夹具 H：执行层重试留痕");
  const root = mkProject("H");
  const runDir = mkRun("H", root);
  writePrograms(root);
  const P001_CHECKS = [{ checkId: "P001-C1", subject: "s", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描 f", evidence: [fixtureEvidence(root, "e")], ...PACK_MIN }];
  const P002_CHECKS = [{ checkId: "P002-C1", subject: "s", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "排除", searchScope: "范围" }];
  const { deps } = mkDeps(root, {
    checksByProgram: {
      P001: P001_CHECKS,
      P002: P002_CHECKS,
    },
  });
  const origExec = deps.execProgram;
  let p001Once = false;
  deps.execProgram = async (run, spec) => {
    if (spec.jobId.startsWith("flow2-s3:exec:P001") && !p001Once) {
      p001Once = true;
      // 模拟 program 任务内部已发生的事：首轮被看门狗掐断 → 持久退避 → 同会话续跑成功
      return { ok: true, retries: 1, settled: { status: "done", conversationId: "conv-P001", answer: JSON.stringify({ segment: "flow2-s3", programId: "P001", checks: P001_CHECKS, done: true }) } };
    }
    return origExec(run, spec);
  };
  const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  ok("执行层重试后全线跑通", r.ok === true && r.confirmed === 1 && r.refuted === 1);
  const spec1 = buildExecSpec(JSON.parse(readFileSync(join(root, "deliverables", "programs.json"), "utf-8")).programs[0], []);
  const j1 = getJob(runDir, spec1.jobId);
  ok("账落 done 且带重试留痕（receipt.retries=1）", j1?.status === "done" && (j1.receipts ?? []).some((x) => x.gate === "dispatch" && x.retries === 1));
}

// ══════════ 夹具 I：执行层终败 → 停线（FAILED）且账落 failed ══════════
{
  console.log("夹具 I：执行层终败停线");
  const root = mkProject("I");
  const runDir = mkRun("I", root);
  writePrograms(root);
  const { deps } = mkDeps(root, {});
  deps.execProgram = async (run, spec) => {
    if (spec.jobId.startsWith("flow2-s3:exec:P001")) return { ok: false, settled: { status: "unanswered", reason: "faulted（重试 2 次后仍失败）", conversationId: "conv-P001" }, retries: 2 };
    const s = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId });
    return { ok: s.status === "done", settled: s, retries: 0 };
  };
  let err = null;
  await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps).catch((e) => { err = e; });
  ok("执行层终败直接停线（FAILED）", err && err.code === "FAILED" && /派发未 done/.test(err.message));
  const spec1 = buildExecSpec(JSON.parse(readFileSync(join(root, "deliverables", "programs.json"), "utf-8")).programs[0], []);
  const j1 = getJob(runDir, spec1.jobId);
  ok("账落 failed 带原因与重试次数", j1?.status === "failed" && (j1.receipts ?? []).some((x) => x.gate === "dispatch" && x.retries === 2));
}

// ══════════ 夹具 J：依赖分波并发（P1-b）══════════
{
  console.log("夹具 J：依赖分波与并发上限");
  const root = mkProject("J");
  const runDir = mkRun("J", root);
  mkdirSync(join(root, "deliverables"), { recursive: true });
  const mk = (id, deps = []) => ({ id, 事项名称: id, 程序步骤: ["s"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "e", 抽样口径: "全量", 风险依据: "r", method_id: "m", 前置依赖: deps });
  // 故意乱序放：P005/P004 排在依赖之前，证明按拓扑而非文件顺序
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ programs: [
    mk("P005", ["P004"]), mk("P004", ["P001", "P002"]), mk("P001"), mk("P002"), mk("P003"),
  ] }), "utf-8");
  const { deps } = mkDeps(root, {
    checksByProgram: Object.fromEntries(["P001", "P002", "P003", "P004", "P005"].map((pid) => [pid,
      [{ checkId: `${pid}-C1`, subject: "s", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: `白描 ${pid}`, evidence: [fixtureEvidence(root, "e")], ...PACK_MIN }]])),
  });
  let inFlight = 0, maxInFlight = 0;
  const doneAt = [];
  const origDispatch = deps.dispatch;
  deps.dispatch = async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (rid.startsWith("flow2-s3:exec:")) {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 20));
      inFlight--;
      doneAt.push(rid.slice("flow2-s3:exec:".length).split(":")[0]);
    }
    return origDispatch(run, agent, prompt, opts);
  };
  const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--concurrency", "2"], deps);
  ok("全程序跑通（5 证实）", r.ok === true && r.confirmed === 5);
  ok("并发上限生效（≤2）", maxInFlight > 1 && maxInFlight <= 2);
  ok("依赖序成立（P004 在 P001/P002 后，P005 在 P004 后）",
    doneAt.indexOf("P004") > doneAt.indexOf("P001") && doneAt.indexOf("P004") > doneAt.indexOf("P002") && doneAt.indexOf("P005") > doneAt.indexOf("P004"));
  // 依赖成环 → GATE
  const root2 = mkProject("J2");
  const runDir2 = mkRun("J2", root2);
  mkdirSync(join(root2, "deliverables"), { recursive: true });
  writeFileSync(join(root2, "deliverables", "programs.json"), JSON.stringify({ programs: [mk("P001", ["P002"]), mk("P002", ["P001"])] }), "utf-8");
  const { deps: deps2 } = mkDeps(root2, {});
  const errCyc = await runFlow2S3(["--project-root", root2, "--run-dir", runDir2, "--caller", "pi-main"], deps2).catch((e) => e);
  ok("依赖成环 → GATE 停线", errCyc && errCyc.code === "GATE" && /成环/.test(errCyc.message));
  // 引用不存在的依赖 → GATE
  const root3 = mkProject("J3");
  const runDir3 = mkRun("J3", root3);
  mkdirSync(join(root3, "deliverables"), { recursive: true });
  writeFileSync(join(root3, "deliverables", "programs.json"), JSON.stringify({ programs: [mk("P001", ["P999"])] }), "utf-8");
  const { deps: deps3 } = mkDeps(root3, {});
  const errRef = await runFlow2S3(["--project-root", root3, "--run-dir", runDir3, "--caller", "pi-main"], deps3).catch((e) => e);
  ok("依赖不存在 → GATE 停线", errRef && errRef.code === "GATE" && /不存在/.test(errRef.message));
}

// ══════════ 夹具 K：缺口补齐后结论更新（supersede 留痕，P1-c）══════════
{
  console.log("夹具 K：非复用重派结论更新");
  const root = mkProject("K");
  const runDir = mkRun("K", root);
  writePrograms(root);
  const insufficient = [{ checkId: "P001-C1", subject: "s", conclusion: "insufficient", process: "p", logic: "l", basis: "b", gap: "缺函证回函" }];
  const confirmed = [{ checkId: "P001-C1", subject: "s", conclusion: "confirmed", process: "p2", logic: "l2", basis: "b2", facts: "白描：回函已到", evidence: [fixtureEvidence(root, "e")], ...PACK_MIN }];
  const mk2 = mkDeps(root, { checksByProgram: {
    P001: insufficient,
    P002: [{ checkId: "P002-C1", subject: "s", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "排除", searchScope: "范围" }],
  } });
  const r1 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], mk2.deps);
  ok("首轮：insufficient 落账", r1.ok === false && r1.waitingMaterial === true && readChecks(runDir).get("P001|P001-C1")?.conclusion === "insufficient");
  // 第二轮：资料到位，人点名重跑（人工 --retry-note 点名通道仍受支持；自动续核只认资料版本实变，不因缺口本身重派：
  // 缺口注入不再自动触发重派，insufficient=记账等资料）
  const mk3 = mkDeps(root, { checksByProgram: {
    P001: confirmed,
    P002: [{ checkId: "P002-C1", subject: "s", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "排除", searchScope: "范围" }],
  } });
  const r2 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--retry-note", "P001:缺口资料已到位，重核并给新结论"], mk3.deps);
  const after = readChecks(runDir);
  ok("结论以新为准（insufficient → confirmed）", r2.ok && after.get("P001|P001-C1")?.conclusion === "confirmed");
  ok("supersede 留痕（历史行不改，含被推翻结论出处）", after.get("P001|P001-C1")?.supersedes?.conclusion === "insufficient");
  ok("更新后立即成套（问题包登记）", !!ip.getPackage(runDir, "PKG-ISS-1"));
}

// ══════════ 夹具 L：证实即落素材包（2026-10-24 提速裁定：trail 时序链 + 明细声明 + 过闸留痕）══════════
{
  console.log("夹具 L：证实即落素材包");
  const root = mkProject("L");
  const runDir = mkRun("L", root);
  writePrograms(root);
  const goodEvidence = fixtureEvidence(root, "evidence/核对明细.xlsx", true);
  // 带 trail+明细声明+已落 detail.jsonl（模拟执行岗 write 落盘）的证实；另带主体标注/负面影响/后果证据/金额原子论断（2026-11-24/25 闸）
  const good = { checkId: "P001-C1", subject: "s", conclusion: "confirmed", process: "p", logic: "l", basis: "b",
    facts: "白描事实：少记 10 万元", evidence: [goodEvidence],
    trail: [{ read: "台账.xlsx#保证金页 全量", conclusion: "3 份合同差异" }, { read: "银行对账单.xlsx 逐笔", conclusion: "差异可复现" }],
    detailTables: [{ table: "核对明细", rows: 2 }],
    subjectEntity: "被审计单位", negativeImpact: "保证金少记 10 万元，其他应付款账面不完整", consequenceEvidence: "银行对账单逐笔核对：保证金收款已到账但未入台账",
    benchmark: { basis: "每份合同实收保证金应等于合同约定应收额并据实登记入账，逐份比对", source: "保证金管理合同", ref: "第 5 条第 2 款", quote: "承租方应于合同签订后十个工作日内足额缴纳保证金，出租方应据实登记入账", claims: [{ claim: "少记保证金合计 10 万元", evidence: "evidence/核对明细.xlsx" }] } };
  // 裸证实：无 trail/明细——素材包过闸必须留痕失败（S4 开编前 fail-closed 的抓手）
  const bare = { checkId: "P002-C1", subject: "s", conclusion: "confirmed", process: "p", logic: "l", basis: "b", facts: "白描事实：5 单缺审批", evidence: [{ file: "evidence/核对明细.xlsx" }] };
  // 预置 good 的 detail.jsonl（真实场景由执行岗 write 落盘；夹具直接落）
  mkdirSync(join(root, "materials", "ISS-P001-C1"), { recursive: true }); // 新口径：素材包挂线索号域（施工单 #3）
  writeFileSync(join(root, "materials", "ISS-P001-C1", "detail.jsonl"),
    JSON.stringify({ table: "核对明细", 合同: "A", 差异: 10000 }) + "\n" + JSON.stringify({ table: "核对明细", 合同: "B", 差异: 90000 }) + "\n", "utf-8");
  const { deps } = mkDeps(root, { checksByProgram: { P001: [good], P002: [{ checkId: "P002-C1", subject: "s", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "已全样检索排除", searchScope: "审批记录全目录" }] } });
  const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  const man = JSON.parse(readFileSync(join(root, "materials", "ISS-P001-C1", "manifest.json"), "utf-8"));
  ok("证实即写素材包 manifest（含 trail/明细声明）", r.ok && man.trail.length === 2 && man.details[0].rows === 2);
  const recGood = readChecks(runDir).get("P001|P001-C1");
  ok("成套素材包过闸留痕（packOk=true）", recGood?.packOk === true);
  ok("显式实测 64hex fp 放行且冻结值不变", goodEvidence.fp.length === 64
    && recGood?.evidence[0]?.fp === goodEvidence.fp && man.evidence[0]?.fp === goodEvidence.fp);
  // F-02：素材包契约前移到 S3 机读闸——裸证实（无 trail）在回执层即退件，走自动更正重派，到不了落包闸
  const bareV = validateCheck("P002", bare);
  ok("裸证实机读闸拒（缺侦查轨迹，不再流入素材包）", !bareV.ok && bareV.reason.includes("侦查轨迹"));
}

// ══════════ 夹具 M：横向比对接入（2026-11-04 裁定：synthesis-analyst 挂 S3，benchmark:true 触发）══════════
{
  console.log("夹具 M：横向比对（有源派发 / 无源记账）");
  // M1：有 --benchmark 数据源 → synthesis-analyst 派发，checks 进核查台账
  {
    const root = mkProject("M1");
    const runDir = mkRun("M1", root);
    writePrograms(root); // 覆盖为单程序夹具：只留 P009
    writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [{ id: "P009", 事项名称: "人月单价合理性", 程序步骤: ["比对"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "", 抽样口径: "全量", 风险依据: "", benchmark: true }] }), "utf-8");
    const { deps, calls } = mkDeps(root, { checksByProgram: { P009: [{ checkId: "P009-C1", subject: "单价结构", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "e", searchScope: "s" }] } });
    const baseDispatch = deps.dispatch;
    deps.dispatch = async (run, agent, prompt, opts = {}) => {
      const rid = opts.requestId ?? "";
      if (rid.startsWith("flow2-s3:benchmark:")) {
        calls.dispatch.push({ agent, requestId: rid, prompt });
        return { agent, conversationId: `conv-${rid}`, requestId: rid, status: "done", answer: JSON.stringify({ segment: "flow2-s3-benchmark", programId: "P009", checks: [{ checkId: "P009-BM1", subject: "横向比对：人月单价", process: "读本项目 analysis/P009 单价 + 历史源两项目比对", logic: "偏离同业基准 18% 超自声明阈值 15%", basis: "benchmark_P009.md", conclusion: "suspect" }], done: true }) };
      }
      return baseDispatch(run, agent, prompt, opts);
    };
    mkdirSync(join(t, "hist-src"), { recursive: true });
    const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--benchmark", join(t, "hist-src")], deps);
    const benchCall = calls.dispatch.find((d) => String(d.requestId).startsWith("flow2-s3:benchmark:"));
    ok("有源：synthesis-analyst 被派发且提示词带数据源绝对路径", benchCall?.agent === "synthesis-analyst" && benchCall.prompt.includes("hist-src"));
    ok("有源：比对 checks 进核查台账（suspect 在册）", readChecks(runDir).get("P009|P009-BM1")?.conclusion === "suspect");
    ok("有源：主程序照常跑完（比对是增量不阻塞）", r.ok === true);
  }
  // M2：无 --benchmark → 不派发、记资料缺口、insufficient 留痕
  {
    const root = mkProject("M2");
    const runDir = mkRun("M2", root);
    writePrograms(root);
    writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [{ id: "P009", 事项名称: "人月单价合理性", 程序步骤: ["比对"], 数据需求: [], 责任角色: "business-analyst", 预期证据: "", 抽样口径: "全量", 风险依据: "", benchmark: true }] }), "utf-8");
    const { deps, calls } = mkDeps(root, { checksByProgram: { P009: [{ checkId: "P009-C1", subject: "单价结构", conclusion: "refuted", process: "p", logic: "l", basis: "b", exclusion: "e", searchScope: "s" }] } });
    const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
    ok("无源：synthesis-analyst 零派发", !calls.dispatch.some((d) => String(d.requestId).startsWith("flow2-s3:benchmark:")));
    ok("无源：横向比对数据源缺口登记到待登记队列（B 方案）", reg.readGapQueue(root).some((q) => q.source === "S3 横向比对缺口"));
    ok("无源：insufficient 留痕进核查清单（不静默跳过）", readChecks(runDir).get("P009|P009-BM1")?.conclusion === "insufficient");
    ok("无源：主程序照常跑完，横向比对待资料而非全阶段完成", r.ok === false && r.waitingMaterial === true && readChecks(runDir).get("P009|P009-C1")?.conclusion === "refuted");
  }
}

// ══════════ 夹具 N：素材包命名空间预分配 + 撞指纹守卫（p5-s3 撞名 13 起实案的回归闸）══════════
{
  const manAt = (root, dir, fp) => {
    mkdirSync(join(root, "materials", dir), { recursive: true });
    writeFileSync(join(root, "materials", dir, "manifest.json"), JSON.stringify({ issueId: dir, programId: "P001", ...(fp ? { programFp: fp } : {}), revision: 1, facts: "x", evidence: [], details: [], trail: [] }));
  };
  const prog = JSON.parse(PROGRAMS()).programs[0];
  const fpSelf = programFp(prog); // B4-② 后指纹=规范化子集口径（语义字段+键序排序），与生产同一函数

  const root = mkProject("NS1");
  ok("NS·空 materials → 不预分配", nsShiftOf(root, prog) === null);
  manAt(root, "ISS-P001-C3", "foreign");
  ok("NS·外来指纹 → 从 max+1 预分配", nsShiftOf(root, prog)?.from === 4);
  manAt(root, "ISS-P001-C1", fpSelf);
  ok("NS·同指纹不豁免外来指纹（仍换区间）", nsShiftOf(root, prog)?.from === 4);

  const root2 = mkProject("NS2");
  manAt(root2, "ISS-P001-C2", fpSelf);
  ok("NS·全同指纹 → 不预分配（保 gap 重跑 supersede 语义）", nsShiftOf(root2, prog) === null);
  writeFileSync(join(root2, "materials/ISS-P001-C2/manifest.json"), JSON.stringify({ issueId: "ISS-P001-C2", programId: "P001", revision: 1, facts: "x", evidence: [], details: [], trail: [] }));
  ok("NS·旧轮无指纹包 → 不预分配（向后兼容）", nsShiftOf(root2, prog) === null);

  const s1 = buildExecSpec(prog, [], [], new Map(), { from: 4 });
  const s0 = buildExecSpec(prog, [], [], new Map());
  ok("NS·预分配注记进提示词", s1.input.includes("C4 起编") && s1.input.includes("不覆盖、不引用"));
  ok("NS·jobId 随预分配变化（不误复用旧任务）", s1.jobId !== s0.jobId);

  // 端到端：前序轮换定义 → 派发词预分配 + 同号回执被守卫拒写（GATE）
  const rootE = mkProject("NSE");
  mkdirSync(join(rootE, "deliverables"), { recursive: true });
  writeFileSync(join(rootE, "deliverables/programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [prog] }), "utf-8");
  const rd1 = mkRun("NSE1", rootE);
  fixtureEvidence(rootE, FOUR_STATE_CHECKS[0].evidence[0].file);
  const d1 = mkDeps(rootE, { checksByProgram: { P001: [FOUR_STATE_CHECKS[0]] } });
  const r1 = await runFlow2S3(["--project-root", rootE, "--run-dir", rd1, "--caller", "pi-main"], d1.deps);
  ok("NS·首轮跑通且素材包落程序指纹", r1.ok === true && JSON.parse(readFileSync(join(rootE, "materials/ISS-P001-C1/manifest.json"), "utf-8")).programFp === fpSelf);
  const prog2 = { ...prog, 事项名称: "保证金收退核对（口径修订）" };
  writeFileSync(join(rootE, "deliverables/programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [prog2] }), "utf-8");
  const rd2 = mkRun("NSE2", rootE);
  const d2 = mkDeps(rootE, { checksByProgram: { P001: [FOUR_STATE_CHECKS[0]] } });
  let err2 = null;
  try { await runFlow2S3(["--project-root", rootE, "--run-dir", rd2, "--caller", "pi-main"], d2.deps); } catch (e) { err2 = e; }
  ok("NS·换定义重跑 → 派发词带预分配区间", d2.calls.dispatch.some((d) => String(d.requestId).startsWith("flow2-s3:exec:P001") && d.prompt.includes("C2 起编")));
  ok("NS·同号回执撞指纹 → GATE 拒写（fail-closed）", err2 && err2.code === "GATE" && /命名空间冲突/.test(err2.message));
}

// ══════════ 夹具 M：A2 回归——finding 统计口径 + SUS 发号 + 核查清单总表/每线索一页 ══════════
{
  console.log("夹具 M：finding 口径 / SUS 发号 / 核查清单契约结构");
  const root = mkProject("M");
  const runDir = mkRun("M", root);
  const prog = JSON.parse(PROGRAMS()).programs[0];
  mkdirSync(join(root, "deliverables"), { recursive: true });
  writeFileSync(join(root, "deliverables", "programs.json"), JSON.stringify({ project_meta: {}, audit_scope: {}, programs: [prog] }), "utf-8");
  const findingCheck = {
    checkId: "P001-C9", subject: "在岗人员专业与岗位匹配性", conclusion: "finding",
    process: "对照岗位要求与人员履历逐人核对", logic: "3 名在岗人员专业背景与岗位要求差异明显", basis: "人员花名册.xlsx",
    facts: "白描事实：3 名在岗人员专业背景与岗位要求不一致（2023 年度在岗）",
    evidence: [fixtureEvidence(root, "evidence/人员对照.xlsx")],
    doubtBasis: "岗位匹配性合理性存疑，待人工裁定", ...PACK_MIN, // subjectEntity 由 PACK_MIN 提供（finding 亦须主体标注，flow2-s3.mjs L245）
  };
  const { deps, calls } = mkDeps(root, { checksByProgram: { P001: [findingCheck, FOUR_STATE_CHECKS[2], FOUR_STATE_CHECKS[3], FOUR_STATE_CHECKS[1]] } });
  const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx")); await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx")); // 写闸链确定性排空（fire-and-forget 写法）
  ok("M finding 进 totals 不出 NaN", r.ok === false && r.waitingMaterial === true && r.finding === 1 && r.refuted === 1 && r.insufficient === 1 && r.suspect === 1
    && [r.confirmed, r.finding, r.refuted, r.insufficient, r.suspect].every((n) => Number.isInteger(n)));
  ok("M finding 进 issues 列表（与 confirmed 同通道）", (r.issues ?? []).some((i) => i.checkId === "P001-C9" && /^ISS-\d+$/.test(String(i.issueId))));
  const suspRows = readSheetRows(join(root, "analysis", "疑点清单.xlsx"));
  const SUS_ENUM = ["证实", "证伪", "信息不足", "待核", "作废"]; // 2026-11-30 结论模型统一：状态收敛 3 终态＋待核过程态；finding 合理性身份走差异类型列（11-19 意图保，字面改）
  ok("M 疑点状态全落契约封闭枚举（3态收敛，finding→证实＋差异类型合理性）", suspRows.length === 4
    && suspRows.every((x) => SUS_ENUM.includes(String(x["状态(证实/证伪/信息不足/待核)"] ?? "")))
    && suspRows.some((x) => String(x["状态(证实/证伪/信息不足/待核)"] ?? "") === "证实" && String(x["差异类型(数据/合理性/违规违法)"] ?? "") === "合理性"));
  ok("M 疑点编号为正式 SUS 号（不再填 checkId）", suspRows.every((x) => /^SUS-\d+$/.test(String(x["疑点编号(SUS-xxx)"] ?? "")))
    && suspRows.every((x) => String(x["核查单链接(CHA=SUS)"] ?? "") === String(x["疑点编号(SUS-xxx)"] ?? "")));
  const sheets = JSON.parse(spawnSync(PY.cmd, [...PY.args, "-c", "import sys,json,openpyxl;print(json.dumps(openpyxl.load_workbook(sys.argv[-1]).sheetnames))", join(root, "analysis", "核查清单.xlsx")], { encoding: "utf-8" }).stdout);
  ok("M 核查清单首 sheet=核查结论总表 + 每疑点一页（全覆盖，suspect 亦收）", sheets[0] === "核查结论总表"
    && sheets.filter((s) => /^核查记录_SUS-\d+$/.test(s)).length === 4);
  const sumRows = readSheetRows(join(root, "analysis", "核查清单.xlsx"));
  ok("M 总表结论封闭枚举（3态＋核查中） + 处置列齐 + 全覆盖", sumRows.length === 4
    && sumRows.every((x) => ["证实", "证伪", "信息不足", "核查中"].includes(String(x["结论(证实/证伪/信息不足)"] ?? "")))
    && sumRows.some((x) => String(x["处置(进问题清单ISS-xxx/关闭/转资料索取M-xxx)"] ?? "").startsWith("进问题清单ISS-"))
    && sumRows.some((x) => x["处置(进问题清单ISS-xxx/关闭/转资料索取M-xxx)"] === "关闭")
    && sumRows.some((x) => String(x["结论(证实/证伪/信息不足)"] ?? "") === "核查中"));
  const before = suspRows.map((x) => String(x["疑点编号(SUS-xxx)"])).sort().join(",");
  const r2 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx")); await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx"));
  const afterRows = readSheetRows(join(root, "analysis", "疑点清单.xlsx"));
  const after = afterRows.map((x) => String(x["疑点编号(SUS-xxx)"])).sort().join(",");
  ok("M SUS 号跨重跑稳定（回放不换号）", r2.ok === false && r2.waitingMaterial === true && before === after);
  const execPromptText = (calls.dispatch.find((d) => String(d.requestId).startsWith("flow2-s3:exec:")) ?? {}).prompt ?? "";
  ok("M 派发词无项目硬编码表名行数，无引擎库时给自查指引（A5 通用性）",
    !/台账 12 张月表|150 行|488 行|社保_记录/.test(execPromptText) && /show tables/.test(execPromptText));
}

// ══════════ 夹具 N：B6 派发层全覆盖跳过（上下文变化/哈希变，已完工单元不重烧）══════════
{
  console.log("夹具 N：B6 全覆盖跳过");
  const root = mkProject("N");
  const runDir = mkRun("N", root);
  writePrograms(root);
  writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify({ units: [
    { unitId: "P001-U1", programId: "P001", 单元内容: "保证金核对", 验收口径: "过闸", 产物: "底表" },
  ] }), "utf-8");
  fixtureEvidence(root, FOUR_STATE_CHECKS[0].evidence[0].file);
  const { deps, calls } = mkDeps(root, { checksByProgram: { "P001-U1": [FOUR_STATE_CHECKS[0]] } });
  const r1 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  const execDispatches1 = calls.dispatch.filter((d) => String(d.requestId).startsWith("flow2-s3:exec:")).length;
  ok("N 首轮派发且落账", r1.ok && execDispatches1 === 1 && readChecks(runDir).has("P001|P001-C1"));
  // 改上下文：新资料到位并实读完成 → analyzed 摘要变 → 派发词哈希变（旧机制下会重派）
  reg.demand(root, { name: "晚到资料.xlsx", source: "补件", status: "已到位" });
  const late = reg.list(root).find((i) => i.name === "晚到资料.xlsx");
  reg.markRead(root, late.itemId, { receipt: {} });
  reg.markAnalyzed(root, late.itemId, { summary: "晚到资料摘要：与 P001 无关", receipt: {} });
  const r2 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
  const execDispatches2 = calls.dispatch.filter((d) => String(d.requestId).startsWith("flow2-s3:exec:")).length;
  ok("N B6：上下文变了但全覆盖单元零重派（不重烧）", r2.ok && execDispatches2 === execDispatches1);
  // 定向重派豁免：--retry-note 点名 P001 → 即使全覆盖也重派
  const r3 = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--retry-note", "P001:定向复核"], deps);
  const execDispatches3 = calls.dispatch.filter((d) => String(d.requestId).startsWith("flow2-s3:exec:")).length;
  ok("N B6 豁免：retry-note 点名程序仍重派", r3.ok && execDispatches3 === execDispatches1 + 1);
}

// ══════════ 夹具 O：快照离线登记（人工收口工具，fail-closed + 降档后入账 + 成套副作用）══════════
{
  console.log("夹具 O：快照离线登记");
  const root = mkProject("O");
  const runDir = mkRun("O", root);
  writePrograms(root);
  writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify({ units: [
    { unitId: "P001-U1", programId: "P001", 单元内容: "x", 验收口径: "y", 产物: "z" },
  ] }), "utf-8");
  const snapDir = join(runDir, "flow2-s3-snaps");
  mkdirSync(snapDir, { recursive: true });
  const goodConfirmed = FOUR_STATE_CHECKS[0];
  fixtureEvidence(root, goodConfirmed.evidence[0].file);
  const badConfirmed = { checkId: "P001-C7", subject: "缺全套的证实", conclusion: "confirmed", process: "p", logic: "l", basis: "b" }; // 缺 facts/evidence/trail/detailTables
  const writeSnap = (checks) => writeFileSync(join(snapDir, "exec-P001-U1.json"), `lane 叙述文本若干行\n${JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: "P001-U1", checks, done: true })}`, "utf-8");
  writeSnap([goodConfirmed, badConfirmed]);
  let err = null;
  await registerUnitsFromSnapshots(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--register-unit", "P001-U1"], mkDeps(root, {}).deps).catch((e) => { err = e; });
  ok("O 快照含不合格 check → fail-closed 整体拒登记、零入账", err && err.code === "GATE" && readChecks(runDir).size === 0);
  // 救场降档：badConfirmed 降 suspect（免成套，处置理由入 logic）
  writeSnap([goodConfirmed, { ...badConfirmed, conclusion: "suspect", logic: "l【降档处置：原报 confirmed 但 facts/evidence/trail/detailTables 始终补不齐，降为疑点留痕，待人工定向重核】" }]);
  const r = await registerUnitsFromSnapshots(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--register-unit", "P001-U1"], mkDeps(root, {}).deps);
  const reg1 = readChecks(runDir);
  ok("O 降档后登记入账（confirmed + suspect 各一）", r.ok && reg1.get("P001|P001-C1")?.conclusion === "confirmed" && reg1.get("P001|P001-C7")?.conclusion === "suspect");
  ok("O confirmed 走真管道成套（问题包在册）", ip.listPackages(runDir).length === 1 && existsSync(join(root, "issues", "frag-ISS-1.json")));
  ok("O 疑点清单 xlsx 随写（SUS 顺发）", existsSync(join(root, "analysis", "疑点清单.xlsx")));
}

// ══════════ 夹具 P：B1 receiptFile 指针回执（P28-U1 实案形态）══════════
{
  console.log("夹具 P：receiptFile 指针回执");
  const root = mkProject("P");
  fixtureEvidence(root, FOUR_STATE_CHECKS[0].evidence[0].file);
  writeFileSync(join(root, "big-receipt.json"), JSON.stringify({ segment: "flow2-s3", checks: [FOUR_STATE_CHECKS[0]], done: true }, null, 2), "utf-8"); // 多行 pretty JSON
  const viaPtr = parseReceipt(`lane 叙述若干\n{"segment":"flow2-s3","receiptFile":"big-receipt.json","done":true}`, root);
  ok("P receiptFile 指针加载多行回执本体", viaPtr.checks?.length === 1 && viaPtr.checks[0].checkId === "P001-C1");
  ok("P 内联 checks 优先于指针", parseReceipt(`{"checks":[{"checkId":"X","conclusion":"suspect"}],"receiptFile":"big-receipt.json"}`, root).checks[0].checkId === "X");
  ok("P 指针文件缺失 → _receiptError（不静默当空）", Boolean(parseReceipt(`{"receiptFile":"不存在.json"}`, root)._receiptError));
  ok("P 无指针原样（parseJsonTail 行为不变）", parseReceipt(`{"checks":[],"done":true}`, root).done === true);
}

// ══════════ 夹具 Q：定性词闸精细化（B4-③，否定式白描不误伤）══════════
{
  console.log("夹具 Q：定性词闸精细化");
  const root = mkProject("Q");
  // 补 subjectEntity＋negativeImpact＋consequenceEvidence：主体闸/后果闸（2026-11-30 finding 同 confirmed 闸）先于定性词闸，
  // 不补则四条都因「缺主体标注/缺负面影响」被拒，测不到定性词闸（否定式白描放行须先过后果闸）
  const base = { checkId: "PX-C1", subject: "s", conclusion: "finding", process: "p", logic: "l", basis: "b", facts: "白描", evidence: [fixtureEvidence(root, "e.xlsx")], trail: [{ read: "r", conclusion: "c" }], detailTables: [{ table: "t", rows: 1 }], subjectEntity: "被审计单位", negativeImpact: "控制失效义务未履行", consequenceEvidence: "实际业务记录留痕" };
  ok("Q 定性断语拦（涉嫌造假）", !validateCheck("PX", { ...base, doubtBasis: "涉嫌造假" }).ok);
  ok("Q 定性断语拦（流程存在违规）", !validateCheck("PX", { ...base, doubtBasis: "流程存在违规" }).ok);
  ok("Q 否定式白描放行（损失额未认定）", validateCheck("PX", { ...base, doubtBasis: "损失额未认定，金额口径待核" }).ok);
  ok("Q 否定式白描放行（未见违规情形）", validateCheck("PX", { ...base, doubtBasis: "未见违规情形，但审批留痕缺失" }).ok);
}

// ══════════ 夹具 R：真实源件上的坏 fp/未知证据退件，整批冻结失败不得先登记前条 ══════════
{
  console.log("夹具 R：证据冻结 fail-closed（不补造批准绑定）");
  const root = mkProject("R");
  const runDir = mkRun("R", root);
  writePrograms(root);
  writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify({ units: [
    { unitId: "P001-U1", programId: "P001", 单元内容: "测试冻结", 验收口径: "真实源件", 产物: "测试核查" },
  ] }), "utf-8");
  const snapDir = join(runDir, "flow2-s3-snaps");
  mkdirSync(snapDir, { recursive: true });
  // 本线 FOUR_STATE_CHECKS[0] 挂基准四件，其 claims 指向 evidence/核对明细.xlsx：源件须同名，否则先被基准闸拦、测不到冻结
  const source = fixtureEvidence(root, FOUR_STATE_CHECKS[0].evidence[0].file, true);
  const good = { ...FOUR_STATE_CHECKS[0], evidence: [source] };
  const { deps } = mkDeps(root);
  const rejects = [
    { name: "非法旧 fp-1", evidence: [{ file: source.file, fp: "fp-1" }], reason: "证据 fp 与源件实测 SHA256 不符" },
    { name: "合法 16hex 但非源件哈希", evidence: [{ file: source.file, fp: "0".repeat(16) }], reason: "证据 fp 与源件实测 SHA256 不符" },
    { name: "合法 64hex 但非源件哈希", evidence: [{ file: source.file, fp: "0".repeat(64) }], reason: "证据 fp 与源件实测 SHA256 不符" },
    { name: "未知证据不自动补件", evidence: [{ file: "evidence/不存在.txt" }], reason: "evidence/不存在.txt" },
  ];
  for (const bad of rejects) {
    // 坏证据追加在合格源件之后：本线首条核查挂基准四件（claims 指向源件），整体替换会先被基准闸拦、测不到冻结
    writeFileSync(join(snapDir, "exec-P001-U1.json"), JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: "P001-U1",
      checks: [good, { ...good, checkId: "P001-C8", evidence: [...good.evidence, ...bad.evidence] }], done: true }), "utf-8");
    const err = await registerUnitsFromSnapshots(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--register-unit", "P001-U1"], deps).catch((e) => e);
    ok(`R ${bad.name} → 冻结 GATE、整批零登记`, err?.code === "GATE" && /证据冻结失败/.test(err.message) && err.message.includes(bad.reason)
      && readChecks(runDir).size === 0 && ip.listPackages(runDir).length === 0
      && !existsSync(join(root, "issues")) && !existsSync(join(root, "materials")));
  }
}

// ══════════ 夹具 S：定性线索 natureClue（2026-12-04 用户审准·可选字段：三侧白描/闸不减/旧片段兼容）══════════
{
  console.log("夹具 S：定性线索 natureClue（可选·三侧白描）");
  const root = mkProject("S");
  const runDir = mkRun("S", root);
  writePrograms(root);
  writeFileSync(join(root, "deliverables", "units.json"), JSON.stringify({ units: [
    { unitId: "P001-U1", programId: "P001", 单元内容: "x", 验收口径: "y", 产物: "z" },
  ] }), "utf-8");
  const good = { ...FOUR_STATE_CHECKS[0], evidence: [fixtureEvidence(root, FOUR_STATE_CHECKS[0].evidence[0].file)] };
  const CLUE = { requirement: "《控制管理办法》第5条要求对该环节设置复核控制（原文摘录：经办与复核须分岗）", carrier: "业务台账设有「复核人」栏位", execution: "2023年度台账「复核人」栏位均为空，未见复核留痕" };
  // 可选字段：缺省不强制（闸不减）；填了须三侧齐全白描
  ok("S 缺省不强制（无 natureClue 过闸）", validateCheck("P001", good).ok);
  ok("S 三侧白描齐全过闸（confirmed）", validateCheck("P001", { ...good, natureClue: CLUE }).ok);
  ok("S finding 带线索过闸（同闸不豁免）", validateCheck("P001", { ...good, checkId: "P001-C9", conclusion: "finding", doubtBasis: "复核留痕与制度要求匹配性存疑", natureClue: CLUE }).ok);
  ok("S 缺一侧拒（execution 空）", !validateCheck("P001", { ...good, natureClue: { ...CLUE, execution: "" } }).ok);
  ok("S 缺一侧拒（carrier 缺键）", !validateCheck("P001", { ...good, natureClue: { requirement: CLUE.requirement, execution: CLUE.execution } }).ok);
  ok("S 非对象拒（字符串）", !validateCheck("P001", { ...good, natureClue: "制度有要求" }).ok);
  ok("S 非字符串侧拒（对象装侧）", !validateCheck("P001", { ...good, natureClue: { ...CLUE, carrier: { 有栏位: true } } }).ok);
  ok("S 定性断语拦（设计缺失）", !validateCheck("P001", { ...good, natureClue: { ...CLUE, requirement: "制度对该控制设计缺失" } }).ok);
  ok("S 定性断语拦（执行失效）", !validateCheck("P001", { ...good, natureClue: { ...CLUE, execution: "复核控制执行失效" } }).ok);
  ok("S 定性断语拦（涉嫌造假·QUAL 同口径）", !validateCheck("P001", { ...good, natureClue: { ...CLUE, execution: "记录涉嫌造假" } }).ok);
  ok("S 否定式白描放行（未检索到/无栏位/未见记录）", validateCheck("P001", { ...good, natureClue: { requirement: "检索制度库未命中要求设此控制的条款", carrier: "台账无对应栏位", execution: "未见执行记录（2023年度全量）" } }).ok);
  ok("S 否定式白描放行（未见执行失效·词表扩展不误伤）", validateCheck("P001", { ...good, natureClue: { ...CLUE, execution: "未见执行失效情形，复核栏位留空待核" } }).ok);
  // 新片段三侧线索流转：fragment + rec 同步透传（走 registerChecks 真管道）
  const snapDir = join(runDir, "flow2-s3-snaps");
  mkdirSync(snapDir, { recursive: true });
  writeFileSync(join(snapDir, "exec-P001-U1.json"), JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: "P001-U1", checks: [{ ...good, natureClue: CLUE }], done: true }), "utf-8");
  const r = await registerUnitsFromSnapshots(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main", "--register-unit", "P001-U1"], mkDeps(root, {}).deps);
  const frag = JSON.parse(readFileSync(join(root, "issues", "frag-ISS-1.json"), "utf-8"));
  const rec = readChecks(runDir).get("P001|P001-C1");
  ok("S 新片段三侧线索流转（fragment.natureClue 三侧齐全）", r.ok && frag.natureClue?.requirement === CLUE.requirement && frag.natureClue?.carrier === CLUE.carrier && frag.natureClue?.execution === CLUE.execution);
  ok("S rec 同步透传（s3-checks.jsonl）", rec?.natureClue?.execution === CLUE.execution && rec?.natureClue?.requirement === CLUE.requirement);
  // 旧片段兼容：无 natureClue 的核查 → fragment/rec 均不写该键（条件展开，字节不漂移）
  const root2 = mkProject("S2");
  const runDir2 = mkRun("S2", root2);
  writePrograms(root2);
  writeFileSync(join(root2, "deliverables", "units.json"), JSON.stringify({ units: [{ unitId: "P001-U1", programId: "P001", 单元内容: "x", 验收口径: "y", 产物: "z" }] }), "utf-8");
  fixtureEvidence(root2, good.evidence[0].file);
  const snapDir2 = join(runDir2, "flow2-s3-snaps");
  mkdirSync(snapDir2, { recursive: true });
  writeFileSync(join(snapDir2, "exec-P001-U1.json"), JSON.stringify({ segment: "flow2-s3", programId: "P001", unitId: "P001-U1", checks: [good], done: true }), "utf-8");
  const r2 = await registerUnitsFromSnapshots(["--project-root", root2, "--run-dir", runDir2, "--caller", "pi-main", "--register-unit", "P001-U1"], mkDeps(root2, {}).deps);
  const frag2 = JSON.parse(readFileSync(join(root2, "issues", "frag-ISS-1.json"), "utf-8"));
  ok("S 旧片段兼容：无 natureClue 键（fragment/rec 条件展开不写缺省）", r2.ok && !("natureClue" in frag2) && !("natureClue" in readChecks(runDir2).get("P001|P001-C1")));
}
rmSync(t, { recursive: true, force: true });
console.log(`\nflow2-s3-selftest：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
