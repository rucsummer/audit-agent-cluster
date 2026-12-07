#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""identify_materials.py — 开卷识别：先看内容定资料类型（用户 2026-09-23 指示）

背景指示：资料类型不能只靠文件名/目录判断（历史项目反例：`电费/2023结算总表明细.xlsx`
按目录会被当成电费资料，开卷看内容是 ERP 商户结算全量明细，费用代码列覆盖所有
费用类型）。本工序在提取+前置去重之后、分析开工之前，对每个 l1_text 文件采样
开头 ~600 字 + 结构信号（表格管道符/表头关键词/数字密度），调平台模型判类型。

与前置去重（pipeline walk 阶段，playbook §4.1.2）的分工：
  去重管"要不要提"（重复件不进提取队列），识别管"是什么"（提取产物定类型）——
  顺序固定在去重之后：只对实际提取出来的语料开卷，识别结果不与重复件纠缠。

流程：
  1. 扫描 --dirs（默认 p0_pilot/extracted + extracted_archives 的 l1_text）
  2. 断点：--out 下 .identify_materials.done 记录已完成相对路径，可续跑；
     --retry-failed 把上次"状态=失败"的文件重新入队
  3. 每文件：采样 + 结构信号 → deepseek-chat（key 从 pi models.json 取，OpenAI
     兼容；并发 6；重试指数退避）；flash 探测不可用自动降级 qwen-max 并
     WARNING 留痕；思考默认关闭（分类任务提速），--thinking 可开
  4. 输出 <out>/数据资产清单.jsonl（每文件一条）+ 数据资产清单.xlsx
     （sheet1 每文件明细 / sheet2 类型×目录透视 / sheet3 类型分布）+ 数据资产清单.md
     （紧凑可读版，project_profile 派生件/defaultReads 追加项的数据源）

JSONL 记录字段：
  {path(l1相对路径,posix), 类型, 摘要(≤40字), 字段探测{has_商户/金额/日期/合同号…},
   建议用途(程序A—L|备查), 置信度, 结构信号, 模型, 状态(成功|空白|失败), 错误}

CLI:
  python tools/identify_materials.py                 # 历史项目默认全量（断点续跑）
  python tools/identify_materials.py --dirs A/l1_text B/l1_text -o <out>
      [--workers 6] [--retry-failed] [--thinking]
      [--models-json config/models.json]

资料类型分类法（MATERIAL_TYPES，固定 18 类，改这里+README）：
  ERP结算明细/科目余额表/序时账/财务报表/合同正文/合同审批单/抄表记录/结算单/
  缴费通知/考勤表/花名册/制度文件/会议纪要/台账/盘点表/验收报告/照片图像/其他
