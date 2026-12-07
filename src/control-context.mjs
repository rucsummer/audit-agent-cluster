// C04 控制上下文、stop 与 resume 协议（方案 §3.3）：
// - createControlContext：宿主侧读租约验证后创建，进程私有标记（WeakSet 对象身份）证明真实性，
//   不对 agent 暴露；字符串 caller/generation 不是授权证明。
// - assertControlContext：每次写前重核持久代次与停止栅栏（每次重读 control.json），
//   进程内标记通过也不能跳过持久状态检查。
// - requestTrustedStop（可信控制通道）：短锁内原子设置停止栅栏并递增代次——不等业务项目长锁，
//   旧代次所有写入口即刻失效，本进程上下文 signal 联动触发。
// - resumeTrustedControl：显式 resume 须可信人工授权（绑定 control.resume 动作 × 本 run × 提议指纹，
//   经 human-authorization 权威记录核验）；恢复后重新构造上下文，不复用旧进程对象。
// 与 control.mjs 分工：control.mjs 是租约原语（acquire/heartbeat/stop/resumeOps 既有语义不动，
// stop 不递增代次是既有口径）；本模块是 C04 新增的可信控制通道——stop 走短锁原子「栅栏+代次」，
// 不等 run-lock 业务长锁（等待人审/交接场景不会双取锁死锁）。
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { readLease, resumeOps, LEASE_FILE } from "./control.mjs";
import { hashAuthorizationTarget, requireTrustedDecision } from "./human-authorization.mjs";

/** resume 授权的绑定目标：同一 run 稳定同值（人看到的提议与核验算的是同一字符串） */
export const resumeActionTarget = (runDir) => `run://${resolve(runDir)}`;

export class ControlContextError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const fail = (code, message) => { throw new ControlContextError(code, message); };

