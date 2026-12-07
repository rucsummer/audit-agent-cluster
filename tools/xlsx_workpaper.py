#!/usr/bin/env python3
"""生成并重验按审计主题分组的 Excel 三区底稿。"""
import hashlib
import json
import math
import os
import re
import sys
import tempfile
import xml.etree.ElementTree as ElementTree
import zipfile
from collections import defaultdict
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from unicodedata import east_asian_width

from openpyxl import Workbook, load_workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.packaging.custom import StringProperty
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import column_index_from_string, get_column_letter

ZONE_NAMES = {"A": "A 原始数据区", "B": "B 分析过程区", "C": "C 结论支持区"}
LAYOUT_PROPERTY = "audit-workpaper-layout"
NOTE_FONT = Font(name="Arial", bold=True, size=12)
BANNER_FONT = Font(name="Arial", bold=True)
BANNER_FILL = PatternFill("solid", start_color="DDEBF7")
HEADER_FONT = Font(name="Arial", bold=True)
HEADER_FILL = PatternFill("solid", start_color="F2F2F2")
BODY_FONT = Font(name="Arial")
WRAP = Alignment(vertical="top", wrap_text=True)

# 逻辑链结构样式（2026-11-23 用户裁定批准样式）
LOGIC_TITLE_FONT = Font(name="微软雅黑", bold=True, size=13, color="1F3864")
LOGIC_FIND_FONT = Font(name="微软雅黑", bold=True, size=11, color="C00000")
LOGIC_FIND_FILL = PatternFill("solid", start_color="FDE9D9")
LOGIC_LOGIC_FONT = Font(name="微软雅黑", italic=True, size=9, color="595959")
LOGIC_HEADER_FONT = Font(name="微软雅黑", bold=True, size=10, color="FFFFFF")
LOGIC_HEADER_FILL = PatternFill("solid", start_color="2F5496")
LOGIC_BODY_FONT = Font(name="微软雅黑", size=10)
LOGIC_FORM_FONT = Font(name="微软雅黑", size=10, color="0070C0")
LOGIC_FORM_FILL = PatternFill("solid", start_color="EAF1FB")

def text(value, label):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{label} 须为非空文字")
    if len(value) > 32767 or ILLEGAL_CHARACTERS_RE.search(value):
        raise ValueError(f"{label} 超过单元格容量或含非法控制字符，不得截断原文")
    return value


def cell_value(value, label):
    if isinstance(value, dict):
        if set(value) != {"type", "formula"} or value["type"] != "formula":
            raise ValueError(f"{label} 须为原始值或显式 formula 对象")
        formula = text(value["formula"], label)
        if not formula.startswith("=") or len(formula) < 2:
            raise ValueError(f"{label} 缺有效公式")
    elif isinstance(value, str):
        if len(value) > 32767 or ILLEGAL_CHARACTERS_RE.search(value):
            raise ValueError(f"{label} 超过单元格容量或含非法控制字符，不得截断原文")
    elif value is not None and not isinstance(value, bool):
        if not isinstance(value, (int, float, Decimal)):
            raise ValueError(f"{label} 不是有效 Excel 值")
        decimal = value if isinstance(value, Decimal) else Decimal(str(value))
        if not decimal.is_finite():
            raise ValueError(f"{label} 不是有限 Excel 值，超过 Excel 数值范围")
        # Inspect the original coefficient without context-dependent rounding;
        # converting to float first would hide underflow and excess precision.
        digits = decimal.as_tuple().digits
        while len(digits) > 1 and digits[-1] == 0:
            digits = digits[:-1]
        if len(digits) > 15:
            raise ValueError(f"{label} 超过 Excel 数值精度，原始长编号须以文字提供，不得改值")
        magnitude = decimal.copy_abs()
        if magnitude > Decimal.from_float(sys.float_info.max) or (decimal != 0 and magnitude < Decimal.from_float(sys.float_info.min)):
            raise ValueError(f"{label} 超过 Excel 数值范围，不得静默改值或变为零")
        if isinstance(value, Decimal):
            value = float(decimal)
    return value


def table_spec(table, label, allow_blank_rows=False):
    if not isinstance(table, dict):
        raise ValueError(f"{label} 须为表格对象")
    headers, rows = table.get("headers"), table.get("rows")
    if not isinstance(headers, list) or not headers or len(headers) > 16384:
        raise ValueError(f"{label} 缺有效 headers")
    for index, header in enumerate(headers):
        text(header, f"{label} headers[{index}]")
    if not isinstance(rows, list) or not rows:
        raise ValueError(f"{label} 缺实际数据行")
    normalized_rows = []
    for index, row in enumerate(rows):
        if not isinstance(row, list) or len(row) != len(headers):
            raise ValueError(f"{label} 第 {index + 1} 行列数与表头不符")
        if not allow_blank_rows and not any(value is not None and value != "" for value in row):
            raise ValueError(f"{label} 第 {index + 1} 行为空")
        normalized_rows.append([cell_value(value, f"{label} 第 {index + 1} 行第 {column + 1} 列") for column, value in enumerate(row)])
    return headers, normalized_rows


def check_groups(sheets):
    groups = defaultdict(list)
    for sheet in sheets:
        if sheet["kind"] == "detail":
            continue
        groups[sheet["group"]].extend(section["zone"] for section in sheet["sections"])
    if not groups:
        raise ValueError("缺审计主题 A→B→C 三区")
    for group, zones in groups.items():
        if zones != ["A", "B", "C"]:
            raise ValueError(f"主题 {group} 必须有且仅有按顺序的 A→B→C 三区：{zones}")

def validate_spec_logic(sheets):
    """逻辑链结构（2026-11-23 用户裁定）：多页简单表＋公式跨页引用，无 A→B→C 三区与核对明细首页约束。
    每页 {name, note(标题/来源说明), headers, rows(含 formula 对象), logic(可选逻辑行)}。全量保真与公式健康仍校验。"""
    names, normalized = set(), []
    for index, sheet in enumerate(sheets):
        if not isinstance(sheet, dict):
            raise ValueError(f"sheet[{index}] 须为对象")
        name = text(sheet.get("name"), f"sheet[{index}] name")
        if len(name) > 31 or re.search(r"[\\/*?:\[\]]", name) or name.startswith("'") or name.endswith("'"):
            raise ValueError(f"sheet[{index}] 名称非法或超过31字符，不得静默截断")
        if name.casefold() in names:
            raise ValueError(f"sheet[{index}] 名称重复（不区分大小写）：{name}")
        names.add(name.casefold())
        note = text(sheet.get("note"), f"sheet[{index}] note")
        headers, rows = table_spec(sheet, name, allow_blank_rows=True)
        logic = sheet.get("logic")
        if logic is not None:
            logic = text(logic, f"sheet[{index}] logic")
        if len(rows) + 3 > 1048576:
            raise ValueError(f"{name} 超过 Excel 行容量，不得省略全量数据")
        item = {"name": name, "note": note, "kind": "logic", "headers": headers, "rows": rows, "logic": logic,
                "finding": bool(sheet.get("finding"))}
        if sheet.get("rowHeights") is not None:
            item["rowHeights"] = sheet["rowHeights"]   # 固定键集重建会丢页级开关，必须显式带过校验
        normalized.append(item)
    return normalized

def validate_spec(spec):
    if not isinstance(spec, dict) or not isinstance(spec.get("out"), str) or not spec["out"]:
        raise ValueError("spec 缺有效 out")
    sheets = spec.get("sheets")
    if not isinstance(sheets, list) or not sheets:
        raise ValueError("spec sheets 为空")
    structure = spec.get("structure", "abc")
    if structure == "logic":
        return validate_spec_logic(sheets)
    if structure != "abc":
        raise ValueError("structure 只能是 abc（A→B→C 三区）或 logic（逻辑链多页）")
    names, normalized = set(), []
    for index, sheet in enumerate(sheets):
        if not isinstance(sheet, dict):
            raise ValueError(f"sheet[{index}] 须为对象")
        name = text(sheet.get("name"), f"sheet[{index}] name")
        if len(name) > 31 or re.search(r"[\\/*?:\[\]]", name) or name.startswith("'") or name.endswith("'"):
            raise ValueError(f"sheet[{index}] 名称非法或超过31字符，不得静默截断")
        if name.casefold() in names:
            raise ValueError(f"sheet[{index}] 名称重复（不区分大小写）：{name}")
        names.add(name.casefold())
        note = text(sheet.get("note"), f"sheet[{index}] note")
        kind = sheet.get("kind", "analysis")
        if kind not in ("analysis", "detail"):
            raise ValueError(f"sheet[{index}] kind 只能是 analysis/detail")
        item = {"name": name, "note": note, "kind": kind}
        if kind == "detail":
            if sheet.get("sections") or "group" in sheet:
                raise ValueError(f"sheet[{index}] 原始明细不能充当主题分区")
            item["headers"], item["rows"] = table_spec(sheet, name, allow_blank_rows=True)
            height = len(item["rows"]) + 2
        else:
            item["group"] = text(sheet.get("group", name), f"sheet[{index}] group")
            sections = sheet.get("sections")
            if not isinstance(sections, list) or not sections:
                raise ValueError(f"sheet[{index}] 缺 sections")
            item["sections"] = []
            height = 2
            for section in sections:
                zone = section.get("zone") if isinstance(section, dict) else None
                headers, rows = table_spec(section, name, allow_blank_rows=zone == "A")
                if zone not in ZONE_NAMES:
                    raise ValueError(f"{name} zone 只能是 A/B/C")
                title = text(section.get("title"), f"{name} 区 {zone} title")
                item["sections"].append({"zone": zone, "title": title, "headers": headers, "rows": rows})
                height += len(rows) + 3
        if height > 1048576:
            raise ValueError(f"{name} 超过 Excel 行容量，不得省略全量数据")
        normalized.append(item)
    if normalized[0]["name"] != "核对明细" or normalized[0]["kind"] != "analysis":
        raise ValueError("首个 sheet 须为核对明细，且属于审计主题三区")
    check_groups(normalized)
    return normalized


def write_cell(ws, row, column, value, formulas, font=BODY_FONT):
    cell = ws.cell(row=row, column=column)
    if isinstance(value, dict):
        cell.value = value["formula"]
        formulas[cell.coordinate] = value["formula"]
    else:
        cell.value = value
        if isinstance(value, str):
            cell.data_type = "s"
    cell.font = font
    cell.alignment = WRAP
    return cell


def write_table(ws, start, headers, rows, formulas):
    for column, header in enumerate(headers, 1):
        write_cell(ws, start, column, header, formulas, HEADER_FONT).fill = HEADER_FILL
    for row_index, row in enumerate(rows, start + 1):
        for column, value in enumerate(row, 1):
            write_cell(ws, row_index, column, value, formulas)
    return {"headerRow": start, "dataStart": start + 1, "dataEnd": start + len(rows), "headers": headers}


