/**
 * Run Trace event journal.
 * Zones: structured event validation, bounded atomic retention, resilient reads
 * Owns canonical Run-local Trace persistence; lifecycle projection and owner attention delivery stay in adapters.
 */

import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";

import { withFileMutationLock, writeTextAtomic } from "./file-state.ts";
import * as Limits from "./limits.ts";
import {
  accumulateTraceCompactionStatistics,
  selectNewestTraceSuffix,
  traceAppendFits,
  traceCompactionMarkerInput,
  TRACE_COMPACTION_KIND,
  TRACE_COMPACTION_VERSION,
  type TraceCompactionData,
  type TraceRetentionCandidate,
} from "./run-evidence-policy.ts";
import type { StateReadDiagnostic } from "./state-readers.ts";

export interface TraceEvent {
  id: string;
  ts: string;
  kind: string;
  summary?: string;
  data?: unknown;
  level?: "info" | "warning" | "error";
  attention?: "notify" | "followup" | "steer";
}

/** An Actor asked for a launch it may not perform; its coordinator decides. */
export const LAUNCH_REQUEST_EVENT_KIND = "launch.requested";

export interface AppendTraceEventInput {
  kind: string;
  summary?: string;
  data?: unknown;
  level?: TraceEvent["level"];
  attention?: TraceEvent["attention"];
}

interface EncodedTraceEvent {
  encoded: string;
  encodedBytes: number;
  event: TraceEvent;
}

interface TraceReadWindow {
  content: Buffer;
  fileBytes: number;
  leadingPartialLines: number;
  omittedPrefixBytes: number;
  readBytes: number;
}

export interface RunTraceReadEvent {
  event: TraceEvent;
  ordinal: number;
}
export interface RunTraceJournalRead {
  diagnostics: StateReadDiagnostic[];
  events: RunTraceReadEvent[];
  omittedEvents: number;
  fileBytes: number;
  omittedPrefixBytes: number;
  readBytes: number;
}
export interface RunTraceSummary {
  compacted: boolean; compactions_total: number; dropped_bytes: number;
  dropped_event_count_exact: boolean; dropped_events: number;
  history_complete: boolean; retained_bytes: number; retained_events: number;
}
interface ParsedTraceJournal {
  candidateBytes: number;
  candidates: TraceRetentionCandidate<EncodedTraceEvent>[];
  droppedBytes: number;
  droppedValidEvents: number;
  malformedLines: number;
  physicalEvents: number;
  previousCompaction?: TraceCompactionData;
}

const KIND_PATTERN = /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/;
const TRACE_FIELDS = new Set([
  "attention",
  "data",
  "id",
  "kind",
  "level",
  "summary",
  "ts",
]);
const TRACE_INPUT_FIELDS = new Set([
  "attention",
  "data",
  "kind",
  "level",
  "summary",
]);
const FORBIDDEN_FIELDS = new Set([
  "body",
  "correlation_id",
  "from",
  "metadata",
  "reply_to",
  "to",
  "type",
]);
const COMPACTION_DATA_FIELDS = new Set([
  "compactions_total",
  "dropped_bytes_total",
  "dropped_event_count_exact",
  "dropped_malformed_lines_total",
  "dropped_valid_events_total",
  "history_complete",
  "retained_bytes",
  "retained_events",
  "version",
]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export function runTraceFile(stateDir: string): string {
  return join(stateDir, "trace.jsonl");
}

function hasExactFields(record: Record<string, unknown>, fields: Set<string>): boolean {
  const keys = Object.keys(record);
  return keys.length === fields.size && keys.every((key) => fields.has(key));
}

function clipTraceSummary(summary: string): string {
  const last = summary.charCodeAt(999), next = summary.charCodeAt(1_000);
  // Keep the UTF-16 allowance without bisecting an original surrogate pair.
  const end = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 999 : 1_000;
  return summary.slice(0, end);
}

function normalizeTraceEventInput(input: unknown): AppendTraceEventInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Trace event must be an object");
  }
  const record = input as Record<string, unknown>;
  const forbidden = Object.keys(record).filter((key) => FORBIDDEN_FIELDS.has(key));
  if (forbidden.length > 0) {
    throw new Error(`Trace event fields are removed: ${forbidden.sort().join(", ")}`);
  }
  const unknown = Object.keys(record).filter((key) => !TRACE_INPUT_FIELDS.has(key));
  if (unknown.length > 0) {
    throw new Error(`Unsupported Trace event fields: ${unknown.sort().join(", ")}`);
  }
  if (typeof record.kind !== "string" || !KIND_PATTERN.test(record.kind)) {
    throw new Error("Trace event kind must be a lowercase semantic token");
  }
  if (record.kind === TRACE_COMPACTION_KIND) {
    throw new Error(`Trace event kind is runtime-reserved: ${TRACE_COMPACTION_KIND}`);
  }
  if (record.summary !== undefined && typeof record.summary !== "string") {
    throw new Error("Trace event summary must be a string");
  }
  if (
    record.level !== undefined &&
    record.level !== "info" &&
    record.level !== "warning" &&
    record.level !== "error"
  ) {
    throw new Error("Trace event level must be info, warning, or error");
  }
  if (
    record.attention !== undefined &&
    record.attention !== "notify" &&
    record.attention !== "followup" &&
    record.attention !== "steer"
  ) {
    throw new Error("Trace event attention must be notify, followup, or steer");
  }
  return {
    kind: record.kind,
    ...(record.summary !== undefined
      ? { summary: clipTraceSummary(record.summary) }
      : {}),
    ...(record.data !== undefined ? { data: record.data } : {}),
    ...(record.level !== undefined
      ? { level: record.level as TraceEvent["level"] }
      : {}),
    ...(record.attention !== undefined
      ? { attention: record.attention as TraceEvent["attention"] }
      : {}),
  };
}

