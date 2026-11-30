/** Mirrors lib/runs-identity.ts: bounded Run identity observation. */

import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { RUN_RECORD_READ_MAX_BYTES } from "../lib/limits.ts";
import { readRunIdentity } from "../lib/runs-identity.ts";
import { readOwnedRunStateDirectory, RUN_STATE_OWNERSHIP_FILE } from "../lib/runs-ownership.ts";
import { claimRunStateDirectory } from "./fixtures/run-directory.ts";

const identity = { run: "review", run_instance_id: "generation-a", ownerId: "owner-a" };
const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-actors-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = claimRunStateDirectory(join(root, "state"), identity.run);
  const metaPath = join(stateDir, "run.json");
  const meta = { ...identity, state_dir: stateDir, pid: 0 };
  writeJson(metaPath, meta);
  const read = (expected: unknown = identity) => readRunIdentity(stateDir, expected);
  return { root, stateDir, metaPath, meta, read };
}

function unavailable(reading: ReturnType<typeof readRunIdentity>, reason?: string) {
  assert.equal(reading.state, "unavailable");
  if (reason) assert.deepEqual(reading, { state: "unavailable", reason });
  assert.doesNotMatch(JSON.stringify(reading), /fixture_private_body|ownership_token|owner-a|pi-actors-identity-/);
}

test("Run metadata has its own exact UTF-8 byte ceiling", (t) => {
  const f = fixture(t);
  const sourceBudget = RUN_RECORD_READ_MAX_BYTES;
  assert.equal(sourceBudget, 1024 * 1024);
  const base = { ...f.meta, values: { prompt: "" } };
  const room = sourceBudget - Buffer.byteLength(JSON.stringify(base), "utf8");
  base.values.prompt = "🫧".repeat(Math.floor(room / 4)) + "x".repeat(room % 4);
  const encoded = JSON.stringify(base);
  assert.equal(Buffer.byteLength(encoded, "utf8"), sourceBudget);
  assert.ok(encoded.length < sourceBudget);
  writeFileSync(f.metaPath, encoded);
  const before = readFileSync(f.metaPath);
  const reading = f.read();
  assert.equal(reading.state, "available");
  assert.ok(Buffer.byteLength(JSON.stringify(reading), "utf8") <= 16 * 1024);
  assert.doesNotMatch(JSON.stringify(reading), /🫧|prompt/);
  assert.deepEqual(readFileSync(f.metaPath), before);
  writeFileSync(f.metaPath, encoded + " ");
  const open = fs.openSync;
  let metadataOpens = 0;
  fs.openSync = ((path, ...args) => {
    if (String(path) === f.metaPath) metadataOpens++;
    return Reflect.apply(open, fs, [path, ...args]);
  }) as typeof fs.openSync;
  syncBuiltinESMExports();
  try { unavailable(f.read(), "identity_unavailable"); }
  finally { fs.openSync = open; syncBuiltinESMExports(); }
  assert.equal(metadataOpens, 0, "Known over-budget metadata must be refused before opening/allocating it");
  assert.equal(readFileSync(f.metaPath, "utf8"), encoded + " ");
});

test("Identity requires exact owned run/generation/owner and published metadata, not preparation", (t) => {
  const f = fixture(t);
  for (const delta of [{ run: "foreign" }, { run_instance_id: "generation-b" }, { ownerId: "owner-b" }]) {
    unavailable(f.read({ ...identity, ...delta }), "identity_mismatch");
    writeJson(f.metaPath, { ...f.meta, ...delta });
    unavailable(f.read(), "identity_mismatch");
    writeJson(f.metaPath, f.meta);
  }
  const { ownerId: _owner, ...ownerless } = f.meta;
  writeJson(f.metaPath, ownerless);
  unavailable(f.read(), "identity_mismatch");
  const { ownerId: _requestOwner, ...expected } = identity;
  assert.equal(f.read(expected).state, "available");
  renameSync(f.metaPath, join(f.stateDir, "prepared-run.json"));
  unavailable(f.read(expected), "identity_unavailable");
  assert.equal(existsSync(f.metaPath), false);
});

test("Malformed identity and bounded ownership/metadata failures never create or repair state", (t) => {
  const f = fixture(t);
  for (const expected of [null, [], {}, { ...identity, run: "run:review" }, { ...identity, run_instance_id: "" },
    { ...identity, ownerId: undefined }, Object.create(identity)]) unavailable(f.read(expected), "identity_unavailable");
  for (const maxBytes of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => readOwnedRunStateDirectory(f.stateDir, { maxBytes }), /read budget/);
  }
  assert.throws(() => readOwnedRunStateDirectory(f.stateDir, { maxBytes: 4 }));
  assert.equal(readOwnedRunStateDirectory(f.stateDir).run, identity.run);
  const markerPath = join(f.stateDir, RUN_STATE_OWNERSHIP_FILE);
  const marker = readFileSync(markerPath);
  writeFileSync(markerPath, " ".repeat(16 * 1024 + 1));
  unavailable(f.read(), "identity_unavailable");
  writeFileSync(markerPath, marker);
  writeJson(f.metaPath, { ...f.meta, opaque: "x".repeat(RUN_RECORD_READ_MAX_BYTES) });
  unavailable(f.read(), "identity_unavailable");
  writeJson(f.metaPath, { ...f.meta, state_dir: f.root });
  unavailable(f.read(), "identity_mismatch");
  const absent = join(f.root, "missing");
  unavailable(readRunIdentity(absent, identity));
  assert.equal(existsSync(absent), false);
});

test("Symlinked state, metadata and marker files never become a readable identity", { skip: process.platform === "win32" }, (t) => {
  const f = fixture(t);
  for (const path of [f.metaPath, join(f.stateDir, RUN_STATE_OWNERSHIP_FILE)]) {
    const saved = path + ".saved";
    renameSync(path, saved);
    symlinkSync(saved, path);
    unavailable(f.read());
    rmSync(path);
    renameSync(saved, path);
  }
  const alias = join(f.root, "alias");
  symlinkSync(f.stateDir, alias);
  unavailable(readRunIdentity(alias, identity));
});
