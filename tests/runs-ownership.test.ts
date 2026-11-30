/**
 * Run state ownership regression tests.
 * Covers launch claims, symlink aliases, and ownership guards.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";

import {
  assertOwnedRunStateDirectory,
  claimFreshDirectRunDirectory,
  observeDirectRunSessionDirectories,
  observeDirectRunSessionVacancy,
  RUN_STATE_OWNERSHIP_FILE,
} from "../lib/runs-ownership.ts";
import { directRunSessionPaths } from "../lib/paths.ts";

test("Run state ownership binds one name to a canonical directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-run-ownership-"));
  try {
    const owned = join(root, "owned");
    const unchanged = claimFreshDirectRunDirectory(owned, "owned-run", () => {});
    assert.equal(unchanged(), true);
    const marker = JSON.parse(await readFile(join(owned, RUN_STATE_OWNERSHIP_FILE), "utf8"));
    assert.equal(marker.run, "owned-run");
    assert.equal(marker.state_dir, owned);
    assert.equal(typeof marker.ownership_token, "string");
    assert.equal(assertOwnedRunStateDirectory(owned, "owned-run"), owned);
    assert.throws(() => assertOwnedRunStateDirectory(owned, "other-run"), /ownership marker does not match/);
    assert.throws(() => claimFreshDirectRunDirectory(owned, "owned-run", () => {}), { code: "EEXIST" });
    const unrelated = join(root, "project-root");
    await mkdir(unrelated);
    await writeFile(join(unrelated, "package.json"), "{}");
    assert.throws(() => assertOwnedRunStateDirectory(unrelated, "project-root"));
    const alias = join(root, "alias");
    await symlink(owned, alias, "dir");
    assert.throws(() => assertOwnedRunStateDirectory(alias, "owned-run"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Direct session directory observation selects only the exact owner's existing frames without opening state files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-directory-observation-"));
  try {
    const paths = directRunSessionPaths(root, "session-a")!;
    const foreign = directRunSessionPaths(root, "Session-a")!;
    await mkdir(foreign.directory);
    assert.deepEqual(observeDirectRunSessionDirectories(root, "session-a"), { state: "unavailable", reason: "directory_unavailable" });
    assert.deepEqual(observeDirectRunSessionDirectories(root, undefined), { state: "unavailable", reason: "session_unavailable" });
    assert.deepEqual(await readdir(root), [basename(foreign.directory)]);
    await mkdir(paths.directory);
    const observation = observeDirectRunSessionDirectories(root, "session-a");
    assert.equal(observation.state, "observed");
    if (observation.state !== "observed") throw new Error("Expected direct directory observation");
    assert.deepEqual(observation.paths, paths);
    assert.equal(observation.unchanged(), true);
    await mkdir(paths.ledgerPath);
    await writeFile(paths.deliveryPath, "not JSON");
    assert.equal(observation.unchanged(), true, "directory identity does not certify state files");
    assert.equal(await readFile(paths.deliveryPath, "utf8"), "not JSON");
    assert.deepEqual(observeDirectRunSessionDirectories("relative-root", "session-a"), { state: "unavailable", reason: "session_unavailable" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Direct session directory observation refuses aliases and revokes replaced root and session frames", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "pi-actors-directory-replacement-"));
  try {
    for (const slot of ["root", "session"] as const) {
      const root = join(fixture, slot);
      const paths = directRunSessionPaths(root, "session-a")!;
      const target = slot === "root" ? root : paths.directory;
      const moved = `${target}-held`;
      await mkdir(paths.directory, { recursive: true });
      const observation = observeDirectRunSessionDirectories(root, "session-a");
      assert.equal(observation.state, "observed");
      if (observation.state !== "observed") throw new Error("Expected direct directory observation");
      await rename(target, moved);
      await symlink(moved, target, "junction");
      assert.deepEqual(observeDirectRunSessionDirectories(root, "session-a"), { state: "unavailable", reason: "directory_unavailable" }, slot);
      await rm(target, { recursive: true, force: true });
      await mkdir(paths.directory, { recursive: true });
      assert.equal(observation.unchanged(), false, slot);
      assert.equal(observeDirectRunSessionDirectories(root, "session-a").state, "observed", "a fresh physical observation does not attest ownership");
      await rm(target, { recursive: true, force: true });
      await rename(moved, target);
      assert.equal(observation.unchanged(), false, "restoration cannot revive an invalidated observation");
      assert.equal(observeDirectRunSessionDirectories(root, "session-a").state, "observed");
    }
    const parent = join(fixture, "parent"), parentAlias = join(fixture, "alias");
    const root = join(parent, "nested-root");
    await mkdir(directRunSessionPaths(root, "session-a")!.directory, { recursive: true });
    await symlink(parent, parentAlias, "junction");
    assert.deepEqual(observeDirectRunSessionDirectories(join(parentAlias, "nested-root"), "session-a"), { state: "unavailable", reason: "directory_unavailable" });
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});

test("Direct directory observation refuses a mixed frame assembled across a session replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-directory-mixed-frame-"));
  const paths = directRunSessionPaths(root, "session-a")!;
  const original = fs.lstatSync;
  let replaced = false;
  try {
    await mkdir(paths.directory);
    fs.lstatSync = ((path, options) => {
      if (path === paths.directory && !replaced) {
        replaced = true;
        fs.renameSync(root, `${root}-held`);
        fs.mkdirSync(paths.directory, { recursive: true });
      }
      return original(path, options);
    }) as typeof fs.lstatSync;
    syncBuiltinESMExports();
    assert.deepEqual(observeDirectRunSessionDirectories(root, "session-a"), { state: "unavailable", reason: "observation_changed" });
    assert.equal(replaced, true);
  } finally {
    fs.lstatSync = original;
    syncBuiltinESMExports();
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-held`, { recursive: true, force: true });
  }
});

test("Flat directory frames bind birth independently of inode and keep the ownership marker fence separate", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-direct-claim-frame-"));
  try {
    const { directory } = directRunSessionPaths(root, "owner")!;
    await mkdir(directory);
    const session = observeDirectRunSessionDirectories(root, "owner");
    if (session.state !== "observed") assert.fail(session.reason);
    const run = join(directory, "run0");
    const unchanged = claimFreshDirectRunDirectory(run, "run0", () => assert.equal(session.unchanged(), true));
    assert.equal(assertOwnedRunStateDirectory(run, "run0"), run);
    await writeFile(join(run, "unrelated.txt"), "Physical directory identity is not immutable contents");
    assert.equal(unchanged(), true);

    const original = fs.lstatSync;
    let target = run;
    const override = t.mock.method(fs, "lstatSync", (path: fs.PathLike, ...args: unknown[]) => {
      const observed = Reflect.apply(original, fs, [path, ...args]);
      if (String(path) === target && typeof observed.birthtimeNs === "bigint") observed.birthtimeNs += 1n;
      return observed;
    });
    syncBuiltinESMExports();
    try {
      assert.equal(unchanged(), false, "same device/inode with changed observed birth does not bind the fresh slot");
      target = directory;
      assert.equal(session.unchanged(), false, "same device/inode with changed observed birth does not bind the session");
    } finally { override.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(session.unchanged(), false, "a revoked session observation cannot be repaired");

    const second = join(directory, "run1");
    const replacementSession = observeDirectRunSessionDirectories(root, "owner");
    if (replacementSession.state !== "observed") assert.fail(replacementSession.reason);
    const secondUnchanged = claimFreshDirectRunDirectory(second, "run1", () => assert.equal(replacementSession.unchanged(), true));
    const leaf = join(second, RUN_STATE_OWNERSHIP_FILE), spare = `${leaf}.spare`;
    await writeFile(spare, await readFile(leaf));
    await rename(spare, leaf);
    assert.equal(secondUnchanged(), false, "same bytes in a replaced marker do not preserve the claim");
    assert.equal(replacementSession.unchanged(), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat session vacancy requires an existing root and never treats a partial slot, alias or probe fault as absence", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-session-vacancy-"));
  const owner = "historic-pi-session";
  try {
    const paths = directRunSessionPaths(root, owner)!;
    const old = join(root, "runs", owner, "demo-0");
    await mkdir(old, { recursive: true });
    await writeFile(join(old, "run.json"), "legacy sentinel");
    assert.deepEqual(observeDirectRunSessionVacancy(root, undefined), { state: "unavailable", reason: "session_unavailable" });
    assert.deepEqual(observeDirectRunSessionVacancy(join(root, "missing"), owner), { state: "unavailable", reason: "directory_unavailable" });
    const absent = observeDirectRunSessionVacancy(root, owner);
    if (absent.state !== "absent") assert.fail(`Expected vacancy; got ${absent.state}`);
    assert.deepEqual(absent.paths, paths);
    assert.deepEqual(await readdir(root), ["runs"]);
    assert.equal(absent.unchanged(), true);
    await mkdir(paths.directory);
    await writeFile(paths.ledgerPath, "partial sentinel");
    assert.deepEqual(observeDirectRunSessionVacancy(root, owner), { state: "occupied" });
    assert.equal(absent.unchanged(), false);
    assert.equal(await readFile(paths.ledgerPath, "utf8"), "partial sentinel");
    await rm(paths.directory, { recursive: true });
    assert.equal(absent.unchanged(), false, "removal must not revive the original observation");
    await symlink(old, paths.directory, "junction");
    assert.deepEqual(observeDirectRunSessionVacancy(root, owner), { state: "occupied" });
    await rm(paths.directory, { recursive: true });

    const original = fs.lstatSync;
    const probe = t.mock.method(fs, "lstatSync", (path: fs.PathLike, ...args: unknown[]) => {
      if (path === paths.directory) throw Object.assign(new Error("controlled unreadable slot"), { code: "EACCES" });
      return Reflect.apply(original, fs, [path, ...args]);
    });
    syncBuiltinESMExports();
    try { assert.deepEqual(observeDirectRunSessionVacancy(root, owner), { state: "unavailable", reason: "directory_unavailable" }); }
    finally { probe.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(await readFile(join(old, "run.json"), "utf8"), "legacy sentinel");
    assert.equal(fs.existsSync(paths.directory), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Flat session vacancy rejects root replacement even when both leaf probes see absence", async (t) => {
  const fixture = await mkdtemp(join(tmpdir(), "pi-actors-vacancy-replace-"));
  try {
    for (const phase of ["initial", "recheck"] as const) {
      const root = join(fixture, phase), held = `${root}-held`, owner = "same-owner";
      await mkdir(root);
      const path = directRunSessionPaths(root, owner)!.directory;
      const original = fs.lstatSync;
      const before = phase === "recheck" ? observeDirectRunSessionVacancy(root, owner) : undefined;
      let replaced = false;
      const probe = t.mock.method(fs, "lstatSync", (candidate: fs.PathLike, ...args: unknown[]) => {
        if (candidate === path && !replaced) {
          replaced = true;
          fs.renameSync(root, held);
          fs.mkdirSync(root);
        }
        return Reflect.apply(original, fs, [candidate, ...args]);
      });
      syncBuiltinESMExports();
      try {
        if (before) {
          if (before.state !== "absent") assert.fail(`Expected vacancy; got ${before.state}`);
          assert.equal(before.unchanged(), false);
        } else {
          assert.deepEqual(observeDirectRunSessionVacancy(root, owner), { state: "unavailable", reason: "observation_changed" });
        }
        assert.equal(replaced, true);
      } finally { probe.mock.restore(); syncBuiltinESMExports(); }
      assert.deepEqual(await readdir(root), []);
      assert.deepEqual(await readdir(held), []);
      await rm(root, { recursive: true }); await rename(held, root);
      if (before?.state === "absent") assert.equal(before.unchanged(), false);
      assert.equal(observeDirectRunSessionVacancy(root, owner).state, "absent");
    }
  } finally { await rm(fixture, { recursive: true, force: true }); }
});
