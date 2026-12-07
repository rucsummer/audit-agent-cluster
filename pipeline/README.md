# pipeline — 审计资料批量提取管线（doc-extractor 批处理层）

对应设计文档 `docs/superpowers/specs/2026-09-17-audit-agent-orchestration-design.md` §3.2/§4.1，
VL 通道细节见 spike 报告 `docs/spike/2026-09-17-private-vl-extraction.md`。

## 提取通道（先文本层检测，再分派）

| 分类 | 判定 | 引擎 | 成本 |
|------|------|------|------|
| digital | PDF 前 3 页文本 >50 字符 | PyMuPDF 文本层 | 零 |
| scan | PDF 前 3 页文本 ≤50 字符 | 两层引擎矩阵见下（解析层默认 mineru，理解层 GLM 文本） | 模型 |
| office | docx/doc/xls/xlsx/ppt/pptx | MarkItDown；**xlsx/xls >5MB 走快速通道**（openpyxl read_only / pandas+xlrd，标 `[fast-xlsx]`）；MarkItDown 失败降级 python-docx/openpyxl/pandas+xlrd（标 `[degraded]`） | 零 |
| image | jpg/png/tif 等 | 同 scan 视觉引擎矩阵 | 模型 |
| skipped | 其他类型 / 损坏 / 加密 PDF | — | — |

## 两层引擎矩阵（正交可组合）

 scan/image 通道拆两层：**解析层**产 L1+ 结构化 markdown，**理解层**产 L2 语义
字段。默认组合 = `parse_engine=mineru` + GLM 文本理解。

### 解析层（`parse_engine`，scan/image 的 L1+，默认 mineru）

| parse_engine | L1+ 产出 | 说明 |
|--------------|---------|------|
| `mineru`（默认） | **MinerU hub**（`tools/mineru_hub.py`，示例集团内网 hub，实测 13s/页）md_content 真 markdown 落 l1_text/ | 首选：零部署维护、质量与 Paddle 同档、印章环文更优（依据 `docs/spike/2026-09-21-mineru对决.md`）。hub 不可达（连接错/超时/空结果）自动 WARNING 留痕并回退 paddle-vl |
| `paddle-vl` | 本地 PaddleOCR-VL（`tools/doc_vl.py` 子进程，提速补丁版 473s→37s/密表页） | 断网兜底；补丁代码冻结不再投入 |
| `none` | —（L1=L2 JSON，同旧云端档） | 关闭解析层 |

### 理解层（L2 语义字段）

| 场景 | L2 引擎 |
|------|---------|
| `parse_engine ≠ none` | **GLM 文本模式**对 L1 markdown 抽 7 字段 JSON（解析→文本理解链，L2 挂 `parse` 块） |
| `parse_engine = none` | `vl_engine` 云端视觉矩阵： |

| vl_engine（仅 parse_engine=none 时生效） | L2 路径 | 适用 |
|------------------------------------------|---------|------|
| `private`（默认） | 示例集团 Qwen3-VL-32B 整卷→分页降级 | 通用，质量优先 |
| `glm` | 智谱 GLM 分批 4 页→逐页 | private 不可达 |
| `auto` | private 失败自动降级 glm（WARNING 留痕） | 稳妥档 |
| `local-parse` | 旧写法，等价 `--parse-engine paddle-vl`（保留兼容） | — |

- `parse_engine` 档：L1 是结构化 markdown（真表格，对下游 agent 友好）；
  L2 JSON 挂 `parse` 块（engine/backend/pages/elapsed_s，回退时多
  `fallback_from`，见 spike 对决文档）。
- 子进程纪律（paddle-vl 档）：每文件按 `local_parse_pages_per_proc`（默认 4 页）
  拆独立子进程，防多页累积显存 segfault（集成设计 §5.1 红线2）；CPU 路径默认拒绝。
- 部署前提与红线见 **[docs/sop/paddleocr-vl集成设计.md](../docs/sop/paddleocr-vl集成设计.md)**
  §4/§5.1（paddlepaddle-gpu 3.3.1 + paddleocr[doc-parser]，≥8GB 显存，权重 ~2.2GB；
  该文档已降级为断网兜底方案，首选解析层为 MinerU hub）。
