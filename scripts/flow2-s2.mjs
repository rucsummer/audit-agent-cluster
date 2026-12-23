// flow-v2 S2 分析与方案段（1.0.0 重构 2026-11-05 用户裁定：定程序拆分 + Word/Excel 出厂 + 机扫闸修复）
// 流水线：实读链（轻量模型直调 8 路并发，终版方案 §5）→ AI 分域研判（plan-writer，审计范围显式链条时跳过）→ 分域分析+程序候选
// （并发，business-analyst）→ 统稿拆两段（P1-a O1，2026-11-28）：programs 骨架串行（合并/去重/编号/依赖＝全局操作）
// → 逐程序并行拆执行单元（SoT：每写手只喂本程序证据切片＋基准纪律，独立块储，runner 多储 compose 定稿 units.json）
// → 双路并行投影（方案.md=plan-writer ∥ 附表＝T1–T12 单会话＋T13 逐程序并行＋T14/T15 机械投影，runner 拼接，P1-a O2）
// → 渲染出厂（方案=Word·历史项目版式，附表=Excel；md 落 runDir/中间稿 作渲染源稿，不进交付目录）→ 对齐闸 → 人读机扫闸 → G1。
// 拆分理由（用户裁定）：先根据资料做分析、再由分析结果做审计程序；三件套的同版性由 programs.json
// 单一事实源 + 对齐闸保证，不再靠"一个会话写全部"。
// 同版验收口径不变：方案+附表+programs.json 同版提交 G1；programs.json 返工期冻结（keepPrograms）。
// 形态照 pi-ctl 薄接口模式：核心 runFlow2S2(argv, deps) 依赖注入，selftest 以假 host 零模型驱动。
// 用法：node scripts/flow2-s2.mjs --project-root <项目根> --run-dir <runDir> [--caller pi-main]
//       [--user-note "…"] [--prior-year "名称|主体期间限制"（可重复，可选）] [--current-plan <路径>]
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, readdirSync, openSync, writeSync, fsyncSync, closeSync, renameSync } from "node:fs";
import { join, basename, resolve, dirname } from "node:path";
import { loadAgentsForRun } from "../src/agents.mjs";
import { makeRunPathPolicy } from "../src/final-path-policy.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { productionDeps, assertStageDeps } from "../src/flow2-deps.mjs"; // A1：生产依赖工厂＋入口能力核验
import { stageReview } from "../src/stage-review.mjs"; // A3：S2 独立复核＋QA（补齐质量链）
import { recordDispatchTelemetry } from "../src/flow2-telemetry.mjs"; // 第 0 步计量：复用命中入账
import { readLease, assertCanDispatch } from "../src/control.mjs";
import { submitJob, transitionJob, listJobs, getJob, resultOf } from "../src/job-ledger.mjs";
import { rulesBundleStamp } from "../src/rules-bundle.mjs";
import { acceptExecWithRecovery, resolveAgent } from "./flow2-s3.mjs"; // S3 exec 同款恢复受理；角色解析同 S3 口径
import { settleDispatch, withContractRetry, contractError, COMPLETION_CRITERIA_LINES } from "../src/completion-contract.mjs"; // 完成契约：共享落账＋换号重派预算＋判据数据（P1-c brief inline）
import { parseJsonTail } from "../src/trailing-json.mjs";
import { verifyReadRegistration } from "../src/read-registration.mjs"; // C6：markRead/markAnalyzed 前验回执 done/摘要/解析产物指针
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { assertHeldProjectLock } from "./flow2-s1.mjs"; // C07：stage service 锁上下文核验（与 S1 同闸）
import { checkpointCleared, snapshotMatterTag } from "../src/review.mjs";
import * as reg from "../src/materials-registry.mjs";
import { checkPolicyApplicability } from "../src/policy-applicability.mjs"; // C08：制度适用性状态机（方案 §12）
import { runPool } from "../src/scheduler.mjs";
import { summarizeMaterial, corpusFingerprint, resolveMaterialFiles, validateSummary, SUMMARY_PROMPT_VERSION, SUMMARY_SAMPLING, LIGHT_SUMMARY_MODEL } from "../src/light-summary.mjs"; // 实读链轻量摘要执行器＋A4/R6 身份指纹件
/** R6：实读结果快照按任务身份（jobId 含内容指纹）命名——导出供夹具/复核同源；旧版本快照留盘不覆盖。 */
export const readSnapshotPath = (runDir, jobId) => join(runDir, "flow2-s2-reads", `${String(jobId).replace(/[^\w.-]+/g, "_")}.json`);
import { TOOLS_DIR, REPO1, toolsDirStamp, POLICY_KB_DIR } from "../src/discipline-gates.mjs"; // S2-hrc 机扫 + AI 分域研判知识库路径单源
import { spawnPyCapture } from "../src/py-spawn.mjs";
import { renderMaterialsXlsx } from "./render-materials-xlsx.mjs"; // 资料清单 xlsx 唯一派生通道（机读闸 fail-closed）
import { autoArchiveScribe } from "../src/scribe-auto.mjs"; // 门禁后归档自动化（2026-11-08）
import { readMinimalFacts } from "./flow2-s1.mjs"; // 与 S1 同口径：最小事实只读 project_brief 明确记载
import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs"; // C01：出厂件+上游输入绑定进人审批准
import { inflateRawSync } from "node:zlib"; // C01：Office 机检真实读取 docx/xlsx（zip 部件）
import { unitAnswerFirstMisses, unitBenchmarkMisses, proposalAnswerFirstMisses, unitGateCriteriaLines } from "../src/benchmark-gate.mjs"; // gold 基准闸 S2 侧（2026-11-25）：答案前置禁令＋OS-07 折算口径合同÷22 优先；判据数据供 brief inline（P1-c）
import { assembleWriterBrief, stopLines, inlineRulesFor, extractDenominatorFacts, isConversionText, denominatorFactLines } from "../src/writer-brief.mjs"; // P1-c lossless brief：写手派单装配（闸判据作为数据＋规则 inline＋stop/blocked）
import { partitionDensePrograms, runT13LeafPool, DENSE_UNIT_THRESHOLD } from "../src/t13-leaf-decompose.mjs"; // 叶子写手动态拆合（feat/t13-leaf-decompose）：超密程序 map-reduce，出口契约不变

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const argsAll = (argv, k) => argv.flatMap((a, i) => (a === `--${k}` ? [argv[i + 1]] : []));
const need = (argv, k) => { const v = arg(argv, k); if (!v) throw new Error(`缺 --${k}`); return v; };

const HERE = fileURLToPath(new URL(".", import.meta.url));
const DEFAULT_RULES_DIR = join(HERE, "..", "规则层"); // P1-c：规则 inline 的项目规则层（仓约定目录名，非项目特化；换项目换册内容）
const JSON_ARTIFACT_TOOL = join(HERE, "..", "tools", "json-artifact.mjs"); // C7：大 JSON 分块 append＋原子 compose（截断根因）

const defaultDeps = () => ({ ...productionDeps(), lightSummary: summarizeMaterial }); // A1：生产装配单源（src/flow2-deps.mjs），整案与单段同一工厂

// ── 产物路径（rel 以 projectRoot 为基；Word/Excel 是出厂件进 deliverables/，md 是中间稿）──
// 用户裁定 2026-11-25：md 一律是中间稿/工作件，不进 deliverables/（交付目录只出 Word/Excel，s1 通知书只交 docx 为先例）。
// 方案/附表 md 落 runDir 中间稿（渲染源稿）；runDir 未必在项目根内，中间稿一律走绝对路径，不进项目根相对清单。
const MID_DIR = "中间稿";
const PLAN_MD_NAME = "审计方案.md";
const APP_MD_NAME = "附表.md";
const planDraftAbs = (runDir) => join(runDir, MID_DIR, PLAN_MD_NAME);
const appDraftAbs = (runDir) => join(runDir, MID_DIR, APP_MD_NAME);
const PLAN_DOCX_REL = join("deliverables", "审计方案.docx");
const APP_XLSX_REL = join("deliverables", "方案附表.xlsx");
const PROC_XLSX_REL = join("deliverables", "审计程序明细.xlsx"); // 人读版程序明细（2026-11-12 用户裁定新增交付物）
const PROGRAMS_REL = join("deliverables", "programs.json");
const UNITS_REL = join("deliverables", "units.json"); // 执行单元清单：程序明细 xlsx 的第二事实源（C01 纳入机读闸）
// ── P1-a 写作并行（O1/O2）路径与并发口径 ──
// 单元独立文件（P1-c 简化）：每写手原子写一个独立 JSON 文件（json_write 工具 tmp→rename），无共享 append 竞态、
// 无多储 compose 脚手架；文件名带输入指纹后缀——输入变更＝新链新文件（resume 安全）；Pnn 前缀保程序序（runner 按 programs 序读文件定稿）。
const MERGE_CHUNKS_REL = join("analysis", "s2-merge-chunks");
const unitsBatchFileRel = (idx, hash) => join(MERGE_CHUNKS_REL, "units", `b${String(idx).padStart(2, "0")}-${hash}.json`);
const unitsFixBatchFileRel = (idx, hash) => join(MERGE_CHUNKS_REL, "units-fix", `b${String(idx).padStart(2, "0")}-${hash}.json`);
const APP_BASE_NAME = "附表-base.md"; // O2：T1–T12 基底（单会话），拼接件 附表.md 的部件
const T13_DIR_NAME = "附表-T13"; // O2：逐程序节文件目录（runDir/中间稿/附表-T13/Pnn.md）
const appBaseAbs = (runDir) => join(runDir, MID_DIR, APP_BASE_NAME);
const t13SectionAbs = (runDir, pid) => join(runDir, MID_DIR, T13_DIR_NAME, `${pid}.md`);
// ── O3 章节并行（方案第三章 STORM＋附表基底独立表拆分，2026-11-30）路径与预算 ──
// 方案：骨架单会话（全章＋第三章引言/收口，方面小节留唯一标记位）→ 逐方面并行写节 → 纯代码拼接 → 独立抛光去重。
const PLAN_SKELETON_NAME = "方案-骨架.md";
const PLAN_SECTION_DIR_NAME = "方案-第三章";
export const PLAN_ASPECT_MARKER = "<!-- O3-ASPECT-SECTIONS（runner 拼接位，拼接时移除） -->";
const planSkeletonAbs = (runDir) => join(runDir, MID_DIR, PLAN_SKELETON_NAME);
const planSectionAbs = (runDir, idx) => join(runDir, MID_DIR, PLAN_SECTION_DIR_NAME, `a${String(idx).padStart(2, "0")}.md`);
const PLAN_SECTION_MAX_CHARS = 2200; // 方面节正文上限（真实 dh-postmerge 方面节 median≈1000/max1149，2200≈1.9×max 保实质、cap 散文膨胀）
const PLAN_SECTION_MAX_LINES = 30; // 方面节非空行上限（真实 max13，30≈2.3×；粗写方向禁逐条明细膨胀）
// 附表基底：6 路部件（agg 跨域聚合全量视野 ∥ data/cov/matrix7/matrix8/policy 独立表 write-only），纯代码按 T 号闭合拼接。
export const APP_BASE_GROUPS = [
  { key: "agg", tables: [9, 11], agent: "audit-scientist", fullView: true }, // T9 金额汇总/T11 方法取舍＝跨域聚合，须全量视野，串行
  { key: "data", tables: [2, 3, 4, 5, 6], agent: "section-writer" }, // T2–T6 关键数据照录
  { key: "cov", tables: [1, 10], agent: "section-writer" }, // T1 资料覆盖/T10 缺口映射
  // matrix 拆 T7/T8 两件（2026-12-01 集成修）：T7 风险×35程序＋T8 程序×8域合件 write 参数超 qwen-max
  // 输出上限（51200 token，thinking:high＋25K字符 args 实测 stopReason=length 截断，r1–r4 四连败）；
  // 单表各一件减半参数体量。T1—T12 闭合闸不变（每表恰一次），仅部件粒度细化。
  { key: "matrix7", tables: [7], agent: "section-writer" }, // T7 风险×程序
  { key: "matrix8", tables: [8], agent: "section-writer" }, // T8 程序×域覆盖矩阵
  { key: "policy", tables: [12], agent: "section-writer" }, // T12 制度依据检索留痕
];
const appBasePartAbs = (runDir, key) => join(runDir, MID_DIR, `附表-base-${key}.md`);
// 会话并发甜点 4（超 429 排队反更慢，实测结论）。
// 单元展开段独占 4 路；投影段 plan(1)＋base(1)＋T13 池(4) 共享 4 槽信号量，峰值会话恰 4。
const WRITE_CONCURRENCY = 4;
// P1-c 最终规格（用户批准）：批量粒度（8–11 写手减 per-session 摊薄）＋长度/格式预算治膨胀＋保审计实质＋方向性单元。
const UNIT_WRITER_BATCH = 4; // 每写手程序数（批）；33 程序→9 写手，落在复核建议 8–11 写手区间
const UNIT_MAX_CHARS = 900; // 每单元全部文字字段合计上限（真实旧件 median≈311/max≈626；留富质量余量、cap 8× bloat）
const T13_SECTION_MAX_CHARS = 1800; // T13 每节正文上限（真实旧件≈766/节；清洁实测富实质中位1270/max1618，1800≈2.35×旧保实质、cap 24× 散文膨胀12398）
const T13_MAX_LINES = 40; // T13 每节非空行上限（格式闸：每项一行/小 pipe 表，禁 70 行散文叙事漂移）
export const LENGTH_BUDGET_CRITERIA_LINES = [
  `长度/格式预算闸（治膨胀保实质，机器扫描，超出退件）：每单元全部文字字段（单元任务＋单元内容＋验收口径＋输入素材＋产物）合计 ≤${UNIT_MAX_CHARS} 字符；T13 每节正文 ≤${T13_SECTION_MAX_CHARS} 字符、非空行 ≤${T13_MAX_LINES} 行、每要素一行（或一张小 pipe 表），禁散文叙事膨胀。`,
  `保实质（预算只治冗长，不砍审计价值）：编号辨析／误认风险／依赖推理／三方核验／详细验收等实质关注点必须保留；削的是过度规定的机械脚本与重复修饰，不是审计判断。`,
  `方向性单元：单元任务写「目标＋风险方向」（方向性 guidance，不写死六步机械脚本）；单元内容写核查关注点与实质；单元任务与单元内容不得逐字重复；验收口径写结构/覆盖契约（管「齐」不管「对」，不预填结果数值）。`,
];
/** 程序分批（保序）：每批 ≤size 条程序；size≤0 视为全量一批。返回 [{idx, programs}]。 */
export function batchPrograms(programs, size = UNIT_WRITER_BATCH) {
  const list = Array.isArray(programs) ? programs : [];
  const n = size > 0 ? size : list.length || 1;
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push({ idx: out.length, programs: list.slice(i, i + n) });
  return out;
}
/** 单元长度/重复预算闸：文字字段合计超 UNIT_MAX_CHARS、或单元任务==单元内容逐字重复 → 缺项（归程序，定向回修）。 */
export function s2UnitLengthGate(units = []) {
  const misses = [];
  for (const u of units ?? []) {
    const len = ["单元任务", "单元内容", "验收口径", "输入素材", "产物"].reduce((s, k) => s + String(u?.[k] ?? "").length, 0);
    if (len > UNIT_MAX_CHARS) misses.push(`${u?.unitId ?? "?"}：单元文字 ${len} 字超长度预算 ${UNIT_MAX_CHARS}（过度生成）——精简措辞保实质，验收口径只写结构/覆盖契约`);
    const task = String(u?.单元任务 ?? "").trim();
    if (task && task === String(u?.单元内容 ?? "").trim()) misses.push(`${u?.unitId ?? "?"}：单元任务与单元内容逐字重复——单元任务写目标＋风险方向，单元内容写核查关注点，两者分工不重复`);
  }
  return misses;
}
/** T13 节格式闸：非空行超 T13_MAX_LINES → 缺项（散文叙事漂移；每项一行/小 pipe 表）。 */
export function s2T13FormatGate(text) {
  const lines = String(text ?? "").split(/\r?\n/).filter((l) => l.trim()).length;
  return lines > T13_MAX_LINES ? `T13 节非空行 ${lines} 超格式预算 ${T13_MAX_LINES}（散文叙事膨胀）——回归每项一行/小 pipe 表` : null;
}
/** T13 单节受理闸 misses（非抛出版，与 j.gate 同判据）：供拼接前复查＋定向回修共用。
 *  2026-12-01 集成修：原 j.gate 仅在 TPVo 抛错停线、无回修环（基底/方面节均有定向回修），
 *  早停于基底闸的 run 续跑清障后首次跑到 T13 长度闸即硬停（P04 等 6 节超 1800 实证）。
 *  抽出 misses 收集器，TPVo 改「收集→定向回修 1 轮→复查仍缺停线」镜像基底回修，闸判据不减。 */
export function t13SectionMisses(p, abs) {
  const misses = [];
  if (!existsSync(abs)) { misses.push(`${p.id} 节未落盘（${abs}）`); return misses; }
  const text = readFileSync(abs, "utf-8");
  const nameRe = String(p.事项名称).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = text.split(/\r?\n/).find((l) => l.trim());
  if (!new RegExp(`^###\\s+${p.id}\\s+${nameRe}\\s*$`).test(head ?? "")) misses.push(`${p.id} 节头与 programs.json 不一致（须首行「### ${p.id} ${p.事项名称}」）`);
  if (!text.includes("核查思路") || !text.includes("验收口径")) misses.push(`${p.id} 节缺「核查思路」/「验收口径」要素（对齐闸逐节机检同口径）`);
  if (text.length > T13_SECTION_MAX_CHARS) misses.push(`${p.id} 节正文 ${text.length} 字超长度预算 ${T13_SECTION_MAX_CHARS}（过度生成）——每要素一行，精简措辞`);
  const fmt = s2T13FormatGate(text);
  if (fmt) misses.push(`${p.id} ${fmt}`);
  return misses;
}
const DOM_DIR_REL = join("analysis", "s2-domains");
const DOMAIN_PLAN_REL = join("analysis", "s2-domain-plan.json"); // AI 分域研判产物（域划分唯一 AI 事实源，随方案 G1 审）
const GAP_REL = join("analysis", "资料缺口清单.md"); // 缺口建议稿（元数据级，判定归 G1 人审，终版方案 §8）；沟通件 md 落 analysis/，不进 deliverables/（2026-11-25 裁定）
const GAP_DEMAND_SOURCE = "S2缺口建议（G1确认）"; // 确认后落账的登记来源；本段输入指纹排除自产登记（resume 不双费）
const LEDGER_REL = join(reg.LEDGER_DIR, reg.LEDGER_FILE); // 资料主清单：投影/返工窗口写保护对象（缺口判定归人审）

// ── 基准纪律（gold 闸·2026-11-25）：分域候选与统稿单元共用同一措辞；机读判据在 src/benchmark-gate.mjs ──
// 为什么纪律要写进派单、不只靠机读闸兜：闸只能退件，退件代价是一整轮重派；写在派单里第一次就写对的
// 概率高得多。M-01 实案的三重降维（验收口径预填答案／折算基准被偷换成台账自载天数／同程序内两单元
// 口径互相矛盾）全部发生在"没人告诉写手这三条不许"的前提下，一路放行到底稿。
const BENCH_DISCIPLINE_LINES = [
  `**答案前置禁令**：验收标准＝判断风险成立＋基准正确，不是复现上游写死的数字。验收口径／预期证据里禁止预填结果数值——偏离行数、不符条数、净差月数、金额合计、占比一律不许写（「21 条偏离行」「净 +0.67 月」「多计 150,000.00 元」「占结算总额 5.00%」都是答案）。只许写「须产出什么、须满足什么结构／覆盖／对账要求」，例如「全量 150 条须逐条有重算值与差值」「不符行须逐条追溯到结算单」「两套口径分列不合并」。输入侧事实可以写：总体规模（全量 150 条）、覆盖率要求（150/150 条有值）、阈值（差异率＞5%）、基准本身（每月 22 天）。把数值写进验收标准，等于把执行者的合格标准从「判断这个风险成不成立」偷换成「复现上游已经写下的数字」——机器闸会拦。`,
  `**基准权威性**：任何「差异／多计／少计／偏离／不符」的判断，基准必须出自合同／招标文件／投标文件／制度／法规一类约定或外部强制来源，并写明条款号与原文摘录；被审计单位单方记录（台账／自报表／自制汇总表／系统导出件）是被审对象不是基准，拿它当尺子＝自证清白（结算照抄台账时，以台账为基准的比对结构上必然零差异）。约定文件未在卷的写成资料缺口去索取，不得先用台账口径出数、事后再补手续。`,
  `**折算口径（规则层 OS-07，合同约定分母为最高优先级）**：涉人月／人天／服务月数／每天费用标准折算的，折算基数取值优先级＝合同明确约定（如按 22 天／月）＞自然日 30＞计薪天数 21.75＞默认 30。合同／招标文件约定的分母不得降为「备选／参照」口径，不得以台账自载「应出勤天数」替代；折算基数是合同条款事项，只给制度出处不足以支撑分母。引用 rule_id 的单元，分母／阈值／口径三要素须与规则层一致，确有偏离的必须在该单元内写明偏离理由；同一程序内各单元的折算分母必须统一，不许一个单元用约定天数、另一个用台账自载天数。`,
];
// ── 方案阶段轻量化（终版方案 §2③）：关键资料聚焦＋风险→证据深度映射，方案三提示词共用措辞 ──
const KEY_MATERIAL_LINE = `关键资料聚焦（方案阶段求"了解以评估风险"，不求通读）：研判风险依靠关键资料（招标文件／合同／台账结构／制度）的定位摘要与关键内容——实读链已建复用缓存，直接消费；其余资料知道主清单元数据概览（有什么／期间／缺什么）即可研判风险，不必等全部资料细读。细读与补证下放执行阶段，由执行 agent JIT 自主决定。`;
const EVIDENCE_DEPTH_LINE = `风险→证据深度映射（ISA 315 固有风险谱系思路）：每条风险／程序标明所需证据深度——固有风险越高（复杂交易、管理层判断、舞弊迹象、关联方交易），需要的证据越深越直接（如「深：追溯到原始凭证／外部独立来源／全量重算」）；风险较低可用明细级核对或概览级一致（「中：台账明细级核对」「浅：概览与结构一致性」）。只写方向性深度要求，不写死读取步骤——读多深、读哪些件由执行 agent JIT 据现场判断。`;
// ── 风险权重（2026-11-27 用户裁定）：重要性由审计类型＋背景＋方法论＋KB 知识判（主导），资料只定可行性 ──
// 为什么写进派单：活体实案把“资料齐全”误当“风险重要”，边缘合规因资料齐被单独立成大域。
// 纪律必须通用：不预设任何具体审计类型的核心/边缘风险，换类型由 AI 据类型知识重判。
const RISK_WEIGHT_LINE = `风险权重研判（通用纪律，不预设任何具体风险清单）：先据审计类型＋项目背景＋审计方法论＋知识库行业知识，研判本项目哪些风险是核心风险、哪些只是辅助合规——这一步占主导（约七成）；资料降为可行性输入（约三成）：只用来判断某项风险有无证据可查、证据在哪，不决定风险权重。资料齐全≠风险重要，资料存在不决定风险权重；资料齐但风险边缘的事项归辅助核查项，不单独成大域、不立重点程序。核心/辅助由你据审计类型知识判断——同一事项换一种审计类型权重就不同，须按本项目类型重判，不得套用其他类型的核心风险清单。域/风险/程序逐条标「风险权重」（核心／辅助）：核心风险布重点域、立重点程序，辅助合规归辅助核查项。风险权重与证据深度配套：权重管该不该重点查，深度管查多深，各标各的、不得互相替代。`;
const overviewLines = (overview) => overview.length
  ? [`未分析资料元数据概览（知道有什么／期间／缺什么即可研判风险，不必先细读）：`,
     ...overview.map((i) => `- ${i.itemId}《${i.name}》（${i.类型 || "类型未标注"}｜期间：${i.期间 || "未标注"}｜清单状态：${i.status}）`)]
  : [];
// ── 分域拆分（2026-11-26 AI 驱动分域：硬编码兜底域表已删除）──
// 域来源只有两条：审计范围显式"管理链条＝A→B→C"（人工指定优先）→ AI 分域研判产物
// （analysis/s2-domain-plan.json，plan-writer 据项目事实＋知识库检索研判）。研判缺失/结构非法/
// 域数越界一律停线交人（fail-closed）——默认域表是"为每种项目预设答案"，换行业会静默套错域，比停线更糟。
const gateFail = (msg) => Object.assign(new Error(msg), { code: "GATE" });

/** 审计范围显式链条解析（人工指定域，优先于 AI 研判）；无链条返回 null。 */
export function parseScopeChain(facts) {
  const scope = String(facts?.审计范围 ?? "");
  const m = /链条\s*[＝=]\s*([^。；\n]+)/.exec(scope) || /链条[:：]\s*([^。；\n]+)/.exec(scope);
  if (!m) return null;
  return [...new Set(m[1].split(/[→>、,，/]+/).map((s) => s.trim()).filter(Boolean))];
}

function validateDomainNames(names, source) {
  if (names.length < 2 || names.length > 8) throw gateFail(`域划分机读闸 FAIL：${source}域数 ${names.length} 越界（须 2—8）——不套默认域表，停线交人裁定`);
  if (new Set(names).size !== names.length || new Set(names.map(domSlug)).size !== names.length) {
    throw gateFail(`域划分机读闸 FAIL：${source}域名重复（${names.join("、")}）——域产物按域名落盘，重名即互相覆盖`);
  }
  return names;
}

/** 域划分唯一入口：显式链条优先；否则读 AI 研判产物（domainPlan＝已解析的 s2-domain-plan.json）。
 *  每域四要素（域名/覆盖业务环节/风险依据/分域理由）缺一不可——无依据的域划分不送审。 */
export function deriveDomains(facts, domainPlan = null) {
  const chain = parseScopeChain(facts);
  if (chain) return validateDomainNames(chain, "审计范围显式链条");
  const entries = Array.isArray(domainPlan?.domains) ? domainPlan.domains : null;
  if (!entries) throw gateFail(`域划分机读闸 FAIL：AI 分域研判产物缺失或结构非法（${DOMAIN_PLAN_REL} 须含 domains 数组）——无默认域表可套，停线交人：核查 flow2-s2:domain-plan 任务回执后重跑`);
  for (const d of entries) {
    for (const k of ["域名", "覆盖业务环节", "风险依据", "分域理由"]) {
      if (!String(d?.[k] ?? "").trim()) throw gateFail(`域划分机读闸 FAIL：AI 分域研判缺「${k}」（${JSON.stringify(d)}）——每域四要素缺一不可`);
    }
  }
  return validateDomainNames(entries.map((d) => String(d.域名).trim()), "AI 分域研判");
}

/** 审计类型判断（终版方案 §2①）：AI 从项目背景＋已实读资料摘要推断，非硬编码。
 *  类型只决定取哪类行业知识，不决定域表；类型或判断依据缺失＝取知识无依据，fail-closed 停线交人。 */
export function auditTypeOf(domainPlan) {
  const t = domainPlan?.auditType;
  for (const k of ["类型", "判断依据"]) {
    if (!String(t?.[k] ?? "").trim()) throw gateFail(`审计类型机读闸 FAIL：AI 分域研判缺 auditType.${k}（${DOMAIN_PLAN_REL}）——类型决定取哪类知识，无依据不送审，停线交人：核查 flow2-s2:domain-plan 任务回执后重跑`);
  }
  return { 类型: String(t.类型).trim(), 判断依据: String(t.判断依据).trim() };
}

// 知识库版本指纹（domain-plan inputHash 组件，durable）：行业事项库 yaml 内容 sha。
// 库内容变→指纹变→新 jobId 重研判；库缺失记 missing 留痕（不假装可读）；resume 同指纹复用已研判域划分。
export function knowledgeFingerprint(industryDir = join(REPO1, "industry")) {
  const h = createHash("sha256").update(`tools:${toolsDirStamp()}`);
  try {
    const files = readdirSync(industryDir).filter((f) => f.endsWith(".yaml")).sort();
    if (!files.length) h.update("industry:empty");
    for (const f of files) h.update(f).update(readFileSync(join(industryDir, f)));
  } catch { h.update("industry:missing"); }
  return h.digest("hex").slice(0, 12);
}
const domSlug = (d) => d.replace(/[^\w一-鿿-]+/g, "");

// 实读并发（终版方案 §5）：轻量直调无会话开销，8 路合理上限；runPool 与台账 maxConcurrent 同值。
const READ_CONCURRENCY = 8;
// ── 人读角色投影：只译在册岗名，机读源与派发主岗解析不动 ──
const HUMAN_ROLE_NAMES = new Map([
  ["contract-analyst", "合同条款分析岗"],
  ["business-analyst", "业务实质分析岗"],
  ["audit-scientist", "数据分析岗"],
]);
export function humanReadableRole(role) {
  // 匹配完整岗名，未知复合岗名（如 audit-scientist-v2）不按子串猜译。
  return String(role ?? "").replace(/[A-Za-z0-9_-]+/g, (name) => HUMAN_ROLE_NAMES.get(name) ?? name);
}
const HUMAN_ROLE_RULE = `责任角色按下列清单用中文岗位名，完整角色串中的主岗和协作岗均转换（contract-analyst→合同条款分析岗、business-analyst→业务实质分析岗、audit-scientist→数据分析岗）；业务限定语、括号、分隔符（含＋/+）与空格逐字保留，岗位对应关系及主责/协作关系不得改变；未知岗名原样保留，不猜译。在册英文岗名只留 programs.json 机读源，人读方案和附表不得写回英文；禁止改写机读源。`;

// ── 提示词组 ──
// readPrompt 仍是实读任务的台账定义（jobId/inputHash 与旧 agent 会话链一致，resume 兼容）；
// 轻量执行器的实际提示词在 src/light-summary.mjs（质量纪律同源：四要素/锚页码/客观完整/隔离前轮结论）。
function readPrompt(item) {
  const isPrior = item.source === "往年参考";
  return [
    `你是资料摘要员（${item.agent ?? "doc-extractor"}）。任务：为《${item.name}》（主清单 ${item.itemId}，来源：${item.source ?? "未标注"}）写定位摘要；项目根即本会话工作目录，读写限项目根内。`,
    `摘要用途：给其他 agent 快速定位资料（按内容找，不按文件名猜）。`,
    `摘要要求（2026-10-24 提速裁定：定位摘要，不是审计分析——试点"通读全件+结构化摘要"把 3 件数字件拖成 5.4h）：`,
    `① ≤300 字；② 四要素齐全：是什么（谁的什么资料）／覆盖期间／管什么（内容范围）／关键特征（页数·表数· notable）；③ 以内容为准：必须实际打开资料读内容，不得只凭文件名或目录下结论。`,
    `④ 客观完整无歧义（用户裁定，2026-10-24）：措辞必须具体可执行，下个 agent 看完直接能用、不用猜——数量必带分母（"23 种写法/共 150 行"，不写"23 种读法"式黑话）；同一事实多种表述时并列照录并注明关系（"谭示例亦写作谭示峰"，不说"存在异写"）；这文件能干什么、该怎么用，看完即知。`,
    `隔离纪律（2026-10-24 用户裁定，验收纯洁性）：本任务只许读两类——(a) 本资料自己的解析文本（extracted/ 下对应目录的 l1_text/明细）；(b) 资料主清单登记。前轮分析产物一律禁区：analysis/ 任何子目录、结构化/、issues/、deliverables/、核查清单、缺口账、复盘——不得打开、不得引用其结论（如出现前轮术语/编号如 GAP-xx、SUSPECT-xx、DR-xx，本摘要即判不合格重写）。摘要里的每个事实必须能指到"这份资料的哪一页/哪张表"。`,
    isPrior ? `本件为往年内审资料（历史参照）：必须标明主体/期间限制（${item.limit || item.note || "限制待人工标注"}），旧发现与整改声称不得当本期事实引用。` : "",
    `回执最后一行 JSON：{"itemId":"${item.itemId}","summary":"定位摘要（≤300 字，四要素）","limits":"适用限制或缺项","done":true}`,
  ].filter(Boolean).join("\n");
}

