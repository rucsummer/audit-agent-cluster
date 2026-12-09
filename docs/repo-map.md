# 仓库目录说明

> 一页看懂"什么在哪"。README 只列一行概览，细节在这里。
> 目录名后面的括号是"什么时候该进去看"。

## 1. 顶层目录

| 目录 | 是什么 | 关键文件 | 什么时候进去看 |
|---|---|---|---|
| `src/` | 引擎本体（ESM）。派发、调度、门禁、问题账、证据绑定、交付物、物化层 | `host.mjs`（派发与崩溃接续）、`gates.mjs`（机器闸与人工门禁）、`scheduler.mjs`（并发池）、`human-delivery.mjs`（交付包契约，人读件清单的单源）、`guard.mjs`（只读岗写白名单） | 想改"集群怎么跑"时；只有引擎行为在这里 |
| `scripts/` | 段入口与渲染器 | `flow2-s1…s5.mjs`（五段入口）、`cli.mjs`（单发调试）、`pi-ctl.mjs`（调度租约）、`ae.py`（DuckDB 数据执行）、`render-*.py/mjs`（Excel/Word 出件） | 想知道"一段怎么启动、出了什么件"时 |
| `agents/` | 15 个 agent 的角色契约（frontmatter + 指令正文） | `README.md`（装载口径与变更纪律）、各角色 `.md`、`contract-analyst/`（含条款分类表与审查清单两份参考） | 想改"某个 agent 干什么、能用哪些工具、模型与超时"时 |
| `docs/sop/` | 审计方法论：playbook 与各专项规格（业务口径的权威源） | `审计编排-playbook.md`（总纲）、`审计门禁与交付物清单.md`、`审计底稿与报告规格.md`、`verifier复核协议.md` | 想知道"为什么这么查、这一步该出什么"时 |
| `docs/architecture/` | 架构文档与架构图 | `pipeline.html`（可交互架构图）、`pipeline.png`（README 用图）、`pipeline.arch.json`（图的源文件）、`pi-durable-映射.md`、`崩溃恢复与幂等.md` | 想搞清楚"底座机制怎么落到集群上"时 |
| `docs/onboarding.md` | 进场导览：技术栈、入口链路、干活纪律、常见坑 | — | 第一次读代码前 |
| `规则层/` | 可执行的分域规则册（YAML） | `IT外包结算.yaml`、`信息化项目.yaml`、`物业.yaml`、`通用数据核查.yaml`、`_schema.md` | 想加一条"这类项目必查什么"时 |
| `industry/` | 行业参数层：基准、阈值、报告结构 | `商业物业.yaml`、`_methods.yaml`、`_template.yaml` | 想给某行业配参数模板时 |
| `pipeline/` | 文档提取引擎（文本层检测 → VL / MinerU 分派 → 质量自校验自纠） | `run` 子命令入口、质量自检与 abstain 逻辑 | 遇到扫描件/复杂表格提取失真时 |
| `tools/` | Python 工具链（自包含，无仓外依赖） | `human_readable_check.py`（人读机扫）、`gray_check.py`（灰错探针）、`obligation_coverage.py`（义务闭环）、`verifier_gate.py`、`contract_linker.py`、`issue_render.py`、`report_docx.py` | 要跑某道机器闸、或要生成/校验某类件时 |
| `gates/` | 门禁证据协议与提示词模板 | `gate_evidence_protocol.md`、`gate_prompt_template.md` | 要新增/修改一道门禁的提材料方式时 |
| `tests/` | 自包含测试脚本（无 runner，`node tests/x.mjs` 直跑） | `flow2-e2e-v3.test.mjs`（合成全链）、`version-hygiene.mjs`、`contract-hygiene.mjs`、`selftest-host-comments.mjs`（`npm test` 三套） | 改动引擎或契约前后 |
| `skills/` | 随仓技能契约 | `xlsx/`、`de-AI-writing/`、`internal-audit-data-scientist/` | 想知道"出件与写作口径"时 |
| `patches/` | 两个上游缺陷的审计补丁（附逐字节原版） | `README.md`（病灶与语义说明）、`*.orig-1.3.0` | 升级 `pi-durable` / `chord` 前必读 |
| `examples/` | 合成 demo 项目（采购对账），全部为虚构数据 | `procurement-demo/` | 想先看"项目目录长什么样"时 |
| `config/` | 配置样例（真配置永不入库） | `models.example.json`、`mcp.example.json`、`README.md` | 第一次配模型端点 / Jupyter 通道时 |
| `模板/` | 出件模板 | `通知书模板.md` | 换公文体例时 |

## 2. 三条阅读动线

**A. 只想知道"能不能用、怎么跑"** → `README.md` 快速开始 → `examples/procurement-demo/` → `docs/onboarding.md`「常见坑」。

**B. 内审业务人员：这套东西的审计逻辑对不对** → `docs/sop/审计编排-playbook.md`（总纲）→ `docs/sop/审计门禁与交付物清单.md`（五道门禁与机器闸）→ `规则层/IT外包结算.yaml`（一条规则长什么样）→ `docs/sop/审计底稿与报告规格.md`（出件规格）。

**C. 工程师：它是怎么组织起来的** → `docs/architecture/pipeline.html`（先看图）→ `docs/onboarding.md`（入口链路）→ `src/host.mjs` → `src/gates.mjs` → `src/human-delivery.mjs` → `docs/architecture/崩溃恢复与幂等.md`。

## 3. 单源（同一件事只有一个权威出处）

| 事实 | 单源 | 别处为什么不算 |
|---|---|---|
| agent 契约字段与工具装载 | `agents/*.md` + `src/agents.mjs`（白名单字段） | 写了字段不等于生效，装载层只接 9 个字段 |
| 段编排与门禁触发位置 | `docs/普通Pi会话编排_详细解决方案.md` | playbook 讲业务口径，不讲触发时机 |
| 人读交付件清单 | `src/human-delivery.mjs#HUMAN_PACKAGE` | 文档里的件名可能滞后，代码是齐套闸的执行体 |
| 版本号 | `package.json` → `src/version.mjs` | `VERSION` 只是人读镜像 |
| 审计方法论 | `docs/sop/审计编排-playbook.md` | 其它文档是拆分或补充，冲突以 playbook 为准 |

## 4. 不会出现在仓库里的东西

- 真实项目数据、被审计单位资料、真实金额与人员信息：一律不出仓，夹具全部合成（`tests/fixtures/synthetic` 为 `TEST_ONLY`）。
- `config/models.json` / `config/mcp.json`：含端点与密钥，已 gitignore，只留 `.example`。
- 规则册里的案例数字：全部是合成示例，不代表任何真实项目。