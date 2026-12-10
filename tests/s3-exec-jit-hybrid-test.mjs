// 执行阶段 JIT hybrid 专项（终版方案 §3，2026-11-27 第四波）：
//   ① hybrid 启动资料包＋轻量指针：execPrompt 按程序相关性分「启动包（路径/hash/定位摘要）＋其余轻量指针」，不塞全文；
//   ② 自主 JIT 补检索＋自主检索知识：读定位摘要判相关→用解析好的 l1/l2 不重 parse；kb_search 检索制度知识；
//      证据深度（第三波标注）指导读多深；
//   ③ 解析复用 vs 程序独立：「已解析」≠「程序完成」，一份资料多程序共用各自独立；
//   ④ 子 agent 蒸馏回传：回执＝千级 token 蒸馏小结，原始检索留子上下文；
//   ⑤ service 接线：analyzed 附 materialPointer（每 run 一次），派发词带真实解析件路径＋内容指纹。
// 运行：node --test tests/s3-exec-jit-hybrid-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
// 制度检索分支需 AUDIT_POLICY_KB_DIR 已配置（未配置时提示词如实降级）；discipline-gates 模块级读取，须在 flow2-s3 加载前设置
process.env.AUDIT_POLICY_KB_DIR ??= join(tmpdir(), "audit-agent-cluster-test-policy-kb");
const { buildExecSpec, buildUnitSpec, materialPointer, startupRelevant, runFlow2S3 } = await import("../scripts/flow2-s3.mjs");
import { acquire } from "../src/control.mjs";
import * as reg from "../src/materials-registry.mjs";
import { whenXlsxIdle } from "../src/deliverables.mjs";

const program = { id: "P01", 事项名称: "结算单与合同核对", 程序步骤: ["取结算单全量与合同基准勾稽"], 数据需求: "结算单、合同", 责任角色: "audit-scientist", 预期证据: "核对明细", 风险依据: "M-001", 证据深度: "深：追溯到原始凭证/全量重算", 前置依赖: [] };
const relItem = { itemId: "M-002", name: "采购结算单6份（含采购订单）", summary: "定位摘要：结算单全量。", pointer: { files: [{ rel: "extracted/jiesuan/l1_text/结算单.pdf.md", hash: "abc123def456" }], more: 0 } };
const otherItem = { itemId: "M-009", name: "供应商名录", summary: "无关摘要头。", pointer: { files: [{ rel: "extracted/ziliao/l1_text/名录.pdf.md", hash: "fedcba654321" }], more: 0 } };

// ── ① hybrid 启动包＋轻量指针 ──
test("execPrompt：hybrid 两段结构——相关件入启动包（路径/hash/摘要），无关件降轻量指针区（摘要头）", () => {
  const p = buildExecSpec(program, [relItem, otherItem]).input;
  assert.ok(p.includes("【hybrid 启动资料包＋轻量指针】"), "hybrid 标题在");
  assert.ok(p.includes("不塞全文"), "指针不塞全文纪律");
  const startupSeg = p.slice(p.indexOf("启动资料包（"), p.indexOf("其余已解析资料"));
  const restSeg = p.slice(p.indexOf("其余已解析资料"), p.indexOf("同 checkId"));
  assert.ok(startupSeg.includes("M-002") && startupSeg.includes("extracted/jiesuan/l1_text/结算单.pdf.md") && startupSeg.includes("hash abc123def456"), "相关件带解析件路径＋hash 入启动包");
  assert.ok(!startupSeg.includes("M-009"), "无关件不在启动包");
  assert.ok(restSeg.includes("M-009") && restSeg.includes("摘要头") && restSeg.includes("extracted/ziliao/l1_text/名录.pdf.md"), "无关件留轻量指针区（JIT 可达，不是剔除）");
  assert.ok(p.includes("预判只是起点不是边界"), "相关性预判不封边界");
});

test("execPrompt：摘要截断——启动包 250 字、轻量指针区 80 字摘要头（全文在主清单，不进派发词）", () => {
  const long = { ...relItem, summary: "甲".repeat(400) };
  const longOther = { ...otherItem, summary: "乙".repeat(400) };
  const p = buildExecSpec(program, [long, longOther]).input;
  assert.ok(p.includes("甲".repeat(250)) && !p.includes("甲".repeat(251)), "启动包摘要封顶 250");
  assert.ok(p.includes("乙".repeat(80)) && !p.includes("乙".repeat(81)), "指针区摘要头封顶 80");
});

