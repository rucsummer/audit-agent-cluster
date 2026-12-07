// vendor 补丁重施加器：npm install 会覆盖 node_modules，本脚本把两个 pi 库栈底座补丁重新打回 dist。
// 原始文件逐字节备份在 patches/*.orig-1.3.0；1.2.0 时代的补丁备份（patches/*.orig-1.2.0）仅供历史对照，不再自动施加。
// 用法：node scripts/apply-vendor-patches.mjs（package.json postinstall 已挂；手动重跑幂等）。
// 纪律：补丁清单见 patches/README.md；每个补丁只施加在与备份原版逐字节一致的文件上——
// 与原版不一致即拒绝施加（官方升级后须人工核补丁区再重打，防静默漂移）。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const repo = new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]):\//, "$1:/");
const NM = join(repo, "node_modules");

// ── 补丁 #1：chord delta PathError/UnsafePathError 容忍（pi.live 懒物化坏链，pilot-run-r3/r5 两次实案）──
const CHORD_TARGET = join(NM, "@earendil-works/chord/dist/delta/index.js");
const CHORD_ORIG = join(repo, "patches/chord-delta-index.js.orig-1.3.0");
const CHORD_MARKER = "__CHORD_SKIPPED_UNRESOLVABLE_OPS";

// ── 补丁 #2：SqliteStorage 重放型重复 entry 写幂等跳过（generation task 重跑相位重复写，pilot-run-r6d 实案）──
const STORAGE_TARGET = join(NM, "@earendil-works/pi-durable/dist/storage/sqlite/storage.js");
const STORAGE_ORIG = join(repo, "patches/pidurable-sqlite-storage.js.orig-1.3.0");
const STORAGE_MARKER = "__PIDURABLE_REPLAY_DEDUPED";

function applyChordPatch(src) {
  const headOld = `export function apply(target, ops) {
    return applyOps(target, ops);
}
function applyOps(target, ops) {
    let root = target;
    for (const op of ops) {
        assertValidOp(op);`;
  const headNew = `export function apply(target, ops) {
    return applyOps(target, ops);
}
// vendor 缓解补丁（audit-agent-cluster，pilot-run-r5 二次实案；chord 1.3.0 基线——
// 补丁区自 1.2.0 起逐字节未变，原样重打）：
// pi 库栈在并发 dispatch + 流式生成负载下会对 pi.live 物化出引用不存在路径
// （如 ["generation","message","content",2]）的 delta 链（写端 planner 产出不自洽 ops，
// 上游暂无修复）——原实现直接 throw PathError → 整个 Session failed（两次实案全链报废）。
// 缓解：对单个 op 的 PathError/UnsafePathError 跳过并计数上报（pi.live 是可再生遥测，
// 跳过一个过期 op 的代价远小于 Session 全损；其余异常照旧抛）。计数挂 globalThis 供宿主探针读取。
// 原始文件备份于仓库 patches/chord-delta-index.js.orig-1.3.0；重施加用 scripts/apply-vendor-patches.mjs。
function applyOps(target, ops) {
    let root = target;
    let skipped = 0;
    for (const op of ops) {
        try {
            root = applyOne(root, op);
        }
        catch (error) {
            if (!(error instanceof PathError) && !(error instanceof UnsafePathError))
                throw error;
            skipped++;
            const g = globalThis;
            g.__CHORD_SKIPPED_UNRESOLVABLE_OPS = (g.__CHORD_SKIPPED_UNRESOLVABLE_OPS ?? 0) + 1;
            if ((g.__CHORD_SKIPPED_UNRESOLVABLE_OPS ?? 0) <= 5 || (g.__CHORD_SKIPPED_UNRESOLVABLE_OPS ?? 0) % 100 === 0) {
                console.error(\`[chord vendor patch] 跳过 unresolvable op（累计 \${g.__CHORD_SKIPPED_UNRESOLVABLE_OPS}）: \${JSON.stringify(op?.[1] ?? op)?.slice(0, 120)}\`);
            }
        }
    }
    return root;
}
function applyOne(root, op) {
    const ops = [op];
    for (const op of ops) {
        assertValidOp(op);`;
  if (!src.includes(headOld)) throw new Error("chord head anchor 不匹配——chord 1.3.0 源已变？");
  return src.replace(headOld, headNew);
}

