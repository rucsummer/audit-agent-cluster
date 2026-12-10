// S3 执行 agent 通用自主化专项（第七波，2026-11-27 用户裁定「执行审计程序的 agent 更自主更通用」）：
//   ① 自主规划核查路径：程序＝目标＋验收契约＋方向，agent 自主设计怎么查/取什么料/用什么方法；
//   ② 质疑基准本身：基准（口径/来源/分母/期间/范围）也是核查对象，不默认基准正确；
//   ③ 通用方法论驱动：纲领八条同源原则入派发词，明文「据本项目审计类型与方法论自主判断，不套固定核查模板」；
//   ④ 自主判断：证据充分性/结论档建议/JIT 补检索与重读存疑处由 agent 自主决定；
//   ⑤ 边界保留：验收契约机检查齐＋verifier 独立复核＋定性归人（G4）＋主体限定＋证据为本＋蒸馏回传，机闸不放松；
//   ⑥ 通用性自检：派发词（程序级/单元级/退件注记）不得出现类型特定核查断言与项目实案参数。
// 运行：node --test tests/s3-exec-autonomy-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExecSpec, buildUnitSpec, runFlow2S3, validateCheck } from "../scripts/flow2-s3.mjs";
import { acquire } from "../src/control.mjs";
import * as reg from "../src/materials-registry.mjs";
import { whenXlsxIdle } from "../src/deliverables.mjs";

const program = { id: "P01", 事项名称: "结算与合同核对", 程序步骤: ["取结算全量与合同基准勾稽"], 数据需求: "结算单、合同", 责任角色: "audit-scientist", 预期证据: "核对明细", 风险依据: "M-001", 前置依赖: [] };
const prompt = () => buildExecSpec(program, []).input;
const unitPrompt = () => buildUnitSpec({ unitId: "P01-U1", programId: "P01", 单元内容: "x", 输入素材: "y", 验收口径: "z" }, program, []).input;

// 类型特定核查断言/项目实案参数黑名单（IT 外包专业匹配、22 天折算、M-01 金额、采购评标链、OS-07 数值优先级、历史项目表行数）。
// 「折算分母」作为通用验收契约字段不在黑名单——契约保留，取值参数归规则层/KB。
const TYPE_SPECIFIC = /IT外包|IT 专业|IT 岗位|音乐学|机械自动化|专业与岗位|半月|请假|投标简历|评标链|零进场|22\s*天|150,000|160,000|21\.75|自然日\s*30|社保|OS-07|台账 12 张月表|150 行|488 行/;

// ── ① 自主规划核查路径 ──
test("execPrompt：程序＝目标＋验收契约＋方向，agent 自主设计核查路径（不写死操作步骤）", () => {
  const p = prompt();
  assert.ok(p.includes("【自主审计师定位】"), "自主定位节在");
  assert.ok(p.includes("目标＋验收契约＋风险方向，不是操作脚本"), "程序给目标不给脚本");
  assert.ok(p.includes("由你自主设计核查路径"), "核查路径自主设计");
  assert.ok(p.includes("程序步骤仅是方向性 guidance，可增删调整"), "步骤仅方向可调整");
  assert.ok(p.includes("你设计的核查路径与理由写进 process/trail"), "自主路径须留痕可复核");
});

test("execPrompt：据本项目审计类型与方法论自主判断，不套固定核查模板（类型知识自取）", () => {
  const p = prompt();
  assert.ok(p.includes("据本项目审计类型与方法论自主判断，不套固定核查模板"), "明文通用自主纪律");
  assert.ok(p.includes("analysis/s2-domain-plan.json 的 auditType"), "审计类型指向 S2 研判产物（指针不复制）");
  assert.ok(p.includes("未判类型的据项目背景自判"), "无研判产物不卡死");
  assert.ok(p.includes("类型知识从规则层／行业知识库与 kb_search 检索获取"), "类型参数来源＝规则层/KB");
  assert.ok(p.includes("本提示词不预设类型特定核查步骤"), "不预设类型步骤");
});

