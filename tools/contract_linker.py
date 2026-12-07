#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""contract_linker.py — 合同实体链接器（语义消解合同键断裂）

背景：义务引擎 594 条义务中 530 条无法核查，主因之一是「合同连接键失效」——
台账（合同编号/名称）与审批单/提取件（语料文件名）对不上。本工具用语义相似度
把台账行与语料合同文件重新挂接，输出键映射表 + 人工队列。

三方数据源（本工具消费前两方，第三方付款执行表由上游程序L已核查）：
  A. 合同台账增强版 xlsx（审批单编号 / 合同名称 / 文件类型 / 合同金额元）
  B. extracted l1_text / l2_struct 合同文件清单（文件名 + doc_type / parties，
     l2_struct 的 *.json 优先；退化为 l1_text 的 *.md 时 doc_type/parties 留空）
  C. industry yaml（可选，contract_linker 段可追加 aliases / boilerplate）

流程：
  1. 规范化：全半角统一（NFKC）、繁简统一（内置字表，装了 opencc 则优先）、
     去文件名键前缀（物业公司-<键>- / <业务码>-）、去部门标签与日期段、
     去样板词（示例商场/年份/服务项目/审批单/审批流程/用印流程/扫描件/最终版…）
  2. 向量化：优先示例集团平台 Qwen3-Embedding（OpenAI 兼容 /v1/embeddings，
     key 从 pi models.json 取），按候选序降级（bge-m3 → 本地 hash/字符 n-gram，
     本地降级在「向量质量」列标注，阈值口径不变）
  3. 分档+裁决：cos≥--auto-threshold(0.90) 自动连；0.70–0.90 调 qwen-max
     文本模式裁决（输出 JSON {same, confidence, reason}）；<0.70 挂人工队列 CSV
  4. 输出：合同键映射表.xlsx（A_映射明细 / B_修复统计）+ 人工队列.csv

CLI:
  python tools/contract_linker.py --contracts <台账xlsx> --files <l2_struct目录> -o <输出目录>
      [--dry-run] [--industry yaml] [--embed-model Qwen3-Embedding] [--judge-model qwen-max]
      [--auto-threshold 0.90] [--judge-threshold 0.70] [--models-json config/models.json]

--dry-run：只算相似度与分档，不调用裁决模型（「未裁决(dry-run)」）。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
import time
import unicodedata
import urllib.request
from difflib import SequenceMatcher
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

DEFAULT_MODELS_JSON = os.environ.get("AUDIT_MODELS_CONFIG", str(Path(__file__).resolve().parent.parent / "config" / "models.json"))
DEFAULT_PROVIDER = os.environ.get("AUDIT_PROVIDER", "default")
DEFAULT_BASE = os.environ.get("AUDIT_BASE_URL", "")
# 候选嵌入模型（按序探测，首个可用者胜出；Qwen3-Embedding 为规格首选，bge-m3 为示例集团平台实测可用项）
EMBED_MODEL_CANDIDATES = ["Qwen3-Embedding", "bge-m3"]
JUDGE_SYSTEM = (
    "你是合同档案对齐专家。判断「台账记录」与「语料文件」是否指向同一份合同。"
    "同一合同关系仅限：合同正本、其审批单、其补充协议/结算协议（同一服务期间）互相归属。"
    "不得因服务事项大类相同、供应商相同或前后年度续期/续签而判同一——"
    "不同年度/期间的合同（如 2022-2023 年度与 2023-2024 年度的保洁合同）属于不同合同。"
    "严格只输出 JSON：{\"same\": true|false, \"confidence\": 0到1的小数, \"reason\": \"不超过50字\"}，不要输出其他内容。"
)

