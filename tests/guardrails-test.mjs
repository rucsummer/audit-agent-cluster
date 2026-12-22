// 护栏扩展单元测试（2026-11-13）：四个钩子各自行为。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGuardrails } from "../src/guardrails.mjs";

const api = (convId = "c1") => ({ conversationId: convId });
const conv = "c1";

test("beforeTool：合法重读不拦；副作用同参第 4 次阻断，换参数不拦", () => {
  const gr = makeGuardrails({ runDir: mkdtempSync(join(tmpdir(), "gr-")) });
  const beforeTool = gr.guardrails.hooks[0].handlers.beforeTool;
  for (const name of ["read", "xlsx_read", "search_files", "read_parsed", "ae_query"]) {
    const readCall = { name, arguments: { sample: "synthetic" } };
    for (let i = 0; i < 5; i++) assert.equal(beforeTool(readCall, api(conv)), undefined, `${name} 允许复核重读`);
  }
  const call = { name: "write", arguments: { path: "analysis/结果.md", text: "同一内容" } };
  assert.equal(beforeTool(call, api(conv)), undefined);
  assert.equal(beforeTool(call, api(conv)), undefined);
  assert.equal(beforeTool(call, api(conv)), undefined);
  const blocked = beforeTool(call, api(conv));
  assert.ok(blocked?.block?.includes("空转"), "副作用动作第 4 次应判定空转阻断");
  assert.equal(beforeTool({ name: "write", arguments: { path: "analysis/结果.md", text: "不同内容" } }, api(conv)), undefined, "换参数不拦");
  assert.equal(beforeTool(call, api("c2")), undefined, "别的会话独立计数");
  const unknown = { name: "custom_tool", arguments: {} };
  for (let i = 0; i < 3; i++) assert.equal(beforeTool(unknown, api(conv)), undefined);
  assert.ok(beforeTool(unknown, api(conv))?.block?.includes("空转"), "未知工具按可能有副作用处理");
});

test("afterTool：超阈值落盘留路径+头部，小件原样放行", () => {
  const runDir = mkdtempSync(join(tmpdir(), "gr-"));
  const gr = makeGuardrails({ runDir, offloadThreshold: 100 });
  const afterTool = gr.guardrails.hooks[0].handlers.afterTool;
  const big = { output: [{ type: "text", text: "x".repeat(5000) }] };
  const r = afterTool({ name: "bash", arguments: {} }, big, api(conv));
  assert.ok(r.output[0].text.includes("全文已落盘"), "超阈值应落盘留路径");
  assert.ok(r.output[0].text.length < 1200, "替换后正文应短小");
  const off = join(runDir, "offload");
  assert.ok(readdirSync(off).length === 1, "落盘一件");
  assert.ok(readFileSync(join(off, readdirSync(off)[0]), "utf-8").length === 5000, "原文全在落盘件里");
  const small = { output: [{ type: "text", text: "小" }] };
  assert.equal(afterTool({ name: "bash", arguments: {} }, small, api(conv)), undefined, "小件放行");
});

test("afterResponse：预算分账遥测落 budget-telemetry.jsonl", () => {
  const runDir = mkdtempSync(join(tmpdir(), "gr-"));
  const gr = makeGuardrails({ runDir });
  const afterResponse = gr.guardrails.hooks[1].handlers.afterResponse;
  afterResponse({ model: "qwen-max", stopReason: "length", usage: { input: 100, output: 50, reasoning: 30 }, content: [{ type: "thinking", thinking: "想" }] }, api(conv), {});
  const line = JSON.parse(readFileSync(join(runDir, "budget-telemetry.jsonl"), "utf-8").trim());
  assert.equal(line.stopReason, "length");
  assert.equal(line.reasoning, 30);
  assert.equal(line.thinkingChars, 1);
});

test("onYield：登记会话缺 JSON 尾行→强制续一次；有尾行/未登记/已续过→放行", () => {
  const gr = makeGuardrails({ runDir: mkdtempSync(join(tmpdir(), "gr-")) });
  gr.requireReceipt("c9");
  const onYield = gr.guardrails.hooks[1].handlers.onYield;
  const noJson = { content: [{ type: "text", text: "我做完了一切但没有尾行" }] };
  const cont = onYield(noJson, api("c9"));
  assert.ok(cont?.continue?.includes("回执"), "缺尾行应强制续");
  assert.equal(onYield(noJson, api("c9")), undefined, "只续一次");
  const withJson = { content: [{ type: "text", text: '正文...\n{"done":true}' }] };
  assert.equal(onYield(withJson, api("c9")), undefined, "有尾行放行（即便已续过）");
  assert.equal(onYield(noJson, api("other")), undefined, "未登记会话不管");
});

test("onYield 回执值校验（C3）：done:false 是诚实回执不强制续；续跑提示词不诱导假回执", () => {
  const gr = makeGuardrails({ runDir: mkdtempSync(join(tmpdir(), "gr-")) });
  gr.requireReceipt("c9");
  const onYield = gr.guardrails.hooks[1].handlers.onYield;
  // 诚实回执：尾行可解析且 done===false → 放行（不逼模型改写成 done:true；落账层据值判未完成）
  const honest = { content: [{ type: "text", text: '只完成了一部分\n{"segment":"x","done":false,"reason":"写盘被截断"}' }] };
  assert.equal(onYield(honest, api("c9")), undefined, "done:false 不强制续跑");
  // 缺尾行强制续：提示词不得含硬编码 {"done":true} 样例（诱导假回执）
  const cont = onYield({ content: [{ type: "text", text: "做完了，没有尾行" }] }, api("c9"));
  assert.ok(cont?.continue?.includes("回执"), "缺尾行应强制续");
  assert.ok(!/"done"\s*:\s*true/.test(cont.continue), "续跑提示词不得带 done:true 样例");
  assert.ok(/如实/.test(cont.continue), "续跑提示词要求如实填写");
});
