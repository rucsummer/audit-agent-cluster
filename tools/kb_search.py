"""kb_search.py — 内部语料检索工具（资料缺口先查内部语料，用户 2026-09-18 指示）

检索范围（默认）：p0_pilot/extracted/l1_text/ 与 p0_pilot/extracted_archives/l1_text/ 全文。

用法：
    python tools/kb_search.py 供暖
    python tools/kb_search.py "热计量 分割表" --and        # 多个词都要出现（同一文件内）
    python tools/kb_search.py "GJ|分割表" --regex          # 正则
    python tools/kb_search.py "xxx" --zero-hit-report      # 零命中留痕（检索词+文件数+范围）
    python tools/kb_search.py 供暖 --max-files 20 --context 80
    python tools/kb_search.py 减免 --corpus policy_internal # 检索注册语料（制度库等仓库外语料）
    python tools/kb_search.py --list-corpora               # 列出已注册语料

输出：命中文件 + 命中处前后文片段（默认各 50 字）+ 每文件/总计命中数。
零命中：输出检索词、扫描文件数、语料范围，作为"已检索内部语料"的留痕证据
（playbook 异常处置循环"内部检索确认"环节的底稿 B 区留痕格式）。

2026-09-27 修订（docs/sop/设计_制度检索底座_P2.md §3，P2a-①）：
  1. 修复越界崩溃：仓库外路径原先硬做 p.relative_to(ROOT) 抛 ValueError，导致 --dirs
     指向 Obsidian 制度库时工具直接崩（blind4 因此自研 kb_search_lib.py 替代）。现按
     "仓库内→相对路径 / 仓库外→绝对路径"降级，不再崩。
  2. 新增 --corpus：目录来自 tools/policy_corpora.json 注册表，不再让每个项目把语料路径
     硬编码进自己的脚本（blind2/blind3/blind4 各造一个检索器的教训）。
  3. 新增 --exclude：跳过暂存区/试验区（未复核的机器转录、试验脚本不是权威原件）。
  4. 零命中加"母体行"：说明本次实扫多少篇、母体是否登记、能否推定"制度无规定"。
     **向后兼容**：不带 --corpus 且找不到索引时，输出与修订前逐字一致（blind4
     stage2b_analyze.py 的既有留痕 kb/kb_0..6.txt 必须可复现）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CORPORA_JSON = Path(__file__).resolve().parent / "policy_corpora.json"
DEFAULT_INDEX_DIR = ROOT / "policy_kb"
DEFAULT_DIRS = [
    ROOT / "extracted/l1_text",
    ROOT / "extracted_archives/l1_text",
]
DEFAULT_EXT = {".md", ".json", ".txt"}


def safe_rel(p: Path) -> str:
    """仓库内→相对路径；仓库外→绝对路径。绝不因越界抛异常（修订点 1）。"""
    try:
        return str(p.relative_to(ROOT))
    except ValueError:
        return str(p)


def load_corpora():
    """读语料注册表。文件缺失/坏 JSON 时明确报错，不静默回退到默认目录。"""
    if not CORPORA_JSON.exists():
        sys.exit(f"[错误] 语料注册表不存在：{CORPORA_JSON}")
    try:
        data = json.loads(CORPORA_JSON.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        sys.exit(f"[错误] 语料注册表不是合法 JSON：{CORPORA_JSON}（{e}）")
    return data.get("corpora", {})


def resolve_corpus(names, corpora):
    """把语料名解析为 (目录列表, 扩展名集合, 排除片段列表, 角色说明列表)。"""
    dirs, exts, excludes, roles = [], set(), [], []
    for name in names:
        if name not in corpora:
            sys.exit(f"[错误] 未注册的语料：{name}\n已注册：{', '.join(sorted(corpora))}"
                     f"\n（新增语料请改 {CORPORA_JSON.name}，不要在脚本里硬编码路径）")
        c = corpora[name]
        for raw in c.get("paths", []):
            dirs.append(Path(raw.replace("<repo>", str(ROOT))))
        for e in c.get("ext", []):
            exts.add(e if e.startswith(".") else "." + e)
        excludes.extend(c.get("exclude", []))
        roles.append(f"{name}＝{c.get('role', '')}")
    return dirs, exts, excludes, roles


def excluded(p: Path, excludes) -> bool:
    if not excludes:
        return False
    s = str(p).replace("\\", "/")
    return any(x.replace("\\", "/") in s for x in excludes)


def iter_files(dirs, exts, excludes=()):
    for d in dirs:
        if not d.exists():
            continue
        for p in sorted(d.rglob("*")):
            if p.is_file() and p.suffix.lower() in exts and not excluded(p, excludes):
                yield p


def build_matcher(words, regex, and_mode):
    if regex:
        pat = re.compile(words)
        return lambda text: bool(pat.search(text)), [pat]
    pats = [re.escape(w) for w in words]
    if and_mode:
        compiled = [re.compile(p) for p in pats]
        return lambda text: all(p.search(text) for p in compiled), compiled
    combined = re.compile("|".join(pats))
    return lambda text: bool(combined.search(text)), [combined]


def snippets(text, compiled, context, max_snips):
    out = []
    seen = set()
    for pat in compiled:
        for m in pat.finditer(text):
            s = max(0, m.start() - context)
            e = min(len(text), m.end() + context)
            key = (s // 20)  # 邻近命中合并
            if key in seen:
                continue
            seen.add(key)
            frag = text[s:e].replace("\n", " ").replace("\r", " ")
            out.append(f"    …{frag}…")
            if len(out) >= max_snips:
                return out
    return out


def coverage_line(index_dir, corpus_names, scanned):
    """零命中时的母体行（修订点 4）。无索引且未指定 corpus → 返回 None（保持旧输出逐字不变）。"""
    meta_p = Path(index_dir) / "policy_index_meta.json"
    if meta_p.exists():
        try:
            meta = json.loads(meta_p.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            meta = {}
        for name in (corpus_names or ["_default"]):
            cov = (meta.get("coverage") or {}).get(name)
            if cov:
                docs = cov.get("docs")
                anchor = cov.get("anchor_ok")
                trunc = cov.get("suspect_truncated")
                pend = cov.get("pending_transcription")
                unrev = cov.get("qa_unreviewed")
                parts = [f"母体 {docs} 篇（可锚点 {anchor} 篇）", f"本次实扫 {scanned} 篇"]
                if isinstance(docs, int):
                    parts.append(f"未覆盖 {max(docs - scanned, 0)} 篇")
                if trunc:
                    parts.append(f"其中疑截断 {trunc} 篇")
                if unrev:
                    parts.append(f"机器转录待复核 {unrev} 篇")
                if pend:
                    parts.append(f"上游待转录 {pend} 份")
                parts.append(f"索引时点 {meta.get('built_at', '?')}")
                return "母体：" + "／".join(str(x) for x in parts)
    if corpus_names:
        return (f"母体：未登记（索引未建，policy_index.py build 之后才有覆盖率）／本次实扫 {scanned} 篇"
                f'／零命中结论不带覆盖率保证，**不得推定「制度无规定」**')
    return None


def main():
    ap = argparse.ArgumentParser(
        description="内部语料检索（默认 extracted/l1_text + extracted_archives/l1_text；--corpus 检索注册语料）。",
        epilog="示例：kb_search.py 供暖｜kb_search.py \"热计量 分割表\" --and｜kb_search.py \"GJ|分割\" --regex｜kb_search.py xxx --zero-hit-report｜kb_search.py 减免 --corpus policy_internal",
    )
    ap.add_argument("keywords", nargs="?", help="检索词：空格分隔多词（默认 OR）；--regex 时为正则式")
    ap.add_argument("--and", dest="and_mode", action="store_true", help="多词 AND（同一文件内全部出现）")
    ap.add_argument("--regex", action="store_true", help="keywords 按正则式匹配")
    ap.add_argument("--zero-hit-report", action="store_true", help="零命中时输出留痕报告（检索词+文件数+范围）")
    ap.add_argument("--context", type=int, default=50, help="命中处前后文字数（默认 50）")
    ap.add_argument("--max-files", type=int, default=50, help="最多列出的命中文件数（默认 50，0=不限）")
    ap.add_argument("--max-snippets", type=int, default=3, help="每文件最多片段数（默认 3）")
    ap.add_argument("--dirs", nargs="*", default=None, help="覆盖默认检索目录（优先级高于 --corpus）")
    ap.add_argument("--ext", default=None, help="扩展名过滤，如 .md,.json（默认 .md/.json/.txt）")
    ap.add_argument("--corpus", nargs="*", default=None,
                    help="检索 tools/policy_corpora.json 里注册的语料（可多个）；与 --dirs 同给时 --dirs 优先")
    ap.add_argument("--exclude", nargs="*", default=None,
                    help="额外排除的路径片段（暂存区/试验区等）；使用 --corpus 时自动并入该语料的 exclude")
    ap.add_argument("--index-dir", default=None,
                    help=f"索引产物目录（默认 {safe_rel(DEFAULT_INDEX_DIR)}），用于零命中时输出母体覆盖率")
    ap.add_argument("--list-corpora", action="store_true", help="列出已注册语料后退出")
    args = ap.parse_args()

    corpora = load_corpora()
    if args.list_corpora:
        for name, c in corpora.items():
            print(f"{name}\n    角色：{c.get('role', '')}")
            for p in c.get("paths", []):
                print(f"    目录：{p.replace('<repo>', str(ROOT))}")
            print(f"    扩展名：{','.join(c.get('ext', [])) or '(默认)'}"
                  f"｜排除：{','.join(c.get('exclude', [])) or '无'}")
        return 0
    if not args.keywords:
        ap.error("需要检索词（或用 --list-corpora 查看已注册语料）")

    roles = []
    excludes = list(args.exclude or [])
    if args.dirs:
        dirs = [Path(d) for d in args.dirs]
        exts = set(args.ext.split(",")) if args.ext else DEFAULT_EXT
    else:
        if args.corpus:
            dirs, cexts, cexc, roles = resolve_corpus(args.corpus, corpora)
            excludes.extend(cexc)
            exts = cexts if not args.ext else set(args.ext.split(","))
        else:
            dirs = DEFAULT_DIRS
            exts = set(args.ext.split(",")) if args.ext else DEFAULT_EXT
    words = args.keywords if args.regex else args.keywords.split()

    match, compiled = build_matcher(words, args.regex, args.and_mode)

    index_dir = Path(args.index_dir) if args.index_dir else DEFAULT_INDEX_DIR
    total_files = 0
    hit_files = 0
    total_hits = 0
    printed = 0
    for p in iter_files(dirs, exts, excludes):
        total_files += 1
        try:
            text = p.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        if not match(text):
            continue
        hit_files += 1
        hits = sum(len(pat.findall(text)) for pat in compiled[:1]) if not args.and_mode else sum(1 for _ in compiled[0].finditer(text))
        total_hits += hits
        if args.max_files and printed >= args.max_files:
            continue
        printed += 1
        print(f"[HIT] {safe_rel(p)}（命中 {hits} 处）")
        for snip in snippets(text, compiled, args.context, args.max_snippets):
            print(snip)

    print("─" * 60)
    if hit_files == 0:
        print(f"零命中。检索词：{args.keywords}（模式：{'正则' if args.regex else ('AND' if args.and_mode else 'OR')}）")
        print(f"扫描范围：{' + '.join(safe_rel(d) for d in dirs)}")
        print(f"扫描文件数：{total_files}（扩展名：{','.join(sorted(exts))}）")
        for r in roles:
            print(f"语料角色：{r}")
        if excludes:
            print(f"已排除：{', '.join(excludes)}")
        cov = coverage_line(index_dir, args.corpus, total_files)
        if cov:
            print(cov)
        print("留痕：已检索内部语料，未找到目标资料，可列外部索取清单。")
        if not args.zero_hit_report:
            print("（提示：加 --zero-hit-report 可输出标准留痕格式）")
    else:
        print(f"命中文件 {hit_files} / 扫描 {total_files}；总命中 {total_hits} 处；列出 {printed} 个文件。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
