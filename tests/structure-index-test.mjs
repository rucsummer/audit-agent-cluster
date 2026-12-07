// P1-b 结构索引层自测：read_parsed layer=structure（两布局定位/有界返回/坏件拒收/缺层如实报/清单模式）。
// 用法：node tests/structure-index-test.mjs（纯夹具，零模型零网络零 duckdb）
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readParsed } from "../src/audit-read-tools.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 600)}` : ""}`); }
};

const t = mkdtempSync(join(tmpdir(), "structure-index-"));
const run = { cwd: t };
const W = (rel, data) => {
  const p = join(t, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, typeof data === "string" ? data : JSON.stringify(data), "utf-8");
};

const node = (i, over = {}) => ({
  id: `h${String(i).padStart(3, "0")}`, text: `第${i}节 标题${i}`, level: 2, level_basis: "numbering:第X节",
  signal: "title_block", page_start: i, page_end: i + 1, char_start: i * 100, char_end: (i + 1) * 100,
  confidence: 0.95, ocr_score: 0.95, ...over,
});
const struct = (nodes, toc = null) => ({
  schema: "structure-index/v1", source: "mineru-middle-json",
  parser_version: "mineru-hub-3.1.11:pipeline", backend: "pipeline",
  page_count: 20, nodes, toc,
  stats: { node_count: nodes.length, toc_entry_count: toc?.entries?.length ?? 0, low_confidence_nodes: 0, signals: { title_block: nodes.length } },
});

// ── 夹具：层优先（runner 实落约定 extracted/structure/<子路径>/<名>.json）──
W("extracted/l1_text/laodong/甲件.pdf.md", "# 甲件\n## 第一节 总则\n正文。\n");
W("extracted/l2_struct/laodong/甲件.pdf.json", { doc_type: "夹具", parse: { engine: "mineru-hub", backend: "pipeline", parser_version: "mineru-hub-3.1.11:pipeline", confidence: { span_count: 9, mean_score: 0.99 } } });
W("extracted/structure/laodong/甲件.pdf.json", struct(
  [node(1, { level: 1, text: "甲件", in_toc: true }), node(2), node(3, { confidence: 0.44, text: "误读标题" })],
  { pages: [2], entries: [{ text: "第一节 总则", page_hint: 3, page: 2, confidence: 0.9, numbering: "第X节", raw: "第一节 总则..3" }] }));
// 域优先布局同认
W("extracted/jiesuan/l1_text/乙件.pdf.md", "乙件正文");
W("extracted/jiesuan/structure/乙件.pdf.json", struct([node(1)]));
// 坏件 / 形态异常 / 空索引
W("extracted/l1_text/laodong/坏构件事.pdf.md", "坏构件事 l1 仍可读");
W("extracted/structure/laodong/坏构件事.pdf.json", "{坏 JSON");
W("extracted/l1_text/laodong/数组构件事.pdf.md", "数组构件事正文");
W("extracted/structure/laodong/数组构件事.pdf.json", [1, 2]);
W("extracted/l1_text/laodong/空构件事.pdf.md", "空构件事正文");
W("extracted/structure/laodong/空构件事.pdf.json", struct([]));
// 超限件：350 节点＋80 目录条＋超长标题
W("extracted/l1_text/laodong/超限件.pdf.md", "超限件正文");
W("extracted/structure/laodong/超限件.pdf.json", struct(
  Array.from({ length: 350 }, (_, i) => node(i + 1, i === 0 ? { text: "长".repeat(200) } : {})),
  { pages: [1], entries: Array.from({ length: 80 }, (_, i) => ({ text: `条目${i}`, page_hint: i + 1, page: 1, confidence: 0.9 })) }));
// 仅 structure 在盘的残件
W("extracted/structure/laodong/仅构件事.pdf.json", struct([node(1)]));
// 无 structure 的旧解析件
W("extracted/l1_text/laodong/旧件.pdf.md", "旧件正文（无结构索引层）");
// 双布局同名件（一侧有 structure）
W("extracted/jiesuan/l1_text/双布局件.pdf.md", "域优先侧");
W("extracted/l1_text/laodong/双布局件.pdf.md", "层优先侧");
W("extracted/structure/laodong/双布局件.pdf.json", struct([node(1)]));

