"""P1-9 核查清单工具：叙述式核查记录单 + 现场核查清单（打印版）生成与回收。

背景（20261009 集群重构评审 P1-9 输出物契约，2026-10-10 用户拍板立项）：
逐疑点必须成文核查记录单——叙述式、人看得懂，范式"先看总量→总量不对→找明细材料→
明细确认问题"或"账面费用异常高→查明细→看合同→看业绩→业绩增长更多→综合判断正常
业务、不算问题"；每条疑点结局只有证实/证否两种，证否同样成文（写清为什么不算问题）；
查 A 发现 B→B 回流疑点清单；发现 A 不准→完善 A（不硬撑）。

本工具三件事，全部只读 issues.json、只写产物，不改 issues.json：
1. checklist：按 issue 字段预填 analysis/核查清单/<issue-id>.md 叙述式模板
   （疑点描述/已查步骤/待查方向预填；证实/证否两结局栏齐备；已存在的记录单不覆盖）。
2. fieldwork：从 status=fieldwork 的条目生成盘点清单式可打印 xlsx
   （序号/疑点或事项/地点或对象/账面数或描述/实盘或现场情况(空栏)/差异(空栏)/备注，
   A4 横向版式）。遇未知 status 宽容跳过。转问题或维持 fieldwork 由人在 issues.json 操作。
3. collect：回收人工录入的 xlsx，抽出现场反馈 JSON 供按协议合并进 issue feedback；
   本工具不自动改 issue 状态。
"""
import argparse
from datetime import date
import json
from pathlib import Path
import re
import sys

FIELDWORK = "fieldwork"  # 现场核查态；由并行任务加入 issue_store 枚举，这里只按字面量读
CHECKLIST_DIR = "analysis/核查清单"
ISSUES_PATH = "analysis/issues.json"
SHEET_NAME = "现场核查清单"
HEADERS = ["序号", "疑点或事项", "地点或对象", "账面数或描述", "实盘或现场情况", "差异", "备注"]
# xlsx 的"疑点或事项"格以 [issue-id] 前缀携带编号，collect 据此回挂反馈
ID_PREFIX = re.compile(r"^\[([A-Za-z0-9][A-Za-z0-9_.-]{0,79})\]")
ISSUE_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}")


def _fail(message):
    raise SystemExit(f"fieldwork_checklist: {message}")


def load_issues(project_root):
    """直接读 analysis/issues.json（fieldwork 态已于 2026-10-10 入 issue_store 枚举；
    本工具只读不改，状态机操作归人/scribe，故仍不经过 issue_store 写路径）。"""
    path = Path(project_root) / ISSUES_PATH
    if not path.is_file():
        _fail(f"issues 快照不存在：{path}")
    try:
        snapshot = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        _fail(f"issues 快照不可读：{path}（{exc}）")
    issues = snapshot.get("issues")
    if not isinstance(issues, list):
        _fail(f"issues 快照缺少 issues 数组：{path}")
    return issues


def fieldwork_issues(issues):
    return [issue for issue in issues if issue.get("status") == FIELDWORK]


def _amount_lines(issue):
    lines = []
    for amount in issue.get("amounts") or []:
        value = amount.get("value")
        value_text = f"{value} {amount.get('unit', '')}".strip() if value else "金额待补"
        evidence = "、".join(amount.get("evidenceIds") or []) or "无证据链"
        lines.append(f"- {amount.get('label', '金额')}（{amount.get('kind', '未知类型')}）："
                     f"{value_text}［证据 {evidence}］")
    return lines


def _evidence_lines(issue):
    lines = []
    for item in issue.get("evidence") or []:
        location = item.get("location") or "位置未标注"
        lines.append(f"{item.get('id', '?')}《{item.get('label', '未命名证据')}》"
                     f"（{item.get('path', '路径缺失')} @ {location}）")
    return lines