/** C08（方案 §12）：审计期间文本 → {from,to}（"2023-01-01 至 2023-12-31"/"2023-06~2024-09" 都收）；解不出返回 null，不猜。 */
export function parsePeriodText(s) {
  if (!s) return null;
  const m = String(s).match(/(\d{4}\s*[年\-/.]\s*\d{1,2}(?:\s*[月\-/.]\s*\d{1,2}\s*日?)?)\s*(?:至|到|~|～|—|–|-)\s*(\d{4}\s*[年\-/.]\s*\d{1,2}(?:\s*[月\-/.]\s*\d{1,2}\s*日?)?)/);
  if (m) return { from: m[1].replace(/\s+/g, ""), to: m[2].replace(/\s+/g, "") };
  const single = String(s).match(/\d{4}\s*[年\-/.]\s*\d{1,2}/);
  return single ? { from: single[0].replace(/\s+/g, ""), to: single[0].replace(/\s+/g, "") } : null;
}

/** C08（方案 §12）制度适用钩子：制度类资料逐件过适用性状态机，状态行进分析/统稿 prompt。
 *  S2 阶段只有清单与摘要、没有制度全文——一律如实标 text_unavailable/not_found；
 *  全文未取得/版本不明/主体不适用的制度，分析与程序候选不得引用其具体条款编号，只列资料需求。 */
export function policyStatusLines(projectRoot, facts) {
  const period = parsePeriodText(facts?.审计期间);
  // 自产缺口登记（G1 确认后落账）不进制度状态行：回灌会漂移本段输入指纹（resume 双费），与 overview 同口径
  return reg.list(projectRoot).filter((i) => i.source !== GAP_DEMAND_SOURCE)
    .filter((i) => /制度|办法|规定|细则|规范/.test(`${i.类型 ?? ""}${i.name ?? ""}`))
    .map((i) => {
      const located = ["已到位", "已读", "已分析"].includes(i.status);
      const r = checkPolicyApplicability({ text: null, source: { ref: i.name, located, searchPath: i.source ?? null }, subject: facts?.被审计单位 ?? null, period });
      return `- 制度《${i.name}》（清单状态 ${i.status ?? "未登记"}）：适用性=${r.status}——${r.reasons[0] ?? ""}；未取得全文前不得引用其具体条款编号，只能列为资料需求`;
    });
}
/** AI 分域研判（plan-writer）：无预设域表——据项目事实＋知识库检索＋纲领原则研判域划分。 */
export function domainPlanPrompt({ projectRoot, facts, userNote, analyzed, policyLines = [], overview = [] }) {
  return [
    `你是审计方案撰写员（plan-writer）。当前为 flow-v2 S2 AI 分域研判：判断本项目该分哪些审计域。没有预设域表——域划分由你依据项目事实、知识库检索结果与纲领原则研判得出，随方案 G1 交人审。`,
    `先判断这是什么审计（终版方案 §2①）：从项目背景（被审计单位／审计范围／用户描述）与已实读资料的形态（招标／合同／台账结构）推断审计类型（IT外包／工程／财务／经责／采购合规……由你判断，无预设类型表）。类型决定取哪类行业知识（下方知识库检索按类型选 yaml），不决定域表；判断与依据落产物 auditType 字段，随方案 G1 交人审。`,
    `项目事实：被审计单位：${facts.被审计单位 ?? "未记载"}；审计范围：${facts.审计范围 ?? "未记载"}；审计期间：${facts.审计期间 ?? "未记载"}。`,
    userNote ? `用户简短描述（可选输入，未经核实）：${userNote}` : `本轮无用户简短描述。`,
    `已实读资料定位摘要（引用时保留各件限定语）：`,
    ...analyzed.map((i) => `- ${i.itemId}《${i.name}》（${i.source ?? "未标注"}）：${String(i.summary ?? "").slice(0, 300)}`),
    ...(analyzed.length ? [] : [`- （暂无已分析资料——只能基于最小项目事实与知识库研判，须在分域理由中如实声明分析缺口）`]),
    ...overviewLines(overview),
    KEY_MATERIAL_LINE,
    ...(policyLines.length ? [`制度适用性状态（C08 机核留痕；状态为非 applicable 的制度禁止引用具体条款）：`, ...policyLines] : []),
    `知识库检索（必须实际执行；零命中同样逐条留痕，不得只在正文带过）：`,
    `① 行业事项库：bash 运行 python ${TOOLS_DIR}/kb_search.py "按被审计单位业务定关键词" --dirs ${join(REPO1, "industry")}，按你判断的审计类型与行业选对应事项库 yaml（如 商业物业.yaml）read 全文，取与本项目相关的事项与风险点；无对应行业文件时如实记零命中，不得硬套别的行业。`,
    POLICY_KB_DIR
      ? `② 制度库：bash 运行 python ${TOOLS_DIR}/kb_search.py "主题关键词" --dirs ${POLICY_KB_DIR}，取审计期间有效、主体适用的制度条款作分域依据。`
      : "② 制度库未配置（环境变量 AUDIT_POLICY_KB_DIR）：本域仅按行业事项库与项目资料研判，制度依据缺失如实留痕，不得编造制度条款。",
    `每次检索的检索词／范围／命中摘要（或零命中）逐条写入产物「检索留痕」。`,
    `研判原则（纲领）：风险导向——域对应被审计单位自身控制可能失效的业务环节；主体限定——只划被审计单位自身控制职责，供应商等第三方内部控制不立域；义务驱动——域面须覆盖制度／合同义务面。域之间不重叠、合起来覆盖审计范围；怎么分、分几个由你据本项目判断，不套固定模板。**域粒度（实测教训）：每域聚焦一条业务链／一个控制环节，不要把多个独立环节（如治理制度＋IT资产＋安全运维）合成一个超大域——域过宽会致下游分域分析上下文膨胀、跨域聚合部件超上下文失败；宁可多分几个聚焦域（2—8 内），不合 mega 域。**`,
    RISK_WEIGHT_LINE,
    `产出：write 落 ${join(projectRoot, DOMAIN_PLAN_REL)}（覆盖写），结构：`,
    `{"auditType":{"类型":"","判断依据":"从项目背景与资料形态推断的依据"},"domains":[{"域名":"","覆盖业务环节":"","风险依据":"itemId 或制度条款","风险权重":"核心／辅助","分域理由":"为什么这么分、为什么是这个权重"}],"检索留痕":[{"检索词":"","范围":"","命中":"命中摘要或零命中"}]}。JSON 必须可解析。`,
    `硬约束（机读闸，违反停线）：domains 数 2—8；每域四要素（域名／覆盖业务环节／风险依据／分域理由）缺一不可；域名唯一；auditType 的 类型／判断依据 缺一不可。`,
    `回执最后一行 JSON：{"segment":"flow2-s2-domain-plan","domains":域数,"done":true}`,
  ].join("\n");
}

/** 分域分析+程序候选（并发单元）。分析纪律沿用共同底线：成因未定异常不自行解释、数量带分母、引用保留限定语。 */
export function domPrompt({ projectRoot, facts, domain, userNote, analyzed, policyLines = [], auditType = null, overview = [] }) {
  return [
    `你是业务分析员（business-analyst）。当前为 flow-v2 S2 分域分析：只对【${domain}】这一域做审计分析并给出核查程序候选。`,
    `项目事实：被审计单位：${facts.被审计单位 ?? "未记载"}；审计范围：${facts.审计范围 ?? "未记载"}；审计期间：${facts.审计期间 ?? "未记载"}。`,
    ...(auditType ? [`审计类型（AI 研判，取知识定向）：${auditType.类型}——判断依据：${auditType.判断依据}。`] : []),
    userNote ? `用户简短描述（可选输入，未经核实）：${userNote}` : `本轮无用户简短描述。`,
    `已实读资料定位摘要（引用时保留各件限定语；按内容判断与本域的相关性，不相关的不必硬用）：`,
    ...analyzed.map((i) => `- ${i.itemId}《${i.name}》（${i.source ?? "未标注"}）：${String(i.summary ?? "").slice(0, 300)}`),
    ...(analyzed.length ? [] : [`- （暂无已分析资料——本域只能基于最小项目事实分析，须如实声明分析缺口）`]),
    ...overviewLines(overview),
    KEY_MATERIAL_LINE,
    ...(policyLines.length ? [`制度适用性状态（C08 机核留痕；状态为非 applicable 的制度禁止引用具体条款）：`, ...policyLines] : []),
    `任务两件：`,
    `1. 分域审计分析：风险研判（这条业务链上被审计单位自身控制什么环节可能出问题，逐条挂依据 itemId；主体限定照《审计问题通用规则》第 2 条（已注入，全文适用）＋分析结论（已实读资料能证实/证否什么，数量必带分母）。每条风险附「风险权重」（核心／辅助，据审计类型＋方法论判，资料齐全不改权重）与「证据深度」（方向性深度要求，见下）。成因未定的异常不得自行解释过去：要么找到证据证实，要么找到证据证否，要么记"资料不足"并写明缺什么——禁止"方法局限""已通过"式 benign 归因。`,
    `2. 核查程序候选：由上面分析结果出（先分析后程序），每程序六件套——事项名称／风险依据／目标／核查思路（粗写 guidance，不写死机械步骤，执行时自主判断核查路径含质疑基准/结算单本身对不对、要不要核实际结算/服务）／所需数据（业务名）／预期证据。程序只针对被审计单位自身控制风险，供应商/第三方内部控制问题不立程序。核心风险立重点程序，边缘合规归辅助核查项，资料只供可行性与证据指针；每程序标「风险权重」承接对应风险。前置依赖写"事项名称"不写编号（编号归统稿）。责任角色从在册 agent 名里选主责：audit-scientist、contract-analyst、business-analyst（可带"（领域）"或"＋协作"后缀，统稿只取主责段）。跨域事项（如结算线同时挂合同线）在本域照常提出，统稿负责合并。`,
    EVIDENCE_DEPTH_LINE,
    RISK_WEIGHT_LINE,
    `上述两件任务之外，候选的目标／预期证据还须守下面三条基准纪律（统稿拆出的验收口径同样受约束，S2/S3 均有机读闸，违反即退件）：`,
    ...BENCH_DISCIPLINE_LINES,
    `产出：write 落 ${join(projectRoot, DOM_DIR_REL, domSlug(domain) + ".json")}（覆盖写），结构：`,
    `{"domain":"${domain}","风险研判":[{"风险点":"","依据":"itemId","风险权重":"核心／辅助","证据深度":"方向性深度要求"}],"分析结论":[{"结论":"","依据":"itemId"}],"程序候选":[{"事项名称":"","风险依据":"","目标":"","步骤":["",""],"所需数据":"","预期证据":"","风险权重":"核心／辅助","证据深度":"方向性深度要求（高固有风险要更深更直接的证据）","责任角色":"","前置依赖":[]}]}。JSON 必须可解析。`,
    `回执最后一行 JSON：{"segment":"flow2-s2-dom","domain":"${domain}","proposals":候选数,"done":true}`,
  ].join("\n");
}

/** 统稿骨架（O1 第一段，串行）：合并分域候选 → programs.json（唯一事实源）。
 *  只干合并/去重/编号/依赖对齐＋合并来源登记，不重写分析、不拆单元——
 *  合并/编号/依赖是全局操作（拆开做会产编号冲突/重复程序），保留单会话；
 *  执行单元拆分归逐程序并行写手（unitExpandPrompt），按「合并来源」取本程序证据切片。 */
function mergePrompt({ projectRoot, facts, domains, domainFiles, gaps, policyLines = [] }) {
  return [
    `你是审计方案撰写员（plan-writer）。当前为 flow-v2 S2 统稿骨架：把各分域的程序候选合并成最终程序清单 programs.json——你是定稿人，但只做合并、去重、编号、依赖对齐与合并来源登记，不重写分析结论；执行单元拆分由后续逐程序写手完成，本任务不写 units.json。`,
    `项目事实：被审计单位：${facts.被审计单位 ?? "未记载"}；审计范围：${facts.审计范围 ?? "未记载"}；审计期间：${facts.审计期间 ?? "未记载"}。`,
    `分域产物（逐一 read）：`,
    ...domainFiles.map((f) => `- ${f}`),
    ...(gaps.length ? [`实读失败未分析的资料（相关程序须标缺口，不得编造其内容）：${gaps.map((g) => g.name).join("、")}`] : []),
    ...(policyLines.length ? [`制度适用性状态（C08 机核留痕；状态为非 applicable 的制度禁止引用具体条款）：`, ...policyLines] : []),
    `统稿规矩：`,
    `① 跨域重叠的程序合并为一条（保留两边依据），互补的各自保留；`,
    `② 依赖序编号 P01…Pn（被依赖者靠前；前置依赖一律改写为 P 编号，悬空依赖（指向不存在的 P）禁止）；`,
    `③ 责任角色主责段必须在册（audit-scientist／contract-analyst／business-analyst），主责段解析不出在册名的退回 business-analyst 并在此注明；`,
    `④ 每条保留六件套里的 事项名称／风险依据；核查思路、验收口径、数据需求、抽样原则、预期证据的展开归附表 T13，本文件不承载；`,
    `⑤ id 格式 P+两位数字（P01…），全清单唯一。`,
    `⑥ 每条程序必须带「合并来源」：[{"域":"分域产物 domain 字段原值","事项名称":"该域程序候选里的事项名称原值"}]——本程序由哪些候选合并而来就列哪些条目（跨域合并的保留全部来源条目）；域与事项名称须与分域产物逐字一致（机读闸按分域产物核对，对不上停线）。后续拆单元写手按此取本程序证据切片，漏登＝该程序写手拿不到证据。`,
    `产出一件：落盘 ${join(projectRoot, PROGRAMS_REL)}（经分块工具 compose 覆盖写，见下落盘纪律），结构：`,
    `{"project_meta":{"被审计单位":"…","审计范围":"…","审计期间":"…"},"programs":[{"id":"P01","事项名称":"","责任角色":"","前置依赖":[],"风险依据":"","合并来源":[{"域":"","事项名称":""}]}]}。JSON 必须可解析、programs 非空。`,
    `落盘纪律（C7 防截断根因）：一律经分块工具落盘，不在单次 write/单条命令里承载全量大 JSON（单次输出过长会被截断致落盘失败，M-08 重跑实案）：`,
    `① 分块：把内容按块 write 成小 JSON 文件（每块 ≤8000 字符；首块可带 project_meta 等顶层键，其余块只带数组段；块文件先写 analysis/s2-merge-chunks/programs/ 下），逐块执行 node ${JSON_ARTIFACT_TOOL} append --store <块目录> --chunk <块文件> --array-key programs；`,
    `② 合成：全部块入储后执行 node ${JSON_ARTIFACT_TOOL} compose --store <块目录> --out ${join(projectRoot, PROGRAMS_REL)} --array-key programs --id-key id——工具原子合成整件（坏块/重复编号拒收，旧件不被覆盖），回执含 count/sha256；`,
    `③ 自查：compose 后立即读回，确认存在、JSON 可解析、条数与回执 count 一致；确认在盘后才许回执 done:true。退件回修须另起新块目录（如 programs-fix1/），不得复用旧块。`,
    `回执最后一行 JSON：{"segment":"flow2-s2-merge","programs":条数,"files":[{"file":"deliverables/programs.json","count":条数}],"done":true}`,
  ].join("\n");
}

/** O1 第二段（逐程序并行，SoT 展开）：把一条已定稿程序拆成执行单元。
 *  每写手只喂本程序骨架条目＋合并来源候选切片＋基准纪律（EviReport facts-first：不喂全量分域产物，
 *  降输入漂移）；独立块储（储名带输入指纹），compose 归 runner——同储并发 append 会竞态丢块（P0-A 实证）。 */
export function unitExpandPrompt({ projectRoot, facts, items, fileAbs, rulesDir = DEFAULT_RULES_DIR }) {
  // P1-c（用户裁定终版＋复核修正）：保留并行（提速引擎），但批量粒度——每写手领一批程序（减 per-session 固定开销重付）；
  // lossless brief 给全共享上下文（闸判据数据/规则inline/路径/证据）→探索归零→子任务真正独立。
  // 写手＝约束 workflow 步骤：write-only＋schema＋长度预算＋闸。durable：每写手原子写一个独立 JSON 文件（json_write，tmp→rename），
  // 无共享 append 竞态、无多储 compose 脚手架。items = [{program, sources, benchNotes}]（本批程序）。
  const list = Array.isArray(items) ? items : [];
  const pids = list.map((it) => String(it.program.id));
  const sourcesText = list.map((it) => JSON.stringify({ 程序: it.program.id, 事项名称: it.program.事项名称, 证据切片: (it.sources ?? []).map((s) => ({ 域: s.域, 事项名称: s.事项名称, 候选: s.candidate })) }, null, 1)).join("\n");
  const rules = inlineRulesFor({ rulesDir, texts: [JSON.stringify(list.map((it) => it.program)), sourcesText, ...BENCH_DISCIPLINE_LINES, ...list.flatMap((it) => it.benchNotes ?? [])] });
  // 折算类程序：brief 给全合同分母事实（write-only 写手无回查能力，lossless 闭合）；检索不到→显式资料缺口
  const hasConversion = list.some((it) => isConversionText(JSON.stringify(it.program), JSON.stringify(it.sources)));
  const denomFacts = hasConversion ? extractDenominatorFacts(projectRoot) : [];
  return assembleWriterBrief({
    objective: `把本批 ${list.length} 条已定稿程序（${pids.join("、")}）逐条拆成"可独立派发、独立验收"的执行单元，按程序序原子写入本批独立产物文件——不写 programs.json、不写 units.json 整件、不碰其他批的文件（整件合成归 runner）。`,
    facts: `被审计单位：${facts.被审计单位 ?? "未记载"}；审计范围：${facts.审计范围 ?? "未记载"}；审计期间：${facts.审计期间 ?? "未记载"}。`,
    inputs: [
      `本批程序清单：${pids.join("、")}`,
      `本批程序骨架（编号/事项名称/责任角色/前置依赖照抄，禁改名）：${JSON.stringify(list.map((it) => it.program))}`,
      `逐程序证据切片（统稿「合并来源」对应的分域候选原文——核查思路/所需数据/预期证据/证据深度从这里取；这是本任务的全部证据输入，无其他资料可读）：`,
      sourcesText,
      ...(list.some((it) => (it.benchNotes ?? []).length) ? [`来源候选里已扫出下列答案前置写法——拆单元时不得把这些结果数值搬进单元内容或验收口径（数值属执行产出，不属验收标准）：`, ...list.flatMap((it) => (it.benchNotes ?? []).map((m) => `- ${m}`))] : []),
      ...(hasConversion ? denominatorFactLines(denomFacts) : []),
    ],
    rules: rules.lines,
    gateCriteria: [
      ...BENCH_DISCIPLINE_LINES,
      ...unitGateCriteriaLines(),
      ...UNITS_CLOSURE_CRITERIA_LINES,
      ...LENGTH_BUDGET_CRITERIA_LINES,
      ...COMPLETION_CRITERIA_LINES,
    ],
    ownedPaths: [
      `产物文件：${fileAbs || "（正式派单给定）"}`,
      `写入方式：json_write 工具（落点自动绑定本派单，无需传路径）；一次调用原子写入本批全部单元（tmp→rename，无竞态）。只许写本批这一个文件。`,
    ],
    outputSpec: [
      `产物结构 {"units":[{"unitId":"P01-U1","programId":"P01","所属程序名称":"","单元任务":"","单元内容":"","前置依赖":[],"输入素材":"","验收口径":"","产物":""}]}。JSON 必须可解析、units 非空、每条 programId 都在本批程序清单内。`,
      `拆单元规矩：以能否独立验收为界（如按核查方向拆 3–4 单元；"逐行核对"这类不拆，不拆成无独立验收意义的碎片）；单元号 P程序号-U序号（如 P01-U1、P01-U2）；所属程序名称照抄骨架事项名称；前置依赖写单元号（P01-U2 依赖 P01-U1）或程序号（P 编号，须在已定稿清单内），悬空依赖禁止；跨程序依赖只写 P 编号，不写其他程序的单元号。`,
      `长度预算（治过度生成，机读闸校验，超出退件）：每单元全部文字字段（单元任务＋单元内容＋验收口径＋输入素材＋产物）合计 ≤${UNIT_MAX_CHARS} 字符。单元任务/单元内容写清做什么、怎么核即可；验收口径只写结构/覆盖契约（一两句），不写长篇论述、不重复风险依据、不堆砌修饰。`,
      `方向性单元（保实质削脚本）：单元任务写「目标＋风险方向」（方向性，不写死六步机械脚本）；单元内容保留编号辨析／误认风险／依赖推理／三方核验等实质关注点；单元任务与单元内容不得逐字重复。`,
      ...(hasConversion ? [`折算分母写法（机读闸按字样扫描）：折算类单元用肯定句写明合同分母事实（引「折算分母事实」节的条款号＋原文，如「按合同第4.2(3)条每天费用标准＝整月费用标准/22，每月按22天折算」）；单元正文不要复述「台账／应出勤天数／实际出勤天数／出勤天数」等字样——即使是否定句（「不得以台账应出勤天数…」），机读闸按字样命中也会退件。台账天数只在需要时以「被审对象单方记录」指代，不写具体禁词。`] : []),
      `json_write 用法：content={"units":[...]}，arrayKey="units"；一次调用写入本批全部单元（单文件 ≤32000 字符）；回执含文件路径/条数/sha256。不执行整件合成（units.json 合成归 runner，按程序序读独立文件定稿）。`,
    ],
    acceptance: [
      `产物验收＝「闸判据」节全过（闭合闸＋基准闸＋长度预算闸机器扫描，违反自动退件回修；S3 另有基准闸，基准不符直接 REFUSE）。`,
      `回执最后一行 JSON：{"segment":"flow2-s2-unit-expand","units":单元总数,"byProgram":{"P01":该程序单元数,...},"done":true}——byProgram 须覆盖本批全部 ${list.length} 条程序，计数＝json_write 回执条数按程序加总，计数不闭合会被闸退件。`,
    ],
    stop: stopLines("json_write（产物原子写，唯一写通道）＋ contact_supervisor（受阻移交）"),
  });
}

/** 投影 A：方案正文（人话叙述层；执行细节一律引用附表 T13——"执行明细见附表（方案附表.xlsx·T13）"）。 */
export function planPrompt({ projectRoot, runDir, facts, userNote, currentPlan, priorYears, analyzed, gaps, programs, domains = [], domainPlan = null, auditType = null, overview = [], registryMeta = [] }) {
  const lines = [
    `你是审计方案撰写员（plan-writer）。当前为 flow-v2 S2 方案投影：程序清单已定稿（programs.json），你只写方案正文这一件——不写附表、不写 programs.json。`,
    `前置事实：审计通知书先行、初始资料清单已入册并派生 Excel 外发清单（S1，G2 审改）；本阶段基于"已到位"资料的实际阅读结论编制方案，必要分析、抽样依据全部并入本方案与附表。`,
    `项目事实：被审计单位：${facts.被审计单位}；审计范围：${facts.审计范围}；审计期间：${facts.审计期间}`,
    ...(auditType ? [`审计类型（AI 研判，随方案 G1 审）：${auditType.类型}——判断依据：${auditType.判断依据}；「一、项目概况」用人话写明审计类型与判断依据。`] : []),
    userNote ? `- 用户简短描述（可选输入，未经核实）：${userNote}` : `- 本轮无用户简短描述。`,
    ...(domains.length ? [
      `审计域划分（${domainPlan ? "AI 研判" : "审计范围显式链条（人工指定）"}，随方案一并交 G1 审）：`,
      ...domains.map((d) => {
        const e = domainPlan?.domains?.find((x) => String(x?.域名 ?? "").trim() === d);
        return e ? `- ${d}：覆盖${e.覆盖业务环节}；${e.风险权重 ? `风险权重：${e.风险权重}；` : ""}依据：${e.风险依据}；分域理由：${e.分域理由}` : `- ${d}`;
      }),
      `「审计重点及审计程序」的方面归类须与域划分对应，并用人话写明分域依据（为什么这么分）；域划分的调整意见随 G1 人工裁定，正文不得自行改域名。`,
    ] : []),
    ``,
    `已定稿程序清单（programs.json 的人读投影，编号/事项名称逐字一致，岗位对应关系及主责/协作关系不得改变）：`,
    ...programs.map((p) => `- ${p.id}《${p.事项名称}》（${humanReadableRole(p.责任角色)}）${p.风险依据 ? `——${String(p.风险依据).slice(0, 120)}` : ""}`),
    ``,
    `已实读资料及结论（摘要已随阅读回执落资料主清单，可回溯；引用时保留各件限定语）：`,
    ...analyzed.map((i) => `- ${i.itemId}《${i.name}》（${i.source ?? "未标注"}）：${String(i.summary ?? "").slice(0, 300)}`),
    ...(analyzed.length ? [] : [`- （暂无已分析资料——方案只能基于最小项目事实，必须在方案中如实声明分析缺口）`]),
    ...overviewLines(overview),
    KEY_MATERIAL_LINE,
    ``,
    ...(priorYears.length ? [
      `往年内部审计资料（可选输入，仅历史参照；主体/期间不同只作注明差异的参考，旧发现与整改声称不得当本期事实）：`,
      ...priorYears.map((p) => `- 《${p.name}》｜限制：${p.limit || "主体与期间限制待人工标注"}`),
      ``,
    ] : []),
    ...(currentPlan ? [
      `本期指定方案（用户经显式指令传入，模式 A 解析）：${currentPlan}`,
      `要求：解析为结构化程序并逐条核当前资料适用性；不适用的程序写明原因，不得照抄执行。`,
      ``,
    ] : []),
    ...(gaps.length ? [
      `以下资料已到位但实读失败（不得编造其内容；已在缺口清单留痕，回执 gaps 不必重复列）：`,
      ...gaps.map((g) => `- ${g.itemId}《${g.name}》：${g.reason}`),
      ``,
    ] : []),
    `资料缺口研判（元数据级，终版方案 §8）：对照审计范围与审计期间，从资料主清单元数据（下表全量：名称/类型/期间/状态）＋关键资料定位摘要判断缺哪类资料、缺哪个期间——只做元数据级判断，不为核缺口深读资料（深读核缺口归执行阶段）。`,
    ...(registryMeta.length ? [
      `资料主清单元数据（全量）：`,
      ...registryMeta.map((i) => `- ${i.itemId}《${i.name}》（${i.类型 || "类型未标注"}｜期间：${i.期间 || "未标注"}｜清单状态：${i.status}）`),
    ] : [`资料主清单当前无登记条目——缺什么资料据审计范围与期间判断，逐条列为建议。`]),
    `缺口只是建议，判定归 G1 人工确认：写进回执 gaps 数组，随《资料缺口清单》送审；确认前不入资料主清单——你不得自行登记或修改资料主清单（缺口判定与主清单更新归人审确认后执行）。`,
    ``,
    `产出一件（覆盖写）：${planDraftAbs(runDir)}——专项审计方案（md 中间稿，docx 渲染源稿，不进交付目录），**纯人读文档**（2026-10-24 G1 裁定：任何人看到都能看懂，不依赖背景知识）。硬规矩：`,
    `① 结构通用、按审计项目灵活组织——**几章、每章分析什么由 AI 据项目灵活判断**（集团已签发方案为参考式样，非固定模板）：一、项目概况与**管控现状**——从业务模式与管理链条出发写，资料数据仅作佐证引用，不作章节主体；`,
    `   二、业务风险点研判及审计目标（风险点逐条挂实读结论，人话写；每条风险附风险权重（核心/辅助）与所需证据深度——方向性提示，高固有风险要更深更直接的证据，读多深归执行自主判断；只研判被审计单位自身控制风险，供应商等第三方内部控制问题不列）；`,
    `   三、审计重点及审计程序——**按审计重点方面粗写**：AI 按本项目程序与风险灵活归类成几个审计重点方面（**方面数量与每方面覆盖什么由 AI 据项目判断，不固定**），方面归类按风险权重组织——核心风险域成重点方面，辅助合规归辅助核查项，不因资料齐全升格为重点；每方面粗列审计重点与风险（查什么方向／为什么查（风险依据）／大致思路），**不写逐条明细、不写机械操作步骤、不写阈值表**——怎么查由执行 agent 自主判断；各程序的核查思路、验收口径、数据需求、抽样原则、预期证据见《审计程序明细.xlsx》（程序按方面归类）与附表 T13/T14（禁带 .xlsx 格式名，机扫会拦），正文只留方面概述＋引用；`,
    `   四、审计范围与期间；五、审计人员及计划安排（占位待人填实）。`,
    `② 机器内容一律不进正文：方法库/取舍纪律/方法编号（AM-xx）→ 附表 T11 或 programs.json 注记；关键数据照录 → 附表 T2—T6，正文只留引用句+至多三个最要害的数。`,
    `③ 禁机器词（机扫会扫）：轴→"资料/方面"；命中→"发现"；字段→"栏目"；禁"以 X 为输入""跑 J 规则""l1_text""366 处命中"式措辞；原始资料只用业务名（结算单/服务时间台账/社保证明/劳动合同/投标文件），禁路径。`,
    `④ 程序执行要素（风险依据→目标→核查思路（方向性 guidance，不写死操作步骤）→验收口径（结构/覆盖合格契约）→所需数据业务名→责任角色→预期证据（附证据深度提示，方向性））写进《审计程序明细.xlsx》与附表 T13，**不进方案正文**（正文只按方面粗写方向＋风险依据）；程序编号与事项名称照抄 programs.json 禁改名。${HUMAN_ROLE_RULE}`,
    `⑤ 禁元信息废话：不写"本方案处于草稿状态"式声明、不写"阅读须知"式提示、不写"配套说明"式自指文字——缺口单独成文件，方案正文只写方案本身（G1 用户裁定 r2）。`,
    `⑥ 简历/人员类叙述必含"所学专业与岗位匹配"：专业与派驻岗位明显不搭即疑点（例：音乐/艺术/绘画专业挂程序员岗），与学历/职称/证书真实性、承诺级别匹配并列。`,
    `资料不足或分析缺口存在时：逐条列缺口建议（缺什么、找谁要、影响哪些程序，元数据级判断），不得以空分析宣称方案完整、不得索要无关可选材料来阻断。`,
    ``,
    `完成后回复最后一行 JSON：`,
    `{"segment":"flow2-s2-plan","plan":"${planDraftAbs(runDir).replace(/\\/g, "/")}","gaps":[{"资料名":"","类型":"","期间":"","缺什么":"","找谁要":"","影响程序":""}],"done":true}`,
  ];
  return lines.join("\n");
}

