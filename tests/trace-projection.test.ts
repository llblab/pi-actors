import "./test-environment.mjs";

import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as TraceProjection from "../lib/trace-projection.ts";

import { projectRunControl } from "../lib/control-projection.ts";
import { TRACE_JOURNAL_MAX_BYTES } from "../lib/limits.ts";
import { observeRecordedExecutionAgents } from "../lib/execution-sessions.ts";
import { projectRunTraceJournal, TRACE_ITEM_SEQUENCE } from "../lib/trace-projection.ts";
import { readObservedTrace } from "./fixtures/trace-tail.ts";


test("Selected Control Trace does not backfill outside the parsed suffix or claim an aggregate rank", () => {
  const row = (id: string, parsedIndex: number) => ({ parsedIndex,
    value: projectRunControl({ id, action: "pause", run_instance_id: "flat", status: "queued", queued_at: "2026-02-01T00:00:00.000Z" }) });
  const result = TraceProjection.projectSelectedRunTrace({ control: { parsedCount: 101, rows: [row("omitted", 0), row("retained", 100)] } });
  assert.deepEqual(result.map(item => [item.id, item[TRACE_ITEM_SEQUENCE], item[TraceProjection.TRACE_ITEM_CHRONOLOGY]]), [["control:retained", 100, undefined]]);
});

test("Selected Trace ranks Control before its body suffix and refuses an unproven terminal tail", () => {
  const at = "2026-02-01T00:00:00.000Z";
  const selected = (count: number, includeFailure = false) => TraceProjection.projectSelectedRunTrace({
    chronology: { state: "covered", metadataUnredacted: () => true },
    control: { parsedCount: count, rows: Array.from({ length: count }, (_, parsedIndex) => {
      const status = includeFailure && parsedIndex === count - 1 ? "failed" : "handled";
      return { parsedIndex, value: projectRunControl({ id: `${status}-${parsedIndex}`, action: "pause", run_instance_id: "flat", status,
        queued_at: at, ...(status === "failed" ? { failed_at: at } : { handled_at: at }) }) };
    }) } });
  const admitted = selected(101);
  assert.equal(admitted.length, 100);
  assert.equal(admitted[0].id, "control:handled-100");
  assert.deepEqual(admitted[0][TraceProjection.TRACE_ITEM_CHRONOLOGY], { state: "available", basis: "recorded_observations", ordinal: 101, total: 101 });
  assert.deepEqual(admitted.at(-1)?.[TraceProjection.TRACE_ITEM_CHRONOLOGY], { state: "available", basis: "recorded_observations", ordinal: 2, total: 101 });
  const retained = selected(128, true);
  assert.equal(retained.length, 100);
  assert.equal(retained[0].id, "control:failed-127");
  assert.deepEqual(retained[0][TraceProjection.TRACE_ITEM_CHRONOLOGY], { state: "unavailable", basis: "recorded_observations", reason: "control_history_unproven" });
});

test("Selected Trace refuses a cyclic mixed-source tie without changing the existing display comparator", () => {
  const at = "2026-02-01T00:00:00.000Z";
  const journal = { events: [{ event: { id: "run", ts: at, kind: "run.note" }, ordinal: 1 },
    { event: { id: "runtime", ts: at, kind: "runtime.note" }, ordinal: 2 }], diagnostics: [], omittedEvents: 0, omittedPrefixBytes: 0, fileBytes: 100, readBytes: 100 };
  const inputs = { journal, control: { parsedCount: 1, rows: [{ parsedIndex: 0,
    value: projectRunControl({ id: "accepted", status: "queued", action: "pause", run_instance_id: "flat", queued_at: at }) }] } };
  const legacyOrder = TraceProjection.projectSelectedRunTrace(inputs).map(row => row.id);
  const joined = TraceProjection.projectSelectedRunTrace({ ...inputs, chronology: { state: "covered", metadataUnredacted: () => true } });
  assert.deepEqual(joined.map(row => row.id), legacyOrder);
  for (const row of joined) assert.deepEqual(row[TraceProjection.TRACE_ITEM_CHRONOLOGY],
    { state: "unavailable", basis: "recorded_observations", reason: "metadata_ambiguous" });
});

