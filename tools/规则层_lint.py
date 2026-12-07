# -*- coding: utf-8 -*-
# 规则层轻量门禁（规则层/ 各册）＋程序清单 rule_id 覆盖校验（G1 前自检）。
# 本工具即 规则层/_schema.md 与 cluster2 src/rule-ids.mjs 注释所称的 domain_rules_lint.py
# （该文件名从未落地，属悬空引用；两处文档引用改指本工具由父会话另行协调，不在本工具修复豁免面内）。
# 用法：
#   python tools/规则层_lint.py                 # lint 仓库内各册，exit 0=全过（裸跑行为与旧版逐字一致）
#   python tools/规则层_lint.py <dir>           # lint 指定目录（测试反例用）
#   python tools/规则层_lint.py <dir> --index [--class ANA]
#       ↑ agent 选规则只准用这个：每规则一行精简索引（字符数 ≤ 全量 YAML 25%，测试钉住，L1#4 上下文预算）。
#         --class 按审计环节前缀过滤（通用册方法分类码 ANA/CHK/…；专项册环节名如 结算与支付）。
#   python tools/规则层_lint.py <dir> --programs <programs.json 绝对路径> [--json <out.json>]
#       ↑ plan-writer 交 G1 前自检：三分法——溯源（引用编号真实）/结构（exploratory 四件）保留门禁，覆盖率降复盘统计。
# 校验项（册内）：①各册 yaml 全部可解析；②★必填字段非空（_schema.md 10 个：编号/业务域/风险点名称/
#        审计程序/计算逻辑/线索描述模板/风险说明/优先级/风险属性/关联原则）；③编号全局唯一；
#        ④优先级∈{高,中,低}；⑤关联原则必须是"第N条"且 N∈1..22。
#        三分法（2026-11-30 用户裁定）：legacy/catalog 缺号 OFF-自定义放行；覆盖率降复盘统计；
#        溯源（RULE_NOT_FOUND）/结构（EXPLORATORY_FIELD_MISSING 四件）保留；exploratory 免逐程序批准
#        （方案整体 G1 审批覆盖）；human 转人工待办清单。
#        C08 的 RULE_SCOPE_NOTE_REQUIRED 依赖 ruleMeta（活体接线未传，规则册亦无有效范围字段），本工具暂不镜像。
# 退出码：0=全部通过；1=有 fail；2=用法/文件错误（未知参数一律 exit 2，根治旧版静默吞旗标的假绿）。
# 输出纪律：--programs 模式 stdout 封顶（fail 顶 40 条＋单条截断＋"另有 N 条"），全量落 --json；
#        裸跑（无旗标）保持旧版完整输出（A/B 实证要求基础 lint 行为逐字不变）。
# 接管说明：industry/_methods.yaml 冻结存档后，本工具接管 method_lint 的规则层校验职责。

import argparse
import json
import re
import sys
from pathlib import Path

import yaml

# GBK 控制台打不出中文/✗。模块级重配，写法对齐 tools/method_lint.py。
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

ROOT = Path(__file__).resolve().parent.parent

REQUIRED_FIELDS = ["编号", "业务域", "风险点名称", "审计程序", "计算逻辑", "线索描述模板", "风险说明", "优先级", "风险属性", "关联原则"]
PRIORITIES = {"高", "中", "低"}
PRINCIPLE_MAX = 22  # 方法层原则库定稿 22 条（docs/sop/审计方法层原则库-草案.md v2.1）
PRINCIPLE_RE = re.compile(r"^第(\d+)条$")
FAIL_PRINT_CAP = 40   # stdout 封顶（L1#4 上下文预算，对齐 method_lint）
MSG_CLIP = 160


class LintError(Exception):
    pass


def load_books(rules_dir):
    """解析各册，返回 {册文件名: 规则列表}；解析失败抛 LintError。"""
    books = {}
    for path in sorted(Path(rules_dir).glob("*.yaml")):
        try:
            doc = yaml.safe_load(path.read_text(encoding="utf-8"))
        except yaml.YAMLError as e:
            raise LintError(f"{path.name}: YAML 解析失败：{e}")
        if not isinstance(doc, dict) or not isinstance(doc.get("规则"), list):
            raise LintError(f"{path.name}: 缺少顶层'规则'列表")
        books[path.name] = doc["规则"]
    if not books:
        raise LintError(f"{rules_dir}: 无 yaml 规则册")
    return books