def validate_workbook(path, expected_sheets=None):
    wb = load_workbook(path)
    try:
        if LAYOUT_PROPERTY not in wb.custom_doc_props.names:
            raise ValueError("缺工作簿主题分组与数据范围映射")
        layout = json.loads(wb.custom_doc_props[LAYOUT_PROPERTY].value)
        if not isinstance(layout, dict) or layout.get("schemaVersion") != 1 or not isinstance(layout.get("sheets"), list):
            raise ValueError("工作簿主题映射损坏")
        sheets = layout["sheets"]
        structure = layout.get("structure", "abc")
        if structure == "abc" and (not wb.sheetnames or wb.sheetnames[0] != "核对明细"):
            raise ValueError("首个 sheet 须为核对明细")
        if [sheet["name"] for sheet in sheets] != wb.sheetnames:
            raise ValueError("主题映射与实际 sheet 名称或顺序不符")
        if expected_sheets is not None and [sheet["name"] for sheet in expected_sheets] != wb.sheetnames:
            raise ValueError("实际 sheet 与原始值输入不符")
        if structure == "abc" and sheets[0]["kind"] != "analysis":
            raise ValueError("核对明细不能以原始明细豁免三区检查")
        if structure == "abc":
            check_groups(sheets)
        total_rows = 0
        for sheet_index, (ws, sheet) in enumerate(zip(wb.worksheets, sheets)):
            text(ws["A1"].value, f"{ws.title} 首行说明")
            if ws["A1"].data_type != "s":
                raise ValueError(f"{ws.title} 首行说明须为原文 text")
            expected = expected_sheets[sheet_index] if expected_sheets is not None else None
            if expected is not None and (sheet["kind"] != expected["kind"] or ws["A1"].value != expected["note"]):
                raise ValueError(f"{ws.title} 首行说明或类型与原始值输入不符")
            allowed = {"A1"}
            if sheet.get("logicRow"):
                allowed.add(f"A{sheet['logicRow']}")
            # iter_rows creates virtual blanks; retain the saved physical cells.
            physical_cells = set(ws._cells)
            previous_start, previous_end = 1, 1
            tables = sheet["sections"] if sheet["kind"] == "analysis" else [sheet["table"]]
            expected_tables = (expected["sections"] if expected["kind"] == "analysis" else [expected]) if expected is not None else None
            if expected_tables is not None and len(tables) != len(expected_tables):
                raise ValueError(f"{ws.title} 表格数量与原始值输入不符")
            for table_index, table in enumerate(tables):
                header_row, start, end = table["headerRow"], table["dataStart"], table["dataEnd"]
                headers = table["headers"]
                if not isinstance(headers, list) or not headers or len(headers) > 16384:
                    raise ValueError(f"{ws.title} 缺有效 headers 或超过 Excel 列容量")
                for column, header in enumerate(headers):
                    text(header, f"{ws.title} headers[{column}]")
                if not all(type(value) is int and value > 0 for value in (header_row, start, end)) or start != header_row + 1 or end < start or end > 1048576:
                    raise ValueError(f"{ws.title} 数据范围非法或为空")
                region_start = table["bannerRow"] if sheet["kind"] == "analysis" else header_row
                if type(region_start) is not int or region_start < 2:
                    raise ValueError(f"{ws.title} 分区范围非法")
                if region_start <= previous_start:
                    raise ValueError(f"{ws.title} 实际分区顺序须为 A→B→C")
                if region_start <= previous_end or (sheet["kind"] == "analysis" and header_row != region_start + 1):
                    raise ValueError(f"{ws.title} 分区范围重叠或标题与表头范围不符")
                previous_start, previous_end = region_start, end
                original_table = expected_tables[table_index] if expected_tables is not None else None
                if original_table is not None and (headers != original_table["headers"] or end - start + 1 != len(original_table["rows"])):
                    raise ValueError(f"{ws.title} 表头或行数与原始值输入不符")
                if sheet["kind"] == "analysis":
                    if original_table is not None and (table["zone"] != original_table["zone"] or table["title"] != original_table["title"]):
                        raise ValueError(f"{ws.title} 分区与原始值输入不符")
                    banner = ws.cell(region_start, 1)
                    expected_banner = f"{ZONE_NAMES[table['zone']]}：{table['title']}"
                    if banner.data_type != "s" or banner.value != expected_banner:
                        raise ValueError(f"{ws.title} 缺实际 {table['zone']} 分区标题")
                    allowed.add(banner.coordinate)
                for column, header in enumerate(headers, 1):
                    cell = ws.cell(header_row, column)
                    if cell.value != header or cell.data_type != "s":
                        raise ValueError(f"{ws.title} 实际表头不符：{cell.coordinate}")
                    allowed.add(cell.coordinate)
                raw_table = sheet["kind"] in ("detail", "logic") or table.get("zone") == "A"
                for row_index, row in enumerate(ws.iter_rows(min_row=start, max_row=end, max_col=len(headers))):
                    if not raw_table and not any(cell.value is not None and cell.value != "" for cell in row):
                        raise ValueError(f"{ws.title} 实际数据第 {row[0].row} 行为空")
                    for column_index, cell in enumerate(row):
                        if raw_table and (cell.row, cell.column) not in physical_cells:
                            raise ValueError(f"{ws.title}!{cell.coordinate} 缺物理原始单元格")
                        cell_value(cell.value, f"{ws.title}!{cell.coordinate}")
                        if original_table is not None:
                            value = original_table["rows"][row_index][column_index]
                            wanted = value["formula"] if isinstance(value, dict) else None if value == "" else value
                            kind = "f" if isinstance(value, dict) else "b" if isinstance(value, bool) else "inlineStr" if value == "" else "s" if isinstance(value, str) else "n"
                            if cell.value != wanted or cell.data_type != kind:
                                raise ValueError(f"{ws.title}!{cell.coordinate} 与原始值输入不符")
                        if cell.coordinate in allowed:
                            raise ValueError(f"{ws.title} 数据范围重叠：{cell.coordinate}")
                        allowed.add(cell.coordinate)
                total_rows += end - start + 1
            formulas = sheet["formulas"]
            actual_formulas = {}
            for row in ws.iter_rows():
                for cell in row:
                    if cell.value is not None and cell.coordinate not in allowed:
                        raise ValueError(f"{ws.title} 含映射外数据：{cell.coordinate}")
                    if cell.data_type == "f":
                        actual_formulas[cell.coordinate] = cell.value
                    if cell.data_type == "e":
                        raise ValueError(f"{ws.title} 含 Excel 错误：{cell.coordinate} {cell.value}")
            if actual_formulas != formulas:
                raise ValueError(f"{ws.title} 实际公式与显式 formula 声明不符")
        return {"ok": True, "out": str(path), "sheets": len(sheets), "rows": total_rows}
    finally:
        wb.close()


def build(spec, expansion=None, stream=None, root=None, parallel=None):
    """构建入口：默认 abc 三区结构与 structure:logic 的既有口径完全不变。

    模板化／逐页 spec 先经 expand_spec 展开成与旧式全 spec 同形的页面，再进下面这套老逻辑；
    明细页直读 JSONL（rowsFile）或展开后总行数超阈值时改走 write_only 流式路径。
    两条路径写出的值、类型、公式、列宽、冻结逐项一致（tests/ab_xlsx_workpaper.py 实证）。
    """
    if expansion is None:
        if not isinstance(spec, dict):
            expansion = {}
        else:
            if root is None:
                root = Path(spec.get("out") or ".").parent
            pre_stream = resolve_stream(spec, stream)
            spec, expansion = expand_spec(spec, root=root, stream=pre_stream, parallel=parallel)
            expansion["stream"] = pre_stream or (spec.get("structure") == "logic"
                                                 and expansion.get("totalRows", 0) >= STREAM_AUTO_ROWS)
    if expansion.get("stream"):
        return build_stream(spec, expansion)
    sheets = validate_spec(spec)
    wb = Workbook()
    wb.remove(wb.active)
    layout = {"schemaVersion": 1, "structure": spec.get("structure", "abc"), "sheets": []}
    for sheet in sheets:
        ws = wb.create_sheet(sheet["name"])
        mapping = {"name": sheet["name"], "kind": sheet["kind"], "formulas": {}}
        formulas = mapping["formulas"]
        write_cell(ws, 1, 1, sheet["note"], formulas, NOTE_FONT)
        if sheet["kind"] == "detail":
            mapping["table"] = write_table(ws, 2, sheet["headers"], sheet["rows"], formulas)
        elif sheet["kind"] == "logic":
            ws["A1"].font = LOGIC_FIND_FONT if sheet.get("finding") else LOGIC_TITLE_FONT
            if sheet.get("finding"):
                ws["A1"].fill = LOGIC_FIND_FILL
            start = 2
            if sheet.get("logic"):
                write_cell(ws, 2, 1, sheet["logic"], formulas, LOGIC_LOGIC_FONT)
                mapping["logicRow"] = 2
                start = 3
            mapping["table"] = write_table(ws, start, sheet["headers"], sheet["rows"], formulas)
            for column in range(1, len(sheet["headers"]) + 1):
                hc = ws.cell(start, column); hc.font = LOGIC_HEADER_FONT; hc.fill = LOGIC_HEADER_FILL
            for row in ws.iter_rows(min_row=start + 1, max_row=mapping["table"]["dataEnd"], max_col=len(sheet["headers"])):
                for cell in row:
                    if cell.coordinate in formulas:
                        cell.font = LOGIC_FORM_FONT; cell.fill = LOGIC_FORM_FILL
                    else:
                        cell.font = LOGIC_BODY_FONT
        else:
            mapping["group"], mapping["sections"] = sheet["group"], []
            row = 3
            for section in sheet["sections"]:
                write_cell(ws, row, 1, f"{ZONE_NAMES[section['zone']]}：{section['title']}", formulas, BANNER_FONT).fill = BANNER_FILL
                table = write_table(ws, row + 1, section["headers"], section["rows"], formulas)
                mapping["sections"].append({**table, "zone": section["zone"], "title": section["title"], "bannerRow": row})
                row = table["dataEnd"] + 2
        for column in range(1, ws.max_column + 1):
            width = 8
            for row in ws.iter_rows(min_col=column, max_col=column):
                value = row[0].value
                if value is not None:
                    width = max(width, min(sum(2 if ord(ch) > 0x2E7F else 1 for ch in str(value)) + 2, 50))
            ws.column_dimensions[get_column_letter(column)].width = width
        # 行高必须在列宽之后算：宽松值按「列宽−1」的可用宽推 wrap 行数（照批准参照件的角色下限＋整块统一）
        heights = plan_row_heights(spec, sheet, spec.get("structure", "abc"))
        for number, height in heights.items():
            ws.row_dimensions[number].height = height
        if heights:
            mapping["rowHeights"] = {str(number): height for number, height in heights.items()}
        if spec.get("structure", "abc") != "logic":
            ws.freeze_panes = "A3"
        layout["sheets"].append(mapping)
    wb.custom_doc_props.append(StringProperty(name=LAYOUT_PROPERTY, value=json.dumps(layout, ensure_ascii=False)))
    out = Path(spec["out"])
    out.parent.mkdir(parents=True, exist_ok=True)
    handle, staging = tempfile.mkstemp(prefix=".workpaper-", suffix=".xlsx", dir=out.parent)
    os.close(handle)
    try:
        wb.save(staging)
        result = validate_workbook(staging, expected_sheets=sheets)
        os.replace(staging, out)
        return _report({**result, "out": str(out)}, expansion)
    finally:
        wb.close()
        if Path(staging).exists():
            Path(staging).unlink()


# ============================================================================
# refactor B（2026-11-24）· 组件级模板化 ＋ 逐页 spec 落盘可续 ＋ 跨页拓扑 ＋ 并行准备
# 设计依据：docs/sop/两套refactor设计_20261124.md B 节（用户批准）
#
# 保真纪律：模板展开后仍是「旧式全 spec」，渲染与校验路径与历史版本逐字相同；
#           默认 abc 结构、旧式 logic 全 spec 的输出逐格不变
#           （A/B 实证：tests/ab_xlsx_workpaper.py，旧版取 git blob c0de3e3）。
# 通用性纪律：模板化的是「组件长相」——八要素、固定页键序与固定表述、积木的逻辑行骨架；
#           页组合、页数、公式与审计判断仍由编稿岗按问题类型定，不套死整簿结构。
# ============================================================================

TEMPLATE_SCHEMA = 2   # v2：补全公式占位符/逐页续跑/rowsFile 流式明细/行高列宽四节，派单不再内联说明书
REVIEWER_PENDING = "（待人工）"
# 分隔符默认沿用 2026-11-23 用户批准的公式版参照件写法（全角竖线）。该符号在人读件机扫
# （tools/human_readable_check.py「符号与表情」）中属禁用符号，现行处置是逐批书面豁免
# （见项目 analysis/底稿/机扫豁免记录_*.md，其中已提请统一裁决）。裁决改中文分号时，
# 只需在 spec 顶层给 "separator": "；"，不必改代码、不必改模板。
DEFAULT_SEPARATOR = "｜"
META_FIELDS = (("unit", "单位名称"), ("project", "项目"), ("index", "索引号"), ("period", "审计期间"),
               ("editor", "编制人"), ("editDate", "编制日期"), ("reviewer", "复核人"), ("reviewDate", "复核日期"))
META_ALIASES = {label: key for key, label in META_FIELDS}
META_REQUIRED = ("unit", "project", "index", "period", "editor", "editDate")
# 这些页由 assemble-wp.mjs 在底稿受理时才追加，构建期引用它们不算悬空引用
LATE_SHEET_PREFIXES = ("全量明细—", "机读支撑—", "机器支撑—")
LATE_SHEET_NAMES = ("明细索引", "机器支撑")
NEW_STYLE_KEYS = ("template", "title", "columns", "formulaColumns", "items", "logicFields",
                  "source", "caliber", "rowsFile", "stream")
FORMULA_PLACEHOLDER_RE = re.compile(r"\{(r|q|first|last|col|n)(?::([^{}]*))?\}")
LOGIC_FIELD_RE = re.compile(r"\{([^{}]+)\}")
SHEET_REF_RE = re.compile(r"(?:'((?:[^']|'')*)'|([\w\u4e00-\u9fff][\w\u4e00-\u9fff.]*))!(\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?)")
CELL_REF_RE = re.compile(r"\$?([A-Za-z]{1,3})\$?(\d+)")

# ---- 固定页模板：键序与固定表述照批准参照件（analysis/底稿参照/底稿_ISS-44_…_公式版.xlsx）----
# shape=kv：AI 只给 items（键→内容），键序、表头与「待定性/待人工」等固定表述由模板提供。
# shape=rows：AI 给 rows 或 columns；fillColumns 只填空列（AI 显式给值则以 AI 为准）。
PAGE_TEMPLATES = {
    "测试程序": {
        "shape": "kv", "title": "测试程序", "finding": True,
        "headers": ["项目", "内容"],
        "items": ["审计事项", "核对对象", "比对来源件", "测试范围与样本量", "核对方法", "公式与跨页引用", "金额口径", "定性权限"],
        "defaults": {
            "公式与跨页引用": "本底稿计算列均为 Excel 公式（蓝色字、浅蓝底）：点单元格可见公式，计算列跨页引用来源页单元格，改源数自动更新。",
            "定性权限": "本底稿只整理事实与计算结果；是否构成缺陷、缺陷级别、是否认定为损失归人工认定，缺陷认定页定性栏标「待定性」。",
        },
        "logicTemplate": "输入：{输入}<SEP>做什么：{做什么}<SEP>输出：{输出}",
    },
    "缺陷认定": {
        "shape": "kv", "title": "缺陷认定", "finding": True,
        "headers": ["项目", "内容"],
        "items": ["问题描述", "负面影响", "证据", "涉及金额性质", "定性", "缺陷级别", "损失认定", "制度依据", "被审计单位意见"],
        "defaults": {
            "定性": "待定性（归人工认定；本底稿不写性质帽子、不带级）。",
            "缺陷级别": "待人工认定。",
            "损失认定": "待人工认定（是否构成实际损失、是否需追索归人工）。",
            "被审计单位意见": "（留空，结果沟通后回填）",
        },
        "logicTemplate": "输入：{输入}<SEP>做什么：认定缺陷事实与负面影响<SEP>输出：定性、缺陷级别与损失认定归人工",
    },
    "问题建议": {
        "shape": "kv", "title": "问题建议",
        "headers": ["项目", "内容"],
        "items": ["建议方向", "整改责任方", "审计建议正文"],
        "defaults": {
            "整改责任方": "待人工确定。",
            "审计建议正文": "（待定性后由审计组出具，本底稿不预填）",
        },
        "logicTemplate": "输入：{输入}<SEP>做什么：列示事实指向的改进方向<SEP>输出：最终建议归人工",
    },
    "提取与复核说明": {
        "shape": "rows", "title": "提取与复核说明",
        "headers": ["审计内部工序", "说明", "是否构成被审计单位问题"],
        "fillColumns": {"是否构成被审计单位问题": "否（审计内部工序，仅供追溯）"},
        "noteFixed": "以下属审计内部数据提取与独立复核工序的记录，仅供追溯，不得认定为被审计单位问题。",
        "logicTemplate": "输入：{输入}<SEP>做什么：记录提取、识别归并与独立重新计算复核工序<SEP>输出：仅供追溯，不形成被审计单位问题",
    },
    "资料清单": {
        "shape": "rows", "title": "资料清单",
        "headers": ["资料编号", "来源件名称", "期间", "数量", "来源或提供方", "提供情况"],
        "logicTemplate": "输入：本底稿引用的来源件<SEP>做什么：列示名称、期间、数量与提供情况<SEP>输出：与证据目录逐件对应",
    },
}

