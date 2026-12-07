// Only temporary fixtures and real child processes; no audit project paths.
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { acquireProjectRunLock } from "../src/run-lock.mjs";

if (process.argv[2] === "--claim-worker") {
  let handle;
  process.on("message", (message) => {
    if (message.type === "go") {
      // A common start instant makes the contenders actually overlap, not run sequentially.
      while (Date.now() < message.at) { /* bounded start barrier */ }
      try {
        handle = acquireProjectRunLock(process.argv[3], { script: "claim-worker", runDir: "runs/temp" });
        process.send({ type: "result", acquired: true, pid: process.pid });
      } catch (error) {
        process.send({ type: "result", acquired: false, pid: process.pid, error: error.message });
      }
    } else if (message.type === "release") {
      handle?.release();
      process.exit(0);
    }
  });
  process.send({ type: "ready" });
} else {
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"], { timeout: 10000 });
  assert.equal(dead.status, 0);
  const deadPid = dead.pid;
  assert.throws(() => process.kill(deadPid, 0), { code: "ESRCH" });

  function fixture(t) {
    const root = mkdtempSync(join(tmpdir(), "project-run-lock-"));
    const lockPath = join(root, ".flow2-run.lock");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    return {
      root, lockPath,
      write: (owner) => writeFileSync(lockPath, JSON.stringify(owner), "utf-8"),
      read: () => JSON.parse(readFileSync(lockPath, "utf-8")),
      acquire: () => acquireProjectRunLock(root, { script: "test", runDir: "runs/temp" }),
    };
  }

  const owner = (pid, extra = {}) => ({
    hostname: hostname(), pid, token: randomUUID(), script: "foreign",
    runDir: "runs/foreign", startedAt: "2000-01-01T00:00:00Z", ...extra,
  });

  function messageFrom(child, type) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`worker ${child.pid} timed out awaiting ${type}`)), 15000);
      const onMessage = (message) => { if (message.type === type) finish(null, message); };
      const onExit = (code, signal) => finish(new Error(`worker exited before ${type}: ${code}/${signal}`));
      const onError = (error) => finish(error);
      function finish(error, value) {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        child.off("error", onError);
        if (error) reject(error); else resolve(value);
      }
      child.on("message", onMessage);
      child.once("exit", onExit);
      child.once("error", onError);
    });
  }

  async function concurrentClaims(f) {
    const children = Array.from({ length: 8 }, () => fork(fileURLToPath(import.meta.url),
      ["--claim-worker", f.root], { stdio: ["ignore", "ignore", "pipe", "ipc"] }));
    const exits = children.map((child) => new Promise((resolve) => child.once("exit", resolve)));
    try {
      await Promise.all(children.map((child) => messageFrom(child, "ready")));
      const pending = children.map((child) => messageFrom(child, "result"));
      const at = Date.now() + 150;
      for (const child of children) child.send({ type: "go", at });
      const results = await Promise.all(pending);
      const winners = results.filter((result) => result.acquired);
      assert.equal(winners.length, 1, `exactly one live writer required: ${JSON.stringify(results)}`);
      assert.equal(f.read().pid, winners[0].pid, "on-disk owner must be the sole successful process");
      assert.match(f.read().token, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
      const before = readFileSync(f.lockPath, "utf-8");
      assert.throws(f.acquire, /runner|run-lock|互斥/);
      assert.equal(readFileSync(f.lockPath, "utf-8"), before, "a later claimant cannot replace the live winner");
      for (const child of children) child.send({ type: "release" });
      await Promise.all(exits);
      assert.equal(existsSync(f.lockPath), false, "the winner's release cleans up");
      assert.deepEqual(readdirSync(f.root), [], "no mutex or PID temp files leak");
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
      await Promise.all(exits);
    }
  }

  test("simultaneous fresh claims have exactly one successful live process", async (t) => {
    for (let trial = 0; trial < 4; trial++) await concurrentClaims(fixture(t));
  });

  test("simultaneous dead-lock takeovers have exactly one successful live process", async (t) => {
    for (let trial = 0; trial < 4; trial++) {
      const f = fixture(t);
      f.write(owner(deadPid));
      await concurrentClaims(f);
    }
  });

  test("same-process chain reentry preserves the holder token and bounds exit hooks", (t) => {
    const f = fixture(t);
    const beforeHooks = process.listenerCount("exit");
    const first = f.acquire();
    t.after(first.release);
    const token = f.read().token;
    assert.match(token, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
    for (let i = 0; i < 30; i++) {
      const next = acquireProjectRunLock(f.root, { script: `s${i}`, runDir: "runs/temp" });
      t.after(next.release);
      assert.equal(f.read().token, token);
    }
    assert.equal(process.listenerCount("exit"), beforeHooks + 1);
    first.release();
    assert.equal(existsSync(f.lockPath), false);
    assert.equal(process.listenerCount("exit"), beforeHooks, "manual release removes its exit listener");
    first.release();
    const second = f.acquire();
    t.after(second.release);
    assert.notEqual(f.read().token, token, "each new ownership epoch gets a fresh token");
    first.release();
    assert.equal(existsSync(f.lockPath), true, "an old handle cannot release a later epoch");
    second.release();
    assert.equal(process.listenerCount("exit"), beforeHooks);
  });

  test("reentry does not accumulate exit listeners and manual release removes them", (t) => {
    const f = fixture(t);
    const beforeHooks = process.listenerCount("exit");
    const first = f.acquire();
    t.after(first.release);
    for (let i = 0; i < 30; i++) {
      const handle = f.acquire();
      t.after(handle.release);
    }
    assert.equal(process.listenerCount("exit"), beforeHooks + 1);
    first.release();
    assert.equal(process.listenerCount("exit"), beforeHooks);
  });

  test("a reused current PID with a foreign UUID is not local reentry", (t) => {
    const f = fixture(t);
    f.write(owner(process.pid));
    const before = readFileSync(f.lockPath, "utf-8");
    assert.throws(f.acquire, /runner|run-lock|互斥/);
    assert.equal(readFileSync(f.lockPath, "utf-8"), before);
    assert.deepEqual(readdirSync(f.root), [".flow2-run.lock"]);
  });

  test("release preserves a same-PID replacement with a foreign token", (t) => {
    const f = fixture(t);
    const beforeHooks = process.listenerCount("exit");
    const handle = f.acquire();
    t.after(handle.release);
    f.write(owner(process.pid));
    const replacement = readFileSync(f.lockPath, "utf-8");
    handle.release();
    assert.equal(readFileSync(f.lockPath, "utf-8"), replacement);
    assert.equal(process.listenerCount("exit"), beforeHooks);
    assert.throws(f.acquire, /runner|run-lock|互斥/);
  });

  test("release preserves a different-PID replacement", (t) => {
    const f = fixture(t);
    const handle = f.acquire();
    t.after(handle.release);
    f.write(owner(process.ppid));
    const replacement = readFileSync(f.lockPath, "utf-8");
    handle.release();
    assert.equal(readFileSync(f.lockPath, "utf-8"), replacement);
  });

  for (const code of ["EPERM", "EACCES", "EUNKNOWN", undefined]) {
    test(`kill probe error ${code ?? "without code"} refuses takeover`, (t) => {
      const f = fixture(t);
      f.write(owner(deadPid));
      const before = readFileSync(f.lockPath, "utf-8");
      t.mock.method(process, "kill", () => { throw Object.assign(new Error("probe unavailable"), { code }); });
      assert.throws(f.acquire, /runner|run-lock|互斥/);
      assert.equal(readFileSync(f.lockPath, "utf-8"), before);
      assert.deepEqual(readdirSync(f.root), [".flow2-run.lock"]);
    });
  }

  test("an expired live foreign owner is occupied regardless of TTL", (t) => {
    const f = fixture(t);
    f.write(owner(process.ppid, { expiresAt: "2000-01-01T00:00:00Z" }));
    const before = readFileSync(f.lockPath, "utf-8");
    assert.throws(f.acquire, /runner|run-lock|互斥/);
    assert.equal(readFileSync(f.lockPath, "utf-8"), before);
  });

  test("a known foreign hostname refuses even when its PID is locally dead", (t) => {
    const f = fixture(t);
    f.write(owner(deadPid, { hostname: `${hostname()}-foreign` }));
    const before = readFileSync(f.lockPath, "utf-8");
    assert.throws(f.acquire, /runner|run-lock|互斥/);
    assert.equal(readFileSync(f.lockPath, "utf-8"), before);
    assert.deepEqual(readdirSync(f.root), [".flow2-run.lock"]);
  });

  for (const pid of [undefined, null, "123", 0, -1, 1.5]) {
    test(`unknown or invalid PID ${String(pid)} refuses without changing the file`, (t) => {
      const f = fixture(t);
      f.write(owner(pid));
      const before = readFileSync(f.lockPath, "utf-8");
      assert.throws(f.acquire, /runner|run-lock|互斥/);
      assert.equal(readFileSync(f.lockPath, "utf-8"), before);
      assert.deepEqual(readdirSync(f.root), [".flow2-run.lock"]);
    });
  }

  for (const text of ["not-json{{", "", "null", "[]", "{}"]) {
    test(`malformed or unknown lock ${JSON.stringify(text)} is refused read-only`, (t) => {
      const f = fixture(t);
      writeFileSync(f.lockPath, text);
      assert.throws(f.acquire, /runner|run-lock|互斥/);
      assert.equal(readFileSync(f.lockPath, "utf-8"), text);
      assert.deepEqual(readdirSync(f.root), [".flow2-run.lock"]);
    });
  }

  test("a real dead legacy PID can be taken over without hostname or token", (t) => {
    const f = fixture(t);
    f.write({ pid: deadPid, script: "legacy", runDir: "runs/dead", startedAt: "2000-01-01T00:00:00Z" });
    const handle = f.acquire();
    t.after(handle.release);
    assert.equal(f.read().pid, process.pid);
    assert.match(f.read().token, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
    handle.release();
    assert.deepEqual(readdirSync(f.root), []);
  });

  test("takeover rechecks the exact old token after the death probe", (t) => {
    const f = fixture(t);
    f.write(owner(deadPid));
    const replacement = JSON.stringify(owner(process.pid));
    t.mock.method(process, "kill", (pid, signal) => {
      assert.equal(pid, deadPid);
      assert.equal(signal, 0);
      writeFileSync(f.lockPath, replacement);
      throw Object.assign(new Error("dead old process"), { code: "ESRCH" });
    });
    assert.throws(f.acquire, /runner|run-lock|互斥/);
    assert.equal(readFileSync(f.lockPath, "utf-8"), replacement);
  });

  test("takeover rechecks replacement during its final serialized death probe", (t) => {
    const f = fixture(t);
    f.write(owner(deadPid));
    const replacement = JSON.stringify(owner(process.pid));
    let probes = 0;
    t.mock.method(process, "kill", (pid, signal) => {
      assert.equal(pid, deadPid);
      assert.equal(signal, 0);
      if (++probes === 2) writeFileSync(f.lockPath, replacement);
      throw Object.assign(new Error("dead old process"), { code: "ESRCH" });
    });
    assert.throws(f.acquire, /runner|run-lock|互斥/);
    assert.equal(readFileSync(f.lockPath, "utf-8"), replacement);
  });

  test("an abandoned takeover mutex is never stolen by age or a dead PID", (t) => {
    const f = fixture(t);
    f.write(owner(deadPid));
    const mutexPath = `${f.lockPath}.takeover`;
    const mutex = JSON.stringify(owner(deadPid, { expiresAt: "2000-01-01T00:00:00Z" }));
    writeFileSync(mutexPath, mutex);
    const before = readFileSync(f.lockPath, "utf-8");
    assert.throws(f.acquire, /runner|run-lock|互斥/);
    assert.equal(readFileSync(f.lockPath, "utf-8"), before);
    assert.equal(readFileSync(mutexPath, "utf-8"), mutex);
  });

  test("a foreign live or malformed takeover mutex also blocks a fresh claim", (t) => {
    const f = fixture(t);
    const mutexPath = `${f.lockPath}.takeover`;
    for (const text of [JSON.stringify(owner(process.ppid)), "unknown-mutex-owner"]) {
      writeFileSync(mutexPath, text);
      assert.throws(f.acquire, /runner|run-lock|互斥/);
      assert.equal(existsSync(f.lockPath), false);
      assert.equal(readFileSync(mutexPath, "utf-8"), text);
    }
  });
}
