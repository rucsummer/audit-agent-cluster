// job ledger + events selftest（v0.8.25 P1 flow-v2；C02/C03/C04/C05、G01/G02、D04 同口径）
// 全 mock（tmp 文件夹具，零模型）：受理/复用/异参拒/版本过期/依赖/占用/并发/迁移单调/事件去重补收。
import { mkdtempSync, rmSync, appendFileSync, writeFileSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { submitJob, transitionJob, getJob, listJobs, readyJobs, resultOf, appendEvent, readEvents, bumpInputVersion, inputVersion, inputHash, readBoundJobResult } from "../src/job-ledger.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const t = mkdtempSync(join(tmpdir(), "job-"));
const S = (over = {}) => ({ jobId: "J1", agent: "doc-extractor", action: "extract", input: { file: "a.pdf" }, ...over });

// C02：先落账再返回；崩溃重放仍查到受理
const s1 = submitJob(t, S());
ok("受理成功 received，带 operationId", s1.ok && s1.job.status === "received" && !!s1.job.operationId);
ok("重放可查受理记录（落账即持久）", !!getJob(t, "J1") && getJob(t, "J1").status === "received");

// C03：同号同参复用 / 异参拒绝
const s2 = submitJob(t, S());
ok("同号同参 → 复用（reused，不重复执行）", s2.ok && s2.reused === true);
const s3 = submitJob(t, S({ input: { file: "b.pdf" } }));
ok("同号异参 → 拒绝", !s3.ok && /异参/.test(s3.reason));

// C05：输入版本过期拒旧
bumpInputVersion(t, "issues", 3);
const s4 = submitJob(t, S({ jobId: "J2", inputKey: "issues", inputVersion: 2 }));
ok("输入版本过期 → 拒绝（当前 v3 带 v2）", !s4.ok && /过期/.test(s4.reason));
const s5 = submitJob(t, S({ jobId: "J3", inputKey: "issues", inputVersion: 3 }));
ok("版本匹配 → 受理", s5.ok);
ok("inputVersion 查询", inputVersion(t, "issues") === 3);

// C05：依赖未完成 → 排队；依赖失败 → 阻塞；依赖完成 → 放行
submitJob(t, S({ jobId: "D1" }));
transitionJob(t, "D1", "running");
transitionJob(t, "D1", "done");
const d2 = submitJob(t, S({ jobId: "D2", deps: ["D1"] }));
ok("依赖在完成后受理 → 直接 received", d2.ok && d2.job.status === "received");
const d2b = (() => { const d2q = submitJob(t, S({ jobId: "D2q", deps: ["Nope"] })); return d2q; })();
ok("依赖不存在 → queued 并给原因", d2b.job.status === "queued" && /Nope/.test(d2b.job.blockReason));
submitJob(t, S({ jobId: "F1" }));
transitionJob(t, "F1", "running");
transitionJob(t, "F1", "failed", { reason: "模型错误" });
const d3 = submitJob(t, S({ jobId: "D3", deps: ["F1"] }));
ok("依赖失败 → blocked", d3.job.status === "blocked");
ok("readyJobs 不含 blocked/依赖未满足项", !readyJobs(t).some((j) => ["D3", "D2q"].includes(j.jobId)));

// C05：输出占用 / 并发满
submitJob(t, S({ jobId: "W1", outputClaim: "analysis/out.md" }));
transitionJob(t, "W1", "running");
const w2 = submitJob(t, S({ jobId: "W2", outputClaim: "analysis/out.md" }));
ok("输出被占 → 拒绝并指持有者", !w2.ok && /W1/.test(w2.reason));
// P0-A：并行写手各独立 outputClaim（按程序储命名空间）→ 双双受理；占他写手储仍拒
const w3 = submitJob(t, S({ jobId: "W3", outputClaim: "analysis/s2-merge-chunks/units/P01" }));
const w4 = submitJob(t, S({ jobId: "W4", outputClaim: "analysis/s2-merge-chunks/units/P02" }));
ok("并行写手独立 outputClaim → 双双受理", w3.ok && w4.ok);
transitionJob(t, "W3", "running");
transitionJob(t, "W4", "running");
const w5 = submitJob(t, S({ jobId: "W5", outputClaim: "analysis/s2-merge-chunks/units/P01" }));
ok("占用他写手储 → 拒绝并指持有者", !w5.ok && /W3/.test(w5.reason));
transitionJob(t, "W3", "done");
transitionJob(t, "W4", "done");
transitionJob(t, "J3", "running");
transitionJob(t, "W1", "done");
transitionJob(t, "D1", "running"); // D1 done→running 应被拒（终态不回退）
ok("状态回退拒绝（done→running 拒）", !transitionJob(t, "D1", "running").ok);
ok("failed 不可逆 → done 拒", (() => { transitionJob(t, "D1", "failed"); return !transitionJob(t, "D1", "done").ok; })());

// 并发满：maxConcurrent=1 场景用独立 run 目录
const t2 = mkdtempSync(join(tmpdir(), "job2-"));
submitJob(t2, S({ jobId: "C1", maxConcurrent: 1 }));
transitionJob(t2, "C1", "running");
const c2 = submitJob(t2, S({ jobId: "C2", maxConcurrent: 1 }));
ok("并发满 → queued（1/1）", c2.job.status === "queued" && /并发已满/.test(c2.job.blockReason));

// C04：完整结果入口（含回执与失败原因）
transitionJob(t, "J3", "done", { receipt: { gate: "verifier", verdict: "PASS", materials: "sha123" } });
const r = resultOf(t, "J3");
ok("resultOf 含回执与版本链", r && r.receipts.length === 1 && r.receipts[0].gate === "verifier");
ok("失败原因入结果（F1 failed 带 reason）", resultOf(t, "F1").failReason === "模型错误");

// G02：事件去重 + 位置补收
const e1 = appendEvent(t, { eventId: "E1", type: "job_done", jobId: "J3" });
const e1b = appendEvent(t, { eventId: "E1", type: "job_done", jobId: "J3" });
ok("eventId 去重（重复投递 reused）", e1.ok && e1b.reused === true);
appendEvent(t, { eventId: "E2", type: "job_failed", jobId: "F1" });
const evs = readEvents(t);
ok("事件位置单调", evs.length === 2 && evs[0].pos === 1 && evs[1].pos === 2);
ok("按位置补收（afterPos=1 只取 E2）", readEvents(t, { afterPos: 1 }).length === 1);

// G01：坏尾行（半提交）按未消费跳过
appendFileSync(join(t, "jobs.jsonl"), '{"op":"job","job":{"jobId":"BZ"\n', "utf-8");
ok("坏尾行不炸重放（半提交按未消费）", listJobs(t).length >= 5);

// N4 完成时绑定不可在读取时补签；输入与结果必须来自同一个实际完成任务。
{
  const input = "临时独立复核输入", text = '{"done":true,"checks":[]}', snapshot = join(t2, "result.json");
  const hash = createHash("sha256").update(text).digest("hex");
  const evidence = { jobId: "BOUND", inputHash: inputHash(input), resultHash: hash, snapshot, snapshotFp: hash };
  writeFileSync(snapshot, text);
  submitJob(t2, { jobId: "BOUND", agent: "verifier", input });
  transitionJob(t2, "BOUND", "done", { receipt: { gate: "dispatch", status: "done", ...evidence } });
  ok("N4 实际完成任务完整结果绑定可消费", readBoundJobResult(t2, evidence, "verifier") === text);
  const refused = (ev) => { try { readBoundJobResult(t2, ev, "verifier"); return false; } catch { return true; } };
  ok("N4 调换输入身份拒绝", refused({ ...evidence, inputHash: inputHash("其他任务") }));
  ok("N4 调换结果身份拒绝", refused({ ...evidence, resultHash: "a".repeat(64) }));
  writeFileSync(snapshot, text + "\n");
  ok("N4 修改完成快照字节拒绝", refused(evidence));
  const before = readFileSync(join(t, "jobs.jsonl"), "utf-8");
  let legacyRefused = false;
  try { readBoundJobResult(t, { ...evidence, jobId: "J3" }, "doc-extractor"); } catch { legacyRefused = true; }
  ok("N4 历史done缺结果绑定拒绝且不自动补造账本", legacyRefused && readFileSync(join(t, "jobs.jsonl"), "utf-8") === before);
}

rmSync(t, { recursive: true, force: true });
rmSync(t2, { recursive: true, force: true });
console.log(`\njob-ledger-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
