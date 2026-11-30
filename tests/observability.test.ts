/**
 * Async run observability regression tests
 * Covers compact ambient summaries and terminal transition detection
 */

import "./test-environment.mjs";

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs, { type FSWatcher } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseDocument } from "yaml";

import { renderYamlMetadata } from "../lib/tools-response.ts";

/** Expected bare block-YAML notice text: no leading LF, no trailing LF. */
function noticeDocument(value: Record<string, unknown>): string {
  const rendered = renderYamlMetadata(value, Limits.RUN_DELIVERY_MODEL_MAX_BYTES);
  assert.equal(rendered.state, "available");
  return (rendered as { text: string }).text.replace(/\n$/u, "");
}

function attentionView(text: string): { metadata: any; body?: string } {
  const end = text.startsWith("---\n") ? text.indexOf("\n---\n", 4) : -1;
  assert.ok(!text.startsWith("---\n") || end >= 0);
  const doc = parseDocument(end < 0 ? text : text.slice(4, end), { uniqueKeys: true });
  assert.deepEqual(doc.errors, []);
  const metadata = doc.toJS();
  assert.ok(metadata && !Array.isArray(metadata) && typeof metadata === "object");
  return { metadata, ...(end < 0 ? {} : { body: text.slice(end + 5) }) };
}

import {
  collectRunCompletionBatchMembers,
  createDirectRunAttentionState,
  createRunStateWatcher,
  createRunTerminalReconciliationLoop,
  createRunUiObservationState,
  detectRunTransitions,
  deliverRunAttentionNotifications,
  observeDirectRunAttention,
  pruneRunUiObservationState,
  readDirectRunDeliverySnapshot,
  formatRunAttentionMessage,
  formatRunSteerMessage,
  hasRunCompletionBatchMembers,
  isRunSteerAttentionEvent,
  type RunAttentionEvent,
} from "../lib/observability.ts";
import { readProcessIdentity } from "../lib/runs-process.ts";
import { claimRunStateDirectory } from "./fixtures/run-directory.ts";
import { directRunSessionPaths } from "../lib/paths.ts";
import { getRunStatus, teardownDirectSessionRuns } from "../lib/async-runs.ts";
import * as Limits from "../lib/limits.ts";
import { appendRunTraceEvent } from "../lib/runs-trace.ts";
import { RUN_OUTCOME_PROTOCOL } from "../lib/runs-outcomes.ts";
import { getRunSteerDeliveryId } from "../lib/run-delivery.ts";

test("Status, flat completion and teardown never open pre-Trace sidecars", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-interruption-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "owner", { directory } = directRunSessionPaths(root, owner)!;
  const legacyFiles = new Map<string, string>();
  for (const [run, phase] of [["a-events-only", undefined], ["b-trace-kill", "run.kill"], ["c-trace-cancel", "run.cancel"]] as const) {
    const stateDir = claimRunStateDirectory(join(directory, run), run);
    await writeFile(join(stateDir, "run.json"), JSON.stringify({ run, state_dir: stateDir, ownerId: owner, delivery_owner_id: owner,
      run_instance_id: run, pid: 0, createdAt: "2001-01-01T00:00:00.000Z" }));
    const oldEvent = phase === "run.kill" ? "run.cancel" : "run.kill";
    for (const [name, content] of [["events.jsonl", JSON.stringify({ event: oldEvent })], ["outbox.jsonl", JSON.stringify({ kind: "checkpoint.note", attention: "notify", summary: "old body" })]]) {
      const file = join(stateDir, name), bytes = `${content}\n`;
      await writeFile(file, bytes); legacyFiles.set(file, bytes);
    }
    if (phase) appendRunTraceEvent(stateDir, { kind: phase });
  }
  const opened: string[] = [];
  const read = fs.readFileSync;
  const selected = t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (legacyFiles.has(String(path))) opened.push(String(path));
    return Reflect.apply(read, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  try {
    const result = readDirectRunDeliverySnapshot(createRunUiObservationState(), root, owner, () => true);
    assert.ok(result);
    assert.deepEqual(opened, [], "Flat selection must not open old sidecars");
    assert.deepEqual(result.snapshot.transitions.map(({ run, to }) => [run, to]).sort(), [
      ["a-events-only", "exited"], ["b-trace-kill", "killed"], ["c-trace-cancel", "cancelled"],
    ]);
    const shutdown = teardownDirectSessionRuns(root, owner, () => true);
    assert.equal(shutdown.attempted, 0); assert.equal(shutdown.discoveryFailed, 0);
    assert.deepEqual(opened, [], "Flat shutdown must not open old sidecars either");
    for (const [run, status] of [["a-events-only", "exited"], ["b-trace-kill", "killed"], ["c-trace-cancel", "cancelled"]] as const) {
      assert.equal(getRunStatus(join(directory, run)).status, status);
    }
    assert.deepEqual(opened, [], "Scalar status uses the same interruption source without fallback");
    for (const [path, bytes] of legacyFiles) assert.equal(await readFile(path, "utf8"), bytes);
  } finally { selected.mock.restore(); syncBuiltinESMExports(); }
});

test("Flat done and failed completion candidates require a natural result for the selected generation", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-natural-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = "owner", { directory } = directRunSessionPaths(root, owner)!;
  const completedAt = "2001-01-01T00:00:00.000Z";
  const generation = "generation", natural = { code: 0, completedAt, run_instance_id: generation, terminal_acceptance: "natural" };
  const files = new Map<string, string>();
  for (const [run, result, protocol] of [
    ["unbound", { code: 0, error: "must not be delivered" }, RUN_OUTCOME_PROTOCOL],
    ["coercible", { ...natural, code: "7" }, RUN_OUTCOME_PROTOCOL],
    ["no-protocol", natural, undefined],
    ["success", natural, RUN_OUTCOME_PROTOCOL],
    ["retired", natural, RUN_OUTCOME_PROTOCOL],
    ["failure", { ...natural, code: 7 }, RUN_OUTCOME_PROTOCOL],
    ["unaccepted", { ...natural, terminal_acceptance: "other" }, RUN_OUTCOME_PROTOCOL],
  ] as const) {
    const stateDir = claimRunStateDirectory(join(directory, run), run);
    const path = join(stateDir, "result.json"), bytes = JSON.stringify(result);
    await writeFile(join(stateDir, "run.json"), JSON.stringify({ run, state_dir: stateDir, ownerId: owner, delivery_owner_id: owner,
      run_instance_id: generation, pid: 0, createdAt: completedAt, outcome_protocol: protocol,
      ...(run === "retired" ? { retire_when: "children_terminal" } : {}) }));
    await writeFile(path, bytes); files.set(path, bytes);
  }
  const reads: string[] = [], read = fs.readFileSync;
  const selected = t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (files.has(String(path))) reads.push(String(path));
    return Reflect.apply(read, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  try {
    const selected = readDirectRunDeliverySnapshot(createRunUiObservationState(), root, owner, () => true);
    assert.ok(selected);
    assert.deepEqual(selected.snapshot.transitions.map(({ run, to }) => [run, to]).sort(), [["failure", "failed"], ["success", "done"]]);
    assert.ok(selected.snapshot.summary.runs.every(row => row.run !== "retired"), "Retained retirement metadata does not enter ordinary completion");
    assert.deepEqual(reads.sort(), [...files.keys()].sort(), "Outcome and status use the same result read");
    assert.equal(getRunStatus(join(directory, "unbound")).status, "done", "Legacy status can still display unbound results");
    for (const [path, bytes] of files) assert.equal(await readFile(path, "utf8"), bytes);
  } finally { selected.mock.restore(); syncBuiltinESMExports(); }
});

