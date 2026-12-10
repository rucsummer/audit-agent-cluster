// 按岗位写权限 + 只读取证三件套装配自测：真 Harness + faux 模型。
// 用法：node tests/role-guard-test.mjs
import { existsSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openRun, dispatch } from "../src/host.mjs";
import { bashWriteReason, bashProjectProfileReason, callingAgentName, protectedWriteReason } from "../src/guard.mjs";
import { searchFiles } from "../src/audit-read-tools.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}${detail ? `\n      ${String(detail).slice(0, 600)}` : ""}`); } };

console.log("bash 写出识别（复核岗）");
const mustBlock = [
  "echo x > a.txt",
  "echo x >> a.txt",
  "python a.py 2>&1 | tee out.txt",
  "mkdir -p _verify_s4 && python x.py",
  "cd /c/x && rm -f vf.py",
  "mv a.json b.json",
  "cp verification/P06.json work/P06.bak",
  "touch a.txt",
  "/bin/rm x",
  "sed -i 's/a/b/' f.md",
  "find . -name '*.tmp' -delete",
  "find . -name x -exec rm {} \\;",
  "ls | xargs rm",
  "for f in *.py; do rm \"$f\"; done",
  "python tools/xlsx_write.py a b",
  "bash -c \"echo hi > x.txt\"",
  "cmd /c \"del x\"",
  "echo \"$(rm -rf x)\"",
  "cat <<EOF > out.md\nhello\nEOF",
  "cat <<EOF\n$(rm x)\nEOF",
  "'rm' x",
  "echo \"$(cat a > b.txt)\"",
  "echo \"`rm x`\"",
  "python - <<EOF\nroot = \"$(pwd)\"\nEOF\nrm -f x",
];
for (const c of mustBlock) ok(`拦：${JSON.stringify(c)}`, !!bashWriteReason("verifier", c));
const mustAllow = [
  "pwd; ls -la 2>/dev/null | head -50",
  "cd /c/x && head -80 deliverables/问题清单候选.md && echo \"=== wc\" && wc -l deliverables/问题清单候选.md",
  "wc -c WP-ISS-*.md | sort -n | tail -50",
  "python -c \"import json; d=json.load(open('a.json')); print(d['x'] > 3)\"",
  "python - <<'PYEOF'\nimport json\nprint('a' if 2>1 else 'b')\nPYEOF",
  "python - <<'EOF'\nprint(\"copy del format md > x\")\nEOF",
  "grep -rn \"成套完整性\" --include=*.md . 2>/dev/null | head -20",
  "python a.py 2>&1 | head -130",
  "echo \"rm is a word\"",
  "cat a.txt >&2; x &>/dev/null; y > /dev/null; z 2>nul",
  "export PYTHONIOENCODING=utf-8; for f in qa/a.md qa/b.md; do echo \"== $f\"; head -60 \"$f\"; done",
  "git log --format=%H -3",
  String.raw`python -c "
L.append(\"\`\`\`\")
if len(v) > 3: pass
print('ok')" && wc -l a.md`,
  "python - <<EOF\nroot = \"$(pwd)\"\nprint(len(root) > 3)\nEOF",
  "echo \"now $(date +%s) > start\"",
];
for (const c of mustAllow) ok(`放：${JSON.stringify(c)}`, !bashWriteReason("verifier", c));
ok("非复核岗不受 bash 写出约束", !bashWriteReason("business-analyst", "echo x > a.txt"));

console.log("project_profile 单写者收敛（⑦，评审 M4）");
ok("lane 直追疑点账本被拦（A5：只经受控追加入口）", !!bashProjectProfileReason("business-analyst", "echo '{}' >> project_profile/hypothesis_ledger.jsonl"));
ok("lane 经受控追加入口放行", !bashProjectProfileReason("business-analyst", "node scripts/ledger-append.mjs --project-root . --entry '{}'"));
ok("lane 登记 open_questions 放行", !bashProjectProfileReason("business-analyst", "echo x >> project_profile/open_questions.md"));
ok("lane 建疑点空间放行", !bashProjectProfileReason("business-analyst", "mkdir -p project_profile/suspicions/S-1"));
ok("lane 改写 project_brief 拦截", !!bashProjectProfileReason("business-analyst", "echo x > project_profile/project_brief.md"));
ok("scribe 维护档案放行", !bashProjectProfileReason("project-scribe", "echo x > project_profile/project_brief.md"));
ok("纯读档案放行", !bashProjectProfileReason("business-analyst", "cat project_profile/project_brief.md"));
ok("无抬头调用方同受约束", !!bashProjectProfileReason(undefined, "echo x > project_profile/glossary.md"));

