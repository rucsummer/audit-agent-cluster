# -*- coding: utf-8 -*-
"""Mechanically export a validated issue snapshot; never perform an audit.

Pure builders do not validate or read evidence. The publication API delegates
snapshot validation exclusively to issue_store.validate_snapshot.
"""
import argparse
from contextlib import redirect_stdout
from copy import deepcopy
from datetime import datetime
from decimal import Decimal
import hashlib
import importlib
import io
import json
from pathlib import Path, PurePosixPath
import re
import sys
import tempfile
import time
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED


DRAFT_NOTICE = "内部核查稿，非正式审计报告"
FEEDBACK_NOTICE = "反馈录入的空白单元格待填写；编辑反馈不会直接审批，也不会改变问题状态，须另行登记并复核。"
STATUS = {"pending": "待核疑点", "preliminary": "初步成立待定性", "confirmed": "已确认",
          "excluded": "已排除", "fieldwork": "待现场核查"}
EVIDENCE_STATUS = {"unverified": "尚未核实", "verified": "证据已核实", "insufficient": "证据不足", "conflicting": "证据相互冲突"}
TASK_STATUS = {"completed": "本项核查程序完成", "partial": "本项核查部分完成", "failed": "本项核查未完成"}
PRIORITY = {"high": "高", "medium": "中", "low": "低"}
KINDS = {
    "transaction": "交易金额", "difference": "差异金额", "loss": "损失金额",
    "estimate": "估计金额", "exposure": "风险敞口", "balance": "余额",
    "contract": "合同金额", "period_movement": "本期发生额",
}
VERDICTS = {"pass": "复核通过", "fail": "复核未通过", "blocked": "复核受阻"}
CHANGE_LABELS = {
    "added": "新增登记", "created": "新增登记", "updated": "更新登记",
    "confirmed": "人工确认", "excluded": "排除疑点", "preliminary": "初步成立待定性",
    "pending": "转为待核", "evidence_added": "补充证据", "feedback_added": "登记反馈",
    "reviewed": "更新复核", "approved": "更新审批",
}


