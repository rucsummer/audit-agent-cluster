# Pi Durable 在二号审计集群的剩余机会清单

> 范围：audit-agent-cluster 已接 Pi Durable 底座（Harness/Conversation/RunLedger），但仍有若干共享状态走文件契约。本清单按“收益明显、风险可控”排序，供下一轮迭代参考。

---

## 1. `GateDecisions`：G1—G6 人审裁决状态

| 维度 | 说明 |
|---|---|
| **位置** | `docs/architecture/共享状态设计.md` §2.2；`src/review.mjs` / `src/gates.mjs` |
| **现状** | 人审结果落在 `analysis/_gates/approved/*`、`反馈/S6.md`、D-xx 文件等多处；G4 返工后需人工保证 materialsVersion 对齐，没有统一状态机。 |
| **Pi Durable 解法** | 定义 `GateDecisions` Document，`humanGate` 通过 `run.root.commit` 原子写入 `{status, materialsVersion, decisionText, decidedBy, decidedAt}`；以 Document 为源同步到文件目录。 |
| **好在哪** | ① 原子写入避免“同材料版本重复批准”的竞态（目前靠文件首写生效 + 内存锁，跨进程不保险）；② G1—G6 状态可查询、可 rewind；③ 与 `RunLedger` 天然关联，便于追溯“谁、何时、基于哪个材料版本”批准。 |
| **风险/问题** | ① 需改 `src/review.mjs` 的 `humanGate` 与 `revise` 回调，改动面较大；② 人工审改流程已稳定，迁移须保证 `--manual` 模式行为不变；③ 文件目录仍需保留，作为人读留痕与外部工具入口。 |

---

## 2. `FactsDoc`：项目事实库

| 维度 | 说明 |
|---|---|
| **位置** | `docs/architecture/共享状态设计.md` §2.3；`project_profile/facts.jsonl` |
| **现状** | facts 由 `tools/audit_journal.py` 写入文件，scribe 及各 agent 都可能在不同会话追加；存在同一事实被重复登记、版本冲突时只能靠 open_questions.md 请人裁决。 |
| **Pi Durable 解法** | 定义 `FactsDoc` Document，提供 `addFact(run, fact)` 和 `resolveConflict(run, factId, resolution)`；文件 `facts.jsonl` 作为导出。 |
| **好在哪** | ① 事实追加原子化，避免多 agent/多会话覆盖；② 冲突标记可挂在 Document 里，scribe 不必在 open_questions 和 facts 之间手动同步；③ verifier 复核时可读 Document，不必反复解析 JSONL。 |
| **风险/问题** | ① `audit_journal.py` 在外部工具链仍要服役，本仓库改 Document 后需维护两套发布语义；② 事实量可能很大，Document 大小增长需关注 pi-durable 的 compaction 行为；③ 与外部工具链共享的 `check_facts_ids.py` 等工具需适配 Document 导出格式。 |

---

## 3. `IssuesDoc`：问题/疑点状态机

| 维度 | 说明 |
|---|---|
| **位置** | `src/state.mjs`；`analysis/issues.json` / `analysis/issues-*.json` / `analysis/问题清单.xlsx` |
| **现状** | `IssuesDoc` 已定义，但 `docs/architecture/pi-durable-映射.md` §2.4 明确写“生产 runner 实际走 JSON/xlsx 文件契约 + `index-check` 机检；`src/state.mjs` 仅存自测引用”。 |
| **Pi Durable 解法** | 把 `analysis/issues.json` 的 issues 数组和状态流转迁到 `IssuesDoc`；`run-s6.mjs`、`run-s7.mjs` 等通过 `addIssue`/`transition` 操作；xlsx 由 Document 导出。 |
| **好在哪** | ① 状态转移（open→checking→confirmed→refuted）在 Document 内强制合法路径，agent 不能非法跳跃；② `confirmed→issue` 必须 `human=true` 可在 Document 层硬约束；③ 历史 rewindable，便于复盘每个问题经历了哪些轮次。 |
| **风险/问题** | ① 外部 `issue_store.py` 的 snapshot 包装格式是跨仓契约，很多下游工具依赖，必须保留文件导出；② 问题清单 xlsx 是人工审改入口，不能取消；③ 迁移需同步改 `src/issue-schema.mjs`、`src/deliverables.mjs`、多个 runner，工程量大。 |

