import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";

import { observeDirectActorInspectorList, readNamedDirectRunEvidence } from "../lib/inspector.ts";
import { directRunSessionPaths } from "../lib/paths.ts";
import { sendRunControl } from "../lib/async-runs.ts";
import { readProcessIdentity } from "../lib/runs-process.ts";
import { readResolvedRecipeConfig } from "../lib/recipes-references.ts";
import { deliverRunControl } from "../lib/runs-control-delivery.ts";
import { claimRunStateDirectory } from "./fixtures/run-directory.ts";
import { observeFixtureBirth, requireFreshFixtureAbsence, throwFixtureErrors, type FixtureBirth } from "./fixtures/runner-completion.ts";

const script = fileURLToPath(new URL("../skills/actors/scripts/resource-locker.mjs", import.meta.url));
const execFileAsync = promisify(execFile);

async function waitForPath(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await stat(path);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error(`Timed out waiting for ${path}`);
}

async function waitForTrace(stateDir: string, kind: string): Promise<void> {
  const path = join(stateDir, "trace.jsonl");
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await readFile(path, "utf8")).includes(`\"kind\":\"${kind}\"`)) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${kind}`);
}

async function snapshotLocker(stateDir: string, lines: string, births: FixtureBirth[]) {
  const task = execFileAsync(process.execPath, [script, "snapshot", "--state-dir", stateDir, "--lines", lines], { timeout: 6000, killSignal: "SIGKILL" });
  const birth = observeFixtureBirth(task.child);
  births.push(birth);
  const { stdout, stderr } = await task;
  await birth.closed;
  assert.deepEqual(birth.close, { code: 0, signal: null });
  assert.equal(stderr, "");
  return JSON.parse(stdout);
}

async function settleLockerFixture(t: TestContext, root: string, births: FixtureBirth[], errors: unknown[]) {
  try {
    for (const birth of births) await birth.closed;
    for (const birth of births) requireFreshFixtureAbsence(birth);
    if (!errors.length) await rm(root, { recursive: true, force: true });
  } catch (error) { errors.push(error); }
  if (errors.length) t.diagnostic(`Locker fixture retained: ${root}`);
  throwFixtureErrors(errors);
}

test("resource-locker snapshot is read-only for missing paths and expired leases", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-locker-readonly-"));
  const births: FixtureBirth[] = [], errors: unknown[] = [];
  try {
    const missing = join(root, "absent-parent", "retired-slot");
    assert.deepEqual(await snapshotLocker(missing, "1", births), { queueDepth: 0, queue: { items: [] }, locks: {}, journal: [] });
    assert.deepEqual(await readdir(root), [], "absence reports defaults without materializing the supplied path");
    const dir = join(root, "locker");
    await mkdir(dir);
    const active = { owner: "worker-active", expiresAt: Number.MAX_SAFE_INTEGER };
    const locks = { expired: { owner: "worker-expired", expiresAt: 0 }, active };
    const queue = { items: [{ id: "queued", resources: ["expired"] }] };
    const previous = { event: "prior", data: "retained" };
    const files = Object.entries({ "locks.json": JSON.stringify(locks), "queue.json": JSON.stringify(queue),
      "journal.jsonl": `${JSON.stringify({ event: "older" })}\r\ninvalid line\r\n${JSON.stringify(previous)}\r\n` });
    const inodes = new Map<string, bigint>();
    for (const [name, bytes] of files) {
      await writeFile(join(dir, name), bytes);
      inodes.set(name, (await stat(join(dir, name), { bigint: true })).ino);
    }
    assert.deepEqual(await snapshotLocker(dir, "2", births), { queueDepth: 1, queue, locks: { active }, journal: [{ raw: "invalid line\r" }, previous] });
    assert.deepEqual((await readdir(dir)).sort(), files.map(([name]) => name).sort());
    for (const [name, bytes] of files) {
      assert.equal(await readFile(join(dir, name), "utf8"), bytes);
      assert.equal((await stat(join(dir, name), { bigint: true })).ino, inodes.get(name));
    }
  } catch (error) { errors.push(error); }
  finally { await settleLockerFixture(t, root, births, errors); }
});

test("resource-locker journal keeps a bounded valid tail and useful snapshot", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "pi-actors-resource-locker-journal-"));
  const births: FixtureBirth[] = [], errors: unknown[] = [];
  try {
    const records = ["{bad json", ...Array.from({ length: 513 }, (_, index) =>
      JSON.stringify({ event: "legacy", index, payload: "x".repeat(2100) }))];
    await writeFile(join(stateDir, "journal.jsonl"), `${records.join("\n")}\n`);
    await writeFile(join(stateDir, "run.json"), JSON.stringify({ run_instance_id: "generation-a" }));
    const live = { owner: "live-owner", expiresAt: Number.MAX_SAFE_INTEGER };
    await writeFile(join(stateDir, "locks.json"), JSON.stringify({ stale: { owner: "stale-owner", expiresAt: 0 }, live }));
    const child = spawn(process.execPath, [script, "serve", "--state-dir", stateDir], { stdio: "ignore" });
    const birth = observeFixtureBirth(child);
    births.push(birth);
    child.once("error", error => errors.push(error));
    try {
      await waitForPath(join(stateDir, "endpoint.json"));
      const endpoint = JSON.parse(await readFile(join(stateDir, "endpoint.json"), "utf8"));
      assert.equal(endpoint.run_instance_id, "generation-a");
      assert.equal(endpoint.readiness, "listener_open_v1");
      assert.equal(new Date(endpoint.ready_at).toISOString(), endpoint.ready_at);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await birth.closed;
    }
    assert.ok(birth.close, "the original service closed before observing its final files");
    const journal = await readFile(join(stateDir, "journal.jsonl"), "utf8");
    const retained = journal.trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(retained.length <= 512);
    assert.ok(Buffer.byteLength(journal) <= 1024 * 1024);
    assert.equal(retained.at(-1).event, "lock.started");
    assert.deepEqual(retained.slice(-2).map(({ ts: _ts, ...row }) => row.event === "lock.expired" ? row : row.event),
      [{ event: "lock.expired", resource: "stale", owner: "stale-owner" }, "lock.started"]);
    assert.deepEqual(JSON.parse(await readFile(join(stateDir, "locks.json"), "utf8")), { live });
    const snapshot = await snapshotLocker(stateDir, "2", births);
    assert.equal(snapshot.journal.length, 2);
    assert.equal(snapshot.journal.at(-1).event, "lock.started");
  } catch (error) { errors.push(error); }
  finally { await settleLockerFixture(t, stateDir, births, errors); }
});

test("resource-locker refuses readiness for an opened non-FIFO", { skip: process.platform === "win32" }, async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-locker-not-fifo-"));
  const births: FixtureBirth[] = [], errors: unknown[] = [];
  try {
    await writeFile(join(root, "run.json"), JSON.stringify({ run_instance_id: "generation-a" }));
    await writeFile(join(root, "control.fifo"), "not a transport");
    const task = execFileAsync(process.execPath, [script, "serve", "--state-dir", root], { timeout: 4_000, killSignal: "SIGKILL" });
    const birth = observeFixtureBirth(task.child);
    births.push(birth);
    await assert.rejects(task, /Control endpoint is not a FIFO/);
    await birth.closed;
    assert.deepEqual(birth.close, { code: 1, signal: null });
    await assert.rejects(stat(join(root, "endpoint.json")), { code: "ENOENT" });
  } catch (error) { errors.push(error); }
  finally { await settleLockerFixture(t, root, births, errors); }
});

test("resource-locker consumes exact Controls and emits Trace", {
  skip: process.platform === "win32" ? "exercises the documented Unix FIFO endpoint" : false,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-resource-locker-")));
  const run = "resource-locker", ownerId = "session-a";
  const stateDir = claimRunStateDirectory(join(directRunSessionPaths(root, ownerId)!.directory, run), run);
  const control = ["enqueue", "claim", "complete", "fail", "acquire", "renew", "release", "stop"];
  await writeFile(join(stateDir, "run.json"), JSON.stringify({ run, state_dir: stateDir, run_instance_id: "generation-a",
    ownerId, delivery_owner_id: ownerId, control }));
  // This fixture starts the real service directly; the parent supplies the Inspector's recorded running row.
  await writeFile(join(stateDir, "steps.json"), JSON.stringify({ status: "running" }));
  const child = spawn(
    process.execPath,
    [script, "serve", "--state-dir", stateDir, "--lease-ms", "60000"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const birth = observeFixtureBirth(child), errors: unknown[] = [], births = [birth];
  child.once("error", error => errors.push(error));
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  try {
    const endpointPath = join(stateDir, "endpoint.json");
    await waitForPath(endpointPath);
    const endpoint = JSON.parse(await readFile(endpointPath, "utf8"));
    assert.equal(endpoint.run_instance_id, "generation-a");
    assert.equal(endpoint.type, "fifo");
    // The fixture owns the foreground service. Capture its identity only after
    // listener readiness, and use the exact packaged Recipe for the ticket.
    const recipe = readResolvedRecipeConfig(join(script, "../../recipes/resource-locker.json"));
    assert.deepEqual(recipe?.control, control);
    const process_identity = readProcessIdentity(child.pid!);
    assert.ok(process_identity);
    await writeFile(join(stateDir, "run.json"), JSON.stringify({ run, state_dir: stateDir,
      run_instance_id: "generation-a", ownerId, delivery_owner_id: ownerId, control,
      control_inputs: recipe?.control_inputs, pid: child.pid, process_identity }));
    const list = observeDirectActorInspectorList(root, ownerId, () => true, undefined, sendRunControl);
    const view = list.readControl(list.items[0]!)!;
    assert.deepEqual(view?.readiness, { state: "listener_open_recorded", at: endpoint.ready_at });
    await deliverRunControl("resource-locker", stateDir, {
      action: "enqueue",
      input: {
        id: "task-1",
        task: "Edit docs",
        resources: ["file:README.md"],
        metadata: { token: "LOCKER_CONTROL_SECRET" },
      },
      run_instance_id: "generation-a",
    });
    assert.equal(view.prepareAction?.("complete"), undefined);
    const claim = view.prepareAction?.("claim");
    assert.ok(claim);
    assert.equal(await claim.confirm({ owner: "worker-a" }), "delivered");
    assert.equal(await claim.confirm({ owner: "worker-a" }), "rejected");
    await waitForTrace(stateDir, "lock.assigned");
    await deliverRunControl("resource-locker", stateDir, {
      action: "renew",
      input: { resource: "file:README.md", owner: "worker-a" },
      run_instance_id: "generation-a",
    });
    await waitForTrace(stateDir, "lock.renewed");
    await deliverRunControl("resource-locker", stateDir, {
      action: "complete",
      input: { id: "task-1", owner: "worker-a" },
      run_instance_id: "generation-a",
    });
    await waitForTrace(stateDir, "lock.complete");
    const retained = await snapshotLocker(stateDir, "1", births);
    assert.equal(retained.queueDepth, 0);
    assert.equal(retained.locks["file:README.md"].owner, "worker-a", "Completing a task does not release its lease");
    await deliverRunControl("resource-locker", stateDir, {
      action: "release",
      input: { resource: "file:README.md", owner: "worker-a" },
      run_instance_id: "generation-a",
    });
    await waitForTrace(stateDir, "lock.released");
    await deliverRunControl("resource-locker", stateDir, {
      action: "acquire",
      input: { resource: "file:AGENTS.md", owner: "worker-b" },
      run_instance_id: "generation-a",
    });
    await waitForTrace(stateDir, "lock.granted");
    await deliverRunControl("resource-locker", stateDir, {
      action: "fail",
      input: { id: "task-2", reason: "fixture failure report" },
      run_instance_id: "generation-a",
    });
    await waitForTrace(stateDir, "lock.fail");
    await deliverRunControl("resource-locker", stateDir, {
      action: "renew",
      input: { resource: "file:AGENTS.md" },
      run_instance_id: "generation-a",
    });
    await waitForTrace(stateDir, "lock.error");
    await deliverRunControl("resource-locker", stateDir, {
      action: "release",
      input: { resource: "file:AGENTS.md" },
      run_instance_id: "generation-a",
    });
    await deliverRunControl("resource-locker", stateDir, {
      action: "stop",
      run_instance_id: "generation-a",
    });
    await birth.closed;
    assert.deepEqual(birth.close, { code: 0, signal: null }, stderr);
    const controls = (await readFile(join(stateDir, "controls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(controls.length, 10);
    assert.deepEqual(controls.filter(control => control.status !== "handled").map(({ action, status, error }) => ({ action, status, error })),
      [{ action: "renew", status: "failed", error: "renew input.resource and input.owner are required" }]);
    const after = await snapshotLocker(stateDir, "20", births);
    assert.deepEqual(after.locks, {});
    assert.deepEqual(after.journal.find((row: { event: string }) => row.event === "lock.fail")?.id, "task-2");
    assert.equal(controls.every((control) => typeof control.delivered_at === "string"), true);
    assert.equal(controls.every((control) => typeof control.claimed_at === "string"), true);
    const trace = await readFile(join(stateDir, "trace.jsonl"), "utf8");
    assert.doesNotMatch(trace, /\"to\"|\"from\"|\"type\"|\"body\"/);
    for (const kind of ["complete", "fail", "granted", "released", "stopped"]) {
      assert.match(trace, new RegExp(`"kind":"lock\\.${kind}"`));
    }
    const read = <T extends "control" | "trace">(view: T) => ({ details: readNamedDirectRunEvidence(root, ownerId, "resource-locker", () => true,
      view === "control" ? { view: "control" } : { view: "trace", source: "runtime" }) as any });
    const controlView = read("control");
    assert.deepEqual(controlView.details.actions, control);
    assert.equal(controlView.details.journal.retained, 10);
    assert.equal(controlView.details.requests.length, 10);
    assert.doesNotMatch(JSON.stringify(controlView), /LOCKER_CONTROL_SECRET/);
    assert.match(JSON.stringify(controlView), /\[REDACTED\]/);
    const traceView = read("trace");
    assert.equal(traceView.details.scope, "canonical_journal");
    assert.equal(traceView.details.state, "observed");
    const exposed = JSON.stringify([controlView, traceView]);
    assert.doesNotMatch(exposed, /LOCKER_CONTROL_SECRET/);
    assert.match(exposed, /\[REDACTED\]/);
    assert.match(await readFile(join(stateDir, "controls.jsonl"), "utf8"), /LOCKER_CONTROL_SECRET/);
  } catch (error) { errors.push(error); }
  finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await settleLockerFixture(t, root, births, errors);
  }
});
