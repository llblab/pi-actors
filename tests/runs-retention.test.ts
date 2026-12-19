/** Age cleanup contracts: controlled filesystem and probe cases, not native closure proof. */
import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { admitDirectRunSession } from "../lib/async-runs.ts";
import { mutationLockPath, withFileMutationLock, writeJsonAtomic } from "../lib/file-state.ts";
import { directRunSessionPaths, runSessionDirectoryKey } from "../lib/paths.ts";
import { admitDirectRunSteerEnvelope, observeDirectRunDeliveryJournal } from "../lib/run-delivery.ts";
import { claimRunStateDirectory } from "./fixtures/run-directory.ts";
import { cleanupExpiredRuns, RUN_MAX_AGE_MS } from "../lib/runs-retention.ts";
import { createToolOutputDirectory } from "../lib/temp.ts";
import { acquireStateStartLock, runLifecycleLockTarget } from "../lib/runs-start.ts";

const FIXTURE_PID = 2_000_000_000;
const DAY = 24 * 60 * 60 * 1000;
const OWNER = "finished-session", CURRENT = "current-session";

/** Move every modification time at or below a path into the past. */
function age(path: string, days: number): void {
  const when = new Date(Date.now() - days * DAY);
  const visit = (target: string) => {
    if (fs.lstatSync(target).isDirectory()) for (const name of fs.readdirSync(target)) visit(join(target, name));
    fs.utimesSync(target, when, when);
  };
  visit(path);
}

function fixture(t: TestContext, onProbe?: (pid: number, signal: NodeJS.Signals | number) => void) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pi-actors-cleanup-")));
  const originalKill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid: number, signal: NodeJS.Signals | number = 0) => {
    onProbe?.(pid, signal);
    if (pid === FIXTURE_PID && signal === 0) throw Object.assign(new Error("controlled absence"), { code: "ESRCH" });
    return originalKill(pid, signal);
  });
  t.after(() => { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const session = (owner: string) => {
    assert.ok(admitDirectRunSession(root, owner, () => true));
    return directRunSessionPaths(root, owner)!.directory;
  };
  const run = (owner: string, name: string, meta: object | null = {}) => {
    const dir = join(directRunSessionPaths(root, owner)!.directory, name);
    claimRunStateDirectory(dir, name);
    if (meta) writeJsonAtomic(join(dir, "run.json"),
      { run: name, run_instance_id: `generation-${name}`, ownerId: owner, state_dir: dir, pid: FIXTURE_PID, ...meta });
    fs.writeFileSync(join(dir, "retained.bin"), Buffer.from([0, 255]));
    return dir;
  };
  return { root, session, run, clean: (options?: { now?: number }) => cleanupExpiredRuns(root, CURRENT, options) };
}

function beforeLockPublication<T>(t: TestContext, onPublish: (target: string) => void, run: () => T): T {
  const rename = fs.renameSync;
  const mocked = t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    const [source, target] = args;
    if (typeof target === "string") onPublish(target);
    return rename(source, target);
  });
  syncBuiltinESMExports();
  try { return run(); }
  finally { mocked.mock.restore(); syncBuiltinESMExports(); }
}

test("Synchronous output keeps an old session until its last spill ages out, never a Run", t => {
  const f = fixture(t);
  const session = f.session(OWNER);
  const output = createToolOutputDirectory({ root: f.root, ownerId: OWNER, sessionIsCurrent: () => true });
  const file = join(output, "stdout.log");
  fs.writeFileSync(file, "old");
  f.run(OWNER, "old-run");
  age(session, 29);
  fs.writeFileSync(file, "fresh");
  assert.deepEqual(f.clean(), { runs: 1, sessions: 0 });
  assert.equal(fs.readFileSync(file, "utf8"), "fresh");
  age(file, 29);
  assert.deepEqual(f.clean(), { runs: 0, sessions: 1 });
  assert.equal(fs.existsSync(session), false);
});

test("A finished Run lives for 28 days after its files last changed", t => {
  const f = fixture(t); f.session(CURRENT); const directory = f.session(OWNER);
  assert.equal(RUN_MAX_AGE_MS, 28 * DAY);
  const old = f.run(OWNER, "old-0"), young = f.run(OWNER, "young-0");
  age(directory, 29); age(young, 27);
  assert.deepEqual(f.clean(), { runs: 1, sessions: 0 });
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(young), true);
  // A recent change to any record keeps an otherwise old Run.
  age(young, 29); fs.writeFileSync(join(young, "result.json"), "{}");
  assert.deepEqual(f.clean(), { runs: 0, sessions: 0 });
  assert.equal(fs.existsSync(young), true);
});

