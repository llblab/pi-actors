/**
 * Run-state discovery regressions.
 * Covers explicit depth truncation and unbounded teardown discovery.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import test, { mock, type TestContext } from "node:test";
import { directRunSessionPaths } from "../lib/paths.ts";
import { reserveDirectRunName } from "../lib/runs-naming.ts";

import * as RunIndex from "../lib/runs-index.ts";
import { RUN_OUTCOME_PROTOCOL } from "../lib/runs-outcomes.ts";
import { claimRunStateDirectory } from "./fixtures/run-directory.ts";

async function recordedDirectory(root: string, name: string, owner = "session-a") {
  const stateDir = claimRunStateDirectory(join(root, name), name);
  const status = { run: name, state_dir: stateDir, ownerId: owner, run_instance_id: `generation-${name}-1`,
    status: "done", createdAt: "2001-01-01T00:00:00.000Z", progress: { updatedAt: "2001-01-01T00:00:00.000Z" } };
  await writeFile(join(stateDir, "run.json"), `${JSON.stringify(status)}\n`);
  return status;
}

async function directSessionFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-slot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "flat-slot-owner", paths = directRunSessionPaths(root, owner)!;
  const record = async (name: string, options: Record<string, unknown> = {}) => {
    const run = { ...await recordedDirectory(paths.directory, name, owner), delivery_owner_id: owner, ...options };
    await writeFile(join(run.state_dir, "run.json"), JSON.stringify(run));
    return run;
  };
  return { root, owner, paths, record };
}

test("Flat named slot observes one exact owner and keeps the original physical fence", async t => {
  const f = await directSessionFixture(t);
  const run = await f.record("one-slot"), sibling = await f.record("sibling");
  const foreign = await f.record("foreign", { ownerId: "other-owner" });
  await f.record("inherited", { delivery_parent: { run: "foreign" } });
  await f.record("service", { singleton: true });
  const target = run.state_dir, meta = join(target, "run.json");
  const expected = new Set([meta, join(target, ".run-state.json")]);
  const opened: string[] = [], open = fs.openSync;
  const probe = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    opened.push(String(args[0])); return Reflect.apply(open, fs, args);
  });
  const scan = t.mock.method(fs, "readdirSync", () => assert.fail("Exact slot selection must not scan"));
  const native = t.mock.method(process, "kill", () => assert.fail("Exact slot selection must not observe PIDs"));
  const select = (name: string, current = () => true) => RunIndex.observeNamedDirectRunSlot(f.root, f.owner, name, current);
  syncBuiltinESMExports();
  let selected: ReturnType<typeof select>;
  try {
    for (const name of [".archived", "../one-slot", "run:one-slot", "one-slot/"]) {
      assert.equal(select(name, () => assert.fail("Validate the name before caller admission")), undefined);
    }
    assert.equal(select("one-slot", () => false), undefined);
    assert.equal(opened.length, 0);
    for (const name of ["missing", foreign.run, "inherited", "service"]) assert.equal(select(name), undefined);
    assert.ok(opened.every(path => !path.startsWith(`${sibling.state_dir}${sep}`)));
    opened.length = 0;
    assert.equal(select("one-slot", () => !opened.includes(meta)), undefined, "A late caller refusal returns no binding");
    assert.deepEqual(new Set(opened), expected);
    opened.length = 0;
    selected = select("one-slot");
    assert.ok(selected && Object.isFrozen(selected));
    assert.deepEqual([selected.run, selected.run_instance_id, selected.state_dir, selected.direct_attention], [run.run, run.run_instance_id, target, "normal"]);
    assert.deepEqual(new Set(opened), expected);
    opened.length = 0;
    assert.equal(selected.unchanged(), true);
    assert.equal(opened.length, 0);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(native.mock.callCount(), 0);
  } finally { probe.mock.restore(); scan.mock.restore(); native.mock.restore(); syncBuiltinESMExports(); }
  const held = target + ".held";
  await rename(target, held);
  fs.cpSync(held, target, { recursive: true });
  assert.deepEqual(await readFile(meta), await readFile(join(held, "run.json")));
  assert.equal(selected.unchanged(), false, "Copied generation and metadata cannot retarget the observed slot");
  await rm(target, { recursive: true });
  await rename(held, target);
  assert.equal(selected.unchanged(), false, "An observed revocation is final for this selection");
  assert.equal(select("one-slot")?.run_instance_id, run.run_instance_id, "An independent request may select the current slot");
});

test("Flat runtime inventory refuses unsupported filters before probing storage", t => {
  const probes = (["lstatSync", "readdirSync", "openSync"] as const).map(name => t.mock.method(fs, name, () => assert.fail(`Unexpected ${name}`)));
  const unsupported = { [Symbol.toPrimitive]() { assert.fail("Do not coerce the filter"); } };
  const read = (filter: unknown, current = () => true) =>
    RunIndex.readDirectRunInventory(tmpdir(), "filter-owner", current, filter as RunIndex.DirectRunInventoryFilter);
  syncBuiltinESMExports();
  try {
    for (const filter of ["all", "running", "active", "terminal", "killed", "exited", "unproven", "", null, unsupported]) {
      assert.deepEqual(read(filter), { state: "unavailable", reason: "unsupported_status_filter" });
    }
    assert.deepEqual(read("active", () => false), { state: "unavailable", reason: "session_unavailable" });
    assert.deepEqual(probes.map(probe => probe.mock.callCount()), [0, 0, 0]);
  } finally { for (const probe of probes) probe.mock.restore(); syncBuiltinESMExports(); }
});

test("Flat runtime inventory reads one checked outcome per eligible owned slot", async (t) => {
  const f = await directSessionFixture(t);
  const record = (name: string, options: Record<string, unknown> = {}) => f.record(name, { outcome_protocol: RUN_OUTCOME_PROTOCOL, ...options });
  const failed = await record("failed"), done = await record("done", { notification_policy: "silent" });
  const invalid = await record("invalid"), unaccepted = await record("unaccepted"), missing = await record("missing");
  const singleton = await record("singleton", { singleton: true });
  const inherited = await record("inherited", { delivery_parent: {} });
  const legacy = await record("unbound", { outcome_protocol: undefined });
  const foreign = await record("foreign", { ownerId: "different" });
  const outcome = (row: typeof failed, code: unknown, extra = {}) => writeFile(join(row.state_dir, "result.json"), JSON.stringify({
    run_instance_id: row.run_instance_id, code, completedAt: "2001-01-02T00:00:00.000Z", terminal_acceptance: "natural",
    error: "never copy the body", ...extra,
  }));
  await Promise.all([outcome(failed, 7), outcome(done, 0), outcome(singleton, 0), outcome(invalid, "7"), outcome(unaccepted, 7, { terminal_acceptance: "other" }), outcome(inherited, 7), outcome(legacy, 7), outcome(foreign, 7)]);
  const opens: string[] = [], open = fs.openSync;
  const watched = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
    opens.push(String(args[0])); return Reflect.apply(open, fs, args);
  });
  syncBuiltinESMExports();
  try {
    const all = RunIndex.readDirectRunInventory(f.root, f.owner, () => true);
    assert.equal(all.state, "available");
    assert.equal(all.coverage, "observed");
    assert.deepEqual(all.runs.map(row => [row.run, row.status]).sort(), [["done", "done"],
      ["failed", "failed"], ["invalid", "unproven"], ["missing", "unproven"], ["singleton", "done"], ["unaccepted", "unproven"], ["unbound", "unproven"]]);
    assert.deepEqual(all.runs.find(row => row.run === missing.run), { run: missing.run, run_instance_id: missing.run_instance_id,
      ownerId: f.owner, state_dir: missing.state_dir, status: "unproven" });
    assert.deepEqual(opens.filter(path =>
      ["result.json", "trace.jsonl", "controls.jsonl", "steps.json"].includes(basename(path))).sort(),
      [failed, done, singleton, unaccepted, invalid].map(row => join(row.state_dir, "result.json")).sort());
    const only = RunIndex.readDirectRunInventory(f.root, f.owner, () => true, "failed");
    assert.deepEqual(only, { state: "available", coverage: "observed", runs: [{ run: failed.run, run_instance_id: failed.run_instance_id,
      ownerId: f.owner, state_dir: failed.state_dir, status: "failed" }] });
  } finally { watched.mock.restore(); syncBuiltinESMExports(); }
});

test("Flat runtime inventory withholds changed result observations and refuses a revoked lifetime", async t => {
  const f = await directSessionFixture(t);
  const record = await f.record("selected", { outcome_protocol: RUN_OUTCOME_PROTOCOL });
  const path = join(record.state_dir, "result.json");
  const saved = JSON.stringify({ run_instance_id: record.run_instance_id, code: 7, completedAt: "2001-01-02T00:00:00.000Z", terminal_acceptance: "natural" });
  await writeFile(path, saved);
  for (const replace of [true, false]) {
    let read = false, crossed = false;
    const open = fs.openSync;
    const watched = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
      if (args[0] === path) read = true;
      return Reflect.apply(open, fs, args);
    });
    syncBuiltinESMExports();
    try {
      const inventory = RunIndex.readDirectRunInventory(f.root, f.owner, () => {
        if (!read) return true;
        if (!replace) return false;
        if (!crossed) {
          crossed = true;
          fs.renameSync(path, `${path}.previous`);
          fs.writeFileSync(path, saved); // Same bytes, different object.
        }
        return true;
      }, "failed");
      assert.equal(read, true);
      assert.deepEqual(inventory, replace ? { state: "available", coverage: "partial", runs: [] }
        : { state: "unavailable", reason: "inventory_unavailable" });
    } finally { watched.mock.restore(); syncBuiltinESMExports(); }
  }
});

test("Flat discovery binds exact owned immediate Run identities without catalogue, native or sibling reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-discovery-"));
  const owner = "session-A", paths = directRunSessionPaths(root, owner)!, parent = paths.directory;
  const sibling = directRunSessionPaths(root, "Session-A")!.directory;
  const originalOpen = fs.openSync, originalReaddir = fs.readdirSync;
  const opened: string[] = [], scanned: string[] = [];
  try {
    await mkdir(parent);
    await writeFile(paths.ledgerPath, JSON.stringify({ schema: "run-names-v2", owner_id: owner, names: {} }));
    const reserved = reserveDirectRunName(root, owner, "demo/build", { kind: "auto" });
    assert.equal(reserved.state, "reserved");
    if (reserved.state !== "reserved") throw new Error("Expected a reserved path");
    const owned = await recordedDirectory(parent, reserved.name, owner);
    assert.equal(owned.state_dir, reserved.state_dir);
    const foreign = await recordedDirectory(parent, "foreign-0", "Session-A");
    const elsewhere = await recordedDirectory(sibling, "build-0", "Session-A");
    const hidden = await recordedDirectory(parent, ".support", owner);
    const nested = await recordedDirectory(owned.state_dir, "nested-0", owner);
    const retired = await recordedDirectory(join(parent, "archived"), "retired-0", owner);
    const malformed = await recordedDirectory(parent, "broken-0", owner);
    await writeFile(join(malformed.state_dir, "run.json"), "{");
    await mkdir(join(parent, "empty"));
    await symlink(elsewhere.state_dir, join(parent, "redirect"), "junction");
    assert.equal(RunIndex.discoverDirectRunSessionDirs(root, "absent").unchanged(), false);
    fs.openSync = ((path, ...args) => {
      if (typeof path === "string") opened.push(path);
      return Reflect.apply(originalOpen, fs, [path, ...args]);
    }) as typeof fs.openSync;
    fs.readdirSync = ((path, ...args) => {
      if (typeof path === "string") scanned.push(path);
      return Reflect.apply(originalReaddir, fs, [path, ...args]);
    }) as typeof fs.readdirSync;
    syncBuiltinESMExports();
    const discovered = RunIndex.discoverDirectRunSessionDirs(root, owner);
    assert.deepEqual(scanned, [parent]);
    assert.deepEqual(discovered.runs.map(({ unchanged, ...row }) => row), [{ run: owned.run, run_instance_id: owned.run_instance_id, state_dir: owned.state_dir }]);
    assert.deepEqual(discovered.issues, [{ path: malformed.state_dir, reason: "unreadable" }]);
    assert.equal(opened.filter(path => path === join(owned.state_dir, "run.json")).length, 1);
    assert.ok(opened.includes(join(foreign.state_dir, "run.json")), "owner filtering uses the recorded owner, not directory spelling");
    for (const directory of [elsewhere.state_dir, hidden.state_dir, nested.state_dir, retired.state_dir, join(parent, "redirect")]) {
      assert.ok(opened.every(path => !path.startsWith(directory)));
    }
    assert.ok(opened.every(path => /(?:run\.json|\.run-state\.json)$/.test(path)));
    assert.equal(discovered.unchanged(), true);
    assert.equal(discovered.runs[0]!.unchanged(), true);
    const metadata = join(owned.state_dir, "run.json");
    await rename(metadata, join(owned.state_dir, "prior.json"));
    await writeFile(metadata, JSON.stringify(owned));
    assert.equal(discovered.runs[0]!.unchanged(), false, "the same generation on replacement bytes does not repair an observation");
    await rename(parent, `${parent}-held`);
    await mkdir(parent);
    assert.equal(discovered.unchanged(), false);
  } finally {
    fs.openSync = originalOpen;
    fs.readdirSync = originalReaddir;
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
  }
});

test("Direct Run file navigation checks current session and generation without catalog, bodies, work or time", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-directory-navigation-"));
  try {
    const meta = await recordedDirectory(root, "selected");
    await writeFile(join(meta.state_dir, "result.json"), "BODY_MUST_NOT_BE_READ");
    const formerExportDir = join(meta.state_dir, "evidence"), formerIndex = join(meta.state_dir, "context-index.json");
    await writeFile(formerIndex, "FORMER_INDEX_MUST_NOT_BE_OBSERVED");
    await mkdir(formerExportDir);
    await writeFile(join(formerExportDir, "sessions.json"), "FORMER_EXPORT_MUST_NOT_BE_OBSERVED");
    await mkdir(join(meta.state_dir, "controls.jsonl"));
    if (process.platform !== "win32") await fs.promises.symlink(join(meta.state_dir, "result.json"), join(meta.state_dir, "stderr.txt"));
    const read = (RunIndex as any).readRunDirectoryNavigation;
    assert.equal(typeof read, "function");
    const before = await readFile(join(meta.state_dir, "run.json"));
    const originalOpen = fs.openSync, originalLstat = fs.lstatSync;
    const opened: string[] = [], slotProbes: string[] = [];
    const open = mock.method(fs, "openSync", (path: fs.PathLike, ...args: any[]) => {
      opened.push(String(path));
      assert.ok(!/result\.json|context-index\.json|index\.json$/.test(String(path)) && !String(path).startsWith(formerExportDir), "No catalog, export or file-body reads");
      return Reflect.apply(originalOpen, fs, [path, ...args]);
    });
    const lstat = mock.method(fs, "lstatSync", (path: fs.PathLike, ...args: any[]) => {
      if (String(path) === join(meta.state_dir, "stderr.txt")) slotProbes.push("stderr");
      if (String(path).startsWith(formerExportDir)) slotProbes.push("evidence");
      if (String(path) === formerIndex) slotProbes.push("context_index");
      return Reflect.apply(originalLstat, fs, [path, ...args]);
    });
    const scan = mock.method(fs, "readdirSync", () => { throw new Error("No scans"); });
    const kill = mock.method(process, "kill", () => { throw new Error("No process probes"); });
    const now = mock.method(Date, "now", () => { throw new Error("No timing"); });
    syncBuiltinESMExports();
    let value: any;
    try {
      assert.deepEqual(read(meta.state_dir, meta, undefined), { state: "unavailable", reason: "session_unavailable" });
      assert.deepEqual(read(meta.state_dir, meta, "foreign"), { state: "unavailable", reason: "session_mismatch" });
      assert.equal(opened.length, 0, "Foreign/unavailable session is filtered before filesystem observations");
      value = read(meta.state_dir, meta, "session-a");
      assert.equal(read(meta.state_dir, { ...meta, run_instance_id: "stale" }, "session-a").reason, "identity_mismatch");
    } finally { open.mock.restore(); lstat.mock.restore(); scan.mock.restore(); kill.mock.restore(); now.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(value.state, "available"); assert.equal(value.run, meta.run); assert.equal(value.run_instance_id, meta.run_instance_id);
    assert.equal(value.directory, meta.state_dir); assert.equal(value.content_scope, "file_locations_only");
    assert.equal(value.file_inventory_scope, "canonical_starting_locations"); assert.equal(value.files.length, 7);
    assert.deepEqual(slotProbes, ["stderr"], "Fresh navigation never probes the former index or export directory");
    assert.deepEqual(value.files.map((file: { role: string }) => file.role), ["result", "metadata", "execution", "trace", "control", "stdout", "stderr"]);
    assert.equal(value.files.find((f: any) => f.role === "control").state, "unavailable");
    assert.equal(value.files.find((f: any) => f.role === "stderr").state, process.platform === "win32" ? "missing" : "unavailable");
    assert.ok(Object.isFrozen(value) && Object.isFrozen(value.files) && value.files.every(Object.isFrozen));
    assert.equal(value.files.find((f: any) => f.role === "metadata").path, join(meta.state_dir, "run.json"));
    assert.equal(value.files.find((f: any) => f.role === "result").bytes_total, Buffer.byteLength("BODY_MUST_NOT_BE_READ"));
    assert.doesNotMatch(JSON.stringify(value), /BODY_MUST_NOT_BE_READ|context-index\.json|evidence\/sessions\.json/);
    assert.deepEqual(await readFile(join(meta.state_dir, "run.json")), before);
    assert.equal(fs.existsSync(join(root, "index.json")), false, "No registration/read repair is required");

    const stat = fs.lstatSync;
    let replaced = false;
    const change = mock.method(fs, "lstatSync", (path: fs.PathLike, ...args: any[]) => {
      if (!replaced && String(path) === join(meta.state_dir, "stdout.txt")) {
        replaced = true; fs.writeFileSync(join(meta.state_dir, "run.json"), JSON.stringify({ ...meta, run_instance_id: "replacement" }));
      }
      return Reflect.apply(stat, fs, [path, ...args]);
    });
    syncBuiltinESMExports();
    try { assert.equal(read(meta.state_dir, meta, "session-a").reason, "observation_changed"); }
    finally { change.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(replaced, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Direct Run navigation refuses an oversized whole location row instead of truncating paths", { skip: process.platform === "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-directory-navigation-budget-"));
  try {
    // JSON escaping, not a path beyond Darwin PATH_MAX, exhausts the encoded navigation budget.
    const nested = join(root, ...Array.from({ length: 6 }, (_, i) => String(i) + "\u0001".repeat(80)));
    await mkdir(nested, { recursive: true });
    const meta = await recordedDirectory(nested, "selected");
    for (const leaf of ["result.json", "steps.json", "trace.jsonl", "controls.jsonl", "stdout.txt", "stderr.txt"]) await writeFile(join(meta.state_dir, leaf), "x");
    const value = RunIndex.readRunDirectoryNavigation(meta.state_dir, meta, "session-a");
    assert.deepEqual(value, { state: "unavailable", reason: "response_too_large" });
    assert.ok(!JSON.stringify(value).includes(nested));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Frozen file navigation decoding is pure, literal, schema-only and rejects substituted paths or callbacks", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-navigation-data-"));
  try {
    const meta = await recordedDirectory(root, "selected");
    const observed = RunIndex.readRunDirectoryNavigation(meta.state_dir, meta, "session-a");
    assert.equal(observed.state, "available");
    const input = JSON.parse(JSON.stringify(observed)), expected = structuredClone(input);
    const index = { role: "context_index", format_hint: "json", state: "present", path: join(meta.state_dir, "context-index.json"), bytes_total: 2, mutable: true };
    const withIndex = (file: object) => ({ ...input, files: [file, ...input.files] });
    const retainedFile = { role: "published_sessions", format_hint: "json", state: "present",
      path: join(meta.state_dir, "evidence", "sessions.json"), bytes_total: 1, mutable: true };
    const withExport = (file: object) => ({ ...input, files: [index, ...input.files.slice(0, 3), file, ...input.files.slice(3)] });
    const retained = withIndex(index), oldest = withExport(retainedFile);
    const originals = { readFileSync: fs.readFileSync, readdirSync: fs.readdirSync, statSync: fs.statSync, lstatSync: fs.lstatSync };
    const kill = process.kill, now = Date.now, forbidden = () => assert.fail("Data decoding must not observe sources/time/native state");
    Object.assign(fs, { readFileSync: forbidden, readdirSync: forbidden, statSync: forbidden, lstatSync: forbidden }); process.kill = forbidden as typeof process.kill; Date.now = forbidden;
    syncBuiltinESMExports();
    let decoded: any;
    try {
      decoded = RunIndex.decodeRunDirectoryNavigation(input);
      for (const saved of [retained, oldest]) {
        const wire = JSON.stringify(saved);
        assert.equal(JSON.stringify(RunIndex.decodeRunDirectoryNavigation(JSON.parse(wire))), wire,
          "Frozen layouts keep exact encoded references without probing them");
      }
      for (const bad of [{ ...input, extra: true }, { ...input, directory: "relative" }, { ...input, files: [] },
        { ...input, files: [...input.files.slice(0, 4), ...input.files.slice(5), input.files[4]] },
        withIndex({ ...index, path: join(root, "unadmitted", "context-index.json") }),
        withExport({ ...retainedFile, path: join(root, "unadmitted", "sessions.json") }),
        { ...input, files: [...input.files, retainedFile] },
        { ...input, files: input.files.map((file: any, i: number) => i === 2 ? { ...file, path: join(root, "foreign.json") } : file) },
        { ...input, files: input.files.map((file: any, i: number) => i === 2 ? { ...file, bytes_total: -1 } : file) },
        { state: "unavailable", reason: "invented" }, { state: "unavailable", reason: "identity_unavailable", directory: root },
        Object.defineProperty({}, "state", { get: forbidden })]) assert.throws(() => RunIndex.decodeRunDirectoryNavigation(bad), /navigation data/);
    } finally { Object.assign(fs, originals); process.kill = kill; Date.now = now; syncBuiltinESMExports(); }
    input.files[2].path = "mutated";
    assert.deepEqual(decoded, expected); assert.ok(Object.isFrozen(decoded) && Object.isFrozen(decoded.files) && decoded.files.every(Object.isFrozen));
  } finally { await rm(root, { recursive: true, force: true }); }
});
