# -*- coding: utf-8 -*-
"""提取质量源头自校验＋自纠（Layer 1，设计稿 B2-B4）。

机制（零项目词，跨文档类型通用）：
  全量提取 → 逐表确定性内部锚点校验 V(ẑ)
    ├─ 过 → 原文落盘＋校验回执（verified）
    └─ 挂 → VL 高 dpi/旋转重提该表（有界轮次，默认 ≤3）→ 再校验
             ├─ 过 → 替换落盘＋标记 re-extracted
             └─ 仍挂 → abstain/partial 标 low_confidence_fields 待人工，
                      不静默落垃圾（保留原文＋显式标记）

设计依据（docs 设计稿 §1/§3）：
- Maker-Checker：校验是确定性代码（算合计/验校验位/查序号），不是 LLM 自评；
  重提后跑同一确定性校验，过才算修好。
- Validator-Gated Repair Loop（POLARIS）：有界、校验门控的修复环。
- 多信号：确定性锚点（抓数字/标识符错）＋ VL 影像重读（抓布局/语义错）。
- Abstention＋不对称成本：高价值锚点（金额/标识符/行积）仍挂 → abstain 待人工；
  仅低价值锚点（序号/日期形态）挂 → partial 降级保留＋标注。
- Durable：回执 sidecar＋manifest input_version 登记（runner 落盘），resume 不覆盖。

通用锚点族（agent 按 doc_type 裁量选适用锚点，--anchor-plan 给绑定/枚举/单调性；
缺省 auto 模式按结构信号自动绑定，代码不写死任何项目词）：
  total_sum     合计==分项和（含大写金额==小写合计）
  id_checksum   标识符校验位（身份证 GB 11643 加权模 11＋出生日期合法）
  sequence      序号单调连续（1..N 无跳）
  row_product   行内派生等式（单价/标准 × 数量/时间 == 金额）
  numeric_sane  量纲范围（数字可解析、无前导零垃圾、金额列非负）
  date_sane     日期形态合法（可选单调，plan 驱动）
  enum          枚举合理（plan 驱动：列值 ∈ 给定集合）

本模块不做网络请求的发起方：重提 VL 调用经 vl_fn 注入（缺省惰性包装
extract_vl.call_vl，避免循环导入）；测试可注入假 vl_fn 零网络跑全环。
"""
from __future__ import annotations

import json
import logging
import re
from dataclasses import dataclass, field, replace
from datetime import datetime
from pathlib import Path

import pymupdf

logger = logging.getLogger(__name__)

QUALITY_SCHEMA = "extract-quality/v1"

# 高价值锚点族：仍挂 → abstain 待人工（不落垃圾冒充干净）；
# 其余（sequence/date_sane/enum 缺省）低价值：仍挂 → partial 降级保留＋标注。
HIGH_VALUE_FAMILIES = ("total_sum", "id_checksum", "row_product", "numeric_sane")

# 合计行通用词（会计通用词汇，非项目词）
_TOTAL_WORDS = ("合计", "总计", "小计", "累计")
_SUBTOTAL_WORDS = ("小计",)

_FW_DIGITS = str.maketrans("０１２３４５６７８９．，", "0123456789.,")
_WS_RE = re.compile(r"\s+")

# ---------------------------------------------------------------- 数值工具


def parse_number(s: str) -> float | None:
    """单元格 → 数值（容忍千分位/全角/货币符/单位「元」；非纯数值返回 None）。"""
    if not isinstance(s, str):
        return None
    t = _WS_RE.sub("", s).translate(_FW_DIGITS)
    t = t.replace(",", "").replace("￥", "").replace("¥", "")
    t = re.sub(r"(元|圆|人民币|RMB)$", "", t, flags=re.I)
    if re.fullmatch(r"-?\d+(\.\d+)?", t):
        return float(t)
    return None


def looks_numeric(s: str) -> bool:
    """数字意图格：≥2 个数字且数字占比 ≥70%（抓「00000/2000」类垃圾格）。"""
    if not isinstance(s, str):
        return False
    t = _WS_RE.sub("", s)
    digits = sum(c.isdigit() for c in t)
    return digits >= 2 and digits / max(1, len(t)) >= 0.7


def leading_zero_anomaly(s: str) -> bool:
    """前导零多位整数（00000/00021000）＝OCR 垃圾信号；纯 0/0.x 不算。"""
    t = _WS_RE.sub("", s).translate(_FW_DIGITS).replace(",", "")
    t = re.sub(r"(元|圆)$", "", t)
    return bool(re.fullmatch(r"-?0\d+(\.\d+)?", t))


_CN_DIGITS = {"零": 0, "壹": 1, "贰": 2, "两": 2, "叁": 3, "肆": 4,
              "伍": 5, "陆": 6, "柒": 7, "捌": 8, "玖": 9}
_CN_UNITS = {"拾": 10, "佰": 100, "仟": 1000}
_CN_BIG = {"万": 10 ** 4, "亿": 10 ** 8}
_CN_AMOUNT_RE = re.compile(r"[零壹贰叁肆伍陆柒捌玖两拾佰仟万亿圆元角分整正]{4,}")


