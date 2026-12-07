// GraphRAG 测试夹具：通用虚构中文语料（零项目词）＋确定性假模型（fetchImpl 注入，零网络）。
// 为什么：抽取/图/查询/增量全链路测试不烧真实 token；假抽取按文本内容驱动（正则识别公司/人员/金额），
// 对任意夹具语料成立——通用性测试换域名换实体照跑。
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export const FIXTURE_ENTITIES = {
  companies: ["示例软件股份公司", "示例软股份公司", "示例软件股份公司滨海分公司", "示例招标数据有限公司"],
  persons: ["张三", "李四", "王五", "张三一差（一字差变体）"], // 张三一差（一字差变体）＝OCR 一字差（模型档/人工档，不自动并）
  amounts: ["28,000元/月", "12,000元", "15500元"],
};

/** 造夹具语料：extracted/l1_text 下两域＋根台账；含 OCR 变体/表格/垃圾窗/spans/结构 sidecar */
export function makeFixtureCorpus(root) {
  const l1 = join(root, "extracted", "l1_text");
  rmSync(join(root, "extracted"), { recursive: true, force: true });
  mkdirSync(join(l1, "结算单"), { recursive: true });
  mkdirSync(join(l1, "劳动合同"), { recursive: true });
  mkdirSync(join(root, "extracted", "structure", "结算单"), { recursive: true });
  mkdirSync(join(root, "extracted", "l2_struct", "结算单"), { recursive: true });

  const settle1 = [
    "示例招标数据有限公司采购结算单", "合同编号：EX-DEMO-20240615-01", "结算期间：2024年6月1日至2024年6月30日",
    "供应商名称：示例软件股份公司",
    "| 序号 | 服务人员姓名 | 服务时间（月） | 月单价 | 结算金额 |",
    "| --- | --- | --- | --- | --- |",
    "| 1 | 张三 | 0.5 | 28,000元/月 | 14000元 |",
    "| 2 | 李四 | 1 | 15500元 | 15500元 |",
    "| 3 | 王五 | 1 | 12,000元 | 12,000元 |",
    "甲方（盖章）：示例招标数据有限公司", "乙方（签字）：示例软件股份公司",
  ].join("\n");
  const settle2 = [
    "## 2024年7月", "示例软股份公司服务结算表（OCR 异写件）",
    "| 序号 | 服务人员姓名 | 服务天数 | 结算金额 |",
    "| --- | --- | --- | --- |",
    "| 1 | 张三 | 21 | 28,000元/月 |",
    "| 2 | 张三一差（一字差变体） | 21 | 15500元 |",
    "示例软件股份公司滨海分公司 复核",
  ].join("\n");
  const labor1 = "劳动合同书\n甲方：示例软件股份公司\n乙方：张三 身份证号：11010119900101004X\n合同期限：2021年1月6日至2024年1月5日\n月工资：伍仟元/月（5000元/月）\n岗位：项目经理\n甲方（盖章） 乙方（签字）\n".repeat(3);
  const labor2 = "劳动合同续签书\n甲方：示例软件股份公司滨海分公司\n乙方：李四\n续签期限：2023年8月9日至2026年8月8日\n原劳动合同内容不变。\n";
  const ledger = "## 2024年6月\n| 序号 | 服务人员姓名 | 应出勤天数 | 服务天数 |\n| --- | --- | --- | --- |\n| 1 | 张三 | 21 | 10.5 |\n| 2 | 李四 | 21 | 21 |\n| 3 | 王五 | 21 | 21 |\n## 2024年7月\n| 序号 | 服务人员姓名 | 应出勤天数 | 服务天数 |\n| --- | --- | --- | --- |\n| 1 | 张三 | 23 | 23 |\n";

  writeFileSync(join(l1, "结算单", "结算单A.pdf.md"), settle1, "utf-8");
  writeFileSync(join(l1, "结算单", "结算单B.pdf.md"), settle2, "utf-8");
  writeFileSync(join(l1, "劳动合同", "合同甲.pdf.md"), labor1, "utf-8");
  writeFileSync(join(l1, "劳动合同", "合同乙.pdf.md"), labor2, "utf-8");
  writeFileSync(join(l1, "台账.xlsx.md"), ledger, "utf-8");

  // 结构 sidecar（结算单A：两个 level-1 节）
  writeFileSync(join(root, "extracted", "structure", "结算单", "结算单A.pdf.json"), JSON.stringify({
    schema: "structure-index/v1", nodes: [
      { id: "h001", text: "表头", level: 1, char_start: 0, char_end: settle1.indexOf("| 序号"), confidence: 0.8 },
      { id: "h002", text: "结算表", level: 1, char_start: settle1.indexOf("| 序号"), char_end: settle1.length, confidence: 0.8 },
    ], toc: null,
  }), "utf-8");
  // spans sidecar（结算单B：垃圾段低分——窗级质量闸夹具）
  const spans = [];
  for (const line of settle2.split("\n")) {
    if (!line.trim()) continue;
    const junk = line.includes("张三一差（一字差变体）");
    spans.push({ page: 1, bbox: [0, 0, 100, 10], text: line.replace(/\|/g, "").trim().slice(0, 40), score: junk ? 0.59 : 0.98, type: "table_cell" });
  }
  writeFileSync(join(root, "extracted", "l2_struct", "结算单", "结算单B.pdf.spans.json"), JSON.stringify({ parser_version: "fixture", backend: "fixture", spans }), "utf-8");
  return { settle1, settle2, labor1, labor2, ledger };
}

