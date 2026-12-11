// 资料清单人读投影＋出口闸（2026-11-28 用户裁定：S1 资料清单必须人读合格，"以后跑出来就要合格"）。
// 单一规则源：渲染器（scripts/render-materials-xlsx.mjs）与测试都从本模块取投影/闸规则，禁另造旁路。
// 权威规范：docs/sop/交付物写作规范.md「S1 资料清单人读出口闸」节＋docs/输出物格式契约.md §②。
// 边界：本模块只做**显示层**投影与机检——主清单（资料清单/主清单.json）机器账语义一字不动，
// 严格去重规则（未知期间不与已知期间合并）不动；双登记在机器附录 sheet 全量保留供溯源。
import { displayStatus } from "./materials-registry.mjs";
import { cleanDisplay } from "./human-language.mjs";

export const SUMMARY_PLACEHOLDER = "待分析后补充"; // S1 诚实占位：分析未跑，摘要不得空白假象（业务语言，禁内部阶段代号——实测复核 P2 修）
export const HUMAN_GATE_CODE = "MATERIALS_HUMAN_GATE";
// 契约十列（与《输出物格式契约》§② 一致；itemId 机读尾列＝末列，机器全量投影退附录 sheet）
export const LIST_HEADERS = ["序号", "资料名称(原始文件)", "类型", "期间/口径", "到位状态", "摘要", "已分析", "关联程序/疑点", "备注", "itemId"];
export const SHEET_MAIN = "资料清单";
export const SHEET_APPENDIX = "机器附录";

const PROVIDED = new Set(["已到位", "已读", "已分析"]);
const STATUS_RANK = { 已到位: 1, 已读: 2, 已分析: 3 };
const HUMAN_STATUS = new Set(["已提供", "拟索取", "已索取-待返回"]); // 主表到位状态只许人读词
const EXT_RE = /\.[A-Za-z0-9]{1,5}$/;
const SEP_RE = /[\\/]/;

const isPathName = (name) => SEP_RE.test(String(name ?? ""));
const stripRoot = (name) => String(name).replace(/^资料[\\/]/, "");
const basenameOf = (name) => String(name).split(/[\\/]/).pop();
const stemOf = (name) => { let b = basenameOf(name); let n = 0; while (EXT_RE.test(b) && n++ < 4) b = b.slice(0, b.lastIndexOf(".")); return b; }; // 循环剥尾部扩展名（.pdf.pdf 双扩展名实案）
const subdirOf = (name) => { const parts = stripRoot(name).split(/[\\/]/); return parts.length > 1 ? parts[0] : ""; };
const nonempty = (v) => v !== null && v !== undefined && String(v).trim() !== "";

/** 已提供条目按同名分组；组内已知期间/类型至多各一种才可合并显示（身份冲突保留多行，与严格去重同精神）。
 *  投影与闸共用本函数——闸不是同义反复：它验渲染器确实按本规则出厂（防旁路/回归）。 */
export function groupProvided(items) {
  const groups = [];
  const byName = new Map();
  for (const it of items) {
    if (!PROVIDED.has(it.status)) continue;
    let g = byName.get(it.name);
    if (!g) { g = { name: it.name, members: [] }; byName.set(it.name, g); groups.push(g); }
    g.members.push(it);
  }
  for (const g of groups) {
    const periods = new Set(g.members.map((m) => m.期间).filter(nonempty));
    const types = new Set(g.members.map((m) => m.类型).filter(nonempty));
    g.mergeable = periods.size <= 1 && types.size <= 1;
    // 代表条目＝显示字段最富者（期间/类型/摘要/备注非空计数），同分取后登记者（agent 登记晚于直登）
    const score = (m) => [m.期间, m.类型, m.summary, m.note].filter(nonempty).length;
    g.rep = g.members.reduce((best, m) => (score(m) >= score(best) ? m : best), g.members[0]);
    g.top = g.members.reduce((best, m) => ((STATUS_RANK[m.status] ?? 0) >= (STATUS_RANK[best.status] ?? 0) ? m : best), g.members[0]);
    g.期间 = g.members.map((m) => m.期间).find(nonempty) ?? "";
    g.类型 = g.members.map((m) => m.类型).find(nonempty) ?? "";
    g.summary = g.members.map((m) => m.summary).find(nonempty) ?? "";
    g.notes = [...new Set(g.members.map((m) => m.note).filter(nonempty))];
    g.links = {
      programs: [...new Set(g.members.flatMap((m) => m.links?.programs ?? []))],
      issues: [...new Set(g.members.flatMap((m) => m.links?.issues ?? []))],
    };
  }
  return groups;
}