const flatOwner = "session-a";
/** Admitted flat slot over fixture data; no producer, runner birth or native settlement is claimed. */
async function writeRun(
  root: string,
  run: string,
  status: "running" | "done" | "failed" | "cancelled" | "killed",
  owner = flatOwner,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const dir = claimRunStateDirectory(join(directRunSessionPaths(root, owner)!.directory, run), run);
  const completedAt = "2026-01-01T00:00:08.000Z";
  await writeFile(join(dir, "run.json"), JSON.stringify({
    createdAt: "2026-01-01T00:00:00.000Z", cwd: process.cwd(), run, run_instance_id: `generation-${run}`,
    ownerId: owner, delivery_owner_id: owner, state_dir: dir, outcome_protocol: RUN_OUTCOME_PROTOCOL,
    pid: status === "running" ? process.pid : 999999999,
    ...(status === "running" ? { process_identity: readProcessIdentity(process.pid) } : {}), ...extra,
  }));
  await writeFile(join(dir, "steps.json"), JSON.stringify({ status, completed: status === "running" ? 0 : 1, failures: [], updated_at: completedAt }));
  if (status === "done" || status === "failed") await writeFile(join(dir, "result.json"), JSON.stringify({
    code: status === "done" ? 0 : 1, completedAt, terminal_acceptance: "natural", run_instance_id: `generation-${run}`,
  }));
  if (status === "cancelled" || status === "killed") {
    appendRunTraceEvent(dir, { kind: status === "killed" ? "run.kill" : "run.cancel" });
  }
  return dir;
}

function flatSnapshot(root: string, owner = flatOwner) {
  const selected = readDirectRunDeliverySnapshot(createRunUiObservationState(), root, owner, () => true);
  assert.ok(selected);
  return selected.snapshot;
}

/** Primed flat attention over one session; each call returns only what the observer offers now. */
async function flatAttention(root: string, owner = flatOwner) {
  await mkdir(directRunSessionPaths(root, owner)!.directory, { recursive: true });
  const state = createDirectRunAttentionState();
  observeDirectRunAttention(state, root, owner, () => true);
  const observe = (kind: "ordinary" | "steer") => {
    const events: RunAttentionEvent[] = [];
    observeDirectRunAttention(state, root, owner, () => true, { [kind]: (event: RunAttentionEvent) => { events.push(event); } });
    return events;
  };
  return { state, ordinary: () => observe("ordinary"), steers: () => observe("steer") };
}

test("AX steer capture preserves opaque checkpoint values and whole reference coverage under its existing byte cap", () => {
  const event = Object.freeze({ attention: "steer" as const, id: "ax-checkpoint", kind: "checkpoint.blocked", level: "warning" as const,
    run: "run:unit", runInstanceId: "generation-a", stateDir: "/owned", summary: "## Approval\r\n\r\n- next: authored value", body: "## Context\r\n- tool: source content · kept", ts: "2026-01-01T00:00:00.000Z" });
  const before = JSON.stringify(event), text = formatRunSteerMessage(event);
  assert.equal(attentionView(text).metadata.run, "unit"); assert.equal(attentionView(text).metadata.checkpoint, event.summary);
  assert.equal(attentionView(text).body, event.body);
  assert.equal(JSON.stringify(event), before);
  assert.deepEqual(Object.keys(attentionView(text).metadata), ["run", "checkpoint"]); assert.ok(text.includes(" · kept"));
  assert.equal(formatRunSteerMessage.length, 1);
  const unusual = ["/owned/parent/../target", "/owned/dir/with `tick`\nname", "relative path.log"];
  const literal = formatRunSteerMessage({ ...event, body: undefined, data: { run_files: unusual } });
  assert.deepEqual(attentionView(literal).metadata.run_files.paths, unusual);
  const many = Array.from({ length: 11 }, (_, index) => "/owned/file-" + index + ".log");
  const capped = formatRunSteerMessage({ ...event, body: undefined, data: { run_files: [...many, many[0], ""] } });
  assert.deepEqual(attentionView(capped).metadata.run_files, { shown: 8, omitted: 3, total: 11, paths: many.slice(0, 8) }); assert.ok(!capped.includes(JSON.stringify(many[8])));
  const malformed = formatRunSteerMessage({ ...event, body: undefined, data: { run_files: ["/owned/\ud800", "/owned/safe", ...many] } });
  assert.deepEqual(attentionView(malformed).metadata.run_files, { shown: 7, omitted: 6, total: 13, paths: ["/owned/safe", ...many.slice(0, 6)] }); assert.doesNotMatch(malformed, /\ud800|\ufffd/);
  const longPaths = (prefix: string) => Array.from({ length: 8 }, (_, index) => "/" + prefix + index + "/" + "β".repeat(1800));
  const artifacts = longPaths("artifact"), files = longPaths("file");
  const bounded = formatRunSteerMessage({ ...event, body: undefined, data: { artifacts: Object.fromEntries(artifacts.map((path, index) => [String(index), path])), run_files: files } });
  assert.ok(Buffer.byteLength(bounded) <= Limits.RUN_DELIVERY_STEER_MAX_BYTES); assert.ok(bounded.indexOf("artifacts:") < bounded.indexOf("run_files:"));
  for (const [key, paths] of [["artifacts", artifacts], ["run_files", files]] as const) {
    const section = attentionView(bounded).metadata[key];
    const shown = section.shown; assert.equal(shown + section.omitted, 8); assert.equal(section.total, 8);
    assert.deepEqual(section.paths ?? [], paths.slice(0, shown)); for (const path of paths.slice(shown)) assert.ok(!bounded.includes(JSON.stringify(path)));
  }
  const base = { ...event, run: "unit", summary: "x", body: undefined };
  const remaining = Limits.RUN_DELIVERY_STEER_MAX_BYTES - Buffer.byteLength(formatRunSteerMessage(base)) + 1;
  const summary = "🌍".repeat(Math.floor(remaining / 4)) + "x".repeat(remaining % 4);
  assert.equal(Buffer.byteLength(formatRunSteerMessage({ ...base, summary })), Limits.RUN_DELIVERY_STEER_MAX_BYTES);
  assert.throws(() => formatRunSteerMessage({ ...base, summary: summary + "x" }), /checkpoint text exceeds/);
  assert.throws(() => formatRunSteerMessage({ ...base, summary, data: { run_files: ["/owned/a"] } }), /reference coverage exceed/);
  assert.throws(() => formatRunSteerMessage({ ...base, summary: "lost\ud800" }), /Unicode\/byte delivery limits/);
});

