import "./test-environment.mjs";

import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";

import { formatActorInspectorKillFeedback, observeDirectActorInspectorList, readNamedDirectRunEvidence, type DirectRunEvidenceRequest } from "../lib/inspector.ts";
import { directRunSessionPaths } from "../lib/paths.ts";
import { appendRunControlInStateDir, runControlsFile } from "../lib/runs-controls.ts";
import { openedRunControlEndpointRecord } from "../lib/runs-control-delivery.ts";
import { RUN_STATE_OWNERSHIP_FILE } from "../lib/runs-ownership.ts";
import { claimRunStateDirectory } from "./fixtures/run-directory.ts";
import { appendRunTraceEvent, runTraceFile } from "../lib/runs-trace.ts";
import { TRACE_ITEM_CHRONOLOGY, TRACE_ITEM_SEQUENCE } from "../lib/trace-projection.ts";

async function writeRun(
  root: string,
  run: string,
  ownerId: string,
  namespace = ownerId,
): Promise<string> {
  const stateDir = join(root, namespace, run);
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, "run.json"),
    JSON.stringify({ ownerId, run }),
  );
  await writeFile(
    join(stateDir, "steps.json"),
    JSON.stringify({ status: "done" }),
  );
  return stateDir;
}

test("Status progress selects only checked execution and natural outcome facts from the shown generation", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-status-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "status-owner", run = "demo", generation = "g";
  const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
  const instant = "2026-03-01T10:00:00.000Z";
  const metadata = { run, ownerId: owner, state_dir: dir, run_instance_id: generation, outcome_protocol: "run-outcome-v1",
    createdAt: instant, values: { api_key: "private-test-token" } };
  const execution = { version: 1, run, run_instance_id: generation, status: "running",
    commands: [
      { id: "command-001", status: "running", label: "Check inputs", command: "do not display command body" },
      { id: "command-002", status: "failed", exit_code: 7, label: "api_key=private-test-token" }
    ], failures: [{ message: "api_key=private-test-token" }] };
  await writeFile(join(dir, "run.json"), JSON.stringify(metadata));
  await writeFile(join(dir, "steps.json"), JSON.stringify(execution));
  let current = true;
  const list = observeDirectActorInspectorList(root, owner, () => current), item = list.items[0]!;
  t.mock.method(Date, "now", () => Date.parse(instant) + 2500);
  assert.equal(list.readProgress({ ...item }), undefined, "Only the original shown row is admitted");
  const live = list.readProgress(item)!;
  assert.deepEqual(live.duration, { state: "observed", basis: "launch_to_observed_wall_time", ms: 2500 });
  assert.equal(live.execution.state, "observed");
  assert.deepEqual(live.execution.current_steps, [{ id: "command-001", label: "Check inputs" }]);
  assert.equal(live.execution.failed_steps?.[0]?.exit_code, 7);
  assert.match(live.execution.failure_message ?? "", /REDACTED/);
  assert.doesNotMatch(JSON.stringify(live), /private-test-token|do not display command body/);
  await writeFile(join(dir, "steps.json"), JSON.stringify({ ...execution, run_instance_id: "replacement" }));
  const stale = list.readProgress(item)!;
  assert.deepEqual(stale.execution, { state: "unavailable" });
  assert.deepEqual(stale.duration, { state: "unavailable" });
  await writeFile(join(dir, "steps.json"), JSON.stringify(execution));
  await writeFile(join(dir, "result.json"), JSON.stringify({ code: 0, run_instance_id: "replacement", terminal_acceptance: "natural",
    completedAt: "2026-03-01T10:00:01.250Z" }));
  const conflicting = list.readProgress(item)!;
  assert.deepEqual(conflicting.duration, { state: "unavailable" });
  assert.equal(conflicting.execution.state, "observed");
  assert.equal(conflicting.execution.current_steps, "unavailable", "Unbound result evidence is not an empty active set");
  await writeFile(join(dir, "result.json"), JSON.stringify({ code: 7, run_instance_id: generation, terminal_acceptance: "natural",
    completedAt: "2026-03-01T10:00:01.250Z", error: "raw result error is not Status text" }));
  const failed = list.readProgress(item)!;
  assert.deepEqual(failed.duration, { state: "observed", basis: "launch_to_recorded_completion", ms: 1250 });
  assert.equal(failed.execution.state, "observed");
  assert.deepEqual(failed.execution.current_steps, [], "Accepted completion wins over stale running progress");
  assert.equal(failed.failure_exit_code, 7);
  assert.doesNotMatch(JSON.stringify(failed), /raw result error/);

  const open = fs.openSync, opened: string[] = [];
  fs.openSync = ((file: string, ...args: unknown[]) => {
    opened.push(String(file));
    if (file === join(dir, "result.json")) fs.writeFileSync(join(dir, "steps.json"), "{}");
    return Reflect.apply(open, fs, [file, ...args]);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try {
    const raced = list.readProgress(item)!;
    assert.deepEqual(raced.execution, { state: "unavailable" }, "A changed manifest cannot supply previously selected steps");
    assert.deepEqual(raced.duration, failed.duration, "The unchanged natural result remains independent");
    assert.deepEqual(opened, ["run.json", "steps.json", "result.json"].map(name => join(dir, name)));
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
  }
  current = false;
  assert.equal(list.readProgress(item), undefined);
  current = true;
  assert.equal(list.readProgress(item), undefined, "An observed lifetime revocation is sticky");
});

test("inspector rejects stale cross-session run selections", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-owner-"));
  try {
    const seed = async (namespaceOwner: string, run: string, ownerId = namespaceOwner) => {
      const session = directRunSessionPaths(root, namespaceOwner)!;
      const dir = claimRunStateDirectory(join(session.directory, run), run);
      await writeFile(join(dir, "run.json"), JSON.stringify({ ownerId, run, state_dir: dir, run_instance_id: `generation-${run}` }));
    };
    await seed("old-owner", "foreign");
    await seed("new-owner", "owned");
    await seed("new-owner", "planted", "old-owner");
    await seed("new-owner", "trimmed-namespace-only", " new-owner ");
    await seed(" new-owner ", "padded-owner");
    const legacy = claimRunStateDirectory(join(root, "legacy-flat"), "legacy-flat");
    await writeFile(join(legacy, "run.json"), JSON.stringify({ ownerId: "new-owner", run: "legacy-flat", state_dir: legacy, run_instance_id: "old" }));
    const list = (ownerId: string) => observeDirectActorInspectorList(root, ownerId, () => true);
    assert.deepEqual(list("new-owner").items.map(item => item.run), ["owned"]);
    const padded = list(" new-owner ");
    assert.deepEqual(padded.items.map(item => item.run), ["padded-owner"], "Flat slots hash the exact owner spelling");
    assert.equal(padded.has(list("new-owner").items[0]!), false);
    assert.deepEqual(list("missing-owner").items, []);
    assert.throws(() => observeDirectActorInspectorList(undefined as unknown as string, "new-owner", () => true), { code: "ERR_INVALID_ARG_TYPE" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Flat Inspector listing ignores legacy and foreign state, including an identical Run name", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-flat-")), owner = "same-pi-owner";
  const real = directRunSessionPaths(root, owner)!, foreign = directRunSessionPaths(root, "different-owner")!;
  try {
    const oldRuns = join(root, "runs"), old = await writeRun(oldRuns, "demo-0", owner);
    const oldMeta = JSON.stringify({ run: "demo-0", ownerId: owner, run_instance_id: "old" });
    await writeFile(join(old, "run.json"), oldMeta);
    const oldOnly = await writeRun(oldRuns, "old-only", owner);
    const seed = async (dir: string, run: string, recordedOwner: string) => {
      const stateDir = claimRunStateDirectory(join(dir, run), run);
      await writeFile(join(stateDir, "run.json"), JSON.stringify({ run, ownerId: recordedOwner, state_dir: stateDir, run_instance_id: `flat-${run}` }));
      return stateDir;
    };
    const first = await seed(real.directory, "demo-0", owner);
    const second = await seed(real.directory, "result-only", owner);
    const planted = await seed(real.directory, "foreign-planted", "different-owner");
    await seed(foreign.directory, "other-session", "different-owner");
    await writeFile(join(first, "steps.json"), JSON.stringify({ status: "running", updated_at: "2026-11-21T00:00:00.000Z" }));
    await writeFile(join(second, "result.json"), JSON.stringify({ completedAt: "2026-11-23T00:00:00.000Z", output: "unselected body" }));
    await writeFile(join(real.directory, ".index.json"), "not consulted");
    const read = fs.openSync, readdir = fs.readdirSync;
    const opened: string[] = [], scans: string[] = [];
    const open = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      opened.push(String(name));
      return Reflect.apply(read, fs, [name, ...args]);
    });
    const scan = t.mock.method(fs, "readdirSync", (name: fs.PathLike, ...args: unknown[]) => {
      scans.push(String(name));
      return Reflect.apply(readdir, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(observeDirectActorInspectorList(root, owner, () => false).items, []);
      assert.deepEqual([opened, scans], [[], []]);
      assert.deepEqual(observeDirectActorInspectorList(root, owner, () => true).items, [
        { run: "result-only", runInstanceId: "flat-result-only", status: "terminal", updatedAt: "2026-11-23T00:00:00.000Z" },
        { run: "demo-0", runInstanceId: "flat-demo-0", status: "running", updatedAt: "2026-11-21T00:00:00.000Z" },
      ]);
      assert.deepEqual(scans, [real.directory]);
      assert.ok(!opened.some(p => p.startsWith(oldRuns) || p.startsWith(foreign.directory) || p.endsWith(".index.json") || p === join(planted, "steps.json")));
    } finally { scan.mock.restore(); open.mock.restore(); syncBuiltinESMExports(); }
    await rm(real.directory, { recursive: true });
    assert.deepEqual(observeDirectActorInspectorList(root, owner, () => true).items, []);
    assert.equal(await readFile(join(old, "run.json"), "utf8"), oldMeta);
    assert.equal(await readFile(join(oldOnly, "run.json"), "utf8"), JSON.stringify({ ownerId: owner, run: "old-only" }));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector listing discards a changed generation or revoked session while reading progress", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-flat-recheck-")), owner = "same-pi-owner";
  try {
    const { directory } = directRunSessionPaths(root, owner)!;
    const run = "demo-0", stateDir = claimRunStateDirectory(join(directory, run), run);
    const metaPath = join(stateDir, "run.json");
    const meta = { run, ownerId: owner, state_dir: stateDir, run_instance_id: "original" };
    const progress = join(stateDir, "steps.json");
    await writeFile(progress, '{"phase":"active"}');
    const original = fs.openSync;
    for (const cause of ["generation", "session"] as const) {
      await writeFile(metaPath, JSON.stringify(meta));
      let current = true, reached = 0;
      const probe = t.mock.method(fs, "openSync", (path: fs.PathLike, ...args: unknown[]) => {
        if (path === progress) {
          reached++;
          if (cause === "generation") fs.writeFileSync(metaPath, JSON.stringify({ ...meta, run_instance_id: "replacement" }));
          else current = false;
        }
        return Reflect.apply(original, fs, [path, ...args]);
      });
      syncBuiltinESMExports();
      try {
        assert.deepEqual(observeDirectActorInspectorList(root, owner, () => current).items, [], cause);
        assert.equal(reached, 1);
      } finally { probe.mock.restore(); syncBuiltinESMExports(); }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Named flat evidence refuses unsupported roles and Trace selection before Run admission", () => {
  let admissions = 0;
  const admit = () => { admissions++; return true; };
  for (const request of [{ view: "status" }, { view: "trace", source: "all" }, { view: "trace", source: "runtime", limit: 0 },
    { view: "trace", source: "lifecycle", limit: 1.5 }]) {
    assert.equal(readNamedDirectRunEvidence("unused", "owner", "fixture", admit, request as DirectRunEvidenceRequest), undefined);
  }
  assert.equal(admissions, 0);
});

test("Named flat Recipe observes only the exact owned slot without status, discovery or fallback", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-named-flat-recipe-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "fixture-owner", run = "exact-0", session = directRunSessionPaths(root, owner)!;
  await writeRun(join(root, "runs"), run, owner);
  await writeRun(join(root, "runs"), "old-only", owner);
  const seed = async (run: string, meta: Record<string, unknown> = {}) => {
    const state_dir = claimRunStateDirectory(join(session.directory, run), run);
    await writeFile(join(state_dir, "run.json"), JSON.stringify({ run, state_dir, ownerId: owner, run_instance_id: `gen-${run}`,
      delivery_owner_id: owner, pid: process.pid, values: { visible: "owned", api_key: "private-recipe-canary" }, ...meta }));
    return state_dir;
  };
  const selected = await seed(run, { notification_policy: "silent" });
  await seed("foreign", { ownerId: "other-owner" });
  await seed("inherited", { delivery_parent: {} });
  await writeFile(join(session.directory, ".index.json"), "not a catalogue");
  await writeFile(join(selected, "result.json"), "must not open this status input");
  const open = fs.openSync, opened: string[] = [];
  const watcher = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
    opened.push(String(name)); return Reflect.apply(open, fs, [name, ...args]);
  });
  const scan = t.mock.method(fs, "readdirSync", () => assert.fail("No scan"));
  const processProbe = t.mock.method(process, "kill", () => assert.fail("No PID probe or signal"));
  syncBuiltinESMExports();
  try {
    const active = () => true, recipe = { view: "recipe", get source() { return assert.fail("Unselected Trace input"); } } as const;
    const view = readNamedDirectRunEvidence(root, owner, run, active, recipe);
    assert.ok(view && "launch" in view);
    assert.equal((view.launch.values as Record<string, unknown>).visible, "owned");
    assert.doesNotMatch(JSON.stringify(view), /private-recipe-canary/);
    assert.deepEqual(new Set(opened), new Set([join(selected, RUN_STATE_OWNERSHIP_FILE), join(selected, "run.json")]));
    opened.length = 0;
    for (const name of [".names.json", "../exact-0", "CON"]) {
      let entered = false;
      assert.equal(readNamedDirectRunEvidence(root, owner, name, () => { entered = true; return true; }, recipe), undefined);
      assert.equal(entered, false, name);
    }
    assert.equal(readNamedDirectRunEvidence(root, owner, "old-only", active, recipe), undefined);
    assert.deepEqual(opened, []);
    for (const name of ["foreign", "inherited", run.toUpperCase()]) {
      assert.equal(readNamedDirectRunEvidence(root, owner, name, active, recipe), undefined);
    }
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(processProbe.mock.callCount(), 0);
  } finally { watcher.mock.restore(); scan.mock.restore(); processProbe.mock.restore(); syncBuiltinESMExports(); }
});