def cn_amount_to_number(s: str) -> float | None:
    """人民币大写金额 → 数值（壹拾伍万伍仟捌佰玖拾元整 → 155890.0）。

    只解析连续大写段；无大写数字字符返回 None（不编造）。
    """
    if not isinstance(s, str):
        return None
    m = _CN_AMOUNT_RE.search(s)
    if not m:
        return None
    t = m.group(0)
    if not any(c in _CN_DIGITS for c in t):
        return None
    total = 0.0
    section = 0
    num = 0
    for c in t:
        if c in _CN_DIGITS:
            num = _CN_DIGITS[c]
        elif c in _CN_UNITS:
            section += (num if num else 1) * _CN_UNITS[c]
            num = 0
        elif c in _CN_BIG:
            section = (section + num) * _CN_BIG[c]
            total += section
            section = 0
            num = 0
        elif c in ("元", "圆"):
            total += section + num
            section = 0
            num = 0
        elif c == "角":
            total += num * 0.1
            num = 0
        elif c == "分":
            total += num * 0.01
            num = 0
        elif c in ("整", "正"):
            continue
        else:
            return None
    total += section + num
    return round(total, 2) if total else None


# 身份证 GB 11643 加权模 11
_ID_WEIGHTS = (7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2)
_ID_CHECKMAP = "10X98765432"
_ID_RE = re.compile(r"\d{17}[\dX]")
_ID_CAND_RE = re.compile(r"[0-9Xx]{15,20}")


def id18_valid(s: str) -> tuple[bool, str]:
    """18 位身份证：形态＋出生日期＋加权模 11 校验位。返回 (ok, reason)。"""
    t = _WS_RE.sub("", s).translate(_FW_DIGITS).upper()
    if not _ID_RE.fullmatch(t):
        return False, f"非18位合法形态(len={len(t)})"
    try:
        y, mo, d = int(t[6:10]), int(t[10:12]), int(t[12:14])
        if not (1900 <= y <= 2100):
            return False, f"出生年份越界({y})"
        datetime(y, mo, d)
    except ValueError:
        return False, "出生日期非法"
    want = _ID_CHECKMAP[sum(int(c) * w for c, w in zip(t[:17], _ID_WEIGHTS)) % 11]
    if t[17] != want:
        return False, f"校验位不符(期望{want})"
    return True, ""


# ---------------------------------------------------------------- 表格提取

_TABLE_RE = re.compile(r"<table\b[^>]*>.*?</table>", re.S | re.I)
_TR_RE = re.compile(r"<tr\b[^>]*>(.*?)</tr>", re.S | re.I)
_CELL_RE = re.compile(r"<t([dh])\b([^>]*)>(.*?)</t[dh]>", re.S | re.I)
_TAG_RE = re.compile(r"<[^>]+>")
_ROWSPAN_RE = re.compile(r"rowspan\s*=\s*[\"']?(\d+)", re.I)
_COLSPAN_RE = re.compile(r"colspan\s*=\s*[\"']?(\d+)", re.I)


def _cell_text(html_frag: str) -> str:
    from html import unescape
    return unescape(_TAG_RE.sub("", html_frag)).strip()


def _expand_grid(rows: list[list[tuple[str, int, int]]]) -> list[list[str]]:
    """rowspan/colspan 展开成矩形网格（被合并覆盖的格填空串，只认原点格文本）。"""
    occupied: dict[tuple[int, int], str] = {}
    for r, cells in enumerate(rows):
        c = 0
        for text, rs, cs in cells:
            while (r, c) in occupied:
                c += 1
            for dr in range(max(1, rs)):
                for dc in range(max(1, cs)):
                    occupied[(r + dr, c + dc)] = text if (dr == 0 and dc == 0) else ""
            c += max(1, cs)
    if not occupied:
        return []
    width = max(c for _, c in occupied) + 1
    nrows = max(r for r, _ in occupied) + 1
    return [[occupied.get((r, c), "") for c in range(width)] for r in range(nrows)]


@dataclass
class Table:
    index: int                 # md 中第几个 <table>（0-based）
    html: str                  # 原始 html 块
    start: int                 # md 字符区间（替换定位用）
    end: int
    grid: list[list[str]] = field(default_factory=list)
    header_row: int | None = None
    data_rows: list[int] = field(default_factory=list)
    total_rows: list[int] = field(default_factory=list)
    page: int | None = None    # 页定位（middle_json 可得时；否则 None）
    row_spans: list[int] = field(default_factory=list)  # 逐行原始 colspan 宽（残行判定）

    @property
    def header(self) -> list[str]:
        return self.grid[self.header_row] if self.header_row is not None else []

    def col_cells(self, c: int) -> list[tuple[int, str]]:
        return [(r, self.grid[r][c]) for r in self.data_rows
                if c < len(self.grid[r]) and self.grid[r][c].strip()]


def _classify_rows(grid: list[list[str]]) -> tuple[int | None, list[int], list[int]]:
    """行分类：表头行（首个 ≥2 非空且含文字的行）/合计行/数据行。"""
    header_row = None
    total_rows, data_rows = [], []
    for r, row in enumerate(grid):
        nonempty = [c for c in row if c.strip()]
        if not nonempty:
            continue
        joined = "".join(nonempty)
        if any(w in joined for w in _TOTAL_WORDS):
            total_rows.append(r)
            continue
        if header_row is None and len(nonempty) >= 2 and re.search(r"[\u4e00-\u9fffA-Za-z]", joined):
            header_row = r
            continue
        data_rows.append(r)
    return header_row, data_rows, total_rows


