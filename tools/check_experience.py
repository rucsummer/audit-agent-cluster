"""审计经验库条目校验（设计_审计经验库.md §1/§2 机器初筛的落地工具）。

用法：python tools/check_experience.py [经验库根目录]
默认库：<经验库目录 AUDIT_EXPERIENCE_VAULT>
检查（对应入库双门槛的机器初筛）：
①完整性——frontmatter 必填字段齐全（exp_id/类别/company/业态/审计类型/事项域/数据形态/
  置信度/密级/最后验证/来源项目/适用条件，照模板 经验条目模板.md）；
②枚举合法——类别∈{坑与陷阱,技巧战术,基准值}，置信度∈{用户确认,多项目复现,单次观察}，
  审计类型∈{专项,经责,投后,通用}；
③保质期字段——最后验证为 YYYY-MM-DD 日期；exp_id 风格 EXP-YYYY-NNN；
④去重——exp_id 全库唯一；类别目录内的条目 frontmatter 类别必须与所在目录一致。
扫描范围：库根下全部 .md（跳过 模板/ 与 00-索引.md）；候选待审/ 与其他类别目录同标。
退出码非 0 = 有违规。
"""
from __future__ import annotations

import os
import re
import sys
from pathlib import Path

DEFAULT_VAULT = Path(os.environ.get("AUDIT_EXPERIENCE_VAULT", ""))  # 经验库根目录，须显式配置
CATEGORIES = {"坑与陷阱", "技巧战术", "基准值"}
CONFIDENCE = {"用户确认", "多项目复现", "单次观察"}
AUDIT_TYPES = {"专项", "经责", "投后", "通用"}
REQUIRED = ["exp_id", "类别", "company", "业态", "审计类型", "事项域", "数据形态",
            "置信度", "密级", "最后验证", "来源项目", "适用条件"]
EXP_ID_PAT = re.compile(r"^EXP-\d{4}-\d{3}$")
DATE_PAT = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def parse_frontmatter(text: str) -> dict[str, str]:
    """极简 frontmatter 解析：只取平铺标量键；块标量（内容: >）整体跳过。"""
    if not text.startswith("---"):
        return {}
    fm: dict[str, str] = {}
    in_fm = False
    skip_block = False
    for line in text.splitlines():
        if line.strip() == "---":
            if not in_fm:
                in_fm = True
                continue
            break
        if not in_fm:
            continue
        if skip_block:
            if line.startswith((" ", "\t")) and line.strip():
                continue
            skip_block = False
        m = re.match(r"^([^\s:#][^:]*?)\s*:\s*(.*)$", line)
        if m:
            key, value = m.group(1).strip(), m.group(2).strip()
            if value in (">", "|", ">-", "|-"):
                skip_block = True
                value = ""
            fm[key] = value
    return fm


def main() -> int:
    vault = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_VAULT
    if not vault.is_dir():
        print(f"FAIL：经验库目录不存在：{vault}")
        return 1
    errors: list[str] = []
    seen_exp: dict[str, str] = {}
    checked = 0
    for md in sorted(vault.rglob("*.md")):
        rel = md.relative_to(vault)
        if rel.parts[0] in ("模板",) or md.name == "00-索引.md":
            continue
        checked += 1
        fm = parse_frontmatter(md.read_text(encoding="utf-8"))
        where = f"{rel}（{fm.get('exp_id', '无exp_id')}）"
        for k in REQUIRED:
            if not str(fm.get(k, "")).strip():
                errors.append(f"{where} 缺必填 frontmatter 字段：{k}")
        exp_id = str(fm.get("exp_id", ""))
        if exp_id and not EXP_ID_PAT.match(exp_id):
            errors.append(f"{rel} exp_id 风格违规：{exp_id!r}（应为 EXP-YYYY-NNN）")
        if exp_id:
            if exp_id in seen_exp:
                errors.append(f"exp_id 重复：{exp_id} 同时见于 {seen_exp[exp_id]} 与 {rel}")
            else:
                seen_exp[exp_id] = str(rel)
        cat = str(fm.get("类别", ""))
        if cat and cat not in CATEGORIES:
            errors.append(f"{where} 类别非法：{cat!r}（应为 {'/'.join(sorted(CATEGORIES))}）")
        if cat and rel.parts[0] in CATEGORIES and cat != rel.parts[0]:
            errors.append(f"{where} 类别={cat} 与所在目录 {rel.parts[0]}/ 不一致")
        conf = str(fm.get("置信度", ""))
        if conf and conf not in CONFIDENCE:
            errors.append(f"{where} 置信度非法：{conf!r}（应为 {'/'.join(sorted(CONFIDENCE))}）")
        atype = str(fm.get("审计类型", ""))
        if atype and atype not in AUDIT_TYPES:
            errors.append(f"{where} 审计类型非法：{atype!r}（应为 {'/'.join(sorted(AUDIT_TYPES))}）")
        last = str(fm.get("最后验证", ""))
        if last and not DATE_PAT.match(last):
            errors.append(f"{where} 最后验证（保质期字段）非 YYYY-MM-DD：{last!r}")
    if errors:
        print(f"FAIL：{len(errors)} 处违规（共检查 {checked} 个条目）")
        for e in errors[:40]:
            print(" -", e)
        return 1
    print(f"OK：{checked} 个条目 frontmatter 五维/置信度/保质期字段齐全，枚举合法，exp_id 无重复。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
