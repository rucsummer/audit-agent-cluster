#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# 审计数据执行引擎 v1.1（docs/审计数据执行引擎_立项_v0.8.30.md）
# 分工：引擎当助理（画像/通用自洽/受控执行/归档），AI 当审计师（看画像→写业务检查→归因）。
# 通用性红线：行不过 LLM；输入只是"表"，不关心业务；50 万行级（DuckDB 向量化/流式）。
# 列名任意（可含括号/斜线/中文）：全部 SQL 标识符走 q() 双引号引用；公式支持 "带引号列名"。
# 用法：
#   python scripts/ae.py ingest <文件> --table <名> [--sheet 名]      # 结构化入引擎库
#   python scripts/ae.py profile --table <名>                          # 数据画像
#   python scripts/ae.py check --table <名> [--join 表B:键列]          # 通用自洽六检
#   python scripts/ae.py run --table <名> --rule <yaml>                # 受控执行 AI 写的检查
# 库文件：--db <路径，默认 analysis/审计引擎/ae.duckdb>
import argparse, hashlib, json, os, re, sys, datetime

def open_db(path, readonly=False):
    import duckdb
    if readonly:
        # 只读连接（遗留清单 DR-F6ECADC4）：检索/画像/运行单的源库读取不可写库
        if not os.path.exists(path):
            raise SystemExit(f"引擎库不存在（只读模式不建库）：{path}——先 ingest 建库")
        return duckdb.connect(path, read_only=True)
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    return duckdb.connect(path)
def q(c):
    return '"' + str(c).replace('"', '') + '"'  # SQL 标识符引用：列名/表名可含任意字符

def fp(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:16]

def norm_name(s):
    return re.sub(r"[^\w一-鿿]", "_", str(s))[:60]

# ── ingest：文件 → 类型化表 ──
def cmd_ingest(db, args):
    src, table = args.file, norm_name(args.table)
    ext = os.path.splitext(src)[1].lower()
    if ext in (".xlsx", ".xlsm"):
        import pandas as pd
        xf = pd.ExcelFile(src)
        written = []
        for i, sn in enumerate(xf.sheet_names):
            df = xf.parse(sn)
            tname = table if i == 0 else f"{table}__{norm_name(sn)}"
            db.register("df_tmp", df)
            db.execute(f"CREATE OR REPLACE TABLE {q(tname)} AS SELECT * FROM df_tmp")
            written.append({"table": tname, "rows": len(df)})
        print(json.dumps({"ok": True, "sheets": written, "input_fp": fp(src)}, ensure_ascii=False)); return
    if ext == ".csv":
        db.execute(f"CREATE OR REPLACE TABLE {q(table)} AS SELECT * FROM read_csv({src!r}, header=true, all_varchar=false, sample_size=-1)")
    elif ext == ".jsonl":
        db.execute(f"CREATE OR REPLACE TABLE {q(table)} AS SELECT * FROM read_ndjson({src!r}, format='auto', auto_detect=true)")
    elif ext == ".parquet":
        # GraphRAG 表组（P2）：parquet 是 DuckDB 原生格式，零转换入引擎库；只由 runner ingest（单写者）
        db.execute(f"CREATE OR REPLACE TABLE {q(table)} AS SELECT * FROM read_parquet({src!r})")
    else:  # md 管道表：<!-- sheet: X --> 分段
        text = open(src, encoding="utf-8").read()
        blocks, cur_title, cur_rows = [], None, []
        def flush():
            if cur_rows: blocks.append((cur_title or f"t{len(blocks)+1}", cur_rows))
        for line in text.splitlines():
            m = re.match(r"<!--\s*sheet:\s*(.+?)\s*-->", line)
            if m: flush(); cur_title, cur_rows = norm_name(m.group(1)), []; continue
            line = line.strip()
            if line.startswith("|") and line.endswith("|"):
                cells = [c.strip() for c in line.strip("|").split("|")]
                if all(re.fullmatch(r":?-{2,}:?", c) for c in cells): continue
                cur_rows.append(cells)
        flush()
        if not blocks: print(json.dumps({"ok": False, "reason": "未识别到管道表"}, ensure_ascii=False)); sys.exit(1)
        import pandas as pd
        written = []
        for i, (title, rows) in enumerate(blocks):
            cols = [f"c{j}" for j in range(max(len(r) for r in rows))]
            tname = table if i == 0 else f"{table}__{title}"
            df = pd.DataFrame([r + [None] * (len(cols) - len(r)) for r in rows], columns=cols)
            db.register("df_tmp", df)
            db.execute(f"CREATE OR REPLACE TABLE {q(tname)} AS SELECT * FROM df_tmp")
            written.append({"table": tname, "rows": len(df)})
        print(json.dumps({"ok": True, "sheets": written, "input_fp": fp(src)}, ensure_ascii=False)); return
    n = db.execute(f"SELECT count(*) FROM {q(table)}").fetchone()[0]
    print(json.dumps({"ok": True, "table": table, "rows": n, "input_fp": fp(src)}, ensure_ascii=False))

