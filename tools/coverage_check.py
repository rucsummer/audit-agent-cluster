# -*- coding: utf-8 -*-
"""程序覆盖率自检（兜底机制：playbook §1.3 协作契约、qa-gatekeeper checklist 第 11 条）。

读 G1 确认的程序清单（programs.json，类别=【必须履行】者为适用程序）+ 项目证据目录，
输出"适用程序 vs 已执行程序"覆盖率报告；缺口清单 = 自动补跑队列。

执行认定：
  ① 显式登记：--executed 支持 JSON/JSONL/TXT；记录含 id、evidence 文件路径，
     可另列 date/sheet/rows。只有证据文件存在且非空才计已执行；裸 id 或无效证据待补证。
  ② 文件名启发：--evidence-dirs 按程序 id / 事项名称检索，仅标待核验，不计已执行。
     文件存在性不等于证据内容充分性，内容与片段仍须 gatekeeper 核验。
  ③ 粒度维度（P1-8②）：程序条目可声明 granularity: "entity"（缺省 aggregate）。
     entity 档程序的证据须为 xlsx 且任一 sheet 实体名列（列头含 户/商户/品牌/表号/
     合同/姓名/名称/编号 之一）非空行数 > 0，否则记「执行但粒度不足」、不计覆盖；
     粒度结果单独一栏输出，不进覆盖率数字。aggregate 档行为完全不变。

退出码：覆盖率 ≥ --threshold（默认 0.90）→ 0；否则 → 1（qa-gatekeeper fail 信号）。
用法：
  python tools/coverage_check.py --programs programs.json \
      --evidence-dirs p0_pilot/analysis --executed 程序执行登记表.json \
      -o p0_pilot/analysis/覆盖率报告.xlsx
"""
import sys, os, re, json, argparse
from pathlib import Path
import pandas as pd
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill, Alignment
from openpyxl.utils import get_column_letter

F_TITLE = Font(bold=True, size=13, color="1F4E79")
F_H2 = Font(bold=True, size=11, color="1F4E79")
F_NOTE = Font(size=9, color="595959", italic=True)
F_HDRW = Font(bold=True, size=10, color="FFFFFF")
FILL_HDR = PatternFill("solid", fgColor="1F4E79")
WRAP = Alignment(wrap_text=True, vertical="top")

STOPWORDS = set("的及与或在为对是否和等其该有未不".split())
STOPWORDS |= {"管理", "核查", "检查", "审计", "情况", "相关", "专项"}

# entity 档程序（programs.json 可选 granularity: "entity"，缺省 aggregate）的证据粒度检查：
# 证据 xlsx 任一 sheet 须有"实体名列"（列头含下列任一 token）且该列非空行数 > 0，
# 否则记「执行但粒度不足」，不算覆盖（P1-8②；aggregate 档行为完全不变）。
ENTITY_HEADER_TOKENS = ("户", "商户", "品牌", "表号", "合同", "姓名", "名称", "编号")
GRANULARITIES = ("entity", "aggregate")


def program_granularity(prog):
    """程序粒度档：缺省/空串 → aggregate；obligation_coverage 复用同一口径。
    键名兼容：`granularity`（programs.json 侧）与 `output_granularity`（方法库 _methods.yaml 一等字段）同义。"""
    return str(prog.get("granularity") or prog.get("output_granularity") or "").strip().lower() or "aggregate"


def check_entity_granularity(evidence):
    """entity 档证据粒度判定：证据须为可读 xlsx，且任一 sheet 的实体名列非空行数 > 0。
    非 xlsx、读不了、无实体列、实体列全空，一律判粒度不足——宁可漏报覆盖，不可假达标。
    """
    try:
        proof = Path(evidence)
        if proof.suffix.lower() != ".xlsx":
            return False
        wb = load_workbook(proof, read_only=True, data_only=True)
    except Exception:  # noqa: BLE001 — 任何读取失败都按粒度不足处理
        return False
    try:
        for ws in wb.worksheets:
            rows = ws.iter_rows(values_only=True)
            header = next(rows, None)
            if not header:
                continue
            cols = [i for i, h in enumerate(header)
                    if isinstance(h, str) and any(t in h for t in ENTITY_HEADER_TOKENS)]
            if not cols:
                continue
            for row in rows:
                if any(i < len(row) and row[i] is not None and str(row[i]).strip() for i in cols):
                    return True
        return False
    finally:
        wb.close()


