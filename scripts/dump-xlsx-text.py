# 表格原件 → 纯文本（轻量定位摘要附文用，src/light-summary.mjs 唯一调用方）。
# 为什么独立成脚本：Windows 下 node 无 xlsx 读取器，openpyxl read-only 是唯一现成通道；
# stdout 有界（每表限行、单元格限长），截断显式标注——摘要侧"数量带分母"纪律要求分母可见。
# 只读原件（read_only=True），不写不改；输出 utf-8（py-spawn 钉 PYTHONIOENCODING）。
# 用法：python dump-xlsx-text.py <xlsx绝对路径> [--max-rows 400] [--max-cell 200]
import sys
import argparse

sys.stdout.reconfigure(encoding="utf-8")

from openpyxl import load_workbook


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("path")
    ap.add_argument("--max-rows", type=int, default=400)
    ap.add_argument("--max-cell", type=int, default=200)
    a = ap.parse_args()
    try:
        wb = load_workbook(a.path, read_only=True, data_only=True)
    except TypeError:
        # WPS 产件样式表损坏（fills 非法节点，openpyxl 解析即崩，2026-12-08 真实项目台账V2 实案）：
        # 内存副本替换最小 styles.xml 后重读——只弃样式不弃数据，原件一字不动。
        import io
        import zipfile

        minimal = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            "<fonts count=\"1\"><font><sz val=\"11\"/><name val=\"Calibri\"/></font></fonts>"
            "<fills count=\"1\"><fill><patternFill patternType=\"none\"/></fill></fills>"
            "<borders count=\"1\"><border/></borders>"
            "<cellStyleXfs count=\"1\"><xf/></cellStyleXfs>"
            "<cellXfs count=\"1\"><xf/></cellXfs></styleSheet>"
        )
        buf = io.BytesIO()
        with zipfile.ZipFile(a.path) as zin, zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zout:
            for it in zin.infolist():
                data = minimal.encode("utf-8") if it.filename == "xl/styles.xml" else zin.read(it.filename)
                zout.writestr(it, data)
        buf.seek(0)
        wb = load_workbook(buf, read_only=True, data_only=True)
        print("〔样式表损坏，已按最小样式内存副本读取（数据完整，原件未改）〕")
    for ws in wb.worksheets:
        rows = ws.max_row or 0
        print(f"## 工作表：{ws.title}（共 {rows} 行）")
        shown = 0
        for row in ws.iter_rows(values_only=True):
            if shown >= a.max_rows:
                print(f"〔另有 {rows - shown} 行未展示（每表限 {a.max_rows} 行）〕")
                break
            cells = []
            for v in row:
                s = "" if v is None else str(v)
                if len(s) > a.max_cell:
                    s = s[: a.max_cell] + f"…〔单元格截断，原 {len(s)} 字符〕"
                cells.append(s.replace("\t", " ").replace("\n", " "))
            print("\t".join(cells))
            shown += 1
        print()
    wb.close()


if __name__ == "__main__":
    main()