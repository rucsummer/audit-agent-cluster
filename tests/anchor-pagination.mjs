// findAnchor 分页回归 selftest（事故 dh4-r1-s8_20261014 配套件）
// 阈值型 bug：锚任务 ≤100 时幂等续跑正常（单页），破 100 后旧实现只查第一页即退出、
// 重跑为同 rid 新建会话与提交（存储铁证见 eval/事故_历史轮锚文件）。
// 本件：向临时 runDir 写入 105 个 cluster2.dispatch 锚，取末位/首位/未知 rid 三案必验。
// 只写 os.tmpdir，不动任何盲测运行目录；不开模型（零网络）。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineTask } from "@earendil-works/pi-durable";
import { openRun, findAnchor } from "../src/host.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

// 与 host.mjs DispatchTask 同 kind（"cluster2.dispatch"），立即 terminal，零副作用
const TestAnchor = defineTask({
  name: "cluster2.dispatch",
  version: 1,
  initial: () => ({ phase: "anchor" }),
  phases: {
    anchor: async (task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { rid: task.input.rid } } }), context);
    },
  },
});

const t = mkdtempSync(join(tmpdir(), "anchor-page-"));
const runDir = join(t, "runs/x"), cwd = join(t, "proj");
// models.json 在本仓不入库（config/*.example.json 是模板）；selftest 零模型，传 faux 跳过 provider 装配
const fauxModels = { streamSimple: () => { throw new Error("selftest 无模型"); } };
const run = await openRun(runDir, { cwd, models: fauxModels, mcp: false });

const N = 105; // >100：旧实现第一页（limit 100）即退，必漏
await run.root.commit(async (tx) => {
  for (let i = 1; i <= N; i++) {
    await tx.createTask(TestAnchor, { rid: `test:anchor:${String(i).padStart(3, "0")}` },
      { ownership: { kind: "conversation", conversationId: run.root.id } });
  }
}, run.ctx);

const first = await findAnchor(run, "test:anchor:001");
const last = await findAnchor(run, `test:anchor:${String(N).padStart(3, "0")}`);
const mid = await findAnchor(run, "test:anchor:060");
const none = await findAnchor(run, "test:anchor:999");

ok("锚破 100：第 1 个锚命中（单页场景不退化）", !!first && first.input?.rid === "test:anchor:001");
ok(`锚破 100：第 ${N} 个（末位，旧实现必漏）命中`, !!last && last.input?.rid === `test:anchor:${String(N).padStart(3, "0")}`);
ok("锚破 100：第 60 个锚命中（跨页中段）", !!mid && mid.input?.rid === "test:anchor:060");
ok("未知 rid 返回 undefined（不误命中）", none === undefined);

await run.harness.close(run.ctx);
rmSync(t, { recursive: true, force: true });
console.log(`\n锚分页回归：${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