def extract_tables(md: str) -> list[Table]:
    """markdown 里的 HTML 表格 → Table 列表（MinerU/paddle-vl 均产 HTML 表格）。"""
    tables = []
    for i, m in enumerate(_TABLE_RE.finditer(md)):
        html = m.group(0)
        rows = []
        for tr in _TR_RE.finditer(html):
            cells = []
            for cm in _CELL_RE.finditer(tr.group(1)):
                attrs = cm.group(2)
                rs = _ROWSPAN_RE.search(attrs)
                cs = _COLSPAN_RE.search(attrs)
                cells.append((_cell_text(cm.group(3)),
                              int(rs.group(1)) if rs else 1,
                              int(cs.group(1)) if cs else 1))
            rows.append(cells)
        grid = _expand_grid(rows)
        h, d, t = _classify_rows(grid)
        spans = [sum(cs for _, _, cs in cells) for cells in rows]
        tables.append(Table(i, html, m.start(), m.end(), grid, h, d, t,
                            row_spans=spans))
    return tables


def table_blocks_from_middle_json(mj: dict | None) -> list[dict]:
    """middle_json 表格块 → [{page,bbox}]（页定位候选；hybrid 无 mj 返回 []）。"""
    out = []
    if not isinstance(mj, dict):
        return out
    for pg in mj.get("pdf_info") or []:
        page = (pg.get("page_idx") or 0) + 1
        for blk in pg.get("para_blocks") or []:
            if blk.get("type") == "table":
                out.append({"page": page, "bbox": blk.get("bbox")})
    return out


# ---------------------------------------------------------------- 锚点族

@dataclass
class AnchorResult:
    family: str
    ok: bool
    severity: str              # high / low
    checked: int               # 实际校验的格/行/列数（0=不适用）
    failures: list[dict] = field(default_factory=list)
    more: int = 0              # 截断外另有 N 条

    def to_json(self) -> dict:
        d = {"family": self.family, "ok": self.ok, "severity": self.severity,
             "checked": self.checked, "failures": self.failures}
        if self.more:
            d["more_failures"] = self.more
        return d


_MAX_FAILURES = 20


def _result(family: str, severity: str, checked: int,
            failures: list[dict]) -> AnchorResult:
    return AnchorResult(family, not failures, severity, checked,
                        failures[:_MAX_FAILURES], max(0, len(failures) - _MAX_FAILURES))


def _col_by_header(table: Table, pattern: str) -> int | None:
    for c, h in enumerate(table.header):
        if h and re.search(pattern, h):
            return c
    return None




def anchor_total_sum(table: Table) -> list[AnchorResult]:
    """合计==分项和；大写金额==同格/同行小写合计。硬等式，容差 0.01。"""
    results = []
    failures: list[dict] = []
    checked = 0
    subtotals = [r for r in table.total_rows
                 if any(w in "".join(table.grid[r]) for w in _SUBTOTAL_WORDS)]
    for tr in table.total_rows:
        row = table.grid[tr]
        is_sub = any(w in "".join(row) for w in _SUBTOTAL_WORDS)
        if is_sub:
            prev = max([r for r in table.total_rows if r < tr] or [-1])
            items = [r for r in table.data_rows if prev < r < tr]
        elif subtotals:
            items = subtotals
        else:
            items = table.data_rows
        for c, cell in enumerate(row):
            tv = parse_number(cell)
            if tv is None:
                continue
            vals = [parse_number(table.grid[r][c]) for r in items
                    if c < len(table.grid[r])]
            vals = [v for v in vals if v is not None]
            if len(vals) < 2:
                continue
            checked += 1
            s = round(sum(vals), 2)
            if abs(s - tv) > 0.01:
                failures.append({"row": tr, "col": c, "value": cell[:40],
                                 "expected": s, "reason": "合计≠分项和"})
        # 大写金额 vs 同行/同格小写
        for c, cell in enumerate(row):
            cn = cn_amount_to_number(cell)
            if cn is None:
                continue
            nums = [parse_number(x) for x in row]
            nums = [v for v in nums if v is not None]
            # 混合格（「人民币 1558 元 …大写…」）：小写数字嵌在同格也要比
            nums.extend(float(x) for x in re.findall(r"\d+(?:\.\d+)?", cell))
            if not nums:
                continue
            checked += 1
            if not any(abs(cn - v) <= 0.01 for v in nums):
                failures.append({"row": tr, "col": c, "value": cell[:60],
                                 "expected": nums, "reason": "大写金额≠小写合计"})
    if checked:
        results.append(_result("total_sum", "high", checked, failures))
    return results


def anchor_id_checksum(table: Table) -> list[AnchorResult]:
    """标识符校验位列：身份证 GB 11643（形态＋出生日期＋加权模 11）。

    列绑定：表头含「身份证/证件号」，或该列 ≥40% 数据格为长数字串（≥2 格）。
    垃圾串（长度不对/校验位错）逐格记失败——高置信 OCR 错也逃不过。
    """
    failures: list[dict] = []
    checked = 0
    ncols = max((len(r) for r in table.grid), default=0)
    header_cols = {c for c, h in enumerate(table.header)
                   if h and re.search(r"身份证|证件号", h)}
    for c in range(ncols):
        # 全行扫描（含表头行）：OCR 崩塌表常把标识符串挤进首行
        cells = [(r, table.grid[r][c]) for r in range(len(table.grid))
                 if r not in table.total_rows and c < len(table.grid[r])
                 and table.grid[r][c].strip()]
        if not cells:
            continue
        cands = [(r, v) for r, v in cells
                 if _ID_CAND_RE.fullmatch(_WS_RE.sub("", v).translate(_FW_DIGITS))]
        density = len(cands) / len(cells)
        if c not in header_cols and not (len(cands) >= 2 and density >= 0.4):
            continue
        for r, v in cells:
            t = _WS_RE.sub("", v).translate(_FW_DIGITS)
            if c in header_cols and r != table.header_row \
                    and not _ID_CAND_RE.fullmatch(t):
                checked += 1
                failures.append({"row": r, "col": c, "value": v[:40],
                                 "reason": "证件列非标识符形态"})
                continue
            if not _ID_CAND_RE.fullmatch(t):
                continue
            checked += 1
            ok, reason = id18_valid(t)
            if not ok:
                failures.append({"row": r, "col": c, "value": v[:40], "reason": reason})
    # 行向兜底：OCR 崩塌/转置表把标识符横摊在一行（列密度失效），
    # 行内 ≥3 个候选且密度 ≥40% 同样逐格校验（通用结构信号，零项目词）。
    seen = {(f["row"], f["col"]) for f in failures}
    for r in range(len(table.grid)):
        if r in table.total_rows:
            continue
        row = table.grid[r]
        cells = [(c, v) for c, v in enumerate(row) if v.strip()]
        cands = [(c, v) for c, v in cells
                 if _ID_CAND_RE.fullmatch(_WS_RE.sub("", v).translate(_FW_DIGITS))]
        if len(cands) < 3 or len(cands) / len(cells) < 0.4:
            continue
        for c, v in cands:
            t = _WS_RE.sub("", v).translate(_FW_DIGITS)
            ok, reason = id18_valid(t)
            checked += 1
            if not ok and (r, c) not in seen:
                failures.append({"row": r, "col": c, "value": v[:40], "reason": reason})
    return [_result("id_checksum", "high", checked, failures)] if checked else []


