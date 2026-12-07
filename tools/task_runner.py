"""R1 固定脚本执行器：先验依赖，再执行，执行成功与交付成功分开记录。

- 只接受 mode=script 的任务；配置不可用绝不自动改 mode。
- shell=False，参数不解释元字符；stdout/stderr 直接落日志文件，不积存在内存。
- 启动前在 attempt 执行锁内持久化 running 状态与请求指纹；同请求再调用只读回执，不再执行。
- 超时或宿主中断后状态记 unknown，禁止自动重放有副作用脚本。
- 每完成一个阶段原子落盘一条事件到 _events.jsonl（write→tmp→fsync→rename，事件含阶段名/
  时间/输入 sha/输出 sha）；宿主死于阶段间时，同请求再调用从最后 executed checkpoint 续跑，
  只补纯读校验与收尾，不重放脚本。无 events 文件的旧 attempt 目录按旧行为拒跑。
- 超时/中断杀 lane 自下而上：先 taskkill /T 杀整棵子进程树再补直接子进程（孤儿进程不留），
  清理后必落 abort 事件（死因、未完成阶段、pid）。
- 失败也留下非成功回执，CLI 返回非 0。
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from publish_base import (  # noqa: E402
    ContractError, exclusive_lock, inside_project, load_json_file, loads_strict, require,
    sha256_bytes, sha256_file, write_json_atomic,
)
from analysis_result import validate_job  # noqa: E402

STATE_NAME = "state.json"
EXECUTE_LOCK = "execute.lock"
EVENTS_NAME = "_events.jsonl"
SCHEMA_VERSION = 1
STAGE_ORDER = ("validated", "spawned", "executed", "verified", "finalized")


def _now():
    return _dt.datetime.now().astimezone().isoformat(timespec="seconds")


def read_events(attempt):
    """只返回完整提交的事件序列：半截行（崩溃残留）与其后内容一律不算事件。

    事件文件整体重写 + tmp/fsync/rename 落盘，正常不会截断；这里的截断容忍是
    防"写到一半被杀"的兜底。`.tmp` 残留不是事件，无文件返回空序列（旧 attempt 兼容）。
    """
    path = Path(attempt) / EVENTS_NAME
    events = []
    if not path.is_file():
        return events
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            event = loads_strict(line)
        except ValueError:
            break
        if not isinstance(event, dict) or not isinstance(event.get("stage"), str) \
                or not isinstance(event.get("seq"), int) or isinstance(event.get("seq"), bool):
            break
        events.append(event)
    return events


def append_event(attempt, stage, input_sha, output_sha, **extra):
    """追加一条阶段事件：整文件重写 + tmp→fsync→rename 原子落盘。调用方须持 execute 锁。"""
    events = read_events(attempt)
    event = {"seq": len(events) + 1, "stage": stage, "at": _now(),
             "inputSha256": str(input_sha), "outputSha256": str(output_sha)}
    event.update(extra)
    events.append(event)
    path = Path(attempt) / EVENTS_NAME
    text = "".join(json.dumps(item, ensure_ascii=False, sort_keys=True, allow_nan=False) + chr(10)
                   for item in events)
    temp = path.with_name(path.name + ".tmp")
    with temp.open("w", encoding="utf-8", newline="\n") as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)
    return event


def _resume_checkpoint(attempt, fingerprint):
    """最后一个本请求的 executed 事件且其后无 finalized/abort，才可从该 checkpoint 续跑。

    续跑只重做纯读的执行后复核与收尾，不重放有副作用脚本；
    无 events 文件的旧 attempt 一律返回 None（旧行为：拒跑交人工）。
    """
    checkpoint = None
    for event in read_events(attempt):
        if event.get("requestFingerprint") != fingerprint:
            continue
        stage = event.get("stage")
        if stage == "executed" and isinstance(event.get("exitCode"), int) \
                and not isinstance(event.get("exitCode"), bool):
            checkpoint = event
        elif stage in ("finalized", "abort"):
            checkpoint = None
    return checkpoint


def _kill_tree_bottom_up(proc):
    """自下而上清理：先 taskkill /T 杀整棵子进程树，再补直接子进程（与 pi_driver 同款纪律）。

    proc.kill() 只杀直接子进程，孙进程存活会继续产生副作用；taskkill 按 PID 只动
    本任务启动的那棵树，不按名称批量杀。
    """
    if os.name == "nt":
        try:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                           capture_output=True, timeout=30, shell=False)
        except (OSError, subprocess.TimeoutExpired):
            pass  # taskkill 不可用时退回单杀，总比不杀强
    proc.kill()


def _verify_and_finalize(root, job_path, job, attempt, state_path, state, script, script_sha,
                         code, fingerprint):
    """执行后复核与收尾（纯读，可安全续跑）：源复核、依赖复核、预期产物核对、终态落盘。"""
    problems = []
    if sha256_file(script) != script_sha:
        problems.append("脚本在执行期间被改动")
    try:
        validate_job(root, job_path)
    except ContractError as error:
        problems.append(f"执行后依赖复核失败：{error}")
    missing = []
    for entry in job["expectedArtifacts"]:
        target = inside_project(attempt, entry["path"], "expectedArtifact.path")
        if not target.is_file() or target.stat().st_size == 0:
            missing.append(entry["path"])
    if missing:
        problems.append("预期产物缺失或为空：" + "、".join(missing))
    append_event(attempt, "verified", sha256_file(state_path),
                 sha256_bytes(json.dumps(problems, ensure_ascii=False, sort_keys=True).encode("utf-8")),
                 requestFingerprint=fingerprint, problems=problems)

    if problems:
        state.update({"status": "exited", "execution": "failed",
                      "limitation": "；".join(problems)})
    else:
        state.update({"status": "exited",
                      "execution": "succeeded" if code == 0 else "failed",
                      "limitation": "" if code == 0 else f"脚本退出码 {code}"})
    write_json_atomic(state_path, state)
    append_event(attempt, "finalized", sha256_bytes(fingerprint.encode("utf-8")),
                 sha256_file(state_path), requestFingerprint=fingerprint,
                 execution=state["execution"])
    return state


def request_fingerprint(job_sha, script, script_sha, arguments, interpreter, timeout):
    payload = {"jobSha256": job_sha, "script": str(script), "scriptSha256": script_sha,
               "arguments": [str(a) for a in arguments], "interpreter": str(interpreter),
               "timeout": float(timeout)}
    return sha256_bytes(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8"))


def execution_state(project_root, job_path):
    """纯读取执行状态：不创建目录、不改状态、不启动进程。"""
    root = Path(os.path.realpath(str(project_root)))
    job = load_json_file(job_path)
    attempt = inside_project(root, job["jobDir"], "jobDir")
    state = attempt / STATE_NAME
    return load_json_file(state) if state.is_file() else None


def run_script(project_root, job_path, script_ref, arguments=(), timeout=600, interpreter=None):
    root = Path(os.path.realpath(str(project_root)))
    # 依赖是否已发布、源指纹是否还成立，全部在启动前判掉
    job = validate_job(root, job_path)
    require(job["mode"] == "script",
            f"mode={job['mode']!r} 的任务不由固定脚本执行器运行；配置不可用不得自动改成 script")
    attempt = Path(os.path.realpath(job["jobDir"]))
    script = inside_project(root, script_ref, "script")
    require(script.is_file(), f"脚本不存在：{script}")
    args = [str(item) for item in (arguments or ())]
    interp = str(interpreter or sys.executable)
    require(Path(interp).is_file(), f"解释器不存在：{interp}")
    script_sha = sha256_file(script)
    job_sha = sha256_file(job_path)
    fingerprint = request_fingerprint(job_sha, script, script_sha, args, interp, timeout)

    attempt.mkdir(parents=True, exist_ok=True)
    with exclusive_lock(attempt / EXECUTE_LOCK):
        state_path = attempt / STATE_NAME
        if state_path.is_file():
            existing = load_json_file(state_path)
            if existing.get("requestFingerprint") == fingerprint and existing.get("status") == "exited":
                return dict(existing, reused=True)
            if existing.get("requestFingerprint") == fingerprint and existing.get("status") == "running":
                checkpoint = _resume_checkpoint(attempt, fingerprint)
                if checkpoint is not None:
                    # 宿主死于 executed 与 finalized 之间：脚本已退出且退出码已落事件，
                    # 只续跑纯读的执行后复核与收尾，不重放有副作用脚本
                    state = dict(existing)
                    state["exitCode"] = checkpoint["exitCode"]
                    state["finishedAt"] = checkpoint.get("at") or _now()
                    state["resumedFromCheckpoint"] = "executed"
                    return _verify_and_finalize(root, job_path, job, attempt, state_path, state,
                                                Path(state["scriptPath"]), state["scriptSha256"],
                                                checkpoint["exitCode"], fingerprint)
            raise ContractError(
                f"本 attempt 已存在执行记录 status={existing.get('status')}，"
                f"请求指纹 {str(existing.get('requestFingerprint'))[:12]}；"
                "不自动重放有副作用脚本，请人工核对结果后开新 attempt")

        stdout_path = attempt / "stdout.log"
        stderr_path = attempt / "stderr.log"
        state = {"schemaVersion": SCHEMA_VERSION, "requestFingerprint": fingerprint,
                 "status": "running", "execution": "running", "jobRef": str(Path(job_path).name),
                 "jobSha256": job_sha, "scriptPath": str(script), "scriptSha256": script_sha,
                 "interpreter": interp, "arguments": args, "timeout": float(timeout),
                 "cwd": str(attempt), "stdoutPath": str(stdout_path), "stderrPath": str(stderr_path),
                 "startedAt": _now(), "finishedAt": None, "exitCode": None, "limitation": ""}
        write_json_atomic(state_path, state)
        append_event(attempt, "validated", sha256_bytes((job_sha + script_sha).encode("utf-8")),
                     sha256_bytes(fingerprint.encode("utf-8")), requestFingerprint=fingerprint)

        code = None
        status = "exited"
        abort_cause = None
        interrupted = False
        with stdout_path.open("ab") as out, stderr_path.open("ab") as err:
            proc = subprocess.Popen([interp, str(script), *args], stdin=subprocess.DEVNULL,
                                    stdout=out, stderr=err, cwd=str(attempt), shell=False)
            state["pid"] = proc.pid
            write_json_atomic(state_path, state)
            append_event(attempt, "spawned", sha256_bytes(fingerprint.encode("utf-8")),
                         sha256_file(state_path), requestFingerprint=fingerprint, pid=proc.pid)
            try:
                code = proc.wait(timeout=float(timeout))
            except subprocess.TimeoutExpired:
                _kill_tree_bottom_up(proc)
                status, abort_cause = "unknown", "timeout"
                state["limitation"] = f"执行超过 {timeout} 秒，已自下而上终止本任务启动的进程树，副作用范围未知"
                try:
                    code = proc.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    state["limitation"] += "；终止后仍未能回收子进程，须人工处理，不自动重跑"
            except OSError as error:
                _kill_tree_bottom_up(proc)
                status, abort_cause = "unknown", "wait-error"
                state["limitation"] = f"等待子进程时出错：{error}；已尝试终止进程树防孤儿"
            except KeyboardInterrupt:
                _kill_tree_bottom_up(proc)
                status, abort_cause = "unknown", "host-interrupt"
                interrupted = True
                state["limitation"] = "宿主被键盘中断，已自下而上终止本任务启动的进程树，副作用范围未知"
                try:
                    code = proc.wait(timeout=30)
                except (subprocess.TimeoutExpired, OSError):
                    pass

        state["exitCode"] = code
        state["finishedAt"] = _now()

        if status == "unknown":
            state.update({"status": "unknown", "execution": "unknown",
                          "limitation": state["limitation"] or "执行结果不确定"})
            write_json_atomic(state_path, state)
            done = {event.get("stage") for event in read_events(attempt)}
            append_event(attempt, "abort", sha256_bytes(fingerprint.encode("utf-8")),
                         sha256_file(state_path), requestFingerprint=fingerprint,
                         cause=abort_cause, detail=state["limitation"], pid=state.get("pid"),
                         unfinishedStages=[name for name in ("executed", "verified", "finalized")
                                           if name not in done])
            if interrupted:
                raise KeyboardInterrupt
            return state

        append_event(attempt, "executed", sha256_file(state_path),
                     sha256_bytes((sha256_file(stdout_path) + sha256_file(stderr_path)
                                   + str(code)).encode("utf-8")),
                     requestFingerprint=fingerprint, exitCode=code)
        return _verify_and_finalize(root, job_path, job, attempt, state_path, state,
                                    script, script_sha, code, fingerprint)


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    run = subs.add_parser("run")
    run.add_argument("--project-root", required=True)
    run.add_argument("--job", required=True)
    run.add_argument("--script", required=True)
    run.add_argument("--argument", action="append", default=[])
    run.add_argument("--timeout", type=float, default=600)
    run.add_argument("--interpreter", default=None)
    status = subs.add_parser("status")
    status.add_argument("--project-root", required=True)
    status.add_argument("--job", required=True)
    args = parser.parse_args(argv)

    try:
        if args.command == "run":
            state = run_script(args.project_root, args.job, args.script, args.argument,
                               args.timeout, args.interpreter)
        else:
            state = execution_state(args.project_root, args.job)
            print(json.dumps(state, ensure_ascii=False, sort_keys=True) if state else "null")
            return 0
    except (ContractError, OSError) as error:
        print(f"[task_runner] {args.command} 阻断：{error}", file=sys.stderr)
        return 1
    print(json.dumps(state, ensure_ascii=False, sort_keys=True))
    return 0 if state.get("execution") == "succeeded" else 1


if __name__ == "__main__":
    sys.exit(main())
