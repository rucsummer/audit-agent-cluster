# -*- coding: utf-8 -*-
"""审计程序明细（人读版）xlsx 出厂：programs.json + units.json → 双 sheet 人读 Excel。

用法：python scripts/render-procedures-xlsx.py <projectRoot> [out.xlsx（缺省 deliverables/审计程序明细.xlsx）]
输入：deliverables/programs.json（程序六要素）、deliverables/units.json（执行单元）
产出：deliverables/审计程序明细.xlsx
  - sheet「程序总览」：一程序一行（程序号/事项名称/责任角色/前置依赖/风险依据/执行单元数）
  - sheet「程序执行明细」：一执行单元一行，程序号与方案/programs.json 一一对应（P07、P08…）
为什么从结构化件直出而不从附表 md 解析：程序号↔单元的一一对应由数据保证，不经过文字层（2026-11-12 用户裁定）。
"""
import json
import re
import sys
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

HEADER_FILL = PatternFill("solid", fgColor="1F4E79")
HEADER_FONT = Font(bold=True, color="FFFFFF", size=11)
BODY_FONT = Font(size=11)
THIN = Side(style="thin", color="999999")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
WRAP = Alignment(wrap_text=True, vertical="top")

# ── 人读投影（2026-11-29 人读化批）：列名纯中文、责任岗位中文名、审计语言禁机器词 ──
# 岗位映射与 flow2-s2.mjs#HUMAN_ROLE_NAMES 同文（在册三主岗）；未知岗名原样保留不猜译。
ROLE_CN = {
    "contract-analyst": "合同条款分析岗",
    "business-analyst": "业务实质分析岗",
    "audit-scientist": "数据分析岗",
}
# 审计禁机器词→人话（与 audit-agents/tools/human_readable_check.py AUDIT_BANNED_TERMS 同文，只读对齐不改该仓）。
AUDIT_TERM_SUB = [
    ("零命中", "未查出"), ("不在卷", "未提供"), ("在卷无", "已提供资料中无"), ("无卷内", "资料中无"),
    ("偏离行", "不符记录"), ("勾稽", "核对"), ("闭合", "核实完整"), ("兜底", "保障"),
    ("留痕", "留存记录"), ("矩阵", "对照表"), ("命中", "查出"), ("字段", "栏目"), ("输入", "录入"),
    ("卷内", "资料中"), ("在卷", "已提供资料中"), ("照录", "原文核对"),
    ("所载", "记录"), ("表载", "表中记录"), ("自载", "记录"), ("记载", "记录"),
]


def human_role(role):
    import re as _re
    return _re.sub(r"[A-Za-z0-9_-]+", lambda m: ROLE_CN.get(m.group(0), m.group(0)), str(role or ""))


def human_text(text):
    """人读语言净化：禁机器词替换＋文件格式名去除（编号 M-/P- 作为清单交叉引用保留，对齐旧版合格交付包）。"""
    s = str(text or "")
    for bad, good in AUDIT_TERM_SUB:
        s = s.replace(bad, good)
    import re as _re
    s = _re.sub(r"\.(jsonl?|xlsx|docx|csv|md)\b", "", s)  # 格式名不进人读件
    s = _re.sub(r"(?<![第0-9０-９一二两三四五六七八九十百千万零])([0-9０-９]+|[一二两三四五六七八九十百千万零]+)\s*行", r"\1条", s)  # N行→N条
    s = _re.sub(r"(?<![A-Za-z0-9_])DH-?\d[\w-]*", "相关事项", s)  # DH 内部案件码
    s = _re.sub(r"\bD-0\d+\b", "相关事项", s)
    return s.strip()

def load(root):
    progs = json.loads((root / "deliverables" / "programs.json").read_text(encoding="utf-8"))
    units = json.loads((root / "deliverables" / "units.json").read_text(encoding="utf-8"))
    progs = progs.get("programs", progs) if isinstance(progs, dict) else progs
    units = units.get("units", units) if isinstance(units, dict) else units
    return progs, units


def prog_key(p):
    m = re.match(r"^P(\d+)$", str(p.get("id", "")))
    return int(m.group(1)) if m else 9999


def unit_key(u):
    m = re.search(r"-U(\d+)$", u.get("unitId", ""))
    return int(m.group(1)) if m else 9999


