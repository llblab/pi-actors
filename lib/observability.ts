/**
 * Async run observability helpers
 * Zones: async runtime, delivery observation, diagnostics
 * Owns terminal transitions, session watching and Trace-attention delivery for one admitted session's Runs
 */

import { watch, type FSWatcher } from "node:fs";

import * as AsyncRuns from "./async-runs.ts";
import * as Limits from "./limits.ts";
import { discoverDirectRunSessionDirs } from "./runs-index.ts";
import { observeDirectRunSessionDirectories } from "./runs-ownership.ts";
import * as RunsTrace from "./runs-trace.ts";
import { getRunSteerDeliveryId, type RunCompletionBatchMember } from "./run-delivery.ts";
import { classifyObservedNaturalStatus, readRunCompletionOutput, type RunPrimaryTextBinding } from "./runs-outcomes.ts";
import { Document } from "yaml";
import { escapeQuotedYamlMetadata, formatYamlNotice } from "./tools-response.ts";

export type RunObservedStatus =
  | "running"
  | "done"
  | "failed"
  | "exited"
  | "cancelled"
  | "killed";
export type RunTraceAttention = "log" | "notify" | "followup" | "steer";
export type RunTraceLevel = "info" | "warning" | "error";

export interface RunObservation {
  completed?: number;
  deliveryOwnerId?: string;
  failures?: number;
  ownerId?: string;
  artifacts?: Record<string, string>;
  launchCorrelation?: Record<string, string>;
  launchSource?: AsyncRuns.AsyncRunLaunchSource;
  modelPolicy?: Record<string, unknown>;
  notificationPolicy?: "normal" | "silent";
  recipeFile?: string;
  terminalHandled?: boolean;
  run: string;
  runInstanceId?: string;
  semanticResult?: RunTerminalSemanticResult;
  tool?: string;
  stateDir?: string;
  status: RunObservedStatus;
  updatedAt?: string;
}

export interface RunSummary {
  runs: RunObservation[];
}

export interface RunUiObservationState {
  observed: Map<string, RunObservedStatus>;
}

export interface RunDeliverySnapshot {
  summary: RunSummary;
  transitions: RunTransition[];
}

export interface RunUiNotificationSink {
  notify(message: string, level: "info" | "warning" | "error"): void;
  sendFollowUp(message: {
    customType: string;
    content: string;
    display: false;
    details: unknown;
  }): void;
}

export function createRunUiObservationState(): RunUiObservationState {
  return { observed: new Map<string, RunObservedStatus>() };
}

type ObservedRunSlot = ReturnType<typeof discoverDirectRunSessionDirs>["runs"][number];

/** Immediate admitted slots only. Share one status sample with the independent optional terminal indicator. */
function visitDirectRunStatuses(root: string, ownerId: string, isCurrent: () => boolean,
  visit: (row: ObservedRunSlot, status: Record<string, unknown>, current: () => boolean) => void): (() => boolean) | undefined {
  if (!isCurrent()) return undefined;
  const discovery = discoverDirectRunSessionDirs(root, ownerId);
  const scopeIsCurrent = () => isCurrent() && discovery.unchanged() && isCurrent();
  for (const row of discovery.runs) {
    if (!scopeIsCurrent()) return undefined;
    if (!row.unchanged()) continue;
    let status: Record<string, unknown>;
    try { status = AsyncRuns.getRunStatus(row.state_dir); } catch { continue; }
    if (status.ownerId !== ownerId || status.run !== row.run || status.run_instance_id !== row.run_instance_id ||
        status.state_dir !== row.state_dir || status.delivery_owner_id !== ownerId || Object.hasOwn(status, "delivery_parent")) continue;
    visit(row, status, scopeIsCurrent);
  }
  return scopeIsCurrent() ? scopeIsCurrent : undefined;
}

function observedRunning(status: Record<string, unknown>): boolean {
  return status.retire_when === undefined && status.status === "running" && status.process_identity_status === "valid";
}

function activeRunCount(rows: readonly ObservedRunSlot[], current: () => boolean): number | undefined {
  const count = rows.filter(row => row.unchanged()).length;
  return current() ? count : undefined;
}

/** Display-only sample when a delivery snapshot is not needed; no journal dependency or transition mutation. */
export function readDirectRunActivity(root: string, ownerId: string, isCurrent: () => boolean): number | undefined {
  const activity: ObservedRunSlot[] = [];
  const current = visitDirectRunStatuses(root, ownerId, isCurrent, (row, status, current) => {
    if (observedRunning(status) && row.unchanged() && current()) activity.push(row);
  });
  return current ? activeRunCount(activity, current) : undefined;
}

