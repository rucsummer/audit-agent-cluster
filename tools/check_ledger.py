"""疑点黑板推理账本校验（设计_疑点黑板与推理账本.md §3 的落地工具）。

用法：python tools/check_ledger.py [hypothesis_ledger.jsonl 路径]
检查：①每行 JSON 合法；②msg_id 序号在每个 suspicion_id 内连续（H-012-001…H-012-NNN，
      首见即 001，不跳号不重号，msg_id 前缀必须等于 suspicion_id）；
      ③type=证否 的条目 falsification 必填（排除依据+检索范围）；
      ④status_change=supported 的收口条目 evidence_refs 至少 1 条。
退出码非 0 = 有违规（缺失文件、坏行、序号断档、缺 falsification、supported 无证据）。

read_rows / check_rows 是给 tools/audit_journal.py 复用的纯校验入口。
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

DEFAULT = Path(__file__).resolve().parent.parent / "p0_pilot/project_profile/hypothesis_ledger.jsonl"
MSG_PAT = re.compile(r"^(H-[A-Za-z0-9]+)-(\d{3,})$")


def require(condition, message):
    if not condition:
        raise SystemExit(message)
    return True


def read_rows(path):
    """返回 (记录列表, 解析错误列表)。缺文件视为合法空日志，由调用方决定是否报错。"""
    path = Path(path)
    if not path.is_file():
        return [], []
    rows, errors = [], []
    for index, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError as error:
            errors.append(f"第 {index} 行 JSON 解析失败：{error}")
    return rows, errors


def check_rows(rows):
    """纯校验已解析的记录，返回违规说明列表。"""
    errors = []
    seen_seq: dict[str, list[int]] = {}
    for index, record in enumerate(rows, 1):
        sid = str(record.get("suspicion_id", ""))
        msg_id = str(record.get("msg_id", ""))
        match = MSG_PAT.match(msg_id)
        if not match:
            errors.append(f"第 {index} 条 msg_id 风格违规：{msg_id!r}（应为 H-<疑点id>-<三位序号>）")
        elif match.group(1) != sid:
            errors.append(f"第 {index} 条 msg_id 前缀与 suspicion_id 不一致：{msg_id!r} vs {sid!r}")
        else:
            seen_seq.setdefault(sid, []).append(int(match.group(2)))
        if not sid:
            errors.append(f"第 {index} 条（{msg_id}）缺 suspicion_id")
        if record.get("type") == "证否" and not str(record.get("falsification") or "").strip():
            errors.append(f"第 {index} 条（{msg_id}）type=证否 但 falsification 为空——证否必须填排除依据+检索范围")
        if record.get("status_change") == "supported":
            refs = record.get("evidence_refs")
            if not isinstance(refs, list) or not refs:
                errors.append(f"第 {index} 条（{msg_id}）status_change=supported 但 evidence_refs 为空"
                              "——收口 supported 必有 ≥1 条证据引用")
    for sid, seqs in sorted(seen_seq.items()):
        expect = list(range(1, len(seqs) + 1))
        if seqs != expect:
            errors.append(f"疑点 {sid} 序号不连续：实际 {seqs}，应为 {expect}（append-only，禁止跳号/重号）")
    return errors


def main() -> int:
    require(len(sys.argv) > 1, "必须显式给出日志路径，不默认指向任何项目目录")
    path = Path(sys.argv[1])
    if not path.is_file():
        print(f"FAIL：账本文件不存在：{path}")
        return 1
    rows, errors = read_rows(path)
    errors += check_rows(rows)
    if errors:
        print(f"FAIL：{len(errors)} 处违规（共 {len(rows)} 条账本条目）")
        for e in errors[:30]:
            print(" -", e)
        return 1
    print(f"OK：{len(rows)} 条账本条目，JSON 全合法，序号连续，证否/supported 字段合规。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
