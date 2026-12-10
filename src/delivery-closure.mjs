/**
 * C09 业务关系闭合 + 流水复核消费（方案 §13）。
 *
 * 边界：本模块只做「关系可证性」判定与就绪包消费调度；不重算金额、不定性、不改主记录。
 * 输入一律是普通数据（issues/packages/清单行/复核回执等），由调用方从权威视图（C03 readIssueView）
 * 与台账装配——本模块不读文件，保证纯函数可测、可在 S4/S5 任意节点复用。
 * 失效模式：ok=true 只在全部必需关系可证时成立；任何断链、吞号、状态降级都以带 code 的
 * errors 条目返回，调用方（S4 闸/S5 核验点/索引）必须 fail-closed，不得降级为警告。
 */

/** confirmed 之外的结论同样要独立复核（§13-3：部分完成不得统计为全覆盖）。 */
export const NON_CONFIRMED_CONCLUSIONS = new Set(["refuted", "insufficient", "no_abnormal", "finding"]);

const asArray = (x) => (x == null ? [] : x instanceof Map ? [...x.values()] : Array.isArray(x) ? x : [x]);

/**
 * 关系闭合校验：核查号→疑点号→问题号→清单行→底稿→证据目录→修订 全链双向可证。
 * @returns {{ok:boolean, errors:Array<{code:string,message:string,refs:object}>}}
 */
