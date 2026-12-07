// 规则层册内编号集加载——S1 定稿闸 / run-pilot 入口 / S4 闸 1 三处共用（同一编号集，各闸不得各自实现）
// 为什么不引 yaml 依赖：机读闸内嵌 spawn 要求零依赖；编号行版式由 规则层/_schema.md 约定，
// 册内 lint（domain_rules_lint.py）守版式——此处正则失效的模式是 lint 先 FAIL，不会静默漏号。
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

export const RULE_ID_RE = /^[A-Za-z]{1,4}-[A-Za-z0-9-]+$/; // 与 _schema.md 命名约定同口径：<域前缀>-<册内序号>

export function loadRuleIds(rulesDir) {
  const ids = new Set();
  if (!existsSync(rulesDir)) return ids; // 规则层缺失→空集；调用方决定报错还是放行（缺失本身另有闸管）
  for (const f of readdirSync(rulesDir).filter((x) => x.endsWith(".yaml"))) {
    for (const line of readFileSync(join(rulesDir, f), "utf-8").split(/\r?\n/)) {
      const m = line.match(/^\s*-\s*编号:\s*(\S+)\s*$/);
      if (m && RULE_ID_RE.test(m[1])) ids.add(m[1]);
    }
  }
  return ids;
}
