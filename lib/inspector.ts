/**
 * Actor Inspector owned-Run evidence and actions.
 * Zones: owned inventory, captured Recipe reads, exact-session/generation action fencing
 * Owns Inspector domain operations; command/overlay wiring and lifecycle actuation stay in adapters.
 */

import { readdirSync } from "node:fs";
import * as path from "node:path";

import { projectRunControl } from "./control-projection.ts";
import { observeExecutionFileMeasurement, observeExecutionRunnerStream, type ExecutionFileMeasurement, type ExecutionRunnerStream, type ExecutionRunnerStreamObservation, type ExecutionTextReading } from "./execution-files.ts";
import { EXECUTION_CHRONOLOGY, observeRecordedExecutionAgents, type RecordedAgentTurnReading } from "./execution-sessions.ts";
import { DEFAULT_INSPECT_LINES, RUN_RECORD_READ_MAX_BYTES } from "./limits.ts";
import { normalizeControlInput } from "./control.ts";
import { controlInputMismatch, normalizeRecipeControl, readControlInputs, type ControlInputMode, type ControlInputs } from "./recipe-control.ts";
import { createContextIdentityPrivacyCheck, createRunRecipeBodyRedactor, createRunRecipeTextRedactor, projectRunRecipe, type RunRecipeView } from "./recipe-projection.ts";
import { computeRunControlCapacity, runControlStatusTimestamp } from "./run-evidence-policy.ts";
import { describeRunArtifactReferences, isRunStepFile, observeCheckedRunArtifactReference, shadowsCanonicalRunFile, type RunArtifactObservation } from "./runs-artifacts.ts";
import type { DirectRunStopTarget } from "./runs-control.ts";
import { observeRunControlEndpoint, type RunControlEndpoint } from "./runs-control-delivery.ts";
import { observeRunControlJournal, type RunControlRecord } from "./runs-controls.ts";
import { discoverDirectRunSessionDirs, observeNamedDirectRunSlot } from "./runs-index.ts";
import { observeBoundRunResult, observeRunOutcomeMetadata, RUN_OUTCOME_PROTOCOL } from "./runs-outcomes.ts";
import { classifyRunInterruption, projectObservedRunStatus, type AsyncRunStatus } from "./runs-status.ts";
import { observeRunTraceJournal, summarizeRunTraceJournal, type RunTraceSummary } from "./runs-trace.ts";
import { classifyRuntimeControl, runtimeControlRecordDiagnostic, type RuntimeTriageRun } from "./runtime-triage.ts";
import { observeOptionalStateJson, observeStateJson, readJsonFileResilient, type JsonlReadResult } from "./state-readers.ts";
import { formatMarkdownField } from "./tools-response.ts";
import { projectRunnerTracePreview, projectRunTraceJournal, projectSelectedRunTrace, TRACE_ITEM_AGENT_ANCHOR, TRACE_SOURCE_ROW_LIMIT, type CanonicalTraceSource, type SelectedTraceChronology, type TraceItem } from "./trace-projection.ts";

export interface ActorInspectorRunItem {
  run: string;
  runInstanceId?: string;
  status: string;
  updatedAt?: string;
}

function readInspectorRunItem(run: string, stateDir: string, runInstanceId: unknown,
  options: { maxBytes: number; strictUtf8: true }): ActorInspectorRunItem {
  const steps = readJsonFileResilient<Record<string, unknown>>(path.join(stateDir, "steps.json"), {}, options).value;
  const result = readJsonFileResilient<Record<string, unknown>>(path.join(stateDir, "result.json"), {}, options).value;
  return {
    run,
    ...(typeof runInstanceId === "string" ? { runInstanceId } : {}),
    status: String(steps.status ?? (Object.keys(result).length ? "terminal" : "unknown")),
    ...(typeof steps.updated_at === "string" ? { updatedAt: steps.updated_at }
      : typeof result.completedAt === "string" ? { updatedAt: result.completedAt } : {}),
  };
}

function compareInspectorRuns(left: ActorInspectorRunItem, right: ActorInspectorRunItem): number {
  return String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")) || right.run.localeCompare(left.run);
}

type InspectorControlDiagnostic = { reason: string; line?: number };
const CONTROL_TIMESTAMP_FIELDS = ["queued_at", "delivered_at", "claimed_at", "handled_at", "failed_at"] as const;

type ControlRunObservation = Readonly<RuntimeTriageRun | Omit<RuntimeTriageRun, "status">>;

function selectInspectorControlRows(run: ControlRunObservation, journal: JsonlReadResult<unknown>,
  initialDiagnostics: readonly InspectorControlDiagnostic[] = []) {
  const diagnostics = [...initialDiagnostics, ...journal.diagnostics.map(item => item.line === undefined
    ? { reason: "unreadable_control_journal" } : { reason: "invalid_control_json", line: item.line })];
  const timed = "status" in run ? { run, now: Date.now() } : undefined;
  const ids = new Map<string, number>();
  for (const value of journal.records) {
    if (value && typeof value === "object" && typeof (value as Record<string, unknown>).id === "string") {
      const id = (value as Record<string, unknown>).id as string;
      ids.set(id, (ids.get(id) ?? 0) + 1);
    }
  }
  const accepted: Array<{ id: string; value: ReturnType<typeof projectRunControl>; age: number; reason?: string; parsedIndex: number }> = [];
  for (const [parsedIndex, value] of journal.records.entries()) {
    const classification = timed && classifyRuntimeControl(timed.run, value, timed.now);
    const diagnostic = timed ? classification?.diagnostic?.reason : runtimeControlRecordDiagnostic(value);
    if (diagnostic) { diagnostics.push({ reason: diagnostic }); continue; }
    const record = value as RunControlRecord;
    if (record.run_instance_id !== run.runInstanceId) { diagnostics.push({ reason: "foreign_generation" }); continue; }
    if (ids.get(record.id) !== 1) { diagnostics.push({ reason: "duplicate_control_id" }); continue; }
    if (CONTROL_TIMESTAMP_FIELDS.some(field => {
      const timestamp = (record as unknown as Record<string, unknown>)[field];
      return (field === "queued_at" || timestamp !== undefined) && (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp)));
    })) {
      diagnostics.push({ reason: "invalid_record_timestamp" }); continue;
    }
    accepted.push({ id: record.id, value: projectRunControl(record), parsedIndex,
      age: timed ? Math.max(0, timed.now - Date.parse(runControlStatusTimestamp(record as unknown as Record<string, unknown>, record.status) as string)) : 0,
      reason: classification?.stale?.reason });
  }
  return { diagnostics, accepted };
}

/** Shared Inspector overview selection; capacity and the parsed-record suffix remain independent. */
function projectActorInspectorControls(run: ControlRunObservation, journal: JsonlReadResult<unknown>,
  initialDiagnostics: readonly InspectorControlDiagnostic[]) {
  const { diagnostics, accepted } = selectInspectorControlRows(run, journal, initialDiagnostics);
  const capacity = computeRunControlCapacity(journal.records);
  return { diagnostics, capacity, rows: accepted.filter(row => row.parsedIndex >= journal.records.length - 20).reverse(),
    stalePending: accepted.filter(row => row.reason).length };
}

