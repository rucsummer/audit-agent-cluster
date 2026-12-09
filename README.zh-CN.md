# audit-agent-cluster（审计 agent 集群）

**一支可恢复的多 agent 内审团队**：把专项审计拆成五段流水线，每段出口过 fail-closed 机器闸，关键节点停给人批；进程崩了重跑同一条命令就接着跑。编排底座是 [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)。

> English: [README.md](README.md)
> 架构图：[在线可交互版](docs/architecture/pipeline.html)｜源文件 `docs/architecture/pipeline.arch.json`
> 目录说明：[docs/repo-map.md](docs/repo-map.md)

<p align="center">
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT">
  <img src="https://img.shields.io/badge/Node-%E2%89%A520-339933?logo=node.js&logoColor=white" alt="Node >=20">
  <img src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12">
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs welcome">
  <img src="https://img.shields.io/badge/Models-Qwen_%7C_GLM_%7C_DeepSeek-615ced" alt="Models: Qwen | GLM | DeepSeek">
  <img src="https://img.shields.io/badge/Parser-MinerU_%7C_VL-ff6f00" alt="Parser: MinerU | VL">
</p>

<p align="center">
  <img src="docs/architecture/pipeline.png" alt="总体架构：资料与解析 → 五段流水线（pi-durable 底座）→ 人工门禁 → 人读交付件" width="880">
</p>

## 目录

