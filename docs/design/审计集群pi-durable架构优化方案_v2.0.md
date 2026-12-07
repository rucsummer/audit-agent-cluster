# 审计集群 pi-durable 架构级优化方案（v2.0 演进）

> 版本：v0.1 草稿（2026-11-18）
> 基线：p6-v097c 全链验证（21+3 起停线谱系全处置）
> 状态：设计稿，待 p6 收口后评审
> 依赖：`@earendil-works/pi-durable@1.3.0`（已装，p6 在用）+ pi-ai 1.3.0

---

## 0. 设计目标

把 p6 验证过的「21 起停线→三刀落地」经验，从**补丁层**（PowerShell 脚本+外部 watchdog+人工救场）升级为**架构层**（pi-durable 原生原语接管生命周期管理）。

核心命题：**S3 的每个 exec 单元不再是 PowerShell 派生的裸 Node 进程，而是 pi-durable 的 child task**——崩溃自恢复、超时原生管、台账内建一致。

---

## 1. 现行架构 vs 目标架构

### 1.1 现行（p6 实证）

```
用户
  ↓ 启动
_chain.ps1（PowerShell 串行脚本）
  ├── s1: node scripts/flow2-s1.mjs → 进程退出
  ├── s2: node scripts/flow2-s2.mjs → 进程退出
  ├── s3: node scripts/flow2-s3.mjs → 长驻（并发 3 路 lane）
  │       ├── lane 1: dispatch(P01-U1) → 等回执 → registerChecks → done
  │       ├── lane 2: dispatch(P01-U2) → ...
  │       └── lane 3: dispatch(P01-U3) → ...
  │       ↑ 崩溃？整个 s3 进程死 → chain 停 → watchdog 重启 → 从 jobs.jsonl 恢复
  ├── s4: ...
  └── s5: ...

watchdog.ps1（独立 PS 进程，轮询 chain.log 停链行）
  └── 发现停链 → 重启 chain（计数上限 12）
```

**p6 暴露的失效点**：
1. **watchdog 按行存在性检测**（非时间戳）→ 旧停链行永久触发重启（10:13 并发事故根因）
2. **watchdog 烧穿即退出**（非挂起）→ 凌晨 1.5h 空转
3. **S3 进程内并发**（registerChecks 与 scribe-auto 写同一 xlsx）→ 竞态半写
4. **lane 回执形态漂移**（10 类）→ 机读闸 FAIL → 停线 → 人工救场
5. **lane 自建包**（manifest 写保护缺失）→ 指纹冲突停线

### 1.2 目标（pi-durable 原生）

```
用户
  ↓ 启动
node scripts/cluster.mjs --run-dir runs/dh7（单进程，Harness.open SQLite）
  └── Harness
       ├── Task: S1（通知/资料清单）
       │     └── 完成 → 自动触发 S2
       ├── Task: S2（方案/程序）
       │     └── 自动触发 S3
       ├── Task: S3（核查）
       │     ├── Child Task: P01-U1（lane 1）
       │     │     ├── dispatch → conversation → 等回执
       │     │     ├── validateCheck（严格模式 constrained decoding）
       │     │     ├── registerChecks → 落账
       │     │     └── outcome: done
       │     ├── Child Task: P01-U2（lane 2）
       │     └── Child Task: P01-U3（lane 3）
       │     ↑ 某 lane 崩溃？Harness.resume() 自动恢复该 child task，其他 lane 不受影响
       ├── Task: S4（底稿）
       └── Task: S5（报告）

无外部 watchdog——Harness 自带：
  ├── 每步 commit 落 SQLite（崩溃后 resume() 从上次提交恢复）
  ├── child task waiting（allSettled/failFast）父 task 自动等/败
  ├── requestId 幂等（同 requestId 重提交返回同一 submission）
  └── taskGraph 可观测（watch 订阅，实时看哪 task 在跑/等/败）
```

---

## 2. 关键机制映射

### 2.1 生命周期管理：PowerShell → Harness