# ── profile：列类型/分布/聚合/空值/重复/期间连续 ──
def cmd_profile(db, args):
    t = norm_name(args.table)
    cols = [r[0] for r in db.execute(f"DESCRIBE {q(t)}").fetchall()]
    n = db.execute(f"SELECT count(*) FROM {q(t)}").fetchone()[0]
    out = {"table": t, "rows": n, "columns": []}
    for c in cols:
        info = {"name": c}
        info["nulls"] = db.execute(f"SELECT count(*) FROM {q(t)} WHERE {q(c)} IS NULL").fetchone()[0]
        num = db.execute(f"SELECT count(*) FROM {q(t)} WHERE TRY_CAST({q(c)} AS DOUBLE) IS NOT NULL").fetchone()[0]
        if num > n * 0.8:
            info["type"] = "numeric"
            info["sum"] = db.execute(f"SELECT sum(TRY_CAST({q(c)} AS DOUBLE)) FROM {q(t)}").fetchone()[0]
            info["min"], info["max"] = db.execute(f"SELECT min(TRY_CAST({q(c)} AS DOUBLE)), max(TRY_CAST({q(c)} AS DOUBLE)) FROM {q(t)}").fetchone()
            info["distinct"] = db.execute(f"SELECT count(DISTINCT {q(c)}) FROM {q(t)}").fetchone()[0]
        else:
            info["type"] = "text"
            info["distinct"] = db.execute(f"SELECT count(DISTINCT {q(c)}) FROM {q(t)}").fetchone()[0]
            top = db.execute(f"SELECT {q(c)}, count(*) k FROM {q(t)} GROUP BY 1 ORDER BY k DESC LIMIT 3").fetchall()
            info["top_values"] = [[str(a), b] for a, b in top]
        dcnt = db.execute(f"SELECT count(*) FROM {q(t)} WHERE TRY_CAST({q(c)} AS DATE) IS NOT NULL OR regexp_matches(COALESCE(CAST({q(c)} AS VARCHAR),''), '^20\\d\\d[-年/.]\\d')").fetchone()[0]
        if dcnt > n * 0.8:
            info["type"] = "period"
            info["period_sample"] = [str(x[0]) for x in db.execute(f"SELECT DISTINCT {q(c)} FROM {q(t)} ORDER BY 1 LIMIT 4").fetchall()]
        out["columns"].append(info)
    print(json.dumps(out, ensure_ascii=False, default=str))

