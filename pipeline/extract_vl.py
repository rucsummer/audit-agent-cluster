"""VL 提取：扫描 PDF / 图片 → 视觉模型结构化提取。

通道：pymupdf 按页渲染 PNG（dpi 可配）→ base64 data URL →
OpenAI 兼容 /chat/completions（messages content 数组 = text prompt + image_url）。

引擎（config.vl_engine 或 extract_document_vl 的 engine 参数）：
- private：示例集团模型平台 Qwen3-VL-32B-Instruct（默认）
- glm：智谱 GLM（默认 glm-4.5-flash），dpi=vl_glm_dpi、每批 vl_batch_pages
- auto：private 整体失败（请求/解析重试耗尽）后自动降级 glm，降级写 WARNING
- local-parse：旧解析档，等价 parse_engine=paddle-vl（保留兼容）

两层正交（见 pipeline/README.md 两层矩阵）：
- 解析层 config.parse_engine（scan/image 的 L1+ 结构化 markdown，默认 mineru）：
  mineru = 示例集团 hub MinerU（tools/mineru_hub.py，13s/页，hub 不可达 WARNING
  回退 paddle-vl）；paddle-vl = 本地 PaddleOCR-VL（tools/doc_vl.py 子进程，
  提速补丁版）；none = 关闭（L1=L2 JSON，行为同旧云端档）。
- 理解层（L2 语义字段）：解析层开启时固定走 GLM 文本模式对 L1 markdown
  抽 JSON（解析→文本理解链，与 local-parse 链路同构）；parse_engine=none
  时由 vl_engine（private/glm/auto）直接出 L2。选型依据：
  docs/spike/2026-09-21-mineru对决.md（MinerU hub 为解析层首选）。

模型输出 JSON 字段与 spike 一致：
doc_type / parties / key_dates / amounts / key_clauses / signatures_seals / other
"""

from __future__ import annotations

import base64
import io
import json
import logging
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from html import unescape
from pathlib import Path

import pymupdf
import requests

from .config import (REPO_ROOT, PipelineConfig,
                     mineru_effective_parser_version)
from .extract_quality import quality_gate, table_blocks_from_middle_json

logger = logging.getLogger(__name__)

# 默认通用提取 prompt：让模型输出纯 JSON，字段与 spike 报告一致
DEFAULT_PROMPT = """你是审计资料信息提取助手。请仔细识别所给图像（一页或多页扫描件）中的全部关键信息，并以 JSON 输出，只输出 JSON、不要输出其他文字。字段如下：
{
  "doc_type": "文件类型（如：合同/补充协议/审批单/台账/花名册/发票等）",
  "parties": ["相关方全称（甲乙方、单位、人员等）"],
  "key_dates": ["关键日期（签订日期、期限、入账日期等，注明含义）"],
  "amounts": ["金额（注明含义：合同金额/维保费/税额/单价等，保留原文数字与单位）"],
  "key_clauses": ["关键条款要点（如付款方式、期限、违约责任、原合同引用等）"],
  "signatures_seals": ["签字/印章信息（章名、签字人、盖章日期）"],
  "other": "其他对审计有价值的信息（编号、税率、账号、备注等）"
}
若某字段在图像中不存在，填空数组或空字符串。所有信息必须忠于图像原文，不得编造。"""


def render_pdf_pages(pdf_path: str | Path, dpi: int, max_pages: int) -> list[bytes]:
    """扫描 PDF 按页渲染为 PNG 字节列表（超过 max_pages 截断）。"""
    doc = pymupdf.open(pdf_path)
    try:
        pages = []
        for i in range(min(doc.page_count, max_pages)):
            pix = doc[i].get_pixmap(dpi=dpi)
            pages.append(pix.tobytes("png"))
        return pages
    finally:
        doc.close()


def _data_url(png: bytes) -> str:
    b64 = base64.b64encode(png).decode("ascii")
    return f"data:image/png;base64,{b64}"


def build_messages(png_pages: list[bytes], prompt: str) -> list[dict]:
    """构造 OpenAI 兼容 messages：content 数组 = text + 若干 image_url。"""
    content = [{"type": "text", "text": prompt}]
    for png in png_pages:
        content.append({
            "type": "image_url",
            "image_url": {"url": _data_url(png)},
        })
    return [{"role": "user", "content": content}]


def _parse_json_payload(text: str) -> dict:
    """从模型输出中解析 JSON（容忍 ```json 代码围栏与首尾杂散文字）。

    严格解析失败时做两步修复重试：去尾逗号、转义字符串内的裸换行
    （Qwen3-VL 长表格输出常见这两类瑕疵），并把出错位置附近的原文
    片段带进异常信息，便于人工核对。
    """
    s = text.strip()
    if s.startswith("```"):
        s = s.strip("`")
        if s.lower().startswith("json"):
            s = s[4:]
    s = s.strip()
    start = s.find("{")
    end = s.rfind("}")
    if start < 0 or end <= start:
        raise ValueError(f"响应中未找到 JSON: {text[:200]}")
    candidate = s[start:end + 1]
    try:
        return json.loads(candidate)
    except json.JSONDecodeError as exc:
        fixed = re.sub(r",\s*([}\]])", r"\1", candidate)
        fixed = re.sub(r"(?<!\\)\n", r"\\n", fixed)
        try:
            return json.loads(fixed)
        except json.JSONDecodeError:
            lo = max(0, exc.pos - 120)
            raise ValueError(
                f"JSON 解析失败({exc})，出错位置原文: ...{candidate[lo:exc.pos + 120]}...")


def _split_batches(pages: list[bytes], size: int) -> list[list[bytes]]:
    """把页列表切成每批不超过 size 的批次列表。"""
    return [pages[i:i + size] for i in range(0, len(pages), size)]


def _as_list(v) -> list:
    """字段值统一成列表：None→[]，list→原样，其他→[v]。"""
    if v is None:
        return []
    if isinstance(v, list):
        return v
    return [v]


# 合并分组：去重组（跨批同一事实只留一份）与拼接组（逐批累积，保留重复）
_MERGE_DEDUP = ("parties", "key_dates", "signatures_seals")
_MERGE_CONCAT = ("amounts", "key_clauses", "other")


def _merge_results(results: list[dict],
                   partials: list[dict] | None = None) -> dict:
    """把分批/逐页提取结果合并为一个 JSON。

    - doc_type 取首个非空值
    - parties/key_dates/signatures_seals 去重合并
    - amounts/key_clauses/other 数组拼接（other 元素可为 dict/str）
    - partials 非空时挂到 "_partials"（坏批的页码范围/原因/原始文本片段）
    """
    merged: dict = {"doc_type": "", "parties": [], "key_dates": [],
                    "amounts": [], "key_clauses": [], "signatures_seals": [],
                    "other": []}
    for r in results:
        if not merged["doc_type"]:
            merged["doc_type"] = r.get("doc_type") or ""
        for key in _MERGE_DEDUP:
            for v in _as_list(r.get(key)):
                if v and v not in merged[key]:
                    merged[key].append(v)
        for key in _MERGE_CONCAT:
            merged[key].extend(_as_list(r.get(key)))
    if partials:
        merged["_partials"] = partials
    return merged


