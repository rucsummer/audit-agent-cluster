// Windows真实文件共享锁；验证公开台账写入，不模拟成功或删除旧台账。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {spawn} from 'node:child_process';
import * as reg from '../src/materials-registry.mjs';

async function fixture(t, holdMs) {
  const root=mkdtempSync(join(tmpdir(),'material-atomic-')); assert.ok(resolve(root).startsWith(resolve(tmpdir())+sep));
  reg.init(root); const ledger=join(root,reg.LEDGER_DIR,reg.LEDGER_FILE);
  const helper=join(root,'hold.ps1');
  writeFileSync(helper,'param([string]$Path,[int]$HoldMs)\n$f=[IO.File]::Open($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)\ntry { [Console]::WriteLine("locked"); Start-Sleep -Milliseconds $HoldMs } finally { $f.Dispose() }\n');
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-File',helper,ledger,String(holdMs)],{windowsHide:true});
  const exit=new Promise((resolve,reject)=>{child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(Error('lock helper exit '+code)));});
  exit.catch(()=>{});
  t.after(async()=>{await exit;rmSync(root,{recursive:true,force:true});});
  await new Promise((resolve,reject)=>{child.stdout.once('data',chunk=>String(chunk).includes('locked')?resolve():reject(Error('lock not acquired')));child.once('error',reject);child.once('exit',()=>reject(Error('helper exited before lock')));});
  return {root,ledger,exit};
}

test('Windows短暂读锁解除后原子替换成功，需求只登记一次',{skip:process.platform!=='win32',timeout:15000},async(t)=>{
  const f=await fixture(t,250);
  const result=reg.demand(f.root,{name:'2024年度付款凭证',期间:'2024'});
  assert.equal(result.ok,true); assert.equal(reg.list(f.root).length,1); await f.exit;
});

test('Windows持锁超过预算时如实报错，旧台账保持原字节',{skip:process.platform!=='win32',timeout:15000},async(t)=>{
  const f=await fixture(t,1500),before=readFileSync(f.ledger);
  assert.throws(()=>reg.demand(f.root,{name:'2024年度银行回单',期间:'2024'}),e=>['EPERM','EACCES','EBUSY'].includes(e.code));
  assert.deepEqual(readFileSync(f.ledger),before); await f.exit; assert.equal(reg.list(f.root).length,0);
});
