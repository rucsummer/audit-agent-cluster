#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ae.py 沙箱三欠账修复回归（2026-11-18，遗留清单 DR-60834905/DR-F6ECADC4/DR-5E35F1EF）：
  1. SQL 规则剥头部注释后认 SELECT/WITH 起首（带注释/WITH 的合法规则不再被误拒）
  2. profile/check/run-SQL 路径走只读连接（规则 SQL 物理写不了库）
  3. run 结果表写派生库 runs/ae_<rid>.duckdb，主库零写入（不再有 run_* 表落主库）
运行：python scripts/ae_selftest.py
"""
import json
import os
import shutil
import subprocess
PY_CMD = (os.environ.get("AUDIT_PYTHON") or ("py -3.12" if sys.platform == "win32" else "python3")).split()
import sys
import tempfile

AE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ae.py")
PASS, FAIL = 0, 0


def ok(name, cond):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  [PASS] {name}")
    else:
        FAIL += 1
        print(f"  [FAIL] {name}", file=sys.stderr)


def run_ae(args, cwd):
    import subprocess
    env = {**os.environ, "PYTHONIOENCODING": "utf-8"}  # 子进程 stdout 强制 UTF-8（Windows GBK 码页默认会毁中文输出）
    p = subprocess.run([*PY_CMD, AE, *args], capture_output=True, text=True, cwd=cwd, encoding="utf-8", env=env)
    out = (p.stdout or "").strip().splitlines()
    j = None
    if out:
        try:
            j = json.loads(out[-1])
        except Exception:
            pass
    return p.returncode, j, (p.stderr or "") + (p.stdout or "")


def main():
    sys.stdout.reconfigure(encoding="utf-8")  # 控制台 GBK 防乱码（铁律 14）
    t = tempfile.mkdtemp(prefix="ae-selftest-")
    db = os.path.join(t, "analysis", "审计引擎", "ae.duckdb")
    out = os.path.join(t, "out")
    # 夹具：CSV（两列可乘）
    csv_path = os.path.join(t, "t.csv")
    with open(csv_path, "w", encoding="utf-8") as f:
        f.write("单价,数量,金额\n2,10,20\n3,10,30\n4,10,999\n")

    rc, j, log = run_ae(["ingest", csv_path, "--table", "明细", "--db", db], t)
    ok("ingest 建库（读写连接保留）", j and j.get("ok") and j.get("rows") == 3)

    rc2, j2, _ = run_ae(["profile", "--table", "明细", "--db", db], t)
    ok("profile 只读连接正常出画像", rc2 == 0 and j2 and j2.get("rows") == 3 and len(j2.get("columns", [])) == 3)

    _, j, _ = run_ae(["check", "--table", "明细", "--db", db], t)
    ok("check 只读连接正常（能发现 金额≠单价×数量 恒等式违反）", j and any(f.get("check") == "恒等式违反" for f in j.get("findings", [])))

    # 只读模式不建库：应明确报缺而非静默建空库
    rc_missing, _, log_missing = run_ae(["profile", "--table", "明细", "--db", os.path.join(t, "不存在2.duckdb")], t)
    ok("缺失库 exit≠0 且报「先 ingest 建库」", rc_missing != 0 and "先 ingest 建库" in log_missing and not os.path.exists(os.path.join(t, "不存在2.duckdb")))

    # 规则 1：带头部注释 + WITH 起首（旧版必拒）
    rule_sql = os.path.join(t, "r1.sql")
    with open(rule_sql, "w", encoding="utf-8") as f:
        f.write("-- 本规则找金额异常\n/* 多行注释\n第二行 */\nWITH x AS (SELECT * FROM 明细 WHERE 金额 > 100)\nSELECT * FROM x\n")
    rc, j, log = run_ae(["run", "--table", "明细", "--rule", rule_sql, "--db", db, "--out", out], t)
    ok("WITH+头部注释规则被正确识别执行（DR-60834905）", rc == 0 and j and j.get("ok") and j["outputs"][0]["rows"] == 1)

    # 规则 2：SELECT 直查
    with open(rule_sql, "w", encoding="utf-8") as f:
        f.write("SELECT * FROM 明细 WHERE 单价 = 2")
    rc, j, _ = run_ae(["run", "--table", "明细", "--rule", rule_sql, "--db", db, "--out", out], t)
    ok("SELECT 规则只读执行", rc == 0 and j and j.get("ok") and j["outputs"][0]["rows"] == 1)

    # 规则 3：写库企图（DROP）——不应被当 SQL 执行，落 yaml 解析失败而拒
    with open(rule_sql, "w", encoding="utf-8") as f:
        f.write("DROP TABLE 明细")
    rc, j, _ = run_ae(["run", "--table", "明细", "--rule", rule_sql, "--db", db, "--out", out], t)
    ok("写库企图被拒（非 SELECT/WITH 起首不落 SQL 通道）", rc != 0 and j and not j.get("ok"))
    import duckdb
    con = duckdb.connect(db, read_only=True)
    still = con.execute("SELECT count(*) FROM 明细").fetchone()[0]
    con.close()
    ok("主库表未被破坏（明细仍在，3 行）", still == 3)

    # 规则 4：yaml 公式 → 派生库
    rule_yaml = os.path.join(t, "r4.yaml")
    with open(rule_yaml, "w", encoding="utf-8") as f:
        f.write('name: 金额勾稽\nformula: '"'"'单价*数量≈金额'"'"'\ntolerance: 0.01\n')
    rc, j, _ = run_ae(["run", "--table", "明细", "--rule", rule_yaml, "--db", db, "--out", out], t)
    rid = j.get("run_id") if j else None
    ok("yaml 公式执行并发现 1 行违反", rc == 0 and j and j.get("violations") == 1)
    derived = j["outputs"][0].get("results_db", "") if j else ""
    ok("结果表落 run 派生库 runs/ae_<rid>.duckdb（DR-5E35F1EF）", derived.endswith(os.path.join("runs", f"ae_{rid}.duckdb")) and os.path.exists(derived))
    con = duckdb.connect(db, read_only=True)
    tables = [r[0] for r in con.execute("SELECT table_name FROM duckdb_tables()").fetchall()]
    con.close()
    ok("主库零写入（无 run_* 表混入）", not any(x.startswith("run_") for x in tables))
    con = duckdb.connect(derived, read_only=True)
    n = con.execute(f'SELECT count(*) FROM "run_{rid}"').fetchone()[0]
    con.close()
    ok("派生库结果表可读回（1 行违反明细）", n == 1)

    shutil.rmtree(t, ignore_errors=True)
    print(f"\nae_selftest：{PASS} 通过，{FAIL} 失败")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
