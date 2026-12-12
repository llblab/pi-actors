/**
 * Template recipe reference helpers
 * Zones: registry config, async runs, path resolution
 * Owns detection, loading, and recipe-layer expansion for template recipe files
 */
import type { CommandTemplateValue } from "./command-templates.ts";
import * as CommandTemplates from "./command-templates.ts";
import * as RecipeControl from "./recipe-control.ts";
export declare const MAX_RECIPE_FILE_BYTES: number;
export interface TemplateRecipeImportBinding {
    from?: string;
    fallback?: string;
    defaults?: Record<string, unknown>;
    values?: Record<string, unknown>;
}
export type TemplateRecipeImport = string | TemplateRecipeImportBinding;
export interface TemplateRecipeDefinition {
    description?: string;
    disabled?: boolean;
    singleton?: boolean;
    imports?: Record<string, TemplateRecipeImport>;
    template: CommandTemplateValue;
    profile?: CommandTemplates.CommandTemplateActorProfile;
    args?: string[];
    defaults?: Record<string, unknown>;
    parallel?: boolean;
    concurrency?: number | string;
    min_successful?: number | string;
    label?: string;
    when?: boolean | string;
    timeout?: number | string;
    delay?: number | string;
    accept_output?: "review_evidence" | "preflight";
    output?: string;
    artifacts?: Record<string, string>;
    control?: string[];
    control_inputs?: RecipeControl.ControlInputs;
    retire_when?: "children_terminal";
    retry?: number | string;
    failure?: CommandTemplates.CommandTemplateFailureScope;
    recover?: CommandTemplateValue;
    repeat?: number;
    values?: Record<string, unknown>;
    cwd?: string;
    stdin?: string;
    env?: Record<string, string | null>;
    result_extract?: CommandTemplates.CommandTemplateResultExtract;
}
/** The selector describes semantics, never registration authority. */
export declare const CORE_RECIPE_TOOLS: Readonly<{
    readonly register: "actors_tool_register";
    readonly spawn: "actors_spawn";
    readonly control: "actors_control_apply";
    readonly inspect: "actors_inspect";
}>;
type CoreOperation = keyof typeof CORE_RECIPE_TOOLS;
type NativeBinding = {
    operation: CoreOperation;
} | {
    operation: "notify";
    delay: number | string;
    argument?: string;
};
export interface TemplateRecipeConfig extends TemplateRecipeDefinition {
    native?: NativeBinding;
    name?: string;
    async?: boolean;
    recipe_dir?: string;
    skill_dir?: string;
    singleton_run_id?: string;
    singleton_recipe_id?: string;
}
export interface TemplateRecipeContextRecord {
    alias?: string;
    depth: number;
    import_path: string[];
    logical_reference: string;
    name: string;
    recipe: Record<string, unknown>;
    role: "entry" | "import";
    skill?: string;
    source_file: string;
    source_kind: "active_skill_component" | "explicit_file_recipe" | "user_registry_capability";
}
export interface ReadResolvedRecipeConfigOptions {
    authoredEntry?: {
        path: string;
        recipe: Record<string, unknown>;
    };
    includeActorRecipeContext?: boolean;
    recipeRoot?: string;
    skillContext?: ActiveSkillRecipeContext;
}
export declare const RUNTIME_OWNED_RECIPE_INPUT_NAMES: readonly string[];
export declare function isRuntimeOwnedRecipeInput(name: string): boolean;
export interface ActiveSkillRecipeSource {
    name: string;
    filePath?: string;
    baseDir?: string;
}
export interface ActiveSkillRecipeContext {
    readonly namespaces: Readonly<Record<string, readonly string[]>>;
}
export declare function createActiveSkillRecipeContext(skills: ActiveSkillRecipeSource[]): ActiveSkillRecipeContext;
export declare const EMPTY_ACTIVE_SKILL_RECIPE_CONTEXT: ActiveSkillRecipeContext;
export declare function getActiveSkillRecipeNamespaces(context: ActiveSkillRecipeContext): Record<string, string[]>;
export declare function resolveRecipePath(value: string, baseDir?: string): string;
export declare function resolveRecipeReferencePath(value: unknown, baseDir?: string, context?: ActiveSkillRecipeContext, recipeRoot?: string): string | undefined;
export declare function getRecipePath(value: unknown, baseDir?: string, context?: ActiveSkillRecipeContext): string | undefined;
export declare function isValidRecipeTemplateValue(value: unknown): boolean;
export declare function diagnoseRawRecipeConfigFailure(path: string): string | undefined;
/** Decode already selected text with the raw Recipe grammar; performs no path lookup or admission. */
export declare function parseRawRecipeConfigText(path: string, content: string): Record<string, unknown> | undefined;
export declare function readRawRecipeConfig(path: string): Record<string, unknown> | undefined;
export declare function getRecipeIdFromPath(file: string): string;
/** Examine only executable positions, never arbitrary argument data. */
export declare function assertCommandGraph(value: unknown): void;
/** Bootstrap never consults an active Skill, a user registry or an import for a core definition. */
export declare function readCoreToolRecipe(operation: CoreOperation): {
    name: string;
    description: string;
};
export declare function readResolvedRecipeConfig(file: string, stack?: string[], options?: ReadResolvedRecipeConfigOptions): TemplateRecipeConfig | undefined;
export declare function buildRecipeContextRecords(file: string, context?: ActiveSkillRecipeContext, recipeRoot?: string): TemplateRecipeContextRecord[];
export declare function getRecipeTemplate(value: unknown): CommandTemplateValue | undefined;
export declare function isRecipeReference(value: unknown): boolean;
export declare function isAsyncRecipeReference(value: unknown): boolean;
export declare function isRecipeTool(template: unknown, recipe: TemplateRecipeConfig | undefined): boolean;
export {};
