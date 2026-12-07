// 固定人读交付契约（对齐旧版合格交付包 p1_dh-v3-real/交付物_试点项目_20261123；2026-12-03 交付 redesign：07 审计报告→审计发现、06 底稿→核查底稿＋06附问题底稿）；只收阅读件，不以机读账或一份导读冒充成套底稿。
// 打包仅验证路径、类型和非空，不把一字节路径夹具当成 Office 可读性证明。
import { existsSync, mkdirSync, readFileSync, copyFileSync, readdirSync, lstatSync } from "node:fs";
import { join, resolve, dirname, basename, extname, sep, relative } from "node:path";

// 固定人读交付契约（编号即人读顺序；source 指明事实来源段；kind 指明 AI 写作形态）。
// factory=true 的件直收产出段出厂件（不重写）：factoryFile 为项目根相对路径，字节绑定同出厂件缓存校验逻辑。
export const HUMAN_PACKAGE = [
  { no: "00", name: "00_审计通知书.docx", kind: "docx", source: "S1", factory: true, factoryFile: "deliverables/审计通知书.docx", desc: "审计通知书（S1 出厂件直收，G2 已审，不重写）" },
  { no: "01", name: "01_资料清单.xlsx", kind: "xlsx", source: "S1", desc: "资料主清单外发视图（已到位+拟索取），人读列" },
  { no: "02", name: "02_审计方案.docx", kind: "docx", source: "S2", factory: true, factoryFile: "deliverables/审计方案.docx", desc: "审计方案正文（S2 出厂件直收，G1 已审）" },
  { no: "02附", name: "02附_审计方案_程序清单.xlsx", kind: "xlsx", source: "S2", desc: "程序清单（AI 人读表，枢纽对应链）" },
  { no: "02附2", name: "02附2_方案附表.xlsx", kind: "xlsx", source: "S2", factory: true, factoryFile: "deliverables/方案附表.xlsx", desc: "方案附表（S2 出厂件直收；方案正文执行明细引用 T13/T14 的落点，缺件即悬空引用）" },
  { no: "03", name: "03_核查清单.xlsx", kind: "xlsx", source: "S3", desc: "核查清单（AI 审计语言，逐程序结论）" },
  { no: "04", name: "04_疑点清单.xlsx", kind: "xlsx", source: "S3", desc: "疑点清单（AI 完整描述，四态）" },
  { no: "05", name: "05_问题清单.xlsx", kind: "xlsx", source: "S4", desc: "问题清单（逐 ISS 核查索引：AI 自包含详述+读我导读；审计发现按 FD 号另件，本件保留 ISS 索引供追溯）" },
  { no: "06", name: "06_核查底稿", kind: "dir", source: "S4", desc: "逐 ISS 核查底稿（核查过程留痕，编号保留 ISS-x；AI 白话说明+数据页）" },
  { no: "06附", name: "06附_问题底稿", kind: "dir", source: "S4", desc: "逐发现 FD 问题底稿（支撑审计发现的证据汇总：影像定值+独立重算+条款，开头一行并归溯源）" },
  { no: "07", name: "07_审计发现.docx", kind: "docx", source: "S5", factory: true, factoryFile: "deliverables/审计发现.docx", desc: "审计发现（S5 出厂件直收，G5/G6 已审；周小结抬头+管理方面分组+子发现，只写问题）" },
];

// 统一人读写作标准（所有 AI 交付件共用 preamble；机扫 human_readable_check 兜底）
export const HUMAN_WRITING_STANDARD = [
  "你是审计阅读件写手。产出的每一件都必须「任何人拿到就能读懂」，不依赖背景知识、不依赖机读账。",
  "硬规矩：① 纯人话审计语言，禁机器词/英文 token/技术黑话（轴/命中/字段/l1_text/agent 名/.xlsx 格式名/程序内部编号裸用）；",
  "② 自包含：每条问题/疑点/核查结论把「事实+依据+影响+建议」写完整，不写「见某文件」式空引用；",
  "③ 数字必带单位与期间，照录原件不篡改，关键数给分母；④ 括号从简、只讲审计对象的事，不写执行过程/版本号/门禁编号/仓库路径；",
  "⑤ 清单类首置「读我」导读页（一页看懂：主题白话结论+数量+四态），明细页行高撑开、列名纯中文；",
  "⑥ 底稿每张三要素横幅（作用/来源/方法）+「00_读我」分析路径导读；⑦ 报告用集团公文式样（叙事短标题、数据表带单位与注）。",
  "事实一律以运行账/已实读资料为准，不得编造；资料不足如实标缺口，不虚构证实。",
].join("\n");

