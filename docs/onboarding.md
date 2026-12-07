# Onboarding：audit-agent-cluster

> 用法：新会话/新人入场先读本文件；`AGENTS.md` 是不动的底线，本文件是"怎么在这个仓库里干活"的导览，只放代码里看不出来的东西。

## 定位

基于 pi-durable 的可恢复多 agent 内审集群。选型动机：pi-durable 的载体能力——崩溃恢复内生（commit-before-show + `resume()` + requestId exactly-once）、Documents 原子提交、per-dispatch 隔离、usage 原生计量。方法论（playbook/规则册/行业参数）与引擎同仓发布，案例数字均为合成示例。

## 技术栈

| 层 | 实际 | 备注 |
|---|---|---|
| 运行时 | Node.js ESM（.mjs） | `package.json` 的 `type: commonjs` 是历史遗留，勿信；发布版本权威是 `package.json.version`（运行时经 `src/version.mjs` 读取），`VERSION` 仅人读镜像 + `agents/plan-writer.md` 的仓库根哨兵 |
| 编排底座 | `@earendil-works/pi-durable` / `pi-ai` / `chord` 1.3.0 | 钉死版本；两个上游缺陷缓解补丁见 `patches/README.md`（postinstall 自动施加） |
| 数据/出版 | Python 3.12 | 启动器单源 `src/py-cmd.mjs`（`AUDIT_PYTHON`）；工具链在本仓 `tools/`（自包含，无仓外依赖） |
| 测试 | 无 runner | 全部自包含脚本，`node tests/xxx.mjs` 直跑；`npm test` 是卫生三套件 |
| CI / lint | 无 | 机检靠 host 段间强制 + selftest 脚本 |

本仓无 HTTP 面；外部驾驶舱同步是可选辅助（`CONSOLE_DIR`，未配置即跳过）。

## 入口与链路

- 段运行入口：`scripts/flow2-s1.mjs` … `flow2-s5.mjs`（S1 方案 / S2 分域 / S3 执行 / S4 证据底稿 / S5 报告）
- 典型链路：入口解析参数 → `src/scheduler.mjs` `runPool`（纯调度滑窗并发池，零 IO）→ `src/host.mjs` `dispatch`（per-dispatch 独立 conversation，requestId 幂等，锚任务寻回）→ `src/gates.mjs` `runMachineGates` 过闸 → 落 RunLedger + 文件
- 崩溃接续：重跑同命令即可（resume + 幂等取回）
- 调试单发：`scripts/cli.mjs`（`ask` / `fanout` / `ledger`，薄封装 host）；控制权租约 `scripts/pi-ctl.mjs`
- 数据执行引擎：`scripts/ae.py`（DuckDB 序时账/台账 ingest 与 SQL 核查）；物化层 `scripts/materialize.mjs`；图谱 `scripts/graphrag.mjs`
- 文档提取：`python -m pipeline run --input <资料目录> --output <产物目录>`（文本层检测→VL 分派→质量自校验）

## 目录地图

见 README「目录地图」。方法论权威链：`docs/sop/审计编排-playbook.md`（总纲）→ `docs/普通Pi会话编排_详细解决方案.md`（段编排规格）→ `docs/sop/` 各专项规格 → `规则层/`（可执行规则）→ `industry/`（参数）。

## 干活纪律（摘要，全文见 AGENTS.md）

1. 人拍板 agent 备料；五道审批门禁（G2→G1→G4→G5→G6）只归人。
2. fail-closed：闸不过即阻断，不绕闸不静默降级。
3. 证据先行：引用必须真实可溯，禁编造。
4. 敏感数据零入库；夹具一律合成。
5. 改引擎行为必须补/改回归测试；A/B 旧版回放用 `tests/fixtures/legacy/` 收编夹具。
6. 版本单源；vendor 补丁只打在逐字节原版上。

## 常见坑

- **中文 Windows GBK**：Python 子进程 stdout 必须显式 UTF-8（`PYTHONIOENCODING`，引擎已钉）；bash 里跑 python 打印中文前先 `sys.stdout.reconfigure(encoding="utf-8")`。
- **pi.live 懒物化 PathError / 重放重复 entry**：上游缺陷，补丁缓解（`patches/README.md` 有两案病灶与语义说明）；升级底座版本前必读。
- **推理模型 thinking 独占输出预算**：maxTokens 默认 32K（8K 曾把长思考任务整段截断）；dispatch 侧有截断检测。
- **测试里的 Python**：部分测试直接 spawn `py -3.12`（Windows 开发机口径），无 Python 环境时按测试内 NO_PY 探针跳过；跨平台跑全量请设 `AUDIT_PYTHON`。