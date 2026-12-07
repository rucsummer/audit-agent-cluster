# -*- coding: utf-8 -*-
"""report_docx.py — 审计报告 Word 渲染器（playbook §4.2 六要素 × 集团终版报告版式）。

分工（用户 2026-09-22 决定）：
  · 版式基线＝克隆集团终版报告 docx（`tools/templates/审计报告_模板.docx`，
    由 `tools/make_report_template.py` 从人工终版报告剥离生成）——本脚本不定义
    页面/字体/行距，全部继承模板的 styles.xml 与 sectPr，保证"跟审计部人工出的
    报告长得一样"，G5 审内容不审版式。
  · 内容基线＝spec JSON（结构化、可复核、可重跑）。本脚本只做"spec → docx"的
    机械渲染，**不改写、不补写、不推断任何审计内容**：spec 里没有的字不会出现在
    报告里。这样数字与定性始终可溯源到磁盘产物（对齐 §4.1.2「数据只从既有中间
    产物结构化落表，不重新分析」）。

spec 结构（顶层三键）：
  meta        标题行、说明段、样张/门禁声明、项目元信息
  chapters    正文章节列表（一—五），每章 sections，每节 blocks
  attachments 附件章节列表（六），结构同 chapters

block 类型：
  para          正文段（可带 lead 粗体引导词，如"问题描述："）
  bullets       无序列表段（前缀"· "，不用 Word numbering，避免模板编号定义缺失）
  note          说明/保留段（左缩进 + 不加粗，用于口径说明与局限披露）
  table         表格（headers/rows/aligns/widths/unit/caption/font_pt/border）
  finding_full  一条完整发现：Heading 4 标题 + 五段（问题描述/事实与数据/定性依据/
                影响金额/管理建议）+ 底表引用行
  finding_brief 一条简式发现：Heading 4 标题 + 一段压缩正文 + 底表引用行
  page_break    分页

文字纪律（渲染层强制，不靠 agent 自觉）：
  · 单元格与正文里的 `**…**` 渲染为粗体（台账原文带 markdown 强调）；
  · 表格首行加 tblHeader，跨页自动重复表头（附件 71 行清单必须可读）；
  · 数字列右对齐、文本列居中/左对齐由 spec 的 aligns 指定，渲染器不猜；
  · 每个表格可由 spec 带 unit 行（"单位：元"），右对齐 10.5pt 粗体，同人工报告。

用法：
    python tools/report_docx.py <spec.json> -o <out.docx> [--template 模板.docx]
"""

import argparse
import json
import re
import sys
from pathlib import Path

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Cm, Pt

HERE = Path(__file__).resolve().parent
DEFAULT_TEMPLATE = HERE / "templates" / "审计报告_模板.docx"

EA_FONT = "宋体"          # 中文正文字体（模板 docDefaults eastAsia 亦为宋体）
ASCII_FONT = "Arial"      # 西文字体（模板 Normal 样式 ascii=Arial）
BODY_PT = 12.0            # 小四，与模板 Normal sz=24（半磅）一致
TABLE_PT = 10.0           # 五号，与人工报告表格一致
UNIT_PT = 10.5            # "单位：元" 行，与人工报告一致
TITLE_PT = 20.0           # 大标题，与人工报告封面标题一致
HEADER_FILL = "D9D9D9"    # 表头底纹，取自人工报告 table0 cell0 shd
ALIGN_MAP = {
    "left": WD_ALIGN_PARAGRAPH.LEFT,
    "center": WD_ALIGN_PARAGRAPH.CENTER,
    "right": WD_ALIGN_PARAGRAPH.RIGHT,
    "both": WD_ALIGN_PARAGRAPH.JUSTIFY,
}

_MD_BOLD = re.compile(r"\*\*(.+?)\*\*")


# --------------------------------------------------------------------------
# 底层排版原语
# --------------------------------------------------------------------------
def _set_run_font(run, size=None, bold=None, ea=EA_FONT, ascii_font=ASCII_FONT):
    """同时写 ascii 与 eastAsia，避免中文回落到默认字体（同 plan_docx.py 做法）。"""
    run.font.name = ascii_font
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = OxmlElement("w:rFonts")
        rpr.append(rfonts)
    rfonts.set(qn("w:ascii"), ascii_font)
    rfonts.set(qn("w:hAnsi"), ascii_font)
    rfonts.set(qn("w:eastAsia"), ea)
    if size is not None:
        run.font.size = Pt(size)
    if bold is not None:
        run.font.bold = bold