test("Named flat Recipe refuses replacement metadata and late SDK revocation without rereading", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-named-flat-recipe-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "fixture-owner", run = "selected";
  const state_dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run), leaf = join(state_dir, "run.json");
  const bytes = JSON.stringify({ run, state_dir, ownerId: owner, run_instance_id: "original", delivery_owner_id: owner, template: "visible" });
  await writeFile(leaf, bytes);
  for (const replace of [true, false]) {
    const open = fs.openSync;
    let metadataReads = 0, rejected = false;
    const watcher = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      if (name === leaf && ++metadataReads === 2 && replace) {
        fs.renameSync(leaf, `${leaf}.held`);
        fs.writeFileSync(leaf, bytes);
      }
      return Reflect.apply(open, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(readNamedDirectRunEvidence(root, owner, run, () => {
        if (replace || metadataReads < 2 || rejected) return true;
        rejected = true; return false;
      }, { view: "recipe" }), undefined);
      assert.equal(metadataReads, 2, "Identity selection and checked Recipe read, without reselecting");
      assert.equal(rejected, !replace);
    } finally { watcher.mock.restore(); syncBuiltinESMExports(); }
  }
  const current = readNamedDirectRunEvidence(root, owner, run, () => true, { view: "recipe" });
  assert.ok(current && "launch" in current);
  assert.equal(current.launch.template, "visible");
});

test("Named flat Trace selects lifecycle or runtime rows and coverage from one checked journal", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-named-flat-trace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "fixture-owner", run = "selected", dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
  const secret = "private-event-canary", metadata = join(dir, "run.json"), journal = runTraceFile(dir);
  await writeFile(metadata, JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "original", delivery_owner_id: owner,
    pid: process.pid, values: { api_key: secret } }));
  for (const leaf of ["events.jsonl", "outbox.jsonl", "steps.json", "controls.jsonl", "stdout.txt", "result.json"]) {
    await writeFile(join(dir, leaf), "unused sibling");
  }
  const read = (source: "lifecycle" | "runtime", limit?: number) =>
    readNamedDirectRunEvidence(root, owner, run, () => true, { view: "trace", source, limit });
  assert.deepEqual(read("runtime"), { state: "absent", scope: "canonical_journal", source: "runtime" });
  const life = appendRunTraceEvent(dir, { kind: "run.fixture", summary: "Lifecycle record" });
  const event = appendRunTraceEvent(dir, { kind: "runtime.fixture", summary: `Runtime ${secret}`, data: { note: secret } });
  appendRunTraceEvent(dir, { kind: `runtime.${secret}` });
  fs.appendFileSync(journal, "{malformed fixture}\n");
  const open = fs.openSync, opened: string[] = [];
  const watcher = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
    opened.push(String(name)); return Reflect.apply(open, fs, [name, ...args]);
  });
  const scan = t.mock.method(fs, "readdirSync", () => assert.fail("No scan"));
  const processProbe = t.mock.method(process, "kill", () => assert.fail("No process sampling"));
  syncBuiltinESMExports();
  try {
    for (const source of ["lifecycle", "runtime"] as const) {
      const view = read(source, source === "lifecycle" ? 1 : 20);
      assert.ok(view && "state" in view && view.state === "observed");
      assert.equal(view.summary.retained_events, 3);
      assert.equal(view.summary.history_complete, false);
      assert.deepEqual(view.items.map(row => row.id), [source === "lifecycle" ? life.id : event.id]);
      assert.equal(view.omitted_private_rows, source === "lifecycle" ? 0 : 1);
      assert.doesNotMatch(JSON.stringify(view), /private-event-canary|Malformed or unreadable/);
      assert.equal(opened.filter(path => path === journal).length, 1);
      assert.deepEqual(new Set(opened.splice(0)), new Set([metadata, journal, join(dir, RUN_STATE_OWNERSHIP_FILE)]));
    }
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(processProbe.mock.callCount(), 0);
  } finally { watcher.mock.restore(); scan.mock.restore(); processProbe.mock.restore(); syncBuiltinESMExports(); }
});

