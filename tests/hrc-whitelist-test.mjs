// S7-evidence-hrc 源件指针白名单 selftest（v0.8.24 二次拍板 B）
// 契约：证据笔记全目录豁免 ERROR 级「仓库路径/指纹与格式名」（源件路径与照录证据数据）；
// 清单/映射/目录/台账类文件名追加豁免「内部编号/门禁与检查编号」；修辞类
//（符号/角色/英文状态词）与 WARN 永不豁免——新冒头的修辞违例必须真实拦下。
import { isExemptEvidenceFinding, splitEvidenceFindings } from "../src/hrc-whitelist.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const F = (over = {}) => ({ file: "p1/分析/S7/证据/ISS-001/证据映射清单.md", line: 1, level: "ERROR", category: "仓库路径", match: "extracted/", context: "", ...over });

ok("仓库路径 ERROR（照录件）→ 豁免", isExemptEvidenceFinding(F({ file: "p1/证据/ISS-045/证据_条款照录.md" })));
ok("指纹与格式名 ERROR（身份证号照录）→ 豁免", isExemptEvidenceFinding(F({ category: "指纹与格式名", match: "11010219590210237" })));
ok("内部编号 ERROR（映射清单）→ 豁免", isExemptEvidenceFinding(F({ category: "内部编号", match: "X-06" })));
ok("门禁与检查编号 ERROR（覆盖台账）→ 豁免", isExemptEvidenceFinding(F({ file: "p1/证据/ISS-045/资料覆盖台账_更新行.md", category: "门禁与检查编号", match: "G4" })));
ok("内部编号 ERROR（非清单文件名）→ 不豁免", !isExemptEvidenceFinding(F({ file: "p1/证据/ISS-045/证据_条款照录.md", category: "内部编号", match: "X-06" })));
ok("符号与表情 ERROR → 不豁免", !isExemptEvidenceFinding(F({ category: "符号与表情", match: "✓" })));
ok("agent角色与行为 ERROR → 不豁免", !isExemptEvidenceFinding(F({ category: "agent角色与行为", match: "qa-gatekeeper" })));
ok("英文状态词 ERROR → 不豁免", !isExemptEvidenceFinding(F({ category: "英文状态词", match: "pending" })));
ok("WARN 永不豁免（路径类也算数）", !isExemptEvidenceFinding(F({ level: "WARN", category: "仓库路径" })));
ok("空 finding / 缺 level → 不豁免", !isExemptEvidenceFinding({}) && !isExemptEvidenceFinding(null));

const { kept, exempt } = splitEvidenceFindings([
  F({}), F({ category: "指纹与格式名" }),
  F({ category: "符号与表情", match: "✓" }),
  F({ level: "WARN", category: "超长括号(23字)" }),
]);
ok("splitEvidenceFindings 二分计数（豁免 2 / 拦下 2）", kept.length === 2 && exempt.length === 2);

console.log(`\nhrc-whitelist：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