test("Selected runner preview applies whole-text privacy before line and character suffixes", () => {
  const trailing = Array.from({ length: 39 }, (_, index) => `line ${index}\r\n`).join("");
  const projected = TraceProjection.projectRunnerTracePreview(`prefix\r\nprivate-head\r\nprivate-tail\r\n${trailing}`, { api_key: "private-head\r\nprivate-tail" });
  assert.deepEqual(projected, { state: "available", privacy_basis: "observed_run_metadata", capture_completeness: "not_asserted",
    tail: `[REDACTED]\r\n${trailing}`, omitted_chars: 8 });
  const suffix = "x".repeat(3999);
  for (const [prefix, omitted] of [["😀", 1], ["a\r\n", 3]] as const) {
    const preview = TraceProjection.projectRunnerTracePreview(prefix + suffix, {});
    assert.equal(preview?.tail, suffix);
    assert.equal(preview?.omitted_chars, omitted);
  }
  assert.equal(TraceProjection.projectRunnerTracePreview("\uFEFFfirst\r\n token=local-token\r\n ", {})?.tail,
    "\uFEFFfirst\r\n token=[REDACTED]\r\n ");
  assert.equal(TraceProjection.projectRunnerTracePreview("\uD800", {}), undefined);
});

test("Canonical Trace projection redacts summaries without changing source IDs/order", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-trace-summary-privacy-"));
  try {
    await writeFile(join(root, "trace.jsonl"), [
      { id: "first", ts: "2026-01-01T00:00:00.000Z", kind: "runtime.note", summary: "token=HIDDEN_SUMMARY" },
      { id: "second", ts: "2026-01-01T00:00:00.000Z", kind: "runtime.note", summary: "Bearer HIDDEN_BEARER", data: { password: "HIDDEN_DATA" } },
    ].map(value => JSON.stringify(value)).join("\n") + "\n");
    const projected = projectRunTraceJournal(readObservedTrace(root), { source: "runtime" });
    assert.deepEqual(projected.map(item => item.id), ["second", "first"]);
    assert.doesNotMatch(JSON.stringify(projected), /HIDDEN_SUMMARY|HIDDEN_BEARER|HIDDEN_DATA/);
    assert.match(JSON.stringify(projected), /REDACTED/);
  } finally { await rm(root, { force: true, recursive: true }); }
});

test("Canonical Trace snapshot projection reads no other sources and shares captured Recipe origin privacy", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-trace-selective-"));
  try {
    await writeFile(join(root, "trace.jsonl"), JSON.stringify({ id: "one", ts: "2026-01-01T00:00:00.000Z",
      kind: "command.start", summary: "Run /private/trace/tools/helper.mjs", data: { command: "/private/trace/tools/helper.mjs", api_key: "HIDDEN_KEY" } }) + "\n");
    const read = readObservedTrace(root);
    const originals = { openSync: fs.openSync, readFileSync: fs.readFileSync, readdirSync: fs.readdirSync };
    const forbidden = () => assert.fail("Data-only canonical Trace projection attempted filesystem access");
    fs.openSync = forbidden as typeof fs.openSync;
    fs.readFileSync = forbidden as typeof fs.readFileSync;
    fs.readdirSync = forbidden as typeof fs.readdirSync;
    syncBuiltinESMExports();
    try {
      const items = projectRunTraceJournal(read, { limit: 40, recipe: { values: { skill_dir: "/private/trace" } } });
      assert.equal(items[0].id, "one");
      assert.equal(items[0][TRACE_ITEM_SEQUENCE], 0);
      assert.doesNotMatch(JSON.stringify(items), /\/private\/trace|HIDDEN_KEY/);
      assert.match(JSON.stringify(items), /PRIVATE_RECIPE_ORIGIN/);
    } finally { Object.assign(fs, originals); syncBuiltinESMExports(); }
  } finally { await rm(root, { force: true, recursive: true }); }
});

const at = (milliseconds: number) => new Date(milliseconds).toISOString();
const covered = { state: "covered", metadataUnredacted: () => true } as const;
const rank = (item: TraceProjection.TraceItem) => item[TraceProjection.TRACE_ITEM_CHRONOLOGY]!;
const canonical = (events: { id: string; ts: string; kind: string }[]) => ({
  events: events.map((event, index) => ({ event, ordinal: index + 1 })),
  diagnostics: [], omittedEvents: 0, omittedPrefixBytes: 0, fileBytes: 0, readBytes: 0,
});
const control = (id: string, ts: string, parsedIndex = 0) => ({
  parsedIndex, value: projectRunControl({ id, action: "pause", run_instance_id: "generation-a",
    status: "queued", queued_at: ts, input: { token: "NEVER_METADATA" } }),
});

