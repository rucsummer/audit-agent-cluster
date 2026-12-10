// src/defect-registry.mjs 单元自测（零模型：mkdtemp 夹具，覆盖验收清单 D01—D08 机制层）
// 运行：node tests/defect-registry-test.mjs
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  registerFromReceipt, defectIdOf, validateReceipt, closeDefect, consume, isConsumed,
  reopenIfRecurs, listOpen, assertNotBlocked, listPendingLinks, resolvePendingLink,
  readDefects,
} from "../src/defect-registry.mjs";
import * as registry from "../src/defect-registry.mjs";
import { registerIssue, bumpIssueRevision } from "../src/issue-package.mjs";
import { humanConfirm } from "../src/gates.mjs";

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.error(`  ✗ ${name}`); } };
const t = mkdtempSync(join(tmpdir(), "defect-reg-"));
const mkRun = () => mkdtempSync(join(t, "run-"));
const R = (runDir, receipt, opts) => registerFromReceipt(runDir, receipt, opts);
// 历史人工关闭只在临时账中种入，不调用程序销项伪造验收。
const seedClosed = (runDir, defectId, { objectVersion = null } = {}) => {
  const cur = readDefects(runDir).defects.get(defectId);
  const file = join(runDir, "defects.jsonl");
  writeFileSync(file, readFileSync(file, "utf-8") + JSON.stringify({ op: "defect", defect: { ...cur, status: "closed", closedAtVersion: objectVersion } }) + "\n");
};

// ── D06：坏/缺回执一律阻断补签，绝不默认通过 ──
{
  console.log("D06 坏回执阻断");
  const runDir = mkRun();
  ok("null 回执 → blocked", R(runDir, null, { objectId: "o1", source: "qa:s4" }).blocked === true);
  ok("字符串回执 → blocked", R(runDir, "oops", { objectId: "o1", source: "qa:s4" }).blocked === true);
  ok("parseError 回执 → blocked", R(runDir, { parseError: true }, { objectId: "o1", source: "qa:s4" }).blocked === true);
  ok("缺 checkId → blocked 且给原因", (() => { const r = R(runDir, { text: "x" }, { objectId: "o1", source: "qa:s4" }); return r.blocked && /checkId/.test(r.reason); })());
  ok("缺 text → blocked", R(runDir, { checkId: "Q-1" }, { objectId: "o1", source: "qa:s4" }).blocked === true);
  ok("范围不全（coverage=partial）→ blocked", R(runDir, { checkId: "Q-1", text: "x", coverage: "partial" }, { objectId: "o1", source: "qa:s4" }).blocked === true);
  ok("validateReceipt 合法回执放行", validateReceipt({ checkId: "Q-1", text: "正文", level: "P1" }).ok === true);
  ok("坏回执登记阻断缺陷，不静默丢失", readDefects(runDir).defects.size === 1 && assertNotBlocked(runDir).ok === false);
}

// ── D01：fail 不论级别全登记；阻断级可断言，低级别不静默丢 ──
{
  console.log("D01 全量登记与分级");
  const runDir = mkRun();
  const p0 = R(runDir, { checkId: "Q-7", level: "P0", text: "金额错" }, { objectId: "pkg:P1", objectVersion: "v1", source: "qa:s4", stage: "S4" });
  const p3 = R(runDir, { checkId: "Q-8", level: "P3", text: "措辞" }, { objectId: "pkg:P1", objectVersion: "v1", source: "qa:s4", stage: "S4" });
  ok("P0 登记且 blocking", p0.ok && p0.defect.blocking === true);
  ok("P3 也登记（不静默丢）且非阻断", p3.ok && p3.defect.blocking === false);
  ok("listOpen 全级别可见（低级别有去向=triage）", listOpen(runDir).length === 2);
  ok("assertNotBlocked 被 P0 拦下", assertNotBlocked(runDir).ok === false);
  const runDir2 = mkRun();
  R(runDir2, { checkId: "Q-8", level: "P3", text: "措辞" }, { objectId: "pkg:P1", objectVersion: "v1", source: "qa:s4" });
  ok("只有低级别时 assertNotBlocked 放行（留痕不阻断）", assertNotBlocked(runDir2).ok === true);
}

