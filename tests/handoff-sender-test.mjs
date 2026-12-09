// contact_supervisor 发信人自测：真 Harness + faux 模型，派发某 agent 后由模型调 contact_supervisor，
// 断言 feedback/handoff.jsonl 记下的是该 agent 名，而不是 registry 级实例的占位名。
// 用法：node tests/handoff-sender-test.mjs
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openRun, dispatch } from "../src/host.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "handoff-sender-"));

function fauxModels(steps) {
  const faux = fauxProvider({
    provider: "default", tokensPerSecond: 100000,
    models: [
      { id: "qwen-max", contextWindow: 256000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { id: "deepseek-reasoner", contextWindow: 128000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ],
  });
  faux.setResponses(steps);
  const models = createModels();
  models.setProvider(faux.provider);
  return models;
}

const readHandoffs = (runDir) => readFileSync(join(runDir, "feedback", "handoff.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));

for (const agent of ["business-analyst", "verifier"]) {
  console.log(`${agent} 调 contact_supervisor → 发信人记 ${agent}`);
  const models = fauxModels([
    fauxAssistantMessage([fauxToolCall("contact_supervisor", { reason: "测试移交", expected_action: "裁定" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxText("已移交，收尾。")]),
  ]);
  const runDir = join(t, agent);
  const run = await openRun(runDir, { cwd: t, models, mcp: false });
  const settled = await dispatch(run, agent, "测试：先移交一条再收尾。", { requestId: `flow2-s3:exec:P999:${agent}` });
  ok("派发完成", settled.status === "done");
  const recs = readHandoffs(runDir);
  ok("恰好一条移交", recs.length === 1);
  ok(`发信人 = ${agent}（实际 ${recs[0]?.agent}）`, recs[0]?.agent === agent);
  await run.close();
  await run.harness.close(run.ctx);
}

rmSync(t, { recursive: true, force: true });
console.log(`\nhandoff-sender-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
