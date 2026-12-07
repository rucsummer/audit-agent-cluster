"""Single-writer issue snapshots; facts logs remain separate.

Approval checks establish local record consistency, NOT human authentication.
Only the main session may register approval under the role protocol.
Without project_root validation is structural; CLI always requires a root.
"""
import argparse
from contextlib import contextmanager
from copy import deepcopy
from datetime import date
import json
import os
from pathlib import Path
import re
import tempfile


ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,79}")
DECIMAL = re.compile(r"[+-]?[0-9]+(?:\.[0-9]+)?")
# 审计方法库 id（industry/_methods.yaml，tools/method_lint.py 校验）。
# 可选字段：历史快照（schemaVersion 1，blind4/blind5 共 50+ 条）不带此键，不得因此判死；
# 新轮次由 QA「发现可归因」项按覆盖率门禁要求填写——发现必须能归因到方法，否则
# 方法级贡献表无从统计，改进方案的效果无法度量（v2r2 D7/§2.5）。
METHOD_ID = re.compile(r"AM-[A-Z]{2,4}-[0-9]{2,}")
TEXT = "id category title subject period expected observed impact limitation nextAction owner"
ENUMS = {
    "priority": "high medium low", "taskStatus": "completed partial failed",
    "evidenceStatus": "unverified verified insufficient conflicting",
    # P1-9 疑点状态机（用户 2026-10-10 拍板）：fieldwork=待现场核查——疑点需现场核查
    # 确认，有人工反馈→转 preliminary 走既有 preliminary→confirmed 流程，无人工反馈→
    # 留在疑点清单保持 fieldwork 态。与 pending 同级：不触发 confirmed/excluded 的
    # review/approval 门槛（_issue 下方的状态分支只认这两个），也不进 P1-8 粒度闸
    # （ENTITY_GATE_STATUSES 只认 preliminary/confirmed）——现场核查还没回来不卡点名的名。
    "status": "pending preliminary fieldwork confirmed excluded",
}
# methodId 归入可修订注记：历史快照不带此键，补录/纠正归因必须可行，否则 _fact_content
# 的历史不可变校验会把回填判死（归因是元数据，不是被审事实）。
ANNOTATIONS = {"revision", "status", "taskStatus", "evidenceStatus", "review", "approval", "feedback", "owner", "nextAction", "priority", "methodId"}


def _fact_content(issue):
    return {key: value for key, value in issue.items() if key not in ANNOTATIONS}


def _require(condition, message):
    if not condition:
        raise ValueError(message)


def _text(value):
    _require(isinstance(value, str) and bool(value.strip()), "required nonempty text")


def _object(value, required, texts="", optional=""):
    _require(isinstance(value, dict), "expected object")
    keys = set(required.split())
    _require(keys <= value.keys() <= keys | set(optional.split()), "missing or unknown fields")
    for key in texts.split():
        _text(value[key])


def _integer(value):
    _require(type(value) is int and value > 0, "expected positive integer")


def _enum(value, choices):
    _require(isinstance(value, str) and value in choices.split(), "invalid enum: " + str(value))


def _list(value):
    _require(isinstance(value, list), "expected array")
    return value


def _io_path(path, root):
    path = Path(path)
    if root is not None:
        root = Path(root).resolve()
        _require(root.is_dir(), "project root must exist")
        path = (root / path).resolve()
        _require(path.is_relative_to(root), "path escapes project root")
    return path.resolve()


def _reference(value, root):
    _text(value)
    normalized = value.replace("\\", "/")
    _require(not normalized.startswith("/") and ":" not in normalized
             and "\x00" not in normalized and ".." not in normalized.split("/"), "unsafe reference path")
    if root is None:
        return None
    try:
        path = _io_path(normalized, root)
        _require(path.is_file() and path.stat().st_size > 0, "reference must be an existing nonempty file")
        return path
    except OSError as exc:
        raise ValueError("unreadable reference: " + value) from exc


def _links(value, evidence_ids, required=False):
    refs = _list(value)
    _require(not required or bool(refs), "amount requires evidence")
    for ref in refs:
        _text(ref)
        _require(ref in evidence_ids, "unknown evidence ID: " + ref)


