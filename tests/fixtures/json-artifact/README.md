# json-artifact P0-A 夹具（并发安全：多储隔离＋compose 多储）

来源与用途（2026-11-28，feat/jsonartifact-concurrency）：

| 件 | 来源 | 用途 |
|---|---|---|
| `legacy-da06bd9.mjs` | `git show da06bd9:tools/json-artifact.mjs`（逐字节） | 旧版并排 A/B：同储并发丢块复现＋单储 compose 真实产物逐字节比对 |
| `race-preload.mjs` | 本分支新写（夹具，非工具代码） | 两段式屏障＋readdirSync 窗口加宽，确定性复现 L65-69 TOCTOU |

根因（recon_内部底座.md §1.6）：append 的 readdir→max+1→rename 跨进程 check-then-act；
Windows rename 覆盖即原子替换 → 并发抢号互覆、静默丢块、双方回执 ok。
修法 A：并行写手各独立储（units/Pnn/）＋compose 收多储按储名序→块名序合并；append 核心写路径逐字节不动。