// AI 分域研判夹具助手（零模型）：真身是 plan-writer 落 analysis/s2-domain-plan.json；
// 这里按采购业务链给一份四要素齐全的合法研判产物，各假 host 套件共用（域来源改 AI 后的夹具供给）。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FAKE_DOMAINS = ["采购与立项", "合同与订单", "验收与入库", "结算与付款", "供应商管理"];
export const FAKE_AUDIT_TYPE = { 类型: "采购合规专项审计", 判断依据: "自测夹具：项目背景为商贸公司采购业务全流程，资料为采购链条单据" };

export function writeFakeDomainPlan(projectRoot, domains = FAKE_DOMAINS) {
  mkdirSync(join(projectRoot, "analysis"), { recursive: true });
  const plan = {
    auditType: FAKE_AUDIT_TYPE,
    // 风险权重核心/辅助混合：两种取值的渲染与字段断言都要供到（夹具数据，非派单断言）
    domains: domains.map((d) => ({ 域名: d, 覆盖业务环节: `${d}环节`, 风险依据: "M-001", 风险权重: d === "供应商管理" ? "辅助" : "核心", 分域理由: "自测夹具：按采购业务链拆分" })),
    检索留痕: [{ 检索词: "采购", 范围: "industry/", 命中: "自测占位" }],
  };
  writeFileSync(join(projectRoot, "analysis", "s2-domain-plan.json"), JSON.stringify(plan, null, 2), "utf-8");
  return plan;
}