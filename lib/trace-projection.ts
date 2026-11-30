/**
 * Unified bounded Run Trace projection.
 * Zones: causal evidence merge, source filtering, redaction, deterministic ordering
 * Owns public Trace items; source journals and session parsing remain in their domains.
 */

import { createHash } from "node:crypto";

import type * as ControlProjection from "./control-projection.ts";
import { EXECUTION_RUNNER_STREAMS, type ExecutionRunnerStream, type ExecutionRunnerStreamMetadata } from "./execution-files.ts";
import type * as ExecutionSessions from "./execution-sessions.ts";
import * as Limits from "./limits.ts";
import { createRunRecipeEvidenceRedactor, createRunRecipeTextRedactor } from "./recipe-projection.ts";
import { classifyRunControlStatus } from "./run-evidence-policy.ts";
import type { RunArtifactObservation } from "./runs-artifacts.ts";
import type { RunOutcomeMetadata } from "./runs-outcomes.ts";
import type { RunControlRecord } from "./runs-controls.ts";
import * as RunsTrace from "./runs-trace.ts";
import * as SessionEvidence from "./session-evidence.ts";
import type { StateReadDiagnostic } from "./state-readers.ts";

export type TraceSource =
  | "lifecycle"
  | "control"
  | "process"
  | "agent"
  | "artifact"
  | "runtime";

export type TraceSourceFilter = TraceSource | "all";
export type CanonicalTraceSource = Extract<TraceSource, "lifecycle" | "runtime">;

export const TRACE_ITEM_SEQUENCE = Symbol("trace-item-sequence");
export const TRACE_ITEM_CHRONOLOGY = Symbol("trace-item-chronology");
export const TRACE_ITEM_AGENT_ANCHOR = Symbol("trace-item-agent-anchor");
export type TraceChronologyReason = "history_incomplete" | "control_history_unproven" | "metadata_unavailable" | "metadata_private" | "metadata_too_large" | "metadata_ambiguous" | "timestamp_unavailable";
export type TraceChronology = Readonly<{ basis: "recorded_observations" } & (
  { state: "available"; ordinal: number; total: number } | { state: "unavailable"; reason: TraceChronologyReason }
)>;

export interface TraceItem {
  id: string;
  ts: string;
  [TRACE_ITEM_SEQUENCE]?: number;
  [TRACE_ITEM_CHRONOLOGY]?: TraceChronology;
  [TRACE_ITEM_AGENT_ANCHOR]?: Readonly<ExecutionSessions.ExecutionChronologyEntry>;
  source: TraceSource;
  kind: string;
  summary: string;
  level?: "info" | "warning" | "error";
  detail: unknown;
}

interface OrderedTraceKey {
  item: Pick<TraceItem, "id" | "ts" | "source">;
  ordinal: number;
  sourceKey: string;
}
interface OrderedTraceItem extends OrderedTraceKey { item: TraceItem }

const LIFECYCLE_PREFIXES = ["run.", "command."];
export const TRACE_SOURCE_ROW_LIMIT = 100;
const SOURCE_RANK: Record<TraceSource, number> = {
  lifecycle: 6,
  control: 5,
  process: 4,
  agent: 3,
  artifact: 2,
  runtime: 1,
};

function redact(value: unknown): unknown {
  return SessionEvidence.redactSessionEvidenceValue(value);
}

function sourceForEvent(event: RunsTrace.TraceEvent): TraceSource {
  return LIFECYCLE_PREFIXES.some((prefix) => event.kind.startsWith(prefix))
    ? "lifecycle"
    : "runtime";
}

function ordered(
  item: TraceItem,
  sourceKey: string,
  ordinal: number,
  sequence = ordinal,
): OrderedTraceItem {
  Object.defineProperty(item, TRACE_ITEM_SEQUENCE, { value: sequence });
  return { item, ordinal, sourceKey };
}

function compareTraceRankIdentity(left: OrderedTraceKey, right: OrderedTraceKey): number {
  return SOURCE_RANK[right.item.source] - SOURCE_RANK[left.item.source] || right.item.id.localeCompare(left.item.id);
}

function compareTraceItems(left: OrderedTraceKey, right: OrderedTraceKey): number {
  const timestamp = right.item.ts.localeCompare(left.item.ts);
  if (timestamp) return timestamp;
  if (left.sourceKey === right.sourceKey) {
    const ordinal = right.ordinal - left.ordinal;
    if (ordinal) return ordinal;
  }
  return compareTraceRankIdentity(left, right);
}