# ---- 中间页积木：核查动作组件（来源分表/重算/比对/覆盖核对/单源核查）----
# 积木只固定「逻辑行骨架」与建议用途，表头、行数据、公式列全部由 AI 按问题类型给，
# 多数问题混合多个动作，页组合不强制归入单一类型。
BLOCK_TEMPLATES = {
    "来源分表": {
        "shape": "rows",
        "purpose": "照录某一来源件的自载列（不改值），供后续重算／比对页跨页引用",
        "logicTemplate": "输入：{来源件}原件<SEP>做什么：照录来源件自载列，不改值<SEP>输出：供「{输出页}」跨页引用",
    },
    "重算": {
        "shape": "rows",
        "purpose": "按声明口径独立重新计算（计算列写公式），与原件记载值比对出差异",
        "logicTemplate": "输入：「{输入页}」<SEP>做什么：按{口径}独立重新计算，计算列为公式<SEP>输出：差异行 → 「{输出页}」",
    },
    "比对": {
        "shape": "rows",
        "purpose": "两个来源件按比对键逐行比对，列示不符行",
        "logicTemplate": "输入：「{输入页A}」＋「{输入页B}」<SEP>做什么：按{比对键}逐行比对<SEP>输出：不符行 → 「{输出页}」",
    },
    "覆盖核对": {
        "shape": "rows",
        "purpose": "以应有清单为基准核对来源件是否齐备，列示缺件行",
        "logicTemplate": "输入：「{输入页}」＋应有清单<SEP>做什么：按{覆盖键}核对应有项是否齐备<SEP>输出：缺件行 → 「{输出页}」",
    },
    "单源核查": {
        "shape": "rows",
        "purpose": "对单一来源件逐件核查某一要点，列示异常行",
        "logicTemplate": "输入：「{输入页}」<SEP>做什么：逐件核查{核查点}<SEP>输出：异常行 → 「{输出页}」",
    },
}
ALL_TEMPLATES = {**PAGE_TEMPLATES, **BLOCK_TEMPLATES}


def template_catalog():
    """内置组件清单（--templates）：编稿岗据此只填差异，不必逐 token 重写重复结构。"""
    def describe(name, template):
        item = {"template": name, "shape": template["shape"]}
        if template.get("purpose"):
            item["用途"] = template["purpose"]
        if template.get("title"):
            item["默认标题"] = template["title"]
        if template.get("headers"):
            item["headers"] = template["headers"]
        if template.get("items"):
            item["必填键"] = template["items"]
            item["模板已代填的键"] = sorted(template.get("defaults") or {})
        if template.get("fillColumns"):
            item["自动填写列"] = template["fillColumns"]
        if template.get("noteFixed"):
            item["固定说明"] = template["noteFixed"]
        if template.get("logicTemplate"):
            item["logic骨架"] = template["logicTemplate"].replace("<SEP>", DEFAULT_SEPARATOR)
            item["必填logicFields"] = logic_field_names(template["logicTemplate"])
        if template.get("finding"):
            item["finding"] = True
        return item

    return {
        "schemaVersion": TEMPLATE_SCHEMA,
        "v2新增": ["公式占位符（扩为语义／示例／限制全量说明）", "逐页续跑", "rowsFile 流式明细",
                 "行高列宽（原「行高（不用手写）」并入本节）"],
        "表头八要素": [label for _, label in META_FIELDS],
        "八要素缺省": {"reviewer": REVIEWER_PENDING, "reviewDate": REVIEWER_PENDING},
        "八要素给法": "只在 spec 顶层 \"meta\" 给一次（英文键或中文名均可；前六项必填，复核人/复核日期缺省自动填「（待人工）」），"
                    "页上只写 title，工具自动组装 note——禁止逐页照抄八要素",
        "分隔符": {"默认": DEFAULT_SEPARATOR, "可改": "spec 顶层 separator（人读件机扫禁用全角竖线时改「；」）"},
        "固定页": [describe(name, PAGE_TEMPLATES[name]) for name in PAGE_TEMPLATES],
        "中间页积木": [describe(name, BLOCK_TEMPLATES[name]) for name in BLOCK_TEMPLATES],
        "公式占位符": {
            "用法": "跨页引用一律用占位符，别自己数行号：工具按公式依赖拓扑排序，被引用页先生成，行位才对得上；"
                  "占位符在构建期展开成具体行号/列字母，写盘后就是普通 Excel 公式（点单元格可见）",
            "{r}": {"语义": "本页当前数据行的行号", "示例": "=ROUND(B{r}-C{r},2)"},
            "{n}": {"语义": "本页数据行数", "示例": "=TEXT({n},\"0\")&\"条\"",
                   "限制": "不带参数；要别页行数用 {first:页名}/{last:页名}"},
            "{col:表头名}": {"语义": "本页该表头所在列字母", "示例": "=ROUND({col:记载金额}{r}-{col:重算金额}{r},2)",
                          "限制": "表头名须在本页 headers 中，否则报错；headers 不得重名（重名在页展开时即报错）"},
            "{q:页名}": {"语义": "带单引号的页名（含 ' 自动转义），用于跨页引用",
                       "示例": "=SUMIF({q:来源分表}!A:A,A{r},{q:来源分表}!B:B)"},
            "{r:页名}": {"语义": "目标页与本页第 i 条对齐的数据行行号（逐行对齐引用）",
                        "示例": "={q:重算}!{col:重算!差异}{r:重算}",
                        "限制": "两页数据行数必须相同，否则直接报错；行数不同改用 {first:页名}/{last:页名} 区间引用"},
            "{first:页名}": {"语义": "目标页首条数据行行号", "示例": "=SUM({q:来源分表}!B{first:来源分表}:B{last:来源分表})"},
            "{last:页名}": {"语义": "目标页末条数据行行号", "示例": "区间右端，同上"},
            "{col:页名!表头名}": {"语义": "目标页该表头所在列字母", "示例": "={q:来源分表}!{col:来源分表!金额}{r:来源分表}"},
            "限制": [
                "占位符引用的页不存在 → 构建直接报错（报文列出本簿现有页名）",
                "跨页引用成环 → 拓扑排序直接报错，不给生成顺序",
                "绕过占位符直接写 '页名'!单元格：引用不存在的页或超出该页行/列范围只在构建告警 refWarnings 露出（不阻断）；"
                "「全量明细—」「机读支撑—」「机器支撑—」前缀与「明细索引」「机器支撑」页由受理时程序装配，引用它们不算悬空",
                "同一列逐行公式不同（合计行/占比行常与数据行不同式）→ formulaColumns 值给数组，长度须等于数据行数，否则报错",
                "行式 rows 里公式列必须留 null 占位；rows 与 formulaColumns 两处都给值直接报错，不静默择一",
                "公式须以 = 开头；占位符未解析完全（含未知占位符）直接报错",
                "全精度口径用全精度源值计算，勿误用已取整列；来源数据照录原件记载列，不改值",
            ],
        },
        "行数据三种写法": {
            "rows": "行式 [[…], …]；公式列位置写 null，由 formulaColumns 生成",
            "columns": "列式 {表头名: [值, …]}；公式列整列不写",
            "rowsFile": "明细页直读 detail.jsonl（配 rowsTable/fields），流式灌入，常量内存",
        },
        "公式列两种写法": {
            "整列同一模板": "formulaColumns: {表头名: '=ROUND(B{r}-C{r},2)'}，逐行套 {r}",
            "逐行不同公式": "formulaColumns: {表头名: ['=SUM(B4:B9)', '=B10/C10']}，长度须等于数据行数（合计行常与数据行不同式）",
        },
        "逐页续跑": {
            "何时用": "页多的问题必须这么写，中断或改页后不用重做全簿",
            "目录形态": "底稿目录下 workbook.json ＋ pages/NN_页名.json（一页一文件，NN 编号前缀定序）",
            "workbook.json": "顶层给 out（底稿输出路径，必填；相对路径按页目录解析）、structure（逐页模式只支持 logic，可省即为 logic）、"
                            "meta（八要素，同单 spec 给法）、pages（页文件清单：文件名字符串或 {\"file\": …}；"
                            "整个省略则按 pages/ 子目录文件名排序枚举）；其余顶层键（separator/rowHeights 等）原样透传进 spec",
            "页文件": "每页一个 JSON 对象，至少含 name；写法与单 spec 的页完全同形（template/columns/rows/formulaColumns/rowsFile 均可）",
            "构建": "python tools/xlsx_workpaper.py <页目录>",
            "续跑": "python tools/xlsx_workpaper.py --status <页目录> 看 todo：缺页（页 spec 文件不存在）、坏页（JSON 解析失败／缺 name）、"
                   "自上次成功构建后改动的页（页文件 sha256 与 _state.json 指纹比对）各自报因；只补 todo 里的页，不重做全簿。"
                   "--status 另给 changedSinceLastBuild/renderOrder/refWarnings/lastBuild",
            "_state.json": "每次成功构建后原子写入本批页指纹与结果；文件损坏按「没建过」处理，不阻断体检",
            "路径解析": "out 与 rowsFile 的相对路径都按页目录解析，与调用方 CWD 无关",
            "限制": "页名重复（不区分大小写）直接报错；页序＝workbook.json 声明序（叙事顺序），未声明时按文件名排序",
        },
        "rowsFile 流式明细": {
            "用法": "明细页写 \"rowsFile\":\"materials/<线索号>/detail.jsonl\" ＋ \"rowsTable\"（按 JSONL 记录的 table 字段过滤，可省）"
                   "＋ \"fields\":[JSONL 键…]（须与 headers 等长一一对应；缺省按表头名取同名字段）＋ \"headers\":[人话表头…]",
            "原理": "openpyxl write_only 流式直读 JSONL 写入，常量内存（5 万行实测峰值常驻内存增量 <1MB、约 9 秒）；"
                   "行数据不进 spec、不进内存",
            "纪律": [
                "不要把全量明细抄进 spec，也不要自己写脚本转 xlsx",
                "明细页照录原件记载列、不改值，不生成公式列（给 formulaColumns 直接报错）；派生列归重算／比对页（行数小、可逐行写公式）",
                "明细页不写逻辑行（逻辑行放在其测试记录页）；过滤后没有任何数据行直接报错，不生成空明细页",
                "构建期来源文件被改导致行数漂移（实写行数与声明不符）直接报错，不静默出缺行底稿",
                "多值字段顿号连接、嵌套对象原样序列化 JSON（与受理装配程序同规则）",
            ],
            "流式触发": "有 rowsFile 即默认流式；或 spec/页级 \"stream\":true 显式指定；或 logic 结构展开后总行数 ≥20000 自动启用；"
                      "页级 \"stream\":false 可退出流式（明细页就地物化走默认路径，内存换逐格复验精度）",
            "路径解析": "rowsFile 相对路径：逐页目录模式按页目录解析；单 spec 模式按 out 所在目录解析；均与调用方 CWD 无关",
            "复验": "--validate 时明细页回到原始 JSONL 逐格核值；来源文件不可得或该页当初是物化页时只核结构，"
                   "并在 structuralOnlyPages 里如实列出（不假装逐格核过）",
        },
        "行高列宽": {
            "列宽": "工具按内容算（CJK 宽字符算 2、其余算 1，最小 8、封顶 50），不用写也没有入口",
            "行高默认": "structure:logic 默认开；abc 三区结构默认关（生产版式不夹带变更）",
            "自动规则": [
                "note 行（首行说明）按内容撑开：按「列宽−1」的可用宽推 wrap 行数",
                "逻辑行下限 28",
                "表头行下限 40",
                "数据块 ≥48 且整块统一：取块内最长内容的行数 × 宽松系数 1.3，同块所有数据行同高（只撑最长那行会版面参差）",
                "数据行内容只有 1 行时不写行高（照参照件对数值页的做法）",
                "明细页（rowsFile 流式）数据行一律不写（5 万行不写 5 万条）",
                "公式格不参与行高计算（显示值不是公式串）",
                "不高于默认行高 15 的不写；上限 409（Excel 硬上限 409.5）",
            ],
            "开关": "spec 顶层或页级 \"rowHeights\":\"off\" 关闭（页级优先）；\"autofit\" 为显式开启；"
                   "abc 三区结构显式开启直接报错（行高只支持 structure:logic），不静默忽略",
            "标定依据": "宽松系数 1.3 由批准参照件 22 个行高块标定：紧 autofit（系数 1.0）有 17 块低于批准值会裁字",
        },
    }


def logic_field_names(skeleton):
    return [name for name in LOGIC_FIELD_RE.findall(skeleton) if name != "SEP"]


