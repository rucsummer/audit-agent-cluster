# -*- coding: utf-8 -*-
"""parse_plan.py — 模式A：把已有审计方案（docx/pdf）解析为结构化程序清单 programs.json。

解析策略：
1. 识别方案章节：按 playbook §2 阶段 1 的九章结构，对粗体段落/大字号文本做
   「一、二、…」编号 + 关键词模糊匹配（样本方案无 Word 标题样式，只能靠粗体+编号）。
2. 从「审计重点及审计程序」章节提取程序条目：领域粗体行（…方面）→ 管理流程；
   编号行（1. xxx）→ 事项名称；「审计程序：」段落 → 程序步骤。
3. 数据需求：启发式提取程序文本中含 台账/余额表/合同/明细/流水/凭证/报表/记录 等的句子。
4. 准则依据：按 playbook §1.3 准则依据地图的规则关键词映射。

用法：
    python parse_plan.py <方案文件.docx|pdf> -o <输出programs.json>
"""

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

# ---------------------------------------------------------------- 准则依据地图
# playbook §1.3：规则关键词 → 准则编号。解析出的程序条目按全文命中情况标注。
RULE_TO_STANDARD = [
    (r"分析|对比|比率|偏离|异常|测算|拉通|波动|趋势", "第2109号 分析程序"),
    (r"抽样|样本", "第2108号 审计抽样"),
    (r"凭证|证据|访谈|盘点|函证|监盘|穿行测试|签字|盖章", "第2103号 审计证据"),
    (r"舞弊|私收银|隐匿|隐瞒", "第2204号 对舞弊行为进行检查和报告"),
    (r"底稿|工作记录|索引", "第2104号 审计工作底稿"),
    (r"通知|送达", "第2102号 审计通知书"),
    (r"定性|重要性|缺陷", "第1101号 基本准则"),
]

DEFAULT_STANDARD = "第2101号 审计计划"

# playbook §2 阶段 1 九章结构的标题关键词（顺序即章号）
NINE_CHAPTERS = [
    ("审计范围", ["审计范围", "审计内容边界"]),
    ("公司基本情况", ["基本情况", "历史沿革", "治理及组织架构", "管控现状", "管控模式"]),
    ("财务指标情况", ["财务指标", "财务情况", "收支情况", "物业相关支出", "盈亏"]),
    ("主要业务模式分析", ["业务模式", "经营模式"]),
    ("战略及核心能力建设情况", ["战略", "核心能力", "十四五"]),
    ("业务风险点研判及审计目标", ["风险点研判", "审计目标", "风险研判"]),
    ("审计重点及审计程序", ["审计重点", "审计程序", "工作重点", "审计内容及程序"]),
    ("审计人员及计划安排", ["人员", "计划安排", "时间安排", "分工"]),
    ("审计成果", ["审计成果", "报告名称", "底稿要求"]),
]

# 数据需求启发式关键词
DATA_KEYWORDS = ["台账", "余额表", "合同", "明细", "流水", "凭证", "报表", "记录",
                 "清单", "会议纪要", "数据", "资料", "图纸", "台账", "申请单"]

CHAPTER_NUM_RE = re.compile(r"^([一二三四五六七八九十]+)、\s*(.+)$")
ITEM_NUM_RE = re.compile(r"^(\d+)\s*[.、．]\s*(.+)$")


# ---------------------------------------------------------------- 文档读取
def read_docx(path):
    """返回 [(text, bold, size, is_heading_style)]。"""
    import docx
    doc = docx.Document(str(path))
    out = []
    for p in doc.paragraphs:
        t = p.text.strip()
        if not t:
            continue
        bold = any(r.bold for r in p.runs if r.bold)
        style_h = p.style.name.lower().startswith("heading") or "标题" in p.style.name
        out.append({"text": t, "bold": bold or style_h, "size": 0})
    return out


def read_pdf(path):
    """pymupdf 提取；粗体或大字号 span 视为潜在标题。"""
    import pymupdf
    doc = pymupdf.open(str(path))
    out = []
    for page in doc:
        d = page.get_text("dict")
        for block in d.get("blocks", []):
            for line in block.get("lines", []):
                text = "".join(s["text"] for s in line.get("spans", [])).strip()
                if not text:
                    continue
                max_size = max((s["size"] for s in line.get("spans", [])), default=0)
                bold = any(s["flags"] & 16 for s in line.get("spans", []))
                out.append({"text": text, "bold": bold, "size": round(max_size, 1)})
    return out


# ---------------------------------------------------------------- 章节识别
def find_chapters(paras):
    """九章模糊匹配。返回 {章名: (start_idx, end_idx)}，用已匹配段落定位核心章。"""
    matched = []  # (idx, text, 章名)
    for i, p in enumerate(paras):
        m = CHAPTER_NUM_RE.match(p["text"])
        if not m:
            continue
        title = m.group(2)
        for chap, keys in NINE_CHAPTERS:
            if any(k in title for k in keys):
                matched.append((i, title, chap))
                break
    # 去重：同一章名只保留首次出现
    seen, chapters = set(), {}
    for i, title, chap in matched:
        if chap in seen:
            continue
        seen.add(chap)
        chapters[chap] = {"idx": i, "title": title}
    return matched, chapters


