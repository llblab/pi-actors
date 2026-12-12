/**
 * Command-template async run lifecycle facade.
 * Owns: launch, state observation, listing, and message/control facade methods while runs-* subdomains own narrower run internals.
 */
import { type CommandTemplateActorProfile, type CommandTemplateFailureScope, type CommandTemplateValue } from "./command-templates.ts";
import { type CurrentPolicyProvenance } from "./model-context.ts";
import { type ControlInputMode } from "./recipe-control.ts";
import * as RecipesReferences from "./recipes-references.ts";
import { type RunArtifactDeclaration } from "./runs-artifacts.ts";
import { RUN_OUTCOME_PROTOCOL } from "./runs-outcomes.ts";
import { type DirectRunStopTarget } from "./runs-control.ts";
import { type RunProcessIdentity } from "./runs-process.ts";
import * as RunsParentTeardown from "./runs-parent-teardown.ts";
import { type DeliverRunControlOptions, type DeliverRunControlRequest } from "./runs-control-delivery.ts";
import { type AsyncRunStatus } from "./runs-status.ts";
export type AsyncRunLaunchSource = "spawn" | "tool";
export interface AsyncRunControlEndpoint {
    path: string;
    type: "fifo" | "named-pipe";
}
export interface AsyncRunStartParams {
    async?: boolean;
    control_endpoint?: AsyncRunControlEndpoint;
    file?: string;
    launch_source?: AsyncRunLaunchSource;
    lifecycleHooks?: {
        onLockContention?(): void;
    };
    launch_correlation?: {
        correlation_id?: string;
        tool_call_id?: string;
    };
    name?: string;
    ownerId?: string;
    /** Internal per-work-item identity that may re-enter its own Run name after a terminal generation. */
    reenter?: boolean;
    run_id?: string;
    singleton?: boolean;
    singleton_run_id?: string;
    singleton_recipe_id?: string;
    state_dir?: string;
    tool?: string;
    template?: CommandTemplateValue;
    args?: string[];
    defaults?: Record<string, unknown>;
    recipe_dir?: string;
    skill_dir?: string;
    parallel?: boolean;
    concurrency?: number | string;
    min_successful?: number | string;
    label?: string;
    when?: boolean | string;
    timeout?: number | string;
    delay?: number | string;
    accept_output?: "review_evidence" | "preflight";
    output?: string;
    artifacts?: Record<string, RunArtifactDeclaration>;
    control?: string[];
    control_inputs?: RecipesReferences.TemplateRecipeConfig["control_inputs"];
    notification_policy?: "normal" | "silent";
    retire_when?: "children_terminal";
    retry?: number | string;
    failure?: CommandTemplateFailureScope;
    recover?: CommandTemplateValue;
    transport_context?: Record<string, unknown>;
    repeat?: number;
    values?: Record<string, unknown>;
    policy_values?: Record<string, unknown>;
    actor_context?: boolean | string;
    cwd?: string;
}
export type { AsyncRunStatus } from "./runs-status.ts";
/** Recorded in `run.json`; names the Run-directory layout contract. */
declare const RUN_STATE_SCHEMA: "run-kernel-v1";
export interface AsyncRunMeta {
    createdAt: string;
    started_at?: string;
    cwd: string;
    launch_kind?: AsyncRunLaunchSource;
    launch_source?: AsyncRunLaunchSource;
    launch_correlation?: {
        correlation_id?: string;
        tool_call_id?: string;
    };
    ownerId?: string;
    pid: number;
    recipe?: string;
    recipe_file?: string;
    draft_recipe?: string;
    run: string;
    run_instance_id: string;
    state_dir: string;
    state_schema: typeof RUN_STATE_SCHEMA;
    outcome_protocol?: typeof RUN_OUTCOME_PROTOCOL;
    status: AsyncRunStatus;
    tool?: string;
    template: CommandTemplateValue;
    values: Record<string, unknown>;
    artifacts?: Record<string, RunArtifactDeclaration>;
    control?: string[];
    control_inputs?: RecipesReferences.TemplateRecipeConfig["control_inputs"];
    control_endpoint?: AsyncRunControlEndpoint;
    delivery_owner_id?: string;
    model_policy?: CurrentPolicyProvenance;
    notification_policy?: "normal" | "silent";
    process_identity?: RunProcessIdentity;
    profile?: CommandTemplateActorProfile;
    recipe_context_records?: RecipesReferences.TemplateRecipeContextRecord[];
    reused?: boolean;
    singleton?: boolean;
    singleton_recipe_id?: string;
    singleton_values?: Record<string, unknown>;
    transport_context?: Record<string, unknown>;
}
export type { RunArtifactDeclaration } from "./runs-artifacts.ts";
export interface AsyncRunStartOptions {
    recipeRoot?: string;
    skillContext?: RecipesReferences.ActiveSkillRecipeContext;
    /** Kernel-only: save an on-the-fly template as a draft before publication, so the Run records where its definition lives. */
    captureDraftRecipe?: (launch: Readonly<{
        run: string;
        values: Record<string, unknown>;
        artifacts?: Record<string, unknown>;
    }>) => string;
}
/** Initial support bytes for the isolated layout. Inert data only: no reads, vacancy, writes or launch admission. */
export declare function planDirectRunSessionSeed(root: string, ownerId: string): Readonly<{
    directory: string;
    files: readonly Readonly<{
        path: string;
        text: string;
    }>[];
}> | undefined;
/** Admit an intact existing support set; never bootstrap or retain mutable support-file stamps as the session lifetime. */
export declare function observeRetainedDirectRunSession(root: string, ownerId: string, sessionIsCurrent: () => boolean): Readonly<{
    frame(): boolean;
    unchanged(): boolean;
}> | undefined;
/** Cooperative first-use admission under the canonical root lock. The caller owns the original SDK lifetime. */
export declare function admitDirectRunSession(root: string, ownerId: string, sessionIsCurrent: () => boolean): ReturnType<typeof observeRetainedDirectRunSession>;
interface DirectSessionLaunch {
    readonly root: string;
    readonly ownerId: string;
    readonly sessionIsCurrent: () => boolean;
}
export interface NestedLaunchReceipt {
    result: "forwarded_to_coordinator" | "already_forwarded";
    launched: false;
    request: string;
}
/**
 * An Actor cannot launch Runs. Its valid request is recorded once on its own Run as an urgent checkpoint, which
 * the coordinator receives and decides on. `undefined` means this process is not inside an Actor.
 */
