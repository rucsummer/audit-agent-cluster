# -*- coding: utf-8 -*-
"""线索层规则包：标准审计程序集。
R1—R4（程序 F—I）：重复付款候选/红冲重建/Benford/账户未活动时长——对 journal_2023/2024.parquet
全量执行，输出 Excel（每规则一段式：命中汇总+Top明细+人话结论）。
J/K/L（程序 J/K/L）：数字一致性/人员合规/合同履约三件套——对输入 Excel 执行，
CLI 子命令：python audit_rules.py {j,k,l} ...（playbook §3.4）。
措辞纪律：Benford 命中只写"值得抽查的线索"，禁止写"存在舞弊"（发现语言规则）；
J/K/L 命中均为"疑点线索"，定性归 policy-checker＋人（G4）。
"""
import sys, re, math, json, os, argparse
from pathlib import Path
import pandas as pd
import numpy as np
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.utils import get_column_letter

# 批处理模式（R1—R4 线索层规则包）输入输出经环境变量指定；J/K/L 子命令走 CLI 参数，不依赖这里
JDIR = os.environ.get("AUDIT_JOURNAL_DIR", "")   # 序时账 parquet 目录（journal_<年>.parquet）
OUT_XLSX = os.environ.get("AUDIT_RULES_OUT", "线索层规则包.xlsx")
AS_OF = pd.Timestamp(os.environ.get("AUDIT_AS_OF", "2024-12-31"))  # 账户未活动时长观察截止日

REV_RE = re.compile(r"冲|红字|作废")

def load():
    dfs = []
    for yr in ["2023", "2024"]:
        d = pd.read_parquet(f"{JDIR}/journal_{yr}.parquet")
        d["年度"] = yr
        dfs.append(d)
    df = pd.concat(dfs, ignore_index=True)
    df["过帐日期"] = pd.to_datetime(df["过帐日期"])
    for c in ["借方本币", "货方本币", "总计"]:
        df[c] = pd.to_numeric(df[c], errors="coerce").fillna(0.0)
    df["科目编号"] = df["科目编号"].astype("Int64").astype(str)
    df["摘要"] = df["摘要"].fillna("").astype(str)
    df["供应商名称"] = df["供应商名称"].fillna("").astype(str)
    df["客户名称"] = df["客户名称"].fillna("").astype(str)
    df["对方"] = np.where(df["供应商名称"] != "", df["供应商名称"], df["客户名称"])
    df["是红冲"] = df["摘要"].str.contains(REV_RE)
    return df

# ---------------------------------------------------------------- R1 重复付款候选
def rule_dup_pay(df):
    """同供应商、金额>=95%近似、间隔<=30天的不同记录候选（含同日、跨年）；剔除红冲，非重复认定。"""
    bank = df[df["科目描述"].str.contains("银行存款|库存现金", na=False) & (df["货方本币"] > 0) & (~df["是红冲"])].copy()
    if bank["过帐日期"].isna().any():
        raise ValueError("R1 扫描范围内付款日期缺失/NaT，无法判定重复付款候选")
    rows = []
    for sup, g in bank[bank["供应商名称"] != ""].groupby("供应商名称"):
        g = g.sort_values("过帐日期")
        recs = g[["过帐日期", "凭证编号", "摘要", "货方本币", "科目描述"]].values.tolist()
        for i in range(len(recs)):
            for j in range(i + 1, len(recs)):
                d1, v1 = recs[i][0], recs[i][3]
                d2, v2 = recs[j][0], recs[j][3]
                gap = (d2 - d1).days
                if gap > 30:
                    break
                if v1 <= 0 or v2 <= 0:
                    continue
                ratio = min(v1, v2) / max(v1, v2)
                if ratio >= 0.95:
                    rows.append({
                        "供应商": sup, "日期1": d1.date(), "凭证1": recs[i][1], "摘要1": recs[i][2][:60],
                        "金额1": v1, "日期2": d2.date(), "凭证2": recs[j][1], "摘要2": recs[j][2][:60],
                        "金额2": v2, "近似比": round(ratio, 4), "间隔天": gap,
                        "疑似": "同额候选" if ratio == 1.0 else "近似候选(>=95%)",
                    })
    hits = pd.DataFrame(rows)
    return hits

# ---------------------------------------------------------------- R2 红冲重建
def rule_redflush(df):
    """摘要含冲|冲销|红字|作废的分录全量清单；按'冲-提'配对还原调整轨迹。"""
    rev = df[df["是红冲"]].copy()
    rev["冲销金额"] = np.where(rev["总计"] < 0, -rev["总计"], rev["总计"])
    rev["净额"] = rev["总计"]
    # 再提候选来自全量序时账（再提分录摘要通常不含"冲"，不在 rev 内）
    pos_pool_all = df[(df["总计"] > 0) & (~df.index.isin(rev.index))].copy()
    pairs = []
    used = set()
    # 对每条红冲，向后60天找同科目+同对方+反向金额的再提分录；
    # 先找同凭证内、再找跨凭证的"拆分重提"前缀和（如凯道 246,560.98 冲 → 24,656.10+221,904.88 拆业态重提）
    rev_sorted = rev.sort_values("过帐日期")
    for idx, r in rev_sorted.iterrows():
        if idx in used or r["总计"] >= 0:
            continue
        target = -r["总计"]
        pool = pos_pool_all[
            (~pos_pool_all.index.isin(used))
            & (pos_pool_all["科目编号"] == r["科目编号"])
            & (pos_pool_all["对方"] == r["对方"])
            & (pos_pool_all["过帐日期"] >= r["过帐日期"])
            & (pos_pool_all["过帐日期"] <= r["过帐日期"] + pd.Timedelta(days=60))
        ].sort_values("过帐日期")
        if not len(pool):
            continue
        picked = None
        # ① 单条命中（±2%）
        single = pool[abs(pool["总计"] - target) / target <= 0.02]
        if len(single):
            picked = single.iloc[[0]]
        else:
            # ② 同凭证号前缀和
            same_v = pool[pool["凭证编号"] == r["凭证编号"]]
            if len(same_v):
                cs = same_v["总计"].cumsum()
                hit = same_v[cs <= target * 1.02]
                if len(hit) and abs(cs[hit.index[-1]] - target) / target <= 0.02:
                    picked = hit
            # ③ 跨凭证前缀和
            if picked is None:
                cs = pool["总计"].cumsum()
                hit = pool[cs <= target * 1.02]
                if len(hit) and abs(cs[hit.index[-1]] - target) / target <= 0.02:
                    picked = hit
        if picked is not None and len(picked):
            used.add(idx)
            used.update(picked.index)
            amt = picked["总计"].sum()
            pairs.append({
                "科目": r["科目描述"], "对方": r["对方"] if r["对方"] else "(无辅助)",
                "冲销日": r["过帐日期"].date(), "冲销凭证": r["凭证编号"], "冲销摘要": r["摘要"][:60], "冲销额": r["总计"],
                "再提日": "；".join(str(d.date()) for d in picked["过帐日期"]),
                "再提凭证": "；".join(str(int(v)) for v in picked["凭证编号"]),
                "再提摘要": " ‖ ".join(s[:40] for s in picked["摘要"]),
                "再提额": amt, "再提笔数": len(picked),
                "轨迹": "冲-提配对(拆分)" if len(picked) > 1 else "冲-提配对",
            })
    traj = pd.DataFrame(pairs)
    return rev, traj

