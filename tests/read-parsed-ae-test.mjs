// P2a 感知工具面自测：read_parsed（定位多路径/各层/schema 失败/边界截断）＋ ae_query（只读白名单/LIMIT/无表报错）＋ read 告警软引导。
// 用法：node tests/read-parsed-ae-test.mjs（依赖 python＋duckdb——与 scripts/ae.py 同环境）
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { PY } from "../src/py-cmd.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openRun, dispatch } from "../src/host.mjs";
import { readParsed, aeQuery, makeReadTools, parserMetaForFiles } from "../src/audit-read-tools.mjs";
import { makePathGuard } from "../src/guard.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.error(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 600)}` : ""}`); }
};

const t = mkdtempSync(join(tmpdir(), "read-parsed-ae-"));

// ── 夹具：extracted/ 解析复用层 + 主清单 + ae.duckdb ──
mkdirSync(join(t, "extracted", "jiesuan", "l1_text"), { recursive: true });
mkdirSync(join(t, "extracted", "jiesuan", "l2_struct"), { recursive: true });
mkdirSync(join(t, "extracted", "laodong", "l1_text"), { recursive: true });
mkdirSync(join(t, "extracted", "laodong", "l2_struct"), { recursive: true });
mkdirSync(join(t, "extracted", "laodong", "spans"), { recursive: true });

const L1_BODY = "结算单正文。" + "数据行。".repeat(60000); // 240006 字符，供默认截断与封顶测试
writeFileSync(join(t, "extracted", "jiesuan", "l1_text", "测试结算单.pdf.md"), L1_BODY, "utf-8");
writeFileSync(join(t, "extracted", "jiesuan", "l2_struct", "测试结算单.pdf.json"), JSON.stringify({
  doc_type: "采购结算单", parties: ["甲方", "乙方"], key_dates: ["结算期间：2023年6月"], amounts: ["合计137500元"],
  parse: { engine: "paddleocr-vl", paddlex_version: "3.7.2", pages: 4, tables: 4 },
}), "utf-8");
writeFileSync(join(t, "extracted", "jiesuan", "l1_text", "坏件.pdf.md"), "坏件的 l1 正文仍可读", "utf-8");
writeFileSync(join(t, "extracted", "jiesuan", "l2_struct", "坏件.pdf.json"), "{坏 JSON", "utf-8");
writeFileSync(join(t, "extracted", "laodong", "l1_text", "带spans件.pdf.md"), "劳动合同正文", "utf-8");
writeFileSync(join(t, "extracted", "laodong", "l2_struct", "带spans件.pdf.json"), JSON.stringify({ doc_type: "劳动合同", parse: { engine: "mineru-pipeline" } }), "utf-8");
writeFileSync(join(t, "extracted", "laodong", "spans", "带spans件.pdf.json"), JSON.stringify(
  Array.from({ length: 5 }, (_, i) => ({ text: `第${i}条内容`, score: 0.9 - i * 0.1, bbox: [i, 0, 100, 20], page: i + 1 }))
), "utf-8");

