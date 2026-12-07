# -*- coding: utf-8 -*-
"""PaddleOCR-VL 单文件解析子进程入口（提速补丁版）。

spike 依据：docs/spike/2026-09-21-paddleocr-vl提速实测.md（commit aa7beb5，
抄表单密表页 473s→37s）。管线纪律：每文件独立子进程（防多页累积显存
segfault），由 pipeline/extract_vl.py 以 subprocess 调用。

用法:
  python tools/doc_vl.py <输入PDF/图片> <输出md> [--dpi 150] [--pages a-b] [--allow-cpu]

参数:
  --pages   1-based 闭区间页范围（仅 PDF 生效；缺省全部页）
  --dpi     PDF 渲染 DPI（默认 150，spike 验证值；内嵌渲染 dpi 不可控，故自行渲染）
  --allow-cpu  允许 CPU 运行（默认拒绝：CPU 无 bf16 路径，密表页首次前向 >10min）

输出:
  <输出md>        结构化 markdown（多页以 page break 分隔）
  <输出md>.json   统计：页数/表格数/耗时/补丁/版本（管线读取 elapsed_s）

提速补丁（运行时 monkeypatch，针对 paddlex 3.7.2 内部实现，升级需复核）:
  1) dtype 字符串 → paddle.bfloat16 对象
     （predictor 把 "bfloat16" 字符串传给 from_pretrained 被静默忽略、实际 fp32
      全程加载——官方 bug；改传对象才生效，单招 10.8×）
  2) siglip _supports_sdpa=True
     （_siglip.py 把 SDPA 门控写死 platform.system()=="Linux"，Windows 永远走
      eager fp32 物化 [B,H,L,L] 注意力矩阵；破除后走 SDPA，显存 ~4.7GB→安全余量）

版本守卫：paddlex 版本不是 3.7.x 时打印 WARNING 并回退无 patch 模式（不炸），
因为 patch 依赖内部实现，升级后需对照复核（若官方已修 dtype bug，patch 变
no-op 也无害）。

退出码: 0 成功 / 2 环境参数错误 / 3 CPU 拒绝 / 1 解析失败。
"""
from __future__ import annotations

import argparse
import json
import sys
import tempfile
import time
import traceback
from pathlib import Path

# Windows 控制台默认 GBK，强制 UTF-8 防打印崩溃
try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

PATCH_TARGET_PADDLEX = "3.7"  # 补丁针对 paddlex 3.7.2 内部实现

EXIT_OK = 0
EXIT_ENV = 2
EXIT_CPU = 3
EXIT_FAIL = 1


def _apply_speed_patches() -> list[str]:
    """应用两个提速 monkeypatch，返回已应用补丁说明列表。

    必须在 import PaddleOCRVL / 构建 pipeline 之前调用（补丁作用于类定义）。
    """
    import paddle  # noqa: F401  （getattr(paddle, d) 用）

    patches: list[str] = []
    # 1) dtype 字符串→对象：修 PaddleX predictor 静默 fp32 bug（spike 招2，10.8×）
    from paddlex.inference.models.doc_vlm.modeling import (
        PaddleOCRVLForConditionalGeneration as _M,
    )
    _orig_fp = _M.from_pretrained.__func__ if hasattr(_M.from_pretrained, "__func__") else None

    @classmethod
    def _fp(cls, *a, **k):
        d = k.get("dtype")
        if isinstance(d, str):
            k["dtype"] = getattr(paddle, d)
        return _orig_fp(cls, *a, **k)

    _M.from_pretrained = _fp
    patches.append("dtype str->paddle.bfloat16 object")

    # 2) siglip SDPA 破 Linux 门控（spike 招1，治本：不物化注意力矩阵）
    from paddlex.inference.models.doc_vlm.modeling.paddleocr_vl import _siglip
    _orig_init = _siglip.SiglipAttention.__init__

    def _patched_init(self, config):
        _orig_init(self, config)
        self._supports_sdpa = True

    _siglip.SiglipAttention.__init__ = _patched_init
    patches.append("siglip._supports_sdpa=True (Linux gate bypassed)")
    return patches


def _resolve_patches(log: dict) -> list[str]:
    """版本守卫：paddlex 3.7.x 打补丁，否则 WARNING 回退无 patch 模式。"""
    import paddlex
    ver = paddlex.__version__
    log["paddlex_version"] = ver
    if ver.startswith(PATCH_TARGET_PADDLEX):
        return _apply_speed_patches()
    print(f"[doc_vl][WARNING] paddlex {ver} 非 {PATCH_TARGET_PADDLEX}.x："
          f"提速补丁针对 3.7.2 内部实现，未应用（回退原生模式，密表页可能慢 10×+）。"
          f"升级后请对照 spike/aa7beb5 复核补丁。", file=sys.stderr)
    log["patches"] = []
    log["patch_warning"] = f"paddlex {ver} != {PATCH_TARGET_PADDLEX}.x, unpatched"
    return []


