# -*- coding: utf-8 -*-
"""decision_memo.py — 裁决 memo「首写生效」校验器（2026-10-09 集群重构评审 P1-7b）。

依据：P1-7 裁决 memo 化——裁决存 memo 语义「首次写入生效」，重启/换会话不重复问；
同 D 编号第二次写入即 FAIL（裁决一旦入账不得改写，打回重跑走新编号不打回旧编号）。

校验项：
  M1 每行必须是合法 JSON 对象（账本 append-only，坏行 = 写入方没走校验）。
  M2 首写生效：裁决编号（字段 decisionId / id / decision_id，按序取首个）全文件唯一；
     同编号第二次出现即 FAIL，列出两处行号。
  M3 sha 链：记录**声明**链字段时强校验——任一记录带 prevSha/prev_sha 即全文件进入链模式：
     每条都必须带 prev 字段；首条 prev 须为 null/""/"genesis"；第 i 条 prev 须等于
     第 i-1 条的记录指纹（指纹 = 剔除 sha/prevSha 字段后 canonical JSON 的 sha256，
     与 facts.jsonl 追加纪律同思路：链断裂 = 中间被插改）；记录自带 sha 字段时须与实算相符。
     **存量出入如实说明**：当前四个项目的 盲测_decisions.jsonl 均未带链字段
     （方案称"已有 sha 链"与代码现状不符），故无链字段的文件只报注意不 FAIL——
     本工具保证的是"声明了链就必须完整、不断链"，不 retroactive 强求存量补链。
  M4 无编号记录（三键全无）报注意条数——存量盲测轮有此形态（如 blind1 13 条），
     无法纳入首写生效校验，提醒补编号但不 FAIL。

退出码：0=PASS；1=FAIL；2=用法错误。
用法：python tools/decision_memo.py <decisions.jsonl> [更多文件...]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

ID_KEYS = ("decisionId", "id", "decision_id")
PREV_KEYS = ("prevSha", "prev_sha")
SHA_KEYS = ("sha", "recordSha", "record_sha")


def record_fingerprint(d: dict) -> str:
    """记录指纹：剔除链字段后的 canonical JSON（sort_keys、去空白）sha256。"""
    body = {k: v for k, v in d.items() if k not in PREV_KEYS + SHA_KEYS}
    canon = json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canon.encode("utf-8")).hexdigest()


def _get(d: dict, keys: tuple[str, ...]):
    for k in keys:
        if k in d:
            return d[k]
    return None


def check_file(path: Path) -> tuple[list[str], list[str]]:
    """-> (fails, notes)。"""
    fails: list[str] = []
    notes: list[str] = []
    if not path.is_file():
        return [f"文件不存在：{path}"], []

    records: list[tuple[int, dict]] = []
    for n, line in enumerate(path.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        if not line.strip():
            continue
        try:
            d = json.loads(line)
        except json.JSONDecodeError as e:
            fails.append(f"M1 L{n} 不是合法 JSON：{str(e)[:80]}")
            continue
        if not isinstance(d, dict):
            fails.append(f"M1 L{n} 不是 JSON 对象")
            continue
        records.append((n, d))

    if not records:
        notes.append("空账本（0 条记录）")

    # M2 首写生效
    seen: dict[str, int] = {}
    no_id = 0
    for n, d in records:
        did = _get(d, ID_KEYS)
        if did is None or not str(did).strip():
            no_id += 1
            continue
        did = str(did)
        if did in seen:
            fails.append(f"M2 首写生效被破：编号 {did} 第二次写入（首写 L{seen[did]}，重复 L{n}）——"
                         f"裁决入账不得改写，须走新编号")
        else:
            seen[did] = n
    if no_id:
        notes.append(f"M4 {no_id} 条记录无编号字段（decisionId/id/decision_id），"
                     f"不纳入首写生效校验（存量格式，建议补编号）")

    # M3 sha 链（声明即强校验；prev 字段「存在与否」与「值」分开判，首条 prevSha:null 合法）
    has_prev = lambda d: any(k in d for k in PREV_KEYS)  # noqa: E731
    if any(has_prev(d) for _, d in records):
        prev_fp = None
        for idx, (n, d) in enumerate(records):
            if not has_prev(d):
                fails.append(f"M3 L{n} 缺 prevSha（文件已有链式记录，链模式一旦启用不得中途脱链）")
                prev_fp = record_fingerprint(d)
                continue
            prev = _get(d, PREV_KEYS)
            if idx == 0:
                if prev not in (None, "", "genesis"):
                    fails.append(f"M3 首条记录 prevSha={prev!r}，须为 null/\"\"/\"genesis\"")
            else:
                if prev != prev_fp:
                    fails.append(f"M3 链断裂：L{n} 的 prevSha 与前一条（L{records[idx-1][0]}）"
                                 f"实算指纹不符——中间记录被插入、改写或删除")
            own = _get(d, SHA_KEYS)
            fp = record_fingerprint(d)
            if own is not None and str(own) != fp:
                fails.append(f"M3 L{n} 自带 sha 与实算指纹不符（记录内容被改后未重签）")
            prev_fp = fp
    elif records:
        notes.append("M3 记录未带 sha 链字段（存量格式）：链完整性未启用，仅执行首写生效校验；"
                     "新写入建议带 prevSha 接入链模式")

    return fails, notes


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="裁决 memo 首写生效 + sha 链校验（P1-7b）")
    ap.add_argument("files", nargs="+", help="盲测_decisions.jsonl 路径，可多文件")
    args = ap.parse_args(argv)

    all_fails = 0
    for f in args.files:
        path = Path(f)
        fails, notes = check_file(path)
        print(f"[MEMO] {path}")
        for n in notes:
            print(f"  [注意] {n}")
        for x in fails:
            print(f"  [FAIL] {x}")
        if fails:
            all_fails += len(fails)
        else:
            print("  [OK] 首写生效与链校验通过")
    if all_fails:
        print(f"[MEMO FAIL] 合计 {all_fails} 项——裁决 memo 不可信，停线交人裁。")
        return 1
    print("[MEMO PASS] 全部文件通过。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
