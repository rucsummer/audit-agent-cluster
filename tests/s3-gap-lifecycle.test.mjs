// 真登记管道与隔离主清单；同一夹具的再次登记专门验证更新/恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {acquire} from '../src/control.mjs';
import {acquireProjectRunLock} from '../src/run-lock.mjs';
import {getJob} from '../src/job-ledger.mjs';
import {runFlow2S5} from '../scripts/flow2-s5.mjs';
import * as reg from '../src/materials-registry.mjs';
import {readChecks,registerUnitsFromSnapshots} from '../scripts/flow2-s3.mjs';

const gap = (over={}) => ({资料名:'2024年度付款凭证',期间:'2024',缺什么:'合同A付款凭证及关联发票',找谁要:'被审计单位财务部',...over});
const check = (over={}) => ({checkId:'P01-U1-C1',subject:'付款核对',conclusion:'refuted',facts:{发生额:100},process:'逐笔核对',logic:'现有记录一致',basis:'付款记录',exclusion:'现有记录未发现差异',searchScope:'本年度付款台账',...over});
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'s3-gap-')), root=join(dir,'project'), runDir=join(dir,'run');
  assert.ok(resolve(dir).startsWith(resolve(tmpdir())+ '/'.replace('/',process.platform==='win32'?'\\':'/')));
  mkdirSync(join(root,'deliverables'),{recursive:true}); mkdirSync(join(runDir,'flow2-s3-snaps'),{recursive:true});
  writeFileSync(join(runDir,'.synthetic-run'),'TEST_ONLY gap update/recovery fixture');
  writeFileSync(join(root,'deliverables','programs.json'),JSON.stringify({programs:[{id:'P01',事项名称:'付款核对',责任角色:'business-analyst',前置依赖:[]}]}));
  writeFileSync(join(root,'deliverables','units.json'),JSON.stringify({units:[{unitId:'P01-U1',programId:'P01'}]}));
  assert.equal(acquire(runDir,'pi-main',{caller:'pi-main',flowVersion:'flow-v2',projectRoot:root}).ok,true);
  const lock=acquireProjectRunLock(root,{script:'s3-gap-test',runDir}); reg.init(root);
  t.after(()=>{lock.release();rmSync(dir,{recursive:true,force:true});});
  const register=async (c) => {
    writeFileSync(join(runDir,'flow2-s3-snaps','exec-P01-U1.json'),JSON.stringify({checks:[c],done:true}));
    return registerUnitsFromSnapshots(['--project-root',root,'--run-dir',runDir,'--caller','pi-main','--register-unit','P01-U1'],{now:()=>Date.now()});
  };
  return {root,runDir,register,rec:()=>readChecks(runDir).get('P01|P01-U1-C1'),ledger:()=>readFileSync(join(runDir,'s3-checks.jsonl'),'utf8')};
}

test('同一缺口跨时间、对象键顺序重放，只入队一次', (t)=>{
  const f=fixture(t), request={gap:gap(),programId:'P01',checkId:'C1',source:'S3 核查缺口'};
  const a=reg.enqueueGap(f.root,request,{now:1000});
  const b=reg.enqueueGap(f.root,{...request,gap:Object.fromEntries(Object.entries(request.gap).reverse())},{now:2000});
  assert.equal(b.gapId,a.gapId); assert.equal(b.reused,true); assert.equal(reg.readGapQueue(f.root).length,1);
});

test('同一结论的结构化金额更新必须登记；键顺序变化不重复登记',async(t)=>{
  const f=fixture(t); await f.register(check());
  await f.register(check({facts:{发生额:200,币种:'人民币'}}));
  assert.deepEqual(f.rec().facts,{发生额:200,币种:'人民币'});
  const before=f.ledger(); await f.register(check({facts:{币种:'人民币',发生额:200}})); assert.equal(f.ledger(),before);
});

