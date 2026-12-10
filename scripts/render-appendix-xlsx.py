# -*- coding: utf-8 -*-
"""方案附表 md → xlsx（每个 ## Tn 节一张 sheet；纯结构映射，不改事实）

用法：python scripts/render-appendix-xlsx.py <src.md> <out.xlsx> [前言sheet名]
- 第三参可选：无 ## 节的整表文档（如 S4 问题清单候选）唯一的 '_前言' 网格改用该名（缺省「前言」）。
- 节识别：以 `## ` 开头的行（如 "## T13 程序执行明细"）→ 新 sheet，sheet 名 = "Tn 名称"（≤31 字符）。
- 表识别：节内第一张 pipe 表 → 该 sheet 的网格；表前散文 → 顶部说明行（合并单元格）。
- 无表的节：散文逐行进 A 列。
- 版式：表头加粗白字深蓝底、冻结首行、全边框、列宽按内容（上限 60）。
"""
import re, sys
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.utils import get_column_letter

HEADER_FILL = PatternFill('solid', fgColor='1F4E79')
HEADER_FONT = Font(bold=True, color='FFFFFF', size=11)
BODY_FONT = Font(size=11)
THIN = Side(style='thin', color='999999')
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
WRAP = Alignment(wrap_text=True, vertical='top')


def split_sections(lines):
    """返回 [(title, [lines])]，第一个无 ## 前缀的块挂到 '_前言'。"""
    sections, cur_title, cur = [], '_前言', []
    for ln in lines:
        m = re.match(r'^##\s+(.+?)\s*$', ln)
        if m:
            sections.append((cur_title, cur)); cur_title, cur = m.group(1), []
        else:
            cur.append(ln)
    sections.append((cur_title, cur))
    return [(t, ls) for t, ls in sections if t != '_前言' or any(x.strip() for x in ls)]


def parse_table(tbl_lines):
    rows = []
    for ln in tbl_lines:
        # 单元格内 pipe 的转义约定为 \|（同 src/index-check.mjs publishedOccurrences 口径）：
        # 按未转义 | 切分再还原，否则含 \| 的单元格会被多切一列、与表头列数错配。
        cells = [c.strip().replace('\\|', '|') for c in re.split(r'(?<!\\)\|', ln.strip().strip('|'))]
        rows.append(cells)
    return [r for r in rows if not all(re.fullmatch(r':?-{2,}:?', c or '---') for c in r)]


def main():
    src, out = sys.argv[1], sys.argv[2]
    preface_sheet = sys.argv[3] if len(sys.argv) > 3 else None
    with open(src, encoding='utf-8') as f:
        lines = f.read().splitlines()

    wb = Workbook()
    wb.remove(wb.active)
    made = 0
    for title, sec_lines in split_sections(lines):
        # 表前散文 / 表
        prose, tbl, in_tbl = [], [], False
        rest = [ln for ln in sec_lines if ln.strip() and not re.match(r'^#', ln)]
        i = 0
        while i < len(rest):
            ln = rest[i]
            if ln.strip().startswith('|'):
                while i < len(rest) and rest[i].strip().startswith('|'):
                    tbl.append(rest[i]); i += 1
                in_tbl = True
                break  # 只取第一张表，其余散文并入说明
            prose.append(ln); i += 1
        if in_tbl:
            prose += rest[i:]
        name = re.sub(r'[\\/*?\[\]:]', ' ', title)[:31] or f'表{made+1}'
        if name == '_前言':
            name = preface_sheet or '前言'
        ws = wb.create_sheet(name)
        rowno = 1
        if prose:
            ws.cell(row=rowno, column=1, value=' / '.join(p.strip() for p in prose if p.strip())[:2000]).font = Font(italic=True, size=10, color='555555')
            ws.merge_cells(start_row=rowno, start_column=1, end_row=rowno, end_column=8)
            rowno += 1
        rows = parse_table(tbl) if tbl else []
        if rows:
            ncol = max(len(r) for r in rows)
            for ri, row in enumerate(rows):
                for ci in range(ncol):
                    c = ws.cell(row=rowno + ri, column=ci + 1, value=(row[ci] if ci < len(row) else ''))
                    c.border = BORDER; c.alignment = WRAP
                    if ri == 0:
                        c.fill = HEADER_FILL; c.font = HEADER_FONT
                    else:
                        c.font = BODY_FONT
            for ci in range(ncol):
                width = 10
                for ri in range(len(rows)):
                    v = str(rows[ri][ci] if ci < len(rows[ri]) else '')
                    width = max(width, min(60, max(len(x) for x in v.split('\n')) * 2 + 2))
                ws.column_dimensions[get_column_letter(ci + 1)].width = width
            ws.freeze_panes = ws.cell(row=rowno, column=1)
            rowno += len(rows)
        else:
            for ln in rest:
                ws.cell(row=rowno, column=1, value=ln.strip()).font = BODY_FONT
                rowno += 1
            ws.column_dimensions['A'].width = 60
        made += 1

    if made == 0:
        ws = wb.create_sheet('附表')
        for ln in lines:
            if ln.strip():
                ws.append([ln.strip()])
        made = 1
    wb.save(out)
    # 确定性渲染（A2 快照绑定前提）：zip 条目时间戳 + core.xml 的 dcterms:modified 一并钉平——
    # openpyxl 保存时覆盖 wb.properties.modified（properties 钉法不够），须保存后整 zip 重写。
    # 同输入同字节：resume 重渲染不漂移，批次快照跨 run 稳定（c11 测试侧 normalizeDocx 同款思路的生产落点）。
    import zipfile, shutil, re as _re
    tmp = out + ".tmp-pin"
    with zipfile.ZipFile(out) as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == "docProps/core.xml":
                data = _re.sub(rb"(dcterms:modified[^>]*>)[^<]+", rb"\g<1>1980-01-01T00:00:00Z", data)
                data = _re.sub(rb"(dcterms:created[^>]*>)[^<]+", rb"\g<1>1980-01-01T00:00:00Z", data)
            item.date_time = (1980, 1, 1, 0, 0, 0)
            zout.writestr(item, data)
    shutil.move(tmp, out)
    print(f"OK {out} sheets={made}")

if __name__ == '__main__':
    main()