test("Selected Trace keeps source ranks across display limits and late observations", () => {
  const events = Array.from({ length: 101 }, (_, index) => ({
    id: `chronology-${index}`, ts: at(index), kind: index % 2 ? "run.note" : "runtime.note",
  }));
  const select = (streamTime: number) => TraceProjection.projectSelectedRunTrace({
    journal: canonical(events), chronology: covered, control: { parsedCount: 1, rows: [control("c0", at(500))] },
    streams: { stdout: { bytes_total: 3, modified_at: at(streamTime) } },
  });
  const first = select(700);
  assert.equal(first.length, 100);
  assert.deepEqual(first.slice(0, 3).map(row => [row.id, rank(row)]), [
    ["process:stdout", { state: "available", basis: "recorded_observations", ordinal: 103, total: 103 }],
    ["control:c0", { state: "available", basis: "recorded_observations", ordinal: 102, total: 103 }],
    ["chronology-100", { state: "available", basis: "recorded_observations", ordinal: 101, total: 103 }],
  ]);
  assert.equal(first[0][TRACE_ITEM_SEQUENCE], 0);
  assert.ok(Object.isFrozen(rank(first[0])));
  assert.equal(Object.getOwnPropertyDescriptor(first[0], TraceProjection.TRACE_ITEM_CHRONOLOGY)?.enumerable, false);
  assert.doesNotMatch(JSON.stringify(first), /recorded_observations|NEVER_METADATA/);
  events.push({ id: "late-older", ts: at(-1), kind: "runtime.note" });
  assert.equal(rank(select(700)[0]).state, "available");
  assert.deepEqual(rank(select(700)[0]), { state: "available", basis: "recorded_observations", ordinal: 104, total: 104 });
  const moved = select(50).find(row => row.id === "process:stdout")!;
  assert.ok(moved);
  assert.equal(moved[TRACE_ITEM_SEQUENCE], first[0][TRACE_ITEM_SEQUENCE]);
  assert.notEqual(moved.ts, first[0].ts);
  const movedRank = rank(moved);
  assert.ok(movedRank.state === "available" && movedRank.ordinal < 104 && movedRank.total === 104);
  events.push({ id: "control:c0", ts: at(1), kind: "runtime.note" });
  assert.deepEqual(rank(select(700)[0]), { state: "unavailable", basis: "recorded_observations", reason: "metadata_ambiguous" });
  events.pop();
  events.push({ id: "token=HIDDEN", ts: at(1), kind: "runtime.note" });
  assert.deepEqual(rank(select(700)[0]), { state: "unavailable", basis: "recorded_observations", reason: "metadata_private" });
});

test("Selected Trace marks metadata overflow without shrinking the visible journal tail", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-trace-metadata-budget-"));
  try {
    for (const count of [1050, 1060]) {
      const records = Array.from({ length: count }, (_, index) => ({ id: "🌍".repeat(970) + index, ts: at(index), kind: "runtime.note" }));
      const source = records.map(record => JSON.stringify(record)).join("\n") + "\n";
      assert.ok(Buffer.byteLength(source) < TRACE_JOURNAL_MAX_BYTES);
      await writeFile(join(root, "trace.jsonl"), source);
      const journal = readObservedTrace(root);
      assert.equal(journal.events.length, count, "Metadata overflow is independent of source loss");
      const rows = TraceProjection.projectSelectedRunTrace({ journal, chronology: covered });
      assert.equal(rows.length, 100, "A metadata index is not a body or work quota");
      assert.deepEqual(rank(rows[0]), count === 1050
        ? { state: "available", basis: "recorded_observations", ordinal: count, total: count }
        : { state: "unavailable", basis: "recorded_observations", reason: "metadata_too_large" });
    }
  } finally { await rm(root, { force: true, recursive: true }); }
});

test("Selected Trace uses physical source order for equal timestamps", () => {
  const ts = at(10);
  const journal = canonical([{ id: "z-trace-first", ts, kind: "run.start" }, { id: "a-trace-second", ts, kind: "run.progress" }]);
  const rows = TraceProjection.projectSelectedRunTrace({ journal, chronology: covered,
    control: { parsedCount: 2, rows: [control("z-control-first", ts), control("a-control-second", ts, 1)] } });
  assert.deepEqual(rows.map(row => row.id), ["a-trace-second", "z-trace-first", "control:a-control-second", "control:z-control-first"]);
  assert.deepEqual(rows.map(rank).map(frame => frame.state === "available" ? frame.ordinal : -1), [4, 3, 2, 1]);
});

