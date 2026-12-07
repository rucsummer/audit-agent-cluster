"""审计资料批量提取管线（doc-extractor 批处理层）。

对应设计文档 docs/superpowers/specs/2026-09-17-audit-agent-orchestration-design.md §3.2/§4.1：
先文本层检测再分派——数字 PDF 走 PyMuPDF 零成本直提，扫描件/图片走示例集团模型平台 Qwen3-VL。
"""

__version__ = "0.1.0"