test("A session directory goes with its last Run, never the calling session's", t => {
  const f = fixture(t); const current = f.session(CURRENT), finished = f.session(OWNER), idle = f.session("never-launched");
  const own = f.run(CURRENT, "mine-0"); f.run(OWNER, "done-0"); f.run(OWNER, "done-1");
  for (const directory of [current, finished, idle]) age(directory, 29);
  assert.deepEqual(f.clean(), { runs: 3, sessions: 2 });
  assert.equal(fs.existsSync(finished), false);
  assert.equal(fs.existsSync(idle), false);
  assert.equal(fs.existsSync(own), false);
  assert.deepEqual(fs.readdirSync(current).sort(), [".delivery.json", ".names.json"]);

  // An abandoned session with no support files can leave with its expired Run, regardless of parent mtime.
  const partialOwner = "supportless";
  const partial = directRunSessionPaths(f.root, partialOwner)!.directory;
  const claimed = f.run(partialOwner, "aged-claim", null);
  age(claimed, 29);
  assert.deepEqual(f.clean(), { runs: 1, sessions: 1 });
  assert.equal(fs.existsSync(partial), false);
});

test("Recent support files keep a session directory while its expired Runs are removed", t => {
  const f = fixture(t); f.session(CURRENT); const directory = f.session(OWNER), fresh = f.session("just-started");
  const old = f.run(OWNER, "old-0");
  age(old, 29);
  assert.deepEqual(f.clean(), { runs: 1, sessions: 0 });
  assert.deepEqual(fs.readdirSync(directory).sort(), [".delivery.json", ".names.json"]);
  assert.equal(fs.existsSync(fresh), true);
  // Once the support files are as old, the emptied directory goes too.
  assert.deepEqual(f.clean({ now: Date.now() + 29 * DAY }), { runs: 0, sessions: 2 });
  assert.equal(fs.existsSync(directory), false);
});

test("Cleanup keeps live, foreign and unrecognized Runs with their session", t => {
  const f = fixture(t); f.session(CURRENT); const directory = f.session(OWNER);
  const kept = [
    f.run(OWNER, "live-0", { pid: process.pid }),
    f.run(OWNER, "foreign-0", { ownerId: "someone-else" }),
    f.run(OWNER, "renamed-0", { run: "other-name" }),
    f.run(OWNER, "no-pid-0", { pid: "unknown" }),
  ];
  fs.mkdirSync(join(directory, "unmarked-0"));
  fs.writeFileSync(join(directory, "stray.txt"), "operator file");
  age(directory, 400);
  assert.deepEqual(f.clean(), { runs: 0, sessions: 0 });
  for (const path of [...kept, join(directory, "unmarked-0"), join(directory, "stray.txt")]) assert.equal(fs.existsSync(path), true, path);
});

test("A launch that never published metadata or a process ages out", t => {
  const f = fixture(t); f.session(CURRENT); const directory = f.session(OWNER);
  f.run(OWNER, "claimed-0", null); f.run(OWNER, "unspawned-0", { pid: 0 });
  age(directory, 29);
  assert.deepEqual(f.clean(), { runs: 2, sessions: 1 });
});

test("Published metadata with a corrupt PID is never treated as a zero or absent PID", t => {
  const probes: Array<[number, NodeJS.Signals | number]> = [];
  const f = fixture(t, (pid, signal) => probes.push([pid, signal]));
  f.session(CURRENT);
  const directory = f.session(OWNER), paths = directRunSessionPaths(f.root, OWNER)!;
  const corrupt = [null, false, "", " ", "0", [], [0], String(FIXTURE_PID), [FIXTURE_PID],
    {}, undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1];
  const kept = corrupt.map((pid, index) => f.run(OWNER, `corrupt-${index}`, { pid }));
  const original = new Map([paths.ledgerPath, paths.deliveryPath,
    ...kept.flatMap(run => ["run.json", ".run-state.json", "retained.bin"].map(file => join(run, file))),
  ].map(path => [path, fs.readFileSync(path)]));
  const assertKept = () => { for (const [path, bytes] of original) assert.deepEqual(fs.readFileSync(path), bytes, path); };
  age(directory, 29);
  assert.deepEqual(f.clean(), { runs: 0, sessions: 0 });
  assert.deepEqual(probes, [], "Malformed PID fields must not authorize even a liveness probe");
  assertKept();

  const claimed = f.run(OWNER, "claim-only", null);
  const zero = f.run(OWNER, "unspawned", { pid: 0 });
  const dead = f.run(OWNER, "recorded-exit");
  age(directory, 29);
  assert.deepEqual(f.clean(), { runs: 3, sessions: 0 });
  assert.deepEqual(probes, [[FIXTURE_PID, 0], [FIXTURE_PID, 0]], "Only the valid positive PID is probed, again under lock");
  for (const run of [claimed, zero, dead]) assert.equal(fs.existsSync(run), false, run);
  assertKept();
});

