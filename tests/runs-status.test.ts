/**
 * Async run status derivation regressions.
 * Covers explicit live-but-unverifiable survivor classification.
 */

import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";

const agentDir = mkdtempSync(join(tmpdir(), "pi-actors-status-agent-"));
const previousAgent = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(() => {
  if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgent;
  rmSync(agentDir, { recursive: true, force: true });
});

const { buildRunStatus } = await import("../lib/runs-status.ts");
const { writeJsonAtomic } = await import("../lib/file-state.ts");
const { readRunNaturalOutcome, readRunNaturalOutcomeSnapshot, RUN_OUTCOME_PROTOCOL } = await import("../lib/runs-outcomes.ts");
const { claimRunStateDirectory } = await import("./fixtures/run-directory.ts");
const { readProcessIdentity } = await import("../lib/runs-process.ts");
const { admitRunResultProducer, publishRunResult } = await import("../lib/runs-results.ts");
const { readJsonFileResilient } = await import("../lib/state-readers.ts");
const readJson = (path: string) => readJsonFileResilient<Record<string, unknown> | undefined>(path, undefined).value;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(agentDir, "case-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = claimRunStateDirectory(join(root, "state"), "status");
  const meta = { run: "status", run_instance_id: "generation-a", ownerId: "status-owner", state_dir: stateDir,
    pid: process.pid, process_identity: readProcessIdentity(process.pid), outcome_protocol: RUN_OUTCOME_PROTOCOL };
  writeJsonAtomic(join(stateDir, "run.json"), meta);
  const producer = admitRunResultProducer(stateDir).producer;
  const resultPath = join(stateDir, "result.json");
  const status = () => buildRunStatus(stateDir, meta, readJson);
  return { root, stateDir, meta, producer, resultPath, status };
}

test("Live runner with unavailable identity proof remains an explicit running survivor", () => {
  const status = buildRunStatus(
    "/runs/ambiguous",
    {
      createdAt: new Date(0).toISOString(),
      pid: process.pid,
      run: "ambiguous",
      state_dir: "/runs/ambiguous",
    },
    () => undefined,
  );
  assert.equal(status.status, "running");
  assert.equal(status.process_identity_status, "unsupported_proof");
});

test("Accepted natural results derive done/failed status without writes", async (t) => {
  for (const code of [0, 7]) {
    const { stateDir, meta, producer, resultPath } = await fixture(t);
    publishRunResult(stateDir, producer, { code, output: "accepted" });
    const sidecar = join(stateDir, "terminal-delivery-failure.json");
    writeJsonAtomic(sidecar, { attempts: 3, error: "retired diagnostic" });
    const files = [join(stateDir, "run.json"), resultPath, sidecar];
    const before = files.map(path => readFileSync(path));
    const observed = buildRunStatus(stateDir, meta, path => {
      assert.notEqual(path, sidecar, "The legacy sidecar is not evidence");
      return readJson(path);
    });
    assert.equal(Object.hasOwn(observed, "terminal_delivery_failure"), false);
    assert.equal(observed.status, code === 0 ? "done" : "failed");
    assert.deepEqual(observed.result, readJson(resultPath));
    assert.deepEqual(files.map(path => readFileSync(path)), before);
    for (const file of ["steps.json", "trace.jsonl", "terminal-handled.json"]) assert.equal(existsSync(join(stateDir, file)), false);
  }
});

test("Natural precedence and rendered result use the same single read across a replacement-generation file change", async (t) => {
  const { stateDir, meta, producer, resultPath } = await fixture(t);
  publishRunResult(stateDir, producer, { code: 0, output: "captured generation-a" });
  const accepted = readJson(resultPath)!;
  let reads = 0;
  const observed = buildRunStatus(stateDir, meta, (path) => {
    if (path !== resultPath) return readJson(path);
    reads++;
    if (reads !== 1) return readJson(path);
    // Inject filesystem reuse after the caller captured generation-a, not a second accepted publication.
    writeJsonAtomic(resultPath, { ...accepted, run_instance_id: "generation-b", code: 7, output: "replacement" });
    return accepted;
  });
  assert.equal(reads, 1);
  assert.equal(observed.status, "done");
  assert.deepEqual(observed.result, accepted);
  assert.equal(readJson(resultPath)?.run_instance_id, "generation-b");
});

