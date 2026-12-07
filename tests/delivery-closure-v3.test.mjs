// C09 业务关系闭合校验（方案 §13）：问题号—疑点号—核查号—清单行—底稿—证据目录—修订 全链可证才 ok。
// 每个反例测试对应一类关系断裂；ok=true 只允许在全部必需关系可证时。
import test from "node:test";
import assert from "node:assert/strict";
import { validateDeliveryClosure } from "../src/delivery-closure.mjs";

/** 全链齐套的基线输入：任何一条断掉都应被点名。 */
function baseInput() {
  return {
    issues: [
      { issueId: "ISS-001", issueRevision: 2, conclusion: "confirmed", fragment: { checkId: "CHA-001", programId: "P01" } },
    ],
    packages: [
      {
        packageId: "PKG-001", issueId: "ISS-001", packageRevision: 2, state: "可送审",
        workingPapers: [{ wpId: "WP-ISS-001", file: "working_papers/WP-ISS-001.xlsx", fp: "fpwp2", issueRevision: 2 }],
        listRows: [{ rowId: "ROW-001", fp: "fprow2", issueRevision: 2 }],
        evidenceDir: "evidence/ISS-001",
        approvals: [{ approver: "human", issueRevision: 2, packageRevision: 2 }],
      },
    ],
    suspicionRows: [{ suspicionId: "SUS-001", checkId: "CHA-001", issueId: "ISS-001" }],
    checkRows: [{ checkId: "CHA-001", suspicionId: "SUS-001", issueId: "ISS-001", status: "已升级问题" }],
    artifacts: {
      evidenceDirs: [{ issueId: "ISS-001", dir: "evidence/ISS-001", fp: "fpev2" }],
    },
    reviews: [
      { objectId: "pkg:PKG-001", conclusion: "confirmed", searchScope: "全量凭证 1-12 月", executionProof: "receipt:rcp-1", snapshotFp: "fpwp2" },
    ],
  };
}

test("正例：全链齐套（核查→疑点→问题→清单行→底稿→证据→修订一致+复核回执）→ ok", () => {
  const r = validateDeliveryClosure(baseInput());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test("断裂反例：问题号无对应底稿 → CHAIN_WORKPAPER_MISSING", () => {
  const input = baseInput();
  input.packages[0].workingPapers = [];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "CHAIN_WORKPAPER_MISSING" && e.refs.issueId === "ISS-001"));
});

test("断裂反例：问题入清单但无证据目录 → CHAIN_EVIDENCE_MISSING", () => {
  const input = baseInput();
  input.artifacts.evidenceDirs = [];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "CHAIN_EVIDENCE_MISSING" && e.refs.issueId === "ISS-001"));
});

test("断裂反例：底稿修订落后于问题当前修订 → CHAIN_REVISION_MISMATCH", () => {
  const input = baseInput();
  input.packages[0].workingPapers[0].issueRevision = 1;
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "CHAIN_REVISION_MISMATCH"));
});

test("断裂反例：问题无清单行 → CHAIN_LIST_ROW_MISSING", () => {
  const input = baseInput();
  input.packages[0].listRows = [];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "CHAIN_LIST_ROW_MISSING"));
});

test("断裂反例：核查号升级了问题但疑点号映射缺失 → CHAIN_SUSPICION_MISSING", () => {
  const input = baseInput();
  input.suspicionRows = [];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "CHAIN_SUSPICION_MISSING"));
});

test("断裂反例：问题无对应问题包 → CHAIN_PACKAGE_MISSING", () => {
  const input = baseInput();
  input.packages = [];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "CHAIN_PACKAGE_MISSING" && e.refs.issueId === "ISS-001"));
});

test("断裂反例：问题来源核查号在核查清单无对应行 → CHAIN_CHECK_MISSING", () => {
  const input = baseInput();
  input.checkRows = [];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "CHAIN_CHECK_MISSING" && e.refs.checkId === "CHA-001"));
});

