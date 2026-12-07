"""管线调度：分类 → 分派提取 → 产物落盘 → manifest 记录 → 统计。

断点续跑：manifest.jsonl 已处理的文件按（路径+size+mtime）指纹跳过；
status=failed 的记录默认跳过，--retry-failed 时重跑。
版本感知：旧记录带 parser_version 且≠当前生效版本（契约版本:backend）
→ cache miss 重解析；旧记录无该字段 → 照旧跳过（向后兼容）。
双线程池：scan（VL 请求）用 --workers（默认 2，限流考虑）；
office/digital/image（IO/解析密集）用 --text-workers（默认 4）。
manifest 追加写加锁，双池并发下不会交错。
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import shutil
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from .classify import FileRecord, classify_all, _content_sha1
from .config import PipelineConfig, mineru_effective_parser_version
from .extract_quality import build_input_version, receipt_summary
from .extract_text import extract_office, extract_pdf_text
from .extract_vl import (call_glm_text, call_l2_text, extract_document_parse,
                         extract_document_vl, structure_from_pdf,
                         structure_from_text, summary_from_vl)
from .sources import SourcesManifest, annotate_l2, load_sources

logger = logging.getLogger(__name__)

CATEGORIES = ("digital", "scan", "office", "image")


class PipelineRunner:
    """一次 run 的运行器：持有配置、manifest 读写与产物路径。"""

    def __init__(self, input_dir: Path, output_dir: Path, cfg: PipelineConfig,
                 keep_pages: bool = False, reparse_repaired: bool = False):
        self.input_dir = input_dir
        self.output_dir = output_dir
        self.cfg = cfg
        self.keep_pages = keep_pages
        self.reparse_repaired = reparse_repaired  # True=版本 bump 时强制重解析已修复件
        self.l1_dir = output_dir / "l1_text"
        self._chunk_index = self._load_chunk_index()  # 缺陷 4：件级聚合标识映射
        self.l2_dir = output_dir / "l2_struct"
        self.structure_dir = output_dir / "structure"  # P1-b 结构索引层（layer-first，additive）
        self.pages_dir = output_dir / "_pages"
        self.manifest_path = output_dir / "manifest.jsonl"
        self._lock = threading.Lock()
        self._done: dict[str, dict] = {}  # fingerprint -> 已落盘记录
        self._stats = {"processed": 0, "skipped": 0, "failed": 0, "ok": 0}
        # 项目级 sources.yaml（字段级血缘+置信度）；无该文件则为 None，行为不变
        self.sources: SourcesManifest | None = load_sources(output_dir)

    # ---- manifest 读写 ----

    def load_manifest(self, retry_failed: bool = False):
        """加载已有 manifest，构建指纹索引用于断点跳过。"""
        if not self.manifest_path.is_file():
            return
        with self.manifest_path.open("r", encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if rec.get("status") == "failed" and retry_failed:
                    continue  # 允许重跑
                self._done[rec["fingerprint"]] = rec

    def _append_manifest(self, rec: FileRecord):
        with self._lock:
            row = rec.to_json()
            # 缺陷 4 修复（DR-EF0DE291）：分页 chunk 补件级聚合标识（源文件→页组），下游可直接按件归并。
            src = self._chunk_index.get(rec.rel_path) or self._chunk_index.get(rec.rel_path + ".pdf")
            if src:
                row["source_name"] = src.get("source_name")
                row["source_file"] = src.get("source_file")
                row["source_pages_total"] = src.get("source_pages_total")
                row["page_from"] = src.get("page_from")
                row["page_to"] = src.get("page_to")
            # P1-b additive：结构索引 sidecar 路径（有才落行，旧格式记录字节不变；
            # FileRecord 非豁免文件不改，动态属性在此摘出）
            st_out = getattr(rec, "output_structure", "")
            if st_out:
                row["output_structure"] = st_out
            with self.manifest_path.open("a", encoding="utf-8") as f:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")

    def _load_chunk_index(self):
        """读 input_dir/chunk_index.json（若存在），建 rel_chunk → 源文件映射。"""
        idx = self.input_dir / "chunk_index.json"
        out = {}
        if idx.is_file():
            try:
                for e in json.loads(idx.read_text(encoding="utf-8")):
                    rc = (e.get("rel_chunk") or "").replace("\\", "/")
                    if rc:
                        out[rc] = e
            except Exception:
                pass
        return out

    # ---- 产物路径 ----

    # Windows MAX_PATH 余量：超过则改用哈希短名落盘（DeepArchive 类深目录会超 260）
    MAX_OUT_LEN = 240

    def _output_path(self, base: Path, rel_path: str, suffix: str) -> Path:
        p = base / (rel_path + suffix)
        if len(str(p)) <= self.MAX_OUT_LEN:
            return p
        import hashlib
        fp = hashlib.sha1(rel_path.encode("utf-8")).hexdigest()[:10]
        name = Path(rel_path).name
        keep = self.MAX_OUT_LEN - len(str(base)) - len(fp) - len(suffix) - 2
        return base / (name[:max(keep, 8)] + "__" + fp + suffix)

    def _l1_path(self, rel_path: str) -> Path:
        return self._output_path(self.l1_dir, rel_path, ".md")

    def _l2_path(self, rel_path: str) -> Path:
        return self._output_path(self.l2_dir, rel_path, ".json")

    def _spans_path(self, rel_path: str) -> Path:
        return self._output_path(self.l2_dir, rel_path, ".spans.json")

    def _structure_path(self, rel_path: str) -> Path:
        """P1-b 结构索引 sidecar：structure/<rel>.json（与 l1/l2 同构 layer-first）。"""
        return self._output_path(self.structure_dir, rel_path, ".json")

    def _quality_path(self, rel_path: str) -> Path:
        """Layer 1 校验回执 sidecar：quality/<rel>.json（layer-first additive）。"""
        return self._output_path(self.output_dir / "quality", rel_path, ".json")
    def _current_parser_version(self) -> str | None:
        """当前生效解析版本（仅 mineru 解析层；其余通道无版本戳）。"""
        if self._effective_parse_engine() == "mineru":
            return mineru_effective_parser_version(self.cfg)
        return None

    def _write(self, p: Path, content: str):
        """原子写：tmp→flush→fsync→os.replace（中断不留半写目标文件）。

        文本模式默认 newline 转换与旧 write_text 一致（产物字节不变）。
        """
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_name(p.name + ".tmp")
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(content)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, p)
        except BaseException:
            tmp.unlink(missing_ok=True)  # 失败清 tmp，目标保持原状
            raise

    # ---- 单文件处理 ----

    def process(self, rec: FileRecord) -> FileRecord:
        """按分类分派提取通道，填充 output_l1/output_l2/key_fields/status。"""
        try:
            if rec.category in ("digital", "office"):
                self._process_text(rec)
            elif rec.category in ("scan", "image"):
                self._process_vl(rec)
            else:
                rec.status = "skipped"
            if rec.status == "success":
                self._stats["ok"] += 1
            elif rec.status == "failed":
                self._stats["failed"] += 1
        except Exception as exc:
            rec.status = "failed"
            rec.error = str(exc)[:500]
            self._stats["failed"] += 1
        self._append_manifest(rec)
        self._stats["processed"] += 1
        return rec

    def _process_text(self, rec: FileRecord):
        """数字 PDF / Office 文本层通道（零模型成本）。"""
        if rec.category == "digital":
            text = extract_pdf_text(rec.path)
            tag = None
        else:
            text, tag = extract_office(rec.path, size=rec.size)
        l1 = self._l1_path(rec.rel_path)
        self._write(l1, text)
        rec.output_l1 = str(l1)
        rec.key_fields = " ".join(text.split())[:200]
        if tag:
            rec.key_fields = f"[{tag}] " + rec.key_fields
        # P1-b 结构索引（additive）：数字 PDF 书签优先/Office 文本编号扫描；
        # 有候选才落盘，失败只 WARNING 不影响解析产物。
        # 字符区间按落盘形态计（_write 文本模式换行转换，与消费侧原始读一致）。
        try:
            disk_text = text.replace("\n", os.linesep)
            structure = (structure_from_pdf(rec.path, disk_text) if rec.category == "digital"
                         else structure_from_text(disk_text))
        except Exception as exc:
            structure = None
            logger.warning("结构索引提取失败（additive，解析产物不受影响）: %s: %s",
                           rec.rel_path, exc)
        if structure and structure.get("nodes"):
            st = self._structure_path(rec.rel_path)
            self._write(st, json.dumps(structure, ensure_ascii=False))
            rec.output_structure = str(st)
        rec.status = "success"

    def _effective_parse_engine(self) -> str:
        """实际生效的解析层引擎：vl_engine=local-parse 是旧写法，等价 paddle-vl。"""
        if self.cfg.vl_engine == "local-parse":
            return "paddle-vl"
        return self.cfg.parse_engine

    def _process_vl(self, rec: FileRecord):
        """扫描件/图片 VL 通道：parse_engine≠none 走解析层出 L1 真 markdown +
        GLM 文本 L2（mineru 首选、paddle-vl 兜底）；none 走云端 VL（L1=L2 JSON）。"""
        parse_engine = self._effective_parse_engine()
        if parse_engine != "none":
            self._process_vl_parse(rec, parse_engine)
            return
        result, png_pages = extract_document_vl(rec.path, self.cfg,
                                                engine=self.cfg.vl_engine)
        result = annotate_l2(result, rec.rel_path, self.sources)
        l2 = self._l2_path(rec.rel_path)
        self._write(l2, json.dumps(result, ensure_ascii=False, indent=2))
        rec.output_l2 = str(l2)
        rec.key_fields = summary_from_vl(result)
        l1 = self._l1_path(rec.rel_path)
        self._write(l1, json.dumps(result, ensure_ascii=False, indent=2))
        rec.output_l1 = str(l1)
        if self.keep_pages:
            for i, png in enumerate(png_pages, start=1):
                p = self.pages_dir / f"{rec.rel_path}.page-{i}.png"
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(png)
        rec.status = "success"

    def _process_vl_parse(self, rec: FileRecord, parse_engine: str):
        """parse_engine 档（mineru/paddle-vl）：解析层出 L1+ 真 markdown 落
        l1_text/；理解层 GLM 文本模式对 markdown 抽 7 字段 JSON → L2
        （与旧 local-parse 链路同构，L2 挂 parse 块：engine/backend/pages/
        elapsed_s/fallback_from；mineru hub 不可达自动 WARNING 留痕并回退
        paddle-vl）。子进程纪律见 tools/doc_vl.py。
        """
        md, meta = extract_document_parse(rec.path, self.cfg, parse_engine)
        if not md.strip():
            raise RuntimeError(f"{parse_engine} 解析结果为空")
        l1 = self._l1_path(rec.rel_path)
        self._write(l1, md)
        rec.output_l1 = str(l1)

        # 紧凑 spans 落 sidecar（additive）：无 middle_json 的引擎不产该文件
        spans = meta.pop("spans", None)
        if spans:
            sp = self._spans_path(rec.rel_path)
            self._write(sp, json.dumps(
                {"parser_version": meta.get("parser_version", ""),
                 "backend": meta.get("backend", ""), "spans": spans},
                ensure_ascii=False))
            rec.output_spans = str(sp)

        # P1-b 结构索引 sidecar（additive）：无 middle_json 的引擎不产该文件；
        # 空节点也落盘（区分「已建索引但无结构」与「未建索引」）。
        structure = meta.pop("structure", None)
        if structure is not None:
            st = self._structure_path(rec.rel_path)
            self._write(st, json.dumps(structure, ensure_ascii=False))
            rec.output_structure = str(st)
        result = call_l2_text(md, self.cfg)
        result = annotate_l2(result, rec.rel_path, self.sources)
        result["parse"] = meta
        l2 = self._l2_path(rec.rel_path)
        self._write(l2, json.dumps(result, ensure_ascii=False, indent=2))
        rec.output_l2 = str(l2)
        rec.key_fields = summary_from_vl(result)
        rec.parser_version = meta.get("parser_version", "")
        rec.confidence = meta.get("confidence")
        # Layer 1 质量回执（additive）：sidecar 全量落盘＋manifest 摘要＋
        # inputVersion 登记（parse_version|源哈希|质量schema|re-extracted）。
        quality = meta.pop("quality", None)
        if quality is not None:
            qp = self._quality_path(rec.rel_path)
            self._write(qp, json.dumps(quality, ensure_ascii=False, indent=2))
            rec.output_quality = str(qp)
            rec.quality = receipt_summary(quality, str(qp))
            rec.input_version = build_input_version(
                rec.parser_version, _content_sha1(Path(rec.path)),
                bool(quality.get("re_extracted")))
        rec.status = "success"

    # ---- 主流程 ----

    def run(self, records: list[FileRecord], workers: int, text_workers: int = 4):
        """过滤已处理指纹后分池并发执行。

        scan（VL 请求）走 --workers 池；office/digital/image（IO/解析密集）
        走 --text-workers 池；skipped 顺序记 manifest。manifest 追加写有锁。
        """
        todo = []
        cur_ver = self._current_parser_version()
        for rec in records:
            old = self._done.get(rec.fingerprint)
            if old is not None:
                old_ver = old.get("parser_version")
                if (old_ver and cur_ver and old_ver != cur_ver
                        and rec.category in ("scan", "image")):
                    if (old.get("quality", {}).get("re_extracted")
                            and not self.reparse_repaired):
                        # 修好的件保护：版本 bump 默认不覆盖 re-extracted 产物
                        rec.status = old["status"]
                        self._stats["skipped"] += 1
                        logger.info("已修复件保护（re-extracted），跳过重解析: %s",
                                    rec.rel_path)
                        continue
                    todo.append(rec)  # 解析版本变更 → cache miss 重解析
                    continue
                rec.status = old["status"]  # 断点跳过，不重写 manifest
                self._stats["skipped"] += 1
                continue
            todo.append(rec)
        if not todo:
            print("所有文件均已处理，无需运行（断点命中）。")
            return

        text_recs = [r for r in todo if r.category in ("digital", "office", "image")]
        vl_recs = [r for r in todo if r.category == "scan"]
        other = [r for r in todo if r.category == "skipped"]

        for rec in other:
            self._report(self.process(rec))

        if text_recs:
            with ThreadPoolExecutor(max_workers=text_workers) as pool:
                futures = {pool.submit(self.process, r): r for r in text_recs}
                for fut in as_completed(futures):
                    self._report(fut.result())

        if vl_recs:
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = {pool.submit(self.process, r): r for r in vl_recs}
                for fut in as_completed(futures):
                    self._report(fut.result())

        if not self.keep_pages and self.pages_dir.exists():
            shutil.rmtree(self.pages_dir, ignore_errors=True)

    def _report(self, rec: FileRecord):
        print(f"[{rec.status}] {rec.category:<8} {rec.rel_path}"
              + (f"  ({rec.error})" if rec.error else ""))


def _print_stats(runner: PipelineRunner, records: list[FileRecord],
                 elapsed: float, todo_at_start: int):
    """运行结束统计：总数/分类数/成功失败/耗时/预估剩余。"""
    by_cat: dict[str, int] = {}
    for r in records:
        by_cat[r.category] = by_cat.get(r.category, 0) + 1
    print("\n===== 运行统计 =====")
    print(f"输入总数: {len(records)}  分类: "
          + ", ".join(f"{k}={v}" for k, v in sorted(by_cat.items())))
    s = runner._stats
    print(f"成功: {s['ok']}  失败: {s['failed']}  断点跳过: {s['skipped']}  "
          f"本轮处理: {s['processed']}")
    print(f"耗时: {elapsed:.1f}s")
    # 预估剩余：按本轮平均单文件耗时 × 未处理数（对 VL 大批量有意义）
    done_fp = set(runner._done)
    remaining = sum(1 for r in records if r.fingerprint not in done_fp
                    and r.status == "pending")
    if s["processed"] > 0 and remaining > 0:
        avg = elapsed / s["processed"]
        print(f"预估剩余（按本轮均值 {avg:.1f}s/文件）: {remaining} 个文件 ≈ "
              f"{avg * remaining / 60:.1f} 分钟")


def cmd_run(args) -> int:
    input_dir = Path(args.input)
    output_dir = Path(args.output)
    if not input_dir.is_dir():
        print(f"输入目录不存在: {input_dir}", file=sys.stderr)
        return 2
    cfg = PipelineConfig.load()
    cfg.dpi = args.dpi or cfg.dpi
    cfg.workers = args.workers or cfg.workers
    if args.vl_engine:
        if args.vl_engine not in ("private", "glm", "auto", "local-parse"):
            print("--vl-engine 只能是 private/glm/auto/local-parse", file=sys.stderr)
            return 2
        cfg.vl_engine = args.vl_engine
    if args.parse_engine:
        cfg.parse_engine = args.parse_engine
    cfg.extract_quality = not args.no_extract_quality
    if args.quality_max_rounds:
        cfg.extract_quality_max_rounds = args.quality_max_rounds
    if args.quality_engine:
        cfg.extract_quality_engine = args.quality_engine
    if args.anchor_plan:
        cfg.extract_quality_anchor_plan = args.anchor_plan
    types = set(args.types.split(",")) if args.types else None
    if types and not types <= set(CATEGORIES):
        print(f"--types 只能是 {CATEGORIES} 的组合", file=sys.stderr)
        return 2

    records = classify_all(input_dir, types=types, limit=args.limit,
                           cache_path=output_dir / ".content_hash_cache.json")
    print(f"待处理文件: {len(records)}"
          + (f"（--list-only，仅分类不提取）" if args.list_only else ""))
    if args.list_only:
        for r in records:
            print(f"  {r.category:<8} {r.rel_path}"
                  + (f"  pages={r.pages}" if r.pages else "")
                  + (f"  [{r.error}]" if r.error else ""))
        return 0

    output_dir.mkdir(parents=True, exist_ok=True)
    runner = PipelineRunner(input_dir, output_dir, cfg,
                            keep_pages=args.keep_pages,
                            reparse_repaired=args.reparse_repaired)
    runner.load_manifest(retry_failed=args.retry_failed)
    t0 = time.time()
    runner.run(records, workers=cfg.workers, text_workers=args.text_workers)
    _print_stats(runner, records, time.time() - t0, len(records))
    return 1 if runner._stats["failed"] else 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python -m pipeline",
        description="审计资料批量提取管线（doc-extractor 批处理层）")
    sub = p.add_subparsers(dest="command", required=True)
    run = sub.add_parser("run", help="分类并提取一个目录")
    run.add_argument("--input", required=True, help="输入目录")
    run.add_argument("--output", required=True, help="产物输出目录")
    run.add_argument("--limit", type=int, default=None, help="最多处理 N 个文件")
    run.add_argument("--workers", type=int, default=None, help="scan VL 并发数（默认 2）")
    run.add_argument("--text-workers", type=int, default=4,
                     help="office/digital/image 提取并发数（默认 4）")
    run.add_argument("--dpi", type=int, default=None, help="扫描页渲染 DPI（默认 180）")
    run.add_argument("--types", default=None,
                     help=f"只处理指定类别，逗号分隔: {','.join(CATEGORIES)}")
    run.add_argument("--list-only", action="store_true", help="只分类不提取")
    run.add_argument("--retry-failed", action="store_true",
                     help="重跑 manifest 中失败的文件")
    run.add_argument("--vl-engine", default=None,
                     choices=("private", "glm", "auto", "local-parse"),
                     help="VL 理解引擎（仅 parse_engine=none 时生效）：private(默认)/"
                          "glm/auto(private失败自动降级glm)/local-parse(旧写法，等价 "
                          "--parse-engine paddle-vl)")
    run.add_argument("--parse-engine", default=None,
                     choices=("mineru", "paddle-vl", "none"),
                     help="解析层引擎（scan/image 的 L1+ markdown）：mineru(默认，"
                          "示例集团hub，不可达自动回退paddle-vl)/paddle-vl(本地断网兜底)/"
                          "none(关闭，L1=L2 JSON)")
    run.add_argument("--keep-pages", action="store_true",
                     help="保留 _pages/ 渲染 PNG（默认跑完删除）")
    run.add_argument("--no-extract-quality", action="store_true",
                     help="关闭提取质量源头自校验闸（Layer 1，默认开；关闭=旧行为）")
    run.add_argument("--quality-max-rounds", type=int, default=None,
                     help="VL 重提有界轮次上限（默认 3）")
    run.add_argument("--quality-engine", default=None,
                     choices=("private", "glm", "auto", "mineru-vlm"),
                     help="重提 VL 引擎（默认 auto=private→mineru-vlm→glm，请求级失败换引擎）")
    run.add_argument("--anchor-plan", default=None,
                     help="agent 裁量锚点计划 JSON（选族/列绑定/枚举/单调性；缺省 auto）")
    run.add_argument("--reparse-repaired", action="store_true",
                     help="解析版本 bump 时强制重解析已修复件（默认保护不覆盖）")
    run.set_defaults(func=cmd_run)
    return p


def main(argv=None) -> int:
    logging.basicConfig(level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    args = build_parser().parse_args(argv)
    return args.func(args)