def granularity_label(granularity, status):
    """粒度栏显示值（单独一栏，不进覆盖率数字）：aggregate 档恒「不涉及」。"""
    if granularity != "entity":
        return "不涉及"
    if status == "已执行":
        return "达标"
    if status == "执行但粒度不足":
        return "粒度不足"
    return "待查"


def norm_tokens(prog):
    """程序 id + 事项名称 → 文件名匹配关键词集。"""
    toks = set()
    pid = str(prog.get("id", "")).strip()
    if pid:
        toks.add(pid.lower())
    name = str(prog.get("事项名称", "")).strip()
    if name:
        toks.add(name.lower())
        for t in re.split(r"[、，,/／\s]+", name):
            t = t.strip().lower()
            if len(t) >= 2 and t not in STOPWORDS:
                toks.add(t)
    # 单字符 id（程序 A—L）在文件名匹配中误报率极高（任何含字母文件名即命中），
    # 仅允许显式登记认定；启发匹配只用语义关键词（长度≥2）。
    return {t for t in toks if len(t) >= 2}


def load_executed(path):
    """JSON/JSONL/TXT 登记表 → {id: {evidence, date?, sheet?, rows?}}。
    evidence 仅为文件路径，相对路径以登记表目录为准；片段不拼入路径或猜测解析。
    裸 id 保留为待补证登记；重复 id 拒绝，防止静默覆盖。
    """
    reg = {}
    if not path:
        return reg
    path = Path(path).resolve()
    suffix = path.suffix.lower()
    with path.open(encoding="utf-8-sig") as f:
        if suffix == ".json":
            data = json.load(f)
            rows = data if isinstance(data, list) else data.get("executed", []) if isinstance(data, dict) else None
            if not isinstance(rows, list):
                raise ValueError("JSON 登记表须为数组或含 executed 数组的对象")
            numbered = list(enumerate(rows, 1))
        elif suffix in (".jsonl", ".txt"):
            numbered = []
            for line_no, line in enumerate(f, 1):
                line = line.strip()
                if not line or (suffix == ".txt" and line.startswith("#")):
                    continue
                if suffix == ".jsonl":
                    try:
                        row = json.loads(line)
                    except json.JSONDecodeError as exc:
                        raise ValueError(f"{path.name} 第{line_no}行 JSON 格式错误: {exc.msg}") from exc
                else:
                    row = line
                numbered.append((line_no, row))
        else:
            raise ValueError("执行登记表仅支持 .json/.jsonl/.txt")
    superseded = 0
    for number, row in numbered:
        record = {"id": row} if isinstance(row, str) else dict(row) if isinstance(row, dict) else {}
        pid = str(record.get("id", "")).strip() if record.get("id") is not None else ""
        if not pid:
            raise ValueError(f"{path.name} 第{number}行/项缺少程序 id")
        # 显式换代登记的旧行（supersededBy 指向继任 id@date）是历史留痕而非静默覆盖，
        # 剔除出唯一性校验与覆盖统计；无 supersededBy 的重复 id 仍拒绝（2026-11-10 历史项目 p5 实案引入）
        if not isinstance(row, str) and str(record.get("supersededBy") or "").strip():
            superseded += 1
            continue
        if pid in reg:
            raise ValueError(f"{path.name} 第{number}行/项重复程序 id: {pid}")
        evidence = record.get("evidence")
        if isinstance(evidence, str) and evidence.strip():
            evidence_path = Path(evidence.strip())
            if not evidence_path.is_absolute():
                evidence_path = path.parent / evidence_path
            record["evidence"] = str(evidence_path)
        else:
            record["evidence"] = ""
        record.pop("id", None)
        reg[pid] = record
    if superseded:
        print(f"[coverage] 登记表含 {superseded} 条换代历史行（supersededBy），已剔除出覆盖统计")
    return reg


