# 📊 Financial Report Analysis — 财报研究 Skill

> 一套结构化的财报分析方法论，让 AI 助手收到任何财报（年报/季报/10-K/招股书/业绩快报）后，自动产出**投资级、格式统一的研究简报**。

![License](https://img.shields.io/badge/license-MIT-green)
![Platform](https://img.shields.io/badge/platform-OpenClaw-blue)

## 为什么做这个 Skill

很多人看财报只看三张表，但真正决定投资判断的是**报表之外的东西**：经营讨论、附注细节、审计意见、造假迹象。

这个 skill 整合了三套互补的方法论：

| 来源 | 贡献 |
|---|---|
| 外部方法论文章《如何读懂财报》 | 财报阅读流程框架（目的→通读→初筛→结论） |
| 肖星《一本书读懂财报》 | 三张表底层逻辑、会计恒等式、ROIC-WACC 真赚钱检验 |
| 知乎高赞长文《怎么分析财务报表》（1万赞同/5.4万收藏） | 附注分析、识别造假五道关、ROE 三维拆分、综合分析 10 原则 |

## 核心能力

- ✅ **三张表拆解**：资产负债表（结构）、利润表（五步漏斗）、现金流量表（来龙去脉）
- ✅ **比率全谱**：盈利能力/营运能力/偿债能力/投资回报（ROA/ROE/ROIC）
- ✅ **ROE 三维拆分**：净利润率 × 总资产周转率 × 杠杆系数，判断赚钱模式
- ✅ **真赚钱检验**：经济利润 =（ROIC − WACC）× 投资资本
- ✅ **现金流 8 分类**：定位企业生命周期与风险
- ✅ **宏观周期定位（v2.0）**：Kitchin/Juglar/Kondratieff 三层周期 + 关键领先指标 + 板块轮动
- ✅ **市场结构认知（v2.0）**：一级/二级市场、证券谱系、1933/1934 法案、内幕交易规则
- ✅ **识别虚假财报五道关**：审计意见 → 造假迹象 → 常识验证 → 监管询问函 → 造假动机
- ✅ **标准输出模板**：一句话 → 一页结论 → 财务验证表 → 商业模式 → 产品周期 → 宏观行业定位 → 风险框架 → 跟踪清单 → 研究结论

## 安装

```bash
# 方式一：ClawHub（推荐）
openclaw skills install financial-report-analysis

# 方式二：从 GitHub 克隆
git clone https://github.com/PresonLV/financial-report-analysis.git
# 将 SKILL.md 放入你的 OpenClaw skills 目录（如 ~/.openclaw/workspace/skills/）
```

## 使用

用户发送任何财报内容（文件或文本），AI 自动按 skill 流程执行并输出研究简报：

```
用户：<粘贴 FY2026 年报数据或上传 10-K 文件>
AI  ：按方法论输出：一页结论 → 财务与经营验证 → 商业模式 → 产品周期 → 风险框架 → 深度检查 → 跟踪清单 → 研究结论
```

## 示例

- [英伟达（NVIDIA）FY2026 年报研究简报](./examples/nvidia-fy2026-brief.md) — 完整实战示例（含比率全谱、ROE 拆分、造假五道关）

## 目录结构

```
financial-report-analysis/
├── SKILL.md                    # Skill 主文件（OpenClaw 加载）
├── README.md                   # 本文件
├── LICENSE                     # MIT 协议
├── docs/
│   └── methodology-sop.md      # 完整方法论 SOP（含全部图表）
└── examples/
    └── nvidia-fy2026-brief.md  # 实战示例输出
```

## 配置

Skill 默认与环境无关，可配置项（通过 agent memory 或 config）：

| 配置项 | 说明 | 默认 |
|---|---|---|
| `knowledge_base_path` | 研究报告归档目录 | 用户笔记库 |
| `event_log_command` | 操作日志追加命令 | 可选 |

## Roadmap

- [x] v1.0 三表拆解 + 比率全谱 + 造假识别（2026-08-07）
- [x] v2.0 宏观周期定位 + 市场结构认知（2026-08-07）
- [ ] 中英双语版输出模板
- [ ] 行业对比模板（半导体/消费/金融专用指标）
- [ ] 财报数据自动抓取脚本（SEC EDGAR / 巨潮）

## License

[MIT](./LICENSE) © 2026 PresonLV

## 致谢

- 肖星《一本书读懂财报》
- 知乎 @阳光下的沈同学《怎么分析财务报表|年报【完整专业版】》
- OpenClaw Skill Workshop
