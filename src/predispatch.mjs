import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadAgents, loadAgentsForRun } from "./agents.mjs";
import { makePathGuard, writeFaceReason } from "./guard.mjs";
import { authorizeFinalPath } from "./final-path-policy.mjs";
import { briefWeightViolation } from "./brief-weight.mjs";

const WRITE_TOOLS = new Set(["write", "edit", "bash", "json_write"]);

export async function predispatchViolation(spec, faces, { runDir, finalPath } = {}) {
  const roles = faces ?? new Map(Object.entries(runDir ? loadAgentsForRun(runDir) : loadAgents()));
  const claims = [spec.outputClaim, ...(spec.outputClaims ?? [])].filter(Boolean);
  const role = roles.get(spec.agent);
  if (!role && runDir && existsSync(join(runDir, "rules-bundle", "manifest.json"))) {
    return { code: "PREDISPATCH_AGENT", reason: `派单有误：本次冻结岗位目录不存在 ${spec.agent}` };
  }
  for (const claim of claims) {
    const reason = writeFaceReason(spec.agent, claim);
    if (reason) return { code: "PREDISPATCH_WRITE", reason: `派单有误：${spec.agent} 无法写入声明的产物：${reason}` };
    if (finalPath && !String(claim).includes("*")) {
      try {
        const verdict = authorizeFinalPath({ ...finalPath, target: claim, action: "write" });
        const detail = verdict.ok ? writeFaceReason(spec.agent, verdict.path) : verdict.reason;
        if (detail) return { code: "PREDISPATCH_WRITE", reason: detail };
      } catch (error) {
        return { code: "PREDISPATCH_WRITE", reason: error.message };
      }
    }
  }
  if (claims.length && role && !role.tools.some((tool) => WRITE_TOOLS.has(tool))) {
    return { code: "PREDISPATCH_TOOLS", reason: `派单有误：${spec.agent} 缺少写入工具` };
  }
  if (claims.length && role?.tools.includes("json_write") &&
      !role.tools.some((tool) => ["write", "edit", "bash"].includes(tool)) &&
      claims.some((claim) => !String(claim).toLowerCase().endsWith(".json"))) {
    return { code: "PREDISPATCH_TOOLS", reason: `派单有误：${spec.agent} 仅有 JSON 写入工具，产物类型不匹配` };
  }
  const weight = briefWeightViolation(spec.agent, spec.input, role?.contextWindow);
  if (weight) return weight;
  const inputs = spec.requiredInputs ?? [];
  if (!inputs.length) return null;
  if (!role?.tools.includes("read")) return { code: "PREDISPATCH_INPUT", reason: `派单有误：${spec.agent} 缺少读取原料的工具` };
  const beforeTool = makePathGuard(spec.agent, { finalPath, runDir }).hooks[0].handlers.beforeTool;
  for (const { file, sha256 } of inputs) {
    try {
      const blocked = await beforeTool({ name: "read", arguments: { path: file } }, {}, {});
      if (blocked?.block) return { code: "PREDISPATCH_INPUT", reason: blocked.block };
      const path = finalPath ? resolve(finalPath.projectRoot, file) : file;
      const actual = createHash("sha256").update(readFileSync(path)).digest("hex");
      if (actual !== sha256) return { code: "PREDISPATCH_INPUT", reason: `原料摘要不一致：${file}` };
    } catch (error) {
      return { code: "PREDISPATCH_INPUT", reason: `原料不可读：${file} (${error.code ?? "READ_FAILED"})` };
    }
  }
  return null;
}
