// 交付 redesign 共享夹具（2026-12-03）：假 dispatch 处理 S4 并归段两类派发——
//   flow2-s4:findings:<fp>（project-scribe 并归）→ 每 ISS 一个子发现的结构回执；
//   flow2-s4:fdwp:g<i>:<fp>（working-paper-writer FD 问题底稿）→ 真实 xlsx（首表含并归溯源行）＋回执。
// 用法：在假 dispatch 的未知派发抛错前调用 findingsAnswer({requestId, prompt, root})，非 null 即按本夹具回执。
import { mkdirSync } from "node:fs";
import { PY } from "../src/py-cmd.mjs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const ISS = /ISS-[A-Za-z0-9-]+/g;

/** 返回 answer 对象（调用方自行 JSON.stringify 进各自回执形态）；非并归段派发返回 null。 */
export function findingsAnswer({ requestId, prompt, root }) {
  const rid = String(requestId ?? "");
  const text = String(prompt ?? "");
  if (rid.startsWith("flow2-s4:findings:")) {
    const ids = [...text.matchAll(/^- (ISS-[A-Za-z0-9-]+)（核查单/gm)].map((m) => m[1]);
    if (!ids.length) throw new Error(`findings 夹具：并归提示词解析不出问题号`);
    // 叙述照片段事实白描回声（e2e 数字闸锚点落在事实上）；解析不到事实行时回落通用白描
    const factsOf = {};
    let cur = null;
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^- (ISS-[A-Za-z0-9-]+)（核查单/);
      if (m) { cur = m[1]; continue; }
      if (cur && line.startsWith("  事实：")) { factsOf[cur] = line.slice("  事实：".length); cur = null; }
    }
    return {
      segment: "flow2-s4-findings", done: true,
      groups: [{ aspect: "自测管理方面", findings: ids.map((id) => ({ title: `${id} 自测事项`, narrative: factsOf[id] && factsOf[id].length >= 30 ? factsOf[id] : `${id} 自测事实白描：账面记录与合同约定存在差异，差异值与负面影响见问题底稿证据汇总。`, sourceIssues: [id] })) }],
    };
  }
  if (rid.startsWith("flow2-s4:fdwp:")) {
    const fds = [...text.matchAll(/^- (FD-\d+)：(.*)$/gm)].map((m) => ({ fdId: m[1], ids: [...new Set(m[2].match(ISS) ?? [])] }));
    if (!fds.length) throw new Error(`findings 夹具：FD 编制提示词解析不出发现号`);
    const dir = join(root, "analysis", "问题底稿");
    mkdirSync(dir, { recursive: true });
    const files = fds.map((f) => ({ path: join(dir, `问题底稿_${f.fdId}_自测事项.xlsx`), trace: `本发现由核查底稿 ${f.ids.join("、")} 并归而来` }));
    const py = "import sys,json,openpyxl\nfor f in json.loads(sys.argv[1]):\n wb=openpyxl.Workbook();ws=wb.active;ws.title='发现概述';ws.append(['并归溯源']);ws.append([f['trace']]);wb.save(f['path'])";
    const r = spawnSync(PY.cmd, [...PY.args, "-c", py, JSON.stringify(files)], { encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`findings 夹具：FD xlsx 写入失败：${r.stderr}`);
    return { done: true, fdPapers: fds.map((f) => ({ fdId: f.fdId, file: `analysis/问题底稿/问题底稿_${f.fdId}_自测事项.xlsx` })) };
  }
  return null;
}