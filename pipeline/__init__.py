"""审计资料批量提取管线（doc-extractor 批处理层）。

先文本层检测再分派——数字 PDF 走 PyMuPDF 零成本直提，扫描件/图片走视觉模型（OpenAI 兼容端点）。
"""

__version__ = "0.1.0"