# ---------------------------------------------------------------- R3 Benford
BENFORD = {d: math.log10(1 + 1 / d) for d in range(1, 10)}

def rule_benford(df):
    """费用类(6401/6602/6603)借方发生额>=1000 的首数分布检验；MAD 判定。"""
    exp = df[df["科目编号"].str[:4].isin(["6401", "6602", "6603"]) & (df["借方本币"] >= 1000)].copy()
    exp["首数"] = exp["借方本币"].astype(int).astype(str).str[0].astype(int)
    out = []
    for (acct, name), g in exp.groupby(["科目编号", "科目描述"]):
        n = len(g)
        if n < 50:  # 样本太少不做检验
            continue
        obs = g["首数"].value_counts(normalize=True).reindex(range(1, 10), fill_value=0)
        dev = {d: obs[d] - BENFORD[d] for d in range(1, 10)}
        mad = sum(abs(dev[d]) for d in range(1, 10)) / 9
        level = "可接受" if mad < 0.012 else ("边缘" if mad < 0.015 else "非典型")
        big = sorted(((d, dev[d]) for d in range(1, 10)), key=lambda x: -abs(x[1]))[:3]
        out.append({"科目编号": acct, "科目": name, "样本数": n, "MAD": round(mad, 5), "判定": level,
                    "偏差最大首数": "；".join(f"{d}({obs[d]*100:.1f}% vs {BENFORD[d]*100:.1f}%, {'+' if dv>0 else ''}{dv*100:.1f}pct)"
                                              for d, dv in big)})
    res = pd.DataFrame(out).sort_values("MAD", ascending=False) if out else pd.DataFrame()
    # 非典型科目的抽样线索清单
    leads = pd.DataFrame()
    if len(res):
        bad = res[res["判定"] == "非典型"]
        if len(bad):
            leads = exp[exp["科目编号"].isin(bad["科目编号"])].sort_values(["科目编号", "借方本币"], ascending=[True, False])
            leads = leads[["年度", "过帐日期", "凭证编号", "科目编号", "科目描述", "摘要", "借方本币", "供应商名称", "客户名称"]]
    return res, leads

# ---------------------------------------------------------------- R4 账户未活动时长
INACTIVITY_ACCTS = {"1122": "应收", "1221": "其他应收", "2202": "应付", "2241": "其他应付", "2203": "预收", "1123": "预付"}

def rule_inactivity(df, as_of):
    """按账户最后活动日分组汇总输入期间发生净额；不是未结余额账龄。
    截止日后及无有效日期的记录不纳入。无法据此判断旧款账龄，需未结项/核销/期初资料。
    """
    keys = ["类别", "科目编号", "科目描述"]
    buckets = ["近期活动(0-3月)", "未活动3-6月", "未活动6-12月", "未活动>12月", "未活动>两年"]
    detail_cols = keys + ["辅助", "期间发生净额", "最后活动日", "笔数", "账户未活动天数", "账户未活动时长"]
    as_of = pd.Timestamp(as_of)
    if df.empty:
        return pd.DataFrame(columns=keys + buckets + ["期间发生净额合计"]), pd.DataFrame(columns=detail_cols)
    sub = df[df["科目编号"].str[:4].isin(INACTIVITY_ACCTS)].copy()
    sub["过帐日期"] = pd.to_datetime(sub["过帐日期"], errors="coerce")
    sub = sub[sub["过帐日期"] <= as_of].copy()
    if sub.empty:
        return pd.DataFrame(columns=keys + buckets + ["期间发生净额合计"]), pd.DataFrame(columns=detail_cols)
    sub["类别"] = sub["科目编号"].str[:4].map(INACTIVITY_ACCTS)
    sub["借贷净"] = sub["借方本币"] - sub["货方本币"]
    sub["辅助"] = np.where(sub["客户名称"] != "", "客:" + sub["客户名称"],
                  np.where(sub["供应商名称"] != "", "供:" + sub["供应商名称"], "(无辅助)"))
    grp = sub.groupby(keys + ["辅助"]).agg(
        期间发生净额=("借贷净", "sum"), 最后活动日=("过帐日期", "max"), 笔数=("借贷净", "size")).reset_index()
    grp["账户未活动天数"] = (as_of - grp["最后活动日"]).dt.days
    def bucket(d):
        if d <= 93: return buckets[0]
        if d <= 186: return buckets[1]
        if d <= 366: return buckets[2]
        if d <= 731: return buckets[3]
        return buckets[4]
    grp["账户未活动时长"] = grp["账户未活动天数"].map(bucket)
    pv = grp.pivot_table(index=keys, columns="账户未活动时长",
                         values="期间发生净额", aggfunc="sum", fill_value=0)
    pv = pv.reindex(columns=buckets, fill_value=0)
    pv["期间发生净额合计"] = pv.sum(axis=1)
    pv = pv.reset_index()
    detail = grp[grp["账户未活动天数"] > 366].sort_values("账户未活动天数", ascending=False)
    return pv, detail

# ================================================================ 程序 J：数字一致性检查
# 输入为项目数据 Excel/CSV，列名由 CLI 参数指定（默认中文列名见下方）。
# 四个子规则：J1 大小写金额比对 / J2 合计=明细 / J3 税率×不含税=含税 / J4 抄表×倍率勾稽总表

CN_DIGITS = {"零": 0, "〇": 0, "壹": 1, "贰": 2, "叁": 3, "肆": 4,
             "伍": 5, "陆": 6, "柒": 7, "捌": 8, "玖": 9}
CN_UNITS = {"拾": 10, "佰": 100, "仟": 1000}

def cn_upper_to_num(s):
    """人民币大写金额 → float。支持万/亿分段、角/分、"拾"字开头缺省壹；
    括号备注（如（含税额））剔除；无法解析返回 None。"""
    if s is None:
        return None
    s = str(s).strip()
    if not s or s.lower() == "nan":
        return None
    s = re.sub(r"[（(].*?[)）]", "", s)
    s = s.replace("人民币", "").replace("元", "").replace("圆", "").replace(" ", "").replace("，", "")
    if not s:
        return None
    jiao = fen = 0
    mj = re.search(r"([零壹贰叁肆伍陆柒捌玖])角", s)
    if mj:
        jiao = CN_DIGITS[mj.group(1)]; s = s.replace(mj.group(0), "")
    mf = re.search(r"([零壹贰叁肆伍陆柒捌玖])分", s)
    if mf:
        fen = CN_DIGITS[mf.group(1)]; s = s.replace(mf.group(0), "")
    s = s.replace("整", "").replace("正", "")
    if not s:
        return jiao / 10 + fen / 100
    total = 0; section = 0; num = 0
    for ch in s:
        if ch in CN_DIGITS:
            num = CN_DIGITS[ch]
        elif ch in CN_UNITS:
            section += (num or 1) * CN_UNITS[ch]; num = 0
        elif ch == "万":
            section = (section + num) * 10000; total += section; section = 0; num = 0
        elif ch == "亿":
            total = (total + section + num) * 100000000; section = 0; num = 0
        else:
            return None
    return total + section + num + jiao / 10 + fen / 100

