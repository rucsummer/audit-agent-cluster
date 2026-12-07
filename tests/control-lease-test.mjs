// 控制权租约 selftest（v0.8.25 P1 flow-v2；B01/B02/G05 + C05 拒绝语义）
// 全 mock（纯文件夹具，零模型）：tmp 租约目录上驱动 acquire/heartbeat/stop/resumeOps/assertCanDispatch。
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquire, heartbeat, release, stop, resumeOps, assertCanDispatch, isStaleGeneration, readLease, LEASE_TTL_MS } from "../src/control.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const t = mkdtempSync(join(tmpdir(), "ctl-"));
const ID = (caller) => ({ caller, flowVersion: "flow-v2" });

// B01：双会话抢权，只有一个得主
const a1 = acquire(t, "pi-A", ID("pi-A"));
ok("首个持有者取得租约 generation=1", a1.ok && a1.lease.generation === 1);
const a2 = acquire(t, "pi-B", ID("pi-B"));
ok("第二持有者无 takeover 被拒（含持有者信息）", !a2.ok && /pi-A/.test(a2.reason));
ok("同持有者重复 acquire = 续租成功（幂等）", acquire(t, "pi-A", ID("pi-A")).ok);

// B02：接管后旧代拒绝
const tk = acquire(t, "pi-B", ID("pi-B"), { takeover: true });
ok("takeover 成功 generation=2", tk.ok && tk.lease.generation === 2);
ok("旧持有者派发被拒（无调度权）", !assertCanDispatch(t, "pi-A").ok);
ok("新持有者派发可行", assertCanDispatch(t, "pi-B").ok);
ok("旧代 generation=1 判 stale（迟到结果只进待核）", isStaleGeneration(t, 1) && !isStaleGeneration(t, 2));

// G05：停止持久化，不随重启/过期解除
const sp = stop(t, "pi-B", "用户明确停止");
ok("当前持有者可停止", sp.ok && sp.lease.stopped);
const g1 = assertCanDispatch(t, "pi-B");
ok("停止后派发拒绝并带原因", !g1.ok && /用户明确停止/.test(g1.reason));
ok("停止态不随时间推移自动解除（心跳过期仍 stopped）",
  !assertCanDispatch(t, "pi-B", { now: Date.now() + LEASE_TTL_MS * 2 }).ok);
ok("非持有者不能恢复", !resumeOps(t, "pi-A").ok);
const rs = resumeOps(t, "pi-B");
ok("持有者显式 resume 解除停止", rs.ok && !rs.lease.stopped);

heartbeat(t, "pi-B");
const stale = assertCanDispatch(t, "pi-B", { now: Date.now() + LEASE_TTL_MS + 1 });
ok("心跳过期持有者本人派发仍可行", stale.ok);
const beforeExpired = readFileSync(join(t, "control.json"));
const a3 = acquire(t, "pi-C", ID("pi-C"), { now: Date.now() + LEASE_TTL_MS * 2 });
ok("过期租约不授予他方调度权且不改原记录", !a3.ok && readFileSync(join(t, "control.json")).equals(beforeExpired));
const explicit = acquire(t, "pi-C", ID("pi-C"), { takeover: true });
ok("明确接管才进入 generation=3", explicit.ok && explicit.lease.generation === 3);

ok("非持有者释放被拒", !release(t, "pi-B").ok);
ok("持有者释放成功", release(t, "pi-C").ok);
ok("释放后即使代次相同也无有效结果写权", isStaleGeneration(t, 3));
const a4 = acquire(t, "pi-D", ID("pi-D"));
ok("释放后新持有者取得 generation=4", a4.ok && a4.lease.generation === 4);
ok("readLease 可回读持有者", readLease(t)?.holder === "pi-D");
ok("同持有者错误 generation 拒派", !assertCanDispatch(t, "pi-D", { generation: 3 }).ok);
ok("同持有者正确 generation 可派", assertCanDispatch(t, "pi-D", { generation: 4 }).ok);

