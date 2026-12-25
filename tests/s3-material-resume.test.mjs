// 新run的合成核查；同一夹具多次调用专门验证资料等待/定向恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {acquire} from '../src/control.mjs';
import {acquireProjectRunLock} from '../src/run-lock.mjs';
import {readJobs} from '../src/job-ledger.mjs';
import {whenXlsxIdle} from '../src/deliverables.mjs';
import * as reg from '../src/materials-registry.mjs';
import {runFlow2S3Service,readChecks} from '../scripts/flow2-s3.mjs';

function fixture(t,{multiple=false,keepInsufficient=false,legacy=false,withoutPointers=false,omitResumedCheck=false,mutateDuringResume=false}={}) {
  const dir=mkdtempSync(join(tmpdir(),'s3-material-')); assert.ok(resolve(dir).startsWith(resolve(tmpdir())+sep));
  const root=join(dir,'project'),runDir=join(dir,'run');
  mkdirSync(join(root,'deliverables'),{recursive:true}); mkdirSync(join(root,'资料'),{recursive:true}); mkdirSync(runDir);
  writeFileSync(join(runDir,'.synthetic-run'),'TEST_ONLY material resume fixture');
  const programs=[{id:'P01',事项名称:'付款核对',责任角色:'business-analyst',前置依赖:[]},{id:'P02',事项名称:'后续核对',责任角色:'business-analyst',前置依赖:['P01']}];
  const units=[{unitId:'P01-U1',programId:'P01',前置依赖:[]},{unitId:'P01-U2',programId:'P01',前置依赖:[]},{unitId:'P02-U1',programId:'P02',前置依赖:[]}];
  writeFileSync(join(root,'deliverables','programs.json'),JSON.stringify({programs}));
  writeFileSync(join(root,'deliverables','units.json'),JSON.stringify({units}));
  assert.equal(acquire(runDir,'pi-main',{caller:'pi-main',flowVersion:'flow-v2',projectRoot:root}).ok,true); reg.init(root);
  const lock=acquireProjectRunLock(root,{script:'material-resume-test',runDir});
  t.after(()=>{lock.release();rmSync(dir,{recursive:true,force:true});});
  const calls=[],pointers=new Map(); let items=[];
  const done=answer=>({ok:true,settled:{status:'done',answer:JSON.stringify(answer)},retries:0});
  const deps={
    openRun:async()=>({cwd:root,runDir,ctx:{},root:{id:'fake-root',commit:async fn=>fn({doc:async()=>({receipts:[]})})},close:async()=>{}}),
    abandonRequest:async()=> 'none', findLiveProgramTask:async()=>undefined, answerText:async(_r,s)=>s.answer, now:()=>Date.now(),
    execProgram:async(_run,spec)=>{
      if(spec.jobId.startsWith('flow2-s3:read:')){
        const itemId=spec.jobId.slice('flow2-s3:read:'.length).replace(/-r\d+$/,'');
        return done({itemId,summary:'已通读补充凭证：2024年度付款100元，有本期银行回单。',files:withoutPointers?[]:[pointers.get(itemId)],done:true});
      }
      if(spec.jobId.startsWith('flow2-s3:scribe-gap:')){
        for(const q of reg.readGapQueue(root,{status:'待处理'})){
          items=Array.from({length:multiple?2:1},(_,i)=>reg.demand(root,{name:i?'2024年度银行回单':'2024年度付款凭证',期间:'2024',links:{programs:['P01']}}).item);
          items.forEach((it,i)=>pointers.set(it.itemId,'资料/补充'+i+'.csv'));
          assert.equal(reg.markGapProcessed(root,q.gapId,{result:'已登记需求',...(legacy?{}:{itemIds:items.map(i=>i.itemId)})}).ok,true);
        }
        return done({processed:items.length,done:true});
      }
      const unit=/^flow2-s3:exec:([^:]+):/.exec(spec.jobId)?.[1]; if(!unit)throw Error('意外派单 '+spec.jobId);
      calls.push(unit);
      const insuff=unit==='P01-U1' && (keepInsufficient || !items.length || items.some(i=>reg.get(root,i.itemId).status!=='已分析'));
      if(unit==='P01-U1' && !insuff && mutateDuringResume) writeFileSync(join(root,pointers.values().next().value),'年度,付款额\n2024,999\n');
      const check={checkId:unit+'-C1',subject:'付款核对',process:'逐笔核对资料',logic:insuff?'缺原始凭证':'已逐笔核对',basis:'项目资料',facts:'本年度付款记录',conclusion:insuff?'insufficient':'refuted',...(insuff?{gap:{资料名:'2024年度付款凭证',期间:'2024',缺什么:'付款凭证及银行回单',找谁要:'财务部'}}:{exclusion:'未发现差异',searchScope:'本年度付款记录'})};
      if(unit==='P01-U1' && !insuff && omitResumedCheck) check.checkId=unit+'-OTHER';
      return done({checks:[check],done:true});
    },
  };
  const run=async()=>{
    try{return await runFlow2S3Service(['--project-root',root,'--run-dir',runDir,'--caller','pi-main','--concurrency','2'],deps,lock);}
    finally{await whenXlsxIdle(join(root,'analysis','疑点清单.xlsx'));await whenXlsxIdle(join(root,'analysis','核查清单.xlsx'));}
  };
  const receive=(n=0)=>{
    const it=items[n]; writeFileSync(join(root,pointers.get(it.itemId)),'年度,付款额\n2024,100\n');
    assert.equal(reg.markRequested(root,it.itemId,{by:'合成测试'}).ok,true); assert.equal(reg.markReceived(root,it.itemId).ok,true);
  };
  return {root,runDir,calls,run,receive,items:()=>items,files:()=>[...pointers.values()]};
}

