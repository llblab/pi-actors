/**
 * Installed package script regression tests.
 * Covers Node native type-stripping restrictions for scripts running under node_modules.
 */

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { access, chmod, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, basename } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseDocument } from "yaml";

import { deliverRunControl } from "../lib/runs-control-delivery.ts";
import { directRunSessionPaths, getExtensionTmpDir } from "../lib/paths.ts";
import { bindFixtureBirth, captureFixtureBirths, joinFixtureRunners, observeFixtureBirth, requireFreshFixtureAbsence, throwFixtureErrors, type FixtureBirth } from "./fixtures/runner-completion.ts";

const execFileAsync = promisify(execFile);

test("SDK fixture captures the returned launch once and preserves primary or publication rejection", async () => {
  const driver = await readFile(join(process.cwd(), "tests/fixtures/completion-boundary-sdk.mjs"), "utf8");
  // Run the actual capture boundary with a controlled definition; no real launch.
  const source = driver.slice(driver.indexOf("const workReadinessFrames ="), driver.indexOf("function workFileMissing")) +
    '\nconst ownerId = "owner";\n' + driver.slice(driver.indexOf('            assert.equal(launching, false,'), driver.indexOf('            assert.ok(Number.isSafeInteger(run.pid)'));
  for (const rejection of [undefined, null, false, 0, "", new AggregateError([false], "exact")]) {
    let calls = 0, getter = 0, persists = 0; const args = [{}, {}], captured: any[] = [];
    const definition = { get execute() { getter++; return function (this: any, ...actual: any[]) {
      assert.equal(this, definition); assert.deepEqual(actual, args); calls++; throw rejection;
    }; } };
    const context = { assert, launching: false, persistCapture: () => { persists++; }, args, definition, captured };
    await assert.rejects(runInNewContext(`(async () => { ${source} })`, context)(), value => value === rejection);
    assert.deepEqual([calls, getter, persists, context.launching, captured.length], [1, 1, 1, true, 0]);
  }
  for (const fault of [undefined, null, false, 0, ""]) {
    const context = { assert, launching: false, persistCapture: async () => { throw fault; },
      definition: { execute: () => assert.fail("Persistence failed before public work") } };
    await assert.rejects(runInNewContext(`(async () => { ${source} })`, context)(), value => value === fault);
    assert.equal(context.launching, true);
  }
  const directory = join(tmpdir(), "sdk-launch-capture"), reply = { details: {
    pid: 123, state_dir: directory, run: "fixture", run_instance_id: "generation",
  } };
  for (const persistFails of [false, true]) {
    const order: string[] = [], captured: any[] = [];
    const context: any = { assert, launching: false, mode: "tools", spawnCalls: 0, requests: [1], args: [], captured,
      persistCapture: () => {
        order.push(context.launching ? "before" : "capture");
        if (!context.launching) {
          assert.equal(context.currentRun, captured[0]);
          if (persistFails) throw false;
        }
      },
      definition: { execute: () => { order.push("execute"); return reply; } },
    };
    const execute = runInNewContext(`(async () => { ${source} return reply; })`, context);
    if (persistFails) await assert.rejects(execute(), value => value === false); else assert.equal(await execute(), reply);
    assert.deepEqual(order, ["before", "execute", "capture"]);
    assert.equal(context.launching, false);
    assert.deepEqual({ ...captured[0] }, { ...reply.details, settled: false, mode: "tools", request: 1, index: 0 });
  }
});

