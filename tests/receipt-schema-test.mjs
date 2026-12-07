// H2 回执 schema 前置闸单测（评审 H2 配套件）
// assertReceiptSchema：verifier/qa 回执文本必须含可解析结尾 JSON 且 checked/unchecked 为数组。
// 实案（dh4-r1l）：verifier 只写 deliverable/passCount 缺 checked/unchecked → 覆盖机检事后才暴露。
import { assertReceiptSchema } from "../src/review-guard.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };

const good = `复核完成。\n{"reviewed":2,"pass":2,"fail":0,"checked":["A.md","B.md"],"unchecked":[]}`;
const dh4Case = `复核完成。\n{"deliverable":"报告_spec.json","tier":"金额重算","passCount":3,"failCount":0}`; // dh4-r1l 实案形态
const badType = `{"reviewed":1,"checked":"A.md","unchecked":[]}`; // 字段非数组
const empty = `复核意见如上。`;

ok("合规回执（checked/unchecked 数组）→ 无违规", assertReceiptSchema([good]).length === 0);
ok("dh4-r1l 实案形态（deliverable 无 checked/unchecked）→ 判违规", JSON.stringify(assertReceiptSchema([dh4Case])) === "[1]");
ok("字段类型错（checked 非数组）→ 判违规", JSON.stringify(assertReceiptSchema([badType])) === "[1]");
ok("空文本 → 判违规", JSON.stringify(assertReceiptSchema([empty])) === "[1]");
ok("多组混合：组1合规组2违规 → 只报组2", JSON.stringify(assertReceiptSchema([good, dh4Case])) === "[2]");
ok("单文本非数组入参也接受", assertReceiptSchema(good).length === 0);
ok("空数组 → 无违规（无派发场景）", assertReceiptSchema([]).length === 0);

console.log(`\n回执 schema 闸：${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
