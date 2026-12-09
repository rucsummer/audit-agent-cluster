// 交付物读写层：把 docs/输出物格式契约.md + docs/索引与编号规范.md 落成代码。
// 列集权威：契约 §②④⑤⑥ + 索引与编号规范 3.3（登记时间/登记方、金额类型标签、来源引用列）。
// 统一经 python openpyxl spawn（显式 utf-8，照 src/gates.mjs 先例）：
//   写出 = scripts/xlsx_write.py → scripts/xlsx_polish.py（实用档润色）→
//          excel-beautify skill 的 verify_xlsx.py（exit 非零即抛——出件链自带机闸）。
// 数据 sheet 铁律（契约总则2）：禁合并、冻结+筛选、斑马纹>20行（polish 侧落地）。
// host 单写者发证（索引与编号规范 3.1 规则1）：mintId 从 索引表.xlsx 读当前流水+1，作废行保留流水不重用。
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PY } from "./py-cmd.mjs";

const HERE = dirname(fileURLToPath(import.meta.url)); // src/
const REPO = join(HERE, "..");
const WRITE_PY = join(REPO, "scripts", "xlsx_write.py");
const POLISH_PY = join(REPO, "scripts", "xlsx_polish.py");
const VERIFY_PY = join(REPO, "tools", "verify_xlsx.py");
const INDEX_REL = "analysis/索引表.xlsx";

// ── 列集（封闭枚举列的值域见 STATUS_ENUMS / CONCLUSION_ENUM / ANALYZED_ENUM / ARRIVAL_ENUM）──
// ② 资料清单（契约 §② + 索引与编号规范 3.1 M-xx 落点 + 3.3 登记列）
export const ASSET_COLUMNS = [
  "资料编号(M-xx)", "资料名称(原始文件)", "类型", "期间/口径",
  "到位状态(已提供/部分提供/已索取-待返回)", "摘要(每份必开卷必写)",
  "已分析(是/否/部分)", "关联程序/疑点", "备注", "登记时间", "登记方(agent/host)",
];
// ④ 疑点清单（契约 §④ 原文列序 + 金额类型标签与分列 = 索引与编号规范 3.3）
export const SUSPICION_COLUMNS = [
  "疑点编号(SUS-xxx)", "标题(事项+异常点)", "疑点怎么来的", "疑点差异(双方+差异值)",
  "详细描述(事实/标准/影响/原因)", "来源程序(P-xx)", "差异类型(数据/合理性/违规违法)",
  "状态(证实/证伪/信息不足/待核)",
  "涉及实体(点名)", "金额类型(记录额/估算/差额/敞口)", "记录额(元)", "估算额(元)",
  "证据定位(文件+位置)", "下一步(资料清单M号/访谈提纲编号)", "核查单链接(CHA=SUS)",
  "登记时间", "登记方(agent/host)",
];
// ⑤ 核查清单总表（契约 §⑤「第 1 页 核查结论总表」列序；每线索一页的核查记录由 extraSheets 分页承载）
// 首列保留机检锚名「核查单号(=疑点号SUS-xxx)」不改契约字面「线索编号」：index-check/rebuildIndexEntries 以此为键
// （§⑤设计纪律：线索号=核查单号，二者同号；复核人列留空归人）
export const CHECK_COLUMNS = [
  "核查单号(=疑点号SUS-xxx)", "线索标题(事项+异常点)", "来源程序", "核查执行人/日期",
  "核查程序摘要", "结论(证实/证伪/信息不足)", "差异类型(数据/合理性/违规违法)", "处置(进问题清单ISS-xxx/关闭/转资料索取M-xxx)", "复核人",
];
// ⑥ 问题清单（契约 §⑥ 原文列序；无定性等级列、无处理意见列；+ 3.3 登记列）
export const ISSUE_COLUMNS = [
  "问题编号(ISS-xxx)", "标题(事项+后果/金额)", "事实(主体+动作+期间+金额,完整句)",
  "标准(制度名称+条款号+条文原文摘录+版本/时效核对结论)",
  "差距(约定/应然vs实际,差多少)",
  "影响(后果;金额类列问题金额+损失/敞口)", "原因(已查实则写;未查实标待查)",
  "差异类型(数据/合理性/违规违法)",
  "来源核查单(CHA号)", "证据定位", "登记时间", "登记方(agent/host)",
];
// 主索引表（索引与编号规范 3.2）
export const INDEX_COLUMNS = ["编号", "类型", "标题(截断)", "状态", "上游号", "下游计数", "所在文件"];