const analyzedFlag = (status) => (status === "已分析" ? "是" : status === "已读" ? "部分" : "否");
const linksJoined = (links) =>
  [...(links?.programs ?? []), ...(links?.issues?.length ? [`疑点：${links.issues.join("、")}`] : [])].join("、");

/** 人读主表投影：已提供区（一物理文件一行，双登记合并显示）在前，拟索取区在后；序号连续。
 *  业务名称＝去路径去扩展名；同名冲突保留子目录前缀消歧。类型＝agent 登记值，缺则子目录名；
 *  期间＝登记值（S1 可得者必填实，不可得留空不编造）；摘要＝分析摘要，S1 未分析诚实标占位。 */
export function projectHumanRows(items) {
  const groups = groupProvided(items);
  // 消歧：统计所有已提供显示名（含不可合并组的逐成员行），冲突者回退「子目录/词干」
  const displayOf = (name) => (isPathName(name) ? stemOf(name) : String(name));
  // 消歧回退名不得重新引入路径分隔符（G2）：子目录/扩展名进括号
  const fallbackOf = (name) => {
    if (!isPathName(name)) return String(name);
    const sub = subdirOf(name);
    const stem = stemOf(name);
    if (sub) return `${stem}（${sub}）`;
    const b = basenameOf(name);
    const ext = EXT_RE.test(b) ? b.slice(b.lastIndexOf(".") + 1) : "";
    return ext ? `${stem}（${ext}）` : stem;
  };
  const count = new Map();
  const units = [];
  for (const g of groups) {
    if (g.mergeable) units.push({ name: g.name, rep: g.rep, group: g });
    else for (const m of g.members) units.push({ name: m.name, rep: m, group: null, member: m });
  }
  for (const u of units) { const d = displayOf(u.name); count.set(d, (count.get(d) ?? 0) + 1); }
  const rows = [];
  for (const u of units) {
    const g = u.group;
    const src = g ?? u.member;
    const disp = count.get(displayOf(u.name)) > 1 ? fallbackOf(u.name) : displayOf(u.name);
    const 类型 = (g ? g.类型 : src.类型) || (isPathName(u.name) ? subdirOf(u.name) : "");
    const 期间 = g ? g.期间 : (src.期间 ?? "");
    const summary = cleanDisplay((g ? g.summary : src.summary) || "") || SUMMARY_PLACEHOLDER;
    const notes = (g ? g.notes : [src.note].filter(nonempty)).map((n) => cleanDisplay(n));
    const links = g ? g.links : src.links;
    rows.push([rows.length + 1, disp, 类型, 期间, displayStatus(src.status ?? (g ? g.top.status : "已到位")),
      summary, analyzedFlag(g ? g.top.status : src.status), linksJoined(links), notes.join("；"), (g ? g.rep : src).itemId]);
  }
  for (const it of items) {
    if (PROVIDED.has(it.status)) continue;
    rows.push([rows.length + 1, it.name, it.类型 ?? "", it.期间 ?? "", displayStatus(it.status),
      it.summary ?? "", analyzedFlag(it.status), linksJoined(it.links), it.note ?? "", it.itemId]);
  }
  return { rows, groups };
}

// ── 按业务类聚合（2026-11-29 用户裁定：主表按类聚合不 inflate 件数，明细退「文件明细」sheet）──
// 通用机制：按（类型＋子目录）聚合，非硬编码项目词。子目录＝业务类天然边界（劳动合同/结算单/投标文件…）；
// 根目录散件（无子目录）各自一行（台账/参照件等独立业务件）。同类≥2 件聚合成「<子目录名>N份」一行，
// 件数＝物理文件数（双登记合并后），不 inflate；逐份明细与摘要在「文件明细」sheet 全量保留。
export const SHEET_DETAIL = "文件明细";
const CLASS_PUNCT = "，。；、：）)";
/** 串组最长公共前缀，截到最后一个标点（不含尾标点）；不足 4 字返回空（不硬凑半截话）。 */
function commonNote(strings) {
  const arr = strings.filter(nonempty);
  if (arr.length < 2) return "";
  let prefix = arr[0];
  for (const s of arr.slice(1)) {
    let i = 0;
    while (i < prefix.length && i < s.length && prefix[i] === s[i]) i++;
    prefix = prefix.slice(0, i);
    if (!prefix) return "";
  }
  let cut = -1;
  for (const ch of CLASS_PUNCT) cut = Math.max(cut, prefix.lastIndexOf(ch));
  const head = cut >= 0 ? prefix.slice(0, cut) : prefix;
  return head.trim().length >= 4 ? head.trim() : "";
}
const subdirOfItem = (it) => (isPathName(it?.name) ? subdirOf(it.name) : "");

