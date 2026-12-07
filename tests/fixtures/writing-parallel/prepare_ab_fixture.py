# -*- coding: utf-8 -*-
"""P1-a A/B 夹具制备：从主 checkout（只读）复制 pilot-fulltest 真实出厂件与本轮 6 域产物，
并把真实 programs.json 的模型自发「合并来源」字符串（"B01 名称"）结构化为 [{域,事项名称}]
（按候选事项名称在 6 域产物里逐字解析；解析不上的报错，不猜）。
用法：python tests/fixtures/writing-parallel/prepare_ab_fixture.py <主checkout根> <夹具目录>
"""
import json, shutil, sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
SRC = Path(sys.argv[1])
DST = Path(sys.argv[2])
DST.mkdir(parents=True, exist_ok=True)

DOMAINS = [
    "采购立项与招标授标决策留痕",
    "合同订立计价口径与结算期间约定条款层",
    "派驻人员准入身份与职级单价对应把关",
    "服务量认定与工时确认考勤口径与期间完整性",
    "结算复核单价合理性与付款把关",
    "劳动关系与社保材料的合同收取备案及履约主体一致性",
]

programs = json.loads((SRC / "p1_pilot-fulltest/deliverables/programs.json").read_text(encoding="utf-8"))
units = json.loads((SRC / "p1_pilot-fulltest/deliverables/units.json").read_text(encoding="utf-8"))
shutil.copyfile(SRC / "p1_pilot-fulltest/deliverables/units.json", DST / "units.json")

dom_docs = {}
for d in DOMAINS:
    p = SRC / "p1_pilot-fulltest/analysis/s2-domains" / f"{d}.json"
    doc = json.loads(p.read_text(encoding="utf-8"))
    dom_docs[d] = doc
    shutil.copyfile(p, DST / f"dom_{d}.json")

# 候选名称 → 域（一名多域时保留全部，合并来源逐条解析取首个命中域——与统稿合并语义一致）
name_to_domains = {}
for d, doc in dom_docs.items():
    for c in doc.get("程序候选", []):
        name_to_domains.setdefault(str(c.get("事项名称", "")).strip(), []).append(d)

import re
unresolved = []
# 真实合并来源＝"B01 候选名称（合并部分说明）"——候选名称是前缀，括号注记是统稿自加；按最长前缀匹配解析
names_sorted = sorted(name_to_domains.keys(), key=len, reverse=True)
for p in programs["programs"]:
    src = p.get("合并来源", [])
    structured = []
    for s in src:
        bare = re.sub(r"^[A-Z]\d+\s+", "", str(s)).strip()
        hit = next((n for n in names_sorted if bare.startswith(n)), None)
        if not hit:
            unresolved.append((p["id"], s))
            continue
        structured.append({"域": name_to_domains[hit][0], "事项名称": hit})
    p["合并来源"] = structured

if unresolved:
    print("未解析的合并来源（须人工核查）：")
    for pid, s in unresolved:
        print(" ", pid, s)
    sys.exit(1)

(DST / "programs.json").write_text(json.dumps(programs, ensure_ascii=False, indent=1), encoding="utf-8")
(DST / "domains.json").write_text(json.dumps(DOMAINS, ensure_ascii=False), encoding="utf-8")
print(f"OK programs={len(programs['programs'])} units={len(units['units'])} domains={len(DOMAINS)}")
print("合并来源全部解析成功（28 程序）" if len(programs["programs"]) == 28 else "程序数非 28，须核查")