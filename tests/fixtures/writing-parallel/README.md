# writing-parallel A/B 真实产物夹具（P1-a，2026-11-28）

来源（只读复制，匿名化收编；制备脚本可重放）：试点全量测试 run 的出厂件（原 refactor/pilot-fulltest @ 8c99157）
- `programs.json` ← `p1_pilot-fulltest/deliverables/programs.json`（28 程序，pilot-fulltest-2 真实出厂件）；
  **唯一改动**：模型自发「合并来源」字符串（"B01 候选名称（合并部分说明）"）按候选名称最长前缀匹配
  结构化为 `[{域,事项名称}]`（制备脚本内逐字解析，28/28 全部解析成功，零猜测）。
- `units.json` ← `p1_pilot-fulltest/deliverables/units.json`（136 单元，逐字节复制，sha256 见测试断言）。
- `dom_<域>.json` × 6 ← `p1_pilot-fulltest/analysis/s2-domains/`（pilot-fulltest-2 统稿派单实际消费的 6 域，
  域清单取自 `runs/pilot-fulltest-2/payloads/flow2-s2_merge_c5bbe034-af6fc8e7-1.json` 的 input）。
- `domains.json`：6 域文件名（=domSlug，A/B 显式链条用）。

重放：`python tests/fixtures/writing-parallel/prepare_ab_fixture.py <主checkout根> tests/fixtures/writing-parallel`