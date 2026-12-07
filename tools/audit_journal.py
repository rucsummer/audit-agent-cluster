"""R2 公共日志单写发布器：facts.jsonl 与 hypothesis_ledger.jsonl 的唯一写入口。

两阶段提交：登记意图 → 追加 facts → 追加 ledger → 写 committed 回执。
facts 与 ledger 是两次追加，不假装跨文件原子；崩溃后按字节补齐确定的缺失部分，
遇到外部改动保持原文件并阻断，不截断他人数据。

用法：
    python tools/audit_journal.py publish --project-root <根> --input <片段.json>
    python tools/audit_journal.py recover --project-root <根> --operation-id <id>
    python tools/audit_journal.py validate --project-root <根>
    python tools/audit_journal.py inspect  --project-root <根> --operation-id <id>
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from publish_base import (  # noqa: E402
    ContractError, exclusive_lock, load_json_file, require, sha256_bytes, sha256_file,
    write_json_atomic,
)
from check_facts_ids import check_rows as check_fact_rows, read_rows as read_fact_rows  # noqa: E402
from check_ledger import check_rows as check_event_rows, read_rows as read_event_rows  # noqa: E402

SCHEMA_VERSION = 1
PROFILE_DIR = "project_profile"
FACTS_NAME = "facts.jsonl"
LEDGER_NAME = "hypothesis_ledger.jsonl"
JOURNAL_DIR = ".journal"
LOCK_NAME = "journal.lock"
HEAD_NAME = "head.json"
FACT_ID_CAP = 999
FACT_REQUIRED = ("source_type", "content", "recorded_by", "source_ref")
EVENT_REQUIRED = ("suspicion_id", "type", "content", "recorded_by")
EVENT_TYPES = {"提出", "推理", "验证尝试", "证否", "收口", "移交"}
# 人工批准等业务附加字段只允许这些，其余一律拒绝，防止越权写入
FACT_EXTRA_FIELDS = {"date", "confidence", "gate", "decisionId", "materialsVersion", "fingerprints",
                     "evalMode", "approvalText", "conditional", "conditions", "原编号",
                     "source_ref_kind", "amount", "期间"}
EVENT_EXTRA_FIELDS = {"parent_ref", "linkReason", "falsification", "status_change", "evidence_refs",
                      "handoff", "date", "confidence", "原编号", "taskId", "attemptId"}
LOCAL_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
SUSPICION_ID = re.compile(r"^H-[A-Za-z0-9]+$")
FACT_ALLOWED_KEYS = {"localId", *FACT_REQUIRED, *FACT_EXTRA_FIELDS}
EVENT_ALLOWED_KEYS = {"localId", *EVENT_REQUIRED, *EVENT_EXTRA_FIELDS}


def _today():
    return _dt.date.today().isoformat()


def _line(record):
    return json.dumps(record, ensure_ascii=False, sort_keys=True, allow_nan=False) + chr(10)


def _read_bytes(path: Path) -> bytes:
    return path.read_bytes() if path.is_file() else b""


def _journal_dir(root: Path) -> Path:
    return root / PROFILE_DIR / JOURNAL_DIR


def facts_path(root: Path) -> Path:
    return root / PROFILE_DIR / FACTS_NAME


def ledger_path(root: Path) -> Path:
    return root / PROFILE_DIR / LEDGER_NAME


# --------------------------------------------------------------------------
# 纯校验：现有日志必须自己先干净
# --------------------------------------------------------------------------

def validate(root):
    """读取并校验两份日志；文件不存在视为空日志。返回条目数，不写任何文件。"""
    root = Path(root)
    fact_rows, fact_errors = read_fact_rows(facts_path(root))
    event_rows, event_errors = read_event_rows(ledger_path(root))
    errors = list(fact_errors) + list(event_errors)
    errors += check_fact_rows(fact_rows)
    errors += check_event_rows(event_rows)
    _require_head_intact(root, facts_path(root), ledger_path(root))
    require(not errors, "现有日志不合规，先由人工裁决后再发布：" + "；".join(errors[:5]))
    return {"facts": len(fact_rows), "events": len(event_rows)}


def _require_head_intact(root, facts: Path, ledger: Path):
    head_file = _journal_dir(root) / HEAD_NAME
    if not head_file.is_file():
        return
    head = load_json_file(head_file)
    for key, path in (("facts", facts), ("events", ledger)):
        recorded = head.get(key)
        if not recorded:
            continue
        blob = _read_bytes(path)
        size = int(recorded["bytes"])
        require(len(blob) >= size, f"{path.name} 被截断：登记 {size} 字节，实际 {len(blob)}")
        require(sha256_bytes(blob[:size]) == recorded["sha256"],
                f"{path.name} 的既有历史被改写，拒绝在其上继续追加")


def _next_fact_number(rows) -> int:
    used = [int(str(row.get("id", ""))[1:]) for row in rows
            if re.match(r"^F\d+$", str(row.get("id", "")))]
    return (max(used) + 1) if used else 1


def _next_event_number(rows, suspicion: str) -> int:
    used = [int(msg.split("-")[-1]) for msg in
            (str(row.get("msg_id", "")) for row in rows)
            if msg.startswith(suspicion + "-") and re.match(r"-\d+$", msg[len(suspicion):])]
    return (max(used) + 1) if used else 1


# --------------------------------------------------------------------------
# 片段解析与编号分配（纯计算，不写文件）
# --------------------------------------------------------------------------

def _load_fragment(root: Path, fragment_path):
    path = Path(fragment_path)
    fragment = load_json_file(path)
    require(isinstance(fragment, dict), "片段必须为 JSON 对象")
    for name in ("schemaVersion", "operationId", "taskId", "attemptId", "facts", "events"):
        require(name in fragment, f"片段缺字段：{name}")
    require(fragment["schemaVersion"] == SCHEMA_VERSION, f"不支持的片段 schemaVersion：{fragment['schemaVersion']}")
    for name in ("operationId", "taskId", "attemptId"):
        require(re.match(LOCAL_ID.pattern, str(fragment[name])), f"片段 {name} 风格不合规：{fragment[name]!r}")
    for name in ("facts", "events"):
        require(isinstance(fragment[name], list), f"片段 {name} 必须为数组")
    if not fragment["facts"] and not fragment["events"]:
        require(bool(str(fragment.get("note", "")).strip()),
                "零事实片段必须写明 note 说明本步为何没有可登记事实，不能交空片段冒充完成")
    return fragment


def _build_facts(fragment, start: int):
    require(len(fragment["facts"]) + start - 1 <= FACT_ID_CAP,
            f"facts 编号将超过 {FACT_ID_CAP} 上限，扩容需单列迁移，不自动改编号风格")
    seen = set()
    rows = []
    for entry in fragment["facts"]:
        require(isinstance(entry, dict), "事实条目必须为对象")
        local = str(entry.get("localId", ""))
        require(re.match(LOCAL_ID.pattern, local), f"事实 localId 不合规：{local!r}")
        require(local not in seen, f"事实 localId 重复：{local}")
        seen.add(local)
        for name in FACT_REQUIRED:
            require(bool(str(entry.get(name, "")).strip()), f"事实 {local} 缺必填字段：{name}")
        unknown = sorted(set(entry) - FACT_ALLOWED_KEYS)
        require(not unknown, f"事实 {local} 含未列入白名单的附加字段：{unknown}")
        row = {"id": f"F{start:03d}", "date": str(entry.get("date") or _today()),
               "recorded_by": entry["recorded_by"], "source_type": entry["source_type"],
               "content": entry["content"], "source_ref": entry["source_ref"]}
        for name in FACT_EXTRA_FIELDS:
            if name in entry and entry[name] not in (None, ""):
                row[name] = entry[name]
        require(not isinstance(row.get("materialsVersion"), bool),
                f"事实 {local} 的 materialsVersion 不得为布尔值")
        rows.append((local, row))
        start += 1
    return rows


def _build_events(fragment, ledger_rows):
    seen = set()
    local_to_msg = {}
    rows = []
    counters = {}
    published = {str(row.get("msg_id", "")): str(row.get("suspicion_id", "")) for row in ledger_rows}
    for entry in fragment["events"]:
        require(isinstance(entry, dict), "疑点事件必须为对象")
        local = str(entry.get("localId", ""))
        require(re.match(LOCAL_ID.pattern, local), f"事件 localId 不合规：{local!r}")
        require(local not in seen, f"事件 localId 重复：{local}")
        seen.add(local)
        for name in EVENT_REQUIRED:
            require(bool(str(entry.get(name, "")).strip()), f"事件 {local} 缺必填字段：{name}")
        suspicion = entry["suspicion_id"]
        require(re.match(SUSPICION_ID.pattern, suspicion), f"事件 {local} 的 suspicion_id 不合规：{suspicion!r}")
        require(entry["type"] in EVENT_TYPES, f"事件 {local} 的 type 只能是 {sorted(EVENT_TYPES)}")
        unknown = sorted(set(entry) - EVENT_ALLOWED_KEYS)
        require(not unknown, f"事件 {local} 含未列入白名单的附加字段：{unknown}")
        counters[suspicion] = counters.get(suspicion, _next_event_number(ledger_rows, suspicion))
        msg = f"{suspicion}-{counters[suspicion]:03d}"
        counters[suspicion] += 1
        row = {"msg_id": msg, "suspicion_id": suspicion, "type": entry["type"],
               "recorded_by": entry["recorded_by"], "content": entry["content"],
               "date": str(entry.get("date") or _today())}
        parent = str(entry.get("parent_ref", "")).strip()
        if parent:
            require(parent in local_to_msg or parent in published,
                    f"事件 {local} 的 parent_ref={parent!r} 既不在本片段更早事件里，也不是已发布 msg_id")
            resolved = local_to_msg.get(parent, parent)
            require(resolved != msg, f"事件 {local} 的 parent_ref 指向自己")
            parent_suspicion = resolved.rsplit("-", 1)[0]
            if parent_suspicion != suspicion:
                require(bool(str(entry.get("linkReason", "")).strip()),
                        f"事件 {local} 跨疑点引用 {resolved}，必须给出 linkReason 说明父子关系")
            row["parent_ref"] = resolved
        for name in ("falsification", "status_change", "evidence_refs", "handoff", "linkReason",
                     "confidence", "taskId", "attemptId"):
            if name in entry and entry[name] not in (None, ""):
                row[name] = entry[name]
        if entry["type"] == "证否":
            require(bool(str(entry.get("falsification", "")).strip()),
                    f"事件 {local} type=证否 但 falsification 为空")
        if entry.get("status_change") == "supported":
            refs = entry.get("evidence_refs")
            require(isinstance(refs, list) and bool(refs),
                    f"事件 {local} status_change=supported 但 evidence_refs 为空")
        local_to_msg[local] = msg
        rows.append((local, row))
    return rows


def _plan(root: Path, fragment_path):
    fragment = _load_fragment(root, fragment_path)
    fact_rows, fact_errors = read_fact_rows(facts_path(root))
    event_rows, event_errors = read_event_rows(ledger_path(root))
    errors = list(fact_errors) + list(event_errors) + check_fact_rows(fact_rows) + check_event_rows(event_rows)
    require(not errors, "现有日志不合规，先由人工裁决后再发布：" + "；".join(errors[:5]))
    built_facts = _build_facts(fragment, _next_fact_number(fact_rows))
    built_events = _build_events(fragment, event_rows)
    return {
        "operationId": str(fragment["operationId"]),
        "taskId": str(fragment["taskId"]),
        "attemptId": str(fragment["attemptId"]),
        "note": str(fragment.get("note", "")),
        "facts": [row for _, row in built_facts],
        "events": [row for _, row in built_events],
        "factIds": [row["id"] for _, row in built_facts],
        "messageIds": [row["msg_id"] for _, row in built_events],
    }


def fragment_payloads(root, fragment_path):
    """返回该片段将追加的 (facts 字节, ledger 字节)，只算不写。"""
    root = Path(os.path.realpath(str(root)))
    plan = _plan(root, fragment_path)
    return ("".join(_line(row) for row in plan["facts"]).encode("utf-8"),
            "".join(_line(row) for row in plan["events"]).encode("utf-8"))


def _request_sha(root: Path, fragment_path) -> str:
    return sha256_file(fragment_path)


def _intent_file(root: Path, operation: str) -> Path:
    return _journal_dir(root) / f"{operation}.json"


def _receipt_file(root: Path, operation: str) -> Path:
    return _journal_dir(root) / f"{operation}.committed.json"


def begin_operation(root, fragment_path):
    """登记发布意图：把待写内容持久化后再动手追加。同请求重入返回原意图。"""
    root = Path(os.path.realpath(str(root)))
    fragment_path = Path(fragment_path)
    plan = _plan(root, fragment_path)
    directory = _journal_dir(root)
    directory.mkdir(parents=True, exist_ok=True)
    request = _request_sha(root, fragment_path)
    intent_file = _intent_file(root, plan["operationId"])
    if intent_file.is_file():
        existing = load_json_file(intent_file)
        require(existing.get("requestSha") == request,
                f"操作 {plan['operationId']} 已登记不同内容的意图，不得改写，请换 operationId")
        return existing
    payloads = {}
    for key, rows in (("facts", plan["facts"]), ("ledger", plan["events"])):
        blob = "".join(_line(row) for row in rows).encode("utf-8")
        target = directory / f"{plan['operationId']}.{key}.bin"
        target.write_bytes(blob)
        payloads[key] = str(target)
    intent = {
        "schemaVersion": SCHEMA_VERSION,
        "operationId": plan["operationId"],
        "requestSha": request,
        "taskId": plan["taskId"],
        "attemptId": plan["attemptId"],
        "note": plan["note"],
        "factIds": plan["factIds"],
        "messageIds": plan["messageIds"],
        "payloads": payloads,
        "prefix": {
            "facts": {"bytes": len(_read_bytes(facts_path(root))),
                      "sha256": sha256_bytes(_read_bytes(facts_path(root)))},
            "events": {"bytes": len(_read_bytes(ledger_path(root))),
                       "sha256": sha256_bytes(_read_bytes(ledger_path(root)))},
        },
        "payloadBytes": {"facts": len(Path(payloads["facts"]).read_bytes()),
                         "events": len(Path(payloads["ledger"]).read_bytes())},
        "progress": "intent",
        "startedAt": _dt.datetime.now().astimezone().isoformat(timespec="seconds"),
    }
    write_json_atomic(intent_file, intent)
    return intent


def _append_or_verify(target: Path, prefix_bytes: int, prefix_sha: str, payload: bytes, label: str):
    """按字节补齐确定的缺失部分；发现外部改动就阻断并保留内容。"""
    current = _read_bytes(target)
    require(len(current) >= prefix_bytes, f"{label} 既有内容被截断：登记 {prefix_bytes} 字节，实际 {len(current)}")
    require(sha256_bytes(current[:prefix_bytes]) == prefix_sha, f"{label} 既有历史被改写，拒绝继续追加")
    written = len(current) - prefix_bytes
    if not payload:
        require(written == 0,
                f"检测到外部追加内容：{label} 本次无待写内容，却多出 {written} 字节，保持原文件不动")
        return "noop"
    if written == 0:
        with target.open("ab") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        return "appended"
    require(written <= len(payload),
            f"检测到外部追加内容：{label} 多出 {written} 字节，超出本次待写 {len(payload)} 字节，保持原文件不动")
    require(payload[:written] == current[prefix_bytes:],
            f"检测到外部改动：{label} 已写部分与本次意图不一致，保留他人数据，不自动修复")
    with target.open("ab") as stream:
        stream.write(payload[written:])
        stream.flush()
        os.fsync(stream.fileno())
    return "completed"


def _commit(root: Path, intent):
    receipt_file = _receipt_file(root, intent["operationId"])
    if receipt_file.is_file():
        return load_json_file(receipt_file)
    facts_target = facts_path(root)
    ledger_target = ledger_path(root)
    facts_target.parent.mkdir(parents=True, exist_ok=True)
    facts_blob = Path(intent["payloads"]["facts"]).read_bytes()
    ledger_blob = Path(intent["payloads"]["ledger"]).read_bytes()
    _append_or_verify(facts_target, intent["prefix"]["facts"]["bytes"], intent["prefix"]["facts"]["sha256"],
                      facts_blob, "facts.jsonl")
    intent["progress"] = "facts"
    write_json_atomic(_intent_file(root, intent["operationId"]), intent)
    _append_or_verify(ledger_target, intent["prefix"]["events"]["bytes"], intent["prefix"]["events"]["sha256"],
                      ledger_blob, "hypothesis_ledger.jsonl")
    receipt = {
        "schemaVersion": SCHEMA_VERSION,
        "status": "committed",
        "operationId": intent["operationId"],
        "requestSha": intent["requestSha"],
        "taskId": intent["taskId"],
        "attemptId": intent["attemptId"],
        "factIds": intent["factIds"],
        "messageIds": intent["messageIds"],
        "committedAt": _dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        "totals": {"facts": len(_read_bytes(facts_target)), "events": len(_read_bytes(ledger_target))},
    }
    write_json_atomic(receipt_file, receipt)
    write_json_atomic(_journal_dir(root) / HEAD_NAME, {
        "schemaVersion": SCHEMA_VERSION,
        "lastOperationId": intent["operationId"],
        "facts": {"bytes": receipt["totals"]["facts"],
                  "sha256": sha256_bytes(_read_bytes(facts_target))},
        "events": {"bytes": receipt["totals"]["events"],
                   "sha256": sha256_bytes(_read_bytes(ledger_target))},
    })
    for key in ("facts", "ledger"):
        Path(intent["payloads"][key]).unlink(missing_ok=True)
    return receipt


def _pending_operations(root: Path, exclude=None):
    directory = _journal_dir(root)
    if not directory.is_dir():
        return []
    pending = []
    for intent_file in sorted(directory.glob("*.json")):
        if intent_file.name == HEAD_NAME or intent_file.name.endswith(".committed.json"):
            continue
        intent = load_json_file(intent_file)
        if intent.get("operationId") == exclude:
            continue
        if not _receipt_file(root, intent.get("operationId", "")).is_file():
            pending.append(intent.get("operationId"))
    return pending


def publish(root, fragment_path):
    """唯一发布入口：持锁 → 检查未决 → 登记意图 → 提交 → 回执。"""
    root = Path(os.path.realpath(str(root)))
    fragment_path = Path(fragment_path)
    require(fragment_path.is_file(), f"片段文件不存在：{fragment_path}")
    directory = _journal_dir(root)
    directory.mkdir(parents=True, exist_ok=True)
    with exclusive_lock(directory / LOCK_NAME, timeout=30):
        _require_head_intact(root, facts_path(root), ledger_path(root))
        planned = _plan(root, fragment_path)
        if _receipt_file(root, planned["operationId"]).is_file():
            intent = load_json_file(_intent_file(root, planned["operationId"]))
            require(intent.get("requestSha") == _request_sha(root, fragment_path),
                    "同 operationId 的片段内容已变，重试必须复用原片段")
            return load_json_file(_receipt_file(root, planned["operationId"]))
        pending = _pending_operations(root, exclude=planned["operationId"])
        require(not pending,
                f"存在未决发布操作 {pending}，先执行 recover --operation-id 续做，不越过未决状态继续编号")
        intent = begin_operation(root, fragment_path)
        return _commit(root, intent)


def recover(root, operation_id):
    root = Path(os.path.realpath(str(root)))
    directory = _journal_dir(root)
    directory.mkdir(parents=True, exist_ok=True)
    with exclusive_lock(directory / LOCK_NAME, timeout=30):
        intent_file = _intent_file(root, operation_id)
        require(intent_file.is_file(), f"没有操作 {operation_id} 的登记意图，无从恢复")
        intent = load_json_file(intent_file)
        _require_head_intact(root, facts_path(root), ledger_path(root))
        return _commit(root, intent)


def inspect(root, operation_id):
    """纯读取：只报告状态，不改文件、不续做。"""
    root = Path(os.path.realpath(str(root)))
    receipt = _receipt_file(root, operation_id)
    if receipt.is_file():
        return load_json_file(receipt)
    intent_file = _intent_file(root, operation_id)
    require(intent_file.is_file(), f"没有操作 {operation_id} 的记录")
    intent = load_json_file(intent_file)
    return {"status": "pending", "operationId": operation_id, "progress": intent.get("progress"),
            "factIds": intent.get("factIds"), "messageIds": intent.get("messageIds")}


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    for name in ("publish", "recover", "validate", "inspect"):
        sub = subs.add_parser(name)
        sub.add_argument("--project-root", required=True)
        if name == "publish":
            sub.add_argument("--input", required=True)
        if name in {"recover", "inspect"}:
            sub.add_argument("--operation-id", required=True)
    args = parser.parse_args(argv)
    root = Path(args.project_root)
    try:
        if args.command == "publish":
            outcome = publish(root, args.input)
        elif args.command == "recover":
            outcome = recover(root, args.operation_id)
        elif args.command == "validate":
            outcome = validate(root)
        else:
            outcome = inspect(root, args.operation_id)
    except (ContractError, OSError) as error:
        print(f"[audit_journal] {args.command} 阻断：{error}", file=sys.stderr)
        return 1
    print(json.dumps(outcome, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
