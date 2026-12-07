import test from "node:test";
import { PY } from "../src/py-cmd.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { writePack } from "../src/material-pack.mjs";
import { TOOLS_DIR } from "../src/discipline-gates.mjs";

const issueId = "ISS-LOGIC";
const assembler = join(import.meta.dirname, "../scripts/assemble-wp.mjs");
const py = (script, args = [], input) => {
  const r = spawnSync(PY.cmd, [...PY.args, "-B", ...script, ...args], { input, encoding: "utf-8", timeout: 60_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  assert.ifError(r.error);
  return r;
};

function setup() {
  const root = mkdtempSync(join(process.env.TEMP ?? "/tmp", "logic-wp-"));
  const packId = issueId;
  mkdirSync(join(root, "materials", packId), { recursive: true });
  mkdirSync(join(root, "analysis", "底稿"), { recursive: true });
  const details = [{ table: "折算偏离明细", rows: 2, columns: ["序号", "姓名", "应出勤天数", "服务天数", "台账填写月数"] }];
  const rows = [
    { table: "折算偏离明细", 序号: 1, 姓名: "陈磊", 应出勤天数: 21, 服务天数: 7, 台账填写月数: 0.36 },
    { table: "折算偏离明细", 序号: 2, 姓名: "张强", 应出勤天数: 19, 服务天数: 0.5, 台账填写月数: 0.14 },
  ];
  writeFileSync(join(root, "source.txt"), "自测来源件", "utf-8");
  writePack(root, packId, { programId: "P09", revision: 1, facts: "台账服务月数折算偏离多计服务费逻辑链自测。", evidence: [{ file: "source.txt" }], details, trail: [{ read: "台账原件", conclusion: "已核对全量原始记录并保留行级明细。" }] }, rows);
  return root;
}

function buildLogicPaper(root, { formulaError = false } = {}) {
  const spec = {
    structure: "logic",
    out: join(root, "analysis", "底稿", `底稿_${issueId}_逻辑链自测.xlsx`),
    sheets: [
      { name: "台账折算核对", note: "测试记录·台账服务月数折算（来源：服务时间台账原件）", logic: "输入：台账原件｜做什么：服务天数÷应出勤天数｜输出：问题明细",
        headers: ["序号", "姓名", "应出勤天数", "服务天数", "台账填写月数", "折算月数"],
        rows: [
          [1, "陈磊", 21, 7, 0.36, { type: "formula", formula: "=ROUND(D6/C6,2)" }],
          [2, "张强", 19, 0.5, 0.14, { type: "formula", formula: "=ROUND(D7/C7,2)" }],
        ] },
      { name: "问题明细", note: "问题明细·多计月数（跨页公式）",
        headers: ["序号", "姓名", "台账填写月数", "折算月数", "多计月数"],
        rows: [
          [1, "陈磊", { type: "formula", formula: "='台账折算核对'!E6" }, { type: "formula", formula: "='台账折算核对'!F6" }, { type: "formula", formula: "=C6-D6" }],
          [2, "张强", { type: "formula", formula: "='台账折算核对'!E7" }, { type: "formula", formula: "='台账折算核对'!F7" }, { type: "formula", formula: "=C7-D7" }],
        ] },
    ],
  };
  const r = py([join(TOOLS_DIR, "xlsx_workpaper.py"), "-"], [], JSON.stringify(spec));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  if (formulaError) {
    // openpyxl 不计算公式，注入一个缓存错误值单元格（模拟 Excel 重算后的 #DIV/0!），触发公式健康扫描
    const inject = `import openpyxl,sys; p=sys.argv[1]; wb=openpyxl.load_workbook(p); ws=wb["问题明细"]; ws["E6"]="#DIV/0!"; ws["E6"].data_type="e"; wb.save(p)`;
    const ri = spawnSync(PY.cmd, [...PY.args, "-B", "-c", inject, spec.out], { encoding: "utf-8", env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    assert.equal(ri.status, 0, ri.stdout + ri.stderr);
  }
}

function assemble(root, validateOnly = false) {
  const r = spawnSync("node", [assembler, "--project-root", root, "--issues", issueId, ...(validateOnly ? ["--validate"] : [])], { encoding: "utf-8", timeout: 90_000, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
  assert.ifError(r.error);
  return r;
}

test("logic 逻辑链底稿装配通过：全量明细页装配＋跨页公式保真", () => {
  const root = setup();
  try {
    buildLogicPaper(root);
    const r = assemble(root);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = JSON.parse(r.stdout.trim().split("\n").at(-1));
    assert.equal(out.ok, true);
    // 装配后应含全量明细页与明细索引
    const check = py([join(TOOLS_DIR, "xlsx_workpaper.py"), "--validate", join(root, "analysis", "底稿", `底稿_${issueId}_逻辑链自测.xlsx`)]);
    assert.equal(check.status, 0, check.stdout + check.stderr);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("logic 底稿公式错误值被拒（公式健康扫描 fail-closed）", () => {
  const root = setup();
  try {
    buildLogicPaper(root, { formulaError: true });
    const r = assemble(root);
    // 公式 =C6/0 产生 #DIV/0! 错误值，装配/回验应拒
    assert.notEqual(r.status, 0, "公式错误值应被拒");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