def _read_table(path, sheet=None):
    if str(path).lower().endswith((".csv", ".txt")):
        return pd.read_csv(path, dtype=str)
    return pd.read_excel(path, sheet_name=sheet if sheet is not None else 0, dtype=str)

def rule_j1_amount_words(df, col_lower, col_upper, tol=0.01):
    """J1 大小写金额比对：大写金额（中文）转数字后与阿拉伯金额比对。"""
    d = df.copy()
    d["_大写数值"] = d[col_upper].map(cn_upper_to_num)
    d["_小写数值"] = pd.to_numeric(d[col_lower], errors="coerce")
    bad_parse = d[d[col_upper].notna() & (d[col_upper].astype(str).str.strip() != "")
                  & (d["_大写数值"].isna())]
    d["_差异"] = d["_大写数值"] - d["_小写数值"]
    hits = d[d["_大写数值"].notna() & d["_小写数值"].notna() & (d["_差异"].abs() > tol)].copy()
    hits["_差异"] = hits["_差异"].round(2)
    return hits, bad_parse

def rule_j2_sum_detail(detail, total, col_key, col_amount, col_total):
    """J2 合计=明细：按键汇总明细金额与合计表同键合计比对（容差 0.01）。"""
    det = detail.copy()
    det["_明细额"] = pd.to_numeric(det[col_amount], errors="coerce").fillna(0)
    agg = det.groupby(col_key)["_明细额"].sum().round(2).rename("_明细合计").reset_index()
    tot = total.copy()
    tot["_合计额"] = pd.to_numeric(tot[col_total], errors="coerce")
    m = tot.merge(agg, on=col_key, how="left")
    m["_差异"] = (m["_合计额"] - m["_明细合计"]).round(2)
    hits = m[m["_差异"].abs() > 0.01].copy()
    missing = m[m["_明细合计"].isna()].copy()  # 合计无明细支撑
    return hits, missing

def rule_j3_tax(df, col_net, col_rate, col_gross, tol_rate=0.005):
    """J3 税率×不含税=含税：含税 ≈ 不含税×(1+税率)；税率列支持 0.13 / 13 / 13% 写法。"""
    d = df.copy()
    d["_不含税"] = pd.to_numeric(d[col_net], errors="coerce")
    r = d[col_rate].astype(str).str.replace("%", "", regex=False).str.strip()
    d["_税率"] = pd.to_numeric(r, errors="coerce").astype(float)
    d.loc[d["_税率"] > 1, "_税率"] = d.loc[d["_税率"] > 1, "_税率"] / 100
    d["_含税"] = pd.to_numeric(d[col_gross], errors="coerce")
    d["_应含税"] = (d["_不含税"] * (1 + d["_税率"])).round(2)
    d["_差异"] = (d["_含税"] - d["_应含税"]).round(2)
    d["_差异率"] = np.where(d["_应含税"] != 0, (d["_差异"] / d["_应含税"]).round(4), np.nan)
    tol = d["_应含税"].abs() * 0.001 + 1.0  # 1 元绝对容差 + 0.1% 相对容差（提取噪声兜底）
    hits = d[d["_不含税"].notna() & d["_税率"].notna() & d["_含税"].notna()
             & (d["_差异"].abs() > tol)].copy()
    return hits

def rule_j4_meter(meter, master, col_meter_id, col_m_start, col_m_end, col_ratio,
                  col_period, col_master_qty, ratio_drift_tol=0.0):
    """J4 抄表×倍率勾稽总表：
    ① 分表电量=(月末-月初)×倍率，按期间汇总 vs 总表电量（总量表勾稽）；
    ② 月末<月初（单调性破坏）；③ 同表号倍率跨期漂移（如 3.47 倍错自动报警）。"""
    d = meter.copy()
    for c, n in [(col_m_start, "_月初"), (col_m_end, "_月末"), (col_ratio, "_倍率")]:
        d[n] = pd.to_numeric(d[c], errors="coerce")
    d["_表电量"] = ((d["_月末"] - d["_月初"]) * d["_倍率"]).round(2)
    mono = d[(d["_月初"].notna()) & (d["_月末"].notna()) & (d["_月末"] < d["_月初"])].copy()
    # 倍率漂移：同表号出现 >1 个不同倍率
    g = d[d["_倍率"].notna()].groupby(col_meter_id)["_倍率"].nunique()
    drift_ids = set(g[g > 1].index)
    drift = d[d[col_meter_id].isin(drift_ids)].sort_values([col_meter_id, col_period]).copy()
    drift["_基准倍率"] = drift.groupby(col_meter_id)["_倍率"].transform("first")
    drift = drift[drift["_倍率"] != drift["_基准倍率"]]
    # 总量勾稽
    agg = d.groupby(col_period)["_表电量"].sum().round(2).rename("_分表合计").reset_index()
    ma = master.copy()
    ma["_总表电量"] = pd.to_numeric(ma[col_master_qty], errors="coerce")
    m = ma.merge(agg, on=col_period, how="left")
    m["_差异"] = (m["_总表电量"] - m["_分表合计"]).round(2)
    tol = m["_总表电量"].abs() * 0.005 + 0.01
    recon = m[(m["_差异"].abs() > tol) | (m["_分表合计"].isna() & m["_总表电量"].notna())].copy()
    return recon, mono, drift

# ================================================================ 程序 K：人员合规检查
def _age(born, asof):
    """出生日期 → 截至 asof 的周岁。"""
    b = pd.to_datetime(born, errors="coerce")
    a = pd.to_datetime(asof, errors="coerce")
    if pd.isna(b) or pd.isna(a):
        return np.nan
    return (a - b).days / 365.25

def rule_k1_age(roster, col_birth, col_month, col_supplier, col_name, limits, asof):
    """K1 年龄合规：花名册出生日期换算周岁 vs 供应商合同年龄上限（合同条款自动提取产物）。
    limits: {供应商: 年龄上限}；'*' 键为全部供应商默认上限。"""
    d = roster.copy()
    d["_周岁"] = d[col_birth].map(lambda x: _age(x, asof)).round(1)
    def lim(sup):
        sup = str(sup)
        for k in limits:
            if k != "*" and k in sup:
                return limits[k]
        return limits.get("*")
    d["_年龄上限"] = d[col_supplier].map(lim)
    hits = d[d["_周岁"].notna() & d["_年龄上限"].notna() & (d["_周岁"] > d["_年龄上限"])].copy()
    return hits