export function validateDeliveryClosure({ issues, packages, suspicionRows, checkRows, artifacts, reviews, coverage } = {}) {
  const errors = [];
  const err = (code, message, refs = {}) => errors.push({ code, message, refs });

  const issueList = asArray(issues);
  const pkgList = asArray(packages);
  const suspList = asArray(suspicionRows);
  const chkList = asArray(checkRows);
  const reviewList = asArray(reviews);
  const evDirs = asArray(artifacts?.evidenceDirs);
  const reportMaps = asArray(artifacts?.reportMappings);
  const issueAmounts = asArray(artifacts?.issueAmounts);
  const amountAggs = asArray(artifacts?.amountAggregates);

  const pkgByIssue = new Map(pkgList.map((p) => [p.issueId, p]));
  const issueIds = new Set(issueList.map((i) => i.issueId));

  for (const issue of issueList) {
    const refs = { issueId: issue.issueId };
    const pkg = pkgByIssue.get(issue.issueId);
    if (!pkg) {
      err("CHAIN_PACKAGE_MISSING", `${issue.issueId} 无对应问题包：问题一形成即须成套（§0.2-4）`, refs);
      continue; // 包都没有时下游断链是必然，不重复刷屏
    }
    // 核查号 → 疑点号 → 问题号：升级的核查行必须能指回疑点行，疑点行必须指到本问题
    // 核查号 → 疑点号 → 问题号：核查号=疑点号同号（CHA=SUS），核查行经「处置」列指到问题号；
    // 仅当调用方提供对应清单数据时评审（undefined=无数据域跳过；显式空数组=有台账但查无行，断链）。
    if (checkRows !== undefined) {
      const chk = chkList.find((c) => c.issueId === issue.issueId);
      if (!chk) {
        err("CHAIN_CHECK_MISSING", `${issue.issueId} 在核查清单中无对应来源行（核查号→问题号断链）`, { ...refs, checkId: issue.fragment?.checkId });
      } else if (suspicionRows !== undefined) {
        const susp = suspList.find((s) => s.issueId === issue.issueId || s.suspicionId === chk.checkId || s.checkId === chk.checkId);
        if (!susp) err("CHAIN_SUSPICION_MISSING", `${issue.issueId}（核查号 ${chk.checkId}）已升级问题但疑点清单无对应疑点号映射`, refs);
      }
    }
    // 清单行 / 底稿 / 证据目录：必须存在且修订与问题当前修订一致（边改边审禁止）
    const rows = asArray(pkg.listRows);
    if (!rows.length) err("CHAIN_LIST_ROW_MISSING", `${issue.issueId} 无问题清单行挂接`, refs);
    else if (!rows.some((r) => r.issueRevision === issue.issueRevision)) {
      err("CHAIN_REVISION_MISMATCH", `${issue.issueId} 清单行修订停留在 ${rows.map((r) => r.issueRevision).join("/")}，问题当前修订 ${issue.issueRevision}`, refs);
    }
    const wps = asArray(pkg.workingPapers);
    if (!wps.length) err("CHAIN_WORKPAPER_MISSING", `${issue.issueId} 无对应底稿`, refs);
    else if (!wps.some((w) => w.issueRevision === issue.issueRevision)) {
      err("CHAIN_REVISION_MISMATCH", `${issue.issueId} 底稿修订停留在 ${wps.map((w) => w.issueRevision).join("/")}，问题当前修订 ${issue.issueRevision}`, refs);
    }
    // 证据目录：以「登记在册的证据目录条目」为证（真实包记录无 evidenceDir 字段，证据=fragment.evidence 落盘文件）；
    // 调用方装配 evDirs 时必须只登记实际存在的文件——fragment 引用了但盘上缺失，此处断链。
    const ev = evDirs.find((e) => e.issueId === issue.issueId);
    if (!ev) err("CHAIN_EVIDENCE_MISSING", `${issue.issueId} 无证据目录登记（证据文件须实际存在并随包登记）`, refs);
  }

  // ── finding 保留（§13-2）：doubtBasis 与「合理性存疑」类别不得被表格状态映射吞掉 ──
  for (const issue of issueList) {
    const isFinding = issue.conclusion === "finding" || issue.doubtBasis != null;
    if (!isFinding) continue;
    const refs = { issueId: issue.issueId };
    if (!issue.doubtBasis || !String(issue.doubtBasis).trim()) {
      err("FINDING_DOUBT_BASIS_LOST", `${issue.issueId} 为合理性存疑（finding）但 doubtBasis 为空——存疑依据必须随问题保留`, refs);
    }
    // 只核语义字段（conclusion/category）：清单状态列是契约封闭枚举，finding 随证实档系 2026-11-18 A2 契约明文，
    // 不拿枚举列判「抹平」（否则会与既有契约打架）；doubtBasis 是否入清单列已登记 open item 待裁。
    const chk = chkList.find((c) => c.issueId === issue.issueId);
    const label = `${chk?.conclusion ?? ""}${chk?.category ?? ""}`;
    if (/证实|confirmed/i.test(label)) {
      err("FINDING_FLATTENED_TO_CONFIRMED", `${issue.issueId} 是 finding（合理性存疑），核查清单却标为「${label}」——状态映射不得把存疑升格为证实`, refs);
    }
    for (const rm of reportMaps.filter((m) => asArray(m.sourceIssueIds).includes(issue.issueId))) {
      const carries = rm.doubtBasis != null || /存疑|finding/i.test(String(rm.category ?? ""));
      if (!carries) err("FINDING_DOUBT_BASIS_LOST", `报告并归项 ${rm.reportItemId} 吞掉了 ${issue.issueId} 的合理性存疑类别/doubtBasis`, { ...refs, reportItemId: rm.reportItemId });
    }
  }

  // ── 全状态复核（§13-3）：仅在调用方提供 reviews 时评审（分层：S4 验编号链，回执检查归复核消费侧/S5）──
  // 提供了就 fail-closed：每个问题都要有独立复核回执；非确认结论另须检索范围+执行证明。
  if (reviews !== undefined) {
    for (const issue of issueList) {
      const pkg = pkgByIssue.get(issue.issueId);
      if (!pkg) continue;
      const refs = { issueId: issue.issueId, packageId: pkg.packageId };
      const receipt = reviewList.find((r) => r.objectId === `pkg:${pkg.packageId}` || r.objectId === issue.issueId);
      if (!receipt) {
        err("REVIEW_RECEIPT_MISSING", `${issue.issueId}（结论 ${issue.conclusion ?? "?"}）无独立复核回执——确认/证否/资料不足/无异常/finding 全状态都须复核`, refs);
        continue;
      }
      if (NON_CONFIRMED_CONCLUSIONS.has(issue.conclusion)) {
        if (!receipt.searchScope || !receipt.executionProof) {
          err("REVIEW_SCOPE_PROOF_MISSING", `${issue.issueId} 结论为「${issue.conclusion}」，复核回执缺检索范围或执行证明（证否/不足/无异常类须独立证明查过）`, refs);
        }
      }
      // 审读对象冻结（§13-5）：回执快照指纹须对准当前底稿指纹；变更未重验不得沿用旧通过
      const curWp = asArray(pkg.workingPapers).find((w) => w.issueRevision === issue.issueRevision);
      if (receipt.snapshotFp && curWp && receipt.snapshotFp !== curWp.fp) {
        err("STALE_REVIEW_SNAPSHOT", `${issue.issueId} 复核回执针对快照 ${receipt.snapshotFp}，当前修订底稿指纹 ${curWp.fp}——变更后须新版本重验`, refs);
      }
    }
  }

  // ── 部分完成不得统计为全覆盖（§13-3）──
  if (coverage && coverage.claimed === "full" && Number(coverage.reviewed) < Number(coverage.total)) {
    err("COVERAGE_PARTIAL_AS_FULL", `复核覆盖 ${coverage.reviewed}/${coverage.total} 却声称全覆盖`, { reviewed: coverage.reviewed, total: coverage.total });
  }

  // ── 报告并归单独映射（§13-1/6）：不吞原编号；只认获准包 ──
  for (const rm of reportMaps) {
    const src = asArray(rm.sourceIssueIds);
    const shown = asArray(rm.displayedIssueIds);
    for (const id of src) {
      if (!issueIds.has(id)) err("REPORT_UNKNOWN_ISSUE", `报告项 ${rm.reportItemId} 引用了不在问题台账的编号 ${id}`, { reportItemId: rm.reportItemId, issueId: id });
      if (shown.length && !shown.includes(id)) {
        err("REPORT_MERGE_SWALLOWED_ID", `报告项 ${rm.reportItemId} 并归后只显示 ${shown.join("/")}，原编号 ${id} 被吞——并归须单独映射、原编号全保留`, { reportItemId: rm.reportItemId, issueId: id });
      }
      const pkg = pkgByIssue.get(id);
      const issue = issueList.find((i) => i.issueId === id);
      if (pkg && issue) {
        const approved = asArray(pkg.approvals).some((a) => a.packageRevision === pkg.packageRevision && (a.issueRevision == null || a.issueRevision === issue.issueRevision));
        if (!approved) err("REPORT_FROM_UNAPPROVED", `报告项 ${rm.reportItemId} 消费的 ${id} 包修订 ${pkg.packageRevision} 未获批准——报告只认获准包，不能从未审草稿拿发现`, { reportItemId: rm.reportItemId, issueId: id });
      }
    }
  }

  // ── 重复金额分开标范围，不无脑相加（§13-1）──
  const amtByIssue = new Map(issueAmounts.map((a) => [a.issueId, a]));
  for (const a of issueAmounts) {
    if (a.duplicateOf && !a.scopeLabel) {
      err("DUPLICATE_RANGE_UNLABELED", `${a.issueId} 与 ${a.duplicateOf} 为重复金额但未标范围——重复口径须分开标注`, { issueId: a.issueId, duplicateOf: a.duplicateOf });
    }
  }
  for (const agg of amountAggs) {
    const comps = asArray(agg.components);
    for (const id of comps) {
      const a = amtByIssue.get(id);
      if (a?.duplicateOf && comps.includes(a.duplicateOf)) {
        err("DUPLICATE_AMOUNT_SUMMED", `汇总「${agg.label ?? "?"}」把 ${id} 与其重复来源 ${a.duplicateOf} 同时相加——重复金额须分开标范围，不得无脑相加`, { aggregate: agg.label, issueId: id, duplicateOf: a.duplicateOf });
      }
    }
  }

  // ── 岗位触发（§13-7）：仅在调用方提供岗位台账时评审。内容命中的岗位须有触发记录+输出消费点；
  // 人读件声称「已参与」的岗位必须能对到带消费点的触发记录——未调用岗位不假写已参与。
  const postTriggers = artifacts?.postTriggers !== undefined ? asArray(artifacts.postTriggers) : null;
  const postClaims = artifacts?.postParticipations !== undefined ? asArray(artifacts.postParticipations) : null;
  if (postTriggers || postClaims) {
    for (const issue of issueList) {
      for (const expect of planPostTriggers(issue)) {
        const rec = (postTriggers ?? []).find((t) => t.issueId === issue.issueId && t.post === expect.post);
        if (!rec) err("POST_TRIGGER_MISSING", `${issue.issueId} 内容命中${expect.label}岗（${expect.agent}）但无触发记录——岗位按内容触发，不缺位`, { issueId: issue.issueId, post: expect.post });
        else if (!rec.consumptionPoint) err("POST_CONSUMPTION_POINT_MISSING", `${issue.issueId} ${expect.label}岗已触发但未记录输出消费点——产出被谁消费须可追溯`, { issueId: issue.issueId, post: expect.post });
      }
    }
    for (const claim of postClaims ?? []) {
      const rec = (postTriggers ?? []).find((t) => t.issueId === claim.issueId && t.post === claim.post && t.consumptionPoint);
      if (!rec) err("POST_PARTICIPATION_FABRICATED", `${claim.issueId} 声称 ${claim.post} 岗「已参与」但无对应触发+消费点记录——未调用岗位不假写已参与`, { issueId: claim.issueId, post: claim.post });
    }
  }

  // ── 人读件版式（§13-8）：只机扫 MD 不算版式检查；无实际打开/渲染须记 unverified；无探针证据不得声称 passed。
  const unverified = [];
  const hrFiles = asArray(artifacts?.humanReadable);
  const visuals = artifacts?.visualChecks !== undefined ? asArray(artifacts.visualChecks) : null;
  if (visuals !== null || hrFiles.length) {
    for (const h of hrFiles) {
      const v = (visuals ?? []).find((x) => x.file === h.file);
      if (!v) { err("VISUAL_CHECK_MISSING", `${h.file} 人读件无任何版式检查记录——未实际打开/渲染须如实记 unverified，不得无记录`, { file: h.file }); continue; }
      if (v.status === "passed" && !v.probe) err("VISUAL_CHECK_FABRICATED", `${h.file} 版式声称 passed 但无探针证据（打开/渲染记录）——不假称通过`, { file: h.file });
      if (v.status === "unverified") unverified.push({ file: h.file, reason: v.reason ?? "未实际打开/渲染" });
    }
  }

  return { ok: errors.length === 0, errors, unverified };
}

