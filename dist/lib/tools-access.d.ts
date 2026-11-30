/**
 * Public tool access and ownership checks
 * Zones: session ownership, run launch and visibility guards, tool authorization errors
 * Owns the public tool handoff to kernel Run access and launch
 */
import * as AsyncRuns from "./async-runs.ts";
import type { CurrentModelContext } from "./model-context.ts";
import type { RecipeResolutionContext } from "./recipes-context.ts";
import * as RunIndex from "./runs-index.ts";
export interface SessionContext {
    sessionManager?: {
        getSessionId?: () => string;
    };
}
export interface ToolRunLaunchContext extends CurrentModelContext {
    cwd: string;
    recipeResolutionContext?: RecipeResolutionContext;
    /** Kernel-selected flat launch port. Required for public launch; a refusal never falls back. */
    launchRun?: (params: AsyncRuns.AsyncRunStartParams, cwd: string, options: AsyncRuns.AsyncRunStartOptions) => AsyncRuns.AsyncRunMeta;
    /** Original flat SDK session binding for navigation only. An undefined return withholds navigation. */
    readRunReceiptSession?: () => string | undefined;
}
/** Argument selection and receipt handling stay in each adapter. */
export declare function launchToolRun(params: AsyncRuns.AsyncRunStartParams, ctx: ToolRunLaunchContext, captureDraftRecipe?: AsyncRuns.AsyncRunStartOptions["captureDraftRecipe"]): AsyncRuns.AsyncRunMeta;
/** Inside an Actor a launch becomes a request to its coordinator; `undefined` means launch normally. */
export declare function forwardToolRunRequest(params: AsyncRuns.AsyncRunStartParams, ctx: ToolRunLaunchContext, toolValues?: Record<string, unknown>): AsyncRuns.NestedLaunchReceipt | undefined;
export declare function getContextSessionId(ctx: unknown): string | undefined;
/** Optional post-launch navigation never fails or rolls back work already admitted by the launch owner. */
export declare function readRunFileNavigationForContext(status: object, ctx: unknown): Readonly<RunIndex.RunDirectoryNavigation>;
export declare function requireContextSessionId(ctx: unknown, actor: string): string;
export declare function sessionMismatchError(input: {
    currentSession?: string;
    expectedSession?: string;
    run?: string;
    target?: string;
}): Error;
export declare function assertRunStatusAccessibleToContext(runId: string, status: Record<string, unknown>, ctx: unknown): Record<string, unknown>;
