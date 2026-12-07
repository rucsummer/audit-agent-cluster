"""CLI 入口：python -m pipeline run --input <目录> --output <目录> ..."""

import io
import sys

# Windows 控制台默认 GBK，中文输出必须切到 UTF-8
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace")

from .runner import main

if __name__ == "__main__":
    sys.exit(main())
