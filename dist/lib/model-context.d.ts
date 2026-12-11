/**
 * Current model/thinking propagation helpers
 * Zones: pi session context, recipe inheritance
 * Owns current model/thinking extraction from Pi tool contexts and implicit command-template values.
 */
import { type CommandTemplateActorProfile } from "./command-templates.ts";
export interface CurrentModelContext {
    currentThinking?: unknown;
    getThinkingLevel?: () => unknown;
    model?: {
        id?: unknown;
        modelId?: unknown;
        provider?: unknown;
    };
    sessionManager?: {
        getBranch?: () => unknown[];
        getSessionId?: () => string;
    };
    thinkingLevel?: unknown;
}
export declare const CURRENT_MODEL_VALUE_KEY = "current_model";
export declare const CURRENT_THINKING_VALUE_KEY = "current_thinking";
export type CurrentPolicySource = "explicit" | "inherited" | "mixed" | "unresolved" | "unused";
export interface CurrentPolicyAxisProvenance {
    explicit_keys?: string[];
    inherited_keys?: string[];
    source: CurrentPolicySource;
    unresolved_keys?: string[];
    value?: string;
}
export interface CurrentPolicyProvenance {
    model: CurrentPolicyAxisProvenance;
    thinking: CurrentPolicyAxisProvenance;
}
export declare function getCurrentModelPattern(ctx: CurrentModelContext | undefined): string | undefined;
export declare function getCurrentThinkingLevel(ctx: CurrentModelContext | undefined): string | undefined;
export declare function withCurrentModelValues<T extends Record<string, unknown>>(values: T, ctx: CurrentModelContext | undefined): T & Record<string, unknown>;
/** Prune `when`-inactive branches using resolved launch values while preserving active node defaults and profiles. */
export declare function pruneActiveTemplateNodes(value: unknown, scopeValues: Record<string, unknown>): unknown;
/** Fixed-point placeholder names reachable from active template nodes through visible defaults. */
export declare function collectReferencedPlaceholderNames(activeTemplate: unknown, topDefaults?: Record<string, unknown>): Set<string>;
/** Return the single active actor profile declared on the active `when`-pruned branch, if unambiguous. */
export declare function describeActiveActorProfile(input: {
    defaults?: Record<string, unknown>;
    template: unknown;
    values?: Record<string, unknown>;
}): CommandTemplateActorProfile | undefined;
export declare function describeCurrentPolicyProvenance(input: {
    defaults?: Record<string, unknown>;
    resolvedValues?: Record<string, unknown>;
    template: unknown;
    values?: Record<string, unknown>;
}): CurrentPolicyProvenance;