test("Named flat Trace does not follow a changed journal, selected Run, or SDK lifetime", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-named-flat-trace-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "fixture-owner", run = "selected", dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
  const metadata = join(dir, "run.json"), journal = runTraceFile(dir);
  const meta = { run, ownerId: owner, state_dir: dir, run_instance_id: "original", delivery_owner_id: owner };
  await writeFile(metadata, JSON.stringify(meta));
  appendRunTraceEvent(dir, { kind: "runtime.fixture" });
  for (const change of ["journal", "lifetime", "generation"] as const) {
    const open = fs.openSync;
    let opens = 0, active = true;
    const watcher = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      if (name === journal && ++opens === 1) {
        if (change === "lifetime") active = false;
        else if (change === "generation") fs.writeFileSync(metadata, JSON.stringify({ ...meta, run_instance_id: "replacement" }));
        else { fs.renameSync(journal, `${journal}.held`); fs.copyFileSync(`${journal}.held`, journal); }
      }
      return Reflect.apply(open, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(readNamedDirectRunEvidence(root, owner, run, () => active, { view: "trace", source: "runtime" }),
        change === "journal" ? { state: "unavailable", scope: "canonical_journal", source: "runtime" } : undefined);
      assert.equal(opens, 1);
    } finally { watcher.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("Flat Inspector Recipe details require the original row, physical path and session lifetime", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-detail-"));
  const owner = "saved-pi-owner", run = "demo-0";
  try {
    const old = await writeRun(join(root, "runs"), run, owner);
    await writeFile(join(old, "run.json"), JSON.stringify({ run, ownerId: owner, values: { visible: "old" } }));
    const { directory } = directRunSessionPaths(root, owner)!;
    const stateDir = claimRunStateDirectory(join(directory, run), run), meta = join(stateDir, "run.json");
    const before = { run, ownerId: owner, state_dir: stateDir, run_instance_id: "generation-flat", values: { visible: "new" } };
    await writeFile(meta, JSON.stringify(before));
    let current = true;
    const list = observeDirectActorInspectorList(root, owner, () => current);
    const item = list.items[0]!;
    assert.equal(list.items.length, 1);
    assert.equal(item.runInstanceId, before.run_instance_id);
    assert.deepEqual(list.readRecipe(item)?.launch.values, { visible: "new" });
    const second = observeDirectActorInspectorList(root, owner, () => true);
    const original = fs.openSync, opened: string[] = [];
    const probe = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      opened.push(String(name));
      return Reflect.apply(original, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(list.readRecipe({ ...item }), undefined);
      assert.equal(list.readRecipe(second.items[0]!), undefined);
      current = false;
      assert.equal(list.readRecipe(item), undefined);
      current = true;
      assert.equal(list.readRecipe(item), undefined, "an observed session revocation cannot revive");
      assert.deepEqual(opened, []);

      const held = `${stateDir}.held`;
      fs.renameSync(stateDir, held);
      fs.cpSync(held, stateDir, { recursive: true });
      opened.length = 0;
      assert.equal(second.readRecipe(second.items[0]!), undefined, "same bytes and generation do not replace the original directory");
      assert.deepEqual(opened, []);
      fs.rmSync(stateDir, { recursive: true });
      fs.renameSync(held, stateDir);
      assert.equal(second.readRecipe(second.items[0]!), undefined);
      assert.deepEqual(opened, []);
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(JSON.parse(fs.readFileSync(join(old, "run.json"), "utf8")).values, { visible: "old" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Recipe details discard a source replaced during the selected read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-detail-race-"));
  const owner = "one-pi-session", run = "demo-0";
  try {
    const { directory } = directRunSessionPaths(root, owner)!;
    const dir = claimRunStateDirectory(join(directory, run), run), meta = join(dir, "run.json");
    const originalMeta = { run, ownerId: owner, state_dir: dir, run_instance_id: "fixed-gen", values: { visible: "original" } };
    const held = `${meta}.held`, spare = `${meta}.staged`;
    await writeFile(meta, JSON.stringify(originalMeta));
    await writeFile(spare, JSON.stringify({ ...originalMeta, values: { visible: "replacement" } }));
    const list = observeDirectActorInspectorList(root, owner, () => true), item = list.items[0]!;
    assert.ok(item);
    const open = fs.openSync;
    let reached = 0;
    const probe = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      if (name === meta) {
        reached++;
        fs.renameSync(meta, held);
        fs.renameSync(spare, meta);
      }
      return Reflect.apply(open, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(list.readRecipe(item), undefined);
      assert.equal(reached, 1);
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
    await rm(meta);
    fs.renameSync(held, meta);
    assert.equal(list.readRecipe(item), undefined, "restoration does not repair a revoked selection");
    let active = true;
    const fresh = observeDirectActorInspectorList(root, owner, () => active), selected = fresh.items[0]!;
    assert.deepEqual(fresh.readRecipe(selected)?.launch.values, { visible: "original" });
    const revoke = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      if (name === meta) active = false;
      return Reflect.apply(open, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try { assert.equal(fresh.readRecipe(selected), undefined, "an SDK revocation during a valid read withholds the view"); }
    finally { revoke.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(active, false);
    active = true;
    assert.equal(fresh.readRecipe(selected), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace discloses absent siblings and partial canonical history without fallback", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-flat-trace-")), owner = "saved-pi-owner", run = "demo-0";
  try {
    const old = await writeRun(join(root, "runs"), run, owner);
    appendRunTraceEvent(old, { kind: "run.started", summary: "legacy trace" });
    appendRunControlInStateDir(old, { action: "old", run_instance_id: "old" });
    const { directory } = directRunSessionPaths(root, owner)!;
    const dir = claimRunStateDirectory(join(directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat" }));
    const list = observeDirectActorInspectorList(root, owner, () => true), item = list.items[0]!;
    assert.ok(item);
    assert.deepEqual(list.readTrace(item), { scope: "selected_sources", journal: { state: "absent" }, control: { state: "absent" }, result: { state: "absent" },
      streams: { stdout: { state: "absent" }, stderr: { state: "absent" } }, agents: { state: "absent" }, artifacts: { state: "absent" }, items: [] });
    const first = appendRunTraceEvent(dir, { kind: "run.started", summary: "flat first" });
    const second = appendRunTraceEvent(dir, { kind: "command.done", summary: "flat second", data: { api_key: "private-canary" } });
    fs.appendFileSync(runTraceFile(dir), "controlled malformed JSONL\n");
    const original = fs.openSync, opened: string[] = [];
    const probe = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      opened.push(String(name));
      return Reflect.apply(original, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(list.readTrace({ ...item }), undefined);
      assert.deepEqual(opened, []);
      const trace = list.readTrace(item);
      if (trace?.journal.state !== "observed") assert.fail("Expected selected canonical Trace");
      assert.equal(trace.scope, "selected_sources");
      assert.deepEqual(trace.control, { state: "absent" });
      assert.equal(trace.journal.summary.history_complete, false);
      assert.equal(trace.journal.summary.retained_events, 2);
      const events = trace.items.filter(row => row.id === first.id || row.id === second.id);
      const expected = first.ts > second.ts ? [[first.id, 0], [second.id, 1]] : [[second.id, 1], [first.id, 0]];
      assert.deepEqual(events.map(row => [row.id, row[TRACE_ITEM_SEQUENCE]]), expected);
      assert.ok(trace.items.some(row => row.kind === "state.read_error"));
      assert.ok(trace.items.every(row => row[TRACE_ITEM_CHRONOLOGY]?.state === "unavailable"));
      assert.deepEqual(events[0][TRACE_ITEM_CHRONOLOGY], { state: "unavailable", basis: "recorded_observations", reason: "history_incomplete" });
      assert.doesNotMatch(JSON.stringify(trace), /legacy trace|private-canary/);
      assert.deepEqual(opened, [runTraceFile(dir), join(dir, "run.json")]);
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace withholds a replaced journal and revocation during its checked read", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-flat-trace-race-")), owner = "saved-pi-owner", run = "demo-0";
  try {
    const { directory } = directRunSessionPaths(root, owner)!;
    const dir = claimRunStateDirectory(join(directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat" }));
    appendRunTraceEvent(dir, { kind: "run.started", summary: "original" });
    const path = runTraceFile(dir), held = `${path}.held`;
    let current = true;
    const list = observeDirectActorInspectorList(root, owner, () => current), item = list.items[0]!;
    let reached = 0;
    const open = fs.openSync;
    for (const change of ["replacement", "session"] as const) {
      const probe = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
        if (name === path) {
          reached++;
          if (change === "replacement") { fs.renameSync(path, held); fs.copyFileSync(held, path); }
          else current = false;
        }
        return Reflect.apply(open, fs, [name, ...args]);
      });
      syncBuiltinESMExports();
      try {
        const trace = list.readTrace(item);
        if (change === "session") assert.equal(trace, undefined);
        else assert.deepEqual(trace, { scope: "selected_sources", journal: { state: "unavailable" }, control: { state: "absent" }, result: { state: "absent" },
          streams: { stdout: { state: "absent" }, stderr: { state: "absent" } }, agents: { state: "absent" }, artifacts: { state: "absent" }, items: [] });
      } finally { probe.mock.restore(); syncBuiltinESMExports(); }
      if (change === "replacement") { await rm(path); fs.renameSync(held, path); }
    }
    assert.equal(reached, 2);
    assert.equal(current, false);
    current = true;
    assert.equal(list.readTrace(item), undefined, "an observed original SDK revocation cannot revive");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace merges only the selected generation's redacted Control rows", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-trace-control-")), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat" }));
    const event = appendRunTraceEvent(dir, { kind: "run.started", summary: "canon" });
    const first = appendRunControlInStateDir(dir, { action: "pause", run_instance_id: "flat", input: { api_key: "private-trace-canary" } });
    const second = appendRunControlInStateDir(dir, { action: "resume", run_instance_id: "flat" });
    const lines = [{ ...first, queued_at: event.ts }, { ...second, queued_at: event.ts },
      { ...second, id: "foreign-trace-request", run_instance_id: "foreign" },
      { ...second, id: "x".repeat(1000) }, { ...second, id: "duplicate" }, { ...second, id: "duplicate" }];
    await writeFile(runControlsFile(dir), lines.map(line => JSON.stringify(line)).join("\n") + "\n{\n");
    const list = observeDirectActorInspectorList(root, owner, () => true);
    const trace = list.readTrace(list.items[0]!);
    assert.ok(trace);
    assert.deepEqual(trace.control, { state: "observed", parsed_records: 6, omitted_records: 4, diagnostics: 4 });
    assert.deepEqual(trace.items.map(item => [item.id, item[TRACE_ITEM_SEQUENCE]]),
      [[event.id, 0], [`control:${second.id}`, 1], [`control:${first.id}`, 0]]);
    assert.ok(trace.items.every(row => row[TRACE_ITEM_CHRONOLOGY]?.state === "unavailable"));
    assert.doesNotMatch(JSON.stringify(trace), /private-trace-canary|foreign-trace-request|duplicate|x{10}/);
    assert.equal(list.readControl(list.items[0]!)?.journal.retained, 6, "Trace does not rewrite or compact the journal");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace keeps a stable sibling when the other source changes", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-trace-control-race-")), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat" }));
    const journal = runTraceFile(dir), controls = runControlsFile(dir);
    const control = appendRunControlInStateDir(dir, { action: "pause", run_instance_id: "flat" });
    const event = appendRunTraceEvent(dir, { kind: "run.started", summary: "canon" });
    const list = observeDirectActorInspectorList(root, owner, () => true);
    const open = fs.openSync;
    for (const phase of ["swap-Trace", "swap-Control", "fill-absent-Trace"] as const) {
      const target = phase === "swap-Control" ? controls : journal;
      if (phase === "fill-absent-Trace") await rm(journal);
      let reached = 0;
      const probe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
        if (leaf === controls && reached++ === 0) {
          if (phase !== "fill-absent-Trace") fs.renameSync(target, `${target}.held`);
          fs.writeFileSync(target, JSON.stringify({ canary: "replacement-source" }) + "\n");
        }
        return Reflect.apply(open, fs, [leaf, ...args]);
      });
      syncBuiltinESMExports();
      try {
        const trace = list.readTrace(list.items[0]!);
        assert.equal(reached, 1, phase);
        assert.ok(trace);
        assert.equal(trace.journal.state, phase === "swap-Control" ? "observed" : "unavailable", phase);
        assert.equal(trace.control.state, phase === "swap-Control" ? "unavailable" : "observed", phase);
        assert.deepEqual(trace.items.map(item => item.id), [phase === "swap-Control" ? event.id : `control:${control.id}`], phase);
        assert.doesNotMatch(JSON.stringify(trace), /replacement-source/);
      } finally { probe.mock.restore(); syncBuiltinESMExports(); }
      await rm(target);
      if (phase !== "fill-absent-Trace") fs.renameSync(`${target}.held`, target);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace admits exact result metadata without displaying raw result data", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-trace-result-")), owner = "saved-owner", run = "demo-0";
  try {
    const old = await writeRun(join(root, "runs"), run, owner);
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir,
      run_instance_id: "flat", outcome_protocol: "run-outcome-v1" }));
    const event = appendRunTraceEvent(dir, { kind: "run.started" });
    const control = appendRunControlInStateDir(dir, { action: "pause", run_instance_id: "flat" });
    const resultFile = join(dir, "result.json");
    const body = { code: 0, run_instance_id: "flat", completedAt: event.ts, output: "private-stdout", error: "private-error",
      command: "private-command", killed: true, result_diagnostics: { source: join(old, "diagnostic-not-followed") } };
    await writeFile(join(old, "result.json"), JSON.stringify({ ...body, terminal_acceptance: "natural" }));
    const list = observeDirectActorInspectorList(root, owner, () => true), item = list.items[0]!;
    assert.deepEqual(list.readTrace(item)?.result, { state: "absent" });
    const observed: string[] = [], open = fs.openSync;
    const probe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      observed.push(String(leaf));
      return Reflect.apply(open, fs, [leaf, ...args]);
    });
    syncBuiltinESMExports();
    try {
      for (const outcome of [
        { code: 0, terminal_acceptance: "natural", kind: "process.result", status: "done" },
        { code: 7, terminal_acceptance: "natural", kind: "process.failed", status: "failed" },
      ] as const) {
        await writeFile(resultFile, JSON.stringify({ ...body, code: outcome.code, terminal_acceptance: outcome.terminal_acceptance }));
        observed.length = 0;
        const trace = list.readTrace(item);
        assert.ok(trace);
        assert.deepEqual(trace.result, { state: "observed", shown: true });
        assert.ok(trace.items.some(row => row.id === event.id));
        assert.ok(trace.items.some(row => row.id === `control:${control.id}`));
        const result = trace.items.find(row => row.id === "process:result");
        assert.equal(result?.kind, outcome.kind);
        assert.equal(result?.[TRACE_ITEM_SEQUENCE], 2);
        const chronology = result?.[TRACE_ITEM_CHRONOLOGY];
        assert.equal(chronology?.state, "available");
        if (chronology?.state === "available") assert.equal(chronology.total, 3);
        assert.deepEqual(result?.detail, { code: outcome.code, recorded_at: event.ts, terminal_status: outcome.status });
        assert.doesNotMatch(JSON.stringify(trace), /private-|diagnostic-not-followed|"killed"/);
        assert.deepEqual(observed, [runTraceFile(dir), runControlsFile(dir), resultFile, join(dir, "run.json")]);
      }
      for (const bad of [{ ...body }, { ...body, run_instance_id: "foreign", terminal_acceptance: "natural" },
        { ...body, completedAt: "unknown", terminal_acceptance: "natural" }, { ...body, code: "0", terminal_acceptance: "natural" },
        { ...body, terminal_acceptance: "other" }]) {
        await writeFile(resultFile, JSON.stringify(bad));
        const trace = list.readTrace(item);
        assert.deepEqual(trace?.result, { state: "unavailable" });
        assert.equal(trace?.items.length, 2);
      }
      await writeFile(resultFile, JSON.stringify({ ...body, terminal_acceptance: "natural" }));
      const newer = Array.from({ length: 100 }, (_, i) => ({ ...control, id: `newer-${i}`, queued_at: "2099-01-01T00:00:00.000Z" }));
      await writeFile(runControlsFile(dir), newer.map(record => JSON.stringify(record)).join("\n") + "\n");
      const bounded = list.readTrace(item);
      assert.deepEqual(bounded?.result, { state: "observed", shown: false });
      assert.equal(bounded?.items.length, 100);
      assert.ok(bounded?.items.every(row => row.source === "control"));
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace drops changed result evidence but does not discard unchanged journals", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-trace-result-race-")), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat" }));
    const event = appendRunTraceEvent(dir, { kind: "run.started" });
    const control = appendRunControlInStateDir(dir, { action: "pause", run_instance_id: "flat" });
    const result = join(dir, "result.json"), held = `${result}.held`;
    const bytes = JSON.stringify({ run_instance_id: "flat", code: 0, terminal_acceptance: "natural", completedAt: event.ts });
    await writeFile(result, bytes);
    let read = false, changes = 0;
    const list = observeDirectActorInspectorList(root, owner, () => {
      if (read && changes === 0) { changes++; fs.renameSync(result, held); fs.writeFileSync(result, bytes); }
      return true;
    });
    const open = fs.openSync;
    const probe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      if (leaf === result) read = true;
      return Reflect.apply(open, fs, [leaf, ...args]);
    });
    syncBuiltinESMExports();
    try {
      const trace = list.readTrace(list.items[0]!);
      assert.equal(changes, 1, "the result is replaced after the checked read, before the final source fence");
      assert.deepEqual(trace?.result, { state: "unavailable" });
      assert.deepEqual(new Set(trace?.items.map(row => row.id)), new Set([event.id, `control:${control.id}`]));
      assert.equal(fs.readFileSync(held, "utf8"), bytes);
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace admits fixed runner stream metadata without reading log bodies", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-trace-streams-"))), owner = "saved-owner", run = "demo-0";
  try {
    const old = await writeRun(join(root, "runs"), run, owner);
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat" }));
    await writeFile(join(old, "stdout.txt"), "old-private-source");
    await writeFile(join(old, "stderr.txt"), "old-private-source");
    await writeFile(join(dir, "unselected.log"), "unselected-private-source");
    const stdout = join(dir, "stdout.txt"), stderr = join(dir, "stderr.txt");
    const list = observeDirectActorInspectorList(root, owner, () => true), item = list.items[0]!;
    assert.deepEqual(list.readTrace(item)?.streams, { stdout: { state: "absent" }, stderr: { state: "absent" } });
    await writeFile(stdout, "");
    const privateBytes = Buffer.concat([Buffer.from("private-stderr"), Buffer.from([0xff])]);
    await writeFile(stderr, privateBytes);
    const recorded = fs.statSync(stderr, { bigint: true }).mtime.toISOString();
    const fileOpens: string[] = [], open = fs.openSync, readSync = fs.readSync;
    const meta = join(dir, "run.json");
    let metadataFd: number | undefined, metadataReads = 0;
    const observeOpen = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      const fd = Reflect.apply(open, fs, [leaf, ...args]);
      fileOpens.push(String(leaf));
      if (String(leaf) === meta) metadataFd = fd;
      return fd;
    });
    const forbidden = () => assert.fail("Unexpected body read or inventory scan");
    const read = t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => {
      assert.equal(fd, metadataFd, "Only exact Run metadata may be read");
      metadataReads++;
      return Reflect.apply(readSync, fs, [fd, ...args]);
    });
    const whole = t.mock.method(fs, "readFileSync", forbidden), scan = t.mock.method(fs, "readdirSync", forbidden);
    syncBuiltinESMExports();
    try {
      const trace = list.readTrace(item);
      assert.ok(trace);
      assert.deepEqual(trace.streams, { stdout: { state: "observed", bytes_total: 0, shown: false },
        stderr: { state: "observed", bytes_total: privateBytes.length, shown: true } });
      assert.deepEqual(trace.items.map(row => [row.id, row[TRACE_ITEM_SEQUENCE]]), [["process:stderr", 1]]);
      assert.equal(trace.items[0]?.ts, recorded);
      assert.deepEqual(trace.items[0]?.[TRACE_ITEM_CHRONOLOGY], { state: "available", basis: "recorded_observations", ordinal: 1, total: 1 });
      assert.deepEqual(trace.items[0]?.detail, { bytes: privateBytes.length, path: "stderr.txt", modified_at: recorded, text: "not_read" });
      assert.deepEqual(fileOpens, [stdout, stderr, meta]);
      assert.ok(metadataReads > 0);
      assert.equal(whole.mock.callCount() + scan.mock.callCount(), 0);
      assert.doesNotMatch(JSON.stringify(trace), /private-stderr|"tail"/);
    } finally { scan.mock.restore(); whole.mock.restore(); read.mock.restore(); observeOpen.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace withholds a changed runner stream without replacing the stable sibling", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-trace-stream-race-"))), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat" }));
    const event = appendRunTraceEvent(dir, { kind: "run.started" });
    const stdout = join(dir, "stdout.txt"), stderr = join(dir, "stderr.txt"), held = `${stdout}.held`;
    await writeFile(stdout, "same"); await writeFile(stderr, "stable");
    const list = observeDirectActorInspectorList(root, owner, () => true);
    const open = fs.openSync;
    let swaps = 0;
    const probe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      if (String(leaf) === stderr) { swaps++; fs.renameSync(stdout, held); fs.writeFileSync(stdout, "same"); }
      return Reflect.apply(open, fs, [leaf, ...args]);
    });
    syncBuiltinESMExports();
    try {
      const trace = list.readTrace(list.items[0]!);
      assert.equal(swaps, 1);
      assert.deepEqual(trace?.streams, { stdout: { state: "unavailable" }, stderr: { state: "observed", bytes_total: 6, shown: true } });
      assert.deepEqual(new Set(trace?.items.map(row => row.id)), new Set([event.id, "process:stderr"]));
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector opens a redacted log preview only for the original shown stream row", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-stream-preview-"))), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    const meta = join(dir, "run.json"), stdout = join(dir, "stdout.txt"), stderr = join(dir, "stderr.txt");
    const privateOrigin = join(root, "private-recipe-root");
    await writeFile(meta, JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat",
      values: { recipe_dir: privateOrigin, api_key: "exact-private-literal" } }));
    await writeFile(stdout, `\uFEFF${privateOrigin}/recipe\r\nquoted exact-private-literal\r\n`);
    await writeFile(stderr, "sibling must not be read");
    const list = observeDirectActorInspectorList(root, owner, () => true), row = list.items[0]!;
    const view = list.readTrace(row)!, otherView = list.readTrace(row)!;
    const selected = view.items.find(item => item.id === "process:stdout")!;
    const copy = otherView.items.find(item => item.id === "process:stdout")!;
    assert.ok(selected && copy);
    const opened: string[] = [], open = fs.openSync;
    const probe = t.mock.method(fs, "openSync", (file: fs.PathLike, ...args: unknown[]) => { opened.push(String(file)); return Reflect.apply(open, fs, [file, ...args]); });
    syncBuiltinESMExports();
    try {
      assert.equal(view.readStreamPreview(copy), undefined);
      assert.equal(view.readStreamPreview({ ...selected }), undefined);
      assert.deepEqual(opened, []);
      const preview = view.readStreamPreview(selected);
      assert.deepEqual(preview, { state: "available", tail: "\uFEFF[PRIVATE_RECIPE_ORIGIN]/recipe\r\nquoted [REDACTED]\r\n",
        privacy_basis: "observed_run_metadata", capture_completeness: "not_asserted" });
      assert.deepEqual(opened, [meta, stdout]);
      assert.doesNotMatch(JSON.stringify(view), /readStreamPreview|exact-private-literal|PRIVATE_RECIPE_ORIGIN/);
      fs.renameSync(stdout, `${stdout}.held`);
      fs.writeFileSync(stdout, "replacement log");
      opened.length = 0;
      assert.deepEqual(view.readStreamPreview(selected), { state: "unavailable", reason: "reference_changed" });
      assert.deepEqual(opened, []);
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector revokes selected log preview when SDK lifetime changes at descriptor opening", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-stream-preview-revoke-"))), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat" }));
    const stdout = join(dir, "stdout.txt"); await writeFile(stdout, "private selected text");
    let current = true, selectedFd: number | undefined, reads = 0, closes = 0;
    const list = observeDirectActorInspectorList(root, owner, () => current), view = list.readTrace(list.items[0]!)!;
    const selected = view.items.find(item => item.id === "process:stdout")!;
    assert.ok(selected);
    const open = fs.openSync, read = fs.readSync, close = fs.closeSync;
    const openProbe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      const fd = Reflect.apply(open, fs, [leaf, ...args]);
      if (String(leaf) === stdout) { selectedFd = fd; current = false; }
      return fd;
    });
    const readProbe = t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => {
      if (fd === selectedFd) reads++;
      return Reflect.apply(read, fs, [fd, ...args]);
    });
    const closeProbe = t.mock.method(fs, "closeSync", (fd: number) => { if (fd === selectedFd) closes++; return close(fd); });
    syncBuiltinESMExports();
    try {
      assert.equal(view.readStreamPreview(selected), undefined);
      assert.ok(selectedFd !== undefined);
      assert.deepEqual([reads, closes], [0, 1]);
      current = true;
      assert.equal(view.readStreamPreview(selected), undefined);
      assert.deepEqual([reads, closes], [0, 1]);
    } finally { closeProbe.mock.restore(); readProbe.mock.restore(); openProbe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace uses only manifest-recorded agent metadata from the bound branch", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-recorded-agents-"))), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    const old = await writeRun(join(root, "runs"), run, owner);
    const at = "2026-02-01T00:00:00.000Z", foreign = "private-entry-id";
    const metadata = join(dir, "run.json");
    await writeFile(metadata, JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat", values: { api_key: foreign } }));
    const event = appendRunTraceEvent(dir, { kind: "run.started" });
    const commandId = "command-001", first = `sessions/${commandId}/recorded.jsonl`, missing = `sessions/${commandId}/missing.jsonl`;
    const manifest = { version: 1, run, run_instance_id: "flat", commands: [{ id: commandId, session_files: [first, missing] }] };
    const execution = join(dir, "steps.json");
    await writeFile(execution, JSON.stringify(manifest));
    const message = (id: string, parentId: string | null, role = "assistant") => ({ type: "message", id, parentId, timestamp: at,
      message: { role, content: "non-disclosed-session-body", provider: "non-disclosed-provider" } });
    const source = [{ type: "session", version: 3, id: "native-session-id" }, message("unselected-branch", null),
      message("user-id", null, "user"), message("recorded-turn-id", "user-id"), message(foreign, "recorded-turn-id")]
      .map(row => JSON.stringify(row)).join("\n") + "\n";
    for (const target of [join(dir, first), join(dir, first, "..", "unrecorded.jsonl"), join(old, first)]) {
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, source);
    }
    const list = observeDirectActorInspectorList(root, owner, () => true), item = list.items[0]!;
    const opened: string[] = [], open = fs.openSync;
    const probe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => { opened.push(String(leaf)); return Reflect.apply(open, fs, [leaf, ...args]); });
    const scan = t.mock.method(fs, "readdirSync", () => assert.fail("Recorded agent projection must not discover session files"));
    syncBuiltinESMExports();
    try {
      const snapshot = list.readTrace(item);
      assert.deepEqual(snapshot?.agents, { state: "observed", recorded_files: 2, omitted_files: 1, observed_turns: 2, omitted_turns: 1 });
      const onlyAgent = snapshot?.items.filter(row => row.source === "agent");
      assert.equal(onlyAgent?.length, 1);
      assert.match(onlyAgent?.[0].id ?? "", /^agent:entry:[a-f0-9]{64}$/);
      assert.equal(onlyAgent?.[0].ts, at);
      assert.deepEqual(onlyAgent?.[0][TRACE_ITEM_CHRONOLOGY], { state: "unavailable", basis: "recorded_observations", reason: "metadata_unavailable" });
      assert.deepEqual(onlyAgent?.[0].detail, { command_id: commandId, content_scope: "recorded_turn_metadata", text: "not_included" });
      assert.ok(snapshot?.items.some(row => row.id === event.id));
      assert.doesNotMatch(JSON.stringify(snapshot), /native-session-id|recorded-turn-id|private-entry-id|non-disclosed-|recorded\.jsonl/);
      assert.deepEqual(opened, [runTraceFile(dir), metadata, execution, join(dir, first), join(dir, first)]);
    } finally { scan.mock.restore(); probe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace observes safe declared artifacts at recorded cwd without reading bodies", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-declared-artifacts-"))), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    const cwd = join(root, "captured-cwd"), filename = "nested/../report.txt", expected = `${cwd}${sep}${filename}`;
    await mkdir(join(cwd, "nested"), { recursive: true });
    await writeFile(join(cwd, "report.txt"), "artifact-body-canary");
    const artifactBytes = 128 * 1024 * 1024;
    fs.truncateSync(join(cwd, "report.txt"), artifactBytes);
    await writeFile(join(cwd, "private-artifact.txt"), "private-body");
    const meta = join(dir, "run.json"), endpoint = join(dir, "endpoint.json"), controls = runControlsFile(dir);
    const launchRequest = join(dir, "launch-request-0123456789abcdef.json");
    const controlArtifactSpelling = `${dir}${sep}.${sep}controls.jsonl`;
    await writeFile(endpoint, JSON.stringify({ type: "fifo", path: join(dir, "control.fifo"), run_instance_id: "flat" }));
    const request = appendRunControlInStateDir(dir, { action: "pause", run_instance_id: "flat" });
    await writeFile(launchRequest, '{"recipe":"fixture/request"}\n');
    const launch = { run, ownerId: owner, state_dir: dir, run_instance_id: "flat", cwd, values: { api_key: "private-artifact" },
      artifacts: { report: filename, absent: { path: "missing.txt", required: true }, hidden: "private-artifact.txt",
        protected: join(dir, "steps.json"), protectedEndpoint: endpoint, protectedJournal: controlArtifactSpelling,
        protectedLaunchRequest: launchRequest } };
    await writeFile(meta, JSON.stringify(launch));
    const list = observeDirectActorInspectorList(root, owner, () => true), item = list.items[0]!;
    const opened: string[] = [], readBodies: string[] = [], fds = new Map<number, string>();
    const open = fs.openSync, read = fs.readSync, close = fs.closeSync, lstat = fs.lstatSync;
    const openProbe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      const fd = Reflect.apply(open, fs, [leaf, ...args]); opened.push(String(leaf)); fds.set(fd, String(leaf)); return fd;
    });
    const readProbe = t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => { readBodies.push(fds.get(fd)!); return Reflect.apply(read, fs, [fd, ...args]); });
    const closeProbe = t.mock.method(fs, "closeSync", (fd: number) => { fds.delete(fd); return close(fd); });
    const statProbe = t.mock.method(fs, "lstatSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      assert.doesNotMatch(String(leaf), /private-artifact|progress\.json$/);
      assert.notEqual(String(leaf), endpoint, "Trace must not probe a declared endpoint as an artifact");
      assert.notEqual(String(leaf), controlArtifactSpelling, "Only the canonical Control reader may probe its journal");
      assert.notEqual(String(leaf), launchRequest, "Trace must not probe a retained launch request as an artifact");
      return Reflect.apply(lstat, fs, [leaf, ...args]);
    });
    syncBuiltinESMExports();
    try {
      const trace = list.readTrace(item);
      assert.deepEqual(trace?.artifacts, { state: "observed", declared: 7, omitted: 5 });
      assert.equal(trace?.items.some(row => row.source === "control" && row.id === `control:${request.id}`), true);
      const report = trace?.items.find(row => row.id === "artifact:report");
      const missing = trace?.items.find(row => row.id === "artifact:absent");
      assert.equal(report?.kind, "artifact.available");
      assert.deepEqual(report?.detail, { exists: true, availability: "available", path: expected, size: artifactBytes,
        modified_at: report.ts, body: "not_read", production: "not_asserted" });
      assert.deepEqual(missing?.detail, { exists: false, availability: "missing", path: join(cwd, "missing.txt"), required: true,
        body: "not_read", production: "not_asserted" });
      assert.equal(missing?.level, "warning");
      assert.ok(trace?.items.every(row => row[TRACE_ITEM_CHRONOLOGY]?.state === "unavailable"));
      assert.doesNotMatch(JSON.stringify(trace), /artifact-body-canary|private-artifact|"sha256"|protected/);
      assert.deepEqual(opened, [controls, meta, expected]);
      assert.ok(readBodies.length && readBodies.every(leaf => leaf === meta || leaf === controls));
      assert.equal(fds.size, 0);
    } finally { statProbe.mock.restore(); closeProbe.mock.restore(); readProbe.mock.restore(); openProbe.mock.restore(); syncBuiltinESMExports(); }
    await rm(controls);
    const event = appendRunTraceEvent(dir, { kind: "run.started" });
    await writeFile(meta, JSON.stringify({ ...launch, cwd: undefined, artifacts: { report: filename } }));
    const noCwd = observeDirectActorInspectorList(root, owner, () => true);
    const trace = noCwd.readTrace(noCwd.items[0]!);
    assert.deepEqual(trace?.artifacts, { state: "unavailable" });
    assert.deepEqual(trace?.items.map(row => row.id), [event.id]);
    const declarations = Object.fromEntries(Array.from({ length: 101 }, (_, n) => [`missing-${n}`, `missing-${n}.txt`]));
    await writeFile(meta, JSON.stringify({ ...launch, artifacts: declarations }));
    const boundedList = observeDirectActorInspectorList(root, owner, () => true);
    const probed = new Set<string>();
    const budgetProbe = t.mock.method(fs, "lstatSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      if (String(leaf).startsWith(cwd + sep)) probed.add(String(leaf));
      return Reflect.apply(lstat, fs, [leaf, ...args]);
    });
    syncBuiltinESMExports();
    try {
      const bounded = boundedList.readTrace(boundedList.items[0]!);
      assert.equal(probed.size, 100);
      assert.equal(probed.has(join(cwd, "missing-100.txt")), false);
      assert.equal(bounded?.items.length, 100);
      assert.deepEqual(bounded?.artifacts, { state: "observed", declared: 101, omitted: 2 });
    } finally { budgetProbe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Trace marks a replaced artifact unavailable without reobserving it or dropping its sibling", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-artifact-race-")), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    const first = join(root, "report.txt"), second = join(root, "stable.txt");
    await writeFile(first, "known"); await writeFile(second, "stable");
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat", artifacts: { changed: first, stable: second } }));
    let sampled = false, swaps = 0, openFirst = 0;
    const list = observeDirectActorInspectorList(root, owner, () => {
      if (sampled && swaps === 0) { swaps++; fs.renameSync(first, `${first}.held`); fs.writeFileSync(first, "replacement"); }
      return true;
    });
    const open = fs.openSync;
    const probe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      const fd = Reflect.apply(open, fs, [leaf, ...args]);
      if (String(leaf) === first) { sampled = true; openFirst++; }
      return fd;
    });
    syncBuiltinESMExports();
    try {
      const trace = list.readTrace(list.items[0]!);
      assert.deepEqual([swaps, openFirst], [1, 1]);
      assert.deepEqual(trace?.artifacts, { state: "observed", declared: 2, omitted: 0 });
      const changed = trace?.items.find(item => item.id === "artifact:changed");
      assert.deepEqual(changed?.detail, { availability: "unavailable", path: first, reason: "artifact_changed",
        body: "not_read", production: "not_asserted" });
      assert.equal(trace?.items.find(item => item.id === "artifact:stable")?.kind, "artifact.available");
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector ranks a covered mixed observation before projection caps and withholds private rank metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-covered-ranks-")), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    const meta = join(dir, "run.json"), report = join(root, "report.txt"), stdout = join(dir, "stdout.txt");
    const launch = { run, ownerId: owner, state_dir: dir, run_instance_id: "flat", artifacts: { report } };
    const time = (offset: number) => new Date(Date.UTC(2025, 1, 1) + offset * 1000).toISOString();
    await writeFile(meta, JSON.stringify(launch));
    await writeFile(stdout, "runner text not read"); await writeFile(report, "declared output not read");
    fs.utimesSync(stdout, new Date(time(302)), new Date(time(302)));
    fs.utimesSync(report, new Date(time(304)), new Date(time(304)));
    // Controlled persisted evidence with deliberately distinct source times; no live issuer/clock proof.
    const traceBytes = Array.from({ length: 102 }, (_, i) => JSON.stringify({ id: `canon-${i}`, ts: time(100 + i), kind: "run.note" })).join("\n") + "\n";
    await writeFile(runTraceFile(dir), traceBytes);
    await writeFile(runControlsFile(dir), JSON.stringify({ id: "accepted", action: "pause", status: "queued", run_instance_id: "flat", queued_at: time(300) }) + "\n");
    await writeFile(join(dir, "result.json"), JSON.stringify({ code: 0, completedAt: time(301), run_instance_id: "flat", terminal_acceptance: "natural" }));
    const command = "command-001", recorded = `sessions/${command}/one.jsonl`;
    await mkdir(join(dir, "sessions", command), { recursive: true });
    await writeFile(join(dir, "steps.json"), JSON.stringify({ version: 1, run, run_instance_id: "flat", commands: [{ id: command, session_files: [recorded] }] }));
    await writeFile(join(dir, recorded), [{ type: "session", id: "original", version: 3 },
      { type: "message", id: "assistant", parentId: null, timestamp: time(303), message: { role: "assistant", content: "agent text not shown" } }]
      .map(row => JSON.stringify(row)).join("\n"));
    const selectedTrace = () => {
      const list = observeDirectActorInspectorList(root, owner, () => true);
      return list.readTrace(list.items[0]!)!;
    };
    const admitted = selectedTrace();
    assert.equal(admitted.items.length, 100);
    assert.deepEqual(admitted.items.slice(0, 5).map(row => row.source), ["artifact", "agent", "process", "process", "control"]);
    assert.deepEqual(admitted.items.map(row => row[TRACE_ITEM_CHRONOLOGY]), Array.from({ length: 100 }, (_, index) =>
      ({ state: "available", basis: "recorded_observations", ordinal: 107 - index, total: 107 })));
    assert.ok(Object.isFrozen(admitted.items[0][TRACE_ITEM_CHRONOLOGY]));
    assert.doesNotMatch(JSON.stringify(admitted), /recorded_observations|runner text|declared output|agent text/);
    await rm(report);
    const missingTime = selectedTrace();
    assert.deepEqual(missingTime.artifacts, { state: "observed", declared: 1, omitted: 1 });
    assert.deepEqual(missingTime.items[0][TRACE_ITEM_CHRONOLOGY],
      { state: "unavailable", basis: "recorded_observations", reason: "timestamp_unavailable" });
    await writeFile(report, "declared output not read");
    fs.utimesSync(report, new Date(time(304)), new Date(time(304)));
    const firstSession = fs.readFileSync(join(dir, recorded));
    await writeFile(join(dir, recorded), [{ type: "session", id: "original", version: 3 },
      ...Array.from({ length: 101 }, (_, index) => ({ type: "message", id: `entry-${index}`, parentId: index ? `entry-${index - 1}` : null,
        timestamp: time(500 + index), message: { role: "assistant" } }))].map(row => JSON.stringify(row)).join("\n"));
    const beyondAnchors = selectedTrace();
    assert.equal(beyondAnchors.items.length, 100);
    assert.ok(beyondAnchors.items.every(row => row.source === "agent"));
    assert.deepEqual(beyondAnchors.items.map(row => row[TRACE_ITEM_CHRONOLOGY]), Array.from({ length: 100 }, (_, index) =>
      ({ state: "available", basis: "recorded_observations", ordinal: 207 - index, total: 207 })));
    assert.deepEqual(beyondAnchors.agents, { state: "observed", recorded_files: 1, omitted_files: 0, observed_turns: 101, omitted_turns: 1 });
    await writeFile(join(dir, recorded), firstSession);
    await writeFile(meta, JSON.stringify({ ...launch, values: { api_key: "canon-101" } }));
    const withheld = selectedTrace();
    assert.deepEqual(withheld.items.map(row => row.id), admitted.items.map(row => row.id));
    for (const row of withheld.items) assert.deepEqual(row[TRACE_ITEM_CHRONOLOGY],
      { state: "unavailable", basis: "recorded_observations", reason: "metadata_private" });
    assert.equal(fs.readFileSync(runTraceFile(dir), "utf8"), traceBytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector opens rich redacted detail only for the original shown agent turn", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-agent-detail-"))), owner = "saved-owner", run = "demo-0";
  try {
    const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
    const privateOrigin = join(root, "runtime-origin"), secret = "opaque-private-literal";
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat",
      values: { api_key: secret, recipe_dir: privateOrigin } }));
    const commandId = "command-001", first = `sessions/${commandId}/first.jsonl`, second = `sessions/${commandId}/second.jsonl`;
    const execution = join(dir, "steps.json"), manifest = JSON.stringify({ version: 1, run, run_instance_id: "flat",
      commands: [{ id: commandId, session_files: [first, second] }] });
    await mkdir(join(dir, "sessions", commandId), { recursive: true });
    await writeFile(execution, manifest);
    const timestamp = "2026-02-01T00:00:00.000Z", nextTime = "2026-02-02T00:00:00.000Z", prefix = "x".repeat(3990);
    const msg = (id: string, parentId: string | null, role: string, fields: object, ts = timestamp) =>
      ({ type: "message", id, parentId, timestamp: ts, message: { role, ...fields } });
    await writeFile(join(dir, first), [{ type: "session", id: "origin-session", version: 3 },
      msg("user", null, "user", { content: `${privateOrigin}/recipe\r\n  body whitespace` }),
      msg("picked", "user", "assistant", { model: "provider-model-canary", content: [
        { type: "text", text: `${prefix}${secret}\r\n😀FIN` }, { type: "thinking", thinking: "token=thinking-private" },
        { type: "toolCall", id: "tool-id", name: "local_view", arguments: { path: "public.txt", nested: { password: "nested-private" }, note: secret } },
      ] }),
      msg("picked-result", "picked", "toolResult", { toolCallId: "tool-id", content: [{ type: "text", text: `safe ${secret}` }, { type: "image", data: "image-payload" }] }),
      msg("newer", "picked-result", "assistant", { content: "later-turn-content" }, nextTime),
    ].map(row => JSON.stringify(row)).join("\n"));
    await writeFile(join(dir, second), [{ type: "session", id: "other-session", version: 3 },
      msg("other", null, "assistant", { content: "sibling-file-content" }, nextTime)].map(row => JSON.stringify(row)).join("\n"));
    const list = observeDirectActorInspectorList(root, owner, () => true), item = list.items[0]!;
    const view = list.readTrace(item)!, other = list.readTrace(item)!;
    const selected = view.items.find(row => row.source === "agent" && row.ts === timestamp)!;
    assert.ok(selected);
    const open = fs.openSync, opened: string[] = [];
    const probe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => { opened.push(String(leaf)); return Reflect.apply(open, fs, [leaf, ...args]); });
    syncBuiltinESMExports();
    try {
      assert.equal(view.readAgentDetail({ ...selected }), undefined);
      assert.equal(view.readAgentDetail(other.items.find(row => row.id === selected.id)!), undefined);
      assert.deepEqual(opened, []);
      const detail = view.readAgentDetail(selected);
      assert.deepEqual(detail, { state: "available", detail: { content_scope: "selected_recorded_turn", privacy_basis: "observed_run_metadata",
        assistantText: prefix + "[REDACTED]", userText: "[PRIVATE_RECIPE_ORIGIN]/recipe\r\n  body whitespace", thinking: "token=[REDACTED]",
        toolCalls: [{ id: "tool-id", name: "local_view", arguments: { path: "public.txt", nested: { password: "[REDACTED]" }, note: "[REDACTED]" },
          resultError: false, result: [{ type: "text", text: "safe [REDACTED]" }], omitted_result_blocks: 1 }], unmatchedToolResults: 0,
        coverage: [{ field: ["assistantText"], state: "clipped", omitted_chars: 6 }],
      } });
      assert.deepEqual(opened, [join(dir, first)]);
      assert.doesNotMatch(JSON.stringify(detail), /opaque-private-literal|nested-private|thinking-private|later-turn-content|sibling-file-content|provider-model-canary|image-payload|origin-session/);
      assert.doesNotMatch(JSON.stringify(view), /readAgentDetail|assistantText|thinking|toolCalls|origin-session/);
      fs.renameSync(execution, `${execution}.held`); fs.writeFileSync(execution, manifest);
      opened.length = 0;
      assert.deepEqual(view.readAgentDetail(selected), { state: "unavailable", reason: "reference_changed" });
      assert.deepEqual(opened, []);
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat Inspector Control exposes only checked, redacted requests and a recorded endpoint", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-flat-control-")), owner = "one-pi-session", run = "demo-0";
  try {
    const old = await writeRun(join(root, "runs"), run, owner);
    appendRunControlInStateDir(old, { action: "old", run_instance_id: "old" });
    const { directory } = directRunSessionPaths(root, owner)!;
    const dir = claimRunStateDirectory(join(directory, run), run), meta = join(dir, "run.json");
    const control = runControlsFile(dir), endpoint = join(dir, "endpoint.json"), target = join(root, "not-an-open-endpoint");
    await writeFile(meta, JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat", control: ["enqueue"] }));
    const list = observeDirectActorInspectorList(root, owner, () => true), item = list.items[0]!;
    assert.ok(item);
    const before = list.readControl(item);
    assert.deepEqual(before?.endpoint, { state: "absent" });
    assert.deepEqual(before?.journal, { state: "absent", bytes: null, retained: 0, partial: false });
    const endpointRecord = JSON.stringify({ path: target, type: "fifo", run_instance_id: "flat" });
    await writeFile(endpoint, endpointRecord + " ".repeat(16 * 1024 - Buffer.byteLength(endpointRecord)));
    const local = appendRunControlInStateDir(dir, { action: "enqueue", run_instance_id: "flat", input: { api_key: "private-control-canary" } });
    fs.appendFileSync(control, JSON.stringify({ ...local, id: "foreign-request", run_instance_id: "foreign" }) + "\n{" + "\n");
    const original = fs.openSync, opened: string[] = [];
    const probe = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      opened.push(String(name));
      return Reflect.apply(original, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(list.readControl({ ...item }), undefined);
      assert.deepEqual(opened, []);
      const read = list.readControl(item);
      assert.ok(read);
      assert.deepEqual(read.actions, ["enqueue"]);
      assert.deepEqual(read.endpoint, { state: "recorded", value: { path: target, type: "fifo" } });
      assert.deepEqual(read.journal, { state: "observed", bytes: fs.statSync(control).size, retained: 2, partial: true });
      assert.deepEqual(read.diagnostics, [{ reason: "invalid_control_json", line: 3 }, { reason: "foreign_generation" }]);
      assert.deepEqual(read.requests.map(row => row.value.id), [local.id]);
      assert.doesNotMatch(JSON.stringify(read), /private-control-canary|foreign-request/);
      assert.deepEqual(opened, [meta, endpoint, control]);
      await fs.promises.appendFile(endpoint, " ");
      opened.length = 0;
      assert.equal(list.readControl(item), undefined, "One byte over the endpoint bound withholds the view");
      assert.deepEqual(opened, [meta], "Do not open oversized endpoint metadata, target, or journal");
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Status distinguishes opened listener evidence from endpoint presence and ordinary Runs", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-readiness-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "service-owner", run = "service", generation = "g";
  const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
  const meta = { run, ownerId: owner, delivery_owner_id: owner, state_dir: dir, run_instance_id: generation, control: ["pause"] };
  const target = join(root, "do-not-probe");
  const opened = openedRunControlEndpointRecord({ type: "fifo", path: target }, generation);
  const { readiness: _marker, ...old } = opened;
  const endpoint = join(dir, "endpoint.json");
  await writeFile(join(dir, "run.json"), JSON.stringify(meta));
  await writeFile(join(dir, "steps.json"), JSON.stringify({ status: "running" }));
  const list = observeDirectActorInspectorList(root, owner, () => true), row = list.items[0]!;
  assert.deepEqual(list.readControl(row)?.readiness, { state: "unconfirmed" });
  for (const [record, state] of [
    [old, "unconfirmed"],
    [{ ...opened, readiness: "unknown_v2" }, "unconfirmed"],
    [{ ...opened, ready_at: "2026-01-01" }, "unconfirmed"],
    [{ ...opened, run_instance_id: "replacement" }, "unavailable"],
    [opened, "listener_open_recorded"],
  ] as const) {
    await writeFile(endpoint, JSON.stringify(record));
    const seen: string[] = [], open = fs.openSync;
    const probe = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      seen.push(String(name));
      return Reflect.apply(open, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(list.readControl(row)?.readiness, state === "listener_open_recorded" ? { state, at: opened.ready_at } : { state });
      assert.deepEqual(seen, [join(dir, "run.json"), endpoint], "Status opens the checked records, not the endpoint target");
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  }
  const refresh = () => observeDirectActorInspectorList(root, owner, () => true);
  await writeFile(join(dir, "steps.json"), JSON.stringify({ status: "done" }));
  const terminal = refresh();
  assert.deepEqual(terminal.readControl(terminal.items[0]!)?.readiness, { state: "unconfirmed" });
  await writeFile(join(dir, "steps.json"), JSON.stringify({ status: "running" }));
  await writeFile(join(dir, "run.json"), JSON.stringify({ ...meta, values: { token: opened.ready_at } }));
  const privateTime = refresh();
  assert.deepEqual(privateTime.readControl(privateTime.items[0]!)?.readiness, { state: "unavailable" });
  await writeFile(join(dir, "run.json"), JSON.stringify({ ...meta, control: [] }));
  const ordinary = refresh();
  assert.deepEqual(ordinary.readControl(ordinary.items[0]!)?.readiness, { state: "not_applicable" });
  const named = readNamedDirectRunEvidence(root, owner, run, () => true, { view: "control" });
  assert.ok(named);
  assert.equal(Object.hasOwn(named, "readiness"), false, "Recorded Control evidence does not become a readiness API");
});

test("Named flat Control returns checked recorded evidence without status or clock admission", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-named-flat-control-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "fixture-owner", run = "selected", dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
  const meta = join(dir, "run.json"), journal = runControlsFile(dir), endpoint = join(dir, "endpoint.json");
  const secret = "private-control-canary", action = "private-action", target = join(root, "private-endpoint");
  const seed = { run, ownerId: owner, state_dir: dir, run_instance_id: "original", delivery_owner_id: owner,
    pid: process.pid, control: ["enqueue", action], values: { api_key: secret, password: action, token: "private-endpoint" } };
  await writeFile(meta, JSON.stringify({ ...seed, control: ["enqueue"] }));
  const read = () => readNamedDirectRunEvidence(root, owner, run, () => true, { view: "control" });
  const absent = read();
  assert.ok(absent && "endpoint" in absent);
  assert.deepEqual(absent.endpoint, { state: "absent" });
  assert.deepEqual(absent.journal, { state: "absent", bytes: null, retained: 0, partial: false });
  await writeFile(meta, JSON.stringify(seed));
  await writeFile(endpoint, JSON.stringify({ path: target, type: "fifo", run_instance_id: "original" }));
  await writeFile(join(dir, "steps.json"), '{"status":"completed"}');
  await writeFile(join(dir, "result.json"), '{"code":0}');
  const safe = appendRunControlInStateDir(dir, { action: "enqueue", run_instance_id: "original", input: { note: secret } });
  appendRunControlInStateDir(dir, { action, run_instance_id: "original" });
  fs.appendFileSync(journal, `${JSON.stringify({ ...safe, id: "foreign-request", run_instance_id: "other" })}\n{\n`);
  const open = fs.openSync, opened: string[] = [];
  const observe = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
    opened.push(String(name)); return Reflect.apply(open, fs, [name, ...args]);
  });
  const scan = t.mock.method(fs, "readdirSync", () => assert.fail("No directory scan"));
  const clock = t.mock.method(Date, "now", () => assert.fail("No status-age observation"));
  const processProbe = t.mock.method(process, "kill", () => assert.fail("No native sampling"));
  syncBuiltinESMExports();
  try {
    const view = read();
    assert.ok(view && "scope" in view && view.scope === "recorded_control");
    assert.deepEqual(view.actions, ["enqueue"]);
    assert.deepEqual(view.requests.map(row => [row.id, row.run_instance_id, row.status, row.input]), [[safe.id, "original", "queued", { note: "[REDACTED]" }]]);
    assert.deepEqual(view.endpoint, { state: "unavailable" });
    assert.equal(view.journal.retained, 3);
    assert.equal(view.journal.partial, true);
    assert.equal(view.capacity_basis, "parsed_journal");
    assert.equal(view.capacity.pending, 3, "Keep recorded journal pressure independent of the displayed rows");
    assert.deepEqual(new Set(view.diagnostics.map(row => row.reason)), new Set(["invalid_control_json", "foreign_generation",
      "private_action_declaration", "recorded_endpoint_private", "control_reference_withheld"]));
    assert.doesNotMatch(JSON.stringify(view), /private-control-canary|private-action|private-endpoint|foreign-request|stale|runtime_actions|age_ms/);
    assert.equal(opened.filter(path => path === journal).length, 1);
    assert.deepEqual(new Set(opened), new Set([meta, endpoint, journal, join(dir, RUN_STATE_OWNERSHIP_FILE)]));
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(clock.mock.callCount(), 0);
    assert.equal(processProbe.mock.callCount(), 0);
  } finally { observe.mock.restore(); scan.mock.restore(); clock.mock.restore(); processProbe.mock.restore(); syncBuiltinESMExports(); }
  await writeFile(meta, JSON.stringify({ ...seed, values: { token: safe.queued_at } }));
  assert.equal(read(), undefined, "Private derived oldest timestamp withholds the view rather than masking or recomputing capacity");
});