- 提速补丁依赖 paddlex 3.7.x 内部实现：**升级 paddleocr/paddlex 必须复核补丁**
  （版本不符时 tools/doc_vl.py 自动 WARNING 回退无 patch 模式，不炸但慢）。

> 大表格快速通道：P0 实测 49MB 序时账走 MarkItDown 需数分钟，>5MB 的 xlsx/xls
> 直接跳过 MarkItDown，逐 sheet 输出 `## sheet 名` + 制表符分隔纯文本行，快一个数量级。
> .xls 老格式统一走 pandas+xlrd（需 `python -m pip install xlrd`），xlrd 缺失或解析失败才标 failed。

## 用法

```bash
# 环境变量（API key 只从这里读，禁止入库）
set AUDIT_API_KEY=sk-xxx

# 跑一个目录（自动分类、断点续跑）
python -m pipeline run --input "资料目录" --output "产物目录"

# 常用选项
python -m pipeline run --input X --output Y \
    [--limit N]              # 最多处理 N 个文件（试跑用）
    [--workers N]            # scan VL 并发数，默认 2（限流考虑，勿盲目调大）
    [--text-workers N]       # office/digital/image 提取并发数，默认 4
    [--dpi N]                # 扫描页渲染 DPI，默认 180（spike 验证值）
    [--types digital,scan]   # 只跑指定类别
    [--list-only]            # 只分类不提取
    [--retry-failed]         # 重跑 manifest 中失败的文件
    [--parse-engine X]       # 解析层：mineru(默认)/paddle-vl/none(关闭)
    [--keep-pages]           # 保留 _pages/ 渲染 PNG（默认跑完删除）
```

## 产物目录结构

```
<output>/
├── manifest.jsonl      # 每文件一行：路径/分类/页数/指纹/状态/产物路径/≤200字摘要/错误
├── l1_text/            # L1 提取文本（按输入相对路径 + .md）
│   └── <相对路径>.md
├── l2_struct/          # L2 结构化字段 JSON（仅 scan/image，字段同 spike）
│   └── <相对路径>.json
└── _pages/             # 渲染 PNG（仅 --keep-pages 时保留，默认跑完删除）
```

manifest 行示例：

```json
{"path": "...", "rel_path": "附件1/xx/合同.pdf", "category": "scan", "pages": 2,
 "size": 123456, "mtime": 1720000000.0, "fingerprint": "sha1...",
 "status": "success", "output_l1": ".../l1_text/....md",
 "output_l2": ".../l2_struct/....json",
 "key_fields": "类型:补充协议 | 甲方:... | 金额:41,416.33元", "error": ""}
```

## 断点续跑

- 指纹 = SHA1(绝对路径 + size + mtime)。manifest 中 `status=success/skipped` 的记录，
  重跑同命令时直接跳过（打印"断点命中"）。
- `status=failed` 的记录默认也跳过，加 `--retry-failed` 重跑。
- manifest 逐行追加写入，中途 kill 不会丢已完成记录。

- **已修复件保护（Layer 1）**：manifest 带 `quality.re_extracted=true` 的记录，解析契约
  版本 bump 时默认跳过不覆盖（修好的提取件不被下次 MinerU 冲掉）；确需重解析加
  `--reparse-repaired`。`input_version` = 解析版本|源哈希|质量schema|re-extracted 标记。

## 提取质量源头自校验＋自纠（Layer 1，默认每次跑每项目开）

设计：`_postmerge_acceptance_20261128/设计_提取质量源头治理与残余重提_20261203.md` §3。
机制零项目词，跨文档类型通用；校验是**确定性代码**（Maker-Checker），不是 LLM 自评。

```
解析层出 markdown → 逐表确定性内部锚点校验 V(ẑ)
  ├─ 过 → 原文落盘（字节不变）＋校验回执（verified）
  └─ 挂 → VL 高dpi/旋转重提该表（有界 ≤3 轮，--quality-max-rounds）→ 同一校验再验
           ├─ 过 → 替换落盘＋标 re-extracted＋manifest inputVersion 登记
           └─ 仍挂 → 高价值锚点挂=abstain / 仅低价值挂=partial，
                    标 low_confidence_fields 待人工，保留原文＋显式标记，不静默落垃圾
```

