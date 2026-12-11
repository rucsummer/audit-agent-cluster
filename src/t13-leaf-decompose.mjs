// T13 叶子写手动态拆合（feat/t13-leaf-decompose，2026-12-09 真实项目 P15 实案＋用户裁定"agent 拿到可自拆执行、合起来回复"）：
// 超密程序（执行单元 ≥DENSE_UNIT_THRESHOLD）单遍成文会同时干"想全内容"与"压进字数预算"两件打架的事
// （P15 两轮 1890→1948 不降反升）。借鉴 Anthropic orchestrator-workers（lead 只拆合不写、worker 带明确子题+
// 输出格式+落盘路径、等 ALL 完成再综合）与 Magentic-One（卡住换策略而非原样重试）：map 逐单元分头起草（实质优先、
// 片段限长防跑飞）→ barrier → reduce 单写手纯压缩合并（只删不增）→ 出口契约与机读闸一字不改。
// 边界：拆的是执行过程不是程序编号——P15 还是 P15，证据绑定/G1 批准链/对齐闸不动。
// 形态：纯函数＋可注入 dispatchJob 的池 runner（selftest 假 host 零模型驱动）；不 import flow2-s2（防循环），
// 纪律文本/角色规则/规则目录由调用方注入。
import { join } from "node:path";
import { readFileSync } from "node:fs"; // reduce 片段正文 runner 读盘 inline（write-only 岗无 read）
import { createHash } from "node:crypto";
import { assembleWriterBrief, stopLines, inlineRulesFor } from "./writer-brief.mjs";
import { COMPLETION_CRITERIA_LINES } from "./completion-contract.mjs";
import { runPool } from "./scheduler.mjs";

export const DENSE_UNIT_THRESHOLD = 4; // P15=4 单元实案；低于此单遍成文收敛良好（历史项目基线 median≈1000 字）
export const LEAF_FRAGMENT_MAX_CHARS = 1500; // 片段预算：实质优先但防单片段跑飞（约一节预算的 5/6）
export const LEAF_MAP_CONCURRENCY = 4; // 与投影段共享槽甜点同口径（429 防护）

export const isDenseProgram = (units) => (Array.isArray(units) ? units.length : 0) >= DENSE_UNIT_THRESHOLD;

/** 程序级分流：超密程序走 map-reduce 叶子管线，其余保持原批量单遍（不改已验证路径）。 */
export function partitionDensePrograms(programs, unitsOf, threshold = DENSE_UNIT_THRESHOLD) {
  const densePrograms = [], normalPrograms = [];
  for (const p of Array.isArray(programs) ? programs : []) {
    ((Array.isArray(unitsOf(p.id)) ? unitsOf(p.id).length : 0) >= threshold ? densePrograms : normalPrograms).push(p);
  }
  return { densePrograms, normalPrograms };
}

export const leafDraftAbs = (runDir, pid, unitId) => join(runDir, "中间稿", "附表-T13-drafts", String(pid), `${String(unitId)}.md`);

const sha8 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 8);
const factsLine = (facts) => `被审计单位：${facts?.被审计单位 ?? "未记载"}；审计范围：${facts?.审计范围 ?? "未记载"}；审计期间：${facts?.审计期间 ?? "未记载"}。`;

/** map 派单：一个单元一个写手，只写本单元关注点的草稿片段（实质优先，片段限长）。
 *  借鉴 lead_agent 委派规矩：子题具体＋输出格式固定＋落盘路径唯一，写手不碰最终节文件。 */