def _parse_pages(spec: str | None, total: int) -> tuple[int, int]:
    """'a-b'（1-based 闭区间）→ (0-based start, end_exclusive)。缺省全文。"""
    if not spec:
        return 0, total
    m = spec.split("-")
    if len(m) != 2 or not all(x.isdigit() for x in m):
        raise SystemExit(f"--pages 格式应为 a-b（1-based 闭区间），收到: {spec!r}")
    a, b = int(m[0]), int(m[1])
    if a < 1 or b < a or b > total:
        raise SystemExit(f"--pages {a}-{b} 超出范围（文件共 {total} 页）")
    return a - 1, b


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="doc_vl",
                                 description="PaddleOCR-VL 单文件解析（提速补丁版）")
    ap.add_argument("input", help="PDF / 图片路径")
    ap.add_argument("output", help="输出 markdown 路径（同目录落 .json 统计）")
    ap.add_argument("--dpi", type=int, default=150, help="PDF 渲染 DPI（默认 150）")
    ap.add_argument("--pages", default=None,
                    help="页范围 a-b（1-based 闭区间，仅 PDF；缺省全部页）")
    ap.add_argument("--allow-cpu", action="store_true",
                    help="允许 CPU 运行（默认拒绝：CPU 无 bf16，密表页 >10min）")
    ap.add_argument("--seal", action="store_true",
                    help="开启印章识别（默认关闭；含盖章件的批次建议开，无印章件保持关闭省时）")
    args = ap.parse_args(argv)

    src = Path(args.input)
    if not src.is_file():
        print(f"[doc_vl] 输入不存在: {src}", file=sys.stderr)
        return EXIT_ENV
    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)

    log: dict = {"input": str(src), "dpi": args.dpi, "pages_arg": args.pages}
    t_start = time.time()

    import paddle
    log["paddle_version"] = paddle.__version__
    device = "gpu" if paddle.device.is_compiled_with_cuda() else "cpu"
    log["device"] = device
    if device != "gpu" and not args.allow_cpu:
        print(f"[doc_vl] CPU 路径不可用（无 bf16，密表页首次前向 >10min，见集成设计 §5.1 红线3）。"
              f"确认要跑请加 --allow-cpu。", file=sys.stderr)
        return EXIT_CPU
    if device == "gpu":
        paddle.device.set_device("gpu:0")
        paddle.device.cuda.empty_cache()
        _ = (paddle.to_tensor([1.0]) + 1).numpy().tolist()  # 真实 kernel 冒烟

    patches = _resolve_patches(log)

    # ---- 准备输入：PDF 自行按 dpi 渲染临时 PNG（内嵌渲染 dpi 不可控）----
    from paddleocr import PaddleOCRVL

    tmpdir = None
    if src.suffix.lower() == ".pdf":
        import pymupdf
        doc = pymupdf.open(src)
        try:
            total = doc.page_count
            a, b = _parse_pages(args.pages, total)
            log["pages"] = f"{a + 1}-{b}/{total}"
            tmpdir = Path(tempfile.mkdtemp(prefix="doc_vl_"))
            paths = []
            for i in range(a, b):
                p = tmpdir / f"p{i + 1}.png"
                doc[i].get_pixmap(dpi=args.dpi).save(str(p))
                paths.append(str(p))
        finally:
            doc.close()
    else:
        paths = [str(src)]
        log["pages"] = "1-1/1"
    log["n_pages"] = len(paths)

    t0 = time.time()
    pipeline = PaddleOCRVL(device=device, use_seal_recognition=args.seal)
    log["seal_recognition"] = args.seal
    log["model_init_s"] = round(time.time() - t0, 1)

    t0 = time.time()
    try:
        results = pipeline.predict(paths)
    except Exception:
        log["predict_error"] = traceback.format_exc()
        out.with_suffix(out.suffix + ".json").write_text(
            json.dumps(log, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[doc_vl] 解析失败: {src}\n{log['predict_error'][-800:]}", file=sys.stderr)
        return EXIT_FAIL
    log["predict_s"] = round(time.time() - t0, 1)
    log["elapsed_s"] = round(time.time() - t_start, 1)

    # ---- 汇总 markdown（逐页提取 markdown_texts，page break 分隔）----
    md_parts = []
    for page in results:
        m = getattr(page, "markdown", None)
        txt = ""
        if isinstance(m, dict):
            t = m.get("markdown_texts", "")
            txt = t[0] if isinstance(t, list) and t else (t if isinstance(t, str) else "")
        elif isinstance(m, str):
            txt = m
        elif m is not None:
            try:
                txt = "\n".join(m)
            except TypeError:
                txt = str(m)
        md_parts.append(txt)
    md = "\n\n--- page break ---\n\n".join(md_parts)
    out.write_text(md, encoding="utf-8")

    log["md_chars"] = len(md)
    log["n_tables_html"] = md.count("<table")
    log["patches"] = patches
    stats_path = out.with_suffix(out.suffix + ".json")
    stats_path.write_text(json.dumps(log, ensure_ascii=False, indent=2), encoding="utf-8")

    if tmpdir is not None:
        import shutil
        shutil.rmtree(tmpdir, ignore_errors=True)

    print(f"[doc_vl] {src.name} 共{log['n_pages']}页 "
          f"init={log['model_init_s']}s predict={log['predict_s']}s "
          f"elapsed={log['elapsed_s']}s tables={log['n_tables_html']} -> {out}")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