class VlParseError(ValueError):
    """模型响应已收到但 JSON 解析失败（携带原始文本供 partial 保留）。"""

    def __init__(self, msg: str, raw: str = ""):
        super().__init__(msg)
        self.raw = raw


def _endpoint(cfg: PipelineConfig, engine: str) -> tuple[str, str, str]:
    """按引擎取 (api_base, api_key, model)。"""
    if engine == "glm":
        return cfg.glm_api_base, cfg.glm_api_key, cfg.glm_model
    return cfg.api_base, cfg.api_key, cfg.model


def _post_vl(png_pages: list[bytes], cfg: PipelineConfig,
             prompt: str, engine: str = "private") -> tuple[dict, str]:
    """单次 VL 请求：成功返回 (解析JSON, 原始文本)；HTTP 非 200 / 网络错 /
    响应结构异常抛异常；JSON 解析失败抛 VlParseError（不重试由调用方决定）。"""
    api_base, api_key, model = _endpoint(cfg, engine)
    if not api_key:
        raise RuntimeError(f"未设置 {engine} 引擎的 API key"
                           f"（{'ZHIPU_API_KEY' if engine == 'glm' else 'AUDIT_API_KEY'}）")
    url = api_base.rstrip("/") + "/chat/completions"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    payload = {
        "model": model,
        "messages": build_messages(png_pages, prompt),
        "temperature": cfg.temperature,
    }
    resp = requests.post(url, headers=headers, json=payload, timeout=cfg.timeout)
    if resp.status_code != 200:
        raise RuntimeError(f"[{engine}] HTTP {resp.status_code}: {resp.text[:300]}")
    data = resp.json()
    content = data["choices"][0]["message"]["content"]
    if isinstance(content, list):  # 兼容分片 content
        content = "".join(c.get("text", "") for c in content)
    try:
        return _parse_json_payload(content), content
    except ValueError as exc:
        raise VlParseError(str(exc), raw=content)


def call_vl(png_pages: list[bytes], cfg: PipelineConfig,
            prompt: str = DEFAULT_PROMPT, engine: str = "private") -> dict:
    """发起 VL 请求，失败重试 cfg.retries 次（指数退避），成功返回解析后的 JSON。

    用于整卷/图片的一次性投递；解析错误也参与重试（修复型重试可能成功）。
    """
    last_err: Exception | None = None
    for attempt in range(cfg.retries + 1):
        try:
            return _post_vl(png_pages, cfg, prompt, engine)[0]
        except (requests.RequestException, RuntimeError, ValueError,
                KeyError, json.JSONDecodeError) as exc:
            last_err = exc
            if attempt < cfg.retries:
                wait = 5 * (2 ** attempt)  # 5s, 10s, ...
                logger.warning("VL 请求失败(%s)，%ds 后第 %d 次重试",
                               exc, wait, attempt + 1)
                time.sleep(wait)
    raise RuntimeError(f"VL 提取失败（重试 {cfg.retries} 次后放弃）: {last_err}")


def call_vl_batch(png_pages: list[bytes], cfg: PipelineConfig,
                  prompt: str = DEFAULT_PROMPT,
                  engine: str = "private") -> tuple[dict | None, str | None]:
    """分批投递用单批请求。

    返回 (json, raw)：
    - 成功 → (dict, 原始文本)
    - HTTP/超时等请求级失败 → 走原重试逻辑，耗尽后抛 RuntimeError
    - JSON 解析失败 → 不再重试，返回 (None, 原始文本)，由上层标记 partial
    """
    last_err: Exception | None = None
    for attempt in range(cfg.retries + 1):
        try:
            return _post_vl(png_pages, cfg, prompt, engine)
        except VlParseError as exc:
            return None, exc.raw
        except (requests.RequestException, RuntimeError, KeyError,
                json.JSONDecodeError) as exc:
            last_err = exc
            if attempt < cfg.retries:
                wait = 5 * (2 ** attempt)
                logger.warning("VL 分批请求失败(%s)，%ds 后第 %d 次重试",
                               exc, wait, attempt + 1)
                time.sleep(wait)
    raise RuntimeError(f"VL 分批请求失败（重试 {cfg.retries} 次后放弃）: {last_err}")


def _stages(cfg: PipelineConfig, total: int, engine: str) -> list[tuple[int, str, int, int, bool]]:
    """分页投递降级级别表：(级别, 说明, dpi, 每批页数, 是否整卷一次性)。

    private：L1 整卷 → L2 分批4 → L3 分批2+低dpi → L4 逐页；
    glm：L1 分批 vl_batch_pages（默认4页@vl_glm_dpi）→ L2 逐页。
    """
    if engine == "glm":
        return [
            (1, f"分批≤{cfg.vl_batch_pages}页", cfg.vl_glm_dpi, cfg.vl_batch_pages, False),
            (2, f"逐页+dpi{cfg.vl_glm_dpi}", cfg.vl_glm_dpi, 1, False),
        ]
    first_batch = min(cfg.max_pages_per_request, total)
    return [
        (1, f"整卷≤{first_batch}页", cfg.dpi, first_batch, True),
        (2, f"分批≤{cfg.vl_split_batch1}页", cfg.dpi, cfg.vl_split_batch1, False),
        (3, f"分批≤{cfg.vl_split_batch2}页+dpi{cfg.vl_split_dpi}",
         cfg.vl_split_dpi, cfg.vl_split_batch2, False),
        (4, f"逐页+dpi{cfg.vl_split_dpi}", cfg.vl_split_dpi, 1, False),
    ]


def extract_document_vl(path: str | Path, cfg: PipelineConfig,
                        prompt: str = DEFAULT_PROMPT,
                        engine: str | None = None) -> tuple[dict, list[bytes]]:
    """对扫描 PDF 或图片文件做 VL 提取，返回 (结构化 JSON, 渲染页 PNG 列表)。

    engine 缺省取 cfg.vl_engine；auto = 先按 private 跑，整体失败（重试耗尽）
    后 WARNING 留痕并降级 glm 重跑。分页投递降级（可用 config.json 的
    vl_page_split 关闭，默认开），级别表见 _stages()：
    某级只要存在坏批（请求重试耗尽或 JSON 解析失败）就日志后进入下一级；
    最后一级仍有坏批则合并成功批、坏批以 _partials 保留（含页码范围与
    原始文本片段）。每次降级动作写一条 WARNING（含页码范围与级别）。
    PNG 列表为最后一次渲染的页图，交由调用方决定是否落盘（_pages/）。
    """
    engine = engine or cfg.vl_engine
    if engine == "auto":
        try:
            return _extract_with_engine(path, cfg, prompt, "private")
        except Exception as exc:
            logger.warning("VL引擎auto降级：private 提取失败（%s…），降级 glm 重跑: %s",
                           str(exc)[:120], Path(path).name)
            return _extract_with_engine(path, cfg, prompt, "glm")
    return _extract_with_engine(path, cfg, prompt, engine)