type InspectorServiceReadiness =
  | Readonly<{ state: "listener_open_recorded"; at: string }>
  | Readonly<{ state: "not_applicable" | "unconfirmed" | "unavailable" }>;

export type InspectorActionResult = "rejected" | "delivered" | "unconfirmed";
export type InspectorActionTicket = Readonly<{
  action: string;
  inputMode: ControlInputMode;
  confirm(input?: unknown): Promise<InspectorActionResult>;
}>;
export type InspectorControlPort = (stateDir: string,
  request: { action: string; input?: unknown; run_instance_id: string },
  options: { ownerId: string; declared: { run: string; inputMode: ControlInputMode; selectionCurrent(): boolean } },
) => Promise<Record<string, unknown>>;

type DirectActorInspectorControl = Readonly<{
  interactive?: Readonly<ControlInputs>;
  prepareAction?(action: string): InspectorActionTicket | undefined;
  actions: readonly string[];
  readiness: InspectorServiceReadiness;
  endpoint: Readonly<{ state: "absent" | "unavailable" } | { state: "recorded"; value: Readonly<RunControlEndpoint> }>;
  journal: Readonly<{ state: "absent" | "observed"; bytes: number | null; retained: number; partial: boolean }>;
  diagnostics: readonly InspectorControlDiagnostic[];
  requests: readonly Omit<ReturnType<typeof projectActorInspectorControls>["rows"][number], "id" | "parsedIndex">[];
  capacity: ReturnType<typeof computeRunControlCapacity>;
  stalePending: number;
}>;

type DirectTraceMissingSource = Readonly<{ state: "absent" | "unavailable" }>;
type DirectTraceStreamCoverage = DirectTraceMissingSource | Readonly<{ state: "observed"; bytes_total: number; shown: boolean }>;
type DirectTraceArtifactCoverage = DirectTraceMissingSource | Readonly<{ state: "observed"; declared: number; omitted: number }>;
const TRACE_ARTIFACT_REFERENCE_MAX_BYTES = 16 * 1024;
type DirectTraceArtifactSnapshot = DirectTraceMissingSource |
  Readonly<{ state: "observed"; declared: number; rows: readonly { artifact: RunArtifactObservation; index: number }[] }>;

function observeDirectTraceArtifacts(stateDir: string, metadata: { value: Record<string, unknown>; unchanged(): boolean } | undefined,
  isCurrent: () => boolean, getPrivacy: () => ReturnType<typeof createContextIdentityPrivacyCheck> | undefined): () => DirectTraceArtifactSnapshot {
  const unavailable = () => ({ state: "unavailable" as const });
  if (!metadata || !isCurrent() || !metadata.unchanged()) return unavailable;
  const { artifacts, cwd } = metadata.value;
  if (artifacts === undefined) return () => metadata.unchanged() ? { state: "absent" } : unavailable();
  try {
    const described = describeRunArtifactReferences(artifacts, cwd);
    if (described.state !== "available") return unavailable;
    const privacy = described.references.length ? getPrivacy() : undefined;
    if (described.references.length && !privacy) return unavailable;
    const picks: Array<{ read(): RunArtifactObservation; index: number }> = [];
    for (const [index, ref] of described.references.slice(0, TRACE_SOURCE_ROW_LIMIT).entries()) {
      if (!isCurrent() || !metadata.unchanged()) return unavailable;
      // No partial paths or private reference probes, including a sensitive captured cwd prefix.
      if (![ref.name, ref.path].every(value => value.isWellFormed() && Buffer.byteLength(value) <= TRACE_ARTIFACT_REFERENCE_MAX_BYTES) ||
        !privacy?.({ name: ref.name, path: ref.path }) || shadowsCanonicalRunFile(ref.path, stateDir, stateDir)) continue;
      picks.push({ read: observeCheckedRunArtifactReference(ref), index });
    }
    return () => {
      if (!metadata.unchanged()) return unavailable();
      const rows = picks.map(({ read, index }) => ({ artifact: read(), index }));
      return metadata.unchanged() ? { state: "observed", declared: described.references.length, rows } : unavailable();
    };
  } catch { return unavailable; }
}
type DirectTracePreviewFailure = Readonly<{ state: "unavailable"; reason: "metadata_unavailable" | "privacy_unavailable" |
  Extract<ExecutionTextReading, { availability: "unavailable" }>["reason"] }>;
type DirectActorInspectorTrace = Readonly<{
  scope: "selected_sources";
  journal: DirectTraceMissingSource | Readonly<{ state: "observed"; summary: Readonly<RunTraceSummary> }>;
  control: DirectTraceMissingSource | Readonly<{ state: "observed"; parsed_records: number; omitted_records: number; diagnostics: number }>;
  result: DirectTraceMissingSource | Readonly<{ state: "observed"; shown: boolean }>;
  streams: Readonly<Record<ExecutionRunnerStream, DirectTraceStreamCoverage>>;
  agents: DirectTraceMissingSource | Readonly<{ state: "observed"; recorded_files: number; omitted_files: number; observed_turns: number; omitted_turns: number }>;
  artifacts: DirectTraceArtifactCoverage;
  items: readonly TraceItem[];
  readStreamPreview(item: Readonly<TraceItem>): ReturnType<typeof projectRunnerTracePreview> | DirectTracePreviewFailure;
  readAgentDetail(item: Readonly<TraceItem>): RecordedAgentTurnReading | undefined;
}>;

/** Internal stop consumer: enforce the original selection under lifecycle and immediately before effects. */
export type DirectActorInspectorKillPort = (target: DirectRunStopTarget) => Record<string, unknown>;

type DirectActorInspectorKillConfirmation = Readonly<{
  run: string;
  runInstanceId: string;
  status: "running";
  confirm(): ActorInspectorKillResult;
}>;

export interface DirectActorInspectorAccess {
  isCurrent(): boolean;
  observeList(): DirectActorInspectorList;
}

type StatusStep = Readonly<{ id: string; label?: string; exit_code?: number }>;
type StatusExecution = Readonly<{ state: "absent" | "unavailable" }> | Readonly<{
  state: "observed";
  current_steps: readonly StatusStep[] | "unavailable";
  omitted_current_steps?: number;
  failed_steps?: readonly StatusStep[];
  omitted_failed_steps?: number;
  reported_failures?: number;
  failure_reason?: string;
  failure_message?: string;
}>;
type DirectActorInspectorProgress = Readonly<{
  duration: Readonly<{ state: "unavailable" } | { state: "observed"; basis: "launch_to_observed_wall_time" | "launch_to_recorded_completion"; ms: number }>;
  execution: StatusExecution;
  failure_exit_code?: number;
}>;

export interface DirectActorInspectorList {
  readonly items: readonly Readonly<ActorInspectorRunItem>[];
  has(item: Readonly<ActorInspectorRunItem>): boolean;
  readProgress(item: Readonly<ActorInspectorRunItem>): DirectActorInspectorProgress | undefined;
  readRecipe(item: Readonly<ActorInspectorRunItem>): RunRecipeView | undefined;
  readTrace(item: Readonly<ActorInspectorRunItem>): DirectActorInspectorTrace | undefined;
  readControl(item: Readonly<ActorInspectorRunItem>): DirectActorInspectorControl | undefined;
  prepareKill(item: Readonly<ActorInspectorRunItem>): DirectActorInspectorKillConfirmation | undefined;
}