// ── D02：同一 checkId 在两个对象 = 两个 defectId，不折叠 ──
{
  console.log("D02 多对象不折叠");
  const runDir = mkRun();
  const a = R(runDir, { checkId: "V-01", level: "P1", text: "引用错" }, { objectId: "pkg:A", source: "verifier:s4" });
  const b = R(runDir, { checkId: "V-01", level: "P1", text: "引用错" }, { objectId: "pkg:B", source: "verifier:s4" });
  ok("两对象两个 defectId", a.defect.defectId !== b.defect.defectId);
  ok("id 与对象绑定（换对象换 id）", b.defect.defectId === defectIdOf({ checkId: "V-01", objectId: "pkg:B", source: "verifier:s4" }));
  ok("两个都开放", listOpen(runDir).length === 2);
}

// ── D03：跨段同 checkId 各自存在；消费按（指纹+对象版本）二维屏蔽 ──
{
  console.log("D03 跨段不吞 + 版本维度消费");
  const runDir = mkRun();
  const s4 = R(runDir, { checkId: "Q-15", level: "P1", text: "底稿缺证据" }, { objectId: "pkg:A", objectVersion: "v1", source: "qa:s4", stage: "S4" });
  const s5 = R(runDir, { checkId: "Q-15", level: "P1", text: "底稿缺证据" }, { objectId: "rpt:A", objectVersion: "v1", source: "qa:s5", stage: "S5" });
  ok("S4 与 S5 同检查号 = 两条独立缺陷", s4.defect.defectId !== s5.defect.defectId && listOpen(runDir).length === 2);
  ok("前段已解决不屏蔽后段新缺陷", (() => {
    seedClosed(runDir, s4.defect.defectId, { objectVersion: "v1" });
    const again = R(runDir, { checkId: "Q-15", level: "P1", text: "底稿缺证据" }, { objectId: "rpt:A", objectVersion: "v1", source: "qa:s5", stage: "S5" });
    return again.reused === true && listOpen(runDir, { stage: "S5" }).length === 1; // 同对象同版本重投去重，但 S5 缺陷仍开放
  })());
  // 消费维度：同指纹同版本屏蔽，新版本不屏蔽
  const fp = "fpX";
  consume(runDir, fp, { objectVersion: "v1" });
  ok("同指纹同版本已消费", isConsumed(runDir, fp, "v1") === true);
  ok("同指纹新版本不被屏蔽（D03 修复点）", isConsumed(runDir, fp, "v2") === false);
  ok("同指纹无版本不匹配 v1 消费", isConsumed(runDir, fp, null) === false);
}

// ── D04：改述仍关联原 defectId；引用未知 id 进 pendingLinks；重复消息只处理一次 ──
{
  console.log("D04 改述关联与待关联队列");
  const runDir = mkRun();
  const first = R(runDir, { checkId: "V-2", level: "P0", text: "金额与底稿不符" }, { objectId: "pkg:A", objectVersion: "v1", source: "verifier:s4" });
  const reworded = R(runDir, { checkId: "V-2", level: "P0", text: "数字对不上，重算后仍差 3 万" }, { objectId: "pkg:A", objectVersion: "v1", source: "verifier:s4" });
  ok("改述 → 原 defectId（不按文本新建）", reworded.defect.defectId === first.defect.defectId);
  ok("重复投递（同版本同正文）只处理一次", R(runDir, { checkId: "V-2", level: "P0", text: "数字对不上，重算后仍差 3 万" }, { objectId: "pkg:A", objectVersion: "v1", source: "verifier:s4" }).reused === true);
  // 出具方引用已知 id：信任引用（跨源也归原身份）
  const cited = R(runDir, { checkId: "V-2", level: "P0", text: "再次改述", defectId: first.defect.defectId }, { objectId: "pkg:A", objectVersion: "v1", source: "qa:s4" });
  ok("引用原 defectId → 归原身份", cited.defect.defectId === first.defect.defectId);
  // 引用未知 id：挂候选 + pendingLinks 待人工确认
  const unknown = R(runDir, { checkId: "V-9", level: "P1", text: "新问题？", defectId: "DR-UNKNOWN1" }, { objectId: "pkg:C", source: "verifier:s4" });
  ok("引用未知 id 不静默吞", unknown.ok === true);
  ok("进 pendingLinks 待显式关联", listPendingLinks(runDir).length === 1 && /待人工确认身份/.test(listPendingLinks(runDir)[0].reason));
  const key = listPendingLinks(runDir)[0].key;
  const res = resolvePendingLink(runDir, key, { resolution: "distinct" });
  ok("人工确认后出队", res.ok === true && listPendingLinks(runDir).length === 0);
  ok("resolve 幂等", resolvePendingLink(runDir, key, { resolution: "distinct" }).reused === true);
  R(runDir, { checkId: "V-8", level: "P1", text: "已有缺陷" }, { objectId: "pkg:D", objectVersion: "v1", source: "verifier:s4" });
  const claim = () => R(runDir, { checkId: "V-8", level: "P1", text: "引用错号", defectId: "DR-UNKNOWN2" }, { objectId: "pkg:D", objectVersion: "v1", source: "verifier:s4" });
  claim();
  const key2 = listPendingLinks(runDir)[0]?.key;
  resolvePendingLink(runDir, key2, { resolution: "same" });
  claim();
  ok("人工已裁定的待关联项，同一回执重投不被代码重开", listPendingLinks(runDir).length === 0);
  writeFileSync(join(runDir, "defects.jsonl"), readFileSync(join(runDir, "defects.jsonl"), "utf-8") + JSON.stringify({ op: "pending", key: key2, seq: 999, at: "x", entry: { reason: "旧账重复登记" } }) + "\n");
  ok("旧账裁定后重复登记回放不覆盖人工裁定", listPendingLinks(runDir).length === 0);
}

