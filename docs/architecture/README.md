# 二号集群架构文档

> 本目录记录审计集群与 Pi Durable 底座的映射关系、共享状态设计、崩溃恢复语义等架构决策。
> 项目整体规划见 `PLAN.md`；执行口径（S0–S8、人机门禁）见 `docs/阶段编排.md` 与 `docs/sop/审计编排-playbook.md`。

## 文档清单

| 文件 | 内容 |
|---|---|
| `pi-durable-映射.md` | Pi Durable 机制 → 集群落点对照 |
| `共享状态设计.md` | Documents 与文件契约双写的共享状态设计 |
| `崩溃恢复与幂等.md` | resume、requestId、replay 分级、派发隔离 |

## 关键原则

1. **Pi Durable 是编排底座，不是业务逻辑**：业务规则、审计方法、agent 角色与对照基线保持一致（PLAN.md §1）。
2. **共享状态优先用 Documents，文件契约作为留痕**：`issues` 台账、`gateDecisions`、`facts`、`RunLedger` 等走 `defineDoc`；最终人读件仍落盘为 xlsx/docx/md。
3. ** fail-closed 机器闸**：段末出口闸 + 过程 hook 闸（beforeTool）双层校验；任何 FAIL 必须经 D-xx 裁决才能继续。
4. **G1—G6 人审位置不动**：Pi Durable 只解决机器层面的崩溃恢复、幂等、上下文管理，不替代人工定性/放行。
