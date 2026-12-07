# -*- coding: utf-8 -*-
"""MinerU 示例集团 AI Hub 新契约封装（multipart 版）。

接口：POST <模型平台端点>/other_api/mineru/file_parse
- multipart 表单：files=(filename, bytes, mime) + language=zh
  + backend=hybrid-auto-engine | vlm-auto-engine | pipeline
  + return_middle_json=true（可选，pipeline 后端逐 span 给 score+bbox）
- 同步返回 JSON，正文在 results.{文件名}.md_content

与旧封装（mail_zhidu/mineru_api.py，base64 JSON 契约）不兼容，故独立成文。
"""
from __future__ import annotations

import sys, io, json, os, time
# stdout 只在没有 utf-8 包装时重包一次——并发 exec 本模块（pipeline 每调用
# 动态加载一次）时无条件重包会把 sys.stdout 链上的旧 TextIOWrapper GC 掉、
# 关闭底层 buffer，触发 "I/O operation on closed file"（2026-09-21 实测）。
if getattr(sys.stdout, "encoding", None) != "utf-8":
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
import requests
from pathlib import Path

API_BASE = os.environ.get("MINERU_API_BASE", "")  # 自建/第三方 MinerU 服务端点，未配置即报错
ENDPOINT = f"{API_BASE}/other_api/mineru/file_parse"
TIMEOUT = 300          # 单次请求 5 min（服务端同步解析）
RETRIES = 3            # 失败/空结果重试次数
RETRY_BACKOFF = 2.0    # 重试间隔基数（秒），第 n 次等 n*BACKOFF

MIME_MAP = {'.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
            '.gif': 'image/gif', '.bmp': 'image/bmp', '.webp': 'image/webp',
            '.pdf': 'application/pdf'}

# pipeline 后端：MinerU 经典解析管线，return_middle_json=true 时逐 span 带
# OCR score+bbox（2026-11-25 活体探针实证，见 analysis/p1-parse-confidence/）。
BACKENDS = ("hybrid-auto-engine", "vlm-auto-engine", "pipeline")


def parse_file(path: str, backend: str = "vlm-auto-engine",
               language: str = "zh", retries: int = RETRIES,
               return_middle_json: bool = False) -> dict:
    """调 MinerU hub file_parse（multipart 新契约）。

    返回 {ok, md, elapsed, backend, error?, raw?, middle_json?, version?}：
    - md：results.{文件名}.md_content（无表格内容时回退拼接 text 字段）
    - return_middle_json=True 时表单加 return_middle_json="true"，响应带
      results.{文件名}.middle_json（JSON 字符串，解析成 dict 带回）
    - version：hub 响应顶层 version（实测 "3.1.11"，2026-11-25 探针）
    """
    if not API_BASE:
        return {"ok": False, "error": "MinerU 端点未配置（环境变量 MINERU_API_BASE）"}
    p = Path(path)
    if backend not in BACKENDS:
        return {"ok": False, "error": f"未知 backend: {backend}（可选 {BACKENDS}）"}
    mime = MIME_MAP.get(p.suffix.lower(), "application/octet-stream")
    last_err = "unknown"
    t0 = time.time()
    for attempt in range(1, retries + 1):
        try:
            with open(p, "rb") as f:
                files = {"files": (p.name, f, mime)}
                data = {"language": language, "backend": backend}
                if return_middle_json:
                    data["return_middle_json"] = "true"
                resp = requests.post(ENDPOINT, files=files, data=data, timeout=TIMEOUT)
        except requests.exceptions.Timeout:
            last_err = f"timeout {TIMEOUT}s"
        except Exception as e:
            last_err = f"{type(e).__name__}: {e}"
        else:
            if resp.status_code != 200:
                last_err = f"HTTP {resp.status_code}: {resp.text[:300]}"
            else:
                try:
                    payload = resp.json()
                except Exception:
                    last_err = f"json_decode: {resp.text[:300]}"
                else:
                    # 契约：results.{文件名}.md_content
                    results = payload.get("results") if isinstance(payload, dict) else None
                    md = None
                    if isinstance(results, dict):
                        for _, r in results.items():
                            if isinstance(r, dict) and r.get("md_content"):
                                md = r["md_content"]
                                break
                    if md and md.strip():
                        out = {"ok": True, "md": md, "elapsed": round(time.time() - t0, 1),
                               "backend": backend, "raw": payload}
                        _attach_extras(out, payload, return_middle_json)
                        return out
                    # 个别引擎只回 text 字段，做一次弱回退
                    texts = []
                    if isinstance(results, dict):
                        for _, r in results.items():
                            if isinstance(r, dict) and r.get("text"):
                                texts.append(r["text"])
                    if texts:
                        out = {"ok": True, "md": "\n\n".join(texts),
                               "elapsed": round(time.time() - t0, 1),
                               "backend": backend, "raw": payload, "fallback": "text"}
                        _attach_extras(out, payload, return_middle_json)
                        return out
                    last_err = f"空结果: {json.dumps(payload, ensure_ascii=False)[:300]}"
        if attempt < retries:
            time.sleep(attempt * RETRY_BACKOFF)
    return {"ok": False, "error": last_err, "elapsed": round(time.time() - t0, 1),
            "backend": backend}


def _attach_extras(out: dict, payload: dict, want_middle_json: bool):
    """成功结果附加 additive 字段：hub version 与（请求时的）middle_json。"""
    ver = payload.get("version")
    if ver:
        out["version"] = ver
    if not want_middle_json:
        return
    results = payload.get("results")
    if not isinstance(results, dict):
        return
    for _, r in results.items():
        if not (isinstance(r, dict) and r.get("middle_json")):
            continue
        mj = r["middle_json"]
        if isinstance(mj, str):
            try:
                mj = json.loads(mj)
            except json.JSONDecodeError:
                return
        if isinstance(mj, dict):
            out["middle_json"] = mj
        return


def parse_file_both_engines(path: str, language: str = "zh") -> dict:
    """各 backend 各跑一次，返回 {backend: result_dict}（供对决/灰度）。"""
    return {b: parse_file(path, backend=b, language=language) for b in BACKENDS}


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("用法: python mineru_hub.py <文件> [backend]   # backend 缺省全部 BACKENDS 都跑")
        sys.exit(0)
    fp = sys.argv[1]
    backends = [sys.argv[2]] if len(sys.argv) > 2 else list(BACKENDS)
    for b in backends:
        r = parse_file(fp, backend=b)
        tag = "OK " if r.get("ok") else "FAIL"
        print(f"[{tag}] {b}  elapsed={r.get('elapsed')}s  err={r.get('error', '')}")
        if r.get("ok"):
            print(r["md"][:1200])
            print("..." if len(r["md"]) > 1200 else "")