def _add_md_runs(par, text, size=None, bold=False):
    """把 `**粗体**` 解析成粗体 run，其余为普通 run；换行转 Word 软换行。

    兼容台账截断文本：台账单元格里存在**未配对**的 `**`（截断造成，实测 16 处），
    成对解析后剩下的孤立星号一律删掉——报告里出现裸 `**` 是格式事故，不是内容。
    """
    text = "" if text is None else str(text)
    pos = 0
    for m in _MD_BOLD.finditer(text):
        if m.start() > pos:
            _emit(par, text[pos:m.start()].replace("**", ""), size, bold)
        _emit(par, m.group(1).replace("**", ""), size, True)
        pos = m.end()
    if pos < len(text):
        _emit(par, text[pos:].replace("**", ""), size, bold)
    if not text:
        _emit(par, "", size, bold)


def _emit(par, chunk, size, bold):
    """写入一段文本，内部 \n 转成软换行（同段落内换行，不打断首行缩进语义）。"""
    for i, p in enumerate(chunk.split("\n")):
        run = par.add_run(p)
        _set_run_font(run, size=size, bold=bold)
        if i < len(chunk.split("\n")) - 1:
            run.add_break()


def _no_first_line_indent(par):
    par.paragraph_format.first_line_indent = Pt(0)
    ppr = par._element.get_or_add_pPr()
    ind = ppr.find(qn("w:ind"))
    if ind is None:
        ind = OxmlElement("w:ind")
        ppr.append(ind)
    ind.set(qn("w:firstLine"), "0")
    ind.set(qn("w:firstLineChars"), "0")


def _cell_shade(cell, fill):
    tcpr = cell._element.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill)
    tcpr.append(shd)


def _table_borders(table, style="grid"):
    """grid＝全框单线（人工报告主表样式）；dotted＝内框点线（人工报告附表样式）。"""
    tblpr = table._element.tblPr
    old = tblpr.find(qn("w:tblBorders"))
    if old is not None:
        tblpr.remove(old)
    borders = OxmlElement("w:tblBorders")
    inside = "single" if style == "grid" else "dotted"
    for edge in ("top", "left", "bottom", "right"):
        el = OxmlElement(f"w:{edge}")
        el.set(qn("w:val"), "single")
        el.set(qn("w:color"), "000000")
        el.set(qn("w:sz"), "4")
        el.set(qn("w:space"), "0")
        borders.append(el)
    for edge in ("insideH", "insideV"):
        el = OxmlElement(f"w:{edge}")
        el.set(qn("w:val"), inside)
        el.set(qn("w:color"), "000000")
        el.set(qn("w:sz"), "4")
        el.set(qn("w:space"), "0")
        borders.append(el)
    tblpr.append(borders)


def _repeat_header(row):
    trpr = row._element.get_or_add_trPr()
    el = OxmlElement("w:tblHeader")
    trpr.append(el)


def _fixed_layout(table, widths_cm):
    """固定列宽（人工报告用 tblLayout=fixed + tblGrid），避免长文本把表挤变形。"""
    tblpr = table._element.tblPr
    layout = OxmlElement("w:tblLayout")
    layout.set(qn("w:type"), "fixed")
    tblpr.append(layout)
    table.autofit = False
    grid = table._element.find(qn("w:tblGrid"))
    if grid is not None:
        for i, col in enumerate(grid.findall(qn("w:gridCol"))):
            if i < len(widths_cm):
                col.set(qn("w:w"), str(int(widths_cm[i] * 567)))  # 1cm ≈ 567 twips
    for i, w in enumerate(widths_cm):
        if i >= len(table.columns):
            break
        for cell in table.columns[i].cells:
            cell.width = Cm(w)


# --------------------------------------------------------------------------
# 块级渲染
# --------------------------------------------------------------------------
def add_title(doc, lines):
    for line in lines:
        par = doc.add_paragraph()
        par.alignment = WD_ALIGN_PARAGRAPH.CENTER
        _no_first_line_indent(par)
        run = par.add_run(line)
        _set_run_font(run, size=TITLE_PT, bold=True)


def add_heading(doc, text, level):
    """level 1—4 → Heading 1—4；编号由 spec 写死在 text 里（人工报告亦为手工编号）。"""
    par = doc.add_paragraph(style=f"Heading {level}")
    _add_md_runs(par, text)
    return par


