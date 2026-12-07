import { readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { validatePack } from "../src/material-pack.mjs";

const [projectArg, reportArg] = process.argv.slice(2);
if (!projectArg || !reportArg) throw new Error("用法：node n3-impact-inventory.mjs <只读项目根> <工程测试报告路径>");
const projectRoot = resolve(projectArg);
const reportPath = resolve(reportArg);
const testDir = resolve(import.meta.dirname);
if (!reportPath.startsWith(testDir + "/") && !reportPath.startsWith(testDir + "\\")) throw new Error("报告只能写入工程 tests 目录");
if (reportPath === projectRoot || reportPath.startsWith(projectRoot + "/") || reportPath.startsWith(projectRoot + "\\")) throw new Error("报告不得写入被盘点的审计项目");
const packages = readdirSync(join(projectRoot, "materials"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name).sort();
const results = packages.map((issueId) => {
  const result = validatePack(projectRoot, issueId);
  return { issueId, ok: result.ok, failures: result.failures, invalidLines: result.invalidLines ?? [] };
});
const byCause = {};
for (const result of results) {
  const causes = new Set(result.failures.map((text) => {
    if (text.includes("目录或非普通文件")) return "证据引用目录";
    if (text.includes("零字节")) return "零字节证据";
    if (text.includes("占位")) return "占位或非法必填文字";
    if (text.includes("引用不可解析")) return "证据文件不存在";
    if (text.includes("行损坏")) return "明细坏行";
    if (text.includes("行数不符")) return "声明与实读行数不符";
    if (text.includes("trail[")) return "轨迹断链或占位";
    return "其他完整性缺陷";
  }));
  for (const cause of causes) byCause[cause] = (byCause[cause] ?? 0) + 1;
}
const summary = { examined: results.length, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, byCause };
writeFileSync(reportPath, JSON.stringify({ checkedAt: new Date().toISOString(), projectRoot, mode: "read-only", summary, results }, null, 2), "utf-8");
console.log(JSON.stringify(summary));