export function t13LeafMapPrompt({ facts, item, unit, runDir, discipline = [], roleRule = "", rulesDir }) {
  const p = item.program;
  const outAbs = leafDraftAbs(runDir, p.id, unit.unitId);
  const rules = inlineRulesFor({ rulesDir, texts: [JSON.stringify(p), JSON.stringify(unit), ...discipline] });
  return assembleWriterBrief({
    objective: `为程序 ${p.id}《${p.事项名称}》的执行单元 ${unit.unitId} 写一份草稿片段（md）——只覆盖本单元关注点对各要素的贡献，实质写全优先，不管最终节字数（压缩归下游合并写手）。不写最终节文件、不写其他单元片段。`,
    facts: factsLine(facts),
    inputs: [
      `程序骨架（节头与要素口径基准）：${JSON.stringify(p)}`,
      `本单元（唯一子题）：${JSON.stringify(unit, null, 1)}`,
      `证据切片（合并来源候选原文，核查思路/抽样/证据深度从这里取）：${JSON.stringify((item.sources ?? []).map((s) => ({ 域: s.域, 事项名称: s.事项名称, 候选: s.candidate })), null, 1)}`,
    ],
    rules: rules.lines,
    gateCriteria: [
      ...discipline,
      `片段受理闸：首行逐字＝「## ${unit.unitId} 草稿」；正文按要素行组织（- 风险依据：／- 核查思路：／- 验收口径：／- 所需数据：／- 资料指针：／- 抽样原则：／- 预期证据：，本单元无贡献的要素不写）；片段 ≤${LEAF_FRAGMENT_MAX_CHARS} 字符；数字带分母；不预填结果数值。`,
      ...COMPLETION_CRITERIA_LINES,
    ],
    ownedPaths: [`草稿片段：${outAbs}`, `写入方式：write 覆盖写；只许写这一个文件。`],
    outputSpec: [
      `实质优先：本单元关注点的制度条款线索（制度名+条款号+关键短语）、核查方向、合格契约、数据与证据指向写全写准；修饰从句与铺陈留给下游压缩，但事实与限定语不得省略。`,
      `验收口径只写结构/覆盖契约（什么算查清楚），不预填结果数值；基准出自约定/制度来源并写条款号。${roleRule}`,
    ],
    acceptance: [
      `回执最后一行 JSON：{"segment":"flow2-s2-t13-leaf-map","pid":"${p.id}","unitId":"${unit.unitId}","done":true}`,
    ],
    stop: stopLines("write（写草稿片段，唯一写通道）＋ contact_supervisor（受阻移交）"),
  });
}

/** reduce 派单：单写手纯压缩合并成最终节——只删不增，出口契约与单遍写手完全一致。
 *  片段正文由 runner 读盘后 inline 注入（2026-12-11 r9 实案：section-writer 是 write-only 岗无 read，
 *  令其"逐一 read 草稿"=派单与工具面冲突，40 个 reduce 全诚实受阻；lossless brief 纪律＝输入全 inline）。 */
export function t13LeafReducePrompt({ facts, item, runDir, maxChars, maxLines, discipline = [], roleRule = "", rulesDir, fragments = [] }) {
  const p = item.program;
  const outAbs = join(runDir, "中间稿", "附表-T13", `${p.id}.md`);
  const drafts = (item.units ?? []).map((u) => leafDraftAbs(runDir, p.id, u.unitId));
  const rules = inlineRulesFor({ rulesDir, texts: [JSON.stringify(p), ...discipline] });
  return assembleWriterBrief({
    objective: `把程序 ${p.id}《${p.事项名称}》的 ${drafts.length} 份单元草稿片段压缩合并为一个附表 T13 节（md）——你是合并写手不是研究写手：只删减、归并、改写措辞，禁止新增片段之外的实质内容；片段间矛盾并排保留要点并标注待核，不擅自裁决。`,
    facts: factsLine(facts),
    inputs: [
      `本批程序清单：${p.id}`,
      `程序骨架（节头逐字基准）：${JSON.stringify(p)}`,
      `草稿片段（正文已 inline 如下，本岗无 read 工具也不需要读盘；出处路径仅作溯源）：`,
      ...fragments.map((f) => `【片段 ${f.unitId}（出处 ${f.abs}）】\n${f.text}`),
    ],
    rules: rules.lines,
    gateCriteria: [
      ...discipline,
      `T13 受理闸（与单遍写手同判据）：首行节头逐字＝「### ${p.id} ${p.事项名称}」；含「核查思路」与「验收口径」两要素；正文目标 ≤${maxChars - 100} 字符（硬上限 ${maxChars}，留余量防贴线）、非空行 ≤${maxLines} 行。`,
      `逐要素字数预算：风险依据 ≤150 字（制度名+条款号+关键短语，禁照抄条款全文与数字铺陈）、目标 ≤80 字、核查思路 ≤450 字、验收口径 ≤350 字、其余要素各 ≤80 字一行；超预算先删修饰从句与重复表述，编号辨析/误认风险/三方核验等实质关注点保留要点短语。`,
      ...COMPLETION_CRITERIA_LINES,
    ],
    ownedPaths: [`最终节文件：${outAbs}`, `写入方式：write 覆盖写；只许写这一个文件，不改草稿片段。`],
    outputSpec: [
      `节内要素：风险权重／风险依据／目标／核查思路／验收口径／所需数据（业务名）／资料指针／抽样原则／预期证据／责任角色，每项一行（或一张小 pipe 表）。${roleRule}`,
      `核查思路＝粗 guidance（方向与关注点，不写死操作步骤）；验收口径＝合格契约（结构/覆盖要求，不预填结果数值）；资料指针＝导航非指令；抽样原则写全量/抽样口径与理由；预期证据带方向性深度要求。`,
      `压缩纪律：同一事实多片段重复的归并为一条；限定语（"其中 N 人系回流"类）与分母必须保留；片段独有事实不得整条丢弃——删的是铺陈不是实质。`,
    ],
    acceptance: [
      `回执最后一行 JSON：{"segment":"flow2-s2-t13-leaf-reduce","pid":"${p.id}","fragments":${drafts.length},"done":true}`,
    ],
    stop: stopLines("write（写最终节，唯一写通道；片段正文已 inline，无需读盘）＋ contact_supervisor（受阻移交）"),
  });
}