def normalize_meta(meta, label="meta"):
    """八要素归一：接受英文键或中文名，复核人/复核日期缺省为「（待人工）」，前六项必填。"""
    if meta is None:
        return {}
    if not isinstance(meta, dict):
        raise ValueError(f"{label} 须为对象")
    known = {key for key, _ in META_FIELDS}
    normalized = {}
    for raw_key, value in meta.items():
        key = META_ALIASES.get(raw_key, raw_key)
        if key not in known:
            raise ValueError(f"{label} 含未知字段「{raw_key}」（可用：{'、'.join(key for key, _ in META_FIELDS)} 或对应中文名）")
        normalized[key] = text(value, f"{label}.{raw_key}")
    missing = [label_cn for key, label_cn in META_FIELDS if key in META_REQUIRED and not normalized.get(key)]
    if missing:
        raise ValueError(f"{label} 缺表头要素：{'、'.join(missing)}（八要素不得留空；复核人/复核日期可省，自动填「{REVIEWER_PENDING}」）")
    normalized.setdefault("reviewer", REVIEWER_PENDING)
    normalized.setdefault("reviewDate", REVIEWER_PENDING)
    return normalized


def compose_meta_line(meta, separator=DEFAULT_SEPARATOR):
    return separator.join(f"{label}：{meta[key]}" for key, label in META_FIELDS if meta.get(key))


def fill_logic_template(skeleton, fields, label, separator=DEFAULT_SEPARATOR):
    """把逻辑行骨架的 {字段} 换成 AI 给的差异内容；缺字段直接报错，不留空占位。"""
    given = fields if isinstance(fields, dict) else {}
    missing = [name for name in logic_field_names(skeleton) if not str(given.get(name) or "").strip()]
    if missing:
        raise ValueError(f"{label} 缺 logicFields：{'、'.join(missing)}（逻辑行是追溯链，不得留空；模板骨架：{skeleton.replace('<SEP>', separator)}）")
    unknown = [name for name in given if name not in logic_field_names(skeleton)]
    if unknown:
        raise ValueError(f"{label} logicFields 含骨架外的字段：{'、'.join(unknown)}（骨架需要：{'、'.join(logic_field_names(skeleton))}）")

    def replace(match):
        name = match.group(1)
        if name == "SEP":
            return separator
        return text(str(given[name]), f"{label} logicFields.{name}")

    return LOGIC_FIELD_RE.sub(replace, skeleton)


def rows_from_columns(page, headers, label):
    """列式行数据 → 行式：AI 一次写一列，公式列整列不写（交给 formulaColumns）。"""
    columns = page["columns"]
    if not isinstance(columns, dict) or not columns:
        raise ValueError(f"{label} columns 须为「表头名: 值数组」对象")
    unknown = [name for name in columns if name not in headers]
    if unknown:
        raise ValueError(f"{label} columns 含 headers 之外的列：{'、'.join(str(name) for name in unknown)}")
    lengths = {name: len(values) for name, values in columns.items()}
    for name, values in columns.items():
        if not isinstance(values, list):
            raise ValueError(f"{label} columns[「{name}」] 须为数组")
    if len(set(lengths.values())) > 1:
        raise ValueError(f"{label} columns 各列长度不一致：{lengths}")
    formula_columns = set(page.get("formulaColumns") or {})
    missing = [name for name in headers if name not in columns and name not in formula_columns]
    if missing:
        raise ValueError(f"{label} 缺列数据：{'、'.join(missing)}（非公式列必须给值；公式列交给 formulaColumns，不必写 null）")
    count = next(iter(lengths.values()), 0)
    return [[columns[name][index] if name in columns else None for name in headers] for index in range(count)]


def kv_rows(page, template, label):
    """固定页（kv）：AI 只给 items，键序与固定表述由模板提供；缺必填键直接报错。"""
    items = page.get("items")
    if isinstance(items, dict):
        pairs = list(items.items())
    elif isinstance(items, list):
        pairs = []
        for entry in items:
            if not isinstance(entry, (list, tuple)) or len(entry) != 2:
                raise ValueError(f"{label} items 须为「键: 内容」对象或 [[键, 内容], …] 数组")
            pairs.append((entry[0], entry[1]))
    else:
        raise ValueError(f"{label} 用模板「{page.get('template')}」须给 items（只填差异内容，不必重写键序与固定表述）")
    given = {}
    for key, value in pairs:
        key = text(key, f"{label} items 键")
        if key in given:
            raise ValueError(f"{label} items 键重复：{key}")
        given[key] = value
    defaults = template.get("defaults") or {}
    rows = []
    for key in list(template.get("items") or []) + [name for name in given if name not in (template.get("items") or [])]:
        if key in given:
            value = given[key]
        elif key in defaults:
            value = defaults[key]
        else:
            raise ValueError(f"{label} 缺「{key}」内容（模板固定项，不得留空；确实不适用的写明「不适用」及理由）")
        rows.append([key, value])
    return rows


def apply_formula_columns(page, label, templates=None):
    """formulaColumns：按表头名给公式模板（可含 {r}/{col:表头}/{q:页} 占位符），逐行展开。

    两种写法：
      "差异": "=ROUND(B{r}-C{r},2)"        整列同一模板，逐行套 {r}；
      "合计": ["=SUM(B4:B9)", "=B10*2"]    逐行不同公式（长度须等于数据行数）——合计行／占比行常与数据行不同式。

    纪律：行式 rows 里公式列必须写 null 占位——两处都写说明结构在漂移，直接报错而不是静默择一。
    templates 由调用方显式传入：expand_page 产出的页对象是新字典，不带原 spec 的 formulaColumns 键。
    """
    templates = page.get("formulaColumns") if templates is None else templates
    if not templates:
        return page
    if not isinstance(templates, dict):
        raise ValueError(f"{label} formulaColumns 须为「表头名: 公式模板」对象")
    headers, rows = page["headers"], page["rows"]
    for name, formula in templates.items():
        if name not in headers:
            raise ValueError(f"{label} formulaColumns 键「{name}」不在 headers 中")
        per_row = isinstance(formula, list)
        if per_row:
            if len(formula) != len(rows):
                raise ValueError(f"{label} formulaColumns[「{name}」] 给了 {len(formula)} 条逐行公式，"
                                 f"与数据行数（{len(rows)}）不符（逐行公式必须一行一条）")
        for position, item in enumerate(formula if per_row else [formula]):
            text(item, f"{label} formulaColumns[「{name}」]" + (f"[{position}]" if per_row else ""))
            if not item.startswith("="):
                raise ValueError(f"{label} formulaColumns[「{name}」]" + (f"[{position}]" if per_row else "") + " 须以 = 开头")
        column = headers.index(name)
        for index, row in enumerate(rows):
            if row[column] is not None:
                raise ValueError(f"{label} 第 {index + 1} 行公式列「{name}」须留 null 占位（公式由 formulaColumns 统一生成，不得两处都写）")
            row[column] = {"type": "formula", "formula": formula[index] if per_row else formula}
    return page


def fill_constant_columns(page, fill_columns, label):
    """模板固定列（如「是否构成被审计单位问题」）：只填空位，AI 显式给值则以 AI 为准。"""
    headers, rows = page["headers"], page["rows"]
    for name, constant in (fill_columns or {}).items():
        if name not in headers:
            raise ValueError(f"{label} 模板固定列「{name}」不在 headers 中（改用自定义 headers 时请一并给该列内容）")
        column = headers.index(name)
        for row in rows:
            if row[column] is None or row[column] == "":
                row[column] = constant
    return page


def compose_note(page, meta, template, separator, label):
    """note＝标题＋八要素＋来源＋期间＋口径。AI 显式给 note 时原样用（旧式写法完全兼容）。"""
    if page.get("note") is not None:
        return text(page["note"], f"{label} note")
    title = page.get("title") or (template or {}).get("title")
    if not title:
        raise ValueError(f"{label} 缺 note 也缺 title（模板页至少给 title；note 由工具按八要素统一组装）")
    parts = [text(title, f"{label} title")]
    if meta:
        parts.append(compose_meta_line(meta, separator))
    if page.get("source"):
        parts.append("来源：" + text(page["source"], f"{label} source"))
    period = page.get("period") or (meta or {}).get("period")
    if period and period != (meta or {}).get("period"):
        parts.append("期间：" + text(period, f"{label} period"))
    if page.get("caliber"):
        parts.append("口径：" + text(page["caliber"], f"{label} caliber"))
    fixed = (template or {}).get("noteFixed")
    if fixed:
        parts.append(fixed)
    return separator.join(parts)


def compose_logic(page, template, label, separator):
    if page.get("logic") is not None:
        return text(page["logic"], f"{label} logic")
    if not template or not template.get("logicTemplate"):
        return None
    return fill_logic_template(template["logicTemplate"], page.get("logicFields"), label, separator)


def expand_page(page, meta, index, separator=DEFAULT_SEPARATOR):
    """把一页（模板化／列式／formulaColumns／rowsFile）展开成旧式页对象。旧式页原样返回（幂等）。"""
    label = f"sheets[{index}]"
    if not isinstance(page, dict):
        raise ValueError(f"{label} 须为对象")
    if not any(key in page for key in NEW_STYLE_KEYS) and not meta:
        return dict(page)
    template = None
    template_name = page.get("template")
    if template_name is not None:
        template = ALL_TEMPLATES.get(text(template_name, f"{label} template"))
        if template is None:
            raise ValueError(f"{label} 未知模板「{template_name}」（内置组件见 --templates：固定页 {'、'.join(PAGE_TEMPLATES)}；中间页积木 {'、'.join(BLOCK_TEMPLATES)}）")
    name = text(page.get("name"), f"{label} name")
    label = f"页「{name}」"
    kind = page.get("kind") or ("detail" if page.get("rowsFile") else "logic")
    if kind not in ("logic", "detail"):
        raise ValueError(f"{label} kind 只能是 logic/detail（模板化逐页模式不支持 abc 分区页，abc 请用旧式全 spec）")
    headers = page.get("headers")
    if headers is None and template:
        headers = list(template.get("headers") or [])
    if not isinstance(headers, list) or not headers:
        raise ValueError(f"{label} 缺 headers（模板未提供默认表头时必填）")
    if len(headers) != len(set(headers)):
        raise ValueError(f"{label} headers 有重复列名：{headers}（formulaColumns 与占位符按列名定位，重名会指错列）")
    headers = [text(header, f"{label} headers[{column}]") for column, header in enumerate(headers)]
    expanded = {"name": name, "note": compose_note(page, meta, template, separator, label), "kind": kind, "headers": headers}
    if page.get("rowHeights") is not None:
        expanded["rowHeights"] = page["rowHeights"]   # 页级行高开关要带下去，否则页级覆盖失效
    logic = compose_logic(page, template, label, separator)
    if kind == "logic":
        expanded["logic"] = logic
    elif logic is not None:
        raise ValueError(f"{label} 明细页（kind=detail）不写逻辑行，逻辑行请放在其测试记录页")
    if page.get("rowsFile"):
        expanded["rowsSource"] = rows_source(page, headers, label)
        expanded["rowCount"] = count_rows_file(expanded["rowsSource"])
        if not expanded["rowCount"]:
            raise ValueError(f"{label} rowsFile 按给定 rowsTable/fields 过滤后没有任何数据行，不得生成空明细页")
        if page.get("formulaColumns"):
            raise ValueError(f"{label} 明细页照录原件、流式灌入，不生成公式列；派生列请放在重算／比对页（行数小、可逐行写公式）")
        return expanded
    rows = page.get("rows")
    if page.get("columns") is not None:
        if rows:
            raise ValueError(f"{label} rows 与 columns 只能给一个（两种写法不得混用）")
        rows = rows_from_columns(page, headers, label)
    if rows is None and template and template["shape"] == "kv":
        rows = kv_rows(page, template, label)
    if rows is None:
        raise ValueError(f"{label} 缺行数据（rows／columns／rowsFile／items 四选一）")
    if not isinstance(rows, list):
        raise ValueError(f"{label} rows 须为数组")
    rows = [list(row) if isinstance(row, (list, tuple)) else row for row in rows]
    for position, row in enumerate(rows):
        if not isinstance(row, list):
            raise ValueError(f"{label} 第 {position + 1} 行须为数组")
        if len(row) != len(headers):
            raise ValueError(f"{label} 第 {position + 1} 行列数（{len(row)}）与表头（{len(headers)}）不符")
    expanded["rows"] = rows
    if template:
        fill_constant_columns(expanded, template.get("fillColumns"), label)
    apply_formula_columns(expanded, label, page.get("formulaColumns"))   # 公式模板来自原页，不在 expanded 里
    finding = page.get("finding")
    if finding is None and template:
        finding = template.get("finding")
    expanded["finding"] = bool(finding)
    return expanded


def rows_source(page, headers, label):
    """明细页直读 detail.jsonl：只声明来源、表名与列，行数据不进 spec（省 token＋常量内存）。"""
    path = Path(page["rowsFile"])
    if not path.is_absolute():
        path = Path(page.get("root") or Path.cwd()) / path
    if not path.exists():
        raise ValueError(f"{label} rowsFile 不存在：{path}")
    fields = page.get("fields") or headers
    if not isinstance(fields, list) or len(fields) != len(headers):
        raise ValueError(f"{label} fields 须与 headers 等长（一一对应；缺省即按表头名取同名字段）")
    table = page.get("rowsTable")
    if table is not None:
        text(table, f"{label} rowsTable")
    return {"path": str(path), "table": table, "fields": [text(field, f"{label} fields[{index}]") for index, field in enumerate(fields)]}


def flatten_detail_value(value):
    """明细字段忠实拍平（与 assemble-wp.mjs 同规则）：多值顿号连接、嵌套对象原样序列化，不猜写内容。"""
    if isinstance(value, list):
        return "、".join(str(item) for item in value)
    if isinstance(value, dict):
        return json.dumps(value, ensure_ascii=False)
    return value


def iter_rows_file(source):
    """逐行读 JSONL（常量内存）：按 rowsTable 过滤，按 fields 取值。"""
    with open(source["path"], encoding="utf-8") as handle:
        for line in handle:
            if not line.strip():
                continue
            record = json.loads(line, parse_float=Decimal, parse_constant=Decimal)
            if source["table"] is not None and record.get("table") != source["table"]:
                continue
            yield record


