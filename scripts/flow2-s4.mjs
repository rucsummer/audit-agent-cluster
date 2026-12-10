// flow-v2 S4 按问题成套段（1.0.0 P3 flow-v2 引入，方案 §5"每个问题即时成套"）
// 与旧 run-s5/s6/s7 的本质差异：问题一证实即入册成套（不等全项目清单、不等 G4，J08）；
// 清单候选与底稿绑定同一冻结片段同版编制、verifier/qa 回执对当前版本有效；
// assertPackageCompleteness 双向齐套全绿才整批送 G4 联合停点——一次停点审「问题是什么、
// 查证怎么做、证据是否支撑」，不再先审清单后补底稿（J09/J10）。
// 质量缺陷走 defect-registry 归口：本段缺陷 owner=本段作者返工；跨段缺陷（owner=分析/档案等）
// 经 job-ledger 派可执行任务（带 deps），依赖未过下游不宣布质量通过（E01/F01）；
// 影响范围可证明→局部重验（只重验受影响包），不可证明→整批扩大复核并留痕（E04）。
// 形态照 pi-ctl 薄接口模式：核心 runFlow2S4(argv, deps) 依赖注入，selftest 以假 host 零模型驱动。
// 用法：node scripts/flow2-s4.mjs --project-root <项目根> --run-dir <runDir> [--caller pi-main]
//       [--issues-dir <片段目录（每文件一个已证实问题片段 json）>] [--issues-json <单文件/数组>]
//       [--stdin] [--zero-coverage "程序覆盖说明"] [--exclusion "…"（可重复）] [--pending "…"（可重复）]
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { productionDeps, assertStageDeps } from "../src/flow2-deps.mjs"; // A1：生产依赖工厂＋入口能力核验
import { recordDispatchTelemetry, noteTelemetry } from "../src/flow2-telemetry.mjs"; // 第 0 步计量：复用命中/里程碑入账
import { captureArtifactSnapshot } from "../src/artifact-snapshot.mjs"; // A2：G4 绑定 ISS 版本＋发现结构＋出厂件实际字节
import { stageReview } from "../src/stage-review.mjs"; // A3：并归段 FD 独立复核＋QA
import { readLease, assertCanDispatch } from "../src/control.mjs";
import { submitJob, transitionJob, getJob, listJobs, inputHash, readBoundJobResult, orphanFamilyOf } from "../src/job-ledger.mjs";
import { rulesBundleStamp } from "../src/rules-bundle.mjs";
import { acceptExecWithRecovery, readChecks } from "./flow2-s3.mjs"; // S3 exec 同款恢复受理（无执行回执的 failed/卡 running 作废换 -rN 号重派）；readChecks＝有效账（supersede 优先，gap② S4 输入筛陈旧片段）
import { settleDispatch, withContractRetry, contractError, latestRound } from "../src/completion-contract.mjs"; // 完成契约：共享落账＋换号重派预算
import { parseJsonTail } from "../src/trailing-json.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import { assertHeldProjectLock } from "./flow2-s1.mjs"; // C07：stage service 锁上下文核验（与 S1 同闸）
import { syncToConsole } from "../src/console-sync.mjs";
import { write问题清单, readSheetRows } from "../src/deliverables.mjs";
import { runPool } from "../src/scheduler.mjs";
import * as ip from "../src/issue-package.mjs";
import * as dr from "../src/defect-registry.mjs";
import { classifyDefectLayer, effectiveBlocking, LAYER_EXTRACTION } from "../src/defect-triage.mjs"; // S4 复核环缺陷分流（2026-12-02 用户裁定）：提取层列审计限制不返工，底稿缺陷照常返工，闸不减
import { validatePack } from "../src/material-pack.mjs"; // 素材包 fail-closed 闸：不齐不开编（提速方案 §5 S4）
import { isV3Run } from "../src/issue-events.mjs"; // C03：v3 模式 G4 人审返工走受控修改链
import { createControlContext } from "../src/control-context.mjs";
import { applyIssueChange } from "../src/issue-change.mjs";
import { TOOLS_DIR } from "../src/discipline-gates.mjs";
import { assembleWorkpaper } from "./assemble-wp.mjs";
import { buildFindingsMergePrompt, validateFindingsStructure, buildFindingPaperPrompt, findingPaperFormGate, validateFindingPaperTrace, FINDINGS_STRUCTURE_REL, FD_PAPER_DIR } from "../src/findings-merge.mjs"; // 交付 redesign（2026-12-03 用户审准）：并归引擎＋FD 问题底稿（AI 并归无需人裁，闸不减）
import { buildPaperIndex } from "./build-paper-index.mjs"; // 停线点自动重生成底稿索引（2026-11-10 施工，V-10/IDX-CLAIM 索引快照过期根因）
import { spawnPyCapture } from "../src/py-spawn.mjs";
import { checkUniqueOccurrences, publishedOccurrences, issueOccurrence, ISSUE_ID, explicitRevision } from "../src/index-check.mjs";
import { autoArchiveScribe } from "../src/scribe-auto.mjs"; // 门禁后归档自动化（2026-11-08）
import { validateDeliveryClosure, reviewReadyPackages, buildPostConsumptionRecords } from "../src/delivery-closure.mjs"; // C09：G4 前全量关系验收 + 流水复核消费 + 岗位消费点留痕

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const argsAll = (argv, k) => argv.flatMap((a, i) => (a === `--${k}` ? [argv[i + 1]] : []));
const hasFlag = (argv, k) => argv.includes(`--${k}`);
const need = (argv, k) => { const v = arg(argv, k); if (!v) throw new Error(`缺 --${k}`); return v; };
const HERE = fileURLToPath(new URL(".", import.meta.url));
const sha = (s) => createHash("sha256").update(s).digest("hex");
/** gap①：rework 稳定任务键＝hash(缺陷 fail 轮 rounds＋工件版本 objectVersion＋返工输入)，**不含 verify attemptId**。
 *  旧口径 sha(v.attemptId) 随 verify 重派漂移→旧 rework 孤儿（与 S3 engineNote 同族）。rounds 经 occurrenceHash
 *  去重在 resume 回放幂等不漂、每真实轮 +1；objectVersion 返工落定刷新——同轮 resume 同键重挂，跨轮/工件变新键真返工。 */
export const reworkJobKey = (defect, input) => sha(`${defect?.rounds ?? 1}|${defect?.objectVersion ?? ""}|${input}`).slice(0, 12);

// 2026-11-25 裁定：md 一律是中间稿/工作件，deliverables/ 只出 Word/Excel——
// 清单候选 md 归 analysis/（机器校验锚点），人读交付件为它的 xlsx 渲染。
const LIST_REL = join("analysis", "问题清单候选.md");
const LIST_XLSX_REL = join("deliverables", "问题清单.xlsx");

const defaultDeps = () => productionDeps(); // A1：生产装配单源（src/flow2-deps.mjs），整案与单段同一工厂

/** 读已证实问题片段：每形成一个事实已证实问题即入册（J08）——幂等，重跑同命令不重复登记 */
export function loadFragments(argv) {
  const out = [];
  const push = (fragment, from) => {
    if (fragment == null || typeof fragment !== "object") return;
    out.push({ issueId: fragment.issueId ?? `ISS-${sha(`${from}|${JSON.stringify(fragment)}`).slice(0, 6).toUpperCase()}`, fragment, from });
  };
  const dir = arg(argv, "issues-dir");
  if (dir) {
    if (!existsSync(dir)) throw new Error(`片段目录不存在：${dir}——明确报缺，不按名猜`);
    for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
      push(JSON.parse(readFileSync(join(dir, f), "utf-8")), `${dir}/${f}`);
    }
  }
  const file = arg(argv, "issues-json");
  if (file) {
    if (!existsSync(file)) throw new Error(`片段文件不存在：${file}`);
    const parsed = JSON.parse(readFileSync(file, "utf-8"));
    for (const [i, frag] of (Array.isArray(parsed) ? parsed : [parsed]).entries()) push(frag, `${file}#${i}`);
  }
  if (hasFlag(argv, "stdin")) {
    const parsed = JSON.parse(readFileSync(0, "utf-8")); // 经 stdin 传入须是合法 JSON，坏 JSON 直接抛（D06 同口径：坏输入不默认空）
    for (const [i, frag] of (Array.isArray(parsed) ? parsed : [parsed]).entries()) push(frag, `stdin#${i}`);
  }
  return out;
}
/** gap②：S4 输入按有效账筛陈旧片段（纯函数，供回归直测）。双保险：
 *  ①片段自身已标 superseded（S3 registerChecks 回写）；②有效账 readChecks（supersede 优先）本核查单已非
 *  confirmed/finding（legacy 未回写片段兜底，实案 ISS-2）。有效账无此核查单（跨 run 策展件）→ 保留不误杀。
 *  返回 {kept, stale[]}；stale 带排除理据供落盘显形（不静默吞片段）。 */
export function filterStaleFragments(fragments, runDir) {
  const effective = readChecks(runDir);
  const stale = [];
  const kept = fragments.filter((f) => {
    const fr = f.fragment ?? {};
    if (fr.superseded === true) { stale.push({ issueId: f.issueId, from: f.from, checkId: fr.checkId ?? null, why: "片段已标 superseded", effectiveConclusion: fr.effectiveConclusion ?? null }); return false; }
    const eff = effective.get(`${fr.programId}|${fr.checkId}`);
    if (eff && eff.conclusion !== "confirmed" && eff.conclusion !== "finding") { stale.push({ issueId: f.issueId, from: f.from, checkId: fr.checkId ?? null, why: `有效账改判 ${eff.conclusion}`, effectiveConclusion: eff.conclusion }); return false; }
    return true;
  });
  return { kept, stale };
}

function mergePrompt(projectRoot, entries, outRel = null) {
  return [
    `你是 project-scribe。当前为 flow-v2 S4：问题归并编号与清单候选。`,
    `输入为「事实已证实」问题片段（已冻结同版，每段含事实、期间、金额性质、条款来源、实体明细、核查单与原始证据引用）。`,
    `任务：核对重复事项后归并编号（重复须先核对再归并，不得按文本相似度吞并）；为每个问题产出主清单候选行。`,
    `片段清单：`,
    ...entries.map((e) => `${e.issueId}（v${e.issue.issueRevision}）：${freezeFragment(e.issue.fragment)}`),
    ``,
    `产出（覆盖写）：${join(projectRoot, outRel ?? LIST_REL)}——本分片候选（分片归并时只写本片覆盖的问题；整册由主线程拼册），不写最终定性。`,
    `用标准 Markdown pipe 表格，列：问题编号 | 清单行号 | programId | 核查步骤 | issueRevision | 白描事实 | 证据引用。清单行号=L-<issueId>，单元格内的 pipe 转义为\\|。`,
    `**白描事实列逐字照录片段 facts 字段**——不改写、不概括、不润色（改写会在 N1 唯一性闸被判为同号异事实撞号停线；p6 2026-11-20 实案）。`,
    `必须覆盖每个受理问题且不得增加未注册行；不同事项撞号立即报告，不自动改号，不从事实差异推定修订。`,
    `完成后回复最后一行 JSON：`,
    `{"segment":"flow2-s4","rows":[{"issueId":"<issueId>","rowId":"L-<issueId>","text":"白描事实一行"}],"done":true}`,
  ].join("\n");
}

// 冻结片段全文入提示词（C2-11/T0a）：1500 字符静默截断曾迫使作者拿残缺输入重建整条分析链
// （2026-10-23 实测单份底稿中位 112.1 分钟 / 22.3 万 output token）。
// 只拦病态超长；截断必须显式标注，禁止静默丢内容。
export function freezeFragment(fragment) {
  const text = JSON.stringify(fragment);
  if (text.length <= 20000) return text;
  return `${text.slice(0, 20000)}…（片段超长已截断：原 ${text.length} 字符；输入异常须走上游补充请求，不得自行重建）`;
}

/** 底稿编制提示词（2026-10-24 提速改版：按程序成套 + 素材包整合制；10-30 裁定回 Excel 底稿）。
 *  口径：信息前面定好（素材包），作者只整合不重建——读 manifest/明细.xlsx 编 Excel 三区底稿；
 *  A 区按原表全量抄入，「全量明细—」工作表与明细索引由程序在受理时从 detail.jsonl 原样装配，作者不建。 */
function wpProgramPrompt(projectRoot, programId, entries) {
  const list = entries.map((e) => `- ${e.issueId}（线索号 ${e.issue.fragment?.sourceClues?.[0] ?? e.issueId}）：${String(e.issue.fragment?.subject ?? e.issueId)}｜素材包 materials/${e.issue.fragment?.sourceClues?.[0] ?? e.issueId}/（manifest.json + detail.jsonl + 明细.xlsx）｜底稿 ${PAPER_DIR}/底稿_${e.issueId}_<事项简称>.xlsx`).join("\n");
  return [
    `你是 working-paper-writer。当前为 flow-v2 S4：按程序成套编制 Excel 底稿（素材包整合制）。`,
    `工作目录即项目根：全部用相对路径直读 materials/<线索号>/（素材包按线索号目录，list 已给）与写 ${PAPER_DIR}/——找文件/搜内容一律用 search_files 工具（name=按文件名找，pattern=全文检索），禁止 bash find/grep 式全盘搜索（p5-f6 实案：find / 挂死 15 分钟被看门狗掐断整链，F-03）。`,
    `本批程序：${programId}，共 ${entries.length} 个问题：`,
    list,
    ``,
    `每个问题的编制流程：`,
    `1. 读 materials/<线索号>/manifest.json（结论/口径/证据定位/侦查轨迹 trail）与 materials/<issueId>/明细.xlsx（xlsx_read 工具；detail.jsonl 是全量机读版）。案情以素材包为准——禁止回源重导、禁止自建构建/解析脚本（唯一豁免：A 区明细的 spec 生成小脚本——从本版 detail.jsonl 原样生成、不改值，脚本归档 analysis/底稿/编制脚本/ 可重跑）。`,
    `2. 一个问题一份 Excel 底稿：${PAPER_DIR}/底稿_<issueId>_<事项简称>.xlsx。用 ${join(TOOLS_DIR, "xlsx_workpaper.py")} 按 spec 生成，spec 顶层加 "structure":"logic"（逻辑链多页结构，2026-11-23 用户裁定）。样式基准：《输出物格式契约》底稿格式标准（docs/输出物格式契约.md）与本项目既有同类底稿，开工先读规格照样式做。`,
    `2.1 工具用法：开工先跑 python ${join(TOOLS_DIR, "xlsx_workpaper.py")} --templates 读工具手册（组件清单/公式占位符/逐页续跑/rowsFile/行高列宽全在里面），照手册写 spec。`,
    `3. 逻辑链结构（通用原则，按问题类型适配中间页，不套死模板）：固定页＝测试程序（首）／缺陷认定／问题建议／资料清单／提取与复核说明（末）；中间页按问题类型展开——①重算金额类（如台账折算多计服务费、低职高结差额）：来源分表→重新计算→比对→差异汇总→金额明细；②双向比对类（如名册/姓名/主体一致性）：来源件A分表→来源件B分表→比对→差异明细；③覆盖缺件类（如社保/劳动合同/资质缺件）：来源分表→应有清单→覆盖核对→缺件明细；④单源核查类（如落款日期/签章/证书制式/遮挡）：来源分表→逐件核查→异常明细；⑤合理性存疑类（如参保月份一致/结算空白期）：来源分表→现象核对→存疑明细。每页 note=标题＋来源＋期间＋口径，logic=「输入是哪／做什么／输出到哪个问题」逻辑行；测试程序与缺陷认定页 note 以「审计发现：谁＋什么资料＋什么偏差＋多少钱（或什么风险）」一句话领起并置 finding:true（红字）。重算金额类底稿仅是一例形态，非通用模板；多数问题混合多动作（如名册外人员＝比对＋重算），中间页由核查动作积木（来源分表/重算/比对/覆盖核对/单源核查）按需组合，不强制归入单一类型；页签人话、逻辑链与追溯不缺。审计内部工序（机读登记一致性/提取缺行/资料清单治理）不构成被审计单位问题，归提取与复核说明页，不单独出问题底稿。主体限定照《审计问题通用规则》第 2 条（已注入，全文适用）。`,
    `4. 计算列必须用公式＋跨页引用来源单元格，禁硬编码派生值；formulaColumns 公式列与跨页占位符写法照 2.1 工具手册。全精度口径用全精度源值勿误用已取整列。来源数据按原件原文核对填入。问题明细每行带追溯（源件/工作表!行号/件序段序行序/底稿索引）。测试范围写全量＋样本量N。审计语言禁机器词与档案黑话（偏离行/所载/表载/勾稽/闭合/矩阵/口径A/B/DHxx/记载/照录/在卷/卷内/命中/字段/输入等）→改记录/写明/原文核对/比对/已提供资料中/资料中/查出/栏目/录入；sheet 名纯中文人话（禁「台账栏目照录/约定记载要素基准」式黑话页签）。定性栏「待定性」、损失认定「待人工」。OCR识别/机读登记/独立重算复核等内部工序归「提取与复核说明」页，明写不构成被审计单位问题。`,
    `4.1 交付前必跑复验：python ${join(TOOLS_DIR, "xlsx_workpaper.py")} --validate <底稿.xlsx>（read_only 常量内存口径，逐项核值/类型/公式/结构/列宽/行高/冻结；明细页回到原始 detail.jsonl 逐格核值）。行高也要核：write_only 模式下行高只能在 append 之前设，顺序错就静默丢失，复验拿写入时的声明值逐行对实际 XML。无外部来源可比对的页会如实列在 structuralOnlyPages 里——那不是逐格核过，别当已核。ok:false 一律修到 true 再回复完成。`,
    `5. 不要自建「全量明细—」开头的工作表或「明细索引」——受理时由程序从 detail.jsonl 原样装配。`,
    `纪律：编号三处一致（报告问题号=底稿文件名中的问题号=证据目录 materials/<issueId>/）；清单行号是程序保管的技术索引，不写进底稿编号。事实金额以素材包为准，不得臆造缺失原因；素材包缺什么登记缺口报 supervisor，不自由发挥。`,
    `事实读法约束（《交付物写作规范》四之半节，编稿固化口径，2026-11-08）：NULL 期间读作无结算期间可对非无异常；两口径并存引用须指明口径；盘点事实不等于证书已核验；窗口重叠非重复错误；文本层零命中不等于不存在；干跑件夹具自检件输出禁止引用。`,
    `完成后回复最后一行 JSON（file 填实际保存的 xlsx 相对路径）：`,
    `{"wps":[${entries.map((e) => `{"issueId":"${e.issueId}","wpId":"WP-${e.issueId}","file":"${PAPER_DIR}/底稿_${e.issueId}_<事项简称>.xlsx"}`).join(",")}],"done":true}`,
  ].join("\n");
}