test("A pending urgent steer keeps its Run while the session journal stays", t => {
  const f = fixture(t); const directory = f.session(CURRENT);
  const held = f.run(CURRENT, "urgent-0"), other = f.run(CURRENT, "plain-0");
  assert.ok(admitDirectRunSteerEnvelope({ ownerId: CURRENT, tempDir: f.root, run: "urgent-0", runInstanceId: "generation-urgent-0",
    stateDir: held, eventId: "event-1", level: "warning", kind: "checkpoint.urgent", content: "pending decision",
    occurredAt: "2026-01-01T00:00:00.000Z" }, () => true));
  age(directory, 29);
  assert.deepEqual(f.clean(), { runs: 1, sessions: 0 });
  assert.equal(fs.existsSync(held), true);
  assert.equal(fs.existsSync(other), false);
  // An unreadable journal gives no ground to remove anything it may refer to.
  fs.writeFileSync(join(directory, ".delivery.json"), "{ broken"); age(directory, 29);
  assert.deepEqual(f.clean(), { runs: 0, sessions: 0 });
});

test("Whole-session expiry preserves pending steers and unreadable journals", t => {
  const f = fixture(t); f.session(CURRENT);
  const pending = f.session(OWNER), unreadable = f.session("unreadable-session"), idle = f.session("idle-session");
  const held = f.run(OWNER, "urgent-0"), other = f.run(OWNER, "plain-0");
  const unknown = f.run("unreadable-session", "unknown-0");
  const expired = f.run("idle-session", "expired-0");
  assert.ok(admitDirectRunSteerEnvelope({ ownerId: OWNER, tempDir: f.root, run: "urgent-0", runInstanceId: "generation-urgent-0",
    stateDir: held, eventId: "event-1", level: "warning", kind: "checkpoint.urgent", content: "pending decision",
    occurredAt: "2026-01-01T00:00:00.000Z" }, () => true));
  const journals = [join(pending, ".delivery.json"), join(unreadable, ".delivery.json")];
  fs.writeFileSync(journals[1]!, "{ broken");
  const retained = [...journals, join(held, "retained.bin"), join(unknown, "retained.bin")];
  const bytes = retained.map(path => fs.readFileSync(path));
  for (const directory of [pending, unreadable, idle]) age(directory, 29);
  assert.deepEqual(f.clean(), { runs: 2, sessions: 1 });
  for (const path of [other, expired, idle]) assert.equal(fs.existsSync(path), false, path);
  // The delivery hold applies again when only the held Run remains.
  assert.deepEqual(f.clean(), { runs: 0, sessions: 0 });
  assert.deepEqual(retained.map(path => fs.readFileSync(path)), bytes);
});

test("Expiry preserves sessions and Runs when the delivery decoder rejects valid JSON", t => {
  const f = fixture(t);
  for (const [ownerId, kind] of [[CURRENT, "foreign-owner"], [OWNER, "wrong-schema"], ["bad-steer", "bad-steer"],
    ["empty-corrupt-session", "wrong-schema"]] as const) {
    const session = f.session(ownerId), { deliveryPath } = directRunSessionPaths(f.root, ownerId)!;
    const run = "held-0", stateDir = ownerId === "empty-corrupt-session" ? undefined : f.run(ownerId, run);
    if (kind === "bad-steer") assert.ok(admitDirectRunSteerEnvelope({ ownerId, tempDir: f.root, run, runInstanceId: "generation-held-0",
      stateDir: stateDir!, eventId: "event-1", level: "warning", kind: "checkpoint.urgent", content: "held",
      occurredAt: "2026-01-01T00:00:00.000Z" }, () => true));
    const saved = JSON.parse(fs.readFileSync(deliveryPath, "utf8"));
    if (kind === "foreign-owner") saved.owner_id = "different-owner";
    if (kind === "wrong-schema") saved.schema = "unknown";
    if (kind === "bad-steer") saved.steers[0].state_dir = join(session, "wrong-slot");
    const bytes = Buffer.from(` ${JSON.stringify(saved)}\n`);
    fs.writeFileSync(deliveryPath, bytes);
    assert.throws(() => observeDirectRunDeliveryJournal(f.root, ownerId), /owner|schema|Run location/);
    age(session, 29);
    const result = f.clean();
    assert.deepEqual(result, { runs: 0, sessions: 0 }, `${ownerId}: ${kind}`);
    assert.deepEqual(fs.readFileSync(deliveryPath), bytes);
    if (stateDir) assert.deepEqual(fs.readFileSync(join(stateDir, "retained.bin")), Buffer.from([0, 255]));
  }

  const ownerId = "valid-without-steers", session = f.session(ownerId);
  const { deliveryPath } = directRunSessionPaths(f.root, ownerId)!;
  const stateDir = f.run(ownerId, "expired-0");
  const saved = JSON.parse(fs.readFileSync(deliveryPath, "utf8"));
  delete saved.steers;
  fs.writeFileSync(deliveryPath, JSON.stringify(saved));
  assert.deepEqual(observeDirectRunDeliveryJournal(f.root, ownerId).journal.steers, []);
  age(session, 29);
  assert.deepEqual(f.clean(), { runs: 1, sessions: 1 });
  assert.equal(fs.existsSync(stateDir), false);
  assert.equal(fs.existsSync(deliveryPath), false);
});