def load_programs(path):
    """程序清单支持 JSON 数组或含 programs 数组的对象；校验唯一 id 与三分类。"""
    with open(path, encoding="utf-8-sig") as f:
        data = json.load(f)
    progs = data if isinstance(data, list) else data.get("programs", []) if isinstance(data, dict) else None
    if not isinstance(progs, list) or any(not isinstance(p, dict) for p in progs):
        raise ValueError("程序清单须为数组或含 programs 数组的对象")
    seen = set()
    categories = {"必须履行", "【必须履行】", "知识", "【知识】", "背景", "【背景】"}
    for number, prog in enumerate(progs, 1):
        pid = prog.get("id")
        if not isinstance(pid, str) or not pid.strip():
            raise ValueError(f"程序清单第{number}项 id 须为非空字符串")
        key = pid.strip().casefold()
        if key in seen:
            raise ValueError(f"程序清单第{number}项重复程序 id（不区分大小写）: {pid}")
        seen.add(key)
        if str(prog.get("类别", "")).strip() not in categories:
            raise ValueError(f"程序清单第{number}项类别无效: {prog.get('类别')!r}；仅支持必须履行/知识/背景")
        gran = str(prog.get("granularity") or prog.get("output_granularity") or "").strip().lower()
        if gran and gran not in GRANULARITIES:
            raise ValueError(f"程序清单第{number}项 granularity 无效: {gran!r}；仅支持 entity/aggregate（可缺省，缺省=aggregate；键名 granularity/output_granularity 同义）")
    return progs


def execution_status(pid, executed, ev_hits, granularity="aggregate"):
    """返回状态、证据位置和认定方式；存在且非空的显式证据文件才计已执行。
    granularity="entity" 时追加粒度检查：证据 xlsx 无实体名列或该列全空
    → 「执行但粒度不足」，不计已执行；aggregate 档（缺省）行为不变。
    """
    if pid in executed:
        record = executed[pid]
        evidence = record.get("evidence", "")
        valid = False
        if evidence:
            try:
                proof = Path(evidence)
                valid = proof.is_file() and proof.stat().st_size > 0
            except (OSError, ValueError):
                pass
        location = evidence
        for field in ("date", "sheet", "rows"):
            if record.get(field) is not None:
                location += f"；{field}={record[field]}"
        if valid and granularity == "entity" and not check_entity_granularity(evidence):
            return "执行但粒度不足", location, "登记证据文件校验·粒度不足"
        return ("已执行" if valid else "待补证"), location, "登记证据文件校验" if valid else "登记待补证"
    if ev_hits.get(pid):
        hits = ev_hits[pid]
        return "待核验", hits[0] + (f" 等{len(hits)}件" if len(hits) > 1 else ""), "文件名启发"
    return "未执行", "", ""


def build_report(progs, executed, ev_hits):
    """构造覆盖明细；所有非已执行状态均进入缺口处理。粒度为单独一栏，不进覆盖率数字。"""
    rows = []
    for p in progs:
        pid = str(p.get("id", "")).strip()
        gran = program_granularity(p)
        status, ev, how = execution_status(pid, executed, ev_hits, granularity=gran)
        rows.append({"程序编号": pid, "事项名称": p.get("事项名称", ""), "管理流程": p.get("管理流程", ""),
                     "执行状态": status, "粒度": granularity_label(gran, status),
                     "认定方式": how, "证据位置": ev,
                     "缺口处理": "" if status == "已执行" else "入补跑/补证核验队列"})
    return pd.DataFrame(rows, columns=["程序编号", "事项名称", "管理流程", "执行状态", "粒度", "认定方式", "证据位置", "缺口处理"])


def scan_evidence(dirs, progs):
    """证据目录文件名启发匹配 → {id: 命中文件名列表}。"""
    hits = {str(p.get("id", "")): [] for p in progs}
    file_index = []
    for d in dirs:
        for root, _, files in os.walk(d):
            for f in files:
                if f.startswith(("~$", ".")):
                    continue
                file_index.append(os.path.join(root, f))
    for p in progs:
        pid = str(p.get("id", ""))
        toks = norm_tokens(p)
        if not toks:
            continue
        for fp in file_index:
            low = os.path.basename(fp).lower()
            if any(t in low for t in toks):
                hits[pid].append(fp)
    return hits


