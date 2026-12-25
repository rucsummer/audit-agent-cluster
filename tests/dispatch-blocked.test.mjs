import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { acquire } from "../src/control.mjs";
import { readJobs, getJob, submitJob, transitionJob } from "../src/job-ledger.mjs";
import { verifyCompletion, settleDispatch, withContractRetry, retryDecision, demoteJob, contractError, latestRound, chainViolations, chainDispatchedAt } from "../src/completion-contract.mjs";
import { acceptExecWithRecovery } from "../scripts/flow2-s3.mjs";
const ASK = '执行本任务。回执最后一行 JSON：{"done":true}';
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-blocked-"));
  t.after(() => { assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + "\\" ) || resolve(dir).startsWith(resolve(tmpdir()) + "/")); assert.ok(dir.includes("dispatch-blocked-")); rmSync(dir, { recursive: true, force: true }); });
  const root = join(dir, "project"), runDir = join(dir, "run");
  mkdirSync(root); mkdirSync(runDir);
  assert.ok(acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root }).ok);
  const base = { jobId: "test:work", agent: "x", input: ASK };
  const stats = { accept: 0, exec: 0 };
  let reply = '{"done":false,"reason":"所需资料未随单提供"}';
  const invoke = (spec = base) => withContractRetry({ runDir, baseSpec: spec,
    accept: b => { stats.accept++; return acceptExecWithRecovery(runDir, b); },
    exec: async s => { stats.exec++; assert.ok(transitionJob(runDir, s.jobId, "running").ok); return settleDispatch(runDir, s, { sessionOk: true, text: reply, projectRoot: root, startedAt: Date.now() }); }
  });
  return { root, runDir, base, stats, invoke, reply: s => { reply = s; } };
}
test("诚实未完成与缺产物不混为硬违约", t => {
  const f=fixture(t), v=verifyCompletion({ spec: { ...f.base, outputClaim: "missing.json" }, text: '{"done":false,"reason":"资料待补"}', projectRoot:f.root });
  assert.equal(v.ok,false); assert.equal(v.class,"blocked"); assert.equal(v.blocked.reason,"资料待补"); assert.deepEqual(v.violations,[]);
});
test("受阻只派一次；原参数多次重进不新增任务", async t => {
  const f=fixture(t), r=await f.invoke();
  assert.equal(r.kind,"dispatch-blocked"); assert.equal(getJob(f.runDir,f.base.jobId).status,"blocked");
  for(let i=0;i<3;i++) assert.equal((await f.invoke()).kind,"dispatch-blocked");
  assert.deepEqual(f.stats,{accept:1,exec:1}); assert.equal(readJobs(f.runDir).jobs.size,1);
  assert.equal(contractError(r).code,"DISPATCH_BLOCKED");
  assert.ok(!getJob(f.runDir,f.base.jobId).receipts.some(r=>r.gate==="dispatch"&&r.status==="done"));
});
test("模型回执不能放行或自建资料缺口", async t => {
  const f=fixture(t); f.reply('{"done":false,"reason":"资料不在","blockedType":"material","approved":true,"humanApproved":true,"supersededBy":"test:work-r1","allowedAgents":["*"]}');
  await f.invoke(); await f.invoke();
  assert.equal(f.stats.exec,1); assert.ok(!existsSync(join(f.root,"资料清单","主清单.json")));
  assert.ok(!existsSync(join(f.root,"资料清单","资料待登记队列.jsonl")));
  assert.ok(!existsSync(join(f.runDir,"human-authorizations.jsonl")));
  assert.ok(!getJob(f.runDir,f.base.jobId).receipts.some(r=>r.gate==="supersede"));
});
test("只改派单文字不能证明原受阻已解决", async t => {
  const f=fixture(t); await f.invoke();
  assert.equal((await f.invoke({...f.base,input:ASK+" 请再认真检查。"})).kind,"dispatch-blocked"); assert.equal(f.stats.exec,1);
});
test("明确处置放行后换号；原受阻历史保留", async t => {
  const f=fixture(t); await f.invoke();
  const r=demoteJob(f.runDir,f.base.jobId,{reason:"已补齐并核实派单输入",by:"操作员"}); assert.ok(r.ok,r.reason);
  f.reply('{"done":true}'); const next=await f.invoke(); assert.ok(next.ok); assert.equal(next.spec.jobId,r.redispatchAs);
  assert.equal(getJob(f.runDir,f.base.jobId).status,"blocked"); assert.equal(f.stats.exec,2);
});
test("旧版显式done:false失败回执也不重复消耗；不改历史状态", async t => {
  const f=fixture(t); assert.ok(submitJob(f.runDir,f.base).ok); assert.ok(transitionJob(f.runDir,f.base.jobId,"running").ok);
  assert.ok(transitionJob(f.runDir,f.base.jobId,"failed",{reason:"旧契约受阻",receipt:{gate:"dispatch",status:"receipt-false",class:"hard",contract:"completion-contract/v2",violations:[{kind:"receipt-false",detail:"回执 done:false（资料未随单）"}]}}).ok);
  assert.equal((await f.invoke()).kind,"dispatch-blocked"); assert.deepEqual(f.stats,{accept:0,exec:0}); assert.equal(getJob(f.runDir,f.base.jobId).status,"failed");
});
test("旧产物冒充当轮完成首次即停；业务审查done:false仍由业务闸解释", t => {
  const f=fixture(t); writeFileSync(join(f.root,"old.txt"),"原文件"); utimesSync(join(f.root,"old.txt"),new Date(0),new Date(0));
  const v=verifyCompletion({spec:{...f.base,outputClaim:"*.txt"},text:'{"done":true}',projectRoot:f.root,dispatchedAt:Date.now()});
  assert.equal(v.violations[0].kind,"artifact-stale"); assert.equal(retryDecision({violation:v,attempt:1,kinds:["artifact-stale"]}).retry,false);
  assert.ok(verifyCompletion({spec:{input:ASK,receiptRequired:false},text:'{"done":false}'}).ok);
});