test("断裂反例：报告并归吞原编号 → REPORT_MERGE_SWALLOWED_ID；单独映射全保留 → 不报错", () => {
  const input = baseInput();
  // 追加第二个问题，与 ISS-001 并归进同一报告项
  input.issues.push({ issueId: "ISS-002", issueRevision: 1, conclusion: "confirmed", fragment: { checkId: "CHA-002", programId: "P01" } });
  input.packages.push({
    packageId: "PKG-002", issueId: "ISS-002", packageRevision: 1, state: "可送审",
    workingPapers: [{ wpId: "WP-ISS-002", file: "working_papers/WP-ISS-002.xlsx", fp: "fpwp1b", issueRevision: 1 }],
    listRows: [{ rowId: "ROW-002", fp: "fprow1b", issueRevision: 1 }],
    evidenceDir: "evidence/ISS-002",
    approvals: [{ approver: "human", issueRevision: 1, packageRevision: 1 }],
  });
  input.suspicionRows.push({ suspicionId: "SUS-002", checkId: "CHA-002", issueId: "ISS-002" });
  input.checkRows.push({ checkId: "CHA-002", suspicionId: "SUS-002", issueId: "ISS-002", status: "已升级问题" });
  input.artifacts.evidenceDirs.push({ issueId: "ISS-002", dir: "evidence/ISS-002", fp: "fpev1b" });
  input.reviews.push({ objectId: "pkg:PKG-002", conclusion: "confirmed", searchScope: "全量", executionProof: "receipt:rcp-2", snapshotFp: "fpwp1b" });
  // 并归映射只显示一个原编号 → 吞号
  input.artifacts.reportMappings = [{ reportItemId: "RPT-1", sourceIssueIds: ["ISS-001", "ISS-002"], displayedIssueIds: ["ISS-001"] }];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "REPORT_MERGE_SWALLOWED_ID" && e.refs.issueId === "ISS-002"));
  // 修正：原编号全保留 → 该码清零
  input.artifacts.reportMappings[0].displayedIssueIds = ["ISS-001", "ISS-002"];
  const r2 = validateDeliveryClosure(input);
  assert.ok(!r2.errors.some((e) => e.code === "REPORT_MERGE_SWALLOWED_ID"));
});

test("断裂反例：报告消费未获准包 → REPORT_FROM_UNAPPROVED", () => {
  const input = baseInput();
  input.packages[0].approvals = [{ approver: "human", issueRevision: 1, packageRevision: 1 }]; // 旧修订批准，对当前修订失效
  input.artifacts.reportMappings = [{ reportItemId: "RPT-1", sourceIssueIds: ["ISS-001"], displayedIssueIds: ["ISS-001"] }];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "REPORT_FROM_UNAPPROVED" && e.refs.issueId === "ISS-001"));
});

test("断裂反例：报告引用台账外编号 → REPORT_UNKNOWN_ISSUE", () => {
  const input = baseInput();
  input.artifacts.reportMappings = [{ reportItemId: "RPT-9", sourceIssueIds: ["ISS-404"] }];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "REPORT_UNKNOWN_ISSUE" && e.refs.issueId === "ISS-404"));
});

