// Subagent 扩展端到端冒烟（真实 private 模型，独立临时存储，不碰生产 run）
// 判定原理用信息不对称：目标文件内容由运行时随机生成，父会话不调用 subagent 就不可能答对——
// 答对 ⇒ 工具已装配且子代理链路通；答错/拒答 ⇒ 接线有问题。跑法：node scripts/smoke-subagent.mjs
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AssistantEntry, Harness, createRegistry, watchEvents } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools, createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadProviderModels } from "../src/models.mjs";
import { Subagent, subagentTool } from "../src/subagent-tool.mjs";

const ctx = BACKGROUND_CONTEXT;
const dir = mkdtempSync(join(tmpdir(), "smoke-subagent-"));
const secret = String(Math.floor(Math.random() * 900000) + 100000);
writeFileSync(join(dir, "probe.txt"), `第一行\n令牌=${secret}\n第三行\n`, "utf-8");
const cwd = dir; // 会话 cwd 即临时目录，probe.txt 可读

const models = loadProviderModels();
const registry = createRegistry();
registry.install(CodingTools); // 与生产 openRun 同装配：工具声明段由它渲染，缺了模型看不到任何工具
registry.install(Subagent); // 声明来源是 registry——只装 extensions 不 install，模型看不到工具（冒烟实证）
const harness = await Harness.open(await openNodeSqliteStorage(join(dir, "smoke.sqlite")), {
  models,
  registry,
  env: () => new NodeExecutionEnv({ cwd }),
}, ctx);

const root = await harness.root(ctx, {
  agent: { model: { provider: "default", modelId: "qwen-max" }, thinkingLevel: "medium", extensions: { add: [Subagent] }, tools: [createReadTool(), createBashTool(), subagentTool], cwd },
});

let subagentCalls = 0, childSeen = false;
const stream = await watchEvents(harness, root.id, ctx);
stream.start(async (events) => {
  for (const e of events) {
    if (e.type === "tool_execution_start") { console.log("[smoke] 工具调用:", e.toolName, JSON.stringify(e.args).slice(0,120)); if (e.toolName === "subagent") subagentCalls++; }
    if (e.type === "tool_execution_update" && e.details?.conversationId) { childSeen = true; console.log("[smoke] 子对话挂到调用下:", e.details.conversationId); }
  }
});

const submission = await root.submit({
  type: "input",
  content: [
    "两个测试，依次做：",
    "① 先用 bash 工具执行 `echo HELLO_PROBE`，把输出原文报给我。",
    "② 然后你不允许自己读任何文件，必须用 subagent 工具委派：task = 「读取工作目录下 probe.txt 的第二行，原样返回该行内容，不要做其他事」。收到子代理答复后，把其中的 6 位令牌数字作为最终答复（只输出数字）。",
  ].join("\n"),
}, ctx);

const settled = await submission.wait(ctx);
await harness.waitForIdle(ctx);
const entry = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), ctx);
const text = (entry?.model ?? []).flatMap((m) => m.content.filter((c) => c.type === "text").map((c) => c.text)).join("\n");
console.log("[smoke] settled:", settled.status, "| subagent 调用:", subagentCalls, "| 子对话挂接:", childSeen);
console.log("[smoke] 父会话答复:", text.slice(0, 200), "| 真令牌:", secret);

const pass = settled.status === "done" && subagentCalls >= 1 && text.includes(secret);
console.log(pass ? "[smoke] PASS ✅ subagent 委派链路端到端可用" : "[smoke] FAIL ❌ 委派链路不通");
await harness.close(ctx);
rmSync(dir, { recursive: true, force: true });
process.exit(pass ? 0 : 1);