// ── P0-B 夹具：runner 实落布局（层优先 extracted/l1_text|l2_struct/<子路径>/…；spans sidecar＝l2_struct/<名>.spans.json）──
mkdirSync(join(t, "extracted", "l1_text", "laodong"), { recursive: true });
mkdirSync(join(t, "extracted", "l2_struct", "laodong"), { recursive: true });
writeFileSync(join(t, "extracted", "l1_text", "laodong", "runner件B.pdf.md"), "层优先正文", "utf-8");
writeFileSync(join(t, "extracted", "l2_struct", "laodong", "runner件B.pdf.json"), JSON.stringify({
  doc_type: "劳动合同",
  parse: { engine: "mineru-hub", backend: "pipeline", pages: 6, parser_version: "mineru-hub-3.1.11:pipeline", confidence: { span_count: 188, mean_score: 0.9923, low_score_spans: 3 } },
}), "utf-8");
writeFileSync(join(t, "extracted", "l2_struct", "laodong", "runner件B.pdf.spans.json"), JSON.stringify({
  parser_version: "mineru-hub-3.1.11:pipeline", backend: "pipeline",
  spans: Array.from({ length: 7 }, (_, i) => ({ page: 1, bbox: [i, 0, 9, 9], text: `字${i}`, score: 0.99 - i * 0.01 })),
}), "utf-8");
// 只有 spans sidecar 在盘的残件（l1/l2 均缺）——定位仍应命中，读缺层如实报
writeFileSync(join(t, "extracted", "l2_struct", "laodong", "仅spans件.pdf.spans.json"), JSON.stringify([{ text: "残", score: 0.9, page: 1 }]), "utf-8");
// 域优先布局＋runner spans 命名（无 spans/ 目录，sidecar 落 l2_struct/<名>.spans.json）
writeFileSync(join(t, "extracted", "jiesuan", "l1_text", "runner件A.pdf.md"), "域优先runner正文", "utf-8");
writeFileSync(join(t, "extracted", "jiesuan", "l2_struct", "runner件A.pdf.json"), JSON.stringify({ doc_type: "结算单", parse: { engine: "mineru-pipeline", confidence: { span_count: 12, mean_score: 0.98 } } }), "utf-8");
writeFileSync(join(t, "extracted", "jiesuan", "l2_struct", "runner件A.pdf.spans.json"), JSON.stringify([{ text: "合计", score: 0.97, bbox: [0, 0, 5, 5], page: 1 }]), "utf-8");
// 同名件双布局并存 → 多件命中清单模式
writeFileSync(join(t, "extracted", "jiesuan", "l1_text", "双布局件.pdf.md"), "域优先侧", "utf-8");
writeFileSync(join(t, "extracted", "l1_text", "laodong", "双布局件.pdf.md"), "层优先侧", "utf-8");
mkdirSync(join(t, "资料清单"), { recursive: true });
writeFileSync(join(t, "资料清单", "主清单.json"), JSON.stringify({
  version: 1, nextSeq: 4, history: [],
  items: [
    { itemId: "M-001", name: "测试结算单.pdf", status: "已分析", receipts: {} },
    { itemId: "M-002", name: "采购结算单（含PO单）2份", status: "已分析",
      receipts: { analyzed: [{ files: [{ rel: "extracted/jiesuan/l1_text/测试结算单.pdf.md" }, { rel: "extracted/jiesuan/l1_text/坏件.pdf.md" }] }] } },
    { itemId: "M-003", name: "语义名资料（无路径无回执）", status: "已分析", receipts: {} },
  ],
}, null, 2), "utf-8");

mkdirSync(join(t, "analysis", "审计引擎"), { recursive: true });
const dbPath = join(t, "analysis", "审计引擎", "ae.duckdb");
{
  const script = 'import duckdb,sys\ncon=duckdb.connect(sys.argv[1])\n'
    + 'con.execute(\'create table t1 ("姓名" varchar, "金额(元)" double)\')\n'
    + 'con.execute("insert into t1 values (\'张三\', 100.0), (\'李四\', 200.0)")\n'
    + 'con.execute("create table big (i integer)")\n'
    + 'con.execute("insert into big select range from range(250)")\n'
    + 'con.execute("create table edges (src varchar, dst varchar)")\n'
    + 'con.execute("insert into edges values (\'a\',\'b\'),(\'b\',\'c\'),(\'c\',\'d\'),(\'d\',\'b\'),(\'x\',\'y\')")\ncon.close()';
  const p = spawnSync(PY.cmd, [...PY.args, "-c", script, dbPath], { encoding: "utf-8" });
  if (p.status !== 0) { console.error("夹具建库失败：", String(p.stderr).slice(0, 400)); process.exit(1); }
}