def _extract_with_engine(path: str | Path, cfg: PipelineConfig,
                         prompt: str, engine: str) -> tuple[dict, list[bytes]]:
    """单引擎提取主体：非 PDF 直接整图投递；PDF 走分页投递降级。"""
    ext = Path(path).suffix.lower()
    if ext != ".pdf":
        png = Path(path).read_bytes()
        return call_vl([png], cfg, prompt, engine), [png]

    doc = pymupdf.open(path)
    total = doc.page_count
    doc.close()

    stages = _stages(cfg, total, engine)
    last_err: Exception | str = RuntimeError("无降级级别被执行")
    prev_shape: tuple[int, int] | None = None
    for level, desc, dpi, batch, whole in stages:
        png_pages = render_pdf_pages(path, dpi, total)
        batches = _split_batches(png_pages, batch)
        shape = (dpi, len(batches))
        if shape == prev_shape:
            continue  # 与上级形态相同（页数已不大于批次），无意义，跳过
        prev_shape = shape
        ranges = [(i * batch + 1, min((i + 1) * batch, total))
                  for i in range(len(batches))]

        if whole:
            try:
                return call_vl(batches[0], cfg, prompt, engine), png_pages
            except Exception as exc:
                last_err = exc
                logger.warning("VL分页投递降级 L1[整卷]失败（%s…），进入L2: %s",
                               str(exc)[:120], Path(path).name)
                continue
        if not cfg.vl_page_split:
            raise RuntimeError(f"VL 提取失败（vl_page_split=false 关闭降级）: {last_err}")

        range_txt = ",".join(f"{a}-{b}" for a, b in ranges)
        logger.warning("VL分页投递降级 L%d[%s]：%s 共%d页分%d批（%s）顺序投递",
                       level, desc, Path(path).name, total, len(batches),
                       range_txt)
        results: list[dict] = []
        partials: list[dict] = []
        for (a, b), bt in zip(ranges, batches):
            try:
                j, raw = call_vl_batch(bt, cfg, prompt, engine)
            except Exception as exc:
                partials.append({"level": f"L{level}", "pages": f"{a}-{b}",
                                 "reason": f"请求失败:{str(exc)[:200]}"})
                logger.warning("L%d 批[%s-%s]请求失败，标记partial: %s",
                               level, a, b, str(exc)[:120])
                continue
            if j is None:
                partials.append({"level": f"L{level}", "pages": f"{a}-{b}",
                                 "reason": "JSON解析失败",
                                 "raw": (raw or "")[:500]})
                logger.warning("L%d 批[%s-%s]JSON解析失败，标记partial并保留原文片段",
                               level, a, b)
            else:
                results.append(j)

        if not partials:
            logger.warning("VL分页投递降级 L%d[%s]全部批次成功: %s",
                           level, desc, Path(path).name)
            return _merge_results(results), png_pages
        last_err = f"L{level}[{desc}] {len(partials)}/{len(batches)}批失败"
        if level < stages[-1][0]:
            logger.warning("降级L%d未全部成功（坏批%d/%d），进入下一级: %s",
                           level, len(partials), len(batches), Path(path).name)
            continue
        # 最后一级：成功批合并入库，坏批以 _partials 保留（可人工补录）
        logger.warning("降级已到最后一级，坏批%d/%d以partial保留: %s",
                       len(partials), len(batches), Path(path).name)
        return _merge_results(results, partials), png_pages

    raise RuntimeError(f"VL 提取失败（分页投递降级全部跳过/耗尽）: {last_err}")


# ---- local-parse 档：本地 PaddleOCR-VL 解析（子进程）+ GLM 文本理解 ----

# GLM 文本模式 prompt：输入是本地解析出的 markdown（含真表格），非图像
TEXT_PROMPT = """你是审计资料信息提取助手。以下文本是从扫描文档用文档解析模型自动还原的 markdown（表格结构已还原为 HTML 表格，阅读顺序已还原，可能含个别 OCR 误字）。请从中提取全部关键信息，并以 JSON 输出，只输出 JSON、不要输出其他文字。字段如下：
{
  "doc_type": "文件类型（如：合同/补充协议/审批单/台账/花名册/发票等）",
  "parties": ["相关方全称（甲乙方、单位、人员等）"],
  "key_dates": ["关键日期（签订日期、期限、入账日期等，注明含义）"],
  "amounts": ["金额（注明含义：合同金额/维保费/税额/单价等，保留原文数字与单位）"],
  "key_clauses": ["关键条款要点（如付款方式、期限、违约责任、原合同引用等）"],
  "signatures_seals": ["签字/印章信息（章名、签字人、盖章日期）"],
  "other": "其他对审计有价值的信息（编号、税率、账号、备注等）"
}
若某字段在文本中不存在，填空数组或空字符串。所有信息必须忠于原文，不得编造。"""

DOC_VL_CLI = REPO_ROOT / "tools" / "doc_vl.py"


def _run_doc_vl_chunk(path: str | Path, out_md: Path, cfg: PipelineConfig,
                      pages: str | None) -> dict:
    """对单页段调用 tools/doc_vl.py 子进程，返回其统计 JSON。"""
    cmd = [sys.executable, str(DOC_VL_CLI), str(path), str(out_md),
           "--dpi", str(cfg.local_parse_dpi)]
    if getattr(cfg, "local_parse_seal", False):
        cmd += ["--seal"]
    if pages:
        cmd += ["--pages", pages]
    proc = subprocess.run(cmd, capture_output=True, text=True,
                          timeout=cfg.local_parse_timeout,
                          encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "")[-500:]
        raise RuntimeError(f"doc_vl 子进程退出码 {proc.returncode}"
                           f"（pages={pages or '全部'}）: {tail}")
    stats = json.loads(Path(str(out_md) + ".json").read_text(encoding="utf-8"))
    for line in (proc.stdout or "").splitlines():  # 子进程最后一行状态回显
        if line.startswith("[doc_vl]"):
            logger.info("local-parse %s", line[len("[doc_vl]"):].strip())
    return stats


