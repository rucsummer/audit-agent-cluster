// flow-v2 S3 核查执行段（1.0.0 P4 后补建，方案 §3.1"S3 核查执行"行 + §5.1 三类对象）
// 为什么需要它：P2/P4 建了 S1/S2/S4/S5，试点从头跑时 S4 没有"已证实问题"可喂——S3 是按已批准
// 程序产出三态结论（疑点/证实/证否/资料不足）并把证实问题即时成套（J08）的执行段。
// 语义对照方案：按实际输入依赖推进、S3 与 S4 可交错（证实一个登记一个，不等全程序跑完）；
// 证否必填排除依据+检索范围；资料不足挂主清单 demand + 阻塞任务，不强塞问题清单；
// 质量缺陷进 defect-registry（与业务 ISS 身份分离，§5.1）；核查清单随走随产（过程+结论+
// 逻辑+依据，§9"不只登记最终问题"）；无独立人工停点（§3.2：G3 已取消，本 runner 零 review 调用）。
// 形态照 flow2-s2 模式：核心 runFlow2S3(argv, deps) 依赖注入，selftest 以假 host 零模型驱动。
// 用法：node scripts/flow2-s3.mjs --project-root <项目根> --run-dir <runDir> [--caller pi-main]
//       [--programs <程序文件，默认 deliverables/programs.json>] [--concurrency N（默认 3，P1 依赖分波并发）]
// 并发语义：按程序"前置依赖"拓扑分波，波内 runPool 并发；worker 只派发+校验，
// 台账/人读件在波后由主线程串行落（fail-closed 不变：任一程序故障 → 本波成功结果落账后停线）。
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, openSync, fstatSync, closeSync } from "node:fs";
import { PY } from "../src/py-cmd.mjs";
import { join, resolve, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { canonicalJSON } from "../src/artifact-snapshot.mjs";
import { spawnSync } from "node:child_process";
import { productionDeps, assertStageDeps, defaultExecProgram } from "../src/flow2-deps.mjs"; // A1：生产依赖工厂＋入口能力核验（默认执行单元单源随迁）
import { recordDispatchTelemetry } from "../src/flow2-telemetry.mjs"; // 第 0 步计量：复用命中入账
import { loadAgentsForRun } from "../src/agents.mjs"; // A4：角色解析读本 run 已验证岗位快照
import { readLease, assertCanDispatch } from "../src/control.mjs";
import { submitJob, transitionJob, getJob, readJobs, inputHash, orphanFamilyOf, readJobPayload, appendJobReceipt, inputVersion, beginAttempt } from "../src/job-ledger.mjs";
import * as xr from "../src/extraction-rework.mjs"; // Layer2 残余重提闭环（设计稿§4）：缺陷回执闸/稳定重提键/checkpoint/park账/重提率监控
import { settleDispatch, withContractRetry, contractError, recoveryChain, claimViolation, claimsOf, chainDispatchedAt, CONTRACT_ERROR_CODE } from "../src/completion-contract.mjs"; // 完成契约：共享落账＋换号重派预算
import { parseJsonTail } from "../src/trailing-json.mjs";
import { verifyReadRegistration } from "../src/read-registration.mjs"; // C6：markRead/markAnalyzed 前验回执 done/摘要/解析产物指针
import { rulesBundleStamp } from "../src/rules-bundle.mjs";
import { runPool } from "../src/scheduler.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { assertHeldProjectLock } from "./flow2-s1.mjs"; // C07：stage service 锁上下文核验（与 S1 同闸）
import * as reg from "../src/materials-registry.mjs";
import { writeManifest, validatePack, normalizeEvidence, readManifest } from "../src/material-pack.mjs";
import { write疑点清单, write核查清单, whenXlsxIdle } from "../src/deliverables.mjs";
import { suspicionQualityGate, formatSuspicionIssues } from "../src/suspicion-quality.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import { checkHandoffs } from "../src/gates.mjs";
import { dependencyState } from "../src/program-dependencies.mjs"; // C06：依赖类型（program/unit 显式+旧字符串适配），就绪/等待/阻断判定权威
import { fileURLToPath } from "node:url";
import { loadRuleIds } from "../src/rule-ids.mjs"; // C08：规则层真实编号集（同一加载口，不各自实现）
import { validateProgramRuleScope } from "../src/policy-applicability.mjs"; // C08：方法范围闸（方案 §12）
import { validateBenchmarkBasis } from "../src/benchmark-gate.mjs"; // gold 基准闸（2026-11-25）：折算分母对合同约定、基准须权威来源、多计论断挂原子证据
import { TOOLS_DIR, POLICY_KB_DIR } from "../src/discipline-gates.mjs"; // 执行 JIT 自主检索知识：kb_search 与制度库路径单源（与 S2 同口径）
import { authorizeFinalPath, makeRunPathPolicy } from "../src/final-path-policy.mjs";

const RULES_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "..", "规则层"); // C08：规则层目录单源

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const argsAll = (argv, k) => argv.flatMap((a, i) => (a === `--${k}` ? [argv[i + 1]] : []));
const need = (argv, k) => { const v = arg(argv, k); if (!v) throw new Error(`缺 --${k}`); return v; };

// 默认执行单元 defaultExecProgram 迁 src/flow2-deps.mjs（A1 装配单源，行为不变；上方 import 回迁）。
const defaultDeps = () => productionDeps();
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** 程序责任角色 → 可派发 agent id。programs.json 的"责任角色"是人读复合串
 *  （如 "audit-scientist（finance）＋verifier"、"qa-gatekeeper＋人工"）——派发只取
 *  主责执行岗须在本次冻结岗位目录中，缺失或越权由人工纠正。 */
export const resolveAgent = (role, runDir) => {
  const primary = typeof role === "string" ? role.split(/[＋+（(；;]/)[0].trim() : "";
  const agents = loadAgentsForRun(runDir); // A4：角色解析读本 run 已验证岗位快照
  if (!["audit-scientist", "contract-analyst", "business-analyst"].includes(primary) || !Object.hasOwn(agents, primary)) {
    throw Object.assign(new Error(`责任角色主责执行岗无效或未登记：${primary || "空"}，请核对程序清单与本次岗位`), { code: "GATE" });
  }
  return primary;
};

/** 回执解析（B1 归一化第 12 类，2026-11-19）：先取末行 JSON；若它是「receiptFile 指针」
 *  （lane 把多行/大件回执写成文件、尾行只给 {…, receiptFile} 指针——P28-U1 实案：三键索引+指针，
 *  parseJsonTail 读不到本体），则按指针读文件全文解析（pretty 多行 JSON 合法）。内联 checks 在则内联优先。
 *  指针文件缺失/坏 JSON → 返回 { _receiptError }（上游按缺 checks 走 GATE，不静默当空）。 */
export const parseReceipt = (text, projectRoot) => {
  const tail = parseJsonTail(text);
  if (tail && !Array.isArray(tail.checks) && typeof tail.receiptFile === "string" && tail.receiptFile.trim()) {
    const rel = tail.receiptFile.trim().replace(/^\.[\\/]/, "");
    try {
      const doc = JSON.parse(readFileSync(join(projectRoot, rel), "utf-8"));
      return doc && typeof doc === "object" ? doc : { _receiptError: `receiptFile 不是对象：${rel}` };
    } catch (e) {
      return { _receiptError: `receiptFile 读取失败：${rel}（${e.message}）` };
    }
  }
  return tail;
};

// finding（2026-11-12 用户裁定新增）：合理性存疑·审计发现级——无数据矛盾但业务合理性存疑（如专业与岗位错配），
// 进问题清单/底稿通道，定性（损失/造假/分级）一律归人不落机器。故意不写进 lane 派发提示词：盲测先跑基线。
export const CONCLUSIONS = ["suspect", "confirmed", "refuted", "insufficient", "finding"];
const S3_CHECKS = "s3-checks.jsonl"; // runDir 下：核查结论 append-only（重放去重，崩溃续跑不丢已走程序）

const checksPath = (runDir) => join(runDir, S3_CHECKS);

/** 重放已有核查结论：同 programId+checkId 首写生效（重跑不重复登记、不重复成套）；
 *  op="supersede" 以新为准（非复用重派——新资料/缺口摘要变化触发——允许结论更新，append-only 不改历史行） */
export function readChecks(runDir) {
  const map = new Map();
  if (!existsSync(checksPath(runDir))) return map;
  for (const line of readFileSync(checksPath(runDir), "utf-8").split(/\r?\n/).filter(Boolean)) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; } // 坏尾行跳过
    if (!rec?.rec?.programId || !rec?.rec?.checkId) continue;
    const key = `${rec.rec.programId}|${rec.rec.checkId}`;
    if (rec.op === "check" && !map.has(key)) map.set(key, rec.rec);
    else if (rec.op === "supersede") map.set(key, rec.rec);
  }
  return map;
}

export const appendCheck = (runDir, rec, op = "check") => {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(checksPath(runDir), JSON.stringify({ op, rec }) + "\n", { flag: "a", encoding: "utf-8" });
};

/** 机读闸（fail-closed，D06 同口径）：结论枚举合法；证实必填事实+证据；证否必填排除依据+检索范围；资料不足必填缺口说明 */
/** 回执字段归一化（2026-11-15 熔断修复第二刀）：lane 21 起形态偏离的 10 起
 *  都是「内容对、形态偏」——同义字段名互换/装错位。校验前自动正名+留痕，正名后走原闸。
 *  只做无损映射（改键名/搬运嵌套值），不改任何语义内容；正名记录进 rec._normalized
 *  供台账可审计。未列的形态（新变体）仍走原闸拒绝——fail-closed 不放松。 */
export function normalizeCheck(c) {
  if (!c || typeof c !== "object") return c;
  const fixes = [];
  const N = (from, to, how = "rename") => {
    if (c[from] !== undefined && c[to] === undefined) { c[to] = c[from]; delete c[from]; fixes.push(`${from}→${to}(${how})`); }
  };
  // ①结论档字段互换（P01-U3/P09-U1/P10-U2 实案：结论在 status/id/result，叙述在 title/object/conclusion 本身）
  if (!["suspect","confirmed","refuted","insufficient","finding"].includes(c.conclusion)) {
    for (const k of ["status","id","result"]) {
      if (["suspect","confirmed","refuted","insufficient","finding"].includes(c[k])) {
        const narr = c.conclusion; // 原位置装的可能是叙述
        c.conclusion = c[k]; delete c[k];
        fixes.push(`${k}→conclusion(结论互换)`);
        // 叙述进 subject（若空）或追加 logic
        if (typeof narr === "string" && narr.trim()) {
          if (!c.subject) { c.subject = narr; fixes.push("原conclusion叙述→subject"); }
          else c.logic = (c.logic ?? "") + `\n【归一化追加叙述】${narr.slice(0, 300)}`;
        }
        break;
      }
    }
  }
  // ②checkId 同义（P10-U2 实案：id）
  N("id", "checkId");
  // ③subject 同义（P10-U2：object）
  N("object", "subject");
  // ④evidence 同义（P03-C13/P13-U3：basis 装对象数组或字符串数组）
  if (c.evidence === undefined && c.basis !== undefined) {
    if (Array.isArray(c.basis)) { c.evidence = c.basis.map(e => typeof e === "string" ? { file: e } : e); fixes.push("basis→evidence(数组)"); }
    else if (typeof c.basis === "string") { c.basis = c.basis; /* 字符串 basis 是叙述字段，不动 */ }
  }
  // 键名映射第 13 类（P27-U3 实案）：title/keyFacts/runs/materialPack 装内容（实质全齐）
  if (!c.subject && typeof c.title === "string") { c.subject = c.title; delete c.title; fixes.push("title→subject"); }
  if (!String(c.facts ?? "").trim() && typeof c.keyFacts === "string" && c.keyFacts.trim()) { c.facts = "事实：" + c.keyFacts; fixes.push("keyFacts→facts"); }
  if (!(c.evidence ?? []).length && (c.materialPack || Array.isArray(c.runs))) {
    c.evidence = [...(c.materialPack ? [{ file: c.materialPack }] : []), ...(Array.isArray(c.runs) ? c.runs.map(r => ({ file: "engine:" + r })) : [])];
    fixes.push("materialPack/runs→evidence");
  }
  if (!(Array.isArray(c.trail) && c.trail.length) && typeof c.keyFacts === "string" && c.keyFacts.trim()) {
    c.trail = [{ read: c.keyFacts.slice(0, 120), conclusion: "详见 evidence" }];
    fixes.push("keyFacts→trail");
  }
  if (typeof c.keyFacts === "string") delete c.keyFacts;

  // evidence 元素是字符串 → {file}（P09-U2 实案）
  if (Array.isArray(c.evidence) && c.evidence.some(e => typeof e === "string")) {
    c.evidence = c.evidence.map(e => typeof e === "string" ? { file: e } : e);
    fixes.push("evidence字符串元素→{file}");
  }
  // ⑤trail 形态（P09-U1 字符串箭头链 / P06-U1 字符串数组 / P11-U3? 平行对象）
  if (typeof c.trail === "string" && c.trail.trim()) {
    const steps = c.trail.split("→").map(s => s.trim()).filter(Boolean);
    c.trail = steps.map((s, i) => ({ read: s, conclusion: i === steps.length - 1 ? "完成（见 logic）" : "已执行（描述见 read）" }));
    fixes.push("trail字符串→时序链");
  } else if (Array.isArray(c.trail) && c.trail.length && typeof c.trail[0] === "string") {
    c.trail = c.trail.map((s, i) => ({ read: String(s), conclusion: i === c.trail.length - 1 ? "完成（见 logic）" : "已执行（描述见 read）" }));
    fixes.push("trail字符串数组→二元组");
  } else if (c.trail && typeof c.trail === "object" && !Array.isArray(c.trail) && Array.isArray(c.trail.read)) {
    const concl = typeof c.trail.conclusion === "string" ? c.trail.conclusion : (Array.isArray(c.trail.conclusion) ? String(c.trail.conclusion[0] ?? "") : String(c.trail.conclusion ?? ""));
    c.trail = c.trail.read.map((r, i) => ({ read: String(r), conclusion: i === c.trail.read.length - 1 ? (concl || "完成（见 logic）") : "已执行（描述见 read）" }));
    fixes.push("trail平行对象→zip时序链");
  }
  // ⑥gap 缺规范资料名键（P13-U2 实案：内容在『缺什么』）
  if (c.gap && typeof c.gap === "object" && !String(c.gap.资料名 ?? "").trim() && String(c.gap.缺什么 ?? "").trim()) {
    c.gap.资料名 = String(c.gap.缺什么).split(/[；;。,，、\n]/)[0].slice(0, 40) || "待补充资料";
    fixes.push("gap补资料名键(取缺什么首段)");
  }
  // ⑦finding facts 空、doubtBasis 装事实（P11-U2-C11/P13-C10 实案）——提取首句
  if (c.conclusion === "finding" && !String(c.facts ?? "").trim() && String(c.doubtBasis ?? "").trim()) {
    const db = String(c.doubtBasis);
    const p = db.indexOf("。");
    c.evidence = c.evidence ?? [];
    c.facts = "事实：" + (p > 0 ? db.slice(0, p + 1) : db.slice(0, 200));
    fixes.push("doubtBasis首段→facts");
  }
  // ⑧facts 字符串数组 → 拼句（P09-U2-C7 实案）
  if (Array.isArray(c.facts)) { c.facts = c.facts.filter(Boolean).join("；"); fixes.push("facts数组→拼句"); }
  if (fixes.length) c._normalized = fixes;
  return c;
}
/** gap③：evidence file 纯路径闸——file 须项目内纯相对路径，禁把定位/说明词拼在路径后。
 *  实案 P17-U3-C2/P29-U2-C3：「资料/结算单/23年_历史项目6月.pdf 第4页签署栏」「run_xxx.json（全150行…）」
 *  → freezeEvidence 把整串当路径 authorizeFinalPath → PATH_NOT_FOUND fail-closed 整线停。本闸在机读闸阶段
 *  拒（退件走定向更正重派 ≤2 轮），不让缺陷流到冻结闸停线。机器判据：file 含_whitespace_或全角描述括号
 *  （）「」『』〔〕 → 判拼描述（历史项目全量 150 条合法证据路径无_whitespace/无全角括号，实证不误伤；契约 execPrompt
 *  本就禁「带空格的混杂描述」）。定位放 loc、说明放 note（evidence={file,loc,note}）。返回违规 reason 或 null。 */