stop(t, "pi-D", "审计人员停止", { now: 1 });
const stoppedToken = readLease(t).token;
const rebound = acquire(t, "pi-D", ID("pi-D"), { now: LEASE_TTL_MS * 3 });
ok("过期同主重绑保留原代次与token", rebound.ok && rebound.lease.generation === 4 && rebound.lease.token === stoppedToken);
ok("过期同主重绑不解除停止且原因保留", rebound.ok && rebound.lease.stopped && rebound.lease.stopReason === "审计人员停止" && !assertCanDispatch(t, "pi-D").ok);
stop(t, "pi-D", "明确停工");
const stoppedTakeover = acquire(t, "pi-E", ID("pi-E"), { takeover: true });
ok("明确接管仍保留停止决定", stoppedTakeover.ok && stoppedTakeover.lease.stopped && stoppedTakeover.lease.stopReason === "明确停工" && !assertCanDispatch(t, "pi-E").ok);
ok("新持有者明确resume才解除停止", resumeOps(t, "pi-E").ok && assertCanDispatch(t, "pi-E").ok);
stop(t, "pi-E", "停止后释放");
release(t, "pi-E");
const afterRelease = acquire(t, "pi-F", ID("pi-F"));
ok("停止后释放再绑定仍保留停止", afterRelease.ok && afterRelease.lease.stopped && afterRelease.lease.stopReason === "停止后释放" && !assertCanDispatch(t, "pi-F").ok);
resumeOps(t, "pi-F");
const beforeRenew = readLease(t);
const renew = acquire(t, "pi-F", ID("pi-F"), { now: Date.now() + LEASE_TTL_MS * 3 });
ok("合法同主长任务续租不换代次", renew.ok && renew.lease.generation === beforeRenew.generation && renew.lease.token === beforeRenew.token);

for (const broken of ["not-json{{", "null", "[]", "{}", '{"version":1,"holder":"pi-X","generation":0}', '{"version":1,"generation":7}']) {
  writeFileSync(join(t, "control.json"), broken);
  let readRefused = false, bindRefused = false;
  try { readLease(t); } catch { readRefused = true; }
  try { bindRefused = !acquire(t, "pi-G", ID("pi-G")).ok; } catch { bindRefused = true; }
  ok(`损坏或未知控制记录拒读 ${broken}`, readRefused);
  ok(`损坏或未知控制记录不重建 ${broken}`, bindRefused && readFileSync(join(t, "control.json"), "utf-8") === broken);
}

const refused = (fn) => { try { return !fn().ok; } catch { return true; } };
const unchanged = (fn) => { const before = readFileSync(join(t, "control.json")); const r = refused(fn); return r && readFileSync(join(t, "control.json")).equals(before); };
const activeRecord = { version: 1, holder: "pi-H", identity: ID("pi-H"), generation: 9, acquiredAt: 1, heartbeatAt: 1, stopped: false, token: "tok-H" };
for (const stopped of [0, 1, "false", null]) {
  writeFileSync(join(t, "control.json"), JSON.stringify({ ...activeRecord, stopped }));
  let readRefused = false;
  try { readLease(t); } catch { readRefused = true; }
  ok(`停止态非布尔 ${JSON.stringify(stopped)} 拒读`, readRefused);
  ok(`停止态非布尔 ${JSON.stringify(stopped)} 拒派`, refused(() => assertCanDispatch(t, "pi-H")));
}
writeFileSync(join(t, "control.json"), JSON.stringify({ ...activeRecord, stopReason: 5 }));
ok("停止原因非文本拒派", refused(() => assertCanDispatch(t, "pi-H")));

const reset = (record = activeRecord) => writeFileSync(join(t, "control.json"), JSON.stringify(record));
for (const bad of ["", "  ", undefined, null, 7]) {
  reset();
  ok(`持有者 ${JSON.stringify(bad) ?? "undefined"} 接管拒绝且不写记录`, unchanged(() => acquire(t, bad, ID("x"), { takeover: true })));
}
for (const identity of ["str", 7, ["pi-I"]]) {
  reset();
  ok(`身份非对象 ${JSON.stringify(identity)} 拒绝且不写记录`, unchanged(() => acquire(t, "pi-I", identity, { takeover: true })));
}
reset();
ok("停止原因非文本拒写", unchanged(() => stop(t, "pi-H", { reason: "x" })));

reset();
ok("墓碑前停止成功", stop(t, "pi-H", "墓碑前停止").ok);
ok("墓碑前释放成功", release(t, "pi-H").ok);
for (const bad of [undefined, null, ""]) {
  const label = JSON.stringify(bad) ?? "undefined";
  ok(`墓碑上缺持有者 ${label} 不能派发`, refused(() => assertCanDispatch(t, bad)));
  ok(`墓碑上缺持有者 ${label} 不能恢复`, unchanged(() => resumeOps(t, bad)));
  ok(`墓碑上缺持有者 ${label} 不能停止`, unchanged(() => stop(t, bad, "x")));
  ok(`墓碑上缺持有者 ${label} 不能心跳`, unchanged(() => heartbeat(t, bad)));
  ok(`墓碑上缺持有者 ${label} 不能释放`, unchanged(() => release(t, bad)));
}
ok("墓碑停止态仍保留", readLease(t).stopped === true && readLease(t).stopReason === "墓碑前停止");
reset({ ...activeRecord, generation: Number.MAX_SAFE_INTEGER });
ok("代次溢出拒绝接管且不写记录", unchanged(() => acquire(t, "pi-J", ID("pi-J"), { takeover: true })));

rmSync(t, { recursive: true, force: true });
console.log(`\ncontrol-lease-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
