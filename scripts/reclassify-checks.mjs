// p6 收口专项（2026-11-20 用户拍板「AI 判断替代人的判断，AI 分+打状态」）：
// 378 片段逐条 AI 重判状态档（六值枚举），产出改判提案（不直接入账——提案人审/抽核后 --apply 才走 pi-ctl amend 落账）。
// 用法：node scripts/reclassify-checks.mjs --limit 20            # 试判 20 条
//       node scripts/reclassify-checks.mjs                        # 全量提案
//       node scripts/reclassify-checks.mjs --apply                # 提案变改判（逐个 pi-ctl amend，留痕）
import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.env.AUDIT_PROJECT_ROOT ?? "";
const ISSUES_DIR = join(ROOT, "issues");
const OUT_DIR = join(ROOT, "analysis", "reclassify-20261120");

const STATE_ENUM = ["证实", "证伪", "信息缺失-待资料", "信息缺失-待访谈", "待核", "作废"];
const CONCLUSION2STATE = { confirmed: "证实", refuted: "证伪", insufficient: "信息缺失-待资料", suspect: "待核", finding: "证实（finding·合理性存疑）" };

const SYS = `你是内部审计核查结论的状态复核员。读一个核查片段（subject/facts/logic/basis/原结论），按六值封闭枚举重判它该标的状态：
- 证实：查证属实=问题成立（有异常/偏离/缺陷/缺失，构成审计发现）。只给真问题。
- 证伪：查了、不成立或一切正常——核查过程记录、合规确认、"无异常/一致/齐全/可复现"类的正常结论一律这档（留痕不进问题清单）。
- 信息缺失-待资料：缺材料，要找被审计单位补。
- 信息缺失-待访谈：缺材料，要访谈。
- 待核：登记了但还没查/证据链没收口。
- 作废：登记错了、重复了、内容损坏不可用（如 facts 为 "[object Object]" 这类坏件）。
纪律：只判状态档，不定性（不写违规/造假/损失/分级）；拿不准的给「待核」并在理由写"待人工裁定"；改写原文语义即算错。
回执 JSON：{"newState":"<六值之一>","reason":"<一句人话理由，锚到内容>","contentChanged":true/false}`;

const SCHEMA = {
  name: "reclassify", strict: true,
  schema: {
    type: "object",
    properties: {
      newState: { type: "string", enum: STATE_ENUM },
      reason: { type: "string" },
      contentChanged: { type: "boolean" },
    },
    required: ["newState", "reason", "contentChanged"], additionalProperties: false,
  },
};

const arg = (argv, k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const has = (argv, k) => argv.includes(`--${k}`);

async function judgeOne(models, rec) {
  const user = `片段编号 ${rec.issueId}（程序 ${rec.programId}／核查单 ${rec.checkId}）\n原结论：${rec.conclusion}（对应状态：${CONCLUSION2STATE[rec.conclusion] ?? rec.conclusion}）\n核查对象：${rec.subject ?? ""}\n事实白描：${String(rec.facts ?? "").slice(0, 1200)}\n结论逻辑：${String(rec.logic ?? "").slice(0, 600)}\n依据：${String(rec.basis ?? "").slice(0, 300)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const out = await models.simpleChat(SYS, user, SCHEMA);
      if (out?.newState && STATE_ENUM.includes(out.newState)) return out;
    } catch { /* 重试 */ }
  }
  return { newState: "待核", reason: "AI 三次未给合法回执，待人工裁定", contentChanged: false };
}

async function main() {
  const argv = process.argv.slice(2);
  const models = await loadHub();
  const frags = [];
  for (const fn of readdirSync(ISSUES_DIR)) {
    const m = /^frag-(ISS-\d+)\.json$/.exec(fn);
    if (!m) continue;
    try { frags.push({ issueId: m[1], ...JSON.parse(readFileSync(join(ISSUES_DIR, fn), "utf-8")) }); } catch { /* 坏件跳过 */ }
  }
  frags.sort((a, b) => Number(a.issueId.slice(4)) - Number(b.issueId.slice(4)));
  const limit = Number(arg(argv, "limit") ?? 0);
  const doApply = has(argv, "apply");
  const batch = limit > 0 ? frags.slice(0, limit) : frags;
  mkdirSync(OUT_DIR, { recursive: true });

  // 断点续跑：提案文件已判过的跳过
  const propPath = join(OUT_DIR, "改判提案.jsonl");
  const done = new Set();
  if (existsSync(propPath)) for (const line of readFileSync(propPath, "utf-8").split(/\r?\n/)) { try { const j = JSON.parse(line); if (j.issueId) done.add(j.issueId); } catch { /* */ } }
  const todo = batch.filter((f) => !done.has(f.issueId));
  console.log(`片段 ${frags.length}，本批 ${batch.length}，已判过跳过 ${done.size}，待判 ${todo.length}`);

  const CONC = 5;
  let cursor = 0;
  const workers = Array.from({ length: CONC }, async () => {
    while (cursor < todo.length) {
      const rec = todo[cursor++];
      const out = await judgeOne(models, rec);
      const row = {
        issueId: rec.issueId, programId: rec.programId, checkId: rec.checkId,
        oldConclusion: rec.conclusion, oldState: CONCLUSION2STATE[rec.conclusion] ?? rec.conclusion,
        newState: out.newState, reason: out.reason, contentChanged: out.contentChanged,
        subject: String(rec.subject ?? "").slice(0, 120),
      };
      writeFileSync(propPath, JSON.stringify(row, null, 0) + "\n", { flag: "a", encoding: "utf-8" });
      console.log(`${rec.issueId}: ${row.oldState} → ${out.newState}｜${out.reason.slice(0, 60)}`);
    }
  });
  await Promise.all(workers);

  if (doApply) {
    const { execFileSync } = await import("node:child_process");
    let applied = 0;
    for (const line of readFileSync(propPath, "utf-8").split(/\r?\n/).filter(Boolean)) {
      const row = JSON.parse(line);
      const target = { 证伪: "refuted", 作废: "suspect", 待核: "suspect", 证实: null, "信息缺失-待资料": null, "信息缺失-待访谈": null }[row.newState];
      // 只自动落「降档类」改判（证实→证伪/作废）；升档与信息缺失类交人工/流程
      if (!target) continue;
      if (row.oldConclusion === target) continue;
      execFileSync("node", ["scripts/pi-ctl.mjs", "amend", "--run-dir", process.env.AUDIT_RUN_DIR ?? "", "--project-root", ROOT, "--caller", "pi-main",
        "--check-id", row.checkId, "--program", row.programId, "--to", target,
        "--reason", `AI 状态复核（2026-11-20 用户拍板 AI 判断）：${row.reason}`], { stdio: "pipe" });
      applied++;
      console.log(`amend ✓ ${row.checkId} → ${target}`);
    }
    console.log(`改判落账 ${applied} 条（升档/信息缺失类不落，留人工）`);
  }
  console.log("DONE", propPath);
}

async function loadHub() {
  const p = (await import("../src/models.mjs")).providerConnection();
  const url = p.baseUrl.replace(/\/$/, "") + "/chat/completions";
  return {
    async simpleChat(system, user, schema) {
      const body = {
        model: process.env.AUDIT_DEFAULT_MODEL_ID ?? "qwen-max",
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
        response_format: { type: "json_schema", json_schema: schema },
        max_tokens: 800, temperature: 0,
      };
      const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${p.apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      if (!res.ok) throw new Error(`hub ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const d = await res.json();
      return JSON.parse(d.choices[0].message.content);
    },
  };
}

main().catch((e) => { console.error(e); process.exit(1); });