test('缺料只停受影响单元及其依赖，资料到位后仅续该单元，已完成成果不重做',async(t)=>{
  const f=fixture(t); let r=await f.run();
  assert.equal(r.ok,false); assert.ok(r.gaps.length); assert.deepEqual(f.calls.sort(),['P01-U1','P01-U2']);
  const unchanged=readChecks(f.runDir).get('P01|P01-U2-C1'); f.calls.length=0;
  r=await f.run(); assert.equal(r.ok,false); assert.deepEqual(f.calls,[],'没有新资料就不重复派核查');
  f.receive(); r=await f.run(); assert.equal(r.ok,true); assert.deepEqual(f.calls,['P01-U1','P02-U1']);
  assert.deepEqual(readChecks(f.runDir).get('P01|P01-U2-C1'),unchanged);
  assert.equal([...readJobs(f.runDir).jobs.values()].filter(j=>j.status==='failed').length,0);
  assert.equal([...readJobs(f.runDir).jobs.values()].filter(j=>j.action==='collect-material' && j.status==='blocked').length,0,'恢复解决后收料任务也收尾');
  f.calls.length=0; await f.run(); assert.deepEqual(f.calls,[],'恢复完成后再次续跑不重做');
});

test('同一缺口要求两份资料，部分到位只补读，不提前恢复核查',async(t)=>{
  const f=fixture(t,{multiple:true}); await f.run(); f.calls.length=0;
  f.receive(0); let r=await f.run(); assert.equal(r.ok,false); assert.deepEqual(f.calls,[]);
  f.receive(1); r=await f.run(); assert.equal(r.ok,true); assert.deepEqual(f.calls,['P01-U1','P02-U1']);
});

test('补充资料后仍不足，同一版本只核一次；文件内容变更才再核',async(t)=>{
  const f=fixture(t,{keepInsufficient:true}); await f.run(); f.receive(); f.calls.length=0;
  let r=await f.run(); assert.equal(r.ok,false); assert.deepEqual(f.calls,['P01-U1']);
  f.calls.length=0; r=await f.run(); assert.equal(r.ok,false); assert.deepEqual(f.calls,[]);
  writeFileSync(join(f.root,f.files()[0]),'年度,付款额\n2024,200\n');
  await f.run(); assert.deepEqual(f.calls,['P01-U1']);
});

test('历史缺口未关联资料号时保留缺口，不凭同名或已读状态猜测解阻',async(t)=>{
  const f=fixture(t,{legacy:true}); await f.run(); f.receive(); f.calls.length=0;
  const r=await f.run(); assert.equal(r.ok,false); assert.ok(r.gaps.length); assert.deepEqual(f.calls,[]);
});


test('已分析但没有真实文件指针，不能凭资料名猜测自动解阻',async(t)=>{
  const f=fixture(t,{withoutPointers:true}); await f.run(); f.receive(); f.calls.length=0;
  const r=await f.run(); assert.equal(r.ok,false); assert.deepEqual(f.calls,[]); assert.match(r.gaps[0].reason,/文件指针/);
});

test('续核回执漏原待核检查项时停线，保留原资料不足结论',async(t)=>{
  const f=fixture(t,{omitResumedCheck:true}); await f.run(); f.receive(); f.calls.length=0;
  await assert.rejects(f.run(),/漏待核项/);
  assert.equal(readChecks(f.runDir).get('P01|P01-U1-C1').conclusion,'insufficient');
});

test('续核执行中来源文件变化时停线，不登记与输入版本失配的新结论',async(t)=>{
  const f=fixture(t,{mutateDuringResume:true}); await f.run(); f.receive();
  await assert.rejects(f.run(),/输入文件发生变化/);
  assert.equal(readChecks(f.runDir).get('P01|P01-U1-C1').conclusion,'insufficient');
});

test('收料任务收尾失败后重进，已完成续核的快照入账，不再派发该单元',async(t)=>{
  const f=fixture(t); await f.run();
  const collect=[...readJobs(f.runDir).jobs.values()].find(j=>j.action==='collect-material');
  assert.ok(resolve(collect.payloadRef).startsWith(resolve(f.runDir)+sep));
  const saved=readFileSync(collect.payloadRef); rmSync(collect.payloadRef); f.receive(); f.calls.length=0;
  await assert.rejects(f.run(),/收料任务收尾失败/);
  assert.deepEqual(f.calls,['P01-U1']);
  assert.equal(readChecks(f.runDir).get('P01|P01-U1-C1').conclusion,'insufficient');
  writeFileSync(collect.payloadRef,saved); f.calls.length=0;
  const r=await f.run(); assert.equal(r.ok,true); assert.deepEqual(f.calls,['P02-U1'],'恢复只派此前尚未执行的依赖单元');
  assert.equal(readChecks(f.runDir).get('P01|P01-U1-C1').conclusion,'refuted');
});
