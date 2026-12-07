import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { writePack } from "../src/material-pack.mjs";
import { writePaper } from "./xlsx-paper-fixture.mjs";

const issueId = "ISS-CONSUMER";
const consumers = ["assemble-wp.mjs", "render-material-xlsx.mjs"];
const cases = {
  "坏JSONL": (root) => appendFileSync(join(root, "materials", issueId, "detail.jsonl"), "{bad}\n"),
  "目录冒充证据": (root, manifest) => { manifest.evidence = [{ file: "materials" }]; },
  "零字节证据": (root) => writeFileSync(join(root, "source.txt"), ""),
  "轨迹占位": (root, manifest) => { manifest.trail[0].conclusion = "待补"; },
  "声明50行实读3行": (root, manifest) => { manifest.details[0].rows = 50; },
  "缺全量声明": (root, manifest) => { manifest.details = []; },
  "对象行数": (root, manifest) => { manifest.details[0].rows = { toString: null }; },
  "非记录JSONL": (root) => appendFileSync(join(root, "materials", issueId, "detail.jsonl"), "null\n"),
  "非法表名": (root) => appendFileSync(join(root, "materials", issueId, "detail.jsonl"), '{"table": [], "序号": 4}\n'),
};

for (const [name, mutate] of Object.entries(cases)) {
  for (const consumer of consumers) {
    test(`${consumer}拒绝${name}，不覆写已有产物`, () => {
      const root = mkdtempSync(join(tmpdir(), "material-consumer-"));
      try {
        const manifest = { programId: "P01", revision: 1, facts: "核对原始记录后确认三项差异。", evidence: [{ file: "source.txt" }], details: [{ table: "全量明细", rows: 3 }], trail: [{ read: "source.txt 第1行", conclusion: "原始记录包含三项数据。" }] };
        writeFileSync(join(root, "source.txt"), "原始记录");
        const rows = [1, 2, 3].map((value) => ({ table: "全量明细", 序号: value, 原文: `记录${value}` }));
        writePack(root, issueId, manifest, rows);
        const paperPath = join(root, writePaper(root, issueId, "核对三项原始记录"));
        const originalPaper = readFileSync(paperPath);
        mutate(root, manifest);
        writeFileSync(join(root, "materials", issueId, "manifest.json"), JSON.stringify({ ...manifest, issueId }));
        const xlsxPath = join(root, "materials", issueId, "明细.xlsx");
        const oldXlsx = Buffer.from("existing-workbook-sentinel");
        writeFileSync(xlsxPath, oldXlsx);
        const issueFlag = consumer === "assemble-wp.mjs" ? "--issues" : "--issue-id";
        const result = spawnSync(process.execPath, [join(import.meta.dirname, "../scripts", consumer), "--project-root", root, issueFlag, issueId], { encoding: "utf-8", timeout: 15_000 });
        assert.ifError(result.error);
        assert.notEqual(result.status, 0, result.stdout + result.stderr);
        assert.ok((result.stdout + result.stderr).includes(issueId), result.stdout + result.stderr);
        assert.deepEqual(readFileSync(paperPath), originalPaper);
        assert.deepEqual(readFileSync(xlsxPath), oldXlsx);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
}

for (const filename of ["manifest.json", "detail.jsonl"]) {
  test(`snapshot ${filename}: validatePack identity belongs to parsed bytes, not later filesystem bytes`, () => {
    const root = mkdtempSync(join(tmpdir(), "material-snapshot-"));
    try {
      writeFileSync(join(root, "source.txt"), "原始证据只读");
      const rows = [{ table: "原始\u2028记录\u2029", 原文: "=文字\u2028段落\u2029", 金额: 0.1 }, { table: "原始\u2028记录\u2029", 原文: "", 金额: null }];
      writePack(root, issueId, { programId: "P01", revision: 1, facts: "核对原始记录后确认两项登记差异。", evidence: [{ file: "source.txt" }], details: [{ table: "原始\u2028记录\u2029", rows: 2 }], trail: [{ read: "source.txt", conclusion: "逐行核对两项原始记录。" }] }, rows);
      const paths = ["manifest.json", "detail.jsonl"].map((name) => join(root, "materials", issueId, name));
      const expected = paths.map((path) => createHash("sha256").update(readFileSync(path)).digest("hex"));
      const target = join(root, "materials", issueId, filename);
      const code = `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const realRead = fs.readFileSync;
        const target = ${JSON.stringify(target)};
        let edited = false;
        fs.readFileSync = function(path, ...args) {
          const bytes = realRead.call(this, path, ...args);
          if (String(path) === target && !edited) {
            edited = true;
            fs.appendFileSync(target, '\\n');
          }
          return bytes;
        };
        syncBuiltinESMExports();
        const { validatePack, readDetail } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/material-pack.mjs")).href)});
        const pack = validatePack(${JSON.stringify(root)}, ${JSON.stringify(issueId)});
        console.log(JSON.stringify({ pack, publicDetail: readDetail(${JSON.stringify(root)}, ${JSON.stringify(issueId)}) }));
      `;
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf-8", timeout: 15_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const { pack, publicDetail } = JSON.parse(result.stdout);
      assert.equal(pack.ok, true, JSON.stringify(pack.failures));
      assert.deepEqual(pack.detailRows, rows);
      assert.deepEqual(publicDetail, { rows, invalidLines: [] });
      assert.notDeepEqual(paths.map((path) => createHash("sha256").update(readFileSync(path)).digest("hex")), expected);
      assert.deepEqual(pack.sourceHashes, expected);
      assert.equal(readFileSync(join(root, "source.txt"), "utf-8"), "原始证据只读");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}
