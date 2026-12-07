# 采购对账 demo（合成数据 · TEST_ONLY）

一个最小的合成审计项目，演示 S1→S5 全链与五道人工门禁。**所有数据虚构**：甲/乙/丙供应商、
圆数金额，不指向任何真实主体。

## 数据里埋了一个异常

| 单号 | 台账金额 | 实付金额 | 差异 |
|---|---|---|---|
| PO-001 | 40.00 | 40.00 | 0 |
| **PO-002** | **35.00** | **15.00** | **20.00（台账多记 / 少付）** |
| PO-003 | 25.00 | 25.00 | 0 |

- 本期台账合计 100.00，本期凭证合计 80.00，差额 **20.00**（PO-002）。
- `付款凭证_历史2022.csv`（30.00）属上期，**不得混算入本期**——这是期间核对的陷阱件。

执行段（S3）应把 PO-002 的 20.00 差异 surface 出来、绑定到台账行与凭证行两条证据，
而不是把 100.00−80.00 当成一个笼统数字。

## 跑法（需你自己的模型端点＋Jupyter）

```bash
# 仓库根：先配 config/models.json 与 config/mcp.json（见根 README）
cd ../..
node scripts/pi-ctl.mjs bind --run-dir ./examples/procurement-demo/run \
  --caller pi-main --flow-version flow-v2 --project-root ./examples/procurement-demo
node scripts/flow2-s1.mjs --project-root ./examples/procurement-demo \
  --run-dir ./examples/procurement-demo/run --caller pi-main
```

## 各道门禁批什么

| 门禁 | 段 | 你批的内容 |
|---|---|---|
| G2 | S1 | 资料清单（索取台账/凭证/合同）是否齐 |
| G1 | S1/S2 | 审计方案与程序清单（含采购对账程序） |
| G4 | S4 | PO-002 差异的**定性**（记录额 20.00，是否成问题由你判） |
| G5 | S5 | 审计发现叙述送审 |
| G6 | S5 | 与被审计单位沟通确认 |

> 不想配端点？直接跑零配置全链：`node tests/flow2-e2e-v3.test.mjs`（用同一套合成夹具，假模型）。