test('同结论新增反向证据时保留新引用，相同引用重放不重复登记',async(t)=>{
  const f=fixture(t); mkdirSync(join(f.root,'evidence'),{recursive:true});
  writeFileSync(join(f.root,'evidence','a.txt'),'Synthetic source A');
  writeFileSync(join(f.root,'evidence','b.txt'),'Synthetic source B');
  await f.register(check({evidence:[{file:'evidence/a.txt',page:1}]}));
  await f.register(check({evidence:[{file:'evidence/b.txt',page:2}]}));
  assert.deepEqual(f.rec().evidence,[{file:'evidence/b.txt',page:2}]);
  const before=f.ledger(); await f.register(check({evidence:[{page:2,file:'evidence/b.txt'}]}));
  assert.equal(f.ledger(),before);
});

test('已有证否改为资料不足，仍须建立缺口及阻塞任务',async(t)=>{
  const f=fixture(t); await f.register(check()); await f.register(check({conclusion:'insufficient',gap:gap()}));
  const r=f.rec(); assert.ok(r.gapQueueId); assert.equal(reg.readGapQueue(f.root).length,1);
  assert.equal(getJob(f.runDir,r.gapJobId).status,'blocked');
});

test('资料不足的缺口实质变化，更新队列和任务内容，不沿用旧缺口',async(t)=>{
  const f=fixture(t); await f.register(check({conclusion:'insufficient',gap:gap()})); const old=f.rec();
  await f.register(check({conclusion:'insufficient',gap:gap({缺什么:'合同B发票及银行回单'})}));
  const r=f.rec(); assert.equal(r.gap.缺什么,'合同B发票及银行回单'); assert.notEqual(r.gapQueueId,old.gapQueueId);
  assert.notEqual(r.gapJobId,old.gapJobId); assert.equal(getJob(f.runDir,r.gapJobId).status,'blocked');
});

test('缺口未变而事实文字更新，保留原缺口关联，不重复入队',async(t)=>{
  const f=fixture(t); await f.register(check({facts:'已取得台账',conclusion:'insufficient',gap:gap()})); const old=f.rec();
  await f.register(check({facts:'已取得台账和合同',conclusion:'insufficient',gap:gap()}));
  assert.equal(f.rec().gapQueueId,old.gapQueueId); assert.equal(f.rec().gapJobId,old.gapJobId); assert.equal(reg.readGapQueue(f.root).length,1);
});

test('同结论更新仍须终验，缺口被删除时拒绝并保留原账',async(t)=>{
  const f=fixture(t); await f.register(check({conclusion:'insufficient',gap:gap()})); const before=f.ledger();
  await assert.rejects(f.register(check({conclusion:'insufficient',gap:null})),/缺口|资料不足/); assert.equal(f.ledger(),before);
});

test('档案登记绑定真实资料号，但不提升资料到位状态；无效绑定零写入',(t)=>{
  const f=fixture(t), queued=reg.enqueueGap(f.root,{gap:gap(),programId:'P01',checkId:'C1'});
  const item=reg.demand(f.root,{name:'2024年度付款凭证',期间:'2024'}).item;
  assert.equal(reg.markGapProcessed(f.root,queued.gapId,{result:'已落账',itemIds:['M-999']}).ok,false);
  assert.equal(reg.readGapQueue(f.root)[0].status,'待处理');
  assert.equal(reg.markGapProcessed(f.root,queued.gapId,{result:'已落账',itemIds:[item.itemId]}).ok,true);
  const saved=reg.readGapQueue(f.root)[0]; assert.deepEqual(saved.itemIds,[item.itemId]); assert.equal(reg.get(f.root,item.itemId).status,'拟索取');
  assert.equal(reg.markGapProcessed(f.root,'GAP-MISSING',{itemIds:[item.itemId]}).ok,false);
});


test('报告阶段缺口回传真实队列号，重复列示不重复入队',async(t)=>{
  const f=fixture(t), args=['--project-root',f.root,'--run-dir',f.runDir,'--caller','pi-main','--material-gap','2024年度付款凭证|合同A银行回单|doc-extractor|实际收到凭证'];
  const r=await runFlow2S5(args);
  assert.equal(r.reportProduced,false); assert.equal(r.gaps[0].gapQueueId,reg.readGapQueue(f.root)[0].gapId);
  assert.equal(r.gaps[0].itemId,null,'队列号不能冒充已经登记的资料号');
  await runFlow2S5(args); assert.equal(reg.readGapQueue(f.root).length,1);
});
