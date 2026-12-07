# vendor 补丁存档（v0.8.22，2026-10-19，pi 库栈 1.2.0→1.3.0 重基线）

> 历史版本：1.2.0 时代的补丁说明与备份见 git 历史（`*.orig-1.2.0` 文件仍保留在目录中仅供对照，不再自动施加）。

## 补丁 #1：chord PathError 容忍（1.3.0 底座）

- **对象**：`node_modules/@earendil-works/chord/dist/delta/index.js`（chord 1.3.0，pi-durable 依赖）
- **原始备份**：`chord-delta-index.js.orig-1.3.0`（逐字节 npm 原版）
- **病灶**（首发于 pi 库栈 1.2.0，实案 PathError `["generation","message","content",2]`，
  runs/pilot-run-r3 S3 与 runs/pilot-run-r5 S3 两次全链报废；取证备份
  `<临时目录>/pilot-run-r3-forensic/`、`…/pilot-run-r5-forensic/`）：
  pi-durable 在并发 dispatch + 流式生成负载下，pi.live（history:"latest"）的
  delta 链会出现引用不存在路径的 op。上游 earendil-works/pi 无已知修复（1.3.0 核：补丁区逐字节未变）。
- **补丁语义**：applyOps 对单个 op 的 PathError/UnsafePathError 跳过 + 计数
  （`globalThis.__CHORD_SKIPPED_UNRESOLVABLE_OPS`）+ 节流告警；其余异常照旧抛。
  数据完整性风险：跳过的 op 最多丢失一条可再生遥测（pi.live）或个别增量写；
  不补丁的代价是 SessionFailed 全损——两害相权取轻。
- **验证**：`node scripts/apply-vendor-patches.mjs`（幂等重施加；与逐字节原版不一致即拒绝施加）＋全量功能回归。

## 补丁 #2：SqliteStorage 重放型重复 entry 写幂等跳过（1.3.0 底座）

- **对象**：`node_modules/@earendil-works/pi-durable/dist/storage/sqlite/storage.js`（`checkGlobalIds`）
- **原始备份**：`pidurable-sqlite-storage.js.orig-1.3.0`
- **病灶**（首发于 1.2.0，runs/pilot-run-r6d 实案，与补丁 #1 无关——存储级原版重放干净，无 PathError 类坏 op）：
  pi.generation task 流超时 abort + retry 后重跑 run 相位，重复发出**已落库**的 assistant
  entry 写（同 id 同内容；实案 task 418 仍 running 而其 toolCall entry 329 早已 commit）——
  原版 throw `ID 329 already belongs to entry`，按库 breaking 语义整个 Session failed。
- **1.3.0 适配**：1.3.0 将表名模板化为 `schema.tables.*`（支持多存储共享库的 prefix 命名空间），
  checkGlobalIds 逻辑本身未变；补丁内查询同步改用 `${this.schema.tables.entries}`。
- **补丁语义**：entry 且同 id 同内容 = 确定性重放，从提交批次剔除该写（幂等跳过）+ 计数
  （`globalThis.__PIDURABLE_REPLAY_DEDUPED`）+ 节流告警；同 id 不同内容照旧 throw
  （真冲突不吞）；conversation/document 不适用（无实案，保持 fail-closed）。
- **验证**：`node scripts/vendor-patch2-selftest.mjs`（重放跳过 / 异内容仍炸 / r6d 备份回归）。

## 通用

- **重施加**：`node scripts/apply-vendor-patches.mjs`（package.json `postinstall` 已挂；幂等，
  且每补丁校验目标文件与 1.3.0 原版一致才动手——官方升级后拒绝自动施加，防漂移）。
- **撤销**：把对应 `*.orig-1.3.0` 拷回 node_modules 目标路径。
- **1.2.0→1.3.0 迁移核对**（v0.8.22 已做）：两补丁锚点区源码 diff 逐条人工比对；
  旧库（1.2.0 创建的 session.sqlite）1.3.0 直接打开读取正常（schema v1 未变，
  `durable_schema` 版本机制一致）；全套测试 79 断言 + gates-demo 19/19 +
  崩溃恢复/子代理冒烟全过。
