// C08（方案 §12）：资料画像 profileProjectMaterials 契约测试。
// 口径：分清 已收到/提取成功/阅读完成/分析完成；坏行/漏页/低置信显式挂账；
//       跨项目数据只作历史参照不混入本期覆盖；断点键=内容hash+解析器版本（不仅 mtime）；
//       专业画像含期间/币种/单位/金额性质/关联键/有效范围；换行业与任意文件名不改编排代码。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { profileProjectMaterials, readProjectCard } from "../src/project-intake-profile.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "c08-intake-"));

const FULL_FIELDS = { period: "2023-01~2023-12", currency: "CNY", unit: "元", amountNature: "recorded", joinKeys: ["合同编号"] };

function makeExtractor(map) {
  return async (abs, item) => {
    const r = map[item.name];
    if (!r) return { ok: false, error: "fixture 未登记" };
    return r;
  };
}

test("四状态分清：已收到/提取成功/阅读完成/分析完成分别计数", async () => {
  const projectRoot = tmp();
  const materialIndex = [
    { name: "合同台账.xlsx", path: "资料/合同台账.xlsx", type: "台账记录" },
    { name: "结算单.pdf", path: "资料/结算单.pdf", type: "结算付款" },
  ];
  const extractor = makeExtractor({
    "合同台账.xlsx": { ok: true, hash: "h1", version: "ext-1.0", text: "……", fields: FULL_FIELDS, tables: [{ name: "Sheet1", rows: 120 }] },
    "结算单.pdf": { ok: true, hash: "h2", version: "ext-1.0", text: "……", fields: { period: "2023", currency: "CNY" } }, // 缺 unit/amountNature
  });
  const r = await profileProjectMaterials({ projectRoot, materialIndex, extractor, reader: async () => "" });
  assert.equal(r.coverage.received, 2);
  assert.equal(r.coverage.extracted, 2);
  assert.equal(r.coverage.read, 2);
  assert.equal(r.coverage.analyzed, 1); // 结算单字段不全 → 不算分析完成
  const d2 = r.documents.find((d) => d.name === "结算单.pdf");
  assert.equal(d2.state.received, true);
  assert.equal(d2.state.analyzed, false);
  assert.ok(r.gaps.some((g) => g.documentId === d2.id && g.kind === "missing_field" && /unit/.test(g.detail)));
  assert.equal(r.tables.length, 1);
  assert.equal(r.tables[0].rows, 120);
});

test("提取失败显式挂账，不得省略后算覆盖完成", async () => {
  const projectRoot = tmp();
  const materialIndex = [{ name: "坏文件.pdf", path: "资料/坏文件.pdf" }];
  const extractor = makeExtractor({ "坏文件.pdf": { ok: false, error: "加密PDF无口令" } });
  const r = await profileProjectMaterials({ projectRoot, materialIndex, extractor });
  assert.equal(r.coverage.received, 1);
  assert.equal(r.coverage.extracted, 0);
  assert.equal(r.coverage.analyzed, 0);
  assert.ok(r.gaps.some((g) => g.kind === "extraction_failed" && /加密/.test(g.detail)));
});

test("坏行/漏页/低置信字段逐条挂账", async () => {
  const projectRoot = tmp();
  const materialIndex = [{ name: "流水.xlsx", path: "资料/流水.xlsx" }];
  const extractor = makeExtractor({
    "流水.xlsx": { ok: true, hash: "h", version: "ext-1.0", text: "t", fields: FULL_FIELDS, confidence: 0.42, badRows: [{ row: 12, reason: "金额非数字" }], missingPages: [3, 4] },
  });
  const r = await profileProjectMaterials({ projectRoot, materialIndex, extractor });
  assert.ok(r.gaps.some((g) => g.kind === "bad_rows" && /12/.test(g.detail)));
  assert.ok(r.gaps.some((g) => g.kind === "missing_pages" && /3/.test(g.detail)));
  assert.ok(r.gaps.some((g) => g.kind === "low_confidence"));
});

test("跨项目资料只作历史参照：标记并排除出本期覆盖分母", async () => {
  const projectRoot = tmp();
  const materialIndex = [
    { name: "本期台账.xlsx", path: "资料/本期台账.xlsx" },
    { name: "上年台账.xlsx", path: "资料/上年台账.xlsx", referenceOnly: true, note: "2022年度历史参照" },
  ];
  const full = { ok: true, hash: "h", version: "v", text: "t", fields: FULL_FIELDS };
  const extractor = makeExtractor({ "本期台账.xlsx": full, "上年台账.xlsx": full });
  const r = await profileProjectMaterials({ projectRoot, materialIndex, extractor });
  assert.equal(r.coverage.received, 1); // 分母只算本期
  assert.equal(r.coverage.analyzed, 1);
  assert.equal(r.coverage.referenceOnly, 1);
  const hist = r.documents.find((d) => d.name === "上年台账.xlsx");
  assert.equal(hist.referenceOnly, true);
});

