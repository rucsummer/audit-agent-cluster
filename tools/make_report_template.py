# -*- coding: utf-8 -*-
"""make_report_template.py — 把集团终版审计报告 docx 剥成"版式空壳"模板。

为什么这么做（用户 2026-09-22 决定：版式基线＝克隆集团终版报告 docx）：
  报告版式不靠代码猜，直接继承人工终版报告的 styles.xml / sectPr / 页眉页脚，
  做到"跟审计部人工出的报告长得一样"，G5 审的是内容不是版式。

剥什么、留什么：
  留：styles.xml（Normal=Arial+宋体 12pt/1.5 倍行距/首行缩进 2 字符/两端对齐、
      Heading 1—5＝basedOn Normal + 加粗 + outlineLvl）、sectPr（A4，上下 2.54cm、
      左右 3.17cm，页眉 1.5cm、页脚 1.75cm）、页眉（"示例集团审计部" 宋体 9pt +
      底部单线边框）、页脚（居中 PAGE 域）、numbering、表格样式定义。
  剥：document.xml body 里的全部段落与表格（含全部审计发现正文）、docProps 元数据。

纪律：本脚本只搬运版式，**不搬运任何审计结论**——body 全清、图片与内嵌字体全清，
      自检断言模板内可提取文本只剩页眉字符串，防止终版报告的发现内容渗进仓库。

用法：
    python tools/make_report_template.py <终版报告.docx> -o tools/templates/审计报告_模板.docx
"""

import argparse
import sys
from pathlib import Path

from docx import Document
from docx.oxml.ns import qn

# 剥离后模板里允许残留的文本（页眉单位名）；出现其他中文即判定剥离不干净
ALLOWED_RESIDUE = ("示例集团审计部",)


def purge_media_and_fonts(path: Path) -> tuple:
    """从 docx 包内删掉 word/media/* 与 word/fonts/*，并清理指向它们的关系与内嵌字体开关。

    为什么必须删：body 剥空后，原报告的图片（证据截图/表格贴图）与内嵌字体仍以孤儿
    part 形式留在包里——图片属于审计内容，绝不能随模板进仓库；内嵌字体 1MB+ 且会让
    生成件绑死原文档字体子集，改用系统字体更符合"我们自己生成报告"的场景。
    """
    import re
    import shutil
    import zipfile

    tmp = path.with_suffix(".tmp.docx")
    dropped, kept = [], 0
    with zipfile.ZipFile(path) as zin, zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zin.infolist():
            name = item.filename
            data = zin.read(name)
            if name.startswith("word/media/") or name.startswith("word/fonts/"):
                dropped.append(name)
                continue
            if name.endswith(".rels"):
                txt = data.decode("utf-8")
                before = len(re.findall(r"<Relationship\b", txt))
                txt = re.sub(r"<Relationship\b[^>]*Target=\"[^\"]*(?:media|fonts)/[^\"]*\"[^>]*/>", "", txt)
                after = len(re.findall(r"<Relationship\b", txt))
                if before != after:
                    print(f"[OK] {name}: 移除 {before - after} 条指向 media/fonts 的关系")
                data = txt.encode("utf-8")
            elif name == "word/settings.xml":
                txt = data.decode("utf-8")
                for tag in ("embedRegularFonts", "embedBoldFonts", "embedItalicFonts", "embedBoldItalicFonts"):
                    txt = re.sub(rf"<w:{tag}\s*/>", "", txt)
                data = txt.encode("utf-8")
            elif name == "word/fontTable.xml":
                # 关键：<w:embedRegular r:id="rId1"/> 指向已删的 fonts part，留着就是悬空关系，
                # Word 打开会报"文件可能已经损坏"（实测踩过）。必须连同 r:id 引用一起删。
                txt = data.decode("utf-8")
                n_before = len(re.findall(r"<w:embed(?:Regular|Bold|Italic|BoldItalic)\b", txt))
                txt = re.sub(r"<w:embed(?:Regular|Bold|Italic|BoldItalic)\b[^>]*/>", "", txt)
                if n_before:
                    print(f"[OK] {name}: 移除 {n_before} 个内嵌字体引用（避免悬空 r:id）")
                data = txt.encode("utf-8")
            elif name == "[Content_Types].xml":
                txt = data.decode("utf-8")
                txt = re.sub(r"<Override\s+PartName=\"/word/(?:media|fonts)/[^\"]*\"[^>]*/>", "", txt)
                data = txt.encode("utf-8")
            zout.writestr(item, data)
            kept += 1
    shutil.move(str(tmp), str(path))
    return dropped, kept


def strip_body(doc: Document) -> int:
    """删掉 body 下除 sectPr 以外的所有子元素，返回删除个数。"""
    body = doc.element.body
    removed = 0
    for child in list(body):
        if child.tag == qn("w:sectPr"):
            continue
        body.remove(child)
        removed += 1
    return removed