console.log("read_parsed：定位与各层读取");
{
  const run = { cwd: t };
  const byId = await readParsed(run, { doc: "M-001" });
  ok("itemId→名称即原件名→l1 读取", byId.ok === true && byId.mode === "read" && byId.layer === "l1_text" && byId.text.startsWith("结算单正文。"), JSON.stringify(byId).slice(0, 300));
  ok("itemId 输出回带 item 登记信息", byId.item?.itemId === "M-001");
  const byPath = await readParsed(run, { doc: "extracted/jiesuan/l1_text/测试结算单.pdf.md" });
  ok("解析件路径直读", byPath.ok === true && byPath.text.startsWith("结算单正文。"));
  const orig = await readParsed(run, { doc: "测试结算单.pdf" });
  ok("原件名定位（无目录）", orig.ok === true && orig.how === "文件名定位");
  const l2FromL1Path = await readParsed(run, { doc: "extracted/jiesuan/l1_text/测试结算单.pdf.md", layer: "l2_struct" });
  ok("l1 路径换算读 l2 层", l2FromL1Path.ok === true && l2FromL1Path.layer === "l2_struct" && l2FromL1Path.data?.doc_type === "采购结算单");
  ok("l2 带 parser 版本摘要（P1 字段有才带）", l2FromL1Path.parser?.parser_version === "paddleocr-vl@3.7.2" && l2FromL1Path.parser?.pages === 4, JSON.stringify(l2FromL1Path.parser));
  ok("l2 带 schema 概览", Array.isArray(l2FromL1Path.schema) && l2FromL1Path.schema.some((s) => s.key === "parties" && s.type === "array(2)"));
  const l1WithParser = await readParsed(run, { doc: "M-001", maxChars: 30 });
  ok("l1 回执也带 parser 摘要", l1WithParser.parser?.parser_version === "paddleocr-vl@3.7.2");
  const bad = await readParsed(run, { doc: "坏件.pdf", layer: "l2_struct" });
  ok("l2 坏件 schema-enforced 报错不静默", bad.ok === false && /解析失败/.test(bad.reason ?? ""), JSON.stringify(bad).slice(0, 300));
  const badSame = await readParsed(run, { doc: "坏件.pdf" });
  ok("坏 l2 不牵连 l1 读取", badSame.ok === true && badSame.text === "坏件的 l1 正文仍可读");
  const spans = await readParsed(run, { doc: "带spans件.pdf", layer: "spans" });
  ok("spans 有才返回（行数/字段）", spans.ok === true && spans.total === 5 && spans.spans[0]?.score === 0.9, JSON.stringify(spans).slice(0, 300));
  const noSpans = await readParsed(run, { doc: "测试结算单.pdf", layer: "spans" });
  ok("spans 无则如实标注（可行动）", noSpans.ok === false && /spans sidecar|未落盘/.test(noSpans.reason ?? ""), JSON.stringify(noSpans).slice(0, 300));
  // ── P0-B 路径统一：runner 实落路径（层优先布局＋spans 双约定＋parse.confidence 摘要）──
  const lf = await readParsed(run, { doc: "runner件B.pdf" });
  ok("层优先布局 basename 定位读 l1", lf.ok === true && lf.layout === "layer-first" && lf.text === "层优先正文", JSON.stringify(lf).slice(0, 300));
  const lfSpans = await readParsed(run, { doc: "runner件B.pdf", layer: "spans" });
  ok("层优先 spans sidecar 可读（l2_struct/<名>.spans.json）", lfSpans.ok === true && lfSpans.total === 7 && lfSpans.file.endsWith("runner件B.pdf.spans.json"), JSON.stringify(lfSpans).slice(0, 300));
  ok("置信度摘要取自 parse.confidence（runner 实落口径）", lfSpans.parser?.confidence?.span_count === 188 && lfSpans.parser?.parser_version === "mineru-hub-3.1.11:pipeline", JSON.stringify(lfSpans.parser));
  const lfByPath = await readParsed(run, { doc: "extracted/l1_text/laodong/runner件B.pdf.md", layer: "l2_struct" });
  ok("层优先 l1 路径换算读 l2", lfByPath.ok === true && lfByPath.data?.doc_type === "劳动合同", JSON.stringify(lfByPath).slice(0, 300));
  const lfBySpansPath = await readParsed(run, { doc: "extracted/l2_struct/laodong/runner件B.pdf.spans.json" });
  ok("spans sidecar 路径反查原件名（剥 .spans.json 双后缀）", lfBySpansPath.ok === true && lfBySpansPath.origBase === "runner件B.pdf" && lfBySpansPath.text === "层优先正文", JSON.stringify(lfBySpansPath).slice(0, 300));
  const onlySpans = await readParsed(run, { doc: "仅spans件.pdf", layer: "spans" });
  ok("仅 spans 在盘的残件也定位（sidecar 即候选）", onlySpans.ok === true && onlySpans.total === 1, JSON.stringify(onlySpans).slice(0, 300));
  const onlySpansL1 = await readParsed(run, { doc: "仅spans件.pdf" });
  ok("残件读缺层如实报（现有层 spans）", onlySpansL1.ok === false && /现有层：spans/.test(onlySpansL1.reason ?? ""), JSON.stringify(onlySpansL1).slice(0, 300));
  const dfRunner = await readParsed(run, { doc: "runner件A.pdf", layer: "spans" });
  ok("域优先无 spans/ 目录→换算 l2_struct/<名>.spans.json", dfRunner.ok === true && dfRunner.total === 1 && dfRunner.spans?.[0]?.text === "合计", JSON.stringify(dfRunner).slice(0, 300));
  ok("域优先 runner 置信度摘要（parse.confidence）", dfRunner.parser?.confidence?.mean_score === 0.98, JSON.stringify(dfRunner.parser));
  const dual = await readParsed(run, { doc: "双布局件.pdf" });
  ok("同名双布局并存→清单模式不静默采样", dual.ok === true && dual.mode === "list" && dual.matched?.length === 2, JSON.stringify(dual).slice(0, 400));
  const pm = parserMetaForFiles(t, ["extracted/l2_struct/laodong/runner件B.pdf.spans.json", "extracted\\l1_text\\laodong\\runner件B.pdf.md"]);
  ok("parserMetaForFiles 层优先＋反斜杠＋双指针去重（C6 合流）", pm.length === 1 && pm[0].confidence?.span_count === 188, JSON.stringify(pm).slice(0, 300));
  const multi = await readParsed(run, { doc: "M-002" });
  ok("多件命中走清单模式（不静默采样）", multi.ok === true && multi.mode === "list" && multi.matched?.length === 2 && /指到具体一件/.test(multi.note ?? ""), JSON.stringify(multi).slice(0, 400));
  const sem = await readParsed(run, { doc: "M-003" });
  ok("语义名无解析件如实报错带改法", sem.ok === false && /未定位到解析件/.test(sem.reason ?? ""));
  const unknown = await readParsed(run, { doc: "M-099" });
  ok("未知 itemId 报错", unknown.ok === false && /未知 itemId/.test(unknown.reason ?? ""));
  const noDoc = await readParsed(run, {});
  ok("缺 doc 报错", noDoc.ok === false && /缺 doc/.test(noDoc.reason ?? ""));
  const escape = await readParsed(run, { doc: "../outside/x.pdf" });
  ok("越出项目根拒绝", escape.ok === false && /越出项目根/.test(escape.reason ?? ""));
  const forbidden = await readParsed(run, { doc: "/benchmark/x.pdf" });
  ok("禁区路径过禁读闸（guard 语义一致）", forbidden.ok === false && /禁读/.test(forbidden.reason ?? ""));
  const tr = await readParsed(run, { doc: "M-001", maxChars: 100 });
  ok("l1 截断有界＋注明另有 N 字符", tr.truncated === true && tr.returned === 100 && tr.chars === L1_BODY.length && /另有 \d+ 字符/.test(tr.note ?? ""), JSON.stringify(tr.note));
  const capped = await readParsed(run, { doc: "M-001", maxChars: 999999 });
  ok("maxChars 封顶 200000", capped.truncated === true && capped.returned === 200000);
  const badLayer = await readParsed(run, { doc: "M-001", layer: "l3" });
  ok("layer 非法报错", badLayer.ok === false && /layer/.test(badLayer.reason ?? ""));
}

