/**
 * Async run observability helpers
 * Zones: async runtime, delivery observation, diagnostics
 * Owns terminal transitions, session watching and Trace-attention delivery for one admitted session's Runs
 */
import { type FSWatcher } from "node:fs";
import * as AsyncRuns from "./async-runs.ts";
import { type RunCompletionBatchMember } from "./run-delivery.ts";
export type RunObservedStatus = "running" | "done" | "failed" | "exited" | "cancelled" | "killed";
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
export declare function createRunUiObservationState(): RunUiObservationState;
/** Display-only sample when a delivery snapshot is not needed; no journal dependency or transition mutation. */
export declare function readDirectRunActivity(root: string, ownerId: string, isCurrent: () => boolean): number | undefined;
/** No catalogue, descendant scan, Trace attention or preselection capture read. */
export declare function readDirectRunDeliverySnapshot(state: RunUiObservationState, root: string, ownerId: string, isCurrent: () => boolean, sampleActivity?: boolean): {
    snapshot: {
        summary: {
            runs: RunObservation[];
        };
        transitions: RunTransition[];
    };
    runningCount: number | undefined;
    unchanged: (members: readonly RunCompletionBatchMember[]) => boolean;
} | undefined;
export declare function pruneRunUiObservationState(state: RunUiObservationState, snapshot: RunDeliverySnapshot): void;
export declare function deliverRunAttentionNotifications(events: RunAttentionEvent[], sink: RunUiNotificationSink, isCurrent?: () => boolean): void;
export type RunStateWatcherDiagnosticCode = "attach_failed" | "error" | "removed" | "rearmed";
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
interface DirectRunWatcherScope {
    readonly root: string;
    readonly ownerId: string;
    isCurrent(): boolean;
    onChange(isCurrent: () => boolean): void;
}
type RunWatchPath = (path: string, onChange: () => void) => FSWatcher;
export declare function createRunStateWatcher(input: {
    direct: DirectRunWatcherScope;
    watchPath?: RunWatchPath;
}): RunStateWatcher;
export interface RunTerminalReconciliationLoop {
    close(): void;
    reconcileNow(): void;
    start(): void;
}
export declare function createRunTerminalReconciliationLoop(input: {
    intervalMs?: number;
    onError?: (error: unknown) => void;
    reconcile: () => void;
    refreshWatcher: () => void;
}): RunTerminalReconciliationLoop;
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
export declare function detectRunTransitions<S extends Pick<RunSummary, "runs">>(previous: Map<string, RunObservedStatus>, summary: S): RunTransition[];
/** Per-admitted-lifetime, bounded to the retained Trace suffix of the currently observed generations. */
export declare function createDirectRunAttentionState(): {
    primed: boolean;
    primePending: Set<string>;
    seen: Map<string, {
        generation: string;
        ids: Set<string>;
        steerEligible: boolean;
    }>;
};
type DirectAttentionVisitor = (event: RunAttentionEvent, unchanged: () => boolean) => void;
/** Read canonical attention only. Steer remains eligible until durable admission, never consumed by the hint cache. */
export declare function observeDirectRunAttention(state: ReturnType<typeof createDirectRunAttentionState>, root: string, ownerId: string, isCurrent: () => boolean, visit?: {
    ordinary?: DirectAttentionVisitor;
    steer?: DirectAttentionVisitor;
}): void;
export declare function isRunSteerAttentionEvent(event: RunAttentionEvent): boolean;
/** Ordinary selection has no urgent-steer or compact-output byte/depth allowance. */
export declare function formatRunAttentionMessage(event: RunAttentionEvent): string;
/** Saved envelope.content is replayed before this formatter; only fresh complete candidates are fitted. */
export declare function formatRunSteerMessage(event: RunAttentionEvent): string;
export declare function hasRunCompletionBatchMembers(transitions: RunTransition[]): boolean;
/** Freeze primary/artifact source observations only for eligible members entering packet admission. */
export declare function collectRunCompletionBatchMembers(transitions: RunTransition[]): RunCompletionBatchMember[];
export {};
