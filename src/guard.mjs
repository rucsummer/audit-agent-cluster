// 过程闸：write/edit/bash/read 四类工具调用前的路径拦截（fail-closed）
// 与段末批跑 gates.mjs 分工：出口闸查产物，过程闸查动作——签发类越界写在发生时刻即被拦
// 软引导（P2a，非拦截）：非提取岗 read 原始 PDF 时 console.warn 提示优先 read_parsed——不硬拦（bash 绕行已知接受）。
// 三层拦截口径：
//   ① FORBIDDEN_PATTERNS 禁写+禁读（答案键/评估区）——read 也在拦截面，否则禁读清单对 read 工具形同虚设；
//     FORBIDDEN_WRITE_ONLY 只禁写（审计原件区可读、永远禁写——只读红线）；
//   ② WRITE_PROTECTED_PREFIXES 全员写保护：extracted/ 语料 + project_profile/ 立项档案
//     （审计资料只读红线，2026-10-12 用户裁定：审计资料任何 agent 不得改写）
//   ②的通道口径（fix② 对齐评审 M4 已裁决例外，不新创政策）：project_profile/ 下 suspicions/<疑点id>/
//     真实子路径（疑点卡）write/edit 与 bash 双通道放行；hypothesis_ledger.jsonl / open_questions.md
//     append-only 只许 bash 追加（write/edit 整文件覆盖会破坏只增不改，拦并指路）；其余档案事实归
//     project-scribe（bash 维护），非 scribe 岗双通道拦（⑦）。账本完整性靠 append-only 纪律与 qa 黑板纪律检查兜底。
//   ③ WRITE_ALLOWLIST per-agent 写白名单：verifier→verification/、qa-gatekeeper→qa/、复盘官→复盘/——
//     复核角色不得改写被审件（loader 会丢弃 acceptanceRole: read-only，收敛须靠代码层机制）。
// 已知边界（如实记录）：②只对 write/edit 工具生效；①的 read 拦截靠路径字符串命中，改名目录不兜底。
// ⑤审批面（1.0.0 P1）：write/edit 全员禁写批准/清账/反馈箱/待办；bash 按路径段字符串命中拦截
// （改名绕行不兜底）。残余面（B05 披露）：同机用户自有通用 shell 不在 PathGuard 作用域——
// 提示词与过程闸不是沙箱，审批面的硬约束最终靠"人工确认账 channel=human + 材料版本对账"兜底。
// ④ 复核角色（WRITE_ALLOWLIST 成员）bash 写出拦截：只读承诺的残余面收权（复评 #2 P1）。
// 识别口径：先剔除 heredoc 正文与引号内文字（脚本代码/搜索词里的 > rm .md 不算写），再找
// 重定向与"处在命令位置"的写命令；嵌套 shell（bash -c / cmd /c / eval / | sh）引号内即命令，不剔。
// 残余面如实承认：py 脚本内部 open(...,'w')、xlsx 库写盘等"脚本内间接写"无法静态拦截——本条是"提高门槛"
// 不是"根治"；根治要走 audit-tools.mjs 的 structuredOutput + 后续 nested calls 把工具组合收回闸内。
const WRITE_COMMANDS = [
  { words: ["tee"], why: "tee 写文件" },
  { words: ["mkdir", "md"], why: "建目录" },
  { words: ["rmdir", "rd"], why: "删目录" },
  { words: ["rm", "del", "erase", "deltree", "unlink"], why: "删文件" },
  { words: ["mv", "move", "ren", "rename"], why: "移动/改名" },
  { words: ["cp", "copy", "xcopy", "robocopy"], why: "拷贝覆盖" },
  { words: ["touch", "truncate"], why: "建文件" },
  { words: ["format"], why: "格式化" },
];
const CMD_START = String.raw`(?:^|[;&|(){}\n\`]|\$\(|\s-exec(?:dir)?\s|\s-ok\s)\s*`;
const CMD_PREFIX = String.raw`(?:(?:sudo|env|command|exec|nohup|time|nice|xargs|busybox|then|do|else|elif|if|while|until|!)(?:\s+-\S+)*\s+)*(?:[A-Za-z_]\w*=\S*\s+)*`;
const atCommand = (names, tail = String.raw`(?=\s|$|[;&|)])`) =>
  new RegExp(`${CMD_START}${CMD_PREFIX}(?:\\S*[\\\\/])?(?:${names})(?:\\.exe)?${tail}`, "i");
