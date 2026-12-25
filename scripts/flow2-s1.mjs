// flow-v2 S1 通知与资料清单段（1.0.0 P2 flow-v2 引入，方案 §4.1"通知与资料清单先行"）
// 与旧 run-s2 的差异在输入依赖而不在文书格式：不要求 programs/已批准方案（J01），用户简短描述可选（J04）；
// 资料需求自通知阶段逐条进唯一主清单（src/materials-registry.mjs），G2 审改通过≠已发送、≠资料已到位
// （通知审改/实际发送/实际收到是三种记录——本段只产发送留痕占位与待到位清单）。
// 形态照 scripts/pi-ctl.mjs 薄接口模式：核心 runFlow2S1(argv, deps) 依赖注入
// deps={openRun,dispatch,answerText,reviewDeliverable,now}，CLI 仅薄封装，selftest 以假 host 零模型驱动。
// 用法：node scripts/flow2-s1.mjs --project-root <项目根> --run-dir <runDir> [--caller pi-main]
//       [--user-note "用户简短描述（可选）"] [--existing-dir <相对目录>（默认 资料，可重复）]
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, rmSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { hostname } from "node:os"; // C07：service 锁上下文存活核验（锁文件须由本进程持有）

import "../src/host.mjs"; // 装配单源迁 src/flow2-deps.mjs（直接符号不再本文件引用；保留模块载入顺序）
import { readLease, assertCanDispatch } from "../src/control.mjs";
import { transitionJob, getJob, listJobs } from "../src/job-ledger.mjs";
import { settleDispatch, withContractRetry, contractError, latestRound } from "../src/completion-contract.mjs"; // 完成契约：共享落账＋换号重派
import { acceptExecWithRecovery } from "./flow2-s3.mjs"; // 既有恢复受理（无执行回执→换号；仅函数互引，无模块级依赖）
import { parseJsonTail } from "../src/trailing-json.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { productionDeps, assertStageDeps } from "../src/flow2-deps.mjs"; // A1：生产依赖工厂＋入口能力核验
import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs"; // A2：G2 绑定实际材料快照（出厂件字节＋上游输入）
import { stageReview } from "../src/stage-review.mjs"; // A3：S1 独立复核＋QA（补齐质量链）
import { recordDispatchTelemetry } from "../src/flow2-telemetry.mjs"; // 第 0 步计量：复用命中入账
import * as reg from "../src/materials-registry.mjs";
import { renderMaterialsXlsx } from "./render-materials-xlsx.mjs";
import { HUMAN_GATE_CODE, formatGateIssues } from "../src/materials-human-view.mjs"; // S1 资料清单人读出口闸（2026-11-28）
import { profileProjectMaterials } from "../src/project-intake-profile.mjs"; // C08：资料画像（方案 §12）
import { autoArchiveScribe } from "../src/scribe-auto.mjs"; // 门禁后归档自动化（2026-11-08） // 1.0.0 P2 补：资料清单 xlsx 唯一派生通道（机读闸 fail-closed）
// 通知书格式权威（2026-11-21 用户裁定：通知书按模板来）：仓根 模板/通知书模板.md（某商场商业物业已签发件口径）。
// S1 只替换模板尖括号要素，不动版式与措辞；签发要素（文号/日期/盖章/组长组员）留占位待人填实。
// agent 读写限项目根内，仓模板须内联；模板无效即停线，不能绕过格式权威改用自由格式。
const NOTICE_TEMPLATE_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "模板", "通知书模板.md");
function loadNoticeTemplate() {
  let template;
  try { template = readFileSync(NOTICE_TEMPLATE_PATH, "utf-8"); }
  catch (error) {
    throw Object.assign(new Error(`通知书模板不可读取（fail-closed）：${NOTICE_TEMPLATE_PATH}（${error.code ?? "读取失败"}：${error.message}）`, { cause: error }), { code: "NOTICE_TEMPLATE" });
  }
  if (!template.trim()) {
    throw Object.assign(new Error(`通知书模板为空或全空白（fail-closed）：${NOTICE_TEMPLATE_PATH}`), { code: "NOTICE_TEMPLATE" });
  }
  return template;
}

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const argsAll = (argv, k) => argv.flatMap((a, i) => (a === `--${k}` ? [argv[i + 1]] : []));
const need = (argv, k) => { const v = arg(argv, k); if (!v) throw new Error(`缺 --${k}`); return v; };

const defaultDeps = () => productionDeps(); // A1：生产装配单源（src/flow2-deps.mjs），整案与单段同一工厂

