/**
 * Unified bounded Run Trace projection.
 * Zones: causal evidence merge, source filtering, redaction, deterministic ordering
 * Owns public Trace items; source journals and session parsing remain in their domains.
 */
import type * as ControlProjection from "./control-projection.ts";
import { type ExecutionRunnerStream, type ExecutionRunnerStreamMetadata } from "./execution-files.ts";
import type * as ExecutionSessions from "./execution-sessions.ts";
import type { RunArtifactObservation } from "./runs-artifacts.ts";
import type { RunOutcomeMetadata } from "./runs-outcomes.ts";
import * as RunsTrace from "./runs-trace.ts";
export type TraceSource = "lifecycle" | "control" | "process" | "agent" | "artifact" | "runtime";
export type TraceSourceFilter = TraceSource | "all";
export type CanonicalTraceSource = Extract<TraceSource, "lifecycle" | "runtime">;
export declare const TRACE_ITEM_SEQUENCE: unique symbol;
export declare const TRACE_ITEM_CHRONOLOGY: unique symbol;
export declare const TRACE_ITEM_AGENT_ANCHOR: unique symbol;
export type TraceChronologyReason = "history_incomplete" | "control_history_unproven" | "metadata_unavailable" | "metadata_private" | "metadata_too_large" | "metadata_ambiguous" | "timestamp_unavailable";
export type TraceChronology = Readonly<{
    basis: "recorded_observations";
} & ({
    state: "available";
    ordinal: number;
    total: number;
} | {
    state: "unavailable";
    reason: TraceChronologyReason;
})>;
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
export declare const TRACE_SOURCE_ROW_LIMIT = 100;
/** Explicit Inspector preview from checked input. This per-read policy is not original-producer privacy. */
export declare function projectRunnerTracePreview(text: string, metadata: Record<string, unknown>): Readonly<{
    state: "available";
    tail: string;
    privacy_basis: "observed_run_metadata";
    capture_completeness: "not_asserted";
    omitted_chars?: number | undefined;
}> | undefined;
export type SelectedTraceChronology = Readonly<{
    state: "covered";
    metadataUnredacted(fields: object): boolean;
} | {
    state: "unavailable";
    reason: TraceChronologyReason;
}>;
/** Data-only join. A separate caller-owned coverage observation is required to attempt ranking. */
export declare function projectSelectedRunTrace({ journal, control, result, streams, agents, artifacts, chronology }: {
    journal?: RunsTrace.RunTraceJournalRead;
    control?: Readonly<{
        parsedCount: number;
        rows: readonly Readonly<{
            value: ControlProjection.ProjectedRunControl;
            parsedIndex: number;
        }>[];
    }>;
    result?: RunOutcomeMetadata;
    streams?: Readonly<Partial<Record<ExecutionRunnerStream, ExecutionRunnerStreamMetadata>>>;
    agents?: Readonly<{
        turns: readonly Readonly<ExecutionSessions.ExecutionChronologyEntry>[];
        chronology?: ExecutionSessions.ExecutionChronology;
    }>;
    artifacts?: readonly Readonly<{
        artifact: RunArtifactObservation;
        index: number;
    }>[];
    chronology?: SelectedTraceChronology;
}): TraceItem[];
/** Data-only canonical-journal projection; captured Recipe context supplies privacy, never lifecycle/work authority. */
export declare function projectRunTraceJournal(read: RunsTrace.RunTraceJournalRead, options?: {
    limit?: number;
    recipe?: Record<string, unknown>;
    redactEvidence?: (value: unknown) => unknown;
    source?: CanonicalTraceSource;
}): TraceItem[];
