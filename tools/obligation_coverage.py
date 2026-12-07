# -*- coding: utf-8 -*-
"""obligation_coverage.py — 义务／程序／证据三方闭环对账（P1-④）。

它解决什么问题（实测缺口，不是设想）：
  coverage_check.py 回答的是"程序覆盖率"——G1 清单里的程序跑了几条。但审计要交代的是
  **义务闭环**：合同/制度拆出来的每一条义务，有没有挂到程序上、程序有没有真执行、
  执行有没有留下证据、判了异常的有没有真挂上台账编号。程序覆盖率 100% 也可能义务闭环 0%
  （跑的程序与义务无关），反之义务行写着"已核查-无异常"却拿不出一件证据——
  后者就是最危险的静默灰错：措辞已经收了口，凭据不存在。
  blind5 现状实测：obligation.jsonl 尚未产出（S2 阶段），programs.json 5 条，
  而 程序执行登记表.jsonl 的 id 是 F-重复付款／G-红冲重建 这一套，与 G1 清单 id
  （管理架构及权责设置-1）根本不同名——三方三套命名空间，机械对不上。
  这类"对不上"本身就是必须报出来的事实，不是靠猜匹配糊过去。

口径纪律：
  ① 程序侧一律复用 coverage_check 的 load_programs/load_executed/scan_evidence/execution_status
     （含 entity 粒度维度：granularity=entity 程序证据 xlsx 无非空实体名列即「执行但粒度不足」，
     不计已执行、不计闭环），不另写一套判定，避免"覆盖率"与"闭环率"两个工具说法打架；
  ② 义务清单缺位时明确降级为两方对账（程序↔登记↔证据），并把"义务侧缺位"写在报告首行，
     绝不用程序覆盖率冒充义务闭环率；
  ③ id 对不上就报"对不上"，列出两边的 id 各是什么，交人确认映射，不做模糊猜测匹配。

红线：只出对账结果与缺口清单。不定性、不判合规、不改 obligation.jsonl／issues.json／登记表。

用法：
  python tools/obligation_coverage.py p0_pilot_blind5 --dry-run
  python tools/obligation_coverage.py <project> --programs programs.json \
       --register 程序执行登记表.jsonl --evidence-dirs analysis verification
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")

HERE = Path(__file__).resolve().parent

# 复用 coverage_check 的程序侧口径（同一套判定，两处说法不会打架）
_spec = importlib.util.spec_from_file_location("coverage_check_reused", HERE / "coverage_check.py")
CC = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(CC)

STATUS_UNCHECKED = "未核查"
STATUS_OK = "已核查-无异常"
STATUS_ISSUE = "已核查-异常"
LEDGER_ID_RE = re.compile(r'\b([A-Z]{1,5}[-_]?\d{1,6})\b')


def load_obligations(project: Path, path: Path | None) -> tuple[list[dict], list[str]]:
    """读 obligation.jsonl。返回 (义务行, 问题列表)；文件不存在 → ([], [缺位说明])。"""
    p = path or project / "analysis" / "obligation.jsonl"
    if not p.is_file():
        return [], [f"义务清单缺位：{p} 不存在（该段还没跑到，或 contract-analyst 未产出）"]
    rows, problems = [], []
    for i, line in enumerate(p.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
        if not line.strip():
            continue
        try:
            r = json.loads(line)
        except json.JSONDecodeError as e:
            problems.append(f"义务清单第 {i} 行 JSON 解析失败：{e}")
            continue
        if isinstance(r, dict):
            r.setdefault("_line", i)
            rows.append(r)
    if not rows:
        problems.append(f"义务清单存在但无有效记录：{p}")
    return rows, problems


def discover_register(project: Path) -> Path | None:
    """自动找执行登记表（*登记*.jsonl / *登记*.json），项目根与 analysis/ 都找。"""
    for base in (project, project / "analysis"):
        if not base.is_dir():
            continue
        for pat in ("*登记*.jsonl", "*登记*.json"):
            hits = sorted(base.glob(pat))
            if hits:
                return hits[0]
    return None


def program_side(project: Path, programs_path: Path, register_path: Path | None,
                 ev_dirs: list[Path]) -> tuple[dict, dict, dict, list[str]]:
    """程序侧三方状态（复用 coverage_check）。返回 (程序表, 登记表, 证据命中, 问题)。"""
    problems: list[str] = []
    try:
        progs = CC.load_programs(programs_path)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        return {}, {}, {}, [f"程序清单读不了（{programs_path}）：{e}"]
    executed = {}
    if register_path and register_path.is_file():
        try:
            executed = CC.load_executed(register_path)
        except (OSError, ValueError) as e:
            problems.append(f"执行登记表读不了（{register_path}）：{e}")
    else:
        problems.append("执行登记表缺位：无法认定任何程序\"已执行\"（coverage_check 只认显式登记）")
    try:
        ev_hits = CC.scan_evidence([str(d) for d in ev_dirs], progs) or {}
    except Exception as e:  # noqa: BLE001
        problems.append(f"证据目录扫描失败：{type(e).__name__}: {e}")
        ev_hits = {}
    pmap = {}
    for p in progs:
        pid = str(p.get("id", "")).strip()
        gran = CC.program_granularity(p)
        st, loc, how = CC.execution_status(pid, executed, ev_hits, granularity=gran)
        pmap[pid] = {"status": st, "location": loc, "method": how,
                     "类别": str(p.get("类别", "")).strip(),
                     "事项名称": str(p.get("事项名称", "")).strip(),
                     "granularity": gran, "粒度": CC.granularity_label(gran, st)}
    return pmap, executed, ev_hits, problems


def namespace_mismatch(pmap: dict, executed: dict) -> list[str]:
    """登记表 id 与 G1 清单 id 不同名时如实报出（blind5 实测就是这种）。"""
    if not executed or not pmap:
        return []
    pids = {k.casefold() for k in pmap}
    orphan = [k for k in executed if k.casefold() not in pids]
    if not orphan:
        return []
    return [f"命名空间错配：登记表有 {len(orphan)}/{len(executed)} 个 id 不在 G1 程序清单里"
            f"（如 {'、'.join(orphan[:5])}）；清单 id 形如 {'、'.join(list(pmap)[:2])}。"
            "机械无法对齐，需人确认映射表——在此之前\"闭环率\"只能按可对齐部分计算，不能当全量结论。"]


def ledger_ids_present(project: Path) -> set[str]:
    """现场件里能搜到的台账/问题编号集合（issues.json 全文 + 异常台账文件名）。"""
    ids: set[str] = set()
    ij = project / "analysis" / "issues.json"
    if ij.is_file():
        try:
            ids |= set(LEDGER_ID_RE.findall(ij.read_text(encoding="utf-8", errors="replace")))
        except OSError:
            pass
    for base in (project / "analysis", project / "verification"):
        if base.is_dir():
            for f in base.rglob("*异常台账*"):
                ids |= set(LEDGER_ID_RE.findall(f.name))
    return ids


def reconcile_obligation(ob: dict, pmap: dict, ledger_ids: set[str]) -> dict:
    """单条义务的闭环判定。返回一行对账记录（含 red/yellow 与理由）。"""
    oid = str(ob.get("obligation_id") or f"第{ob.get('_line', '?')}行")
    status = str(ob.get("status") or "").strip()
    refs = [str(x).strip() for x in (ob.get("check_refs") or []) if str(x).strip()]
    pids = {k.casefold(): k for k in pmap}
    matched = [pids[r.casefold()] for r in refs if r.casefold() in pids]
    unresolved = [r for r in refs if r.casefold() not in pids]
    prog_states = {m: pmap[m]["status"] for m in matched}
    executed_ok = [m for m, s in prog_states.items() if s == "已执行"]
    computable = ob.get("computable") or []
    quote = ((ob.get("clause_ref") or {}).get("quote") or "")

    red, yellow = [], []
    # ① 最危险的一类：措辞已收口，凭据不存在
    if STATUS_OK in status and not executed_ok:
        red.append(f"status=「{status}」但没有一条挂接程序被登记为已执行"
                   + (f"（挂接程序状态：{prog_states}）" if prog_states else "（且无可对齐的挂接程序）")
                   + "——无凭据的\"已核查\"")
    # ② 判了异常却挂空号
    if STATUS_ISSUE in status:
        ids = [x for x in LEDGER_ID_RE.findall(status)]
        missing = [x for x in ids if x not in ledger_ids]
        if not ids:
            red.append(f"status=「{status}」但状态里没写台账编号，无法追到异常记录")
        elif missing:
            red.append(f"status 挂的台账编号 {'、'.join(missing)} 在现场件（issues.json／异常台账文件名）里搜不到")
    # ③ 义务没挂程序号
    if not refs or any("待设计" in r for r in refs):
        yellow.append("check_refs 为空或标「待设计」——义务没挂到程序库，闭环无从谈起"
                      "（playbook 要求无适用程序时入 open_questions）")
    elif unresolved:
        yellow.append(f"check_refs 里的 {'、'.join(unresolved)} 不在 G1 程序清单 id 中"
                      "（义务挂的是 §3.4 程序库编号，清单用的是事项 id——两套命名，需人确认映射）")
    # ④ 可机械核的义务还没核
    if computable and STATUS_UNCHECKED in status:
        yellow.append(f"含 {len(computable)} 项 computable（可机械重算）但 status 仍是「{status}」")
    # ⑤ 原文依据缺失（qa 检查表第 12 项也管，此处只作为闭环前置提示）
    if len(str(quote).strip()) < 15:
        yellow.append("clause_ref.quote 缺失或不足 15 字——义务行自身凭据不全（详见 qa 检查表第 12 项）")

    # 闭环＝义务真的销了账（status 已进入已核查档）＋挂接程序被登记为已执行＋无红项。
    # 只看"程序跑了"不算闭环：实测首版就把 status=未核查 的义务算成闭环，报出 100% 闭环率——
    # 程序跑完但义务行没人销账，恰恰是要暴露的缺口，不是成绩。
    checked = (STATUS_OK in status) or (STATUS_ISSUE in status)
    if not checked and executed_ok:
        yellow.append(f"挂接程序 {'、'.join(executed_ok)} 已登记执行，但义务行 status 仍是「{status}」"
                      "——程序跑了、义务没销账")
    closed = checked and bool(executed_ok) and not red
    return {"obligation_id": oid, "status": status or "（空）", "check_refs": refs,
            "matched_programs": matched, "program_states": prog_states,
            "unresolved_refs": unresolved, "computable_n": len(computable),
            "closed": closed, "red": red, "yellow": yellow,
            "modality": str(ob.get("modality") or "-"),
            "bearer": str(ob.get("bearer") or "-"),
            "contract": str((ob.get("contract_id") or {}).get("a_key") or "-")}


def render_md(project: Path, rows: list[dict], pmap: dict, executed: dict,
              problems: list[str], degraded: bool, reg_path: Path | None,
              prog_path: Path) -> str:
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    total = len(rows)
    closed = sum(1 for r in rows if r["closed"])
    reds = [r for r in rows if r["red"]]
    yel = [r for r in rows if r["yellow"] and not r["red"]]
    L = [f"# 义务闭环对账 · {project.name}", "",
         f"- 生成时间：{ts}｜工具：`tools/obligation_coverage.py`（只读对账，不改任何现场件）",
         f"- 程序清单：`{prog_path}`（{len(pmap)} 条）｜执行登记表："
         f"{'`' + str(reg_path) + '`' if reg_path else '**缺位**'}（{len(executed)} 条登记）",
         f"- 模式：{'**降级（两方对账）** — 义务清单缺位，程序覆盖率≠义务闭环率，本报告不给闭环率'
                    if degraded else f'三方对账 — 义务 {total} 条，闭环 {closed} 条（{closed / total:.1%}）'
                    if total else '三方对账 — 义务清单为空'}",
         "- 性质：对账结果与缺口清单，**不含定性**；红/黄只表示\"链条断在哪\"，是否成问题归人判（G4）。", ""]

    if problems:
        L += ["## 0. 数据侧问题（先处理这些，否则下面的数字没意义）", ""] + \
             [f"- {p}" for p in problems] + [""]

    if not degraded and total:
        L += ["## 1. 闭环率", "",
              f"- 义务总数：**{total}**｜闭环（挂接程序已登记执行且无红项）：**{closed}**"
              f"｜闭环率：**{closed / total:.1%}**",
              f"- 红项（链条断且措辞已收口，最高优先）：**{len(reds)}** 条",
              f"- 黄项（链条不全，需补挂/补证）：**{len(yel)}** 条",
              f"- status 分布：" + "、".join(f"{k}={v}" for k, v in
                                             sorted({s: sum(1 for r in rows if r['status'] == s)
                                                     for s in {r['status'] for r in rows}}.items())) + ""]

    if reds:
        L += ["## 2. 红项逐条（措辞强于凭据）", "",
              "| 义务号 | status | 挂接程序 | 断在哪 |", "|---|---|---|---|"]
        L += [f"| {r['obligation_id']} | {r['status']} | {'、'.join(r['matched_programs']) or '（无）'} | "
              f"{'；'.join(r['red'])} |" for r in reds]
        L += [""]
    if yel:
        L += ["## 3. 黄项逐条（链条不全）", "",
              "| 义务号 | status | 挂接程序 | 缺什么 |", "|---|---|---|---|"]
        L += [f"| {r['obligation_id']} | {r['status']} | {'、'.join(r['matched_programs']) or '（无）'} | "
              f"{'；'.join(r['yellow'])} |" for r in yel]
        L += [""]

    L += ["## 4. 程序侧状态（coverage_check 同口径）", "",
          "| 程序 id | 类别 | 粒度 | 状态 | 认定方式 | 证据/位置 |", "|---|---|---|---|---|---|"]
    L += [f"| {pid} | {v['类别']} | {v['粒度']} | {v['status']} | {v['method'] or '-'} | {(v['location'] or '-')[:80]} |"
          for pid, v in sorted(pmap.items(), key=lambda kv: kv[1]['status'])]
    L += [""]

    if executed:
        orph = [k for k in executed if k.casefold() not in {p.casefold() for p in pmap}]
        if orph:
            L += ["## 5. 登记表里对不上清单的 id", "",
                  "> 这些登记不是没用，只是**机械无法归到 G1 程序**；需人确认映射后才能真正计入闭环。", ""] + \
                 [f"- `{k}`｜status={executed[k].get('status', '-')}｜evidence="
                  f"{str(executed[k].get('evidence', ''))[:90]}" for k in orph] + [""]
    L += ["## 附：口径说明", "",
          "- **闭环**＝义务挂到程序（id 可对齐）＋该程序在执行登记表里被认定为「已执行」＋无红项。",
          "- 「已执行」的认定完全沿用 coverage_check：登记的证据文件必须真实存在且非空；"
          "文件名启发命中的只算「待核验」，不计闭环。",
          "- entity 档程序（programs.json 声明 granularity=entity）还须证据 xlsx 含非空实体名列，"
          "否则记「执行但粒度不足」（粒度栏单独列出），不计已执行、不计闭环；aggregate 档不受影响。",
          "- 义务侧缺位时本报告只给程序侧状态，**不给闭环率**——用程序覆盖率冒充义务闭环率是本工具明确拒绝的事。", ""]
    return "\n".join(L)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="义务／程序／证据三方闭环对账（只读，不定性）")
    ap.add_argument("project", help="审计项目目录")
    ap.add_argument("--programs", default=None, help="G1 程序清单（默认 <project>/programs.json）")
    ap.add_argument("--register", default=None, help="程序执行登记表（默认自动找 *登记*.json[l]）")
    ap.add_argument("--obligations", default=None, help="义务清单（默认 <project>/analysis/obligation.jsonl）")
    ap.add_argument("--evidence-dirs", nargs="*", default=None,
                    help="证据扫描目录（默认 <project>/analysis 与 <project>/verification）")
    ap.add_argument("--out", default=None, help="输出目录（默认 <project>/analysis）")
    ap.add_argument("--dry-run", action="store_true", help="只打印不落盘")
    a = ap.parse_args(argv)

    project = Path(a.project)
    if not project.is_dir():
        print(f"[obligation] 项目目录不存在：{project}", file=sys.stderr)
        return 2
    prog_path = Path(a.programs) if a.programs else project / "programs.json"
    reg_path = Path(a.register) if a.register else discover_register(project)
    ev_dirs = [Path(d) for d in a.evidence_dirs] if a.evidence_dirs else \
        [project / "analysis", project / "verification"]

    obligations, problems = load_obligations(project, Path(a.obligations) if a.obligations else None)
    pmap, executed, _ev, p2 = program_side(project, prog_path, reg_path, ev_dirs)
    problems += p2
    problems += namespace_mismatch(pmap, executed)
    degraded = not obligations

    ledger_ids = ledger_ids_present(project)
    rows = [reconcile_obligation(ob, pmap, ledger_ids) for ob in obligations]
    md = render_md(project, rows, pmap, executed, problems, degraded, reg_path, prog_path)
    reds = sum(1 for r in rows if r["red"])
    closed = sum(1 for r in rows if r["closed"])

    if a.dry_run:
        print(md)
        print(f"[obligation] --dry-run：未落盘。模式={'降级两方' if degraded else '三方'}｜"
              f"义务 {len(rows)}｜闭环 {closed}｜红 {reds}｜程序 {len(pmap)}｜登记 {len(executed)}",
              file=sys.stderr)
        return 0

    out_dir = Path(a.out) if a.out else project / "analysis"
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    md_path = out_dir / f"义务闭环对账_{stamp}.md"
    md_path.write_text(md, encoding="utf-8")
    jl_path = out_dir / f"义务闭环对账_{stamp}.jsonl"
    with jl_path.open("w", encoding="utf-8", newline="\n") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + "\n")
    print(f"[obligation] 对账报告：{md_path}")
    print(f"[obligation] 机读逐条：{jl_path}")
    print(f"[obligation] 模式={'降级（义务清单缺位，不给闭环率）' if degraded else '三方'}｜"
          f"义务 {len(rows)}｜闭环 {closed}"
          f"{'（%.1f%%）' % (100 * closed / len(rows)) if rows else ''}｜红 {reds}｜"
          f"程序 {len(pmap)}｜登记 {len(executed)}｜数据侧问题 {len(problems)}")
    print("[obligation] 本工具只出对账与缺口，不定性：红/黄是否成问题归人判（G4）。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