const CONTEXTS = new WeakSet(); // 进程私有标记：对象身份即授权证明，序列化往返即失效
const LOCAL_CONTEXTS = new Map(); // resolve(runDir) → Set<{ctx, controller}>（本进程 signal 联动）
const randomUUIDish = () => `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
/**
 * 创建控制上下文（宿主侧，读租约验证后）：不对 agent 暴露。
 * 停止态不拒创建（持有者身份仍可建），但每次写入前的 assertControlContext 会拒——建对象≠获得写权。
 */
export function createControlContext({ runDir, projectRoot, trustedCaller } = {}) {
  if (typeof runDir !== "string" || !runDir.trim() || typeof trustedCaller !== "string" || !trustedCaller.trim())
    fail("CONTROL_CONTEXT_ARGS", "runDir/trustedCaller 必填");
  const dir = resolve(runDir);
  let lease;
  try { lease = readLease(dir); } catch (e) { fail("CONTROL_LEASE_UNREADABLE", `控制记录不可读（fail-closed）：${e.message}`); }
  if (!lease?.holder) fail("CONTROL_NO_LEASE", "无控制租约：先取得调度权（bind/acquire）再创建控制上下文");
  if (lease.holder !== trustedCaller)
    fail("CONTROL_HOLDER_MISMATCH", `调用方 ${trustedCaller} 不是租约持有者 ${lease.holder}：字符串 caller 不是授权证明，以持久租约为准`);
  const controller = new AbortController();
  const context = Object.freeze({
    holder: trustedCaller, generation: lease.generation, runDir: dir,
    projectRoot: projectRoot ? resolve(projectRoot) : dir,
    signal: controller.signal,
    lockCapability: Object.freeze({ token: randomUUIDish() }), // 不透明能力令牌：仅代表「经本模块创建」
  });
  CONTEXTS.add(context);
  let set = LOCAL_CONTEXTS.get(dir);
  if (!set) { set = new Set(); LOCAL_CONTEXTS.set(dir, set); }
  set.add({ context, controller });
  return context;
}

/**
 * 写前断言：重核持久代次与停止栅栏（每次都重读 control.json——进程内任何标记都不替代持久检查）。
 * 通过返回 {ok:true, lease}；否则抛 ControlContextError（code = FORGED/LOST/STALE/STOPPED/UNREADABLE）。
 */
export function assertControlContext(context) {
  if (!context || typeof context !== "object" || !CONTEXTS.has(context))
    fail("CONTROL_CONTEXT_FORGED", "控制上下文非本模块签发（进程私有标记缺失）：伪造/序列化往返对象不是授权证明");
  let lease;
  try { lease = readLease(context.runDir); } catch (e) { fail("CONTROL_LEASE_UNREADABLE", `控制记录不可读（fail-closed）：${e.message}`); }
  if (!lease?.holder || lease.holder !== context.holder)
    fail("CONTROL_LOST", `调度权已失（当前持有者 ${lease?.holder ?? "无"}，上下文属 ${context.holder}）`);
  if (lease.generation !== context.generation)
    fail("CONTROL_GENERATION_STALE", `控制代次已变化（上下文 generation=${context.generation}，持久 generation=${lease.generation}）：旧代次写入口拒`);
  if (lease.stopped) fail("CONTROL_STOPPED", `已停止：${lease.stopReason ?? "未说明"}（恢复须显式 resume，停止态不随重启/重绑解除）`);
  return { ok: true, lease };
}

/** 停止短锁持有者存活探测：true=活/未知（不偷锁），false=已死（ESRCH，可接管清理） */
function stopMutexHolderAlive(mutexPath) {
  let raw;
  try { raw = readFileSync(mutexPath, "utf-8"); } catch { return true; }
  try {
    const { pid } = JSON.parse(raw);
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "ESRCH" ? false : true;
  }
}

/**
 * 可信停止：短锁内原子「设置停止栅栏 + 递增代次 + 换 token」。不触碰、不等待业务项目长锁（run-lock）。
 * 旧代次写入口即刻全拒（generation fencing）；本进程已签发的上下文 signal 触发。
 * → { ok:true, generation } | { ok:false, code, reason }
 */
export async function requestTrustedStop({ runDir, trustedCaller, reason } = {}) {
  if (typeof runDir !== "string" || !runDir.trim() || typeof trustedCaller !== "string" || !trustedCaller.trim())
    return { ok: false, code: "CONTROL_CONTEXT_ARGS", reason: "runDir/trustedCaller 必填" };
  if (typeof reason !== "string" || !reason.trim()) return { ok: false, code: "CONTROL_CONTEXT_ARGS", reason: "停止原因必填（非空文本）" };
  const dir = resolve(runDir);
  const mutex = join(dir, "control.stop-mutex");
  const deadline = Date.now() + 2000; // 短锁有限等待：永不退化为等业务长锁
  for (;;) {
    let cur;
    try { cur = readLease(dir); } catch (e) { return { ok: false, code: "CONTROL_LEASE_UNREADABLE", reason: e.message }; }
    if (!cur?.holder) return { ok: false, code: "CONTROL_NO_LEASE", reason: "无控制租约" };
    if (cur.holder !== trustedCaller) return { ok: false, code: "CONTROL_HOLDER_MISMATCH", reason: `调度权归 ${cur.holder}，${trustedCaller} 无权停止` };
    if (!Number.isSafeInteger(cur.generation + 1)) return { ok: false, code: "CONTROL_GENERATION_OVERFLOW", reason: "控制代次已达上限，须人工处置" };
    try {
      writeFileSync(mutex, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx" });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") return { ok: false, code: "CONTROL_STOP_LOCK_ERROR", reason: `停止短锁创建失败：${e.message}` };
      if (!stopMutexHolderAlive(mutex)) { try { unlinkSync(mutex); } catch { /* 争用清理失败则下轮重试 */ } continue; }
      if (Date.now() > deadline) return { ok: false, code: "CONTROL_STOP_LOCK_BUSY", reason: "停止短锁争用（活者持有），请重试" };
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    // 短锁内重读再写：持有者身份二次确认后原子落「栅栏+代次」
    const cur = readLease(dir);
    if (!cur?.holder || cur.holder !== trustedCaller) return { ok: false, code: "CONTROL_HOLDER_MISMATCH", reason: "持锁期间所有权已变" };
    const next = {
      ...cur, stopped: true, stopReason: reason,
      generation: cur.generation + 1, token: randomUUIDish(), heartbeatAt: Date.now(),
    };
    const tmp = join(dir, `${LEASE_FILE}.tmp-${process.pid}`);
    writeFileSync(tmp, JSON.stringify(next, null, 2), "utf-8");
    renameSync(tmp, join(dir, LEASE_FILE));
    const back = readLease(dir);
    if (back.generation !== next.generation || back.token !== next.token)
      return { ok: false, code: "CONTROL_STOP_RACED", reason: "停止回写争用失败（他者同时写入），请重试" };
    for (const entry of LOCAL_CONTEXTS.get(dir) ?? []) entry.controller.abort();
    LOCAL_CONTEXTS.delete(dir); // 本进程既有上下文全部随代次失效，不再保留引用
    return { ok: true, generation: next.generation, lease: next };
  } finally {
    try { unlinkSync(mutex); } catch { /* 清理失败留痕待人工，不偷锁 */ }
  }
}

/**
 * 显式恢复（§3.3 重新取得控制）：须可信人工授权（action='control.resume' × 本 run × 本次提议指纹），
 * 核验通过才 resumeOps 并重新构造上下文——不因为租约过期自动解除 stopped，不复用旧进程对象。
 * → { ok:true, context } | { ok:false, code, reason }
 */
export async function resumeTrustedControl({ runDir, projectRoot, trustedCaller, authorizationRef, proposalHash } = {}) {
  if (typeof runDir !== "string" || !runDir.trim() || typeof trustedCaller !== "string" || !trustedCaller.trim())
    return { ok: false, code: "CONTROL_CONTEXT_ARGS", reason: "runDir/trustedCaller 必填" };
  const dir = resolve(runDir);
  let lease;
  try { lease = readLease(dir); } catch (e) { return { ok: false, code: "CONTROL_LEASE_UNREADABLE", reason: e.message }; }
  if (!lease?.holder) return { ok: false, code: "CONTROL_NO_LEASE", reason: "无控制租约" };
  if (lease.holder !== trustedCaller) return { ok: false, code: "CONTROL_HOLDER_MISMATCH", reason: `调度权归 ${lease.holder}，${trustedCaller} 无权恢复` };
  if (!lease.stopped) return { ok: false, code: "CONTROL_NOT_STOPPED", reason: "当前不在停止态：无需恢复（恢复不是取得控制的替代路径）" };
  const auth = requireTrustedDecision({
    runDir: dir, authorizationRef, action: "control.resume",
    targetHash: hashAuthorizationTarget(resumeActionTarget(dir)), proposalHash,
  });
  if (!auth.ok) return { ok: false, code: auth.code, reason: `恢复授权核验未过：${auth.reason}` };
  const r = resumeOps(dir, trustedCaller);
  if (!r.ok) return { ok: false, code: "CONTROL_RESUME_FAILED", reason: r.reason };
  return { ok: true, context: createControlContext({ runDir: dir, projectRoot, trustedCaller }) };
}
