/**
 * Async run lifecycle-lock regressions.
 * Covers token-owned release and sequential restart/control acquisition.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { access, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { claimRunStateDirectory } from "./fixtures/run-directory.ts";
import { acquireStateStartLock, prepareStateDirForStart } from "../lib/runs-start.ts";
import { appendRunTraceEvent } from "../lib/runs-trace.ts";

test("Run restart preparation leaves pre-Trace event bytes untouched while clearing canonical evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-restart-evidence-"));
  try {
    const stateDir = claimRunStateDirectory(join(root, "demo"), "demo");
    const meta = { run: "demo", ownerId: "owner", state_dir: stateDir, run_instance_id: "prior", pid: 0 };
    const old = join(stateDir, "events.jsonl");
    const legacyFailure = join(stateDir, "terminal-delivery-failure.json");
    const bytes = Buffer.from('{"event":"run.kill"}\r\n');
    const failureBytes = Buffer.from('{"error":"old failure"}\r\n');
    await writeFile(join(stateDir, "run.json"), JSON.stringify(meta));
    await writeFile(join(stateDir, "result.json"), JSON.stringify({ run_instance_id: "prior", code: 0 }));
    await writeFile(old, bytes);
    await writeFile(legacyFailure, failureBytes);
    appendRunTraceEvent(stateDir, { kind: "run.cancel" });
    const release = acquireStateStartLock(stateDir);
    try { prepareStateDirForStart(stateDir, path => JSON.parse(readFileSync(path, "utf8")), "unused"); }
    finally { release(); }
    assert.deepEqual(readFileSync(old), bytes);
    assert.deepEqual(readFileSync(legacyFailure), failureBytes);
    await assert.rejects(access(join(stateDir, "trace.jsonl")), { code: "ENOENT" });
    await assert.rejects(access(join(stateDir, "result.json")), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Lifecycle lock release is idempotent and permits the next generation", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "pi-actors-lifecycle-lock-"));
  try {
    const releaseFirst = acquireStateStartLock(stateDir);
    releaseFirst();
    releaseFirst();
    const releaseSecond = acquireStateStartLock(stateDir);
    assert.equal(typeof releaseSecond, "function");
    releaseSecond();
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test(
  "Windows lifecycle locks fence real and junction state paths",
  { skip: process.platform !== "win32" },
  async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "pi-actors-lifecycle-junction-"));
    const realStateDir = `${stateDir}-real`;
    try {
      await rename(stateDir, realStateDir);
      await symlink(realStateDir, stateDir, "junction");
      const releaseReal = acquireStateStartLock(realStateDir);
      let contended = false;
      assert.throws(
        () => acquireStateStartLock(stateDir, {
          onContention: () => {
            contended = true;
          },
        }),
        /Timed out waiting for file mutation lock/,
      );
      assert.equal(contended, true);
      releaseReal();
      acquireStateStartLock(stateDir)();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
      await rm(realStateDir, { recursive: true, force: true });
    }
  },
);