test("Attention YAML preserves scalar/body boundaries, selection faults and urgent pre-reference refusal", () => {
  const base = { attention: "steer" as const, id: "selection", kind: "checkpoint", level: "info" as const,
    run: "run:null", stateDir: "/owned", summary: '\uFEFF?\r\n---\nnext: authored', ts: "2026-01-01T00:00:00.000Z" };
  for (const body of ['\uFEFF---\r\nnext:\n  tool: inspect\n```yaml\r\n', '  leading\r\n\r\n---\n  tail  ']) {
    const text = formatRunSteerMessage({ ...base, body });
    assert.deepEqual(attentionView(text), { metadata: { run: "null", checkpoint: base.summary }, body });
    assert.ok(text.endsWith("\n---\n" + body));
  }
  const special = "\u007f\u0080\u0085\u009f\u2028\u2029\ufffe\uffff";
  const summary = "\uFEFF" + String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)) + special + " \r\n\t\n";
  const paths = ["off", "012345", "1:30", "2026-11-20", "<<", "~", "?", "/owned/" + special + "\r\n"];
  const bodyText = "  \uFEFF\r\n---\nnext: authored" + special + "\r\n";
  for (const format of [formatRunAttentionMessage, formatRunSteerMessage]) {
    const text = format({ ...base, run: "run:On", summary, body: bodyText,
      data: { artifacts: { off: paths[0], no: paths[1] }, run_files: [...paths, "ninth"] } });
    const end = text.indexOf("\n---\n", 4);
    assert.equal(text.slice(0, 4), "---\n"); assert.ok(end > 4);
    const header = text.slice(4, end);
    assert.equal(text.slice(end + 5), bodyText);
    assert.doesNotMatch(header, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\ufffe\uffff]/u);
    for (const options of [{ version: "1.2", schema: "core" }, { version: "1.1", schema: "yaml-1.1" },
      { version: "1.2", schema: "core", customTags: ["timestamp"] }, { version: "1.2", schema: "core", merge: true }] satisfies NonNullable<Parameters<typeof parseDocument>[1]>[]) {
      const strict = { ...options, uniqueKeys: true };
      const doc = parseDocument(header, strict);
      assert.deepEqual(doc.errors, []); assert.deepEqual(doc.warnings, []);
      assert.deepEqual(doc.toJS({ maxAliasCount: 0 }), { run: "On", checkpoint: summary,
        artifacts: { shown: 2, omitted: 0, total: 2, paths: paths.slice(0, 2) },
        run_files: { shown: 8, omitted: 1, total: 9, paths } });
      const duplicate = parseDocument(header.replace("run_files:\n", "run_files:\n  total: 0\n"), strict);
      assert.ok(duplicate.errors.some(error => error.code === "DUPLICATE_KEY"));
    }
  }
  let reads = 0;
  const data = Object.defineProperty({}, "run_files", { get() { reads++; throw Error("reference read"); } });
  for (const summary of ["bad\ud800", '"'.repeat(17000)]) {
    assert.throws(() => formatRunSteerMessage({ ...base, summary, data }), /checkpoint text exceeds/);
    assert.equal(reads, 0);
  }
  // A nearly full body-bearing header must still reserve both later omission groups.
  const body = "x".repeat(500), files = ["/" + "z".repeat(16000)];
  const event = { ...base, summary: "y".repeat(15200), body, data: { artifacts: { one: files[0] }, run_files: files } };
  const text = formatRunSteerMessage(event), view = attentionView(text);
  assert.ok(Buffer.byteLength(text) <= 16384); assert.equal(view.body, body);
  for (const key of ["artifacts", "run_files"]) assert.deepEqual(view.metadata[key], { shown: 0, omitted: 1, total: 1 });
});

test("New steer formatting preserves full references, slot counts and essential byte boundaries", () => {
  const event = { attention: "steer" as const, id: "checkpoint", kind: "checkpoint.blocked", level: "warning" as const,
    run: "unit", runInstanceId: "generation-a", stateDir: "/owned", summary: "Approval required", ts: "2026-01-01T00:00:00.000Z" };
  const ordinary = { ...event, data: { run_files: ["/owned/a.log", "/owned/b.log"] } };
  assert.equal(formatRunSteerMessage(ordinary), formatRunAttentionMessage(ordinary));
  const many = Array.from({ length: 11 }, (_, index) => "/owned/file-" + index + ".log");
  const capped = formatRunSteerMessage({ ...event, data: { run_files: [...many, many[0], ""] } });
  assert.deepEqual(attentionView(capped).metadata.run_files, { shown: 8, omitted: 3, total: 11, paths: many.slice(0, 8) });
  assert.ok(capped.includes(JSON.stringify(many[7])));
  assert.equal(capped.includes("file-8.log"), false);
  const unusual = ["/owned/parent/../target", "/owned/dir/with `tick`\nname", "relative path.log"];
  const literal = formatRunSteerMessage({ ...event, data: { run_files: unusual } });
  assert.deepEqual(attentionView(literal).metadata.run_files.paths, unusual);
  const malformed = formatRunSteerMessage({ ...event, data: { run_files: ["/owned/\ud800", "/owned/safe"] } });
  assert.deepEqual(attentionView(malformed).metadata.run_files, { shown: 1, omitted: 1, total: 2, paths: ["/owned/safe"] });
  assert.equal(Buffer.from(malformed).toString("utf8"), malformed);
  assert.doesNotMatch(malformed, /\ufffd|\ud800/);
  const remaining = 16 * 1024 - Buffer.byteLength(formatRunSteerMessage({ ...event, summary: "" })) - "\\u0085".length;
  const summary = "\u0085" + "🌍".repeat(Math.floor(remaining / 4)) + "x".repeat(remaining % 4);
  const exact = formatRunSteerMessage({ ...event, summary });
  assert.equal(Buffer.byteLength(exact), 16 * 1024);
  assert.equal(attentionView(exact).metadata.checkpoint, summary);
  assert.throws(() => formatRunSteerMessage({ ...event, summary: summary + "x" }), /checkpoint text exceeds/);
  assert.throws(() => formatRunSteerMessage({ ...event, summary, data: { run_files: ["/owned/a"] } }), /reference coverage exceed/);
  assert.throws(() => formatRunSteerMessage({ ...event, summary: "lost\ud800" }), /Unicode\/byte delivery limits/);
});

test("AX ordinary attention preserves opaque content and slot coverage without adding a steer budget or changing sink semantics", () => {
  const event = { attention: "notify" as "notify" | "followup", id: "ordinary", kind: "checkpoint.notice", level: "warning" as const,
    run: "run:unit", stateDir: "/owned", summary: "## Notice\r\n\r\n- next: authored value", ts: "2026-01-01T00:00:00.000Z",
    body: "## Context\r\n- tool: authored content · kept\r\n\r\n  - Nested\rLast\nLine" };
  const before = JSON.stringify(event), text = formatRunAttentionMessage(Object.freeze(event));
  assert.equal(attentionView(text).metadata.run, "unit"); assert.equal(attentionView(text).metadata.checkpoint, event.summary);
  assert.equal(attentionView(text).body, event.body);
  assert.equal(JSON.stringify(event), before);
  assert.deepEqual(Object.keys(attentionView(text).metadata), ["run", "checkpoint"]);
  assert.equal(text, formatRunSteerMessage({ ...event, attention: "steer" }));
  assert.equal(formatRunAttentionMessage.length, 1);
  const simple = { ...event, run: "unit", summary: "Notice", body: undefined };
  assert.equal(formatRunAttentionMessage(simple), 'run: "unit"\ncheckpoint: "Notice"');
  assert.deepEqual(attentionView(formatRunAttentionMessage(simple)), { metadata: { run: "unit", checkpoint: "Notice" } });
  const unusual = ["/owned/parent/../target", "/owned/with `tick`\nname", "relative path.log", "/owned/\ud800", ...Array.from({ length: 9 }, (_, index) => "/owned/file-" + index)];
  const grouped = formatRunAttentionMessage({ ...simple, data: { artifacts: Object.fromEntries(unusual.map((path, index) => [String(index), path])), run_files: [...unusual, unusual[0], "", 123] } });
  assert.ok(grouped.indexOf("artifacts:") < grouped.indexOf("run_files:"));
  for (const key of ["artifacts", "run_files"]) {
    const section = attentionView(grouped).metadata[key];
    assert.deepEqual(section, { shown: 7, omitted: 6, total: 13, paths: unusual.slice(0, 8).filter(path => Buffer.from(path).toString("utf8") === path) });
  }
  assert.doesNotMatch(grouped, /\ud800|\ufffd/);
  const allBad = formatRunAttentionMessage({ ...simple, data: { run_files: ["\ud800", "", "\ud800"] } });
  assert.deepEqual(attentionView(allBad).metadata.run_files, { shown: 0, omitted: 1, total: 1 }); assert.doesNotMatch(allBad, /paths:/);
  assert.equal(formatRunAttentionMessage({ ...simple, data: { artifacts: {}, run_files: ["", 42] } }), formatRunAttentionMessage(simple));
  const longPath = "/owned/" + "directory/".repeat(7000) + "report.json";
  const unbounded = formatRunAttentionMessage({ ...simple, data: { run_files: [longPath] } });
  assert.ok(Buffer.byteLength(unbounded) > 49152); assert.ok(unbounded.includes(JSON.stringify(longPath)));
  assert.equal(formatRunAttentionMessage({ ...simple, kind: "command.done", data: { run_files: [longPath] } }), formatRunAttentionMessage(simple));
  const events = [{ ...simple, id: "notify" }, { ...simple, id: "followup", attention: "followup" as const }, { ...simple, id: "command", kind: "command.done", attention: "followup" as const }];
  const notices: Array<{ text: string; level: string }> = [], followups: Array<{ content: string; customType: string; display: boolean; details: unknown }> = [], order: string[] = [];
  deliverRunAttentionNotifications(events, {
    notify: (value, level) => { notices.push({ text: value, level }); order.push("notify"); },
    sendFollowUp: message => { followups.push(message); order.push("followup"); },
  }, () => { order.push("current"); return true; });
  assert.deepEqual(order, ["current", "notify", "current", "notify", "current", "followup"]);
  assert.deepEqual(notices.map(item => item.level), ["warning", "warning"]);
  assert.deepEqual(notices.map(item => item.text), events.slice(0, 2).map(item => formatRunAttentionMessage(item)));
  assert.equal(followups.length, 1); assert.equal(followups[0].customType, "pi-actors-run-trace"); assert.equal(followups[0].display, false);
  assert.equal(followups[0].content, notices[1].text); assert.equal(followups[0].details, events[1]);
  const committed = followups[0].content; events[1].summary = "Changed after delivery"; assert.equal(followups[0].content, committed);
  const fault = { original: "sink fault" }; let sent = 0;
  assert.throws(() => deliverRunAttentionNotifications(events.slice(0, 1), { notify: () => { throw fault; }, sendFollowUp: () => { sent++; } }), error => error === fault); assert.equal(sent, 0);
  let notified = 0;
  assert.throws(() => deliverRunAttentionNotifications(events.slice(1, 2), { notify: () => { notified++; }, sendFollowUp: () => { throw fault; } }), error => error === fault); assert.equal(notified, 1);
});