| 现行 | 目标 | pi-durable 原语 |
|---|---|---|
| `_chain.ps1` 串行调 S1-S5 | `cluster.mjs` 单进程 Harness | `Harness.open()` + `resume()` |
| `_watchdog.ps1` 轮询重启 | 无外部 watchdog | Harness 内建：每步 commit 落库，崩溃后 `resume()` 从上次提交恢复 |
| S3 进程内并发 3 路 lane | S3 为父 task，3 路 lane 为 child tasks | `tx.createTask(laneTask, input, { ownership: { kind: "task", taskId: parentTaskId } })` + `waiting: { on: [lane1, lane2, lane3], policy: "allSettled" }` |
| jobs.jsonl 台账 | Documents + SQLite event log | `defineDoc` + `harness.commit()` |
| 进程崩溃后恢复（现状已部分 durable 化：flow2-s3 走 durable 子任务+host 旁记账，jobs.jsonl 为人读旁路） | `harness.resume()` 自动恢复未完成 child tasks（全量转正，废旁路） | 内建 |

### 2.2 回执质量：归一化补丁 → constrained decoding

| 现行 | 目标 |
|---|---|
| lane 自由发挥 JSON 形态 → 归一化层补救（7dc0cb7） | **provider 层 strict JSON Schema**（default hub 已验证支持）→ 非法形态根本产生不了 |
| 归一化层 10 类规则 + `_normalized` 留痕 | 保留归一化层作为**兜底**（strict 不支持时降级），但主路径走 strict |
| finding 缺成套 → 人工降档 suspect | strict schema 强制 finding 必填 `facts`/`trail`/`detailTables`/`doubtBasis` → 缺了直接解码失败，lane 当场重试 |

**strict schema 草案**（S3 回执）：

```json
{
  "type": "object",
  "properties": {
    "checks": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "checkId": { "type": "string" },
          "subject": { "type": "string" },
          "conclusion": { "enum": ["suspect", "confirmed", "refuted", "insufficient", "finding"] },
          "facts": { "type": "string" },
          "evidence": { "type": "array", "items": { "type": "object", "properties": { "file": { "type": "string" } }, "required": ["file"] } },
          "trail": { "type": "array", "items": { "type": "object", "properties": { "read": { "type": "string" }, "conclusion": { "type": "string" } }, "required": ["read", "conclusion"] } },
          "detailTables": { "type": "array", "items": { "type": "object", "properties": { "table": { "type": "string" }, "rows": { "type": "number" } }, "required": ["table", "rows"] } },
          "doubtBasis": { "type": "string" },
          "gap": { "type": "object", "properties": { "资料名": { "type": "string" }, "类型": { "type": "string" }, "期间": { "type": "string" }, "缺什么": { "type": "string" }, "找谁要": { "type": "string" } }, "required": ["资料名", "缺什么"] },
          "process": { "type": "string" },
          "logic": { "type": "string" },
          "basis": { "type": "string" }
        },
        "required": ["checkId", "conclusion"],
        "additionalProperties": false
      }
    }
  },
  "required": ["checks"],
  "additionalProperties": false
}
```

**注意**：`required` 只放 `checkId`+`conclusion`（其余按 conclusion 分支必填——confirmed/finding 需 facts/evidence/trail/detailTables，insufficient 需 gap，suspect 免成套）。strict JSON Schema 不支持条件必填，所以：
- **方案 A**：分 5 个 schema（每 conclusion 一个）→ lane 先发 conclusion，runner 按 conclusion 选 schema 再要完整回执（两阶段，复杂）
- **方案 B**：单 schema + `required: ["checkId", "conclusion"]`，其余字段在 runner 侧 validateCheck 校验（现状）→ strict 保证形态合法（字段名/类型/枚举），validateCheck 保证内容完备（成套/非空）→ **推荐**

### 2.3 写保护：guard.mjs → pi-durable hooks

| 现行 | 目标 |
|---|---|
| `guard.mjs` 已注册为注册表级扩展（`defineExtension`，guard.mjs:258-288 工具面闸链，host.mjs:281 装配；三路核对 2026-11-18 纠正本稿此前『host 工具调用处拦截』的过时描述） | 已是 pi-durable 扩展形态，阶段 1 只需把新拦截规则写进同一扩展 |
| PathGuard 白名单（write/edit/bash 三通道） | 同一 hook 统一拦截 |

**优势**：hooks 是 pi-durable 内建机制，拦截点在 task 提交前，比 host.mjs 手动调更早、更一致。

### 2.4 台账一致性：JSONL → Documents

| 现行 | 目标 |
|---|---|
| `s3-checks.jsonl` 追加写 | `ChecksDoc`（defineDoc，scope: "run"） |
| `jobs.jsonl` 任务状态 | `TasksDoc`（defineDoc） + `harness.taskGraph()` 可观测 |
| 崩溃后从 JSONL 恢复 | Documents 随 Harness 自动恢复 |

