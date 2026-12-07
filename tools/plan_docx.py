# -*- coding: utf-8 -*-
"""plan_docx.py — 模式B：由 programs.json（或方案 markdown）生成带标题层级的 Word 方案稿。

输入两种：
  1. markdown（# 一级标题 / ## 二级 / ### 三级 / - 列表 / 1. 有序列表 / 正文）
  2. programs.json（parse_plan.py 或 plan-writer 产出的结构化程序清单）
     → 渲染为九章结构方案稿：项目信息 → 审计范围 → 程序清单（逐事项分节）

字体：标题黑体、正文宋体；标题用 Word 内置 Heading 1—4 样式（可生成导航目录）。

用法：
    python plan_docx.py <input.md|input.json> -o <output.docx> [--title 标题]
"""

import argparse
import json
import re
import sys
from pathlib import Path

BODY_FONT = "宋体"
HEAD_FONT = "黑体"


def set_run_font(run, eastasia, ascii_font=None, size=None, bold=None):
    """同时设置 ascii 与 eastAsia 字体，避免中文回落到默认字体。"""
    from docx.oxml.ns import qn
    run.font.name = ascii_font or eastasia
    rpr = run._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = rpr.makeelement(qn("w:rFonts"), {})
        rpr.append(rfonts)
    rfonts.set(qn("w:eastAsia"), eastasia)
    if size:
        from docx.shared import Pt
        run.font.size = Pt(size)
    if bold is not None:
        run.font.bold = bold


def add_para(doc, text, style=None, font=BODY_FONT, size=None, bold=None):
    p = doc.add_paragraph(style=style)
    run = p.add_run(text)
    set_run_font(run, font, size=size, bold=bold)
    return p


def add_heading(doc, text, level):
    """用内置 Heading 样式（保证导航目录/大纲层级），再覆盖为黑体、黑色。"""
    h = doc.add_heading("", level=level)
    run = h.add_run(text)
    sizes = {0: 22, 1: 16, 2: 14, 3: 12, 4: 12}
    set_run_font(run, HEAD_FONT, size=sizes.get(level, 12), bold=True)
    from docx.shared import RGBColor
    run.font.color.rgb = RGBColor(0, 0, 0)
    if level == 0:
        from docx.enum.text import WD_ALIGN_PARAGRAPH
        h.alignment = WD_ALIGN_PARAGRAPH.CENTER
    return h


# ---------------------------------------------------------------- markdown 渲染
def render_markdown(doc, md_text, default_title=None):
    title_used = False
    gongwen = '<div align="right">' in md_text
    right_align = False
    from docx.shared import Pt
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    for raw in md_text.splitlines():
        line = raw.rstrip()
        if not line.strip():
            continue
        if line.strip() == '<div align="right">':
            right_align = True; continue
        if line.strip() == '</div>':
            right_align = False; continue
        m = re.match(r"^(#{1,4})\s+(.*)$", line)
        if m:
            level = len(m.group(1))
            if level == 1 and not title_used and default_title is None:
                add_heading(doc, m.group(2), 0)  # 文档大标题
                title_used = True
            else:
                add_heading(doc, m.group(2), min(level, 4))
            continue
        if re.match(r"^[-*]\s+", line):
            add_para(doc, re.sub(r"^[-*]\s+", "", line), style="List Bullet")
            continue
        if re.match(r"^\d+[.、)]\s*", line):
            add_para(doc, line, style="List Number")
            continue
        if line.strip().startswith("|"):  # 表格行：跳过管道符，按文本展开
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if all(re.match(r"^[:\-]+$", c or "-") for c in cells):
                continue
            add_para(doc, "　".join(cells))
            continue
        if gongwen:
            p = add_para(doc, line.lstrip('　 '), font="仿宋", size=16)
            p.paragraph_format.first_line_indent = Pt(32)
            p.paragraph_format.line_spacing = 1.5
        else:
            p = add_para(doc, line)
        if right_align:
            p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            p.paragraph_format.first_line_indent = Pt(0)
    if default_title and not title_used:
        # 标题插入到文档最前面
        h = doc.paragraphs[0].insert_paragraph_before("") if doc.paragraphs else doc.add_paragraph()
        from docx.enum.text import WD_ALIGN_PARAGRAPH
        run = h.add_run(default_title)
        set_run_font(run, HEAD_FONT, size=22, bold=True)
        h.alignment = WD_ALIGN_PARAGRAPH.CENTER