const PAPER_DIR = "analysis/底稿";
const relPath = (p) => String(p).replaceAll("\\", "/").replace(/^\.\//, "");
const isPaperOf = (issueId, file) => {
  const rel = relPath(file), prefix = `${PAPER_DIR}/底稿_${issueId}_`;
  return rel.startsWith(prefix) && !rel.slice(PAPER_DIR.length + 1).includes("/") && /^.+\.xlsx$/i.test(rel.slice(prefix.length));
};
const legacyPaper = (projectRoot, issueId) => join(projectRoot, "working_papers", `WP-${issueId}.md`);
/** 施工单 #4-#6：素材包寻址挂线索号（sourceClues[0]）；旧片段/夹具无 sourceClues 时退回问题号自身（向后兼容）。 */
const clueOf = (runDir, issueId) => ip.readPackages(runDir).issues.get(issueId)?.fragment?.sourceClues?.[0] ?? issueId;
const assemblyFault = (issueId, e) => e.code === "MATERIAL"
  ? gateError(`${issueId} 素材包不完备，回 S3 补齐：${e.message}`)
  : Object.assign(new Error(`${issueId} 底稿装配执行故障（非底稿质量，恢复环境后重跑）：${e.message}`), { code: "FAILED" });

/** 受理一份 Excel 底稿：形态、编号、落盘不符即机读闸；随后装配全量明细（已装配则逐行复验）。
 *  底稿本身不合格不在此停线——由复核轮机读复验登记缺陷、交写手返工（共用三轮预算）。 */
/** 形态闸（acceptPaper 前半段，与完成契约 acceptGate 共用同一口径）：形态/编号/项目根边界，GATE 出具体诊断。
 *  不查落盘——缺件归契约 artifact-missing 换号重派（B3）；acceptPaper 在形态闸后补落盘检查。 */
function paperFormGate(projectRoot, issueId, file) {
  if (typeof file !== "string" || !file.trim()) throw gateError(`${issueId} 未回报底稿`);
  if (!/\.xlsx$/i.test(file)) throw gateError(`${issueId} 底稿形态不符：须交 Excel（${PAPER_DIR}/底稿_<问题号>_<事项简称>.xlsx），收到 ${file}`);
  if (isAbsolute(file)) {
    const rel = relative(resolve(projectRoot), resolve(file));
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw gateError(`${issueId} 底稿不在项目根内：${file}`);
    file = rel;
  }
  if (!isPaperOf(issueId, file)) throw gateError(`${issueId} 底稿文件名与问题号/证据目录名不符（须 ${PAPER_DIR}/底稿_${issueId}_<事项简称>.xlsx），收到 ${file}`);
  return relPath(file);
}
async function acceptPaper(projectRoot, issueId, file, packId) {
  const rel = paperFormGate(projectRoot, issueId, file);
  if (!existsSync(join(projectRoot, rel))) throw gateError(`${issueId} 底稿未落盘：${rel}`);
  try {
    await assembleWorkpaper(projectRoot, issueId, { file: join(projectRoot, rel), packId });
  } catch (e) { if (e.code !== "PAPER") throw assemblyFault(issueId, e); }
  return rel;
}

function verifyPrompt(projectRoot, compiled, coverage) {
  return [
    `你是 verifier。当前为 flow-v2 S4：问题包独立复核（不把作者自检当独立复核）。`,
    `复核对象：${LIST_REL.replaceAll("\\", "/")}（问题清单候选，机器校验锚点；人读交付件是它的渲染 ${LIST_XLSX_REL.replaceAll("\\", "/")}）+ 逐问题底稿（数字、证据、来源和必要重算）。`,
    ...compiled.map((c) => `- ${c.issueId}：清单行 ${c.rowId}｜底稿 ${c.wpFile}（v${c.issueRevision}）`),
    `产出：逐项复核意见；fail 项给结构化检查号（checkId）、级别（P0/P1 阻断，P2/P3 留痕）、整改要求、targets（cross=跨段）与 owner（跨段缺陷责任角色：分析 audit-scientist / 档案 doc-extractor / 底稿 working-paper-writer）。`,
    `缺陷分层（layer，机器判据分流）：底稿自身缺陷（装配/格式/列集/口径/机器词等底稿返工可治）layer 省略或给"workpaper"，进定向返工；提取层缺陷（OCR误读/提取失效/引擎底表未同步影像定值/源件杂字符——根子在解析提取，底稿返工治不了）给 layer:"extraction"＋sourceRef（指向源件/提取件的纯相对路径，文件须实际存在，不得指向底稿/交付件），关键数字已按影像定值核验的再给 imageCheck:{"verified":true,"ref":"<影像源件相对路径>"}。提取层缺陷不进底稿返工：影像定值核验通过的列审计限制不阻断，未核验的列审计限制待人工补证。底稿装配/格式/口径问题不得标提取层（机器判据打回返工）；提取层缺陷 owner 给 doc-extractor 或 audit-scientist，不给底稿写手。`,
    `验收对象版本：${JSON.stringify(coverage)}`,
    `必须读取当前保存的清单行与底稿，逐条重验coverage.defects，不得把作者done作为通过。完整复核后原样回显coverage；缺对象、旧哈希或漏检不能通过。`,
    `回复最后一行 JSON：{"checks":[{"checkId":"V-01","level":"P0","text":"…","targets":["cross"],"owner":"audit-scientist","impactProven":false,"issueId":"<issueId 或省略>"}],"coverage":${JSON.stringify(coverage)},"done":true}（无 fail 给checks空数组，仍须完整coverage和done；提取层项另带 layer/sourceRef/imageCheck 如上）`,
  ].join("\n");
}

function qaPrompt(projectRoot, compiled, coverage) {
  return [
    `你是 qa-gatekeeper。当前为 flow-v2 S4：成套完整性机器检查。`,
    `检查：清单行↔底稿一一对应同版、证据目录齐全、摘录笔记人读合规、编号三处一致、状态一致。`,
    ...compiled.map((c) => `- ${c.issueId}：${c.rowId} ↔ ${c.wpFile}（v${c.issueRevision}）`),
    `验收对象版本：${JSON.stringify(coverage)}`,
    `独立读取当前保存件并逐条检查coverage.defects；完整检查后原样回显coverage，不能引用作者自检或verifier结论代验。`,
    `缺陷分层同 verifier 口径：底稿自身缺陷（装配/格式/列集/口径/机器词）layer 省略＝底稿层进返工；提取层缺陷（OCR误读/提取失效/引擎底表未同步影像/源件杂字符）给 layer:"extraction"＋sourceRef（实际存在的源件/提取件相对路径），关键数已影像定值核验的给 imageCheck:{"verified":true,"ref":"<影像源件路径>"}——提取层列审计限制不返工；底稿问题不得标提取层（机器判据打回返工）。`,
    `回复最后一行 JSON：{"fail_items":[{"id":1,"level":"P1","targets":["a"],"text":"…","issueId":"<issueId 或省略>"}],"coverage":${JSON.stringify(coverage)},"done":true}（无 fail 给fail_items空数组，仍须完整coverage和done）`,
  ].join("\n");
}

// 规则 bundle 印记并进派单 input：inputHash 随规则版本走（run 级快照同 run 内不变，同号同参复用不受影响）。
// 边界：旧 run 无快照时 stamp 为 ""——input 逐字节不变；已带印记的输入（崩溃恢复回放）不重复追加。
const stampDispatchInput = (runDir, input) => {
  const stamp = rulesBundleStamp(runDir);
  return stamp && !input.endsWith(stamp) ? input + stamp : input;
};

/** 受理→派发→回执→状态机（同 flow2-s1 纪律：先快照后转 done，崩溃重跑幂等）。
 *  受理走 acceptExecWithRecovery（2026-10-23 起，同 S3 exec 恢复语义）：无执行回执的 failed/卡
 *  running = "受理后从未执行完"，作废换 -rN 号重派——试点 P06-C2 干满 3h 被契约硬超时掐断，
 *  failed 终态不可逆又换不了号，整段续跑被卡死（BUG-7）；有 dispatch-done 回执的 failed 是真
 *  失败，恢复层拒自动重派（防重复执行）。 */
async function dispatchJob(run, runDir, baseSpec, deps, { snapshot } = {}) {
  baseSpec = { ...baseSpec, input: stampDispatchInput(runDir, baseSpec.input) };
  // 已持项目单写者锁：卡 running 的同号任务是上次进程留下的，打开运行库时其会话可能已被续起；换号前先停住，免得新旧两处同写一份底稿。
  // gap①：rework 另按逻辑任务族收尸「哈希漂移孤儿」（同 defectId 族前缀、不同 jobId、仍 running）——
  // 稳定 jobId 修后同轮 resume 已走上方同号分支；本分支兜底 legacy 旧哈希（sha(verify attemptId)）孤儿，
  // 停旧会话＋落 failed 留痕（acceptExecWithRecovery 只处理 spec.jobId 链，不同哈希号它不碰）。限 rework 号族，不动 verify/qa 轮。
  const reworkFamily = baseSpec.jobId.startsWith("flow2-s4:rework:") ? orphanFamilyOf(baseSpec.jobId) : null;
  const ownBase = baseSpec.jobId.replace(/-r\d+$/, "");
  for (const j of listJobs(runDir, { status: "running" })) {
    if (j.jobId === baseSpec.jobId || j.jobId.startsWith(`${baseSpec.jobId}-r`)) { await deps.abandonRequest(run, j.jobId); continue; }
    if (reworkFamily && j.jobId.startsWith(reworkFamily) && !j.jobId.startsWith(ownBase)) {
      await deps.abandonRequest(run, j.jobId);
      transitionJob(runDir, j.jobId, "failed", { reason: `resume 哈希漂移孤儿收尸：同逻辑任务 ${reworkFamily}* 由 ${baseSpec.jobId} 取代（稳定 jobId 修 gap①）`, receipt: { gate: "supersede", supersededBy: baseSpec.jobId, note: "hash-drift-orphan-reap" } });
    }
  }
  // 完成契约（2026-11-28 C1/C4）：落账走 settleDispatch（会话 done ≠ 任务完成）；硬违约预算内换号重派
  // （≤3 轮、同因 2 次即停、总时长封顶），停线抛 CONTRACT_VIOLATION。快照/结果哈希绑定回执口径不变。
  const res = await withContractRetry({
    runDir, baseSpec,
    accept: (b) => acceptExecWithRecovery(runDir, b),
    exec: async (target, { startedAt }) => {
      const cur = getJob(runDir, target.jobId);
      const actualSnapshot = target.jobId === baseSpec.jobId ? snapshot : snapshot?.replace(/\.json$/, `-${sha(target.jobId).slice(0, 12)}.json`);
      if (cur.status === "done") {
        recordDispatchTelemetry(runDir, { jobId: target.jobId, attemptId: cur.attemptId ?? null, reused: true }); // cache-hit 计量
        const rc = cur.receipts.findLast((r) => r.gate === "dispatch" && r.status === "done");
        return { ok: true, reused: true, settled: null, text: "", jobId: target.jobId, snapshot: rc?.snapshot ?? actualSnapshot };
      }
      transitionJob(runDir, target.jobId, "running");
      const settled = await deps.dispatch(run, target.agent, target.input, { requestId: target.jobId, timeoutMs: target.timeoutMs });
      const text = settled.status === "done" ? await deps.answerText(run, settled) : "";
      const okDone = settled.status === "done";
      if (okDone && actualSnapshot) writeFileSync(actualSnapshot, text, "utf-8");
      const r = settleDispatch(runDir, target, {
        sessionOk: okDone, text, settled, startedAt, reason: settled.reason,
        receipt: okDone ? { jobId: target.jobId, inputHash: cur.inputHash, resultHash: sha(text), snapshot: actualSnapshot, snapshotFp: actualSnapshot ? sha(readFileSync(actualSnapshot)) : null } : {},
      });
      if (!r.ok) return r;
      return { ...r, reused: false, settled, text, jobId: target.jobId, snapshot: actualSnapshot };
    },
  });
  if (!res.ok) throw contractError(res);
  return res;
}

const isCross = (it) => it.targets === "cross" || (Array.isArray(it.targets) && it.targets.includes("cross"));
const gateError = (message) => Object.assign(new Error(`机读闸 FAIL：${message}——半套不送审`), { code: "GATE" });
const fieldText = (value) => typeof value === "string" ? value.trim() : value == null ? "" : JSON.stringify(value);
function gateUnique(projectRoot, occurrences) {
  const conflicts = checkUniqueOccurrences(occurrences, { candidate: true });
  if (!conflicts.length) return;
  const dir = join(projectRoot, "project_profile");
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "open_questions.md"), [
    ``, `## N1 编号冲突（待人工裁定；禁止自动改号）`,
    ...conflicts.flatMap((c) => [
      `- ${c.rule}｜${c.id ?? "流水"}：${c.message}`,
      ...(c.occurrences ?? []).map((r) => `  - ${JSON.stringify({ id: r.id, rowId: r.rowId, program: r.programId, check: r.check, facts: r.facts, issueRevision: r.issueRevision, source: r.source })}`),
    ]), ``,
  ].join("\n"), "utf-8");
  throw gateError(`N1 编号冲突 ${conflicts.map((c) => c.id ?? c.rule).join("、")}；见 project_profile/open_questions.md，等待人工裁定`);
}

/** 主清单定稿 → 渲染人读交付件 deliverables/问题清单.xlsx（2026-11-25 裁定：deliverables 只出 Word/Excel）。
 *  幂等：同 input 重跑覆盖重渲；渲染非零退出或产物缺失/空文件即 GATE 停线（半套不送审）。 */
async function renderListXlsx(projectRoot, deps, listRel, runDir) {
  const py = deps.spawnPy ?? spawnPyCapture;
  const outAbs = join(projectRoot, LIST_XLSX_REL);
  const r = await py(join(HERE, "render-appendix-xlsx.py"), [join(projectRoot, listRel), outAbs, "问题清单"], { cwd: projectRoot, timeoutMs: 10 * 60 * 1000, telemetry: { runDir, jobId: "flow2-s4:render-list", kind: "office" } }); // A1：渲染期限+计量（挂住不当通过）
  if (r.code !== 0 || !existsSync(outAbs) || statSync(outAbs).size === 0) throw gateError(`问题清单 Excel 出厂失败：渲染未产出 ${LIST_XLSX_REL}（${(r.text ?? "").trim().slice(-200)}）`);
}

/** 归并编号 + 清单候选（scribe 受控登记；行与问题一一对应，缺行即半套不送审）。
 *  jobId 随修订变化：同号异参拒（job-ledger C03）——清单换版必须新号，旧批准不覆盖新清单。 */
async function mergeRows(run, runDir, projectRoot, entries, deps, snap, tag = "main", forceNonce = "") {
  // 分片归并（2026-11-04 p5-s4 实案：154 条全量一次派发超模型输出上限，stopReason=length 被掐）：
  // >MERGE_CHUNK 条按片派发 scribe、每片独立落盘校验，主线程机械拼册后再跑同一套整册闸（口径不缩水）。
  const CHUNK = 25;
  // 整册闸过后才渲染交付件：闸抛错时候选 md 可能是坏稿，不给出厂件。
  const finish = async (r) => { await renderListXlsx(projectRoot, deps, r.listRel, runDir); return r; };
  if (entries.length <= CHUNK) return finish(await mergeRowsOne(run, runDir, projectRoot, entries, deps, snap, tag, LIST_REL, forceNonce));
  const chunks = [];
  for (let i = 0; i < entries.length; i += CHUNK) chunks.push(entries.slice(i, i + CHUNK));
  // 分片并行（2026-11-04 实证：串行单片 46 分钟×7 不可行）：并发 3 与底稿池合计≤稳态 6；
  // 片内闸门不变，台账写仍由各片 dispatchJob 自带 ledger 序列承担（同 flow2-s3 runPool 纪律）。
  const parts = new Array(chunks.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(3, chunks.length) }, async () => {
    while (cursor < chunks.length) {
      const ci = cursor++;
      const partRel = join("analysis", `问题清单候选_${tag}-c${ci}.md`);
      parts[ci] = await mergeRowsOne(run, runDir, projectRoot, chunks[ci], deps, snap, `${tag}-c${ci}`, partRel, forceNonce);
    }
  });
  await Promise.all(workers);
  const allRows = parts.flatMap((p) => p.rows);
  const partTexts = parts.map((p) => readFileSync(join(projectRoot, p.listRel), "utf-8"));
  // 拼册：首片全文（含表头）+ 其余片的数据行（| 开头行里去掉每片前两行表头/分隔）
  const dataRowsOf = (t) => { const ls = t.split(/\r?\n/).filter((l) => l.trimStart().startsWith("|")); return ls.slice(2); };
  const listRel = LIST_REL;
  const listAbs = join(projectRoot, listRel);
  const mergedText = [partTexts[0], ...partTexts.slice(1).map(dataRowsOf).map((r) => r.join("\n"))].join("\n").replace(/\n{3,}/g, "\n\n");
  writeFileSync(listAbs, mergedText, "utf-8");
  gatePublishedList(runDir, projectRoot, listAbs, listRel, entries, allRows);
  const rows = orderRows(entries, publishedOccurrences(mergedText, listRel.replaceAll("\\", "/"), entries, allRows), listRel);
  return finish({ rows, listRel });
}