def add_para(doc, text, lead=None, bold=False, size=BODY_PT, align="both"):
    par = doc.add_paragraph()
    par.alignment = ALIGN_MAP.get(align, WD_ALIGN_PARAGRAPH.JUSTIFY)
    if lead:
        run = par.add_run(lead)
        _set_run_font(run, size=size, bold=True)
    _add_md_runs(par, text, size=size, bold=bold)
    return par


def add_note(doc, text):
    """说明/保留段：左缩进 0.74cm、五号、不加粗——用于口径说明与局限披露。

    左对齐而非两端对齐：这类段落常含路径、编号串等不可断行 token，
    两端对齐会把字距拉成"大 悦 城"式空洞（实测踩过）。
    """
    par = doc.add_paragraph()
    par.alignment = WD_ALIGN_PARAGRAPH.LEFT
    par.paragraph_format.left_indent = Cm(0.74)
    par.paragraph_format.first_line_indent = Pt(0)
    _add_md_runs(par, text, size=TABLE_PT)
    return par


def add_bullets(doc, items):
    for it in items:
        par = doc.add_paragraph()
        par.alignment = WD_ALIGN_PARAGRAPH.LEFT
        par.paragraph_format.left_indent = Cm(0.74)
        _no_first_line_indent(par)
        _add_md_runs(par, f"· {it}", size=BODY_PT)


def add_unit_line(doc, text):
    par = doc.add_paragraph()
    par.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    _no_first_line_indent(par)
    run = par.add_run(text)
    _set_run_font(run, size=UNIT_PT, bold=True)


def add_table(doc, headers, rows, aligns=None, widths=None, font_pt=TABLE_PT,
              border="grid", header_fill=HEADER_FILL, caption=None):
    if caption:
        par = doc.add_paragraph()
        par.alignment = WD_ALIGN_PARAGRAPH.CENTER
        _no_first_line_indent(par)
        run = par.add_run(caption)
        _set_run_font(run, size=TABLE_PT, bold=True)

    ncols = len(headers)
    table = doc.add_table(rows=1, cols=ncols)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER
    _table_borders(table, border)

    aligns = aligns or ["center"] * ncols
    aligns = (aligns + ["center"] * ncols)[:ncols]

    hdr = table.rows[0]
    _repeat_header(hdr)

    def fill(cell, text, align, bold):
        """清干净再写：cell.text='' 会留下一个无字体的空 run，把表头字号冲掉。"""
        for p in list(cell.paragraphs[1:]):
            p._element.getparent().remove(p._element)
        par = cell.paragraphs[0]
        for r in list(par.runs):
            r._element.getparent().remove(r._element)
        par.alignment = align
        _no_first_line_indent(par)
        _add_md_runs(par, text, size=font_pt, bold=bold)

    for i, h in enumerate(headers):
        cell = hdr.cells[i]
        fill(cell, h, WD_ALIGN_PARAGRAPH.CENTER, True)
        _cell_shade(cell, header_fill)

    for r in rows:
        cells = table.add_row().cells
        for i in range(ncols):
            fill(cells[i], r[i] if i < len(r) else "",
                 ALIGN_MAP.get(aligns[i], WD_ALIGN_PARAGRAPH.CENTER), False)

    if widths:
        # 列宽总和超过可用页宽时按比例压缩并告警——溢出会把表推出页边距，
        # Word 里表现为"表格被截断"，是版式事故而不是内容问题。
        sec = doc.sections[-1]
        usable = (sec.page_width - sec.left_margin - sec.right_margin) / 360000.0  # EMU→cm
        total = sum(widths)
        if total > usable + 0.01:
            print(f"[WARN] 表格列宽合计 {total:.2f}cm > 可用页宽 {usable:.2f}cm，"
                  f"按 {usable / total:.2%} 等比压缩（表头：{headers[0]}…）", file=sys.stderr)
            widths = [w * usable / total for w in widths]
        _fixed_layout(table, widths)
    return table


def add_finding_full(doc, blk, seq):
    """完整发现：Heading 4 标题 + 五段 + 底表引用（§4.1.2 第二层报告规范）。"""
    head = blk.get("no") or f"（{seq}）"
    fid = blk.get("id", "")
    title = blk.get("title", "")
    add_heading(doc, f"{head}{'｜' if fid else ''}{fid}　{title}".strip(), 4)
    for lead, text in blk.get("segs", []):
        if text is None or str(text).strip() == "":
            continue
        add_para(doc, text, lead=f"{lead}：" if lead else None)
    if blk.get("ref"):
        add_note(doc, f"证据定位：{blk['ref']}")


