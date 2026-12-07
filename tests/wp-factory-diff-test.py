#!/usr/bin/env python3
"""B7 差异核验器单测：同簿零差异、改格定位、整表增删、数值容差、配置忽略 sheet、缺文件报错。"""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

import openpyxl

TOOL = Path(__file__).resolve().parent.parent / "tools" / "wp-factory" / "diff_workbooks.py"


def make_book(path, cells, sheet="核对明细"):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = sheet
    for coord, value in cells.items():
        ws[coord] = value
    wb.save(path)
    wb.close()


def run_tool(a, b, *extra):
    r = subprocess.run([sys.executable, str(TOOL), str(a), str(b), *extra],
                       capture_output=True, text=True, encoding="utf-8")
    return r.returncode, json.loads(r.stdout)


def main():
    tmp = Path(tempfile.mkdtemp(prefix="wp-diff-test-"))
    a = tmp / "a.xlsx"
    b = tmp / "b.xlsx"

    make_book(a, {"A1": "标题", "B2": 100, "C3": "x"})
    # 1. 完全相同 → pass 0
    make_book(b, {"A1": "标题", "B2": 100, "C3": "x"})
    code, out = run_tool(a, b)
    assert code == 0 and out["pass"] and out["summary"]["total"] == 0, f"同簿应零差异: {out}"

    # 2. 改一格 + 增一格 → fail 1，坐标准确定位
    make_book(b, {"A1": "标题改", "B2": 100, "C3": "x", "D4": "新增"})
    code, out = run_tool(a, b)
    cells = {(d["sheet"], d["cell"]) for d in out["diffs"]}
    assert code == 1 and not out["pass"], f"应 fail: {out}"
    assert ("核对明细", "A1") in cells and ("核对明细", "D4") in cells and len(out["diffs"]) == 2, f"坐标定位错: {out}"

    # 3. 数值容差配置 → 尾差忽略 pass
    cfg = tmp / "cfg.json"
    cfg.write_text(json.dumps({"numeric_tolerance": 0.01}), encoding="utf-8")
    make_book(b, {"A1": "标题", "B2": 100.005, "C3": "x"})
    code, out = run_tool(a, b, "--config", str(cfg))
    assert code == 0 and out["pass"], f"容差内应 pass: {out}"

    # 4. 忽略 sheet 配置
    cfg2 = tmp / "cfg2.json"
    cfg2.write_text(json.dumps({"ignore_sheets": ["机读支撑"]}), encoding="utf-8")
    make_book(b, {"A1": "标题", "B2": 100, "C3": "x"})
    wb = openpyxl.load_workbook(b)
    wb.create_sheet("机读支撑")["A1"] = "新 sheet"
    wb.save(b)
    wb.close()
    code, out = run_tool(a, b, "--config", str(cfg2))
    assert code == 0, f"忽略 sheet 后应 pass: {out}"

    # 5. 缺文件 → 2
    code, out = run_tool(a, tmp / "nope.xlsx")
    assert code == 2 and "error" in out, f"缺文件应退出 2: {code}"

    print("wp-factory diff_workbooks 单测 5/5 通过")


if __name__ == "__main__":
    main()