/** No catalogue, descendant scan, Trace attention or preselection capture read. */
export function readDirectRunDeliverySnapshot(state: RunUiObservationState, root: string, ownerId: string, isCurrent: () => boolean,
  sampleActivity = false) {
  const runs: RunObservation[] = [];
  const admitted = new Map<string, ObservedRunSlot>();
  const activity: ObservedRunSlot[] = [];
  const scopeIsCurrent = visitDirectRunStatuses(root, ownerId, isCurrent, (row, status, current) => {
    const delivering = status.singleton !== true && status.retire_when === undefined;
    const showing = sampleActivity && observedRunning(status);
    if ((!delivering && !showing) || !row.unchanged() || !current()) return;
    if (showing) activity.push(row);
    if (!delivering) return;
    // Legacy status may display an unbound code as done/failed. It is not a flat completion candidate.
    if ((status.status === "done" || status.status === "failed") && classifyObservedNaturalStatus(status, status.result) !== status.status) return;
    const run = observeRun(row.state_dir, status);
    if (run) {
      runs.push(run);
      admitted.set(row.state_dir, row);
    }
  });
  if (!scopeIsCurrent) return undefined;
  const summary = { runs: runs.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")) };
  const snapshot = { summary, transitions: detectRunTransitions(state.observed, summary) };
  return { snapshot, runningCount: sampleActivity ? activeRunCount(activity, scopeIsCurrent) : undefined,
    unchanged: (members: readonly RunCompletionBatchMember[]) => scopeIsCurrent() && members.every(member => {
    const row = admitted.get(member.state_dir);
    return row?.run === member.run && row.run_instance_id === member.run_instance_id && row.unchanged();
  }) && scopeIsCurrent() };
}

export function pruneRunUiObservationState(
  state: RunUiObservationState,
  snapshot: RunDeliverySnapshot,
): void {
  const terminalKeys = snapshot.transitions.map(runObservationKey);
  const activeKeys = new Set(snapshot.summary.runs.map(runObservationKey));
  for (const key of new Set(terminalKeys)) state.observed.delete(key);
  for (const key of state.observed.keys()) if (!activeKeys.has(key)) state.observed.delete(key);
}

export function deliverRunAttentionNotifications(
  events: RunAttentionEvent[],
  sink: RunUiNotificationSink,
  isCurrent?: () => boolean,
): void {
  for (const event of events) {
    if (!shouldNotifyRunAttentionEvent(event)) continue;
    const text = formatRunAttentionMessage(event);
    if (isCurrent && !isCurrent()) continue;
    sink.notify(text, event.level);
    if (event.attention !== "followup" || (isCurrent && !isCurrent())) continue;
    sink.sendFollowUp({
      customType: "pi-actors-run-trace",
      content: text,
      display: false,
      details: event,
    });
  }
}

export type RunStateWatcherDiagnosticCode =
  | "attach_failed"
  | "error"
  | "removed"
  | "rearmed";

export interface RunStateWatcherDiagnostic {
  code: RunStateWatcherDiagnosticCode;
  id: number;
  message: string;
  path: string;
  scope: "root" | "run";
  ts: string;
}

export interface RunStateWatcher {
  close(): void;
  getDiagnostics(): RunStateWatcherDiagnostic[];
  refresh(): void;
}

const RUN_WATCHER_DIAGNOSTIC_LIMIT = 32;

function createRunWatcherDiagnostics() {
  let diagnosticId = 0;
  const diagnostics: RunStateWatcherDiagnostic[] = [];
  const lastDiagnosticSignatures = new Map<string, string>();
  const record = (
    code: RunStateWatcherDiagnosticCode,
    scope: "root" | "run",
    path: string,
    error?: unknown,
  ): void => {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    const signature = `${code}${detail}`;
    const signatureKey = `${scope}:${path}`;
    if (lastDiagnosticSignatures.get(signatureKey) === signature) return;
    lastDiagnosticSignatures.set(signatureKey, signature);
    const recovery =
      code === "rearmed"
        ? "; terminal watch acceleration restored"
        : "; terminal reconciliation remains active and watcher rearm will retry";
    // Captured detail/recovery strings are reused as-is; only the projection becomes bare block YAML.
    diagnostics.push({
      code,
      id: ++diagnosticId,
      message: formatYamlNotice({ watcher: code, scope, path,
        ...(detail ? { diagnostic: detail.slice(2) } : {}), recovery: recovery.slice(2) }),
      path,
      scope,
      ts: new Date().toISOString(),
    });
    if (diagnostics.length > RUN_WATCHER_DIAGNOSTIC_LIMIT) diagnostics.shift();
  };
  return { record, clearSignature: (scope: "root" | "run", path: string) => lastDiagnosticSignatures.delete(`${scope}:${path}`),
    getDiagnostics: () => [...diagnostics] };
}

interface DirectRunWatcherScope {
  readonly root: string;
  readonly ownerId: string;
  isCurrent(): boolean;
  onChange(isCurrent: () => boolean): void;
}

type RunWatchPath = (path: string, onChange: () => void) => FSWatcher;

/** A wake is a hint, not Run membership or permission to reuse the attach observation. */
function createDirectRunStateWatcher(scope: DirectRunWatcherScope, watchPath: RunWatchPath): RunStateWatcher {
  const { record, clearSignature, getDiagnostics } = createRunWatcherDiagnostics();
  type Slot = { watcher?: FSWatcher; current(): boolean };
  const slots = new Map<string, Slot>();
  const degraded = new Map<string, "root" | "run">();
  let frame: Extract<ReturnType<typeof observeDirectRunSessionDirectories>, { state: "observed" }> | undefined;
  let closed = false;
  const closeHandle = (watcher?: FSWatcher) => { try { watcher?.close(); } catch { /* no closure claim */ } };
  const remove = (path: string, slot: Slot) => {
    if (slots.get(path) !== slot) return;
    slots.delete(path);
    closeHandle(slot.watcher);
  };
  const close = () => {
    closed = true;
    for (const [path, slot] of slots) remove(path, slot);
    degraded.clear();
  };
  const admitted = () => { try { return scope.isCurrent() === true; } catch { return false; } };
  const current = () => {
    if (closed || !frame) return false;
    if (!admitted() || !frame.unchanged() || !admitted()) { close(); return false; }
    return !closed;
  };
  const attach = (path: string, kind: "root" | "run", unchanged: () => boolean) => {
    if (slots.has(path) || !unchanged()) return;
    const slot: Slot = { current: () => slots.get(path) === slot && !!slot.watcher && unchanged() };
    slots.set(path, slot);
    let watcher: FSWatcher | undefined;
    try {
      watcher = watchPath(path, () => { if (slot.current()) scope.onChange(slot.current); });
      watcher.on("error", error => {
        const selected = slot.current();
        remove(path, slot);
        if (!selected || !current()) return;
        degraded.set(path, kind);
        record("error", kind, path, error);
        record("removed", kind, path);
      });
      if (!unchanged() || slots.get(path) !== slot) { remove(path, slot); closeHandle(watcher); return; }
      slot.watcher = watcher;
      if (degraded.delete(path)) record("rearmed", kind, path);
    } catch (error) {
      const selected = slots.get(path) === slot;
      if (!slot.watcher) closeHandle(watcher);
      remove(path, slot);
      if (selected && unchanged()) { degraded.set(path, kind); record("attach_failed", kind, path, error); }
    }
  };
  const refresh = () => {
    if (closed) return;
    if (!frame) {
      if (!admitted()) return;
      const observed = observeDirectRunSessionDirectories(scope.root, scope.ownerId);
      if (observed.state !== "observed" || !admitted()) return;
      frame = observed;
    }
    if (!current()) return;
    const parent = frame.paths.directory;
    attach(parent, "root", current);
    if (!current()) return;
    const discovery = discoverDirectRunSessionDirs(scope.root, scope.ownerId);
    if (!current() || !discovery.unchanged()) return;
    const selected = new Map(discovery.runs.filter(row => row.direct_attention).map(row => [row.state_dir, row] as const));
    for (const [path, slot] of slots) {
      if (path === parent) continue;
      if (!selected.has(path) || !slot.current()) remove(path, slot);
    }
    for (const [path, kind] of degraded) {
      if (path === parent || selected.has(path)) continue;
      degraded.delete(path);
      clearSignature(kind, path);
    }
    for (const [path, row] of selected) attach(path, "run", () => current() && row.unchanged() && current());
  };
  return { close, refresh, getDiagnostics: () => current() ? getDiagnostics() : [] };
}

export function createRunStateWatcher(input: {
  direct: DirectRunWatcherScope;
  watchPath?: RunWatchPath;
}): RunStateWatcher {
  return createDirectRunStateWatcher(input.direct, input.watchPath ?? ((path, onChange) => watch(path, onChange)));
}

export interface RunTerminalReconciliationLoop {
  close(): void;
  reconcileNow(): void;
  start(): void;
}

export function createRunTerminalReconciliationLoop(input: {
  intervalMs?: number;
  onError?: (error: unknown) => void;
  reconcile: () => void;
  refreshWatcher: () => void;
}): RunTerminalReconciliationLoop {
  const intervalMs = input.intervalMs ?? 10_000;
  let interval: NodeJS.Timeout | undefined;
  const reconcileNow = (): void => {
    try {
      input.refreshWatcher();
      input.reconcile();
    } catch (error) {
      try {
        input.onError?.(error);
      } catch {
        /* reconciliation callbacks must never escape into the host event loop */
      }
    }
  };
  const close = (): void => {
    if (interval) clearInterval(interval);
    interval = undefined;
  };
  const start = (): void => {
    close();
    interval = setInterval(reconcileNow, intervalMs);
    interval.unref?.();
  };
  return { close, reconcileNow, start };
}

export interface RunTransition {
  ownerId?: string;
  from: RunObservedStatus;
  run: string;
  runInstanceId?: string;
  stateDir?: string;
  terminalAt?: string;
  artifacts?: Record<string, string>;
  launchCorrelation?: Record<string, string>;
  launchSource?: AsyncRuns.AsyncRunLaunchSource;
  modelPolicy?: Record<string, unknown>;
  recipeFile?: string;
  terminalHandled?: boolean;
  to: RunObservedStatus;
  tool?: string;
  semanticResult?: RunTerminalSemanticResult;
}

export interface RunTerminalSemanticResult {
  body?: string;
  /** Marker hints only; source admission belongs to eligible packet collection, never ambient observation. */
  hasPrimaryText?: true;
  exitCode?: number;
  correlationId?: string;
  metadata: Record<string, unknown>;
  summary: string;
  synthesized: boolean;
  type: string;
}

export interface RunAttentionEvent {
  /** The request text of a launch an Actor asked its coordinator for. */
  body?: string;
  data?: unknown;
  attention: RunTraceAttention;
  id: string;
  kind: string;
  level: RunTraceLevel;
  metadata?: Record<string, unknown>;
  run: string;
  runInstanceId?: string;
  stateDir: string;
  summary: string;
  ts: string;
}

const TERMINAL = new Set<RunObservedStatus>([
  "done",
  "failed",
  "exited",
  "cancelled",
  "killed",
]);
function toNumber(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function getProgress(status: Record<string, unknown>): Record<string, unknown> {
  const progress = status.progress;
  return progress && typeof progress === "object"
    ? (progress as Record<string, unknown>)
    : {};
}

function getUpdatedAt(status: Record<string, unknown>): string | undefined {
  const progress = getProgress(status);
  const result = status.result &&
    typeof status.result === "object" &&
    !Array.isArray(status.result)
    ? status.result as Record<string, unknown>
    : {};
  return typeof result.completed_at === "string"
    ? result.completed_at
    : typeof progress.updatedAt === "string"
      ? progress.updatedAt
      : typeof status.createdAt === "string"
        ? status.createdAt
        : undefined;
}

function terminalSemanticResult(
  status: Record<string, unknown>,
  observedStatus: RunObservedStatus,
): RunTerminalSemanticResult {
  const correlation = status.launch_correlation &&
    typeof status.launch_correlation === "object" &&
    !Array.isArray(status.launch_correlation)
    ? status.launch_correlation as Record<string, unknown>
    : {};
  const correlationId =
    typeof correlation.correlation_id === "string"
      ? correlation.correlation_id
      : typeof correlation.tool_call_id === "string"
        ? correlation.tool_call_id
        : undefined;
  const reviewCompleted = false;
  const result = status.result &&
    typeof status.result === "object" &&
    !Array.isArray(status.result)
    ? status.result as Record<string, unknown>
    : {};
  const type = reviewCompleted
    ? "review.completed"
    : observedStatus === "done" ? "run.done" : "run.failed";
  const hasPrimary = Object.hasOwn(result, "primary_text_protocol");
  return {
    ...(hasPrimary ? { hasPrimaryText: true as const } : {}),
    ...(Number.isSafeInteger(result.code) ? { exitCode: result.code as number } : {}),
    ...(typeof result.error === "string" ? { body: result.error } : {}),
    ...(correlationId ? { correlationId } : {}),
    metadata: {
      ...(status.transport_context &&
      typeof status.transport_context === "object" &&
      !Array.isArray(status.transport_context)
        ? {
            transport_context: status.transport_context as Record<string, unknown>,
          } : {}),
      run: String(status.run ?? ""), status: observedStatus,
    },
    summary: reviewCompleted ? "Review completed." :
      observedStatus === "done" ? "Run completed." : `Run ${observedStatus}.`,
    synthesized: true,
    type,
  };
}

function observeRun(stateDir: string, status: Record<string, unknown>): RunObservation | undefined {
  try {
    const progress = getProgress(status);
    const run = typeof status.run === "string" ? status.run : undefined;
    if (!run) return undefined;
    const observedStatus = status.status as RunObservedStatus;
    return {
      completed: toNumber(progress.completed),
      ...(status.launch_correlation &&
      typeof status.launch_correlation === "object" &&
      !Array.isArray(status.launch_correlation)
        ? { launchCorrelation: status.launch_correlation as Record<string, string> }
        : {}),
      failures: Array.isArray(progress.failures)
        ? progress.failures.length
        : undefined,
      ...(typeof status.delivery_owner_id === "string"
        ? { deliveryOwnerId: status.delivery_owner_id }
        : {}),
      ...(typeof status.ownerId === "string"
        ? { ownerId: status.ownerId }
        : {}),
      ...(status.artifacts &&
      typeof status.artifacts === "object" &&
      !Array.isArray(status.artifacts)
        ? { artifacts: status.artifacts as Record<string, string> }
        : {}),
      ...(status.launch_source === "spawn" || status.launch_source === "tool"
        ? { launchSource: status.launch_source }
        : {}),
      ...(status.model_policy &&
      typeof status.model_policy === "object" &&
      !Array.isArray(status.model_policy)
        ? { modelPolicy: status.model_policy as Record<string, unknown> }
        : {}),
      ...(status.notification_policy === "silent"
        ? { notificationPolicy: "silent" as const }
        : {}),
      ...(typeof status.recipe_file === "string"
        ? { recipeFile: status.recipe_file }
        : {}),
      ...(typeof status.run_instance_id === "string"
        ? { runInstanceId: status.run_instance_id }
        : {}),
      ...(status.terminal_handled ? { terminalHandled: true } : {}),
      ...(TERMINAL.has(observedStatus)
        ? { semanticResult: terminalSemanticResult(status, observedStatus) }
        : {}),
      run,
      stateDir,
      status: observedStatus,
      ...(typeof status.tool === "string" ? { tool: status.tool } : {}),
      updatedAt: getUpdatedAt(status),
    };
  } catch {
    return undefined;
  }
}

function runObservationKey(
  run: Pick<RunObservation, "run" | "stateDir">,
): string {
  return run.stateDir ?? run.run;
}

export function detectRunTransitions<S extends Pick<RunSummary, "runs">>(
  previous: Map<string, RunObservedStatus>,
  summary: S,
): RunTransition[] {
  const transitions: RunTransition[] = [];
  for (const run of summary.runs) {
    const key = runObservationKey(run);
    const old = previous.get(key);
    if (
      run.notificationPolicy !== "silent" &&
      !run.terminalHandled &&
      TERMINAL.has(run.status)
    ) {
      transitions.push({
        from: old ?? "running",
        run: run.run,
        ...(run.ownerId === undefined ? {} : { ownerId: run.ownerId }),
        ...(run.stateDir ? { stateDir: run.stateDir } : {}),
        ...(run.artifacts ? { artifacts: run.artifacts } : {}),
        ...(run.launchCorrelation ? { launchCorrelation: run.launchCorrelation } : {}),
        ...(run.launchSource ? { launchSource: run.launchSource } : {}),
        ...(run.modelPolicy ? { modelPolicy: run.modelPolicy } : {}),
        ...(run.recipeFile ? { recipeFile: run.recipeFile } : {}),
        ...(run.runInstanceId ? { runInstanceId: run.runInstanceId } : {}),
        ...(run.semanticResult ? { semanticResult: run.semanticResult } : {}),
        ...(run.terminalHandled ? { terminalHandled: true } : {}),
        ...(run.updatedAt ? { terminalAt: run.updatedAt } : {}),
        to: run.status,
        ...(run.tool ? { tool: run.tool } : {}),
      });
    }
    previous.set(key, run.status);
  }
  return transitions;
}

function projectTraceAttention(
  raw: RunsTrace.TraceEvent,
  run: Pick<RunObservation, "run" | "stateDir" | "runInstanceId">,
  index: number,
): RunAttentionEvent | undefined {
  if (!run.stateDir) return undefined;
  const request = raw.kind === RunsTrace.LAUNCH_REQUEST_EVENT_KIND
    ? (raw.data as { request?: unknown } | undefined)?.request : undefined;
  return {
    ...(typeof request === "string" && request.isWellFormed() ? { body: request } : {}),
    ...(raw.data !== undefined ? { data: raw.data } : {}),
    attention: raw.attention ?? "log",
    id: raw.id.trim() || `${run.run}:${index}`,
    kind: raw.kind,
    level: raw.level ?? "info",
    run: run.run,
    ...(run.runInstanceId ? { runInstanceId: run.runInstanceId } : {}),
    stateDir: run.stateDir,
    summary: raw.summary?.trim() || raw.kind,
    ts: raw.ts.trim(),
  };
}

/** Per-admitted-lifetime, bounded to the retained Trace suffix of the currently observed generations. */
export function createDirectRunAttentionState() {
  return { primed: false, primePending: new Set<string>(),
    seen: new Map<string, { generation: string; ids: Set<string>; steerEligible: boolean }>() };
}

type DirectAttentionVisitor = (event: RunAttentionEvent, unchanged: () => boolean) => void;

/** Read canonical attention only. Steer remains eligible until durable admission, never consumed by the hint cache. */
export function observeDirectRunAttention(
  state: ReturnType<typeof createDirectRunAttentionState>, root: string, ownerId: string, isCurrent: () => boolean,
  visit?: { ordinary?: DirectAttentionVisitor; steer?: DirectAttentionVisitor },
): void {
  if ((!visit && state.primed) || !isCurrent()) return;
  const discovery = discoverDirectRunSessionDirs(root, ownerId);
  const current = () => isCurrent() && discovery.unchanged() && isCurrent();
  if (!current()) return;
  const active = new Set(discovery.issues.map(issue => issue.path));
  const prime = !state.primed;
  if (prime) {
    for (const path of active) state.primePending.add(path);
    for (const row of discovery.runs) if (row.direct_attention) state.primePending.add(row.state_dir);
    state.primed = true;
  }
  for (const row of discovery.runs) {
    if (!current()) return;
    if (!row.direct_attention) continue;
    const path = row.state_dir;
    active.add(path);
    const rowCurrent = () => current() && row.unchanged() && current();
    if (!rowCurrent()) continue;
    const previous = state.seen.get(path);
    if (previous?.generation !== row.run_instance_id) {
      if (previous) state.primePending.add(path);
      state.seen.set(path, { generation: row.run_instance_id, ids: new Set(), steerEligible: previous === undefined });
    }
    const trace = RunsTrace.observeRunTraceJournal(path, rowCurrent);
    if (trace.state === "unavailable") continue;
    if (trace.state === "absent") {
      if (rowCurrent()) state.primePending.delete(path);
      continue;
    }
    const unchanged = trace.unchanged;
    const run = { run: row.run, stateDir: path, runInstanceId: row.run_instance_id };
    const events = trace.read.events.flatMap(({ event }, ordinal) => {
      const item = projectTraceAttention(event, run, ordinal);
      return item && shouldNotifyRunAttentionEvent(item) && item.kind !== "runtime.trace_compacted" ? [{ item, id: event.id }] : [];
    });
    const selectedState = state.seen.get(path);
    if (visit?.steer && selectedState?.steerEligible && row.direct_attention === "normal") {
      const idCounts = new Map<string, number>(), presented = new Set<string>();
      for (const { event } of trace.read.events) {
        idCounts.set(event.id, (idCounts.get(event.id) ?? 0) + 1);
        if (event.kind !== "delivery.steer_presented" || !event.data || typeof event.data !== "object") continue;
        const { event_id, run_instance_id, steer_id } = event.data as Record<string, unknown>;
        if (typeof event_id === "string" && run_instance_id === row.run_instance_id && steer_id ===
          getRunSteerDeliveryId({ stateDir: path, runInstanceId: row.run_instance_id, eventId: event_id })) presented.add(event_id);
      }
      for (const { item, id } of events) {
        if (!unchanged()) break;
        if (isRunSteerAttentionEvent(item) && item.id === id && idCounts.get(id) === 1 && !presented.has(id)) visit.steer(item, unchanged);
      }
    }
    if (!unchanged() || !selectedState) continue;
    const ordinary = events.map(({ item }) => item).filter(item => !isRunSteerAttentionEvent(item));
    const priorIds = state.seen.get(path)?.ids;
    const ids = new Set(ordinary.filter(event => priorIds?.has(event.id)).map(event => event.id));
    state.seen.set(path, { ...selectedState, ids });
    const wasPending = state.primePending.delete(path);
    const quiet = prime || wasPending || row.direct_attention === "silent";
    for (const event of ordinary) {
      if (ids.has(event.id)) continue;
      if (!quiet && (!visit?.ordinary || state.seen.get(path)?.ids !== ids || !unchanged())) break;
      ids.add(event.id); // Consume before entering a fallible or reentrant transient UI effect.
      if (!quiet) visit?.ordinary?.(event, unchanged);
    }
  }
  if (!current()) return;
  for (const path of state.seen.keys()) if (!active.has(path)) state.seen.delete(path);
  for (const path of state.primePending) if (!active.has(path)) state.primePending.delete(path);
}

function shouldNotifyRunAttentionEvent(event: RunAttentionEvent): boolean {
  if (event.kind === "command.done") return false;
  return event.attention === "notify" ||
    event.attention === "followup" ||
    event.attention === "steer";
}

export function isRunSteerAttentionEvent(event: RunAttentionEvent): boolean {
  return event.kind !== "command.done" && event.attention === "steer";
}

function getAttentionDataField(event: RunAttentionEvent, key: string): unknown {
  return event.data &&
    typeof event.data === "object" &&
    !Array.isArray(event.data)
    ? (event.data as Record<string, unknown>)[key]
    : undefined;
}

type AttentionPaths = { shown: number; omitted: number; total: number; paths?: string[] };
type AttentionMetadata = {
  run: string; checkpoint: string; checkpoint_reason?: "malformed_selected_text";
  artifacts?: AttentionPaths; run_files?: AttentionPaths;
};
type AttentionCheckpoint = { metadata: AttentionMetadata; body?: string };

/** Only selected shallow compiler fields enter YAML; the selected body stays opaque and unindented. */
function renderAttention({ metadata, body }: AttentionCheckpoint): string {
  // Keys are fixed ASCII; the encoder emits selected strings in double quotes. Escape raw
  // non-printables and YAML 1.1 line separators in the header only, before steer measures bytes.
  const header = escapeQuotedYamlMetadata(new Document(metadata).toString({
    lineWidth: 0, defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN",
  }).slice(0, -1));
  return body === undefined ? header : `---\n${header}\n---\n${body}`;
}

/** Ordinary selection has no urgent-steer or compact-output byte/depth allowance. */
export function formatRunAttentionMessage(event: RunAttentionEvent): string {
  const checkpoint = formatAXAttentionCheckpoint(event);
  const { metadata } = checkpoint;
  if (typeof metadata.checkpoint === "string" && !metadata.checkpoint.isWellFormed()) {
    metadata.checkpoint = "[unavailable]";
    metadata.checkpoint_reason = "malformed_selected_text";
  }
  if (event.kind === "command.done") return renderAttention(checkpoint);
  for (const section of attentionPathSections(event)) {
    metadata[section.key] = formatAXAttentionPaths(
      section.paths.slice(0, 8).filter(path => Buffer.from(path).toString("utf8") === path), section.paths.length);
  }
  return renderAttention(checkpoint);
}

function formatAXAttentionCheckpoint(event: RunAttentionEvent): AttentionCheckpoint {
  const run = event.run.startsWith("run:") ? event.run.slice(4) : event.run;
  return { metadata: { run, checkpoint: event.summary }, ...(event.body === undefined ? {} : { body: event.body }) };
}

function attentionPathSections(event: RunAttentionEvent): Array<{ key: "artifacts" | "run_files"; paths: string[] }> {
  const artifacts = getAttentionDataField(event, "artifacts"), files = getAttentionDataField(event, "run_files");
  if (event.kind === "command.done") return [];
  return [
    { key: "artifacts" as const, values: artifacts && typeof artifacts === "object" && !Array.isArray(artifacts) ? Object.values(artifacts) : [] },
    { key: "run_files" as const, values: Array.isArray(files) ? files : [] },
  ].map(({ key, values }) => ({ key,
    paths: [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))],
  })).filter(section => section.paths.length > 0);
}

