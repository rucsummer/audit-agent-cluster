#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""xlsx 实用档润色（输出物格式契约总则2：所有 xlsx 交付物过 excel-beautify）。

实用档子集（references/xlsx-craft.md §五/§七）：
  · 表头：深色填充 + 反白粗体字；
  · 冻结首行（A2）、自动筛选覆盖全表；
  · 列宽按内容估算（visual_len），长文本列宽兜底 + wrap_text；
  · 数据行 >20 行启用斑马纹（极浅填充铺整行）；
  · 数值列 number_format 千分位（#,##0.00，整数列 #,##0）。

skill 硬规矩②：只动样式五属性（font/fill/border/alignment/number_format），
不动任何 value、不动表结构、不增删行列、禁合并。
"""
import math
import sys

import openpyxl
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

HEADER_FILL = PatternFill("solid", fgColor="1F4E79")
HEADER_FONT = Font(bold=True, color="FFFFFF", size=11)
ZEBRA_FILL = PatternFill("solid", fgColor="F2F6FA")
BASE_FONT_SZ = 11.0
LINE_HEIGHT_RATIO = 1.42
CELL_PADDING_PT = 2.0
CAPACITY_SAFETY = 0.93
LONG_TEXT_MIN = 24.0  # 长文本列宽兜底
LONG_TEXT_MAX = 60.0
MAX_WIDTH = 60.0


def visual_len(s):
    w = 0.0
    for ch in str(s):
        if ord(ch) > 0x2E80:
            w += 2
        elif ch in "iljI.,;:'()[]":
            w += 0.45
        elif ch.islower():
            w += 0.75
        else:
            w += 1
    return w


def looks_numeric(values):
    xs = [v for v in values if isinstance(v, (int, float)) and not isinstance(v, bool)]
    return len(xs) > 0 and len(xs) >= len(values) * 0.8


def polish(path):
    wb = openpyxl.load_workbook(path)
    for ws in wb.worksheets:
        if ws.max_row < 1 or ws.max_column < 1:
            continue
        hdr = [c.value for c in ws[1]]
        for c in ws[1]:
            c.font = HEADER_FONT
            c.fill = HEADER_FILL
            c.alignment = Alignment(vertical="center", wrap_text=True)
        for j in range(1, ws.max_column + 1):
            longest = 0.0
            is_num = looks_numeric(
                [ws.cell(row=i, column=j).value for i in range(2, min(ws.max_row, 200) + 1)]
            )
            for i in range(1, ws.max_row + 1):
                v = ws.cell(row=i, column=j).value
                if v is None:
                    continue
                longest = max(longest, visual_len(v))
            width = min(max(longest * 1.1 + 2, 6), MAX_WIDTH)
            if not is_num and width > LONG_TEXT_MIN:
                # 长文本列：兜底宽度 + wrap
                width = min(max(width, LONG_TEXT_MIN), LONG_TEXT_MAX)
                for i in range(2, ws.max_row + 1):
                    cell = ws.cell(row=i, column=j)
                    cell.alignment = Alignment(vertical="top", wrap_text=True)
            ws.column_dimensions[get_column_letter(j)].width = width
            if is_num:
                has_frac = any(
                    isinstance(ws.cell(row=i, column=j).value, float)
                    and not float(ws.cell(row=i, column=j).value).is_integer()
                    for i in range(2, ws.max_row + 1)
                )
                fmt = "#,##0.00" if has_frac else "#,##0"
                for i in range(2, ws.max_row + 1):
                    cell = ws.cell(row=i, column=j)
                    if isinstance(cell.value, (int, float)) and not isinstance(cell.value, bool):
                        cell.number_format = fmt
        # 长文本行高按内容算（wrap 的列）
        for i in range(2, ws.max_row + 1):
            need = BASE_FONT_SZ * LINE_HEIGHT_RATIO + CELL_PADDING_PT
            for j in range(1, ws.max_column + 1):
                cell = ws.cell(row=i, column=j)
                v = cell.value
                if v is None or not (cell.alignment and cell.alignment.wrap_text):
                    continue
                col_w = ws.column_dimensions[get_column_letter(j)].width or 8.43
                cap = max(col_w * (BASE_FONT_SZ / BASE_FONT_SZ) * CAPACITY_SAFETY, 1.0)
                lines = 0
                for para in str(v).split("\n"):
                    lines += max(1, math.ceil(visual_len(para) / cap))
                need = max(need, lines * BASE_FONT_SZ * LINE_HEIGHT_RATIO + CELL_PADDING_PT)
            ws.row_dimensions[i].height = need
        if ws.max_row - 1 > 20:
            for i in range(2, ws.max_row + 1):
                if i % 2 == 0:
                    for j in range(1, ws.max_column + 1):
                        ws.cell(row=i, column=j).fill = ZEBRA_FILL
        ws.freeze_panes = "A2"
        ws.auto_filter.ref = f"A1:{get_column_letter(ws.max_column)}{ws.max_row}"
    wb.save(path)
    print(f"OK polish {path}")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.stderr.write("usage: xlsx_polish.py <file.xlsx>\n")
        sys.exit(2)
    polish(sys.argv[1])
