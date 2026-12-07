// flow2-case CLI（C07 方案 §11 目标入口）：整案控制的薄封装。
// status 只读可直接跑；start/resume/stop 须调用方已是本 run 控制租约持有者（createControlContext 以持久租约为准，
// 字符串 caller 不是授权证明）。租约取得（bind/acquire）走 pi-ctl/host 既有入口，本 CLI 不代替。
// 用法：
//   node scripts/flow2-case.mjs --action status --project-root <项目根> --run-dir <runDir> --caller test-main
//   node scripts/flow2-case.mjs --action start|resume|stop --project-root <项目根> --run-dir <runDir> --caller <租约持有者>
//       [--report-order "出报告指令原文"] [--reason "停止原因"] [--budget-ms 600000]
import { pathToFileURL } from "node:url";
import { runFlow2Case } from "../src/flow2-case.mjs";
import { createControlContext } from "../src/control-context.mjs";
import { openRun, dispatch, answerText } from "../src/host.mjs";
import { reviewDeliverable } from "../src/review.mjs";
import { renderReportOffice, inspectReportOffice } from "../src/report-review-contract.mjs"; // C02 真实 DOCX 渲染/机检（C11-OI-2：整案推进 S5 必需）

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const need = (argv, k) => { const v = arg(argv, k); if (!v) throw new Error(`缺 --${k}`); return v; };

export async function main(argv = process.argv.slice(2)) {
  const projectRoot = need(argv, "project-root");
  const runDir = need(argv, "run-dir");
  const action = need(argv, "action");
  const caller = arg(argv, "caller") ?? "pi-main";
  const reportOrder = arg(argv, "report-order") ?? null;
  const reason = arg(argv, "reason") ?? null;
  const budgetMs = arg(argv, "budget-ms");
  const budget = budgetMs ? { maxMs: Number(budgetMs) } : null;
  const deps = { openRun, dispatch, answerText, reviewDeliverable, now: Date.now, renderReport: renderReportOffice, inspectReport: inspectReportOffice };

  let controlContext = null;
  if (action !== "status") { // 可写动作：以持久租约创建宿主控制上下文（status 只读不需要）
    controlContext = createControlContext({ runDir, projectRoot, trustedCaller: caller });
  }
  const r = await runFlow2Case({ projectRoot, runDir, action, reportOrder, controlContext, deps, budget, reason });
  console.log(JSON.stringify(r, null, 2));
  return r;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((r) => { process.exit(r?.state === "failed" ? 1 : 0); })
    .catch((e) => { console.error(`flow2-case 失败：${e.code ? `${e.code}：` : ""}${e.message}`); process.exit(2); });
}
