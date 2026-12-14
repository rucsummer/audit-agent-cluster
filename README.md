# audit-agent-cluster（审计 agent 集群）

一个 AI 原生的多智能体审计集群，目标是由 AI 承接内部审计的绝大部分作业：资料解析、审计方案编制、程序执行、底稿制作、审计发现撰写。审计人员保留三项决策权：审计方案与程序的批准、审计发现的定性、审计报告的出具。

> Humans decide, agents prepare. 人拍板，agent 备料。

编排底座为 [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable)。

> English: [README.en.md](README.en.md) ｜ 架构图（在线可交互版）：[docs/architecture/pipeline.html](docs/architecture/pipeline.html) ｜ 目录详解：[docs/repo-map.md](docs/repo-map.md)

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

- [业务：专项审计的作业流程](#业务专项审计的作业流程)
- [替代：集群对各作业环节的承接](#替代集群对各作业环节的承接)
- [实证：真实项目的运行结果](#实证真实项目的运行结果)
- [技术：系统实现](#技术系统实现)
- [配套：工具与知识库](#配套工具与知识库)
- [适用场景](#适用场景)
- [快速开始](#快速开始)
- [交付物结构](#交付物结构)
- [配置与环境要求](#配置与环境要求)
- [常见问题](#常见问题)
- [安全与边界](#安全与边界)
- [许可证](#许可证)

---

## 业务：专项审计的作业流程

专项审计的标准作业流程为：

```
立项 → 出具审计通知书 → 下发资料清单 → 资料收集 → 资料审阅与分析
  → 编制审计方案与程序明细 → 执行审计程序 → 登记疑点清单
  → 疑点逐项核查（补充资料/访谈/监盘）→ 形成核查清单 → 证实问题纳入问题清单
  → 问题归并提炼与根因分析 → 形成审计发现 → 征求被审计单位意见 → 出具审计报告
```

这一作业流程有四个特征，决定了 AI 的适用边界：

1. **作业量大。** 上千页资料的审阅、台账的逐行重算、跨文档的条款比对，均属于高强度的人力投入。
2. **核心矛盾是漏检率。** 关键条款、异常签字、勾稽差异往往分散于大量资料之中，人工审阅难以保证全覆盖。
3. **质量纪律严格。** 疑点不等于问题，核查后须区分证实、证伪、证据不足三种状态；问题须经归并提炼方可形成审计发现；每项发现均须可回溯至原始资料与审计证据。
4. **结论归属审计职业判断。** 问题定性、定级、报告口径与沟通方式均属审计人员的职业判断范畴，AI 仅提供事实、证据与定性建议。

前两项为 AI 的能力优势，后两项构成其必须遵守的边界，集群即按此分工设计。

---

## 替代：集群对各作业环节的承接

集群将各作业环节分派至相应的 agent 角色，按真实审计的作业方式推进：

| 原人工作业环节 | 承接角色 | 输出物 |
|---|---|---|
| 资料审阅与数据分析 | 文档提取与数据分析角色 | 全文语料、结构化表格、清洗库 |
| 通知书出具、资料清单编制、方案与程序编制 | 方案写作角色 | 审计通知书、资料清单、九章审计方案、审计程序明细、方案附表 |
| 程序执行、疑点登记、逐项核查 | 核查执行角色 | 疑点清单（四态）、核查清单（逐程序结论） |
| 问题证实、底稿制作、归并提炼 | 证据与底稿角色 | 问题清单、三段式底稿（原始/过程/结论）、冻结证据包 |
| 审计发现撰写、报告编制 | 报告角色 | 叙述式审计发现、审计报告初稿 |

审计人员保留两个核心决策点：审计方案与程序的批准、审计发现的定性。连同通知书签发、报告送审与结果沟通，共设五道人工门禁；各关键节点须人工批准后方可继续，中间环节由机器闸执行过程管控。

AI 原生的含义在于：agent 依据审计专业知识与风险判断自主推进作业，抽样策略、全量核查范围、义务锚定方式等作业规则预置于角色契约与 playbook，制度依据通过制度库检索与 MCP 工具实时获取。最终输出为全套 Word/Excel 格式审计档案，可直接归档使用。

---

## 实证：真实项目的运行结果

某集团 IT 服务外包结算合规专项审计，审计期间跨 16 个月。审计资料近 1,500 页，其中约九成为扫描影像，需经视觉模型识读。

| 维度 | 运行结果 |
|---|---|
| 运行时长 | 60 余小时，跨多轮执行，中断后原地接续，未发生整链重跑 |
| 核查工作量 | 270 项：证实 143 项、证伪 16 项、待核实 19 项、证据不足挂账 92 项 |
| 审计问题 | 17 条，经人工逐项复核全部成立，无误报 |
| 问题覆盖 | 审计人员预设的七八个问题全部覆盖，其余为 AI 追加发现 |

其中一个典型案例：投标文件中含一份 170 余行的响应/偏离表，逐条载明分期结算与书面确认义务，该表位于近千页影像资料之中，人工审阅极易遗漏。系统将其提取为结构化义务清单，并与结算单逐期比对，发现甲方确认栏全部空白，即约定义务已载明而确认控制未执行，据此形成"结算确认控制失效"的审计发现。

> 案例仅保留规模与做法，不含单位名称、期间起止、人员信息、条款原文与金额；仓内测试夹具与规则册示例数字均为合成数据（`TEST_ONLY`）。

---

## 技术：系统实现

### 1. 编排底座：pi-durable

60 小时量级、数千页资料、数万次模型调用的作业，无法以单一 prompt 或单脚本承载。底座提供四项持久化与恢复能力：

| 底座机制 | 集群中的实现 |
|---|---|
| SQLite 持久化 + commit-before-show | 任务派发先落库后返回，进程退出后可完整恢复现场 |
| `requestId` 幂等 + `resume()` | 同一命令重跑即接续，重放不产生重复记账 |
| 每次派发独立 conversation | 单 agent 故障不污染其他会话，上下文隔离 |
| usage 原生计量 | 各 run 的 token 与费用写入 `budget-telemetry.jsonl` |

上游库存在两个实测缺陷（懒物化路径、重放重复 entry），仓库以审计补丁方式修复，`patches/` 内保留逐字节原版，`npm install` 时自动施加。升级底座版本前须先阅读 `patches/README.md`。

### 2. 资料解析

解析管线按"分类分派 → 两层引擎 → 双层质量闸"组织。

分类分派：数字原生 PDF 走 PyMuPDF 文本层抽取，零模型成本；office 文档走 MarkItDown 及降级链，大于 5MB 的 xlsx/xls 走快速通道直接读单元格；扫描件与图片进入视觉引擎矩阵；损坏、加密及其他类型标记 skipped。

扫描件与图片拆为两层正交组合：

- 解析层（L1+）产出结构化 markdown。可选 MinerU 服务（实测约 13 秒/页），服务不可达时自动回退本地 PaddleOCR-VL（断网兜底）；关闭时由理解层直接提取。
- 理解层（L2）产出语义字段 JSON。解析层开启时由文本模型对 L1 markdown 抽取字段；关闭时由视觉模型按"整卷 → 分批 → 逐页"多级降级链直接提取。

质量闸分两层：

- Layer 1（每次运行默认开启）：解析输出逐表过确定性内部锚点校验，包括合计与分项和的勾稽、标识符校验位、序号连续性、行内乘积等式、量纲合法性，全部由确定性代码执行而非 LLM 自评。未通过的表触发高 DPI/旋转重提（有界轮次），重提后仍不过则标记 abstain/low_confidence 转人工，不静默落库。
- Layer 2（核查期闭环）：核查环节发现提取件与源件不符时，按页/表/坐标精确定位重提，修复后由独立第二方再次校验，有界轮次内未修复转人工补录。

工程上，提取清单 manifest 按文件指纹断点续跑，已修复件默认不被后续重解析覆盖；产物原子写入，源件只读；每条字段携带 source_ref 血缘（来源文件、提取通道、页/批次），供下游核查回溯。提取层的准确性是后续全部核查的前置条件。

### 3. 任务派发与权限收敛

host 将任务派发至各 agent 的独立会话，15 个 agent 按执行、写作、复核、档案四类岗位分权。只读岗位的写入范围在 `src/guard.mjs` 以白名单收敛：`verifier` 仅可写 `verification/`，`qa-gatekeeper` 仅可写 `qa/`，包括经 bash 的写入亦被拦截。复核岗位无法改写其他岗位的产物，该约束由代码强制执行。

### 4. 质量闸

机器闸采用 fail-closed 策略，任一项不通过即阻断交付，包括完整性三查、证据绑定校验、人读机扫（术语、空引用、单位、分母）、灰错探针、义务闭环对账。每项审计发现须绑定真实源行/条款及冻结证据件，独立 `verifier` 不依赖生产者的推理过程，仅依据账目独立重算，虚构条款编号或金额不符将被退回。人读交付件由渲染器从机读账生成，agent 不直接撰写报告文件。

### 5. 模型与解析器的厂商中立

支持任意 OpenAI 兼容 chat/completions 端点，更换厂商仅需修改 `config/models.json`。扫描件识读依赖多模态视觉模型；MinerU 为可选增强解析层，本地离线场景由 `paddle-vl` 兜底。

> 架构决策详见 [docs/architecture/](docs/architecture/)，目录结构说明见 [docs/repo-map.md](docs/repo-map.md)。

---

## 配套：工具与知识库

集群在模型之外配置了三类工具与三层知识库：模型负责判断，工具负责执行，知识库负责为判断提供依据。

### 工具

- **Jupyter 内核通道（`jupyter-mcp`）**：数据分析角色的执行环境。台账、结算、考勤等表格数据不依赖模型推算，统一进入内核由 pandas/DuckDB 全量重算，算式与结果均留痕。该通道为各作业段的硬前置，集群在 run 启动时以 fail-closed 方式建立，连接失败即终止启动。
- **文档解析管道（`pipeline/`）**：承担扫描影像至可分析文本的转换，即前述资料解析层。
- **渲染与核查工具链（`tools/`）**：人读交付件（Word/Excel）由渲染器从机读账生成；另配人读机扫、灰错探针、义务闭环对账、底稿工厂等脚本，构成机器闸的执行组件。

### 知识库

| 层 | 内容 | 位置 | 用途 |
|---|---|---|---|
| 方法论层 | 审计 playbook、门禁清单、底稿与报告规格、复核协议 | `docs/sop/` | 作业规范：抽样策略、全量核查范围、义务锚定方式 |
| 规则层 | 分域核查逻辑（YAML） | `规则层/` | 各审计域核查规则的机器可读表达 |
| 制度与经验层 | 公司制度库、行业参数、历史经验库 | `AUDIT_POLICY_KB_DIR`、`AUDIT_EXPERIENCE_VAULT`、`industry/` | 定性比对：条款对照、行业基准、历史经验 |

知识不依赖模型记忆。agent 在需要时实时检索（制度库检索、条款分类、行业参数查询），检索失败则如实声明依据缺失，不作虚构。制度库与经验库须使用者自备，仓库不含真实项目数据。

---

## 适用场景

判断标准：审计人员明确核查方向，但人工无法完成全量作业。

| 任务类型 | 人工作业 | AI 作业 | 适用性 |
|---|---|---|---|
| 海量资料中定位特定条款、异常签字 | 可完成但漏检率高 | 全量审阅 | 首选 |
| 台账/结算/考勤逐行重算、跨表勾稽 | 只能抽样 | 全量重算 | 首选 |
| 承诺事项（投标/合同/制度）逐条对照实际执行 | 条款分散，难以彻底 | 结构化义务清单并逐条挂接证据 | 首选 |
| 长周期、多轮次的项目盯办与资料补收 | 易中断、上下文易丢失 | 状态持久化，断点接续 | 适合 |
| 访谈、现场监盘、非结构化职业判断 | 仅人工可完成 | 不适用 | 不适合 |
| 定性、定级、报告口径与沟通 | 职业判断 | 仅提供建议 | 归人 |

---

## 快速开始

### 1. 零配置试玩（无需 API key、无需 Jupyter）

```bash
npm install                          # postinstall 自动施加 vendor 补丁（见 patches/README.md）
npm test                             # 三套件卫生测试
node tests/flow2-e2e-v3.test.mjs     # 合成全链自测：假模型在虚构数据上跑完整 S1→S5
```

### 2. 真实项目运行（需自备模型端点）

需自备 OpenAI 兼容端点与 Jupyter 通道。集群在 run 启动时以 fail-closed 方式建立 Jupyter 通道，该通道为各作业段的硬前置：

```bash
pip install -r requirements.txt
cp config/models.example.json config/models.json   # 填 baseUrl / apiKey / 模型目录
cp config/mcp.example.json    config/mcp.json      # 填 JUPYTER_URL / JUPYTER_TOKEN

mkdir -p my_proj/project_profile my_proj/materials my_run
printf -- "- 被审计单位：示例商贸有限公司。\n- 审计期间：2024 年度。\n- 审计范围：采购付款合规核查。\n" \
  > my_proj/project_profile/project_brief.md

node scripts/pi-ctl.mjs bind --run-dir ./my_run --caller pi-main --flow-version flow-v2 --project-root ./my_proj
node scripts/flow2-s1.mjs --project-root ./my_proj --run-dir ./my_run --caller pi-main
```

各作业段完成后即停于人工门禁，批准与进入下一段均为显式人工操作。单次调试使用 `scripts/cli.mjs`。

### 3. 故障排查

| 症状 | 优先检查 |
|---|---|
| 段启动即报错退出 | `config/models.json` / `config/mcp.json` 是否存在、Jupyter 通道连通性（fail-closed 不允许降级） |
| 中文乱码 / Python 未找到 | 设置 `AUDIT_PYTHON`（默认 `py -3.12`）；子进程 stdout 已固定 UTF-8 |
| 批处理中途退出 | 直接重跑同一命令（resume + 幂等）；可先执行 `python tools/repair_memory.py <项目>` 检查现场 |

---

## 交付物结构

一个项目对应一个目录（以下数字为合成示例，见 `examples/`）：

```
my_proj/
├── project_profile/project_brief.md   # 项目收件：被审计单位/期间/范围
├── materials/                         # 使用者提供的源资料
├── deliverables/                      # 人读交付件（Word/Excel）
│   ├── 审计通知书.docx  ├── 资料清单.xlsx  ├── 审计方案.docx（九章）
│   ├── 审计程序明细.xlsx ├── 方案附表.xlsx ├── 疑点清单.xlsx（四态）
│   ├── 核查清单.xlsx ├── 问题清单.xlsx └── 审计发现.docx（叙述式）
├── analysis/
│   ├── 底稿/底稿_ISS-1_*.xlsx          # 三段式底稿（原始/过程/结论）
│   ├── issues.json                    # 机读问题账（稳定编号）
│   └── evidence/                      # 冻结源证据，逐条绑定发现
└── my_run/                            # 运行账、中间稿、回执
```

每项审计发现均可回溯至对应底稿与冻结证据件，并进一步回溯至核查清单、疑点清单及触发该发现的审计程序。金额口径为记录额而非损失认定，问题定性与报告签章始终由审计人员负责。

---

## 配置与环境要求

| 变量 | 用途 | 默认值 |
|---|---|---|
| `AUDIT_MODELS_CONFIG` / `AUDIT_PROVIDER` / `AUDIT_DEFAULT_MODEL` | 模型端点与默认模型 | `config/models.json` / `default` / `default/qwen-max` |
| `AUDIT_ROOT_MODEL` | host/root 任务模型 | 内置默认 |
| `AUDIT_MCP_CONFIG` | 含 `jupyter-mcp` 条目的 MCP 配置 | `config/mcp.json` |
| `AUDIT_POLICY_KB_DIR` / `AUDIT_EXPERIENCE_VAULT` | 制度库 / 经验库路径（未配置时提示词如实降级） | 未配置 |
| `AUDIT_PYTHON` | Python 启动器 | `py -3.12`（win）/ `python3` |
| `MINERU_API_BASE` | MinerU 解析端点（可选） | 未配置则解析层关闭 |
| `CONSOLE_DIR` | 外部驾驶舱同步（可选） | 未配置则跳过 |

环境要求：Node ≥ 20、Python 3.12（`pip install -r requirements.txt`）、任一 OpenAI 兼容端点（扫描件需视觉模型）；Jupyter 与 MinerU 为可选组件。

密钥仅在运行时进入内存；`config/models.json`、`config/mcp.json`、`config.json` 均已加入 gitignore，不入库。

版本状态：1.0.6，提炼自真实内审生产实践，可运行，边缘场景仍存在粗糙之处。文档与代码注释以中文为主。

---

## 常见问题

**仅试玩是否需要安装 Jupyter / MinerU？** 均不需要。零配置路径（`npm test` 与合成全链测试）不依赖两者；Jupyter 仅为真实作业段的 fail-closed 前置，MinerU 为可选增强解析层（未配置时由视觉模型直接抽取，本地离线由 `paddle-vl` 兜底）。

**需要什么模型？** 任意 OpenAI 兼容 chat/completions 端点（扫描件需 Qwen-VL、GLM-4V 等多模态视觉模型），配置于 `config/models.json`，不绑定厂商。

**是否支持 pip install？** 本仓库为 git-clone 即跑的集群，非 PyPI 包。作业段以 `node scripts/flow2-sN.mjs` 执行，`scripts/cli.mjs` 用于单次调试。无 `create project` 脚手架，项目即一个含 `project_profile/project_brief.md` 的目录。

**支持哪些操作系统？** Windows 为主测平台；Linux/macOS 可通过 `AUDIT_PYTHON=python3` 运行，测试覆盖较少。

**仓库是否包含真实审计数据？** 不包含。测试夹具均为合成或匿名化数据，README 案例仅保留统计口径与做法。制度库与项目数据须自备。

**能否直接出具正式审计报告？** 可生成报告初稿与全套底稿，但不能替代签发：最终由审计人员签章并征求被审计单位意见。

---

## 安全与边界

- 本软件面向内审专业人员提供辅助，不替代职业判断；未经人工批准的产出均为草稿。
- 仓库不含真实项目数据，测试夹具为合成或匿名化数据，规则册示例数字为合成示例。
- 向所配置模型端点传输数据的保密责任由使用者承担。
- 机器闸仅判定作业完整性，不作问题定性；定性、定级与是否上报均属审计人员职权。

---

## 许可证

MIT，见 [LICENSE](LICENSE)。第三方组件：`@earendil-works/pi-durable`、`pi-ai`、`chord`（MIT）；`patches/*.orig-1.3.0` 为 MIT npm 产物的逐字节备份，供补丁审计使用。