def lint_books(books):
    """返回错误列表（空=通过）。"""
    errors = []
    seen_ids = {}
    for book_name, rules in books.items():
        for i, rule in enumerate(rules):
            loc = f"{book_name}#{i}"
            if not isinstance(rule, dict):
                errors.append(f"{loc}: 条目不是映射")
                continue
            rid = str(rule.get("编号") or "")
            for f in REQUIRED_FIELDS:
                v = rule.get(f)
                if v is None or (isinstance(v, str) and not v.strip()) or v == []:
                    errors.append(f"{loc}({rid}): 必填字段'{f}'为空")
            if not rid:
                continue
            if rid in seen_ids:
                errors.append(f"{book_name}({rid}): 编号与 {seen_ids[rid]} 重复")
            else:
                seen_ids[rid] = book_name
            pr = rule.get("优先级")
            if pr is not None and str(pr).strip() and str(pr).strip() not in PRIORITIES:
                errors.append(f"{book_name}({rid}): 优先级非法：{pr!r}（须为高/中/低）")
            principles = rule.get("关联原则")
            if isinstance(principles, list):
                for p in principles:
                    m = PRINCIPLE_RE.match(str(p).strip())
                    if not m or not (1 <= int(m.group(1)) <= PRINCIPLE_MAX):
                        errors.append(f"{book_name}({rid}): 关联原则非法：{p!r}（须为'第N条'且 N∈1..{PRINCIPLE_MAX}）")
            elif principles:
                errors.append(f"{book_name}({rid}): 关联原则须为列表")
    return errors


def _s(value):
    return "" if value is None else str(value).strip()


def _clip(value, limit):
    """压成单行并截断：索引行禁换行、禁竖线（竖线是本索引的列分隔符）。对齐 method_lint。"""
    text = " ".join(_s(value).split()).replace("|", "／")
    return text if len(text) <= limit else text[: limit - 1] + "…"


def rule_id_set(books):
    """规则层真实编号集（覆盖校验的唯一依据；与 cluster2 rule-ids.mjs 同一编号口径）。"""
    return {_s(rule.get("编号")) for rules in books.values() for rule in rules
            if isinstance(rule, dict) and _s(rule.get("编号"))}


def build_index(books, only_class=""):
    """精简规则索引（每规则一行）。

    存在理由：agent 选规则时禁全量读规则册 YAML（219 条 ≈15k tokens；索引字符数 ≤ 全量 25%
    的预算由测试钉住，L1#4 上下文预算）。索引只取"选不选这条规则"必需的五项；选中后要完整
    规格（审计程序/计算逻辑/适用条件/不适用）再单读 YAML 里那一条。
    """
    rows = []
    klass = _s(only_class).upper()
    for book_name, rules in books.items():
        for rule in rules:
            if not isinstance(rule, dict):
                continue
            stage = _s(rule.get("审计环节") or rule.get("规则类别"))
            if klass and not stage.upper().startswith(klass):
                continue
            rows.append({
                "编号": _clip(rule.get("编号"), 24) or "<无编号>",
                "风险点名称": _clip(rule.get("风险点名称"), 28),
                "审计环节": _clip(stage, 16),
                "优先级": _clip(rule.get("优先级"), 4),
                "外部数据源": _clip(rule.get("外部数据源"), 40),
            })
    return rows


def print_index(rows):
    if not rows:
        print("（无匹配规则）")
        return
    print("编号 | 风险点名称 | 审计环节 | 优先级 | 外部数据源")
    for row in rows:
        print(f"{row['编号']} | {row['风险点名称']} | {row['审计环节']} | {row['优先级']} | {row['外部数据源']}")