def count_rows_file(source):
    return sum(1 for _ in iter_rows_file(source))


def stream_rows_file(source, label):
    """流式产出已归一（Decimal→float、精度与范围校验）的行，逐格贴标签，出错指名到行列。"""
    for position, record in enumerate(iter_rows_file(source), 1):
        row = []
        for column, field in enumerate(source["fields"], 1):
            value = cell_value(flatten_detail_value(record.get(field)), f"{label} 第 {position} 行第 {column} 列（字段 {field}）")
            row.append(value)
        yield row


def page_layout(page):
    """渲染器的写盘行位（与 build() 的写盘顺序逐字对应），供跨页占位符与引用校验使用。"""
    rows = page.get("rows")
    count = len(rows) if rows is not None else int(page.get("rowCount") or 0)
    header_row = 2 if page.get("kind") == "detail" else (3 if page.get("logic") else 2)
    data_start = header_row + 1
    return {"headerRow": header_row, "dataStart": data_start, "dataEnd": data_start + count - 1,
            "rowCount": count, "columns": len(page.get("headers") or []), "lastRow": max(data_start + count - 1, header_row)}


def iter_formulas(page):
    for row in page.get("rows") or []:
        for value in row:
            if isinstance(value, dict) and value.get("type") == "formula":
                yield value.get("formula") or ""


def header_column(headers, name, page_name):
    if name not in headers:
        raise ValueError(f"页「{page_name}」无表头「{name}」，占位符无法定位列（现有表头：{'、'.join(headers)}）")
    return headers.index(name) + 1


def page_dependencies(page, known_names):
    """跨页依赖：占位符引用的页 ＋ 公式里直接写的跨页引用（只认本簿内的页名）。"""
    deps = set()
    for formula in iter_formulas(page):
        for match in FORMULA_PLACEHOLDER_RE.finditer(formula):
            argument = (match.group(2) or "").split("!", 1)[0].strip()
            if argument in known_names:
                deps.add(argument)
        for quoted, bare, _reference in SHEET_REF_RE.findall(formula):
            target = (quoted.replace("''", "'") if quoted else bare)
            if target in known_names:
                deps.add(target)
    deps.discard(page["name"])
    return deps


def find_cycle(remaining):
    seen, stack = set(), []

    def walk(name):
        if name in stack:
            return stack[stack.index(name):] + [name]
        if name in seen:
            return None
        seen.add(name)
        stack.append(name)
        for dep in sorted(remaining.get(name, ())):
            if dep in remaining:
                found = walk(dep)
                if found:
                    return found
        stack.pop()
        return None

    for name in remaining:
        found = walk(name)
        if found:
            return found
    return list(remaining)


def topo_order(pages):
    """跨页公式拓扑排序：被引用页先生成（其行位先确定），无依赖的页保持声明顺序。"""
    names = [page["name"] for page in pages]
    index_of = {name: index for index, name in enumerate(names)}
    known = set(names)
    remaining = {page["name"]: page_dependencies(page, known) for page in pages}
    order = []
    while remaining:
        ready = sorted((name for name, deps in remaining.items() if not (deps & set(remaining))), key=lambda name: index_of[name])
        if not ready:
            raise ValueError("跨页引用成环，无法确定生成顺序：" + " → ".join(find_cycle(remaining)))
        order.extend(ready)
        for name in ready:
            remaining.pop(name)
    return order


def resolve_placeholders(pages):
    """按拓扑序解析公式占位符，并把每页行位固定下来。返回 (pages, 生成顺序, 解析个数)。"""
    order = topo_order(pages)
    by_name = {page["name"]: page for page in pages}
    layouts = {}
    resolved = 0
    for name in order:
        page = by_name[name]
        layout = page_layout(page)
        layouts[name] = layout
        resolved += substitute_page_formulas(page, layout, layouts, by_name)
    return pages, order, resolved


def substitute_page_formulas(page, layout, layouts, by_name):
    count = 0
    for index, row in enumerate(page.get("rows") or []):
        row_number = layout["dataStart"] + index
        for column, value in enumerate(row):
            if not (isinstance(value, dict) and value.get("type") == "formula"):
                continue
            formula = value.get("formula") or ""
            if "{" not in formula:
                continue
            row[column] = {"type": "formula", "formula": substitute_formula(formula, page, layout, layouts, by_name, row_number, index)}
            count += 1
    return count


def substitute_formula(formula, page, layout, layouts, by_name, row_number, data_index):
    label = f"页「{page['name']}」公式 {formula}"

    def replace(match):
        kind, argument = match.group(1), (match.group(2) or "").strip()
        if kind == "n":
            if argument:
                raise ValueError(f"{label}：{{n}} 不带参数（要别的页的行数请用 {{last:页名}} 与 {{first:页名}}）")
            return str(layout["rowCount"])
        if kind == "r" and not argument:
            return str(row_number)
        if kind == "col" and "!" not in argument:
            return get_column_letter(header_column(page["headers"], argument, page["name"]))
        target = argument.split("!", 1)[0].strip() if argument else ""
        if target not in layouts:
            raise ValueError(f"{label}：占位符引用的页「{target}」不存在（本簿页名：{'、'.join(layouts)}）")
        target_layout = layouts[target]
        if kind == "q":
            return "'" + target.replace("'", "''") + "'"
        if kind == "first":
            return str(target_layout["dataStart"])
        if kind == "last":
            return str(target_layout["dataEnd"])
        if kind == "r":
            if target_layout["rowCount"] != layout["rowCount"]:
                raise ValueError(f"{label}：{{r:{target}}} 是逐行对齐引用，要求两页数据行数相同（本页 {layout['rowCount']} 行、"
                                 f"「{target}」{target_layout['rowCount']} 行）；行数不同请改用区间引用 {{first:{target}}}/{{last:{target}}}")
            return str(target_layout["dataStart"] + data_index)
        if kind == "col":
            if "!" not in argument:
                raise ValueError(f"{label}：{{col:…}} 需给表头名或「页名!表头名」")
            return get_column_letter(header_column(by_name[target]["headers"], argument.split("!", 1)[1].strip(), target))
        raise ValueError(f"{label}：未知占位符 {{{kind}:{argument}}}")

    resolved = FORMULA_PLACEHOLDER_RE.sub(replace, formula)
    if "{" in resolved:
        raise ValueError(f"{label}：占位符未解析完全 → {resolved}")
    return resolved


def check_cross_refs(pages):
    """跨页引用体检：只警告不阻断。

    「全量明细—」与「明细索引」由 assemble-wp.mjs 在底稿受理时才追加，构建期引用它们属正常；
    其余悬空引用（页名写错、行号超出该页数据范围）是底稿最常见的一类错，逐个列出来交编稿岗核。
    """
    warnings = []
    by_name = {page["name"]: page for page in pages}
    layouts = {page["name"]: page_layout(page) for page in pages}
    for page in pages:
        for formula in iter_formulas(page):
            for quoted, bare, reference in SHEET_REF_RE.findall(formula):
                target = quoted.replace("''", "'") if quoted else bare
                if target == page["name"]:
                    continue
                if target.startswith(LATE_SHEET_PREFIXES) or target in LATE_SHEET_NAMES:
                    continue
                if target not in by_name:
                    warnings.append(f"页「{page['name']}」公式 {formula} 引用的页「{target}」不在本簿中")
                    continue
                layout = layouts[target]
                for cell in CELL_REF_RE.findall(reference.replace(":", " ").replace("$", "")):
                    column, row = cell
                    if row and int(row) > layout["lastRow"]:
                        warnings.append(f"页「{page['name']}」公式 {formula} 引用「{target}」第 {row} 行，超出该页实际范围（末行 {layout['lastRow']}）")
                    if column and len(column) > 3:
                        continue
                    if column:
                        if column_index_from_string(column) > layout["columns"]:
                            warnings.append(f"页「{page['name']}」公式 {formula} 引用「{target}」列 {column}，超出该页表头列数（{layout['columns']} 列）")
    return warnings


def _expand_pages(pages, meta, separator, parallel):
    """逐页展开（可并行）。单页报错指名到页，不让一页的错变成整簿天书。"""
    tasks = list(enumerate(pages))
    workers = decide_parallel(pages, parallel)   # 传页对象，不是 (序号, 页) 元组，否则并行永远不自动触发
    if workers > 1:
        try:
            from concurrent.futures import ProcessPoolExecutor
            with ProcessPoolExecutor(max_workers=workers) as pool:
                results = dict(zip([index for index, _ in tasks],
                                   pool.map(prepare_page_task, [(index, page, meta, separator) for index, page in tasks])))
        except Exception as error:  # noqa: BLE001 - 并行只是提速，失败退回串行且不掩盖真实错误
            if isinstance(error, ValueError):
                raise
            workers = 1
            results = {index: prepare_page_task((index, page, meta, separator)) for index, page in tasks}
    else:
        results = {index: prepare_page_task((index, page, meta, separator)) for index, page in tasks}
    expanded = []
    for index, _ in tasks:
        page, failure = results[index]
        if failure:
            raise ValueError(failure)
        expanded.append(page)
    return expanded, workers


def prepare_page_task(payload):
    """并行工作单元：单页展开＋行数据物化＋逐格校验（模块级函数，可被进程池 pickle）。"""
    index, page, meta, separator = payload
    try:
        return expand_page(page, meta, index, separator), None
    except Exception as error:  # noqa: BLE001 - 跨进程只回传可读错误文本
        return None, f"{type(error).__name__}: {error}"


def estimate_cells(page):
    if not isinstance(page, dict):
        return 0
    headers = page.get("headers") or []
    rows = page.get("rows")
    if isinstance(rows, list):
        return len(headers) * len(rows)
    columns = page.get("columns")
    if isinstance(columns, dict) and columns:
        return len(headers) * max((len(values) for values in columns.values() if isinstance(values, list)), default=0)
    if page.get("rowsFile"):
        return len(headers) * 1000
    items = page.get("items")
    if isinstance(items, dict):
        return 2 * len(items)
    if isinstance(items, list):
        return 2 * len(items)
    return 0


PARALLEL_MIN_PAGES = 3
PARALLEL_MIN_CELLS = 20000
PARALLEL_MAX_WORKERS = 4


def decide_parallel(pages, requested):
    """并行只在有实际收益时开（Windows 起进程有固定开销）；显式指定则以指定为准。"""
    if requested in (None, "auto"):
        cells = sum(estimate_cells(page) for page in pages)
        if len(pages) >= PARALLEL_MIN_PAGES and cells >= PARALLEL_MIN_CELLS:
            return max(2, min(PARALLEL_MAX_WORKERS, os.cpu_count() or 2))
        return 1
    if isinstance(requested, str):
        if requested.strip() in ("off", "serial", "0", "1"):
            return 1
        requested = int(requested)
    return max(1, min(int(requested), os.cpu_count() or 2))


def expand_spec(spec, root=None, parallel=None, stream=False):
    """模板化／逐页 spec → 旧式全 spec（幂等：旧式 spec 原样返回）。返回 (spec, info)。

    stream=False 时，直读 JSONL 的明细页在此就地物化成行数据，之后与旧式全 spec 完全同路
    （含 validate_workbook 的逐格复验）；stream=True 时保留 rowsSource 交给流式路径，行数据不进内存。
    """
    info = {"used": False, "templated": 0, "placeholders": 0, "renderOrder": [], "parallel": "serial",
            "meta": None, "separator": DEFAULT_SEPARATOR, "warnings": [], "totalRows": 0, "streamPages": 0}
    if not isinstance(spec, dict):
        return spec, info
    meta = normalize_meta(spec.get("meta"))
    separator = text(spec.get("separator"), "separator") if spec.get("separator") else DEFAULT_SEPARATOR
    pages = spec.get("sheets")
    if not isinstance(pages, list):
        return spec, info
    info["meta"], info["separator"] = meta, separator
    if not (meta or spec.get("separator") or any(isinstance(page, dict) and any(key in page for key in NEW_STYLE_KEYS) for page in pages)):
        return spec, info
    if spec.get("structure", "abc") != "logic":
        raise ValueError("模板化／逐页 spec 只支持 structure:logic（abc 三区结构请沿用旧式全 spec，避免两套结构互相污染）")
    info["used"] = True
    if root is not None:
        # rowsFile 的相对路径按 spec 所在目录解析（逐页目录模式即页目录），不按调用方 CWD
        pages = [dict(page, root=str(root)) if isinstance(page, dict) and page.get("rowsFile") and not page.get("root") else page
                 for page in pages]
    expanded, workers = _expand_pages(pages, meta, separator, parallel)
    info["parallel"] = f"process:{workers}" if workers > 1 else "serial"
    info["templated"] = sum(1 for page in pages if isinstance(page, dict) and (page.get("template") or page.get("columns") or page.get("formulaColumns") or page.get("rowsFile")))
    expanded, order, resolved = resolve_placeholders(expanded)
    info["renderOrder"], info["placeholders"] = order, resolved
    info["streamPages"] = sum(1 for page in expanded if page.get("rowsSource"))
    info["totalRows"] = sum(len(page["rows"]) if page.get("rows") is not None else int(page.get("rowCount") or 0) for page in expanded)
    info["stream"] = bool(stream)
    if not stream:
        # 非流式：明细页在此物化，之后与旧式全 spec 完全同路（含 validate_workbook 逐格比对）
        for page in expanded:
            if page.get("rowsSource"):
                page["rows"] = list(stream_rows_file(page["rowsSource"], f"页「{page['name']}」"))
                del page["rowsSource"]
    info["warnings"] = check_cross_refs(expanded)
    result = {key: value for key, value in spec.items() if key not in ("meta", "separator", "sheets", "pages", "pagesDir")}
    result["sheets"] = expanded
    return result, info


