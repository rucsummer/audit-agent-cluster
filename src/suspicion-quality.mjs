// 疑点质量闸（2026-11-29 用户定义：疑点＝具体差异；可理解性优先，形式灵活不套死模板）。
// 权威：scripts/flow2-s3.mjs execPrompt「疑点＝具体差异」＋「人读可理解性」纪律。
// 设计纪律（Anthropic goals-not-scripts）：只做「是否说清了差异」的宽松语义信号检查，给具体诊断供业务闸预算内重派，
// 不强制固定句式（「X与Y差异是Z」是示意不是模板）；无差异的控制观察/可核验性评价 flagged 归问题/缺陷 territory。
// 边界：advisory 诊断（不硬停 live S3 主循环），登记 analysis/疑点质量待裁.md 供人工/重派；通用零项目词。

// 差异信号词（宽松：只要说清「两记录/记录与标准」差在哪即可，不限句式）。
const DIFF_SIGNAL = /差异|不一致|不符|超出|低于|高于|多于|少于|大于|小于|偏差|差额|多计|少计|异写|不同|矛盾|相差|缺口|短少|溢余|vs|VS|比对.*差|差\s*\d|少\s*\d|多\s*\d/;
// 控制观察/可核验性评价信号（无差异时属控制缺陷 territory，非疑点）。
const CONTROL_OBS = /可核验性|完备性|控制观察|可验证性|健全性|有效性评价/;

/** 单条疑点质量诊断。返回 null＝合格；否则 {checkId, rule, hint}。
 *  只看 suspect（待核疑点）；confirmed/finding/refuted/insufficient 各有其闸，不在此判。 */
export function suspicionDiagnosis(check) {
  if (check?.conclusion !== "suspect") return null;
  const text = `${check.subject ?? ""} ${check.facts ?? ""} ${check.logic ?? ""}`;
  const checkId = check.checkId ?? "?";
  if (!DIFF_SIGNAL.test(text)) {
    const control = CONTROL_OBS.test(text);
    return {
      checkId,
      rule: control ? "疑点须有差异·控制观察混入" : "疑点须有差异",
      hint: control
        ? `「${check.subject ?? ""}」是控制观察/可核验性评价（无具体差异），属控制缺陷 territory，应归 finding/confirmed 或缺陷登记，不作疑点。`
        : `疑点「${check.subject ?? ""}」未写明具体差异（差异双方＋差异值）。疑点＝两记录之间或记录与约定标准之间的具体差异，请说清拿什么和什么比、差在哪、差多少。`,
    };
  }
  if ((check.subject ?? "").trim().length < 6) {
    return { checkId, rule: "疑点标题过短", hint: `疑点标题「${check.subject ?? ""}」过短，须一句话点明差异是什么（让人一眼明白查的是啥）。` };
  }
  return null;
}

/** 整册疑点质量诊断（advisory）。返回 {pass, issues:[...]}；pass＝无 suspect 质量缺陷。 */
export function suspicionQualityGate(checks) {
  const issues = (checks ?? []).map(suspicionDiagnosis).filter(Boolean);
  return { pass: issues.length === 0, issues };
}

export function formatSuspicionIssues(issues) {
  return issues.map((i) => `- [${i.rule}] ${i.checkId}：${i.hint}`).join("\n");
}