const EMPTY_DIRECT_INSPECTOR_LIST: DirectActorInspectorList = Object.freeze({
  items: Object.freeze([]), has: () => false, readProgress: () => undefined, readRecipe: () => undefined, readTrace: () => undefined,
  readControl: () => undefined, prepareKill: () => undefined,
});

type BoundDirectRun = {
  row: Readonly<{ run: string; state_dir: string; run_instance_id: string }>;
  unchanged(): boolean;
};

function readBoundDirectRunMetadata({ row, unchanged }: BoundDirectRun, ownerId: string) {
  const source = observeStateJson(path.join(row.state_dir, "run.json"), RUN_RECORD_READ_MAX_BYTES, { requireSingleLink: true });
  if (!unchanged() || !source.unchanged()) return undefined;
  const value = source.value as Record<string, unknown> | null;
  return value && typeof value === "object" && !Array.isArray(value) && value.run === row.run && value.ownerId === ownerId &&
    value.run_instance_id === row.run_instance_id && value.state_dir === row.state_dir ? { value, unchanged: source.unchanged } : undefined;
}

function readBoundDirectRunRecipe(entry: BoundDirectRun, ownerId: string, current: () => boolean): RunRecipeView | undefined {
  try {
    const source = readBoundDirectRunMetadata(entry, ownerId);
    if (!source) return undefined;
    const recipe = projectRunRecipe(source.value);
    return current() === true && entry.unchanged() && source.unchanged() ? recipe : undefined;
  } catch { entry.unchanged(); return undefined; }
}

export type DirectRunEvidenceRequest = Readonly<{ view: "recipe" | "control" } |
  { view: "trace"; source?: CanonicalTraceSource; limit?: number }>;

/** Kernel-only dispatch after SDK admission. Select one exact slot and read only the requested role. */
export function readNamedDirectRunEvidence(root: string, ownerId: string, run: string, current: () => boolean,
  request: Readonly<{ view: "recipe" }>): RunRecipeView | undefined;
export function readNamedDirectRunEvidence(root: string, ownerId: string, run: string, current: () => boolean,
  request: Readonly<{ view: "control" }>): NamedDirectRunControl | undefined;
export function readNamedDirectRunEvidence(root: string, ownerId: string, run: string, current: () => boolean,
  request: Extract<DirectRunEvidenceRequest, { view: "trace" }>): NamedDirectRunTrace | undefined;
export function readNamedDirectRunEvidence(root: string, ownerId: string, run: string, current: () => boolean,
  request: DirectRunEvidenceRequest): RunRecipeView | NamedDirectRunTrace | NamedDirectRunControl | undefined;
export function readNamedDirectRunEvidence(root: string, ownerId: string, run: string, current: () => boolean,
  request: DirectRunEvidenceRequest): RunRecipeView | NamedDirectRunTrace | NamedDirectRunControl | undefined {
  const view = request?.view;
  if (view !== "recipe" && view !== "trace" && view !== "control") return undefined;
  const { source, limit = DEFAULT_INSPECT_LINES } = view === "trace" ? request : { source: undefined, limit: undefined };
  if (view === "trace" && ((source !== undefined && source !== "lifecycle" && source !== "runtime") || !Number.isSafeInteger(limit) || limit < 1)) return undefined;
  try {
    const row = observeNamedDirectRunSlot(root, ownerId, run, current);
    if (!row) return undefined;
    const entry = { row, unchanged: row.unchanged };
    if (view === "recipe") return readBoundDirectRunRecipe(entry, ownerId, current);
    return view === "control" ? readBoundDirectRunControl(entry, ownerId, current) : readBoundDirectRunTrace(entry, ownerId, current, source, limit);
  } catch { return undefined; }
}

export type NamedDirectRunTrace = Readonly<{ scope: "canonical_journal" } &
  ({ source: CanonicalTraceSource; sources?: never } | { source?: never; sources: readonly CanonicalTraceSource[] }) & (
  { state: "absent" | "unavailable" } |
  { state: "observed"; summary: Readonly<RunTraceSummary>; items: readonly Readonly<TraceItem>[]; omitted_private_rows: number }
)>;

function projectNamedDirectRunTrace(meta: Record<string, unknown>, journal: ReturnType<typeof observeRunTraceJournal>,
  safe: ReturnType<typeof createContextIdentityPrivacyCheck>, source: CanonicalTraceSource | undefined, limit: number | undefined): NamedDirectRunTrace {
  const selected = { scope: "canonical_journal" as const,
    ...(source ? { source } : { sources: Object.freeze(["lifecycle", "runtime"] as const) }) };
  if (journal.state !== "observed") return Object.freeze({ ...selected, state: journal.state });
  const projected = projectRunTraceJournal(journal.read, { source, limit, redactEvidence: createRunRecipeBodyRedactor(meta) });
  const items = projected.filter(({ id, ts, kind }) => safe({ id, ts, kind })).map(item => Object.freeze(item));
  return Object.freeze({ ...selected, state: "observed", summary: Object.freeze(summarizeRunTraceJournal(journal.read)),
    items: Object.freeze(items), omitted_private_rows: projected.length - items.length });
}

/** Isolated journal only: no alternate history, body follow, lifecycle sampling or original-producer view. */
function readBoundDirectRunTrace(entry: BoundDirectRun, ownerId: string, current: () => boolean,
  source: CanonicalTraceSource | undefined, limit: number | undefined): NamedDirectRunTrace | undefined {
  try {
    const meta = readBoundDirectRunMetadata(entry, ownerId);
    if (!meta) return undefined;
    const safe = createContextIdentityPrivacyCheck(meta.value);
    if (!safe({ run: entry.row.run, ownerId, run_instance_id: entry.row.run_instance_id })) return undefined;
    const unchanged = () => entry.unchanged() && meta.unchanged();
    if (current() !== true || !unchanged()) return undefined;
    const journal = observeRunTraceJournal(entry.row.state_dir, unchanged);
    const projected = projectNamedDirectRunTrace(meta.value, journal, safe, source, limit);
    return current() === true && unchanged() && (journal.state === "unavailable" || journal.unchanged()) ? projected : undefined;
  } catch { return undefined; }
}

function readBoundDirectControlEvidence(entry: BoundDirectRun, ownerId: string, current: () => boolean,
  item?: Readonly<ActorInspectorRunItem>) {
  const meta = readBoundDirectRunMetadata(entry, ownerId);
  if (!meta) return undefined;
  const { run, state_dir, run_instance_id } = entry.row;
  const safe = item ? undefined : createContextIdentityPrivacyCheck(meta.value);
  if (safe && !safe({ run, ownerId, run_instance_id })) return undefined;
  const diagnostics: InspectorControlDiagnostic[] = [];
  let actions: string[] = [];
  try { actions = normalizeRecipeControl(meta.value.control) ?? []; }
  catch { diagnostics.push({ reason: "invalid_action_declarations" }); }
  const unchanged = () => current() === true && entry.unchanged() && meta.unchanged();
  if (!unchanged()) return undefined;
  const endpoint = observeRunControlEndpoint(state_dir, run_instance_id);
  if (!unchanged() || !endpoint.unchanged()) return undefined;
  if (endpoint.state === "unavailable") diagnostics.push({ reason: "recorded_endpoint_unavailable" });
  const observed = observeRunControlJournal(state_dir);
  const journal = observed.state === "observed" ? observed.value : { diagnostics: [], records: [] };
  const projected = projectActorInspectorControls(item ?? { run, runInstanceId: run_instance_id }, journal, diagnostics);
  return { projected, journal, meta, safe, actions,
    openedAt: endpoint.state === "observed" ? endpoint.openedAt : undefined,
    descriptor: endpoint.state === "observed" ? { state: "recorded" as const, value: Object.freeze(endpoint.endpoint) } : { state: endpoint.state },
    coverage: { state: observed.state, bytes: observed.state === "observed" ? observed.bytes : null,
      retained: journal.records.length, partial: projected.diagnostics.length > 0 || journal.records.length > 20 },
    selectionCurrent: () => unchanged() && endpoint.unchanged(),
    unchanged: () => unchanged() && endpoint.unchanged() && observed.unchanged() };
}