/**
 * 流水消费（§13-4）：完成组即进入冻结输入/机检/双复核的后续消费，不等所有组编完。
 * packages: [{packageId, whenReady: Promise<payload>}]——whenReady 兑现即消费该包；
 * limit 限并发；单包未就绪/失败不拖累其余包，也绝不把未复核包写成 reviewed。
 * fault 纪律：verify/qa 抛错=执行故障（环境坏），默认 abort——记 failed 后中止流水并整体抛出
 * （与 S4 返工池「执行故障必须抛出」同纪律；吞掉故障继续跑只会白烧复核轮）；
 * fault:"record" 仅用于纯记录场景，把故障当单包失败留痕。
 */
export async function reviewReadyPackages({ run, packages = [], verify, qa, limit = 2, fault = "abort" } = {}) {
  const results = new Map();
  const order = [];
  let firstFault = null;
  // 既有明确保序的单路消费语义不变：limit=1 严格按包序串行（后组再早就绪也不超前消费）；
  // 就绪通道只在多槽（limit≥2）生效——多槽下旧语义本就是"各 worker 各占一槽等就绪、完成序=就绪序"，
  // 新实现只是不再占着槽空等（领取即就绪），完成序/覆盖/编号关系不变。
  if (limit <= 1) {
    for (const p of packages) {
      if (firstFault && fault === "abort") break;
      let payload;
      try { payload = await p.whenReady; }
      catch (e) {
        results.set(p.packageId, { packageId: p.packageId, state: "not_ready", reason: e?.message ?? String(e) });
        if (fault === "abort") { firstFault ??= e; break; }
        continue;
      }
      try {
        const v = await verify(run, p, payload);
        const q = qa ? await qa(run, p, v) : { ok: true };
        const state = v?.ok !== false && q?.ok !== false ? "reviewed" : "failed";
        if (state === "reviewed") order.push(p.packageId);
        results.set(p.packageId, { packageId: p.packageId, state, verify: v, qa: q });
      } catch (e) {
        results.set(p.packageId, { packageId: p.packageId, state: "failed", reason: e?.message ?? String(e) });
        if (fault === "abort") { firstFault ??= e; break; }
      }
    }
    if (firstFault) throw firstFault;
    return { results, order, ok: packages.length > 0 && [...results.values()].every((r) => r.state === "reviewed") };
  }
  // B-1（2026-12-07）：无依赖组就绪后再领取复核槽——领取与就绪经同一异步通道，worker 只在有就绪组时领取，
  // 不做"先领槽再等就绪"的空等占槽（前两组慢、第三组先好时，第三组不再被占着槽的空等挡住）。
  // 保序口径不变：消费序＝各组就绪先后（完成序）；终止靠全量落定后的哨兵，不漏不重复消费。
  // 就绪队列由 whenReady（任务账驱动的组闸）派生，崩溃/恢复后可从既有账重建——不建立第二套持久调度权威。
  const chan = (() => {
    const q = [];
    const ws = [];
    let ended = false;
    return {
      push: (v) => { if (ended) return; q.push(v); const w = ws.shift(); if (w) w(); },
      take: async () => { while (!q.length && !ended) { await new Promise((r) => ws.push(r)); } return q.shift() ?? null; },
      end: () => { ended = true; while (ws.length) ws.shift()(); },
    };
  })();
  let settled = 0;
  const finishOne = () => { settled++; if (settled === packages.length) chan.end(); }; // 全部组闸落定 → 终了哨兵
  for (const p of packages) {
    Promise.resolve(p.whenReady).then(
      (payload) => { if (!firstFault) chan.push({ p, payload }); finishOne(); },
      (e) => {
        results.set(p.packageId, { packageId: p.packageId, state: "not_ready", reason: e?.message ?? String(e) });
        if (fault === "abort") { firstFault ??= e; chan.end(); } // R4：首败即关通道唤醒全部空闲消费者——不等永远不会就绪的组
        finishOne();
      },
    );
  }
  const worker = async () => {
    for (;;) {
      if (firstFault && fault === "abort") return;
      if (results.size >= packages.length) return;
      const item = await chan.take(); // 只在有就绪组时返回（领取即就绪，不空等占槽）
      if (item == null) return; // 终了哨兵
      if (firstFault && fault === "abort") return;
      const { p, payload } = item;
      try {
        const v = await verify(run, p, payload);
        const q = qa ? await qa(run, p, v) : { ok: true };
        const state = v?.ok !== false && q?.ok !== false ? "reviewed" : "failed";
        if (state === "reviewed") order.push(p.packageId);
        results.set(p.packageId, { packageId: p.packageId, state, verify: v, qa: q });
      } catch (e) {
        results.set(p.packageId, { packageId: p.packageId, state: "failed", reason: e?.message ?? String(e) });
        if (fault === "abort") { firstFault ??= e; chan.end(); } // R4：复核执行故障首败即停领新＋关通道唤醒空闲 worker，只收口在飞复核
      }
    }
  };
  const n = Math.max(1, Math.min(limit, packages.length || 1));
  await Promise.all(Array.from({ length: n }, worker));
  if (firstFault) throw firstFault;
  return { results, order, ok: packages.length > 0 && [...results.values()].every((r) => r.state === "reviewed") };
}

