// 素材包人读版渲染：detail.jsonl → materials/<issueId>/明细.xlsx（提速方案 §5 S3）
// 为什么必须是固定脚本而不是 agent 手写：试点实证"同一 openpyxl 脚本被整份重写最多
// 17 次"（ebd029d 固化过同教训）——渲染是确定性机器活，一份共享脚本全集群复用。
// 口径：detail.jsonl 按 table 字段分组，一张表一个 sheet；sheet 名净化（禁 []:*?/\，≤31）；
// 列序=首行字段序（后续行并集补列，缺的留空）；openpyxl 回读机读闸 fail-closed（行数对不上即报错）。
// 用法：node scripts/render-material-xlsx.mjs --project-root <根> --issue-id <ISS-...>
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawnPyCapture } from "../src/py-spawn.mjs";
import { validatePack, packDirOf } from "../src/material-pack.mjs";

const argv = process.argv.slice(2);
const argOf = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const projectRoot = argOf("project-root");
const issueId = argOf("issue-id");
if (!projectRoot || !issueId) { console.error("用法：--project-root <根> --issue-id <ISS-...>"); process.exit(2); }

const RENDER_PY = String.raw`
import json, sys
from openpyxl import Workbook
from openpyxl.utils import get_column_letter

detail_path, out_path = sys.argv[1], sys.argv[2]
rows = []
with open(detail_path, encoding="utf-8") as f:
    for line in f:
        line = line.strip()
        if not line:
            continue
        rows.append(json.loads(line))

def sheet_name(raw, used):
    bad = '[]:*?/\\'
    name = ''.join('_' if c in bad else c for c in str(raw))[:31] or '_default'
    base, i = name, 2
    while name in used:
        suffix = f'_{i}'
        name = (base[:31 - len(suffix)] + suffix)[:31]
        i += 1
    used.add(name)
    return name

wb = Workbook()
wb.remove(wb.active)
tables = {}
order = []
for r in rows:
    t = r.get('table', '_default')
    if t not in tables:
        tables[t] = []
        order.append(t)
    tables[t].append(r)
for t in order:
    ws = wb.create_sheet(sheet_name(t, set(wb.sheetnames)))
    cols = []
    for r in tables[t]:
        for k in r.keys():
            if k != 'table' and k not in cols:
                cols.append(k)
    ws.append(cols)
    for r in tables[t]:
        ws.append([r.get(c, '') for c in cols])
    for i, c in enumerate(cols, 1):
        width = min(60, max(10, max(len(str(c)), *(len(str(r.get(c, ''))) for r in tables[t][:50])) + 2))
        ws.column_dimensions[get_column_letter(i)].width = width
wb.save(out_path)
print(json.dumps({ 'sheets': order, 'rows': {t: len(tables[t]) for t in order} }))
`;

const DUMP_PY = String.raw`
import json, sys
from openpyxl import load_workbook
wb = load_workbook(sys.argv[1], read_only=True)
out = {}
for name in wb.sheetnames:
    ws = wb[name]
    rows = list(ws.iter_rows(values_only=True))
    out[name] = max(0, len(rows) - 1)  # 减表头
print(json.dumps(out))
`;

const pack = validatePack(projectRoot, issueId);
if (!pack.ok) { console.error(`${issueId}：${pack.failures.join("；")}`); process.exit(1); }
const detailPath = join(packDirOf(projectRoot, issueId), "detail.jsonl");
if (!existsSync(detailPath)) { console.error(`detail.jsonl 缺失：${detailPath}`); process.exit(1); }
const outPath = join(packDirOf(projectRoot, issueId), "明细.xlsx");

const r = await spawnPyCapture("-c", [RENDER_PY, detailPath, outPath]);
if (r.code !== 0) { console.error(`渲染失败：${r.text?.slice(0, 400) ?? ''}`); process.exit(1); }
const rendered = JSON.parse((r.out ?? r.text).trim().split(/\r?\n/).pop());

// openpyxl 回读闸：每个 sheet 的数据行数 == detail.jsonl 实际行数（fail-closed）
const d = await spawnPyCapture("-c", [DUMP_PY, outPath]);
if (d.code !== 0) { console.error(`回读失败：${d.text?.slice(0, 400) ?? ''}`); process.exit(1); }
const readBack = JSON.parse((d.out ?? d.text).trim().split(/\r?\n/).pop());
const actual = {};
for (const row of pack.detailRows) {
  const t = row.table ?? "_default";
  actual[t] = (actual[t] ?? 0) + 1;
}
const mismatch = Object.entries(actual).filter(([t, n]) => readBack[t] !== n);
const extra = Object.keys(readBack).filter((t) => !(t in actual));
if (mismatch.length || extra.length) {
  console.error(`回读闸 FAIL：${JSON.stringify({ mismatch, extra })}`);
  process.exit(1);
}
console.log(JSON.stringify({ ok: true, out: outPath.replace(/\\/g, "/"), sheets: rendered.sheets, rows: actual }));
