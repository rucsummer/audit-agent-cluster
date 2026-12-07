# -*- coding: utf-8 -*-
"""人读件出版链（P1-9 七件之二号落地）：本仓 issues-待审.json → issue_store 问题快照 → issue_render 渲染
（措辞 = 《交付物写作规范》renderer v2：内部编号清零退附录/中文标点/证据中文定位，机读指纹只在机读版）
→ human_readable_check 机扫闸（ERROR=0）→ fieldwork_checklist 叙述式核查单。

用法：python scripts/publish_readable.py <项目根> [--issues analysis/issues-待审.json]
设计口径：不发明措辞——渲染全部走外部 renderer；适配器只做字段映射与措辞清洗，不改写任何业务事实。
"""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8", errors="replace")

AUDIT_TOOLS = Path(__file__).resolve().parent.parent / "tools"
PERIOD = "2023—2024"  # 试点项目 IT23 轮期间（project_brief 口径）
CONTROL_CHARS = re.compile(r"[\x00-\x08\x0b-\x1f]")
LONG_PAREN = re.compile(r"[（(]([^（）()]{18,})[)）]")


def clean_text(t):
    """人读件措辞：剥控制字符（openpyxl 单元格拒收）；超长括号（>18字）展开为逗号从句（hrc 机扫口径）"""
    s = CONTROL_CHARS.sub("", str(t))
    return LONG_PAREN.sub(r"，\1，", s)


def convert(workspace: Path, issues_path: Path) -> Path:
    raw = json.loads(issues_path.read_text(encoding="utf-8-sig"))
    items = raw if isinstance(raw, list) else raw.get("items", raw.get("issues", []))
    issues, changes = [], []
    for n, it in enumerate(items, 1):
        persons = it.get("persons") or []
        # 人读件指纹纪律：身份证号线索只存机读版（二号 issues-待审.json），人读件只留姓名——
        # 姓名承担"点名"（P1-8 entities 须在正文逐字出现），证号留核查环节
        names = [re.sub(r"[（(].*?[)）]", "", p).strip() for p in persons]
        names = [x for x in names if x]
        issue = {
            "id": it["id"],
            "category": "待核事项",
            "title": clean_text(it["title"]),
            "subject": "、".join(names) if names else "（未点名）",
            "period": PERIOD,
            "expected": "待核（应然口径未核定，经核查补全）",
            "observed": clean_text(it["title"]),
            "impact": clean_text(it.get("amount_basis") or "（本条无金额口径）"),
            "limitation": "建议档：定性待人工核定，金额口径以核查为准",
            "nextAction": "按核查清单逐项核实（证实/证否两结局）",
            "owner": "档案管理员",
            "revision": 1,
            "cause": None,
            "priority": "high" if persons else "medium",
            "taskStatus": "partial",
            "evidenceStatus": "unverified",
            "status": "preliminary",
            "methodId": None,
            "entities": names or None,
            "entityDetailsRef": None,
            "amounts": [],
            "evidence": [{
                "id": f"E{n}-1",
                "label": "综合报告定位",
                "path": "analysis/synthesis.md",
                "location": "综合报告相应章节",
            }],
            "review": None,
            "approval": None,
            "feedback": [],
        }
        issues.append(issue)
        changes.append({"issueId": it["id"], "change": "新增", "detail": "本轮待核事项入快照"})
    snapshot = {
        "schemaVersion": 1,
        "revision": 1,
        "project": {"id": workspace.name, "name": "试点项目 IT23 专项审计（二号集群轮）", "period": PERIOD},
        "stage": "S4",
        "runStatus": "completed",
        "issues": issues,
        "changes": changes,
        "history": [],
    }
    out = workspace / "analysis" / "issues.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(snapshot, ensure_ascii=False, indent=1), encoding="utf-8")
    return out


def run(cmd, cwd=None):
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", cwd=cwd)
    tail = "".join(ch if ch.isprintable() or ch in "\n\t" else "�" for ch in (r.stdout + r.stderr)[-600:])
    print(f"  $ {' '.join(str(c) for c in cmd)}\n  rc={r.returncode} {tail[:400]}")
    return r.returncode


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("workspace", help="二号项目工作区（p1_pilot_cluster2）")
    ap.add_argument("--issues", default="analysis/issues-待审.json")
    args = ap.parse_args()
    ws = Path(args.workspace).resolve()
    issues_src = Path(args.issues) if Path(args.issues).is_absolute() else (ws / args.issues).resolve()

    print("== ① 适配：issues-待审.json → issue_store 问题快照")
    snapshot = convert(ws, issues_src)

    print("== ② 渲染：issue_render（措辞层 = renderer v2）")
    out_dir = ws / "analysis" / "人读件"
    if run([sys.executable, str(AUDIT_TOOLS / "issue_render.py"),
            "--project-root", str(ws), "--input", str(snapshot), "--output-dir", str(out_dir)]):
        print("!! 渲染失败，出版中断")
        return 1

    print("== ③ 机扫闸：human_readable_check ERROR=0")
    rc = run([sys.executable, str(AUDIT_TOOLS / "human_readable_check.py"), str(out_dir)])
    if rc:
        print("!! 机扫未过，人读件不得交付")
        return 2

    print("== ④ 核查清单：fieldwork_checklist（叙述式，证实/证否两结局）")
    run([sys.executable, str(AUDIT_TOOLS / "fieldwork_checklist.py"), "checklist",
         "--project-root", str(ws)])

    ledger = ws / "analysis" / "数据资产清单.jsonl"
    if ledger.exists():
        print("== ⑤ 资料清单：build_asset_inventory（含摘要列）")
        run([sys.executable, str(AUDIT_TOOLS / "build_asset_inventory.py"), str(ws)])
    else:
        print("== ⑤ 资料清单 SKIP：analysis/数据资产清单.jsonl 不在场（开项目件，本轮输入未含；禁虚构）")

    print(f"\n人读件出版完成 → {out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