function encodeTraceEvent(event: TraceEvent): EncodedTraceEvent {
  let serialized: string;
  try {
    serialized = JSON.stringify(event);
  } catch {
    throw new Error("Trace event data must be JSON-serializable");
  }
  if (Buffer.byteLength(serialized) > Limits.TRACE_EVENT_MAX_BYTES) {
    throw new Error(`Trace event exceeds ${Limits.TRACE_EVENT_MAX_BYTES} bytes`);
  }
  const encoded = `${serialized}\n`;
  return { encoded, encodedBytes: Buffer.byteLength(encoded), event };
}

function createTraceEvent(input: AppendTraceEventInput): EncodedTraceEvent {
  return encodeTraceEvent({
    id: randomUUID(),
    ts: new Date().toISOString(),
    ...normalizeTraceEventInput(input),
  });
}

function sameTraceFile(expected: BigIntStats, current: BigIntStats): boolean {
  return current.isFile() && current.nlink === 1n && expected.dev === current.dev && expected.ino === current.ino &&
    expected.birthtimeNs === current.birthtimeNs && expected.size === current.size &&
    expected.mtimeNs === current.mtimeNs && expected.ctimeNs === current.ctimeNs;
}

function emptyTraceWindow(): TraceReadWindow {
  return { content: Buffer.alloc(0), fileBytes: 0, leadingPartialLines: 0, omittedPrefixBytes: 0, readBytes: 0 };
}

function readTraceWindow(path: string, expected?: BigIntStats, isCurrent?: () => boolean): TraceReadWindow {
  let fd: number;
  try {
    fd = openSync(path, expected ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) : "r");
  } catch (error) {
    if (!expected && (error as NodeJS.ErrnoException).code === "ENOENT") return emptyTraceWindow();
    throw error;
  }
  try {
    const check = () => {
      if ((isCurrent && !isCurrent()) || (expected && !sameTraceFile(expected, fstatSync(fd, { bigint: true })))) {
        throw new Error("Trace file or admission changed during observation");
      }
    };
    check();
    const fileBytes = fstatSync(fd).size;
    if (!Number.isSafeInteger(fileBytes) || fileBytes < 0) {
      throw new Error("Trace journal size is not safely representable");
    }
    const readBytes = Math.min(fileBytes, Limits.TRACE_JOURNAL_MAX_BYTES);
    const offset = fileBytes - readBytes;
    const buffer = Buffer.allocUnsafe(readBytes);
    let consumed = 0;
    while (consumed < readBytes) {
      const count = readSync(fd, buffer, consumed, readBytes - consumed, offset + consumed);
      if (count === 0) throw new Error("Trace journal changed during bounded read");
      consumed += count;
    }
    if (fstatSync(fd).size !== fileBytes) {
      throw new Error("Trace journal changed during bounded read");
    }
    if (offset === 0) {
      check();
      return {
        content: buffer,
        fileBytes,
        leadingPartialLines: 0,
        omittedPrefixBytes: 0,
        readBytes,
      };
    }
    const preceding = Buffer.allocUnsafe(1);
    if (readSync(fd, preceding, 0, 1, offset - 1) !== 1) {
      throw new Error("Trace journal changed during bounded read");
    }
    check();
    if (preceding[0] === 0x0a) {
      return {
        content: buffer,
        fileBytes,
        leadingPartialLines: 0,
        omittedPrefixBytes: offset,
        readBytes,
      };
    }
    const newline = buffer.indexOf(0x0a);
    const discarded = newline < 0 ? buffer.length : newline + 1;
    return {
      content: buffer.subarray(discarded),
      fileBytes,
      leadingPartialLines: 1,
      omittedPrefixBytes: offset + discarded,
      readBytes,
    };
  } finally {
    closeSync(fd);
  }
}