def _report(result, expansion):
    """旧式 spec 的返回体逐字不变；只在使用了新特性时附加展开信息（便于编稿岗与闸口核对）。"""
    if not expansion.get("used"):
        return result
    extra = {"templatedPages": expansion["templated"], "placeholdersResolved": expansion["placeholders"],
             "renderOrder": expansion["renderOrder"], "parallel": expansion["parallel"], "rows": expansion["totalRows"]}
    if expansion.get("streamPages"):
        extra["streamPages"] = expansion["streamPages"]
    if expansion.get("warnings"):
        extra["refWarnings"] = expansion["warnings"]
    return {**result, **extra}


# ---- ② 逐页 spec 独立落盘＋可续 ----
PAGES_SUBDIR = "pages"
STATE_FILE = "_state.json"
PAGE_FILE_RE = re.compile(r"\.json$", re.IGNORECASE)


def page_file_digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def declared_page_files(directory, workbook):
    """页序＝声明序（叙事顺序）；未声明时按文件名排序（建议 NN_页名.json 编号前缀）。"""
    pages = workbook.get("pages")
    folder = Path(directory) / PAGES_SUBDIR
    if pages is None:
        if not folder.exists():
            raise ValueError(f"逐页目录缺 {PAGES_SUBDIR}/ 子目录：{folder}")
        # 一律正斜杠：与 workbook.json 里声明的写法同形，续跑指纹的键才跨平台对得上
        return sorted(str(path.relative_to(Path(directory))).replace("\\", "/")
                      for path in folder.iterdir() if path.is_file() and PAGE_FILE_RE.search(path.name))
    if not isinstance(pages, list) or not pages:
        raise ValueError("workbook.json 的 pages 须为非空数组，或整个省略以按文件名枚举")
    resolved = []
    for entry in pages:
        relative = entry.get("file") if isinstance(entry, dict) else entry
        if not isinstance(relative, str) or not relative.strip():
            raise ValueError(f"workbook.json pages 项须为文件名字符串或 {{'file': …}} 对象：{entry!r}")
        resolved.append(relative.replace("\\", "/"))
    return resolved


def load_pages_dir(directory, root=None):  # noqa: ARG001 - root 由调用方在 build 时统一解析
    """逐页目录 → 单一 spec ＋ 逐页体检报告（缺页/坏页只影响自己那一页，续跑只补未完成页）。"""
    directory = Path(directory)
    workbook_file = directory / "workbook.json"
    if not workbook_file.exists():
        raise ValueError(f"逐页目录缺 workbook.json：{workbook_file}")
    workbook = json.loads(workbook_file.read_text(encoding="utf-8"), parse_float=Decimal, parse_constant=Decimal)
    if not isinstance(workbook, dict):
        raise ValueError("workbook.json 须为对象")
    if not workbook.get("out"):
        raise ValueError("workbook.json 缺 out（底稿输出路径）")
    structure = workbook.get("structure", "logic")
    if structure != "logic":
        raise ValueError(f"逐页模式只支持 structure:logic，收到 {structure}")
    files = declared_page_files(directory, workbook)
    pages, report, present = [], [], []
    for relative in files:
        path = Path(directory) / relative
        entry = {"file": relative, "sha256": None, "status": "missing", "name": None, "error": None}
        if not path.exists():
            entry["error"] = "页 spec 文件不存在"
            report.append(entry)
            continue
        entry["sha256"] = page_file_digest(path)
        try:
            page = json.loads(path.read_text(encoding="utf-8"), parse_float=Decimal, parse_constant=Decimal)
        except Exception as error:  # noqa: BLE001
            entry.update(status="invalid", error=f"JSON 解析失败：{error}")
            report.append(entry)
            continue
        if not isinstance(page, dict) or not page.get("name"):
            entry.update(status="invalid", error="页 spec 须为对象且含 name")
            report.append(entry)
            continue
        entry.update(status="present", name=str(page["name"]))
        report.append(entry)
        present.append(entry)
        if isinstance(page.get("rowsFile"), str) and not Path(page["rowsFile"]).is_absolute():
            page = {**page, "root": str(root or Path.cwd())}
        pages.append(page)
    names = [page["name"] for page in pages]
    duplicated = sorted({name for name in names if names.count(name) > 1})
    if duplicated:
        raise ValueError(f"逐页 spec 页名重复：{'、'.join(duplicated)}")
    spec = {key: value for key, value in workbook.items() if key not in ("pages", "pagesDir")}
    spec["structure"] = "logic"
    spec["sheets"] = pages
    out_path = Path(str(spec["out"]))
    if not out_path.is_absolute():
        spec["out"] = str(directory / out_path)  # 逐页目录模式下 out 相对该目录，不相对调用方 CWD
    return spec, report, present


def pages_status(directory, root=None):
    """续跑契约：todo＝缺页＋坏页＋自上次成功构建后改动过的页（只补这些，不重做全簿）。"""
    directory = Path(directory)
    spec, report, present = load_pages_dir(directory, root)
    state_file = directory / STATE_FILE
    state = {}
    if state_file.exists():
        try:
            state = json.loads(state_file.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001 - 状态文件坏了不影响体检，按“没建过”处理
            state = {}
    built = {item["file"]: item.get("sha256") for item in (state.get("pages") or [])}
    todo, changed = [], []
    for entry in report:
        # status 只说“这页能不能加载”；改动与否是另一维度，单独打标，不混进 status
        entry["changedSinceLastBuild"] = bool(built) and entry["status"] == "present" \
            and built.get(entry["file"]) != entry["sha256"]
        if entry["status"] != "present":
            todo.append({"file": entry["file"], "reason": entry["error"]})
        elif entry["changedSinceLastBuild"]:
            changed.append(entry["file"])
            todo.append({"file": entry["file"], "reason": "自上次成功构建后已改动"})
    try:
        expanded, info = expand_spec(spec, root=root)
        order, warnings = info["renderOrder"], info["warnings"]
    except Exception as error:  # noqa: BLE001 - 体检要把坏页报出来，不抛给调用方
        order, warnings = [], [f"{type(error).__name__}: {error}"]
    return {"ok": True, "mode": "status", "pagesDir": str(directory), "out": str(spec.get("out")),
            "declared": len(report), "present": len(present), "pages": report, "todo": todo,
            "changedSinceLastBuild": changed, "renderOrder": order, "refWarnings": warnings,
            "lastBuild": {key: state.get(key) for key in ("builtAt", "out", "rows", "sheets")} if state else None}


def write_pages_state(directory, spec, report, result, info=None):
    """把这次成功构建的逐页指纹与结果落盘（原子替换），续跑据此判断哪些页要重做。"""
    info = info if isinstance(info, dict) else result
    state = {"schemaVersion": 1, "builtAt": None, "out": str(spec.get("out")),
             "sheets": result.get("sheets"), "rows": result.get("rows"),
             "pages": [{"file": entry["file"], "sha256": entry["sha256"], "name": entry["name"], "status": entry["status"]} for entry in report],
             "renderOrder": info.get("renderOrder"), "parallel": info.get("parallel")}
    state["builtAt"] = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    path = Path(directory) / STATE_FILE
    staging = path.with_name(path.name + ".tmp")
    staging.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(staging, path)
    return state


# ---- ③ A 区明细 write_only 流式写（常量内存）----
# 触发：spec/CLI 显式指定，或明细页直读 detail.jsonl（rowsFile），或总行数超阈值自动启用。
# 保真：write_only 与默认路径写出的值/类型/公式/列宽/冻结逐项相同（tests/ab_xlsx_workpaper.py 实证）。
# 局限（诚实标注）：字体与底纹无法在 read_only 复验里核（ReadOnlyCell 不暴露样式），
#                  由「同一 spec 流式 vs 默认路径」的逐格样式 A/B 比对保证，不在运行期假装查过。
STREAM_AUTO_ROWS = 20000
STREAM_MODE_NOTE = "流式复验为 read_only 常量内存口径：值、类型、公式、结构、列宽、冻结逐项核；字体与底纹由流式与默认路径的逐格 A/B 比对保证"


def display_width(value):
    """与 build() 里列宽推导同一算法：中日韩宽字符算 2，其余算 1。"""
    return sum(2 if ord(character) > 0x2E7F else 1 for character in str(value))


def column_widths(sheet):
    """列宽纯函数：与 build() 中「写完再扫工作表推列宽」逐字等价（tests 对同一 spec 断言两者相同）。

    write_only 模式的 <cols> 只在追加数据前写一次，因此流式路径必须在写行之前算出列宽，
    不能像默认路径那样事后扫表——两个实现必须等价，否则流式与默认路径版式就会漂移。
    """
    if sheet.get("rowsSource"):
        return stream_column_widths(sheet)
    values = defaultdict(list)

    def put(column, value):
        if value is None:
            return
        values[column].append(value["formula"] if isinstance(value, dict) else value)

    put(1, sheet.get("note"))
    kind = sheet.get("kind")
    if kind == "logic" and sheet.get("logic"):
        put(1, sheet["logic"])
    columns = 1
    if sheet.get("sections"):     # abc 三区页（kind 可能为空，靠 sections 认）
        for section in sheet["sections"]:
            put(1, f"{ZONE_NAMES[section['zone']]}：{section['title']}")
            for index, header in enumerate(section["headers"], 1):
                put(index, header)
                columns = max(columns, index)
            for row in section["rows"]:
                for index, value in enumerate(row, 1):
                    put(index, value)
    else:
        for index, header in enumerate(sheet["headers"], 1):
            put(index, header)
            columns = max(columns, index)
        for row in sheet.get("rows") or []:
            for index, value in enumerate(row, 1):
                put(index, value)
    widths = []
    for column in range(1, columns + 1):
        width = 8
        for value in values.get(column, []):
            width = max(width, min(display_width(value) + 2, 50))
        widths.append(width)
    return widths


def stream_column_widths(sheet):
    """明细页列宽：先流式扫一遍来源算宽度（常量内存），再流式写行。"""
    headers = sheet["headers"]
    label = f"页「{sheet['name']}」"
    widths = [min(display_width(header) + 2, 50) for header in headers]
    if sheet.get("note"):
        widths[0] = max(widths[0], min(display_width(sheet["note"]) + 2, 50))
    for row in stream_rows_file(sheet["rowsSource"], label):
        for index, value in enumerate(row):
            if value is not None:
                widths[index] = max(widths[index], min(display_width(value) + 2, 50))
    return [max(8, width) for width in widths]


# ---- 行高：参照件式宽松值（2026-11-24 refactor B 追加，用户裁定「用宽松值，不用紧 autofit」）----
# 事实依据（探针 _ab_wp/probe_calibrate_slack.py，批准参照件 22 个行高块标定）：
#   参照件不是逐格紧算，而是「角色固定值 ＋ 数据块整块统一宽松值」——表头恒 40、逻辑行 28、
#   KV 数据块 48/50/52/62（同块所有行同高，按块内最长内容定）。
#   紧 autofit（autofit_m01 原式，系数 1.0）有 17/22 块低于批准值 → 会裁字；
#   数据块加宽松系数 1.3 后只剩 2 块低于，且都被角色下限（表头 40、数据块 48）兜住。
# 列宽不动：用户裁定上一版列宽好，宽度仍按内容算（display_width），只有行高走本节宽松口径。
ROW_LINE_HEIGHT = 15.0          # 单行高，autofit_m01 同值
ROW_HEIGHT_PADDING = 3.0        # 底部留白，autofit_m01 同值
ROW_HEIGHT_SLACK = 1.3          # 数据块宽松系数（由批准参照件标定，非拍脑袋）
ROW_HEIGHT_MAX = 409.0          # Excel 行高硬上限 409.5
DEFAULT_ROW_HEIGHT = 15.0       # 不写行高时的默认；不高于它就不写，省文件体积（5 万行明细尤其）
ROW_HEIGHT_FLOOR = {"note": 0.0, "logic": 28.0, "header": 40.0, "body": 48.0}
WIDE_EAST_ASIAN = {"F", "W", "A"}   # east_asian_width 全角/宽/歧义按 2（autofit_m01 口径）


def text_width_units(value, font_size=11.0):
    """显示宽度（字符宽单位）：east_asian_width CJK×2，再乘字号/11 系数。

    与列宽用的 display_width 不是同一把尺子，别合并：列宽按 ord>0x2E7F 判宽（既有生产口径，
    用户裁定不动），行高按 autofit_m01 的 east_asian_width 判宽（歧义宽字符也算 2，更保守，宁高不裁）。
    """
    if value is None:
        return 0.0
    return sum(2 if east_asian_width(character) in WIDE_EAST_ASIAN else 1
               for character in str(value)) * (font_size / 11.0)


def wrapped_lines(value, available, font_size=11.0):
    """文本在 available 字符宽内 wrap 后占几行（按换行符分段，每段至少 1 行）。"""
    if value is None or available <= 0:
        return 0
    return sum(max(1, math.ceil(text_width_units(line, font_size) / available))
               for line in str(value).split("\n"))


def role_height(role, lines, slack=False):
    """角色下限与内容所需高度取大；不高于默认行高返回 None（不写，交给 Excel 默认）。"""
    floor = ROW_HEIGHT_FLOOR.get(role, 0.0)
    if lines <= 0:
        content = 0.0
    else:
        effective = math.ceil(lines * ROW_HEIGHT_SLACK) if slack else lines
        content = effective * ROW_LINE_HEIGHT + ROW_HEIGHT_PADDING
    height = max(floor, content)
    if height <= DEFAULT_ROW_HEIGHT:
        return None
    return min(ROW_HEIGHT_MAX, height)


def row_height_policy(spec, sheet):
    """行高开关：logic 结构默认开，abc 结构默认关；spec 顶层或页级 "rowHeights" 可显式覆盖。

    为什么 logic 默认开：批准参照件每页都有自定义行高（数据行 40–62），工具原先一行都不设，
    长文本（八要素行、逻辑行、审计发现、认定要素）在 Excel 里只显示第一行——那是版式缺陷不是风格。
    为什么 abc 默认关：abc 是生产在用路径，A/B 实证要求旧新版式逐格一致，不得夹带版式变更。
    """
    for source in (sheet, spec):
        value = source.get("rowHeights") if isinstance(source, dict) else None
        if value is None:
            continue
        if value not in ("autofit", "off"):
            raise ValueError(f'rowHeights 只能是 "autofit" 或 "off"，收到 {value!r}')
        return value == "autofit"
    return spec.get("structure", "abc") == "logic"


def row_heights(sheet, structure="logic"):
    """整页行高纯函数：{行号: 高度}。默认路径与流式路径共用这一个实现，版式才不会漂移。

    口径（照批准参照件）：
      note 行／逻辑行／表头行 —— 各按自身内容算，配角色下限（逻辑 28、表头 40）；
      数据行 —— 整块统一：取块内最长内容的行数乘宽松系数，块内每行同高（参照件就是这么给的）；
                块内最长只有 1 行时不写（参照件对数值页数据行也不设行高）；
      明细页（rowsSource 流式）—— 数据行一律不写：行数据不在内存，且 5 万行写 5 万条行高会显著增大文件。
    公式格不参与：显示值不是公式串（autofit_m01 同口径）。
    """
    if structure != "logic":
        return {}
    widths = [float(width) for width in (sheet.get("columnWidths") or column_widths(sheet))]

    def available(column):                      # column 从 1 起；可用宽＝列宽−1，最小 4（autofit_m01 同式）
        return max(widths[column - 1] - 1, 4) if column - 1 < len(widths) else 4

    heights, row = {}, 1
    note = sheet.get("note")
    if note:
        note_font = (LOGIC_FIND_FONT if sheet.get("finding") else LOGIC_TITLE_FONT).sz or 11.0
        height = role_height("note", wrapped_lines(note, available(1), note_font))
        if height:
            heights[row] = height
    if sheet.get("logic"):
        row += 1
        height = role_height("logic", wrapped_lines(sheet["logic"], available(1), LOGIC_LOGIC_FONT.sz or 11.0))
        if height:
            heights[row] = height
    header_row = row + 1
    header_lines = max((wrapped_lines(header, available(index), LOGIC_HEADER_FONT.sz or 11.0)
                        for index, header in enumerate(sheet["headers"], 1)), default=0)
    height = role_height("header", header_lines)
    if height:
        heights[header_row] = height
    rows = sheet.get("rows")
    if not rows or sheet.get("rowsSource"):
        return heights
    body_size = LOGIC_BODY_FONT.sz or 11.0
    block_lines = 0
    for data_row in rows:
        for column, value in enumerate(data_row, 1):
            if isinstance(value, dict):
                continue                        # 公式格：显示值不是公式串
            block_lines = max(block_lines, wrapped_lines(value, available(column), body_size))
    if block_lines >= 2:
        height = role_height("body", block_lines, slack=True)
        if height:
            for offset in range(len(rows)):
                heights[header_row + 1 + offset] = height
    return heights


def plan_row_heights(spec, sheet, structure):
    """算出该页行高计划（不写盘）：{行号: 高度}，空字典＝本页不启用。

    默认路径与流式路径都必须调这一个函数拿计划——流式（write_only）只能在 append 之前设行高，
    不能像默认路径那样事后扫表，两边各写一套就必然漂移（探针实测：append 之后设的行高全部丢失）。
    abc 三区结构显式开启时直接报错，不静默什么都不做。
    """
    if not row_height_policy(spec, sheet):
        return {}
    if structure != "logic":
        raise ValueError(f"页「{sheet['name']}」rowHeights:autofit 只支持 structure:logic；"
                         f"abc 三区结构的行高属既有版式，不在本次改造里夹带变更")
    return row_heights(sheet, structure)


def write_only_cell(ws, value, font, fill=None):
    """write_only 版 write_cell：同一套取值纪律（原文等号串强制文本，公式只认显式 formula 对象）。"""
    cell = WriteOnlyCell(ws)
    if isinstance(value, dict):
        cell.value = value["formula"]
    else:
        cell.value = value
        if isinstance(value, str):
            cell.data_type = "s"
    cell.font = font
    cell.alignment = WRAP
    if fill is not None:
        cell.fill = fill
    return cell


def stream_sheet(wb, sheet, structure, heights=None):
    """把一页流式写进 write_only 工作簿，返回与默认路径同形的主题映射。

    heights 是 plan_row_heights 算好的行高计划：write_only 模式下行高只能在 append 之前设
    （探针实测 append 之后设的全部丢失），所以计划必须先于写入拿到，不能事后扫表补。
    """
    name, kind = sheet["name"], sheet["kind"]
    label = f"页「{name}」"
    ws = wb.create_sheet(name)
    widths = column_widths(sheet)
    for index, width in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(index)].width = width
    if structure != "logic":
        ws.freeze_panes = "A3"
    mapping = {"name": name, "kind": kind, "formulas": {}, "columnWidths": widths}
    heights = heights or {}
    if heights:
        mapping["rowHeights"] = {str(number): height for number, height in heights.items()}

    def emit(number, cells):
        """append 前先设本行行高——write_only 模式下顺序反了行高就丢（探针实测）。"""
        height = heights.get(number)
        if height:
            ws.row_dimensions[number].height = height
        ws.append(cells)
    formulas = mapping["formulas"]
    logic = sheet.get("logic")
    finding = bool(sheet.get("finding"))
    note_font = (LOGIC_FIND_FONT if finding else LOGIC_TITLE_FONT) if kind == "logic" else NOTE_FONT
    note_fill = LOGIC_FIND_FILL if (kind == "logic" and finding) else None
    header_font, header_fill = (LOGIC_HEADER_FONT, LOGIC_HEADER_FILL) if kind == "logic" else (HEADER_FONT, HEADER_FILL)
    body_font = LOGIC_BODY_FONT if kind == "logic" else BODY_FONT
    emit(1, [write_only_cell(ws, sheet["note"], note_font, note_fill)])
    header_row = 2
    if kind == "logic" and logic:
        emit(2, [write_only_cell(ws, logic, LOGIC_LOGIC_FONT)])
        mapping["logicRow"] = 2
        header_row = 3
    emit(header_row, [write_only_cell(ws, header, header_font, header_fill) for header in sheet["headers"]])
    rows = sheet["rows"] if sheet.get("rows") is not None else stream_rows_file(sheet["rowsSource"], label)
    written = 0
    for offset, row in enumerate(rows):
        if len(row) != len(sheet["headers"]):
            raise ValueError(f"{label} 第 {offset + 1} 行列数（{len(row)}）与表头（{len(sheet['headers'])}）不符")
        number = header_row + 1 + offset
        cells = []
        for column, value in enumerate(row, 1):
            if isinstance(value, dict):
                formulas[f"{get_column_letter(column)}{number}"] = value["formula"]
                cells.append(write_only_cell(ws, value, LOGIC_FORM_FONT, LOGIC_FORM_FILL))
            else:
                cells.append(write_only_cell(ws, value, body_font))
        emit(number, cells)
        written += 1
    if sheet.get("rowsSource"):
        declared = int(sheet.get("rowCount") or 0)
        if written != declared:
            raise ValueError(f"{label} 明细行数在写入期间变化（声明 {declared} 行、实写 {written} 行）：来源文件不得在构建期被改")
        mapping["rowCount"] = written
        mapping["rowsSource"] = dict(sheet["rowsSource"])
    mapping["table"] = {"headerRow": header_row, "dataStart": header_row + 1,
                        "dataEnd": header_row + written, "headers": sheet["headers"]}
    mapping["note"] = sheet["note"]
    if logic:
        mapping["logic"] = logic
    return mapping