export function evidenceFileViolation(where, ev) {
  if (!Array.isArray(ev)) return `evidence 须为数组（${where}）`;
  for (const e of ev) {
    if (typeof e === "string" || !(e && typeof e === "object")) return `evidence 须为对象数组 [{file,loc,note}]（${where}）——字符串路径会被 S4 素材包闸拒`;
    const file = String(e.file ?? e.path ?? "").trim();
    if (!file) return `evidence 缺 file（${where}）——缺 file 的对象会被 S4 素材包闸拒`;
    if (/\s/.test(file) || /[（）「」『』〔〕]/.test(file)) return `evidence file 须纯路径禁拼描述（${where}）：「${file}」——页/sheet/行定位放 loc、说明放 note，不拼 file 后（否则冻结闸把整串当路径 PATH_NOT_FOUND 停线）`;
  }
  return null;
}
// 定性词闸共享判据（B4-③ 精细化 2026-11-19）：只拦定性断语，不拦否定式白描——
// 「损失额未认定」「未见违规情形」是事实状态白描不是定性（p6 实案误伤）。
// 规则：定性词前后 4 字内带否定/不确定标记（未/无/不/没有/难以/尚/待/是否）即放行，否则拦。
// natureClue 三侧线索（2026-12-04 用户审准）复用同一逻辑，词表另覆盖设计/执行缺失类断语。
const QUAL = /造假|挂靠|舞弊|损失|违法|违规/;
const QUAL_NATURE = /造假|挂靠|舞弊|损失|违法|违规|设计缺失|设计缺陷|执行缺失|执行缺陷|执行失效|控制缺失|控制失效/;
const qualAssertionHit = (text, re = QUAL) => {
  const s = String(text);
  return [...s.matchAll(new RegExp(re.source, "g"))].find((m) => {
    const ctx = s.slice(Math.max(0, m.index - 4), m.index + m[0].length + 4);
    return !/未|无|不|没有|难以|尚|待|是否/.test(ctx);
  }) ?? null;
};
export function validateCheck(programId, c) {
  const where = `${programId}/${c?.checkId ?? "?"}`;
  if (!c || typeof c !== "object") return { ok: false, reason: `核查回执不是对象：${where}` };
  if (!c.checkId || !String(c.checkId).trim()) return { ok: false, reason: `核查回执缺 checkId：${where}` };
  if (!CONCLUSIONS.includes(c.conclusion)) {
    return { ok: false, reason: `结论非法（${where}）：${c.conclusion}，只接受 ${CONCLUSIONS.join("/")}——不以 agent 返回 done 代替业务判断` };
  }
  if (c.conclusion === "confirmed" && (!String(c.facts ?? "").trim() || !(c.evidence ?? []).length)) {
    return { ok: false, reason: `证实结论缺白描事实或证据（${where}）——"证实"须有对应程序、证据和核查结论` };
  }
  // 素材包契约（S4 fail-closed 闸同一口径，p5-f6 实案 40+ 包回执偏差在 S4 才爆、返工成本巨大）：
  // 证实必须带结构合规的 trail/evidence/detailTables，当场退件走更正重派，不让缺陷流到 S4。
  if (c.conclusion === "confirmed") {
    const trail = c.trail ?? [];
    if (!Array.isArray(trail) || !trail.length) return { ok: false, reason: `证实缺侦查轨迹 trail（${where}）——时序链非空才允许入问题清单` };
    const broken = trail.findIndex((s) => !String(s?.read ?? "").trim() || !String(s?.conclusion ?? "").trim());
    if (broken >= 0) return { ok: false, reason: `trail 第 ${broken + 1} 步缺 read/conclusion（${where}）——断链步须补齐或并入相邻步` };
    const ev = c.evidence ?? [];
    const evBad = evidenceFileViolation(where, ev); // gap③：对象格式＋file 纯路径（禁拼描述），违则退件更正重派
    if (evBad) return { ok: false, reason: evBad };
    if (!Array.isArray(c.detailTables) || !c.detailTables.length) {
      return { ok: false, reason: `证实缺 detailTables 明细表声明（${where}）——底稿全量明细挂载需要表名清单` };
    }
  }
  // 主体闸（2026-11-24 用户裁定·实体优先）：confirmed/finding 必须是被审计单位自身控制失效；
  // 第三方（供应商/承包商）内部控制问题归 defects，不得进问题通道。subjectEntity 必填、机器可判。
  if (c.conclusion === "confirmed" || c.conclusion === "finding") {
    const se = String(c.subjectEntity ?? "").trim();
    if (!se) return { ok: false, reason: `缺 subjectEntity 主体标注（${where}）——须标「被审计单位」或「第三方」；审计只找被审计单位自身控制失效问题` };
    if (/第三方|供应商|承包商/.test(se)) return { ok: false, reason: `主体为第三方（${where}）——供应商/承包商内部控制问题归 defects，不进问题清单/底稿/报告（主体限定通用规则）` };
  }
  // 实际后果证据闸（2026-11-24 用户裁定·证据充分性；2026-11-30 扩面 confirmed||finding 同闸·问题资格唯一标准）：
  // 问题＝差异（数据/合理性）＋负面影响＋被证实，或违规违法。confirmed 与 finding 同卡 negativeImpact＋consequenceEvidence；
  // 重算内部一致（算术自洽）不算证实。finding 曾是防漏报登记通道（11-12），资格闸落空根因即在此豁免——闸在问题清单
  // 出生处（registerConfirmed 发 ISS 号之前）统一执行，三要件不齐不得免检入问题通道。负面影响含非金额后果（评标公正/
  // 采购质量/合规风险/义务未履行），但风险须已物化为实际业务行为且有证据；违规违法路线 negativeImpact＝违反强制规定本身、
  // consequenceEvidence＝违规行为已实际发生的证据（无需金额传导）。降级去处：影响判不了→insufficient＋取证方向；
  // 查明无影响→refuted（差异属实但问题不成立，差异留痕不抹）——suspect 只属于还没核查的初始态。
  if (c.conclusion === "confirmed" || c.conclusion === "finding") {
    if (!String(c.negativeImpact ?? "").trim()) return { ok: false, reason: `证实缺 negativeImpact 负面影响（${where}）——差异须造成多计/少计/损失/义务未履行等实际后果，或评标公正/采购质量/合规风险等非金额后果（风险须已物化为实际业务行为）；仅差异无负面影响不是问题` };
    if (!String(c.consequenceEvidence ?? "").trim()) return { ok: false, reason: `证实缺 consequenceEvidence 实际后果证据（${where}）——须证实差异传导到实际结算/付款/义务/评标/服务（结算单/付款凭证/实际服务记录/评标记录/签署页原件），重算内部一致不算证实；影响判不了→insufficient＋取证方向，查明无影响→refuted（差异属实但问题不成立），不得免检入问题清单` };
  }
  // 基准正确性审查闸（gold anchor，2026-11-25）：公式重算只证「算得对」，证不了「算的是对的那个基准」。
  // M-01 实案：折算分母取台账自载应出勤天数算出多计 150,000.00 元，招标文件第五章 4.2（3）约定的
  // 每月 22 天口径是 160,000.00 元——差 1.07 倍，而两套算法各自公式重算都是 0 错误。
  // 差异／多计论断必须挂权威基准（合同／招标／制度／法规）＋条款号＋原文摘录；折算类另须声明折算分母
  // 且分母出处须是合同约定（OS-07 约定优先）；带金额的论断须拆原子论断、逐条挂已登记证据。
  // 判据在 src/benchmark-gate.mjs——S2 执行单元闸与 verifier 复核协议共用同一口径，不各自实现。
  const bench = validateBenchmarkBasis(where, c);
  if (!bench.ok) return bench;
  if (c.conclusion === "refuted" && (!String(c.exclusion ?? "").trim() || !String(c.searchScope ?? "").trim())) {
    return { ok: false, reason: `证否缺排除依据或检索范围（${where}）——反向证据同样留痕成条` };
  }
  // finding（合理性差异·审计发现级）：2026-11-30 结论模型统一——与 confirmed 同闸（negativeImpact＋consequenceEvidence
  // 已在上方后果闸扩面同卡，三要件不齐降 suspect/insufficient/refuted 不得免检入问题通道）；入问题通道故成套要求同
  // confirmed（facts/evidence/trail/detailTables），另必填 doubtBasis（存疑依据句：为什么存疑，禁带"造假/挂靠/损失"等
  // 定性词——定性归人）；状态列收敛「证实」，合理性身份走差异类型列（11-19 裁定意图保）。
  if (c.conclusion === "finding") {
    // evidence 归一化后可能为空数组：finding 以 facts 为事实底线（evidence 缺失时 doubtBasis 承载证据性叙述，
    // 归一化第⑦类已从 doubtBasis 提取 facts；空 evidence 不再独立拒——p6 实案 P11-C11）
    if (!String(c.facts ?? "").trim()) {
      return { ok: false, reason: `finding 缺白描事实或证据（${where}）——审计发现级仍须事实+证据打底` };
    }
    const trail = c.trail ?? [];
    if (!Array.isArray(trail) || !trail.length) return { ok: false, reason: `finding 缺侦查轨迹 trail（${where}）——时序链非空才允许入问题清单` };
    if (!Array.isArray(c.detailTables) || !c.detailTables.length) {
      return { ok: false, reason: `finding 缺 detailTables 明细表声明（${where}）——成套口径同证实` };
    }
    // gap③：finding 与 confirmed 同卡 evidence file 纯路径（实案 P29-U2-C3 finding 四条全拼描述）。
    // finding 允许空 evidence（facts 底线，p6 P11-C11）；非空则逐条验对象格式＋纯路径，违则退件更正重派。
    const findingEvBad = evidenceFileViolation(where, c.evidence ?? []);
    if (findingEvBad) return { ok: false, reason: findingEvBad };
    if (!String(c.doubtBasis ?? "").trim()) {
      return { ok: false, reason: `finding 缺 doubtBasis 存疑依据句（${where}）——只写为什么存疑，禁带定性词` };
    }
    // 定性词闸（B4-③ 精细化 2026-11-19）：判据单源模块级 qualAssertionHit（natureClue 三侧线索复用同一逻辑）
    const qualHit = qualAssertionHit(c.doubtBasis);
    if (qualHit) {
      return { ok: false, reason: `finding 的 doubtBasis 含定性断语「${qualHit[0]}」（${where}）——定性归人，存疑依据只许白描（否定/待定式白描如「损失额未认定」放行）` };
    }
  }
  if (c.conclusion === "insufficient") {
    // gap 结构化：对象须有非空资料名；文本兜底非空（旧格式兼容）
    if (c.gap && typeof c.gap === "object") {
      if (!String(c.gap.资料名 ?? c.gap.name ?? "").trim()) return { ok: false, reason: `资料不足缺口的结构化 gap 缺资料名（${where}）` };
    } else if (!String(c.gap ?? "").trim()) {
      return { ok: false, reason: `资料不足缺缺口说明（${where}）` };
    }
  }
  // 定性线索（2026-12-04 用户审准·可选字段）：三侧白描事实——requirement 制度有无要求设此控制＋条款 /
  // carrier 载体有无对应栏位 / execution 有无执行记录。供发现层定性直接引用、不重读证据
  // （线索只是白描依据，定性类别仍归人/发现层结论）。可选——缺省不强制（闸不减）；填了须三侧齐全
  // 非空字符串且白描（定性断语拦，QUAL 同口径＋设计/执行缺失词）。
  if (c.natureClue !== undefined) {
    const nc = c.natureClue;
    if (!nc || typeof nc !== "object" || Array.isArray(nc)) return { ok: false, reason: `natureClue 须为对象 {requirement,carrier,execution}（${where}）——三侧白描事实，非定性断语` };
    for (const [k, label] of [["requirement", "制度侧（有无要求设此控制＋条款）"], ["carrier", "载体侧（有无对应栏位）"], ["execution", "执行侧（有无执行记录）"]]) {
      const text = nc[k];
      if (typeof text !== "string" || !text.trim()) return { ok: false, reason: `natureClue 缺 ${k} ${label} 白描（${where}）——记了就须三侧齐全（查不到如实写「未检索到/未见」）；整个字段缺省可不填` };
      const hit = qualAssertionHit(text, QUAL_NATURE);
      if (hit) return { ok: false, reason: `natureClue.${k} 含定性断语「${hit[0]}」（${where}）——线索只许白描事实（有/无/未见＋出处），定性归人/发现层结论（否定式白描如「未见执行记录」放行）` };
    }
  }
  return { ok: true };
}

function readPrompt(item) {
  return [
    `你是文档提取与分析角色（${item.agent ?? "doc-extractor"}）。任务：实读项目资料《${item.name}》（主清单 ${item.itemId}）；项目根即本会话工作目录，读写限项目根内。`,
    `要求：通读全件，形成结构化摘要（覆盖范围、期间、关键数据/条款、缺页或缺项）；不得只凭文件名或目录下结论。`,
    `回执最后一行 JSON：{"itemId":"${item.itemId}","summary":"结构化摘要（不少于 100 字）","limits":"适用限制或缺项","done":true}`,
  ].join("\n");
}
/** 引擎库表清单探测（2026-11-18 A5：派发词不再硬编码某项目表名行数——换项目即误导，违反通用性红线）。
 *  读项目 ae.duckdb 真实表清单（duckdb_tables 估算行数）；库不在/读失败返回 null（prompt 转自查指引）。
 *  json.dumps 默认 ensure_ascii=True：ASCII 转义输出，免疫 Windows 控制台 GBK 码页。 */
function engineInventoryNote(projectRoot) {
  const db = join(projectRoot, "analysis", "审计引擎", "ae.duckdb");
  if (!existsSync(db)) return null;
  const script = 'import sys,json,duckdb\ncon=duckdb.connect(sys.argv[-1],read_only=True)\nrows=con.execute("select table_name,estimated_size from duckdb_tables() order by table_name").fetchall()\nprint(json.dumps(rows))';
  const p = spawnSync(PY.cmd, [...PY.args, "-c", script, db], { encoding: "utf-8" });
  if (p.status !== 0) return null;
  try {
    const rows = JSON.parse(p.stdout).filter(([n]) => !/^run_/.test(n)); // run_* 是引擎运行单划痕表，不入清单
    const MAX = 40; // 上下文预算：封顶 40 张+余量计数（p6 实测库已 170+ 张，多为 lane 工作表——全量注入会爆派发词）
    const shown = rows.slice(0, MAX);
    const more = rows.length > shown.length ? `；另有 ${rows.length - shown.length} 张（多为前序 lane 工作表，show tables 自查）` : "";
    return shown.map(([n, e]) => `${n}（约${e}行）`).join("、") + more;
  } catch { return null; }
}

// ── 执行 JIT hybrid（终版方案 §3，第四波）：启动资料包＋轻量指针＋自主补检索＋蒸馏回传 ──
// hybrid＝部分预载保速度＋其余自主探索（Anthropic context engineering，金融低动态适合）：
// 派发词只附路径/hash/定位摘要指针，不塞全文；执行 agent 据启动包起步，其余资料执行中自主 JIT 取用。
// 第七波（2026-11-27 用户裁定「执行 agent 更自主更通用」）：execPrompt 增自主审计师定位＋通用方法论（纲领八条同源）
// ＋自主判断＋边界保留；类型特定示例（专业匹配/折算天数/实案金额）一律退出派发词——参数归规则层/KB，prompt 只给原则与验收契约。

/** 轻量指针：解析件路径＋内容指纹（sha256 前 12 位）。路径优先取轻量摘要回执 files（l1/l2 解析文本 rel），
 *  其次名称即路径；hash 供执行 agent 确认消费同一解析版本（parse-once 缓存键思路），取不到如实标缺不编造。
 *  每 run 算一次随 analyzed 传入，程序间共享；封顶 6 件＋余量计数（派发词上下文预算）。 */
export function materialPointer(projectRoot, item) {
  const receiptFiles = (item.receipts?.analyzed ?? []).at(-1)?.files ?? [];
  const rels = receiptFiles.map((f) => String(f?.rel ?? f ?? "").trim()).filter(Boolean);
  if (!rels.length && /[\\/]/.test(String(item.name ?? ""))) rels.push(String(item.name).replace(/\\/g, "/"));
  const files = rels.slice(0, 6).map((rel) => {
    try { return { rel, hash: sha256(readFileSync(join(projectRoot, rel))).slice(0, 12) }; }
    catch { return { rel, hash: null }; } // 文件不在盘/不可读：指针照给，hash 如实标缺
  });
  return { files, more: Math.max(0, rels.length - files.length) };
}

// 缺口关联只证明登记过需求；自动续核须全部资料已分析且实际文件可读。
function materialGapState(projectRoot, runDir, records) {
  const queue = new Map(reg.readGapQueue(projectRoot).map((q) => [q.gapId, q]));
  const items = new Map(reg.list(projectRoot).map((it) => [it.itemId, it]));
  const inputs = new Map();
  const policy = { ...makeRunPathPolicy({ projectRoot, runDir }), readRoots: [projectRoot] };
  const gaps = records.map((rec) => {
    const q = queue.get(rec.gapQueueId);
    const out = { programId: rec.programId, checkId: rec.checkId, gapQueueId: rec.gapQueueId ?? null,
      itemIds: q?.itemIds ?? [], gap: rec.gap, reason: "" };
    if (!Array.isArray(q?.itemIds) || !q.itemIds.length) {
      out.reason = "缺口尚未关联资料主清单条目，待档案登记";
      return out;
    }
    for (const id of q.itemIds) {
      const item = items.get(id);
      if (!item || item.retired || item.status !== "已分析") { out.reason = "等待全部相关资料到位并完成实读"; break; }
      const refs = item.receipts?.analyzed?.at(-1)?.files ?? [];
      const files = refs.length ? refs : /[\\/]/.test(String(item.name ?? "")) ? [item.name] : [];
      if (!files.length) { out.reason = "资料已登记，但缺少可核对的文件指针"; break; }
      const hashes = [];
      try {
        for (const f of files) {
          const rel = f?.rel ?? f;
          if (typeof rel !== "string" || !rel.trim()) throw new Error("无效文件指针");
          const allowed = authorizeFinalPath({ ...policy, target: resolve(projectRoot, rel), action: "read" });
          if (!allowed.ok) throw new Error(allowed.reason);
          const fd = openSync(allowed.path, "r");
          try {
            const st = fstatSync(fd);
            if (!st.isFile() || !st.size) throw new Error("文件缺失或为空");
            hashes.push({ file: rel.replace(/\\/g, "/"), hash: sha256(readFileSync(fd)) });
          } finally { closeSync(fd); }
        }
      } catch { out.reason = "相关文件缺失、为空、不可读或不在获准范围，不能自动续核"; break; }
      hashes.sort((a, b) => a.file.localeCompare(b.file));
      inputs.set(id, { itemId: id, files: hashes });
    }
    return out;
  });
  const ordered = [...inputs.values()].sort((a, b) => a.itemId.localeCompare(b.itemId));
  return { ready: gaps.length > 0 && gaps.every((g) => !g.reason), gaps, inputs: ordered,
    fingerprint: sha256(canonicalJSON(ordered)).slice(0, 16) };
}

// 收料任务只关闭“收到并已登记实读”的执行事项，不表示事实证实或人工批准。
function closeCollectedGap(runDir, record, materialInput, now) {
  let job = getJob(runDir, record.gapJobId);
  if (!job || job.action !== "collect-material" || !job.jobId.startsWith(`flow2-s3:gap:${record.programId}:${record.checkId}`)) return;
  if (job.status === "blocked") {
    const resumed = beginAttempt(runDir, job.jobId, { kind: "material-received", reason: "相关文件已到位、已登记实读，缺口项续核完成", now });
    if (!resumed.ok) throw Object.assign(new Error(`收料任务收尾失败：${resumed.reason}`), { code: "GATE" });
    job = resumed.job;
  }
  if (["received", "queued"].includes(job.status)) {
    const closed = transitionJob(runDir, job.jobId, "done", { expectedStatus: job.status, now,
      receipt: { gate: "material-available", status: "done", inputFingerprint: materialInput.fingerprint, inputs: materialInput.inputs } });
    if (!closed.ok) throw Object.assign(new Error(`收料任务收尾失败：${closed.reason}`), { code: "GATE" });
  }
}

/** 启动包相关性（确定性判据，不调 AI）：程序文本显式引 itemId／资料挂链本程序／规范资料键现于程序文本
 *  任一命中即入启动包；未命中降轻量指针区（JIT 自取，不是不可达）——预判只是起点，不是边界。 */
export function startupRelevant(program, item, extraText = "") {
  const text = JSON.stringify(program) + extraText;
  if (item.itemId && text.includes(item.itemId)) return true;
  if ((item.links?.programs ?? []).includes(program.id)) return true;
  const key = reg.canonicalMaterialKey(item.name);
  return key.length >= 2 && text.includes(key);
}

const pointerText = (i) => {
  const files = i.pointer?.files ?? [];
  if (!files.length) return `〔解析件指针未登记——按主清单（资料清单/主清单.json）${i.itemId} 定位〕`;
  return `〔${files.map((f) => `${f.rel}${f.hash ? `（hash ${f.hash}）` : "（hash 未取到）"}`).join("；")}${i.pointer.more ? `；另有 ${i.pointer.more} 件见主清单回执` : ""}〕`;
};