/** 叶子管线 runner：map 扇出（并发 capped）→ barrier（等 ALL，借鉴 lead 规矩）→ reduce 逐程序并行。
 *  返回伪批条目（pids/absList/input/jobId/gate），并入 t13Jobs 后复用既有受理闸＋定向回修环——
 *  reduce 的 jobId 已 done，批池派发到它走同号同参复用零模型；回修不收敛时既有环换策略重派（Magentic 语义）。
 *  dispatchJob/slots 注入（flow2-s2 闭包或 selftest 假 host）。 */
export async function runT13LeafPool({ run, runDir, denseItems, facts, deps, slots, dispatchJob, gateOf, maxChars, maxLines, discipline = [], roleRule = "", rulesDir }) {
  const items = Array.isArray(denseItems) ? denseItems : [];
  if (!items.length) return [];
  const mapJobs = items.flatMap((item) => (item.units ?? []).map((unit) => {
    const input = t13LeafMapPrompt({ facts, item, unit, runDir, discipline, roleRule, rulesDir });
    return {
      item, unit, input,
      jobId: `flow2-s2:t13:leaf:${item.program.id}:map:${unit.unitId}:${sha8(input)}`,
      abs: leafDraftAbs(runDir, item.program.id, unit.unitId),
    };
  }));
  const mapPool = await runPool(mapJobs.map((j) => ({ id: j.jobId, agent: "section-writer", job: j })), {
    concurrency: LEAF_MAP_CONCURRENCY, perAgentCap: LEAF_MAP_CONCURRENCY,
    worker: async ({ job }) => {
      try {
        await slots.run(() => dispatchJob(run, runDir, { jobId: job.jobId, agent: "section-writer", action: null, input: job.input, outputClaim: job.abs }, deps));
        return { status: "done", jobId: job.jobId };
      } catch (e) { return { status: "failed", jobId: job.jobId, reason: e.message }; }
    },
  });
  const mapFailed = mapPool.results.filter((x) => x.status !== "done");
  if (mapFailed.length) throw Object.assign(new Error(`T13 叶子 map 失败（${mapFailed.map((x) => `${x.jobId}：${x.reason}`).join("；")}）——片段不齐不合并`), { code: "GATE" });
  const entries = [];
  const reducePool = await runPool(items.map((item) => ({ id: item.program.id, agent: "section-writer", job: item })), {
    concurrency: LEAF_MAP_CONCURRENCY, perAgentCap: LEAF_MAP_CONCURRENCY,
    worker: async ({ job: item }) => {
      const abs = join(runDir, "中间稿", "附表-T13", `${item.program.id}.md`);
      try {
        // 片段正文 runner 读盘 inline 注入（write-only 岗无 read；r9 实案 40 reduce 受阻根因）
        const fragments = (item.units ?? []).map((u) => {
          const dAbs = leafDraftAbs(runDir, item.program.id, u.unitId);
          return { unitId: u.unitId, abs: dAbs, text: readFileSync(dAbs, "utf-8") };
        });
        const input = t13LeafReducePrompt({ facts, item, runDir, maxChars, maxLines, discipline, roleRule, rulesDir, fragments });
        const jobId = `flow2-s2:t13:leaf:${item.program.id}:reduce:${sha8(input)}`;
        const r = await slots.run(() => dispatchJob(run, runDir, { jobId, agent: "section-writer", action: null, input, outputClaim: abs }, deps));
        entries.push({ pid: String(item.program.id), jobId, input, abs, gate: () => gateOf(item.program, abs), reused: r.reused });
        return { status: "done", pid: item.program.id };
      } catch (e) { return { status: "failed", pid: item.program.id, reason: e.message }; }
    },
  });
  const reduceFailed = reducePool.results.filter((x) => x.status !== "done");
  if (reduceFailed.length) throw Object.assign(new Error(`T13 叶子 reduce 失败（${reduceFailed.map((x) => `${x.pid}：${x.reason}`).join("；")}）——整件不拼接不送审`), { code: "GATE" });
  return entries;
}