console.log("read_parsed layer=structure：定位与读取");
{
  const a = await readParsed(run, { doc: "甲件.pdf", layer: "structure" });
  ok("层优先 basename 定位读 structure", a.ok === true && a.layout === "layer-first" && a.file === "extracted/structure/laodong/甲件.pdf.json", JSON.stringify(a).slice(0, 300));
  ok("节点字段齐（层级/页范围/字符区间/置信度）", a.nodes?.length === 3 && a.nodes[1].level === 2 && a.nodes[1].page_start === 2 && a.nodes[1].char_end === 300 && a.nodes[1].confidence === 0.95, JSON.stringify(a.nodes?.[1]));
  ok("OCR 误读节点低置信度原样携带", a.nodes[2].text === "误读标题" && a.nodes[2].confidence === 0.44);
  ok("in_toc 有才带", a.nodes[0].in_toc === true && a.nodes[1].in_toc === undefined);
  ok("toc 返回（pages/entries/page_hint）", a.toc?.entries_total === 1 && a.toc.entries[0].page_hint === 3 && a.toc.pages?.[0] === 2);
  ok("schema/source/stats 回带", a.schema === "structure-index/v1" && a.source === "mineru-middle-json" && a.stats?.node_count === 3);
  ok("parser 摘要不受影响（parse.confidence 口径）", a.parser?.confidence?.span_count === 9 && a.parser?.parser_version === "mineru-hub-3.1.11:pipeline", JSON.stringify(a.parser));

  const byPath = await readParsed(run, { doc: "extracted/structure/laodong/甲件.pdf.json" });
  ok("structure 路径直读（默认 l1）换算原件名", byPath.ok === true && byPath.origBase === "甲件.pdf" && byPath.text.startsWith("# 甲件"), JSON.stringify(byPath).slice(0, 300));
  const byPathS = await readParsed(run, { doc: "extracted/structure/laodong/甲件.pdf.json", layer: "structure" });
  ok("structure 路径→structure 层", byPathS.ok === true && byPathS.node_total === 3);
  const l2FromS = await readParsed(run, { doc: "extracted/structure/laodong/甲件.pdf.json", layer: "l2_struct" });
  ok("structure 路径换算读 l2", l2FromS.ok === true && l2FromS.data?.doc_type === "夹具");

  const b = await readParsed(run, { doc: "乙件.pdf", layer: "structure" });
  ok("域优先 structure 同认", b.ok === true && b.file === "extracted/jiesuan/structure/乙件.pdf.json" && b.node_total === 1, JSON.stringify(b).slice(0, 300));

  const old = await readParsed(run, { doc: "旧件.pdf", layer: "structure" });
  ok("旧解析件缺层如实报（可行动提示）", old.ok === false && /结构索引 sidecar/.test(old.reason ?? "") && /现有层：l1_text/.test(old.reason ?? ""), JSON.stringify(old).slice(0, 300));

  const bad = await readParsed(run, { doc: "坏构件事.pdf", layer: "structure" });
  ok("坏 JSON schema-enforced 拒收", bad.ok === false && /JSON 解析失败/.test(bad.reason ?? ""));
  const badL1 = await readParsed(run, { doc: "坏构件事.pdf" });
  ok("坏 structure 不牵连 l1", badL1.ok === true && badL1.text === "坏构件事 l1 仍可读");
  const arr = await readParsed(run, { doc: "数组构件事.pdf", layer: "structure" });
  ok("数组形态拒收", arr.ok === false && /形态异常/.test(arr.reason ?? ""));

  const empty = await readParsed(run, { doc: "空构件事.pdf", layer: "structure" });
  ok("空索引诚实返回（空≠缺）", empty.ok === true && empty.node_total === 0 && /未发现标题结构/.test(empty.empty_note ?? ""), JSON.stringify(empty).slice(0, 300));

  const big = await readParsed(run, { doc: "超限件.pdf", layer: "structure" });
  ok("节点封顶 300＋注明另有 N 条", big.ok === true && big.node_total === 350 && big.returned === 300 && big.truncated === true && /另有 50 节点/.test(big.note ?? ""), JSON.stringify({ t: big.node_total, r: big.returned, n: big.note }));
  ok("目录封顶 60＋注明另有 N 条", big.toc.entries_total === 80 && big.toc.entries.length === 60 && /另有 20 条/.test(big.toc.note ?? ""));
  ok("超长标题截断有界", big.nodes[0].text.length < 200 && /另有 80 字符/.test(big.nodes[0].text));

  const only = await readParsed(run, { doc: "仅构件事.pdf", layer: "structure" });
  ok("仅 structure 在盘的残件也定位", only.ok === true && only.node_total === 1, JSON.stringify(only).slice(0, 300));
  const onlyL1 = await readParsed(run, { doc: "仅构件事.pdf" });
  ok("残件读缺 l1 如实报（现有层 structure）", onlyL1.ok === false && /现有层：structure/.test(onlyL1.reason ?? ""));

  const dual = await readParsed(run, { doc: "双布局件.pdf", layer: "structure" });
  ok("双布局清单模式列 structure 可用性", dual.ok === true && dual.mode === "list" && dual.matched?.length === 2
    && dual.matched.some((m) => m.layers.structure?.file === "extracted/structure/laodong/双布局件.pdf.json")
    && dual.matched.some((m) => m.layers.structure === null), JSON.stringify(dual).slice(0, 500));

  const badLayer = await readParsed(run, { doc: "甲件.pdf", layer: "struct" });
  ok("未知层报错列全四层", badLayer.ok === false && /l1_text \/ l2_struct \/ spans \/ structure/.test(badLayer.reason ?? ""));
}

rmSync(t, { recursive: true, force: true });
console.log(`\nstructure-index-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);