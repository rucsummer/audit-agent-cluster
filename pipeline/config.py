"""配置读取。

优先级：config.json（仓库根目录，gitignore）> 内置默认值。
示例集团 API key 只从环境变量 AUDIT_API_KEY 读取，禁止硬编码、禁止入库。
GLM（智谱）key 读取优先级：环境变量 ZHIPU_API_KEY > pi 的 models.json
（providers.zhipu.apiKey）> config.json 的 glm_api_key。
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass, field, fields
from pathlib import Path

# 仓库根目录（pipeline/ 的上一级）
REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = REPO_ROOT / "config.json"

DEFAULT_API_BASE = os.environ.get("AUDIT_API_BASE", "")  # 必填：config.json api_base 或环境变量
DEFAULT_MODEL = "Qwen3-VL-32B-Instruct"

# GLM（智谱）OpenAI 兼容端点
DEFAULT_GLM_API_BASE = "https://open.bigmodel.cn/api/coding/paas/v4"
DEFAULT_GLM_MODEL = "glm-4.5-flash"
PI_MODELS_JSON = Path(os.environ.get("AUDIT_MODELS_CONFIG", str(REPO_ROOT / "config" / "models.json")))

# L2 文本理解引擎（对解析层 markdown 抽 7 字段 JSON）：
# private = 集团私有云 qwen2.5-32b-instruct（默认，数据不出内网，实测 26.9 tok/s、L2 样例零错误）
# glm = 智谱 GLM 文本（旧默认，降为备胎；private 失败自动降级并 WARNING 留痕）
DEFAULT_L2_PRIVATE_MODEL = "qwen2.5-32b-instruct"
DEFAULT_L2_PRIVATE_API_BASE = os.environ.get("AUDIT_API_BASE", "")
L2_TEXT_ENGINES = ("private", "glm")

# auto = private 失败自动降级 glm；local-parse = 旧解析档，等价 parse_engine=paddle-vl
# （保留兼容，见 docs/sop/paddleocr-vl集成设计.md）。vl_engine 只管理解层（L2）。
VL_ENGINES = ("private", "glm", "auto", "local-parse")

# 解析层引擎（scan/image 的 L1+ 结构化 markdown）：
# mineru（默认，示例集团 hub，实测 13s/页，hub 不可达自动 WARNING 回退 paddle-vl）
# / paddle-vl（本地，断网兜底）/ none（关闭解析层，L1=L2 JSON，行为同旧云端档）。
# 解析层开启时 L2 语义字段固定走 GLM 文本模式（解析→文本理解链）。
# 选型依据：docs/spike/2026-09-21-mineru对决.md
PARSE_ENGINES = ("mineru", "paddle-vl", "none")

# MinerU hub 解析契约版本（声明式常量）：hub 响应带顶层 version 字段
# （2026-11-25 活体探针实测 "3.1.11"），此常量 pin 该版本＋落地日期。
# hub 升级或解析参数变更时须人工 bump（运行时与 hub 返回 version 核对，
# 不一致 WARNING 留痕）；bump 后旧 manifest 记录版本不匹配 → 断点失效重解析。
DEFAULT_MINERU_PARSER_VERSION = "mineru-hub-3.1.11-20261125"


def _glm_key_from_pi_models() -> str:
    """从 pi 的 models.json 读取 providers.zhipu.apiKey（不存在/异常返回空）。"""
    try:
        data = json.loads(PI_MODELS_JSON.read_text(encoding="utf-8"))
        key = data.get("providers", {}).get("zhipu", {}).get("apiKey", "")
        return key.strip() if isinstance(key, str) else ""
    except (OSError, json.JSONDecodeError, AttributeError):
        return ""


def _private_from_pi_models() -> tuple:
    """从 pi 的 models.json 读 providers['default'] 的 (apiKey, baseUrl)（异常返回空值）。"""
    try:
        data = json.loads(PI_MODELS_JSON.read_text(encoding="utf-8"))
        p = data.get("providers", {}).get("default", {})
        key = p.get("apiKey", "")
        base = p.get("baseUrl") or p.get("base_url") or ""
        return (key.strip() if isinstance(key, str) else "",
                base.strip() if isinstance(base, str) else "")
    except (OSError, json.JSONDecodeError, AttributeError):
        return ("", "")


@dataclass
class PipelineConfig:
    """管线运行配置。"""

    api_key: str = field(default="")
    api_base: str = DEFAULT_API_BASE
    model: str = DEFAULT_MODEL
    temperature: float = 0.1
    dpi: int = 180                 # 扫描页渲染 DPI（spike 验证值）
    workers: int = 2               # 并发 worker 数（限流考虑，勿盲目调大）
    timeout: int = 300             # 单文件 VL 请求超时（秒）
    retries: int = 2               # VL 失败重试次数（指数退避，不含首次）
    max_pages_per_request: int = 8  # 单个 VL 请求最多携带的页数（防爆请求体）
    vl_page_split: bool = True     # 分页投递降级总开关（False=只整卷一次）
    vl_split_batch1: int = 4       # 降级L2：每批页数
    vl_split_batch2: int = 2       # 降级L3：每批页数
    vl_split_dpi: int = 150        # 降级L3/L4：重渲染 DPI（降负载）
    # ---- GLM（智谱）云端视觉引擎 ----
    glm_api_key: str = ""          # 留空时按 ZHIPU_API_KEY > pi models.json 解析
    glm_api_base: str = DEFAULT_GLM_API_BASE
    glm_model: str = DEFAULT_GLM_MODEL
    vl_engine: str = "private"       # private / glm / auto（private 失败自动降级 glm）
    vl_glm_dpi: int = 150          # GLM 通道渲染 DPI（实测 910KB/页 正常）
    vl_batch_pages: int = 4        # GLM 通道每批页数
    # ---- L2 文本理解引擎（markdown→7字段 JSON）----
    l2_text_engine: str = "private"  # private（首选，内网 qwen2.5-32b-instruct）/ glm（旧默认，备胎）
    l2_private_api_key: str = ""     # 留空按 AUDIT_API_KEY > pi models.json 解析
    l2_private_api_base: str = ""    # 留空按 pi models.json default.baseUrl > 默认内网地址
    l2_private_model: str = DEFAULT_L2_PRIVATE_MODEL
    # ---- 解析层（scan/image 的 L1+ markdown，理解层 L2 走 GLM 文本模式）----
    # mineru（默认，示例集团 hub）/ paddle-vl（本地兜底）/ none（关闭，L1=L2 JSON）
    parse_engine: str = "none"  # 开源默认关闭解析层；mineru 需自配 MINERU_API_BASE，paddle-vl 需本地 paddleocr
    # MinerU hub 引擎：pipeline（默认，return_middle_json 逐 span 带 OCR score+bbox）
    # / hybrid-auto-engine（快但无置信度）/ vlm-auto-engine（交叉验证）。
    # 默认改 pipeline（2026-11-27 用户裁定：spans+置信度+坐标是 reread_cell 与后续项目刚需，全局默认）；
    # A/B 实证见 analysis/p1-parse-confidence/（切换决策留报告）。
    mineru_backend: str = "pipeline"
    mineru_parser_version: str = DEFAULT_MINERU_PARSER_VERSION
    confidence_low_threshold: float = 0.9  # span 低分阈值（可调；方案分档 high≥0.90）
    # ---- 提取质量源头自校验＋自纠（Layer 1，设计稿 B2-B4；每次跑每项目默认开）----
    # 逐表确定性内部锚点校验（合计/校验位/序号/行积/量纲/日期，auto 绑定或
    # anchor-plan agent 裁量）；挂→VL 高 dpi/旋转重提有界轮次；仍挂→abstain
    # 标 low_confidence_fields 待人工。关闭（False）=旧行为，产物字节不变。
    extract_quality: bool = True
    extract_quality_max_rounds: int = 3   # 重提有界轮次（POLARIS repair loop）
    extract_quality_dpi: int = 260        # 重提基础渲染 DPI（逐轮 +40/+60）
    extract_quality_engine: str = "auto"  # 重提引擎链：auto=private→mineru-vlm→glm
    extract_quality_anchor_plan: str = ""  # agent 裁量锚点计划 JSON 路径（可空）
    # ---- 本地 PaddleOCR-VL 解析档（vl_engine=local-parse）----
    # 提速补丁见 tools/doc_vl.py（paddlex 3.7.2 monkeypatch，473s→37s/密表页）
    local_parse_dpi: int = 150         # 本地解析渲染 DPI（spike 验证值）
    local_parse_pages_per_proc: int = 4  # 每子进程最多页数（防显存累积 segfault）
    local_parse_timeout: int = 1800    # 单子进程超时（密表页 ~40s/页 + init 11s）
    local_parse_seal: bool = False     # 本地解析印章识别开关（整批次生效；含盖章件的批次开，无印章件关省时）

    @classmethod
    def load(cls, config_path: str | Path | None = None) -> "PipelineConfig":
        """加载配置：config.json 覆盖默认值，key 按各自的优先级解析。"""
        cfg = cls()
        path = Path(config_path) if config_path else DEFAULT_CONFIG_PATH
        if path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            valid = {f.name for f in fields(cls)}
            for k, v in data.items():
                if k in valid:
                    setattr(cfg, k, v)
        cfg.api_key = os.environ.get("AUDIT_API_KEY", "")
        # L2 private key/base：AUDIT_API_KEY > pi models.json（default）> 默认地址
        _ckey, _cbase = _private_from_pi_models()
        if not cfg.l2_private_api_key:
            cfg.l2_private_api_key = cfg.api_key or _ckey
        if not cfg.l2_private_api_base:
            cfg.l2_private_api_base = _cbase or DEFAULT_L2_PRIVATE_API_BASE
        # GLM key：环境变量 > pi models.json > config.json
        env_glm = os.environ.get("ZHIPU_API_KEY", "").strip()
        if env_glm:
            cfg.glm_api_key = env_glm
        elif not cfg.glm_api_key:
            cfg.glm_api_key = _glm_key_from_pi_models()
        if cfg.vl_engine not in VL_ENGINES:
            raise ValueError(f"vl_engine 必须是 {VL_ENGINES} 之一，当前: {cfg.vl_engine}")
        if cfg.l2_text_engine not in L2_TEXT_ENGINES:
            raise ValueError(f"l2_text_engine 必须是 {L2_TEXT_ENGINES} 之一，当前: {cfg.l2_text_engine}")
        if cfg.parse_engine not in PARSE_ENGINES:
            raise ValueError(f"parse_engine 必须是 {PARSE_ENGINES} 之一，当前: {cfg.parse_engine}")
        if cfg.extract_quality_engine not in ("private", "glm", "auto", "mineru-vlm"):
            raise ValueError("extract_quality_engine 必须是 private/glm/auto/mineru-vlm "
                             f"之一，当前: {cfg.extract_quality_engine}")
        if cfg.extract_quality_max_rounds < 1:
            raise ValueError("extract_quality_max_rounds 必须 ≥1（有界环）")
        return cfg


def mineru_effective_parser_version(cfg: PipelineConfig) -> str:
    """mineru 解析层当前生效版本：契约版本＋backend。

    断点跳过与 manifest/l2 的 parser_version 统一用这个串；backend 变更
    （如 hybrid→pipeline）同样触发 cache miss 重解析。仅 mineru 解析层
    用此版本；paddle-vl/none 通道无版本戳，旧记录无该字段照旧跳过。
    """
    return f"{cfg.mineru_parser_version}:{cfg.mineru_backend}"