// 封闭枚举（索引与编号规范 3.3：状态字段禁自由文本）
export const STATUS_ENUMS = {
  // 2026-11-30 结论模型统一：人读状态收敛 3 终态（证实/证伪/信息不足）＋过程态（待核/核查中）。
  // 旧值（信息缺失-待资料/信息缺失-待访谈/合理性存疑/证否/资料不足）保留为回放兼容超集——旧冻结产物读侧仍过枚举闸，
  // 新映射只产 3 态值；finding 合理性身份走「差异类型」列，不再占状态枚举（闸只扩面不减）。
  suspicion: ["证实", "证伪", "信息不足", "待核", "作废", "信息缺失-待资料", "信息缺失-待访谈", "合理性存疑"],
  conclusion: ["证实", "证伪", "信息不足", "核查中", "证否", "资料不足", "合理性存疑"],
  analyzed: ["是", "否", "部分"],
  arrival: ["已提供", "部分提供", "已索取-待返回", "作废"],
  amountKind: ["记录额", "估算", "差额", "敞口"],
};

// 本函数是 spawnSync 同步 + stdin 喂 payload + maxBuffer 16MB，
// 与 py-spawn.mjs 共享件（异步 + 捕获输出合并文本）语义差距大，不并入（复评 P3a）。
const py = (pyScript, args, input) => {
  const p = spawnSync(PY.cmd, [...PY.args, pyScript, ...args], {
    encoding: "utf-8", maxBuffer: 16 * 1024 * 1024, input,
  });
  return p;
};

/** 通用 xlsx 首 sheet → 行对象数组（表头对齐；utf-8 显式） */
export function readSheetRows(xlsxPath) {
  if (!existsSync(xlsxPath)) return [];
  const script = [
    "import sys,json,openpyxl",
    "wb=openpyxl.load_workbook(sys.argv[-1],read_only=True)",
    "ws=wb[wb.sheetnames[0]]",
    "rows=list(ws.iter_rows(values_only=True))",
    "hdr=[str(h).strip() if h is not None else '' for h in rows[0]]",
    "out=[{hdr[i]:(None if v is None else v) for i,v in enumerate(r) if i<len(hdr) and hdr[i]} for r in rows[1:] if any(v is not None for v in r)]",
    "print(json.dumps(out,default=str))", // ensure_ascii 默认 True：ASCII 转义输出，免疫 Windows 控制台 GBK 码页（2026-11-18 实测 GBK 字节按 utf-8 解码全毁成 U+FFFD）
  ].join("\n");
  const p = py("-c", [script, xlsxPath]);
  if (p.status !== 0) throw new Error(`readSheetRows ${xlsxPath} 失败: ${(p.stderr || p.stdout || "").slice(-300)}`);
  return JSON.parse(p.stdout);
}

/** 写 sheet → polish → verify_xlsx.py 机闸（exit 非零即抛，fail-closed 出件链）。
 *  进程内互斥（2026-11-15 熔断修复第一刀）：S3 主循环 registerChecks 与 scribe-auto 归档、
 *  断点续跑重放会在同一进程内并发写同一 xlsx（openpyxl 读写同文件竞态→文件被半写/锁占用，
 *  表现为间歇性 write/polish/verify 失败即 p6 第 10/14/18/20 起「假 flake」）。
 *  串行化后此类停线物理消失。跨进程竞态（另起 node 写同文件）仍靠文件锁兜底：写前探测 .lock。 */