/** 从 project_brief.md 抽取最小项目事实；缺项明确报缺——不凭文件名猜单位/日期（方案 §4.1 第 1 条） */
export function readMinimalFacts(projectRoot) {
  const brief = join(projectRoot, "project_profile", "project_brief.md");
  if (!existsSync(brief)) return { facts: {}, missing: ["project_profile/project_brief.md"] };
  const lines = readFileSync(brief, "utf-8").split(/\r?\n/);
  const pick = (keys) => {
    for (const line of lines) {
      const hit = keys.find((k) => line.includes(k));
      if (!hit) continue;
      // 标签可含括号及冒号，关键词也可在括号内；须从行首配平，再认标签括号之外的首个冒号。
      // 分隔后的值不再拆分，否则委托方注记会反转收件主体；无分隔时只保留既有明确记载，不把标签注记当事实。
      const kwStart = line.indexOf(hit);
      const start = kwStart + hit.length;
      let colon = -1, depth = 0, keywordDepth = 0;
      for (let i = 0; i < line.length; i++) {
        if (i === kwStart) keywordDepth = depth;
        if (line[i] === "（" || line[i] === "(") depth++;
        else if (line[i] === "）" || line[i] === ")") depth = Math.max(0, depth - 1);
        else if (i >= kwStart && depth === 0 && (line[i] === "：" || line[i] === ":")) { colon = i; break; }
      }
      if (colon < 0 && (keywordDepth > 0 || /^[（(]/.test(line.slice(start).trim()))) continue;
      const body = (colon >= 0 ? line.slice(colon + 1) : line.slice(start)).replace(/^[、\s\-—*]+/, "").trim();
      if (body) return body.replace(/\s+/g, " ");
    }
    return null;
  };
  const facts = {
    被审计单位: pick(["被审计单位", "被审计对象", "审计对象"]),
    审计范围: pick(["审计范围", "审计内容", "专项：", "专项:"]),
    审计期间: pick(["审计期间", "审计时间"]),
  };
  const 项目名称 = pick(["项目名称", "专项：", "专项:"]);
  if (项目名称) facts.项目名称 = 项目名称; // 可选字段：缺省不进 facts（无专项行的旧名片批准绑定不受新增字段影响）
  // 项目名称为可选项（审计发现抬头用，缺省回落项目根名）；不进必备缺失清单，旧名片不因新增字段被拦。
  return { facts, missing: Object.entries(facts).filter(([k, v]) => !v && k !== "项目名称").map(([k]) => k) };
}

/** 已有材料粗盘点：常规资料目录递归列文件，按原件登记（切片挂回是后续解析的事，本段只点件） */
function scanExisting(projectRoot, dirs) {
  const out = [];
  const walk = (abs, rel) => {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const a = join(abs, e.name), r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(a, r);
      else out.push(r);
    }
  };
  for (const d of dirs) {
    const abs = join(projectRoot, d);
    if (existsSync(abs)) walk(abs, d.replaceAll("\\", "/"));
  }
  return out.sort();
}

const SNAPSHOT = "flow2-s1-draft.json"; // 派发答案快照：dispatch done 后先落盘再转 done——崩溃在两者之间时重跑可恢复清单入册
const snapPath = (runDir) => join(runDir, SNAPSHOT);

function writeSendPlaceholder(projectRoot, draft) {
  // 三种记录分开的落点：审改走 D-xx 账，本文件只留"发送待人工执行"的占位，sentAt 恒 null 直到人回填
  const p = join(projectRoot, reg.LEDGER_DIR, "发送留痕.json");
  mkdirSync(join(projectRoot, reg.LEDGER_DIR), { recursive: true });
  writeFileSync(p, JSON.stringify({
    notice: draft?.notice ?? "deliverables/审计通知书.docx",
    materialsList: "deliverables/资料清单.xlsx（人读主表 sheet=资料清单＋机器附录 sheet=机器附录，由资料主清单派生）",
    sentAt: null,
    note: "审改通过不等于已发送：实际发送由人工执行后回填本文件",
  }, null, 2), "utf-8");
}

function writePendingList(projectRoot) {
  // 待到位清单只派生活跃需求；退役项仍在账上留痕，但不能因保留旧状态而在重跑时复活。
  const rec = JSON.parse(readFileSync(join(projectRoot, reg.LEDGER_DIR, reg.LEDGER_FILE), "utf-8"));
  const pending = rec.items.filter((i) => !i.retired && (i.status === "拟索取" || i.status === "已索取"))
    .map((i) => ({ itemId: i.itemId, name: i.name, note: i.note, status: i.status }));
  const p = join(projectRoot, reg.LEDGER_DIR, "待到位.json");
  mkdirSync(join(projectRoot, reg.LEDGER_DIR), { recursive: true });
  writeFileSync(p, JSON.stringify({ version: rec.version, items: pending }, null, 2), "utf-8");
}