def main():
    ap = argparse.ArgumentParser(description="程序覆盖率自检：适用程序 vs 已执行程序")
    ap.add_argument("--programs", required=True, help="G1 确认的程序清单 programs.json")
    ap.add_argument("--executed", help="程序执行登记表（JSON/JSONL 含 id、evidence 路径；TXT 裸 id 仅待补证）")
    ap.add_argument("--evidence-dirs", nargs="+", default=[],
                    help="证据目录（启发匹配用；analysis/ 等项目产出目录）")
    ap.add_argument("--threshold", type=float, default=0.90, help="覆盖率阈值（默认 0.90）")
    ap.add_argument("-o", "--out", default="覆盖率报告.xlsx")
    a = ap.parse_args()

    progs = load_programs(a.programs)
    applicable = [p for p in progs if str(p.get("类别", "")).strip() in ("必须履行", "【必须履行】")]
    if not applicable:
        print("programs.json 中无【必须履行】程序——请检查类别标注")
        sys.exit(1)

    executed = load_executed(a.executed)
    ev_hits = scan_evidence(a.evidence_dirs, applicable) if a.evidence_dirs else {}

    rep = build_report(applicable, executed, ev_hits)
    done = int((rep["执行状态"] == "已执行").sum())
    cov = done / len(rep) if len(rep) else 0.0
    gaps = rep[rep["执行状态"] != "已执行"].copy()

    wb = Workbook()
    ws = wb.active; ws.title = "覆盖率报告"
    ws.cell(1, 1, f"程序覆盖率报告（适用程序 {len(rep)} / 已执行 {done} / 覆盖率 {cov*100:.1f}% / 阈值 {a.threshold*100:.0f}%）").font = F_TITLE
    ws.cell(2, 1, f"programs: {a.programs}；executed: {a.executed or '（未提供，纯启发匹配）'}；evidence-dirs: {' '.join(a.evidence_dirs) or '（无）'}").font = F_NOTE
    r = 4
    for jx, col in enumerate(rep.columns, 1):
        c = ws.cell(r, jx, col); c.font = F_HDRW; c.fill = FILL_HDR
    for ix, (_, row) in enumerate(rep.iterrows(), 1):
        for jx, v in enumerate(row, 1):
            ws.cell(r + ix, jx, v).alignment = WRAP
    r += len(rep) + 2
    ws.cell(r, 1, "结论").font = F_H2
    ws.cell(r + 1, 1, (f"覆盖率 {cov*100:.1f}% ≥ 阈值 {a.threshold*100:.0f}%：通过。" if cov >= a.threshold
                       else f"覆盖率 {cov*100:.1f}% < 阈值 {a.threshold*100:.0f}%：fail——缺口 {len(gaps)} 项须入补跑队列并重新过检。") +
                      "文件名启发仅待核验、不计覆盖；登记缺少存在且非空的证据文件时待补证。文件内容及 sheet/rows 片段仍须 gatekeeper 核验。"
                      "entity 档程序另须证据 xlsx 含非空实体名列，否则记「执行但粒度不足」（见粒度栏），不计覆盖。").font = F_NOTE
    ws.merge_cells(start_row=r + 1, start_column=1, end_row=r + 1, end_column=8)
    for i, w in enumerate([10, 30, 12, 14, 10, 8, 50, 10], 1):
        ws.column_dimensions[get_column_letter(i)].width = w

    ws2 = wb.create_sheet("缺口清单-补跑队列")
    ws2.cell(1, 1, f"缺口清单 = 自动补跑队列（{len(gaps)} 项）").font = F_TITLE
    r2 = 3
    for jx, col in enumerate(gaps.columns, 1):
        c = ws2.cell(r2, jx, col); c.font = F_HDRW; c.fill = FILL_HDR
    for ix, (_, row) in enumerate(gaps.iterrows(), 1):
        for jx, v in enumerate(row, 1):
            ws2.cell(r2 + ix, jx, v).alignment = WRAP
    ws2.cell(r2 + len(gaps) + 2, 1, "未执行项补跑，待核验项核验证据，待补证项补充证据路径，粒度不足项补出具名明细；更新唯一 id 的登记记录（不重复追加），再重跑覆盖检查。").font = F_NOTE
    for i, w in enumerate([10, 30, 12, 14, 10, 8, 50, 10], 1):
        ws2.column_dimensions[get_column_letter(i)].width = w

    wb.save(a.out)
    print(f"覆盖率 {cov*100:.1f}%（{done}/{len(rep)}）｜缺口 {len(gaps)} 项 → 补跑队列")
    if len(gaps):
        print("缺口：" + "、".join(gaps["程序编号"].astype(str)))
    print("saved", a.out)
    sys.exit(0 if cov >= a.threshold else 1)


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    main()