export type NamedDirectRunControl = Readonly<Omit<DirectActorInspectorControl, "interactive" | "prepareAction" | "requests" | "stalePending" | "readiness"> & {
  scope: "recorded_control"; capacity_basis: "parsed_journal"; requests: readonly Readonly<ReturnType<typeof projectRunControl>>[];
}>;

/** Exact recorded evidence only. An endpoint record does not imply readiness, and no Run status is inferred. */
function readBoundDirectRunControl(entry: BoundDirectRun, ownerId: string, current: () => boolean): NamedDirectRunControl | undefined {
  try {
    const evidence = readBoundDirectControlEvidence(entry, ownerId, current);
    if (!evidence?.safe) return undefined;
    const { safe, actions, descriptor, coverage, projected, journal, meta } = evidence;
    const { diagnostics, capacity } = projected;
    if (capacity.oldest_pending_at !== undefined && !safe({ at: capacity.oldest_pending_at })) return undefined;
    const declared = actions.filter(action => safe({ action }));
    if (declared.length !== actions.length) diagnostics.push({ reason: "private_action_declaration" });
    const hiddenEndpoint = descriptor.state === "recorded" && !safe({ path: descriptor.value.path });
    if (hiddenEndpoint) diagnostics.push({ reason: "recorded_endpoint_private" });
    const redact = createRunRecipeBodyRedactor(meta.value, Number.MAX_SAFE_INTEGER);
    const requests = projected.rows.flatMap(({ parsedIndex, value }) => {
      const record = journal.records[parsedIndex] as RunControlRecord;
      const refs = { id: record.id, action: record.action, run_instance_id: record.run_instance_id,
        ...Object.fromEntries(CONTROL_TIMESTAMP_FIELDS.flatMap(field => record[field] === undefined ? [] : [[field, record[field]]])) };
      if (!safe(refs) || Object.entries(refs).some(([field, raw]) => (value as unknown as Record<string, unknown>)[field] !== raw)) {
        diagnostics.push({ reason: "control_reference_withheld" }); return [];
      }
      return [Object.freeze(projectRunControl({ ...record, input: redact(record.input),
        error: typeof record.error === "string" ? redact(record.error) as string : undefined }))];
    });
    if (!evidence.unchanged()) return undefined;
    return Object.freeze({ scope: "recorded_control", capacity_basis: "parsed_journal", actions: Object.freeze(declared), requests: Object.freeze(requests),
      endpoint: Object.freeze(hiddenEndpoint ? { state: "unavailable" as const } : descriptor),
      journal: Object.freeze({ ...coverage, partial: coverage.partial || diagnostics.length > 0 }),
      diagnostics: Object.freeze(diagnostics), capacity: Object.freeze(capacity) });
  } catch { return undefined; }
}

/** Use a single capture only when the primary stream really was absent. */
function observeStream(directory: string, stream: "stdout" | "stderr", unchanged: () => boolean) {
  const own = observeExecutionFileMeasurement(path.join(directory, `${stream}.txt`), unchanged);
  if (own.state !== "absent") return own.state === "observed" && own.file.bytes > 0 ? own : undefined;
  const captures = () => readdirSync(directory).filter(name => isRunStepFile(name) && name.endsWith(`.${stream}.txt`));
  try {
    const names = captures();
    if (names.length !== 1) return undefined;
    const capture = observeExecutionFileMeasurement(path.join(directory, names[0]!), unchanged);
    if (capture.state !== "observed" || capture.file.bytes === 0) return undefined;
    return { ...capture, unchanged() {
      try {
        if (!own.unchanged()) return false;
        const current = captures();
        return current.length === 1 && current[0] === names[0] && own.unchanged() && capture.unchanged();
      } catch { return false; }
    } };
  } catch { return undefined; }
}

export const INSPECT_EVENT_LIMIT = 5;
export type DirectRunSummary = Readonly<{
  ownerId: string;
  status: AsyncRunStatus | "unknown";
  started_at?: string;
  finished_at?: string;
  exit_code?: number;
  recipe?: string;
  profile?: Readonly<Record<string, unknown>>;
  trace?: NamedDirectRunTrace;
  control?: NamedDirectRunControl;
  files: Readonly<{ directory: string; draft?: Readonly<{ path: string; mutable: true }> } & Partial<Record<"recipe" | "result" | "steps" | "stdout" | "stderr", ExecutionFileMeasurement>>>;
}>;

