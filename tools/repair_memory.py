# -*- coding: utf-8 -*-
"""repair_memory.py — 跑批死亡时的"事故现场记录"自动生成（P1-③）。

为什么要有它（实测痛点，不是设想）：
  blind5 一天里死过 8+ 次（VPN 断档、超时被杀、启动崩）。每次复活都要人工翻四五个地方
  拼现场：pi_runs 回执、jobs/state.json 的 unknown、_heartbeat 最后跳动时间、_watchdog.log、
  git 脏件、该产出却没产出的件。手工拼一次十几分钟，且拼错就会误判"能续跑"，
  在副作用范围未知的现场上重跑 = 双开/脏写（p9_journal_smoke 静默死事故的同型风险）。
  本工具把这套取证动作固化成一条命令，产出可交接的现场记录。

它做什么：只读取现场件 → 生成 analysis/_repair/<run_id>.md（人读）+ 同名 .json（机读）。
它不做什么（红线）：
  ① 不续跑、不派活、不改任何现场件——它只出"现场是什么样"，接续决策归人/看门狗；
  ② 不下结论说"可以安全重跑"——回执不全或有 unknown 时，明确写"禁止自动续跑"；
  ③ 不重算程序覆盖率/义务闭环（那是 coverage_check.py 与 obligation_coverage.py 的口径，
     此处只做"关键产出件在不在"的快照，避免两套口径打架）。

用法：
  python tools/repair_memory.py p0_pilot_blind5 --run-id blind5-run23
  python tools/repair_memory.py p0_pilot_blind5 --dry-run     # 只打印，不落盘（活体项目先用这个）
  python tools/repair_memory.py p0_pilot_blind5 --latest 3    # 不回指定 run，取最近 3 条回执

外部研究对齐：AgentTether（arXiv 2607.06273）的 repair memory + 图导诊断，
在 τ-bench 上修复 69.11% 失败任务，对比盲目重试 +26.02pp——差别不在"重试"，
在"重试前是否知道现场发生了什么"。本工具就是这套"先取证再动手"的本地化落地。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

# 回执必备字段：缺任一即"回执不完整"，现场副作用范围不可判定
RECEIPT_FIELDS = ("run_id", "started_at", "ended_at", "exit_code", "events_lines", "stderr_tail")
# 关键产出件快照清单（对齐真实项目布局；缺≠错，只说明跑到哪一步）
EXPECTED = (
    ("G1 程序清单", "programs.json"),
    ("项目档案摘要", "project_profile/project_brief.md"),
    ("统一问题记录", "analysis/issues.json"),
    ("义务清单", "analysis/obligation.jsonl"),
    ("事实库", "analysis/facts.jsonl"),
    ("人工接续笔记", "_resume.md"),
)
EXPECTED_DIRS = (
    ("段报告", "analysis/lane-reports"),
    ("底稿", "analysis/S7"),
    ("子任务现场", "analysis/jobs"),
    ("心跳", "analysis/_heartbeat"),
)


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def receipt_dirs(project: Path, extra: list[str] | None = None) -> list[Path]:
    """回执可能在两处：项目目录下，或跑批 cwd（仓库根/worktree 根）下。

    实测：blind5 活体的 22 份回执全在 worktree 根的 pi_runs/，项目目录里一份都没有——
    只扫项目目录就会得出"未找到回执"的假结论，进而误判死因。故与 run_watchdog.scan_death_receipts
    同款双侧扫描，并允许 --extra-dirs 补目录。"""
    cands = [project / "pi_runs", project.parent / "pi_runs", Path.cwd() / "pi_runs"]
    cands += [Path(d) / "pi_runs" for d in (extra or [])]
    cands += [Path(d) for d in (extra or [])]
    seen: set[Path] = set()
    out: list[Path] = []
    for c in cands:
        try:
            rc = c.resolve()
        except OSError:
            continue
        if rc.is_dir() and rc not in seen:
            seen.add(rc)
            out.append(c)
    return out


def load_receipts(project: Path, extra: list[str] | None = None) -> list[dict]:
    """读 pi_runs/*_exit.json（pi_driver 的死留痕回执），返回按 ended_at 倒序。

    两个纪律（都是实测踩出来的）：
      ① 就近优先：项目下 → 项目父目录（worktree 根）→ --extra-dirs → cwd。
         实测：在仓库根跑命令分析 worktree 里的项目时，cwd/pi_runs 里同名 run 的回执
         会顶掉项目自己那份，把别处的死因安到这个项目头上（跨归因）。
      ② 同 run_id 只留最近的一份，被顶掉的记在 _also_in，人读记录会明说。"""
    dirs = receipt_dirs(project, extra)
    prio: dict[str, int] = {}
    for i, d in enumerate(dirs):
        try:
            prio[str(d.resolve())] = i
        except OSError:
            prio[str(d)] = i
    files: list[tuple[int, Path]] = []
    for d in dirs:
        try:
            key = str(d.resolve())
        except OSError:
            key = str(d)
        files += [(prio.get(key, 99), f) for f in sorted(d.glob("*_exit.json"), key=str)]
    files.sort(key=lambda x: (x[0], str(x[1])))

    out: list[dict] = []
    by_run: dict[str, dict] = {}
    for _pr, f in files:
        try:
            r = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as e:
            # _file/_dir 语义必须与下面成功分支一致（只存文件名+所在目录），
            # 否则人读记录会印出 `pi_runs/C:\...\run.json` 这种双重路径（反例测试抓到的）
            out.append({"_file": f.name, "_dir": str(f.parent), "_parse_error": str(e)})
            continue
        if not isinstance(r, dict):
            continue
        r["_file"] = f.name
        r["_dir"] = str(f.parent)          # 回执在哪个 pi_runs（项目下还是 cwd 下）
        rid = str(r.get("run_id") or "")
        if rid and rid in by_run:
            by_run[rid].setdefault("_also_in", []).append(str(f.parent))
            continue
        if rid:
            by_run[rid] = r
        out.append(r)
    out.sort(key=lambda r: str(r.get("ended_at") or ""), reverse=True)
    return out


def receipt_gaps(r: dict) -> list[str]:
    """回执不完整的具体缺口（验收要求：不完整必须明说不完整，不得默认"正常死亡"）。"""
    gaps = []
    if r.get("_parse_error"):
        return [f"回执 JSON 解析失败：{r['_parse_error']}"]
    for k in RECEIPT_FIELDS:
        if k not in r or r.get(k) in (None, ""):
            gaps.append(f"缺 {k}")
    if r.get("exit_code") is None and not r.get("launch_error"):
        gaps.append("exit_code 为空且无 launch_error（既不是正常退出也没记启动失败）")
    return gaps


def death_kind(r: dict) -> str:
    if r.get("_parse_error"):
        return "回执不可读"
    if r.get("launch_error"):
        return f"启动失败（{r['launch_error']}）"
    if r.get("timed_out") or r.get("exit_code") == 124:
        return "超时被杀（副作用范围未知）"
    code = r.get("exit_code")
    if code == 0:
        return "正常退出（exit 0）"
    if code is None:
        return "状态不明"
    return f"异常退出（exit {code}）"


def job_unknowns(project: Path, limit: int = 40) -> list[dict]:
    """analysis/jobs/**/state.json 里状态不明的子任务（与 run_watchdog 同一判据）。"""
    jobs = project / "analysis" / "jobs"
    out = []
    if not jobs.is_dir():
        return out
    for f in sorted(jobs.rglob("state.json"))[:500]:
        try:
            s = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            out.append({"path": str(f.relative_to(project)), "why": "state.json 不可读"})
            continue
        if not isinstance(s, dict):
            continue
        st = str(s.get("status") or s.get("execution") or "")
        if st.lower() in ("unknown", ""):
            out.append({"path": str(f.relative_to(project)).replace("\\", "/"),
                        "why": f"status/execution={st or '空'}（状态不明）",
                        "agent": s.get("agent") or s.get("name") or "-"})
        if len(out) >= limit:
            break
    return out


def heartbeats(project: Path, stale_min: int) -> list[dict]:
    """analysis/_heartbeat/*.txt：谁最后活着、静默多久。"""
    hb = project / "analysis" / "_heartbeat"
    out = []
    if not hb.is_dir():
        return out
    ref = datetime.now()
    for f in sorted(hb.glob("*.txt")):
        try:
            age = (ref - datetime.fromtimestamp(f.stat().st_mtime)).total_seconds() / 60
            tail = f.read_text(encoding="utf-8", errors="replace").strip().splitlines()[-1:] or [""]
        except OSError:
            continue
        out.append({"lane": f.stem, "age_min": round(age, 1), "tail": tail[0][:120],
                    "stale": age > stale_min})
    out.sort(key=lambda x: x["age_min"])
    return out


def watchdog_notes(project: Path, extra: list[str] | None = None) -> list[str]:
    """复用 run_watchdog.scan_death_receipts（同一判据，不另写一套；两侧目录一起扫）。"""
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import run_watchdog  # noqa: PLC0415
        dirs = list(extra or [])
        if project.parent not in [Path(d) for d in dirs]:
            dirs.append(str(project.parent))
        return list(run_watchdog.scan_death_receipts(project, dirs) or [])
    except Exception as e:  # noqa: BLE001
        return [f"（无法调用 run_watchdog.scan_death_receipts：{type(e).__name__}: {e}）"]


def artifact_snapshot(project: Path) -> list[dict]:
    rows = []
    for label, rel in EXPECTED:
        p = project / rel
        rows.append({"label": label, "path": rel, "kind": "file",
                     "state": "在" if p.is_file() else "缺",
                     "detail": f"{p.stat().st_size:,} B" if p.is_file() else ""})
    for label, rel in EXPECTED_DIRS:
        p = project / rel
        n = sum(1 for _ in p.iterdir()) if p.is_dir() else 0
        rows.append({"label": label, "path": rel, "kind": "dir",
                     "state": f"{n} 件" if p.is_dir() else "缺", "detail": ""})
    return rows


def git_dirty(project: Path, limit: int = 30) -> tuple[list[str], str]:
    """项目内未提交件（未提交=断点复活时可能丢的东西）。"""
    try:
        done = subprocess.run(["git", "status", "--porcelain", "--", str(project.resolve())],
                              capture_output=True, text=True, encoding="utf-8", errors="replace",
                              cwd=str(project.resolve()), timeout=60)
    except (OSError, subprocess.SubprocessError) as e:
        return [], f"git 不可用：{type(e).__name__}: {e}"
    if done.returncode != 0:
        return [], f"git status 失败：{(done.stderr or '').strip()[:160]}"
    lines = [x for x in (done.stdout or "").splitlines() if x.strip()]
    return lines[:limit], (f"（另有 {len(lines) - limit} 条未列出）" if len(lines) > limit else "")


def next_steps(receipt: dict | None, gaps: list[str], unknowns: list[dict],
               hbs: list[dict], notes: list[str]) -> list[str]:
    """机械可给的下一步（只给判据明确的；需要业务判断的交人）。"""
    out = []
    if notes or unknowns:
        out.append("**禁止自动续跑**：现场有状态不明件（回执超时/启动失败，或 jobs 状态 unknown），"
                   "副作用范围未知，重跑有双开/脏写风险。先人工确认这些件写到哪一步。")
    if receipt is None:
        out.append("找不到该 run 的回执：可能是 run_id 写错、回执目录被清，或跑批从未启动成功。"
                   "先用 --latest N 看最近回执，再决定是否重派。")
    elif gaps:
        out.append(f"回执不完整（{'、'.join(gaps)}）：不能据此判定死因，需查 _watchdog.log 与 stdout/stderr 原件。")
    elif str(receipt.get("stderr_tail") or "").strip() == "Connection error.":
        out.append("stderr_tail=Connection error. → 模型通道断档（VPN 掉线）特征，不是 agent 故障。"
                   "等通道恢复后由看门狗探路闸续跑，不要手工重试烧预算。")
    stale = [h for h in hbs if h["stale"]]
    if stale:
        out.append("心跳已静默的 lane：" + "、".join(f"{h['lane']}（{h['age_min']} 分钟）" for h in stale[:8])
                   + " → 视为已死，接续时从这些 lane 的最后产出往下查。")
    alive = [h for h in hbs if not h["stale"]]
    if alive:
        out.append("仍在跳的 lane：" + "、".join(f"{h['lane']}（{h['age_min']} 分钟前）" for h in alive[:8])
                   + " → 别对这些 lane 重派，先等或先看它们的心跳尾行。")
    if not out:
        out.append("现场无阻断特征：可按 _resume.md 的接续计划继续，但接续决策仍归人。")
    return out


def render_md(project: Path, run_id: str, receipt: dict | None, gaps: list[str],
              unknowns: list[dict], hbs: list[dict], notes: list[str],
              snap: list[dict], dirty: list[str], dirty_more: str,
              steps: list[str], all_receipts: list[dict], hb_limit: int = 12) -> str:
    L = [f"# 事故现场记录 · {run_id}", "",
         f"- 项目：`{project}`", f"- 生成时间：{now()}",
         "- 生成方式：`tools/repair_memory.py` 自动取证（只读现场件，未改动任何文件）",
         "- 性质：**现场快照，不是结论**。接续/重跑决策归人；本记录不构成「可以安全重跑」的判断。", ""]

    L += ["## 1. 死亡回执", ""]
    if receipt:
        # 只有回执既不在项目下、也不在项目父目录（worktree 根）下时才警告：
        # 那两处是正常位置，对它们报警会把人训练成忽略警告
        _near = {str((project / 'pi_runs').resolve()), str((project.parent / 'pi_runs').resolve())}
        _far = bool(receipt.get('_dir')) and receipt['_dir'] not in _near
        L += [f"- 回执文件：`{receipt.get('_dir', 'pi_runs')}/{receipt.get('_file')}`"
              + ("（**不在项目下也不在 worktree 根下**，来自跑批 cwd 那一侧；跨项目时注意别误归因）"
                 if _far else ""),
              f"- run_id：{receipt.get('run_id', '-')}｜name：{receipt.get('name', '-')}",
              f"- 起：{receipt.get('started_at', '-')}｜止：{receipt.get('ended_at', '-')}",
              f"- 死法：**{death_kind(receipt)}**",
              f"- exit_code：{receipt.get('exit_code')}｜timed_out：{receipt.get('timed_out')}"
              f"｜timeout_min：{receipt.get('timeout_min')}",
              f"- 事件行数：{receipt.get('events_lines')}｜cmds 行数：{receipt.get('cmds_lines')}",
              f"- stderr 尾部：`{str(receipt.get('stderr_tail') or '')[:200]}`",
              f"- 回执完整性：{'**不完整** — ' + '、'.join(gaps) if gaps else '完整'}",
              *(["- 同名 run 的回执也出现在：" + "、".join(f"`{d}`" for d in receipt.get("_also_in", []))
                 + "（已按就近优先取上面那份；跨目录同名 run 需人确认是不是同一次跑批）"]
                if receipt.get("_also_in") else []), ""]
    else:
        L += ["- **未找到该 run 的回执**（pi_runs/*_exit.json 里没有匹配的 run_id）。", ""]

    L += ["## 2. 状态不明件（副作用范围未知）", ""]
    if notes:
        L += ["看门狗判据（run_watchdog.scan_death_receipts）："] + [f"- {n}" for n in notes] + [""]
    if unknowns:
        L += ["子任务 state.json 状态不明："] + \
             [f"- `{u['path']}`｜agent={u.get('agent', '-')}｜{u['why']}" for u in unknowns] + [""]
    if not notes and not unknowns:
        L += ["- 无（现场无状态不明件）", ""]

    L += ["## 3. 心跳（谁最后活着）", ""]
    if hbs:
        L += ["| lane | 静默（分钟） | 心跳尾行 |", "|---|---|---|"]
        L += [f"| {h['lane']} | {h['age_min']}{'（已静默）' if h['stale'] else ''} | {h['tail']} |"
              for h in hbs[:hb_limit]]
        if len(hbs) > hb_limit:
            L += [f"（另有 {len(hbs) - hb_limit} 条更早的心跳未列出，完整表见机读版；"
                  f"静默共 {sum(1 for h in hbs if h['stale'])}/{len(hbs)} 条）"]
        L += [""]
    else:
        L += ["- 无 analysis/_heartbeat/*.txt（该项目未启用心跳，或副本未含）", ""]

    L += ["## 4. 关键产出件快照", "",
          "> 只报在不在，不判对错。缺≠错：可能这一段本来就还没跑到。", "",
          "| 件 | 路径 | 状态 |", "|---|---|---|"]
    L += [f"| {r['label']} | `{r['path']}` | {r['state']} {r['detail']} |" for r in snap]
    L += [""]

    L += ["## 5. 未提交件（断点复活时可能丢的）", ""]
    L += ([f"- `{d.strip()}`" for d in dirty] + ([dirty_more] if dirty_more else []) + [""]) if dirty \
        else ["- 项目内无未提交改动", ""]

    L += ["## 6. 下一步（机械可给的判据）", ""] + [f"{i}. {s}" for i, s in enumerate(steps, 1)] + [""]

    if all_receipts:
        L += ["## 7. 最近回执一览（供确认 run_id）", "",
              "| run_id | 止 | 死法 | 事件行 |", "|---|---|---|---|"]
        L += [f"| {r.get('run_id', '-')} | {r.get('ended_at', '-')} | {death_kind(r)} | {r.get('events_lines', '-')} |"
              for r in all_receipts[:10]]
        L += [""]
    return "\n".join(L)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="跑批死亡现场自动取证 → analysis/_repair/<run_id>.md（只读现场件）")
    ap.add_argument("project", help="审计项目目录（如 p0_pilot_blind5）")
    ap.add_argument("--run-id", default=None, help="要取证的 run_id（不给则用 --latest 的最近一条）")
    ap.add_argument("--latest", type=int, default=1, help="不带 --run-id 时取最近 N 条回执里最新那条（默认 1）")
    ap.add_argument("--out", default=None, help="输出目录（默认 <project>/analysis/_repair）")
    ap.add_argument("--stale-min", type=int, default=30, help="心跳静默判定阈值（分钟，默认 30）")
    ap.add_argument("--extra-dirs", nargs="*", default=None,
                    help="额外的回执搜索目录（worktree 根/仓库根；默认已含项目父目录与 cwd）")
    ap.add_argument("--hb-limit", type=int, default=12,
                    help="人读记录里心跳表最多列几条（按最近跳动排序，默认 12；完整表在机读版）")
    ap.add_argument("--dry-run", action="store_true", help="只打印不落盘（活体项目务必先用这个）")
    ap.add_argument("--json", default=None, help="另存机读 JSON 到该路径")
    a = ap.parse_args(argv)

    project = Path(a.project)
    if not project.is_dir():
        print(f"[repair] 项目目录不存在：{project}", file=sys.stderr)
        return 2

    receipts = load_receipts(project, a.extra_dirs)
    receipt = None
    if a.run_id:
        receipt = next((r for r in receipts if str(r.get("run_id")) == a.run_id), None)
        run_id = a.run_id
    else:
        receipt = receipts[0] if receipts else None
        run_id = str(receipt.get("run_id")) if receipt else f"no-receipt-{datetime.now():%Y%m%d-%H%M%S}"
    gaps = receipt_gaps(receipt) if receipt else ["未找到回执"]
    unknowns = job_unknowns(project)
    hbs = heartbeats(project, a.stale_min)
    notes = watchdog_notes(project, a.extra_dirs)
    snap = artifact_snapshot(project)
    dirty, dirty_more = git_dirty(project)
    steps = next_steps(receipt, gaps, unknowns, hbs, notes)

    md = render_md(project, run_id, receipt, gaps, unknowns, hbs, notes, snap, dirty, dirty_more,
                   steps, receipts, a.hb_limit)
    machine = {"run_id": run_id, "generated_at": now(), "project": str(project),
               "receipt": receipt, "receipt_gaps": gaps, "death_kind": death_kind(receipt) if receipt else "无回执",
               "job_unknowns": unknowns, "heartbeats": hbs, "watchdog_notes": notes,
               "artifacts": snap, "git_dirty_count": len(dirty), "next_steps": steps}

    if a.dry_run:
        print(md)
        print(f"[repair] --dry-run：未落盘。阻断特征 {len(notes) + len(unknowns)} 项｜"
              f"心跳 {len(hbs)} 条（静默 {sum(1 for h in hbs if h['stale'])}）｜未提交 {len(dirty)} 件",
              file=sys.stderr)
        return 0

    out_dir = Path(a.out) if a.out else project / "analysis" / "_repair"
    out_dir.mkdir(parents=True, exist_ok=True)
    safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in run_id)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    md_path = out_dir / f"现场记录_{safe}_{stamp}.md"
    md_path.write_text(md, encoding="utf-8")
    js_path = Path(a.json) if a.json else out_dir / f"现场记录_{safe}_{stamp}.json"
    js_path.write_text(json.dumps(machine, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"[repair] 现场记录已落盘：{md_path}")
    print(f"[repair] 机读版：{js_path}")
    print(f"[repair] 死法={machine['death_kind']}｜回执缺口={len(gaps)}｜状态不明件={len(notes) + len(unknowns)}"
          f"｜心跳静默={sum(1 for h in hbs if h['stale'])}/{len(hbs)}｜未提交={len(dirty)}")
    print("[repair] 本工具只取证不续跑：接续决策归人（见记录第 6 节）。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