# ---------------------------------------------------------------- 繁简统一
_TRAD2SIM = {
    "協": "协", "議": "议", "務": "务", "維": "维", "保": "保", "潔": "洁",
    "電": "电", "車": "车", "場": "场", "樓": "楼", "業": "业", "項": "项",
    "購": "购", "銷": "销", "額": "额", "賬": "账", "帳": "帐", "檔": "档",
    "詢": "询", "問": "问", "約": "约", "書": "书", "掃": "扫", "描": "描",
    "蓋": "盖", "章": "章", "標": "标", "段": "段", "補": "补", "充": "充",
    "協議": "协议", "服務": "服务", "物業": "物业", "維保": "维保", "維修": "维修",
    "保潔": "保洁", "保安": "保安", "電梯": "电梯", "車場": "车场", "樓宇": "楼宇",
    "檔案": "档案", "掃描": "扫描", "蓋章": "盖章", "標段": "标段", "補充": "补充",
    "協會": "协会", "發": "发", "票": "票", "據": "据", "證": "证", "照": "照",
    "營": "营", "業執": "业执", "開": "开", "戶": "户", "許": "许", "可": "可",
    "證": "证", "圖": "图", "紙": "纸", "質": "质", "檢": "检", "測": "测",
    "調": "调", "壓": "压", "氣": "气", "燃": "燃", "熱": "热", "冷": "冷",
    "凍": "冻", "卻": "却", "機": "机", "組": "组", "設": "设", "備": "备",
    "環": "环", "衛": "卫", "綠": "绿", "植": "植", "租": "租", "賃": "赁",
    "養": "养", "護": "护", "蟲": "虫", "害": "害", "防": "防", "治": "治",
    "煙": "烟", "油": "油", "汙": "污", "水": "水", "電": "电", "費": "费",
    "結": "结", "算": "算", "竣": "竣", "工": "工", "驗": "验", "收": "收",
    "變": "变", "更": "更", "換": "换", "廢": "废", "舊": "旧", "麵": "面",
    "積": "积", "儲": "储", "庫": "库", "區": "区", "層": "层", "負": "负",
    "門": "门", "窗": "窗", "牆": "墙", "體": "体", "燈": "灯", "光": "光",
    "照": "照", "明": "明", "監": "监", "控": "控", "巡": "巡", "檢": "检",
    "報": "报", "警": "警", "滅": "灭", "火": "火", "栓": "栓", "泵": "泵",
    "房": "房", "風": "风", "機": "机", "管": "管", "線": "线", "槽": "槽",
    "藥": "药", "劑": "剂", "綠": "绿", "籬": "篱", "笆": "笆",
}

try:
    from opencc import OpenCC  # type: ignore

    _OPENCC = OpenCC("t2s")
except Exception:
    _OPENCC = None


def trad2simp(s: str) -> str:
    if _OPENCC is not None:
        return _OPENCC.convert(s)
    return "".join(_TRAD2SIM.get(ch, ch) for ch in s)


# ---------------------------------------------------------------- 规范化
# 地点别名（前缀/中缀剔除）
PLACE_ALIASES = ["示例商场", "示例集团集团", "示例集团", "示例集团", "北京试点项目", "试点项目"]
# 部门标签：形如 「-客户服务部」「_安全管理部 2023.07.01-2024.06.30」「物业客户服务部-」「物业客服部-」
_DEPT_PATTERNS = [
    re.compile(r"[-_—]?(物业)?(客户服务部|客服部|客户部|服务部|工程维修部|维修部|品质管理部|品质部|安全管理部|安全部|人力资源部|人事部|行政部|综合部|财务部|物业部)(?![\u4e00-\u9fff])?\s*(\d{4}[.年/-]\s*\d{1,2}[.月/-]\s*\d{0,2}日?\s*[-—~至到]+\s*\d{4}[.年/-]\s*\d{1,2}[.月/-]\s*\d{0,2}日?)?"),
    re.compile(r"示例商场[-_](物业)?(客户服务部|客服部|工程维修部|品质管理部|安全管理部|人力资源部)[-_]"),
]
# 样板词（出现即剔除）
BOILERPLATE = [
    "审批流程", "用印流程", "审批单", "审批表", "审批", "申请单", "流程单", "流程",
    "盖章扫描件", "扫描件", "扫描版", "盖章版", "签字版", "最终版", "定稿",
    "原件", "复印件", "电子版", "纸质版",
]
_DATE_RANGE = re.compile(r"[（(]?\s*(19|20)\d{2}[.年/-]\s*\d{1,2}[.月/-]\s*\d{0,2}\s*日?\s*[-—~至到]+\s*(19|20)?\d{2}[.年/-]\s*\d{1,2}[.月/-]\s*\d{0,2}\s*日?\s*[)）]?")
_YEAR_PATTERNS = [
    re.compile(r"(?<!\d)(19|20)\d{2}\s*[-—~至到]\s*(19|20)?\d{2}\s*年?度?"),   # 2023-2024(年/度)
    re.compile(r"(?<!\d)(19|20)\d{2}\s*年\s*度?"),                           # 2023年 / 2023年度
    re.compile(r"(?<!\d)(19|20)\d{2}(?!\d)"),                                # 裸 4 位年份
    re.compile(r"(?<!\d)\d{2}\s*年\s*度?"),                                  # 2 位年份（24年）
]
# 括号注：仅剔除噪声性内容（日期/数字/扫描/附件/版本…），保留纯中文实质标注（如 二标段、消防电源）
_PAREN_NOISE = re.compile(r"[\d\s.年/月/日#\-—_~至到]|扫描|盖章|最终|版|复印件|原件|电子版|含附件|附件|招标|报价|草案|修订")
_EXT = re.compile(r"\.(pdf|docx?|xlsx?|pptx|png|jpe?g|tiff?|json|md)$", re.I)
_KEY_PREFIX = re.compile(r"^(物业公司|商业物业|物业)[-_](\d{4}-\d{1,4})[-_]?")


def _strip_key_prefix(s: str) -> str:
    """去掉文件名键前缀（物业公司-<编号>-）；年份签名必须基于去键文本，否则
    「物业公司-2023-66」会被年份区间正则误读为 2023—2066 的跨度。"""
    return _KEY_PREFIX.sub("", s)