/** 投影 B：方案附表（数据与机器规矩的家；T13 逐程序对齐 programs.json）。 */
export function appPrompt({ projectRoot, runDir, facts, programs, domainFiles, analyzed, domains = [], domainPlan = null }) {
  return [
    `你是审计科学员（audit-scientist）。当前为 flow-v2 S2 附表投影：程序清单已定稿（programs.json），你只写方案附表这一件——不写方案正文、不写 programs.json。`,
    `项目事实：被审计单位：${facts.被审计单位 ?? "未记载"}；审计范围：${facts.审计范围 ?? "未记载"}；审计期间：${facts.审计期间 ?? "未记载"}。`,
    ...(domains.length ? [
      `审计域划分（T15 事实源；${domainPlan ? "AI 研判产物 analysis/s2-domain-plan.json" : "审计范围显式链条（人工指定）"}）：`,
      ...domains.map((d) => {
        const e = domainPlan?.domains?.find((x) => String(x?.域名 ?? "").trim() === d);
        return e ? `- ${d}｜覆盖业务环节：${e.覆盖业务环节}｜${e.风险权重 ? `风险权重：${e.风险权重}｜` : ""}风险依据：${e.风险依据}｜分域理由：${e.分域理由}` : `- ${d}`;
      }),
    ] : []),
    `已定稿程序清单（T13 逐条对齐，编号/事项名称禁漂移；责任角色按人读投影用中文岗位名，岗位对应关系及主责/协作关系不得改变）：`,
    ...programs.map((p) => `- ${p.id}《${p.事项名称}》（${humanReadableRole(p.责任角色)}）——${String(p.风险依据 ?? "").slice(0, 120)}`),
    `分域分析产物（T1—T12 的原料，逐一 read）：`,
    ...domainFiles.map((f) => `- ${f}`),
    `已实读资料定位摘要：`,
    ...analyzed.map((i) => `- ${i.itemId}《${i.name}》：${String(i.summary ?? "").slice(0, 200)}`),
    `产出一件（覆盖写）：${appDraftAbs(runDir)}——方案附表（md 中间稿，xlsx 渲染源稿，不进交付目录）。结构必须严格如下（渲染器按此把每个 ## 节转成 Excel 的一张 sheet，禁改格式）：`,
    `# 方案附表`,
    `## T1 资料到位与阅读覆盖 ｜## T2—T6 关键数据照录（每表一张 pipe 表）｜## T7—T8 覆盖矩阵｜## T9 金额与口径异常汇总｜## T10 资料缺口与程序影响映射｜## T11 方法取舍对账与执行口径｜## T12 制度依据检索留痕`,
    `## T13 程序执行明细——每程序一节，节头格式严格为：### P01 事项名称（与 programs.json 完全一致）；节内要素：风险权重／风险依据／目标／核查思路／验收口径／所需数据（业务名）／资料指针／抽样原则／预期证据／责任角色，每项一行或一张小 pipe 表。${HUMAN_ROLE_RULE}粗细规矩（终版方案 §6，Word 粗／Excel 细）：`,
    `　　核查思路＝**粗 guidance**：只给方向与关注点（查什么方向、为什么、大致思路），**不写死操作步骤①②③**——怎么查、证据取舍、要不要质疑基准/结算单本身，由执行 agent 自主判断；`,
    `　　验收口径＝**合格契约（细）**：只写结构/覆盖要求——什么算查清楚、证据怎样算足，如「全量 150 行每行有重算值＋依据＋差异＋判定，全覆盖无空，异常行单列」「不符行须逐条追溯到结算单」「两套口径分列不合并」。**契约管「齐」不管「对」**：不写死分母/阈值/计算方法（那些留执行 agent 判断＋verifier 独立重算核「对」），不预填结果数值（答案前置禁令照旧）；输入侧事实（总体规模/覆盖率要求/合同约定基准）按基准纪律写在对应要素，不冒充合格标准；`,
    `　　资料指针＝导航非指令：给 itemId 与定位摘要指路（哪份资料、哪页/哪张表相关），不塞全文、不规定读取顺序；抽样原则写全量/抽样口径与理由，不写机械抽样动作。`,
    `　　证据深度提示＝方向性（风险→证据深度映射）：预期证据／验收口径按分域候选的「证据深度」附深度要求——高固有风险要更深更直接的证据（原始凭证／外部独立来源／全量重算），低风险可用明细级核对或概览级一致；只写方向性深度，不写死读取步骤，读多深由执行 agent JIT 判断。`,
    `　　风险权重＝核心／辅助标识照录分域候选的「风险权重」（权重管该不该重点查，证据深度管查多深，两者配套）；辅助核查项不写成重点程序。`,
    `## T14 执行单元拆分（提速第 4 条）：一表——每执行单元一行：单元号（如 P01-U1）｜所属程序（P01）｜单元内容（做什么）｜前置依赖（单元号或程序号）｜输入素材｜验收口径（合格契约：结构/覆盖要求，定位同 T13——管「齐」不管「对」，不预填结果数值）｜产物（出什么）。与 units.json 逐行一致，不一致算不合格。`,
    `## T15 审计域划分与依据：一表——每域一行：域名｜覆盖业务环节｜风险权重｜风险依据｜分域理由。域名与上面的审计域划分逐行一致；风险权重按分域研判如实填写（核心／辅助），显式链条来源无研判的按分域分析填写、判不出的写「未标注」；显式链条来源的域，覆盖环节与风险依据按分域分析如实填写，分域理由写「审计范围显式链条（人工指定）」。`,
    `硬规矩：① 数字必带分母；② 证件号在附表中完整保留不掩码（追溯核对需要）；③ 禁机器词同方案口径（机扫会扫）；④ 表一律 markdown pipe 表（表头一行、分隔行 |---|）；⑤ T13 节数=programs 条数，多一个少一个都算不合格；⑥ T13 每节必须含「核查思路」与「验收口径」两要素（对齐闸逐节机检，缺任一即不合格回修）。`,
    `回执最后一行 JSON：{"segment":"flow2-s2-app","tables":T 节数,"done":true}`,
  ].join("\n");
}
/** O2 投影 B1（单会话）：附表 T1–T12 基底。T9 金额汇总/T11 方法取舍对账是跨域聚合，
 *  需全量视野，保留单会话；T13 归逐程序并行写手、T14/T15 归数据投影，本件不写（拼接归 runner）。 */
export function appBasePrompt({ projectRoot, runDir, facts, programs, domainFiles, analyzed, domains = [], domainPlan = null }) {
  return [
    `你是审计科学员（audit-scientist）。当前为 flow-v2 S2 附表基底投影：程序清单已定稿（programs.json），你只写附表的 T1–T12 基底这一件——不写方案正文、不写 programs.json、**不写 T13/T14/T15**（T13 由逐程序并行写手生成，T14/T15 由 runner 从 units.json/域划分机械投影，整件拼接归 runner）。`,
    `项目事实：被审计单位：${facts.被审计单位 ?? "未记载"}；审计范围：${facts.审计范围 ?? "未记载"}；审计期间：${facts.审计期间 ?? "未记载"}。`,
    ...(domains.length ? [
      `审计域划分（${domainPlan ? "AI 研判产物 analysis/s2-domain-plan.json" : "审计范围显式链条（人工指定）"}；T15 由 runner 投影，本件不写）：`,
      ...domains.map((d) => `- ${d}`),
    ] : []),
    `已定稿程序清单（T10 缺口映射按此对齐，编号/事项名称禁漂移）：${HUMAN_ROLE_RULE}`,
    ...programs.map((p) => `- ${p.id}《${p.事项名称}》（${humanReadableRole(p.责任角色)}）——${String(p.风险依据 ?? "").slice(0, 120)}`),
    `分域分析产物（T1—T12 的原料，逐一 read；T9/T11 是跨域聚合，须全量视野对账，不得只凭单域下结论）：`,
    ...domainFiles.map((f) => `- ${f}`),
    `已实读资料定位摘要：`,
    ...analyzed.map((i) => `- ${i.itemId}《${i.name}》：${String(i.summary ?? "").slice(0, 200)}`),
    `产出一件（覆盖写）：${appBaseAbs(runDir)}——附表基底（md 中间稿，只含 T1–T12）。结构必须严格如下（渲染器按此把每个 ## 节转成 Excel 的一张 sheet，禁改格式）：`,
    `# 方案附表`,
    `## T1 资料到位与阅读覆盖 ｜## T2—T6 关键数据照录（每表一张 pipe 表）｜## T7—T8 覆盖矩阵 ｜## T9 金额与口径异常汇总 ｜## T10 资料缺口与程序影响映射 ｜## T11 方法取舍对账与执行口径 ｜## T12 制度依据检索留痕`,
    `硬规矩：① 数字必带分母；② 证件号在附表中完整保留不掩码（追溯核对需要）；③ 禁机器词同方案口径（机扫会扫）；④ 表一律 markdown pipe 表（表头一行、分隔行 |---|）；⑤ 只写 T1–T12 节，T13 及以后一律不写（写了拼接会重复）。`,
    `回执最后一行 JSON：{"segment":"flow2-s2-app-base","tables":12,"done":true}`,
  ].join("\n");
}

/** O2 投影 B2（逐程序并行）：T13 单程序节。节头逐字=programs.json（对齐闸逐节机检）；
 *  喂本程序骨架＋本程序 units（口径已定稿，不得矛盾）＋合并来源候选切片＋基准纪律。 */
export function t13SectionPrompt({ projectRoot, runDir, facts, items, rulesDir = DEFAULT_RULES_DIR }) {
  // P1-c 批量粒度：每写手领一批程序，逐程序写 T13 节 md 件（write 工具，每程序一个独立文件）。
  // items = [{program, units, sources}]（本批程序）；长度预算治过度生成（每要素一行，每节字数上限，闸校验）。
  const list = Array.isArray(items) ? items : [];
  const pids = list.map((it) => String(it.program.id));
  const inputs = list.flatMap((it) => [
    `【${it.program.id}】节头（逐字照抄）：### ${it.program.id} ${it.program.事项名称}`,
    `【${it.program.id}】骨架（节头逐字一致，禁改名）：${JSON.stringify(it.program)}`,
    `【${it.program.id}】执行单元（units.json 已定稿切片——验收口径与单元验收口径对齐，不得矛盾）：${JSON.stringify(it.units, null, 1)}`,
    `【${it.program.id}】证据切片（合并来源对应的分域候选原文——核查思路/抽样原则/预期证据/证据深度/风险权重从这里取）：${JSON.stringify((it.sources ?? []).map((s) => ({ 域: s.域, 事项名称: s.事项名称, 候选: s.candidate })), null, 1)}`,
  ]);
  const rules = inlineRulesFor({ rulesDir, texts: [JSON.stringify(list.map((it) => it.program)), JSON.stringify(list.map((it) => it.units)), ...BENCH_DISCIPLINE_LINES] });
  return assembleWriterBrief({
    objective: `为本批 ${list.length} 条程序（${pids.join("、")}）各写一个附表 T13 节（md 片段，每程序一个独立文件）——不写 T1–T12/T14/T15、不写方案正文与 programs.json（整件拼接归 runner）。`,
    facts: `被审计单位：${facts.被审计单位 ?? "未记载"}；审计范围：${facts.审计范围 ?? "未记载"}；审计期间：${facts.审计期间 ?? "未记载"}。`,
    inputs: [`本批程序清单：${pids.join("、")}`, ...inputs],
    rules: rules.lines,
    gateCriteria: [
      ...BENCH_DISCIPLINE_LINES,
      ...unitGateCriteriaLines(),
      `T13 受理闸（逐节机检，拼接前复查同判据）：每节首行节头逐字＝「### P程序号 事项名称」；节内必须含「核查思路」与「验收口径」两要素；每节正文 ≤${T13_SECTION_MAX_CHARS} 字符（长度预算闸）；缺任一即不合格回修。`,
      ...COMPLETION_CRITERIA_LINES,
    ],
    ownedPaths: [
      ...list.map((it) => `程序节文件：${t13SectionAbs(runDir, it.program.id)}`),
      `写入方式：write 工具逐程序覆盖写各自节文件；只许写上面列出的本批节文件，不写其他任何文件。`,
    ],
    outputSpec: [
      `每程序一个 T13 节（md 片段）。首行节头格式严格为：### P程序号 事项名称；节内要素：风险权重／风险依据／目标／核查思路／验收口径／所需数据（业务名）／资料指针／抽样原则／预期证据／责任角色，**每项一行**（或一张小 pipe 表）。${HUMAN_ROLE_RULE}粗细规矩（终版方案 §6，Word 粗／Excel 细）：`,
      `　　核查思路＝**粗 guidance**：只给方向与关注点（查什么方向、为什么、大致思路），**不写死操作步骤①②③**——怎么查、证据取舍、要不要质疑基准/结算单本身，由执行 agent 自主判断；`,
      `　　验收口径＝**合格契约（细）**：只写结构/覆盖要求——什么算查清楚、证据怎样算足，如「全量 150 行每行有重算值＋依据＋差异＋判定，全覆盖无空，异常行单列」「不符行须逐条追溯到结算单」「两套口径分列不合并」。**契约管「齐」不管「对」**：不写死分母/阈值/计算方法（那些留执行 agent 判断＋verifier 独立重算核「对」），不预填结果数值（答案前置禁令照旧）；输入侧事实（总体规模/覆盖率要求/合同约定基准）按基准纪律写在对应要素，不冒充合格标准；`,
      `　　资料指针＝导航非指令：给 itemId 与定位摘要指路（哪份资料、哪页/哪张表相关），不塞全文、不规定读取顺序；抽样原则写全量/抽样口径与理由，不写机械抽样动作。`,
      `　　证据深度提示＝方向性（风险→证据深度映射）：预期证据／验收口径按分域候选的「证据深度」附深度要求——高固有风险要更深更直接的证据（原始凭证／外部独立来源／全量重算），低风险可用明细级核对或概览级一致；只写方向性深度，不写死读取步骤，读多深由执行 agent JIT 判断。`,
      `　　风险权重＝核心／辅助标识照录分域候选的「风险权重」（权重管该不该重点查，证据深度管查多深，两者配套）；辅助核查项不写成重点程序。`,
      `长度/格式预算（治膨胀保实质，机读闸校验，超出退件）：每节正文 ≤${T13_SECTION_MAX_CHARS} 字符、非空行 ≤${T13_MAX_LINES} 行，**每要素一行**（或一张小 pipe 表，旧版表格形态）——禁散文叙事膨胀、不重复风险依据全文、不堆砌修饰；编号辨析／误认风险／三方核验等实质关注点保留，要素写清即可，细节留执行阶段。`,
    ],
    acceptance: [
      `硬规矩：① 数字必带分母；② 证件号完整保留不掩码（追溯核对需要）；③ 禁机器词同方案口径（机扫会扫）；④ 表一律 markdown pipe 表（表头一行、分隔行 |---|）；⑤ 每节必须含「核查思路」与「验收口径」两要素（对齐闸逐节机检，缺任一即不合格回修）。`,
      `回执最后一行 JSON：{"segment":"flow2-s2-t13","sections":节数,"byProgram":{${pids.map((p) => `"${p}":1`).join(",")}},"done":true}——sections＝本批程序数，每程序一节。`,
    ],
    stop: stopLines("write（写产物 md 件，唯一写通道）＋ contact_supervisor（受阻移交）"),
  });
}