/** 主表聚合投影：已提供区按业务类聚合（子目录≥2 件一行），根目录散件与拟索取区逐行；序号连续。
 *  返回 {rows, classes}；classes 记录每个聚合类的成员 itemId 与件数（供闸对账不 inflate）。
 *  逐文件人读投影（projectHumanRows）原样进「文件明细」sheet，本函数只改主表显示层，机器账不动。 */
export function aggregateMainRows(items) {
  const { rows: detailRows } = projectHumanRows(items);
  const byId = new Map(items.map((i) => [i.itemId, i]));
  const provided = detailRows.filter((r) => r[4] === "已提供");
  const demand = detailRows.filter((r) => r[4] !== "已提供");
  const buckets = new Map(); // key=类型\0子目录 → {subdir, rows:[]}
  const singles = [];
  const classes = [];
  for (const r of provided) {
    const sub = subdirOfItem(byId.get(r[9]));
    if (!sub) { singles.push(r); classes.push({ name: r[1], subdir: "", count: 1, memberIds: [r[9]], aggregated: false }); continue; } // 根目录散件：独立业务件，各自一行
    const key = `${r[2]}\u0000${sub}`;
    if (!buckets.has(key)) buckets.set(key, { subdir: sub, rows: [] });
    buckets.get(key).rows.push(r);
  }
  const classRows = [];
  for (const { subdir, rows } of buckets.values()) {
    if (rows.length === 1) { singles.push(rows[0]); classes.push({ name: rows[0][1], subdir, count: 1, memberIds: [rows[0][9]], aggregated: false }); continue; }
    const n = rows.length;
    const name = `${subdir}${n}份`;
    const 类型 = rows[0][2];
    const 期间 = [...new Set(rows.map((r) => r[3]).filter(nonempty))].join("、");
    const summary = `共${n}份，逐份摘要见「文件明细」表`;
    const flags = rows.map((r) => r[6]);
    const analyzed = flags.every((f) => f === "是") ? "是" : flags.some((f) => f === "是" || f === "部分") ? "部分" : "否";
    const links = [...new Set(rows.map((r) => r[7]).filter(nonempty))].join("、");
    const note = commonNote(rows.map((r) => r[8]));
    const repId = rows[0][9];
    classRows.push([0, name, 类型, 期间, "已提供", summary, analyzed, links, note, repId]);
    classes.push({ name, subdir, count: n, memberIds: rows.map((r) => r[9]), aggregated: true });
  }
  // 主表已提供区＝聚合类行＋根目录散件（保持明细原序：散件按其在明细中的位置）
  const providedMain = [...classRows, ...singles];
  const rows = [...providedMain, ...demand].map((r, i) => [i + 1, ...r.slice(1)]);
  return { rows, classes, detailRows };
}
/** S1 资料清单人读出口闸（fail-closed）。入参＝主清单外发条目＋回读后的主表/文件明细/机器附录网格（含表头行）。
 *  返回 {pass, issues:[{rule, where, detail}]}；渲染器不过闸即销毁 tmp 件不出厂。
 *  G1 表头契约｜G2 业务名称（非路径/非扩展名）｜G3 主表按类聚合不 inflate＋明细一物理文件一行
 *  G4 类型/期间可得必填实（投影无丢失）｜G5 机器列退末列/附录（状态只许人读词、附录全量双登记）
 *  G6 摘要诚实（占位或真摘要，不得空白）｜G7 拟索取理由非空且逐字。
 *  主表聚合规则单源 aggregateMainRows；闸独立重算比对，验渲染器确实按规则出厂（防旁路/回归）。 */