test("A steer admitted while expiry waits for the Run lock holds the selected Run", t => {
  const f = fixture(t), session = f.session(CURRENT), run = "urgent-0", stateDir = f.run(CURRENT, run);
  age(session, 29);
  const lock = mutationLockPath(runLifecycleLockTarget(stateDir)), leaf = join(session, ".delivery.json");
  let published: Buffer | undefined;
  const result = beforeLockPublication(t, target => {
    if (target !== lock || published) return;
    assert.ok(admitDirectRunSteerEnvelope({ ownerId: CURRENT, tempDir: f.root, run, runInstanceId: "generation-urgent-0",
      stateDir, eventId: "event-1", level: "warning", kind: "checkpoint.urgent", content: "late hold",
      occurredAt: "2026-01-01T00:00:00.000Z" }, () => true));
    published = fs.readFileSync(leaf);
  }, f.clean);
  assert.ok(published);
  assert.deepEqual(result, { runs: 0, sessions: 0 });
  assert.deepEqual(fs.readFileSync(leaf), published);
  assert.deepEqual(fs.readFileSync(join(stateDir, "retained.bin")), Buffer.from([0, 255]));
});

test("Individual expiry does not delete changed slots or newly modified evidence after locking", t => {
  const f = fixture(t), session = f.session(CURRENT);
  const replaced = f.run(CURRENT, "playback", { singleton: true });
  const claimed = f.run(CURRENT, "bare-claim", null);
  const touched = f.run(CURRENT, "touched");
  const expired = f.run(CURRENT, "unchanged");
  age(session, 29);
  const journal = join(session, ".delivery.json"), savedJournal = fs.readFileSync(journal);
  const replacements = new Map([replaced, claimed, touched].map(dir => [mutationLockPath(runLifecycleLockTarget(dir)), dir]));
  const committed = new Map<string, Buffer>();
  const result = beforeLockPublication(t, target => {
    const dir = replacements.get(target);
    if (dir && replacements.delete(target)) {
      // Publish the competing update under the same lock before the cleanup lock is granted.
      const release = acquireStateStartLock(dir);
      try {
        const path = join(dir, dir === touched ? "retained.bin" : "run.json");
        if (dir === touched) fs.writeFileSync(path, "new evidence with unchanged metadata");
        else {
          const stamp = fs.statSync(dir);
          const name = dir === replaced ? "playback" : "bare-claim";
          writeJsonAtomic(path, { run: name, run_instance_id: `replacement-${name}`, ownerId: CURRENT,
            state_dir: dir, pid: FIXTURE_PID, singleton: dir === replaced });
          // Isolate the record fence: freshness alone must not hide an old-looking replacement.
          fs.utimesSync(path, stamp.atime, stamp.mtime);
          fs.utimesSync(dir, stamp.atime, stamp.mtime);
        }
        committed.set(path, fs.readFileSync(path));
      } finally { release(); }
    }
  }, f.clean);
  assert.equal(replacements.size, 0, "All three interleavings must occur before lock acquisition");
  assert.equal(committed.size, 3, "All competing updates must have been published");
  assert.deepEqual(result, { runs: 1, sessions: 0 });
  assert.equal(fs.existsSync(expired), false);
  for (const [path, bytes] of committed) assert.deepEqual(fs.readFileSync(path), bytes);
  assert.deepEqual(fs.readFileSync(join(replaced, "retained.bin")), Buffer.from([0, 255]));
  assert.deepEqual(fs.readFileSync(journal), savedJournal);
});

