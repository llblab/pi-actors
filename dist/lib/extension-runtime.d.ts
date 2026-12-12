/**
 * Pi actor extension runtime coordinator.
 * Zones: extension session lifecycle, host tool adaptation, runtime service composition
 * Owns low-level Pi lifecycle effects and tool wrapping without owning event registration.
 */
import { readNamedDirectRunEvidence, type DirectActorInspectorAccess, type DirectRunEvidenceRequest } from "./inspector.ts";
import * as Pi from "./pi.ts";
import * as RecipesReferences from "./recipes-references.ts";
import { type DirectRunInventory, type DirectRunInventoryFilter } from "./runs-index.ts";
import { type AsyncRunMeta, type AsyncRunStartParams } from "./async-runs.ts";
export interface ActorExtensionRuntime {
    beforeAgentStart(systemPrompt: string, skills: RecipesReferences.ActiveSkillRecipeSource[], ctx: Pi.ExtensionContext): {
        systemPrompt: string;
    };
    discoverResources(metaUrl: string): {
        skillPaths: string[];
    } | undefined;
    getRunOwnerId(ctx: Pi.ExtensionContext): string;
    onInput(ctx: Pi.ExtensionContext): void;
    onAgentStart(ctx: Pi.ExtensionContext): void;
    onSelfPromptStart(details: unknown, ctx: Pi.ExtensionContext): void;
    onAgentSettled(ctx: Pi.ExtensionContext, aborted?: boolean): void;
    onTurnEnd(event: Pi.TurnEndEvent, ctx: Pi.ExtensionContext): Pi.TurnEndEventResult | undefined;
    onContext(messages: unknown[], ctx: Pi.ExtensionContext): unknown[];
    onSessionShutdown(reason: string, ctx: Pi.ExtensionContext): void;
    onSessionStart(ctx: Pi.ExtensionContext, event?: Pi.SessionStartEvent): Promise<void>;
    registerCoreTools(): void;
    /** Kernel-only direct fresh launch; not a caller-selectable route. */
    getDirectRunLauncher(ctx: Pi.ExtensionContext): ((params: AsyncRunStartParams) => AsyncRunMeta) | undefined;
    /** Current-slot inventory with natural outcome labels. */
    readDirectRunInventory(ctx: Pi.ExtensionContext, filter?: DirectRunInventoryFilter): Readonly<DirectRunInventory>;
    /** Isolated exact-name evidence under the original SDK frame. No public routing. */
    readDirectRunEvidence(ctx: Pi.ExtensionContext, run: string, request: DirectRunEvidenceRequest): ReturnType<typeof readNamedDirectRunEvidence>;
    /** An unavailable binding yields no Inspector. */
    getDirectRunInspector(ctx: Pi.ExtensionContext): DirectActorInspectorAccess | undefined;
}
export declare function createActorExtensionRuntime(pi: Pi.ExtensionAPI, directRunSessionRoot: string): ActorExtensionRuntime;
