// 二号集群 CLI：node scripts/cli.mjs <command> [opts]
//   ask --agent X --prompt "..." [--run runs/x]   单 agent 派发
//   fanout --agents a,b --prompt "..." [--run x]  段内并行
//   ledger [--run x]                              看黑板登记
import { openRun, dispatch, fanout, answerText } from "../src/host.mjs";

const args = process.argv.slice(2);
const cmd = args[0];
const opt = (k, d) => {
  const i = args.indexOf(`--${k}`);
  return i >= 0 ? args[i + 1] : d;
};
const runDir = opt("run", "runs/demo");

const run = await openRun(runDir);
try {
  if (cmd === "ask") {
    const r = await dispatch(run, opt("agent", "business-analyst"), opt("prompt", "你好，自我介绍一句"));
    console.log(JSON.stringify({ ...r, text: (await answerText(run, r)).slice(0, 500) }, null, 2));
  } else if (cmd === "fanout") {
    const names = opt("agents", "business-analyst,contract-analyst").split(",");
    const settled = await fanout(run, names, opt("prompt", "用三句话说明审计证据链是什么"));
    for (const s of settled) {
      console.log(`--- ${s.agent}: ${s.status} ${s.reason ?? ""}`);
      console.log((await answerText(run, s)).slice(0, 400));
    }
  } else if (cmd === "ledger") {
    const { RunLedger } = await import("../src/host.mjs");
    console.log(JSON.stringify(await run.harness.snapshot(RunLedger, run.root.id), null, 2));
  } else {
    console.log("commands: ask | fanout | ledger");
  }
} finally {
  await run.harness.close(run.ctx);
}
