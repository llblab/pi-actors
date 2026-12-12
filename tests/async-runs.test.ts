/** Mirrors lib/async-runs.ts; related contracts share this owner while retaining their fixtures and hooks. */
import "./test-environment.mjs";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { readRunCompletionOutput } from "../lib/runs-outcomes.ts";
import { mutationLockPath, writeJsonAtomic, writeTextAtomic } from "../lib/file-state.ts";
import { cleanupExpiredRuns, RUN_MAX_AGE_MS } from "../lib/runs-retention.ts";
import { acquireStateStartLock, runLifecycleLockTarget } from "../lib/runs-start.ts";
import { signalOwnedRunProcess } from "../lib/runs-control.ts";
import assert from "node:assert/strict";
import childProcess, {
  execFile,
} from "node:child_process";
import {
  existsSync,
} from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import {
  tmpdir,
} from "node:os";
import {
  basename, join,
} from "node:path";
import test, { type TestContext } from "node:test";
import { parseDocument } from "yaml";
import { readObservedTrace, readTraceTail } from "./fixtures/trace-tail.ts";
import {
  capturedSecretMask,
  createRunRecipeEvidenceRedactor,
  projectRunRecipe,
} from "../lib/recipe-projection.ts";
import { fixtureRunDir, startFixtureRun } from "./fixtures/flat-launch.ts";
import {
  describe,
} from "node:test";
import {
  promisify,
} from "node:util";
import {
  fileURLToPath,
  pathToFileURL,
} from "node:url";
import {
  admitDirectRunSession,
  getRunStatus,
  getRunProcessSignalPlan,
  killDirectRun,
  killRun,
  observeRetainedDirectRunSession,
  planDirectRunSessionSeed,
  startDirectSessionRun,
  teardownDirectSessionRuns,
  sendRunControl,
} from "../lib/async-runs.ts";
import { observeDirectActorInspectorList } from "../lib/inspector.ts";
import { bindFixtureBirth, captureFixtureBirths, joinFixtureRunners, requireFreshFixtureAbsence, throwFixtureErrors } from "./fixtures/runner-completion.ts";
import { observeDirectRunDeliveryJournal } from "../lib/run-delivery.ts";
import { observeNamedDirectRunSlot } from "../lib/runs-index.ts";
import { reserveDirectRunName } from "../lib/runs-naming.ts";
import { RUN_OUTCOME_PROTOCOL } from "../lib/runs-outcomes.ts";
import {
  createDirectRunAttentionState,
  createRunUiObservationState,
  formatRunSteerMessage,
  observeDirectRunAttention,
  type RunAttentionEvent,
  readDirectRunDeliverySnapshot,
  pruneRunUiObservationState,
} from "../lib/observability.ts";
import * as Limits from "../lib/limits.ts";
import { compactAsyncRunStatus } from "../lib/tools-response.ts";
import { readProcessLiveness, readProcessIdentity } from "../lib/runs-process.ts";
import {
  appendRunControlInStateDir,
  updateRunControlStatusInStateDir,
} from "../lib/runs-controls.ts";
import { readControlRecords } from "./fixtures/control-records.ts";
import {
  appendRunTraceEvent,
  summarizeRunTraceJournal,
} from "../lib/runs-trace.ts";
import {
  createActiveSkillRecipeContext,
} from "../lib/recipes-references.ts";
import { claimRunStateDirectory } from "./fixtures/run-directory.ts";
import {
  directRunSessionPaths,
  getRunStateRoot,
} from "../lib/paths.ts";

