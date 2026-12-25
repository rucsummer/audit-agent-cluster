// C11 e2e 假模型派发剧本（方案 §15.1：测试模型只验证调度，真实 Office 件全部真渲染）。
// 采购对账剧本固定真值：台账 100.00 / 凭证 80.00 / 差额 20.00 / 历史 30.00 不混算 / 合同 1000.00 不算损失 920.00。
import { syntheticConfirm, syntheticAuthorize, syntheticGateConfirm, g6BindingsFromMatter } from "./synthetic-human.mjs"; // R1：合成可信授权入口
import { handleReviewDispatch } from "./review-fake-dispatch.mjs"; // A3 复核假回执共享分支
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { okJson, PLAN_TEXT, APPENDIX_TEXT, writeNoticeDocx, shaFile, writePaper } from "./c11-e2e-helpers.mjs";
import { writeFakeDomainPlan } from "./s2-domain-plan-fixture.mjs";
import { withWritingContract } from "./s2-writing-fixture.mjs";
import * as ip from "../src/issue-package.mjs";
import { PROCUREMENT_SUPPLEMENT, PROPERTY_SUPPLEMENT } from "./c11-e2e-helpers.mjs";
import * as reg from "../src/materials-registry.mjs";
import { findingsAnswer } from "./findings-fixture.mjs"; // 交付 redesign：并归段共享夹具

const T = {
  ledger: "100.00", voucher: "80.00", diff: "20.00", hist: "30.00", contract: "1000.00",
};

function consumeS3Gaps(projectRoot) {
  const pending = reg.readGapQueue(projectRoot, { status: "待处理" });
  for (const q of pending) {
    const gm = reg.gapToMaterial(q.gap, { programId: q.programId, checkId: q.checkId, source: q.source });
    const row = reg.demand(projectRoot, { name: gm.name, note: gm.note, 类型: gm.类型, 期间: gm.期间, source: q.source });
    if (!row.ok || !reg.markGapProcessed(projectRoot, q.gapId, { result: "已登记需求，待实际补件", itemIds: [row.item.itemId] }).ok) throw new Error("合成档案员需求登记失败");
  }
  return pending.length;
}
function supplementRead(projectRoot, rid, agent, documents) {
  if (!documents.every((d) => existsSync(join(projectRoot, d.file)))) throw new Error("合成补件尚未实际到位");
  const itemId = rid.slice("flow2-s3:read:".length).replace(/-r\d+$/, "");
  return okJson(rid, agent, { itemId, summary: "已实读本次补件；限定语、期间与未查明事项保留，未取得人工批准。", files: documents.map((d) => d.file), done: true });
}

/**
 * 采购对账剧本。opts:
 *  - s5CrossOnIssue: 首次 S5 复核对该 issueId 出跨段 P0（owner=business-analyst），上游再生在返工任务内完成
 *  - s5CrossOwner: 跨段归口（默认 business-analyst）
 *  - planGaps: S2 方案回执 gaps（缺件场景）
 */