---

## 4. D-xx 豁免/裁决记录

| 维度 | 说明 |
|---|---|
| **位置** | `src/gates.mjs` `decide()` / `listDecisions()` / `findExemption()`；`run.runDir` 下的 `decisions.jsonl` |
| **现状** | 首写生效靠文件 `O_APPEND` + 解析全文件检查重复；跨进程并发时理论上可能双写同 D 编号（虽然概率低）。 |
| **Pi Durable 解法** | 把 D-xx 记录写入一个 `DecisionsDoc` Document，利用 Document 的原子写入实现首写生效。 |
| **好在哪** | ① 真正的原子首写生效，不再依赖文件解析；② 查询 exemption 不必读整个文件；③ 与 `RunLedger` 对齐，裁决和闸回执可关联。 |
| **风险/问题** | ① D-xx 目前只在 runner 进程内使用，跨进程场景少，急迫性不如 GateDecisions；② 盲测授权文件（如 `盲测裁决_G1默认.md`）与 D-xx 是两条路径，需保持分离。 |

---

## 5. 审改回路反馈箱

| 维度 | 说明 |
|---|---|
| **位置** | `src/review.mjs` `reviewDeliverable()`；`反馈/S6.md`、`反馈/已处理/S6-r<N>.md` |
| **现状** | 反馈以 markdown 文件传递，round 计数和“已处理”状态靠文件名和文件存在性推断；G4 返工后旧反馈与新反馈的关系不直观。 |
| **Pi Durable 解法** | 定义 `ReviewDoc` 或在 `GateDecisions` 下挂 review 子状态，记录每轮 feedback、revise 动作、批准结果。 |
| **好在哪** | ① round 计数和状态由 Document 维护，不再依赖文件扫描；② 可追踪“哪条反馈在哪一轮被如何修改”；③ 与 `IssuesDoc`/`GateDecisions` 联动，形成完整审批链。 |
| **风险/问题** | ① 反馈原文通常较长，Document 体积会增长；② 人读交付仍需 markdown，文件不能删；③ 当前流程简单，迁移收益可能不如状态机复杂的地方明显。 |

---

## 6. `dispatchLocks` 派发串行化

| 维度 | 说明 |
|---|---|
| **位置** | `src/host.mjs` `dispatchLocks` Map |
| **现状** | 内存 Map 按 rid 串行化派发，进程重启后锁消失（依赖 rid 幂等 + exactly-once 作为第二道防线）。 |
| **Pi Durable 解法** | 用 Pi Durable task 状态或 Document 实现分布式锁；同 rid 第二次派发看到已有 pending/completed task 即等待或取回结果。 |
| **好在哪** | ① 跨进程/崩溃重启后仍能防止同 rid 并发双跑；② 锁状态持久化，便于排查“谁占着 rid”。 |
| **风险/问题** | ① 当前 `dispatchLocks` 已解决主要竞态问题，且 pi-durable 的 `requestId` exactly-once 已是第二道防线，边际收益有限；② 实现分布式锁需小心死锁和超时清理。 |

---

## 7. 减少 `analysis/journal-drafts/` 文件碎片