def anchor_sequence(table: Table) -> list[AnchorResult]:
    """序号列 1..N 连续无跳（表头绑定或首列小整数密度 ≥80%）。"""
    col = _col_by_header(table, r"序号|编号|项次|顺序号|^No\.?$|^#$")
    if col is None and table.data_rows:
        cells = table.col_cells(0)
        ints = [(r, parse_number(v)) for r, v in cells]
        small = [(r, v) for r, v in ints if v is not None and v == int(v) and 0 < v <= 10000]
        if cells and len(small) / len(cells) >= 0.8 and len(small) >= 2:
            col = 0
    if col is None:
        return []
    failures = []
    checked = 0
    prev = None
    for r, v in table.col_cells(col):
        n = parse_number(v)
        if n is None or n != int(n):
            continue
        checked += 1
        n = int(n)
        if prev is not None and n != prev + 1:
            if n == 1:
                prev = 1  # 回到 1 = 多段表合并的新段起点（通用形态），不算跳号
                continue
            failures.append({"row": r, "col": col, "value": v[:20],
                             "expected": prev + 1, "reason": "序号跳号/乱序"})
        prev = n
    return [_result("sequence", "low", checked, failures)] if checked else []


_RATE_PAT = r"单价|标准|费率|工资|薪酬|月费"
_QTY_PAT = r"数量|月数|时间|工时|天数|人数|用量"
_AMT_PAT = r"金额|费用|小计|价款|报酬"


def anchor_row_product(table: Table) -> list[AnchorResult]:
    """行内派生等式：单价/标准 × 数量/时间 == 金额（容差 1 元，取整舍入）。"""
    rc = _col_by_header(table, _RATE_PAT)
    qc = _col_by_header(table, _QTY_PAT)
    # 金额列排除已绑定的单价/数量列（「费用标准」类表头双匹配时取独立金额列）
    ac = None
    for c, h in enumerate(table.header):
        if h and c not in (rc, qc) and re.search(_AMT_PAT, h):
            ac = c
            break
    if rc is None or qc is None or ac is None:
        return []
    failures = []
    checked = 0
    hw = table.row_spans[table.header_row] if table.header_row is not None else None
    for r in table.data_rows:
        row = table.grid[r]
        # 残行（原始 colspan 宽≠表头宽）列对齐不可信，跳过防错位假阳
        if hw is not None and table.row_spans[r] != hw:
            continue
        if max(rc, qc, ac) >= len(row):
            continue
        rate, qty, amt = (parse_number(row[rc]), parse_number(row[qc]),
                          parse_number(row[ac]))
        if rate is None or qty is None or amt is None:
            continue
        checked += 1
        if abs(rate * qty - amt) > 1.0:
            failures.append({"row": r, "col": ac, "value": row[ac][:30],
                             "expected": round(rate * qty, 2),
                             "reason": "单价×数量≠金额"})
    return [_result("row_product", "high", checked, failures)] if checked else []


def anchor_numeric_sane(table: Table) -> list[AnchorResult]:
    """量纲范围：数字意图格必须可解析、无前导零垃圾；金额/单价列非负。"""
    failures = []
    checked = 0
    ncols = max((len(r) for r in table.grid), default=0)
    for c in range(ncols):
        cells = table.col_cells(c)
        if len(cells) < 2:
            continue
        parsed = sum(1 for _, v in cells if parse_number(v) is not None)
        if parsed / len(cells) < 0.6:
            continue
        h = table.header[c] if c < len(table.header) else ""
        money = bool(h and re.search(_AMT_PAT + r"|" + _RATE_PAT, h))
        for r, v in cells:
            t = _WS_RE.sub("", v).translate(_FW_DIGITS)
            # 非纯数值意图格交给各自锚点族：标识符/日期/编号段（电话/区间）
            if _ID_CAND_RE.fullmatch(t) or _DATE_PAT.search(v) \
                    or re.search(r"\d\s*[-/—]\s*\d", v):
                continue
            if not looks_numeric(v):
                continue
            checked += 1
            n = parse_number(v)
            if n is None:
                failures.append({"row": r, "col": c, "value": v[:30],
                                 "reason": "数字格不可解析"})
            elif leading_zero_anomaly(v):
                failures.append({"row": r, "col": c, "value": v[:30],
                                 "reason": "前导零垃圾(OCR)"})
            elif money and n < 0:
                failures.append({"row": r, "col": c, "value": v[:30],
                                 "reason": "金额列负值"})
    if not checked:
        return []
    return [_result("numeric_sane", "high", checked, failures)]


