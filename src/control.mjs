// 停止决定不随重绑、接管或心跳过期解除；恢复须显式 resume。
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export const LEASE_FILE = "control.json";
export const LEASE_TTL_MS = 10 * 60 * 1000; // 心跳仅诊断，不授予接管权。

const leasePath = (runDir) => join(runDir, LEASE_FILE);
const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
const plainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function validLease(lease) {
  if (!plainObject(lease) || lease.version !== 1 || !Number.isSafeInteger(lease.generation) || lease.generation < 1) return false;
  if (lease.stopReason !== undefined && typeof lease.stopReason !== "string") return false;
  const active = nonempty(lease.holder) && nonempty(lease.token) && Number.isFinite(lease.acquiredAt) && Number.isFinite(lease.heartbeatAt)
    && typeof lease.stopped === "boolean" && (lease.identity === undefined || plainObject(lease.identity));
  // 旧版墓碑不写 stopped，缺省即未停止。
  const released = lease.holder === undefined && nonempty(lease.releasedBy) && Number.isFinite(lease.releasedAt)
    && (lease.stopped === undefined || typeof lease.stopped === "boolean");
  return active || released;
}

export function readLease(runDir) {
  let raw;
  try { raw = readFileSync(leasePath(runDir), "utf-8"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error(`控制记录不可读，禁止重建：${error.message}`);
  }
  let lease;
  try { lease = JSON.parse(raw); }
  catch { throw new Error("控制记录损坏，禁止重建或自动恢复"); }
  if (!validLease(lease)) throw new Error("控制记录身份或代次未知，禁止重建或自动恢复");
  return lease;
}

const badHolder = (holder) => nonempty(holder) ? null : { ok: false, reason: "持有者标识缺失或非法，拒绝操作控制记录" };

function writeLease(runDir, lease) {
  if (!validLease(lease)) throw new Error("拒绝写入非法控制记录（持有者、身份、代次或停止态不合法）");
  const tmp = leasePath(runDir) + `.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(lease, null, 2), "utf-8");
  renameSync(tmp, leasePath(runDir));
  const back = readLease(runDir);
  return back && back.generation === lease.generation && back.holder === lease.holder && back.token === lease.token;
}

const newToken = () => `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/** 获取/续租。identity = {caller, flowVersion}。返回 {ok, lease?|reason} */
export function acquire(runDir, holder, identity, { takeover = false, now = Date.now() } = {}) {
  const refused = badHolder(holder);
  if (refused) return refused;
  if (identity !== undefined && !plainObject(identity)) return { ok: false, reason: "调用身份须为对象，拒绝写入控制记录" };
  const cur = readLease(runDir);
  if (cur?.holder === holder) {
    cur.heartbeatAt = now;
    cur.identity = identity ?? cur.identity;
    return writeLease(runDir, cur) ? { ok: true, lease: cur } : { ok: false, reason: "租约回写争用失败（他者同时写入），请重试" };
  }
  if (cur?.holder && !takeover) {
    return { ok: false, reason: `调度权由 ${cur.holder} 持有（${new Date(cur.acquiredAt).toISOString()} 取得，generation=${cur.generation}）；须显式 --takeover 并附人工授权` };
  }
  if (!Number.isSafeInteger((cur?.generation ?? 0) + 1)) return { ok: false, reason: "控制代次已达上限，拒绝接管，须人工处置" };
  const lease = {
    version: 1, holder, identity: identity ?? {},
    generation: (cur?.generation ?? 0) + 1,
    acquiredAt: now, heartbeatAt: now,
    stopped: cur?.stopped ?? false, stopReason: cur?.stopReason,
    token: newToken(),
  };
  return writeLease(runDir, lease) ? { ok: true, lease } : { ok: false, reason: "租约写入争用失败（他者同时写入），请重试" };
}

export function heartbeat(runDir, holder, { now = Date.now() } = {}) {
  if (badHolder(holder)) return badHolder(holder);
  const cur = readLease(runDir);
  if (!cur || cur.holder !== holder) return { ok: false, reason: "非当前持有者，心跳拒绝" };
  cur.heartbeatAt = now;
  return writeLease(runDir, cur) ? { ok: true, lease: cur } : { ok: false, reason: "心跳回写争用失败" };
}

export function release(runDir, holder, { now = Date.now() } = {}) {
  if (badHolder(holder)) return badHolder(holder);
  const cur = readLease(runDir);
  if (!cur || cur.holder !== holder) return { ok: false, reason: "非当前持有者，释放拒绝" };
  // 墓碑保留代次与停止决定，交接不能代替显式恢复。
  const tomb = { version: 1, releasedBy: holder, releasedAt: now, generation: cur.generation, stopped: cur.stopped, stopReason: cur.stopReason };
  if (!validLease(tomb)) throw new Error("拒绝写入非法控制墓碑");
  const tmp = leasePath(runDir) + `.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(tomb), "utf-8");
  renameSync(tmp, leasePath(runDir));
  return { ok: true };
}

/** 用户明确停止（G05）：停止态持久化，restart/迟到事件/租约过期均不自动解除——恢复须 resumeOps 显式调用 */
export function stop(runDir, holder, reason = "用户明确停止", { now = Date.now() } = {}) {
  if (badHolder(holder)) return badHolder(holder);
  if (!nonempty(reason)) return { ok: false, reason: "停止原因须为非空文本" };
  const cur = readLease(runDir);
  if (!cur || cur.holder !== holder) return { ok: false, reason: "非当前持有者，停止拒绝" };
  cur.stopped = true; cur.stopReason = reason; cur.heartbeatAt = now;
  return writeLease(runDir, cur) ? { ok: true, lease: cur } : { ok: false, reason: "停止态回写争用失败" };
}

export function resumeOps(runDir, holder, { now = Date.now() } = {}) {
  if (badHolder(holder)) return badHolder(holder);
  const cur = readLease(runDir);
  if (!cur || cur.holder !== holder) return { ok: false, reason: "非当前持有者，恢复拒绝" };
  if (!cur.stopped) return { ok: true, lease: cur };
  cur.stopped = false; cur.stopReason = undefined; cur.heartbeatAt = now;
  return writeLease(runDir, cur) ? { ok: true, lease: cur } : { ok: false, reason: "恢复态回写争用失败" };
}

export function assertCanDispatch(runDir, holder, { generation } = {}) {
  if (badHolder(holder)) return badHolder(holder);
  const cur = readLease(runDir);
  if (!cur || cur.holder !== holder) return { ok: false, reason: "无调度权（未 bind 或已被接管）" };
  if (generation !== undefined && generation !== cur.generation) return { ok: false, reason: "控制代次已变化，旧代结果只保留待核" };
  if (cur.stopped) return { ok: false, reason: `已停止：${cur.stopReason ?? "未说明"}（恢复须显式 resume，停止态不随重启解除）` };
  return { ok: true, lease: cur };
}

/** 旧代迟到结果判定（B02）：receipt/材料代次与当前租约不符 → 只进待核区 */
export function isStaleGeneration(runDir, generation) {
  const cur = readLease(runDir);
  if (!cur?.holder) return true;
  return generation !== cur.generation;
}