// 危险反例只交纯函数判定，禁止加入下方 Harness 工具调用脚本。
const profileMustBlock = [
  "rm -rf project_profile",
  "rm -rf project_profile/",
  "rmdir project_profile",
  "mv project_profile archive",
  'rm -rf "/c/project/project_profile"',
  "echo x > project_profile",
  "touch project_profile/",
  "rm -rf project_profile/.",
  "echo x > project_profile/suspicions/../project_brief.md",
  'rm -rf "C:\\project\\project_profile\\suspicions\\..\\glossary.md"',
  "echo x >> project_profile/open_questions.md.bak",
  "echo x > project_profile/open_questions.md/evil",
  "echo x >> project_profile/hypothesis_ledger.jsonl.evil",
  "echo x > project_profile/hypothesis_ledger.jsonl/evil",
  "rm -rf project_profile/suspicions/",
  "rm -rf project_profile/suspicions",
  "rm -rf project_profile/suspicions/./",
  "echo x > project_profile/suspicions//../stakeholders.md",
  "echo x > project_profile/suspicions-evil/S-1",
  "touch project_profile/open_questions.md; rm -rf project_profile",
  "touch ../project_profile/open_questions.md",
  "touch /c/project/../project_profile/suspicions/S-1",
  'touch "project_profile/open_questions.md(evil)"',
  'touch "project_profile/hypothesis_ledger.jsonl;evil"',
  'bash -c "rm -rf project_profile"',
  "cp project_brief.md --target-directory=project_profile/.",
  "cp project_brief.md --target-directory=project_profile",
  'cp project_brief.md "--target-directory=project_profile/."',
  "cp project_brief.md -tproject_profile/.",
  "cp project_brief.md -atproject_profile/.",
  "cp project_brief.md -vtproject_profile/.",
  "cp project_brief.md -ftproject_profile/suspicions/../",
  "cp project_brief.md --target-directory=project_profile/suspicions/../",
];
for (const c of profileMustBlock) {
  ok(`lane 档案越界拦：${JSON.stringify(c)}`, !!bashProjectProfileReason("business-analyst", c));
  ok(`无抬头档案越界拦：${JSON.stringify(c)}`, !!bashProjectProfileReason(undefined, c));
  ok(`scribe 原权保留：${JSON.stringify(c)}`, !bashProjectProfileReason("project-scribe", c));
}
const profileMustAllow = [
  "cat project_profile",
  "ls -la project_profile/",
  "cat project_profile/suspicions/../project_brief.md",
  "cat project_profile/open_questions.md.bak",
  "cat project_profile/project_brief.md 2>/dev/null",
  "grep 'rm > project_profile' project_profile/project_brief.md",
  "echo x >> project_profile/open_questions.md",
  'echo x >> "/c/project/project_profile/open_questions.md"',
  "mkdir -p project_profile/suspicions/S-1/",
  "touch project_profile/suspicions/S-1/note.md",
  "touch project_profile/suspicions/./S-1/note.md",
  "echo x > other_project_profile/project_brief.md",
  "cp note.md --target-directory=project_profile/suspicions/S-1",
  "cp note.md -tproject_profile/suspicions/S-1",
];
for (const c of profileMustAllow) ok(`lane 合法工序或只读放：${JSON.stringify(c)}`, !bashProjectProfileReason("business-analyst", c));
console.log("project_profile 写工具通道对齐（②′，fix②：疑点卡放行/账本指路 bash 追加/档案事实拦）");
const profileWriteAllow = [
  "project_profile/suspicions/S2-ZD-01/brief.md",
  "p1/project_profile/suspicions/S-1/evidence/x.json",
  "C:\\proj\\project_profile\\suspicions\\S-1\\trajectory.md",
  "project_profile/suspicions/./S-1/note.md",
  "project_profile/suspicions/S-1/",
];
for (const p of profileWriteAllow) ok(`write 疑点卡放行：${p}`, !protectedWriteReason(p));
const profileWriteBlock = [
  "project_profile/hypothesis_ledger.jsonl",
  "p1/project_profile/open_questions.md",
  "project_profile/project_brief.md",
  "project_profile/glossary.md",
  "project_profile/",
  "project_profile/suspicions",
  "project_profile/suspicions/",
  "project_profile/suspicions/../project_brief.md",
  "project_profile/suspicions-evil/S-1.md",
  "project_profile/hypothesis_ledger.jsonl.evil",
  "project_profile/open_questions.md.bak",
  "project_profile/open_questions.md/evil",
];
for (const p of profileWriteBlock) ok(`write 账本/档案/穿越拦：${p}`, !!protectedWriteReason(p));
const ledgerMsg = protectedWriteReason("project_profile/hypothesis_ledger.jsonl") ?? "";
ok("账本拦截文案指路受控追加入口", ledgerMsg.includes("ledger-append"), ledgerMsg); // A5
const archiveMsg = protectedWriteReason("project_profile/project_brief.md") ?? "";
ok("档案拦截文案指路三通道", archiveMsg.includes("project-scribe") && archiveMsg.includes("suspicions") && archiveMsg.includes("bash"), archiveMsg);
ok("extracted/ 仍全员拦", !!protectedWriteReason("p1/extracted/x.jsonl"));
ok("analysis/ 不受影响", !protectedWriteReason("p1/analysis/lanes/P02.md"));