_DATE_PAT = re.compile(r"(\d{4})\s*[-/年.．]\s*(\d{1,2})\s*[-/月.．]\s*(\d{1,2})")


def anchor_date_sane(table: Table, monotonic_cols: list[int] | None = None) -> list[AnchorResult]:
    """日期形态合法（真实日期、年份 1900-2100）；单调性 plan 驱动。"""
    failures = []
    checked = 0
    ncols = max((len(r) for r in table.grid), default=0)
    mono = set(monotonic_cols or [])
    for c in range(ncols):
        cells = table.col_cells(c)
        if len(cells) < 2:
            continue
        h = table.header[c] if c < len(table.header) else ""
        hits = [(r, v, _DATE_PAT.search(v)) for r, v in cells]
        dated = [(r, v, m) for r, v, m in hits if m]
        if not (h and "日期" in h) and len(dated) / len(cells) < 0.6:
            continue
        prev = None
        for r, v, m in hits:
            if not m:
                if h and "日期" in h and v.strip():
                    checked += 1
                    failures.append({"row": r, "col": c, "value": v[:30],
                                     "reason": "日期列不可解析"})
                continue
            checked += 1
            y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
            try:
                if not (1900 <= y <= 2100):
                    raise ValueError("year")
                dt = datetime(y, mo, d)
            except ValueError:
                failures.append({"row": r, "col": c, "value": v[:30],
                                 "reason": "非法日期"})
                continue
            if c in mono:
                if prev is not None and dt < prev:
                    failures.append({"row": r, "col": c, "value": v[:30],
                                     "reason": "日期倒序"})
                prev = dt
    return [_result("date_sane", "low", checked, failures)] if checked else []


def anchor_enum(table: Table, enum_bindings: dict) -> list[AnchorResult]:
    """枚举合理（plan 驱动）：{表头关键词: [允许值]}，列值 ∈ 集合。"""
    failures = []
    checked = 0
    for key, allowed in (enum_bindings or {}).items():
        col = _col_by_header(table, re.escape(str(key)))
        if col is None:
            continue
        allowed_set = {str(a) for a in allowed}
        for r, v in table.col_cells(col):
            checked += 1
            if _WS_RE.sub("", v) not in {_WS_RE.sub("", a) for a in allowed_set}:
                failures.append({"row": r, "col": col, "value": v[:30],
                                 "reason": f"枚举外值(允许{sorted(allowed_set)[:8]})"})
    return [_result("enum", "low", checked, failures)] if checked else []


AUTO_FAMILIES = ("total_sum", "id_checksum", "sequence", "row_product",
                 "numeric_sane", "date_sane")


def validate_table(table: Table, plan_entry: dict | None = None) -> dict:
    """逐表确定性校验 V(ẑ)（Maker-Checker 的 Checker，非 LLM 自评）。

    plan_entry（agent 裁量）：anchors 选族 / enum 绑定 / monotonic_columns /
    severity 覆盖；缺省 auto 全族按结构信号自动绑定。
    """
    plan_entry = plan_entry or {}
    families = plan_entry.get("anchors") or list(AUTO_FAMILIES)
    results: list[AnchorResult] = []
    for fam in families:
        if fam == "total_sum":
            results.extend(anchor_total_sum(table))
        elif fam == "id_checksum":
            results.extend(anchor_id_checksum(table))
        elif fam == "sequence":
            results.extend(anchor_sequence(table))
        elif fam == "row_product":
            results.extend(anchor_row_product(table))
        elif fam == "numeric_sane":
            results.extend(anchor_numeric_sane(table))
        elif fam == "date_sane":
            results.extend(anchor_date_sane(table, plan_entry.get("monotonic_columns")))
        elif fam == "enum":
            results.extend(anchor_enum(table, plan_entry.get("enum")))
    sev_override = plan_entry.get("severity") or {}
    for res in results:
        if res.family in sev_override:
            res.severity = sev_override[res.family]
    failed = [r for r in results if not r.ok]
    failed_high = [r.family for r in failed if r.severity == "high"]
    failed_low = [r.family for r in failed if r.severity == "low"]
    low_conf = []
    for res in failed:
        for f in res.failures:
            low_conf.append({"table": table.index, "family": res.family,
                             "row": f.get("row"), "col": f.get("col"),
                             "value": f.get("value", ""), "reason": f.get("reason", "")})
    checked = sum(r.checked for r in results)
    return {
        "table": table.index,
        "page": table.page,
        "header_hint": " | ".join(h for h in table.header if h)[:80],
        "checked": checked,
        "passed": not failed,
        "status": ("no_anchors" if checked == 0 else
                   "passed" if not failed else
                   "abstain" if failed_high else "partial"),
        "failed_high": failed_high,
        "failed_low": failed_low,
        "anchors": [r.to_json() for r in results],
        "low_confidence_fields": low_conf[:50],
    }


# ---------------------------------------------------------------- VL 重提环