function isTraceEvent(value: unknown): value is TraceEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !TRACE_FIELDS.has(key))) return false;
  if (
    typeof record.id !== "string" || !record.id ||
    typeof record.ts !== "string" || !Number.isFinite(Date.parse(record.ts)) ||
    typeof record.kind !== "string" || !KIND_PATTERN.test(record.kind)
  ) return false;
  if (record.summary !== undefined && typeof record.summary !== "string") return false;
  if (
    record.level !== undefined &&
    record.level !== "info" &&
    record.level !== "warning" &&
    record.level !== "error"
  ) return false;
  return record.attention === undefined ||
    record.attention === "notify" ||
    record.attention === "followup" ||
    record.attention === "steer";
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function compactionData(value: unknown): TraceCompactionData | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (!hasExactFields(record, COMPACTION_DATA_FIELDS)) return undefined;
  if (
    record.version !== TRACE_COMPACTION_VERSION ||
    !isCount(record.compactions_total) ||
    !isCount(record.dropped_valid_events_total) ||
    !isCount(record.dropped_malformed_lines_total) ||
    !isCount(record.dropped_bytes_total) ||
    typeof record.dropped_event_count_exact !== "boolean" ||
    !isCount(record.retained_events) ||
    !isCount(record.retained_bytes) ||
    record.history_complete !== false
  ) return undefined;
  return record as unknown as TraceCompactionData;
}

function markerData(event: TraceEvent): TraceCompactionData | undefined {
  return event.kind === TRACE_COMPACTION_KIND &&
      event.level === "warning" &&
      event.summary === undefined &&
      event.attention === undefined
    ? compactionData(event.data)
    : undefined;
}

function decodeTraceLine(line: Buffer): { event: TraceEvent; text: string } {
  if (line.length === 0 || line.length > Limits.TRACE_EVENT_MAX_BYTES) {
    throw new Error("Trace journal line is empty or oversized");
  }
  const text = UTF8_DECODER.decode(line);
  const event = JSON.parse(text) as unknown;
  if (!isTraceEvent(event) ||
      (event.kind === TRACE_COMPACTION_KIND && !markerData(event))) {
    throw new Error("Trace journal line is not a canonical event");
  }
  return { event, text };
}

function parseTraceJournal(window: TraceReadWindow): ParsedTraceJournal {
  let candidates: TraceRetentionCandidate<EncodedTraceEvent>[] = [];
  let candidateHead = 0;
  let candidateBytes = 0;
  let droppedBytes = window.omittedPrefixBytes;
  let droppedValidEvents = 0;
  let malformedLines = window.leadingPartialLines;
  let physicalEvents = 0;
  let previousCompaction: TraceCompactionData | undefined;
  const dropOldestCandidate = (): void => {
    const dropped = candidates[candidateHead++]!;
    candidateBytes -= dropped.encodedBytes;
    droppedBytes += dropped.encodedBytes;
    droppedValidEvents += 1;
    if (candidateHead > 2_048) {
      candidates = candidates.slice(candidateHead);
      candidateHead = 0;
    }
  };
  const consume = (line: Buffer, physicalBytes: number): void => {
    let decoded: ReturnType<typeof decodeTraceLine>;
    try {
      decoded = decodeTraceLine(line);
    } catch {
      malformedLines += 1;
      droppedBytes += physicalBytes;
      return;
    }
    const { event, text } = decoded;
    physicalEvents += 1;
    if (event.kind === TRACE_COMPACTION_KIND) {
      previousCompaction = markerData(event)!;
      return;
    }
    const encoded = `${text}\n`;
    const candidate: TraceRetentionCandidate<EncodedTraceEvent> = {
      encodedBytes: Buffer.byteLength(encoded),
      value: { encoded, encodedBytes: Buffer.byteLength(encoded), event },
    };
    candidates.push(candidate);
    candidateBytes += candidate.encodedBytes;
    while (
      candidates.length - candidateHead > Limits.TRACE_JOURNAL_TARGET_EVENTS ||
      candidateBytes > Limits.TRACE_JOURNAL_TARGET_BYTES
    ) dropOldestCandidate();
  };
  let start = 0;
  while (start < window.content.length) {
    const newline = window.content.indexOf(0x0a, start);
    if (newline < 0) {
      malformedLines += 1;
      droppedBytes += window.content.length - start;
      break;
    }
    consume(window.content.subarray(start, newline), newline - start + 1);
    start = newline + 1;
  }
  candidates = candidates.slice(candidateHead);
  return {
    candidateBytes,
    candidates,
    droppedBytes,
    droppedValidEvents,
    malformedLines,
    physicalEvents,
    ...(previousCompaction ? { previousCompaction } : {}),
  };
}