def render_checklist(issue, today):
    """叙述式核查记录单模板：字段预填 + 证实/证否两结局栏 + 回流记录栏。"""
    title = issue.get("title") or "（待补标题）"
    subject = issue.get("subject") or "（待补审计对象）"
    amounts = _amount_lines(issue) or ["- （本条暂未登记金额）"]
    evidence = _evidence_lines(issue)
    checked = "\n".join(f"{n}. 已取证据 {line}" for n, line in enumerate(evidence, 1)) \
        or "1. （暂无已取证据，第一条核查动作从这里写起）"
    feedback = issue.get("feedback") or []
    feedback_lines = "\n".join(
        f"- {item.get('date', '日期未知')} {item.get('author', '匿名')}：{item.get('text', '')}"
        for item in feedback) or "- （暂无反馈）"
    review = issue.get("review")
    review_line = "（暂无复核记录）" if not review else \
        f"verdict={review.get('verdict')}（{review.get('note') or '无备注'}）"
    next_action = issue.get("nextAction") or "（待补待查方向）"
    limitation = issue.get("limitation") or "（无登记限制）"
    return f"""# 核查记录单：{issue.get('id', '未编号')}

- 疑点编号：{issue.get('id', '未编号')}（issue 版本 {issue.get('revision', '?')}）
- 类别 / 优先级：{issue.get('category', '未分类')} / {issue.get('priority', '未标优先级')}
- 审计对象：{subject}
- 期间：{issue.get('period', '未标注期间')}
- 填单日期：{today}
- 当前状态：{issue.get('status', '未知')}

## 一、疑点描述（由 issue 字段预填，核查中可修正——发现 A 不准就完善 A，不硬撑）

{title}

- 应有情况：{issue.get('expected') or '（未登记）'}
- 实际情况（账面/记录侧）：{issue.get('observed') or '（未登记）'}
- 成因（已判断则填）：{issue.get('cause') or '（未定）'}

### 涉及金额
{chr(10).join(amounts)}

## 二、已查步骤（由 issue 证据预填，按实际核查顺序续写编号）

{checked}

### 既有复核记录
- {review_line}

### 已收反馈
{feedback_lines}

## 三、待查方向（由 issue 字段预填）

- 下一步：{next_action}
- 数据限制：{limitation}

## 四、核查过程（叙述式，照实续写；可另附页）

> 范式：先看总量→总量不对→找明细材料→明细确认问题；
> 或：账面费用异常高→查明细→看合同→看业绩→业绩增长更多→综合判断正常业务、不算问题。
> 过程可追溯：每一步写清"看了什么材料、取得什么数、与账面差多少"。

- 第一步（总量 / 账面核对）：
- 第二步（明细材料）：
- 第三步（外部依据：合同 / 业绩 / 现场）：

## 五、核查结论（两值，必须勾其一并成文）

- [ ] 证实
- [ ] 证否

### 结论 A：证实
- 问题定性：
- 依据（证据编号与原文出处）：

### 结论 B：证否
- 为什么不算问题（综合判断依据，必须成文，不许只写"经查无异常"）：

## 六、回流记录

- 查 A 发现 B（新疑点回流疑点清单，注明新 issue 编号或"待登记"）：
- 发现 A 不准（完善 A 的修正记录）：
- 反馈去向（反馈经人工合并进 issue feedback 后，转问题或维持 fieldwork 由人在 issues.json 操作）：
"""


def cmd_checklist(args):
    issues = load_issues(args.project_root)
    if args.issue_id:
        picked = [i for i in issues if i.get("id") == args.issue_id]
        if not picked:
            _fail(f"未找到 issue：{args.issue_id}")
    else:
        picked = issues
    out_dir = Path(args.project_root) / CHECKLIST_DIR
    out_dir.mkdir(parents=True, exist_ok=True)
    written, skipped = [], []
    for issue in picked:
        issue_id = issue.get("id") or ""
        if not ISSUE_ID.fullmatch(issue_id):
            skipped.append(f"{issue_id or '（无编号）'}：编号非法")
            continue
        target = out_dir / f"{issue_id}.md"
        if target.exists():
            skipped.append(f"{issue_id}：记录单已存在，不覆盖")
            continue
        target.write_text(render_checklist(issue, args.date), encoding="utf-8")
        written.append(issue_id)
    print(f"核查记录单：新写 {len(written)} 份，跳过 {len(skipped)} 份 → {out_dir}")
    for item in written:
        print(f"  新写 {item}.md")
    for item in skipped:
        print(f"  跳过 {item}")
    return 0


def _book_description(issue):
    parts = [f"账面/记录：{issue.get('observed') or '（未登记）'}"]
    for line in _amount_lines(issue):
        parts.append(line.lstrip("- "))
    expected = issue.get("expected")
    if expected:
        parts.append(f"应有：{expected}")
    return "\n".join(parts)


def _note_prefill(issue):
    notes = []
    if issue.get("nextAction"):
        notes.append(f"待查方向：{issue['nextAction']}")
    if issue.get("limitation"):
        notes.append(f"数据限制：{issue['limitation']}")
    return "；".join(notes)