/** 确定性假抽取：从窗文本正则识别公司/人员/金额/日期，产实体＋关系（官方分隔符格式） */
export function fakeExtractOutput(winText) {
  const recs = [];
  const found = new Set();
  const push = (name, type, desc) => {
    if (found.has(name + type)) return;
    found.add(name + type);
    recs.push(`("entity"<|>${name}<|>${type}<|>${desc})`);
  };
  const companies = winText.match(/[\u4e00-\u9fff（）()]{2,}?(?:股份公司|分公司|有限公司)/g) ?? [];
  for (const c of companies) push(c, "组织机构", `${c}，出现在结算/合同文本`);
  for (const p of FIXTURE_ENTITIES.persons) if (winText.includes(p)) push(p, "人员", `${p}，服务人员/乙方`);
  const amounts = winText.match(/\d[\d,]*元(?:\/月)?/g) ?? [];
  for (const a of amounts) push(a, "金额", `金额 ${a}`);
  const dates = winText.match(/\d{4}年\d{1,2}月(?:\d{1,2}日)?/g) ?? [];
  for (const d of dates) push(d, "日期/期间", `期间 ${d}`);
  if (winText.includes("甲方")) push("甲方", "组织机构", "合同甲方角色词");
  const persons = FIXTURE_ENTITIES.persons.filter((p) => winText.includes(p));
  for (const p of persons) {
    for (const c of companies.slice(0, 2)) recs.push(`("relationship"<|>${p}<|>${c}<|>${p} 与 ${c} 存在服务/劳动关系<|>8)`);
    for (const a of amounts.slice(0, 2)) recs.push(`("relationship"<|>${p}<|>${a}<|>${p} 结算金额 ${a}<|>7)`);
  }
  return recs.join("\n##\n") + "\n<|COMPLETE|>";
}

/**
 * 假 fetchImpl：按 prompt 内容路由（抽取/摘要/社区/简报/裁决/问答），usage 计数。
 * opts.answerHandler 可覆写问答回执（拒答闸测试用）。
 */