function markerReserveBytes(id: string, ts: string): number {
  const maximum = Number.MAX_SAFE_INTEGER;
  return encodeTraceEvent({
    id,
    ts,
    ...traceCompactionMarkerInput({
      version: TRACE_COMPACTION_VERSION,
      compactions_total: maximum,
      dropped_valid_events_total: maximum,
      dropped_malformed_lines_total: maximum,
      dropped_bytes_total: maximum,
      dropped_event_count_exact: false,
      retained_events: maximum,
      retained_bytes: maximum,
      history_complete: false,
    }),
  }).encodedBytes;
}

function createCompactionMarker(
  id: string,
  ts: string,
  previous: TraceCompactionData | undefined,
  delta: Omit<Parameters<typeof accumulateTraceCompactionStatistics>[1], "retained_bytes">,
  retainedWithoutMarkerBytes: number,
): EncodedTraceEvent {
  let markerBytes = 0;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const data = accumulateTraceCompactionStatistics(previous, {
      ...delta,
      retained_bytes: retainedWithoutMarkerBytes + markerBytes,
    });
    const marker = encodeTraceEvent({
      id,
      ts,
      ...traceCompactionMarkerInput(data),
    });
    if (marker.encodedBytes === markerBytes) return marker;
    markerBytes = marker.encodedBytes;
  }
  throw new Error("Trace compaction marker size did not converge");
}

function compactTraceJournal(
  path: string,
  window: TraceReadWindow,
  parsed: ParsedTraceJournal,
  appended: EncodedTraceEvent,
  publish = writeTextAtomic,
): void {
  const markerId = randomUUID();
  const markerTs = new Date().toISOString();
  const reserveBytes = markerReserveBytes(markerId, markerTs);
  const selection = selectNewestTraceSuffix(parsed.candidates, {
    bytes: appended.encodedBytes + reserveBytes,
    events: 2,
  });
  const marker = createCompactionMarker(
    markerId,
    markerTs,
    parsed.previousCompaction,
    {
      dropped_valid_events: parsed.droppedValidEvents + selection.droppedEvents,
      dropped_malformed_lines: parsed.malformedLines,
      dropped_bytes:
        parsed.droppedBytes + parsed.candidateBytes - selection.retainedBytes,
      dropped_event_count_exact: window.omittedPrefixBytes === 0,
      retained_events: selection.retainedEvents + 2,
    },
    selection.retainedBytes + appended.encodedBytes,
  );
  if (marker.encodedBytes > reserveBytes) {
    throw new Error("Trace compaction marker exceeded its reserved bound");
  }
  const content = [
    ...selection.retained.map(({ value }) => value.encoded),
    appended.encoded,
    marker.encoded,
  ].join("");
  const bytes = Buffer.byteLength(content);
  const events = selection.retainedEvents + 2;
  if (
    bytes > Limits.TRACE_JOURNAL_TARGET_BYTES ||
    events > Limits.TRACE_JOURNAL_TARGET_EVENTS ||
    bytes > Limits.TRACE_JOURNAL_MAX_BYTES ||
    events > Limits.TRACE_JOURNAL_MAX_EVENTS
  ) {
    throw new Error("Trace compaction could not satisfy journal bounds");
  }
  publish(path, content);
}

