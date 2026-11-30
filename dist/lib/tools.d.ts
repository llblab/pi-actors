/**
 * Public tool family composition
 * Zones: tool set, reserved tool names, pi-facing tool wiring
 * Owns public tool-family composition without owning individual tool behavior
 */
import type { RuntimeToolContext } from "./tools-local.ts";
import * as ToolsRegister from "./tools-register.ts";
export type RegisterToolRuntimeDeps<TContext> = ToolsRegister.RegisterToolRuntimeDeps<TContext>;
export interface ActorToolDefinition {
    name: string;
    execute?: (...args: never[]) => unknown;
    [key: string]: unknown;
}
export interface CoreActorToolDefinitionDeps<TContext extends RuntimeToolContext> {
    configPath: string;
    getActiveTools: () => string[];
    getRecipeResolutionContext: () => import("./recipes-context.ts").RecipeResolutionContext | undefined;
    registryRuntime: Pick<RegisterToolRuntimeDeps<TContext>, "getToolNameBlocker" | "getTools" | "notify" | "registerRuntimeTool">;
    setActiveTools: (toolNames: string[]) => void;
}
export declare const RESERVED_TOOL_NAMES: Set<string>;
export declare const LEGACY_TOOL_NAMES: {
    readonly register_tool: "actors_tool_register";
    readonly spawn: "actors_spawn";
    readonly message: "actors_control_apply";
    readonly inspect: "actors_inspect";
};
export declare function createLegacyActorToolDefinitions(definitions: ActorToolDefinition[]): ActorToolDefinition[];
export declare function createCoreActorToolDefinitions<TContext extends RuntimeToolContext>(deps: CoreActorToolDefinitionDeps<TContext>): ActorToolDefinition[];