function execPrompt(program, analyzed, gaps = [], engineNote = null, relevanceText = "") {
  const startup = analyzed.filter((i) => startupRelevant(program, i, relevanceText));
  const rest = analyzed.filter((i) => !startupRelevant(program, i, relevanceText));
  return [
    `你是核查执行角色（${program.责任角色 ?? "business-analyst"}）。当前为 flow-v2 S3：按已批准程序执行核查。`,
    `程序（${program.id} ${program.事项名称 ?? ""}）：${JSON.stringify(program)}`,
    `【自主审计师定位】程序给的是目标＋验收契约＋风险方向，不是操作脚本——怎么查、取哪些资料、用什么方法、按什么顺序，由你自主设计核查路径；程序步骤仅是方向性 guidance，可增删调整，你设计的核查路径与理由写进 process/trail。据本项目审计类型与方法论自主判断，不套固定核查模板——审计类型见 analysis/s2-domain-plan.json 的 auditType（S2 研判、随方案 G1 审）与方案正文（未判类型的据项目背景自判）；类型知识从规则层／行业知识库与 kb_search 检索获取，本提示词不预设类型特定核查步骤。`,
    `【通用审计方法论（跨类型恒定原则；类型参数自取）】`,
    `- 风险导向：核查范围与深度按被审计单位自身控制失效的可能性与影响程度定，盯自身控制风险，不替第三方查内控。`,
    `- 职业怀疑与证据独立：差异不等于问题；先问证据怎么产生、来源是否独立于被核对象、能否相互印证还是同源循环——拿被核对象核抄它做出的记录必然零差异，那不是核查。`,
    `- 实质重于形式：判经济实质与适当性，不判表面标签或形式合规；无明文门槛不等于实质合理。`,
    `- 主体归因：见现象先问背后被审计单位什么控制（设计或运行）失效——答得出保留并重定位，答不出纯第三方内部事才剔除。`,
    `- 证据为本（先证据后结论）：结论由证据推出并可溯源，假设从观察生长，不预填答案；每个判断指回具体证据。`,
    `- 质疑基准本身：比对基准（口径／来源／分母／期间／范围）本身也是核查对象——所用基准（结算单／台账／约定口径）对不对要先核，不默认基准正确；基准口径选错，公式重算零错误照样得出错的答案。`,
    `- 重要性权衡与充分覆盖：数据可得时默认全量非抽样，零命中留痕也是结论；重要性是性质×数量×系统性的判断，不是阈值表。`,
    `- 知止：证据不足如实说（insufficient），不确定就降档或升级，不硬凑结论；成因未定的异常不得自行解释过去。`,
    `【自主判断】证据充分性由你判：现有证据够不够支撑结论档——够且成套齐全才 confirmed/finding，有线索未坐实 suspect，证据不足 insufficient，查无异常 refuted（留痕）。结论档是你据证据给出的风险定性建议；最终定性／定级／损失认定归人（G4），你只写白描事实与依据对照。何时 JIT 补检索、何时重读存疑原件、要不要扩大核查范围，由你自主决定并在 trail 留痕。`,
    `【hybrid 启动资料包＋轻量指针】（只给路径/hash/定位摘要指针，不塞全文；全文按指针自取，摘要全文在主清单可回溯）：`,
    `启动资料包（按程序文本/挂链预判相关——预判只是起点不是边界，包外资料程序需要就自取）：`,
    ...(startup.length ? startup.map((i) => `- ${i.itemId}《${i.name}》${pointerText(i)}：${String(i.summary ?? "").slice(0, 250)}`) : [`- （无预判相关件——从下方轻量指针与主清单自主选料）`]),
    `其余已解析资料（轻量指针＋摘要头，执行中按需 JIT 取用）：`,
    ...(rest.length ? rest.map((i) => `- ${i.itemId}《${i.name}》${pointerText(i)}｜摘要头：${String(i.summary ?? "").slice(0, 80)}`) : [`- （无）`]),
    `同 checkId 结论由编排器去重复用——已回过的结论会在回执里原样返回，照填即可。`,
    `资料不足口径（2026-10-25 用户裁定）：insufficient 结论 = 记账等资料——缺口自动进资料清单（向被审计单位索取），人拿清单去要资料，到位后再用 --retry-note 点名重跑该程序；本轮不许自动重跑（不要试图当下补齐重核）。`,
    `提取残余缺陷通道（Layer2，外部交叉验证发现提取错的正轨）：用外部锚点（台账 vs 结算、跨文档比对等外部交叉验证）发现提取件内容与源件不符（OCR 误读/缺行/乱码——内部一致性锚点查不出的）时，不要自行渲染重读原件替代提取件（临时重读不落盘不登记，下次跑回潮）——把缺陷列入回执 blockedOnExtraction 数组交编排器：编排器派资料员重提任务 durable 修复，本单元 park 零耗等待，修好后带 checkpoint 断点续跑重派（不重头）。每项：{"checkId":"关联核查项","source_file":"源件项目内相对路径（须实存）","extracted":"提取件相对路径（可选）","page":页码,"table":"表名（page/table 至少给一个）","spans":[[x,y,w,h]坐标（可选）],"defect":"错在哪（白描）","expected":"应该是什么（外部锚点依据）","evidence":"外部交叉证据（文件＋定位）","level":"P0/P1/P2"}。回 blockedOnExtraction 时 checks 可只给已完成部分（允许空数组），并必须给 checkpoint:{"progress":"核查已走到哪（断点描述）","conclusions":["已得结论要点"],"consumed":["已消费提取件相对路径"]}——续跑靠它。重提有界轮次（≤3），达上限转人工裁决；同一缺陷不重复投递凑轮次。`,
    `【引擎接线】结构化数据已备好（不许重新解析原始件来认表）：项目内 analysis/审计引擎/ae.duckdb${engineNote ? ` 已有——${engineNote}` : "——表清单先自查：python -c \"import duckdb;print(duckdb.connect(r'analysis/审计引擎/ae.duckdb',read_only=True).execute('show tables').fetchall())\""}；若本项目另有结构化件（如 extracted/ 下 JSON）以资料清单登记为准。凡计算类核查（复算/比对/筛选/汇总）：一律用引擎跑（python scripts/ae.py profile --table <表名> --db analysis/审计引擎/ae.duckdb｜check 同上｜run --rule <你的规则yaml> --out analysis/${program.id}/），**禁止手写复算脚本**；规则写在 yaml 里（name/formula"列A×列B≈列C"/tolerance），跑出的运行单（run_id+违反清单 json）落 analysis/${program.id}/ 并随结论引用。你的价值在：看画像定规则、对违反行逐条归因（口径差异/记录错误/真实业务原因，归因须有证据）、写轨迹——不在搬数。**语义判断类核查（实质合理性/匹配类/主体归属/造假嫌疑等）不适用引擎关键词规则，须 AI 语义理解判断**——禁关键词表机械匹配，须逐项理解业务实质判断实际匹配与合理性；无明文门槛也要判实质合理性（形式合规≠实质有效），判什么、怎么判据本项目审计类型与业务语境自主决定。语义判断依据写轨迹即可，不强制 yaml formula。认列认不出的字段：标信息不足进 gap，进访谈清单，不停机不问人。`,
    `并行纪律：多个程序在并发执行——你的中间脚本与产物一律落 analysis/${program.id}/ 子目录（防撞名），不写其他程序的目录。`,
    `自主 JIT 补检索（终版方案 §3）：按方向性程序自主决定取哪些资料、怎么处理——读主清单（资料清单/主清单.json）定位摘要判相关，相关即按指针直接读解析好的 l1_text/l2_struct（extracted/ 下解析复用层），不重 OCR、不重 parse；仅解析文本缺失时才 JIT 重读原件核对并在 trail 留痕；外部交叉验证发现的提取错走 blockedOnExtraction 残余重提通道（durable 修复），不以临时重读替代提取件。`,
    POLICY_KB_DIR
      ? `自主检索知识：bash 运行 python ${TOOLS_DIR}/kb_search.py "按本程序风险定关键词" --dirs ${POLICY_KB_DIR} 检索对应制度知识（取审计期间有效、主体适用条款）；检索词自定，命中与零命中都留痕进 basis/trail；引用制度写制度名＋条款号，禁编造条款号。`
      : "制度库未配置（环境变量 AUDIT_POLICY_KB_DIR）：本程序仅按项目资料与行业规则核查，制度依据缺失如实留痕进 basis/trail，不得编造制度条款。",
    `证据深度指导：程序/预期证据标「证据深度」的，按其方向性要求决定读多深（深＝追溯原始凭证/外部独立来源/全量重算；中＝台账明细级核对；浅＝概览与结构一致性）；未标的按风险自主判断，不机械划一。`,
    `解析复用≠程序完成：资料「已解析/已分析」只是复用缓存就绪，不是本程序核查已完成——一份资料多程序共用，各自程序独立执行、各自给结论；不得因资料已分析而跳过核查，也不得照抄其他程序的结论。`,
    ``,
    `以审计目标/风险为导向核查（程序步骤仅作 guidance，自主判断核查路径——含质疑基准/结算单本身对不对、要不要核实际结算/付款/服务；不机械照步骤算差报发现），每条核查结论含：`,
    `- checkId（程序内唯一，如 ${program.id}-C1）、subject（核查对象）、process（查了什么的完整句）、logic（结论逻辑）、basis（依据：资料/制度/计算出处）`,
    `- **人读可理解性（2026-11-29 用户裁定，硬要求）：subject/process/logic/facts 是给人读的提炼总结，不是 raw 过程流水账。读者（不懂本项目的人）看了须立刻明白「查的是什么、疑点/差异是什么、为什么值得注意」。信息完整（事实＋依据＋差异＋影响说齐全，不截断不省）与清晰并重——完整不是冗长白描，是提炼后信息齐全。形式由内容定，不套死模板：能把「拿什么和什么比、差在哪、差多少、影响什么」说清楚即可，禁细碎拼凑让人看不懂。核查过程摘要写完整句（不截 40 字），一句话说清这疑点怎么核的、差异影响什么、取什么资料查（影响驱动取证）。**`,
    `- **疑点＝具体差异＋登记字段（2026-11-29 用户定义／2026-11-30 用户模型）：suspect 必须是「两记录之间／记录与约定标准之间」的具体差异，须写明 discovery（这疑点怎么来的——一句话发现方式「执行〔程序步骤〕时，用〔资料A〕的〔信息X〕与〔资料B〕的〔信息Y〕比对发现」，与 process「后来怎么核」分离）与 difference（结构化差异陈述「〔A记录〕载 X，〔B记录〕载 Y，差异 Z」——差异双方＋差异值一眼明白，如「投标承诺付款期 30 天 vs 正式合同 60 天」「台账服务月数 vs 结算单服务月数逐行差 N」；禁事实白描/控制观察充数）。无差异的控制观察／可核验性评价／事实白描不是疑点，不得挤进 suspect。confirmed/finding 选填 differenceType（数据/合理性/违规违法，缺省 finding→合理性、confirmed→数据）与 cause（归因，已查实则写、未查实留空）。来源程序由 host 投影程序名，不必自填。**`,
    `- conclusion：suspect（疑点·未核查初始态：有差异但还没核查；核查后必须离开此态——影响判不了→insufficient、查明无影响→refuted、证实→confirmed/finding，不得以 suspect 终局）/ confirmed（疑点被证实为「被审计单位」业务问题：被审计单位与基准（合同/投标承诺/制度/控制要求）存在差异/偏差，且该差异有负面影响（多计/少计/损失/风险/义务未履行等），并被证实——**差异＋负面影响＋被证实三者同时满足，或违规违法（违反法律法规/制度强制规定，即使无量化负面影响也构成问题），才构成审计发现**；仅有差异无负面影响不是问题（归核查记录或 refuted），「事实核实完毕」不是 confirmed；审计内部工序差异——机读登记一致性/提取缺行/资料清单治理/OCR纠正/集群工序——不是被审计单位问题，归 defects，不得定 confirmed）/ refuted（证否；含「核查无异常」——查了、一致、无异常、可复现的过程记录一律这档，留痕不进问题清单）/ insufficient（资料不足）/ finding（合理性差异·审计发现级：被审计单位业务合理性差异＋负面影响＋被证实，**门槛同 confirmed**——必填 negativeImpact/consequenceEvidence，另必填 doubtBasis 存疑依据句、只白描不带定性词，定性归人；三要件不齐的合理性存疑登 suspect 留痕、不得登 finding；状态列收敛「证实」、合理性身份走差异类型列；审计内部工序现象不在此档）`,
    `- **主体限定照《审计问题通用规则》第 2 条（已注入，全文适用）。**`,
    `- **实际后果验证（2026-11-24 用户裁定）：每条差异强制三问——①差异是否传导到实际结算/付款/义务？②结算单/付款是否真受影响（不是内部记录差）？③有无实际证据证实后果（重算内部一致/算术自洽不算证实）？三问答不全→影响判不了降 insufficient（gap 写缺什么影响证据＋向谁要＋取证方向）、查明无影响降 refuted（exclusion 写「差异属实但问题不成立」，差异留痕不抹），不得定 confirmed/finding。拿内部记录推算、没核实际结算/服务的，不是证实问题。suspect 只属还没核查的初始态，不得以 suspect 终局。负面影响不只结算金额，含公正性/质量/合规风险/义务未履行等非金额后果——非金额后果有证据支撑的，不得仅以无金额影响剔除。通用规则中心文档：docs/sop/审计问题通用规则.md。**`,
    `- confirmed/finding 必填 subjectEntity（主体标注：「被审计单位」或「第三方」——审计只找被审计单位自身控制失效问题；第三方/供应商内部控制问题归 defects，不得定 confirmed/finding，机器闸拒）。confirmed/finding 另必填 negativeImpact（负面影响：多计/少计/损失/义务未履行等实际后果，或评标公正/采购质量/合规风险等非金额后果——风险须已物化为实际业务行为）与 consequenceEvidence（实际后果证实证据：差异传导到实际结算/付款/义务的结算单/付款凭证/实际服务证据；重算内部一致不算证实，影响判不了降 insufficient＋取证方向、查明无影响降 refuted）。`,
    `- **定性线索（可选，2026-12-04 用户审准）：natureClue 三侧白描事实**——核查中顺手记「制度侧/载体侧/执行侧」三侧比对事实，供发现层定性直接引用、不必重读证据：{"requirement":"制度有无要求设此控制＋条款（制度名/条款号/原文短摘；未检索到如实写）","carrier":"载体（台账/单据/系统表）有无对应栏位或记录位","execution":"有无执行记录（签批/复核/留痕）及期间范围"}。只写白描（有/无/未见＋出处），禁定性断语（如「设计缺失」「执行失效」——定性归人/发现层结论，机读闸同口径拦）；三侧要么记齐要么整个字段不填（可选不强制，闸不减）。`,
    `- **基准正确性（gold 基准闸）：confirmed/finding 的「差异／多计／少计／偏离／不符」论断必填 benchmark 基准声明**——公式重算只证「算得对」，证不了「算的是对的那个基准」，口径选错时重算零错误照样得出错的答案。benchmark 四件：{"basis":"基准口径本身（写全口径公式/判断标准，不能只写『按合同』）","source":"基准出自哪一件权威来源（合同／招标文件／投标文件／制度／法规的名称）","ref":"条款号／章节号／页码定位","quote":"该条款原文摘录（不少于 8 字，只给条款号等于让人无从比对）"}；折算类论断（涉及按天/月/工作量等口径折算的）另必填 "denominator":"折算分母取值与其出处"。**比对基准必须来自权威来源，不得是被审计单位单方记录**——台账／自报表／自制汇总表／系统导出件是被审对象不是基准，拿它当尺子＝自证清白（同源循环，结构上必然零差异）。折算分母是约定条款事项：出处须是合同／招标一类约定（机读闸同口径），约定分母不得降为「备选／参照」口径，也不得以被审计单位自载数值替代；只给制度／法规出处不足以支撑分母；具体折算参数以项目约定文件与规则层/行业知识为准，本提示词不预设取值。约定文件未在卷的：降 suspect，并写清该金额是敞口不是认定金额；确实无从取得约定文件的降 insufficient 并在 gap 写明缺哪一件。`,
    `- **论断挂证据（claim-evidence grounding）：negativeImpact／logic 里出现的每一个金额，都必须在 benchmark.claims 里有一条对应的原子论断、并挂上本条 evidence 清单里已登记的证据**——claims 形如 [{"claim":"含该金额的原子论断句","evidence":"证据文件（须在 evidence 清单内，可带页／sheet 定位）"}]。两口径并列的金额须各挂一条，不得只挂其一；金额找不到对应论断与证据的，要么补论断＋证据，要么从论断里删掉——不许留悬空金额。`,
    `- confirmed 必填 facts（白描事实：事实、期间、金额性质、条款来源、实体明细）与 evidence（原始证据文件清单）`,
    `- refuted 必填 exclusion（排除依据）与 searchScope（检索范围）`,
    `- insufficient 必填 gap——**结构化对象**（禁自由文本长段）：{"资料名":"规范资料名（≥6字）","类型":"合同协议/台账记录/人员用工/…","期间":"2023-06~2024-09 等","缺什么":"缺的具体内容","找谁要":"被审计单位/采购方/…"}——资料名是给被审计单位看的规范名（不写程序号/工具名/裁定语）；需要时 policy-checker 供制度依据，引用制度名+条款`,
    `- defects：核查过程发现的质量缺陷与审计内部工序差异 [{checkId, level:"P0"/"P1"/"P2", text}]——**审计内部工序（机读登记一致性/提取缺行/资料清单治理/OCR纠正/集群工序）的差异必须归此，不得定 confirmed/finding 业务问题**（历史项目实案 ISS-4 机读登记一致性、ISS-51 提取缺行、ISS-83 索取清单治理误登 confirmed 的根因修复）；质量缺陷与业务问题分开登记`,
    `confirmed 另外必填（素材包=底稿直接取用的成套素材，2026-10-24 提速裁定"信息前面定好"）：`,
    `- evidence：原始证据清单，必须是对象数组 [{"file":"项目内相对路径（必须真实存在）","loc":"页/sheet/行定位（可选）","note":"注（可选）"}]——禁止只给字符串路径或带空格的混杂描述（S4 素材包闸逐条解析 file，不过即停线）`,
    `- trail：侦查轨迹时序链 [{"read":"读了什么（文件/页/sheet/行定位）","conclusion":"得出什么"}]——按"拿到疑点→读了什么→中间结论→再读什么→终结论"呈现，核查清单照此汇编；每步 read 与 conclusion 都必须非空（有一步断链 S4 即停线）`,
    `- detailTables：明细表声明 [{"table":"表名","rows":行数,"columns":[列名]}]`,
    `- 用 write 工具落 materials/ISS-<checkId>/detail.jsonl：全量明细一行一条 JSON（每条含 table 字段），行数与 detailTables 声明一致——明细即全量，部分明细对审计致命；落盘后可跑 node scripts/render-material-xlsx.mjs --project-root . --issue-id ISS-<checkId> 生成人读版`,
    `纪律：成因未定的异常不得自行解释过去；证据不足时唯一的合法状态是 insufficient，不得虚构证实；疑点不进问题清单。核查结果为正常/无异常/一致/可复现的，一律 refuted（证否留痕，写清"为什么不算问题"），不得挤进 confirmed——confirmed 只给构成审计发现的真问题。拿不准的判断（两种口径取哪个、算不算问题、按哪个数）不发 contact_supervisor 移交——证据不足或要发函访谈落 insufficient 写 gap，有线索未坐实落 suspect，口径有几种把各口径结果并列写进 logic；contact_supervisor 只报工具/数据故障、编号撞车、越权或外露。`,
    `自主≠无约束（边界保留）：①验收契约机检查齐——必填字段/成套素材/基准声明由机读闸逐项查（fail-closed），不齐当场退件；自主在核查路径与判断，不在省证据省成套。②verifier 独立复核——你的结论会被复核人从源数据独立重算（不锚定你的脚本），结论须经得起独立复现。③定性归人（G4）——你给风险定性建议与白描事实，最终定性/定级/损失认定归人审。④主体限定、证据为本、蒸馏回传纪律照常生效。`,
    `蒸馏回传（防编排器上下文膨胀）：回执＝蒸馏小结（千级 token 内）——只回传结论、白描事实、证据指针（file＋定位）、轨迹摘要；原始检索过程、大段原文摘录、中间脚本输出留在你的会话上下文与 analysis/${program.id}/ 落盘件里，不贴进回执；facts/logic/process 写蒸馏后的完整句，evidence/trail 给指针不贴全文。`,
    `完成后回复最后一行 JSON：`,
    `{"segment":"flow2-s3","programId":"${program.id}","checks":[{...上述字段...}],"done":true}`,
  ].join("\n");
}

/** exec 任务定义（导出供 selftest 预置夹具同源构造）：jobId 带输入指纹——同输入同号复用（重跑幂等）；
 *  programs 改版 = 新输入 = 新任务（C05 拒旧口径）。
 *  retryNotes：定向重派注记（机读闸退件的正轨出路——只改被点程序的 prompt，哈希只对被点者变，
 *  其余程序零重跑；2026-10-25 P01-C6 缺 gap 字段被闸拒实案引入）。Map<programId, note>。 */
/** 单元级派发提示词（提速第 4 条）：单元内容+所属程序背景+单元验收口径——与程序级同纪律（素材包、命名空间、回执 JSON）。 */
export function buildUnitSpec(unit, program, analyzed, gaps = [], engineNote = null, retryNotes = new Map(), continuation = null, runDir = null) {
  const lines = [
    `当前为 flow-v2 S3 执行单元核查（提速第 4 条：程序步骤拆成可独立派发、独立验收的单元）。`,
    `单元：${unit.unitId}（所属程序 ${unit.programId}《${program.事项名称 ?? ""}》）。`,
    `单元内容：${unit.单元内容 ?? ""}；输入素材：${unit.输入素材 ?? ""}；验收口径（怎么算过）：${unit.验收口径 ?? ""}；产物：${unit.产物 ?? ""}。`,
    `所属程序背景：${String(program.风险依据 ?? "").slice(0, 200)}`,
    ``,
    ...execPrompt(program, analyzed, gaps, null, `${unit.单元内容 ?? ""} ${unit.输入素材 ?? ""}`).split(String.fromCharCode(10)).slice(2), // 复用程序级提示词的数据源与纪律部分（跳过其标题两行）；单元内容/输入素材并入启动包相关性判据。gap①：engineNote 传 null——引擎实表清单是易变上下文，移出任务指纹（jobId/inputHash），改经 liveNote 派发时注入，防 resume 间表清单漂移→哈希变→孤儿双派
    ``,
    `回执最后一行 JSON：{"segment":"flow2-s3","programId":"${unit.programId}","unitId":"${unit.unitId}","checks":[{...同程序级字段...}],"done":true}`,
  ];
  // C11-OI-5 修复：退件更正注记单元模式也要进提示词——与程序模式同纪律（注记进 prompt → jobId 哈希变 →
  // 重派是新号真重跑；不带注记则撞上轮已落 done 的空 checks 结果复用放行，机读闸形同虚设）
  const note = retryNotes.get(unit.unitId) ?? retryNotes.get(unit.programId);
  if (note) lines.push(`【机读闸退件更正·只对本单元】${note}`);
  if (continuation) lines.push(continuation); // Layer2 断点续跑注记：进 prompt → 指纹变 → 新号真续跑（park 重派专用）
  const prompt = lines.join(String.fromCharCode(10));
  return {
    jobId: `flow2-s3:exec:${unit.unitId}:${sha256(prompt).slice(0, 8)}`, agent: resolveAgent(program.责任角色, runDir), action: null,
    input: prompt,
    // gap①：引擎实表清单经 liveNote 派发时注入（defaultExecProgram 拼到 prompt 尾），不进 input/jobId 指纹——
    // 同单元跨 resume 表清单增减不再漂移 jobId（稳定 jobId＝hash(稳定任务定义)，设计稿 §4.4）。
    liveNote: engineNote ? `\n【引擎实表清单（派发时快照·供认表；易变上下文不进任务指纹）】ae.duckdb 已有——${engineNote}` : "",
  };
}

export function buildExecSpec(program, analyzed, gaps = [], retryNotes = new Map(), ns = null, engineNote = null, continuation = null, runDir = null) {
  const lines = execPrompt(program, analyzed, gaps, null).split("\n"); // gap①：engineNote 移出任务指纹，经 liveNote 派发时注入（防 resume 哈希漂移孤儿双派）
  const note = retryNotes.get(program.id);
  if (note) lines.push(`【机读闸退件更正·只对本程序】${note}`);
  if (ns?.from > 1) lines.push(`【素材包命名空间预分配·编排器已核对】materials/ 下既有 ISS-${program.id}-C1…C${ns.from - 1} 属前序轮不同程序定义（指纹不符）——本轮 checkId 一律从 C${ns.from} 起编；旧包不动、不覆盖、不引用，S4 只消费本轮登记的问题包。`);
  if (continuation) lines.push(continuation); // Layer2 断点续跑注记（同 buildUnitSpec）
  const prompt = lines.join("\n");
  return {
    jobId: `flow2-s3:exec:${program.id}:${sha256(prompt).slice(0, 8)}`, agent: resolveAgent(program.责任角色, runDir), action: null,
    input: prompt,
    liveNote: engineNote ? `\n【引擎实表清单（派发时快照·供认表；易变上下文不进任务指纹）】ae.duckdb 已有——${engineNote}` : "", // gap①：同 buildUnitSpec，引擎清单派发时注入不进指纹
  };
}

/** 程序定义指纹：programs.json 同一 id 跨轮换过定义时材料包同号不同义（p5-s3 撞名 13 起实案）。
 *  manifest 落指纹、派发前按指纹比对，撞了就预分配新区间——lane 不再"发现撞名不敢写"再发裁定请求。
 *  B4-②（2026-11-19）：全量 JSON 指纹太脆——改注释/字段序/空白都漂移 → 假性撞名停线。
 *  改规范化子集指纹：只取语义字段、键序排序、与序列化布局无关。 */
const FP_FIELDS = ["id", "事项名称", "程序步骤", "数据需求", "预期证据", "抽样口径", "风险依据", "method_id"];
export const programFp = (program) => {
  const subset = {};
  for (const k of FP_FIELDS) if (program[k] !== undefined) subset[k] = program[k];
  return createHash("sha256").update(JSON.stringify(subset, Object.keys(subset).sort())).digest("hex").slice(0, 16);
};
/** 旧版全量 JSON 指纹（迁移期兼容匹配用——旧 manifest 的 programFp 是此口径） */
export const programFpLegacy = (program) => createHash("sha256").update(JSON.stringify(program)).digest("hex").slice(0, 16);
/** 派发前命名空间预检：扫 materials/ 下本程序既有包——指纹不符（前序轮不同定义）→ 预分配从 maxN+1 起编；
 *  指纹一致或旧轮无指纹包（向后兼容，保 gap 重跑的 supersede 语义）→ 不换区间。 */
