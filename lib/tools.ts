/**
 * Public tool family composition
 * Zones: tool set, reserved tool names, pi-facing tool wiring
 * Owns public tool-family composition without owning individual tool behavior
 */

import { CORE_RECIPE_TOOLS } from "./recipes-references.ts";
import * as ToolsInspect from "./tools-inspect.ts";
import type { RuntimeToolContext } from "./tools-local.ts";
import * as ToolsMessage from "./tools-message.ts";
import * as ToolsRegister from "./tools-register.ts";
import * as ToolsSpawn from "./tools-spawn.ts";

export type RegisterToolRuntimeDeps<TContext> =
  ToolsRegister.RegisterToolRuntimeDeps<TContext>;

export interface ActorToolDefinition {
  name: string;
  execute?: (...args: never[]) => unknown;
  [key: string]: unknown;
}

export interface CoreActorToolDefinitionDeps<
  TContext extends RuntimeToolContext,
> {
  configPath: string;
  getActiveTools: () => string[];
  getRecipeResolutionContext: () => import("./recipes-context.ts").RecipeResolutionContext | undefined;
  registryRuntime: Pick<
    RegisterToolRuntimeDeps<TContext>,
    "getToolNameBlocker" | "getTools" | "notify" | "registerRuntimeTool"
  >;
  setActiveTools: (toolNames: string[]) => void;
}

export const RESERVED_TOOL_NAMES = new Set([
  "read",
  "write",
  "edit",
  "bash",
  "find",
  "grep",
  "ls",
  ...Object.values(CORE_RECIPE_TOOLS),
  "register_tool",
  "message",
  "spawn",
  "inspect",
]);

// Compatibility dispatch is registered but omitted from model declarations and normal
// callable listings. Active legacy names still execute saved native tool calls.
export const LEGACY_TOOL_NAMES = {
  register_tool: CORE_RECIPE_TOOLS.register,
  spawn: CORE_RECIPE_TOOLS.spawn,
  message: CORE_RECIPE_TOOLS.control,
  inspect: CORE_RECIPE_TOOLS.inspect,
} as const;

export function createLegacyActorToolDefinitions(
  definitions: ActorToolDefinition[],
): ActorToolDefinition[] {
  return Object.entries(LEGACY_TOOL_NAMES).map(([name, canonical]) => {
    const definition = definitions.find((tool) => tool.name === canonical);
    if (!definition) throw new Error(`Missing canonical actor tool: ${canonical}`);
    return {
      ...definition, name, exposure: "deferred",
      description: `Compatibility dispatch for ${canonical}; use the canonical tool for new calls.`,
      promptSnippet: undefined, promptGuidelines: undefined,
      prepareLoadout: () => ({ hiddenDeclarations: Object.keys(LEGACY_TOOL_NAMES) }),
    };
  });
}

export function createCoreActorToolDefinitions<
  TContext extends RuntimeToolContext,
>(deps: CoreActorToolDefinitionDeps<TContext>): ActorToolDefinition[] {
  return [
    ToolsRegister.createRegisterToolDefinition<TContext>({
      configPath: deps.configPath,
      getActiveTools: deps.getActiveTools,
      getToolNameBlocker: deps.registryRuntime.getToolNameBlocker,
      getTools: deps.registryRuntime.getTools,
      getRecipeResolutionContext: deps.getRecipeResolutionContext,
      notify: deps.registryRuntime.notify,
      registerRuntimeTool: deps.registryRuntime.registerRuntimeTool,
      reservedToolNames: RESERVED_TOOL_NAMES,
      setActiveTools: deps.setActiveTools,
    }),
    ToolsSpawn.createSpawnToolDefinition<TContext>(),
    ToolsMessage.createControlToolDefinition<TContext>(),
    ToolsInspect.createInspectToolDefinition<TContext>(),
  ];
}
