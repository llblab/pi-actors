/**
 * Actor Inspector owned-Run evidence and actions.
 * Zones: owned inventory, captured Recipe reads, exact-session/generation action fencing
 * Owns Inspector domain operations; command/overlay wiring and lifecycle actuation stay in adapters.
 */
import { projectRunControl } from "./control-projection.ts";
import { type ExecutionFileMeasurement, type ExecutionRunnerStream, type ExecutionTextReading } from "./execution-files.ts";
import { type RecordedAgentTurnReading } from "./execution-sessions.ts";
import { type ControlInputMode, type ControlInputs } from "./recipe-control.ts";
import { type RunRecipeView } from "./recipe-projection.ts";
import { computeRunControlCapacity } from "./run-evidence-policy.ts";
import type { DirectRunStopTarget } from "./runs-control.ts";
import { type RunControlEndpoint } from "./runs-control-delivery.ts";
import { type AsyncRunStatus } from "./runs-status.ts";
import { type RunTraceSummary } from "./runs-trace.ts";
import { type RuntimeTriageRun } from "./runtime-triage.ts";
import { type JsonlReadResult } from "./state-readers.ts";
import { projectRunnerTracePreview, type CanonicalTraceSource, type TraceItem } from "./trace-projection.ts";
export interface ActorInspectorRunItem {
    run: string;
    runInstanceId?: string;
    status: string;
    updatedAt?: string;
}
type InspectorControlDiagnostic = {
    reason: string;
    line?: number;
};
type ControlRunObservation = Readonly<RuntimeTriageRun | Omit<RuntimeTriageRun, "status">>;
/** Shared Inspector overview selection; capacity and the parsed-record suffix remain independent. */
declare function projectActorInspectorControls(run: ControlRunObservation, journal: JsonlReadResult<unknown>, initialDiagnostics: readonly InspectorControlDiagnostic[]): {
    diagnostics: InspectorControlDiagnostic[];
    capacity: import("./run-evidence-policy.ts").RunControlCapacity;
    rows: {
        id: string;
        value: ReturnType<typeof projectRunControl>;
        age: number;
        reason?: string;
        parsedIndex: number;
    }[];
    stalePending: number;
};
type InspectorServiceReadiness = Readonly<{
    state: "listener_open_recorded";
    at: string;
}> | Readonly<{
    state: "not_applicable" | "unconfirmed" | "unavailable";
}>;
export type InspectorActionResult = "rejected" | "delivered" | "unconfirmed";
export type InspectorActionTicket = Readonly<{
    action: string;
    inputMode: ControlInputMode;
    confirm(input?: unknown): Promise<InspectorActionResult>;
}>;
export type InspectorControlPort = (stateDir: string, request: {
    action: string;
    input?: unknown;
    run_instance_id: string;
}, options: {
    ownerId: string;
    declared: {
        run: string;
        inputMode: ControlInputMode;
        selectionCurrent(): boolean;
    };
}) => Promise<Record<string, unknown>>;
type DirectActorInspectorControl = Readonly<{
    interactive?: Readonly<ControlInputs>;
    prepareAction?(action: string): InspectorActionTicket | undefined;
    actions: readonly string[];
    readiness: InspectorServiceReadiness;
    endpoint: Readonly<{
        state: "absent" | "unavailable";
    } | {
        state: "recorded";
        value: Readonly<RunControlEndpoint>;
    }>;
    journal: Readonly<{
        state: "absent" | "observed";
        bytes: number | null;
        retained: number;
        partial: boolean;
    }>;
    diagnostics: readonly InspectorControlDiagnostic[];
    requests: readonly Omit<ReturnType<typeof projectActorInspectorControls>["rows"][number], "id" | "parsedIndex">[];
    capacity: ReturnType<typeof computeRunControlCapacity>;
    stalePending: number;
}>;
type DirectTraceMissingSource = Readonly<{
    state: "absent" | "unavailable";
}>;
type DirectTraceStreamCoverage = DirectTraceMissingSource | Readonly<{
    state: "observed";
    bytes_total: number;
    shown: boolean;
}>;
type DirectTraceArtifactCoverage = DirectTraceMissingSource | Readonly<{
    state: "observed";
    declared: number;
    omitted: number;
}>;
type DirectTracePreviewFailure = Readonly<{
    state: "unavailable";
    reason: "metadata_unavailable" | "privacy_unavailable" | Extract<ExecutionTextReading, {
        availability: "unavailable";
    }>["reason"];
}>;
type DirectActorInspectorTrace = Readonly<{
    scope: "selected_sources";
    journal: DirectTraceMissingSource | Readonly<{
        state: "observed";
        summary: Readonly<RunTraceSummary>;
    }>;
    control: DirectTraceMissingSource | Readonly<{
        state: "observed";
        parsed_records: number;
        omitted_records: number;
        diagnostics: number;
    }>;
    result: DirectTraceMissingSource | Readonly<{
        state: "observed";
        shown: boolean;
    }>;
    streams: Readonly<Record<ExecutionRunnerStream, DirectTraceStreamCoverage>>;
    agents: DirectTraceMissingSource | Readonly<{
        state: "observed";
        recorded_files: number;
        omitted_files: number;
        observed_turns: number;
        omitted_turns: number;
    }>;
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
type StatusStep = Readonly<{
    id: string;
    label?: string;
    exit_code?: number;
}>;
type StatusExecution = Readonly<{
    state: "absent" | "unavailable";
}> | Readonly<{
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
    duration: Readonly<{
        state: "unavailable";
    } | {
        state: "observed";
        basis: "launch_to_observed_wall_time" | "launch_to_recorded_completion";
        ms: number;
    }>;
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
export type DirectRunEvidenceRequest = Readonly<{
    view: "recipe" | "control";
} | {
    view: "trace";
    source?: CanonicalTraceSource;
    limit?: number;
}>;
/** Kernel-only dispatch after SDK admission. Select one exact slot and read only the requested role. */
export declare function readNamedDirectRunEvidence(root: string, ownerId: string, run: string, current: () => boolean, request: Readonly<{
    view: "recipe";
}>): RunRecipeView | undefined;
export declare function readNamedDirectRunEvidence(root: string, ownerId: string, run: string, current: () => boolean, request: Readonly<{
    view: "control";
}>): NamedDirectRunControl | undefined;
export declare function readNamedDirectRunEvidence(root: string, ownerId: string, run: string, current: () => boolean, request: Extract<DirectRunEvidenceRequest, {
    view: "trace";
}>): NamedDirectRunTrace | undefined;
export declare function readNamedDirectRunEvidence(root: string, ownerId: string, run: string, current: () => boolean, request: DirectRunEvidenceRequest): RunRecipeView | NamedDirectRunTrace | NamedDirectRunControl | undefined;
export type NamedDirectRunTrace = Readonly<{
    scope: "canonical_journal";
} & ({
    source: CanonicalTraceSource;
    sources?: never;
} | {
    source?: never;
    sources: readonly CanonicalTraceSource[];
}) & ({
    state: "absent" | "unavailable";
} | {
    state: "observed";
    summary: Readonly<RunTraceSummary>;
    items: readonly Readonly<TraceItem>[];
    omitted_private_rows: number;
})>;
export type NamedDirectRunControl = Readonly<Omit<DirectActorInspectorControl, "interactive" | "prepareAction" | "requests" | "stalePending" | "readiness"> & {
    scope: "recorded_control";
    capacity_basis: "parsed_journal";
    requests: readonly Readonly<ReturnType<typeof projectRunControl>>[];
}>;
export declare const INSPECT_EVENT_LIMIT = 5;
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
    files: Readonly<{
        directory: string;
        draft?: Readonly<{
            path: string;
            mutable: true;
        }>;
    } & Partial<Record<"recipe" | "result" | "steps" | "stdout" | "stderr", ExecutionFileMeasurement>>>;
}>;
/** The one-Run tool's observations all start from the same exact slot; no fallback or selection by display name. */
export declare function readNamedDirectRunSummary(root: string, ownerId: string, run: string, current: () => boolean): DirectRunSummary | undefined;
/** Kernel-only selection scoped to the original list and caller lifetime; no legacy path or default stop port. */
export declare function observeDirectActorInspectorList(root: string, ownerId: string, sessionIsCurrent: () => boolean, stop?: DirectActorInspectorKillPort, send?: InspectorControlPort): DirectActorInspectorList;
export interface ActorInspectorKillResult {
    ok: boolean;
    message: string;
}
/** Pure presentation of an already selected value; legacy metadata grants no source/privacy authority. */
export declare function formatActorInspectorKillFeedback(result: "rejected" | "unavailable" | "failed", selected: string, legacy?: {
    readonly clipped: boolean;
}): string;
export {};