def extract_document_local_parse(path: str | Path,
                                 cfg: PipelineConfig) -> tuple[str, dict]:
    """本地 PaddleOCR-VL 解析（vl_engine=local-parse 的 L1+ 层）。

    每页段一个独立子进程（防多页累积显存 segfault，见集成设计 §5.1 红线2），
    页段大小 = cfg.local_parse_pages_per_proc。返回 (合并 markdown, 合并统计)。
    统计含 engine/pages/tables/elapsed_s/patches，由调用方挂到 L2 的 parse 块。
    """
    path = Path(path)
    ext = path.suffix.lower()
    md_parts: list[str] = []
    metas: list[dict] = []
    if ext != ".pdf":
        with tempfile.TemporaryDirectory(prefix="doc_vl_run_") as td:
            out_md = Path(td) / "out.md"
            metas.append(_run_doc_vl_chunk(path, out_md, cfg, None))
            md_parts.append(out_md.read_text(encoding="utf-8"))
    else:
        doc = pymupdf.open(path)
        try:
            total = doc.page_count
        finally:
            doc.close()
        step = max(1, cfg.local_parse_pages_per_proc)
        with tempfile.TemporaryDirectory(prefix="doc_vl_run_") as td:
            for a in range(1, total + 1, step):
                b = min(a + step - 1, total)
                out_md = Path(td) / f"out_{a}_{b}.md"
                metas.append(_run_doc_vl_chunk(path, out_md, cfg, f"{a}-{b}"))
                md_parts.append(out_md.read_text(encoding="utf-8"))
    md = "\n\n--- page break ---\n\n".join(m for m in md_parts if m.strip())
    meta = {
        "engine": "paddleocr-vl",
        "seal_recognition": metas[0].get("seal_recognition", False),
        "device": metas[0].get("device", ""),
        "dpi": cfg.local_parse_dpi,
        "pages": sum(m.get("n_pages", 0) for m in metas),
        "tables": sum(m.get("n_tables_html", 0) for m in metas),
        "elapsed_s": round(sum(m.get("elapsed_s", 0) for m in metas), 1),
        "patches": metas[0].get("patches", []),
        "paddlex_version": metas[0].get("paddlex_version", ""),
    }
    if cfg.extract_quality:
        md, receipt = quality_gate(path, md, meta, cfg)
        meta["quality"] = receipt
    return md, meta


# ---- parse_engine 档：MinerU hub 解析（L1 层，首选）+ 回退封装 ----

MINERU_HUB_CLI = REPO_ROOT / "tools" / "mineru_hub.py"
_MINERU_HUB_LOCK = threading.Lock()


def _load_mineru_hub():
    """动态加载 tools/mineru_hub.py（独立脚本无包结构，不依赖 sys.path）。

    lru_cache 缓存 + 模块级加载锁：并发线程各自 exec 该模块曾把 sys.stdout 链上旧
    TextIOWrapper GC 掉关闭底层 buffer（"I/O operation on closed file"，
    2026-09-21 实测），缓存后只 exec 一次，天然消除该竞态。
    """
    import functools
    import importlib.util

    @functools.lru_cache(maxsize=1)
    def _load():
        spec = importlib.util.spec_from_file_location("mineru_hub", MINERU_HUB_CLI)
        mod = importlib.util.module_from_spec(spec)
        with _MINERU_HUB_LOCK:
            spec.loader.exec_module(mod)
        return mod

    return _load()


def _page_count(path: Path) -> int:
    """PDF 取页数，图片/其他按 1 页计。"""
    if path.suffix.lower() != ".pdf":
        return 1
    doc = pymupdf.open(path)
    try:
        return doc.page_count
    finally:
        doc.close()


_TABLE_CELL_RE = re.compile(r"<t[dh]\b[^>]*>(.*?)</t[dh]>", re.S | re.I)
_TABLE_TAG_RE = re.compile(r"<[^>]+>")


def _table_htmls(sub: dict) -> list[str]:
    """table_body 子块 lines 里 type=table span 的 html 列表。"""
    return [sp["html"] for ln in sub.get("lines") or []
            for sp in ln.get("spans") or []
            if sp.get("type") == "table" and isinstance(sp.get("html"), str)]


def _table_cell_spans(blk: dict, preproc: list, page: int) -> list[dict]:
    """表格分支（2026-11-28 用户豁免，additive）：嵌套 table_body 的 html
    解析出单元格文本；score 继承 table_body 块级分（缺失回退表格块级分，
    再缺记 None 不编造）；bbox 用表格块 bbox 粗定位；type=table_cell 以别于
    文本 span。lines_deleted=true 变体（para_blocks 里 lines 被清空）查
    preproc_blocks 同位表格（type+bbox 匹配）的 html 兜底；两处都无 html
    则不收，不编造。探针实证：probe_mineru_struct.py / probe_mineru_deleted.py。
    """
    out: list[dict] = []
    bbox = blk.get("bbox")
    for sub in blk.get("blocks") or []:
        score = sub.get("score", blk.get("score"))
        htmls = _table_htmls(sub)
        if not htmls and sub.get("lines_deleted"):
            for pb in preproc:
                if pb.get("type") == "table" and pb.get("bbox") == bbox:
                    for psub in pb.get("blocks") or []:
                        if psub.get("type") == sub.get("type"):
                            htmls = _table_htmls(psub)
                            score = psub.get("score", score)
                    break
        for html in htmls:
            for m in _TABLE_CELL_RE.finditer(html):
                text = unescape(_TABLE_TAG_RE.sub("", m.group(1))).strip()
                if not text:
                    continue
                out.append({"page": page, "bbox": bbox, "text": text,
                            "score": score, "type": "table_cell"})
    return out


def spans_from_middle_json(middle_json: dict) -> list[dict]:
    """middle_json → 紧凑 spans=[{page,bbox,text,score}]（page 1-based）。

    结构依据 2026-11-25 活体探针（analysis/p1-parse-confidence/）：
    pdf_info[].para_blocks[].lines[].spans[]，text span 带 content(str)+
    bbox+score；seal/image span 的 content 是图路径列表、无 score，不收
    （印章信息走 L2 signatures_seals）。score 缺失记 None，不编造。

    表格分支（2026-11-28 additive，文本/seal 分支行为不变）：
    para_blocks[](type=table) → blocks[](table_body) → lines[] →
    spans[](type=table, html=<table>…)，单元格文本逐格收为 type=table_cell，
    score 继承块级分；lines_deleted 变体走 preproc_blocks html 兜底。
    """
    spans: list[dict] = []
    for pg in middle_json.get("pdf_info") or []:
        page = (pg.get("page_idx") or 0) + 1
        preproc = pg.get("preproc_blocks") or []
        for blk in pg.get("para_blocks") or []:
            for ln in blk.get("lines") or []:
                for sp in ln.get("spans") or []:
                    text = sp.get("content")
                    if not isinstance(text, str) or not text.strip():
                        continue
                    spans.append({"page": page, "bbox": sp.get("bbox"),
                                  "text": text, "score": sp.get("score")})
            if blk.get("type") == "table":
                spans.extend(_table_cell_spans(blk, preproc, page))
    return spans


def confidence_summary(spans: list[dict], low_threshold: float) -> dict:
    """spans 置信度摘要：min/mean score、低分 span 数（阈值可调，默认 0.9）。

    无带分 span 时 min/mean 记 None（未知不填零）。
    """
    scores = [sp["score"] for sp in spans
              if isinstance(sp.get("score"), (int, float))]
    return {
        "span_count": len(spans),
        "scored_spans": len(scores),
        "min_score": round(min(scores), 4) if scores else None,
        "mean_score": round(sum(scores) / len(scores), 4) if scores else None,
        "low_score_spans": sum(1 for v in scores if v < low_threshold),
        "low_threshold": low_threshold,
    }


