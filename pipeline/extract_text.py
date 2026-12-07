"""文本层提取：数字 PDF → PyMuPDF 按页提取；Office → MarkItDown。

- 大表格快速通道：xlsx/xls >5MB 时跳过 MarkItDown，直接 openpyxl（xlsx）
  或 pandas+xlrd（xls）逐 sheet 输出纯文本，标记 [fast-xlsx]。
- MarkItDown 不可用或失败时优雅降级：python-docx（docx）/ openpyxl（xlsx）
  / pandas+xlrd（xls），调用方须在 manifest 标注 [degraded]。
"""

from __future__ import annotations

import logging
from pathlib import Path

import pymupdf

logger = logging.getLogger(__name__)

PAGE_MARK = "<!-- page {n} -->"

# 大表格走快速通道的阈值（P0 实测 49MB 序时账走 MarkItDown 需数分钟）
FAST_XLSX_THRESHOLD = 5 * 1024 * 1024


def extract_pdf_text(pdf_path: str | Path) -> str:
    """数字 PDF 按页提取全文，页与页之间保留页码标记。

    输出形如：
        <!-- page 1 -->
        ...第1页文本...
        <!-- page 2 -->
        ...第2页文本...
    """
    doc = pymupdf.open(pdf_path)
    try:
        parts = []
        for i, page in enumerate(doc, start=1):
            parts.append(PAGE_MARK.format(n=i))
            parts.append(page.get_text("text").strip())
        return "\n\n".join(parts) + "\n"
    finally:
        doc.close()


def extract_office_markitdown(path: str | Path) -> str:
    """Office → MarkItDown（docx/doc/xls/xlsx/ppt/pptx 全格式）。"""
    from markitdown import MarkItDown
    md = MarkItDown(enable_plugins=False)
    result = md.convert(str(path))
    return result.text_content


def _docx_plain(path: str | Path) -> str:
    import docx
    doc = docx.Document(str(path))
    return "\n".join(p.text for p in doc.paragraphs if p.text.strip())


def _xlsx_fast(path: str | Path) -> str:
    """大 xlsx 快速通道：openpyxl read_only + values_only 逐 sheet 纯文本。"""
    import openpyxl
    wb = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
    lines = []
    try:
        for ws in wb.worksheets:
            lines.append(f"## {ws.title}")
            for row in ws.iter_rows(values_only=True):
                cells = ["" if c is None else str(c) for c in row]
                if any(c.strip() for c in cells):
                    lines.append("\t".join(cells))
    finally:
        wb.close()
    return "\n".join(lines)


def _xls_pandas(path: str | Path) -> str:
    """xls 读取通道：pandas.read_excel（xlrd 引擎）逐 sheet 纯文本。

    同时用于 >5MB 快速通道与 MarkItDown 失败时的降级通道。
    """
    import pandas as pd
    sheets = pd.read_excel(str(path), sheet_name=None, header=None, dtype=str)
    lines = []
    for name, df in sheets.items():
        lines.append(f"## {name}")
        for row in df.fillna("").astype(str).values:
            lines.append("\t".join(row))
    return "\n".join(lines)


def extract_office(path: str | Path, size: int = 0) -> tuple[str, str | None]:
    """Office 提取，返回 (文本, 标记)。

    标记取值：None（MarkItDown 正常）/"fast-xlsx"（>5MB 快速通道）/
    "degraded"（MarkItDown 不可用或失败后的降级通道）。
    >5MB 的 xlsx/xls 直接走快速通道，不尝试 MarkItDown（P0 实测太慢）。
    无可用通道（如 .doc/.ppt）抛异常，由调用方标记 failed。
    """
    ext = Path(path).suffix.lower()
    fast = size > FAST_XLSX_THRESHOLD and ext in (".xlsx", ".xls")
    if not fast:
        try:
            return extract_office_markitdown(path), None
        except ImportError:
            logger.warning("MarkItDown 不可用，降级提取: %s", path)
        except Exception as exc:
            logger.warning("MarkItDown 转换失败(%s)，尝试降级提取: %s", exc, path)

    tag = "fast-xlsx" if fast else "degraded"
    if ext == ".docx":
        return _docx_plain(path), tag
    if ext == ".xlsx":
        return _xlsx_fast(path), tag
    if ext == ".xls":
        return _xls_pandas(path), tag
    raise RuntimeError(f"MarkItDown 不可用且扩展名 {ext} 无降级提取器")