test("execPrompt：无指针/空 analyzed 不崩——指针未登记给主清单定位指引，空清单渲染（无）", () => {
  const bare = { itemId: "M-003", name: "采购结算单", summary: "s" };
  const p = buildExecSpec(program, [bare]).input;
  assert.ok(p.includes("解析件指针未登记") && p.includes("资料清单/主清单.json"), "缺指针给定位指引不编路径");
  const empty = buildExecSpec(program, []).input;
  assert.ok(empty.includes("（无预判相关件") && empty.includes("其余已解析资料"), "空清单结构稳定");
});

test("startupRelevant：itemId 显式引用／挂链本程序／规范资料键命中任一即入启动包；单元内容/输入素材并入判据", () => {
  assert.ok(startupRelevant(program, relItem), "规范键「结算单」现于程序文本（剥采购前缀/数量后缀）");
  assert.ok(startupRelevant({ id: "P02", 数据需求: "" }, { itemId: "M-007", name: "无关件", links: { programs: ["P02"] } }), "挂链命中");
  assert.ok(startupRelevant({ id: "P03", 风险依据: "M-008" }, { itemId: "M-008", name: "无关件" }), "itemId 显式引用命中");
  assert.ok(!startupRelevant(program, otherItem), "无关件不命中");
  assert.ok(startupRelevant({ id: "P04", 数据需求: "" }, otherItem, "核对供应商名录"), "单元 extraText 并入相关性");
  const unit = { unitId: "P04-U1", programId: "P04", 单元内容: "名录核对", 输入素材: "供应商名录" };
  const up = buildUnitSpec(unit, { id: "P04", 事项名称: "名录核对", 责任角色: "business-analyst" }, [otherItem]).input;
  const seg = up.slice(up.indexOf("启动资料包（"), up.indexOf("其余已解析资料"));
  assert.ok(seg.includes("M-009"), "单元输入素材点名的资料入单元启动包");
});

// ── ②③④ 纪律措辞（程序级与单元级同源） ──
test("execPrompt：JIT 补检索＋kb_search 自主检索知识＋证据深度指导＋解析复用≠程序完成＋蒸馏回传", () => {
  const p = buildExecSpec(program, [relItem]).input;
  assert.ok(p.includes("自主 JIT 补检索（终版方案 §3）"), "JIT 纪律明文");
  assert.ok(p.includes("读主清单（资料清单/主清单.json）定位摘要判相关"), "定位摘要判相关路径");
  assert.ok(p.includes("l1_text/l2_struct") && p.includes("不重 OCR、不重 parse"), "用解析复用层不重解析");
  assert.ok(p.includes("仅解析文本缺失时才 JIT 重读原件核对"), "原件重读只限解析缺失处"); // Layer2（2026-12-04）：外部交叉验证提取错改走 durable 重提通道，不再临时重读
  assert.ok(p.includes("blockedOnExtraction 残余重提通道（durable 修复）"), "提取残余缺陷走重提闭环不临时重读");
  assert.ok(p.includes("kb_search.py") && p.includes("检索对应制度知识"), "自主检索制度知识");
  assert.ok(p.includes("命中与零命中都留痕"), "反向证据留痕");
  assert.ok(p.includes("证据深度指导") && p.includes("按其方向性要求决定读多深"), "第三波证据深度承接");
  assert.ok(p.includes("解析复用≠程序完成") && p.includes("各自程序独立执行、各自给结论"), "已解析≠程序完成");
  assert.ok(p.includes("不得因资料已分析而跳过核查") && p.includes("不得照抄其他程序的结论"), "一料多程序各自独立");
  assert.ok(p.includes("蒸馏回传") && p.includes("千级 token 内"), "蒸馏预算");
  assert.ok(p.includes("原始检索过程、大段原文摘录、中间脚本输出留在你的会话上下文"), "原始检索留子上下文防 lead 膨胀");
  assert.ok(p.includes("evidence/trail 给指针不贴全文"), "回执指针化");
  // 单元级复用同一纪律（slice(2) 同源）
  const up = buildUnitSpec({ unitId: "P01-U1", programId: "P01", 单元内容: "x", 验收口径: "y" }, program, [relItem]).input;
  for (const key of ["自主 JIT 补检索", "kb_search.py", "证据深度指导", "解析复用≠程序完成", "蒸馏回传"]) {
    assert.ok(up.includes(key), `单元派单缺 ${key}`);
  }
});