test("Canonical notify and followup share exact reference coverage without changing sink routing", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-attention-paths-"));
  try {
    const attention = await flatAttention(root);
    const stateDir = await writeRun(root, "attention", "running");
    const ordinary = Array.from({ length: 11 }, (_, index) => "/owned/file-" + index + ".log");
    const unusual = ["/owned/parent/../target", "/owned/dir/with `tick`\nname", "relative path.log", "/owned/\ud800", ...ordinary];
    const ids = [
      appendRunTraceEvent(stateDir, { attention: "notify", kind: "checkpoint.notice", summary: "Notice", level: "warning",
        data: { run_files: [...ordinary, ordinary[0], ""] } }).id,
      appendRunTraceEvent(stateDir, { attention: "followup", kind: "checkpoint.question", summary: "Question", level: "info",
        data: { artifacts: Object.fromEntries([...unusual, unusual[0], ""].map((path, index) => [String(index), path])) } }).id,
    ];
    const events = attention.ordinary();
    assert.deepEqual(events.map(event => event.id), ids);
    const notifications: Array<{ text: string; level: string }> = [];
    const followups: Array<{ content: string; customType: string; display: boolean; details: unknown }> = [];
    deliverRunAttentionNotifications(events, { notify: (text, level) => notifications.push({ text, level }), sendFollowUp: message => followups.push(message) });
    assert.deepEqual(notifications.map(item => item.level), ["warning", "info"]);
    assert.deepEqual(attentionView(notifications[0].text).metadata.run_files, { shown: 8, omitted: 3, total: 11, paths: ordinary.slice(0, 8) });
    assert.ok(notifications[0].text.includes(JSON.stringify(ordinary[7])));
    assert.equal(notifications[0].text.includes("file-8.log"), false);
    const literalPaths = attentionView(notifications[1].text).metadata.artifacts.paths;
    assert.deepEqual(literalPaths, unusual.slice(0, 8).filter(path => Buffer.from(path).toString("utf8") === path));
    assert.deepEqual({ ...attentionView(notifications[1].text).metadata.artifacts, paths: undefined }, { shown: 7, omitted: 8, total: 15, paths: undefined });
    assert.equal(Buffer.from(notifications[1].text).toString("utf8"), notifications[1].text);
    assert.doesNotMatch(notifications[1].text, /\ud800|\ufffd/);
    assert.equal(followups.length, 1);
    assert.equal(followups[0].customType, "pi-actors-run-trace");
    assert.equal(followups[0].display, false);
    assert.equal(followups[0].content, notifications[1].text);
    assert.equal(followups[0].details, events[1]);
    const committedText = followups[0].content;
    events[1].data = { run_files: ["/changed/later"] };
    assert.equal(followups[0].content, committedText);
    assert.deepEqual(attention.ordinary(), []);

    const malformed = "prefix\ud800tail";
    const bad = (["notify", "followup"] as const).map(attention => appendRunTraceEvent(stateDir, {
      attention, kind: "checkpoint.note", summary: malformed, data: { run_files: [ordinary[0]] },
    }));
    const journal = await readFile(join(stateDir, "trace.jsonl"));
    const selected = attention.ordinary();
    assert.deepEqual(selected.map(event => [event.id, event.summary]), bad.map(event => [event.id, malformed]));
    deliverRunAttentionNotifications(selected, { notify: (text, level) => notifications.push({ text, level }), sendFollowUp: message => followups.push(message) });
    assert.equal(notifications.length, 4);
    assert.equal(followups.length, 2);
    for (const { text } of notifications.slice(2)) {
      assert.doesNotMatch(text, /prefix|tail|\\ud800|\ufffd/u);
      assert.deepEqual(attentionView(text), { metadata: { run: "attention", checkpoint: "[unavailable]",
        checkpoint_reason: "malformed_selected_text", run_files: { shown: 1, omitted: 0, total: 1, paths: [ordinary[0]] } } });
    }
    assert.equal(followups[1].content, notifications[3].text);
    assert.equal(followups[1].display, false);
    assert.equal(followups[1].details, selected[1]);
    assert.deepEqual(attention.ordinary(), []);
    assert.deepEqual(await readFile(join(stateDir, "trace.jsonl")), journal);
  } finally { await rm(root, { force: true, recursive: true }); }
});