test("断裂反例：重复金额被无脑相加 → DUPLICATE_AMOUNT_SUMMED；分开标范围 → 通过", () => {
  const input = baseInput();
  input.issues.push({ issueId: "ISS-002", issueRevision: 1, conclusion: "confirmed", fragment: { checkId: "CHA-002", programId: "P01" } });
  input.packages.push({
    packageId: "PKG-002", issueId: "ISS-002", packageRevision: 1, state: "可送审",
    workingPapers: [{ wpId: "WP-ISS-002", file: "wp2.xlsx", fp: "fpwp1b", issueRevision: 1 }],
    listRows: [{ rowId: "ROW-002", fp: "fprow1b", issueRevision: 1 }],
    evidenceDir: "evidence/ISS-002",
    approvals: [{ approver: "human", issueRevision: 1, packageRevision: 1 }],
  });
  input.suspicionRows.push({ suspicionId: "SUS-002", checkId: "CHA-002", issueId: "ISS-002" });
  input.checkRows.push({ checkId: "CHA-002", suspicionId: "SUS-002", issueId: "ISS-002", status: "已升级问题" });
  input.artifacts.evidenceDirs.push({ issueId: "ISS-002", dir: "evidence/ISS-002", fp: "fpev1b" });
  input.reviews.push({ objectId: "pkg:PKG-002", conclusion: "confirmed", searchScope: "全量", executionProof: "receipt:rcp-2", snapshotFp: "fpwp1b" });
  input.artifacts.issueAmounts = [
    { issueId: "ISS-001", amount: 1000 },
    { issueId: "ISS-002", amount: 1000, duplicateOf: "ISS-001", scopeLabel: "同一笔保证金在两科目重复挂账" },
  ];
  input.artifacts.amountAggregates = [{ label: "问题总金额", value: 2000, components: ["ISS-001", "ISS-002"] }];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "DUPLICATE_AMOUNT_SUMMED"));
  // 修正：汇总只含主口径，重复项单独列示
  input.artifacts.amountAggregates = [{ label: "问题总金额", value: 1000, components: ["ISS-001"] }];
  const r2 = validateDeliveryClosure(input);
  assert.ok(!r2.errors.some((e) => e.code === "DUPLICATE_AMOUNT_SUMMED"), JSON.stringify(r2.errors));
});

test("断裂反例：重复金额未标范围 → DUPLICATE_RANGE_UNLABELED", () => {
  const input = baseInput();
  input.artifacts.issueAmounts = [{ issueId: "ISS-001", amount: 1000, duplicateOf: "ISS-000" }];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "DUPLICATE_RANGE_UNLABELED"));
});

// ── §13-2 finding 保留：doubtBasis 与「合理性存疑」类别在清单/底稿/报告各处保持 ──
function findingInput() {
  const input = baseInput();
  input.issues[0].conclusion = "finding";
  input.issues[0].doubtBasis = "交易时点与市价偏离 12%，无同期可比价佐证，合理性存疑";
  input.checkRows[0].status = "合理性存疑";
  return input;
}

test("正例：finding 保留 doubtBasis+清单存疑类别+复核回执 → ok", () => {
  const r = validateDeliveryClosure(findingInput());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test("断裂反例：finding 的 doubtBasis 丢失 → FINDING_DOUBT_BASIS_LOST", () => {
  const input = findingInput();
  input.issues[0].doubtBasis = "  ";
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "FINDING_DOUBT_BASIS_LOST"));
});

test("断裂反例：finding 被表格状态映射为「证实」→ FINDING_FLATTENED_TO_CONFIRMED", () => {
  const input = findingInput();
  input.checkRows[0].conclusion = "已证实";
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "FINDING_FLATTENED_TO_CONFIRMED" && e.refs.issueId === "ISS-001"));
});

test("断裂反例：报告并归吞掉 finding 的存疑类别 → FINDING_DOUBT_BASIS_LOST", () => {
  const input = findingInput();
  input.artifacts.reportMappings = [{ reportItemId: "RPT-1", sourceIssueIds: ["ISS-001"], displayedIssueIds: ["ISS-001"], category: "confirmed" }];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "FINDING_DOUBT_BASIS_LOST" && e.refs.reportItemId === "RPT-1"));
});

// ── §13-3 全状态复核：证否/资料不足/无异常也要独立检索范围+执行证明 ──
function refutedInput() {
  const input = baseInput();
  input.issues[0].conclusion = "refuted";
  input.reviews[0].conclusion = "refuted";
  return input;
}

