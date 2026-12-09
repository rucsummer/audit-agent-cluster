#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""清单写出器（deliverables.mjs 的 python 侧）。

stdin 读 JSON（utf-8）：
  {"path": "...", "sheet": "名称", "columns": ["列头", ...],
   "rows": [[v, ...], ...], "append": false,
   "extraSheets": [{"name": "分页名", "columns": [...], "rows": [[...]]}, ...]  # 可选}
extraSheets（2026-11-18 A2：核查清单「总表+每线索一页」）：主 sheet 之后追加分页；
仅非 append 模式支持；分页同守平表纪律（列头一行+数据行，不合并不计算）。
append=true 且文件已存在：读首 sheet 现有行，按 columns 对齐追加（缺列补空），
不重复追加：若某标识列（第一个 column）值已存在则跳过该行。
铁律（输出物格式契约总则2 + 索引与编号规范3.3）：
  · 数据 sheet 禁合并、禁小计行、禁脚注行——本脚本只做平表写入；
  · 表头一行，列集封闭；值原样写，不做任何计算/改写。
"""
import json
import os
import re
import sys

import openpyxl


def read_payload():
    raw = sys.stdin.buffer.read().decode("utf-8")
    return json.loads(raw)


def norm(v):
    # None/空串原样；数值保留；其余转字符串
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return v
    s = str(v)
    return s if s != "" else None


def safe_name(n):
    # Excel sheet 名禁字符 : \ / ? * [ ]，最长 31
    return re.sub(r'[:\\/?*\[\]]', "-", str(n))[:31] or "sheet"

def main():
    p = read_payload()
    path, sheet = p["path"], p.get("sheet", "清单")
    extra = p.get("extraSheets") or []
    columns = [str(c) for c in p["columns"]]
    rows = p.get("rows", [])
    append = bool(p.get("append"))
    if append and extra:
        raise SystemExit("append 模式不支持 extraSheets（分页只随整表重写）")

    wb = None
    if append and os.path.exists(path) and os.path.getsize(path) > 0:
        wb = openpyxl.load_workbook(path)
        ws = wb[wb.sheetnames[0]]
        hdr = [str(c.value).strip() if c.value is not None else "" for c in ws[1]]
        # 以文件现有列为准，本次新增列补在表尾
        for c in columns:
            if c not in hdr:
                hdr.append(c)
                ws.cell(row=1, column=len(hdr), value=c)
        idx = {c: hdr.index(c) for c in hdr}
        key_col = columns[0]
        existing = set()
        if key_col in idx:
            for r in ws.iter_rows(min_row=2, values_only=True):
                v = r[idx[key_col]]
                if v is not None:
                    existing.add(str(v))
        for row in rows:
            key = row[0]
            if key is not None and str(key) in existing:
                continue
            ws.append([None] * len(hdr))
            rr = ws.max_row
            for ci, col in enumerate(columns):
                if ci < len(row) and col in idx:
                    ws.cell(row=rr, column=idx[col] + 1, value=norm(row[ci]))
        wb.save(path)
        print(f"OK append {path} rows={ws.max_row - 1} cols={len(hdr)}")
        return

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = safe_name(sheet)
    ws.append(columns)
    for row in rows:
        ws.append([norm(v) for v in row[: len(columns)]])
    for es in extra:
        ws2 = wb.create_sheet(safe_name(es.get("name", "分页")))
        cols2 = [str(c) for c in es.get("columns", [])]
        if cols2:
            ws2.append(cols2)
        for row in es.get("rows", []):
            ws2.append([norm(v) for v in (row[: len(cols2)] if cols2 else row)])
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    wb.save(path)
    print(f"OK write {path} rows={len(rows)} cols={len(columns)} sheet={sheet} extra={len(extra)}")


if __name__ == "__main__":
    main()