- **通用锚点族**（`pipeline/extract_quality.py`，auto 模式按结构信号自动绑定）：
  `total_sum` 合计==分项和（含大写金额==小写合计）／`id_checksum` 身份证 GB 11643
  加权模 11＋出生日期／`sequence` 序号连续（回到 1 视为多段表新段）／`row_product`
  单价×数量==金额／`numeric_sane` 数字可解析、无前导零垃圾、金额列非负／`date_sane`
  日期形态合法。高价值族=total_sum/id_checksum/row_product/numeric_sane。
- **agent 裁量**：按 doc_type 选适用锚点/列绑定/枚举/单调性，写锚点计划 JSON 传
  `--anchor-plan <path>`（格式：`{"tables":[{"select":{"index":0|"header_contains":"…"},
  "anchors":[…],"enum":{列关键词:[允许值]},"monotonic_columns":[…],"severity":{族:"high"}}]}`）。
  契约给原则，代码不硬编码任何项目词。
- **重提策略**：横版页先试旋转 90°/270°（竖表横扫是常见垃圾源），竖版页先试高 dpi
  原向；dpi 逐轮 260→300→320。middle_json 可得时按表格块页定位，否则全页分批投递。
  引擎 `extract_quality_engine`（默认 auto=private→mineru-vlm→glm，**请求级失败才换
  引擎**；found=False 是有效响应进下一轮）。mineru-vlm=候选页渲染成 PDF 走 hub
  vlm-auto-engine 独立 VL 重读（与 hybrid 首选引擎盲区不重合，hub 不可达才降级）；
  private key 回退链 AUDIT_API_KEY > pi models.json（同一集团平台）。
- **产物（additive）**：`quality/<子路径>/<原件名>.json` 校验回执 sidecar（逐表锚点
  结果/重提轮次/abstain 项/置信度）；manifest 行加 `quality` 摘要、`output_quality`、
  `input_version`。修复/abstain 的表在 md 内带 `<!-- extract-quality: … -->` 标记；
  全过表原文不动。结构索引字符区间按修复后 md 计（闸在 structure 之前）。
- **关闭**：`--no-extract-quality`（=旧行为，产物字节不变，A/B 基线用）。
- 提取成功≠质量通过：锚点挂不使提取 failed，两者分开留痕；abstain 件下游必须按
  「待人工核对」用，不得当确定值。

## 限流与重试

- 并发分两个池：scan（VL 请求）走 `--workers`（默认 2）；office/digital/image
  （IO/解析密集）走 `--text-workers`（默认 4）。manifest 追加写有锁，双池并发安全。
- VL 单文件请求超时 300s，失败指数退避重试 2 次（5s/10s）；仍失败记 `status=failed`。
- 模型输出 JSON 带瑕疵（裸换行/尾逗号）时自动修复重解析；修复失败会在 error 里
  带出错位置原文片段，可用 `--retry-failed` 重跑或人工核对。
- spike 实测单页约 100s，单文件按页数线性增长；大批量跑前先用 `--limit` 试跑估时。
- 产物路径超过 240 字符（Windows MAX_PATH 余量）时自动改用 `文件名截断__哈希` 短名落盘，
  manifest 里 output_l1/output_l2 记录实际路径。
- 单个 VL 请求最多携带 8 页（`max_pages_per_request`，可在 config.json 调），
  超出截断并在产物中体现。

## 配置（config.json，已 gitignore）

仓库根目录 `config.json` 可覆盖任何 `PipelineConfig` 字段，例：

```json
{"model": "Qwen3-VL-32B-Instruct", "dpi": 200, "workers": 2, "timeout": 300}
```

API key **不读** config.json，只读环境变量 `AUDIT_API_KEY`。

分页投递降级可调项（含默认值）：

```json
{"vl_page_split": true, "vl_split_batch1": 4, "vl_split_batch2": 2, "vl_split_dpi": 150}
```

local-parse 档可调项（parse_engine=paddle-vl 时生效，含默认值）：

```json
{"local_parse_dpi": 150, "local_parse_pages_per_proc": 4, "local_parse_timeout": 1800}
```

解析层引擎选择（config.json 或 `--parse-engine`）：

```json
{"parse_engine": "mineru", "mineru_backend": "hybrid-auto-engine"}
```