export function appendRunTraceEvent(stateDir: string, input: AppendTraceEventInput): TraceEvent {
  return appendTraceEvent(stateDir, input);
}

type GuardedTraceAppend =
  | { kind: "presentation"; isCurrent(): boolean; matches(event: TraceEvent): boolean }
  | { kind: "teardown" | "stop"; isCurrent(): boolean };

/** Existing canonical Trace only; carrier admission and Pi proof stay with the caller. */
export function recordGuardedRunSteerPresentation(stateDir: string,
  data: { event_id: string; run_instance_id: string; steer_id: string }, isCurrent: () => boolean): void {
  appendTraceEvent(stateDir, { kind: "delivery.steer_presented", data }, {
    kind: "presentation", isCurrent, matches(event) {
      if (event.kind !== "delivery.steer_presented" || typeof event.data !== "object" || !event.data) return false;
      const prior = event.data as Record<string, unknown>;
      return prior.event_id === data.event_id && prior.run_instance_id === data.run_instance_id && prior.steer_id === data.steer_id;
    },
  });
}

/** Caller pins the outgoing SDK lifetime and Run generation; this grants neither stop nor retirement authority. */
export function appendGuardedRunTeardownTrace(stateDir: string,
  input: Pick<AppendTraceEventInput, "summary" | "data" | "level">, isCurrent: () => boolean): TraceEvent {
  return appendTraceEvent(stateDir, { ...input, kind: "run.parent_teardown" }, { kind: "teardown", isCurrent });
}

/** Publication of an already dispatched flat Kill observation, not native closure. */
export function appendGuardedRunKillTrace(stateDir: string,
  input: Pick<AppendTraceEventInput, "summary" | "data">, isCurrent: () => boolean): TraceEvent {
  return appendTraceEvent(stateDir, { ...input, kind: "run.kill" }, { kind: "stop", isCurrent });
}

