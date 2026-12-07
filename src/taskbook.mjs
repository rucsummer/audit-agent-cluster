// R4 任务书补充机制：programs.json 规格缺口的绕行通道
// （programs.json 归另一对话维护，本仓库不得改）：按程序 id 读 <项目>/任务书补充/<id>.md，
// 存在即追加到该程序 lane 的派发 prompt 尾部"【本程序补充任务书】"节。
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

// 返回补充文本；不存在返回空串（调用方自行决定是否追加节标题）
export function loadSupplement(cwd, key) {
  const p = join(cwd, "任务书补充", `${key}.md`);
  return existsSync(p) ? readFileSync(p, "utf-8").trim() : "";
}
