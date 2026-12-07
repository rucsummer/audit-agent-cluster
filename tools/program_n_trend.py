# -*- coding: utf-8 -*-
"""程序N 多周期趋势一等公民：每个费用科目强制四视图（年/季/月/整体）+ z、MAD、同比。
输入：序时账 parquet（含期间/科目/金额列，列名自动识别）。
产出：xlsx——每个科目 4 视图 sheet + 检验命中表；缺视图=程序未完成（qa 可机判）。
"""
from __future__ import annotations
import argparse, statistics, sys
from pathlib import Path

import pandas as pd


def detect_cols(df):
    cols = [str(c) for c in df.columns]
    def find(*pats):
        for c in cols:
            if any(p in c for p in pats):
                return c
        return None
    c_period = find("费用期间", "过帐期间", "会计期间", "期间")
    c_subj = find("科目编号") or find("科目")
    c_dr = find("借方")
    c_cr = find("贷方", "货方")  # 源数据有"货方本币"错别字
    return c_period, c_subj, c_dr, c_cr


def z_mad(vals):
    med = statistics.median(vals)
    mad = statistics.median([abs(v - med) for v in vals]) or 1e-9
    return [(v - med) / (1.4826 * mad) for v in vals]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--journal", nargs="+", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--mad-k", type=float, default=3.5)
    args = ap.parse_args()

    import openpyxl
    frames = [pd.read_parquet(p) for p in args.journal]
    df = pd.concat(frames, ignore_index=True)
    c_period, c_subj, c_dr, c_cr = detect_cols(df)
    if not all((c_period, c_subj)) or not (c_dr or c_cr):
        print(f"列识别失败：期间={c_period} 科目={c_subj} 借={c_dr} 贷={c_cr}；实际列={list(df.columns)[:12]}")
        return 1
    df = df.copy()
    df["_period"] = df[c_period].astype(str).str.replace(".0", "", regex=False).str[:6]
    dr = pd.to_numeric(df[c_dr], errors="coerce").fillna(0.0) if c_dr else 0.0
    cr = pd.to_numeric(df[c_cr], errors="coerce").fillna(0.0) if c_cr else 0.0
    df["_amt"] = cr - dr  # 净贷方=费用发生额
    df["_ym"] = df["_period"].str[:4] + "-" + df["_period"].str[4:6]
    df["_q"] = df["_period"].str[:4] + "Q" + ((pd.to_numeric(df["_period"].str[4:6], errors="coerce").fillna(1) - 1) // 3 + 1).astype(int).astype(str)
    df["_y"] = df["_period"].str[:4]

    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    hits = []
    c_desc = next((c for c in df.columns if "科目描述" in str(c)), None)
    df["_subj"] = df[c_subj].fillna("∅").astype(str)
    if c_desc:
        df["_subj"] = df["_subj"] + " " + df[c_desc].fillna("").astype(str)
    subjects = sorted(df["_subj"].astype(str).unique())
    for subj in subjects:
        d = df[df["_subj"].astype(str) == subj]
        views = {
            "月度": d.groupby("_ym")["_amt"].sum(),
            "季度": d.groupby("_q")["_amt"].sum(),
            "年度": d.groupby("_y")["_amt"].sum(),
            "整体": pd.Series({"期间合计": d["_amt"].sum(), "月均": d.groupby("_ym")["_amt"].sum().mean()}),
        }
        ws = wb.create_sheet(str(subj)[:28] or "科目")
        for name, s in views.items():
            ws.append([f"【{name}】"])
            for idx, val in s.items():
                ws.append([idx, round(float(val), 2)])
            ws.append([])
        m = views["月度"]
        if len(m) >= 6:
            zs = z_mad(list(m.values))
            for (idx, val), z in zip(m.items(), zs):
                if abs(z) >= args.mad_k:
                    hits.append([subj, "MAD", idx, round(float(val), 2), round(z, 2)])
        yr = views["年度"]
        if len(yr) >= 2:
            vals = list(yr.values)
            yoy = (vals[-1] - vals[0]) / abs(vals[0]) * 100 if vals[0] else None
            if yoy is not None and abs(yoy) >= 30:
                hits.append([subj, "同比", f"{yr.index[0]}→{yr.index[-1]}", round(vals[-1], 2), f"{yoy:.1f}%"])
    ws = wb.create_sheet("检验命中")
    ws.append(["科目", "检验", "期间", "值", "统计量"])
    for h in hits:
        ws.append(h)
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    wb.save(args.out)
    print(f"科目 {len(subjects)} | 命中 {len(hits)} | 四视图全出 → {args.out}")
    return 0


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.exit(main())
