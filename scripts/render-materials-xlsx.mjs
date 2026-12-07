// 资料清单 Excel 渲染器（v0.8.25 P2 补 flow-v2；用户裁定：资料清单是给人的交付物，必须是 Excel，
// 且与实际资料主清单严格一致——一致性靠"派生"保证：本文件是 资料清单/主清单.json → xlsx 的唯一通道，禁手工维护）。
// 选型说明（先探后定）：外部工具链 audit-agents/tools 无纯 xlsx 写出脚本（build_asset_inventory.py
// 是专用 jsonl→xlsx，带禁重复开卷契约，不可复用）；本仓 scripts/xlsx_write.py 单次只写单 sheet 且
// 与 flow-v1 的 src/deliverables.mjs 共用（不可改），两次调用会互相覆盖，凑不出双 sheet。
// 故 node 直生成最小 xlsx（stored ZIP + inlineStr，Excel/WPS/openpyxl 均可开），回读校验走
// python + openpyxl（同 spawnPyCapture 口径；SpreadsheetML 2003 不支持 openpyxl 回读，弃）。
// 机读闸（fail-closed）：写完即回读比对行数/表头/逐格值，不一致即抛错，CLI exit 1。
// 用法：node scripts/render-materials-xlsx.mjs --project-root <项目根>
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnPyCapture } from "../src/py-spawn.mjs";
import * as reg from "../src/materials-registry.mjs";
import { tablesToXlsx, dumpXlsx as dumpXlsxShared, assertGridMatch } from "../src/xlsx-min.mjs";
export { dumpXlsx } from "../src/xlsx-min.mjs";

// 2026-11-28 用户裁定（人读化返工＋出口闸）：主表＝人读投影（一物理文件一行、业务名、S1 摘要诚实占位），
// 机器全量投影（含双登记）退「机器附录」sheet；投影/闸规则单源 src/materials-human-view.mjs。
import { LIST_HEADERS, SHEET_MAIN, SHEET_DETAIL, SHEET_APPENDIX, projectHumanRows, aggregateMainRows, materialsHumanGate, formatGateIssues, HUMAN_GATE_CODE } from "../src/materials-human-view.mjs";
const OUT_REL = join("deliverables", "资料清单.xlsx");

// 最小 xlsx 写出＋回读已抽至单源共享模块 src/xlsx-min.mjs（tablesToXlsx/dumpXlsx/assertGridMatch），本渲染器只负责投影与闸。
// ── 视图 → 行（列集即派生契约，改列在这里改；两个 sheet 都只能从 registry 视图取值）──
// 列规格对齐《输出物格式契约》§②（2026-11-03）：外发=序号|资料名称|类型|期间/口径|用途说明|期望提供形式|到位状态；
// 内部=契约九列（到位状态/摘要/已分析/关联程序疑点/备注）+ 机读尾列（itemId/已读时间/已分析时间/切片数/版本）。
// 旧册条目缺 类型/期间 字段时渲染空串（双 schema 兼容，cluster4 红线不动）。
// 契约 §② 九列单版（2026-11-08 用户裁定：正常一份就够，能一份不拆）：
// 序号｜资料名称(原始文件)｜类型｜期间/口径｜到位状态｜摘要(每份必开卷必写)｜已分析｜关联程序/疑点｜备注 + itemId 机读尾列。
// 契约十列单源在 src/materials-human-view.mjs（LIST_HEADERS）；机器附录沿用同一列集的全量原始投影。
const NINE_HEADERS = LIST_HEADERS;
const analyzedFlag = (status) => (status === "已分析" ? "是" : status === "已读" ? "部分" : "否");
const linksJoined = (links) =>
  [...(links?.programs ?? []), ...(links?.issues?.length ? [`疑点：${links.issues.join("、")}`] : [])].join("、");

// 九列行：序号｜资料名称｜类型｜期间/口径｜到位状态(对外映射)｜摘要｜已分析｜关联程序/疑点｜备注｜itemId
const nineRowsOf = (intern) => intern.items.map((it, i) => [
  i + 1, it.name, it.类型 ?? "", it.期间 ?? "", reg.displayStatus(it.status), it.summary ?? "",
  analyzedFlag(it.status), linksJoined(it.links), it.note ?? "", it.itemId,
]);