_BIZCODE_PREFIX = re.compile(r"^[A-Z]{2,4}[-_]\d{2}[-_]\d{1,4}[-_]?")
_PUNCT = re.compile(r"[《》〈〉“”\"'‘’\[\]【】()（）{}<>|｜/／\\·.,，。:：;；!！?？~～\-—_+*#＃=＝\s]+")
_COPY_MARK = re.compile(r"[（(]\s*\d+\s*[)）]$")


def normalize_name(raw: str | None, extra_aliases: list[str] | None = None,
                   extra_boilerplate: list[str] | None = None) -> str:
    """合同标题规范化：全半角统一 → 繁简统一 → 去键前缀 → 去部门/日期段 → 去样板词 → 去地点/年份/服务项目。"""
    if not raw or not str(raw).strip() or str(raw).lower() == "nan":
        return ""
    s = unicodedata.normalize("NFKC", str(raw)).lower()
    s = trad2simp(s)
    s = _EXT.sub("", s)
    s = _KEY_PREFIX.sub("", s)
    s = _BIZCODE_PREFIX.sub("", s)
    s = _COPY_MARK.sub("", s)
    # 部门标签（含尾随日期段）
    for _ in range(3):
        for pat in _DEPT_PATTERNS:
            s = pat.sub("", s)
    s = _DATE_RANGE.sub("", s)
    # 书名号；括号注仅剔除噪声内容（保留 二标段/消防电源 等实质标注）
    s = re.sub(r"《([^》]*)》", r"\1", s)

    def _paren_sub(m: re.match) -> str:
        return "" if _PAREN_NOISE.search(m.group(1)) else m.group(0)

    s = re.sub(r"[（(]([^()（）]{0,40})[)）]", _paren_sub, s)
    # 样板词
    for w in BOILERPLATE + (extra_boilerplate or []):
        s = s.replace(w, "")
    # 地点别名
    for w in (extra_aliases or []) + PLACE_ALIASES:
        s = s.replace(w, "")
    # 年份
    for pat in _YEAR_PATTERNS:
        s = pat.sub("", s)
    # 泛化名词（「服务项目等模式」）
    for w in ["服务项目", "项目", "服务", "物业公司", "物业管理", "公司"]:
        s = s.replace(w, "")
    s = _PUNCT.sub("", s)
    return s.strip()


# ---------------------------------------------------------------- 数据源 A：台账
def load_ledger(path: str) -> list[dict]:
    import pandas as pd

    xl = pd.ExcelFile(path)
    sheet = "合同台账" if "合同台账" in xl.sheet_names else xl.sheet_names[0]
    raw = xl.parse(sheet, header=None)
    hdr_idx = None
    for i in range(min(10, len(raw))):
        cells = [str(v).strip() for v in raw.iloc[i].tolist()]
        if "审批单编号" in cells and "合同名称" in cells:
            hdr_idx = i
            break
    if hdr_idx is None:
        raise SystemExit(f"[contract_linker] 台账 {path} 前 10 行找不到『审批单编号/合同名称』表头")
    df = xl.parse(sheet, header=hdr_idx)
    items = []
    for idx, row in df.iterrows():
        name = row.get("合同名称")
        key = row.get("审批单编号")
        items.append({
            "a_row": idx + hdr_idx + 2,  # excel 行号（1-based，含表头）
            "a_key": "" if pd.isna(key) else str(key).strip(),
            "a_name": "" if pd.isna(name) else str(name).strip(),
            "a_ftype": "" if pd.isna(row.get("文件类型")) else str(row.get("文件类型")).strip(),
            "a_amt": None if pd.isna(row.get("合同金额元")) else float(row.get("合同金额元")),
            "a_party": "" if pd.isna(row.get("乙方")) else str(row.get("乙方")).strip(),
        })
    return items


# ---------------------------------------------------------------- 数据源 B：语料合同文件
_CONTRACTISH = re.compile(r"合同|协议|约定书|审批单|审批表")
_EXCLUDE = re.compile(
    r"考勤|花名册|打卡|演练|问卷|会议纪要|会议记录|联系函|请示|发票|回单|满意度|盘点|"
    r"报价|承诺书|营业执照|许可证|指标|成绩单|通知|纪要|签到|照片|图纸|清单$"
)


def _extract_b_key(stem: str) -> str:
    m = re.match(r"^(物业公司|商业物业|物业)[-_](\d{4}-\d{1,4})[-_\s]", stem)
    if m:
        return m.group(2)
    m = re.search(r"物业合同[-_](\d{4}-\d{1,4})", stem)
    if m:
        return m.group(1)
    return ""