test("Named flat Control withholds a changed endpoint, journal, generation or lifetime", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-named-flat-control-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "fixture-owner", run = "selected", dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
  const meta = join(dir, "run.json"), endpoint = join(dir, "endpoint.json"), journal = runControlsFile(dir);
  const seed = { run, ownerId: owner, state_dir: dir, run_instance_id: "original", delivery_owner_id: owner };
  await writeFile(meta, JSON.stringify(seed));
  await writeFile(endpoint, JSON.stringify({ path: join(root, "not-an-endpoint"), type: "fifo", run_instance_id: "original" }));
  appendRunControlInStateDir(dir, { action: "enqueue", run_instance_id: "original" });
  for (const change of [endpoint, journal, "lifetime", "generation"]) {
    let opens = 0, active = true;
    const open = fs.openSync;
    const observe = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
      if (name === journal && ++opens === 1) {
        if (change === "lifetime") active = false;
        else if (change === "generation") fs.writeFileSync(meta, JSON.stringify({ ...seed, run_instance_id: "replacement" }));
        else { fs.renameSync(change, `${change}.held`); fs.copyFileSync(`${change}.held`, change); }
      }
      return Reflect.apply(open, fs, [name, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(readNamedDirectRunEvidence(root, owner, run, () => active, { view: "control" }), undefined);
      assert.equal(opens, 1);
    } finally { observe.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("Flat Inspector Control does not present a journal or endpoint replaced during observation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-flat-control-race-")), owner = "one-pi-session", run = "demo-0";
  try {
    const { directory } = directRunSessionPaths(root, owner)!;
    const dir = claimRunStateDirectory(join(directory, run), run);
    const endpoint = join(dir, "endpoint.json"), control = runControlsFile(dir);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id: "flat", control: ["enqueue"] }));
    await writeFile(endpoint, JSON.stringify({ path: join(root, "recorded"), type: "fifo", run_instance_id: "flat" }));
    appendRunControlInStateDir(dir, { action: "enqueue", run_instance_id: "flat" });
    const original = fs.openSync;
    let active = true;
    const view = observeDirectActorInspectorList(root, owner, () => active), item = view.items[0]!;
    for (const change of [control, endpoint, "session"] as const) {
      let reached = 0;
      const probe = t.mock.method(fs, "openSync", (name: fs.PathLike, ...args: unknown[]) => {
        if (name === control && reached++ === 0) {
          if (change === "session") active = false;
          else { fs.renameSync(change, `${change}.held`); fs.copyFileSync(`${change}.held`, change); }
        }
        return Reflect.apply(original, fs, [name, ...args]);
      });
      syncBuiltinESMExports();
      try { assert.equal(view.readControl(item), undefined, change); assert.equal(reached, 1); }
      finally { probe.mock.restore(); syncBuiltinESMExports(); }
      if (change !== "session") { await rm(change); fs.renameSync(`${change}.held`, change); }
    }
    active = true;
    assert.equal(view.readControl(item), undefined, "the observed SDK revocation is sticky");
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function withFlatKillFixture(runCase: (fixture: { root: string; owner: string; run: string; dir: string;
  meta: string; seed(generation: string): Promise<void> }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-flat-kill-")), owner = "pi-session", run = "demo-0";
  try {
    const { directory } = directRunSessionPaths(root, owner)!;
    const dir = join(directory, run), meta = join(dir, "run.json");
    const seed = async (run_instance_id: string) => {
      claimRunStateDirectory(dir, run);
      await writeFile(meta, JSON.stringify({ run, ownerId: owner, state_dir: dir, run_instance_id }));
      await writeFile(join(dir, "steps.json"), '{"status":"running"}');
    };
    await seed("original");
    await writeRun(join(root, "runs"), run, owner);
    await runCase({ root, owner, run, dir, meta, seed });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test("Flat Inspector action tickets bind the original endpoint, input and generation once", async () => {
  await withFlatKillFixture(async ({ root, owner, run, dir, meta }) => {
    const record = { run, ownerId: owner, state_dir: dir, run_instance_id: "original",
      control: ["pause", "seek", "legacy"], control_inputs: { pause: "none", seek: "required" } };
    await writeFile(meta, JSON.stringify(record));
    const endpoint = join(dir, "endpoint.json");
    const opened = openedRunControlEndpointRecord({ type: "fifo", path: join(root, "never-open") }, "original");
    let active = true, calls = 0, retained: (() => boolean) | undefined, fail = false, revoke = false;
    const sent: unknown[] = [];
    const view = observeDirectActorInspectorList(root, owner, () => active, undefined, async (path, request, options) => {
      calls++;
      retained = options.declared.selectionCurrent;
      sent.push([path, request, options.ownerId, options.declared.run, options.declared.inputMode, retained()]);
      if (fail) throw new Error("private cause");
      if (revoke) active = false;
      return { run, action: request.action, run_instance_id: "original", delivery: "delivered" };
    });
    const row = view.items[0]!;
    const read = () => view.readControl(row);
    assert.equal(read()?.prepareAction, undefined);
    await writeFile(endpoint, JSON.stringify(opened));
    const control = read()!;
    assert.ok(control.prepareAction);
    assert.equal(control.prepareAction("legacy"), undefined);
    assert.equal(control.prepareAction("kill"), undefined);
    assert.equal(control.prepareAction("constructor"), undefined);
    assert.ok(!JSON.stringify(control).includes("interactive"));
    assert.equal(await control.prepareAction("seek")!.confirm(), "rejected");
    assert.equal(await control.prepareAction("pause")!.confirm(false), "rejected");
    assert.equal(await control.prepareAction("seek")!.confirm("x".repeat(400)), "rejected");
    const ticket = control.prepareAction("seek")!;
    const pending = ticket.confirm(0);
    assert.equal(await ticket.confirm(1), "rejected");
    assert.equal(await pending, "delivered");
    assert.equal(retained?.(), false);
    assert.deepEqual(sent, [[dir, { action: "seek", input: 0, run_instance_id: "original" }, owner, run, "required", true]]);
    const stale = control.prepareAction("pause")!;
    await writeFile(endpoint, JSON.stringify({ ...opened, path: "replacement" }));
    assert.equal(await stale.confirm(), "rejected");
    assert.equal(calls, 1);
    fail = true;
    const uncertain = read()!.prepareAction!("pause")!;
    assert.equal(await uncertain.confirm(), "unconfirmed");
    assert.equal(await uncertain.confirm(), "rejected");
    fail = false;
    revoke = true;
    assert.equal(await read()!.prepareAction!("pause")!.confirm(), "unconfirmed");
    active = true;
    assert.equal(read(), undefined);
    const fresh = observeDirectActorInspectorList(root, owner, () => true, undefined, async () => { calls++; return {}; });
    const replaced = fresh.readControl(fresh.items[0]!)!.prepareAction!("pause")!;
    await writeFile(meta, JSON.stringify({ ...record, run_instance_id: "new" }));
    assert.equal(await replaced.confirm(), "rejected");
    assert.equal(calls, 3);
  });
});

test("Flat Inspector Kill presents one exact original confirmation to an explicitly supplied stop port", async () => {
  await withFlatKillFixture(async ({ root, owner, run, dir }) => {
    const readOnly = observeDirectActorInspectorList(root, owner, () => true);
    assert.equal(readOnly.prepareKill(readOnly.items[0]!), undefined);
    let calls = 0, retained: (() => boolean) | undefined;
    let reenter: (() => string) | undefined;
    const stop: NonNullable<Parameters<typeof observeDirectActorInspectorList>[3]> = target => {
      calls++;
      const { unchanged, ...identity } = target;
      assert.ok(Object.isFrozen(target));
      assert.deepEqual(identity, { stateDir: dir, ownerId: owner, run, runInstanceId: "original" });
      assert.equal(unchanged(), true);
      retained = unchanged;
      assert.match(reenter!(), /confirmation already consumed/);
      return { killed: true };
    };
    const view = observeDirectActorInspectorList(root, owner, () => true, stop);
    const item = view.items[0]!;
    assert.equal(view.prepareKill({ ...item }), undefined);
    assert.equal(view.prepareKill(readOnly.items[0]!), undefined);
    const ticket = view.prepareKill(item);
    assert.ok(ticket);
    assert.deepEqual([ticket.run, ticket.runInstanceId, ticket.status], [run, "original", "running"]);
    reenter = () => ticket.confirm().message;
    assert.equal(calls, 0);
    assert.deepEqual(ticket.confirm(), { ok: true, message: `Killed run:${run}.` });
    assert.equal(retained?.(), false, "the port's observation cannot outlive dispatch");
    assert.match(ticket.confirm().message, /confirmation already consumed/);
    await writeFile(join(dir, "steps.json"), '{"status":"done"}');
    const terminal = observeDirectActorInspectorList(root, owner, () => true, stop);
    assert.equal(terminal.items[0]?.status, "done");
    assert.equal(terminal.prepareKill(terminal.items[0]!), undefined);
    assert.equal(calls, 1);
  });
});

test("Flat Inspector Kill never reselects a replacement from a captured modal", async () => {
  const variants = ["generation", "owner", "same generation in a new physical slot", "SDK lifetime"] as const;
  for (const variant of variants) await withFlatKillFixture(async ({ root, owner, dir, meta, seed }) => {
    let active = true, calls = 0;
    const view = observeDirectActorInspectorList(root, owner, () => active, () => { calls++; return { killed: true }; });
    const item = view.items[0]!, ticket = view.prepareKill(item);
    assert.ok(ticket);
    if (variant === "generation" || variant === "owner") {
      const record = JSON.parse(fs.readFileSync(meta, "utf8"));
      await writeFile(meta, JSON.stringify({ ...record, ...(variant === "generation" ? { run_instance_id: "next" } : { ownerId: "foreign-owner" }) }));
    } else if (variant === "same generation in a new physical slot") {
      fs.renameSync(dir, `${dir}.held`);
      await seed("original");
    } else active = false;
    assert.match(ticket.confirm().message, /run selection changed/, variant);
    active = true;
    assert.equal(view.prepareKill(item), undefined, variant);
    assert.match(ticket.confirm().message, /confirmation already consumed/, variant);
    assert.equal(calls, 0, variant);
  });
});

test("Flat Inspector Kill carries a sticky in-call observation and does not retry a port failure", async () => {
  await withFlatKillFixture(async ({ root, owner, dir, meta }) => {
    const record = fs.readFileSync(meta, "utf8");
    let active = true, calls = 0, retained: (() => boolean) | undefined;
    const view = observeDirectActorInspectorList(root, owner, () => active, target => {
      calls++;
      retained = target.unchanged;
      assert.equal(retained(), true);
      active = false;
      assert.equal(retained(), false);
      active = true;
      assert.equal(retained(), false);
      throw new Error("controlled stop refusal");
    });
    const item = view.items[0]!, ticket = view.prepareKill(item);
    assert.ok(ticket);
    const result = ticket.confirm();
    assert.equal(result.ok, false);
    assert.match(result.message, /controlled stop refusal/);
    assert.match(result.message, /closure: unconfirmed/);
    assert.equal(retained?.(), false);
    assert.equal(view.prepareKill(item), undefined);
    assert.match(ticket.confirm().message, /confirmation already consumed/);
    assert.equal(calls, 1);
    assert.equal(fs.readFileSync(meta, "utf8"), record);
    assert.equal(fs.existsSync(runTraceFile(dir)), false);
  });
});

function readFixtureRecipe(root: string) {
  const list = observeDirectActorInspectorList(root, "owner", () => true);
  assert.equal(list.items.length, 1);
  const view = list.readRecipe(list.items[0]!);
  assert.ok(view, "The Recipe must be read through the admitted shown row");
  return view;
}

test("inspector hides runtime-owned Recipe origins from model-facing launch values", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-origin-"));
  try {
    const stateDir = claimRunStateDirectory(join(directRunSessionPaths(root, "owner")!.directory, "owned"), "owned");
    await writeFile(
      join(stateDir, "run.json"),
      JSON.stringify({
        state_dir: stateDir,
        run_instance_id: "recipe-generation",
        ownerId: "owner",
        launch_source: "spawn",
        recipe_context_records: [{
          depth: 0,
          import_path: [],
          logical_reference: "sample/task",
          name: "task",
          recipe: {
            defaults: { helper: "{skill_dir}/scripts/private.mjs" },
            template: "{skill_dir}/scripts/private.mjs",
          },
          role: "entry",
          skill: "sample",
          source_file: "/private/skill/recipes/task.json",
          source_kind: "active_skill_component",
        }],
        recipe_file: "/private/skill/recipes/task.json",
        run: "owned",
        values: {
          recipe_dir: "/private/skill/recipes",
          skill_dir: "/private/skill",
          visible: "ok",
        },
      }),
    );
    const view = readFixtureRecipe(root);
    assert.deepEqual(view.launch.values, { visible: "ok" });
    assert.deepEqual(view.identity, {
      run: "owned",
      recipe_stem: "task",
      logical_reference: "sample/task",
      skill: "sample",
      source_kind: "active_skill_component",
      launch_kind: "spawn",
      launch_source: "spawn",
    });
    assert.equal(view.composition[0].logical_reference, "sample/task");
    assert.equal(view.composition[0].skill, "sample");
    assert.doesNotMatch(JSON.stringify(view), /\/private\/skill|"source_file"|"recipe_dir"|"skill_dir"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Recipe projection scrubs known runtime origins embedded in templates, values and keys", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-embedded-origin-"));
  try {
    const stateDir = claimRunStateDirectory(join(directRunSessionPaths(root, "owner")!.directory, "owned"), "owned");
    await writeFile(join(stateDir, "run.json"), JSON.stringify({ run: "owned", ownerId: "owner", state_dir: stateDir, run_instance_id: "recipe-generation",
      recipe_file: "/private/source/recipes/task.json",
      values: { skill_dir: "/private/source", recipe_dir: "/private/source/recipes",
        helper: "/private/source/tools/task.mjs", "/private/source/cache": "visible", api_key: "hidden-key" },
      template: { template: "/private/source/tools/task.mjs", defaults: { nested: {
        actorRecipeContext: { file: "/private/import/recipes/child.json", logical_reference: "suite/child" },
        command: "/private/import/recipes/child.json --safe" } } },
      recipe_context_records: [{ depth: 0, name: "task", logical_reference: "suite/task",
        source_file: "/private/source/recipes/task.json", recipe: { template: "echo {helper}" } }],
    }));
    const view = readFixtureRecipe(root);
    const serialized = JSON.stringify(view);
    assert.doesNotMatch(serialized, /\/private\/source|\/private\/import|hidden-key|"source_file"|"recipe_dir"|"skill_dir"/);
    assert.match(serialized, /PRIVATE_RECIPE_ORIGIN/);
    assert.equal(view.identity.logical_reference, "suite/task");
    assert.equal(view.launch.values && (view.launch.values as Record<string, unknown>).helper, "[PRIVATE_RECIPE_ORIGIN]/tools/task.mjs");
    assert.match(serialized, /"logical_reference":"suite\/child"/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Recipe origin scrubbing preserves canonical references sharing a directory suffix", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-origin-reference-"));
  try {
    const stateDir = claimRunStateDirectory(join(directRunSessionPaths(root, "owner")!.directory, "owned"), "owned");
    await writeFile(join(stateDir, "run.json"), JSON.stringify({ run: "owned", ownerId: "owner", state_dir: stateDir, run_instance_id: "recipe-generation",
      values: { skill_dir: "/task", helper: "/task/tools/helper.mjs" },
      recipe_context_records: [{ depth: 0, name: "task", skill: "suite", source_kind: "active_skill_component",
        logical_reference: "suite/task", recipe: { template: "echo {helper}" } }],
    }));
    const view = readFixtureRecipe(root);
    assert.equal(view.identity.logical_reference, "suite/task");
    assert.equal(view.composition[0].logical_reference, "suite/task");
    assert.doesNotMatch(JSON.stringify(view.launch), /\/task/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("inspector labels user registry capability provenance without exposing its file", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inspector-user-recipe-"));
  try {
    const stateDir = claimRunStateDirectory(join(directRunSessionPaths(root, "owner")!.directory, "owned"), "owned");
    await writeFile(
      join(stateDir, "run.json"),
      JSON.stringify({
        state_dir: stateDir,
        run_instance_id: "recipe-generation",
        ownerId: "owner",
        launch_source: "tool",
        recipe: "transcribe",
        recipe_context_records: [{
          depth: 0,
          import_path: [],
          logical_reference: "transcribe",
          name: "transcribe",
          recipe: { template: "echo user" },
          role: "entry",
          source_file: "/private/agent/recipes/transcribe.json",
          source_kind: "user_registry_capability",
        }],
        run: "owned",
      }),
    );
    const view = readFixtureRecipe(root);
    assert.equal(view.identity.source_kind, "user_registry_capability");
    assert.equal(view.identity.logical_reference, "transcribe");
    assert.equal(view.composition[0].source_kind, "user_registry_capability");
    assert.doesNotMatch(JSON.stringify(view), /\/private\/agent/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function recordedAgentFixture(root: string, run: string, sessionFiles: string[], ownerId = "owner") {
  const commandId = "command-001";
  const directory = claimRunStateDirectory(join(directRunSessionPaths(root, ownerId)!.directory, run), run);
  const identity = { run, run_instance_id: `generation-${run}` };
  await writeFile(join(directory, "run.json"), JSON.stringify({ ...identity, ownerId, state_dir: directory, delivery_owner_id: ownerId }));
  await writeFile(join(directory, "steps.json"), JSON.stringify({ version: 1, ...identity,
    commands: [{ id: commandId, session_files: sessionFiles }] }));
  const observe = () => {
    const list = observeDirectActorInspectorList(root, ownerId, () => true);
    const row = list.items.find(item => item.run === run);
    assert.ok(row);
    const view = list.readTrace(row);
    assert.ok(view);
    return view;
  };
  return { directory, observe };
}

function recordedAgentText(text: string): string {
  return [
    { type: "session", version: 3, id: "native-agent-session" },
    { type: "message", id: "user", parentId: null, timestamp: "2026-02-01T00:00:00.000Z", message: { role: "user", content: text } },
    { type: "message", id: "assistant", parentId: "user", timestamp: "2026-02-01T00:00:01.000Z", message: { role: "assistant", content: "response" } },
  ].map(row => JSON.stringify(row)).join("\n");
}

test("Flat Inspector refuses session namespace and leaf aliases before opening a body", { skip: process.platform === "win32" }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-session-alias-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reference = "sessions/command-001/session.jsonl";
  for (const kind of ["namespace", "leaf"]) {
    const own = await recordedAgentFixture(root, `owned-${kind}`, [reference]);
    const other = await recordedAgentFixture(root, `foreign-${kind}`, [reference], "other");
    const sessions = join(own.directory, "sessions"), foreignSessions = join(other.directory, "sessions");
    const target = kind === "namespace" ? join(other.directory, reference) : join(sessions, "private.data");
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, recordedAgentText("PRIVATE_ALIAS_BODY"));
    if (kind === "namespace") fs.symlinkSync(foreignSessions, sessions, "dir");
    else {
      await mkdir(join(sessions, "command-001"), { recursive: true });
      fs.symlinkSync(target, join(own.directory, reference));
    }
    const open = fs.openSync, readdir = fs.readdirSync;
    const sessionProbes = (path: fs.PathLike): boolean => [sessions, foreignSessions].some(base => String(path).startsWith(base));
    const opened: string[] = [], scanned: string[] = [];
    const opens = t.mock.method(fs, "openSync", (path: fs.PathLike, ...args: unknown[]) => {
      if (sessionProbes(path)) opened.push(String(path));
      return Reflect.apply(open, fs, [path, ...args]);
    });
    const scans = t.mock.method(fs, "readdirSync", (path: fs.PathLike, ...args: unknown[]) => {
      if (sessionProbes(path)) scanned.push(String(path));
      return Reflect.apply(readdir, fs, [path, ...args]);
    });
    syncBuiltinESMExports();
    try {
      const view = own.observe();
      assert.deepEqual(view.agents, { state: "observed", recorded_files: 1, omitted_files: 1, observed_turns: 0, omitted_turns: 0 });
      assert.equal(view.items.some(row => row.source === "agent"), false);
      assert.doesNotMatch(JSON.stringify(view), /PRIVATE_ALIAS_BODY|native-agent-session/);
      assert.deepEqual([opened, scanned], [[], []], kind);
    } finally { scans.mock.restore(); opens.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("Flat Inspector withholds selected agent detail when the source is replaced after the body read", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-session-replaced-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reference = "sessions/command-001/session.jsonl", fixture = await recordedAgentFixture(root, "owned", [reference]);
  const file = join(fixture.directory, reference);
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, recordedAgentText("ORIGINAL_BODY"));
  const view = fixture.observe(), anchor = view.items.find(row => row.source === "agent");
  assert.ok(anchor);
  const original = view.readAgentDetail(anchor);
  assert.equal(original?.state, "available");
  assert.equal(original.detail.userText, "ORIGINAL_BODY");
  const open = fs.openSync, read = fs.readSync, close = fs.closeSync;
  let sourceFd: number | undefined, opens = 0, reads = 0, closes = 0;
  const opened = t.mock.method(fs, "openSync", (path: fs.PathLike, ...args: unknown[]) => {
    const fd = Reflect.apply(open, fs, [path, ...args]);
    if (String(path) === file) { opens++; sourceFd = fd; }
    return fd;
  });
  const readProbe = t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => {
    if (fd === sourceFd) reads++;
    return Reflect.apply(read, fs, [fd, ...args]);
  });
  const closeProbe = t.mock.method(fs, "closeSync", (fd: number) => {
    close(fd);
    if (fd !== sourceFd) return;
    sourceFd = undefined; closes++;
    fs.renameSync(file, file + ".old");
    fs.writeFileSync(file, recordedAgentText("REPLACED_BODY"));
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(view.readAgentDetail(anchor), { state: "unavailable", reason: "reference_changed" });
    assert.ok(reads > 0, "Replacement must follow a body read, not just metadata admission");
    assert.deepEqual([opens, closes], [1, 1]);
    assert.deepEqual(view.readAgentDetail(anchor), { state: "unavailable", reason: "reference_changed" });
    assert.equal(opens, 1, "The stale selection never reopens");
  } finally { closeProbe.mock.restore(); readProbe.mock.restore(); opened.mock.restore(); syncBuiltinESMExports(); }
  const next = fixture.observe(), replacement = next.items.find(row => row.source === "agent");
  assert.ok(replacement);
  const fresh = next.readAgentDetail(replacement);
  assert.equal(fresh?.state, "available");
  assert.equal(fresh.detail.userText, "REPLACED_BODY");
});

test("Flat Inspector contains manifest session paths beneath the selected command namespace", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-inspector-path-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const reference = "sessions/command-001/session.jsonl";
  const foreign = await recordedAgentFixture(root, "foreign", [reference]);
  const foreignPath = join(foreign.directory, reference);
  await mkdir(join(foreignPath, ".."), { recursive: true });
  await writeFile(foreignPath, recordedAgentText("FOREIGN_SECRET"));
  const escapedFromCommand = `sessions/command-001/../../../foreign/${reference}`;
  const escapedFromRun = `../foreign/${reference}`;
  for (const [index, escape] of [escapedFromRun, escapedFromCommand, foreignPath].entries()) {
    const own = await recordedAgentFixture(root, `owned-${index}`, [escape]);
    await mkdir(join(own.directory, "sessions", "command-001"), { recursive: true });
    const open = fs.openSync, opened: string[] = [];
    const probe = t.mock.method(fs, "openSync", (path: fs.PathLike, ...args: unknown[]) => {
      opened.push(String(path));
      return Reflect.apply(open, fs, [path, ...args]);
    });
    syncBuiltinESMExports();
    try {
      const view = own.observe();
      assert.deepEqual(view.agents, index === 1
        ? { state: "observed", recorded_files: 1, omitted_files: 1, observed_turns: 0, omitted_turns: 0 }
        : { state: "unavailable" });
      assert.equal(view.items.some(row => row.source === "agent"), false);
      assert.doesNotMatch(JSON.stringify(view), /FOREIGN_SECRET|native-agent-session/);
      assert.ok(opened.every(path => !path.includes(`${sep}sessions${sep}`)), JSON.stringify(opened));
    } finally { probe.mock.restore(); syncBuiltinESMExports(); }
  }
});

function confirmFixtureKill(root: string, owner: string, stop: NonNullable<Parameters<typeof observeDirectActorInspectorList>[3]>) {
  const view = observeDirectActorInspectorList(root, owner, () => true, stop);
  const ticket = view.prepareKill(view.items[0]!);
  assert.ok(ticket);
  return ticket.confirm();
}

test("Flat Inspector Kill excludes an unowned slot and refuses a caller-invented selector", async () => {
  await withFlatKillFixture(async ({ root, owner, meta }) => {
    const stop = () => assert.fail("a caller-invented or foreign row must not reach the stop port");
    const view = observeDirectActorInspectorList(root, owner, () => true, stop);
    const shown = view.items[0]!;
    assert.ok(shown);
    assert.equal(view.prepareKill({ ...shown, run: "../unselected" }), undefined);
    const record = JSON.parse(fs.readFileSync(meta, "utf8"));
    await writeFile(meta, JSON.stringify({ ...record, ownerId: "foreign-owner" }));
    const foreign = observeDirectActorInspectorList(root, owner, () => true, stop);
    assert.deepEqual(foreign.items, []);
    assert.equal(foreign.prepareKill(shown), undefined);
  });
});

test("AX Inspector Kill feedback preserves selected 180-unit preview boundaries through the flat stop port", async () => {
  await withFlatKillFixture(async ({ root, owner }) => {
    const opaque = "## Already selected\r\n\r\n- list\n  next: content · kept";
    assert.ok(formatActorInspectorKillFeedback("failed", opaque, { clipped: false }).includes("- diagnostic:\n  " + opaque.replaceAll(/\r\n|\r|\n/gu, newline => newline + "  ")));
    const cases = [
      ["## Heading\r\n\r\n- line\nnext: text · kept", "## Heading - line next: text · kept", false],
      ["a".repeat(180), "a".repeat(180), false],
      ["a".repeat(181), "a".repeat(179) + "…", true],
      ["a".repeat(178) + "😀tail", "a".repeat(178) + "…", true],
      ["a".repeat(177) + "😀tail", "a".repeat(177) + "😀…", true],
    ] as const;
    for (const [raw, selected, clipped] of cases) {
      let sent = 0;
      const outcome = confirmFixtureKill(root, owner, () => { sent += 1; return { killed: false, reason: raw }; });
      assert.equal(outcome.ok, false); assert.equal(sent, 1);
      assert.ok(outcome.message.startsWith("- action: kill\n- result: failed\n- diagnostic: " + selected + "\n"));
      assert.equal(outcome.message.includes("- diagnostic_omission: [omitted: unknown]"), clipped);
      assert.ok(outcome.message.includes("- preview_basis: selected legacy preview; upstream completeness/privacy unproven"));
      assert.ok(outcome.message.endsWith("- closure: unconfirmed\n- safety: Do not repeat automatically."));
      assert.equal(Buffer.from(outcome.message).toString("utf8"), outcome.message);
      assert.doesNotMatch(outcome.message, /omitted: \d+ chars/);
    }
    const a = confirmFixtureKill(root, owner, () => ({ killed: false, reason: "x".repeat(181) + "tail".repeat(4) }));
    const b = confirmFixtureKill(root, owner, () => ({ killed: false, reason: "x".repeat(181) + "tail".repeat(4000) }));
    assert.equal(a.message, b.message);
    const malformed = confirmFixtureKill(root, owner, () => ({ killed: false, reason: "bad\ud800text" }));
    assert.match(malformed.message, /- diagnostic: unavailable\n- diagnostic_reason: malformed_legacy_preview\n- diagnostic_omission: \[omitted: unknown\]/);
    assert.doesNotMatch(malformed.message, /…|bad/);
  });
});

test("Inspector Kill AX formatting preserves ordered observations thrown values and partial callback effects through the flat stop port", async () => {
  await withFlatKillFixture(async ({ root, owner }) => {
    const events: string[] = [];
    let messageReads = 0;
    const cause = new Error("cause retained");
    const original = Object.defineProperty(new Error("primary", { cause }), "message", { get() { messageReads += 1; return "Primary\r\n\n diagnostic"; } });
    const outcome = confirmFixtureKill(root, owner, () => {
      events.push("effect"); return {
        get killed() { events.push("killed"); return false; },
        get reason() { events.push("reason"); return { toString() { events.push("coerce"); throw original; } }; },
      };
    });
    assert.deepEqual(events, ["effect", "killed", "reason", "coerce"]);
    assert.equal(messageReads, 1); assert.equal(original.cause, cause);
    assert.match(outcome.message, /- result: failed\n- diagnostic: Primary diagnostic/);
    const token = Symbol("exact secondary");
    let observed = 0;
    const unprintable = Object.defineProperty(new Error(), "message", { get() { observed += 1; throw token; } });
    assert.throws(() => confirmFixtureKill(root, owner, () => { throw unprintable; }), error => error === token);
    assert.equal(observed, 1);
    const value = { toString() { throw token; } };
    const malformed = Object.defineProperty(new Error(), "message", { value });
    assert.throws(() => confirmFixtureKill(root, owner, () => { throw malformed; }), error => error === token);
  });
});

test("Inspector kill bounds canonical control failures in the flat stop port", async () => {
  await withFlatKillFixture(async ({ root, owner }) => {
    const result = confirmFixtureKill(root, owner, () => ({ killed: false, reason: `owner mismatch ${"x".repeat(400)}` }));
    assert.equal(result.ok, false);
    assert.match(result.message, /^- action: kill\n- result: failed\n- diagnostic: owner mismatch/);
    const preview = /^- diagnostic: (.*)$/mu.exec(result.message)![1];
    assert.equal(preview.length <= 180, true, "The legacy 195-character envelope bound included only the old prefix; AX overhead does not enlarge its180-unit preview");
    assert.match(preview, /…$/u);
    assert.match(result.message, /- diagnostic_omission: \[omitted: unknown\]/);
  });
});