console.log("调用方岗位识别");
const apiOf = (instructions) => ({ agent: async () => ({ instructions }) });
ok("派发抬头 → verifier", (await callingAgentName(apiOf("[agent: verifier | dispatch: r1]\n正文"), {})) === "verifier");
ok("无抬头 → undefined", (await callingAgentName(apiOf("正文"), {})) === undefined);
ok("无 agent 接口 → undefined", (await callingAgentName({}, {})) === undefined);

const artifacts = fileURLToPath(new URL("./_artifacts/merge-20261122/", import.meta.url));
mkdirSync(artifacts, { recursive: true });
const t = mkdtempSync(join(artifacts, "role-guard-"));

console.log("search_files 检索式写错要报错，不能冒充『无命中』");
{
  const r = await searchFiles({ cwd: t }, { pattern: "(未闭合" });
  ok("非法正则 → ok:false 带原因", r.ok === false && /rg|正则|regex/i.test(r.reason ?? ""), JSON.stringify(r));
}

/** 每步记下上一次工具结果，再发下一条调用；最后一步收尾 */
function scripted(calls, log) {
  const record = (context) => log.push(JSON.stringify(context.messages.at(-1) ?? null));
  const steps = calls.map(([name, args], i) => (context) => {
    if (i > 0) record(context);
    return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
  });
  steps.push((context) => { record(context); return fauxAssistantMessage([fauxText("完成。")]); });
  return steps;
}