# ---- P1-b 通用结构索引（understand-once 第一层，2026-11-28 用户豁免 additive）----
#
# 纪律：只键于通用结构信号——mineru title/index 块、通用编号模式（第X章/节/条、
# 一、/（一）/1./1.1、圈码、Chapter/Section）、PDF 书签、印刷目录、markdown 标题。
# 零项目关键词、零硬编码章节名、零文档类型特化——换任何项目照跑。
# 产物只作导航：OCR 标题误读不改写原文、携带置信度，关键处仍影像定值。
# sidecar 由 runner 落 extracted/structure/<子路径>/<原件名>.json（layer-first，
# 与 l1/l2 同构 additive），不进 L2、不影响既有解析产物字节。

STRUCTURE_SCHEMA = "structure-index/v1"

# 中文序数字（含 OCR 常见混淆 〇/零/两）＋阿拉伯数字（含全角）
_ORD = r"[0-9０-９一二三四五六七八九十百千零〇两]{1,6}"
_FW_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")
_WS_RE = re.compile(r"\s+")
_PAGE_MARK_RE = re.compile(r"^<!--\s*page\s+(\d+)\s*-->\s*$")
_MD_HEAD_RE = re.compile(r"^(#{1,6})\s+(.*)$")
_TOC_TAIL_RE = re.compile(r"[.·…．\s]*([0-9０-９][0-9０-９.·…．\s]{0,10})$")


def _norm_text(s: str) -> str:
    """比对用归一化：去全部空白（OCR 空格不稳定，标题跨行拼接空白无意义）。"""
    return _WS_RE.sub("", s)


def _numbering_rank(text: str) -> tuple[int, str] | None:
    """标题前缀 → (静态秩, 模式名)。只看通用编号形态，不看内容词。

    秩只表达相对粗细（文档内压缩成连续 1..k 层级）：
    篇/部分=10 章=20 节=30 条=40 一、=50 （一）=60 1./1、=65 （1）/1)=70 ①=80；
    多段点号（1.1/9.4.2）自带层级：秩=20+10×段数（段数即深度）。
    """
    t = text.lstrip("#*>- \t\u3000")
    if re.match(rf"^第\s*{_ORD}\s*(?:篇|部分)", t):
        return 10, "第X篇/部分"
    if re.match(rf"^第\s*{_ORD}\s*章", t):
        return 20, "第X章"
    if re.match(rf"^第\s*{_ORD}\s*节", t):
        return 30, "第X节"
    if re.match(rf"^第\s*{_ORD}\s*条", t):
        return 40, "第X条"
    if re.match(r"^[一二三四五六七八九十百]{1,4}[、.．]", t):
        return 50, "一、"
    if re.match(r"^[（(]\s*[一二三四五六七八九十]{1,4}\s*[）)]", t):
        return 60, "（一）"
    if re.match(r"^[（(]\s*\d{1,3}\s*[）)]|^\d{1,3}[）)]", t):
        return 70, "（1）/1)"
    if re.match(r"^[①-⑳]", t):
        return 80, "圈码"
    m = re.match(r"^(\d{1,3}(?:[.．]\d{1,3})+)(?=[.．\s\u3000]|[\u4e00-\u9fff]|[A-Za-z（(]|$)", t)
    if m:
        depth = len(re.split(r"[.．]", m.group(1)))
        return 20 + 10 * depth, f"点号{depth}段"
    if re.match(r"^\d{1,3}[.．、](?=[\s\u3000]|[\u4e00-\u9fff]|[A-Za-z（(]|$)", t):
        return 65, "1./1、"
    m = re.match(r"^(part|chapter|section|article)\s+[0-9ivxlc]+\b", t, re.I)
    if m:
        return {"part": 10, "chapter": 20, "section": 30, "article": 40}[m.group(1).lower()], m.group(1).lower()
    return None


def _md_lines(md: str) -> list[tuple[int, str]]:
    """markdown → [(行首字符偏移, 行文本)]（字符区间定位用）。"""
    out, off = [], 0
    for ln in md.splitlines(keepends=True):
        out.append((off, ln.rstrip("\r\n")))
        off += len(ln)
    return out


def _match_char_start(lines: list[tuple[int, str]], text: str, cursor: int) -> tuple[int | None, int]:
    """在行表里从 cursor 起找归一化全文相等的行 → (字符偏移, 新 cursor)。找不到记 None 不编造。"""
    want = _norm_text(text)
    if not want:
        return None, cursor
    for i in range(cursor, len(lines)):
        off, ln = lines[i]
        if _norm_text(_MD_HEAD_RE.sub(r"\2", ln)) == want:
            return off, i + 1
    return None, cursor


def _block_lines(blk: dict, preproc: list) -> list:
    """块 lines；lines_deleted=true 变体查 preproc_blocks 同位块（type+bbox 匹配）兜底。"""
    lines = blk.get("lines") or []
    if not lines and blk.get("lines_deleted"):
        for pb in preproc:
            if pb.get("type") == blk.get("type") and pb.get("bbox") == blk.get("bbox"):
                return pb.get("lines") or []
    return lines


def _block_text_score(blk: dict, lines: list) -> tuple[str, float | None]:
    """块文本（span content 拼接）＋基准分（块级分优先，缺则取 span 最低分；都缺记 None）。"""
    texts, scores = [], []
    for ln in lines:
        for sp in ln.get("spans") or []:
            c = sp.get("content")
            if isinstance(c, str):
                texts.append(c)
            if isinstance(sp.get("score"), (int, float)):
                scores.append(sp["score"])
    base = blk.get("score")
    if not isinstance(base, (int, float)):
        base = min(scores) if scores else None
    return "".join(texts), base


def _toc_entries(blk: dict, preproc: list, page: int) -> list[dict]:
    """index 块（印刷目录）→ 条目 [{text,page_hint,page,confidence,numbering,raw}]。

    行尾点线＋数字 → page_hint（OCR 页码只作导航提示，置信度随行内最低 span 分）；
    剥不掉的尾巴留在 raw。lines_deleted 变体走 preproc 兜底（与表格分支同法）。
    """
    out = []
    for ln in _block_lines(blk, preproc):
        spans = [sp for sp in ln.get("spans") or [] if isinstance(sp.get("content"), str)]
        raw = "".join(sp["content"] for sp in spans).strip()
        if not raw:
            continue
        scores = [sp["score"] for sp in spans if isinstance(sp.get("score"), (int, float))]
        text, page_hint = raw, None
        m = _TOC_TAIL_RE.search(raw)
        if m:
            digits = re.sub(r"[^0-9０-９]", "", m.group(1)).translate(_FW_DIGITS)
            if digits:
                page_hint = int(digits)
                text = raw[:m.start()].rstrip(".·…． \t\u3000")
        rk = _numbering_rank(text)
        out.append({"text": text, "page_hint": page_hint, "page": page,
                    "confidence": round(min(scores), 4) if scores else None,
                    "numbering": rk[1] if rk else None, "raw": raw})
    return out


