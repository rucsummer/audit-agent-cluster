"""文件分类：遍历输入目录，按扩展名 + 文本层检测分派提取通道。

分类规则（设计文档 §3.2）：
- pdf：pymupdf 打开，前 3 页文本字符数 >50 = digital（文本层），否则 = scan（走 VL）
- docx/doc/xls/xlsx/ppt/pptx = office（走 markitdown，降级 python-docx/openpyxl）
- jpg/png/tif 等 = image（走 VL）
- 其他/损坏/加密 = skipped + 原因

前置去重（walk 阶段，2026-09-21 用户指示：重复件不进提取队列）：
- 内容哈希层：streaming sha1，已见哈希直接 skipped（"重复件消解"），同名不同
  内容不算重复（只认哈希）；哈希缓存 <output>/.content_hash_cache.json（mtime
  未变直接复用，避免重读大文件）。
- 格式孪生层：同目录同名 stem 的 .doc/.docx（.xls/.xlsx、.ppt/.pptx），保留
  较新 mtime 者（相同保留新格式），另一个 skipped（"过时格式孪生消解"）。
"""

from __future__ import annotations

import hashlib
import json
import logging
from dataclasses import dataclass, asdict
from pathlib import Path

import pymupdf

logger = logging.getLogger(__name__)

OFFICE_EXTS = {".docx", ".doc", ".xls", ".xlsx", ".ppt", ".pptx"}
IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".tif", ".tiff", ".bmp"}
PDF_EXTS = {".pdf"}

# 前 3 页文本层字符数阈值（spike 验证值）
TEXT_LAYER_THRESHOLD = 50
TEXT_LAYER_PAGES = 3

# 格式孪生对：同目录同名 stem 的新旧格式只提取一个（保留较新 mtime，相同留新格式）
LEGACY_FORMAT_PAIRS = {".doc": ".docx", ".xls": ".xlsx", ".ppt": ".pptx"}
NEW_FORMAT_EXTS = set(LEGACY_FORMAT_PAIRS.values())

# 内容哈希 streaming 读块大小（1MB，大文件友好）
HASH_CHUNK_SIZE = 1024 * 1024


@dataclass
class FileRecord:
    """manifest.jsonl 的一行。"""

    path: str          # 绝对路径
    rel_path: str      # 相对输入目录
    category: str      # digital / scan / office / image / skipped
    pages: int
    size: int
    mtime: float
    fingerprint: str
    status: str        # pending / success / failed / skipped
    output_l1: str = ""
    output_l2: str = ""
    key_fields: str = ""   # ≤200 字摘要
    error: str = ""
    # ---- additive 可选字段（P1 解析复用·置信度）：空值不落 manifest 行，
    # 旧格式记录字节不变；旧 manifest 无这些字段仍过闸（validatePack 忽略未知）----
    parser_version: str = ""        # mineru 解析层生效版本（契约版本:backend）
    confidence: dict | None = None  # spans 置信度摘要（min/mean/低分数）
    output_spans: str = ""          # l2_struct/<rel>.spans.json sidecar 路径

    # ---- additive 可选字段（Layer 1 提取质量）：空值不落 manifest 行 ----
    quality: dict | None = None     # 校验回执摘要（status/re_extracted/rounds/…）
    output_quality: str = ""        # quality/<rel>.json 回执 sidecar 路径
    input_version: str = ""         # 解析版本|源哈希|质量schema|re-extracted
    def to_json(self) -> dict:
        d = asdict(self)
        for k in ("parser_version", "confidence", "output_spans",
                  "quality", "output_quality", "input_version"):
            if not d.get(k):
                d.pop(k, None)
        return d