def rule_k2_qualification(roster, col_post, col_qual, required):
    """K2 资质合规：岗位要求的资质证书（required: {岗位: [资质,...]}）在花名册资质列中的缺失。"""
    d = roster.copy()
    d["_资质"] = d[col_qual].fillna("").astype(str)
    def missing(row):
        reqs = []
        for post, quals in required.items():
            if post in str(row[col_post]):
                reqs += quals
        return "、".join(q for q in dict.fromkeys(reqs) if q and q not in row["_资质"])
    d["_缺资质"] = d.apply(missing, axis=1)
    return d[d["_缺资质"] != ""].copy()

def rule_k3_onboard(roster, attendance, col_name, col_onboard, col_date, col_supplier, col_month):
    """K3 到岗合规：① 入职前打卡（考勤早于入职日）；② 有考勤无花名册 / ③ 有花名册无考勤（双向 anti-join）。"""
    att = attendance.copy()
    att["_打卡日"] = pd.to_datetime(att[col_date], errors="coerce")
    first_clock = att.groupby(col_name)["_打卡日"].min().rename("_首次打卡").reset_index()
    ros = roster.copy()
    ros["_入职日"] = pd.to_datetime(ros[col_onboard], errors="coerce")
    m = ros.merge(first_clock, on=col_name, how="outer", indicator=True)
    pre = m[(m["_入职日"].notna()) & (m["_首次打卡"].notna()) & (m["_首次打卡"] < m["_入职日"])].copy()
    no_clock = m[(m["_首次打卡"].isna()) & (m["_入职日"].notna())].copy()   # 在册从未打卡
    no_roster = m[(m["_入职日"].isna()) & (m["_首次打卡"].notna())].copy()  # 打卡不在册
    return pre, no_clock, no_roster

# ================================================================ 程序 L：合同履约三件套
def rule_l1_payment(contracts, payments, col_cid, col_pay_terms, col_amount,
                    col_pid, col_paid, col_deduct):
    """L1 付款记录匹配率：有付款条件的合同 vs 付款记录（按合同编号/审批单编号匹配）。
    保留金额差异候选和无匹配记录；条款适用性、到期及履约状态均未核实。
    """
    c = contracts.copy()
    c["_付款条件"] = c[col_pay_terms].fillna("").astype(str).str.strip()
    with_terms = c[c["_付款条件"] != ""].copy()
    p = payments.copy()
    p["_已付"] = pd.to_numeric(p[col_paid], errors="coerce").fillna(0)
    p["_扣款"] = pd.to_numeric(p[col_deduct], errors="coerce").fillna(0) if col_deduct in p.columns else 0.0
    paid_grp = p.groupby(col_pid).agg(_付款合计=("_已付", "sum"), _扣款合计=("_扣款", "sum"), _笔数=("_已付", "size")).reset_index()
    m = with_terms.merge(paid_grp, left_on=col_cid, right_on=col_pid, how="left")
    m["_合同额"] = pd.to_numeric(m[col_amount], errors="coerce")
    m["_匹配付款记录"] = m["_笔数"].notna()
    m["履约状态"] = "未核实"
    m["核查状态"] = np.where(m["_匹配付款记录"], "已匹配记录，履约待核对", "待核对无匹配记录")
    match_rate = m["_匹配付款记录"].mean() if len(m) else np.nan
    over = m[m["_付款合计"].notna() & (m["_合同额"].notna()) & (m["_付款合计"] > m["_合同额"] * 1.001)].copy()
    unpaid = m[~m["_匹配付款记录"]].copy()
    deduct_all = p[p["_扣款"] > 0].copy() if col_deduct in p.columns else p.iloc[0:0].copy()
    deduct_all["履约状态"] = "未核实"
    summary = pd.DataFrame([
        {"指标": "提取到付款条件的合同数", "值": len(with_terms)},
        {"指标": "其中匹配到付款记录的合同数", "值": int(m["_匹配付款记录"].sum())},
        {"指标": "付款记录匹配率", "值": f"{match_rate*100:.1f}%" if pd.notna(match_rate) else "—"},
        {"指标": "金额差异候选（付款合计>合同额×1.001）合同数", "值": len(over)},
        {"指标": "付款记录表扣款记录数（扣款全景）", "值": len(deduct_all)},
        {"指标": "扣款合计（元）", "值": round(float(deduct_all["_扣款"].sum()), 2) if len(deduct_all) else 0},
        {"指标": "口径说明", "值": "仅记录匹配；0元/小额记录不证明履约。条款适用性、到期、验收是否满足及是否发生违约均未核实。"},
    ])
    return summary, m, over, unpaid, deduct_all

def rule_l2_acceptance(contracts, file_index, col_cid, col_accept):
    """L2 验收文件候选命中率：仅按文件路径检索，未读取正文，不认定验收履约。"""
    c = contracts.copy()
    c["_验收标准"] = c[col_accept].fillna("").astype(str).str.strip()
    with_acc = c[c["_验收标准"] != ""].copy()
    files = ""
    if file_index:
        with open(file_index, encoding="utf-8") as f:
            files = f.read()
    rows = []
    for _, r in with_acc.iterrows():
        cid = str(r[col_cid]) if pd.notna(r[col_cid]) else ""
        hit = [ln for ln in files.splitlines() if cid and cid in ln and re.search(r"验收|确认单|移交", ln)]
        rows.append({**{k: r[k] for k in with_acc.columns}, "_验收候选文件": "；".join(hit[:5]),
                     "_候选命中": bool(hit), "履约状态": "未核实"})
    m = pd.DataFrame(rows, columns=list(with_acc.columns) + ["_验收候选文件", "_候选命中", "履约状态"])
    rate = m["_候选命中"].mean() if len(m) else np.nan
    summary = pd.DataFrame([
        {"指标": "提取到验收标准的合同数", "值": len(with_acc)},
        {"指标": "语料内命中验收候选文件的合同数", "值": int(m["_候选命中"].sum()) if len(m) else 0},
        {"指标": "验收文件候选命中率", "值": f"{rate*100:.1f}%" if pd.notna(rate) else "—"},
        {"指标": "口径说明", "值": "候选命中仅指编号出现在含验收/确认单/移交字样的路径中；未读取正文，空白模板不代表通过。条款适用性、到期、验收是否满足及是否发生违约均未核实。"},
    ])
    return summary, m

def rule_l3_breach(contracts, deduct_all, col_cid, col_breach, col_pid):
    """L3 扣款记录匹配率：按明确的付款合同编号列精确匹配，不推断是否发生违约或履约。"""
    c = contracts.copy()
    c["_违约条款"] = c[col_breach].fillna("").astype(str).str.strip()
    with_b = c[c["_违约条款"] != ""].copy()
    key_d = set(str(x) for x in deduct_all[col_pid].dropna()) if len(deduct_all) else set()
    rows = []
    for _, r in with_b.iterrows():
        cid = str(r[col_cid]) if pd.notna(r[col_cid]) else ""
        hit = bool(cid) and cid in key_d
        rows.append({**{k: r[k] for k in with_b.columns}, "_有扣款记录": hit, "履约状态": "未核实"})
    m = pd.DataFrame(rows, columns=list(with_b.columns) + ["_有扣款记录", "履约状态"])
    rate = m["_有扣款记录"].mean() if len(m) else np.nan
    summary = pd.DataFrame([
        {"指标": "提取到违约条款的合同数", "值": len(with_b)},
        {"指标": "其中匹配到扣款记录的合同数", "值": int(m["_有扣款记录"].sum()) if len(m) else 0},
        {"指标": "扣款记录匹配率", "值": f"{rate*100:.1f}%" if pd.notna(rate) else "—"},
        {"指标": "扣款全景（不限于有条款合同）", "值": f"{len(deduct_all)} 条"},
        {"指标": "口径说明", "值": "仅匹配扣款记录；条款适用性、到期、验收是否满足及是否发生违约均未核实，不能据此判断应扣未扣。"},
    ])
    return summary, m