function noticePrompt({ projectRoot, facts, userNote, existing }) {
  const tpl = loadNoticeTemplate();
  const lines = [
    `你是审计方案撰写员（plan-writer）。当前为 flow-v2 前半程 S1：审计通知书与资料清单先行。`,
    `此阶段不存在已批准的审计方案或程序清单——你不得假设其存在，也不得引用或编造程序内容；资料清单只按项目事实与已有材料起草。`,
    ``,
    `项目根：${projectRoot}（读写限项目根内）。`,
    ``,
    `已核对的项目事实（主会话已从 project_profile/project_brief.md 读取，直接采信）：`,
    `- 被审计单位：${facts.被审计单位}`,
    `- 审计范围：${facts.审计范围}`,
    `- 审计期间：${facts.审计期间}`,
    userNote
      ? `- 用户简短描述（可选输入，未经核实；与资料冲突时两处来源都保留，不得当已验证事实）：${userNote}`
      : `- 本轮无用户简短描述：从上述事实与已有材料直接起草，不得因此拒绝或拖延。`,
    ``,
    `已有材料粗盘点（原件已在本项目手中，清单中不得重复索取）：`,
    ...(existing.length ? existing.map((e) => `- ${e}`) : [`- （无）`]),
    ``,
    `产出一份人读件（覆盖写；遵循交付物写作规范：说完整、数字带单位与期间、括号从简、只讲审计对象的事——不写执行过程、版本号、门禁编号、内部编号、仓库路径、英文状态词）：`,
    `1. ${join(projectRoot, "deliverables", "审计通知书.docx")}——审计通知书 **Word 版**（用户裁定 2026-11-05：只交付 docx，不交付 md）。` +
      `**严格按下方模板出具：只替换 <尖括号> 要素，不动版式与措辞**（格式权威＝某商场商业物业已签发通知书，2026-11-21 用户裁定）。被审计单位全称/简称、项目名称、审计类型、进场日期、审计期间、范围描述按已核对项目事实填；文号年号与序号、签发日期、项目负责人与审计小组组员名单一律留占位「待人工填实」（人名以用户给定为准，禁止编造）；盖章件才生效，你只做文本不填签发实值。模板全文如下：\n${tpl}` +
      ` 产出方式：先拟中间稿 md，再用 plan_docx.py（仓库根 tools/plan_docx.py）生成 Word（python plan_docx.py <中间稿.md> -o deliverables/审计通知书.docx）；中间稿 md 写完即删、不留在 deliverables/。`,
    `资料清单不写成单独的 markdown 文件——你只在下方 JSON 回执里逐项给出拟请被审计单位配合提供的资料（名称＋类型＋期间/口径＋备注）。**列要素对齐《输出物格式契约》§② 九列**：序号由主会话编、资料名称、类型、期间/口径、到位状态（初建=拟索取）、摘要（到位开卷后补）、已分析（到位后标）、关联程序/疑点（后补）、备注（为什么需要它/用途——并入备注列，不单列"用途说明/期望提供形式"等契约外列）；与已有材料粗盘点重合的条目标"existing":true，缺资料线索的条目标"待确认"。每条 note（索取理由/用途）必填非空，类型与期间凡可得者必填实——人读出口闸机检，不过闸带具体诊断预算内返工。主会话据此登记资料主清单并派生 Excel（对外唯一交付件为 deliverables/资料清单.xlsx：人读主表 sheet=资料清单＋机器附录 sheet=机器附录）。`,
    ``,
    `另：归纳项目名——通读项目事实与已有材料粗盘点后语义归纳，格式「<对象/业务线>专项审计」（如「某软件公司 IT 服务外包专项审计」），≤25 字，拿不准给 null（主会话按事实兜底拼接，禁止编造）。`,
    `完成后回复最后一行 JSON（前面可有说明文字）：`,
    `{"segment":"flow2-s1","项目名":"<语义归纳的项目名或 null>","notice":"deliverables/审计通知书.docx","items":[{"name":"资料名称","类型":"资料类型（合同协议/采购程序/台账记录/人员用工/社保合规/考勤工时/结算付款/发票凭证/资金凭证/财务账簿/制度文件/资质证明/访谈联络/供应商管理/声明承诺/流程说明/立项管理/外部核验 等）","期间":"期间或口径（如 2023-06~2024-09 / 现行有效）","note":"备注（为什么需要它/用途）","existing":false,"retired":false}],"done":true}（retired:true 表示按人审意见删除该条目——主会话据此退役，不再外发；删除理由写进 note）`,
  ];
  return lines.join("\n");
}

/** 受理→派发→契约判定→状态机（先落账再派发；同号同参复用不重复派发）。
 *  诚实未完成保留受阻；机械缺陷有界返工；普通会话失败须明确处置。恢复看链尾，不覆盖原派单。 */