`parse_engine=mineru` 时 MinerU hub 不可达自动回退 paddle-vl（WARNING 留痕，
L2 的 parse 块带 `fallback_from`）；`parse_engine=none` 恢复旧云端档行为
（L1=L2 JSON，由 vl_engine 出 L2）。

整卷失败后的降级链：L2 每批≤4页 → L3 每批≤2页+dpi150 → L4 逐页+dpi150；
最后一级仍有坏批时成功批照常合并，坏批以 `_partials`（页码范围/原因/
原始文本片段）挂到结果里供人工补录。`vl_page_split: false` 可关掉降级。

## 前置去重（walk 阶段，2026-09-21 用户指示：重复件不进提取队列）

提取前先过两层消解，被消解者标 `skipped` + 原因、记 manifest、**不进提取队列**
（替代 2026-09-21 前的收官消解脚本 `scripts/manifest_resolve_dups.py`）：

| 层 | 规则 | 留痕 |
|----|------|------|
| 格式孪生 | 同目录同名 stem 的 `.doc`+`.docx`（同理 `.xls`+`.xlsx`、`.ppt`+`.pptx`）：保留**较新 mtime** 者；mtime 相同保留**新格式** | `过时格式孪生消解：同目录同名 stem 保留 <保留件>（mtime 较新/相同取新格式）` |
| 内容哈希 | streaming sha1（1MB 块，大文件友好）；已见哈希直接 skipped。**同名不同内容不算重复——只认哈希** | `重复件消解：<首个文件> 已提取（内容哈希一致）` |

- 哈希缓存 `<output>/.content_hash_cache.json`（路径→hash+mtime+size，原子写）：
  重跑时 mtime+size 未变直接复用哈希，避免重读大文件；孪生/重复被淘汰者不再读字节。
- 缓存损坏自动退化为全量重算（WARNING 留痕），不影响运行。
- `--types` 过滤在去重之前生效（过滤掉的类型不参与本轮去重，与旧行为一致）。

## 数据血缘：sources.yaml（字段级标注 + 置信度）

审计签字负责时，需要回答"哪个字段是从哪一页、哪一批提取、谁提的"——
这就是 sources.yaml 的用途：**它是数据血缘凭据**。

项目在 output 目录放一份 `sources.yaml`（没有则整条逻辑不生效，行为与
旧版完全一致），声明每个数据源的身份与字段级来源：

```yaml
version: 1
sources:
  - id: meter_reading_2023            # 数据源标识
    type: scan_pdf                    # digital_pdf|scan_pdf|office|image
    path_pattern: "电费/**/抄表单/2023/*.pdf"   # 相对输入目录的 glob
    parser: qwen3-vl-32b              # 解析器（谁提的）
    confidence_threshold: 0.90        # 低于此值的字段进 _low_confidence_fields
    fields:                           # 字段映射：字段名 → 提取来源+置信度
      doc_type:                       # 简写：vl → 默认 ref=vl、confidence=0.95
      parties:
      key_dates:
      key_clauses:
      amounts:
      signatures_seals: {source: vl, ref: "batch1/L2", confidence: 0.95}
  - id: ledger_2023
    type: digital_pdf                 # 文本层字段 confidence 固定 1.0
    path_pattern: "电费/**/缴费单/2023*.pdf"
    parser: pymupdf
    fields:
      doc_type: {source: text_layer, ref: "p1", confidence: 1.0}
      amounts:  {source: text_layer, ref: "p1", confidence: 1.0}
```

管线运行时，凡 rel_path 命中 path_pattern 的文件，其 L2 JSON 的每个已声明
字段追加两个标注：

```json
"doc_type": "台账",
"doc_type_source": "vl:batch1/L2",      // 文本层则是 "text_layer:p3"
"doc_type_confidence": 0.95,
"_sources": {"id": "meter_reading_2023", "type": "scan_pdf", ...}
```

- **文本层字段 confidence=1.0**（机器直取，无模型幻觉面）；VL 字段按声明值
  （默认 0.95），低于 `confidence_threshold` 的字段挂到 `_low_confidence_fields`
  供人工重点复核。
- 标注**只增不改**：原字段值不动，缺 sources.yaml 时不追加任何东西
  （存量产物与旧脚本零影响）。
- 底稿编制时引用字段须连同 `_source` 一并落"证据来源"列——签字人据此
  回查原始页。