test("Trace projection retains stable sequences beyond the visible tail", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-trace-sequence-"));
  try {
    await writeFile(
      join(root, "trace.jsonl"),
      Array.from({ length: 101 }, (_, sequence) => JSON.stringify({
        id: `trace-${sequence}`,
        ts: new Date(sequence).toISOString(),
        kind: "runtime.note",
      })).join("\n") + "\n",
    );
    const items = projectRunTraceJournal(readObservedTrace(root), { source: "runtime" });
    assert.equal(items.length, 100);
    assert.equal(items[0]?.id, "trace-100");
    assert.equal(items[0]?.[TRACE_ITEM_SEQUENCE], 100);
    assert.equal(items[1]?.[TRACE_ITEM_SEQUENCE], 99);
    assert.equal(Object.hasOwn(items[0] ?? {}, "sequence"), false);
    assert.equal(readObservedTrace(root).events.length, 101);
    const largerDisplay = projectRunTraceJournal(readObservedTrace(root), { limit: 200, source: "runtime" });
    assert.equal(largerDisplay.length, 100, "Source collection is capped before the overall display bound");
    const oldLatest = items[0]!.id;
    fs.appendFileSync(join(root, "trace.jsonl"), JSON.stringify({ id: "trace-101", ts: new Date(101).toISOString(), kind: "runtime.note" }) + "\n");
    const advanced = projectRunTraceJournal(readObservedTrace(root), { limit: 200, source: "runtime" });
    assert.equal(readObservedTrace(root).events.length, 102);
    assert.equal(advanced.length, 100);
    assert.equal(advanced[0].id, "trace-101");
    assert.equal(advanced[0][TRACE_ITEM_SEQUENCE], 101);
    assert.equal(advanced[1].id, oldLatest);
    assert.equal(advanced[1][TRACE_ITEM_SEQUENCE], 100);
    // This intentionally remains 100: reversing a bounded array cannot mint the lifetime ordinal 102.
    assert.equal(advanced.length, largerDisplay.length);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test("Agent Trace identity follows retained entries across sibling growth and manifest reorder", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-agent-identity-")));
  const files = ["sessions/command-001/session.jsonl", "sessions/command-002/session.jsonl"];
  const commands = files.map((file, index) => ({ id: `command-00${index + 1}`, session_files: [file] }));
  const record = (id: string, parentId: string | null, text: string, timestamp: string) => ({
    type: "message", id, parentId, timestamp, message: { role: "assistant", content: text } });
  const nativeId = "native-entry", scope = { run: "selected", run_instance_id: "generation" };
  const observe = () => {
    const source = observeRecordedExecutionAgents(root, scope, () => true, () => ({ metadataUnredacted: () => true, unchanged: () => true }))();
    assert.equal(source.state, "observed");
    return TraceProjection.projectSelectedRunTrace({ agents: { turns: source.turns } });
  };
  const alpha = "2026-01-01T00:00:10.000Z", betaAt = "2026-01-01T00:00:20.000Z", alphaNext = "2026-01-01T00:00:30.000Z";
  try {
    for (const [index, file] of files.entries()) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), [ { type: "session", version: 3, id: "session" },
        record(nativeId, null, index ? "Beta original" : "Alpha original", `2026-01-01T00:00:${index ? "20" : "10"}.000Z`)
      ].map(value => JSON.stringify(value)).join("\n") + "\n");
    }
    const manifest = join(root, "steps.json");
    await writeFile(manifest, JSON.stringify({ version: 1, ...scope, commands }));
    const first = observe();
    const beta = first.find(item => item.ts === betaAt)!;
    assert.notEqual(beta.id, first.find(item => item.ts === alpha)!.id);
    fs.appendFileSync(join(root, files[0]), JSON.stringify(record("alpha-next", nativeId, "Alpha next", "2026-01-01T00:00:30.000Z")) + "\n");
    const grown = observe();
    assert.deepEqual(grown.map(item => item.ts), [alphaNext, betaAt, alpha]);
    assert.equal(grown.find(item => item.ts === betaAt)!.id, beta.id);
    assert.match(beta.id, /^agent:entry:[a-f0-9]{64}$/);
    assert.notEqual(grown.find(item => item.ts === betaAt)![TRACE_ITEM_SEQUENCE], beta[TRACE_ITEM_SEQUENCE]);
    await writeFile(manifest, JSON.stringify({ version: 1, ...scope, commands: [...commands].reverse() }));
    const reordered = observe();
    assert.deepEqual(reordered.map(item => item.id), grown.map(item => item.id));
    assert.doesNotMatch(JSON.stringify(reordered), /session.turn.identity/);
    assert.equal(reordered.every(item => Object.getOwnPropertySymbols(item.detail as object).length === 0), true);
    const bytes = fs.readFileSync(join(root, files[1]));
    fs.appendFileSync(join(root, files[1]), JSON.stringify(record("other-branch", null, "Other branch", "2026-01-01T00:00:40.000Z")) + "\n");
    assert.equal(observe().some(item => item.id === beta.id), false);
    fs.appendFileSync(join(root, files[1]), JSON.stringify(record("return-leaf", nativeId, "Return branch", "2026-01-01T00:00:50.000Z")) + "\n");
    assert.equal(observe().find(item => item.ts === betaAt)!.id, beta.id);
    assert.ok(fs.readFileSync(join(root, files[1])).subarray(0, bytes.length).equals(bytes));
    const replaced = fs.readFileSync(join(root, files[1]), "utf8").replace('"id":"session"', '"id":"replacement-session"');
    await writeFile(join(root, files[1]), replaced);
    assert.notEqual(observe().find(item => item.ts === betaAt)!.id, beta.id);
  } finally { await rm(root, { force: true, recursive: true }); }
});

