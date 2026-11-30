/** Owned-layout metadata checks are kernel-local observations, never body exposure or Run/native authority. */
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { observeExecutionFileReference, observeExecutionRunnerStream, RUN_STREAM_SOURCE_MAX_BYTES } from "../lib/execution-files.ts";

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pi-actors-execution-files-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state"); fs.mkdirSync(state);
  const relative = "step-1.stdout.txt";
  const file = join(state, relative); fs.writeFileSync(file, "hello");
  return { root, state, relative, file, request: { kind: "capture", path: relative } };
}

test("Checked runner stream metadata is body-free, accepts oversized text sources and refuses aliases", t => {
  const f = fixture(t), file = join(f.state, "stdout.txt");
  const absent = observeExecutionRunnerStream(f.state, "stdout");
  if (absent.state !== "absent") assert.fail("Expected checked runner stream absence");
  assert.equal(absent.unchanged(), true);
  fs.writeFileSync(file, Buffer.from([0xff]));
  fs.truncateSync(file, RUN_STREAM_SOURCE_MAX_BYTES + 1);
  assert.equal(absent.unchanged(), false);
  const stat = fs.statSync(file, { bigint: true }), read = fs.readFileSync, readChunk = fs.readSync, scan = fs.readdirSync;
  const forbidden = () => assert.fail("Metadata observation attempted a body read or scan");
  fs.readFileSync = forbidden as typeof fs.readFileSync; fs.readSync = forbidden as typeof fs.readSync; fs.readdirSync = forbidden as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    const observation = observeExecutionRunnerStream(f.state, "stdout");
    if (observation.state !== "observed") assert.fail("Expected checked metadata");
    assert.deepEqual(observation.metadata, { bytes_total: Number(stat.size), modified_at: stat.mtime.toISOString() });
    assert.equal(observation.unchanged(), true);
    assert.deepEqual(Object.keys(observation.metadata).sort(), ["bytes_total", "modified_at"]);
    const alias = join(f.state, "runner-link");
    fs.linkSync(file, alias);
    assert.equal(observeExecutionRunnerStream(f.state, "stdout").state, "unavailable");
    assert.equal(observation.unchanged(), false);
  } finally { fs.readFileSync = read; fs.readSync = readChunk; fs.readdirSync = scan; syncBuiltinESMExports(); }
});

test("Checked runner stream metadata does not turn open or close faults into an absent or observed leaf", t => {
  const f = fixture(t), file = join(f.state, "stderr.txt");
  fs.writeFileSync(file, "selected");
  const open = fs.openSync, close = fs.closeSync;
  for (const phase of ["late ENOENT", "close EIO"] as const) {
    let attempts = 0, closed = 0, selected: number | undefined;
    fs.openSync = ((path, ...args) => {
      if (String(path) === file) {
        attempts++;
        if (phase === "late ENOENT") throw Object.assign(new Error("controlled open failure"), { code: "ENOENT" });
        return selected = Reflect.apply(open, fs, [path, ...args]);
      }
      return Reflect.apply(open, fs, [path, ...args]);
    }) as typeof fs.openSync;
    fs.closeSync = ((fd: number) => {
      close(fd);
      if (fd === selected) { closed++; throw Object.assign(new Error("controlled close failure"), { code: "EIO" }); }
    }) as typeof fs.closeSync;
    syncBuiltinESMExports();
    try { assert.deepEqual(observeExecutionRunnerStream(f.state, "stderr"), { state: "unavailable" }); }
    finally { fs.openSync = open; fs.closeSync = close; syncBuiltinESMExports(); }
    assert.equal(attempts, 1);
    assert.equal(closed, phase === "close EIO" ? 1 : 0);
  }
});

