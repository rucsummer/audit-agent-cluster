import test from "node:test";
import { PY } from "../src/py-cmd.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, copyFileSync, readdirSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writePack } from "../src/material-pack.mjs";
import { TOOLS_DIR } from "../src/discipline-gates.mjs";

const issueId = "ISS-ASSEMBLY";
const assembler = join(import.meta.dirname, "../scripts/assemble-wp.mjs");
const py = (script, args = [], input) => {
  const result = spawnSync(PY.cmd, [...PY.args, "-B", ...script, ...args], { input, encoding: "utf-8", timeout: 30_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout.trim();
};
function fixture(t, tables = [{ name: "原始记录", rows: [["A1", 1000], ["A2", 2000]] }]) {
  const root = mkdtempSync(join(import.meta.dirname, "xlsx-assembly-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "source.txt"), "自测完整原始资料，仅用于夹具");
  writePack(root, issueId, { programId: "P01", revision: 1, facts: "自测合同保证金核对后发现登记差异。", evidence: [{ file: "source.txt" }], details: tables.map((table) => ({ table: table.name, rows: table.rows.length, columns: ["编号", "金额"] })), trail: [{ read: "source.txt 第1页", conclusion: "已核对全量原始记录并保留行级明细。" }] }, tables.flatMap((table) => table.rows.map(([编号, 金额]) => ({ table: table.name, 编号, 金额 }))));
  const directory = join(root, "analysis", "底稿");
  mkdirSync(directory, { recursive: true });
  const paper = join(directory, `底稿_${issueId}_保证金.xlsx`);
  const spec = { out: paper, sheets: tables.map((table, index) => ({ name: index ? `核对主题${index + 1}` : "核对明细", group: `主题${index + 1}`, note: "来源：source.txt第1页；期间：2026年1月；原始记录全量", sections: [
    { zone: "A", title: table.name, headers: ["编号", "金额"], rows: table.rows },
    { zone: "B", title: "登记对照", headers: ["核对过程"], rows: [["逐行对照原始记录与保证金登记"]] },
    { zone: "C", title: "结论依据", headers: ["证据结论"], rows: [["原始合同与登记记录存在差异"]] },
  ] })) };
  py([join(TOOLS_DIR, "xlsx_workpaper.py"), "-"], [], JSON.stringify(spec));
  const history = join(root, "working_papers");
  mkdirSync(history);
  const historicalFile = join(history, `WP-${issueId}.md`), historicalBytes = Buffer.from("历史材料只读，不受 Excel 装配影响。\n");
  writeFileSync(historicalFile, historicalBytes);
  const sourceFiles = [join(root, "source.txt"), join(root, "materials", issueId, "manifest.json"), join(root, "materials", issueId, "detail.jsonl"), historicalFile];
  const original = sourceFiles.map((file) => readFileSync(file));
  const run = (validate = false) => {
    const result = spawnSync(process.execPath, [assembler, "--project-root", root, "--issues", issueId, "--workpaper", paper, ...(validate ? ["--validate"] : [])], { encoding: "utf-8", timeout: 30_000 });
    assert.ifError(result.error);
    return result;
  };
  const inspect = () => JSON.parse(py(["-c", "import json,sys; from openpyxl import load_workbook; w=load_workbook(sys.argv[1]); p=json.loads(w.custom_doc_props['audit-material-tables'].value); print(json.dumps({'mapping':p,'sheets':w.sheetnames,'values':{s.title:[[(c.value,c.data_type) for c in row] for row in s.iter_rows()] for s in w.worksheets}},ensure_ascii=False)); w.close()"], [paper]));
  const mutate = (code, args = []) => py(["-c", `import json,sys; from openpyxl import load_workbook; w=load_workbook(sys.argv[1]); ${code}; w.save(sys.argv[1]); w.close()`], [paper, ...args]);
  return { root, paper, tables, run, inspect, mutate,
    assertSources: () => sourceFiles.forEach((file, index) => assert.deepEqual(readFileSync(file), original[index])),
    assertUnrelated: () => { assert.deepEqual(readFileSync(sourceFiles[0]), original[0]); assert.deepEqual(readFileSync(historicalFile), historicalBytes); },
  };
}
const ok = (result) => assert.equal(result.status, 0, result.stdout + result.stderr);
const failure = (f, result, expected) => {
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, new RegExp(issueId));
  if (expected) assert.ok((result.stdout + result.stderr).includes(expected), result.stdout + result.stderr);
};

test("两张表全部原始行物理装入底稿且索引可逆，原件不变", (t) => {
  const f = fixture(t, [{ name: "原始记录", rows: [["A1", 1000], ["A2", 2000]] }, { name: "返还记录", rows: [["B1", 3000]] }]);
  ok(f.run());
  const actual = f.inspect();
  assert.deepEqual(actual.mapping.tables.map((table) => table.table), ["原始记录", "返还记录"]);
  for (const table of actual.mapping.tables) {
    assert.deepEqual(actual.values[table.sheet].slice(2).map((row) => row.map(([value]) => value)), f.tables.find((input) => input.name === table.table).rows);
  }
  assert.ok(actual.sheets.includes("明细索引"));
  ok(f.run(true));
  f.assertSources();
});

test("声明1200行全部写入，不以50行样本代替", (t) => {
  const rows = Array.from({ length: 1200 }, (_, i) => [`A${i + 1}`, i + 1]);
  const f = fixture(t, [{ name: "原始记录", rows }]);
  ok(f.run());
  const actual = f.inspect(), table = actual.mapping.tables[0];
  assert.equal(table.rows, 1200);
  assert.equal(actual.values[table.sheet].length, 1202);
  assert.deepEqual(actual.values[table.sheet][1201].map(([value]) => value), ["A1200", 1200]);
  ok(f.run(true));
});

test("长表名、非法sheet字符与大小写碰名保留完整可逆表名", (t) => {
  const names = ["保证金/原始记录：" + "长表名".repeat(20), "Name", "NAME", "__proto__"];
  const f = fixture(t, names.map((name, i) => ({ name, rows: [[`K${i}`, i + 1]] })));
  ok(f.run());
  const actual = f.inspect();
  assert.deepEqual(actual.mapping.tables.map((table) => table.table), names);
  const namesInWorkbook = actual.mapping.tables.map((table) => table.sheet);
  assert.equal(new Set(namesInWorkbook.map((name) => name.toLowerCase())).size, 4);
  assert.ok(namesInWorkbook.every((name) => name.length <= 31 && !/[\[\]:*?/\\]/.test(name)));
  ok(f.run(true));
  f.assertSources();
});

test("等号原文、换行与重复行原样保留且不转公式", (t) => {
  const rows = [["=1+1\n原始第二行", 1000], ["重复", 2000], ["重复", 2000]];
  const f = fixture(t, [{ name: "原始记录", rows }]);
  ok(f.run());
  const actual = f.inspect(), sheet = actual.mapping.tables[0].sheet;
  assert.deepEqual(actual.values[sheet].slice(2).map((row) => row.map(([value]) => value)), rows);
  assert.equal(actual.values[sheet][2][0][1], "s");
  ok(f.run(true));
});

for (const [label, mutation, expected] of [
  ["缺表", "p=json.loads(w.custom_doc_props['audit-material-tables'].value); w.remove(w[p['tables'][0]['sheet']])", "原始记录"],
  ["零行", "p=json.loads(w.custom_doc_props['audit-material-tables'].value); s=w[p['tables'][0]['sheet']]; s.delete_rows(3,s.max_row)", "原始记录"],
  ["少一行", "p=json.loads(w.custom_doc_props['audit-material-tables'].value); w[p['tables'][0]['sheet']].delete_rows(4)", "原始记录"],
  ["原值被改", "p=json.loads(w.custom_doc_props['audit-material-tables'].value); w[p['tables'][0]['sheet']]['B3']=999", "原始记录"],
  ["类型被改", "p=json.loads(w.custom_doc_props['audit-material-tables'].value); w[p['tables'][0]['sheet']]['B3']='1000'", "原始记录"],
  ["缺映射", "del w.custom_doc_props['audit-material-tables']", "映射"],
  ["臆造明细表", "w.create_sheet('全量明细—未声明表')", "未声明表"],
  ["A区与全量冲突", "w.worksheets[0]['B5']=999", "原始记录"],
]) {
  test(`回验拒绝${label}，不修补或覆写坏件`, (t) => {
    const f = fixture(t);
    ok(f.run());
    f.mutate(mutation);
    const before = readFileSync(f.paper);
    failure(f, f.run(true), expected);
    assert.deepEqual(readFileSync(f.paper), before);
    f.assertSources();
  });
}

test("装配前A区只给一行样本即失败，原底稿与素材不变", (t) => {
  const f = fixture(t);
  f.mutate("w.worksheets[0]['A6']=None; w.worksheets[0]['B6']=None");
  const before = readFileSync(f.paper);
  failure(f, f.run(), "原始记录");
  assert.deepEqual(readFileSync(f.paper), before);
  f.assertSources();
});

test("装配重跑不重复加sheet，产物通过全量回验", (t) => {
  const f = fixture(t);
  ok(f.run());
  const first = f.inspect();
  ok(f.run());
  assert.deepEqual(f.inspect().mapping, first.mapping);
  assert.deepEqual(f.inspect().sheets, first.sheets);
  ok(f.run(true));
  f.assertSources();
});

test("历史Markdown不是装配入口，不改旧件", (t) => {
  const f = fixture(t);
  const old = join(f.root, "working_papers");
  mkdirSync(old, { recursive: true });
  const file = join(old, `WP-${issueId}.md`), body = "# 历史底稿\n\n原始内容保持只读。\n";
  writeFileSync(file, body);
  const result = spawnSync(process.execPath, [assembler, "--project-root", f.root, "--issues", issueId, "--workpaper", file], { encoding: "utf-8", timeout: 30_000 });
  failure(f, result, "xlsx");
  assert.equal(readFileSync(file, "utf-8"), body);
});

const detailPath = (f) => join(f.root, "materials", issueId, "detail.jsonl");

test("manifest 每张原表都须在某个 A 区全量出现，漏抄整张表即失败", (t) => {
  const f = fixture(t, [{ name: "原始记录", rows: [["A1", 1000]] }, { name: "返还记录", rows: [["B1", 3000]] }]);
  const spec = { out: f.paper, sheets: [{ name: "核对明细", group: "主题1", note: "来源：source.txt第1页；期间：2026年1月；原始记录全量", sections: [
    { zone: "A", title: "原始记录", headers: ["编号", "金额"], rows: [["A1", 1000]] },
    { zone: "B", title: "登记对照", headers: ["核对过程"], rows: [["逐行对照原始记录与保证金登记"]] },
    { zone: "C", title: "结论依据", headers: ["证据结论"], rows: [["原始合同与登记记录存在差异"]] },
  ] }] };
  py([join(TOOLS_DIR, "xlsx_workpaper.py"), "-"], [], JSON.stringify(spec));
  failure(f, f.run(), "返还记录");
});

test("装配失败按责任分类：底稿质量、素材包、执行故障", async (t) => {
  const { assembleWorkpaper } = await import("../scripts/assemble-wp.mjs");
  const f = fixture(t);
  f.mutate("w.worksheets[0].title='Sheet1'");
  await assert.rejects(assembleWorkpaper(f.root, issueId, { file: f.paper }), (e) => e.code === "PAPER" && /核对明细/.test(e.message));
  const path = process.env.PATH;
  process.env.PATH = "";
  try {
    await assert.rejects(assembleWorkpaper(f.root, issueId, { file: f.paper }), (e) => e.code === "EXEC");
  } finally { process.env.PATH = path; }
  writeFileSync(detailPath(f), "");
  await assert.rejects(assembleWorkpaper(f.root, issueId, { file: f.paper }), (e) => e.code === "MATERIAL");
});
const sourceHashes = (f) => ["manifest.json", "detail.jsonl"].map((name) => createHash("sha256").update(readFileSync(join(f.root, "materials", issueId, name))).digest("hex"));

// Execute the shipped Python body; intercept only a real I/O boundary to place
// deterministic external edits before validation or immediately after publication.
function runInjected(f, boundary) {
  const body = readFileSync(assembler, "utf-8").match(/const ASSEMBLE_PY = String\.raw`([\s\S]*?)`;/)[1];
  const prefix = boundary === "after-replace" ? `
import os
real_replace = os.replace
def replace_then_edit(source, destination):
    real_replace(source, destination)
    with open(sys.argv[2] + '/materials/' + sys.argv[4] + '/detail.jsonl', 'a', encoding='utf-8') as stream:
        stream.write('\\n')
os.replace = replace_then_edit
` : `
from openpyxl import Workbook
real_save = Workbook.save
def save_then_edit(workbook, path):
    real_save(workbook, path)
    if str(path).split('.assemble-')[-1] != str(path):
        with open(sys.argv[2] + '/materials/' + sys.argv[4] + '/detail.jsonl', 'a', encoding='utf-8') as stream:
            stream.write('\\n')
Workbook.save = save_then_edit
`;
  const result = spawnSync(PY.cmd, [...PY.args, "-B", "-c", `import sys\n${prefix}\nexec(sys.stdin.read())`, TOOLS_DIR, f.root, issueId, issueId, f.paper, ...sourceHashes(f), "assemble"], { input: body, encoding: "utf-8", timeout: 30_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  assert.ifError(result.error);
  return result;
}

for (const [label, raw, expected, inPaper] of [
  ["underflow", "1e-400", "数值范围", 0],
  ["rounded-context", "1.000000000000000000000000000000001", "精度", 1],
  ["overflow", "1e400", "数值范围", 1],
  ["nonfinite", "NaN", "损坏", 1],
  ["subnormal", "1e-308", "数值范围", 0],
  ["sixteen-digits", "1.234567890123456", "精度", 1],
]) {
  test(`N5 numeric ${label}: rejects original token without replacing workbook`, (t) => {
    const f = fixture(t, [{ name: "原始记录", rows: [["A1", inPaper]] }]);
    writeFileSync(detailPath(f), `{"table":"原始记录","编号":"A1","金额":${raw}}\n`);
    const before = readFileSync(f.paper), source = readFileSync(detailPath(f));
    const result = f.run();
    failure(f, result, "原始记录");
    assert.ok((result.stdout + result.stderr).includes(expected), result.stdout + result.stderr);
    assert.deepEqual(readFileSync(f.paper), before);
    assert.deepEqual(readFileSync(detailPath(f)), source);
  });
}

test("N5 numeric accepted decimals, trailing zeros, signed zero and literal long digits remain faithful", (t) => {
  const rows = [["0.1", 0.1], ["negative", -12.5], ["zero", 0], ["signedzero", -0], ["normal", 2.22507385850721e-308], ["90071992547409931234567890", 1000000000000000]];
  const f = fixture(t, [{ name: "原始记录", rows }]);
  const tokens = ["0.100000000000000000000000000000000000000000000000000", "-12.50", "0e-400", "-0.0", "2.22507385850721e-308", "1000000000000000.0"];
  writeFileSync(detailPath(f), rows.map(([id], i) => `{"table":"原始记录","编号":${JSON.stringify(id)},"金额":${tokens[i]}}`).join("\r\n") + "\r\n");
  ok(f.run());
  const actual = f.inspect(), sheet = actual.mapping.tables[0].sheet;
  assert.deepEqual(actual.values[sheet].slice(2).map((row) => row.map(([value]) => value)), rows.map(([id, value]) => [id, value === 0 ? 0 : value]));
  assert.equal(actual.values[sheet][7][0][1], "s");
  ok(f.run(true));
});

test("N5 postcommit edit returns committed snapshot success; later validation rejects changed materials", (t) => {
  const f = fixture(t), hashes = sourceHashes(f), before = readFileSync(f.paper);
  const result = runInjected(f, "after-replace");
  assert.notDeepEqual(readFileSync(f.paper), before);
  ok(result);
  assert.deepEqual(JSON.parse(result.stdout).sourceHashes, hashes);
  assert.deepEqual(f.inspect().mapping.sourceHashes, hashes);
  assert.notDeepEqual(sourceHashes(f), hashes);
  failure(f, f.run(true), "素材版本");
});

test("N5 precommit edit rejects publication and keeps old workbook bytes", (t) => {
  const f = fixture(t), before = readFileSync(f.paper), hashes = sourceHashes(f);
  failure(f, runInjected(f, "after-save"), "素材版本");
  assert.deepEqual(readFileSync(f.paper), before);
  assert.notDeepEqual(sourceHashes(f), hashes);
  assert.deepEqual(readdirSync(join(f.root, "analysis", "底稿")).filter((name) => name.startsWith(".assemble-")), []);
});

for (const [label, source, replacement] of [["null-to-empty", null, "''"], ["empty-to-null", "", "None"]]) {
  test(`N5 typed blank ${label} cannot be substituted`, (t) => {
    const f = fixture(t, [{ name: "原始记录", rows: [["A1", source], ["A2", 2]] }]);
    f.mutate(`w.worksheets[0]['B5']=${replacement}`);
    const before = readFileSync(f.paper);
    failure(f, f.run(), "原始记录");
    assert.deepEqual(readFileSync(f.paper), before);
  });
  test(`N5 full-detail typed blank ${label} rejected by validation`, (t) => {
    const f = fixture(t, [{ name: "原始记录", rows: [["A1", source], ["A2", 2]] }]);
    ok(f.run());
    f.mutate(`p=json.loads(w.custom_doc_props['audit-material-tables'].value); w[p['tables'][0]['sheet']]['B3']=${replacement}`);
    const before = readFileSync(f.paper);
    failure(f, f.run(true), "原始记录");
    assert.deepEqual(readFileSync(f.paper), before);
  });
}

test("N5 declared fullblank raw rows are physically retained including trailing rows and blank types", (t) => {
  const rows = [[null, null], ["A2", 2], ["", ""], [null, null]];
  const f = fixture(t, [{ name: "原始记录", rows }]);
  ok(f.run());
  const actual = f.inspect(), sheet = actual.mapping.tables[0].sheet;
  assert.equal(actual.mapping.tables[0].rows, 4);
  assert.equal(actual.values[sheet].length, 6);
  assert.deepEqual(actual.values[sheet].slice(2), [[[null, "n"], [null, "n"]], [["A2", "s"], [2, "n"]], [[null, "inlineStr"], [null, "inlineStr"]], [[null, "n"], [null, "n"]]]);
  const physical = JSON.parse(py(["-c", "import json,sys,zipfile,xml.etree.ElementTree as E; z=zipfile.ZipFile(sys.argv[1]); ns={'s':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}; root=E.fromstring(z.read('xl/worksheets/sheet2.xml')); print(json.dumps([[c.attrib for c in r] for r in root.findall('s:sheetData/s:row',ns)]))"], [f.paper]));
  assert.deepEqual(physical.slice(2).map((row) => row.map((cell) => cell.t)), [["n", "n"], ["inlineStr", "n"], ["inlineStr", "inlineStr"], ["n", "n"]]);
  ok(f.run(true));
  py([join(TOOLS_DIR, "xlsx_workpaper.py"), "--validate", f.paper]);
  f.assertSources();
});

for (const location of ["full", "A"]) {
  test(`N5 reordered ${location} rows rejected despite unchanged multiplicity`, (t) => {
    const f = fixture(t, [{ name: "原始记录", rows: [["A1", 1], ["A2", 2], ["A1", 1]] }]);
    ok(f.run());
    f.mutate(location === "full" ? "p=json.loads(w.custom_doc_props['audit-material-tables'].value); s=w[p['tables'][0]['sheet']]; a=[c.value for c in s[3]]; b=[c.value for c in s[4]]; s['A3'],s['B3']=b; s['A4'],s['B4']=a" : "s=w.worksheets[0]; a=[c.value for c in s[5]]; b=[c.value for c in s[6]]; s['A5'],s['B5']=b; s['A6'],s['B6']=a");
    const before = readFileSync(f.paper);
    failure(f, f.run(true), "原始记录");
    assert.deepEqual(readFileSync(f.paper), before);
  });
}

test("N5 A column order may map to source columns without changing row order", (t) => {
  const f = fixture(t);
  f.mutate("s=w.worksheets[0]; s['A4'],s['B4']='金额','编号'; s['A5'],s['B5']=1000,'A1'; s['A6'],s['B6']=2000,'A2'; p=w.custom_doc_props['audit-workpaper-layout']; d=json.loads(p.value); d['sheets'][0]['sections'][0]['headers']=['金额','编号']; p.value=json.dumps(d,ensure_ascii=False)");
  ok(f.run());
  ok(f.run(true));
});

test("N5 explicit duplicate issue workbooks rejected without modifying either", (t) => {
  const f = fixture(t), other = join(f.root, "analysis", "底稿", `底稿_${issueId}_另一份.xlsx`);
  copyFileSync(f.paper, other);
  const before = readFileSync(f.paper);
  failure(f, f.run(), "唯一");
  assert.deepEqual(readFileSync(f.paper), before);
  assert.deepEqual(readFileSync(other), before);
  f.assertSources();
});

for (const newline of ["\n", "\r\n"]) {
  test(`N5 JSONL ${JSON.stringify(newline)} boundaries preserve raw U+2028/U+2029 in names and values`, (t) => {
    const f = fixture(t, [{ name: "原始\u2028记录\u2029", rows: [["原文\u2028第二段\u2029第三段", 1], ["下一物理行", 2]] }]);
    writeFileSync(detailPath(f), readFileSync(detailPath(f), "utf-8").split("\n").join(newline));
    ok(f.run());
    const actual = f.inspect();
    assert.equal(actual.mapping.tables[0].table, "原始\u2028记录\u2029");
    assert.deepEqual(actual.values[actual.mapping.tables[0].sheet].slice(2).map((row) => row.map(([value]) => value)), [["原文\u2028第二段\u2029第三段", 1], ["下一物理行", 2]]);
    ok(f.run(true));
  });
}

test("N5 malformed physical JSONL row fails without replacing workbook", (t) => {
  const f = fixture(t), before = readFileSync(f.paper);
  writeFileSync(detailPath(f), readFileSync(detailPath(f), "utf-8") + '{"table":"原始记录",\n"编号":"broken","金额":1}\n');
  failure(f, f.run(), "第 3 行");
  assert.deepEqual(readFileSync(f.paper), before);
});

test("N5 visible source index uses business wording, not technical material paths", (t) => {
  const f = fixture(t);
  ok(f.run());
  const actual = f.inspect(), values = actual.values["明细索引"];
  assert.equal(values[2][3][0], "本问题原始明细资料");
  for (const name of ["明细索引", ...actual.mapping.tables.map((item) => item.sheet)]) {
    assert.doesNotMatch(JSON.stringify(actual.values[name]), /materials[\\/]|detail\.jsonl|manifest\.json/);
  }
  assert.deepEqual(actual.mapping.sourceHashes, sourceHashes(f));
});

// Run the actual CLI; the directory read is the first I/O boundary after the
// real pack gate, so edits here cannot be silently accepted by a later rehash.
function runAfterPackEdit(f, mutation) {
  const code = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { pathToFileURL } from 'node:url';
    const directory = ${JSON.stringify(join(f.root, "analysis", "底稿"))};
    const manifestPath = ${JSON.stringify(join(f.root, "materials", issueId, "manifest.json"))};
    const detailPath = ${JSON.stringify(detailPath(f))};
    const realRead = fs.readdirSync;
    fs.readdirSync = function(path, ...args) {
      if (String(path) === directory) {
        ${mutation}
        fs.readdirSync = realRead;
        syncBuiltinESMExports();
      }
      return realRead.call(this, path, ...args);
    };
    syncBuiltinESMExports();
    await import(pathToFileURL(process.argv[1]).href);
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code, assembler, "--project-root", f.root, "--issues", issueId, "--workpaper", f.paper], { encoding: "utf-8", timeout: 30_000 });
  assert.ifError(result.error);
  return result;
}

for (const [label, mutation] of [
  ["facts-deleted", "const m = JSON.parse(fs.readFileSync(manifestPath)); delete m.facts; fs.writeFileSync(manifestPath, JSON.stringify(m));"],
  ["trail-placeholder", "const m = JSON.parse(fs.readFileSync(manifestPath)); m.trail[0].conclusion = '待补'; fs.writeFileSync(manifestPath, JSON.stringify(m));"],
  ["details-invalid", "const m = JSON.parse(fs.readFileSync(manifestPath)); m.details[0].rows = 0; fs.writeFileSync(manifestPath, JSON.stringify(m));"],
  ["valid-facts-changed", "const m = JSON.parse(fs.readFileSync(manifestPath)); m.facts = '另一个未经本次包闸验证的事实版本。'; fs.writeFileSync(manifestPath, JSON.stringify(m));"],
  ["manifest-whitespace", "fs.appendFileSync(manifestPath, '\\n');"],
  ["detail-newline", "fs.appendFileSync(detailPath, '\\n');"],
  ["detail-crlf", "fs.writeFileSync(detailPath, fs.readFileSync(detailPath, 'utf8').replaceAll('\\n', '\\r\\n'));"],
]) {
  test(`snapshot CLI ${label}: refuses post-validation source bytes without publication`, (t) => {
    const f = fixture(t), before = readFileSync(f.paper), hashes = sourceHashes(f);
    const result = runAfterPackEdit(f, mutation);
    assert.notDeepEqual(sourceHashes(f), hashes, "injection must change real source bytes");
    assert.ok(readFileSync(f.paper).equals(before), "must preserve old workbook: " + result.stdout + result.stderr);
    failure(f, result, "素材版本");
    assert.deepEqual(readdirSync(join(f.root, "analysis", "底稿")).filter((name) => name.startsWith(".assemble-")), []);
    f.assertUnrelated();
  });
}

test("explicit workpaper in a subfolder cannot bypass the one-workpaper rule", (t) => {
  const f = fixture(t), nested = join(f.root, "analysis", "底稿", "sub", `底稿_${issueId}_另一份.xlsx`);
  mkdirSync(dirname(nested), { recursive: true });
  copyFileSync(f.paper, nested);
  const before = readFileSync(f.paper);
  const result = spawnSync(process.execPath, [assembler, "--project-root", f.root, "--issues", issueId, "--workpaper", nested], { encoding: "utf-8", timeout: 30_000 });
  assert.ifError(result.error);
  failure(f, result, "底稿");
  assert.deepEqual(readFileSync(f.paper), before);
  assert.deepEqual(readFileSync(nested), before);
  f.assertSources();
});

for (const extension of [".XLSX", ".xLsX"]) {
  test(`extension ${extension}: counts a second matching workbook and preserves both`, (t) => {
    const f = fixture(t), other = join(f.root, "analysis", "底稿", `底稿_${issueId}_第二份${extension}`);
    copyFileSync(f.paper, other);
    const before = readFileSync(f.paper);
    failure(f, f.run(), "唯一");
    assert.deepEqual(readFileSync(f.paper), before);
    assert.deepEqual(readFileSync(other), before);
    f.assertSources();
  });
  test(`extension ${extension}: single explicitly selected workbook is accepted without renaming`, (t) => {
    const f = fixture(t), target = f.paper.slice(0, -5) + extension;
    // Two-step rename avoids Windows treating case-only names as a no-op.
    const temporary = f.paper + ".rename";
    renameSync(f.paper, temporary);
    renameSync(temporary, target);
    const result = spawnSync(process.execPath, [assembler, "--project-root", f.root, "--issues", issueId, "--workpaper", target], { encoding: "utf-8", timeout: 30_000 });
    assert.ifError(result.error);
    ok(result);
    assert.deepEqual(readdirSync(join(f.root, "analysis", "底稿")), [target.split(/[\\/]/).at(-1)]);
    py([join(TOOLS_DIR, "xlsx_workpaper.py"), "--validate", target]);
    f.assertSources();
  });
}

for (const [label, mutation] of [
  ["deleted-with-layout", "w.remove(w['明细索引']); p=w.custom_doc_props['audit-workpaper-layout']; d=json.loads(p.value); d['sheets']=[s for s in d['sheets'] if s['name']!='明细索引']; p.value=json.dumps(d,ensure_ascii=False)"],
  ["hidden", "w['明细索引'].sheet_state='hidden'"],
  ["veryHidden", "w['明细索引'].sheet_state='veryHidden'"],
  ["title-changed", "w['明细索引']['A1']='另一份任意说明'"],
  ["headers-changed-with-layout", "s=w['明细索引']; s['D2']='技术路径'; p=w.custom_doc_props['audit-workpaper-layout']; d=json.loads(p.value); d['sheets'][-1]['table']['headers'][3]='技术路径'; p.value=json.dumps(d,ensure_ascii=False)"],
  ["original-name-changed", "w['明细索引']['A3']='另一张原表'"],
  ["mapped-sheet-changed", "w['明细索引']['B3']='核对明细'"],
  ["row-count-changed", "w['明细索引']['C3']=999"],
  ["row-count-string", "w['明细索引']['C3']='2'"],
  ["source-path", "w['明细索引']['D3']='materials/ISS-ASSEMBLY/detail.jsonl'"],
  ["source-hash", "p=json.loads(w.custom_doc_props['audit-material-tables'].value); w['明细索引']['D3']=p['sourceHashes'][1]"],
  ["reordered", "s=w['明细索引']; a=[c.value for c in s[3]]; b=[c.value for c in s[4]]; s['A3'],s['B3'],s['C3'],s['D3']=b; s['A4'],s['B4'],s['C4'],s['D4']=a"],
  ["row-deleted-with-layout", "s=w['明细索引']; s.delete_rows(4); p=w.custom_doc_props['audit-workpaper-layout']; d=json.loads(p.value); d['sheets'][-1]['table']['dataEnd']=3; p.value=json.dumps(d,ensure_ascii=False)"],
  ["row-added-with-layout", "s=w['明细索引']; s.append([c.value for c in s[3]]); p=w.custom_doc_props['audit-workpaper-layout']; d=json.loads(p.value); d['sheets'][-1]['table']['dataEnd']=5; p.value=json.dumps(d,ensure_ascii=False)"],
]) {
  test(`index ${label}: rejects saved semantic substitution even on assembly rerun`, (t) => {
    const f = fixture(t, [{ name: "原始记录", rows: [["A1", 1000], ["A2", 2000]] }, { name: "返还记录", rows: [["B1", 3000]] }]);
    ok(f.run());
    f.mutate(mutation);
    // These counterexamples still pass the shared structural gate.
    py([join(TOOLS_DIR, "xlsx_workpaper.py"), "--validate", f.paper]);
    const before = readFileSync(f.paper);
    for (const validate of [true, false]) {
      failure(f, f.run(validate), "明细索引");
      assert.deepEqual(readFileSync(f.paper), before);
    }
    f.assertSources();
  });
}
