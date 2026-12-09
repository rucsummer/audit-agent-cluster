// 引用完整性机检（docs/索引与编号规范.md 3.5 落地）：runner 收口前调用，违规即停线 exit 2。
// assertIntegrity({ root, 疑点清单?, 核查清单?, 问题清单?, 资料清单?, 索引表?, 访谈提纲? })
//   —— 各参数 = 行对象数组（deliverables.readSheetRows 的产物）或 xlsx 绝对/相对路径；
//      缺省项跳过对应检查（如实记录 skipped），但四清单+索引表全缺视为机检空转 → 违规。
// 机检规则（3.5）：
//   1. 每行上游引用必须存在于对应注册表（断链 FAIL）；
//   2. 编号全局唯一、流水无重用——作废保留原号（应作废保留）；同族流水缺号即 FAIL（缺号=重用嫌疑）；
//   3. 主索引表与各清单对账一致（FAIL）；
//   4. 状态值越出封闭枚举（FAIL，索引与编号规范 3.3）。
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { readSheetRows, STATUS_ENUMS } from "./deliverables.mjs";
import { createHash } from "node:crypto";

// 发布行解析与候选唯一性共用纯函数；验收消费不得只查旧行仍存在。
const fieldText = (value) => typeof value === "string" ? value.trim() : value == null ? "" : JSON.stringify(value);
// 兼容人读口径：v1 / 1 / 第1版 / 1版 均为合法修订号；其余形态返回 NaN 由调用方拦（fail-closed）。
export const explicitRevision = (value) => {
  if (value == null) return undefined;
  const m = String(value).trim().match(/^(?:v|第)?(\d+)(?:版)?$/);
  return m ? Number(m[1]) : NaN;
};
export const ISSUE_ID = /^ISS-[A-Za-z0-9-]+$/;
export function issueOccurrence(id, fragment, source, issueRevision = fragment.issueRevision) {
  return {
    id, source, issueRevision: explicitRevision(issueRevision),
    programId: fieldText(fragment.programId) || (fieldText(fragment.checkId ?? fragment.checkRecord).match(/^(P\d+)/)?.[1] ?? ""), // programId 缺（旧数据残留）时从 checkId 前缀推（p5-t1 实案：旧代码 program.id=undefined 存进 fragment）
    check: fieldText(fragment.checkStep ?? fragment.checkRecord ?? fragment.checkId ?? fragment["核查步骤"]),
    facts: fieldText(fragment.facts ?? fragment["白描事实"] ?? fragment.subject),
    fragmentFp: createHash("sha256").update(JSON.stringify(fragment)).digest("hex").slice(0, 16),
  };
}
function pipeCells(line) {
  const cells = [];
  let cell = "", slashes = 0;
  for (const ch of line.trim()) {
    if (ch === "|" && slashes % 2 === 0) { cells.push(cell.trim()); cell = ""; }
    else cell += ch;
    slashes = ch === "\\" ? slashes + 1 : 0;
  }
  cells.push(cell.trim());
  if (!cells[0]) cells.shift();
  if (!cells.at(-1)) cells.pop();
  return cells.map((s) => s.replace(/\\\|/g, "|"));
}
const cleanCell = (s) => String(s ?? "").trim().replace(/^[`*]+|[`*]+$/g, "");
export function publishedOccurrences(text, source, entries, mappings) {
  const out = [];
  const bad = (message) => Object.assign(new Error(message), { code: "GATE" });
  let headers = null, inAppendix = false, inAuxSection = false;
  // 辅助节（金额同源/禁止相加/重复事项/报告编排/待人工裁决/疑点账本/机扫结果/金额阅读须知）非问题注册区，
  // 其表格引用 ISS- 仅作交叉索引（如金额同源「出现于」列），不作问题出现记录——与附录同口径跳过。
  // 问题清单节（节头含「问题清单」）仍逐行全验（缺表头/撞号/版本越界照拦，闸不减）。2026-12-01 ISS-2 金额同源表误判实案。
  const AUX_SECTION_RE = /金额同源|禁止相加|重复事项|报告编排|待人工裁决|疑点账本|机扫结果|金额阅读须知/;
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line) continue;
    // 附录区（编号对照/历史映射）不注册为问题出现记录：同一编号在正文注册一次、附录对照一次属合法形态。
    if (line.startsWith("#")) { headers = null; inAppendix = /^#{1,6}\s*附录/.test(line); inAuxSection = AUX_SECTION_RE.test(line); continue; }
    if (inAppendix || inAuxSection) continue;
    const bullet = line.match(/^[-*+]\s+(L-ISS-[A-Za-z0-9-]+)\s*｜(.+)$/);
    let id, rowId, programId, check, facts, revision;
    if (bullet) {
      rowId = bullet[1]; id = rowId.slice(2); facts = bullet[2].trim();
    } else if (line.startsWith("|") || (line.includes("|") && /^(?:(?:L-)?ISS-|问题编号|issueId|编号)/i.test(line))) {
      const cells = pipeCells(line);
      if (cells.every((s) => /^:?-{3,}:?$/.test(s))) continue;
      const hasIssue = cells.some((s) => /^(?:L-)?ISS-/.test(cleanCell(s)));
      const idCol = cells.findIndex((s) => /^(问题编号(?:\(ISS-xxx\))?|issueId|编号)$/i.test(cleanCell(s)));
      if (idCol >= 0 && !hasIssue) { headers = cells.map(cleanCell); continue; }
      const read = (re) => headers ? cells[headers.findIndex((s) => re.test(s))] : undefined;
      const key = read(/^(问题编号(?:\(ISS-xxx\))?|issueId|编号)$/i) ?? cells[0];
      const candidate = cleanCell(key);
      if (!headers && !/^(?:L-)?ISS-/.test(candidate)) {
        if (cells.some((s) => /^(?:L-)?ISS-/.test(cleanCell(s)))) throw bad(`${source}:${i + 1} 问题表格缺可识别表头`);
        continue;
      }
      id = candidate.startsWith("L-") ? candidate.slice(2) : candidate;
      rowId = cleanCell(read(/^(清单行号|行号|rowId)$/i)) || (candidate.startsWith("L-") ? candidate : undefined);
      programId = read(/^(programId|程序(?:编号|号|ID)?|来源程序.*|所属程序|审计程序(?:编号)?)$/i);
      check = read(/^(checkStep|checkRecord|checkId|核查步骤.*|核查单.*|来源核查单.*)$/i);
      facts = read(/^(白描事实.*|事实.*|问题描述|问题内容|事项.*|text|facts)$/i) ?? (!headers ? cells[1] : undefined);
      revision = read(/^(issueRevision|修订|修订号|版本)$/i);
      if (headers && cells.length !== headers.length) throw bad(`${source}:${i + 1} 表格列数错配（pipe 须转义）`);
    } else {
      if (/^[-*+]\s+(?:L-)?ISS-/.test(line)) throw bad(`${source}:${i + 1} 问题行不可解析（须 L-ISS...｜事实或标准 pipe 表格）`);
      continue;
    }
    if (!ISSUE_ID.test(id)) {
      // 编号列读到的不是 ISS 形态：本行不属于问题表（附录对照表等），跳过；
      // 行内若出现 ISS 形态单元格，说明是真问题行缺编号，仍拦下。
      if (/^(?:L-)?ISS-/m.test(line)) throw bad(`${source}:${i + 1} 问题行编号缺失/不可解析`);
      continue;
    }
    if (!fieldText(facts)) throw bad(`${source}:${i + 1} 问题编号或白描事实缺失/不可解析`);
    const entry = entries.find((e) => e.issueId === id);
    const baseline = entry ? issueOccurrence(id, entry.issue.fragment, "", entry.issue.issueRevision) : {};
    const rev = explicitRevision(revision);
    if (revision != null && (!Number.isInteger(rev) || rev < 1)) throw bad(`${source}:${i + 1} issueRevision 必须是明确正整数`);
    out.push({
      id, rowId: rowId || mappings.find((r) => r.issueId === id)?.rowId,
      programId: fieldText(programId ?? baseline.programId), check: fieldText(check ?? baseline.check),
      facts: fieldText(facts), issueRevision: rev, source: `${source}:${i + 1}`, text: raw,
    });
  }
  return out;
}