def _finalize_structure(raw_nodes: list[dict], md: str, page_count: int | None,
                        source: str, toc_pages: list[int], toc_entries: list[dict],
                        parser_version: str = "", backend: str = "") -> dict:
    """秩压缩成连续层级＋节范围（页/字符区间：到下一个同级或更粗标题为止）＋统计。

    raw_nodes 按文档序：{text,rank,level_basis,signal,page,char_start,confidence,ocr_score}。
    区间终点取后续首个 level≤自身 的节点边界；边界缺页/缺偏移时向后取首个已知值，
    全缺则页到文档末页、字符到全文末（导航语义：节延伸到下一个同级标题之前）。
    """
    # 点号上下文提升：文档里出现 N.M 多段编号时，孤段 "N." 是其父级（秩 30），
    # 不再按枚举（秩 65）压到最深层——同一通用信号，不看内容词。
    dotted_tops = set()
    for n in raw_nodes:
        if n["level_basis"].startswith("numbering:点号"):
            m = re.match(r"^(\d{1,3})[.．]", n["text"].lstrip("#*>- \t\u3000"))
            if m:
                dotted_tops.add(m.group(1))
    if dotted_tops:
        has_cn_enum = any(n["level_basis"] in ("numbering:一、", "numbering:（一）",
                                               "numbering:（1）/1)") for n in raw_nodes)
        for n in raw_nodes:
            if n["level_basis"] == "numbering:1./1、":
                m = re.match(r"^(\d{1,3})[.．、]", n["text"].lstrip("#*>- \t\u3000"))
                # 同首段多段编号在 → 父级；或全文无中文枚举（一、/（一）/（1））→
                # 孤段 "N." 一律按点号顶层（此时它不可能是中文枚举下的子枚举）
                if m and (m.group(1) in dotted_tops or not has_cn_enum):
                    n["rank"] = 30
                    n["level_basis"] = "numbering:点号1段"
    ranks = sorted({n["rank"] for n in raw_nodes})
    level_of = {r: i + 1 for i, r in enumerate(ranks)}
    nodes = []
    for i, n in enumerate(raw_nodes):
        nodes.append({"id": f"h{i + 1:03d}", "text": n["text"],
                      "level": level_of[n["rank"]], "level_basis": n["level_basis"],
                      "signal": n["signal"], "page_start": n["page"], "page_end": None,
                      "char_start": n["char_start"], "char_end": None,
                      "confidence": n["confidence"], "ocr_score": n["ocr_score"]})
    for i, n in enumerate(nodes):
        j = next((k for k in range(i + 1, len(nodes)) if nodes[k]["level"] <= n["level"]), len(nodes))
        tail = nodes[j:]
        n["char_end"] = (next((m["char_start"] for m in tail if m["char_start"] is not None), len(md))
                         if n["char_start"] is not None else None)
        n["page_end"] = (next((m["page_start"] for m in tail if m["page_start"] is not None), page_count)
                         if n["page_start"] is not None else None)
    if toc_entries:
        norms = [_norm_text(e["text"]) for e in toc_entries]
        for n in nodes:
            want = _norm_text(n["text"])
            n["in_toc"] = any(want == t or (len(want) >= 6 and (want in t or t in want)) for t in norms)
    sig_counts: dict[str, int] = {}
    for n in nodes:
        sig_counts[n["signal"]] = sig_counts.get(n["signal"], 0) + 1
    return {
        "schema": STRUCTURE_SCHEMA, "source": source,
        "parser_version": parser_version, "backend": backend,
        "page_count": page_count, "nodes": nodes,
        "toc": {"pages": toc_pages, "entries": toc_entries} if toc_entries else None,
        "stats": {"node_count": len(nodes), "toc_entry_count": len(toc_entries),
                  "low_confidence_nodes": sum(1 for n in nodes
                                              if isinstance(n["confidence"], (int, float)) and n["confidence"] < 0.6),
                  "signals": sig_counts},
    }


def structure_from_middle_json(middle_json: dict, md: str,
                               parser_version: str = "", backend: str = "") -> dict | None:
    """mineru middle_json → 通用结构索引（标题树＋印刷目录），零模型成本。

    信号：title 块（层级优先按通用编号推——块级 level 只有粗档；编号缺失回退块级
    level）＋index 块（印刷目录，page_hint 只作导航）＋md 标题行兜底；三者全无时
    对 md 做编号行扫描（仍零内容词）。OCR 误读标题原样保留、置信度降档携带。
    middle_json 非 dict 返回 None（无 middle_json 的引擎不产该层）。
    """
    if not isinstance(middle_json, dict):
        return None
    pages = middle_json.get("pdf_info") or []
    page_count = (max((pg.get("page_idx") or 0) for pg in pages) + 1) if pages else None
    lines = _md_lines(md)
    raw_nodes: list[dict] = []
    toc_pages: list[int] = []
    toc_entries: list[dict] = []
    cursor = 0
    for pg in pages:
        page = (pg.get("page_idx") or 0) + 1
        preproc = pg.get("preproc_blocks") or []
        for blk in pg.get("para_blocks") or []:
            btype = blk.get("type")
            if btype == "title":
                text, base = _block_text_score(blk, _block_lines(blk, preproc))
                if not text.strip():
                    continue
                rk = _numbering_rank(text)
                if rk:
                    rank, basis = rk[0], f"numbering:{rk[1]}"
                elif isinstance(blk.get("level"), int):
                    rank, basis = 10 * blk["level"], "mineru_level"
                else:
                    rank, basis = 20, "unknown"
                conf = None if base is None else round(base if rk else base * 0.85, 4)
                cs, cursor = _match_char_start(lines, text, cursor)
                raw_nodes.append({"text": text.strip(), "rank": rank, "level_basis": basis,
                                  "signal": "title_block", "page": page, "char_start": cs,
                                  "confidence": conf, "ocr_score": base})
            elif btype == "index":
                entries = _toc_entries(blk, preproc, page)
                if entries:
                    toc_pages.append(page)
                    toc_entries.extend(entries)
    # md 标题行兜底：title 块没覆盖到的 # 行（字符序插入，保持文档序）
    covered = {n["char_start"] for n in raw_nodes if n["char_start"] is not None}
    for off, ln in lines:
        m = _MD_HEAD_RE.match(ln)
        if not m or off in covered:
            continue
        text = m.group(2).strip()
        if not text:
            continue
        rk = _numbering_rank(text)
        rank, basis = (rk[0], f"numbering:{rk[1]}") if rk else (10 * len(m.group(1)), "md_heading")
        raw_nodes.append({"text": text, "rank": rank, "level_basis": basis,
                          "signal": "md_heading", "page": None, "char_start": off,
                          "confidence": 0.9 if rk else 0.8, "ocr_score": None})
    raw_nodes.sort(key=lambda n: n["char_start"] if n["char_start"] is not None else -1)
    # 全无标题信号 → 编号行扫描兜底（跳过表格/HTML 行；短行才算标题候选）
    if not raw_nodes:
        raw_nodes = _scan_numbering_nodes(md, lines)
    return _finalize_structure(raw_nodes, md, page_count, "mineru-middle-json",
                               toc_pages, toc_entries, parser_version, backend)


