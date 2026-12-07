# -*- coding: utf-8 -*-
"""审计方案 md → docx（试点项目样张版式；纯结构映射，不改事实）

用法：python scripts/render-plan-docx.py <src.md> <out.docx> [template.docx]
- 版式取自示例商场报告样张（标题/页面设置克隆自集团模板）；样张缺失时退化为 python-docx 默认版式，不失败。
- 结构映射：# → 文件大标题（居中），## → 一级标题（一、二、…），### → 二级标题，
  pipe 表 → docx 表格（全边框），- 列表 → 项目符号段，**粗体** → run 级加粗。
"""
import re, sys
from pathlib import Path
from docx import Document
from docx.shared import Pt
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

DEFAULT_TEMPLATE = str(Path(__file__).resolve().parent.parent / "tools" / "templates" / "审计方案_模板.docx")

def main():
    src, out = sys.argv[1], sys.argv[2]
    template = sys.argv[3] if len(sys.argv) > 3 else DEFAULT_TEMPLATE

    try:
        doc = Document(template)
        body = doc.element.body
        for child in list(body):
            if child.tag != qn('w:sectPr'):
                body.remove(child)
    except Exception:
        doc = Document()  # 样张缺失退化：版式降级不停线（渲染产物仍在）

    # 试点项目样张缺 Word 内置列表样式（p6 实踩 KeyError: no style with name 'List Number'）——
    # 样式缺失时降级为正文段落并把序号/圆点符号内嵌进文本，结构不丢、渲染不停线
    _style_names = {s.name for s in doc.styles}
    def list_para(marker, text, num_prefix=""):
        if marker == "bullet" and "List Bullet" in _style_names:
            p = doc.add_paragraph(style="List Bullet"); add_runs(p, text); return
        if marker == "number" and "List Number" in _style_names:
            p = doc.add_paragraph(style="List Number"); add_runs(p, text); return
        p = doc.add_paragraph(); add_runs(p, ("• " if marker == "bullet" else num_prefix) + text)
    def set_borders(tbl):
        tblPr = tbl._tbl.tblPr
        borders = OxmlElement('w:tblBorders')
        for edge in ('top', 'left', 'bottom', 'right', 'insideH', 'insideV'):
            el = OxmlElement(f'w:{edge}')
            el.set(qn('w:val'), 'single'); el.set(qn('w:sz'), '4')
            el.set(qn('w:space'), '0'); el.set(qn('w:color'), '000000')
            borders.append(el)
        tblPr.append(borders)

    BOLD_RE = re.compile(r'\*\*(.+?)\*\*')

    def add_runs(p, text, base_bold=False):
        pos = 0
        for m in BOLD_RE.finditer(text):
            if m.start() > pos:
                r = p.add_run(text[pos:m.start()]); r.bold = base_bold or None
            r = p.add_run(m.group(1)); r.bold = True
            pos = m.end()
        if pos < len(text):
            r = p.add_run(text[pos:]); r.bold = base_bold or None

    def parse_table(lines):
        rows = []
        for ln in lines:
            cells = [c.strip() for c in ln.strip().strip('|').split('|')]
            rows.append(cells)
        return [r for r in rows if not all(re.fullmatch(r':?-{2,}:?', c or '---') for c in r)]

    with open(src, encoding='utf-8') as f:
        lines = f.read().splitlines()

    i = 0
    while i < len(lines):
        ln = lines[i].rstrip()
        if not ln.strip():
            i += 1; continue
        if ln.lstrip().startswith('|'):
            tbl_lines = []
            while i < len(lines) and lines[i].strip().startswith('|'):
                tbl_lines.append(lines[i]); i += 1
            rows = parse_table(tbl_lines)
            if rows:
                ncol = max(len(r) for r in rows)
                t = doc.add_table(rows=len(rows), cols=ncol)
                set_borders(t)
                for ri, row in enumerate(rows):
                    for ci in range(ncol):
                        cell = t.cell(ri, ci)
                        cell.text = ''
                        p = cell.paragraphs[0]
                        add_runs(p, row[ci] if ci < len(row) else '', base_bold=(ri == 0))
            continue
        m = re.match(r'^(#{1,6})\s+(.*)$', ln)
        if m:
            level, text = len(m.group(1)), m.group(2).strip()
            if level == 1:
                p = doc.add_paragraph(); p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                r = p.add_run(text); r.bold = True; r.font.size = Pt(22)
            elif level == 2:
                p = doc.add_heading('', level=1); add_runs(p, text)
            else:
                p = doc.add_heading('', level=2); add_runs(p, text)
            i += 1; continue
        m = re.match(r'^([-*])\s+(.*)$', ln.strip())
        if m:
            list_para("bullet", m.group(2))
            i += 1; continue
        m = re.match(r'^(\d+[.、])\s*(.*)$', ln.strip())
        if m:
            list_para("number", m.group(2), num_prefix=m.group(1) + " ")
            i += 1; continue
        p = doc.add_paragraph(); add_runs(p, ln.strip())
        i += 1

    doc.save(out)
    print(f"OK {out}")

if __name__ == '__main__':
    main()