def _issue(issue, root):
    _object(issue, TEXT + " revision cause priority taskStatus evidenceStatus status amounts evidence review approval feedback",
            TEXT, "methodId entities entityDetailsRef")
    if issue.get("methodId") is not None:
        _require(isinstance(issue["methodId"], str) and METHOD_ID.fullmatch(issue["methodId"]) is not None,
                 "methodId must match the audit method library (AM-<CLASS>-<NN>); see industry/_methods.yaml")
    # P1-8 粒度层：entities/entityDetailsRef 是"点名"的机器可证形态。
    # entities 每个名字必须逐字出现在问题文本里（防"填了字段正文仍无点名"）；
    # entityDetailsRef 指向具名明细 sheet/文件，沿用 evidence 的安全相对路径口径。
    if issue.get("entities") is not None:
        corpus = " ".join(issue[key] for key in
                          ("title", "subject", "expected", "observed", "impact", "limitation", "nextAction"))
        if issue["cause"] is not None:
            corpus += " " + issue["cause"]
        seen = set()
        for name in _list(issue["entities"]):
            _text(name)
            _require(len(name.strip()) >= 2, "entity name too short to count as naming: " + name)
            _require(name not in seen, "duplicate entity name: " + name)
            seen.add(name)
            _require(name in corpus, "entity name must appear verbatim in the issue text: " + name)
    if issue.get("entityDetailsRef") is not None:
        _reference(issue["entityDetailsRef"], root)
    _require(ID.fullmatch(issue["id"]) is not None, "issue ID must be safe ASCII, at most 80 characters")
    _integer(issue["revision"])
    if issue["cause"] is not None:
        _text(issue["cause"])
    for key, choices in ENUMS.items():
        _enum(issue[key], choices)
    evidence_ids = set()
    for evidence in _list(issue["evidence"]):
        _object(evidence, "id label path location", "id label path location")
        _require(evidence["id"] not in evidence_ids, "duplicate evidence ID")
        evidence_ids.add(evidence["id"])
        _reference(evidence["path"], root)
    for amount in _list(issue["amounts"]):
        _object(amount, "label kind value unit evidenceIds", "label unit")
        _require(amount["unit"] == "元", "amount unit must be 元; convert upstream with an explicit source")
        _enum(amount["kind"], "transaction difference loss estimate exposure balance contract period_movement")
        value = amount["value"]
        _require(value is None or isinstance(value, str) and DECIMAL.fullmatch(value) is not None,
                 "amount must be null or a finite decimal string")
        _links(amount["evidenceIds"], evidence_ids, required=True)
    review, approval = issue["review"], issue["approval"]
    if review is not None:
        _object(review, "verdict issueRevision note evidenceIds", "note")
        _enum(review["verdict"], "pass fail blocked")
        _integer(review["issueRevision"])
        _require(review["issueRevision"] == issue["revision"], "stale review")
        _links(review["evidenceIds"], evidence_ids, required=review["verdict"] == "pass")
    if issue["evidenceStatus"] == "verified":
        _require(review is not None and review["verdict"] == "pass", "verified evidence requires a passing current review")
    if approval is not None:
        _object(approval, "status gate issueRevision materialsVersion actor text sourceRef", "actor text sourceRef")
        _enum(approval["status"], "approved rejected conditional")
        _enum(approval["gate"], "G4")
        _integer(approval["issueRevision"])
        _integer(approval["materialsVersion"])
        _require(approval["issueRevision"] == issue["revision"], "stale approval")
        source = _reference(approval["sourceRef"], root)
        if source is not None:
            try:
                record = source.read_text(encoding="utf-8-sig")
            except (OSError, UnicodeError) as exc:
                raise ValueError("approval record must be readable UTF-8 text") from exc
            text = approval["text"]
            _require(text in record or any(json.dumps(text, ensure_ascii=ascii_only)[1:-1] in record
                                          for ascii_only in (True, False)), "approval text not found in record")
    if issue["status"] in ("confirmed", "excluded"):
        _require(review is not None and review["verdict"] == "pass", "status requires passing current review")
    if issue["status"] == "confirmed":
        _require(issue["evidenceStatus"] == "verified" and issue["taskStatus"] == "completed"
                 and approval is not None and approval["status"] == "approved", "confirmation gate not satisfied")
    for feedback in _list(issue["feedback"]):
        _object(feedback, "date author text evidenceIds", "date author text")
        _require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", feedback["date"]) is not None, "invalid feedback date")
        date.fromisoformat(feedback["date"])
        _links(feedback["evidenceIds"], evidence_ids)