/** The one-Run tool's observations all start from the same exact slot; no fallback or selection by display name. */
export function readNamedDirectRunSummary(root: string, ownerId: string, run: string, current: () => boolean): DirectRunSummary | undefined {
  try {
    const row = observeNamedDirectRunSlot(root, ownerId, run, current, "include_singleton");
    if (!row) return undefined;
    const entry = { row, unchanged: row.unchanged };
    const meta = readBoundDirectRunMetadata(entry, ownerId);
    if (!meta) return undefined;
    const unchanged = () => entry.unchanged() && meta.unchanged();
    const admitted = () => current() === true && unchanged();
    const { state_dir: directory, run_instance_id } = row;
    if (!admitted()) return undefined;
    const resultSource = observeBoundRunResult(directory, run_instance_id, RUN_RECORD_READ_MAX_BYTES);
    if (!admitted()) return undefined;
    const result = resultSource.state === "observed" ? resultSource.result : undefined;
    const journal = observeRunTraceJournal(directory, unchanged);
    if (!admitted()) return undefined;
    let statusUsesTrace = false;
    const status = projectObservedRunStatus(meta.value, result, () => {
      statusUsesTrace = true;
      return journal.state === "observed" ? classifyRunInterruption(journal.read.events.map(({ event }) => event)) : undefined;
    });
    if (!admitted()) return undefined;

    let reference: unknown;
    let projectedProfile: Record<string, unknown> | undefined;
    try {
      const projected = projectRunRecipe(meta.value);
      reference = projected.identity.logical_reference;
      if (
        projected.launch.profile &&
        typeof projected.launch.profile === "object" &&
        !Array.isArray(projected.launch.profile)
      ) {
        projectedProfile = projected.launch.profile as Record<string, unknown>;
      }
    } catch { /* No Recipe projection. */ }
    const safe = createContextIdentityPrivacyCheck(meta.value);
    const trace = safe({ run, ownerId, run_instance_id })
      ? projectNamedDirectRunTrace(meta.value, journal, safe, undefined, INSPECT_EVENT_LIMIT) : undefined;
    const control = readBoundDirectRunControl(entry, ownerId, current);
    if (!admitted()) return undefined;

    const definition = meta.value.recipe_file;
    const draft = typeof meta.value.draft_recipe === "string" ? meta.value.draft_recipe : undefined;
    const steps = (() => {
      try { return observeOptionalStateJson(path.join(directory, "steps.json"), RUN_RECORD_READ_MAX_BYTES); }
      catch { return undefined; }
    })();
    const manifest = steps?.state === "observed" && steps.value && typeof steps.value === "object" && !Array.isArray(steps.value)
      ? steps.value as Record<string, unknown> : undefined;
    const matchingManifest = manifest && (manifest.run_instance_id === undefined || manifest.run_instance_id === run_instance_id) &&
      (manifest.run === undefined || manifest.run === run);
    const measure = (file: string) => observeExecutionFileMeasurement(file, unchanged);
    const measured = {
      recipe: typeof definition === "string" ? measure(definition) : undefined,
      draft: draft ? observeExecutionFileMeasurement(draft, unchanged, { countLines: false }) : undefined,
      result: result && resultSource.state === "observed" ? observeExecutionFileMeasurement(path.join(directory, "result.json"),
        () => unchanged() && resultSource.unchanged()) : undefined,
      steps: matchingManifest ? measure(path.join(directory, "steps.json")) : undefined,
      stdout: observeStream(directory, "stdout", unchanged),
      stderr: observeStream(directory, "stderr", unchanged),
    };
    if (!admitted()) return undefined;
    const files = Object.fromEntries(Object.entries(measured).flatMap(([role, selected]) =>
      selected?.state === "observed" && selected.unchanged() && (role !== "steps" || steps?.unchanged())
        ? [[role, role === "draft" ? Object.freeze({ path: selected.file.path, mutable: true }) : selected.file]] : []));
    // Mutable sources can change without revoking the selected slot. Withhold their dependent facts, never resample.
    const resultCurrent = resultSource.state !== "unavailable" && resultSource.unchanged();
    const traceCurrent = journal.state !== "unavailable" && journal.unchanged();
    if (!unchanged()) return undefined;
    if (!resultCurrent) delete files.result;
    return Object.freeze({ ownerId, status: resultCurrent && (!statusUsesTrace || traceCurrent) ? status : "unknown",
      files: Object.freeze({ directory, ...files }), trace: traceCurrent ? trace : undefined, control,
      ...(typeof reference === "string" && reference !== "unknown" ? { recipe: reference } : {}),
      ...(projectedProfile ? { profile: Object.freeze(projectedProfile) } : {}),
      ...(typeof meta.value.createdAt === "string" ? { started_at: meta.value.createdAt } : {}),
      ...(resultCurrent && typeof result?.completedAt === "string" ? { finished_at: result.completedAt } : {}),
      ...(resultCurrent && typeof result?.code === "number" ? { exit_code: result.code } : {}),
    });
  } catch { return undefined; }
}

const STATUS_STEPS_SHOWN = 4;
const STATUS_TEXT_MAX_CHARS = 200;

/** Status selects command metadata, never command strings, capture bodies or session files. */
function projectStatusExecution(value: unknown, entry: BoundDirectRun, meta: Record<string, unknown>,
  activity: "live" | "ended" | "unavailable", shownStatus: string): StatusExecution {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { state: "unavailable" };
  const manifest = value as Record<string, unknown>;
  if (manifest.version !== 1 || manifest.run !== entry.row.run || manifest.run_instance_id !== entry.row.run_instance_id ||
    typeof manifest.status !== "string" || !Array.isArray(manifest.commands)) return { state: "unavailable" };
  const redact = createRunRecipeTextRedactor(meta);
  const safeText = (raw: unknown) => {
    if (typeof raw !== "string" || !raw.length || !raw.isWellFormed()) return undefined;
    const text = redact(raw);
    return text.isWellFormed() && text.length <= STATUS_TEXT_MAX_CHARS ? text : undefined;
  };
  const running = activity === "live" && manifest.status === shownStatus && shownStatus === "running";
  const currentKnown = activity === "ended" || running || (activity === "live" && manifest.status === "starting" && shownStatus === "starting");
  const active: StatusStep[] = [], failed: StatusStep[] = [];
  let hiddenActive = 0, hiddenFailed = 0;
  const ids = new Set<string>();
  for (const row of manifest.commands) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return { state: "unavailable" };
    const { id, status, label, exit_code } = row as Record<string, unknown>;
    if (typeof id !== "string" || !/^command-[0-9]{3,16}$/u.test(id) || ids.has(id) ||
      !["running", "done", "failed", "interrupted"].includes(typeof status === "string" ? status : "")) return { state: "unavailable" };
    ids.add(id);
    if (status === "running" && running) {
      if (active.length === STATUS_STEPS_SHOWN) hiddenActive++;
      else {
        if (redact(id) !== id) return { state: "unavailable" };
        const safeLabel = safeText(label);
        active.push(Object.freeze({ id, ...(safeLabel === undefined ? {} : { label: safeLabel }) }));
      }
    } else if (status === "failed") {
      if (failed.length === STATUS_STEPS_SHOWN) hiddenFailed++;
      else {
        if (redact(id) !== id) return { state: "unavailable" };
        failed.push(Object.freeze({ id, ...(Number.isSafeInteger(exit_code) ? { exit_code: exit_code as number } : {}) }));
      }
    }
  }
  const failures = Array.isArray(manifest.failures) ? manifest.failures : [];
  const reason = safeText(manifest.failure_reason);
  const firstMessage = failures.find(value => value && typeof value === "object" && typeof value.message === "string");
  const message = safeText(firstMessage?.message);
  return Object.freeze({ state: "observed", current_steps: currentKnown ? Object.freeze(active) : "unavailable",
    ...(hiddenActive ? { omitted_current_steps: hiddenActive } : {}),
    ...(failed.length ? { failed_steps: Object.freeze(failed) } : {}),
    ...(hiddenFailed ? { omitted_failed_steps: hiddenFailed } : {}),
    ...(failures.length ? { reported_failures: failures.length } : {}),
    ...(reason === undefined ? {} : { failure_reason: reason }),
    ...(message === undefined ? {} : { failure_message: message }) });
}