export declare function forwardNestedLaunchRequest(ownerId: string | undefined, params: AsyncRunStartParams, cwd: string, options?: AsyncRunStartOptions, toolValues?: Record<string, unknown>): NestedLaunchReceipt | undefined;
/** Kernel-only launch into an admitted session. */
export declare function startDirectSessionRun(params: AsyncRunStartParams, cwd: string, direct: DirectSessionLaunch, options?: AsyncRunStartOptions): AsyncRunMeta;
/** Status of the Run in an absolute Run directory. The caller owns session selection and source fences. */
export declare function getRunStatus(stateDir: string): Record<string, unknown>;
export type { ParentRunTeardownAttempt, ParentRunTeardownDiscoveryFailure, ParentRunTeardownResult, } from "./runs-parent-teardown.ts";
/** Session shutdown; the caller consumes the exact session lifetime before invoking the canonical stop owner. */
export declare function teardownDirectSessionRuns(root: string, ownerId: string, isCurrentShutdown: () => boolean, options?: {
    trigger?: string;
}): RunsParentTeardown.ParentRunTeardownResult;
export type { DeliverRunControlOptions, DeliverRunControlRequest, } from "./runs-control-delivery.ts";
export interface SendRunControlOptions extends DeliverRunControlOptions {
    ownerId?: string;
    declared?: {
        run: string;
        inputMode?: ControlInputMode;
        selectionCurrent?: () => boolean;
    };
}
export declare function sendRunControl(stateDir: string, request: DeliverRunControlRequest, options?: SendRunControlOptions): Promise<Record<string, unknown>>;
export { getRunProcessSignalPlan } from "./runs-control.ts";
export type { RunProcessSignalPlan } from "./runs-control.ts";
export interface RunControlExpectation {
    onLocked?(): void;
    ownerId?: string;
    runInstanceId?: string;
}
export declare function markRunTerminalNotificationHandled(stateDir: string, status: string, expectedRunInstanceId: string, direct: {
    ownerId: string;
    isCurrent(): boolean;
}): boolean;
export declare function markRunSteerPresentationHandled(stateDir: string, expectedRunInstanceId: string, eventId: string, steerId: string, direct: {
    run: string;
    ownerId: string;
    isCurrent(): boolean;
}): boolean;
/** Internal flat Inspector stop port. No name resolution, replay, or whole-scope closure claim. */
export declare function killDirectRun(selection: DirectRunStopTarget): Record<string, unknown>;
export declare function killRun(stateDir: string, expected?: RunControlExpectation): Record<string, unknown>;
