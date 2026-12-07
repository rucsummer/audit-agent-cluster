#!/usr/bin/env python3
"""统一回执落盘器：给回执对象补上时间戳与文件指纹后写盘，stdout 回显最终 JSON。

agent 一律用本工具写回执/回执性 JSON，禁止各程序手写 receipt 脚本（试点每个程序
各写一份 receipt.py，属重复造轮子）。

用法：
    python receipt.py --out <路径> --json '<对象JSON>' [--fp <文件>...]
    --json 也可用 --json-file <路径> 或从 stdin（--json -）传入。

落盘对象 = 传入对象 + {"at": ISO 时间, "files": {<路径>: {"sha256": ..., "bytes": N}}}（--fp 可多个）。
"""
import argparse
import datetime
import hashlib
import json
import sys
from pathlib import Path


def fail(msg):
    print(json.dumps({"ok": False, "error": msg}, ensure_ascii=False))
    sys.exit(1)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--json")
    ap.add_argument("--json-file")
    ap.add_argument("--fp", action="append", default=[])
    a = ap.parse_args()
    if a.json is None and a.json_file is None:
        fail("缺 --json 或 --json-file")
    src = sys.stdin.read() if a.json == "-" else (a.json if a.json is not None else Path(a.json_file).read_text(encoding="utf-8"))
    try:
        obj = json.loads(src)
    except Exception as e:
        fail(f"--json 不是合法 JSON：{e}")
    if not isinstance(obj, dict):
        fail("回执必须是 JSON 对象")
    files = {}
    for f in a.fp:
        p = Path(f)
        if not p.is_file():
            fail(f"--fp 文件不存在：{f}")
        data = p.read_bytes()
        files[str(p)] = {"sha256": hashlib.sha256(data).hexdigest(), "bytes": len(data)}
    obj["at"] = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).isoformat(timespec="seconds")
    if files:
        obj["files"] = files
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "out": str(out), **obj}, ensure_ascii=False))


if __name__ == "__main__":
    main()
