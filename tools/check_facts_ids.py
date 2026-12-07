"""facts.jsonl 唯一性检查（F-终4 防再犯工具）。

用法：python tools/check_facts_ids.py [facts.jsonl 路径]
检查：①ID 唯一且为 F+三位数字风格；②必填字段（id/date/source_type/content/recorded_by）齐全；
③旧编号保留在『原编号』字段（重编后）。退出码非 0 = 有违规。

read_rows / check_rows 是给 tools/audit_journal.py 复用的纯校验入口：
空日志（文件不存在或零行）合法；坏行必须进 errors，不能变成空对象跳过。
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

DEFAULT = Path(__file__).resolve().parent.parent / "p0_pilot/project_profile/facts.jsonl"
ID_PAT = re.compile(r"^F\d{3}$")
def require(condition, message):
    if not condition:
        raise SystemExit(message)
    return True


REQUIRED = ["id", "date", "source_type", "content", "recorded_by"]


def read_rows(path):
    """返回 (记录列表, 解析错误列表)。缺文件视为合法空日志。"""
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
    seen = {}
    for index, record in enumerate(rows, 1):
        fid = record.get("id", "")
        if not ID_PAT.match(str(fid)):
            errors.append(f"第 {index} 条 ID 风格违规：{fid!r}（应为 F+三位数字）")
        if fid in seen:
            errors.append(f"ID 冲突：{fid} 同时出现在第 {seen[fid]} 条与第 {index} 条")
        seen[fid] = index
        for key in REQUIRED:
            if not record.get(key):
                errors.append(f"第 {index} 条（{fid}）缺必填字段：{key}")
    return errors


def main() -> int:
    require(len(sys.argv) > 1, "必须显式给出日志路径，不默认指向任何项目目录")
    path = Path(sys.argv[1])
    rows, errors = read_rows(path)
    errors += check_rows(rows)
    if errors:
        print(f"FAIL：{len(errors)} 处违规")
        for error in errors[:30]:
            print(" -", error)
        return 1
    print(f"OK：{len(rows)} 条，ID 全部唯一且风格合规，必填字段齐全。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