test("Settlement failure evidence keeps the actual policy observations and bounded generation diagnostics", async () => {
  const settlementModule = "./fixtures/sdk-runner-settlement.mjs";
  const { settleCapturedRunner, readSettlementFailureWitness } = await import(settlementModule);
  const calls: string[] = []; let clock = 0, original: unknown;
  try { await settleCapturedRunner({ pid: 123 }, () => assert.fail("No fabricated absence"), {
    now: () => { calls.push("now"); return clock; }, probe: () => { calls.push("probe"); },
    sleep: async () => { calls.push("sleep"); clock = 8001; },
  }); } catch (error) { original = error; }
  assert.deepEqual(calls, ["now", "now", "probe", "sleep", "now", "probe"]);
  const witness = readSettlementFailureWitness(original);
  assert.equal(witness.started_ms, 0); assert.equal(witness.deadline_ms, 5000);
  assert.equal(witness.last_policy_observation_ms, 8001); assert.equal(witness.largest_policy_gap_ms, 8001);
  assert.equal(witness.probe_count, 2); assert.equal(witness.last_probe, "present"); assert.equal(witness.exit, "unproven");
  assert.equal(witness.original_runner_identity, "not_observed"); assert.ok(Object.isFrozen(witness));
  for (const value of [undefined, null, false, 0, "", { get fixture_settlement() { throw Error("Getter must not run"); } }])
    assert.equal(readSettlementFailureWitness(value), undefined);
  const source = await readFile(join(process.cwd(), "tests/fixtures/completion-boundary-sdk.mjs"), "utf8");
  const functions = source.slice(source.indexOf("async function settle(run)"), source.indexOf("async function readRetainedText"));
  const fs = await import("node:fs/promises"), { constants } = await import("node:fs");
  const { observeFailureOutcome } = runInNewContext(functions + "\n({ observeFailureOutcome })", { ...fs, constants, Buffer, TextDecoder, join });
  const root = await mkdtemp(join(tmpdir(), "settlement-outcome-"));
  try {
    const run = { run: "fixture", run_instance_id: "generation", pid: 123, state_dir: root };
    const metadata = { ...run, command: "SECRET_COMMAND" }, result = { run_instance_id: run.run_instance_id, terminal_acceptance: "natural", code: 0, error: "SECRET_BODY" };
    await writeFile(join(root, "run.json"), JSON.stringify(metadata)); await writeFile(join(root, "result.json"), JSON.stringify(result));
    const observed = await observeFailureOutcome(run);
    assert.equal(observed.state, "observed"); assert.equal(observed.code, 0); assert.match(observed.scope, /not ownership, native identity or exit proof/);
    assert.doesNotMatch(JSON.stringify(observed), /SECRET/);
    for (const mutate of [{ pid: 124 }, { run_instance_id: "replacement" }, { state_dir: "/other" }, { run: "other" }]) {
      await writeFile(join(root, "run.json"), JSON.stringify({ ...metadata, ...mutate }));
      assert.equal((await observeFailureOutcome(run)).state, "unavailable");
    }
    await writeFile(join(root, "run.json"), JSON.stringify(metadata));
    for (const bytes of [Buffer.from("{"), Buffer.from([0xff]), Buffer.alloc(65537, 120)]) {
      await writeFile(join(root, "result.json"), bytes); assert.equal((await observeFailureOutcome(run)).state, "unavailable");
    }
    await writeFile(join(root, "result.json"), JSON.stringify(result));
    assert.equal((await observeFailureOutcome(run, async (path: string) => ({ value: path.endsWith("run.json") ? metadata : result }), async () => false)).state, "unavailable");
    await rm(join(root, "result.json")); assert.equal((await observeFailureOutcome(run)).state, "unavailable");
    for (const mode of ["tools", "overflow", "primary-overflow"]) {
      const paths: string[] = [];
      const pending = await observeFailureOutcome({ ...run, mode, index: 0 }, async (path: string) => {
        paths.push(path); return path.endsWith("run.json") ? { value: metadata } : undefined;
      }, async () => true);
      assert.equal(pending.reason, "result_source_unavailable");
      assert.equal(pending.stage, undefined);
      assert.deepEqual(paths, [join(root, "run.json"), join(root, "result.json")], "Mode cannot grant an extra diagnostic read");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
  const stamp = { dev: 1, ino: 2, size: 1, mtimeMs: 3, ctimeMs: 4, isFile: () => true };
  for (const original of [undefined, null, false, 0, ""]) {
    const { readFailureJson } = runInNewContext(functions + "\n({ readFailureJson })", {
      Buffer, constants, TextDecoder, lstat: async () => stamp,
      open: async () => ({ stat: async () => stamp, read: async () => { throw original; }, close: async () => { throw 0; } }),
    });
    await assert.rejects(readFailureJson("/fixture/result.json"), (error: any) => {
      assert.deepEqual(Array.from(error.errors), [original, 0]); return true;
    });
  }
  const mutable = { run: "fixture", run_instance_id: "generation", pid: 123, state_dir: "/fixture" };
  assert.equal((await observeFailureOutcome(mutable, async (path: string) => {
    const value = path.endsWith("run.json") ? { ...mutable } : { run_instance_id: "generation", code: 0 };
    if (path.endsWith("result.json")) mutable.run_instance_id = "replacement";
    return { value };
  }, async () => true)).state, "unavailable");
  const late = { run: "fixture", run_instance_id: "generation", pid: 123, state_dir: "/fixture" };
  const lateRefusal = await observeFailureOutcome(late, async (path: string) => ({ path,
    value: path.endsWith("run.json") ? { ...late } : { run_instance_id: late.run_instance_id, code: 0 } }), async (snapshot: { path: string }) => {
    if (snapshot.path.endsWith("result.json")) late.pid = 124;
    return true;
  });
  assert.equal(lateRefusal.reason, "capture_changed");
  for (const original of [undefined, null, false, 0, "", Symbol("primary"), new AggregateError([0], "primary")]) {
    for (const diagnosticFault of [undefined, "outcome", "report"]) {
      const order: string[] = [];
      const { settle } = runInNewContext(functions.slice(0, functions.indexOf("function failureFileStamp")) + "\n({ settle })", {
        settleCapturedRunner: async () => { throw original; }, persistCapture: () => assert.fail("No persistence replay"),
        readSettlementFailureWitness: (value: unknown) => { assert.equal(value, original); order.push("witness"); return witness; },
        observeFailureOutcome: async () => { order.push("outcome"); if (diagnosticFault === "outcome") throw 0; return { state: "unavailable" }; },
        failureContext: () => "SAFE_METADATA", console: { error: () => { order.push("report"); if (diagnosticFault === "report") throw 0; } },
      });
      await assert.rejects(settle({ pid: 123 }), (error: any) => {
        if (diagnosticFault) { assert.deepEqual(Array.from(error.errors), [original, 0]); return true; } return error === original;
      });
      assert.deepEqual(order, diagnosticFault === "outcome" ? ["witness", "outcome"] : ["witness", "outcome", "report"]);
    }
  }
  const { settle } = runInNewContext(functions.slice(0, functions.indexOf("function failureFileStamp")) + "\n({ settle })", {
    settleCapturedRunner: async () => {}, persistCapture: () => {},
    observeFailureOutcome: () => assert.fail("Successful settlement must not collect diagnostics"),
    console: { error: () => assert.fail("Successful settlement must not report") },
  });
  await settle({ pid: 123 });
});

test("SDK fixture work readiness accepts large-artifact metadata within its independent bound", async () => {
  const source = await readFile(join(process.cwd(), "tests/fixtures/completion-boundary-sdk.mjs"), "utf8");
  const functions = source.slice(source.indexOf("function failureFileStamp"), source.indexOf("async function readRetainedText"));
  const { resolveArtifactPaths } = await import("../lib/runs-artifacts.ts");
  const { win32, posix } = await import("node:path");
  for (const [paths, agentDir] of [[posix, "/tmp/界-fixture"], [win32, "C:\\fixture\\界"]] as const) {
    const artifactRoot = paths.join(agentDir, "large-artifact-fixture");
    const declarations = Object.fromEntries(Array.from({ length: 1800 }, (_, i) => [`declared-${i}`,
      i === 0 ? { path: paths.join(artifactRoot, "binary.bin"), kind: "binary", media_type: "application/octet-stream", required: true }
        : i === 1 ? { path: paths.join(artifactRoot, "large.txt"), kind: "report", media_type: "text/plain", required: true }
          : paths.join(artifactRoot, `not-created-${i}.bin`)]));
    const artifacts = resolveArtifactPaths(declarations, {});
    const run = { run: "fixture", run_instance_id: "generation", pid: 123, state_dir: paths.join(agentDir, "run"), mode: "artifact-large" };
    // Controlled canonical envelope and file ports, not an actual Run or native process.
    const meta = { ...run, argv: [paths.join(agentDir, "node"), "emit.cjs"], ownerId: "owner", cwd: agentDir,
      createdAt: "2026-01-01T00:00:00.000Z", state_schema: "run-kernel-v1", outcome_protocol: "run-outcome-v1",
      status: "running", template: "node emit.cjs", values: {},
      model_policy: { model: { source: "unused" }, thinking: { source: "unused" } }, artifacts };
    const result = { run_instance_id: run.run_instance_id, terminal_acceptance: "natural", code: 0, killed: false,
      completedAt: meta.createdAt, primary_text_protocol: "run-primary-text-v1", artifact_inventory_protocol: "run-artifact-inventory-v1",
      result_diagnostics_protocol: "run-result-diagnostics-v1" };
    const bodies = new Map([[paths.join(run.state_dir, "run.json"), Buffer.from(JSON.stringify(meta))],
      [paths.join(run.state_dir, "result.json"), Buffer.from(JSON.stringify(result))]]);
    const metadataPath = paths.join(run.state_dir, "run.json"), resultPath = paths.join(run.state_dir, "result.json");
    assert.ok(bodies.get(metadataPath)!.length > 65536 && bodies.get(metadataPath)!.length < 1024 * 1024);
    assert.deepEqual(Object.keys(artifacts!), Array.from({ length: 1800 }, (_, i) => `declared-${i}`));
    const stamp = (size: number) => ({ dev: 1, ino: 2, size, mtimeMs: 3, ctimeMs: 4, isFile: () => true });
    let oversized: string | undefined, opens = 0;
    const stat = async (path: string) => {
      if (path === run.state_dir) return { dev: 1, ino: 1, isDirectory: () => true };
      if (!bodies.has(path)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return stamp(path === oversized ? (path === metadataPath ? 1024 * 1024 : 65536) + 1 : bodies.get(path)!.length);
    };
    const api = runInNewContext(functions + "\n({waitForWorkReadiness, captureWorkFrame})", {
      assert, Buffer, TextDecoder, join: paths.join, constants: { O_RDONLY: 0 }, lstat: stat,
      open: async (path: string) => { opens++; assert.notEqual(path, oversized, "Reject cap+1 before open/allocation"); return {
        stat: () => stat(path), read: async (buffer: Buffer) => { const bytes = bodies.get(path)!; bytes.copy(buffer); return { bytesRead: bytes.length }; },
        close: async () => {},
      }; },
    });
    api.captureWorkFrame(run, "owner");
    await api.waitForWorkReadiness(run, "owner", 0);
    assert.equal(opens, 2);
    assert.equal(Object.keys(JSON.parse(bodies.get(metadataPath)!.toString()).artifacts).length, 1800);
    for (const path of [metadataPath, resultPath]) {
      oversized = path; const before: number = opens;
      await assert.rejects(api.waitForWorkReadiness(run, "owner", 0), /Unusable work readiness source/);
      assert.equal(opens - before, path === metadataPath ? 0 : 1);
    }
  }
});

test("SDK fixture work readiness admits only stable exact-owner natural canonical work", async () => {
  const source = await readFile(join(process.cwd(), "tests/fixtures/completion-boundary-sdk.mjs"), "utf8");
  const functions = source.slice(source.indexOf("function failureFileStamp"), source.indexOf("async function readRetainedText"));
  const fs = await import("node:fs/promises"), { constants } = await import("node:fs");
  const api = runInNewContext(functions + "\n({ waitForWorkReadiness, readWorkJson, captureWorkFrame })", { ...fs, constants, Buffer, TextDecoder, join, assert });
  const root = await mkdtemp(join(tmpdir(), "work-ready-"));
  const run: any = { run: "fixture", run_instance_id: "generation", pid: 123, state_dir: root, mode: "final" };
  const meta = { ...run, ownerId: "owner", outcome_protocol: "run-outcome-v1", cwd: root, createdAt: "2026-01-01T00:00:00.000Z" };
  const result: any = { run_instance_id: run.run_instance_id, terminal_acceptance: "natural", code: 0,
    completedAt: meta.createdAt, killed: false, primary_text_protocol: "run-primary-text-v1" };
  const put = async (name: string, value: unknown) => writeFile(join(root, name), JSON.stringify(value));
  try {
    await put("run.json", meta);
    api.captureWorkFrame(run, "owner");
    await assert.rejects(api.waitForWorkReadiness({ ...run }, "owner", 0), /original owner unavailable/);
    await assert.rejects(api.waitForWorkReadiness(run, "replacement", 0), /original owner unavailable/);
    let waits = 0;
    await api.waitForWorkReadiness(run, "owner", 0, { sleep: async (ms: number) => {
      assert.equal(ms, 25); waits++; await put("result.json", result);
    } });
    assert.equal(waits, 1);
    await put("result.json", { ...result, code: 7, error: "intentional failure" });
    await api.waitForWorkReadiness(run, "owner", 7);
    for (const change of [{ ownerId: "other" }, { run: "other" }, { pid: 124 }, { state_dir: "/other" },
      { run_instance_id: "other" }, { outcome_protocol: "future" }, { createdAt: "invalid" }, { cwd: null }]) {
      await put("run.json", { ...meta, ...change });
      await assert.rejects(api.waitForWorkReadiness(run, "owner", 0));
    }
    await put("run.json", meta);
    for (const change of [{ run_instance_id: "other" }, { terminal_acceptance: "stop" }, { terminal_acceptance: "cancelled" },
      { code: 7 }, { code: "0" }, { code: null },
      { error: "unexpected" }, { failure_reason: "unexpected" }, { killed: true }, { killed: undefined }, { signal: "SIGTERM" }, { completedAt: "invalid" }, { primary_text_protocol: "future" }]) {
      await put("result.json", { ...result, ...change });
      await assert.rejects(api.waitForWorkReadiness(run, "owner", 0));
    }
    await put("result.json", result);
    for (const name of ["run.json", "result.json"]) {
      for (const bytes of [Buffer.from("{"), Buffer.from([0xff]), Buffer.alloc(65537), Buffer.from("[]"), Buffer.from("null")]) {
        await writeFile(join(root, name), bytes); await assert.rejects(api.waitForWorkReadiness(run, "owner", 0));
      }
      await put(name, name === "run.json" ? meta : result);
    }
    for (const key of ["run", "run_instance_id", "pid", "state_dir", "mode"]) {
      const original = run[key]; let reads = 0;
      await assert.rejects(api.waitForWorkReadiness(run, "owner", 0, { read: async (...args: any[]) => {
        const value = await api.readWorkJson(...args); if (++reads === 2) run[key] = "changed"; return value;
      } }), /capture changed/); run[key] = original;
    }
    await assert.rejects(api.waitForWorkReadiness(run, "owner", 0, { read: async (...args: any[]) => {
      const value = await api.readWorkJson(...args);
      if (args[0].endsWith("result.json")) await put("run.json", { ...meta, changed: true });
      return value;
    } }), /source changed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("SDK fixture work readiness strict reader preserves physical fences and exact ordered read-close faults", async () => {
  const source = await readFile(join(process.cwd(), "tests/fixtures/completion-boundary-sdk.mjs"), "utf8");
  const functions = source.slice(source.indexOf("function failureFileStamp"), source.indexOf("async function readRetainedText"));
  const stamp = { dev: 1, ino: 2, size: 2, mtimeMs: 3, ctimeMs: 4, isFile: () => true };
  for (const fault of [undefined, null, false, 0, "", new Error("read")]) for (const closeFails of [false, true]) {
    const calls: string[] = [], later = Symbol("close");
    const { readWorkJson } = runInNewContext(functions + "\n({ readWorkJson })", {
      Buffer, TextDecoder, assert, constants: { O_RDONLY: 0 },
      lstat: async () => stamp, open: async () => ({ stat: async () => stamp,
        read: async () => { calls.push("read"); throw fault; }, close: async () => { calls.push("close"); if (closeFails) throw later; } }),
    });
    await assert.rejects(readWorkJson("/source"), (error: any) => {
      if (!closeFails) return error === fault;
      assert.deepEqual(Array.from(error.errors), [fault, later]); return true;
    }); assert.deepEqual(calls, ["read", "close"]);
  }
  for (const failure of [undefined, null, false, 0, "", { code: "EPERM" }, { code: "EACCES" }]) {
    const { readWorkJson } = runInNewContext(functions + "\n({ readWorkJson })", {
      lstat: async () => { throw failure; }, assert,
    });
    await assert.rejects(readWorkJson("/source", true), (error: unknown) => error === failure);
  }
  for (const phase of ["path", "descriptor", "short", "after", "path-after", "close"]) {
    let stats = 0, paths = 0, closed = 0;
    const { readWorkJson } = runInNewContext(functions + "\n({ readWorkJson })", {
      Buffer, TextDecoder, assert, constants: { O_RDONLY: 0 },
      lstat: async () => ({ ...stamp, ino: phase === "path" || (++paths === 2 && phase === "path-after") ? 99 : 2 }),
      open: async () => ({ stat: async () => ({ ...stamp, ino: (++stats === 1 && phase === "descriptor") || (stats === 2 && phase === "after") ? 99 : 2 }),
        read: async (buffer: Buffer) => { buffer.write("{}"); return { bytesRead: phase === "short" ? 1 : 2 }; },
        close: async () => { closed++; if (phase === "close") throw 0; } }),
    });
    await assert.rejects(readWorkJson("/source")); assert.equal(closed, 1);
  }
});

test("SDK fixture phase ordering readiness rejection retains exact primary through actual finally settlement", async () => {
  const source = await readFile(join(process.cwd(), "tests/fixtures/completion-boundary-sdk.mjs"), "utf8");
  const closing = source.slice(source.indexOf("  } catch (error) { primaryError = error; primaryFailed = true; throw error; }"),
    source.indexOf("\n}\nconsole.log(JSON.stringify(reports))"));
  for (const primary of [undefined, null, false, 0, "", new Error("readiness")]) for (const cleanupFails of [false, true]) {
    const calls: string[] = [], later = Symbol("settle");
    const execute = runInNewContext(`(async () => { let primaryError; let primaryFailed = false; try { await waitForWorkReadiness(); ${closing} })`, {
      waitForWorkReadiness: async () => { calls.push("ready"); throw primary; },
      captured: [{ settled: true }], launching: false,
      settle: async () => { calls.push("settle"); if (cleanupFails) throw later; },
      shutdown: undefined, startContext: undefined, session: { dispose() { calls.push("dispose"); } },
      unlisten() { calls.push("unlisten"); }, persistCapture: async () => { calls.push("persist"); },
    });
    await assert.rejects(execute(), (error: any) => {
      if (!cleanupFails) return error === primary;
      assert.deepEqual(Array.from(error.errors), [primary, later]); return true;
    });
    assert.deepEqual(calls, ["ready", "settle", "dispose", "unlisten", "persist"]);
  }
});

test("SDK fixture phase ordering waits for canonical work before starting the five-second absence policy", async () => {
  const source = await readFile(join(process.cwd(), "tests/fixtures/completion-boundary-sdk.mjs"), "utf8");
  const caller = source.match(/await waitForWorkReadiness\(run, ownerId, 0\);\s*await settle\(run\);\s*await readOutcome\(run\);/u)?.[0];
  assert.ok(caller);
  const calls: string[] = []; let clock = 0;
  const functions = source.slice(source.indexOf("function failureFileStamp"), source.indexOf("async function readRetainedText"));
  const api = runInNewContext(functions + "\n({ waitForWorkReadiness, captureWorkFrame })", { assert, join });
  const run = { pid: 123, run: "fixture", run_instance_id: "generation", state_dir: "/fixture", mode: "final" };
  api.captureWorkFrame(run, "owner");
  const stamp = { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5, isDirectory: () => true };
  const metadata = { ...run, ownerId: "owner", cwd: "/fixture", outcome_protocol: "run-outcome-v1", createdAt: "2026-01-01T00:00:00.000Z" };
  const outcome = { run_instance_id: "generation", code: 0, killed: false, terminal_acceptance: "natural", completedAt: metadata.createdAt,
    primary_text_protocol: "run-primary-text-v1", artifact_inventory_protocol: "run-artifact-inventory-v1", result_diagnostics_protocol: "run-result-diagnostics-v1" };
  const ports = { stat: async () => stamp,
    read: async (path: string) => path.endsWith("run.json") ? { path, stamp, value: metadata }
      : clock < 9000 ? undefined : { path, stamp, value: outcome }, sleep: async () => { clock = 9000; } };
  const modulePath = "./fixtures/sdk-runner-settlement.mjs";
  const { settleCapturedRunner, readSettlementFailureWitness } = await import(modulePath);
  const execute = runInNewContext(`(async () => { ${caller} })`, {
    run, ownerId: "owner",
    waitForWorkReadiness: async (frame: unknown, owner: string, code: number) => {
      assert.equal(owner, "owner"); assert.equal(code, 0); calls.push("ready");
      await api.waitForWorkReadiness(frame, owner, code, ports);
    },
    settle: async (run: any) => {
      calls.push("settle"); let failure;
      try { await settleCapturedRunner(run, () => assert.fail("Present is not absence"), {
        now: () => clock, probe: () => {}, sleep: async () => { clock += 5001; },
      }); } catch (error) { failure = error; }
      const witness = readSettlementFailureWitness(failure);
      assert.equal(witness.started_ms, 9000); assert.equal(witness.deadline_ms, 14000);
    }, readOutcome: async () => { calls.push("outcome"); },
  });
  await execute(); assert.deepEqual(calls, ["ready", "settle", "outcome"]);
  const cleanup = source.slice(source.indexOf("  finally {\n    const cleanupErrors = []"));
  assert.doesNotMatch(cleanup, /waitForWorkReadiness/u);
  assert.match(cleanup, /await settle\(run\)/u);
});

test("SDK fixture settlement accepts only fresh ESRCH, including one final deadline-crossing observation", async () => {
  const modulePath = "./fixtures/sdk-runner-settlement.mjs";
  const { settleCapturedRunner } = await import(modulePath);
  const absent = Object.assign(new Error("absent"), { code: "ESRCH" });
  const denied = Object.assign(new Error("denied"), { code: "EPERM" });
  const unknown = Object.assign(new Error("unknown"), { code: "EUNKNOWN" });
  for (const final of [absent, "live", denied, unknown, undefined, null, false, 0, ""]) {
    const run = { pid: 123, settled: false, code: 0, elapsed: 999_999 };
    let clock = 0, probes = 0, sleeps = 0, persists = 0;
    const ports = {
      now: () => clock,
      probe: (pid: number, signal: number) => {
        assert.equal(pid, 123); assert.equal(signal, 0); probes++;
        if (probes === 2 && final !== "live") throw final;
      },
      sleep: async (ms: number) => { assert.equal(ms, 25); sleeps++; clock = 5_001; },
    };
    const result = settleCapturedRunner(run, async () => { persists++; }, ports);
    if (final === absent) await result;
    else if (final === "live") await assert.rejects(result, /exit remains unproven; retaining state/);
    else await assert.rejects(result, (error: unknown) => error === final);
    assert.equal(probes, 2); assert.equal(sleeps, 1);
    assert.equal(run.settled, final === absent); assert.equal(persists, final === absent ? 1 : 0);
  }
  for (const cause of [denied, unknown, undefined, null, false, 0, ""]) {
    const run = { pid: 123, settled: false };
    await assert.rejects(settleCapturedRunner(run, () => assert.fail("No fabricated closure"), {
      now: () => 0, probe: () => { throw cause; }, sleep: () => assert.fail("Probe failure must not wait"),
    }), (error: unknown) => error === cause);
    assert.equal(run.settled, false);
  }
  let persists = 0;
  const run = { pid: 123, settled: false };
  await settleCapturedRunner(run, () => { persists++; }, {
    now: () => 0, probe: () => { throw absent; }, sleep: () => assert.fail("Already absent must not wait"),
  });
  assert.equal(run.settled, true); assert.equal(persists, 1);
  await settleCapturedRunner({ settled: true }, () => assert.fail("Already settled must not persist"), {
    now: () => assert.fail("Already settled must not sample"), probe: () => assert.fail("Already settled must not probe"),
  });
  for (const pid of [undefined, null, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "123"]) {
    await assert.rejects(settleCapturedRunner({ pid, settled: false }, () => assert.fail("Invalid PID cannot close"), {
      now: () => assert.fail("Invalid PID must fail before the deadline"), probe: () => assert.fail("Invalid PID must not probe"),
    }), /Captured fixture PID is unavailable/);
  }
});

test("SDK fixture diagnostic context excludes command and output bodies", async () => {
  const source = await readFile(join(process.cwd(), "tests/fixtures/completion-boundary-sdk.mjs"), "utf8");
  const diagnostics = source.slice(source.indexOf("function failureContext("), source.indexOf("async function settle(run)"));
  const reports: string[] = [];
  const { failureContext, reportFailure } = runInNewContext(diagnostics + "\n({ failureContext, reportFailure })", {
    Buffer, console: { error: (text: string) => reports.push(text) },
  });
  const run = { mode: "overflow", request: 41, index: 3, run: "overflow-3", run_instance_id: "generation",
    pid: 123, state_dir: "/fixture/run" };
  const result = { terminal_acceptance: "natural", code: 1, signal: null, failure_reason: "command_failed",
    command: "SECRET_COMMAND", output: "SECRET_OUTPUT", error: "SECRET_ERROR" };
  reportFailure("readOutcome", run, result);
  const context = JSON.parse(reports[0]);
  assert.deepEqual(context, { schema: "sdk-fixture-failure-v1", stage: "readOutcome", ...run,
    terminal_acceptance: "natural", code: 1, signal: null, failure_reason: "command_failed" });
  assert.doesNotMatch(reports[0], /SECRET/);
  const diagnostic = failureContext("settle", run, undefined, { text: "x".repeat(2049) });
  assert.equal(JSON.parse(diagnostic).failure_evidence.text, "[whole field omitted: size limit]");
  const bounded = failureContext("readOutcome", { ...run, state_dir: "x".repeat(4096) }, result);
  assert.equal(JSON.parse(bounded).state_dir, "[whole field omitted: size limit]");
  assert.ok(Buffer.byteLength(bounded) < 2048);
  const multibyte = "😀".repeat(1024);
  const fitting = failureContext("settle", { ...run, state_dir: multibyte });
  assert.equal(JSON.parse(fitting).state_dir, multibyte); assert.ok(Buffer.byteLength(fitting) < 8192);
  const overflow = failureContext("settle", { ...run, state_dir: multibyte, run: multibyte });
  assert.deepEqual(JSON.parse(overflow), { schema: "sdk-fixture-failure-v1", stage: "diagnostic_omission", details: "whole record omitted: diagnostic byte bound" });
  assert.ok(Buffer.byteLength(overflow) <= 8192);
  const broken = runInNewContext(diagnostics + "\nreportFailure", { Buffer, console: { error: () => { throw 0; } } });
  assert.doesNotThrow(() => broken("settle", run));
});

test("SDK fixture preserves exact provider rejection before ordered cleanup failures", async () => {
  const source = await readFile(join(process.cwd(), "tests/fixtures/completion-boundary-sdk.mjs"), "utf8");
  const body = source.slice(source.indexOf("  try {\n    await session.bindExtensions"), source.indexOf("\n}\nconsole.log(JSON.stringify(reports))"));
  for (const original of [new Error("provider"), undefined, null, 0, false, ""]) {
    for (const cleanupFails of [false, true]) {
      const later = [new Error("settle"), undefined, false, 0, null];
      const calls: string[] = [];
      const step = (name: string, index: number) => { calls.push(name); if (cleanupFails) throw later[index]; };
      const execute = runInNewContext(`(async () => { let primaryError; let primaryFailed = false; ${body} })`, {
        providerFailed: true, providerError: original, launchToolName: "fixture_spawn_flat",
        captured: [{ pid: 123, settled: true }], launching: false, errors: [],
        session: { bindExtensions: async () => {},
          setActiveToolsByName: (names: string[]) => assert.deepEqual(Array.from(names), ["fixture_spawn_flat", "read"]),
          prompt: async () => { throw new Error("SDK normalized failure must not mask provider"); },
          dispose: () => step("dispose", 2) },
        settle: async () => step("settle", 0), shutdown: async () => step("shutdown", 1), startContext: {},
        unlisten: () => step("unlisten", 3), persistCapture: async () => step("persist", 4),
      });
      await assert.rejects(execute(), (error: any) => {
        if (!cleanupFails) return error === original;
        assert.equal(error.name, "AggregateError");
        assert.deepEqual(Array.from(error.errors), [original, ...later]); return true;
      });
      assert.deepEqual(calls, ["settle", "shutdown", "dispose", "unlisten", "persist"]);
    }
  }
});

function assertCapturedFixtureLifetimes(rows: any[], expectedBirths: number): void {
  assert.equal(rows.length, expectedBirths, "Every actual runner/command-attempt birth is required");
  const keys = rows.map(row => JSON.stringify([row.run, row.run_instance_id, row.role, row.command ?? null, row.attempt ?? null]));
  assert.equal(new Set(keys).size, expectedBirths, "No duplicate generation/role/command-attempt capture");
  const orders = rows.flatMap(row => [row.captured_order, row.settled_order]);
  assert.ok(orders.every(value => Number.isSafeInteger(value) && value > 0));
  assert.deepEqual([...orders].sort((a, b) => a - b), Array.from({ length: expectedBirths * 2 }, (_, index) => index + 1));
  for (const row of rows) {
    assert.ok(row.captured_order < row.settled_order);
    for (const other of rows) if (row !== other && row.pid === other.pid) {
      assert.ok(row.settled_order < other.captured_order || other.settled_order < row.captured_order,
        "PID reuse requires fresh preceding-process absence before the next capture");
    }
  }
}

test("Fixture birth accounting permits only disjoint PID reuse and preserves exact command-attempt membership", () => {
  const first = { run: "fixture", run_instance_id: "generation", role: "workload", command: 1, attempt: 1,
    pid: 101, captured_order: 1, settled_order: 2 };
  const second = { ...first, command: 2, captured_order: 3, settled_order: 4 };
  assert.doesNotThrow(() => assertCapturedFixtureLifetimes([first, second], 2));
  assert.throws(() => assertCapturedFixtureLifetimes([first, { ...second, command: 1 }], 2), /duplicate/);
  assert.throws(() => assertCapturedFixtureLifetimes([first], 2), /birth/);
  const overlap = [{ ...first, settled_order: 3 }, { ...second, captured_order: 2 }];
  assert.throws(() => assertCapturedFixtureLifetimes(overlap, 2), /PID reuse/);
  assert.doesNotThrow(() => assertCapturedFixtureLifetimes([overlap[0], { ...overlap[1], pid: 102 }], 2));
});

async function readTextIfExists(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

async function waitForText(
  path: string,
  pattern: RegExp,
  timeoutMs = 5000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const text = await readTextIfExists(path);
    if (pattern.test(text)) return text;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${pattern} in ${path}`);
}

async function removeTreeEventually(path: string): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes(code ?? "") || attempt === 49) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

async function linkPiPeers(root: string): Promise<void> {
  const peersDir = join(root, "node_modules", "@earendil-works");
  await mkdir(peersDir, { recursive: true });
  for (const peer of ["pi-coding-agent", "pi-tui"]) {
    await symlink(join(process.cwd(), "node_modules", "@earendil-works", peer), join(peersDir, peer), "dir");
  }
}

function assertFreshFixtureRunnerAbsence(captured: readonly { pid: number }[], root: string, primaryError?: unknown,
  probe: (pid: number, signal: 0) => void = process.kill): void {
  const absenceErrors: unknown[] = [];
  for (const run of captured) {
    try { probe(run.pid, 0); absenceErrors.push(Error(`Captured fixture PID remains present: ${run.pid}`)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") absenceErrors.push(error); }
  }
  if (absenceErrors.length) throw new AggregateError([...(primaryError ? [primaryError] : []), ...absenceErrors],
    `Captured fixture runner exit remains unproven; retaining state: ${root}`);
}

async function waitForFreshFixtureRunnerAbsence(captured: readonly { pid: number }[], root: string, primaryError?: unknown,
  ports: { now?: () => number; probe?: (pid: number, signal: 0) => void; sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const modulePath = "./fixtures/sdk-runner-settlement.mjs";
  const { settleCapturedRunner } = await import(modulePath);
  // Driver settlement is historical. Wait read-only for current absence without changing its records.
  for (const { pid } of captured) {
    try { await settleCapturedRunner({ pid }, () => {}, ports); }
    catch (error) {
      throw new AggregateError([...(primaryError ? [primaryError] : []), error],
        `Captured fixture runner exit remains unproven; retaining state: ${root}; pid=${pid}`);
    }
  }
  // A PID can become present again during the wait; only this final fresh census admits deletion.
  assertFreshFixtureRunnerAbsence(captured, root, primaryError, ports.probe);
}

async function prepareInstalledPackage(root: string, withPiPeers = true): Promise<string> {
  const packageDir = join(root, "node_modules", "@llblab", "pi-actors");
  await mkdir(packageDir, { recursive: true });
  if (withPiPeers) await linkPiPeers(root);
  await cp(join(process.cwd(), "package.json"), join(packageDir, "package.json"));
  // This copy fixture reuses installed dependencies just as it reuses the Pi peers.
  // The packed fixture independently installs its real tarball and dependencies.
  const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    const target = join(root, "node_modules", dependency);
    await mkdir(dirname(target), { recursive: true });
    await symlink(join(process.cwd(), "node_modules", dependency), target, "dir");
  }
  await cp(join(process.cwd(), "dist"), join(packageDir, "dist"), { recursive: true });
  await cp(join(process.cwd(), "lib"), join(packageDir, "lib"), { recursive: true });
  await cp(join(process.cwd(), "scripts"), join(packageDir, "scripts"), { recursive: true });
  await cp(join(process.cwd(), "skills"), join(packageDir, "skills"), { recursive: true });
  return packageDir;
}

async function preparePackedPackage(root: string, withPiPeers = true): Promise<string> {
  const packDir = join(root, "pack");
  await mkdir(packDir, { recursive: true });
  await writeFile(join(root, "package.json"), `${JSON.stringify({ private: true })}\n`);
  const npmCli = process.env.npm_execpath;
  assert.ok(npmCli, "npm_execpath is required for packed-package tests");
  await execFileAsync(process.execPath, [
    npmCli,
    "pack",
    process.cwd(),
    "--pack-destination",
    packDir,
    "--silent",
  ], { cwd: root });
  const tarballs = (await readdir(packDir)).filter((name) => name.endsWith(".tgz"));
  assert.equal(tarballs.length, 1);
  await execFileAsync(process.execPath, [
    npmCli,
    "install",
    "--ignore-scripts",
    "--legacy-peer-deps",
    "--no-package-lock",
    "--no-save",
    join(packDir, tarballs[0]),
  ], { cwd: root });
  if (withPiPeers) await linkPiPeers(root);
  const packageDir = join(root, "node_modules", "@llblab", "pi-actors");
  const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  assert.match(manifest.pi.image, /^https:\/\//u);
  assert.ok((await readFile(join(packageDir, "README.md"), "utf8")).includes(manifest.pi.image));
  await assert.rejects(access(join(packageDir, "banner.jpg")), { code: "ENOENT" });
  return packageDir;
}

test("first provider request and post-reload Inspect agree across source and packed loadouts", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-surface-"));
  try {
    const packed = await preparePackedPackage(root);
    for (const mode of ["default", "inspect-only", "no-skills"]) {
      const contracts = [];
      for (const layout of ["source", "packed"]) {
        const agent = await mkdtemp(join(root, "agent-"));
        const { stdout } = await execFileAsync(process.execPath, [
          "--import", pathToFileURL(join(process.cwd(), "tests/test-environment.mjs")).href,
          "--experimental-strip-types", join(process.cwd(), "tests/fixtures/tool-surface-sdk.mjs"),
          layout === "source" ? process.cwd() : packed, agent, layout, mode,
        ], { timeout: 30_000 });
        const result = JSON.parse(stdout);
        assert.equal(result.layout, layout);
        assert.equal(result.mode, mode);
        assert.equal(result.observations.length, 2);
        // Path lengths and startup timings vary. Compare the normalized provider payload, not a local clock.
        const { processMs, rawPromptBytes, ...contract } = result.observations[0];
        t.diagnostic(JSON.stringify({ layout, mode, processMs, rawPromptBytes, ...contract }));
        contracts.push(contract);
      }
      assert.deepEqual(contracts[0], contracts[1], mode);
    }
    // Damage only disposable trees. Load through Pi, with a healthy Skill of
    // the same name available elsewhere: it must never rescue a broken core.
    const { createAgentSessionServices } = await import("@earendil-works/pi-coding-agent");
    const checkout = join(root, "checkout");
    await mkdir(checkout);
    for (const part of ["package.json", "index.ts", "lib", "skills"])
      await cp(join(process.cwd(), part), join(checkout, part), { recursive: true });
    for (const [base, entry] of [[checkout, "index.ts"], [join(packed, "dist"), "pi-actors/index.js"]]) {
      const file = join(base, "skills/actors/recipes/inspect.json");
      const original = await readFile(file, "utf8");
      for (const state of ["missing", "substituted", "restored"]) {
        if (state === "missing") await rm(file);
        else await writeFile(file, state === "restored" ? original : JSON.stringify({ description: "Wrong", template: { native: "spawn" } }));
        const agentDir = await mkdtemp(join(root, "recovery-"));
        const { resourceLoader } = await createAgentSessionServices({ cwd: agentDir, agentDir,
          resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [join(base, entry)],
            noSkills: true, additionalSkillPaths: [join(process.cwd(), "skills")],
            noPromptTemplates: true, noThemes: true, noContextFiles: true } });
        const { errors, extensions } = resourceLoader.getExtensions();
        assert.ok(resourceLoader.getSkills().skills.some(skill => skill.name === "actors"));
        if (state !== "restored") {
          assert.equal(errors.length, 1, JSON.stringify(errors));
          assert.match(errors[0].error, state === "missing" ? /protected core Recipe: inspect/ : /Protected core Recipe name must match/);
          assert.equal(extensions.length, 0);
        } else {
          assert.deepEqual(errors, []);
          assert.equal(extensions.length, 1);
          assert.equal(extensions[0].tools.size, 8);
        }
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); } // Scripted provider and read-only inventory; no Run.
});

test("source and packed default SDK advertise canonical tools and preserve explicit legacy dispatch with foreign collision refusal", async () => {
  for (const layout of ["source", "packed"] as const) {
    const root = await mkdtemp(join(tmpdir(), "pi-actors-tool-names-sdk-"));
    try {
      const packageDir = layout === "source" ? process.cwd() : await preparePackedPackage(root);
      const agentDir = join(root, "agent"); await mkdir(agentDir);
      const { stdout, stderr } = await execFileAsync(process.execPath, [
        "--import", pathToFileURL(join(process.cwd(), "tests/test-environment.mjs")).href,
        "--experimental-strip-types", join(process.cwd(), "tests/fixtures/tool-names-sdk.mjs"), packageDir, agentDir, layout,
      ], { env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, timeout: 30_000 });
      const result = JSON.parse(stdout.trim());
      assert.equal(result.schema, "tool-names-sdk-v1"); assert.equal(result.layout, layout);
      assert.equal(result.results.length, 7); assert.equal(result.declaredRequests, 9);
      assert.deepEqual(result.lifecycle, ["delete", "recreate", "restore-remove", "restore-disable", "restore-invalidate", "foreign-after-loss"]);
      assert.equal(result.workloads, 0); assert.equal(result.saved_calls, "preserved");
      assert.doesNotMatch(stderr, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/);
    } finally { await rm(root, { recursive: true, force: true }); } // Data-only SDK; no Actor/native workload starts.
  }
});

test("self-prompt: followUp survives an actual Run completion turn once after fresh settlement", async t => {
  const { VERSION } = await import("@earendil-works/pi-coding-agent");
  const [major, minor] = VERSION.split(".").map(Number);
  if (!(major > 1 || (major === 1 && minor >= 1))) {
    t.skip(`followUp completion regression requires supported Pi >=1.1; locked host is ${VERSION}`);
    return;
  }
  for (const layout of ["source", "packed"] as const) {
    const root = await mkdtemp(join(tmpdir(), `pi-actors-self-prompt-completion-${layout}-`));
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    let primaryError: unknown;
    try {
      const packageDir = layout === "source" ? process.cwd() : await preparePackedPackage(root);
      const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
      for (const key of [
        "PI_ACTORS_DELIVERY_OWNER_ID", "PI_ACTORS_DELIVERY_PARENT_RUN",
        "PI_ACTORS_DELIVERY_PARENT_INSTANCE", "PI_ACTORS_DELIVERY_PARENT_STATE_DIR",
      ]) delete env[key];
      const { stdout, stderr } = await execFileAsync(process.execPath, [
        "--import", pathToFileURL(join(process.cwd(), "tests/test-environment.mjs")).href,
        "--experimental-strip-types", join(process.cwd(), "tests/fixtures/self-prompt-completion-sdk.mjs"),
        packageDir, agentDir, layout,
      ], { env, timeout: 50_000 });
      assert.equal(stderr, "");
      const result = JSON.parse(stdout.trim());
      assert.equal(result.schema, "self-prompt-completion-sdk-v1");
      assert.equal(result.layout, layout);
      assert.equal(result.requests, 5);
      assert.equal(result.starts, 3);
      assert.equal(result.settlements, 3);
      assert.equal(result.completion_batch_deliveries, 1);
      assert.equal(result.self_prompt_deliveries, 1);
      assert.equal(result.configured_delay_ms, 3000);
      assert.ok(result.observed_from_completion_settlement_ms >= result.configured_delay_ms,
        `full followUp delay must restart after the completion turn settles: ${JSON.stringify(result)}`);
      assert.deepEqual(result.runner.close, { code: 0, signal: null });
      assert.equal(result.runner.settled, true);
      assert.equal(result.workload.settled, true);
      assert.equal(result.run, "completion-wake");
    } catch (error) { primaryError = error; }
    finally {
      const cleanupErrors: unknown[] = [];
      try {
        const manifest = JSON.parse(await readFile(join(agentDir, "fixture-processes.json"), "utf8"));
        assert.equal(manifest.schema, "self-prompt-completion-fixture-v1");
        assert.equal(manifest.complete, true, "Fixture producer settlement must be complete before cleanup");
        assert.ok(manifest.captured.length >= 2);
        assertFreshFixtureRunnerAbsence(manifest.captured, root, primaryError);
        await removeTreeEventually(root);
      } catch (error) {
        cleanupErrors.push(error);
        t.diagnostic(`Self-prompt completion fixture retained: ${root}`);
      }
      if (cleanupErrors.length) throw new AggregateError([...(primaryError ? [primaryError] : []), ...cleanupErrors],
        `Self-prompt completion fixture cleanup failed; retained ${root}`);
    }
    if (primaryError) throw primaryError;
  }
});

test("self-prompt: real reload recovers a pending completion once without inheriting the Notify slot", async t => {
  const { VERSION } = await import("@earendil-works/pi-coding-agent");
  const [major, minor] = VERSION.split(".").map(Number);
  if (!(major > 1 || (major === 1 && minor >= 1))) {
    t.skip(`notify recovery regression requires supported Pi >=1.1; locked host is ${VERSION}`);
    return;
  }
  for (const layout of ["source", "packed"] as const) {
    const root = await mkdtemp(join(tmpdir(), `pi-actors-self-prompt-notify-recovery-${layout}-`));
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    try {
      const packageDir = layout === "source" ? process.cwd() : await preparePackedPackage(root);
      const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
      for (const key of [
        "PI_ACTORS_DELIVERY_OWNER_ID", "PI_ACTORS_DELIVERY_PARENT_RUN",
        "PI_ACTORS_DELIVERY_PARENT_INSTANCE", "PI_ACTORS_DELIVERY_PARENT_STATE_DIR",
      ]) delete env[key];
      const { stdout, stderr } = await execFileAsync(process.execPath, [
        "--import", pathToFileURL(join(process.cwd(), "tests/test-environment.mjs")).href,
        "--experimental-strip-types", join(process.cwd(), "tests/fixtures/self-prompt-notify-recovery-sdk.mjs"),
        packageDir, agentDir, layout,
      ], { env, timeout: 50_000 });
      assert.equal(stderr, "");
      // The fixture launches no child processes; its Run directory is synthetic fixture data.
      assert.deepEqual(JSON.parse(stdout.trim()), {
        schema: "self-prompt-notify-recovery-sdk-v1", layout, pi: VERSION,
        requests: 3, lifetimes: 2, completion_send_attempts: 1,
        pending_batch_before_reload: { phase: "pending", attempts: 0 },
        inherited_notify: false, duplicate_completion: false, exact_present_finalized: true,
        run: "completion-wake", run_instance_id: "recovery-generation",
      });
    } finally { await removeTreeEventually(root); }
  }
});

for (const layout of ["source", "packed"] as const) {
  test(`self-prompt: ${layout} SDK gates delivery across input, reload, retry, compaction and late abort`, async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-actors-self-prompt-sdk-"));
    try {
      const packageDir = layout === "source" ? process.cwd() : await preparePackedPackage(root);
      const agentDir = join(root, "agent");
      await mkdir(agentDir);
      const { stdout } = await execFileAsync(process.execPath, [
        "--import", pathToFileURL(join(process.cwd(), "tests/test-environment.mjs")).href,
        "--experimental-strip-types", join(process.cwd(), "tests/fixtures/self-prompt-sdk.mjs"), packageDir, agentDir, layout,
      ], { timeout: 50000 });
      const { VERSION } = await import("@earendil-works/pi-coding-agent");
      const supported = !/^1\.0\./.test(VERSION);
      assert.deepEqual(JSON.parse(stdout.trim()), { layout, supported, starts: supported ? 11 : 9, settlements: supported ? 10 : 8, step: supported ? 22 : 20 });
    } finally { await rm(root, { recursive: true, force: true }); } // Scripted SDK only, no Run launched.
  });
}

test("package metadata exposes only Pi-supported compiled resources", async () => {
  const pkg = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8"));
  assert.deepEqual(pkg.pi.extensions, ["./dist/pi-actors/index.js"]);
  assert.deepEqual(pkg.pi.skills, ["./dist/skills"]);
  assert.equal("sourceExtensions" in pkg.pi, false);
  assert.equal("sourceSkills" in pkg.pi, false);
  assert.deepEqual(pkg.peerDependencies, {
    "@earendil-works/pi-coding-agent": ">=1.0.0",
    "@earendil-works/pi-tui": ">=1.0.0",
  });
  await access(join(process.cwd(), pkg.pi.extensions[0]));
  await access(join(process.cwd(), "index.ts"));
});

test("build output mirrors Skill resources under dist", async () => {
  const sourceSkills = await readdir(join(process.cwd(), "skills"));
  const distSkills = await readdir(join(process.cwd(), "dist", "skills"));
  assert.deepEqual(distSkills.sort(), sourceSkills.sort());
  assert.equal(
    await readFile(join(process.cwd(), "dist", "pi-actors", "index.js"), "utf8"),
    'export { default } from "../index.js";\n',
  );
  await access(join(process.cwd(), "dist", "skills", "actors", "recipes", "recipe-validate.json"));
  await access(join(process.cwd(), "dist", "skills", "actors", "scripts", "validate-recipe.mjs"));
  for (const skill of ["actors", "music-player", "project-work", "swarm"]) {
    await access(join(process.cwd(), "dist", "skills", skill, "SKILL.md"));
  }
});

async function assertMissing(path: string): Promise<void> {
  await assert.rejects(() => access(path), /ENOENT/);
}

test("dist package contract excludes stale renamed files and source runtime imports", async () => {
  await assertMissing(join(process.cwd(), "dist", "index.ts"));
  await assertMissing(join(process.cwd(), "dist", "fixtures"));
  await assertMissing(join(process.cwd(), "dist", "scripts"));
  for (const staleLib of [
    "actor-inspector-tui",
    "actor-messages",
    "actor-recipe-context",
    "actor-rooms",
    "actor-tools",
    "actor-worker",
    "async-runner",
    "coordinator",
    "locker",
    "mailbox-worker",
    "output",
    "recipe-context",
    "recipe-discovery",
    "recipe-references",
    "recipe-usage",
    "recipes-usage",
    "recipe-utils",
    "run-executor",
    "validate-recipe",
  ]) {
    await assertMissing(join(process.cwd(), "dist", "lib", `${staleLib}.js`));
    await assertMissing(join(process.cwd(), "dist", "lib", `${staleLib}.d.ts`));
  }
  for (const script of await readdir(join(process.cwd(), "scripts"))) {
    if (!script.endsWith(".mjs")) continue;
    const text = await readFile(join(process.cwd(), "scripts", script), "utf8");
    assert.doesNotMatch(text, /\.\.\/lib\/.*\.ts/);
    assert.doesNotMatch(text, /node_modules.*\.ts/);
  }
});
test("installed dist resolves active-Skill and explicit file Recipes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-installed-skill-recipes-"));
  try {
    const packageDir = await prepareInstalledPackage(root);
    const skillDir = join(root, "skill");
    const recipeDir = join(skillDir, "recipes");
    await mkdir(recipeDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "# Skill\n");
    await writeFile(
      join(recipeDir, "task.json"),
      JSON.stringify({ template: "echo {skill_dir}" }),
    );
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      "-e",
      `const { join } = require("node:path");
       const { pathToFileURL } = require("node:url");
       const packageDir = process.argv[1];
       const skillDir = process.argv[2];
       import(pathToFileURL(join(packageDir, "dist", "lib", "recipes-references.js")).href).then((mod) => {
         const skillContext = mod.createActiveSkillRecipeContext([{ name: "sample", baseDir: skillDir }]);
         const skillPath = mod.resolveRecipeReferencePath("sample/task", process.cwd(), skillContext);
         const skill = mod.readResolvedRecipeConfig(skillPath, [], { skillContext });
         const file = mod.readResolvedRecipeConfig(mod.resolveRecipeReferencePath(join(packageDir, "skills", "project-work", "recipes", "package-summary.json")));
         const context = mod.buildRecipeContextRecords(join(skillDir, "recipes", "task.json"), skillContext);
         console.log(JSON.stringify({
           skill_dir: skill.skill_dir,
           skill_template: skill.template,
           file_ok: JSON.stringify(file.template).includes("project-utils.mjs"),
           logical_reference: context[0].logical_reference,
         source_kind: context[0].source_kind,
         }));
       }).catch((error) => { console.error(error); process.exitCode = 1; });`,
      packageDir,
      skillDir,
    ]);
    assert.equal(stderr, "");
    const result = JSON.parse(stdout);
    assert.equal(result.skill_dir, skillDir);
    assert.match(JSON.stringify(result.skill_template), /skill/);
    assert.equal(result.file_ok, true);
    assert.equal(result.logical_reference, "sample/task");
    assert.equal(result.source_kind, "active_skill_component");
  } finally {
    await removeTreeEventually(root);
  }
});

test("installed dist resolves every representative capability pack by qualified identity", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-installed-capabilities-"));
  try {
    const packageDir = await prepareInstalledPackage(root);
    const identities = [
      "project-work/repo-health",
      "project-work/release-readiness",
      "swarm/quorum-review",
      "actors/file-write",
      "music-player/playback",
    ];
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      "-e",
      `const { join } = require("node:path");
       const { pathToFileURL } = require("node:url");
       const packageDir = process.argv[1];
       const identities = JSON.parse(process.argv[2]);
       import(pathToFileURL(join(packageDir, "dist", "lib", "recipes-references.js")).href).then((mod) => {
         const skillContext = mod.createActiveSkillRecipeContext(
           ["actors", "music-player", "project-work", "swarm"]
             .map((name) => ({ name, baseDir: join(packageDir, "skills", name) })),
         );
         const resolved = identities.map((identity) => {
           const file = mod.resolveRecipeReferencePath(identity, process.cwd(), skillContext);
           const config = mod.readResolvedRecipeConfig(file, [], { skillContext });
           const context = mod.buildRecipeContextRecords(file, skillContext);
           return { identity, ok: Boolean(config?.template), logical: context[0].logical_reference, source: context[0].source_kind };
         });
         console.log(JSON.stringify(resolved));
       }).catch((error) => { console.error(error); process.exitCode = 1; });`,
      packageDir,
      JSON.stringify(identities),
    ]);
    assert.equal(stderr, "");
    assert.deepEqual(JSON.parse(stdout), identities.map((identity) => ({
      identity,
      ok: true,
      logical: identity,
      source: "active_skill_component",
    })));
  } finally {
    await removeTreeEventually(root);
  }
});

test("Source and packed builds reject later malformed modules without replacing dist", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-build-syntax-"));
  const births: FixtureBirth[] = [], errors: unknown[] = [];
  try {
    for (const layout of ["source", "packed"]) {
      const project = join(root, layout), dist = join(project, "dist");
      const packageDir = layout === "source" ? process.cwd() : await preparePackedPackage(join(root, "installed"), false);
      const compiler = join(project, "node_modules", "typescript", "bin", "tsc");
      await mkdir(dirname(compiler), { recursive: true });
      // Isolate the compiler phase: builds create a candidate, but only Node's real parser checks the modules.
      await writeFile(compiler, `const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
writeFileSync(join(process.argv[process.argv.indexOf('--outDir') + 1], 'index.js'), 'export default function () {}\\n');\n`);
      await mkdir(join(project, "scripts", "nested"), { recursive: true });
      await mkdir(join(project, "skills", "nested"), { recursive: true });
      await mkdir(dist);
      const sentinel = Buffer.from("original dist\r\n");
      await writeFile(join(dist, "sentinel"), sentinel);
      const distIdentity = async () => {
        const { dev, ino } = await stat(dist, { bigint: true });
        return [dev, ino] as const;
      };
      const original = await distIdentity();
      const script = join(project, "scripts", "nested", "late-script.mjs");
      const skill = join(project, "skills", "nested", "late-skill.mjs");
      const valid = 'throw new Error("syntax check must not execute this script");\n';
      for (const path of [join(project, "scripts", "00-first.mjs"), script, skill]) await writeFile(path, valid);
      const build = (mode: string[]) => {
        const task = execFileAsync(process.execPath, [join(packageDir, "scripts", "build-dist.mjs"), ...mode],
          { cwd: project, timeout: 10_000 });
        const birth = observeFixtureBirth(task.child);
        births.push(birth);
        return { task, birth };
      };
      const noBuildDebris = async () => {
        assert.equal((await readdir(project)).some(name => /^\.dist-(?:build|backup)-/.test(name)), false);
      };
      for (const broken of [script, skill]) {
        await writeFile(broken, "export const malformed = ;\n");
        for (const mode of [[], ["--check"]]) {
          const { task, birth } = build(mode);
          await assert.rejects(task, (error: unknown) => {
            const { code, stderr } = error as { code: unknown; stderr: string };
            assert.equal(code, 1);
            assert.ok(stderr.includes(basename(broken)), `${layout}: expected the failing module in the diagnostic`);
            assert.match(stderr, /SyntaxError:/);
            return true;
          });
          await birth.closed;
          assert.deepEqual(birth.close, { code: 1, signal: null });
          assert.deepEqual(await readdir(dist), ["sentinel"]);
          assert.deepEqual(await readFile(join(dist, "sentinel")), sentinel);
          assert.deepEqual(await distIdentity(), original);
          await noBuildDebris();
        }
        await writeFile(broken, valid);
      }
      let built: Awaited<ReturnType<typeof distIdentity>> | undefined;
      for (const mode of [[], ["--check"]]) {
        const { task, birth } = build(mode);
        await task;
        await birth.closed;
        assert.deepEqual(birth.close, { code: 0, signal: null });
        assert.equal(await readFile(join(dist, "skills", "nested", basename(skill)), "utf8"), valid);
        await assertMissing(join(dist, "sentinel"));
        const observed = await distIdentity();
        if (built) assert.deepEqual(observed, built, "--check keeps the built directory");
        else built = observed;
        await noBuildDebris();
      }
    }
  } catch (error) { errors.push(error); }
  finally {
    try {
      for (const birth of births) await birth.closed;
      for (const birth of births) requireFreshFixtureAbsence(birth);
      if (!errors.length) await removeTreeEventually(root);
    } catch (error) { errors.push(error); }
    if (errors.length) t.diagnostic(`Build syntax fixture retained: ${root}`);
  }
  throwFixtureErrors(errors);
});

test("packed artifact first session preserves agent-native Skill and tool parity", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-packed-artifact-"));
  try {
    const packageDir = await preparePackedPackage(root);
    await assertMissing(join(packageDir, "fixtures"));
    await assertMissing(join(packageDir, "dist", "fixtures"));
    await assertMissing(join(packageDir, "dist", "scripts"));
    for (const script of ["async-runner.mjs", "build-dist.mjs", "conformance.mjs"]) {
      await access(join(packageDir, "scripts", script));
    }
    for (const bundled of [
      "actors/recipes/run-ops-snapshot.json",
      "actors/recipes/run-state-files.json",
      "actors/recipes/run-summary.json",
      "actors/scripts/run-utils.mjs",
      "project-work/recipes/run-ops.json",
    ]) {
      await access(join(packageDir, "dist", "skills", bundled));
    }
    const pkg = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
    assert.equal(
      await readFile(join(packageDir, "docs", "capability-memory.md"), "utf8"),
      await readFile("docs/capability-memory.md", "utf8"),
    );
    const agentDir = join(root, "agent");
    const homeDir = join(root, "home");
    const staleSkillDir = join(root, "stale-skill");
    const sourceDir = join(root, "music");
    await mkdir(agentDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });
    assert.deepEqual(await readdir(agentDir), []);
    await mkdir(join(staleSkillDir, "recipes"), { recursive: true });
    await mkdir(sourceDir, { recursive: true });
    await writeFile(join(sourceDir, "track.wav"), "audio fixture");
    const fakeFfplay = join(sourceDir, process.platform === "win32" ? "ffplay.cmd" : "ffplay");
    await writeFile(
      fakeFfplay,
      process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n",
    );
    if (process.platform !== "win32") await chmod(fakeFfplay, 0o755);
    await writeFile(join(staleSkillDir, "SKILL.md"), "---\nname: stale\n---\n");
    await writeFile(join(staleSkillDir, "recipes", "broken.json"), JSON.stringify({
      name: "removed-identity",
      template: "echo broken",
    }));
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      "-e",
      `const { readFileSync } = require("node:fs");
       const { join } = require("node:path");
       const { pathToFileURL } = require("node:url");
       const packageDir = process.argv[1];
       const staleSkillDir = process.argv[2];
       const sourceDir = process.argv[3];
       import(pathToFileURL(join(packageDir, "dist", "pi-actors", "index.js")).href).then(async (mod) => {
         const tools = [];
         const definitions = new Map();
         let activeTools = [];
         const commands = [];
         const handlers = new Map();
         const pi = {
           getActiveTools: () => [...activeTools],
           getAllTools: () => [...definitions.values()],
           getThinkingLevel: () => "off",
           on: (name, handler) => handlers.set(name, handler),
           registerCommand: (name) => commands.push(name),
           registerMessageRenderer: () => {},
           registerTool: (definition) => {
             definitions.set(definition.name, definition);
             activeTools = [...new Set([...activeTools, definition.name])];
             tools.push({
               name: definition.name,
               properties: Object.keys(definition.parameters.properties).sort(),
               required: definition.parameters.required,
             });
           },
           setActiveTools: (names) => {
             activeTools = names.filter((name) => definitions.has(name));
           },
         };
         mod.default(pi);
         const resourceHandler = handlers.get("resources_discover");
         const resources = resourceHandler ? await resourceHandler() : null;
         const context = {
           cwd: packageDir,
           sessionManager: { getSessionId: () => "packed-owner" },
         };
         const startup = await handlers.get("before_agent_start")({
           systemPrompt: "base",
           systemPromptOptions: {
             skills: [
               {
                 name: "actors",
                 filePath: join(packageDir, "dist", "skills", "actors", "SKILL.md"),
               },
               {
                 name: "music-player",
                 filePath: join(packageDir, "dist", "skills", "music-player", "SKILL.md"),
               },
               { name: "stale", filePath: join(staleSkillDir, "SKILL.md") },
             ],
           },
         }, context);
         const register = definitions.get("actors_tool_register");
         const registration = await register.execute("packed-register", {
           name: "packed_ping",
           description: "Return a packed integration marker.",
           template: "printf {marker=packed-pong}",
         }, undefined, undefined, context);
         const packedPing = definitions.get("packed_ping");
         const invocation = await packedPing.execute(
           "packed-ping-call",
           {},
           undefined,
           undefined,
           context,
         );
         const musicRegistration = await register.execute("packed-music-register", {
           defaults: { source: sourceDir, loop: false, player: "ffplay" },
           name: "music_player",
           description: "Control local music from the maintained Music Player Recipe.",
           from: "music-player/playback",
         }, undefined, undefined, context);
         const inventory = await register.execute("packed-list", {}, undefined, undefined, context);
         const musicPlayer = definitions.get("music_player");
         const wrapperPath = join(process.env.PI_CODING_AGENT_DIR, "recipes", "music_player.json");
         const authoredWrapper = JSON.parse(readFileSync(wrapperPath, "utf8"));
         console.log(JSON.stringify({
           commands,
           registration: registration.details,
           inventory: inventory.content[0].text,
           registerDescription: register.description,
           invocation: invocation.content[0].text,
           music: {
             authoredWrapper,
             registration: musicRegistration.details,
             schemaProperties: Object.keys(musicPlayer.parameters.properties).sort(),
           },
           lifecycleEvents: [...handlers.keys()].sort(),
           resources,
           systemPrompt: startup.systemPrompt,
           tools,
         }));
       }).catch((error) => { console.error(error); process.exit(1); });`,
      packageDir,
      staleSkillDir,
      sourceDir,
    ], {
      env: {
        ...process.env,
        HOME: homeDir,
        PI_CODING_AGENT_DIR: agentDir,
        PATH: `${sourceDir}${delimiter}${process.env.PATH ?? ""}`,
        USERPROFILE: homeDir,
      },
    });
    assert.equal(stderr, "");
    assert.equal(pkg.version, JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8")).version);
    assert.deepEqual(pkg.pi.extensions, ["./dist/pi-actors/index.js"]);
    assert.deepEqual(pkg.pi.skills, ["./dist/skills"]);
    assert.deepEqual(pkg.peerDependencies, {
      "@earendil-works/pi-coding-agent": ">=1.0.0",
      "@earendil-works/pi-tui": ">=1.0.0",
    });
    const loaded = JSON.parse(stdout);
    assert.equal(loaded.lifecycleEvents.includes("agent_settled"), true);
    assert.equal(loaded.lifecycleEvents.includes("agent_end"), false);
    assert.match(loaded.systemPrompt, /^base\n\npi-actors Skill routing:/);
    assert.match(loaded.systemPrompt, /load and read the actors Skill/);
    assert.match(loaded.systemPrompt, /multiple actors or subagents.*swarm Skill/);
    assert.match(loaded.systemPrompt, /Skill Recipe distinct from a registered tool/);
    assert.match(loaded.systemPrompt, /Recipe spawn distinct from registered-tool invocation/);
    assert.match(loaded.systemPrompt, /persistence or registration as distinct from current callability/);
    assert.match(loaded.systemPrompt, /preserve the logical Recipe identity, stop, and follow actors diagnosis/);
    assert.match(loaded.systemPrompt, /never bypass.*copied contracts, helper paths, shell evaluation, or background-process workarounds/);
    assert.doesNotMatch(
      loaded.systemPrompt,
      /min_successful|accept_output|retire_when|trace\.jsonl|controls\.jsonl|run\.json|\b(?:380|512|1,?024|2,?048|4 MiB)\b/,
    );
    assert.deepEqual(loaded.commands, ["actor-inspector"]);
    assert.deepEqual(
      {
        active_tool: loaded.registration.active_tool,
        activation: loaded.registration.activation,
        callable_now: loaded.registration.callable_now,
        host_registered: loaded.registration.host_registered,
        persisted: loaded.registration.persisted,
        registry_active: loaded.registration.registry_active,
        resolved: loaded.registration.resolved,
        validated: loaded.registration.validated,
      },
      {
        active_tool: true,
        activation: "current_session",
        callable_now: true,
        host_registered: true,
        persisted: true,
        registry_active: true,
        resolved: true,
        validated: true,
      },
    );
    assert.match(loaded.invocation, /packed-pong/);
    const ping = loaded.tools.find((tool: any) => tool.name === "packed_ping");
    assert.deepEqual(ping.required, []);
    assert.deepEqual(loaded.registration.required_args, ping.required);
    assert.deepEqual(loaded.registration.optional_args, ["marker"]);
    assert.match(loaded.registerDescription, /List registered names with \{\}/);
    assert.ok(loaded.inventory.startsWith("\n---\n") && loaded.inventory.endsWith("\n---"));
    const inventoryHeader = parseDocument(loaded.inventory.slice(5, -3));
    assert.deepEqual(inventoryHeader.errors, []);
    const inventory = inventoryHeader.toJS();
    assert.deepEqual(inventory.registered_tools, ["actors_notify", "music_player", "packed_ping"]);
    assert.equal(inventory.registered_tools_coverage.omitted, 0);
    assert.equal(Object.hasOwn(inventory, "callable_now"), false);
    assert.deepEqual(
      {
        active_tool: loaded.music.registration.active_tool,
        activation: loaded.music.registration.activation,
        callable_now: loaded.music.registration.callable_now,
        host_registered: loaded.music.registration.host_registered,
        persisted: loaded.music.registration.persisted,
        registry_active: loaded.music.registration.registry_active,
        resolved: loaded.music.registration.resolved,
        validated: loaded.music.registration.validated,
      },
      {
        active_tool: true,
        activation: "current_session",
        callable_now: true,
        host_registered: true,
        persisted: true,
        registry_active: true,
        resolved: true,
        validated: true,
      },
    );
    assert.equal(loaded.music.registration.async, true);
    assert.equal(loaded.music.registration.source, "music-player/playback");
    assert.equal(loaded.music.registration.activation_boundary, "current_session");
    assert.deepEqual(loaded.music.registration.required_args, []);
    assert.deepEqual(loaded.music.registration.optional_args, [
      "source", "loop", "volume", "player", "transport_context",
    ]);
    assert.deepEqual(loaded.music.registration.next_actions, [
      "If execution was requested, call tool music_player.",
    ]);
    assert.equal("config" in loaded.music.registration, false);
    assert.equal("template" in loaded.music.registration, false);
    assert.deepEqual(JSON.parse(await readFile(join(packageDir, "dist", "skills", "music-player", "recipes", "playback.json"), "utf8")).control, [
      "play", "pause", "resume", "toggle", "next", "previous", "seek", "volume", "stop", "status",
    ].map(action => ({ action, input: ["volume", "seek"].includes(action) ? "required" : "none" })));
    assert.deepEqual(loaded.music.authoredWrapper, {
      description: "Control local music from the maintained Music Player Recipe.",
      defaults: { loop: false, player: "ffplay", source: sourceDir },
      template: "music-player/playback",
    });
    assert.deepEqual(loaded.music.schemaProperties, [
      "loop", "player", "source", "transport_context", "volume",
    ]);
    assert.doesNotMatch(
      JSON.stringify(loaded.music.authoredWrapper),
      /skill_dir|state_dir|control|artifacts|bash -lc|risk\.shell|risk\.eval/,
    );
    assert.equal(loaded.resources, null);
    assert.equal(loaded.lifecycleEvents.includes("resources_discover"), false);
    assert.deepEqual(loaded.tools.map((tool: any) => tool.name), [
      "actors_tool_register",
      "actors_spawn",
      "actors_control_apply",
      "actors_inspect",
      "register_tool",
      "spawn",
      "message",
      "inspect",
      "actors_notify",
      "packed_ping",
      "music_player",
    ]);
    assert.deepEqual(loaded.tools.map((tool: any) => tool.properties), [
      ["args", "async", "defaults", "description", "disabled", "draft", "from", "imports", "name", "template", "update"],
      ["artifacts", "as", "recipe", "template", "transport_context", "values", "verbose"],
      ["action", "input", "target", "verbose"],
      ["run"],
      ["args", "async", "defaults", "description", "disabled", "draft", "from", "imports", "name", "template", "update"],
      ["artifacts", "as", "recipe", "template", "transport_context", "values", "verbose"],
      ["action", "input", "target", "verbose"],
      ["run"],
      ["delay", "delivery", "prompt"],
      ["marker"],
      ["loop", "player", "source", "transport_context", "volume"],
    ]);
    const expectedDescriptions: Record<string, string> = {
      actors: "Use for pi-actors operation, diagnosis, or development involving Recipes, persistent tool setup and activation, Notify self-prompts, Run launch and inspection, Trace, Control, or capability specialization.",
      "music-player": "Use for starting, resuming, inspecting, and controlling one persistent local music playback actor from caller-approved files, directories, URLs, or playlists.",
      "project-work": "Use for repository health inspection, project summaries, documentation maintenance, release-readiness evidence, or bounded run-operation reports.",
      swarm: "Use when work needs multiple actors or subagents for independent implementation, artifact generation, review, delegated audit, research, or coordinated decomposition and integration.",
    };
    for (const [skill, description] of Object.entries(expectedDescriptions)) {
      const body = await readFile(join(packageDir, "dist", "skills", skill, "SKILL.md"), "utf8");
      assert.match(body, new RegExp(`^---\\r?\\nname: ${skill}\\r?$`, "m"));
      assert.equal(body.match(/^description:\s*(.+)$/m)?.[1], description);
      assert.equal(body, await readFile(join("skills", skill, "SKILL.md"), "utf8"));
    }
    for (const reference of [
      "actors/references/diagnostics.md",
      "actors/references/persistent-tools.md",
      "actors/references/recipes.md",
      "actors/references/runs.md",
      "actors/references/services.md",
      "swarm/references/development-swarm.md",
      "swarm/references/review-swarms.md",
    ]) {
      assert.equal(
        await readFile(join(packageDir, "dist", "skills", reference), "utf8"),
        await readFile(join("skills", reference), "utf8"),
      );
    }
    await assert.rejects(access(join(packageDir, ".agents")));
    const sourcePlayer = JSON.parse(
      await readFile(join(process.cwd(), "skills", "music-player", "recipes", "playback.json"), "utf8"),
    );
    const expectedSchema = [
      ...sourcePlayer.args
        .map((arg: string) => arg.split(":", 1)[0])
        .filter((arg: string) => arg !== "state_dir"),
      "transport_context",
    ].sort();
    assert.deepEqual(loaded.music.schemaProperties, expectedSchema);
    assert.doesNotMatch(stderr, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/);

    // Only this disposable archive is touched. A broken protected definition cannot
    // borrow a user/Skill file or publish a partial set of canonical tools.
    const { default: load } = await import(pathToFileURL(join(packageDir, "dist/pi-actors/index.js")).href);
    const registered: string[] = [];
    const bootstrap = () => load({
      on() {}, registerCommand() {}, registerMessageRenderer() {},
      registerTool: (tool: { name: string }) => registered.push(tool.name),
    });
    for (const operation of ["register", "spawn", "control", "inspect"]) {
      const file = join(packageDir, "dist/skills/actors/recipes", operation + ".json");
      const original = await readFile(file, "utf8");
      assert.deepEqual(JSON.parse(original).template, { native: operation });
      for (const template of ["echo no", { native: "notify" }, { native: operation === "register" ? "inspect" : "register" }]) {
        await writeFile(file, JSON.stringify({ description: "Wrong source", template }));
        assert.throws(bootstrap, /native|protected core/i);
      }
      await rm(file);
      assert.throws(bootstrap, /protected core/i);
      assert.deepEqual(registered, []);
      await writeFile(file, original);
    }
    bootstrap();
    assert.deepEqual(registered, loaded.tools.slice(0, 8).map((tool: any) => tool.name));
  } finally {
    await removeTreeEventually(root);
  }
});

async function copyInstalledTestFixtures(root: string, packageDir: string, files: readonly string[]): Promise<void> {
  await mkdir(join(root, "fixtures"), { recursive: true });
  for (const file of files) {
    const source = await readFile(join(process.cwd(), "tests", "fixtures", file), "utf8");
    const compiled = source.replace(/"\.\.\/\.\.\/lib\/([a-z0-9-]+)\.ts"/g,
      (_match, name: string) => JSON.stringify(pathToFileURL(join(packageDir, "dist", "lib", name + ".js")).href));
    assert.notEqual(compiled, source, `${file} must exercise the installed library`);
    assert.doesNotMatch(compiled, /\.\.\/\.\.\/lib\//);
    await writeFile(join(root, "fixtures", file), compiled);
  }
}

/** Prepare a fixture-written Run record's directory through the compiled launch claim. */
function claimDistRunDirectory(ownership: any, stateDir: string, run: string): string {
  mkdirSync(dirname(stateDir), { recursive: true });
  ownership.claimFreshDirectRunDirectory(stateDir, run, () => {});
  return stateDir;
}

test("installed dist enforces the same bounded Trace, Control, and inspect contracts", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-installed-bounds-"));
  try {
    const packageDir = await preparePackedPackage(root);
    const { stdout, stderr } = await execFileAsync(process.execPath, ["-e", `
      const { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } = require("node:fs");
      const { join } = require("node:path");
      const { pathToFileURL } = require("node:url");
      const assert = require("node:assert/strict");
      const packageDir = process.argv[1];
      Promise.all(["limits", "runs-controls", "runs-trace", "tools-inspect", "observability", "inspector", "paths", "runs-ownership"].map((name) =>
        import(pathToFileURL(join(packageDir, "dist", "lib", name + ".js")).href))).then(async ([limits, controls, trace, inspect, observability, inspector, paths, ownership]) => {
        const stateRoot = mkdtempSync(join(process.argv[2], "pi-actors-installed-kernel-"));
        const ownerId = "owner-a", run = "installed";
        const stateDir = join(paths.directRunSessionPaths(stateRoot, ownerId).directory, run);
        require("node:fs").mkdirSync(require("node:path").dirname(stateDir), { recursive: true });
        ownership.claimFreshDirectRunDirectory(stateDir, run, () => {});
        const status = { control: ["pause"], ownerId, run, run_instance_id: "generation-a", state_dir: stateDir, pid: process.pid };
        writeFileSync(join(stateDir, "run.json"), JSON.stringify({ ...status, delivery_owner_id: ownerId }));
        for (let index = 0; index <= limits.TRACE_JOURNAL_MAX_EVENTS; index++)
          trace.appendRunTraceEvent(stateDir, { kind: "installed.pressure", data: { index } });
        const summary = trace.appendRunTraceEvent(stateDir, { kind: "installed.summary", summary: "a".repeat(999) + "😀tail" });
        const observed = trace.observeRunTraceJournal(stateDir);
        assert.equal(observed.state, "observed");
        const savedSummary = observed.read.events.slice(-limits.TRACE_EVENT_MAX_READ).find(({ event }) => event.id === summary.id).event.summary;
        for (let index = 0; index < limits.RUN_CONTROL_PENDING_LIMIT; index++)
          controls.appendRunControlInStateDir(stateDir, { action: "pause", input: { index }, run_instance_id: "generation-a" });
        let reason;
        try { controls.appendRunControlInStateDir(stateDir, { action: "pause", run_instance_id: "generation-a" }); }
        catch (error) { reason = error.reason; }
        const read = request => ({ details: inspector.readNamedDirectRunEvidence(stateRoot, ownerId, run, () => true, request) });
        const traceView = read({ view: "trace", source: "runtime" });
        assert.equal(traceView.details.scope, "canonical_journal");
        assert.equal(traceView.details.state, "observed");
        const controlView = read({ view: "control" });
        const sessionDir = join(stateDir, "sessions", "command-001"); mkdirSync(sessionDir, { recursive: true });
        writeFileSync(join(stateDir, "steps.json"), JSON.stringify({ version: 1, run, run_instance_id: status.run_instance_id,
          commands: [{ id: "command-001", session_files: ["sessions/command-001/session.jsonl"] }] }));
        const sessionContent = [
          { type: "session", version: 3, id: "session" },
          { type: "message", id: "u1", parentId: null, message: { role: "user", content: "Review" } },
          { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: "token=HIDDEN_AGENT_SECRET " + "a".repeat(142) + "🌍z" } },
          { type: "message", id: "u2", parentId: "a1", message: { role: "user", content: "Review again" } },
          { type: "message", id: "a2", parentId: "u2", message: { role: "assistant", content: "q".repeat(3998) + "🌍tail" } },
          { type: "message", id: "a3", parentId: "a2", message: { role: "assistant", content: "q".repeat(3998) + String.fromCharCode(0xd83c) + "tail" } },
        ].map((value, index) => JSON.stringify(value.type === "message"
          ? { ...value, timestamp: new Date(Date.UTC(2099, 0, 1, 0, 0, index)).toISOString() }
          : value)).join("\\n");
        writeFileSync(join(sessionDir, "session.jsonl"), sessionContent);
        for (const source of ["all", "agent"]) assert.equal(read({ view: "trace", source }).details, undefined);
        const summaryView = await inspect.createInspectToolDefinition().execute("summary", { run }, undefined, undefined, {
          sessionManager: { getSessionId: () => ownerId },
          readDirectSummary: name => inspector.readNamedDirectRunSummary(stateRoot, ownerId, name, () => true),
        });
        assert.equal(summaryView.details.pending_controls, limits.RUN_CONTROL_PENDING_LIMIT);
        assert.equal(summaryView.details.events.length, 5);
        assert.deepEqual(summaryView.details.actions, ["kill", "pause"]);
        const inspectorList = inspector.observeDirectActorInspectorList(stateRoot, ownerId, () => true);
        const inspectorRow = inspectorList.items.find(item => item.run === run);
        assert.ok(inspectorRow);
        const agentTrace = inspectorList.readTrace(inspectorRow);
        assert.deepEqual(agentTrace.agents, { state: "observed", recorded_files: 1, omitted_files: 0, observed_turns: 3, omitted_turns: 0 });
        const agentRows = agentTrace.items.filter(item => item.source === "agent").map(item => ({ item, selected: agentTrace.readAgentDetail(item) }));
        const referencePaths = Array.from({ length: 16 }, (_, index) => "/tmp/steer-refs/item-" + index + "/" + Array(35).fill("β".repeat(30)).join("/") + "/result.log");
        const steer = observability.formatRunSteerMessage({ attention: "steer", id: "packed-checkpoint", kind: "checkpoint.blocked", level: "warning",
          run: "installed", runInstanceId: "generation-a", stateDir, ts: "2026-01-01T00:00:00.000Z", summary: "Approval required",
          data: { artifacts: Object.fromEntries(referencePaths.slice(0, 8).map((path, index) => [String(index), path])), run_files: referencePaths.slice(8) } });
        const ordinaryPaths = ["/owned/parent/../target", "relative path.log", ...Array.from({ length: 7 }, (_, index) => "/owned/file-" + index + ".log")];
        const attentionDeliveries = { notices: [], followups: [] };
        const attention = { id: "packed-notice", kind: "checkpoint.notice", level: "warning", run: "installed",
          stateDir, summary: "Notice", ts: "2026-01-01T00:00:00.000Z", data: { run_files: [...ordinaryPaths, ordinaryPaths[0], ""] } };
        observability.deliverRunAttentionNotifications([{ ...attention, attention: "notify" }, { ...attention, id: "packed-followup", attention: "followup" }], {
          notify: (text, level) => attentionDeliveries.notices.push({ text, level }), sendFollowUp: message => attentionDeliveries.followups.push(message) });
        console.log(JSON.stringify({ reason, summary: summary.summary, savedSummary, trace: traceView.details.summary, steer, referencePaths, ordinaryPaths, attentionDeliveries,
          agentRows, sessionUnchanged: readFileSync(join(sessionDir, "session.jsonl"), "utf8") === sessionContent,
          control: controlView.details.capacity, controlScope: controlView.details.scope, controlJournal: controlView.details.journal,
          controlShown: controlView.details.requests.length, traceBytes: statSync(join(stateDir, "trace.jsonl")).size,
          controlBytes: statSync(join(stateDir, "controls.jsonl")).size }));
      }).catch((error) => { console.error(error); process.exit(1); });`, packageDir, root]);
    assert.equal(stderr, "");
    const result = JSON.parse(stdout);
    assert.equal(result.reason, "control_backpressure");
    assert.equal(result.summary, "a".repeat(999));
    assert.equal(result.savedSummary, result.summary);
    assert.equal(result.sessionUnchanged, true);
    assert.equal(result.agentRows.length, 3);
    assert.ok(result.agentRows.every(({ item, selected }: any) => item.summary === "Recorded agent turn" && selected.state === "available"));
    assert.doesNotMatch(JSON.stringify(result.agentRows.map(({ item }: any) => item)), /assistantText|userText|session\.jsonl|HIDDEN_AGENT_SECRET/);
    const selectedAt = (second: number) => result.agentRows.find(({ item }: any) => item.ts === new Date(Date.UTC(2099, 0, 1, 0, 0, second)).toISOString()).selected.detail;
    const redacted = selectedAt(2), clipped = selectedAt(4), malformed = selectedAt(5);
    assert.equal(redacted.assistantText, "token=[REDACTED] " + "a".repeat(142) + "🌍z");
    assert.equal(Buffer.from(redacted.assistantText).toString("utf8"), redacted.assistantText);
    assert.equal(clipped.assistantText, "q".repeat(3998) + "🌍");
    assert.deepEqual(clipped.coverage, [{ field: ["assistantText"], state: "clipped", omitted_chars: 4 }]);
    assert.equal(Object.hasOwn(malformed, "assistantText"), false);
    assert.deepEqual(malformed.coverage, [{ field: ["assistantText"], state: "unavailable" }]);
    assert.doesNotMatch(JSON.stringify(result), /HIDDEN_AGENT_SECRET/);
    function attentionView(text: string): { metadata: any; body?: string } {
      const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 4) : -1;
      assert.ok(!text.startsWith("---\n") || end >= 0);
      const document = parseDocument(end < 0 ? text : text.slice(4, end), { uniqueKeys: true });
      assert.deepEqual(document.errors, []);
      const metadata = document.toJS();
      assert.ok(metadata && !Array.isArray(metadata) && typeof metadata === "object");
      return { metadata, ...(end < 0 ? {} : { body: text.slice(end + 5) }) };
    }
    assert.ok(Buffer.byteLength(result.steer) <= 16 * 1024);
    const steer = attentionView(result.steer);
    assert.equal(steer.body, undefined);
    assert.deepEqual(Object.keys(steer.metadata), ["run", "checkpoint", "artifacts", "run_files"]);
    assert.equal(steer.metadata.run, "installed");
    assert.equal(steer.metadata.checkpoint, "Approval required");
    let shownReferences = 0;
    for (const [label, offset] of [["artifacts", 0], ["run_files", 8]] as const) {
      const section = steer.metadata[label];
      assert.ok(Number.isInteger(section.shown) && section.shown >= 0 && section.shown <= 8);
      const paths = result.referencePaths.slice(offset, offset + section.shown);
      assert.deepEqual(section, { shown: paths.length, omitted: 8 - paths.length, total: 8,
        ...(paths.length ? { paths } : {}) });
      shownReferences += paths.length;
    }
    assert.ok(shownReferences > 0 && shownReferences < 16);
    assert.deepEqual(result.attentionDeliveries.notices.map((item: any) => item.level), ["warning", "warning"]);
    assert.equal(result.attentionDeliveries.followups.length, 1);
    const ordinaryFollowup = result.attentionDeliveries.followups[0];
    assert.equal(ordinaryFollowup.customType, "pi-actors-run-trace");
    assert.equal(ordinaryFollowup.display, false);
    assert.equal(ordinaryFollowup.content, result.attentionDeliveries.notices[1].text);
    assert.equal(result.attentionDeliveries.notices[0].text, ordinaryFollowup.content);
    assert.deepEqual(attentionView(ordinaryFollowup.content), { metadata: { run: "installed", checkpoint: "Notice",
      run_files: { shown: 8, omitted: 1, total: 9, paths: result.ordinaryPaths.slice(0, 8) } } });
    assert.match(ordinaryFollowup.details.stateDir, /pi-actors-installed-kernel-/);
    assert.deepEqual(ordinaryFollowup.details, { id: "packed-followup", kind: "checkpoint.notice", level: "warning",
      run: "installed", stateDir: ordinaryFollowup.details.stateDir, summary: "Notice", ts: "2026-01-01T00:00:00.000Z",
      data: { run_files: [...result.ordinaryPaths, result.ordinaryPaths[0], ""] }, attention: "followup" });
    assert.equal(result.trace.history_complete, false);
    assert.equal(result.trace.compacted, true);
    assert.equal(result.control.pending, 64);
    assert.equal(result.control.available, 0);
    assert.equal(result.control.backpressured, true);
    assert.equal(result.controlScope, "recorded_control");
    assert.deepEqual(result.controlJournal, { state: "observed", bytes: result.controlBytes, retained: 64, partial: true });
    assert.equal(result.controlShown, 20);
    assert.ok(result.traceBytes <= 4 * 1024 * 1024);
    assert.ok(result.controlBytes <= 1024 * 1024);
    const { NODE_TEST_CONTEXT: _testContext, ...probeEnv } = process.env;
    const preload = join(root, "test-environment.mjs");
    await cp(join(process.cwd(), "tests", "test-environment.mjs"), preload);
    await copyInstalledTestFixtures(root, packageDir,
      ["trace-tail.ts", "control-records.ts", "runner-completion.ts", "delivery-journal.ts", "run-directory.ts", "flat-launch.ts"]);
    await cp(join(process.cwd(), "tests/fixtures/sdk-runner-settlement.mjs"), join(root, "fixtures/sdk-runner-settlement.mjs"));
    const windows = process.platform === "win32";
    for (const [owner, pattern, total, skips = 0] of [
      ["run-ui-runtime", ".*", 107, windows ? 4 : 0],
      ["observability", ".*", 37],
      ["runs-start", "^Run restart preparation leaves pre-Trace event bytes untouched", 1],
      ["runs-status", "^Accepted natural results derive done/failed status without writes$", 1],
      ["runs-process", "^Windows ", 2],
      ["runs-trace", "^Flat Trace (observation|acknowledgement|teardown)|^Trace history accounts|^Run Trace (preserves retained legacy summary|reads a bounded|reader bounds)", 8],
      ["runs-control-delivery", "Control delivery retains exact transport|Admitted Control failures preserve|Unix FIFO path accepts|A handled Control remains", 4, windows ? 1 : 0],
      ["runs-control", "^Process control revalidates|^A guarded signal|^Process-group (ESRCH|authorization|transport preserves|fallback-code inspection)|^Exact-pid fallback|^Windows process-tree signaling", 10],
      ["runs-index", "^Flat (named slot|discovery|runtime inventory (refuses unsupported filters|reads one checked outcome))|^Direct Run (file navigation|navigation refuses)|^Frozen file navigation", 7, windows ? 1 : 0],
      ["state-readers", "^Bounded JSON observation requires a single link", 1],
      ["runs-ownership", "^Direct (session directory|directory observation)", 3],
      ["runs-retention", ".*", 15],
      ["runs-results", "^Final runner stdout", 1],
      ["runs-artifacts", ".*", 6, windows ? 1 : 0],
      ["runs-outcomes", ".*", 2],
      ["async-runs", "Awaited Control facade preserves|^Synchronous stop preserves|^Flat (launch|teardown evidence|session bootstrap)|^A declaration cannot impersonate|^External review pipeline", 12, process.platform === "linux" ? 0 : 3],
      ["file-state", "Locked file mutation preserves|Atomic replacement preserves|^Pinned file mutation lock|^Atomic writes can stage a long target name", 4],
      ["tools-message", ".*", 16, process.platform === "linux" ? 0 : 2],
      ["tools-spawn", ".*", 2],
      ["tools-local", ".*", 7],
      ["recipe-control", ".*", 6],
      ["registry", ".*", 59],
      ["registration-truth", "^Retained tool closures|^Read-only tail", 2],
      ["runtime", ".*", 17, windows || process.platform === "darwin" ? 1 : 0],
      ["tools-response", ".*", 28],
      ["tools-inspect", ".*", 18],
      ["run-delivery", ".*", 61],
      ["execution", "^Final response selection", 1],
      ["command-templates", "^Command templates omit empty words from native argv even when quoted$", 1],
      ["recipes-context", "^Pi response selection|^Pi Node CLI|^Pi launches inherit only", 3],
      ["tools", "^Inline (Pi print flags reach the child without claiming undeclared receipt policy|drafts promote and run under the same name without using a Recipe usage ledger|spawns in two sessions keep separate drafts when their allocated Run names coincide|spawns with an explicit name replace only the current draft)$", 4, windows ? 1 : 0],
      ["pi", ".*", 4],
      ["runs-controls", "^Run Control (journal distinguishes empty regular files from zero-sized nonregular descriptors|admission fails closed for malformed, stale, and oversized journals)$", 2],
      ["inspector-command", ".*", 1],
      ["inspector-overlay", ".*", 54],
      ["trace-projection", ".*", 12],
      ["session-evidence", ".*", 7],
      ["execution-sessions", ".*", 4],
      ["inspector", ".*", 46, windows ? 1 : 0],
      ["agent-journeys", "^Recipe authoring example |^Unified subagent tool journeys |^actors_tool_register persists imports-based ", 3],
      ["review-swarm-dogfood", ".*", 2, windows ? 2 : 0],
    ] as const) {
      const sourceTest = await readFile(join(process.cwd(), "tests", owner + ".test.ts"), "utf8");
      let replacedImports = 0;
      const compiledTest = sourceTest.replace(/(from\s+|import\()"\.\.\/lib\/([a-z0-9-]+)\.ts"/g, (_match, prefix: string, name: string) => {
        replacedImports += 1;
        return prefix + JSON.stringify(pathToFileURL(join(packageDir, "dist", "lib", name + ".js")).href);
      }).replace(/new URL\("\.\.\/lib\/([a-z0-9-]+)\.ts(\?[a-z0-9_]+)?", import\.meta\.url\)/g, (_match, name: string, query: string = "") => {
        // Preserve owner-test module namespaces while redirecting every production import into the installed package.
        replacedImports += 1;
        return `new URL(${JSON.stringify(pathToFileURL(join(packageDir, "dist", "lib", name + ".js")).href + query)}, import.meta.url)`;
      }).replace(/new URL\("\.\.\/index\.ts", import\.meta\.url\)/g, () =>
        `new URL(${JSON.stringify(pathToFileURL(join(packageDir, "dist", "pi-actors", "index.js")).href)}, import.meta.url)`)
        .replace(/new URL\("\.\.\/scripts\/async-runner\.mjs", import\.meta\.url\)/g, () =>
        `new URL(${JSON.stringify(pathToFileURL(join(packageDir, "scripts", "async-runner.mjs")).href)}, import.meta.url)`)
        .replace(/new URL\("\.\.\/skills\/(actors\/)?", import\.meta\.url\)/g, (_match, subdir = "") =>
          `new URL(${JSON.stringify(pathToFileURL(join(packageDir, "dist", "skills", subdir)).href)}, import.meta.url)`);
      assert.ok(replacedImports > 0);
      assert.doesNotMatch(compiledTest, /new URL\("\.\.\/(?:index\.ts|scripts\/async-runner\.mjs)"/);
      assert.doesNotMatch(compiledTest, /(?:from\s+|import\()"\.\.\/lib\//);
      assert.doesNotMatch(compiledTest, /new URL\("\.\.\/lib\//);
      const probePath = join(root, "compiled-" + owner + ".test.ts");
      await writeFile(probePath, compiledTest);
      const probe = await execFileAsync(process.execPath, ["--import", pathToFileURL(preload).href,
        "--experimental-strip-types", "--test", "--test-reporter=tap", "--test-name-pattern=" + pattern, probePath], { env: probeEnv });
      const counts = Object.fromEntries(["tests", "pass", "fail", "cancelled", "skipped", "todo"].map(key => {
        const match = probe.stdout.match(new RegExp("^# " + key + " (\\d+)\\r?$", "m"));
        assert.ok(match, `${owner}: missing ${key} summary\n${probe.stdout.slice(-2000)}`);
        return [key, Number(match[1])];
      }));
      const diagnostic = `${owner}: ${JSON.stringify(counts)}`;
      assert.equal(counts.tests, total, diagnostic);
      assert.equal(counts.skipped, skips, diagnostic);
      assert.equal(counts.pass, total - skips, diagnostic);
      assert.equal(counts.fail, 0, diagnostic); assert.equal(counts.cancelled, 0, diagnostic); assert.equal(counts.todo, 0, diagnostic);
    }
  } finally {
    await removeTreeEventually(root);
  }
});

test("packed runtime tools preserve dispatch failures without turning partial effects into argument repair", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-packed-runtime-errors-"));
  try {
    const packageDir = await preparePackedPackage(root);
    const { createRuntimeToolDefinition } = await import(pathToFileURL(join(packageDir, "dist/lib/tools-local.js")).href);
    const cfg = { args: ["mode"], argTypes: { mode: { kind: "enum", values: ["check", "fix"] } },
      defaults: { mode: "check" }, description: "Controlled packed boundary", name: "boundary", template: "check {mode}" };
    for (const recipe of [undefined, { template: cfg.template }]) {
      let calls = 0;
      const cause = new Error("original cause");
      const failure = Object.assign(new AggregateError([cause], "Argument mode must remain recorded.", { cause }), { details: { partial_effect: true } });
      const tool = createRuntimeToolDefinition({ ...cfg, ...(recipe ? { recipe } : {}) }, async () => { calls++; throw failure; });
      await assert.rejects(tool.execute("invalid", { mode: "delete" }, undefined, undefined, { cwd: root }), /Invalid arguments[\s\S]*Expected call shape/);
      assert.equal(calls, 0);
      await assert.rejects(tool.execute("dispatch", {}, undefined, undefined, { cwd: root }), (error: unknown) => {
        assert.equal(error, failure); assert.equal(failure.cause, cause); assert.deepEqual(failure.errors, [cause]);
        assert.deepEqual(failure.details, { partial_effect: true }); return true;
      });
      assert.equal(calls, 1);
    }
    let effects = 0;
    const partial = createRuntimeToolDefinition({ ...cfg, args: ["mode", "missing"], template: ["check {mode}", "check {missing}"] },
      async () => { effects++; return { stdout: "ok", stderr: "", code: 0, killed: false }; });
    await assert.rejects(partial.execute("partial", {}, undefined, undefined, { cwd: root }), (error: Error) => {
      assert.match(error.message, /Missing command template value: missing/);
      assert.doesNotMatch(error.message, /Invalid arguments|Expected call shape/); return true;
    });
    assert.equal(effects, 1);
    const failure = new Error("Missing launch value: observer", { cause: new Error("launcher fault") });
    let reads = 0;
    const asyncTool = createRuntimeToolDefinition({ ...cfg, recipe: { async: true, template: cfg.template } },
      async () => { throw new Error("No synchronous executor expected"); });
    const ctx = { cwd: root, get launchRun(): never { reads++; throw failure; } };
    await assert.rejects(asyncTool.execute("invalid", { mode: "delete" }, undefined, undefined, ctx), /Invalid arguments[\s\S]*Expected call shape/);
    assert.equal(reads, 0);
    await assert.rejects(asyncTool.execute("launch", {}, undefined, undefined, ctx), (error: unknown) => error === failure);
    assert.equal(reads, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("packed Control refusals and age cleanup share the compiled owners", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-packed-cleanup-"));
  let verified = false;
  try {
    const packageDir = await preparePackedPackage(root);
    const retention = await import(pathToFileURL(join(packageDir, "dist/lib/runs-retention.js")).href);
    const message = await import(pathToFileURL(join(packageDir, "dist/lib/tools-message.js")).href);
    assert.equal(message.compactControlResult({ target: "run:demo", action: "kill" }, { stopped: true, killed: true }),
      '\n---\nrun: "demo"\naction: "kill"\nresult: "kill attempted"\ntermination: "unconfirmed"\nnext:\n  tool: "actors_inspect"\n  run: "demo"\n---');
    const publicControl = message.createControlToolDefinition();
    await assert.rejects(publicControl.execute("packed-control-copy", { target: "runtime", action: "review.retry" }, undefined, undefined, {}),
      /Control actuation unavailable in isolated flat mode/);
    const ownership = await import(pathToFileURL(join(packageDir, "dist/lib/runs-ownership.js")).href);
    const asyncRuns = await import(pathToFileURL(join(packageDir, "dist/lib/async-runs.js")).href);
    const paths = await import(pathToFileURL(join(packageDir, "dist/lib/paths.js")).href);
    const responses = await import(pathToFileURL(join(packageDir, "dist/lib/tools-response.js")).href);
    const directLocations = { state: "available", run: "demo", run_instance_id: "generation-A", directory: "/controlled/demo", files: [] };
    const directLaunch = responses.compactAsyncRunStatus({ run: "demo", status: "running", launch_kind: "spawn", reused: true, file_navigation: directLocations });
    assert.match(directLaunch, /existing Run reused/);
    assert.ok(directLaunch.startsWith("\n---\n") && directLaunch.endsWith("\n---"));
    const directLaunchDocument = parseDocument(directLaunch.slice(5, -3), { version: "1.2", schema: "core", uniqueKeys: true });
    assert.deepEqual(directLaunchDocument.errors, []);
    assert.deepEqual(directLaunchDocument.toJS().run_files, { directory: directLocations.directory });
    assert.equal(Object.hasOwn(directLaunchDocument.toJS(), "launch_kind"), false);
    assert.doesNotMatch(directLaunch, /file_investigation:|^next:/m);
    for (const action of ["kill"]) for (const change of ["owner", "generation"]) {
      const run = `packed-scope-${randomUUID()}`;
      const stateDir = join(paths.getRunStateRoot(), "owner-A", run);
      claimDistRunDirectory(ownership, stateDir, run);
      await writeFile(join(stateDir, "run.json"), JSON.stringify({ run, state_dir: stateDir, pid: 0,
        ownerId: change === "owner" ? "owner-B" : "owner-A",
        run_instance_id: change === "generation" ? "generation-B" : "generation-A",
        values: { token: "FOREIGN_PACKED_VALUE" } }));
      await writeFile(join(stateDir, "result.json"), JSON.stringify({ code: 0, completedAt: new Date().toISOString() }));
      const before = await readFile(join(stateDir, "run.json"));
      try {
        const tool = message.createControlToolDefinition();
        const context = { sessionManager: { getSessionId: () => "owner-A" },
          directControlTarget: () => ({ stateDir, status: { run, state_dir: stateDir, ownerId: "owner-A", run_instance_id: "generation-A" } }) };
        for (const verbose of [false, true]) {
          const response = await tool.execute("scoped-refusal", { target: `run:${run}`, action, verbose }, undefined, undefined, context);
          assert.equal(Object.hasOwn(response.details.result, "status"), false);
          assert.equal(response.details.result.killed, false);
          assert.equal(response.details.result.reason, change === "owner" ? "ownership changed" : "run generation changed");
          assert.doesNotMatch(JSON.stringify(response), /FOREIGN_PACKED_VALUE|owner-B|generation-B/);
        }
        assert.deepEqual(await readFile(join(stateDir, "run.json")), before);
      } finally { await rm(stateDir, { recursive: true, force: true }); }
    }
    for (const name of ["retainRun", "archiveTerminalRun", "pruneTerminalRun", "archiveRun", "pruneRun"]) {
      assert.equal(Object.hasOwn(retention, name), false);
      assert.equal(Object.hasOwn(asyncRuns, name), false);
    }
    assert.equal(retention.RUN_MAX_AGE_MS, 28 * 24 * 60 * 60 * 1000);
    const flat = join(root, "controlled-sessions"), expired = paths.directRunSessionPaths(flat, "owner-A").directory;
    const finished = claimDistRunDirectory(ownership, join(expired, "old-0"), "old-0");
    await writeFile(join(finished, "run.json"), JSON.stringify({ run: "old-0", run_instance_id: "generation-A", ownerId: "owner-A", state_dir: finished, pid: 0 }));
    const later = (days: number) => ({ now: Date.now() + days * 24 * 60 * 60 * 1000 });
    assert.deepEqual(retention.cleanupExpiredRuns(flat, "current", later(27)), { runs: 0, sessions: 0 });
    assert.deepEqual(retention.cleanupExpiredRuns(flat, "current", later(29)), { runs: 1, sessions: 1 });
    await assert.rejects(access(expired), /ENOENT/);
    verified = true;
  } finally {
    if (verified) await rm(root, { recursive: true, force: true });
    else console.error(`Packed cleanup fixture failed; retaining state: ${root}`);
  }
});

test("standalone and kit-pointer packages load with host-provided SDK and no local Pi peers", async () => {
  const sdkEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
  for (const packed of [false, true]) for (const kit of [false, true]) {
    const root = await mkdtemp(join(tmpdir(), "pi-actors-host-sdk-"));
    let verified = false, capturedPid: number | undefined;
    try {
      const packageRoot = kit ? join(root, "node_modules", "@llblab", "pi-kit") : root;
      const packageDir = packed ? await preparePackedPackage(packageRoot, false) : await prepareInstalledPackage(packageRoot, false);
      const manifest = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
      let entry = join(packageDir, manifest.pi.extensions[0]);
      if (kit) {
        entry = join(packageRoot, "extensions", "pi-actors", "index.js");
        await mkdir(dirname(entry), { recursive: true });
        await writeFile(join(packageRoot, "package.json"), JSON.stringify({ type: "module" }));
        await writeFile(entry, 'export { default } from "../../node_modules/@llblab/pi-actors/dist/pi-actors/index.js";\n');
      }
      const agentDir = join(root, "agent"); await mkdir(agentDir);
      const execution = execFileAsync(process.execPath, ["--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { createRequire } from "node:module";
        import { pathToFileURL } from "node:url";
        import { join } from "node:path";
        const [packageDir, entry, sdkEntry] = process.argv.slice(1);
        const contextUrl = pathToFileURL(join(packageDir, "dist/lib/recipes-context.js"));
        assert.throws(() => createRequire(contextUrl).resolve("@earendil-works/pi-coding-agent"),
          { code: "MODULE_NOT_FOUND" }, "Fixture must not resolve a local SDK through any parent");
        const context = await import(contextUrl.href);
        assert.equal(context.piPrintResponseMode("pi", ["-p", "answer"]), "text");
        assert.equal(context.piPrintResponseMode(process.execPath, [join(packageDir, "cli.js"), "-p", "answer"]), undefined);
        assert.deepEqual(context.attachPiSessionDir(process.execPath, ["unrelated.js", "-p", "answer"], "/sessions").args,
          ["unrelated.js", "-p", "answer"]);
        const { DefaultResourceLoader, SettingsManager } = await import(sdkEntry);
        const loader = new DefaultResourceLoader({ cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR,
          settingsManager: SettingsManager.inMemory(), noExtensions: true, additionalExtensionPaths: [entry],
          noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
        await loader.reload();
        const loaded = loader.getExtensions();
        assert.deepEqual(loaded.errors, []);
        assert.equal(loaded.extensions.length, 1);
        const names = [...loaded.extensions[0].tools.keys()];
        for (const name of ["actors_tool_register", "actors_spawn", "actors_control_apply", "actors_inspect"])
          assert.ok(names.includes(name), "Missing registered tool: " + name);
        console.log(JSON.stringify({ loaded: true, names }));
      `, packageDir, entry, sdkEntry], {
        cwd: root,
        env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
        timeout: 30_000,
      });
      capturedPid = execution.child.pid;
      const { stdout, stderr } = await execution;
      assert.ok(capturedPid && Number.isSafeInteger(capturedPid) && capturedPid > 0, "Original fixture child PID is required");
      assert.equal(stderr, "");
      assert.equal(JSON.parse(stdout).loaded, true);
      verified = true;
    } finally {
      if (verified) {
        assertFreshFixtureRunnerAbsence([{ pid: capturedPid! }], root);
        await rm(root, { recursive: true, force: true });
      } else console.error(`Host SDK fixture failed; retaining state: ${root}`);
    }
  }
});

test("installed extension entrypoint imports compiled dist runtime", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-installed-entry-"));
  try {
    const packageDir = await prepareInstalledPackage(root);
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      "-e",
      `const { readFileSync } = require("node:fs");
       const { join } = require("node:path");
       const { pathToFileURL } = require("node:url");
       const packageDir = process.argv[1];
       const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
       const entry = join(packageDir, pkg.pi.extensions[0]);
       import(pathToFileURL(entry).href).then((mod) => {
         if (typeof mod.default !== "function") throw new Error("extension default export missing");
         console.log("installed extension ok");
       }).catch((error) => {
         console.error(error.code || error.name, error.message);
         process.exit(1);
       });`,
      packageDir,
    ]);
    assert.match(stdout, /installed extension ok/);
    assert.doesNotMatch(stderr, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("music-player direct control rejects a terminal Run before journal admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-music-control-"));
  const stateDir = join(root, "music");
  try {
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, "run.json"),
      JSON.stringify({ run: "music", run_instance_id: "generation-a" }),
    );
    await writeFile(
      join(stateDir, "result.json"),
      JSON.stringify({ code: 0, completedAt: new Date().toISOString() }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [
        join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"),
        "next",
        stateDir,
      ]),
      /Run playback is not active/,
    );
    assert.equal(await readTextIfExists(join(stateDir, "controls.jsonl")), "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("music-player ships a capability-owned optional Generative App", async () => {
  const adapter = join(
    process.cwd(),
    "skills",
    "music-player",
    "genapps",
    "music-player.mjs",
  );
  await execFileAsync(process.execPath, ["--check", adapter]);
  const source = await readFile(adapter, "utf8");
  assert.doesNotMatch(source, /pi-telegram|pi-actors|run\.json|controls\.jsonl/);
  assert.match(source, /playback\.mjs/);
  assert.match(source, /actor_available/);
  assert.match(source, /export async function play[\s\S]*apply\("resume", context\)/);
  assert.match(source, /\[0, 15, 30, 45, 60, 75, 90\]/);
});

