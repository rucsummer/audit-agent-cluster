# -*- coding: utf-8 -*-
"""程序M 强度指标三件套（EXP-2026-015 落地）：费用合理性=归一化偏离，不是绝对值多和少。
输入：结算总表明细类 markdown 表格（商户×月×费用项目，含面积/业态列）。
产出：三段式 xlsx——B_强度全量 / B_基准与偏离 / C_疑点与重算。
口径：强度=结算金额÷面积÷月；基准=二级业态×年份中位数（robust）；偏离≥30% 成疑点；
疑点重算应收=基准强度×面积，差额=实结-应收（可正可负，C 区标注方向）。
"""
from __future__ import annotations
import argparse, re, statistics, sys
from pathlib import Path

NUM = re.compile(r"-?\d+(?:\.\d+)?")


def parse_md_table(path: Path) -> tuple[list[str], list[list[str]]]:
    header, rows = None, []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not (line.startswith("|") and line.endswith("|")):
            continue
        cells = [c.strip() for c in line.strip("|").split("|")]
        if header is None:
            header = cells
        elif all(re.fullmatch(r":?-+:?", c) for c in cells):
            continue
        else:
            rows.append(cells)
    return header or [], rows


def f(x):
    try:
        return float(str(x).replace(",", ""))
    except (TypeError, ValueError):
        return None


def sum_area(s: str) -> float | None:
    vals = [float(x) for x in NUM.findall(str(s))]
    return sum(vals) if vals else None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", nargs="+", required=True, help="结算总表明细 md/xlsx 可多份")
    ap.add_argument("--out", required=True)
    ap.add_argument("--dev-pct", type=float, default=30.0)
    args = ap.parse_args()

    import openpyxl
    recs = []
    for p in [Path(x) for x in args.input]:
        if p.suffix.lower() in (".xlsx", ".xlsm"):
            wb = openpyxl.load_workbook(p, read_only=True, data_only=True)
            ws = wb.worksheets[0]
            rows = list(ws.iter_rows(values_only=True))
            header = [str(c) if c else "" for c in rows[0]]
            data = [[str(c) if c is not None else "" for c in r] for r in rows[1:]]
            wb.close()
        else:
            header, data = parse_md_table(p)
        ix = {name: i for i, name in enumerate(header)}
        def g(row, *names):
            for n in names:
                if n in ix and ix[n] < len(row):
                    return row[ix[n]]
            return ""
        for row in data:
            amt = f(g(row, "结算金额", "金额"))
            area = sum_area(g(row, "面积"))
            period = str(g(row, "结算期间", "期间"))[:7]
            if amt is None or area in (None, 0) or not period:
                continue
            recs.append({
                "source": p.name, "商户": g(row, "商户名称", "店铺名称"),
                "合同编号": g(row, "合同编号"), "一级业态": g(row, "一级业态"),
                "二级业态": g(row, "二级业态") or g(row, "一级业态"),
                "费用项目": g(row, "费用项目"), "费用代码": g(row, "费用代码"),
                "面积": area, "期间": period, "年": period[:4],
                "结算金额": amt, "收款金额": f(g(row, "收款金额")) or amt,
                "欠款金额": f(g(row, "欠款金额")) or 0.0,
            })
    if not recs:
        print("无有效行（检查表头：结算金额/面积/结算期间/业态）")
        return 1

    for r in recs:
        r["强度"] = r["结算金额"] / r["面积"]  # 元/平米/月（按结算期间粒度）

    bench = {}
    for r in recs:
        k = (r["费用项目"] or "?", r["二级业态"] or "?", r["年"])
        bench.setdefault(k, []).append(r["强度"])
    bench = {k: statistics.median(v) for k, v in bench.items() if len(v) >= 3}

    flags = []
    for r in recs:
        k = (r["费用项目"] or "?", r["二级业态"] or "?", r["年"])
        b = bench.get(k)
        if not b or b == 0:
            continue
        dev = (r["强度"] - b) / b * 100
        if abs(dev) >= args.dev_pct:
            ying = b * r["面积"]
            flags.append({**r, "基准强度": round(b, 4), "偏离%": round(dev, 1),
                          "重算应收": round(ying, 2), "差额": round(r["结算金额"] - ying, 2)})

    wb = openpyxl.Workbook()
    ws = wb.active; ws.title = "B_强度全量"
    cols = ["source", "商户", "合同编号", "一级业态", "二级业态", "费用项目", "面积", "期间", "结算金额", "强度"]
    ws.append(cols)
    for r in recs:
        ws.append([r[c] for c in cols])
    ws2 = wb.create_sheet("B_基准与偏离")
    ws2.append(["费用项目", "二级业态", "年", "样本数", "基准强度(中位)"])
    cnt = {}
    for r in recs:
        k = (r["费用项目"] or "?", r["二级业态"] or "?", r["年"])
        cnt[k] = cnt.get(k, 0) + 1
    for (item, yt, yr), b in sorted(bench.items()):
        ws2.append([item, yt, yr, cnt.get((item, yt, yr), 0), b])
    ws3 = wb.create_sheet("C_疑点与重算")
    c3 = ["费用项目", "二级业态", "年", "期间", "商户", "合同编号", "面积", "结算金额", "强度",
          "基准强度", "偏离%", "重算应收", "差额", "source"]
    ws3.append(c3)
    for r in sorted(flags, key=lambda x: -abs(x["偏离%"])):
        ws3.append([r.get(c) for c in c3])
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    wb.save(args.out)
    print(f"强度全量 {len(recs)} 行 | 基准组 {len(bench)} | 疑点 {len(flags)} 行 → {args.out}")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