console.log("ae_query：只读白名单/LIMIT/报错可行动");
{
  const run = { cwd: t };
  const listR = await aeQuery(run, {});
  ok("无 sql=表清单＋列名＋行数", listR.ok === true && listR.mode === "list" && listR.tables?.length === 3 && (listR.tables.find((x) => x.table === "t1")?.columns ?? []).includes("姓名"), JSON.stringify(listR).slice(0, 400));
  const q = await aeQuery(run, { sql: 'select "姓名" from t1 order by "金额(元)"' });
  ok("SELECT 中文列名查询", q.ok === true && q.rows?.length === 2 && q.rows[0][0] === "张三", JSON.stringify(q).slice(0, 300));
  const withQ = await aeQuery(run, { sql: "with s as (select 1 as x) select sum(x) from s" });
  ok("WITH 白名单放行", withQ.ok === true && withQ.rows?.[0]?.[0] === 1, JSON.stringify(withQ).slice(0, 200));
  // ── P0-B WITH RECURSIVE 冒烟（P2 GraphRAG 图遍历前置实证）：ae_query 把查询包裹成
  //    select * from (WITH RECURSIVE …) _ae_q limit N——子查询内 CTE 语法 DuckDB 2.0.0 实测可行 ──
  const rec = await aeQuery(run, { sql: "WITH RECURSIVE reach(node) AS (SELECT 'a' UNION SELECT e.dst FROM edges e JOIN reach r ON e.src=r.node) SELECT node FROM reach ORDER BY node" });
  ok("WITH RECURSIVE 子查询包裹可行（UNION 去重，环图终止）", rec.ok === true && rec.rows?.map((r) => r[0]).join("") === "abcd", JSON.stringify(rec).slice(0, 300));
  const recAll = await aeQuery(run, { sql: "WITH RECURSIVE reach(node, depth) AS (SELECT 'a', 0 UNION ALL SELECT e.dst, r.depth+1 FROM edges e JOIN reach r ON e.src=r.node WHERE r.depth < 3) SELECT node, depth FROM reach" });
  ok("UNION ALL＋深度护栏可行（depth<3 截断环）", recAll.ok === true && recAll.rowCount === 4, JSON.stringify(recAll).slice(0, 300));
  const recPath = await aeQuery(run, { sql: "WITH RECURSIVE reach(node, path) AS (SELECT 'a', ['a'] UNION ALL SELECT e.dst, list_append(r.path, e.dst) FROM edges e JOIN reach r ON e.src=r.node WHERE NOT list_contains(r.path, e.dst)) SELECT node, path FROM reach ORDER BY len(path)" });
  ok("路径数组环护栏可行（list_contains/list_append）", recPath.ok === true && recPath.rowCount === 4 && recPath.rows?.at(-1)?.[0] === "d", JSON.stringify(recPath).slice(0, 300));
  const recBig = await aeQuery(run, { sql: "WITH RECURSIVE cnt(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM cnt WHERE i<250) SELECT i FROM cnt", limit: 5 });
  ok("WITH RECURSIVE 截断路径 count(*) 子查询包裹可行", recBig.ok === true && recBig.rowCount === 250 && recBig.returned === 5 && recBig.truncated === true, JSON.stringify(recBig).slice(0, 300));
  const big = await aeQuery(run, { sql: "select i from big order by i" });
  ok("默认 LIMIT 50＋另有 N 行（精确总数）", big.truncated === true && big.returned === 50 && big.rowCount === 250 && big.more === "另有 200 行", JSON.stringify(big).slice(0, 200));
  const lim = await aeQuery(run, { sql: "select i from big order by i", limit: 3 });
  ok("自定义 limit 生效", lim.returned === 3 && lim.truncated === true && lim.rowCount === 250);
  const capped = await aeQuery(run, { sql: "select i from big order by i", limit: 999 });
  ok("limit 封顶 200", capped.returned === 200 && capped.rowCount === 250);
  const show = await aeQuery(run, { sql: "show tables" });
  ok("SHOW TABLES 白名单放行", show.ok === true && show.rows?.length === 3, JSON.stringify(show).slice(0, 200));
  const desc = await aeQuery(run, { sql: "describe t1" });
  ok("DESCRIBE 白名单放行", desc.ok === true && desc.rows?.length === 2, JSON.stringify(desc).slice(0, 200));
  const ddl = await aeQuery(run, { sql: "drop table t1" });
  ok("DDL 拒绝（白名单）", ddl.ok === false && /白名单/.test(ddl.reason ?? ""));
  const dml = await aeQuery(run, { sql: "insert into t1 values ('x', 1)" });
  ok("DML 拒绝（白名单）", dml.ok === false && /白名单/.test(dml.reason ?? ""));
  const multiStmt = await aeQuery(run, { sql: "select 1; select 2" });
  ok("多语句拒绝", multiStmt.ok === false && /单条/.test(multiStmt.reason ?? ""));
  const comment = await aeQuery(run, { sql: "-- 注释\nselect 1 as x" });
  ok("头注释剥离后放行", comment.ok === true && comment.rows?.[0]?.[0] === 1, JSON.stringify(comment).slice(0, 200));
  const wInsert = await aeQuery(run, { sql: "with t as (select 1) insert into t1 select * from t" });
  ok("WITH…INSERT 物理层只读拒绝（fail-closed）", wInsert.ok === false, JSON.stringify(wInsert).slice(0, 300));
  const noTable = await aeQuery(run, { sql: "select * from 不存在的表" });
  ok("表不存在→附现有表清单（可行动）", noTable.ok === false && /现有表/.test(noTable.reason ?? "") && /t1/.test(noTable.reason ?? ""), JSON.stringify(noTable).slice(0, 400));
  const forbidden = await aeQuery(run, { sql: "select * from read_csv('/benchmark/x.csv')" });
  ok("SQL 串含禁区路径过闸", forbidden.ok === false && /禁读/.test(forbidden.reason ?? ""));
}
{
  const t2 = mkdtempSync(join(tmpdir(), "read-parsed-ae2-"));
  const noDb = await aeQuery({ cwd: t2 }, { sql: "select 1" });
  ok("库不存在→提示先 ingest", noDb.ok === false && /引擎库不存在/.test(noDb.reason ?? "") && /ingest/.test(noDb.reason ?? ""), JSON.stringify(noDb).slice(0, 300));
  rmSync(t2, { recursive: true, force: true });
}