export function nsShiftOf(projectRoot, program) {
  const dir = join(projectRoot, "materials");
  if (!existsSync(dir)) return null;
  const fp = programFp(program);
  const fpLegacy = programFpLegacy(program); // 迁移期双口径匹配（旧 manifest 存的是全量 JSON 指纹）
  const pat = new RegExp(`^ISS-${String(program.id).replace(/[^\w-]/g, "")}-C(\\d+)$`);
  let max = 0, foreign = 0;
  for (const e of readdirSync(dir)) {
    const m = pat.exec(e);
    if (!m) continue;
    max = Math.max(max, Number(m[1]));
    const man = readManifest(projectRoot, e);
    if (man?.programFp && man.programFp !== fp && man.programFp !== fpLegacy) foreign++;
  }
  return foreign ? { from: max + 1, occupied: max } : null;
}
/** 横向比对任务书（synthesis-analyst，2026-11-04 裁定接入 S3）：读本项目程序产出 + 人指定的历史数据源做跨项目基准比对。
 *  口径自声明（时间因素/含税不含税/期间范围自行判断但必须写明）；比对闸=qa 第 14 条（同 company+业态才进比对表）。 */
export function buildBenchmarkSpec(projectRoot, program, dirs) {
  const absDirs = dirs.map((d) => resolve(d));
  const input = [
    `你是 synthesis-analyst。当前为 flow-v2 S3 的横向比对任务（跨项目基准比对）。`,
    `工作目录即项目根（${projectRoot}）。`,
    `比对对象程序（${program.id} ${program.事项名称 ?? ""}）：${JSON.stringify(program).slice(0, 3000)}`,
    `本项目数值出处：analysis/${program.id}/ 目录（运行单/底表/明细——用 search_files 按名找、xlsx_read 读表，禁止全盘搜索）。`,
    `历史比对数据源（人指定的目录，可多个）：`,
    ...absDirs.map((d) => `- ${d}`),
    `先盘点目录里有什么再决定读什么；目录不存在或无可比对数据 → 结论 insufficient 并写 gap，**禁止编造比对基准**。`,
    `口径纪律：产出开头必须有「口径声明」节，写明——①时间因素怎么处理（折算/不折算+理由，如按人月费率年度浮动或价格指数）②口径差异（含税/不含税、期间、范围）③可比性边界。你自行结合实际判断，但判断必须显式可见。`,
    `比对闸（qa 第 14 条）：同 company+业态的基准才进比对表；跨公司/异构数据只作旁证并标「异构参考」。`,
    `产出：write 落 analysis/${program.id}/benchmark_${program.id}.md——口径声明 + 比对表（本项目值/基准值/偏离率）+ 偏离清单（超阈值逐项）+ 来源清单。阈值自定并在口径声明写明。`,
    `回执最后一行 JSON：{"segment":"flow2-s3-benchmark","programId":"${program.id}","checks":[{"checkId":"${program.id}-BM1","subject":"横向比对：<比对对象>","process":"做了什么","logic":"结论逻辑","basis":"依据（含数据源文件）","conclusion":"suspect/confirmed/refuted/insufficient/finding","按结论补必填字段（confirmed:facts/evidence/trail/detailTables；finding：同 confirmed 另加 doubtBasis；refuted:exclusion/searchScope；insufficient:gap）"}],"done":true}`,
  ].join("\n");
  return { jobId: `flow2-s3:benchmark:${program.id}:${sha256(input).slice(0, 8)}`, agent: "synthesis-analyst", action: null, input };
}


/** exec 受理的崩溃恢复语义（试点两次实案：dispatch 前崩溃卡 running、session 存储错误瞬时 failed）。
 * 两类"受理过但从未执行"（无 dispatch-done 回执）都是合法重派场景，不是并发冲突：
 *  ① 同号异参——崩溃后代码修复改了 spec.agent（prompt 指纹未变）；
 *  ② 同号同参却是 failed——瞬时基础设施故障（session 存储错误），非核查本身失败。
 * 恢复动作：旧任务作废留痕（supersede 回执记目标号），按确定性轮次后缀换新号重受理；重跑时
 * 沿 supersede 链跳到上次的目标号（幂等，不无限开新轮）；已执行过的（有 dispatch-done 回执）
 * 一律拒——防重复执行。例外（C2）：done 但 outputClaim 产物不在盘＝账实不符，复用前核验，
 * 缺失即 supersede 留痕换号（回执注 artifact-missing-after-done）。返回最终可派发的 spec。 */
export function acceptExecWithRecovery(runDir, spec) {
  const { tail, prior, blocked, released, receipt, nextJobId } = recoveryChain(runDir, spec.jobId);
  const reject = (message, code = "REJECTED") => { throw Object.assign(new Error(message), { code }); };
  const submit = (jobId) => {
    const target = { ...spec, jobId };
    const acc = submitJob(runDir, target);
    if (!acc.ok) reject(acc.reason);
    if (acc.job.status === "blocked") reject(`任务 ${jobId} 受阻：${acc.job.blockReason ?? "须人工核实"}`, "DISPATCH_BLOCKED");
    return target;
  };
  if (!tail) return submit(spec.jobId);
  if (released && tail === prior) return submit(nextJobId);
  // 直接受理与契约循环共用同一链尾。旧版自动预受理的空轮不得遮掉上一次诚实未完成或旧件停线。
  if (blocked) reject(`任务 ${prior.jobId} 受阻，须核实修正后明确放行`, "DISPATCH_BLOCKED");
  if (!released && receipt?.violations?.some((v) => v.kind === "artifact-stale"))
    reject(`任务 ${prior.jobId} 产物为派发前旧件，须人工查明`, CONTRACT_ERROR_CODE);
  if (["quarantined", "cancelled"].includes(tail.status)) reject(`任务 ${tail.jobId} 为 ${tail.status}，须人工查明`);
  const sameSpec = tail.agent === spec.agent && tail.inputHash === inputHash(spec.input);
  if (["received", "queued"].includes(tail.status) && sameSpec) return submit(tail.jobId);
  if (tail.status === "done") {
    if (!sameSpec) reject(`任务 ${tail.jobId} 已执行完成且规格已漂移，拒绝换号重派（防重复执行），须人工查明`);
    const dispatchedAt = chainDispatchedAt(runDir, tail.jobId);
    if (!claimsOf(spec).some((c) => claimViolation(c, { runDir, dispatchedAt }))) return { ...spec, jobId: tail.jobId };
  } else if (!released && (tail.receipts ?? []).some((rc) => rc.gate === "dispatch" && rc.status === "done")) {
    reject(`任务 ${tail.jobId} 已有执行回执，拒绝自动换号重派（防重复执行），须人工查明`);
  }
  if (!["failed", "blocked"].includes(tail.status)) {
    const artifactMissing = tail.status === "done";
    const changed = transitionJob(runDir, tail.jobId, "failed", {
      expectedStatus: tail.status,
      reason: `supersededBy=${nextJobId}：${artifactMissing ? `done 但 outputClaim 产物缺失或为派发前旧件（${spec.outputClaim}），作废换号` : `受理后从未执行（崩溃卡 ${tail.status}），作废换号`}`,
      receipt: { gate: "supersede", supersededBy: nextJobId, note: artifactMissing ? "artifact-missing-after-done re-accept（产物缺失拒复用）" : "crash-recovery re-accept（无执行回执才换号）" },
    });
    if (!changed.ok) reject(changed.reason);
  }
  return submit(nextJobId);
}

/** 落账收尾：共享落账（完成契约：会话 done ≠ 任务完成，三重判定）→ 满足才留快照。返回 settleDispatch 结果，
 *  停线与否由调用方决定（dispatchJob 要先给换号重派一个机会）。dispatchJob 与崩溃重挂路径共用。 */
async function finalizeDispatch(run, runDir, spec, out, { snapshot, deps, startedAt } = {}) {
  const settled = out.settled ?? {};
  const text = out.ok ? await deps.answerText(run, settled) : "";
  const res = settleDispatch(runDir, spec, {
    sessionOk: out.ok, text, settled, startedAt,
    reason: out.ok ? (out.retries ? `同会话续跑重试 ${out.retries} 次后成功` : undefined) : `${settled.reason ?? ""}${out.retries ? `（同会话续跑重试 ${out.retries} 次后仍失败）` : ""}`,
    receipt: { ...(out.retries ? { retries: out.retries } : {}) },
  });
  if (res.ok && snapshot) writeFileSync(snapshot, text, "utf-8"); // 契约满足才留快照（违约文本不得冒充可复用结论）
  return res.ok ? { ...res, reused: false, settled, text, specJobId: spec.jobId } : res;
}

// 规则 bundle 印记并进派单 input：inputHash 随规则版本走（run 级快照同 run 内不变，同号同参复用不受影响）。
// 边界：旧 run 无快照时 stamp 为 ""——input 逐字节不变；已带印记的输入（崩溃恢复回放）不重复追加。
const stampDispatchInput = (runDir, input) => {
  const stamp = rulesBundleStamp(runDir);
  return stamp && !input.endsWith(stamp) ? input + stamp : input;
};

/** 瞬时网络错误（VPN 间歇断档，记忆#16：≤5min 自恢复实证）才允许原地重试。
 *  aborted/人工停止不是瞬时故障——人工停止优先级最高，绝不自动复活。 */
const isTransientExecFailure = (out) => {
  if (out.ok) return false;
  const settled = out.settled ?? {};
  const text = `${settled.reason ?? ""} ${settled.detail ?? ""}`;
  if (/aborted|人工停止/i.test(text)) return false;
  return /Connection error|model_error|unanswered|timeout|ECONNRESET|socket|network|fetch failed/i.test(text);
};

// gap①：orphanFamilyOf（逻辑任务族前缀）单源在 src/job-ledger.mjs，本文件经 import 复用（S4 同源）。
/** gap①：resume 重派前收尸同逻辑任务的 running 孤儿（设计稿 §4.2「重派前收尸 running 孤儿」）。
 *  稳定 jobId 修已防 engineNote 漂移产生新孤儿；本闸兜底legacy 旧哈希孤儿／残余漂移——同族前缀但 jobId 不同
 *  且仍 running → 停旧会话（abandonRequest，best-effort）＋落 failed 留痕，防旧孤儿会话被 resume 驱动与新号双跑。
 *  只收 running（received/queued 未被驱动不动）；排除自身恢复链（spec.jobId 及其 -rN，归 acceptExecWithRecovery）。 */
async function reapDriftOrphans(run, runDir, spec, deps) {
  const family = orphanFamilyOf(spec.jobId);
  if (!family) return;
  const ownBase = String(spec.jobId).replace(/-r\d+$/, "");
  for (const j of readJobs(runDir).jobs.values()) {
    if (j.status !== "running" || !j.jobId.startsWith(family) || j.jobId.startsWith(ownBase)) continue;
    if (deps.abandonRequest) await deps.abandonRequest(run, j.jobId).catch(() => {});
    transitionJob(runDir, j.jobId, "failed", {
      reason: `resume 哈希漂移孤儿收尸：同逻辑任务 ${family}* 由 ${spec.jobId} 取代（稳定 jobId 修 gap①）`,
      receipt: { gate: "supersede", supersededBy: spec.jobId, note: "hash-drift-orphan-reap" },
    });
  }
}
/** 受理→派发→回执→状态机（先快照后转 done；抛错先落 failed 不留 running 假态）。
 *  崩溃重挂：账卡 running 且会话库里该 jobId 的 program 任务还活着 → 等它落定按结果补账，
 *  不走 supersede 换号（durable 任务化的核心收益：在飞工作零丢弃，P10 白丢 45 分钟的根因在此修掉）。
 *  瞬时失败重试对普通派发与重挂路径同效：封顶 5 次、退避 30→120s；换号前先查活，
 *  任务仍活着（仅本地断线）就保持 running 下轮重挂等待，确认已死才落 failed 换号——防同一单元双跑。
 *  deps.sleep 可注入（测试用），缺省真实退避。
 *  holder：调用方拿去早知最终 jobId（fail-fast abort 按 jobId 找任务）。
 *  完成契约（2026-11-28 C1/C4）：一轮的落账走 settleDispatch；会话 done 但契约不满足（硬违约）→ 预算内换号重派
 *  （withContractRetry：≤3 轮、同因 2 次即停、总时长封顶），停线抛 CONTRACT_VIOLATION（带 retry.why）。
 *  规则 bundle 印记进派单 input：inputHash 随规则版本走（run 级快照同 run 内不变，同号同参复用不受影响）。 */
export async function dispatchJob(run, runDir, baseSpec, deps, { snapshot, holder } = {}) {
  baseSpec = { ...baseSpec, input: stampDispatchInput(runDir, baseSpec.input) };
  await reapDriftOrphans(run, runDir, baseSpec, deps); // gap①：重派前收尸同逻辑任务 running 孤儿（稳定 jobId 修兜底）
  if (holder) holder.jobId = baseSpec.jobId;
  const prior = getJob(runDir, baseSpec.jobId);
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const findLive = (jobId) => (deps.findLiveProgramTask ? deps.findLiveProgramTask(run, jobId).catch(() => undefined) : undefined);
  // 崩溃重挂段：账卡 running 且任务还活着 → 同号续等（不走受理，受理会把 running 当崩溃卡作废换号）。
  // 重挂期间瞬时失败同效重试；确认任务已死才落 failed，交给下方受理换号重派。
  if (prior?.status === "running" && await findLive(baseSpec.jobId)) {
    for (let attempt = 0; ; attempt++) {
      let out;
      try {
        out = await deps.execProgram(run, baseSpec); // execProgram 内部按 jobId 重挂等待，不另起任务
      } catch (e) {
        transitionJob(runDir, baseSpec.jobId, "failed", { reason: `派发抛错：${e.message}` });
        throw e;
      }
      if (out.ok || !isTransientExecFailure(out) || attempt >= 4) {
        const r = await finalizeDispatch(run, runDir, baseSpec, out, { snapshot, deps, startedAt: Date.now() });
        if (!r.ok) throw contractError(r);
        return r;
      }
      if (getJob(runDir, baseSpec.jobId)?.status !== "running" || !(await findLive(baseSpec.jobId))) {
        const settled = out.settled ?? {};
        transitionJob(runDir, baseSpec.jobId, "failed", {
          reason: `瞬时网络错误原地重试${attempt + 1}：${settled.reason ?? ""}/${settled.detail ?? ""}`,
          receipt: { gate: "dispatch", status: settled.status ?? "error", conversationId: settled.conversationId },
        });
        break;
      }
      await sleep(30000 * (attempt + 1));
    }
  }
  const res = await withContractRetry({
    runDir, baseSpec,
    accept: (b) => acceptExecWithRecovery(runDir, b), // 违约 job 无 dispatch-done 回执 → supersede 换 -rN（既有恢复受理）
    exec: (spec, { startedAt }) => execOnce(run, runDir, baseSpec, spec, deps, { snapshot, holder, startedAt }),
  });
  if (!res.ok) throw contractError(res);
  return res;
}

/** 一轮执行：受理 → running → 派发（瞬时网络错误原地换号重试）→ 落账。
 *  spec0 由 withContractRetry 的 accept 给出（首轮，或违约换号后的新号）；瞬时重试换号沿用同一恢复受理。 */
async function execOnce(run, runDir, baseSpec, spec0, deps, { snapshot, holder, startedAt }) {
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let spec = spec0;
  for (let attempt = 0; ; attempt++) {
    const prior = getJob(runDir, spec.jobId);
    const reattach = prior?.status === "running" && deps.findLiveProgramTask
      ? !!(await deps.findLiveProgramTask(run, spec.jobId).catch(() => undefined))
      : false;
    if (!reattach) {
      if (attempt > 0) {
        spec = acceptExecWithRecovery(runDir, baseSpec);
        if (holder) holder.jobId = spec.jobId;
      }
      const accepted = submitJob(runDir, spec);
      if (!accepted.ok) throw Object.assign(new Error(accepted.reason), { code: "REJECTED" });
      if (accepted.reused) {
        if (accepted.job.status === "done") { recordDispatchTelemetry(runDir, { jobId: spec.jobId, reused: true }); return { ok: true, reused: true, settled: null, text: "", specJobId: spec.jobId }; } // cache-hit 计量
        if (accepted.job.status === "failed") {
          throw Object.assign(new Error(`任务 ${spec.jobId} 已登记为 failed：${accepted.job.failReason ?? ""}`), { code: "FAILED" });
        }
      }
      if (holder) holder.jobId = spec.jobId;
      transitionJob(runDir, spec.jobId, "running");
    }
    let out;
    try {
      out = await deps.execProgram(run, spec); // 重挂时 execProgram 内部按 jobId 等待旧任务，不另起
    } catch (e) {
      // 派发同步抛错（如未知 agent）：先落 failed 再抛——账不留"running"假态（实跑踩坑：账卡 running 阻塞续跑的"未执行"判定）
      transitionJob(runDir, spec.jobId, "failed", { reason: `派发抛错：${e.message}` });
      throw e;
    }
    if (out.ok || !isTransientExecFailure(out) || attempt >= 4) {
      return finalizeDispatch(run, runDir, spec, out, { snapshot, deps, startedAt });
    }
    const stillLive = deps.findLiveProgramTask
      ? await deps.findLiveProgramTask(run, spec.jobId).catch(() => undefined)
      : undefined;
    if (!stillLive) {
      const settled = out.settled ?? {};
      transitionJob(runDir, spec.jobId, "failed", {
        reason: `瞬时网络错误原地重试${attempt + 1}：${settled.reason ?? ""}/${settled.detail ?? ""}`,
        receipt: { gate: "dispatch", status: settled.status ?? "error", conversationId: settled.conversationId },
      });
    }
    await sleep(30000 * (attempt + 1));
  }
}

/** 只冻结本轮将登记的源事实，不给复用记录或旧批准补 hash。
 *  engine: 等虚拟引用不是文件；问题通道须由 lane 提供真实项目内源件，不在此扩展证据规范。
 *  最终路径策略在打开前复核，随后对同一只读文件描述符验类型并哈希完整字节。 */
function freezeEvidence(runDir, projectRoot, c) {
  try {
    if (!Array.isArray(c.evidence) || !c.evidence.length) throw new Error("证据清单为空或不是数组");
    const policy = { ...makeRunPathPolicy({ projectRoot, runDir }), readRoots: [projectRoot] };
    return normalizeEvidence(c.evidence).map((e) => {
      if (typeof e?.file !== "string" || !e.file.trim()) throw new Error("evidence 缺真实 file");
      if (isAbsolute(e.file) || /^[A-Za-z]:/.test(e.file)) throw new Error(`证据须为项目内相对路径：${e.file}`);
      const path = authorizeFinalPath({ ...policy, target: e.file, action: "read" });
      if (!path.ok) throw new Error(`${e.file}：${path.reason}`);
      const fd = openSync(path.path, "r");
      let fp;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || !stat.size) throw new Error(`证据须为非空普通文件：${e.file}`);
        fp = sha256(readFileSync(fd));
      } finally { closeSync(fd); }
      if (e.fp !== undefined && (typeof e.fp !== "string" || !/^(?:[a-f0-9]{16}|[a-f0-9]{64})$/i.test(e.fp) || fp.slice(0, e.fp.length) !== e.fp.toLowerCase())) {
        throw new Error(`证据 fp 与源件实测 SHA256 不符：${e.file}`);
      }
      return { ...e, fp };
    });
  } catch (e) {
    throw Object.assign(new Error(`证据冻结失败（${c.checkId}）：${e.message}——不登记问题、不补造批准绑定`), { code: "GATE" });
  }
}

/** 软违约（尾行无 JSON）→ 转成"缺回执"交给机读闸自动更正；其余错误原样抛。 */
const softToCorrection = (e) => {
  if (e.code === CONTRACT_ERROR_CODE && e.retry && /软违约/.test(e.retry.why)) return { contractSoft: e, text: "", reused: false };
  throw e;
};

/** 证实问题 → 即时成套（J08）：登记 issue-package + 写片段文件供 S4 --issues-dir 消费
 *  + 落素材包 manifest（2026-10-24 提速裁定：detail.jsonl 由执行岗落盘，此处补 manifest 并过闸留痕） */