def check_programs(programs, rule_ids):
    """程序清单规则范围校验（三分法，G1 前自检）。返回 (stats, fails)。

    语义镜像 C08 validateProgramRuleScope（三分法后，2026-11-30 用户裁定）：
    - 风险模板降参考：rule_id 可选——legacy（无 type 无 rule_id）/catalog 缺号 均 OFF-自定义放行；
      exploratory 免逐程序批准（方案整体 G1 审批覆盖），保留 origin/steps/acceptance/budget 四件结构底线。
    - 溯源保留：catalog 挂 rule_id 须真实存在（RULE_NOT_FOUND，编造/近似编号 fail）。
    - 覆盖率降为复盘统计（coverage_pct 仍输出，不再作 100% 门禁；R0 移除）。
    - human 转人工待办；未知类型 fail（码与 C08 逐字一致）。
    """
    ids = set(rule_ids)
    fails = []
    stats = {"programs_total": 0, "programs_mapped": 0, "unmapped": [], "no_rule_id": 0,
             "types": {"catalog": 0, "exploratory": 0, "human": 0, "legacy": 0}, "todos": []}

    def fail(pid, code, msg):
        fails.append({"program_id": pid, "code": code, "msg": msg})

    # 真实产物形状：{project_meta, programs:[...]}；也吃裸列表（测试夹具与手工清单）。
    if isinstance(programs, dict):
        items = programs.get("programs")
        if not isinstance(items, list):
            fail("<programs.json>", "P1", "顶层为映射但缺『programs』列表")
            return stats, fails
    elif isinstance(programs, list):
        items = programs
    else:
        fail("<programs.json>", "P1", f"顶层须为映射或列表，实为 {type(programs).__name__}")
        return stats, fails

    for entry in items:
        if not isinstance(entry, dict):
            fail("<programs.json>", "P1", f"程序条目须为映射，实为 {type(entry).__name__}")
            continue
        stats["programs_total"] += 1
        pid = _s(entry.get("id")) or _s(entry.get("programId")) or f"<第{stats['programs_total']}条>"
        rid = _s(entry.get("rule_id"))
        ptype = _s(entry.get("type")) or ("catalog" if rid else "legacy")
        before = len(fails)
        if not rid:
            stats["no_rule_id"] += 1
        if ptype == "legacy":
            stats["types"]["legacy"] += 1
            # 三分法：OFF-自定义（无 type 无 rule_id）放行，不再判 LEGACY_NOT_ALLOWED
        elif ptype == "catalog":
            stats["types"]["catalog"] += 1
            if rid and rid not in ids:
                fail(pid, "RULE_NOT_FOUND",
                     f"规则 {rid} 不在规则层编号集内——不伪造、不改填近似编号；如属新规则请走候选登记（验证+人工批准）")
            # 三分法：catalog 缺 rule_id → OFF-自定义放行，不再判 CATALOG_RULE_ID_REQUIRED
        elif ptype == "exploratory":
            stats["types"]["exploratory"] += 1
            needs = {"origin": entry.get("origin"),
                     "steps": entry.get("steps") if isinstance(entry.get("steps"), list) and entry.get("steps") else None,
                     "acceptance": entry.get("acceptance"),
                     "budget": entry.get("budget")}
            for key, value in needs.items():
                if value is None or value == "":
                    fail(pid, "EXPLORATORY_FIELD_MISSING",
                         f"exploratory 程序缺 {key}（origin/steps/acceptance/budget 四件齐全才可无 rule_id）")
            # 三分法：免逐程序批准（EXPLORATORY_UNAPPROVED 移除），方案整体 G1 审批覆盖
        elif ptype == "human":
            stats["types"]["human"] += 1
            stats["todos"].append({"program_id": pid, "note": _s(entry.get("事项名称") or entry.get("name")),
                                   "reason": "human 程序不派机器执行，形成人工待办"})
        else:
            # 码与 C08 逐字一致（JS 侧未知类型也记 EXPLORATORY_FIELD_MISSING），跨语言一致性测试钉住
            fail(pid, "EXPLORATORY_FIELD_MISSING", f"未知程序类型 {ptype}（catalog/exploratory/human 之外不放行）")
        if len(fails) == before:
            stats["programs_mapped"] += 1
        else:
            stats["unmapped"].append(pid)

    total, mapped = stats["programs_total"], stats["programs_mapped"]
    stats["coverage_pct"] = round(100.0 * mapped / total, 1) if total else 0.0
    # 三分法：覆盖率降为复盘统计，R0 100% 门禁移除（溯源/结构违规仍逐条 fail）
    return stats, fails


def _print_fails(fails):
    """stdout 封顶：顶 40 条＋单条截断，全量走 --json（L1#4 上下文预算，对齐 method_lint）。"""
    for item in fails[:FAIL_PRINT_CAP]:
        print(f"  ✗ [{item['code']}] {item['program_id']}: {_clip(item['msg'], MSG_CLIP)}")
    if len(fails) > FAIL_PRINT_CAP:
        print(f"  …另有 {len(fails) - FAIL_PRINT_CAP} 项未打印（--json 取全量）")


