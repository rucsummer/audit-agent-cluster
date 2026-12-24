// M1a 故障分类 selftest（RED 先行：src/fault-taxonomy.mjs 尚不存在，本件应先失败）
// 行为契约：dispatch 失败原因分类落账（RunLedger），至少把「限流」与「真 model_error」
// 分开——429 不可观测是评审 M1 的病灶：限流被吞进"能力限制"豁免链，出口缺件静默发生。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const { classifyFault, isServiceFault } = await import("../src/fault-taxonomy.mjs"); // RED：模块不存在 → 失败

ok("连接错误/限流属服务侧故障（等一等再试）", isServiceFault("model_error", "Connection error.") === true && isServiceFault("faulted", "429 Too Many Requests") === true);
ok("看门狗掐断与模型自身出错不属服务侧故障", isServiceFault("aborted") === false && isServiceFault("model_error", "context length exceeded") === false && isServiceFault(undefined, undefined) === false);

ok("429/RateLimit 字样 → rate-limit", classifyFault("429 Too Many Requests") === "rate-limit");
ok("rate limit 英文短语 → rate-limit", classifyFault("generation faulted: rate limit exceeded, retry after 30s") === "rate-limit");
ok("quota 超限 → rate-limit", classifyFault("quota exceeded for model deepseek-reasoner") === "rate-limit");
ok("限流中文 → rate-limit", classifyFault("触发限流，请稍后重试") === "rate-limit");
ok("abort 字样 → abort", classifyFault("aborted by timeout") === "abort");
ok("unanswered 无因 → unanswered", classifyFault("unanswered") === "unanswered");
ok("超时 → timeout", classifyFault("stream timeout after 300000ms") === "timeout");
ok("Connection error. → connection（瞬时，可续跑）", classifyFault("model_error", "Connection error.") === "connection");
ok("连接重置/网关 5xx → connection", classifyFault("faulted", "fetch failed: ECONNRESET") === "connection" && classifyFault("faulted", "503 Bad Gateway") === "connection");
ok("连接类不会被误判为 model-error", classifyFault("unanswered", "Connection error.") !== "model-error");
ok("其余 model_error → model-error", classifyFault("model_error: context length exceeded") === "model-error" && classifyFault("model_error", "context length exceeded") === "model-error");
ok("空/undefined → unknown", classifyFault("") === "unknown" && classifyFault(undefined) === "unknown");

rmSync(mkdtempSync(join(tmpdir(), "ft-")), { recursive: true, force: true });
console.log(`\n故障分类：${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