test("Selected runner text uses its original file frame and never reads an oversized or substituted descriptor", t => {
  const f = fixture(t), file = join(f.state, "stdout.txt"), held = `${file}.held`;
  fs.writeFileSync(file, "\uFEFFselected\r\n");
  const selected = observeExecutionRunnerStream(f.state, "stdout");
  if (selected.state !== "observed") assert.fail("Expected original metadata");
  const readText = selected.readText(() => true);
  if (readText.availability !== "available") assert.fail("Expected exact selected text");
  assert.equal(readText.text, "\uFEFFselected\r\n");
  const open = fs.openSync, read = fs.readSync;
  let opens = 0, reads = 0;
  fs.openSync = ((leaf, ...args) => {
    if (String(leaf) === file) { opens++; fs.renameSync(file, held); fs.writeFileSync(file, "\uFEFFselected\r\n"); }
    return Reflect.apply(open, fs, [leaf, ...args]);
  }) as typeof fs.openSync;
  fs.readSync = ((...args) => { reads++; return Reflect.apply(read, fs, args); }) as typeof fs.readSync;
  syncBuiltinESMExports();
  try {
    assert.deepEqual(selected.readText(() => false), { availability: "unavailable", reason: "reference_changed" });
    assert.equal(opens, 0);
    assert.deepEqual(selected.readText(() => true), { availability: "unavailable", reason: "reference_changed" });
    assert.deepEqual([opens, reads], [1, 0]);
  } finally { fs.openSync = open; fs.readSync = read; syncBuiltinESMExports(); }
  fs.writeFileSync(file, Buffer.from([0xff]));
  const malformed = observeExecutionRunnerStream(f.state, "stdout");
  if (malformed.state !== "observed") assert.fail("Invalid text must not alter metadata-only admission");
  assert.deepEqual(malformed.readText(() => true), { availability: "unavailable", reason: "reference_invalid_text" });
  fs.truncateSync(file, RUN_STREAM_SOURCE_MAX_BYTES + 1);
  const oversized = observeExecutionRunnerStream(f.state, "stdout");
  if (oversized.state !== "observed") assert.fail("Text budgets must not alter metadata-only admission");
  assert.deepEqual(oversized.readText(() => true), { availability: "unavailable", reason: "reference_too_large" });
});

test("Execution file observation reads no body or directory inventory and does not impose file-size quotas", t => {
  const f = fixture(t); fs.truncateSync(f.file, 512 * 1024 * 1024);
  const read = fs.readFileSync; const chunk = fs.readSync; const scan = fs.readdirSync;
  const forbidden = () => assert.fail("Metadata observation read a body/inventory");
  fs.readFileSync = forbidden as typeof fs.readFileSync; fs.readSync = forbidden as typeof fs.readSync; fs.readdirSync = forbidden as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    const observed = observeExecutionFileReference(f.state, f.request);
    assert.equal(observed.availability, "available");
    if (observed.availability !== "available") return;
    assert.equal(observed.bytes_total, 512 * 1024 * 1024);
    assert.equal(observed.path, f.relative);
    assert.equal(observed.local_path, join(fs.realpathSync(f.state), f.relative));
    assert.equal(observed.mutable, true); assert.equal(observed.unchanged(), true);
    assert.equal(Object.isFrozen(observed), true);
  } finally { fs.readFileSync = read; fs.readSync = chunk; fs.readdirSync = scan; syncBuiltinESMExports(); }
});

test("Execution reference grammar rejects escapes, aliases, inherited fields and namespace confusion before filesystem IO", t => {
  const f = fixture(t);
  const requests = [null, {}, { kind: "session", path: f.relative }, { kind: "capture", path: "sessions/a.jsonl" },
    { kind: "session", path: "/sessions/a.jsonl" }, { kind: "session", path: "C:\\sessions\\a.jsonl" },
    { kind: "session", path: "sessions/../a.jsonl" }, { kind: "session", path: "sessions//a.jsonl" },
    { kind: "session", path: "sessions/./a.jsonl" }, { kind: "session", path: "sessions/a.jsonl\n" },
    { kind: "capture", path: "step-0.stdout.txt" }, { kind: "capture", path: "step-1.retry-0.stdout.txt" },
    { kind: "capture", path: "step-1.private.jsonl" }, { kind: "capture", path: "captures/command-001/attempt-001/stdout.log" },
    Object.create({ kind: "session", path: "sessions/private.jsonl" })];
  const stat = fs.lstatSync; let calls = 0;
  fs.lstatSync = (() => { calls++; throw Error("Unexpected filesystem access"); }) as typeof fs.lstatSync; syncBuiltinESMExports();
  try { for (const request of requests) assert.deepEqual(observeExecutionFileReference(f.state, request), { availability: "unavailable", reason: "invalid_reference" }); }
  finally { fs.lstatSync = stat; syncBuiltinESMExports(); }
  assert.equal(calls, 0);
});

test("Session reference spelling supports legacy owned files and nested Unicode names without retargeting parents", t => {
  const f = fixture(t);
  for (const relative of ["sessions/legacy.jsonl", "sessions/command-1/сессия №1.jsonl"]) {
    const file = join(f.state, relative); fs.mkdirSync(join(file, ".."), { recursive: true }); fs.writeFileSync(file, "private");
    const value = observeExecutionFileReference(f.state, { kind: "session", path: relative });
    assert.equal(value.availability, "available");
    if (value.availability === "available") { assert.equal(value.path, relative); fs.appendFileSync(file, "more"); assert.equal(value.unchanged(), false); }
  }
});

