"""审计方法库 schema 校验（method_lint）——方法层入库与派发的机器门禁。

依据：docs/sop/集群改进方案_v2r2_方法驱动与事实层.md §2（D7 方法库驱动发现）。

    背景：blind5 实测发现能力天花板是方法面窄——机器可跑面 = 事项库锚点 ∩ 数据可得，
    没有"审计方法"这个规格层，plan-writer 只能从事项库锚点反推程序，覆盖不到
    结构分析/比率分析/预算差异/穿行测试/非常规交易筛查这些"没有数据锚点但应该跑"的方法。
    方法库把 方法 → 数据需求 → 执行体 → 输出形态 显式化后，plan-writer 可反推
    "这方法要什么数据 → 数据有没有 → 没有就进资料补提清单"，方法面不再被数据可得性静默截断。

    本工具只校验**库自身规范性**，不执行任何审计方法。三类指标：
      ① 库规范率 = 通过七必填字段+id+数据需求+output_granularity 校验的方法 ÷ 入库方法（必须 100%）
      ② 可执行率 = 执行体显式标记（程序/agent/awaiting_human/待开发 四者之一）÷ 入库方法（必须 100%，禁空白入库）
      ③ 程序清单覆盖 = G1 批准 programs.json 每条能机对回方法库条目 ÷ 总条数（--programs 时校验，必须 100%）
      ④ 发现可归因 = issues.json 带合法 method_id 的问题 ÷ 总问题（--issues 时校验）

    另查：id 唯一性与格式、分类合法性、标签 ⊆ MATERIAL_TYPES 18 类（单一事实源，
    从 tools/identify_materials.py import，禁在本文件复制一份）、执行体四形态互斥、
    工具路径存在性、SITE 类必须全 awaiting_human、每个分类至少一条方法（防空转分类）、
    output_granularity 一等字段（M9：缺省/非法值必报；aggregate|entity，P1-8② 粒度层——
    entity 档=必备产出含点名明细，是 coverage_check 粒度闸的前提）。

用法（在仓库根执行，禁不带目标裸跑）：
    python tools/method_lint.py industry/_methods.yaml
    python tools/method_lint.py industry/_methods.yaml --index [--class ANA] [--form todo]
        ↑ agent 选方法**只准用这个**：每方法一行的精简索引（预算 ≤ 全量 YAML 的 25%，
          由 tests/test_method_lint_negative.py 机器钉住，L1#4 上下文预算）。要某条完整规格再单读 YAML 那一条。
    python tools/method_lint.py industry/_methods.yaml --industry industry/商业物业.yaml
    python tools/method_lint.py industry/_methods.yaml --programs <项目>/analysis/programs.json
    python tools/method_lint.py industry/_methods.yaml --issues <项目>/analysis/issues.json
    python tools/method_lint.py industry/_methods.yaml --json <out.json>

退出码：0=全部通过；1=有 fail（逐条打 method_id + 检查号 + 原因）；2=用法/文件错误。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

import yaml

# GBK 控制台打不出 ✗/⚠ 与中文。必须模块级重配：本工具恰好 import 了 identify_materials，
# 后者在模块级顺手改了 stdout，才没在被测试 import 时崩——那是隐式依赖，一旦不再 import
# 就回归 UnicodeEncodeError。写法对齐 tools/human_readable_check.py。
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")
ROOT = Path(__file__).resolve().parent.parent

# 单一事实源：18 类资料标签来自 identify_materials.py，禁在本文件复制
sys.path.insert(0, str(ROOT / "tools"))
from identify_materials import MATERIAL_TYPES  # noqa: E402

VALID_TAGS = {name for name, _ in MATERIAL_TYPES}

# 七必填字段（v2r2 §2.1 的六字段 + 适用条件——适用性是"方法驱动"能反推资料缺口的前提）
REQUIRED_FIELDS = ("id", "名称", "审计目的", "数据需求", "执行体", "输出形态", "适用条件")
ID_RE = re.compile(r"^AM-([A-Z]{2,4})-(\d{2,})$")
PROGRAM_RE = re.compile(r"^[A-N]$")
# 执行体四形态互斥键（程序=prompt级/工具级；agent=agent级执行体；awaiting_human=现场；待开发=新规格）
EXECUTOR_FORMS = ("程序", "agent", "awaiting_human", "待开发")
# output_granularity 合法值（v3，P1-8② 粒度层：entity=必备产出含点名明细行，aggregate=汇总/结论为本体）
GRANULARITIES = ("aggregate", "entity")
AGENTS_DIR = ROOT / ".pi" / "agents"


def _agent_exists(name: str) -> bool:
    """agent 定义存在性：.pi/agents/<name>.md 或 .pi/agents/<name>/<name>.md（禁登记空气 agent）。"""
    if not name:
        return False
    return (AGENTS_DIR / f"{name}.md").exists() or (AGENTS_DIR / name / f"{name}.md").exists()


def _s(value: Any) -> str:
    return "" if value is None else str(value).strip()


def _load_yaml(path: Path) -> Any:
    with path.open(encoding="utf-8") as handle:
        return yaml.safe_load(handle)


def _load_json(path: Path) -> Any:
    with path.open(encoding="utf-8") as handle:
        return json.load(handle)


class Report:
    """检查结果聚合：fail 逐条可打，指标可算，--json 可序列化。"""

    def __init__(self) -> None:
        self.fails: list[dict[str, str]] = []
        self.infos: list[str] = []

    def fail(self, mid: str, check: str, msg: str) -> None:
        self.fails.append({"method_id": mid, "check": check, "msg": msg})

    @property
    def ok(self) -> bool:
        return not self.fails


def check_structure(doc: Any, rep: Report) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """M1：顶层结构。"""
    if not isinstance(doc, dict):
        rep.fail("<文件>", "M1", f"顶层必须是映射，实为 {type(doc).__name__}")
        return {}, []
    if not isinstance(doc.get("version"), int):
        rep.fail("<文件>", "M1", "缺 int 型 version（改库须 bump，用于 A/B 对照拍照）")
    classes = doc.get("方法分类")
    if not isinstance(classes, dict) or not classes:
        rep.fail("<文件>", "M1", "缺非空『方法分类』映射")
        classes = {}
    methods = doc.get("methods")
    if not isinstance(methods, list) or not methods:
        rep.fail("<文件>", "M1", "缺非空『methods』列表")
        methods = []
    for index, item in enumerate(methods):
        if not isinstance(item, dict):
            rep.fail(f"<methods[{index}]>", "M1", f"方法条目必须是映射，实为 {type(item).__name__}")
    return classes, [m for m in methods if isinstance(m, dict)]


def check_required(method: dict[str, Any], rep: Report) -> None:
    """M2/M6：七必填字段齐 + 文本字段非空。"""
    mid = _s(method.get("id")) or "<无id>"
    for field in REQUIRED_FIELDS:
        if field not in method:
            rep.fail(mid, "M2", f"缺必填字段『{field}』")
    for field in ("名称", "审计目的", "输出形态"):
        if field in method and not _s(method.get(field)):
            rep.fail(mid, "M6", f"字段『{field}』为空（禁空白入库）")
    if "适用条件" in method and not isinstance(method["适用条件"], list):
        rep.fail(mid, "M2", "『适用条件』必须是列表")


def check_id(method: dict[str, Any], classes: dict[str, Any], seen: set[str], rep: Report) -> str:
    """M3：id 格式、分类合法、唯一。返回 id（可能为空串）。"""
    mid = _s(method.get("id"))
    if not mid:
        return ""
    match = ID_RE.match(mid)
    if not match:
        rep.fail(mid, "M3", f"id 格式非法：须为 AM-<分类2-4大写字母>-<两位以上序号>，实为 '{mid}'")
        return mid
    if mid in seen:
        rep.fail(mid, "M3", "id 重复（唯一性是 method_id 归因的前提）")
    seen.add(mid)
    klass = match.group(1)
    if classes and klass not in classes:
        rep.fail(mid, "M3", f"分类 '{klass}' 未在『方法分类』声明（合法：{'/'.join(sorted(classes))}）")
    return mid


def check_data_needs(method: dict[str, Any], rep: Report) -> None:
    """M4：数据需求结构 + 标签 ⊆ 18 类（对接 S2.5 识别）。"""
    mid = _s(method.get("id")) or "<无id>"
    needs = method.get("数据需求")
    if not isinstance(needs, dict):
        rep.fail(mid, "M4", f"『数据需求』必须是映射，实为 {type(needs).__name__}")
        return
    tags = needs.get("标签")
    if not isinstance(tags, list) or not tags:
        rep.fail(mid, "M4", "『数据需求.标签』缺失或为空列表——方法必须声明它要哪几类资料，否则无法反推资料缺口")
    else:
        for tag in tags:
            if _s(tag) not in VALID_TAGS:
                rep.fail(mid, "M4", f"标签 '{tag}' 不在 MATERIAL_TYPES 18 类内（合法：{'/'.join(sorted(VALID_TAGS))}）")
    fields = needs.get("字段")
    if fields is None:
        rep.fail(mid, "M4", "缺『数据需求.字段』（无字段需求也要显式写 []）")
    elif not isinstance(fields, list):
        rep.fail(mid, "M4", f"『数据需求.字段』必须是列表，实为 {type(fields).__name__}")


def check_granularity(method: dict[str, Any], rep: Report) -> None:
    """M9：output_granularity 一等字段——缺省/非法值必报。

    P1-8②：粒度是覆盖率闸的前提（entity 档程序证据须含实体名列非空行数>0）；
    不声明粒度的方法会让 coverage_check 无从适用该闸，故缺省即红、禁默认推断。
    """
    mid = _s(method.get("id")) or "<无id>"
    if "output_granularity" not in method:
        rep.fail(mid, "M9", "缺一等字段『output_granularity』（aggregate=汇总/结论为交付本体；"
                            "entity=必备产出含点名明细行——命中清单/疑点清单/未匹配名单）")
        return
    value = method["output_granularity"]
    if value not in GRANULARITIES:
        rep.fail(mid, "M9", f"『output_granularity』非法值 {value!r}（合法：{'/'.join(GRANULARITIES)}）")


def check_executor(method: dict[str, Any], rep: Report) -> str:
    """M5：执行体四形态互斥且齐备。返回形态标记（exec/human/todo/blank）。"""
    mid = _s(method.get("id")) or "<无id>"
    executor = method.get("执行体")
    if not isinstance(executor, dict) or not executor:
        rep.fail(mid, "M5", f"『执行体』缺失或为空——禁空白入库（四形态之一必填：程序/agent/awaiting_human/待开发），实为 {executor!r}")
        return "blank"
    declared = [key for key in EXECUTOR_FORMS if key in executor]
    if not declared:
        rep.fail(mid, "M5", f"『执行体』未声明任何合法形态键（合法：{'/'.join(EXECUTOR_FORMS)}），实有键：{'/'.join(executor)}")
        return "blank"
    if len(declared) > 1:
        rep.fail(mid, "M5", f"『执行体』同时声明多形态 {declared}（互斥，只能一种）")
        return "blank"

    form = declared[0]
    if form == "程序":
        program = _s(executor.get("程序"))
        if not PROGRAM_RE.match(program):
            rep.fail(mid, "M5", f"『执行体.程序』须为单个大写字母 A—N，实为 '{program}'")
        tool = executor.get("工具")
        if tool is not None:
            tool_path = ROOT / _s(tool)
            if not tool_path.exists():
                rep.fail(mid, "M5", f"『执行体.工具』路径不存在：{tool}（登记引用禁指向空气）")
        return "exec"
    if form == "agent":
        name = _s(executor.get("agent"))
        if not _agent_exists(name):
            rep.fail(mid, "M5", f"『执行体.agent』'{name}' 在 .pi/agents/ 下无定义（禁登记空气 agent）")
        tool = executor.get("工具")
        if tool is not None and not (ROOT / _s(tool)).exists():
            rep.fail(mid, "M5", f"『执行体.工具』路径不存在：{tool}（登记引用禁指向空气）")
        return "exec"
    if form == "awaiting_human":
        if executor.get("awaiting_human") is not True:
            rep.fail(mid, "M5", "『执行体.awaiting_human』须为 true（现场类禁伪装成机器可跑）")
        return "human"
    # 待开发
    if executor.get("待开发") is not True:
        rep.fail(mid, "M5", "『执行体.待开发』须为 true")
    if not _s(executor.get("规格")):
        rep.fail(mid, "M5", "『执行体.待开发』须带非空『规格』（新规格入库即出数据需求清单，不留空壳）")
    return "todo"


def check_class_coverage(classes: dict[str, Any], methods: list[dict[str, Any]], rep: Report) -> None:
    """M8：每个声明的分类至少一条方法（防空转分类）；SITE 类必须全 awaiting_human。"""
    used: dict[str, int] = {}
    site_nonhuman: list[str] = []
    for method in methods:
        mid = _s(method.get("id"))
        match = ID_RE.match(mid)
        if not match:
            continue
        klass = match.group(1)
        used[klass] = used.get(klass, 0) + 1
        executor = method.get("执行体")
        is_human = isinstance(executor, dict) and executor.get("awaiting_human") is True
        if klass == "SITE" and not is_human:
            site_nonhuman.append(mid)
    for klass in classes:
        if not used.get(klass):
            rep.fail("<库>", "M8", f"分类 '{klass}' 已声明但无任何方法（空转分类）")
    for mid in site_nonhuman:
        rep.fail(mid, "M8", "SITE（现场程序）类必须 awaiting_human=true——机器不假装能做现场")


def check_param_refs(method: dict[str, Any], industry_doc: Any, rep: Report) -> None:
    """M7：参数引用的键在行业 yaml 里真实存在（禁引用空气参数）。"""
    if industry_doc is None:
        return
    mid = _s(method.get("id")) or "<无id>"
    refs = method.get("参数引用")
    if refs is None:
        return
    if not isinstance(refs, list):
        rep.fail(mid, "M7", f"『参数引用』必须是列表，实为 {type(refs).__name__}")
        return
    for ref in refs:
        head = _s(ref).split(".")[0]
        if head not in industry_doc:
            rep.fail(mid, "M7", f"『参数引用』'{ref}' 的顶层键 '{head}' 不在行业 yaml（现有：{'/'.join(sorted(industry_doc))}）")


def check_programs(programs: Any, methods: list[dict[str, Any]], rep: Report) -> dict[str, Any]:
    """③ 程序清单覆盖：G1 批准的 programs.json 每条能机对回方法库条目。"""
    stats = {"programs_total": 0, "programs_mapped": 0, "unmapped": [], "no_method_id": 0}
    # 真实产物形状：{project_meta, audit_scope, programs:[...]}（见 p0_pilot_blind*/programs.json）；
    # 也吃裸列表（测试夹具与手工清单）。
    if isinstance(programs, dict):
        items = programs.get("programs")
        if not isinstance(items, list):
            rep.fail("<programs.json>", "P1", "顶层为映射但缺『programs』列表")
            return stats
    elif isinstance(programs, list):
        items = programs
    else:
        rep.fail("<programs.json>", "P1", f"顶层须为映射或列表，实为 {type(programs).__name__}")
        return stats
    # 建反查表：程序字母 → 方法id；method_id 直查
    by_program: dict[str, str] = {}
    declared_ids: set[str] = set()
    for method in methods:
        mid = _s(method.get("id"))
        if mid:
            declared_ids.add(mid)
        executor = method.get("执行体")
        if isinstance(executor, dict) and "程序" in executor:
            by_program.setdefault(_s(executor.get("程序")), mid)
    for entry in items:
        if not isinstance(entry, dict):
            rep.fail("<programs.json>", "P1", f"程序条目须为映射，实为 {type(entry).__name__}")
            continue
        stats["programs_total"] += 1
        pid = _s(entry.get("id"))
        explicit = _s(entry.get("method_id")) or _s(entry.get("methodId"))
        if explicit:
            # 显式 method_id 编造 → 不得靠程序字母模糊兜底（blind5 教训：命名空间错配禁糊过去）
            matched = explicit if explicit in declared_ids else ""
            if not matched:
                rep.fail(pid or "<无id>", "P2",
                         f"programs.json 的 method_id '{explicit}' 不在方法库（禁编造方法号；不按程序字母模糊兜底）")
        else:
            matched = by_program.get(pid, "")
            if not matched:
                stats["no_method_id"] += 1
                rep.fail(pid or "<无id>", "P3",
                         "程序清单条目缺 method_id 字段、id 也非程序字母 A—N，无法对回方法库"
                         "（D7 命名空间错配：G1 清单用「管理流程-序号」、执行登记用程序字母，发现无从归因）")
        if matched:
            stats["programs_mapped"] += 1
        else:
            stats["unmapped"].append(pid or f"<第{stats['programs_total']}条>")
    return stats


def check_issues(issues: Any, methods: list[dict[str, Any]], rep: Report) -> dict[str, Any]:
    """④ 发现可归因：issues.json 带合法 method_id 的比例（方法级贡献表的数据基础）。"""
    stats = {"issues_total": 0, "issues_with_method": 0}
    declared_ids = {_s(m.get("id")) for m in methods if _s(m.get("id"))}
    items = issues.get("issues") if isinstance(issues, dict) else issues
    if not isinstance(items, list):
        rep.fail("<issues.json>", "I1", f"问题列表缺失或类型错（实为 {type(items).__name__}）")
        return stats
    for issue in items:
        if not isinstance(issue, dict):
            continue
        stats["issues_total"] += 1
        # issue_store 快照用 camelCase（methodId）；手写清单/programs.json 用 snake_case，两种都吃
        mid = _s(issue.get("methodId")) or _s(issue.get("method_id"))
        if mid:
            if mid in declared_ids:
                stats["issues_with_method"] += 1
            else:
                rep.fail(_s(issue.get("id")) or "<无id>", "I2", f"method_id '{mid}' 不在方法库（禁编造方法号）")
    return stats


def _pct(numer: int, denom: int) -> str:
    return "n/a" if not denom else f"{100.0 * numer / denom:.1f}%"

def _executor_brief(executor: Any) -> tuple[str, str]:
    """执行体一行简写 + 形态（exec/human/todo/blank）。"""
    if not isinstance(executor, dict) or not executor:
        return "空白", "blank"
    if "程序" in executor:
        tool = _s(executor.get("工具"))
        return f"程序{_s(executor.get('程序'))}" + (f"·{Path(tool).name}" if tool else ""), "exec"
    if "agent" in executor:
        return f"agent·{_s(executor.get('agent'))}", "exec"
    if executor.get("awaiting_human") is True:
        return "awaiting_human", "human"
    if executor.get("待开发") is True:
        return "待开发", "todo"
    return "非法", "blank"


def _clip(value: Any, limit: int) -> str:
    """压成单行并截断：索引行禁换行、禁竖线（竖线是本索引的列分隔符）。"""
    text = " ".join(_s(value).split()).replace("|", "／")
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _join_list(value: Any, sep: str) -> str:
    return sep.join(_s(item) for item in value) if isinstance(value, list) else ""


def build_index(doc: Any, only_class: str = "", only_form: str = "") -> list[dict[str, str]]:
    """精简方法索引（每方法一行）。

    存在理由：agent 选方法时**禁全量读方法库 YAML**（索引字符数 ≤ 全量 25% 的预算由测试钉住，
    每轮重读全量会烧穿 L1#4 上下文预算）。索引只取“选不选这个方法”必需的五项；选中后要完整规格
    （程序步骤/输出形态/参数引用/不适用理由）再单读 YAML 里那一条。
    """
    rows: list[dict[str, str]] = []
    methods = doc.get("methods") if isinstance(doc, dict) else None
    if not isinstance(methods, list):
        return rows
    for method in methods:
        if not isinstance(method, dict):
            continue
        mid = _s(method.get("id"))
        match = ID_RE.match(mid)
        if only_class and (not match or match.group(1) != only_class.strip().upper()):
            continue
        brief, form = _executor_brief(method.get("执行体"))
        if only_form and form != only_form:
            continue
        needs = method.get("数据需求")
        tags = needs.get("标签") if isinstance(needs, dict) else None
        rows.append({
            # id/执行体 也要过 _clip：索引以换行分条、竖线分列，脏 id（内含 \n 或 |）会串坏整行
            "id": _clip(mid, 24) or "<无id>",
            "名称": _clip(method.get("名称"), 22),
            "执行体": _clip(brief, 40),
            "形态": form,
            "资料标签": _clip(_join_list(tags, "、"), 38),
            "适用条件": _clip(_join_list(method.get("适用条件"), "；"), 44),
        })
    return rows


def print_index(rows: list[dict[str, str]]) -> None:
    if not rows:
        print("（无匹配方法）")
        return
    print("id | 名称 | 执行体 | 资料标签 | 适用条件")
    for row in rows:
        print(f"{row['id']} | {row['名称']} | {row['执行体']} | {row['资料标签']} | {row['适用条件']}")


def lint(methods_path: Path, industry_path: Path | None, programs_path: Path | None,
         issues_path: Path | None, min_attribution: float | None = None) -> dict[str, Any]:
    rep = Report()
    doc = _load_yaml(methods_path)
    classes, methods = check_structure(doc, rep)
    industry_doc = _load_yaml(industry_path) if industry_path else None

    forms: dict[str, int] = {"exec": 0, "human": 0, "todo": 0, "blank": 0}
    granularity: dict[str, int] = {key: 0 for key in GRANULARITIES}
    seen: set[str] = set()
    for method in methods:
        check_required(method, rep)
        check_id(method, classes, seen, rep)
        check_data_needs(method, rep)
        check_granularity(method, rep)
        forms[check_executor(method, rep)] += 1
        check_param_refs(method, industry_doc, rep)
        if method.get("output_granularity") in GRANULARITIES:
            granularity[method["output_granularity"]] += 1
    if methods:
        check_class_coverage(classes, methods, rep)

    total = len(methods)
    # 库规范率：本条方法自身未产生任何 fail（M2—M7）
    bad_ids = {f["method_id"] for f in rep.fails if f["check"].startswith("M")}
    spec_ok = sum(1 for m in methods if _s(m.get("id")) not in bad_ids and _s(m.get("id")))
    metrics: dict[str, Any] = {
        "methods_total": total,
        "库规范率": _pct(spec_ok, total),
        "库规范率_pct": round(100.0 * spec_ok / total, 1) if total else 0.0,
        "可执行率": _pct(total - forms["blank"], total),
        "可执行率_pct": round(100.0 * (total - forms["blank"]) / total, 1) if total else 0.0,
        "已有执行体": forms["exec"] + forms["human"],
        "已有执行体率": _pct(forms["exec"] + forms["human"], total),
        "待开发缺口": forms["todo"],
        "形态分布": forms,
        "粒度分布": granularity,
    }
    if spec_ok != total:
        rep.fail("<库>", "M0", f"库规范率 {metrics['库规范率']} ≠ 100%（{total - spec_ok} 条不合规）")
    if forms["blank"]:
        rep.fail("<库>", "M0", f"可执行率 {metrics['可执行率']} ≠ 100%（{forms['blank']} 条执行体空白/非法）")

    if programs_path:
        stats = check_programs(_load_json(programs_path), methods, rep)
        metrics["程序清单覆盖"] = _pct(stats["programs_mapped"], stats["programs_total"])
        metrics["程序清单覆盖_pct"] = (round(100.0 * stats["programs_mapped"] / stats["programs_total"], 1)
                                     if stats["programs_total"] else 0.0)
        metrics["programs_unmapped"] = stats["unmapped"]
        metrics["programs_no_method_id"] = stats["no_method_id"]
        if stats["programs_total"] and stats["programs_mapped"] != stats["programs_total"]:
            rep.fail("<programs.json>", "P0",
                     f"程序清单覆盖 {metrics['程序清单覆盖']} ≠ 100%（未对回方法库：{', '.join(stats['unmapped'])}）")
    if issues_path:
        stats = check_issues(_load_json(issues_path), methods, rep)
        metrics["发现可归因"] = _pct(stats["issues_with_method"], stats["issues_total"])
        metrics["发现可归因_pct"] = (round(100.0 * stats["issues_with_method"] / stats["issues_total"], 1)
                                  if stats["issues_total"] else 0.0)
        short = stats["issues_total"] - stats["issues_with_method"]
        if stats["issues_total"] and min_attribution is not None and metrics["发现可归因_pct"] < min_attribution:
            rep.fail("<issues.json>", "I0",
                     f"发现可归因 {metrics['发现可归因']} < 门禁 {min_attribution}%"
                     f"（{short} 条无合法 methodId，方法级贡献表无从统计）")
        elif stats["issues_total"] and metrics["发现可归因_pct"] < 100.0:
            # 未设门禁也要响一声：历史轮次 0% 属预期，但禁静默绿灯（新轮次传 --min-attribution 100）
            metrics["attribution_warning"] = (
                f"{short}/{stats['issues_total']} 条发现无合法 methodId（{metrics['发现可归因']}）——"
                "方法级贡献无法统计；新轮次须传 --min-attribution 100 作门禁")

    metrics["todo_list"] = [_s(m.get("id")) for m in methods
                            if isinstance(m.get("执行体"), dict) and m["执行体"].get("待开发") is True]
    return {"ok": rep.ok, "fails": rep.fails, **metrics}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="审计方法库 schema 校验（入库与派发前的机器门禁）")
    parser.add_argument("methods", help="方法库 yaml 路径，如 industry/_methods.yaml")
    parser.add_argument("--industry", help="行业 yaml 路径（给了才校验『参数引用』键存在）")
    parser.add_argument("--programs", help="G1 批准的 programs.json（给了才校验程序清单覆盖）")
    parser.add_argument("--issues", help="issues.json（给了才校验 method_id 可归因率）")
    parser.add_argument("--min-attribution", type=float, default=None,
                        help="发现可归因率门禁（0—100）。新轮次交 QA 前传 100；不传则只报告并打 WARN")
    parser.add_argument("--json", help="结果 JSON 输出路径")
    parser.add_argument("--index", action="store_true",
                        help="只打印精简方法索引（每方法一行）后退出，不做门禁。agent 选方法用这个——"
                             "**禁全量读方法库 YAML**（索引 ≤ 全量 25% 的预算由测试钉住，L1#4 上下文预算）")
    parser.add_argument("--class", dest="klass", help="--index 过滤：只看某分类（如 ANA/SITE/CTRL）")
    parser.add_argument("--form", choices=("exec", "human", "todo"),
                        help="--index 过滤：只看某执行体形态（exec=机器可跑／human=现场／todo=待开发）")
    args = parser.parse_args(argv)
    if args.min_attribution is not None and not 0.0 <= args.min_attribution <= 100.0:
        print(f"[用法错误] --min-attribution 须在 0—100，实为 {args.min_attribution}", file=sys.stderr)
        return 2

    methods_path = Path(args.methods)
    if not methods_path.exists():
        print(f"[用法错误] 方法库不存在：{methods_path}", file=sys.stderr)
        return 2

    if args.index:
        # 只读列举，不是门禁：不做规范校验（那是默认路径的活），吐索引即退。
        try:
            doc = _load_yaml(methods_path)
        except (yaml.YAMLError, OSError) as error:
            print(f"[文件错误] {methods_path}: {error}", file=sys.stderr)
            return 2
        rows = build_index(doc, args.klass or "", args.form or "")
        print_index(rows)
        print(f"-- 共 {len(rows)} 条（索引只含选方法必需字段；要某条完整规格再单读 YAML 该条，禁全量读）")
        return 0
    optional = {"industry": args.industry, "programs": args.programs, "issues": args.issues}
    for label, value in optional.items():
        if value and not Path(value).exists():
            print(f"[用法错误] --{label} 路径不存在：{value}", file=sys.stderr)
            return 2

    try:
        result = lint(methods_path,
                      Path(args.industry) if args.industry else None,
                      Path(args.programs) if args.programs else None,
                      Path(args.issues) if args.issues else None,
                      args.min_attribution)
    except (yaml.YAMLError, json.JSONDecodeError, OSError) as error:
        print(f"[文件错误] {methods_path}: {error}", file=sys.stderr)
        return 2

    if args.json:
        Path(args.json).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"方法库：{methods_path}  方法数={result['methods_total']}")
    print(f"  库规范率        = {result['库规范率']}   （门禁：100%）")
    print(f"  可执行率        = {result['可执行率']}   （门禁：100%，执行体四形态显式标记）")
    print(f"  已有执行体      = {result['已有执行体']} 条（{result['已有执行体率']}）")
    print(f"  待开发缺口      = {result['待开发缺口']} 条：{', '.join(result['todo_list']) or '（无）'}")
    print(f"  粒度分布        = entity {result['粒度分布']['entity']} 条 / aggregate {result['粒度分布']['aggregate']} 条"
          "（entity 档=必备产出含点名明细，coverage_check 粒度闸适用）")
    for key in ("程序清单覆盖", "发现可归因"):
        if key in result:
            print(f"  {key:<14}= {result[key]}")
    if result.get("attribution_warning"):
        print(f"  ⚠ WARN  {result['attribution_warning']}")
    if result.get("programs_unmapped"):
        print(f"  未对回方法库的程序：{', '.join(result['programs_unmapped'])}")
    if result.get("programs_no_method_id"):
        print(f"  其中缺 method_id 字段：{result['programs_no_method_id']} 条"
              "（D7 命名空间错配——plan-writer 出清单时须逐条写 method_id）")
    # 输出限界（L1#4 上下文预算，对齐 human_readable_check 的 200 条硬顶）：本闸逐条打 fail，
    # 库越大/越脏输出越长，agent 读一次就烧几千 tokens。顶 40 条 + 单条 msg 截断，全量走 --json。
    for item in result["fails"][:40]:
        print(f"  ✗ [{item['check']}] {item['method_id']}: {_clip(item['msg'], 160)}")
    if len(result["fails"]) > 40:
        print(f"  …另有 {len(result['fails']) - 40} 项未打印（--json 取全量）")
    if result["ok"]:
        print("RESULT=PASS（方法库规范，可入库/派发；改库须 bump version + git tag 拍照，禁轮中热改）")
        return 0
    print(f"RESULT=FAIL（{len(result['fails'])} 项）")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
