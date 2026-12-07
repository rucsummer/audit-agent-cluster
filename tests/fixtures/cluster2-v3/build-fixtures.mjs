// C11 合成资料构建器（方案 §15.1）：把 CSV/描述源物化成真实 XLSX/PDF（真实 Python：openpyxl + PyMuPDF）。
// 幂等：内容指纹不变则跳过重写；全部产物内嵌 TEST_ONLY 标记。
// 用法：node tests/fixtures/cluster2-v3/build-fixtures.mjs
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const sha = (b) => createHash("sha256").update(b).digest("hex");

/** 读 CSV（# 注释行跳过）→ 数组行 */
function csvRows(rel) {
  return readFileSync(join(HERE, rel), "utf-8").split(/\r?\n/)
    .filter((l) => l.trim() && !l.startsWith("#")).map((l) => l.split(","));
}

function runPy(code, stdinPayload) {
  const r = spawnSync("py", ["-3.12", "-B", "-c", code], {
    input: JSON.stringify(stdinPayload), encoding: "utf-8", timeout: 120_000,
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  if (r.error) throw r.error;
  // fitz 弃用警告会混入 stdout：成功判据=退出码 0 且末行为 ok
  if (r.status !== 0 || !r.stdout.trim().endsWith("ok")) throw new Error(`fixture 构建失败：${r.stdout}${r.stderr}`);
}

function buildXlsx(abs, sheetName, rows) {
  runPy(`
import sys, json
from openpyxl import Workbook
spec = json.loads(sys.stdin.read())
wb = Workbook(); ws = wb.active; ws.title = spec["sheet"]
ws.append(["TEST_ONLY 合成夹具（C11 验收）——非真实项目资料"])
for r in spec["rows"]: ws.append(r)
wb.save(spec["out"])
print("ok")`, { sheet: sheetName, rows, out: abs });
}

function buildPdf(abs, lines) {
  runPy(`
import sys, json, fitz
spec = json.loads(sys.stdin.read())
doc = fitz.open(); page = doc.new_page()
y = 72
for line in spec["lines"]:
    page.insert_text((72, y), line, fontsize=11); y += 18
doc.set_metadata({"title": "TEST_ONLY synthetic fixture", "subject": "C11 acceptance", "creator": "build-fixtures.mjs"})
doc.save(spec["out"]); print("ok")`, { lines, out: abs });
}

const outputs = [];
function build(rel, finger, fn) {
  const abs = join(HERE, rel);
  const fingerFile = abs + ".finger";
  if (existsSync(abs) && existsSync(fingerFile) && readFileSync(fingerFile, "utf-8") === finger) {
    outputs.push({ path: rel, reused: true, sha256: sha(readFileSync(abs)) });
    return;
  }
  fn(abs);
  writeFileSync(fingerFile, finger, "utf-8");
  outputs.push({ path: rel, reused: false, sha256: sha(readFileSync(abs)) });
}

// 采购合同清单.xlsx（本期合同总额 1000.00）
{
  const rows = csvRows("procurement/采购合同清单.csv");
  build("procurement/采购合同清单.xlsx", sha(JSON.stringify(rows)), (abs) => buildXlsx(abs, "合同清单", rows));
}
// 计量台账_本期.xlsx（物业本期应收 66.00）
{
  const rows = csvRows("property/计量台账_本期.csv");
  build("property/计量台账_本期.xlsx", sha(JSON.stringify(rows)), (abs) => buildXlsx(abs, "计量台账", rows));
}
// 缴费通知单_TEST_ONLY.pdf（真实 PDF；fitz 内置字体无 CJK 字形→正文 ASCII，金额与期间为验收锚点）
{
  const lines = [
    "TEST_ONLY SYNTHETIC FIXTURE - C11 acceptance - not from any real project",
    "Utility Payment Notice (property metering)",
    "Meter: M-01  Period: 2023  Amount due: 22.00",
    "Ledger total (current period): 66.00  Meters: M-01 22.00 / M-02 20.00 / M-03 24.00",
    "Out-of-period reading 2022Q4: 12.00 (excluded from current period)",
    "Policy basis: Property Energy Metering Policy (current version, effective 2023-01-01)",
  ];
  build("property/缴费通知单_TEST_ONLY.pdf", sha(JSON.stringify(lines)), (abs) => buildPdf(abs, lines));
}

console.log(JSON.stringify({ ok: true, built: outputs }, null, 2));