| 维度 | 说明 |
|---|---|
| **位置** | `analysis/journal-drafts/<阶段>-r<修订>/` |
| **现状** | 各 agent 把事实/事件写成 JSON 片段，scribe/host 再读入并发布；中间产物多，命名不规范时 host 难以定位。 |
| **Pi Durable 解法** | 给 agent 暴露一个只写的 `blackboard_publish` 工具（或 host 统一收集），事件直接进 `HypothesisDoc`/`FactsDoc`，不再保留片段文件。 |
| **好在哪** | ① 减少文件碎片和命名约定依赖；② 事件一旦写入 Document 即被校验，避免事后发现格式错误；③ scribe 角色从“片段搬运工”简化为“事件生产者”。 |
| **风险/问题** | ① agent 直接写 Document 会违反“scribe 是唯一发布者”纪律，必须通过工具权限控制（仅 scribe 持有该工具）；② 调试时失去中间文件，需依赖 Document inspect；③ 需要把工具接入 Pi Durable 的 `defineTool` 并传入 run 上下文，接口复杂度高于当前 bash-spawn 工具。 |

---

## 优先级建议

| 优先级 | 项 | 理由 |
|---|---|---|
| **P0（本轮可做）** | `GateDecisions` | 收益大、与现有 G 门禁流程直接对应、可复用 `HypothesisDoc` 已验证的 commit 模式。 |
| **P1（下轮）** | `FactsDoc` | 与 `HypothesisDoc` 同属“共享账本”族，可共用一套 Document 读写模式；需与外部工具链兼容。 |
| **P1（下轮）** | D-xx 记录 | 改动小，直接替换文件首写生效逻辑，立竿见影。 |
| **P2（择机）** | `IssuesDoc` 生产接线 | 收益大但改动面最大，建议在 `GateDecisions`/`FactsDoc` 跑稳后再做。 |
| **P2（择机）** | 审改回路反馈箱 | 与 `GateDecisions`/`IssuesDoc` 强相关，适合配套迁移。 |
| **P3（观察）** | `dispatchLocks` 持久化 | 当前方案已够用，等出现跨进程竞态实案再上。 |
| **P3（观察）** | 取消 journal-drafts | 需先解决 agent 直接写 Document 的权限问题，当前保留文件更稳妥。 |

---

## 共性风险

1. **文件契约不能删**：人审、外部机检、外部工具链都依赖文件，Pi Durable 只能作为“源”，文件作为“导出”。
2. **Document 体积与 compaction**：事实/事件量大时，需关注 pi-durable 的 compaction 策略和查询性能；必要时按项目/阶段拆 Document。
3. **跨版本迁移**：已有项目（如 p1_pilot_cluster4）的 `hypothesis_ledger.jsonl` 是 legacy 格式，迁移到新 Document 时需要 import 脚本（本次已实现 `importLedgerFromFile`）。
4. **agent 提示词同步**：每引入一个新 Document，相关 agent 的“第一件事”和收尾动作都要更新，否则 agent 仍会走老文件路径。


## 1.2.0 新能力候选清单（v0.8.10 评估，仅列不做）

引擎升 1.2.0（tag v0.8.8-engine-1.2.0）后可用、与本仓痛点相关的新机制，按预期收益排序：

1. **structuredOutput + 回执 schema 强制**：defineTool 声明 `structuredOutputSchema` 由 Harness 校验——可把 verifier/qa 的回执 JSON 从"prompt 约定 + H2 事后机检"升级为**签发即校验**（review-guard 的 `assertReceiptSchema` 有概率退化为兜底）。改造面：audit-tools/verify 链原生化为 defineTool（替代 bash spawn 外部 Python 工具）。
2. **nested calls（executeTool）**：工具内调工具走受控通道（过同一组 PathGuard hook）——若上条落地，闸工具间组合可保留过程闸约束（现 bash spawn 完全在闸外）。
3. **deferred tools + tool_search**：大工具集按需加载，省 context——当前工具集小，收益低，暂缓。
4. **codemode**：脚本化确定性编排（journal 重放）——对 S5 这类 host 状态机段有替代潜力，但迁移成本高，观察。
5. **文档缓存/调度性能**：已随升级自动获得（RunLedger/HypothesisDoc append、36-lane 滑窗），无需改码。

前置依赖：候选 1/2 依赖契约层把 verifier/qa 的回执从"文本 JSON"迁到"原生工具结构化输出"，须先过基线登记纪律（agents/README.md）。