def scan_corpus(path: str) -> list[dict]:
    root = Path(path)
    files: list[Path] = []
    if root.is_file():
        files = [root]
    else:
        # l2_struct 的 *.json 优先；无 json 时退化为 l1_text 的 *.md
        files = sorted(root.rglob("*.json"))
        if not files:
            files = sorted(root.rglob("*.md"))
    items = []
    for f in files:
        stem = f.name
        stem = re.sub(r"\.(json|md)$", "", stem)
        stem_noext = re.sub(r"\.(pdf|docx?|xlsx?|pptx|png|jpe?g|tiff?)$", "", stem, flags=re.I)
        doc_type, parties, amounts, code = "", [], [], ""
        if f.suffix == ".json":
            try:
                d = json.loads(f.read_text(encoding="utf-8"))
                doc_type = str(d.get("doc_type", "") or "")
                parties = [str(p) for p in (d.get("parties") or []) if p]
                amts = d.get("amounts") or []
                amounts = [str(a) for a in amts[:3]]
                other = d.get("other") or {}
                code = str(other.get("合同编码", "") or "")
            except Exception:
                pass
        contractish = bool(_CONTRACTISH.search(stem_noext) or _CONTRACTISH.search(doc_type))
        if not contractish or _EXCLUDE.search(stem_noext):
            continue
        b_key = _extract_b_key(stem_noext)
        if not b_key and code:
            m = re.search(r"(\d{4}-\d{1,4})", code)
            if m:
                b_key = m.group(1)
        items.append({
            "b_path": str(f),
            "b_stem": stem_noext,
            "b_key": b_key,
            "b_dtype": doc_type,
            "b_parties": parties,
            "b_amts": amounts,
            "b_code": code,
        })
    return items


