/**
 * Session-scoped Run naming regression tests
 * Covers recipe stems, ordinal allocation, explicit names and ledger durability
 */

import assert from "node:assert/strict";
import { renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { directRunSessionPaths } from "../lib/paths.ts";
import type { RunNameReservation } from "../lib/runs-naming.ts";
import {
  DIRECT_RUN_NAME_LEDGER_SCHEMA,
  assertLaunchRunNameSyntax,
  isDirectRunName,
  reserveDirectRunName,
  recipeStem,
} from "../lib/runs-naming.ts";

function reserved(value: RunNameReservation): Extract<RunNameReservation, { state: "reserved" }> {
  assert.equal(value.state, "reserved");
  if (value.state !== "reserved") throw new Error("Expected a reserved Run name.");
  return value;
}

async function withRoot(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-naming-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Launch name syntax and flat namespace admission stay distinct", () => {
  assert.doesNotThrow(() => assertLaunchRunNameSyntax(" review-0 "));
  assert.throws(() => assertLaunchRunNameSyntax("../escape"), /Run id may contain only/);
  for (const entry of [".names.json", ".delivery.json", ".future-support", ".", "..", "nul.json", "trailing."]) {
    assert.doesNotThrow(() => assertLaunchRunNameSyntax(entry));
    assert.equal(isDirectRunName(entry), false);
  }
  assert.equal(isDirectRunName("../escape"), false);
  for (const entry of ["review-0", "runs", "teardown", "runtime", "a".repeat(200)]) assert.equal(isDirectRunName(entry), true);
  assert.equal(isDirectRunName("a".repeat(201)), false);
});

function directLedger(owner_id: string, names: Record<string, unknown> = {}): string {
  return JSON.stringify({ schema: DIRECT_RUN_NAME_LEDGER_SCHEMA, owner_id, names });
}

const directReservation = { recipe: "swarm/review", reserved_at: "2026-11-23T00:00:00.000Z", ordinal: 0 };

test("The flat candidate ledger allocates across resumed calls and refuses portable aliases", async t => {
  const root = await withRoot(t);
  for (const owner of ["Session", "session"]) {
    const paths = directRunSessionPaths(root, owner)!;
    await mkdir(paths.directory);
    await writeFile(paths.ledgerPath, directLedger(owner, { "review-0": directReservation }));
    const result = reserved(reserveDirectRunName(root, owner, "swarm/review", { kind: "auto" }));
    assert.equal(result.state_dir, join(paths.directory, "review-1"));
    assert.equal(result.ordinal, 1);
    assert.equal(result.session, owner);
    assert.deepEqual(reserveDirectRunName(root, owner, "r", { kind: "explicit", name: "REVIEW-0" }), { state: "refused", reason: "run_name_taken" });
    assert.deepEqual(reserveDirectRunName(root, owner, "r", { kind: "reenter", name: "REVIEW-0" }), { state: "refused", reason: "run_name_taken" });
    const before = await readFile(paths.ledgerPath, "utf8");
    assert.equal(reserved(reserveDirectRunName(root, owner, "r", { kind: "reenter", name: "review-0" })).name, "review-0");
    assert.equal(await readFile(paths.ledgerPath, "utf8"), before);
    assert.deepEqual(JSON.parse(before).names["review-0"], directReservation);
    assert.deepEqual(await readdir(paths.directory), [".names.json"], "reservations do not create Run directories or delivery state");
  }
});

test("The flat candidate never initializes or adopts a missing, foreign or redirected ledger", async t => {
  const root = await withRoot(t);
  const owner = "session-a", paths = directRunSessionPaths(root, owner)!;
  const attempt = () => reserveDirectRunName(root, owner, "swarm/review", { kind: "auto" });
  await mkdir(paths.directory);
  assert.deepEqual(attempt(), { state: "refused", reason: "ledger_invalid" });
  assert.deepEqual(await readdir(paths.directory), []);
  for (const bytes of [directLedger("Session-a"), directLedger(owner, { "review-0": directReservation, "REVIEW-0": directReservation }),
    directLedger(owner, { ".delivery.json": directReservation }), JSON.stringify({ schema: "run-names-v1", names: {} }), Buffer.from([123, 255, 125])]) {
    await writeFile(paths.ledgerPath, bytes);
    assert.deepEqual(attempt(), { state: "refused", reason: "ledger_invalid" });
    assert.deepEqual(await readFile(paths.ledgerPath), Buffer.from(bytes));
  }
  await rm(paths.ledgerPath);
  const foreign = join(root, "foreign");
  await mkdir(foreign);
  await symlink(foreign, paths.ledgerPath, "junction");
  assert.deepEqual(attempt(), { state: "refused", reason: "ledger_invalid" });
  assert.deepEqual(await readdir(foreign), []);
});

