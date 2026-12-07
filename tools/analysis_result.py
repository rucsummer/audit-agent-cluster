"""R1 冻结任务、结果校验与已发布回执。

三个公开函数构成本轮交付契约：

- validate_job(project_root, job_path)：执行前验证任务、源文件与全部**已发布**依赖。
- validate_result(project_root, result_path)：验证实际产物、行数范围、来源与覆盖声明。
- publish_result(project_root, result_path)：在 attempt 发布锁内验收并返回回执。

依赖"文件存在"不等于"已发布"：下游只接受带 published.json 回执且哈希匹配的上游结果。
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from publish_base import (  # noqa: E402
    ContractError, LockBusy, exclusive_lock, inside_project, load_json_file, loads_strict,
    non_empty_str, positive_int, require, sha256_file, write_json_atomic,
)

SCHEMA_VERSION = 1
REQUIRED_JOB_FIELDS = ("schemaVersion", "projectRoot", "stage", "revision", "taskId", "attemptId",
                       "agent", "mode", "jobDir", "sources", "dependencies", "basis", "method",
                       "expectedArtifacts")
REQUIRED_RESULT_FIELDS = ("schemaVersion", "jobRef", "jobSha256", "status", "coverage", "artifacts",
                          "journalDraftPath", "issueDraftPath", "limitation", "nextAction")
MODES = {"script", "jupyter", "none"}
NATURES = {"source", "derived"}
RESULT_STATUSES = {"completed", "partial", "failed"}
EXECUTOR_ONLY_STATUSES = {"running", "unknown"}
COVERAGE_CLAIMS = {"full", "top_n", "sample", "none"}
ARTIFACT_KINDS = {"detail_table", "reading_view", "notebook", "script_log", "document", "other"}
BASIS_FIELDS = ("对象", "期间", "粒度", "币种单位", "口径")
METHOD_FIELDS = ("方法", "工具版本", "参数", "依据")
RECEIPT_NAME = "published.json"
PUBLISH_LOCK = "publish.lock"
TABLE_SUFFIXES = {".csv", ".tsv", ".xlsx", ".xlsm"}


def _field(value, label):
    require(isinstance(value, dict), f"{label} 必须为对象")
    return value


def _attempt_dir(root: Path, job):
    stage = non_empty_str(job["stage"], "stage")
    revision = positive_int(job["revision"], "revision")
    task = non_empty_str(job["taskId"], "taskId")
    attempt = non_empty_str(job["attemptId"], "attemptId")
    expected = root / "analysis" / "jobs" / f"{stage}-r{revision}" / task / attempt
    actual = inside_project(root, job["jobDir"], "jobDir")
    require(actual == expected,
            f"jobDir 必须按 <阶段>-r<修订>/<任务>/<尝试> 隔离，收到 {actual} 期望 {expected}")
    return expected


def validate_job(project_root, job_path):
    """执行前验证：任务字段、源文件指纹、已发布依赖、口径与预期产物。"""
    root = Path(os.path.realpath(str(project_root)))
    path = inside_project(root, job_path, "jobPath")
    job = load_json_file(path)
    _field(job, "job.json")
    missing = [name for name in REQUIRED_JOB_FIELDS if name not in job]
    require(not missing, f"job.json 缺字段：{missing}")
    require(job["schemaVersion"] == SCHEMA_VERSION, f"不支持的 job schemaVersion：{job['schemaVersion']}")
    require(os.path.realpath(str(job["projectRoot"])) == str(root),
            f"job.projectRoot 与 --project-root 不一致：{job['projectRoot']}")
    for name in ("agent",):
        non_empty_str(job[name], name)
    require(job["mode"] in MODES,
            f"mode 只能是 {sorted(MODES)} 之一，收到 {job['mode']!r}；配置不可用不得自动改 mode")
    attempt = _attempt_dir(root, job)

    require(isinstance(job["sources"], list), "sources 必须为数组")
    for entry in job["sources"]:
        _field(entry, "source")
        target = inside_project(root, entry["path"], "source.path")
        require(entry.get("nature") in NATURES, f"source.nature 只能是 {sorted(NATURES)}：{entry.get('nature')}")
        require(target.is_file(), f"源文件不存在：{target}")
        declared = non_empty_str(entry.get("sha256", ""), "source.sha256").lower()
        actual = sha256_file(target)
        require(declared == actual, f"源文件 sha256 与执行前不一致：{target} 声明 {declared} 实际 {actual}")

    require(isinstance(job["dependencies"], list), "dependencies 必须为数组")
    for entry in job["dependencies"]:
        _field(entry, "dependency")
        target = inside_project(root, entry["result"], "dependency.result")
        declared = non_empty_str(entry.get("sha256", ""), "dependency.sha256").lower()
        require(target.is_file(), f"上游结果文件不存在：{target}")
        receipt_path = target.parent / RECEIPT_NAME
        require(receipt_path.is_file(), f"上游结果没有 published.json 发布回执，不算已发布：{target}")
        receipt = load_json_file(receipt_path)
        require(str(receipt.get("resultSha256", "")).lower() == declared,
                f"依赖声明的 sha256 与发布回执不一致：{target}")
        require(declared == sha256_file(target),
                f"上游结果在发布后被改动：{target} 回执 {declared} 实际 {sha256_file(target)}")
        for artifact in receipt.get("artifacts") or []:
            produced = inside_project(root, artifact.get("path"), "dependency.artifact.path")
            require(produced.is_file(), f"上游产物文件已不存在：{produced}")
            require(str(artifact.get("sha256", "")).lower() == sha256_file(produced),
                    f"上游产物在发布后被改动：{produced} 回执 {artifact.get('sha256')} "
                    f"实际 {sha256_file(produced)}")
        upstream = load_json_file(target)
        # E2 G5 修复：上游回执归属核验——整套 result+published 搬运到新目录后哈希可以自洽，
        # 但 jobRef/jobSha256 必须属于结果所在目录，否则只是别处的拷贝（与 validate_result 同款检查）。
        up_ref = non_empty_str(upstream.get("jobRef", ""), "dependency.result.jobRef")
        up_job = inside_project(root, up_ref, "dependency.result.jobRef")
        require(up_job.parent == target.parent and up_job.is_file(),
                f"上游结果回执不属于本目录：jobRef={up_ref!r} 应指向与结果同目录的 job.json（{target.parent}）")
        require(non_empty_str(upstream.get("jobSha256", ""), "dependency.result.jobSha256").lower() == sha256_file(up_job),
                f"上游结果 jobSha256 与本目录 job.json 不符：回执是别处搬运的拷贝")
        require(str(receipt.get("jobRef", "")) == str(up_ref),
                f"发布回执 jobRef 与结果不一致：{receipt.get('jobRef')!r} vs {up_ref!r}")
        accepted = entry.get("acceptStatus") or ["completed"]
        require(isinstance(accepted, list) and upstream.get("status") in accepted,
                f"上游结果状态 {upstream.get('status')!r} 不在接受范围 {accepted}：{target}")

    basis = _field(job["basis"], "basis")
    for name in BASIS_FIELDS:
        non_empty_str(basis.get(name, ""), f"basis.{name}")
    method = _field(job["method"], "method")
    for name in ("方法", "工具版本", "依据"):
        non_empty_str(method.get(name, ""), f"method.{name}")
    require(isinstance(method.get("参数"), dict), "method.参数 必须为对象")

    expected = job["expectedArtifacts"]
    require(isinstance(expected, list) and bool(expected), "expectedArtifacts 必须为非空数组，执行前就得列明产物")
    for entry in expected:
        _field(entry, "expectedArtifact")
        target = inside_project(attempt, entry["path"], "expectedArtifact.path")
        require(str(target).startswith(str(attempt) + os.sep),
                f"预期产物必须落在本 attempt 目录内：{entry['path']}")
        non_empty_str(entry.get("kind", ""), "expectedArtifact.kind")
        non_empty_str(entry.get("validation", ""), "expectedArtifact.validation")
    return job


def _count_table_rows(path: Path, table):
    sheet = table.get("sheet")
    header = positive_int(table.get("headerRow"), "table.headerRow")
    first = positive_int(table.get("dataFirstRow"), "table.dataFirstRow")
    last = table.get("dataLastRow")
    require(first > header, f"dataFirstRow({first}) 必须晚于表头行 {header}")
    if last is not None:
        last = positive_int(last, "table.dataLastRow")
        require(last >= first, f"dataLastRow({last}) 不得早于 dataFirstRow({first})")
    require(path.suffix.lower() in TABLE_SUFFIXES, f"不支持按行校验的产物类型：{path.suffix}")
    if path.suffix.lower() in {".csv", ".tsv"}:
        lines = [line for line in path.read_text(encoding="utf-8-sig").splitlines() if line.strip()]
        rows = lines[first - 1:last] if last is not None else lines[first - 1:]
        return len(rows)
    from openpyxl import load_workbook
    book = load_workbook(filename=str(path), read_only=True, data_only=True)
    try:
        if sheet is None:
            raise ContractError(f"表格行数校验必须显式指定 sheet：{path.name}")
        require(sheet in book.sheetnames, f"sheet 不存在：{sheet}，实际 {book.sheetnames}")
        page = book[sheet]
        count = 0
        stop = last if last is not None else page.max_row
        for row in page.iter_rows(min_row=first, max_row=stop, values_only=True):
            if any(value is not None and str(value).strip() != "" for value in row):
                count += 1
        return count
    finally:
        book.close()


def validate_result(project_root, result_path):
    """执行后验证：产物真实存在、指纹对得上、行数与覆盖声明不夸大。"""
    root = Path(os.path.realpath(str(project_root)))
    path = inside_project(root, result_path, "resultPath")
    result = load_json_file(path)
    _field(result, "result.json")
    missing = [name for name in REQUIRED_RESULT_FIELDS if name not in result]
    require(not missing, f"result.json 缺字段：{missing}")
    require(result["schemaVersion"] == SCHEMA_VERSION, f"不支持的 result schemaVersion：{result['schemaVersion']}")
    status = result["status"]
    require(status not in EXECUTOR_ONLY_STATUSES,
            f"status={status!r} 是执行器状态，只能记在 state，不得写入结果清单冒充完成")
    require(status in RESULT_STATUSES, f"status 只能是 {sorted(RESULT_STATUSES)}，收到 {status!r}")

    job_path = inside_project(root, result["jobRef"], "jobRef")
    require(job_path.parent == path.parent,
            f"jobRef 必须是项目根相对路径且与 result.json 同目录，收到 {result['jobRef']}")
    require(non_empty_str(result["jobSha256"], "jobSha256").lower() == sha256_file(job_path),
            "job.json 在结果登记后发生变化，本结果作废，须新 attempt 重跑")
    job = validate_job(root, job_path)
    attempt = Path(os.path.realpath(str(job["jobDir"])))

    coverage = _field(result["coverage"], "coverage")
    claim = coverage.get("claim")
    require(claim in COVERAGE_CLAIMS, f"coverage.claim 只能是 {sorted(COVERAGE_CLAIMS)}，收到 {claim!r}")
    non_empty_str(coverage.get("unit", ""), "coverage.unit")

    source_paths = {os.path.realpath(str(inside_project(root, entry["path"], "source.path")))
                    for entry in job["sources"]}
    dependency_paths = {os.path.realpath(str(inside_project(root, entry["result"], "dependency.result")))
                        for entry in job["dependencies"]}

    artifacts = result["artifacts"]
    require(isinstance(artifacts, list), "artifacts 必须为数组")
    produced = {}
    for entry in artifacts:
        _field(entry, "artifact")
        target = inside_project(root, entry["path"], "artifact.path")
        require(str(target).startswith(str(attempt) + os.sep),
                f"产物必须位于本 attempt 目录内，不得指向别处：{entry['path']}")
        require(os.path.realpath(str(target)) not in source_paths | dependency_paths,
                f"原始资料或上游结果不得冒充本任务产物：{entry['path']}")
        require(target.is_file(), f"登记的产物文件不存在：{target}")
        kind = entry.get("kind")
        require(kind in ARTIFACT_KINDS, f"artifact.kind 只能是 {sorted(ARTIFACT_KINDS)}，收到 {kind!r}")
        declared = non_empty_str(entry.get("sha256", ""), "artifact.sha256").lower()
        actual = sha256_file(target)
        require(declared == actual, f"产物 sha256 不一致：{target} 声明 {declared} 实际 {actual}")
        if "table" in entry:
            table = _field(entry["table"], "artifact.table")
            declared_rows = positive_int(table.get("rowCount"), "artifact.table.rowCount")
            counted = _count_table_rows(target, table)
            require(declared_rows == counted,
                    f"表格行数与声明范围不符：{target.name} 声明 {declared_rows} 实际 {counted}")
        produced[str(target)] = entry

    if status == "completed":
        for entry in job["expectedArtifacts"]:
            target = inside_project(attempt, entry["path"], "expectedArtifact.path")
            require(str(target) in produced, f"预期产物未生成：{entry['path']}")
    elif status == "partial":
        non_empty_str(result["limitation"], "partial 必须说明 limitation")
        non_empty_str(result["nextAction"], "partial 必须说明 nextAction")
    else:
        non_empty_str(result["limitation"], "failed 必须说明 limitation")

    kinds = {entry.get("kind") for entry in artifacts}
    require(not (claim == "full" and "reading_view" in kinds),
            "coverage.claim=full 时不得用 reading_view（Top N 阅读视图）充当完整明细")
    if claim == "full":
        require(bool(kinds & {"detail_table", "notebook", "document"}), "声称全量却没有可核对的明细产物")

    for name in ("journalDraftPath", "issueDraftPath"):
        target = inside_project(root, result[name], name)
        require(str(target).startswith(str(attempt) + os.sep), f"{name} 必须落在本 attempt 目录内")
        require(target.is_file(), f"{name} 指向的文件不存在：{target}")
    for name in ("limitation", "nextAction"):
        require(isinstance(result[name], str), f"{name} 必须为字符串，无内容写空串而不是省略")
    return result


def publish_result(project_root, result_path):
    """在 attempt 发布锁内验收并发布回执。同一请求幂等，不同内容拒绝覆盖。"""
    root = Path(os.path.realpath(str(project_root)))
    path = inside_project(root, result_path, "resultPath")
    with exclusive_lock(Path(path).parent / PUBLISH_LOCK):
        result = validate_result(root, path)
        receipt_path = Path(path).parent / RECEIPT_NAME
        digest = sha256_file(path)
        if receipt_path.is_file():
            existing = load_json_file(receipt_path)
            require(str(existing.get("resultSha256", "")).lower() == digest,
                    f"本 attempt 已发布不同内容的结果，重试须开新 attempt：回执 {existing.get('resultSha256')} "
                    f"当前 {digest}")
            return existing
        receipt = {
            "schemaVersion": SCHEMA_VERSION,
            "jobRef": result["jobRef"],
            "jobSha256": result["jobSha256"],
            "resultSha256": digest,
            "status": result["status"],
            "artifacts": [{"path": entry["path"], "sha256": entry["sha256"]} for entry in result["artifacts"]],
            "publishedAt": _dt.datetime.now().astimezone().isoformat(timespec="seconds"),
        }
        write_json_atomic(receipt_path, receipt)
        return receipt


def main(argv=None):
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="command", required=True)
    validate_job_cli = subs.add_parser("validate-job")
    validate_job_cli.add_argument("--project-root", required=True)
    validate_job_cli.add_argument("--job", required=True)
    validate_result_cli = subs.add_parser("validate-result")
    validate_result_cli.add_argument("--project-root", required=True)
    validate_result_cli.add_argument("--result", required=True)
    publish_cli = subs.add_parser("publish")
    publish_cli.add_argument("--project-root", required=True)
    publish_cli.add_argument("--result", required=True)
    args = parser.parse_args(argv)
    root = Path(args.project_root)
    try:
        if args.command == "validate-job":
            payload = validate_job(root, args.job)
        elif args.command == "validate-result":
            payload = validate_result(root, args.result)
        else:
            payload = publish_result(root, args.result)
    except (ContractError, LockBusy, OSError) as error:
        print(f"[analysis_result] {args.command} 拒绝：{error}", file=sys.stderr)
        return 1
    print(json.dumps(payload, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