test("music-player standalone service uses only the neutral playback protocol", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-music-standalone-"));
  const stateDir = join(root, "music");
  const source = join(root, "silence.wav");
  const fakePlayer = join(root, process.platform === "win32" ? "ffplay.exe" : "ffplay");
  await mkdir(stateDir, { recursive: true });
  await writeFile(source, "audio fixture", "utf8");
  if (process.platform === "win32") {
    const sourceFile = join(root, "fake-player.cs");
    await writeFile(
      sourceFile,
      "using System.Threading; public class Program { public static void Main(string[] args) { Thread.Sleep(30000); } }\n",
      "utf8",
    );
    await execFileAsync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      `Add-Type -Path '${sourceFile.replaceAll("'", "''")}' -OutputAssembly '${fakePlayer.replaceAll("'", "''")}' -OutputType ConsoleApplication`,
    ]);
  } else {
    await writeFile(fakePlayer, "#!/bin/sh\nexec sleep 30\n", "utf8");
    await chmod(fakePlayer, 0o755);
  }
  const service = join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs");
  const client = join(root, "playback.mjs");
  await cp(service, client);
  const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ""}` };
  await assert.rejects(
    execFileAsync(process.execPath, [client, "control", stateDir, "start"], { env }),
    /unsupported command: start/,
  );
  const child = spawn(
    process.execPath,
    [client, "serve", source, "false", "70", "ffplay", stateDir],
    { env, stdio: ["ignore", "pipe", "pipe"] },
  );
  try {
    await waitForText(join(stateDir, "playback-endpoint.json"), /service_instance_id/);
    const endpointPath = join(stateDir, "playback-endpoint.json");
    const endpoint = await readFile(endpointPath, "utf8");
    await writeFile(endpointPath, JSON.stringify({ ...JSON.parse(endpoint), service_instance_id: "stale" }));
    await assert.rejects(
      execFileAsync(process.execPath, [client, "control", stateDir, "pause"], { env }),
      /invalid playback protocol command/,
    );
    await writeFile(endpointPath, endpoint);
    await assert.rejects(
      execFileAsync(process.execPath, [client, "control", stateDir, "volume", "101"], { env }),
      /percent/,
    );
    await execFileAsync(process.execPath, [client, "control", stateDir, "pause"], { env });
    const paused = JSON.parse(
      (await execFileAsync(process.execPath, [client, "status", stateDir], { env })).stdout,
    );
    assert.equal(paused.state, "paused");
    await execFileAsync(process.execPath, [client, "control", stateDir, "play"], { env });
    await execFileAsync(process.execPath, [client, "stop", stateDir], { env });
    const code = await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("standalone playback did not stop")), 5000),
      ),
    ]);
    assert.equal(code, 0);
    assert.equal(await readTextIfExists(join(stateDir, "run.json")), "");
    assert.equal(await readTextIfExists(join(stateDir, "controls.jsonl")), "");
    assert.equal(await readTextIfExists(join(stateDir, "trace.jsonl")), "");
    assert.equal(await readTextIfExists(join(stateDir, "endpoint.json")), "");

    const standalone = spawn(
      process.execPath,
      [client, "serve", source, "false", "70", "ffplay", stateDir],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    await waitForText(
      join(stateDir, "playback-endpoint.json"),
      /"owner_mode": "standalone"/,
    );
    await writeFile(
      join(stateDir, "run.json"),
      JSON.stringify({ run: "music-player", run_instance_id: "generation-a" }),
    );
    await assert.rejects(
      execFileAsync(process.execPath, [
        service,
        "play",
        source,
        "false",
        "70",
        "ffplay",
        stateDir,
      ], { env }),
      /standalone playback service already owns state/,
    );
    await execFileAsync(process.execPath, [client, "stop", stateDir], { env });
    await new Promise((resolve) => standalone.once("exit", resolve));
    const filesBeforeStatus = (await readdir(stateDir)).sort();
    const stopped = JSON.parse((await execFileAsync(process.execPath,
      [client, "control", stateDir, "status"], { env })).stdout);
    assert.equal(stopped.state, "stopped");
    assert.equal(stopped.actor_available, false);
    assert.deepEqual((await readdir(stateDir)).sort(), filesBeforeStatus);
    await assert.rejects(
      execFileAsync(process.execPath, [client, "control", stateDir, "resume"], { env }),
      /Run playback is not active/,
    );
    assert.equal(await readTextIfExists(join(stateDir, "controls.jsonl")), "");
    assert.equal(await readTextIfExists(join(stateDir, "trace.jsonl")), "");
  } finally {
    child.kill("SIGKILL");
    await removeTreeEventually(root);
  }
});

test("music-player checkpoints and resumes its resolved playlist index", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-music-checkpoint-"));
  const stateDir = join(root, "music");
  const sourceDir = join(root, "source");
  const fakePlayer = join(root, process.platform === "win32" ? "ffplay.exe" : "ffplay");
  await mkdir(stateDir, { recursive: true });
  await mkdir(sourceDir, { recursive: true });
  await writeFile(join(stateDir, "run.json"), JSON.stringify({ run: "music-player", run_instance_id: "generation-a" }));
  await writeFile(join(sourceDir, "one.wav"), "one");
  await writeFile(join(sourceDir, "two.wav"), "two");
  if (process.platform === "win32") {
    const sourceFile = join(root, "fake-player.cs");
    await writeFile(sourceFile, "public class Program { public static void Main(string[] args) {} }\n");
    await execFileAsync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-Command",
      `Add-Type -Path '${sourceFile.replaceAll("'", "''")}' -OutputAssembly '${fakePlayer.replaceAll("'", "''")}' -OutputType ConsoleApplication`,
    ]);
  } else {
    await writeFile(fakePlayer, "#!/bin/sh\nexit 0\n");
    await chmod(fakePlayer, 0o755);
  }
  const args = [
    join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"),
    "play", sourceDir, "false", "70", "ffplay", stateDir,
  ];
  const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ""}` };
  try {
    await execFileAsync(process.execPath, args, { env });
    const checkpoint = JSON.parse(await readFile(join(stateDir, "playback.json"), "utf8"));
    assert.equal(checkpoint.source, sourceDir);
    assert.equal(checkpoint.tracks.length, 2);
    assert.equal(checkpoint.index, 1);
    assert.equal(checkpoint.volume, 70);
    const resumed = await execFileAsync(process.execPath, args, { env });
    assert.match(resumed.stderr, /checkpoint=resumed start_index=1/);
    await writeFile(join(stateDir, "playback.json"), "{truncated", "utf8");
    const recovered = await execFileAsync(process.execPath, args, { env });
    assert.match(recovered.stderr, /checkpoint_recovery=invalid-json/);
    assert.match(recovered.stderr, /checkpoint=recovered start_index=0/);
    assert.match(
      await readFile(join(stateDir, "trace.jsonl"), "utf8"),
      /"kind":"player\.checkpoint-recovered"/,
    );
    const invalidIndexCheckpoint = JSON.parse(
      await readFile(join(stateDir, "playback.json"), "utf8"),
    );
    invalidIndexCheckpoint.index = "not-an-index";
    await writeFile(
      join(stateDir, "playback.json"),
      JSON.stringify(invalidIndexCheckpoint),
      "utf8",
    );
    const invalidIndex = await execFileAsync(process.execPath, args, { env });
    assert.match(invalidIndex.stderr, /checkpoint_recovery=invalid-shape/);
    assert.match(invalidIndex.stderr, /checkpoint=recovered start_index=0/);
    const status = JSON.parse((await execFileAsync(process.execPath, [args[0], "status", stateDir])).stdout);
    assert.equal(status.state, "stopped");
    assert.equal(status.volume, 70);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("music-player restores a paused checkpoint without resuming intent", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX signal fixture");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "pi-actors-music-paused-"));
  const stateDir = join(root, "music");
  const source = join(root, "track.wav");
  const fakePlayer = join(root, "ffplay");
  await mkdir(stateDir, { recursive: true });
  await writeFile(source, "audio fixture");
  await writeFile(fakePlayer, "#!/bin/sh\nexec sleep 30\n");
  await chmod(fakePlayer, 0o755);
  await writeFile(
    join(stateDir, "run.json"),
    JSON.stringify({ run: "music-player", run_instance_id: "generation-a" }),
  );
  const args = [
    join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"),
    "play", source, "true", "70", "ffplay", stateDir,
  ];
  const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ""}` };
  const first = spawn(process.execPath, args, { env, stdio: "ignore" });
  let second: ReturnType<typeof spawn> | undefined;
  try {
    await waitForText(join(stateDir, "player.json"), /"state":"playing"/);
    await deliverRunControl("music-player", stateDir, {
      action: "pause",
      run_instance_id: "generation-a",
    });
    const paused = JSON.parse(
      await waitForText(join(stateDir, "player.json"), /"state":"paused"/),
    );
    const pausedCheckpoint = JSON.parse(
      await waitForText(join(stateDir, "playback.json"), /"state":\s*"paused"/),
    );
    assert.equal(pausedCheckpoint.state, "paused");
    first.kill("SIGKILL");
    process.kill(Number(paused.pid), "SIGKILL");
    await new Promise((resolve) => first.once("exit", resolve));
    second = spawn(process.execPath, args, { env, stdio: "ignore" });
    const deadline = Date.now() + 5000;
    let restored: { state?: string } | undefined;
    while (Date.now() < deadline) {
      const text = await readTextIfExists(join(stateDir, "player.json"));
      if (text) {
        const candidate = JSON.parse(text);
        if (candidate.state === "paused" && candidate.pid !== paused.pid) {
          restored = candidate;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(restored?.state, "paused");
  } finally {
    first.kill("SIGKILL");
    second?.kill("SIGTERM");
    await removeTreeEventually(root);
  }
});

test("music-player binds and serves sockets when the state directory exceeds the Unix address limit", async (t) => {
  if (process.platform === "win32") {
    t.skip("Unix socket address limit");
    return;
  }
  const root = await mkdtemp(join(tmpdir(), "pi-actors-music-long-"));
  // A long home directory or Run name can exceed the limit even with a short session directory.
  const stateDir = join(root, "long-".repeat(20), "music-player-0");
  const source = join(root, "track.wav");
  const fakePlayer = join(root, "ffplay");
  await mkdir(stateDir, { recursive: true });
  await writeFile(source, "audio fixture");
  await writeFile(fakePlayer, "#!/bin/sh\nexec sleep 30\n");
  await chmod(fakePlayer, 0o755);
  await writeFile(
    join(stateDir, "run.json"),
    JSON.stringify({ run: "music-player-0", run_instance_id: "generation-a" }),
  );
  assert.ok(Buffer.byteLength(join(stateDir, "control.sock")) > 107);
  const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ""}` };
  const child = spawn(process.execPath, [
    join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"),
    "play", source, "true", "70", "ffplay", stateDir,
  ], { env, stdio: "ignore" });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  try {
    const sockets: string[] = [];
    for (const name of ["endpoint.json", "playback-endpoint.json"]) {
      const endpoint = JSON.parse(await waitForText(join(stateDir, name), /"path"/));
      assert.ok(Buffer.byteLength(endpoint.path) <= 103, endpoint.path);
      assert.equal((await stat(dirname(endpoint.path))).mode & 0o077, 0, "private socket directory");
      sockets.push(endpoint.path);
    }
    await waitForText(join(stateDir, "player.json"), /"state":"playing"/);
    await deliverRunControl("music-player-0", stateDir, { action: "pause", run_instance_id: "generation-a" });
    await waitForText(join(stateDir, "player.json"), /"state":"paused"/);
    await deliverRunControl("music-player-0", stateDir, { action: "stop", run_instance_id: "generation-a" });
    assert.equal(await exited, 0);
    for (const path of sockets) await assert.rejects(stat(dirname(path)), { code: "ENOENT" });
  } finally {
    child.kill("SIGKILL");
    await removeTreeEventually(root);
  }
});