def locate_core_section(paras, chapters):
    """定位「审计重点及审计程序」章节段落范围 [start, end)。"""
    if "审计重点及审计程序" in chapters:
        start = chapters["审计重点及审计程序"]["idx"]
    else:
        start = next((i for i, p in enumerate(paras) if "审计程序" in p["text"]), None)
    if start is None:
        return None, None
    # 终点：下一个「X、」编号标题
    end = len(paras)
    for i in range(start + 1, len(paras)):
        if CHAPTER_NUM_RE.match(paras[i]["text"]):
            end = i
            break
    return start, end


# ---------------------------------------------------------------- 程序提取
def split_steps(text):
    """把程序文本拆成步骤：优先按编号子句，否则按分号/句号。"""
    steps = []
    for frag in re.split(r"(?<=[。；;])", text):
        frag = frag.strip(" ：:")
        if frag:
            steps.append(frag)
    return steps


def extract_data_needs(text):
    """启发式：含数据关键词的句子视为数据需求。"""
    needs = []
    for frag in re.split(r"(?<=[。；;，,])", text):
        frag = frag.strip(" ：:，,")
        if frag and any(k in frag for k in DATA_KEYWORDS):
            if 2 <= len(frag) <= 60:
                needs.append(frag)
    seen, out = set(), []
    for n in needs:
        if n not in seen:
            seen.add(n)
            out.append(n)
    return out[:8]


def guess_workpaper(text):
    if re.search(r"盘点|到岗", text):
        return "盘点底稿"
    if re.search(r"测算|估算", text):
        return "测算底稿"
    if re.search(r"核对|勾稽|比对", text):
        return "核对底稿"
    if re.search(r"访谈", text):
        return "访谈记录"
    if re.search(r"分析|对比|异常", text):
        return "分析底稿"
    return "专项核查底稿"


def map_standards(text):
    hits = [std for pat, std in RULE_TO_STANDARD if re.search(pat, text)]
    if not hits:
        hits = [DEFAULT_STANDARD]
    if DEFAULT_STANDARD not in hits:
        hits.append(DEFAULT_STANDARD)
    return hits


def extract_programs(paras, start, end):
    """从核心章节提取程序条目。返回 (programs, unmapped)。

    状态机：领域粗体行（…方面）→ 当前管理流程；「审计重点：」→ 以重点文本开新事项
    （领域级程序，无编号事项）；编号行 → 新事项，除非正处在某事项的程序步骤区
    （裸「审计程序：」之后），此时编号行是子步骤；其余正文段落并入当前事项步骤。
    """
    programs = []
    current_flow = "未分组"
    current_item = None
    in_steps = False  # 已进入某事项的程序步骤区

    def flush():
        nonlocal current_item
        if current_item is not None:
            full = current_item["事项名称"] + "。" + "。".join(current_item["程序步骤"])
            current_item["数据需求"] = extract_data_needs(full)
            current_item["底稿类型"] = guess_workpaper(full)
            current_item["准则依据"] = map_standards(full)
            programs.append(current_item)
            current_item = None

    def ensure_item(name=None):
        nonlocal current_item
        if current_item is None:
            current_item = new_item(current_flow, name or current_flow)
        return current_item

    for p in paras[start + 1:end]:
        t = p["text"]

        # 裸「审计程序：」—— 后续编号行/正文都是子步骤
        if re.match(r"^审计程序\s*[:：]?\s*$", t):
            ensure_item()
            in_steps = True
            continue

        # 「审计程序：xxx」内联
        m = re.match(r"^审计程序\s*[:：]\s*(.+)$", t)
        if m:
            ensure_item()
            current_item["程序步骤"].extend(split_steps(m.group(1)))
            in_steps = True
            continue

        # 「审计重点：xxx」—— 领域级程序的聚焦说明，开新事项
        m = re.match(r"^审计重点\s*[:：]\s*(.+)$", t)
        if m:
            flush()
            current_item = new_item(current_flow, f"{current_flow}-1", m.group(1).strip())
            in_steps = False
            continue

        # 编号行
        item_m = ITEM_NUM_RE.match(t)
        if item_m:
            num, title = item_m.group(1), item_m.group(2).strip()
            looks_like_step = len(title) > 30 or "。" in title or "；" in title or ";" in title
            if in_steps and current_item is not None and looks_like_step:
                # 程序步骤区内的编号行 = 子步骤
                current_item["程序步骤"].append(f"{num}. {title}")
            else:
                flush()
                current_item = new_item(current_flow, f"{current_flow}-{num}", title)
                in_steps = False
            continue

        # 领域粗体行（…方面 等）
        if p["bold"] and not t.startswith("注") and len(t) <= 40 and not t.endswith("。") \
                and "：" not in t:
            flush()
            current_flow = re.sub(r"(方面|情况|管理)$", "", t) or t
            in_steps = False
            continue

        # 其余正文：注释放过；已开事项则并入步骤
        if current_item is not None and not t.startswith("注"):
            current_item["程序步骤"].extend(split_steps(t))

    flush()

    # 过滤纯占位事项（无程序步骤的）
    kept, unmapped = [], []
    for pr in programs:
        if pr["程序步骤"]:
            pr["程序步骤"] = [s for s in pr["程序步骤"] if s.strip()]
        if pr["程序步骤"]:
            kept.append(pr)
        else:
            unmapped.append(pr["事项名称"])
    return kept, unmapped