# P1-8 粒度闸（--entity-gate 才启用，存量项目默认关闭、不破盲测旧账）：
# category 含「金额」或「完整性」且状态进入 preliminary/confirmed 的现行 issue，
# 必须 entities 点名（名字逐字见于文本）或 entityDetailsRef 指向具名明细。
# 历史快照（history）不追溯——闸门只管现行问题。
ENTITY_GATE_CATEGORY_TOKENS = ("金额", "完整性")
ENTITY_GATE_STATUSES = ("preliminary", "confirmed")


def _entity_gate(issue):
    if issue["status"] not in ENTITY_GATE_STATUSES:
        return
    if not any(token in issue["category"] for token in ENTITY_GATE_CATEGORY_TOKENS):
        return
    if issue.get("entities") or issue.get("entityDetailsRef"):
        return
    raise ValueError("entity gate: category 含金额/完整性的 issue 进入 " + issue["status"]
                     + " 必须 entities 点名或填 entityDetailsRef：" + issue["id"])


def validate_snapshot(snapshot, project_root=None, entity_gate=False) -> None:
    _object(snapshot, "schemaVersion project revision stage runStatus issues changes", "stage", "history progress")
    _integer(snapshot["schemaVersion"])
    _require(snapshot["schemaVersion"] == 1, "unsupported schema version")
    _integer(snapshot["revision"])
    _object(snapshot["project"], "id name period", "id name period")
    _enum(snapshot["runStatus"], "completed partial failed")
    if "progress" in snapshot:
        _object(snapshot["progress"], "completed blocker nextAction", "completed blocker nextAction")
    if snapshot["runStatus"] != "completed" and not snapshot["issues"]:
        _require("progress" in snapshot, "empty incomplete snapshot requires readable progress and next action")
    ids = {}
    for issue in _list(snapshot["issues"]):
        _issue(issue, project_root)
        if entity_gate:
            _entity_gate(issue)
        key = issue["id"].lower()
        _require(key not in ids, "duplicate issue ID: " + issue["id"])
        ids[key] = issue["revision"]
    for change in _list(snapshot["changes"]):
        _object(change, "issueId change detail", "issueId detail")
        _enum(change["change"], "新增 更新 状态变化")
        _require(change["issueId"].lower() in ids, "change references unknown issue")
    history_ids = set()
    for entry in _list(snapshot.get("history", [])):
        _object(entry, "snapshotRevision issue")
        _integer(entry["snapshotRevision"])
        _require(entry["snapshotRevision"] < snapshot["revision"], "history must precede snapshot")
        _issue(entry["issue"], project_root)
        historic = entry["issue"]
        identity = historic["id"].lower()
        key = (entry["snapshotRevision"], identity, historic["revision"])
        _require(key not in history_ids, "duplicate historical snapshot entry")
        active = next((issue for issue in snapshot["issues"] if issue["id"].lower() == identity), None)
        if active is not None:
            _require(historic["revision"] <= active["revision"], "history cannot claim a future issue revision")
            if historic["revision"] == active["revision"]:
                _require(_fact_content(historic) == _fact_content(active) and historic != active,
                         "same-version history must describe a metadata transition, not changed facts or duplicate state")
        history_ids.add(key)


