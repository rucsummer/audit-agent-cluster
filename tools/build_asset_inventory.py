# -*- coding: utf-8 -*-
"""build_asset_inventory.py — P1-9 输出物②《资料清单》生成器（用户 2026-10-10 拍板）。

读 <项目>/analysis/数据资产清单.jsonl（identify_materials.py 的识别产物、
identify_gate.py 核验的同一文件），把每资料的识别结果（类型/摘要/状态/备注）
搬进人读件《资料清单.xlsx》：每资料一行，列＝序号/文件名/类型/路径/摘要/识别
状态/备注。摘要列源自信别工序已有的「摘要」字段——**禁止重复开卷**（本工具不
读 extracted/ 原文，零模型调用，纯 jsonl→xlsx 变换）；识别记录摘要为空、或
状态≠成功（空白/失败＝没真开卷，identify_materials 自认类型不可信）的行，摘要
列一律明确标「未识别」，不猜内容。

P1-9 契约（docs/diagrams/20261009_集群重构评审/重构评审与方案_PiDurable借鉴.md
§P1-9 输出物②）：资料清单是开项目七件必出人读件之一，路径固定
<项目>/analysis/资料清单.xlsx，后续环节消费同一清单。identify_materials 自己
那份 数据资产清单.xlsx 是识别工序的工作件（带透视/分布 sheet），不替代本清单。

用法（在仓库根执行）：
    python tools/build_asset_inventory.py <项目目录>
    python tools/build_asset_inventory.py <项目目录> --jsonl <识别清单.jsonl> --out <输出.xlsx>

退出码：0=生成成功；2=用法错误/识别清单缺失、坏行或为空。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

LEDGER_NAME = "数据资产清单.jsonl"
OUT_NAME = "资料清单.xlsx"
UNIDENTIFIED = "未识别"
COLUMNS = ("序号", "文件名", "类型", "路径", "摘要", "识别状态", "备注")
OK_STATUS = "成功"


def load_records(jsonl_path: Path) -> tuple[dict[str, dict], list[str]]:
    """读识别清单 → (path → 记录, 坏行列表)。同 path 后者覆盖前者
    （last-status 去重，与 identify_materials 汇总、identify_gate 对齐同口径）。"""
    records: dict[str, dict] = {}
    bad_lines: list[str] = []
    with jsonl_path.open(encoding="utf-8") as handle:
        for number, line in enumerate(handle, 1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as error:
                bad_lines.append(f"第{number}行 JSON 解析失败：{error}")
                continue
            if not isinstance(row, dict):
                bad_lines.append(f"第{number}行不是 JSON 对象")
                continue
            path = str(row.get("path") or "").strip()
            if path:
                records[path] = row
    return records, bad_lines


def build_rows(records: dict[str, dict]) -> list[dict[str, str]]:
    """识别记录 → 清单行。排序与 identify_materials 汇总一致（类型→路径），序号后编。"""
    rows = []
    for path in sorted(records, key=lambda p: (str(records[p].get("类型") or ""), p)):
        row = records[path]
        summary = str(row.get("摘要") or "").strip()
        status = str(row.get("状态") or "").strip() or UNIDENTIFIED
        if not summary or status != OK_STATUS:
            summary = UNIDENTIFIED
        notes = [note for note in (str(row.get("备注") or "").strip(),
                                   str(row.get("错误") or "").strip()) if note]
        rows.append({
            "文件名": Path(path.replace("\\", "/")).name,
            "类型": str(row.get("类型") or "").strip(),
            "路径": path,
            "摘要": summary,
            "识别状态": status,
            "备注": "；".join(notes),
        })
    for index, row in enumerate(rows, 1):
        row["序号"] = index
    return rows


def write_xlsx(rows: list[dict[str, str]], out_path: Path) -> None:
    """写《资料清单.xlsx》：表头第 1 行（机器消费的固定契约），数据自第 2 行。"""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    header_font = Font(bold=True, size=10, color="FFFFFF")
    header_fill = PatternFill("solid", fgColor="1F4E79")
    wrap = Alignment(wrap_text=True, vertical="top")

    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "资料清单"
    for column, name in enumerate(COLUMNS, 1):
        cell = sheet.cell(1, column, name)
        cell.font = header_font
        cell.fill = header_fill
    for row_number, row in enumerate(rows, 2):
        for column, name in enumerate(COLUMNS, 1):
            sheet.cell(row_number, column, row[name])
    sheet.freeze_panes = "A2"
    for column, width in enumerate([6, 32, 14, 62, 48, 10, 36], 1):
        sheet.column_dimensions[get_column_letter(column)].width = width
    for row_cells in sheet.iter_rows(min_row=2, min_col=1, max_col=len(COLUMNS),
                                     max_row=len(rows) + 1):
        for cell in row_cells:
            cell.alignment = wrap

    fd, temporary = tempfile.mkstemp(prefix="." + out_path.name + ".", suffix=".tmp",
                                     dir=str(out_path.parent))
    try:
        os.close(fd)
        workbook.save(temporary)
        os.replace(temporary, out_path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def build_inventory(project_dir: Path, jsonl_path: Path | None = None,
                    out_path: Path | None = None) -> dict:
    """生成《资料清单.xlsx》，返回统计。清单缺失/坏行/空清单抛 ValueError。"""
    source = jsonl_path or project_dir / "analysis" / LEDGER_NAME
    target = out_path or project_dir / "analysis" / OUT_NAME
    if not source.is_file():
        raise ValueError(f"识别清单不存在：{source}（先跑 identify_materials 识别工序）")
    try:
        records, bad_lines = load_records(source)
    except (OSError, UnicodeError) as error:
        raise ValueError(f"识别清单无法读取：{source}: {error}") from error
    if bad_lines:
        raise ValueError(f"识别清单含坏行：{source}：" + "；".join(bad_lines[:5]))
    if not records:
        raise ValueError(f"识别清单无任何有效记录：{source}")
    rows = build_rows(records)
    target.parent.mkdir(parents=True, exist_ok=True)
    write_xlsx(rows, target)
    return {"rows": len(rows),
            "unidentified": sum(1 for row in rows if row["摘要"] == UNIDENTIFIED),
            "out": str(target)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="生成 P1-9 输出物②《资料清单.xlsx》（每资料一行含摘要）")
    parser.add_argument("project", help="项目目录（含 analysis/数据资产清单.jsonl）")
    parser.add_argument("--jsonl", help=f"识别清单路径（默认 <项目>/analysis/{LEDGER_NAME}）")
    parser.add_argument("--out", help=f"输出路径（默认 <项目>/analysis/{OUT_NAME}）")
    args = parser.parse_args(argv)
    project = Path(args.project)
    if not project.is_dir():
        print(f"[用法错误] 项目目录不存在：{project}", file=sys.stderr)
        return 2
    try:
        stats = build_inventory(
            project,
            Path(args.jsonl) if args.jsonl else None,
            Path(args.out) if args.out else None,
        )
    except ValueError as error:
        print(f"[文件错误] {error}", file=sys.stderr)
        return 2
    print(f"《资料清单》→ {stats['out']}")
    print(f"  资料 {stats['rows']} 件（识别成功 {stats['rows'] - stats['unidentified']}、"
          f"未识别 {stats['unidentified']}）")
    print("RESULT=PASS")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