- [先说结果：一个真实项目跑出了什么](#先说结果一个真实项目跑出了什么)
- [业务思路：把审计作业拆成可编排的段](#业务思路把审计作业拆成可编排的段)
- [技术思路：为什么是"可恢复的多 agent 集群"](#技术思路为什么是可恢复的多-agent-集群)
- [什么样的任务值得交给它](#什么样的任务值得交给它)
- [快速开始](#快速开始)
- [跑完长什么样](#跑完长什么样)
- [配置（环境变量）](#配置环境变量)
- [仓库地图](#仓库地图)
- [常见问题](#常见问题)
- [安全与边界](#安全与边界)
- [环境要求](#环境要求)
- [许可证](#许可证)

---

## 先说结果：一个真实项目跑出了什么

一个**单点专项**：某集团的 IT 服务外包结算合规审计（跨 16 个月）。资料近 1,500 页，九成是只能靠视觉模型读的扫描影像，另有几份 Excel 台账与原生 PDF。

| 维度 | 实际结果 |
|---|---|
| 资料规模 | 近 1,500 页，九成是纯影像扫描件 |
| 运行时长 | 60 余小时（跨多轮，崩溃后原地接续，没有重头再来） |
| 核查量 | 270 项核查：证实 143 项、证伪 16 项、待核实 19 项、证据不足挂账 92 项 |
| 审计问题 | **17 条**，覆盖五个方面（工时佐证、人员与投标承诺、劳动关系与社保、期间完整性、计价核算） |
| 交付件 | 通知书、资料清单、九章审计方案、程序明细、方案附表、疑点清单、核查清单、问题清单、三段式底稿、审计发现 |
| 人工复核 | 17 条全部成立，无一误报；人能想到的七八个问题全部覆盖，其余为 AI 追加发现 |

**最能说明问题的一条**：扫描版投标文件里有一份 170 余行的响应/偏离表，逐条照录了合同的分期结算与书面确认义务。这些行在近千页影像里毫不起眼，人翻一遍要好几天且极易漏；系统把它们抽成结构化义务清单，再与结算单逐期对账，发现**甲方确认栏全部空白**——义务写了、确认没做，落成"结算确认控制失效"的发现。

这就是这类任务的判据：**不是比谁更会写报告，而是比谁在几千页里不漏那一条。** 在这类"海量资料里找小条款、全量逐行重算"的活上，AI 的单点能力已经超过人。

同样是这个项目，也标出了边界：定性、定级、与被审计单位沟通、签章出具，全部仍在人手里——系统只把事实、证据和定性**建议**摆到人面前。

> 案例只保留规模与做法，不含单位名、期间起止、人员、合同条款原文与金额。仓库里的夹具与规则册示例数字全部是合成的。

---

## 业务思路：把审计作业拆成可编排的段

### 1. 人做审计，本来就是一条流水线

```
了解背景/审计类型/审计期间 → 出资料清单 → 拿到资料 → 读资料做分析
   → 出审计方案与细化程序 → 执行程序 → 发现疑点 → 疑点清单
   → 针对疑点逐条核查 → 核查清单 → 问题清单 → 归并提炼成审计发现
   → 与被审计单位沟通 → 报告
```

三个容易被忽略的事实：

- **疑点不是问题。** 疑点只是"这里对不上"，核查后才分三种结果：证实（进问题清单）、证伪（不列入）、证据不足（补资料/访谈/盘点，继续核查）。
- **问题清单还很表面。** 要归并、提炼、找根因，才成为审计发现——控制执行缺陷、控制设计缺陷、管理问题、合同履约问题，性质完全不同。
- **整条链必须能回溯。** 从一条审计发现，要能倒着走到问题、核查底稿、核查清单、疑点、以及是哪条审计程序在哪份资料上发现的。这个可回溯性不是事后补的，是一路迭代长出来的。

### 2. 集群怎么对应

| 人的动作 | 集群里的段 | 出什么 |
|---|---|---|
| 拿资料、读资料 | 资料提取（`pipeline/`）+ 数据执行（Jupyter 内核） | 全文语料、结构化表格、清洗库 |
| 出通知书与资料清单、出方案与程序 | **S1 方案** → **S2 分域** | 审计通知书、资料清单、九章方案、程序明细、方案附表 |
| 执行程序、发现疑点、逐条核查 | **S3 执行** | 疑点清单（四态）、核查清单（逐程序结论） |
| 归并提炼、做底稿 | **S4 证据与底稿** | 问题清单、三段式底稿（原始/过程/结论）、冻结证据包 |
| 写发现、成报告 | **S5 报告** | 审计发现、人读小结与报告 |

**AI 原生的关键不在"自动"，在"注入"。** agent 干的活和人一样——翻文件、判断、再翻文件、再判断——区别在于它带着审计专业知识和风险判断往下翻：一部分写在角色契约与 playbook 里（怎么抽样、什么必须全查、义务怎么锚定），一部分靠知识库与 MCP 工具现查（制度库检索、条款分类、行业参数）。

### 3. 人只站两个位置

1. **方案与程序**：确认审计范围、对象、重点和程序，可以改；改完 agent 按程序分派任务。
2. **审计发现**：事实与证据齐了以后，人确认哪些成立、哪些剔除、措辞与定性怎么定。

中间不是没人管，而是把人的判断压缩到这两处高价值决策上；其余环节靠机器闸兜底（见下一节）。这两处对应门禁 **G1/G2** 和 **G4**，加上报告送审 **G5**、结果沟通 **G6**，一共五道，全部只归人。

> 报告环节是当前最薄的一段：AI 出报告初稿没问题，但"与被审计单位沟通后哪些保留/剔除/修改"的结论回流、以及签章出具，还在人工侧，后续会补强。

---

## 技术思路：为什么是"可恢复的多 agent 集群"

一条 60 小时、几千页、几万次模型调用的作业，用"一个大 prompt"或"一条脚本"都跑不下来。真正要解决的是四件事：**长任务不丢进度、并发不乱账、结论必须有据、出件必须能读**。

### 1. 15 个 agent，按岗分权

`agents/` 下 15 份契约，每个 agent 的模型、思考档位、超时、可用工具、默认读什么，都在 frontmatter 里写死并受装载层白名单约束（写进去不等于生效，`src/agents.mjs` 只接 9 个字段）。

- **执行类**：`doc-extractor`（提取与要素抽取）、`audit-scientist`（Jupyter 内核里的数据分析与异常检测）、`business-analyst`（台账/抄表/面积等业务实质核对）、`contract-analyst`（条款级结构化与义务审查）
- **写作类**：`plan-writer`（方案）、`section-writer` / `unit-writer`（分域写手）、`report-writer`（报告与阅读件）、`working-paper-writer`（底稿）
- **复核类**：`verifier`（独立重算与溯源，不看生产者的推理过程）、`qa-gatekeeper`（出口检查：该做的做了没）、`复盘官`
- **档案与定性**：`project-scribe`（项目事实库）、`synthesis-analyst`（跨域证据链合成）、`policy-checker`（制度比对与定性建议）

只读岗的写范围在 `src/guard.mjs` 收敛成白名单：`verifier` 只能写 `verification/`，`qa-gatekeeper` 只能写 `qa/`，连 bash 写文件都拦。**复核岗没法顺手改被复核的产物**，这是设计出来的，不是约定。

### 2. 五段流水线 + 两道闸

| 段 | 干什么 | 出口 |
|---|---|---|
| **S1 方案** | 通知书＋初始资料清单先送 G2；已到位资料实读并入方案同版送 G1 | 人工门禁 |
| **S2 分域** | 程序拆业务域与写作单元，写手并行出件，契约校验 | 随 G1 同版 |
| **S3 执行** | 全量核查，每条发现绑定真实源行/条款 | 无独立停点（证实问题即时成套进 S4） |
| **S4 证据与底稿** | 证据包、三段式底稿、稳定编号的问题账 | **G4 定性批准** |
| **S5 报告** | 从批准后的问题账渲染人读件 | **G5 送审 / G6 沟通确认** |

两道闸分工明确：

- **人工门禁**（G2→G1→G4→G5→G6）只归人。agent 出事实、证据与定性*建议*，不出审计结论。
- **机器闸** fail-closed：完整性三查、证据绑定校验、人读机扫（`tools/human_readable_check.py`）、灰错探针、义务闭环对账、契约与版本卫生。不过即阻断交付，**不静默降级**——宁可停，不出一个看着完整实则残缺的包。

### 3. 底座：崩了不用从头来

`pi-durable` 提供四件载体能力，集群把它们落到具体位置：

| 底座机制 | 集群里的落点 |
|---|---|
| SQLite 持久化 + commit-before-show | 每次派发先落库再返回；进程死掉重开可取回 |
| `requestId` 幂等 + `resume()` | 同一条命令重跑即接续；重放不会重复记账 |
| 每次派发独立 conversation | 一个 agent 崩溃不污染别的；上下文互不串味 |
| usage 原生计量 | 每 run 的 token/费用落 `budget-telemetry.jsonl` |

上游库栈有两个实测缺陷（`pi.live` 懒物化路径、重放重复 entry），仓库以审计补丁形式缓解，`patches/` 里同时保留逐字节原版，`npm install` 时自动施加。升级底座版本前必须先读 `patches/README.md`。

### 4. 结论必须有据，出件必须能读

- **证据先行**：每条发现必须引用真实源行或条款；编造条款号、金额对不上，会被机器闸和独立 `verifier` 打回。
- **文件契约是事实源，Documents 作写透缓存**：问题账、门禁决议、事实库落成可 diff 的 JSON/xlsx，人读件（Word/Excel）由渲染器从账上生成——不是让 agent 直接"写一篇报告"。
- **人读机扫**：交付件要过一遍"机器读不懂的不许交付"的扫描（术语、空引用、单位、分母），这是硬标准，不是风格建议。

### 5. 文件解析是必要的脏活

扫描件不会自己变成可分析的文字。`pipeline/` 先探文本层：有文本层直接抽；没有就分派给视觉模型（可选接 MinerU 做复杂表格）；抽出后自校验、不合格重提、拿不准就 abstain 而不是硬编。表格数据进 Jupyter 内核用 pandas/DuckDB 做全量重算。**这一步不做扎实，后面全是幻觉。**

### 6. 模型与解析器都不绑定厂商

- **模型**：任意 OpenAI 兼容 chat/completions 端点。仓库默认干活 agent 用 `qwen-max`、host/root 任务用 `glm-4.6`（`config/models.example.json` 另含 `deepseek-chat`），换厂商只改配置，不动代码。
- **视觉模型**：扫描件靠视觉模型读（Qwen-VL、GLM-4V 这一类多模态模型），质量决定后面能不能查。
- **解析器**：复杂表格可接 MinerU（`parse_engine=mineru`，需 `MINERU_API_BASE`），不接则直接由视觉模型出结构化文本。

---

## 什么样的任务值得交给它

判据只有一条：**这个活，人是不是"知道该看什么，但看不过来"。**

| 任务类型 | 人 | AI | 结论 |
|---|---|---|---|
| 几千页资料里找某条小条款、某个反常签字 | 翻得完但极易漏，累 | 全量读，不漏 | **首选** |
| 台账/结算/考勤逐行重算、跨表对平 | 抽样的命，全量做不完 | 全量重算，差一分都能揪出来 | **首选** |
| 承诺（投标/合同/制度）逐条对实际执行 | 条款多、跨文档，做不彻底 | 抽成义务清单，逐条挂证据 | **首选** |
| 长周期多轮盯办、反复补资料 | 人容易断线、忘上下文 | 账在库里，接续不丢 | 适合 |
| 需要访谈、现场盘点、看人表情 | 只有人能 | 不能 | **不适合** |
| 定性、定级、要不要报、怎么沟通 | 职业判断 | 只给建议 | **人定** |

一句话：**它替你翻完你看不完的，不替你做你该负责的判断。**

---

## 快速开始

### 1. 先跑起来——零配置、无需 API key、无需 Jupyter

引擎自带合成全链测试：用假模型在虚构数据上跑完整 S1→S5。

```bash
npm install                          # postinstall 自动施加两个 vendor 补丁（见 patches/README.md）
npm test                             # 版本/契约/注释卫生三套件
node tests/flow2-e2e-v3.test.mjs     # 合成全链自测（不触真实数据、不调 API）
```

以上不需要任何 `config/` 文件。更全的测试（`node tests/<名称>.mjs`）另需 Python 3.12 与 `pip install -r requirements.txt`；启动器不是 `py -3.12`（Windows）/ `python3`（POSIX）时设 `AUDIT_PYTHON`。

### 2. 跑真实项目——自带模型端点

真实跑段需要**你自己的** OpenAI 兼容端点＋Jupyter 通道。集群在 run 启动时即打开 Jupyter MCP 通道且 **fail-closed**，所以这是**每一段**的硬前置，不只是分析段。

```bash
pip install -r requirements.txt
cp config/models.example.json config/models.json   # 填 baseUrl / apiKey / 模型目录
cp config/mcp.example.json    config/mcp.json      # 填 JUPYTER_URL / JUPYTER_TOKEN

# 项目工作区：project_profile/project_brief.md 是最小收件
mkdir -p my_proj/project_profile my_proj/materials my_run
printf -- "- 被审计单位：示例商贸有限公司。\n- 审计期间：2024 年度。\n- 审计范围：采购付款合规核查。\n" \
  > my_proj/project_profile/project_brief.md

# 先取调度租约，再跑段
node scripts/pi-ctl.mjs bind --run-dir ./my_run --caller pi-main --flow-version flow-v2 --project-root ./my_proj
node scripts/flow2-s1.mjs --project-root ./my_proj --run-dir ./my_run --caller pi-main
```

每段跑完即停于人工门禁；批准与下一段都是显式的人工动作。段/门禁全图见 `docs/onboarding.md` 与 `docs/普通Pi会话编排_详细解决方案.md`；单发调试用 `scripts/cli.mjs`。

### 3. 卡住了先看这三处

| 症状 | 先看 |
|---|---|
| 段启动即报错退出 | `config/models.json` / `config/mcp.json` 是否存在、Jupyter 通道是否通（fail-closed 会直接拒绝降级） |
| 中文乱码 / Python 找不到 | 设 `AUDIT_PYTHON`；Python 子进程 stdout 必须 UTF-8（`PYTHONIOENCODING` 引擎已钉） |
| 跑批中途死亡 | 直接重跑同一条命令（resume + 幂等）；先跑 `python tools/repair_memory.py <项目>` 看现场再决定是否续跑 |

更多坑见 `docs/onboarding.md`「常见坑」。

---

## 跑完长什么样

一个项目就是一个目录。各段跑完（并逐道门禁批准后）长这样（下列数字均为**合成示例**，见 `examples/`）：

```
my_proj/
├── project_profile/project_brief.md   # 收件：被审计单位/期间/范围
├── materials/                         # 你提供的源资料
├── deliverables/                      # 只出 Word 与 Excel（人读交付件）
│   ├── 审计通知书.docx
│   ├── 资料清单.xlsx
│   ├── 审计方案.docx                   # 九章
│   ├── 审计程序明细.xlsx
│   ├── 方案附表.xlsx
│   ├── 疑点清单.xlsx                   # 四态全量
│   ├── 核查清单.xlsx                   # 逐程序结论
│   ├── 问题清单.xlsx                   # 证实问题，一行一条
│   └── 审计发现.docx                   # 叙述式发现
├── analysis/
│   ├── 底稿/底稿_ISS-1_*.xlsx          # 三段式底稿（原始/过程/结论）
│   ├── issues.json                    # 机读问题账（稳定编号）
│   └── evidence/                      # 冻结源证据，逐条绑定发现
└── my_run/                            # 运行账、中间稿、回执
```

每一条发现都能回溯到一份底稿和一个冻结证据件，再往上回到核查单、疑点和触发它的审计程序。金额是记录额而非损失认定——定性与签章出具始终归你。

---

## 配置（环境变量）

| 变量 | 用途 | 默认 |
|---|---|---|
| `AUDIT_MODELS_CONFIG` | models.json 路径（provider 目录＋key） | `config/models.json` |
| `AUDIT_PROVIDER` | models.json 里的 provider id | `default` |
| `AUDIT_DEFAULT_MODEL` | 干活 agent 默认模型 | `default/qwen-max` |
| `AUDIT_ROOT_MODEL` | host/root 任务模型 | `default/glm-4.6` |
| `AUDIT_MCP_CONFIG` | 含 `jupyter-mcp` 条目的 MCP 配置 | `config/mcp.json` |
| `AUDIT_POLICY_KB_DIR` | 制度库根目录（合规比对检索源） | 未配置→提示词如实降级 |
| `AUDIT_EXPERIENCE_VAULT` | 经验库根目录（可选） | 未配置 |
| `AUDIT_PYTHON` | Python 启动器 | `py -3.12`（win）/ `python3` |
| `AUDIT_API_KEY` / `AUDIT_BASE_URL` | Python 工具链凭据（pipeline/identify_materials/contract_linker） | 从 models.json 读 |
| `MINERU_API_BASE` | MinerU 解析端点（可选） | 未配置→解析层关闭 |
| `CONSOLE_DIR` | 外部驾驶舱同步（可选） | 未配置→跳过 |

key 运行时只进内存；`config/models.json`、`config/mcp.json`、`config.json` 永不入库（已 gitignore）。

---

## 仓库地图

```
src/                引擎：host/dispatch、闸、问题账、证据绑定、交付物、物化层
scripts/            段入口（flow2-s1…s5）、渲染器、CLI、数据执行引擎（ae.py）
agents/             15 个 agent 的角色契约（frontmatter + 指令）
docs/sop/           审计方法论权威：playbook、门禁清单、底稿与报告规格、复核协议
docs/architecture/  架构图与架构决策（pi-durable 映射、共享状态、崩溃恢复）
规则层/             审计规则册（YAML，分域核查逻辑）
industry/           行业参数层（示例基准、阈值、报告结构）
pipeline/           文档提取引擎（文本层检测 → VL/MinerU → 质量自校验自纠）
tools/              Python 工具链（人读机扫、灰错探针、义务闭环、底稿工厂、渲染器）
gates/              门禁证据协议与提示词模板
tests/              自包含测试脚本 ＋ 合成夹具（TEST_ONLY）
patches/            pi-durable/chord 1.3.0 审计补丁（附逐字节原版）
examples/           合成 demo 项目（采购对账）＋零配置试玩指引
```

每个目录"干什么、什么时候进去看、哪份文件是单源"，见 **[docs/repo-map.md](docs/repo-map.md)**。

---

## 常见问题

**只想试玩，要装 Jupyter 吗？** 不用。零配置路径（`npm test` + 合成全链测试）既不需要 Jupyter 也不需要 API key。Jupyter 只是**真实跑段**的前置——集群在 run 启动时打开 Jupyter MCP 通道且 fail-closed。

**要装 MinerU 吗？** 不用。MinerU 是可选的增强解析层（复杂表格，`parse_engine=mineru`，需 `MINERU_API_BASE`）。默认 `parse_engine=none` 时扫描件/图片直接由你的视觉模型提取；`paddle-vl` 是本地断网兜底。

**需要什么模型？** 任意 OpenAI 兼容 chat/completions 端点（扫描件需视觉模型）。填进 `config/models.json` 即可，不绑定任何厂商。

**能 pip install 吗？有脚手架命令吗？** 这是 git-clone-即跑的集群，不是 PyPI 包。段用 `node scripts/flow2-sN.mjs` 跑，`scripts/cli.mjs` 做单发。没有 `create project` 脚手架——项目就是一个带 `project_profile/project_brief.md` 的目录。

**Windows 还是 Linux？** Windows 是主测平台（`py -3.12`）；Linux/macOS 经 `AUDIT_PYTHON=python3` 可用（测试较少）。需 Node≥20＋Python 3.12＋`requirements.txt`。

**仓里有真实审计数据吗？** 没有。夹具全合成（`TEST_ONLY`），规则册案例数字是合成示例，README 里那个案例只保留了统计口径与做法。制度库与项目数据请自备。

**它能不能直接出正式报告？** 能出初稿与全套底稿，不能替你签发。五道门禁里最后由人签章、送被审计单位征求意见。

---

## 环境要求

- Node.js ≥ 20
- Python 3.12（`pip install -r requirements.txt`）
- 任一 OpenAI 兼容 chat/completions 端点
- 可选：Jupyter server + `jupyter-mcp-server`（audit-scientist 的内核通道）
- 可选：MinerU 兼容解析端点（扫描件解析层，`MINERU_API_BASE`）

**状态**：1.0.0 首发，从真实内审生产实践提炼。可以跑，但请预期粗糙边缘。文档以中文为主，代码注释中文。

---

## 安全与边界

- 本软件辅助**内审专业人员**，不替代职业判断；产出在人工批准前一律是草稿。
- 仓内不含任何真实项目数据：夹具为合成或匿名化，规则册案例数字为合成示例。
- 喂给你所配置模型端点的数据，其保密责任由使用者承担。
- 机器闸只判"该做的做了没"，不判定性：定性、定级、是否上报，归人。

---

## 许可证

MIT，见 [LICENSE](LICENSE)。

第三方：`@earendil-works/pi-durable`、`pi-ai`、`chord`（MIT）。`patches/*.orig-1.3.0` 为 MIT npm 产物的逐字节备份，供补丁审计。