def merge_snapshot(current, incoming, project_root=None) -> dict:
    validate_snapshot(incoming, project_root)
    if current is not None:
        validate_snapshot(current, project_root)
        _require(all(current["project"][k] == incoming["project"][k] for k in ("id", "period")), "project identity changed")
        _require(incoming["revision"] >= current["revision"], "snapshot revision rollback")
    result = deepcopy(incoming)
    old_issues = {i["id"].lower(): deepcopy(i) for i in current["issues"]} if current else {}
    history = deepcopy(current.get("history", [])) if current else []
    changes = []
    for issue in result["issues"]:
        key = issue["id"].lower()
        old = old_issues.get(key)
        change = "新增"
        if old is not None:
            issue["id"] = old["id"]
            retained = old["feedback"]
            if issue["revision"] == old["revision"]:
                retained = []
                if incoming["revision"] == current["revision"]:
                    previous = next((h["issue"] for h in history if h["issue"]["id"].lower() == key
                                     and h["issue"]["revision"] == old["revision"] - 1), None)
                    retained = previous["feedback"] if previous else []
            issue["feedback"] = retained + [f for f in issue["feedback"] if f not in retained]
            if issue == old:
                continue
            same_facts = _fact_content(issue) == _fact_content(old)
            valid_revision = issue["revision"] == old["revision"] + 1 or same_facts and issue["revision"] == old["revision"]
            _require(valid_revision, "changed facts require issue revision +1; metadata may keep the reviewed revision")
            if issue["revision"] == old["revision"]:
                _require(all(item in issue["feedback"] for item in old["feedback"]), "feedback cannot be removed")
            history.append({"snapshotRevision": current["revision"], "issue": deepcopy(old)})
            change = "状态变化" if issue["status"] != old["status"] else "更新"
        else:
            _require(issue["revision"] == 1, "new issue must start at revision 1")
        old_issues[key] = issue
        changes.append({"issueId": issue["id"], "change": change, "detail": f"{issue['title']}（版本 {issue['revision']}）"})
    if current and incoming["revision"] == current["revision"]:
        _require(not changes and all(incoming[k] == current[k] for k in ("project", "stage", "runStatus"))
                 and incoming.get("progress") == current.get("progress"), "changed snapshot requires a new revision")
        history = current.get("history", [])
    supplied_history = incoming.get("history", [])
    _require(supplied_history == history[:len(supplied_history)], "history cannot be rewritten")
    if current and incoming["revision"] == current["revision"]:
        return deepcopy(current)
    result.update(issues=list(old_issues.values()), changes=changes)
    if history or "history" in result:
        result["history"] = history
    validate_snapshot(result, project_root)
    return result


def _json_object(pairs):
    result = {}
    for key, value in pairs:
        _require(key not in result, "duplicate JSON key: " + key)
        result[key] = value
    return result


def load_snapshot(path, project_root=None, entity_gate=False) -> dict:
    with _io_path(path, project_root).open(encoding="utf-8-sig") as stream:
        snapshot = json.load(stream, object_pairs_hook=_json_object,
                             parse_constant=lambda value: _require(False, "nonfinite JSON constant: " + value))
    validate_snapshot(snapshot, project_root, entity_gate=entity_gate)
    return snapshot


@contextmanager
def _locked(path):
    lock = path.with_name(path.name + ".lock")
    fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    identity = os.fstat(fd)
    try:
        yield
    finally:
        os.close(fd)
        try:
            if os.path.samestat(identity, lock.stat(follow_symlinks=False)):
                lock.unlink()
        except FileNotFoundError:
            pass


def _write(snapshot, path, root):
    validate_snapshot(snapshot, root)
    if path.exists():
        current = load_snapshot(path, root)
        if current == snapshot:
            return
        _require(snapshot["revision"] > current["revision"], "changed snapshot requires a new revision")
        merged = merge_snapshot(current, snapshot, root)
        _require(merged["issues"] == snapshot["issues"] and merged.get("history", []) == snapshot.get("history", []),
                 "save requires a full merged snapshot, including history and feedback")
    fd, temporary = tempfile.mkstemp(prefix="." + path.name + ".", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            json.dump(snapshot, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def save_snapshot(snapshot, path, project_root=None) -> None:
    """Save a complete merged snapshot; caller must create the parent directory."""
    target = _io_path(path, project_root)
    with _locked(target):
        _write(snapshot, target, project_root)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    for name in ("merge", "validate"):
        command = sub.add_parser(name)
        command.add_argument("--project-root", required=True)
        command.add_argument("--input", required=True)
        if name == "validate":
            command.add_argument("--entity-gate", action="store_true",
                                 help="P1-8 粒度闸：category 含金额/完整性且状态进 preliminary/confirmed 的 issue "
                                      "必须 entities 点名或填 entityDetailsRef；默认关闭，存量项目行为不变")
        if name == "merge":
            command.add_argument("--output", required=True)
    args = parser.parse_args(argv)
    try:
        root = Path(args.project_root).resolve()
        source = _io_path(args.input, root)
        if args.command == "validate":
            load_snapshot(source, root, entity_gate=args.entity_gate)
        else:
            target = _io_path(args.output, root)
            incoming = load_snapshot(source, root)
            target.parent.mkdir(parents=True, exist_ok=True)
            # Keep read/merge/write under one lock, not just the final replacement.
            with _locked(target):
                current = load_snapshot(target, root) if target.exists() else None
                _write(merge_snapshot(current, incoming, root), target, root)
    except (ValueError, OSError) as exc:
        parser.exit(1, f"issue_store: {exc}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