// 原始输入只作事实依据，不允许写手另取未获准草稿或把技术绑定头抄成阅读正文。
export function buildHumanPrompt(item, { factsSummary, ledgerSummary }) {
  const head = `${HUMAN_WRITING_STANDARD}\n\n项目完整事实：${factsSummary}\n\n本件来源（${item.source} 段同版完整账与获准包，机器字段仅供追溯，不抄入正文）：\n${ledgerSummary}\n\n只使用本轮提供的事实与获准问题，不读取其他草稿，不增删获准问题。回复完整 markdown 正文，不回复 JSON 或机器完成回执；由 runner 保存源稿和渲染，不自行改账或写文件。\n\n`;
  switch (item.no) {
    case "01":
      return head + `产出 ${item.name} 的源 markdown：第一节必须是「## 读我」，概览资料主题、数量与到位状态；继资料明细表，列＝序号/资料名称/类型/期间与口径/到位状态/备注。只外发所需资料，不暴露内部协调事项。`;
    case "05":
      return head + `产出 ${item.name} 的源 markdown：首「读我」页（22 项式自包含概览：所属方面分组+白话结论+数量），继「问题清单」表，列＝序号/所属方面/问题/问题详述（事实与依据完整）/影响金额与性质/管理建议/追溯（获准编号+批准记录+证据定位）/程序号（链入口）。每问题详述自包含≥3 句。`;
    case "03":
      return head + `产出 ${item.name} 源 markdown：首「读我」页（逐程序白话结论+四态数量），继核查结论总表（程序中文名/纯中文结论/依据/证据定位）+每已结线索一页核查记录。suspect 未结线索不收入。`;
    case "04":
      return head + `产出 ${item.name} 源 markdown：首「读我」页，继疑点明细（疑点号/完整描述/四态/下一步/证据定位），描述自包含。`;
    case "06":
      return head + `产出 06 核查底稿导读的 markdown 正文：说明分析路径、各核查单号（ISS-x）与底稿目录及数据页关联、作用/来源/方法和用语。逐 ISS 核查底稿与数据页复用本轮获准包 workingPapers 的原件，不重写数据、不另造底稿；本稿仅作「00_读我」，不能声称自己就是整套底稿。核查底稿＝核查过程留痕；支撑审计发现的证据汇总另见 06附 问题底稿（FD 号）。`;
    case "06附":
      return head + `产出 06附 问题底稿导读的 markdown 正文：说明审计发现（FD-1~N）与问题底稿的对应、每份底稿的并归来源核查底稿（ISS 号）、证据汇总口径（影像定值/独立重算/条款依据）与用语。逐 FD 问题底稿复用本轮获准 fdPapers 的原件，不重写数据、不另造底稿；本稿仅作「00_读我」，不能声称自己就是整套底稿。`;
    case "07":
      return head + `产出 ${item.name} 源 markdown：审计发现体例（周小结抬头：审计发现/审计项目/审计期间/发现时点；主要审计发现按管理方面分组 1/2/3＋子发现（1）（2），每子发现＝标题点本质＋金额（记录额/测算值非损失）＋事实叙述＋详情见问题底稿 FD-x；只写问题，不写基本情况/范围方式框架），发现挂获准编号与批准记录，措辞与证据/人审状态一致，不定性定级（归人）。`;
    case "02附":
      return head + `产出 ${item.name} 源 markdown：程序清单人读表（程序号/事项名称/风险依据/目标/步骤人话/所需数据/预期证据/责任岗位中文名/对应资料M号/核查条目/疑点/问题/底稿页/报告节 的对应链），禁英文 agent 名。`;
    default:
      return head + `产出 ${item.name} 的人读源稿（markdown），按本件 desc：${item.desc}。`;
  }
}