def check_stream_sheet_identity(sheet, index, names):
    """明细页（rowsSource）的身份与容量校验：与 validate_spec_logic 同口径，只是行数据不进内存。"""
    label = f"sheets[{index}]"
    if not isinstance(sheet, dict):
        raise ValueError(f"{label} 须为对象")
    name = text(sheet.get("name"), f"{label} name")
    if len(name) > 31 or re.search(r"[\\/*?:\[\]]", name) or name.startswith("'") or name.endswith("'"):
        raise ValueError(f"{label} 名称非法或超过31字符，不得静默截断")
    if name.casefold() in names:
        raise ValueError(f"{label} 名称重复（不区分大小写）：{name}")
    names.add(name.casefold())
    note = text(sheet.get("note"), f"{label} note")
    headers = sheet.get("headers")
    if not isinstance(headers, list) or not headers or len(headers) > 16384:
        raise ValueError(f"{label} 缺有效 headers")
    for position, header in enumerate(headers):
        text(header, f"{label} headers[{position}]")
    count = int(sheet.get("rowCount") or 0)
    if count <= 0:
        raise ValueError(f"{name} 明细页声明行数为 0，不得生成空明细页")
    if count + 3 > 1048576:
        raise ValueError(f"{name} 超过 Excel 行容量，不得省略全量数据")
    # kind 一律 logic：logic 结构下默认路径（validate_spec_logic）也把所有页归一为 logic 页，
    # 明细页只是「无逻辑行的 logic 页」，两条路径的样式与映射因此逐字相同。
    return {"name": name, "note": note, "kind": "logic", "headers": headers, "logic": None,
            "finding": bool(sheet.get("finding")),
            "rowsSource": sheet["rowsSource"], "rowCount": count}


def validate_spec_stream(spec):
    """流式路径的 spec 校验：物化页复用 validate_spec_logic（口径不分叉），明细页走轻量身份校验。"""
    if not isinstance(spec, dict) or not isinstance(spec.get("out"), str) or not spec["out"]:
        raise ValueError("spec 缺有效 out")
    if spec.get("structure", "abc") != "logic":
        raise ValueError("流式写只支持 structure:logic（abc 三区结构请用默认路径）")
    sheets = spec.get("sheets")
    if not isinstance(sheets, list) or not sheets:
        raise ValueError("spec sheets 为空")
    names, normalized = set(), []
    for index, sheet in enumerate(sheets):
        if isinstance(sheet, dict) and sheet.get("rowsSource"):
            normalized.append(check_stream_sheet_identity(sheet, index, names))
        else:
            normalized.append(validate_spec_logic([sheet])[0])
            if normalized[-1]["name"].casefold() in names:
                raise ValueError(f"sheets[{index}] 名称重复（不区分大小写）：{normalized[-1]['name']}")
            names.add(normalized[-1]["name"].casefold())
    return normalized


def cell_coordinate(cell):
    coordinate = getattr(cell, "coordinate", None)
    return coordinate or f"{get_column_letter(cell.column)}{cell.row}"


def sheet_xml_meta(path, with_row_heights=False):
    """从 zip 直接读每页的列宽、冻结窗格与行高（read_only 工作表都不暴露），iterparse 常量内存。

    with_row_heights=True 时才读进 sheetData（行高在 <row> 属性上），只取属性并逐节点 clear，
    5 万行仍是常量内存；不需要行高时在 sheetData 前就停，省一次全表扫描。
    注意：这里的行高来自构建时写进主题映射的声明值，比的是「写盘有没有丢」，
    不是重新独立推导——与列宽同一口径。
    """
    main_ns = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    rel_ns = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
    result = {}
    with zipfile.ZipFile(path) as archive:
        workbook = ElementTree.fromstring(archive.read("xl/workbook.xml"))
        relations = ElementTree.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        targets = {relation.attrib["Id"]: relation.attrib["Target"] for relation in relations}
        for element in workbook.find(main_ns + "sheets"):
            target = targets[element.attrib[rel_ns + "id"]].lstrip("/")
            if not target.startswith("xl/"):
                target = "xl/" + target
            meta = {"widths": {}, "freeze": None, "heights": {}}
            with archive.open(target) as handle:
                for _, node in ElementTree.iterparse(handle, events=("end",)):
                    if node.tag == main_ns + "col":
                        for column in range(int(node.attrib.get("min", 1)), int(node.attrib.get("max", 1)) + 1):
                            meta["widths"][get_column_letter(column)] = float(node.attrib["width"])
                    elif node.tag == main_ns + "pane":
                        meta["freeze"] = node.attrib.get("topLeftCell") if node.attrib.get("state") == "frozen" else None
                    elif with_row_heights and node.tag == main_ns + "row":
                        # 行高在 sheetData 内部，只取属性并立即 clear，5 万行仍是常量内存
                        height = node.attrib.get("ht")
                        if height and node.attrib.get("customHeight") == "1":
                            meta["heights"][int(node.attrib["r"])] = float(height)
                    elif node.tag == main_ns + "sheetData" and not with_row_heights:
                        break  # 列宽与视图都在 sheetData 之前，不核行高时读到数据即可停
                    node.clear()
            result[element.attrib["name"]] = meta
    return result


def expected_from_layout(layout, root=None):
    """从工作簿映射重建复验期望页：明细页优先回到原始 JSONL 重核（不是拿映射自证）。

    来源文件不可得、或该页当初就是物化页时，退化为结构核对（表头／公式／行数／列宽／映射外数据），
    并把这类页名列进 structural，由调用方如实报出——不假装逐格核过。
    """
    sheets, structural = [], []
    for item in layout["sheets"]:
        table = item.get("table") or {}
        expected = {"name": item["name"], "kind": item.get("kind", "detail"), "note": item.get("note"),
                    "logic": item.get("logic"), "headers": table.get("headers") or []}
        source = item.get("rowsSource")
        resolved = None
        if source:
            candidate = Path(source.get("path") or "")
            if not candidate.is_absolute() and root:
                candidate = Path(root) / candidate
            if candidate.exists():
                resolved = candidate
        if resolved is not None:
            expected["rowsSource"] = {"path": str(resolved), "table": source.get("table"), "fields": source.get("fields")}
            expected["rowCount"] = int(item.get("rowCount") or 0)
        else:
            expected["rowCount"] = int(item.get("rowCount") or
                                       max(0, (table.get("dataEnd") or 0) - (table.get("dataStart") or 1) + 1))
            structural.append(item["name"])
        sheets.append(expected)
    return sheets, structural