function applyStoragePatch(src) {
  const oldBlock = `            if (table === "conversation" || table === "entry" || table === "document") {
                if (existing !== undefined)
                    throw new Error(\`ID \${id} already belongs to \${existing}\`);
                if (earlier !== undefined)
                    throw new Error(\`ID \${id} is written more than once\`);
            }`;
  const newBlock = `            if (table === "conversation" || table === "entry" || table === "document") {
                if (existing !== undefined) {
                    // vendor 补丁 #2（audit-agent-cluster，pilot-run-r6d 实案；pi-durable 1.3.0 基线——
                    // checkGlobalIds 逻辑未变，仅表名模板化 schema.tables.*，同步适配）。
                    // 病灶：pi.generation task 重跑其 run 相位时会重复发出已落库的 entry 写（实案 task 418 仍
                    // running 而其答案 entry 329 早已 commit——重跑即重复写同 id entry）——原实现直接 throw，
                    // 按库 breaking 语义整个 Session failed（第三次全链报废）。上游无已知修复。
                    // 容忍口径：entry 且同 id 同内容 = 确定性重放，从批次剔除该写（applyTableWrite 同一数组，
                    // 幂等）；同 id 不同内容照旧 throw（真冲突不吞）；conversation/document 不适用（无实案，
                    // 保持原 fail-closed）。原始文件备份于 patches/pidurable-sqlite-storage.js.orig-1.3.0。
                    if (table === "entry" && existing === "entry") {
                        const row = await executor.get(\`SELECT record FROM \${this.schema.tables.entries} WHERE id = ?\`, id);
                        if (row !== undefined && JSON.stringify(parseJson(row.record)) === JSON.stringify(write.value)) {
                            const dup = writes.indexOf(write);
                            if (dup >= 0)
                                writes.splice(dup, 1);
                            globalThis.__PIDURABLE_REPLAY_DEDUPED = (globalThis.__PIDURABLE_REPLAY_DEDUPED ?? 0) + 1;
                            if ((globalThis.__PIDURABLE_REPLAY_DEDUPED ?? 0) <= 5 || (globalThis.__PIDURABLE_REPLAY_DEDUPED ?? 0) % 50 === 0)
                                console.error(\`[pi-durable vendor patch #2] 重放型重复 entry 写幂等跳过（累计 \${globalThis.__PIDURABLE_REPLAY_DEDUPED}）: id=\${id}\`);
                            continue;
                        }
                    }
                    throw new Error(\`ID \${id} already belongs to \${existing}\`);
                }
                if (earlier !== undefined)
                    throw new Error(\`ID \${id} is written more than once\`);
            }`;
  if (!src.includes(oldBlock)) throw new Error("storage anchor 不匹配——pi-durable 1.3.0 源已变？");
  return src.replace(oldBlock, newBlock);
}

const PATCHES = [
  { name: "chord delta PathError 容忍", target: CHORD_TARGET, orig: CHORD_ORIG, marker: CHORD_MARKER, apply: applyChordPatch },
  { name: "pi-durable storage 重放幂等", target: STORAGE_TARGET, orig: STORAGE_ORIG, marker: STORAGE_MARKER, apply: applyStoragePatch },
];

let failed = 0;
for (const p of PATCHES) {
  const currentRaw = readFileSync(p.target, "utf-8");
  if (currentRaw.includes(p.marker)) {
    console.log(`[vendor-patch] ${p.name}：已在，跳过（幂等）`);
    continue;
  }
  // C00-OI-3：autocrlf=true 的 Windows 检出会把 patches/*.orig 备份转成 CRLF，而 npm 包解出的
  // node_modules 恒为 LF——逐字节比对会把行尾差异误判成「源已变」拒打（新克隆必踩实案）。
  // 行尾归一为 LF 再比对：防静默漂移的本意是内容比对，行尾不是内容。
  const normLF = (s) => s.replace(/\r\n/g, "\n");
  const orig = normLF(readFileSync(p.orig, "utf-8"));
  const current = normLF(currentRaw);
  if (current !== orig) {
    console.error(`[vendor-patch] ${p.name}：目标文件与备份的 1.3.0 原版不一致（行尾归一后仍不符）——可能官方已升级，拒绝自动施加（人工核后重打）。`);
    failed = 1;
    continue;
  }
  writeFileSync(p.target, p.apply(orig), "utf-8");
  console.log(`[vendor-patch] ${p.name}：已施加`);
}
process.exit(failed);