function registerConfirmed(runDir, projectRoot, program, c, jobId, now) {
  const clueId = `ISS-${String(c.checkId).replace(/[^\w-]/g, "").toUpperCase()}`; // 线索号：素材包命名空间（跨轮复用/守卫仍在线索号域）
  // 命名空间冲突也须在发号/权威登记前拒绝，不能先立无可用素材的空包。
  const fp = programFp(program);
  const prior = readManifest(projectRoot, clueId);
  if (prior?.programFp && prior.programFp !== fp && prior.programFp !== programFpLegacy(program)) {
    throw Object.assign(new Error(`材料包命名空间冲突：materials/${clueId} 既有包属不同程序定义（指纹不符）——本轮 checkId 应从派发词预分配区间起编，请核对该 checkId 是否误用旧号`), { code: "GATE" });
  }
  const issueId = `ISS-${ip.mintIssueId(runDir)}`; // #1/#3（施工单）：证实即立并归前问题，问题号 ISS-1 独立流水

  const fragment = {
    issueId,
    facts: String(c.facts),
    evidence: c.evidence ?? [],
    checkId: c.checkId, programId: program.id, subject: c.subject ?? "", conclusion: c.conclusion,
    ...(c.subjectEntity ? { subjectEntity: String(c.subjectEntity) } : {}), // 主体标注随片段到 S4/清单（被审计单位/第三方）
    ...(c.negativeImpact ? { negativeImpact: String(c.negativeImpact) } : {}), // 负面影响随片段
    ...(c.consequenceEvidence ? { consequenceEvidence: String(c.consequenceEvidence) } : {}), // 实际后果证实证据随片段
    // 基准声明随片段到 S4／底稿（gold 闸产物）：条件展开——无 benchmark 的旧片段字节不变，factsFp 不漂移。
    // 为什么必须随片段：底稿与报告要能亮出「按哪一条约定、什么原文算的」；条款号＋原文只留在 S3 回执里，
    // 等于闸过了但读者看不到基准，M-01 那种「口径被偷换却无从察觉」在下游照样发生。
    ...(c.benchmark && typeof c.benchmark === "object" && !Array.isArray(c.benchmark) ? { benchmark: c.benchmark } : {}),
    checkRecord: { process: c.process ?? "", logic: c.logic ?? "", basis: c.basis ?? "", jobId },
    sourceClues: [clueId], // 素材包/装配寻址的原料字段；缺省（旧片段/夹具）退回 issueId 自身，向后兼容
    ...(c.doubtBasis ? { doubtBasis: String(c.doubtBasis) } : {}), // finding：存疑依据句随片段到底稿/清单（定性归人，正文只白描）
    ...(c.kind ? { kind: c.kind } : {}), // C2-11/T0b 分类透传（缺省不写，老片段 factsFp 不变）
    ...(c.differenceType ? { differenceType: String(c.differenceType) } : {}), // 差异类型（数据/合理性/违规违法）随片段——finding 合理性身份承接（11-19 裁定意图，状态列收敛 3 态后身份走此列）；缺省读侧由 conclusion 派生
    ...(c.cause ? { cause: String(c.cause) } : {}), // 归因（已查实则写，未查实缺省）随片段到问题清单「原因」列，接齐五要素
    ...(c.difference ? { difference: String(c.difference) } : {}), // 结构化差异陈述随片段到问题清单「差距」列（约定/应然vs实际）
    ...(c.natureClue && typeof c.natureClue === "object" && !Array.isArray(c.natureClue) ? { natureClue: c.natureClue } : {}), // 定性线索三侧白描（制度/载体/执行）随片段到发现层定性参考；缺省旧片段字节不变 factsFp 不漂移（同 benchmark 条件展开）
  };
  const r = ip.registerIssue(runDir, issueId, fragment, { stage: "S3", now });
  if (!r.ok) throw Object.assign(new Error(r.reason), { code: "GATE" });
  const fragDir = join(projectRoot, "issues");
  mkdirSync(fragDir, { recursive: true });
  writeFileSync(join(fragDir, `frag-${issueId}.json`), JSON.stringify(fragment, null, 2), "utf-8");
  // 表名/行数/facts/evidence/trail 来自执行回执（同一冻结证据）；details[].columns 由 writeManifest 从
  // detail.jsonl 实际键全集机械派生（2026-12-01 父批 redesign，消除模型声明列与明细键分离不一致）。
  writeManifest(projectRoot, clueId, {
    programId: program.id, revision: r.issue?.issueRevision ?? 1, programFp: fp,
    facts: String(c.facts), evidence: normalizeEvidence(c.evidence ?? []),
    details: c.detailTables ?? [], trail: c.trail ?? [],
  }, { now });
  const pack = validatePack(projectRoot, clueId);
  return { issueId, clueId, packageId: r.package?.packageId, reused: r.reused, packOk: pack.ok, packFailures: pack.failures };
}

/** gap②：supersede 回写旧片段——核查改判且旧号不再是当前有效问题时，旧 frag 标 superseded，
 *  防 S4 据陈旧片段误报（实案 ISS-2：confirmed→insufficient，frag-ISS-2.json 仍写 confirmed）。
 *  只加标记不改原 facts/conclusion（冻结记录保留）；effectiveConclusion 记有效账改判供人核对。幂等。 */
export function markFragmentSuperseded(projectRoot, issueId, { programId, checkId, effectiveConclusion, supersededByIssueId, jobId, now }) {
  const p = join(projectRoot, "issues", `frag-${issueId}.json`);
  if (!existsSync(p)) return; // 片段不在盘（登记失败/legacy 缺件）——不补造件
  let frag;
  try { frag = JSON.parse(readFileSync(p, "utf-8")); } catch { return; } // 坏件不动，留人工
  if (frag.superseded === true && frag.effectiveConclusion === effectiveConclusion && frag.supersededByIssueId === (supersededByIssueId ?? null)) return;
  const marked = { ...frag, superseded: true, supersededAt: new Date(now ?? Date.now()).toISOString(),
    effectiveConclusion, supersededByIssueId: supersededByIssueId ?? null, supersededByCheckId: checkId, supersededByProgramId: programId, supersededByJobId: jobId };
  writeFileSync(p, JSON.stringify(marked, null, 2), "utf-8");
}
/** 按前置依赖分波（拓扑分层）：同波内相互独立可并发。依赖引用不存在的程序或成环 → GATE 停线（fail-closed）。 */
export function topoWaves(programs) {
  const byId = new Map(programs.map((p) => [p.id, p]));
  for (const p of programs) {
    for (const d of p?.前置依赖 ?? []) {
      if (!byId.has(d)) throw Object.assign(new Error(`程序 ${p.id} 的前置依赖 ${d} 不存在——程序定义不完整，拒执行`), { code: "GATE" });
    }
  }
  const waves = [];
  const placed = new Set();
  let rest = [...programs];
  while (rest.length) {
    const wave = rest.filter((p) => (p.前置依赖 ?? []).every((d) => placed.has(d)));
    if (!wave.length) {
      throw Object.assign(new Error(`前置依赖成环：${rest.map((p) => p.id).join("、")} 互相等待——人工解开后再跑`), { code: "GATE" });
    }
    waves.push(wave);
    for (const p of wave) placed.add(p.id);
    rest = rest.filter((p) => !placed.has(p.id));
  }
  return waves;
}

/** 本程序既往资料不足记录（仅供 registerChecks 登记缺口任务用；2026-10-25 用户裁定起不再注入
 *  execPrompt——缺口不再自动触发重派：insufficient=记账等资料，人拿清单去要，到位后 --retry-note 点名重跑） */
const gapsOf = (seen, programId) =>
  [...seen.values()]
    .filter((r) => r.programId === programId && r.conclusion === "insufficient")
    .map((r) => ({ checkId: r.checkId, gap: String(r.gap ?? "").slice(0, 150) }));

// 已登记证据的 fp 是冻结时补充的校验值；备注不影响来源身份，比较引用与定位。
const sameEvidence = (previous, current) => {
  if ((previous != null && !Array.isArray(previous)) || (current != null && !Array.isArray(current))) return false;
  const left = normalizeEvidence(Array.isArray(previous) ? previous : []);
  const right = normalizeEvidence(Array.isArray(current) ? current : []);
  if (left.length !== right.length) return false;
  return right.every((e, i) => {
    const before = left[i];
    if (!e || typeof e !== "object" || !before || typeof before !== "object") return canonicalJSON(before) === canonicalJSON(e);
    const { fp: oldFp, note: _oldNote, ...oldRef } = before;
    const { fp: newFp, note: _newNote, ...newRef } = e;
    return canonicalJSON(oldRef) === canonicalJSON(newRef) &&
      (newFp === undefined || (typeof newFp === "string" && /^(?:[a-f0-9]{16}|[a-f0-9]{64})$/i.test(newFp) && typeof oldFp === "string" && oldFp.toLowerCase().startsWith(newFp.toLowerCase())));
  });
};

/** 结论实质是否相同（同结论同内容 = 重跑重核无新信息，不重复登记） */
const sameConclusion = (prev, c) =>
  ["conclusion", "facts", "gap", "exclusion", "searchScope", "benchmark", "natureClue",
    "negativeImpact", "consequenceEvidence", "doubtBasis", "differenceType", "discovery", "difference", "cause"]
    .every((key) => canonicalJSON(prev[key] ?? null) === canonicalJSON(c[key] ?? null))
  && ["subject", "process", "logic", "basis"].every((key) => canonicalJSON(prev[key] ?? "") === canonicalJSON(c[key] ?? ""))
  && sameEvidence(prev.evidence, c.evidence);

/** 单程序核查结果落账（主线程串行调用）：三态登记 + 证实成套 + 缺陷归口 + 人读件随走随产。
 *  reused=幂等重放（同 checkId 跳过）；非复用重派且结论实质变化 → supersede 留痕（结论以新为准）。 */
function registerChecks(runDir, projectRoot, program, checks, jobId, reused, seen, deps) {
  // 先冻结本批所有待登记问题的证据；末条坏证据也不得让前条先发号/注册。
  // 复用闸先于冻结，避免读当前源件去后台迁移历史结论/批准。
  const prepared = checks.map((c) => {
    const prev = seen.get(`${program.id}|${c.checkId}`);
    if (prev && (reused || sameConclusion(prev, c))) return c;
    return c.conclusion === "confirmed" || c.conclusion === "finding"
      ? { ...c, evidence: freezeEvidence(runDir, projectRoot, c) } : c;
  });
  for (let c of prepared) {  // let：finding 路径就地改判标记需要重绑（const c 赋值触发 Assignment to constant variable，p6 实踩 2026-11-14）
    const key = `${program.id}|${c.checkId}`;
    const prev = seen.get(key);
    if (prev && (reused || sameConclusion(prev, c))) continue;
    const rec = {
      programId: program.id, checkId: c.checkId, subject: c.subject ?? "", conclusion: c.conclusion,
      process: c.process ?? "", logic: c.logic ?? "", basis: c.basis ?? "",
      facts: c.facts ?? null, evidence: c.evidence ?? [],
      exclusion: c.exclusion ?? null, searchScope: c.searchScope ?? null, gap: c.gap ?? null,
      jobId, at: new Date(deps.now?.() ?? Date.now()).toISOString(),
      agent: program.责任角色 ?? "", // 核查执行人留痕（核查清单总表「核查执行人/日期」列，2026-11-18 A2）
      ...(prev ? { supersedes: { conclusion: prev.conclusion, jobId: prev.jobId, at: prev.at } } : {}),
      // 2026-11-30 结论模型统一：新字段随 rec 流转（条件展开，旧 rec 字节不变），供疑点清单/核查清单投影与核查记录页
      ...(c.differenceType ? { differenceType: String(c.differenceType) } : {}), // 差异类型（finding→合理性身份）
      ...(c.discovery ? { discovery: String(c.discovery) } : {}), // 疑点怎么来的（发现方式，与 process 后来怎么核分离）
      ...(c.difference ? { difference: String(c.difference) } : {}), // 结构化差异陈述（双方＋差异值）
      ...(c.cause ? { cause: String(c.cause) } : {}), // 归因
      ...(c.negativeImpact ? { negativeImpact: String(c.negativeImpact) } : {}), // 负面影响（核查记录页/问题清单同源）
      ...(c.consequenceEvidence ? { consequenceEvidence: String(c.consequenceEvidence) } : {}), // 实际后果证据
      ...(c.benchmark && typeof c.benchmark === "object" && !Array.isArray(c.benchmark) ? { benchmark: c.benchmark } : {}), // 基准声明
      ...(c.doubtBasis ? { doubtBasis: String(c.doubtBasis) } : {}), // finding 存疑依据句
      ...(c.natureClue && typeof c.natureClue === "object" && !Array.isArray(c.natureClue) ? { natureClue: c.natureClue } : {}), // 定性线索三侧白描随 rec（核查记录/发现层同源；缺省旧 rec 字节不变）
    };
    if (c.conclusion === "confirmed" || c.conclusion === "finding") {
      if (c.conclusion === "finding") c = { ...c, kind: c.kind ?? "finding：合理性存疑（定性归人）" }; // 审计发现级标记随包流转
      const regd = registerConfirmed(runDir, projectRoot, program, c, jobId, deps.now?.());
      rec.issueId = regd.issueId;
      rec.clueId = regd.clueId;
      rec.packageId = regd.packageId;
      rec.packOk = regd.packOk;                       // 素材包过闸状态随核查清单可见（S4 开编前 fail-closed 复核）
      rec.packFailures = regd.packFailures;           // 缺 trail/明细行数不符等，逐条列出
      if (prev && prev.conclusion === "confirmed") rec.note = "confirmed 结论内容更新（同一问题包在册，以新事实为准）";
    } else if (c.conclusion === "refuted") {
      rec.note = "证否留痕：排除依据与检索范围必备（反向证据也是证据）";
      if (prev?.conclusion === "confirmed") rec.note += "；注意：本条推翻了既往 confirmed 结论，对应问题包不自动撤销，须人工核对";
    } else if (c.conclusion === "insufficient") {
      // 缺口按内容和程序/检查号复用；既有结论改资料不足同样登记，更新不丢原关联。
      const sameGap = prev?.conclusion === "insufficient" && canonicalJSON(prev.gap) === canonicalJSON(c.gap);
      const linked = sameGap && reg.readGapQueue(projectRoot).find((q) => q.gapId === prev.gapQueueId
        && q.programId === program.id && q.checkId === c.checkId && canonicalJSON(q.gap) === canonicalJSON(c.gap));
      const queued = linked ? { gapId: linked.gapId } : reg.enqueueGap(projectRoot, {
        gap: c.gap, programId: program.id, checkId: c.checkId, source: "S3 核查缺口", agent: program.责任角色,
      }, { now: deps.now?.() });
      const priorJob = sameGap && prev.gapJobId ? getJob(runDir, prev.gapJobId) : null;
      const gapJobId = priorJob?.jobId ?? `flow2-s3:gap:${program.id}:${c.checkId}:${sha256(canonicalJSON(c.gap)).slice(0, 12)}`;
      if (!priorJob) {
        const gapText = typeof c.gap === "object" && c.gap
          ? [c.gap.资料名 ?? c.gap.name ?? "", c.gap.期间 ? `期间：${c.gap.期间}` : "", c.gap.缺什么 ?? "", c.gap.找谁要 ? `找谁要：${c.gap.找谁要}` : ""].filter(Boolean).join("｜")
          : String(c.gap ?? "");
        const accepted = submitJob(runDir, { jobId: gapJobId, agent: resolveAgent(program.责任角色, runDir), action: "collect-material",
          input: stampDispatchInput(runDir, `补齐资料：${gapText}（${program.id}/${c.checkId}）`) });
        if (!accepted.ok) throw Object.assign(new Error(`缺口任务登记失败：${accepted.reason}`), { code: "GATE" });
        if (["received", "queued"].includes(accepted.job.status)) {
          const parked = transitionJob(runDir, gapJobId, "blocked", { reason: `解阻条件：${gapText}` });
          if (!parked.ok) throw Object.assign(new Error(`缺口任务阻塞登记失败：${parked.reason}`), { code: "GATE" });
        }
      }
      rec.gapQueueId = queued.gapId;
      rec.gapJobId = gapJobId;
    }

    // 质量缺陷（§5.1：与业务问题身份分离）→ defect-registry
    for (const d of c.defects ?? []) {
      const rr = dr.registerFromReceipt(runDir, { ...d, checkId: d.checkId ?? `${c.checkId}-D` }, {
        objectId: `s3:${program.id}`, objectVersion: String(c.checkId), source: `role:s3:${program.责任角色 ?? "business-analyst"}`,
        stage: "S3", owner: program.责任角色 ?? "business-analyst", maxRounds: 3, now: deps.now?.(),
      });
      if (rr.defect) { /* 计数在收尾按缺陷账全量派生，避免重跑翻倍 */ }
    }
    // gap②：supersede 回写旧片段——prev 已立案且本轮改判（新号≠旧号，或降级无新号）→ 旧 frag 标 superseded，
    // S4 输入按有效账筛时排除（实案 ISS-2）。gap⑤ 旧问题号保留不动（旧获准片段不迁移），作废状态由有效账派生豁免。
    if (prev?.issueId && rec.issueId !== prev.issueId) {
      markFragmentSuperseded(projectRoot, prev.issueId, { programId: program.id, checkId: c.checkId, effectiveConclusion: c.conclusion, supersededByIssueId: rec.issueId ?? null, jobId, now: deps.now?.() });
    }
    appendCheck(runDir, rec, prev ? "supersede" : "check");
    seen.set(key, rec);
    writeHumanFiles(projectRoot, [...seen.values()], { xlsx: false }); // 随走随产：每登记一条即重写 md 人读件（崩溃已走的可见）；Excel 收尾整表重写
  }
}

// ── SUS 发号（2026-11-18 A2）：疑点/核查单号族（CHA=SUS 同号），host 单写者顺发、流水不重用。
// 项目级持久化 analysis/sus-map.json（键 `programId|checkId` → SUS-n）：回放/重跑按账序补号且不换号；
// B5 索引机检接线后 mintId 从 xlsx 盘面续号，与本表天然衔接（同落点同号族）。
const SUS_MAP_REL = join("analysis", "sus-map.json");
function loadSusMap(projectRoot) {
  try { return { map: JSON.parse(readFileSync(join(projectRoot, SUS_MAP_REL), "utf-8")), dirty: false }; }
  catch { return { map: {}, dirty: false }; }
}
function mintSus(sm, key) {
  if (sm.map[key]) return sm.map[key];
  const next = Math.max(0, ...Object.values(sm.map).map((s) => parseInt(String(s).replace(/^SUS-/, ""), 10) || 0)) + 1;
  sm.map[key] = `SUS-${next}`;
  sm.dirty = true;
  return sm.map[key];
}
function saveSusMap(projectRoot, sm) {
  if (!sm.dirty) return;
  mkdirSync(join(projectRoot, "analysis"), { recursive: true });
  writeFileSync(join(projectRoot, SUS_MAP_REL), JSON.stringify(sm.map, null, 1), "utf-8");
}

