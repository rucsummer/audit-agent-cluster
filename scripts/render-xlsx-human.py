# -*- coding: utf-8 -*-
"""通用 xlsx 人读清洗渲染器（2026-11-29 人读化批＋底稿黑话扩范围，cluster2 侧）。

改代码重生成（非手改单份）：读已有交付件 xlsx → 净化 sheet 名与文字单元格的档案黑话/机器词 → 写出人读版。
词表单源对齐 src/human-language.mjs（JS）与 audit-agents/tools/human_readable_check.py（只读对齐，不改该仓）。
保真：只改文字单元格（data_type=='s'），公式/数值/日期/格式一律不动；sheet 名去黑话后重名自动加序消歧。

模式：
  --mode jargon  只清档案黑话（记载/照录/在卷/卷内/命中/字段/输入/所载…）＋sheet 名（底稿用：保留追溯路径与公式）
  --mode full    黑话＋机扫 ERROR（仓库路径→中文件名/格式名去除/英文状态词→中文/agent 名→中文岗位/N行→N条/N件→N份）

用法：python scripts/render-xlsx-human.py <in.xlsx> <out.xlsx> [--mode jargon|full]
通用零项目词：词表与规则均项目无关，换任何项目同样产出。
"""
import re
import sys
import warnings

warnings.filterwarnings("ignore")
from openpyxl import load_workbook

# 档案黑话/审计禁机器词→人话（长词在前；含用户 flagged 记载/照录，比机扫词表更严）。
JARGON_SUB = [
    ("零命中", "未查出"), ("不在卷", "未提供"), ("在卷无", "已提供资料中无"), ("无卷内", "资料中无"),
    ("偏离行", "不符记录"), ("勾稽", "核对"), ("闭合", "核实完整"), ("兜底", "保障"),
    ("留痕", "留存记录"), ("矩阵", "对照表"), ("命中", "查出"), ("字段", "栏目"), ("输入", "录入"),
    ("卷内", "资料中"), ("在卷", "已提供资料中"), ("照录", "原文核对"),
    ("所载", "记录"), ("表载", "表中记录"), ("自载", "记录"), ("记载", "记录"),
]
STATUS_SUB = [
    ("awaiting_human", "需人工执行"), ("preliminary", "初步成立待定性"), ("confirmed", "已确认"),
    ("excluded", "已排除"), ("pending", "待核疑点"), ("estimate", "推算金额"), ("partial", "部分完成"),
    ("completed", "已完成"), ("failed", "未完成"), ("blocking", "阻断"), ("blocker", "阻断项"), ("finding", "合理性存疑"),
]
ROLE_SUB = [
    ("working-paper-writer", "底稿编制岗"), ("synthesis-analyst", "跨域合成岗"), ("contract-analyst", "合同条款分析岗"),
    ("business-analyst", "业务实质分析岗"), ("policy-checker", "制度比对岗"), ("doc-extractor", "文档提取岗"),
    ("report-writer", "报告编制岗"), ("plan-writer", "方案编制岗"), ("project-scribe", "档案登记岗"),
    ("qa-gatekeeper", "质量检查岗"), ("audit-scientist", "数据分析岗"), ("verifier", "独立复核岗"),
    ("orchestrator", "编排岗"), ("scribe", "档案登记岗"),
]
TECH_SUB = [
    ("docProps/core.xml", "文件属性信息"), ("cp:lastModifiedBy", "最后保存者"), ("dcterms:modified", "最后保存时间"),
    ("dcterms:created", "创建时间"), ("dc:creator", "创建者"), ("sheetProtection", "工作表保护"),
    ("workbook.xml", "工作簿结构信息"), ("definedNames", "定义名称"), ("共享字符串", "文本内容"),
    ("media、drawing、comment、vml部件", "嵌入图片、图形、批注等部件"), ("包内", "文件内"),
]
FORMAT_RE = re.compile(r"\.(jsonl?|xlsx|docx|csv|md|png|jpg|jpeg|txt|pdf)\b", re.I)
PATH_RE = re.compile(r"(?:analysis|extracted|verification|project_profile|materials|tools|_work|l1_text|l2_struct|渲染取证)/[^\s；、，。）)】」]*")
N_ROW_RE = re.compile(r"(?<![第0-9０-９一二两三四五六七八九十百千万零])([0-9０-９]+|[一二两三四五六七八九十百千万零]+)\s*行")
N_JIAN_RE = re.compile(r"(第\s*)?([0-9０-９]+|[一二两三四五六七八九十百千万零]+)\s*件")
AXIS_RE = re.compile(r"轴(?![线承瓦套])")
DH_CODE_RE = re.compile(r"(?<![A-Za-z0-9_])DH-?\d[\w-]*", re.I)
D0_CODE_RE = re.compile(r"\bD-0\d+\b")


def _sub_pairs(s, pairs):
    for bad, good in pairs:
        s = s.replace(bad, good)
    return s


def clean_text(s, mode="jargon"):
    s = _sub_pairs(s, TECH_SUB)
    s = _sub_pairs(s, JARGON_SUB)
    if mode == "full":
        for bad, good in STATUS_SUB:
            s = re.sub(r"\b" + bad + r"\b", good, s, flags=re.I)
        s = _sub_pairs(s, ROLE_SUB)
        s = DH_CODE_RE.sub("相关事项", s)
        s = D0_CODE_RE.sub("相关事项", s)
        # 仓库路径→中文件名（去机器段前缀，留文件名尾，去扩展名）；格式名去除
        s = PATH_RE.sub(lambda m: re.sub(r"\.[A-Za-z0-9]+$", "", m.group(0).split("/")[-1]) or "工作底稿", s)
        s = FORMAT_RE.sub("", s)
    s = N_ROW_RE.sub(r"\1条", s)
    s = N_JIAN_RE.sub(lambda m: (m.group(1) or "") + m.group(2) + "份", s)
    s = AXIS_RE.sub("序列", s)
    s = re.sub(r"，{2,}", "，", s)
    s = re.sub(r"，([。、；）])", r"\1", s)
    return s


def clean_sheet(name, mode="jargon"):
    s = _sub_pairs(name, JARGON_SUB)
    if mode == "full":
        s = FORMAT_RE.sub("", s)
    return s.strip()


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    mode = "jargon"
    for i, a in enumerate(sys.argv):
        if a == "--mode":
            mode = sys.argv[i + 1]
    if len(args) < 2:
        print("用法: render-xlsx-human.py <in.xlsx> <out.xlsx> [--mode jargon|full]", file=sys.stderr)
        sys.exit(2)
    src, out = args[0], args[1]
    wb = load_workbook(src)  # data_only=False：保留公式
    # sheet 名去黑话（重名加序消歧，保真不丢页）
    used = set()
    for ws in wb.worksheets:
        base = clean_sheet(ws.title, mode) or ws.title
        name, k = base, 2
        while name in used:
            name = f"{base}_{k}"
            k += 1
        used.add(name)
        if name != ws.title:
            ws.title = name
    changed = 0
    for ws in wb.worksheets:
        for row in ws.iter_rows():
            for cell in row:
                if cell.data_type == "s" and isinstance(cell.value, str):
                    new = clean_text(cell.value, mode)
                    if new != cell.value:
                        cell.value = new
                        changed += 1
    wb.save(out)
    print(f"OK {out}（mode={mode}，净化文字单元格 {changed} 处，sheet {len(wb.worksheets)} 张）")


if __name__ == "__main__":
    main()