test("断点键=内容hash+解析器版本：版本变键变，与 mtime 无关", async () => {
  const projectRoot = tmp();
  const materialIndex = [{ name: "a.xlsx", path: "资料/a.xlsx" }];
  const mk = (version) => makeExtractor({ "a.xlsx": { ok: true, hash: "samehash", version, text: "t", fields: FULL_FIELDS } });
  const r1 = await profileProjectMaterials({ projectRoot, materialIndex, extractor: mk("ext-1.0") });
  const r2 = await profileProjectMaterials({ projectRoot, materialIndex, extractor: mk("ext-1.0") });
  const r3 = await profileProjectMaterials({ projectRoot, materialIndex, extractor: mk("ext-2.0") });
  assert.equal(r1.documents[0].checkpointKey, r2.documents[0].checkpointKey);
  assert.notEqual(r1.documents[0].checkpointKey, r3.documents[0].checkpointKey);
});

test("硬验收：换两种行业+任意文件名，同一编排代码不加分支", async () => {
  const projectRoot = tmp();
  const arbitraryNames = ["随便起的名字（终版2）.xlsx", "FY23 FINAL-final(2).pdf"];
  const run = async (industry) => profileProjectMaterials({
    projectRoot,
    industry,
    materialIndex: arbitraryFiles(industry),
    extractor: makeExtractor(Object.fromEntries(arbitraryFiles(industry).map((f) => [f.name, f.result]))),
  });
  function arbitraryFiles(ind) {
    return [
      { name: arbitraryFiles0[0], path: `资料/${arbitraryFiles0[0]}`, result: { ok: true, hash: "a", version: "v", text: "t", fields: { ...FULL_FIELDS, validScope: "本期" } } },
      { name: arbitraryFiles0[1], path: `资料/${arbitraryFiles0[1]}`, result: { ok: true, hash: "b", version: "v", text: "t", fields: { period: "2023", currency: "CNY" } } },
    ];
  }
  const arbitraryFiles0 = arbitraryNames;
  const wy = await run({ name: "商业物业", requiredFields: ["period", "currency", "unit", "amountNature", "joinKeys"] });
  const it = await run({ name: "信息化项目", requiredFields: ["period", "currency", "unit", "amountNature", "validScope"] });
  assert.equal(wy.industry, "商业物业");
  assert.equal(it.industry, "信息化项目");
  // 两份画像的行业必填缺口不同，但走的是同一函数
  assert.equal(wy.coverage.analyzed, 1); // 物业必填五件齐的那件完成分析
  assert.ok(!wy.gaps.some((g) => g.kind === "missing_field" && /validScope/.test(g.detail))); // 物业不要求 validScope，不得挂此缺口
  const itDoc2 = it.documents.find((d) => d.name === arbitraryNames[1]);
  assert.ok(it.gaps.some((g) => g.documentId === itDoc2.id && g.kind === "missing_field" && /validScope/.test(g.detail)));
});

test("项目名片：从 project_profile/project_brief.md 取权威主体与期间，缺档明确报缺", async () => {
  const projectRoot = tmp();
  mkdirSync(join(projectRoot, "project_profile"), { recursive: true });
  writeFileSync(join(projectRoot, "project_profile", "project_brief.md"), "# 项目名片\n\n- 被审计单位：某某商贸有限公司。\n- 审计范围：2023 年度采购业务。\n- 审计期间：2023-01-01 至 2023-12-31。\n", "utf-8");
  const card = readProjectCard(projectRoot);
  assert.match(card.subject, /某某商贸有限公司/); // 值来自档案原文，不凭目录名猜
  assert.match(card.period, /2023/);
  assert.equal(card.source, "project_profile/project_brief.md");
  const empty = readProjectCard(tmp());
  assert.equal(empty.subject, null);
  assert.ok(empty.missing.length >= 1); // 缺档报缺，不凭目录名猜
});

test("无注入提取器时默认 fs 提取：真实文件算已收到+提取成功，无字段不算分析完成", async () => {
  const projectRoot = tmp();
  mkdirSync(join(projectRoot, "资料"), { recursive: true });
  writeFileSync(join(projectRoot, "资料", "真实文件.txt"), "合成内容-仅供测试", "utf-8");
  const r = await profileProjectMaterials({ projectRoot, materialIndex: [{ name: "真实文件.txt", path: "资料/真实文件.txt" }], reader: async () => "合成内容-仅供测试" });
  const d = r.documents[0];
  assert.equal(d.state.received, true);
  assert.equal(d.state.extracted, true);
  assert.equal(d.state.read, true);
  assert.equal(d.state.analyzed, false);
  assert.ok(d.hash && d.hash.length >= 32);
  assert.equal(r.coverage.analyzed, 0);
});
