// A/B 调度基准驱动器（正确性整改 B 验收）：同一合成输入＋同一套检查（复核/QA/探针/闸全跑），
// 假派发带模拟延迟（模型/工具墙钟），仅调度不同。供 A（正确性修复＋旧调度）/B（新调度）两树各跑。
// 用法：node tests/bench-s4-schedule.mjs --groups 4 [--wp-ms 300] [--merge-ms 800] [--verify-ms 400] [--fdwp-ms 300]
//        [--mode fresh|cached] [--out <结果.json>]
// fresh=首跑（全量派发）；cached=同 runDir 续跑（全部同号复用——缓存命中路径）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFlow2S4 } from "../scripts/flow2-s4.mjs";
import { acquire } from "../src/control.mjs";
import { writePaper } from "./xlsx-paper-fixture.mjs";
import { spawnSync } from "node:child_process";
import { PY } from "../src/py-cmd.mjs";

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i >= 0 ? process.argv[i + 1] : d; };
const GROUPS = Number(arg("groups", 4));
const WP_MS = Number(arg("wp-ms", 300));
const MERGE_MS = Number(arg("merge-ms", 800));
const VERIFY_MS = Number(arg("verify-ms", 400));
const FDWP_MS = Number(arg("fdwp-ms", 300));
const MODE = arg("mode", "fresh");
const OUT = arg("out", null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dir = mkdtempSync(join(tmpdir(), "s4bench-"));
const root = join(dir, "project"), runDir = join(dir, "run");
mkdirSync(runDir, { recursive: true });
mkdirSync(join(root, "issues"), { recursive: true });
mkdirSync(join(root, "project_profile"), { recursive: true });
writeFileSync(join(root, "project_profile", "project_brief.md"), "# t\n\n- 被审计单位：甲公司\n- 审计范围：采购\n- 审计期间：2023-01-01 至 2023-12-31\n", "utf-8");
acquire(runDir, "bench", { caller: "bench", flowVersion: "flow-v2", projectRoot: root });

// 素材包夹具（同 s4-selftest 口径）
const mkPack = (issueId) => {
  mkdirSync(join(root, "evidence"), { recursive: true });
  writeFileSync(join(root, "evidence", "a.xlsx"), "x", "utf-8");
  mkdirSync(join(root, "materials", issueId), { recursive: true });
  writeFileSync(join(root, "materials", issueId, "manifest.json"), JSON.stringify({
    issueId, programId: "P01", revision: 1,
    facts: `白描事实：${issueId} 的成套素材（基准夹具）`,
    evidence: [{ file: "evidence/a.xlsx" }],
    details: [{ table: "核对明细", rows: 1, columns: ["键", "值"] }],
    trail: [{ read: "夹具资料 p1", conclusion: "夹具结论" }],
  }), "utf-8");
  writeFileSync(join(root, "materials", issueId, "detail.jsonl"), JSON.stringify({ table: "核对明细", 键: "k", 值: 1 }) + "\n", "utf-8");
};
for (let i = 1; i <= GROUPS; i++) {
  const id = `ISS-${i}`;
  writeFileSync(join(root, "issues", `frag-${i}.json`), JSON.stringify({ issueId: id, facts: `白描事实：第 ${i} 号合同少记保证金 ${i}000 元`, evidence: [{ file: "evidence/a.xlsx", fp: `fp-${i}` }], programId: `P${String(i).padStart(2, "0")}`, checkId: `C-${i}`, conclusion: "confirmed" }), "utf-8");
  mkPack(id);
}
const covOf = (prompt) => JSON.parse(String(prompt).split("\n").find((l) => l.startsWith("验收对象版本："))?.slice("验收对象版本：".length) ?? "[]");
const calls = { wp: 0, merge: 0, verify: 0, qa: 0, findings: 0, fdwp: 0, fdReview: 0 };
const writeFdPaper = (fdId, sourceIssues) => {
  const rel = join("analysis", "问题底稿", `问题底稿_${fdId}_基准事项.xlsx`);
  const abs = join(root, rel);
  mkdirSync(join(abs, ".."), { recursive: true });
  const py = `import sys\nfrom openpyxl import Workbook\nwb=Workbook()\nws=wb.active\nws.title="测试程序"\nws.append(["事项","内容"])\nws.append(["并归溯源","本发现由核查底稿 ${sourceIssues.join("、")} 并归而来"])\nwb.save(sys.argv[1])`;
  const r = spawnSync(PY.cmd, [...PY.args, "-c", py, abs], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(r.stderr);
  return rel;
};

const deps = {
  openRun: async (rd, opts = {}) => ({ ctx: {}, cwd: opts.cwd, runDir: rd, root: { id: "r", commit: async (fn) => fn({ doc: async () => ({ receipts: [] }) }) }, close: async () => {} }),
  answerText: async (_r, s) => s.answer ?? "",
  abandonRequest: async () => "none",
  reviewDeliverable: async () => ({ approved: false, awaitingClearance: true }), // 停在 G4（不消耗人审）
  now: () => Date.now(),
  spawnPy: async (script, argv) => { mkdirSync(join(argv[1], ".."), { recursive: true }); writeFileSync(argv[1], "fake-render", "utf-8"); return { code: 0, text: "OK", out: "OK", err: "" }; },
  paperProbes: async () => [],
  dispatch: async (run, agent, prompt, opts = {}) => {
    const rid = opts.requestId ?? "";
    if (rid.startsWith("flow2-s4:merge:")) {
      calls.merge++;
      await sleep(MERGE_MS); // 归并慢
      const ids = [...new Set([...prompt.matchAll(/(ISS-\d+)（v/g)].map((m) => m[1]))];
      const rows = ids.map((id) => ({ issueId: id, rowId: `L-${id}`, text: `白描事实 ${id}` }));
      mkdirSync(join(root, "analysis"), { recursive: true });
      const tag = rid.slice("flow2-s4:merge:".length).split(":")[0];
      const listRel = tag === "main" ? join("analysis", "问题清单候选.md") : join("analysis", `问题清单候选_${tag}.md`);
      writeFileSync(join(root, listRel), `# 问题清单候选\n\n${rows.map((r) => `- ${r.rowId}｜${r.text}`).join("\n")}\n`, "utf-8");
      return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ segment: "flow2-s4", rows, done: true }) };
    }
    if (rid.startsWith("flow2-s4:wp:")) {
      calls.wp++;
      const slowFirst = Number(process.argv.includes("--slow-first") ? process.argv[process.argv.indexOf("--slow-first") + 1] : 1);
      await sleep(rid.includes(":P01:") ? WP_MS * slowFirst : WP_MS); // 编制延迟（--slow-first：首组慢，B-1 反例剖面）
      const ids = [...new Set([...prompt.matchAll(/(ISS-\d+)（线索号/g)].map((m) => m[1]))];
      const wps = ids.map((id) => ({ issueId: id, wpId: `WP-${id}`, file: writePaper(root, id, `结论层白描（基准夹具 ${id}）。素材包整合制。`) }));
      return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ wps, done: true }) };
    }
    if (rid.startsWith("flow2-s4:verify:")) {
      if (rid.endsWith(":qa")) calls.qa++; else calls.verify++;
      await sleep(VERIFY_MS); // 复核延迟
      const cov = covOf(prompt);
      return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify(rid.endsWith(":qa") ? { fail_items: [], coverage: cov, done: true } : { checks: [], coverage: cov, done: true }) };
    }
    if (rid.startsWith("flow2-s4:findings:")) {
      calls.findings++;
      const ids = [...prompt.matchAll(/(ISS-\d+)/g)].map((m) => m[1]);
      const uniq = [...new Set(ids)];
      const half = Math.ceil(uniq.length / 2);
      const mk = (list, gi) => ({ aspect: `管理方面${gi}`, findings: list.map((id, i) => ({ fdId: `FD-${gi * 10 + i + 1}`, title: `发现${id}`, sourceIssues: [id], narrative: `台账记录与合同约定不符：台账记 ${10000 + Number(id.slice(4))} 元、合同定 ${20000 + Number(id.slice(4))} 元，差异 ${30000 + Number(id.slice(4))} 元元，可能多结算服务费` })) });
      return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ done: true, groups: [mk(uniq.slice(0, half), 1), mk(uniq.slice(half), 2)] }) };
    }
    if (rid.startsWith("flow2-s4:fdwp:")) {
      calls.fdwp++;
      await sleep(FDWP_MS); // FD 编制延迟
      const gi = Number(rid.slice("flow2-s4:fdwp:g".length).split(":")[0]);
      const fdIds = [...new Set([...prompt.matchAll(/(FD-\d+)/g)].map((m) => m[1]))];
      const fdPapers = fdIds.map((fdId) => {
        const src = [`ISS-${fdId.slice(3)}`]; // 夹具口径：结构机械派号后 FD-k ↔ ISS-k（sourceIssues 单源在结构件）
        return { fdId, file: writeFdPaper(fdId, src.length ? src : ["ISS-1"]) };
      });
      return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify({ fdPapers, done: true }) };
    }
    if (rid.startsWith("flow2-s4:review:")) {
      calls.fdReview++;
      const cov = covOf(prompt);
      return { status: "done", conversationId: "c", requestId: rid, answer: JSON.stringify(rid.endsWith(":qa") ? { fail_items: [], coverage: cov, done: true } : { checks: [], coverage: cov, done: true }) };
    }
    throw new Error(`意外派发 ${rid}`);
  },
};

const t0 = Date.now();
const argv = ["--project-root", root, "--run-dir", runDir, "--caller", "bench", "--issues-dir", join(root, "issues")];
if (MODE === "cached") await runFlow2S4(argv, deps); // 先跑一遍铺底
const w0 = Date.now();
const r = await runFlow2S4(argv, deps);
const wallMs = Date.now() - w0;
const totalMs = Date.now() - t0;
const out = { mode: MODE, groups: GROUPS, wallMs, totalMs, calls, zero: r.zero, packages: r.packages?.length, reviewAwaiting: r.review?.awaitingClearance === true };
console.log(JSON.stringify(out, null, 1));
if (OUT) writeFileSync(OUT, JSON.stringify(out, null, 1), "utf-8");
rmSync(dir, { recursive: true, force: true });
