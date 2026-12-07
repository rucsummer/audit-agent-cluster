#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""物化层存储助手（runner 侧，python，本机 duckdb，零新依赖）。
export <db> --sql <只读SQL> --out <jsonl>：全量流式导出（宽表拼装/身份收集的源行读取；连接层只读）。
为什么独立脚本：graphrag-store.py sql 限 200 行（查询冒烟用），拼装要全量；不动活体工具，新增只读助手。
纪律：只读连接（read_only=True）＋起首白名单（SELECT/WITH/SHOW/DESCRIBE）；写语句物理拒。
parquet 转换复用 graphrag-store.py parquet（通用 jsonl→parquet，不重复造）。
"""
import hashlib
import json
import os
import sys

sys.stdout.reconfigure(encoding="utf-8")


def cmd_export(db, sql, out):
    import duckdb

    if not os.path.exists(db):
        print(json.dumps({"ok": False, "reason": f"库不存在：{db}"}, ensure_ascii=False))
        sys.exit(1)
    head = sql.lstrip()
    while head.startswith("--"):
        head = head.split("\n", 1)[-1].lstrip()
    if not head.lower().startswith(("select", "with", "show", "describe")):
        print(json.dumps({"ok": False, "reason": "只收只读语句（SELECT/WITH/SHOW/DESCRIBE）"}, ensure_ascii=False))
        sys.exit(1)
    con = duckdb.connect(db, read_only=True)
    n = 0
    h = hashlib.sha256()
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    tmp = out + ".tmp"
    try:
        cur = con.execute(sql)
        cols = [d[0] for d in cur.description]
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            while True:
                batch = cur.fetchmany(5000)
                if not batch:
                    break
                for row in batch:
                    line = json.dumps(dict(zip(cols, row)), ensure_ascii=False, default=str) + "\n"
                    f.write(line)
                    h.update(line.encode("utf-8"))
                    n += 1
        os.replace(tmp, out)
    finally:
        con.close()
    print(json.dumps({"ok": True, "rows": n, "file": out, "content_fp": h.hexdigest()[:16]}, ensure_ascii=False))


if __name__ == "__main__":
    args = sys.argv[1:]
    if len(args) >= 1 and args[0] == "export":
        db = args[1]
        sql = out = None
        for i, a in enumerate(args):
            if a == "--sql":
                sql = args[i + 1]
            elif a == "--out":
                out = args[i + 1]
        if not sql or not out:
            print("用法: materialize-store.py export <db> --sql <SQL> --out <jsonl>", file=sys.stderr)
            sys.exit(2)
        cmd_export(db, sql, out)
    else:
        print("用法: materialize-store.py export <db> --sql <SQL> --out <jsonl>", file=sys.stderr)
        sys.exit(2)