function appendTraceEvent(stateDir: string, input: AppendTraceEventInput, guarded?: GuardedTraceAppend): TraceEvent {
  const appended = createTraceEvent(input);
  const path = runTraceFile(stateDir);
  const guardLabel = guarded?.kind === "stop" ? "Trace stop" : guarded?.kind === "teardown" ? "Trace teardown" : "Trace presentation";
  return withFileMutationLock(path, () => {
    if (guarded && guarded.isCurrent() !== true) throw new Error(`${guardLabel} admission changed`);
    let expected: BigIntStats | undefined;
    if (guarded) {
      try { expected = lstatSync(path, { bigint: true }); }
      catch (error) {
        if (guarded.kind === "presentation" || (error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
      if (expected && (!expected.isFile() || expected.ino === 0n || expected.nlink !== 1n)) {
        throw new Error(`${guardLabel} requires a regular canonical leaf`);
      }
    }
    const sameLeaf = () => {
      try {
        const current = lstatSync(path, { bigint: true });
        return expected !== undefined && sameTraceFile(expected, current);
      } catch (error) {
        if (expected === undefined && (error as NodeJS.ErrnoException)?.code === "ENOENT") return true;
        throw error;
      }
    };
    const check = () => {
      if (guarded && (guarded.isCurrent() !== true || !sameLeaf() || guarded.isCurrent() !== true)) {
        throw new Error(`${guardLabel} admission or leaf changed`);
      }
    };
    const window = guarded && !expected ? emptyTraceWindow() : readTraceWindow(path, expected, guarded?.isCurrent);
    const parsed = parseTraceJournal(window);
    check();
    const prior = guarded?.kind === "presentation" && parsed.candidates.find(({ value }) => guarded.matches(value.event));
    if (prior) return prior.value.event;
    const publish = guarded ? (target: string, content: string) => {
      check();
      writeTextAtomic(target, content, { createParent: false, exclusive: expected === undefined, onBeforeReplace: check,
        ...(guarded.kind === "stop" ? { retryReplacement: false, stagingParentUnchanged: guarded.isCurrent } as const : {}) });
    } : undefined;
    const completeJournal =
      window.omittedPrefixBytes === 0 && parsed.malformedLines === 0;
    if (
      completeJournal &&
      traceAppendFits(
        { bytes: window.fileBytes, events: parsed.physicalEvents },
        appended.encodedBytes,
      )
    ) {
      if (publish) publish(path, window.content.toString("utf8") + appended.encoded);
      else writeFileSync(path, appended.encoded, { flag: "a" });
    } else {
      compactTraceJournal(path, window, parsed, appended, publish);
    }
    return appended.event;
  });
}

/** Bounded canonical observation for already admitted callers; no legacy outbox or ownership grant. */
export function observeRunTraceJournal(stateDir: string, isCurrent?: () => boolean):
  | { state: "absent"; unchanged(): boolean }
  | { state: "unavailable" }
  | { state: "observed"; read: RunTraceJournalRead; unchanged(): boolean } {
  const path = runTraceFile(stateDir);
  try { if (isCurrent && !isCurrent()) return { state: "unavailable" }; }
  catch { return { state: "unavailable" }; }
  let expected: BigIntStats;
  try { expected = lstatSync(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return { state: "unavailable" };
    const unchanged = () => {
      try {
        if (isCurrent && !isCurrent()) return false;
        try { lstatSync(path, { bigint: true }); return false; }
        catch (again) { return (again as NodeJS.ErrnoException | undefined)?.code === "ENOENT" && (!isCurrent || isCurrent()); }
      } catch { return false; }
    };
    return { state: "absent", unchanged };
  }
  if (!expected.isFile() || expected.ino === 0n || expected.nlink !== 1n) return { state: "unavailable" };
  const unchanged = () => {
    try { return (!isCurrent || isCurrent()) && sameTraceFile(expected, lstatSync(path, { bigint: true })) && (!isCurrent || isCurrent()); }
    catch { return false; }
  };
  try {
    if (!unchanged()) return { state: "unavailable" };
    const read = decodeTraceWindow(path, readTraceWindow(path, expected, isCurrent));
    return unchanged() ? { state: "observed", read, unchanged } : { state: "unavailable" };
  } catch { return { state: "unavailable" }; }
}

function decodeTraceWindow(path: string, window: TraceReadWindow): RunTraceJournalRead {
  const diagnostics: StateReadDiagnostic[] = [];
  let events: RunTraceReadEvent[] = [];
  let eventHead = 0;
  let omittedEvents = 0;
  let ordinal = window.leadingPartialLines;
  const diagnose = (message: string, line?: number): void => {
    diagnostics.push({ message, path, ...(line === undefined ? {} : { line }) });
    if (diagnostics.length > Limits.TRACE_EVENT_MAX_READ) diagnostics.shift();
  };
  const retain = (event: TraceEvent): void => {
    events.push({ event, ordinal });
    if (events.length - eventHead > Limits.TRACE_JOURNAL_MAX_EVENTS) { eventHead += 1; omittedEvents += 1; }
    if (eventHead > Limits.TRACE_JOURNAL_MAX_EVENTS) {
      events = events.slice(eventHead);
      eventHead = 0;
    }
  };
  if (window.leadingPartialLines) {
    diagnose("Omitted partial leading Trace line", 1);
  }
  let start = 0;
  while (start < window.content.length) {
    ordinal += 1;
    const newline = window.content.indexOf(0x0a, start);
    if (newline < 0) {
      diagnose("Incomplete trailing Trace line", ordinal);
      break;
    }
    try {
      retain(decodeTraceLine(window.content.subarray(start, newline)).event);
    } catch (error) {
      diagnose(error instanceof Error ? error.message : String(error), ordinal);
    }
    start = newline + 1;
  }
  return {
    diagnostics,
    events: events.slice(eventHead),
    omittedEvents,
    fileBytes: window.fileBytes,
    omittedPrefixBytes: window.omittedPrefixBytes,
    readBytes: window.readBytes,
  };
}

export function summarizeRunTraceJournal(read: RunTraceJournalRead): RunTraceSummary {
  const marker = [...read.events].reverse().map(({ event }) => markerData(event)).find(Boolean);
  const incomplete = Boolean(marker) || read.omittedPrefixBytes > 0 || read.omittedEvents > 0 || read.diagnostics.length > 0;
  return {
    history_complete: !incomplete, compacted: Boolean(marker),
    compactions_total: marker?.compactions_total ?? 0,
    dropped_events: marker?.dropped_valid_events_total ?? 0,
    dropped_bytes: marker?.dropped_bytes_total ?? read.omittedPrefixBytes,
    dropped_event_count_exact: marker?.dropped_event_count_exact ?? !incomplete,
    retained_events: read.events.length, retained_bytes: read.readBytes,
  };
}
