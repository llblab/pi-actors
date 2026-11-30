/**
 * Run Trace event journal.
 * Zones: structured event validation, bounded atomic retention, resilient reads
 * Owns canonical Run-local Trace persistence; lifecycle projection and owner attention delivery stay in adapters.
 */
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
export declare const LAUNCH_REQUEST_EVENT_KIND = "launch.requested";
export interface AppendTraceEventInput {
    kind: string;
    summary?: string;
    data?: unknown;
    level?: TraceEvent["level"];
    attention?: TraceEvent["attention"];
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
    compacted: boolean;
    compactions_total: number;
    dropped_bytes: number;
    dropped_event_count_exact: boolean;
    dropped_events: number;
    history_complete: boolean;
    retained_bytes: number;
    retained_events: number;
}
export declare function runTraceFile(stateDir: string): string;
export declare function appendRunTraceEvent(stateDir: string, input: AppendTraceEventInput): TraceEvent;
/** Existing canonical Trace only; carrier admission and Pi proof stay with the caller. */
export declare function recordGuardedRunSteerPresentation(stateDir: string, data: {
    event_id: string;
    run_instance_id: string;
    steer_id: string;
}, isCurrent: () => boolean): void;
/** Caller pins the outgoing SDK lifetime and Run generation; this grants neither stop nor retirement authority. */
export declare function appendGuardedRunTeardownTrace(stateDir: string, input: Pick<AppendTraceEventInput, "summary" | "data" | "level">, isCurrent: () => boolean): TraceEvent;
/** Publication of an already dispatched flat Kill observation, not native closure. */
export declare function appendGuardedRunKillTrace(stateDir: string, input: Pick<AppendTraceEventInput, "summary" | "data">, isCurrent: () => boolean): TraceEvent;
/** Bounded canonical observation for already admitted callers; no legacy outbox or ownership grant. */
export declare function observeRunTraceJournal(stateDir: string, isCurrent?: () => boolean): {
    state: "absent";
    unchanged(): boolean;
} | {
    state: "unavailable";
} | {
    state: "observed";
    read: RunTraceJournalRead;
    unchanged(): boolean;
};
export declare function summarizeRunTraceJournal(read: RunTraceJournalRead): RunTraceSummary;
