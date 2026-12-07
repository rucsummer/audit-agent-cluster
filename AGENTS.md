# AGENTS.md — 在本仓干活的底线

本文件是 agent/贡献者入场底线；导览见 `docs/onboarding.md`，方法论权威见 `docs/sop/`。

## 硬规则

1. **人拍板，agent 备料**：五道审批门禁（G2→G1→G4→G5→G6，G3 已取消）只归人；任何代码/提示词不得让 agent 自行放行门禁或替代最终定性。
2. **fail-closed**：机器闸失败即阻断，不静默降级、不绕闸。改闸语义必须同步改测试并说明理由。
3. **证据先行**：发现必须绑真实来源（文件+行/页/条款）；禁止编造条款号、数字、人名。
4. **敏感数据零入库**：真实项目数据、个人信息、密钥、内部端点一律不进 git。夹具用合成资料（`tests/fixtures/cluster2-v3` 是 TEST_ONLY 范例）；规则册案例数字必须是合成示例。
5. **版本单源**：发布版本权威是 `package.json.version`（运行时经 `src/version.mjs` 派生），`VERSION` 是人读镜像；改版本走 `tests/version-hygiene.mjs` 三查。
6. **vendor 补丁纪律**：`patches/` 只在与逐字节原版一致的文件上施加；上游升级后人工核补丁区再重打，不静默漂移。
7. **活文档**（STATUS/_resume/段末汇总）只用紧锚点替换或追加，改后立即核对关键串。
8. **文件安全**：改文件写 tmp→校验→原子替换；删重复必须逐字节确认。

## 测试

- `npm test`：版本/契约/注释卫生三套件（每次提交前必过）。
- 功能测试是自包含脚本：`node tests/<name>.mjs`；合成全链 `node tests/flow2-e2e-v3.test.mjs`。
- 改动引擎行为必须补/改对应回归测试；A/B 旧版回放用 `tests/fixtures/legacy/` 收编夹具，不依赖 git 历史。

## 配置

- 模型/凭据：`config/models.json`（从 example 复制，gitignore）；环境变量单源见 README 配置表。
- Python 启动器：`src/py-cmd.mjs` 单源（`AUDIT_PYTHON`），不在别处写死 `py -3.12`。
- 制度库/经验库：`AUDIT_POLICY_KB_DIR` / `AUDIT_EXPERIENCE_VAULT`，未配置时提示词如实降级，不得编造制度依据。