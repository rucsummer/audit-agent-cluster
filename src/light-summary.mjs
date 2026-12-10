// 轻量定位摘要（终版方案 §5 第二波）：摘要＝轻量模型直调，不是完整 agent 会话。
// 为什么：实读链的重头是"每份资料一个完整 doc-extractor 会话"的会话开销（旧 51 件 75min）；
// 该通道快的本质是解析后紧接一次文本模型调用（pipeline call_l2_text，内网 qwen2.5-32b-instruct）。本模块同构：
// 读解析文本 → 直 API 写定位摘要，无会话、无工具、无 defaultReads。
// 隔离是结构性的：host 只读语料白名单（extracted/ 解析文本＋资料/ 原件文本与表格），模型只能收到
// inline 附文，前轮结论（analysis/issues/deliverables/…）在输入构造上就不可达；定位选择须 ⊆ 白名单索引。
// durable 语义归调用方（flow2-s2 dispatchJob：台账受理/快照/-rN 恢复）；本模块是纯执行器，不写台账不写主清单。
// 边界：只读已解析文本与表格原件，不重 OCR/不重解析（parse-once）；解析文本缺失的资料如实报缺（落缺口清单），
// 不猜内容。质量纪律与 readPrompt（flow2-s2）同源：四要素/锚页码/客观完整/隔离前轮结论，措辞按 inline 形态适配。
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { providerConnection } from "./models.mjs";
import { spawnPyCapture } from "./py-spawn.mjs";
import { createHash } from "node:crypto";

// L2 同款内网轻量模型（pipeline/config.py DEFAULT_L2_PRIVATE_MODEL，实测 26.9 tok/s、L2 样例零错误）
export const LIGHT_SUMMARY_MODEL = "qwen2.5-32b-instruct";

// A4：摘要任务身份件——提示词语义/采样口径升版须 bump，旧摘要任务身份自动失效（不冒充新版已摘要）
export const SUMMARY_PROMPT_VERSION = "ls-v1";

/** 语料内容指纹：逐件全文 sha256（同名同长度换内容也换指纹），按 rel 排序聚合——摘要任务身份的内容锚。 */
export function fingerprintCorpusIndex(index) {
  const h = createHash("sha256");
  const sorted = [...index].sort((a, b) => (a.rel < b.rel ? -1 : 1));
  for (const e of sorted) h.update(`${e.rel}:${createHash("sha256").update(readFileSync(e.abs, "utf-8")).digest("hex")}
`);
  return h.digest("hex");
}

/** 项目语料指纹（一次性算全量；S2 每个实读任务的 jobId 绑定它——内容变即新任务身份，旧摘要不顶替） */
export function corpusFingerprint(projectRoot) {
  const index = buildCorpusIndex(projectRoot);
  return { fp: fingerprintCorpusIndex(index.map((e) => ({ rel: e.rel, abs: join(projectRoot, e.rel) }))), count: index.length };
}

// 语料白名单：extracted/ 的解析文本＋资料/ 的原件文本与表格。pdf/docx 原件不入索引——
// 其可读形态是 extracted/ 解析文本（执行层不重解析）；表格原件无解析文本，读原件本身不算重解析。
const TEXT_EXTS = new Set([".md", ".txt", ".csv"]);
const SHEET_EXTS = new Set([".xlsx"]); // .xls 老格式 openpyxl 不收，不入索引（如实报缺，不假装可读）
const CORPUS_DIRS = ["extracted", "资料"];

// 摘要附文预算：qwen2.5-32b-instruct 上下文 128K token，中文按 ~1.5 字符/token 估，10 万字符附文留足回执与提示词余量。
// 超预算按件均摊截断采样（头 70%＋尾 30%），截断必须显式标注——摘要须如实注明覆盖范围（数量带分母纪律）。
export const CORPUS_CHAR_BUDGET = 100_000;
export const SUMMARY_SAMPLING = `${CORPUS_CHAR_BUDGET}/head70-tail30`;
const MIN_FILE_SHARE = 500;

const parseJsonTail = (text) => {
  const line = String(text ?? "").split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
  if (!line) return null;
  try { return JSON.parse(line.trim()); } catch { return null; }
};