REPAIR_PROMPT = """你是文档表格转录助手。所给图像是扫描文档的渲染页（可能已旋转校正）。请在图像中定位与下方"待重提表格"对应的表格（原提取可能乱码/残缺，按布局与内容对应；一张图上可能有多张同源表），把它的完整内容逐字准确转录出来。
只输出 JSON，不要输出其他文字，格式：
{"found": true, "page": 1, "tables": [{"title": "表标题（无则空串）", "html": "<table><tr><td>…</td></tr></table>"}]}
要求：
- html 用 <tr><td> 还原行列，合并格可用 rowspan/colspan；
- 数字、身份证号、日期、金额逐字符忠于图像，不得编造、不得补全、不得四舍五入；
- 多张表分别输出；找不到对应表格时输出 {"found": false, "page": 0, "tables": []}。
待重提表格（原提取，可能乱码）：
"""


def render_pages(path: str | Path, pages: list[int], dpi: int,
                 rotation: int = 0) -> list[bytes]:
    """渲染指定页（1-based）为 PNG；rotation ∈ 0/90/180/270（扫描件旋转校正）。

    图片文件按单页处理（pymupdf 可开图片）。原件只读。
    """
    doc = pymupdf.open(str(path))
    try:
        mat = pymupdf.Matrix(dpi / 72.0, dpi / 72.0)
        if rotation:
            mat = mat.prerotate(rotation)
        out = []
        total = doc.page_count
        for p in pages:
            if 1 <= p <= total:
                out.append(doc[p - 1].get_pixmap(matrix=mat, alpha=False).tobytes("png"))
        return out
    finally:
        doc.close()


def _page_size(path: str | Path) -> tuple[float, float]:
    doc = pymupdf.open(str(path))
    try:
        r = doc[0].rect
        return r.width, r.height
    finally:
        doc.close()


def _round_strategies(cfg, landscape: bool) -> list[tuple[int, int]]:
    """有界轮次策略 (dpi, rotation)：横版页先试旋转（竖表横扫是常见垃圾源），
    竖版页先试高 dpi 原向。通用形态信号，零项目词。"""
    base = cfg.extract_quality_dpi
    rots = (90, 270, 0) if landscape else (0, 90, 270)
    dpis = (base, base + 40, base + 60)
    n = max(1, cfg.extract_quality_max_rounds)
    return [(dpis[i % 3], rots[i % 3]) for i in range(n)]


def _default_vl(png_pages: list[bytes], prompt: str, cfg):
    """缺省 VL 调用（惰性导入 extract_vl 避免循环导入）。

    private key 回退链：cfg.api_key（AUDIT_API_KEY 环境变量）> l2_private_api_key
    （pi models.json，同一集团平台）。引擎由重提链逐步指定（auto 链在
    repair_table 内编排：private→mineru-vlm→glm，请求级失败才换引擎）。
    """
    from . import extract_vl as ev
    engine = cfg.extract_quality_engine
    c = cfg
    if engine == "private" and not c.api_key and c.l2_private_api_key:
        c = replace(c, api_key=c.l2_private_api_key,
                    api_base=c.l2_private_api_base or c.api_base)
    return ev.call_vl(png_pages, c, prompt, engine)


def _hub_repair(path: Path, pages: list[int], dpi: int, rotation: int, cfg):
    """mineru-vlm 重提通道：候选页高 dpi/旋转渲染 → 单/多页 PDF → hub
    vlm-auto-engine 独立 VL 重读（与首选 hybrid 解析引擎盲区不重合）。

    hub 不可达/空结果抛 RuntimeError（由重提链换引擎或记轮次）。
    """
    import tempfile
    from . import extract_vl as ev
    hub = ev._load_mineru_hub()
    doc = pymupdf.open(str(path))
    out = pymupdf.open()
    try:
        mat = pymupdf.Matrix(dpi / 72.0, dpi / 72.0)
        if rotation:
            mat = mat.prerotate(rotation)
        for p in pages:
            if 1 <= p <= doc.page_count:
                pix = doc[p - 1].get_pixmap(matrix=mat, alpha=False)
                w, h = pix.width * 72.0 / dpi, pix.height * 72.0 / dpi
                pg = out.new_page(width=w, height=h)
                pg.insert_image(pymupdf.Rect(0, 0, w, h), pixmap=pix)
        if not out.page_count:
            raise RuntimeError("mineru-vlm 重提渲染零页")
        with tempfile.TemporaryDirectory(prefix="eq_repair_") as td:
            fp = Path(td) / "repair.pdf"
            out.save(str(fp))
            r = hub.parse_file(str(fp), backend="vlm-auto-engine")
    finally:
        out.close()
        doc.close()
    if not r.get("ok"):
        raise RuntimeError(f"mineru-vlm 重提失败: {str(r.get('error', ''))[:150]}")
    tables = extract_tables(r.get("md", ""))
    return {"found": bool(tables), "page": pages[0] if len(pages) == 1 else 0,
            "tables": [{"title": "", "html": t.html} for t in tables]}


_ENGINE_CHAINS = {"private": ("private",), "glm": ("glm",),
                  "mineru-vlm": ("mineru-vlm",),
                  "auto": ("private", "mineru-vlm", "glm")}

def _candidate_pages(table: Table, tables: list[Table],
                     table_blocks: list[dict], path: Path) -> list[int]:
    """重提页定位：middle_json 表格块页（数对齐按 index，否则并集）> 全部页。"""
    if table_blocks:
        if len(table_blocks) == len(tables) and table.page:
            return [table.page]
        return sorted({b["page"] for b in table_blocks if b.get("page")})
    doc = pymupdf.open(str(path))
    try:
        return list(range(1, doc.page_count + 1))
    finally:
        doc.close()