/** Prove the sorted order respects every equal-time pair, not just the pairs visited by Array.sort. */
function hasStrictChronologyOrder(entries: readonly OrderedTraceKey[]): boolean {
  // Source keys are closed compiler groups. Keep one ordinal and worst rank/id witness per group.
  const seen = new Map<string, { last: OrderedTraceKey; weakest: OrderedTraceKey }>();
  let timestamp: string | undefined;
  for (const entry of entries) {
    if (entry.item.ts !== timestamp) { timestamp = entry.item.ts; seen.clear(); }
    const previous = seen.get(entry.sourceKey);
    if (previous && previous.last.ordinal <= entry.ordinal) return false;
    for (const [key, { weakest }] of seen) {
      if (key !== entry.sourceKey && compareTraceRankIdentity(weakest, entry) >= 0) return false;
    }
    seen.set(entry.sourceKey, { last: entry,
      weakest: previous && compareTraceRankIdentity(previous.weakest, entry) > 0 ? previous.weakest : entry });
  }
  return true;
}

// Read-local metadata only; availability is not an original-history, issuer or work capability.
class TraceChronologyBuilder {
  private entries: OrderedTraceKey[] = [];
  private bytes = 2;
  private reason?: TraceChronologyReason;
  private readonly metadataUnredacted?: (fields: object) => boolean;
  constructor(metadataUnredacted?: (fields: object) => boolean) { this.metadataUnredacted = metadataUnredacted; }
  unavailable(reason: TraceChronologyReason): void { this.reason ??= reason; this.entries.length = 0; }
  checkFields(fields: object): void {
    if (!this.reason && this.metadataUnredacted) {
      try { if (!this.metadataUnredacted(fields)) this.unavailable("metadata_private"); }
      catch { this.unavailable("metadata_unavailable"); }
    }
  }
  add(item: Pick<TraceItem, "id" | "ts" | "source">, sourceKey: string, ordinal: number): void {
    if (this.reason) return;
    if (typeof item.id !== "string" || !item.id) { this.unavailable("metadata_unavailable"); return; }
    const projected = redact([item.id, item.ts]) as unknown[];
    if (projected[0] !== item.id || projected[1] !== item.ts) { this.unavailable("metadata_private"); return; }
    if (typeof item.ts !== "string" || item.ts.length !== 24 || !Number.isFinite(Date.parse(item.ts)) || new Date(item.ts).toISOString() !== item.ts) {
      this.unavailable("timestamp_unavailable"); return;
    }
    const entry = { item: { id: item.id, ts: item.ts, source: item.source }, sourceKey, ordinal };
    this.bytes += Buffer.byteLength(JSON.stringify(entry)) + Number(this.entries.length > 0);
    if (this.bytes > Limits.TRACE_JOURNAL_MAX_BYTES) { this.unavailable("metadata_too_large"); return; }
    this.entries.push(entry);
  }
  finish(items: OrderedTraceItem[]): void {
    const ranks = new Map<string, { key: OrderedTraceKey; ordinal: number }>();
    if (!this.reason) {
      this.entries.sort(compareTraceItems);
      if (!hasStrictChronologyOrder(this.entries)) this.unavailable("metadata_ambiguous");
      for (const [index, key] of this.entries.entries()) {
        if (ranks.has(key.item.id)) { this.unavailable("metadata_ambiguous"); break; }
        ranks.set(key.item.id, { key, ordinal: this.entries.length - index });
      }
    }
    if (!this.reason && items.some(({ item, sourceKey }) => {
      const entry = ranks.get(item.id);
      return !entry || entry.key.sourceKey !== sourceKey || entry.key.item.ts !== item.ts || entry.key.item.source !== item.source;
    })) this.unavailable("metadata_unavailable");
    // The legacy same-source ordinal/cross-source rank tie rule is not always a total order.
    if (!this.reason) for (const source of ["all", ...Object.keys(SOURCE_RANK)]) {
      let previous = Infinity;
      const view = items.filter(({ item }) => source === "all" || item.source === source).sort(compareTraceItems);
      if (view.some(({ item }) => { const rank = ranks.get(item.id)!.ordinal; const mismatch = rank >= previous; previous = rank; return mismatch; })) {
        this.unavailable("metadata_ambiguous"); break;
      }
    }
    for (const { item } of items) Object.defineProperty(item, TRACE_ITEM_CHRONOLOGY, { value: Object.freeze(this.reason
      ? { state: "unavailable", basis: "recorded_observations", reason: this.reason }
      : { state: "available", basis: "recorded_observations", ordinal: ranks.get(item.id)!.ordinal, total: ranks.size }) });
  }
}