// ── D05：历史关闭不得自动重开；新失败追加证据交裁决，不作豁免 ──
{
  console.log("D05 历史关闭不可自动重开");
  const runDir = mkRun();
  const id = "pkg:A";
  const r1 = R(runDir, { checkId: "V-3", level: "P1", text: "证据缺页" }, { objectId: id, objectVersion: "v1", source: "verifier:s4" });
  const d1 = r1.defect.defectId;
  const r2 = R(runDir, { checkId: "V-3", level: "P1", text: "证据缺页" }, { objectId: id, objectVersion: "v2", source: "verifier:s4" });
  ok("返工后同 fail 仍开放（累轮）", r2.defect.status === "open" && r2.defect.rounds === 2);
  seedClosed(runDir, d1, { objectVersion: "v2", resolution: "v2 验收通过" });
  ok("当前版本验收关闭", listOpen(runDir).length === 0 && readDefects(runDir).defects.get(d1).status === "closed");
  consume(runDir, "fpV3", { objectVersion: "v2" });
  const closedBefore = readDefects(runDir).defects.get(d1);
  const r3 = R(runDir, { checkId: "V-3", level: "P1", text: "证据缺页" }, { objectId: id, objectVersion: "v3", source: "verifier:s4" });
  const orig = readDefects(runDir).defects.get(d1);
  ok("原关闭记录原样保留（closed/closedAtVersion/证据不动）", JSON.stringify(orig) === JSON.stringify(closedBefore) && orig.closedAtVersion === "v2");
  ok("复发另立新缺陷返工，不自动豁免", r3.defect.defectId !== d1 && r3.defect.recurrenceOf === d1 && r3.defect.status === "open" && r3.defect.rounds === 1 && r3.blocked !== true && listOpen(runDir).length === 1);
  const r4 = reopenIfRecurs(runDir, d1, { objectVersion: "v3" });
  ok("reopenIfRecurs拒绝自动重开", r4.reopened === false && r4.defect.status === "closed" && r4.defect.closedAtVersion === "v2");
  // 关闭后同版本重投 → 不重开
  const runDirB = mkRun();
  const rb = R(runDirB, { checkId: "V-3", level: "P1", text: "x" }, { objectId: "o", objectVersion: "v1", source: "s" });
  seedClosed(runDirB, rb.defect.defectId, { objectVersion: "v1" });
  ok("同版本复发探针不重开", reopenIfRecurs(runDirB, rb.defect.defectId, { objectVersion: "v1" }).reopened === false);
  ok("新版本探针也不得自动重开", reopenIfRecurs(runDirB, rb.defect.defectId, { objectVersion: "v2" }).reopened === false);
}