def put_sheet(wb, title, header, rows, widths, first):
    ws = wb.create_sheet(title) if not first else wb.active
    if first:
        ws.title = title
    for ci, h in enumerate(header, 1):
        c = ws.cell(1, ci, h)
        c.font, c.fill, c.border, c.alignment = HEADER_FONT, HEADER_FILL, BORDER, Alignment(wrap_text=True, vertical="center", horizontal="center")
    for ri, row in enumerate(rows, 2):
        for ci, v in enumerate(row, 1):
            c = ws.cell(ri, ci, v if v not in (None, "") else "—")
            c.font, c.border, c.alignment = BODY_FONT, BORDER, WRAP
    for ci, w in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(ci)].width = w
    ws.freeze_panes = "A2"
    ws.auto_filter.ref = f"A1:{get_column_letter(len(header))}{len(rows) + 1}"
    return ws


def main():
    root = Path(sys.argv[1])
    out_arg = Path(sys.argv[2]) if len(sys.argv) > 2 else None
    progs, units = load(root)
    progs = sorted(progs, key=prog_key)
    raw = json.loads((root / "deliverables" / "programs.json").read_text(encoding="utf-8"))
    meta = raw.get("project_meta", {}) if isinstance(raw, dict) else {}
    by_prog = {}
    for u in units:
        by_prog.setdefault(u.get("programId"), []).append(u)
    for v in by_prog.values():
        v.sort(key=unit_key)

    wb = Workbook()
    # 读我导读（首表，人读机扫受检）：主题＋数量＋阅读路径，纯中文。
    ws = wb.active
    ws.title = "读我"
    unit_total = sum(len(v) for v in by_prog.values())
    guide = [
        "审计方案程序清单（人读版）",
        f"被审计单位：{meta.get('被审计单位', '见审计方案')}",
        f"审计范围：{meta.get('审计范围', '见审计方案')}",
        f"审计期间：{meta.get('审计期间', '见审计方案')}",
        "",
        f"本清单共 {len(progs)} 项审计程序、{unit_total} 个执行单元，与《审计方案》正文逐条对应。",
        "一、本表列什么：「程序总览」逐程序列示，列事项名称、责任岗位、前置依赖与风险依据；「程序执行明细」逐执行单元列示，列单元任务、所需资料、验收口径与产物。",
        "二、怎么读：先看程序总览了解每项程序查什么、为什么查（风险依据）、由哪个岗位负责；再看执行明细了解具体怎么做、需要什么资料、做到什么程度算合格。",
        "三、编号说明：程序号（如 P01）与单元号（如 P01-U1）是清单内部的对应键，与方案正文、资料清单交叉引用一致；资料编号（如 M-072）指向《资料清单》相应条目。",
        "四、责任岗位均为中文岗位名；前置依赖列「—」表示无前置程序。",
    ]
    for ri, line in enumerate(guide, 1):
        c = ws.cell(ri, 1, line)
        c.font = Font(bold=(ri == 1), size=12 if ri == 1 else 11)
        c.alignment = Alignment(wrap_text=True, vertical="top")
    ws.column_dimensions["A"].width = 100

    ov_rows = [
        [p.get("id"), human_text(p.get("事项名称")), human_text(p.get("审计重点方面", "")), human_role(p.get("责任角色")),
         "、".join(p.get("前置依赖") or []) or "—", human_text(p.get("风险依据")), len(by_prog.get(p.get("id"), []))]
        for p in progs
    ]
    put_sheet(wb, "程序总览", ["程序号", "事项名称", "审计重点方面", "责任岗位", "前置依赖", "风险依据", "执行单元数"],
              ov_rows, [8, 40, 24, 28, 12, 60, 10], first=False)

    dt_rows = []
    for p in progs:
        for u in by_prog.get(p.get("id"), []):
            dt_rows.append([p.get("id"), human_text(p.get("事项名称")), u.get("unitId"), human_text(u.get("单元任务")),
                            human_text(u.get("输入素材")), human_text(u.get("验收口径")), human_text(u.get("产物"))])
    put_sheet(wb, "程序执行明细", ["程序号", "事项名称", "单元号", "单元任务（详细步骤）", "所需资料", "验收口径", "产物"],
              dt_rows, [8, 30, 10, 60, 30, 40, 24], first=False)

    out = out_arg or (root / "deliverables" / "审计程序明细.xlsx")
    wb.save(out)
    print(f"OK {out}（程序 {len(progs)} 条 / 单元 {len(dt_rows)} 行）")

if __name__ == "__main__":
    main()