// ── O2 机械投影与拼接（纯代码，零模型；先例 render-procedures-xlsx.py「程序号↔单元的一一对应由数据保证」）──
const pipeCell = (s) => String(s ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
const pipeTable = (rows) => rows.map((r, i) => `| ${r.map(pipeCell).join(" | ")} |${i === 0 ? `\n|${r.map(() => "---").join("|")}|` : ""}`).join("\n");
const unitSeq = (u) => Number(/U(\d+)$/.exec(String(u?.unitId ?? ""))?.[1] ?? 0);

/** T14 执行单元拆分：units.json 的确定性投影（行序=程序序→U 序号数值序），逐行一致由数据保证。 */
export function projectT14Md(units, programs) {
  const byProg = new Map();
  for (const u of units ?? []) {
    const k = String(u?.programId ?? "");
    if (!byProg.has(k)) byProg.set(k, []);
    byProg.get(k).push(u);
  }
  const rows = [["单元号", "所属程序", "单元内容", "前置依赖", "所需素材", "验收口径", "产物"]]; // 表头人读化：机读源字段「输入素材」含禁词「输入」，投影层改业务语言（值照录）
  for (const p of programs ?? []) {
    for (const u of (byProg.get(String(p.id)) ?? []).sort((a, b) => unitSeq(a) - unitSeq(b))) {
      rows.push([u.unitId, u.programId, humanReadableRole(u.单元内容), (u.前置依赖 ?? []).join("、"), humanReadableRole(u.输入素材), humanReadableRole(u.验收口径), humanReadableRole(u.产物)]); // 岗名映射强制（HUMAN_ROLE_RULE）：文本内英文岗名转中文，其余逐字（DR-C00D231D 实案）
    }
  }
  return `## T14 执行单元拆分\n\n${pipeTable(rows)}`;
}

/** T15 审计域划分：AI 研判路径逐字段投影 domain-plan；显式链条路径投影分域分析结构化字段
 *  （覆盖环节=链条环节名，风险依据/权重取风险研判，分域理由固定句）——不编造、不改写。 */
export function projectT15Md(domains, domainPlan, domainDocs = new Map()) {
  const rows = [["域名", "覆盖业务环节", "风险权重", "风险依据", "分域理由"]];
  for (const d of domains ?? []) {
    const e = domainPlan?.domains?.find((x) => String(x?.域名 ?? "").trim() === d);
    if (e) rows.push([d, e.覆盖业务环节, e.风险权重 || "未标注", humanReadableRole(e.风险依据), humanReadableRole(e.分域理由)]);
    else {
      const risks = domainDocs.get(d)?.风险研判 ?? [];
      const basis = [...new Set(risks.map((r) => String(r?.依据 ?? "").trim()).filter(Boolean))].join("、") || "未标注";
      const weights = [...new Set(risks.map((r) => String(r?.风险权重 ?? "").trim()).filter(Boolean))].join("／") || "未标注";
      rows.push([d, d, weights, basis, "审计范围显式链条（人工指定）"]);
    }
  }
  return `## T15 审计域划分与依据\n\n${pipeTable(rows)}`;
}

/** 附表拼接：base（T1–T12）＋T13 节（programs 序）＋T14/T15 投影。拼接在 units compose 定稿后、投影闸前；
 *  缺节拒拼（fail-closed，不以缺节件过闸）。 */
export function assembleAppendixMd({ baseText, sections, programs, units, domains, domainPlan, domainDocs }) {
  if (!String(baseText ?? "").trim()) throw gateFail("附表拼接 FAIL：T1–T12 基底缺失或为空");
  const parts = [String(baseText).trimEnd(), "", "## T13 程序执行明细", ""];
  for (const p of programs ?? []) {
    const sec = sections?.get(String(p.id));
    if (!String(sec ?? "").trim()) throw gateFail(`附表拼接 FAIL：缺程序节 ${p.id}（${p.事项名称 ?? ""}）`);
    parts.push(String(sec).trim(), "");
  }
  parts.push(projectT14Md(units, programs), "", projectT15Md(domains, domainPlan, domainDocs), "");
  return parts.join("\n");
}
// ── O3 方案章节并行（STORM：大纲先行＋方面节并行＋拼接后独立抛光去重）──
/** 方面归类定稿路径：programs.json 全员带非空「审计重点方面」→ 按字段确定性分组（保程序序，方面序＝首现序）。
 *  返回 {fixed, aspects:[{方面名, programs:[p]}]}；字段不齐→fixed:false（归类归骨架研判＋闭合闸）。 */
export function groupProgramsByAspect(programs = []) {
  const list = Array.isArray(programs) ? programs : [];
  const fixed = list.length > 0 && list.every((p) => String(p?.审计重点方面 ?? "").trim());
  if (!fixed) return { fixed: false, aspects: [] };
  const order = [];
  const byName = new Map();
  for (const p of list) {
    const name = String(p.审计重点方面).trim();
    if (!byName.has(name)) { byName.set(name, []); order.push(name); }
    byName.get(name).push(p);
  }
  return { fixed: true, aspects: order.map((name) => ({ 方面名: name, programs: byName.get(name) })) };
}

/** 骨架回执方面归类闭合闸（机器可判）：每程序恰归一方面、方面名/节头唯一、节头逐字含方面名、
 *  定稿路径须与 programs.json 审计重点方面逐字一致。aspects=[{方面名,节头,程序:[ids]}]。 */
export function aspectClosureMisses(aspects, programs = [], fixedGroups = null) {
  const misses = [];
  const arr = Array.isArray(aspects) ? aspects : [];
  if (!arr.length) return ["方面归类为空（骨架回执缺 aspects 数组）——须把全部程序归入审计重点方面"];
  const idSet = new Set(programs.map((p) => String(p.id)));
  const seenProg = new Map();
  const names = new Set();
  const heads = new Set();
  for (const a of arr) {
    const name = String(a?.方面名 ?? "").trim();
    const head = String(a?.节头 ?? "").trim();
    const pids = Array.isArray(a?.程序) ? a.程序.map(String) : [];
    if (!name) misses.push(`方面缺方面名（${JSON.stringify(a).slice(0, 80)}）`);
    else if (names.has(name)) misses.push(`方面名重复「${name}」——方面名须唯一`);
    else names.add(name);
    if (!head || !/^###\s/.test(head)) misses.push(`方面「${name || "?"}」节头非法（须 ### 开头）：${head.slice(0, 40)}`);
    else if (heads.has(head)) misses.push(`方面节头重复「${head.slice(0, 40)}」——节头须唯一`);
    else heads.add(head);
    if (name && head && !head.includes(name)) misses.push(`方面「${name}」节头未逐字含方面名（${head.slice(0, 40)}）`);
    if (!pids.length) misses.push(`方面「${name || "?"}」未归入任何程序——每方面至少 1 程序`);
    for (const pid of pids) {
      if (!idSet.has(pid)) misses.push(`方面「${name || "?"}」归入未知程序 ${pid}（不在 programs.json）`);
      else if (seenProg.has(pid)) misses.push(`程序 ${pid} 重复归类（「${seenProg.get(pid)}」与「${name || "?"}」）——每程序恰归一方面`);
      else seenProg.set(pid, name || "?");
    }
  }
  for (const p of programs) if (!seenProg.has(String(p.id))) misses.push(`程序 ${p.id}（${p.事项名称 ?? ""}）未归入任何方面——全部程序须覆盖`);
  if (fixedGroups) {
    const want = new Map();
    for (const g of fixedGroups) for (const p of g.programs) want.set(String(p.id), g.方面名);
    for (const [pid, name] of seenProg) {
      if (want.has(pid) && want.get(pid) !== name) misses.push(`程序 ${pid} 归类「${name}」与 programs.json 审计重点方面定稿「${want.get(pid)}」不一致——定稿归类禁改`);
    }
    const wantNames = new Set(fixedGroups.map((g) => g.方面名));
    for (const n of names) if (!wantNames.has(n)) misses.push(`方面「${n}」不在 programs.json 审计重点方面定稿集内——定稿归类禁增改`);
  }
  return misses;
}

/** O3 投影 A1（骨架，plan-writer 串行全项目视野）：写全部章节，第三章含引言＋收口，方面小节位留唯一标记。
 *  二章风险研判＝重推理强顺序依赖，保留串行；回执 aspects（方面归类＋节头）＋gaps。上下文与 planPrompt 同源镜像。 */
export function planSkeletonPrompt({ projectRoot, runDir, facts, userNote, currentPlan, priorYears, analyzed, gaps, programs, domains = [], domainPlan = null, auditType = null, overview = [], registryMeta = [], fixedGroups = null }) {
  const lines = [
    `你是审计方案撰写员（plan-writer）。当前为 flow-v2 S2 方案骨架投影（O3 章节并行第一段）：程序清单已定稿（programs.json），你写方案骨架这一件——全部章节正文，但「审计重点及审计程序」章的**各审计重点方面小节不写**（由后续逐方面并行写手生成），你在方面小节应出现的位置留**唯一一行标记**：${PLAN_ASPECT_MARKER}。不写附表、不写 programs.json。`,
    `前置事实：审计通知书先行、初始资料清单已入册并派生 Excel 外发清单（S1，G2 审改）；本阶段基于"已到位"资料的实际阅读结论编制方案，必要分析、抽样依据全部并入本方案与附表。`,
    `项目事实：被审计单位：${facts.被审计单位}；审计范围：${facts.审计范围}；审计期间：${facts.审计期间}`,
    ...(auditType ? [`审计类型（AI 研判，随方案 G1 审）：${auditType.类型}——判断依据：${auditType.判断依据}；「一、项目概况」用人话写明审计类型与判断依据。`] : []),
    userNote ? `- 用户简短描述（可选输入，未经核实）：${userNote}` : `- 本轮无用户简短描述。`,
    ...(domains.length ? [
      `审计域划分（${domainPlan ? "AI 研判" : "审计范围显式链条（人工指定）"}，随方案一并交 G1 审）：`,
      ...domains.map((d) => {
        const e = domainPlan?.domains?.find((x) => String(x?.域名 ?? "").trim() === d);
        return e ? `- ${d}：覆盖${e.覆盖业务环节}；${e.风险权重 ? `风险权重：${e.风险权重}；` : ""}依据：${e.风险依据}；分域理由：${e.分域理由}` : `- ${d}`;
      }),
      `「审计重点及审计程序」的方面归类须与域划分对应，并用人话写明分域依据（为什么这么分）；域划分的调整意见随 G1 人工裁定，正文不得自行改域名。`,
    ] : []),
    ``,
    `已定稿程序清单（programs.json 的人读投影，编号/事项名称逐字一致，岗位对应关系及主责/协作关系不得改变）：`,
    ...programs.map((p) => `- ${p.id}《${p.事项名称}》（${humanReadableRole(p.责任角色)}）${p.风险依据 ? `——${String(p.风险依据).slice(0, 120)}` : ""}`),
    ``,
    `已实读资料及结论（摘要已随阅读回执落资料主清单，可回溯；引用时保留各件限定语）：`,
    ...analyzed.map((i) => `- ${i.itemId}《${i.name}》（${i.source ?? "未标注"}）：${String(i.summary ?? "").slice(0, 300)}`),
    ...(analyzed.length ? [] : [`- （暂无已分析资料——方案只能基于最小项目事实，必须在方案中如实声明分析缺口）`]),
    ...overviewLines(overview),
    KEY_MATERIAL_LINE,
    ``,
    ...(priorYears.length ? [
      `往年内部审计资料（可选输入，仅历史参照；主体/期间不同只作注明差异的参考，旧发现与整改声称不得当本期事实）：`,
      ...priorYears.map((p) => `- 《${p.name}》｜限制：${p.limit || "主体与期间限制待人工标注"}`),
      ``,
    ] : []),
    ...(currentPlan ? [
      `本期指定方案（用户经显式指令传入，模式 A 解析）：${currentPlan}`,
      `要求：解析为结构化程序并逐条核当前资料适用性；不适用的程序写明原因，不得照抄执行。`,
      ``,
    ] : []),
    ...(gaps.length ? [
      `以下资料已到位但实读失败（不得编造其内容；已在缺口清单留痕，回执 gaps 不必重复列）：`,
      ...gaps.map((g) => `- ${g.itemId}《${g.name}》：${g.reason}`),
      ``,
    ] : []),
    `资料缺口研判（元数据级，终版方案 §8）：对照审计范围与审计期间，从资料主清单元数据（下表全量：名称/类型/期间/状态）＋关键资料定位摘要判断缺哪类资料、缺哪个期间——只做元数据级判断，不为核缺口深读资料（深读核缺口归执行阶段）。`,
    ...(registryMeta.length ? [
      `资料主清单元数据（全量）：`,
      ...registryMeta.map((i) => `- ${i.itemId}《${i.name}》（${i.类型 || "类型未标注"}｜期间：${i.期间 || "未标注"}｜清单状态：${i.status}）`),
    ] : [`资料主清单当前无登记条目——缺什么资料据审计范围与期间判断，逐条列为建议。`]),
    `缺口只是建议，判定归 G1 人工确认：写进回执 gaps 数组，随《资料缺口清单》送审；确认前不入资料主清单——你不得自行登记或修改资料主清单（缺口判定与主清单更新归人审确认后执行）。`,
    ``,
    `产出一件（覆盖写）：${planSkeletonAbs(runDir)}——方案骨架（md 中间稿，不进交付目录），**纯人读文档**（任何人看到都能看懂，不依赖背景知识）。硬规矩：`,
    `① 结构通用、按审计项目灵活组织——几章、每章分析什么由你据项目灵活判断（集团已签发方案为参考式样，非固定模板）：一、项目概况与管控现状（从业务模式与管理链条出发写，资料数据仅作佐证引用）；二、业务风险点研判及审计目标（风险点逐条挂实读结论，人话写，每条附风险权重（核心/辅助）与所需证据深度；只研判被审计单位自身控制风险，第三方内部控制不列）；三、审计重点及审计程序（**本章只写引言「方面划分与依据」＋收口「程序总量与执行安排」，各审计重点方面小节留标记位不写**）；四、审计范围与期间；五、审计人员及计划安排（占位待人填实）。其余章节据项目灵活增设。`,
    `② 第三章引言须用人话写明方面归类与依据（为什么这么分、核心/辅助如何组织），收口写程序总量与执行安排；**方面小节位置只放唯一一行标记 ${PLAN_ASPECT_MARKER}，标记前后不得写任何方面小节正文**（写了拼接会重复）。标记必须恰好出现一次。`,
    `③ 机器内容一律不进正文：方法库/取舍纪律/方法编号（AM-xx）→ 附表 T11 或 programs.json 注记；关键数据照录 → 附表 T2—T6，正文只留引用句+至多三个最要害的数。`,
    `④ 禁机器词（机扫会扫）：轴→"资料/方面"；命中→"发现"；字段→"栏目"；禁"以 X 为输入""跑 J 规则""l1_text""366 处命中"式措辞；原始资料只用业务名（结算单/服务时间台账/社保证明/劳动合同/投标文件），禁路径。`,
    `⑤ 程序编号与事项名称照抄 programs.json 禁改名。${HUMAN_ROLE_RULE}`,
    `⑥ 禁元信息废话：不写"本方案处于草稿状态"式声明、不写"阅读须知"式提示、不写"配套说明"式自指文字——缺口单独成文件，方案正文只写方案本身。`,
    `⑦ 简历/人员类叙述必含"所学专业与岗位匹配"：专业与派驻岗位明显不搭即疑点，与学历/职称/证书真实性、承诺级别匹配并列。`,
    `资料不足或分析缺口存在时：逐条列缺口建议（缺什么、找谁要、影响哪些程序，元数据级判断），不得以空分析宣称方案完整、不得索要无关可选材料来阻断。`,
    ``,
    fixedGroups
      ? `方面归类已定稿（programs.json「审计重点方面」字段，禁改）：${fixedGroups.map((g) => `「${g.方面名}」覆盖 ${g.programs.map((p) => p.id).join("、")}`).join("；")}。回执 aspects 须照此分组（方面名逐字一致），并为每方面给出节头（### 开头、逐字含方面名、按你在第三章的编号序，如「### （二）${fixedGroups[0]?.方面名 ?? "方面名"}」）。`
      : `方面归类由你据本项目程序与风险灵活研判（方面数量与每方面覆盖什么不固定）：按风险权重组织——核心风险域成重点方面，辅助合规归辅助核查项，不因资料齐全升格为重点；每程序恰归一方面、全部程序须覆盖、方面名唯一。回执 aspects 给出每方面的 方面名／节头（### 开头、逐字含方面名、按第三章编号序）／程序（id 数组）。`,
    `完成后回复最后一行 JSON：`,
    `{"segment":"flow2-s2-plan-skeleton","aspects":[{"方面名":"","节头":"### （二）方面名","程序":["P01"]}],"gaps":[{"资料名":"","类型":"","期间":"","缺什么":"","找谁要":"","影响程序":""}],"done":true}`,
  ];
  return lines.join("\n");
}

/** O3 投影 A2（逐方面并行，section-writer write-only）：一个审计重点方面小节。lossless brief＝本方面程序全条目
 *  ＋证据切片＋域风险研判切片＋骨架前章全文（风险锚＋去重）＋他方面程序清单（仅编号名称划界）＋实读摘要＋写作硬规矩。
 *  节头逐字照抄骨架给定；粗写方向＋风险依据，不写逐条明细（执行细节引用附表 T13）。 */
export function planSectionPrompt({ projectRoot, runDir, facts, aspect, items, frontText, otherAspects = [], analyzed = [], riskLines = [], rulesDir = DEFAULT_RULES_DIR }) {
  const list = Array.isArray(items) ? items : [];
  const pids = list.map((it) => String(it.program.id));
  const sourcesText = list.map((it) => JSON.stringify({ 程序: it.program.id, 事项名称: it.program.事项名称, 证据切片: (it.sources ?? []).map((s) => ({ 域: s.域, 事项名称: s.事项名称, 候选: s.candidate })) }, null, 1)).join("\n");
  const rules = inlineRulesFor({ rulesDir, texts: [JSON.stringify(list.map((it) => it.program)), sourcesText, ...riskLines] });
  return assembleWriterBrief({
    objective: `为审计重点方面「${aspect.方面名}」写方案第三章的一个方面小节（md 片段，独立文件）——只写本方面，不写其他方面、不写方案其他章节、不写附表与 programs.json（整件拼接与抛光归 runner）。`,
    facts: `被审计单位：${facts.被审计单位 ?? "未记载"}；审计范围：${facts.审计范围 ?? "未记载"}；审计期间：${facts.审计期间 ?? "未记载"}。`,
    inputs: [
      `本方面程序清单：${pids.join("、")}`,
      `节头（首行逐字照抄，禁改）：${aspect.节头}`,
      `本方面程序骨架（编号/事项名称/责任角色照抄，禁改名）：${JSON.stringify(list.map((it) => it.program))}`,
      `逐程序证据切片（合并来源对应分域候选原文——风险依据/核查方向/预期证据从这里取）：`,
      sourcesText,
      ...(riskLines.length ? [`本方面相关域风险研判（风险锚，挂实读结论）：`, ...riskLines] : []),
      `方案骨架前章全文（第一/二章等已定稿——风险研判锚点；本节措辞须与之衔接，**重复的风险叙述/数据/修饰一律不再复述**，只写本方面独有的重点与方向）：`,
      String(frontText ?? "").slice(0, 16000),
      ...(otherAspects.length ? [`他方面程序清单（仅编号与名称，供划界去重——**不得展开他方面内容、不得重复他方面风险叙述**）：`, ...otherAspects.map((a) => `- 「${a.方面名}」：${a.programs.map((p) => `${p.id}《${p.事项名称}》`).join("、")}`)] : []),
      ...(analyzed.length ? [`已实读资料定位摘要（引用保留限定语）：`, ...analyzed.map((i) => `- ${i.itemId}《${i.name}》：${String(i.summary ?? "").slice(0, 300)}`)] : []),
    ],
    rules: rules.lines,
    gateCriteria: [
      `方面节受理闸（逐节机检，拼接前复查同判据）：首行节头逐字＝「${aspect.节头}」；本节须覆盖本方面每程序（编号 ${pids.join("、")} 或事项名称至少出现其一，对齐闸同口径）；正文 ≤${PLAN_SECTION_MAX_CHARS} 字符、非空行 ≤${PLAN_SECTION_MAX_LINES} 行；缺任一即不合格回修。`,
      `长度/格式预算（治膨胀保实质）：粗写方向＋风险依据，每程序一行概述或一张小 pipe 表；禁逐条明细、禁机械操作步骤、禁阈值表、禁散文叙事膨胀；编号辨析／误认风险／三方核验等实质关注点保留。`,
      ...COMPLETION_CRITERIA_LINES,
    ],
    ownedPaths: [
      `产物文件：${planSectionAbs(runDir, aspect.idx)}`,
      `写入方式：write 工具覆盖写本方面这一个节文件；只许写上面这一个文件，不写其他任何文件。`,
    ],
    outputSpec: [
      `一个方面小节（md 片段）。首行节头逐字＝「${aspect.节头}」。正文**按审计重点方面粗写**：本方面查什么方向／为什么查（风险依据，挂实读结论）／大致思路；核心风险域写重点、辅助合规写辅助核查项，不因资料齐全升格为重点。`,
      `每程序用业务语言概述（编号＋事项名称照抄 programs.json），执行细节一律引用附表——写「执行明细见附表 T13」式引用句（禁带 .xlsx 格式名，机扫会拦），**不写逐条明细、不写机械操作步骤、不写阈值表**（怎么查由执行 agent 自主判断）。`,
      `机器内容不进正文：方法编号（AM-xx）/取舍纪律→附表 T11；关键数据照录→附表 T2—T6，正文只留引用句+至多三个最要害的数。`,
      `禁机器词（机扫会扫）：轴→"资料/方面"；命中→"发现"；字段→"栏目"；禁"以 X 为输入""跑 J 规则""l1_text"式措辞；原始资料只用业务名，禁路径。${HUMAN_ROLE_RULE}`,
      `禁元信息废话（不写"本节处于草稿"式声明/阅读须知/配套说明）；与前章及他方面重复的风险叙述/数据/修饰不再复述（拼接后有独立抛光去重，但本节先自守边界）。`,
    ],
    acceptance: [
      `硬规矩：① 数字必带分母；② 禁机器词同方案口径；③ 表一律 markdown pipe 表（表头一行、分隔行 |---|）；④ 程序编号与事项名称照抄禁改名；⑤ 本节覆盖本方面全部程序。`,
      `回执最后一行 JSON：{"segment":"flow2-s2-plan-section","aspect":"${aspect.方面名}","programs":${list.length},"done":true}——programs＝本方面程序数，计数闭合。`,
    ],
    stop: stopLines("write（写产物 md 件，唯一写通道）＋ contact_supervisor（受阻移交）"),
  });
}

/** 方面节受理闸（拼接前复查同判据）：节头逐字＋覆盖本方面每程序＋长度预算。返回缺项清单（空＝合格）。 */
export function planSectionMisses(text, aspect) {
  const misses = [];
  const t = String(text ?? "");
  const head = t.split(/\r?\n/).find((l) => l.trim());
  if (head !== String(aspect.节头).trim()) misses.push(`方面「${aspect.方面名}」节头与骨架给定不一致（须首行逐字「${aspect.节头}」）`);
  for (const p of aspect.programs ?? []) {
    if (!t.includes(String(p.id)) && !(p.事项名称 && t.includes(String(p.事项名称)))) misses.push(`方面「${aspect.方面名}」节未覆盖程序 ${p.id}（${p.事项名称 ?? ""}）`);
  }
  if (t.length > PLAN_SECTION_MAX_CHARS) misses.push(`方面「${aspect.方面名}」节正文 ${t.length} 字超长度预算 ${PLAN_SECTION_MAX_CHARS}——粗写方向，精简措辞保实质`);
  const lines = t.split(/\r?\n/).filter((l) => l.trim()).length;
  if (lines > PLAN_SECTION_MAX_LINES) misses.push(`方面「${aspect.方面名}」节非空行 ${lines} 超格式预算 ${PLAN_SECTION_MAX_LINES}——禁散文叙事膨胀`);
  return misses;
}

/** O3 方案拼接（纯代码，零模型）：骨架按唯一标记劈开＋方面节按序插入＋移除标记。缺件/标记非唯一拒拼（fail-closed）。 */
export function assemblePlanMd({ skeletonText, sections }) {
  const skel = String(skeletonText ?? "");
  const parts = skel.split(PLAN_ASPECT_MARKER);
  if (parts.length !== 2) throw gateFail(`方案拼接 FAIL：骨架标记 ${PLAN_ASPECT_MARKER} 须恰好出现一次（实 ${parts.length - 1} 次）`);
  if (!parts[0].trim()) throw gateFail("方案拼接 FAIL：骨架标记前正文为空");
  const body = [];
  for (const sec of sections ?? []) {
    if (!String(sec ?? "").trim()) throw gateFail("方案拼接 FAIL：缺方面节（空件）——不以缺节件过闸");
    body.push(String(sec).trim());
  }
  return [parts[0].trimEnd(), "", ...body.flatMap((b) => [b, ""]), parts[1].trimStart()].join("\n").replace(/\n{3,}/g, "\n\n");
}

/** O3 投影 A3（独立抛光，plan-writer）：拼接件跨方面去重/接缝顺接/术语统一。不靠写手互看前章——
 *  抛光在拼接后独立做。禁删程序编号/事项名称、禁增事实数字、禁改章节结构与节头。抛光后对齐闸/HRC 整件照跑。 */
export function planPolishPrompt({ runDir, programs }) {
  return [
    `你是审计方案撰写员（plan-writer）。当前为 flow-v2 S2 方案抛光（O3 章节并行第三段）：方案骨架与各审计重点方面小节已由 runner 拼接成整件 ${planDraftAbs(runDir)}。你只做**独立去重抛光**这一件——只许改这一个文件，禁动 programs.json、附表与任何部件文件。`,
    `先 read ${planDraftAbs(runDir)} 全文，再覆盖写回同一路径。抛光范围（仅限这些，其余一字不动）：`,
    `① 跨方面/跨章节重复的风险叙述、数据引用、修饰语去重（同一事实只留最恰当的一处，其余删或改为引用）；`,
    `② 骨架与方面节、方面节之间的接缝顺接（过渡句、指代一致、术语统一）；`,
    `③ 明显的措辞冗余精简（保审计实质，不砍编号辨析/误认风险/三方核验等关注点）。`,
    `硬约束（违反即不合格，对齐闸/人读机扫整件复查）：`,
    `——**不得删除或改写任何程序编号与事项名称**（已定稿程序清单 ${programs.length} 条须全部仍在正文，编号/名称照抄 programs.json）；`,
    `——不得新增事实、数字、风险结论（抛光只去重顺接，不补写分析）；不得改章节结构、章节标题与方面节头；`,
    `——禁机器词同方案口径（轴→资料/方面、命中→发现、字段→栏目；禁路径/格式名/内部编号/版本运行号）；禁元信息废话；`,
    `——执行细节仍引用附表 T13，不在正文展开逐条明细。`,
    `改完落盘原文件。回执最后一行 JSON：{"segment":"flow2-s2-plan-polish","done":true}`,
  ].join("\n");
}

// ── O3 附表基底独立表拆分（agg 跨域聚合全量视野 ∥ data/cov/matrix/policy 独立表 write-only）──
const APP_BASE_HARD_RULES = `硬规矩：① 数字必带分母；② 证件号在附表中完整保留不掩码（追溯核对需要）；③ 禁机器词同方案口径（轴→资料/方面、命中→发现、字段→栏目；禁路径/格式名/内部编号，机扫会扫）；④ 表一律 markdown pipe 表（表头一行、分隔行 |---|）；⑤ 只写本部件指定的 T 节，其余 T 节一律不写（写了拼接会重复/缺号）。`;
const compactCandidates = (domainDocs) => [...domainDocs.values()].flatMap((d) => (d?.程序候选 ?? []).map((c) => ({ 域: d.domain, 事项名称: c.事项名称, 风险权重: c.风险权重, 责任角色: c.责任角色, 风险依据: c.风险依据 })));
const riskLinesOf = (domainDocs) => [...domainDocs.values()].flatMap((d) => (d?.风险研判 ?? []).map((r) => `- 【${d.domain}】${r.风险点}（依据 ${r.依据}；权重 ${r.风险权重 ?? "未标注"}；证据深度 ${r.证据深度 ?? "未标注"}）`));

/** O3 投影 B1 部件派单：agg＝audit-scientist 全量视野（读域文件，T9/T11 跨域聚合串行）；
 *  其余＝section-writer write-only（inline 切片，零探索）。每部件写独立 md 件，runner 按 T 号闭合拼接。 */
export function appBasePartPrompt({ group, projectRoot, runDir, facts, programs, domainFiles, domainDocs, analyzed, domains = [], domainPlan = null, registryMeta = [], gaps = [], overview = [], policyLines = [], publishSources }) {
  const sourceMode = typeof publishSources === "function" && ["data", "matrix7", "matrix8"].includes(group.key);
  const tables = group.tables;
  const tList = tables.map((n) => `T${n}`).join("、");
  const outAbs = appBasePartAbs(runDir, group.key);
  const factsLine = `项目事实：被审计单位：${facts.被审计单位 ?? "未记载"}；审计范围：${facts.审计范围 ?? "未记载"}；审计期间：${facts.审计期间 ?? "未记载"}。`;
  const progLines = programs.map((p) => `- ${p.id}《${p.事项名称}》（${humanReadableRole(p.责任角色)}）——${sourceMode ? String(p.风险依据 ?? "") : String(p.风险依据 ?? "").slice(0, 120)}`);
  const analyzedLines = analyzed.map((i) => `- ${i.itemId}《${i.name}》（${i.source ?? "未标注"}）：${String(i.summary ?? "").slice(0, 300)}`);
  if (group.fullView) {
    return [
      `你是审计科学员（audit-scientist）。当前为 flow-v2 S2 附表基底聚合部件（O3）：只写 ${tList} 这两节——**T9 金额与口径异常汇总／T11 方法取舍对账与执行口径是跨域聚合，须全量视野对账，不得只凭单域下结论**。不写方案正文、不写 programs.json、不写其余 T 节（T1–T8/T10/T12 由其他并行部件写，T13/T14/T15 另有来源，整件拼接归 runner）。`,
      factsLine,
      ...(domains.length ? [`审计域划分（${domainPlan ? "AI 研判产物" : "审计范围显式链条（人工指定）"}）：`, ...domains.map((d) => `- ${d}`)] : []),
      `已定稿程序清单（编号/事项名称禁漂移）：${HUMAN_ROLE_RULE}`,
      ...progLines,
      `分域分析结论（全量 inline 紧凑切片，T9 金额汇总/T11 方法取舍的跨域对账原料；结论限长保实质、数字带分母，依据留 itemId＋关键短语，全文见域文件可选择性 read）：`,
      ...[...domainDocs.values()].flatMap((d) => (d?.分析结论 ?? []).map((c) => `- 【${d.domain}】${String(c.结论 ?? "").slice(0, 400)}（依据 ${String(c.依据 ?? "").slice(0, 150)}）`)),
      `分域风险研判（全量 inline 紧凑切片，风险点×依据线索，限长防上下文膨胀）：`,
      ...[...domainDocs.values()].flatMap((d) => (d?.风险研判 ?? []).map((r) => `- 【${d.domain}】${String(r.风险点 ?? "").slice(0, 200)}（依据 ${String(r.依据 ?? "").slice(0, 200)}；权重 ${r.风险权重 ?? "未标注"}）`)),
      `域产物文件路径（inline 结论已够跨域对账——**不要逐一全读域文件：8 域合计数十万字会超上下文致任务失败（实测 agg done:false 根因）**；仅对存疑结论选择性 read 单个域文件核实）：`,
      ...domainFiles.map((f) => `- ${f}`),
      `已实读资料定位摘要：`,
      ...analyzedLines,
      `产出一件（覆盖写）：${outAbs}——附表聚合部件（md 中间稿，只含 ${tList}）。结构严格如下（渲染器按 ## 节转 Excel sheet，禁改格式）：`,
      `## T9 金额与口径异常汇总`,
      `（跨域金额/口径异常逐条汇总，数字带分母，异常挂依据 itemId；pipe 表）`,
      `## T11 方法取舍对账与执行口径`,
      `（方法库取舍纪律/方法编号 AM-xx 的对账与执行口径，跨域对账；pipe 表）`,
      `**分步写产物（治单轮超长生成撞 maxTokens 截断——实测 agg 单轮推理＋输出≈10万 token 被截断 done:false，社区同款通病）**：第一步只构思并 write ## T9 节落盘 ${outAbs}；第二步 read 回该文件、追加 ## T11 节后 write 整件。每步聚焦一节、独立一轮生成，**禁单轮一次性构思＋生成两节大表**；每节 pipe 表只列实质异常/取舍要点（数字带分母、挂依据 itemId），不铺陈全量明细。两节齐备且自查无截断后才回执 done:true。`,
      APP_BASE_HARD_RULES,
      `回执最后一行 JSON：{"segment":"flow2-s2-app-base-part","key":"${group.key}","tables":${tables.length},"done":true}`,
    ].join("\n");
  }
  // write-only 独立表部件：inline 切片（lossless，零探索）
  const inputs = [`本部件只写节：${tList}（节号逐字，禁写其余 T 节）`, factsLine];
  let specLines = [];
  if (group.key === "data") {
    inputs.push(`分域风险研判（全量，关键数据照录的原料）：`, ...riskLinesOf(domainDocs));
    inputs.push(`分域分析结论（全量，数字带分母照录）：`, ...[...domainDocs.values()].flatMap((d) => (d?.分析结论 ?? []).map((c) => `- 【${d.domain}】${c.结论}（依据 ${c.依据}）`)));
    inputs.push(`分域程序候选（紧凑切片：事项名称/风险权重/责任角色/风险依据）：${JSON.stringify(compactCandidates(domainDocs), null, 1)}`);
    inputs.push(`已实读资料定位摘要：`, ...analyzedLines);
    specLines = [
      `## T2—T6 关键数据照录：每表一张 pipe 表，共 5 节（## T2 …／## T3 …／## T4 …／## T5 …／## T6 …，节标题据本项目关键数据据实命名）。把分域分析结论/风险研判里的关键数据（金额/单价/数量/期间/基准条款）**照录**成表，数字必带分母，保留限定语与依据 itemId；不重新计算、不编造、不掩码证件号。`,
      `五节按本项目关键数据类别灵活组织（如结算单关键记载/单价基准对照/人员交叉/服务量台账/约定基准条款），每节一张 pipe 表＋一句分母说明。`,
      `**分步写（治单轮写5表撞 maxTokens 截断——实测 data 单轮 done:false 连败，与 agg 同族通病）**：先 write ## T2 节落盘 ${outAbs}；再 read 回该文件、追加 ## T3 节后 write 整件；依此 T4→T5→T6 逐表追加。**每轮只构思＋生成新增的一表**，已写节 read 回照抄不重构思，禁单轮一次性构思＋生成5表。每表 pipe 表只照录实质关键数据（数字带分母、挂依据 itemId），不铺陈全量。五节齐备且自查无截断后才回执 done:true。`,
    ];
  } else if (group.key === "cov") {
    inputs.push(`已定稿程序清单（T10 缺口影响映射按此对齐）：${HUMAN_ROLE_RULE}`, ...progLines);
    inputs.push(`资料主清单元数据（全量，T1 覆盖照录原料）：`, ...registryMeta.map((i) => `- ${i.itemId}《${i.name}》（${i.类型 || "类型未标注"}｜期间：${i.期间 || "未标注"}｜清单状态：${i.status}）`));
    inputs.push(`已实读资料定位摘要（T1 阅读覆盖原料）：`, ...analyzedLines);
    inputs.push(...overviewLines(overview));
    if (gaps.length) inputs.push(`实读失败资料（T10 缺口映射）：`, ...gaps.map((g) => `- ${g.itemId}《${g.name}》：${g.reason}`));
    specLines = [
      `## T1 资料到位与阅读覆盖：按资料类别照录主清单登记条目数/实际份数/到位状态/阅读覆盖/阅读方式/覆盖期间（pipe 表＋分母说明）；登记条目与实际份数差异如实注明原因，阅读覆盖率带分母。`,
      `## T10 资料缺口与程序影响映射：逐条缺口（缺什么/期间/影响哪些程序编号/找谁要）pipe 表；缺口只是建议判定归 G1 人审，影响程序须照抄 programs.json 编号。`,
    ];
  } else if (group.key === "matrix7" || group.key === "matrix8") {
    // matrix7 紧凑程序切片（2026-12-09 真实项目实案：全量 programs JSON 55K＋风险全量 55K=115K 字符派单，
    // qwen3.8-max 两轮思考烧穿 maxTokens 截断停线）：T7 只需编号/事项/风险依据/合并来源做覆盖映射，
    // 步骤级明细与 T7 无关；matrix8 保持全量（其派单已成功，改输入会换号重派浪费已完成件）。
    if (group.key === "matrix7") {
      const compactPrograms = programs.map((p) => ({ id: p.id, 事项名称: p.事项名称, 风险依据: String(p.风险依据 ?? "").slice(0, 150), 合并来源: p.合并来源, 责任角色: p.责任角色 }));
      inputs.push(`已定稿程序清单（紧凑切片：编号/事项名称/风险依据摘要/合并来源/责任角色，覆盖映射够用；编号与事项名称照抄禁漂移）：${JSON.stringify(compactPrograms, null, 1)}`);
    } else {
      inputs.push(`已定稿程序清单（全量条目，逐行对齐）：${JSON.stringify(programs, null, 1)}`);
    }
    if (group.key === "matrix7") {
      // 风险依据限长（同上实案）：T7 依据列引制度条款线索即可，超长依据截断显式标注，全量在域文件可溯。
      const riskLines = [...domainDocs.values()].flatMap((d) => (d?.风险研判 ?? []).map((r) => {
        const basis = String(r.依据 ?? "");
        const capped = !sourceMode && basis.length > 300 ? `${basis.slice(0, 300)}…〔依据截断，全文见域分析件〕` : basis;
        return `- 【${d.domain}】${r.风险点}（依据 ${capped}；权重 ${r.风险权重 ?? "未标注"}；证据深度 ${r.证据深度 ?? "未标注"}）`;
      }));
      inputs.push(`分域风险研判（全量，T7 风险×程序覆盖原料）：`, ...riskLines);
      specLines = [
        `## T7 风险点与程序覆盖对照表：每条域风险点一行——风险点/依据/风险权重/覆盖程序编号（照抄 programs.json，按合并来源与风险依据对应）/覆盖说明（pipe 表）；未覆盖风险如实标缺口，不硬凑。`,
        `**分步写（治 T7 大表撞 maxTokens 截断——实测 matrix7 stopReason=length 部件未落盘，与 agg 同族）**：先 write 表头＋首批风险行（约前 1/3）落盘 ${outAbs}；再 read 回该文件、追加其余风险行后 write 整件，行多可再分一轮。**每轮只构思＋生成新增行**，已写行 read 回照抄不重构思，禁单轮构思＋生成全表。每风险点一行（覆盖程序编号照抄 programs.json），未覆盖如实标缺口。全表齐备且自查无截断后才回执 done:true。`,
      ];
    } else {
      inputs.push(`分域程序候选（紧凑切片：域/事项名称/风险权重/责任角色，T8 合并来源对照原料）：${JSON.stringify(compactCandidates(domainDocs), null, 1)}`);
      specLines = [
        `## T8 程序与审计域及合并来源覆盖对照表：每程序一行——程序号/事项名称/所属审计域/合并来源候选/风险权重/主责岗/责任角色（含协作岗，照录候选）/前置依赖（pipe 表）；程序号与事项名称照抄禁改名，责任角色按中文岗位名。${HUMAN_ROLE_RULE}`,
      ];
    }
  } else if (group.key === "policy") {
    const traces = Array.isArray(domainPlan?.检索留痕) ? domainPlan.检索留痕 : [];
    inputs.push(`分域研判检索留痕（T12 照录原料）：${JSON.stringify(traces, null, 1)}`);
    if (policyLines.length) inputs.push(`制度适用性状态（C08 机核留痕）：`, ...policyLines);
    inputs.push(`分域风险研判依据（制度引用线索）：`, ...riskLinesOf(domainDocs));
    specLines = [
      `## T12 制度依据检索记录：照录分域阶段检索主题/检索词/检索范围/检索结果/适用性结论与处理方式（pipe 表）；检索结果按业务语言记载，零命中如实记录；未经确认适用性的制度不引用具体条款编号，只列资料需求。`,
    ];
  }
  const sourceRefs = sourceMode ? publishSources(group.key, inputs) : [];
  const briefInputs = sourceMode
    ? [`原料目录（按顺序逐份读取，保留原文及限定语）：`, ...sourceRefs.map(({ file, sha256 }) => `- ${file}｜sha256=${sha256}`)]
    : inputs;
  return assembleWriterBrief({
    objective: `写附表基底部件「${group.key}」：只含 ${tList} 节（md 片段，独立文件）——不写方案正文、不写 programs.json、不写其余 T 节（整件按 T 号拼接归 runner）。`,
    facts: factsLine,
    inputs: briefInputs,
    rules: [],
    gateCriteria: [
      `部件受理闸（机检，拼接前复查）：文件含且仅含本部件节号 ${tList}（## T<号> 节头），每节非空；缺号/写他节即不合格回修。整件拼接须 T1—T12 各恰一次（闭合闸）。`,
      ...COMPLETION_CRITERIA_LINES,
    ],
    ownedPaths: [`产物文件：${outAbs}`, (group.key === "data" || group.key === "matrix7")
      ? `写入方式：分步 write 覆盖写本部件这一个文件——先 write 首批节/行落盘，再 read 回该文件追加后续节/行后 write 整件（每轮只构思新增部分，治单轮超长生成撞 maxTokens 截断）；只许写上面这一个文件。每次 write 参数仍必须是单个完整 JSON 对象：全部正文都在 content 字符串值内，闭合括号后禁止再输出任何字符。`
      : `写入方式：write 工具覆盖写本部件这一个文件；只许写上面这一个文件。write 参数必须是单个完整 JSON 对象：全部正文都在 content 字符串值内，闭合括号后禁止再输出任何字符（长表也一次写完整 JSON，不要中途闭合后续写）。`],
    outputSpec: [...specLines, APP_BASE_HARD_RULES],
    acceptance: [`回执最后一行 JSON：{"segment":"flow2-s2-app-base-part","key":"${group.key}","tables":${tables.length},"done":true}——tables＝本部件节数。`],
    stop: stopLines(sourceMode ? "read（只读已列原料和自身部件）＋ write（写产物）＋ contact_supervisor（受阻移交）" : "write（写产物 md 件，唯一写通道）＋ contact_supervisor（受阻移交）", { canRead: sourceMode }),
  });
}

/** Publish immutable input slices under run-local content-addressed names. */
export function publishAppBaseSources(runDir, key, inputs, chunkChars = 16000) {
  if (!["data", "matrix7", "matrix8"].includes(key)) throw new Error("未知附表原料部件");
  if (!Number.isSafeInteger(chunkChars) || chunkChars < 1) throw new Error("附表原料分片容量无效");
  const dir = join(resolve(runDir), MID_DIR, "附表-base-原料");
  mkdirSync(dir, { recursive: true });
  const source = inputs.join("\n");
  const refs = [];
  // Split at code-point boundaries so UTF-8 text is preserved.
  const chars = Array.from(source);
  for (let offset = 0; offset < chars.length; offset += chunkChars) {
    const bytes = Buffer.from(chars.slice(offset, offset + chunkChars).join(""), "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const file = join(dir, `${key}-${sha256}.md`);
    try { writeFileSync(file, bytes, { flag: "wx" }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    if (!readFileSync(file).equals(bytes)) throw new Error(`附表原料身份不一致：${file}`);
    refs.push({ file, sha256 });
  }
  return refs;
}

/** 附表基底部件受理闸：文件含且仅含本部件节号，每节非空。返回缺项清单（空＝合格）。 */
export function appBasePartMisses(text, tables) {
  const misses = [];
  const t = String(text ?? "");
  const heads = [...t.matchAll(/^##\s+T(\d+)(?=\s|$)/gm)].map((m) => Number(m[1]));
  const want = new Set(tables);
  for (const n of tables) if (!heads.includes(n)) misses.push(`基底部件缺 T${n} 节`);
  for (const n of heads) if (!want.has(n)) misses.push(`基底部件多写 T${n} 节（本部件只许 ${tables.map((x) => `T${x}`).join("、")}）`);
  if (new Set(heads).size !== heads.length) misses.push("基底部件节号重复");
  return misses;
}

/** O3 附表基底拼接（纯代码，零模型）：各部件按 ## 节解析→T1—T12 各恰一次闭合闸→按号序拼接＋# 方案附表。
 *  缺号/重号/多号拒拼（fail-closed）。parts＝Map(key→text)。 */
export function assembleAppBaseMd(parts) {
  const byNum = new Map();
  for (const [key, text] of parts) {
    const t = String(text ?? "");
    if (!t.trim()) throw gateFail(`附表基底拼接 FAIL：部件 ${key} 缺失或为空`);
    const secs = t.split(/(?=^##\s+T\d+)/m).filter((s) => /^##\s+T\d+/.test(s));
    if (!secs.length) throw gateFail(`附表基底拼接 FAIL：部件 ${key} 无 T 节`);
    for (const s of secs) {
      const n = Number(/^##\s+T(\d+)/.exec(s)[1]);
      if (byNum.has(n)) throw gateFail(`附表基底拼接 FAIL：T${n} 节重复（部件 ${key} 与他件）`);
      byNum.set(n, s.trim());
    }
  }
  const missing = [];
  for (let n = 1; n <= 12; n++) if (!byNum.has(n)) missing.push(`T${n}`);
  if (missing.length) throw gateFail(`附表基底拼接 FAIL：缺节 ${missing.join("、")}（T1—T12 须各恰一次）`);
  const extra = [...byNum.keys()].filter((n) => n < 1 || n > 12);
  if (extra.length) throw gateFail(`附表基底拼接 FAIL：越界节号 ${extra.map((n) => `T${n}`).join("、")}`);
  const ordered = [...byNum.keys()].sort((a, b) => a - b).map((n) => byNum.get(n));
  return ["# 方案附表", "", ...ordered.flatMap((s) => [s, ""])].join("\n");
}

/** FIFO 计数信号量：投影段会话总槽（plan＋base＋T13 池共享 WRITE_CONCURRENCY），守 429 甜点。
 *  槽满排队（不拒派）；释放时槽直接移交队首等待者。 */
export function makeSemaphore(n) {
  let free = n;
  const waiters = [];
  return {
    async run(fn) {
      if (free > 0) free--;
      else await new Promise((r) => waiters.push(r));
      try { return await fn(); } finally {
        const next = waiters.shift();
        if (next) next();
        else free++;
      }
    },
  };
}

// P1-c：闭合闸判据作为数据（brief inline，与下方 s2UnitsClosureGate 实际检查一一对应——判据单源，改闸须同步这里）。
export const UNITS_CLOSURE_CRITERIA_LINES = [
  `闭合闸（机器扫描，逐条须过）：单元号格式 P程序号-U序号；单元号命名空间＝所属程序号；所属程序名称逐字照抄 programs.json；不得有孤儿单元（所属程序不在清单内）；每程序至少 1 单元（N 程序须全收）；前置依赖不得悬空（单元号须在单元清单内、程序号须在程序清单内）；写手回执单元计数须与合成计数一致（缺计数 fail-closed）。`,
];
/** 执行单元闭合闸（P1-a 新增，并发拼接安全网；旧闸一道不减）：
 *  单元号格式/命名空间=programId/所属程序名称照抄/孤儿单元/每程序≥1 单元/悬空依赖/回执计数闭合。
 *  counts：{pid: 写手回执单元数}（null 跳过计数核对）。 */
export function s2UnitsClosureGate(units, programs, counts = null) {
  const misses = [];
  const idSet = new Set((programs ?? []).map((p) => String(p.id)));
  const nameOf = new Map((programs ?? []).map((p) => [String(p.id), String(p.事项名称)]));
  const unitIds = new Set((units ?? []).map((u) => String(u?.unitId)));
  const perProg = new Map();
  for (const u of units ?? []) {
    const uid = String(u?.unitId ?? "");
    const pid = String(u?.programId ?? "");
    if (!/^P\d+-U\d+$/.test(uid)) misses.push(`${uid || "?"}：单元号非法（须 P程序号-U序号）`);
    if (!idSet.has(pid)) misses.push(`${uid || "?"}：所属程序 ${pid || "（空）"} 不在 programs.json 清单内（孤儿单元）`);
    else {
      if (!uid.startsWith(`${pid}-`)) misses.push(`${uid}：单元号命名空间与所属程序 ${pid} 不一致`);
      if (String(u?.所属程序名称 ?? "") !== nameOf.get(pid)) misses.push(`${uid}：所属程序名称与 programs.json 不一致（须照抄「${nameOf.get(pid)}」）`);
      perProg.set(pid, (perProg.get(pid) ?? 0) + 1);
    }
    for (const d of u?.前置依赖 ?? []) {
      const s = String(d);
      if (/^P\d+-U\d+$/.test(s) && !unitIds.has(s)) misses.push(`${uid}：前置依赖悬空（${s} 不在单元清单内）`);
      else if (/^P\d+$/.test(s) && !idSet.has(s)) misses.push(`${uid}：前置依赖悬空（${s} 不在程序清单内）`);
    }
  }
  for (const p of programs ?? []) if (!perProg.has(String(p.id))) misses.push(`${p.id}：无执行单元（每程序至少 1 单元，N 程序须全收）`);
  if (counts) for (const [pid, n] of Object.entries(counts)) {
    const actual = perProg.get(pid) ?? 0;
    if (!Number.isFinite(n)) misses.push(`${pid}：写手回执缺 units 计数（须报单元数，计数闭合无从核对）`);
    else if (actual !== n) misses.push(`${pid}：单元计数不闭合（写手回执 ${n} ≠ 合成 ${actual}）`);
  }
  return misses;
}

/** 基准/闭合缺项归程序（退件只重派命中程序）：misses 前缀＝unitId（Pnn-Um·字段：/Pnn-Um：）或 pid（Pnn：）。 */
export const missProgramId = (m) => /^(P\d+)(?:-U\d+)?[·：]/.exec(String(m))?.[1] ?? null;
/** runner 侧单元定稿（P1-c 简化，确定性零模型）：按 programs 序读各写手独立文件 → 拼接 → 原子写 units.json。
 *  安全网不减（原 compose 判据）：坏文件/缺非空数组/缺 id/跨文件重复 id/全空 一律拒收，失败旧件不动。
 *  原子写 tmp→fsync→rename（与 json_write/json-artifact 同口径）；回执含 count/sha256/逐文件 manifest。 */
function assembleUnitsFromFiles({ files, outAbs, arrayKey, idKey }) {
  const items = [];
  const seen = new Set();
  const manifest = [];
  for (const abs of files) {
    let doc = null;
    try { doc = JSON.parse(readFileSync(abs, "utf-8")); } catch (e) { throw gateFail(`单元定稿 FAIL（${basename(outAbs)}）：独立文件不可解析（${basename(abs)}）：${String(e.message).slice(0, 200)}`); }
    const arr = doc?.[arrayKey];
    if (!Array.isArray(arr)) throw gateFail(`单元定稿 FAIL（${basename(outAbs)}）：独立文件缺 ${arrayKey} 数组（${basename(abs)}）`);
    // 空数组允许（该程序无单元→闭合闸「无执行单元」拦截并定向回修；全空才在下方拒收）
    for (const it of arr) {
      const id = String(it?.[idKey] ?? "");
      if (!id) throw gateFail(`单元定稿 FAIL（${basename(outAbs)}）：条目缺 ${idKey}（${basename(abs)}）`);
      if (seen.has(id)) throw gateFail(`单元定稿 FAIL（${basename(outAbs)}）：重复 ${idKey}=${id}（${basename(abs)}）——跨程序文件 id 须全件唯一`);
      seen.add(id);
      items.push(it);
    }
    manifest.push({ file: basename(abs), count: arr.length });
  }
  if (!items.length) throw gateFail(`单元定稿 FAIL（${basename(outAbs)}）：全空（无单元）`);
  const bytes = JSON.stringify({ [arrayKey]: items }, null, 1);
  mkdirSync(dirname(outAbs), { recursive: true });
  const tmp = `${outAbs}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try { writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, outAbs);
  return { ok: true, op: "assemble", out: outAbs, arrayKey, count: items.length, files: files.length, sha256: createHash("sha256").update(bytes).digest("hex"), manifest };
}

/** 方案回执缺口 → 缺口建议记录（终版方案 §8）：结构化对象（资料名/类型/期间/缺什么/找谁要/影响程序）
 *  与旧文本形态都收；空名丢弃。kind=资料缺口建议——只是建议，判定归 G1 人审，确认前不入主清单。 */
export function normalizePlanGaps(raw) {
  return (Array.isArray(raw) ? raw : []).map((g) => {
    if (g && typeof g === "object") {
      const name = String(g.资料名 ?? g.name ?? "").trim();
      if (!name) return null;
      return { itemId: null, kind: "资料缺口建议", name,
        类型: String(g.类型 ?? "").trim(), 期间: String(g.期间 ?? "").trim(),
        reason: String(g.缺什么 ?? g.detail ?? "").trim() || "方案自报缺口",
        next: String(g.找谁要 ?? "").trim() || null,
        影响程序: String(g.影响程序 ?? "").trim() };
    }
    const name = String(g ?? "").trim();
    return name ? { itemId: null, kind: "资料缺口建议", name, 类型: "", 期间: "", reason: "方案自报缺口", next: null, 影响程序: "" } : null;
  }).filter(Boolean);
}

/** 缺口清单：人读件（完整句）——建议稿，判定归 G1 人审（终版方案 §8）。
 *  沟通件 md 落 projectRoot/analysis/，不进交付目录（2026-11-25 裁定：deliverables/ 只出 Word/Excel）。 */
function writeGapFile(projectRoot, gaps) {
  mkdirSync(join(projectRoot, "analysis"), { recursive: true });
  const p = join(projectRoot, GAP_REL);
  const proposals = gaps.filter((g) => g.kind === "资料缺口建议");
  const mechanical = gaps.filter((g) => g.kind !== "资料缺口建议");
  const body = [
    `# 资料缺口清单（建议稿）`,
    ``,
    `以下缺口是方案阶段的清单级判断（据资料主清单的名称、类型、期间与关键资料摘要研判，未逐件深读核实），判定归人工：随方案一并确认后才登记资料主清单安排索取，确认前不改主清单；深读核实缺口归执行阶段。`,
    ``,
    ...(proposals.length ? [
      `## 一、资料缺口建议（待人工确认）`,
      ``,
      ...proposals.map((g, i) => {
        const meta = [g.类型, g.期间 ? `期间：${g.期间}` : ""].filter(Boolean).join("、"); // 人读件禁全角竖线（DR-7597C9D6 实案：缺口清单 18 处机扫 ERROR）
        return `${i + 1}. 《${g.name}》${meta ? `（${meta}）` : ""}——${g.reason}；找谁要：${g.next ?? "被审计单位（确认后列入资料清单索取，或经访谈补证）"}；影响程序：${g.影响程序 || "待执行阶段对应"}。`;
      }),
      ``,
    ] : []),
    ...(mechanical.length ? [
      `## 二、实读失败与分析失败留痕（资料已在册或非资料需求，不新增索取）`,
      ``,
      ...mechanical.map((g, i) => `${i + 1}. 《${g.name}》——${g.reason}。`),
      ``,
    ] : []),
  ].join("\n");
  writeFileSync(p, body, "utf-8");
  return p;
}

/** G1 人工确认后的缺口落账（终版方案 §8）：只有「资料缺口建议」经人审批准才登记主清单（拟索取）；
 *  实读失败件已在册、分析失败非资料需求，均不登记。demand 规范键幂等——resume 重跑不双登。 */
export function registerConfirmedGaps(projectRoot, planGaps, { decision } = {}) {
  const out = [];
  for (const g of planGaps) {
    if (g.kind !== "资料缺口建议") continue;
    const note = [`G1确认缺口（${decision ?? "通过"}）`, g.reason, g.next ? `找谁要：${g.next}` : "", g.影响程序 ? `影响程序：${g.影响程序}` : ""].filter(Boolean).join("、"); // 人读件禁全角竖线（同 DR-7597C9D6：登记备注进资料清单人读表）
    const r = reg.demand(projectRoot, { name: g.name, 类型: g.类型, 期间: g.期间, source: GAP_DEMAND_SOURCE, note });
    out.push({ name: g.name, itemId: r.item?.itemId ?? null, ok: r.ok, reused: !!r.reused });
  }
  return out;
}

/** 受理→派发→回执→状态机（2026-10-25 接入恢复语义，同 S3 exec/S4 纪律）：
 *  无执行回执的 failed/卡 running = 受理后从未执行完，作废换 -rN 号重派；
 *  有回执的 failed 是真失败，拒自动重派（防重复执行）。
 *  exec：执行器 seam（缺省＝完整 agent 会话派发）；实读链注入轻量直调执行器——受理/快照/状态机
 *  与会话派发同一套 durable 语义，executor/model/files 随 dispatch 回执落账（执行形态可追溯）。 */

// 规则 bundle 印记并进派单 input：inputHash 随规则版本走（run 级快照同 run 内不变，同号同参复用不受影响）。
// 边界：旧 run 无快照时 stamp 为 ""——input 逐字节不变；已带印记的输入（崩溃恢复回放）不重复追加。
const stampDispatchInput = (runDir, input) => {
  const stamp = rulesBundleStamp(runDir);
  return stamp && !input.endsWith(stamp) ? input + stamp : input;
};

async function dispatchJob(run, runDir, baseSpec, deps, { snapshot, exec } = {}) {
  baseSpec = { ...baseSpec, input: stampDispatchInput(runDir, baseSpec.input) };
  // 完成契约（2026-11-28 C1/C4）：落账走 settleDispatch（会话 done ≠ 任务完成）；硬违约预算内换号重派（≤3 轮、
  // 同因 2 次即停、总时长封顶），停线抛 CONTRACT_VIOLATION。软违约不重派，直接停线转人工。
  const res = await withContractRetry({
    runDir, baseSpec,
    finalPath: run.cwd ? makeRunPathPolicy({ projectRoot: run.cwd, runDir, extraWriteRoots: [join(runDir, MID_DIR)] }) : undefined,
    accept: (b) => acceptExecWithRecovery(runDir, b), // 违约 job 无 dispatch-done 回执 → supersede 换 -rN
    exec: async (target, { startedAt }) => {
      const cur = getJob(runDir, target.jobId);
      if (cur.status === "done") { recordDispatchTelemetry(runDir, { jobId: target.jobId, reused: true }); return { ok: true, reused: true, settled: null, text: "", specJobId: target.jobId, jobId: target.jobId, snapshot }; } // cache-hit 计量（snapshot 供回执回读）
      transitionJob(runDir, target.jobId, "running");
      const settled = await (exec ? exec(target) : deps.dispatch(run, target.agent, target.input, { requestId: target.jobId }));
      const text = settled.status === "done" ? (settled.text ?? await deps.answerText(run, settled)) : "";
      const r = settleDispatch(runDir, target, {
        sessionOk: settled.status === "done", text, settled, startedAt, reason: settled.reason,
        receipt: { ...(settled.executor ? { executor: settled.executor, model: settled.model, files: settled.files } : {}), ...(settled.resultFp ? { resultFp: settled.resultFp } : {}) }, // R6：结果 hash 绑定进完成账
      });
      if (!r.ok) return r;
      if (snapshot) writeFileSync(snapshot, text, "utf-8"); // 契约满足才留快照（违约文本不得冒充可复用结论）
      return { ...r, reused: false, settled, text, jobId: target.jobId };
    },
  });
  if (!res.ok) throw contractError(res);
  return res;
}

// 机扫工具一次只收一个目标（p5-f10 实案：一次传两个 target，argparse 报 unrecognized arguments、
// 退出码 2、闸把"机扫没跑成"当 FAIL——返工链空转）。逐件扫；缺件、只有标题的空件同样不过。
const S2_HRC_TARGETS = [{ key: "plan", name: "审计方案" }, { key: "app", name: "方案附表" }];
const hrcTargetAbs = (runDir, key) => (key === "plan" ? planDraftAbs(runDir) : appDraftAbs(runDir));
const HRC_FINDINGS_REL = join("analysis", "方案人读机扫未过项.md"); // 人读沟通件 md 落 analysis/（2026-11-25 裁定：不进 deliverables/）
const HRC_ROUNDS = 3;
const HRC_UNRUN = "机扫未执行";

export async function s2HumanReadableGate(projectRoot, runDir) {
  const findings = [];
  const miss = (file, category, context) => findings.push({ file, where: "全文", category, match: "", context });
  for (const { key, name } of S2_HRC_TARGETS) {
    const abs = hrcTargetAbs(runDir, key);
    if (!existsSync(abs)) { miss(name, "缺件", "文件未落盘"); continue; }
    if (!readFileSync(abs, "utf-8").replace(/^\uFEFF/, "").replace(/^\s*#.*$/gm, "").trim()) { miss(name, "空件", "只有标题没有正文"); continue; }
    // 修复 p5-f10 实案：human_readable_check.py 只收单个 target——每件独立 spawn，不得合并传参
    const r = await spawnPyCapture(`${TOOLS_DIR}/human_readable_check.py`, [abs, "--json"], { cwd: projectRoot, nullExitCode: 1, spawnErrorCode: 1, stderrSep: "\n", timeoutMs: 10 * 60 * 1000, telemetry: { runDir, jobId: `flow2-s2:hrc:${key}`, kind: "tool" } }); // A1：机扫期限+计量（挂住不当通过）
    let parsed = null;
    try { parsed = JSON.parse(r.out); } catch { /* 下方按未执行处理 */ }
    if (!parsed || ![0, 1].includes(r.code)) { miss(name, HRC_UNRUN, r.text.trim().slice(-300)); continue; }
    const errors = (parsed.findings ?? []).filter((x) => x.level === "ERROR");
    for (const x of errors) findings.push({ file: name, where: x.sheet ? `${x.sheet}!${x.cell}` : `第${x.line}行`, category: x.category, match: x.match, context: x.context });
    if (r.code === 1 && !errors.length) miss(name, HRC_UNRUN, r.text.trim().slice(-300));
  }
  const output = hrcLines(findings);
  return { gate: "S2-hrc", pass: !findings.length, exitCode: findings.length ? 1 : 0, findings, output };
}

function hrcLines(findings) {
  return findings.map((x) => `${x.file} ${x.where}［${x.category}］${x.match ? `「${x.match}」` : ""}原文：${x.context}`).join("\n");
}

const hrcFilePrompt = ({ abs, name, agent, k, findings, output }) => [
  `你是${agent === "plan-writer" ? "审计方案撰写员（plan-writer）" : "审计科学员（audit-scientist）"}。任务：人读机扫返工 第${k}/${HRC_ROUNDS}轮——只许改 ${abs}（${name}）这一个文件，其余任何文件（含 programs.json 与另一件投影稿）一律不许动。`,
  `下列原文违反交付物写作规范（人读件禁机器词、英文状态词、仓库路径、文件格式名、内部编号、版本运行号、符号表情），逐条改成业务语言；只改被点的句子，其余一字不动；标"缺件""空件"的按已定稿的程序清单补写正文。`,
  findings?.length ? hrcLines(findings.filter((x) => x.category !== HRC_UNRUN)) : (output || "（机扫未给出明细，按交付物写作规范通查本文件）"),
  `改完落盘原文件。回执最后一行 JSON：{"done":true}`,
].join("\n");

// programs.json 已定稿：返工不许改，被改即恢复原件（提示词约束之外的硬保障）。双路投影同理互锁。
function keepAbs(abs, before) {
  if (before == null || (existsSync(abs) && readFileSync(abs).equals(before))) return;
  writeFileSync(abs, before);
  console.warn(`[flow2-s2] 返工改动了非本路文件 ${abs}，已恢复原件`);
}
function keepPrograms(projectRoot, before) {
  keepAbs(join(projectRoot, PROGRAMS_REL), before);
}
const absBytes = (abs) => (existsSync(abs) ? readFileSync(abs) : null);
const fileBytes = (projectRoot, rel) => absBytes(join(projectRoot, rel));
const programsBytes = (projectRoot) => fileBytes(projectRoot, PROGRAMS_REL);

/** T13 某程序节的正文（节头 ### <id> 起，到下一个标题止）；缺节返回 null。
 *  对齐闸据此查节内结构要素——验收口径定位（终版方案 §6）：契约管「齐」（结构/覆盖，通用闸可查），
 *  不查「对」（分母/阈值/算法留执行 agent 判断＋verifier 独立重算）。 */
function t13SectionBody(appText, id) {
  const lines = appText.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^###\\s+${id}(?=\\s|$)`).test(l));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^#{1,3}\s/.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

/** 方案/附表 ↔ programs.json 对齐闸（双路投影的接缝机检；v1：不合格先自动回修一轮，仍不合格停线交 G1 裁定）。
 *  附表侧除程序节存在性外，还逐节机检 T13 结构要素「核查思路」「验收口径」（Word/Excel 粗细分层的合格契约，
 *  缺要素＝漂移：Excel 退化成无验收标准的步骤清单或空壳）。 */
export function s2AlignGate(runDir, programs) {
  const misses = [];
  const plan = absBytes(planDraftAbs(runDir));
  const app = absBytes(appDraftAbs(runDir));
  if (!app || !app.toString("utf-8").replace(/^\s*#.*$/gm, "").trim()) misses.push("附表：文件缺失或只有标题");
  if (!plan || plan.toString("utf-8").replace(/^\uFEFF/, "").trim().length < 200) misses.push("方案：文件缺失或过短");
  const planText = plan ? plan.toString("utf-8") : "";
  const appText = app ? app.toString("utf-8") : "";
  for (const p of programs) {
    if (!appText.includes(p.id)) misses.push(`附表：缺程序节 ${p.id}（${p.事项名称 ?? ""}）`);
    else {
      const body = t13SectionBody(appText, p.id);
      if (body != null) {
        if (!body.includes("核查思路")) misses.push(`附表：${p.id} 节缺「核查思路」（方向层 guidance，T13 结构要素）`);
        if (!body.includes("验收口径")) misses.push(`附表：${p.id} 节缺「验收口径」（结构/覆盖合格契约，T13 结构要素）`);
      }
    }
    if (!planText.includes(p.id) && !(p.事项名称 && planText.includes(String(p.事项名称)))) misses.push(`方案：未覆盖 ${p.id}（${p.事项名称 ?? ""}）`);
  }
  return misses;
}

/** 执行单元基准闸（gold anchor·2026-11-25）：units.json 是 S3 据以执行并验收的那一件——
 *  M-01 的三重降维（验收口径预填答案／折算基准被偷换成台账自载应出勤天数／同一程序内两单元
 *  口径互相矛盾）全部发生在这一件里，而当时的 s2AlignGate 只做字符串存在性检查，一路放行到底稿，
 *  头条金额因此被压缩近 7%。判据在 src/benchmark-gate.mjs
 *  （与 S3 validateCheck、verifier 复核协议同源，三处不各自实现）。
 *  @returns {string[]} 缺项清单（空＝合格） */
export function s2UnitBenchmarkGate(units) {
  return [...unitAnswerFirstMisses(units), ...unitBenchmarkMisses(units)];
}

/** 人读机扫不合格不停线：带规则、位置、原文派回对应写手改到合格（每文件≤3轮，按账计轮跨重跑不重置）；
 *  三轮仍不合格、或机扫本身没跑成的，逐条写入未过项清单，随 G1 交人工裁定。 */
async function settleHumanReadable(run, runDir, projectRoot, deps, { tag, deliverables }) {
  const gate = deps.hrcGate ?? s2HumanReadableGate;
  const prefixPlan = `flow2-s2:hrc:${tag}:`;   // 方案 → plan-writer
  const prefixApp = `flow2-s2:hrca:${tag}:`;   // 附表 → audit-scientist
  const used = (p) => listJobs(runDir, { status: "done" }).filter((j) => j.jobId.startsWith(p)).length;
  const fixable = (h) => !h.findings?.length || h.findings.some((x) => x.category !== HRC_UNRUN);
  let hrc = await gate(projectRoot, runDir);
  for (let guard = 0; !hrc.pass && fixable(hrc) && guard < HRC_ROUNDS * 2; guard++) {
    const kPlan = used(prefixPlan) + 1, kApp = used(prefixApp) + 1;
    const planF = (hrc.findings ?? []).filter((x) => x.file === S2_HRC_TARGETS[0].name);
    const appF = (hrc.findings ?? []).filter((x) => x.file === S2_HRC_TARGETS[1].name);
    const canPlan = planF.length > 0 && kPlan <= HRC_ROUNDS;
    const canApp = appF.length > 0 && kApp <= HRC_ROUNDS;
    if (!canPlan && !canApp) break; // 两侧轮次都耗尽，落未过项清单交 G1
    const before = { p: programsBytes(projectRoot), plan: absBytes(planDraftAbs(runDir)), app: absBytes(appDraftAbs(runDir)) };
    // 双路互锁：每路只许改本路文件。两路同轮需先后串行——并发无法区分"另一路被改"是谁干的，
    // 后一路以本 round 前一路的成稿为恢复基准（而不是 round 起点），保住前一路的合法返工成果。
    let planGuard = before.plan;
    if (canPlan) {
      await dispatchJob(run, runDir, { jobId: `${prefixPlan}${kPlan}`, agent: "plan-writer", action: null, input: hrcFilePrompt({ abs: planDraftAbs(runDir), name: S2_HRC_TARGETS[0].name, agent: "plan-writer", k: kPlan, findings: planF }), outputClaim: planDraftAbs(runDir) }, deps);
      keepAbs(appDraftAbs(runDir), before.app); // 方案路不许动附表
      planGuard = absBytes(planDraftAbs(runDir));
    }
    if (canApp) {
      await dispatchJob(run, runDir, { jobId: `${prefixApp}${kApp}`, agent: "audit-scientist", action: null, input: hrcFilePrompt({ abs: appDraftAbs(runDir), name: S2_HRC_TARGETS[1].name, agent: "audit-scientist", k: kApp, findings: appF }), outputClaim: appDraftAbs(runDir) }, deps);
      keepAbs(planDraftAbs(runDir), planGuard); // 附表路不许动方案（恢复到本 round 方案路的成稿）
    }
    keepPrograms(projectRoot, before.p);
    hrc = await gate(projectRoot, runDir);
  }
  const abs = join(projectRoot, HRC_FINDINGS_REL), at = deliverables.indexOf(HRC_FINDINGS_REL);
  if (hrc.pass) {
    rmSync(abs, { force: true });
    if (at >= 0) deliverables.splice(at, 1);
    return hrc;
  }
  writeFileSync(abs, [
    `# 方案人读机扫未过项（已阻断放行，待人工修复）`, ``,
    `以下各项未通过人读机扫（自动返工已满${HRC_ROUNDS}轮仍不合格，或机扫本身未能执行），不再自动返工。本批方案未送 G1 审改——机扫未通过/未执行不等于合格，放行已阻断：请直接修复被指文件（或在 反馈/S2.md 写明改法）后重跑同命令。`, ``,
    `| 文件 | 位置 | 规则 | 命中 | 原文 |`, `| --- | --- | --- | --- | --- |`,
    ...(hrc.findings ?? [{ file: "—", where: "—", category: "—", match: "", context: hrc.output ?? "" }]).map((x) => `| ${[x.file, x.where, x.category, x.match, x.context].map((s) => String(s ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "\\|")).join(" | ")} |`),
    ``,
  ].join("\n"), "utf-8");
  if (at < 0) deliverables.push(HRC_FINDINGS_REL);
  return hrc;
}

export async function runFlow2S2(argv, deps = defaultDeps()) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = resolve(need(argv, "run-dir")); // B6 补全：runDir 同绝对化——相对 runDir 在写手会话(cwd=projectRoot)与 runner(cwd=仓库根)两侧解析错位，致投影部件落错路径/claim 误判（历史项目重跑实证）
  const lock = acquireProjectRunLock(projectRoot, { script: "flow2-s2", runDir }); // 项目级单写者：CLI 行为不变，自取锁再调 service
  return runFlow2S2Service(argv, deps, lock);
}

// C07（方案 §11）：阶段内部执行体抽为可复用 service；整案 runner 持同一把项目锁调入，严禁双重 acquire
export async function runFlow2S2Service(argv, deps = defaultDeps(), lockContext) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = resolve(need(argv, "run-dir")); // B6 补全：runDir 同绝对化（同上，service 入口）
  assertHeldProjectLock(projectRoot, lockContext);
  assertStageDeps("S2", deps); // A1：入口核验必需能力（整案/单段同一装配，缺能力在入口报名字）
  const caller = arg(argv, "caller") ?? "pi-main";
  const userNote = arg(argv, "user-note");
  const priorYearArgs = argsAll(argv, "prior-year");
  const currentPlan = arg(argv, "current-plan");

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
  // 往年内审资料 = 可选输入（J06）：登记 source=往年参考 并标主体/期间限制；缺失不阻断
  const priorYears = priorYearArgs.map((s) => {
    const [name, limit] = s.split("|").map((x) => x?.trim());
    return { name: name ?? s, limit: limit ?? "" };
  });
  for (const p of priorYears) {
    reg.demand(projectRoot, { name: p.name, source: "往年参考", note: `主体/期间限制：${p.limit || "待人工标注"}`, status: "已到位" });
  }
  // 本期指定方案 = 条件输入：--current-plan 显式传入才算（来源+用户指令双确认）；路径读不到明确报缺
  if (currentPlan && !existsSync(currentPlan)) {
    throw new Error(`本期指定方案路径不存在：${currentPlan}——明确报缺，不按文件名猜测；确认路径后重传 --current-plan`);
  }
  if (currentPlan) {
    reg.demand(projectRoot, { name: `本期指定方案：${basename(currentPlan)}`, source: "本期指定方案", note: `用户指令经 --current-plan 传入｜${currentPlan}`, status: "已到位", agent: "plan-writer" });
  }

  const run = await deps.openRun(runDir, { cwd: projectRoot, extraWriteRoots: [join(runDir, MID_DIR)] }); // P1-c：run 草稿区显式写根（修投影写手 PATH_ESCAPES_ROOT 预存缺陷；write-only 写手无 bash 绕行）
  try {
    run.control = { holder: caller, generation: lease.generation };
    // 已持项目单写者锁：本段还挂着"受理/排队/执行中"的任务只能是上次进程中途退出留下的。
    // 打开运行库时旧会话可能已被续起，先停住它再作废，同号重派走恢复受理，不让它一直占着输出。
    for (const j of listJobs(runDir)) {
      if (j.jobId.startsWith("flow2-s2:") && ["received", "queued", "running"].includes(j.status)) {
        await deps.abandonRequest(run, j.jobId);
        transitionJob(runDir, j.jobId, "failed", { reason: "上次进程中途退出，任务未执行完" });
      }
    }

    // ── 1. 实读链：已到位未分析的资料 8 路并发轻量摘要（终版方案 §5：直调非会话；回执落主清单，可回溯到实际阅读）──
    // 并行纪律：池内只做执行与快照恢复；主清单写入（markRead/markAnalyzed）全留主线程串行——
    // materials-registry 是单写者台账（tmp+rename 不防并发写），池内并发推进状态会竞态损坏主清单。
    const renderXlsx = deps.renderMaterialsXlsx ?? renderMaterialsXlsx; // selftest 注假；默认真渲染
    const gaps = [];
    let analyzedCount = 0;
    const pendingReads = reg.list(projectRoot).filter((i) => i.status === "已到位" || (i.status === "已读" && i.receipts.analyzed.length === 0));
    // R6：「定位摘要就绪」（结果快照＋完成账）与「审计分析完成」（主清单已分析登记）分离——
    // 已读未登记件重入本池时经快照对账恢复（exec 采快照/复用分支），只重验登记不重摘要；
    // 下游消费（方案/分域 prompt）只读已分析件，就绪未登记件不冒充分析完成。
    const readsDir = join(runDir, "flow2-s2-reads");
    // R6：快照按任务身份绑定（jobId 含内容指纹）——不再仅以 itemId 文件名串用不同版本；
    // 旧版本快照按旧 jobId 名留盘（历史保留，不覆盖）。命名函数模块级导出供夹具/复核同源。
    const { fp: corpusFp } = corpusFingerprint(projectRoot);
    const locateLedger = join(runDir, "flow2-s2-locate.json");
    const locateCache = {
      get: (k) => { try { return JSON.parse(readFileSync(locateLedger, "utf-8"))[k] ?? null; } catch { return null; } },
      set: (k, v) => { let m = {}; try { m = JSON.parse(readFileSync(locateLedger, "utf-8")); } catch { /* 坏账本重建 */ } m[k] = v; writeFileSync(locateLedger, JSON.stringify(m, null, 1), "utf-8"); },
    };
    const filesFpOf = (files) => createHash("sha256").update(files.map((f) => `${f}:${createHash("sha256").update(readFileSync(join(projectRoot, f))).digest("hex")}`).join("|")).digest("hex").slice(0, 16);
    const identityPath = (itemId) => join(readsDir, `identity-${itemId.replace(/[^\w.-]+/g, "_")}.json`);
    const readIdentity = (itemId) => { try { return JSON.parse(readFileSync(identityPath(itemId), "utf-8")); } catch { return null; } };
    const writeIdentity = (itemId, rec) => { mkdirSync(readsDir, { recursive: true }); const tmp = `${identityPath(itemId)}.tmp-${process.pid}`; writeFileSync(tmp, JSON.stringify(rec, null, 1), "utf-8"); renameSync(tmp, identityPath(itemId)); };
    // R6：任务身份＝件＋选件内容指纹＋显式模型＋提示词版本＋采样口径；身份账本逐件持久：
    // 首轮语料兜底 → 执行侧自定位后把实际选件绑回同一 jobId；恢复按账本选件重算指纹——
    // 无关语料增减不漂已有身份，同名换内容/模型/prompt 变化必换新号（整案与单段同走此函数，身份一致）。
    const readSpecOf = async (item) => {
      const model = deps.lightSummaryModel ?? LIGHT_SUMMARY_MODEL; // R6：显式模型身份（不以 deps.lightSummary 是否存在推导 custom-seam）
      const sel0 = await resolveMaterialFiles(projectRoot, item, { allowEmpty: true, locateCache, corpusFp, noModelLocate: true }); // 预解析不调模型
      const prior = readIdentity(item.itemId);
      let sel = sel0, basis, contentFp;
      if (sel0.files.length) { basis = "sel"; contentFp = filesFpOf(sel0.files); }
      else if (prior?.files?.length && prior.files.every((f) => existsSync(join(projectRoot, f)))) {
        basis = "ledger"; contentFp = filesFpOf(prior.files); // 上次实读选件仍在盘：内容指纹锚（语料增减不漂）
        sel = { files: prior.files, missing: prior.missing ?? "", fromLedger: true };
      } else { basis = "corpus"; contentFp = `corpus:${corpusFp.slice(0, 16)}`; }
      if (prior?.jobId && prior.model === model && prior.pv === SUMMARY_PROMPT_VERSION && prior.sampling === SUMMARY_SAMPLING && prior.contentFp === contentFp) {
        return { jobId: prior.jobId, sel, contentFp, model, basis }; // 同身份复用旧号（崩溃恢复不漂号）
      }
      const fp = createHash("sha256").update(JSON.stringify({ itemId: item.itemId, contentFp, model, pv: SUMMARY_PROMPT_VERSION, sampling: SUMMARY_SAMPLING })).digest("hex").slice(0, 10);
      const jobId = `flow2-s2:read:${item.itemId}:${fp}`;
      writeIdentity(item.itemId, { jobId, contentFp, basis, files: sel.files, filesFp: basis === "corpus" ? null : contentFp, model, pv: SUMMARY_PROMPT_VERSION, sampling: SUMMARY_SAMPLING, missing: sel.missing ?? "", at: new Date().toISOString() });
      return { jobId, sel, contentFp, model, basis };
    };
    const lightSummary = deps.lightSummary ?? summarizeMaterial; // selftest 注假；默认真直调
    const pool = await runPool(pendingReads.map((item) => ({ id: item.itemId, agent: item.agent ?? "doc-extractor", item })), {
      // agent 归队是 per-agent 上限生效的前提：runPool 按 item.agent 归队，池条目不带 agent 时上限静默不生效。
      // perAgentCap 必须与 concurrency 同值（终版方案 §4）：漏配时默认 2，全归同一队实际只剩 2 路。
      // 轻量直调无会话开销、无 perAgentCap 瓶颈（终版方案 §5），并发提到 8；spec.maxConcurrent 同步，台账排队口径一致。
      concurrency: READ_CONCURRENCY, perAgentCap: READ_CONCURRENCY,
      worker: async ({ item }) => {
        // A4：摘要任务身份绑定——语料内容指纹+模型+提示词版本+采样口径进 jobId（身份变即新任务新号）；
        // 实际选件由执行器自报并随快照落盘（files）；定位选择经 locateCache 持久可恢复。
        const identity = await readSpecOf(item); // R6：先定选件与身份（身份账本持久可恢复）
        const { jobId, sel } = identity;
        const spec = { jobId, agent: item.agent ?? "doc-extractor", action: null, input: readPrompt(item), maxConcurrent: READ_CONCURRENCY };
        try {
          const r = await dispatchJob(run, runDir, spec, deps, {
            exec: async (target) => {
              try {
                // R6：对账恢复——结果快照已在盘且身份/结果哈希相符（崩溃在结果持久化后、完成账前）→
                // 直接采快照补完成登记，不重复摘要；孤儿文件不再永久卡死。
                const baseJobId = String(target.jobId).replace(/-r\d+$/, ""); // R6：恢复号 -rN 与基号共享同一结果快照（逻辑任务同一）
                const snapP = readSnapshotPath(runDir, baseJobId);
                if (existsSync(snapP)) {
                  let prev = null; try { prev = JSON.parse(readFileSync(snapP, "utf-8")); } catch { /* 坏快照按无快照重执行 */ }
                  if (prev && prev.jobId === baseJobId && prev.contentFp === identity.contentFp && prev.resultFp === createHash("sha256").update(String(prev.text ?? "")).digest("hex")) {
                    return { status: "done", conversationId: prev.conversationId ?? null, executor: "light-summary-recovered", text: prev.text, model: prev.model, files: prev.files, resultFp: prev.resultFp };
                  }
                }
                const out = await lightSummary(projectRoot, item, { jobId: target.jobId, locateCache, corpusFp, ...(sel.files.length ? { files: sel.files, missing: sel.missing } : {}) }); // 预解析/账本选件透传（不重复定位）
                // R6：校验结果 → 独占结果持久化（tmp+rename）→ 结果 hash 绑定 → 返回 dispatchJob 落完成账 → 主清单单写消费。
                // 校验结论随快照如实留痕；业务受理（摘要非空/解析产物在盘）仍归登记面独立核验（C6 分离：
                // 契约层 done:true 过 ≠ 实读完成），不合格内容不冒充合格结果，resume 照快照复验零重调。
                const v = validateSummary(out.text, item, { truncated: (out.files ?? []).some((f) => f.truncated) });
                const resultFp = createHash("sha256").update(out.text).digest("hex");
                const boundFiles = (out.files ?? []).map((f) => f.rel);
                const allPresent = boundFiles.length > 0 && boundFiles.every((f) => existsSync(join(projectRoot, f)));
                const boundFp = allPresent ? filesFpOf(boundFiles) : identity.contentFp; // 缺件不绑选件指纹（登记面报缺，身份不漂）
                mkdirSync(readsDir, { recursive: true });
                const tmp = `${snapP}.tmp-${process.pid}`;
                writeFileSync(tmp, JSON.stringify({ jobId: baseJobId, itemId: item.itemId, text: out.text, conversationId: null, executor: "light-summary", model: out.model, files: out.files, contentFp: boundFp, corpusFp, pv: SUMMARY_PROMPT_VERSION, resultFp, validation: v.ok ? "ok" : v.reason, at: new Date().toISOString() }, null, 1), "utf-8");
                renameSync(tmp, snapP);
                // R6：执行侧实际选件（含自定位）绑回同一任务身份——恢复按账本选件形成同一 jobId（不漂号）
                writeIdentity(item.itemId, { jobId: baseJobId, contentFp: boundFp, basis: boundFiles.length ? "ledger" : (identity.basis ?? "corpus"), files: boundFiles, filesFp: boundFiles.length ? boundFp : null, model: out.model ?? identity.model, pv: SUMMARY_PROMPT_VERSION, sampling: SUMMARY_SAMPLING, missing: sel.missing ?? "", at: new Date().toISOString() });
                return { status: "done", conversationId: null, executor: "light-summary", ...out, resultFp };
              } catch (e) {
                return { status: "failed", reason: `轻量摘要失败：${e.message}` };
              }
            },
          });
          let text = r.text;
          let conversationId = r.settled?.conversationId;
          let execution = r.settled ? { executor: r.settled.executor, model: r.settled.model, files: r.settled.files } : {};
          if (r.reused) {
            // R6：复用只认本任务身份的结果快照在盘且身份对得上——缺/坏/失配明确对账报缺，不补造历史证明
            const baseJobId = String(spec.jobId).replace(/-r\d+$/, "");
            const snapP = readSnapshotPath(runDir, baseJobId);
            if (!existsSync(snapP)) {
              return { status: "failed", item, reason: `任务已落定但结果快照缺失：${snapP}——不补造历史证明；旧 run 须人工 pi-ctl job-demote --job-id ${spec.jobId} --reason <结论> 后重跑` };
            }
            let prev;
            try { prev = JSON.parse(readFileSync(snapP, "utf-8")); } catch (e) {
              return { status: "failed", item, reason: `结果快照损坏（${e.message}）：不猜内容，须人工 job-demote 后重跑` };
            }
            const legacyOk = !prev.jobId && !prev.contentFp && prev.corpusFp === corpusFp; // 旧 run 旧格式快照（路径已绑任务身份，仅语料指纹兜底）
            const fpOk = prev.resultFp === createHash("sha256").update(String(prev.text ?? "")).digest("hex"); // 复核重要项修：复用分支同恢复分支验结果指纹，落盘后被篡改的摘要不静默采信
            const idOk = legacyOk || (prev.jobId === baseJobId && prev.contentFp === identity.contentFp && fpOk);
            if (!idOk) {
              return { status: "failed", item, reason: "结果快照身份失配（任务号/内容指纹≠当前）——不沿用，须人工核查后 job-demote 重跑" };
            }
            text = prev.text ?? "";
            conversationId = prev.conversationId;
            execution = { executor: prev.executor, model: prev.model, files: prev.files };
          }
          // R6：非复用路径的结果持久化已在 exec 内完成（校验→独占落盘→hash 绑定→完成账），此处不再补写
          return { status: "done", item, jobId: spec.jobId, text, conversationId, contentFp: identity.contentFp, ...execution };
        } catch (e) {
          return { status: "failed", item, reason: e.message }; // 实读失败≠停线：留缺口清单
        }
      },
    });
    for (let i = 0; i < pool.results.length; i++) {
      const res = pool.results[i];
      const item = pendingReads[i];
      if (res.status !== "done") {
        // 恢复轮次号（-rN）是执行账不是业务事实：缺口原因跨 resume 须稳定，否则方案输入指纹漂移→重派双费
        gaps.push({ itemId: item.itemId, kind: "实读失败", name: item.name, reason: `实读派发失败：${res.reason}`.replace(/-r\d+(?=｜)/g, "") });
        continue;
      }
      // 快照先落、登记后验：执行结果与登记判定分离——登记被拒的 done job 也有快照，
      // resume 照快照复验（判定稳定不重派、缺口原因跨 resume 不漂移）。
      // A4：worker 已逐件持久化；此处幂等补写（同内容覆盖），兜住"快照在而登记未发生"的恢复
      mkdirSync(readsDir, { recursive: true });
      const snapP = readSnapshotPath(runDir, String(res.jobId).replace(/-r\d+$/, ""));
      if (!existsSync(snapP)) writeFileSync(snapP, JSON.stringify({ jobId: String(res.jobId).replace(/-r\d+$/, ""), itemId: item.itemId, text: res.text, conversationId: res.conversationId, executor: res.executor, model: res.model, files: res.files, contentFp: res.contentFp, corpusFp, pv: SUMMARY_PROMPT_VERSION, resultFp: createHash("sha256").update(String(res.text ?? "")).digest("hex") }, null, 1), "utf-8");
      // C6 实读登记面：会话 done ≠ 实读完成——登记前验回执 done:true/摘要非空/解析产物指针在盘非空；
      // 核验未过不标已读/已分析，落缺口清单。
      const answer = parseJsonTail(res.text);
      const receipt = { jobId: res.jobId, conversationId: res.conversationId, executor: res.executor, model: res.model, files: res.files };
      const check = verifyReadRegistration(projectRoot, item, { answer, files: res.files });
      if (!check.ok) {
        gaps.push({ itemId: item.itemId, kind: "实读失败", name: item.name, reason: `实读登记核验未过：${check.reason}` });
        continue;
      }
      reg.markRead(projectRoot, item.itemId, { receipt }); // 先已读后已分析：状态机守卫强制阅读在前
      const mr = reg.markAnalyzed(projectRoot, item.itemId, { summary: answer.summary, receipt: check.parser ? { ...receipt, parser: check.parser } : receipt }); // P1 sidecar 合流：parser_version/confidence 有才带
      if (!mr.ok) gaps.push({ itemId: item.itemId, kind: "实读失败", name: item.name, reason: mr.reason });
      else analyzedCount++;
    }
    if (analyzedCount > 0 || gaps.length) await renderXlsx(projectRoot); // 状态有推进才重派生资料清单 Excel
    const analyzed = reg.list(projectRoot).filter((i) => i.status === "已分析");
    const policyLines = policyStatusLines(projectRoot, facts.facts); // C08：制度适用性状态（无制度类资料时为空，prompt 不增行）
    // 元数据概览（终版方案 §2③）：未分析资料只给清单级信息（有什么/期间/状态），供方案阶段研判风险，不要求先细读
    // 本段输入指纹排除自产缺口登记（G1 确认后落账的拟索取件）：回灌会让每次 resume 换指纹重派（双费）；
    // 资料实际到位后走实读链进 analyzed，不受此滤影响。
    const stageInputs = reg.list(projectRoot).filter((i) => i.source !== GAP_DEMAND_SOURCE);
    const overview = stageInputs.filter((i) => i.status !== "已分析")
      .map((i) => ({ itemId: i.itemId, name: i.name, 类型: i.类型 ?? "", 期间: i.期间 ?? "", status: i.status }));
    // §8 元数据级缺口研判输入：主清单全量元数据（含已分析件）——判缺类/缺期间要看全貌，不只未分析件
    const registryMeta = stageInputs.map((i) => ({ itemId: i.itemId, name: i.name, 类型: i.类型 ?? "", 期间: i.期间 ?? "", status: i.status }));

    // ── 2a. AI 分域研判（plan-writer）：审计范围无显式链条时，研判产物是唯一域来源（无默认域表）──
    // inputHash＝prompt（名片三事实＋实读摘要＋userNote）＋知识库版本指纹：事实/库变→新号重研判，
    // 同输入同指纹 resume 复用（durable 幂等，同 dom job 纪律）。研判失败停线报人，不静默套默认。
    let domainPlan = null;
    let domainPlanReused = true;
    if (!parseScopeChain(facts.facts)) {
      const dpInput = domainPlanPrompt({ projectRoot, facts: facts.facts, userNote, analyzed, policyLines, overview });
      const dpSpec = {
        jobId: `flow2-s2:domain-plan:${createHash("sha256").update(dpInput + knowledgeFingerprint()).digest("hex").slice(0, 8)}`,
        agent: "plan-writer", action: null, input: dpInput, outputClaim: DOMAIN_PLAN_REL,
      };
      let dpRes;
      try {
        dpRes = await dispatchJob(run, runDir, dpSpec, deps, { snapshot: join(runDir, "flow2-s2-domain-plan.json") });
      } catch (e) {
        throw gateFail(`AI 分域研判失败（${e.message}）——不套默认域表，停线交人：核实原因后重跑同命令续研判`);
      }
      domainPlanReused = dpRes.reused;
      try { domainPlan = JSON.parse(readFileSync(join(projectRoot, DOMAIN_PLAN_REL), "utf-8")); } catch { /* 缺失/非法由 deriveDomains 统一停线 */ }
    }

    // ── 2. 分域分析+程序候选（并发；2026-11-05 用户裁定"先分析后程序"，拆分定程序步骤）──
    const domains = deriveDomains(facts.facts, domainPlan);
    const auditType = domainPlan ? auditTypeOf(domainPlan) : null; // 显式链条路径无研判产物，不要求 auditType
    mkdirSync(join(projectRoot, DOM_DIR_REL), { recursive: true });
    const domPool = await runPool(domains.map((d) => ({ id: d, agent: "business-analyst", domain: d })), {
      concurrency: 4, perAgentCap: 4, // 分域分析全派 business-analyst：同实读池纪律，归队＋上限匹配并发（终版方案 §4）
      worker: async ({ domain }) => {
        const slug = domSlug(domain);
        const input = domPrompt({ projectRoot, facts: facts.facts, domain, userNote, analyzed, policyLines, auditType, overview });
        // jobId 带输入指纹：userNote/实读推进改了域输入 = 新任务新号（C05 拒旧口径）；同号同参复用零重派
        const spec = { jobId: `flow2-s2:dom:${slug}:${createHash("sha256").update(input).digest("hex").slice(0, 8)}`, agent: "business-analyst", action: null, input };
        try {
          const r = await dispatchJob(run, runDir, spec, deps);
          const answer = parseJsonTail(r.text) ?? {};
          const art = join(projectRoot, DOM_DIR_REL, `${slug}.json`);
          let parsed = null;
          try { parsed = JSON.parse(readFileSync(art, "utf-8")); } catch { /* 结构非法按失败处理 */ }
          if (!parsed || !Array.isArray(parsed.程序候选)) return { status: "failed", domain, reason: `域产物缺失或结构非法（须含 程序候选 数组）：${DOM_DIR_REL}/${slug}.json` };
          // 候选侧答案前置扫描（gold 闸·非阻塞）：不判域失败——分域分析本身有价值，
          // 把预填的结果数值转成统稿的显式禁令（benchNotes），并在 units.json 侧硬拦。
          return { status: "done", domain, file: art, proposals: parsed.程序候选.length, benchNotes: proposalAnswerFirstMisses(parsed.程序候选, `分域「${domain}」程序候选`) };
        } catch (e) {
          return { status: "failed", domain, reason: e.message };
        }
      },
    });
    const domOk = domPool.results.filter((x) => x.status === "done");
    const domainFiles = domOk.map((x) => join(DOM_DIR_REL, `${domSlug(x.domain)}.json`));
    for (const f of domPool.results.filter((x) => x.status !== "done")) {
      gaps.push({ itemId: null, kind: "分析失败", name: `分域分析：${f.domain}`, reason: f.reason.replace(/-r\d+(?=｜)/g, "") }); // 同上：恢复轮次号不进缺口原因
    }
    if (!domainFiles.length) {
      throw Object.assign(new Error(`分域分析全部失败（${domains.length} 域无一产出程序候选）——无程序来源，不编造程序清单`), { code: "GATE" });
    }

    // 候选侧答案前置命中汇总（gold 闸留痕）：落 runDir 供追溯，并作为统稿的显式禁令进派单。
    // 为什么不在这里停线：分域分析本身有价值，为几处预填数值整域丢弃得不偿失；
    // 硬闸设在 units.json（S3 真正据以执行与验收的那一件），候选侧只做前移提醒。
    const benchNotes = domOk.flatMap((x) => x.benchNotes ?? []);
    if (benchNotes.length) {
      writeFileSync(join(runDir, "flow2-s2-answer-first-notes.json"), JSON.stringify({ generatedAt: new Date().toISOString(), notes: benchNotes }, null, 2), "utf-8");
      console.warn(`[flow2-s2] 分域候选扫出答案前置写法 ${benchNotes.length} 处（明细 ${join(runDir, "flow2-s2-answer-first-notes.json")}），已作为禁令进统稿派单`);
    }
    // ── 3a. 统稿骨架（P1-a O1 第一段，串行）：programs.json（合并/去重/编号/依赖＝全局操作，不并行）──
    // 域产物内容参与指纹：域分析更新而路径不变时，统稿/投影仍是新任务（不沿用旧快照）
    const domContents = domainFiles.map((f) => { try { return readFileSync(join(projectRoot, f), "utf-8"); } catch { return ""; } }).join("\n");
    const domainDocs = new Map(); // 域名 → 解析后域产物（合并来源闸/证据切片/T15 显式链条投影共用）
    for (const x of domOk) { try { domainDocs.set(x.domain, JSON.parse(readFileSync(x.file, "utf-8"))); } catch { /* 合并来源闸下方统一报缺 */ } }
    const mergeInput = mergePrompt({ projectRoot, facts: facts.facts, domains, domainFiles, gaps, policyLines });
    const mergeSpec = {
      jobId: `flow2-s2:merge:${createHash("sha256").update(mergeInput + domContents).digest("hex").slice(0, 8)}`, agent: "plan-writer", action: null,
      input: mergeInput,
      outputClaim: PROGRAMS_REL,
    };
    const mergeSnap = join(runDir, "flow2-s2-merge.json");
    const mergeRes = await dispatchJob(run, runDir, mergeSpec, deps, { snapshot: mergeSnap });
    // 机读闸（node 内自检，fail-closed）：程序清单存在、可解析、程序非空、字段/依赖/角色合法
    let programs = [];
    try {
      const parsed = JSON.parse(readFileSync(join(projectRoot, PROGRAMS_REL), "utf-8"));
      programs = Array.isArray(parsed.programs) ? parsed.programs : [];
    } catch { /* 落到下方统一停线 */ }
    if (!existsSync(join(projectRoot, PROGRAMS_REL)) || !programs.length) {
      throw Object.assign(new Error(`程序清单机读闸 FAIL：${PROGRAMS_REL} 缺失、不可解析或 programs 为空——不以空分析交审`), { code: "GATE" });
    }
    const idSet = new Set(programs.map((p) => p?.id));
    for (const p of programs) {
      if (!/^P\d+$/.test(String(p?.id ?? ""))) throw Object.assign(new Error(`程序清单机读闸 FAIL：程序 id 非法（须 P+两位数字）：${JSON.stringify(p?.id)}`), { code: "GATE" });
      if (!String(p?.事项名称 ?? "").trim()) throw Object.assign(new Error(`程序清单机读闸 FAIL：${p.id} 缺事项名称`), { code: "GATE" });
      try { resolveAgent(p.责任角色, runDir); }
      catch (error) { throw Object.assign(new Error(`程序清单机读闸 FAIL：${p.id} ${error.message}`), { code: "GATE" }); }
      for (const d of (p?.前置依赖 ?? [])) {
        if (String(d).startsWith("P") && !idSet.has(d)) throw Object.assign(new Error(`程序清单机读闸 FAIL：${p.id} 前置依赖悬空（${d} 不在清单内）`), { code: "GATE" });
      }
    }
    // 合并来源机读闸（P1-a）：证据切片的唯一机器可判依据——域/事项名称对分域产物逐字核对，
    // 漏登/错登＝拆单元写手拿不到本程序证据，停线（骨架全局操作不并行，回修走重跑）。
    const candIndex = new Map(); // `${域}\u0000${事项名称}` → 候选原文
    for (const [dn, doc] of domainDocs) for (const c of doc?.程序候选 ?? []) candIndex.set(`${dn}\u0000${String(c?.事项名称 ?? "")}`, c);
    for (const p of programs) {
      const src = p?.合并来源;
      if (!Array.isArray(src) || !src.length) throw Object.assign(new Error(`程序清单机读闸 FAIL：${p.id} 缺合并来源（须非空数组 [{域,事项名称}]）——拆单元写手按此取证据切片，漏登即无证据`), { code: "GATE" });
      for (const s of src) {
        if (!candIndex.has(`${String(s?.域 ?? "")}\u0000${String(s?.事项名称 ?? "")}`)) throw Object.assign(new Error(`程序清单机读闸 FAIL：${p.id} 合并来源对不上分域产物（域="${s?.域 ?? ""}" 事项名称="${s?.事项名称 ?? ""}" 不在该域程序候选内）——须逐字登记候选原域/事项名称`), { code: "GATE" });
      }
    }


    // ── 3b. 批量并行拆执行单元（P1-c：保留并行提速；批量粒度减 per-session 固定开销重付；每写手 lossless brief＋原子写独立批文件）──
    // 136 单元零跨依赖/unitId 命名空间隔离已实证（recon_S2提速可行性 §2）；跨程序依赖用 P 号（骨架已定）。
    const sourcesOf = (p) => (p.合并来源 ?? []).map((s) => ({ 域: s.域, 事项名称: s.事项名称, candidate: candIndex.get(`${s.域}\u0000${s.事项名称}`) }));
    // benchNotes 切片：只喂本程序来源候选命中的禁令（前缀=分域「域」程序候选「名称前24字」，与 proposalAnswerFirstMisses 定位串同构）
    const notesOf = (p) => benchNotes.filter((n) => (p.合并来源 ?? []).some((s) => n.startsWith(`分域「${s.域}」程序候选「${String(s.事项名称).slice(0, 24)}」`)));
    const itemsOf = (b) => b.programs.map((p) => ({ program: p, sources: sourcesOf(p), benchNotes: notesOf(p) }));
    const expandBatches = batchPrograms(programs, UNIT_WRITER_BATCH);
    const expandJobs = expandBatches.map((b) => {
      // 指纹先于文件名：对不含落点路径的派单全文取 sha（纪律行/事实/骨架/候选切片变更→新链新文件），再以指纹定文件名回填派单
      const fp = createHash("sha256").update(unitExpandPrompt({ projectRoot, facts: facts.facts, items: itemsOf(b), fileAbs: "" })).digest("hex").slice(0, 8);
      const fileRel = unitsBatchFileRel(b.idx, fp);
      return { idx: b.idx, pids: b.programs.map((p) => String(p.id)), fp, fileRel, jobId: `flow2-s2:units:b${String(b.idx).padStart(2, "0")}:${fp}`, input: unitExpandPrompt({ projectRoot, facts: facts.facts, items: itemsOf(b), fileAbs: join(projectRoot, fileRel) }) };
    });
    const expandByPid = new Map(); // pid → 所属批 job（退件定向回修按批重派）
    for (const j of expandJobs) for (const pid of j.pids) expandByPid.set(pid, j);
    const unitSnapDir = join(runDir, "flow2-s2-units");
    mkdirSync(unitSnapDir, { recursive: true });
    const expandPool = await runPool(expandJobs.map((j) => ({ id: `b${j.idx}`, agent: "unit-writer", job: j })), {
      concurrency: WRITE_CONCURRENCY, perAgentCap: WRITE_CONCURRENCY, // 归队＋上限匹配（漏配 perAgentCap 默认 2 会静默减半）
      worker: async ({ job }) => {
        try {
          const snap = join(unitSnapDir, `b${job.idx}.json`);
          const r = await dispatchJob(run, runDir, { jobId: job.jobId, agent: "unit-writer", action: null, input: job.input, outputClaim: job.fileRel }, deps, { snapshot: snap });
          const answer = parseJsonTail(r.reused ? readFileSync(snap, "utf-8") : r.text) ?? {};
          return { status: "done", idx: job.idx, reused: r.reused, byProgram: answer.byProgram ?? {} };
        } catch (e) { return { status: "failed", idx: job.idx, reason: e.message }; }
      },
    });
    const expandFailed = expandPool.results.filter((x) => x.status !== "done");
    if (expandFailed.length) throw Object.assign(new Error(`执行单元拆分失败（${expandFailed.map((x) => `b${x.idx}：${x.reason}`).join("；")}）——units 不齐不投影不送审`), { code: "GATE" });

    // ── 3c. units.json 定稿（P1-c：runner 按批序读各写手独立批文件 → 拼接 → 原子写；重复 id/坏文件拒收＝安全网不减）──
    // 每次运行都重合成（确定性：文件内容＋选文件规则不变→字节不变）；回修经 fix 批文件可重放，resume 零模型复原回修后版本。
    const unitsAbs = join(projectRoot, UNITS_REL);
    const composeUnits = (fixByBatch = new Map()) => (deps.composeJson ?? assembleUnitsFromFiles)({
      files: expandJobs.map((j) => join(projectRoot, fixByBatch.get(j.idx) ?? j.fileRel)),
      outAbs: unitsAbs, arrayKey: "units", idKey: "unitId",
    });
    const unitsReceipt = composeUnits();
    // 执行单元清单机读闸（C01，fail-closed 提前）：units.json 是程序明细 xlsx 的事实源，缺件拖到渲染期才爆
    // 会把契约违约伪装成渲染故障（C00-OI-1 实案）。此处在投影前拦住。
    let units = [];
    try { units = JSON.parse(readFileSync(unitsAbs, "utf-8"))?.units ?? []; } catch { /* 落到下方统一停线 */ }
    if (!existsSync(unitsAbs) || !units.length) {
      throw Object.assign(new Error(`执行单元清单机读闸 FAIL：${UNITS_REL} 缺失、不可解析或 units 为空——批量展开须全收定稿，缺一不投影不送审`), { code: "GATE" });
    }
    if (unitsReceipt.count !== units.length) throw Object.assign(new Error(`执行单元清单机读闸 FAIL：定稿回执 count=${unitsReceipt.count} 与读回条数 ${units.length} 不一致——合成件读回核验未过`), { code: "GATE" });

    // 闭合闸＋基准闸＋长度预算闸（判据单源；处理形状与旧版一致：自动退件回修一轮、二轮不过停线交人；退件按批定向重派）。
    const counts = {};
    for (const r of expandPool.results) for (const [pid, n] of Object.entries(r.byProgram ?? {})) counts[pid] = Number(n);
    for (const p of programs) if (!(String(p.id) in counts)) counts[String(p.id)] = NaN; // 缺计数 fail-closed（闭合闸报）
    let unitMisses = [...s2UnitsClosureGate(units, programs, counts), ...s2UnitBenchmarkGate(units), ...s2UnitLengthGate(units)];
    let reworkResults = [];
    if (unitMisses.length) {
      let pendingMisses = unitMisses;
      for (let round = 1; round <= 2 && pendingMisses.length; round++) { // 实测后续：长度回修给 2 轮（1 轮常删不够），轮次进指纹防同号复用
      writeFileSync(join(runDir, "flow2-s2-bench-gate.txt"), `执行单元闸缺项（第 ${round} 轮，闭合闸＋基准闸＋长度预算闸）\n${pendingMisses.join("\n")}\n`, "utf-8");
      console.error(`[flow2-s2] 执行单元闸 ${pendingMisses.length} 项缺 → 退件回修按批定向重派（第${round}轮，全量明细 ${join(runDir, "flow2-s2-bench-gate.txt")}）`);
      const byBatch = new Map();
      for (const m of pendingMisses) {
        const pid = missProgramId(m);
        const j = pid ? expandByPid.get(pid) : null;
        if (!j) throw Object.assign(new Error(`执行单元闸 FAIL：缺项无法归程序/批（${m.slice(0, 120)}）——须人工裁定`), { code: "GATE" });
        if (!byBatch.has(j.idx)) byBatch.set(j.idx, []);
        byBatch.get(j.idx).push(m);
      }
      const reworkJobs = [...byBatch.entries()].map(([idx, ms]) => {
        const j = expandJobs[idx];
        const missText = ms.join("\n");
        const fp = createHash("sha256").update(missText + j.fp + `:r${round}`).digest("hex").slice(0, 8);
        const fileRel = unitsFixBatchFileRel(idx, fp);
        const base = unitExpandPrompt({ projectRoot, facts: facts.facts, items: itemsOf(expandBatches[idx]), fileAbs: join(projectRoot, fileRel) });
        return {
          idx, fileRel, jobId: `flow2-s2:units:rework:b${String(idx).padStart(2, "0")}:r${round}:${fp}`,
          input: `${base}\n\n**退件回修（执行单元闸，第${round}轮，机器可判，须清零）**：上轮本批单元缺以下项：\n${missText}\n\n修正办法：**答案前置命中**——把结果数值从单元任务／单元内容／验收口径里删掉；验收口径只写「须产出什么＋须满足什么结构／覆盖／对账要求」，数值留给执行产出（阈值、总体规模、覆盖率要求、基准本身如「每月 22 天」属输入侧事实，可以写）。**折算口径命中**——折算分母按 DH-07 取合同／招标文件约定（优先级：合同明确约定＞自然日 30＞计薪天数 21.75＞默认 30）；约定分母不得写成「备选／参照」，同一程序内各单元分母必须统一；**用肯定句引「折算分母事实」节的条款号＋原文写明合同分母**（如「按合同第4.2(3)条每天费用标准＝整月费用标准/22，每月按22天折算」），单元正文不复述「台账／应出勤天数／实际出勤天数／出勤天数」等禁词字样（机读闸按字样扫描，否定句复述也会退件）；卷内取不到约定文件的，把该单元改成资料缺口去索取。**长度预算命中**——必须实质删减到达标：删修饰语/重复风险依据/长篇论述，验收口径只写结构/覆盖契约（一两句），交付前自己数字数，每单元全部文字字段合计严格 ≤${UNIT_MAX_CHARS} 字符，超一字即再删。**闭合命中**——按闸明细补齐单元/修正命名与依赖。重写本批全部单元（整批替换，不是补丁），原子写入新独立批文件（路径见派单），不得复用旧文件；${PROGRAMS_REL} 与其他批文件不动。`,
        };
      });
      const reworkPool = await runPool(reworkJobs.map((j) => ({ id: `b${j.idx}`, agent: "unit-writer", job: j })), {
        concurrency: WRITE_CONCURRENCY, perAgentCap: WRITE_CONCURRENCY,
        worker: async ({ job }) => {
          try {
            const snap = join(unitSnapDir, `b${job.idx}-rework-r${round}.json`);
            const r = await dispatchJob(run, runDir, { jobId: job.jobId, agent: "unit-writer", action: null, input: job.input, outputClaim: job.fileRel }, deps, { snapshot: snap });
            const answer = parseJsonTail(r.reused ? readFileSync(snap, "utf-8") : r.text) ?? {};
            return { status: "done", idx: job.idx, reused: r.reused, byProgram: answer.byProgram ?? {}, fileRel: job.fileRel };
          } catch (e) { return { status: "failed", idx: job.idx, reason: e.message }; }
        },
      });
      reworkResults = reworkPool.results;
      const rwFailed = reworkResults.filter((x) => x.status !== "done");
      if (rwFailed.length) throw Object.assign(new Error(`执行单元回修失败（${rwFailed.map((x) => `b${x.idx}：${x.reason}`).join("；")}）——须人工裁定`), { code: "GATE" });
      composeUnits(new Map(reworkResults.map((r) => [r.idx, r.fileRel])));
      try { units = JSON.parse(readFileSync(unitsAbs, "utf-8"))?.units ?? []; } catch { units = []; }
      for (const r of reworkResults) for (const [pid, n] of Object.entries(r.byProgram ?? {})) counts[pid] = Number(n);
      pendingMisses = [...s2UnitsClosureGate(units, programs, counts), ...s2UnitBenchmarkGate(units), ...s2UnitLengthGate(units)];
      }
      if (pendingMisses.length) {
        writeFileSync(join(runDir, "flow2-s2-bench-gate.txt"), `执行单元闸缺项（自动退件回修 2 轮后仍缺）\n${pendingMisses.join("\n")}\n`, "utf-8");
        throw Object.assign(new Error(`执行单元闸 FAIL（自动退件回修 2 轮后仍缺 ${pendingMisses.length} 项，全量明细 flow2-s2-bench-gate.txt）：${pendingMisses.slice(0, 5).join("；")}${pendingMisses.length > 5 ? `（另有 ${pendingMisses.length - 5} 条）` : ""}——须人工裁定是改单元还是先补基准来源（合同／招标文件条款）`), { code: "GATE" });
      }
      console.log(`[flow2-s2] 执行单元闸退件回修后清零，继续`);
    }
    // ── 4. 双路并行投影（O3 章节并行）：方案.md（骨架→方面节并行→拼接→独立抛光）∥ 附表.md（基底 5 路∥T13 池→拼接）──
    //     md 中间稿落 runDir/中间稿/（2026-11-25 裁定：不进 deliverables/）；先建目录，写手只负责写文件
    mkdirSync(join(runDir, MID_DIR), { recursive: true });
    mkdirSync(join(runDir, MID_DIR, T13_DIR_NAME), { recursive: true }); // T13 逐程序节文件目录
    mkdirSync(join(runDir, MID_DIR, PLAN_SECTION_DIR_NAME), { recursive: true }); // O3 方案方面节文件目录
    const planInput = planPrompt({ projectRoot, runDir, facts: facts.facts, userNote, currentPlan, priorYears, analyzed, gaps, programs, domains, domainPlan, auditType, overview, registryMeta });
    const appInput = appPrompt({ projectRoot, runDir, facts: facts.facts, programs, domainFiles, analyzed, domains, domainPlan }); // 返工上下文（对齐闸回修/G1 revise）：整件结构描述，与旧版逐字一致
    // 方案/附表机读闸（fail-closed）：落盘且非空。闸序裁定（2026-11-28 用户批准）：同一闸挂进派单 spec.acceptGate——
    // 缺件时业务闸先出具体诊断（GATE），契约 artifact-missing 不越闸停线；派发后复查口径不变。
    const planDraftLabel = join(MID_DIR, PLAN_MD_NAME) + "（runDir 中间稿）";
    const appDraftLabel = join(MID_DIR, APP_MD_NAME) + "（runDir 中间稿）";
    const planMachineGate = () => {
      if (!existsSync(planDraftAbs(runDir)) || readFileSync(planDraftAbs(runDir), "utf-8").replace(/^\uFEFF/, "").trim().length < 200) {
        throw Object.assign(new Error(`方案机读闸 FAIL：${planDraftLabel} 缺失或过短（plan-writer 未落盘）`), { code: "GATE" });
      }
    };
    const appMachineGate = () => {
      if (!existsSync(appDraftAbs(runDir))) {
        throw Object.assign(new Error(`附表机读闸 FAIL：${appDraftLabel} 缺失（audit-scientist 未落盘）`), { code: "GATE" });
      }
    };
    // planSpec 保留整件派单定义：bizTag/HRC 轮次指纹＋返工路（align/G1 revise）上下文；O3 正常投影走骨架/节/抛光三段。
    const planSpec = {
      jobId: `flow2-s2:plan:${createHash("sha256").update(planInput).digest("hex").slice(0, 8)}`, agent: "plan-writer", action: null,
      input: planInput,
      outputClaim: planDraftAbs(runDir),
      acceptGate: planMachineGate,
    };
    const planSnap = join(runDir, "flow2-s2-plan.json"); // 返工路快照（align/G1 revise 复用）
    const skelSnap = join(runDir, "flow2-s2-plan-skeleton.json");
    const polishSnap = join(runDir, "flow2-s2-plan-polish.json");
    const secSnapDir = join(runDir, "flow2-s2-plan-sections");
    mkdirSync(secSnapDir, { recursive: true });
    const ledgerBefore = fileBytes(projectRoot, LEDGER_REL); // §8 缺口判定归人审：投影窗口主清单写保护（同 keepPrograms 纪律）
    // 投影段会话总槽 4（方案骨架/节/抛光＋附表基底 5 路＋T13 池共享）：峰值恰 4 守 429 甜点。
    const slots = makeSemaphore(WRITE_CONCURRENCY);

    // ── 4A. 方案章节并行（STORM）：骨架串行（二章风险研判重推理）→ 方面节并行 → 纯代码拼接 → 独立抛光去重 ──
    const fixedGroup = groupProgramsByAspect(programs);
    const skelInput = planSkeletonPrompt({ projectRoot, runDir, facts: facts.facts, userNote, currentPlan, priorYears, analyzed, gaps, programs, domains, domainPlan, auditType, overview, registryMeta, fixedGroups: fixedGroup.fixed ? fixedGroup.aspects : null });
    const skelGate = () => {
      const abs = planSkeletonAbs(runDir);
      if (!existsSync(abs)) throw Object.assign(new Error(`方案骨架机读闸 FAIL：${join(MID_DIR, PLAN_SKELETON_NAME)} 未落盘`), { code: "GATE" });
      const t = readFileSync(abs, "utf-8");
      const n = t.split(PLAN_ASPECT_MARKER).length - 1;
      if (n !== 1) throw Object.assign(new Error(`方案骨架机读闸 FAIL：方面小节标记须恰好一次（实 ${n}）——第三章引言/收口写正文，方面小节留标记位`), { code: "GATE" });
    };
    const skelSpec = {
      jobId: `flow2-s2:plan:skel:${createHash("sha256").update(skelInput + domContents).digest("hex").slice(0, 8)}`, agent: "plan-writer", action: null,
      input: skelInput, outputClaim: planSkeletonAbs(runDir), acceptGate: skelGate,
    };
    const runPlanProjection = async () => {
      let skelRes = await slots.run(() => dispatchJob(run, runDir, skelSpec, deps, { snapshot: skelSnap }));
      let skelAnswer = parseJsonTail(skelRes.reused ? readFileSync(skelSnap, "utf-8") : skelRes.text) ?? {};
      let skelReworked = false;
      // 方面归类闭合闸（每程序恰归一方面/名头唯一/定稿一致）：1 轮定向回修后停线
      let closure = aspectClosureMisses(skelAnswer.aspects, programs, fixedGroup.fixed ? fixedGroup.aspects : null);
      if (closure.length) {
        skelReworked = true;
        const missText = closure.join("\n");
        const fp = createHash("sha256").update(missText + skelSpec.jobId).digest("hex").slice(0, 8);
        const fixInput = `${skelInput}\n\n**退件回修（方面归类闭合闸，机器可判，须清零）**：上轮骨架回执方面归类缺以下项：\n${missText}\n\n修正办法：按判据补齐方面归类（每程序恰归一方面、全部程序覆盖、方面名/节头唯一、节头逐字含方面名${fixedGroup.fixed ? "、定稿归类照抄 programs.json 审计重点方面禁改" : ""}）；骨架文件标记仍须恰好一次。重写骨架与回执。`;
        skelRes = await slots.run(() => dispatchJob(run, runDir, { jobId: `flow2-s2:plan:skel:rework:${fp}`, agent: "plan-writer", action: null, input: fixInput, outputClaim: planSkeletonAbs(runDir), acceptGate: skelGate }, deps, { snapshot: skelSnap }));
        skelAnswer = parseJsonTail(skelRes.reused ? readFileSync(skelSnap, "utf-8") : skelRes.text) ?? {};
        closure = aspectClosureMisses(skelAnswer.aspects, programs, fixedGroup.fixed ? fixedGroup.aspects : null);
        if (closure.length) throw Object.assign(new Error(`方案方面归类闭合闸 FAIL（自动回修 1 轮后仍缺 ${closure.length} 项）：${closure.slice(0, 5).join("；")}${closure.length > 5 ? `（另有 ${closure.length - 5} 条）` : ""}——须人工裁定`), { code: "GATE" });
      }
      skelGate(); // 标记复查（acceptGate 只在缺件时触发）
      const frontText = readFileSync(planSkeletonAbs(runDir), "utf-8");
      // 方面节派单（逐方面并行，write-only lossless brief）
      const aspects = (skelAnswer.aspects ?? []).map((a, idx) => ({
        idx, 方面名: String(a.方面名).trim(), 节头: String(a.节头).trim(),
        programs: (a.程序 ?? []).map((pid) => programs.find((p) => String(p.id) === String(pid))).filter(Boolean),
      }));
      const secJobs = aspects.map((a) => {
        const items = a.programs.map((p) => ({ program: p, sources: sourcesOf(p) }));
        const domSet = new Set(items.flatMap((it) => (it.program.合并来源 ?? []).map((s) => s.域)));
        const riskLines = [...domainDocs.entries()].filter(([dn]) => domSet.has(dn)).flatMap(([dn, d]) => (d?.风险研判 ?? []).map((r) => `- 【${dn}】${r.风险点}（依据 ${r.依据}；权重 ${r.风险权重 ?? "未标注"}；证据深度 ${r.证据深度 ?? "未标注"}）`));
        const otherAspects = aspects.filter((x) => x.idx !== a.idx).map((x) => ({ 方面名: x.方面名, programs: x.programs.map((p) => ({ id: p.id, 事项名称: p.事项名称 })) }));
        const input = planSectionPrompt({ projectRoot, runDir, facts: facts.facts, aspect: a, items, frontText, otherAspects, analyzed, riskLines });
        const abs = planSectionAbs(runDir, a.idx);
        const gate = () => {
          if (!existsSync(abs)) throw Object.assign(new Error(`方案方面节机读闸 FAIL：「${a.方面名}」节未落盘（${abs}）`), { code: "GATE" });
          const ms = planSectionMisses(readFileSync(abs, "utf-8"), a);
          if (ms.length) throw Object.assign(new Error(`方案方面节机读闸 FAIL：${ms.join("；")}`), { code: "GATE" });
        };
        return { idx: a.idx, aspect: a, input, abs, gate, jobId: `flow2-s2:plan:sec:a${String(a.idx).padStart(2, "0")}:${createHash("sha256").update(input).digest("hex").slice(0, 8)}` };
      });
      const secPool = await runPool(secJobs.map((j) => ({ id: `a${j.idx}`, agent: "section-writer", job: j })), {
        concurrency: WRITE_CONCURRENCY, perAgentCap: WRITE_CONCURRENCY,
        worker: async ({ job }) => {
          try {
            const r = await slots.run(() => dispatchJob(run, runDir, { jobId: job.jobId, agent: "section-writer", action: null, input: job.input, outputClaim: job.abs, acceptGate: job.gate }, deps, { snapshot: join(secSnapDir, `a${job.idx}.json`) }));
            return { status: "done", idx: job.idx, reused: r.reused };
          } catch (e) { return { status: "failed", idx: job.idx, reason: e.message }; }
        },
      });
      let secResults = secPool.results;
      const secFailed = secResults.filter((x) => x.status !== "done");
      if (secFailed.length) throw Object.assign(new Error(`方案方面节投影失败（${secFailed.map((x) => `a${x.idx}：${x.reason}`).join("；")}）——整件不拼接不送审`), { code: "GATE" });
      // 写手级内容闸复查并入下方定向回修循环（缺件已由 secFailed 拦；错节头/缺覆盖/超长在盘→回修一轮，仍缺停线）
      // 方面节定向回修（1 轮）：只重派命中方面
      let secReworked = false;
      const secMissJobs = [];
      for (const j of secJobs) {
        const ms = planSectionMisses(readFileSync(j.abs, "utf-8"), j.aspect);
        if (ms.length) secMissJobs.push({ j, ms });
      }
      if (secMissJobs.length) {
        secReworked = true;
        let pending = secMissJobs;
        for (let round = 1; round <= 2 && pending.length; round++) { // 实测后续：长度回修给 2 轮（1 轮常删不够），轮次进指纹防同号复用
          const rwPool = await runPool(pending.map(({ j }) => ({ id: `a${j.idx}`, agent: "section-writer", job: j, round })), {
            concurrency: WRITE_CONCURRENCY, perAgentCap: WRITE_CONCURRENCY,
            worker: async ({ job, round }) => {
              const ms = planSectionMisses(readFileSync(job.abs, "utf-8"), job.aspect);
              const missText = ms.join("\n");
              const fp = createHash("sha256").update(missText + job.jobId + `:r${round}`).digest("hex").slice(0, 8);
              const input = `${job.input}\n\n**退件回修（方面节受理闸，第${round}轮，机器可判，须清零）**：上轮本节缺以下项：\n${missText}\n\n修正办法：节头首行逐字照抄「${job.aspect.节头}」；覆盖本方面全部程序（编号或事项名称）。**若超长度预算：必须实质删减到达标，不是微调——删修饰语/与前章及他方面重复的风险叙述/逐条明细/机械操作步骤/阈值表，每程序压缩到一行概述（编号＋事项名称＋风险依据＋粗写方向），编号与核心风险依据保留；交付前自己数字数，正文严格 ≤${PLAN_SECTION_MAX_CHARS} 字符且非空行 ≤${PLAN_SECTION_MAX_LINES} 行，超一字即再删。**重写本节文件。`;
              try {
                const r = await slots.run(() => dispatchJob(run, runDir, { jobId: `flow2-s2:plan:sec:rework:a${String(job.idx).padStart(2, "0")}:r${round}:${fp}`, agent: "section-writer", action: null, input, outputClaim: job.abs, acceptGate: job.gate }, deps, { snapshot: join(secSnapDir, `a${job.idx}-rework-r${round}.json`) }));
                return { status: "done", idx: job.idx, reused: r.reused };
              } catch (e) { return { status: "failed", idx: job.idx, reason: e.message }; }
            },
          });
          const rwFailed = rwPool.results.filter((x) => x.status !== "done");
          if (rwFailed.length) throw Object.assign(new Error(`方案方面节回修失败（${rwFailed.map((x) => `a${x.idx}：${x.reason}`).join("；")}）——须人工裁定`), { code: "GATE" });
          pending = pending.filter(({ j }) => planSectionMisses(readFileSync(j.abs, "utf-8"), j.aspect).length);
        }
        if (pending.length) {
          const ms = pending.flatMap(({ j }) => planSectionMisses(readFileSync(j.abs, "utf-8"), j.aspect));
          throw Object.assign(new Error(`方案方面节受理闸 FAIL（自动回修 2 轮后仍缺）：${ms.join("；")}——须人工裁定`), { code: "GATE" });
        }
      }
      const planPartsReused = skelRes.reused && !skelReworked && secResults.every((x) => x.reused) && !secReworked;
      let polishReused;
      if (planPartsReused && existsSync(planDraftAbs(runDir))) {
        polishReused = true; // 全复用且整件在盘→不重拼不重抛光（保 HRC/G1 返工成果）
      } else {
        const sections = aspects.map((a) => readFileSync(planSectionAbs(runDir, a.idx), "utf-8"));
        writeFileSync(planDraftAbs(runDir), assemblePlanMd({ skeletonText: frontText, sections }), "utf-8");
        const polishInput = planPolishPrompt({ runDir, programs });
        const polishSpec = {
          jobId: `flow2-s2:plan:polish:${createHash("sha256").update(polishInput + readFileSync(planDraftAbs(runDir), "utf-8")).digest("hex").slice(0, 8)}`, agent: "plan-writer", action: null,
          input: polishInput, outputClaim: planDraftAbs(runDir), acceptGate: planMachineGate,
        };
        const polishRes = await slots.run(() => dispatchJob(run, runDir, polishSpec, deps, { snapshot: polishSnap }));
        polishReused = polishRes.reused;
      }
      return { reused: planPartsReused && polishReused, skeletonAnswer: skelAnswer };
    };

    // ── 4B. 附表投影：基底 5 路（agg 全量视野∥独立表 write-only）∥ T13 逐程序池 → 纯代码拼接 ──
    const basePartJobs = APP_BASE_GROUPS.map((group) => {
      let requiredInputs = [];
      const canRead = loadAgentsForRun(runDir)[group.agent]?.tools.includes("read");
      const publishSources = canRead ? (key, inputs) => {
        requiredInputs = publishAppBaseSources(runDir, key, inputs);
        return requiredInputs;
      } : undefined;
      const input = appBasePartPrompt({ group, projectRoot, runDir, facts: facts.facts, programs, domainFiles, domainDocs, analyzed, domains, domainPlan, registryMeta, gaps, overview, policyLines, publishSources });
      const abs = appBasePartAbs(runDir, group.key);
      const gate = () => {
        if (!existsSync(abs)) throw Object.assign(new Error(`附表基底部件机读闸 FAIL：${group.key} 部件未落盘（${abs}）`), { code: "GATE" });
        const ms = appBasePartMisses(readFileSync(abs, "utf-8"), group.tables);
        if (ms.length) throw Object.assign(new Error(`附表基底部件机读闸 FAIL（${group.key}）：${ms.join("；")}`), { code: "GATE" });
      };
      return { key: group.key, group, input, requiredInputs, abs, gate, agent: group.agent, jobId: `flow2-s2:appbase:${group.key}:${createHash("sha256").update(input + (group.fullView ? domContents : "")).digest("hex").slice(0, 8)}` };
    });
    // T13 批量派单（P1-c，不变）：每写手领一批程序，逐程序写节文件；输入含本批 units 切片——units 回修换版→指纹变→新写手→重拼接
    // 叶子拆合分流（feat/t13-leaf-decompose）：超密程序（单元≥4）走 map-reduce，其余保持批量单遍——
    // 分流只改执行过程不改程序编号，出口契约/受理闸/回修环全复用。
    const unitsOfPid = (pid) => units.filter((u) => String(u?.programId) === String(pid));
    const { densePrograms, normalPrograms } = partitionDensePrograms(programs, unitsOfPid, Number(process.env.AUDIT2_T13_DENSE_THRESHOLD) || DENSE_UNIT_THRESHOLD);
    const denseItems = densePrograms.map((p) => ({ program: p, units: unitsOfPid(p.id), sources: sourcesOf(p) }));
    const t13Batches = batchPrograms(normalPrograms, UNIT_WRITER_BATCH);
    const t13Jobs = t13Batches.map((b) => {
      const items = b.programs.map((p) => ({ program: p, units: units.filter((u) => String(u?.programId) === String(p.id)), sources: sourcesOf(p) }));
      const input = t13SectionPrompt({ projectRoot, runDir, facts: facts.facts, items });
      const absList = b.programs.map((p) => t13SectionAbs(runDir, p.id));
      return {
        idx: b.idx, pids: b.programs.map((p) => String(p.id)), absList, input,
        jobId: `flow2-s2:t13:b${String(b.idx).padStart(2, "0")}:${createHash("sha256").update(input).digest("hex").slice(0, 8)}`,
        gate: () => { // 写手级受理闸（对齐闸同判据前移＋长度预算）；判据抽 t13SectionMisses 与定向回修共用
          const misses = b.programs.flatMap((p) => t13SectionMisses(p, t13SectionAbs(runDir, p.id)));
          if (misses.length) throw Object.assign(new Error(`附表 T13 机读闸 FAIL：${misses.join("；")}`), { code: "GATE" });
        },
      };
    });
    const appSnap = join(runDir, "flow2-s2-appendix.json"); // 返工路快照（align/G1 revise 复用）
    const baseSnapDir = join(runDir, "flow2-s2-appbase");
    mkdirSync(baseSnapDir, { recursive: true });
    const runAppProjection = async () => {
      const [basePool, t13Pool] = await Promise.all([
        runPool(basePartJobs.map((j) => ({ id: j.key, agent: j.agent, job: j })), {
          concurrency: WRITE_CONCURRENCY, perAgentCap: WRITE_CONCURRENCY,
          worker: async ({ job }) => {
            try {
              const r = await slots.run(() => dispatchJob(run, runDir, { jobId: job.jobId, agent: job.agent, action: null, input: job.input, requiredInputs: job.requiredInputs, outputClaim: job.abs, acceptGate: job.gate }, deps, { snapshot: join(baseSnapDir, `${job.key}.json`) }));
              return { status: "done", key: job.key, reused: r.reused };
            } catch (e) { return { status: "failed", key: job.key, reason: e.message }; }
          },
        }),
        (async () => {
          // 叶子管线（map 扇出→barrier→reduce）与 base 并行；完成后再派 t13 批池——
          // 超密程序伪批条目挂 reduce jobId（已 done），批池派到走同号同参复用零模型；
          // 受理闸/定向回修环对伪批条目同判据生效。串行前置会吃掉 base 的并行窗口（A/B 仿真实证）。
          const leafEntries = await runT13LeafPool({
            run, runDir, denseItems, facts: facts.facts, deps, slots, dispatchJob,
            gateOf: (p, abs) => {
              const misses = t13SectionMisses(p, abs);
              if (misses.length) throw Object.assign(new Error(`附表 T13 机读闸 FAIL：${misses.join("；")}`), { code: "GATE" });
            },
            maxChars: T13_SECTION_MAX_CHARS, maxLines: T13_MAX_LINES,
            discipline: BENCH_DISCIPLINE_LINES, roleRule: HUMAN_ROLE_RULE, rulesDir: DEFAULT_RULES_DIR,
          });
          for (const e of leafEntries) {
            t13Jobs.push({ idx: t13Jobs.length, pids: [e.pid], absList: [e.abs], input: e.input, jobId: e.jobId, gate: e.gate });
          }
          return runPool(t13Jobs.map((j) => ({ id: `b${j.idx}`, agent: "section-writer", job: j })), {
          concurrency: WRITE_CONCURRENCY, perAgentCap: WRITE_CONCURRENCY,
          worker: async ({ job }) => {
            try {
              const r = await slots.run(() => dispatchJob(run, runDir, { jobId: job.jobId, agent: "section-writer", action: null, input: job.input, outputClaim: job.absList[0], outputClaims: job.absList.slice(1), acceptGate: job.gate }, deps));
              return { status: "done", idx: job.idx, reused: r.reused };
            } catch (e) { return { status: "failed", idx: job.idx, reason: e.message }; }
          },
          });
        })(),
      ]);
      const baseFailed = basePool.results.filter((x) => x.status !== "done");
      if (baseFailed.length) throw Object.assign(new Error(`附表基底部件投影失败（${baseFailed.map((x) => `${x.key}：${x.reason}`).join("；")}）——整件不拼接不送审`), { code: "GATE" });
      // 部件内容闸复查并入下方定向回修循环（缺件已由 baseFailed 拦；缺号/多号在盘→回修一轮，仍缺停线；拼接另有 T1—T12 闭合闸）
      // 基底部件定向回修（1 轮）：只重派命中部件
      let baseReworked = false;
      const baseMissJobs = basePartJobs.filter((j) => appBasePartMisses(readFileSync(j.abs, "utf-8"), j.group.tables).length);
      if (baseMissJobs.length) {
        baseReworked = true;
        const rwPool = await runPool(baseMissJobs.map((j) => ({ id: j.key, agent: j.agent, job: j })), {
          concurrency: WRITE_CONCURRENCY, perAgentCap: WRITE_CONCURRENCY,
          worker: async ({ job }) => {
            const ms = appBasePartMisses(readFileSync(job.abs, "utf-8"), job.group.tables);
            const missText = ms.join("\n");
            const fp = createHash("sha256").update(missText + job.jobId).digest("hex").slice(0, 8);
            const input = `${job.input}\n\n**退件回修（基底部件受理闸，机器可判，须清零）**：上轮本部件缺以下项：\n${missText}\n\n修正办法：文件含且仅含本部件节号 ${job.group.tables.map((n) => `T${n}`).join("、")}（## T<号> 节头），每节非空 pipe 表，不写其余 T 节。重写本部件文件。`;
            try {
              const r = await slots.run(() => dispatchJob(run, runDir, { jobId: `flow2-s2:appbase:${job.key}:rework:${fp}`, agent: job.agent, action: null, input, requiredInputs: job.requiredInputs, outputClaim: job.abs, acceptGate: job.gate }, deps, { snapshot: join(baseSnapDir, `${job.key}-rework.json`) }));
              return { status: "done", key: job.key, reused: r.reused };
            } catch (e) { return { status: "failed", key: job.key, reason: e.message }; }
          },
        });
        const rwFailed = rwPool.results.filter((x) => x.status !== "done");
        if (rwFailed.length) throw Object.assign(new Error(`附表基底部件回修失败（${rwFailed.map((x) => `${x.key}：${x.reason}`).join("；")}）——须人工裁定`), { code: "GATE" });
        for (const j of baseMissJobs) {
          const ms = appBasePartMisses(readFileSync(j.abs, "utf-8"), j.group.tables);
          if (ms.length) throw Object.assign(new Error(`附表基底部件受理闸 FAIL（自动回修 1 轮后仍缺）：${ms.join("；")}——须人工裁定`), { code: "GATE" });
        }
      }
      const t13Failed = t13Pool.results.filter((x) => x.status !== "done");
      if (t13Failed.length) throw Object.assign(new Error(`附表 T13 批量投影失败（${t13Failed.map((x) => `b${x.idx}：${x.reason}`).join("；")}）——整件不拼接不送审`), { code: "GATE" });
      // T13 定向回修（1 轮，镜像基底回修）：拼接前复查命中节（超长度/缺要素/格式/节头）→只重派命中批→复查仍缺停线。
      // 闸判据不减（t13SectionMisses 与 j.gate 同源）；早停 run 续跑清障后首次跑到长度闸不再硬停无回修。
      let t13Reworked = false;
      const t13MissJobs = t13Jobs.filter((j) => j.pids.some((pid) => {
        const p = programs.find((x) => String(x.id) === pid);
        return p && t13SectionMisses(p, t13SectionAbs(runDir, pid)).length;
      }));
      if (t13MissJobs.length) {
        t13Reworked = true;
        let pending = t13MissJobs;
        for (let round = 1; round <= 2 && pending.length; round++) { // 实测后续：长度回修给 2 轮，轮次进指纹防同号复用
        const rwPool = await runPool(pending.map((j) => ({ id: `b${j.idx}`, agent: "section-writer", job: j, round })), {
          concurrency: WRITE_CONCURRENCY, perAgentCap: WRITE_CONCURRENCY,
          worker: async ({ job, round }) => {
            const ms = job.pids.flatMap((pid) => {
              const p = programs.find((x) => String(x.id) === pid);
              return p ? t13SectionMisses(p, t13SectionAbs(runDir, pid)) : [];
            });
            const missText = ms.join("\n");
            const fp = createHash("sha256").update(missText + job.jobId + `:r${round}`).digest("hex").slice(0, 8);
            // 回修收敛强化（融合 main 6a762b2 逐要素字数预算＋只重写命中节＋留余量，与本分支 2 轮循环）：
            // 整批替换会连带重写已合格节引入新超额（P15 两轮 1890→1948 实案），故只重写命中节。
            const hitPids = job.pids.filter((pid) => {
              const p = programs.find((x) => String(x.id) === pid);
              return p && t13SectionMisses(p, t13SectionAbs(runDir, pid)).length;
            });
            const input = `${job.input}\n\n**退件回修（T13 受理闸，第${round}轮，机器可判，须清零）**：上轮本批以下节不合格：\n${missText}\n\n修正办法：每节首行节头逐字＝「### P程序号 事项名称」；含「核查思路」与「验收口径」两要素；**每节正文目标 ≤${T13_SECTION_MAX_CHARS - 100} 字符（硬上限 ${T13_SECTION_MAX_CHARS}，留余量防贴线）、非空行 ≤${T13_MAX_LINES} 行**。逐要素字数预算：风险依据 ≤150 字（只留制度名+条款号+关键短语，禁照抄条款全文与台账数字铺陈）、目标 ≤80 字、核查思路 ≤450 字、验收口径 ≤350 字、其余要素各 ≤80 字一行；超预算先删修饰从句与重复表述，编号辨析/误认风险/三方核验等实质关注点保留要点短语，细节留执行阶段。**只重写上述命中节文件（${hitPids.join("、")}），本批其余已合格节一字不动**。`;
            try {
              const r = await slots.run(() => dispatchJob(run, runDir, { jobId: `flow2-s2:t13:b${String(job.idx).padStart(2, "0")}:rework:r${round}:${fp}`, agent: "section-writer", action: null, input, outputClaim: job.absList[0], outputClaims: job.absList.slice(1), acceptGate: job.gate }, deps));
              return { status: "done", idx: job.idx, reused: r.reused };
            } catch (e) { return { status: "failed", idx: job.idx, reason: e.message }; }
          },
        });
        const rwFailed = rwPool.results.filter((x) => x.status !== "done");
        if (rwFailed.length) throw Object.assign(new Error(`附表 T13 回修失败（${rwFailed.map((x) => `b${x.idx}：${x.reason}`).join("；")}）——须人工裁定`), { code: "GATE" });
        pending = pending.filter((j) => j.pids.some((pid) => { const p = programs.find((x) => String(x.id) === pid); return p && t13SectionMisses(p, t13SectionAbs(runDir, pid)).length; }));
        }
        if (pending.length) for (const j of t13Jobs) j.gate(); // 2轮仍缺→复查全批停线（闸判据不减）
      }
      // 拼接（条件）：基底/T13 全复用且整件在盘→不重拼（保 HRC/G1 返工成果）；否则从部件拼接。
      const baseReused = basePool.results.every((x) => x.reused) && !baseReworked;
      const appReused = baseReused && t13Pool.results.every((x) => x.reused) && !t13Reworked;
      if (!appReused || !existsSync(appDraftAbs(runDir))) {
        const parts = new Map(basePartJobs.map((j) => [j.key, readFileSync(j.abs, "utf-8")]));
        writeFileSync(appBaseAbs(runDir), assembleAppBaseMd(parts), "utf-8"); // 基底拼接件（T1—T12，留痕＋渲染源）
        const sections = new Map(programs.map((p) => [String(p.id), readFileSync(t13SectionAbs(runDir, p.id), "utf-8")]));
        writeFileSync(appDraftAbs(runDir), assembleAppendixMd({ baseText: readFileSync(appBaseAbs(runDir), "utf-8"), sections, programs, units, domains, domainPlan, domainDocs }), "utf-8");
      }
      return { reused: appReused, t13Results: t13Pool.results };
    };

    const [planGen, appGen] = await Promise.all([runPlanProjection(), runAppProjection()]);
    keepAbs(join(projectRoot, LEDGER_REL), ledgerBefore);
    // 缺口建议来自骨架回执（元数据级研判在骨架段）；G1 返工路（plan:rN）改写 planSnap——
    // 全复用 resume 时以 planSnap 为准（保返工后缺口面），否则用骨架回执（同旧版 planRes.reused→planSnap 口径）。
    const planAnswer = (planGen.reused && existsSync(planSnap) ? parseJsonTail(readFileSync(planSnap, "utf-8")) : null) ?? planGen.skeletonAnswer;

    // 方案/附表机读闸（fail-closed）：落盘且非空（与 acceptGate 同一口径，派发后复查）
    planMachineGate();
    appMachineGate();

    // ── 5. 渲染出厂（C01 重排）：定义先置，调用挪到"源稿全部定稿"（对齐闸+人读机扫）之后──
    //     渲染对账：runDir/flow2-s2-render-state.json 记录源稿 4 件与出厂件 3 件的 sha。
    //     docx/xlsx 字节含打包时间戳，同版重渲染字节也变——人审批准绑定出厂件 sha，
    //     无谓重渲染会无意义失效旧批准；故源稿全同且出厂件与记录逐字节一致才跳过。
    //     出厂件被外部改写 = 与记录不符 → 重渲染恢复批准版（自愈对账）。
    const RENDER_STATE = join(runDir, "flow2-s2-render-state.json");
    // 源稿 4 件混合两基：md 在 runDir 中间稿（绝对路径）、json 在项目根 deliverables——对账键用逻辑名，sha 按各自绝对路径取
    const SRC_FILES = [
      { key: join(MID_DIR, PLAN_MD_NAME), abs: planDraftAbs(runDir) },
      { key: join(MID_DIR, APP_MD_NAME), abs: appDraftAbs(runDir) },
      { key: PROGRAMS_REL, abs: join(projectRoot, PROGRAMS_REL) },
      { key: UNITS_REL, abs: join(projectRoot, UNITS_REL) },
    ];
    const OUT_RELS = [PLAN_DOCX_REL, APP_XLSX_REL, PROC_XLSX_REL];
    const shaAbs = (abs) => { const b = absBytes(abs); return b ? createHash("sha256").update(b).digest("hex") : null; };
    const renderPair = async () => {
      const sources = Object.fromEntries(SRC_FILES.map((f) => [f.key, shaAbs(f.abs)]));
      let prev = null;
      try { prev = JSON.parse(readFileSync(RENDER_STATE, "utf-8")); } catch { /* 无记录即全量渲染 */ }
      const intact = prev?.outputs && OUT_RELS.every((rel) => shaAbs(join(projectRoot, rel)) === prev.outputs[rel]);
      if (prev && intact && SRC_FILES.every((f) => prev.sources?.[f.key] === sources[f.key])) return { reused: true };
      const py = deps.spawnPy ?? spawnPyCapture;
      const r1 = await py(join(HERE, "render-plan-docx.py"), [planDraftAbs(runDir), join(projectRoot, PLAN_DOCX_REL)], { cwd: projectRoot });
      if (!existsSync(join(projectRoot, PLAN_DOCX_REL))) {
        throw Object.assign(new Error(`方案 Word 出厂失败：渲染未产出 ${PLAN_DOCX_REL}——${r1.text.trim().slice(-200)}`), { code: "GATE" });
      }
      const r2 = await py(join(HERE, "render-appendix-xlsx.py"), [appDraftAbs(runDir), join(projectRoot, APP_XLSX_REL)], { cwd: projectRoot });
      if (!existsSync(join(projectRoot, APP_XLSX_REL))) {
        throw Object.assign(new Error(`附表 Excel 出厂失败：渲染未产出 ${APP_XLSX_REL}——${r2.text.trim().slice(-200)}`), { code: "GATE" });
      }
      const r3 = await py(join(HERE, "render-procedures-xlsx.py"), [projectRoot, join(projectRoot, PROC_XLSX_REL)], { cwd: projectRoot });
      if (!existsSync(join(projectRoot, PROC_XLSX_REL))) {
        throw Object.assign(new Error(`程序明细 Excel 出厂失败：渲染未产出 ${PROC_XLSX_REL}——${r3.text.trim().slice(-200)}`), { code: "GATE" });
      }
      writeFileSync(RENDER_STATE, JSON.stringify({ sources, outputs: Object.fromEntries(OUT_RELS.map((rel) => [rel, shaAbs(join(projectRoot, rel))])) }, null, 2), "utf-8");
      return { reused: false };
    };

    // ── 6. 对齐闸：双路投影 ↔ programs.json 逐条对齐；不合格自动回修一轮，仍不合格停线 ──
    //     C01：对齐全程在源稿（md）层完成，不夹渲染（回修后不再即时渲染，统一由第 8 节出厂）。
    if (process.env.S2DBG) { console.error("[S2DBG] programs:", JSON.stringify(programs.map((x) => x.id))); console.error("[S2DBG] programs.json 磁盘:", existsSync(join(projectRoot, PROGRAMS_REL)) ? readFileSync(join(projectRoot, PROGRAMS_REL), "utf-8").slice(0, 160) : "缺"); }
    let misses = s2AlignGate(runDir, programs);
    if (misses.length) {
      const planMiss = misses.some((m) => m.startsWith("方案"));
      const appMiss = misses.some((m) => m.startsWith("附表"));
      const fixJobs = [];
      if (planMiss) fixJobs.push(dispatchJob(run, runDir, {
        jobId: "flow2-s2:plan:align", agent: "plan-writer", action: null,
        input: `${planInput}\n【对齐闸回修】程序清单已定稿，但方案正文与它对不上，逐条修正（只改本文件，禁动 programs.json 与附表）：\n${misses.filter((m) => m.startsWith("方案")).join("\n")}\n改完落盘。回执最后一行 JSON：{"done":true}`,
        outputClaim: planDraftAbs(runDir),
      }, deps, { snapshot: planSnap }));
      if (appMiss) fixJobs.push(dispatchJob(run, runDir, {
        jobId: "flow2-s2:app:align", agent: "audit-scientist", action: null,
        input: `${appInput}\n【对齐闸回修】程序清单已定稿，但附表与它对不上，逐条修正（只改本文件，禁动 programs.json 与方案）：\n${misses.filter((m) => m.startsWith("附表")).join("\n")}\n改完落盘。回执最后一行 JSON：{"done":true}`,
        outputClaim: appDraftAbs(runDir),
      }, deps, { snapshot: appSnap }));
      await Promise.all(fixJobs);
      misses = s2AlignGate(runDir, programs);
      if (misses.length) {
        throw Object.assign(new Error(`方案/附表对齐闸 FAIL（自动回修一轮后仍不合格，停线交人工）：${misses.join("；")}`), { code: "GATE" });
      }
    }

    let planGaps = normalizePlanGaps(planAnswer.gaps); // 元数据级缺口建议（§8）：判定归 G1 人审，确认前不入主清单
    // G1 送审件 = 出厂形态：Word 方案 + Excel 附表 + 程序明细 + programs.json（+缺口/机扫未过项）。
    // 人读机扫不停线：未过即带规则与原文派回对应写手改到合格（每文件≤3轮）；仍未过的逐条随 G1 交人工裁定。
    const g1Deliverables = [PLAN_DOCX_REL, APP_XLSX_REL, PROC_XLSX_REL, PROGRAMS_REL];
    const refreshGapFile = () => {
      const all = [...gaps, ...planGaps];
      const at = g1Deliverables.indexOf(GAP_REL);
      if (all.length) {
        writeGapFile(projectRoot, all); // 建议稿随方案一并送审；实读失败留痕不随返工丢
        if (at < 0) g1Deliverables.push(GAP_REL);
      } else {
        rmSync(join(projectRoot, GAP_REL), { force: true }); // 返工清空建议：清单撤件，不留旧版
        if (at >= 0) g1Deliverables.splice(at, 1);
      }
      return all;
    };
    refreshGapFile();
    const unitsReused = expandPool.results.every((x) => x.reused) && reworkResults.every((x) => x.reused);
    const allReused = domainPlanReused && domOk.length === domains.length && mergeRes.reused && unitsReused && planGen.reused && appGen.reused
      && !getJob(runDir, "flow2-s2:plan:align") && !getJob(runDir, "flow2-s2:app:align");

    // ── 7. 人读机扫返工（源稿定稿的最后一步——此后只许渲染/机检/快照，不再改 md）──
    // C01 送审绑定：快照 = 出厂件字节 + 上游输入集合（项目事实/已分析资料/域产物/程序/单元）。
    // 业务版本 = 方案输入指纹段（同机扫轮次口径）；人审标签 = 业务版本 + snapshotHash（review.mjs 组合）。
    const bizTag = () => `S2方案批:${planSpec.jobId.split(":").pop()}`;
    const s2InputBindings = () => ({
      facts: facts.facts,
      materials: reg.list(projectRoot).filter((i) => i.status === "已分析")
        .map((i) => ({ itemId: i.itemId, source: i.source ?? "", summary: i.summary ?? "" }))
        .sort((a, b) => (a.itemId < b.itemId ? -1 : 1)),
      domains: domainFiles.map((f) => ({ file: f.split(/[\\/]/).join("/"), sha256: shaAbs(join(projectRoot, f)) })).sort((a, b) => (a.file < b.file ? -1 : 1)),
      domainPlan: { domains, sha256: shaAbs(join(projectRoot, DOMAIN_PLAN_REL)) }, // 域划分进批准绑定：研判换版→旧确认失配
      programs: programs.map((p) => ({ id: p.id, 事项名称: p.事项名称 })),
      units: units.map((u) => u.unitId).sort(),
    });
    let currentSnapshot = null;
    const captureNow = async () => {
      currentSnapshot = await captureArtifactSnapshot({
        projectRoot, files: g1Deliverables.filter((rel) => existsSync(join(projectRoot, rel))),
        sourceRevision: bizTag(), inputBindings: s2InputBindings(),
      });
      return currentSnapshot;
    };
    // 本次没出新稿且人已亲自确认过 G1（整段测试授权不算）：不再扫不再改。
    // 判定用当前预快照的批次标签——出厂件或上游基线变了即不命中，照扫照改重新送审。
    let preSnap = null;
    try { preSnap = await captureNow(); } catch { preSnap = null; } // 首跑尚无出厂件：照扫
    if (!(allReused && preSnap && checkpointCleared(runDir, projectRoot, "S2", { strict: true, matterTag: snapshotMatterTag(bizTag(), preSnap) }))) {
      // 机扫轮次挂在版本指纹上：新输入新方案 = 新 tag 另起 ≤3 轮，不沿用旧版轮次（同旧 plan-hash 口径）
      const hrcState = await settleHumanReadable(run, runDir, projectRoot, deps, { tag: planSpec.jobId.split(":").pop(), deliverables: g1Deliverables });
      // A3：人读机扫预算耗尽/机扫未执行 → 保留诊断（未过项清单）并阻断放行——机扫未执行不等于 ERROR=0，不走进 G1。
      if (!hrcState.pass) throw Object.assign(new Error(`S2 人读机扫未通过（自动返工预算已尽或机扫未执行）：诊断见 ${HRC_FINDINGS_REL}——修复后重跑同命令（阻断放行，不把不合格件送进 G1）`), { code: "GATE" });
    }

    // ── 8. 渲染出厂 → 真实 Office 读取/机检 → 出厂件快照（送审绑定对象）──
    await renderPair();
    await (deps.inspectOffice ?? (async () => s2OfficeInspect(projectRoot, runDir, { programs, units })))();
    await captureNow();
    // ── 8.5 A3 独立复核＋QA（G1 人审前；缺任一独立回执不放行）──
    // 范围具体化：方案与 programs/units 同版一致、事实引用真实可溯、期间与项目事实一致；
    // 不重做 S3 才发生的核查（核查结论复核归 S3/S4 链）。verifier 与 QA 可独立检查，并行派发。
    // R7：S2 独立复核＋QA 统一验收函数——首次成稿与 G1 审改返工后都调用（同一完整验收链）。
    const runS2Review = async () => {
      const s2Coverage = [{
        object: "审计方案+程序清单+方案附表+程序明细", snapshotHash: currentSnapshot.snapshotHash,
        files: g1Deliverables.filter((r) => existsSync(join(projectRoot, r))).map((r) => String(r).replaceAll("\\", "/")),
        programs: programs.map((p) => p.id), units: units.map((u) => u.unitId),
      }];
      const s2Review = await stageReview({
        run, runDir, deps, dispatchJob, stage: "S2", objectId: "s2:plan-package", owner: "plan-writer",
        verifyPrompt: [
          `你是 verifier。当前为 flow-v2 S2：审计方案+程序清单独立复核（不把作者自检当独立复核）。`,
          `复核对象（当前保存件）：deliverables/审计方案.docx、deliverables/方案附表.xlsx、deliverables/审计程序明细.xlsx、deliverables/programs.json、deliverables/units.json；中间稿在 runDir/中间稿/。`,
          `检查范围（S2 具体化）：`,
          `1. 同版——方案正文审计重点及程序与 programs.json 逐条同版（程序号/事项名称/风险依据一致），附表 T13 执行明细与 units.json 一致；`,
          `2. 引用——方案风险研判引用的资料与事实在项目实际材料/分析产物中真实存在（不编造引用），引用往年内审资料标注了主体/期间限制；`,
          `3. 期间与主体——方案载明被审计单位/审计期间与 project_profile/project_brief.md 逐字一致；`,
          `4. 验收口径——每条程序的验收口径是合格契约（结构/覆盖要求），不预填结果数值（答案前置禁令）。`,
          `不复核：核查结论（S3 才发生）、底稿（S4 的事）。`,
          `验收对象版本：${JSON.stringify(s2Coverage)}`,
          `必须读取当前保存件逐项核对，原样回显 coverage；缺对象/版本失配不能通过。**coverage 必须是数组**：照下方示例数组逐字回显（每对象一条），不得把整个数组包成一个对象、不得增删条目（DR-E1A17DA4 实案：交成对象判没复核）。回复最后一行 JSON：`,
          `{"checks":[{"checkId":"V-01","level":"P0","text":"…"}],"coverage":${JSON.stringify(s2Coverage)},"done":true}（无 fail 给 checks 空数组，仍须完整 coverage 和 done）`,
        ].join("\n"),
        qaPrompt: [
          `你是 qa-gatekeeper。当前为 flow-v2 S2：方案包完整性机器检查。`,
          `检查：四件出厂件（方案 docx/附表 xlsx/程序明细 xlsx/programs.json+units.json）在盘非空；人读机扫已通过（机扫未执行不算过）；程序明细与 programs/units 条数一致；快照绑定当前件。`,
          `验收对象版本：${JSON.stringify(s2Coverage)}`,
          `须原样回显 coverage；不引用作者自检或 verifier 结论代验。`,
          `回复最后一行 JSON：{"fail_items":[{"id":1,"level":"P1","text":"…"}],"coverage":${JSON.stringify(s2Coverage)},"done":true}（无 fail 给 fail_items 空数组，仍须完整 coverage 和 done）`,
        ].join("\n"),
        coverage: s2Coverage,
      });
      if (!s2Review.green) {
        throw Object.assign(new Error(`S2 独立复核/QA 未通过（缺回执或阻断缺陷未决，不放行进 G1）：verifier=${s2Review.vValid.ok ? "有效" : s2Review.vValid.reason}｜qa=${s2Review.qValid.ok ? "有效" : s2Review.qValid.reason}｜阻断 ${s2Review.blocking.join("、") || "无"}——缺陷已登记 defect-registry（stage S2），修复后重跑同命令`), { code: "GATE" });
      }
    };
    await runS2Review();

    // ── 9. G1 审改回路（方案+附表+程序同版；flow-v2 strict 人工确认绑定出厂件快照）──
    const review = await deps.reviewDeliverable(run, {
      stage: "S2", g: "G1", label: "审计方案+程序清单（G1）",
      deliverables: g1Deliverables, maxRounds: 3,
      matterTag: bizTag, // 业务版本；review.mjs 叠加 snapshotHash 组成人审批次标签
      artifactSnapshot: () => currentSnapshot, // 现取：返工换版发生在回路内部
      currentInputBindings: s2InputBindings,
      revise: async (feedback, n) => {
        const before = { p: programsBytes(projectRoot), plan: absBytes(planDraftAbs(runDir)), app: absBytes(appDraftAbs(runDir)), ledger: fileBytes(projectRoot, LEDGER_REL) };
        // 双路互锁同 settleHumanReadable：两路串行，后一路以前一路成稿为恢复基准（并发无法归因跨路改动）
        const rs = await dispatchJob(run, runDir, {
          jobId: `flow2-s2:plan:r${n}`, agent: "plan-writer", action: null,
          input: `${planInput}\n【G1 返工 r${n}·人审意见】（逐条对照处理；只改方案正文，禁动 programs.json 与附表）：\n${feedback}\n改完落盘。回执最后一行 JSON：{"done":true}`,
          outputClaim: planDraftAbs(runDir),
        }, deps, { snapshot: planSnap });
        keepAbs(appDraftAbs(runDir), before.app); // 方案路不许动附表
        const planGuard = absBytes(planDraftAbs(runDir));
        await dispatchJob(run, runDir, {
          jobId: `flow2-s2:app:r${n}`, agent: "audit-scientist", action: null,
          input: `${appInput}\n【G1 返工 r${n}·人审意见】（逐条对照处理；只改附表，禁动 programs.json 与方案）：\n${feedback}\n改完落盘。回执最后一行 JSON：{"done":true}`,
          outputClaim: appDraftAbs(runDir),
        }, deps, { snapshot: appSnap });
        keepAbs(planDraftAbs(runDir), planGuard); // 附表路不许动方案（恢复到方案路成稿）
        keepPrograms(projectRoot, before.p);
        keepAbs(join(projectRoot, LEDGER_REL), before.ledger); // §8 返工路不许动主清单：缺口判定归人审确认后登记
        if (!existsSync(planDraftAbs(runDir)) || readFileSync(planDraftAbs(runDir), "utf-8").trim().length < 200) throw new Error(`G1 返工 r${n} 后方案缺失或过短`);
        const ra = parseJsonTail(rs.text) ?? {};
        planGaps = normalizePlanGaps(ra.gaps);
        refreshGapFile(); // 返工后缺口面变化：建议清单随方案同版更新（实读失败留痕保留）
        // C01 顺序：源稿返工完成 → 对齐闸 → 人读机扫 → 重渲染 → 机检 → 新快照（最后一步后不再改 md）
        const mis = s2AlignGate(runDir, programs);
        if (mis.length) throw Object.assign(new Error(`G1 返工 r${n} 后对齐闸 FAIL：${mis.join("；")}`), { code: "GATE" });
        const hrcState2 = await settleHumanReadable(run, runDir, projectRoot, deps, { tag: `g1r${n}`, deliverables: g1Deliverables });
        // A3：人读机扫预算耗尽/机扫未执行 → 保留诊断（未过项清单）并阻断放行——机扫未执行不等于 ERROR=0，不走进 G1。
        if (!hrcState2.pass) throw Object.assign(new Error(`S2 人读机扫未通过（自动返工预算已尽或机扫未执行）：诊断见 ${HRC_FINDINGS_REL}——修复后重跑同命令（阻断放行，不把不合格件送进 G1）`), { code: "GATE" });
        await renderPair();
        await (deps.inspectOffice ?? (async () => s2OfficeInspect(projectRoot, runDir, { programs, units })))();
        await captureNow(); // 返工出新版：快照换新，旧人工确认自动失配（review.mjs 批次标签含 snapshotHash）
        await runS2Review(); // R7：返工后重新执行段级双复核（首次/返工同一验收链）
      },
    });
    // §8 缺口归人：G1 人工确认通过才把缺口建议登记主清单（拟索取）；demand 规范键幂等，resume 重跑不双登
    if (review?.approved) {
      const registered = registerConfirmedGaps(projectRoot, planGaps, { decision: review.decision });
      if (registered.some((r) => r.ok && !r.reused)) await renderXlsx(projectRoot); // 有新登记才重派生外发清单
      // 门禁后归档自动化：G1 确认通过即自动派 scribe 归档
      await autoArchiveScribe(run, runDir, projectRoot, deps, { stage: "S2", decision: review.decision, submit: (spec) => dispatchJob(run, runDir, spec, deps, {}) });
    }
    return { ok: true, analyzed: analyzedCount, gaps: [...gaps, ...planGaps], programs: programs.length, domains: domains.length, review };
  } finally {
    await run.close?.();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFlow2S2(process.argv.slice(2)).then((r) => {
    if (r.review?.awaitingClearance) { console.log("停线等人工确认（exit 0）：人工通道确认后重跑同命令续跑"); process.exit(0); }
    if (r.review?.awaiting) { console.log("停线等反馈（exit 0）：写入 反馈/S2.md 后重跑同命令续跑"); process.exit(0); }
    console.log(JSON.stringify({ ok: r.ok, analyzed: r.analyzed, gaps: r.gaps.length, programs: r.programs, domains: r.domains, g1: r.review?.decision ?? null, clearedBy: r.review?.clearedBy ?? null }, null, 1));
  }).catch((e) => {
    console.error(`[flow2-s2] 停线：${e.message}`);
    process.exit(e.code === "REJECTED" ? 3 : 2);
  });
}

// ── Office 出厂件读取/机检（C01）──
// 真实打开 docx/xlsx（zip 部件 + XML 文本层）核对出厂件与当前源稿同版：
//   方案 docx：程序覆盖（id 或事项名称，与对齐闸同口径）+ 源稿指纹抽样（首个标题/收尾行/含数字行）；
//   附表 xlsx：sheet 集合 == 附表 md 的 ## 节（复刻渲染器命名规则）；
//   程序明细 xlsx：程序总览/执行明细数据行 == programs/units 条数。
// 检出落后即 GATE 停线重渲染，不放行旧字节进人审。
function zipMap(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("非 zip 件（无中央目录尾）");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const m = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) throw new Error("zip 中央目录损坏");
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const cmtLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.subarray(off + 46, off + 46 + nameLen).toString("utf-8");
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    m.set(name, { method, compSize, dataOff: localOff + 30 + lNameLen + lExtraLen });
    off += 46 + nameLen + extraLen + cmtLen;
  }
  return m;
}
function zipRead(buf, name) {
  const e = zipMap(buf).get(name);
  if (!e) throw new Error(`Office 件缺部件：${name}`);
  const raw = buf.subarray(e.dataOff, e.dataOff + e.compSize);
  return (e.method === 8 ? inflateRawSync(raw) : raw).toString("utf-8");
}
const xmlUnescape = (s) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
function extractDocxText(buf) {
  const xml = zipRead(buf, "word/document.xml");
  return xmlUnescape(xml.replace(/<w:tab\s*\/>/g, "\t").replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, ""));
}
function xlsxSheetTargets(buf) {
  const wb = zipRead(buf, "xl/workbook.xml");
  const rels = zipRead(buf, "xl/_rels/workbook.xml.rels");
  const attr = (tag, k) => new RegExp(`${k}="([^"]*)"`).exec(tag)?.[1] ?? "";
  const ridToTarget = new Map([...rels.matchAll(/<Relationship\b[^>]*\/?>/g)].map((m) => [attr(m[0], "Id"), attr(m[0], "Target")]));
  return new Map([...wb.matchAll(/<sheet\b[^>]*\/?>/g)]
    .map((m) => [xmlUnescape(attr(m[0], "name")), "xl/" + String(ridToTarget.get(attr(m[0], "r:id")) ?? "").replace(/^\//, "").replace(/^xl\//, "")]));
}
function xlsxSheets(buf) {
  return [...xlsxSheetTargets(buf).keys()];
}
function sheetRows(buf, sheetName) {
  const target = xlsxSheetTargets(buf).get(sheetName);
  if (!target) throw new Error(`xlsx 缺 sheet：${sheetName}`);
  const xml = zipRead(buf, target);
  const rows = (xml.match(/<row[\s>]/g) ?? []).length;
  return Math.max(0, rows - 1); // 去表头
}
const normText = (s) => String(s).replace(/\s+/g, "").replace(/[#*>`]/g, "").replace(/\|/g, "");
// 附表 md 节名 → sheet 名（复刻 render-appendix-xlsx.py：非法字符转空格、≤31 字符、_前言→前言）
const sheetNameOf = (title, idx) => {
  const base = title.replace(/[\\/*?[\]:]/g, " ").slice(0, 31) || `表${idx + 1}`;
  return base === "_前言" ? "前言" : base;
};

export function s2OfficeInspect(projectRoot, runDir, { programs = [], units = [] } = {}) {
  const problems = [];
  const readOut = (rel) => { const abs = join(projectRoot, rel); return existsSync(abs) ? readFileSync(abs) : null; };
  // ① 方案 docx
  const planMd = planDraftAbs(runDir);
  const docxBuf = readOut(PLAN_DOCX_REL);
  if (!docxBuf) problems.push(`缺出厂件 ${PLAN_DOCX_REL}`);
  else {
    let text = "";
    try { text = extractDocxText(docxBuf); } catch (e) { problems.push(`方案 docx 不可读（非有效 Office 件）：${e.message}`); }
    if (text) {
      const norm = normText(text);
      for (const p of programs) {
        if (!norm.includes(normText(p.id ?? "")) && !(p.事项名称 && norm.includes(normText(p.事项名称)))) {
          problems.push(`方案 docx 未覆盖程序 ${p.id}（${p.事项名称 ?? ""}）`);
        }
      }
      // 源稿指纹抽样：首个标题、收尾行、含数字行（金额/日期）——检出"源稿改了没重渲染"
      if (existsSync(planMd)) {
        const lines = readFileSync(planMd, "utf-8").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^\|[\s:|-]+\|$/.test(l));
        const head = lines.find((l) => l.startsWith("#"));
        const tail = [...lines].reverse().find((l) => !l.startsWith("|"));
        const numeric = lines.filter((l) => /\d/.test(l) && !l.startsWith("#")).slice(0, 3);
        for (const s of [...new Set([head, tail, ...numeric].filter(Boolean))]) {
          if (normText(s).length >= 6 && !norm.includes(normText(s))) problems.push(`方案 docx 与源稿不同版：缺「${s.slice(0, 40)}」`);
        }
      }
    }
  }
  // ② 附表 xlsx
  const appMd = appDraftAbs(runDir);
  const appBuf = readOut(APP_XLSX_REL);
  if (!appBuf) problems.push(`缺出厂件 ${APP_XLSX_REL}`);
  else {
    let sheets = [];
    try { sheets = xlsxSheets(appBuf); } catch (e) { problems.push(`附表 xlsx 不可读（非有效 Office 件）：${e.message}`); }
    if (sheets.length && existsSync(appMd)) {
      const mdLines = readFileSync(appMd, "utf-8").split(/\r?\n/);
      const titles = mdLines.filter((l) => /^##\s+/.test(l)).map((l) => l.replace(/^##\s+/, "").trim());
      const preface = mdLines.slice(0, mdLines.findIndex((l) => /^##\s+/.test(l))).some((l) => l.trim());
      const expected = [...(preface ? ["前言"] : []), ...titles.map((t, i) => sheetNameOf(t, i))];
      const missing = expected.filter((x) => !sheets.includes(x));
      const extra = sheets.filter((x) => !expected.includes(x));
      if (missing.length || extra.length) problems.push(`附表 xlsx sheet 与源稿节不一致：缺[${missing.join("、") || "无"}] 多[${extra.join("、") || "无"}]`);
    }
  }
  // ③ 程序明细 xlsx
  const procBuf = readOut(PROC_XLSX_REL);
  if (!procBuf) problems.push(`缺出厂件 ${PROC_XLSX_REL}`);
  else {
    try {
      const overview = sheetRows(procBuf, "程序总览");
      const detail = sheetRows(procBuf, "程序执行明细");
      if (overview !== programs.length) problems.push(`程序明细 xlsx 程序总览数据行 ${overview} ≠ programs ${programs.length}`);
      if (detail !== units.length) problems.push(`程序明细 xlsx 执行明细数据行 ${detail} ≠ units ${units.length}`);
    } catch (e) { problems.push(`程序明细 xlsx 不可读：${e.message}`); }
  }
  if (problems.length) throw Object.assign(new Error(`出厂件机检 FAIL：${problems.join("；")}`), { code: "GATE" });
  return { ok: true, checked: [PLAN_DOCX_REL, APP_XLSX_REL, PROC_XLSX_REL] };
}
s2OfficeInspect.extractDocxText = extractDocxText;
s2OfficeInspect.xlsxSheets = xlsxSheets;
s2OfficeInspect.sheetRows = sheetRows;