test("The flat ledger admits its full entry bound without allocating or reissuing a name", async t => {
  const root = await withRoot(t);
  const owner = "session-a", paths = directRunSessionPaths(root, owner)!;
  await mkdir(paths.directory);
  const names = Object.fromEntries(Array.from({ length: 50_000 }, (_, index) => [`review-${index}`, directReservation]));
  const atLimit = directLedger(owner, names);
  await writeFile(paths.ledgerPath, atLimit);
  assert.deepEqual(reserveDirectRunName(root, owner, "r", { kind: "explicit", name: "new" }), { state: "refused", reason: "name_space_exhausted" });
  assert.equal(reserved(reserveDirectRunName(root, owner, "r", { kind: "reenter", name: "review-49999" })).name, "review-49999");
  assert.equal(await readFile(paths.ledgerPath, "utf8"), atLimit);
  const overLimit = directLedger(owner, { ...names, extra: directReservation });
  await writeFile(paths.ledgerPath, overLimit);
  assert.deepEqual(reserveDirectRunName(root, owner, "r", { kind: "reenter", name: "review-49999" }), { state: "refused", reason: "ledger_invalid" });
  assert.equal(await readFile(paths.ledgerPath, "utf8"), overLimit);
});

test("A revoked session cannot commit a direct reservation after the ledger was admitted", async t => {
  const root = await withRoot(t);
  const owner = "session-a", paths = directRunSessionPaths(root, owner)!;
  await mkdir(paths.directory);
  const before = directLedger(owner);
  await writeFile(paths.ledgerPath, before);
  let current = true, samples = 0;
  const attempt = () => reserveDirectRunName(root, owner, "sample/review", { kind: "auto" }, {
    sessionIsCurrent: () => current,
    now() { samples++; current = false; return new Date(0); },
  });
  assert.throws(attempt, /session changed before name publication/);
  assert.deepEqual(attempt(), { state: "refused", reason: "session_unavailable" });
  assert.equal(samples, 1);
  assert.equal(await readFile(paths.ledgerPath, "utf8"), before);
  assert.deepEqual(await readdir(paths.directory), [".names.json"]);
});

test("A same-owner ledger replacement during reservation is not overwritten", async t => {
  const root = await withRoot(t);
  const owner = "session-a", paths = directRunSessionPaths(root, owner)!;
  await mkdir(paths.directory);
  const before = directLedger(owner);
  const replacement = directLedger(owner, { "review-0": directReservation });
  const held = join(paths.directory, ".held");
  await writeFile(paths.ledgerPath, before);
  assert.throws(() => reserveDirectRunName(root, owner, "swarm/review", { kind: "auto" }, { now() {
    renameSync(paths.ledgerPath, held);
    writeFileSync(paths.ledgerPath, replacement);
    return new Date();
  } }), /changed before publication/);
  assert.equal(await readFile(paths.ledgerPath, "utf8"), replacement);
  assert.equal(await readFile(held, "utf8"), before);
  assert.equal(reserved(reserveDirectRunName(root, owner, "swarm/review", { kind: "auto" })).name, "review-1");
});

test("Recipe stems come from the Recipe identity, not from a caller path", () => {
  assert.equal(recipeStem("package-review"), "package-review");
  assert.equal(recipeStem("swarm/package-review"), "package-review");
  assert.equal(recipeStem("/home/user/.pi/agent/recipes/review.json"), "review");
  assert.equal(recipeStem("skills/actors/recipes/run-summary.md"), "run-summary");
  assert.equal(recipeStem("music-player/playback"), "playback");
  assert.equal(recipeStem(undefined), "run");
  assert.equal(recipeStem("../../etc"), "etc");
  assert.equal(recipeStem("@@@"), "run");
});

test("Device aliases and trailing dots are never Run names", async t => {
  const root = await withRoot(t), paths = directRunSessionPaths(root, "session-a")!;
  await mkdir(paths.directory);
  await writeFile(paths.ledgerPath, directLedger("session-a", {}));
  for (const name of ["con", "NUL.txt", "com1", "lpt9", "aux.log", "trailing."]) {
    for (const kind of ["explicit", "reenter"] as const) {
      assert.deepEqual(reserveDirectRunName(root, "session-a", "swarm/review", { kind, name }), { state: "refused", reason: "name_invalid" });
    }
  }
  assert.equal(reserved(reserveDirectRunName(root, "session-a", "swarm/review", { kind: "explicit", name: "teardown" })).name, "teardown");
});
