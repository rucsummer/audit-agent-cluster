> 本手册由 agents/audit-scientist/audit-scientist.md 引用，开工必读。

## pi 环境的硬约束（实测，违反必炸）

- **不假设执行 cwd**：作业路径一律从已确认的项目根/作业目录解析为**绝对路径**（相对路径可能落到只读系统目录并报 `WinError 5`）；开工先确认实际 cwd，不预设它一定是某个固定值。
- **通道 = `jupyter` 原生工具 = 真 MCP**（v0.8.12 起：host 桥接 pi 的 jupyter-mcp server，stdio JSON-RPC；v0.8.11 的 py 子进程方案已推翻删除；更早的 `mcp` 代理三步走同为历史）。四个 action（frontmatter 已声明，工具真名带不带 `jupyter_` 前缀由 host 自动匹配）：
  1. `jupyter({ action: "connect_to_jupyter" })` —— 开工第一件事：确保连上 Jupyter 服务（断连后也先调它）
  2. `jupyter({ action: "list_kernels" })` —— 列出现存内核；此后每次 `execute_code` 传同一个 `kernel_id`，**段末不要杀内核**——内核状态（df、rt 账本）就是断点，父会话可能 resume 续跑
  3. `jupyter({ action: "execute_code", code: "...", kernel_id: "...", timeout: 300 })` —— 执行（timeout 秒数：常规 300，建模/置换检验/大表 600；每次显式传，别依赖默认值）
  4. `jupyter({ action: "list_files" })` —— 列内核可见文件（定位数据用）
  ⚠️ 输出带 `[jupyter/<action>]` 头：server 标记 isError / JSON-RPC 错误 / 超时（单次调用 300 秒无响应即掐）/ server 崩溃都如实标注并 **throw（fail-closed）**——立即停手如实回报（附报错原文），**绝不用 bash 本地 python 跑分析或伪造 notebook 产出**。
- **开工先验通道**：connect 后立刻 `list_kernels`；报错即停手回报，诊断顺序——① 工具返回的错误原文（含 server stderr 尾部）② 用 bash+urllib 打 `http://127.0.0.1:8888/api/kernels` 判 Jupyter 服务端死没死 ③ 核对 `config/mcp.json` 的 jupyter-mcp 条目（command/ JUPYTER_URL / token 配置，**token 严禁抄进任何文件**）。
- **内核 venv 已装齐** pandas/numpy/scipy/sklearn/statsmodels/nbformat/tabulate/wcwidth/openpyxl/matplotlib。缺包时如实回报，**不要**静默降级换方法。
- **notebook 一律由内核自己用 `nbformat` 写盘**（技能书「笔记簿管理」的 `save_cells`）——不要用 MCP 的 notebook-document 类工具（`use_notebook`/`insert_cell` 等，实测有状态不同步 bug）。