/** 整册/单片共用闸：受理映射覆盖 + 发布行身份/版本逐格一致（缺行/多余/撞号/版本越界全拦） */
function gatePublishedList(runDir, projectRoot, listAbs, listRel, entries, mappings) {
  if (mappings.length !== entries.length || entries.some((e) => mappings.filter((r) => r.issueId === e.issueId).length !== 1) || mappings.some((r) => !entries.some((e) => e.issueId === r.issueId))) throw gateError(`scribe 受理映射缺行/多余行（须逐问题一一对应）`);
  const published = publishedOccurrences(readFileSync(listAbs, "utf-8"), listRel.replaceAll("\\", "/"), entries, mappings);
  const identityBaselines = entries.flatMap((e) => {
    const baseline = issueOccurrence(e.issueId, e.issue.fragment, join(runDir, ip.PACKAGES_FILE), e.issue.issueRevision);
    const checkStep = fieldText(e.issue.fragment.checkStep ?? e.issue.fragment.checkRecord?.step ?? e.issue.fragment.checkRecord ?? e.issue.fragment["核查步骤"]);
    const checkId = e.issue.fragment.checkId; // 清单「核查步骤」列合法形态：check 全文 / checkStep / checkId（人读摘要的机读锚点）
    const mismatch = published.find((row) => row.id === e.issueId && (row.programId !== baseline.programId || (baseline.check && row.check !== baseline.check && row.check !== checkStep && !(checkId && row.check === checkId))));
    return mismatch ? [{ ...baseline, rowId: mismatch.rowId }] : [];
  });
  // 发布行之间先抛错会丢在册证据；只对身份冲突补入基线，不用短事实与展开叙述做逐字比较。
  gateUnique(projectRoot, [...published, ...identityBaselines]);
  for (const row of published) {
    const e = entries.find((e) => e.issueId === row.id);
    if (!e) throw gateError(`${row.source} 多余未注册行 ${row.id}`);
    if (row.rowId !== mappings.find((r) => r.issueId === row.id).rowId) throw gateError(`${row.source} ${row.id} rowId 与受理映射失配`);
    if (row.issueRevision != null && row.issueRevision > e.issue.issueRevision) throw gateError(`${row.source} ${row.id} 发布版本未经受理`);
  }
  return published;
}

/** 单片归并：scribe 一次出一片，落 outRel（分片时为分片文件），闸口径与整册一致 */
async function mergeRowsOne(run, runDir, projectRoot, entries, deps, snap, tag, outRel, forceNonce = "") {
  const revTag = entries.map((e) => `${e.issueId}v${e.issue.issueRevision}`).join("+");
  const revSalt = forceNonce ? `|force:${forceNonce}` : ""; // 人工强制重编译盐（过期清单处置后绕开 done 复用）
  const revFp = sha(revTag + revSalt).slice(0, 12); // 批次只带指纹：整串 issueId 进 jobId/文件名会超 Windows 路径上限（45 个≈500 字符，实跑 ENOENT 踩坑）
  // timeoutMs 显式 3h：scribe 契约只有 1h，归并上百个证实问题实测干不完（p5-f6 实案：1h 硬超时被掐，
  // host 路径掐了即报停线，瞬时重试只在 durable 任务路径生效），恢复重派白烧一小时。
  const spec = { jobId: `flow2-s4:merge:${tag}:${revFp}`, agent: "project-scribe", action: null, input: mergePrompt(projectRoot, entries, outRel), outputClaim: outRel, timeoutMs: 10_800_000 };
  const res = await dispatchJob(run, runDir, spec, deps, { snapshot: snap(`merge-${tag}-${revFp}`) });
  const ans = parseJsonTail(res.reused ? readFileSync(res.snapshot, "utf-8") : res.text);
  const listRel = outRel;
  const listAbs = join(projectRoot, listRel);
  if (!existsSync(listAbs) || readFileSync(listAbs).length < 50) throw gateError(`${listRel} 缺失或过短（scribe 未落盘）`);
  if (ans?.done !== true || !Array.isArray(ans.rows)) throw gateError(`scribe 回执缺有效 rows/done，不默认空数组`);
  const mappings = ans.rows;
  if (mappings.some((r) => !r || !ISSUE_ID.test(r.issueId) || typeof r.rowId !== "string" || !r.rowId.trim() || typeof r.text !== "string" || !r.text.trim())) throw gateError(`scribe 行受理映射缺 issueId/rowId/text`);
  gateUnique(projectRoot, mappings.map((r, i) => ({
    ...issueOccurrence(r.issueId, entries.find((e) => e.issueId === r.issueId)?.issue.fragment ?? {}, `scribe.rows#${i}`),
    rowId: r.rowId, facts: r.text, fragmentFp: undefined,
  })));
  const published = gatePublishedList(runDir, projectRoot, listAbs, listRel, entries, mappings);
  const rows = orderRows(entries, published, listRel);
  return { rows, listRel };
}

/** 受理序 = entries 序：按发布行抽行，缺行/同版异文 fail-closed */
function orderRows(entries, published, listRel) {
  return entries.map((e) => {
    const current = published.filter((r) => r.id === e.issueId && (r.issueRevision == null || r.issueRevision === e.issue.issueRevision));
    if (!current.length) throw gateError(`${listRel} 缺 ${e.issueId}@v${e.issue.issueRevision} 发布行`);
    if (new Set(current.map((r) => r.text)).size > 1) throw gateError(`${listRel} ${e.issueId} 同版发布全文不一致，不能任选一行绑定`);
    const row = current[0];
    return { issueId: row.id, rowId: row.rowId, text: row.text };
  });
}

/** 底稿编制（2026-10-24 提速改版：按程序成套 + 素材包闸，替代原逐问题派发）。
 *  5c 按程序打包：同一程序的问题共一个底稿会话（45 次冷启动→按程序数；作者对本案证据是熟的）。
 *  5a 素材包整合制：派发前逐问题过 validatePack——不齐即 GATE 停线报缺（半套不送审，fail-closed）。
 *  清单行挂接与包台账写留主线程串行（materials/issue 台账单写者口径，同 flow2-s2 并行纪律）。 */
async function compilePapers(run, runDir, projectRoot, entries, rowsOrPromise, deps, snap, concurrency = 3, shouldAbort = () => null, hooks = {}) {
  // rowsOrPromise 可为 mergeRows 的 Promise（2026-11-04 归并/编制并行化）：wp 派发只依赖素材包不依赖清单行，
  // 故先派编制，清单行挂接（attachListRow）推迟到编制完成后、复核前——行号绑定是主线程台账动作，不占模型时长。
  // B-2（2026-12-07）：编制完成即释放编制工位——清单挂接（attachListRow/attachWorkingPaper＝主线程台账动作）
  // 移到单写者挂接班（attachRunner），不再占编制池槽位等归并（归并慢时编制完成的组不再拿着工位空等）；
  // 未完成同版挂接不得进入复核——组闸只在挂接班挂接完成后放行（hooks.onGroupCompiled）。
  // 挂接班=单写者（台账纪律不变）：逐组串行挂接，归并结果只等一次；挂接失败拒该组闸并停新（不发布半套）。
  const rowsPromise = Promise.resolve(rowsOrPromise);
  const makeChan = () => { // 局部异步通道（与 delivery-closure 就绪通道同构）：挂接班的喂入/终了
    const q = []; const ws = []; let ended = false;
    return {
      push: (v) => { if (ended) return; q.push(v); const w = ws.shift(); if (w) w(); },
      take: async () => { while (!q.length && !ended) { await new Promise((r) => ws.push(r)); } return q.shift() ?? null; },
      end: () => { ended = true; while (ws.length) ws.shift()(); },
    };
  };
  const attachChan = makeChan();
  const groupResults = new Map(); // pid → groupCompiled（挂接后）
  let attachErr = null;
  const attachRunner = (async () => {
    let rows = null;
    for (;;) {
      const g = await attachChan.take();
      if (g == null) return; // 终了哨兵
      try {
        if (!rows) rows = await rowsPromise; // 归并只等一次（不占编制工位）
        const groupRowOf = new Map(rows.map((r) => [r.issueId, r]));
        const groupCompiled = [];
        for (const { e, wp } of g.out) {
          const row = groupRowOf.get(e.issueId);
          if (!row) throw gateError(`scribe 未给 ${e.issueId} 清单行`);
          const ar = ip.attachListRow(runDir, e.pkg.packageId, { rowId: row.rowId, fp: sha(row.text).slice(0, 16), issueRevision: e.issue.issueRevision, file: LIST_REL, text: row.text });
          if (!ar.ok) throw new Error(ar.reason);
          const aw = ip.attachWorkingPaper(runDir, e.pkg.packageId, { wpId: wp.wpId, file: wp.file, fp: sha(readFileSync(join(projectRoot, wp.file))), issueRevision: e.issue.issueRevision });
          if (!aw.ok) throw new Error(aw.reason);
          noteTelemetry({ eventId: `attach:${e.pkg.packageId}:v${e.issue.issueRevision}`, jobId: `flow2-s4:wp:${g.pid}`, kind: "tool", stage: "S4", start: Date.now(), end: Date.now(), note: `清单挂接完成（${e.issueId} 行 ${row.rowId} ↔ 底稿）` }, { runDir }); // 计量里程碑
          groupCompiled.push({ issueId: e.issueId, packageId: e.pkg.packageId, rowId: row.rowId, wpId: wp.wpId, wpFile: wp.file, issueRevision: e.issue.issueRevision });
        }
        groupResults.set(g.pid, groupCompiled);
        if (hooks.onGroupCompiled) await hooks.onGroupCompiled(g.pid, groupCompiled); // 挂接完成才放行复核（组闸）
      } catch (e) {
        attachErr ??= e;
        hooks.onGroupFailed?.(g.pid, e); // 挂接失败拒该组闸（消费侧落 not_ready，不空等）
      }
    }
  })();
  const byProg = new Map();
  for (const e of entries) {
    const pid = e.issue.fragment?.programId ?? e.issue.programId ?? "_"; // programId 在冻结片段里（issue 记录透传字段以 fragment 为准）
    if (!byProg.has(pid)) byProg.set(pid, []);
    byProg.get(pid).push(e);
  }
  const jobs = [...byProg.entries()].map(([pid, list]) => ({ id: pid, pid, list }));
  const errById = new Map();
  const pool = await runPool(jobs, {
    concurrency, perAgentCap: concurrency, workStealing: true, stopOnFault: true, // R5：首败停派未启动组
    worker: async ({ pid, list }) => {
      if (attachErr) throw attachErr; // R5：清单挂接失败传播停止信号——新组不开编（不能仅记录错误后继续编制）
      const tCompile0 = Date.now(); // 计量：底稿编完（组级）
      try {
        // D07 只改被点项：同版且已有合格底稿的成员 = carryover（随批保留，不重写、不重派）；
        // 程序批里换版成员不连带重写未改成员——否则人审点一项、整程序白干。
        const redo = [];
        const out = [];
        for (const e of list) {
          const pkg = ip.getPackage(runDir, e.pkg.packageId);
          const prevWp = (pkg?.workingPapers ?? []).filter((w) => w.issueRevision === e.issue.issueRevision).at(-1);
          // 10-30 裁定 §8 第3条未裁：同版历史 Markdown 底稿不自动重做、不改写，停待人工处置。
          if (prevWp?.file && !/\.xlsx$/i.test(prevWp.file)) throw gateError(`${e.issueId} 同版已有历史 Markdown 底稿 ${prevWp.file}；存量处置待人工裁定（§8 第3条），程序不自动重做`);
          let carry = false;
          if (prevWp?.file && isPaperOf(e.issueId, prevWp.file) && existsSync(join(projectRoot, prevWp.file))) {
            // 验收未完的当前件（返工中/达上限待裁）随批保留，由复核轮与共享预算处置，重编会覆写返工成果、绕开轮次。
            if (!ip.assertPackageCompleteness(runDir, e.pkg.packageId).ok) { await acceptPaper(projectRoot, e.issueId, prevWp.file, clueOf(runDir, e.issueId)); carry = true; }
            else try { await assembleWorkpaper(projectRoot, e.issueId, { file: join(projectRoot, prevWp.file), validateOnly: true, packId: clueOf(runDir, e.issueId) }); carry = true; } catch (err) { if (err.code !== "PAPER") throw assemblyFault(e.issueId, err); /* 已验收件被外改即重编 */ }
          }
          if (carry) out.push({ e, wp: prevWp });
          else if (existsSync(legacyPaper(projectRoot, e.issueId))) throw gateError(`${e.issueId} 项目内已有历史 Markdown 底稿（working_papers 目录 WP-${e.issueId}.md）；存量处置待人工裁定（§8 第3条），程序不自动重做`);
          else redo.push(e);
        }
        if (redo.length) {
          const packFails = [];
          for (const e of redo) {
            const v = validatePack(projectRoot, clueOf(runDir, e.issueId)); // 素材包按线索号目录（p5-f9 实测口径）
            if (!v.ok) packFails.push(`${e.issueId}: ${v.failures.join("；")}`);
          }
          if (packFails.length) {
            const err = new Error(`素材包不完备（${packFails.join(" | ")}）——按提速方案 fail-closed：素材不齐不开编，回 S3 补齐`);
            err.code = "GATE";
            throw err;
          }
          const revTag = redo.map((e) => `${e.issueId}v${e.issue.issueRevision}`).join("+");
          const fp = sha(`xlsx|${revTag}`).slice(0, 12); // 批指纹：成员或版本一变即新号（BUG-6 批次命名纪律）；底稿契约换代也换号
          const wpSpec = {
            jobId: `flow2-s4:wp:${pid}:${fp}`, agent: "working-paper-writer", action: null,
            input: wpProgramPrompt(projectRoot, pid, redo),
            // 产物声明＝本批全部成员的底稿（文件名含写手自拟的事项简称，故用通配符）。旧声明 `analysis/底稿/程序_${pid}` 是早已不用的目录布局
            // （真写手与夹具都落扁平的 底稿_<问题号>_<简称>.xlsx，acceptPaper 也只认这个形态）——契约开验后它会让每次编制都被误判"产物缺失"。
            // 非首份成员同入完成契约：缺件同样硬违约换号重派（≤3 轮、同因 2 次即停），不再走 acceptPaper 闸直接停线；
            // acceptPaper 仍把关命名/落盘/装配形态。
            outputClaim: `${PAPER_DIR}/底稿_${redo[0].issueId}_*.xlsx`,
            outputClaims: redo.slice(1).map((e) => `${PAPER_DIR}/底稿_${e.issueId}_*.xlsx`),
            // 闸序裁定（2026-11-28 用户批准）：artifact-missing 时先由形态闸出具体诊断（错形态/错问题号/越根界 → GATE，
            // 不换号重试）；真缺件/未回报仍走契约换号重派（B3 语义不变）。只查形态不跑装配——免得给旧件刷 mtime 干扰 B9 判定。
            acceptGate: (text) => {
              const wps = parseJsonTail(text)?.wps;
              if (!Array.isArray(wps)) return;
              for (const e of redo) {
                const w = wps.find((x) => x?.issueId === e.issueId);
                if (!w || typeof w.file !== "string" || !w.file.trim()) continue; // 未回报＝缺件，交契约
                const rel = paperFormGate(projectRoot, e.issueId, w.file);
                if (!existsSync(join(projectRoot, rel))) continue; // 回报但未落盘＝缺件，交契约
              }
            },
          };
          { const abortErr = shouldAbort(); if (abortErr) throw abortErr; } // 归并已败则不派新批（省 token；fail-closed 口径不变）
          if (attachErr) throw attachErr; // R5：挂接班已败 → 不派新编制批
          const wpRes = await dispatchJob(run, runDir, wpSpec, deps, { snapshot: snap(`wp-${pid}-${fp}`) });
          const wps = parseJsonTail(wpRes.reused ? readFileSync(wpRes.snapshot, "utf-8") : wpRes.text) ?? {};
          for (const e of redo) {
            const wp = (wps.wps ?? []).find((w) => w.issueId === e.issueId);
            out.push({ e, wp: { wpId: `WP-${e.issueId}`, file: await acceptPaper(projectRoot, e.issueId, wp?.file, clueOf(runDir, e.issueId)) } });
          }
        }
        // B-2：流水成套——编制完成即推入挂接班并释放编制工位（挂接=单写者后续处理；组闸由挂接班放行）。
        if (hooks.onGroupCompiled) {
          noteTelemetry({ eventId: `wp-done:${pid}:${tCompile0}`, jobId: `flow2-s4:wp:${pid}`, kind: "office", stage: "S4", start: tCompile0, end: Date.now(), note: `底稿编完（程序组 ${pid}，${out.length} 套，挂接归单写者挂接班）` }, { runDir }); // 计量里程碑
          attachChan.push({ pid, out });
          return { status: "done", pid, out, streamed: true };
        }
        noteTelemetry({ eventId: `wp-done:${pid}:${tCompile0}`, jobId: `flow2-s4:wp:${pid}`, kind: "office", stage: "S4", start: tCompile0, end: Date.now(), note: `底稿编完（程序组 ${pid}）` }, { runDir }); // 计量里程碑
        return { status: "done", pid, out };
      } catch (err) {
        errById.set(pid, err);
        hooks.onGroupFailed?.(pid, err); // 组失败即拒该组闸：消费侧落 not_ready，不空等
        throw err;
      }
    },
  });
  // B-2：编制池落定 → 挂接班收尾（挂接完才放行复核）；归并 await 在挂接班内已做。
  attachChan.end();
  await attachRunner;
  if (attachErr) throw attachErr; // 挂接失败不发布半套（fail-closed，消费侧已被拒闸）
  // 归并在编制期间并行跑；此处 await 必然近完成。行挂接在编制后、复核前（台账纪律不变）。
  const rows = await rowsPromise;
  const rowOf = new Map(rows.map((r) => [r.issueId, r]));
  // C09：流水模式下行/底稿挂接已在组工人完成点做掉（streamed 分支），批末不重复挂；非流水模式保持批末挂接原样。
  if (!hooks.onGroupCompiled) {
    for (const e of entries) {
      const row = rowOf.get(e.issueId);
      if (!row) throw gateError(`scribe 未给 ${e.issueId} 清单行`);
      const ar = ip.attachListRow(runDir, e.pkg.packageId, { rowId: row.rowId, fp: sha(row.text).slice(0, 16), issueRevision: e.issue.issueRevision, file: LIST_REL, text: row.text });
      if (!ar.ok) throw new Error(ar.reason);
    }
  }
  let fault = null;
  const compiled = [];
  for (let i = 0; i < pool.results.length; i++) {
    const res = pool.results[i];
    if (res.status !== "done") {
      fault ??= jobs[i].pid;
      if (res.status === "not-run") hooks.onGroupFailed?.(jobs[i].pid, attachErr ?? errById.get(fault) ?? new Error("首败停派：本组未启动")); // R5：未启动组也拒闸（消费侧不空等）
      continue;
    }
    if (res.streamed) { compiled.push(...(groupResults.get(res.pid) ?? [])); continue; } // B-2：挂接结果由挂接班产出
    for (const { e, wp } of res.out) {
      const aw = ip.attachWorkingPaper(runDir, e.pkg.packageId, { wpId: wp.wpId, file: wp.file, fp: sha(readFileSync(join(projectRoot, wp.file))), issueRevision: e.issue.issueRevision });
      if (!aw.ok) throw new Error(aw.reason);
      compiled.push({ issueId: e.issueId, packageId: e.pkg.packageId, rowId: rowOf.get(e.issueId).rowId, wpId: wp.wpId, wpFile: wp.file, issueRevision: e.issue.issueRevision });
    }
  }
  if (fault) {
    const orig = errById.get(fault);
    if (orig?.code) throw orig;
    throw Object.assign(new Error(`底稿编制失败：${fault}｜${pool.results.find((x) => x.status !== "done")?.reason ?? ""}`), { code: "FAILED" });
  }
  return compiled;
}
/**
 * 交付 redesign 并归段（2026-12-03 用户审准）：证实 ISS 集 → AI 按管理方面并归（无需人裁）
 * → N 个子发现（FD-1~N 机械派号）→ 每子发现一份问题底稿（证据汇总＋并归溯源行）。
 * 核查底稿＝现逐 ISS 底稿（compiled，编号保留 ISS-x，源目录不动，交付层改名分放）。
 * 闸不减：结构机闸（覆盖分区/金额同源只列一次）＋形态闸＋溯源闸＋hrc 出厂探针；任一不过 GATE 停线。
 * 人介入在出完审计发现＋问题底稿之后（G4：定性/定级/损失认定归人）。
 */
