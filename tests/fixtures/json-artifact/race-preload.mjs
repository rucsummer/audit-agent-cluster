// P0-A 竞态复现夹具预载（--import 注入；被测工具代码逐字节不动）：
// 1) 两段式屏障：写 ready-<pid> → 等 go 文件（父进程确认全部写手就绪后统一放行）。
//    消除 Windows 进程启动抖动（实测可达 2.4s，单靠时间戳屏障会错窗）。
// 2) 加宽 TOCTOU 窗口：readdirSync 返回后对路径含 RACE_STORE 的目录忙等 RACE_DELAY_MS，
//    使 append 的 readdir→max+1→rename 天然竞态窗口确定性复现（丢块是工具固有缺陷，
//    预载只放大窗口，不改变工具行为逻辑）。
// 技法说明：用 createRequire 拿 CJS fs 再补丁——避免过早触发 node:fs 的 ESM facade
//    命名导出快照，保证被测工具的 `import { readdirSync }` 绑到补丁后的函数（已实证）。
import { createRequire } from "node:module";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const fs = require("fs");
const dir = process.env.RACE_DIR;
fs.writeFileSync(join(dir, `ready-${process.pid}`), "1");
const sleeper = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(join(dir, "go"))) Atomics.wait(sleeper, 0, 0, 5);
const orig = fs.readdirSync;
const needle = process.env.RACE_STORE || "";
const delay = Number(process.env.RACE_DELAY_MS || 300);
fs.readdirSync = function (...a) {
  const r = orig.apply(this, a);
  if (needle && String(a[0]).includes(needle)) { const t = Date.now() + delay; while (Date.now() < t) { /* 加宽窗口 */ } }
  return r;
};