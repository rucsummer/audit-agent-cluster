// 模板故障只仿真文件读取，S1 只用假 host/派发/审改；不触碰仓模板或真实审批。
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runFlow2S1Service } from "../scripts/flow2-s1.mjs";
import { acquire } from "../src/control.mjs";
import { acquireProjectRunLock } from "../src/run-lock.mjs";
import * as reg from "../src/materials-registry.mjs";

const artifacts = fileURLToPath(new URL("./_artifacts/merge-20261122/", import.meta.url));
const templatePath = fileURLToPath(new URL("../模板/通知书模板.md", import.meta.url));
const originalRead = fs.readFileSync;
const BRIEF = "- 被审计单位：甲公司\n- 审计期间：2024\n- 审计范围：外包核查\n";

function fixture(t, items = []) {
  fs.mkdirSync(artifacts, { recursive: true });
  const root = fs.mkdtempSync(join(artifacts, "s1-template-"));
  const runDir = join(root, "run");
  fs.mkdirSync(join(root, "project_profile"));
  fs.mkdirSync(runDir);
  fs.writeFileSync(join(root, "project_profile", "project_brief.md"), BRIEF, "utf-8");
  assert.equal(acquire(runDir, "pi-main", { caller: "pi-main", flowVersion: "flow-v2", projectRoot: root }).ok, true);
  const lock = acquireProjectRunLock(root, { script: "s1-regression-test", runDir });
  t.after(() => {
    lock.release();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const calls = { open: 0, dispatch: [], review: [], render: 0, close: 0 };
  const deps = {
    openRun: async () => { calls.open++; return { close: async () => { calls.close++; } }; },
    dispatch: async (run, agent, prompt, opts) => {
      { const _rb = handleReviewDispatch(agent, opts.requestId, prompt); if (_rb) { calls.dispatch.push({ agent, prompt, requestId: opts.requestId }); return _rb; } } // A3 复核假回执
      calls.dispatch.push({ agent, prompt, requestId: opts.requestId });
      fs.mkdirSync(join(root, "deliverables"), { recursive: true });
      fs.writeFileSync(join(root, "deliverables", "审计通知书.docx"), Buffer.alloc(4096, 65));
      return { status: "done", conversationId: "fake-notice", requestId: opts.requestId, answer: JSON.stringify({ segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items, done: true }) };
    },
    answerText: async (run, st) => st.answer ?? JSON.stringify({ segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items, done: true }), // A3：复核回执透传，通知书仍兜底
    reviewDeliverable: async (run, opts) => {
      calls.review.push(opts);
      return { awaitingClearance: true, approved: false };
    },
    renderMaterialsXlsx: async () => {
      calls.render++;
      fs.mkdirSync(join(root, "deliverables"), { recursive: true });
      fs.writeFileSync(join(root, "deliverables", "资料清单.xlsx"), "fake-xlsx");
    },
    now: Date.now,
  };
  return { root, runDir, calls, deps, run: () => runFlow2S1Service(["--project-root", root, "--run-dir", runDir], deps, lock) };
}

function mockTemplate(t, read) {
  const method = t.mock.method(fs, "readFileSync", (...args) => {
    if (typeof args[0] === "string" && resolve(args[0]) === resolve(templatePath)) return read();
    return originalRead(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { method.mock.restore(); syncBuiltinESMExports(); });
}

for (const [name, read, reason] of [
  ["缺失", () => { throw Object.assign(new Error("fixture missing"), { code: "ENOENT" }); }, /ENOENT/],
  ["空文件", () => "", /空/],
  ["全空白", () => " \t\r\n　", /空/],
  ["不可读", () => { throw Object.assign(new Error("fixture unreadable"), { code: "EACCES" }); }, /EACCES/],
]) {
  test(`通知模板${name}必须停线，禁止降级自由格式`, async (t) => {
    const f = fixture(t);
    mockTemplate(t, read);
    await assert.rejects(f.run(), (error) => {
      assert.equal(error.code, "NOTICE_TEMPLATE");
      assert.match(error.message, /通知书模板/);
      assert.match(error.message, /fail-closed/);
      assert.match(error.message, reason);
      assert.ok(error.message.includes(templatePath));
      return true;
    });
    assert.equal(f.calls.open, 0);
    assert.equal(f.calls.dispatch.length, 0);
    assert.equal(f.calls.review.length, 0);
    assert.equal(f.calls.render, 0);
    assert.equal(fs.existsSync(join(f.runDir, "jobs.jsonl")), false);
  });
}

test("正常仓模板完整内联，签发要素仍待人填实；既有使用与续跑不变", async (t) => {
  const template = originalRead(templatePath, "utf-8");
  assert.ok(template.trim());
  const f = fixture(t, [{ name: "合同原件", note: "核对合同约定" }]);
  const result = await f.run();
  assert.equal(result.ok, true);
  assert.equal(result.review.awaitingClearance, true);
  const prompt = f.calls.dispatch[0].prompt;
  assert.ok(prompt.includes(template), "模板原文须内联，不能只给项目根外路径");
  assert.match(prompt, /严格按下方模板/);
  assert.match(prompt, /文号年号与序号、签发日期、项目负责人与审计小组组员名单一律留占位「待人工填实」/);
  assert.match(prompt, /禁止编造/);
  assert.match(prompt, /盖章件才生效/);
  assert.ok(!prompt.includes("逐项齐备：项目名称"), "不保留自由格式降级分支");
  assert.deepEqual(f.calls.review[0].deliverables, [join("deliverables", "审计通知书.docx"), join("deliverables", "资料清单.xlsx")]);
  const sent = JSON.parse(originalRead(join(f.root, reg.LEDGER_DIR, "发送留痕.json"), "utf-8"));
  assert.equal(sent.sentAt, null);
  assert.equal((await f.run()).ok, true);
  assert.equal(f.calls.dispatch.filter((c) => String(c.requestId).startsWith("flow2-s1:notice-draft")).length, 1, "续跑不重复派发（复核任务同号复用不计）"); // A3：复核双岗派发存在但幂等
  assert.equal(f.calls.close, 2);
});

test("首跑、G2 返工和续跑的待到位视图均排除 retired，账上仍保留退役记录", async (t) => {
  const items = [
    { name: "剔除合同", note: "不应复活" },
    { name: "剔除流水", note: "不应复活" },
    { name: "有效台账", note: "核查" },
    { name: "有效凭证", note: "已向人工请求" },
    { name: "在卷报表", existing: true },
  ];
  const f = fixture(t, items);
  reg.init(f.root);
  const records = items.map((item) => reg.demand(f.root, { ...item, ...(item.existing ? { status: "已到位" } : {}) }).item);
  assert.equal(reg.markRequested(f.root, records[1].itemId, { by: "fixture" }).ok, true);
  assert.equal(reg.markRequested(f.root, records[3].itemId, { by: "fixture" }).ok, true);
  for (const item of records.slice(0, 2)) assert.equal(reg.retire(f.root, item.itemId, { reason: "fixture 排除" }).ok, true);
  const checkPending = () => {
    const pending = JSON.parse(originalRead(join(f.root, reg.LEDGER_DIR, "待到位.json"), "utf-8"));
    const ledger = JSON.parse(originalRead(join(f.root, reg.LEDGER_DIR, reg.LEDGER_FILE), "utf-8"));
    assert.equal(pending.version, ledger.version);
    assert.deepEqual(pending.items.map((item) => [item.itemId, item.status]), [
      [records[2].itemId, "拟索取"], [records[3].itemId, "已索取"],
    ]);
    assert.equal(ledger.items.filter((item) => item.retired).length, 2);
    assert.equal(ledger.items.length, 5, "退役记录不删除、不复活或新增副本");
  };
  let first = true;
  f.deps.reviewDeliverable = async (run, opts) => {
    checkPending();
    if (first) {
      first = false;
      await opts.revise("fixture 返工意见", 1);
      checkPending();
    }
    return { awaitingClearance: true, approved: false };
  };
  assert.equal((await f.run()).ok, true);
  checkPending();
  assert.equal((await f.run()).ok, true);
  checkPending();
  assert.equal(f.calls.dispatch.filter((c) => String(c.requestId).startsWith("flow2-s1:notice-draft")).length, 2, "只有首派与一次假返工，续跑零重复派发（复核双岗同号复用不计）"); // A3
});
