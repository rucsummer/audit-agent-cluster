// 通用人读交付包测试（2026-11-22 用户裁定；2026-11-28 补全契约；2026-12-03 交付 redesign：07 审计发现、06 核查底稿＋06附问题底稿）：契约、AI 写作标准、打包器、机器件拒入。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUMAN_PACKAGE, HUMAN_WRITING_STANDARD, buildHumanPrompt, assembleHumanDelivery, validateHumanPackage } from "../src/human-delivery.mjs";

const fresh = () => mkdtempSync(join(tmpdir(), "human-delivery-"));

for (const [name, setup] of [
  ["嵌套 JSON", (d) => writeFileSync(join(d, "机读.JSON"), "{}")],
  ["伪装 markdown 回执", (d) => writeFileSync(join(d, "回执.md"), '{"done":true}')],
  ["空文件", (d) => writeFileSync(join(d, "底稿.xlsx"), "")],
  ["空子目录", (d) => mkdirSync(join(d, "空底稿"))],
  ["嵌套仅读我", (d) => { const p = join(d, "ISS-1"); mkdirSync(p); writeFileSync(join(p, "00_读我.md"), "仅导读不是问题底稿"); }],
  ["错误类型", (d) => writeFileSync(join(d, "程序.exe"), "x")],
  ["symlink", (d) => { const target = join(d, "真实目录"); mkdirSync(target); writeFileSync(join(target, "数据.md"), "事实"); symlinkSync(target, join(d, "链接"), "junction"); }],
]) {
  test(`打包与校验拒绝${name}，嵌套也不能绕过`, () => {
    const src = fresh(), out = fresh();
    try {
      const dir = join(src, "底稿"); mkdirSync(dir);
      writeFileSync(join(dir, "00_读我.md"), "导读");
      setup(dir);
      assert.throws(() => assembleHumanDelivery({ outDir: out, humanFiles: { "06": dir } }));
      const nested = join(out, "06_核查底稿", "问题一"); mkdirSync(nested, { recursive: true });
      setup(nested);
      const errors = validateHumanPackage(out).errors;
      assert.ok(errors.some((e) => /机器|空|类型|链接|symlink/i.test(e)), errors.join("；"));
    } finally { rmSync(src, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
  });
}

test("契约：固定 11 件（交付 redesign：核查底稿＋问题底稿分放），编号/名称/来源齐备，无机器件", () => {
  assert.equal(HUMAN_PACKAGE.length, 11);
  const names = HUMAN_PACKAGE.map((i) => i.name);
  assert.ok(names.includes("00_审计通知书.docx"));
  assert.ok(names.includes("01_资料清单.xlsx"));
  assert.ok(names.includes("02_审计方案.docx"));
  assert.ok(names.includes("02附_审计方案_程序清单.xlsx"));
  assert.ok(names.includes("02附2_方案附表.xlsx"));
  assert.ok(names.includes("03_核查清单.xlsx"));
  assert.ok(names.includes("04_疑点清单.xlsx"));
  assert.ok(names.includes("05_问题清单.xlsx"));
  assert.ok(names.includes("06_核查底稿"));
  assert.ok(names.includes("06附_问题底稿"));
  assert.ok(names.includes("07_审计发现.docx"));
  assert.ok(!names.some((n) => /\.(json|jsonl)$/.test(n)), "契约不含机器件");
  // 编号即人读顺序：00 通知书居首，02附2 方案附表紧随 02附 程序清单之后。
  assert.equal(HUMAN_PACKAGE[0].no, "00");
  assert.ok(HUMAN_PACKAGE.findIndex((i) => i.no === "02附2") > HUMAN_PACKAGE.findIndex((i) => i.no === "02附"));
  for (const item of HUMAN_PACKAGE) assert.ok(item.no && item.name && item.kind && item.source && item.desc, `契约条目字段齐备：${item.no}`);
});

test("出厂件直收契约：00/02/02附2/07 factory 标记与来源路径单源，其余为 AI 重写件", () => {
  const factory = Object.fromEntries(HUMAN_PACKAGE.filter((i) => i.factory).map((i) => [i.no, i.factoryFile]));
  assert.deepEqual(factory, {
    "00": "deliverables/审计通知书.docx",
    "02": "deliverables/审计方案.docx",
    "02附2": "deliverables/方案附表.xlsx",
    "07": "deliverables/审计发现.docx",
  });
  // 方案正文「执行明细见附表（方案附表.xlsx·T13）」的落点必须在契约内，缺件即悬空引用。
  assert.equal(HUMAN_PACKAGE.find((i) => i.no === "02附2").factoryFile, "deliverables/方案附表.xlsx");
  assert.deepEqual(HUMAN_PACKAGE.filter((i) => !i.factory).map((i) => i.no), ["01", "02附", "03", "04", "05", "06", "06附"]);
});

test("写作标准：禁机器词/自包含/读我导读/数字带单位 等硬规矩在 preamble", () => {
  assert.match(HUMAN_WRITING_STANDARD, /任何人拿到就能读懂/);
  assert.match(HUMAN_WRITING_STANDARD, /禁机器词/);
  assert.match(HUMAN_WRITING_STANDARD, /自包含/);
  assert.match(HUMAN_WRITING_STANDARD, /读我/);
  assert.match(HUMAN_WRITING_STANDARD, /单位与期间/);
});

test("buildHumanPrompt：各件注入标准+事实+来源摘要，05 含自包含列规格", () => {
  const item05 = HUMAN_PACKAGE.find((i) => i.no === "05");
  const p = buildHumanPrompt(item05, { projectRoot: "/x", factsSummary: "被审计单位：甲", ledgerSummary: "问题22项" });
  assert.match(p, /任何人拿到就能读懂/);
  assert.match(p, /被审计单位：甲/);
  assert.match(p, /问题详述（事实与依据完整）/);
  assert.match(p, /读我/);
  const item07 = HUMAN_PACKAGE.find((i) => i.no === "07");
  assert.match(buildHumanPrompt(item07, { projectRoot: "/x", factsSummary: "f", ledgerSummary: "l" }), /审计发现体例/);
});

test("打包器：11 件齐→ok；缺件如实报缺不伪造；目录件递归复制", () => {
  const src = fresh(); const out = fresh();
  try {
    const humanFiles = {};
    for (const item of HUMAN_PACKAGE) {
      if (item.kind === "dir") {
        const d = join(src, item.no); mkdirSync(d, { recursive: true });
        mkdirSync(join(d, "ISS-1", "数据页"), { recursive: true });
        writeFileSync(join(d, "ISS-1", "数据页", "底稿.xlsx"), "x");
        writeFileSync(join(d, "00_读我.md"), "导读");
        for (const n of ["ISS-2", "ISS-10"]) mkdirSync(join(d, n));
        // 底稿目录收录口径（2026-11-24 裁定「底稿不要读我」；MD 不代正式底稿）：嵌套结构原样保留，
        // 读我/md 说明件、~$ 临时件、备份件不进交付包，正式 Office 底稿逐字节不变。
        writeFileSync(join(d, "ISS-2", "底稿说明.md"), "md 说明件");
        writeFileSync(join(d, "ISS-2", "~$底稿.xlsx"), "临时件");
        writeFileSync(join(d, "ISS-2", "底稿_ISS-2_备份.xlsx"), "备份件");
        writeFileSync(join(d, "ISS-2", "底稿_ISS-2.docx"), "docx 底稿");
        writeFileSync(join(d, "ISS-10", "底稿_ISS-10.xlsx"), "十");
        writeFileSync(join(d, "ISS-1", "底稿_ISS-1.docx"), "一");
        humanFiles[item.no] = d;
      } else {
        const f = join(src, item.name); writeFileSync(f, "content");
        humanFiles[item.no] = f;
      }
    }
    const r = assembleHumanDelivery({ outDir: out, humanFiles });
    assert.equal(r.ok, true);
    assert.equal(r.packaged.length, 11);
    const papers = join(out, "06_核查底稿");
    assert.equal(readFileSync(join(papers, "ISS-1", "数据页", "底稿.xlsx"), "utf-8"), "x", "仅验证打包路径，不证明一字节夹具可被 Office 打开");
    assert.ok(existsSync(join(papers, "ISS-1", "底稿_ISS-1.docx")) && existsSync(join(papers, "ISS-10", "底稿_ISS-10.xlsx")), "正式 Office 底稿（xlsx/docx）全收");
    for (const rel of ["00_读我.md", "ISS-2/底稿说明.md", "ISS-2/~$底稿.xlsx", "ISS-2/底稿_ISS-2_备份.xlsx"]) assert.ok(!existsSync(join(papers, rel)), `${rel} 不进交付包`);
    assert.deepEqual(readdirSync(join(papers, "ISS-2")), ["底稿_ISS-2.docx"], "不收的件剔除后目录里只剩正式底稿");
    const v = validateHumanPackage(out);
    assert.equal(v.ok, true, v.errors.join(";"));
    // excludeIssues：按问题号整件剔除，精确匹配（ISS-1 不误伤 ISS-10）
    const out3 = fresh();
    const r3 = assembleHumanDelivery({ outDir: out3, humanFiles, excludeIssues: ["ISS-1"] });
    assert.equal(r3.ok, true);
    assert.ok(!existsSync(join(out3, "06_核查底稿", "ISS-1")) && existsSync(join(out3, "06_核查底稿", "ISS-10", "底稿_ISS-10.xlsx")), "只剔除指定问题");
    rmSync(out3, { recursive: true, force: true });
    // 源目录校验在过滤之前：机器件/链接/空件/仅读我 即使「反正不收」也照样拒绝（不能靠过滤把非法件藏过去）
    // 缺件
    const out2 = fresh();
    const partial = { ...humanFiles }; delete partial["07"];
    const r2 = assembleHumanDelivery({ outDir: out2, humanFiles: partial });
    assert.equal(r2.ok, false);
    assert.ok(r2.missing.includes("07_审计发现.docx"));
    rmSync(out2, { recursive: true, force: true });
  } finally { rmSync(src, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("底稿目录过滤后无正式 Office 底稿可收 → 拒绝打包（不留看似完整的空底稿件）", () => {
  const src = fresh(), out = fresh();
  try {
    const dir = join(src, "06"); mkdirSync(dir);
    writeFileSync(join(dir, "00_读我.md"), "导读");
    mkdirSync(join(dir, "ISS-1")); writeFileSync(join(dir, "ISS-1", "底稿_ISS-1.md"), "只有 md 底稿");
    const humanFiles = { "06": dir };
    for (const item of HUMAN_PACKAGE) if (item.kind !== "dir") { const f = join(src, item.name); writeFileSync(f, "c"); humanFiles[item.no] = f; }
    assert.throws(() => assembleHumanDelivery({ outDir: out, humanFiles }), /无正式 Office 底稿/);
    assert.ok(!existsSync(join(out, "06_核查底稿")), "拒绝时不留半成品底稿件");
  } finally { rmSync(src, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

test("校验：机器件/非契约件混入交付包即拒", () => {
  const out = fresh();
  try {
    for (const item of HUMAN_PACKAGE) {
      if (item.kind === "dir") mkdirSync(join(out, item.name), { recursive: true });
      else writeFileSync(join(out, item.name), "x");
    }
    writeFileSync(join(out, "programs.json"), "{}"); // 机器件混入
    const v = validateHumanPackage(out);
    assert.equal(v.ok, false);
    assert.ok(v.errors.some((e) => e.includes("programs.json")));
  } finally { rmSync(out, { recursive: true, force: true }); }
});
test("缺件夹具：00 通知书 / 02附2 方案附表缺失如实报缺，validateHumanPackage fail-closed", () => {
  const src = fresh(), out = fresh();
  try {
    const humanFiles = {};
    for (const item of HUMAN_PACKAGE) {
      if (item.kind === "dir") {
        const d = join(src, item.no); mkdirSync(join(d, "ISS-1"), { recursive: true });
        writeFileSync(join(d, "ISS-1", "底稿_ISS-1.xlsx"), "x");
        humanFiles[item.no] = d;
      } else {
        const f = join(src, item.name); writeFileSync(f, `content-${item.no}`);
        humanFiles[item.no] = f;
      }
    }
    // 源头缺件：如实报缺、不伪造落件，校验拦下缺件包。
    for (const no of ["00", "02附2"]) {
      const partial = { ...humanFiles }; delete partial[no];
      const out2 = fresh();
      const r = assembleHumanDelivery({ outDir: out2, humanFiles: partial });
      assert.equal(r.ok, false);
      const name = HUMAN_PACKAGE.find((i) => i.no === no).name;
      assert.ok(r.missing.includes(name), `${name} 如实报缺`);
      assert.ok(!existsSync(join(out2, name)), "缺件不伪造落件");
      const v = validateHumanPackage(out2);
      assert.equal(v.ok, false, "缺件包必须被拦");
      assert.ok(v.errors.some((e) => e.includes(`缺交付件：${name}`)), v.errors.join("；"));
      rmSync(out2, { recursive: true, force: true });
    }
    // 齐套打包：00/02附2 逐字节等于源件（出厂件直收，不重写）。
    const full = assembleHumanDelivery({ outDir: out, humanFiles });
    assert.equal(full.ok, true);
    for (const no of ["00", "02附2"]) {
      const name = HUMAN_PACKAGE.find((i) => i.no === no).name;
      assert.deepEqual(readFileSync(join(out, name)), readFileSync(humanFiles[no]), `${name} 字节绑定`);
    }
    // 打包后再抽件：复验同样拦（fail-closed 不只在组装时查一次）。
    for (const no of ["00", "02附2"]) {
      const name = HUMAN_PACKAGE.find((i) => i.no === no).name;
      const f = join(out, name), backup = readFileSync(f);
      rmSync(f);
      const v = validateHumanPackage(out);
      assert.equal(v.ok, false);
      assert.ok(v.errors.some((e) => e.includes(`缺交付件：${name}`)), v.errors.join("；"));
      writeFileSync(f, backup);
    }
    assert.equal(validateHumanPackage(out).ok, true);
  } finally { rmSync(src, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});