export function procurementDispatch(projectRoot, runDir, opts = {}) {
  const log = [];
  const servedFails = new Set();
  const s3Evidence = [
    { file: "资料/采购台账_本期.csv", fp: shaFile(join(projectRoot, "资料", "采购台账_本期.csv")) },
    { file: "资料/付款凭证_本期.csv", fp: shaFile(join(projectRoot, "资料", "付款凭证_本期.csv")) },
  ];
  const writeDetailRows = (clueId, detailRows) => {
    // 与真实岗位工具面一致：执行岗只写明细，manifest只能由生产runner生成。
    mkdirSync(join(projectRoot, "materials", clueId), { recursive: true });
    writeFileSync(join(projectRoot, "materials", clueId, "detail.jsonl"),
      detailRows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf-8");
  };

  const dispatch = async (run, agent, prompt, opts2 = {}) => {
    const rid = opts2.requestId ?? "";
    log.push(rid);
    // ── S1：通知书（真实 docx）+ 资料清单项 ──
    if (agent === "plan-writer" && rid.startsWith("flow2-s1:notice-draft")) {
      writeNoticeDocx(join(projectRoot, "deliverables", "审计通知书.docx"), {
        projectName: "2023 年度采购业务专项审计", unit: "某某商贸有限公司（TEST_ONLY 合成）",
        scope: "2023 年度采购业务全流程", period: "2023-01-01 至 2023-12-31",
      });
      return okJson(rid, agent, { segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items: [
        { name: "银行开户清单", 类型: "资金凭证", 期间: "2023 年度", note: "核对资金流水账户完整性", existing: false },
        { name: "采购台账与付款凭证原件", 类型: "台账记录", 期间: "2023 年度", note: "台账凭证逐笔勾稽", existing: true },
      ], done: true });
    }
    if (rid.startsWith("flow2-s2:read:")) {
      return okJson(rid, agent, { summary: "已通读全件：覆盖 2023 全年，台账/凭证/合同数据与目录一致，无缺页。", limits: "无", done: true });
    }
    if (agent === "plan-writer" && rid.startsWith("flow2-s2:domain-plan:")) {
      writeFakeDomainPlan(projectRoot); // AI 分域研判：域来源＝研判产物
      return okJson(rid, agent, { segment: "flow2-s2-domain-plan", domains: 5, done: true });
    }
    if (agent === "business-analyst" && rid.startsWith("flow2-s2:dom:")) {
      const domain = rid.slice("flow2-s2:dom:".length).split(":")[0];
      const slug = domain.replace(/[^\w一-鿿-]+/g, "");
      mkdirSync(join(projectRoot, "analysis", "s2-domains"), { recursive: true });
      writeFileSync(join(projectRoot, "analysis", "s2-domains", `${slug}.json`), JSON.stringify({
        domain, 风险研判: [{ 风险点: "台账与凭证勾稽差异", 依据: "M-001" }], 分析结论: [{ 结论: `台账 ${T.ledger} 与凭证 ${T.voucher} 存在口径差`, 依据: "M-001" }],
        程序候选: [{ 事项名称: `${domain}核查`, 风险依据: "M-001", 目标: "核清差异", 步骤: ["取数", "比对"], 所需数据: "台账与凭证", 预期证据: "核对明细", 责任角色: "business-analyst", 前置依赖: [] }],
      }, null, 2), "utf-8");
      return okJson(rid, agent, { segment: "flow2-s2-dom", domain, proposals: 1, done: true });
    }
    if (agent === "audit-scientist" && rid.startsWith("flow2-s2:app:")) {
      // md 中间稿落 runDir/中间稿（2026-11-25 裁定：不进 deliverables/；附表 xlsx 由 runner 渲染出厂）
      mkdirSync(join(runDir, "中间稿"), { recursive: true });
      writeFileSync(join(runDir, "中间稿", "附表.md"), APPENDIX_TEXT([
        { id: "P001", 事项名称: "采购对账核查" }, { id: "P002", 事项名称: "合同与期间口径核对" },
      ]), "utf-8");
      return okJson(rid, agent, { segment: "flow2-s2-app", tables: 2, done: true });
    }
    if (rid.startsWith("flow2-s2:hrc:") || rid.startsWith("flow2-s2:hrca:")) {
      return okJson(rid, agent, { segment: "flow2-s2-hrc", errors: 0, done: true });
    }
    if (agent === "plan-writer" && rid.startsWith("flow2-s2:plan")) {
      mkdirSync(join(runDir, "中间稿"), { recursive: true });
      writeFileSync(join(runDir, "中间稿", "审计方案.md"),
        PLAN_TEXT("审计方案（TEST_ONLY 合成·采购对账）", [{ id: "P001", 事项名称: "采购对账核查" }, { id: "P002", 事项名称: "合同与期间口径核对" }]), "utf-8");
      return okJson(rid, agent, { segment: "flow2-s2", plan: join(runDir, "中间稿", "审计方案.md").replace(/\\/g, "/"), programs: "deliverables/programs.json", gaps: opts.planGaps ?? [], done: true });
    }
    // ── S3：核查执行（固定真值进 facts 与素材明细）──
    if (rid.startsWith("flow2-s3:read:")) return supplementRead(projectRoot, rid, agent, PROCUREMENT_SUPPLEMENT);
    if (rid.startsWith("flow2-s3:exec:")) {
      const execKey = rid.slice("flow2-s3:exec:".length).split(":")[0];
      const programId = execKey.split("-U")[0];
      const trailOf = (a, b) => [{ read: a, conclusion: "取数完成" }, { read: b, conclusion: "比对完成，差异可复现" }];
      if (programId === "P001") {
        const c1 = {
          checkId: "P001-C1", subject: "采购台账与付款凭证勾稽差异", conclusion: "confirmed",
          subjectEntity: "被审计单位", // 主体闸（2026-11-24 裁定）：confirmed 必填主体标注
          negativeImpact: "PO-002 差额挂账未清，应付未付义务滞留", // 后果闸：负面影响必填（金额口径进 facts，不挂单位防越进 gold 基准闸——基准四件由 benchmark-gate 专测夹具覆盖）
          consequenceEvidence: "付款凭证_本期.csv 全量逐笔核对记录：PO-002 未见对应支付凭证",
          process: `取本期采购台账全量 3 行（合计 ${T.ledger}）与本期付款凭证全量 3 行（合计 ${T.voucher}）逐笔勾稽`,
          logic: `PO-002 台账 35.00 对应凭证 15.00，差额 ${T.diff} 未见支付凭证；合计差 ${T.ledger}−${T.voucher}=${T.diff} 可重算复现`,
          basis: "采购台账_本期.csv；付款凭证_本期.csv",
          facts: `白描事实：本期采购台账合计 ${T.ledger}，本期付款凭证合计 ${T.voucher}，差额 ${T.diff}（PO-002 台账 35.00 对应凭证 15.00，2023 年度本期）`,
          evidence: s3Evidence, trail: trailOf("采购台账_本期.csv 全量 3 行", "付款凭证_本期.csv 逐笔勾稽"),
          detailTables: [{ table: "勾稽明细", rows: 3 }],
        };
        writeDetailRows("ISS-P001-C1", [
          { table: "勾稽明细", 单号: "PO-001", 台账金额: 40.00, 凭证金额: 40.00, 差异: 0 },
          { table: "勾稽明细", 单号: "PO-002", 台账金额: 35.00, 凭证金额: 15.00, 差异: 20.00 },
          { table: "勾稽明细", 单号: "PO-003", 台账金额: 25.00, 凭证金额: 25.00, 差异: 0 },
        ]);
        const checks = [c1,
          { checkId: "P001-C2", subject: "V-002 支付节奏合理性", conclusion: "suspect", process: "比对合同签订日与付款日间隔", logic: "HT-002 签订 2023-05-12，V-002 支付 2023-07-15，审批单未见", basis: "付款凭证_本期.csv；采购合同清单.xlsx" },
          PROCUREMENT_SUPPLEMENT.every((d) => existsSync(join(projectRoot, d.file)))
            ? { checkId: "P001-C3", subject: "PO-002 余款支付状态", conclusion: "refuted", process: "实际补件后核对银行回单和供应商回函", logic: "回单与回函确认原未付余额状态，原C1事实继续有效，不重复立案", basis: PROCUREMENT_SUPPLEMENT.map((d) => d.file).join("；"), exclusion: "未见原已登记事项之外的新增余款差异；不推翻C1已确认差额", searchScope: "2023年度期末PO-002银行回单及乙供应商回函" }
            : { checkId: "P001-C3", subject: "PO-002 余款支付状态", conclusion: "insufficient", process: "函证与银行回单核对", logic: "回函未回、回单原件未获取", basis: "往来函证说明_缺银行回单.txt", gap: "HD-002 银行回单原件及乙供应商回函（向被审计单位索取）" },
        ];
        return okJson(rid, agent, { segment: "flow2-s3", programId, checks, done: true });
      }
      const c2 = {
        checkId: "P002-C1", subject: "付款审批链完整性", conclusion: "confirmed",
        subjectEntity: "被审计单位",
        negativeImpact: "先付后批致付款审批控制失效，付款义务未经审批即履行",
        consequenceEvidence: "付款凭证_本期.csv 与审批记录逐笔时序比对：3 笔付款支付日早于审批完成日",
        process: "抽 HT-002 框架下付款 3 笔核对审批链时序", logic: "3 笔付款审批完成日晚于支付日（先付后批）", basis: "付款凭证_本期.csv；审批记录",
        facts: "白描事实：HT-002 框架下 3 笔付款审批链倒置（先付款后补批，2023 年 6-9 月）",
        evidence: [{ file: "资料/付款凭证_本期.csv", fp: s3Evidence[1].fp }], trail: trailOf("付款凭证_本期.csv 全量", "审批链时序逐笔比对"),
        detailTables: [{ table: "审批核对", rows: 3 }],
      };
      writeDetailRows("ISS-P002-C1", [
        { table: "审批核对", 凭证号: "V-001", 支付日: "2023-04-10", 审批完成日: "2023-04-12", 倒置天数: 2 },
        { table: "审批核对", 凭证号: "V-002", 支付日: "2023-07-15", 审批完成日: "2023-07-18", 倒置: 3 },
        { table: "审批核对", 凭证号: "V-003", 支付日: "2023-10-20", 审批完成日: "2023-10-21", 倒置: 1 },
      ]);
      const checks = [c2,
        { checkId: "P002-C2", subject: "历史凭证混算排查", conclusion: "refuted", process: `将历史凭证 ${T.hist} 与本期凭证逐笔核期间归属`, logic: "期间归属字段逐条核", basis: "付款凭证_历史2022.csv；付款凭证_本期.csv", exclusion: `V-2022-001 金额 ${T.hist} 系 2022-11-05 支付、归属 2022 期间，不并入本期差额 ${T.diff}`, searchScope: "付款凭证全量 2 件（本期+历史）" },
        { checkId: "P002-C3", subject: "合同口径混算排查", conclusion: "refuted", process: `合同总额 ${T.contract} 与已付款口径比对`, logic: "两口径不同属", basis: "采购合同清单.xlsx", exclusion: `合同总额 ${T.contract} 为合同口径，与已付 ${T.voucher} 不同属，以 ${T.contract}−${T.voucher} 计损失不成立`, searchScope: "采购合同清单全量 2 份" },
      ];
      return okJson(rid, agent, { segment: "flow2-s3", programId, checks, done: true });
    }
    // ── S4：归并/底稿/复核（底稿真实 XLSX 渲染）──
    if (rid.startsWith("flow2-s4:merge:")) {
      const ids = [...String(prompt).matchAll(/(ISS-[A-Za-z0-9-]+)（v(\d+)）/g)].map((m) => m[1]);
      mkdirSync(join(projectRoot, "analysis"), { recursive: true }); // 候选 md 归 analysis/（中间件）；人读件由 runner 渲染 deliverables/问题清单.xlsx
      writeFileSync(join(projectRoot, "analysis", "问题清单候选.md"),
        `# 问题清单候选\n\n${ids.map((id) => `- L-${id}｜白描事实：${id} 台账凭证勾稽差异 ${T.diff}（2023 年度本期），证据引用齐全。`).join("\n")}\n`, "utf-8");
      return okJson(rid, agent, { segment: "flow2-s4", rows: ids.map((id) => ({ issueId: id, rowId: `L-${id}`, text: `白描事实 ${id} 差额 ${T.diff}` })), done: true });
    }
    if (rid.startsWith("flow2-s4:wp:")) {
      const pairs = [...String(prompt).matchAll(/(ISS-[0-9]+)（线索号 ([A-Za-z0-9-]+)）/g)].map((m) => ({ issueId: m[1], clue: m[2] }));
      const wps = pairs.map(({ issueId, clue }) => ({ issueId, wpId: `WP-${issueId}`, file: writePaper(projectRoot, clue, `白描事实与金额口径（台账 ${T.ledger}／凭证 ${T.voucher}／差额 ${T.diff}）；叙事链完整，证据可回溯到原始资料`, { fileId: issueId }) }));
      return okJson(rid, agent, { wps, done: true });
    }
    const coverageOf = (text) => JSON.parse(String(text).split("\n").find((l) => l.startsWith("验收对象版本："))?.slice("验收对象版本：".length) ?? "[]");
    if (rid.startsWith("flow2-s4:verify:") && rid.endsWith(":qa")) {
      return okJson(rid, agent, { fail_items: [], coverage: coverageOf(prompt), done: true });
    }
    if (rid.startsWith("flow2-s4:verify:")) {
      return okJson(rid, agent, { checks: [], coverage: coverageOf(prompt), done: true });
    }
    if (rid.startsWith("flow2-s4:rework:")) {
      return okJson(rid, agent, { segment: "flow2-s4", rework: rid, done: true });
    }
    // ── S5：分节撰写+装配（2026-11-25 起整篇 flow2-s5:draft: 派发退役）──
    // flow2-s5:sec:<tag>:<key> 逐节落 runDir/report-sections/<tag>/<key>.md（runner 装配进 runDir/中间稿/审计报告.md）；
    // flow2-s5:ppt:<tag> 写 analysis/PPT汇报内容.md（内部素材）；deliverables 只出 docx（renderReport 真渲染）。
    if (rid.startsWith("flow2-s5:sec:")) {
      const rest = rid.slice("flow2-s5:sec:".length);
      const key = rest.split(":").pop();
      const tag = rest.slice(0, rest.length - key.length - 1);
      const issueId = String(prompt).match(/获准 (ISS-[A-Za-z0-9-]+)/)?.[1] ?? null;
      const feedbackNote = String(prompt).includes("期间口径") ? "\n\n补充说明：差额 20.00 归属 2023 年度本期，期间口径已核（按反馈补充）。\n" : "";
      const body = key === "00-overview"
        ? ["# 专项审计报告（TEST_ONLY 合成·采购对账）", "", "本报告为 C11 全链验收合成件（TEST_ONLY），不对应真实项目。", "", "## 一、基本情况与审计范围方式", "", "2023 年度采购业务全流程专项审计：台账、凭证、合同全量核对，程序按获准方案执行。"].join("\n")
        : key === "01-basis"
        ? "## 二、审计依据\n\n内部审计准则与公司采购付款管理制度；招标文件与投标承诺；资料缺口已挂账披露。\n"
        : key === "90-conclusion"
        ? ["## 三、报告口径与限制", "", `本期合同总额 ${T.contract} 为合同口径，与已付款口径不同属，不作损失测算。`, `历史凭证 ${T.hist} 归属 2022 期间，不并入本期。`, "认定边界以获准包版本为准；定性定级归人工。"].join("\n")
        : issueId === "ISS-1"
        ? `### 问题1　台账与凭证勾稽差异\n\nISS-1 本期采购台账合计 ${T.ledger} 与本期付款凭证合计 ${T.voucher} 勾稽差额 ${T.diff}（PO-002，2023 年度本期）。事实与证据一致，定性以人工批准为准。${feedbackNote}\n`
        : `### 问题2　付款审批链倒置\n\nISS-2 HT-002 框架下 3 笔付款审批链倒置（2023 年 6-9 月）。事实与证据一致，定性以人工批准为准。${feedbackNote}\n`;
      const file = join(runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_"), `${key}.md`);
      mkdirSync(join(runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_")), { recursive: true });
      writeFileSync(file, body, "utf-8");
      return okJson(rid, agent, { section: key, done: true });
    }
    if (rid.startsWith("flow2-s5:ppt:")) {
      mkdirSync(join(projectRoot, "analysis"), { recursive: true });
      writeFileSync(join(projectRoot, "analysis", "PPT汇报内容.md"),
        `# PPT 汇报内容（TEST_ONLY）\n\n## 发现概览\n\n- ISS-1 勾稽差额 ${T.diff}；ISS-2 审批链倒置。\n`, "utf-8");
      return okJson(rid, agent, { ppt: "analysis/PPT汇报内容.md", done: true });
    }
    if (rid.startsWith("flow2-s5:verify:")) {
      const crossIssue = opts.s5CrossOnIssue ?? "ISS-2";
      const fails = !servedFails.has("s5-cross") && crossIssue
        ? [{ checkId: "R-01", level: "P0", text: `${crossIssue} 事实依据不足：分析结论与原始合同矛盾`, issueId: crossIssue, targets: ["cross"], owner: opts.s5CrossOwner ?? "business-analyst" }]
        : [];
      servedFails.add("s5-cross");
      const lines = String(prompt).split("\n");
      const header = JSON.parse(lines.find((l) => l.startsWith('{"reviewPolicyHash"')));
      const tag = lines.find((l) => l.startsWith("报告版本：")).slice(5).trim();
      return okJson(rid, agent, {
        schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash,
        coverage: { inputSetHash: header.inputSetHash, packageBindings: header.packageBindings, artifacts: header.artifacts, issueIds: header.issueIds, sections: header.sections },
        checks: fails,
      });
    }
    // 跨段返工任务（C05 消费者实际执行）：上游再生 ISS-2——v3 模式走受控修改链（applyIssueChange），
    // 禁 bumpIssueRevision 仅换版（§15.2「G4 只改版本不改事实必失败」同纪律）；随后清单/底稿/回执/人工批准按新修订成套。
    if (String(prompt).startsWith("缺陷 ") && String(prompt).includes("（R-01）")) {
      const issueId = opts.s5CrossOnIssue ?? "ISS-2";
      const pkgId = `PKG-${issueId}`;
      const v3 = opts.v3;
      if (!v3) throw new Error("C11 e2e 全 v3 运行：跨段再生缺 v3 控制上下文");
      const { readIssueView } = await import("../src/issue-view.mjs");
      const { proposeIssueChange, applyIssueChange, CHANGE_ACTION, changeTargetOf } = await import("../src/issue-change.mjs");
      const { recordTrustedDecision } = await import("../src/human-authorization.mjs");
      const cur = readIssueView({ runDir }).issues.get(issueId);
      const oldFacts = cur.fragment.facts;
      const newFacts = `${oldFacts}（跨段返工：分析结论已对齐原始合同，期间口径复核无误）`;
      const proposal = proposeIssueChange({
        issue: cur, feedbackText: "S5 复核 R-01：事实依据不足（合成）",
        changes: [{ field: "facts", oldValue: oldFacts, newValue: newFacts, reason: "分析结论与原始合同对齐", evidenceRefs: ["资料/付款凭证_本期.csv"] }],
        materialPatch: { manifestUpdates: { facts: newFacts } },
      });
      const dec = recordTrustedDecision({
        runDir, action: CHANGE_ACTION, target: changeTargetOf(issueId), proposalHash: proposal.proposalHash,
        decision: "approved", humanContext: v3.humanChannel.context({ evidence: "R-01 整改授权（TEST_ONLY 合成）" }),
      });
      const ch = applyIssueChange({ runDir, projectRoot, operationId: `cross-rework-${issueId}-r01`, proposal, authorizationRef: { decisionId: dec.decisionId }, controlContext: v3.controlContext });
      const rev = ch.issueRevision;
      ip.attachListRow(runDir, pkgId, { rowId: `L-${issueId}`, fp: "row-2", issueRevision: rev });
      ip.attachWorkingPaper(runDir, pkgId, { wpId: `WP-${issueId}`, file: writePaper(projectRoot, "ISS-P002-C1", "返工再生：分析结论与原始合同对齐后的白描事实与金额口径", { fileId: issueId }), fp: "wp-2", issueRevision: rev });
      ip.recordReceipt(runDir, pkgId, { kind: "verifier", ok: true, fp: "v2", issueRevision: rev });
      ip.recordReceipt(runDir, pkgId, { kind: "qa", ok: true, fp: "q2", issueRevision: rev });
      ip.promoteToReviewable(runDir, pkgId);
      ip.recordHumanApproval(runDir, pkgId, { d: syntheticConfirm(runDir, { stage: "S4", g: "G4", matter: `合成包批准 ${`H-${issueId}REAPPR`}`, approver: "c11-op" }).d, approver: "c11-op" });
      return okJson(rid || "rework", agent, { segment: "flow2-s5:rework", regenerated: `${pkgId}@i${rev}`, done: true });
    }
    if (agent === "project-scribe" && rid.startsWith("flow2-s3:scribe-gap:")) {
      return okJson(rid, agent, { segment: "flow2-s3-scribe-gap", processed: consumeS3Gaps(projectRoot), merged: 0, dropped: 0, done: true });
    }
    if (agent === "project-scribe" && rid.startsWith("flow2-scribe:")) {
      return okJson(rid, agent, { segment: "scribe-archive", newFacts: 0, pending: 0, done: true });
    }
    // 交付 redesign：G5 审改走修订派发（机械装配稿上只改被点项）
    if (rid.startsWith("flow2-s5:rev:")) {
      const draftFile = join(runDir, "中间稿", "审计发现.md");
      const note = String(prompt).includes("期间口径") ? "\n\n补充说明：差额 20.00 归属 2023 年度本期，期间口径已核（按反馈补充）。\n" : "";
      writeFileSync(draftFile, readFileSync(draftFile, "utf-8") + note, "utf-8");
      return okJson(rid, agent, { rev: "审计发现.md", done: true });
    }
    const fx = findingsAnswer({ requestId: rid, prompt, root: projectRoot }); // 交付 redesign：并归段共享夹具
    if (fx) return okJson(rid, agent, fx);
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  // P1-a/P1-c 新契约写手面（merge 骨架含合并来源＋units/appbase/t13 并行写手）走共用适配器：
  // 旧夹具整件直写 programs/units 且缺合并来源 → S2 机读闸停线（5 预存红根因①，2026-11-30 修夹具不减闸）。
  const programs = [
    { id: "P001", 事项名称: "采购对账核查", 责任角色: "business-analyst", 前置依赖: [], 风险依据: "M-001" },
    { id: "P002", 事项名称: "合同与期间口径核对", 责任角色: "business-analyst", 前置依赖: [], 风险依据: "M-002" },
  ];
  const unitsOf = (pid) => pid === "P001"
    ? [{ unitId: "P001-U1", programId: "P001", 所属程序名称: "采购对账核查", 前置依赖: [], 输入素材: "采购台账与付款凭证", 验收口径: "逐笔勾稽一致", 产物: "勾稽明细" }]
    : [{ unitId: "P002-U1", programId: "P002", 所属程序名称: "合同与期间口径核对", 前置依赖: [], 输入素材: "合同清单与凭证期间归属", 验收口径: "期间归属正确、口径不混算", 产物: "口径核对底稿" }];
  return { dispatch: withWritingContract(dispatch, { root: projectRoot, runDir, programs, unitsOf, planGaps: opts.planGaps }), log };
}

/** 物业计量/期间核对剧本（全案正常：全量核对零 confirmed，执行轨迹留痕；含合理性存疑+资料不足） */
export function propertyDispatch(projectRoot, runDir, opts = {}) {
  const log = [];
  const dispatch = async (run, agent, prompt, opts2 = {}) => {
    const rid = opts2.requestId ?? "";
    log.push(rid);
    if (agent === "plan-writer" && rid.startsWith("flow2-s1:notice-draft")) {
      writeNoticeDocx(join(projectRoot, "deliverables", "审计通知书.docx"), {
        projectName: "2023 年度物业能耗计量专项审计", unit: "某某物业项目部（TEST_ONLY 合成）",
        scope: "2023 年度物业能耗计量与期间核对", period: "2023-01-01 至 2023-12-31",
      });
      return okJson(rid, agent, { segment: "flow2-s1", notice: "deliverables/审计通知书.docx", items: [
        { name: "抄表员名单", 类型: "人员用工", 期间: "2023 年度", note: "抄表异常说明核实", existing: false },
      ], done: true });
    }
    if (rid.startsWith("flow2-s2:read:")) {
      return okJson(rid, agent, { summary: "已通读全件：计量台账、抄表记录、缴费通知单与制度文本齐备，覆盖 2023 全年。", limits: "无", done: true });
    }
    if (agent === "plan-writer" && rid.startsWith("flow2-s2:domain-plan:")) {
      writeFakeDomainPlan(projectRoot); // AI 分域研判：域来源＝研判产物
      return okJson(rid, agent, { segment: "flow2-s2-domain-plan", domains: 5, done: true });
    }
    if (agent === "business-analyst" && rid.startsWith("flow2-s2:dom:")) {
      const domain = rid.slice("flow2-s2:dom:".length).split(":")[0];
      const slug = domain.replace(/[^\w一-鿿-]+/g, "");
      mkdirSync(join(projectRoot, "analysis", "s2-domains"), { recursive: true });
      writeFileSync(join(projectRoot, "analysis", "s2-domains", `${slug}.json`), JSON.stringify({
        domain, 风险研判: [{ 风险点: "计量与抄表口径差", 依据: "M-101" }], 分析结论: [{ 结论: "台账与抄表全平，期间归属需逐笔核", 依据: "M-101" }],
        程序候选: [{ 事项名称: `${domain}核查`, 风险依据: "M-101", 目标: "核清计量与期间", 步骤: ["取数", "比对"], 所需数据: "计量台账与抄表记录", 预期证据: "核对明细", 责任角色: "business-analyst", 前置依赖: [] }],
      }, null, 2), "utf-8");
      return okJson(rid, agent, { segment: "flow2-s2-dom", domain, proposals: 1, done: true });
    }
    if (agent === "audit-scientist" && rid.startsWith("flow2-s2:app:")) {
      mkdirSync(join(runDir, "中间稿"), { recursive: true }); // md 中间稿落 runDir/中间稿（2026-11-25 裁定）
      writeFileSync(join(runDir, "中间稿", "附表.md"), APPENDIX_TEXT([{ id: "P101", 事项名称: "计量与期间核对" }]), "utf-8");
      return okJson(rid, agent, { segment: "flow2-s2-app", tables: 1, done: true });
    }
    if (rid.startsWith("flow2-s2:hrc:") || rid.startsWith("flow2-s2:hrca:")) {
      return okJson(rid, agent, { segment: "flow2-s2-hrc", errors: 0, done: true });
    }
    if (agent === "plan-writer" && rid.startsWith("flow2-s2:plan")) {
      mkdirSync(join(runDir, "中间稿"), { recursive: true });
      writeFileSync(join(runDir, "中间稿", "审计方案.md"),
        PLAN_TEXT("审计方案（TEST_ONLY 合成·物业计量）", [{ id: "P101", 事项名称: "计量与期间核对" }]), "utf-8");
      return okJson(rid, agent, { segment: "flow2-s2", plan: join(runDir, "中间稿", "审计方案.md").replace(/\\/g, "/"), programs: "deliverables/programs.json", gaps: [], done: true });
    }
    if (rid.startsWith("flow2-s3:read:")) return supplementRead(projectRoot, rid, agent, PROPERTY_SUPPLEMENT);
    if (rid.startsWith("flow2-s3:exec:")) {
      const checks = [
        { checkId: "P101-C1", subject: "计量台账与抄表记录勾稽", conclusion: "refuted", process: "台账 3 行应收（22.00+20.00+24.00=66.00）与抄表折算全量逐表比对", logic: "全平无差异", basis: "计量台账_本期.csv；抄表记录_本期.csv", exclusion: "应收合计 66.00 与抄表折算 66.00 全平，差异怀疑证否", searchScope: "本期台账+本期抄表全量 6 行" },
        { checkId: "P101-C2", subject: "跨期间抄表混入排查", conclusion: "refuted", process: "2022Q4 抄表 12.00 与本期应收逐笔核归属", logic: "期间字段逐条核", basis: "抄表记录_2022Q4.csv", exclusion: "2022Q4 抄表 12.00 归属 2022 期间，本期应收 66.00 不含该笔", searchScope: "抄表记录两期全量" },
        { checkId: "P101-C3", subject: "M-03 读数 11 月突降后回升", conclusion: "suspect", process: "逐月读数序列波动分析", logic: "波动超常规区间，原因未取得书面说明", basis: "抄表异常说明_M03.txt；抄表记录_本期.csv" },
        { checkId: "P101-C4", subject: "M-03 异常书面说明", conclusion: "insufficient", process: "索取抄表员书面说明", logic: "说明未获取，按制度第三条不得入账确认", basis: "抄表异常说明_M03.txt", gap: "抄表员关于 M-03 读数异常的书面说明（向物业项目部索取）" },
      ];
      if (PROPERTY_SUPPLEMENT.every((d) => existsSync(join(projectRoot, d.file)))) {
        checks[2] = { ...checks[2], logic: "已取得书面回复，仅确认读数期间；异常原因仍待证据核实", basis: PROPERTY_SUPPLEMENT[0].file };
        checks[3] = { checkId: "P101-C4", subject: "M-03 异常书面说明", conclusion: "refuted", process: "实际补件后读取抄表员书面回复", logic: "书面回复已收到，但异常成因仍待核实，保留C3疑点", basis: PROPERTY_SUPPLEMENT[0].file, exclusion: "未取得书面回复这一缺件判断不再成立；不据此解释或认定异常成因", searchScope: "2023年度M-03抄表员书面回复" };
      }
      return okJson(rid, agent, { segment: "flow2-s3", programId: "P101", checks, done: true });
    }
    // S5 分节撰写（口径同 procurement 剧本注释）：sec 逐节落 runDir/report-sections/，ppt 落 analysis/
    if (rid.startsWith("flow2-s5:sec:")) {
      const rest = rid.slice("flow2-s5:sec:".length);
      const key = rest.split(":").pop();
      const tag = rest.slice(0, rest.length - key.length - 1);
      const body = key === "00-overview"
        ? ["# 专项审计报告（TEST_ONLY 合成·物业计量）", "", "本报告为 C11 全链验收合成件（TEST_ONLY），不对应真实项目。", "", "## 一、基本情况与审计范围方式", "", "2023 年度物业能耗计量与期间核对专项审计：计量台账与抄表记录全量核对。"].join("\n")
        : key === "01-basis"
        ? "## 二、审计依据\n\n内部审计准则与公司物业管理制度；计量规程与收费文件。\n"
        : ["## 三、报告口径与限制", "", "本轮核查未形成证实问题。执行覆盖与证否、待核事项见零问题说明：",
           "计量台账与抄表记录全量勾稽 66.00 全平；2022Q4 抄表 12.00 归属历史期间已剔除；M-03 读数异常待书面说明，列疑点留痕。"].join("\n");
      const file = join(runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_"), `${key}.md`);
      mkdirSync(join(runDir, "report-sections", String(tag).replace(/[^\w.-]/g, "_")), { recursive: true });
      writeFileSync(file, body, "utf-8");
      return okJson(rid, agent, { section: key, done: true });
    }
    if (rid.startsWith("flow2-s5:ppt:")) {
      mkdirSync(join(projectRoot, "analysis"), { recursive: true });
      writeFileSync(join(projectRoot, "analysis", "PPT汇报内容.md"), "# PPT 汇报内容（TEST_ONLY）\n\n## 发现概览\n\n- 本轮零证实问题；执行覆盖与待核事项见零问题说明。\n", "utf-8");
      return okJson(rid, agent, { ppt: "analysis/PPT汇报内容.md", done: true });
    }
    if (rid.startsWith("flow2-s5:verify:")) {
      const lines = String(prompt).split("\n");
      const header = JSON.parse(lines.find((l) => l.startsWith('{"reviewPolicyHash"')));
      const tag = lines.find((l) => l.startsWith("报告版本：")).slice(5).trim();
      return okJson(rid, agent, {
        schemaVersion: 3, done: true, reportRevision: tag, reviewPolicyHash: header.reviewPolicyHash,
        coverage: { inputSetHash: header.inputSetHash, packageBindings: header.packageBindings, artifacts: header.artifacts, issueIds: header.issueIds, sections: header.sections },
        checks: [],
      });
    }
    if (agent === "project-scribe" && rid.startsWith("flow2-s3:scribe-gap:")) {
      return okJson(rid, agent, { segment: "flow2-s3-scribe-gap", processed: consumeS3Gaps(projectRoot), merged: 0, dropped: 0, done: true });
    }
    if (agent === "project-scribe" && rid.startsWith("flow2-scribe:")) {
      return okJson(rid, agent, { segment: "scribe-archive", newFacts: 0, pending: 0, done: true });
    }
    const fx = findingsAnswer({ requestId: rid, prompt, root: projectRoot }); // 交付 redesign：并归段共享夹具（零问题案无并归派发，兜底）
    if (fx) return okJson(rid, agent, fx);
    { const _rb = handleReviewDispatch(agent, rid, prompt); if (_rb) return { agent, ..._rb }; } // A3 复核假回执

  };
  // 新契约写手面同 procurement（合并来源闸＋并行写手适配器）
  const programs = [{ id: "P101", 事项名称: "计量与期间核对", 责任角色: "business-analyst", 前置依赖: [], 风险依据: "M-101" }];
  const unitsOf = () => [{ unitId: "P101-U1", programId: "P101", 所属程序名称: "计量与期间核对", 前置依赖: [], 输入素材: "计量台账与抄表记录", 验收口径: "全量勾稽一致、期间归属正确", 产物: "计量核对明细" }];
  return { dispatch: withWritingContract(dispatch, { root: projectRoot, runDir, programs, unitsOf }), log };
}