**迁移策略**：
- v2.0 初期：双写（JSONL + Documents）→ 验证 Documents 读路径稳定后切单写
- JSONL 保留作为**人读旁路**（审计需要人可读的台账）

### 2.5 并发控制：进程内锁 → child task 天然隔离

| 现行 | 目标 |
|---|---|
| `writeAndGate` 进程内互斥（b4207bc） | 每个 lane 是独立 child task → 天然并发隔离 |
| xlsx 写竞态（S3 主循环 vs scribe-auto） | scribe-auto 改为独立 child task，与 lane 通过 Documents 通信（黑板模式） |

---

## 3. 实施路径（三阶段）

### 阶段 1：strict 回执 + hooks 拦截（最小改动，最大收益）

**目标**：S3 回执走 constrained decoding，guard 改 hooks

**改动点**：
1. `src/host.mjs` 的 `dispatch()`：调用 lane 时带 `response_format: { type: "json_schema", json_schema: CHECKS_SCHEMA }`
2. `src/guard.mjs`：改为 pi-durable `defineExtension` + `hook(ToolTask, { beforeTool })`
3. `scripts/flow2-s3.mjs`：保留 validateCheck 作为内容完备校验（strict 不管内容）

**测试**：
- 严格模式探针（已验证 hub 支持）
- 回归：p6 的 10 类形态偏离案例在 strict 下应**不产生**（不是被拦，是产生不了）

**工作量**：约 200 行改动 + 测试

### 阶段 2：S3 改 child tasks（架构级）

**目标**：S3 的每个 exec 单元注册为 child task，Harness 管生命周期

**改动点**：
1. `scripts/flow2-s3.mjs` 改为 `src/tasks/s3.mjs`：`defineTask({ name: "audit.s3", phases: { dispatch: ..., validate: ..., register: ... } })`
2. 每个 lane 改为 `tx.createTask(laneTask, { programId, unitId }, { ownership: { kind: "task", taskId: s3TaskId } })`
3. S3 父 task 用 `waiting: { on: [...], policy: "allSettled" }` 等所有 lane 完成
4. 崩溃后 `harness.resume()` 自动恢复未完成 lane

**测试**：
- 模拟 lane 崩溃（kill 进程）→ Harness.resume() 自动恢复
- 模拟 S3 父 task 崩溃 → 重启后从 waiting 状态继续

**工作量**：约 500 行改动 + 测试

### 阶段 3：S1-S5 全链 Harness 化（终极目标）

**目标**：废掉 `_chain.ps1`，S1-S5 全走 Harness tasks

**改动点**：
1. `scripts/cluster.mjs`：单入口，`Harness.open()` + 顺序调 S1-S5 tasks
2. 废 `_watchdog.ps1`（Harness 内建恢复）
3. 台账改 Documents（双写过渡）

**工作量**：约 300 行改动 + 测试

---

## 4. 风险与缓解

| 风险 | 缓解 |
|---|---|
| strict 模式 hub 支持不稳定（p6 探针验证过，但长文本/大 schema 未测） | 阶段 1 先小范围试点（P01 程序），验证稳定再全量 |
| child tasks 嵌套深度（S3 → lane → 子工具调用） | pi-durable 支持任意深度，但 taskGraph 可观测性随深度增加而降低——控制 lane 内部不再嵌套 task |
| Documents 迁移期数据一致性 | 双写过渡 + 每日对账（JSONL vs Documents） |
| 学习曲线（团队需掌握 pi-durable 原语） | 本文档 + `docs/architecture/pi-durable-映射.md` 更新 + 阶段 1 试点复盘 |

---

## 5. 与 p6 的关系

**p6 是验证场，不是迁移对象**：
- p6 在现行架构上收口（21+3 起停线全处置，三刀落地）
- p6 的停线谱系是本方案的**需求来源**（每起停线对应一个设计点）
- p6 收口后，用 p6 的完整数据做阶段 1 试点（strict 回执）

**p6 经验 → 设计决策对照表**：

