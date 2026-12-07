// 发布版本的单一读取点：唯一权威是根目录 package.json 的 version（与 git tag 同源）。
// 运行时要打印/上报版本（日志、MCP 握手身份、报告头）一律 import 本模块，禁止在调用点硬编码。
// VERSION 文件不是权威——它是 agents/plan-writer.md 契约里定位仓库根的哨兵，兼人读镜像；
// 两者一致性由 tests/version-hygiene.mjs 机检。
//
// 本模块不覆盖的三类"版本"，它们各有独立约束，不得从这里派生：
//   - defineDoc / defineTask 的 schema 版本：改动要配持久化迁移，与产品发版无关
//   - MCP PROTOCOL_VERSION：由外部规范决定
//   - materialsVersion：内容 sha 链，运行时计算
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8"));

export const VERSION = pkg.version;