def add_finding_brief(doc, blk, seq):
    """简式发现：标题 + 一段压缩正文（事实/依据/金额/建议合一）+ 底表引用。"""
    head = blk.get("no") or f"（{seq}）"
    fid = blk.get("id", "")
    title = blk.get("title", "")
    add_heading(doc, f"{head}{'｜' if fid else ''}{fid}　{title}".strip(), 4)
    if blk.get("text"):
        add_para(doc, blk["text"], size=BODY_PT)
    if blk.get("ref"):
        add_note(doc, f"证据定位：{blk['ref']}")


def render_block(doc, blk, seq=1):
    kind = blk.get("type")
    if kind == "para":
        add_para(doc, blk.get("text", ""), lead=blk.get("lead"), bold=bool(blk.get("bold")))
    elif kind == "bullets":
        add_bullets(doc, blk.get("items", []))
    elif kind == "note":
        add_note(doc, blk.get("text", ""))
    elif kind == "unit":
        add_unit_line(doc, blk.get("text", "单位：元"))
    elif kind == "table":
        if blk.get("unit"):
            add_unit_line(doc, blk["unit"])
        add_table(doc, blk.get("headers", []), blk.get("rows", []),
                  aligns=blk.get("aligns"), widths=blk.get("widths"),
                  font_pt=blk.get("font_pt", TABLE_PT), border=blk.get("border", "grid"),
                  caption=blk.get("caption"))
    elif kind == "finding_full":
        add_finding_full(doc, blk, seq)
    elif kind == "finding_brief":
        add_finding_brief(doc, blk, seq)
    elif kind == "page_break":
        doc.add_page_break()
    else:
        raise ValueError(f"未知 block 类型：{kind!r}")


def render_chapter(doc, ch, is_attachment=False):
    no = ch.get("no", "")
    title = ch.get("title", "")
    add_heading(doc, f"{no}、{title}" if no else title, 1)
    if ch.get("intro"):
        add_para(doc, ch["intro"])
    for sec in ch.get("sections", []):
        sno = sec.get("no", "")
        stitle = sec.get("title", "")
        level = sec.get("level", 2)
        add_heading(doc, f"{sno}{'　' if sno and stitle else ''}{stitle}".strip(), level)
        if sec.get("intro"):
            add_para(doc, sec["intro"])
        seq = 1
        for blk in sec.get("blocks", []):
            render_block(doc, blk, seq)
            if blk.get("type", "").startswith("finding"):
                seq += 1
    # 章级 blocks（无分节的章）
    seq = 1
    for blk in ch.get("blocks", []):
        render_block(doc, blk, seq)
        if blk.get("type", "").startswith("finding"):
            seq += 1


def render(spec, out_path, template=None):
    tpl = Path(template) if template else DEFAULT_TEMPLATE
    if not tpl.exists():
        raise FileNotFoundError(
            f"版式模板不存在：{tpl}\n"
            f"先生成：python tools/make_report_template.py <终版报告.docx> -o {tpl}")
    doc = Document(str(tpl))

    meta = spec.get("meta", {})
    add_title(doc, meta.get("title_lines") or ["审计报告"])
    if meta.get("subtitle"):
        par = doc.add_paragraph()
        par.alignment = WD_ALIGN_PARAGRAPH.CENTER
        _no_first_line_indent(par)
        run = par.add_run(meta["subtitle"])
        _set_run_font(run, size=BODY_PT, bold=True)
    for notice in meta.get("notices", []):
        add_para(doc, notice, bold=True, align="left")
    if meta.get("preamble"):
        add_para(doc, meta["preamble"])

    for ch in spec.get("chapters", []):
        render_chapter(doc, ch)
    for ch in spec.get("attachments", []):
        render_chapter(doc, ch, is_attachment=True)

    tail = spec.get("tail", [])
    for blk in tail:
        render_block(doc, blk)

    out = Path(out_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(out))
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("spec", help="报告 spec JSON")
    ap.add_argument("-o", "--output", required=True, help="输出 docx")
    ap.add_argument("--template", default=None, help=f"版式模板（默认 {DEFAULT_TEMPLATE.name}）")
    args = ap.parse_args()

    spec = json.loads(Path(args.spec).read_text(encoding="utf-8"))
    out = render(spec, args.output, args.template)
    n_par = len(Document(str(out)).paragraphs)
    n_tbl = len(Document(str(out)).tables)
    print(f"[OK] 渲染完成：{out}（{out.stat().st_size:,} 字节，段落 {n_par}，表格 {n_tbl}）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