def _fingerprint(snapshot):
    # Include even non-displayed fields: a different snapshot must not replace
    # an earlier export. History is hashed, never rendered as current evidence.
    raw = json.dumps(snapshot, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _format_amount(value):
    if value is None:
        return "待核实"
    number = Decimal(value)
    formatted = format(number, ",.2f")
    if not number.is_finite() or Decimal(formatted.replace(",", "")) != number:
        raise ValueError("金额不能无损显示为两位小数；请先核实快照金额精度")
    return ("+" if value.startswith("+") else "") + formatted


def _sorted(issues):
    return sorted(issues, key=lambda item: (item["category"], {"high": 0, "medium": 1, "low": 2}[item["priority"]], item["id"]))


def _current(issue, key):
    record = issue[key]
    return record if record and record["issueRevision"] == issue["revision"] else None


def _evidence_text(evidence):
    path = evidence["path"].replace("\\", "/")
    return f"{PurePosixPath(path).name}（{evidence['location']}；{evidence['label']}；证据编号：{evidence['id']}；项目相对路径：{path}）"


_TECH_SEGMENTS = {"extracted", "analysis", "verification", "project_profile", "issue-drafts",
                  "l1_text", "l2_struct", "evidence", "_work", "阅读版", "分页", "整卷",
                  "数字原生", "逐页"}


def _evidence_doc_name(path):
    """人读件证据定位用中文名（人读件写作规范 §3.1：仓库路径不进人读件）。

    去掉目录里的机器段与全部文件扩展名，保留最近两级中文业务段，
    例如 extracted/结算单/分页/l1_text/23年_试点项目6月/p0002.pdf.md → 结算单／23年_试点项目6月／p0002。
    完整路径只保留在机读版（问题核查表.xlsx 来源列、问题记录.json）。
    """
    posix = PurePosixPath(str(path).replace(chr(92), "/"))
    parts = posix.parts or (str(path),)
    stem = parts[-1]
    while PurePosixPath(stem).suffix:
        stem = PurePosixPath(stem).stem
    kept = [seg for seg in parts[:-1]
            if seg not in _TECH_SEGMENTS and not re.fullmatch(r"[A-Za-z0-9_.\-]+", seg)]
    return "／".join(kept[-2:] + [stem])


def _evidence_display(evidence):
    # 人读版证据定位：中文名 + 位置，不带仓库路径、不带超链接（双版原则：路径在机读版）。
    return (f"{evidence['label']}——《{_evidence_doc_name(evidence['path'])}》，"
            f"位置：{evidence['location']}。")


def _refs(issue, identifiers):
    by_id = {entry["id"]: entry for entry in issue["evidence"]}
    return "\n".join(_evidence_text(by_id[identifier]) for identifier in identifiers) or "未登记证据引用"


def _amount_state(issue, amount):
    if amount["value"] is None:
        return "待核实"
    state = EVIDENCE_STATUS[issue["evidenceStatus"]]
    if issue["evidenceStatus"] == "verified":
        review = _current(issue, "review")
        covered = bool(amount["evidenceIds"]) and review is not None and set(amount["evidenceIds"]).issubset(set(review["evidenceIds"]))
        if not covered:
            state += "（非本金额确认）"
    return state


def _review_text(issue):
    review = _current(issue, "review")
    if not review:
        return "本版尚无适用的复核记录。"
    return f"{VERDICTS[review['verdict']]}（问题版本：{review['issueRevision']}）。{review['note']}\n{_refs(issue, review['evidenceIds'])}"


def _approval_text(issue):
    approval = _current(issue, "approval")
    if not approval:
        return "本版尚无适用的人工审批记录。"
    state = {"approved": "审批通过", "rejected": "审批未通过", "pending": "待审批"}.get(approval["status"], approval["status"])
    return (f"{state}；门禁：{approval['gate']}；问题版本：{approval['issueRevision']}；"
            f"材料版本：{approval['materialsVersion']}；审批人：{approval['actor']}。\n"
            f"{approval['text']}\n审批来源：{approval['sourceRef']}")


def _feedback_text(issue):
    return "\n\n".join(
        f"{entry['date']}；{entry['author']}\n{entry['text']}\n{_refs(issue, entry['evidenceIds'])}"
        for entry in issue["feedback"]
    ) or "本版尚无已登记反馈。"


def _run_text(snapshot):
    stage = snapshot["stage"]
    text = {
        "completed": f"{stage}阶段的本轮核查程序已完成。程序完成不等于问题确认；问题结论以逐条状态及本版人工审批记录为准。",
        "partial": f"本轮核查仅部分完成，停留在{stage}阶段。未完成事项及下一步见第三部分；不能形成正式结论。程序完成不等于问题确认。",
        "failed": f"本轮核查未完成，停留在{stage}阶段，不能形成正式结论。具体中断事项、限制及补办工作见第三部分；不得据此声称无问题。程序完成不等于问题确认。",
    }[snapshot["runStatus"]]
    if "progress" in snapshot:
        progress = snapshot["progress"]
        text += f"\n本轮进展：{progress['completed']}\n当前阻碍：{progress['blocker']}\n下一步：{progress['nextAction']}"
    return text


def _metadata(snapshot):
    project = snapshot["project"]
    return {
        "title_lines": [project["name"], "本轮审计小结"],
        "subtitle": f"期间：{project['period']}；阶段：{snapshot['stage']}；版本：{snapshot['revision']}",
        "notices": [DRAFT_NOTICE], "preamble": _run_text(snapshot),
    }


def _issue_blocks(issue, brief=False):
    blocks = [
        {"type": "note", "text": f"状态：{STATUS[issue['status']]}；证据状态：{EVIDENCE_STATUS[issue['evidenceStatus']]}"},
        {"type": "note", "text": f"对象：{issue['subject']}；期间：{issue['period']}"},
    ]
    # Preserve both sentences verbatim; a paragraph boundary is not rewriting.
    facts = issue["observed"] + "\n" + issue["expected"]
    if brief:
        # Fewer paragraphs for excluded matters, but retain the complete reason.
        blocks.append({"type": "para", "text": facts + ("\n" + issue["cause"] if issue["cause"] else "")})
    else:
        blocks.append({"type": "para", "text": facts})
        if issue["cause"]:
            blocks.append({"type": "para", "lead": "原因：", "text": issue["cause"]})
    blocks.extend([
        {"type": "para", "lead": "影响：", "text": issue["impact"]},
        {"type": "note", "text": "结论限制：" + issue["limitation"]},
    ])
    for amount in issue["amounts"]:
        value = _format_amount(amount["value"]) + (" 元" if amount["value"] is not None else "")
        blocks.append({"type": "para", "text": f"{amount['label']}（{KINDS[amount['kind']]}）：{value}"})
    blocks.append({"type": "para", "lead": "下一步：", "text": issue["nextAction"] + "\n负责人：" + issue["owner"]})
    review = _current(issue, "review")
    if review and review["verdict"] != "pass":
        blocks.append({"type": "note", "text": VERDICTS[review["verdict"]] + "：" + review["note"]})
    if issue["taskStatus"] != "completed":
        blocks.append({"type": "note", "text": TASK_STATUS[issue["taskStatus"]]})
    for evidence in issue["evidence"]:
        blocks.append({"type": "note", "text": "证据定位：" + _evidence_display(evidence)})
    if issue["feedback"]:
        latest = issue["feedback"][-1]
        blocks.append({"type": "note", "text": f"最新反馈（{latest['date']}，{latest['author']}）：{latest['text']}"})
    return blocks


def _group_sections(issues, brief=False):
    sections = []
    category = None
    for issue in _sorted(issues):
        if issue["category"] != category:
            category = issue["category"]
            sections.append({"title": category, "level": 3, "blocks": []})
        sections.append({"title": issue["title"], "level": 4, "blocks": _issue_blocks(issue, brief)})
    return sections


def _needs_handling(issue):
    review = _current(issue, "review")
    return (issue["status"] in {"pending", "preliminary"}
            or issue["taskStatus"] != "completed"
            or issue["evidenceStatus"] != "verified"
            or bool(review and review["verdict"] != "pass"))


def build_docx_spec(snapshot):
    """Return report_docx's paragraph spec without IO, validation or rewriting."""
    issues = snapshot["issues"]
    findings = {"no": "一", "title": "主要发现", "sections": []}
    if not issues:
        findings["intro"] = "尚无已登记问题，不等于已确认无异常。"
    for status, title in [("confirmed", "确认问题"), ("preliminary", "初步成立待定性")]:
        selected = [item for item in issues if item["status"] == status]
        findings["sections"].append({
            "title": title, "level": 2,
            "blocks": [] if selected else [{"type": "note", "text": f"本轮尚无登记为“{title}”的事项。"}],
        })
        findings["sections"].extend(_group_sections(selected))
    titles = {item["id"]: item["title"] for item in issues}
    changes = []
    for item in snapshot["changes"]:
        label = CHANGE_LABELS.get(item["change"], item["change"])
        title = titles.get(item["issueId"])
        # 人读版正文用业务名称，内部编号退附录索引（人读件写作规范 §3.1/§3.3）。
        changes.append({"type": "para", "text": f"{'《' + title + '》' if title else ''}{label}：{item['detail']}"})
    changes = changes or [{"type": "note", "text": "本轮尚无已登记变化。"}]
    handling = [item for item in issues if item["status"] == "pending"]
    followups = [item for item in issues if item["status"] not in {"pending", "excluded"} and _needs_handling(item)]
    handling_chapter = {"no": "三", "title": "待核疑点和需人工处理", "sections": _group_sections(handling)}
    if not handling and not followups:
        handling_chapter["blocks"] = [{"type": "note", "text": "当前快照未登记需人工处理的问题条目；这不代表已确认无异常。"}]
    for item in _sorted(followups):
        handling_chapter.setdefault("blocks", []).append({"type": "para", "lead": "需处理：", "text": f"《{item['title']}》\n{item['nextAction']}\n负责人：{item['owner']}"})
    if snapshot["runStatus"] != "completed":
        handling_chapter["intro"] = (
            f"核查停留在{snapshot['stage']}阶段，尚不能形成正式结论。请按下列事项的限制和下一步继续核查。"
            if handling or "progress" in snapshot else
            f"核查停留在{snapshot['stage']}阶段。快照未登记具体中断位置、下一步或负责人；需人工补充后继续核查，不能形成正式结论。"
        )
    if "progress" in snapshot:
        progress = snapshot["progress"]
        handling_chapter.setdefault("blocks", []).extend([
            {"type": "para", "lead": "本轮进展：", "text": progress["completed"]},
            {"type": "para", "lead": "当前阻碍：", "text": progress["blocker"]},
            {"type": "para", "lead": "下一步：", "text": progress["nextAction"]},
        ])
    excluded = [item for item in issues if item["status"] == "excluded"]
    excluded_chapter = {"no": "四", "title": "已排除", "sections": _group_sections(excluded, brief=True)}
    if not excluded:
        excluded_chapter["blocks"] = [{"type": "note", "text": "本轮尚无已登记的排除事项。"}]
    # 附录＝内部编号唯一合法位置（人读件写作规范 §3.1；机扫器对附录区内部编号降级）。
    appendix = {"no": "附录", "title": "编号与证据索引", "blocks": [
        {"type": "note", "text": "本附录是内部编号与证据的对照索引，供与《问题核查表》和机读档案核对使用；正文一律使用业务名称，不使用内部编号。"},
    ]}
    for item in _sorted(issues):
        appendix["blocks"].append({"type": "para", "text": (
            f"《{item['title']}》——编号：{item['id']}；状态：{STATUS[item['status']]}；类别：{item['category']}")})
    evidence_index = {}
    for item in _sorted(issues):
        for evidence in item["evidence"]:
            evidence_index.setdefault(evidence["id"], evidence)
    for eid, evidence in evidence_index.items():
        appendix["blocks"].append({"type": "para", "text": (
            f"证据 {eid}——《{_evidence_doc_name(evidence['path'])}》，位置：{evidence['location']}；"
            "完整路径见《问题核查表》来源列。")})
    return {
        "meta": _metadata(snapshot),
        "chapters": [findings, {"no": "二", "title": "本轮变化", "blocks": changes},
                     handling_chapter, excluded_chapter, appendix],
        "attachments": [],
    }


def _md_text(text):
    # These are literal snapshot strings, not trusted Markdown instructions.
    escaped = str(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    escaped = re.sub(r"([\\`*_\[\]])", r"\\\1", escaped)
    escaped = re.sub(r"(?m)^([ \t]{0,3})([#>+!-])", r"\1\\\2", escaped)
    return re.sub(r"(?m)^([ \t]{0,3}\d+)\.(?=\s)", r"\1\\.", escaped)


def build_summary(snapshot, project_root=".", output_dir="."):
    """Return Markdown using the same paragraph spec, without reading files.

    人读件写作规范 v1（renderer v2）：正文不带仓库路径与超链接、不带内部编号；
    证据定位用中文名，编号与证据对照统一放附录；机器指纹只存机读版（问题记录.json、
    问题核查表.xlsx 属性），不再以 HTML 注释写进人读小结。project_root/output_dir
    保留签名兼容旧调用方，本函数不做路径计算。
    """
    spec = build_docx_spec(snapshot)
    meta = spec["meta"]
    lines = ["# " + " / ".join(_md_text(title) for title in meta["title_lines"]), "",
             "**" + DRAFT_NOTICE + "**", "", _md_text(meta["subtitle"]), "", _md_text(meta["preamble"]), ""]

    def blocks(items):
        for block in items:
            text = _md_text(block.get("lead", "") + block["text"])
            if block["type"] == "note":
                lines.append("> " + text.replace("\n", "\n> "))
            else:
                lines.append(text.replace("\n", "\n\n"))
            lines.append("")

    for chapter in spec["chapters"]:
        lines.extend(["## " + _md_text(chapter["no"] + "、" + chapter["title"]), ""])
        if chapter.get("intro"):
            lines.extend([_md_text(chapter["intro"]), ""])
        for section in chapter.get("sections", []):
            lines.extend(["#" * (section["level"] + 1) + " " + _md_text(section["title"]), ""])
            blocks(section["blocks"])
        blocks(chapter.get("blocks", []))
    return "\n".join(lines)


def _build_workbook(snapshot):
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    workbook = Workbook()
    workbook.remove(workbook.active)
    workbook.properties.creator = ""
    workbook.properties.created = datetime(2000, 1, 1)
    workbook.properties.modified = datetime(2000, 1, 1)
    workbook.properties.description = DRAFT_NOTICE
    workbook.properties.identifier = _fingerprint(snapshot)
    meta = _metadata(snapshot)
    overview_notice = "\n".join([DRAFT_NOTICE, snapshot["project"]["name"], meta["subtitle"], meta["preamble"], FEEDBACK_NOTICE])
    if not snapshot["issues"]:
        overview_notice += "\n尚无已登记问题，不等于已确认无异常。"

    def cell(sheet, row, column, value, heading=False, shade=False):
        # Check BEFORE assigning: openpyxl silently slices strings at 32767.
        if isinstance(value, str) and len(value.encode("utf-16-le")) // 2 > 32767:
            raise ValueError(f"{sheet.title}!{get_column_letter(column)}{row}: 单元格超过32767字符，拒绝截断")
        result = sheet.cell(row, column)
        result.value = value
        if isinstance(value, str):
            result.data_type = "s"  # includes =, +, -, @ and Excel error literals
            result.number_format = "@"
        result.font = Font(name="宋体", size=11, bold=heading, color="243746")
        result.alignment = Alignment(vertical="top", wrap_text=True)
        if heading or shade:
            result.fill = PatternFill("solid", fgColor="DCEAF3" if heading else "F1F6FA")
        return result

    def row(sheet, values, heading=False, shade=False):
        import math
        import unicodedata
        index = sheet.max_row + 1
        lines = 1
        for column, value in enumerate(values, 1):
            cell(sheet, index, column, value, heading, shade)
            width = max(4, sheet.column_dimensions[get_column_letter(column)].width - 2)
            wrapped = sum(max(1, math.ceil(sum(2 if unicodedata.east_asian_width(ch) in 'WF' else 1 for ch in line) / width)) for line in str(value or '').split('\n'))
            lines = max(lines, wrapped)
        sheet.row_dimensions[index].height = min(409, max(30, lines * 16 + 6))
        return index

    def sheet(name, headers, widths, notice):
        result = workbook.create_sheet(name)
        cell(result, 1, 1, notice, heading=True)
        result.merge_cells(start_row=1, start_column=1, end_row=1, end_column=len(headers))
        result.row_dimensions[1].height = 112 if name == "问题总览" else 65
        for column, (header, width) in enumerate(zip(headers, widths), 1):
            cell(result, 2, column, header, heading=True)
            result.column_dimensions[get_column_letter(column)].width = width
        result.freeze_panes = "B3"
        result.sheet_view.showGridLines = False
        result.print_title_rows = "1:2"
        result.sheet_properties.pageSetUpPr.fitToPage = True
        result.page_setup.orientation = "landscape" if len(headers) > 2 else "portrait"
        result.page_setup.paperSize = result.PAPERSIZE_A4
        result.page_setup.fitToWidth = 1
        result.page_setup.fitToHeight = 0
        return result

    overview = sheet("问题总览", ["编号", "事项/标题", "对象期间", "问题状态", "证据状态", "影响摘要", "下一步"],
                     [15, 35, 28, 20, 20, 48, 48], overview_notice)
    details = sheet("逐条核查", ["核查项目", "登记内容（完整原文）"], [22, 112],
                    DRAFT_NOTICE + "\n" + meta["subtitle"] + "\n" + FEEDBACK_NOTICE)
    amounts = sheet("金额明细", ["问题编号", "指标", "性质", "金额(元)", "证据", "问题级证据状态"], [15, 28, 20, 28, 65, 28],
                    DRAFT_NOTICE + "\n金额按性质逐项列示，不跨性质汇总。金额以文本保留精度和方向，未知金额标为待核实。\n"
                    "问题级证据状态不代表逐金额复核通过；标注“非本金额确认”表示本版复核未覆盖该金额引用的证据。")
    feedback = sheet("反馈录入", ["问题编号", "问题版本", "反馈人", "日期", "原文", "证据路径"], [15, 18, 20, 20, 65, 65], FEEDBACK_NOTICE)
    for index, issue in enumerate(_sorted(snapshot["issues"])):
        shaded = index % 2 == 0
        row(overview, [issue["id"], issue["title"], issue["subject"] + "\n" + issue["period"],
                       STATUS[issue["status"]], EVIDENCE_STATUS[issue["evidenceStatus"]],
                       issue["impact"] + "\n结论限制：" + issue["limitation"],
                       issue["nextAction"] + "\n负责人：" + issue["owner"]], shade=shaded)
        row(details, ["事项", issue["title"]], heading=True)
        for key, value in [
            ("编号", issue["id"]), ("问题版本", issue["revision"]), ("业务类别", issue["category"]),
            ("对象", issue["subject"]), ("期间", issue["period"]), ("问题状态", STATUS[issue["status"]]),
            ("优先级", PRIORITY[issue["priority"]]), ("执行状态", TASK_STATUS[issue["taskStatus"]]),
            ("证据状态", EVIDENCE_STATUS[issue["evidenceStatus"]]),
            ("标准", issue["expected"]), ("事实", issue["observed"]),
            ("原因", issue["cause"] if issue["cause"] is not None else "尚未登记原因，不作推断。"),
            ("影响", issue["impact"]), ("限制", issue["limitation"]),
            ("下一步", issue["nextAction"]), ("负责人", issue["owner"]),
            ("复核", _review_text(issue)), ("人工审批", _approval_text(issue)),
            ("来源", "\n".join(_evidence_text(e) for e in issue["evidence"]) or "未登记证据引用"),
            ("反馈", _feedback_text(issue)),
        ]:
            row(details, [key, value], shade=shaded)
        for amount in issue["amounts"]:
            number = row(amounts, [issue["id"], amount["label"], KINDS[amount["kind"]],
                                   _format_amount(amount["value"]), _refs(issue, amount["evidenceIds"]),
                                   _amount_state(issue, amount)], shade=shaded)
            amounts.cell(number, 4).alignment = Alignment(horizontal="right", vertical="top", wrap_text=True)
        row(feedback, [issue["id"], issue["revision"], None, None, None, None], shade=shaded)
    for table in [overview, amounts, feedback]:
        table.auto_filter.ref = f"A2:{get_column_letter(table.max_column)}{table.max_row}"
    return workbook


def _sibling(name):
    return importlib.import_module(f"{__package__}.{name}" if __package__ else name)


def _render_word(spec, path, report):
    from docx import Document

    # report_docx treats ** as markup and even deletes unpaired **. Protect
    # literal stars at its boundary, then restore them only in this NEW output.
    # Do not patch the shared renderer or mutate the caller's pure spec.
    token = "\ue000ISSUE_RENDER_STAR\ue001"
    serialized = json.dumps(spec, ensure_ascii=False)
    while token in serialized:
        token += "_"
    protected = json.loads(serialized.replace("*", token))
    with redirect_stdout(sys.stderr):
        report.render(protected, path)
    document = Document(path)
    for node in document.element.xpath(".//w:t"):
        if node.text and token in node.text:
            node.text = node.text.replace(token, "*")
    document.core_properties.created = datetime(2000, 1, 1)
    document.core_properties.modified = datetime(2000, 1, 1)
    document.save(path)


def _stable_package(path):
    # ZIP timestamps and openpyxl's save-time modified property otherwise make
    # byte-comparison retries nondeterministic. No document content is changed.
    output = io.BytesIO()
    with ZipFile(path) as source, ZipFile(output, "w", compression=ZIP_DEFLATED) as target:
        for name in sorted(source.namelist()):
            data = source.read(name)
            if name == "docProps/core.xml":
                data = re.sub(
                    rb"(<dcterms:(?:created|modified)\b[^>]*>)[^<]*(</dcterms:(?:created|modified)>)",
                    rb"\g<1>2000-01-01T00:00:00Z\g<2>", data,
                )
            entry = ZipInfo(name, date_time=(2000, 1, 1, 0, 0, 0))
            entry.compress_type = ZIP_DEFLATED
            entry.create_system = 0
            entry.external_attr = 0o600 << 16
            target.writestr(entry, data)
    path.write_bytes(output.getvalue())


def _project_path(path, root):
    candidate = Path(path)
    if not candidate.is_absolute():
        candidate = root / candidate
    resolved = candidate.resolve()
    if not resolved.is_relative_to(root):
        raise ValueError(f"路径超出项目根目录：{candidate}")
    return resolved


def _unchanged_export(existing, staged):
    if not existing.is_dir() or existing.is_symlink() or existing.is_junction():
        return False
    expected = {path.name for path in staged.iterdir()}
    if {path.name for path in existing.iterdir()} != expected:
        return False
    return all((existing / name).is_file() and not (existing / name).is_symlink()
               and (existing / name).read_bytes() == (staged / name).read_bytes()
               for name in expected)


def _publish(stage, output):
    for attempt in range(4):
        if output.exists() or output.is_symlink():
            if _unchanged_export(output, stage):
                return
            raise FileExistsError(f"拒绝覆盖已有导出（内容不同、不完整或已填写反馈）：{output}；请使用新的版本目录")
        try:
            stage.rename(output)
            return
        except PermissionError as error:
            # Windows directory watchers can briefly hold a newly written
            # directory even after all our handles are closed (errors 5/32).
            # No ACL changes, overwrite fallback, or unbounded retries.
            if getattr(error, "winerror", None) not in {5, 32} or attempt == 3:
                raise
            time.sleep(0.05 * (attempt + 1))
        except OSError:
            # A concurrent publisher may have won the atomic rename.
            if output.exists() and _unchanged_export(output, stage):
                return
            raise


def render_snapshot(snapshot, project_root, output_dir, issues_path=None):
    """Validate once, stage all three documents, then publish one directory.

    pendingCount counts status=pending (preliminary is not confirmed either).
    Existing exports, including manually filled feedback, are NEVER rewritten.
    A byte-identical retry returns the original paths without changing mtimes.
    Decimal values needing rounding to two places fail rather than change data.
    """
    root = Path(project_root).resolve()
    if not root.is_dir():
        raise ValueError(f"项目根目录不存在：{root}")
    frozen = deepcopy(snapshot)
    _sibling("issue_store").validate_snapshot(frozen, root)
    raw_output = root / output_dir
    if raw_output.is_symlink() or raw_output.is_junction():
        raise ValueError("导出目录不能是符号链接或目录联接")
    output = _project_path(output_dir, root)
    if issues_path is not None:
        _project_path(issues_path, root)
    report = _sibling("report_docx")
    if not report.DEFAULT_TEMPLATE.is_file():
        raise FileNotFoundError(f"版式模板不存在：{report.DEFAULT_TEMPLATE}")
    summary = build_summary(frozen, root, output)
    spec = build_docx_spec(frozen)
    workbook = _build_workbook(frozen)
    names = {"summaryPath": "本轮审计小结.md", "summaryDocxPath": "本轮审计小结.docx", "reviewTablePath": "问题核查表.xlsx"}
    try:
        output.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=f".{output.name}.tmp-", dir=output.parent) as temporary:
            stage = Path(temporary)
            (stage / "问题记录.json").write_text(json.dumps(frozen, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False) + "\n", encoding="utf-8", newline="\n")
            (stage / names["summaryPath"]).write_text(summary, encoding="utf-8", newline="\n")
            _render_word(spec, stage / names["summaryDocxPath"], report)
            workbook.save(stage / names["reviewTablePath"])
            for key in ["summaryDocxPath", "reviewTablePath"]:
                _stable_package(stage / names[key])
            # Same-filesystem directory rename exposes all three at once.
            _publish(stage, output)
    finally:
        workbook.close()
    return {
        **{key: str(output / name) for key, name in names.items()},
        "issuesPath": str(output / "问题记录.json"), "issueCount": len(frozen["issues"]),
        "pendingCount": sum(item["status"] == "pending" for item in frozen["issues"]),
        "confirmedCount": sum(item["status"] == "confirmed" for item in frozen["issues"]),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description="从验证后的问题快照机械生成审计阅读版，不执行审计")
    parser.add_argument("--project-root", required=True)
    parser.add_argument("--input", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args(argv)
    try:
        root = Path(args.project_root).resolve()
        source = _project_path(args.input, root)
        snapshot = _sibling("issue_store").load_snapshot(source, root)
        result = render_snapshot(snapshot, root, args.output_dir, source)
    except (ValueError, OSError, ImportError) as error:
        print(f"导出失败：{error}", file=sys.stderr)
        return 1
    # ASCII-escaped JSON works on Windows consoles regardless of code page.
    print(json.dumps(result, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