test("正例：证否事项带检索范围与执行证明 → ok", () => {
  const r = validateDeliveryClosure(refutedInput());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test("断裂反例：证否事项无独立复核回执 → REVIEW_RECEIPT_MISSING", () => {
  const input = refutedInput();
  input.reviews = [];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "REVIEW_RECEIPT_MISSING" && e.refs.issueId === "ISS-001"));
});

test("断裂反例：资料不足事项复核缺检索范围/执行证明 → REVIEW_SCOPE_PROOF_MISSING", () => {
  const input = refutedInput();
  input.issues[0].conclusion = "insufficient";
  input.reviews[0] = { objectId: "pkg:PKG-001", conclusion: "insufficient" };
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "REVIEW_SCOPE_PROOF_MISSING"));
});

test("断裂反例：部分完成统计为全覆盖 → COVERAGE_PARTIAL_AS_FULL", () => {
  const input = baseInput();
  input.coverage = { total: 10, reviewed: 7, claimed: "full" };
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "COVERAGE_PARTIAL_AS_FULL"));
  input.coverage.claimed = "partial";
  assert.ok(!validateDeliveryClosure(input).errors.some((e) => e.code === "COVERAGE_PARTIAL_AS_FULL"));
});

test("断裂反例：变更后沿用旧快照复核通过记录 → STALE_REVIEW_SNAPSHOT；同版指纹 → 通过", () => {
  const input = baseInput();
  input.reviews[0].snapshotFp = "fpwp1-old";
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "STALE_REVIEW_SNAPSHOT"));
  input.reviews[0].snapshotFp = "fpwp2";
  assert.deepEqual(validateDeliveryClosure(input).errors, []);
});

// ── §13-7 岗位触发与消费点 ──
import { planPostTriggers, buildPostConsumptionRecords, validateReportSources } from "../src/delivery-closure.mjs";

function postInput() {
  const input = baseInput();
  input.issues[0].fragment.subject = "保证金合同台账金额对账";
  input.issues[0].fragment.facts = "合同与原始凭证不一致，金额少记";
  // 命中 合同/数据 两岗
  input.artifacts.postTriggers = [
    { issueId: "ISS-001", post: "contract", agent: "contract-analyst", consumptionPoint: "S4:成套复核" },
    { issueId: "ISS-001", post: "data", agent: "business-analyst", consumptionPoint: "S4:成套复核" },
  ];
  return input;
}

test("正例：内容命中岗位均有触发记录+消费点 → ok", () => {
  const r = validateDeliveryClosure(postInput());
  assert.deepEqual(r.errors, []);
  assert.equal(r.ok, true);
});

test("断裂反例：内容命中合同岗但无触发记录 → POST_TRIGGER_MISSING", () => {
  const input = postInput();
  input.artifacts.postTriggers = input.artifacts.postTriggers.filter((t) => t.post !== "contract");
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "POST_TRIGGER_MISSING" && e.refs.post === "contract"));
});

test("断裂反例：触发记录缺输出消费点 → POST_CONSUMPTION_POINT_MISSING", () => {
  const input = postInput();
  delete input.artifacts.postTriggers[0].consumptionPoint;
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "POST_CONSUMPTION_POINT_MISSING"));
});

test("断裂反例：未调用岗位假写「已参与」→ POST_PARTICIPATION_FABRICATED", () => {
  const input = postInput();
  input.artifacts.postParticipations = [{ issueId: "ISS-001", post: "synthesis", claim: "已参与" }];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "POST_PARTICIPATION_FABRICATED" && e.refs.post === "synthesis"));
});

