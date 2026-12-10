# Agent 协作契约

> 本文档由《审计编排-playbook.md》§1.3 拆分而来，与主 playbook 配套使用。
> **本文件管什么**：分析 agent 分工边界与协作八条（产物沟通、双边引用、单边挂起、越界移交、门禁前检查、覆盖率兜底、发现双出口、黑板通道）。**不管什么**：段编排（归《普通Pi会话编排_详细解决方案》）、各 agent 契约明细（归 agents/）。

### 1.3 分析 agent 协作契约

分析职能拆为四个 agent（拆分依据：财务与业务领域差异大，跨域合成才有完整发现；条款级结构化是程序 L 与义务引擎的条款侧数据源，与文档级提取、业务实质核对分属不同工序）：

| agent | 分工边界 |
|---|---|
| audit-scientist（finance） | **金额口径**：科目余额表、费用异常、计提/重分类/跨期确认、欠费金额重算 |
| business-analyst | **业务实质**：抄表/考勤/POS/招商/面积业态，单价×用量、人头×工时、商户级比对——合同义务与 computable 以 contract-analyst 的 obligation.jsonl 为输入，不再自管合同台账/履约核对 |
| contract-analyst | **条款层**：合同分类定位、义务抽取、checklist 机检判定——产出 obligation.jsonl＋computables＋分级核查报告；金额重算仍归 verifier，制度依据对照归 policy-checker（消费义务做制度比对；定性归人） |
| synthesis-analyst | **综合**：跨域合成、时间序列全景、分量测算、报告层文字（前置综合，定性归 policy-checker＋人） |

协作八条：

1. **只通过标准化产物沟通**：三段式 Excel 底表（[§4.1.2](审计底稿与报告规格.md) 核对层规范）+ 疑点账本条目——**不口头传递结论**，任何 agent 的说辞不构成他人的输入；
2. **双边引用**：synthesis-analyst 的每个综合结论必须同时引用财务底表和业务底表的具体 sheet 行——单边证据只能写"待另一边印证"；
3. **单边异常挂起**：单边发现的异常进 open_questions.md 等另一边印证，不直接升级；
4. **分工边界**：金额口径归 finance、业务实质归 business、条款层归 contract、综合定性归 synthesis＋人——越界移交（而非越界代办）；
5. **门禁前流程检查**：任何产出物进 G 门禁前，必须过 qa-gatekeeper 门禁检查表（验证闭环、完整性三查、双层产出、协作契约、定性边界、档案同步、口径一致、内控缺陷不带级、结论边界检查、补充资料检索标注、程序覆盖率、合同产物检查、黑板纪律、经验引用纪律、人读测试、灰错处置、义务闭环、粒度检查、规则引用——checklist **全 19 条，以 qa-gatekeeper 契约清单为权威**），fail 项打回修改后重新过检。**三方分工：verifier=事实层数字复核（重算与引用真实性），qa-gatekeeper=流程层合规检查（"该做的都做了没"），人=最终门禁放行**——verifier 通过不豁免 gatekeeper，gatekeeper 通过不豁免人的审批。
6. **程序覆盖率自检（兜底）**：程序核查段收尾与每道 G 门禁前，qa-gatekeeper 跑 `tools/coverage_check.py`（读 G1 确认的 programs.json＋程序执行登记表＋证据目录）——**适用程序（【必须履行】类）覆盖率 ≥90%，或缺口已入补跑队列并注明补跑计划，否则 fail 打回**；缺口清单即自动补跑队列。各执行 agent 每跑完一个程序即在**程序执行登记表**（项目根 `程序执行登记表.jsonl`，一行一条 `{"id", "date", "evidence"}`）追加记录——追加-only；覆盖率认定首选登记表，文件名启发匹配仅作兜底且须 gatekeeper 抽检。
7. **发现双出口**：单域内问题——财务异常（finance 底表）、业务异常（business 底表）、条款级缺陷（条款本身不对等/缺失/矛盾，contract-analyst checklist 命中）——由**本域 analyst 直出**，自带验证闭环与缺陷分析、按 [§4.1.2](审计底稿与报告规格.md) 问题认定三关走全，**禁止绕路 synthesis**；仅"合同/制度约定 vs 实际执行"类跨域证据链归 synthesis-analyst 合成（合并视图，链上金额只做分量测算，**禁止与单项金额相加**）。
8. **黑板唯一通道**（疑点黑板协议）：agent 间过程层通信的唯一通道是疑点黑板——`project_profile/hypothesis_ledger.jsonl`（append-only 推理账本）+ `project_profile/suspicions/<疑点id>/` 疑点空间。名实对齐（2026-12-09 更正，原写「引擎 Document 层导出快照 src/blackboard-state.mjs」——该实现不存在）：磁盘上的 hypothesis_ledger.jsonl **即账本本体**（不是导出快照），append-only 由契约纪律保证——lane 按黑板工序经 `scripts/ledger-append.mjs` 追加（guard.mjs 写保护导流接线在途，见交接待办 B3；接线前禁止绕过工序直写），事件按 msg_id 幂等去重、不改写不删除。提出/推理/验证尝试/证否/移交五类动作只落账本（证否必填 falsification=排除依据+检索范围；收口 supported 必有 ≥1 条 evidence_refs，claim 镜像进 facts.jsonl），**禁止 agent 间直接互聊**——移交只走账本 handoff 字段 + contact_supervisor reason（挂疑点 id）。workflows 段间以 state.suspensionPointers 传疑点指针；段末收口跑 `check_ledger.py`（仓外共享工具 tools/check_ledger.py）校验账本，supported 疑点移交底稿工序（[§4.1](审计底稿与报告规格.md)「审计思路与查证过程」节）。经验引用走审计经验库（inject 三级：规程级 MEMORY.md 恒载 / 主会话工序前 push package（orchestrator 岗已退役，段编排归 host 代码）/ kb_search 按需）。

段执行者对应：审前筛查段 = finance；程序核查段中合同条款类核查 = contract-analyst、抄表/考勤/POS 类核查 = business（数据核对类的金额重算仍归 finance）；综合组装段 = synthesis-analyst 前置综合（拼证据链、算分量）→ policy-checker 制度比对 → G4 人审（白描审改，不定性不定级）。