"""
from __future__ import annotations

import argparse
import json
import os
import random
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DIRS = [
    ROOT / "p0_pilot/extracted/l1_text",
    ROOT / "p0_pilot/extracted_archives/l1_text",
]
DEFAULT_OUT = ROOT / "p0_pilot/analysis"
DEFAULT_MODELS_JSON = os.environ.get("AUDIT_MODELS_CONFIG", str(Path(__file__).resolve().parent.parent / "config" / "models.json"))
DEFAULT_BASE = os.environ.get("AUDIT_BASE_URL", "")
FLASH_MODEL = os.environ.get("AUDIT_FLASH_MODEL", "deepseek-chat")  # 首选（便宜快）；不可用 → 自动降级
FALLBACK_MODEL = os.environ.get("AUDIT_FALLBACK_MODEL", "qwen-max")  # 降级档（WARNING 留痕）
DONE_NAME = ".identify_materials.done"
JSONL_NAME = "数据资产清单.jsonl"
XLSX_NAME = "数据资产清单.xlsx"
SAMPLE_CHARS = 600                     # 开头采样字数（指示口径 ~600）
SIGNAL_CHARS = 3000                    # 结构信号统计窗口（采样段之外略多取一点）
BLANK_MIN_CHARS = 8                    # 去空白后低于此长度 → 不烧模型，标"空白"

# ---------------- 资料类型分类法（固化常量；识别程序映射 DEFAULT_PROGRAM） ----------------
MATERIAL_TYPES = [
    ("ERP结算明细", "ERP/收费系统导出的商户结算全量明细（商户×费用项目×应收/实收/欠款，常含结算单号/费用代码）"),
    ("科目余额表", "会计科目余额表（科目编码/名称×期初/借贷发生/期末，或带客户供应商辅助核算）"),
    ("序时账", "按凭证日期/凭证号排列的分录流水（凭证号/科目/借方/贷方/摘要/制单人）"),
    ("财务报表", "资产负债表/利润表/现金流量表/收支表等定期报表"),
    ("合同正文", "合同/协议正文（标的/价款/权利义务/签章页等条款）"),
    ("合同审批单", "合同审批/用印/签订流程单据（审批意见/流程节点，非条款正文）"),
    ("抄表记录", "电表/水表/能源表读数记录（表号/月初月末读数/倍率/用量/变比）"),
    ("结算单", "单笔或单期结算单据（双方确认的结算凭证，非 ERP 全量明细形态）"),
    ("缴费通知", "供电局/水务/热力等公用事业单位缴费通知单/账单/发票"),
    ("考勤表", "考勤打卡明细/排班/出勤统计表"),
    ("花名册", "在册人员名单（姓名/岗位/入职日期/身份证/资质证书/供应商）"),
    ("制度文件", "规章制度/管理办法/职责说明/操作指引/应急预案/体系文件/模板样表"),
    ("会议纪要", "会议记录/纪要/决议/会商意见"),
    ("台账", "业务管理台账（设备/巡检/维修/保养/合同执行等日常记录汇总表）"),
    ("盘点表", "资产/物料/现金盘点清查记录"),
    ("验收报告", "工程/服务/货物验收报告或验收单"),
    ("照片图像", "现场照片/影像资料（内容为图像或其文字说明）"),
    ("其他", "无法归入以上类型的资料"),
]
TYPE_DEFS = dict(MATERIAL_TYPES)
TYPE_NAMES = [t for t, _ in MATERIAL_TYPES]

# 类型 → 默认建议用途（模型输出不合法时按此兜底；模型可按内容改写）
DEFAULT_PROGRAM = {
    "ERP结算明细": "程序A", "科目余额表": "程序E", "序时账": "程序F", "财务报表": "程序E",
    "合同正文": "程序L", "合同审批单": "程序L", "抄表记录": "程序C", "结算单": "程序A",
    "缴费通知": "程序C", "考勤表": "程序K", "花名册": "程序K", "制度文件": "备查",
    "会议纪要": "备查", "台账": "备查", "盘点表": "备查", "验收报告": "备查",
    "照片图像": "备查", "其他": "备查",
}
# 制度/背景型类型（对应覆盖台账"制度背景类-备查"，不进覆盖率分子分母）
BACKGROUND_TYPES = {"制度文件", "会议纪要", "其他"}

PROGRAM_MENU = (
    "程序A 收入完整性anti-join（台账vs收款记录）｜程序B 欠费业态基准预估（单价×面积×在营天数）｜"
    "程序C 计量连续性检验（抄表×代理变量）｜程序D 撤场前后铺对比（资源位自关联）｜"
    "程序E 骤降科目互记排查（全量检索）｜程序F 重复付款检测｜程序G 红冲重建分析｜"
    "程序H Benford首数检验｜程序I 往来账户未活动时长筛查｜程序J 数字一致性检查｜"
    "程序K 人员合规检查（年龄/资质/到岗）｜程序L 合同执行记录匹配三项筛查"
)

BASE_FIELDS = ["商户", "金额", "日期", "合同号"]  # 字段探测基础四项（模型可补充其他）

HEADER_KEYWORDS = [
    "商户名称", "店铺", "合同编号", "结算单号", "应收", "实收", "欠款", "费用代码", "费用项目",
    "科目编码", "科目名称", "期初余额", "借方", "贷方", "期末余额",
    "凭证号", "凭证日期", "摘要", "制单人", "过帐日期", "过账期间",
    "表号", "月初", "月末", "读数", "倍率", "变比", "用量", "电量", "水量",
    "姓名", "岗位", "入职", "身份证", "证书", "打卡", "出勤", "排班", "考勤",
    "供应商", "单价", "数量", "税率", "发票", "验收", "盘点", "审批", "用印",
]

PROMPT_SYSTEM = (
    "你是审计资料分类员。只根据【资料内容】判断类型，严禁猜测文件名或所属目录"
    "（目录常有误导：放在电费目录下的可能是全费用类型结算明细）。\n"
    "可选类型（18 类，定义附后）：\n" +
    "\n".join(f"- {name}：{definition}" for name, definition in MATERIAL_TYPES) +
    "\n\n输出严格 JSON（不要输出其他内容）：\n"
    '{"类型":"<18类之一>","摘要":"≤40字一句话说清这是什么资料",'
    '"字段":{"商户":true/false,"金额":true/false,"日期":true/false,"合同号":true/false,'
    '"<可按内容补充其他字段名,如用量/单价/科目/凭证号/人员>":true/false},'
    '"建议用途":"<程序A—程序L 之一，或 备查>","置信度":0.0}\n'
    "建议用途菜单：\n" + PROGRAM_MENU +
    "\n建议用途取值的判断：能直接喂给某道程序的取证/数据源资料挂该程序；"
    "制度规章/会议纪要/无法定型的杂项挂\"备查\"。摘要≤40字，置信度0~1。"
)

# 凭据读取（pi models.json → private 系 provider；env 优先；provider 名按候选序探测，
# models.json 曾被外部改为只留 default——按 baseUrl 兜底，别把工序绑死在名字上）
PROVIDER_CANDIDATES = [os.environ.get("AUDIT_PROVIDER", "default"), "default"]


def load_credentials(models_json: str) -> tuple[str, str]:
    base, api_key = os.environ.get("AUDIT_BASE_URL", DEFAULT_BASE), os.environ.get("AUDIT_API_KEY", "")
    p = Path(models_json)
    if not api_key and p.exists():
        try:
            providers = json.loads(p.read_text(encoding="utf-8")).get("providers", {})
            prov = next((providers[n] for n in PROVIDER_CANDIDATES
                         if n in providers and providers[n].get("apiKey")), {})
            if not prov:  # 兜底：第一个带 apiKey 的 provider
                prov = next((v for v in providers.values() if v.get("apiKey")), {})
            base = os.environ.get("AUDIT_BASE_URL") or prov.get("baseUrl") or base
            api_key = prov.get("apiKey", "")
        except Exception as e:
            print(f"[auth] models.json 读取失败：{e}", file=sys.stderr)
    if not api_key:
        raise SystemExit("[auth] 未取到平台 key（models.json 缺失且 AUDIT_API_KEY 未设置）")
    if not base:
        raise SystemExit("[auth] API 端点未配置（AUDIT_BASE_URL 环境变量或 models.json baseUrl）")
    return base.rstrip("/"), api_key


def chat_once(base: str, key: str, model: str, messages: list[dict], timeout: int,
              max_tokens: int, thinking: bool) -> str:
    body = {"model": model, "messages": messages, "temperature": 0.0, "max_tokens": max_tokens}
    if not thinking:
        body["chat_template_kwargs"] = {"enable_thinking": False}
    req = urllib.request.Request(
        base + "/chat/completions", data=json.dumps(body).encode("utf-8"),
        headers={"Authorization": "Bearer " + key, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        payload = json.loads(r.read().decode("utf-8"))
    return payload["choices"][0]["message"]["content"].strip()


def probe_model(base: str, key: str, model: str, attempts: int = 2, thinking: bool = False) -> bool:
    for i in range(attempts):
        try:
            chat_once(base, key, model, [{"role": "user", "content": "回复ok"}], 30, 8, thinking)
            return True
        except Exception:
            time.sleep(1.5 * (i + 1))
    return False


class ModelPool:
    """首选模型 + 降级档；运行中连续失败自动切换（WARNING 留痕）。"""

    def __init__(self, base: str, key: str, primary: str, fallback: str, thinking: bool):
        self.base, self.key = base, key
        self.primary, self.fallback = primary, fallback
        self.thinking = thinking
        self._lock = threading.Lock()
        self._fail_streak = 0
        self.model = primary
        if not probe_model(base, key, primary):
            print(f"WARNING: 首选模型 {primary} 不可用，降级 {fallback}", file=sys.stderr)
            self.model = fallback
            if not probe_model(base, key, fallback):
                raise SystemExit(f"[model] {primary} 与 {fallback} 均不可用，终止")
        print(f"[model] 识别模型={self.model}（首选 {primary} / 降级 {fallback}，思考={'开' if thinking else '关'}）")

    def call(self, messages: list[dict], max_tokens: int = 400, timeout: int = 90) -> str:
        last_err = ""
        for attempt in range(4):  # 重试指数退避：2s/4s/8s/16s + 抖动
            try:
                text = chat_once(self.base, self.key, self.model, messages, timeout, max_tokens, self.thinking)
                with self._lock:
                    self._fail_streak = 0
                return text
            except Exception as e:
                last_err = str(e)
                with self._lock:
                    self._fail_streak += 1
                    streak, model_now = self._fail_streak, self.model
                if streak >= 8:  # 运行中模型挂掉 → 探测对侧模型并切换
                    other = self.fallback if model_now == self.primary else self.primary
                    if probe_model(self.base, self.key, other, attempts=1, thinking=self.thinking):
                        with self._lock:
                            self.model, self._fail_streak = other, 0
                        print(f"WARNING: 连续失败 {streak} 次，运行中切换模型 {model_now} → {other}", file=sys.stderr)
                time.sleep(min(2 ** (attempt + 1), 16) + random.random())
        raise RuntimeError(f"模型调用失败(4次重试)：{last_err[:200]}")


# ---------------- 采样与结构信号 ----------------
def extract_sample(text: str) -> tuple[str, dict]:
    sample = text[:SAMPLE_CHARS]
    window = text[:SIGNAL_CHARS]
    lines = [ln for ln in window.splitlines() if ln.strip()]
    pipe_lines = sum(1 for ln in lines if "|" in ln)
    digits = sum(1 for ch in window if ch.isdigit())
    hits = [kw for kw in HEADER_KEYWORDS if kw in window]
    signals = {
        "字符数": len(text),
        "管道表格行占比": round(pipe_lines / len(lines), 3) if lines else 0.0,
        "数字密度": round(digits / max(1, len(window)), 3),
        "表头关键词命中": hits[:12],
    }
    return sample, signals


def build_user_prompt(signals: dict, sample: str) -> str:
    sig = (f"- 全文长度：{signals['字符数']} 字符\n"
           f"- 表格管道行占比：{signals['管道表格行占比']}\n"
           f"- 数字密度：{signals['数字密度']}\n"
           f"- 表头关键词命中：{'、'.join(signals['表头关键词命中']) or '（无）'}")
    return f"【结构信号】\n{sig}\n\n【资料内容（开头 {SAMPLE_CHARS} 字）】\n{sample}"


# 建议用途规范化：允许模型带说明（如"程序C（计量连续性）"），提取字母档；对侧兜底见 parse_response

# 标题回判（仍是内容信号，不是文件名）：模型判"其他"或低置信度，但采样段 Markdown 标题
# 落在某类型关键词上 → 按标题回判该类型、置信度封顶 0.6，备注留痕。近空提取件（如只有
# "## 结算总表明细"标题的 29 字节文件）由此归位，而不是掉进"其他"。
TITLE_OVERRIDES = [
    (re.compile(r"结算总表|结算明细|结算总表明细"), "ERP结算明细"),
    (re.compile(r"科目余额|科余"), "科目余额表"),
    (re.compile(r"序时账|日记账|凭证流水"), "序时账"),
    (re.compile(r"资产负债表|利润表|现金流量表"), "财务报表"),
    (re.compile(r"抄表|能耗明细|用电情况"), "抄表记录"),
    (re.compile(r"考勤|打卡"), "考勤表"),
    (re.compile(r"花名册|人员名册|在册人员"), "花名册"),
    (re.compile(r"缴费通知|账单|发票明细"), "缴费通知"),
    (re.compile(r"验收"), "验收报告"),
    (re.compile(r"盘点"), "盘点表"),
]
TITLE_RE = re.compile(r"^#{1,3}\s*([^\n|]{2,30})")


def title_override(sample: str, mtype: str, conf: float) -> tuple[str, float, str]:
    if mtype != "其他" and conf >= 0.4:
        return mtype, conf, ""
    m = TITLE_RE.search(sample)
    if not m:
        return mtype, conf, ""
    title = m.group(1).strip()
    for pat, t in TITLE_OVERRIDES:
        if pat.search(title):
            return t, min(conf, 0.6), f"标题「{title}」回判为{t}"
    return mtype, conf, ""


def parse_response(text: str) -> dict:
    """解析模型 JSON；类型不合法→其他；建议用途不合法→按类型兜底。"""
    m = re.search(r"\{.*\}", text, re.S)
    if not m:
        raise ValueError(f"响应无 JSON：{text[:120]}")
    d = json.loads(m.group(0))
    mtype = str(d.get("类型", "")).strip()
    note = ""
    if mtype not in TYPE_NAMES:
        note = f"模型类型[{mtype or '空'}]不在分类法，归其他"
        mtype = "其他"
    fields = d.get("字段") or {}
    field_probe = {}
    for name in BASE_FIELDS:
        field_probe[f"has_{name}"] = bool(fields.get(name, False))
    for k, v in fields.items():
        k = str(k).strip()
        if k and k not in BASE_FIELDS and len(field_probe) < 14:
            field_probe[f"has_{k}"] = bool(v)
    prog = str(d.get("建议用途", "")).strip()
    pm = re.search(r"程序\s*\(?\s*([A-L])", prog)
    if pm and "备查" not in prog[:pm.start()]:
        prog = f"程序{pm.group(1)}"            # 允许"程序C（计量连续性）"等带说明的写法
    elif "备查" in prog:
        prog = "备查"
    else:
        prog = DEFAULT_PROGRAM[mtype]
        note = (note + "；" if note else "") + f"建议用途非法，按类型兜底 {prog}"
    try:
        conf = max(0.0, min(1.0, float(d.get("置信度", 0.5))))
    except Exception:
        conf = 0.5
    summary = re.sub(r"\s+", "", str(d.get("摘要", "")))[:40]
    return {"类型": mtype, "摘要": summary, "字段探测": field_probe,
            "建议用途": prog, "置信度": conf, "备注": note, "模型建议原文": str(d.get("建议用途", "")).strip()[:60]}


# ---------------- 主流程 ----------------
def iter_targets(dirs: list[Path]):
    for d in dirs:
        if not d.exists():
            print(f"WARNING: 目录不存在，跳过：{d}", file=sys.stderr)
            continue
        for p in sorted(d.rglob("*.md")):
            if p.is_file():
                yield d, p


def load_done(done_path: Path) -> set[str]:
    if done_path.exists():
        return {ln.strip() for ln in done_path.read_text(encoding="utf-8").splitlines() if ln.strip()}
    return set()


def load_existing_jsonl(jsonl_path: Path) -> dict[str, dict]:
    recs: dict[str, dict] = {}
    if jsonl_path.exists():
        for line in jsonl_path.read_text(encoding="utf-8").splitlines():
            try:
                r = json.loads(line)
                recs[r["path"]] = r  # last-status 去重（与 build_coverage_ledger 同口径）
            except Exception:
                continue
    return recs


def main() -> None:
    ap = argparse.ArgumentParser(description="开卷识别：采样内容+结构信号，模型判资料类型（不靠文件名/目录）")
    ap.add_argument("--dirs", nargs="+", default=[str(d) for d in DEFAULT_DIRS],
                    help="l1_text 目录列表（默认 p0_pilot 两个提取根）")
    ap.add_argument("-o", "--out", default=str(DEFAULT_OUT), help="输出目录（默认 p0_pilot/analysis）")
    ap.add_argument("--workers", type=int, default=6, help="并发数（默认 6）")
    ap.add_argument("--retry-failed", action="store_true", help="把上次状态=失败的文件重新入队")
    ap.add_argument("--thinking", action="store_true", help="打开模型思考模式（默认关闭，分类提速）")
    ap.add_argument("--models-json", default=DEFAULT_MODELS_JSON, help=f"pi models.json 路径（默认 {DEFAULT_MODELS_JSON}）")
    ap.add_argument("--flash-model", default=FLASH_MODEL, help=f"首选识别模型（默认 {FLASH_MODEL}）")
    ap.add_argument("--fallback-model", default=FALLBACK_MODEL, help=f"降级模型（默认 {FALLBACK_MODEL}）")
    args = ap.parse_args()

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    jsonl_path = out_dir / JSONL_NAME
    done_path = out_dir / DONE_NAME
    xlsx_path = out_dir / XLSX_NAME

    dirs = [Path(d) for d in args.dirs]
    files = list(iter_targets(dirs))
    existing = load_existing_jsonl(jsonl_path)
    done = load_done(done_path)

    pending = []
    for d, p in files:
        rel = p.relative_to(d).as_posix()
        if rel in done:
            continue
        if args.retry_failed and existing.get(rel, {}).get("状态") != "失败":
            continue
        pending.append((d, p, rel))
    print(f"[scan] 语料文件 {len(files)}；已完成 {len(done)}；待识别 {len(pending)}")

    if pending:
        base, key = load_credentials(args.models_json)
        pool = ModelPool(base, key, args.flash_model, args.fallback_model, args.thinking)
        model_name = pool.model
    else:
        pool, model_name = None, Counter(r.get("模型", "") for r in existing.values()).most_common(1)[0][0] \
            if existing else ""
        print("[scan] 无待识别文件，直接重建汇总（本地，不调模型）")

    write_lock = threading.Lock()
    done_f = open(done_path, "a", encoding="utf-8")
    jsonl_f = open(jsonl_path, "a", encoding="utf-8")
    counters = {"ok": 0, "blank": 0, "fail": 0}
    t0 = time.time()

    def flush():
        done_f.flush()
        jsonl_f.flush()

    def process(d: Path, p: Path, rel: str) -> dict:
        try:
            text = p.read_text(encoding="utf-8", errors="replace")
        except Exception as e:
            return {"path": rel, "类型": "其他", "摘要": "", "字段探测": {}, "建议用途": "备查",
                    "置信度": 0.0, "结构信号": {}, "模型": pool.model, "状态": "失败",
                    "错误": f"文件读取失败:{e}"[:200]}
        stripped = re.sub(r"\s+", "", text)
        if len(stripped) < BLANK_MIN_CHARS:
            return {"path": rel, "类型": "其他", "摘要": "内容近乎空白（图像件或提取为空）",
                    "字段探测": {f"has_{k}": False for k in BASE_FIELDS}, "建议用途": "备查",
                    "置信度": 0.0, "结构信号": {"字符数": len(text)}, "模型": "",
                    "状态": "空白", "错误": ""}
        sample, signals = extract_sample(text)
        messages = [{"role": "system", "content": PROMPT_SYSTEM},
                    {"role": "user", "content": build_user_prompt(signals, sample)}]
        try:
            resp = pool.call(messages)
            r = parse_response(resp)
            r["类型"], r["置信度"], ov_note = title_override(sample, r["类型"], r["置信度"])
            if ov_note:
                r["备注"] = (r.get("备注") + "；" if r.get("备注") else "") + ov_note
                r["建议用途"] = DEFAULT_PROGRAM.get(r["类型"], "备查")
            r.update({"path": rel, "结构信号": signals, "模型": pool.model, "状态": "成功", "错误": ""})
            return r
        except Exception as e:
            return {"path": rel, "类型": "其他", "摘要": "", "字段探测": {}, "建议用途": "备查",
                    "置信度": 0.0, "结构信号": signals, "模型": pool.model, "状态": "失败",
                    "错误": str(e)[:200]}

    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futures = {ex.submit(process, d, p, rel): rel for d, p, rel in pending}
        for fut in as_completed(futures):
            rec = fut.result()
            with write_lock:
                jsonl_f.write(json.dumps(rec, ensure_ascii=False) + "\n")
                done_f.write(rec["path"] + "\n")
                flush()
                counters[{"成功": "ok", "空白": "blank", "失败": "fail"}.get(rec["状态"], "fail")] += 1
                n = sum(counters.values())
                if n % 50 == 0 or n == len(pending):
                    el = time.time() - t0
                    rate = n / el if el else 0
                    print(f"[prog] {n}/{len(pending)} 成功{counters['ok']} 空白{counters['blank']} "
                          f"失败{counters['fail']} 耗时{el:.0f}s 余时{(len(pending)-n)/max(rate,1e-9):.0f}s")
    done_f.close()
    jsonl_f.close()

    # ---- 汇总 Excel（last-status 合并全量记录）----
    merged = load_existing_jsonl(jsonl_path)
    print(f"[done] 全量记录 {len(merged)}（成功 {sum(1 for r in merged.values() if r.get('状态') == '成功')}）→ {xlsx_path}")
    write_summary_xlsx(merged, xlsx_path, dirs)
    write_summary_md(merged, out_dir / "数据资产清单.md", model_name)


def write_summary_xlsx(merged: dict[str, dict], xlsx_path: Path, dirs: list[Path]) -> None:
    from collections import Counter, defaultdict

    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    F_TITLE = Font(bold=True, size=13, color="1F4E79")
    F_NOTE = Font(size=9, color="595959", italic=True)
    F_HDR = Font(bold=True, size=10, color="FFFFFF")
    FILL_HDR = PatternFill("solid", fgColor="1F4E79")
    WRAP = Alignment(wrap_text=True, vertical="top")

    recs = sorted(merged.values(), key=lambda r: (r.get("类型", ""), r["path"]))
    top_dir = lambda p: p.split("/")[0] if "/" in p else "（根目录）"

    wb = Workbook()
    # ---- sheet1 每文件明细 ----
    ws = wb.active
    ws.title = "1-每文件明细"
    ws.cell(1, 1, "数据资产清单（开卷识别：内容定类型，不靠文件名/目录）").font = F_TITLE
    ws.cell(2, 1, "说明：tools/identify_materials.py 产出；每文件一行；类型为模型按采样内容+结构信号判定"
                  "（deepseek-chat，不可用自动降级 qwen-max）；状态=空白/失败的记录类型不可信，按路径留档。").font = F_NOTE
    ws.merge_cells(start_row=2, start_column=1, end_row=2, end_column=10)
    hdr = ["路径", "顶层目录", "类型", "摘要", "has_商户", "has_金额", "has_日期", "has_合同号",
           "其他字段", "建议用途", "置信度", "状态"]
    for j, h in enumerate(hdr, 1):
        c = ws.cell(4, j, h)
        c.font = F_HDR
        c.fill = FILL_HDR
    for i, r in enumerate(recs, 5):
        fp = r.get("字段探测", {})
        others = "、".join(k[3:] for k, v in fp.items() if v and k[3:] not in BASE_FIELDS)
        vals = [r["path"], top_dir(r["path"]), r.get("类型", ""), r.get("摘要", ""),
                fp.get("has_商户", ""), fp.get("has_金额", ""), fp.get("has_日期", ""),
                fp.get("has_合同号", ""), others, r.get("建议用途", ""), r.get("置信度", ""),
                r.get("状态", "")]
        for j, v in enumerate(vals, 1):
            ws.cell(i, j, v)
    ws.freeze_panes = "A5"
    for i, w in enumerate([62, 22, 12, 44, 9, 9, 9, 10, 22, 10, 8, 8], 1):
        ws.column_dimensions[get_column_letter(i)].width = w

    # ---- sheet2 类型×目录透视 ----
    pivot: dict[str, Counter] = defaultdict(Counter)
    for r in recs:
        if r.get("状态") == "成功":
            pivot[r.get("类型", "")][top_dir(r["path"])] += 1
    top_dirs = Counter()
    for r in recs:
        if r.get("状态") == "成功":
            top_dirs[top_dir(r["path"])] += 1
    dir_list = [d for d, _ in top_dirs.most_common(14)] + ["（其他目录）"]
    ws2 = wb.create_sheet("2-类型×目录透视")
    ws2.cell(1, 1, "类型 × 顶层目录 透视（仅成功记录）").font = F_TITLE
    for j, h in enumerate(["类型"] + dir_list + ["合计"], 1):
        c = ws2.cell(3, j, h)
        c.font = F_HDR
        c.fill = FILL_HDR
    type_totals = Counter()
    for i, (t, cnt) in enumerate(sorted(pivot.items(), key=lambda kv: -sum(kv[1].values())), 4):
        row_total = 0
        ws2.cell(i, 1, t)
        for j, d in enumerate(dir_list, 2):
            n = cnt.get(d, 0) if d != "（其他目录）" else sum(v for k, v in cnt.items() if k not in dir_list)
            if n:
                ws2.cell(i, j, n)
            row_total += n
        ws2.cell(i, len(dir_list) + 2, row_total)
        type_totals[t] = row_total
    total_row = 4 + len(pivot)
    ws2.cell(total_row, 1, "合计").font = Font(bold=True)
    for j in range(2, len(dir_list) + 3):
        col = get_column_letter(j)
        ws2.cell(total_row, j, f"=SUM({col}4:{col}{total_row - 1})").font = Font(bold=True)
    for i, w in enumerate([14] + [10] * (len(dir_list) + 1), 1):
        ws2.column_dimensions[get_column_letter(i)].width = w

    # ---- sheet3 类型分布 ----
    ws3 = wb.create_sheet("3-类型分布")
    ws3.cell(1, 1, "类型分布（仅成功记录）").font = F_TITLE
    for j, h in enumerate(["类型", "数量", "占比"], 1):
        c = ws3.cell(3, j, h)
        c.font = F_HDR
        c.fill = FILL_HDR
    ok_total = sum(type_totals.values()) or 1
    for i, (t, n) in enumerate(type_totals.most_common(), 4):
        ws3.cell(i, 1, t)
        ws3.cell(i, 2, n)
        ws3.cell(i, 3, f"{n / ok_total * 100:.1f}%")
    ws3.cell(4 + len(type_totals), 1, "合计").font = Font(bold=True)
    ws3.cell(4 + len(type_totals), 2, ok_total)
    for i, w in enumerate([16, 10, 10], 1):
        ws3.column_dimensions[get_column_letter(i)].width = w

    wb.save(xlsx_path)


def write_summary_md(merged: dict[str, dict], md_path: Path, model: str) -> None:
    """紧凑可读版清单（project_profile 派生件：分析 agent 开工必读，可 grep/join）。"""
    from collections import Counter

    recs = sorted(merged.values(), key=lambda r: (r.get("类型", ""), r["path"]))
    ok = [r for r in recs if r.get("状态") == "成功"]
    type_cnt = Counter(r.get("类型", "") for r in ok)
    top_dir = lambda p: p.split("/")[0] if "/" in p else "（根目录）"
    lines = [
        "# 数据资产清单（开卷识别产物，S2.5 工序）",
        "",
        f"> 生成：tools/identify_materials.py ｜ 识别模型：{model}（首选 deepseek-chat，不可用自动降级）",
        "> 口径：先看**内容**（开头采样+结构信号）定类型，不靠文件名/目录；状态=空白/失败的类型不可信。",
        "> 全量明细见 数据资产清单.xlsx / 数据资产清单.jsonl（同批产出；project_profile 下本文件为其紧凑副本，全量以 p0_pilot/analysis/ 为准）。"
        "分析 agent 开工必读（defaultReads 追加项）。",
        "",
        "## 类型分布",
        "",
        "| 类型 | 数量 | 占比 |",
        "|---|---|---|",
    ]
    total = len(ok) or 1
    for t, n in type_cnt.most_common():
        lines.append(f"| {t} | {n} | {n / total * 100:.1f}% |")
    lines += ["", "## 每文件一行（路径 ｜ 类型 ｜ 摘要 ｜ 建议用途 ｜ 置信度）", ""]
    for r in recs:
        lines.append(f"{r['path']} ｜ {r.get('类型', '')} ｜ {r.get('摘要', '')} ｜ {r.get('建议用途', '')} "
                     f"｜ {r.get('置信度', '')} ｜ {r.get('状态', '')}")
    md_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"[done] 摘要 md → {md_path}")


if __name__ == "__main__":
    main()
