"""industry yaml 基准段生成器（设计_审计经验库.md §7 单一来源的落地工具）。

单一来源：industry/<行业>.yaml 的「强度指标基准」段开工时按 company+业态 从审计经验库
（基准值类条目）生成，两处不许手改；收官校准值回流经验库后重跑本脚本再生。
跨 company/业态 的条目只作"异构参考"旁证，不进基准段（横向比对闸）。

用法：
  python tools/build_industry_yaml.py --company 示例集团 --业态 购物中心 \
      --yaml industry/商业物业.yaml            # 生成并回写基准段
  加 --dry-run 只打印生成结果，不写文件（校验/试跑用）。
  [--vault 经验库根目录] 缺省 <经验库目录 AUDIT_EXPERIENCE_VAULT>

注意：条目正文（frontmatter 内容块/正文）是经验的载体，基准数值以正文为准；
本脚本只搬运引用（exp_id/置信度/适用条件/摘要），不编造数值。
"""
from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

DEFAULT_VAULT = Path(os.environ.get("AUDIT_EXPERIENCE_VAULT", ""))  # 经验库根目录，须显式配置
SECTION_KEY = "强度指标基准:"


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


def load_benchmarks(vault: Path, company: str, segment: str) -> tuple[list[dict[str, str]], list[str]]:
    hits: list[dict[str, str]] = []
    hetero: list[str] = []
    for md in sorted(vault.rglob("*.md")):
        rel = md.relative_to(vault)
        if rel.parts[0] in ("模板",) or md.name == "00-索引.md":
            continue
        fm = parse_frontmatter(md.read_text(encoding="utf-8"))
        if fm.get("类别") != "基准值":
            continue
        exp_id = fm.get("exp_id", md.stem)
        if fm.get("company") == company and fm.get("业态") == segment:
            hits.append(fm | {"exp_id": exp_id, "_rel": str(rel)})
        else:
            hetero.append(f"{exp_id}（{fm.get('company', '?')}/{fm.get('业态', '?')}）——异构参考，不入基准段")
    return hits, hetero


def render_block(company: str, segment: str, hits: list[dict[str, str]]) -> list[str]:
    lines = [
        "# ============================================================",
        f"# 基准段（自动生成：tools/build_industry_yaml.py --company {company} --业态 {segment}）",
        "# 单一来源=审计经验库「基准值」类（company+业态 硬过滤），本段不许手改；",
        "# 收官校准值回流经验库后重跑本脚本再生。跨 company/业态 只作异构参考。",
        "# ============================================================",
        "强度指标基准:",
        f"  生成口径: {company}/{segment}（审计经验库基准值类，n={len(hits)}）",
    ]
    if not hits:
        lines.append("  注: 经验库暂无匹配基准值条目——基准值以正文引用为准，禁止手填编造")
    for fm in hits:
        key = f"{fm.get('事项域', '未分域')}_{fm.get('数据形态', '未标形态')}"
        summary = re.sub(r"\s+", " ", (fm.get("内容") or "")).strip()[:120]
        lines += [
            f"  {key}:",
            '    计价单位: ""        # 以经验库条目正文为准',
            "    基准值: null         # 数值不双写：读 exp_id 条目正文",
            f'    依据: "{fm["exp_id"]}（{fm.get("置信度", "?")}）{summary}"',
            f'    校准状态: 来自经验库（{fm.get("来源项目", "?")}，最后验证 {fm.get("最后验证", "?")}）',
            f'    exp_id: {fm["exp_id"]}',
            f'    适用条件: "{fm.get("适用条件", "")}"',
        ]
    return lines


def splice(yaml_path: Path, block: list[str]) -> str:
    text = yaml_path.read_text(encoding="utf-8")
    lines = text.splitlines()
    start = next((i for i, ln in enumerate(lines) if ln.rstrip() == SECTION_KEY), None)
    if start is None:
        return text.rstrip("\n") + "\n\n" + "\n".join(block) + "\n"
    # 一并替换紧贴其上方的连续注释横幅（# 行与空行）
    banner = start
    while banner > 0 and (lines[banner - 1].lstrip().startswith("#") or not lines[banner - 1].strip()):
        banner -= 1
    end = start + 1
    while end < len(lines):
        ln = lines[end]
        if ln.strip() and not ln.startswith((" ", "\t")) and not ln.lstrip().startswith("#"):
            break
        end += 1
    new_lines = lines[:banner] + block + lines[end:]
    return "\n".join(new_lines) + "\n"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--company", required=True)
    ap.add_argument("--业态", dest="segment", required=True)
    ap.add_argument("--yaml", required=True, help="industry yaml 目标文件（如 industry/商业物业.yaml）")
    ap.add_argument("--vault", default=str(DEFAULT_VAULT))
    ap.add_argument("--dry-run", action="store_true", help="只打印生成结果，不写文件")
    args = ap.parse_args()
    vault = Path(args.vault)
    if not vault.is_dir():
        print(f"FAIL：经验库目录不存在：{vault}")
        return 1
    hits, hetero = load_benchmarks(vault, args.company, args.segment)
    block = render_block(args.company, args.segment, hits)
    rendered = "\n".join(block) + "\n"
    if args.dry_run:
        print(rendered)
    else:
        yaml_path = Path(args.yaml)
        if not yaml_path.is_file():
            print(f"FAIL：industry yaml 不存在：{yaml_path}")
            return 1
        yaml_path.write_text(splice(yaml_path, block), encoding="utf-8")
        print(f"OK：已回写 {yaml_path} 的「强度指标基准」段（匹配 {len(hits)} 条）。")
    for h in hetero:
        print("  异构参考（未入段）：", h)
    return 0


if __name__ == "__main__":
    sys.exit(main())