function formatAXAttentionPaths(paths: string[], total: number): AttentionPaths {
  return { shown: paths.length, omitted: total - paths.length, total, ...(paths.length ? { paths } : {}) };
}

/** Saved envelope.content is replayed before this formatter; only fresh complete candidates are fitted. */
export function formatRunSteerMessage(event: RunAttentionEvent): string {
  const limit = Limits.RUN_DELIVERY_STEER_MAX_BYTES;
  const checkpoint = formatAXAttentionCheckpoint(event);
  // YAML can escape malformed UTF-16: validate essential source values before serialization or reference reads.
  if ([checkpoint.metadata.run, checkpoint.metadata.checkpoint].some(value => Buffer.from(value).toString("utf8") !== value)
    || Buffer.byteLength(renderAttention(checkpoint)) > limit) {
    throw new Error("Urgent steer checkpoint text exceeds its Unicode/byte delivery limits");
  }
  const sections = attentionPathSections(event);
  if (event.kind === "command.done") return renderAttention(checkpoint);
  const selected: AttentionMetadata = { ...checkpoint.metadata };
  for (const [index, section] of sections.entries()) {
    const reserve: Partial<AttentionMetadata> = {};
    for (const next of sections.slice(index + 1)) reserve[next.key] = formatAXAttentionPaths([], next.paths.length);
    const candidates = section.paths.slice(0, 8).filter(path => Buffer.from(path).toString("utf8") === path);
    let fitted = false;
    for (let shown = candidates.length; shown >= 0; shown -= 1) {
      const group = formatAXAttentionPaths(candidates.slice(0, shown), section.paths.length);
      const candidate = { ...selected, [section.key]: group, ...reserve };
      if (Buffer.byteLength(renderAttention({ ...checkpoint, metadata: candidate })) <= limit) {
        selected[section.key] = group; fitted = true; break;
      }
    }
    if (!fitted) throw new Error("Urgent steer checkpoint and reference coverage exceed the delivery byte limit");
  }
  return renderAttention({ ...checkpoint, metadata: selected });
}