const machineText = (text) => {
  const s = text.replace(/^\uFEFF/, "").trim();
  if (/```\s*(?:json|jsonl)\b/i.test(s)) return true;
  try { JSON.parse(s); return true; } catch { /* 正文不是整份 JSON 时仍核每行，防尾行回执混入。 */ }
  return s.split(/\r?\n/).some((line) => {
    if (!/^\s*[\[{]/.test(line)) return false;
    try { const v = JSON.parse(line); return v !== null && typeof v === "object"; } catch { return false; }
  });
};

export function assertHumanMarkdown(text, item) {
  if (typeof text !== "string" || !text.trim()) throw new Error("人读正文为空");
  if (machineText(text)) throw new Error("机器 JSON/回执不能作为人读正文");
  if (!/^#{1,3}\s+\S/m.test(text)) throw new Error("人读正文缺 markdown 标题");
  if (item?.kind === "xlsx" && !/^##\s+读我\s*$/m.test(text)) throw new Error("人读清单正文缺读我导读");
  if (!text.split(/\r?\n/).some((line) => line.trim() && !/^\s*(?:#|```)/.test(line))) throw new Error("人读正文只有标题，无事实内容");
  return text;
}

// 祖先目录也不能是链接；否则只检查叶子会让目录链接绕过作用域。
export function assertDeliveryPath(file) {
  const abs = resolve(file);
  for (let cur = abs; ; cur = dirname(cur)) {
    try { if (lstatSync(cur).isSymbolicLink()) throw new Error(`拒绝 symlink/链接：${cur}`); }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    if (dirname(cur) === cur) break;
  }
  return abs;
}

const humanExtensions = new Set([".xlsx", ".docx", ".md", ".pdf", ".csv", ".txt"]);
export function validateHumanTree(file, kind = "dir") {
  const errors = [];
  const walk = (abs, expected) => {
    try {
      assertDeliveryPath(abs);
      const stat = lstatSync(abs);
      if (expected === "dir" && !stat.isDirectory()) { errors.push(`错误类型，须目录：${abs}`); return; }
      if (stat.isDirectory()) {
        if (expected && expected !== "dir") { errors.push(`错误类型，须 ${expected} 文件：${abs}`); return; }
        const names = readdirSync(abs);
        if (!names.length) errors.push(`空底稿目录：${abs}`);
        for (const name of names) walk(join(abs, name));
        return;
      }
      if (!stat.isFile()) { errors.push(`错误类型，须普通文件：${abs}`); return; }
      const ext = extname(abs).toLowerCase();
      if (/^\.jsonl?$/.test(ext)) errors.push(`机器件进交付包：${abs}`);
      else if (!humanExtensions.has(ext) || (expected && ext !== `.${expected}`)) errors.push(`错误类型：${abs}`);
      if (!stat.size) errors.push(`空文件：${abs}`);
      if ([".md", ".txt", ".csv"].includes(ext) && machineText(readFileSync(abs, "utf-8"))) errors.push(`机器正文伪装阅读件：${abs}`);
    } catch (e) { errors.push(e.message); }
  };
  walk(resolve(file), kind);
  if (kind === "dir" && !errors.length) {
    const files = humanTreeFiles(file);
    if (!files.some((f) => !/^00_读我\.(md|docx|xlsx)$/i.test(basename(f)))) errors.push(`空底稿目录，仅有读我不能冒充成套：${file}`);
  }
  return { ok: errors.length === 0, errors };
}

export function humanTreeFiles(file) {
  const abs = assertDeliveryPath(file), stat = lstatSync(abs);
  if (stat.isFile()) return [abs];
  if (!stat.isDirectory()) throw new Error(`错误类型：${abs}`);
  return readdirSync(abs).sort().flatMap((name) => humanTreeFiles(join(abs, name)));
}