test("music-player consumes publicly delivered Controls", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-music-delivery-"));
  const stateDir = join(root, "music");
  const source = join(root, "silence.wav");
  const fakePlayer = join(root, process.platform === "win32" ? "ffplay.exe" : "ffplay");
  const fakeWpctl = join(root, "wpctl");
  const fakeFfprobe = join(root, "ffprobe");
  const playerLog = join(root, "ffplay.log");
  const wpctlLog = join(root, "wpctl.log");
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "run.json"),
    JSON.stringify({ run: "music", run_instance_id: "generation-a" }),
  );
  await writeFile(source, "audio fixture", "utf8");
  if (process.platform === "win32") {
    const sourceFile = join(root, "fake-player.cs");
    await writeFile(
      sourceFile,
      "using System; using System.Threading; public class Program { public static void Main(string[] args) { Thread.Sleep(30000); } }\n",
      "utf8",
    );
    const quotedSource = sourceFile.replaceAll("'", "''");
    const quotedPlayer = fakePlayer.replaceAll("'", "''");
    await execFileAsync("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `Add-Type -Path '${quotedSource}' -OutputAssembly '${quotedPlayer}' -OutputType ConsoleApplication`,
    ]);
  } else {
    await writeFile(
      fakePlayer,
      "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$FFPLAY_LOG_FILE\"\nexec sleep 30\n",
      "utf8",
    );
    await chmod(fakePlayer, 0o755);
    await writeFile(fakeFfprobe, "#!/bin/sh\nprintf '100\\n'\n", "utf8");
    await chmod(fakeFfprobe, 0o755);
    await writeFile(
      fakeWpctl,
      `#!/bin/sh
case "$1:$2" in
  status:-n) printf 'Audio\\n └─ Streams:\\n        88. ffplay\\n\\nVideo\\n' ;;
  inspect:88) printf '  * client.id = "99"\\n  * media.class = "Stream/Output/Audio"\\n' ;;
  inspect:99) printf '    application.process.id = "%s"\\n' "$(cat "$WPCTL_PID_FILE")" ;;
  set-volume:88)
    # Keep backend completion observably later than the player status update.
    sleep 0.1
    printf '%s %s\\n' "$2" "$3" >> "$WPCTL_LOG_FILE" ;;
  *) exit 1 ;;
esac
`,
      "utf8",
    );
    await chmod(fakeWpctl, 0o755);
  }
  let playbackPid: number | undefined;
  const playbackPids = new Set<number>();
  let childOutput = "";
  const child = spawn(
    process.execPath,
    [join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"), "play", source, "false", "70", "ffplay", stateDir],
    {
      env: {
        ...process.env,
        FFPLAY_LOG_FILE: playerLog,
        PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
        WPCTL_LOG_FILE: wpctlLog,
        WPCTL_PID_FILE: join(stateDir, "current.pid"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const birth = observeFixtureBirth(child), errors: unknown[] = [];
  let closedAt: number | undefined;
  child.once("close", () => { closedAt = performance.now(); });
  const waitClosed = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([birth.closed, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`music-player close unproven; retaining state: ${root}`)), 5000);
      })]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  };
  child.stdout.on("data", (chunk) => { childOutput += String(chunk); });
  child.stderr.on("data", (chunk) => { childOutput += String(chunk); });
  try {
    await waitForText(join(stateDir, "endpoint.json"), /run_instance_id/);
    const actorEndpoint = JSON.parse(await readFile(join(stateDir, "endpoint.json"), "utf8"));
    assert.equal(actorEndpoint.readiness, "listener_open_v1");
    assert.equal(new Date(actorEndpoint.ready_at).toISOString(), actorEndpoint.ready_at);
    await waitForText(join(stateDir, "playback-endpoint.json"), /service_instance_id/);
    await waitForText(join(stateDir, "player.json"), /"state":"playing"/);
    await assert.rejects(
      execFileAsync(process.execPath, [
        join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"),
        "serve",
        source,
        "false",
        "70",
        "ffplay",
        stateDir,
      ], { env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ""}` } }),
      /active playback service already owns state/,
    );
    const initialPlayerState = JSON.parse(
      await waitForText(
        join(stateDir, "player.json"),
        /"pid":"\d+","updated_at":"[^"]+"}\s*$/,
      ),
    );
    playbackPid = Number(initialPlayerState.pid);
    playbackPids.add(playbackPid);
    const controlsBeforeClient = await readTextIfExists(join(stateDir, "controls.jsonl"));
    const client = join(
      process.cwd(),
      "skills",
      "music-player",
      "scripts",
      "playback.mjs",
    );
    const app = await import(pathToFileURL(join(process.cwd(), "skills", "music-player", "genapps", "music-player.mjs")).href);
    const run = async ({ command, args, cwd, timeoutMs }: {
      command: string; args: string[]; cwd: string; timeoutMs: number;
    }) => {
      assert.equal(args[0], client);
      assert.equal(args[1], "control");
      assert.equal(args[2], stateDir);
      const result = await execFileAsync(command, args, {
        cwd, timeout: timeoutMs,
        env: {
          ...process.env,
          PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
          WPCTL_LOG_FILE: wpctlLog,
          WPCTL_PID_FILE: join(stateDir, "current.pid"),
        },
      });
      return { code: 0, ...result };
    };
    const initialView = await app.init({ argument: { control: client, stateDir, node: process.execPath }, run });
    assert.equal(initialView.state.playback.actorAvailable, true);
    const volumeView = await app.volume({ argument: 62, state: initialView.state, run });
    assert.equal(volumeView.state.playback.volume, 62);
    const clientVolumeState = JSON.parse(
      await waitForText(join(stateDir, "player.json"), /"volume":62/),
    );
    if (process.platform === "win32") {
      playbackPids.add(Number(clientVolumeState.pid));
    }
    const controlsAfterClient = await readTextIfExists(join(stateDir, "controls.jsonl"));
    assert.notEqual(controlsAfterClient, controlsBeforeClient);
    assert.match(controlsAfterClient, /"action":"volume".*"percent":62.*"status":"handled"/);
    const clientStatus = JSON.parse(
      (await execFileAsync(process.execPath, [client, "status", stateDir])).stdout,
    );
    assert.equal(clientStatus.volume, 62);
    if (process.platform === "win32") {
      assert.equal(clientStatus.progress_percent, null);
    } else {
      assert.equal(Number.isInteger(clientStatus.progress_percent), true);
    }
    const volumeControl = await deliverRunControl("music", stateDir, {
      action: "volume",
      input: { percent: 63 },
      run_instance_id: "generation-a",
    });
    assert.match(String(volumeControl.control_id), /^[0-9a-f-]+$/);
    await waitForText(
      join(stateDir, "controls.jsonl"),
      new RegExp(`"id":"${volumeControl.control_id}".*"status":"handled"`),
    );
    const volumeState = JSON.parse(
      await waitForText(
        join(stateDir, "player.json"),
        /"volume":63.*"updated_at":"[^"]+"}\s*$/,
      ),
    );
    if (process.platform === "linux") {
      assert.equal(Number(volumeState.pid), playbackPid);
      assert.equal(await readFile(wpctlLog, "utf8"), "88 62%\n88 63%\n");
    } else {
      playbackPid = Number(volumeState.pid);
      playbackPids.add(playbackPid);
    }
    await deliverRunControl("music", stateDir, {
      action: "volume",
      input: { percent: 101 },
      run_instance_id: "generation-a",
    });
    await waitForText(
      join(stateDir, "controls.jsonl"),
      /"action":"volume".*"percent":101.*"status":"failed"/,
    );
    if (process.platform !== "win32") {
      await deliverRunControl("music", stateDir, {
        action: "seek",
        input: { percent: 40 },
        run_instance_id: "generation-a",
      });
      await waitForText(
        join(stateDir, "controls.jsonl"),
        /"action":"seek".*"status":"handled"/,
      );
      const seekState = JSON.parse(
        await waitForText(
          join(stateDir, "player.json"),
          /"seek_percent":40.*"pid":"\d+","updated_at":"[^"]+"}\s*$/,
        ),
      );
      assert.notEqual(Number(seekState.pid), playbackPid);
      await waitForText(playerLog, /-ss 40/);
      playbackPid = Number(seekState.pid);
    }
    await execFileAsync(process.execPath, [
      join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"),
      "pause",
      stateDir,
    ]);
    try {
      await waitForText(join(stateDir, "controls.jsonl"), /"action":"pause".*"status":"handled"/);
    } catch (error) {
      const controls = await readTextIfExists(join(stateDir, "controls.jsonl"));
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; ` +
        `child_exit=${child.exitCode ?? "running"}; child_signal=${child.signalCode ?? "none"}; ` +
        `controls=${JSON.stringify(controls.slice(-2000))}; output=${JSON.stringify(childOutput.slice(-2000))}`,
      );
    }
    const pausedStatus = JSON.parse((await execFileAsync(process.execPath, [
      join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"),
      "status",
      stateDir,
    ])).stdout);
    assert.equal(pausedStatus.state, "paused");
    if (process.platform === "win32") {
      assert.equal(pausedStatus.progress_percent, null);
    } else {
      assert.equal(Number.isInteger(pausedStatus.progress_percent), true);
      assert.ok(pausedStatus.progress_percent >= 0 && pausedStatus.progress_percent <= 100);
    }
    await execFileAsync(process.execPath, [
      join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"),
      "volume",
      stateDir,
      "57",
    ]);
    await waitForText(
      join(stateDir, "controls.jsonl"),
      /"action":"volume".*"percent":57.*"status":"handled"/,
    );
    await waitForText(
      join(stateDir, "player.json"),
      /"state":"paused".*"volume":57.*"updated_at":"[^"]+"}\s*$/,
    );
    const controlsBeforeInvalidVolume = await readFile(
      join(stateDir, "controls.jsonl"),
      "utf8",
    );
    await assert.rejects(
      execFileAsync(process.execPath, [
        join(process.cwd(), "skills", "music-player", "scripts", "playback.mjs"),
        "volume",
        stateDir,
        "101",
      ]),
      /volume percent must be an integer 0\.\.100/,
    );
    assert.equal(
      await readFile(join(stateDir, "controls.jsonl"), "utf8"),
      controlsBeforeInvalidVolume,
    );
    const action = process.platform === "win32" ? "status" : "stop";
    const stopStartedAt = performance.now();
    await deliverRunControl("music", stateDir, {
      action,
      run_instance_id: "generation-a",
    });
    // Force close-before-ACK-observation: retained birth evidence must survive a late reader.
    if (process.platform !== "win32") await waitClosed();
    try {
      await waitForText(join(stateDir, "controls.jsonl"), new RegExp(`"action":"${action}".*"status":"handled"`));
    } catch (error) {
      const controls = await readTextIfExists(join(stateDir, "controls.jsonl"));
      throw new Error(
        `${error instanceof Error ? error.message : String(error)}; ` +
        `child_exit=${child.exitCode ?? "running"}; child_signal=${child.signalCode ?? "none"}; ` +
        `controls=${JSON.stringify(controls.slice(-2000))}; output=${JSON.stringify(childOutput.slice(-2000))}`,
      );
    }
    if (process.platform === "win32") {
      child.kill("SIGTERM");
    } else {
      assert.deepEqual(birth.close, { code: 0, signal: null });
      assert.ok(closedAt !== undefined && closedAt >= stopStartedAt && closedAt - stopStartedAt < 2500,
        "music-player stop must beat natural fixture exit");
    }
    const controls = (await readFile(join(stateDir, "controls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const pauseControl = controls.find((control) => control.action === "pause");
    assert.equal(pauseControl?.status, "handled");
    assert.equal(Object.hasOwn(pauseControl ?? {}, "delivered_at"), false);
    const seekControl = controls.find((control) => control.action === "seek");
    if (process.platform !== "win32") {
      assert.deepEqual(seekControl?.input, { percent: 40 });
      assert.equal(seekControl?.status, "handled");
    }
    const volumeControls = controls.filter((control) => control.action === "volume");
    assert.deepEqual(volumeControls.map((control) => control.input), [
      { percent: 62 },
      { percent: 63 },
      { percent: 101 },
      { percent: 57 },
    ]);
    assert.deepEqual(volumeControls.map((control) => control.status), [
      "handled",
      "handled",
      "failed",
      "handled",
    ]);
    assert.equal(Object.hasOwn(volumeControls[0] ?? {}, "delivered_at"), false);
    assert.equal(typeof volumeControls[1]?.delivered_at, "string");
    assert.match(volumeControls[2]?.error ?? "", /integer 0\.\.100/);
    assert.equal(Object.hasOwn(volumeControls[3] ?? {}, "delivered_at"), false);
    const volumeTrace = await readFile(join(stateDir, "trace.jsonl"), "utf8");
    assert.match(volumeTrace, /"kind":"player\.volume"/);
    assert.match(volumeTrace, /"percent":57/);
    const delivered = controls.find((control) => control.action === action);
    assert.equal(delivered?.status, "handled");
    assert.equal(typeof delivered?.delivered_at, "string");
  } catch (error) { errors.push(error); }
  finally {
    try {
      if (process.platform === "win32") {
        const quotedPlayer = fakePlayer.replaceAll("'", "''");
        await execFileAsync("powershell.exe", [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$target = '${quotedPlayer}'; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $target } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        ]).catch(() => {});
        for (const pid of playbackPids) {
          await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"]).catch(() => {});
        }
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await waitClosed();
      requireFreshFixtureAbsence(birth);
      if (!errors.length) await removeTreeEventually(root);
    } catch (error) { errors.push(error); }
  }
  throwFixtureErrors(errors);
});