// ── ② 质疑基准本身 ──
test("execPrompt：质疑基准本身——基准也是核查对象，不默认基准正确", () => {
  const p = prompt();
  assert.ok(p.includes("质疑基准本身"), "质疑基准原则在");
  assert.ok(p.includes("比对基准（口径／来源／分母／期间／范围）本身也是核查对象"), "基准各维度可质疑");
  assert.ok(p.includes("不默认基准正确"), "不默认基准正确");
  assert.ok(p.includes("基准口径选错，公式重算零错误照样得出错的答案"), "重算对≠基准对的教训通用表述");
});

// ── ③ 通用方法论（纲领八条同源），程序级与单元级同源 ──
test("execPrompt：通用审计方法论原则齐备（风险导向/职业怀疑/实质重于形式/主体归因/证据为本/重要性/知止）", () => {
  const p = prompt();
  assert.ok(p.includes("【通用审计方法论（跨类型恒定原则"), "方法论节在");
  for (const k of ["风险导向", "职业怀疑与证据独立", "实质重于形式", "主体归因", "证据为本（先证据后结论）", "重要性权衡与充分覆盖", "知止"]) {
    assert.ok(p.includes(k), `缺原则 ${k}`);
  }
  assert.ok(p.includes("同源循环"), "证据独立含同源循环警示");
  assert.ok(p.includes("零命中留痕也是结论"), "反向证据留痕");
});

test("buildUnitSpec：单元级派发词继承自主定位/方法论/自主判断/边界（slice(2) 同源）", () => {
  const up = unitPrompt();
  for (const k of ["【自主审计师定位】", "【通用审计方法论", "【自主判断】", "自主≠无约束", "质疑基准本身", "不套固定核查模板"]) {
    assert.ok(up.includes(k), `单元派单缺 ${k}`);
  }
});

// ── ④ 自主判断 ──
test("execPrompt：证据充分性自主判＋结论档＝风险定性建议（最终定性归人）＋JIT/重读自主决定", () => {
  const p = prompt();
  assert.ok(p.includes("证据充分性由你判"), "充分性自主判断");
  assert.ok(p.includes("够且成套齐全才 confirmed/finding，有线索未坐实 suspect，证据不足 insufficient，查无异常 refuted"), "四档据证据自判");
  assert.ok(p.includes("结论档是你据证据给出的风险定性建议"), "结论档＝定性建议");
  assert.ok(p.includes("最终定性／定级／损失认定归人（G4）"), "最终定性归人");
  assert.ok(p.includes("何时 JIT 补检索、何时重读存疑原件、要不要扩大核查范围，由你自主决定并在 trail 留痕"), "JIT/重读/扩围自主且留痕");
});

// ── ⑤ 边界保留：自主≠无约束，机闸不放松 ──
test("execPrompt：边界保留——验收契约机检＋verifier 独立复核＋定性归人＋主体限定＋证据为本＋蒸馏回传", () => {
  const p = prompt();
  assert.ok(p.includes("自主≠无约束（边界保留）"), "边界节在");
  assert.ok(p.includes("验收契约机检查齐") && p.includes("fail-closed"), "验收契约机检保留");
  assert.ok(p.includes("自主在核查路径与判断，不在省证据省成套"), "自主不减免成套");
  assert.ok(p.includes("verifier 独立复核") && p.includes("从源数据独立重算（不锚定你的脚本）"), "独立复核保留");
  assert.ok(p.includes("主体限定、证据为本、蒸馏回传纪律照常生效"), "底线纪律保留");
  // 验收契约字段说明仍在（去类型化不减契约）：benchmark 四件＋折算分母＋claims、主体/后果字段
  for (const k of ["benchmark 四件", "denominator", "claims", "subjectEntity", "negativeImpact", "consequenceEvidence", "detailTables"]) {
    assert.ok(p.includes(k), `契约字段说明缺 ${k}`);
  }
});

test("机闸不放松：confirmed 缺主体/后果/成套仍 fail-closed 拒（自主化只改派发词不改闸）", () => {
  const bare = { checkId: "P01-C1", conclusion: "confirmed", facts: "事实", evidence: [{ file: "a.md" }] };
  assert.equal(validateCheck("P01", bare).ok, false, "缺 trail/detailTables/主体/后果仍拒");
  const third = { ...bare, subjectEntity: "第三方（供应商）", trail: [{ read: "r", conclusion: "c" }], detailTables: [{ table: "t", rows: 1, columns: ["c"] }], negativeImpact: "多计", consequenceEvidence: "结算单证实" };
  const r = validateCheck("P01", third);
  assert.equal(r.ok, false, "第三方主体仍拒");
  assert.match(r.reason, /第三方/);
});