| p6 停线案例 | 本方案设计点 |
|---|---|
| 10 起形态偏离 | strict JSON Schema（阶段 1） |
| P28-U1 指针式回执 | strict schema 强制 `facts`/`trail`/`detailTables` 必填（confirmed/finding 档） |
| 22:08/22:10 lane 自建包 | hooks 拦截 manifest 写（阶段 1） |
| xlsx 并发竞态 | child tasks 天然隔离（阶段 2） |
| watchdog 烧穿退出 | Harness 内建恢复（阶段 2） |
| watchdog 按行存在性误触发 | 无外部 watchdog（阶段 3） |

---

## 6. 验收标准

### 阶段 1 验收
- [ ] p6 的 10 类形态偏离案例在 strict 模式下**不产生**（回归测试）
- [ ] guard hooks 拦截率 100%（manifest 写保护）
- [ ] p6 数据试点：P01 程序 strict 回执成功率 ≥ 95%

### 阶段 2 验收
- [ ] 模拟 lane 崩溃 → Harness.resume() 自动恢复，无人工介入
- [ ] 模拟 S3 父 task 崩溃 → 重启后从 waiting 状态继续
- [ ] 并发 10 路 lane 无竞态（xlsx 写隔离）

### 阶段 3 验收
- [ ] 废掉 `_chain.ps1` + `_watchdog.ps1`
- [ ] S1-S5 全链 Harness 化
- [ ] 崩溃恢复时间 < 30 秒（现行 watchdog 轮询 2 分钟）

---

## 7. 参考

- pi-durable README：`node_modules/@earendil-works/pi-durable/README.md`
- pi-ai constrained sampling：`node_modules/@earendil-works/pi-ai/dist/api/constrained-sampling.d.ts`
- p6 停线谱系：`p1_pilot_cluster6/runs/p6-v097c/处置记录.md`（待收口后整理）
- 现行架构映射：`docs/architecture/pi-durable-映射.md`（v0.8.x 基线，本方案为其 v2.0 演进）
- 外网对标：OpenAI/Anthropic Structured Outputs、Salesforce Agentic Reliability、agents-fleet Coordinator Resilience

---

**版本历史**：
- v0.1（2026-11-18）：初稿，基于 p6-v097c 实证 + pi-durable 1.3.0 源码
- v0.1（2026-11-18）：初稿，基于 p6-v097c 实证 + pi-durable 1.3.0 源码

---

## 附录 A：阶段 1 可行性侦察（2026-11-19 实测增补，不改原方案）

**结论：原方案「response_format json_schema」路线在传输层需要两个补丁，但均小且落在既有补丁机制内。**

1. **hub 能力实测 ✅**：default hub（openai-completions 兼容，<模型平台端点>:2885）裸 API 直测
   response_format={type:json_schema} 在 qwen-max 上工作正常（schema 钳制生效，非法形态不产生）。
2. **pi-ai 传输缺口与补法**：openai-completions.js 的 buildParams 不传 response_format；但
   StreamOptions.samplingParams 本就是「任意键原样并入请求体」（OpenAI 兼容适配器专用通道）——
   补丁两选其一：① buildParams 加 2 行 options.responseFormat 透传；② 零补丁直接用
   samplingParams:{response_format:...}（现有通道即够）。
3. **pi-durable 派发层缺口（真问题）**：stream 选项只有 harness 级 settings.stream，无 per-lane
   通道；S3 进程内 read lane/scribe lane 会被全局强开误伤。最小补法：generation.js 取件处按
   conversationId 查一张「strict 会话注册表」（host 在派发 S3 exec lane 时登记），vendor 补丁
   约 20 行，走 patches/ 既有纪律（orig 备份+漂移拒打）。
4. **schema 草案按方案 B 推进**（单 schema + required 只放 checkId/conclusion，内容完备归
   validateCheck）——strict JSON Schema 不支持条件必填的实测结论维持原判。
5. **p6 新证据（11-19/20 人工收口实录）补强需求侧**：
   - B6（派发层全覆盖跳过）已在补丁层治好「重烧循环」，阶段 2 child tasks 的对应收益从
     「止血」降格为「架构纯净」——验收标准建议把恢复时间指标换成对账一致性指标；
   - N1 闸连续抓到两批存量编号冲突（ISS-42~46 孤儿片段、过期候选清单 vs 前移总账），
     阶段 1 验收的「p6 10 类形态偏离不产生」清单应补这两条数据层案例；
   - S1 僵尸挂起（打印结果后事件.loop 不退 57min）入「崩溃形态谱系」，阶段 3 废 _chain 后
     此形态物理消失。