test("installed async-runner avoids importing TypeScript from node_modules", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-installed-runner-"));
  const capture = captureFixtureBirths(t), errors: unknown[] = [];
  let dispatched = false, accepted = false;
  try {
    const packageDir = await prepareInstalledPackage(root);
    const { admitDirectRunSession, startDirectSessionRun } = await import(
      pathToFileURL(join(packageDir, "dist", "lib", "async-runs.js")).href
    );
    const ownerId = "installed-runner-owner", support = admitDirectRunSession(root, ownerId, () => true);
    assert.ok(support);
    dispatched = true;
    const legacy = join(getExtensionTmpDir(), "outputs");
    const globalFiles = () => readdir(legacy).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const before = await globalFiles();
    const meta = startDirectSessionRun({
      run_id: "installed-runner",
      template: `${JSON.stringify(process.execPath)} -e "console.log('installed async ok' + 'x'.repeat(70000))"`,
    }, process.cwd(), { root, ownerId, sessionIsCurrent: support.frame });
    const stateDir: string = meta.state_dir;
    assert.equal(capture.births.length, 1);
    await joinFixtureRunners([{ birth: bindFixtureBirth(capture.births, meta.pid), path: join(stateDir, "result.json") }]);
    const text = await readFile(join(stateDir, "result.json"), "utf8");
    assert.match(text, /"completedAt":/);
    const result = JSON.parse(text);
    assert.equal(result.code, 0);
    assert.equal(result.run_instance_id, meta.run_instance_id);
    assert.equal(basename(stateDir), "installed-runner");
    assert.equal(Object.hasOwn(meta, "argv"), false);
    assert.doesNotMatch(
      await readTextIfExists(join(stateDir, "stderr.txt")),
      /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/,
    );
    assert.equal(await readFile(join(stateDir, "stdout.txt"), "utf8"), "installed async ok" + "x".repeat(70000) + "\n");
    assert.deepEqual(await globalFiles(), before);
    assert.equal(await readTextIfExists(join(stateDir, ".type-strip-lib", "async-runner.ts")), "");
    assert.equal(await readTextIfExists(join(stateDir, ".type-strip-lib", "execution.ts")), "");
    accepted = true;
  } catch (error) { errors.push(error); }
  finally {
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (errors.length === 0) try {
      if (accepted) requireFreshFixtureAbsence(capture.births[0]);
      if (accepted || !dispatched) await rm(root, { recursive: true, force: true });
    } catch (error) { errors.push(error); }
    if (errors.length) try { t.diagnostic(`Installed runner fixture retained: ${root}`); } catch (error) { errors.push(error); }
  }
  throwFixtureErrors(errors);
});

