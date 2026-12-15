/**
 * Ambient run observability runtime.
 * Zones: run watcher lifecycle, terminal reconciliation, owned-session delivery and terminal activity
 * Owns the Run UI for one admitted session and its callback-generation fences; excludes actor execution semantics and numbered streams.
 */
import * as AsyncRuns from "./async-runs.ts";
import * as Observability from "./observability.ts";
import * as Pi from "./pi.ts";
import type { SelfPromptActivity } from "./self-prompt.ts";
export interface RunUiRuntime {
    close(): void;
    setSelfPromptActivity(activity?: SelfPromptActivity): void;
    isCurrentSessionContext(ctx: Pi.ExtensionContext): boolean;
    flushCompletionBatch(ctx: Pi.ExtensionContext): boolean;
    /** Explicit precedence evidence, including a durably recorded completion send failure. */
    flushPriorityDelivery(ctx: Pi.ExtensionContext): PriorityDeliveryResult;
    /** Last confirmed unresolved conflict/unknown completion recovery for this lifetime, if any. */
    completionRecovery(): CompletionRecoveryDiagnostic | undefined;
    primeDirectAttention(ctx: Pi.ExtensionContext): void;
    onTurnEnd(event: Pi.TurnEndEvent, ctx: Pi.ExtensionContext): Pi.TurnEndEventResult | undefined;
    projectContext(messages: unknown[], ctx: Pi.ExtensionContext): unknown[];
    shutdown(eventReason: string, ctx: Pi.ExtensionContext, teardown: (options: {
        trigger: string;
    }) => AsyncRuns.ParentRunTeardownResult): void;
    start(ctx: Pi.ExtensionContext, ownerId: string, direct: DirectCompletionSession): void;
}
/** Kernel admission, sharing the original launch/shutdown session and physical directory lifetime. */
interface DirectCompletionSession {
    readonly root: string;
    isCurrent(): boolean;
}
/** Actual Run steer/completion precedence, or a completion send failure recorded in the journal. */
export type PriorityDeliveryResult = {
    /** True only when an actual Run steer or completion delivery takes precedence. */
    delivered: boolean;
    /** Present only when a completion send threw and its failure was durably recorded; nothing was delivered. */
    completionSendFailure?: {
        error: unknown;
    };
};
/** Closed facts of a confirmed blocked completion batch; observation only, never delivery authority. */
export type CompletionRecoveryDiagnostic = {
    batch: string;
    evidence: "conflict" | "unknown";
    reason: string;
};
export interface RunUiRuntimeDeps {
    createRunStateWatcher?: typeof Observability.createRunStateWatcher;
    createRunTerminalReconciliationLoop?: typeof Observability.createRunTerminalReconciliationLoop;
    deliveryDebounceMs?: number;
    getActiveContext(): Pi.ExtensionContext | undefined;
    notificationDelayMs?: number;
    onCallbackError?: (error: unknown) => void;
    onPriorityDelivery?: (kind: "completion" | "steer") => void;
    onVacantTurn?: (event: Pi.TurnEndEvent, ctx: Pi.ExtensionContext) => Pi.TurnEndEventResult | undefined;
    pi: Pi.ExtensionAPI;
}
/** Transcript-only view of the exact delivered content; never re-read a Run or infer body labels. */
export declare function registerRunCompletionRenderer(pi: Pi.ExtensionAPI): void;
export declare function createRunUiRuntime(deps: RunUiRuntimeDeps): RunUiRuntime;
export {};