test("Trace projection exposes compaction and legacy history loss without new fields", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-trace-history-"));
  try {
    const marker = {
      id: "marker-1",
      ts: "2026-01-01T00:00:01.000Z",
      kind: "runtime.trace_compacted",
      level: "warning",
      data: {
        version: 1,
        compactions_total: 1,
        dropped_valid_events_total: 2,
        dropped_malformed_lines_total: 0,
        dropped_bytes_total: 80,
        dropped_event_count_exact: true,
        retained_events: 3,
        retained_bytes: 360,
        history_complete: false,
      },
    };
    const retainedAfterMarker = {
      id: "event-4",
      ts: "2026-01-01T00:00:02.000Z",
      kind: "runtime.note",
    };
    await writeFile(
      join(root, "trace.jsonl"),
      `${JSON.stringify({ id: "event-2", ts: "2026-01-01T00:00:00.000Z", kind: "runtime.note" })}\n${JSON.stringify(marker)}\n${JSON.stringify(retainedAfterMarker)}\n`,
    );
    const compacted = projectRunTraceJournal(readObservedTrace(root));
    const projectedMarker = compacted.find(({ kind }) => kind === marker.kind)!;
    assert.equal(projectedMarker.level, "warning");
    assert.deepEqual((projectedMarker.detail as Record<string, unknown>).data, marker.data);
    assert.deepEqual(Object.keys(projectedMarker).sort(), [
      "detail", "id", "kind", "level", "source", "summary", "ts",
    ]);
    assert.equal(
      compacted.some(({ kind }) => kind === "runtime.trace_history_incomplete"),
      false,
    );
    assert.equal(
      compacted.find(({ id }) => id === retainedAfterMarker.id)?.[TRACE_ITEM_SEQUENCE],
      4,
    );
    const secondMarker = {
      ...marker,
      id: "marker-2",
      ts: "2026-01-01T00:00:03.000Z",
      data: {
        ...marker.data,
        compactions_total: 2,
        dropped_valid_events_total: 3,
        retained_events: 2,
      },
    };
    await writeFile(
      join(root, "trace.jsonl"),
      `${JSON.stringify(retainedAfterMarker)}\n${JSON.stringify(secondMarker)}\n`,
    );
    assert.equal(
      projectRunTraceJournal(readObservedTrace(root))
        .find(({ id }) => id === retainedAfterMarker.id)?.[TRACE_ITEM_SEQUENCE],
      4,
    );
    const prefix = Buffer.alloc(TRACE_JOURNAL_MAX_BYTES + 17, 0x61);
    const suffix = `${JSON.stringify({
      id: "legacy-event",
      ts: "2026-01-02T00:00:00.000Z",
      kind: "runtime.note",
    })}\n`;
    await writeFile(
      join(root, "trace.jsonl"),
      Buffer.concat([prefix, Buffer.from(`\n${suffix}`)]),
    );
    const legacy = projectRunTraceJournal(readObservedTrace(root));
    const incomplete = legacy.filter(
      ({ kind }) => kind === "runtime.trace_history_incomplete",
    );
    assert.equal(incomplete.length, 1);
    assert.equal(incomplete[0]?.level, "warning");
    assert.ok(
      Number((incomplete[0]?.detail as Record<string, unknown>).omitted_prefix_bytes) >
        TRACE_JOURNAL_MAX_BYTES,
    );
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