// ── ⑥ 通用性自检：派发词无类型特定核查断言 ──
test("通用性自检：程序级/单元级派发词零类型特定断言（IT 外包/22 天折算/M-01 金额/评标链/OS-07 数值）", () => {
  for (const [name, p] of [["程序级", prompt()], ["单元级", unitPrompt()]]) {
    const hit = p.match(TYPE_SPECIFIC);
    assert.equal(hit, null, `${name}派发词出现类型特定内容：${hit?.[0]}`);
  }
});

// ── ⑦ 退件更正注记通用化（假 host 端到端：机读闸退件→自动更正重派，注记无类型参数） ──
test("runFlow2S3：机读闸退件注记通用化——约定优先措辞在，OS-07 数值优先级/实案金额不在", async () => {
  const t = mkdtempSync(join(tmpdir(), "s3-autonomy-e2e-"));
  const root = join(t, "proj");
  const runDir = join(t, "run");
  try {
    mkdirSync(join(root, "project_profile"), { recursive: true });
    mkdirSync(runDir, { recursive: true });
    assert.ok(acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root }).ok);
    reg.demand(root, { name: "采购结算单", status: "已到位" });
    const item = reg.list(root).find((i) => i.name === "采购结算单");
    reg.markRead(root, item.itemId, { receipt: {} });
    reg.markAnalyzed(root, item.itemId, { summary: "定位摘要：结算全量。", receipt: {} });
    mkdirSync(join(root, "deliverables"), { recursive: true });
    writeFileSync(join(root, "deliverables/programs.json"), JSON.stringify({ programs: [program] }), "utf-8");
    const calls = [];
    const deps = {
      openRun: async (rd, opts = {}) => ({
        ctx: {}, cwd: opts.cwd, runDir: rd, control: undefined,
        root: { id: "fake-root", commit: async (fn) => { const tx = { doc: async () => ({ receipts: [] }) }; await fn(tx); } },
        close: async () => {},
      }),
      abandonRequest: async () => "none", // A1 必需能力桩（假收尸）
      answerText: async (r, s) => s.answer ?? "",
      execProgram: async (run, spec) => {
        calls.push(spec);
        // 首轮缺 facts 的 confirmed → 机读闸退件 → 自动更正重派；次轮 refuted 成套留痕
        const answer = calls.length === 1
          ? JSON.stringify({ segment: "flow2-s3", programId: "P01", checks: [{ checkId: "P01-C1", subject: "s", conclusion: "confirmed" }], done: true })
          : JSON.stringify({ segment: "flow2-s3", programId: "P01", checks: [{ checkId: "P01-C1", subject: "结算与合同一致性", conclusion: "refuted", process: "全量勾稽", logic: "一致无异常", basis: "结算单/合同", exclusion: "全量逐条勾稽一致，差异为零", searchScope: "结算单全量" }], done: true });
        return { ok: true, retries: 0, settled: { status: "done", conversationId: "conv-x", answer } };
      },
      findLiveProgramTask: async () => undefined,
      now: () => Date.now(),
    };
    const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
    assert.ok(r.ok && r.refuted === 1);
    assert.equal(calls.length, 2, "退件后自动更正重派一次");
    const retry = calls[1].input;
    assert.ok(retry.includes("机读闸退件更正"), "更正注记随重派");
    assert.ok(retry.includes("约定优先") && retry.includes("具体优先级按退件语与项目规则层口径"), "折算口径指向约定与规则层（通用措辞）");
    const hit = retry.match(TYPE_SPECIFIC);
    assert.equal(hit, null, `退件注记出现类型特定内容：${hit?.[0]}`);
    assert.ok(calls[0].input.includes("【自主审计师定位】") && calls[0].input.includes("质疑基准本身"), "自主纪律随真实派发");
    await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx"));
    await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx"));
  } finally { rmSync(t, { recursive: true, force: true }); }
});