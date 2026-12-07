// 复核结论 → 反馈箱自动回流：verifier/qa 出具的结构化 fail 项自动进箱走审改回路返工
// @since v0.8.24 —— 试点项目 dh4-r1m 实案：verifier P0×2 与 qa 15 项 fail 从未进箱，人读件带病过闸
// 边界与失效模式：
//   只回流 level∈{P0,P1} 或 veto 的项——P2/P3 多为措辞级噪声，回流会稀释返工焦点；
//   消费指纹按（源+id）而非文本——出具方改述不制造新项，同 id 未修完不静默消失；
//   指纹在审改「通过」后才标记——中途崩溃重跑不丢项（箱内容去重兜重追加）；
//   只追加不覆盖——人工已写的箱内容永远优先；
//   出具方标 targets="cross" 的项由调用方 revise 登记跨段清单，不改本段件（防底稿层问题卡死返工）。
//   v0.8.25 P3 flow-v2 起 collectAutoFeedback 可选接 defect-registry（传 registry 参数）：
//   全级别 fail 登记缺陷账、坏回执阻断补签、消费按对象版本二维屏蔽——不传则 flow-v1 行为不变。
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { registerFromReceipt, isConsumed as defectConsumed } from "./defect-registry.mjs"; // v0.8.25 P3 flow-v2：可选登记缺陷账（不传 = 旧行为逐字节不变）

const sha = (s) => createHash("sha256").update(s).digest("hex");
const fpOf = (source, item) => sha(`${source}|${String(item.id ?? "")}`).slice(0, 16);

/** 解析 qa 检查表尾部的机读回执（```json {"fail_items":[...]}``` 块）；无则空数组。
 *  不解析 md 表格——版式漂移即失效，脆弱面保持为零，缺 JSON 等于没有 fail 可回流。 */
