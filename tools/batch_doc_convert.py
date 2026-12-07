"""批量 .doc → .docx 转换（Word COM）。

用法：python tools/batch_doc_convert.py <目录>
遍历目录下所有 .doc（排除 .docx），原地同目录生成同名 .docx。
每个文件独立 try/except；单文件超 60s 记失败（子进程级超时保护，
COM 调用本身无法中断，用工作线程 + 主线程计时的方式跳过并记失败，
卡死的文档由 Word 自身的 Open 对话框阻塞，需配合 DisplayAlerts=0 与
Visible=False 降低概率）；结束 finally Quit() 释放 WINWORD 进程。
"""

from __future__ import annotations

import io
import logging
import sys
import threading
import time
from pathlib import Path

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace")

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logger = logging.getLogger(__name__)

PER_FILE_TIMEOUT = 60  # 秒


def _win_path(p: Path) -> str:
    """Word COM 只认反斜杠 Windows 路径，正斜杠会被拼成 C:\\//… 导致打不开。"""
    import os
    return os.path.normpath(str(p))


def convert_one(doc_path: Path) -> tuple[bool, str]:
    """单个 .doc → .docx：独立 Word 实例 + 独立 COM 线程（隔离卡死/污染）。

    返回 (成功, 错误信息)。Word 实例在本函数内创建并 Quit。
    """
    out_path = doc_path.with_suffix(".docx")
    if out_path.exists():
        return True, "已存在，跳过"
    import pythoncom
    import win32com.client
    pythoncom.CoInitialize()
    word = win32com.client.Dispatch("Word.Application")
    word.Visible = False
    word.DisplayAlerts = 0
    try:
        doc = word.Documents.Open(_win_path(doc_path), ReadOnly=True,
                                  AddToRecentFiles=False, ConfirmConversions=False)
        try:
            # 16 = wdFormatDocumentDefault (.docx)
            doc.SaveAs2(_win_path(out_path), FileFormat=16)
            return True, ""
        finally:
            doc.Close(SaveChanges=0)
    finally:
        try:
            word.Quit()
        except Exception:
            pass
        pythoncom.CoUninitialize()


def main() -> int:
    if len(sys.argv) < 2:
        print("用法: python tools/batch_doc_convert.py <目录>")
        return 2
    root = Path(sys.argv[1])
    docs = sorted({p for p in root.rglob("*") if p.suffix.lower() == ".doc"
                   and not p.name.lower().endswith(".docx")})
    print(f"发现 .doc 文件: {len(docs)}")

    ok = fail = skip = 0
    failures: list[tuple[str, str]] = []
    t0 = time.time()
    for i, p in enumerate(docs, 1):
        done = threading.Event()
        result: list[tuple[bool, str]] = []

        def _work():
            try:
                result.append(convert_one(p))
            except Exception as exc:  # COM 错误统一在这里兜住
                result.append((False, str(exc)[:300]))
            finally:
                done.set()

        t = threading.Thread(target=_work, daemon=True)
        t.start()
        if not done.wait(PER_FILE_TIMEOUT):
            logger.warning("超时(%ds)，记失败: %s", PER_FILE_TIMEOUT, p.name)
            fail += 1
            failures.append((str(p), f"超时>{PER_FILE_TIMEOUT}s（Word 可能卡在该文档）"))
            continue
        success, err = result[0] if result else (False, "未知错误")
        if success:
            if err:
                skip += 1
            else:
                ok += 1
            print(f"[{i}/{len(docs)}] OK {p.name}" + (f"（{err}）" if err else ""))
        else:
            fail += 1
            failures.append((str(p), err))
            print(f"[{i}/{len(docs)}] FAIL {p.name}: {err[:120]}")

    print(f"\n===== 转换统计 =====")
    print(f"总数: {len(docs)}  新转换: {ok}  已存在跳过: {skip}  失败: {fail}  "
          f"耗时: {time.time() - t0:.0f}s")
    if failures:
        print("--- 失败清单 ---")
        for path, err in failures:
            print(f"  {path} | {err[:150]}")
    return 1 if fail else 0


if __name__ == "__main__":
    sys.exit(main())
