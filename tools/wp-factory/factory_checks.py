#!/usr/bin/env python3
"""wp-factory 出厂自检工具箱（施工单 #15-#18，B1/B2/B3/B4/B5 合件）。

普适性四原则：零项目硬编码（输入＝交付物文件＋机读台账＋配置）；规则全走配置
（tools/wp-factory/config/<项目>.json，缺省用内置通用默认）；输出统一 JSON
（pass/fail + 逐条坐标 + 归因），供装配闸汇总「出厂检验单」。

子命令：
  id-scan      <xlsx>                                   B2 证件号明文扫描（18 位正则，掩码形态配置化放行）
  receipt-lint <回执.json>                              B3 回执结构校验（done/text/level/长度，fail 给压缩提示）
  sql-lint     <xlsx>                                   B4 SQL 禁则 lint（规则配置化，如 string_agg 缺 ORDER BY）
  anchor-check <xlsx> <obligation.jsonl>                B5 义务锚点检查（底稿引用条款回 obligation.jsonl 命中）
  claim-check  <xlsx> --config <cfg.json>               B1 自述-实数一致性（配置化 claims：文本模式+区域+聚合）

退出码：0=pass，1=fail（findings 在 stdout），2=用法/读取错误。
"""
import json
import re
import sys
from pathlib import Path

DEFAULTS = {
    "id_patterns": [r"(?<![0-9])[0-9]{17}[0-9Xx](?![0-9])"],
    "id_mask_allow": [r"\*{2,}", r"[0-9]{4}\*{4,}[0-9Xx]{3,4}"],
    "receipt": {"max_text": 2000, "require": ["done"]},
    "sql_rules": [
        {"name": "string_agg 缺 ORDER BY（结果不可复现）",
         "when": r"string_agg\s*\(", "unless": r"ORDER\s+BY", "scope": "cell"},
    ],
    "anchor": {"cite_patterns": [r"《[^》]+》第[0-9一二三四五六七八九十百\.]+条"]},
}


def load_config(path):
    cfg = json.loads(json.dumps(DEFAULTS))
    if path:
        user = json.loads(Path(path).read_text(encoding="utf-8"))
        for k, v in user.items():
            cfg[k] = {**cfg.get(k, {}), **v} if isinstance(v, dict) and isinstance(cfg.get(k), dict) else v
    return cfg


def out(tool, pass_, findings, **extra):
    r = {"tool": f"wp-factory/{tool}", "pass": pass_, "summary": {"finding_count": len(findings)}, "findings": findings[:500]}
    r.update(extra)
    print(json.dumps(r, ensure_ascii=False, indent=1))
    return 0 if pass_ else 1


def cells_of(xlsx):
    from openpyxl import load_workbook
    wb = load_workbook(xlsx, data_only=False)
    try:
        for ws in wb.worksheets:
            for row in ws.iter_rows():
                for c in row:
                    if c.value is not None:
                        yield ws.title, c.coordinate, str(c.value)
    finally:
        wb.close()


def cmd_id_scan(xlsx, cfg):
    findings = []
    allows = [re.compile(p) for p in cfg["id_mask_allow"]]
    for pat in cfg["id_patterns"]:
        rx = re.compile(pat)
        for sheet, coord, text in cells_of(xlsx):
            if any(a.search(text) for a in allows):
                continue
            for m in rx.finditer(text):
                findings.append({"cell": f"{sheet}!{coord}", "kind": "id_plaintext",
                                 "match": m.group(0)[:6] + "…", "note": "证件号明文落盘（掩码形态见 id_mask_allow 配置）"})
    return out("id-scan", not findings, findings)


def cmd_receipt_lint(path, cfg):
    try:
        receipt = json.loads(Path(path).read_text(encoding="utf-8-sig"))
    except Exception as e:
        return out("receipt-lint", False, [{"kind": "parse_error", "note": f"回执 JSON 不可解析：{e}——须补签结构化回执（非压缩提示场景）"}], hint="回执须为可解析 JSON：末行单行完整对象")
    rc = cfg["receipt"]
    findings = []
    for field in rc.get("require", []):
        if field not in receipt:
            findings.append({"kind": "missing_field", "field": field, "note": f"缺 {field} 字段"})
    text = str(receipt.get("text", ""))
    if "text" in receipt and not text.strip():
        findings.append({"kind": "empty_text", "note": "text 为空"})
    if len(text) > rc.get("max_text", 2000):
        findings.append({"kind": "oversize_text", "len": len(text),
                         "note": f"text 超 {rc['max_text']} 字——压缩提示：只写 fail 一句话+坐标，详情写正文分段"})
    for k, v in receipt.items():
        if isinstance(v, str) and "\n" in v:
            findings.append({"kind": "multiline_field", "field": k, "note": "字段值含换行——回执须单行 JSON 尾行形态"})
    return out("receipt-lint", not findings, findings)