function readBoundInspectorProgress(entry: BoundDirectRun, ownerId: string, current: () => boolean,
  item: Readonly<ActorInspectorRunItem>): DirectActorInspectorProgress | undefined {
  const meta = readBoundDirectRunMetadata(entry, ownerId);
  const unchanged = () => current() && entry.unchanged() && meta?.unchanged() === true;
  if (!meta || !unchanged()) return undefined;
  let manifest: ReturnType<typeof observeOptionalStateJson> | undefined;
  try { manifest = observeOptionalStateJson(path.join(entry.row.state_dir, "steps.json"), RUN_RECORD_READ_MAX_BYTES); }
  catch { /* Invalid execution evidence cannot supply progress. */ }
  if (!unchanged()) return undefined;
  const outcome = observeRunOutcomeMetadata(entry.row.state_dir, entry.row.run_instance_id, RUN_RECORD_READ_MAX_BYTES);
  const natural = outcome.state === "observed" && meta.value.outcome_protocol === RUN_OUTCOME_PROTOCOL ? outcome.outcome : undefined;
  const live = outcome.state === "absent" && (item.status === "starting" || item.status === "running");
  let execution: StatusExecution = manifest?.state === "observed"
    ? projectStatusExecution(manifest.value, entry, meta.value, natural ? "ended" : live ? "live" : "unavailable", item.status)
    : { state: manifest?.state === "absent" ? "absent" : "unavailable" };
  let duration: DirectActorInspectorProgress["duration"] = { state: "unavailable" };
  const launchText = meta.value.createdAt;
  const launch = typeof launchText === "string" ? Date.parse(launchText) : NaN;
  if (Number.isFinite(launch) && new Date(launch).toISOString() === launchText) {
    const measured = natural ? Date.parse(natural.recorded_at)
      : live && execution.state === "observed" && execution.current_steps !== "unavailable" ? Date.now() : NaN;
    const ms = measured - launch;
    if (Number.isSafeInteger(ms) && ms >= 0) duration = { state: "observed",
      basis: natural ? "launch_to_recorded_completion" : "launch_to_observed_wall_time", ms };
  }
  if (!unchanged()) return undefined;
  if (outcome.state !== "unavailable" && !outcome.unchanged()) return undefined;
  if (manifest && !manifest.unchanged()) {
    execution = { state: "unavailable" };
    if (!natural) duration = { state: "unavailable" };
  }
  return Object.freeze({ duration: Object.freeze(duration), execution: Object.freeze(execution),
    ...(natural?.terminal_status === "failed" ? { failure_exit_code: natural.code } : {}) });
}

