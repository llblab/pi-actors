/**
 * Local tool definition behavior
 * Zones: user recipe tools, generated schemas, async recipe launch
 * Owns wrapping saved local capabilities as executable pi tools
 */
import type { RegisteredTool } from "./config.ts";
import * as Execution from "./execution.ts";
import * as RecipesContext from "./recipes-context.ts";
import { type ToolRunLaunchContext } from "./tools-access.ts";
import { type SelfPrompt, type SelfPromptReceipt } from "./self-prompt.ts";
export type RuntimeToolContext = ToolRunLaunchContext & {
    createToolOutputDirectory?: () => string;
    requestSelfPrompt?: (request: SelfPrompt) => SelfPromptReceipt;
};
export declare function createRuntimeToolDefinition(cfg: RegisteredTool, exec: Execution.RegisteredToolExec, assertCurrent?: (context: RecipesContext.RecipeResolutionContext | undefined, source?: Record<string, unknown>) => void): any;