// ── openpyxl 回读（spawnPyCapture 同口径；-c 内联代码，xlsx 路径走 argv）──
// openpyxl 回读 dumpXlsx 由 src/xlsx-min.mjs 单源提供（顶部 re-export，测试与调用方沿用旧入口）。

/** 渲染 + 机读闸：xlsx 只能从主清单派生；回读与视图不一致即抛错（fail-closed） */
/** 渲染 + 机读闸 + 人读出口闸：xlsx 只能从主清单派生；回读不一致或人读闸不过即抛错（fail-closed）。
 *  原子出厂：写 tmp → 回读逐格比对 → 人读闸 → rename 到交付路径；不过闸销毁 tmp，不合格件出不了厂。 */
export async function renderMaterialsXlsx(projectRoot) {
  const full = reg.internalView(projectRoot); // 派生点：唯一权威记录 → 视图 → xlsx（人读主表＋文件明细＋机器附录）
  // 旧册缺受众时只读分类；与 externalView 共用过滤口径，不排业务系统数据字典，不写回主册。
  const intern = { ...full, items: full.items.filter(reg.isExternalMaterial) };
  const { rows: mainRows } = aggregateMainRows(intern.items); // 主表：按业务类聚合不 inflate（显示层，机器账不动）
  const { rows: detailRows } = projectHumanRows(intern.items); // 文件明细：一物理文件一行的人读投影
  const tables = [
    { name: SHEET_MAIN, headers: NINE_HEADERS, rows: mainRows },
    { name: SHEET_DETAIL, headers: NINE_HEADERS, rows: detailRows },
    { name: SHEET_APPENDIX, headers: NINE_HEADERS, rows: nineRowsOf(intern) }, // 全量原始投影（含双登记）供溯源
  ];
  const out = join(projectRoot, OUT_REL);
  const tmp = out.replace(/\.xlsx$/, ".tmp.xlsx"); // tmp 仍带 xlsx 扩展名（openpyxl 回读按扩展名验格式）
  mkdirSync(join(projectRoot, "deliverables"), { recursive: true });
  writeFileSync(tmp, tablesToXlsx(tables));
  try {
    // 机读闸：回读比对 sheet 集/表头/逐格值——不一致即抛错，交付件不许带漂移出厂
    const { sheets } = await dumpXlsxShared(tmp);
    const errs = assertGridMatch(tables, sheets);
    if (errs.length) throw new Error(`资料清单.xlsx 机读闸 FAIL：${errs.join("；")}`);
    // 人读出口闸（2026-11-28 用户裁定，2026-11-29 按类聚合扩面）：业务名称/主表按类聚合不 inflate/明细一文件一行/
    // 类型期间填实/机器列退附录/摘要诚实/索取理由非空
    const gate = materialsHumanGate({ items: intern.items, mainGrid: sheets[SHEET_MAIN], detailGrid: sheets[SHEET_DETAIL], appendixGrid: sheets[SHEET_APPENDIX] });
    if (!gate.pass) {
      throw Object.assign(
        new Error(`资料清单.xlsx 人读出口闸 FAIL（fail-closed，不合格件不出厂）：\n${formatGateIssues(gate.issues)}`),
        { code: HUMAN_GATE_CODE, issues: gate.issues },
      );
    }
  } catch (e) {
    rmSync(tmp, { force: true }); // 不过闸不留半成品
    throw e;
  }
  renameSync(tmp, out);
  return { ok: true, path: out, count: intern.items.length, humanRows: mainRows.length, detailRows: detailRows.length, version: intern.version };
}

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const projectRoot = arg(process.argv.slice(2), "project-root");
  if (!projectRoot) { console.error("[render-materials-xlsx] 停线：缺 --project-root"); process.exit(2); }
  renderMaterialsXlsx(projectRoot)
    .then((r) => { console.log(JSON.stringify(r, null, 1)); })
    .catch((e) => { console.error(`[render-materials-xlsx] ${e.message}`); process.exit(1); });
}
