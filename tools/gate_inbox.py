# -*- coding: utf-8 -*-
"""gate_inbox.py — G 门禁「每周集中裁」待裁收件箱聚合器。

背景：跑批 12 天里约 30% 时间耗在「全程陪跑等人裁决」——每个项目各自卡住等拍板。
本工具把多个项目根的待审门禁材料包（<项目根>/analysis/_gates/pending/*.md，
格式见 docs/sop/门禁材料包模板.md）聚成一份《待裁收件箱.md》：按等待时长降序，
每件一行摘要（项目/门禁/段/等待几天/一句话事项）+ 详情路径；人每周（或随时）
对着收件箱一次批量拍板，砍掉逐项目陪跑等待。

与 tools/decision_memo.py 的衔接（裁决闭环）：
  人拍板后，裁决按 decision_memo 的「首写生效」口径写入项目决策账本
  （盲测_decisions.jsonl 等，D 编号全局唯一、入账不得改写，校验见该工具）；
  材料包随即从 analysis/_gates/pending/ 挪到 analysis/_gates/adjudicated/
  （人工 mv，或由 decision_memo 裁决入账动作顺带执行——两种方式等价，以
  「pending 里没了」为准）。本工具只扫 pending/，已裁决材料包自动从收件箱消失，
  无需任何登记动作，下轮聚合即反映最新待裁面。
  分工：decision_memo 校验账本可信（首写生效/sha 链完整），gate_inbox 管
  「还有哪些件在等人」；两者合起来构成 G 门禁裁决闭环。打回重跑 = 走新 D 编号
  + 写新材料包，不改写旧账旧包。

容错口径（记 warning 不炸）：
  - 项目目录不存在 / glob 无匹配 → warning，继续扫其余项目；
  - 材料包无 frontmatter 块、YAML 解析失败、frontmatter 非键值表 → warning 并
    跳过该件（内容不可信，不混入收件箱）；
  - frontmatter 缺必填字段（project/gate/stage/requested_at/materials/ask）→
    逐字段 warning，该件仍列入（占位显示），不因单件缺陷丢件；
  - requested_at 不可解析 → waiting_days 记 None（warning），排序排末位；
    晚于当前时间（时钟偏差）→ 钳为 0 天并 warning。

退出码：0=正常（含空收件箱「无待裁项」与仅 warning）；2=用法错误。
用法：
  python tools/gate_inbox.py --projects "p0_pilot_blind5,p1_pilot_blind2"
  python tools/gate_inbox.py --projects "p0_*_blind*" --out 收件箱.md --json inbox.json
  --projects 逗号分隔，每项可含 glob 通配（* ? []）；--out 缺省 cwd 下 待裁收件箱.md；
  --json 机读 JSON 另输出（不带路径打 stdout，带路径写文件）。
"""
from __future__ import annotations

import argparse
import glob
import json
import re
import sys
from datetime import date, datetime, time
from pathlib import Path

try:
    import yaml
except ImportError:  # 与 preflight_gate.py 同款降级：缺 PyYAML 时解析即报 warning
    yaml = None

REQUIRED_FIELDS = ("project", "gate", "stage", "requested_at", "materials", "ask")
ASK_MAX = 100  # 一行摘要里 ask 截断长度（全文见材料包）


# ---------------------------------------------------------------- 解析与归一

def _parse_frontmatter(text: str) -> tuple[dict | None, str | None]:
    """-> (字段表, 错误原因)。错误原因非 None 时字段表为 None（坏材料包，调用方跳过该件）。"""
    if yaml is None:
        return None, "PyYAML 未安装，无法解析 frontmatter"
    m = re.match(r"\A---[ \t]*\r?\n(.*?)\r?\n---[ \t]*\r?\n?", text, re.S)
    if not m:
        return None, "缺少 frontmatter 块（文件须以 --- 开头）"
    try:
        data = yaml.safe_load(m.group(1))
    except yaml.YAMLError as e:  # 坏 YAML 宽容：记 warning 跳过，不炸整轮
        return None, f"frontmatter YAML 解析失败：{str(e)[:80]}"
    if not isinstance(data, dict):
        return None, "frontmatter 不是键值表"
    return data, None


def _as_datetime(value) -> datetime | None:
    """requested_at 归一为带时区的 datetime；不可解析返回 None。

    yaml 会把未加引号的 ISO 时间自动解析成 datetime / date，故三态都要接；
    naive 一律按本地时间解释（与 datetime.now().astimezone() 同口径）。
    """
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value
    elif isinstance(value, date):
        dt = datetime.combine(value, time.min)
    elif isinstance(value, str):
        try:
            dt = datetime.fromisoformat(value.strip())
        except ValueError:
            return None
    else:
        return None
    if dt.tzinfo is None:
        dt = dt.astimezone()
    return dt


def _normalize_now(now: datetime | None) -> datetime:
    if now is None:
        return datetime.now().astimezone()
    return now if now.tzinfo is not None else now.astimezone()


# ---------------------------------------------------------------- 聚合

def expand_projects(specs) -> tuple[list[Path], list[str]]:
    """项目根展开：逗号项逐项 glob（无通配按原样），去重保序；不存在的记 warning。"""
    roots: list[Path] = []
    warnings: list[str] = []
    for raw in specs:
        spec = str(raw).strip()
        if not spec:
            continue
        if glob.has_magic(spec):
            matches = sorted(glob.glob(spec))
            if not matches:
                warnings.append(f"glob 无匹配项目：{spec}")
        else:
            matches = [spec]
        for m in matches:
            p = Path(m)
            if not p.is_dir():
                warnings.append(f"项目目录不存在：{m}")
                continue
            if p not in roots:
                roots.append(p)
    return roots, warnings