function latestControlTimestamp(control: RunControlRecord): string {
  return (
    control.failed_at ??
    control.handled_at ??
    control.claimed_at ??
    control.delivered_at ??
    control.queued_at
  );
}

function diagnosticItems(diagnostics: StateReadDiagnostic[]): TraceItem[] {
  return diagnostics.slice(-TRACE_SOURCE_ROW_LIMIT).map((diagnostic, index) => ({
    id: `diagnostic:${diagnostic.path}:${diagnostic.line ?? 0}:${index}`,
    ts: new Date(0).toISOString(),
    source: "runtime",
    kind: "state.read_error",
    summary: "Malformed or unreadable Run evidence",
    level: "warning",
    detail: redact(diagnostic),
  }));
}

function traceEventItems(read: RunsTrace.RunTraceJournalRead, recipe?: Record<string, unknown>,
  projectEvidence: (value: unknown) => unknown = recipe ? createRunRecipeEvidenceRedactor(recipe) : redact,
  chronology?: TraceChronologyBuilder, source?: CanonicalTraceSource): OrderedTraceItem[] {
  const summary = RunsTrace.summarizeRunTraceJournal(read);
  if (!summary.history_complete) chronology?.unavailable("history_incomplete");
  if (chronology) for (const { event, ordinal } of read.events) {
    if (redact(event.kind) !== event.kind) chronology.unavailable("metadata_private");
    chronology.checkFields({ id: event.id, ts: event.ts, kind: event.kind });
    chronology.add({ id: event.id, ts: event.ts, source: sourceForEvent(event) }, "trace", ordinal);
  }
  const sequenceOffset = summary.dropped_events + Math.max(0, summary.compactions_total - 1);
  const retained = read.events.slice(-TRACE_SOURCE_ROW_LIMIT);
  const projected = (source ? retained.filter(({ event }) => sourceForEvent(event) === source) : retained).map(({ event, ordinal }) => ordered({
    id: event.id,
    ts: event.ts,
    source: sourceForEvent(event),
    kind: event.kind,
    summary: projectEvidence(event.summary ?? event.kind) as string,
    ...(event.level ? { level: event.level } : {}),
    detail: projectEvidence({
      ...(event.attention ? { attention: event.attention } : {}),
      ...(event.data !== undefined ? { data: event.data } : {}),
    }),
  }, "trace", ordinal, sequenceOffset + Math.max(0, ordinal - 1)));
  // Scoped canonical rows are recorded events only. The caller reports completeness from the entire checked journal.
  if (source) return projected;
  const diagnostics = diagnosticItems(read.diagnostics).map((item, index) =>
    ordered(item, "trace", read.events.length + index + 1)
  );
  const hasMarker = read.events.some(
    ({ event }) => event.kind === "runtime.trace_compacted",
  );
  if (read.omittedPrefixBytes > 0 && !hasMarker) {
    diagnostics.push(ordered({
      id: "runtime:trace-history-incomplete",
      ts: new Date(0).toISOString(),
      source: "runtime",
      kind: "runtime.trace_history_incomplete",
      summary: "Trace history is incomplete",
      level: "warning",
      detail: {
        omitted_prefix_bytes: read.omittedPrefixBytes,
        read_bytes: read.readBytes,
        retained_events: read.events.length,
      },
    }, "trace", 0));
  }
  return [...projected, ...diagnostics];
}

function controlTraceItem(value: ControlProjection.ProjectedRunControl, index: number): OrderedTraceItem {
  return ordered({
    id: `control:${value.id}`,
    ts: latestControlTimestamp(value),
    source: "control",
    kind: `control.${value.status}`,
    summary: `${value.action} ${value.status}`,
    ...(value.status === "failed" ? { level: "error" as const } : {}),
    detail: value,
  }, "control", index + 1, index);
}

function agentIdentity(commandId: string, sessionFile: string, index: number,
  admitted: ExecutionSessions.ExecutionChronologyEntry["identity"]): string {
  const namespace = redact([commandId, sessionFile]) as unknown[];
  const identity = namespace[0] === commandId && namespace[1] === sessionFile ? admitted : undefined;
  const basis = identity?.basis ?? "legacy";
  const key = createHash("sha256").update(JSON.stringify([
    "agent-turn-v1", ...namespace, identity ?? { basis, ordinal: index },
  ])).digest("hex");
  return `agent:${basis}:${key}`;
}

