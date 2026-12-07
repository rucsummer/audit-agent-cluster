# -*- coding: utf-8 -*-
"""人读件机扫器 —— 《人读件写作规范》(docs/sop/人读件写作规范.md) 的机械检查。

扫什么：英文机器词/agent过程词、版本与运行号、指纹与格式名、门禁编号、内部编号、
仓库路径、表情与未解释符号、括号密度(>2/段)、嵌套括号、超长括号(>15字)、中文过程词(警告级)、
底稿禁机器词（所载/勾稽/口径X/DH 编号等）与文档量词「件」误用(警告级)。

用法：
  python tools/human_readable_check.py <文件或目录> [--strict] [--json]
  python tools/human_readable_check.py --selftest

退出码：0=无 ERROR（--strict 时无 WARNING）；1=有违例；2=用法/读取错误。
支持 .md / .txt / .docx / .xlsx；Excel 检查首表和索引、来源表的显示文字。目录递归扫全部支持格式。

分级说明：
  ERROR = 硬违例（机器词/编号/路径/符号/指纹），发布前必须清零或逐条书面豁免；
  WARN  = 需人判断（中文过程词可能是业务用语，如工程「验收」；括号密度超标）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import zipfile
from pathlib import Path

if sys.platform == "win32":  # GBK 控制台打不出 emoji/生僻符，统一 UTF-8 输出
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# ---------- 词表（与规范 §3.1 同文；修订须同步规范修订记录） ----------

ERROR_PATTERNS = [
    ("英文状态词", re.compile(r"\b(pending|preliminary|confirmed|excluded|awaiting_human|estimate|partial|completed|failed|blocking|blocker)\b", re.I)),
    ("agent角色与行为", re.compile(r"\b(verifier|lane|attempt|publish(?:ed)?|scribe|orchestrator|gatekeeper|doc-extractor|policy-checker|synthesis-analyst|business-analyst|contract-analyst|audit-scientist|report-writer|working-paper-writer|project-scribe|plan-writer|dry-run|auto-drain)\b", re.I)),
    ("版本与运行号", re.compile(r"\b(rev\d+|run\d+|a[1-9]\b|S\dS\d-r\d+|S\d-r\d+|r\d+\s*版?冻结|第[一二三四五六七八九十\d]+代)\b")),
    ("指纹与格式名", re.compile(r"(sha256|sha16|逐字节|[0-9a-fA-F]{16,}|\b\d[\d,]*\s*B\b|\.jsonl?\b|\.xlsx\b|\.docx\b|\.md\b|\.csv\b)")),
    ("门禁与检查编号", re.compile(r"\b(G[1-6]|QA|GATE-\d+)\b|五闸|检查表第\s*\d+\s*项")),
    ("内部编号", re.compile(r"\b((SYN|BUS|FIN|CLA|DOC)-[A-Z]?\w*-\d+|OB-[A-Z0-9]+-\d+|WP-[FBC]-\d+|V-S\d\w*-\d+|D-0\d+|X-\d+|HT-[A-Z]\d+|N-run\w*-\d+|Q-[A-Z]?[\w-]*\d+|QA-[A-Z0-9-]+|B-S\d-\d+|EX-\w+-\d+|PI-综|RB-S\w+-\d+)\b")),
    ("仓库路径", re.compile(r"(analysis/|extracted/|project_profile/|verification/|_work/|_orchestrator/|_tasks/|p[01]_pilot|p1_pilot|#[A-C]\d+_|\.pi/|tools/|docs/sop/)")),
    ("符号与表情", re.compile(r"([\U0001F300-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F]|→|⇒|⊂|★|｜|▼|◼|✅|❌|⚠)")),
]

WARN_PATTERNS = [
    ("中文过程词(须人判)", re.compile(r"(派发|回执|补链|升版|落盘|收口|心跳|接手序|双开|探路|预算烧|载体|机读|台账口径|append-only|只读复核)")),
]

# ---------- 底稿/报告禁机器词（《审计问题通用规则》第 11 条「审计语言」＋派单口径；本清单即正文源，prompt 不再另抄） ----------
# 正面词：条/记录/台账记载。量词「件」误报面大（「一件事」式日常用法与「3 件合同」无法机械区分）降为 WARN，其余 ERROR。
AUDIT_BANNED_TERMS = [
    ("偏离行", "不符记录／差异记录"),
    ("所载", "记载"),
    ("表载", "表中记载"),
    ("自载", "记载"),
    ("勾稽", "核对／对应关系"),
    ("闭合", "核实完整"),
    ("兜底", "保障"),
    ("留痕", "留存记录"),
    ("矩阵", "对照表"),
    ("命中", "查出／发现"),
    ("字段", "栏目"),
    ("输入", "录入"),
    ("卷内", "已提供资料中／已提供／未提供"),
    ("在卷", "已提供资料中／已提供／未提供"),
]
AUDIT_BANNED_REGEXES = [
    # 「行」只按量词形态（数词＋行）匹配：裸「行」会把银行/执行/行为打成全场误报；
    # 「第N行」是派单认可的追溯定位写法（源件!行号），排除在量词误用之外
    (r"(?<![第0-9０-９一二两三四五六七八九十百千万零])(?:[0-9０-９]+|[一二两三四五六七八九十百千万零]+)\s*行", "N 行", "条（记录条数用「条」）", 0),
    (r"口径\s*[A-Za-z](?![A-Za-z0-9_])", "口径X", "口径一／口径二，或写清口径名称", 0),
    # DH 加数字的内部案件编号；前瞻排除 ASCII 词内嵌入（如 ADH2），CJK 相邻仍须命中
    (r"(?<![A-Za-z0-9_])OS-?\d[\w-]*", "DH 编号", "写中文事项名，不写 DH 加数字的内部编号", re.I),
    # 「轴」排除轴线/轴承等工程词：禁的是时间轴/数据轴式机器词
    (r"轴(?![线承瓦套])", "轴", "序列／时间顺序", 0),
]
AUDIT_BANNED_WARN = [
    # 文档量词「件」误用（N件/第N件 → N份/第N份）；「原件」无数词前缀，不受影响
    (r"(?:第\s*)?(?:[0-9０-９]+|[一二两三四五六七八九十百千万零]+)\s*件", "N 件", "份（「原件」一词保留）"),
]

ERROR_PATTERNS += [
    *[(f"审计禁机器词·{term}（改「{suggestion}」）", re.compile(re.escape(term)))
      for term, suggestion in AUDIT_BANNED_TERMS],
    *[(f"审计禁机器词·{name}（改「{suggestion}」）", re.compile(pattern, flags))
      for pattern, name, suggestion, flags in AUDIT_BANNED_REGEXES],
]
WARN_PATTERNS += [
    (f"文档量词·{name}（改「{suggestion}」）", re.compile(pattern))
    for pattern, name, suggestion in AUDIT_BANNED_WARN
]

BRACKET_PAIRS = [("（", "）"), ("(", ")"), ("「", "」")]  # 「」为引用号不计密度
MAX_BRACKETS_PER_PARA = 2
MAX_BRACKET_LEN = 15


def docx_paragraphs(path: Path) -> list[str]:
    with zipfile.ZipFile(path) as zf:
        xml = zf.read("word/document.xml").decode("utf-8", "replace")
    xml = re.sub(r"<w:p[ >]", "\n<w:p ", xml)
    text = re.sub(r"<[^>]+>", "", xml)
    return [ln.strip() for ln in text.split("\n")]


def load_lines(path: Path) -> list[str]:
    if path.suffix.lower() == ".docx":
        return docx_paragraphs(path)
    return path.read_text(encoding="utf-8", errors="replace").splitlines()


def xlsx_lines(path: Path) -> list[tuple[str, dict]]:
    from openpyxl import load_workbook

    wb = load_workbook(path, read_only=True, data_only=False)
    cached = None
    try:
        if not wb.worksheets:
            raise ValueError("工作簿缺首个工作表")
        cached = load_workbook(path, read_only=True, data_only=True)
        lines = []
        for index, ws in enumerate(wb.worksheets):
            if index != 0:
                # 明确标记的原始/机读支撑表优先排除，首表始终检查。
                if ws.title == "机器支撑" or ws.title.startswith(("全量明细—", "机读支撑—", "机器支撑—")):
                    continue
                if not re.search(r"索引|(?:数据|资料|证据)来源", ws.title):
                    continue
            cached_ws = cached[ws.title]
            # OOXML 声明的维度可能过小；两种读取视图都须按实际单元格迭代。
            ws.reset_dimensions()
            cached_ws.reset_dimensions()
            for row, cached_row in zip(ws.iter_rows(), cached_ws.iter_rows()):
                for cell, cached_cell in zip(row, cached_row):
                    value = cached_cell.value if cell.data_type == "f" else cell.value
                    if not isinstance(value, str):
                        continue
                    for no, line in enumerate(value.splitlines(), 1):
                        lines.append((line, {"line": no, "sheet": ws.title, "cell": cell.coordinate}))
        return lines
    finally:
        if cached is not None:
            cached.close()
        wb.close()


def bracket_issues(line: str) -> list[tuple[str, str]]:
    out = []
    for op, cl in (("（", "）"), ("(", ")")):
        depth = 0
        count = 0
        start = -1
        for i, ch in enumerate(line):
            if ch == op:
                if depth == 0:
                    start = i
                    count += 1
                else:
                    out.append(("嵌套括号", line[max(0, i - 10):i + 10]))
                depth += 1
            elif ch == cl and depth > 0:
                depth -= 1
                if depth == 0 and start >= 0:
                    inner = line[start + 1:i]
                    if len(inner) > MAX_BRACKET_LEN:
                        out.append((f"超长括号({len(inner)}字)", inner[:20] + "…"))
        if count > MAX_BRACKETS_PER_PARA:
            out.append((f"括号密度({count}处/段)", line[:30] + "…"))
    return out


def scan_file(path: Path) -> list[dict]:
    findings = []
    excel = path.suffix.lower() == ".xlsx"
    try:
        lines = xlsx_lines(path) if excel else [(line, {"line": no}) for no, line in enumerate(load_lines(path), 1)]
    except Exception as exc:  # noqa: BLE001
        return [{"file": str(path), "line": 0, "level": "ERROR", "category": "读取失败",
                 "match": str(exc)[:60], "context": ""}]
    in_appendix = False  # 规范 §3.1：内部编号的合法位置＝附录/索引区，进入后降为 WARN
    for line, position in lines:
        if not line.strip():
            continue
        location = {"file": str(path), **position, **({"text": line} if excel else {})}
        stripped = line.strip()
        if not excel and re.search(r"附录|索引", line) and (stripped.startswith("#") or stripped.startswith(("附录", "索引"))):
            in_appendix = True
        for category, pat in ERROR_PATTERNS:
            for m in pat.finditer(line):
                downgraded = in_appendix and category == "内部编号"
                findings.append({**location, "level": "WARN" if downgraded else "ERROR",
                                 "category": category + ("（附录区降级）" if downgraded else ""),
                                 "match": m.group(0),
                                 "context": line[max(0, m.start() - 20):m.end() + 20]})
        for category, pat in WARN_PATTERNS:
            for m in pat.finditer(line):
                findings.append({**location, "level": "WARN", "category": category,
                                 "match": m.group(0), "context": line[max(0, m.start() - 20):m.end() + 20]})
        for category, frag in bracket_issues(line):
            findings.append({**location, "level": "WARN", "category": category, "match": frag, "context": ""})
    return findings


SELFTEST_DIRTY = (
    "SYN-S6-01（主表 v1｜preliminary｜优先级 high）：6名替入人员无审批结算（12行240,000.00元，"
    "占全期8.0%）（记录额/分量口径，禁止相加）→ verifier 四轮回执齐 ✅ 见 analysis/S3/P07.xlsx#A1"
)
SELFTEST_CLEAN = (
    "投标时某软件公司承诺派驻 22 名人员，并承诺不任意撤换。实际执行中，有 6 名不在投标名册内的人员"
    "先后进入项目并参与结算，共 12 条结算记录，金额合计 240,000.00 元，占全期结算总额的 8.0%。"
    "项目资料中未见任何人员变更审批或备案文件，建议调取审批资料后由审计负责人定性。"
)


def selftest() -> int:
    dirty = []
    for category, pat in ERROR_PATTERNS:
        dirty += [m.group(0) for m in pat.finditer(SELFTEST_DIRTY)]
    dirty += [c for c, _ in bracket_issues(SELFTEST_DIRTY)]
    clean_errs = []
    for category, pat in ERROR_PATTERNS:
        clean_errs += [m.group(0) for m in pat.finditer(SELFTEST_CLEAN)]
    clean_errs += [c for c, _ in bracket_issues(SELFTEST_CLEAN)]
    ok_dirty = len(dirty) >= 5
    ok_clean = len(clean_errs) == 0
    print(f"[selftest] 脏样本命中 {len(dirty)} 处（要求≥5）: {'PASS' if ok_dirty else 'FAIL'} → {dirty[:8]}")
    print(f"[selftest] 净样本命中 {len(clean_errs)} 处（要求=0，证明非恒真）: {'PASS' if ok_clean else 'FAIL'} → {clean_errs}")
    return 0 if (ok_dirty and ok_clean) else 1


def main() -> int:
    ap = argparse.ArgumentParser(description="人读件机扫器")
    ap.add_argument("target", nargs="?", help="文件或目录")
    ap.add_argument("--strict", action="store_true", help="WARN 也算不通过")
    ap.add_argument("--json", action="store_true", help="JSON 输出")
    ap.add_argument("--selftest", action="store_true", help="脏/净双样本自检（证明非恒真）")
    args = ap.parse_args()
    if args.selftest:
        return selftest()
    if not args.target:
        ap.error("需要 <文件或目录> 或 --selftest")
    root = Path(args.target)
    if not root.exists():
        print(f"目标不存在: {root}", file=sys.stderr)
        return 2
    files = [root] if root.is_file() else sorted(
        p for p in root.rglob("*") if p.suffix.lower() in (".md", ".txt", ".docx", ".xlsx") and p.is_file())
    findings = []
    for f in files:
        findings += scan_file(f)
    errors = [x for x in findings if x["level"] == "ERROR"]
    warns = [x for x in findings if x["level"] == "WARN"]
    if args.json:
        print(json.dumps({"files": len(files), "errors": len(errors), "warnings": len(warns),
                          "findings": findings}, ensure_ascii=False, indent=1))
    else:
        for x in findings[:200]:
            location = f"{x['file']}:{x['line']}"
            if 'sheet' in x:
                location = f"{x['file']}:{x['sheet']}!{x['cell']}:{x['line']}"
            print(f"{x['level']:5} {location} [{x['category']}] {x['match']!r} …{x['context']}…")
        if len(findings) > 200:
            print(f"…（其余 {len(findings) - 200} 条省略，用 --json 取全量）")
        print(f"\n合计：{len(files)} 个文件，ERROR={len(errors)}，WARN={len(warns)}")
    bad = len(errors) > 0 or (args.strict and len(warns) > 0)
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
