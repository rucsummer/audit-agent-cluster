"""项目级 sources manifest：字段级数据血缘 + 置信度标注。

项目在 output 目录放一份 ``sources.yaml``，声明每个数据源的：
id / type（digital_pdf|scan_pdf|office|image）/ path_pattern（相对输入目录的
glob）/ parser / 字段映射（字段名 → 提取来源：文本层页码或 VL 批次）/
置信度阈值（文本层字段 1.0，VL 字段可配如 0.95）。

存在时，extract_vl 的 L2 输出为命中的字段追加 ``<字段>_source``（页码/批次）
与 ``<字段>_confidence`` 标注；**无 sources.yaml 时行为完全不变**（向后兼容）。

这份标注是审计签字负责时的"数据血缘"凭据：哪个字段来自哪一页 / 哪一批
VL 请求、置信度多少，逐字段可溯。
"""

from __future__ import annotations

import fnmatch
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

logger = __import__("logging").getLogger(__name__)

SOURCES_FILENAME = "sources.yaml"

# 类型白名单（与 classify.CATEGORIES 对齐 + digital_pdf/scan_pdf 细分）
VALID_TYPES = ("digital_pdf", "scan_pdf", "office", "image")


@dataclass
class FieldSpec:
    """单字段的血缘声明：提取来源 + 定位信息 + 置信度。"""

    source: str            # "text_layer" | "vl"
    ref: str = ""          # 文本层=页码（如 "p3"）；VL=批次（如 "batch1/L2"）
    confidence: float = 1.0


@dataclass
class SourceSpec:
    """单个数据源声明：路径模式 + 解析器 + 字段映射 + 置信度阈值。"""

    id: str
    type: str
    path_pattern: str
    parser: str = ""
    fields: dict[str, FieldSpec] = field(default_factory=dict)
    confidence_threshold: float = 0.0  # 0=不启用阈值告警


@dataclass
class SourcesManifest:
    """整份 sources.yaml 的内存表示。"""

    sources: list[SourceSpec]

    def match(self, rel_path: str) -> SourceSpec | None:
        """按声明顺序返回第一个 path_pattern 命中 rel_path 的数据源。"""
        rel = rel_path.replace("\\", "/")
        for spec in self.sources:
            pat = spec.path_pattern.replace("\\", "/")
            if fnmatch.fnmatch(rel, pat):
                return spec
        return None


def _parse_field(raw: Any, src_type: str) -> FieldSpec:
    """字段映射支持两种写法：
    - 简写: ``doc_type: text_layer`` / ``doc_type: vl``
    - 全写: ``{source: vl, ref: "batch1", confidence: 0.95}``
    """
    if raw is None or isinstance(raw, str):
        source = raw if isinstance(raw, str) else "vl"  # 裸键=vl 简写
        ref = "p1" if source == "text_layer" else "vl"
        conf = 1.0 if source == "text_layer" else 0.95
        return FieldSpec(source=source, ref=ref, confidence=conf)
    if isinstance(raw, dict):
        source = str(raw.get("source", "vl"))
        default_conf = 1.0 if source == "text_layer" else 0.95
        return FieldSpec(
            source=source,
            ref=str(raw.get("ref", "")),
            confidence=float(raw.get("confidence", default_conf)),
        )
    raise ValueError(f"sources.yaml 字段映射无法解析: {raw!r}")


def parse_sources(data: dict) -> SourcesManifest:
    """把 YAML 顶层 dict 解析为 SourcesManifest（字段名非法时抛 ValueError）。"""
    sources = []
    for raw in data.get("sources", []):
        src_type = str(raw.get("type", ""))
        if src_type not in VALID_TYPES:
            raise ValueError(
                f"sources.yaml 数据源 {raw.get('id')!r} type={src_type!r} 非法，"
                f"只能是 {VALID_TYPES}")
        fields = {name: _parse_field(f, src_type)
                  for name, f in (raw.get("fields") or {}).items()}
        sources.append(SourceSpec(
            id=str(raw.get("id", "")),
            type=src_type,
            path_pattern=str(raw.get("path_pattern", "*")),
            parser=str(raw.get("parser", "")),
            fields=fields,
            confidence_threshold=float(raw.get("confidence_threshold", 0) or 0),
        ))
    return SourcesManifest(sources=sources)


def load_sources(output_dir: str | Path) -> SourcesManifest | None:
    """读取 output 目录的 sources.yaml；不存在返回 None（行为不变），
    存在但格式错误抛 ValueError（宁可显式失败，不静默跳过血缘标注）。"""
    p = Path(output_dir) / SOURCES_FILENAME
    if not p.is_file():
        return None
    data = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    manifest = parse_sources(data)
    logger.info("sources.yaml 已加载：%d 个数据源声明", len(manifest.sources))
    return manifest


def annotate_l2(result: dict, rel_path: str,
                manifest: SourcesManifest | None) -> dict:
    """为 L2 结构化结果追加字段级血缘标注（返回新 dict，不改原对象）。

    命中数据源时，对 fields 中声明的每个字段，若 result 含该字段且非空，
    追加 ``<字段>_source`` 与 ``<字段>_confidence``；并挂 ``_sources``
    （数据源 id/type/path_pattern/parser/阈值，整体溯源用）。
    未命中或 manifest 为 None 时原样返回。
    """
    if manifest is None:
        return result
    spec = manifest.match(rel_path)
    if spec is None:
        return result
    annotated = dict(result)
    for name, fs in spec.fields.items():
        if name not in result or result[name] in ("", [], None):
            continue
        annotated[f"{name}_source"] = (
            f"{fs.source}:{fs.ref}" if fs.ref else fs.source)
        annotated[f"{name}_confidence"] = fs.confidence
        if (spec.confidence_threshold and fs.confidence
                < spec.confidence_threshold):
            annotated.setdefault("_low_confidence_fields", []).append({
                "field": name,
                "confidence": fs.confidence,
                "threshold": spec.confidence_threshold,
            })
    annotated["_sources"] = {
        "id": spec.id,
        "type": spec.type,
        "path_pattern": spec.path_pattern,
        "parser": spec.parser,
        "confidence_threshold": spec.confidence_threshold,
    }
    return annotated