async function dispatchJob(run, runDir, baseSpec, deps, { snapshot } = {}) {
  // 每个逻辑任务各自保留答案；返工不能覆盖或删除首派已完成的快照。
  const snapFile = snapshot ?? (baseSpec.jobId === "flow2-s1:notice-draft" ? snapPath(runDir)
    : join(runDir, "flow2-s1-snaps", `${createHash("sha256").update(baseSpec.jobId).digest("hex")}.json`));
  const accept = (b) => {
    const tail = latestRound(runDir, b.jobId);
    const contractFailed = (tail?.receipts ?? []).some((r) => r.gate === "dispatch" && r.contract && r.violations);
    if (tail?.status === "failed" && !contractFailed && !(tail.receipts ?? []).some((r) => r.gate === "supersede"))
      throw Object.assign(new Error(`任务 ${tail.jobId} 已登记为 failed：${tail.failReason ?? ""}（查明后明确处置）`), { code: "FAILED" });
    return acceptExecWithRecovery(runDir, b);
  };
  const res = await withContractRetry({
    runDir, baseSpec, accept,
    exec: async (spec, { startedAt }) => {
      if (getJob(runDir, spec.jobId)?.status === "done") { recordDispatchTelemetry(runDir, { jobId: spec.jobId, reused: true }); return { ok: true, reused: true, settled: null, text: readFileSync(snapFile, "utf-8"), jobId: spec.jobId, snapshot: snapFile }; } // 复用：清单答案取上次快照（cache-hit 计量）
      const started = transitionJob(runDir, spec.jobId, "running");
      if (!started.ok) throw Object.assign(new Error(started.reason), { code: "REJECTED" });
      const settled = await deps.dispatch(run, spec.agent, spec.input, { requestId: spec.jobId });
      const text = settled.status === "done" ? await deps.answerText(run, settled) : "";
      mkdirSync(dirname(snapFile), { recursive: true });
      if (settled.status === "done") writeFileSync(snapFile, text, "utf-8"); // 先快照后转 done：见 SNAPSHOT 注（违约尝试的快照不留，下一次合格回执覆盖）
      const r = settleDispatch(runDir, spec, { sessionOk: settled.status === "done", text, settled, startedAt, reason: settled.reason });
      if (!r.ok) { if (settled.status === "done") rmSync(snapFile, { force: true }); return r; }
      return { ...r, reused: false, settled, text, snapshot: snapFile };
    },
  });
  if (!res.ok) throw contractError(res);
  return { ...res, snapshot: snapFile };
}

/** C07（方案 §11）：stage service 锁上下文核验——只接受宿主（CLI 入口/整案 runner）持项目锁后传入的锁句柄。
 *  盘证 fail-closed：锁文件须存在且由本进程持有（pid+hostname+token 三对照）。不提供 agent 可用 --skip-lock。 */
export function assertHeldProjectLock(projectRoot, lockContext) {
  const lockPath = join(projectRoot, ".flow2-run.lock"); // 与 src/run-lock.mjs LOCK_NAME 同名（该常量未导出，改名须同步）
  if (!lockContext || typeof lockContext !== "object" || typeof lockContext.lockPath !== "string" || typeof lockContext.release !== "function")
    throw Object.assign(new Error("内部锁上下文缺失或非法：stage service 只接受宿主持锁后传入的锁句柄（不提供 --skip-lock）"), { code: "SERVICE_LOCK_REQUIRED" });
  if (resolve(lockContext.lockPath) !== resolve(lockPath))
    throw Object.assign(new Error(`内部锁上下文指向 ${lockContext.lockPath}，与本项目锁 ${lockPath} 不符`), { code: "SERVICE_LOCK_MISMATCH" });
  let owner;
  try { owner = JSON.parse(readFileSync(lockPath, "utf-8")); }
  catch (e) { throw Object.assign(new Error(`项目锁不可读（fail-closed）：${e.message}`), { code: "SERVICE_LOCK_UNREADABLE" }); }
  if (owner?.pid !== process.pid || owner?.hostname !== hostname() || typeof owner?.token !== "string")
    throw Object.assign(new Error("项目锁不由本进程持有：整案 runner 须先 acquireProjectRunLock 再调 stage service"), { code: "SERVICE_LOCK_NOT_HELD" });
  return true;
}

export async function runFlow2S1(argv, deps = defaultDeps()) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = need(argv, "run-dir");
  const lock = acquireProjectRunLock(projectRoot, { script: "flow2-s1", runDir }); // 项目级单写者：CLI 行为不变，自取锁再调 service
  return runFlow2S1Service(argv, deps, lock);
}

