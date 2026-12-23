// agent 契约装载：解析 agents/*.md 的 frontmatter + 正文（项目契约目录，git 受管）
// 映射说明：tools 里的 replace→edit（pi-durable 内置 read/write/edit/bash）；
// contact_supervisor / jupyter 保名映射（评审 20261014 裁定工具真配）——两者不在 TOOL_OBJECTS，
// 由 host 的 NATIVE_AUDIT_TOOLS 按 agent 实际装配；mcp 仍无对应（pi-durable 1.2.0 无 MCP 客户端机制，见 audit-tools.mjs 头注记）
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contextWindowOf, parseModelRef } from "./models.mjs";

const TOOL_MAP = { read: "read", write: "write", edit: "edit", replace: "edit", bash: "bash", contact_supervisor: "contact_supervisor", jupyter: "jupyter", json_write: "json_write" };

// 黑名单改白名单（评审 20261014 H2/M2）——白名单外字段一律 WARN，杜绝"清单外字段静默丢弃"；
// WARN 按"每 agent 首见"去重，所有被丢弃字段逐个点名。
const WIRED_KEYS = ["name", "description", "model", "thinking", "timeoutMs", "idleTimeoutMs", "tools", "defaultReads"];
const warnedAgents = new Set();

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const km = line.match(/^([A-Za-z]+):\s*(.*)$/);
    if (km) {
      key = km[1];
      meta[key] = km[2].trim() === "" ? [] : km[2].trim();
    } else if (key && /^\s+-\s+/.test(line)) {
      if (!Array.isArray(meta[key])) meta[key] = meta[key] ? [meta[key]] : [];
      meta[key].push(line.replace(/^\s+-\s+/, "").trim());
    }
  }
  return { meta, body: text.slice(m[0].length) };
}

export function loadAgents(agentsDir = fileURLToPath(new URL("../agents/", import.meta.url))) {
  const agents = {};
  const files = [];
  for (const f of readdirSync(agentsDir)) {
    if (f.endsWith(".md") && f !== "README.md") files.push(join(agentsDir, f));
    else {
      const st = join(agentsDir, f);
      try {
        if (readdirSync(st, { withFileTypes: true }).some((e) => e.isFile() && e.name === `${f}.md`))
          files.push(join(st, `${f}.md`));
      } catch { /* 非目录（README.md 等）跳过 */ }
    }
  }
  for (const file of files) {
    const { meta, body } = parseFrontmatter(readFileSync(file, "utf-8"));
    const name = meta.name ?? file.split(/[\\/]/).pop().replace(/\.md$/, "");
    const declaredTools = Array.isArray(meta.tools) ? meta.tools : [];
    const droppedTools = declaredTools.filter((t) => !TOOL_MAP[t]);
    const unwired = Object.keys(meta).filter((k) => !WIRED_KEYS.includes(k));
    if (!warnedAgents.has(name) && (droppedTools.length || unwired.length)) {
      warnedAgents.add(name);
      console.warn(`[agents] ${name} 契约含白名单外字段（静默丢弃，评审 M6/M7/H2）：` +
        [droppedTools.length ? `tools 丢弃=${droppedTools.join(",")}` : "",
         unwired.length ? `未接线字段=${unwired.join(",")}` : ""].filter(Boolean).join("；") +
        "——生效字段仅 name/description/model/thinking/timeoutMs/idleTimeoutMs/tools(映射后)/defaultReads/正文");
    }
    const model = parseModelRef(meta.model ?? process.env.AUDIT_DEFAULT_MODEL ?? "default/qwen-max");
    agents[name] = {
      name,
      description: meta.description ?? "",
      model,
      contextWindow: contextWindowOf(model),
      thinkingLevel: meta.thinking ?? "high", // 缺省 high；现网 medium 降档清单：verifier、working-paper-writer、qa-gatekeeper、report-writer、project-scribe、section-writer（批次演变见 git log；三方一致性由 tests/contract-hygiene.mjs 机检，基线变更须在 README 基线节登记）
      timeoutMs: Number(meta.timeoutMs ?? 3_600_000),
      // gap④：每岗空闲看门狗阈值（ms）——长思考岗（底稿写手/复核）思考期 content 为空、pi.live 不更新，
      // 缺省 15min 会误掐；契约可声明 generous 阈值。未声明→undefined，host 回落 IDLE_TIMEOUT_MS。
      idleTimeoutMs: Number(meta.idleTimeoutMs) > 0 ? Number(meta.idleTimeoutMs) : undefined,
      tools: declaredTools.length ? declaredTools.map((t) => TOOL_MAP[t]).filter(Boolean) : ["read", "bash"],
      defaultReads: Array.isArray(meta.defaultReads) ? meta.defaultReads : [],
      instructions: body.trim(),
      source: file.replaceAll("\\", "/") + "（项目契约 agents/）",
    };
  }
  return agents;
}

/** A4 规则冻结（2026-12-07）：派发/program 重建/恢复预算/S3 角色解析统一读本 run 已验证的岗位快照
 *  （runDir/rules-bundle/files/agents/）——模型/工具/预算与 instructions 同源同版，规则升级只影响下一个 run。
 *  快照缺/坏（旧 run 无快照）→ 回退活目录装载并显式 WARN（兼容旧 run；新 run 的 openRun 已 fail-closed 建好快照）。 */
export function loadAgentsForRun(runDir) {
  const bundleAgents = runDir ? join(runDir, "rules-bundle", "files", "agents") : null;
  if (bundleAgents && existsSync(join(runDir, "rules-bundle", "manifest.json")) && existsSync(bundleAgents)) {
    return loadAgents(bundleAgents);
  }
  console.warn("[agents] runDir 无规则快照，回退活目录装载（旧 run 兼容；新 run 不应到此）");
  return loadAgents();
}
