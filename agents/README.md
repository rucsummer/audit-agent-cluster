# agents/ — 集群 agent 契约（git 受管，集群配置的权威来源）

> **本目录管什么**：agent 契约本体、装载口径（白名单字段）、变更登记纪律。**不管什么**：段编排（归 docs/普通Pi会话编排_详细解决方案.md——flow-v2 权威；docs/阶段编排.md 为 flow-v1 冻结基线仅历史对照）、SOP 业务口径（归 docs/sop/）。

## 清单（15 个 agent）

audit-scientist / business-analyst / **contract-analyst（目录形式，含 references/clause-taxonomy.md 与 review-checklist.md）** / doc-extractor / plan-writer / policy-checker / project-scribe / qa-gatekeeper / 复盘官 / report-writer / section-writer / synthesis-analyst / unit-writer / verifier / working-paper-writer。（section-writer/unit-writer 为 write-only brief 驱动写手，2026-12-07 补登）

`_retired/` 不装载（audit-orchestrator 已退役：段编排 = host 代码，orchestrator agent 从未被派发）。

## 纪律

1. **契约修改只改这里**，随 git 提交（commit message 写明修改依据）。
2. 对照实验的"同一批工人"以**本目录 + git tag** 为准：基线配置 = 某个 tag 下的本目录快照。
3. `model` / `thinking` / 引擎版本（pi-durable 等依赖）的任何变更，必须同时落：commit message（写明依据）＋对应回归测试更新。缺一处即视为基线漂移。

## 装载口径

装载层 `src/agents.mjs` **只接白名单字段，不是全字段生效**：

- **生效字段（9 个）**：`name` / `description` / `model` / `thinking` / `timeoutMs` / `idleTimeoutMs`（长思考岗保活预算，host progress 钟读取，src/agents.mjs WIRED_KEYS 在列）/ `tools`（经 TOOL_MAP 映射，`replace→edit`）/ `defaultReads` / 正文 instructions。
- **model 缺省**：frontmatter 不写 `model` 时取环境变量 `AUDIT_DEFAULT_MODEL`（默认 `default/qwen-max`）；provider 目录见 `config/models.json`。写死模型名进契约 = 部署绑定，开源版一律走缺省。
- 白名单外字段一律装载时 WARN 点名（每 agent 首见各打一次），防止"写了就当有"。新机制字段若要生效，必须先改装载层并在本节登记。

## 工具真配

- `contact_supervisor`：14 个 agent（15 现役 − 复盘官，含 unit/section 两 write-only 写手）；落点 `runs/<run>/feedback/handoff.jsonl`（fail-closed 写入）。段尾 `checkHandoffs`（src/gates.mjs）把未清移交落 RunLedger receipt 显形，`--manual` 未清停等，清账=feedback/handoff-clearance.json 落 `{"clearedAt":"<ISO8601>"}`。
- `jupyter`：仅 audit-scientist，走**真 MCP**——host 手写最小 stdio JSON-RPC 2.0 客户端（`src/mcp-client.mjs`，pi-durable 无 MCP transport、禁新增 npm 依赖），桥接 `config/mcp.json` 的 jupyter-mcp 条目（配置运行时读取，JUPYTER_TOKEN 只进内存不进仓库）。
- 回执**签发即校验**：verifier_gate 工具声明 `structuredOutputSchema`（Harness 工具边界校验，违例上报 host 不静默）；contact_supervisor / jupyter 声明 `callers:"model"`（只给模型直调，防工具组合时脚本化滥用）。
- `subagent` 不在 frontmatter 声明（TOOL_MAP 滤掉），由 host 按 SUBAGENT_AGENTS 装配 verifier/audit-scientist/business-analyst 三岗，三岗契约正文「深挖委派」节为登记口径。
- 装配范围与 frontmatter 声明不一致时 host 点名告警。

## 写范围与只读取证

- **只读复核角色的写范围收敛**在 `src/guard.mjs`（WRITE_ALLOWLIST：verifier→`verification/`、qa-gatekeeper→`qa/`、复盘官→`复盘/`，三岗的 bash 写出同拦）。执行点是 host 注册表级的唯一一道 PathGuard：每次 write/edit/bash 调用时从派发抬头 `[agent: <名> | dispatch: …]` 认出调用岗位，再按岗套白名单。
- **只读取证三件**（`src/audit-read-tools.mjs`，作注册表扩展 `read-tools` 装入）：`search_files` / `xlsx_read` 全岗给；`render_pdf_page` 只给非复核岗（verifier / qa-gatekeeper / 复盘官不给——渲染落 `analysis/`，越其写白名单）。
- resume 孤儿任务补超时熔断（host `armResumeTimeouts`）；compaction 失败经 `pi.live.compactionFailure` 观测落 RunLedger receipt。