// C07（方案 §11）：阶段内部执行体抽为可复用 service；整案 runner 持同一把项目锁调入，严禁双重 acquire
export async function runFlow2S1Service(argv, deps = defaultDeps(), lockContext) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = need(argv, "run-dir");
  assertHeldProjectLock(projectRoot, lockContext);
  assertStageDeps("S1", deps); // A1：入口核验必需能力（整案/单段同一装配，缺能力在入口报名字）
  const caller = arg(argv, "caller") ?? "pi-main";
  const userNote = arg(argv, "user-note");
  const existingDirs = argsAll(argv, "existing-dir").length ? argsAll(argv, "existing-dir") : ["资料"];
  // 人显式加轮入口（2026-12-08 真实项目实案：3 轮上限后用户裁定改单时点，属人驱动的新一轮而非 agent 死循环）：
  // 缺省 3 不变；--max-rounds 只放宽轮次预算，G2 人工确认/机读闸/完成契约一概不豁免。
  const maxRounds = Number(arg(argv, "max-rounds")) || 3;
  const renderXlsx = deps.renderMaterialsXlsx ?? renderMaterialsXlsx; // selftest 注假零外部依赖；默认真渲染（不一致即 fail-closed）

  const lease = readLease(runDir);
  if (!lease || lease.holder !== caller) throw new Error(`无调度权：先 pi-ctl bind --run-dir ${runDir} --caller ${caller} --flow-version flow-v2`);
  if (lease.identity?.flowVersion !== "flow-v2") {
    throw new Error(`flow2 runner 须 flow-v2 租约（当前 ${lease.identity?.flowVersion ?? "未登记"}）——flow-v1 语义已随旧 runner 退役删除（旧 runner 已随历史清理删除）——请核实租约来源，以 flow-v2 重新 bind`);
  }
  const gate0 = assertCanDispatch(runDir, caller);
  if (!gate0.ok) throw new Error(gate0.reason);

  const facts = readMinimalFacts(projectRoot);
  if (facts.missing.length) {
    throw new Error(`项目事实缺失：${facts.missing.join("、")}（project_profile/project_brief.md 未读到明确记载）——按纪律明确报缺，不凭文件名猜测；补全档案后重跑`);
  }

  reg.init(projectRoot);
  const existing = scanExisting(projectRoot, existingDirs);
  for (const rel of existing) reg.demand(projectRoot, { name: rel, source: "已有登记", status: "已到位" }); // 已有原件直登到位，切片后续挂回

  const prompt = noticePrompt({ projectRoot, facts: facts.facts, userNote, existing });
  const spec = { jobId: "flow2-s1:notice-draft", agent: "plan-writer", action: null, input: prompt, outputClaim: "deliverables/审计通知书.docx" };
  // 用户裁定：外发资料清单不用 md——G2 送审件 = 通知书 md + 资料清单.xlsx（外发清单 sheet，由主清单派生）
  const deliverables = [join("deliverables", "审计通知书.docx"), join("deliverables", "资料清单.xlsx")]; // G2 送审件：通知书 Word 版（2026-11-05 裁定）

/** 项目身份落定（2026-11-04 用户裁定）：项目名 AI 语义归纳（兜底=事实拼接）+ 日期 + 轮次。
 *  轮次台账 project_profile/round.json：每次新任务（新 runDir）自动 +1；同 runDir 续跑沿用本轮（幂等）。
 *  名片行写回 project_brief.md 首行「# 项目名片 · <名>（<日期>·第N轮）」（生长设计种子层的机器闸化）。 */
function resolveProjectIdentity(projectRoot, runDir, { aiName, facts, reused }) {
  const idFile = join(projectRoot, "project_profile", "round.json");
  let cur = { lastRound: 0, history: [] };
  try { if (existsSync(idFile)) cur = { lastRound: 0, history: [], ...JSON.parse(readFileSync(idFile, "utf-8")) }; } catch { /* 坏台账重建，history 从空重计 */ }
  if (reused && cur.current?.runDir === runDir && cur.current?.round) {
    writeBriefIdentity(projectRoot, cur.current); // 幂等补写：上次崩溃在写名片前也能补齐
    return { ...cur.current, reusedIdentity: true };
  }
  const scope = String(facts.审计范围 ?? "").replace(/^专项[：:]\s*/, "").trim();
  const name = (aiName && String(aiName).trim()) || (scope.includes("审计") ? scope : `${scope}专项审计`);
  const now = new Date();
  const date = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10); // 本地日期（p5-f10 实案：UTC 日期比本地慢 8h，名片记错日）
  const rec = { round: (cur.lastRound ?? 0) + 1, runDir, name, date, at: now.toISOString() };
  cur.lastRound = rec.round;
  cur.current = rec;
  cur.history.push(rec);
  writeFileSync(idFile, JSON.stringify(cur, null, 2), "utf-8");
  writeBriefIdentity(projectRoot, rec);
  return { ...rec, reusedIdentity: false };
}