export async function compileFindings(run, runDir, projectRoot, entries, compiled, deps, snap) { // export 供 B-3 反例直测（行为不变）
  const revTag = entries.map((e) => `${e.issueId}v${e.issue.issueRevision}`).join("+");
  const fp = sha(`findings|${revTag}`).slice(0, 12);
  const spec = { jobId: `flow2-s4:findings:${fp}`, agent: "project-scribe", action: null, input: buildFindingsMergePrompt(entries), timeoutMs: 10_800_000 };
  const res = await dispatchJob(run, runDir, spec, deps, { snapshot: snap(`findings-${fp}`) });
  const ans = parseJsonTail(res.reused ? readFileSync(res.snapshot, "utf-8") : res.text);
  if (ans?.done !== true || !Array.isArray(ans.groups)) throw gateError(`并归回执缺有效 groups/done，不默认空结构`);
  const structure = validateFindingsStructure(ans, entries.map((e) => e.issueId));
  mkdirSync(join(projectRoot, "analysis"), { recursive: true });
  // 结构件在 FD 底稿全部受理后落盘（逐发现带字节指纹 fp）：交付侧据此核 FD 底稿字节，换版即旧批准失效。
  // 问题底稿按管理方面组派发（同程序成套纪律：一组一会话，作者对本组证据是熟的）；组间串行，台账写无竞态。
  // B-3（2026-12-07）：FD 按管理方面组有界并行（先 2 路；真实容量允许再议 3 路——不放大总资源边界）：
  // 各组独占文件（FD 号=文件名=结构登记，互不相写）；结构件 FINDINGS_STRUCTURE_REL 仍池后单写（最终单写）。
  // 任一组故障：在飞组收妥后抛（不发布半套）；结果按组序还原（串并行语义一致）。
  const papers = [];
  const fdJobs = structure.groups.entries().map(([gi, group]) => ({ id: `g${gi}`, gi, group })).toArray?.() ?? [...structure.groups.entries()].map(([gi, group]) => ({ id: `g${gi}`, gi, group }));
  const fdPool = await runPool(fdJobs, {
    concurrency: 2, perAgentCap: 2, workStealing: true, stopOnFault: true, // R5：首败停派未启动组，只收口在飞
    worker: async ({ gi, group }) => {
    const groupPapers = [];
    const gfp = sha(`fdwp|${fp}|g${gi}|${group.findings.map((f) => `${f.fdId}:${f.sourceIssues.join(",")}`).join("+")}`).slice(0, 12);
    const groupEntries = entries.filter((e) => group.findings.some((f) => f.sourceIssues.includes(e.issueId)));
    const wpSpec = {
      jobId: `flow2-s4:fdwp:g${gi}:${gfp}`, agent: "working-paper-writer", action: null,
      input: buildFindingPaperPrompt(group, groupEntries, compiled),
      outputClaim: `${FD_PAPER_DIR}/问题底稿_${group.findings[0].fdId}_*.xlsx`,
      outputClaims: group.findings.slice(1).map((f) => `${FD_PAPER_DIR}/问题底稿_${f.fdId}_*.xlsx`),
      timeoutMs: 10_800_000,
      acceptGate: (text) => {
        const fdPapers = parseJsonTail(text)?.fdPapers;
        if (!Array.isArray(fdPapers)) return;
        for (const f of group.findings) {
          const w = fdPapers.find((x) => x?.fdId === f.fdId);
          if (!w || typeof w.file !== "string" || !w.file.trim()) continue; // 未回报＝缺件，交契约换号重派
          const rel = findingPaperFormGate(projectRoot, f.fdId, w.file);
          if (!existsSync(join(projectRoot, rel))) continue; // 回报但未落盘＝缺件，交契约
        }
      },
    };
    const r2 = await dispatchJob(run, runDir, wpSpec, deps, { snapshot: snap(`fdwp-g${gi}-${gfp}`) });
    const wps = parseJsonTail(r2.reused ? readFileSync(r2.snapshot, "utf-8") : r2.text) ?? {};
    for (const f of group.findings) {
      const w = (wps.fdPapers ?? []).find((x) => x?.fdId === f.fdId);
      const rel = findingPaperFormGate(projectRoot, f.fdId, w?.file);
      validateFindingPaperTrace(projectRoot, rel, f); // 含落盘检查＋溯源行来源号集合对碰
      if (deps.paperProbes) {
        const hits = await deps.paperProbes(projectRoot, join(projectRoot, rel));
        if (hits.length) throw gateError(`${f.fdId} 问题底稿出厂探针命中：${hits.map((h) => `${h.checkId}：${h.text}`).join("；").slice(0, 400)}`);
      }
      f.fp = sha(readFileSync(join(projectRoot, rel))); // 结构登记 FD 底稿字节指纹（交付侧 loadInputs 对碰）
      groupPapers.push({ fdId: f.fdId, file: rel, sourceIssues: f.sourceIssues, aspect: group.aspect });
    }
    return { status: "done", gi, groupPapers };
    },
  });
  // R5：首败优先报因（faulted），未启动组（not-run）不掩盖真实故障；不发布半套
  const bad = fdPool.results.find((r) => r?.status === "faulted") ?? fdPool.results.find((r) => r?.status !== "done");
  if (bad) throw gateError(`FD 问题底稿编制失败（组 ${bad.gi ?? "?"}）：${bad.reason ?? "未知"}——首败停派未启动组，不发布半套`);
  for (const r of fdPool.results) papers.push(...r.groupPapers); // 组序还原（串并行结果语义一致）
  mkdirSync(join(projectRoot, "analysis"), { recursive: true });
  writeFileSync(join(projectRoot, FINDINGS_STRUCTURE_REL), JSON.stringify(structure, null, 2), "utf-8");
  return { structure, papers, structureRel: FINDINGS_STRUCTURE_REL };
}

/**
 * C09 G4 前全量关系验收的输入装配（§13-1/2/6）：编号链+清单/底稿/证据同步+修订一致。
 * 评审回执与覆盖率不属本闸（归流水消费侧与 S5）；疑点/核查清单读盘上现物（S3 人读台账），
 * CHA=SUS 同号口径：两侧剥字母前缀比对后把行号对齐到 fragment.checkId，对不上本批的行不参与。
 */
function assembleClosureInput(runDir, projectRoot, entries) {
  const { issues, packages } = ip.readPackages(runDir);
  const ids = new Set(entries.map((e) => e.issueId));
  const issueList = [...issues.values()].filter((i) => ids.has(i.issueId));
  const pkgList = [...packages.values()].filter((p) => ids.has(p.issueId));
  const issOf = (s) => String(s ?? "").match(/ISS-[A-Za-z0-9-]+/)?.[0] ?? null;
  // 证据目录：fragment.evidence 引用且盘上实际存在的文件（引用在、文件失 = 断链，由 CHAIN_EVIDENCE_MISSING 报）
  const evidenceDirs = [];
  for (const i of issueList) {
    const ev = i.fragment?.evidence;
    const files = (Array.isArray(ev) ? ev : ev ? [ev] : []).map((e) => (typeof e === "string" ? e : e?.file)).filter(Boolean);
    const existing = files.filter((f) => existsSync(join(projectRoot, f)));
    if (existing.length) evidenceDirs.push({ issueId: i.issueId, dir: existing[0], fp: sha(readFileSync(join(projectRoot, existing[0]))) });
  }
  // 核查/疑点清单（S3 人读台账，盘上现物）：核查号=疑点号同号（CHA=SUS），核查行经「处置」列指到问题号。
  // 文件不存在 = 本闸无该数据域（pilot 式注入不经 S3 人读件），传 undefined 跳过链审；
  // 文件在而查无行才是真断链（显式空数组照常 fail-closed）。
  const chkPath = join(projectRoot, "analysis", "核查清单.xlsx");
  const hasChkFile = existsSync(chkPath);
  const checkRows = [];
  if (hasChkFile) {
    for (const r of readSheetRows(chkPath)) {
      const issueId = issOf(r["处置(进问题清单ISS-xxx/关闭/转资料索取M-xxx)"]);
      if (!ids.has(issueId)) continue; // 非本批问题的核查行与本闸无关
      // 新3态列头优先，旧列头兜底（2026-11-30 结论模型统一，回放兼容）
      checkRows.push({ checkId: String(r["核查单号(=疑点号SUS-xxx)"] ?? ""), issueId, status: String(r["结论(证实/证伪/信息不足)"] ?? r["结论(证实/证否/资料不足)"] ?? "") });
    }
  }
  const susPath = join(projectRoot, "analysis", "疑点清单.xlsx");
  const hasSusFile = existsSync(susPath);
  const suspicionRows = [];
  if (hasSusFile) {
    for (const r of readSheetRows(susPath)) {
      const sid = String(r["疑点编号(SUS-xxx)"] ?? "");
      const chk = checkRows.find((c) => c.checkId === sid); // CHA=SUS 同号反查
      suspicionRows.push({ suspicionId: sid, checkId: sid, issueId: chk?.issueId ?? null });
    }
  }
  return { issues: issueList, packages: pkgList, suspicionRows: hasSusFile ? suspicionRows : undefined, checkRows: hasChkFile ? checkRows : undefined, artifacts: { evidenceDirs } };
}

/**
 * 独立复核 + 完整性检查（F02：对当前版本重新执行）：fail 全进缺陷账（D01），
 * 跨段缺陷 owner 归口 + job-ledger 派可执行任务（deps=复核任务，E01）；
 * 包回执登记（旧版回执不计入）；fail → 包转需返工。返回 {green, results, vFails, qFails}。
 */
function currentBindings(runDir, projectRoot, compiled, { reattach = false } = {}) {
  const issues = ip.readPackages(runDir).issues;
  const entries = compiled.map((c) => ({ issueId: c.issueId, issue: issues.get(c.issueId) }));
  const listRel = LIST_REL;
  const published = publishedOccurrences(readFileSync(join(projectRoot, listRel), "utf-8"), listRel, entries, compiled);
  const relevant = published.filter((r) => compiled.some((c) => c.issueId === r.id));
  const baselines = entries.flatMap((e) => {
    const base = issueOccurrence(e.issueId, e.issue.fragment, "冻结片段", e.issue.issueRevision);
    const step = fieldText(e.issue.fragment.checkRecord?.step ?? base.check);
    const checkId = e.issue.fragment.checkId; // 清单「核查步骤」列合法形态：check 全文 / checkStep / checkId
    return relevant.some((r) => r.id === e.issueId && (r.programId !== base.programId || (base.check && r.check !== base.check && r.check !== step && !(checkId && r.check === checkId)))) ? [base] : [];
  });
  gateUnique(projectRoot, [...relevant, ...baselines]);
  return compiled.map((c) => {
    const pkg = ip.getPackage(runDir, c.packageId);
    if (pkg.issueRevision !== c.issueRevision) throw gateError(`验收期间版本变化：${c.packageId}`);
    const rows = relevant.filter((r) => r.id === c.issueId && (r.issueRevision == null || r.issueRevision === pkg.issueRevision));
    if (!rows.length || new Set(rows.map((r) => r.text)).size !== 1 || rows.some((r) => r.rowId !== c.rowId)) throw gateError(`验收期间清单行缺失/歧义：${c.issueId}`);
    const row = rows[0];
    if (reattach) {
      ip.attachListRow(runDir, c.packageId, { rowId: c.rowId, text: row.text, file: listRel, fp: sha(row.text).slice(0, 16), issueRevision: pkg.issueRevision });
      const wpAbs = join(projectRoot, c.wpFile);
      if (!existsSync(wpAbs)) throw gateError(`${c.issueId} 返工后底稿不存在：${c.wpFile}（返工须落盘原文件，不得缺件重挂）`);
      ip.attachWorkingPaper(runDir, c.packageId, { wpId: c.wpId, file: c.wpFile, fp: sha(readFileSync(wpAbs)), issueRevision: pkg.issueRevision });
    } else if (sha(row.text).slice(0, 16) !== pkg.listRows[0]?.fp) throw gateError(`验收期间清单内容变化：${c.issueId}`);
    return ip.readArtifactBinding(runDir, projectRoot, c.packageId);
  });
}

const BATCH = "s4:batch";
const isBatch = (id) => id === BATCH || id.startsWith(`${BATCH}:`);
const batchBlockers = (runDir) => dr.listOpen(runDir, { stage: "S4", blocking: true }).filter((d) => isBatch(d.objectId));
// 批级事项按程序分组归属：别组复核登记的不进本组指纹、不拦本组包。
const groupBatchOf = (runDir, compiled) => `${BATCH}:${ip.readPackages(runDir).issues.get(compiled[0].issueId)?.fragment?.programId ?? "_"}`;
// 程序销不了的批级项：旧版无组号（归不到任何组），或登记时涉及的包已不全在本批（没有哪次组复核能覆盖）——不停线，随核查清单交 G4 人工裁定。
const isOrphan = (d, batchIds) => d.objectId === BATCH || (d.scopePackages ?? []).some((id) => !batchIds.has(id));
const heldForG4 = (runDir, capped, batchIds) => capped.length > 0 || batchBlockers(runDir).some((d) => isOrphan(d, batchIds));

/** 复核后外部状态指纹：文件绑定、影响本批判定的阻断缺陷、跨段返工是否完成、本批待裁身份链接——任一变化即须真实重验。 */
function reviewStateFp(runDir, projectRoot, compiled) {
  let bindings;
  try { bindings = currentBindings(runDir, projectRoot, compiled); } catch (e) { bindings = `ERR:${e.message}`; }
  const ids = new Set([groupBatchOf(runDir, compiled), ...compiled.map((c) => `pkg:${c.packageId}`)]);
  // 状态（open/待裁）只由代码迁移，不进指纹；人工关闭使其出列、返工完成使任务转 done，才算外部变化。
  // 返工任务看链尾：返工经完成契约换号重派后 done 落在 -rN 上，只查首号会把已完成的返工误显成未完成。
  const defects = dr.listOpen(runDir, { stage: "S4" }).filter((d) => d.blocking && ids.has(d.objectId))
    .map((d) => `${d.defectId}:${latestRound(runDir, `flow2-s4:rework:${d.defectId}`)?.status === "done" ? "done" : "-"}`).sort();
  const links = dr.listPendingLinks(runDir).filter((p) => ids.has(p.objectId)).map((p) => p.key).sort();
  return sha(JSON.stringify({ bindings, defects, links })).slice(0, 16);
}

