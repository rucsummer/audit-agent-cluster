// C04 最终路径策略（方案 §8）：文件动作的「真实落点」裁决层——参数检查、注册表钩子、底层文件访问
// 三层共用同一实现，替代纯字符串归一（字符串归一对 junction/符号链接逃逸无效，只归一不算过）。
// 口径：
// - 裁决结果 = {ok:true, path, existed} | {ok:false, code, reason}；path 是 realpath 规范路径，
//   消费方必须用返回的 path 落盘，且在打开前一刻调用本函数（调用即复核）。
// - 已存在目标整体 realpath；新文件 realpath 最近存在祖先后与尾巴重组，两侧都重新判定根归属。
// - 拒绝异形路径而非归一：\\?\、\\.\、UNC、ADS（`:` 只允许盘符位）一律拒，避免等价异形绕过比较。
// - deniedRoots 优先于一切允许根；读侧 readRoots 为空 = 仅拒绝名单模式（原件区等外部合法读取面
//   由策略显式给根，不靠默认放行推断）。
// - 参数非法抛 PathPolicyError（调用方 bug），策略拒绝返回结果对象（拒绝是数据不是异常）。
// 已知边界（如实记录）：裁决与打开之间的 TOCTOU 窗口在本机无 OS 级隔离时无法根除（打开前复核只是
// 收敛窗口）；本机 Node realpath 在无链接时不归一大小写（返回输入形），大小写等价由比较层折叠承担，
// 返回路径的大小写不保证是盘上真实形；Windows 目录 junction 不需特权故必测，文件级符号链接建链能力
// 缺失时测试记 blocked。
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { assertCanDispatch } from "./control.mjs";
import { HUMAN_LEDGER_FILE } from "./human-authorization.mjs";

const CASE_FOLD = process.platform === "win32"; // 大小写不敏感卷按小写折叠比较
const fold = (p) => (CASE_FOLD ? p.toLowerCase() : p);

/** 边界感知的包含判定：child === root 或 child 在 root 之内（分隔符边界，相似前缀兄弟目录不误判） */
function within(child, root) {
  const c = fold(resolve(child));
  const r = fold(resolve(root));
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
}

export class PathPolicyError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const invalid = (why) => new PathPolicyError("PATH_INVALID_ARGS", why);

/** 异形路径识别：命中返回原因串，否则 null */
function noncanonicalForm(target) {
  const t = String(target);
  if (t.startsWith("\\\\")) return "UNC/扩展长度前缀（\\\\?\\、\\\\.\\、\\\\host\\share）只接受普通盘符形";
  const rest = /^[A-Za-z]:/.test(t) ? t.slice(2) : t;
  if (rest.includes(":")) return "NTFS 备用数据流（ADS）：冒号只允许出现在盘符位";
  return null;
}

