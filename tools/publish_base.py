"""发布基础设施：一把跨进程锁、一套路径与指纹规则，供本轮四个工具共用。

四个工具（analysis_result / task_runner / audit_journal / kernel_lease）不得各写一套
互不兼容的锁与路径判断，所以这里放唯一实现：

- exclusive_lock：Windows 用字节范围锁，持锁进程退出后由操作系统释放；锁文件作为载体保留，
  不自动删除归属不明的残锁。
- inside_project：拒绝穿越、交替数据流、危险文件名，以及指向项目外的链接或 junction。
- loads_strict / positive_int：拒绝重复键、NaN/Infinity，拒绝把 bool 当版本号或数量。

文件内不写反斜杠字面量：Windows 分隔符统一用 chr(92) 常量，避免转义歧义。
"""

from __future__ import annotations

import contextlib
import errno
import hashlib
import json
import os
import re
import time
from pathlib import Path, PurePosixPath

if os.name == "nt":
    import msvcrt
else:
    import fcntl

DRIVE = re.compile("^[A-Za-z]:")
BACKSLASH = chr(92)
QUOTE = chr(34)
NUL = chr(0)
SEPARATORS = {"/", BACKSLASH, ""}
FORBIDDEN_NAME_CHARS = set("<>|" + QUOTE) | {chr(code) for code in range(0x20)}
DANGEROUS_STEMS = ({"con", "prn", "aux", "nul"}
                   | {f"com{i}" for i in range(1, 10)}
                   | {f"lpt{i}" for i in range(1, 10)})


class ContractError(ValueError):
    """契约不满足：调用方必须阻断，不能当成可重试的抖动。"""


class LockBusy(TimeoutError):
    """锁被他人持有。竞争方等待或明确 busy，不静默并发写。"""


def require(condition, message):
    if not condition:
        raise ContractError(message)
    return True


def sha256_file(path) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 16), b""):
            digest.update(block)
    return digest.hexdigest()


def sha256_bytes(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def _reject_duplicate_keys(pairs):
    seen = set()
    for key, _ in pairs:
        require(key not in seen, f"duplicate JSON key: {key}")
        seen.add(key)
    return dict(pairs)


def loads_strict(text: str):
    """JSON 严格读取：拒绝重复键与 NaN/Infinity。"""
    return json.loads(text, object_pairs_hook=_reject_duplicate_keys,
                      parse_constant=lambda value: require(False, f"non-finite JSON constant: {value}"))


def load_json_file(path):
    return loads_strict(Path(path).read_text(encoding="utf-8"))


def positive_int(value, label):
    require(isinstance(value, int) and not isinstance(value, bool), f"{label} 必须为整数，收到 {value!r}")
    require(value > 0, f"{label} 必须为正整数，收到 {value!r}")
    return value


def non_empty_str(value, label):
    require(isinstance(value, str) and bool(value.strip()), f"{label} 必须为非空字符串")
    return value.strip()


def _check_dangerous(name: str, label: str):
    require(bool(name), f"{label} 含空路径段")
    require(not name.endswith((" ", ".")), f"{label} 文件名以空格或点结尾：{name}")
    require(DANGEROUS_STEMS.isdisjoint({PurePosixPath(name).stem.lower()}), f"{label} 使用保留设备名：{name}")
    require(not FORBIDDEN_NAME_CHARS.intersection(name), f"{label} 含非法字符：{name}")


def inside_project(root, candidate, label="path"):
    """把项目内相对/绝对路径规范化，并拒绝一切逃逸形式。"""
    root = Path(root)
    raw = str(candidate)
    require(bool(raw.strip()), f"{label} 为空")
    require(NUL not in raw, f"{label} 含空字节")
    normalized = raw.replace(BACKSLASH, "/")
    require(".." not in PurePosixPath(normalized).parts, f"{label} 含上级目录穿越：{raw}")
    rest = normalized[2:] if DRIVE.match(normalized) else normalized
    require(":" not in rest, f"{label} 含交替数据流或冒号：{raw}")
    for part in PurePosixPath(normalized).parts:
        if part not in SEPARATORS:
            _check_dangerous(part, label)
    absolute = bool(DRIVE.match(normalized)) or normalized.startswith("/")
    target = Path(normalized) if absolute else root / normalized
    root_real = os.path.realpath(str(root))
    real = os.path.realpath(str(target))
    if real != root_real and real.startswith(root_real + os.sep):
        return Path(real)
    raise ContractError(f"{label} 不在项目根内（含链接或 junction 逃逸）：{raw} -> {real}")


@contextlib.contextmanager
def exclusive_lock(path, timeout: float = 10.0, retry: float = 0.05):
    """跨进程互斥。锁文件保留为载体；持锁进程退出即由系统释放。"""
    lock_path = Path(path)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    handle = os.open(str(lock_path), os.O_RDWR | os.O_CREAT, 0o600)
    acquired = False
    busy = (errno.EACCES, errno.EAGAIN, errno.EDEADLK)
    try:
        deadline = time.monotonic() + timeout
        while True:
            try:
                os.lseek(handle, 0, os.SEEK_SET)
                if os.name == "nt":
                    msvcrt.locking(handle, msvcrt.LK_NBLCK, 1)
                else:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except OSError as error:
                if getattr(error, "errno", None) not in busy:
                    raise
                if time.monotonic() >= deadline:
                    raise LockBusy(f"锁被占用：{lock_path}") from error
                time.sleep(retry)
        yield str(lock_path)
    finally:
        if acquired:
            try:
                os.lseek(handle, 0, os.SEEK_SET)
                if os.name == "nt":
                    msvcrt.locking(handle, msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(handle, fcntl.LOCK_UN)
            except OSError:
                pass
        os.close(handle)


def write_json_atomic(path, payload):
    """内容原子落盘。注意：原子写不等于并发互斥，跨进程互斥必须另外持锁。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, indent=1, sort_keys=True, allow_nan=False) + chr(10)
    temp = path.with_name(path.name + ".tmp")
    with temp.open("w", encoding="utf-8", newline="\n") as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)
    return path


def append_jsonl(path, records):
    """整批追加，一次打开。调用方负责持锁。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    body = "".join(json.dumps(record, ensure_ascii=False, sort_keys=True, allow_nan=False) + chr(10)
                   for record in records)
    with path.open("a", encoding="utf-8", newline="\n") as stream:
        stream.write(body)
        stream.flush()
        os.fsync(stream.fileno())
    return len(body.encode("utf-8"))