def _scan_numbering_nodes(text: str, lines: list[tuple[int, str]]) -> list[dict]:
    """纯文本编号行扫描（零模型兜底信号）：短行＋通用编号前缀＋页码标记跟踪。

    只做导航候选：confidence 恒 0.6（启发式），md # 标题行按标题档。
    跳过 markdown 表格行与 HTML 行（语法信号，非内容词）。
    """
    out = []
    page = None
    for off, ln in lines:
        pm = _PAGE_MARK_RE.match(ln)
        if pm:
            page = int(pm.group(1))
            continue
        s = ln.strip()
        if not s or s.startswith(("|", "<")) or len(s) > 60:
            continue
        hm = _MD_HEAD_RE.match(s)
        if hm:
            body = hm.group(2).strip()
            rk = _numbering_rank(body)
            out.append({"text": body, "rank": rk[0] if rk else 10 * len(hm.group(1)),
                        "level_basis": f"numbering:{rk[1]}" if rk else "md_heading",
                        "signal": "md_heading", "page": page, "char_start": off,
                        "confidence": 0.9 if rk else 0.8, "ocr_score": None})
            continue
        rk = _numbering_rank(s)
        if rk:
            out.append({"text": s, "rank": rk[0], "level_basis": f"numbering:{rk[1]}",
                        "signal": "numbering", "page": page, "char_start": off,
                        "confidence": 0.6, "ocr_score": None})
    return out


def structure_from_text(text: str, page_count: int | None = None) -> dict | None:
    """数字 PDF / Office 文本层 → 结构索引（md 标题＋编号行扫描）。无候选返回 None。"""
    lines = _md_lines(text)
    raw_nodes = _scan_numbering_nodes(text, lines)
    if not raw_nodes:
        return None
    return _finalize_structure(raw_nodes, text, page_count, "text-scan", [], [])


def structure_from_pdf(path: str | Path, text: str) -> dict | None:
    """数字 PDF：书签优先（确定性信号，confidence=1.0，页码精确）；无书签回退文本扫描。"""
    doc = pymupdf.open(path)
    try:
        toc = doc.get_toc(simple=True) or []
        page_count = doc.page_count
    finally:
        doc.close()
    if not toc:
        return structure_from_text(text, page_count=page_count)
    lines = _md_lines(text)
    raw_nodes = []
    cursor = 0
    for lvl, title, page in toc:
        title = (title or "").strip()
        if not title:
            continue
        rk = _numbering_rank(title)
        cs, cursor = _match_char_start(lines, title, cursor)
        raw_nodes.append({"text": title, "rank": rk[0] if rk else 10 * max(1, int(lvl)),
                          "level_basis": f"numbering:{rk[1]}" if rk else "bookmark",
                          "signal": "bookmark", "page": max(1, int(page)), "char_start": cs,
                          "confidence": 1.0, "ocr_score": None})
    return _finalize_structure(raw_nodes, text, page_count, "pdf-bookmarks", [], [])

def extract_document_mineru(path: str | Path,
                            cfg: PipelineConfig) -> tuple[str, dict]:
    """MinerU hub 解析（parse_engine=mineru 的 L1 层，真 markdown）。

    成功返回 (markdown, 统计块)；hub 不可达/超时/空结果抛 RuntimeError，
    由 extract_document_parse 回退 paddle-vl。统计块挂 L2 的 parse 字段。
    backend=pipeline 时请求 middle_json，提炼紧凑 spans 放 meta["spans"]
    （由 runner 摘出落 sidecar，不进 L2）＋confidence 摘要＋structure 结构索引
    （P1-b，title/index 块→通用标题树，同样 runner 落 sidecar）；其余 backend
    行为不变（additive）。
    """
    hub = _load_mineru_hub()
    path = Path(path)
    want_spans = cfg.mineru_backend == "pipeline"
    r = hub.parse_file(str(path), backend=cfg.mineru_backend,
                       return_middle_json=want_spans)
    if not r.get("ok"):
        raise RuntimeError(f"mineru hub 解析失败: {r.get('error', 'unknown')}"
                           f"（backend={r.get('backend')}）")
    md = r["md"]
    if not md.strip():
        raise RuntimeError("mineru hub 返回空 markdown")
    meta = {
        "engine": "mineru-hub",
        "backend": r.get("backend", ""),
        "pages": _page_count(path),
        "elapsed_s": r.get("elapsed", 0),
        "parser_version": mineru_effective_parser_version(cfg),
    }
    hub_version = r.get("version") or ""
    if hub_version:
        meta["hub_version"] = hub_version
        if hub_version not in cfg.mineru_parser_version:
            logger.warning("hub 版本 %s 与声明式解析契约 %s 不一致，"
                           "请人工核实并 bump mineru_parser_version: %s",
                           hub_version, cfg.mineru_parser_version, path.name)
    # Layer 1 提取质量闸（默认开）：逐表确定性锚点自校验→挂则 VL 有界重提→
    # 仍挂 abstain 待人工。在 spans/structure 之前跑——结构索引字符区间按
    # 修复后 md 计，偏移与盘上字节一致；全过表原文不动（字节不变）。
    if cfg.extract_quality:
        mj0 = r.get("middle_json")
        tblocks = table_blocks_from_middle_json(mj0 if isinstance(mj0, dict) else None)
        md, receipt = quality_gate(path, md, meta, cfg, table_blocks=tblocks)
        meta["quality"] = receipt
    if want_spans:
        mj = r.get("middle_json")
        spans = spans_from_middle_json(mj) if isinstance(mj, dict) else []
        if spans:
            meta["spans"] = spans  # runner 摘出落 sidecar，不进 L2
            meta["confidence"] = confidence_summary(
                spans, cfg.confidence_low_threshold)
        else:
            logger.warning("backend=pipeline 但未取得可用 middle_json spans，"
                           "无置信度摘要: %s", path.name)
        # P1-b 结构索引（additive）：title/index 块→通用标题树，runner 摘出落
        # structure/ sidecar；提取失败只 WARNING，不影响解析产物。
        # 字符区间按落盘形态计（runner _write 文本模式把 \n 转 os.linesep，
        # 消费侧 read_parsed 读原始文件——偏移必须与盘上字节一致）。
        if isinstance(mj, dict):
            try:
                meta["structure"] = structure_from_middle_json(
                    mj, md.replace("\n", os.linesep),
                    parser_version=meta.get("parser_version", ""),
                    backend=meta.get("backend", ""))
            except Exception as exc:
                logger.warning("结构索引提取失败（additive，解析产物不受影响）: %s: %s",
                               path.name, exc)
    if r.get("fallback"):
        meta["fallback"] = r["fallback"]  # 弱回退 text 字段（无表格内容时）
    return md, meta