// ── materialPointer 纯函数 ──
test("materialPointer：回执 files 优先→真实内容指纹；名称即路径兜底；缺文件 hash 如实标 null；封顶 6＋余量", () => {
  const t = mkdtempSync(join(tmpdir(), "s3-jit-ptr-"));
  try {
    const rel = "extracted/jiesuan/l1_text/结算单.pdf.md";
    mkdirSync(join(t, "extracted/jiesuan/l1_text"), { recursive: true });
    writeFileSync(join(t, rel), "解析文本内容", "utf-8");
    const want = createHash("sha256").update(Buffer.from("解析文本内容", "utf-8")).digest("hex").slice(0, 12);
    const viaReceipt = materialPointer(t, { itemId: "M-1", name: "采购结算单", receipts: { analyzed: [{ files: [{ rel }] }] } });
    assert.deepEqual(viaReceipt, { files: [{ rel, hash: want }], more: 0 });
    const viaName = materialPointer(t, { itemId: "M-2", name: rel.replace(/\//g, "\\") });
    assert.deepEqual(viaName.files, [{ rel, hash: want }], "名称即路径（反斜杠归一）兜底");
    const missing = materialPointer(t, { itemId: "M-3", name: "语义名", receipts: { analyzed: [{ files: [{ rel: "extracted/不存在.md" }] }] } });
    assert.deepEqual(missing.files, [{ rel: "extracted/不存在.md", hash: null }], "缺文件不编 hash");
    const many = materialPointer(t, { itemId: "M-4", name: "多件", receipts: { analyzed: [{ files: Array.from({ length: 8 }, (_, i) => ({ rel: `extracted/f${i}.md` })) }] } });
    assert.equal(many.files.length, 6);
    assert.equal(many.more, 2, "封顶 6＋余量计数（派发词预算）");
    assert.deepEqual(materialPointer(t, { itemId: "M-5", name: "纯语义名" }), { files: [], more: 0 }, "无路径线索给空指针（渲染层给定位指引）");
  } finally { rmSync(t, { recursive: true, force: true }); }
});

// ── ⑤ service 接线（假 host 零模型）：派发词带真实解析件指针 ──
test("runFlow2S3：analyzed 附指针进派发词（真实路径＋hash），启动包含相关件", async () => {
  const t = mkdtempSync(join(tmpdir(), "s3-jit-e2e-"));
  const root = join(t, "proj");
  const runDir = join(t, "run");
  try {
    mkdirSync(join(root, "project_profile"), { recursive: true });
    mkdirSync(runDir, { recursive: true });
    const acq = acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root });
    assert.ok(acq.ok);
    const rel = "extracted/jiesuan/l1_text/结算单.pdf.md";
    mkdirSync(join(root, "extracted/jiesuan/l1_text"), { recursive: true });
    writeFileSync(join(root, rel), "结算单解析文本：2023 年 6 月。", "utf-8");
    const want = createHash("sha256").update(Buffer.from("结算单解析文本：2023 年 6 月。", "utf-8")).digest("hex").slice(0, 12);
    reg.demand(root, { name: "采购结算单", status: "已到位" });
    const item = reg.list(root).find((i) => i.name === "采购结算单");
    reg.markRead(root, item.itemId, { receipt: {} });
    reg.markAnalyzed(root, item.itemId, { summary: "定位摘要：2023 年 6 月结算单全量。", receipt: { files: [{ rel }] } });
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
        return { ok: true, retries: 0, settled: { status: "done", conversationId: "conv-x", answer: JSON.stringify({ segment: "flow2-s3", programId: "P01", checks: [{ checkId: "P01-C1", subject: "结算单与合同一致性", conclusion: "refuted", process: "全量勾稽", logic: "一致无异常", basis: "结算单/合同", exclusion: "全量 6 份逐条勾稽一致，差异为零", searchScope: "2023 年度结算单全量 6 份" }], done: true }) } };
      },
      findLiveProgramTask: async () => undefined,
      now: () => Date.now(),
    };
    const r = await runFlow2S3(["--project-root", root, "--run-dir", runDir, "--caller", "pi-main"], deps);
    assert.ok(r.ok && r.refuted === 1);
    const exec = calls.find((c) => c.jobId.startsWith("flow2-s3:exec:"));
    assert.ok(exec, "执行程序已派发");
    assert.ok(exec.input.includes(rel) && exec.input.includes(`hash ${want}`), "派发词带真实解析件路径＋内容指纹");
    const seg = exec.input.slice(exec.input.indexOf("启动资料包（"), exec.input.indexOf("其余已解析资料"));
    assert.ok(seg.includes(item.itemId), "相关件（规范键命中程序文本）入启动包");
    assert.ok(exec.input.includes("自主 JIT 补检索") && exec.input.includes("蒸馏回传"), "JIT/蒸馏纪律随派发");
    await whenXlsxIdle(join(root, "analysis", "疑点清单.xlsx"));
    await whenXlsxIdle(join(root, "analysis", "核查清单.xlsx"));
  } finally { rmSync(t, { recursive: true, force: true }); }
});