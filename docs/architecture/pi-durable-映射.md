# Pi Durable 机制 → 二号集群落点

> 底座版本：`@earendil-works/pi-durable@1.3.0`（固定版本，包存档于 `~/.pi/vendor/pi-durable/`）。
> 本文件只写映射关系，详细实验记录与里程碑见 `PLAN.md`。

---

## 1. 执行载体

| Pi Durable 机制 | 集群落点 | 用途 |
|---|---|---|
| `Harness` + SQLite storage | `src/host.mjs` | 运行载体。每步 commit 落库，进程死亡后 `harness.resume()` 续跑。 |
| `Conversation` | `src/agents.mjs` 生成的 13 类 conversation 模板 | 每 agent 独立配置：model、thinkingLevel、instructions、cwd、tools、timeoutMs。 |
| `Child tasks`（waiting + allSettled/failFast） | `scripts/flow2-s3.mjs` 拓扑分波 + durable program 任务（run-pilot.mjs 已删） | 段内 lane 并行；崩溃自续；rid 幂等退化为第二道防线。 |
| `Documents`（defineDoc） | `src/state.mjs` 等 | 共享状态：issues 台账、gateDecisions、facts、疑点状态机、RunLedger。 |
| `Hooks`（ToolTask beforeTool / GenerationTask onYield） | `src/gates.mjs` / 未来 `defineExtension` | 机器闸：禁读/禁写路径检查；段末出口闸保留。 |
| `Compaction / reset+handoff` | 长 lane 自动压缩 | 替代 `_resume.md` 人工五件套；段间 handoff note。 |
| `usage` 内置统计 | run 级 `budget-telemetry.jsonl`（cost-p2.mjs 已删） | token/费用原生统计（对照外部 `cost_meter.py` 台账）。 |

---

## 2. 关键映射说明

### 2.1 Harness 与存储

- 每个 run 对应一个 SQLite 文件，存储 transcript、tasks、documents、submissions。
- **commit-before-show**：agent 产出先落库，再返回给 host；进程崩溃后重开可取回。
- **resume 入口**：同命令重跑，`harness.resume()` 按 task/requestId 恢复上下文。

### 2.2 Conversation 模板

13 个 agent 对应 13 类 conversation 模板，从 `agents/*.md` frontmatter 移植：

```js
{
  model,
  thinkingLevel: meta.thinking ?? "high",
  instructions,      // agent 正文
  cwd,               // 项目工作区
  tools,             // 映射后的工具对象
  timeoutMs          // frontmatter timeoutMs
}
```

注意：
- `tools` 传入对象而非名称。
- `createConversation` 必须显式指定 `ownership`。
- answer entry 是消息数组 `model[].content[]`。

### 2.3 派发隔离（per-dispatch conversation）

v0.8.x 修复：从“每 agent 常驻 conversation 复用”改为**每次派发独立 conversation**。

- 锚任务：`cluster2.dispatch`，`ownerTaskId` 可查。
- 恢复：`scanTasks({kind})` 按 `input.rid` 定位锚任务 → `scanConversations({ownerTaskId})` 找回同一会话 → `submit` 的 `requestId` exactly-once 取回同一 submission。
- 同 rid 并发经 `dispatchLocks` 串行化（锁粒度：每 rid）。

### 2.4 Documents 共享状态

当前状态（v0.8.2 注）：`issues` 台账 / 疑点状态机为设计意图，生产 runner 实际走 JSON/xlsx 文件契约 + `index-check` 机检；`src/state.mjs` 仅存自测引用。接线前按“文件契约为主、Documents 为辅”执行。

目标状态：

| Document | 内容 | 写入者 |
|---|---|---|
| `IssuesDoc` | issues 状态机（open→checking→confirmed→refuted） | host / scribe |
| `GateDecisions` | G1—G6 审批状态、materialsVersion、原文 | humanGate |
| `FactsDoc` | 项目事实库（追加式） | scribe |
| `RunLedger` | 派发、闸、人审裁决流水 | host |

---

## 3. 保持的纪律（负面清单）

Pi Durable 不改动以下红线：

1. agent 间通信唯一介质 = Documents + 文件（黑板禁互聊）。
2. G1—G6 人审不换成 agent 自决。
3. 不热更代码（malleable 不用）。
4. 冻结件不改写。

---

## 4. 实验结论

见 `PLAN.md` §6 与 §9。核心结论：

- **选型正确**：崩溃恢复、幂等、Documents、compaction、usage 五个卖点已吃到实证红利。
- **扩展层未深用**：child tasks、defineTool、extensions/hooks 当前使用较浅，后续逐步下沉编排纪律。