test("Run observability detects script-authored Trace attention", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-observe-"));
  try {
    const attention = await flatAttention(root);
    const stateDir = await writeRun(root, "music", "running");
    await writeFile(
      join(stateDir, "trace.jsonl"),
      `${JSON.stringify({ id: "trace-1", kind: "player.track", summary: "Now playing: track.flac", attention: "followup", level: "info", data: { index: 3, question: "Continue playback?", artifacts: { report: join(stateDir, "report.md") }, run_files: [join(stateDir, "stdout.txt")] }, ts: "2026-01-01T00:00:00.000Z" })}\n`,
    );
    const events = attention.ordinary();
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "player.track");
    assert.equal(events[0].summary, "Now playing: track.flac");
    assert.equal(events[0].body, undefined);
    assert.equal(events[0].metadata, undefined);
    assert.deepEqual(attentionView(formatRunAttentionMessage(events[0])), { metadata: {
      run: "music", checkpoint: "Now playing: track.flac",
      artifacts: { shown: 1, omitted: 0, total: 1, paths: [join(stateDir, "report.md")] },
      run_files: { shown: 1, omitted: 0, total: 1, paths: [join(stateDir, "stdout.txt")] },
    } });
    const levels: string[] = [], delivered: string[] = [];
    deliverRunAttentionNotifications(events, {
      notify: (_text, level) => levels.push(level),
      sendFollowUp: (message) => delivered.push(message.customType),
    });
    assert.deepEqual(levels, ["info"]);
    assert.deepEqual(delivered, ["pi-actors-run-trace"]);
    assert.deepEqual(attention.ordinary(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Run observability keeps canonical attention exactly-once across replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-observe-replace-"));
  try {
    const attention = await flatAttention(root);
    const stateDir = await writeRun(root, "music", "running");
    const first = appendRunTraceEvent(stateDir, { attention: "notify", kind: "player.first" });
    assert.deepEqual(attention.ordinary().map(({ id }) => id), [first.id]);
    assert.deepEqual(attention.ordinary(), []);
    const second = { id: "replacement-second", kind: "player.second", ts: "2026-01-01T00:00:01.000Z", attention: "followup" };
    await writeFile(join(stateDir, "trace.jsonl"), `${JSON.stringify(second)}\n`);
    assert.deepEqual(attention.ordinary().map(({ id }) => id), [second.id]);
    assert.equal(attention.state.seen.get(stateDir)?.ids.has(first.id), false);
    assert.deepEqual(attention.ordinary(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Run observability delivers multiple unseen retained attention in physical order", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-observe-multiple-"));
  try {
    const attention = await flatAttention(root);
    const stateDir = await writeRun(root, "music", "running");
    await writeFile(
      join(stateDir, "trace.jsonl"),
      [
        { id: "first", kind: "player.first", ts: "2026-01-01T00:00:02.000Z", attention: "notify" },
        { id: "marker", kind: "runtime.trace_compacted", ts: "2026-01-01T00:00:03.000Z", level: "warning", data: { version: 1, compactions_total: 1, dropped_valid_events_total: 1, dropped_malformed_lines_total: 0, dropped_bytes_total: 10, dropped_event_count_exact: true, retained_events: 3, retained_bytes: 400, history_complete: false } },
        { id: "second", kind: "player.second", ts: "2026-01-01T00:00:01.000Z", attention: "followup" },
      ].map((value) => JSON.stringify(value)).join("\n") + "\n",
    );
    const events = attention.ordinary();
    assert.deepEqual(events.map(({ id }) => id), ["first", "second"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Run observability primes retained attention without startup replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-observe-prime-"));
  try {
    const stateDir = await writeRun(root, "music", "running");
    const historical = appendRunTraceEvent(stateDir, { attention: "followup", kind: "player.historical" });
    const attention = await flatAttention(root);
    assert.deepEqual(attention.ordinary(), []);
    const current = appendRunTraceEvent(stateDir, { attention: "notify", kind: "player.current" });
    assert.deepEqual(attention.ordinary().map(({ id }) => id), [current.id]);
    assert.deepEqual(attention.state.seen.get(stateDir)?.ids, new Set([historical.id, current.id]));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Run observability delivers retained attention once across repeated compaction", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-observe-compaction-"));
  try {
    const stateDir = await writeRun(root, "music", "running");
    const observer = await flatAttention(root);
    const delivered: string[] = [];
    for (let cycle = 0; cycle < 2; cycle += 1) {
      for (let index = 0; index < Limits.TRACE_JOURNAL_MAX_EVENTS - 2; index += 1)
        appendRunTraceEvent(stateDir, { kind: "player.pressure", data: { cycle, index } });
      const attention = appendRunTraceEvent(stateDir, {
        attention: cycle ? "followup" : "notify", kind: `player.cycle_${cycle}`,
      });
      const first = observer.ordinary();
      delivered.push(...first.map(({ id }) => id));
      assert.equal(first.filter(({ id }) => id === attention.id).length, 1);
      appendRunTraceEvent(stateDir, { kind: "player.compact", data: { cycle } });
      assert.deepEqual(observer.ordinary(), []);
      assert.ok((observer.state.seen.get(stateDir)?.ids.size ?? 0) <= 1);
    }
    const finalAttention = appendRunTraceEvent(stateDir, {
      attention: "notify", kind: "player.final",
    });
    delivered.push(...observer.ordinary().map(({ id }) => id));
    assert.equal(new Set(delivered).size, 3);
    assert.equal(delivered.at(-1), finalAttention.id);
    assert.deepEqual(observer.ordinary(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Run observability never opens an outbox sidecar or replays it when canonical Trace is absent", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-outbox-inert-"));
  try {
    const attention = await flatAttention(root);
    const stateDir = await writeRun(root, "music", "running");
    const file = join(stateDir, "outbox.jsonl");
    const bytes = '{"id":"event-1","event":"player.track","summary":"Now playing","delivery":"followup"}\n';
    await writeFile(file, bytes);
    const read = fs.readFileSync, open = fs.openSync;
    const accesses: string[] = [];
    const readMock = t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
      if (path === file) accesses.push("readFileSync");
      return Reflect.apply(read, fs, [path, ...args]);
    });
    const openMock = t.mock.method(fs, "openSync", (path: fs.PathLike, ...args: unknown[]) => {
      if (path === file) accesses.push("openSync");
      return Reflect.apply(open, fs, [path, ...args]);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(attention.ordinary(), []);
      const event = appendRunTraceEvent(stateDir, { kind: "player.track", attention: "followup" });
      assert.deepEqual(attention.ordinary().map(({ id }) => id), [event.id]);
      assert.deepEqual(attention.ordinary(), []);
    } finally { readMock.mock.restore(); openMock.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(accesses, []);
    assert.equal(await readFile(file, "utf8"), bytes);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Run observability skips malformed canonical Trace lines without losing admitted attention", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-observe-corrupt-trace-"));
  try {
    const attention = await flatAttention(root);
    const stateDir = await writeRun(root, "music", "running");
    const trace = join(stateDir, "trace.jsonl");
    const valid = appendRunTraceEvent(stateDir, { kind: "player.track", attention: "followup" });
    // Controlled malformed evidence; do not exercise the canonical writer with an invalid event.
    await writeFile(trace, "{bad json\n" + await readFile(trace, "utf8"));
    assert.deepEqual(attention.ordinary().map(({ id }) => id), [valid.id]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Run observability bounds seen attention ids to the retained canonical set", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-observe-bounded-seen-"));
  try {
    const attention = await flatAttention(root);
    const stateDir = await writeRun(root, "music", "running");
    for (let index = 0; index < 20; index += 1) {
      const record = {
        id: `event-${index}`,
        kind: "player.track",
        ts: new Date(index).toISOString(),
        attention: "notify",
      };
      await writeFile(join(stateDir, "trace.jsonl"), `${JSON.stringify(record)}\n`);
      assert.equal(attention.ordinary().length, 1);
      assert.deepEqual(attention.state.seen.get(stateDir)?.ids, new Set([record.id]));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Run observability detects terminal transitions", () => {
  const previous = new Map([["review", "running" as const]]);
  const transitions = detectRunTransitions(previous, {
    cancelled: 0,
    done: 1,
    exited: 0,
    failed: 0,
    killed: 0,
    running: 0,
    runningSubagents: 0,
    runs: [
      {
        artifacts: { report: "artifacts/report.md" },
        run: "review",
        status: "done",
      },
    ],
    total: 1,
  });
  assert.deepEqual(transitions, [
    {
      from: "running",
      artifacts: { report: "artifacts/report.md" },
      run: "review",
      to: "done",
    },
  ]);
  assert.equal(hasRunCompletionBatchMembers(transitions), false, "Detected status alone does not identify a packet member");
  assert.equal(previous.get("review"), "done");
});

test("Run observability projects sorted exact completion generations", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-completion-members-"));
  try {
    const stateDir = await writeRun(root, "review", "done");
    const { summary } = flatSnapshot(root);
    assert.equal(summary.runs[0]?.runInstanceId, "generation-review");
    const members = collectRunCompletionBatchMembers(
      detectRunTransitions(new Map([[stateDir, "running" as const]]), summary),
    );
    assert.deepEqual(members, [{
      run: "review",
      run_instance_id: "generation-review",
      state_dir: stateDir,
      status: "done",
      summary: "Run completed.",
      terminal_at: "2026-01-01T00:00:08.000Z",
    }]);
    assert.deepEqual(collectRunCompletionBatchMembers([
      {
        from: "running",
        run: "late",
        runInstanceId: "generation-late",
        stateDir: join(root, "late"),
        terminalAt: "2026-01-01T00:00:09.000Z",
        to: "failed",
      },
      {
        from: "running",
        run: "cancelled",
        runInstanceId: "generation-cancelled",
        stateDir: join(root, "cancelled"),
        terminalAt: "2026-01-01T00:00:07.000Z",
        to: "cancelled",
      },
      {
        from: "running",
        run: "missing-generation",
        stateDir: join(root, "missing"),
        terminalAt: "2026-01-01T00:00:06.000Z",
        to: "done",
      },
      {
        from: "running",
        run: "early",
        runInstanceId: "generation-early",
        stateDir: join(root, "early"),
        terminalAt: "2026-01-01T00:00:05.000Z",
        to: "exited",
      },
    ]).map((item) => item.run), ["early", "late"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Terminal reconciliation is independent of retained Trace history", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-terminal-trace-"));
  try {
    const stateDir = await writeRun(root, "review", "done");
    await writeFile(join(stateDir, "trace.jsonl"), "{compacted away}\n");
    const { transitions } = flatSnapshot(root);
    assert.equal(transitions.length, 1);
    assert.equal(transitions[0]?.to, "done");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const completionIdentity = { stateDir: join(tmpdir(), "fixture-review"), runInstanceId: "review-generation", terminalAt: "2026-01-01T00:00:00.000Z" };

test("Run observability bounds terminal artifact references and counts the rest", () => {
  const paths = Object.fromEntries(Array.from({ length: 19 }, (_, index) => [`report-${index}`, `/reports/${index}.md`]));
  const [member] = collectRunCompletionBatchMembers([{ ...completionIdentity, from: "running", run: "review", to: "done", artifacts: paths }]);
  assert.deepEqual(member.artifacts, Object.fromEntries(Object.entries(paths).slice(0, 16)));
  assert.equal(member.artifacts_omitted, 3);
});

test("Successful reviews never promote runner stdout and keep transport metadata out of members", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-semantic-review-"));
  try {
    const stateDir = await writeRun(root, "review", "done", flatOwner, {
      launch_correlation: { correlation_id: "task-42", tool_call_id: "call-17" },
      transport_context: { transport: "telegram", chat_id: 123456, thread_id: 77 },
    });
    await writeFile(join(stateDir, "stdout.txt"), `ACTOR_REVIEW_RESULT\nStatus: complete\nFinding: ${"x".repeat(6_000)}\n`);
    const { transitions: [transition] } = flatSnapshot(root);
    assert.ok(transition);
    assert.equal(transition.semanticResult?.type, "run.done");
    assert.equal(transition.semanticResult?.synthesized, true);
    assert.equal(transition.semanticResult?.correlationId, "task-42");
    assert.equal(transition.semanticResult?.body, undefined);
    const [member] = collectRunCompletionBatchMembers([transition]);
    assert.equal(member.summary, "Run completed.");
    assert.equal(member.output, undefined);
    assert.doesNotMatch(JSON.stringify(member), /chat_id|thread_id|task-42|call-17|Status: complete/);
    assert.deepEqual(transition.semanticResult?.metadata.transport_context, { transport: "telegram", chat_id: 123456, thread_id: 77 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Failed runs keep recorded terminal errors separate from the completion summary", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-semantic-failed-"));
  try {
    const stateDir = await writeRun(root, "review", "failed");
    await writeFile(join(stateDir, "result.json"), JSON.stringify({ code: 65, error: "accepted review output missing",
      completedAt: "2026-01-01T00:00:08.000Z", terminal_acceptance: "natural", run_instance_id: "generation-review" }));
    const { transitions: [transition] } = flatSnapshot(root);
    assert.ok(transition);
    assert.equal(transition.semanticResult?.type, "run.failed");
    assert.equal(transition.semanticResult?.body, "accepted review output missing");
    const [member] = collectRunCompletionBatchMembers([transition]);
    assert.deepEqual([member.run, member.status, member.summary, member.output],
      ["review", "failed", "Run failed.", "accepted review output missing"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Silent background runs emit no terminal transition", () => {
  const previous = new Map([["draft-sleep", "running" as const]]);
  const transitions = detectRunTransitions(previous, {
    cancelled: 0,
    done: 1,
    exited: 0,
    failed: 0,
    killed: 0,
    running: 0,
    runningSubagents: 0,
    runs: [{
      notificationPolicy: "silent",
      run: "draft-sleep",
      status: "done",
    }],
    total: 1,
  });
  assert.deepEqual(transitions, []);
  assert.equal(previous.get("draft-sleep"), "done");
});

test("Run observability keeps model policy out of terminal completion members", () => {
  const [member] = collectRunCompletionBatchMembers([{
    ...completionIdentity,
    from: "running",
    modelPolicy: {
      model: { source: "inherited", value: "provider/model" },
      thinking: { source: "explicit", value: "high" },
    },
    run: "review",
    to: "done",
  }]);
  assert.equal(member.run, "review");
  assert.doesNotMatch(JSON.stringify({ ...member, state_dir: undefined }), /modelPolicy|model_policy|provider\/model|high/);
});

test("Run observability keys transitions by state directory", () => {
  const previous = new Map([
    ["/tmp/parent/review", "running" as const],
    ["/tmp/parent/child/review", "running" as const],
  ]);
  const transitions = detectRunTransitions(previous, {
    cancelled: 0,
    done: 1,
    exited: 0,
    failed: 1,
    killed: 0,
    running: 0,
    runningSubagents: 0,
    runs: [
      { run: "review", stateDir: "/tmp/parent/review", status: "done" },
      { run: "review", stateDir: "/tmp/parent/child/review", status: "failed" },
    ],
    total: 2,
  });
  assert.deepEqual(
    transitions.map((transition) => ({
      from: transition.from,
      run: transition.run,
      stateDir: transition.stateDir,
      to: transition.to,
    })),
    [
      { from: "running", run: "review", stateDir: "/tmp/parent/review", to: "done" },
      { from: "running", run: "review", stateDir: "/tmp/parent/child/review", to: "failed" },
    ],
  );
  assert.equal(previous.get("/tmp/parent/review"), "done");
  assert.equal(previous.get("/tmp/parent/child/review"), "failed");
});

test("Run observability suppresses terminal follow-up after handled stop messages", () => {
  const transition = { ...completionIdentity, from: "running" as const, run: "music", to: "done" as const };
  assert.equal(hasRunCompletionBatchMembers([transition]), true);
  assert.equal(hasRunCompletionBatchMembers([{ ...transition, terminalHandled: true }]), false);
});

test("Run observability replays explicit steer after startup until durable admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-steer-observe-"));
  try {
    const stateDir = await writeRun(root, "review", "running");
    const appended = appendRunTraceEvent(stateDir, {
      attention: "steer", kind: "checkpoint.blocked", level: "warning", summary: "Approval required",
    });
    const attention = await flatAttention(root);
    assert.deepEqual(attention.ordinary(), [], "Urgent checkpoints are never ordinary hints");
    const [first, ...rest] = attention.steers();
    assert.ok(first); assert.deepEqual(rest, []);
    assert.equal(first.attention, "steer");
    assert.equal(first.runInstanceId, "generation-review");
    assert.equal(isRunSteerAttentionEvent(first), true);
    assert.deepEqual(attention.steers().map(({ id }) => id), [appended.id], "The owner journal, not seen memory, retires a steer");
    appendRunTraceEvent(stateDir, {
      data: { event_id: appended.id, run_instance_id: "generation-review",
        steer_id: getRunSteerDeliveryId({ stateDir, runInstanceId: "generation-review", eventId: appended.id }) },
      kind: "delivery.steer_presented",
    });
    assert.deepEqual(attention.steers(), []);
    assert.deepEqual((await flatAttention(root)).steers(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Run observability keeps command completion steer out of user projection", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-observe-"));
  try {
    const attention = await flatAttention(root);
    const stateDir = await writeRun(root, "review", "running");
    await writeFile(
      join(stateDir, "trace.jsonl"),
      `${JSON.stringify({ id: "command-done", kind: "command.done", summary: "Command pi completed with code 0", attention: "steer", level: "info", data: { artifacts: { report: join(stateDir, "report.md") }, run_files: [join(stateDir, "stdout.txt")] }, ts: new Date().toISOString() })}\n`,
    );
    assert.deepEqual(attention.steers(), []);
    assert.deepEqual(attention.ordinary(), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Run observability detects failed terminal transitions", () => {
  const previous = new Map([["review", "running" as const]]);
  const transitions = detectRunTransitions(previous, {
    cancelled: 0,
    done: 0,
    exited: 0,
    failed: 1,
    killed: 0,
    running: 0,
    runningSubagents: 0,
    runs: [{ run: "review", status: "failed" }],
    total: 1,
  });
  assert.deepEqual(transitions, [
    { from: "running", run: "review", to: "failed" },
  ]);
});

test("Terminal reconciliation contains a throwing error handler", () => {
  const loop = createRunTerminalReconciliationLoop({
    onError: () => {
      throw new Error("notification context is stale");
    },
    reconcile: () => {
      throw new Error("reconciliation failed");
    },
    refreshWatcher: () => undefined,
  });
  assert.doesNotThrow(() => loop.reconcileNow());
  loop.close();
});

test("Periodic terminal reconciliation discovers without projecting", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-terminal-periodic-"));
  let loop: ReturnType<typeof createRunTerminalReconciliationLoop> | undefined;
  const degradedWatcher = createRunStateWatcher({
    direct: { root, ownerId: flatOwner, isCurrent: () => true, onChange: () => assert.fail("watch callback should remain unused") },
    watchPath: () => { throw new Error("watch unavailable"); },
  });
  try {
    await writeRun(root, "review", "done");
    await writeRun(root, "audit", "done");
    await writeRun(root, "foreign", "done", "session-b");
    const state = createRunUiObservationState();
    let discovered: string[] = [];
    loop = createRunTerminalReconciliationLoop({
      intervalMs: 10,
      reconcile: () => {
        const selected = readDirectRunDeliverySnapshot(state, root, flatOwner, () => true);
        assert.ok(selected);
        discovered = selected.snapshot.transitions.map((transition) => transition.run);
        pruneRunUiObservationState(state, selected.snapshot);
      },
      refreshWatcher: () => degradedWatcher.refresh(),
    });
    loop.start();
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && discovered.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(discovered.sort(), ["audit", "review"]);
    assert.equal(degradedWatcher.getDiagnostics().some((diagnostic) => diagnostic.code === "attach_failed"), true);
  } finally {
    loop?.close();
    degradedWatcher.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Periodic reconciliation recovers missed retained attention events", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-attention-reconcile-"));
  try {
    const stateDir = await writeRun(root, "review", "running");
    const attention = await flatAttention(root);
    const event = appendRunTraceEvent(stateDir, { attention: "notify", kind: "checkpoint.ready" });
    const notified: string[] = [];
    const reconcileAttention = () => deliverRunAttentionNotifications(attention.ordinary(), {
      notify: (message) => { notified.push(message); },
      sendFollowUp: () => {},
    });
    reconcileAttention();
    assert.equal(notified.length, 1);
    assert.match(notified[0], new RegExp(event.kind));
    reconcileAttention();
    assert.equal(notified.length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("AX watcher diagnostics preserve literal paths, raw signatures, bounded identities and existing recovery meaning", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-actors-watcher-diagnostics-"));
  const root = process.platform === "win32" ? base : join(base, "with```ticks\nroot");
  const message = "## Attach\r\n\r\n- next: source text · kept";
  class FakeWatcher extends EventEmitter { close(): void {} }
  try {
    await mkdir(root, { recursive: true });
    const session = directRunSessionPaths(root, flatOwner)!.directory;
    const runDir = await writeRun(root, "run-0", "running");
    const direct = { root, ownerId: flatOwner, isCurrent: () => true, onChange: () => {} };
    let attempts = 0, reads = 0, runWatcher: FakeWatcher | undefined;
    const error = new Error(); Object.defineProperty(error, "message", { get: () => { reads++; return message; } });
    const watcher = createRunStateWatcher({ direct, watchPath: path => {
      if (path === session && ++attempts <= 2) throw error;
      const value = new FakeWatcher(); if (path === runDir) runWatcher = value; return value as FSWatcher;
    } });
    try {
      watcher.refresh(); const [first] = watcher.getDiagnostics(); assert.ok(first);
      assert.equal(first.message, noticeDocument({ watcher: "attach_failed", scope: "root", path: session,
        diagnostic: message, recovery: "terminal reconciliation remains active and watcher rearm will retry" }));
      assert.equal(first.path, session); assert.equal(first.code, "attach_failed"); assert.equal(first.scope, "root"); assert.equal(first.id, 1);
      assert.equal(Number.isNaN(Date.parse(first.ts)), false); assert.equal(reads, 1);
      watcher.refresh(); assert.equal(reads, 2); assert.deepEqual(watcher.getDiagnostics(), [first], "Same raw signature does not mint another id or timestamp");
      watcher.refresh(); const rearmed = watcher.getDiagnostics().at(-1)!;
      assert.equal(rearmed.id, 2); assert.equal(rearmed.code, "rearmed"); assert.ok(rearmed.message.endsWith('recovery: "terminal watch acceleration restored"'));
      assert.equal(watcher.getDiagnostics()[0].message, first.message, "Captured diagnostic text is not regenerated on read");
      for (let index = 0; index < 40; index++) { assert.ok(runWatcher); runWatcher.emit("error", new Error("fault-" + index)); watcher.refresh(); }
      const suffix = watcher.getDiagnostics(); assert.equal(suffix.length, 32); assert.ok(suffix[0].id > 1);
      assert.deepEqual(suffix.map(item => item.id), [...suffix.map(item => item.id)].sort((a, b) => a - b));
      for (const item of suffix) { assert.equal(item.path, runDir); assert.equal(item.scope, "run"); assert.ok(item.message.includes("path: " + JSON.stringify(runDir))); }
    } finally { watcher.close(); }
    const primitive = createRunStateWatcher({ direct, watchPath: () => { throw Symbol("NOT_A_NEW_DIAGNOSTIC_SOURCE"); } });
    try { primitive.refresh(); assert.doesNotMatch(primitive.getDiagnostics()[0].message, /diagnostic:|NOT_A_NEW_DIAGNOSTIC_SOURCE/); } finally { primitive.close(); }
    for (const diagnostic of ["long · ".repeat(12000), "\ud800"]) {
      let selectedReads = 0;
      const error = new Error(); Object.defineProperty(error, "message", { get() { selectedReads++; return diagnostic; } });
      const large = createRunStateWatcher({ direct, watchPath: path => {
        if (path === session) throw error; return new FakeWatcher() as FSWatcher; } });
      try {
        large.refresh(); assert.equal(selectedReads, 1);
        const notice = large.getDiagnostics()[0].message, doc = parseDocument(notice); assert.deepEqual(doc.errors, []);
        const value = doc.toJS(); assert.equal(value.path, session);
        if (diagnostic.isWellFormed()) {
          assert.equal(value.diagnostic, diagnostic); assert.ok(Buffer.byteLength(notice) > 49152);
        } else {
          assert.equal(value.diagnostic, "[unavailable]"); assert.equal(value.diagnostic_omission.reason, "malformed_selected_text");
        }
      } finally { large.close(); }
    }
  } finally { await rm(base, { recursive: true, force: true }); }
});

test("Flat watcher attaches only admitted slots and revokes changed registrations without rebinding the session", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-flat-watcher-"));
  const ownerId = "flat-watch-owner", session = directRunSessionPaths(root, ownerId)!.directory;
  const sibling = directRunSessionPaths(root, `${ownerId}-other`)!.directory;
  class FakeWatcher extends EventEmitter {
    closes = 0;
    readonly path: string;
    readonly wake: () => void;
    constructor(path: string, wake: () => void) { super(); this.path = path; this.wake = wake; }
    close() { this.closes++; }
  }
  let scope = false, replaceDuringAttach: string | undefined;
  const registrations: FakeWatcher[] = [], wakes: (() => boolean)[] = [];
  const watcher = createRunStateWatcher({ direct: { root, ownerId,
      isCurrent: () => scope, onChange: current => wakes.push(current) },
    watchPath(path, wake) {
      const handle = new FakeWatcher(path, wake);
      registrations.push(handle);
      if (path === replaceDuringAttach) {
        const meta = join(path, "run.json"), bytes = fs.readFileSync(meta);
        fs.renameSync(meta, join(path, "old-run.json"));
        fs.writeFileSync(meta, bytes);
      }
      return handle as unknown as FSWatcher;
    } });
  const seed = async (base: string, run: string, owner = ownerId, extra = {}) => {
    const dir = claimRunStateDirectory(join(base, run), run);
    await writeFile(join(dir, "run.json"), JSON.stringify({ run, state_dir: dir, run_instance_id: `generation-${run}`,
      ownerId: owner, delivery_owner_id: owner, ...extra }));
    return dir;
  };
  const attached = () => registrations.filter(handle => !handle.closes);
  try {
    const run = await seed(session, "owned"), meta = join(run, "run.json");
    await seed(session, "foreign", "different");
    await seed(session, "singleton", ownerId, { singleton: true });
    await seed(sibling, "elsewhere");
    await mkdir(join(session, ".inventories"));
    await mkdir(join(session, "unpublished"));
    watcher.refresh();
    assert.equal(registrations.length, 0);
    scope = true;
    watcher.refresh();
    assert.deepEqual(attached().map(handle => handle.path), [session, run]);
    const [rootHandle, old] = attached() as [FakeWatcher, FakeWatcher];
    old.wake();
    assert.equal(wakes.length, 1); assert.equal(wakes[0]!(), true);
    await writeFile(meta, JSON.stringify({ ...JSON.parse(await readFile(meta, "utf8")), run_instance_id: "replacement" }));
    old.wake(); assert.equal(wakes.length, 1); assert.equal(wakes[0]!(), false);
    watcher.refresh();
    assert.equal(old.closes, 1);
    old.emit("error", new Error("late"));
    assert.deepEqual(watcher.getDiagnostics(), []);
    attached().find(handle => handle.path === run)!.emit("error", new Error("current"));
    watcher.refresh();
    assert.deepEqual(watcher.getDiagnostics().map(item => item.code), ["error", "removed", "rearmed"]);

    const later = await seed(session, "later");
    replaceDuringAttach = later;
    watcher.refresh();
    const provisional = registrations.at(-1)!;
    assert.equal(provisional.path, later); assert.equal(provisional.closes, 1);
    provisional.wake(); assert.equal(wakes.length, 1);
    provisional.emit("error", new Error("late provisional"));
    assert.equal(watcher.getDiagnostics().length, 3);
    replaceDuringAttach = undefined;
    watcher.refresh();
    assert.ok(attached().some(handle => handle.path === later));
    const held = `${session}-held`;
    await fs.promises.rename(session, held);
    await mkdir(session);
    rootHandle.wake();
    assert.equal(wakes.length, 1); assert.equal(attached().length, 0);
    const attempts = registrations.length;
    await rm(session, { recursive: true }); await fs.promises.rename(held, session);
    watcher.refresh();
    assert.equal(registrations.length, attempts, "a replacement cannot be rebound by a retired watcher");
    assert.ok(registrations.every(handle => handle.closes === 1));
  } finally { watcher.close(); await rm(root, { recursive: true, force: true }); }
});

test("Run-state watcher removes deleted run directories without degradation warnings", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-watcher-removed-"));
  class FakeWatcher extends EventEmitter {
    closes = 0;
    close(): void { this.closes++; }
  }
  const handles = new Map<string, FakeWatcher>();
  const watcher = createRunStateWatcher({
    direct: { root, ownerId: flatOwner, isCurrent: () => true, onChange: () => {} },
    watchPath: (path) => { const handle = new FakeWatcher(); handles.set(path, handle); return handle as unknown as FSWatcher; },
  });
  try {
    const stateDir = await writeRun(root, "completed", "done");
    watcher.refresh();
    assert.equal(handles.get(stateDir)?.closes, 0);
    await rm(stateDir, { recursive: true });
    watcher.refresh();
    assert.equal(handles.get(stateDir)?.closes, 1);
    assert.deepEqual(watcher.getDiagnostics(), []);
  } finally {
    watcher.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("Run observability reports cancelled terminal transitions clearly", () => {
  const previous = new Map([["music", "running" as const]]);
  const transitions = detectRunTransitions(previous, {
    cancelled: 1,
    done: 0,
    exited: 0,
    failed: 0,
    killed: 0,
    running: 0,
    runningSubagents: 0,
    runs: [{ run: "music", status: "cancelled" }],
    total: 1,
  });
  assert.deepEqual(transitions, [
    { from: "running", run: "music", to: "cancelled" },
  ]);
  assert.equal(hasRunCompletionBatchMembers([{ ...transitions[0], ...completionIdentity }]), false);
});

test("Run observability suppresses duplicate handled terminal transitions", () => {
  for (const to of ["failed", "killed", "done", "exited", "cancelled"] as const) {
    const transition = { ...completionIdentity, from: "running" as const, run: "review", to };
    assert.equal(hasRunCompletionBatchMembers([transition]), to !== "cancelled", to);
    assert.equal(hasRunCompletionBatchMembers([{ ...transition, terminalHandled: true }]), false, to);
  }
});

test("Run observability prunes stale entries and re-arms terminal ones", () => {
  const statuses = new Map([
    ["/tmp/done", "done" as const],
    ["/tmp/missing", "running" as const],
    ["/tmp/live", "running" as const],
    ["pathless", "done" as const],
  ]);
  pruneRunUiObservationState({ observed: statuses }, {
    summary: { runs: [
      { run: "done-run", stateDir: "/tmp/done", status: "done" },
      { run: "live-run", stateDir: "/tmp/live", status: "running" },
      { run: "pathless", status: "done" },
    ] },
    transitions: [
      { from: "running", to: "done", run: "done-run", stateDir: "/tmp/done" },
      { from: "running", to: "done", run: "pathless" },
    ],
  });
  assert.deepEqual([...statuses.keys()], ["/tmp/live"]);
});