/** 名片行写回：首行「# 项目名片 ·…」锚定替换；无名片行插文首。 */
function writeBriefIdentity(projectRoot, { name, date, round }) {
  const p = join(projectRoot, "project_profile", "project_brief.md");
  if (!existsSync(p)) return;
  const brief = readFileSync(p, "utf-8");
  const line = `# 项目名片 · ${name}（${date}·第${round}轮）`;
  const next = /^# 项目名片.*$/m.test(brief) ? brief.replace(/^# 项目名片.*$/m, line) : `${line}\n\n${brief}`;
  if (next !== brief) writeFileSync(p, next, "utf-8");
}

  const run = await deps.openRun(runDir, { cwd: projectRoot });
  try {
    run.control = { holder: caller, generation: lease.generation };
    // 复用（同号同参）时零派发，清单答案直接取上次快照；新派发时 dispatchJob 先写快照再转 done
    const noticeRes = await dispatchJob(run, runDir, spec, deps);
    const draft = parseJsonTail(noticeRes.text) ?? {};
    const noticeDocx = join(projectRoot, "deliverables", "审计通知书.docx");
    if (!existsSync(noticeDocx) || statSync(noticeDocx).size < 2000) {
      throw new Error("plan-writer 未落盘或文件过小：deliverables/审计通知书.docx（产物缺失已由完成契约判违约并换号重派，仍不合格——按纪律停线查明；若任务已记 done 而产物不合格，用 pi-ctl job-demote --job-id flow2-s1:notice-draft --reason <结论> 降级后重跑）");
    }
    // 项目身份落定（2026-11-04 用户裁定：项目名 AI 语义归纳 + 日期 + 轮次；每次新任务自动新轮次，续跑沿用）：
    const identity = resolveProjectIdentity(projectRoot, runDir, { aiName: draft["项目名"], facts: facts.facts, reused: noticeRes.reused });
    // 清单条目逐条入册：拟索取与已有分开；幂等——重跑同命令不重复登记
    let demanded = 0;
    // 后序返工已经受理，证明首派条目登记已完成；不能再把初稿旧备注/期间拼回人审修订。
    // 仅done不能证明消费完成，尚无后序任务的崩溃恢复仍须执行原登记循环。
    const registeredBeforeRework = noticeRes.reused && listJobs(runDir).some((j) => /^flow2-s1:notice-draft:(?:hrc-r|r)\d+(?:-r\d+)*$/.test(j.jobId));
    for (const item of registeredBeforeRework ? [] : draft.items ?? []) {
      const isExisting = !!item.existing || existing.includes(item.name);
      const r = reg.demand(projectRoot, {
        name: item.name, note: item.note ?? "", form: item.form ?? "",
        类型: item.类型 ?? "", 期间: item.期间 ?? "",
        source: isExisting ? "已有登记" : "拟索取",
        ...(isExisting ? { status: "已到位" } : {}),
      });
      if (r.ok && !r.reused) demanded++;
    }
    if (!registeredBeforeRework) writeSendPlaceholder(projectRoot, draft);
    writePendingList(projectRoot);
    // S1 资料清单人读出口闸（2026-11-28 用户裁定，闸序路径 B 扩面批准）：不过闸＝业务闸——
    // 具体诊断＋预算内重派（≤2 轮，只改被点项），不合格件出不了厂；预算用尽仍不过 → 停线交人工。
    try {
      await renderXlsx(projectRoot); // 1.0.0 P2 补：给人的资料清单 Excel 随主清单状态重派生
    } catch (e) {
      if (e.code !== HUMAN_GATE_CODE) throw e; // 机读漂移/渲染故障照旧停线，不走业务闸
      let last = e;
      for (let k = 1; k <= 2 && last; k++) {
        const fixSpec = {
          jobId: `flow2-s1:notice-draft:hrc-r${k}`, agent: "plan-writer", action: null,
          input: `${prompt}\n【资料清单人读出口闸·返工 r${k}/2】下列各条未过闸。只改被点项（补备注/类型/期间，用业务语言；未点项一律保持原样），完成后同样以最后一行 JSON 回执给出全量 items：\n${formatGateIssues(last.issues)}`,
          outputClaim: "deliverables/审计通知书.docx",
        };
        const fixed = await dispatchJob(run, runDir, fixSpec, deps);
        const redraft = parseJsonTail(fixed.text) ?? {};
        for (const item of redraft.items ?? []) {
          const isExisting = !!item.existing || existing.includes(item.name);
          reg.demand(projectRoot, {
            name: item.name, note: item.note ?? "", form: item.form ?? "",
            类型: item.类型 ?? "", 期间: item.期间 ?? "",
            source: isExisting ? "已有登记" : "拟索取",
            ...(isExisting ? { status: "已到位" } : {}),
            replaceNote: true, // 人读闸返工同 G2 返工：修正后完整表述替换（2026-12-08）
          });
        }
        writeSendPlaceholder(projectRoot, redraft);
        writePendingList(projectRoot);
        try { await renderXlsx(projectRoot); last = null; }
        catch (e2) { if (e2.code !== HUMAN_GATE_CODE) throw e2; last = e2; }
      }
      if (last) {
        throw Object.assign(
          new Error(`资料清单人读出口闸 2 轮返工仍未过（fail-closed 停线交人工，不合格件不出厂）：\n${formatGateIssues(last.issues)}`),
          { code: HUMAN_GATE_CODE, issues: last.issues },
        );
      }
    }
    if (!existsSync(join(projectRoot, "deliverables", "资料清单.xlsx"))) {
      throw new Error("资料清单.xlsx 渲染后缺失（外发交付件 fail-closed 停线）");
    }

    // C08（方案 §12）资料画像钩子：已有材料落画像——四态分清、原件 hash+解析器版本断点键、
    // 项目名片权威源（project_brief.md）随画像落账；只增不改，画像不全只挂账不拦线（拦截归各段闸）。
    const intake = await profileProjectMaterials({
      projectRoot,
      materialIndex: existing.map((rel) => ({ name: String(rel).split(/[\\/]/).pop(), path: rel, type: "已有登记" })),
    });
    // C04-OI-6 读侧登记（清单归 C08 资料侧）：合法读取面=项目根+已登记资料目录；消费侧 host openRun
    // extraReadRoots 形参不在本任务文件边界内，接线归后续（open-items 登记，不落默认放行）。
    intake.readRoots = [projectRoot, ...existingDirs.map((d) => resolve(join(projectRoot, d)))];
    writeFileSync(join(projectRoot, "project_profile", "intake-profile.json"), JSON.stringify(intake, null, 2), "utf-8");
    // A2：G2 绑定实际材料快照——批准对象＝出厂件字节（通知书 docx＋资料清单 xlsx）＋上游输入
    // （项目事实/用户描述/已有材料盘点）；返工换版后重捕，旧批次的确认不命中新字节（E05 同口径）。
    const g2Inputs = () => ({ facts: facts.facts, userNote: userNote ?? null, existing });
    let g2Snapshot = await captureArtifactSnapshot({ projectRoot, files: deliverables, sourceRevision: "G2", inputBindings: g2Inputs() });
    // A3：S1 独立复核＋QA（补质量链，G2 人审前）——核身份/期间/引用；不重做尚未发生的核查
    // （事实核查归 S3、方案内容归 S2 复核链）。verifier 与 QA 可独立检查并行；缺一独立回执即不放行。
    // R7：S1 独立复核＋QA 统一验收函数——首次成稿与 G2 审改返工后都调用（同一完整验收链）。
    const runS1Review = async () => {
      const s1Coverage = [{ object: "审计通知书+资料清单", snapshotHash: g2Snapshot.snapshotHash, files: deliverables.map((d) => String(d).replaceAll("\\", "/")) }];
      const s1Review = await stageReview({
        run, runDir, deps, dispatchJob, stage: "S1", objectId: "s1:notice-materials", owner: "plan-writer",
        verifyPrompt: [
          `你是 verifier。当前为 flow-v2 S1：审计通知书+资料清单独立复核（不把作者自检当独立复核）。`,
          `复核对象（当前保存件）：deliverables/审计通知书.docx、deliverables/资料清单.xlsx；项目事实以 project_profile/project_brief.md 为准。`,
          `检查范围（S1 具体化，只核身份/期间/引用，不重做尚未发生的核查）：`,
          `1. 身份——通知书与清单所载被审计单位/项目名称与项目事实逐字一致，不张冠李戴；`,
          `2. 期间——通知书载明审计期间与项目事实一致，日期占位（待人工填实）不冒充已定日期；`,
          `3. 引用——清单拟索取条目与已有材料盘点不矛盾（已到位不重复索取），条目索取理由非空。`,
          `不复核：事实核查结论（本段尚无核查）、方案与程序内容（归 S2 复核链）。`,
          `验收对象版本：${JSON.stringify(s1Coverage)}`,
          `必须读取当前保存件逐项核对，原样回显 coverage；缺对象/版本失配不能通过。回复最后一行 JSON：`,
          `{"checks":[{"checkId":"V-01","level":"P0","text":"…"}],"coverage":${JSON.stringify(s1Coverage)},"done":true}（无 fail 给 checks 空数组，仍须完整 coverage 和 done）`,
        ].join("\n"),
        qaPrompt: [
          `你是 qa-gatekeeper。当前为 flow-v2 S1：通知书+资料清单完整性机器检查。`,
          `检查：两出厂件实际在盘非空；资料清单条目与主清单登记一致（无缺漏/无多挂）；通知书签发要素（文号/日期/组长组员）留占位待人填实，不冒充已签发；清单人读件无机器词。`,
          `验收对象版本：${JSON.stringify(s1Coverage)}`,
          `须原样回显 coverage；不引用作者自检或 verifier 结论代验。`,
          `回复最后一行 JSON：{"fail_items":[{"id":1,"level":"P1","text":"…"}],"coverage":${JSON.stringify(s1Coverage)},"done":true}（无 fail 给 fail_items 空数组，仍须完整 coverage 和 done）`,
        ].join("\n"),
        coverage: s1Coverage,
      });
      if (!s1Review.green) {
        throw Object.assign(new Error(`S1 独立复核/QA 未通过（缺回执或阻断缺陷未决，不放行进 G2）：verifier=${s1Review.vValid.ok ? "有效" : s1Review.vValid.reason}｜qa=${s1Review.qValid.ok ? "有效" : s1Review.qValid.reason}｜阻断 ${s1Review.blocking.join("、") || "无"}——缺陷已登记 defect-registry（stage S1），修复后重跑同命令`), { code: "GATE" });
      }
    };
    await runS1Review();
    // G2 审改回路：flow-v2 strict——反馈箱无意见≠通过，须人工通道确认（review.mjs 自会打指引）
    const review = await deps.reviewDeliverable(run, {
      stage: "S1", g: "G2", label: "审计通知书+资料清单（G2）",
      deliverables, maxRounds,
      artifactSnapshot: () => g2Snapshot,
      currentInputBindings: g2Inputs,
      revise: async (feedback, n) => {
        const rs = await dispatchJob(run, runDir, {
          jobId: `flow2-s1:notice-draft:r${n}`, agent: "plan-writer", action: null,
          input: `${prompt}\n【G2 返工 r${n}·人审意见】（逐条对照处理；只改被点项，其余保持原样）：\n${feedback}\n【交付口径提醒】通知书最终交付件仍为 deliverables/审计通知书.docx——改完务必重新生成 docx 落盘（中间稿 md 写完即删的纪律不变）。`,
          outputClaim: "deliverables/审计通知书.docx",
        }, deps);
        const redraft = parseJsonTail(rs.text) ?? {};
        for (const item of redraft.items ?? []) {
          // retired:true＝按人审意见删除（2026-12-08 真实项目实案：等保/声明项无制度依据或属通用默认）——
          // 按 name 找现役条目退役；找不到同名现役项则跳过（agent 可能给了已退役项的名字，幂等无害）。
          if (item.retired) {
            const hit = reg.list(projectRoot).find((i) => i.name === item.name);
            if (hit) reg.retire(projectRoot, hit.itemId, { reason: item.note || "人审意见删除" });
            continue;
          }
          const isExisting = !!item.existing || existing.includes(item.name);
          reg.demand(projectRoot, {
            name: item.name, note: item.note ?? "", form: item.form ?? "",
            类型: item.类型 ?? "", 期间: item.期间 ?? "",
            source: isExisting ? "已有登记" : "拟索取",
            ...(isExisting ? { status: "已到位" } : {}),
            replaceNote: true, // G2 返工：意见的 note 是修正后完整表述，替换而非拼接（2026-12-08 实案）
          });
        }
        // 返工产物核验与首派同口径：只认 docx（2026-11-05 裁定只交 docx、中间稿 md 写完即删——
        // 此前误查 md，lane 遵旨删稿后此处必然停线；三路核对 2026-11-18 坐实）
        if (!existsSync(noticeDocx) || statSync(noticeDocx).size < 2000) {
          throw new Error(`G2 返工 r${n} 后 审计通知书.docx 缺失或过小（lane 是否重出 docx？）`);
        }
        writeSendPlaceholder(projectRoot, redraft);
        writePendingList(projectRoot);
        await renderXlsx(projectRoot); // 返工后条目面可能变化，xlsx 随主清单重派生
        if (!existsSync(join(projectRoot, "deliverables", "资料清单.xlsx"))) {
          throw new Error(`G2 返工 r${n} 后 资料清单.xlsx 渲染缺失`);
        }
        g2Snapshot = await captureArtifactSnapshot({ projectRoot, files: deliverables, sourceRevision: "G2", inputBindings: g2Inputs() }); // A2：返工换版重捕快照
        await runS1Review(); // R7：返工后重新执行段级双复核（首次/返工同一验收链）
      },
    });
    // 门禁后归档自动化：G2 确认通过即自动派 scribe 归档（不再靠父会话记得派）
    if (review?.approved) {
      await autoArchiveScribe(run, runDir, projectRoot, deps, { stage: "S1", decision: review.decision, submit: (spec) => dispatchJob(run, runDir, spec, deps) });
    }
    return { ok: true, demanded, existing: existing.length, identity, review };
  } finally {
    await run.close?.();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFlow2S1(process.argv.slice(2)).then((r) => {
    if (r.review?.awaitingClearance) { console.log("停线等人工确认（exit 0）：人工通道确认后重跑同命令续跑"); process.exit(0); }
    if (r.review?.awaiting) { console.log("停线等反馈（exit 0）：写入 反馈/S1.md 后重跑同命令续跑"); process.exit(0); }
    console.log(JSON.stringify({ ok: r.ok, demanded: r.demanded, existing: r.existing, g2: r.review?.decision ?? null, clearedBy: r.review?.clearedBy ?? null }, null, 1));
  }).catch((e) => {
    console.error(`[flow2-s1] 停线：${e.message}`);
    process.exit(e.code === "REJECTED" ? 3 : 2);
  });
}