const _xlsxGate = new Map(); // absPath → Promise 链尾
async function writeAndGate(absPath, sheet, columns, rows, { append = false, extraSheets = undefined } = {}) {
  const run = async () => {
    const payload = JSON.stringify({ path: absPath, sheet, columns, rows, append, ...(extraSheets?.length ? { extraSheets } : {}) });
    let p = py(WRITE_PY, [], payload);
    if (p.status !== 0) throw new Error(`xlsx_write 失败: ${(p.stderr || p.stdout || "").slice(-400)}`);
    p = py(POLISH_PY, [absPath]);
    if (p.status !== 0) throw new Error(`xlsx_polish 失败: ${(p.stderr || p.stdout || "").slice(-400)}`);
    p = py(VERIFY_PY, [absPath]);
    if (p.status !== 0) {
      throw new Error(`verify_xlsx FAIL（出件链机闸）: ${absPath}\n${(p.stdout + p.stderr).slice(-800)}`);
    }
    return absPath;
  };
  // 串行链：同文件的写请求排队执行（跨调用方对齐）
  const prev = _xlsxGate.get(absPath) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(run);
  _xlsxGate.set(absPath, next);
  try { return await next; } finally { if (_xlsxGate.get(absPath) === next) _xlsxGate.delete(absPath); }
}

/** 等某文件的写闸链排空（测试与收口用：writeHumanFiles 火忘写法下保证 xlsx 落盘完成的确定性闸，2026-11-18 A2） */
export const whenXlsxIdle = async (absPath) => { let tail; while ((tail = _xlsxGate.get(absPath))) await tail.catch(() => {}); };

const rowsOf = (rows, columns) => rows.map((r) => columns.map((c) => r[c] ?? null));

export const write资料清单 = (rows, { root = ".", 工作版 = false } = {}) =>
  writeAndGate(join(root, "analysis", 工作版 ? "资料清单_工作版.xlsx" : "资料清单.xlsx"),
    "资料清单", ASSET_COLUMNS, rowsOf(rows, ASSET_COLUMNS));
export const write疑点清单 = (rows, { root = "." } = {}) =>
  writeAndGate(join(root, "analysis", "疑点清单.xlsx"), "疑点清单", SUSPICION_COLUMNS, rowsOf(rows, SUSPICION_COLUMNS));
export const write核查清单 = (rows, { root = ".", extraSheets = [] } = {}) =>
  writeAndGate(join(root, "analysis", "核查清单.xlsx"), "核查结论总表", CHECK_COLUMNS, rowsOf(rows, CHECK_COLUMNS), { extraSheets });
export const write问题清单 = (rows, { root = "." } = {}) =>
  writeAndGate(join(root, "analysis", "问题清单.xlsx"), "问题清单", ISSUE_COLUMNS, rowsOf(rows, ISSUE_COLUMNS));
export const write索引表 = (rows, { root = "." } = {}) =>
  writeAndGate(join(root, INDEX_REL), "索引表", INDEX_COLUMNS, rowsOf(rows, INDEX_COLUMNS), { append: false });

// ── host 单写者发证（索引与编号规范 3.1）：读 索引表.xlsx（+目标清单现物）当前流水，+1 顺发；
//    作废行保留原号不重用（取 max+1 天然满足）。CHA=SUS 同号，不发新号。
const SERIAL = { SUS: /SUS-(\d+)/, ISS: /ISS-(\d+)/, M: /M-(\d+)/, INT: /INT-.+-(\d+)$/ };
// H2（评审）：同进程内连续发证（run-s5 循环 mint 后集中落盘）会读不到在途编号→重号；
// 进程内已发号登记 MINTED，取 max(盘面, 在途)+1；资料清单_工作版.xlsx 也是 M 号落点，纳入扫描
const MINTED = new Map();
export function mintId(kind, { root = "." } = {}) {
  const re = SERIAL[kind];
  if (!re) throw new Error(`mintId: 未知编号族 ${kind}（合法：SUS/ISS/M/INT）`);
  let max = 0;
  for (const f of [join(root, INDEX_REL), join(root, "analysis", "疑点清单.xlsx"),
    join(root, "analysis", "问题清单.xlsx"), join(root, "analysis", "资料清单.xlsx"),
    join(root, "analysis", "资料清单_工作版.xlsx")]) {
    if (!existsSync(f)) continue;
    try {
      for (const row of readSheetRows(f)) {
        const id = String(row["编号"] ?? row["疑点编号(SUS-xxx)"] ?? row["问题编号(ISS-xxx)"] ?? row["资料编号(M-xx)"] ?? "");
        const m = id.match(re);
        if (m) max = Math.max(max, parseInt(m[1], 10));
      }
    } catch { /* 单文件读失败不阻塞发证，索引表+其余文件兜底 */ }
  }
  const next = Math.max(max, MINTED.get(kind) ?? 0) + 1;
  MINTED.set(kind, next);
  const pad = kind === "M" ? 2 : 3;
  return `${kind}-${String(next).padStart(pad, "0")}`;
}