// 底稿目录收录口径（2026-11-24 裁定「底稿不要读我」；MD 不代正式底稿）：嵌套结构原样保留，
// 只收逐问题正式 Office 底稿（xlsx/docx）；读我导读、md 说明件、~$ 临时件、备份件不进交付包。
// excludeIssues：问题号整件剔除，按路径段精确匹配（ISS-1 不误伤 ISS-10）。relFile＝相对底稿源目录的路径。
const issueHit = (id, segs) => {
  const escaped = String(id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^A-Za-z0-9])${escaped}(?![0-9])`);
  return segs.some((s) => re.test(s));
};
export function isPackagedPaper(relFile, excludeIssues = []) {
  const segs = String(relFile).split(/[\\/]/).filter(Boolean);
  const base = segs.at(-1) ?? "";
  if (base.startsWith("~$") || base.includes("备份") || /^00_读我\.[^.]+$/i.test(base)) return false;
  if (!/\.(xlsx|docx)$/i.test(base)) return false;
  return !(excludeIssues ?? []).some((id) => id && issueHit(id, segs));
}

// keep：可选收录过滤（相对 src 的路径 → 是否收录）；不收录的件不建目录（整件被剔除的问题不留空目录）。
export function copyHumanTree(src, dst, keep) {
  assertDeliveryPath(src); assertDeliveryPath(dst);
  if (!keep) return copyAll(src, dst);
  const files = humanTreeFiles(src).filter((f) => keep(relative(src, f)));
  for (const f of files) copyAll(f, join(dst, relative(src, f)));
}
function copyAll(src, dst) {
  assertDeliveryPath(src); assertDeliveryPath(dst);
  if (lstatSync(src).isDirectory()) {
    mkdirSync(dst, { recursive: true });
    for (const name of readdirSync(src)) copyHumanTree(join(src, name), join(dst, name));
  } else {
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
  }
}

// 全部已有源件先核后拷；缺件如实报缺，非法件不留下看似完整的包。
// 源目录校验在收录过滤之前：机器件/链接/空件/仅读我即使「反正不收」也照样拒绝，不能靠过滤把非法件藏过去。
export function assembleHumanDelivery({ outDir, humanFiles, excludeIssues = [] }) {
  assertDeliveryPath(outDir);
  const packaged = [], missing = [];
  for (const item of HUMAN_PACKAGE) {
    const src = humanFiles?.[item.no];
    if (!src) { missing.push(item.name); continue; }
    assertDeliveryPath(src);
    if (!existsSync(src)) { missing.push(item.name); continue; }
    const val = validateHumanTree(src, item.kind);
    if (!val.ok) throw new Error(val.errors.join("；"));
    if (item.kind === "dir" && !humanTreeFiles(src).some((f) => isPackagedPaper(relative(resolve(src), f), excludeIssues))) {
      throw new Error(`逐问题底稿目录无正式 Office 底稿可收（读我/md/临时件/备份件不进交付包）：${src}`);
    }
    const source = resolve(src), destination = resolve(outDir, item.name);
    if (source === destination || destination.startsWith(source + sep) || source.startsWith(resolve(outDir) + sep)) throw new Error("交付源与输出目录重叠，拒绝覆盖源件");
  }
  mkdirSync(outDir, { recursive: true });
  for (const item of HUMAN_PACKAGE) {
    if (missing.includes(item.name)) continue;
    const src = resolve(humanFiles[item.no]);
    copyHumanTree(src, join(outDir, item.name), item.kind === "dir" ? (rel) => isPackagedPaper(rel, excludeIssues) : undefined);
    packaged.push(item.name);
  }
  return { ok: missing.length === 0, packaged, missing };
}

export function validateHumanPackage(outDir) {
  const errors = [];
  let entries;
  try { assertDeliveryPath(outDir); entries = readdirSync(outDir); }
  catch (e) { return { ok: false, errors: [e.message] }; }
  const allowed = new Set(HUMAN_PACKAGE.map((i) => i.name));
  for (const e of entries) {
    if (!allowed.has(e)) errors.push(`交付包混入非契约件：${e}`);
    if (/\.(json|jsonl)$/i.test(e)) errors.push(`机器件进交付包：${e}`);
  }
  for (const item of HUMAN_PACKAGE) {
    if (!entries.includes(item.name)) errors.push(`缺交付件：${item.name}`);
    else errors.push(...validateHumanTree(join(outDir, item.name), item.kind).errors);
  }
  return { ok: errors.length === 0, errors };
}