console.log("read 告警软引导（非提取岗读原始 PDF）");
{
  const g = makePathGuard();
  const beforeTool = g.hooks[0].handlers.beforeTool;
  const apiOf = (instructions) => ({ agent: async () => ({ instructions }) });
  const capture = async (header, path) => {
    const warns = [];
    const orig = console.warn;
    console.warn = (m) => warns.push(String(m));
    try {
      const r = await beforeTool({ name: "read", arguments: { path } }, apiOf(header), {});
      return { warns, r };
    } finally { console.warn = orig; }
  };
  const ba = await capture("[agent: business-analyst | dispatch: r1]\n正文", "资料/原件.pdf");
  ok("非提取岗 read PDF→console.warn 引导（不硬拦）", ba.warns.length === 1 && ba.warns[0].includes("read_parsed") && ba.r === undefined, JSON.stringify(ba));
  const de = await capture("[agent: doc-extractor | dispatch: r2]\n正文", "资料/原件.pdf");
  ok("提取岗豁免（读原件是本职）", de.warns.length === 0 && de.r === undefined);
  const md = await capture("[agent: business-analyst | dispatch: r3]\n正文", "extracted/jiesuan/l1_text/测试结算单.pdf.md");
  ok("读解析文本（.md）不告警", md.warns.length === 0);
  const blocked = await capture("[agent: business-analyst | dispatch: r4]\n正文", "/benchmark/secret.pdf");
  ok("禁区路径仍硬拦且不引导", blocked.r?.block !== undefined && blocked.warns.length === 0, JSON.stringify(blocked));
}