async function verifyBatch(run, runDir, projectRoot, compiled, deps, snap, { round = 1, reattach = false, partial = false } = {}) {
  const budgets = compiled.map((c) => dr.reviewBudget(runDir, c.packageId, c.issueRevision));
  let pending = budgets.map((b) => b.latest).find((a) => a?.state !== "repaired" && a?.data?.vInput &&
    Object.keys(a.versions).length === compiled.length && compiled.every((c) => a.versions[c.packageId] === c.issueRevision));
  // 已复核未修复的 pair 只在外部状态未变时回放；跨段返工完成/人工关闭/文件变化后须真实重验，不能永久回放旧失败。
  if (pending?.state === "reviewed" && pending.stateFp && pending.stateFp !== reviewStateFp(runDir, projectRoot, compiled)) {
    if (budgets.every((b) => b.used < 3)) dr.settleReviewAttempt(runDir, pending.attemptId, "repaired");
    pending = null;
  }
  // 回放（崩溃恢复或无变化重跑）沿用原整批记录；只有新开一轮才把达上限的包剔出，免得剩余包对不上旧记录白烧一轮。
  if (!pending) {
    // 达上限的包转待裁、不再复核；其余包照常复核，不被拖成整批待裁（10-30 裁定第8条）。
    const exhausted = compiled.filter((c, i) => budgets[i].used >= 3);
    if (exhausted.length) {
      for (const c of exhausted) dr.markReviewExhausted(runDir, c.packageId);
      const capped = exhausted.map((c) => ({ issueId: c.issueId, packageId: c.packageId, state: "需返工" }));
      const rest = compiled.filter((c) => !exhausted.includes(c));
      if (!rest.length) return { green: false, results: capped, vFails: [], qFails: [], crossJobs: [] };
      // 剔出达上限包后不再是全组复核：组级批事项随达上限包交 G4 人工，不进本轮范围、不拦其余包。
      const v = await verifyBatch(run, runDir, projectRoot, rest, deps, snap, { round, reattach, partial: true });
      return { ...v, green: false, results: [...capped, ...v.results] };
    }
  }
  const bindings = pending ? pending.data.bindings : currentBindings(runDir, projectRoot, compiled, { reattach });
  const groupBatch = groupBatchOf(runDir, compiled);
  // 组级批事项只由覆盖其登记全组包的复核处理；本次只含部分包（剔出达上限包、局部重验）就不纳入范围、也不拦本次的包。
  const inScope = new Set(compiled.map((c) => c.packageId));
  const coverable = (d) => !partial && (d.scopePackages ?? []).every((id) => inScope.has(id));
  const toRecheck = (objectId) => dr.listOpen(runDir, { stage: "S4", objectId, blocking: true })
    .filter((d) => ["verifier:s4", "qa:s4"].includes(d.source) && (objectId !== groupBatch || coverable(d)))
    .map((d) => ({ defectId: d.defectId, checkId: d.checkId, text: d.text }));
  const coverage = pending ? pending.data.coverage : (() => {
    const pkgs = bindings.map((b) => ({ ...b, defects: toRecheck(`pkg:${b.packageId}`) }));
    const batch = toRecheck(groupBatch);
    return batch.length ? [...pkgs, { batch: groupBatch, defects: batch }] : pkgs;
  })();
  // 印记在准入存账与 vFp 指纹之前并入：崩溃恢复回放的是同一份已印记输入，readBoundJobResult/recordReceipt 的 inputHash 对账才一致
  const vInput = stampDispatchInput(runDir, pending?.data.vInput ?? verifyPrompt(projectRoot, compiled, coverage)), qInput = stampDispatchInput(runDir, pending?.data.qInput ?? qaPrompt(projectRoot, compiled, coverage));
  // 序号取持久准入账；崩溃恢复回放原输入，不因补登记缺陷改提示词另算一轮。
  round = pending?.data.round ?? Math.max(0, ...budgets.map((b) => b.used)) + 1;
  const vFp = sha(JSON.stringify({ vInput, qInput })).slice(0, 12);
  const vJobId = `flow2-s4:verify:${vFp}:r${round}`, qJobId = `${vJobId}:qa`;
  const vSnap = snap(`verify-${vFp}-r${round}`), qSnap = snap(`qa-${vFp}-r${round}`);
  const admission = dr.admitReviewAttempt(runDir, { packageIds: compiled.map((c) => c.packageId), attemptId: vJobId,
    data: { vInput, qInput, bindings, coverage, round } });
  if (!admission.ok) throw gateError(admission.reason);
  const tClaim = Date.now(); // 计量：复核领取时刻（准入落账即领取）
  noteTelemetry({ eventId: `review-claim:${admission.attempt.attemptId}`, jobId: vJobId, kind: "wait", stage: "S4", start: tClaim, end: tClaim, note: "复核领取（verifier+qa 准入）" }, { runDir });
  const invalid = (kind, reason, jobId, targets = compiled, checkId = `INVALID-${kind}`) => targets.map((c) => {
    const it = { checkId, level: "P1", text: reason, issueId: c.issueId };
    dr.registerFromReceipt(runDir, it, { objectId: `pkg:${c.packageId}`, objectVersion: bindings.find((b) => b.packageId === c.packageId).objectVersion, source: `${kind}:s4`, stage: "S4", owner: "working-paper-writer", attemptId: jobId });
    return it;
  });
  // 派发异常是执行故障（job 台账已记），不登记质量缺陷：准入保持 admitted，重跑回放同一对，不扣轮。
  // 闸序裁定（2026-11-28，循 S5 先例）：verify/qa 豁免回执硬闸（receiptRequired:false）——坏回执（缺 done/缺字段/
  // coverage 失配）由业务自身严格契约 validateVerificationReceipt 登记阻断、达上限随核查清单进 G4，契约不越闸停线。
  const execute = (jobId, agent, input, snapshot) => dispatchJob(run, runDir, { jobId, agent, action: null, input, receiptRequired: false }, deps, { snapshot });
  const settled = await Promise.allSettled([
    execute(vJobId, "verifier", vInput, vSnap),
    execute(qJobId, "qa-gatekeeper", qInput, qSnap),
  ]);
  const failed = settled.find((r) => r.status === "rejected");
  if (failed) throw failed.reason;
  const [vRes, qRes] = settled.map((r) => r.value);
  const vText = vRes.reused ? readFileSync(vRes.snapshot, "utf-8") : vRes.text;
  const qText = qRes.reused ? readFileSync(qRes.snapshot, "utf-8") : qRes.text;
  const vAttemptId = vRes.jobId, qAttemptId = qRes.jobId;
  const vAns = parseJsonTail(vText), qAns = parseJsonTail(qText);
  const validResult = (res, input, text, receipt, kind) => {
    try {
      readBoundJobResult(runDir, { jobId: res.jobId, inputHash: inputHash(input), resultHash: sha(text), snapshot: res.snapshot, snapshotFp: sha(text) }, kind === "verifier" ? "verifier" : "qa-gatekeeper");
      return dr.validateVerificationReceipt(receipt, kind, coverage);
    } catch (e) { return { blocked: true, reason: e.message }; }
  };
  const vValid = validResult(vRes, vInput, vText, vAns, "verifier"), qValid = validResult(qRes, qInput, qText, qAns, "qa");
  // 拷贝成独立数组再汇总缺陷：机读复验/版本变化的 push 不得改写 vAns.checks——
  // 回执存证必须与磁盘上的原始回答逐字一致，否则下游"回执 vs 快照"校验失配（混合批 B 包失验实案）。
  const vFails = vValid.ok ? [...(vAns.checks ?? [])] : invalid("verifier", vValid.reason, vAttemptId);
  const qFails = qValid.ok ? [...(qAns.fail_items ?? [])] : invalid("qa", qValid.reason, qAttemptId);
  let unchanged = false;
  try { unchanged = JSON.stringify(currentBindings(runDir, projectRoot, compiled)) === JSON.stringify(bindings); } catch { /* 内容/版本变化不能通过 */ }
  if (!unchanged) vFails.push(...invalid("verifier", "验收期间文件/内容/版本发生变化，必须重新检查", vAttemptId));
  // 机读复验：当前保存件须仍是已装配全量明细的合格 Excel 底稿（返工后装配失败、外改删表都在此拦下，进返工而不停线）。
  // 逐份串行（避免一批同时起几十个 Python）；非 PAPER 错误不是写手缺陷、不登记 INVALID-ASSEMBLY——
  // 素材包问题（MATERIAL）回 S3、环境故障（EXEC）报 FAILED 可重试，均经 assemblyFault 抛出。
  const assembly = [];
  for (const c of compiled) {
    try { await assembleWorkpaper(projectRoot, c.issueId, { file: join(projectRoot, c.wpFile), validateOnly: true, packId: clueOf(runDir, c.issueId) }); assembly.push(null); } catch (e) { if (e.code !== "PAPER") throw assemblyFault(c.issueId, e); assembly.push(e.message); }
    // A1/A2 出厂探针（施工单 #13/#14）：装配过的件顺手跑 hrc 全表机扫+灰错探针，命中登记 INVALID 交返工（质量类不停线）。
    if (deps.paperProbes && !assembly[assembly.length - 1]) {
      try {
        for (const f of await deps.paperProbes(projectRoot, join(projectRoot, c.wpFile)))
          vFails.push(...invalid("verifier", f.text, vAttemptId, [c], f.checkId));
      } catch { /* 探针异常不停线，由三道岗兜 */ }
    }
  }
  compiled.forEach((c, i) => { if (assembly[i]) vFails.push(...invalid("verifier", `底稿装配复验不过：${assembly[i]}`, vAttemptId, [c], "INVALID-ASSEMBLY")); });
  const crossJobs = [];
  let adjudicationRequired = false;
  // 缺陷分流（2026-12-02 用户裁定）：逐 fail 项机器判层——提取层（根子在解析/提取）不返工，
  // 列审计限制待人工补证/影像定值；底稿自身缺陷照常定向返工。分类不改回执原文（vAns/qAns 存证不动）。
  const triage = new Map();
  const regByItem = new Map(); // 项→登记后缺陷：身份级防伪装（migrate 可把改口的提取层打回底稿层）以登记结果为准
  for (const it of [...vFails, ...qFails]) triage.set(it, classifyDefectLayer(it, { projectRoot }));
  for (const [kind, fails, jobId] of [["verifier", vFails, vAttemptId], ["qa", qFails, qAttemptId]]) {
    for (const it of fails) {
      const c = compiled.find((x) => x.issueId === it.issueId);
      const t = triage.get(it) ?? { layer: "workpaper", imageVerified: false };
      const claimedExtraction = t.layer === LAYER_EXTRACTION;
      // 提取层归口档案（doc-extractor）；声明提取层但 owner 给了本段作者的已在分类判据②打回底稿层。
      const owner = claimedExtraction ? (it.owner ?? "doc-extractor") : (it.owner ?? "working-paper-writer");
      const r = dr.registerFromReceipt(runDir, { ...it, checkId: it.checkId ?? it.id, ...(t.reason ? { text: `${it.text}（分流打回底稿层：${t.reason}）` } : {}) }, {
        objectId: c ? `pkg:${c.packageId}` : groupBatch, objectVersion: c ? bindings.find((b) => b.packageId === c.packageId).objectVersion : vJobId,
        source: `${kind}:s4`, stage: "S4", owner, maxRounds: 3, attemptId: jobId,
        layer: t.layer, imageVerified: t.imageVerified,
        ...(c ? {} : { scopePackages: compiled.map((x) => x.packageId) }),
      });
      if (r.defect) regByItem.set(it, r.defect);
      const extraction = r.defect ? r.defect.layer === LAYER_EXTRACTION : claimedExtraction;
      if (r.blocked) adjudicationRequired = true;
      // 提取层缺陷不派返工任务（底稿 rework 治不了提取根因）：待人工补证/影像定值，审计限制清单显形。
      if (!extraction && r.defect?.status !== "closed" && r.defect && (isCross(it) || (r.defect.owner && !["working-paper-writer", "project-scribe"].includes(r.defect.owner)))) {
        const accepted = submitJob(runDir, { jobId: `flow2-s4:rework:${r.defect.defectId}`, agent: r.defect.owner ?? "audit-scientist", action: "rework", input: stampDispatchInput(runDir, `缺陷 ${r.defect.defectId}（${r.defect.checkId}）：${r.defect.text}`), deps: [jobId] });
        if (accepted.ok) crossJobs.push(accepted.job);
      }
    }
  }
  // 有效阻断：提取层＋影像定值核验通过→不阻断；身份被打回底稿层的按回执级别原判（闸不减）。
  const effBlock = (x) => {
    const d = regByItem.get(x);
    if (d && d.layer !== LAYER_EXTRACTION) return dr.isBlocking(x);
    return effectiveBlocking(x, triage.get(x), dr.isBlocking);
  };
  const verdicts = compiled.map((c) => {
    const myV = vFails.filter((x) => !x.issueId || x.issueId === c.issueId), myQ = qFails.filter((x) => !x.issueId || x.issueId === c.issueId);
    const vPass = vValid.ok && unchanged && !myV.some(effBlock), qPass = qValid.ok && unchanged && !myQ.some(effBlock);
    for (const [kind, pass, receipt, text, jobId, snapshot, input] of [["verifier", vPass, vAns, vText, vAttemptId, vRes.snapshot, vInput], ["qa", qPass, qAns, qText, qAttemptId, qRes.snapshot, qInput]]) {
      ip.recordReceipt(runDir, c.packageId, { kind, ok: pass, fp: sha(text).slice(0, 16), issueRevision: c.issueRevision,
        evidence: { receipt, coverage, jobId, inputHash: inputHash(input), resultHash: sha(text), snapshot, snapshotFp: sha(text), projectRoot } });
    }
    const pass = vPass && qPass && !adjudicationRequired;
    if (pass) {
      const binding = bindings.find((b) => b.packageId === c.packageId);
      for (const d of coverage.find((b) => b.packageId === c.packageId).defects) {
        dr.closeDefect(runDir, d.defectId, { projectRoot, objectVersion: binding.objectVersion, resolution: "当前保存件verifier+QA双独立重验通过" });
      }
    }
    return { c, pass };
  });
  // 组级批事项只能由覆盖全组的同一次复核销项：全组都过才关。
  const batchEntry = coverage.find((b) => b.batch === groupBatch);
  if (batchEntry && verdicts.every((x) => x.pass)) for (const d of batchEntry.defects) {
    dr.closeDefect(runDir, d.defectId, { projectRoot, packageIds: compiled.map((c) => c.packageId), resolution: "全组当前保存件verifier+QA双独立重验通过" });
  }
  const batchBlocked = batchBlockers(runDir).some((d) => d.objectId === groupBatch && coverable(d));
  const results = [];
  let green = true;
  for (const { c, pass } of verdicts) {
    const blocked = !pass || !dr.assertNotBlocked(runDir, { objectId: `pkg:${c.packageId}`, stage: "S4" }).ok || batchBlocked;
    if (blocked) {
      ip.advanceTo(runDir, c.packageId, "需返工", { now: deps.now?.() }); green = false;
      // 分流：本包阻断项全为提取层 → 不返工，立即转待裁（待人工补证/影像定值），按 capped 同等语义随 G4 交人工，不烧三轮预算。
      const openBlk = dr.listOpen(runDir, { objectId: `pkg:${c.packageId}`, blocking: true });
      if (openBlk.length && openBlk.every((d) => d.layer === LAYER_EXTRACTION)) dr.markAwaitingHuman(runDir, `pkg:${c.packageId}`, "提取层缺陷不返工：列审计限制清单，待人工补证/影像定值");
    }
    results.push({ issueId: c.issueId, packageId: c.packageId, state: blocked ? "需返工" : null });
  }
  const passed = results.filter((r) => r.state === null).map((r) => r.packageId);
  // 本轮未过的包预算已含本次准入；先转待裁再落指纹，重跑才能识别"之后有无外部变化"。
  if (!green) for (const c of compiled) {
    if (!passed.includes(c.packageId) && dr.reviewBudget(runDir, c.packageId, c.issueRevision).used >= 3) dr.markReviewExhausted(runDir, c.packageId);
  }
  noteTelemetry({ eventId: `review-span:${admission.attempt.attemptId}`, jobId: vJobId, kind: "wait", stage: "S4", start: tClaim, end: Date.now(), note: "复核结束（领取→落定全程）" }, { runDir }); // 计量里程碑
  dr.settleReviewAttempt(runDir, admission.attempt.attemptId, "reviewed", { passed, stateFp: reviewStateFp(runDir, projectRoot, compiled) });
  writeLimitationsList(projectRoot, runDir); // 审计限制清单（提取层缺陷）每轮复核后刷新，幂等
  return { green, results, vFails, qFails, crossJobs, adjudicationRequired, attemptId: admission.attempt.attemptId };
}

/** 批次对账标签：人工确认须携带（E05/J11）——成员或版本一变，旧确认自动不命中，G4 重停 */
export function batchTag(runDir, packageIds) {
  const parts = packageIds.map((pid) => {
    const p = ip.getPackage(runDir, pid);
    return p ? `${pid}:v${p.issueRevision}/p${p.packageRevision}` : `${pid}:?`;
  }).sort();
  return sha(parts.join("|")).slice(0, 12).toUpperCase();
}

export async function runFlow2S4(argv, deps = defaultDeps()) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = resolve(need(argv, "run-dir")); // B6 补全：runDir 同绝对化（同 S2/S3，防写手会话与 runner 两侧解析错位）
  const lock = acquireProjectRunLock(projectRoot, { script: "flow2-s4", runDir }); // 项目级单写者：CLI 行为不变，自取锁再调 service
  return runFlow2S4Service(argv, deps, lock);
}