/** Kernel-only selection scoped to the original list and caller lifetime; no legacy path or default stop port. */
export function observeDirectActorInspectorList(root: string, ownerId: string, sessionIsCurrent: () => boolean,
  stop?: DirectActorInspectorKillPort, send?: InspectorControlPort): DirectActorInspectorList {
  let revoked = false;
  const admitted = () => {
    if (!revoked) {
      try { revoked = sessionIsCurrent() !== true; } catch { revoked = true; }
    }
    return !revoked;
  };
  if (!admitted()) return EMPTY_DIRECT_INSPECTOR_LIST;
  const discovery = discoverDirectRunSessionDirs(root, ownerId);
  const current = () => admitted() && discovery.unchanged();
  const selected: Array<BoundDirectRun & { item: Readonly<ActorInspectorRunItem> }> = [];
  for (const row of discovery.runs) {
    if (!current()) return EMPTY_DIRECT_INSPECTOR_LIST;
    let changed = false;
    const unchanged = () => {
      if (!changed) changed = !row.unchanged();
      return !changed;
    };
    if (!unchanged()) continue;
    try {
      const item = Object.freeze(readInspectorRunItem(row.run, row.state_dir, row.run_instance_id,
        { maxBytes: RUN_RECORD_READ_MAX_BYTES, strictUtf8: true }));
      if (unchanged()) selected.push({ item, row, unchanged });
    } catch { /* Unavailable row; do not reopen or reselect its path. */ }
  }
  selected.sort((left, right) => compareInspectorRuns(left.item, right.item));
  if (!current()) return EMPTY_DIRECT_INSPECTOR_LIST;
  const bound = new Map(selected.filter(row => row.unchanged()).map(entry => [entry.item, entry] as const));
  if (!discovery.unchanged()) return EMPTY_DIRECT_INSPECTOR_LIST;
  const select = (item: Readonly<ActorInspectorRunItem>) => {
    const entry = bound.get(item);
    return entry && current() && entry.unchanged() ? entry : undefined;
  };
  return Object.freeze({
    items: Object.freeze([...bound.keys()]),
    has: (item: Readonly<ActorInspectorRunItem>) => select(item) !== undefined,
    readProgress(item: Readonly<ActorInspectorRunItem>): DirectActorInspectorProgress | undefined {
      const entry = select(item);
      if (!entry) return undefined;
      try { return readBoundInspectorProgress(entry, ownerId, current, item); }
      catch { entry.unchanged(); return undefined; }
    },
    readRecipe(item: Readonly<ActorInspectorRunItem>): RunRecipeView | undefined {
      const entry = select(item);
      return entry && readBoundDirectRunRecipe(entry, ownerId, current);
    },
    readTrace(item: Readonly<ActorInspectorRunItem>): DirectActorInspectorTrace | undefined {
      const entry = select(item);
      if (!entry) return undefined;
      // Each source keeps its own leaf/absence fence inside the original selection. No legacy read or whole-Trace rank.
      const frame = () => discovery.unchanged() && entry.unchanged();
      const selectedNow = () => admitted() && frame();
      const observedTrace = observeRunTraceJournal(entry.row.state_dir, frame);
      if (!selectedNow()) return undefined;
      let observedControl: ReturnType<typeof observeRunControlJournal> | undefined;
      try { observedControl = observeRunControlJournal(entry.row.state_dir); }
      catch { /* An unavailable sibling does not discard independently admitted evidence. */ }
      const selected = observedControl?.state === "observed" ? selectInspectorControlRows(item, observedControl.value) : undefined;
      if (!selectedNow()) return undefined;
      const observedResult = observeRunOutcomeMetadata(entry.row.state_dir, entry.row.run_instance_id, RUN_RECORD_READ_MAX_BYTES);
      if (!selectedNow()) return undefined;
      const observedStdout = observeExecutionRunnerStream(entry.row.state_dir, "stdout");
      if (!selectedNow()) return undefined;
      const observedStderr = observeExecutionRunnerStream(entry.row.state_dir, "stderr");
      if (!selectedNow()) return undefined;
      let meta: ReturnType<typeof readBoundDirectRunMetadata>;
      try { meta = readBoundDirectRunMetadata(entry, ownerId); } catch { /* Sources requiring declarations or privacy stay unavailable. */ }
      let privacy: ReturnType<typeof createContextIdentityPrivacyCheck> | undefined;
      const getPrivacy = () => meta ? privacy ??= createContextIdentityPrivacyCheck(meta.value) : undefined;
      const peekAgents = observeRecordedExecutionAgents(entry.row.state_dir, entry.row, selectedNow, () => {
        const metadataUnredacted = getPrivacy();
        return meta && metadataUnredacted && { metadataUnredacted, unchanged: meta.unchanged };
      });
      const peekArtifacts = observeDirectTraceArtifacts(entry.row.state_dir, meta, selectedNow, getPrivacy);
      // The fallible SDK port runs before final physical and source checks, never afterward.
      if (!selectedNow()) return undefined;
      const checkedTrace = observedTrace.state !== "unavailable" && observedTrace.unchanged() ? observedTrace : undefined;
      const checkedControl = observedControl?.unchanged() ? observedControl : undefined;
      const checkedResult = observedResult.state !== "unavailable" && observedResult.unchanged() ? observedResult : undefined;
      const checkStream = (observed: ExecutionRunnerStreamObservation) => observed.state !== "unavailable" && observed.unchanged() ? observed : undefined;
      const stdout = checkStream(observedStdout), stderr = checkStream(observedStderr);
      const selectedAgents = peekAgents();
      const selectedArtifacts = peekArtifacts();
      const trace = checkedTrace?.state === "observed" ? checkedTrace.read : undefined;
      const journalSummary = trace && Object.freeze(summarizeRunTraceJournal(trace));
      const result = checkedResult?.state === "observed" ? checkedResult.outcome : undefined;
      const controls = checkedControl?.state === "observed" && selected ? {
        parsedCount: checkedControl.value.records.length,
        // Clipped or masked keys/timestamps are not source ordering data; omit rather than backfill.
        rows: selected.accepted.filter(row => {
          const original = checkedControl.value.records[row.parsedIndex] as RunControlRecord;
          return row.id === row.value.id && row.value.run_instance_id === entry.row.run_instance_id &&
            CONTROL_TIMESTAMP_FIELDS.every(field => original[field] === row.value[field]);
        }),
      } : undefined;
      // Coverage comes from the independently checked inputs, never from display-row counts.
      const agentChronology = selectedAgents.state === "observed" ? selectedAgents[EXECUTION_CHRONOLOGY] : undefined;
      let chronology: SelectedTraceChronology = { state: "unavailable", reason: agentChronology?.state === "unavailable" &&
        (agentChronology.reason === "metadata_too_large" || agentChronology.reason === "timestamp_unavailable") ? agentChronology.reason : "metadata_unavailable" };
      if (journalSummary && !journalSummary.history_complete) chronology = { state: "unavailable", reason: "history_incomplete" };
      else if (checkedTrace && checkedControl && checkedResult && stdout && stderr && !selected?.diagnostics.length &&
        (selectedAgents.state === "absent" || (selectedAgents.state === "observed" && agentChronology?.state === "available" &&
          selectedAgents.recordedFiles === selectedAgents.observedFiles && selectedAgents.assistantTurns === agentChronology.entries.length)) &&
        selectedArtifacts.state !== "unavailable" && (selectedArtifacts.state !== "observed" ||
          (selectedArtifacts.declared === selectedArtifacts.rows.length && selectedArtifacts.rows.every(({ artifact }) => artifact.availability !== "unavailable"))) &&
        meta?.unchanged()) {
        try {
          const metadataUnredacted = getPrivacy();
          if (metadataUnredacted) chronology = { state: "covered", metadataUnredacted };
        } catch { /* Unavailable ranks do not withhold otherwise admitted rows. */ }
      }
      const items = Object.freeze(projectSelectedRunTrace({ journal: trace, control: controls, result, chronology,
        agents: selectedAgents.state === "observed" ? { turns: selectedAgents.turns, chronology: agentChronology } : undefined,
        artifacts: selectedArtifacts.state === "observed" ? selectedArtifacts.rows : undefined,
        streams: { stdout: stdout?.state === "observed" ? stdout.metadata : undefined, stderr: stderr?.state === "observed" ? stderr.metadata : undefined },
      }));
      const journal = journalSummary ? Object.freeze({ state: "observed" as const, summary: journalSummary })
        : Object.freeze({ state: checkedTrace?.state === "absent" ? "absent" as const : "unavailable" as const });
      const control = controls && selected ? Object.freeze({ state: "observed" as const, parsed_records: controls.parsedCount,
        omitted_records: controls.parsedCount - items.filter(row => row.source === "control").length,
        diagnostics: selected.diagnostics.length })
        : Object.freeze({ state: checkedControl?.state === "absent" ? "absent" as const : "unavailable" as const });
      const outcome = result ? Object.freeze({ state: "observed" as const, shown: items.some(row => row.detail === result) })
        : Object.freeze({ state: checkedResult?.state === "absent" ? "absent" as const : "unavailable" as const });
      const streamItem = (stream: ExecutionRunnerStream) => items.find(row => row.source === "process" && row.id === `process:${stream}`);
      const stdoutItem = streamItem("stdout"), stderrItem = streamItem("stderr");
      const coverage = (shown: boolean, observed: typeof stdout): DirectTraceStreamCoverage => observed?.state === "observed"
        ? Object.freeze({ state: "observed", bytes_total: observed.metadata.bytes_total, shown })
        : Object.freeze({ state: observed?.state === "absent" ? "absent" : "unavailable" });
      const streams = Object.freeze({ stdout: coverage(Boolean(stdoutItem), stdout), stderr: coverage(Boolean(stderrItem), stderr) });
      const agents = selectedAgents.state === "observed" ? Object.freeze({ state: "observed" as const,
        recorded_files: selectedAgents.recordedFiles, omitted_files: selectedAgents.recordedFiles - selectedAgents.observedFiles,
        observed_turns: selectedAgents.assistantTurns, omitted_turns: selectedAgents.assistantTurns - items.filter(row => row.source === "agent").length })
        : Object.freeze({ state: selectedAgents.state });
      const artifacts: DirectTraceArtifactCoverage = selectedArtifacts.state === "observed" ? Object.freeze({ state: "observed" as const,
        declared: selectedArtifacts.declared, omitted: selectedArtifacts.declared - items.filter(row => row.source === "artifact").length })
        : Object.freeze({ state: selectedArtifacts.state });
      const agentRows = new Map(items.flatMap(row => row[TRACE_ITEM_AGENT_ANCHOR] ? [[row, row[TRACE_ITEM_AGENT_ANCHOR]]] as const : []));
      const view = {
        scope: "selected_sources" as const, items, journal, control, result: outcome, streams, agents, artifacts,
        readAgentDetail(item: Readonly<TraceItem>): RecordedAgentTurnReading | undefined {
          const anchor = agentRows.get(item);
          if (!anchor || selectedAgents.state !== "observed" || !meta || !selectedNow()) return undefined;
          try {
            const metadataUnredacted = getPrivacy();
            if (!metadataUnredacted) return undefined;
            return selectedAgents.readTurn(anchor, { metadataUnredacted, redactText: createRunRecipeTextRedactor(meta.value),
              redactData: createRunRecipeBodyRedactor(meta.value, Number.MAX_SAFE_INTEGER) });
          } catch { return Object.freeze({ state: "unavailable", reason: "privacy_unavailable" }); }
        },
        readStreamPreview(item: Readonly<TraceItem>): ReturnType<typeof projectRunnerTracePreview> | DirectTracePreviewFailure {
          const source = stdoutItem && item === stdoutItem ? stdout : stderrItem && item === stderrItem ? stderr : undefined;
          if (source?.state !== "observed" || !selectedNow()) return undefined;
          const unavailable = (reason: DirectTracePreviewFailure["reason"]): DirectTracePreviewFailure => Object.freeze({ state: "unavailable", reason });
          if (!source.unchanged()) return unavailable("reference_changed");
          let meta: ReturnType<typeof readBoundDirectRunMetadata>;
          try { meta = readBoundDirectRunMetadata(entry, ownerId); } catch { /* No alternate privacy metadata. */ }
          if (!meta) return selectedNow() ? unavailable("metadata_unavailable") : undefined;
          const reading = source.readText(() => selectedNow() && meta.unchanged());
          let preview: ReturnType<typeof projectRunnerTracePreview>;
          if (reading.availability === "available") {
            try { preview = projectRunnerTracePreview(reading.text, meta.value); } catch { /* No unprojected fallback. */ }
          }
          if (!selectedNow()) return undefined;
          if (!meta.unchanged() || !source.unchanged() || (reading.availability === "available" && !reading.reference.unchanged())) {
            return unavailable("reference_changed");
          }
          return reading.availability === "unavailable" ? unavailable(reading.reason) : preview ?? unavailable("privacy_unavailable");
        },
      };
      // Callable view-local readers are not part of the metadata shape or any serialized packet.
      Object.defineProperties(view, { readStreamPreview: { enumerable: false }, readAgentDetail: { enumerable: false } });
      return Object.freeze(view);
    },
    readControl(item: Readonly<ActorInspectorRunItem>): DirectActorInspectorControl | undefined {
      const entry = select(item);
      if (!entry) return undefined;
      try {
        const evidence = readBoundDirectControlEvidence(entry, ownerId, current, item);
        if (!evidence) return undefined;
        const { actions, descriptor, coverage, projected, openedAt, meta } = evidence;
        const readiness: InspectorServiceReadiness = projected.diagnostics.some(row => row.reason === "invalid_action_declarations")
          ? { state: "unavailable" }
          : !actions.length ? { state: "not_applicable" }
          : descriptor.state === "unavailable" ? { state: "unavailable" }
          : item.status !== "running" || !openedAt ? { state: "unconfirmed" }
          : createContextIdentityPrivacyCheck(meta.value)({ ready_at: openedAt })
            ? { state: "listener_open_recorded", at: openedAt } : { state: "unavailable" };
        let interactive: Readonly<ControlInputs> | undefined;
        if (send && readiness.state === "listener_open_recorded") {
          try { interactive = readControlInputs(actions, meta.value.control_inputs); }
          catch { projected.diagnostics.push({ reason: "invalid_control_inputs" }); }
        }
        if (!evidence.unchanged()) return undefined;
        const view: DirectActorInspectorControl = { actions: Object.freeze(actions), endpoint: Object.freeze(descriptor), journal: Object.freeze(coverage),
          readiness: Object.freeze(readiness),
          requests: Object.freeze(projected.rows.map(({ value, age, reason }) => ({ value, age, reason }))),
          diagnostics: Object.freeze(projected.diagnostics), capacity: projected.capacity, stalePending: projected.stalePending };
        if (send && interactive && Object.keys(interactive).length) {
          const modes = interactive;
          // Neither the capability nor its closure belongs in a serialized observation.
          Object.defineProperties(view, {
            interactive: { value: modes },
            prepareAction: { value: (action: string) =>
              prepareInspectorAction(entry.row, ownerId, modes, action, evidence.selectionCurrent, send) },
          });
        }
        return Object.freeze(view);
      } catch { entry.unchanged(); return undefined; }
    },
    prepareKill(item: Readonly<ActorInspectorRunItem>): DirectActorInspectorKillConfirmation | undefined {
      if (!stop) return undefined;
      const entry = select(item);
      if (!entry || entry.item.status !== "running") return undefined;
      const { run, state_dir: stateDir, run_instance_id: runInstanceId } = entry.row;
      const unchanged = () => current() && entry.unchanged();
      let consumed = false;
      let dispatching = false;
      const target = Object.freeze({ run, stateDir, ownerId, runInstanceId, unchanged: () => dispatching && unchanged() });
      return Object.freeze({ run, runInstanceId, status: "running" as const, confirm(): ActorInspectorKillResult {
        if (consumed) return { ok: false, message: formatActorInspectorKillFeedback("rejected", "confirmation already consumed.") };
        consumed = true;
        if (!unchanged()) return { ok: false, message: formatActorInspectorKillFeedback("rejected", "run selection changed.") };
        try {
          let result: Record<string, unknown>;
          dispatching = true;
          try { result = stop(target); }
          finally { dispatching = false; }
          return projectInspectorKillResult(run, result);
        } catch (error) { return { ok: false, message: boundedKillFailure(error instanceof Error ? error.message : error) }; }
      } });
    },
  });
}