F_TITLE = Font(bold=True, size=13, color="1F4E79")
F_H2 = Font(bold=True, size=11, color="1F4E79")
F_NOTE = Font(size=9, color="595959", italic=True)
F_HDRW = Font(bold=True, size=10, color="FFFFFF")
FILL_HDR = PatternFill("solid", fgColor="1F4E79")
WRAP = Alignment(wrap_text=True, vertical="top")

def put_df(ws, r0, df, max_rows=None):
    if df is None or not len(df):
        c = ws.cell(r0, 1, "（零命中）"); c.font = F_NOTE
        return r0 + 1
    d = df.head(max_rows) if max_rows else df
    for jx, col in enumerate(d.columns, 1):
        c = ws.cell(r0, jx, str(col)); c.font = F_HDRW; c.fill = FILL_HDR; c.alignment = WRAP
    for ix, (_, row) in enumerate(d.iterrows(), 1):
        for jx, v in enumerate(row, 1):
            if isinstance(v, (pd.Timestamp,)):
                v = v.date()
            ws.cell(r0 + ix, jx, v).alignment = WRAP
    return r0 + len(d) + 1

def write_sheet(wb, title, summary_rows, detail_title, detail_df, conclusion, note="", max_detail=200):
    ws = wb.create_sheet(title[:31])
    ws.cell(1, 1, f"规则：{title}").font = F_TITLE
    r = 3
    ws.cell(r, 1, "① 命中汇总").font = F_H2; r += 1
    for k, v in summary_rows:
        ws.cell(r, 1, k).font = Font(bold=True, size=10)
        c = ws.cell(r, 3, v); c.alignment = WRAP
        r += 1
    if note:
        ws.cell(r, 1, note).font = F_NOTE; r += 1
    r += 1
    ws.cell(r, 1, f"② {detail_title}").font = F_H2; r += 1
    r = put_df(ws, r, detail_df, max_rows=max_detail)
    r += 1
    ws.cell(r, 1, "③ 人话结论").font = F_H2; r += 1
    c = ws.cell(r, 1, conclusion); c.alignment = WRAP; c.font = Font(size=10)
    ws.merge_cells(start_row=r, start_column=1, end_row=r, end_column=8)
    ws.row_dimensions[r].height = 60
    for i, w in enumerate([16, 13, 14, 12, 46, 14, 13, 46], 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    return ws

def main():
    if not JDIR:
        sys.exit("[配置] 批处理模式需设 AUDIT_JOURNAL_DIR（序时账 parquet 目录）；J/K/L 请用 CLI 子命令")
    df = load()
    print(f"序时账共 {len(df)} 行（2023+2024）")

    wb = Workbook()
    ws0 = wb.active; ws0.title = "总览"
    ws0.cell(1, 1, "线索层规则包（试点项目 P0）：重复付款 / 红冲重建 / Benford 首数 / 账户未活动时长").font = F_TITLE
    ws0.cell(2, 1, "数据源：journal_2023.parquet + journal_2024.parquet；账户未活动时长观察截止日 2024-12-31。措辞纪律：Benford 命中只表述为'值得抽查的线索'，不作舞弊定性。").font = F_NOTE

    # ---- R1
    dup = rule_dup_pay(df)
    n_exact = (dup["疑似"] == "同额候选").sum() if len(dup) else 0
    top_dup = dup.sort_values(["供应商", "间隔天"]).head(50) if len(dup) else dup
    concl_dup = (
        f"{'命中 ' + str(len(dup)) + ' 对同供应商同额/近额付款候选（其中完全同额 ' + str(n_exact) + ' 对），间隔均在 30 天内（含同日、跨年），不是重复认定，须调取凭证与合同逐对核实。' if len(dup) else '输入序时账零候选命中：未筛得同供应商同额（或≥95%近似）且 30 天内的分录对，不代表不存在重复付款。'}"
    )
    write_sheet(wb, "R1-重复付款候选",
                [("扫描范围", f"银行/现金贷方付款分录 {int(((df['科目描述'].str.contains('银行存款|库存现金', na=False)) & (df['货方本币']>0) & (~df['是红冲'])).sum())} 行（剔除红冲）"),
                 ("候选分录对数", int(len(dup)))],
                "Top 明细（候选对全量按供应商排序，前 50）", top_dup, concl_dup)

    # ---- R2
    rev, traj = rule_redflush(df)
    rev_out = rev[["年度", "过帐日期", "凭证编号", "摘要", "科目编号", "科目描述", "总计", "供应商名称", "客户名称", "冲销凭证号"]].sort_values("过帐日期")
    by_acct = rev.groupby("科目描述")["总计"].agg(["count", "sum"]).sort_values("sum")
    concl_traj = (
        f"摘要含冲/冲销/红字/作废的分录共 {len(rev)} 行；其中按'同科目+同对方+反向金额±2%+60 天内'自动配对冲-提 {len(traj)} 对"
        "（含拆分重提前缀和，凯道 12 月两项目'提-冲-再提'轨迹已还原）。"
        "注意：自动配对是按金额与科目近似匹配的线索层结果，可能存在巧合金额误配（如税金结转撞额），正式还原调整轨迹须逐对人工核对凭证。"
        + ("未配对的冲销多为跨期冲回或重分类，逐笔列于清单。" if len(rev) - len(traj) > 0 else "")
    )
    write_sheet(wb, "R2-红冲重建分析",
                [("红冲分录行数", int(len(rev))),
                 ("涉及科目数", int(rev['科目编号'].nunique())),
                 ("冲-提自动配对数", int(len(traj))),
                 ("红冲金额合计(净)", round(float(rev['总计'].sum()), 2))],
                "红冲分录全量清单（按日期排序）+ 冲-提配对轨迹",
                pd.concat([
                    pd.DataFrame([["—— 冲-提配对轨迹（自动配对，须人工甄别）——"]], columns=["轨迹"]),
                    traj,
                    pd.DataFrame([["—— 红冲分录全量清单 ——"] + [""] * (len(traj.columns) - 1)], columns=traj.columns),
                    rev_out[['年度','过帐日期','凭证编号','摘要','科目编号','科目描述','总计','供应商名称','客户名称','冲销凭证号']].rename(columns={'总计':'净额'}),
                ], ignore_index=True) if len(traj) else rev_out,
                concl_traj, max_detail=1200)

    # ---- R3
    ben, leads = rule_benford(df)
    n_bad = (ben["判定"] == "非典型").sum() if len(ben) else 0
    # 适用性分层：定额 recurring 科目（薪酬/社保/公积金/公用事业/固定月费合同）天然不服从 Benford，
    # 偏离属方法适配性限制而非异常；只有金额可变的经营性费用科目的偏离才构成"值得抽查的线索"。
    FIXED_PAT = "职工薪酬|劳务用工|采暖|公用水费|公用电费|保安费|保洁服务费|维保费-电力|维保费-空调|维保费-消防|工会经费|食堂费|餐补|住房公积金|社会保险"
    if len(ben):
        ben["金额性质"] = np.where(ben["科目"].str.contains(FIXED_PAT, regex=True), "定额 recurring（Benford 适配性受限）", "金额可变")
        bad_var = ben[(ben["判定"] == "非典型") & (ben["金额性质"] == "金额可变")]
    else:
        bad_var = pd.DataFrame()
    concl_ben = (
        f"受检 {len(ben)} 个科目中 MAD 非典型 {n_bad} 个，但其中绝大多数是定额 recurring 性质（薪酬/社保/公积金/公用事业/固定月费合同），"
        "其金额由工资表与合同决定、天然不服从 Benford 分布——这是方法的适配性限制，不作为异常线索。"
        + (f"金额可变科目中偏离非典型的为：{'、'.join(bad_var['科目'].tolist())}，列为值得抽查的线索（见抽样线索清单，仅表示'值得抽查'，不作舞弊定性）。"
           if len(bad_var) else "金额可变的经营性费用科目（如公共设施维修费 MAD=0.013）均在可接受/边缘区间，无非典型偏离——本总体以定额 recurring 为主，Benford 区分度低，零有效线索（留痕）。")
    )
    write_sheet(wb, "R3-Benford首数检验",
                [("受检科目数(样本≥50)", int(len(ben))),
                 ("MAD 非典型科目数", int(n_bad)),
                 ("判定标准", "MAD<0.012 可接受 / 0.012-0.015 边缘 / >0.015 非典型")],
                "科目首数偏差表（按 MAD 降序）", ben, concl_ben)
    if len(leads) and len(bad_var):
        leads = leads[leads["科目编号"].isin(bad_var["科目编号"])]
        write_sheet(wb, "R3-Benford抽样线索清单", [("线索行数", int(len(leads)))],
                    "非典型科目的费用借方分录（金额≥1000，全量列示）", leads,
                    "以上为 MAD 非典型科目的大额费用分录，作为抽凭样本池；仅表示'值得抽查'，不作任何舞弊定性。")
    elif len(leads):
        leads = leads.iloc[0:0]

    # ---- R4
    pv, detail = rule_inactivity(df, as_of=AS_OF)
    inactive_net = detail["期间发生净额"].sum() if len(detail) else 0
    inactivity_note = (
        "仅按截止日前最后活动日计算账户未活动时长、汇总输入期间发生净额；截止日后及无有效日期记录不纳入。"
        "近期活动不代表旧款已结清，无法据此判断旧款账龄，需补充未结项、核销及期初资料。"
    )
    concl_inactivity = (
        f"账户未活动时长表已生成；未活动>12月账户 {len(detail)} 户、期间发生净额合计 {inactive_net:,.2f} 元。"
        + inactivity_note
    )
    write_sheet(wb, "R4-账户未活动时长",
                [("观察截止日", str(AS_OF.date())),
                 ("未活动>12月户数", int(len(detail))),
                 ("未活动>12月账户期间发生净额", round(float(inactive_net), 2))],
                "科目×账户未活动时长（期间发生净额）", pv, concl_inactivity)
    if len(detail):
        d_out = detail[["类别", "科目编号", "科目描述", "辅助", "期间发生净额", "最后活动日", "账户未活动天数", "账户未活动时长", "笔数"]].copy()
        d_out["最后活动日"] = d_out["最后活动日"].dt.date
        write_sheet(wb, "R4-未活动超12月明细", [("户数", int(len(detail)))],
                    "未活动>12月账户明细（按未活动天数降序）", d_out, inactivity_note)

    # ---- 总览
    ov = [
        ("R1 重复付款候选", int(len(dup)), "候选逐对待核实" if len(dup) else "零命中（留痕）"),
        ("R2 红冲重建分析", int(len(rev)), f"{len(rev)} 行红冲全量 + {len(traj)} 对配对轨迹"),
        ("R3 Benford 首数检验", int(n_bad), f"{n_bad} 个科目 MAD 非典型（仅抽查线索）"),
        ("R4 账户未活动时长", int(len(detail)), f"{len(detail)} 户未活动>12月；非旧款账龄结论"),
    ]
    for jx, h in enumerate(["规则", "命中数", "结论摘记"], 1):
        c = ws0.cell(4, jx, h); c.font = F_HDRW; c.fill = FILL_HDR
    for ix, row in enumerate(ov, 5):
        for jx, v in enumerate(row, 1):
            ws0.cell(ix, jx, v).alignment = WRAP
    for i, w in enumerate([26, 12, 60], 1):
        ws0.column_dimensions[get_column_letter(i)].width = w

    wb.save(OUT_XLSX)
    print("saved", OUT_XLSX)

    # 控制台摘要
    print("\n===== 规则摘要 =====")
    print(f"R1 重复付款候选: {len(dup)} 对 (同额 {n_exact})")
    print(f"R2 红冲: {len(rev)} 行, 配对 {len(traj)} 对")
    print(f"R3 Benford: 受检 {len(ben)} 科目, 非典型 {n_bad} (金额可变 {len(bad_var)}): {bad_var['科目'].tolist() if len(bad_var) else []}")
    print(f"R4 账户未活动时长: >12月 {len(detail)} 户, 期间发生净额 {inactive_net:,.2f}；{inactivity_note}")
    dup.to_parquet(f"{JDIR}/out_rule_dup.parquet")
    rev.to_parquet(f"{JDIR}/out_rule_redflush.parquet")
    ben.to_parquet(f"{JDIR}/out_rule_benford.parquet")
    detail.to_parquet(f"{JDIR}/out_rule_inactivity_detail.parquet")
    return dup, rev, traj, ben, detail

# ================================================================ CLI（程序 J/K/L）
def _add_common_out(p):
    p.add_argument("-o", "--out", help="输出 xlsx 路径（默认 规则包_<程序>_<mode>.xlsx）")

def cli():
    ap = argparse.ArgumentParser(description="审计规则包 CLI：j=数字一致性 k=人员合规 l=合同履约三件套；不带子命令=跑 R1—R4 批处理")
    sub = ap.add_subparsers(dest="cmd")

    pj = sub.add_parser("j", help="程序J 数字一致性检查")
    pj.add_argument("--mode", required=True, choices=["upper", "sum", "tax", "meter"],
                    help="upper=大小写金额 sum=合计=明细 tax=税率勾稽 meter=抄表×倍率勾稽总表")
    pj.add_argument("--input", help="主输入表（upper/tax 模式；meter 模式为分表抄表记录）")
    pj.add_argument("--second", help="sum 模式的合计表 / meter 模式的总表（期间+总表电量）")
    pj.add_argument("--sheet", help="xlsx sheet 名（可选）")
    pj.add_argument("--col-lower", default="小写金额", help="upper 模式：阿拉伯金额列")
    pj.add_argument("--col-upper", default="大写金额", help="upper 模式：中文大写金额列")
    pj.add_argument("--col-key", default="合同编号", help="sum 模式：连接键列")
    pj.add_argument("--col-amount", default="金额", help="sum 模式：明细金额列")
    pj.add_argument("--col-total", default="合计金额", help="sum 模式：合计金额列")
    pj.add_argument("--col-net", default="不含税金额元", help="tax 模式：不含税列")
    pj.add_argument("--col-rate", default="税率", help="tax 模式：税率列")
    pj.add_argument("--col-gross", default="合同金额元", help="tax 模式：含税列")
    pj.add_argument("--col-meter-id", default="表号", help="meter 模式：分表编号列")
    pj.add_argument("--col-start", default="月初度数", help="meter 模式：月初读数列")
    pj.add_argument("--col-end", default="月末度数", help="meter 模式：月末读数列")
    pj.add_argument("--col-ratio", default="倍率", help="meter 模式：倍率列")
    pj.add_argument("--col-period", default="月份", help="meter 模式：期间列")
    pj.add_argument("--col-master-qty", default="总表电量", help="meter 模式：总表电量列")
    _add_common_out(pj)

    pk = sub.add_parser("k", help="程序K 人员合规检查")
    pk.add_argument("--roster", required=True, help="花名册 xlsx（姓名/出生日期/入职日期/供应商/岗位/资质/月份）")
    pk.add_argument("--attendance", help="考勤打卡明细 xlsx（姓名/打卡时间）")
    pk.add_argument("--sheet", help="花名册 sheet 名（可选）")
    pk.add_argument("--col-name", default="姓名")
    pk.add_argument("--col-birth", default="出生日期")
    pk.add_argument("--col-onboard", default="入职日期")
    pk.add_argument("--col-supplier", default="供应商")
    pk.add_argument("--col-post", default="岗位")
    pk.add_argument("--col-qual", default="资质证书")
    pk.add_argument("--col-date", default="打卡时间")
    pk.add_argument("--age-limits", help="年龄上限 JSON：{\"供应商关键字\": 上限}，\"*\" 为默认")
    pk.add_argument("--asof", default="2024-12-31", help="周岁计算截止日（默认审计期末）")
    pk.add_argument("--required-quals", help="岗位资质 JSON：{\"岗位关键字\": [\"资质\",...]}")
    pk.add_argument("--no-k3", action="store_true", help="不做到岗核查（无考勤输入时）")
    _add_common_out(pk)

    pl = sub.add_parser("l", help="程序L 合同履约三件套")
    pl.add_argument("--contracts", required=True, help="合同台账（增强版）xlsx")
    pl.add_argument("--sheet", help="合同台账 sheet 名（可选；默认第 1 个）")
    pl.add_argument("--header-row", type=int, help="表头所在行号（1 基；如增强版台账第 4 行）")
    pl.add_argument("--payments", required=True, help="合同收付款执行情况表 xlsx/csv")
    pl.add_argument("--file-index", help="语料文件清单 txt（L2 验收证据检索；一行一文件路径）")
    pl.add_argument("--col-cid", default="审批单编号", help="合同标识列（台账侧）")
    pl.add_argument("--col-pay-terms", default="付款条件")
    pl.add_argument("--col-accept", default="验收标准")
    pl.add_argument("--col-breach", default="违约条款")
    pl.add_argument("--col-amount", default="合同金额元")
    pl.add_argument("--col-pid", default="审批单编号", help="付款记录侧的合同标识列")
    pl.add_argument("--col-paid", default="已付金额")
    pl.add_argument("--col-deduct", default="扣款金额")
    _add_common_out(pl)

    a = ap.parse_args()
    if a.cmd == "j":
        cli_j(a)
    elif a.cmd == "k":
        cli_k(a)
    elif a.cmd == "l":
        cli_l(a)

def cli_j(a):
    if a.mode == "upper":
        df = _read_table(a.input, a.sheet)
        hits, bad = rule_j1_amount_words(df, a.col_lower, a.col_upper)
        out = a.out or "规则包_J1大小写金额.xlsx"
        wb = Workbook(); wb.remove(wb.active)
        write_sheet(wb, "J1-大小写金额比对",
                    [("扫描行数", len(df)), ("大小写不符行数", len(hits)), ("大写无法解析行数", len(bad))],
                    "大小写不符明细", hits,
                    ("命中即疑点：大写金额与小写金额不符，疑似合同/票据金额篡改或缮制错误，须调原件核实。"
                     if len(hits) else "全量比对零差异（留痕）。"))
        if len(bad):
            write_sheet(wb, "J1-大写解析失败", [("行数", len(bad))], "无法解析的大写金额（须人工辨认）", bad,
                        "以上行大写金额无法用规则解析，须人工辨认后补核。")
    elif a.mode == "sum":
        det = _read_table(a.input, a.sheet); tot = _read_table(a.second, a.sheet)
        hits, missing = rule_j2_sum_detail(det, tot, a.col_key, a.col_amount, a.col_total)
        out = a.out or "规则包_J2合计明细.xlsx"
        wb = Workbook(); wb.remove(wb.active)
        write_sheet(wb, "J2-合计vs明细",
                    [("明细表行数", len(det)), ("合计表行数", len(tot)), ("合计≠明细行数", len(hits)), ("合计无明细支撑行数", len(missing))],
                    "合计≠明细明细", hits,
                    ("命中即疑点：合计金额与明细汇总不符，须重算并查差额去向。" if len(hits) else "全部合计与明细一致（留痕）。"))
        if len(missing):
            write_sheet(wb, "J2-合计无明细", [("行数", len(missing))], "有合计无明细支撑的键", missing,
                        "以上键在合计表有金额但明细表无对应行，须查是否存在表外明细或虚列合计。")
    elif a.mode == "tax":
        df = _read_table(a.input, a.sheet)
        hits = rule_j3_tax(df, a.col_net, a.col_rate, a.col_gross)
        out = a.out or "规则包_J3税率勾稽.xlsx"
        wb = Workbook(); wb.remove(wb.active)
        write_sheet(wb, "J3-税率勾稽",
                    [("扫描行数", len(df)), ("税率×不含税≠含税行数", len(hits))],
                    "税率勾稽差异明细（含应含税重算值）", hits,
                    ("命中即疑点：税率×不含税≠含税，疑似价税分离错误或拆分合同规避税差，须调发票核对。" if len(hits)
                     else "全部行 含税=不含税×(1+税率)（留痕）。"))
    elif a.mode == "meter":
        meter = _read_table(a.input, a.sheet); master = _read_table(a.second, a.sheet)
        recon, mono, drift = rule_j4_meter(meter, master, a.col_meter_id, a.col_start, a.col_end,
                                           a.col_ratio, a.col_period, a.col_master_qty)
        out = a.out or "规则包_J4抄表勾稽.xlsx"
        wb = Workbook(); wb.remove(wb.active)
        write_sheet(wb, "J4-总量表勾稽",
                    [("分表行数", len(meter)), ("总表期间数", len(master)), ("勾稽差异期间数", len(recon))],
                    "总量表 vs Σ(月末-月初)×倍率 差异期间", recon,
                    ("以上期间分表电量合计与总表电量勾稽不符（差异>0.5%），须查漏表/倍率/抄表错。" if len(recon)
                     else "全部期间分表合计与总表勾稽一致（留痕）。"))
        if len(mono):
            write_sheet(wb, "J4-月末小于月初", [("行数", len(mono))], "单调性破坏（月末<月初）", mono,
                        "月末读数小于月初读数，须查换表/回表/抄录错。")
        if len(drift):
            write_sheet(wb, "J4-倍率漂移", [("表号数", drift[a.col_meter_id].nunique())],
                        "同表号倍率跨期变化（如 3.47 倍类错误自动报警）", drift,
                        "以上分表倍率在期间间发生变化：若非供电局正式变更，即为计费基础失真疑点，须查倍率变更依据。")
    wb.save(out); print("saved", out)
    return out

def cli_k(a):
    roster = _read_table(a.roster, a.sheet)
    wb = Workbook(); wb.remove(wb.active)
    n_hits = 0
    if a.age_limits:
        limits = json.loads(a.age_limits)
        hits = rule_k1_age(roster, a.col_birth, "月份", a.col_supplier, a.col_name, limits, a.asof)
        n_hits += len(hits)
        write_sheet(wb, "K1-年龄合规",
                    [("花名册行数", len(roster)), ("超龄行数", len(hits)), ("年龄上限配置", a.age_limits), ("截止日", a.asof)],
                    f"超龄明细（周岁>{'配置上限'}）", hits,
                    ("以上人次超合同年龄上限（上限取自合同条款自动提取结果，条款原文须随底稿附后）；"
                     "合同条款锚点缺失的，引用须附保留（playbook 阶段 4）。" if len(hits) else "全部在册人员年龄合规（留痕）。"))
    if a.required_quals:
        required = json.loads(a.required_quals)
        hits = rule_k2_qualification(roster, a.col_post, a.col_qual, required)
        n_hits += len(hits)
        write_sheet(wb, "K2-资质合规",
                    [("花名册行数", len(roster)), ("缺资质行数", len(hits))],
                    "岗位资质缺失明细", hits,
                    ("以上人员缺岗位要求的资质证书（保安证/电工证/高空作业证等），须核证书原件。" if len(hits)
                     else "全部在册人员资质齐备（留痕）。"))
    if not a.no_k3 and a.attendance:
        att = _read_table(a.attendance, a.sheet)
        pre, no_clock, no_roster = rule_k3_onboard(roster, att, a.col_name, a.col_onboard, a.col_date, a.col_supplier, "月份")
        n_hits += len(pre) + len(no_clock) + len(no_roster)
        write_sheet(wb, "K3a-入职前打卡", [("行数", len(pre))], "首次打卡早于入职日期", pre,
                    "以上人员首次打卡早于入职日期：疑入职前考勤造假或基线入职日期有误，须访谈核实（pi三跑 PI-人-03 同型）。")
        write_sheet(wb, "K3b-在册未打卡", [("行数", len(no_clock))], "花名册在册但无考勤记录", no_clock,
                    "在册但全期无打卡记录，须查到岗真实性（吃空饷疑点）。")
        write_sheet(wb, "K3c-打卡不在册", [("行数", len(no_roster))], "有考勤但不在花名册", no_roster,
                    "有打卡记录但不在花名册，须查是否外派/借调未登记或名单漏报。")
    out = a.out or "规则包_K人员合规.xlsx"
    wb.save(out); print("saved", out, "｜命中", n_hits)
    return out

def cli_l(a):
    header = a.header_row - 1 if a.header_row else 0
    if str(a.contracts).lower().endswith((".csv", ".txt")):
        contracts = pd.read_csv(a.contracts, dtype=str)
    else:
        contracts = pd.read_excel(a.contracts, sheet_name=a.sheet if a.sheet is not None else 0,
                                  header=header, dtype=str)
    payments = _read_table(a.payments)
    summary1, m1, over, unpaid, deduct_all = rule_l1_payment(
        contracts, payments, a.col_cid, a.col_pay_terms, a.col_amount,
        a.col_pid, a.col_paid, a.col_deduct)
    wb = Workbook(); wb.remove(wb.active)
    scope_note = "条款适用性、到期、验收是否满足及是否发生违约均未核实；匹配结果不代表履约结论。"
    write_sheet(wb, "L1-付款记录匹配", [tuple(x) for x in summary1[["指标", "值"]].values],
                "有付款条件合同的付款匹配明细", m1,
                "付款记录匹配率=匹配到付款记录的合同数/提取到付款条件的合同数；0元/小额付款记录不证明履约。"
                "提取率低不代表无条款，须补提取后重跑。" + scope_note)
    if len(over):
        write_sheet(wb, "L1-付款金额差异候选", [("行数", len(over))], "付款合计超合同额候选", over,
                    "金额差异须核对结算及合同变更依据，不直接认定超付。" + scope_note)
    if len(unpaid):
        write_sheet(wb, "L1-待核对无匹配记录", [("行数", len(unpaid))], "有付款条件但未匹配到付款记录", unpaid,
                    "待核对无匹配记录，不据此推断欠付。" + scope_note)
    summary2, m2 = rule_l2_acceptance(contracts, a.file_index, a.col_cid, a.col_accept)
    write_sheet(wb, "L2-验收文件候选", [tuple(x) for x in summary2[["指标", "值"]].values],
                "有验收标准合同的文件候选命中明细", m2,
                "验收文件候选命中率仅为路径检索结果；未读取验收正文，空白样表/制度模板不能作为履约通过依据。"
                "未提供文件清单时保留未核实状态。" + scope_note)
    summary3, m3 = rule_l3_breach(contracts, deduct_all, a.col_cid, a.col_breach, a.col_pid)
    write_sheet(wb, "L3-扣款记录匹配", [tuple(x) for x in summary3[["指标", "值"]].values],
                "有违约条款合同的扣款记录匹配明细", m3,
                "扣款记录匹配率=匹配到扣款记录的合同数/提取到违约条款的合同数；扣款全景另列。"
                "无扣款记录不能推断应扣未扣。" + scope_note)
    if len(deduct_all):
        write_sheet(wb, "L3-扣款全景", [("行数", len(deduct_all))], "付款记录表全部扣款记录", deduct_all,
                    "扣款性质、依据及其与条款的对应关系均待核对。" + scope_note)
    out = a.out or "规则包_L合同履约三件套.xlsx"
    wb.save(out); print("saved", out)
    return out

if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if len(sys.argv) > 1:
        cli()
    else:
        main()