// C07（方案 §11）：阶段内部执行体抽为可复用 service；整案 runner 持同一把项目锁调入，严禁双重 acquire
export async function runFlow2S4Service(argv, deps = defaultDeps(), lockContext) {
  const projectRoot = resolve(need(argv, "project-root")); // B6 路径守卫：入口一律绝对化，相对根双拼误报根治（问题清单第 22 条）
  const runDir = resolve(need(argv, "run-dir")); // B6 补全：runDir 同绝对化（service 入口）
  assertHeldProjectLock(projectRoot, lockContext);
  assertStageDeps("S4", deps); // A1：入口核验必需能力（spawnPy/paperProbes 缺了＝渲染与出厂探针静默跳过）
  const caller = arg(argv, "caller") ?? "pi-main";

  const lease = readLease(runDir);
  if (!lease || lease.holder !== caller) throw new Error(`无调度权：先 pi-ctl bind --run-dir ${runDir} --caller ${caller} --flow-version flow-v2`);
  if (lease.identity?.flowVersion !== "flow-v2") {
    throw new Error(`flow2 runner 须 flow-v2 租约（当前 ${lease.identity?.flowVersion ?? "未登记"}）——flow-v1 语义已随旧 runner 退役删除（旧 runner 已随历史清理删除）——请核实租约来源，以 flow-v2 重新 bind`);
  }
  const gate0 = assertCanDispatch(runDir, caller);
  if (!gate0.ok) throw new Error(gate0.reason);

  let fragments = loadFragments(argv);
  // gap②：S4 输入按有效账筛——supersede 改判（confirmed→insufficient/refuted）的片段不得进 S4
  // （实案 ISS-2：frag 陈旧仍 confirmed、有效账已 insufficient → 终报误报证实）。排除显形不静默（落盘＋console）。
  {
    const { kept, stale } = filterStaleFragments(fragments, runDir);
    fragments = kept;
    if (stale.length) {
      mkdirSync(join(projectRoot, "analysis"), { recursive: true });
      writeFileSync(join(projectRoot, "analysis", "s4-stale-fragments.json"), JSON.stringify({ at: new Date().toISOString(), excluded: stale }, null, 2), "utf-8");
      console.error(`[flow2-s4] gap② 筛除陈旧片段 ${stale.length} 条（supersede 改判，不进 S4）：${stale.map((s) => `${s.issueId}（${s.why}）`).join("、")}`);
    }
  }
  const zeroCoverage = arg(argv, "zero-coverage");
  if (!fragments.length && !zeroCoverage) {
    throw new Error("S4 无输入：须给 --issues-dir/--issues-json/--stdin 的已证实问题片段，或 --zero-coverage 走零问题分支（J14）——不伪造底稿凑数量");
  }
  // C03 v3 人审受控修改提议：--issue-changes <JSON文件>（[{issueId, proposal, authorizationRef}]，宿主停线期间装配）。
  // 仅 v3 run 的 G4 返工消费；旧模式 run 给此参数属配置错误（两种写入规则不混跑）。
  let issueChangesFromArgv = null;
  const issueChangesFile = arg(argv, "issue-changes");
  if (issueChangesFile) {
    issueChangesFromArgv = JSON.parse(readFileSync(issueChangesFile, "utf-8"));
    if (!Array.isArray(issueChangesFromArgv)) throw new Error("--issue-changes 须为 JSON 数组：[{issueId, proposal, authorizationRef}]");
  }
  // 所有输入先验版本，不能选择时吞掉坏版本或在后续登记失败前写入半批。
  for (const f of fragments) {
    if (!Number.isSafeInteger(ip.initialIssueRevision(f.fragment))) throw gateError(`${f.from} issueRevision 必须是明确正整数（可精确存储）`);
  }
  // registerIssue 异片段会拒绝；先检查全部输入及在册原号，避免半批登记后只报普通 Error。
  const registered = ip.readPackages(runDir).issues;
  gateUnique(projectRoot, [
    ...fragments.map((f) => issueOccurrence(f.issueId, f.fragment, f.from)),
    ...[...registered.values()].filter((e) => fragments.some((f) => f.issueId === e.issueId)).map((e) => ({
      ...issueOccurrence(e.issueId, e.fragment, join(runDir, ip.PACKAGES_FILE), e.issueRevision), fragmentFp: e.factsFp,
    })),
  ]);
  // 同事项的显式修订选当前输入；冲突已在选择之前检出，不从内容推修订、不自动换号。
  const currentFragments = fragments.filter((f, i) => !fragments.some((other, j) => other.issueId === f.issueId &&
    ((explicitRevision(other.fragment.issueRevision) ?? 0) > (explicitRevision(f.fragment.issueRevision) ?? 0) ||
      ((explicitRevision(other.fragment.issueRevision) ?? 0) === (explicitRevision(f.fragment.issueRevision) ?? 0) && j < i))));

  const run = await deps.openRun(runDir, { cwd: projectRoot });
  try {
    run.control = { holder: caller, generation: lease.generation };
    const snapDir = join(runDir, "flow2-s4-snaps");
    mkdirSync(snapDir, { recursive: true });
    const snap = (name) => {
      // Windows MAX_PATH≈260：批级快照名含全量 issueId 时（45 个≈500 字符）落盘即 ENOENT（试点 S4 实跑踩坑）——超限按"前缀+指纹"截断
      const cleaned = name.replace(/[^\w.-]+/g, "_");
      const safe = cleaned.length > 96 ? `${cleaned.slice(0, 48)}-${sha(cleaned).slice(0, 12)}` : cleaned;
      return join(snapDir, `${safe}.json`);
    };

    // ── 零问题分支（J14）：真实覆盖/证否/待核说明，显形未决事项 ──
    if (!fragments.length) {
      // R2：账实对账——有效核查账含 confirmed/finding 但无片段＝阻断（直连 CLI 入口同样 fail-closed，不只靠整案装配）
      const effChecks = [...readChecks(runDir).values()];
      const confirmedNoFrag = effChecks.filter((c) => ["confirmed", "finding"].includes(c.conclusion));
      if (confirmedNoFrag.length)
        throw gateError(`账实不符：有效核查账含 ${confirmedNoFrag.length} 项 confirmed/finding（${confirmedNoFrag.map((c) => c.checkId).join("、")}）但无问题片段——不转零问题；回 S3 补片段或人工核对后再推进`);
      // R2：suspect 疑点与未执行事项显形为待核（零问题≠全覆盖无异常）
      const argvPending = argsAll(argv, "pending");
      const extraPending = effChecks.filter((c) => c.conclusion === "suspect").map((c) => `${c.checkId}：疑点待核（${c.note ?? "见疑点清单"}）`);
      const zeroProgramsPath = join(projectRoot, "deliverables", "programs.json");
      if (existsSync(zeroProgramsPath)) {
        let plan = null;
        try { plan = JSON.parse(readFileSync(zeroProgramsPath, "utf-8")); } catch { plan = null; }
        if (plan == null) extraPending.push("programs.json 不可解析：未执行覆盖无法对账（人工核对程序清单）");
        else {
          const executed = new Set(effChecks.map((c) => c.programId));
          for (const p of (Array.isArray(plan) ? plan : (plan.programs ?? [])).filter((p) => p?.id && !executed.has(p.id)))
            extraPending.push(`${p.id}：未执行（有效核查账无该程序记录——显形待办，不冒充完成）`);
        }
      }
      const pendingAll = [...argvPending, ...extraPending.filter((x) => !argvPending.includes(x))];
      const z = ip.closeWithZeroIssues(runDir, {
        coverage: zeroCoverage,
        exclusions: argsAll(argv, "exclusion"),
        pending: pendingAll,
      });
      if (!z.ok) throw new Error(z.reason);
      // 零问题说明是人读沟通件：md 落 analysis/，不进交付目录（2026-11-25 裁定）
      const zeroRel = join("analysis", "S4-零问题说明.md");
      mkdirSync(join(projectRoot, "analysis"), { recursive: true });
      writeFileSync(join(projectRoot, zeroRel), [
        `# 零证实问题说明`, ``,
        `本轮核查已执行程序覆盖：${zeroCoverage}`,
        ``, `## 证否记录`, ...(z.pkg.coverage.exclusions.length ? z.pkg.coverage.exclusions.map((x) => `- ${x}`) : [`- （无）`]),
        ``, `## 待核记录`, ...(z.pkg.coverage.pending.length ? z.pkg.coverage.pending.map((x) => `- ${x}`) : [`- （无）`]),
        ``,
      ].join("\n"), "utf-8");
      const zeroInputs = () => ({ coverage: zeroCoverage, exclusions: argsAll(argv, "exclusion"), pending: pendingAll }); // A2/R2：零问题说明绑定覆盖/证否/待核输入（含显形的疑点与未执行事项）
      const zeroSnap = await captureArtifactSnapshot({ projectRoot, files: [zeroRel], sourceRevision: batchTag(runDir, [z.pkg.packageId]), inputBindings: zeroInputs() });
      const review = await deps.reviewDeliverable(run, {
        stage: "S4", g: "G4", label: "零问题说明（G4 联合停点）",
        deliverables: [zeroRel], maxRounds: 3, matterTag: batchTag(runDir, [z.pkg.packageId]),
        artifactSnapshot: () => zeroSnap, currentInputBindings: zeroInputs,
        revise: async () => { throw new Error("零问题说明返工：更新覆盖/证否/待核说明后以新 --zero-coverage 重跑"); },
      });
      if (review.approved) ip.recordHumanApproval(runDir, z.pkg.packageId, { d: review.decision ?? "?", approver: review.clearedBy ?? "human" });
      return { ok: true, zero: true, packages: [z.pkg.packageId], review };
    }

    // ── J08：每形成一个已证实问题即登记成套任务（幂等；不等全项目清单、不等 G4）──
    const entries = [];
    for (const f of currentFragments) {
      const r = ip.registerIssue(runDir, f.issueId, f.fragment, { stage: "S4" });
      if (!r.ok) throw gateError(r.reason);
      entries.push({ issueId: f.issueId, issue: r.issue, pkg: r.package });
    }

    // ── C2-11/T0b：内部质量事项分流——不编业务底稿、不进清单候选，归口 defect-registry（按 checkId+对象幂等）。
    //  正常核对与反向证据仍在 S3 核查底表与问题包留痕；此处只摘掉"为内部事项单独编底稿"（省整份编制成本）。──
    const businessEntries = [];
    for (const e of entries) {
      if (ip.normalizeIssueKind(e.issue.kind) === "quality_defect") {
        dr.registerFromReceipt(runDir, {
          checkId: e.issue.fragment?.checkRecord?.checkId ?? e.issueId,
          text: `内部质量事项不入业务底稿：${e.issueId}（${String(e.issue.fragment?.facts ?? "").slice(0, 120)}）`,
        }, { objectId: `pkg:${e.pkg.packageId}`, objectVersion: e.pkg.packageRevision, source: "s4:分流", stage: "S4", owner: "quality" });
        continue;
      }
      // 疑点（suspect 待验证初始态）不归并、不出底稿——归 S3 疑点清单原始全量。
      // 用户裁定审计流程：先有疑点→针对疑点核查→证实的疑点成为问题→问题归并出底稿；归并只用于证实问题→底稿。
      // 2026-11-30 结论模型统一：finding（合理性差异）过 S3 问题闸（negativeImpact＋consequenceEvidence 同 confirmed）
      // 即证实问题，归并出底稿（⑤合理性存疑类模板现成）；资格判断只在 S3 闸做一次，S4 只机械归并不二审——
      // isDoubt 不再含 finding（消解 S3「入问题通道」vs S4「疑点不出底稿」矛盾，ISS-2/3 成套挂账根因）。
      const concl = e.issue.fragment?.conclusion;
      const isDoubt = concl === "suspect";
      if (isDoubt) continue;
      businessEntries.push(e);
    }

    // ── 成套编制（归并编号→清单候选+逐问题底稿，同版冻结片段）──
    // 归并与底稿编制并行起跑（2026-11-04）：merge 分片并发 3 + 编制池并发 3 ≤ 稳态 6；
    // 清单行挂接在编制完成后由 compilePapers 内部 await 归并结果再做——底稿不再等整册归并。
    // 归并与底稿编制并行起跑（2026-11-04）：merge 分片并发 3 + 编制池并发 3 ≤ 稳态 6；
    // 清单行挂接在编制完成后由 compilePapers 内部 await 归并结果再做——底稿不再等整册归并。
    // 拒绝处理：merge 先败时 mergeError 旗标让编制池尽早收手（省 token），双 no-op 分支防 unhandled；
    // 放行口径不变——attach/复核/G4 全在归并闸门之后（清单撞号的批编得出底稿也永远送不了审）。
    let mergeError = null;
    const mergePromise = mergeRows(run, runDir, projectRoot, businessEntries, deps, snap, "main", arg(argv, "merge-force") ?? ""); // --merge-force <盐>：人工强制重编译（过期清单处置后绕开 done 复用）
    mergePromise.catch((e) => { mergeError = e; }); // 落旗标 + 标记 handled（真 await 处仍按原样抛）
    const rowsP = mergePromise.then((m) => m.rows);
    rowsP.catch(() => {}); // 编制池先败时 rowsP 无人 await，防 unhandled rejection 崩进程
    // ── C09 流水成套（§13-4）：组编制一完成即冻结输入/机检/双复核，不等所有组编完。
    // 组闸 gates：组工人挂接完本组清单行+底稿才放行该组进复核消费者；消费并发限 2（与编制池 3、归并 3 错峰）。
    const groupIds = [...new Set(businessEntries.map((e) => e.issue.fragment?.programId ?? e.issue.programId ?? "_"))];
    const gates = new Map(groupIds.map((g) => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return [g, { promise, resolve, reject }]; }));
    const stream = reviewReadyPackages({
      run, limit: 2,
      packages: groupIds.map((g) => ({ packageId: `prog:${g}`, whenReady: gates.get(g).promise })),
      verify: (_run, _p, groupCompiled) => verifyAndReworkLoop(run, runDir, projectRoot, groupCompiled, deps, snap).then((res) => ({ ok: res.green, results: res.results })),
    });
    stream.catch(() => {}); // R4 防崩（复核阻断项修）：故障通道在飞组收口期间提前报错时无人 await，标记 handled 防 unhandled rejection 崩进程（真 await 处 streamRes 仍按原样抛，收尾留痕不漏）
    let compiled;
    try {
      compiled = await compilePapers(run, runDir, projectRoot, businessEntries, rowsP, deps, snap, 3, () => mergeError, {
        onGroupCompiled: (pid, groupCompiled) => gates.get(pid)?.resolve(groupCompiled),
        onGroupFailed: (pid, cause) => gates.get(pid)?.reject(cause),
      });
    } catch (compileErr) {
      // 编制失败：拒掉全部未放行组闸、等消费侧落 not_ready 收摊后原样上抛——流水不空等、不漏派。
      for (const d of gates.values()) d.reject(compileErr);
      await stream.catch(() => {});
      throw compileErr;
    }
    await mergePromise;

    // ── 独立复核 + QA + 自动返工闭环（2026-10-24 提速节点 6）──
    // 按程序分组随编随验（复核与编制重叠，不再憋到批末）；本段 owner 阻断缺陷当场派修复
    // 并重验（≤3 轮，D08 预算），跨段缺陷无人能在本段代修——保持停线待返工归人。
    // 流水消费结果汇回（与 verifyAndReworkLoop 整批调用返回同构：{green, results}）；空批无组可验=无可返工，green 为真
    const streamRes = await stream; // 编制已全落定，此处只等复核消费者收完尾
    let v = { green: groupIds.length ? streamRes.ok : true, results: [...streamRes.results.values()].flatMap((r) => r.verify?.results ?? []) };
    // 10-30 裁定：三轮仍未过的问题不停线、不再自动返工，记入核查清单随 G4 交人工；其余未过才停线待返工
    let capped = cappedOf(runDir, compiled);
    const batchIds = new Set(businessEntries.map((e) => e.pkg.packageId));
    if (!v.green && hasUncapped(v.results, capped)) return await stopForRework(runDir, businessEntries, v);
    holdCapped(projectRoot, runDir, capped, batchIds);
    writeLimitationsList(projectRoot, runDir); // 提取层缺陷审计限制清单（分流裁定）：随 G4 披露
    // ── 双向齐套 → 可送审（E05 分层；任何成员失败不发布半套）──
    let promoted = promoteAll(runDir, v.results, businessEntries, capped);
    if (!promoted.ok) return promoted;


    // ── C09 整批 G4 前全量关系验收（§13-1/2/6，fail-closed）：编号链+清单底稿证据同步+修订一致，不过不送审 ──
    {
      const closure = validateDeliveryClosure(assembleClosureInput(runDir, projectRoot, businessEntries));
      if (!closure.ok) throw gateError(`G4 前全量关系验收 FAIL：${closure.errors.map((e) => `${e.code}${e.refs?.issueId ? `(${e.refs.issueId})` : ""}`).join("；")}`);
    }
    // ── C09 岗位触发消费点留痕（§13-7）：按程序责任角色登记产出在 S4 成套的消费点；解析不出角色的程序不虚构 ──
    try {
      const programsPath = join(projectRoot, "deliverables", "programs.json");
      const programsById = new Map();
      if (existsSync(programsPath)) for (const p of JSON.parse(readFileSync(programsPath, "utf-8")).programs ?? []) programsById.set(p.id, p);
      const postRecs = buildPostConsumptionRecords({ entries: businessEntries, programsById, point: "S4:成套编制+双复核", now: deps.now?.() });
      if (postRecs.length) appendFileSync(join(runDir, "post-consumption.jsonl"), postRecs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
    } catch { /* 留痕是观察面不挡业务闸；闭合校验需要台账时以本文件为数据源 */ }
    // ── G4 联合停点：整批一次（清单+底稿+复核意见同版同批，不逐个问题停）──
    // ── 交付 redesign 并归段（2026-12-03 用户审准）：AI 按管理方面并归（无需人裁）→ FD 问题底稿；
    // 人介入在出完审计发现＋问题底稿之后（G4：定性/缺陷级别/损失认定归人）。核查底稿＝上列逐 ISS 底稿。──
    let findings = await compileFindings(run, runDir, projectRoot, businessEntries, compiled, deps, snap);
    // ── A3：并归段独立复核＋QA（FD 新增内容复核——ISS 旧复核不替代它；ISS 原有双复核保留在上方）──
    // R7：FD 独立复核＋QA 统一验收函数——首次成稿与 G4 审改返工后都调用（同一完整验收链，不两套口径）。
    const reviewFindingsBatch = async () => {
      if (!businessEntries.length) return;
      const fdCoverage = [{
        object: "审计发现结构+FD问题底稿",
        structureFp: sha(readFileSync(join(projectRoot, FINDINGS_STRUCTURE_REL))),
        papers: findings.papers.map((p) => ({ fdId: p.fdId, file: p.file, fp: sha(readFileSync(join(projectRoot, p.file))) })),
        issues: businessEntries.map((e) => `${e.issueId}v${e.issue.issueRevision}`).sort(),
      }];
      const fdReview = await stageReview({
        run, runDir, deps, dispatchJob, stage: "S4", objectId: "s4:findings:batch", owner: "working-paper-writer", // R7：逻辑对象稳定号——历史版本缺陷经现行版本复验闭合
        verifyPrompt: [
          `你是 verifier。当前为 flow-v2 S4 并归段：审计发现结构+FD 问题底稿独立复核（ISS 级旧复核不替代本步——本步只验并归新增内容）。`,
          `复核对象：analysis/审计发现结构.json（并归结构）＋analysis/问题底稿/ 下逐 FD 底稿（当前保存件）。`,
          `检查范围：`,
          `1. 来源映射——每个 FD 的 sourceIssues 真实存在于在册问题集，结构覆盖本批获准问题集（不缺不多）；`,
          `2. FD 公式与引用——FD 底稿计算列公式可复核、引用单元格真实存在，金额与获准问题包同版一致（记录额，禁止跨发现相加）；`,
          `3. 叙述——并归叙述与冻结片段事实一致，不新增未经证实的事实。`,
          `验收对象版本：${JSON.stringify(fdCoverage)}`,
          `逐项核对并原样回显 coverage；缺对象/版本失配不能通过。回复最后一行 JSON：`,
          `{"checks":[{"checkId":"V-01","level":"P0","text":"…"}],"coverage":${JSON.stringify(fdCoverage)},"done":true}（无 fail 给 checks 空数组，仍须完整 coverage 和 done）`,
        ].join("\n"),
        qaPrompt: [
          `你是 qa-gatekeeper。当前为 flow-v2 S4 并归段：FD 问题底稿完整性机器检查。`,
          `检查：结构件在盘且逐 FD 底稿在盘非空、编号三处一致（FD 号=文件名=结构登记）、每 FD 溯源行「本发现由核查底稿 ISS-x…并归而来」在件、FD 号集合与结构一致（不重不缺）。`,
          `验收对象版本：${JSON.stringify(fdCoverage)}`,
          `须原样回显 coverage；不引用作者自检或 verifier 结论代验。`,
          `回复最后一行 JSON：{"fail_items":[{"id":1,"level":"P1","text":"…"}],"coverage":${JSON.stringify(fdCoverage)},"done":true}（无 fail 给 fail_items 空数组，仍须完整 coverage 和 done）`,
        ].join("\n"),
        coverage: fdCoverage,
      });
      if (!fdReview.green) {
        throw gateError(`并归段独立复核/QA 未通过（缺回执或阻断缺陷未决，不放行进 G4）：verifier=${fdReview.vValid.ok ? "有效" : fdReview.vValid.reason}｜qa=${fdReview.qValid.ok ? "有效" : fdReview.qValid.reason}｜阻断 ${fdReview.blocking.join("、") || "无"}——缺陷已登记 defect-registry（stage S4），修复后重跑同命令`);
      }
      // R7：复核通过后重核文件字节——G4 只用已复核版本；复核后字节有变即停线重验，不重捕新字节就视为已验。
      if (sha(readFileSync(join(projectRoot, FINDINGS_STRUCTURE_REL))) !== fdCoverage[0].structureFp)
        throw gateError("并归结构件复核后字节有变——现行版本未经复核，重跑同命令重验（不发布未验字节）");
      for (const p of fdCoverage[0].papers) {
        if (sha(readFileSync(join(projectRoot, p.file))) !== p.fp)
          throw gateError(`FD 问题底稿 ${p.fdId} 复核后字节有变——现行版本未经复核，重跑同命令重验（不发布未验字节）`);
      }
    };
    await reviewFindingsBatch();
    const batchPackages = compiled.map((c) => c.packageId);
    const g4Deliverables = [LIST_XLSX_REL, ...(heldForG4(runDir, capped, batchIds) ? [CHECKLIST_REL] : []), ...(existsSync(join(projectRoot, LIMITATIONS_REL)) ? [LIMITATIONS_REL] : []), ...compiled.map((c) => c.wpFile), ...findings.papers.map((p) => p.file)];
    // 问题清单台账 xlsx（analysis/问题清单.xlsx，mintId 流水与机读锚点，2026-11-03 裁定）：读已入册问题包的事实段，
    // 列序按《输出物格式契约》⑥节；人读交付件 deliverables/问题清单.xlsx 由 mergeRows 定稿后从候选 md 渲染（2026-11-25 裁定）。
    const issuesMap = ip.readPackages(runDir).issues;
    write问题清单(compiled.map((c) => {
      const fragment = issuesMap.get(c.issueId)?.fragment ?? {};
      // 五要素接线（2026-11-30 结论模型统一）：negativeImpact/consequenceEvidence/benchmark 早就随 S3 片段流转，
      // 原渲染器硬编码「待确认/待查」是最直接的断线——接上即愈。标准←benchmark，影响←negativeImpact＋后果证据，归因←cause。
      const bm = fragment.benchmark && typeof fragment.benchmark === "object" && !Array.isArray(fragment.benchmark) ? fragment.benchmark : null;
      const standard = bm
        ? [bm.source, bm.ref, bm.quote ? `「${bm.quote}」` : "", bm.basis].filter(Boolean).join(" ")
        : "【待确认】制度依据待补（素材包未附制度比对产出）";
      const gap = bm && Array.isArray(bm.claims) && bm.claims.length
        ? bm.claims.map((cl) => String(cl?.claim ?? cl ?? "")).filter(Boolean).join("；")
        : String(fragment.difference ?? "");
      const impact = [fragment.negativeImpact, fragment.consequenceEvidence ? `后果证据：${fragment.consequenceEvidence}` : ""].filter(Boolean).join("；") || "待查";
      const diffType = ["数据", "合理性", "违规违法"].includes(String(fragment.differenceType ?? "").trim())
        ? String(fragment.differenceType).trim()
        : fragment.conclusion === "finding" ? "合理性" : fragment.conclusion === "confirmed" ? "数据" : "";
      return {
      "问题编号(ISS-xxx)": c.issueId,
      "标题(事项+后果/金额)": fragment.subject ?? "",
      "事实(主体+动作+期间+金额,完整句)": fragment.facts ?? "",
      "标准(制度名称+条款号+条文原文摘录+版本/时效核对结论)": standard,
      "差距(约定/应然vs实际,差多少)": gap,
      "影响(后果;金额类列问题金额+损失/敞口)": impact,
      "原因(已查实则写;未查实标待查)": fragment.cause ?? "待查",
      "差异类型(数据/合理性/违规违法)": diffType,
      "来源核查单(CHA号)": fragment.checkId ?? "",
      "证据定位": (fragment.evidence ?? []).map((e) => (typeof e === "string" ? e : `${e.file ?? ""}${e.loc ? `（${e.loc}）` : ""}`)).filter(Boolean).join("；"),
      "登记时间": new Date().toISOString(), "登记方(agent/host)": "host",
      };
    }), { root: projectRoot });
    // 成套产出即同步控制台（事件驱动；失败只告警不停线——控制台是观察窗口，不是审计链一环）。
    // 经 deps 注入：测试不传即跳过（假项目产物不得进控制台）。
    if (deps.syncToConsole) {
      const syncR = await deps.syncToConsole(projectRoot, { what: "S4 成套（问题清单+底稿）" });
      if (!syncR.ok) console.warn(`[flow2-s4] 控制台同步未成功（不停线）：${syncR.reason}`);
    }
    // A2：G4 批准对象＝ISS 版本（batchTag 既有）＋发现结构指纹＋出厂件实际字节（清单 xlsx/核查底稿/FD 问题底稿）；
    // 审改再生后重捕——旧批准不命中新字节（E05/J11 同口径；C01 快照机制复用，不另造审批系统）。
    const g4InputsNow = () => ({
      packages: Object.fromEntries(batchPackages.map((pid) => { const p = ip.getPackage(runDir, pid); return [pid, p ? `v${p.issueRevision}/p${p.packageRevision}` : "?"]; })),
      findingsFp: existsSync(join(projectRoot, FINDINGS_STRUCTURE_REL)) ? sha(readFileSync(join(projectRoot, FINDINGS_STRUCTURE_REL))) : null,
    });
    let g4Snap = await captureArtifactSnapshot({ projectRoot, files: g4Deliverables, sourceRevision: batchTag(runDir, batchPackages), inputBindings: g4InputsNow() });
    const review = await deps.reviewDeliverable(run, {
      stage: "S4", g: "G4", label: "问题清单+核查底稿+问题底稿（G4 联合停点）",
      deliverables: g4Deliverables, maxRounds: 3,
      artifactSnapshot: () => g4Snap, currentInputBindings: g4InputsNow,
      matterTag: () => batchTag(runDir, batchPackages), // 函数现取：审改换批后旧确认即刻不命中（J11/E05）
      revise: async (feedback, n) => {
        // 人审改动 → 受控主记录换版（J11）：清单与底稿成套再生、重验，旧批准失效；只改被点项（D07）
        const mentioned = [...feedback.matchAll(/ISS-[A-Za-z0-9-]+/g)].map((m) => m[0]);
        const targets = businessEntries.filter((e) => !mentioned.length || mentioned.includes(e.issueId));
        if (isV3Run(runDir)) {
          // C03 v3：事实变更走受控修改链（proposal+可信授权+事件提交），不再 bumpIssueRevision 仅换版。
          // 提议来自 deps.issueChanges 或 --issue-changes <JSON文件>（宿主在停线期间装配：人工原意见→结构化提议→可信通道批准）。
          const offered = deps.issueChanges ?? issueChangesFromArgv ?? [];
          for (const e of targets) {
            const found = offered.filter((c) => c.issueId === e.issueId);
            if (!found.length) {
              throw Object.assign(new Error(`G4 审改 r${n}：${e.issueId} 缺受控修改提议（proposal）——v3 模式事实变更须先 proposeIssueChange 并经可信通道批准；如只是表达/版式意见，请在反馈中明确不改事实`), { code: "AUTHORIZATION_REQUIRED", waitingHuman: true });
            }
            for (const { proposal, authorizationRef } of found) {
              const ctx = createControlContext({ runDir, projectRoot, trustedCaller: caller });
              const r = applyIssueChange({ runDir, projectRoot, operationId: proposal.operationId ?? `s4-g4r${n}:${e.issueId}:${proposal.proposalHash?.slice(0, 12)}`, proposal, authorizationRef, controlContext: ctx });
              if (r.state === "waiting_human") throw Object.assign(new Error(`G4 审改 r${n}：${e.issueId} 提议未获可信授权（proposalHash=${r.proposalHash.slice(0, 16)}…：${r.reason}）——停线等人工，不构造 human 对象补授权`), { code: "AUTHORIZATION_REQUIRED", waitingHuman: true, proposalHash: r.proposalHash });
              // 刷新在册对象：后续 mergeRows/compilePapers 用新事实同版再生（素材活动目录已由 commit 后同步）
              const view = ip.readPackages(runDir);
              e.issue = view.issues.get(e.issueId);
              e.pkg = view.packages.get(e.pkg.packageId);
            }
          }
        } else {
          for (const e of targets) {
            const b = ip.bumpIssueRevision(runDir, e.issueId, { reason: `G4 审改 r${n}` });
            if (!b.ok) throw new Error(b.reason);
            e.issue = b.issue; e.pkg = b.pkg;
          }
        }
        // 清单覆盖写必须保留全批；未改问题沿用同版底稿，发布行仍重新对账绑定。
        const { rows: newRows } = await mergeRows(run, runDir, projectRoot, businessEntries, deps, snap, `g4r${n}`, arg(argv, "merge-force") ?? "");
        compiled = await compilePapers(run, runDir, projectRoot, businessEntries, newRows, deps, snap);
        const recompiled = compiled.filter((c) => targets.some((e) => e.issueId === c.issueId));
        // 局部 vs 扩大重验（E04）：本批缺陷全部影响可证明 → 只重验被点包；否则整批重验并留痕。批级未决项归不到单包，不能局部重验。
        const open = batchOpen(runDir, compiled.map((c) => c.packageId));
        const scoped = open.length > 0 && open.every((d) => d.impactProven === true && !isBatch(d.objectId));
        const scope = scoped ? recompiled : compiled;
        const rv = await verifyAndReworkLoop(run, runDir, projectRoot, scope, deps, snap, { expand: !scoped });
        capped = cappedOf(runDir, compiled);
        if (!rv.green && hasUncapped(rv.results, capped)) {
          await stopForRework(runDir, businessEntries, rv);
          throw Object.assign(new Error(`G4 审改 r${n} 后重验仍有 fail（${scoped ? "局部" : "扩大"}范围重验）——缺陷保持开放，停线待返工`), { code: "REWORK" });
        }
        holdCapped(projectRoot, runDir, capped, batchIds);
        writeLimitationsList(projectRoot, runDir);
        const at = g4Deliverables.indexOf(CHECKLIST_REL);
        const held = heldForG4(runDir, capped, batchIds);
        if (held && at < 0) g4Deliverables.splice(1, 0, CHECKLIST_REL);
        else if (!held && at >= 0) g4Deliverables.splice(at, 1);
        const limAt = g4Deliverables.indexOf(LIMITATIONS_REL);
        const hasLim = existsSync(join(projectRoot, LIMITATIONS_REL));
        if (hasLim && limAt < 0) g4Deliverables.splice(1, 0, LIMITATIONS_REL);
        else if (!hasLim && limAt >= 0) g4Deliverables.splice(limAt, 1);
        v = { ...v, results: v.results.map((r) => rv.results.find((x) => x.packageId === r.packageId) ?? r) };
        const pr = promoteAll(runDir, rv.results, businessEntries, capped);
        if (!pr.ok) throw Object.assign(new Error(`G4 审改 r${n} 后再送审被拦：${pr.reason ?? pr.results.map((r) => r.reason).filter(Boolean).join("；")}（联合停点不解锁）`), { code: "REWORK" });
        // 并归段随批再生：事实换版 → 结构重并归、FD 问题底稿重编（FD 号由程序重派），送审清单同步换件。
        findings = await compileFindings(run, runDir, projectRoot, businessEntries, compiled, deps, snap);
        await reviewFindingsBatch(); // R7：G4 返工重编 FD 后重新执行双复核＋字节重核（首次/返工同一验收链）
        for (let i = g4Deliverables.length - 1; i >= 0; i--) if (String(g4Deliverables[i]).startsWith(FD_PAPER_DIR)) g4Deliverables.splice(i, 1);
        g4Deliverables.push(...findings.papers.map((p) => p.file));
        g4Snap = await captureArtifactSnapshot({ projectRoot, files: g4Deliverables, sourceRevision: batchTag(runDir, batchPackages), inputBindings: g4InputsNow() }); // A2：审改再生后重捕快照
      },
    });
    const approvalHeld = !!review.approved && batchBlockers(runDir).length > 0;
    if (review.approved && !approvalHeld) {
      // G4 批准绑定到包当前 packageRevision（E05）：换版后 currentApproval 自动失效，报告侧只认它；批级未决时全批不批准
      for (const pid of batchPackages) {
        const p = ip.getPackage(runDir, pid);
        if (p && p.state === "可送审") ip.recordHumanApproval(runDir, pid, { d: review.decision ?? "?", approver: review.clearedBy ?? "human" });
      }
    }
    // 门禁后归档自动化：G4 批准即自动派 scribe 归档（幂等，不阻塞；approvalHeld 时也归档事实层）
    if (review?.approved) {
      await autoArchiveScribe(run, runDir, projectRoot, deps, { stage: "S4", decision: review.decision, submit: (spec) => dispatchJob(run, runDir, spec, deps, {}) });
    }
    return { ok: true, zero: false, packages: batchPackages, results: v.results, capped: capped.map((r) => r.issueId), review, ...(approvalHeld ? { approvalHeld: true } : {}) };
  } finally {
    await run.close?.();
  }
}