export function parseQaFails(checkText) {
  if (!checkText) return [];
  const blocks = [...checkText.matchAll(/```json\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  for (let i = blocks.length - 1; i >= 0; i--) { // 取最后一个 JSON 块：允许表内另有示例代码块
    try {
      const obj = JSON.parse(blocks[i]);
      if (Array.isArray(obj?.fail_items)) return obj.fail_items.filter((x) => x && x.id != null);
    } catch { /* 非回执块，继续向前找 */ }
  }
  return [];
}

/** 读 verifier 结构化问题清单 verification/*.issues.json（覆盖写语义，随复核重签刷新） */
export function parseVerifierIssues(verificationDir) {
  if (!existsSync(verificationDir)) return [];
  const out = [];
  for (const f of readdirSync(verificationDir).filter((x) => /^issues.*\.json$/.test(x))) { // run-s8 单文件 issues.json；run-s7 分组 issues.g<N>.json
    try {
      const obj = JSON.parse(readFileSync(join(verificationDir, f), "utf-8"));
      for (const it of obj?.issues ?? []) if (it && it.id != null) out.push({ ...it, source: `verifier:${obj.deliverable ?? f}` });
    } catch { /* 单件损坏不拖垮整体：该件视为无问题清单 */ }
  }
  return out;
}

/** 合并两源、按阈值过滤、按消费指纹去重。
 *  阈值：level P0/P1 或 veto=true；未标 level 且非 veto 的项不回流（出具方定级责任在契约）。
 *  opts.registry（可选，v0.8.25 P3 flow-v2）：缺陷账 runDir——全部 fail 项（不论级别）登记
 *  defect-registry（D01 全量登记；身份归一/复发另立后继/达上限待裁在账内自动发生），
 *  坏回执进 opts.blockedSink 要求补签（D06），且消费判定叠加「同指纹+同对象版本」二维屏蔽（D03/D05）。
 *  不传 registry：行为与旧版逐字节一致（flow-v1 调用方零影响）。 */
export function collectAutoFeedback({ verificationDir, qaCheckText, consumedFps = [], registry, objectId, objectVersion = null, stage, maxRounds, blockedSink } = {}) {
  const eaten = new Set(consumedFps);
  const all = [
    ...parseVerifierIssues(verificationDir),
    ...parseQaFails(qaCheckText).map((it) => ({ ...it, source: "qa" })),
  ];
  const seen = new Set();
  const newItems = [];
  for (const it of all) {
    const hot = it.level === "P0" || it.level === "P1" || it.veto === true;
    const fp = fpOf(it.source, it);
    if (registry) {
      // 全级别登记：低级别不回流但必须有去向（triage 留痕，D01）；坏回执阻断补签（D06）
      const r = registerFromReceipt(registry, it, { objectId, objectVersion, source: it.source, stage, maxRounds });
      if (r.blocked && Array.isArray(blockedSink)) blockedSink.push({ source: it.source, id: it.id ?? null, reason: r.reason });
      if (defectConsumed(registry, fp, objectVersion)) continue; // 同指纹同版本已消费才屏蔽（D03/D05：复发的新版本不被吞）
    }
    if (!hot || eaten.has(fp) || seen.has(fp)) continue;
    seen.add(fp);
    newItems.push({ ...it, fp });
  }
  return newItems;
}

/** 追加进反馈箱（只追加不覆盖人工意见；箱内已有的同指纹项跳过） */
export function appendToBox(projectRoot, stage, items) {
  if (!items.length) return false;
  const boxDir = join(projectRoot, "反馈");
  mkdirSync(boxDir, { recursive: true });
  const box = join(boxDir, `${stage}.md`);
  const existing = existsSync(box) ? readFileSync(box, "utf-8") : "";
  const fresh = items.filter((it) => !existing.includes(it.fp)); // fp 随箱留痕，重跑不重复追加
  if (!fresh.length) return false;
  const header = existing.trim().length
    ? ""
    : `# ${stage} 审改意见（自动回流）
> **来源标注（诚实留痕）**：本文件由编排器根据 verifier/qa 结构化回执自动写入，**不是人工审批意见**。
> 回流阈值：P0/P1/否决项；targets=cross 的项登记 STATUS「跨段整改清单」、不在本段改件。
> 人随时可在此追加或改写意见；人工意见与自动条目同等效力。
`;
  const body = fresh.map((it) =>
    `## 自动回流项 ${it.id}（${it.source}｜级别 ${it.level ?? (it.veto ? "否决" : "未标")}｜targets=${Array.isArray(it.targets) ? it.targets.join(",") : (it.targets ?? "?")}）
- 要求：${String(it.text ?? "").replace(/\n+/g, " ")}
- 处置：${isCross(it) ? "【跨段】登记 STATUS「跨段整改清单」，本段不改件" : "本段返工只改此项，其余保持原样"}
- 指纹：${it.fp}
`).join("\n");
  writeFileSync(box, `${header}${existing.trim().length ? existing.trimEnd() + "\n\n---\n\n" : ""}${body}`);
  return true;
}

const isCross = (it) => {
  const t = it.targets;
  if (t === "cross") return true;
  if (Array.isArray(t)) return t.includes("cross");
  return false;
};

// ── 消费指纹（防返工死锁：同指纹通过一轮后不重复进箱；指纹在审改通过后才标记）──
const consumedPath = (projectRoot) => join(projectRoot, "反馈", "已处理", "auto-consumed.json");

export function loadConsumed(projectRoot) {
  const p = consumedPath(projectRoot);
  if (!existsSync(p)) return [];
  try { return JSON.parse(readFileSync(p, "utf-8")); } catch { return []; } // 损坏按未消费处理：多回流一次无害
}

export function markConsumed(projectRoot, entries) {
  if (!entries.length) return;
  const p = consumedPath(projectRoot);
  mkdirSync(dirname(p), { recursive: true });
  const cur = loadConsumed(projectRoot);
  const have = new Set(cur.map((x) => x.fp));
  const now = new Date().toISOString();
  for (const e of entries) if (!have.has(e.fp)) { cur.push({ fp: e.fp, source: e.source ?? "?", id: String(e.id ?? ""), at: now }); have.add(e.fp); }
  writeFileSync(p, JSON.stringify(cur, null, 2));
}