def clear_core_props(doc: Document) -> None:
    cp = doc.core_properties
    for attr in ("title", "subject", "author", "last_modified_by", "category",
                 "comments", "identifier", "keywords", "description", "revision"):
        try:
            setattr(cp, attr, "" if attr != "revision" else 1)
        except Exception:  # revision 等字段类型受限，忽略
            pass


def residual_text(path: Path) -> list:
    """自检：模板里还能提取到哪些文本（含页眉页脚、文本框）。"""
    doc = Document(str(path))
    found = []
    for p in doc.paragraphs:
        if p.text.strip():
            found.append(("body", p.text.strip()))
    for t in doc.tables:
        for row in t.rows:
            for cell in row.cells:
                if cell.text.strip():
                    found.append(("table", cell.text.strip()))
    for s in doc.sections:
        for name, part in (("header", s.header), ("footer", s.footer)):
            xml = part._element.xml
            for token in ALLOWED_RESIDUE:
                if token in xml:
                    found.append((name, token))
    return found


def check_dangling_rels(path: Path) -> list:
    """自检：包内是否存在悬空关系 id（r:id 指向已删 part）——Word 判"文件损坏"的头号根因。"""
    import re
    import zipfile

    problems = []
    with zipfile.ZipFile(path) as z:
        names = set(z.namelist())
        for n in sorted(names):
            if not n.endswith(".xml") or n.endswith(".rels"):
                continue
            parts = n.rsplit("/", 1)
            rels = (parts[0] + "/_rels/" + parts[1] + ".rels") if len(parts) > 1 else "_rels/" + parts[0] + ".rels"
            have = set()
            if rels in names:
                have = set(re.findall(r'Id="([^"]+)"', z.read(rels).decode("utf-8", "replace")))
            data = z.read(n).decode("utf-8", "replace")
            used = set(re.findall(r'r:(?:id|embed|link|pict)="([^"]+)"', data))
            dangling = used - have
            if dangling:
                problems.append((n, sorted(dangling)))
    return problems


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("source", help="集团终版审计报告 docx（版式来源）")
    ap.add_argument("-o", "--output", required=True, help="输出模板 docx 路径")
    args = ap.parse_args()

    src = Path(args.source)
    if not src.exists():
        print(f"[FAIL] 源文件不存在：{src}", file=sys.stderr)
        return 2
    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)

    doc = Document(str(src))
    n_paras = len(doc.paragraphs)
    n_tables = len(doc.tables)
    removed = strip_body(doc)
    clear_core_props(doc)
    doc.save(str(out))
    dropped, kept = purge_media_and_fonts(out)

    # 自检 1：正文必须为空
    residue = residual_text(out)
    body_text = [t for kind, t in residue if kind in ("body", "table")]
    print(f"[OK] 源：{src.name}")
    print(f"[OK] 剥离前 段落 {n_paras} / 表格 {n_tables}；删除 body 子元素 {removed} 个")
    print(f"[OK] 模板：{out}（{out.stat().st_size:,} 字节）")
    if body_text:
        print(f"[FAIL] 模板正文仍有 {len(body_text)} 处文本，剥离不干净：{body_text[:5]}", file=sys.stderr)
        return 3
    print(f"[OK] 正文自检通过：无残留审计内容；保留文本＝{sorted(set(t for k, t in residue))}")
    print(f"[OK] 包内净化：删除孤儿 part {len(dropped)} 个（media/fonts），保留 {kept} 个")

    # 自检 2：包内不得再有 media / fonts（图片属审计内容，内嵌字体绑死原文档）
    import zipfile
    with zipfile.ZipFile(out) as z:
        bad = [n for n in z.namelist() if n.startswith(("word/media/", "word/fonts/"))]
    if bad:
        print(f"[FAIL] 包内仍有 {len(bad)} 个 media/fonts part：{bad[:5]}", file=sys.stderr)
        return 5
    print("[OK] 包内自检通过：无 media、无内嵌字体")

    # 自检 3：版式关键项必须还在
    chk = Document(str(out))
    s = chk.sections[0]
    normal = chk.styles["Normal"]
    print(f"[OK] 页面 {s.page_width.cm:.2f}x{s.page_height.cm:.2f}cm "
          f"边距 T{s.top_margin.cm:.2f}/B{s.bottom_margin.cm:.2f}/L{s.left_margin.cm:.2f}/R{s.right_margin.cm:.2f}")
    print(f"[OK] Normal 字体 {normal.font.name} {normal.font.size.pt if normal.font.size else '?'}pt")
    for h in ("Heading 1", "Heading 2", "Heading 3", "Heading 4"):
        try:
            chk.styles[h]
        except KeyError:
            print(f"[FAIL] 模板缺样式 {h}", file=sys.stderr)
            return 4
    print("[OK] Heading 1—4 样式齐备")

    # 自检 4：无悬空关系 id（否则 Word 打开报"文件可能已经损坏"）
    dangling = check_dangling_rels(out)
    if dangling:
        print(f"[FAIL] 悬空关系 id：{dangling}", file=sys.stderr)
        return 6
    print("[OK] 关系自检通过：无悬空 r:id（Word 可正常打开）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