function shouldNotifyRunTransition(transition: RunTransition): boolean {
  if (transition.terminalHandled) return false;
  return (
    transition.to === "done" ||
    transition.to === "failed" ||
    transition.to === "killed" ||
    transition.to === "exited"
  );
}

/** Eligibility is metadata-only; ambient candidate checks must not read full primary bodies. */
function readyRunCompletions(transitions: RunTransition[]) {
  return transitions.flatMap(transition => {
    if (!shouldNotifyRunTransition(transition) || !transition.stateDir || !transition.runInstanceId ||
      !transition.terminalAt || Number.isNaN(Date.parse(transition.terminalAt))) return [];
    return [{ ...transition, stateDir: transition.stateDir, runInstanceId: transition.runInstanceId,
      terminalAt: transition.terminalAt }];
  });
}

export function hasRunCompletionBatchMembers(transitions: RunTransition[]): boolean {
  return readyRunCompletions(transitions).length > 0;
}

/** Freeze primary/artifact source observations only for eligible members entering packet admission. */
export function collectRunCompletionBatchMembers(transitions: RunTransition[]): RunCompletionBatchMember[] {
  const admitted = readyRunCompletions(transitions).map(transition => {
    const hasPrimary = transition.semanticResult?.hasPrimaryText === true;
    const reading = hasPrimary ? readRunCompletionOutput(transition.stateDir, { run: transition.run,
      run_instance_id: transition.runInstanceId, ...(transition.ownerId === undefined ? {} : { ownerId: transition.ownerId }) }) : undefined;
    const primary: Readonly<RunPrimaryTextBinding> | undefined = !reading ? undefined
      : reading.state === "available" && (transition.to === "done" || transition.to === "failed") && reading.unchanged()
        ? Object.freeze({ output: reading.original_output })
        : Object.freeze({ output: null, output_unavailable: reading.state === "unavailable"
          ? reading.output_unavailable ?? reading.reason : "observation_changed" });
    // Without a recorded output binding only the runner's own error text is shown, never an unverified stream.
    const body = hasPrimary ? undefined : transition.semanticResult?.body;
    const declared = Object.entries(transition.artifacts ?? {})
      .filter((entry): entry is [string, string] => typeof entry[1] === "string" && Boolean(entry[1]));
    const artifactEntries = declared.slice(0, Limits.RUN_COMPLETION_MEMBER_MAX_ARTIFACTS);
    const rawSummary = transition.semanticResult?.summary.trim() || `Run ${transition.to}.`;
    return {
      ...(artifactEntries.length > 0 ? { artifacts: Object.fromEntries(artifactEntries) } : {}),
      ...(declared.length > artifactEntries.length ? { artifacts_omitted: declared.length - artifactEntries.length } : {}),
      ...(primary ? { primary_text: primary } : {}),
      ...(primary?.output && reading?.state === "available" ? { completion_text: Object.freeze({ text: reading.output.preview,
        shown_bytes: reading.output.shown_bytes }) } : {}),
      ...(transition.to !== "done" && transition.semanticResult?.exitCode !== undefined ? { exit_code: transition.semanticResult.exitCode } : {}),
      ...(body?.trim() ? { output: body.trim().length > 4_000 ? `${body.trim().slice(0, 3_999)}…` : body.trim() } : {}),
      run: transition.run, run_instance_id: transition.runInstanceId, state_dir: transition.stateDir,
      status: transition.to as RunCompletionBatchMember["status"],
      summary: rawSummary.length > 1_000 ? `${rawSummary.slice(0, 999)}…` : rawSummary,
      terminal_at: transition.terminalAt,
    };
  });
  return admitted.sort((left, right) =>
    left.terminal_at.localeCompare(right.terminal_at) || left.run.localeCompare(right.run) ||
    left.run_instance_id.localeCompare(right.run_instance_id) || left.state_dir.localeCompare(right.state_dir));
}
