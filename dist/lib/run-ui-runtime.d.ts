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
export interface RunUiRuntimeDeps {
    createRunStateWatcher?: typeof Observability.createRunStateWatcher;
    createRunTerminalReconciliationLoop?: typeof Observability.createRunTerminalReconciliationLoop;
    deliveryDebounceMs?: number;
    getActiveContext(): Pi.ExtensionContext | undefined;
    notificationDelayMs?: number;
    onCallbackError?: (error: unknown) => void;
    onVacantTurn?: (event: Pi.TurnEndEvent, ctx: Pi.ExtensionContext) => Pi.TurnEndEventResult | undefined;
    pi: Pi.ExtensionAPI;
}
/** Transcript-only view of the exact delivered content; never re-read a Run or infer body labels. */
export declare function registerRunCompletionRenderer(pi: Pi.ExtensionAPI): void;
export declare function createRunUiRuntime(deps: RunUiRuntimeDeps): RunUiRuntime;
export {};
