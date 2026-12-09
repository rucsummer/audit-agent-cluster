// C01/V3：出厂件快照与上游输入绑定（审计 agent 集群方案 §3.4/§3.5/§5）
// 绑定语义：人审批准的对象 = 出厂件字节（artifacts）+ 上游输入集合（inputSetHash）+ 源稿版本（sourceRevision），
// 三者任一变化，旧批准即失效——assertSnapshotCurrent 复核文件与上游两侧，fail-closed。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { captureArtifactSnapshot, assertSnapshotCurrent, canonicalJSON } from "../src/artifact-snapshot.mjs";

const PARENT = path.resolve("tests/_artifacts/synthetic/c01");
async function mkroot(t, prefix = "snapshot-") {
  await mkdir(PARENT, { recursive: true });
  const root = await mkdtemp(path.join(PARENT, path.sep === "\\" ? prefix : prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("复核后的文件改变即失效（方案骨架用例）", async (t) => {
  const root = await mkroot(t);
  await writeFile(path.join(root, "a.txt"), "100.00");
  const snapshot = await captureArtifactSnapshot({ projectRoot: root, files: ["a.txt"], sourceRevision: "s1" });
  await writeFile(path.join(root, "a.txt"), "80.00");
  await assert.rejects(() => assertSnapshotCurrent({ projectRoot: root, snapshot }), /ARTIFACT_CHANGED/);
});

test("快照结构：artifacts 按规范路径排序，snapshotHash 覆盖文件+源稿版本+输入摘要", async (t) => {
  const root = await mkroot(t);
  await writeFile(path.join(root, "b.txt"), "乙");
  await writeFile(path.join(root, "a.txt"), "甲");
  const s1 = await captureArtifactSnapshot({ projectRoot: root, files: ["b.txt", "a.txt"], sourceRevision: "s1", inputBindings: { programs: ["P02", "P01"] } });
  assert.deepEqual(s1.artifacts.map((a) => a.file), ["a.txt", "b.txt"], "排序稳定与传入顺序无关");
  assert.equal(typeof s1.inputSetHash, "string");
  assert.equal(typeof s1.snapshotHash, "string");
  const s2 = await captureArtifactSnapshot({ projectRoot: root, files: ["a.txt", "b.txt"], sourceRevision: "s1", inputBindings: { list: ["P02", "P01"] } });
  assert.notEqual(s2.snapshotHash, s1.snapshotHash, "输入集合不同则快照不同");
  const s3 = await captureArtifactSnapshot({ projectRoot: root, files: ["a.txt", "b.txt"], sourceRevision: "s1", inputBindings: { list: ["P02", "P01"] } });
  assert.equal(s3.snapshotHash, s2.snapshotHash, "同文件同输入同版本 → 同快照（可跨重跑复核）");
  const s4 = await captureArtifactSnapshot({ projectRoot: root, files: ["a.txt", "b.txt"], sourceRevision: "s2", inputBindings: { list: ["P02", "P01"] } });
  assert.notEqual(s4.snapshotHash, s2.snapshotHash, "源稿版本进快照");
});

test("路径纪律：项目外路径、.. 逃逸拒收；等值写法归一后按重复拒收", async (t) => {
  const root = await mkroot(t);
  await writeFile(path.join(root, "a.txt"), "甲");
  await assert.rejects(() => captureArtifactSnapshot({ projectRoot: root, files: ["..", "outside.txt"], sourceRevision: "s" }), /ARTIFACT_PATH/);
  await assert.rejects(() => captureArtifactSnapshot({ projectRoot: root, files: [path.join(root, "a.txt"), "." + path.sep + "a.txt"], sourceRevision: "s" }), /ARTIFACT_FILE_DUPLICATE/);
  // 项目内绝对路径归一为相对规范路径（跨平台同快照）
  const snap = await captureArtifactSnapshot({ projectRoot: root, files: [path.join(root, "a.txt")], sourceRevision: "s" });
  assert.deepEqual(snap.artifacts.map((a) => a.file), ["a.txt"]);
});

test("0 文件、重复文件、空文件、缺件一律拒收（fail-closed）", async (t) => {
  const root = await mkroot(t);
  await writeFile(path.join(root, "a.txt"), "甲");
  await writeFile(path.join(root, "empty.txt"), "");
  await assert.rejects(() => captureArtifactSnapshot({ projectRoot: root, files: [], sourceRevision: "s" }), /ARTIFACT_FILES_EMPTY/);
  await assert.rejects(() => captureArtifactSnapshot({ projectRoot: root, files: ["a.txt", "a.txt"], sourceRevision: "s" }), /ARTIFACT_FILE_DUPLICATE/);
  await assert.rejects(() => captureArtifactSnapshot({ projectRoot: root, files: ["empty.txt"], sourceRevision: "s" }), /ARTIFACT_EMPTY_FILE/);
  await assert.rejects(() => captureArtifactSnapshot({ projectRoot: root, files: ["缺.txt"], sourceRevision: "s" }), /ARTIFACT_MISSING/);
});

test("文件未变而上游变也失效；快照带上游摘要时复核缺当前集合属 fail-closed", async (t) => {
  const root = await mkroot(t);
  await writeFile(path.join(root, "a.txt"), "100.00");
  const snapshot = await captureArtifactSnapshot({ projectRoot: root, files: ["a.txt"], sourceRevision: "s1", inputBindings: { programs: ["P01"] } });
  // 文件原样、上游集合变了 → ARTIFACT_INPUT_CHANGED
  await assert.rejects(() => assertSnapshotCurrent({ projectRoot: root, snapshot, currentInputBindings: { programs: ["P01", "P02"] } }), /ARTIFACT_INPUT_CHANGED/);
  // 快照带上游摘要而批准侧不复核当前集合 → 不允许通过
  await assert.rejects(() => assertSnapshotCurrent({ projectRoot: root, snapshot }), /ARTIFACT_INPUT_CHANGED/);
  // 两侧一致 → 通过
  assert.equal(await assertSnapshotCurrent({ projectRoot: root, snapshot, currentInputBindings: { programs: ["P01"] } }), true);
});

test("文件字节数不变但内容变也算变更（sha 而非体积）", async (t) => {
  const root = await mkroot(t);
  await writeFile(path.join(root, "a.txt"), "100.00");
  const snapshot = await captureArtifactSnapshot({ projectRoot: root, files: ["a.txt"], sourceRevision: "s1" });
  await writeFile(path.join(root, "a.txt"), "800.00"); // 同 6 字节
  await assert.rejects(() => assertSnapshotCurrent({ projectRoot: root, snapshot }), /ARTIFACT_CHANGED/);
});

test("快照后文件被删除即失效", async (t) => {
  const root = await mkroot(t);
  await writeFile(path.join(root, "a.txt"), "100.00");
  const snapshot = await captureArtifactSnapshot({ projectRoot: root, files: ["a.txt"], sourceRevision: "s1" });
  await rm(path.join(root, "a.txt"));
  await assert.rejects(() => assertSnapshotCurrent({ projectRoot: root, snapshot }), /ARTIFACT_CHANGED/);
});

test("canonicalJSON：对象键递归排序稳定，数组保序（调用方负责先排序）", async () => {
  assert.equal(canonicalJSON({ b: 1, a: { d: 2, c: 3 } }), canonicalJSON({ a: { c: 3, d: 2 }, b: 1 }));
  assert.notEqual(canonicalJSON(["P01", "P02"]), canonicalJSON(["P02", "P01"]));
  assert.equal(canonicalJSON(null), "null");
});