test("Invalid, coercible, unbound and stale results cannot acquire accepted-natural priority", async (t) => {
  const { stateDir, meta, producer, resultPath, status } = await fixture(t);
  publishRunResult(stateDir, producer, { code: 0 });
  const accepted = readJson(resultPath)!;
  const mutations = [
    { code: "0" }, { code: 0.5 }, { code: null }, { code: Number.MAX_SAFE_INTEGER + 1 },
    { completedAt: "yesterday" }, { completedAt: "2026-10-22" }, { run_instance_id: "replacement" },
    { terminal_acceptance: "legacy" },
  ];
  for (const delta of mutations) {
    writeJsonAtomic(resultPath, { ...accepted, ...delta });
    assert.notEqual(readRunNaturalOutcome(stateDir, meta).state, "accepted");
    if (delta.run_instance_id) {
      const observed = status();
      assert.equal(observed.status, "running");
      assert.equal(observed.result, null);
      assert.equal(observed.result_error, "generation_mismatch");
    }
  }
  const { run_instance_id: _generation, ...unbound } = accepted;
  const { run_instance_id: _metaGeneration, ...unboundMeta } = meta;
  writeJsonAtomic(resultPath, unbound);
  assert.equal(readRunNaturalOutcome(stateDir, unboundMeta).state, "invalid");
  writeJsonAtomic(resultPath, accepted);
  const inheritedCode = Object.assign(Object.create({ code: 0 }), Object.fromEntries(Object.entries(accepted).filter(([key]) => key !== "code")));
  assert.equal(readRunNaturalOutcomeSnapshot(stateDir, meta, () => inheritedCode).outcome.state, "invalid");
});

test("Supported legacy records remain readable without becoming accepted-natural", async (t) => {
  const { stateDir, meta, resultPath } = await fixture(t);
  for (const legacy of [{ code: 0, output: "old success" }, { code: "0" }, { code: 7, output: "old failure" }]) {
    writeJsonAtomic(resultPath, legacy);
    const observed = buildRunStatus(stateDir, meta, readJson);
    assert.equal(observed.status, Number(legacy.code) === 0 ? "done" : "failed");
    assert.deepEqual(observed.result, legacy);
    assert.equal(readRunNaturalOutcome(stateDir, meta).state, "invalid");
  }
});

test("An observed foreign result cannot become terminal because a later read would see natural acceptance", async (t) => {
  const { stateDir, meta, producer, resultPath } = await fixture(t);
  publishRunResult(stateDir, producer, { code: 0 });
  const natural = readJson(resultPath)!;
  const foreign = { ...natural, run_instance_id: "replacement" };
  writeJsonAtomic(resultPath, foreign);
  let reads = 0;
  const observed = buildRunStatus(stateDir, meta, (path) => {
    if (path !== resultPath) return readJson(path);
    reads++;
    writeJsonAtomic(resultPath, natural);
    return foreign;
  });
  assert.equal(reads, 1);
  assert.equal(observed.status, "running");
  assert.equal(observed.result, null);
  assert.equal(readRunNaturalOutcome(stateDir, meta).state, "accepted");
});

test("Result-path admission rejects nonregular or denied files before invoking the shared snapshot reader", async (t) => {
  for (const kind of ["absent", "directory", "denied", ...(process.platform === "win32" ? [] : ["symlink"])]) {
    const { root, stateDir, meta, producer, resultPath } = await fixture(t);
    publishRunResult(stateDir, producer, { code: 0 });
    const accepted = readJson(resultPath)!;
    rmSync(resultPath);
    if (kind === "directory") await mkdir(resultPath);
    else if (kind === "symlink") {
      const target = join(root, "target.json");
      writeJsonAtomic(target, accepted);
      await symlink(target, resultPath);
    } else if (kind === "denied") writeJsonAtomic(resultPath, accepted);
    const lstat = fs.lstatSync;
    let reads = 0;
    if (kind === "denied") {
      fs.lstatSync = ((path: fs.PathLike, ...args: unknown[]) => {
        if (String(path) === resultPath) throw Object.assign(new Error("result presence denied"), { code: "EACCES" });
        return Reflect.apply(lstat, fs, [path, ...args]);
      }) as typeof fs.lstatSync;
      syncBuiltinESMExports();
    }
    try {
      const readSnapshot = () => { reads++; return accepted; };
      const snapshot = readRunNaturalOutcomeSnapshot(stateDir, meta, readSnapshot);
      assert.equal(Object.isFrozen(snapshot), true);
      assert.equal(snapshot.result, undefined);
      assert.equal(snapshot.outcome.state, kind === "absent" ? "absent" : "invalid");
      const observed = buildRunStatus(stateDir, meta, (path) => path === resultPath ? readSnapshot() : readJson(path));
      assert.equal(observed.status, "running");
      assert.equal(observed.result, null);
      assert.equal(reads, 0);
    } finally { fs.lstatSync = lstat; syncBuiltinESMExports(); }
  }
});
