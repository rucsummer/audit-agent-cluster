# -*- coding: utf-8 -*-
"""verifier 硬闸（clean-room 清单 §1.6 / playbook §5 S7→S8 前置）。

G3 修复（E2 ③-g 实证）：此前只按文件名匹配留痕——被复核报告结论整段换掉后仍 [GATE PASS]。
现在**文件名匹配仅作定位，不作验收**：回执必须带签发时产出物内容的 sha256，闸门重算比对。

用法：python tools/verifier_gate.py <项目目录> [产出物相对路径...]
判定：每个进门禁产出物须有 verifier 重算留痕**且内容指纹相符**，二选一：
  (a) <项目>/verification/<产出物stem>.json  receipt：
      {"deliverable","relpath"(可选，签发时 verifier 写入的产出物相对路径),
       "tier":"金额重算|勾稽复跑|抽样复核","diff","verifier","date","sha256"}
      sha256 = verifier 签发时刻产出物文件字节的 sha256（64 hex）。
  (b) project_profile/facts.jsonl 中 source_type 含 "verifier"、且带 "deliverable"（产出物文件名）
      与 "sha256" 两字段的记录（旧式"content 提及文件名"的松匹配已废除——不能绑定内容）。
回执键 = relpath（相对路径）；旧回执无 relpath 则回退按 deliverable 名建键（兼容存量），
main() 查键同样先相对路径、后文件名回退。
P0-1（回执键改相对路径）：同名产出物分放不同目录时各凭各的回执独立判定；
      同键冲突（两份及以上回执声明同一键）判 FAIL 并列出冲突双方来源，禁止 setdefault 静默覆盖。
四类不合格都 exit 1：
  缺     = 无任何留痕；
  弱凭   = 留痕存在但无 sha256（旧规格回执，需按新规格补签）；
  换心   = sha256 与实物不符（复核后产出物被改动，须重走 verifier 重算，闸门不代为修复）；
  冲突   = 两份及以上回执争同一产出物键（须撤销多余回执并查明签发来源，闸门不代为取舍）。
"""
import hashlib
import json
import pathlib
import sys

DEFAULT_GLOBS = ["analysis/*报告*.md", "analysis/*台账*.xlsx", "analysis/*登记表*.json",
                 "analysis/*处置*.md"]


def sha256_file(p: pathlib.Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _norm_relpath(p: str) -> str:
    """回执键统一形态：反斜杠转正斜杠、剥 './' 前缀（签发与跑闸两侧书写差异在此收口）。"""
    k = p.replace("\\", "/")
    while k.startswith("./"):
        k = k[2:]
    return k


def _receipt_key(r: dict, fallback: str) -> str:
    """回执建键：优先 receipt['relpath']（签发时 verifier 写入），旧回执回退 deliverable 名。"""
    return _norm_relpath(str(r.get("relpath") or r.get("deliverable") or fallback))


def receipts(proj: pathlib.Path) -> tuple[dict, list]:
    """-> (回执表, 冲突表)。回执键 = 相对路径（relpath 优先，旧回执回退 deliverable 名）。
    同键被 ≥2 份回执声明即冲突：冲突键整体移出回执表（禁止 setdefault 静默覆盖），
    由 main() 判 FAIL；冲突表元素 = (键, [回执来源…])，来源含 receipt 文件路径或 facts.jsonl 行号。"""
    out: dict = {}
    seen: dict[str, list[str]] = {}

    def add(key: str, r: dict, origin: str) -> None:
        if key in seen:
            seen[key].append(origin)
            out.pop(key, None)
        else:
            seen[key] = [origin]
            out[key] = r

    vdir = proj / "verification"
    if vdir.is_dir():
        for f in sorted(vdir.glob("*.json")):
            try:
                r = json.loads(f.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if isinstance(r, dict):
                add(_receipt_key(r, f.stem), r, f.relative_to(proj).as_posix())
    facts = proj / "project_profile" / "facts.jsonl"
    if facts.exists():
        for n, line in enumerate(
                facts.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
            try:
                r = json.loads(line)
            except json.JSONDecodeError:
                continue
            if (isinstance(r, dict) and "verifier" in str(r.get("source_type", ""))
                    and (r.get("relpath") or r.get("deliverable"))):
                add(_receipt_key(r, f"facts#{n}"), r, f"project_profile/facts.jsonl#L{n}")
    conflicts = [(k, v) for k, v in seen.items() if len(v) > 1]
    return out, conflicts


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    proj = pathlib.Path(sys.argv[1])
    dels = [pathlib.Path(x) for x in sys.argv[2:]] or [p for g in DEFAULT_GLOBS for p in proj.glob(g)]
    dels = [d for d in dels if (proj / d).exists() or d.exists()]
    rec, conflicts = receipts(proj)
    missing, nofp, tampered = [], [], []
    for d in dels:
        try:
            rel = d.relative_to(proj).as_posix()
        except ValueError:
            rel = _norm_relpath(str(d))
            base = _norm_relpath(str(proj)).rstrip("/") + "/"
            if rel.startswith(base):
                rel = rel[len(base):]
        name = d.name
        path = (proj / d) if (proj / d).exists() else d
        r = rec.get(rel)
        if r is None and rel != name:
            r = rec.get(name)  # 兼容存量：旧回执无 relpath，按 deliverable 名建键
        label = rel or name
        if r is None:
            print(f"  [缺]   {label} ← 无 verifier 留痕")
            missing.append(label)
            continue
        want = str(r.get("sha256", "")).strip().lower()
        if len(want) != 64:
            print(f"  [弱凭] {label} ← 留痕无 sha256 内容指纹（旧规格，需 verifier 按新规格补签）")
            nofp.append(label)
            continue
        try:
            got = sha256_file(path)
        except OSError as e:
            print(f"  [缺]   {label} ← 产出物不可读: {e}")
            missing.append(label)
            continue
        if got != want:
            print(f"  [换心] {label} ← 实物 {got[:16]}… ≠ 回执 {want[:16]}…（复核后内容被改动）")
            tampered.append(label)
        else:
            print(f"  [OK]   {label} ← tier={r.get('tier')} sha256 相符")
    for key, srcs in conflicts:
        print(f"  [冲突] 回执键 {key} 被 {len(srcs)} 份回执声明，禁止静默覆盖：")
        for s in srcs:
            print(f"         - {s}")
    if missing or nofp or tampered or conflicts:
        print(f"[GATE FAIL] 缺={missing} 无指纹={nofp} 指纹不符={tampered} "
              f"回执冲突={[k for k, _ in conflicts]}")
        print("处置：派发 verifier 复核（金额重算/勾稽复跑/抽样复核），回执必须带签发时产出物 sha256；")
        print("      指纹不符 = 复核后产出物被改动，须重走 verifier 重算并查明改动来源，闸门不代为修复。")
        print("      回执冲突 = 两份回执争同一产出物键，须撤销多余回执并查明签发来源，闸门不代为取舍。")
        return 1
    print(f"[GATE PASS] {len(dels)} 个产出物均有 verifier 留痕且内容指纹相符")
    return 0


if __name__ == "__main__":
    sys.exit(main())