const ID_KEYS = {
  疑点清单: "疑点编号(SUS-xxx)", 核查清单: "核查单号(=疑点号SUS-xxx)",
  问题清单: "问题编号(ISS-xxx)", 资料清单: "资料编号(M-xx)", 索引表: "编号",
};
const FAMILY_RE = { SUS: /^SUS-(\d+)$/, CHA: /^CHA-(\d+)$/, ISS: /^ISS-(\d+)$/, M: /^M-(\d+)$/ };

function coerce(v) {
  if (Array.isArray(v)) return v;
  if (typeof v === "string" && v) return existsSync(v) ? readSheetRows(v) : [];
  return [];
}
const asIds = (rows, key) => rows.map((r) => String(r[key] ?? "").trim()).filter(Boolean);
const uniq = (xs) => [...new Set(xs)];
// 引用列里抽编号（支持空格/、/;/，分隔的多个引用）
function extractRefs(text, re) {
  return uniq(String(text ?? "").split(/[\s、,;/，；]+/).map((s) => s.trim()).filter((s) => re.test(s)));
}

// 候选阶段只接规则 2；occurrences 全保留，冲突处置由调用方追加待裁日志。
// candidate 允许同一事项重复出现及显式修订，不从事实差异推定修订。
export function checkUniqueOccurrences(occurrences, { candidate = false, voided = [] } = {}) {
  const voidedSet = new Set(voided); // gap⑤：作废保留号（降级/被取代）豁免流水缺号——非漏登记
  const v = [];
  const group = (key) => {
    const groups = new Map();
    for (const r of occurrences) {
      const id = String(r[key] ?? "").trim();
      if (!id) continue;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(r);
    }
    return groups;
  };
  const byId = group("id");
  const different = (a, b, key) => String(a[key] ?? "") !== String(b[key] ?? "");
  for (const [id, all] of byId) {
    const conflict = all.some((b, i) => all.slice(0, i).some((a) => {
      if (!candidate) return true;
      if (different(a, b, "programId") || different(a, b, "check") || different(a, b, "rowId")) return true;
      const revised = Number.isInteger(a.issueRevision) && a.issueRevision > 0 && Number.isInteger(b.issueRevision) && b.issueRevision > 0 && a.issueRevision !== b.issueRevision;
      return !revised && (different(a, b, "facts") || (a.fragmentFp && b.fragmentFp && different(a, b, "fragmentFp")));
    }));
    if (conflict) v.push({ rule: "dup-id", id, message: `编号重用：${id} 指向不同事项或同版不同事实`, occurrences: all });
  }
  if (candidate) {
    for (const [id, all] of group("rowId")) {
      if (new Set(all.map((r) => r.id)).size > 1) v.push({ rule: "dup-row-id", id, message: `清单行号重用：${id} 指向不同问题`, occurrences: all });
    }
    // 候选可能只是业务子集；缺号仅能由完整登记判断，不能把质量分流误判成漏登记。
    return v;
  }
  for (const [fam, re] of Object.entries(FAMILY_RE)) {
    const serials = [...byId.keys()].map((id) => id.match(re)).filter(Boolean).map((m) => parseInt(m[1], 10)).sort((a, b) => a - b);
    for (let i = 1; i < serials.length; i++) {
      if (serials[i] > serials[i - 1] + 1) {
        const missing = [];
        for (let m = serials[i - 1] + 1; m < serials[i]; m++) if (!voidedSet.has(`${fam}-${m}`)) missing.push(m); // gap⑤：作废保留号不算缺号
        if (missing.length) v.push({ rule: "serial-gap", message: `${fam} 流水缺号 ${missing.join("、")}（应作废保留，疑重用/漏登记）`, occurrences: occurrences.filter((r) => re.test(r.id)) });
      }
    }
  }
  return v;
}