console.log("装配与端到端（真 Harness＋faux 模型）");
{
  const tools = makeReadTools({ cwd: t });
  const names = tools.map((x) => x.name);
  ok("makeReadTools 含四件（全 lane 同源）", names.includes("read_parsed") && names.includes("ae_query") && names.includes("xlsx_read") && names.includes("search_files"), JSON.stringify(names));
}
{
  function scripted(calls, log) {
    const record = (context) => log.push(JSON.stringify(context.messages.at(-1) ?? null));
    const steps = calls.map(([name, args], i) => (context) => {
      if (i > 0) record(context);
      return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
    });
    steps.push((context) => { record(context); return fauxAssistantMessage([fauxText("完成。")]); });
    return steps;
  }
  const runAgent = async (agent, calls) => {
    const faux = fauxProvider({
      provider: "default", tokensPerSecond: 100000,
      models: [
        { id: "qwen-max", contextWindow: 256000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
        { id: "deepseek-reasoner", contextWindow: 128000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      ],
    });
    const log = [];
    const warns = [];
    const origWarn = console.warn;
    console.warn = (m) => { warns.push(String(m)); };
    let settled;
    try {
      faux.setResponses(scripted(calls, log));
      const models = createModels();
      models.setProvider(faux.provider);
      const run = await openRun(join(t, "run-ba"), { cwd: t, models, mcp: false });
      settled = await dispatch(run, agent, "测试：按脚本调用感知工具。", { requestId: "read-parsed-ae:ba" });
      await run.close();
      await run.harness.close(run.ctx);
    } finally { console.warn = origWarn; }
    return { settled, log, warns };
  };
  const { settled, log, warns } = await runAgent("business-analyst", [
    ["read_parsed", { doc: "M-001", maxChars: 50 }],
    ["ae_query", { sql: "select count(*) from t1" }],
    ["read", { path: "extracted/jiesuan/l1_text/测试结算单.pdf.md" }],
  ]);
  ok("派发完成", settled.status === "done");
  const answered = (s) => s && !s.includes("is not available") && !s.includes("Tool call blocked") && !s.includes('"content":[]');
  ok("read_parsed 会话内可用且回执（registry 装配实证）", answered(log[0] ?? "") && (log[0] ?? "").includes("结算单正文"), (log[0] ?? "").slice(0, 300));
  ok("ae_query 会话内可用且回执", answered(log[1] ?? "") && (log[1] ?? "").includes("rowCount"), (log[1] ?? "").slice(0, 300));
  ok("read 解析文本（.md）不触发 PDF 告警", !warns.some((w) => w.includes("read 原始 PDF")), JSON.stringify(warns.filter((w) => w.includes("read 原始 PDF"))));
}

rmSync(t, { recursive: true, force: true });
console.log(`\nread-parsed-ae-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
