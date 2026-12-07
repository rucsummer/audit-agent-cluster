# -*- coding: utf-8 -*-
"""gray_check.py — 静默灰错检测（P1 方案第二条；只读，只出"可疑清单"，不出定性）。

为什么要有它
------------
MAESTRO（arXiv 2601.00481，2026）对 12 个多 agent 系统实测：**75.17% 的失败是静默灰错**
——输出看起来对、引用齐全、话也通顺，实际不可用，而且**不报任何错**。
现有 qa-gatekeeper 检查表第 1 项"验证闭环"只打回**裸推断**（无证据又无标注），
没覆盖**伪支撑**：证据位置在、格式像，但内容根本不支持断言。审计语言里这叫"底稿引证不实"。

本工具做形式层广扫（浅而全），与 verifier 的深查（关键数字独立重算）互补，不替代：
  verifier   = 少量、深度、独立重算 → 出 verdict
  gray_check = 大量、浅度、形式匹配 → 出"待 qa 复核"可疑清单，**永不出 verdict**

扫描范围与规则
--------------
A. analysis/issues.json（统一问题记录），逐问题：
   A1 evidence[].path 文件存在性                                     → mid
   A2 evidence[].location 里的 sheet 名（"<sheet> sheet <描述>"格式）在该 xlsx 内存在性 → mid
   A3 amounts[].value 能否在证据里找到该数：先查被引 sheet，再查整簿，再查同目录 csv/parquet
        全都没找到 → mid；但 kind=difference / 标签含"差额·差异·占比·合计"的**计算值**降为 low
        （计算值本就不该在底表里以单元格形态存在，报 mid 是噪音）
   A4 evidenceStatus=verified 但 evidence 为空                        → high
   A5 status ∈ {confirmed, excluded} 但 evidenceStatus ∈ {unverified, insufficient} → high
        （措辞强于证据＝灰错的典型形状；issue_store 的 schema 校验挡一部分，这里做全量兜底）
   A6 review/reportPath 指向的文件不存在                              → mid
B. analysis/lane-reports/*.md：
   B1 路径样 token 存在性（区分文件/目录；占位截断写法与"顶层目录整体缺失"降级处理）
   B2 sheet 引用存在性——**只在同一行内**与该行提到的 xlsx 配对（跨行乱配对会产生假警报）
C. --xlsx-glob 指定的底稿（默认 analysis/S7/*.xlsx）：单元格内路径 token 存在性（C1）、
   同簿 sheet 引用存在性（C2）

分级：high＝状态/证据自相矛盾（必须人看）；mid＝引用位置或数字未落实（需人核）；
      low＝机械不可判或已知无害形态（占位写法/计算值/数据副本不全），只计数与抽样看。
输出：<项目>/analysis/_gray_check/灰错可疑清单_<时间戳>.md + .jsonl（UTF-8）
退出码：0＝无 high（或无 --strict）；1＝--strict 且有 high；2＝环境/用法错。
用法：python tools/gray_check.py <项目目录> [--md-glob G] [--xlsx-glob G] [--strict]
                                          [--json 路径] [--no-write]
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

try:
    import openpyxl
except ImportError:  # pragma: no cover
    openpyxl = None

# "<sheet名> sheet <描述>" —— blind5/试点项目 实测的统一写法
SHEET_REF_RE = re.compile(r'([A-Za-z0-9_\-\u4e00-\u9fff]{2,48})\s+sheet')
# 项目内路径样 token（正斜杠或反斜杠起头都认）
PATH_TOKEN_RE = re.compile(
    r'(?:analysis|data|extracted|project_profile|verification|inputs|programs|journal-drafts)'
    r'[/\\][^\s`"\'）（），。；;|、】\*?<>]{1,180}')
SHEET_LIKE_RE = re.compile(r'\b([A-C]\d{1,2}[a-z]?_[A-Za-z0-9_\u4e00-\u9fff]{1,40}|R\d+-[A-Za-z0-9_\u4e00-\u9fff]{1,40})\b')
# 占位/截断写法：模板占位符、省略号、结尾悬空分隔符
PLACEHOLDER_RE = re.compile(r'[<>…*×{}]|#\d|\.\.\.|[_\-][xX]{2}\b|[xX]{2}[_\-]')
# 计算值线索：带这些词的 label 里的数多为重算/推导值，机械找不到不算异常（降 low）。
# 实测："中级25,000×"、"高级27,000×" 这类乘式 label 首版没识别，把 5 条计算值报成 mid 让人白查。
COMPUTED_HINT_RE = re.compile(r'差额|差异|占比|合计|小计|同比|环比|净额|汇总|上浮|折算|比例|倍数|average|ratio|diff|[×*=]', re.I)
TOL_ABS = 0.005

_WB_CACHE: dict[str, list[str]] = {}
_CELL_CACHE: dict[str, list] = {}


# ---------------------------------------------------------------- 读证据
def resolve(project: Path, p: str) -> Path | None:
    """把 evidence 里的路径解析成真实存在的文件或目录；找不到返回 None。"""
    if not p:
        return None
    # 剥掉 #片段（底稿里普遍用 `路径.xlsx#B3` 表示 sheet 锚点；不剥就会把存在的文件报成断链）
    p = p.strip().strip('`"\'').replace("\\", "/").split("#")[0].strip()
    cands = [Path(p), project / p]
    if not Path(p).is_absolute():
        cands.append(project / Path(p).name)
    for c in cands:
        try:
            if c.exists():
                return c
        except OSError:
            continue
    try:  # 末段模糊匹配（防大小写差异）
        base = Path(p).name
        parent = (project / p).parent
        if parent.is_dir():
            for f in parent.iterdir():
                if f.name.lower() == base.lower():
                    return f
    except OSError:
        pass
    return None


BRACE_RE = re.compile(r'\{([^{}]*)\}')


def norm_token(tok: str) -> tuple[str, str]:
    """规范化单个路径 token。返回 (token, 形态)；形态 ∈ file | dir | placeholder"""
    t = tok.strip().rstrip(".,;:、）)】」》").replace("\\", "/")
    if PLACEHOLDER_RE.search(t):
        return t, "placeholder"
    if t.endswith("/"):
        return t.rstrip("/"), "dir"
    return t, "file"


def expand_token(raw: str) -> list[str]:
    """把报告里的简写路径展开成可逐个核的真路径。

    实测三种简写（blind5 的 21 份 lane 报告里占引用写法的大头）：
      ① 花括号展开：project_profile/{project_brief,open_questions,glossary}.md → 3 条
      ② 全角＋并列：analysis/程序补跑队列_S1.md＋analysis/程序覆盖率_S1.xlsx → 2 条
      ③ 尾随书名号/引号：analysis/程序覆盖率_S1.xlsx」 → 去掉尾符
    不展开就会把这三类误判成"引用断链"（首版实测 26 条 B1 mid 里 18 条是这么来的）。
    注意：半角 + 不切分——它是合法文件名字符（如 data/journal_2023+2024.parquet）。"""
    t = raw.strip().rstrip(".,;:、）)】」》").replace("\\", "/")
    # ④ `底稿_P04.xlsx·01_底稿首页/02_核对层留痕`：· 后是 sheet/区记法，不是路径的一部分
    t = t.split("·")[0]
    out: list[str] = []
    # ⑤ 全角＋与｜都是"并列多个路径"的写法（实测两种都在用）
    for part in [p.strip() for p in re.split(r'[＋｜]', t) if p.strip()]:
        m = BRACE_RE.search(part)
        if not m:
            out.append(part)
            continue
        pre, post = part[:m.start()], part[m.end():]
        opts = [o.strip() for o in m.group(1).split(",") if o.strip()]
        out.extend(pre + o + post for o in opts)
    return [o for o in out if o]


def token_shape(tok: str) -> str:
    """展开后的单条路径的形态：placeholder | dir | file"""
    if PLACEHOLDER_RE.search(tok):
        return "placeholder"
    if tok.endswith("/"):
        return "dir"
    base = tok.rsplit("/", 1)[-1]
    # 散文过滤（实测误报：底稿里写 "extracted/命中文件数 12 件"、"extracted/投标/全量+l1_text"）：
    # ① 只一层斜杠且末段无扩展名 → 不是路径写法；② 末段带半角 + 且无扩展名 → 并列口语，机械不可判
    if "." not in base and (tok.count("/") == 1 or "+" in base):
        return "placeholder"
    return "file"


def top_dir_missing(project: Path, tok: str) -> bool:
    """token 的顶层目录在项目里整个不存在（＝数据未复制/已归档，不是引用写错）。"""
    parts = Path(tok).parts
    if len(parts) < 2:
        return False
    return not (project / parts[0]).exists()


def plus_shorthand(project: Path, tok: str) -> list[str] | None:
    """识别 data/journal_2023+2024.parquet 这类 A+B 并列简写。

    拆开后每个文件都真实存在 → 返回文件名列表；否则 None。
    实测：blind5 的 S1-F2.md 就这么写，两个单文件都在——属引用写法不规范（读者按字面找不到），
    不是断链，故降 low 并给出实际文件名，而不是报 mid 让人白查一遍。"""
    p = Path(tok)
    if "+" not in p.stem:
        return None
    parts = [s for s in p.stem.split("+") if s]
    if len(parts) < 2:
        return None
    # 只剥尾部数字、保留分隔符：journal_2023 → 前缀 journal_（首版用 [\d_]+$ 把下划线也吃了，
    # 拼出 journal2024.parquet 找不到 → 并列简写没识别出来，实测就是这么漏的）
    m = re.search(r'\d+$', parts[0])
    prefix = parts[0][:m.start()] if m else parts[0]
    cands = [str(p.parent / (parts[0] + p.suffix))]
    pdir = project / str(p.parent)
    for seg in parts[1:]:
        c = str(p.parent / (prefix + seg + p.suffix))
        if resolve(project, c) is None and pdir.is_dir():
            # 兜底：前缀推导不中就用 glob 找同目录里带该段的同类型文件
            hits = sorted(pdir.glob(f"*{seg}{p.suffix}"))
            if hits:
                c = str(hits[0].relative_to(project)).replace("\\", "/")
        cands.append(c)
    if all(resolve(project, c) is not None for c in cands):
        return [Path(c).name for c in cands]
    return None


def missing_finding(project: Path, tok: str, shape: str, scope: str, rel: str, rule: str,
                    where_prefix: str = "") -> dict:
    """路径找不到时统一定级：顶层目录整体缺失=low（副本不全）；并列简写=low（写法问题）；其余=mid。"""
    if top_dir_missing(project, tok):
        return {"scope": scope, "level": "low", "issue": "-", "rule": rule,
                "msg": f"{where_prefix}引用 {tok} 的顶层目录在本项目副本里整个不存在（数据未复制/已归档，非引用写错）",
                "where": rel}
    parts = plus_shorthand(project, tok)
    if parts:
        return {"scope": scope, "level": "low", "issue": "-", "rule": rule,
                "msg": f"{where_prefix}引用 {tok} 是并列简写，实际文件为 {'、'.join(parts)}（都在）——建议写全，读者按字面找不到",
                "where": rel}
    # 截断/只写前缀（实测：extracted/_trail_ 、analysis/S4/evidence/p06_ 都是写到一半）：
    # 同目录下有以该名字开头的真实文件 → 属写法截断，不是断链，降 low 并给出真实文件名
    parent, name = (project / tok).parent, Path(tok).name
    if name and parent.is_dir():
        try:
            hits = sorted(p.name for p in parent.iterdir() if p.name.startswith(name))[:4]
        except OSError:
            hits = []
        if hits:
            return {"scope": scope, "level": "low", "issue": "-", "rule": rule,
                    "msg": f"{where_prefix}引用 {tok} 像是被截断/只写了前缀，同目录下以此开头的真实文件：{'、'.join(hits)}",
                    "where": rel}
    return {"scope": scope, "level": "mid", "issue": "-", "rule": rule,
            "msg": f"{where_prefix}引用的{'目录' if shape == 'dir' else '路径'}不存在：{tok}", "where": rel}


def wb_sheets(path: Path) -> list[str] | None:
    key = str(path)
    if key in _WB_CACHE:
        return _WB_CACHE[key]
    if openpyxl is None:
        return None
    try:
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        names = list(wb.sheetnames)
        wb.close()
    except Exception:  # noqa: BLE001
        names = []
    _WB_CACHE[key] = names
    return names


def wb_cells(path: Path, sheet: str | None = None, cap: int = 400000) -> list:
    """取工作簿（或指定 sheet）的单元格值列表；超限即止。"""
    key = f"{path}::{sheet or '*'}"
    if key in _CELL_CACHE:
        return _CELL_CACHE[key]
    vals: list = []
    if openpyxl is None:
        return vals
    try:
        wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
        sheets = [sheet] if (sheet and sheet in wb.sheetnames) else wb.sheetnames
        for sn in sheets:
            for row in wb[sn].iter_rows(values_only=True):
                for v in row:
                    if v is not None:
                        vals.append(v)
                        if len(vals) >= cap:
                            break
                if len(vals) >= cap:
                    break
        wb.close()
    except Exception:  # noqa: BLE001
        vals = []
    _CELL_CACHE[key] = vals
    return vals


def text_of(path: Path, cap: int = 4_000_000) -> str:
    try:
        return path.read_text(encoding="utf-8", errors="replace")[:cap]
    except Exception:  # noqa: BLE001
        return ""


def as_number(v) -> float | None:
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):
        s = v.strip().replace(",", "").replace("，", "")
        s = re.sub(r'(元|人民币|¥|CNY)$', '', s).strip()
        try:
            return float(s)
        except ValueError:
            return None
    return None


def _num_hit(vals: list, num: float) -> bool:
    targets = {num, round(num, 2)}
    for c in vals:
        cn = as_number(c)
        if cn is None:
            continue
        for t in targets:
            if abs(cn - t) <= max(TOL_ABS, abs(t) * 1e-9):
                return True
    return False


def find_number(project: Path, ev_path: str, value, sheet: str | None) -> tuple[str, str]:
    """在证据里找这个数：被引 sheet → 整簿 → 同目录 csv/json/md → parquet。
    返回 (结果, 说明)；结果 ∈ found | found_elsewhere | notfound | unverifiable"""
    num = as_number(value)
    if num is None:
        return "unverifiable", f"金额值非数字（{str(value)[:24]}）"
    real = resolve(project, ev_path)
    if real is None:
        return "unverifiable", "证据文件不存在，无法核数"
    suffix = real.suffix.lower()

    if suffix in (".xlsx", ".xlsm"):
        if sheet:
            cells = wb_cells(real, sheet)
            if cells and _num_hit(cells, num):
                return "found", f"{real.name} 的 {sheet} 内命中"
        all_cells = wb_cells(real, None)
        if not all_cells:
            return "unverifiable", "工作簿读不出单元格（或超上限）"
        if _num_hit(all_cells, num):
            return "found_elsewhere", f"被引 sheet 内没有，但整簿 {real.name} 其它位置有该数（需人确认口径）"
        return "notfound", f"{real.name}" + (f" 的 {sheet}" if sheet else "") + f" 内未找到 {num:,.2f}"

    if suffix in (".csv", ".md", ".txt", ".json", ".jsonl"):
        txt = text_of(real)
        variants = {f"{num:.2f}", f"{num:,.2f}", f"{abs(num):,.2f}", f"{abs(num):.2f}"}
        if float(num).is_integer():
            variants.add(str(int(num)))
        for v in variants:
            if v and v in txt:
                return "found", f"文本内命中 {v}"
        return "notfound", f"{real.name} 文本内未找到 {num:,.2f}"

    if suffix == ".parquet":
        try:
            import pandas as pd  # noqa: PLC0415
            df = pd.read_parquet(real)
        except Exception:  # noqa: BLE001
            return "unverifiable", "parquet 需 pandas/pyarrow，本机不可读"
        for col in df.columns:
            try:
                s = pd.to_numeric(df[col], errors="coerce")
            except Exception:  # noqa: BLE001
                continue
            if s.notna().any() and bool((s.sub(num).abs() <= max(TOL_ABS, abs(num) * 1e-9)).any()):
                return "found", f"parquet 列 {col} 命中"
        return "notfound", f"{real.name} 各数值列未找到 {num:,.2f}"

    return "unverifiable", f"证据类型 {suffix} 不支持机械核数"


def sibling_number_search(project: Path, ev_path: str, num: float) -> str | None:
    """证据文件里没有时，退一步在同目录的 csv/json/md/parquet 里找（常见：底表引 parquet 产物）。"""
    real = resolve(project, ev_path)
    if real is None:
        return None
    for sib in sorted(real.parent.iterdir()) if real.parent.is_dir() else []:
        if sib == real or sib.suffix.lower() not in (".csv", ".json", ".jsonl", ".md", ".txt", ".parquet"):
            continue
        res, _ = find_number(project, str(sib.relative_to(project)) if sib.is_relative_to(project) else str(sib),
                             num, None)
        if res == "found":
            return sib.name
    return None


# ---------------------------------------------------------------- A：统一问题记录
def check_issues(project: Path) -> tuple[list[dict], dict]:
    f: list[dict] = []
    stats = {"issues": 0, "evidence": 0, "amounts": 0, "amounts_found": 0}
    p = project / "analysis" / "issues.json"
    if not p.is_file():
        return f, stats
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except Exception as e:  # noqa: BLE001
        f.append({"scope": "issues.json", "level": "high", "issue": "-", "rule": "A0",
                  "msg": f"issues.json 解析失败：{e}", "where": str(p)})
        return f, stats
    issues = data.get("issues") if isinstance(data, dict) else data
    for it in issues or []:
        stats["issues"] += 1
        iid = str(it.get("id") or "?")
        ev = it.get("evidence") or []
        estat = str(it.get("evidenceStatus") or "")
        status = str(it.get("status") or "")

        if estat == "verified" and not ev:
            f.append({"scope": "issues.json", "level": "high", "issue": iid, "rule": "A4",
                      "msg": "evidenceStatus=verified 但 evidence 为空——已验证却无一件证据", "where": ""})
        if status in ("confirmed", "excluded") and estat in ("unverified", "insufficient"):
            f.append({"scope": "issues.json", "level": "high", "issue": iid, "rule": "A5",
                      "msg": f"status={status}（措辞已定）但 evidenceStatus={estat}（证据未落实）——措辞强于证据",
                      "where": ""})

        sheets_by_path: dict[str, str | None] = {}
        for e in ev:
            stats["evidence"] += 1
            ep = str(e.get("path") or "")
            loc = str(e.get("location") or "")
            real = resolve(project, ep)
            if ep and real is None:
                f.append({"scope": "issues.json", "level": "mid", "issue": iid, "rule": "A1",
                          "msg": f"证据路径不存在：{ep}", "where": loc[:60]})
                continue
            if real is None:
                continue
            sheet = None
            m = SHEET_REF_RE.search(loc) or SHEET_LIKE_RE.search(loc)
            cand = m.group(1) if m else None
            if real.suffix.lower() in (".xlsx", ".xlsm"):
                names = wb_sheets(real) or []
                if cand:
                    if names and cand not in names:
                        near = [n for n in names if n.startswith(cand.split("_")[0])]
                        f.append({"scope": "issues.json", "level": "mid", "issue": iid, "rule": "A2",
                                  "msg": f"引用的 sheet「{cand}」不在 {real.name} 内"
                                         + (f"（同前缀的有：{near[:3]}）" if near else ""),
                                  "where": ep})
                    else:
                        sheet = cand
                sheets_by_path[ep] = sheet

        for a in (it.get("amounts") or []):
            stats["amounts"] += 1
            val = a.get("value")
            if val in (None, ""):
                continue
            label = str(a.get("label") or "")
            kind = str(a.get("kind") or "")
            computed = kind == "difference" or bool(COMPUTED_HINT_RE.search(label + kind))
            hits = []
            for e in ev:
                ep = str(e.get("path") or "")
                res, why = find_number(project, ep, val, sheets_by_path.get(ep))
                hits.append((res, why, ep))
            if not hits:
                f.append({"scope": "issues.json", "level": "low", "issue": iid, "rule": "A3",
                          "msg": f"金额 {val} 无证据文件可核（evidence 为空）", "where": label[:40]})
                continue
            if any(h[0] == "found" for h in hits):
                stats["amounts_found"] += 1
                continue
            if all(h[0] == "notfound" for h in hits):
                num = as_number(val)
                sib = sibling_number_search(project, hits[0][2], num) if num is not None else None
                if sib:
                    stats["amounts_found"] += 1
                    f.append({"scope": "issues.json", "level": "low", "issue": iid, "rule": "A3",
                              "msg": f"金额 {val}（{label[:24]}）不在被引证据里，但在同目录 {sib} 命中——引用指错了文件？",
                              "where": hits[0][2]})
                elif computed:
                    f.append({"scope": "issues.json", "level": "low", "issue": iid, "rule": "A3",
                              "msg": f"金额 {val}（{label[:24]}，kind={kind}）是计算值，底表内无对应单元格属正常；"
                                     f"重算归 verifier", "where": hits[0][2]})
                else:
                    f.append({"scope": "issues.json", "level": "mid", "issue": iid, "rule": "A3",
                              "msg": f"金额 {val}（{label[:24]}）在所有证据文件里都没找到，且非计算值形态——需人核",
                              "where": hits[0][2]})
            elif any(h[0] == "found_elsewhere" for h in hits):
                f.append({"scope": "issues.json", "level": "low", "issue": iid, "rule": "A3",
                          "msg": f"金额 {val}（{label[:24]}）：{[h[1] for h in hits if h[0]=='found_elsewhere'][0]}",
                          "where": hits[0][2]})
            else:
                f.append({"scope": "issues.json", "level": "low", "issue": iid, "rule": "A3",
                          "msg": f"金额 {val} 机械不可核：{hits[0][1]}", "where": hits[0][2]})

        rv = it.get("review")
        if isinstance(rv, dict):
            for k in ("reportPath", "sourceRef", "path"):
                v = rv.get(k)
                if isinstance(v, str) and v and "/" in v and resolve(project, v.split("#")[0]) is None:
                    f.append({"scope": "issues.json", "level": "mid", "issue": iid, "rule": "A6",
                              "msg": f"review.{k} 指向的文件不存在：{v}", "where": ""})
    return f, stats


# ---------------------------------------------------------------- B：报告类 md
def check_markdown(project: Path, rel_glob: str) -> tuple[list[dict], dict]:
    f: list[dict] = []
    stats = {"files": 0, "tokens": 0, "placeholders_skipped": 0}
    for md in sorted(project.glob(rel_glob)):
        if not md.is_file():
            continue
        stats["files"] += 1
        rel = str(md.relative_to(project)) if md.is_relative_to(project) else str(md)
        txt = text_of(md)
        seen: set[str] = set()
        for raw in PATH_TOKEN_RE.findall(txt):
            for tok in expand_token(raw):        # 花括号/全角＋简写先展开，再逐条核
                shape = token_shape(tok)
                if shape == "placeholder" or not tok:
                    stats["placeholders_skipped"] += 1
                    continue
                if tok in seen:
                    continue
                seen.add(tok)
                stats["tokens"] += 1
                if resolve(project, tok) is not None:
                    continue
                f.append(missing_finding(project, tok, shape, rel, rel, "B1", where_prefix="报告里"))

        # B2：只在同一行内把 sheet 引用与该行提到的 xlsx 配对（跨行配对会产假警报）
        for line in txt.splitlines():
            xl = [t for t in PATH_TOKEN_RE.findall(line) if t.lower().endswith((".xlsx", ".xlsm"))]
            if not xl:
                continue
            real = resolve(project, norm_token(xl[0])[0])
            if real is None or real.suffix.lower() not in (".xlsx", ".xlsm"):
                continue
            names = wb_sheets(real) or []
            if not names:
                continue
            for cand in set(SHEET_REF_RE.findall(line)) | set(SHEET_LIKE_RE.findall(line)):
                if cand in names or real.name in cand:
                    continue
                if not (re.match(r'^[A-C]\d{1,2}[a-z]?_', cand) or re.match(r'^R\d+-', cand)):
                    continue
                f.append({"scope": rel, "level": "low", "issue": "-", "rule": "B2",
                          "msg": f"同一行提到 sheet「{cand}」，但同行引用的 {real.name} 里没有该 sheet", "where": rel})
    return f, stats


# ---------------------------------------------------------------- C：底稿 xlsx
def check_xlsx(project: Path, glob_pat: str) -> tuple[list[dict], dict]:
    f: list[dict] = []
    stats = {"files": 0, "cells": 0}
    if openpyxl is None:
        return f, stats
    for wb_path in [p for p in sorted(project.glob(glob_pat)) if p.is_file()]:
        stats["files"] += 1
        rel = str(wb_path.relative_to(project)) if wb_path.is_relative_to(project) else str(wb_path)
        try:
            wb = openpyxl.load_workbook(wb_path, read_only=True, data_only=True)
        except Exception as e:  # noqa: BLE001
            f.append({"scope": rel, "level": "mid", "issue": "-", "rule": "C0",
                      "msg": f"底稿打不开：{e}", "where": rel})
            continue
        names = set(wb.sheetnames)
        for sn in wb.sheetnames:
            for row in wb[sn].iter_rows(values_only=True):
                for v in row:
                    if not isinstance(v, str) or len(v) < 6:
                        continue
                    stats["cells"] += 1
                    for raw in PATH_TOKEN_RE.findall(v):
                        for tok in expand_token(raw):   # 同款简写展开（底稿里也常见花括号并列写法）
                            if token_shape(tok) == "placeholder" or not tok:
                                continue
                            if resolve(project, tok) is not None:
                                continue
                            f.append(missing_finding(project, tok, "file", rel, rel, "C1",
                                                     where_prefix=f"[{sn}] 单元格"))
                    for cand in set(SHEET_REF_RE.findall(v)) | set(SHEET_LIKE_RE.findall(v)):
                        if cand in names or len(cand) <= 3:
                            continue
                        if re.match(r'^[A-C]\d{1,2}[a-z]?_', cand) or re.match(r'^R\d+-', cand):
                            f.append({"scope": rel, "level": "low", "issue": "-", "rule": "C2",
                                      "msg": f"[{sn}] 提到 sheet「{cand}」但本簿内无此 sheet（也可能是在引别的工作簿，需人判）",
                                      "where": rel})
        wb.close()
    return f, stats


# ---------------------------------------------------------------- 输出
def write_reports(project: Path, findings: list[dict], stats: dict, out_dir: Path) -> tuple[Path, Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    ts = dt.datetime.now().strftime("%Y%m%d-%H%M%S")
    jp = out_dir / f"灰错可疑清单_{ts}.jsonl"
    mp = out_dir / f"灰错可疑清单_{ts}.md"
    jp.write_text("\n".join(json.dumps(x, ensure_ascii=False) for x in findings) + ("\n" if findings else ""),
                  encoding="utf-8")
    order = {"high": 0, "mid": 1, "low": 2}
    srt = sorted(findings, key=lambda x: (order.get(x["level"], 9), x["rule"], x["issue"]))
    n = {k: sum(1 for x in findings if x["level"] == k) for k in ("high", "mid", "low")}
    lines = [
        "# 灰错可疑清单（gray_check.py 机械扫描，只列可疑，不出定性）",
        "",
        f"> 扫描时间：{dt.datetime.now().isoformat(timespec='seconds')}｜项目：{project.name}",
        f"> 扫描量：{json.dumps(stats, ensure_ascii=False)}",
        f"> 合计可疑 {len(findings)} 条：high {n['high']}｜mid {n['mid']}｜low {n['low']}",
        "> 用法：high 必须人看；mid 逐条核；low 是机械不可判或已知无害形态（占位写法/计算值/副本不全），抽样看。",
        "> 本清单**不是** verdict，不替代 verifier 重算与 qa-gatekeeper 裁定。",
        "",
        "| 级别 | 规则 | 问题号 | 疑点说明 | 位置 |",
        "|---|---|---|---|---|",
    ]
    for x in srt:
        msg = str(x["msg"]).replace("|", "／").replace("\n", " ")[:220]
        lines.append(f'| {x["level"]} | {x["rule"]} | {x["issue"]} | {msg} | {str(x["where"])[:80]} |')
    mp.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return mp, jp


def main() -> int:
    ap = argparse.ArgumentParser(description="静默灰错检测（只读，出可疑清单）")
    ap.add_argument("project", help="项目目录（如 p0_pilot_blind5）")
    ap.add_argument("--md-glob", default="analysis/lane-reports/*.md", help="报告类 md 的相对 glob")
    ap.add_argument("--xlsx-glob", default="analysis/S7/*.xlsx", help="底稿 xlsx 的相对 glob")
    ap.add_argument("--strict", action="store_true", help="有 high 项时退出码 1（默认 0，只出清单）")
    ap.add_argument("--json", dest="json_out", default=None, help="额外把 findings 写到指定路径")
    ap.add_argument("--no-write", action="store_true", help="不落盘报告，只打控制台")
    args = ap.parse_args()

    project = Path(args.project).resolve()
    if not project.is_dir():
        print(f"[GRAY] 项目目录不存在：{project}", file=sys.stderr)
        return 2
    if openpyxl is None:
        print("[GRAY] 注意：本机无 openpyxl，xlsx 相关核对（A2/A3/C）将跳过", file=sys.stderr)

    findings: list[dict] = []
    stats: dict = {}
    fi, si = check_issues(project)
    findings += fi
    stats["issues.json"] = si
    fm, sm = check_markdown(project, args.md_glob)
    findings += fm
    stats["lane-reports"] = sm
    fx, sx = check_xlsx(project, args.xlsx_glob)
    findings += fx
    stats["底稿xlsx"] = sx

    n = {k: sum(1 for x in findings if x["level"] == k) for k in ("high", "mid", "low")}
    print(f"[GRAY] 项目：{project}")
    print(f"[GRAY] 扫描量：{json.dumps(stats, ensure_ascii=False)}")
    print(f"[GRAY] 可疑合计 {len(findings)}：high={n['high']} mid={n['mid']} low={n['low']}")
    for x in findings:
        if x["level"] == "high":
            print(f'  [high] {x["rule"]} {x["issue"]} — {x["msg"]}')
    if not args.no_write:
        mp, jp = write_reports(project, findings, stats, project / "analysis" / "_gray_check")
        print(f"[GRAY] 清单已落盘：{mp}")
        print(f"[GRAY] 机读版：{jp}")
    if args.json_out:
        Path(args.json_out).write_text(json.dumps({"stats": stats, "findings": findings},
                                                 ensure_ascii=False, indent=2), encoding="utf-8")
    if args.strict and n["high"]:
        print(f'[GRAY STRICT] 有 {n["high"]} 条 high（状态与证据自相矛盾）——按 --strict 判不合格')
        return 1
    print("[GRAY] 完成。本工具只出可疑清单：裁定权在 qa-gatekeeper 与人，不构成 verdict。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