/** realpath 最近存在祖先并与不存在尾巴重组；无任何已落地祖先返回 null */
function realpathNearest(p) {
  let cur = p;
  const tail = [];
  for (let i = 0; i < 200; i++) {
    try {
      const real = realpathSync(cur);
      return { real: tail.length ? join(real, ...tail) : real, existed: tail.length === 0 };
    } catch (e) {
      if (e?.code !== "ENOENT") throw new PathPolicyError("PATH_REALPATH_FAILED", `realpath 失败（${cur}）：${e.message}`);
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    tail.unshift(basename(cur));
    cur = parent;
  }
  return null;
}

/**
 * 最终路径裁决：{target, action: 'read'|'write', projectRoot, readRoots?, writeRoots?, deniedRoots?}
 * → { ok: true, path（realpath 规范形）, existed } | { ok: false, code, reason }
 */
export function authorizeFinalPath({ target, action, projectRoot, readRoots = [], writeRoots = [], deniedRoots = [] } = {}) {
  if (typeof target !== "string" || !target.trim()) throw invalid("target 必填（非空字符串）");
  if (action !== "read" && action !== "write") throw invalid("action 必须是 read/write");
  if (typeof projectRoot !== "string" || !projectRoot.trim()) throw invalid("projectRoot 必填");
  for (const [k, v] of Object.entries({ readRoots, writeRoots, deniedRoots })) if (!Array.isArray(v)) throw invalid(`${k} 必须是数组`);

  const nc = noncanonicalForm(target);
  if (nc) return { ok: false, code: "PATH_NONCANONICAL_FORM", reason: `路径形式不规范（${nc}）→ ${target}` };

  const resolved = resolve(projectRoot, target);
  const deniedHit = (p) => deniedRoots.find((r) => within(p, r));
  const actionAllowed = (p) =>
    action === "write"
      ? writeRoots.some((r) => within(p, r))
      : readRoots.length === 0 || [...readRoots, ...writeRoots].some((r) => within(p, r));

  const d0 = deniedHit(resolved);
  if (d0) return { ok: false, code: "PATH_DENIED", reason: `命中拒绝根（${d0}）→ ${resolved}` };
  if (!actionAllowed(resolved)) {
    if (action === "write" && readRoots.some((r) => within(resolved, r)))
      return { ok: false, code: "PATH_ACTION_NOT_ALLOWED", reason: `目标在只读根内，写拒绝 → ${resolved}` };
    return { ok: false, code: "PATH_ESCAPES_ROOT", reason: `目标越出允许根（相似前缀/.. 逃逸/异盘同构在此拦下）→ ${resolved}` };
  }

  const rp = realpathNearest(resolved);
  if (!rp) return { ok: false, code: "PATH_ESCAPES_ROOT", reason: `没有任何已落地祖先（盘符不存在？）→ ${resolved}` };
  if (action === "read" && !rp.existed) return { ok: false, code: "PATH_NOT_FOUND", reason: `读目标不存在 → ${resolved}` };
  const canonical = rp.real;
  const d1 = deniedHit(canonical);
  if (d1) return { ok: false, code: "PATH_DENIED", reason: `真实落点命中拒绝根（${d1}）→ ${canonical}` };
  if (!actionAllowed(canonical))
    return { ok: false, code: "PATH_LINK_ESCAPE", reason: `字符串归一判内但真实落点在允许根之外（链接/联接逃逸）→ ${resolved} ⇒ ${canonical}` };
  return { ok: true, path: canonical, existed: rp.existed };
}

/**
 * 写者身份断言：复用 control 的实际代次验证（持有者 + 代次 + 停止栅栏，fail-closed）。
 * → { ok: true, lease } | { ok: false, code, reason }
 */
export function assertWriterIdentity({ holder, generation, runDir } = {}) {
  if (typeof holder !== "string" || !holder.trim()) return { ok: false, code: "WRITER_ARGS", reason: "holder 必填（非空字符串）" };
  if (!Number.isSafeInteger(generation) || generation < 1) return { ok: false, code: "WRITER_ARGS", reason: "generation 必须是 ≥1 的整数" };
  if (typeof runDir !== "string" || !runDir.trim()) return { ok: false, code: "WRITER_ARGS", reason: "runDir 必填" };
  let gate;
  try { gate = assertCanDispatch(runDir, holder, { generation }); } catch (e) {
    return { ok: false, code: "WRITER_LEASE_UNREADABLE", reason: `控制记录不可读（fail-closed）：${e.message}` };
  }
  return gate.ok ? { ok: true, lease: gate.lease } : { ok: false, code: "WRITER_IDENTITY_REJECTED", reason: gate.reason };
}

/**
 * run 级标准路径策略（host/工具共用）：
 * 写收敛至项目根；读侧缺省仅拒绝名单模式（外部原件读取面由 extraReadRoots 显式登记）；
 * 控制租约/停止短锁/人工授权账为宿主权威记录，agent 工具面一律禁读禁写。
 */
export function makeRunPathPolicy({ projectRoot, runDir, extraReadRoots = [], extraWriteRoots = [] } = {}) {
  if (typeof projectRoot !== "string" || !projectRoot.trim()) throw invalid("projectRoot 必填");
  if (typeof runDir !== "string" || !runDir.trim()) throw invalid("runDir 必填");
  const root = resolve(projectRoot);
  const run = resolve(runDir);
  return {
    projectRoot: root,
    readRoots: extraReadRoots.map((r) => resolve(r)),
    // P1-c：extraWriteRoots 显式登记的额外写根（如 runDir/中间稿——runner 自有草稿区，修投影写手
    // PATH_ESCAPES_ROOT 预存缺陷）；缺省空＝写收敛项目根，旧行为逐字节不变。deniedRoots 仍优先于一切允许根。
    writeRoots: [root, ...extraWriteRoots.map((r) => resolve(r))],
    deniedRoots: [join(run, "control.json"), join(run, "control.stop-mutex"), join(run, HUMAN_LEDGER_FILE)],
  };
}
