# config/ — 本地配置（永不入库）

从 example 复制后填实：

| 文件 | 用途 |
|---|---|
| `models.example.json` → `models.json` | OpenAI 兼容 provider 目录：baseUrl、apiKey、模型清单（id/reasoning/contextWindow/maxTokens）。provider 键名默认 `default`，可用 `AUDIT_PROVIDER` 改。 |
| `mcp.example.json` → `mcp.json` | `mcpServers.jupyter-mcp` 条目（command/args/env）。仅 audit-scientist 的 Jupyter 通道需要；server 的安装与 token 管理见 jupyter-mcp-server 自身文档。 |

仓根 `config.json`（gitignore）是 pipeline 提取管线的运行配置（api_base/model/引擎选择等），字段见 `pipeline/config.py` 的 `PipelineConfig`。

凭据也可走环境变量：`AUDIT_API_KEY` / `AUDIT_BASE_URL`（Python 工具链）、`MINERU_API_BASE`（可选解析端点）。key 运行时只进内存，不落任何产物。