# ---------------------------------------------------------------- 向量化
class ApiEmbedder:
    """示例集团平台 OpenAI 兼容 /v1/embeddings，按候选序探测模型。"""

    def __init__(self, base: str, api_key: str, candidates: list[str], timeout: int = 60):
        self.base = base.rstrip("/")
        self.key = api_key
        self.timeout = timeout
        self.model = None
        for m in candidates:
            try:
                v = self._call(["探测"], m)
                if v and v[0]:
                    self.model = m
                    break
            except Exception as e:
                print(f"[embed] 模型 {m} 不可用：{e}", file=sys.stderr)
        if self.model is None:
            raise RuntimeError("所有平台嵌入模型均不可用")

    def _call(self, texts: list[str], model: str) -> list[list[float]]:
        req = urllib.request.Request(
            self.base + "/embeddings",
            data=json.dumps({"model": model, "input": texts}).encode("utf-8"),
            headers={"Authorization": "Bearer " + self.key, "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            payload = json.loads(r.read().decode("utf-8"))
        return [d["embedding"] for d in payload["data"]]

    def embed(self, texts: list[str]) -> list[list[float]]:
        out: list[list[float]] = []
        B = 64
        for i in range(0, len(texts), B):
            out.extend(self._call(texts[i:i + B], self.model))
            time.sleep(0.2)
        return out

    @property
    def quality(self) -> str:
        return self.model


class LocalEmbedder:
    """本地 hash-特征 + 字符 n-gram 相似度（平台不可用的降级档，质量降级标注）。"""

    def embed(self, texts: list[str]) -> list[list[float]]:
        return [self._featurize(t) for t in texts]

    @staticmethod
    def _featurize(s: str) -> list[float]:
        grams: dict[str, float] = {}
        for n in (2, 3):
            for i in range(len(s) - n + 1):
                g = s[i:i + n]
                grams[g] = grams.get(g, 0.0) + 1.0
        v = [0.0] * 2048
        for g, w in grams.items():
            h = hash(g) % 2048
            v[h] += w
        norm = math.sqrt(sum(x * x for x in v)) or 1.0
        return [x / norm for x in v]

    def local_score(self, a: str, b: str) -> float:
        """字符 n-gram Dice 与 difflib 比值混合（与向量分同口径 0..1）。"""
        def grams(s: str, n: int) -> set:
            return {s[i:i + n] for i in range(len(s) - n + 1)} if len(s) >= n else {s}

        d2 = 2 * len(grams(a, 2) & grams(b, 2)) / max(1, len(grams(a, 2)) + len(grams(b, 2)))
        d3 = 2 * len(grams(a, 3) & grams(b, 3)) / max(1, len(grams(a, 3)) + len(grams(b, 3)))
        dl = SequenceMatcher(None, a, b).ratio()
        return round(0.3 * d2 + 0.4 * d3 + 0.3 * dl, 4)

    @property
    def quality(self) -> str:
        return "本地hash-ngram降级"


def cosine(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a)) or 1.0
    nb = math.sqrt(sum(y * y for y in b)) or 1.0
    return dot / (na * nb)


# ---------------------------------------------------------------- 裁决（qwen-max 文本模式）
def judge_pair(a: dict, b: dict, a_norm: str, b_norm: str, base: str, api_key: str,
               model: str, timeout: int = 90) -> dict:
    def build_prompt() -> list[dict]:
        amt_a = f"{a['a_amt']:.2f}" if a.get("a_amt") is not None else "（空）"
        party_a = a.get("a_party") or ""
        party_a = party_a if re.search(r"公司|事务所|中心|院|部", party_a) else ""
        user = (
            "判断以下「台账记录」与「语料文件」是否指向同一份合同（含正本/审批单/补充协议/结算协议互属）。\n\n"
            f"【台账记录】\n- 审批单编号（键A）：{a.get('a_key') or '（空）'}\n"
            f"- 原始名称：{a.get('a_name') or '（空）'}\n"
            f"- 规范化名称：{a_norm or '（空）'}\n"
            f"- 文件类型：{a.get('a_ftype') or '（空）'}\n"
            f"- 合同金额(元)：{amt_a}\n"
            f"- 乙方：{party_a or '（空/不可信列）'}\n\n"
            f"【语料文件】\n- 文件名键（键B）：{b.get('b_key') or '（无键）'}\n"
            f"- 原始文件名：{b.get('b_stem')}\n"
            f"- 规范化名称：{b_norm or '（空）'}\n"
            f"- doc_type：{b.get('b_dtype') or '（空）'}\n"
            f"- 签约方(parties)：{'、'.join(b.get('b_parties') or []) or '（空）'}\n"
            f"- 金额线索：{'；'.join(b.get('b_amts') or [])[:120] or '（空）'}\n\n"
            "注意：键A≠键B 不代表非同一合同（本任务正是要修复键断裂）；"
            "同一服务事项的多年度/多期合同、正本与补充协议视为同一合同关系；不同供应商或标的不同则不是。"
        )
        return [{"role": "system", "content": JUDGE_SYSTEM}, {"role": "user", "content": user}]

    last_err = ""
    for attempt in range(2):
        try:
            req = urllib.request.Request(
                base.rstrip("/") + "/chat/completions",
                data=json.dumps({
                    "model": model,
                    "messages": build_prompt(),
                    "temperature": 0.0,
                    "max_tokens": 300,
                }).encode("utf-8"),
                headers={"Authorization": "Bearer " + api_key, "Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=timeout) as r:
                payload = json.loads(r.read().decode("utf-8"))
            text = payload["choices"][0]["message"]["content"].strip()
            m = re.search(r"\{[^{}]*\}", text, re.S)
            if not m:
                raise ValueError(f"响应无 JSON：{text[:120]}")
            d = json.loads(m.group(0))
            return {
                "same": bool(d.get("same")),
                "confidence": max(0.0, min(1.0, float(d.get("confidence", 0.5)))),
                "reason": str(d.get("reason", ""))[:200],
            }
        except Exception as e:
            last_err = str(e)
            time.sleep(1.5)
    return {"same": False, "confidence": 0.0, "reason": f"裁决失败：{last_err[:150]}"}


# ---------------------------------------------------------------- 主流程
def main() -> None:
    ap = argparse.ArgumentParser(description="合同实体链接器（语义消解合同键断裂）")
    ap.add_argument("--contracts", required=True, help="合同台账增强版 xlsx")
    ap.add_argument("--files", required=True, help="l2_struct / l1_text 目录（或单个文件）")
    ap.add_argument("-o", "--output", required=True, help="输出目录（生成 合同键映射表.xlsx + 人工队列.csv）")
    ap.add_argument("--industry", help="行业 yaml（可选，contract_linker.aliases / .boilerplate 并入规范化）")
    ap.add_argument("--dry-run", action="store_true", help="只算相似度与分档，不调用裁决模型")
    ap.add_argument("--embed-model", action="append", default=None,
                    help="嵌入模型候选（可多次传入，按序探测；默认 Qwen3-Embedding→bge-m3）")
    ap.add_argument("--judge-model", default="qwen-max", help="裁决模型（默认 qwen-max）")
    ap.add_argument("--auto-threshold", type=float, default=0.90, help="自动连接阈值（默认 0.90）")
    ap.add_argument("--judge-threshold", type=float, default=0.70, help="人工队列阈值（默认 0.70）")
    ap.add_argument("--models-json", default=DEFAULT_MODELS_JSON, help=f"pi models.json 路径（默认 {DEFAULT_MODELS_JSON}）")
    args = ap.parse_args()

    out_dir = Path(args.output)
    out_dir.mkdir(parents=True, exist_ok=True)

    # ---- 行业 yaml（可选）
    extra_aliases: list[str] = []
    extra_boiler: list[str] = []
    if args.industry:
        try:
            import yaml
            y = yaml.safe_load(Path(args.industry).read_text(encoding="utf-8")) or {}
            cl = y.get("contract_linker") or {}
            extra_aliases = [str(x) for x in (cl.get("aliases") or [])]
            extra_boiler = [str(x) for x in (cl.get("boilerplate") or [])]
            print(f"[industry] 并入别名 {len(extra_aliases)} 个、样板词 {len(extra_boiler)} 个")
        except Exception as e:
            print(f"[industry] yaml 读取失败（按可选项忽略）：{e}", file=sys.stderr)

    # ---- 平台凭据
    base, api_key = os.environ.get("AUDIT_BASE_URL", DEFAULT_BASE), os.environ.get("AUDIT_API_KEY", "")
    if not api_key and Path(args.models_json).exists():
        try:
            mj = json.loads(Path(args.models_json).read_text(encoding="utf-8"))
            prov = mj.get("providers", {}).get(DEFAULT_PROVIDER, {})
            base = os.environ.get("AUDIT_BASE_URL") or prov.get("baseUrl") or base
            api_key = prov.get("apiKey", "")
        except Exception as e:
            print(f"[auth] models.json 读取失败：{e}", file=sys.stderr)
    if not api_key:
        print("[auth] 未取到平台 key（models.json 缺失且 AUDIT_API_KEY 未设置）", file=sys.stderr)
    if not base:
        raise SystemExit("[auth] API 端点未配置（AUDIT_BASE_URL 环境变量或 models.json baseUrl）")

    # ---- 数据
    A = load_ledger(args.contracts)
    B = scan_corpus(args.files)
    print(f"[data] 台账 A={len(A)} 行；语料合同文件 B={len(B)} 件（扫描 {args.files}）")
    if not B:
        raise SystemExit("[data] 语料侧无合同文件候选，检查 --files 路径")

    # ---- 规范化
    for a in A:
        a["a_norm"] = normalize_name(a["a_name"], extra_aliases, extra_boiler)
    for b in B:
        b["b_norm"] = normalize_name(b["b_stem"], extra_aliases, extra_boiler)
    a_empty = [a for a in A if not a["a_norm"]]
    print(f"[norm] 规范化后 A 空名称 {len(a_empty)} 行（将直接挂人工队列）")

    # ---- 向量化
    candidates = args.embed_model or EMBED_MODEL_CANDIDATES
    embedder = None
    if api_key:
        try:
            embedder = ApiEmbedder(base, api_key, candidates)
        except Exception as e:
            print(f"[embed] 平台嵌入不可用，降级本地相似度：{e}", file=sys.stderr)
    if embedder is None:
        embedder = LocalEmbedder()
    print(f"[embed] 向量质量档：{embedder.quality}")

    a_texts = [a["a_norm"] for a in A]
    b_texts = [b["b_norm"] for b in B]
    a_vec = embedder.embed(a_texts)
    b_vec = embedder.embed(b_texts)

    local = LocalEmbedder()
    scores: list[list[float]] = []
    for i, a in enumerate(A):
        row = []
        for j, b in enumerate(B):
            if embedder.quality.startswith("本地"):
                s = local.local_score(a["a_norm"], b["b_norm"])
            else:
                s = cosine(a_vec[i], b_vec[j])
                # 双方规范化后完全一致的，直接封顶（省裁决、防短名抖动）
                if a["a_norm"] and a["a_norm"] == b["b_norm"]:
                    s = 1.0
            row.append(round(s, 4))
        scores.append(row)

    # ---- 分档 + 裁决
    DTYPE_RANK = {"合同": 0, "补充协议": 1, "结算协议": 1, "审批单": 2}
    KEY_BONUS = 0.15  # 同键排序加权（仅影响候选排序，不进相似度列；编号一致是强先验）
    YEAR_BONUS = 0.05  # 双方原始名称年份有交集的排序加权
    YEAR_DEMOTE = -0.10  # 双方年份均可知但无交集的排序惩罚（跨年同名服务撞车，如多年度保洁合同）

    def year_sig(s: str) -> set:
        sig = set()
        for m in re.finditer(r"(?<!\d)((?:19|20)\d{2})\s*[-—~至到]\s*((?:19|20)?\d{2})(?!\d)", s):
            y1 = int(m.group(1))
            y2 = int(m.group(2)) if len(m.group(2)) == 4 else y1 // 100 * 100 + int(m.group(2))
            sig.update(range(min(y1, y2), max(y1, y2) + 1))
        for m in re.finditer(r"(?<!\d)((?:19|20)\d{2})(?!\d)", s):
            sig.add(int(m.group(1)))
        return sig

    A_YEAR = [year_sig(a["a_name"]) for a in A]
    B_YEAR = [year_sig(_strip_key_prefix(b["b_stem"])) for b in B]

    def rank_score(i: int, j: int) -> float:
        a, b = A[i], B[j]
        s = scores[i][j]
        if a["a_key"] and b["b_key"] and a["a_key"] == b["b_key"]:
            s += KEY_BONUS
        if A_YEAR[i] and B_YEAR[j]:
            s += YEAR_BONUS if (A_YEAR[i] & B_YEAR[j]) else YEAR_DEMOTE
        return s

    def pick_top(i: int, k: int = 3) -> list[tuple[int, float]]:
        def keyf(item: tuple) -> tuple:
            j, _ = item
            b = B[j]
            yov = len(A_YEAR[i] & B_YEAR[j]) if (A_YEAR[i] and B_YEAR[j]) else 0
            return (-rank_score(i, j), 0 if b["b_key"] and A[i]["a_key"] == b["b_key"] else 1,
                    -yov, DTYPE_RANK.get(b["b_dtype"], 3), -len(b["b_norm"]))

        seen: set = set()
        out = []
        for j, s in sorted(enumerate(scores[i]), key=keyf):
            tag = (B[j]["b_key"], B[j]["b_norm"])  # 同键同名重复件（多目录归档副本）只占一个候选位
            if tag in seen:
                continue
            seen.add(tag)
            out.append((j, s))
            if len(out) >= k:
                break
        return out

    norm_counts: dict[str, int] = {}
    for b in B:
        if b["b_norm"]:
            norm_counts[b["b_norm"]] = norm_counts.get(b["b_norm"], 0) + 1

    def auto_ok(i: int, j: int) -> bool:
        """自动连接（cos≥阈值前提下）须满足：
        ① 键一致（编号是先验）；或
        ② 规范化名称完全一致且该名称在语料侧唯一——防两类误连：
           - 『建筑/生活垃圾清运』这类近义 sibling（键不同、名不同但嵌入趋同）；
           - 跨年度同服务合同（去年份后名称撞车，如 2023-19 与 2024-21 网络招聘）。
        其余落裁决带，由裁决模型看原始名称（含年份/期间）定夺。"""
        a, b = A[i], B[j]
        if a["a_key"] and b["b_key"] and a["a_key"] == b["b_key"]:
            return True
        return bool(a["a_norm"] and a["a_norm"] == b["b_norm"] and norm_counts.get(b["b_norm"], 0) == 1)

    rows = []
    manual_rows = []
    n_auto = n_judge_same = n_judge_diff = n_manual_low = n_manual_empty = n_dry = n_judge_fail = 0
    t_judge = 0.0
    for i, a in enumerate(A):
        top = pick_top(i)
        best_j, best_s = top[0]
        bb = B[best_j]
        verdict, conf, reason, manual = "", None, "", False
        judged = []  # [(候选j, r)]
        guard_hit = best_s >= args.auto_threshold and not auto_ok(i, best_j)
        band = ""
        if not a["a_norm"]:
            verdict, manual = "人工队列-台账键名双空", True
            band = "（键名双空）"
            n_manual_empty += 1
        elif best_s >= args.auto_threshold and auto_ok(i, best_j):
            verdict, conf = "自动连接", round(best_s, 4)
            band = "≥自动阈值"
            n_auto += 1
        elif best_s >= args.judge_threshold:
            band = "裁决带" + ("(自动守卫拦截)" if guard_hit else "")
            if args.dry_run:
                verdict, manual = "未裁决(dry-run)", True
                n_dry += 1
            else:
                # 级联裁决：顶候选被否后，排序分仍达裁决带的次候选继续裁决（top-3 内、至多 3 个）
                for cand_j, cand_s in top:
                    if cand_s < args.judge_threshold:
                        break
                    t0 = time.time()
                    r = judge_pair(a, B[cand_j], a["a_norm"], B[cand_j]["b_norm"],
                                   base, api_key, args.judge_model)
                    t_judge += time.time() - t0
                    judged.append((cand_j, r))
                    if r["same"] and r["confidence"] > 0:
                        break
                if judged:
                    j0, r0 = judged[0]
                    conf, reason = round(r0["confidence"], 4), r0["reason"]
                if not judged:
                    verdict, manual = "人工队列-低相似", True
                    n_manual_low += 1
                elif judged[-1][1]["same"] and judged[-1][1]["confidence"] > 0:
                    best_j, best_s = judged[-1][0], scores[i][judged[-1][0]]
                    bb = B[best_j]
                    verdict = "裁决-同一合同"
                    conf = round(judged[-1][1]["confidence"], 4)
                    reason = judged[-1][1]["reason"]
                    if len(judged) > 1:
                        reason = f"顶候选({B[judged[0][0]]['b_stem'][:30]})被否：{judged[0][1]['reason']}；改用次候选——" + reason
                    n_judge_same += 1
                elif judged[-1][1]["confidence"] == 0.0 and judged[-1][1]["reason"].startswith("裁决失败"):
                    verdict, manual = "人工队列-裁决失败", True
                    reason = judged[-1][1]["reason"]
                    n_judge_fail += 1
                else:
                    verdict, manual = "裁决-非同一合同→人工队列", True
                    reason = "；".join(f"[{B[j]['b_stem'][:30]}] {r['reason']}" for j, r in judged)
                    n_judge_diff += 1
        else:
            verdict, manual = "人工队列-低相似", True
            band = "<人工阈值"
            n_manual_low += 1

        # 修复类型
        if verdict in ("自动连接", "裁决-同一合同"):
            if a["a_key"] and bb["b_key"] and a["a_key"] == bb["b_key"]:
                fix = "键一致·语义确认"
            elif a["a_key"] and bb["b_key"]:
                fix = f"断键修复:{a['a_key']}→{bb['b_key']}"
            elif not a["a_key"]:
                fix = "语义替代(台账无键)"
            else:
                fix = "语义挂接(文件无键)"
        else:
            fix = "未修复"

        alts = "; ".join(
            f"{B[j]['b_stem'][:38]}@{s:.3f}" for j, s in top[1:3] if s >= args.judge_threshold - 0.1
        )
        row = {
            "台账行号": a["a_row"], "源A键": a["a_key"], "源A名称": a["a_name"],
            "源A规范化": a["a_norm"], "源A金额": a["a_amt"], "源A类型": a["a_ftype"],
            "源B键": bb["b_key"], "源B文件": os.path.basename(bb["b_path"]),
            "源B名称": bb["b_stem"], "源B规范化": bb["b_norm"], "源B_doc_type": bb["b_dtype"],
            "源B_parties": "、".join(bb["b_parties"][:2]),
            "相似度": round(best_s, 4), "向量质量": embedder.quality,
            "分档": band,
            "裁决结果": verdict, "置信度": conf, "裁决理由": reason,
            "人工队列标记": "Y" if manual else "", "修复类型": fix, "备选B(≥0.6)": alts,
        }
        rows.append(row)
        if manual:
            hint = ""
            if a.get("a_amt") is not None:
                amt_hits = [b for b in B if any(
                    abs(_amt_of(x) - a["a_amt"]) < 1.0 for x in b["b_amts"] if _amt_of(x) is not None)]
                if amt_hits:
                    hint = "金额一致候选：" + "；".join(os.path.basename(h["b_path"]) for h in amt_hits[:3])
            manual_rows.append({
                "台账行号": a["a_row"], "源A键": a["a_key"], "源A名称": a["a_name"],
                "源A金额": a["a_amt"], "顶候选源B键": bb["b_key"], "顶候选源B文件": os.path.basename(bb["b_path"]),
                "顶候选相似度": round(best_s, 4), "裁决结果": verdict, "裁决理由": reason, "处置提示": hint,
            })

    # ---- 输出
    import pandas as pd

    dfm = pd.DataFrame(rows)
    dfc = pd.DataFrame(manual_rows)
    n_repair = int(dfm["修复类型"].str.contains("断键修复|语义替代|语义挂接").sum())

    stats = {
        "台账行数(A)": len(A), "语料合同文件数(B)": len(B),
        "向量质量档": embedder.quality, "嵌入模型": getattr(embedder, "model", "（本地）"),
        "裁决模型": args.judge_model, "dry_run": args.dry_run,
        "自动阈值": args.auto_threshold, "人工阈值": args.judge_threshold,
        "排序加权": f"同键{KEY_BONUS:+.2f}、年份交集{YEAR_BONUS:+.2f}、年份无交集{YEAR_DEMOTE:+.2f}（仅排序，不进相似度列）",
        "自动守卫": "自动档须 键一致 |（规范化同名且语料唯一）；近义服务/跨年撞车落裁决带",
        "自动连接": n_auto, "裁决-同一合同": n_judge_same, "裁决-非同一合同": n_judge_diff,
        "裁决失败": n_judge_fail, "未裁决(dry-run)": n_dry,
        "人工队列-低相似": n_manual_low, "人工队列-键名双空": n_manual_empty,
        "人工队列合计": len(manual_rows), "断键修复合计": n_repair,
        "裁决耗时秒": round(t_judge, 1),
    }
    dfs = pd.DataFrame(list(stats.items()), columns=["统计项", "值"])

    xlsx = out_dir / "合同键映射表.xlsx"
    with pd.ExcelWriter(xlsx, engine="openpyxl") as w:
        dfs.to_excel(w, sheet_name="B_修复统计", index=False)
        dfm.to_excel(w, sheet_name="A_映射明细", index=False)
        if not dfc.empty:
            dfc.to_excel(w, sheet_name="C_人工队列", index=False)
    csv = out_dir / "人工队列.csv"
    (dfc if not dfc.empty else pd.DataFrame(columns=list(manual_rows[0].keys()) if manual_rows else [])).to_csv(
        csv, index=False, encoding="utf-8-sig")

    print("\n===== 修复统计 =====")
    for k, v in stats.items():
        print(f"  {k}: {v}")
    print(f"\n输出：{xlsx}\n      {csv}")


_AMT_RE = re.compile(r"[¥￥]\s*([\d,]+\.?\d*)")


def _amt_of(text: str):
    m = _AMT_RE.search(str(text))
    return float(m.group(1).replace(",", "")) if m else None


if __name__ == "__main__":
    main()