test("岗位规则：planPostTriggers 按内容命中；buildPostConsumptionRecords 解析不出角色不虚构", () => {
  const triggers = planPostTriggers({ issueId: "ISS-9", fragment: { subject: "合同审批权限", facts: "越权审批" } });
  assert.deepEqual(triggers.map((t) => t.post).sort(), ["contract", "internal-control"]);
  const recs = buildPostConsumptionRecords({
    entries: [{ issueId: "ISS-1", packageId: "PKG-1", programId: "P01" }, { issueId: "ISS-2", programId: "P99" }],
    programsById: new Map([["P01", { 责任角色: "contract-analyst" }]]),
    point: "S4:成套复核", now: 1700000000000,
  });
  assert.equal(recs.length, 1); // P99 无台账角色 → 缺记录，不虚构
  assert.equal(recs[0].post, "contract");
  assert.equal(recs[0].consumptionPoint, "S4:成套复核");
});

// ── §13-8 人读件版式检查 ──
test("断裂反例：人读件无版式检查记录 → VISUAL_CHECK_MISSING", () => {
  const input = baseInput();
  input.artifacts.humanReadable = [{ file: "deliverables/审计发现.docx" }];
  const r = validateDeliveryClosure(input);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.code === "VISUAL_CHECK_MISSING"));
});

test("断裂反例：版式声称 passed 但无探针证据 → VISUAL_CHECK_FABRICATED；unverified 如实记录则不报错", () => {
  const input = baseInput();
  input.artifacts.humanReadable = [{ file: "deliverables/审计发现.docx" }];
  input.artifacts.visualChecks = [{ file: "deliverables/审计发现.docx", status: "passed" }];
  let r = validateDeliveryClosure(input);
  assert.ok(r.errors.some((e) => e.code === "VISUAL_CHECK_FABRICATED"));
  input.artifacts.visualChecks = [{ file: "deliverables/审计发现.docx", status: "unverified", reason: "本机无 Word 探针" }];
  r = validateDeliveryClosure(input);
  assert.equal(r.ok, true);
  assert.deepEqual(r.unverified, [{ file: "deliverables/审计发现.docx", reason: "本机无 Word 探针" }]);
  input.artifacts.visualChecks = [{ file: "deliverables/审计发现.docx", status: "passed", probe: "render:docx:sha256" }];
  r = validateDeliveryClosure(input);
  assert.equal(r.ok, true);
  assert.deepEqual(r.unverified, []);
});

// ── §13-6 S5 报告来源核验点 ──
test("validateReportSources：未获准号入报告/获准号被吞均报错；台账外号不判", () => {
  let r = validateReportSources({ text: "发现：ISS-1 少记保证金；另见 ISS-2 问题。", approvedIssueIds: ["ISS-1"], ledgerIssueIds: ["ISS-1", "ISS-2"] });
  assert.ok(r.errors.some((e) => e.code === "REPORT_FROM_UNAPPROVED" && e.refs.issueId === "ISS-2"));
  r = validateReportSources({ text: "本报告无问题编号。", approvedIssueIds: ["ISS-1"], ledgerIssueIds: ["ISS-1"] });
  assert.ok(r.errors.some((e) => e.code === "REPORT_MERGE_SWALLOWED_ID" && e.refs.issueId === "ISS-1"));
  r = validateReportSources({ text: "对比他项目 ISS-9 口径后确认 ISS-1。", approvedIssueIds: ["ISS-1"], ledgerIssueIds: ["ISS-1"] });
  assert.equal(r.ok, true); // ISS-9 不在册，无法证伪不判
});

test("域缺省：调用方不提供核查/疑点清单数据（undefined）→ 跳过链审；显式空数组 → 断链照报", () => {
  const input = baseInput();
  delete input.checkRows;
  delete input.suspicionRows;
  const r = validateDeliveryClosure(input);
  assert.ok(!r.errors.some((e) => e.code === "CHAIN_CHECK_MISSING" || e.code === "CHAIN_SUSPICION_MISSING"));
  assert.equal(r.ok, true);
  const input2 = baseInput();
  input2.checkRows = []; // 有台账但查无此行 = 真断链
  const r2 = validateDeliveryClosure(input2);
  assert.ok(r2.errors.some((e) => e.code === "CHAIN_CHECK_MISSING"));
});