def collect_inbox(project_specs, now: datetime | None = None) -> dict:
    """扫描各项目根 analysis/_gates/pending/*.md -> 待裁清单（含 warnings）。

    返回 {"generated_at", "projects_scanned", "count", "items", "warnings"}；
    items 按等待时长降序（waiting_days 为 None 的排末位，并列按项目/文件名稳定次序）。
    """
    now = _normalize_now(now)
    roots, warnings = expand_projects(project_specs)
    items: list[dict] = []
    for root in roots:
        pending = root / "analysis" / "_gates" / "pending"
        if not pending.is_dir():
            continue  # 该项目无待裁门禁，正常状态
        for pack in sorted(pending.glob("*.md")):
            text = pack.read_text(encoding="utf-8", errors="replace")
            fm, err = _parse_frontmatter(text)
            if err is not None:
                warnings.append(f"坏材料包跳过：{pack.name}（{err}）")
                continue
            for k in REQUIRED_FIELDS:
                if k not in fm or fm[k] is None or fm[k] == "":
                    warnings.append(f"{pack.name}：frontmatter 缺字段 {k}")
            project = str(fm.get("project") or root.name).strip() or root.name
            gate = str(fm.get("gate") or "?").strip() or "?"
            stage = str(fm.get("stage") or "?").strip() or "?"
            ask_raw = fm.get("ask")
            ask = " ".join(str(ask_raw).split()) if ask_raw not in (None, "") \
                else "（材料包未声明 ask，见详情）"
            if len(ask) > ASK_MAX:
                ask = ask[:ASK_MAX] + "…"
            req = _as_datetime(fm.get("requested_at"))
            if fm.get("requested_at") not in (None, "") and req is None:
                warnings.append(
                    f"{pack.name}：requested_at 不可解析：{fm.get('requested_at')!r}")
            waiting = None
            if req is not None:
                seconds = (now - req).total_seconds()
                if seconds < 0:
                    warnings.append(f"{pack.name}：requested_at 晚于当前时间，等待时长钳为 0")
                waiting = max(0.0, seconds / 86400.0)
            items.append({
                "project": project,
                "project_root": str(root),
                "gate": gate,
                "stage": stage,
                "ask": ask,
                "requested_at": req.isoformat() if req is not None
                                else str(fm.get("requested_at") or ""),
                "waiting_days": waiting,
                "materials": fm.get("materials") if fm.get("materials") is not None else [],
                "path": str(pack),
                "pack_name": pack.name,
            })
    items.sort(key=lambda it: (it["waiting_days"] is None,
                               -(it["waiting_days"] or 0.0),
                               it["project"], it["pack_name"]))
    return {"generated_at": now.isoformat(timespec="seconds"),
            "projects_scanned": len(roots), "count": len(items),
            "items": items, "warnings": warnings}


# ---------------------------------------------------------------- 渲染

def _fmt_waiting(days: float | None) -> str:
    if days is None:
        return "?"
    if days == int(days):
        return f"{int(days)} 天"
    return f"{days:.1f} 天"


def _detail_path(pack_abs: str) -> str:
    """详情路径：cwd 之内给相对路径（终端可直接用），之外给绝对路径。"""
    p = Path(pack_abs)
    try:
        return str(p.relative_to(Path.cwd()))
    except ValueError:
        return str(p)


def render_inbox(result: dict) -> str:
    lines = ["# 待裁收件箱", "",
             f"生成时间：{result['generated_at']}　扫描项目：{result['projects_scanned']} 个"
             f"　待裁：{result['count']} 件（按等待时长降序）", ""]
    if not result["items"]:
        lines += ["无待裁项", ""]
    else:
        for i, it in enumerate(result["items"], 1):
            lines.append(f"{i}. [{it['project']} · {it['gate']} · {it['stage']}] "
                         f"等待 {_fmt_waiting(it['waiting_days'])} —— {it['ask']}")
            lines.append(f"   详情：{_detail_path(it['path'])}")
        lines.append("")
    if result["warnings"]:
        lines += [f"## ⚠ 告警（{len(result['warnings'])} 条）", ""]
        lines += [f"- {w}" for w in result["warnings"]]
        lines.append("")
    return "\n".join(lines)


# ---------------------------------------------------------------- CLI

def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="G 门禁待裁收件箱聚合（每周集中裁）")
    ap.add_argument("--projects", required=True,
                    help="逗号分隔的项目根，每项可含 glob 通配（* ? []）")
    ap.add_argument("--out", default="待裁收件箱.md",
                    help="收件箱 md 输出路径（缺省 cwd 下 待裁收件箱.md）")
    ap.add_argument("--json", nargs="?", const="-", default=None, metavar="路径",
                    help="另输出机读 JSON（不带路径打 stdout，带路径写文件）")
    args = ap.parse_args(argv)

    specs = [s.strip() for s in args.projects.split(",") if s.strip()]
    if not specs:
        print("[INBOX] 用法错误：--projects 为空", file=sys.stderr)
        return 2
    result = collect_inbox(specs)
    md = render_inbox(result)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(md, encoding="utf-8")

    for w in result["warnings"]:
        print(f"[警告] {w}", file=sys.stderr)
    if result["count"]:
        print(f"[INBOX] 待裁 {result['count']} 件"
              f"（扫描 {result['projects_scanned']} 个项目）→ {out_path}")
    else:
        print(f"[INBOX] 无待裁项（扫描 {result['projects_scanned']} 个项目）→ {out_path}")
    if args.json is not None:
        payload = json.dumps(result, ensure_ascii=False, indent=2)
        if args.json == "-":
            print(payload)
        else:
            jp = Path(args.json)
            jp.parent.mkdir(parents=True, exist_ok=True)
            jp.write_text(payload + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