# ---------------------------------------------------------------- JSON 渲染
def render_json(doc, data, default_title=None):
    meta = data.get("project_meta", {})
    scope = data.get("audit_scope", {})
    programs = data.get("programs", [])

    title = default_title or meta.get("方案标题") or meta.get("title") or "专项审计工作方案"
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    h = doc.add_paragraph()
    run = h.add_run(title)
    set_run_font(run, HEAD_FONT, size=22, bold=True)
    h.alignment = WD_ALIGN_PARAGRAPH.CENTER

    add_heading(doc, "一、审计范围", 1)
    add_para(doc, f"审计期间：{scope.get('审计期间', '（待补充）')}")
    objs = scope.get("审计对象", [])
    add_para(doc, "审计对象：" + ("、".join(objs) if objs else "（候选清单待 G1 人工决策确认）"))
    if scope.get("审计内容边界"):
        add_para(doc, f"审计内容边界：{scope['审计内容边界']}")
    src = meta.get("source_file")
    if src:
        add_para(doc, f"（本稿由模式A解析生成，来源：{src}）", size=9)

    add_heading(doc, "二、审计重点及审计程序", 1)
    add_para(doc, f"共 {len(programs)} 项审计程序（类别均为 G1 待确认）：")
    for i, pr in enumerate(programs, 1):
        add_heading(doc, f"（{i}）{pr.get('事项名称', pr.get('id', f'事项{i}'))}", 2)
        add_para(doc, f"管理流程：{pr.get('管理流程', '')}　　类别：{pr.get('类别', '')}　　底稿类型：{pr.get('底稿类型', '')}")
        steps = pr.get("程序步骤", [])
        if steps:
            add_para(doc, "审计程序：", bold=True)
            for j, s in enumerate(steps, 1):
                if re.match(r"^\d+\s*[.、．]", s):
                    add_para(doc, s)  # 步骤自带编号，不重复前缀
                else:
                    add_para(doc, f"{j}. {s}")
        needs = pr.get("数据需求", [])
        if needs:
            add_para(doc, "数据需求：" + "；".join(needs))
        stds = pr.get("准则依据", [])
        if stds:
            add_para(doc, "准则依据：" + "、".join(stds))

    add_heading(doc, "三、审批", 1)
    add_para(doc, "本方案经 G1 门禁人工审批确认后方可进入执行环节。")


# ---------------------------------------------------------------- 主流程
def main():
    ap = argparse.ArgumentParser(
        description="模式B：由 markdown 或 programs.json 生成 Word 审计方案稿（宋体/黑体，Heading 层级）")
    ap.add_argument("input", help="输入文件（.md 或 programs.json），绝对路径")
    ap.add_argument("-o", "--output", required=True, help="输出 .docx 路径（绝对路径）")
    ap.add_argument("--title", default=None, help="文档标题（缺省取 json 元信息或第一个一级标题）")
    args = ap.parse_args()

    src = Path(args.input)
    if not src.exists():
        print(f"[错误] 输入文件不存在：{src}")
        sys.exit(1)

    import docx
    doc = docx.Document()

    if src.suffix.lower() == ".json":
        try:
            data = json.loads(src.read_text(encoding="utf-8"))
        except json.JSONDecodeError as e:
            print(f"[错误] JSON 解析失败：{e}")
            sys.exit(1)
        if not isinstance(data, dict) or "programs" not in data:
            print("[错误] JSON 结构不符：需要含 programs 字段的程序清单（parse_plan.py 输出格式）")
            sys.exit(1)
        render_json(doc, data, args.title)
        kind = "程序清单 JSON"
    else:
        render_markdown(doc, src.read_text(encoding="utf-8"), args.title)
        kind = "markdown"

    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(out))
    print(f"[输出] {out}（{out.stat().st_size} 字节，来源：{kind}）")
    print(f"[完成] Word 方案稿生成成功，请人工打开核对标题层级与字体")
    sys.exit(0)


if __name__ == "__main__":
    main()