/**
 * 岗位触发规则（§13-7）：按问题内容（主题+事实白描）命中专业岗。
 * post 是逻辑岗位名，agent 是仓内在册执行者；内部控制岗无独立在册 agent，归口 qa-gatekeeper（登记差异，不虚构岗位）。
 */
export const DEFAULT_POST_RULES = [
  { post: "contract", label: "合同", agent: "contract-analyst", pattern: /合同|协议|契约/ },
  { post: "policy", label: "制度", agent: "policy-checker", pattern: /制度|办法|规定|细则/ },
  { post: "data", label: "数据", agent: "business-analyst", pattern: /台账|流水|对账|计量|金额/ },
  { post: "synthesis", label: "综合分析", agent: "synthesis-analyst", pattern: /跨域|综合|趋势|比对/ },
  { post: "internal-control", label: "内部控制", agent: "qa-gatekeeper", pattern: /内控|审批|权限|职责分离/ },
];

/** 单问题应触发的岗位清单（纯函数：只看内容，不看台账——「该谁参与」的期望侧）。 */
export function planPostTriggers(issue, rules = DEFAULT_POST_RULES) {
  const text = `${issue?.fragment?.subject ?? ""}${issue?.fragment?.facts ?? ""}`;
  return rules.filter((r) => r.pattern.test(text)).map((r) => ({ issueId: issue.issueId, post: r.post, agent: r.agent, matchedOn: r.label }));
}