export function makeFakeFetch(opts = {}) {
  const state = { calls: [], byStage: {} };
  const reply = (content, stage) => {
    state.calls.push({ stage, chars: content.length });
    state.byStage[stage] = (state.byStage[stage] ?? 0) + 1;
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 800, completion_tokens: 200, total_tokens: 1000 } }),
      text: async () => content,
    };
  };
  const unitIdsIn = (s) => [...new Set(String(s).match(/tu-[0-9a-f]{20}/g) ?? [])];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    const prompt = body.messages.map((m) => m.content).join("\n");
    const lastMsg = body.messages.at(-1).content;
    // gleaning 续抽/LOOP 按最后一条消息路由（transcript 里仍含抽取模板，不能按全文匹配）
    if (lastMsg.includes("上次抽取遗漏")) return reply(`("entity"<|>补充单据<|>单据/文件<|>gleaning 补充的附件引用)\n<|COMPLETE|>`, "continue");
    if (lastMsg.includes("似乎仍有一些实体")) return reply("N", "loop");
    if (lastMsg.includes("-目标-") && lastMsg.includes("entity_name")) {
      const winText = lastMsg.split("Text:").at(-1).split("######################")[0];
      if (opts.truncateFirst && !state._truncated) {
        state._truncated = true;
        state.calls.push({ stage: "extract_truncated", chars: 100 });
        state.byStage.extract_truncated = (state.byStage.extract_truncated ?? 0) + 1;
        return { ok: true, json: async () => ({ choices: [{ message: { content: fakeExtractOutput(winText).slice(0, 100) }, finish_reason: "length" }], usage: { prompt_tokens: 800, completion_tokens: 8192, total_tokens: 8992 } }), text: async () => "" };
      }
      return reply(fakeExtractOutput(winText), "extract");
    }
    if (prompt.includes("描述整理员")) {
      const idxs = [...prompt.matchAll(/【(\d+)】/g)].map((m) => Number(m[1]));
      return reply(JSON.stringify({ items: idxs.map((i) => ({ i, description: `合并描述${i}（数值照抄）` })) }), "desc_summary");
    }
    if (prompt.includes("社区报告员")) {
      const units = unitIdsIn(prompt);
      return reply(JSON.stringify({ title: "测试社区主题", summary: "社区概述（数值照抄原文）", findings: [{ text: "关键事实一", unit_ids: units.slice(0, 1) }, { text: "关键事实二", unit_ids: units.slice(1, 2) }, { text: "越界引用事实", unit_ids: ["tu-ffffffffffffffffffff"] }] }), "community_report");
    }
    if (prompt.includes("背景简报员") && prompt.includes("资料路径：")) {
      const units = unitIdsIn(prompt);
      return reply(JSON.stringify({ what: "测试资料导航摘要", period: "2024年6月", parties: ["示例软件股份公司"], contents: "表格与条款", notable: "无", refs: [{ topic: "结算表", unit_ids: units.slice(0, 2) }] }), "brief_map");
    }
    if (prompt.includes("背景简报员")) {
      const items = JSON.parse(prompt.slice(prompt.indexOf("[\n")));
      const docs = items.flatMap((x) => x.rel_path ? [x.rel_path] : [...(x.doc_paths ?? []), ...(x.themes ?? []).flatMap((t) => t.doc_paths ?? [])]);
      const units = items.flatMap((x) => [...(x.unit_ids ?? []), ...(x.refs ?? []).flatMap((r) => r.unit_ids ?? []), ...(x.themes ?? []).flatMap((t) => t.unit_ids ?? [])]);
      return reply(JSON.stringify({ overview: "合成概览", themes: [{ theme: "主题一", detail: "说明", doc_paths: docs.slice(0, 3), unit_ids: units.slice(0, 3) }, { theme: "越界主题", detail: "引用越界测试", doc_paths: ["不存在的路径"], unit_ids: ["tu-ffffffffffffffffffff"] }], gaps: [] }), "brief_reduce");
    }
    if (prompt.includes("实体归一化裁决员")) {
      const idxs = [...prompt.matchAll(/^(\d+)\./gm)].map((m) => Number(m[1]));
      // 默认保守全 N；opts.adjudicateSame 指定哪些序号判 Y
      return reply(JSON.stringify({ verdicts: idxs.map((i) => ({ i, same: (opts.adjudicateSame ?? []).includes(i) ? "Y" : "N", reason: "测试裁决" })) }), "normalize");
    }
    if (prompt.includes("审计资料问答员")) {
      if (opts.answerHandler) return reply(opts.answerHandler(prompt), "local_answer");
      const units = unitIdsIn(prompt);
      return reply(JSON.stringify({ insufficient: false, answer: "张三结算金额为 14000元。", evidence: [{ unit_id: units[0] ?? "", quote: "14000元" }] }), "local_answer");
    }
    return reply("{}", "unknown");
  };
  return { fetchImpl, state };
}

export const fakeConnection = { baseUrl: "http://fake.invalid/v1", apiKey: "fake-key-not-real", models: [] };