def main(argv=None):
    parser = argparse.ArgumentParser(description="规则层轻量门禁＋程序清单 rule_id 覆盖校验（G1 前自检）")
    parser.add_argument("rules_dir", nargs="?", default=None,
                        help="规则册目录（缺省=仓内 规则层/；裸跑行为与旧版一致）")
    parser.add_argument("--index", action="store_true",
                        help="只打印精简规则索引（每规则一行）后退出，不做门禁。agent 选规则用这个——"
                             "禁全量读规则册 YAML（索引 ≤ 全量 25% 的预算由测试钉住，L1#4 上下文预算）")
    parser.add_argument("--class", dest="klass", default="",
                        help="--index 过滤：审计环节前缀（通用册方法分类码如 ANA/CHK；专项册环节名如 结算与支付）")
    parser.add_argument("--programs", help="programs.json 绝对路径（给了才校验规则范围：溯源/结构门禁，覆盖为复盘统计）")
    parser.add_argument("--json", help="结果 JSON 输出路径（全量 fail 与指标）")
    args = parser.parse_args(argv)  # 未知参数 → argparse 报错 exit 2（根治旧版静默吞旗标）

    rules_dir = Path(args.rules_dir) if args.rules_dir else ROOT / "规则层"
    if args.programs and not Path(args.programs).exists():
        print(f"[用法错误] --programs 路径不存在：{args.programs}", file=sys.stderr)
        return 2

    if args.index:
        # 只读列举，不是门禁：不做册校验（那是默认路径的活），吐索引即退。
        try:
            books = load_books(rules_dir)
        except LintError as e:
            print(f"[文件错误] {e}", file=sys.stderr)
            return 2
        rows = build_index(books, args.klass)
        print_index(rows)
        print(f"-- 共 {len(rows)} 条（索引只含选规则必需字段；要某条完整规格再单读 YAML 该条，禁全量读）")
        return 0

    try:
        books = load_books(rules_dir)
        errors = lint_books(books)
    except LintError as e:
        print(f"LINT FAIL: {e}")
        return 1
    total = sum(len(v) for v in books.values())

    if not args.programs:
        # 裸跑路径：输出与旧版逐字一致（A/B 实证钉住，基础 lint 行为不变）。
        if errors:
            print(f"LINT FAIL: {len(errors)} 处错误")
            for e in errors:
                print(f"  - {e}")
            return 1
        print(f"LINT PASS: {len(books)} 册 {total} 条规则全部通过（必填非空/编号唯一/优先级合法/关联原则合法）")
        return 0

    try:
        with Path(args.programs).open(encoding="utf-8") as handle:
            programs_doc = json.load(handle)
    except (json.JSONDecodeError, OSError) as e:
        print(f"[文件错误] --programs {args.programs}: {e}", file=sys.stderr)
        return 2

    stats, pfails = check_programs(programs_doc, rule_id_set(books))
    book_fails = [{"program_id": "<规则册>", "code": "BOOK", "msg": e} for e in errors]
    all_fails = book_fails + pfails
    result = {"ok": not all_fails, "rules_dir": str(rules_dir), "books": len(books), "rules_total": total,
              "book_errors": errors, "fails": all_fails, **stats}
    if args.json:
        Path(args.json).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    print(f"规则层：{rules_dir}  {len(books)} 册 {total} 条规则")
    print(f"  册校验          = {'PASS' if not errors else f'FAIL（{len(errors)} 处错误）'}")
    print(f"  程序清单覆盖    = {stats['coverage_pct']}%（{stats['programs_mapped']}/{stats['programs_total']}；复盘统计，非门禁）")
    t = stats["types"]
    print(f"  类型分布        = catalog {t['catalog']} / exploratory {t['exploratory']} / human {t['human']} / legacy {t['legacy']}")
    if stats["no_rule_id"]:
        print(f"  缺 rule_id      = {stats['no_rule_id']} 条（OFF-自定义，合法；逐条写 origin 风险依据）")
    if stats["todos"]:
        print(f"  人工待办        = {len(stats['todos'])} 条：" + "、".join(x["program_id"] for x in stats["todos"]))
    _print_fails(all_fails)
    if result["ok"]:
        print("RESULT=PASS（册校验全过＋溯源校验通过〔引用编号真实〕＋覆盖统计，可交 G1）")
        return 0
    print(f"RESULT=FAIL（{len(all_fails)} 项）")
    return 1


if __name__ == "__main__":
    sys.exit(main())