/**
 * 由程序台账派生岗位消费记录（实际侧）：岗位 = 程序责任角色，消费点 = 本段消费环节。
 * 只登记能解析到在册角色的程序；解析不出宁可缺记录（由闭合校验报 POST_TRIGGER_MISSING），不虚构参与。
 */
export function buildPostConsumptionRecords({ entries, programsById, point, now }) {
  const records = [];
  for (const e of asArray(entries)) {
    const pid = e.programId ?? e.issue?.fragment?.programId ?? e.issue?.programId;
    const role = programsById?.get?.(pid)?.责任角色 ?? programsById?.[pid]?.责任角色;
    if (!role) continue;
    const rule = DEFAULT_POST_RULES.find((r) => r.agent === role);
    records.push({
      issueId: e.issueId, packageId: e.packageId ?? null, programId: pid,
      post: rule?.post ?? "data", agent: role, consumptionPoint: point,
      at: new Date(now ?? Date.now()).toISOString(),
    });
  }
  return records;
}

/**
 * S5 报告来源核验点（§13-6 补强）：报告只认获准包。
 * - 在册但未获准的问题号出现在报告文本 = 从未审草稿拿发现（REPORT_FROM_UNAPPROVED）；
 * - 获准问题号未在报告成文出现 = 并归吞原编号（REPORT_MERGE_SWALLOWED_ID）。
 * 台账外编号（他项目引用）无法证伪，不判；approvedIssueIds 调用方须先剔零问题占位。
 */
export function validateReportSources({ text, approvedIssueIds = [], ledgerIssueIds = [] } = {}) {
  const errors = [];
  const mentioned = new Set(String(text ?? "").match(/ISS-[A-Za-z0-9-]+/g) ?? []);
  const ledger = new Set(ledgerIssueIds);
  const approved = new Set(approvedIssueIds.filter(Boolean));
  for (const id of mentioned) {
    if (ledger.has(id) && !approved.has(id)) {
      errors.push({ code: "REPORT_FROM_UNAPPROVED", message: `报告出现在册但未获准的问题号 ${id}——报告只认获准包，不能从未审草稿拿额外发现`, refs: { issueId: id } });
    }
  }
  for (const id of approved) {
    if (!mentioned.has(id)) {
      errors.push({ code: "REPORT_MERGE_SWALLOWED_ID", message: `获准问题 ${id} 未在报告成文中出现——并归须单独映射、不吞原编号`, refs: { issueId: id } });
    }
  }
  return { ok: errors.length === 0, errors, mentioned: [...mentioned] };
}