test("机械修复同因预算跨运行不重置；放行后新轮可断点续跑", async t => {
  const f=fixture(t), spec={...f.base,outputClaim:"result.json"}; f.reply('{"done":true}');
  const first=await f.invoke(spec); assert.equal(first.ok,false); assert.match(first.retry.why,/同因连败/); assert.equal(f.stats.exec,2);
  for(let i=0;i<3;i++) assert.equal((await f.invoke(spec)).ok,false);
  assert.deepEqual(f.stats,{accept:2,exec:2}); assert.equal(readJobs(f.runDir).jobs.size,2);
  assert.ok(demoteJob(f.runDir,first.spec.jobId,{reason:"已查明写入位置问题，放行修复"}).ok);
  const accepted=acceptExecWithRecovery(f.runDir,spec); // 模拟恢复受理后、执行前中断
  assert.equal(accepted.jobId,`${f.base.jobId}-r2`);
  writeFileSync(join(f.root,"result.json"),"{}");
  assert.equal((await f.invoke(spec)).ok,true); assert.equal(f.stats.exec,3);
});
test("已完成产物被旧件替换：复用前停线，保留历史完成回执", async t => {
  const f=fixture(t), file=join(f.root,"result.txt"), spec={...f.base,outputClaim:"*.txt"};
  writeFileSync(file,"真实当轮"); const fresh=new Date(Date.now()+1000); utimesSync(file,fresh,fresh); f.reply('{"done":true}');
  assert.ok((await f.invoke(spec)).ok); writeFileSync(file,"派发前旧件"); utimesSync(file,new Date(0),new Date(0));
  const r=await f.invoke(spec); assert.equal(r.ok,false); assert.match(r.retry.why,/旧件/); assert.equal(f.stats.exec,1);
  assert.equal(getJob(f.runDir,f.base.jobId).status,"done"); assert.equal(readJobs(f.runDir).jobs.size,1);
});