def extract_document_parse(path: str | Path, cfg: PipelineConfig,
                           engine: str | None = None) -> tuple[str, dict]:
    """解析层总入口（parse_engine）：mineru 首选，hub 失败 WARNING 回退 paddle-vl。

    engine 缺省取 cfg.parse_engine；返回 (markdown, 统计块)，形态与
    extract_document_local_parse 一致，由 runner 落 l1_text/ 并挂到 L2 parse 块。
    mineru 与 paddle-vl 都失败时抛 RuntimeError（含两级原因）。
    """
    engine = engine or cfg.parse_engine
    if engine == "mineru":
        try:
            return extract_document_mineru(path, cfg)
        except Exception as exc:
            logger.warning("parse_engine=mineru 失败（%s…），WARNING 留痕并回退"
                           "本地 paddle-vl: %s", str(exc)[:120], Path(path).name)
            try:
                md, meta = extract_document_local_parse(path, cfg)
                meta["fallback_from"] = f"mineru-hub: {str(exc)[:150]}"
                # 版本戳记配置生效版本（非 paddle 版本）：同配置 resume 命中
                # 跳过不双费；实际引擎见 engine/fallback_from。
                meta["parser_version"] = mineru_effective_parser_version(cfg)
                return md, meta
            except Exception as exc2:
                raise RuntimeError(f"mineru hub 失败（{exc}）且 paddle-vl 回退"
                                   f"也失败（{exc2}）")
    if engine == "paddle-vl":
        return extract_document_local_parse(path, cfg)
    raise ValueError(f"未知 parse_engine: {engine}（可选 mineru/paddle-vl，"
                     "none 不应进入解析层）")


def call_glm_text(md: str, cfg: PipelineConfig,
                  prompt: str = TEXT_PROMPT) -> dict:
    """GLM 文本模式：对解析层（local-parse/mineru/paddle-vl）产出的 markdown
    抽 7 字段 JSON（情况1路径）。

    请求形态与 VL 相同（/chat/completions），但 content 只有文本无图。
    失败按 cfg.retries 指数退避重试，耗尽抛 RuntimeError。
    """
    if not cfg.glm_api_key:
        raise RuntimeError("未设置 GLM API key（ZHIPU_API_KEY / pi models.json）")
    url = cfg.glm_api_base.rstrip("/") + "/chat/completions"
    headers = {"Authorization": f"Bearer {cfg.glm_api_key}",
               "Content-Type": "application/json"}
    payload = {"model": cfg.glm_model,
               "messages": [{"role": "user",
                             "content": prompt + "\n\n--- 文档文本 ---\n\n" + md}],
               "temperature": cfg.temperature}
    last_err: Exception | None = None
    for attempt in range(cfg.retries + 1):
        try:
            resp = requests.post(url, headers=headers, json=payload,
                                 timeout=cfg.timeout)
            if resp.status_code != 200:
                raise RuntimeError(f"[glm-text] HTTP {resp.status_code}: "
                                   f"{resp.text[:300]}")
            data = resp.json()
            content = data["choices"][0]["message"]["content"]
            if isinstance(content, list):
                content = "".join(c.get("text", "") for c in content)
            return _parse_json_payload(content)
        except (requests.RequestException, RuntimeError, ValueError,
                KeyError, json.JSONDecodeError) as exc:
            last_err = exc
            if attempt < cfg.retries:
                wait = 5 * (2 ** attempt)
                logger.warning("GLM 文本请求失败(%s)，%ds 后第 %d 次重试",
                               exc, wait, attempt + 1)
                time.sleep(wait)
    raise RuntimeError(f"GLM 文本提取失败（重试 {cfg.retries} 次后放弃）: {last_err}")


def call_private_text(md: str, cfg: PipelineConfig,
                    prompt: str = TEXT_PROMPT) -> dict:
    """private 私有云文本模式（默认 qwen2.5-32b-instruct）：对解析层 markdown 抽 7 字段 JSON。

    与 call_glm_text 同构（OpenAI 兼容 /chat/completions，纯文本无图），
    数据不出集团内网。失败按 cfg.retries 指数退避重试，耗尽抛 RuntimeError。
    """
    if not cfg.l2_private_api_key:
        raise RuntimeError("未设置 private L2 key（AUDIT_API_KEY / pi models.json）")
    url = cfg.l2_private_api_base.rstrip("/") + "/chat/completions"
    headers = {"Authorization": f"Bearer {cfg.l2_private_api_key}",
               "Content-Type": "application/json"}
    payload = {"model": cfg.l2_private_model,
               "messages": [{"role": "user",
                             "content": prompt + "\n\n--- 文档文本 ---\n\n" + md}],
               "temperature": cfg.temperature,
               "max_tokens": 4000}
    last_err: Exception | None = None
    for attempt in range(cfg.retries + 1):
        try:
            resp = requests.post(url, headers=headers, json=payload,
                                 timeout=cfg.timeout)
            if resp.status_code != 200:
                raise RuntimeError(f"[private-text] HTTP {resp.status_code}: "
                                   f"{resp.text[:300]}")
            data = resp.json()
            content = data["choices"][0]["message"]["content"]
            if isinstance(content, list):
                content = "".join(c.get("text", "") for c in content)
            return _parse_json_payload(content)
        except (requests.RequestException, RuntimeError, ValueError,
                KeyError, json.JSONDecodeError) as exc:
            last_err = exc
            if attempt < cfg.retries:
                wait = 5 * (2 ** attempt)
                logger.warning("private L2 文本请求失败(%s)，%ds 后第 %d 次重试",
                               exc, wait, attempt + 1)
                time.sleep(wait)
    raise RuntimeError(f"private L2 文本提取失败（重试 {cfg.retries} 次后放弃）: {last_err}")


def call_l2_text(md: str, cfg: PipelineConfig,
                 prompt: str = TEXT_PROMPT) -> dict:
    """L2 文本理解层统一入口。

    l2_text_engine=private（默认）：私有云 Qwen 首选，失败自动降级 GLM 并 WARNING 留痕；
    l2_text_engine=glm：直连 GLM（旧行为，兼容保留）。
    """
    if cfg.l2_text_engine == "glm":
        return call_glm_text(md, cfg, prompt)
    try:
        return call_private_text(md, cfg, prompt)
    except RuntimeError as exc:
        logger.warning("L2 private(%s) 失败，降级 GLM 文本模式: %s",
                       cfg.l2_private_model, exc)
        return call_glm_text(md, cfg, prompt)



def summary_from_vl(result: dict, max_len: int = 200) -> str:
    """从 VL 结构化结果生成 ≤200 字 manifest 摘要。"""
    parts = [f"类型:{result.get('doc_type', '')}"]
    for key in ("parties", "key_dates", "amounts"):
        vals = result.get(key) or []
        if isinstance(vals, str):
            vals = [vals]
        for v in vals[:3]:
            parts.append(str(v))
    s = " | ".join(p for p in parts if p)
    return s[:max_len]
