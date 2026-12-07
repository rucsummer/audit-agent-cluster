"""R3 内核登记状态机：本体系内的独占登记，不是操作系统沙箱。

它只保证：同一台机器上的参与者不会把同一个内核同时交给两个任务；
状态变化必须有匹配的执行凭据；关闭必须看到停止证据；结果不明就是 uncertain。
它不能阻止绕过本工具直接调用 Jupyter 的外部行为，也不保证内核读不到其他文件。

登记簿是全机唯一的一份，项目里各建一份等于绕开冲突检测。

租约自愈（2026-11-24 refactor A 设计）
--------------------------------------------------------------------------------------------------
断档（宿主重启、run 被 abort、agent 没跑到收尾）以前会把内核永久卡在 attached/busy：
finish 要 idle 证据、release 要 kernelAbsent 证据，断档时两样都取不到，attach guard 又堵着新内核。
现在按 Jupyter EG culling + 分布式锁 TTL/heartbeat/fencing 补上自愈：

- **TTL**：每条登记带 `leaseExpiresAt`。reserve/attach/begin/mark-uncertain/renew 把它推到 now+TTL；
  默认 reserved 120 秒、attached·busy·uncertain 600 秒，env `AUDIT_KERNEL_TTL_<STATUS>`（秒）或
  单次调用 `--ttl-seconds` 覆盖。idle/closed 不持租约（`leaseExpiresAt` 为 null）。
  **单次执行可能超过 TTL 的（execute_code 最长 3600 秒）必须中途 renew 或显式给足 `--ttl-seconds`**，
  否则会被别的进程顺手回收成 uncertain —— 那时 finish/begin 都被拒，只能拿现场证据 reconcile 回 idle，
  或按孤儿关闭后新建内核。
- **renew（心跳）**：属主匹配且状态仍活跃（attached/busy/uncertain）才续租，**只改租约不改状态**。
  已经被自动回收的登记（uncertain + reason=lease-expired）不接受心跳：恢复必须靠证据，
  否则一个僵尸心跳能把孤儿永久钉住，自愈又失效了。
- **自动 culling**：任何一次 `_mutate`/`reserve` 都在持锁内顺手扫全簿，把 `leaseExpiresAt < now`
  且状态 ∈{reserved, attached, busy} 的条目转 `uncertain`（history op=cull、reason=lease-expired，
  executionId 原样保留好让 reconcile 认得）；另有独立 `cull` 命令供定时跑，`--dry-run` 只报不写。
  回收只改状态与租约字段：不删记录、不改属主、不复活 closed，所以扫别人的条目是安全的。
- **孤儿回收**：`release --orphan-reclaim` 对**租约已过期**的 uncertain 条目免 kernelAbsent 现场证据
  （断档时本来就拿不到），证据对象里 `kernelAbsent` 如实写 null，并记下过期时刻与回收时刻。
  防陈旧复用靠 TTL + executionId fencing，不靠现场证据。**它只关闭登记，不会去停内核**：
  真活着的内核要运维另杀，而该 identity 一旦 closed 就永不复活（要新内核就新建）。
- **断档自愈路径**：旧租约过期 →（自动 cull）uncertain → `release --orphan-reclaim` closed
  → 新建内核 `reserve`/`attach`/`begin`。回收发生在同一次持锁调用里，所以对卡死的 busy 条目
  直接执行 `release --orphan-reclaim` 一步即可关闭。
- **schemaVersion 2，兼容读 1**：旧条目没有租约字段，第一次被碰到时按**当前时间**补一个宽限 TTL
  （history op=adopt-legacy-lease），不当场回收 —— 避免升级瞬间误杀正在跑却还没来得及心跳的活体任务。
  回滚警告：登记簿一旦被写成 2，旧版工具（只认 1）的**写路径**会报"登记簿版本不受支持"——
  reserve/attach/begin/... 都走 `_load`；只读 list/inspect 走 snapshot 不校验版本，仍能读（2026-11-24 实测）。
  回滚要连登记簿一起回滚，或把 schemaVersion 手工改回 1（多出来的字段旧版会忽略）。
- **混版警告**：登记簿是全机唯一一份。本机已知还有两份本文件的旧副本指向同一路径
  （audit-agents-dev-20260924/、runs/dh_blind3/，2026-11-24 与 HEAD 逐字节相同）：新版把登记簿写成 2 之后，
  用旧副本做写操作的泳道会被直接阻断。升级要连带把在用的副本一起换掉。

不变量（本次不动）：检查与改动同一次持锁内完成；属主五元组校验；executionId fencing；
全机唯一登记簿；closed 不复活；不确定的状态只能靠证据恢复。
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import sys
import uuid
from pathlib import Path, PureWindowsPath
from urllib.parse import urlsplit

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from publish_base import ContractError, exclusive_lock, require, write_json_atomic  # noqa: E402

SCHEMA_VERSION = 2
SUPPORTED_SCHEMA_VERSIONS = (1, 2)
DEFAULT_REGISTRY = Path(os.environ.get(
    "AUDIT_KERNEL_REGISTRY",
    str(Path.home() / ".local/share/audit-agent-cluster/kernel_registry.json")))
TOKEN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
ACTIVE = {"attached", "busy", "uncertain"}
ALLOWED_TRANSITIONS = {
    "attach": ({"reserved"}, "attached"),
    "begin": ({"attached", "idle"}, "busy"),
    "finish": ({"busy"}, "idle"),
    "mark-uncertain": ({"reserved", "attached", "busy", "idle", "uncertain"}, "uncertain"),
    "release": ({"attached", "idle", "uncertain"}, "closed"),
    # renew 是心跳：目标状态 None 表示"状态不变，只把租约推后"。
    "renew": (set(ACTIVE), None),
}

# 租约：默认秒数按状态给，env AUDIT_KERNEL_TTL_<STATUS> 或单次 --ttl-seconds 覆盖。
DEFAULT_TTL_SECONDS = {"reserved": 120.0, "attached": 600.0, "busy": 600.0, "uncertain": 600.0}
TTL_ENV_PREFIX = "AUDIT_KERNEL_TTL_"
TTL_MAX_SECONDS = 7 * 86400.0
LEASED_STATUSES = frozenset(DEFAULT_TTL_SECONDS)
CULLABLE_STATUSES = frozenset({"reserved", "attached", "busy"})
LEASE_EXPIRED = "lease-expired"


def _now():
    """唯一的取时口径（带本地时区）。抽成函数是为了让测试能把"现在"推到未来，不必真等 TTL 走完。"""
    return _dt.datetime.now().astimezone()


def _stamp(moment=None):
    return (moment or _now()).isoformat(timespec="seconds")


def _parse_instant(text):
    """解析 ISO8601。解析不出来返回 None（调用方按"没有可用租约"处理，不猜）。

    无时区的裸时间按 UTC 读：本机写盘一律带偏移，只有手工改簿才会出现裸时间，
    按 UTC 读会让到期判定偏晚（更保守），不会把活着的租约当成过期。
    """
    if not isinstance(text, str) or not text.strip():
        return None
    try:
        moment = _dt.datetime.fromisoformat(text.strip())
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=_dt.timezone.utc)
    return moment


def lease_ttl(status, override=None):
    """本次租约时长（秒）。配置写错就阻断，不静默回落默认值——静默回落等于悄悄改了别人的到期时间。"""
    require(status in DEFAULT_TTL_SECONDS, f"状态 {status!r} 不持有租约（可用 {sorted(DEFAULT_TTL_SECONDS)}）")
    name = TTL_ENV_PREFIX + status.upper()
    raw = override if override is not None else os.environ.get(name)
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return DEFAULT_TTL_SECONDS[status]
    try:
        seconds = float(str(raw).strip())
    except (TypeError, ValueError):
        raise ContractError(f"租约时长不是数字：{name}={raw!r}") from None
    require(seconds == seconds and seconds != float("inf") and 0 < seconds <= TTL_MAX_SECONDS,
            f"租约时长必须为正数且不超过 {TTL_MAX_SECONDS:.0f} 秒：{name}={raw!r}")
    return seconds


def _expiry(status, now, override=None):
    return now + _dt.timedelta(seconds=lease_ttl(status, override))


def file_lock(path, timeout: float = 15.0):
    return exclusive_lock(str(path) + ".lock", timeout=timeout)


def identity(server: str, kernel_id: str) -> str:
    """规范化服务身份 + 内核 id。凭证一律拒绝，错误文本不回显原始 URL。"""
    require(isinstance(server, str) and bool(server.strip()), "server 不能为空")
    raw = server.strip()
    require("@" not in raw, "server 不得包含用户名或口令")
    parts = urlsplit(raw)
    require(parts.scheme.lower() in {"http", "https"}, "server 只允许 http 或 https")
    require(not parts.query, "server 不得携带查询参数（令牌常从这里混入）")
    require(not parts.fragment, "server 不得携带片段")
    require(not parts.username and not parts.password, "server 不得包含访问凭证")
    host = (parts.hostname or "").lower()
    require(bool(host), "server 缺少主机名")
    port = parts.port
    default = 443 if parts.scheme.lower() == "https" else 80
    authority = host if port in (None, default) else f"{host}:{port}"
    require(not parts.path.rstrip("/"), "server 只能是服务根地址，不得带路径")
    require(isinstance(kernel_id, str) and TOKEN.match(kernel_id), "kernel_id 不合规")
    return f"{parts.scheme.lower()}://{authority}::{kernel_id}"


def owner_key(project_root: str) -> str:
    raw = str(project_root).strip().replace(chr(92), "/")
    require(bool(raw), "projectRoot 不能为空")
    trimmed = raw[2:] if re.match("^[A-Za-z]:", raw) else raw
    pure = PureWindowsPath(raw) if re.match("^[A-Za-z]:", raw) else Path(trimmed)
    parts = [part for part in pure.parts if part not in ("/", "\\")]
    return "/".join(part.lower().rstrip(". ") for part in parts)


def _scope(projectRoot, stage, revision, taskId, attemptId):
    require(isinstance(revision, int) and not isinstance(revision, bool),
            f"revision 必须为整数，收到 {revision!r}")
    require(0 < revision <= 9007199254740991, f"revision 必须为正安全整数，收到 {revision!r}")
    for name, value in (("stage", stage), ("taskId", taskId), ("attemptId", attemptId)):
        require(isinstance(value, str) and TOKEN.match(value), f"{name} 不合规：{value!r}")
    return {"projectRoot": owner_key(projectRoot), "stage": stage, "revision": revision,
            "taskId": taskId, "attemptId": attemptId}


def _same_owner(left, right):
    return all(left.get(key) == right.get(key) for key in
               ("projectRoot", "stage", "revision", "taskId", "attemptId"))


def _proof(proof, label):
    require(isinstance(proof, dict), f"{label} 必须是结构化证据对象，不是 True/False")
    require(isinstance(proof.get("source"), str) and bool(proof["source"].strip()), f"{label} 缺 source")
    return proof


def _transition_error(entry, operation, allowed):
    status = entry.get("status")
    text = f"状态 {status} 不允许 {operation}（允许 {sorted(allowed)}）"
    if operation != "renew":
        text += "；busy 状态的下一步不是重新占用，而是取回本次执行结果"
    if status == "uncertain" and entry.get("uncertainReason") == LEASE_EXPIRED:
        text += ("；这条租约已过期被自动回收：拿现场证据走 reconcile 恢复，"
                 "或 release --orphan-reclaim 关闭旧登记后新建内核（closed 的 identity 不复活）")
    return text


def _orphan_evidence(entry, now):
    """孤儿回收的证据对象。

    不谎称"看到内核消失了"：kernelAbsent 如实写 null，改由租约过期时刻 + 回收时刻说明凭什么回收。
    """
    culled_at = None
    expired_at = entry.get("leaseExpiresAt")
    for record in reversed(entry.get("history") or []):
        if record.get("op") == "cull":
            culled_at = record.get("at")
            expired_at = record.get("expiredAt") or expired_at
            break
    return {"kernelAbsent": None, "orphanReclaim": True, "observedAt": _stamp(now),
            "leaseExpiredAt": expired_at, "culledAt": culled_at,
            "source": "TTL 过期自动回收：无现场停止证据，靠租约过期 + executionId fencing 防陈旧复用"}


class LeaseStore:
    def __init__(self, registry=None):
        self.registry = Path(registry or DEFAULT_REGISTRY)

    def snapshot(self):
        if not self.registry.is_file():
            return {}
        payload = json.loads(self.registry.read_text(encoding="utf-8"))
        return payload.get("entries", {})

    def _load(self):
        if not self.registry.is_file():
            return {"schemaVersion": SCHEMA_VERSION, "entries": {}}
        payload = json.loads(self.registry.read_text(encoding="utf-8"))
        version = payload.get("schemaVersion")
        require(version in SUPPORTED_SCHEMA_VERSIONS,
                f"登记簿版本不受支持：{version!r}（本工具支持 {list(SUPPORTED_SCHEMA_VERSIONS)}）")
        if not isinstance(payload.get("entries"), dict):
            payload["entries"] = {}
        payload["schemaVersion"] = SCHEMA_VERSION  # 读旧升新：下一次写盘就落到当前版本
        return payload

    def _store(self, payload):
        self.registry.parent.mkdir(parents=True, exist_ok=True)
        write_json_atomic(self.registry, payload)
        return payload

    def _reap(self, payload, now):
        """持锁内调用：给缺租约的旧登记补宽限租约，把过期租约转 uncertain。返回 (changed, report)。

        只动状态、租约字段与 history：不删记录、不改属主、不复活 closed，
        因此顺手扫全簿（包括别人的条目）是安全的，也正是断档孤儿能被清掉的原因。
        """
        entries = payload.setdefault("entries", {})
        changed = False
        culled = []
        adopted = []
        for key in sorted(entries):
            entry = entries[key]
            if not isinstance(entry, dict):
                continue
            status = entry.get("status")
            if status in CULLABLE_STATUSES or status == "uncertain":
                expires = _parse_instant(entry.get("leaseExpiresAt"))
                if expires is None:
                    # 旧 schema（v1）没有租约字段：按当前时间补一个宽限 TTL，不当场判死。
                    expires = _expiry(status, now)
                    entry["leaseExpiresAt"] = expires.isoformat()
                    entry.setdefault("history", []).append(
                        {"op": "adopt-legacy-lease", "to": status, "at": _stamp(now),
                         "leaseExpiresAt": entry["leaseExpiresAt"], "ttlSeconds": lease_ttl(status)})
                    adopted.append({"identity": key, "kernelId": entry.get("kernelId"), "status": status,
                                    "owner": (entry.get("owner") or {}).get("taskId"),
                                    "leaseExpiresAt": entry["leaseExpiresAt"]})
                    changed = True
                if status in CULLABLE_STATUSES and expires < now:
                    expired_at = entry.get("leaseExpiresAt")
                    entry["status"] = "uncertain"
                    entry["uncertainReason"] = LEASE_EXPIRED
                    entry.setdefault("history", []).append(
                        {"op": "cull", "from": status, "to": "uncertain", "at": _stamp(now),
                         "reason": LEASE_EXPIRED, "expiredAt": expired_at})
                    culled.append({"identity": key, "kernelId": entry.get("kernelId"), "from": status,
                                   "owner": (entry.get("owner") or {}).get("taskId"),
                                   "leaseExpiredAt": expired_at, "culledAt": _stamp(now),
                                   "expiredSecondsAgo": round((now - expires).total_seconds(), 3)})
                    changed = True
            elif "leaseExpiresAt" not in entry:
                entry["leaseExpiresAt"] = None  # idle/closed 不持租约
                changed = True
        return changed, {"culled": culled, "adopted": adopted}

    def _mutate(self, key, scope, operation, extra=None, guard=None, ttl=None):
        """检查与改动必须在同一次持锁里完成，否则两个任务能同时通过检查。"""
        with file_lock(self.registry):
            now = _now()
            payload = self._load()
            self._reap(payload, now)  # 顺手回收过期租约，同一把锁、同一次写盘
            entries = payload["entries"]
            entry = entries.get(key)
            require(entry is not None, f"内核未登记：{key}")
            require(_same_owner(entry["owner"], scope),
                    f"内核 {entry['kernelId']} 已被占用（属主 {entry['owner']['taskId']}），不能接手")
            if guard is not None:
                guard(entry, entries)
            extra = dict(extra or {})
            orphan_reclaim = bool(extra.pop("orphanReclaim", False))
            if orphan_reclaim:
                # 孤儿前提要在状态机之前判：否则调用方只看到"状态 busy 不允许 release"，
                # 读不出到底是"该给现场证据"还是"该等 TTL 过期"。
                require(operation == "release", "--orphan-reclaim 只对 release 有意义")
                require(entry["status"] == "uncertain",
                        f"孤儿回收只适用于 uncertain（当前 {entry['status']}，"
                        f"leaseExpiresAt={entry.get('leaseExpiresAt')}，现在 {_stamp(now)}）："
                        "租约还活着的登记要么拿 kernelAbsent 现场证据，要么等 TTL 自动回收")
                expires = _parse_instant(entry.get("leaseExpiresAt"))
                require(expires is not None,
                        "该登记没有可解析的 leaseExpiresAt，判不出租约是否过期；请给 kernelAbsent 现场证据")
                require(expires < now,
                        f"租约未过期（leaseExpiresAt={entry['leaseExpiresAt']}，现在 {_stamp(now)}）："
                        "不得免证据回收，内核可能还活着")
            allowed, target = ALLOWED_TRANSITIONS[operation]
            require(entry["status"] in allowed, _transition_error(entry, operation, allowed))
            if operation == "release":
                if orphan_reclaim:
                    extra["evidence"] = _orphan_evidence(entry, now)
                else:
                    evidence = _proof(extra.get("evidence"), "关闭证据")
                    require(evidence.get("kernelAbsent") is True, "关闭证据未确认内核已消失")
                    require(isinstance(evidence.get("observedAt"), str) and bool(evidence["observedAt"].strip()),
                            "关闭证据缺 observedAt")
                # 在锁内取，避免 release 前的并发改动把 lastExecutionId 记错（fencing 靠它认人）。
                extra["lastExecutionId"] = entry.get("executionId")
            if operation == "begin":
                extra["executionId"] = "exec-" + uuid.uuid4().hex[:16]
            for name, value in extra.items():
                entry[name] = value
            status = target or entry["status"]
            entry["status"] = status
            history = {"op": operation, "to": status, "at": _stamp(now)}
            if status in LEASED_STATUSES:
                expires = _expiry(status, now, ttl)
                entry["leaseExpiresAt"] = expires.isoformat()
                history["leaseExpiresAt"] = entry["leaseExpiresAt"]
                history["ttlSeconds"] = lease_ttl(status, ttl)
            else:
                entry["leaseExpiresAt"] = None
            entry.setdefault("history", []).append(history)
            self._store(payload)
            return dict(entry)

    def reserve(self, server, kernel_id, projectRoot, stage, revision, taskId, attemptId, ttl_seconds=None):
        scope = _scope(projectRoot, stage, revision, taskId, attemptId)
        key = identity(server, kernel_id)
        with file_lock(self.registry):
            now = _now()
            payload = self._load()
            changed, _ = self._reap(payload, now)
            entry = payload["entries"].get(key)
            if entry is not None:
                require(entry["status"] != "closed", f"内核 {kernel_id} 已关闭，历史保留但不复活冒充新实例")
                require(_same_owner(entry["owner"], scope),
                        f"内核 {kernel_id} 已被占用（属主 {entry['owner']['taskId']}）")
                if changed:
                    self._store(payload)  # 顺手回收/补租约的结果要落盘，否则白扫一遍
                return dict(entry)
            scheme, authority = key.split("::")[0].split("://")
            host, _, port = authority.partition(":")
            expires = _expiry("reserved", now, ttl_seconds).isoformat()
            record = {"identity": key, "server": {"scheme": scheme, "host": host, "port": port or None},
                      "kernelId": kernel_id, "owner": scope, "status": "reserved",
                      "leaseExpiresAt": expires, "executionId": None,
                      "history": [{"op": "reserve", "to": "reserved", "at": _stamp(now),
                                   "leaseExpiresAt": expires,
                                   "ttlSeconds": lease_ttl("reserved", ttl_seconds)}]}
            payload["entries"][key] = record
            self._store(payload)
            return dict(record)

    def attach(self, server, kernel_id, projectRoot, stage, revision, taskId, attemptId, ttl_seconds=None):
        scope = _scope(projectRoot, stage, revision, taskId, attemptId)
        key = identity(server, kernel_id)

        def guard(entry, entries):
            held = [other["kernelId"] for other in entries.values()
                    if _same_owner(other["owner"], scope) and other["status"] in ACTIVE
                    and other["identity"] != key]
            require(not held, f"本任务已有活跃内核 {held}，不得同时接管第二个内核")

        return self._mutate(key, scope, "attach", ttl=ttl_seconds, guard=guard)

    def begin(self, server, kernel_id, ttl_seconds=None, **scope_kwargs):
        key = identity(server, kernel_id)
        return self._mutate(key, _scope(**scope_kwargs), "begin", None, ttl=ttl_seconds)

    def renew(self, server, kernel_id, ttl_seconds=None, **scope_kwargs):
        """心跳续租：属主匹配 + 状态仍活跃 → leaseExpiresAt = now + TTL。状态不变。

        不复活已被自动回收的登记（uncertain + lease-expired）：那是"心跳来晚了"，
        恢复必须走 reconcile 的现场证据，否则僵尸心跳能把孤儿永久钉住、自愈失效。
        """
        key = identity(server, kernel_id)

        def guard(entry, entries):
            require(not (entry.get("status") == "uncertain"
                         and entry.get("uncertainReason") == LEASE_EXPIRED),
                    "租约已过期被自动回收，心跳来晚了不能续租："
                    "拿现场证据走 reconcile 恢复，或 release --orphan-reclaim 关闭后新建内核")

        return self._mutate(key, _scope(**scope_kwargs), "renew", None, guard=guard, ttl=ttl_seconds)

    def finish(self, server, kernel_id, execution_id, proof, **scope_kwargs):
        key = identity(server, kernel_id)
        scope = _scope(**scope_kwargs)
        _proof(proof, "结束证据")
        require(proof.get("observed") == "idle", "未观察到 idle 不能作为结束证据")

        def guard(entry, entries):
            require(entry.get("executionId") == execution_id,
                    "finish 必须匹配本次 executionId，别的任务不能结束本任务的执行")

        return self._mutate(key, scope, "finish", extra={"executionId": None}, guard=guard)

    def mark_uncertain(self, server, kernel_id, reason, **scope_kwargs):
        key = identity(server, kernel_id)
        require(isinstance(reason, str) and bool(reason.strip()), "标记 uncertain 必须写明原因")
        return self._mutate(key, _scope(**scope_kwargs), "mark-uncertain",
                            extra={"uncertainReason": reason})

    def reconcile(self, server, kernel_id, proof, **scope_kwargs):
        """不确定的状态只能靠证据恢复，不能靠"看起来空闲"直接接手。"""
        key = identity(server, kernel_id)
        scope = _scope(**scope_kwargs)
        entry = self.snapshot().get(key)
        require(entry is not None and entry["status"] == "uncertain", "只有 uncertain 需要 reconcile")
        _proof(proof, "恢复证据")
        require("observed" in proof, "恢复证据必须说明当前观察到的状态")
        if (proof.get("observed") == "idle" and proof.get("executionFinished") is True
                and proof.get("executionId") == entry.get("lastExecutionId", entry.get("executionId"))):
            with file_lock(self.registry):
                now = _now()
                payload = self._load()
                self._reap(payload, now)
                record = payload["entries"][key]
                record["status"] = "idle"
                record["executionId"] = None
                record["uncertainReason"] = ""
                record["leaseExpiresAt"] = None  # idle 不持租约
                record.setdefault("history", []).append({"op": "reconcile", "to": "idle", "at": _stamp(now)})
                self._store(payload)
                return dict(record)
        return dict(entry)

    def release(self, server, kernel_id, evidence=None, orphan_reclaim=False, **scope_kwargs):
        """关闭登记。

        正常路径必须给现场停止证据（kernelAbsent=true + observedAt + source）。
        orphan_reclaim=True 只适用于租约已过期的 uncertain 条目（断档孤儿）：免现场证据，
        由工具按登记簿内的事实生成证据对象（kernelAbsent 如实为 null）。
        """
        key = identity(server, kernel_id)
        if not orphan_reclaim:
            _proof(evidence, "关闭证据")
        extra = {"evidence": evidence}
        if orphan_reclaim:
            extra["orphanReclaim"] = True
        return self._mutate(key, _scope(**scope_kwargs), "release", extra=extra)

    def cull(self, dry_run=False):
        """独立回收入口（可定时跑）：过期租约转 uncertain，旧 schema 条目补宽限租约。

        dry_run=True 只报告不写盘（连补租约也不写），用于先看清要动谁的登记。
        """
        with file_lock(self.registry):
            now = _now()
            payload = self._load()
            entries = payload["entries"]
            if dry_run:
                would_cull, no_lease = [], []
                for key in sorted(entries):
                    entry = entries[key]
                    if not isinstance(entry, dict) or entry.get("status") not in CULLABLE_STATUSES:
                        continue
                    item = {"identity": key, "kernelId": entry.get("kernelId"), "status": entry.get("status"),
                            "owner": (entry.get("owner") or {}).get("taskId"),
                            "leaseExpiresAt": entry.get("leaseExpiresAt")}
                    expires = _parse_instant(entry.get("leaseExpiresAt"))
                    if expires is None:
                        no_lease.append(item)
                    elif expires < now:
                        item["expiredSecondsAgo"] = round((now - expires).total_seconds(), 3)
                        would_cull.append(item)
                return {"dryRun": True, "now": _stamp(now), "scanned": len(entries),
                        "wouldCull": would_cull, "wouldAdoptLegacyLease": no_lease,
                        "note": "dry-run 不写盘：无租约字段的旧条目按补宽限 TTL 处理，不当场回收"}
            changed, report = self._reap(payload, now)
            if changed:
                self._store(payload)
            return {"dryRun": False, "now": _stamp(now), "scanned": len(entries),
                    "schemaVersion": payload.get("schemaVersion"),
                    "culled": report["culled"], "adoptedLegacyLease": report["adopted"]}

    def check(self, server, kernel_id, **scope_kwargs):
        """纯校验：不写文件、不改状态。"""
        key = identity(server, kernel_id)
        scope = _scope(**scope_kwargs)
        entry = self.snapshot().get(key)
        require(entry is not None, f"内核 {kernel_id} 未登记")
        require(_same_owner(entry["owner"], scope), "本任务不持有该内核")
        return dict(entry)

    def inspect(self, key):
        return self.snapshot().get(key)


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--registry", default=None)
    subs = parser.add_subparsers(dest="command", required=True)
    no_kernel = {"list", "cull"}
    optional_kernel = {"inspect"}
    no_scope = {"inspect", "list", "cull"}
    ttl_commands = {"reserve", "attach", "begin", "renew"}
    for name in ("reserve", "attach", "begin", "renew", "finish", "mark-uncertain", "reconcile",
                 "release", "check", "inspect", "cull", "list"):
        sub = subs.add_parser(name)
        if name not in no_kernel:
            sub.add_argument("--server", required=(name not in optional_kernel))
            sub.add_argument("--kernel-id", required=(name not in optional_kernel))
        if name == "inspect":
            sub.add_argument("--identity", required=True)
        if name not in no_scope:
            sub.add_argument("--project-root", required=True)
            sub.add_argument("--stage", required=True)
            sub.add_argument("--revision", type=int, required=True)
            sub.add_argument("--task-id", required=True)
            sub.add_argument("--attempt-id", required=True)
        if name in {"finish", "reconcile"}:
            sub.add_argument("--proof", required=True, help="JSON 对象")
        if name == "finish":
            sub.add_argument("--execution-id", required=True)
        if name == "release":
            sub.add_argument("--evidence", default=None,
                             help="JSON 对象，须含 kernelAbsent/observedAt/source；--orphan-reclaim 时可省")
            sub.add_argument("--orphan-reclaim", action="store_true",
                             help="租约已过期的孤儿登记：免现场停止证据（只关闭登记，不停内核）")
        if name == "mark-uncertain":
            sub.add_argument("--reason", required=True)
        if name in ttl_commands:
            sub.add_argument("--ttl-seconds", type=float, default=None,
                             help="本次租约时长（秒）；默认取状态 TTL，env AUDIT_KERNEL_TTL_<STATUS> 可配")
        if name == "cull":
            sub.add_argument("--dry-run", action="store_true", help="只报将被回收的条目，不写盘")
    args = parser.parse_args(argv)
    store = LeaseStore(args.registry or DEFAULT_REGISTRY)
    scope = {}
    if args.command not in no_scope:
        scope = {"projectRoot": args.project_root, "stage": args.stage, "revision": args.revision,
                 "taskId": args.task_id, "attemptId": args.attempt_id}
    ttl = getattr(args, "ttl_seconds", None)
    try:
        if args.command == "reserve":
            outcome = store.reserve(args.server, args.kernel_id, ttl_seconds=ttl, **scope)
        elif args.command == "attach":
            outcome = store.attach(args.server, args.kernel_id, ttl_seconds=ttl, **scope)
        elif args.command == "begin":
            outcome = store.begin(args.server, args.kernel_id, ttl_seconds=ttl, **scope)
        elif args.command == "renew":
            outcome = store.renew(args.server, args.kernel_id, ttl_seconds=ttl, **scope)
        elif args.command == "finish":
            outcome = store.finish(args.server, args.kernel_id, args.execution_id,
                                   json.loads(args.proof), **scope)
        elif args.command == "mark-uncertain":
            outcome = store.mark_uncertain(args.server, args.kernel_id, args.reason, **scope)
        elif args.command == "reconcile":
            outcome = store.reconcile(args.server, args.kernel_id, json.loads(args.proof), **scope)
        elif args.command == "release":
            if args.evidence is None and not args.orphan_reclaim:
                raise ContractError("release 必须给 --evidence（含 kernelAbsent/observedAt/source）；"
                                    "只有租约过期的孤儿回收（--orphan-reclaim）才免现场证据")
            outcome = store.release(args.server, args.kernel_id,
                                    json.loads(args.evidence) if args.evidence else None,
                                    orphan_reclaim=args.orphan_reclaim, **scope)
        elif args.command == "check":
            outcome = store.check(args.server, args.kernel_id, **scope)
        elif args.command == "inspect":
            outcome = store.inspect(args.identity)
        elif args.command == "cull":
            outcome = store.cull(dry_run=args.dry_run)
        else:
            outcome = store.snapshot()
    except (ContractError, OSError, ValueError) as error:
        print(f"[kernel_lease] {args.command} 阻断：{error}", file=sys.stderr)
        return 1
    print(json.dumps(outcome, ensure_ascii=False, sort_keys=True, default=str))
    return 0


if __name__ == "__main__":
    sys.exit(main())