/** 即时复核 + 自动返工闭环（提速方案节点 6，2026-10-24）。
 *  6a 随编随验：compiled 按程序分组逐组 verifyBatch——复核与该组之后的编制重叠，
 *     批末不再整批等一轮（历史项目实证复核 3.6h 憋在 27h 编制之后）。
 *  6b 自动返工：阻断缺陷 owner ∈ {working-paper-writer, project-scribe}（本段可修）→
 *     当场 job-ledger 派修复任务并同步等结果，只记轨迹；整组双独立重验才销项（≤3 轮，D08 预算）；
 *     跨段 owner（分析/档案）本段无权代修——保持开放，由 stopForRework 归人（E01 任务照派）。
 *  返回聚合 { green, results }：results 为各组最终轮的逐包结果（promoteAll 直接消费）。 */
async function verifyAndReworkLoop(run, runDir, projectRoot, compiled, deps, snap, { maxRounds = 3, expand = false } = {}) {
  const AUTO_REWORK_OWNERS = new Set(["working-paper-writer", "project-scribe"]);
  const byProg = new Map();
  const issues = ip.readPackages(runDir).issues; // programId 在 issue 记录的冻结片段里（package 记录不带 fragment）
  for (const c of compiled) {
    const pid = issues.get(c.issueId)?.fragment?.programId ?? "_";
    if (!byProg.has(pid)) byProg.set(pid, []);
    byProg.get(pid).push(c);
  }
  const allResults = [];
  let allGreen = true;
  for (const [pid, group] of byProg) {
    // 已验收同版保存件随批保留；坏A包的重验不能反复扣好B包预算或重写其台账。
    let scope = expand ? group : group.filter((c) => !ip.assertPackageCompleteness(runDir, c.packageId).ok);
    // 本组未决组级事项只能由覆盖其登记全组的复核销项：所涉包都在本组且都还有预算时，已完整的同组包随组重验，否则永久停线。
    const owed = new Set(batchBlockers(runDir).filter((d) => d.objectId === `${BATCH}:${pid}` && d.scopePackages?.length &&
      d.scopePackages.every((id) => group.some((c) => c.packageId === id && dr.reviewBudget(runDir, id, c.issueRevision).used < maxRounds)))
      .flatMap((d) => d.scopePackages));
    if (owed.size) scope = group.filter((c) => scope.includes(c) || owed.has(c.packageId));
    const results = new Map(group.filter((c) => !scope.includes(c)).map((c) => [c.issueId, { issueId: c.issueId, packageId: c.packageId, state: null }]));
    if (!scope.length) { allResults.push(...results.values()); continue; }
    let finalV = null;
    const scopedOpen = () => dr.listOpen(runDir, { stage: "S4" }).filter((d) => scope.some((c) => d.objectId === `pkg:${c.packageId}`));
    let reattach = false;
    for (let round = 1; round <= maxRounds; round++) {
      const v = await verifyBatch(run, runDir, projectRoot, scope, deps, snap, { round, reattach });
      finalV = v;
      for (const result of v.results) results.set(result.issueId, result);
      if (v.green) {
        // 同版自动修复完成后把包从"需返工"拉回（初轮阻断时被打上的状态）——promoteAll 只推"非需返工"包
        for (const c of scope) {
          const pkg = ip.getPackage(runDir, c.packageId);
          if (pkg?.state !== "需返工") continue;
          const stillOpen = dr.listOpen(runDir, { stage: "S4" }).some((d) => d.blocking && d.objectId === `pkg:${c.packageId}`);
          if (!stillOpen) ip.promoteToReviewable(runDir, c.packageId);
        }
        break;
      }
      scope = scope.filter((c) => results.get(c.issueId)?.state === "需返工");
      const open = scopedOpen().filter((d) => d.blocking && d.layer !== LAYER_EXTRACTION && AUTO_REWORK_OWNERS.has(d.owner) &&
        scope.some((c) => d.objectId === `pkg:${c.packageId}` && dr.reviewBudget(runDir, c.packageId, c.issueRevision).used < maxRounds));
      if (v.adjudicationRequired || !open.length || round === maxRounds) break;
      const repairs = new Map();
      for (const d of open) {
        const key = `${d.objectId}|${d.owner}`;
        if (!repairs.has(key)) repairs.set(key, []);
        repairs.get(key).push(d);
      }
      // 返工并行化（复盘第七节第 1 条：串行 for → 并发池帽 3，与 compilePapers:317 并发纪律一致，给模型通道留余量）。
      // 各包返工彼此独立（不同文件/不同 owner，写手纪律禁碰他包件），台账写入为同步追加、逐包独立，并发安全；
      // 执行故障（FAILED）任一抛出即停本轮——在飞任务完成当前派发后不再领新，语义同串行中断。
      let failed = null, nextIdx = 0;
      const reworkJobs = [...repairs.values()].map((defects) => async () => {
        const d = defects[0], c = scope.find((c) => d.objectId === `pkg:${c.packageId}`);
        const input = defects.map((it) => `缺陷返工（${it.defectId}｜${it.checkId}）：${it.text}`).join("\n") +
          `\n当前包：${c.packageId}；清单行：${c.rowId}；底稿：${c.wpFile}\n只改本包被点项（D07），修复后落盘原文件。done只记返工轨迹，不代表验收。`;
        // gap①：rework jobId 改用稳定的每缺陷身份（缺陷 fail 轮 rounds＋工件版本 objectVersion＋返工输入），
        // 不再吃 verify attemptId（v.attemptId 随 verify 重派漂移→旧 rework 孤儿，与 S3 engineNote 同族）。
        // rounds 经 occurrenceHash 去重在 resume 回放时幂等不漂、每真实轮 +1；objectVersion 返工落定后刷新——
        // 同轮 resume→同 jobId 重挂，跨轮/工件变→新 jobId 真返工（保多轮返工语义，设计稿 §4.4 稳定标识）。
        const reworkKey = reworkJobKey(d, input);
        const jobId = `flow2-s4:rework:${d.defectId}:${reworkKey}`;
        const res = await dispatchJob(run, runDir, { jobId, agent: d.owner, action: "rework", input }, deps, { snapshot: snap(`rework-${sha(jobId).slice(0, 16)}`) });
        const text = res.reused ? readFileSync(res.snapshot, "utf-8") : res.text;
        for (const it of defects) dr.recordReworkTrace(runDir, it.defectId, { attemptId: res.jobId, note: parseJsonTail(text)?.done === true ? "作者done，待双独立重验" : "作者回执缺有效done，仍须重验" });
        // 返工改写的底稿重新装配全量明细；装配不过不在此停线，由下一轮机读复验登记缺陷再返工。
        // 机读闸与装配质量问题吞掉、交下一轮机读复验登记缺陷；执行故障（FAILED）必须抛出——环境坏了闷头续跑只会白烧返工轮。
        await acceptPaper(projectRoot, c.issueId, c.wpFile, clueOf(runDir, c.issueId)).catch((e) => { if (e.code === "FAILED") throw e; });
        // B8 装配指纹刷新（施工单 #20）：返工落定后把包台账 wpFp 与开放缺陷 objectVersion 刷到当前保存件——
        // 治换版后两岗按旧指纹判 coverage 失配白打回（复盘第 23 条）。PAPER/GATE 装配不过也刷：文件已被返工改写，
        // 台账必须照实跟到当前字节，下一轮机读复验才比对现实。
        try {
          const newFp = sha(readFileSync(join(projectRoot, c.wpFile)));
          ip.attachWorkingPaper(runDir, c.packageId, { wpId: c.wpId, file: c.wpFile, fp: newFp, issueRevision: c.issueRevision });
          dr.refreshObjectVersion(runDir, `pkg:${c.packageId}`, ip.readArtifactBinding(runDir, projectRoot, c.packageId).objectVersion);
        } catch { /* 台账刷新尽力而为：失败由下一轮机读复验照实拦，不因刷新动作本身停线 */ }
      });
      await Promise.all(Array.from({ length: Math.min(3, reworkJobs.length) }, async () => {
        while (!failed && nextIdx < reworkJobs.length) { const job = reworkJobs[nextIdx++]; try { await job(); } catch (e) { failed = e; } }
      }));
      if (failed) throw failed;
      dr.settleReviewAttempt(runDir, v.attemptId, "repaired");
      // 复盘第 24 条：返工轮中间态入账——每落定一轮写一条轮次账（jobs.jsonl op=rework-round，重放按非 job op 跳过），
      // 看门狗/人可查包级进度，长返工会话不再"活着但无痕迹"。
      appendFileSync(join(runDir, "jobs.jsonl"), JSON.stringify({ op: "rework-round", at: new Date(deps.now?.() ?? Date.now()).toISOString(), attemptId: v.attemptId, round, group: pid, packages: scope.map((c) => c.issueId), openDefects: dr.listOpen(runDir, { stage: "S4" }).filter((d) => scope.some((c) => d.objectId === `pkg:${c.packageId}`)).map((d) => d.defectId) }) + "\n", "utf-8");
      reattach = true; // 只有受控返工路径重挂当前保存件哈希，不创造业务修订。
    }
    allResults.push(...results.values());
    if (!finalV?.green) allGreen = false;
  }
  return { green: allGreen, results: allResults };
}

