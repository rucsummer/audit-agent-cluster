# 审计 agent 集群架构文档

> 本目录记录集群与 Pi Durable 底座的映射关系、崩溃恢复语义等架构决策。
> 执行口径见 `docs/sop/审计编排-playbook.md` 与 `docs/普通Pi会话编排_详细解决方案.md`。

## 文档清单

| 文件 | 内容 |
|---|---|
| `pi-durable-映射.md` | Pi Durable 机制 → 集群落点对照 |
| `崩溃恢复与幂等.md` | resume、requestId、replay 分级、派发隔离 |

## 关键原则

1. **Pi Durable 是编排底座，不是业务逻辑**：业务规则、审计方法、agent 角色与对照基线保持一致。
2. **文件契约是事实源，Documents 作写透缓存**：`issues` 台账、`gateDecisions`、`facts`、`RunLedger` 以文件为唯一事实源，经 `defineDoc` 写透缓存；人读件仍落盘为 xlsx/docx/md。
3. ** fail-closed 机器闸**：段末出口闸 + 过程 hook 闸（beforeTool）双层校验；任何 FAIL 必须经 D-xx 裁决才能继续。
4. **人工门禁人审位置不动**：Pi Durable 只解决机器层面的崩溃恢复、幂等、上下文管理，不替代人工定性/放行。
