#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""GraphRAG 存储助手（runner 侧，python，本机 duckdb 2.0.0，零新依赖）。
parquet <版本目录>：tables/*.jsonl → tables/*.parquet（查询视图：VARCHAR 单元格≤500字符截断＋指针；
全保真事实源是 JSONL/sidecar，截断不丢事实）。行数回读校验，不符 exit 1。
sql <db> <sql>：只读执行单条 SQL（图查询冒烟/验证用；写语句连接层拒）。
为什么走 duckdb 原生 read_ndjson/COPY：不引 pyarrow 依赖路径，parquet 是 DuckDB 原生格式零转换。
"""
import glob
import json
import os
import sys

sys.stdout.reconfigure(encoding="utf-8")

CELL_LIMIT = 500
MARK = "…〔截断，全文见版本目录 sidecar/JSONL〕"


def cmd_parquet(version_dir):
    import duckdb

    tables_dir = os.path.join(version_dir, "tables")
    con = duckdb.connect()
    written = []
    for src in sorted(glob.glob(os.path.join(tables_dir, "*.jsonl"))):
        name = os.path.splitext(os.path.basename(src))[0]
        dst = os.path.join(tables_dir, name + ".parquet")
        n_lines = sum(1 for line in open(src, encoding="utf-8") if line.strip())
        if n_lines == 0:
            # 空表：读一行推断不出 schema，跳过 parquet（ingest 侧如实报空）
            written.append({"table": name, "rows": 0, "parquet": None})
            continue
        con.execute(f"CREATE OR REPLACE TABLE t AS SELECT * FROM read_ndjson({src!r}, format='auto', auto_detect=true)")
        cols = con.execute("DESCRIBE t").fetchall()
        exprs = []
        for col, dtype, *_ in cols:
            q = '"' + col.replace('"', '""') + '"'
            if dtype == "VARCHAR":
                exprs.append(f"CASE WHEN length({q}) > {CELL_LIMIT} THEN left({q}, {CELL_LIMIT - len(MARK)}) || '{MARK}' ELSE {q} END AS {q}")
            else:
                exprs.append(q)
        con.execute(f"COPY (SELECT {', '.join(exprs)} FROM t) TO {dst!r} (FORMAT PARQUET)")
        n = con.execute(f"SELECT count(*) FROM read_parquet({dst!r})").fetchone()[0]
        if n != n_lines:
            print(json.dumps({"ok": False, "reason": f"行数校验失败 {name}: jsonl={n_lines} parquet={n}"}, ensure_ascii=False))
            sys.exit(1)
        written.append({"table": name, "rows": n, "parquet": dst})
    print(json.dumps({"ok": True, "tables": written}, ensure_ascii=False))


def cmd_sql(db, sql):
    import duckdb

    if not os.path.exists(db):
        print(json.dumps({"ok": False, "reason": f"库不存在：{db}"}, ensure_ascii=False))
        sys.exit(1)
    con = duckdb.connect(db, read_only=True)
    try:
        cur = con.execute(sql)
        cols = [d[0] for d in cur.description]
        rows = cur.fetchmany(200)
        print(json.dumps({"ok": True, "columns": cols, "rows": rows, "rowCount": len(rows)}, ensure_ascii=False, default=str))
    except Exception as e:
        print(json.dumps({"ok": False, "reason": str(e)}, ensure_ascii=False))
        sys.exit(1)


if __name__ == "__main__":
    if len(sys.argv) >= 3 and sys.argv[1] == "parquet":
        cmd_parquet(sys.argv[2])
    elif len(sys.argv) >= 4 and sys.argv[1] == "sql":
        cmd_sql(sys.argv[2], sys.argv[3])
    else:
        print("用法: graphrag-store.py parquet <版本目录> | sql <db> <sql>", file=sys.stderr)
        sys.exit(2)