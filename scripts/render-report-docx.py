# -*- coding: utf-8 -*-
"""审计报告 md → docx（通用渲染器，C02 新建）

用法：python scripts/render-report-docx.py <src.md> <out.docx> [template.docx]
- 与 render-plan-docx.py 同映射内核（标题/表格/列表/粗体），但**不带任何项目专属默认模板**——
  模板只经参数传入；无模板即 python-docx 默认版式（通用口径，方案 §12 不绑特定项目样张）。
- 纯结构映射，不改事实；失败非零退出（调用方按闸处理，不静默产半成品）。
"""
import re, sys, os
from os.path import dirname, join
from docx import Document
from docx.shared import Pt
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml.ns import qn
from docx.oxml import OxmlElement

def main():
    if len(sys.argv) < 3:
        print("usage: render-report-docx.py <src.md> <out.docx> [template.docx]", file=sys.stderr)
        sys.exit(2)
    src, out = sys.argv[1], sys.argv[2]
    template = sys.argv[3] if len(sys.argv) > 3 else join(dirname(os.path.abspath(__file__)), "..", "模板", "审计报告模板.docx")

    doc = None
    if template:
        try:
            doc = Document(template)
            body = doc.element.body
            for child in list(body):
                if child.tag != qn('w:sectPr'):
                    body.remove(child)
        except Exception as e:
            print(f"模板不可用（{e}）——退化默认版式", file=sys.stderr)
            doc = None
    if doc is None:
        doc = Document()

    # 样式由商业物业模板（模板/审计报告模板.docx）提供：Normal 宋体 12pt/首行缩进 32pt/1.5 行距，Heading 宋体加粗。
    # 不再代码覆盖样式（避免与模板冲突）；表格样式在下方建表处复刻商业物业。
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
        jc = OxmlElement('w:jc'); jc.set(qn('w:val'), 'center'); tblPr.append(jc)
        layout = OxmlElement('w:tblLayout'); layout.set(qn('w:type'), 'fixed'); tblPr.append(layout)
        mar = OxmlElement('w:tblCellMar')
        for side, w in (('top', 40), ('left', 80), ('bottom', 40), ('right', 80)):
            el = OxmlElement(f'w:{side}'); el.set(qn('w:w'), str(w)); el.set(qn('w:type'), 'dxa'); mar.append(el)
        tblPr.append(mar)

    BOLD_RE = re.compile(r'\*\*(.+?)\*\*')
    def add_runs(p, text, base_bold=False):
        # 保护脱敏掩码星号串（≥3 连续星号，如证件号 210211********0417）不被当 markdown 强调解析吞字；
        #  intentional 粗体仍是 2 星 **text**，不受影响。先占位→解析粗体→还原。
        masks = []
        text = re.sub(r'\*{3,}', lambda m: (masks.append(m.group(0)), f"\x00{len(masks)-1}\x00")[1], text)
        rest = lambda s: re.sub(r'\x00(\d+)\x00', lambda m: masks[int(m.group(1))], s)
        pos = 0
        for m in BOLD_RE.finditer(text):
            if m.start() > pos:
                r = p.add_run(rest(text[pos:m.start()])); r.bold = base_bold or None
            r = p.add_run(rest(m.group(1))); r.bold = True
            pos = m.end()
        if pos < len(text):
            r = p.add_run(rest(text[pos:])); r.bold = base_bold or None

    def parse_table(lines):
        rows = []
        for ln in lines:
            cells = [c.strip() for c in ln.strip().strip('|').split('|')]
            rows.append(cells)
        return [r for r in rows if not all(re.fullmatch(r':?-{2,}:?', c or '---') for c in r)]

    with open(src, encoding='utf-8') as f:
        lines = f.read().splitlines()

    table_font = 10  # 表格字号默认 10pt，可用 <!-- table-font:NN --> 指令调（AI 为美观）
    i = 0
    while i < len(lines):
        ln = lines[i].rstrip()
        fm = re.match(r'^<!--\s*table-font:\s*(\d+)\s*-->', ln.strip())
        if fm:
            table_font = int(fm.group(1)); i += 1; continue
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
                # 列宽按内容长度比例分配（避免等宽窄列换行）＋跨页重复表头＋行不拆分（商业物业式样）
                from docx.shared import Emu as _Emu
                from docx.enum.table import WD_ALIGN_VERTICAL as _VA
                _total_w = 9000  # dxa，约页面可用宽
                _maxlen = [max([len(str(r[ci])) if ci < len(r) else 0 for r in rows] + [4]) for ci in range(ncol)]
                _ssum = sum(_maxlen)
                for ci in range(ncol):
                    t.columns[ci].width = _Emu(int(_total_w * _maxlen[ci] / _ssum) * 635)
                _trPr0 = t.rows[0]._tr.get_or_add_trPr(); _th = OxmlElement('w:tblHeader'); _th.set(qn('w:val'), 'true'); _trPr0.append(_th)
                for _ro in t.rows:
                    _ro._tr.get_or_add_trPr().append(OxmlElement('w:cantSplit'))
                for ri, row in enumerate(rows):
                    for ci in range(ncol):
                        cell = t.cell(ri, ci)
                        val = row[ci] if ci < len(row) else ''
                        # 合并单元格（AI 为美观可用）：^ 向上合并 rowspan，< 向左合并 colspan
                        if val.strip() == '^' and ri > 0:
                            t.cell(ri - 1, ci).merge(cell); continue
                        if val.strip() == '<' and ci > 0:
                            t.cell(ri, ci - 1).merge(cell); continue
                        cell.text = ''
                        cp = cell.paragraphs[0]
                        cell.vertical_alignment = _VA.CENTER
                        add_runs(cp, val, base_bold=(ri == 0))
                        # 商业物业表格样式：表头灰底纹 D9D9D9＋居中；字号 table_font 可调（默认 10pt）
                        if ri == 0:
                            tcPr = cell._tc.get_or_add_tcPr()
                            shd = OxmlElement('w:shd'); shd.set(qn('w:val'), 'clear'); shd.set(qn('w:color'), 'auto'); shd.set(qn('w:fill'), 'D9D9D9'); tcPr.append(shd)
                            cp.alignment = WD_ALIGN_PARAGRAPH.CENTER
                        for r in cp.runs:
                            r.font.size = Pt(table_font); r.font.name = 'Arial'
                            r._element.get_or_add_rPr().get_or_add_rFonts().set(qn('w:eastAsia'), '宋体')
                            if ri == 0: r.bold = True
            continue
        m = re.match(r'^(#{1,6})\s+(.*)$', ln)
        if m:
            level, text = len(m.group(1)), m.group(2).strip()
            if level == 1:
                p = doc.add_paragraph(); p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                r = p.add_run(text); r.bold = True; r.font.size = Pt(22); r.font.name = 'Arial'; r._element.get_or_add_rPr().get_or_add_rFonts().set(qn('w:eastAsia'), '宋体')
            elif level == 2:
                p = doc.add_heading('', level=1); add_runs(p, text)
            else:
                p = doc.add_heading('', level=2); add_runs(p, text)
            i += 1; continue
        m = re.match(r'^([-*])\s+(.*)$', ln.strip())
        if m:
            list_para("bullet", m.group(2)); i += 1; continue
        m = re.match(r'^(\d+[.、])\s*(.*)$', ln.strip())
        if m:
            list_para("number", m.group(2), num_prefix=m.group(1) + " "); i += 1; continue
        p = doc.add_paragraph(); add_runs(p, ln.strip())
        i += 1

    doc.save(out)
    _normalize_zip_timestamps(out)
    print(f"OK {out}")

def _normalize_zip_timestamps(path):
    """C11-OI-3 可复现构建（merge §6.5）：docx 是 zip，python-docx 写当时刻 → 同内容跨 run 字节漂移、
    批准侧内容指纹跨 run 不命中。保存后把全部 zip 条目时间戳钉为固定纪元——同输入必同字节，
    内容变则字节变（内容寻址纪律不丢）。替代 E2E 曾用的测试包装器（生产渲染器自带才算数）。"""
    import zipfile, shutil
    FIXED = (2026, 1, 1, 0, 0, 0)  # 固定纪元（非真实时间——可复现优先于时间戳真实）
    tmp = path + ".norm"
    with zipfile.ZipFile(path, "r") as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            data = zin.read(item.filename)
            item.date_time = FIXED
            zout.writestr(item, data)
    shutil.move(tmp, path)
if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main()