// ── D08：达返工上限保持开放转待裁，不销项不降级 ──
{
  console.log("D08 上限待裁");
  const runDir = mkRun();
  const opts = { objectId: "pkg:A", objectVersion: "v1", source: "verifier:s4", maxRounds: 3 };
  const mk = (text) => R(runDir, { checkId: "V-4", level: "P1", text }, opts);
  mk("r1"); const r2 = mk("r2"); ok("第 2 轮仍开放", r2.defect.status === "open");
  const r3 = mk("r3");
  ok("达上限 → awaiting-human", r3.defect.status === "awaiting-human");
  ok("待裁仍属未决集合（不销项）", listOpen(runDir).some((d) => d.status === "awaiting-human"));
  ok("待裁仍阻断 assertNotBlocked", assertNotBlocked(runDir).ok === false);
  const r4 = mk("r4");
  ok("上限后继续 fail 不降级、不重置", r4.defect.status === "awaiting-human" && r4.defect.rounds === 4);
  ok("低级别达上限同样不静默", (() => {
    const runDir2 = mkRun();
    for (const x of ["a", "b", "c"]) R(runDir2, { checkId: "Q-2", level: "P3", text: x }, { objectId: "o", objectVersion: "v1", source: "qa", maxRounds: 3 });
    return readDefects(runDir2).defects.values().next().value.status === "awaiting-human";
  })());
}

// ── 持久化口径：append-only 重放 + 坏尾行跳过 ──
{
  console.log("持久化重放");
  const runDir = mkRun();
  R(runDir, { checkId: "V-5", level: "P0", text: "a" }, { objectId: "o", source: "s" });
  seedClosed(runDir, defectIdOf({ checkId: "V-5", objectId: "o", source: "s" }), { objectVersion: "v1" });
  const file = join(runDir, "defects.jsonl");
  writeFileSync(file, readFileSync(file, "utf-8") + "{broken-line\n", "utf-8"); // 模拟崩溃半提交
  const { defects } = readDefects(runDir);
  ok("坏尾行跳过、状态完好", defects.size === 1 && defects.get(defectIdOf({ checkId: "V-5", objectId: "o", source: "s" })).status === "closed");
}

// N4/N6 同一业务修订共享准入预算，不按缺陷号、检查角色或产物哈希另开计数。
{
  const runDir = mkRun();
  const pkg = registerIssue(runDir, "ISS-BUDGET", { facts: "临时预算测试" }).package;
  const admission = (attemptId, issueRevision = 1) => registry.admitReviewAttempt?.(runDir, { packageIds: [pkg.packageId], issueRevision, attemptId, data: { check: attemptId } });
  ok("N4 共享预算首轮持久准入", admission("pair-one")?.ok === true);
  ok("N4 verifier+QA同pair重放不双计数", admission("pair-one")?.reused === true && registry.reviewBudget?.(runDir, pkg.packageId, 1)?.used === 1);
  ok("N4 N6可加入同一预算第二轮", admission("hrc-two")?.ok === true);
  ok("N4 新规则第三轮可准入", admission("new-rule-three")?.ok === true);
  ok("N4 换规则/哈希不能开第四轮", admission("changed-file-four")?.ok === false && registry.reviewBudget?.(runDir, pkg.packageId, 1)?.used === 3);
  ok("N4 未受控版本不得开新预算", admission("fake-v2", 2)?.ok === false);
  bumpIssueRevision(runDir, "ISS-BUDGET", { reason: "显式受控换版" });
  ok("N4 显式业务换版开始新预算", admission("controlled-v2", 2)?.ok === true && registry.reviewBudget?.(runDir, pkg.packageId, 2)?.used === 1 && registry.reviewBudget?.(runDir, pkg.packageId, 1)?.used === 3);
}
{
  const runDir = mkRun();
  const a = R(runDir, { checkId: "H-ONE", level: "P1", text: "临时人工裁定" }, { objectId: "rpt:test", objectVersion: "v1", source: "qa", stage: "S5" }).defect;
  const b = R(runDir, { checkId: "H-TWO", level: "P1", text: "另一个缺陷" }, { objectId: "rpt:test", objectVersion: "v1", source: "qa", stage: "S5" }).defect;
  const decision = syntheticConfirm(runDir, { stage: "S5", matter: `${a.objectId}｜defect=${a.defectId}`, materialVersion: "v1", text: `关闭缺陷 ${a.defectId}：逐项裁决`, approver: "synthetic-human" });
  ok("N4 精确对象加缺陷引用人工裁定可关闭", closeDefect(runDir, a.defectId, { decisionId: decision.d, objectVersion: "v1" }).ok === true);
  ok("N4 相同人工裁定不能消费另一缺陷", closeDefect(runDir, b.defectId, { decisionId: decision.d, objectVersion: "v1" }).ok === false && listOpen(runDir).length === 1);
}

rmSync(t, { recursive: true, force: true });
console.log(`\ndefect-registry-test: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