def build_print_sheet(project_root, issues, out_path, today):
    """盘点清单式打印版：序号/疑点/地点对象/账面数/实盘(空栏)/差异(空栏)/备注。"""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
    from openpyxl.utils import get_column_letter
    from openpyxl.worksheet.page import PageMargins
    from openpyxl.worksheet.properties import PageSetupProperties

    picked = fieldwork_issues(issues)
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = SHEET_NAME

    header_fill = PatternFill("solid", fgColor="D9E1F2")
    thin = Side(style="thin", color="000000")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    for column, header in enumerate(HEADERS, 1):
        cell = sheet.cell(row=1, column=column, value=header)
        cell.font = Font(bold=True)
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = border

    for index, issue in enumerate(picked, 1):
        row = index + 1
        item = f"[{issue.get('id', '?')}] {issue.get('title', '（无标题）')}"
        values = [index, item, issue.get("subject") or "", _book_description(issue), "", "",
                  _note_prefill(issue)]
        for column, value in enumerate(values, 1):
            cell = sheet.cell(row=row, column=column, value=value)
            cell.alignment = Alignment(vertical="top", wrap_text=True,
                                       horizontal="center" if column == 1 else "left")
            cell.border = border
        sheet.row_dimensions[row].height = 30  # 空栏留出手写/补录空间
    sheet.row_dimensions[1].height = 22

    widths = [6, 42, 18, 38, 26, 14, 26]
    for column, width in enumerate(widths, 1):
        sheet.column_dimensions[get_column_letter(column)].width = width

    # A4 横向打印：缩放至一页宽、表头行重复、页边距收紧
    sheet.page_setup.paperSize = sheet.PAPERSIZE_A4
    sheet.page_setup.orientation = "landscape"
    sheet.sheet_properties.pageSetUpPr = PageSetupProperties(fitToPage=True)
    sheet.page_setup.fitToWidth = 1
    sheet.page_setup.fitToHeight = 0
    sheet.print_title_rows = "1:1"
    sheet.page_margins = PageMargins(left=0.5, right=0.5, top=0.6, bottom=0.6,
                                     header=0.3, footer=0.3)
    sheet.freeze_panes = "A2"

    info = workbook.create_sheet("说明")
    info.column_dimensions["A"].width = 20
    info.column_dimensions["B"].width = 70
    info.append(["项目", "内容"])
    info.append(["生成日期", today])
    info.append(["待现场核查条数", str(len(picked))])
    info.append(["填写说明", "实盘或现场情况、差异两栏现场填写；疑点编号见首列方括号，回收时据此回挂。"])
    info.append(["流程", "现场反馈由 tools/fieldwork_checklist.py collect 回收；转问题或维持 fieldwork 由人在 issues.json 操作。"])

    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    workbook.save(out_path)
    return picked


def cmd_fieldwork(args):
    issues = load_issues(args.project_root)
    out_path = Path(args.out) if args.out else Path(args.project_root) / CHECKLIST_DIR / f"现场核查清单_{args.date.replace('-', '')}.xlsx"
    picked = build_print_sheet(args.project_root, issues, out_path, args.date)
    print(f"现场核查清单（打印版）：{len(picked)} 条 fieldwork 条目 → {out_path}")
    for issue in picked:
        print(f"  [{issue.get('id', '?')}] {issue.get('title', '')}")
    return 0


def collect_feedback(checklist_path, today):
    """从回收的 xlsx 抽现场反馈：只认"实盘或现场情况/差异"被填写的行；不认识的行宽容跳过。"""
    from openpyxl import load_workbook

    path = Path(checklist_path)
    if not path.is_file():
        _fail(f"核对清单不存在：{path}")
    workbook = load_workbook(path)
    sheet = workbook[SHEET_NAME] if SHEET_NAME in workbook.sheetnames else workbook.active
    feedback, unmatched = [], []
    for row in range(2, sheet.max_row + 1):
        item = sheet.cell(row=row, column=2).value
        if item is None or not str(item).strip():
            continue
        match = ID_PREFIX.match(str(item).strip())
        if not match:
            unmatched.append(row)
            continue
        observed = str(sheet.cell(row=row, column=5).value or "").strip()
        difference = str(sheet.cell(row=row, column=6).value or "").strip()
        note = str(sheet.cell(row=row, column=7).value or "").strip()
        if not observed and not difference:
            continue  # 现场未反馈的行不进回收
        feedback.append({
            "issueId": match.group(1),
            "row": row,
            "实盘或现场情况": observed,
            "差异": difference,
            "备注": note,
        })
    return {
        "checklist": str(path),
        "collectedAt": today,
        "feedback": feedback,
        "unmatchedRows": unmatched,
    }


def cmd_collect(args):
    result = collect_feedback(args.checklist, args.date)
    text = json.dumps(result, ensure_ascii=False, indent=2)
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(text + "\n", encoding="utf-8")
        print(f"现场反馈回收 {len(result['feedback'])} 条 → {out_path}"
              f"（未识别行 {result['unmatchedRows'] or '无'}）")
    else:
        print(text)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    checklist = sub.add_parser("checklist", help="按 issue 字段预填叙述式核查记录单 md")
    checklist.add_argument("--project-root", required=True)
    checklist.add_argument("--issue-id", help="只生成指定疑点的记录单（默认全部）")
    checklist.add_argument("--date", default=date.today().isoformat(), help="填单日期（默认今天）")
    checklist.set_defaults(func=cmd_checklist)

    fieldwork = sub.add_parser("fieldwork", help="从 status=fieldwork 条目生成打印版 xlsx")
    fieldwork.add_argument("--project-root", required=True)
    fieldwork.add_argument("--out", help="输出 xlsx 路径（默认 analysis/核查清单/现场核查清单_<日期>.xlsx）")
    fieldwork.add_argument("--date", default=date.today().isoformat(), help="生成日期（默认今天）")
    fieldwork.set_defaults(func=cmd_fieldwork)

    collect = sub.add_parser("collect", help="回收人工录入的 xlsx，输出现场反馈 JSON")
    collect.add_argument("--checklist", required=True, help="回收的 xlsx 路径")
    collect.add_argument("--out", help="反馈 JSON 输出路径（默认打印到 stdout）")
    collect.add_argument("--date", default=date.today().isoformat(), help="回收日期（默认今天）")
    collect.set_defaults(func=cmd_collect)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