# ── check：通用自洽六检（纯数学，零业务）──
def cmd_check(db, args):
    t = norm_name(args.table)
    n = db.execute(f"SELECT count(*) FROM {q(t)}").fetchone()[0]
    cols = [r[0] for r in db.execute(f"DESCRIBE {q(t)}").fetchall()]
    nums = [c for c in cols if db.execute(f"SELECT count(*) FROM {q(t)} WHERE TRY_CAST({q(c)} AS DOUBLE) IS NOT NULL").fetchone()[0] > n * 0.8]
    findings = []

    # 1 合计自洽
    if len(nums) >= 2:
        for c in nums:
            tot = db.execute(f"SELECT sum(TRY_CAST({q(c)} AS DOUBLE)) FROM {q(t)}").fetchone()[0]
            hit = db.execute(f"SELECT count(*) FROM {q(t)} WHERE abs(TRY_CAST({q(c)} AS DOUBLE) - {tot or 0}) < 0.01").fetchone()[0]
            if hit: findings.append({"check": "合计自洽", "column": c, "detail": f"有 {hit} 行≈全表该列总和（{tot}），疑总计行混入明细"})

    # 2 列间恒等式发现（阈值 0.5：历史项目实案 87% 命中也要能发现并报违反行）
    import itertools
    for a, b in itertools.permutations(nums, 2):
        for c in nums:
            if c in (a, b): continue
            for op, sym in (("*", "×"), ("+", "+")):
                expr = f"TRY_CAST({q(a)} AS DOUBLE){op}TRY_CAST({q(b)} AS DOUBLE)"
                ok = db.execute(f"SELECT count(*) FROM {q(t)} WHERE abs({expr} - TRY_CAST({q(c)} AS DOUBLE)) <= 0.011").fetchone()[0]
                if n and ok / n >= 0.5:
                    bad = db.execute(f"SELECT count(*) FROM {q(t)} WHERE abs({expr} - TRY_CAST({q(c)} AS DOUBLE)) > 0.011").fetchone()[0]
                    if bad: findings.append({"check": "恒等式违反", "relation": f"{a}{sym}{b}≈{c}", "hit": ok, "hit_rate": round(ok / n, 3), "violations": bad})

    # 3 键完整性
    dup = db.execute(f"SELECT count(*) FROM (SELECT * FROM {q(t)} GROUP BY ALL HAVING count(*)>1)").fetchone()[0]
    if dup: findings.append({"check": "重复行", "groups": dup})
    if args.join:
        ot, key = args.join.split(":", 1)
        ot = norm_name(ot)
        left_miss = db.execute(f"SELECT count(*) FROM {q(t)} l ANTI JOIN {q(ot)} r ON l.{q(key)}=r.{q(key)}").fetchone()[0]
        right_miss = db.execute(f"SELECT count(*) FROM {q(ot)} r ANTI JOIN {q(t)} l ON l.{q(key)}=r.{q(key)}").fetchone()[0]
        findings.append({"check": "跨表对齐", "left_only": left_miss, "right_only": right_miss, "key": key})

    # 4 期间连续性
    per = [c for c in cols if db.execute(f"SELECT count(*) FROM {q(t)} WHERE regexp_matches(COALESCE(CAST({q(c)} AS VARCHAR),''), '^20\\d\\d[-年/.]\\d')").fetchone()[0] > n * 0.8]
    for c in per:
        vals = sorted({str(x[0]) for x in db.execute(f"SELECT DISTINCT {q(c)} FROM {q(t)}").fetchall()})
        ym = sorted({re.sub(r"[^0-9]", "", v)[:6] for v in vals if re.match(r"^20\d\d", v)})
        if len(ym) >= 3:
            gaps = []
            from datetime import date
            def to_d(s): return date(int(s[:4]), int(s[4:6]), 1)
            for x, y in zip(ym, ym[1:]):
                months = (to_d(y).year - to_d(x).year) * 12 + to_d(y).month - to_d(x).month
                if months > 1: gaps.append(f"{x}→{y}")
            if gaps: findings.append({"check": "期间断档", "column": c, "gaps": gaps})

    # 5 值域离群（IQR）
    for c in nums:
        qq = db.execute(f"SELECT quantile_cont(TRY_CAST({q(c)} AS DOUBLE), 0.25), quantile_cont(TRY_CAST({q(c)} AS DOUBLE), 0.75) FROM {q(t)}").fetchone()
        if qq[0] is not None:
            lo, hi = qq[0] - 1.5 * (qq[1] - qq[0]), qq[1] + 1.5 * (qq[1] - qq[0])
            k = db.execute(f"SELECT count(*) FROM {q(t)} WHERE TRY_CAST({q(c)} AS DOUBLE) < {lo} OR TRY_CAST({q(c)} AS DOUBLE) > {hi}").fetchone()[0]
            if k: findings.append({"check": "值域离群", "column": c, "count": k, "range": [round(lo, 2), round(hi, 2)]})

    print(json.dumps({"table": t, "rows": n, "findings": findings}, ensure_ascii=False, default=str))

# ── run：受控执行 AI 写的检查（YAML 声明式 或 SQL；运行单归档）──
def _strip_sql_head(s):
    """剥 SQL 头部注释（-- 行注释 / /* */ 块注释），再判起首形态（遗留清单 DR-60834905：认 SELECT/WITH 两种起首）。"""
    s = s.lstrip()
    while True:
        if s.startswith("--"):
            i = s.find("\n")
            s = "" if i < 0 else s[i + 1:]
            s = s.lstrip()
            continue
        if s.startswith("/*"):
            i = s.find("*/")
            if i < 0:
                return s
            s = s[i + 2:].lstrip()
            continue
        return s