/** 语料白名单索引：[{rel, bytes}]（rel 以项目根为基、正斜杠）。跳过 _/． 前缀目录（_stale 旧解析、imgs 图片）。 */
export function buildCorpusIndex(projectRoot) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const abs = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith("_") || e.name.startsWith(".") || e.name === "imgs") continue;
        walk(abs);
        continue;
      }
      const ext = e.name.slice(e.name.lastIndexOf(".")).toLowerCase();
      const base = relative(projectRoot, abs).split(sep).join("/");
      const inExtracted = base.startsWith("extracted/");
      if (inExtracted ? TEXT_EXTS.has(ext) : (TEXT_EXTS.has(ext) || SHEET_EXTS.has(ext))) {
        out.push({ rel: base, bytes: statSync(abs).size });
      }
    }
  };
  for (const d of CORPUS_DIRS) walk(join(projectRoot, d));
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

/** 名称即路径时直接定位（省一次定位调用）；语义名（"采购结算单6份"）返回空，走定位调用。 */
export function directResolve(item, byRel) {
  const name = String(item?.name ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
  if (byRel.has(name)) return [name];
  // 原件路径 → 对应解析文本（extracted/<域>/l1_text/<原名>.md 命名约定，pipeline 产物形态）
  const base = name.split("/").pop();
  if (base && /\.[A-Za-z0-9]+$/.test(base)) {
    const hits = [...byRel.keys()].filter((rel) => rel.startsWith("extracted/") && rel.endsWith(`/${base}.md`));
    if (hits.length) return hits;
  }
  return [];
}

/** 资料登记卡（定位与摘要共用）：只含主清单登记字段，不带任何分析产物。 */
function itemCard(item) {
  return [
    `《${item.name}》（主清单 ${item.itemId}，来源：${item.source ?? "未标注"}）`,
    item.类型 ? `类型：${item.类型}` : "",
    item.期间 ? `期间：${item.期间}` : "",
    item.note ? `登记备注：${String(item.note).slice(0, 600)}` : "",
  ].filter(Boolean).join("\n");
}

export function locatePrompt(item, index) {
  return [
    `你是资料定位员（轻量工序，无文件工具）。任务：从下方解析语料索引中，选出属于这份资料的文件。`,
    itemCard(item),
    `解析语料索引（相对项目根路径｜字节数）：`,
    ...index.map((e) => `- ${e.rel}｜${e.bytes}`),
    `规矩：只许选索引中列出的路径，逐字照抄；一份资料可对应多个文件（如"劳动合同23份"对应 23 个解析文本）；`,
    `宁缺毋滥——归属不确定的不选；索引中没有对应文件时 files 给空数组，并在 missing 写明缺什么。`,
    `回执最后一行 JSON：{"files":["extracted/…/xxx.pdf.md"],"missing":""}`,
  ].join("\n");
}

// 质量纪律与 readPrompt（flow2-s2）同源；③ 按 inline 附文形态适配（host 代读，模型不开文件）。
function disciplineLines(item) {
  const isPrior = item.source === "往年参考";
  return [
    `摘要用途：给其他 agent 快速定位资料（按内容找，不按文件名猜）。`,
    `摘要要求（定位摘要，不是审计分析）：`,
    `① ≤300 字；② 四要素齐全：是什么（谁的什么资料）／覆盖期间／管什么（内容范围）／关键特征（页数·表数·notable）；③ 以内容为准：必须依据下方附文的实际内容，不得只凭文件名或登记备注下结论。`,
    `④ 客观完整无歧义（用户裁定，2026-10-24）：措辞必须具体可执行，下个 agent 看完直接能用、不用猜——数量必带分母（"23 种写法/共 150 行"，不写"23 种读法"式黑话）；同一事实多种表述时并列照录并注明关系（"谭示例亦写作谭示峰"，不说"存在异写"）；这文件能干什么、该怎么用，看完即知。`,
    `隔离纪律（2026-10-24 用户裁定，验收纯洁性）：只依据本资料附文与上方登记卡；前轮分析结论一律不得引用（如出现前轮术语/编号如 GAP-xx、SUSPECT-xx、DR-xx，本摘要即判不合格重写）。摘要里的每个事实必须能指到"这份资料的哪一页/哪张表/哪个文件"。`,
    `附文可能经截断采样（截断处有显式标注）：覆盖范围如实注明（"已核前 N 字符/共 M 字符"式），不得把采样所见说成全量结论。`,
    isPrior ? `本件为往年内审资料（历史参照）：必须标明主体/期间限制（${item.limit || item.note || "限制待人工标注"}），旧发现与整改声称不得当本期事实引用。` : "",
  ].filter(Boolean);
}

export function writerPrompt(item, corpus, missing = "") {
  return [
    `你是资料摘要员（doc-extractor 角色的轻量工序，无文件工具）。任务：为这份资料写定位摘要；解析文本由 host 代读附在下方。`,
    itemCard(item),
    ...disciplineLines(item),
    missing ? `定位注记（选件时自报缺口，摘要须如实带上）：${missing}` : "",
    `回执最后一行 JSON：{"itemId":"${item.itemId}","summary":"定位摘要（≤300 字，四要素）","limits":"适用限制或缺项","done":true}`,
    ``,
    `--- 本资料解析文本（共 ${corpus.length} 件）---`,
    ...corpus.map((c) => `\n### 文件：${c.rel}（原文 ${c.chars} 字符${c.truncated ? "，已截断采样" : ""}）\n${c.text}`),
  ].filter(Boolean).join("\n");
}

/** 摘要回执机检（不合格重写；与 readPrompt 回执契约同形）。≤300 字是提示词纪律，不做硬拒（旧链同口径）。
 *  A4：opts.truncated=true（附文经截断采样）时 summary+limits 必须带覆盖范围注明（截断/采样/已核），缺注明即不合格重写。 */
export function validateSummary(text, item, { truncated = false } = {}) {
  const ans = parseJsonTail(text);
  if (!ans || ans.done !== true) return { ok: false, reason: "回执缺最后一行 JSON 或 done!==true" };
  if (ans.itemId !== undefined && ans.itemId !== item.itemId) return { ok: false, reason: `回执 itemId 失配（${ans.itemId} ≠ ${item.itemId}）` };
  if (!String(ans.summary ?? "").trim()) return { ok: false, reason: "回执 summary 为空" };
  if (/(GAP|SUSPECT|DR)-[A-Za-z0-9]/.test(String(ans.summary))) return { ok: false, reason: "摘要引用前轮编号（隔离纪律违规）" };
  if (truncated && !/截断|采样|已核|覆盖|节选/.test(String(ans.summary ?? "") + String(ans.limits ?? "")))
    return { ok: false, reason: "附文经截断采样，摘要/限制未注明覆盖范围（采样摘要不得冒充全量分析）" }; // A4：采样摘要不得冒充全量
  return { ok: true, answer: ans };
}

/** OpenAI 兼容 /chat/completions 纯文本直调（与 pipeline call_l2_text 同构）：指数退避重试，耗尽抛错。 */
export async function callTextModel(prompt, { model = LIGHT_SUMMARY_MODEL, connection, fetchImpl = fetch, timeoutMs = 180_000, retries = 2, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const conn = connection ?? providerConnection();
  const url = conn.baseUrl.replace(/\/+$/, "") + "/chat/completions";
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetchImpl(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${conn.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], temperature: 0.1, max_tokens: 2048 }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) throw new Error(`[light-summary] HTTP ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
      const data = await resp.json();
      const content = data?.choices?.[0]?.message?.content;
      const text = Array.isArray(content) ? content.map((c) => c?.text ?? "").join("") : String(content ?? "");
      if (!text.trim()) throw new Error("[light-summary] 模型返回空文本");
      return text;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) await sleep(5000 * 2 ** attempt);
    }
  }
  throw new Error(`轻量模型调用失败（重试 ${retries} 次后放弃）：${lastErr?.message ?? lastErr}`);
}

/** 附文装配：逐件读文本；表格经 dump-xlsx-text.py 转文本（read-only，不改原件）。超预算截断采样并显式标注。 */
export async function assembleCorpus(projectRoot, files, { spawnPy = spawnPyCapture } = {}) {
  const share = Math.max(MIN_FILE_SHARE, Math.floor(CORPUS_CHAR_BUDGET / files.length));
  const corpus = [];
  for (const rel of files) {
    const abs = resolve(projectRoot, rel);
    if (!abs.startsWith(resolve(projectRoot) + sep)) throw new Error(`语料路径越界：${rel}`);
    let raw;
    if (SHEET_EXTS.has(rel.slice(rel.lastIndexOf(".")).toLowerCase())) {
      const r = await spawnPy(join(import.meta.dirname, "..", "scripts", "dump-xlsx-text.py"), [abs], { cwd: projectRoot });
      if (r.code !== 0 || !r.out.trim()) throw new Error(`表格转文本失败（${rel}）：${r.text.trim().slice(-200)}`);
      raw = r.out;
    } else {
      raw = readFileSync(abs, "utf-8");
    }
    const chars = raw.length;
    let text = raw, truncated = false;
    if (chars > share) {
      const head = Math.ceil(share * 0.7);
      text = `${raw.slice(0, head)}\n……〔中段截断：原文共 ${chars} 字符，此处采样 ${share} 字符〕……\n${raw.slice(-(share - head))}`;
      truncated = true;
    }
    corpus.push({ rel, chars, truncated, text });
  }
  return corpus;
}

/** 一份资料的定位摘要（纯执行器）：定位（名称即路径则免调用）→ 附文装配 → 一次摘要调用＋回执机检。
 *  返回 {text, model, files}；失败抛错（调用方落 failed/缺口，不静默）。 */
/** A4：定位选择预解析（派发前形成摘要任务身份用）——名称即路径直解 → locateCache 命中 → 定位调用（结果落账本）。
 *  allowEmpty=true 时不抛（返回空选件+missing，供身份指纹退化到语料级）；summarizeMaterial 侧（生产执行）照旧报缺。
 *  noModelLocate=true 时跳过定位调用（worker 预解析绝不调模型——定位留给执行侧 summarizeMaterial，经 locateCache 复用其结果）。 */
export async function resolveMaterialFiles(projectRoot, item, opts = {}) {
  const index = buildCorpusIndex(projectRoot);
  if (!index.length) {
    if (opts.allowEmpty) return { files: [], missing: "语料为空", index };
    throw new Error(`解析语料为空（extracted/ 与 资料/ 无可读文本）：${item.itemId}`);
  }
  const byRel = new Map(index.map((e) => [e.rel, e]));
  let files = directResolve(item, byRel);
  let missing = "";
  const cacheKey = `${item.itemId}|${opts.corpusFp ?? "nocfp"}`;
  if (!files.length && opts.locateCache) {
    const hit = opts.locateCache.get(cacheKey);
    if (hit && Array.isArray(hit.files) && hit.files.every((f) => byRel.has(String(f)))) { files = [...new Set(hit.files.map(String))]; missing = String(hit.missing ?? ""); }
  }
  if (!files.length && !opts.noModelLocate) {
    const locateText = await callTextModel(locatePrompt(item, index), opts);
    const ans = parseJsonTail(locateText);
    if (!ans || !Array.isArray(ans.files)) throw new Error(`定位回执不可解析（须最后一行 JSON 含 files 数组）：${item.itemId}`);
    const bad = ans.files.filter((f) => !byRel.has(String(f)));
    if (bad.length) throw new Error(`定位选择越出语料白名单（拒收）：${bad.join("、")}`);
    files = [...new Set(ans.files.map(String))];
    missing = String(ans.missing ?? "");
    if (opts.locateCache && files.length) opts.locateCache.set(cacheKey, { files, missing, at: new Date().toISOString() });
  }
  if (!files.length && !opts.allowEmpty) throw new Error(`解析文本未定位到（${missing || "索引中无对应文件"}）：${item.itemId}《${item.name}》`);
  return { files, missing, index };
}

export async function summarizeMaterial(projectRoot, item, opts = {}) {
  let files, missing;
  if (Array.isArray(opts.files) && opts.files.length) {
    // A4：调用方已完成定位预解析（身份绑定同源）——直接用预解析选件，不重复定位
    files = opts.files; missing = String(opts.missing ?? "");
  } else {
    const r = await resolveMaterialFiles(projectRoot, item, opts);
    files = r.files; missing = r.missing;
  }
  const index = buildCorpusIndex(projectRoot);
  const byRel = new Map(index.map((e) => [e.rel, e]));
  const corpus = await assembleCorpus(projectRoot, files, opts);
  const prompt = writerPrompt(item, corpus, missing);
  let feedback = "", lastReason;
  for (let attempt = 0; attempt <= 2; attempt++) {
    const text = await callTextModel(prompt + feedback, opts);
    const v = validateSummary(text, item, { truncated: corpus.some((c) => c.truncated) }); // A4：截断采样摘要须注明覆盖范围
    if (v.ok) {
      return { text, model: opts.model ?? LIGHT_SUMMARY_MODEL, files: corpus.map(({ rel, chars, truncated }) => ({ rel, chars, truncated })) };
    }
    lastReason = v.reason;
    feedback = `\n\n【上一轮回执不合格，重写】${v.reason}。只修回执问题，摘要纪律不变，重新输出（最后一行 JSON）。`;
  }
  throw new Error(`定位摘要回执不合格（重写 2 轮后仍不合格）：${lastReason}`);
}