def new_item(flow, pid, name):
    return {"id": pid, "事项名称": name, "管理流程": flow,
            "类别": "必须履行", "程序步骤": [], "数据需求": [],
            "底稿类型": "", "准则依据": []}


# ---------------------------------------------------------------- 审计范围
def extract_scope(paras, chapters):
    scope = {"审计期间": "", "审计对象": [], "审计内容边界": ""}
    years = set()
    for p in paras:
        for m in re.finditer(r"(20\d{2})\s*年?\s*[—–－~至到]+\s*(20\d{2})\s*年?", p["text"]):
            years.add(f"{m.group(1)}—{m.group(2)}")
        for m in re.finditer(r"(20\d{2})\s*年和\s*(20\d{2})\s*年", p["text"]):
            years.add(f"{m.group(1)}—{m.group(2)}")
    scope["审计期间"] = "；".join(sorted(years))

    # 审计对象：找「对象选取」章的顿号人名清单
    if "审计范围" in chapters or True:
        grab = False
        for p in paras:
            if re.search(r"对象选取|抽样对象|审计对象", p["text"]):
                grab = True
                continue
            if grab:
                if CHAPTER_NUM_RE.match(p["text"]):
                    grab = False
                    continue
                cand = re.split(r"[、，,]\s*", p["text"])
                cand = [c.strip().rstrip("。") for c in cand
                        if re.search(r"示例集团|广场|产业园|大厦|悦街|中心", c)
                        and not re.match(r"^（[一二三四五六七八九十]", c.strip())
                        and not ("（" in c and "）" not in c)
                        and len(c.strip()) <= 20]
                scope["审计对象"].extend(cand)
    scope["审计对象"] = list(dict.fromkeys(scope["审计对象"]))
    return scope


# ---------------------------------------------------------------- 主流程
def main():
    ap = argparse.ArgumentParser(
        description="模式A：解析审计方案（docx/pdf）为结构化程序清单 programs.json")
    ap.add_argument("plan", help="方案文件路径（.docx 或 .pdf），绝对路径")
    ap.add_argument("-o", "--output", required=True, help="输出 programs.json 路径（绝对路径）")
    args = ap.parse_args()

    src = Path(args.plan)
    if not src.exists():
        print(f"[错误] 方案文件不存在：{src}")
        sys.exit(1)

    if src.suffix.lower() == ".docx":
        paras = read_docx(src)
    elif src.suffix.lower() == ".pdf":
        paras = read_pdf(src)
    else:
        print(f"[错误] 不支持的格式：{src.suffix}（仅支持 .docx / .pdf）")
        sys.exit(1)

    print(f"[读取] {src.name}：{len(paras)} 个非空段落")

    matched, chapters = find_chapters(paras)
    print(f"[章节] 识别到 {len(chapters)} 个方案章节：")
    for chap, info in chapters.items():
        print(f"  - {chap}（原文：{info['title']}）")

    start, end = locate_core_section(paras, chapters)
    programs, unmapped = [], []
    if start is not None:
        programs, unmapped = extract_programs(paras, start, end)
    else:
        print("[警告] 未定位到「审计重点及审计程序」章节，程序清单为空")

    scope = extract_scope(paras, chapters)

    result = {
        "project_meta": {
            "source_file": str(src),
            "parsed_at": datetime.now().isoformat(timespec="seconds"),
            "parser": "parse_plan.py 模式A",
            "note": "由 plan-writer 解析生成，程序类别默认「必须履行」，G1 门禁人工确认可增删",
        },
        "audit_scope": scope,
        "programs": programs,
    }

    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[输出] {out}（{out.stat().st_size} 字节）")

    print(f"[统计] 识别章节数：{len(chapters)}")
    print(f"[统计] 提取程序条数：{len(programs)}")
    for pr in programs:
        print(f"  - {pr['id']} {pr['事项名称'][:40]}（步骤 {len(pr['程序步骤'])}，数据需求 {len(pr['数据需求'])}）")
    if unmapped:
        print(f"[统计] 未映射条目（无程序步骤，已丢弃 {len(unmapped)} 条）：")
        for u in unmapped:
            print(f"  - {u[:50]}")
    else:
        print("[统计] 未映射条目：无")
    print("[完成] 解析成功，等待 G1 人工确认程序清单")
    sys.exit(0)


if __name__ == "__main__":
    main()
