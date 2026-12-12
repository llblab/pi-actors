/**
 * Persistent tool registry config helpers
 * Zones: registry config, persistence, normalization
 * Owns registered-tool config loading, normalization, unsupported-shape rejection, and serialization
 */
import type { CommandTemplateValue } from "./command-templates.ts";
import * as RecipesReferences from "./recipes-references.ts";
import * as Schema from "./schema.ts";
export interface RegisteredTool {
    name: string;
    description: string;
    args: string[];
    defaults: Record<string, string>;
    argTypes?: Record<string, Schema.ToolArgType>;
    recipe?: RecipesReferences.TemplateRecipeConfig;
    template?: CommandTemplateValue;
    /** Admission-only: names with a fallback in every use, never a global value override. */
    inferredOptionalArgs?: ReadonlySet<string>;
    storedArgs?: string[];
    storedDefaults?: Record<string, string>;
    sourcePath?: string;
}
export declare function normalizeStoredTool(key: string | undefined, value: unknown, reservedToolNames: Set<string>): {
    cfg?: RegisteredTool;
    changed: boolean;
    warning?: string;
};
