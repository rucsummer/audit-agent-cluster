// 项目级单写者锁与 runDir 级控制租约无关；TTL 不构成旧 runner 已退出的证据。
// PID 只判存活，UUID 才是本地句柄的所有权；PID 复用宁可拒绝，不制造第二写者。
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";

const LOCK_NAME = ".flow2-run.lock";
const localHolders = new Map();
const localHost = hostname();
const refused = (lockPath, reason, owner = {}) => new Error(
  `项目级 runner 互斥拒绝：${lockPath}，PID ${owner.pid ?? "未知"}（${owner.script ?? "未知脚本"}，runDir=${owner.runDir ?? "未知"}），启动于 ${owner.startedAt ?? "未知时间"}：${reason}。同一项目同时只允许一个编排 runner；请人工核实持有者已停止后再清理锁，勿仅凭 TTL 删除。`
);

function readLock(lockPath) {
  let raw;
  try { raw = readFileSync(lockPath, "utf-8"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw refused(lockPath, `锁不可读取（${error.code ?? error.message}），所有权未知`);
  }
  let owner;
  try { owner = JSON.parse(raw); }
  catch { throw refused(lockPath, "锁文件损坏，无法证明旧持有者已退出"); }
  if (!owner || typeof owner !== "object" || Array.isArray(owner)) {
    throw refused(lockPath, "锁所有权未知");
  }
  return { raw, owner };
}

function assertDead(lockPath, owner) {
  // 无 hostname/token 的旧格式可凭本机 ESRCH 接管；已知异地主机绝不探测本机同号 PID。
  if (owner.hostname !== undefined && owner.hostname !== localHost) {
    throw refused(lockPath, "持有者主机不是本机或未知", owner);
  }
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    throw refused(lockPath, "持有者 PID 未知或无效", owner);
  }
  try { process.kill(owner.pid, 0); }
  catch (error) {
    if (error.code === "ESRCH") return;
    throw refused(lockPath, `无法证明持有者已退出（${error.code ?? error.message}）`, owner);
  }
  throw refused(lockPath, "持有者进程仍存活（包括 PID 复用）", owner);
}

function withMutationLock(lockPath, mutate) {
  const mutexPath = `${lockPath}.takeover`;
  const raw = JSON.stringify({ hostname: localHost, pid: process.pid, token: randomUUID() });
  try { writeFileSync(mutexPath, raw, { encoding: "utf-8", flag: "wx" }); }
  catch (error) { throw refused(mutexPath, `锁变更互斥无法取得（${error.code ?? error.message}）`); }
  try { return mutate(); }
  finally {
    // 短互斥也不自动偷锁：强杀/写入失败遗留的未知持有者需人工恢复，不能用 TTL 换安全。
    try {
      if (readFileSync(mutexPath, "utf-8") === raw) unlinkSync(mutexPath);
      else console.error(`[run-lock] 变更互斥所有权已变，保留待人工核实：${mutexPath}`);
    } catch (error) {
      if (error.code !== "ENOENT") console.error(`[run-lock] 变更互斥清理失败，需人工核实：${mutexPath}（${error.message}）`);
    }
  }
}

const ownedBy = (snapshot, token) => snapshot?.owner.token === token
  && snapshot.owner.pid === process.pid && snapshot.owner.hostname === localHost;

/** 同进程链式重入共享本地句柄及唯一 exit 钩子；其他同号 PID/外来 UUID 不是重入。 */
export function acquireProjectRunLock(projectRoot, { script, runDir } = {}) {
  const lockPath = join(projectRoot, LOCK_NAME);
  const key = resolve(lockPath);
  const old = readLock(lockPath);
  const local = localHolders.get(key);
  if (local && ownedBy(old, local.token)) return local.handle;
  local?.retire();
  if (old) assertDead(lockPath, old.owner);

  const token = randomUUID();
  withMutationLock(lockPath, () => {
    const current = readLock(lockPath);
    if (current?.raw !== old?.raw) throw refused(lockPath, "等待变更互斥期间所有权已变", current?.owner);
    if (current) {
      assertDead(lockPath, current.owner);
      // 精确重读包括 UUID/完整旧格式内容；两个接管者不能把后来者的新锁删掉。
      if (readLock(lockPath)?.raw !== current.raw) throw refused(lockPath, "死亡探测期间所有权已变");
      unlinkSync(lockPath);
    }
    try {
      writeFileSync(lockPath, JSON.stringify({ hostname: localHost, pid: process.pid, token,
        script, runDir, startedAt: new Date().toISOString() }), { encoding: "utf-8", flag: "wx" });
    } catch (error) { throw refused(lockPath, `独占创建失败（${error.code ?? error.message}）`); }
    if (current) console.error(`[run-lock] 接管陈旧锁（PID ${current.owner.pid} 已证实 ESRCH）：${lockPath}`);
  });

  let active = true;
  const retire = () => {
    active = false;
    process.removeListener("exit", release);
    if (localHolders.get(key) === holder) localHolders.delete(key);
  };
  const release = () => {
    if (!active) return;
    try {
      if (ownedBy(readLock(lockPath), token)) {
        withMutationLock(lockPath, () => {
          if (ownedBy(readLock(lockPath), token)) unlinkSync(lockPath);
        });
      }
    } catch (error) {
      // I/O/互斥不确定时宁可留锁；手工 release 仍必须卸载本地钩子，不无限积累监听器。
      console.error(`[run-lock] release 未清理锁，需核实后恢复：${lockPath}（${error.message}）`);
    } finally { retire(); }
  };
  const holder = { token, retire, handle: { lockPath, release } };
  localHolders.set(key, holder);
  process.once("exit", release);
  return holder.handle;
}