const BASH_WRITE_PATTERNS = [
  ...WRITE_COMMANDS.map(({ words, why }) => ({ re: atCommand(words.join("|")), why })),
  { re: atCommand("sed|perl", String.raw`\s(?:[^;&|\n]*\s)?(?:-[a-zA-Z]*i|--in-place)`), why: "原地改写（-i）" },
  { re: /(?:^|[\s;&|(])find\s[^;&|\n]*\s-delete\b/i, why: "find 删除" },
];
const TOOL_SCRIPT_WRITE = /xlsx_(write|polish)\.py|publish_readable\.py/i;
const SHELLS = "bash|sh|zsh|dash|ksh|cmd|powershell|pwsh";
const NESTED_SHELL = new RegExp(
  String.raw`(?:^|[\s;&|(\`])(?:\S*[\\/])?(?:${SHELLS})(?:\.exe)?(?=\s)[^;&|\n]*?(?:\s-c\b|\s/[ck]\b|\s-command\b|\s-enc\w*\b|<<)` +
  String.raw`|\|\s*(?:\S*[\\/])?(?:${SHELLS})(?:\.exe)?\b|(?:^|[\s;&|(\`])eval\s`, "i");
const SAFE_REDIRECTS = [/&>>?\s*\/dev\/null(?=$|[\s;&|)])/g, /\d*>>?\s*(?:\/dev\/null|nul)(?=$|[\s;&|)])/gi, /\d*>&\s*(?:\d+|-)/g];

/** 剔除 heredoc 正文（定界符带引号，或正文无 $( / 反引号展开时；展开会真执行，保留待查） */
function stripHeredocs(cmd) {
  const re = /(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][\w.-]*)\1/g;
  let out = "", from = 0, m;
  while ((m = re.exec(cmd))) {
    const nl = cmd.indexOf("\n", re.lastIndex);
    if (nl < 0) break;
    const lines = cmd.slice(nl + 1).split("\n");
    const end = lines.findIndex((l) => l.trim() === m[2]);
    const body = (end < 0 ? lines : lines.slice(0, end)).join("\n");
    const stop = end < 0 ? cmd.length : nl + 1 + (end > 0 ? body.length + 1 : 0) + lines[end].length;
    out += cmd.slice(from, nl + 1) + (m[1] ? "" : substitutions(body).map((x) => `${x}\n`).join(""));
    from = re.lastIndex = stop;
  }
  return out + cmd.slice(from);
}

/** 引号内文字换成占位符；单个无空白无元字符的词保留（'rm' x 仍是 rm），双引号内的 $( / 反引号会执行，原样保留 */
/** 文本里真正会执行的命令替换：$(…)（配平括号）与未转义的反引号段，内部再做引号遮蔽；\` \$ 是字面量不算 */
function substitutions(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") { i++; continue; }
    if (text[i] === "$" && text[i + 1] === "(") {
      let depth = 0, j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === "\\") { j++; continue; }
        if (text[j] === "(") depth++;
        else if (text[j] === ")" && --depth === 0) break;
      }
      out.push(`$(${maskQuotes(text.slice(i + 2, j))})`);
      i = j;
    } else if (text[i] === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== "`") j += text[j] === "\\" ? 2 : 1;
      out.push(`\`${maskQuotes(text.slice(i + 1, j))}\``);
      i = j;
    }
  }
  return out;
}