test("packed resource-locker preserves bounded state, exact Controls, and snapshots", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-packed-locker-"));
  let passed = false;
  try {
    const packageDir = await preparePackedPackage(root);
    const distLib = (name: string) => pathToFileURL(join(packageDir, "dist", "lib", name + ".js")).href;
    const source = await readFile(join(process.cwd(), "tests", "resource-locker.scripts.test.ts"), "utf8");
    const launcherRef = 'new URL("../skills/actors/scripts/resource-locker.mjs", import.meta.url)';
    assert.ok(source.includes(launcherRef));
    const launcher = pathToFileURL(join(packageDir, "dist", "skills", "actors", "scripts", "resource-locker.mjs")).href;
    const compiled = source.replace(launcherRef, `new URL(${JSON.stringify(launcher)}, import.meta.url)`)
      .replace(/from "\.\.\/lib\/([a-z-]+)\.ts"/g, (_match, name: string) => `from ${JSON.stringify(distLib(name))}`);
    assert.doesNotMatch(compiled, /\.\.\/(?:skills|lib)\//);
    await copyInstalledTestFixtures(root, packageDir, ["runner-completion.ts", "run-directory.ts"]);
    const probe = join(root, "resource-locker.scripts.test.ts");
    await writeFile(probe, compiled);
    const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
    const task = execFileAsync(process.execPath, ["--import",
      pathToFileURL(join(process.cwd(), "tests", "test-environment.mjs")).href,
      "--experimental-strip-types", "--test", "--test-reporter=tap", "--test-name-pattern=^resource-locker ", probe], { env });
    const birth = observeFixtureBirth(task.child);
    const { stdout, stderr } = await task;
    await birth.closed;
    assert.deepEqual(birth.close, { code: 0, signal: null });
    assert.match(stdout, /^# tests 4$/m, stdout);
    assert.match(stdout, new RegExp(`^# pass ${process.platform === "win32" ? 2 : 4}$`, "m"), stdout);
    assert.match(stdout, /^# fail 0$/m, stdout);
    assert.doesNotMatch(stderr, /ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING/);
    requireFreshFixtureAbsence(birth);
    passed = true;
  } finally {
    if (passed) await removeTreeEventually(root);
    else t.diagnostic(`Packed locker fixture retained: ${root}`);
  }
});

test("installed validate-recipe avoids importing TypeScript from node_modules", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-installed-validator-"));
  try {
    const packageDir = await prepareInstalledPackage(root);
    const recipe = join(root, "recipe.json");
    await writeFile(recipe, `${JSON.stringify({ template: "echo ok" })}\n`);
    const { stdout } = await execFileAsync(process.execPath, [
      join(packageDir, "skills", "actors", "scripts", "validate-recipe.mjs"),
      recipe,
    ]);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    assert.equal(report.passed, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("installed Skill Recipe QA matches the source capability inventory", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-installed-validator-"));
  try {
    const packageDir = await prepareInstalledPackage(root);
    const args = ["--skills", "--qa", "--summary"];
    const source = await execFileAsync(process.execPath, [
      join(process.cwd(), "skills", "actors", "scripts", "validate-recipe.mjs"),
      join(process.cwd(), "skills"),
      ...args,
    ]);
    const installed = await execFileAsync(process.execPath, [
      join(packageDir, "skills", "actors", "scripts", "validate-recipe.mjs"),
      join(packageDir, "skills"),
      ...args,
    ]);
    assert.deepEqual(JSON.parse(installed.stdout), JSON.parse(source.stdout));
    assert.equal(JSON.parse(installed.stdout).total, 63);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("packed extension presents explicit steer before its exact completion epoch", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-packed-delivery-"));
  try {
    const packageDir = await preparePackedPackage(root);
    const agentDir = join(root, "agent");
    // The flat slot is seeded with the same support set the runtime would initialise; its ownership marker is claimed like a real launch.
    const { getExtensionTmpDir } = await import("../lib/paths.ts");
    const { planDirectRunSessionSeed } = await import("../lib/async-runs.ts");
    const { claimRunStateDirectory } = await import("./fixtures/run-directory.ts");
    const { appendRunTraceEvent } = await import("../lib/runs-trace.ts");
    const { RUN_OUTCOME_PROTOCOL } = await import("../lib/runs-outcomes.ts");
    const tmpRoot = getExtensionTmpDir(agentDir);
    const seed = planDirectRunSessionSeed(tmpRoot, "packed-owner");
    assert.ok(seed);
    await mkdir(seed.directory, { recursive: true });
    for (const file of seed.files) await writeFile(file.path, file.text, { flag: "wx" });
    const runDir = join(seed.directory, "packed-run");
    await mkdir(runDir);
    claimRunStateDirectory(runDir, "packed-run");
    const timestamp = new Date().toISOString();
    const generation = "11111111-1111-4111-8111-111111111111";
    await writeFile(join(runDir, "run.json"), JSON.stringify({
      createdAt: timestamp,
      cwd: packageDir,
      delivery_owner_id: "packed-owner",
      notification_policy: "normal",
      outcome_protocol: RUN_OUTCOME_PROTOCOL,
      ownerId: "packed-owner",
      pid: 999_999_999,
      run: "packed-run",
      run_instance_id: generation,
      state_dir: runDir,
    }));
    await writeFile(join(runDir, "steps.json"), JSON.stringify({ status: "done", completed: 1, failures: [], updated_at: timestamp }));
    await writeFile(join(runDir, "result.json"), JSON.stringify({
      code: 0, completedAt: timestamp, terminal_acceptance: "natural", run_instance_id: generation,
    }));
    appendRunTraceEvent(runDir, { kind: "checkpoint.ready", attention: "steer", summary: "Inspect the packed delivery boundary." });
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      "-e",
      `const { readFileSync } = require("node:fs");
       const { join } = require("node:path");
       const { pathToFileURL } = require("node:url");
       const packageDir = process.argv[1];
       const { parseDocument } = require("node:module").createRequire(join(packageDir, "package.json"))("yaml");
       const yamlOptions = { version: "1.2", schema: "core", uniqueKeys: true };
       import(pathToFileURL(join(packageDir, "dist", "pi-actors", "index.js")).href).then(async (mod) => {
         const handlers = new Map();
         const sent = [];
         const pi = {
           getActiveTools: () => [],
           getAllTools: () => [],
           getThinkingLevel: () => "off",
           on: (name, handler) => handlers.set(name, handler),
           registerCommand: () => {},
           registerMessageRenderer: (type, renderer) => { if (type === "pi-actors-notify") pi.notifyRenderer = renderer; else if (type === "pi-actors-run-batch") pi.batchRenderer = renderer; else throw Error("unexpected renderer"); },
           registerTool: () => {},
           sendMessage: (message, options) => sent.push({ message, options }),
           setActiveTools: () => {},
         };
         mod.default(pi);
         const context = {
           cwd: packageDir,
           hasUI: true,
           isIdle: () => false,
           sessionManager: {
             getBranch: () => [],
             getEntry: () => undefined,
             getLeafEntry: () => undefined,
             getSessionId: () => "packed-owner",
           },
           ui: {
             notify: () => {},
             setStatus: () => {},
             setWidget: () => {},
             theme: { bold: (value) => value, fg: (_name, value) => value },
           },
         };
         await handlers.get("session_start")({ reason: "startup" }, context);
         const boundary = () => ({ entries: [], outcome: "completed", context: { pendingMessages: [] }, turnIndex: 1 });
         if (await handlers.get("turn_end")(boundary(), context) !== undefined || sent[0]?.options?.deliverAs !== "steer") throw new Error("packed steer was not first");
         const steer = parseDocument(sent[0].message.content, yamlOptions);
         if (steer.errors.length || steer.warnings.length || steer.get("run") !== "packed-run" || steer.get("checkpoint") !== "Inspect the packed delivery boundary.") throw new Error("packed steer did not select new AX capture text");
         await handlers.get("context")({ messages: [sent[0].message] }, context);
         const second = await handlers.get("turn_end")(boundary(), context);
         const completion = second?.entries?.[0];
         if (second?.continue !== true || sent.length !== 1 || completion?.customType !== "pi-actors-run-batch") throw new Error("packed completion was not second");
         if (completion.details.pi_actors_presentation.format !== "completion_yaml_core_v1") throw Error("fresh packed packet did not use canonical YAML core AX");
         const notify = pi.notifyRenderer({ content: "Check CI" }, { expanded: false, outputPad: 1 }, { ...context.ui.theme, bg: (_name, text) => text }).render(60);
         if (!notify.some(line => line.includes("[actors-notify]")) || !notify.some(line => line.includes("Check CI"))) throw Error("packed Notify label or body missing");
         const compact = pi.batchRenderer(completion, { expanded: false, outputPad: 0 }, context.ui.theme).render(90);
         const runLine = compact.findIndex(line => line.startsWith("run: "));
         const indexLine = compact.findIndex(line => /^index:/u.test(line.trim()));
         const compactRun = parseDocument(compact[runLine] ?? "", yamlOptions);
         if (compactRun.errors.length || compactRun.warnings.length || compactRun.get("run") !== "packed-run" || runLine < 0 || indexLine !== -1) throw Error("packed singleton is not an unindexed YAML record");
         if (compact.some(line => /^\\s*- (?:members|#0|completions):/u.test(line)) || compact.some(line => line.trim() === "Run Batch")) throw Error("packed singleton retained a Batch wrapper");
         const id = completion.details.pi_actors_delivery.batch_id;
         if (compact.join("\\n").includes(id)) throw Error("compact TUI leaked routine batch metadata");
         for (const [expanded, details] of [[true, completion.details], [false, {}]]) {
           const full = pi.batchRenderer({ ...completion, details }, { expanded, outputPad: 0 }, context.ui.theme).render(140).join("\\n");
           if (!full.includes(id) || !full.includes("_completion:") || !full.includes("completion_yaml_core_v1")) throw Error("packed expanded/fallback view lost full content");
         }
         await handlers.get("context")({ messages: [completion] }, context);
         await handlers.get("session_shutdown")({}, context);
         const runDir = process.argv[2];
         const handled = JSON.parse(readFileSync(join(runDir, "terminal-handled.json"), "utf8"));
         const trace = readFileSync(join(runDir, "trace.jsonl"), "utf8");
         console.log(JSON.stringify({
           completionType: completion.customType,
           handledGeneration: handled.run_instance_id,
           steerMarker: trace.includes("delivery.steer_presented"),
           steerType: sent[0].message.customType,
         }));
       }).catch((error) => { console.error(error); process.exit(1); });`,
      packageDir,
      runDir,
    ], {
      env: {
        ...process.env,
        HOME: root,
        PI_CODING_AGENT_DIR: agentDir,
        USERPROFILE: root,
      },
    });
    assert.equal(stderr, "");
    assert.deepEqual(JSON.parse(stdout), {
      completionType: "pi-actors-run-batch",
      handledGeneration: generation,
      steerMarker: true,
      steerType: "pi-actors-run-steer",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Public SDK fixture cleanup requires fresh ESRCH and preserves uncertainty causes", () => {
  const captured = [{ pid: 123 }]; const primary = Error("fixture failed before cleanup");
  const denied = Object.assign(Error("fixture probe denied"), { code: "EPERM" }); let probes = 0;
  assert.doesNotThrow(() => assertFreshFixtureRunnerAbsence(captured, "fixture-root", primary, (pid, signal) => {
    assert.equal(pid, 123); assert.equal(signal, 0); probes++; throw Object.assign(Error("absent"), { code: "ESRCH" });
  }));
  assert.equal(probes, 1);
  for (const cause of [undefined, denied]) {
    assert.throws(() => assertFreshFixtureRunnerAbsence(captured, "fixture-root", primary, () => { if (cause) throw cause; }), (error: unknown) => {
      assert.ok(error instanceof AggregateError); assert.match(error.message, /exit remains unproven; retaining state/);
      assert.equal(error.errors.length, 2); assert.equal(error.errors[0], primary);
      if (cause) assert.equal(error.errors[1], cause); else assert.match(error.errors[1].message, /PID remains present: 123/);
      return true;
    });
  }
});

test("Public SDK fixture parent absence wait preserves the final fresh census and uncertainty causes", async () => {
  const captured = [{ pid: 123, settled: true }, { pid: 456, settled: true }];
  const primary = Error("fixture failed before cleanup");
  const absent = Object.assign(Error("absent"), { code: "ESRCH" });
  let clock = 0; const calls: number[] = [];
  await waitForFreshFixtureRunnerAbsence(captured, "fixture-root", primary, {
    now: () => clock, sleep: async ms => { clock += ms; },
    probe: (pid, signal) => { assert.equal(signal, 0); calls.push(pid); if (calls.length !== 1) throw absent; },
  });
  assert.deepEqual(calls, [123, 123, 456, 123, 456]); assert.equal(clock, 25);
  assert.deepEqual(captured, [{ pid: 123, settled: true }, { pid: 456, settled: true }]);

  const faults = [Object.assign(Error("denied"), { code: "EPERM" }), Error("unknown probe failure")];
  for (const fault of faults) {
    let sleeps = 0;
    await assert.rejects(waitForFreshFixtureRunnerAbsence(captured, "fixture-root", primary, {
      probe: () => { throw fault; }, sleep: async () => { sleeps++; },
    }), (error: unknown) => {
      assert.ok(error instanceof AggregateError); assert.match(error.message, /retaining state: fixture-root; pid=123$/);
      assert.deepEqual(error.errors, [primary, fault]); return true;
    });
    assert.equal(sleeps, 0);
  }

  clock = 0; let probes = 0;
  await assert.rejects(waitForFreshFixtureRunnerAbsence(captured, "fixture-root", primary, {
    now: () => clock, sleep: async ms => { clock += ms; }, probe: () => { probes++; },
  }), (error: unknown) => {
    assert.ok(error instanceof AggregateError); assert.equal(error.errors[0], primary);
    assert.match(error.message, /retaining state: fixture-root; pid=123$/);
    assert.match(error.errors[1].message, /exit remains unproven; retaining state/); return true;
  });
  assert.equal(clock, 5000); assert.equal(probes, 201);

  for (const finalFault of ["present", ...faults]) {
    let observations = 0;
    await assert.rejects(waitForFreshFixtureRunnerAbsence(captured.slice(0, 1), "fixture-root", primary, {
      probe: () => { if (++observations === 1) throw absent; if (finalFault !== "present") throw finalFault; },
    }), (error: unknown) => {
      assert.ok(error instanceof AggregateError); assert.equal(error.errors[0], primary);
      if (finalFault === "present") assert.match(error.errors[1].message, /PID remains present: 123/);
      else assert.equal(error.errors[1], finalFault);
      return true;
    });
    assert.equal(observations, 2);
  }
});
test("Coordinator fixture settlement is once per original row and PID without weakening fresh cleanup", async () => {
  const source = await readFile(join(process.cwd(), "tests/fixtures/coordinator-lifetime-sdk.mjs"), "utf8");
  const start = source.indexOf("const absent = pid =>"); const end = source.indexOf("function captureRunner", start);
  assert.ok(start >= 0 && end > start);
  const absent = Object.assign(Error("absent"), { code: "ESRCH" });
  const denied = Object.assign(Error("denied"), { code: "EPERM" });
  const make = (scenario?: "shutdown") => {
    const counts = { probes: 0, persists: 0, pauses: 0 };
    const ports: { probe: (pid: number) => void; afterPause?: () => void; clock: number } = {
      probe: () => { throw absent; }, clock: 0,
    };
    const context = { assert, scenario, settledPids: new WeakMap(), observationOrder: 0,
      process: { kill: (pid: number, signal: number) => { assert.equal(signal, 0); counts.probes++; ports.probe(pid); } },
      performance: { now: () => ports.clock }, persist: () => { counts.persists++; },
      pause: async () => { counts.pauses++; ports.clock += 25; ports.afterPause?.(); },
    };
    return { counts, ports, context, settle: runInNewContext(source.slice(start, end) + "\nsettlePid", context) };
  };

  const h = make(); const row: any = { pid: 123, role: "workload", settled: false };
  await h.settle(row); const accepted = JSON.stringify(row);
  assert.equal(row.settled, true); assert.equal(row.settled_order, 1);
  h.ports.probe = () => { throw denied; };
  await h.settle(row);
  assert.equal(JSON.stringify(row), accepted);
  assert.deepEqual(h.counts, { probes: 1, persists: 1, pauses: 0 });
  await assert.rejects(h.settle({ ...row }), error => error === denied);
  row.pid = 456; await assert.rejects(h.settle(row), error => error === denied);
  assert.equal(h.counts.probes, 3); assert.equal(h.counts.persists, 1);
  assert.throws(() => assertFreshFixtureRunnerAbsence([row], "fixture-root", undefined, () => { throw denied; }), (error: unknown) => {
    assert.ok(error instanceof AggregateError); assert.deepEqual(error.errors, [denied]); return true;
  });

  for (const fault of [denied, Error("unknown probe failure")]) {
    const fresh = make(); const pending = { pid: 789, role: "workload", settled: false };
    fresh.ports.probe = () => { throw fault; };
    await assert.rejects(fresh.settle(pending), error => error === fault);
    assert.equal(pending.settled, false); assert.deepEqual(fresh.counts, { probes: 1, persists: 0, pauses: 0 });
    fresh.ports.probe = () => { throw absent; }; await fresh.settle(pending);
    assert.equal(fresh.counts.probes, 2); assert.equal(fresh.counts.persists, 1);
  }
  const live = make(); const pending = { pid: 123, role: "workload", settled: false };
  live.ports.probe = () => {};
  await assert.rejects(live.settle(pending), /exit remains unproven; retaining state/);
  assert.equal(live.ports.clock, 8000); assert.equal(live.counts.probes, 321);
  assert.equal(pending.settled, false); assert.equal(live.counts.persists, 0);

  const shutdown = make("shutdown"); const runner: any = { pid: 123, role: "runner", settled: false };
  shutdown.ports.afterPause = () => { runner.close = { code: 0, signal: null }; };
  await shutdown.settle(runner);
  assert.deepEqual(shutdown.counts, { probes: 2, persists: 1, pauses: 1 });
  shutdown.ports.probe = () => { throw denied; }; await shutdown.settle(runner);
  assert.equal(shutdown.counts.probes, 2);
  for (const pid of [0, -1, NaN, undefined]) {
    const invalid = make(); await assert.rejects(invalid.settle({ pid, settled: true }), /PID is unavailable/);
    assert.equal(invalid.counts.probes, 0); assert.equal(invalid.counts.persists, 0);
  }
});

test("source and packed default SDK shutdown stops captured live processes without stopping another logical owner", {
  skip: !["linux", "darwin", "win32"].includes(process.platform) ? "No declared native identity backend for this operating system" : false,
}, async t => {
  for (const layout of ["source", "packed"]) {
    // The native witness compares observed process cwd, which the OS reports canonically.
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-" + layout + "-shutdown-"))), agentDir = join(root, "agent");
    let primaryError: unknown, pid: number | undefined;
    let close: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let evidence: { stdout: Buffer; stderr: Buffer; error?: unknown } | undefined;
    let pendingEvidence: Promise<{ stdout: Buffer; stderr: Buffer; error?: unknown }> | undefined;
    try {
      const packageDir = layout === "packed" ? await preparePackedPackage(root) : process.cwd();
      await mkdir(agentDir, { recursive: true });
      const pending = execFileAsync(process.execPath, ["--import", pathToFileURL(join(process.cwd(), "tests", "test-environment.mjs")).href,
        "--experimental-strip-types", join(process.cwd(), "tests", "fixtures", "coordinator-lifetime-sdk.mjs"),
        packageDir, agentDir, layout, "shutdown"], {
        env: { ...process.env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agentDir },
        timeout: 180000, encoding: "buffer",
      });
      pid = pending.child.pid;
      pending.child.once("close", (code, signal) => { close = { code, signal }; });
      pendingEvidence = pending.then(value => ({ ...value, error: undefined as unknown }), error => ({
        stdout: Buffer.isBuffer(error.stdout) ? error.stdout : Buffer.from(String(error.stdout ?? "")),
        stderr: Buffer.isBuffer(error.stderr) ? error.stderr : Buffer.from(String(error.stderr ?? "")), error,
      })).then(async value => {
        try { await writeFile(join(agentDir, "fixture-stdio.json"), JSON.stringify({ pid, close,
          stdout_base64: value.stdout.toString("base64"), stderr_base64: value.stderr.toString("base64"),
          capture_complete: (value.error as NodeJS.ErrnoException | undefined)?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })); }
        catch (error) { throw new AggregateError([...(value.error ? [value.error] : []), error], "Native shutdown stdio persistence failed; retaining state"); }
        return value;
      });
      void pendingEvidence.catch(() => {});
      assert.ok(Number.isSafeInteger(pid) && Number(pid) > 0, "Captured fixture host PID unavailable; retaining state");
      writeFileSync(join(agentDir, "fixture-parent-host.json"), JSON.stringify({ pid, agent_dir: agentDir, layout, host_exit: "not_asserted" }));
      evidence = await pendingEvidence;
      if (evidence.error) throw evidence.error;
      assert.deepEqual(close, { code: 0, signal: null }); assert.equal(evidence.stderr.length, 0);
      const report = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(evidence.stdout));
      assert.equal(report.scenario, "shutdown"); assert.equal(report.layout, layout); assert.equal(report.platform, process.platform);
      assert.equal(report.requested_signal, "SIGKILL"); assert.equal(report.fixture_watchdog_ms, 90000);
      assert.equal(report.signal_plan.signalTarget, process.platform === "win32" ? "processTree" : "processGroup");
      if (process.platform === "win32") {
        assert.equal(report.signal_plan.command, "taskkill");
        assert.deepEqual(report.signal_plan.args, ["/PID", String(report.before.owned[0].pid), "/T", "/F"]);
      }
      assert.equal(report.capturedPids, 4); assert.notEqual(report.owned.owner, report.foreign.owner);
      assert.equal(report.whole_scope_closure, "not_asserted"); assert.equal(report.crash_supervision, "not_asserted");
      assert.equal(report.owned.observed_workload_exit, "verified_absence_only");
      if (process.platform === "win32") {
        assert.equal(report.runner_close.signal, null); assert.ok(Number.isSafeInteger(report.runner_close.code));
      } else assert.deepEqual(report.runner_close, { code: null, signal: "SIGKILL" });
      assert.deepEqual(report.foreign_after_owned_shutdown, report.before.foreign);
      assert.deepEqual([report.foreign.terminal_acceptance, report.foreign.code], ["natural", 0]);
      await assert.rejects(access(report.owned.gate), { code: "ENOENT" });
      for (const [key, outcome] of [["owned", report.owned], ["foreign", report.foreign]] as const) {
        const frames = report.before[key];
        assert.equal(frames.length, 2); assert.deepEqual(frames.map((row: any) => row.role), ["runner", "workload"]);
        const stateDir = join(directRunSessionPaths(getExtensionTmpDir(agentDir), outcome.owner)!.directory, outcome.run);
        const meta = JSON.parse(await readFile(join(stateDir, "run.json"), "utf8"));
        assert.equal(meta.pid, frames[0].pid); assert.equal(meta.run_instance_id, outcome.generation); assert.equal(meta.ownerId, outcome.owner);
        assert.deepEqual(meta.process_identity, frames[0].identity);
        for (const frame of frames) {
          assert.equal(frame.identity.platform, process.platform);
          if (process.platform === "linux" || frame.identity.cwd !== undefined) assert.equal(frame.identity.cwd, agentDir);
          assert.ok(frame.identity.start_time); assert.ok(frame.identity.command);
        }
        assert.deepEqual(JSON.parse(await readFile(join(agentDir, outcome.run + ".command-1.ready.json.1"), "utf8")),
          { pid: frames[1].pid, command: 1, attempt: 1 });
        const launch = report.launches.find((row: any) => row.run === outcome.run);
        assert.equal(launch.owner, outcome.owner); assert.equal(launch.private_observer, "not_installed");
        assert.equal(launch.loaded_path, join(packageDir, layout === "source" ? "index.ts" : "dist/pi-actors/index.js"));
        assert.equal(launch.resolved_path, launch.loaded_path); assert.equal(launch.skill_read, true);
        assert.equal(launch.runtime_disposed, true); assert.deepEqual(launch.other_spawn_providers, []);
        assert.deepEqual(launch.receipt, { run: outcome.run, ownerId: outcome.owner, state_dir: stateDir,
          pid: frames[0].pid, run_instance_id: outcome.generation, launch_kind: "spawn" });
      }
    } catch (error) { primaryError = error; }
    const proofErrors: unknown[] = []; let captured: { pid: number }[] = [];
    if (pendingEvidence && !evidence) {
      try { evidence = await pendingEvidence; }
      catch (error) { if (error !== primaryError) proofErrors.push(error); }
    }
    try {
      assert.ok(Number.isSafeInteger(pid) && Number(pid) > 0); assert.deepEqual(close, { code: 0, signal: null });
      const host = { pid, agent_dir: agentDir, layout, host_exit: "not_asserted" };
      assert.deepEqual(JSON.parse(await readFile(join(agentDir, "fixture-host.json"), "utf8")), host);
      assert.deepEqual(JSON.parse(await readFile(join(agentDir, "fixture-parent-host.json"), "utf8")), host);
      const proof = JSON.parse(await readFile(join(agentDir, "fixture-processes.json"), "utf8"));
      assert.equal(proof.scenario, "shutdown"); assert.equal(proof.complete, true); assert.equal(proof.launching, false);
      assert.equal(proof.captured.length, 4); assert.equal(new Set(proof.captured.map((row: any) => row.pid)).size, 4);
      for (const row of proof.captured) {
        assert.ok(Number.isSafeInteger(row.pid) && row.pid > 0 && row.pid !== pid); assert.equal(row.settled, true);
        assert.ok(["sdk-shutdown-owned", "sdk-shutdown-foreign"].includes(row.run));
        if (row.role === "runner") {
          if (row.run === "sdk-shutdown-owned" && process.platform === "win32") {
            assert.equal(row.close?.signal, null); assert.ok(Number.isSafeInteger(row.close?.code));
          } else assert.deepEqual(row.close, row.run === "sdk-shutdown-owned"
            ? { code: null, signal: "SIGKILL" } : { code: 0, signal: null });
        }
      }
      const stdio = JSON.parse(await readFile(join(agentDir, "fixture-stdio.json"), "utf8"));
      assert.equal(stdio.capture_complete, true); assert.equal(stdio.pid, pid); assert.deepEqual(stdio.close, close);
      assert.deepEqual(Buffer.from(stdio.stdout_base64, "base64"), evidence!.stdout);
      assert.deepEqual(Buffer.from(stdio.stderr_base64, "base64"), evidence!.stderr);
      captured = [...proof.captured, { pid: pid! }];
    } catch (error) { proofErrors.push(error); }
    if (primaryError || proofErrors.length) throw new AggregateError([...(primaryError ? [primaryError] : []), ...proofErrors],
      "Native shutdown witness incomplete; retaining state: " + root);
    const witness = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(evidence!.stdout));
    t.diagnostic(JSON.stringify({ native_shutdown_witness: { layout, platform: process.platform, host: { pid, close }, before: witness.before,
      owned: witness.owned, foreign: witness.foreign, foreign_after_owned_shutdown: witness.foreign_after_owned_shutdown,
      runner_close: witness.runner_close, requested_signal: witness.requested_signal, signal_plan: witness.signal_plan,
      fixture_watchdog_ms: witness.fixture_watchdog_ms, observation_ms: witness.observation_ms, shutdown_report: witness.shutdown_report,
      loaded_entries: witness.launches.map((launch: any) => launch.loaded_path), deletion_requires_fresh_esrch: true,
      whole_scope_closure: witness.whole_scope_closure, crash_supervision: witness.crash_supervision } }));
    assertFreshFixtureRunnerAbsence(captured, root);
    await removeTreeEventually(root);
  }
});

test("source and packed isolated flat YAML completion crosses actual SDK planes and reopens the original session", async t => {
  for (const layout of ["source", "packed"]) {
    const root = await realpath(await mkdtemp(join(tmpdir(), `pi-actors-flat-reopen-${layout}-`)));
    const agentDir = join(root, "agent"), manifest = join(agentDir, "fixture-processes.json");
    let hostPid: number | undefined, hostClose: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let primary: unknown, started = false;
    try {
      const packageDir = layout === "packed" ? await preparePackedPackage(root) : process.cwd();
      await mkdir(agentDir, { recursive: true }); await writeFile(manifest, JSON.stringify({ complete: false }));
      const pending = execFileAsync(process.execPath, ["--experimental-strip-types",
        join(process.cwd(), "tests", "fixtures", "completion-boundary-sdk.mjs"), packageDir, agentDir, layout, "yaml-candidate"], {
        env: { ...process.env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: agentDir },
        timeout: process.platform === "win32" ? 900_000 : 300_000, encoding: "buffer",
      });
      hostPid = pending.child.pid; started = true;
      pending.child.once("close", (code, signal) => { hostClose = { code, signal }; });
      const evidence = pending.then(value => ({ ...value, error: undefined as unknown }), error => ({
        stdout: Buffer.isBuffer(error.stdout) ? error.stdout : Buffer.from(String(error.stdout ?? "")),
        stderr: Buffer.isBuffer(error.stderr) ? error.stderr : Buffer.from(String(error.stderr ?? "")), error,
      })).then(async value => {
        try { await writeFile(join(agentDir, "candidate-stdio.json"), JSON.stringify({ pid: hostPid, close: hostClose,
          stdout_base64: value.stdout.toString("base64"), stderr_base64: value.stderr.toString("base64"),
          capture_complete: (value.error as NodeJS.ErrnoException | undefined)?.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" })); }
        catch (error) { throw new AggregateError([...(value.error ? [value.error] : []), error], "Candidate stdio persistence failed; retaining state"); }
        return value;
      });
      void evidence.catch(() => {});
      writeFileSync(join(agentDir, "candidate-parent-frame.json"), JSON.stringify({ pid: hostPid, layout, package_dir: packageDir,
        agent_dir: agentDir, profile: "yaml-candidate", host_exit: "not_asserted" }));
      assert.ok(Number.isSafeInteger(hostPid) && Number(hostPid) > 0);
      const result = await evidence;
      if (result.error) throw result.error;
      assert.deepEqual(hostClose, { code: 0, signal: null }); assert.equal(result.stderr.length, 0);
      const proof = JSON.parse(await readFile(manifest, "utf8")); assert.equal(proof.captured.length, 1);
      const reports = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(result.stdout)); assert.equal(reports.length, 1);
      const report = reports[0], witness = report.candidate;
      assert.equal(report.publicSpawns, 0); assert.equal(report.isolatedFlatSpawns, 1);
      assert.equal(witness.composition, "isolated-flat-proposal-observer-not-default-entrypoint");
      const directDirectory = join(agentDir, "tmp", "pi-actors", createHash("sha256").update(witness.owner).digest("hex").slice(0, 16));
      assert.equal(witness.journal_path, join(directDirectory, ".delivery.json"));
      assert.equal(witness.frame.state_dir, join(directDirectory, "tools-first"));
      assert.equal(witness.capture_count, 1); assert.equal(witness.native_entries, 1);
      assert.equal(witness.context_count, 2); assert.equal(witness.provider_count, 2); assert.equal(witness.reopened, true);
      assert.ok(witness.renderer_calls > 0); assert.deepEqual(witness.frame, proof.captured[0]);
      t.diagnostic(JSON.stringify({ root, host_pid: hostPid, host_close: hostClose, ...witness }));
      // Preserve concise evidence outside the success root before its fresh-absence cleanup.
      await writeFile(`${root}-witness.json`, JSON.stringify({ report, proof, hostPid, hostClose }));
      await writeFile(`${root}-stdio.json`, await readFile(join(agentDir, "candidate-stdio.json")));
      await writeFile(`${root}-parent-frame.json`, await readFile(join(agentDir, "candidate-parent-frame.json")));
    } catch (error) { primary = error; throw error; }
    finally {
      if (started) {
        let proof;
        try { proof = JSON.parse(await readFile(manifest, "utf8")); } catch { /* Missing captures never authorize deletion. */ }
        if (proof?.schema !== "primary-sdk-fixture-v1" || proof.complete !== true || proof.launching !== false ||
          !Array.isArray(proof.captured) || proof.captured.length !== 1 || proof.captured.some((run: { pid?: unknown; settled?: unknown }) =>
            !Number.isSafeInteger(run.pid) || Number(run.pid) <= 0 || run.settled !== true)) {
          throw new AggregateError([...(primary ? [primary] : []), Error(`Candidate capture/settlement incomplete; retaining ${root}`)], "Candidate cleanup unproven");
        }
        if (!primary) assert.deepEqual(hostClose, { code: 0, signal: null });
        assertFreshFixtureRunnerAbsence([...proof.captured, { pid: hostPid }], root, primary);
      }
      if (!primary) await rm(root, { recursive: true, force: true });
      else t.diagnostic(`Candidate failure: retained ${root}; host=${hostPid}; close=${JSON.stringify(hostClose)}`);
    }
  }
});

test("installed validate-recipe resolves explicit file imports", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-installed-imports-"));
  try {
    const packageDir = await prepareInstalledPackage(root);
    const recipe = join(root, "recipe.json");
    await writeFile(
      recipe,
      `${JSON.stringify({
        imports: { status: join(packageDir, "skills", "project-work", "recipes", "git-status.json") },
        template: [{ name: "status" }],
      })}\n`,
    );
    const { stdout } = await execFileAsync(process.execPath, [
      join(packageDir, "skills", "actors", "scripts", "validate-recipe.mjs"),
      recipe,
    ]);
    const report = JSON.parse(stdout);
    assert.equal(report.ok, true);
    assert.equal(report.passed, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