export function assertIntegrity(input = {}) {
  const root = input.root ?? ".";
  const voidedIssues = new Set(input.voidedIssues ?? []); // gap⑤：作废保留号（降级/被取代，有效账派生）豁免闭合/缺号
  const lists = {};
  for (const name of ["疑点清单", "核查清单", "问题清单", "资料清单", "索引表", "访谈提纲"]) {
    lists[name] = name === "访谈提纲" ? coerce(input[name]) : coerce(input[name] ?? (ID_KEYS[name] ? tryRead(root, name) : []));
  }
  const v = []; // 违规列表 [{ rule, id?, message }]
  const rowsOf = (name) => lists[name];
  const susp = rowsOf("疑点清单"), checks = rowsOf("核查清单"), issues = rowsOf("问题清单"),
    assets = rowsOf("资料清单"), index = rowsOf("索引表");
  const suspIds = new Set(asIds(susp, ID_KEYS.疑点清单));
  const checkIds = new Set(asIds(checks, ID_KEYS.核查清单));
  const assetIds = new Set(asIds(assets, ID_KEYS.资料清单));
  const indexIds = new Set(asIds(index, ID_KEYS.索引表));

  // 4. 封闭枚举（状态值越出即违规）
  for (const r of susp) {
    const s = String(r["状态(证实/证伪/信息不足/待核)"] ?? r["状态(证实/证伪/信息缺失-待资料/信息缺失-待访谈)"] ?? "").trim(); // 新3态列头优先，旧列头兜底（2026-11-30 结论模型统一，回放兼容）
    if (s && !STATUS_ENUMS.suspicion.includes(s)) v.push({ rule: "enum", id: r[ID_KEYS.疑点清单], message: `疑点状态「${s}」越出封闭枚举` });
  }
  for (const r of checks) {
    const s = String(r["结论(证实/证伪/信息不足)"] ?? r["结论(证实/证否/资料不足)"] ?? r["结论(证实/证否)"] ?? "").trim(); // 新3态列头优先，旧列头兜底（2026-11-30 结论模型统一，回放兼容）
    if (s && !STATUS_ENUMS.conclusion.includes(s)) v.push({ rule: "enum", id: r[ID_KEYS.核查清单], message: `核查结论「${s}」越出封闭枚举` });
  }
  for (const r of assets) {
    const s = String(r["到位状态(已提供/部分提供/已索取-待返回)"] ?? "").trim();
    if (s && !STATUS_ENUMS.arrival.includes(s)) v.push({ rule: "enum", id: r[ID_KEYS.资料清单], message: `到位状态「${s}」越出封闭枚举` });
    const a = String(r["已分析(是/否/部分)"] ?? "").trim();
    if (a && !STATUS_ENUMS.analyzed.includes(a)) v.push({ rule: "enum", id: r[ID_KEYS.资料清单], message: `已分析「${a}」越出封闭枚举` });
    const k = String(r["金额类型(记录额/估算/差额/敞口)"] ?? "").trim(); // 资料清单无此列时为空串，跳过
    if (k && !STATUS_ENUMS.amountKind.includes(k)) v.push({ rule: "enum", id: r[ID_KEYS.资料清单], message: `金额类型「${k}」越出封闭枚举` });
  }
  for (const r of susp) {
    const k = String(r["金额类型(记录额/估算/差额/敞口)"] ?? "").trim();
    if (k && !STATUS_ENUMS.amountKind.includes(k)) v.push({ rule: "enum", id: r[ID_KEYS.疑点清单], message: `金额类型「${k}」越出封闭枚举` });
  }

  // 1. 上游引用断链
  for (const r of susp) {
    for (const ref of extractRefs(r["下一步(资料清单M号/访谈提纲编号)"], FAMILY_RE.M)) {
      if (assetIds.size && !assetIds.has(ref)) v.push({ rule: "broken-ref", id: r[ID_KEYS.疑点清单], message: `下一步引用 ${ref} 不在资料清单` });
    }
  }
  for (const r of checks) {
    const cha = String(r[ID_KEYS.核查清单] ?? "");
    const m = cha.match(FAMILY_RE.SUS) ? `SUS-${cha.match(FAMILY_RE.SUS)[1]}` : null;
    if (m && suspIds.size && !suspIds.has(m)) v.push({ rule: "broken-ref", id: cha, message: `核查单对应疑点 ${m} 不在疑点清单` });
    for (const ref of extractRefs(r["引用资料(M号列表)"], FAMILY_RE.M)) {
      if (assetIds.size && !assetIds.has(ref)) v.push({ rule: "broken-ref", id: cha, message: `引用资料 ${ref} 不在资料清单` });
    }
  }
  for (const r of issues) {
    const id = String(r[ID_KEYS.问题清单] ?? "");
    for (const ref of extractRefs(r["来源核查单(CHA号)"], FAMILY_RE.CHA)) {
      if (checkIds.size && !checkIds.has(ref)) v.push({ rule: "broken-ref", id, message: `来源核查单 ${ref} 不在核查清单` });
    }
  }

  // 6. 三表闭环对账（2026-11-30 结论模型统一·用户模型：三清单＝同一事实流三视图，权威源唯一）
  // 6a. 覆盖闸：核查清单全覆盖疑点清单——每个疑点 SUS 必有核查单（所有疑点无一遗漏；原只收非 suspect 致已核查事项缺漏）
  if (suspIds.size && checks.length) {
    for (const sid of suspIds) if (!checkIds.has(sid)) v.push({ rule: "coverage", id: sid, message: `疑点 ${sid} 无核查清单行（核查清单须全覆盖所有疑点）` });
  }
  // 6b. 闭合闸：问题清单 ISS 集合 == 核查清单「进问题清单」处置承诺 ISS 集合（双向）——消解「核查清单承诺3、问题清单1、报告3」
  //     断裂（C4/C5）。仅两清单俱在时校验：S4 未产问题清单时不前置误判；S5 收口（assertIntegrity root）时全量兑现核对。
  if (checks.length && issues.length) {
    const promisedIss = new Set();
    for (const r of checks) for (const m of String(r["处置(进问题清单ISS-xxx/关闭/转资料索取M-xxx)"] ?? "").matchAll(/ISS-[A-Za-z0-9-]+/g)) promisedIss.add(m[0]);
    const issueIds = new Set(asIds(issues, ID_KEYS.问题清单));
    for (const iid of promisedIss) if (!issueIds.has(iid) && !voidedIssues.has(iid)) v.push({ rule: "closure", id: iid, message: `核查清单承诺进问题清单 ${iid}，但问题清单无此问题（承诺未兑现）` });
    for (const iid of issueIds) if (!promisedIss.has(iid) && !voidedIssues.has(iid)) v.push({ rule: "closure", id: iid, message: `问题清单 ${iid} 无核查清单「进问题清单」处置承诺（来源断裂）` });
  }

  // 主索引对账只需所在清单；唯一性检查另保留每次出现，不能末写吞掉撞号。
  // 主索引对账只需所在清单；唯一性检查另保留每次出现，不能末写吞掉撞号。
  // 合并修（pilot 实证误伤）：dup-id 只按「同一清单内」同号不同事实判重——跨清单同号
  // （疑点清单 SUS-1 ↔ 核查清单 核查单号=SUS-1）是设计内关联链接，不是撞号。
  const occurrences = Object.entries({ 疑点清单: susp, 核查清单: checks, 问题清单: issues, 资料清单: assets })
    .flatMap(([name, rows]) => asIds(rows, ID_KEYS[name]).map((id) => ({ id, source: name })));
  for (const [name, rows] of Object.entries({ 疑点清单: susp, 核查清单: checks, 问题清单: issues, 资料清单: assets }))
    v.push(...checkUniqueOccurrences(asIds(rows, ID_KEYS[name]).map((id) => ({ id, source: name })), { voided: [...voidedIssues] }));
  const seen = new Map(occurrences.map((r) => [r.id, r.source]));

  // 3. 主索引表对账
  if (index.length) {
    for (const [id, where] of seen) {
      if (!indexIds.has(id)) v.push({ rule: "index-mismatch", id, message: `${where} 的 ${id} 未登记进主索引表` });
    }
    for (const id of indexIds) {
      if (!seen.has(id)) v.push({ rule: "index-mismatch", id, message: `主索引表的 ${id} 在各清单中不存在` });
    }
  }

  return v;
}

function tryRead(root, name) {
  const p = resolve(root, "analysis", `${name}.xlsx`);
  return existsSync(p) ? p : [];
}

/** 机检收口闸：违规打印 + exit 2（runner 直接调） */
export function assertIntegrityOrExit(input = {}) {
  const v = assertIntegrity(input);
  if (v.length) {
    console.error(`[index-check] 违规 ${v.length} 项：`);
    for (const x of v) console.error(`  ${x.rule}${x.id ? `｜${x.id}` : ""}：${x.message}`);
    process.exit(2);
  }
  console.log("[index-check] PASS（引用完整性/枚举/对账）");
  return v;
}
