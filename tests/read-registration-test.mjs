// C6 实读登记面单测（完成契约根治第二批，docs/sop/完成契约根治_实施方案_20261125.md）：
// markRead/markAnalyzed 前的单点核验——回执 done:true ∧ 摘要非空 ∧（声明指针时）解析产物在盘非空；
// parser_version/confidence 与 P1 sidecar 合流（有才带，不编造）。
// 用法：node --test tests/read-registration-test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyReadRegistration } from "../src/read-registration.mjs";
import { parserMetaForFiles } from "../src/audit-read-tools.mjs";

const mkRoot = (t) => {
  const root = mkdtempSync(join(tmpdir(), "read-reg-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
const ITEM = { itemId: "M-001", name: "采购结算单6份" };
const good = { itemId: "M-001", summary: "定位摘要：覆盖 2023 全年共 12 个月。", limits: "无", done: true };
const putParsed = (root, rel, text = "解析文本") => {
  mkdirSync(join(root, rel, ".."), { recursive: true });
  writeFileSync(join(root, rel), text, "utf-8");
};

test("合格回执＋指针在盘非空 → ok", (t) => {
  const root = mkRoot(t);
  putParsed(root, "extracted/jiesuan/l1_text/a.pdf.md");
  const r = verifyReadRegistration(root, ITEM, { answer: good, files: [{ rel: "extracted/jiesuan/l1_text/a.pdf.md", chars: 10, truncated: false }] });
  assert.equal(r.ok, true);
});

test("回执缺 done:true（含 ?? {} 兜底后的空对象/null）→ 拒登记", (t) => {
  const root = mkRoot(t);
  for (const answer of [null, undefined, {}, { summary: "有摘要但没 done" }, { ...good, done: false }]) {
    const r = verifyReadRegistration(root, ITEM, { answer });
    assert.equal(r.ok, false);
    assert.match(r.reason, /done:true/);
  }
});

test("空摘要/纯空白摘要不得标已分析（普查 #11/#12 根因）", (t) => {
  const root = mkRoot(t);
  for (const summary of ["", "   ", undefined]) {
    const r = verifyReadRegistration(root, ITEM, { answer: { ...good, summary } });
    assert.equal(r.ok, false);
    assert.match(r.reason, /摘要为空/);
  }
});

test("回执 itemId 失配 → 拒登记；未声明 itemId 不强制", (t) => {
  const root = mkRoot(t);
  assert.equal(verifyReadRegistration(root, ITEM, { answer: { ...good, itemId: "M-002" } }).ok, false);
  const { itemId, ...noId } = good;
  assert.equal(verifyReadRegistration(root, ITEM, { answer: noId }).ok, true);
});

test("未声明解析产物指针（会话链）→ 只验回执与摘要，不要求凭空造指针", (t) => {
  const root = mkRoot(t);
  assert.equal(verifyReadRegistration(root, ITEM, { answer: good }).ok, true);
  assert.equal(verifyReadRegistration(root, ITEM, { answer: good, files: [] }).ok, true);
});

test("指针不在盘/空文件/越出项目根 → 拒登记；坏件明细有界（取样 5＋另有 N 件）", (t) => {
  const root = mkRoot(t);
  putParsed(root, "extracted/x/l1_text/empty.md", "");
  const files = [
    { rel: "extracted/x/l1_text/missing.md" },
    { rel: "extracted/x/l1_text/empty.md" },
    { rel: "../逃逸.md" },
    ...Array.from({ length: 4 }, (_, i) => ({ rel: `extracted/x/l1_text/缺${i}.md` })),
  ];
  const r = verifyReadRegistration(root, ITEM, { answer: good, files });
  assert.equal(r.ok, false);
  assert.match(r.reason, /不在盘/);
  assert.match(r.reason, /空文件/);
  assert.match(r.reason, /越出项目根/);
  assert.match(r.reason, /另有 2 件/); // 7 坏件取样 5
  assert.ok(r.reason.length < 400, `reason 有界：${r.reason.length}`);
});

test("P1 sidecar 合流：l2 有 parser_version/confidence 才带；l2 缺/坏/非解析件路径不编造", (t) => {
  const root = mkRoot(t);
  putParsed(root, "extracted/jiesuan/l1_text/a.pdf.md");
  putParsed(root, "extracted/jiesuan/l2_struct/a.pdf.json", JSON.stringify({ parse: { parser_version: "mineru@2.5", pages: 12, tables: 3 }, confidence: 0.93 }));
  putParsed(root, "extracted/jiesuan/l1_text/b.pdf.md"); // 无 l2
  putParsed(root, "extracted/jiesuan/l1_text/c.pdf.md");
  putParsed(root, "extracted/jiesuan/l2_struct/c.pdf.json", "{broken"); // 坏 l2
  putParsed(root, "资料/台账.xlsx", "fake");
  const files = [
    { rel: "extracted/jiesuan/l1_text/a.pdf.md" },
    { rel: "extracted/jiesuan/l1_text/b.pdf.md" },
    { rel: "extracted/jiesuan/l1_text/c.pdf.md" },
    { rel: "资料/台账.xlsx" },
  ];
  const r = verifyReadRegistration(root, ITEM, { answer: good, files });
  assert.equal(r.ok, true);
  assert.deepEqual(r.parser, [{ file: "extracted/jiesuan/l1_text/a.pdf.md", parser_version: "mineru@2.5", pages: 12, tables: 3, confidence: 0.93 }]);
  const none = verifyReadRegistration(root, ITEM, { answer: good, files: [{ rel: "extracted/jiesuan/l1_text/b.pdf.md" }] });
  assert.equal(none.ok, true);
  assert.equal(none.parser, undefined, "无 sidecar 不带 parser 字段（不编造）");
});

test("parserMetaForFiles：同原件多路径去重、反斜杠归一、字符串/对象两种指针形态", (t) => {
  const root = mkRoot(t);
  putParsed(root, "extracted/jiesuan/l1_text/a.pdf.md");
  putParsed(root, "extracted/jiesuan/l2_struct/a.pdf.json", JSON.stringify({ confidence: 0.8 }));
  const out = parserMetaForFiles(root, [
    { rel: "extracted\\jiesuan\\l1_text\\a.pdf.md" },
    "extracted/jiesuan/l1_text/a.pdf.md",
    "extracted/jiesuan/spans/a.pdf.json",
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].confidence, 0.8);
});