/** 访谈提纲序号：INT-<部门>-x 的 x = 该部门既有份数+1（host 登记口径） */
export function nextInterviewSeq(dept, { root = "." } = {}) {
  const dir = join(root, "analysis", "访谈提纲");
  let n = 0;
  if (existsSync(dir)) {
    for (const f of readdirSync(dir)) {
      const m = f.match(new RegExp(`^INT-${dept.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)`));
      if (m) n = Math.max(n, parseInt(m[1], 10));
    }
  }
  return n + 1;
}

// ── 索引表同步（索引与编号规范 3.2）：按各清单当前内容整体刷新主索引表
// entries: [{ 编号, 类型, 标题, 状态, 上游号, 下游计数, 所在文件 }]
export function syncIndexTable(entries, { root = "." } = {}) {
  const rows = entries.map((e) => ({
    "编号": e.编号, "类型": e.类型, "标题(截断)": String(e.标题 ?? "").slice(0, 60),
    "状态": e.状态, "上游号": e.上游号 ?? "", "下游计数": e.下游计数 ?? 0, "所在文件": e.所在文件,
  }));
  write索引表(rows, { root });
  return rows.length;
}

// C09 索引补强：ISS 行的下游计数 = 盘上实际存在的底稿件数 + 证据目录（有=1）——
// 让「入清单但无底稿/无证据」在索引层直接可见（闭合断链不藏在 0 后面）。
function countIssueDownstream(root, id) {
  let n = 0;
  for (const dir of [join(root, "analysis", "底稿"), join(root, "working_papers")]) {
    if (existsSync(dir)) for (const f of readdirSync(dir)) if (f.includes(id)) n++;
  }
  if (existsSync(join(root, "evidence", id))) n++;
  return n;
}

// 从各清单 xlsx 重建索引表条目（runner 收口用：以盘上现物为准，单一权威）
export function rebuildIndexEntries({ root = "." } = {}) {
  const entries = [];
  const push = (file, idKey, type) => {
    const p = join(root, "analysis", file);
    if (!existsSync(p)) return;
    for (const row of readSheetRows(p)) {
      const id = String(row[idKey] ?? "");
      if (!id || id === "None") continue;
      entries.push({
        编号: id, 类型: type,
        标题: row["标题(事项+异常点)"] ?? row["资料名称(原始文件)"] ?? row["疑点标题"] ?? row["线索标题(事项+异常点)"] ?? row["标题(事项+后果/金额)"] ?? "",
        状态: String(row["状态(证实/证伪/信息不足/待核)"] ?? row["状态(证实/证伪/信息缺失-待资料/信息缺失-待访谈)"] ?? row["到位状态(已提供/部分提供/已索取-待返回)"] ?? row["结论(证实/证伪/信息不足)"] ?? row["结论(证实/证否/资料不足)"] ?? row["结论(证实/证否)"] ?? ""), // 新3态列头优先，旧列头兜底（2026-11-30 结论模型统一）
        上游号: String(row["来源程序(P-xx)"] ?? row["来源核查单(CHA号)"] ?? row["来源程序"] ?? row["关联程序/疑点"] ?? ""),
        下游计数: type === "ISS" ? countIssueDownstream(root, id) : 0, 所在文件: `analysis/${file}`,
      });
    }
  };
  push("资料清单.xlsx", "资料编号(M-xx)", "M");
  push("资料清单_工作版.xlsx", "资料编号(M-xx)", "M");
  push("疑点清单.xlsx", "疑点编号(SUS-xxx)", "SUS");
  push("核查清单.xlsx", "核查单号(=疑点号SUS-xxx)", "CHA");
  push("问题清单.xlsx", "问题编号(ISS-xxx)", "ISS");
  return entries;
}