def fingerprint_of(path: Path, size: int, mtime: float) -> str:
    """文件指纹：路径 + 大小 + 修改时间，用于断点续跑去重。"""
    raw = f"{path.resolve()}|{size}|{mtime}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def classify_pdf(path: Path) -> tuple[str, int, str]:
    """返回 (category, pages, error)。损坏/加密返回 skipped 与原因。"""
    try:
        doc = pymupdf.open(path)
    except Exception as exc:  # 损坏文件
        return "skipped", 0, f"PDF打开失败: {exc}"
    try:
        if doc.needs_pass and not doc.authenticate(""):
            return "skipped", 0, "加密PDF（无权限打开）"
        pages = doc.page_count
        chars = 0
        for i in range(min(TEXT_LAYER_PAGES, pages)):
            chars += len(doc[i].get_text("text").strip())
        category = "digital" if chars > TEXT_LAYER_THRESHOLD else "scan"
        return category, pages, ""
    except Exception as exc:
        return "skipped", 0, f"PDF解析失败: {exc}"
    finally:
        doc.close()


def classify_file(path: Path, input_root: Path) -> FileRecord:
    """对单个文件分类，产出一条 manifest 记录（status=pending）。"""
    ext = path.suffix.lower()
    rel = str(path.relative_to(input_root))
    try:
        st = path.stat()
        size, mtime = st.st_size, st.st_mtime
    except OSError as exc:
        size, mtime = 0, 0.0
        fp = fingerprint_of(path, size, mtime)
        return FileRecord(str(path), rel, "skipped", 0, size, mtime, fp,
                          "skipped", error=f"无法读取文件: {exc}")
    fp = fingerprint_of(path, size, mtime)

    if ext in PDF_EXTS:
        category, pages, err = classify_pdf(path)
        status = "skipped" if category == "skipped" else "pending"
        return FileRecord(str(path), rel, category, pages, size, mtime, fp,
                          status, error=err)
    if ext in OFFICE_EXTS:
        return FileRecord(str(path), rel, "office", 0, size, mtime, fp, "pending")
    if ext in IMAGE_EXTS:
        return FileRecord(str(path), rel, "image", 0, size, mtime, fp, "pending")
    return FileRecord(str(path), rel, "skipped", 0, size, mtime, fp, "skipped",
                      error=f"不支持的类型: {ext or '(无扩展名)'}")


def iter_input_files(input_dir: Path):
    """递归遍历输入目录，产出所有文件路径（稳定排序保证可复现）。"""
    for p in sorted(input_dir.rglob("*")):
        if p.is_file():
            yield p


# ---- 前置去重：内容哈希缓存 + 两层消解规则 ----

def _content_sha1(path: Path) -> str:
    """streaming 计算文件内容 sha1（1MB 块，大文件友好）。"""
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(HASH_CHUNK_SIZE), b""):
            h.update(chunk)
    return h.hexdigest()


class ContentHashCache:
    """内容哈希缓存：路径 → {sha1, mtime, size}。

    重跑时 mtime+size 未变直接复用哈希，避免重读大文件；walk 结束落盘
    （<output>/.content_hash_cache.json，原子写）。缓存缺失/损坏不炸，
    退化为全量重算。
    """

    def __init__(self, cache_path: Path | None):
        self.cache_path = cache_path
        self.entries: dict[str, dict] = {}
        if cache_path and cache_path.is_file():
            try:
                data = json.loads(cache_path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    self.entries = data
            except (OSError, json.JSONDecodeError):
                logger.warning("内容哈希缓存损坏，全量重算: %s", cache_path)

    def lookup(self, path: Path, size: int, mtime: float) -> str | None:
        e = self.entries.get(str(path.resolve()))
        if e and e.get("size") == size and e.get("mtime") == mtime:
            return e.get("sha1")
        return None

    def store(self, path: Path, size: int, mtime: float, sha1: str):
        self.entries[str(path.resolve())] = {"sha1": sha1, "mtime": mtime,
                                             "size": size}

    def save(self):
        if not self.cache_path:
            return
        try:
            self.cache_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.cache_path.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.entries, ensure_ascii=False),
                           encoding="utf-8")
            tmp.replace(self.cache_path)
        except OSError as exc:
            logger.warning("内容哈希缓存落盘失败（不影响本次运行）: %s", exc)