const FEEDBACK_LIMIT = 180;

function prepareInspectorAction(row: BoundDirectRun["row"], ownerId: string, modes: Readonly<ControlInputs>,
  action: string, current: () => boolean, send: InspectorControlPort): InspectorActionTicket | undefined {
  const { run, state_dir, run_instance_id } = row;
  const inputMode = modes[action];
  if (!inputMode || !current()) return undefined;
  let consumed = false;
  return Object.freeze({ action, inputMode, async confirm(input?: unknown): Promise<InspectorActionResult> {
    if (consumed) return "rejected";
    consumed = true;
    let normalized: unknown;
    try {
      if (input !== undefined) normalized = normalizeControlInput(input);
      if (controlInputMismatch(inputMode, normalized) || !current()) return "rejected";
    } catch { return "rejected"; }
    let dispatching = true;
    try {
      const receipt = await send(state_dir, { action, run_instance_id,
        ...(normalized !== undefined ? { input: normalized } : {}) },
        { ownerId, declared: { run, inputMode, selectionCurrent: () => dispatching && current() } });
      return current() && receipt.delivery === "delivered" && receipt.run === run &&
        receipt.run_instance_id === run_instance_id && receipt.action === action ? "delivered" : "unconfirmed";
    } catch { return "unconfirmed"; }
    finally { dispatching = false; }
  } });
}

export interface ActorInspectorKillResult {
  ok: boolean;
  message: string;
}

/** Pure presentation of an already selected value; legacy metadata grants no source/privacy authority. */
export function formatActorInspectorKillFeedback(
  result: "rejected" | "unavailable" | "failed",
  selected: string,
  legacy?: { readonly clipped: boolean },
): string {
  const key = result === "unavailable" ? "state" : "diagnostic";
  const fields = [formatMarkdownField("action", "kill"), formatMarkdownField("result", result)];
  if (Buffer.from(selected).toString("utf8") !== selected) {
    fields.push(formatMarkdownField(key, "unavailable"), formatMarkdownField(`${key}_reason`, "malformed_legacy_preview"),
      formatMarkdownField(`${key}_omission`, "[omitted: unknown]"));
  } else {
    fields.push(formatMarkdownField(key, selected + (legacy?.clipped ? "…" : "")));
    if (legacy?.clipped) fields.push(formatMarkdownField(`${key}_omission`, "[omitted: unknown]"));
  }
  if (legacy) fields.push(formatMarkdownField("preview_basis", "selected legacy preview; upstream completeness/privacy unproven"));
  fields.push(formatMarkdownField("closure", "unconfirmed"));
  if (result === "failed") fields.push(formatMarkdownField("safety", "Do not repeat automatically."));
  return fields.join("\n");
}

function boundedKillFailure(value: unknown): string {
  const text = String(value ?? "").replaceAll(/\s+/g, " ").trim();
  const clipped = text.length > FEEDBACK_LIMIT;
  let end = clipped ? FEEDBACK_LIMIT - 1 : text.length;
  if (clipped && end > 0 && /[\uD800-\uDBFF]/u.test(text[end - 1]!) && /[\uDC00-\uDFFF]/u.test(text[end]!)) end -= 1;
  return formatActorInspectorKillFeedback("failed", clipped ? text.slice(0, end) : text, { clipped });
}

function projectInspectorKillResult(run: string, result: Record<string, unknown>): ActorInspectorKillResult {
  if (result.killed === true) return { ok: true, message: `Killed run:${run}.` };
  return { ok: false, message: boundedKillFailure(result.reason || "control rejected") };
}