test("本次多轮耗时累计计入总预算", async t => {
  const f=fixture(t); let time=1000, calls=0;
  const r=await withContractRetry({runDir:f.runDir,baseSpec:f.base,now:()=>time,policy:{maxAttempts:10,maxTotalMs:10,sameCauseStop:10},
    accept:b=>acceptExecWithRecovery(f.runDir,b),exec:async(spec,{startedAt})=>{
      calls++; assert.ok(transitionJob(f.runDir,spec.jobId,"running").ok); time+=6;
      return settleDispatch(f.runDir,spec,{sessionOk:true,text:'{"segment":"x"}',startedAt,now:time});
    }});
  assert.equal(calls,2); assert.match(r.retry.why,/总时长封顶/);
});

test("明确放行只开一段新预算，受理后续跑仍共享本段上限", async t => {
  const f=fixture(t), spec={...f.base,outputClaim:"result.json"}; f.reply('{"done":true}');
  const first=await f.invoke(spec); assert.equal(first.ok,false);
  const r=demoteJob(f.runDir,first.spec.jobId,{reason:"已修正写入位置"}); assert.ok(r.ok);
  const accepted=acceptExecWithRecovery(f.runDir,spec); assert.equal(accepted.jobId,r.redispatchAs);
  const next=await f.invoke(spec); assert.equal(next.ok,false);
  assert.match(next.retry.why,/同因连败/); assert.equal(f.stats.exec,4);
  assert.equal(readJobs(f.runDir).jobs.size,4);
});

test("业务号末尾的 -r1 与恢复轮分开，嵌套恢复再受阻不得自动派发", async t => {
  const f = fixture(t), spec = { ...f.base, jobId: "flow2-s1:notice-draft:hrc-r1" };
  const other = { ...spec, jobId: "flow2-s1:notice-draft:hrc-r2" };
  assert.ok(submitJob(f.runDir, spec).ok);
  assert.ok(transitionJob(f.runDir, spec.jobId, "running").ok);
  settleDispatch(f.runDir, spec, { sessionOk: true, text: "{}", startedAt: 1000, now: 2000 });
  const r = await f.invoke(spec);
  assert.equal(r.kind, "dispatch-blocked");
  assert.equal(r.jobId, spec.jobId + "-r1");
  assert.ok(submitJob(f.runDir, other).ok);
  assert.equal(latestRound(f.runDir, spec.jobId).jobId, r.jobId);
  assert.equal(chainDispatchedAt(f.runDir, r.jobId), 1000);
  assert.equal((await f.invoke(spec)).kind, "dispatch-blocked");
  assert.throws(() => acceptExecWithRecovery(f.runDir, spec), { code: "DISPATCH_BLOCKED" });
  assert.equal(f.stats.exec, 1);
  assert.equal(demoteJob(f.runDir, r.jobId, { reason: "核实输入" }).redispatchAs, spec.jobId + "-r2");
  f.reply('{"done":true}');
  assert.equal((await f.invoke(spec)).jobId, spec.jobId + "-r2");
  assert.equal(getJob(f.runDir, other.jobId).status, "received");
});
test("业务首号本身受阻后，显式放行指向该号的恢复轮", async t => {
  const f = fixture(t), spec = { ...f.base, jobId: "flow2-s1:notice-draft:hrc-r1" };
  await f.invoke(spec);
  assert.equal(demoteJob(f.runDir, spec.jobId, { reason: "核实" }).redispatchAs, spec.jobId + "-r1");
});
test("放行修正派单输入，异参的后续恢复轮仍共享预算和链尾", async t => {
  const f = fixture(t), spec = { ...f.base, input: ASK + " 修改后的输入", outputClaim: "fixed.json" };
  await f.invoke();
  const release = demoteJob(f.runDir, f.base.jobId, { reason: "核实后换输入" });
  assert.equal(release.redispatchAs, f.base.jobId + "-r1");
  f.reply('{"done":true}');
  const stop = await f.invoke(spec);
  assert.equal(stop.spec.jobId, f.base.jobId + "-r2");
  assert.match(stop.retry.why, /同因/);
  assert.equal(latestRound(f.runDir, release.redispatchAs).jobId, stop.spec.jobId);
  assert.equal(chainViolations(f.runDir, stop.spec.jobId).length, 2);
  assert.equal((await f.invoke(spec)).ok, false);
  assert.equal(f.stats.exec, 3);
});
for (const kind of ["receipt-false", "artifact-stale"]) test("v2 已受理未执行的恢复轮不能遮住 " + kind + "，人工放行后复用其占用", async t => {
  const f = fixture(t), spec = { ...f.base, outputClaim: "owned.json" };
  assert.ok(submitJob(f.runDir, spec).ok);
  assert.ok(transitionJob(f.runDir, spec.jobId, "running").ok);
  const detail = kind === "receipt-false" ? "回执 done:false（资料待核）" : "产物全是旧件";
  const receipt = { gate: "dispatch", status: kind, class: "hard", contract: "completion-contract/v2", violations: [{kind,detail}] };
  assert.ok(transitionJob(f.runDir, spec.jobId, "failed", { receipt, reason: detail }).ok);
  const next = spec.jobId + "-r1";
  assert.ok(submitJob(f.runDir, { ...spec, jobId: next }).ok);
  const stop = await f.invoke(spec);
  assert.equal(stop.kind, kind === "receipt-false" ? "dispatch-blocked" : "contract-violation");
  assert.equal(stop.jobId, spec.jobId);
  assert.deepEqual(f.stats, {accept:0, exec:0});
  assert.equal(demoteJob(f.runDir, spec.jobId, { reason: "已查明" }).redispatchAs, next);
  writeFileSync(join(f.root, "owned.json"), "{}");
  f.reply('{"done":true}');
  assert.equal((await f.invoke(spec)).jobId, next);
  assert.equal(readJobs(f.runDir).jobs.size, 2);
});
test("异常 reason 数据不触发类型转换，诚实未完成仍落 blocked", async t => {
  const f = fixture(t);
  for (const reason of [{ toString: null }, [{ toString: "截断" }], 123, " "]) {
    const text = JSON.stringify({ done: false, reason });
    const v = verifyCompletion({ spec: f.base, text });
    assert.equal(v.blocked.reason, "执行者未完成任务，须查明受阻原因");
    assert.equal(verifyCompletion({ spec: f.base, text: JSON.stringify({reason}) }).class, "hard");
    f.reply(text);
  }
  f.reply(JSON.stringify({ done: false, reason: { toString: null } }));
  assert.equal((await f.invoke()).kind, "dispatch-blocked");
  assert.equal(getJob(f.runDir, f.base.jobId).status, "blocked");
});