def repair_table(path: Path, table: Table, tables: list[Table],
                 table_blocks: list[dict], cfg, plan_entry: dict | None,
                 vl_fn=None, hub_fn=None,
                 chain_state: dict | None = None) -> tuple[str | None, list[dict], list[dict]]:
    """VL 重提有界环（POLARIS validator-gated repair）。

    返回 (替换 html 或 None, 轮次日志, 最优候选逐表 verdict)。
    每轮：高 dpi/旋转渲染候选页 → VL 转录 → 同一确定性校验再验；
    全过（且至少一表有锚点信号）才接受。请求失败记轮次继续，不悄悄重跑。
    """
    vl_fn = vl_fn or _default_vl
    hub_fn = hub_fn or _hub_repair
    chain_state = chain_state if chain_state is not None else {}
    pages = _candidate_pages(table, tables, table_blocks, path)
    try:
        w, h = _page_size(path)
        landscape = w > h
    except Exception:
        landscape = False
    rounds = []
    best_htmls: list[str] | None = None
    best_key = None
    best_verdicts: list[dict] = []
    prompt = REPAIR_PROMPT + table.html[:1200]
    for i, (dpi, rot) in enumerate(_round_strategies(cfg, landscape), start=1):
        log: dict = {"round": i, "dpi": dpi, "rotation": rot, "pages": pages}
        try:
            new_tables: list[dict] = []
            cur_htmls: list[str] = []
            chain_errs: list[str] = []
            resp = None
            # 引擎链：请求级失败才换引擎；found=False 是有效响应（进下一轮）
            for eng in _ENGINE_CHAINS[cfg.extract_quality_engine]:
                if chain_state.get(eng):
                    continue  # 本次闸调用内该引擎已请求失败（熔断，留痕于首轮）
                try:
                    if eng == "mineru-vlm":
                        resp = hub_fn(path, pages, dpi, rot, cfg)
                    else:
                        pngs = render_pages(path, pages, dpi, rot)
                        if not pngs:
                            raise RuntimeError("渲染零页")
                        c = replace(cfg, extract_quality_engine=eng,
                                    retries=min(cfg.retries, 1),
                                    timeout=min(cfg.timeout, 150))
                        batches = [(pages[j:j + cfg.max_pages_per_request],
                                    pngs[j:j + cfg.max_pages_per_request])
                                   for j in range(0, len(pngs), cfg.max_pages_per_request)]
                        merged: dict = {"found": False, "tables": []}
                        for bp, bt in batches:
                            batch_prompt = prompt + f"\n（本批图像依次对应文档第 {bp} 页）"
                            r = vl_fn(bt, batch_prompt, c)
                            if isinstance(r, dict) and r.get("found"):
                                merged["found"] = True
                                merged["tables"].extend(r.get("tables") or [])
                                if r.get("page"):
                                    merged["page"] = r["page"]
                        resp = merged
                    log["engine"] = eng
                    break
                except Exception as exc:
                    chain_state[eng] = True
                    chain_errs.append(f"{eng}: {type(exc).__name__}: {str(exc)[:120]}")
                    logger.warning("质量重提第%d轮引擎%s请求失败（有界链内换引擎）: %s",
                                   i, eng, str(exc)[:120])
            if resp is None:
                log["error"] = ("; ".join(chain_errs) or
                                "引擎熔断: " + ",".join(
                                    e for e in _ENGINE_CHAINS[cfg.extract_quality_engine]
                                    if chain_state.get(e)))[:300]
                rounds.append(log)
                continue
            if resp.get("found"):
                for t in resp.get("tables") or []:
                    if isinstance(t, dict) and isinstance(t.get("html"), str) \
                            and "<table" in t["html"].lower():
                        new_tables.append(t)
                        cur_htmls.append(t["html"])
                if resp.get("page"):
                    log["vl_page"] = resp["page"]
            log["tables_returned"] = len(new_tables)
            if not new_tables:
                log["error"] = "VL 未定位到表格"
                rounds.append(log)
                continue
            verdicts = []
            for nt in new_tables:
                sub = extract_tables(nt["html"])
                for st in sub:
                    verdicts.append(validate_table(st, plan_entry))
            anchored = [v for v in verdicts if v["checked"] > 0]
            all_pass = bool(anchored) and all(v["passed"] for v in verdicts)
            log["anchors_passed"] = all_pass
            key = (sum(v["passed"] and v["checked"] > 0 for v in verdicts),
                   -sum(len(v["failed_high"]) for v in verdicts),
                   -sum(len(v["failed_low"]) for v in verdicts))
            if best_key is None or key > best_key:
                best_key = key
                best_htmls = [nt["html"] for nt in new_tables]
                best_verdicts = verdicts
            if all_pass:
                log["accepted"] = True
                rounds.append(log)
                return "\n\n".join(cur_htmls), rounds, verdicts
            # 后续轮收窄到 VL 报告的页（有则）
            if log.get("vl_page") and log["vl_page"] in pages:
                pages = [log["vl_page"]]
        except Exception as exc:
            log["error"] = f"{type(exc).__name__}: {str(exc)[:200]}"
            logger.warning("质量重提第%d轮失败（有界继续）: %s: %s",
                           i, Path(path).name, log["error"])
        rounds.append(log)
    return None, rounds, best_verdicts


# ---------------------------------------------------------------- 总闸

def _load_plan(cfg) -> dict:
    p = getattr(cfg, "extract_quality_anchor_plan", "")
    if not p:
        return {}
    try:
        data = json.loads(Path(p).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError) as exc:
        logger.warning("anchor-plan 读取失败（回退 auto）: %s", exc)
        return {}