// Await each contract group so environment restoration and teardown finish before the next group builds.
await describe("Run lifecycle", { concurrency: false }, async () => {
/**
 * Async run primitive regression tests
 * Covers detached state files, status/list/tail, and cancellation stale-state behavior
 */


test("Flat session seed is inert and both exact-owner readers accept its records", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-session-seed-"));
  const owner = "previously saved — Pi session";
  try {
    const old = join(root, "runs", "old-run");
    await mkdir(old, { recursive: true });
    await writeFile(join(old, "run.json"), "legacy sentinel");
    const forbidden = () => assert.fail("Seed construction must not consult or alter any filesystem state");
    const probes = (["lstatSync", "mkdirSync", "openSync", "writeFileSync"] as const).map(name => t.mock.method(fs, name, forbidden));
    syncBuiltinESMExports();
    let seed: ReturnType<typeof planDirectRunSessionSeed>;
    try {
      assert.equal(planDirectRunSessionSeed(root, "_unowned"), undefined);
      assert.equal(planDirectRunSessionSeed("relative", owner), undefined);
      seed = planDirectRunSessionSeed(root, owner);
    } finally { for (const probe of probes) probe.mock.restore(); syncBuiltinESMExports(); }
    assert.ok(seed && Object.isFrozen(seed) && Object.isFrozen(seed.files) && seed.files.every(Object.isFrozen));
    const paths = directRunSessionPaths(root, owner)!;
    assert.equal(seed.directory, paths.directory);
    assert.deepEqual(seed.files.map(file => file.path), [paths.ledgerPath, paths.deliveryPath]);
    assert.deepEqual(await readdir(root), ["runs"]);

    // Deliberately prepared by the fixture: this is not a bootstrap or directory-claim witness.
    await mkdir(seed.directory);
    for (const { path, text } of seed.files) writeTextAtomic(path, text, { createParent: false, exclusive: true });
    const retained = observeRetainedDirectRunSession(root, owner, () => true);
    assert.ok(retained?.unchanged());
    for (const { path, text } of seed.files) {
      await rm(path);
      assert.equal(observeRetainedDirectRunSession(root, owner, () => true), undefined);
      await assert.rejects(readFile(path), { code: "ENOENT" }, "Admission does not reset a partial support set");
      await writeFile(path, text.replace(owner, "foreign-owner"));
      assert.equal(observeRetainedDirectRunSession(root, owner, () => true), undefined);
      assert.equal(await readFile(path, "utf8"), text.replace(owner, "foreign-owner"));
      await writeFile(path, text);
    }
    assert.equal(retained?.frame(), true);
    assert.equal(retained?.unchanged(), false, "Equal replacement bytes may not renew the original support observations");
    assert.ok(observeRetainedDirectRunSession(root, owner, () => true)?.unchanged());
    const originalOpen = fs.openSync;
    const duringLastSupport = t.mock.method(fs, "openSync", (file: fs.PathLike, ...args: unknown[]) => {
      if (String(file) === paths.deliveryPath) {
        fs.renameSync(paths.ledgerPath, paths.ledgerPath + ".held");
        fs.writeFileSync(paths.ledgerPath, fs.readFileSync(paths.ledgerPath + ".held"));
      }
      return Reflect.apply(originalOpen, fs, [file, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(observeRetainedDirectRunSession(root, owner, () => true), undefined);
      assert.ok(fs.existsSync(paths.ledgerPath + ".held"));
    } finally { duringLastSupport.mock.restore(); syncBuiltinESMExports(); }
    const journal = observeDirectRunDeliveryJournal(root, owner).journal;
    assert.deepEqual(journal, { owner_id: owner, schema: "run-delivery-v1", receipts: [], steers: [] });
    const reservation = reserveDirectRunName(root, owner, "seed-proof", { kind: "auto" }, { now: () => new Date(0) });
    assert.equal(reservation.state, "reserved");
    if (reservation.state === "reserved") assert.equal(reservation.name, "seed-proof-0");
    assert.equal(await readFile(join(old, "run.json"), "utf8"), "legacy sentinel");
    assert.equal(fs.existsSync(join(root, "delivery")), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat session bootstrap initializes once and preserves refused partial effects", async t => {
  const base = await mkdtemp(join(tmpdir(), "pi-actors-direct-bootstrap-")), owner = "fixture-owner";
  try {
    assert.equal(admitDirectRunSession(join(base, "missing-root"), owner, () => true), undefined);
    assert.deepEqual(await readdir(base), []);
    for (const phase of ["complete", "revoked", "collision", "root-replaced"] as const) {
      const root = join(base, phase), held = root + "-held";
      await mkdir(root);
      const seed = planDirectRunSessionSeed(root, owner)!;
      const [names, delivery] = seed.files;
      const lock = mutationLockPath(root), write = fs.writeFileSync, writes: string[] = [];
      let current = true;
      const spy = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
        const path = args[0];
        if (!seed.files.some(file => file.path === path)) return write(...args);
        assert.ok(fs.existsSync(join(lock, "owner.json")), "Every support write belongs to the same physical-root lock interval");
        writes.push(String(path));
        const result = write(...args);
        if (path === names!.path) {
          if (phase === "revoked") current = false;
          if (phase === "collision") write(delivery!.path, "foreign occupant", { flag: "wx" });
          if (phase === "root-replaced") {
            fs.renameSync(root, held);
            fs.mkdirSync(root);
            fs.mkdirSync(seed.directory);
          }
        }
        return result;
      });
      syncBuiltinESMExports();
      let admitted;
      try {
        admitted = admitDirectRunSession(root, owner, () => current);
        assert.equal(fs.existsSync(lock), false);
        if (phase === "complete") {
          assert.ok(admitted?.frame() && admitted.unchanged());
          assert.deepEqual(writes, seed.files.map(file => file.path));
          assert.ok(admitDirectRunSession(root, owner, () => true)?.unchanged());
          assert.deepEqual(writes, seed.files.map(file => file.path), "Healthy resume never writes initial bytes again");
        } else {
          assert.equal(admitted, undefined);
          assert.deepEqual(writes, phase === "collision" ? [names!.path, delivery!.path] : [names!.path]);
          const attempted = writes.length;
          assert.equal(admitDirectRunSession(root, owner, () => true), undefined);
          assert.equal(writes.length, attempted, "Refused existing slots never get repaired, even in a fresh lifetime");
        }
      } finally { spy.mock.restore(); syncBuiltinESMExports(); }
      if (phase === "complete") {
        for (const { path, text } of seed.files) assert.equal(await readFile(path, "utf8"), text);
      } else {
        if (phase === "collision") assert.equal(await readFile(delivery!.path, "utf8"), "foreign occupant");
        else assert.equal(fs.existsSync(delivery!.path), false);
        if (phase === "root-replaced") {
          assert.deepEqual(await readdir(seed.directory), []);
          assert.equal(await readFile(join(held, basename(seed.directory), basename(names!.path)), "utf8"), names!.text);
        } else assert.equal(await readFile(names!.path, "utf8"), names!.text);
      }
    }
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("Flat session bootstrap serializes actual contenders through complete or partial support", { timeout: 50000 }, async t => {
  const { href: asyncRuns } = new URL("../lib/async-runs.ts", import.meta.url);
  const { href: fileState } = new URL("../lib/file-state.ts", import.meta.url);
  const preload = new URL("./test-environment.mjs", import.meta.url).href;
  const worker = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const [root,owner,role,gate,ready,blocked,firstPid,refuse] = process.argv.slice(1);
    const { admitDirectRunSession, planDirectRunSessionSeed } = await import(${JSON.stringify(asyncRuns)});
    const { mutationLockPath } = await import(${JSON.stringify(fileState)});
    const seed=planDirectRunSessionSeed(root,owner), lock=mutationLockPath(root);
    const lockOwner=()=>JSON.parse(fs.readFileSync(join(lock,'owner.json'),'utf8')).pid;
    const { writeFileSync:write, openSync:open, renameSync:rename } = fs;
    // Existence of a receipt must imply the entire JSON is readable by the parent.
    const publishReceipt=(path,value)=>{
      const staged=path+'.pending';
      write(staged,JSON.stringify(value),{flag:'wx'});
      rename(staged,path);
    };
    let reported=false;
    const reads=[], writes=[];
    fs.renameSync=(from,to)=>{
      try { return rename(from,to); }
      catch(error) {
        if(role==='reader'&&to===lock&&!reported&&fs.existsSync(lock)){
          const holder=lockOwner(); assert.equal(holder,Number(firstPid));
          reported=true; publishReceipt(blocked,{pid:process.pid,holder,code:error.code});
        }
        throw error;
      }
    };
    fs.openSync=(path,...args)=>{
      if(seed.files.some(file=>file.path===path)&&(args[0]==='r'||typeof args[0]==='number')){
        assert.equal(lockOwner(),process.pid); reads.push(path);
      }
      return open(path,...args);
    };
    fs.writeFileSync=(path,...args)=>{
      if(!seed.files.some(file=>file.path===path))return write(path,...args);
      writes.push(path);
      assert.equal(role,'initializer'); assert.equal(lockOwner(),process.pid); assert.equal(args[1]?.flag,'wx');
      const result=write(path,...args);
      if(path===seed.files[0].path){
        publishReceipt(ready,{pid:process.pid,holder:lockOwner()});
        const deadline=performance.now()+12000;
        while(!fs.existsSync(gate)){
          if(performance.now()>=deadline)throw Error('Fixture gate not received');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
        }
        if(refuse==='1')throw Error('Controlled refusal after first committed leaf');
      }
      return result;
    };
    syncBuiltinESMExports();
    try {
      const admitted=admitDirectRunSession(root,owner,()=>true);
      process.stdout.write(JSON.stringify({pid:process.pid,admitted:admitted?.unchanged()===true,reads,writes,reported})+'\\n');
    } finally { fs.writeFileSync=write; fs.openSync=open; fs.renameSync=rename; syncBuiltinESMExports(); }
  `;
  for (const refuse of [false, true]) {
    const base = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-bootstrap-claimants-")));
    const root = join(base, "run-root"), owner = "same-bootstrap-owner";
    const gate = join(base, "release"), ready = join(base, "initialized-first-leaf"), blocked = join(base, "reader-contention");
    await mkdir(root);
    const seed = planDirectRunSessionSeed(root, owner)!;
    const lock = mutationLockPath(root);
    const hosts: { pid: number | undefined; closed: Promise<unknown>; ended(): boolean }[] = [];
    const start = (role: "initializer" | "reader", firstPid?: number) => {
      const argv = ["--import", preload, "--experimental-strip-types", "--input-type=module", "-e", worker,
        root, owner, role, gate, ready, blocked, String(firstPid ?? 0), refuse ? "1" : "0"];
      const child = childProcess.spawn(process.execPath, argv, { stdio: ["ignore", "pipe", "pipe"] });
      const pid = child.pid, stdout: Buffer[] = [], stderr: Buffer[] = [];
      let fault: unknown, ended = false;
      child.stdout.on("data", chunk => stdout.push(Buffer.from(chunk)));
      child.stderr.on("data", chunk => stderr.push(Buffer.from(chunk)));
      child.once("error", error => { fault = error; });
      const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; closedAt: number; out: string; err: string; fault: unknown }>(resolve => {
        child.once("close", (code, signal) => {
          ended = true;
          resolve({ code, signal, closedAt: performance.now(), out: Buffer.concat(stdout).toString("utf8"), err: Buffer.concat(stderr).toString("utf8"), fault });
        });
      });
      hosts.push({ pid, closed, ended: () => ended });
      assert.deepEqual(child.spawnargs, [process.execPath, ...argv]);
      return { pid, closed };
    };
    const reached = async (path: string, host: typeof hosts[number]) => {
      for (let attempt = 0; attempt < 700 && !existsSync(path) && !host.ended(); attempt++) await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(existsSync(path), `Captured bootstrap host did not reach ${path}`);
    };
    const checkClose = async (host: ReturnType<typeof start>) => {
      const seen = await host.closed;
      assert.deepEqual([seen.code, seen.signal, seen.err, seen.fault], [0, null, "", undefined]);
      assert.ok(Number.isFinite(seen.closedAt));
      const row = JSON.parse(seen.out);
      assert.equal(row.pid, host.pid);
      return row;
    };
    let failed = false, primary: unknown;
    try {
      const initializer = start("initializer");
      assert.ok(Number.isSafeInteger(initializer.pid) && initializer.pid! > 0);
      await reached(ready, hosts[0]!);
      assert.deepEqual(JSON.parse(await readFile(ready, "utf8")), { pid: initializer.pid, holder: initializer.pid });
      const names = seed.files[0]!;
      const observed = fs.lstatSync(names.path, { bigint: true });
      const reader = start("reader", initializer.pid);
      assert.ok(Number.isSafeInteger(reader.pid) && reader.pid! > 0 && reader.pid !== initializer.pid);
      await reached(blocked, hosts[1]!);
      const refusedRename = JSON.parse(await readFile(blocked, "utf8"));
      assert.deepEqual([refusedRename.pid, refusedRename.holder], [reader.pid, initializer.pid]);
      assert.equal(typeof refusedRename.code, "string");
      assert.deepEqual(await readdir(seed.directory), [".names.json"]);
      assert.equal(JSON.parse(await readFile(join(lock, "owner.json"), "utf8")).pid, initializer.pid);
      await writeFile(gate, "release\n");
      const files = seed.files.map(file => file.path);
      const [first, second] = await Promise.all([checkClose(initializer), checkClose(reader)]);
      assert.deepEqual(first, { pid: initializer.pid, admitted: !refuse, reads: refuse ? [] : files, writes: refuse ? files.slice(0,1) : files, reported: false });
      assert.deepEqual(second, { pid: reader.pid, admitted: !refuse, reads: refuse ? files.slice(0,1) : files, writes: [], reported: true });
      const after = fs.lstatSync(names.path, { bigint: true });
      assert.deepEqual([after.dev, after.ino, after.birthtimeNs, after.ctimeNs], [observed.dev, observed.ino, observed.birthtimeNs, observed.ctimeNs]);
      for (const { path, text } of refuse ? seed.files.slice(0,1) : seed.files) assert.equal(await readFile(path, "utf8"), text);
      if (refuse) assert.deepEqual(await readdir(seed.directory), [".names.json"]);
      assert.equal(existsSync(lock), false);
    } catch (error) { failed = true; primary = error; }
    try { if (!existsSync(gate)) await writeFile(gate, "release\n"); }
    catch (error) {
      primary = failed ? new AggregateError([primary, error], "Bootstrap fixture and gate release failed", { cause: primary }) : error;
      failed = true;
    }
    await Promise.all(hosts.map(host => host.closed));
    if (failed) { t.diagnostic(`Bootstrap fixture failed; retaining captured state: ${base}`); throw primary; }
    try {
      for (const { pid } of hosts) {
        assert.ok(Number.isSafeInteger(pid) && pid! > 0);
        assert.throws(() => process.kill(pid!, 0), { code: "ESRCH" });
      }
      await rm(base, { recursive: true });
    } catch (error) { t.diagnostic(`Bootstrap fixture cleanup withheld: ${base}`); throw error; }
  }
});

const execFileAsync = promisify(execFile);
const controlRaceWorker = fileURLToPath(
  new URL("./fixtures/run-control-race-worker.ts", import.meta.url),
);


async function waitForResult(
  stateDir: string,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < 40; i++) {
    const status = getRunStatus(stateDir);
    if (status.result) return status.result as Record<string, unknown>;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("run did not finish");
}

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      await readFile(path, "utf8");
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`file did not appear: ${path}`);
}

async function waitForFileContent(
  path: string,
  pattern: RegExp,
  minBytes = 0,
): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      const content = await readFile(path, "utf8");
      if (pattern.test(content) && Buffer.byteLength(content) >= minBytes) return;
    } catch {
      // File is not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`file content did not appear: ${path}`);
}

async function waitForJsonStatus(
  path: string,
  status: string,
): Promise<Record<string, any>> {
  for (let i = 0; i < 40; i++) {
    try {
      const value = JSON.parse(await readFile(path, "utf8"));
      if (value.status === status) return value;
    } catch {
      // File is not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`json status did not appear: ${path} -> ${status}`);
}

async function waitForJsonField(
  path: string,
  field: string,
  expected: unknown,
): Promise<Record<string, any>> {
  let observed: unknown;
  for (let i = 0; i < 200; i++) {
    try {
      const value = JSON.parse(await readFile(path, "utf8"));
      observed = value[field];
      if (observed === expected) return value;
    } catch {
      // File is not ready yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    `json field did not appear: ${path} -> ${field}=${String(expected)} (observed ${String(observed)})`,
  );
}

async function waitForStatus(
  stateDir: string,
  expected: string,
  attempts = 40,
): Promise<Record<string, unknown>> {
  for (let i = 0; i < attempts; i++) {
    const status = getRunStatus(stateDir);
    if (status.status === expected) return status;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`run did not reach status: ${expected}`);
}

async function waitForRunProcessExit(stateDir: string): Promise<void> {
  const pid = getRunStatus(stateDir).pid;
  assert.ok(typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0);
  for (let i = 0; i < 200; i++) {
    if (readProcessLiveness(pid) === "dead") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail("Captured fixture runner exit remains unproven");
}

async function withFixtureCleanup<T>(body: () => T | Promise<T>, cleanup: () => unknown | Promise<unknown>): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try { outcome = { ok: true, value: await body() }; }
  catch (error) { outcome = { ok: false, error }; }
  try { await cleanup(); } catch (error) {
    if (!outcome.ok) throw new AggregateError([outcome.error, error], "Fixture body and cleanup failed; state may be retained");
    throw error;
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

test("Fixture cleanup preserves exact falsy failures, ordered dual causes and proof-before-deletion", async () => {
  const cleanupFailure = new Error("cleanup sentinel");
  for (const primary of [undefined, null, false, 0, "", new Error("primary sentinel")]) {
    for (const phase of ["primary", "cleanup", "both"] as const) {
      let caught = false, actual: unknown, deleted = false;
      try {
        await withFixtureCleanup(async () => { if (phase !== "cleanup") throw primary; }, async () => {
          if (phase !== "primary") throw cleanupFailure;
          deleted = true;
        });
      } catch (error) { caught = true; actual = error; }
      assert.equal(caught, true);
      assert.equal(deleted, phase === "primary");
      if (phase === "both") {
        assert.ok(actual instanceof AggregateError);
        assert.deepEqual(actual.errors, [primary, cleanupFailure]);
        assert.equal(actual.errors[0], primary); assert.equal(actual.errors[1], cleanupFailure);
      } else assert.equal(actual, phase === "primary" ? primary : cleanupFailure);
    }
  }
  assert.equal(await withFixtureCleanup(async () => "retained result", async () => undefined), "retained result");
});

async function stopCapturedFixtureRun(meta: ReturnType<typeof startFixtureRun>, stateDir: string): Promise<void> {
  if (readProcessLiveness(meta.pid) !== "dead") {
    assert.ok(meta.process_identity, "Captured fixture birth identity is unavailable; retaining state");
    signalOwnedRunProcess(meta.pid, "SIGKILL", meta.process_identity);
  }
  await waitForRunProcessExit(stateDir);
}

test("An exact Run name works once per session; omitted names take the next free ordinal", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-names-"));
  let settled = false;
  try {
    const template = (text: string) => `${JSON.stringify(process.execPath)} -e "console.log('${text}')"`;
    const first = startFixtureRun(root, { run_id: "named", template: template("first") }, process.cwd());
    assert.equal(first.run, "named");
    assert.equal(first.state_dir, fixtureRunDir(root, "named"));
    await waitForStatus(first.state_dir, "done", 80);
    assert.throws(() => startFixtureRun(root, { run_id: "named", template: template("second") }, process.cwd()),
      /Run name run:named was already used in this session; choose another name or omit it\./);
    const allocated = startFixtureRun(root, { template: template("auto") }, process.cwd());
    assert.match(allocated.run, /^run-\d+$/u);
    assert.equal(allocated.state_dir, fixtureRunDir(root, allocated.run));
    await waitForStatus(allocated.state_dir, "done", 80);
    for (const meta of [first, allocated]) {
      for (let i = 0; i < 200 && readProcessLiveness(meta.pid) !== "dead"; i += 1) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(readProcessLiveness(meta.pid), "dead");
    }
    settled = true;
  } finally { if (settled) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
});

test("Flat launch refuses legacy routing, existing slots and revoked session admission without spawning", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-launch-refusal-"));
  const ownerId = "isolated-flat-refusal", paths = directRunSessionPaths(root, ownerId)!;
  const launch = { template: "never-run" };
  let current = true;
  const scope = { root, ownerId, sessionIsCurrent: () => current };
  const spawn = childProcess.spawn;
  try {
    await mkdir(paths.directory);
    childProcess.spawn = (() => assert.fail("A refused flat path cannot spawn")) as typeof childProcess.spawn;
    syncBuiltinESMExports();
    assert.throws(() => startDirectSessionRun(launch, root, scope), /ledger_invalid/);
    const emptyLedger = JSON.stringify({ schema: "run-names-v2", owner_id: ownerId, names: {} });
    await writeFile(paths.ledgerPath, emptyLedger);
    assert.throws(() => startDirectSessionRun({ ...launch, run_id: "invalid/name" }, root, scope), /Run id may contain only/);
    assert.throws(() => startDirectSessionRun({ ...launch, run_id: ".delivery.json" }, root, scope), /name_invalid/);
    assert.equal(await readFile(paths.ledgerPath, "utf8"), emptyLedger);
    assert.deepEqual(await readdir(paths.directory), [".names.json"]);
    for (const input of [{ ...launch, state_dir: join(root, "legacy") }, { ...launch, reenter: true },
      { ...launch, retire_when: "children_terminal" as const }]) {
      assert.throws(() => startDirectSessionRun(input, root, scope), /ordinary fresh Run/);
    }
    await writeFile(join(root, "retire.json"), JSON.stringify({ ...launch, async: true, retire_when: "children_terminal" }));
    await writeFile(join(root, "delegate.json"), JSON.stringify({ template: "./retire.json" }));
    assert.throws(() => startDirectSessionRun({ file: "./delegate.json" }, root, scope), /ordinary fresh Run/);
    assert.throws(() => startDirectSessionRun({ ...launch, ownerId: "foreign" }, root, scope), /session is unavailable/);
    const inherited = process.env.PI_ACTORS_DELIVERY_OWNER_ID;
    try {
      process.env.PI_ACTORS_DELIVERY_OWNER_ID = "foreign-coordinator";
      assert.throws(() => startDirectSessionRun(launch, root, scope), /cannot join inherited delivery lineage/);
    } finally {
      if (inherited === undefined) delete process.env.PI_ACTORS_DELIVERY_OWNER_ID;
      else process.env.PI_ACTORS_DELIVERY_OWNER_ID = inherited;
    }
    const occupied = join(paths.directory, "run-0");
    await mkdir(occupied);
    await writeFile(join(occupied, "keep.txt"), "keep");
    assert.throws(() => startDirectSessionRun(launch, root, scope), { code: "EEXIST" });
    assert.equal(await readFile(join(occupied, "keep.txt"), "utf8"), "keep");
    const second = join(paths.directory, "run-1");
    assert.throws(() => startDirectSessionRun(launch, root, scope, { captureDraftRecipe: () => { current = false; return join(root, "draft.json"); } }), /directory or session changed/);
    assert.equal(existsSync(join(second, "run.json")), false);
    assert.equal(existsSync(join(second, "stdout.txt")), false);
    const names = JSON.parse(await readFile(paths.ledgerPath, "utf8")).names;
    assert.deepEqual(Object.keys(names), ["run-0", "run-1"]);
  } finally {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

test("Flat launch refuses birth when empty-session cleanup wins the root lock", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-flat-birth-expiry-")));
  const ownerId = "birth-expiry-owner", { directory, ledgerPath, deliveryPath } = directRunSessionPaths(root, ownerId)!;
  try {
    const admitted = admitDirectRunSession(root, ownerId, () => true);
    assert.ok(admitted);
    const rootLock = mutationLockPath(root), lock = mutationLockPath(runLifecycleLockTarget(join(directory, "selected")));
    let competed = false, expired: ReturnType<typeof cleanupExpiredRuns> | undefined, births = 0;
    const rename = fs.renameSync;
    const publish = t.mock.method(fs, "renameSync", (source: fs.PathLike, target: fs.PathLike) => {
      if (target === rootLock && !competed) {
        competed = true;
        assert.equal(existsSync(lock), true, "The selected slot lock precedes the root lock");
        assert.equal(existsSync(join(directory, "selected")), false);
        assert.ok(admitted.frame());
        assert.ok(JSON.parse(fs.readFileSync(ledgerPath, "utf8")).names.selected, "Reservation completed before birth");
        const then = new Date(Date.now() - RUN_MAX_AGE_MS - 60_000);
        for (const path of [ledgerPath, deliveryPath, directory]) fs.utimesSync(path, then, then);
        expired = cleanupExpiredRuns(root, "other-session");
      }
      return rename(source, target);
    });
    const native = t.mock.method(childProcess, "spawn", () => { births++; throw new Error("Unexpected runner spawn"); });
    syncBuiltinESMExports();
    try {
      assert.throws(() => startDirectSessionRun({ template: "never-run", run_id: "selected" }, root,
        { root, ownerId, sessionIsCurrent: admitted.frame }), /Flat Run launch session is unavailable or changed/);
      assert.equal(competed, true);
      assert.deepEqual(expired, { runs: 0, sessions: 1 });
      assert.equal(births, 0);
      assert.equal(existsSync(directory), false);
      assert.equal(admitted.frame(), false);
    } finally { publish.mock.restore(); native.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat shutdown stop rechecks Trace-only status after lifecycle lock acquisition", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-locked-status-"));
  const ownerId = "flat-locked-status", run = "test-0", generation = "selected", pid = 987654321;
  const { directory } = directRunSessionPaths(root, ownerId)!;
  const stateDir = claimRunStateDirectory(join(directory, run), run);
  const lock = mutationLockPath(runLifecycleLockTarget(stateDir)), trace = join(stateDir, "trace.jsonl");
  const old = join(stateDir, "events.jsonl"), oldBytes = '{"event":"run.kill"}\n';
  await writeFile(join(stateDir, "run.json"), JSON.stringify({ ownerId, run, run_instance_id: generation, state_dir: stateDir, pid }));
  await writeFile(old, oldBytes);
  appendRunTraceEvent(stateDir, { kind: "runtime.note" });
  const { renameSync, readFileSync } = fs, kill = process.kill;
  let acquisitions = 0, before = 0, locked = 0, traceUnderLock = 0, legacyReads = 0;
  const acquire = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    const result = renameSync(from, to);
    if (to === lock) acquisitions++;
    return result;
  });
  const probe = t.mock.method(process, "kill", (candidate: number, signal?: NodeJS.Signals | number) => {
    assert.equal(signal, 0, "Controlled process probes must never dispatch a signal");
    if (candidate !== pid) return kill(candidate, signal);
    if (!acquisitions) { before++; return true; }
    if (existsSync(lock)) locked++;
    throw Object.assign(new Error("controlled missing process"), { code: "ESRCH" });
  });
  const read = t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (path === old) legacyReads++;
    if (path === trace && existsSync(lock)) traceUnderLock++;
    return Reflect.apply(readFileSync, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  try {
    const observed = teardownDirectSessionRuns(root, ownerId, () => true);
    assert.equal(acquisitions, 1); assert.equal(before, 2, "Initial selection and pre-stop status both saw a running candidate");
    assert.equal(traceUnderLock, 1); assert.equal(legacyReads, 0, "No flat shutdown reader opens pre-Trace events");
    assert.equal(locked, 2, "Locked status and the existing exited-branch identity probe remain separate");
    assert.equal(observed.attempted, 1); assert.equal(observed.killed, 0); assert.equal(observed.failed, 1);
    assert.deepEqual(observed.attempts[0], { ownerId, run, runInstanceId: generation, stateDir, outcome: "failed", reason: "not running" });
    assert.equal(existsSync(join(stateDir, "terminal-handled.json")), false);
    assert.equal(existsSync(lock), false);
    assert.equal(await readFile(old, "utf8"), oldBytes);
    assert.deepEqual(readTraceTail(stateDir).map(event => event.kind), ["runtime.note", "run.parent_teardown"]);
  } finally {
    read.mock.restore(); probe.mock.restore(); acquire.mock.restore(); syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

test("Flat teardown evidence rechecks the outgoing lifetime and exact directory after the Trace lock", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-teardown-fence-"));
  const ownerId = "isolated-flat-teardown-evidence", { directory } = directRunSessionPaths(root, ownerId)!;
  const kill = process.kill;
  const probe = t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
    assert.equal(signal, 0, "No actuation against the synthetic unproven runner");
    return kill(pid, signal);
  });
  try {
    for (const scenario of ["replace", "revoke"] as const) {
      const run = `${scenario}-0`, stateDir = claimRunStateDirectory(join(directory, run), run);
      const trace = join(stateDir, "trace.jsonl"), meta = { ownerId, run, run_instance_id: "original", state_dir: stateDir, pid: process.pid };
      const retired = `${stateDir}.retired`;
      writeJsonAtomic(join(stateDir, "run.json"), meta);
      appendRunTraceEvent(stateDir, { kind: "runtime.note" });
      const original = await readFile(trace);
      const lock = mutationLockPath(trace), rename = fs.renameSync;
      let current = true, changed = 0;
      const beforeAdmission = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (to === lock) {
          changed++;
          if (scenario === "revoke") current = false;
          else {
            rename(stateDir, retired);
            claimRunStateDirectory(stateDir, run);
            writeJsonAtomic(join(stateDir, "run.json"), { ...meta, run_instance_id: "replacement" });
          }
        }
        return rename(from, to);
      });
      syncBuiltinESMExports();
      try {
        const observed = teardownDirectSessionRuns(root, ownerId, () => current);
        assert.equal(changed, 1);
        assert.equal(observed.attempted, 1);
        assert.equal(observed.killed, 0);
        assert.equal(observed.failed, 1);
        assert.equal(observed.attempts[0]?.runInstanceId, "original");
        assert.match(observed.attempts[0]?.reason ?? "", /unsupported proof.*evidence: Direct Run shutdown (directory or generation|lifetime) changed/);
        assert.equal(existsSync(lock), false);
        assert.deepEqual(await readFile(scenario === "replace" ? join(retired, "trace.jsonl") : trace), original);
        if (scenario === "replace") assert.equal(existsSync(trace), false);
      } finally { beforeAdmission.mock.restore(); syncBuiltinESMExports(); }
      await rm(stateDir, { recursive: true, force: true });
      await rm(retired, { recursive: true, force: true });
    }
  } finally { probe.mock.restore(); await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector confirmation uses canonical Kill and fences dispatch and separate evidence commits", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-kill-port-")), ownerId = "flat-stop-fixture";
  const { directory } = directRunSessionPaths(root, ownerId)!;
  const rename = fs.renameSync, write = fs.writeFileSync, kill = process.kill;
  const processIdentity = readProcessIdentity(process.pid);
  assert.ok(processIdentity, "Only the live test host's identity is observed; no runner is spawned or signalled");
  try {
    for (const phase of ["valid", "terminal", "under-lifecycle", "after-dispatch", "under-trace", "before-progress-publish"] as const) {
      const run = `${phase}-0`, stateDir = claimRunStateDirectory(join(directory, run), run);
      const legacy = join(root, "runs", ownerId, run);
      await mkdir(legacy, { recursive: true });
      await writeFile(join(legacy, "run.json"), "untouched 1.0 sentinel");
      const steps = join(stateDir, "steps.json"), trace = join(stateDir, "trace.jsonl"), terminal = join(stateDir, "terminal-handled.json");
      const metadata = join(stateDir, "run.json");
      const meta = { ownerId, run, run_instance_id: "original", state_dir: stateDir, pid: process.pid, process_identity: processIdentity };
      const initialSteps = { status: "running", completed: 1, commands: [] };
      writeJsonAtomic(metadata, meta);
      writeJsonAtomic(steps, initialSteps);
      const lifecycle = mutationLockPath(runLifecycleLockTarget(stateDir)), traceLock = mutationLockPath(trace);
      let active = true, dispatches = 0, injected = 0;
      const view = observeDirectActorInspectorList(root, ownerId, () => active, killDirectRun);
      const ticket = view.prepareKill(view.items.find(item => item.run === run)!);
      assert.ok(ticket);
      if (phase === "terminal") writeJsonAtomic(join(stateDir, "result.json"), { code: 0, run_instance_id: "original" });
      const processPort = t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
        if (signal === 0) return kill(pid, signal);
        assert.deepEqual([pid, signal], [-process.pid, "SIGKILL"], "This dispatch is only recorded, never forwarded");
        assert.ok(existsSync(lifecycle));
        dispatches++;
        if (phase === "after-dispatch") active = false;
        return true;
      });
      const move = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        rename(from, to);
        if (phase === "under-lifecycle" && to === lifecycle) {
          injected++;
          rename(stateDir, `${stateDir}.held`);
          claimRunStateDirectory(stateDir, run);
          writeJsonAtomic(metadata, meta); // Exact same generation tuple, different physical frame.
        }
        if (phase === "under-trace" && to === traceLock) { injected++; active = false; }
      });
      const stage = t.mock.method(fs, "writeFileSync", ((...args: Parameters<typeof fs.writeFileSync>) => {
        Reflect.apply(write, fs, args);
        if (phase === "before-progress-publish" && String(args[0]).startsWith(steps + ".") && String(args[0]).endsWith(".tmp")) {
          injected++;
          active = false;
        }
      }) as typeof fs.writeFileSync);
      syncBuiltinESMExports();
      let result;
      try { result = ticket.confirm(); }
      finally { stage.mock.restore(); move.mock.restore(); processPort.mock.restore(); syncBuiltinESMExports(); }
      assert.equal(result.ok, phase === "valid", `${phase}: ${result.message}`);
      assert.equal(dispatches, ["terminal", "under-lifecycle"].includes(phase) ? 0 : 1, phase);
      assert.equal(injected, ["under-lifecycle", "under-trace", "before-progress-publish"].includes(phase) ? 1 : 0, phase);
      assert.match(ticket.confirm().message, /confirmation already consumed/);
      assert.deepEqual([existsSync(lifecycle), existsSync(traceLock)], [false, false]);
      const progressed = phase === "valid", earlierCommits = progressed || phase === "before-progress-publish";
      assert.equal(existsSync(terminal), earlierCommits);
      assert.deepEqual(readTraceTail(stateDir).map(event => event.kind), earlierCommits ? ["run.kill"] : []);
      if (phase === "under-lifecycle") {
        assert.equal(existsSync(steps), false);
        assert.deepEqual(JSON.parse(await readFile(join(`${stateDir}.held`, "steps.json"), "utf8")), initialSteps);
      } else {
        assert.equal(JSON.parse(await readFile(steps, "utf8")).status, progressed ? "killed" : "running");
      }
      assert.equal(await readFile(join(legacy, "run.json"), "utf8"), "untouched 1.0 sentinel");
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

function observeSynchronousStop(operation: () => Record<string, unknown>) {
  try { return { returned: true as const, value: operation() }; }
  catch (error) { return { returned: false as const, error }; }
}

function stopReleaseProbe(t: TestContext, stateDir: string, inject?: () => never) {
  const lock = mutationLockPath(runLifecycleLockTarget(stateDir)), ownerFile = join(lock, "owner.json");
  const mkdir = fs.mkdirSync;
  const owners: string[] = [];
  const probe = t.mock.method(fs, "mkdirSync", ((...args: Parameters<typeof fs.mkdirSync>) => {
    const path = String(args[0]);
    if (path.startsWith(lock + ".reclaim.") && path.endsWith(".pending")) {
      owners.push(fs.readFileSync(ownerFile, "utf8"));
      if (inject) {
        t.diagnostic(`Controlled stop release fault; retaining ${stateDir} and lock ${lock}`);
        inject();
      }
    }
    return Reflect.apply(mkdir, fs, args);
  }) as typeof fs.mkdirSync);
  return { lock, restore: () => probe.mock.restore(), check() {
    assert.equal(owners.length, 1, "The exact lifecycle release path executes once");
    const record = JSON.parse(owners[0]!);
    assert.equal(record.pid, process.pid);
    assert.ok(record.token);
    if (inject) assert.equal(fs.readFileSync(ownerFile, "utf8"), owners[0], "Fault leaves original ownership bytes, not release proof");
    else assert.equal(existsSync(lock), false);
  } };
}

function assertSynchronousStopCauses(error: unknown, original: unknown, release: unknown) {
  assert.ok(error instanceof AggregateError);
  assert.equal(error.cause, original);
  assert.equal(error.errors.length, 2);
  assert.equal(error.errors[0], original);
  assert.equal(error.errors[1], release);
  for (const field of ["cause", "errors"]) {
    const descriptor = Object.getOwnPropertyDescriptor(error, field);
    assert.ok(descriptor && !descriptor.enumerable);
  }
  assert.equal(JSON.stringify(error), "{}");
}

test("Synchronous stop preserves exact admission and lifecycle-release faults without dispatch", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-stop-close-fault-")), ownerId = "stop-release-owner";
  const direct = directRunSessionPaths(root, ownerId)!.directory;
  const opaque = { [Symbol.toPrimitive]() { assert.fail("Do not coerce original stop failure"); } };
  const earlier = new AggregateError([undefined, opaque], "private original stop causes", { cause: opaque });
  const nativeCalls: unknown[] = [];
  const kill = t.mock.method(process, "kill", (...args: unknown[]) => { nativeCalls.push(args); return assert.fail("No PID probe or signal in predispatch fixtures"); });
  try {
    for (const mode of ["kill", "flat"] as const) for (const [index, original] of [null, undefined, 0, opaque, earlier].entries())
      for (const releaseFails of [false, true]) {
        const normal = original === null, run = `${mode}-${index}-${Number(releaseFails)}`, runInstanceId = "selected";
        const stateDir = claimRunStateDirectory(join(mode === "flat" ? direct : join(root, "legacy"), run), run);
        writeJsonAtomic(join(stateDir, "run.json"), { run, state_dir: stateDir, ownerId, delivery_owner_id: ownerId,
          run_instance_id: runInstanceId, outcome_protocol: RUN_OUTCOME_PROTOCOL });
        writeJsonAtomic(join(stateDir, "result.json"), { run_instance_id: runInstanceId, terminal_acceptance: "natural",
          code: 0, completedAt: "2026-01-01T00:00:00.000Z" });
        const release = index % 2 ? undefined : new AggregateError(["private release cause"], "private release aggregate");
        const probe = stopReleaseProbe(t, stateDir, releaseFails ? () => { throw release; } : undefined);
        let entered = false;
        const gate = () => { assert.ok(existsSync(probe.lock)); entered = true; if (!normal) throw original; };
        const slot = mode === "flat" ? observeNamedDirectRunSlot(root, ownerId, run, () => true) : undefined;
        if (mode === "flat") assert.ok(slot);
        syncBuiltinESMExports();
        let outcome;
        try {
          outcome = observeSynchronousStop(() => slot
            ? killDirectRun({ stateDir, run, ownerId, runInstanceId,
              unchanged() { if (!entered && existsSync(probe.lock)) gate(); return slot.unchanged(); } })
            : killRun(stateDir, { ownerId, runInstanceId, onLocked: gate }));
        } finally { probe.restore(); syncBuiltinESMExports(); }
        probe.check();
        assert.ok(entered);
        if (normal && !releaseFails) {
          assert.ok(outcome.returned);
          assert.equal(outcome.value.reason, "not running");
          assert.equal(outcome.value.killed, false);
        } else {
          assert.ok(!outcome.returned);
          if (normal) assert.equal(outcome.error, release);
          else if (!releaseFails) assert.equal(outcome.error, original);
          else assertSynchronousStopCauses(outcome.error, original, release);
        }
        assert.equal(existsSync(join(stateDir, "terminal-handled.json")), false);
        assert.equal(existsSync(join(stateDir, "trace.jsonl")), false);
      }
    assert.deepEqual(earlier.errors, [undefined, opaque]);
    assert.equal(earlier.cause, opaque);
    assert.deepEqual(nativeCalls, []);
  } finally { kill.mock.restore(); syncBuiltinESMExports(); }
});

test("Synchronous stop preserves late effects and failures across lifecycle release", { skip: process.platform !== "linux" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-stop-effect-close-fault-")), ownerId = "stop-effect-owner";
  const direct = directRunSessionPaths(root, ownerId)!.directory;
  const pid = process.pid, fingerprint = readProcessIdentity(pid), rename = fs.renameSync;
  assert.ok(fingerprint, "Fixture observes its own host identity, not a workload or host exit");
  for (const mode of ["legacy", "flat"] as const) for (const phase of ["return", "transport-undefined", "progress-fault"] as const)
    for (const releaseFails of [false, true]) {
      const run = `${mode}-${phase}-${Number(releaseFails)}`, runInstanceId = "selected";
      const stateDir = claimRunStateDirectory(join(mode === "flat" ? direct : join(root, "legacy"), run), run);
      const metadata = { run, state_dir: stateDir, ownerId, delivery_owner_id: ownerId, run_instance_id: runInstanceId,
        outcome_protocol: RUN_OUTCOME_PROTOCOL, pid, process_identity: fingerprint };
      writeJsonAtomic(join(stateDir, "run.json"), metadata);
      writeJsonAtomic(join(stateDir, "fixture-frame.json"), { ...metadata, kind: "controlled_live_host_stop", host_exit: "not_asserted" });
      const progress = join(stateDir, "steps.json");
      writeJsonAtomic(progress, { status: "running", commands: [] });
      appendRunTraceEvent(stateDir, { kind: "runtime.fixture" });
      const slot = mode === "flat" ? observeNamedDirectRunSlot(root, ownerId, run, () => true) : undefined;
      if (mode === "flat") assert.ok(slot);
      const release = new Error("controlled lifecycle release fault"), fault = Object.assign(Error("controlled progress publication fault"), { code: "EIO" });
      const marker = join(stateDir, "terminal-handled.json");
      const evidence = [join(stateDir, "trace.jsonl"), marker, progress];
      const snapshot = () => evidence.map(path => existsSync(path) ? fs.readFileSync(path) : undefined);
      let atRelease: ReturnType<typeof snapshot> | undefined;
      const probe = stopReleaseProbe(t, stateDir, releaseFails ? () => { atRelease = snapshot(); throw release; } : undefined);
      let attempts = 0, progressFaults = 0;
      const native = t.mock.method(process, "kill", (target: number, signal?: NodeJS.Signals | number) => {
        if (signal === 0) { assert.equal(target, pid); return true; }
        assert.deepEqual([target, signal], [-pid, "SIGKILL"]);
        assert.ok(existsSync(probe.lock)); attempts++;
        if (phase === "transport-undefined") throw undefined;
        return true; // No native operation is forwarded.
      });
      const writer = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (phase === "progress-fault" && to === progress) { assert.ok(existsSync(probe.lock)); progressFaults++; throw fault; }
        return rename(from, to);
      });
      syncBuiltinESMExports();
      let outcome;
      try {
        outcome = observeSynchronousStop(() => slot
          ? killDirectRun({ stateDir, run, runInstanceId, ownerId, unchanged: slot.unchanged })
          : killRun(stateDir, { ownerId, runInstanceId }));
      } finally { writer.mock.restore(); native.mock.restore(); probe.restore(); syncBuiltinESMExports(); }
      probe.check();
      assert.equal(attempts, 1);
      assert.equal(progressFaults, Number(phase === "progress-fault"));
      if (phase === "return" && !releaseFails) {
        assert.ok(outcome.returned);
        assert.deepEqual(outcome.value, { killed: true, stopped: true, pid, signal: "SIGKILL", signalTarget: "processGroup", state_dir: stateDir });
      } else {
        assert.ok(!outcome.returned);
        const original = phase === "progress-fault" ? fault : undefined;
        if (phase === "return") assert.equal(outcome.error, release);
        else if (!releaseFails) assert.equal(outcome.error, original);
        else assertSynchronousStopCauses(outcome.error, original, release);
      }
      if (releaseFails) assert.deepEqual(snapshot(), atRelease, "Already committed bytes survive the release fault unchanged");
      const committed = phase !== "transport-undefined";
      assert.deepEqual(readTraceTail(stateDir).map(row => row.kind), committed ? ["runtime.fixture", "run.kill"] : ["runtime.fixture"]);
      assert.equal(existsSync(marker), committed);
      if (committed) assert.equal(JSON.parse(await readFile(marker, "utf8")).event, "run.kill");
      assert.equal(JSON.parse(await readFile(progress, "utf8")).status, phase === "return" ? "killed" : "running");
      assert.equal(existsSync(join(stateDir, "result.json")), false);
    }
});

test("Flat launch chooses its own reserved path and canonical teardown stops the real owned Run", { skip: process.platform !== "linux" },
  t => witnessFlatSdkStop(t, "teardown"));

test("Flat Inspector Kill closes the runner and SDK resume launches the next ordinal under the same ID", { skip: process.platform !== "linux" },
  t => witnessFlatSdkStop(t, "inspector"));

async function witnessFlatSdkStop(t: import("node:test").TestContext, mode: "teardown" | "inspector") {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-stop-"));
  const ready = join(root, "ready");
  let dispose: (() => Promise<void>) | undefined;
  const workload = "const fs=require('node:fs'),p=process.argv[1],tmp=p+'.'+process.pid; fs.writeFileSync(tmp,String(process.pid)); fs.renameSync(tmp,p); setTimeout(() => {},7000);";
  const spawn = childProcess.spawn;
  type Birth = { ready: string; pid?: number; workloadPid?: number;
    closed?: { code: number | null; signal: NodeJS.Signals | null; observedAt: number } };
  const births: Birth[] = [];
  let spawnEntered = 0;
  const capture = (path: string, launch: () => ReturnType<typeof startDirectSessionRun>) => {
    childProcess.spawn = ((...args: unknown[]) => {
      spawnEntered++;
      const child: childProcess.ChildProcess = Reflect.apply(spawn, childProcess, args);
      const birth: Birth = { ready: path, pid: child.pid };
      births.push(birth);
      child.once("close", (code, signal) => { birth.closed = { code, signal, observedAt: performance.now() }; });
      return child;
    }) as typeof childProcess.spawn;
    syncBuiltinESMExports();
    try { return launch(); }
    finally { childProcess.spawn = spawn; syncBuiltinESMExports(); }
  };
  const sanity = (pid: unknown): pid is number => typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
  const absent = (pid: number): boolean => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return true; throw error; }
  };
  const settled = (birth: Birth) => birth.closed && sanity(birth.pid) && sanity(birth.workloadPid) && absent(birth.pid) && absent(birth.workloadPid);
  const template = (path: string) => `${JSON.stringify(process.execPath)} -e ${JSON.stringify(workload)} ${JSON.stringify(path)}`;
  await withFixtureCleanup(async () => {
    const { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const { createActorExtensionRuntime } = await import("../lib/extension-runtime.ts");
    const agentDir = process.env.PI_CODING_AGENT_DIR!;
    type Launch = NonNullable<ReturnType<ReturnType<typeof createActorExtensionRuntime>["getDirectRunLauncher"]>>;
    type OpenInspector = (copyManager?: boolean) => import("../lib/inspector.ts").DirectActorInspectorAccess | undefined;
    let launch: Launch | undefined, openInspector: OpenInspector | undefined;
    const errors: unknown[] = [];
    const initialManager = SessionManager.create(root, join(root, "sessions"));
    const initialOwner = initialManager.getSessionId();
    const initialSeed = planDirectRunSessionSeed(root, initialOwner)!;
    const ledgerPath = directRunSessionPaths(root, initialOwner)!.ledgerPath;
    const initialLedger = initialSeed.files.find(file => file.path === ledgerPath);
    assert.ok(initialLedger);
    // Vacancy now bootstraps. Use a real partial slot to keep this startup refusal witness.
    await mkdir(initialSeed.directory);
    await writeFile(initialLedger.path, initialLedger.text, { flag: "wx" });
    const assertPartialSlotUnchanged = async () => {
      assert.deepEqual(await readdir(initialSeed.directory), [basename(initialLedger.path)]);
      assert.equal(await readFile(initialLedger.path, "utf8"), initialLedger.text);
    };
    const sdk = await createAgentSessionRuntime(async ({ cwd, sessionManager, sessionStartEvent }) => {
      if (sessionStartEvent?.reason === "new") {
        const seed = planDirectRunSessionSeed(root, sessionManager.getSessionId())!;
        await mkdir(seed.directory);
        for (const { path, text } of seed.files) await writeFile(path, text);
      }
      const services = await createAgentSessionServices({ cwd, agentDir,
        settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
        resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
          extensionFactories: [pi => {
            const kernel = createActorExtensionRuntime(pi, root);
            pi.on("session_start", async (event, ctx) => {
              await kernel.onSessionStart(ctx, event);
              launch = kernel.getDirectRunLauncher(ctx);
              openInspector = (copyManager = false) => kernel.getDirectRunInspector?.(copyManager
                ? { ...ctx, sessionManager: { getSessionId: () => ctx.sessionManager.getSessionId() } } as typeof ctx : ctx);
            });
            pi.on("session_shutdown", (event, ctx) => kernel.onSessionShutdown(event.reason, ctx));
          }] } });
      const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, noTools: "all" });
      created.session.prompt = async () => assert.fail("No model requests in an isolated flat Run lifecycle fixture");
      return { ...created, services, diagnostics: services.diagnostics };
    }, { cwd: root, agentDir, sessionManager: initialManager });
    dispose = () => sdk.dispose();
    const bind = async (session: typeof sdk.session) => { await session.bindExtensions({ onError: error => errors.push(error.error) }); };
    sdk.setRebindSession(bind);
    await bind(sdk.session);
    assert.equal(launch, undefined);
    const startupInspector = openInspector as OpenInspector | undefined;
    assert.ok(startupInspector, "The actual SDK startup reached the kernel");
    assert.equal(startupInspector(), undefined);
    await assertPartialSlotUnchanged();
    assert.equal((await sdk.newSession()).cancelled, false);
    const admittedLaunch = launch as Launch | undefined, open = openInspector as OpenInspector | undefined;
    assert.ok(admittedLaunch && open);
    assert.deepEqual(open()?.observeList().items, [], "Inspector uses the preprovisioned admission before any launch");
    const ownerId = sdk.session.sessionManager.getSessionId(), paths = directRunSessionPaths(root, ownerId)!;
    const expectedPath = join(paths.directory, "run-0");
    const meta = capture(ready, () => admittedLaunch({ template: template(ready) }));
    const birth = births[0];
    assert.ok(birth);
    assert.equal(meta.state_dir, expectedPath);
    assert.equal(meta.ownerId, ownerId);
    assert.ok(meta.process_identity);
    assert.equal(meta.pid, birth?.pid);
    await waitForFile(ready);
    const workloadPid = birth.workloadPid = Number(await readFile(ready, "utf8"));
    assert.ok(sanity(workloadPid) && workloadPid !== meta.pid);
    const workloadIdentity = readProcessIdentity(workloadPid);
    assert.ok(workloadIdentity, "ready workload identity is observable");
    await waitForStatus(expectedPath, "running");
    // Ordinary flat work uses the shared runner with work admission, not a sealed launch ledger.
    const manifest = JSON.parse(await readFile(join(expectedPath, "steps.json"), "utf8"));
    assert.equal(manifest.run_instance_id, meta.run_instance_id);
    assert.ok(manifest.commands.some((command: { status: string }) => command.status === "running"));
    assert.equal(readProcessLiveness(workloadPid), "alive", "both negative guards clear while admitted work is alive");
    assert.equal(teardownDirectSessionRuns(root, ownerId, () => false).attempted, 0);
    assert.equal(getRunStatus(expectedPath).status, "running");
    let dispatchAt: number | undefined;
    if (mode === "teardown") {
      const legacyReports = join(getRunStateRoot(), "teardown");
      const reports = () => existsSync(legacyReports) ? fs.readdirSync(legacyReports).sort() : undefined;
      const before = reports();
      assert.equal((await sdk.newSession()).cancelled, false);
      assert.deepEqual(reports(), before, "Admitted flat shutdown must not publish a legacy teardown report");
      const attempts = readTraceTail(expectedPath).filter(event => event.kind === "run.parent_teardown");
      assert.equal(attempts.length, 1);
      const evidence = attempts[0]!.data as Record<string, unknown>;
      assert.equal(evidence.run_instance_id, meta.run_instance_id);
      assert.equal(evidence.outcome, "killed");
    } else {
      const inspector = open();
      assert.ok(inspector && inspector.isCurrent());
      assert.equal(open(true), undefined, "A copy of the admitted logical ID cannot open Inspector");
      const oldState = join(root, "runs", ownerId, meta.run);
      await mkdir(oldState, { recursive: true });
      const sentinel = join(oldState, "run.json");
      await writeFile(sentinel, "untouched 1.0 sentinel");
      const view = inspector.observeList();
      assert.deepEqual(view.items.map(item => [item.run, item.status]), [[meta.run, "running"]]);
      const item = view.items[0]!;
      const ticket = view.prepareKill(item), staleTicket = view.prepareKill(item);
      assert.ok(ticket && staleTicket);
      assert.equal(ticket.runInstanceId, meta.run_instance_id);
      assert.equal(birth?.closed, undefined);
      assert.equal(process.kill(meta.pid, 0), true);
      assert.equal(process.kill(workloadPid, 0), true);
      assert.deepEqual(readProcessIdentity(workloadPid), workloadIdentity);
      const kill = process.kill, dispatched: Array<[number, NodeJS.Signals | number | undefined]> = [];
      const observeDispatch = t.mock.method(process, "kill", (pid: number, signal?: NodeJS.Signals | number) => {
        if (signal === 0) return kill(pid, signal);
        assert.deepEqual([pid, signal], [-meta.pid, "SIGKILL"], "Forward only the captured detached runner group");
        assert.ok(existsSync(mutationLockPath(runLifecycleLockTarget(expectedPath))));
        const sent = kill(pid, signal);
        dispatched.push([pid, signal]);
        dispatchAt = performance.now();
        return sent;
      });
      try {
        const report = ticket.confirm();
        assert.equal(report.ok, true, report.message);
        assert.match(ticket.confirm().message, /confirmation already consumed/);
      } finally { observeDispatch.mock.restore(); }
      assert.deepEqual(dispatched, [[-meta.pid, "SIGKILL"]]);
      assert.equal(birth?.closed, undefined, "No runner close has been observed at the synchronous dispatch boundary");
      const killed = readTraceTail(expectedPath).filter(event => event.kind === "run.kill");
      assert.equal(killed.length, 1);
      assert.equal((killed[0]!.data as Record<string, unknown>).pid, meta.pid);
      assert.equal(JSON.parse(await readFile(join(expectedPath, "terminal-handled.json"), "utf8")).event, "run.kill");
      assert.equal(await readFile(sentinel, "utf8"), "untouched 1.0 sentinel");
      assert.equal(inspector.isCurrent(), true);
      for (let i = 0; i < 200 && !settled(birth); i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(settled(birth), "Settle both captured PIDs before changing the SDK lifetime");
      const manager = sdk.session.sessionManager;
      manager.appendMessage({ role: "user", content: "Controlled saved conversation", timestamp: Date.now() });
      const file = manager.getSessionFile()!, saved = await readFile(file), ledger = await readFile(paths.ledgerPath);
      assert.equal((await sdk.switchSession(file)).cancelled, false);
      assert.equal(sdk.session.sessionManager.getSessionId(), ownerId);
      assert.notEqual(sdk.session.sessionManager, manager);
      assert.equal(inspector.isCurrent(), false);
      assert.equal(open(), undefined);
      assert.deepEqual(inspector.observeList().items, []);
      assert.match(staleTicket.confirm().message, /run selection changed/);
      assert.throws(() => admittedLaunch({ template: "never-run" }), /session is unavailable or changed/);
      assert.deepEqual(await readFile(paths.ledgerPath), ledger, "Reopen and the stale launcher leave the ledger intact");
      assert.equal(existsSync(join(paths.directory, "run-1")), false);
      const reopenedLaunch = launch as Launch | undefined, nextReady = join(root, "ready-1");
      assert.ok(reopenedLaunch);
      const next = capture(nextReady, () => reopenedLaunch({ template: template(nextReady) }));
      const nextBirth = births[1];
      assert.ok(nextBirth && sanity(nextBirth.pid) && next.process_identity);
      assert.deepEqual([next.ownerId, next.run, next.state_dir, next.pid], [ownerId, "run-1", join(paths.directory, "run-1"), nextBirth.pid]);
      assert.notEqual(next.run_instance_id, meta.run_instance_id);
      await waitForFile(nextReady);
      nextBirth.workloadPid = Number(await readFile(nextReady, "utf8"));
      assert.ok(sanity(nextBirth.workloadPid) && nextBirth.workloadPid !== nextBirth.pid && readProcessIdentity(nextBirth.workloadPid));
      await waitForStatus(next.state_dir, "running");
      assert.deepEqual(Object.keys(JSON.parse(await readFile(paths.ledgerPath, "utf8")).names), ["run-0", "run-1"]);
      assert.deepEqual(await readFile(file), saved);
      assert.equal((await sdk.newSession()).cancelled, false);
      assert.equal(getRunStatus(next.state_dir).status, "killed");
      for (let i = 0; i < 200 && !settled(nextBirth); i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(settled(nextBirth) && nextBirth.closed?.signal === "SIGKILL");
      assert.deepEqual(await readFile(file), saved);
    }
    assert.throws(() => admittedLaunch({ template: "never-run" }), /session is unavailable or changed/);
    assert.equal(existsSync(join(paths.directory, "run-1")), mode === "inspector");
    await assertPartialSlotUnchanged();
    assert.deepEqual(errors, []);
    for (let i = 0; i < 200 && !birth?.closed; i++) await new Promise(resolve => setTimeout(resolve, 25));
    const closed = birth?.closed;
    assert.ok(closed && Number.isFinite(closed.observedAt));
    if (mode === "inspector") assert.ok(dispatchAt !== undefined && closed.observedAt >= dispatchAt);
    assert.equal(closed.code, null);
    assert.equal(closed.signal, "SIGKILL");
    assert.equal(getRunStatus(expectedPath).status, "killed");
  }, () => withFixtureCleanup(async () => { await dispose?.(); }, async () => {
    // A reported stop and a settled result are not exit proof. Never delete uncertain native fixtures.
    assert.equal(births.length, spawnEntered, `Runner birth observation unavailable; retaining ${root}`);
    for (const birth of births) {
      assert.ok(sanity(birth.pid), `Runner PID unavailable; retaining ${root}`);
      for (let i = 0; i < 400 && !settled(birth); i++) {
        if (birth.workloadPid === undefined && existsSync(birth.ready)) birth.workloadPid = Number(await readFile(birth.ready, "utf8"));
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    assert.ok(births.every(settled), `Runner close or captured PID absence unproven; retaining ${root}`);
    await rm(root, { recursive: true, force: true });
  }));
}

test("Flat singleton admits one service across sessions, attaches compatibly and restarts in its own slot", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-singleton-"));
  const skillDir = join(root, "flat-service"), recipeDir = join(skillDir, "recipes"), recipe = join(recipeDir, "service.json"), ready = join(root, "ready");
  const workload = "const fs=require('node:fs'),p=process.argv[1],tmp=p+'.'+process.pid; fs.writeFileSync(tmp,String(process.pid)); fs.renameSync(tmp,p); setTimeout(() => {}, Number(process.argv[2]));";
  await mkdir(recipeDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: flat-service\ndescription: Test flat singleton.\n---\n");
  await writeFile(recipe, JSON.stringify({ async: true, singleton: true, args: ["source:string"], defaults: { source: "x" }, control: ["stop"],
    template: `${JSON.stringify(process.execPath)} -e ${JSON.stringify(workload)} ${JSON.stringify(ready)} 10000` }));
  const flatRoot = join(root, "flat");
  const scope = (ownerId: string) => ({ root: flatRoot, ownerId, sessionIsCurrent: () => true });
  const spawn = childProcess.spawn; const births: { pid?: number; close?: boolean; meta?: ReturnType<typeof startDirectSessionRun> }[] = [];
  t.mock.method(childProcess, "spawn", (...args: any[]) => {
    const child: childProcess.ChildProcess = Reflect.apply(spawn, childProcess, args);
    const birth: { pid?: number; close?: boolean; meta?: ReturnType<typeof startDirectSessionRun> } = { pid: child.pid };
    births.push(birth); child.once("close", () => { birth.close = true; }); return child;
  });
  syncBuiltinESMExports();
  await mkdir(flatRoot);
  for (const owner of ["flat-a", "flat-b"]) {
    const paths = directRunSessionPaths(flatRoot, owner)!;
    await mkdir(paths.directory);
    await writeFile(paths.ledgerPath, JSON.stringify({ schema: "run-names-v2", owner_id: owner, names: {} }));
  }
  await withFixtureCleanup(async () => {
    const first = startDirectSessionRun({ file: recipe }, process.cwd(), scope("flat-a"));
    births[0]!.meta = first;
    await waitForFile(ready);
    await waitForStatus(first.state_dir, "running");
    assert.equal(first.run, "flat-service", "A singleton is addressed by its Skill name alone");
    assert.equal(first.singleton, true);
    assert.equal(first.state_dir, join(directRunSessionPaths(flatRoot, "flat-a")!.directory, "flat-service"));
    await writeFile(join(first.state_dir, "checkpoint.json"), "{\"kept\":true}");
    assert.throws(() => startDirectSessionRun({ file: recipe }, process.cwd(), scope("flat-b")), /already running for another logical session/u);
    const sibling = startDirectSessionRun({ file: recipe }, process.cwd(), scope("flat-a"));
    assert.equal(sibling.reused, true);
    assert.equal(sibling.run_instance_id, first.run_instance_id);
    const original = await readFile(recipe, "utf8");
    await writeFile(recipe, JSON.stringify({ ...JSON.parse(original), control: [{ action: "stop", input: "none" }] }));
    assert.throws(() => startDirectSessionRun({ file: recipe }, process.cwd(), scope("flat-a")), /incompatible/u);
    await writeFile(recipe, original);
    assert.equal(births.length, 1, "Attachment never starts another process");
    assert.throws(() => startDirectSessionRun({ file: recipe, values: { source: "changed" } }, process.cwd(), scope("flat-a")), /incompatible/u);
    assert.deepEqual(fs.readdirSync(directRunSessionPaths(flatRoot, "flat-a")!.directory).filter(name => !name.startsWith(".")), [first.run]);
    killRun(first.state_dir);
    const firstBirth = births[0]!;
    for (let i = 0; i < 200 && !(firstBirth.close && readProcessLiveness(firstBirth.pid!) === "dead"); i += 1) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(firstBirth.close, true, `Stopped singleton runner close remains unproven; retaining ${root}`);
    await rm(ready, { force: true });
    const restarted = startDirectSessionRun({ file: recipe }, process.cwd(), scope("flat-a"));
    const restartBirth = births.find(birth => birth.pid === restarted.pid && birth.meta === undefined);
    assert.ok(restartBirth, `Restarted singleton has no captured birth; retaining ${root}`);
    restartBirth.meta = restarted;
    await waitForFile(ready);
    assert.equal(restarted.state_dir, first.state_dir, "The next execution takes over the same slot");
    assert.notEqual(restarted.run_instance_id, first.run_instance_id);
    assert.equal(await readFile(join(restarted.state_dir, "checkpoint.json"), "utf8"), "{\"kept\":true}");
    assert.equal(getRunStatus(restarted.state_dir).result, null, "The previous generation's evidence is replaced");
    assert.deepEqual(readTraceTail(restarted.state_dir).filter(event => event.kind === "run.start").map(event => (event.data as { run_instance_id: string }).run_instance_id),
      [restarted.run_instance_id]);
    // An ordinary Run holding a singleton's name is never taken over.
    const taken = join(directRunSessionPaths(flatRoot, "flat-b")!.directory, "flat-service");
    const ordinary = startDirectSessionRun({ run_id: "flat-service", template: "controlled-ordinary" }, process.cwd(), scope("flat-b"));
    const ordinaryBirth = births.find(birth => birth.pid === ordinary.pid && birth.meta === undefined)!;
    ordinaryBirth.meta = ordinary;
    for (const birth of births) {
      if (birth.meta?.process_identity && readProcessLiveness(birth.pid!) !== "dead") signalOwnedRunProcess(birth.pid!, "SIGKILL", birth.meta.process_identity);
      for (let i = 0; i < 200 && !birth.close; i += 1) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(birth.close, true, `Captured runner close remains unproven; retaining ${root}`);
    }
    assert.throws(() => startDirectSessionRun({ file: recipe }, process.cwd(), scope("flat-b")), /run:flat-service in this session holds another or unreadable Run/u);
    assert.equal(JSON.parse(await readFile(join(taken, "run.json"), "utf8")).run_instance_id, ordinary.run_instance_id);
    assert.equal(births.length, 3);
    // A killed runner leaves a "running" step record; its proven absence does not lock out another session.
    assert.equal(JSON.parse(await readFile(join(restarted.state_dir, "steps.json"), "utf8")).status, "running");
    await rm(ready, { force: true });
    const third = startFixtureRun(flatRoot, { file: recipe, ownerId: "flat-c" }, process.cwd());
    const thirdBirth = births.find(birth => birth.pid === third.pid && birth.meta === undefined)!;
    thirdBirth.meta = third;
    await waitForFile(ready);
    signalOwnedRunProcess(third.pid, "SIGKILL", third.process_identity!);
    for (let i = 0; i < 200 && !thirdBirth.close; i += 1) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(thirdBirth.close, true, `Captured runner close remains unproven; retaining ${root}`);
  }, async () => { await rm(root, { recursive: true, maxRetries: 10, retryDelay: 50 }); });
});

test("Singleton Skill Recipes reuse one compatible active Run and reject conflicting identity or values", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-singleton-"));
  const skillDir = join(root, "music-player");
  const recipeDir = join(skillDir, "recipes");
  const recipe = join(recipeDir, "playback.json");
  const alternateRecipe = join(recipeDir, "alternate.json");
  const stateDir = fixtureRunDir(root, "music-player", "session-a"), ready = join(root, "ready");
  const workload = "const fs=require('node:fs'),p=process.argv[1],tmp=p+'.'+process.pid; fs.writeFileSync(tmp,String(process.pid)); fs.renameSync(tmp,p); setTimeout(() => {}, Number(process.argv[2]));";
  const template = (duration: number) => `${JSON.stringify(process.execPath)} -e ${JSON.stringify(workload)} ${JSON.stringify(ready)} ${duration}`;
  await mkdir(recipeDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    "---\nname: music-player\ndescription: Test singleton.\n---\n",
  );
  await writeFile(
    recipe,
    JSON.stringify({
      async: true,
      singleton: true,
      args: ["source:string"],
      defaults: { source: "music" },
      control: ["stop"],
      template: template(10000),
    }),
  );
  await writeFile(
    alternateRecipe,
    JSON.stringify({
      async: true,
      singleton: true,
      args: ["source:string"],
      defaults: { source: "music" },
      control: ["stop"],
      template: template(20000),
    }),
  );
  type Birth = { pid: number | undefined; close?: { code: number | null; signal: NodeJS.Signals | null }; meta?: ReturnType<typeof startFixtureRun>; stopAttempted?: boolean };
  const births: Birth[] = [], workloads = new Set<number>(), spawn = childProcess.spawn;
  let dispatched = false, accepted = false;
  const spawnHook = t.mock.method(childProcess, "spawn", (...args: any[]) => {
    const child: childProcess.ChildProcess = Reflect.apply(spawn, childProcess, args);
    const birth: Birth = { pid: child.pid }; births.push(birth);
    child.once("close", (code, signal) => { birth.close = { code, signal }; });
    return child;
  });
  syncBuiltinESMExports();
  const settle = async (birth: Birth) => {
    assert.ok(typeof birth.pid === "number" && Number.isSafeInteger(birth.pid) && birth.pid > 0, `Unknown runner birth; retaining ${root}`);
    if (!birth.stopAttempted && readProcessLiveness(birth.pid) !== "dead" && birth.meta?.process_identity) {
      birth.stopAttempted = true;
      signalOwnedRunProcess(birth.pid, "SIGKILL", birth.meta.process_identity);
    }
    for (let i = 0; i < 200; i++) {
      if (birth.close && readProcessLiveness(birth.pid) === "dead") return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.fail(`Captured singleton runner close/absence remains unproven; retaining ${root}`);
  };
  try { await withFixtureCleanup(async () => {
    const launch = () => {
      dispatched = true;
      const meta = startFixtureRun(root, { file: recipe, ownerId: "session-a" }, process.cwd());
      if (!meta.reused) {
        const birth = births.find(item => item.pid === meta.pid && item.meta === undefined);
        assert.ok(birth, `Returned runner has no captured birth; retaining ${root}`); birth.meta = meta;
      }
      return meta;
    };
    const first = launch();
    await waitForFile(ready); // Producer admission and command launch precede deliberate metadata mutation.
    await waitForStatus(stateDir, "running");
    const rememberWorkload = async () => {
      const pid = Number(await readFile(ready, "utf8"));
      assert.ok(Number.isSafeInteger(pid) && pid > 0); workloads.add(pid);
    };
    await rememberWorkload();
    assert.equal(first.run, "music-player");
    assert.equal(first.singleton, true);
    const beforeReuse = await readFile(join(stateDir, "run.json"), "utf8");
    const reused = launch();
    assert.equal(reused.reused, true);
    assert.match(compactAsyncRunStatus(reused), /existing Run reused/);
    assert.doesNotMatch(compactAsyncRunStatus(first), /existing Run reused/);
    assert.equal(reused.pid, first.pid);
    assert.equal(reused.run_instance_id, first.run_instance_id);
    assert.equal(reused.createdAt, first.createdAt);
    assert.equal(await readFile(join(stateDir, "run.json"), "utf8"), beforeReuse);
    assert.throws(() => startFixtureRun(root, { file: recipe, ownerId: "session-a", values: { source: "other" } }, process.cwd()),
      /incompatible Recipe identity, owner, startup values or Control contract/);
    // Another singleton Recipe of the same Skill shares the name and never takes over a live service.
    assert.throws(() => startFixtureRun(root, { file: alternateRecipe, ownerId: "session-a" }, process.cwd()),
      /holds another or unreadable Run/);
    assert.throws(() => startFixtureRun(root, { file: recipe, run_id: "other", ownerId: "session-a" }, process.cwd()),
      /singleton Recipe run identity is run:music-player/);
    assert.equal(births.length, 1, "Reuse and refusals must not create another runner");
    await writeFile(join(stateDir, "workload-state.json"), "retained\n");
    births[0].stopAttempted = true; killRun(stateDir);
    await settle(births[0]);
    await rm(ready);
    const restarted = launch();
    await waitForFile(ready); await rememberWorkload();
    assert.equal(restarted.run, "music-player");
    assert.notEqual(restarted.run_instance_id, first.run_instance_id);
    assert.equal(await readFile(join(stateDir, "workload-state.json"), "utf8"), "retained\n");
    assert.equal(births.length, 2); births[1].stopAttempted = true; killRun(stateDir); accepted = true;
  }, async () => {
    assert.ok(!dispatched || births.length > 0, `Runner birth remains unknown; retaining ${root}`);
    for (const birth of [...births].reverse()) await settle(birth);
    for (const pid of workloads) {
      for (let i = 0; i < 200 && readProcessLiveness(pid) !== "dead"; i++) await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(readProcessLiveness(pid), "dead", `Captured workload absence remains unproven; retaining ${root}`);
    }
    for (const birth of births) assert.equal(readProcessLiveness(birth.pid!), "dead", `Fresh runner absence unproven; retaining ${root}`);
    for (const pid of workloads) assert.equal(readProcessLiveness(pid), "dead", `Fresh workload absence unproven; retaining ${root}`);
    if (accepted) await rm(root, { recursive: true, force: true });
    else t.diagnostic(`Failed singleton fixture retained: ${root}`);
  }); } finally { spawnHook.mock.restore(); syncBuiltinESMExports(); }
});

test("Singleton reuse rejects a terminal result while its runner process exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-singleton-terminal-"));
  const skillDir = join(root, "service");
  const recipeDir = join(skillDir, "recipes");
  const recipe = join(recipeDir, "worker.json");
  const stateDir = fixtureRunDir(root, "service", "session-a"), ready = join(root, "ready");
  let captured: ReturnType<typeof startFixtureRun> | undefined;
  await mkdir(recipeDir, { recursive: true });
  await writeFile(
    join(skillDir, "SKILL.md"),
    "---\nname: service\ndescription: Test singleton terminal boundary.\n---\n",
  );
  await writeFile(
    recipe,
    JSON.stringify({
      async: true,
      singleton: true,
      template: `${JSON.stringify(process.execPath)} -e ${JSON.stringify("require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(() => {}, 10000)")} ${JSON.stringify(ready)}`,
    }),
  );
  await withFixtureCleanup(async () => {
    const first = startFixtureRun(root, { file: recipe, ownerId: "session-a" }, process.cwd());
    assert.equal(first.state_dir, stateDir);
    captured = first;
    await waitForFile(ready); // Mutate evidence only after the real workload crossed producer admission.
    await waitForStatus(stateDir, "running");
    await writeFile(
      join(stateDir, "result.json"),
      JSON.stringify({ code: 0, completedAt: new Date().toISOString() }),
    );
    assert.throws(
      () =>
        startFixtureRun(root, { file: recipe, ownerId: "session-a" }, process.cwd()),
      /active owned process/,
    );
  }, async () => {
    if (!captured) return; // A throwing start does not prove that no process was born.
    await stopCapturedFixtureRun(captured, stateDir);
    await rm(root, { recursive: true, force: true });
  });
});

test("Async run controls fail closed on persisted process identity mismatch", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-process-identity-"));
  const stateDir = fixtureRunDir(root, "identity"), ready = join(root, "ready");
  const template = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("require('node:fs').writeFileSync(process.argv[1], 'ready'); setTimeout(() => {}, 30000)")} ${JSON.stringify(ready)}`;
  let captured: ReturnType<typeof startFixtureRun> | undefined;
  await withFixtureCleanup(async () => {
    const meta = startFixtureRun(root, { run_id: "identity", singleton: true, singleton_run_id: "identity", singleton_recipe_id: "fixture/identity", template }, process.cwd());
    captured = meta;
    assert.equal(typeof meta.process_identity?.start_time, "string");
    await waitForFile(ready);
    assert.deepEqual(readProcessIdentity(meta.pid), meta.process_identity, "Live runner identity must be readable before persisted-only mutation");
    const runPath = join(stateDir, "run.json");
    const stored = JSON.parse(await readFile(runPath, "utf8"));
    await writeFile(
      runPath,
      JSON.stringify({
        ...stored,
        process_identity: {
          ...stored.process_identity,
          start_time: `${stored.process_identity.start_time}-reused`,
        },
      }),
    );
    assert.throws(
      () =>
        startFixtureRun(root, { run_id: "identity", singleton: true, singleton_run_id: "identity", singleton_recipe_id: "fixture/identity", template }, process.cwd()),
      /identity does not match the live pid/,
    );
    assert.doesNotThrow(() => process.kill(meta.pid, 0));
    const status = getRunStatus(stateDir);
    assert.equal(status.process_identity_status, "owner_mismatch");
    const cancelled = killRun(stateDir);
    assert.equal(cancelled.killed, false);
    assert.equal(cancelled.process_identity_status, "owner_mismatch");
    assert.doesNotThrow(() => process.kill(meta.pid, 0));
    await writeFile(runPath, JSON.stringify(stored));
  }, async () => {
    if (!captured) return;
    await stopCapturedFixtureRun(captured, stateDir);
    await rm(root, { recursive: true, force: true });
  });
});

test(
  "Async runs capture process identity from a symlinked launch cwd",
  { skip: process.platform !== "linux" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-symlink-cwd-"));
    const realCwd = join(root, "real-cwd");
    const aliasCwd = join(root, "alias-cwd");
    const stateDir = fixtureRunDir(root, "symlink-cwd");
    try {
      await mkdir(realCwd);
      await symlink(realCwd, aliasCwd, "dir");
      const meta = startFixtureRun(root,
        {
          run_id: "symlink-cwd",
          template: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 3000)"`,
        },
        aliasCwd,
      );
      assert.equal(meta.process_identity?.cwd, await realpath(realCwd));
      assert.equal(getRunStatus(stateDir).process_identity_status, "valid");
      killRun(stateDir);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("Async runs write state files and finish", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-"));
  const stateDir = fixtureRunDir(root, "hello");
  try {
    const meta = startFixtureRun(root,
      {
        run_id: "hello",
        template: `${JSON.stringify(process.execPath)} -e "console.log('hello ' + process.argv[1])" {name}`,
        values: { name: "world" },
      },
      process.cwd(),
    );
    assert.equal(meta.run, "hello");
    assert.equal(meta.state_schema, "run-kernel-v1");
    assert.equal(meta.ownerId, "fixture-owner");
    assert.equal(meta.values.actor_address, undefined);
    assert.equal(meta.values.communication_file, undefined);
    assert.equal(meta.values.default_room, undefined);
    assert.equal(meta.values.trace_file, join(stateDir, "trace.jsonl"));
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    const status = getRunStatus(stateDir);
    assert.equal(status.status, "done");
    assert.match(
      await readFile(join(stateDir, "trace.jsonl"), "utf8"),
      /"kind":"run\.(start|runner\.start|done)"/,
    );
    assert.match(
      await readFile(join(stateDir, "stdout.txt"), "utf8"),
      /hello world/,
    );
    const evidence = JSON.parse(
      await readFile(join(stateDir, "steps.json"), "utf8"),
    );
    assert.equal(evidence.version, 1);
    assert.equal(evidence.run, "hello");
    assert.equal(evidence.status, "done");
    const list = observeDirectActorInspectorList(root, meta.ownerId!, () => true);
    const ordinary = list.items.find(row => row.run === meta.run);
    assert.ok(ordinary);
    assert.deepEqual(list.readControl(ordinary)?.readiness, { state: "not_applicable" });
    assert.equal(evidence.commands.length, 1);
    assert.equal(evidence.commands[0].id, "command-001");
    assert.equal(evidence.commands[0].semantic_acceptance, "not_required");
    assert.deepEqual(evidence.commands[0].attempts, [
      {
        attempt: 1,
        code: 0,
        native_exit_code: 0,
        killed: false,
        stdout: {
          path: "stdout.txt",
          bytes: 12,
        },
        stderr: {
          bytes: 0,
        },
      },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async runs publish a declared JSON actor response and keep the raw step capture", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-extract-json-"));
  const stateDir = fixtureRunDir(root, "extract-json");
  let settled = false;
  try {
    const envelope = join(root, "agy.mjs");
    await writeFile(
      envelope,
      'process.stdout.write(JSON.stringify({ status: "SUCCESS", response: "CLEAN ANSWER", conversation_id: "c-1" }));',
    );
    startFixtureRun(root, {
      run_id: "extract-json",
      template: {
        defaults: { profile: "agy" },
        template: [
          { when: "profile == pi", template: `${JSON.stringify(process.execPath)} -e "console.log('pi branch')"` },
          {
            result_extract: {
              from: "stdout",
              format: "json",
              ok_values: ["SUCCESS"],
              status_path: "status",
              text_path: "response",
            },
            template: `${JSON.stringify(process.execPath)} ${JSON.stringify(envelope)}`,
            when: "profile == agy",
          },
          { when: "profile != agy", template: `${JSON.stringify(process.execPath)} -e "console.log('other branch')"` },
        ],
      },
    }, root);
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    assert.equal(getRunStatus(stateDir).status, "done");
    const output = result.output as Readonly<import("../lib/runs-outcomes.ts").RunPrimaryTextOutput>;
    assert.equal(output.text_basis, "actor_response");
    assert.equal(output.preview, "CLEAN ANSWER");
    assert.equal(await readFile(output.source.path, "utf8"), "CLEAN ANSWER");
    assert.match(
      await readFile(join(stateDir, "step-1.stdout.txt"), "utf8"),
      /"status":"SUCCESS"/,
    );
    const evidence = JSON.parse(
      await readFile(join(stateDir, "steps.json"), "utf8"),
    );
    assert.equal(evidence.commands.length, 1);
    assert.equal(evidence.commands[0].id, "command-001");
    assert.deepEqual(evidence.commands[0].attempts[0].stdout, {
      path: "step-1.stdout.txt",
      bytes: Buffer.byteLength(await readFile(join(stateDir, "step-1.stdout.txt"), "utf8")),
    });
    await waitForRunProcessExit(stateDir);
    settled = true;
  } finally {
    if (settled) await rm(root, { recursive: true, force: true });
  }
});

test("External review pipeline carries opaque data and retained citations through argv and stdin after extraction", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-pipeline-"));
  const stateDir = fixtureRunDir(root, "route-evidence");
  const script = join(root, "envelope.mjs");
  await writeFile(script, [
    'import { readFileSync } from "node:fs";',
    'const input = process.argv[2] ?? readFileSync(0, "utf8");',
    'const data = "literal {model} with spaces";',
    'if (input.startsWith("merge") && (!input.includes(data) || !input.includes("steps.json#command-001"))) process.exit(3);',
    'if (input.startsWith("normalize") && (!input.includes("merged") || !input.includes("steps.json#command-001") || !input.includes("steps.json#command-002"))) process.exit(4);',
    'const answer = input.startsWith("review") ? data : input.startsWith("merge") ? "merged" : "Status: complete steps.json#command-001 steps.json#command-002";',
    'console.log(JSON.stringify({ result: "ACTOR_REVIEW_RESULT\\n" + answer }));',
  ].join("\n"));
  const cmd = JSON.stringify(process.execPath) + " " + JSON.stringify(script);
  startFixtureRun(root, { run_id: "route-evidence",
    template: ["reviewer", "merger", "normalizer"].map((stage, i) => ({
      actorRecipeContext: { alias: stage }, failure: "root" as const,
      defaults: { prompt: ["review", "merge", "normalize"][i] },
      ...(i === 1 ? { pipeline_prompt: "argv" as const, template: cmd + " {prompt}" }
        : { pipeline_prompt: "stdin" as const, template: cmd, stdin: "{prompt}" }),
      result_extract: { from: "stdout" as const, format: "json" as const, text_path: "result" },
      accept_output: "review_evidence" as const,
    })),
  }, root);
  const result = await waitForResult(stateDir);
  await waitForRunProcessExit(stateDir);
  assert.equal(result.code, 0, JSON.stringify(result));
  const evidence = JSON.parse(await readFile(join(stateDir, "steps.json"), "utf8"));
  assert.equal(evidence.report_evidence.complete_allowed, true);
  assert.deepEqual(evidence.commands.map((item: any) => item.semantic_acceptance), ["accepted", "accepted", "accepted"]);
  assert.doesNotMatch(evidence.commands[1].command, /literal/);
  await rm(root, { recursive: true, force: true });
});

test("Async runs publish a declared result file and keep the raw step capture", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-extract-file-"));
  const stateDir = fixtureRunDir(root, "extract-file");
  const script = join(root, "codex.mjs");
  let settled = false;
  try {
    await writeFile(
      script,
      [
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const stateDir = process.argv[2];',
        'console.log("raw harness progress log");',
        'writeFileSync(join(stateDir, "final.md"), "# Final\\nclean file answer\\n");',
      ].join("\n"),
    );
    startFixtureRun(root, {
      run_id: "extract-file",
      template: {
        result_extract: { format: "text", from: "file", path: "{state_dir}/final.md" },
        template: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)} {state_dir}`,
      },
    }, root);
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    const output = result.output as Readonly<import("../lib/runs-outcomes.ts").RunPrimaryTextOutput>;
    assert.equal(output.text_basis, "actor_response");
    assert.equal(output.preview, "# Final\nclean file answer\n");
    assert.equal(await readFile(output.source.path, "utf8"), "# Final\nclean file answer\n");
    assert.match(
      await readFile(join(stateDir, "step-1.stdout.txt"), "utf8"),
      /raw harness progress log/,
    );
    await waitForRunProcessExit(stateDir);
    settled = true;
  } finally {
    if (settled) await rm(root, { recursive: true, force: true });
  }
});

test("Async runs keep an explicit identity result_extract bound as the actor response", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-extract-identity-"));
  const stateDir = fixtureRunDir(root, "extract-identity");
  let settled = false;
  try {
    startFixtureRun(root, {
      run_id: "extract-identity",
      template: {
        result_extract: { from: "stdout", format: "text" },
        template: `${JSON.stringify(process.execPath)} -e "process.stdout.write('IDENTICAL ANSWER')"`,
      },
    }, root);
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    const output = result.output as Readonly<import("../lib/runs-outcomes.ts").RunPrimaryTextOutput>;
    // An explicit extraction is the answer even when its text equals the captured stream.
    assert.equal(output.text_basis, "actor_response");
    assert.equal(await readFile(join(stateDir, "stdout.txt"), "utf8"), "IDENTICAL ANSWER");
    await waitForRunProcessExit(stateDir);
    settled = true;
  } finally {
    if (settled) await rm(root, { recursive: true, force: true });
  }
});

test("Async runs fail closed when a declared result extraction rejects an exit-zero envelope", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-extract-error-"));
  const stateDir = fixtureRunDir(root, "extract-timeout");
  let settled = false;
  try {
    const envelope = join(root, "agy-timeout.mjs");
    await writeFile(
      envelope,
      'process.stdout.write(JSON.stringify({ status: "TIMEOUT", response: "partial output" }));',
    );
    startFixtureRun(root, {
      run_id: "extract-timeout",
      template: {
        result_extract: {
          from: "stdout",
          format: "json",
          ok_values: ["SUCCESS"],
          status_path: "status",
          text_path: "response",
        },
        template: `${JSON.stringify(process.execPath)} ${JSON.stringify(envelope)}`,
      },
    }, root);
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 1);
    assert.equal(getRunStatus(stateDir).status, "failed");
    assert.match(
      await readFile(join(stateDir, "stderr.txt"), "utf8"),
      /result_extract failed: status "TIMEOUT" is not in ok_values/,
    );
    // The rejected envelope stays as the raw captured step output, never as the answer.
    assert.match(
      await readFile(join(stateDir, "step-1.stdout.txt"), "utf8"),
      /"status":"TIMEOUT"/,
    );
    assert.equal(existsSync(join(stateDir, "stdout.txt")), false);
    const evidence = JSON.parse(
      await readFile(join(stateDir, "steps.json"), "utf8"),
    );
    assert.deepEqual(evidence.commands[0].attempts[0].stdout.path, "step-1.stdout.txt");
    await waitForRunProcessExit(stateDir);
    settled = true;
  } finally {
    if (settled) await rm(root, { recursive: true, force: true });
  }
});

test("Async review evidence rejects marker prefixes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-review-marker-"));
  const stateDir = fixtureRunDir(root, "review-marker");
  try {
    startFixtureRun(root,
      {
        run_id: "review-marker",
        template: {
          accept_output: "review_evidence",
          template: `${JSON.stringify(process.execPath)} -e "console.log('ACTOR_REVIEW_RESULT_BOGUS')"`,
        },
      },
      process.cwd(),
    );
    const result = await waitForResult(stateDir);
    const evidence = await waitForJsonStatus(
      join(stateDir, "steps.json"),
      "failed",
    );
    assert.equal(result.code, 65);
    assert.equal(evidence.status, "failed");
    assert.equal(evidence.commands[0].effective_exit_code, 65);
    assert.equal(evidence.commands[0].semantic_acceptance, "rejected");
    const trace = (await readFile(join(stateDir, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const commandDone = trace.find(
      (event) => event.kind === "command.done" && event.data?.code === 65,
    );
    assert.equal(commandDone.data.code, 65);
    assert.equal(commandDone.attention, undefined);
    assert.equal(commandDone.level, "error");
    assert.match(commandDone.summary, /code 65/);
    const progress = await waitForJsonField(
      join(stateDir, "steps.json"),
      "status",
      "failed",
    );
    assert.equal(progress.status, "failed");
    assert.equal(progress.failures[0].code, 65);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async review evidence accepts a large marker from complete capture", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-large-review-marker-"));
  const stateDir = fixtureRunDir(root, "large-review-marker");
  try {
    startFixtureRun(root,
      {
        run_id: "large-review-marker",
        template: {
          accept_output: "review_evidence",
          template: `${JSON.stringify(process.execPath)} -e "process.stdout.write(['ACTOR_REVIEW_RESULT','X'.repeat(1100000)].join(String.fromCharCode(10)))"`,
        },
      },
      process.cwd(),
    );
    const result = await waitForResult(stateDir);
    const evidence = await waitForJsonStatus(
      join(stateDir, "steps.json"),
      "done",
    );
    assert.equal(result.code, 0);
    assert.equal(evidence.status, "done");
    assert.equal(evidence.commands[0].semantic_acceptance, "accepted");
    assert.equal(evidence.commands[0].stdout_truncated, true);
    assert.equal(evidence.commands[0].stdout_bytes, 1_100_020);
  } finally {
    try {
      await waitForRunProcessExit(stateDir);
    } catch {
      // Best-effort synchronization before recursive cleanup.
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("Async review reports fail closed when complete evidence references are missing", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-review-evidence-"));
  const stateDir = fixtureRunDir(root, "review-evidence");
  try {
    startFixtureRun(root,
      {
        run_id: "review-evidence",
        template: [
          {
            actorRecipeContext: { alias: "reviewer", name: "reviewer" },
            accept_output: "review_evidence",
            template: `${JSON.stringify(process.execPath)} -e "console.log(['ACTOR_REVIEW_RESULT','review'].join(String.fromCharCode(10)))"`,
          },
          {
            actorRecipeContext: { alias: "normalizer", name: "normalizer" },
            accept_output: "review_evidence",
            template: `${JSON.stringify(process.execPath)} -e "console.log(['ACTOR_REVIEW_RESULT','## Status','complete'].join(String.fromCharCode(10)))"`,
          },
        ],
      },
      process.cwd(),
    );
    const result = await waitForResult(stateDir);
    const evidence = JSON.parse(
      await readFile(join(stateDir, "steps.json"), "utf8"),
    );
    assert.equal(result.code, 65, JSON.stringify(evidence));
    assert.equal(result.failure_reason, "incomplete review report evidence");
    assert.equal(evidence.status, "failed");
    assert.equal(evidence.report_evidence.claims_complete, true);
    assert.equal(evidence.report_evidence.complete_allowed, false);
    assert.deepEqual(evidence.report_evidence.missing, [
      "steps.json#command-001",
    ]);
    const trace = (await readFile(join(stateDir, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const commandDone = trace.filter((event) => event.kind === "command.done");
    assert.equal(commandDone.length, 2);
    assert.equal(
      commandDone.every((event) => event.attention === undefined),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async runs persist bounded high-volume command captures", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-capture-"));
  const stateDir = fixtureRunDir(root, "capture");
  try {
    startFixtureRun(root,
      {
        run_id: "capture",
        template: `${JSON.stringify(process.execPath)} -e "process.stdout.write('A'.repeat(1100000)); process.stderr.write('B'.repeat(1100000))"`,
      },
      process.cwd(),
    );
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    const trace = await readFile(join(stateDir, "trace.jsonl"), "utf8");
    assert.match(trace, /"stdout_bytes":1100000/);
    assert.match(trace, /"stderr_bytes":1100000/);
    assert.match(trace, /"stdout_truncated":true/);
    assert.match(trace, /"stderr_truncated":true/);
    // The only command's streams are the Run's own files; no second copy remains.
    assert.equal((await readFile(join(stateDir, "stdout.txt"), "utf8")).length, 1100000);
    assert.equal((await readFile(join(stateDir, "stderr.txt"), "utf8")).length, 1100000);
    assert.deepEqual((await readdir(stateDir)).filter(name => name.startsWith("step-")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async lifecycle status files preserve terminal semantics", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-lifecycle-"));
  const exitedDir = join(root, "exited-before-result");
  const cancelledDir = join(root, "cancelled-before-result");
  const killedDir = join(root, "killed-before-result");
  try {
    await mkdir(exitedDir, { recursive: true });
    await writeFile(
      join(exitedDir, "run.json"),
      JSON.stringify({ pid: 0, run: "exited-before-result", state_dir: exitedDir }),
    );
    await writeFile(join(exitedDir, "trace.jsonl"), `${JSON.stringify({ kind: "run.start" })}\n`);
    assert.equal(getRunStatus(exitedDir).status, "exited");
    assert.match(await readFile(join(exitedDir, "trace.jsonl"), "utf8"), /run\.start/);
    await mkdir(cancelledDir, { recursive: true });
    await writeFile(
      join(cancelledDir, "run.json"),
      JSON.stringify({ pid: 0, run: "cancelled-before-result", state_dir: cancelledDir }),
    );
    await writeFile(join(cancelledDir, "trace.jsonl"), `${JSON.stringify({ kind: "run.cancel" })}\n`);
    assert.equal(getRunStatus(cancelledDir).status, "cancelled");
    await mkdir(killedDir, { recursive: true });
    await writeFile(
      join(killedDir, "run.json"),
      JSON.stringify({ pid: 0, run: "killed-before-result", state_dir: killedDir }),
    );
    await writeFile(join(killedDir, "trace.jsonl"), `${JSON.stringify({ kind: "run.kill" })}\n`);
    assert.equal(getRunStatus(killedDir).status, "killed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("A declaration cannot impersonate a canonical Run file", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-shadow-"));
  const stateDir = fixtureRunDir(root, "shadowed"), capture = captureFixtureBirths(t), errors: unknown[] = [];
  try {
    assert.throws(
      () => startFixtureRun(root, {
        run_id: "shadowed",
        artifacts: { summary: "{state_dir}/result.json", log: "{state_dir}/stdout.txt" },
        template: `${JSON.stringify(process.execPath)} -e "console.log('x')"`,
      }, process.cwd()),
      /shadows a canonical Run file/,
    );
    assert.throws(
      () => startFixtureRun(root, {
        run_id: "shadowed-execution",
        artifacts: { outcome: join(fixtureRunDir(root, "shadowed-execution"), "steps.json") },
        template: `${JSON.stringify(process.execPath)} -e "console.log('x')"`,
      }, process.cwd()),
      /shadows a canonical Run file/,
    );
    assert.equal(existsSync(stateDir), false);
    assert.equal(existsSync(fixtureRunDir(root, "shadowed-execution")), false);
    for (const [name, file, declaration] of [
      ["shadowed-endpoint", "endpoint.json", "{state_dir}/endpoint.json"],
      ["shadowed-controls", "controls.jsonl", { path: join(fixtureRunDir(root, "shadowed-controls"), "controls.jsonl") }],
      ["shadowed-request", "launch-request-0123456789abcdef.json", "{state_dir}/launch-request-0123456789abcdef.json"],
    ] as const) {
      assert.throws(() => startFixtureRun(root, {
        run_id: name,
        artifacts: { fake: declaration },
        template: `${JSON.stringify(process.execPath)} -e "console.log('x')"`,
      }, process.cwd()), (error: unknown) => error instanceof Error &&
        error.message.startsWith("Run artifact declaration shadows a canonical Run file: ") && error.message.endsWith(file));
      assert.equal(existsSync(fixtureRunDir(root, name)), false, "No Run slot is created");
    }
    assert.equal(capture.births.length, 0);
    const meta = startFixtureRun(root, {
      run_id: "shadowed-allowed",
      artifacts: { report: "{state_dir}/reports/review.md", copy: "{state_dir}/evidence/result.json",
        index: "{state_dir}/context-index.json" },
      template: `${JSON.stringify(process.execPath)} -e "console.log('x')"`,
    }, process.cwd());
    const birth = bindFixtureBirth(capture.births, meta.pid);
    await joinFixtureRunners([{ birth, path: join(meta.state_dir, "result.json") }]);
    assert.equal(meta.artifacts?.copy, `${meta.state_dir}/evidence/result.json`);
    assert.equal(meta.artifacts?.index, `${meta.state_dir}/context-index.json`);
    assert.equal(existsSync(join(meta.state_dir, "context-index.json")), false, "The kernel does not write a context index");
    assert.equal(existsSync(join(meta.state_dir, "evidence")), false, "The kernel does not write an export");
  } catch (error) { errors.push(error); }
  finally {
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (!errors.length) try {
      for (const birth of capture.births) requireFreshFixtureAbsence(birth);
      await rm(root, { recursive: true, force: true });
    } catch (error) { errors.push(error); }
    if (errors.length) t.diagnostic(`Declaration fixture retained: ${root}`);
  }
  throwFixtureErrors(errors);
});

test("Async runs emit command completion Trace events", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-"));
  const stateDir = fixtureRunDir(root, "command-trace");
  const longArg = "x".repeat(220);
  try {
    startFixtureRun(root,
      {
        run_id: "command-trace",
        defaults: { report_path: "{state_dir}/report.md" },
        artifacts: {
          report: "{report_path}",
          summary: "{state_dir}/summary.md",
        },
        template: `${JSON.stringify(process.execPath)} -e "console.log('artifact')" ${longArg}`,
      },
      process.cwd(),
    );
    await waitForResult(stateDir);
    const trace = (await readFile(join(stateDir, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const commandDone = trace.find(
      (entry) => entry.kind === "command.done" && typeof entry.summary === "string",
    )!;
    const status = getRunStatus(stateDir);
    assert.deepEqual(status.artifacts, {
      report: `${stateDir}/report.md`,
      summary: `${stateDir}/summary.md`,
    });
    assert.equal(commandDone.kind, "command.done");
    assert.equal(Object.hasOwn(commandDone, "type"), false);
    assert.equal(Object.hasOwn(commandDone, "to"), false);
    assert.equal(Object.hasOwn(commandDone, "from"), false);
    assert.equal(commandDone.attention, undefined);
    assert.match(String(commandDone.summary), /completed with code 0/);
    assert.equal(String(commandDone.summary).includes(longArg), false);
    // The full command text is recorded once, at its start; completion refers to it by id.
    const commandStart = trace.find((entry) => entry.kind === "command.start")!;
    assert.match(String((commandStart.data as Record<string, unknown>).command), new RegExp(longArg));
    assert.equal((commandStart.data as Record<string, unknown>).command_id, (commandDone.data as Record<string, unknown>).command_id);
    const commandData = commandDone.data as Record<string, unknown>;
    const result = JSON.parse(await readFile(join(stateDir, "result.json"), "utf8"));
    assert.equal(commandData.artifacts, undefined);
    assert.equal(commandData.artifact_inventory, undefined);
    assert.equal(result.artifact_inventory, undefined);
    assert.equal(Object.hasOwn(commandDone, "body"), false);
    for (const copied of ["command", "run_files", "stdout_file", "stderr_file", "prompt_file", "session_dir"]) {
      assert.equal(Object.hasOwn(commandData, copied), false, copied);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async runs expose failed terminal status", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-"));
  const stateDir = fixtureRunDir(root, "failed");
  try {
    startFixtureRun(root,
      {
        run_id: "failed",
        template: `${JSON.stringify(process.execPath)} -e "process.exit(7)"`,
      },
      process.cwd(),
    );
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 7);
    assert.equal(getRunStatus(stateDir).status, "failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("A singleton restart clears all prior bounded evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-"));
  const stateDir = fixtureRunDir(root, "restart");
  try {
    startFixtureRun(root,
      {
        run_id: "restart",
        singleton: true, singleton_run_id: "restart", singleton_recipe_id: "fixture/restart",
        template: `${JSON.stringify(process.execPath)} -e "console.log('first')"`,
      },
      process.cwd(),
    );
    await waitForResult(stateDir);
    assert.equal(getRunStatus(stateDir).status, "done");
    await waitForRunProcessExit(stateDir);
    for (let index = 0; index < Limits.TRACE_JOURNAL_MAX_EVENTS + 1; index += 1)
      appendRunTraceEvent(stateDir, { kind: "restart.pressure", data: { index } });
    for (let index = 0; index < Limits.RUN_CONTROL_PENDING_LIMIT; index += 1)
      appendRunControlInStateDir(stateDir, {
        action: "pause", input: { index }, run_instance_id: String(getRunStatus(stateDir).run_instance_id),
      });
    await writeFile(join(stateDir, "endpoint.json"), "{}\n");
    assert.equal(summarizeRunTraceJournal(readObservedTrace(stateDir)).compacted, true);
    startFixtureRun(root,
      {
        run_id: "restart",
        singleton: true, singleton_run_id: "restart", singleton_recipe_id: "fixture/restart",
        template: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 1000)"`,
      },
      process.cwd(),
    );
    const status = getRunStatus(stateDir);
    assert.equal(status.status, "running");
    assert.equal(status.result, null);
    assert.equal(existsSync(join(stateDir, "controls.jsonl")), false);
    assert.equal(existsSync(join(stateDir, "endpoint.json")), false);
    const trace = readObservedTrace(stateDir);
    const kinds = trace.events.map(({ event }) => event.kind);
    assert.equal(kinds.includes("run.start"), true);
    assert.equal(kinds.includes("restart.pressure"), false);
    assert.equal(summarizeRunTraceJournal(trace).compacted, false);
  } finally {
    try {
      killRun(stateDir);
    } catch {}
    await waitForRunProcessExit(stateDir);
    await rm(root, { recursive: true, force: true });
  }
});

test("Async runs persist coordinator owner ids", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-"));
  const stateDir = fixtureRunDir(root, "owned", "session-a");
  try {
    const meta = startFixtureRun(root,
      {
        run_id: "owned",
        ownerId: "session-a",
        template: `${JSON.stringify(process.execPath)} -e "console.log('owned')"`,
      },
      process.cwd(),
    );
    assert.equal(meta.ownerId, "session-a");
    await waitForResult(stateDir);
    assert.equal(getRunStatus(stateDir).ownerId, "session-a");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async runs can start from recipe files with overrides", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-"));
  const stateDir = fixtureRunDir(root, "override-run");
  const file = join(root, "say.json");
  try {
    await writeFile(
      file,
      JSON.stringify(
        {
          control: [{ action: "continue", input: "required" }],
          template: `${JSON.stringify(process.execPath)} -e "console.log(process.argv[1] + ' ' + process.argv[2])" {greeting} {name}`,
          values: { greeting: "hello", name: "file" },
        },
        null,
        2,
      ),
    );
    const meta = startFixtureRun(root,
      { file: "./say.json", run_id: "override-run", values: { name: "override" } },
      root,
    );
    assert.equal(meta.run, "override-run");
    assert.equal(meta.recipe, "say");
    assert.equal(meta.values.greeting, "hello");
    assert.deepEqual(meta.control, ["continue"]);
    assert.deepEqual(meta.control_inputs, { continue: "required" });
    assert.deepEqual(JSON.parse(await readFile(join(meta.state_dir, "run.json"), "utf8")).control_inputs, meta.control_inputs);
    assert.equal(meta.values.name, "override");
    assert.equal(meta.values.run_id, "override-run");
    assert.equal(meta.values.state_dir, stateDir);
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    assert.match(
      await readFile(join(stateDir, "stdout.txt"), "utf8"),
      /hello override/,
    );
  } finally {
    // Accepted result data can precede final Trace publication and process exit.
    if (existsSync(join(stateDir, "run.json"))) await waitForRunProcessExit(stateDir);
    await rm(root, { recursive: true, force: true });
  }
});

test("Async file Recipes expand runtime-owned recipe directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-origin-"));
  const skillDir = join(root, "skill");
  const recipeDir = join(skillDir, "recipes");
  const stateDir = fixtureRunDir(root, "origin");
  try {
    await mkdir(recipeDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "# Skill\n");
    const file = join(recipeDir, "origin.json");
    await writeFile(
      file,
      JSON.stringify({
        artifacts: { report: "{recipe_dir}/report.md" },
        defaults: { helper: "{skill_dir}/scripts/helper.mjs" },
        template: `${JSON.stringify(process.execPath)} -e "console.log(process.argv[1] + '|' + process.argv[2] + '|' + process.argv[3])" {recipe_dir} {skill_dir} {helper}`,
      }),
    );
    const meta = startFixtureRun(root,
      {
        file,
        run_id: "origin",
        values: { recipe_dir: "/caller", skill_dir: "/caller-skill" },
      },
      process.cwd(),
    );
    assert.equal(meta.values.recipe_dir, recipeDir);
    assert.equal(meta.values.skill_dir, skillDir);
    assert.deepEqual(meta.artifacts, { report: `${recipeDir}/report.md` });
    await waitForResult(stateDir);
    assert.equal(
      (await readFile(join(stateDir, "stdout.txt"), "utf8")).trim(),
      `${recipeDir}|${skillDir}|${skillDir}/scripts/helper.mjs`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async Recipe values follow caller then values then defaults then inline precedence", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-precedence-"));
  const file = join(root, "mode.json");
  try {
    await writeFile(
      file,
      JSON.stringify({
        args: ["mode:enum(inline,default,bound,caller)=inline"],
        defaults: { mode: "default" },
        values: { mode: "bound" },
        template: `${JSON.stringify(process.execPath)} -e "console.log(process.argv[1])" {mode}`,
      }),
    );
    const bound = startFixtureRun(root, { file, run_id: "bound" }, process.cwd()), boundState = bound.state_dir;
    assert.equal(bound.values.mode, "bound");
    await waitForResult(boundState);
    const caller = startFixtureRun(root, { file, run_id: "caller", values: { mode: "caller" } }, process.cwd()),
      callerState = caller.state_dir;
    assert.equal(caller.values.mode, "caller");
    await waitForResult(callerState);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async Recipes reject invalid typed values and unknown defaults before launch", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-contract-"));
  try {
    const invalidEnum = join(root, "invalid-enum.json");
    await writeFile(
      invalidEnum,
      JSON.stringify({
        args: ["mode:enum(check,fix)=check"],
        values: { mode: "delete" },
        template: "echo {mode}",
      }),
    );
    assert.throws(
      () => startFixtureRun(root, { file: invalidEnum, run_id: "invalid" }, process.cwd()),
      /Argument mode must be one of: check, fix/,
    );
    const unknownDefault = join(root, "unknown-default.json");
    await writeFile(
      unknownDefault,
      JSON.stringify({
        args: ["mode:enum(check,fix)"],
        defaults: { typo: "check" },
        template: "echo {mode}",
      }),
    );
    assert.throws(
      () => startFixtureRun(root, { file: unknownDefault, run_id: "unknown" }, process.cwd()),
      /Unknown Recipe default argument: typo/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async runs reject disabled recipe files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-disabled-"));
  const file = join(root, "disabled.json");
  try {
    await writeFile(
      file,
      JSON.stringify({ disabled: true, template: "echo disabled" }, null, 2),
    );
    assert.throws(
      () => startFixtureRun(root, { file, run_id: "disabled-run" }, process.cwd()),
      /Template recipe is disabled:/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async runs can start from Markdown recipe files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-md-"));
  const file = join(root, "say-md.md");
  try {
    await writeFile(
      file,
      [
        "---",
        "defaults:",
        "  greeting: hello",
        "---",
        "",
        "```template",
        `${JSON.stringify(process.execPath)} -e "console.log(process.argv[1])" {greeting}`,
        "```",
        "",
      ].join("\n"),
    );
    const meta = startFixtureRun(root, { file }, process.cwd()), stateDir = meta.state_dir;
    assert.equal(meta.recipe, "say-md");
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    assert.match(await readFile(join(stateDir, "stdout.txt"), "utf8"), /hello/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async runs persist recipe context bundles for file-backed recipes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-context-"));
  const child = join(root, "child.json");
  const parent = join(root, "parent.json");
  try {
    await writeFile(
      child,
      JSON.stringify({ template: `${JSON.stringify(process.execPath)} -e "console.log('child')"` }),
    );
    await writeFile(
      parent,
      JSON.stringify({
        imports: { child_step: "child.json" },
        template: [{ name: "child_step" }],
      }),
    );
    const meta = startFixtureRun(root, { file: parent }, process.cwd()), stateDir = meta.state_dir;
    assert.equal(meta.recipe_context_records?.length, 2);
    assert.deepEqual(
      meta.recipe_context_records?.map((record) => ({
        alias: record.alias,
        importPath: record.import_path,
        logicalReference: record.logical_reference,
        name: record.name,
        role: record.role,
        sourceKind: record.source_kind,
      })),
      [
        {
          alias: undefined,
          importPath: [],
          logicalReference: "parent.json",
          name: "parent",
          role: "entry",
          sourceKind: "explicit_file_recipe",
        },
        {
          alias: "child_step",
          importPath: ["child_step"],
          logicalReference: "child.json",
          name: "child",
          role: "import",
          sourceKind: "explicit_file_recipe",
        },
      ],
    );
    assert.match(JSON.stringify(meta.template), /actorRecipeContext/);
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async Skill Recipes capture logical provenance and private physical source", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-skill-context-"));
  const skillDir = join(root, "sample");
  const recipeDir = join(skillDir, "recipes");
  try {
    await mkdir(recipeDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "# Sample\n");
    await writeFile(join(recipeDir, "task.json"), JSON.stringify({ template: "echo ok" }));
    const skillContext = createActiveSkillRecipeContext([
      { name: "sample", baseDir: skillDir },
    ]);
    const meta = startFixtureRun(root, { file: "sample/task" }, process.cwd(),
      { skillContext }), stateDir = meta.state_dir;
    assert.deepEqual(meta.recipe_context_records?.map((record) => ({
      logicalReference: record.logical_reference,
      role: record.role,
      skill: record.skill,
      sourceFile: record.source_file,
      sourceKind: record.source_kind,
    })), [{
      logicalReference: "sample/task",
      role: "entry",
      skill: "sample",
      sourceFile: join(recipeDir, "task.json"),
      sourceKind: "active_skill_component",
    }]);
    await waitForResult(stateDir);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async Pi commands persist owned session provenance in review evidence", {
  skip: process.platform === "win32" ? "uses a POSIX shebang fake pi executable" : false,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-session-"));
  const stateDir = fixtureRunDir(root, "session-run");
  const fakePi = join(root, "pi");
  let settled = false;
  try {
    await writeFile(
      fakePi,
      [
        "#!/usr/bin/env node",
        'const { mkdirSync, writeFileSync } = require("node:fs");',
        'const { join } = require("node:path");',
        'const index = process.argv.indexOf("--session-dir");',
        'if (index >= 0) {',
        '  const dir = process.argv[index + 1];',
        '  mkdirSync(dir, { recursive: true });',
        '  writeFileSync(join(dir, "session.jsonl"), JSON.stringify({ type: "session", version: 3, id: "test", cwd: process.cwd() }) + "\\n");',
        '}',
        'console.log("done");',
      ].join("\n"),
    );
    await chmod(fakePi, 0o755);
    startFixtureRun(root, { run_id: "session-run", template: `${fakePi} -p inspect turns` }, process.cwd());
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    const evidence = JSON.parse(
      await readFile(join(stateDir, "steps.json"), "utf8"),
    );
    assert.equal(evidence.commands[0].session_dir, "sessions/command-001");
    assert.deepEqual(evidence.commands[0].session_files, [
      "sessions/command-001/session.jsonl",
    ]);
    assert.match(evidence.commands[0].command, /--session-dir/);
    const output = result.output as Readonly<import("../lib/runs-outcomes.ts").RunPrimaryTextOutput>;
    assert.equal(output.text_basis, "actor_response"); assert.equal(output.upstream_truncated, false);
    assert.equal(await readFile(output.source.path, "utf8"), "done\n");
    assert.doesNotMatch(output.preview, /--session-dir|inspect turns/);
    const nontextDir = fixtureRunDir(root, "json-session-run");
    startFixtureRun(root, { run_id: "json-session-run", template: `${fakePi} --mode json -p inspect turns` }, process.cwd());
    const nontext = await waitForResult(nontextDir);
    assert.equal(nontext.code, 0); assert.equal(nontext.output, null); assert.equal(nontext.output_unavailable, "response_format_unsupported");
    await waitForRunProcessExit(stateDir); await waitForRunProcessExit(nontextDir); settled = true;
  } finally {
    if (settled) await rm(root, { recursive: true, force: true });
  }
});

test("Async runs allow recipes to opt out of actor recipe context", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-context-off-"));
  const file = join(root, "quiet.json");
  try {
    await writeFile(
      file,
      JSON.stringify({
        actor_context: false,
        template: `${JSON.stringify(process.execPath)} -e "console.log('quiet')"`,
      }),
    );
    const meta = startFixtureRun(root, { file }, process.cwd()), stateDir = meta.state_dir;
    assert.equal(meta.recipe_context_records, undefined);
    assert.doesNotMatch(JSON.stringify(meta.template), /actorRecipeContext/);
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Recipe files can put command-template flags at the recipe top level", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-"));
  const file = join(root, "parallel.json");
  try {
    await writeFile(
      file,
      JSON.stringify(
        {
          parallel: true,
          template: [
            `${JSON.stringify(process.execPath)} -e "console.log('left')"`,
            `${JSON.stringify(process.execPath)} -e "console.log('right')"`,
          ],
        },
        null,
        2,
      ),
    );
    const meta = startFixtureRun(root, { file }, process.cwd()), stateDir = meta.state_dir;
    assert.equal(meta.run, "parallel-0");
    assert.equal(typeof meta.template, "object");
    assert.equal(Array.isArray(meta.template), false);
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    const stdout = await readFile(join(stateDir, "stdout.txt"), "utf8");
    assert.match(stdout, /left/);
    assert.match(stdout, /right/);
    const trace = (await readFile(join(stateDir, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const commandDone = trace.filter((event) => event.kind === "command.done");
    assert.equal(commandDone.length, 2);
    assert.equal(
      commandDone.every((event) => event.attention === undefined),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Parallel branch failure remains Trace-only when the root Run succeeds", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-soft-quorum-"));
  const session = directRunSessionPaths(root, "session-a")!.directory, stateDir = join(session, "soft-quorum");
  try {
    assert.ok(admitDirectRunSession(root, "session-a", () => true));
    const attention = createDirectRunAttentionState();
    observeDirectRunAttention(attention, root, "session-a", () => true);
    startFixtureRun(root,
      {
        ownerId: "session-a",
        run_id: "soft-quorum",
        template: [
          {
            parallel: true,
            template: [
              `${JSON.stringify(process.execPath)} -e "console.log('usable')"`,
              `${JSON.stringify(process.execPath)} -e "process.exit(7)"`,
            ],
          },
          `${JSON.stringify(process.execPath)} -e "process.stdin.pipe(process.stdout)"`,
        ],
      },
      process.cwd(),
    );
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    const trace = (await readFile(join(stateDir, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const commandDone = trace.filter((event) => event.kind === "command.done");
    assert.equal(commandDone.length, 3);
    assert.deepEqual(
      commandDone
        .map((event) => Number((event.data as Record<string, unknown>).code))
        .sort(),
      [0, 0, 7],
    );
    assert.equal(
      commandDone.every((event) => event.attention === undefined),
      true,
    );
    const state = createRunUiObservationState();
    const select = () => readDirectRunDeliverySnapshot(state, root, "session-a", () => true)!.snapshot;
    const snapshot = select();
    assert.equal(snapshot.transitions.length, 1);
    assert.equal(snapshot.transitions[0].run, "soft-quorum");
    const offered: unknown[] = [], offer = (event: unknown) => { offered.push(event); };
    observeDirectRunAttention(attention, root, "session-a", () => true, { ordinary: offer, steer: offer });
    assert.deepEqual(offered, []);
    pruneRunUiObservationState(state, snapshot);
    assert.equal(select().transitions.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Recipe imports execute under repeated parallel parent nodes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-"));
  const child = join(root, "child.json");
  const parent = join(root, "parent.json");
  try {
    await writeFile(
      child,
      JSON.stringify(
        {
          args: ["word:string"],
          template: `${JSON.stringify(process.execPath)} -e "console.log(process.argv[1])" {word}-{index}-{_index}`,
        },
        null,
        2,
      ),
    );
    await writeFile(
      parent,
      JSON.stringify(
        {
          imports: {
            node: {
              from: "child.json",
              values: { word: "base" },
            },
          },
          repeat: 3,
          parallel: true,
          failure: "branch",
          template: {
            name: "node",
            values: { word: "{index}" },
          },
        },
        null,
        2,
      ),
    );
    const meta = startFixtureRun(root, { file: parent }, process.cwd()), stateDir = meta.state_dir;
    assert.equal(meta.run, "parent-0");
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    assert.match(String(result.command), /0-0-00/);
    const stdout = await readFile(join(stateDir, "stdout.txt"), "utf8");
    assert.match(stdout, /0-0-00/);
    assert.match(stdout, /1-1-01/);
    assert.match(stdout, /2-2-02/);
    const trace = (await readFile(join(stateDir, "trace.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const commandDone = trace.filter((event) => event.kind === "command.done");
    assert.equal(commandDone.length, 3);
    assert.equal(
      commandDone.every((event) => event.attention === undefined),
      true,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("Async run process control maps Windows force kill to taskkill tree", () => {
  assert.deepEqual(getRunProcessSignalPlan(1234, "SIGKILL", "win32"), {
    args: ["/PID", "1234", "/T", "/F"],
    command: "taskkill",
    signalTarget: "processTree",
  });
  assert.deepEqual(getRunProcessSignalPlan(1234, "SIGTERM", "win32"), {
    args: ["/PID", "1234", "/T"],
    command: "taskkill",
    signalTarget: "processTree",
  });
});

test("Async kill finalizes in-flight review evidence", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-interrupted-evidence-"));
  try {
    {
      const stateDir = fixtureRunDir(root, "review-killed");
      startFixtureRun(root,
        {
          run_id: "review-killed",
          template: {
            accept_output: "review_evidence",
            template: `${JSON.stringify(process.execPath)} -e "process.stdout.write('partial');setInterval(()=>{},1000)"`,
          },
        },
        process.cwd(),
      );
      let runningEvidence: any;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        try {
          runningEvidence = JSON.parse(
            await readFile(join(stateDir, "steps.json"), "utf8"),
          );
          if (runningEvidence.commands?.[0]?.status === "running") break;
        } catch {
          // Runner has not initialized evidence yet.
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(runningEvidence?.commands?.[0]?.status, "running");
      const captureFile = join(
        stateDir,
        "step-1.stdout.txt",
      );
      await waitForFileContent(captureFile, /partial/, 7);
      killRun(stateDir);
      await waitForStatus(stateDir, "killed");
      const evidence = JSON.parse(
        await readFile(join(stateDir, "steps.json"), "utf8"),
      );
      assert.equal(evidence.status, "killed");
      assert.equal(evidence.commands[0].status, "killed");
      assert.equal(evidence.commands[0].killed, true);
      assert.equal(
        evidence.commands[0].effective_exit_code,
        137,
      );
      assert.equal(evidence.commands[0].semantic_acceptance, "interrupted");
      assert.equal(evidence.commands[0].attempts.length, 1);
      assert.equal(evidence.commands[0].attempts[0].stdout.bytes, 7);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async run status keeps killed runs diagnosable with stale progress", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-killed-stale-progress-"));
  const stateDir = join(root, "stale-progress");
  try {
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, "run.json"),
      `${JSON.stringify({ created_at: new Date().toISOString(), pid: 0, run: "stale-progress", state_dir: stateDir })}\n`,
    );
    await writeFile(
      join(stateDir, "trace.jsonl"),
      `${JSON.stringify({ kind: "run.kill", data: { signal: "SIGKILL" }, ts: new Date().toISOString() })}\n`,
    );
    await writeFile(
      join(stateDir, "steps.json"),
      `${JSON.stringify({ active_subagents: 2, status: "running" })}\n`,
    );
    const status = getRunStatus(stateDir);
    assert.equal(status.status, "killed");
    assert.deepEqual(status.progress, { phase: "running", activeSubagents: 2 });
    assert.match(await readFile(join(stateDir, "trace.jsonl"), "utf8"), /run\.kill/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async run kill terminates matching stuck runs", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-"));
  const stateDir = fixtureRunDir(root, "stuck");
  try {
    startFixtureRun(root,
      {
        run_id: "stuck",
        template: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 5000)"`,
      },
      process.cwd(),
    );
    for (let i = 0; i < 20; i++) {
      if (getRunStatus(stateDir).status === "running") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const result = killRun(stateDir);
    assert.equal(result.killed, true, JSON.stringify(result));
    assert.equal(result.signal, "SIGKILL");
    const status = await waitForStatus(stateDir, "killed");
    assert.equal(status.status, "killed");
    const handled = status.terminal_handled as Record<string, unknown>;
    assert.deepEqual(handled, {
      event: "run.kill",
      signal: "SIGKILL",
      ts: handled.ts,
    });
    const progress = status.progress as Record<string, unknown>;
    assert.equal(progress.phase, "killed");
    assert.equal(Object.hasOwn(progress, "activeSubagents"), false);
    assert.match(await readFile(join(stateDir, "trace.jsonl"), "utf8"), /"kind":"run\.kill"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Canonical kill rejects a replacement run generation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-generation-fence-"));
  const stateDir = fixtureRunDir(root, "replacement", "session-a");
  try {
    startFixtureRun(root,
      {
        ownerId: "session-a",
        run_id: "replacement",
        template: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 5000)"`,
      },
      process.cwd(),
    );
    const current = getRunStatus(stateDir);
    const result = killRun(stateDir, {
      ownerId: "session-a",
      runInstanceId: "superseded-instance",
    });
    assert.equal(result.killed, false);
    assert.equal(result.reason, "run generation changed");
    assert.equal(getRunStatus(stateDir).status, "running");
    assert.equal(
      getRunStatus(stateDir).run_instance_id,
      current.run_instance_id,
    );
  } finally {
    try {
      killRun(stateDir);
    } catch {
      /* best effort */
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("Same-directory restart cannot cross held canonical control", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-control-restart-race-"));
  const stateDir = fixtureRunDir(root, "replacement", "session-a");
  const readyPath = join(root, "control-ready");
  const releasePath = join(root, "control-release");
  const blockedPath = join(root, "restart-blocked");
  const controlConfig = join(root, "control.json");
  const restartConfig = join(root, "restart.json");
  const workers: Promise<unknown>[] = [];
  try {
    startFixtureRun(root,
      {
        ownerId: "session-a",
        run_id: "replacement",
        singleton: true, singleton_run_id: "replacement", singleton_recipe_id: "fixture/replacement",
        template: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 150)"`,
      },
      process.cwd(),
    );
    await waitForResult(stateDir);
    await waitForRunProcessExit(stateDir);
    const initial = getRunStatus(stateDir);
    await writeFile(controlConfig, JSON.stringify({
      mode: "control",
      readyPath,
      releasePath,
      stateDir,
    }));
    await writeFile(restartConfig, JSON.stringify({
      blockedPath,
      mode: "restart",
      root,
      stateDir,
    }));
    const runWorker = (config: string) =>
      execFileAsync(process.execPath, [
        "--experimental-strip-types",
        controlRaceWorker,
        config,
      ]);
    const waitForFile = async (path: string) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (existsSync(path)) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`Timed out waiting for ${path}`);
    };
    const settle = <T>(promise: Promise<T>) =>
      promise.then(
        (value) => ({ ok: true as const, value }),
        (error) => ({ error, ok: false as const }),
      );
    const control = settle(runWorker(controlConfig));
    workers.push(control);
    await waitForFile(readyPath);
    const restart = settle(runWorker(restartConfig));
    workers.push(restart);
    await waitForFile(blockedPath);
    try {
      assert.equal(getRunStatus(stateDir).run_instance_id, initial.run_instance_id);
      assert.notEqual(getRunStatus(stateDir).status, "running");
    } finally {
      await writeFile(releasePath, "release\n");
    }
    const outcomes = await Promise.all([control, restart]);
    assert.equal(outcomes[0]!.ok, true);
    assert.equal(outcomes[1]!.ok, true);
    const replacement = getRunStatus(stateDir);
    assert.equal(replacement.status, "running");
    assert.notEqual(replacement.run_instance_id, initial.run_instance_id);
    assert.equal(replacement.ownerId, "session-a");
  } finally {
    await writeFile(releasePath, "release\n");
    await Promise.all(workers);
    try {
      killRun(stateDir);
    } catch {
      /* best effort */
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("Parent teardown reports corrupt flat state as a discovery failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-parent-teardown-corrupt-"));
  const ownerId = "session-a", { directory } = directRunSessionPaths(root, ownerId)!;
  const corruptDir = claimRunStateDirectory(join(directory, "corrupt-0"), "corrupt-0");
  try {
    await writeFile(join(corruptDir, "run.json"), "{not-json\n");
    const result = teardownDirectSessionRuns(root, ownerId, () => true, { trigger: "session_shutdown:reload" });
    assert.equal(result.attempted, 0);
    assert.equal(result.discoveryFailed, 1);
    assert.equal(result.failed, 1);
    assert.equal(result.discoveryFailures[0]?.path, corruptDir);
    assert.equal(existsSync(join(root, "teardown")), false, "No root-level summary is persisted");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Async kill consistently classifies completed-run races as not running", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-completed-cancel-"));
  try {
    for (let iteration = 0; iteration < 30; iteration += 1) {
      const stateDir = fixtureRunDir(root, `done-${iteration}`);
      startFixtureRun(root,
        {
          run_id: `done-${iteration}`,
          template: `${JSON.stringify(process.execPath)} -e "console.log('done')"`,
        },
        process.cwd(),
      );
      await waitForResult(stateDir);
      const result = killRun(stateDir);
      assert.equal(result.killed, false, JSON.stringify(result));
      assert.equal(result.reason, "not running", JSON.stringify(result));
      assert.equal("process_identity_status" in result, false);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Real ordinary Runs publish their own output files once and never retry a failed result commit", async () => {
  for (const mode of ["success", "workload_failure", "silent_failure", "result_eio"]) {
    const root = await mkdtemp(join(tmpdir(), "pi-actors-primary-live-"));
    const session = directRunSessionPaths(root, "primary-fixture")!.directory, stateDir = join(session, "primary-live");
    const previousAgent = process.env.PI_CODING_AGENT_DIR; const previousOptions = process.env.NODE_OPTIONS;
    let pid: number | undefined; let settled = false;
    try {
      const text = "HEAD🌍\n" + "x".repeat(128 * 1024) + "\nBearer printed-as-is\nTAIL🌈";
      const failing = mode === "workload_failure" || mode === "silent_failure";
      const script = join(root, "emit.cjs"); await writeFile(script, `${mode === "silent_failure" ? "" : `process.stdout.write(${JSON.stringify(text)});`}` +
        `${mode === "workload_failure" ? 'process.stderr.write("boom: printed reason\\n");' : ""}process.exitCode=${failing ? 7 : 0};`);
      const preload = join(root, "fault.mjs"); const attemptsPath = join(root, "result-attempts.txt");
      await writeFile(preload, `
        import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
        const rename = fs.renameSync; let attempts = 0;
        fs.renameSync = function(from, to, ...args) {
          if (String(to) === ${JSON.stringify(join(stateDir, "result.json"))}) {
            fs.writeFileSync(${JSON.stringify(attemptsPath)}, String(++attempts));
            if (${JSON.stringify(mode)} === "result_eio" && attempts === 1) throw Object.assign(Error("fixture result EIO"), {code:"EIO"});
          }
          return Reflect.apply(rename, fs, [from, to, ...args]);
        };
        syncBuiltinESMExports();
      `);
      process.env.PI_CODING_AGENT_DIR = join(root, "agent");
      process.env.NODE_OPTIONS = `${previousOptions ?? ""} --import=${JSON.stringify(pathToFileURL(preload).href)}`;
      const run = startFixtureRun(root, { run_id: "primary-live", ownerId: "primary-fixture", template: "{node} {script}", values: { node: process.execPath, script },
        artifacts: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`declared-${i}`, join(root, `never-created-${i}.bin`)])) }, root);
      pid = run.pid; assert.ok(pid);
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previousOptions;
      for (let i = 0; i < 200 && !settled; i++) { settled = readProcessLiveness(pid) === "dead"; if (!settled) await new Promise(resolve => setTimeout(resolve, 25)); }
      assert.equal(settled, true);
      const metadata = JSON.parse(await readFile(join(stateDir, "run.json"), "utf8"));
      const names = await readdir(stateDir);
      assert.deepEqual(names.filter(name => name === "evidence" || name.startsWith("step-") || name === "context-index.json"), []);
      if (mode === "result_eio") {
        assert.equal(names.includes("result.json"), false);
        assert.equal(await readFile(attemptsPath, "utf8"), "1", "No fallback synthetic result after precommit failure");
        continue;
      }
      const result = JSON.parse(await readFile(join(stateDir, "result.json"), "utf8"));
      assert.equal(result.code, failing ? 7 : 0); assert.equal(result.terminal_acceptance, "natural");
      assert.equal(await readFile(attemptsPath, "utf8"), "1");
      for (const field of ["artifact_inventory", "artifact_inventory_protocol", "result_diagnostics", "result_diagnostics_protocol"]) {
        assert.equal(Object.hasOwn(result, field), false, field);
      }
      // A failed Run answers with its errors; one that printed none still reports the runner's own reason.
      const source = join(stateDir, failing ? "stderr.txt" : "stdout.txt"), body = await readFile(source, "utf8");
      const output = result.output;
      assert.equal(output.source.path, source); assert.equal(output.source.run_instance_id, metadata.run_instance_id);
      assert.equal(output.bytes_total, Buffer.byteLength(body)); assert.equal(output.chars_total, [...body].length);
      assert.equal(output.chars_shown + output.chars_omitted, output.chars_total);
      assert.equal(Buffer.from(body).subarray(output.shown_bytes.start, output.shown_bytes.end).toString("utf8"), output.preview);
      assert.equal(output.redacted, false);
      if (mode === "workload_failure") assert.equal(body, "boom: printed reason\n");
      else if (mode === "silent_failure") { assert.match(body, /\S/); assert.equal(names.includes("stdout.txt"), false); }
      else {
        assert.equal(body, text, "Output is published exactly as printed");
        assert.equal(names.includes("stderr.txt"), false, "An empty stream is not a file");
      }
      const reading = readRunCompletionOutput(stateDir, metadata);
      assert.equal(reading.state, "available");
      if (reading.state === "available") {
        assert.deepEqual(reading.original_output, output);
        assert.ok(body.startsWith(reading.output.preview)); assert.equal(reading.unchanged(), true);
      }
      const { readDirectRunDeliverySnapshot, createRunUiObservationState, collectRunCompletionBatchMembers } = await import("../lib/observability.ts");
      const { formatRunCompletionBatchMessage } = await import("../lib/run-delivery.ts");
      const { admitRunCompletionBatch, readRunDeliveryJournal } = await import("./fixtures/delivery-journal.ts");
      const { transitions } = readDirectRunDeliverySnapshot(createRunUiObservationState(), root, "primary-fixture", () => true)!.snapshot;
      const members = collectRunCompletionBatchMembers(transitions);
      assert.equal(members.length, 1); assert.deepEqual(members[0].primary_text, { output });
      assert.equal(members[0].output, undefined); assert.equal(members[0].exit_code, failing ? 7 : undefined);
      assert.equal(Object.keys(members[0].artifacts ?? {}).length, 5);
      const packet = admitRunCompletionBatch({ members, ownerId: "primary-fixture", tempDir: root });
      const message = formatRunCompletionBatchMessage(packet);
      assert.equal(formatRunCompletionBatchMessage(readRunDeliveryJournal(root, "primary-fixture").completion_batch!), message);
      assert.ok(message.includes(JSON.stringify(basename(source))));
      assert.equal(message.includes("exit_code: 7"), failing);
      assert.ok(!message.includes(output.source.sha256));
      // A later change to the published file withholds the completion read.
      await writeFile(source, `${body}later`);
      assert.deepEqual(readRunCompletionOutput(stateDir, metadata), { state: "unavailable", reason: "source_invalid" });
    } finally {
      if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
      if (previousOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previousOptions;
      if (pid && !settled) throw Error("Captured fixture runner exit remains unproven; retaining state");
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("Run recipe projection preserves env null unsets and redacts secret literals", () => {
  const meta = {
    template: {
      env: { CI: "1", OPENAI_API_KEY: "sk-projection-secret", OTHER_KEY: null },
      template: "echo ok",
    },
  };
  const projected = createRunRecipeEvidenceRedactor(meta)({
    env: {
      CI: "1",
      OPENAI_API_KEY: "sk-projection-secret",
      OTHER_KEY: null,
      ANTHROPIC_API_KEY: null,
    },
  }) as Record<string, unknown>;
  const env = projected.env as Record<string, unknown>;
  assert.equal(env.CI, "1");
  assert.equal(env.OPENAI_API_KEY, "[REDACTED]");
  assert.equal(env.OTHER_KEY, null);
  assert.equal(env.ANTHROPIC_API_KEY, null);
  const mask = capturedSecretMask(meta);
  assert.equal(
    mask("token=sk-projection-secret"),
    "token=[REDACTED]",
  );
});

test("Run recipe projection preserves actor profile metadata with privacy intact", () => {
  const profile = {
    kind: "external_harness",
    harness: "antigravity",
    binary: "agy",
    harness_version: "1.5.27",
    model: "gemini-4-neon-high",
    reasoning: "high",
    capabilities: ["research", "execution"],
    isolation: "sandbox",
    auth_mode: "native",
    check_command: "agy usage --output-format json",
  };
  const meta = {
    template: {
      profile,
      env: { CI: "1", OPENAI_API_KEY: "sk-projection-secret" },
      template: "echo ok",
    },
  };
  const projected = createRunRecipeEvidenceRedactor(meta)(meta.template) as Record<string, unknown>;
  // Safe profile fields survive the read-only projection unchanged.
  assert.deepEqual(projected.profile, profile);
  const env = projected.env as Record<string, unknown>;
  assert.equal(env.CI, "1");
  // Existing secret privacy still applies beside the preserved profile.
  assert.equal(env.OPENAI_API_KEY, "[REDACTED]");
  // The Inspector Recipe view projects the same captured template read-only.
  const view = projectRunRecipe(meta as Record<string, unknown>);
  assert.deepEqual(
    (view.launch.template as Record<string, unknown>).profile,
    profile,
  );
});

test("Async runs apply declarative cwd, large stdin and env with lineage intact", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-runs-context-"));
  const workRoot = await mkdtemp(join(tmpdir(), "pi-actors-runs-context-work-"));
  const stateDir = fixtureRunDir(root, "exec-context");
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "ambient-paid-key";
  try {
    const line = "\u{1F30D} stdin payload line for declarative transport";
    const prompt = `${line}\r\n`.repeat(3000);
    assert.ok(Buffer.byteLength(prompt) > 128 * 1024);
    // The helper lives in a file: command templates expand {...} placeholders, so a
    // brace-bearing inline "-e" script would be parsed as template content.
    const helper = join(root, "read-context.mjs");
    await writeFile(
      helper,
      [
        "const chunks = [];",
        "process.stdin.on('data', (chunk) => chunks.push(chunk));",
        "process.stdin.on('end', () => {",
        "  const buf = Buffer.concat(chunks);",
        "  let crlf = 0;",
        "  for (let i = 0; i + 1 < buf.length; i += 1)",
        "    if (buf[i] === 13 && buf[i + 1] === 10) crlf += 1;",
        "  process.stdout.write(JSON.stringify({",
        "    cwd: process.cwd(),",
        "    marker: process.env.PI_ACTORS_TEST_MARKER,",
        "    openai: typeof process.env.OPENAI_API_KEY,",
        "    lineage: process.env.PI_ACTORS_DELIVERY_OWNER_ID,",
        "    bytes: buf.length,",
        "    crlf,",
        "  }));",
        "});",
        "",
      ].join("\n"),
    );
    const meta = startFixtureRun(
      root,
      {
        run_id: "exec-context",
        template: {
          cwd: workRoot,
          stdin: "{prompt}",
          env: {
            PI_ACTORS_TEST_MARKER: "context-ok",
            OPENAI_API_KEY: null,
          },
          template: `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)}`,
        },
        values: { prompt },
      },
      process.cwd(),
    );
    const result = await waitForResult(stateDir);
    assert.equal(result.code, 0);
    const observed = JSON.parse(
      await readFile(join(stateDir, "stdout.txt"), "utf8"),
    );
    assert.equal(await realpath(observed.cwd), await realpath(workRoot));
    assert.equal(observed.marker, "context-ok");
    assert.equal(observed.openai, "undefined");
    assert.equal(observed.lineage, meta.delivery_owner_id);
    assert.equal(observed.bytes, Buffer.byteLength(prompt));
    assert.equal(observed.crlf, 3000);
  } finally {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
    await rm(workRoot, { recursive: true, force: true });
  }
});

});

await describe("Control integration", { concurrency: false }, async () => {

async function writeNamedPipeEndpoint(
  stateDir: string,
  runInstanceId: string,
): Promise<void> {
  await writeFile(
    join(stateDir, "endpoint.json"),
    `${JSON.stringify({
      path: "named-pipe-test",
      ready_at: new Date().toISOString(),
      run_instance_id: runInstanceId,
      type: "named-pipe",
    })}\n`,
  );
}

test("Runtime kill bypasses actor-local Control saturation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-kill-saturation-"));
  const stateDir = fixtureRunDir(root, "saturated", "session-a");
  const meta = startFixtureRun(root, { ownerId: "session-a", run_id: "saturated",
    template: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"` }, process.cwd());
  try {
    for (let index = 0; index < Limits.RUN_CONTROL_PENDING_LIMIT; index += 1)
      appendRunControlInStateDir(stateDir, {
        action: "pause", input: { index }, run_instance_id: meta.run_instance_id,
      });
    const killed = killRun(stateDir, { ownerId: "session-a", runInstanceId: meta.run_instance_id });
    assert.equal(killed.killed, true);
    assert.equal(readControlRecords(stateDir).length, Limits.RUN_CONTROL_PENDING_LIMIT);
    assert.equal(readControlRecords(stateDir).every(({ status }) => status === "queued"), true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Awaited Control facade preserves delivery and lifecycle-release failures without unlocking transport", { skip: process.platform !== "linux" }, async (t) => {
  // Live-host identity is observed, but this controlled port launches/signals no runner/socket and proves no host/native exit.
  for (const phase of ["delivery-error", "delivery-ok", "preflight-error", "preflight-aggregate", "preflight-undefined", "preflight-primitive", "preflight-hostile"] as const)
    for (const releaseFails of [false, true]) {
      const pid = process.pid, run = `control-release-${randomUUID()}`, generation = randomUUID(), owner = "control-release-owner";
      const stateDir = join(getRunStateRoot(), run); const identity = readProcessIdentity(pid);
      claimRunStateDirectory(stateDir, run);
      const meta = { run, state_dir: stateDir, run_instance_id: generation, ownerId: owner, pid, process_identity: identity, control: ["pause"] };
      writeJsonAtomic(join(stateDir, "run.json"), meta);
      writeJsonAtomic(join(stateDir, "fixture-frame.json"), { ...meta, kind: "controlled_live_host_port", host_exit: "not_asserted" });
      t.diagnostic(`Live-host Control fixture retained: ${stateDir}; phase=${phase}; host_exit=not_asserted; release_fault=${releaseFails}`);
      assert.ok(Number.isSafeInteger(pid) && pid > 0 && identity && generation && owner && stateDir);
      writeJsonAtomic(join(stateDir, "endpoint.json"), { type: "named-pipe", path: "CONTROLLED_PORT_NO_SOCKET", run_instance_id: generation });
      const underlying = new Error("private delivery cause"); const transport = new AggregateError([underlying, undefined], "controlled transport fault", { cause: underlying });
      let coerced = 0;
      const preflight: unknown = phase === "preflight-undefined" ? undefined : phase === "preflight-primitive" ? 0
        : phase === "preflight-hostile" ? { [Symbol.toPrimitive]() { coerced++; throw new Error("must not coerce facade error"); } }
        : phase === "preflight-aggregate" ? new AggregateError([underlying, undefined], "original admission aggregate", { cause: underlying })
        : Object.assign(new Error("original admission rejection", { cause: underlying }), { details: { private: true } });
      const releaseFault = new Error("controlled lifecycle release fault");
      const lock = mutationLockPath(join(stateDir, ".lifecycle")); const mkdir = fs.mkdirSync;
      let releases = 0, sends = 0, payloadBytes = 0, wire: { id: string } | undefined, transportSettled = false;
      let enter!: () => void, resolveSend!: (bytes: number) => void, rejectSend!: (error: unknown) => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const options = { ownerId: owner, namedPipeSend: (_path: string, payload: string) => {
        sends++; payloadBytes = Buffer.byteLength(payload); wire = JSON.parse(payload);
        return new Promise<number>((resolve, reject) => { resolveSend = resolve; rejectSend = reject; enter(); });
      } };
      if (phase.startsWith("preflight")) Object.defineProperty(options, "ownerId", { get() { throw preflight; } });
      const hook = t.mock.method(fs, "mkdirSync", ((...args: Parameters<typeof fs.mkdirSync>) => {
        if (String(args[0]).startsWith(lock + ".reclaim.") && String(args[0]).endsWith(".pending")) {
          releases++; if (releaseFails) throw releaseFault;
        }
        return Reflect.apply(mkdir, fs, args);
      }) as typeof fs.mkdirSync);
      syncBuiltinESMExports();
      const pending = sendRunControl(stateDir, { action: "pause", run_instance_id: generation }, options);
      const observation = pending.then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
      try {
        if (!phase.startsWith("preflight")) {
          await Promise.race([entered, observation.then(() => { throw new Error("Control never reached the admitted transport"); })]);
          assert.ok(wire?.id); assert.equal(releases, 0);
          const contention = new Error("lifecycle remains held across awaited transport");
          assert.throws(() => acquireStateStartLock(stateDir, { onContention() { throw contention; } }), error => error === contention);
          assert.equal(updateRunControlStatusInStateDir(stateDir, wire.id, "claimed"), true);
          assert.equal(updateRunControlStatusInStateDir(stateDir, wire.id, "handled"), true);
          transportSettled = true;
          if (phase === "delivery-ok") resolveSend(payloadBytes); else rejectSend(transport);
        }
        const outcome = await observation;
        assert.equal(releases, 1); assert.equal(coerced, 0);
        if (phase === "delivery-ok" && !releaseFails) {
          assert.equal(outcome.ok, true); if (outcome.ok) { assert.equal(outcome.value.delivery, "delivered"); assert.equal(outcome.value.control_id, wire?.id); }
        } else {
          assert.equal(outcome.ok, false); if (outcome.ok) assert.fail("Unexpected successful Control");
          const error: unknown = outcome.error;
          if (phase === "delivery-ok") assert.equal(error, releaseFault, "A release-only failure remains exact");
          else {
            let original: unknown = error;
            if (releaseFails) {
              assert.ok(error instanceof AggregateError); assert.equal(error.errors.length, 2); assert.equal(error.errors[1], releaseFault);
              original = error.errors[0]; assert.equal(error.cause, original);
              assert.equal(Object.getOwnPropertyDescriptor(error, "cause")?.enumerable, false);
              assert.equal(Object.getOwnPropertyDescriptor(error, "errors")?.enumerable, false);
              assert.deepEqual(Object.keys(error), []);
            }
            if (phase.startsWith("preflight")) {
              assert.equal(original, preflight, "Original value/aggregate is not coerced, rebuilt or flattened");
              if (releaseFails && phase === "preflight-undefined") assert.equal(Object.hasOwn(error as object, "cause"), true);
            } else {
              assert.ok(original instanceof Error); assert.equal(original.cause, transport);
              assert.equal((original as Error & { control_id: string }).control_id, wire?.id);
              assert.equal((original as Error & { reason: string }).reason, "delivery_failed");
              assert.deepEqual(transport.errors, [underlying, undefined]); assert.equal(transport.cause, underlying);
            }
          }
        }
        const records = readControlRecords(stateDir);
        assert.equal(sends, phase.startsWith("preflight") ? 0 : 1);
        assert.equal(records.length, phase.startsWith("preflight") ? 0 : 1);
        if (records.length) { assert.equal(records[0].status, "handled"); assert.equal(records[0].id, wire?.id); assert.equal(records[0].run_instance_id, generation); }
      } finally {
        if (!transportSettled && rejectSend) { transportSettled = true; rejectSend(new Error("controlled fixture settlement")); }
        await Promise.allSettled([pending, observation]);
        hook.mock.restore(); syncBuiltinESMExports();
      }
    }
});

test("Canonical Run Control revalidates owner and generation under the lifecycle lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-canonical-control-"));
  const stateDir = fixtureRunDir(root, "demo", "session-a");
  const meta = startFixtureRun(root,
    {
      ownerId: "session-a",
      run_id: "demo",
      template: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`,
    },
    process.cwd(),
  );
  try {
    await writeNamedPipeEndpoint(stateDir, meta.run_instance_id);
    await assert.rejects(
      sendRunControl(
        stateDir,
        { action: "pause", run_instance_id: meta.run_instance_id },
        { ownerId: "session-b" },
      ),
      (error: unknown) => {
        assert.equal((error as Record<string, unknown>).reason, "owner_mismatch");
        return true;
      },
    );
    await assert.rejects(
      sendRunControl(
        stateDir,
        { action: "pause", run_instance_id: "replacement" },
        { ownerId: "session-a" },
      ),
      (error: unknown) => {
        assert.equal((error as Record<string, unknown>).reason, "generation_mismatch");
        return true;
      },
    );
    const receipt = await sendRunControl(
      stateDir,
      { action: "pause", run_instance_id: meta.run_instance_id },
      {
        ownerId: "session-a",
        namedPipeSend: async (_path, payload) => Buffer.byteLength(payload),
      },
    );
    assert.equal(receipt.delivery, "delivered");
  } finally {
    const killed = killRun(stateDir, {
      ownerId: "session-a",
      runInstanceId: meta.run_instance_id,
    });
    assert.equal(killed.killed, true);
    assert.equal(Object.hasOwn(killed, "control_id"), false);
    await rm(root, { force: true, recursive: true });
  }
});

});

test("Flat launch refused inside a real Actor reaches only its coordinator, once per distinct request", { timeout: 60000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-launch-request-"));
  let settled = false;
  t.after(async () => { if (settled) await rm(root, { recursive: true, force: true }); });
  const ownerId = "launch-request-coordinator", paths = directRunSessionPaths(root, ownerId)!;
  const support = admitDirectRunSession(root, ownerId, () => true);
  assert.ok(support);
  const script = join(root, "actor.mjs"), { href: spawnTool } = new URL("../lib/tools-spawn.ts", import.meta.url),
    { href: localTool } = new URL("../lib/tools-local.ts", import.meta.url);
  const longPrompt = `Проверь разбор. ${"ы".repeat(6000)} КОНЕЦ`;
  await writeFile(script, `
    import { createSpawnToolDefinition } from ${JSON.stringify(spawnTool)};
    import { createRuntimeToolDefinition } from ${JSON.stringify(localTool)};
    const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "nested-actor-session" } };
    const ask = async (as, prompt) => {
      try {
        const reply = await createSpawnToolDefinition().execute("nested", { as, template: "echo {prompt}", values: { prompt } }, undefined, undefined, ctx);
        process.stdout.write(reply.content[0].text + "\\n---\\n");
      } catch (error) { process.stdout.write(error.message + "\\n---\\n"); }
    };
    await ask("run:child", ${JSON.stringify(longPrompt)});
    await ask("run:child", ${JSON.stringify(longPrompt)});
    const tool = createRuntimeToolDefinition({ name: "repo_check", description: "Check", args: ["scope"], defaults: {},
      template: "check {scope}", recipe: { async: true, template: "echo {scope}" } }, async () => { throw new Error("must not execute"); });
    process.stdout.write((await tool.execute("nested-tool", { scope: "lib" }, undefined, undefined, ctx)).content[0].text + "\\n---\\n");
    for (let index = 1; index <= 7; index++) await ask("run:child-" + index, "short " + index);
  `);
  const meta = startDirectSessionRun({ run_id: "asking", template: "{node} {script}", values: { node: process.execPath, script } },
    root, { root, ownerId, sessionIsCurrent: support.frame });
  for (let attempt = 0; attempt < 400 && !getRunStatus(meta.state_dir).result; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const pid = getRunStatus(meta.state_dir).pid as number;
  for (let attempt = 0; attempt < 200 && readProcessLiveness(pid) !== "dead"; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  settled = readProcessLiveness(pid) === "dead";
  assert.equal(getRunStatus(meta.state_dir).status, "done", await readFile(join(meta.state_dir, "stderr.txt"), "utf8").catch(() => ""));
  const recorded = JSON.parse(await readFile(join(meta.state_dir, "run.json"), "utf8"));
  assert.equal(recorded.delivery_owner_id, ownerId);
  assert.equal(Object.hasOwn(recorded, "delivery_parent"), false, "The child environment, not Run metadata, carries the asking-Run identity");
  const replies = (await readFile(join(meta.state_dir, "stdout.txt"), "utf8")).split("\n---\n").filter(Boolean);
  assert.match(replies[0]!, /^result: forwarded_to_coordinator\nlaunched: false\n/);
  assert.match(replies[0]!, /do not wait for or expect a result/);
  assert.match(replies[1]!, /^result: already_forwarded\n/);
  assert.match(replies[2]!, /^result: forwarded_to_coordinator\nlaunched: false\nrequest: tool repo_check\n/);
  assert.equal(replies.filter((reply) => reply.startsWith("result: forwarded_to_coordinator")).length, 8);
  assert.match(replies.at(-1)!, /already forwarded 8 launch requests\. Nothing was started/);
  // Nothing was launched: the session holds the requesting Run only.
  assert.deepEqual((await readdir(paths.directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name), ["asking"]);

  const state = createDirectRunAttentionState(), events: RunAttentionEvent[] = [];
  observeDirectRunAttention(state, root, ownerId, () => true);
  observeDirectRunAttention(state, root, ownerId, () => true, { steer: (event) => { events.push(event); } });
  assert.equal(events.length, 8);
  const first = events.find((event) => event.body?.includes("Проверь разбор"))!;
  const message = formatRunSteerMessage(first);
  assert.match(formatRunSteerMessage(events.find((event) => event.summary.includes("tool repo_check"))!),
    /\n---\ntool: repo_check\n(?:as: .+\n)?values:\n  scope: lib$/);
  assert.match(message, /run: "asking"/);
  assert.match(message, /asks to launch an inline template\. Nothing was started; you decide whether to launch it\./);
  assert.match(message, /as: child\n/);
  assert.match(message, /Проверь разбор\./);
  assert.match(message, /\[\d+ characters omitted\]/);
  assert.doesNotMatch(message, /Legacy record|nested-actor-session|current_model/);
  const requestPath = (first.data as { run_files: string[] }).run_files[0]!;
  const framed = /^---\n([\s\S]*?)\n---\n/u.exec(message);
  assert.ok(framed, "Expected a YAML header before the opaque request");
  const header = parseDocument(framed[1]!, { uniqueKeys: true });
  assert.deepEqual(header.errors, []);
  assert.ok(header.toJS().run_files.paths.includes(requestPath));
  assert.deepEqual(JSON.parse(await readFile(requestPath, "utf8")),
    { template: "echo {prompt}", as: "child", values: { prompt: longPrompt } });
  assert.ok(Buffer.byteLength(message) <= 16 * 1024);
});

test("Async runs resolve current_model and current_thinking only for active when branches", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-when-policy-"));
  let settled = true;
  t.after(async () => {
    if (settled) await rm(root, { recursive: true, force: true });
    else t.diagnostic(`Retained active-branch policy fixture: ${root}`);
  });
  const ownerId = "when-policy-owner";
  const support = admitDirectRunSession(root, ownerId, () => true);
  assert.ok(support);
  const direct = { root, ownerId, sessionIsCurrent: support.frame };
  const recipe = {
    args: [
      "profile:enum(pi,agy-neon-high)=pi",
      "prompt:string",
      "model:string",
      "thinking:string",
    ],
    defaults: {
      model: "{current_model}",
      thinking: "{current_thinking}",
    },
    template: [
      {
        label: "pi",
        when: "profile == pi",
        failure: "root" as const,
        template: `${JSON.stringify(process.execPath)} -e "console.log(process.argv[1], process.argv[2])" {model} {thinking}`,
        profile: { kind: "builtin" as const, harness: "pi", binary: "pi" },
      },
      {
        label: "agy-neon-high",
        when: "profile == agy-neon-high",
        failure: "root" as const,
        timeout: 60000,
        template: `${JSON.stringify(process.execPath)} -e "console.log('AGY_NO_CURRENT')"`,
        profile: {
          kind: "external_harness" as const,
          harness: "antigravity",
          binary: "agy",
          model: "gemini-4-neon-high",
          reasoning: "high",
          auth_mode: "native" as const,
        },
      },
    ],
  };

  // Without current_model/current_thinking in session, the inactive pi branch's defaults must not block agy-neon-high.
  const meta = startDirectSessionRun(
    {
      ...recipe,
      run_id: "agy-no-current",
      values: { profile: "agy-neon-high", prompt: "check" },
      policy_values: { profile: "agy-neon-high", prompt: "check" },
    },
    root,
    direct,
  );
  settled = false;
  assert.deepEqual(meta.model_policy, {
    model: { source: "explicit", value: "gemini-4-neon-high" },
    thinking: { source: "explicit", value: "high" },
  });
  assert.equal(meta.profile?.harness, "antigravity");
  assert.equal(meta.profile?.model, "gemini-4-neon-high");
  const pid = getRunStatus(meta.state_dir).pid as number;
  for (let attempt = 0; attempt < 200 && readProcessLiveness(pid) !== "dead"; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  settled = readProcessLiveness(pid) === "dead";
  assert.equal(getRunStatus(meta.state_dir).status, "done");
  const steps = JSON.parse(await readFile(join(meta.state_dir, "steps.json"), "utf8"));
  assert.deepEqual(steps.model_policy, meta.model_policy);
  assert.equal(steps.profile?.model, "gemini-4-neon-high");

  // Launching the pi branch without current_model still fails closed as required.
  assert.throws(
    () =>
      startDirectSessionRun(
        {
          ...recipe,
          run_id: "pi-no-current",
          values: { profile: "pi", prompt: "check" },
          policy_values: { profile: "pi", prompt: "check" },
        },
        root,
        direct,
      ),
    /Template recipe requires the current Pi model/,
  );
});