export function materialsHumanGate({ items, mainGrid, detailGrid, appendixGrid }) {
  const issues = [];
  const add = (rule, where, detail) => issues.push({ rule, where, detail });
  const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // G1 表头（三 sheet 同契约十列）
  for (const [label, grid] of [["主表", mainGrid], ["文件明细", detailGrid], ["机器附录", appendixGrid]]) {
    if (!grid?.length || !eq(grid[0], LIST_HEADERS)) add("G1表头", label, `表头必须==契约十列且 itemId 末列，实际 ${JSON.stringify(grid?.[0])}`);
  }
  const main = (mainGrid ?? []).slice(1);
  const detail = (detailGrid ?? []).slice(1);
  const app = (appendixGrid ?? []).slice(1);
  const byId = new Map(items.map((i) => [i.itemId, i]));
  const groups = groupProvided(items);
  const mainProvided = main.filter((r) => r[4] === "已提供");
  const mainDemand = main.filter((r) => r[4] !== "已提供");
  const detailProvided = detail.filter((r) => r[4] === "已提供");
  // G2 业务名称（主表＋明细）
  for (const [label, rows] of [["主表", main], ["文件明细", detail]]) {
    for (const r of rows) {
      const name = String(r[1] ?? "");
      if (SEP_RE.test(name) || name.startsWith("资料/")) add("G2业务名称", `${label}第${r[0]}行`, `名称不得是原始路径：${name}`);
      if (r[4] === "已提供" && EXT_RE.test(name)) add("G2业务名称", `${label}第${r[0]}行`, `已提供名称须去扩展名（业务名）：${name}`);
    }
  }
  // G3a 主表按类聚合不 inflate：独立重算聚合投影，逐格比对已提供区（防旁路/回归）
  const expected = aggregateMainRows(items);
  const expectedProvided = expected.rows.filter((r) => r[4] === "已提供").map((r) => r.map((v) => String(v ?? "")));
  if (mainProvided.length !== expectedProvided.length) {
    add("G3按类聚合", "主表已提供区", `应 ${expectedProvided.length} 行（按业务类聚合），实际 ${mainProvided.length} 行——同类多件须聚合一行，不得逐件 inflate`);
  } else {
    for (let i = 0; i < expectedProvided.length; i++) {
      if (!eq(mainProvided[i], expectedProvided[i])) add("G3按类聚合", `主表第${mainProvided[i][0]}行`, `聚合行与投影规则不符：实际 ${JSON.stringify(mainProvided[i])} ≠ 应 ${JSON.stringify(expectedProvided[i])}`);
    }
  }
  // 件数守恒：聚合类名「N份」之和＋散件＝物理文件数（明细已提供行数），不 inflate 不丢件
  const classCountSum = expected.classes.reduce((n, c) => n + c.count, 0);
  if (classCountSum !== detailProvided.length) add("G3按类聚合", "主表件数", `聚合件数合计 ${classCountSum} ≠ 物理文件 ${detailProvided.length}——件数不得虚增或丢失`);
  for (const c of expected.classes.filter((x) => x.aggregated)) {
    const hit = mainProvided.find((r) => r[1] === c.name);
    if (!hit) add("G3按类聚合", "主表", `聚合类「${c.name}」缺行`);
    else if (!String(hit[1]).endsWith(`${c.count}份`)) add("G3按类聚合", `主表「${c.name}」`, `类名件数应为 ${c.count} 份，实际「${hit[1]}」`);
  }
  // G3b 明细一物理文件一行（可合并组恰一行；身份冲突组逐成员行）
  const expectDetail = groups.reduce((n, g) => n + (g.mergeable ? 1 : g.members.length), 0);
  if (detailProvided.length !== expectDetail) add("G3一文件一行", "文件明细已提供区", `应 ${expectDetail} 行（${groups.length} 组），实际 ${detailProvided.length} 行——双登记不得双行`);
  for (const [label, rows] of [["主表", main], ["文件明细", detail]]) {
    const seenIds = new Set();
    for (const r of rows) {
      if (seenIds.has(r[9])) add("G3一文件一行", `${label}第${r[0]}行`, `itemId 重复出现：${r[9]}`);
      seenIds.add(r[9]);
    }
  }
  for (const g of groups.filter((x) => x.mergeable)) {
    const hits = detailProvided.filter((r) => r[9] === g.rep.itemId);
    if (hits.length !== 1) add("G3一文件一行", g.name, `合并组代表 ${g.rep.itemId} 明细应恰 1 行，实际 ${hits.length}`);
  }
  // G4 类型/期间：明细逐行对账（可得必填实＋投影无丢失）；主表聚合行已由 G3a 逐格比对覆盖
  const rowSource = (r) => {
    const g = groups.find((x) => x.members.some((m) => m.itemId === r[9]));
    if (g && g.mergeable && g.rep.itemId === r[9]) return { g, src: g };
    return { g: null, src: byId.get(r[9]) };
  };
  for (const r of detailProvided) {
    const { g, src } = rowSource(r);
    if (!src) { add("G4类型期间", `文件明细第${r[0]}行`, `itemId ${r[9]} 不在主清单外发条目中`); continue; }
    const wantType = (g ? g.类型 : src.类型) || (isPathName(g ? g.name : src.name) ? subdirOf(g ? g.name : src.name) : "");
    if (String(r[2] ?? "") !== wantType) add("G4类型期间", `文件明细第${r[0]}行`, `类型应为「${wantType}」（登记值/子目录），实际「${r[2] ?? ""}」`);
    const wantPeriod = g ? g.期间 : (src.期间 ?? "");
    if (String(r[3] ?? "") !== String(wantPeriod)) add("G4类型期间", `文件明细第${r[0]}行`, `期间应为「${wantPeriod}」，实际「${r[3] ?? ""}」`);
    if (nonempty(wantType) && !nonempty(r[2])) add("G4类型期间", `文件明细第${r[0]}行`, "类型 S1 可得但未填实");
    if (nonempty(wantPeriod) && !nonempty(r[3])) add("G4类型期间", `文件明细第${r[0]}行`, "期间 S1 可得但未填实");
  }
  for (const r of mainDemand) {
    const it = byId.get(r[9]);
    if (!it) { add("G4类型期间", `主表第${r[0]}行`, `itemId ${r[9]} 不在主清单外发条目中`); continue; }
    if (String(r[2] ?? "") !== String(it.类型 ?? "")) add("G4类型期间", `主表第${r[0]}行`, `拟索取类型须与登记逐字一致：「${it.类型 ?? ""}」`);
    if (String(r[3] ?? "") !== String(it.期间 ?? "")) add("G4类型期间", `主表第${r[0]}行`, `拟索取期间须与登记逐字一致：「${it.期间 ?? ""}」`);
  }
  // G5 机器列退末列/附录
  for (const [label, rows] of [["主表", main], ["文件明细", detail]]) {
    for (const r of rows) {
      if (!HUMAN_STATUS.has(String(r[4] ?? ""))) add("G5机器列", `${label}第${r[0]}行`, `到位状态只许人读词（已提供/拟索取/已索取-待返回），实际「${r[4] ?? ""}」`);
      if (!/^M-\d+$/.test(String(r[9] ?? ""))) add("G5机器列", `${label}第${r[0]}行`, `itemId 须为末列机读尾列，实际「${r[9] ?? ""}」`);
    }
  }
  if (app.length !== items.length) add("G5机器列", "机器附录", `附录须全量保留外发条目 ${items.length} 行（含双登记），实际 ${app.length}`);
  const appIds = app.map((r) => r[9]);
  for (const it of items) if (!appIds.includes(it.itemId)) add("G5机器列", "机器附录", `缺条目 ${it.itemId}（双登记/全量留痕不得丢）`);
  // G6 摘要诚实（明细逐行；主表聚合行摘要已由 G3a 逐格比对覆盖）
  for (const r of detailProvided) {
    const { g, src } = rowSource(r);
    const want = cleanDisplay((g ? g.summary : src?.summary) || "") || SUMMARY_PLACEHOLDER;
    if (!nonempty(r[5])) add("G6摘要诚实", `文件明细第${r[0]}行`, "已提供摘要不得空白假象：S1 未分析须标「待分析后补充」");
    else if (String(r[5]) !== String(want)) add("G6摘要诚实", `文件明细第${r[0]}行`, `摘要应为「${String(want).slice(0, 40)}…」或占位，实际不符`);
  }
  // G7 拟索取理由（主表拟索取区）
  for (const r of mainDemand) {
    const it = byId.get(r[9]);
    if (!nonempty(r[8])) add("G7索取理由", `主表第${r[0]}行`, `拟索取「${r[1]}」备注（索取理由）不得为空`);
    else if (it && String(r[8]) !== String(it.note ?? "")) add("G7索取理由", `主表第${r[0]}行`, "索取理由须与模型登记逐字一致，不得改写");
  }
  return { pass: issues.length === 0, issues };
}

/** 闸诊断格式化（业务闸具体诊断：逐条规则+位置+事实，供预算内重派派单引用） */
export function formatGateIssues(issues) {
  return issues.map((i) => `- [${i.rule}] ${i.where}：${i.detail}`).join("\n");
}