# audit-agent-cluster（审计 agent 集群）

**基于 [`@earendil-works/pi-durable`](https://www.npmjs.com/package/@earendil-works/pi-durable) 的可恢复多 agent 内审集群**：分段流水线、人工审批门禁、fail-closed 机器闸、崩溃接续。

> English: [README.md](README.md)
<p align="center">
  <img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT">
  <img src="https://img.shields.io/badge/Node-%E2%89%A520-339933?logo=node.js&logoColor=white" alt="Node >=20">
  <img src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12">
  <img src="https://img.shields.io/badge/PRs-welcome-brightgreen.svg" alt="PRs welcome">
</p>

<p align="center">
  <img src="docs/architecture/pipeline.png" alt="审计流水线：S1→S5 五段、五道人工门禁、fail-closed 机器闸、可恢复底座" width="860">
</p>

## 目录

- [这是什么](#这是什么)
- [状态](#状态)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [跑完长什么样](#跑完长什么样)
- [配置（环境变量）](#配置环境变量)
- [目录地图](#目录地图)
- [常见问题](#常见问题)
- [安全与边界](#安全与边界)
- [许可证](#许可证)

## 这是什么

把一支分工明确的 LLM agent 团队编排起来，端到端跑完一个专项审计项目：

| 段 | 干什么 | 人工门禁 |
|---|---|---|
| S1 方案 | 通知书＋初始资料清单先行送 G2；已到位资料实读分析并入方案同版送 G1 | G2 资料清单 / G1 方案批准 |
| S2 分域 | 程序拆业务域与写作单元，并行写手按契约产出 | —（随方案 G1 同版） |
| S3 执行 | audit-scientist（Jupyter 内核）/业务/合同分析 agent 全量核查，发现逐条绑证据 | 无独立停点（G3 已取消，证实问题即时成套喂 S4） |
| S4 证据与底稿 | 证据包、三段式底稿（原始/过程/结论）、稳定编号的问题账 | G4 定性批准 |
| S5 报告 | 从批准后的问题账渲染人读小结与报告 | G5/G6 出具归人 |

设计原则：

- **人拍板，agent 备料。** 五道审批门禁（G2→G1→G4→G5→G6）只归人。agent 出事实、证据与定性*建议*，不出最终审计结论。
- **fail-closed 闸。** 完整性三查、证据绑定、人读机扫、版本/契约卫生等机器闸不过即阻断交付，不静默降级。
- **可恢复执行。** 每次派发落 SQLite、requestId 幂等；进程崩溃后重跑同命令即接续。pi 库栈两个上游缺陷的缓解补丁经审计后随仓分发（`patches/`，附逐字节原版备份）。
- **证据先行。** 发现必须引用真实源行/条款；编造条款号与数字会被闸和独立 `verifier` agent 打回。

方法论随仓发布：`docs/sop/`（审计 playbook 与规格）、`规则层/`（分域规则册）、`industry/`（行业参数层）。**规则册中的案例数字全部为合成示例**；制度库与项目数据请自备。

## 状态

研究级（v0.9.x），从真实内审生产实践提炼而来。可跑，但请预期粗糙边缘。文档以中文为主；主测试平台为 Windows（Python 启动器 `py -3.12`），Linux/macOS 经 `AUDIT_PYTHON=python3` 可用（测试较少）。

## 环境要求

- Node.js ≥ 20
- Python 3.12（`pip install -r requirements.txt`）
- 任一 OpenAI 兼容 chat/completions 端点
- 可选：Jupyter server + `jupyter-mcp-server`（audit-scientist 的内核通道）
- 可选：MinerU 兼容解析端点（扫描件解析层，`MINERU_API_BASE`）

## 快速开始

### 1. 先跑起来——零配置、无需 API key、无需 Jupyter

引擎自带一条合成全链测试：用假模型在虚构数据上跑完整 S1→S5 流水线。这是最快的上手方式：

```bash
npm install                          # postinstall 自动施加两个 vendor 补丁（见 patches/README.md）
npm test                             # 版本/契约/注释卫生三套件
node tests/flow2-e2e-v3.test.mjs     # 合成全链自测（不触真实数据、不调 API）
```

以上无需任何 `config/` 文件。更全的测试套件（`node tests/<名称>.mjs`）另需 Python 3.12＋
`pip install -r requirements.txt`；若你的启动器不是 `py -3.12`（Windows）/ `python3`（POSIX），
设 `AUDIT_PYTHON`。

### 2. 跑真实项目——自带模型端点

真实跑段需要**你自己的** OpenAI 兼容端点＋Jupyter 通道。集群在 run 启动时即打开 Jupyter MCP
通道，且 **fail-closed**（不静默降级），因此这是**每个段**的硬前置，不只是分析段：

- 一个 OpenAI 兼容 chat/completions 端点（任意厂商）→ `config/models.json`
- 一个跑着的 Jupyter server＋PATH 上的 [`jupyter-mcp-server`](https://pypi.org/project/jupyter-mcp-server/)
  → `config/mcp.json`（填 `JUPYTER_URL` / `JUPYTER_TOKEN`）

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

每段跑完即停于人工门禁；批准与下一段都是显式的人工动作。
段/门禁全图见 `docs/onboarding.md` 与 `docs/普通Pi会话编排_详细解决方案.md`；单发调试用 `scripts/cli.mjs`。

## 跑完长什么样

一个项目就是一个目录。各段跑完（并逐道门禁批准后）长这样（下列数字均为**合成示例**，见 `examples/`）：

```
my_proj/
├── project_profile/project_brief.md   # 收件：被审计单位/期间/范围
├── materials/                         # 你提供的源资料
├── deliverables/                      # 只出 Word 与 Excel（人读交付件）
│   ├── 审计通知书.docx                 # S1 通知书
│   ├── 资料清单.xlsx                   # S1 资料索取清单
│   ├── 审计方案.docx                   # S1 审计方案（九章）
│   ├── 审计程序明细.xlsx               # S2 程序明细
│   ├── 问题清单.xlsx                   # 证实问题，一行一条
│   └── 审计发现.docx                   # S5 叙述式发现（逐问题）
├── analysis/
│   ├── 底稿/底稿_ISS-1_*.xlsx          # 三段式底稿（原始/过程/结论）
│   ├── issues.json                    # 机读问题账（稳定编号）
│   └── evidence/                      # 冻结源证据，逐条绑定发现
└── my_run/                            # 运行账、中间稿、回执
```

`问题清单.xlsx`／`审计发现.docx` 里每条发现都能回溯到一份底稿（`ISS-x`）和一个冻结证据件。
金额是记录额而非损失认定——定性与签章出具始终归你。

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

## 目录地图

```
src/        引擎：host/dispatch、闸、问题账、证据绑定、交付物、graphrag/物化层
scripts/    段入口（flow2-s1…s5）、渲染器、CLI、数据执行引擎（ae.py）
agents/     agent 角色契约（frontmatter＋指令）
tools/      Python 工具链：底稿工厂、人读机扫、规则引擎、提取辅助
pipeline/   文档提取引擎（文本层检测→VL 分派、质量自校验自纠）
规则层/      审计规则册（YAML，分域核查逻辑）
industry/   行业参数层（示例基准、阈值、报告结构）
docs/sop/   审计 playbook 与规格（方法论权威）
gates/      门禁证据协议与提示词模板
tests/      自包含测试脚本＋合成夹具（tests/fixtures/synthetic 为 TEST_ONLY 合成资料）
skills/     随仓技能契约（xlsx、de-AI-writing、internal-audit-data-scientist）
patches/    pi-durable/chord 1.3.0 审计补丁（附逐字节原版备份）
examples/   合成 demo 项目（采购对账）＋零配置试玩指引
```

## 常见问题

**只想试玩，要装 Jupyter 吗？** 不用。零配置路径（`npm test`＋合成全链测试）既不需要 Jupyter
也不需要 API key。Jupyter 只是**真实跑段**的前置——集群在 run 启动时打开 Jupyter MCP 通道且 fail-closed。

**要装 MinerU 吗？** 不用。MinerU 是可选的增强解析层（复杂表格，`parse_engine=mineru`，需
`MINERU_API_BASE`）。默认 `parse_engine=none` 时扫描件/图片直接由你的视觉模型提取；`paddle-vl` 是本地断网兜底。

**需要什么模型？** 任意 OpenAI 兼容 chat/completions 端点（扫描件需视觉模型）。填进
`config/models.json` 即可，不绑定任何厂商。

**能 pip install 吗？有脚手架命令吗？** 这是 git-clone-即跑的集群，不是 PyPI 包。段用
`node scripts/flow2-sN.mjs` 跑；`scripts/cli.mjs` 做单发。没有 `create project` 脚手架——项目就是一个带
`project_profile/project_brief.md` 的目录。

**Windows 还是 Linux？** Windows 是主测平台（`py -3.12`）；Linux/macOS 经 `AUDIT_PYTHON=python3`
可用（测试较少）。需 Node≥20＋Python 3.12＋`requirements.txt`。

**仓里有真实审计数据吗？** 没有。夹具全合成（`TEST_ONLY`），规则册案例数字是合成示例。
制度库与项目数据请自备。

## 安全与边界

- 本软件辅助**内审专业人员**，不替代职业判断；产出在人工批准前一律是草稿。
- 仓内不含任何真实项目数据：夹具为合成或匿名化，规则册案例数字为合成示例。
- 喂给你所配置模型端点的数据，其保密责任由使用者承担。

## 许可证

MIT，见 [LICENSE](LICENSE)。

第三方：`@earendil-works/pi-durable`、`pi-ai`、`chord`（MIT）。`patches/*.orig-1.3.0` 为 MIT npm 产物的逐字节备份，供补丁审计。