def cmd_sql_lint(xlsx, cfg):
    findings = []
    for rule in cfg["sql_rules"]:
        when, unless = re.compile(rule["when"], re.I | re.S), re.compile(rule["unless"], re.I) if rule.get("unless") else None
        for sheet, coord, text in cells_of(xlsx):
            if when.search(text) and not (unless and unless.search(text)):
                findings.append({"cell": f"{sheet}!{coord}", "kind": f"sql_rule:{rule['name']}", "note": rule["name"]})
    return out("sql-lint", not findings, findings)


def cmd_anchor_check(xlsx, obligation_path, cfg):
    obligations = [json.loads(l) for l in Path(obligation_path).read_text(encoding="utf-8").splitlines() if l.strip()]
    ob_text = json.dumps(obligations, ensure_ascii=False)
    findings = []
    for pat in cfg["anchor"]["cite_patterns"]:
        rx = re.compile(pat)
        for sheet, coord, text in cells_of(xlsx):
            for m in rx.finditer(text):
                if m.group(0) not in ob_text:
                    findings.append({"cell": f"{sheet}!{coord}", "kind": "anchor_miss",
                                     "cite": m.group(0), "note": "引用条款在 obligation.jsonl 零命中——补锚点或标【待确认】"})
    return out("anchor-check", not findings, findings, obligations=len(obligations))


def cmd_claim_check(xlsx, cfg):
    from openpyxl import load_workbook
    claims = cfg.get("claims", [])
    if not claims:
        return out("claim-check", False, [{"kind": "no_config", "note": "claim-check 须配置 claims（text_pattern/range/agg）"}], hint="见 config 示例")
    wb = load_workbook(xlsx, data_only=True)
    findings = []
    try:
        for claim in claims:
            ws = wb[claim["sheet"]]
            text_zone = "\n".join(str(ws.cell(r, c).value or "") for r in range(1, claim.get("header_rows", 3) + 1) for c in range(1, min(ws.max_column, 12) + 1))
            m = re.search(claim["text_pattern"], text_zone)
            if not m:
                findings.append({"kind": "claim_not_found", "claim": claim.get("name", "?"), "note": f"自述句未找到：{claim['text_pattern']}"})
                continue
            claimed = float(m.group(1))
            c1, c2 = claim["range"].split(":")
            vals = [cell for row in ws[f"{c1}:{c2}"] for cell in row if isinstance(cell.value, (int, float))]
            actual = sum(v.value for v in vals) if claim.get("agg", "sum") == "sum" else len(vals)
            tol = claim.get("tolerance", 0.01)
            if abs(claimed - actual) > tol:
                findings.append({"kind": "claim_mismatch", "claim": claim.get("name", "?"),
                                 "claimed": claimed, "actual": round(actual, 6),
                                 "note": f"自述 {claimed} vs 实算 {round(actual, 6)}（{claim['sheet']}!{claim['range']}）"})
    finally:
        wb.close()
    return out("claim-check", not findings, findings)


def main(argv):
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    cmd, args = argv[1], argv[2:]
    cfg_path = args[args.index("--config") + 1] if "--config" in args else None
    cfg = load_config(cfg_path)
    args = [a for a in args if a != "--config" and a != cfg_path]
    try:
        if cmd == "id-scan":
            return cmd_id_scan(args[0], cfg)
        if cmd == "receipt-lint":
            return cmd_receipt_lint(args[0], cfg)
        if cmd == "sql-lint":
            return cmd_sql_lint(args[0], cfg)
        if cmd == "anchor-check":
            return cmd_anchor_check(args[0], args[1], cfg)
        if cmd == "claim-check":
            return cmd_claim_check(args[0], cfg)
        print(f"未知子命令：{cmd}", file=sys.stderr)
        return 2
    except FileNotFoundError as e:
        print(json.dumps({"tool": f"wp-factory/{cmd}", "pass": False, "error": f"文件不存在：{e.filename}"}, ensure_ascii=False))
        return 2
    except Exception as e:
        print(json.dumps({"tool": f"wp-factory/{cmd}", "pass": False, "error": f"{type(e).__name__}: {e}"}, ensure_ascii=False))
        return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