def cmd_run(db, args):
    # 本函数不再使用主连接 db（源库一律只读，见下）；签名保留以兼容 main 的分发表
    t = norm_name(args.table)
    rule_text = open(args.rule, encoding="utf-8").read()
    out_dir = args.out
    os.makedirs(out_dir, exist_ok=True)
    rid = hashlib.sha256((rule_text + t).encode()).hexdigest()[:10]
    rec = {"run_id": rid, "table": t, "rule_fp": hashlib.sha256(rule_text.encode()).hexdigest()[:16], "at": datetime.datetime.now().isoformat(), "outputs": []}
    try:
        low = _strip_sql_head(rule_text).lower()
        if low.startswith("select") or low.startswith("with"):
            # 原始 SQL 路径：源库只读连接执行（DR-F6ECADC4）——规则 SQL 物理上写不了库
            src = open_db(args.db, readonly=True)
            try:
                rows = src.execute(rule_text).fetchall()
                cols = [d[0] for d in src.description]
            finally:
                src.close()
            import pandas as pd
            df = pd.DataFrame(rows, columns=cols)
            p = os.path.join(out_dir, f"run_{rid}.json")
            df.to_json(p, orient="records", force_ascii=False)
            rec["outputs"].append({"rows": len(df), "file": p})
            print(json.dumps({"ok": True, **rec}, ensure_ascii=False, default=str)); return
        import yaml
        spec = yaml.safe_load(rule_text)
        # 公式支持带引号列名："整月费用标准(元/月)"×服务时间(月)≈服务费结算金额(元)
        m = re.match(r'\s*("([^"]+)"|[^\s"×÷+*/≈]+?)\s*([×÷+*/])\s*("([^"]+)"|[^\s"×÷+*/≈]+?)\s*≈\s*("([^"]+)"|[^\s"×÷+*/≈]+?)\s*$', spec["formula"])
        g = m.groups()
        a, op, b, c = (g[1] or g[0]), g[2], (g[4] or g[3]), (g[6] or g[5])
        opmap = {"×": "*", "x": "*", "*": "*", "÷": "/", "/": "/", "+": "+", "-": "-"}
        expr = f"TRY_CAST({q(a)} AS DOUBLE) {opmap[op]} TRY_CAST({q(b)} AS DOUBLE)"
        tol = spec.get("tolerance", 0.01)
        out_t = f"run_{rid}"
        # run 派生库（DR-5E35F1EF）：源库 ATTACH 只读，结果表写 runs/ae_<rid>.duckdb——主库不再被 run 独占/写入
        runs_db = os.path.join(os.path.dirname(os.path.abspath(args.db)), "runs", f"ae_{rid}.duckdb")
        rw = open_db(runs_db)
        try:
            rw.execute(f"ATTACH {args.db!r} AS srcdb (READ_ONLY)")
            rw.execute(f"CREATE OR REPLACE TABLE {q(out_t)} AS SELECT *, abs({expr} - TRY_CAST({q(c)} AS DOUBLE)) AS _diff FROM srcdb.{q(t)} WHERE abs({expr} - TRY_CAST({q(c)} AS DOUBLE)) > {tol}")
            nres = rw.execute(f"SELECT count(*) FROM {q(out_t)}").fetchone()[0]
            p = os.path.join(out_dir, f"{out_t}.json")
            rw.execute(f"COPY (SELECT * FROM {q(out_t)} ORDER BY _diff DESC) TO {p!r} (FORMAT JSON)")
        finally:
            rw.close()
        rec["outputs"].append({"table": out_t, "rows": nres, "file": p, "results_db": runs_db})
        print(json.dumps({"ok": True, **rec, "violations": nres}, ensure_ascii=False)); return
    except Exception as e:
        print(json.dumps({"ok": False, "run_id": rid, "error": f"{type(e).__name__}: {e}"[:300]}, ensure_ascii=False)); sys.exit(1)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["ingest", "profile", "check", "run"])
    ap.add_argument("file", nargs="?")
    ap.add_argument("--table"); ap.add_argument("--sheet"); ap.add_argument("--db", default="analysis/审计引擎/ae.duckdb")
    ap.add_argument("--join"); ap.add_argument("--rule"); ap.add_argument("--out", default="analysis/审计引擎/运行单")
    args = ap.parse_args()
    if args.cmd == "run":
        return cmd_run(None, args)  # run 自管连接：源库只读、结果进派生库（DR-F6ECADC4 / DR-5E35F1EF）
    db = open_db(args.db, readonly=args.cmd in ("profile", "check"))  # 画像/自洽只读；ingest 读写建库
    {"ingest": cmd_ingest, "profile": cmd_profile, "check": cmd_check}[args.cmd](db, args)

if __name__ == "__main__":
    main()