def validate_workbook_stream(path, sheets=None, structure=None):
    """流式底稿复验（read_only，常量内存）：结构、表头、行位、逐格值与类型、公式、映射外数据、错误值、列宽与冻结。

    sheets 给全量期望页时逐格核值（构建期口径）；不给时按工作簿映射重建期望（--validate 口径），
    明细页回到原始 JSONL 重核，物化页只核结构并在 structuralOnlyPages 里如实列出。
    """
    workbook = load_workbook(path, read_only=True)
    try:
        if LAYOUT_PROPERTY not in workbook.custom_doc_props.names:
            raise ValueError("缺工作簿主题分组与数据范围映射")
        layout = json.loads(workbook.custom_doc_props[LAYOUT_PROPERTY].value)
        if not isinstance(layout, dict) or layout.get("schemaVersion") != 1 or not isinstance(layout.get("sheets"), list):
            raise ValueError("工作簿主题映射损坏")
        declared = layout.get("structure", "abc")
        if structure is not None and declared != structure:
            raise ValueError(f"工作簿结构声明（{declared}）与输入（{structure}）不符")
        if [item["name"] for item in layout["sheets"]] != workbook.sheetnames:
            raise ValueError("主题映射与实际 sheet 名称或顺序不符")
        structural = []
        if sheets is None:
            sheets, structural = expected_from_layout(layout, root=Path(path).parent)
        if len(layout["sheets"]) != len(sheets):
            raise ValueError(f"工作簿页数（{len(layout['sheets'])}）与输入（{len(sheets)}）不符")
        meta = sheet_xml_meta(path, with_row_heights=True)
        total_rows = 0
        for ws, expected, mapping in zip(workbook.worksheets, sheets, layout["sheets"]):
            ws.reset_dimensions()  # OOXML 声明的维度可能过小，按实际单元格迭代
            total_rows += validate_stream_sheet(ws, expected, mapping,
                                                meta.get(expected["name"], {"widths": {}, "freeze": None, "heights": {}}), declared)
        result = {"ok": True, "out": str(path), "sheets": len(sheets), "rows": total_rows,
                  "stream": True, "note": STREAM_MODE_NOTE}
        if structural:
            result["structuralOnlyPages"] = structural
            result["note"] += f"；{len(structural)} 页无外部来源可比对，仅核结构／表头／公式／行数／列宽"
        return result
    finally:
        workbook.close()


def validate_stream_sheet(ws, expected, mapping, meta, structure):
    name, kind = expected["name"], expected["kind"]
    headers = expected["headers"]
    table = mapping.get("table")
    if not isinstance(table, dict):
        raise ValueError(f"{name} 主题映射缺表格范围")
    header_row, data_start, data_end = table["headerRow"], table["dataStart"], table["dataEnd"]
    if not all(type(value) is int and value > 0 for value in (header_row, data_start, data_end)) or data_start != header_row + 1 or data_end < data_start - 1:
        raise ValueError(f"{name} 数据范围非法")
    if table.get("headers") != headers:
        raise ValueError(f"{name} 映射表头与输入不符")
    declared_widths = mapping.get("columnWidths")
    if declared_widths and meta["widths"]:
        actual = [meta["widths"].get(get_column_letter(index)) for index in range(1, len(headers) + 1)]
        if actual != [float(width) for width in declared_widths][:len(headers)]:
            raise ValueError(f"{name} 实际列宽与写入声明不符（流式路径列宽须在追加数据前设定）")
    declared_heights = mapping.get("rowHeights")
    if declared_heights is not None:
        # 与列宽同一口径：拿写入时声明的行高逐行核实际 XML，缺行/多行/值不符都算不符
        actual_heights = meta.get("heights") or {}
        if actual_heights != {int(number): float(height) for number, height in declared_heights.items()}:
            missing = sorted(set(declared_heights) - {str(n) for n in actual_heights})
            extra = sorted(set(actual_heights) - {int(n) for n in declared_heights})
            raise ValueError(f"{name} 实际行高与写入声明不符（write_only 下行高须在 append 之前设定，"
                             f"顺序错就静默丢失）；声明 {len(declared_heights)} 行、实读 {len(actual_heights)} 行"
                             + (f"；缺行 {missing[:5]}" if missing else "")
                             + (f"；多出行 {extra[:5]}" if extra else ""))
    if structure != "logic" and meta["freeze"] != "A3":
        raise ValueError(f"{name} 缺冻结窗格 A3")
    logic_row = mapping.get("logicRow")
    if expected.get("logic") is not None and bool(logic_row) != bool(kind == "logic" and expected.get("logic")):
        raise ValueError(f"{name} 逻辑行声明与实际不符")
    have_source = expected.get("rows") is not None or bool(expected.get("rowsSource"))
    if have_source:
        iterator = (iter(expected["rows"]) if expected.get("rows") is not None
                    else stream_rows_file(expected["rowsSource"], f"页「{name}」"))
        pending = next(iterator, None)
    else:
        iterator, pending = iter(()), None
    formulas, seen, allowed_columns = {}, 0, len(headers)
    for row in ws.iter_rows():
        if not row:
            continue
        index = row[0].row
        # read_only 会把每行补齐到全表最大列（EmptyCell），故一律只核前 allowed_columns 格、其余必须为空
        if index == 1:
            if row[0].data_type != "s" or (expected.get("note") is not None and row[0].value != expected["note"]):
                raise ValueError(f"{name} 首行说明与输入不符")
            if any(cell.value is not None for cell in row[1:]):
                raise ValueError(f"{name} 首行说明之外含数据")
            continue
        if logic_row and index == logic_row:
            if row[0].data_type != "s" or (expected.get("logic") is not None and row[0].value != expected["logic"]):
                raise ValueError(f"{name} 逻辑行与输入不符")
            if any(cell.value is not None for cell in row[1:]):
                raise ValueError(f"{name} 逻辑行之外含数据")
            continue
        if index == header_row:
            head = row[:allowed_columns]
            if len(head) != allowed_columns or [cell.value for cell in head] != headers or any(cell.data_type != "s" for cell in head):
                raise ValueError(f"{name} 实际表头不符")
            if any(cell.value is not None for cell in row[allowed_columns:]):
                raise ValueError(f"{name} 表头行含表头外数据")
            continue
        if data_start <= index <= data_end:
            body = row[:allowed_columns]
            if len(body) != allowed_columns or any(cell.value is not None for cell in row[allowed_columns:]):
                raise ValueError(f"{name} 第 {index} 行实际列数与表头（{allowed_columns}）不符")
            if have_source:
                if pending is None:
                    raise ValueError(f"{name} 实际数据行数超过声明（第 {index} 行无对应输入）")
                for cell, value in zip(body, pending):
                    coordinate = cell_coordinate(cell)
                    if isinstance(value, dict):
                        if cell.data_type != "f" or cell.value != value["formula"]:
                            raise ValueError(f"{name}!{coordinate} 与显式 formula 声明不符")
                    else:
                        wanted = None if value == "" else value
                        wanted_kind = "b" if isinstance(value, bool) else "inlineStr" if value == "" else "s" if isinstance(value, str) else "n"
                        if cell.value != wanted or cell.data_type != wanted_kind:
                            raise ValueError(f"{name}!{coordinate} 与原始值输入不符")
            for cell in body:
                if cell.data_type == "e":
                    raise ValueError(f"{name} 含 Excel 错误：{cell_coordinate(cell)} {cell.value}")
                if cell.data_type == "f":
                    formulas[cell_coordinate(cell)] = cell.value
            seen += 1
            if have_source:
                pending = next(iterator, None)
            continue
        if any(cell.value is not None for cell in row):
            raise ValueError(f"{name} 含映射外数据：第 {index} 行")
    if have_source and pending is not None:
        raise ValueError(f"{name} 实际数据行数少于声明（缺 {sum(1 for _ in iterator) + 1} 行以上）")
    if seen != data_end - data_start + 1:
        raise ValueError(f"{name} 实际数据行数（{seen}）与映射（{data_end - data_start + 1}）不符")
    if have_source:
        declared_rows = len(expected["rows"]) if expected.get("rows") is not None else int(expected.get("rowCount") or seen)
        if seen != declared_rows:
            raise ValueError(f"{name} 实际数据行数（{seen}）与输入声明（{declared_rows}）不符")
    if formulas != mapping.get("formulas"):
        raise ValueError(f"{name} 实际公式与显式 formula 声明不符")
    return seen


def build_stream(spec, expansion):
    """write_only 流式构建：行数据不全量进内存，写盘后按 read_only 常量内存复验再原子发布。"""
    sheets = validate_spec_stream(spec)
    structure = spec.get("structure", "abc")
    workbook = Workbook(write_only=True)
    layout = {"schemaVersion": 1, "structure": structure, "sheets": []}
    for sheet in sheets:
        layout["sheets"].append(stream_sheet(workbook, sheet, structure,
                                             plan_row_heights(spec, sheet, structure)))
    workbook.custom_doc_props.append(StringProperty(name=LAYOUT_PROPERTY, value=json.dumps(layout, ensure_ascii=False)))
    out = Path(spec["out"])
    out.parent.mkdir(parents=True, exist_ok=True)
    handle, staging = tempfile.mkstemp(prefix=".workpaper-", suffix=".xlsx", dir=out.parent)
    os.close(handle)
    try:
        workbook.save(staging)
        result = validate_workbook_stream(staging, sheets, structure)
        os.replace(staging, out)
        return _report({**result, "out": str(out)}, expansion)
    finally:
        workbook.close()
        if Path(staging).exists():
            Path(staging).unlink()


def resolve_stream(spec, requested=None):
    """流式判定（页展开之前就能定）：显式标志优先，其次看明细页是否声明直读 JSONL。

    「总行数超阈值自动流式」要等 expand_spec 算出行数才判，见 build()。
    页级 stream:false 是逃生阀：明细页就地物化、走默认路径（内存换逐格复验精度）。
    """
    if requested is not None:
        return bool(requested)
    if isinstance(spec.get("stream"), bool):
        return spec["stream"]
    pages = [page for page in (spec.get("sheets") or []) if isinstance(page, dict)]
    if any(page.get("stream") is True for page in pages):
        return True
    if any(page.get("stream") is False for page in pages):
        return False
    return any(page.get("rowsFile") for page in pages)


def validate_any(path):
    """--validate 自动选口径：logic 结构走常量内存流式复验，abc 三区结构走既有逐格复验。"""
    workbook = load_workbook(path, read_only=True)
    try:
        if LAYOUT_PROPERTY in workbook.custom_doc_props.names:
            layout = json.loads(workbook.custom_doc_props[LAYOUT_PROPERTY].value)
            if isinstance(layout, dict) and layout.get("structure") == "logic":
                return validate_workbook_stream(path)
    finally:
        workbook.close()
    return validate_workbook(path)


def take_option(flag, rest):
    """取出 --flag 的值并从参数表删掉；缺值即报错，不静默用默认。"""
    if flag not in rest:
        return None, rest
    position = rest.index(flag)
    if position + 1 >= len(rest):
        raise ValueError(f"{flag} 缺参数值")
    return rest[position + 1], rest[:position] + rest[position + 2:]


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    usage = ("用法：xlsx_workpaper.py <spec.json | 页目录 | -> [--out 输出.xlsx] [--root 目录] [--stream|--classic] [--parallel N|off|auto]\n"
             "      xlsx_workpaper.py --validate <底稿.xlsx>\n"
             "      xlsx_workpaper.py --templates\n"
             "      xlsx_workpaper.py --status <页目录>")
    argv = sys.argv[1:]
    try:
        if not argv:
            raise ValueError(usage)
        if argv[0] == "--templates":
            print(json.dumps(template_catalog(), ensure_ascii=False, indent=2))
            return
        if argv[0] == "--status":
            if len(argv) != 2:
                raise ValueError(usage)
            directory = Path(argv[1])
            print(json.dumps(pages_status(directory), ensure_ascii=False, indent=2))
            return
        if argv[0] == "--validate":
            paths = [item for item in argv[1:] if not item.startswith("--")]
            if len(paths) != 1:
                raise ValueError(usage)
            print(json.dumps(validate_any(paths[0]), ensure_ascii=False))
            return
        rest = list(argv)
        stream = None
        if "--stream" in rest:
            stream, rest = True, [item for item in rest if item != "--stream"]
        if "--classic" in rest:
            stream, rest = False, [item for item in rest if item != "--classic"]
        out, rest = take_option("--out", rest)
        root, rest = take_option("--root", rest)
        parallel, rest = take_option("--parallel", rest)
        if parallel is not None:
            parallel = parallel if parallel in ("off", "auto") else int(parallel)
        if len(rest) != 1:
            raise ValueError(usage)
        directory, report, info = None, None, None
        if rest[0] != "-" and Path(rest[0]).is_dir():
            directory = Path(rest[0])
            root = root or str(directory)     # rowsFile 相对路径按页目录解析，不按调用方 CWD
            spec, report, info = load_pages_dir(directory, root=root)
        elif rest[0] == "-":
            spec = json.loads(sys.stdin.read(), parse_float=Decimal, parse_constant=Decimal)
        else:
            spec = json.loads(Path(rest[0]).read_text(encoding="utf-8"), parse_float=Decimal, parse_constant=Decimal)
        if out and isinstance(spec, dict):
            spec["out"] = out
        result = build(spec, root=Path(root) if root else None, stream=stream, parallel=parallel)
        if directory is not None:
            write_pages_state(directory, spec, report, result, info)
        print(json.dumps(result, ensure_ascii=False))
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    main()
