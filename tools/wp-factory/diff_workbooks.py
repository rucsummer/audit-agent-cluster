#!/usr/bin/env python3
"""wp-factory B7 逐格差异核验器（施工单 #20，收编各包手写 diff 脚本为通用件）。

普适性四原则遵守：零项目硬编码（输入只有两本 xlsx + 可选配置）；规则配置化；
输出统一 JSON（pass/fail + 逐条坐标 + 归因），供装配闸汇总"出厂检验单"。

用法：
  python tools/wp-factory/diff_workbooks.py <改前.xlsx> <改后.xlsx> [--config config/<项目>.json]

config（可选）：
  {"ignore_sheets": ["索引"], "tolerance": 0.01}   # 忽略 sheet 名列表；数值容差（默认精确比较）

退出码：0=无差异（pass），1=有差异（fail，差异清单在 stdout JSON），2=用法/读取错误。
"""
import json
import sys
from pathlib import Path

from openpyxl import load_workbook


def cell_key(cell):
    return f"{cell.parent.title}!{cell.coordinate}"


def norm(value, tolerance):
    # 数值统一按容差量化（int 与 float 一视同仁）；容差内视为同
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if tolerance:
            return ("num", round(float(value) / tolerance))
        return ("num", value)
    return ("text", "" if value is None else str(value))


def diff_workbooks(before_path, after_path, config=None):
    config = config or {}
    ignore = set(config.get("ignore_sheets", []))
    tolerance = config.get("tolerance")
    wb_a = load_workbook(before_path, data_only=False)
    wb_b = load_workbook(after_path, data_only=False)
    diffs = []
    try:
        sheets_a, sheets_b = set(wb_a.sheetnames), set(wb_b.sheetnames)
        for name in sorted(sheets_a - sheets_b):
            if name not in ignore:
                diffs.append({"cell": f"{name}!*", "kind": "sheet_removed", "left": name, "right": None})
        for name in sorted(sheets_b - sheets_a):
            if name not in ignore:
                diffs.append({"cell": f"{name}!*", "kind": "sheet_added", "left": None, "right": name})
        for name in sorted(sheets_a & sheets_b):
            if name in ignore:
                continue
            ws_a, ws_b = wb_a[name], wb_b[name]
            max_row = max(ws_a.max_row, ws_b.max_row)
            max_col = max(ws_a.max_column, ws_b.max_column)
            for row in range(1, max_row + 1):
                for col in range(1, max_col + 1):
                    va = ws_a.cell(row, col).value
                    vb = ws_b.cell(row, col).value
                    if norm(va, tolerance) != norm(vb, tolerance):
                        diffs.append({"cell": cell_key(ws_b.cell(row, col)), "kind": "value",
                                      "left": None if va is None else str(va)[:80],
                                      "right": None if vb is None else str(vb)[:80]})
    finally:
        wb_a.close()
        wb_b.close()
    return {"tool": "wp-factory/diff_workbooks", "pass": not diffs,
            "summary": {"diff_count": len(diffs)}, "diffs": diffs[:500]}


def main(argv):
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    config = {}
    if "--config" in argv:
        i = argv.index("--config")
        config = json.loads(Path(argv[i + 1]).read_text(encoding="utf-8"))
    try:
        result = diff_workbooks(argv[1], argv[2], config)
    except Exception as e:  # 读取错误如实报，不猜
        print(json.dumps({"tool": "wp-factory/diff_workbooks", "pass": False,
                          "error": f"{type(e).__name__}: {e}"}, ensure_ascii=False))
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=1))
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