// 核查清单 md = S3/S4 共有人读台账（沟通件）：落 analysis/，deliverables/ 只出 Word/Excel（2026-11-25 裁定）
const CHECKLIST_REL = join("analysis", "核查清单.md");
const CAPPED_HEADING = "## S4 返工达上限待裁事项（随 G4 交人工裁定）";

// 审计限制清单（2026-12-02 分流裁定）：提取层缺陷的人读显形件——不返工，关键数影像定值核验＋待人工补证。
// 与核查清单同纪律：只替换本段（幂等），段前段后其他内容原样保留；md 落 analysis/（中间件不进 deliverables/）。
const LIMITATIONS_REL = join("analysis", "审计限制清单.md");
const LIMITATIONS_HEADING = "# 审计限制清单（提取层缺陷：不返工，关键数影像定值/待人工补证）";
function writeLimitationsList(projectRoot, runDir) {
  const defects = [...dr.readDefects(runDir).defects.values()].filter((d) => d.stage === "S4" && d.layer === LAYER_EXTRACTION);
  const file = join(projectRoot, LIMITATIONS_REL);
  const raw = existsSync(file) ? readFileSync(file, "utf-8") : "";
  const at = raw.startsWith(LIMITATIONS_HEADING) ? 0 : (raw.indexOf(`\n${LIMITATIONS_HEADING}`) + 1 || -1);
  if (!defects.length && at < 0) return;
  const head = at < 0 ? raw : raw.slice(0, at);
  const next = at < 0 ? -1 : raw.slice(at + LIMITATIONS_HEADING.length).search(/\n#/);
  const tail = next < 0 ? "" : raw.slice(at + LIMITATIONS_HEADING.length + next + 1);
  const cell = (s) => String(s ?? "").replace(/\r?\n/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
  const rows = defects.map((d) => {
    const issueId = d.objectId?.startsWith("pkg:") ? (ip.getPackage(runDir, d.objectId.slice(4))?.issueId ?? d.objectId.slice(4)) : "（全批）";
    const disp = d.status === "closed" ? "已关闭（双复核/人工裁定）"
      : d.imageVerified ? "关键数已影像定值核验——不阻断出报告，列审计限制披露"
      : "待人工补证/影像定值（不返工）";
    return `| ${cell(issueId)} | ${cell(d.defectId)} | ${cell(d.checkId)} | ${cell(d.text)} | ${cell(d.sourceRef ?? "—")} | ${cell(d.imageRef ?? "—")} | ${disp} |`;
  });
  const section = defects.length ? [
    LIMITATIONS_HEADING, "",
    "以下缺陷根子在源件解析/提取（OCR误读/提取失效/引擎底表未同步影像定值/源件杂字符），底稿返工治不了，按 2026-12-02 裁定不进返工循环：关键数字以原件影像定值核验，未核验的待人工补证；证实发现以影像定值为准照常出报告，本清单随 G4 交人工披露为审计限制。",
    "", "| 问题号 | 缺陷号 | 检查项 | 缺陷描述 | 源件指向 | 影像定值依据 | 处置 |", "| --- | --- | --- | --- | --- | --- | --- |", ...rows, "", "",
  ].join("\n") : "";
  const sep = !head || head.endsWith("\n\n") ? "" : head.endsWith("\n") ? "\n" : "\n\n";
  const body = defects.length ? head + sep + section + tail : (tail ? head + tail : head.replace(/(\r?\n)+$/, "") + (head.trim() ? "\n" : ""));
  const out = tail || defects.length ? body : body.replace(/(\r?\n)+$/, "\n");
  if (!out.trim()) { rmSync(file, { force: true }); return; }
  mkdirSync(join(projectRoot, "analysis"), { recursive: true });
  writeFileSync(file, out, "utf-8");
}

/** 本批未决缺陷：批级 + 本批各包；不混入别批历史缺陷。 */
function batchOpen(runDir, packageIds) {
  const ids = new Set(packageIds.map((pid) => `pkg:${pid}`));
  return dr.listOpen(runDir, { stage: "S4" }).filter((d) => isBatch(d.objectId) || ids.has(d.objectId));
}

/** 达上限待裁：当前修订三轮预算用尽仍需返工——不再自动返工、不开第四轮，随 G4 交人工（阻断项可能已被人工逐条关闭）。 */
function cappedOf(runDir, compiled) {
  return compiled.filter((c) => {
    if (ip.getPackage(runDir, c.packageId)?.state !== "需返工") return false;
    if (dr.reviewBudget(runDir, c.packageId, c.issueRevision).used >= 3) return true;
    // 分流（2026-12-02）：阻断项全为提取层（待人工补证/影像定值，不返工）→ 按 capped 同等语义随 G4 交人工，不烧复核轮。
    const open = dr.listOpen(runDir, { objectId: `pkg:${c.packageId}`, blocking: true });
    return open.length > 0 && open.every((d) => d.layer === LAYER_EXTRACTION);
  }).map((c) => ({ issueId: c.issueId, packageId: c.packageId, issueRevision: c.issueRevision, state: "需返工" }));
}

const hasUncapped = (results, capped) => results.some((r) => r.state === "需返工" && !capped.some((c) => c.packageId === r.packageId));

/** 核查清单待裁段：只替换本段（幂等），段前段后的其他核查内容原样保留。 */
function writeCappedChecklist(projectRoot, runDir, capped, batchIds) {
  const file = join(projectRoot, CHECKLIST_REL);
  const raw = existsSync(file) ? readFileSync(file, "utf-8") : "";
  const bom = raw.startsWith("\uFEFF") ? "\uFEFF" : "";
  const prior = raw.slice(bom.length);
  const eol = prior.includes("\r\n") ? "\r\n" : "\n";
  const at = prior.startsWith(CAPPED_HEADING) ? 0 : (prior.indexOf(`\n${CAPPED_HEADING}`) + 1 || -1);
  const held = heldForG4(runDir, capped, batchIds);
  // 分流提示：待裁项里含提取层缺陷时，明示其处置是影像定值/人工补证而非换版重编（2026-12-02 裁定）。
  const extractionHeld = dr.listOpen(runDir, { stage: "S4", blocking: true }).some((d) => d.layer === LAYER_EXTRACTION && (isBatch(d.objectId) || capped.some((c) => d.objectId === `pkg:${c.packageId}`)));
  if (!held && at < 0) return;
  const head = at < 0 ? prior : prior.slice(0, at);
  const next = at < 0 ? -1 : prior.slice(at + CAPPED_HEADING.length).search(/\n#/);
  const tail = next < 0 ? "" : prior.slice(at + CAPPED_HEADING.length + next + 1);
  const cell = (s) => String(s ?? "").replace(/\r?\n/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
  const rows = capped.flatMap((c) => {
    const used = dr.reviewBudget(runDir, c.packageId, c.issueRevision).used;
    const open = dr.listOpen(runDir, { objectId: `pkg:${c.packageId}`, blocking: true });
    return open.length
      ? open.map((d) => `| ${cell(c.issueId)} | ${cell(d.defectId)} | ${cell(d.checkId)} | ${cell(d.text)} | ${used} |`)
      : [`| ${cell(c.issueId)} | （阻断项已人工关闭） | — | 本版三轮复核未通过，需在 反馈/S4.md 指示换版重编重验后才能送审 | ${used} |`];
  });
  if (held) for (const d of batchBlockers(runDir)) {
    rows.push(`| （全批） | ${cell(d.defectId)} | ${cell(d.checkId)} | ${cell(d.text)} | — |`);
  }
  const section = held ? [
    CAPPED_HEADING, "",
    capped.length
      ? "以下问题经三轮复核仍未通过，按约定不再自动返工，随本批 G4 一并交人工裁定；未处理的问题不随本批批准送审，列有（全批）事项时全批均不批准。处理方式：在 反馈/S4.md 写明问题号和意见，该问题按新版本重新编制、重新复核。"
      : "以下（全批）事项程序无法自动销项（旧版运行遗留、归不到具体程序组，或登记时涉及的问题已不在本批），随本批 G4 一并交人工裁定；未关闭前全批均不批准。处理方式：人工确认后关闭该缺陷，重跑同命令。",
    ...(extractionHeld ? ["", "其中提取层缺陷（OCR误读/提取失效/引擎底表未同步影像/源件杂字符，详见 analysis/审计限制清单.md）不返工：关键数字以原件影像定值核验，其余待人工补证；补证核验或人工关闭后重跑同命令，不按换版重编处置。"] : []),
    "", "| 问题号 | 缺陷号 | 检查项 | 整改要求原文 | 复核未通过轮次 |", "| --- | --- | --- | --- | --- |", ...rows, "", "",
  ].join(eol) : "";
  const sep = !head || head.endsWith(eol + eol) ? "" : head.endsWith(eol) ? eol : eol + eol;
  const body = held ? head + sep + section + tail : (tail ? head + tail : head.replace(/(\r?\n)+$/, "") + (head.trim() ? eol : ""));
  const out = tail || !held ? body : body.replace(/(\r?\n)+$/, eol);
  if (!out.trim()) { rmSync(file, { force: true }); return; }
  mkdirSync(join(projectRoot, "analysis"), { recursive: true });
  writeFileSync(file, bom + out, "utf-8");
}

/** 达上限交人工：本批批级阻断项一并转待裁（无人可在本段代修，也不另计轮次），再写核查清单待裁段。 */
function holdCapped(projectRoot, runDir, capped, batchIds) {
  if (heldForG4(runDir, capped, batchIds)) for (const id of new Set(batchBlockers(runDir).map((d) => d.objectId))) dr.markAwaitingHuman(runDir, id, "随达上限问题交 G4 人工裁定");
  writeCappedChecklist(projectRoot, runDir, capped, batchIds);
}

async function stopForRework(runDir, entries, v) {
  const open = batchOpen(runDir, entries.map((e) => e.pkg.packageId));
  // 停线待返工：缺陷关闭（返工+新版本重验）后重跑同命令续跑——达上限的随 G4 交人工裁定（10-30 裁定）
  return { ok: false, awaitingRework: true, results: v.results, crossJobs: v.crossJobs, openDefects: open.map((d) => `${d.defectId}(${d.status})`), review: null };
}

function promoteAll(runDir, results, entries, capped = []) {
  const openIds = () => batchOpen(runDir, entries.map((e) => e.pkg.packageId)).map((d) => d.defectId);
  // 批级阻断兜底：全局（无 issueId）缺陷未决时不送审——依赖未过，下游不宣布质量通过（E01/F01）
  const blockers = batchBlockers(runDir), batchIds = new Set(entries.map((e) => e.pkg.packageId));
  const blk = blockers.length ? { ok: false, reason: `批级阻断缺陷未决：${blockers.map((d) => `${d.defectId}（${d.checkId}@${d.objectId}，${d.status}）`).join("；")}` } : { ok: true };
  // 批级未决随达上限问题交 G4（10-30 裁定）：不停线，但本批任何包都不推进可送审；程序销不了的批级项同样只能交人工
  if (!blk.ok && (capped.length || blockers.every((d) => isOrphan(d, batchIds)))) return { ok: true, results, batchHeld: true };
  const out = [];
  for (const r of results) {
    if (r.state === "需返工") { out.push(r); continue; }
    const cur = ip.getPackage(runDir, r.packageId);
    if (cur?.state === "人工已审改") { out.push({ ...r, state: "人工已审改" }); continue; } // 重跑幂等：当前修订已批准，不往回拉
    const chk = ip.promoteToReviewable(runDir, r.packageId);
    if (!chk.ok) return { ok: false, awaitingRework: true, results: [...out, { ...r, state: ip.getPackage(runDir, r.packageId)?.state, reason: chk.reason }], openDefects: openIds(), review: null };
    out.push({ ...r, state: chk.pkg.state });
  }
  if (!blk.ok) return { ok: false, awaitingRework: true, results: out, openDefects: openIds(), reason: blk.reason, review: null };
  return { ok: true, results: out };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runFlow2S4(process.argv.slice(2)).then((r) => {
    // 每个终态出口前重生成底稿索引（索引只载身份与新鲜度，失败只告警不停线）
    try {
      const pr = resolve(arg(process.argv.slice(2), "project-root") ?? ".");
      const tag = (arg(process.argv.slice(2), "run-dir") ?? "run").split(/[\\/]/).pop();
      const idx = buildPaperIndex(pr, { runTag: tag });
      console.log(idx.ok ? `[索引] 底稿索引已随停线重生成：analysis/底稿/底稿索引_${tag}.md（${idx.papers} 件）` : `[索引] 重生成跳过：${idx.reason}`);
    } catch (e) { console.warn(`[索引] 重生成失败（不停线）：${String(e?.message ?? e).slice(0, 140)}`); }
    if (r.capped?.length) console.log(`三轮复核仍未通过、随 G4 交人工裁定：${r.capped.join("、")}（明细见 ${CHECKLIST_REL}）`);
    if (r.approvalHeld) console.log(`G4 已确认，但全批事项仍未决，本批批准暂不生效（明细见 ${CHECKLIST_REL}）`);
    if (r.review?.awaitingClearance) { console.log("停线等人工确认（exit 0）：人工通道确认后重跑同命令续跑"); process.exit(0); }
    if (r.review?.awaiting) { console.log("停线等反馈（exit 0）：写入 反馈/S4.md 后重跑同命令续跑"); process.exit(0); }
    if (r.awaitingRework) { console.log(`停线待返工（exit 0）：未决缺陷 ${(r.openDefects ?? []).join("、")} 关闭后重跑同命令续跑`); process.exit(0); }
    console.log(JSON.stringify({ ok: r.ok, zero: r.zero, packages: r.packages, results: r.results, g4: r.review?.decision ?? null, clearedBy: r.review?.clearedBy ?? null }, null, 1));
  }).catch((e) => {
    console.error(`[flow2-s4] 停线：${e.message}`);
    process.exit(e.code === "REJECTED" ? 3 : 2);
  });
}
