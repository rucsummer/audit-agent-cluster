# G 门禁证据留痕协议（二号集群载体版，v0.8.14 改写）

> 依据：《pi编排架构设计》§1 门禁机制第 3 条——批准 = 一次人审决定，同时落多处留痕。
> **本文件管什么**：G 门禁证据留痕在二号载体的落点（D-xx 账、RunLedger、回执目录）。**不管什么**：留痕位置的权威口径（归《阶段编排》「留痕口径」节）、门禁审批内容（归《审计门禁与交付物清单》）。
> v0.8.14（复评 #3，P1）按二号实际载体改写：原版的 mission / facts.jsonl / 检查表归档三处引用一号
> pi-subagents 机制，二号无对应实现；20261014 评审「留痕三处齐」表述已更正（两处 + 本协议）。
> 协议实质保留：**裁决可追溯、输入可重放、检查可复核**——载体换了，意图不变。
> 如实标注：✅=已机制化（代码强制）；📄=文件约定（靠 runner 纪律与段末机检兜底）。

## 一、裁决留痕（每次 G 门禁必做）—— ✅ 已机制化，两处

二号落点（对应一号「mission 决策登记」）：

1. **D-xx 裁决账**：`runs/<run>/盲测_decisions.jsonl`——sha 链 + 首写生效（同 D 编号第二次写入即拒绝），
   `src/gates.mjs` `decide()` 强制；审批原文逐字保留（对应原版「决议文本即批准词」），
   材料版本绑定（materialsVersion 进 D 编号与账文）。
2. **RunLedger receipt**：`run.root.commit` 原子追加 `{gate, stage, materialsVersion, decision, at}`
   （`humanGate()` 内强制，src/gates.mjs）——谁、何时、基于哪个材料版本批准，可 rewind 查询。

审批语义与原版一致：仅 approved 且材料版本匹配允许续段；conditional 落实条件后重新人审；
打回重跑保留旧决定（D-xx 首写生效天然不覆盖），返工轮次按 `_rN` 归档（审改回路
`反馈/已处理/<stage>-r<N>.md`，src/review.mjs）。

## 二、门禁追加留痕（每次 G 门禁必做）—— 📄 文件约定（落点已变）

原版要求追加 `<项目根>/project_profile/facts.jsonl`（`source_type:"门禁"`）。
二号实际：**审批原文已逐字进 D-xx 账**（第一节），不另建 facts.jsonl 门禁记录——
facts.jsonl 在二号是业务事实库（scribe 经 audit_journal.py 发布（仓外共享工具 tools/audit_journal.py）），与门禁留痕分账，
混入门禁记录会污染事实库语义。此变更即 20261014 评审「留痕三处齐」表述不实的根因，
已于 v0.8.14 在 eval/集群设计评审_20261014.md:78 加更正注记。
测评代批（盲测）对应物 = `盲测裁决_G1默认.md` 授权文件 + humanGate auto 落账，
生产禁用代批的纪律不变。

## 三、检查表归档（每次 G 门禁确认）—— 📄 文件约定，形态变化

原版要求 scribe 把 `qa检查表_G<n>.md`/`复核意见_G<n>.md` 归档到卷宗目录 `G<n>_YYYYMMDD/`。
二号实际形态：

- **qa 检查表 / verifier 复核意见** = 各段派发 qa/verifier 的结构化回执，落
  `qa/<段>.check.md`、`verification/*.review.md`（agent 白名单目录直写，guard.mjs 强制）；
  段末机检（R2 覆盖闸 / assertReceiptSchema / assertCoverage）对内容强制，不合格即停线——
  「检查可复核」由机检兜底，不靠归档动作。
- **人审轮的反馈留痕** = 反馈箱 `反馈/<stage>.md` 及归档 `反馈/已处理/<stage>-r<N>.md`
  （审改回路自动归档，不覆盖前轮——对应原版「版本保留」意图）。
- 终稿卷宗归并仍走 S9 出版链，不入本协议逐条约束。

## 四、与原版条款的对照

| 原版条款 | 二号载体 | 状态 |
|---|---|---|
| mission 决策登记（needs_decision→decision→resolve） | D-xx 账 + RunLedger receipt | ✅ 机制化 |
| 决议文本即批准词（逐字保留） | D-xx 账 text 字段逐字 | ✅ 机制化 |
| 材料版本与机器判定 | materialsVersion 绑 D 编号 + 审改回路材料链 sha | ✅ 机制化 |
| 打回重跑保留旧决定 | D-xx 首写生效 + 反馈/已处理/_rN 归档 | ✅ 机制化 |
| facts.jsonl 门禁追加 | 审批原文进 D-xx 账，不另记 facts.jsonl | 📄 落点变更（本节二） |
| 检查表归档 G<n>_YYYYMMDD/ | qa/verification 回执 + 反馈箱已处理归档 + 段末机检 | 📄 形态变化（本节三） |
| 无头测评代批协议 | 盲测裁决授权文件 + auto 落账；生产禁用 | ✅ 机制化 |

## 附：未机制化的残余（如实记录）

- 检查表「归档进卷宗」动作本身无代码强制——依赖 S9 出版链纪律；
  若未来需要，可接 review.mjs 的归档钩子自动拷卷宗（当前收益低于复杂度，未做）。
- facts.jsonl 业务事实库的发布纪律（scribe 唯一发布者）由 audit_journal.py 锁与
  prompt 纪律维持，非本协议范围。