def _resolve_format_twins(records: list[FileRecord]) -> int:
    """格式孪生消解：同目录同名 stem 的新旧 office 格式只保留一个。

    保留较新 mtime 者；mtime 相同保留新格式（docx/xlsx/pptx）。
    被淘汰者 category/status 改 skipped，error 留痕；返回消解条数。
    """
    groups: dict[tuple[str, str], list[FileRecord]] = {}
    for rec in records:
        if rec.category != "office":
            continue
        p = Path(rec.path)
        groups.setdefault((str(p.parent.resolve()), p.stem.lower()),
                          []).append(rec)
    n = 0
    for (_dir, _stem), group in groups.items():
        if len(group) < 2:
            continue
        exts = {Path(r.path).suffix.lower() for r in group}
        if not any(old in exts and new in exts
                   for old, new in LEGACY_FORMAT_PAIRS.items()):
            continue  # 无新旧格式对（如仅多个 .docx）不消解

        def _rank(r: FileRecord) -> tuple[float, int]:
            ext = Path(r.path).suffix.lower()
            return (r.mtime, 1 if ext in NEW_FORMAT_EXTS else 0)

        winner = max(group, key=_rank)
        for rec in group:
            if rec is winner:
                continue
            reason = ("mtime 较新" if rec.mtime < winner.mtime
                      else "mtime 相同取新格式")
            rec.category = "skipped"
            rec.status = "skipped"
            rec.error = (f"过时格式孪生消解：同目录同名 stem 保留 "
                         f"{winner.rel_path}（{reason}）")
            n += 1
    return n


def _resolve_content_dups(records: list[FileRecord],
                          cache: ContentHashCache) -> int:
    """内容哈希消解：sha1 已见者 skipped（重复件消解），只认哈希不认名。

    首个出现者（walk 稳定排序序）保留并记录其 rel_path 供留痕。
    """
    seen: dict[str, str] = {}  # sha1 -> 首个文件 rel_path
    n = 0
    for rec in records:
        if rec.status == "skipped":  # 分类跳过/孪生淘汰者不再参与
            continue
        p = Path(rec.path)
        sha = cache.lookup(p, rec.size, rec.mtime)
        if sha is None:
            try:
                sha = _content_sha1(p)
            except OSError as exc:
                rec.category = "skipped"
                rec.status = "skipped"
                rec.error = f"内容哈希读取失败: {exc}"
                continue
            cache.store(p, rec.size, rec.mtime, sha)
        if sha in seen:
            rec.category = "skipped"
            rec.status = "skipped"
            rec.error = (f"重复件消解：{seen[sha]} 已提取"
                         f"（内容哈希一致）")
            n += 1
        else:
            seen[sha] = rec.rel_path
    return n


def classify_all(input_dir: Path, types: set[str] | None = None,
                 limit: int | None = None,
                 cache_path: Path | None = None) -> list[FileRecord]:
    """遍历输入目录分类全部文件，可按类型过滤与限量。

    walk 阶段做两层前置去重（格式孪生 → 内容哈希），被消解者标
    skipped + 原因、记 manifest、不进提取队列。cache_path 给出时启用
    内容哈希缓存（重跑 mtime 未变直接复用）。
    """
    records: list[FileRecord] = []
    for p in iter_input_files(input_dir):
        rec = classify_file(p, input_dir)
        if types and rec.category not in types:
            continue
        records.append(rec)
        if limit and len(records) >= limit:
            break
    n_twin = _resolve_format_twins(records)
    cache = ContentHashCache(cache_path)
    n_dup = _resolve_content_dups(records, cache)
    cache.save()
    if n_twin or n_dup:
        logger.warning("前置去重：格式孪生消解 %d，内容重复消解 %d"
                       "（重复件不进提取队列）", n_twin, n_dup)
    return records