function addAgentChronology(chronology: TraceChronologyBuilder | undefined, metadata: ExecutionSessions.ExecutionChronology | undefined): void {
  if (!chronology) return;
  if (metadata?.state !== "available") { chronology.unavailable("metadata_unavailable"); return; }
  for (const entry of metadata.entries) {
    const id = agentIdentity(entry.commandId, entry.sessionFile, entry.ordinal, entry.identity);
    if (!id.startsWith("agent:entry:")) { chronology.unavailable("metadata_unavailable"); return; }
    chronology.add({ id, ts: entry.timestamp, source: "agent" }, "agent", entry.ordinal);
  }
}

function processTraceItem(stream: ExecutionRunnerStream, bytes: number, ts: string, detail: unknown): OrderedTraceItem {
  return ordered({
    id: `process:${stream}`,
    ts,
    source: "process",
    kind: `process.${stream}`,
    summary: `${stream} (${bytes} bytes)`,
    ...(stream === "stderr" ? { level: "warning" as const } : {}),
    detail,
  }, `process:${stream}`, 1, EXECUTION_RUNNER_STREAMS.indexOf(stream));
}

/** Explicit Inspector preview from checked input. This per-read policy is not original-producer privacy. */
export function projectRunnerTracePreview(text: string, metadata: Record<string, unknown>) {
  const projected = createRunRecipeTextRedactor(metadata)(text);
  if (Buffer.from(projected).toString("utf8") !== projected) return undefined;
  let start = Math.max(0, projected.length - Limits.SESSION_EVIDENCE_TEXT_CHARS);
  let lines = 0;
  for (let i = projected.length - (projected.endsWith("\n") ? 2 : 1); i >= start; i--) {
    if (projected[i] === "\n" && ++lines >= Limits.DEFAULT_INSPECT_LINES) { start = i + 1; break; }
  }
  if (start > 0 && (/^[\uDC00-\uDFFF]$/u.test(projected[start] ?? "") ||
    (projected[start] === "\n" && projected[start - 1] === "\r"))) start++;
  let omitted = 0;
  for (let i = 0; i < start; i++, omitted++) if (projected.codePointAt(i)! > 0xffff) i++;
  return Object.freeze({ state: "available" as const, tail: projected.slice(start), privacy_basis: "observed_run_metadata" as const,
    capture_completeness: "not_asserted" as const, ...(omitted ? { omitted_chars: omitted } : {}) });
}

function resultTraceItem(input: { ts: string; failed: boolean; detail: unknown; summary?: string }): OrderedTraceItem {
  const { ts, failed, detail } = input;
  return ordered({
    id: "process:result",
    ts,
    source: "process",
    kind: failed ? "process.failed" : "process.result",
    summary: input.summary ?? (failed ? "Run process failed" : "Run process completed"),
    ...(failed ? { level: "error" as const } : {}),
    detail,
  }, "process:result", 1, 2);
}

function artifactTraceItem(artifact: RunArtifactObservation, index: number): OrderedTraceItem {
  const exists = artifact.availability === "available";
  return ordered({
    id: `artifact:${artifact.name}`,
    ts: artifact.modified_at ?? new Date(0).toISOString(),
    source: "artifact",
    kind: `artifact.${artifact.availability}`,
    summary: `${artifact.name}: ${artifact.availability}`,
    ...(artifact.required && !exists ? { level: "warning" as const } : {}),
    detail: {
      ...(artifact.availability !== "unavailable" ? { exists } : {}),
      availability: artifact.availability, path: artifact.path,
      ...(artifact.required !== undefined ? { required: artifact.required } : {}),
      ...(artifact.bytes_total !== undefined ? { size: artifact.bytes_total } : {}),
      ...(artifact.reason ? { reason: artifact.reason } : {}),
      ...(artifact.modified_at ? { modified_at: artifact.modified_at } : {}),
      body: "not_read", production: "not_asserted",
    },
  }, "artifact", index + 1, index);
}

function selectTraceDisplay(entries: OrderedTraceItem[], limit?: number): TraceItem[] {
  return entries.sort(compareTraceItems).slice(0, Math.max(1, Math.min(limit ?? 100, 200))).map(({ item }) => item);
}

export type SelectedTraceChronology = Readonly<
  | { state: "covered"; metadataUnredacted(fields: object): boolean }
  | { state: "unavailable"; reason: TraceChronologyReason }
>;

