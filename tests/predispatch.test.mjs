import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { briefWeight, briefWeightViolation } from "../src/brief-weight.mjs";
import { predispatchViolation } from "../src/predispatch.mjs";
import { withContractRetry } from "../src/completion-contract.mjs";
import { makePathGuard } from "../src/guard.mjs";
import { makeRunPathPolicy } from "../src/final-path-policy.mjs";
import { ensureRulesBundle } from "../src/rules-bundle.mjs";
import { appBasePartPrompt, APP_BASE_GROUPS, publishAppBaseSources } from "../scripts/flow2-s2.mjs";
import { dispatch } from "../src/host.mjs";
import { resolveAgent } from "../scripts/flow2-s3.mjs";

test("brief sizing separates normal, heavy and blocked work", () => {
  assert.equal(briefWeight("x".repeat(100), 1000).level, "ok");
  assert.equal(briefWeight("x".repeat(700), 1000).level, "heavy");
  assert.equal(briefWeightViolation("writer", "x".repeat(1100), 1000).code, "PREDISPATCH_WEIGHT");
  assert.equal(briefWeight("x", 0).contextWindow, 128000);
});

test("direct dispatch stops an oversized request before creating a model conversation", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "predispatch-direct-"));
  await assert.rejects(dispatch({ runDir, readOnly: false }, "business-analyst", "x".repeat(2000000)), { code: "PREDISPATCH_WEIGHT" });
  const record = JSON.parse(readFileSync(join(runDir, "brief-weight.jsonl"), "utf8").trim());
  assert.equal(record.level, "over");
});

test("execution owners do not silently fall back to a different role", () => {
  assert.equal(resolveAgent("contract-analyst；verifier"), "contract-analyst");
  assert.throws(() => resolveAgent("verifier"), { code: "GATE" });
  assert.throws(() => resolveAgent("missing"), { code: "GATE" });
  assert.throws(() => resolveAgent(""), { code: "GATE" });
});

test("declared output and role tool surface are checked before accepting work", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "predispatch-"));
  let accepted = false;
  const result = await withContractRetry({
    runDir,
    baseSpec: { jobId: "test:bad", agent: "section-writer", outputClaim: "deliverables/test.md", input: "synthetic" },
    accept: () => { accepted = true; throw Error("must not accept"); },
    exec: () => { throw Error("must not dispatch"); },
  });
  assert.equal(result.kind, "predispatch");
  assert.equal(result.code, "PREDISPATCH_WRITE");
  assert.equal(accepted, false);
  const faces = new Map([["x", { tools: ["json_write"], contextWindow: 1000 }]]);
  assert.equal((await predispatchViolation({ agent: "x", input: "synthetic", outputClaim: "out.md" }, faces)).code, "PREDISPATCH_TOOLS");
  assert.equal((await predispatchViolation({ agent: "x", input: "x".repeat(1100) }, faces)).code, "PREDISPATCH_WEIGHT");
  assert.equal(await predispatchViolation({ agent: "x", input: "synthetic", outputClaim: "out.json" }, faces), null);
});

test("frozen role declarations govern preflight", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "predispatch-frozen-"));
  assert.equal(ensureRulesBundle(runDir).ok, true);
  const contract = join(runDir, "rules-bundle", "files", "agents", "section-writer.md");
  writeFileSync(contract, readFileSync(contract, "utf8").replace(/^  - read\r?\n/m, ""));
  const result = await predispatchViolation({ agent: "section-writer", input: "synthetic", requiredInputs: [{ file: "unreadable", sha256: "x" }] }, undefined, { runDir });
  assert.equal(result.code, "PREDISPATCH_INPUT");
  assert.equal((await predispatchViolation({ agent: "unknown", input: "synthetic" }, undefined, { runDir })).code, "PREDISPATCH_AGENT");
});

test("appendix source bytes are retained, bounded, verified and protected", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "predispatch-sources-"));
  const scope = makeRunPathPolicy({ projectRoot: runDir, runDir });
  const inputs = ["synthetic", "数据🧪".repeat(100)];
  const refs = publishAppBaseSources(runDir, "data", inputs, 40);
  assert.ok(refs.length > 1);
  assert.equal(refs.map((ref) => readFileSync(ref.file, "utf8")).join(""), inputs.join("\n"));
  assert.deepEqual(publishAppBaseSources(runDir, "data", inputs, 40), refs);
  const faces = new Map([["section-writer", { tools: ["read", "write"], contextWindow: 10000 }]]);
  const spec = { agent: "section-writer", input: "synthetic", requiredInputs: refs };
  assert.equal(await predispatchViolation(spec, faces, { runDir, finalPath: scope }), null);
  const before = makePathGuard("section-writer", { finalPath: scope, runDir }).hooks[0].handlers.beforeTool;
  const unauthorized = join(runDir, "private.md");
  writeFileSync(unauthorized, "synthetic");
  assert.ok((await before({ name: "read", arguments: { path: unauthorized } }, {}, {})).block);
  assert.ok((await before({ name: "write", arguments: { path: refs[0].file } }, {}, {})).block);
  writeFileSync(refs[0].file, "changed");
  assert.equal((await predispatchViolation(spec, faces, { runDir, finalPath: scope })).code, "PREDISPATCH_INPUT");
});

test("large appendix tasks carry a digest catalogue while retaining the actual source facts", () => {
  const runDir = mkdtempSync(join(tmpdir(), "predispatch-catalogue-"));
  const longFact = "synthetic fact ".repeat(20000);
  let refs;
  const prompt = appBasePartPrompt({
    group: APP_BASE_GROUPS.find((group) => group.key === "matrix7"),
    projectRoot: runDir, runDir, facts: {}, programs: [{ id: "P01", 事项名称: "synthetic", 责任角色: "business-analyst", 风险依据: longFact }],
    domainDocs: new Map([["synthetic", { domain: "synthetic", 风险研判: [{ 风险点: "synthetic", 依据: longFact }] }]]),
    domainFiles: [], analyzed: [],
    publishSources: (key, inputs) => (refs = publishAppBaseSources(runDir, key, inputs)),
  });
  assert.ok(prompt.length < longFact.length / 10);
  assert.ok(refs.length > 1);
  assert.ok(refs.map(({ file }) => readFileSync(file, "utf8")).join("").includes(longFact));
  for (const { sha256 } of refs) assert.ok(prompt.includes(sha256));
});