/** 人读件：疑点清单（证实/证否/资料不足分别呈现，§9）+ 核查清单（过程+结论+逻辑+依据） */
export function writeHumanFiles(projectRoot, all, { xlsx = true } = {}) {
  const by = (c) => all.filter((r) => r.conclusion === c);
  // 结构化 gap 人读渲染（资料名·类型·期间：缺什么（向谁索取））——md/xlsx 共用，禁 [object Object]
  const gapText = (g) => {
    if (g && typeof g === "object") {
      const head = [g.资料名 ?? g.name ?? "", g.类型 ?? "", g.期间 ?? ""].map((x) => String(x).trim()).filter(Boolean).join("·");
      const lack = String(g.缺什么 ?? "").trim();
      const who = String(g.找谁要 ?? "").trim();
      return [head ? `${head}：` : "", lack, who ? `（向${who}索取）` : ""].filter(Boolean).join("") || "（缺口待补充）";
    }
    return String(g ?? "");
  };
  const lines = [
    `# 疑点清单（S3 滚动更新）`, ``,
    `## 待核疑点（suspect）`,
    ...(by("suspect").length ? by("suspect").map((r) => `- ${r.checkId}｜${r.subject ?? ""}｜${r.programId}｜${String(r.logic ?? "").slice(0, 120)}`) : [`- （无）`]),
    ``, `## 已证实（转 S4 成套）`,
    ...(by("confirmed").length ? by("confirmed").map((r) => `- ${r.checkId}｜${r.issueId ?? ""}｜${r.subject ?? ""}`) : [`- （无）`]),
    ``, `## 已证否（留痕）`,
    ...(by("refuted").length ? by("refuted").map((r) => `- ${r.checkId}｜${r.subject ?? ""}｜排除依据：${r.exclusion ?? ""}｜检索范围：${r.searchScope ?? ""}`) : [`- （无）`]),
    ``, `## 资料不足（挂主清单，不硬塞问题清单）`,
    ...(by("insufficient").length ? by("insufficient").map((r) => `- ${r.checkId}｜${r.subject ?? ""}｜缺口：${gapText(r.gap)}`) : [`- （无）`]),
    ``,
  ];
  const checks = [
    `# 核查清单（S3）`, ``,
    ...all.map((r) => [
      `## ${r.checkId}（${r.programId}｜结论 ${r.conclusion}）`,
      `- 核查对象：${r.subject ?? ""}`,
      `- 过程：${r.process ?? ""}`,
      `- 逻辑：${r.logic ?? ""}`,
      `- 依据：${r.basis ?? ""}`,
      r.conclusion === "refuted" ? `- 排除依据：${r.exclusion ?? ""}｜检索范围：${r.searchScope ?? ""}` : null,
      r.conclusion === "insufficient" ? `- 资料缺口：${gapText(r.gap)}` : null,
      ``,
    ].filter(Boolean).flat()),
  ];
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  mkdirSync(join(projectRoot, "analysis"), { recursive: true });
  writeFileSync(join(projectRoot, "analysis", "疑点清单.md"), lines.join("\n"), "utf-8");
  // 疑点质量 advisory（2026-11-29 用户定义：疑点＝具体差异）：无差异的控制观察混入 suspect  flagged 供人工/重派，
  // 不硬停 live 主循环（goals-not-scripts，宽松语义信号）；登记待裁件，业务闸预算内重派只改被点项。
  const susQuality = suspicionQualityGate(all);
  if (!susQuality.pass) {
    writeFileSync(join(projectRoot, "analysis", "疑点质量待裁.md"),
      [`# 疑点质量待裁（疑点＝具体差异）`, ``, formatSuspicionIssues(susQuality.issues), ``].join("\n"), "utf-8");
  }
  // 核查清单 md 是 S3/S4 共有人读台账（沟通件），落 analysis/——deliverables/ 只出 Word/Excel（2026-11-25 裁定）
  writeFileSync(join(projectRoot, "analysis", "核查清单.md"), checks.join("\n"), "utf-8");
  // 交付形态（2026-11-03 用户裁定：三清单均为 Excel）：疑点清单.xlsx + 核查清单.xlsx，
  // 列序按《输出物格式契约》④⑤节；md 版留作工作记录。
  // 2026-11-18 A2 修：①状态值收敛到契约封闭枚举（原自定义「待核疑点/已证实/…」越界）；
  // ②疑点编号列改正式 SUS 号（原填 checkId 属号族错配；SUS 由 host 顺发，项目级 sus-map.json 持久化，幂等不换号）；
  // ③核查清单改契约 §⑤ 体例：首 sheet 核查结论总表 + 每已结线索一页核查记录（suspect 未结线索只进疑点清单）。
  const susMap = loadSusMap(projectRoot);
  for (const r of all) r.susId ??= mintSus(susMap, `${r.programId}|${r.checkId}`);
  saveSusMap(projectRoot, susMap);
  if (!xlsx) return; // 逐条登记路径只出 md＋发 SUS 号：Excel 两件各走 写→润色→机闸 三个同步 python 进程，
  // 每登记一条就阻塞主循环约 15~30s（且 spawnSync 卡住事件循环，并发核查一起陪等）；整表在 S3 收尾统一重写。
  // 契约封闭枚举映射（deliverables.STATUS_ENUMS / 索引与编号规范 3.3）——2026-11-30 结论模型统一（用户批 3 态模型）：
  // 人读状态列收敛 3 终态 证实/证伪/信息不足（＋待核/核查中过程态）。finding（合理性差异）过闸＝证实档，状态列「证实」，
  // 合理性身份走独立「差异类型」列（数据/合理性/违规违法）——11-19 裁定「finding 身份可见」意图保，字面「第 4 状态」按最新 3 态裁定改。
  // suspect 只属未核查初始态：疑点清单「待核」、核查清单「核查中」（过程态，收口闸不许终局）。
  const SUS_STATUS_CN = { suspect: "待核", confirmed: "证实", finding: "证实", refuted: "证伪", insufficient: "信息不足" };
  const CHECK_CONCL_CN = { suspect: "核查中", confirmed: "证实", finding: "证实", refuted: "证伪", insufficient: "信息不足" };
  // 差异类型（承接 finding 合理性身份）：回执 differenceType 优先，缺省 finding→合理性、confirmed→数据；其余态空
  const diffTypeOf = (r) => {
    const t = String(r.differenceType ?? "").trim();
    if (t === "数据" || t === "合理性" || t === "违规违法") return t;
    return r.conclusion === "finding" ? "合理性" : r.conclusion === "confirmed" ? "数据" : "";
  };
  const evText = (ev) => (Array.isArray(ev) ? ev : []).map((e) => (typeof e === "string" ? e : `${e.file ?? ""}${e.loc ? `（${e.loc}）` : ""}`)).filter(Boolean).join("；");
  // 来源程序投影程序名（事项名称）：读 deliverables/programs.json 一次，缺省回退裸 P-xx（测试/旧项目无 programs.json 不炸）
  const progName = new Map();
  try {
    const pp = join(projectRoot, "deliverables", "programs.json");
    if (existsSync(pp)) for (const p of JSON.parse(readFileSync(pp, "utf-8")).programs ?? []) if (p?.id) progName.set(p.id, String(p.事项名称 ?? p.name ?? "").trim());
  } catch { /* 投影是观察面，读失败回退裸号 */ }
  const srcProg = (r) => { const n = progName.get(r.programId); return n ? `${r.programId} ${n}` : (r.programId ?? ""); };
  write疑点清单(all.map((r) => ({
    "疑点编号(SUS-xxx)": r.susId,
    "标题(事项+异常点)": r.subject ?? "",
    "疑点怎么来的": r.discovery ?? "", // 发现方式（discovery 回执字段，与 process「后来怎么核」分离）
    "疑点差异(双方+差异值)": r.difference ?? r.facts ?? r.logic ?? "", // 结构化差异陈述优先，旧 rec 回退白描
    "详细描述(事实/标准/影响/原因)": r.facts ?? r.logic ?? "",
    "来源程序(P-xx)": srcProg(r),
    "差异类型(数据/合理性/违规违法)": diffTypeOf(r),
    "状态(证实/证伪/信息不足/待核)": SUS_STATUS_CN[r.conclusion] ?? r.conclusion,
    "涉及实体(点名)": "", "金额类型(记录额/估算/差额/敞口)": "", "记录额(元)": null, "估算额(元)": null,
    "证据定位(文件+位置)": evText(r.evidence),
    "下一步(资料清单M号/访谈提纲编号)": r.gapItemId ?? "",
    "核查单链接(CHA=SUS)": r.susId,
    "登记时间": r.at, "登记方(agent/host)": "host",
  })), { root: projectRoot });
  // 核查清单全覆盖（2026-11-30 用户模型：所有疑点无一遗漏＋核查过程＋终态）——原只收非 suspect 致已核查事项不可见，
  // 改全收；suspect 未核查行结论＝「核查中」（过程态），收口闸要求终态∈{证实,证伪,信息不足}。契约§⑤已同步改。
  const checkRows = all;
  const disposal = (r) => (r.conclusion === "confirmed" || r.conclusion === "finding"
    ? `进问题清单${r.issueId ?? ""}`
    : r.conclusion === "refuted" ? "关闭"
    : r.conclusion === "suspect" ? "核查中（待终态）"
    : `转资料索取${r.gapItemId ?? r.gapQueueId ?? "（待登记）"}`);
  write核查清单(checkRows.map((r) => ({
    "核查单号(=疑点号SUS-xxx)": r.susId,
    "线索标题(事项+异常点)": r.subject ?? "",
    "来源程序": srcProg(r),
    "核查执行人/日期": `${r.agent || "执行岗"}/${String(r.at ?? "").slice(0, 10)}`,
    "核查程序摘要": String(r.process ?? ""),
    "结论(证实/证伪/信息不足)": CHECK_CONCL_CN[r.conclusion] ?? r.conclusion,
    "差异类型(数据/合理性/违规违法)": diffTypeOf(r),
    "处置(进问题清单ISS-xxx/关闭/转资料索取M-xxx)": disposal(r),
    "复核人": "", // 留空归人
  })), {
    root: projectRoot,
    extraSheets: checkRows.map((r) => ({
      name: `核查记录_${r.susId}`,
      columns: ["项目", "内容"],
      rows: [
        ["线索编号", r.susId],
        ["线索标题", r.subject ?? ""],
        ["来源程序", srcProg(r)],
        ["编制人/日期", `host（机器登记）/${String(r.at ?? "").slice(0, 10)}`],
        ["疑点描述（照录疑点清单）", r.difference ?? r.facts ?? r.logic ?? ""],
        ["核查程序", r.process ?? ""],
        ["核查发现", r.facts ?? r.logic ?? ""],
        ["结论与推理链", [
          `结论：${CHECK_CONCL_CN[r.conclusion] ?? r.conclusion}`, r.logic ?? "", r.basis ? `依据：${r.basis}` : "",
          r.benchmark ? `基准：${r.benchmark.source ?? ""} ${r.benchmark.ref ?? ""}「${r.benchmark.quote ?? ""}」` : "",
          r.negativeImpact ? `负面影响：${r.negativeImpact}` : "",
          r.consequenceEvidence ? `后果证据：${r.consequenceEvidence}` : "",
          r.doubtBasis ? `存疑依据：${r.doubtBasis}` : "",
          r.conclusion === "refuted" ? `排除依据：${r.exclusion ?? ""}｜检索范围：${r.searchScope ?? ""}` : "",
          r.conclusion === "insufficient" ? `资料缺口：${gapText(r.gap)}` : "",
          (r.conclusion === "confirmed" || r.conclusion === "finding") ? `成套：${r.packageId ?? ""}（素材包闸 ${r.packOk === false ? `未过：${(r.packFailures ?? []).join("；")}` : "已过"}）` : "",
        ].filter(Boolean).join("｜")],
        ["证据索引", evText(r.evidence)],
        ["遗留与转办", gapText(r.gap)],
        ["编制/复核签名", "编制：host（机器登记）｜复核：（留空，归人）"],
      ],
    })),
  });
  // 覆盖对账（机判恒等式）：核查清单与疑点清单同源 all 构造，行数恒等——「所有疑点无一遗漏」；
  // 跨文件权威对账闸在 index-check.assertIntegrity（核查单 SUS 集合 == 疑点 SUS 集合 + 问题清单闭合）。
}

/** 人工收口·快照离线登记（2026-11-19 救场工具化，用户拍板「不磨了直接收」）：
 *  单元快照回执不走派发、直接入 S3 账——走与线上完全相同的 registerChecks 真管道
 *  （confirmed/finding 成套 registerConfirmed、insufficient 挂缺口队列、人读件随写随产、SUS 顺发）。
 *  fail-closed：任一 check 过不了机读闸（normalizeCheck+validateCheck 终验）即整体拒绝、零入账——
 *  先按救场套路改快照（正名/降档，处置理由写进 logic）再登记。
 *  用法：node scripts/flow2-s3.mjs --project-root <根> --run-dir <run> --caller pi-main --register-unit <单元号>（可重复） */
export async function registerUnitsFromSnapshots(argv, deps = defaultDeps()) {
  const projectRoot = resolve(need(argv, "project-root"));
  const runDir = need(argv, "run-dir");
  const caller = arg(argv, "caller") ?? "pi-main";
  const lease = readLease(runDir);
  if (!lease || lease.holder !== caller) throw new Error(`无调度权：先 pi-ctl bind --run-dir ${runDir} --caller ${caller} --flow-version flow-v2`);
  acquireProjectRunLock(projectRoot, { script: "flow2-s3-register", runDir });
  const unitIds = argsAll(argv, "register-unit");
  if (!unitIds.length) throw new Error("--register-unit 至少一个单元号");
  const programsPath = arg(argv, "programs") ?? join(projectRoot, "deliverables", "programs.json");
  const programs = (JSON.parse(readFileSync(programsPath, "utf-8")).programs) ?? [];
  let units = null;
  const unitsPath = join(projectRoot, "deliverables", "units.json");
  if (existsSync(unitsPath)) units = JSON.parse(readFileSync(unitsPath, "utf-8")).units ?? null;
  const seen = readChecks(runDir);
  const results = [];
  for (const uid of unitIds) {
    const programId = units?.find((u) => u.unitId === uid)?.programId ?? uid; // 程序级快照兼容：无 units.json 时 uid 即程序号
    const program = programs.find((p) => p.id === programId);
    if (!program) throw Object.assign(new Error(`单元 ${uid} 挂到不存在的程序 ${programId}`), { code: "GATE" });
    const snapPath = join(runDir, "flow2-s3-snaps", `exec-${uid.replace(/[^\w.-]+/g, "_")}.json`);
    if (!existsSync(snapPath)) throw Object.assign(new Error(`快照不存在：${snapPath}`), { code: "GATE" });
    const ans = parseReceipt(readFileSync(snapPath, "utf-8"), projectRoot) ?? {};
    const checks = ans.checks ?? [];
    if (!Array.isArray(checks) || !checks.length) throw Object.assign(new Error(`快照无 checks：${uid}——无内容不登记`), { code: "GATE" });
    for (const c of checks) {
      normalizeCheck(c);
      const key = `${programId}|${c.checkId}`;
      const prev = seen.get(key);
      if (prev && sameConclusion(prev, c)) continue; // 实质内容未变才复用；同结论的新事实仍须终验
      const v = validateCheck(programId, c);
      if (!v.ok) throw Object.assign(new Error(`快照机读闸 FAIL（${uid}）：${v.reason}——先改快照再登记，零部分入账`), { code: "GATE" });
    }
    registerChecks(runDir, projectRoot, program, checks, `manual-register:${uid}`, false, seen, deps);
    results.push({ unitId: uid, programId, registered: checks.length });
    console.log(`[register-snap] ${uid}：${checks.length} 条离线登记入账（走 registerChecks 真管道）`);
  }
  writeHumanFiles(projectRoot, [...seen.values()]);
  await whenXlsxIdle(join(projectRoot, "analysis", "疑点清单.xlsx")); await whenXlsxIdle(join(projectRoot, "analysis", "核查清单.xlsx")); // CLI 一次性运行：写闸链排空后才准退出
  return { ok: true, results };
}

export async function runFlow2S3(argv, deps = defaultDeps()) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = need(argv, "run-dir");
  const lock = acquireProjectRunLock(projectRoot, { script: "flow2-s3", runDir }); // 项目级单写者：CLI 行为不变，自取锁再调 service
  return runFlow2S3Service(argv, deps, lock);
}