test("Expiry of another session cannot bypass the Run lock after a service restart", t => {
  const f = fixture(t); f.session(CURRENT);
  const directory = f.session(OWNER), service = f.run(OWNER, "playback", { singleton: true });
  const sibling = f.run(OWNER, "expired-sibling");
  const path = join(service, "run.json"), journal = join(directory, ".delivery.json");
  const support = fs.readFileSync(journal);
  age(directory, 29);
  const locks = new Set([mutationLockPath(f.root), mutationLockPath(runLifecycleLockTarget(service))]);
  let committed: Buffer | undefined;
  const result = beforeLockPublication(t, target => {
    if (!locks.has(target)) return;
    locks.clear();
    const release = acquireStateStartLock(service);
    try {
      const metadata = JSON.parse(fs.readFileSync(path, "utf8"));
      writeJsonAtomic(path, { ...metadata, run_instance_id: "new-generation", pid: process.pid });
      committed = fs.readFileSync(path);
    } finally { release(); }
  }, f.clean);
  assert.ok(committed, "Competing generation must publish while expiry is waiting");
  assert.deepEqual(result, { runs: 1, sessions: 0 });
  assert.equal(fs.existsSync(sibling), false);
  assert.deepEqual(fs.readFileSync(path), committed);
  assert.deepEqual(fs.readFileSync(join(service, "retained.bin")), Buffer.from([0, 255]));
  assert.deepEqual(fs.readFileSync(journal), support);
});

test("Empty-session expiry rechecks support and visible entries under their publication locks", t => {
  const f = fixture(t); f.session(CURRENT);
  const birthOwner = "late-birth", birthSession = f.session(birthOwner), rootLock = mutationLockPath(f.root);
  age(birthSession, 29);
  let born: string | undefined, entered = false;
  assert.deepEqual(beforeLockPublication(t, target => {
    if (target !== rootLock || entered) return;
    entered = true;
    const stateDir = join(birthSession, "born-before-expiry"), release = acquireStateStartLock(stateDir);
    try { born = withFileMutationLock(f.root, () => f.run(birthOwner, "born-before-expiry", { pid: process.pid })); }
    finally { release(); }
  }, f.clean), { runs: 0, sessions: 0 });
  assert.ok(born && fs.existsSync(born));

  const namesOwner = "late-name", namesSession = f.session(namesOwner);
  const deliveryOwner = "late-delivery", deliverySession = f.session(deliveryOwner);
  for (const directory of [namesSession, deliverySession]) age(directory, 29);
  const names = directRunSessionPaths(f.root, namesOwner)!.ledgerPath;
  const delivery = directRunSessionPaths(f.root, deliveryOwner)!.deliveryPath;
  const updated = new Set<string>();
  const targets = new Map([names, delivery].map(path => [mutationLockPath(path), () => {
    assert.ok(fs.existsSync(rootLock), "Final support locks are acquired under the root lock");
    withFileMutationLock(path, () => fs.utimesSync(path, new Date(), new Date()));
    updated.add(path);
  }]));
  const result = beforeLockPublication(t, target => {
    const publish = targets.get(target);
    if (publish && targets.delete(target)) publish();
  }, f.clean);
  assert.deepEqual(updated, new Set([names, delivery]), "Both support updates must complete before expiry acquires their locks");
  assert.deepEqual(result, { runs: 0, sessions: 0 });
  for (const path of [names, delivery]) assert.equal(fs.existsSync(path), true);
});

test("Cleanup touches only session directories below the root", t => {
  const f = fixture(t); f.session(CURRENT);
  const others = ["runs", "draft-sleep", "tool-review", "outputs", `s-${"a".repeat(64)}`, "A".repeat(16)]
    .map(name => join(f.root, name, "old-0"));
  for (const path of others) {
    fs.mkdirSync(path, { recursive: true });
    fs.writeFileSync(join(path, "run.json"), JSON.stringify({ run: "old-0", ownerId: OWNER, pid: FIXTURE_PID }));
  }
  const link = join(f.root, runSessionDirectoryKey("linked"));
  if (process.platform !== "win32") fs.symlinkSync(join(f.root, "runs"), link);
  age(join(f.root, "runs"), 400);
  assert.deepEqual(f.clean({ now: Date.now() + 400 * DAY }), { runs: 0, sessions: 0 });
  for (const path of others) assert.equal(fs.existsSync(path), true, path);
  if (process.platform !== "win32") assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
});