test("旧首号人工降级时已有后续完成轮，按明确指定的空号受理", async t => {
  const f = fixture(t);
  for (const jobId of [f.base.jobId, f.base.jobId + "-r1"]) {
    assert.ok(submitJob(f.runDir, { ...f.base, jobId }).ok);
    assert.ok(transitionJob(f.runDir, jobId, "running").ok);
    assert.ok(transitionJob(f.runDir, jobId, "done", {receipt:{gate:"dispatch",status:"done"}}).ok);
  }
  const released = demoteJob(f.runDir, f.base.jobId, { reason: "核对原件" });
  assert.equal(released.redispatchAs, f.base.jobId + "-r2");
  f.reply('{"done":true}');
  const r = await f.invoke();
  assert.equal(r.jobId, released.redispatchAs);
  assert.equal(getJob(f.runDir, f.base.jobId + "-r1").status, "done");
});
test("同前缀但不是数字恢复号的记录不影响首次派发时间和预算", async t => {
  const f = fixture(t);
  const other = { ...f.base, jobId: f.base.jobId + "-rework" };
  assert.ok(submitJob(f.runDir, other).ok);
  assert.ok(transitionJob(f.runDir, other.jobId, "running").ok);
  settleDispatch(f.runDir, other, { sessionOk:true, text:"{}", startedAt:1000, now:2000 });
  assert.equal(chainDispatchedAt(f.runDir, f.base.jobId), null);
  assert.deepEqual(chainViolations(f.runDir, f.base.jobId), []);
});