// C07（方案 §11）：阶段内部执行体抽为可复用 service；整案 runner 持同一把项目锁调入，严禁双重 acquire
export async function runFlow2S3Service(argv, deps = defaultDeps(), lockContext) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = need(argv, "run-dir");
  assertHeldProjectLock(projectRoot, lockContext);
  assertStageDeps("S3", deps); // A1：入口核验必需能力（execProgram/findLiveProgramTask/abandonRequest 缺了退化成盲重派仍存活旧写者）
  const caller = arg(argv, "caller") ?? "pi-main";
  const programsPath = arg(argv, "programs") ?? join(projectRoot, "deliverables", "programs.json");

  const lease = readLease(runDir);
  if (!lease || lease.holder !== caller) throw new Error(`无调度权：先 pi-ctl bind --run-dir ${runDir} --caller ${caller} --flow-version flow-v2`);
  if (lease.identity?.flowVersion !== "flow-v2") {
    throw new Error(`flow2 runner 须 flow-v2 租约（当前 ${lease.identity?.flowVersion ?? "未登记"}）——flow-v1 语义已随旧 runner 退役删除（旧 runner 已随历史清理删除）——请核实租约来源，以 flow-v2 重新 bind`);
  }
  const gate0 = assertCanDispatch(runDir, caller);
  if (!gate0.ok) throw new Error(gate0.reason);

  // 机读闸（fail-closed）：程序文件缺失/坏 JSON/空 programs 一律明确报缺，不以空核查交差
  if (!existsSync(programsPath)) throw Object.assign(new Error(`程序文件缺失：${programsPath}——先经 S2 产出方案与程序（G1）`), { code: "GATE" });
  let programs = [];
  try {
    const parsed = JSON.parse(readFileSync(programsPath, "utf-8"));
    programs = Array.isArray(parsed.programs) ? parsed.programs : [];
  } catch {
    throw Object.assign(new Error(`程序文件不是合法 JSON：${programsPath}`), { code: "GATE" });
  }
  if (!programs.length) throw Object.assign(new Error("programs 为空——无程序可执行，不编造核查结论"), { code: "GATE" });

  // C08（方案 §12）方法范围闸：规则覆盖与审计覆盖分开——catalog 引用的 rule_id 必须真实存在于规则层；
  // exploratory 可无 rule_id 但须 origin/steps/acceptance/budget 四件齐全且经方案批准；human 程序形成待办。
  // 违规 fail-closed 停线：规则缺编号不靠伪造近似 rule_id 绕过；结果留痕 runDir 供回执与复核。
  const ruleScope = validateProgramRuleScope({ programs, ruleIds: loadRuleIds(RULES_DIR) });
  writeFileSync(join(runDir, "flow2-s3-rule-scope.json"), JSON.stringify(ruleScope, (k, v) => (v instanceof Set ? [...v] : v), 2), "utf-8");
  if (!ruleScope.ok) {
    throw Object.assign(new Error(`方法范围闸未过：${ruleScope.violations.map((v) => `${v.programId ?? "-"}:${v.code}`).join("、")}——明细见 ${join(runDir, "flow2-s3-rule-scope.json")}`), { code: "GATE" });
  }

  // 提速第 4 条：执行单元拆细——deliverables/units.json 存在时按单元派发（单元级独立 jobId/验收）；
  // 不存在则按程序（兼容旧轮次与手工清单）。单元前置依赖可写单元号（P01-U2）或程序号（P01）。
  let execUnits = null;
  const unitsPath = join(projectRoot, "deliverables", "units.json");
  if (existsSync(unitsPath)) {
    try {
      const parsedU = JSON.parse(readFileSync(unitsPath, "utf-8"));
      if (Array.isArray(parsedU.units) && parsedU.units.length) execUnits = parsedU.units;
    } catch { throw Object.assign(new Error(`执行单元清单不是合法 JSON：${unitsPath}`), { code: "GATE" }); }
  }
  if (execUnits) {
    const byProg = new Map(programs.map((p) => [p.id, p]));
    // 子集程序运行（--programs 指小程序文件）：units.json 是全量唯一事实源（原件不动），
    // 执行单元须收敛到选中程序，否则校验/执行会波及未选程序（历史项目重跑 P02+P25 实证 P01-U1 误拦）。
    // 全量运行时 byProg 含全部程序→过滤无损；子集运行只留选中程序的单元。
    execUnits = execUnits.filter((u) => byProg.has(u.programId));
    for (const u of execUnits) {
      if (!u.unitId || !u.programId || !byProg.has(u.programId)) throw Object.assign(new Error(`执行单元 ${u.unitId ?? "?"} 缺 unitId/programId 或挂到不存在的程序 ${u.programId}`), { code: "GATE" });
    }
  }

  reg.init(projectRoot);
  const run = await deps.openRun(runDir, { cwd: projectRoot });
  try {
    run.control = { holder: caller, generation: lease.generation };
    const snapDir = join(runDir, "flow2-s3-snaps");
    mkdirSync(snapDir, { recursive: true });
    const snap = (name) => join(snapDir, `${name.replace(/[^\w.-]+/g, "_")}.json`);
    const seen = readChecks(runDir); // 崩溃续跑/重跑：已走的程序不重查（同 checkId 结论复用）

    // ── 补读链（并发）：S2 后新到位的资料先实读（回执落主清单，可回溯）──
    const concurrency = Math.max(1, Number(arg(argv, "concurrency") ?? 5)); // 2026-10-25 用户裁定：没依赖的程序就该并行占满工位（3→5）；依赖等待不占工位（波次调度天然保证）
    const pendingReads = reg.list(projectRoot).filter((i) => i.status === "已到位");
    const readPool = await runPool(pendingReads.map((i) => ({ id: i.itemId, item: i })), {
      concurrency, perAgentCap: concurrency,
      worker: async ({ item }) => {
        const spec = { jobId: `flow2-s3:read:${item.itemId}`, agent: item.agent ?? "doc-extractor", action: null, input: readPrompt(item) };
        const r = await dispatchJob(run, runDir, spec, deps, { snapshot: snap(`read-${item.itemId}`) });
        const text = r.reused ? readFileSync(snap(`read-${item.itemId}`), "utf-8") : r.text;
        // C6 实读登记面：会话 done ≠ 实读完成——登记前验回执 done:true/摘要非空/（声明指针时）解析产物在盘非空；
        // 核验未过不标已读/已分析，按补读失败停线（与既有 readFault 同口径，不拿空摘要进派发词）。
        const answer = parseJsonTail(text);
        const receipt = { jobId: spec.jobId, conversationId: r.settled?.conversationId };
        const check = verifyReadRegistration(projectRoot, item, { answer, files: answer?.files ?? r.settled?.files });
        if (!check.ok) return { status: "failed", reason: `补读登记核验未过（${item.itemId}）：${check.reason}` };
        reg.markRead(projectRoot, item.itemId, { receipt }); // 全程 sync 文件写，无跨 await 竞态
        reg.markAnalyzed(projectRoot, item.itemId, { summary: answer.summary, receipt: { ...receipt, ...(check.files?.length ? { files: check.files } : {}), ...(check.parser ? { parser: check.parser } : {}) } }); // P1 sidecar 合流：有才带
        return { status: "done" };
      },
    });
    const readFault = readPool.results.find((x) => x.status !== "done");
    if (readFault) throw Object.assign(new Error(`补读失败停线：${readFault.id}｜${readFault.reason}`), { code: "FAILED" });
    const readCount = pendingReads.length;
    const analyzed = reg.list(projectRoot).filter((i) => i.status === "已分析")
      .map((i) => ({ ...i, pointer: materialPointer(projectRoot, i) })); // hybrid 轻量指针每 run 算一次，程序间共享
    const engineNote = engineInventoryNote(projectRoot); // 引擎库真实表清单注入派发词（A5：通用性红线，不再硬编码项目表名行数）

    // ── 拓扑就绪 + 滑窗并发（durable program 任务为执行单元）──
    // 依赖全部完成才入窗；fail-fast：任一失败 → abort 在飞任务（级联掐会话止损）→ 收尸落账 → 停线。
    topoWaves(programs); // 依赖合法性闸（成环/悬空 → GATE）；就绪判定由 doneOk 集驱动，不用分波结果
    // 定向重派注记：--retry-note "P01:更正要求"（可重复）——机读闸退件的正轨出路，只重跑被点程序
    const retryNotes = new Map(argsAll(argv, "retry-note").map((s) => { const i = s.indexOf(":"); return [s.slice(0, i), s.slice(i + 1)]; }));
    const benchmarkDirs = argsAll(argv, "benchmark"); // 横向比对数据源目录（可重复；prompt 里转绝对路径）
    const benchmarkTasks = []; // 主循环只收集，批后并发派发（各读 analysis/<pid>/ 产出）
    const execList = execUnits ?? programs;
    const pending = new Map(execList.map((p) => [execUnits ? p.unitId : p?.id, p]));
    // C06：unitId → "ok"（失败即 fatal 停线不落 failed——blocked 语义归 dependencyState）
    const unitResults = {};
    const materialWaiting = new Map(); // 任务已执行，但缺口未解决，不解锁下游。
    const materialPlans = new Map();
    const consumedInputs = new Map(); // unitId -> 最近实际消费的每份资料版本；删除已解决缺口不算新资料。
    const consumedReceipts = [...readJobs(runDir).jobs.values()].flatMap((j) => (j.receipts ?? [])
      .filter((r) => r.gate === "material-resume" && r.unitId && Array.isArray(r.inputs))).sort((a, b) => String(a.at).localeCompare(String(b.at)));
    for (const r of consumedReceipts) {
      if (!consumedInputs.has(r.unitId)) consumedInputs.set(r.unitId, new Map());
      for (const input of r.inputs) consumedInputs.get(r.unitId).set(input.itemId, canonicalJSON(input.files));
    }

    // ── B6 派发层全覆盖跳过（2026-11-19 用户拍板）：单元快照回执的 checkId 全部已在账 → 直接置
    //    完成态跳过派发。旧行为只有 jobId 复用一道闸，派发词上下文（缺口/已分析/引擎清单）一变
    //    哈希就变、已完工单元整轮重烧（p6 P05-U1 同活干 9 遍实案）。账幂等归登记层，这里是算力层止血。
    //    跳过只认「快照内容全在账」这一事实锚（不要求任务 done——失败多属过程性崩殂，内容已合格的
    //    快照经人工收口登记后照样成立）；定向重派（--retry-note 点名程序）豁免跳过；
    //    快照缺失/损坏/与账对不齐 → 不跳过（照常派发）。
    //    合并裁决（merge §6.2）：跳过结果写 V3 unitResults（dependencyState 就绪源），不恢复旧 doneOk 路径。 */
    const parkLedger = xr.readParks(runDir);
    const unitCovered = (pid, programId) => {
      // park 回执登记的是已完成的部分检查，不能凭部分检查全部在账解除提取依赖。
      if (parkLedger.active.has(pid)) return false;
      if (retryNotes.has(programId) || retryNotes.has(pid)) return false; // 定向重派优先（程序号/单元号点名均豁免——单元号点名只重跑被点单元，不波及同程序其余单元）
      const snapPath = snap(`exec-${pid}`);
      if (!existsSync(snapPath)) return false;
      let answer;
      try { answer = parseReceipt(readFileSync(snapPath, "utf-8"), projectRoot) ?? {}; } catch { return false; }
      if (Array.isArray(answer.blockedOnExtraction) && answer.blockedOnExtraction.length) return false;
      const snapChecks = answer.checks;
      if (!Array.isArray(snapChecks) || !snapChecks.length) return false;
      if (!snapChecks.every((c) => c?.checkId && seen.has(`${programId}|${c.checkId}`))) return false;
      const gaps = snapChecks.map((c) => seen.get(`${programId}|${c.checkId}`)).filter((c) => c.conclusion === "insufficient");
      if (gaps.length) {
        materialWaiting.set(pid, gaps);
        const input = materialGapState(projectRoot, runDir, gaps);
        const prior = consumedInputs.get(pid) ?? new Map();
        if (input.ready && input.inputs.some((it) => prior.get(it.itemId) !== canonicalJSON(it.files))) {
          materialPlans.set(pid, { ...input, records: gaps });
          retryNotes.set(pid, `资料到位定向续核（输入版本 ${input.fingerprint}）：只续核 ${gaps.map((g) => g.checkId).join("、")}；此前结论仍是资料不足。逐项重新给出结论，不能漏项。未受影响结论及其批准继续有效；可针对新证据追加本单元必要核查，不重复立案或重编已有批准。可读文件：${JSON.stringify(input.inputs)}`);
          return false;
        }
      }
      return true;
    };
    let skipped = 0;
    for (const [pid, p] of [...pending]) {
      const programId = execUnits ? p.programId : p.id;
      if (!unitCovered(pid, programId)) continue;
      pending.delete(pid);
      unitResults[pid] = materialWaiting.has(pid) ? "waiting-material" : "ok"; // 已执行不等于依赖就绪
      skipped++;
      console.log(`[flow2-s3] 全覆盖跳过：${pid}（快照回执全部在账，不重烧）`);
    }
    if (skipped) console.log(`[flow2-s3] B6 全覆盖跳过 ${skipped} 个单元`);
    // ── Layer2 残余重提闭环（设计稿§4）：park＋依赖满足非抢占重派＋checkpoint 续跑 ──
    // parked 单元留在 pending（扫描按原始 stableNo 序＝FIFO 非抢占）；依赖＝重提 job done；
    // 重提 job 同池占槽（设计稿§7 成本表口径）；park 账 durable 回放跨 resume。
    const orderIndex = new Map(execList.map((p, i) => [execUnits ? p.unitId : p?.id, i]));
    const unitById = new Map(execList.map((p) => [execUnits ? p.unitId : p?.id, p]));
    const parked = new Map(); // pid -> { unitId, round, jobs:[{jobId,sourceFile}] }
    const rereadQueue = new Map(); // jobId -> { spec, sourceFile }（待派重提任务）
    const awaitingHuman = []; // 达上限或明确未修复的单元，保持依赖未决，其他就绪单元仍执行。
    const recordedAbstentions = new Map(); // rid → 有实际回执的未修复原因；不 bump，不算依赖满足。
    const rereadAccepted = job => job?.status === "done" && (job.receipts ?? []).some(r =>
      r.gate === "extraction-reread" && r.verified === true && Array.isArray(r.files) && r.files.length);
    const queueReread = (rid, sourceFile, job) => {
      if (rereadAccepted(job)) return;
      // done 只是执行回执。崩溃于机器验收前时复用原快照重新校验，不向模型重派。
      const payload = readJobPayload(runDir, job);
      if (!payload.ok) throw Object.assign(new Error(`重提任务 ${rid} payload 不可读：${payload.reason}`), { code: "GATE" });
      rereadQueue.set(rid, { spec: { jobId: rid, agent: job.agent, action: job.action, input: payload.input, inputKey: job.inputKey, inputVersion: job.inputVersion }, sourceFile });
    };
    const parkRounds = new Map(parkLedger.counts);
    for (const [pid, pk] of parkLedger.active) {
      if (!pending.has(pid)) {
        if (unitById.has(pid)) xr.appendParkRelease(runDir, pid, { via: "covered", note: "单元快照回执全部在账（全覆盖跳过）" });
        continue; // 不在本轮执行范围（子集运行）——不动
      }
      // resume：重提 job spec 从账上 payload 重建（不吃新回执文本，防哈希漂移）；
      // running→既有崩溃重挂；failed→fail-closed 待裁；done 须有重提验收回执才满足依赖。
      for (const { jobId: rid, sourceFile } of pk.jobs ?? []) {
        const j = getJob(runDir, rid);
        if (!j) throw Object.assign(new Error(`park 账引用不存在的重提任务 ${rid}——账实不符，人工查明`), { code: "GATE" });
        if (["failed", "quarantined", "cancelled"].includes(j.status)) throw Object.assign(new Error(`重提任务 ${rid} 已 ${j.status}（${j.failReason ?? ""}）——fail-closed 待人工裁决，不悄悄重跑`), { code: "GATE" });
        queueReread(rid, sourceFile, j);
      }
      parked.set(pid, pk);
    }
    const inFlight = new Map(); // pid -> { holder, promise }
    let fatal = null;
    // ── 截断拆半反馈环（2026-11-12 用户裁定；仿 ADAPT/auto-split：失败信号→确定性二分重派，只拆一层）──
    // 截断的本质是"任务产出超输出预算"（thinking 吃满或枚举量太大），换号原样重派只会再炸；
    // 拆半后两个子单元各自预算独立。号段编排器派生预分配（父号-a/-b），lane 不自起号；合并口径=两半并集全覆盖。
    // 结构化受阻/契约停线不能因不可信reason中的词语变成另一条自动重派路径。
    const isTruncationErr = (e) => !["DISPATCH_BLOCKED", "PREDISPATCH", CONTRACT_ERROR_CODE].includes(e?.code)
      && /截断|truncated|stopReason=length/i.test(String(e?.message ?? e));
    const splitDepthOf = (id) => (/-[ab]$/.test(String(id)) ? 1 : 0);
    const execSplitHalves = async (pid, p, holder) => {
      const program = execUnits ? programs.find((x) => x.id === p.programId) : p;
      const merged = [];
      let lastJob = null;
      for (const [suffix, label] of [["a", "前半"], ["b", "后半"]]) {
        const subId = `${pid}-${suffix}`;
        const childSpec = execUnits ? buildUnitSpec({ ...p, unitId: subId }, program, analyzed, gapsOf(seen, pid), engineNote, retryNotes, null, runDir) : buildExecSpec(program, analyzed, gapsOf(seen, pid), retryNotes, nsShiftOf(projectRoot, p), engineNote, null, runDir);
        childSpec.input += `\n【截断拆半·你管${label}（编排器预分配子单元 ${subId}）】本单元上次产出超输出预算被截断（stopReason=length，等于没答）。把本单元要核的可枚举对象（文件/页/期次/行/条目，按名称或编号稳定排序）二分，你只覆盖${label}；在 logic 首句写明你覆盖的区间与对象数（如「第1-3期，共21页」），其余由并行子单元承担，不得越界补做。checks 的 checkId 一律以 ${subId}- 前缀起编（如 ${subId}-C1）；两半并起来必须等于原单元全覆盖，缺漏即缺陷。若本单元事实上不可枚举拆分，按 insufficient+gap 如实登记，禁止硬拆或编造覆盖。`;
        childSpec.jobId = `flow2-s3:exec:${subId}:${sha256(childSpec.input).slice(0, 8)}`;
        const cr = await dispatchJob(run, runDir, childSpec, deps, { snapshot: snap(`exec-${subId}`), holder });
        const ctext = cr.reused ? readFileSync(snap(`exec-${subId}`), "utf-8") : cr.text;
        const cans = parseReceipt(ctext, projectRoot) ?? {};
        const cchecks = cans.checks ?? [];
        if (!Array.isArray(cchecks) || cchecks.length === 0) throw Object.assign(new Error(`拆半子单元 ${subId} 核查回执缺 checks——人工查明`), { code: "GATE" });
        for (const c of cchecks) { const v = validateCheck(subId, c); if (!v.ok) throw Object.assign(new Error(`拆半子单元 ${subId} 机读闸 FAIL：${v.reason}`), { code: "GATE" }); }
        merged.push(...cchecks);
        lastJob = childSpec.jobId;
      }
      console.log(`[flow2-s3] 截断拆半完成：${pid} → ${pid}-a/-b（合并 ${merged.length} 条 checks）`);
      return { program, checks: merged, jobId: `${lastJob}（拆半合并）`, reused: false };
    };
    while ((pending.size || inFlight.size) && !fatal) {
      let progressed = false;
      // C06：就绪判定改由 dependencyState 权威（unit/program 双类型依赖 + 旧字符串已知 ID 表适配；
      // 环/未知 ID 在此 fail-closed 抛错。旧 doneOk 只存 unitId 却拿 programId 查询——单元模式下
      // program 依赖永不就绪死锁的根因，由此修复）。
      const depState = dependencyState({ programs, units: execUnits ?? null, unitResults });
      const readySet = new Set(depState.readyUnitIds);
      const pendingOrdered = [...pending].sort((a, b) => (orderIndex.get(a[0]) ?? 0) - (orderIndex.get(b[0]) ?? 0)); // stableNo FIFO（park 回队不插队）
      for (const [pid, p] of pendingOrdered) {
        if (fatal || inFlight.size >= concurrency) break;
        if (!readySet.has(pid)) continue; // C06：就绪判定归 dependencyState（unit/program 双类型依赖都识别）
        const pk = parked.get(pid);
        if (pk) {
          const unrepaired = pk.jobs.filter(({ jobId }) => recordedAbstentions.has(jobId));
          if (unrepaired.length) {
            const reason = unrepaired.map(({ jobId }) => `${jobId}：${recordedAbstentions.get(jobId)}`).join("；");
            unitResults[pid] = "awaiting-human";
            awaitingHuman.push({ unitId: pid, programId: pk.programId ?? (execUnits ? p.programId : p.id), defects: pk.defects ?? [], reason });
            // 保留 durable park 和断点，后续恢复仍能识别尚未修复的提取依赖。
            pending.delete(pid);
            parked.delete(pid);
            progressed = true;
            console.warn(`[flow2-s3] ${pid} 残余重提明确未修复，转待人工；其他就绪单元继续执行`);
            continue;
          }
          const jobs = pk.jobs.map(({ jobId }) => getJob(runDir, jobId));
          const states = jobs.map(j => j?.status);
          if (states.some((s) => s === "failed" || s === "quarantined" || s === "cancelled")) {
            fatal = { error: Object.assign(new Error(`单元 ${pid} 的残余重提任务失败（${pk.jobs.map((j) => j.jobId).join(",")}）——fail-closed 待人工裁决，不悄悄重跑`), { code: "GATE" }) };
            break;
          }
          if (!jobs.every(rereadAccepted)) continue; // 依赖未满足：parked 零耗等待，不凭 done 放行。
          // 依赖满足 → 非抢占重派：本扫描有 room 才进（满则继续 queued，某单元完成腾槽后按 stableNo FIFO）
        }
        pending.delete(pid);
        progressed = true;
        if (!pid) { fatal = { error: Object.assign(new Error("程序缺 id——程序定义不完整，拒执行"), { code: "GATE" }) }; break; }
        const holder = {};
        const promise = (async () => {
          let continuation = null;
          if (pk) { // Layer2 断点续跑：load_checkpoint → 指纹差 → 续跑注记（进 prompt 指纹变 → 新号真续跑，不重头）
            parked.delete(pid);
            const ck = xr.loadCheckpoint(runDir, pid);
            const stale = ck ? xr.checkpointStaleFiles(projectRoot, ck) : [];
            const repaired = pk.jobs.map(({ jobId: rid, sourceFile }) => {
              const j = getJob(runDir, rid);
              const rc = (j?.receipts ?? []).findLast((x) => x.gate === "extraction-reread");
              const files = (rc?.files ?? []).map((rel) => { let hash = null; try { hash = sha256(readFileSync(join(projectRoot, rel))).slice(0, 12); } catch { /* 缺失如实标 */ } return { file: rel, hash }; });
              return { sourceFile, files };
            });
            continuation = xr.continuationNote(ck, { stale, repaired, round: pk.round });
            xr.appendParkRelease(runDir, pid, { via: "redispatch" });
          }
          const spec = execUnits ? buildUnitSpec(p, programs.find((x) => x.id === p.programId), analyzed, gapsOf(seen, pid), engineNote, retryNotes, continuation, runDir) : buildExecSpec(p, analyzed, gapsOf(seen, pid), retryNotes, nsShiftOf(projectRoot, p), engineNote, continuation, runDir); // 单元模式初始派发同传注记（C11-OI-5 同纪律：注记不进 prompt 则 jobId 不变撞旧 done 复用，定向重派形同虚设）
          let r = await dispatchJob(run, runDir, spec, deps, { snapshot: snap(`exec-${pid}`), holder }).catch(softToCorrection);
          // 回执校验失败自动更正重派（≤2 轮，2026-10-25 P01-C6/P05-C1 连续实案：执行 agent 漏必填字段，
          // 机读闸正确拦截——但整线停等+级联掐太亏；校验类退件是机械缺陷，自动带更正注记重派，判错类仍停线）：
          // 注记带轮次序号 → 输入哈希逐轮递增 → 每轮都是干净新号，复用纪律不破。
          // 完成契约接入后：软违约（会话结束但没给最后一行 JSON）同属校验类退件——契约层已落 failed 不记 done，
          // 这里接住交同一套自动更正（硬违约的换号重派在 dispatchJob 内已完成，停线的不再接）。
          for (let attempt = 1; attempt <= 2; attempt++) {
            const text = r.reused ? readFileSync(snap(`exec-${pid}`), "utf-8") : r.text;
            const ans = parseReceipt(text, projectRoot) ?? {};
            const checks = ans.checks ?? [];
            const blocked = Array.isArray(ans.blockedOnExtraction) ? ans.blockedOnExtraction : []; // Layer2 残余缺陷回执（park 通道）
            // C11-OI-5 修复：空/缺 checks 一律 fail——零异常不是合法回执形态（零发现也要 refuted/insufficient 留痕成条）；
            // 不再豁免 reused（旧写法让「上轮已落 done 的空结果」借复用绕过机读闸，§15.2 行 1 实案）。
            const structural = (!blocked.length && (!Array.isArray(checks) || checks.length === 0))
              ? { reason: `程序 ${pid} 核查回执缺 checks（没有结论 = 没有核查）` } : null; // park 回执（blockedOnExtraction 非空）允许部分/空 checks——已完成部分照常登记
            let fieldBad = null;
            if (!structural) {
              for (const c of checks) {
                normalizeCheck(c); // 归一化前置（熔断修复第二刀）：同义字段自动正名+留痕，形态偏离不再停线
                const v = validateCheck(pid, c);
                if (!v.ok) { fieldBad = v; break; }
              }
            }
            let defectBad = null;
            for (const d of blocked) {
              const dv = xr.validateExtractionDefect(projectRoot, d);
              if (!dv.ok) { defectBad = { reason: `blockedOnExtraction 缺陷回执机读闸 FAIL：${dv.reason}` }; break; }
            }
            const bad = structural ?? fieldBad ?? defectBad;
            if (!bad) {
              const prog = execUnits ? programs.find((x) => x.id === p.programId) : p;
              if (blocked.length) return { park: { items: blocked, checkpoint: ans.checkpoint ?? null, checks, jobId: r.specJobId, reused: r.reused }, program: prog };
              return { program: prog, checks, jobId: r.specJobId, reused: r.reused }; // 单元模式：registerChecks 需要程序（.id），单元只有 unitId
            }
            const note = `${r.contractSoft ? `上一轮会话结束但没有最后一行 JSON 回执（已按未完成处理，未入账）——本次回复必须以一行 JSON 回执结尾。` : ""}机读闸退件更正（第 ${attempt}/2 轮自动重派）：${bad.reason}——逐条自查本程序全部 checks 的必填项（confirmed 的 subjectEntity/negativeImpact/consequenceEvidence/facts/evidence/trail/detailTables、confirmed 与 finding 的差异论断另加 benchmark 的 basis/source/ref/quote（折算类加 denominator，论断带金额的加 claims 逐条挂已登记证据）、refuted 的 exclusion/searchScope、insufficient 的 gap、finding 的 subjectEntity/negativeImpact/consequenceEvidence 另加 doubtBasis），齐全再回执；不要重复立案前轮已回结论。**基准不符（退件语以「基准闸 REFUSE」起头）不是补字段能了结的**：那是基准选错或基准拿不出权威出处，补格式只会再退一次——先回到合同／招标文件／投标文件／制度确定正确基准（折算分母取合同／招标一类约定口径——约定优先，不得以被审计单位自载数值替代、不得把约定口径降为备选；具体优先级按退件语与项目规则层口径），再按正确基准重算论断金额；卷内确实取不到权威约定的降 suspect 并写明该金额是敞口不是认定金额，取不到资料本身的降 insufficient 写 gap。**降级明示**：confirmed/finding 的三要件（negativeImpact＋consequenceEvidence）或成套（facts+evidence+trail/detailTables+benchmark）备不齐时，不要硬凑字段、不要编值——影响判不了改报 insufficient（gap 写明缺什么影响证据＋找谁要＋取证方向），查明无影响改报 refuted（exclusion 写「差异属实但问题不成立」，差异留痕不抹）；suspect 只属还没核查的初始态，已核查事项不得降 suspect 终局。「备不齐仍报 confirmed/finding」两轮不过即整线停等，比降级留痕代价大得多。finding 只给事实与证据与侦查轨迹都齐全的审计发现级事项用，confirmed 同理只给四件齐全者。`;
            const retrySpec = execUnits ? buildUnitSpec(p, programs.find((x) => x.id === p.programId), analyzed, gapsOf(seen, pid), engineNote, new Map([[pid, `${note} #auto${attempt}`]]), continuation, runDir) : buildExecSpec(p, analyzed, gapsOf(seen, pid), new Map([[pid, `${note} #auto${attempt}`]]), nsShiftOf(projectRoot, p), engineNote, continuation, runDir);
            r = await dispatchJob(run, runDir, retrySpec, deps, { snapshot: snap(`exec-${pid}`), holder }).catch(softToCorrection); // 单元模式重派也用单元提示词（修 undefined jobId：buildExecSpec 吃单元对象 unit.id=undefined）
          }
          // 三轮仍不过 → fail-closed 停线（真修不好，归人）
          if (r.contractSoft) throw r.contractSoft; // 软违约自动更正两轮仍无回执 → 契约违约停线转人工
          const text = r.reused ? readFileSync(snap(`exec-${pid}`), "utf-8") : r.text;
          const ans = parseReceipt(text, projectRoot) ?? {};
          const checks = ans.checks ?? [];
          const blockedFinal = Array.isArray(ans.blockedOnExtraction) ? ans.blockedOnExtraction : [];
          if (!blockedFinal.length && (!Array.isArray(checks) || checks.length === 0)) {
            throw Object.assign(new Error(`程序 ${pid} 核查回执缺 checks——自动更正两轮仍不过，人工查明`), { code: "GATE" });
          }
          for (const c of checks) {
            normalizeCheck(c); // 归一化前置（同上：两轮更正后的终验也走正名）
            const v = validateCheck(pid, c);
            if (!v.ok) throw Object.assign(new Error(`机读闸 FAIL：${v.reason}（自动更正两轮仍不过）`), { code: "GATE" }); // fail-closed：坏回执停线，不默认通过
          }
          for (const d of blockedFinal) {
            const dv = xr.validateExtractionDefect(projectRoot, d);
            if (!dv.ok) throw Object.assign(new Error(`blockedOnExtraction 缺陷回执机读闸 FAIL：${dv.reason}（自动更正两轮仍不过）`), { code: "GATE" });
          }
          const progFinal = execUnits ? programs.find((x) => x.id === p.programId) : p;
          if (blockedFinal.length) return { park: { items: blockedFinal, checkpoint: ans.checkpoint ?? null, checks, jobId: r.specJobId, reused: r.reused }, program: progFinal };
          return { program: progFinal, checks, jobId: r.specJobId, reused: r.reused }; // 单元模式：registerChecks 需要程序（.id），单元只有 unitId
        })().catch(async (e) => {
          // 截断=任务太大的实测信号：拆半重派一次（只拆一层）；再炸/非截断照旧停线
          if (isTruncationErr(e) && splitDepthOf(pid) < 1) return execSplitHalves(pid, p, holder);
          throw e;
        });
        inFlight.set(pid, { holder, promise });
      }
      // ── Layer2 重提任务派发（同池占槽；单元优先 FIFO，重提填空余槽——非抢占）──
      for (const [rid, entry] of [...rereadQueue]) {
        if (fatal || inFlight.size >= concurrency) break;
        rereadQueue.delete(rid);
        progressed = true;
        const holder = {};
        const promise = (async () => {
          const r = await dispatchJob(run, runDir, entry.spec, deps, { snapshot: snap(`reread-${rid}`), holder });
          const text = r.reused ? readFileSync(snap(`reread-${rid}`), "utf-8") : r.text;
          const ans = parseJsonTail(text) ?? {}; // 不走 parseReceipt：reread 的 receiptFile 是校验 sidecar，不是回执本体指针
          const v = xr.validateRereadReceipt(projectRoot, ans, { sourceFile: entry.sourceFile });
          if (v.recordedAbstain) return { rereadAbstain: { jobId: rid, sourceFile: entry.sourceFile, reason: v.reason, snapshotHash: sha256(text), abstained: ans.abstained } };
          if (!v.ok) throw Object.assign(new Error(`重提回执机读闸 FAIL（${rid}）：${v.reason}——fail-closed 待人工，不悄悄重跑`), { code: "GATE" });
          return { reread: { jobId: rid, sourceFile: entry.sourceFile, ans } };
        })();
        inFlight.set(rid, { holder, promise });
      }
      if (fatal) break;
      if (!inFlight.size) {
        if (rereadQueue.size) continue; // 重提任务在队未派（room≥1 时扫描已派；守卫防死等）
        if (pending.size) {
          if (awaitingHuman.length || materialWaiting.size) break; // 待人工或资料时返回停点，其他独立单元已经执行，不把等待当故障
          throw Object.assign(new Error(`程序依赖未就绪且无在飞：blocked=[${depState.blocked.map((x) => x.unitId).join(",")}] waiting=[${depState.waiting.map((x) => x.unitId).join(",")}]——dependencyState 已 fail-closed（环/未知 ID 会先行抛错），此态须人工查明`), { code: "GATE" });
        }
        break;
      }
      const settled = await Promise.race([...inFlight].map(([pid, x]) => x.promise.then(
        (value) => ({ pid, value }),
        (error) => ({ pid, error }),
      )));
      inFlight.delete(settled.pid);
      if (settled.error) {
        fatal = { error: settled.error };
        // fail-fast：掐死在飞（abort 经任务的 abort 相位级联到会话，止损）；收尸等落定（各自账落 failed）
        for (const x of inFlight.values()) {
          const tid = x.holder.jobId && run._programTasks?.get(x.holder.jobId);
          if (tid) await run.harness.abortTask(tid, run.ctx).catch(() => {});
        }
        await Promise.allSettled([...inFlight.values()].map((x) => x.promise));
        inFlight.clear();
        break;
      }
      // 明确未修复的回执与真实修好分账：维持提取缺陷和原版本，后续仅影响有该依赖的单元。
      if (settled.value.rereadAbstain) {
        const { jobId: rid, sourceFile, reason, snapshotHash, abstained } = settled.value.rereadAbstain;
        const recorded = appendJobReceipt(runDir, rid, { gate: "extraction-reread-abstain", receiptId: `reread-abstain:${rid}:${snapshotHash}`, sourceFile,
          verified: false, snapshotHash, abstained, reason }, { now: deps.now?.(), operationId: `reread-abstain:${rid}:${snapshotHash}` });
        if (!recorded.ok) throw Object.assign(new Error(`重提未修复回执记账失败：${recorded.reason}`), { code: "GATE" });
        recordedAbstentions.set(rid, reason);
        continue;
      }
      // ── Layer2 重提完成：bump 提取件版本账＋回执留痕（parked 单元下轮扫描 dep 满足续跑）──
      if (settled.value.reread) {
        const { jobId: rid, sourceFile, ans } = settled.value.reread;
        const ver = xr.bumpExtractVersion(runDir, sourceFile, { operationId: `reread-bump:${rid}`, now: deps.now?.() });
        appendJobReceipt(runDir, rid, { gate: "extraction-reread", receiptId: `reread:${rid}`, inputVersion: ver, verified: true, files: (ans.reextracted ?? []).map((x) => (typeof x === "string" ? x : x.file)) }, { now: deps.now?.(), operationId: `reread-rc:${rid}` });
        console.log(`[flow2-s3] 残余重提完成：${sourceFile} → 提取件版本 v${ver}（${rid}）`);
        continue;
      }
      // ── Layer2 park：已完成 checks 照常登记 → 缺陷登记（layer=extraction）→ 有界检查 → 建重提 job → checkpoint → park 回队 ──
      if (settled.value.park) {
        const pid = settled.pid;
        const { program, park } = settled.value;
        if (park.checks.length) registerChecks(runDir, projectRoot, program, park.checks, park.jobId, park.reused, seen, deps);
        const defectIds = [];
        for (const [n, item] of park.items.entries()) {
          const sf = String(item.source_file ?? item.sourceRef).replaceAll("\\", "/");
          const pv = String(inputVersion(runDir, xr.extractVersionKey(sf)) ?? 0);
          const rr = dr.registerFromReceipt(runDir, {
            checkId: item.checkId ?? `${pid}-EX${n + 1}`, level: item.level ?? "P1",
            text: `提取残余缺陷（外部交叉验证）：${item.defect}；应为：${item.expected}；外部证据：${typeof item.evidence === "string" ? item.evidence : JSON.stringify(item.evidence)}`,
            sourceRef: sf,
          }, {
            objectId: `s3:${program.id}`, objectVersion: pv, source: `role:s3:${program.责任角色 ?? "business-analyst"}`,
            stage: "S3", owner: program.责任角色 ?? "business-analyst", maxRounds: xr.MAX_REREAD_ROUNDS, layer: "extraction", imageVerified: false, now: deps.now?.(),
          });
          if (rr.blocked) throw Object.assign(new Error(`提取缺陷回执登记被拒：${rr.reason}`), { code: "GATE" });
          if (rr.defect) defectIds.push(rr.defect.defectId);
        }
        const round = (parkRounds.get(pid) ?? 0) + 1;
        if (round > xr.MAX_REREAD_ROUNDS) { // 有界：达上限仍挂 → 待人工裁决（不无限 bounce，不悄悄重跑）
          unitResults[pid] = "awaiting-human";
          awaitingHuman.push({ unitId: pid, programId: program.id, defects: defectIds, reason: `残余重提达上限（${xr.MAX_REREAD_ROUNDS} 轮）仍未修好——待人工裁决` });
          xr.appendParkRelease(runDir, pid, { via: "await-human" });
          console.warn(`[flow2-s3] ${pid} 残余重提达上限转待人工（缺陷 ${defectIds.join(",")}）`);
          continue;
        }
        // 按源件分组批粒度建重提 job（一次重提一份源件全部坏表）；稳定 jobId：已存在即复用（resume 从 payload 重建）
        const groups = new Map();
        for (const item of park.items) {
          const sf = String(item.source_file ?? item.sourceRef).replaceAll("\\", "/");
          if (!groups.has(sf)) groups.set(sf, []);
          groups.get(sf).push(item);
        }
        const jobs = [];
        for (const [sf, items] of groups) {
          const pv = String(inputVersion(runDir, xr.extractVersionKey(sf)) ?? 0);
          const rid = xr.rereadJobIdOf({ sourceFile: sf, items, parseVersion: pv, round });
          const existing = getJob(runDir, rid);
          if (!existing) {
            const spec0 = xr.buildRereadSpec(projectRoot, { sourceFile: sf, items, parseVersion: pv, round, jobId: rid });
            spec0.input = stampDispatchInput(runDir, spec0.input);
            const acc = submitJob(runDir, spec0);
            if (!acc.ok) throw Object.assign(new Error(`重提任务受理被拒：${acc.reason}`), { code: "GATE" });
            rereadQueue.set(rid, { spec: spec0, sourceFile: sf });
          } else if (["failed", "quarantined", "cancelled"].includes(existing.status)) {
            throw Object.assign(new Error(`重提任务 ${rid} 已 ${existing.status}（${existing.failReason ?? ""}）——fail-closed 待人工裁决，不悄悄重跑`), { code: "GATE" });
          } else {
            queueReread(rid, sf, existing);
          }
          jobs.push({ jobId: rid, sourceFile: sf });
        }
        // checkpoint（核查进度/已得结论/数据指纹）＋ park 账（durable，跨 resume 回放）
        const dataFp = {};
        const fpRels = new Set([...park.items.flatMap((i) => [i.source_file ?? i.sourceRef, i.extracted].filter(Boolean)), ...(Array.isArray(park.checkpoint?.consumed) ? park.checkpoint.consumed : [])]);
        for (const rel of fpRels) {
          try { dataFp[rel] = sha256(readFileSync(join(projectRoot, rel))).slice(0, 12); } catch { dataFp[rel] = null; }
        }
        xr.saveCheckpoint(runDir, pid, { programId: program.id, round, progress: park.checkpoint?.progress ?? "", conclusions: Array.isArray(park.checkpoint?.conclusions) ? park.checkpoint.conclusions : [], dataFp, jobId: park.jobId });
        parkRounds.set(pid, round);
        const parkRecord = { unitId: pid, programId: program.id, round, jobs, defects: defectIds };
        xr.appendPark(runDir, parkRecord);
        parked.set(pid, parkRecord);
        pending.set(pid, unitById.get(pid)); // 回队：扫描按原始 stableNo 序（FIFO 非抢占，不插队）
        console.log(`[flow2-s3] ${pid} park 等待残余重提（第 ${round}/${xr.MAX_REREAD_ROUNDS} 轮，${jobs.length} 个重提任务）——其他就绪单元继续并发`);
        continue;
      }
      const { program, checks, jobId, reused } = settled.value;
      const materialPlan = materialPlans.get(settled.pid);
      if (materialPlan) {
        const returned = new Map(checks.map((c) => [c.checkId, c]));
        if (materialPlan.records.some((c) => !returned.has(c.checkId)))
          throw Object.assign(new Error(`资料续核回执漏待核项：${settled.pid}，不能用部分回执冒充完成`), { code: "GATE" });
        const currentInput = materialGapState(projectRoot, runDir, materialPlan.records);
        if (!currentInput.ready || currentInput.fingerprint !== materialPlan.fingerprint)
          throw Object.assign(new Error(`资料续核期间输入文件发生变化：${settled.pid}，保留原结论待重新核查`), { code: "GATE" });
        if (!getJob(runDir, jobId)) throw Object.assign(new Error(`资料续核缺持久任务身份：${settled.pid}`), { code: "GATE" });
        for (const rec of materialPlan.records) if (returned.get(rec.checkId).conclusion !== "insufficient")
          closeCollectedGap(runDir, rec, materialPlan, deps.now?.() ?? Date.now());
      }
      // 崩溃后复用本次续核快照，也须把新事实登记；普通历史重放仍沿用原复用口径。
      registerChecks(runDir, projectRoot, program, checks, jobId, reused && !materialPlan, seen, deps);
      if (materialPlan) {
        const saved = appendJobReceipt(runDir, jobId, { gate: "material-resume", unitId: settled.pid,
          receiptId: `material-resume:${settled.pid}:${materialPlan.fingerprint}`, fingerprint: materialPlan.fingerprint, inputs: materialPlan.inputs }, { now: deps.now?.() });
        if (!saved.ok) throw Object.assign(new Error(`资料续核版本记账失败：${saved.reason}`), { code: "GATE" });
      }
      const unresolved = checks.map((c) => seen.get(`${program.id}|${c.checkId}`)).filter((c) => c?.conclusion === "insufficient");
      if (unresolved.length) materialWaiting.set(settled.pid, unresolved);
      else materialWaiting.delete(settled.pid);
      unitResults[settled.pid] = unresolved.length ? "waiting-material" : "ok";
      if (program.benchmark === true) benchmarkTasks.push(program); // 横向比对：等本程序产物齐后批后并发（读 analysis/<pid>/ 产出）
    }
    if (fatal) throw fatal.error;
    // ── 横向比对（synthesis-analyst；2026-11-04 用户裁定接入 S3）──
    // 程序标 benchmark:true 才触发。无 --benchmark 数据源：记资料缺口+insufficient 留痕，不静默跳过；
    // 有数据源：批后并发派发（池 2，合成 agent 耗时长），回执 checks 走同一 validateCheck/registerChecks 管道。
    if (benchmarkTasks.length) {
      for (const p of benchmarkTasks) {
        if (benchmarkDirs.length) continue;
        const gapCheck = {
          checkId: `${p.id}-BM1`, subject: `横向比对（${p.事项名称 ?? p.id}）`, programId: p.id,
          process: "未执行：未指定历史比对数据源（--benchmark）", logic: "功能就绪但无数据可比对", basis: "运行参数",
          conclusion: "insufficient", gap: `横向比对历史数据源（其他已完成项目的同类数据，如单价/费率/人月费），由人指定后重跑本程序`, facts: undefined,
        };
        reg.enqueueGap(projectRoot, { gap: gapCheck.gap, programId: p.id, checkId: `${p.id}-BM1`, source: "S3 横向比对缺口", agent: p.责任角色 }); // B 方案：登记队列，scribe 消费
        registerChecks(runDir, projectRoot, p, [gapCheck], `flow2-s3:benchmark:${p.id}:nosrc`, false, seen, deps);
        continue;
      }
      const withSrc = benchmarkDirs.length ? benchmarkTasks : [];
      if (withSrc.length) {
        await runPool(withSrc.map((p) => ({ id: p.id, program: p })), {
          concurrency: 2, perAgentCap: 2, workStealing: true,
          worker: async ({ program: p }) => {
            const spec = buildBenchmarkSpec(projectRoot, p, benchmarkDirs);
            const r = await dispatchJob(run, runDir, spec, deps, { snapshot: snap(`bench-${p.id}`) });
            const text = r.reused ? readFileSync(snap(`bench-${p.id}`), "utf-8") : r.text;
            const ans = parseReceipt(text, projectRoot) ?? {};
            const bChecks = ans.checks ?? [];
            if (!Array.isArray(bChecks) || !bChecks.length) throw Object.assign(new Error(`横向比对 ${p.id} 回执缺 checks`), { code: "GATE" });
            for (const c of bChecks) {
              const v = validateCheck(p.id, c);
              if (!v.ok) throw Object.assign(new Error(`横向比对 ${p.id} 机读闸 FAIL：${v.reason}`), { code: "GATE" });
            }
            registerChecks(runDir, projectRoot, p, bChecks, r.specJobId ?? spec.jobId, r.reused, seen, deps);
            return { status: "done" };
          },
        });
      }
    }
    writeHumanFiles(projectRoot, [...seen.values()]);
    // 汇总按全量台账（含既往重放）派生：重跑同命令返回同一全貌，不只见增量
    const allRecs = [...seen.values()];
    const totals = { confirmed: 0, refuted: 0, insufficient: 0, suspect: 0, finding: 0 }; // finding 键补登记（2026-11-18 A2：1.0.0 新增 finding 后统计口径没跟上，totals["finding"]++ 出 NaN）
    for (const r of allRecs) totals[r.conclusion === "suspect" ? "suspect" : r.conclusion]++;
    // finding 与 confirmed 同入问题通道（registerConfirmed 分支一致），issues 列表不得只取 confirmed
    const issues = allRecs.filter((r) => r.conclusion === "confirmed" || r.conclusion === "finding").map((r) => ({ issueId: r.issueId, packageId: r.packageId, programId: r.programId, checkId: r.checkId }));
    const defects = [...dr.readDefects(runDir).defects.values()].filter((d) => String(d.source ?? "").startsWith("role:s3")).length;
    // 资料待登记队列非空 → 自动派 scribe 消费（B 方案触发自动化：不靠人想起来派活；积压不阻塞——scribe 失联则队列积压待恢复）
    const pendingGaps = reg.readGapQueue(projectRoot, { status: "待处理" });
    if (pendingGaps.length) {
      const gapList = pendingGaps.map((g) => `- ${g.gapId}（${g.programId ?? ""}${g.checkId ? "/" + g.checkId : ""}）：${typeof g.gap === "object" ? (g.gap.缺什么 ?? g.gap.资料名 ?? "") : String(g.gap).slice(0, 80)}`).join("\n");
      const scribeInput = `你是 project-scribe（项目档案管理员）。当前为待登记需求处理（资料清单缺口 B 方案）。

读项目根 资料清单/资料待登记队列.jsonl 的待处理条目（共 ${pendingGaps.length} 条）：
${gapList}

按你的待登记需求处理职责逐条处理：语义查重（字面不同语义同也归并——可调 reg.gapToMaterial 机器预提炼再语义判断）→ 改写规范资料名（资料名+期间/口径，业务语言不带程序号/工具名）→ 剔除非资料项（工具权限/裁定/内部事项不入册，转内部待办）→ 落账 reg.demand（命中复用则 note 追加涉及程序）。处理完逐条调 reg.markGapProcessed(projectRoot, gapId, {result:"已落账", itemIds:[对应 reg.demand 返回的 item.itemId]})，一项涉及多份资料时列齐所有资料号；非资料项可留空数组并在 result 写明转内部待办。只关联需求，不能凭此把资料标到位、已读或核实。
回执最后一行 JSON：{"segment":"flow2-s3-scribe-gap","processed":处理条数,"merged":归并条数,"dropped":剔除条数,"done":true}`;
      const spec = { jobId: `flow2-s3:scribe-gap:${createHash("sha256").update(pendingGaps.map((g) => g.gapId).join()).digest("hex").slice(0, 8)}`, agent: "project-scribe", action: null, input: scribeInput };
      await dispatchJob(run, runDir, spec, deps, { snapshot: snap("scribe-gap") }).catch((e) => console.warn(`[flow2-s3] scribe 队列消费派发失败（不阻塞主线）：${e.message}`)); // 积压不阻塞：派发失败不停线
    }
    // ── Layer2 重提率监控闸（advisory 报警不停线）：超阈值＝Layer1 源头没兜住，回去修源头（设计稿§4.5）──
    const rereadStats = xr.rereadRateStats(runDir, { unitIds: [...orderIndex.keys()], threshold: Number(arg(argv, "reread-rate-threshold") ?? xr.REREAD_RATE_THRESHOLD) });
    writeFileSync(join(runDir, "flow2-s3-reread-rate.json"), JSON.stringify(rereadStats, null, 1), "utf-8");
    if (rereadStats.alarm) console.warn(`[flow2-s3] 重提率报警：${rereadStats.unitsParked}/${rereadStats.unitsTotal}=${(rereadStats.rate * 100).toFixed(1)}% > 阈值 ${(rereadStats.threshold * 100).toFixed(0)}%——Layer2 频繁触发＝Layer1 源头没兜住，回去修源头，不是加下游编排`);
    if (awaitingHuman.length) { // 达上限待人工：交 flow2-case 既有 awaitingRework→rework 态（defectWatch 跨 resume），不无限 bounce
      return { ok: false, awaitingRework: true, crossJobs: [], awaitingHuman, programs: programs.length, reads: readCount, ...totals, defects, issues, reread: rereadStats };
    }
    const activePrograms = new Set(programs.map((p) => p.id));
    const remaining = [...seen.values()].filter((c) => activePrograms.has(c.programId) && c.conclusion === "insufficient");
    const materialState = materialGapState(projectRoot, runDir, remaining);
    for (const g of materialState.gaps) if (!g.reason) g.reason = "相关文件已登记实读，缺口仍未解决，等待进一步补充";
    if (remaining.length) return { ok: false, waitingMaterial: true, gaps: materialState.gaps,
      pendingUnits: [...pending.keys()], programs: programs.length, reads: readCount, ...totals, defects, issues, reread: rereadStats };
    return { ok: true, programs: programs.length, reads: readCount, ...totals, defects, issues, reread: rereadStats };
  } finally {
    // 停线前发出的移交同样要显形；检查自身出错不得盖住停线原因
    await checkHandoffs(run, { stage: "S3" }).then((r) => {
      // 分流（只提示不清账，清账仍走 handoff-clearance.json）：业务裁定类在疑点清单/资料清单走结论路线
      // 已可见（契约已禁业务类 handoff 移交，走结论路线），流程编排类才是真正等人处理的。
      const pending = Array.isArray(r.pending) ? r.pending : [];
      if (!pending.length) return;
      const biz = pending.filter((e) => /口径|定性|认定|入账|升级|义务|条款|金额|证据|业务|法务|书面同意/.test(String(e.reason ?? "")));
      console.log(`[移交分流·S3] 未清 ${pending.length} 条：业务裁定类 ${biz.length} 条（结论路线已可见，疑点清单人裁时一并处理）、流程编排类 ${pending.length - biz.length} 条（需人处理或清账）。`);
    }).catch((e) => console.error(`[flow2-s3] 移交检查失败：${e.message}`));
    await run.close?.();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--register-unit")) { // 人工收口：快照离线登记（不派发）
    try { console.log(JSON.stringify(registerUnitsFromSnapshots(process.argv.slice(2)), null, 1)); }
    catch (e) { console.error(`[flow2-s3] 离线登记停线：${e.message}`); process.exit(e.code === "REJECTED" ? 3 : 2); }
    process.exit(0);
  }
  runFlow2S3(process.argv.slice(2)).then((r) => {
    console.log(JSON.stringify(r, null, 1));
  }).catch((e) => {
    console.error(`[flow2-s3] 停线：${e.message}`);
    process.exit(e.code === "REJECTED" ? 3 : 2);
  });
}
