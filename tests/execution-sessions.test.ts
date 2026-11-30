import "./test-environment.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as ExecutionSessions from "../lib/execution-sessions.ts";
import * as SessionEvidence from "../lib/session-evidence.ts";
import { SESSION_EVIDENCE_MAX_BYTES } from "../lib/limits.ts";

test("Recorded execution agents retain independent selected sources and reject a replacement manifest", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-recorded-execution-agents-")));
  const candidate = { run: "selected", run_instance_id: "flat" };
  const locations = ["sessions/command-001/first.jsonl", "sessions/command-001/second.jsonl"];
  const file = join(root, "steps.json");
  const selected = () => ExecutionSessions.observeRecordedExecutionAgents(root, candidate, () => true,
    () => ({ metadataUnredacted: () => true, unchanged: () => true }));
  try {
    const manifest = { ...candidate, version: 1, commands: [{ id: "command-001", session_files: locations }] };
    for (const [index, source] of locations.entries()) {
      await mkdir(join(root, source, ".."), { recursive: true });
      await writeFile(join(root, source), [
        { type: "session", version: 3, id: `native-${index}` },
        { type: "message", id: "a", parentId: null, timestamp: new Date(index).toISOString(), message: { role: "assistant", content: "private body" } },
      ].map(row => JSON.stringify(row)).join("\n"));
    }
    await writeFile(file, JSON.stringify({ ...manifest, run_instance_id: "foreign" }));
    const open = fs.openSync, files: string[] = [];
    const probe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => { files.push(String(leaf)); return Reflect.apply(open, fs, [leaf, ...args]); });
    syncBuiltinESMExports();
    try { assert.deepEqual(selected()(), { state: "unavailable" }); assert.deepEqual(files, [file]); }
    finally { probe.mock.restore(); syncBuiltinESMExports(); }
    const manifestText = JSON.stringify(manifest);
    await writeFile(file, manifestText);
    const first = join(root, locations[0]), read = fs.readSync;
    let opens = 0, replaced = false, selectedFd: number | undefined, bodyReads = 0;
    const swap = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      const fd = Reflect.apply(open, fs, [leaf, ...args]);
      if (String(leaf) === first && ++opens === 2) {
        selectedFd = fd;
        fs.renameSync(file, `${file}.held`);
        fs.writeFileSync(file, manifestText);
        replaced = true;
      }
      return fd;
    });
    const readProbe = t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => {
      if (fd === selectedFd) bodyReads++;
      return Reflect.apply(read, fs, [fd, ...args]);
    });
    syncBuiltinESMExports();
    try { assert.deepEqual(selected()(), { state: "unavailable" }); assert.equal(replaced, true); assert.equal(bodyReads, 0); }
    finally { readProbe.mock.restore(); swap.mock.restore(); syncBuiltinESMExports(); }
    const peek = selected(), both = peek();
    if (both.state !== "observed") assert.fail("Expected independently admitted sessions");
    assert.deepEqual([both.recordedFiles, both.observedFiles, both.assistantTurns], [2, 2, 2]);
    const indexed = both[ExecutionSessions.EXECUTION_CHRONOLOGY];
    assert.equal(indexed?.state, "available");
    assert.deepEqual(indexed?.entries.map(row => [row.ordinal, row.sessionOrdinal, row.sessionFile]), [[1, 1, locations[0]], [2, 1, locations[1]]]);
    assert.ok(Object.isFrozen(indexed?.entries));
    assert.doesNotMatch(JSON.stringify(both), /private body|content|recorded_execution_metadata|readTurn/);
    const exactBytes = await readFile(first);
    let detailFd: number | undefined, detailReads = 0, detailCloses = 0, swappedDetail = false;
    const close = fs.closeSync;
    const detailOpen = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      if (String(leaf) === first && !swappedDetail) {
        swappedDetail = true;
        fs.renameSync(first, `${first}.held`);
        fs.writeFileSync(first, exactBytes);
        return detailFd = Reflect.apply(open, fs, [leaf, ...args]);
      }
      return Reflect.apply(open, fs, [leaf, ...args]);
    });
    const detailRead = t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => {
      if (fd === detailFd) detailReads++;
      return Reflect.apply(read, fs, [fd, ...args]);
    });
    const detailClose = t.mock.method(fs, "closeSync", (fd: number) => { if (fd === detailFd) detailCloses++; return close(fd); });
    syncBuiltinESMExports();
    try {
      const policy = { metadataUnredacted: () => true, redactText: (value: string) => value, redactData: (value: unknown) => value };
      assert.equal(both.readTurn({ ...both.turns[0] }, policy), undefined);
      assert.equal(detailFd, undefined);
      assert.deepEqual(both.readTurn(both.turns[0], policy), { state: "unavailable", reason: "reference_changed" });
      assert.equal(swappedDetail, true);
      assert.ok(detailFd !== undefined);
      assert.deepEqual([detailReads, detailCloses], [0, 1]);
    } finally { detailClose.mock.restore(); detailRead.mock.restore(); detailOpen.mock.restore(); syncBuiltinESMExports(); }
    const remaining = peek();
    if (remaining.state !== "observed") assert.fail("A lost file must not invalidate its sibling");
    assert.deepEqual([remaining.recordedFiles, remaining.observedFiles, remaining.assistantTurns], [2, 1, 1]);
    assert.deepEqual(remaining.turns.map(turn => turn.sessionFile), [locations[1]]);
    assert.deepEqual(remaining[ExecutionSessions.EXECUTION_CHRONOLOGY], { state: "unavailable", basis: "recorded_execution_metadata",
      reason: "source_changed", entries: [] });
    await writeFile(file, JSON.stringify({ ...manifest, commands: [] }));
    assert.deepEqual(peek(), { state: "unavailable" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Recorded execution agent input cap charges failed UTF-8 reads and bounds the selected file suffix", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-recorded-agent-budget-")));
  const identity = { run: "selected", run_instance_id: "flat" }, id = "command-001";
  const locations = Array.from({ length: 65 }, (_, n) => `sessions/${id}/${n}.jsonl`);
  const selected = () => ExecutionSessions.observeRecordedExecutionAgents(root, identity, () => true,
    () => ({ metadataUnredacted: () => true, unchanged: () => true }))();
  try {
    await mkdir(join(root, "sessions", id), { recursive: true });
    await writeFile(join(root, locations[0]), "oldest out of scope");
    await writeFile(join(root, locations[1]), Buffer.alloc(SESSION_EVIDENCE_MAX_BYTES, 0xff));
    const last = join(root, locations.at(-1)!), oversized = join(root, locations[2]);
    await writeFile(last, '{"type":"session","version":3,"id":"a"}');
    await writeFile(oversized, last);
    fs.truncateSync(oversized, SESSION_EVIDENCE_MAX_BYTES + 1);
    const manifest = (files: string[]) => writeFile(join(root, "steps.json"),
      JSON.stringify({ ...identity, version: 1, commands: [{ id, session_files: files }] }));
    await manifest([locations[2], locations.at(-1)!]);
    const observedPaths: string[] = [], opened = new Map<number, string>(), reads: string[] = [];
    const open = fs.openSync, read = fs.readSync, close = fs.closeSync;
    const openProbe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      const fd = Reflect.apply(open, fs, [leaf, ...args]); observedPaths.push(String(leaf)); opened.set(fd, String(leaf)); return fd;
    });
    const readProbe = t.mock.method(fs, "readSync", (fd: number, ...args: unknown[]) => { reads.push(opened.get(fd)!); return Reflect.apply(read, fs, [fd, ...args]); });
    const closeProbe = t.mock.method(fs, "closeSync", (fd: number) => { opened.delete(fd); return close(fd); });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(selected(), { state: "observed", recordedFiles: 2, observedFiles: 1, assistantTurns: 0, turns: [] });
      assert.ok(observedPaths.includes(oversized), "The selected descriptor is sized before text admission");
      assert.ok(!reads.includes(oversized), "An oversized source must not reach JSONL parsing");
      assert.ok(reads.includes(last), "Sizing an oversized source must not consume the sibling's read budget");
      assert.equal(opened.size, 0);
      observedPaths.length = reads.length = 0;
      await manifest(locations);
      assert.deepEqual(selected(), { state: "observed", recordedFiles: 65, observedFiles: 0, assistantTurns: 0, turns: [] });
      assert.ok(!observedPaths.includes(join(root, locations[0])));
      assert.ok(observedPaths.includes(last), "metadata-only sizing is not a body read");
      assert.ok(reads.includes(join(root, locations[1])));
      assert.ok(!reads.includes(last), "malformed source already consumed the aggregate allowance");
      assert.equal(opened.size, 0);
    } finally { closeProbe.mock.restore(); readProbe.mock.restore(); openProbe.mock.restore(); syncBuiltinESMExports(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Recorded execution pre-tail keys keep a separate aggregate metadata budget", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-recorded-agent-metadata-cap-")));
  const expected = { run: "selected", run_instance_id: "flat" };
  const commandId = "command-001", sessionFiles = ["first", "second"].map(name => `sessions/${commandId}/${name}.jsonl`);
  const timestamp = "2026-02-01T00:00:00.000Z", sessionId = "界".repeat(160), count = 4400;
  const src = [{ type: "session", version: 3, id: sessionId }, ...Array.from({ length: count }, (_, index) => ({
    type: "message", id: `turn-${index}`, parentId: index ? `turn-${index - 1}` : null, timestamp, message: { role: "assistant" },
  }))].map(row => JSON.stringify(row)).join("\n");
  try {
    assert.ok(Buffer.byteLength(src) * sessionFiles.length < SESSION_EVIDENCE_MAX_BYTES);
    const perFile = SessionEvidence.projectRecordedAgentMetadata(src, () => true)?.[SessionEvidence.SESSION_EVIDENCE_CHRONOLOGY];
    if (perFile?.state !== "available") assert.fail("Both local frames must fit before testing the aggregate budget");
    assert.equal(perFile.entries.length, count);
    const joinedByteLowerBound = sessionFiles.reduce((sum, sessionFile, fileIndex) => sum + perFile.entries.reduce((bytes, item) =>
      bytes + Buffer.byteLength(JSON.stringify({ ...item, commandId, sessionFile, sessionOrdinal: item.ordinal, ordinal: fileIndex * count + item.ordinal })), 0), 0);
    assert.ok(joinedByteLowerBound > SESSION_EVIDENCE_MAX_BYTES);
    await mkdir(join(root, "sessions", commandId), { recursive: true });
    for (const file of sessionFiles) await writeFile(join(root, file), src);
    await writeFile(join(root, "steps.json"), JSON.stringify({ ...expected, version: 1, commands: [{ id: commandId, session_files: sessionFiles }] }));
    const selected = ExecutionSessions.observeRecordedExecutionAgents(root, expected, () => true,
      () => ({ metadataUnredacted: () => true, unchanged: () => true }))();
    if (selected.state !== "observed") assert.fail("An index budget is not a source/visible-row budget");
    assert.deepEqual([selected.observedFiles, selected.assistantTurns, selected.turns.length], [2, 2 * count, 200]);
    assert.deepEqual(selected[ExecutionSessions.EXECUTION_CHRONOLOGY], {
      state: "unavailable", basis: "recorded_execution_metadata", reason: "metadata_too_large", entries: [],
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Recorded execution chronology joins pre-tail keys without discovering unselected files", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-execution-chronology-")));
  const expected = { run: "selected", run_instance_id: "flat" };
  const files = ["sessions/command-001/session.jsonl", "sessions/command-002/session.jsonl"];
  const commands = files.map((file, index) => ({ id: `command-00${index + 1}`, session_files: [file] }));
  const source = (count: number, sessionId = "session") => [JSON.stringify({ type: "session", version: 3, id: sessionId }),
    ...Array.from({ length: count }, (_, index) => JSON.stringify({ type: "message", id: `entry-${index}`,
      parentId: index ? `entry-${index - 1}` : null, timestamp: new Date(index).toISOString(),
      message: { role: "assistant", content: "BODY_CANARY" } }))].join("\n") + "\n";
  try {
    for (const [index, file] of files.entries()) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), source(index ? 1 : 101));
    }
    const unselected = join(root, "sessions", "command-001", "unselected.jsonl");
    await writeFile(unselected, source(3));
    const manifest = join(root, "steps.json");
    const set = async (next: unknown[]) => writeFile(manifest, JSON.stringify({ ...expected, version: 1, commands: next }));
    await set(commands);
    const before = await readFile(join(root, files[0]));
    const select = (metadataUnredacted: (selected: object) => boolean = () => true) =>
      ExecutionSessions.observeRecordedExecutionAgents(root, expected, () => true,
        () => ({ metadataUnredacted, unchanged: () => true }))();
    const open = fs.openSync, opens: string[] = [];
    const openProbe = t.mock.method(fs, "openSync", (leaf: fs.PathLike, ...args: unknown[]) => {
      opens.push(String(leaf)); return Reflect.apply(open, fs, [leaf, ...args]);
    });
    const discover = t.mock.method(fs, "readdirSync", () => { throw new Error("Manifest reader must not discover files"); });
    syncBuiltinESMExports();
    try {
      const observation = select();
      if (observation.state !== "observed") assert.fail("Expected admitted manifest");
      const frame = observation[ExecutionSessions.EXECUTION_CHRONOLOGY];
      assert.equal(frame?.state, "available");
      assert.equal(frame?.basis, "recorded_execution_metadata");
      assert.equal(frame?.entries.length, 102);
      assert.deepEqual([observation.recordedFiles, observation.assistantTurns, observation.turns.length], [2, 102, 101]);
      const last = observation.turns[100];
      assert.deepEqual([last.ordinal, last.sessionOrdinal, last.commandId], [102, 1, "command-002"]);
      assert.deepEqual(frame?.entries[101], last);
      assert.doesNotMatch(JSON.stringify(frame), /BODY_CANARY|assistantText|toolCalls|recipeContext/);
      assert.doesNotMatch(JSON.stringify(observation), /recorded_execution_metadata|BODY_CANARY/);
      assert.ok(Object.isFrozen(frame) && Object.isFrozen(frame.entries) && Object.isFrozen(frame.entries[0]));
      assert.ok(!opens.includes(unselected));
      opens.length = 0;
      const privateNamespace = select(item => !JSON.stringify(item).includes("command-002"));
      if (privateNamespace.state !== "observed") assert.fail("Withholding a file must not invalidate a sibling");
      assert.equal(privateNamespace.observedFiles, 1);
      assert.ok(!opens.includes(join(root, files[1])));
      assert.deepEqual(privateNamespace[ExecutionSessions.EXECUTION_CHRONOLOGY],
        { state: "unavailable", basis: "recorded_execution_metadata", reason: "source_unavailable", entries: [] });
      await unlink(join(root, files[1]));
      const missing = select();
      if (missing.state !== "observed") assert.fail("Missing a file must not invalidate a sibling");
      assert.equal(missing.turns.length, 100);
      assert.equal(missing[ExecutionSessions.EXECUTION_CHRONOLOGY]?.state, "unavailable");
      for (const command of [{ session_files: [files[0]] }, { ...commands[0], session_files: [files[0], 42] }]) {
        await set([command]);
        opens.length = 0;
        assert.deepEqual(select(), { state: "unavailable" });
        assert.deepEqual(opens, [manifest], "A malformed manifest must refuse before opening a session");
      }
      assert.equal(discover.mock.callCount(), 0);
    } finally { discover.mock.restore(); openProbe.mock.restore(); syncBuiltinESMExports(); }
    assert.ok((await readFile(join(root, files[0]))).equals(before));
  } finally { await rm(root, { force: true, recursive: true }); }
});