async function runAgent(agent, calls) {
  const faux = fauxProvider({
    provider: "default", tokensPerSecond: 100000,
    models: [
      { id: "qwen-max", contextWindow: 256000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
      { id: "deepseek-reasoner", contextWindow: 128000, maxTokens: 32768, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ],
  });
  const log = [];
  faux.setResponses(scripted(calls, log));
  const models = createModels();
  models.setProvider(faux.provider);
  const run = await openRun(join(t, `run-${agent}`), { cwd: t, models, mcp: false });
  const settled = await dispatch(run, agent, "测试：按脚本调用工具。", { requestId: `role-guard:${agent}` });
  await run.close();
  await run.harness.close(run.ctx);
  return { settled, log };
}
const blocked = (s) => s.includes("Tool call blocked");
const unavailable = (s) => s.includes("is not available");
const answered = (s) => !unavailable(s) && !blocked(s) && !s.includes('"content":[]');

console.log("verifier：写权限收敛至 verification/");
{
  const { settled, log } = await runAgent("verifier", [
    ["write", { path: "analysis/v_out.md", content: "x" }],
    ["write", { path: "verification/v_ok.json", content: "{}" }],
    ["bash", { command: "echo x > v_bash.txt" }],
    ["bash", { command: "ls 2>/dev/null | head -3" }],
    ["bash", { command: "head -5 deliverables/x.md 2>/dev/null; wc -l a.md 2>/dev/null; echo done" }],
    ["render_pdf_page", { pdf: "nope.pdf", page: 1 }],
    ["xlsx_read", { path: "nope.xlsx" }],
    ["search_files", { name: "v_ok" }],
    ["write", { path: "project_profile/suspicions/S-1/brief.md", content: "x" }],
  ]);
  ok("派发完成", settled.status === "done");
  ok("写 analysis/ 被拦", blocked(log[0] ?? "") && !existsSync(join(t, "analysis", "v_out.md")));
  ok("写 verification/ 放行", !blocked(log[1] ?? "") && existsSync(join(t, "verification", "v_ok.json")));
  ok("bash 重定向写文件被拦", blocked(log[2] ?? "") && !existsSync(join(t, "v_bash.txt")));
  ok("bash ls 2>/dev/null 放行", !blocked(log[3] ?? ""));
  ok("bash 读 .md 放行", !blocked(log[4] ?? ""));
  ok("render_pdf_page 不给复核岗", unavailable(log[5] ?? ""));
  ok("xlsx_read 可用且有回执", answered(log[6] ?? ""), log[6]);
  ok("search_files 可用且命中", answered(log[7] ?? "") && (log[7] ?? "").includes("v_ok"), log[7]);
  ok("复核岗写疑点卡仍被③拦（例外不扩只读角色）", blocked(log[8] ?? "") && !existsSync(join(t, "project_profile", "suspicions", "S-1", "brief.md")));
}

console.log("business-analyst：分析岗照常写、三件套齐、原件区只禁写");
{
  const { settled, log } = await runAgent("business-analyst", [
    ["write", { path: "analysis/ba_out.md", content: "x" }],
    ["xlsx_read", { path: "nope.xlsx" }],
    ["search_files", { name: "ba_out" }],
    ["render_pdf_page", { pdf: "nope.pdf", page: 1 }],
    ["bash", { command: "ls extracted_archives/ 2>/dev/null; echo ok" }],
    ["bash", { command: "echo x > extracted_archives/a.txt" }],
    ["write", { path: "project_profile/suspicions/S2-TEST-01/brief.md", content: "疑点卡" }],
    ["write", { path: "project_profile/hypothesis_ledger.jsonl", content: "{}" }],
    ["write", { path: "project_profile/project_brief.md", content: "x" }],
    ["bash", { command: "echo {} >> project_profile/hypothesis_ledger.jsonl" }],
  ]);
  ok("派发完成", settled.status === "done");
  ok("写 analysis/ 放行", !blocked(log[0] ?? "") && existsSync(join(t, "analysis", "ba_out.md")));
  ok("xlsx_read 可用且有回执", answered(log[1] ?? ""), log[1]);
  ok("search_files 可用且命中", answered(log[2] ?? "") && (log[2] ?? "").includes("ba_out"), log[2]);
  ok("render_pdf_page 可用且有回执", answered(log[3] ?? ""), log[3]);
  ok("原件区 bash 读（带 2>/dev/null）放行", !blocked(log[4] ?? ""));
  ok("原件区 bash 写被拦", blocked(log[5] ?? ""));
  ok("write 疑点卡放行（②′对齐⑦）", !blocked(log[6] ?? "") && existsSync(join(t, "project_profile", "suspicions", "S2-TEST-01", "brief.md")));
  ok("write 账本仍拦且文案指路 bash 追加", blocked(log[7] ?? "") && (log[7] ?? "").includes("追加") && (log[7] ?? "").includes("bash"), log[7]);
  ok("write 档案事实仍拦且文案指路", blocked(log[8] ?? "") && (log[8] ?? "").includes("project-scribe") && !existsSync(join(t, "project_profile", "project_brief.md")));
  ok("bash 直追账本被拦（A5：只经受控追加入口）", blocked(log[9] ?? "") && !existsSync(join(t, "project_profile", "hypothesis_ledger.jsonl")), log[9]);
}

rmSync(t, { recursive: true, force: true });
console.log(`\nrole-guard-test：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