/** Data-only join. A separate caller-owned coverage observation is required to attempt ranking. */
export function projectSelectedRunTrace({ journal, control, result, streams, agents, artifacts, chronology }: {
  journal?: RunsTrace.RunTraceJournalRead;
  control?: Readonly<{ parsedCount: number; rows: readonly Readonly<{ value: ControlProjection.ProjectedRunControl; parsedIndex: number }>[] }>;
  result?: RunOutcomeMetadata;
  streams?: Readonly<Partial<Record<ExecutionRunnerStream, ExecutionRunnerStreamMetadata>>>;
  agents?: Readonly<{ turns: readonly Readonly<ExecutionSessions.ExecutionChronologyEntry>[]; chronology?: ExecutionSessions.ExecutionChronology }>;
  artifacts?: readonly Readonly<{ artifact: RunArtifactObservation; index: number }>[];
  chronology?: SelectedTraceChronology;
}): TraceItem[] {
  const ranks = chronology && new TraceChronologyBuilder(chronology.state === "covered" ? chronology.metadataUnredacted : undefined);
  if (chronology?.state === "unavailable") ranks?.unavailable(chronology.reason);
  const entries = journal ? traceEventItems(journal, undefined, undefined, ranks) : [];
  const addSnapshot = (entry: OrderedTraceItem, selected: object) => {
    ranks?.checkFields(selected);
    ranks?.add(entry.item, entry.sourceKey, entry.ordinal);
    entries.push(entry);
  };
  if (control) {
    if (ranks) {
      if (control.rows.length !== control.parsedCount) ranks.unavailable("metadata_unavailable");
      if (control.rows.filter(({ value }) => classifyRunControlStatus(value.status) === "terminal").length >= Limits.RUN_CONTROL_TERMINAL_LIMIT) {
        ranks.unavailable("control_history_unproven");
      }
    }
    for (const { value, parsedIndex } of control.rows) {
      if (ranks) {
        const ts = latestControlTimestamp(value);
        ranks.checkFields({ id: value.id, ts });
        ranks.add({ id: `control:${value.id}`, ts, source: "control" }, "control", parsedIndex + 1);
      }
      if (parsedIndex >= control.parsedCount - TRACE_SOURCE_ROW_LIMIT) entries.push(controlTraceItem(value, parsedIndex));
    }
  }
  if (result) addSnapshot(resultTraceItem({ ts: result.recorded_at, failed: result.code !== 0, detail: result,
    summary: `Natural Run result accepted: ${result.terminal_status}` }), { ts: result.recorded_at });
  if (streams) for (const stream of EXECUTION_RUNNER_STREAMS) {
    const file = streams[stream];
    if (file && file.bytes_total > 0) addSnapshot(processTraceItem(stream, file.bytes_total, file.modified_at,
      { bytes: file.bytes_total, path: `${stream}.txt`, modified_at: file.modified_at, text: "not_read" }), { ts: file.modified_at });
  }
  if (agents) {
    addAgentChronology(ranks, agents.chronology);
    for (const turn of agents.turns.slice(-TRACE_SOURCE_ROW_LIMIT)) {
      const entry = ordered({ id: agentIdentity(turn.commandId, turn.sessionFile, turn.ordinal, turn.identity),
        ts: turn.timestamp, source: "agent", kind: "agent.turn", summary: "Recorded agent turn",
        detail: { command_id: turn.commandId, content_scope: "recorded_turn_metadata", text: "not_included" },
      }, "agent", turn.ordinal);
      Object.defineProperty(entry.item, TRACE_ITEM_AGENT_ANCHOR, { value: turn });
      entries.push(entry);
    }
  }
  if (artifacts) for (const { artifact, index } of artifacts) {
    if (!artifact.modified_at) ranks?.unavailable("timestamp_unavailable");
    addSnapshot(artifactTraceItem(artifact, index), { ts: artifact.modified_at });
  }
  ranks?.finish(entries);
  return selectTraceDisplay(entries);
}

/** Data-only canonical-journal projection; captured Recipe context supplies privacy, never lifecycle/work authority. */
export function projectRunTraceJournal(
  read: RunsTrace.RunTraceJournalRead,
  options: { limit?: number; recipe?: Record<string, unknown>; redactEvidence?: (value: unknown) => unknown; source?: CanonicalTraceSource } = {},
): TraceItem[] {
  return selectTraceDisplay(traceEventItems(read, options.recipe, options.redactEvidence, undefined, options.source), options.limit);
}