function maskQuotes(s) {
  let out = "";
  for (let i = 0; i < s.length;) {
    const ch = s[i];
    if (ch === "\\") { out += s.slice(i, i + 2); i += 2; continue; }
    if (ch !== "'" && ch !== '"') { out += ch; i++; continue; }
    let j = i + 1;
    while (j < s.length && s[j] !== ch) j += ch === '"' && s[j] === "\\" ? 2 : 1;
    const inner = s.slice(i + 1, j);
    i = j + 1;
    const subs = ch === '"' ? substitutions(inner) : [];
    out += subs.length ? subs.join(";") : /^[^\s;&|<>()`$]+$/.test(inner) ? inner : "_";
  }
  return out;
}

/** bash 命令的写出命中：返回原因短语，未命中 undefined */
function bashWriteHit(cmd) {
  const raw = String(cmd);
  if (TOOL_SCRIPT_WRITE.test(raw)) return "写出类工具脚本（xlsx/出版链）";
  let s = NESTED_SHELL.test(raw) ? raw.replace(/["']/g, ";") : maskQuotes(stripHeredocs(raw));
  for (const re of SAFE_REDIRECTS) s = s.replace(re, " ");
  if (s.includes(">")) return "输出重定向（> 或 >>）";
  return BASH_WRITE_PATTERNS.find((p) => p.re.test(s))?.why;
}

/** ⑦ project_profile 单写者收敛（评审 M4）：②只拦 write/edit 工具，bash 曾是全员开口——
 *  档案事实源（project_brief/glossary/stakeholders 等）归 project-scribe 维护，其他岗位经 bash 改写无人拦。
 *  口径：非 scribe 岗位的 bash 写命令触及 project_profile/ 时，只放行三类工序性写入——
 *  疑点账本 hypothesis_ledger.jsonl（lane 黑板工序）、open_questions.md（缺口登记）的精确文件名，以及 suspicions/ 的真实子路径。
 *  边界：bash 命令串读写不可静态分离，写模式与路径同现即按写审查——「读档案再重定向到他处」会误拦，
 *  绕行=read 工具读档案 + write 工具写他处；py 脚本内部 open(...,'w') 仍是既有残余面，本条同样只是提高门槛。 */
// R3：受控追加入口核对——必须是 node 对 scripts/ledger-append.mjs 的真实调用，且命令内不得另有
// 对账本文件的直接重定向（"echo ledger-append >> 账本"这类含字样冒充一律拦）。
// 边界如实登记：这是应用层守卫（提高门槛），不是 OS 级隔离——py 脚本内部 open(...,'w')、
// 同机同用户任意代码执行仍是残余面，根治需执行隔离（C04 open-items 同族）。
const LEDGER_APPEND_CALL = /node(?:\.exe)?\s+(?:"[^"]*scripts\/ledger-append\.mjs"|'[^']*scripts\/ledger-append\.mjs'|(?:[^\s"';|&]*[\/\\])?scripts\/ledger-append\.mjs)(?:\s|$)/; // 复核重要项修：scripts/ 前须路径边界（xscripts/ 冒充不匹配）＋尾锚
const LEDGER_DIRECT_REDIRECT = />>?\s*["']?[^\s"';|&]*hypothesis_ledger\.jsonl/;
const LEDGER_WRITE_VERB = /\b(?:cp|mv|tee|dd|install|rsync|ln)\b[^\n]*?hypothesis_ledger\.jsonl/; // 复核重要项修：写动词 targeting 账本（组合命令里 cp/mv/tee 覆盖账本）一律拦，与是否含合法调用脱钩
function ledgerAppendOnlyCall(cmd) {
  const n = norm(cmd);
  if (LEDGER_DIRECT_REDIRECT.test(n) || LEDGER_WRITE_VERB.test(n)) return false; // 直追/写动词到账本＝不算合法入口（组合旁路封死）
  return LEDGER_APPEND_CALL.test(n);
}
/** R3：profile 内相对尾路径的词法解析（. 跳过、.. 回退）——scribe 绕路形态也能核出最终落点是否账本 */
function resolveProfileTail(tail) {
  const out = [];
  for (const p of String(tail).split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}
const PROFILE_WRITE_ALLOW = ["hypothesis_ledger.jsonl", "open_questions.md"];
export function bashProjectProfileReason(agentName, cmd) {
  if (!cmd) return undefined; // R3：scribe 不再全放行——账本 append-only 纪律全员适用（档案维护仍放行，见下）
  const n = norm(cmd);
  if (!n.includes("project_profile")) return undefined;
  const why = bashWriteHit(cmd);
  if (!why) return undefined;
  // 引号内文件名须完整核对，不能把括号/分号后缀截掉后冒充名单；嵌套 shell 引号内仍按命令审查。
  const words = n.match(/"[^"]*"|'[^']*'|[^\s"'`;|&<>()]+/g) ?? [];
  if (NESTED_SHELL.test(String(cmd))) words.push(...(n.replace(/["']/g, " ").match(/[^\s`;|&<>()]+/g) ?? []));
  const targets = words.flatMap((word) => {
    let path = /^["']/.test(word) ? word.slice(1, -1) : word;
    // 写目标也可放在长选项值或组合短选项里，不能因 --target-directory= 或 -at 前缀漏审。
    if (/^--[^=]+=/.test(path)) path = path.slice(path.indexOf("=") + 1);
    else path = path.replace(/^-[a-z]+(?=project_profile(?:\/|$))/i, "");
    const match = /(?:^|\/)project_profile(?:\/(.*))?$/.exec(path);
    return match ? [{ path, tail: match[1] ?? "" }] : [];
  });
  const bad = targets.find(({ path, tail }) => {
    // 根目录自身不能写；完整路径中的 .. 一律拒绝，不先归一以免掩盖穿越。
    if (agentName === "project-scribe") {
      // R3：scribe 档案原权保留（既有路径形态不收紧）；但账本 append-only 纪律全员适用——
      // 任何路径形态（含 .. 绕路）解析到 hypothesis_ledger.jsonl 都必须经受控追加入口。
      return resolveProfileTail(tail) === "hypothesis_ledger.jsonl" && !ledgerAppendOnlyCall(cmd);
    }
    // 根目录自身不能写；完整路径中的 .. 一律拒绝，不先归一以免掩盖穿越。
    if (path.split("/").includes("..")) return true;
    if (tail === "hypothesis_ledger.jsonl" && !ledgerAppendOnlyCall(cmd)) return true; // R3：账本只经受控追加入口（真实 node 调用核对，不是命令串含字样就放行；>> 直追拦）
    if (PROFILE_WRITE_ALLOW.includes(tail)) return false;
    const child = tail.split("/").filter((p) => p && p !== ".");
    return child[0] !== "suspicions" || child.length < 2;
  });
  return bad
    ? `拦截：project_profile/ 档案事实归 project-scribe 维护（评审 M4），${agentName ?? "无抬头调用方"} 经 bash 只允许写 疑点账本/open_questions.md/suspicions/真实子路径（${why}）；指路：账本一律经受控追加入口 scripts/ledger-append.mjs（schema 闸＋msg_id 幂等＋临界区互斥），疑点卡 write/bash 均可 → ${bad.path}`
    : undefined;
}

/** ④复核角色 bash 写拦截：命中写模式返回原因串，否则 undefined（放行只读命令） */
export function bashWriteReason(agentName, cmd) {
  const allow = agentName ? WRITE_ALLOWLIST[agentName] : undefined;
  if (!allow || !cmd) return undefined; // 非复核角色不受④约束
  const why = bashWriteHit(cmd);
  return why ? `拦截：${agentName} 为只读复核角色，bash 写出被禁（${why}）→ 回执与草稿脚本一律用 write 工具写进 ${allow.join("、")} 目录（可建子目录）` : undefined;
}

/** 调用方岗位：取所在会话派发抬头 "[agent: <名> | dispatch: …]"（子会话继承父会话 agent，抬头随之继承）；无抬头为 undefined。
 *  边界（评审 L9 登记）：抬头缺失时③④按放行处理（fail-open）——root/宿主会话无抬头是合法形态，
 *  与"复核岗会话抬头丢失"不可区分，故不能 fail-closed（会误伤宿主）；派发路径抬头由 host agentConfigFor
 *  强制注入，残余风险 = 会话配置被非 host 路径改写。 */
export async function callingAgentName(api, context) {
  if (typeof api?.agent !== "function") return undefined;
  const instructions = (await api.agent(context))?.instructions ?? "";
  return /^\[agent:\s*([^\s|\]]+)/.exec(instructions)?.[1];
}
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import { join, relative, resolve } from "node:path";
import { authorizeFinalPath } from "./final-path-policy.mjs"; // C04：最终路径裁决（注册表钩子层与参数/底层共用同一规则）

export const FORBIDDEN_PATTERNS = [
  "/benchmark/",     // 答案键区（评分卡/基准）
  "/eval/",
  "答案键",
];

// 只禁写、放行读（①的另一半）：审计原件区可读禁写（只读红线）。
export const FORBIDDEN_WRITE_ONLY = ["extracted_archives/", "中间稿/附表-base-原料/"];

// ② 全员写保护前缀（项目根相对 或 绝对路径中的目录段；审计资料只读红线）
export const WRITE_PROTECTED_PREFIXES = ["extracted/", "project_profile/"];

// ⑤ 审批面写保护（1.0.0 P1 flow-v2 B05/F03）：批准/清账/反馈箱/待办只走受控入口
// （runner 代码与人），agent 工具三通道一律禁写——否则"无意见"首行、裁决账、
// handoff 清账都可被业务 agent 伪造出自签批准。匹配用 norm 后小写段。
export const APPROVAL_PROTECTED = [
  "反馈/",                // 反馈箱：首行"无意见"=伪造通过的直接入口
  "盲测_decisions.jsonl", // D-xx 裁决账（findExemption/checkpointCleared 的判定对象）
  "盲测裁决_g1默认.md",    // blind 自裁授权文件（norm 小写后匹配）
  "feedback/handoff-clearance.json", // handoff 清账文件
  "待办/",                // 人工待办目录（confirm-human 的对象，防 agent 伪造人工事项）
  "control.json",        // C04：调度权租约（宿主权威记录，agent 工具面禁写）
  "control.stop-mutex",  // C04：可信停止短锁（伪造/偷锁会击穿停止栅栏原子性）
  "human-authorizations.jsonl", // C04：可信人工授权账（human-authorization.mjs，伪造=自签批准）
  ".synthetic-run",      // R1：合成 run 标记（testOnly 决定的边界声明，agent 伪造=把生产 run 伪装成合成环境）
];

// ⑥（2026-11-15 熔断补刀·案族5例根治）：materials/manifest.json 禁写——manifest 只准 runner 的
// writeManifest 写（主进程代码路径，不经 agent 工具面，零影响）；lane 自建包（P04 U4_write_manifests.py、
// P23-U1/P18 键结构指纹）曾五次造成命名空间冲突停线。detail.jsonl 仍由 lane 落盘（writePack 契约），只拦 manifest。
export const MATERIALS_MANIFEST_GUARD = /manifest[.]json([\s"']|$)/i;  // 行尾或后随空白/引号都算（bash 命令串中间出现也算）

// ③ per-agent 写白名单：只读复核角色的回执目录（评审 M9）。
// 该名单同时是 ④bash 写出拦截的作用域——"只读复核角色" = write 收敛至允许目录 + bash 禁写出。
// 复盘官写范围仅限 复盘/（docs/设计_职责拆分提案.md 2026-10-19 职责拆分裁决：复盘官吸收经验策展）。
export const WRITE_ALLOWLIST = {
  verifier: ["verification/"],
  "qa-gatekeeper": ["qa/"],
  "复盘官": ["复盘/"],
  // P1-c：section-writer（write-only 写手）写范围收敛至 run 草稿区内的本角色部件落点。
  // O3 集成修（2026-12-01）：O3 新增方面节（方案-第三章/aNN.md）与基底独立部件（附表-base-<key>.md，
  // data/cov/matrix/policy 四件归 section-writer）同属 write-only 部件，白名单随部件落点扩齐——
  // 合并时 P1-c 收敛名单只含 T13，O3 新部件被自家写闸拒（fresh run appbase:cov/data 实案）。
  "section-writer": ["中间稿/附表-t13/", "中间稿/附表-t13-drafts/", "中间稿/方案-第三章/", "中间稿/附表-base-"], // drafts＝leaf map 片段落点（2026-12-11 白名单 bug：41 任务被拦实案）
};

const norm = (t) => String(t).replaceAll("\\", "/").toLowerCase();
/** 相对路径前缀命中 或 绝对路径含 "/<前缀>" 目录段（"verification-evil/" 这类同前缀目录不误命中） */
const hitsPrefix = (n, prefixes) => prefixes.find((p) => n.startsWith(p) || n.includes(`/${p}`));

/** 命中禁写清单（①禁读名单 ∪ 只禁写名单）则返回原因串，否则 undefined（放行）。写路径与既有调用方用此口径。 */
export function guardReason(target) {
  if (!target) return undefined;
  const hit = [...FORBIDDEN_PATTERNS, ...FORBIDDEN_WRITE_ONLY].find((f) => norm(target).includes(f));
  return hit ? `拦截：命中禁写清单（${hit}）→ ${target}` : undefined;
}

/** 命中禁读清单（仅①禁读名单）则返回原因串。读路径用此口径——只禁写名单（原件区）放行读。 */
export function guardReadReason(target) {
  if (!target) return undefined;
  const hit = FORBIDDEN_PATTERNS.find((f) => norm(target).includes(f));
  return hit ? `拦截：命中禁读清单（${hit}）→ ${target}` : undefined;
}

/** 原件区 bash 写拦截：命令串触及只禁写名单且带写模式才拒（bash 读写不可分是既有边界，
 *  读原件必须放行——渲染/OCR 都走 bash py 脚本；写原件按既有写模式尽力拦截，脚本内间接写仍是残余面）。 */
function bashWriteOnlyReason(cmd) {
  if (!cmd) return undefined;
  const hit = FORBIDDEN_WRITE_ONLY.find((f) => norm(cmd).includes(f));
  if (!hit) return undefined;
  const why = bashWriteHit(cmd);
  return why ? `拦截：原件区只读（${hit}，2026-10-12 红线），bash 写出被禁（${why}）` : undefined;
}

/** ②′ project_profile 写工具通道对齐（fix② 短期，与⑦ bash 例外同口径）：
 *  suspicions/<疑点id>/ 真实子路径＝岗位自有疑点卡，覆盖语义无害 → 放行（与⑦同口径）；
 *  hypothesis_ledger.jsonl / open_questions.md ＝ append-only 账本 → write/edit 整文件覆盖会破坏
 *  只增不改纪律，拦并指路 bash 追加（⑦已放行该通道）；其余档案事实归 project-scribe（bash 维护），
 *  write 工具全员拦、文案指路。路径穿越（..）拒绝，与⑦同口径。
 *  长期单写者发布接线后本例外与⑦直接追加例外整体退役（单独排批，见 recon_两问题设计分析.md）。 */
export function profileWriteToolReason(target) {
  if (!target) return undefined;
  const n = norm(target);
  const match = /(?:^|\/)project_profile(?:\/(.*))?$/.exec(n);
  if (!match) return undefined;
  if (n.split("/").includes("..")) return `拦截：project_profile/ 路径含 .. 穿越（与⑦同口径拒绝）→ ${target}`;
  const tail = match[1] ?? "";
  const child = tail.split("/").filter((p) => p && p !== ".");
  if (child[0] === "suspicions" && child.length >= 2) return undefined;
  if (PROFILE_WRITE_ALLOW.includes(tail))
    return `拦截：${tail} 为 append-only 账本，write/edit 整文件覆盖会破坏只增不改纪律 → 请经受控追加入口 scripts/ledger-append.mjs（bash 直追与整文件覆盖均已拦，A5）→ ${target}`;
  return `拦截：project_profile/ 档案事实归 project-scribe 维护（评审 M4/M9）→ 指路：账本/open_questions 用 bash 追加（>>）；疑点卡写 suspicions/<疑点id>/（write/bash 均可）→ ${target}`;
}

/** 命中全员写保护（②）则返回原因串；project_profile/ 走②′通道对齐（疑点卡放行/账本指路 bash 追加） */
export function protectedWriteReason(target) {
  if (!target) return undefined;
  const hit = hitsPrefix(norm(target), WRITE_PROTECTED_PREFIXES);
  if (!hit) return undefined;
  if (hit === "project_profile/") return profileWriteToolReason(target);
  return `拦截：审计资料只读红线（${hit}全员写保护，评审 M9/用户裁定）→ ${target}`;
}

/** per-agent 写白名单（③）：白名单角色只允许写各自回执目录 */
export function allowlistReason(agentName, target) {
  const allow = agentName ? WRITE_ALLOWLIST[agentName] : undefined;
  if (!allow || !target) return undefined;
  return hitsPrefix(norm(target), allow)
    ? undefined
    : `拦截：${agentName} 为只读复核角色，写权限收敛至 ${allow.join("、")}（评审 M9）→ ${target}`;
}

/** The same static write checks are used by dispatch preflight and the actual tool hook. */
export function writeFaceReason(agentName, target) {
  return guardReason(target) ?? protectedWriteReason(target) ?? allowlistReason(agentName, target) ?? approvalWriteReason(target) ?? manifestWriteReason(target);
}

/** A section writer may read only generated appendix sources and its appendix part files. */
export function sectionWriterReadReason(target, runDir, projectRoot) {
  if (typeof target !== "string" || !runDir) return "拦截：附表写手缺少运行目录或读取位置";
  const mid = join(resolve(runDir), "中间稿");
  try {
    const verdict = authorizeFinalPath({ target, action: "read", projectRoot: projectRoot ?? resolve(runDir), readRoots: [mid] });
    if (!verdict.ok) return `拦截：附表写手读取受限（${verdict.reason}）`;
    const tail = relative(mid, verdict.path).replaceAll("\\", "/");
    if (/^附表-base-(?:data|matrix7|matrix8)\.md$/.test(tail) ||
        /^附表-base-原料\/(?:data|matrix7|matrix8)-[a-f0-9]{64}\.md$/.test(tail)) return undefined;
  } catch (error) {
    return `拦截：附表写手读取路径非法（${error.message}）`;
  }
  return "拦截：附表写手只能读取本次运行生成的附表原料及部件";
}

/** ⑤审批面写拦截：批准/清账/反馈箱/待办，agent 工具一律禁写（B05/F03） */
export function approvalWriteReason(target) {
  if (!target) return undefined;
  const hit = APPROVAL_PROTECTED.find((p) => norm(target).includes(p));
  return hit ? `拦截：命中审批面写保护（${hit}——批准/清账/反馈箱只走受控入口，B05/F03）→ ${target}` : undefined;
}

/** ⑤bash 通道：命令串含审批面路径段即拒（全员；与①同口径的字符串命中，改名绕行不兜底） */
export function approvalBashReason(cmd) {
  if (!cmd) return undefined;
  const hit = APPROVAL_PROTECTED.find((p) => norm(cmd).includes(p));
  return hit ? `拦截：bash 命令触及审批面（${hit}），禁写（B05）→ ${String(cmd).slice(0, 120)}` : undefined;
}

/** ⑥write/edit 面：materials/manifest.json 禁写（案族5例根治）。detail.jsonl 放行（lane 契约）。 */
export function manifestWriteReason(target) {
  if (!target) return undefined;
  const n = norm(target);
  if (!n.includes('materials/')) return undefined;
  if (MATERIALS_MANIFEST_GUARD.test(n)) return '拦截：materials/manifest.json 只准 runner 造包（lane 自建包案族5例根治；detail.jsonl 可写）';
  return undefined;
}

/** ⑥bash 通道：manifest 造包拦截——lane 自写脚本往 materials/ 写 manifest.json 的通道（案族5例）。
 *  只拦写模式（读放行，复用原件区口径）；runner 不走 bash，零影响。 */
export function manifestBashReason(cmd) {
  if (!cmd) return undefined;
  const n = norm(cmd);
  if (!n.includes('materials/')) return undefined;
  // P04 实案形态：py 脚本收 manifest 路径参数内部写（命令串无 >）——bash 读/写不可判，
  // materials/ 路径与 manifest.json 字样同现一律拦，宁误拦读不漏拦写（读 manifest 走 read 工具，能力无损）
  if (MATERIALS_MANIFEST_GUARD.test(n)) return '拦截：materials/manifest.json 只准 runner 造包（lane 自建包案族5例根治；bash 内读 manifest 请改 read 工具）';
  return undefined;
}

/** C04 最终路径策略接线（注册表钩子层）：write/edit/read 的路径参数过 authorizeFinalPath——
 *  与参数检查层（audit-tools cwd）、底层文件访问层（contact_supervisor 落盘）同一实现。
 *  仅在调用方提供 finalPath 策略（makeRunPathPolicy 产物）时生效；缺省零行为变化。
 *  bash 命令串不做 canonical 归一（不可静态判定），字符串规则层照旧——已知边界如实保留。 */
function finalPathReason(finalPath, action, target) {
  if (!finalPath || !target) return undefined;
  try {
    const r = authorizeFinalPath({ target, action, ...finalPath });
    return r.ok ? undefined : `拦截：最终路径策略 ${r.code}（${r.reason}）`;
  } catch (e) {
    return `拦截：最终路径策略参数非法（fail-closed，${e.message}）→ ${target}`;
  }
}

/** 构造过程闸扩展。③④按调用方岗位生效：显式传 agentName 则固定该岗，否则每次调用时从会话派发抬头取。
 *  pi-durable 的会话只存扩展名、按名回 registry 取实例，会话级另装的同类扩展不会生效——岗位必须调用时现取。
 *  options.finalPath（C04）：makeRunPathPolicy 产物，装配方负责给根；不给则不启用最终路径裁决。 */
export function makePathGuard(agentName, { finalPath, runDir } = {}) {
  return defineExtension({
    name: agentName ? `path-guard:${agentName}` : "path-guard",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const name = call?.name ?? "";
          const args = call?.arguments ?? call?.args ?? {};
          const who = async () => agentName ?? await callingAgentName(api, context);
          if (name === "write" || name === "edit") {
            const target = args.path ?? args.file_path ?? args.filePath;
            const reason = writeFaceReason(await who(), target) ?? finalPathReason(finalPath, "write", target);
            return reason ? { block: reason } : undefined;
          }
          if (name === "read") {
            const target = args.path ?? args.file_path ?? args.filePath;
            const caller = await who();
            const reason = guardReadReason(target) ?? finalPathReason(finalPath, "read", target) ??
              (caller === "section-writer" ? sectionWriterReadReason(target, runDir, finalPath?.projectRoot) : undefined);
            if (reason) return { block: reason };
            // P2a 软引导（不硬拦）：非提取岗 read 原始 PDF/扫描件 → console.warn 提示优先 read_parsed（解析复用层）。
            // 不硬拦的原因：bash 绕行已知接受（解析复用方案 §3 差距表——硬拦只会逼 agent 绕路）；
            // doc-extractor 是解析产层、读原件是本职，豁免。判定用 .pdf 后缀（.md 是解析文本不误报）。
            if (typeof target === "string" && /\.pdf$/i.test(target)) {
              if (caller !== "doc-extractor") {
                console.warn(`[guard] ${caller ?? "未识别岗"} read 原始 PDF/扫描件（${target}）——感知结构化内容优先 read_parsed（l1_text 正文／l2_struct 字段，parse-once 复用）；仅影像核验、无文字层或存疑核对才读原件（软引导不硬拦）`);
              }
            }
            return undefined;
          }
          if (name === "bash") {
            const caller = await who();
            const reason = guardReadReason(args.command) ?? bashWriteOnlyReason(args.command) ?? approvalBashReason(args.command) ?? manifestBashReason(args.command) ?? bashWriteReason(caller, args.command) ?? bashProjectProfileReason(caller, args.command); // ④ 复核角色 bash 写拦截；⑦ project_profile 单写者收敛
            return reason ? { block: reason } : undefined;
          }
          return undefined;
        },
      }),
    ],
  });
}

// registry 级唯一过程闸：①②⑤ 全员生效，③④ 按调用方岗位生效
export const PathGuard = makePathGuard();