test("Missing, nonregular, denied and unrepresentable-size references remain unavailable", t => {
  const f = fixture(t);
  assert.deepEqual(observeExecutionFileReference(f.state, { kind: "session", path: "sessions/absent.jsonl" }), { availability: "unavailable", reason: "reference_missing" });
  fs.rmSync(f.file); fs.mkdirSync(f.file); assert.equal(observeExecutionFileReference(f.state, f.request).availability, "unavailable"); fs.rmdirSync(f.file); fs.writeFileSync(f.file, "hello");
  const open = fs.openSync; fs.openSync = ((path, ...args) => { if (String(path) === f.file) throw Object.assign(new Error("denied"), { code: "EACCES" }); return Reflect.apply(open, fs, [path, ...args]); }) as typeof fs.openSync; syncBuiltinESMExports();
  try { assert.equal(observeExecutionFileReference(f.state, f.request).availability, "unavailable"); }
  finally { fs.openSync = open; syncBuiltinESMExports(); }
  const stat = fs.lstatSync; let opens = 0;
  fs.lstatSync = ((path, ...args) => { const value = Reflect.apply(stat, fs, [path, ...args]); if (String(path) === f.file) Object.defineProperty(value, "size", { value: BigInt(Number.MAX_SAFE_INTEGER) + 1n }); return value; }) as typeof fs.lstatSync;
  fs.openSync = ((...args) => { opens++; return Reflect.apply(open, fs, args); }) as typeof fs.openSync; syncBuiltinESMExports();
  try { assert.deepEqual(observeExecutionFileReference(f.state, f.request), { availability: "unavailable", reason: "reference_size_unrepresentable" }); }
  finally { fs.lstatSync = stat; fs.openSync = open; syncBuiltinESMExports(); }
  assert.equal(opens, 0);
});

test("Root, namespace, intermediate and leaf symlinks never admit a reference, including links back inside state", { skip: process.platform === "win32" }, t => {
  const f = fixture(t);
  const original = observeExecutionFileReference(f.state, f.request); assert.equal(original.availability, "available");
  const leaf = f.file + ".original"; fs.renameSync(f.file, leaf); fs.symlinkSync(leaf, f.file);
  assert.equal(observeExecutionFileReference(f.state, f.request).availability, "unavailable"); fs.rmSync(f.file); fs.renameSync(leaf, f.file);
  for (const directory of [f.state]) {
    const held = directory + ".original"; fs.renameSync(directory, held); fs.symlinkSync(held, directory, "dir");
    assert.equal(observeExecutionFileReference(f.state, f.request).availability, "unavailable");
    fs.rmSync(directory); fs.renameSync(held, directory);
  }
  assert.equal(observeExecutionFileReference(f.state, f.request).availability, "available");
});

test("Opened-file substitution is rejected and the retained descriptor is closed", t => {
  const f = fixture(t); const open = fs.openSync; const close = fs.closeSync; let captured: number | undefined; let closed = false;
  fs.openSync = ((path, ...args) => { const fd = Reflect.apply(open, fs, [path, ...args]); if (String(path) === f.file) { captured = fd; fs.renameSync(f.file, f.file + ".old"); fs.writeFileSync(f.file, "alien"); } return fd; }) as typeof fs.openSync;
  fs.closeSync = ((fd) => { if (fd === captured) closed = true; return close(fd); }) as typeof fs.closeSync; syncBuiltinESMExports();
  try { assert.equal(observeExecutionFileReference(f.state, f.request).availability, "unavailable"); }
  finally { fs.openSync = open; fs.closeSync = close; syncBuiltinESMExports(); }
  assert.equal(closed, true);
});

test("Close failure cannot advertise a successful observation and causes no implicit open retry", t => {
  const f = fixture(t); const open = fs.openSync; const close = fs.closeSync; let fd: number | undefined; let opens = 0;
  fs.openSync = ((path, ...args) => { const result = Reflect.apply(open, fs, [path, ...args]); if (String(path) === f.file) { fd = result; opens++; } return result; }) as typeof fs.openSync;
  fs.closeSync = ((candidate) => { const result = close(candidate); if (candidate === fd) throw Object.assign(new Error("close EIO"), { code: "EIO" }); return result; }) as typeof fs.closeSync; syncBuiltinESMExports();
  try { assert.equal(observeExecutionFileReference(resolve(f.state), f.request).availability, "unavailable"); }
  finally { fs.openSync = open; fs.closeSync = close; syncBuiltinESMExports(); }
  assert.equal(opens, 1);
});