def _plan_for(plan: dict, table: Table) -> dict | None:
    for entry in plan.get("tables") or []:
        sel = entry.get("select") or {}
        if "index" in sel and sel["index"] == table.index:
            return entry
        hc = sel.get("header_contains")
        if hc and any(hc in h for h in table.header):
            return entry
    return None


def quality_gate(path: str | Path, md: str, meta: dict, cfg,
                 table_blocks: list[dict] | None = None,
                 vl_fn=None, hub_fn=None) -> tuple[str, dict]:
    """提取后逐表自校验＋有界重提＋abstain（每次跑每项目默认行为）。

    返回 (可能修复的 md, 回执)。全部通过的表原文不动（字节不变）；
    修好的表替换＋re-extracted 标记；仍挂的表保留原文＋abstain/partial
    显式标记（不静默落垃圾）。回执由 runner 落 quality/ sidecar＋manifest。
    本函数不因锚点挂而抛异常——提取成功≠质量通过，两者分开留痕。
    """
    path = Path(path)
    table_blocks = table_blocks or []
    tables = extract_tables(md)
    if not tables:
        return md, {"schema": QUALITY_SCHEMA, "status": "no_tables",
                    "tables_total": 0, "re_extracted": False,
                    "repair_rounds_total": 0, "low_confidence_fields": [], "tables": []}
    if len(table_blocks) == len(tables):
        for t, b in zip(tables, table_blocks):
            t.page = b.get("page")
    plan = _load_plan(cfg)
    verdicts = []
    chain_state: dict = {}  # 引擎熔断：本次闸调用内请求失败的引擎不再空等
    replacements: list[tuple[int, int, str]] = []
    rounds_total = 0
    re_extracted = False
    for t in tables:
        pe = _plan_for(plan, t)
        v = validate_table(t, pe)
        if v["passed"] or v["checked"] == 0:
            verdicts.append(v)
            continue
        logger.warning("提取质量锚点挂（表%d high=%s low=%s）→ VL 重提: %s",
                       t.index, v["failed_high"], v["failed_low"], path.name)
        new_html, rounds, best_vs = repair_table(
            path, t, tables, table_blocks, cfg, pe, vl_fn=vl_fn, hub_fn=hub_fn,
            chain_state=chain_state)
        rounds_total += len(rounds)
        v["rounds"] = rounds
        if new_html is not None:
            marker = f"<!-- extract-quality: re-extracted round={len(rounds)} -->\n"
            replacements.append((t.start, t.end, marker + new_html))
            v["status"] = "verified"
            v["passed"] = True
            v["re_extracted"] = True
            v["failed_high"] = []
            v["failed_low"] = []
            v["low_confidence_fields"] = []
            v["sub_verdicts"] = best_vs
            re_extracted = True
        else:
            # 仍挂：保留原文＋显式标记，高价值挂 abstain、仅低价值挂 partial
            v["status"] = "abstain" if v["failed_high"] else "partial"
            v["re_extracted"] = False
            fams = ",".join(v["failed_high"] + v["failed_low"])
            marker = (f"<!-- extract-quality: {v['status']} failed={fams} "
                      f"rounds={len(rounds)} 待人工 -->\n")
            replacements.append((t.start, t.end, marker + t.html))
            if best_vs:
                v["best_candidate_verdicts"] = best_vs
        verdicts.append(v)
    if replacements:
        for start, end, rep in sorted(replacements, reverse=True):
            md = md[:start] + rep + md[end:]
    low_conf: list[dict] = []
    for v in verdicts:
        if v["status"] in ("abstain", "partial"):
            low_conf.extend(v["low_confidence_fields"])
    statuses = {v["status"] for v in verdicts}
    if "abstain" in statuses:
        status = "abstain"
    elif "partial" in statuses:
        status = "partial"
    elif all(v["checked"] == 0 for v in verdicts):
        status = "no_anchors"
    else:
        status = "verified"
    receipt = {
        "schema": QUALITY_SCHEMA,
        "status": status,
        "tables_total": len(tables),
        "tables_checked": sum(1 for v in verdicts if v["checked"] > 0),
        "tables_failed_initial": sum(1 for v in verdicts
                                     if v.get("rounds") is not None),
        "re_extracted": re_extracted,
        "repair_rounds_total": rounds_total,
        "max_rounds": cfg.extract_quality_max_rounds,
        "engine": cfg.extract_quality_engine,
        "low_confidence_fields": low_conf[:100],
        "tables": verdicts,
    }
    return md, receipt


def receipt_summary(receipt: dict, receipt_path: str = "") -> dict:
    """manifest 行用紧凑摘要（全量细节在 quality/ sidecar）。"""
    return {
        "status": receipt.get("status", ""),
        "tables": receipt.get("tables_total", 0),
        "failed_initial": receipt.get("tables_failed_initial", 0),
        "re_extracted": bool(receipt.get("re_extracted")),
        "rounds": receipt.get("repair_rounds_total", 0),
        "low_confidence": len(receipt.get("low_confidence_fields") or []),
        "receipt": receipt_path,
    }


def build_input_version(parser_version: str, source_sha1: str,
                        re_extracted: bool) -> str:
    """manifest inputVersion：解析版本＋源哈希＋质量 schema＋re-extracted 标记。

    resume 认它：同指纹同版本跳过不覆盖；修好的件（re-extracted）版本 bump
    时默认保护不重解析（--reparse-repaired 显式强制）。
    """
    v = f"{parser_version or 'none'}|{source_sha1[:12]}|{QUALITY_SCHEMA}"
    return v + ("|re-extracted" if re_extracted else "")