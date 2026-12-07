import { spawnSync } from "node:child_process";
import { PY } from "../src/py-cmd.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOOLS_DIR } from "../src/discipline-gates.mjs";

const py = (args, input) => {
  const r = spawnSync(PY.cmd, [...PY.args, "-B", ...args], { input, encoding: "utf-8", timeout: 60_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`自测底稿生成失败：${r.stdout}${r.stderr}`);
  return r.stdout.trim();
};

export const paperRel = (issueId, slug = "自测事项") => `analysis/底稿/底稿_${issueId}_${slug}.xlsx`;

/** 按本问题素材包全量写一份三区 Excel 底稿（未装配，与真实写手同一生成工具）；note 落 B 区供假复核读取。 */
export function writePaper(root, issueId, note, { slug, sampleRows, fileId } = {}) {
  const dir = join(root, "materials", issueId); // 素材包目录按 issueId（线索号目录由调用方传入）；fileId 单独控制底稿文件名（新口径：文件名挂问题号）
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf-8"));
  const records = readFileSync(join(dir, "detail.jsonl"), "utf-8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  const sheets = manifest.details.map((d, i) => {
    const rows = records.filter((r) => (r.table ?? "_default") === d.table);
    const columns = d.columns ?? [...new Set(rows.flatMap((r) => Object.keys(r).filter((k) => k !== "table")))];
    const values = rows.map((r) => columns.map((c) => r[c] ?? null));
    return { name: i ? `核对主题${i + 1}` : "核对明细", group: `主题${i + 1}`, note: "来源：本问题素材包；期间：自测期间；全量明细逐行列示", sections: [
      { zone: "A", title: d.table, headers: columns, rows: sampleRows ? values.slice(0, sampleRows) : values },
      { zone: "B", title: "核对过程", headers: ["核对过程"], rows: [[note]] },
      { zone: "C", title: "结论依据", headers: ["核查结论"], rows: [["结论以原始凭证为准"]] },
    ] };
  });
  const rel = paperRel(fileId ?? issueId, slug);
  py([join(TOOLS_DIR, "xlsx_workpaper.py"), "-"], JSON.stringify({ out: join(root, rel), sheets }));
  return rel;
}

/** 底稿全部单元格文字（含装配后的全量明细 sheet）。 */
export function paperText(file) {
  return py(["-c", "import sys; from openpyxl import load_workbook; w=load_workbook(sys.argv[1]); sys.stdout.reconfigure(encoding='utf-8'); print('\\n'.join(str(c.value) for s in w.worksheets for row in s.iter_rows() for c in row if c.value is not None)); w.close()", file]);
}

export const sheetNames = (file) => JSON.parse(py(["-c", "import json,sys; from openpyxl import load_workbook; w=load_workbook(sys.argv[1]); print(json.dumps(w.sheetnames, ensure_ascii=False)); w.close()", file]));

/** 首 sheet 改名（模拟写手绕过生成工具手改工作簿）。 */
export function renameFirstSheet(file, name) {
  py(["-c", "import sys; from openpyxl import load_workbook; w=load_workbook(sys.argv[1]); w.worksheets[0].title=sys.argv[2]; w.save(sys.argv[1]); w.close()", file, name]);
}
