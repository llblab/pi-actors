/**
 * File-discovered recipe registry helpers
 * Zones: recipe discovery, tool exposure, registry diagnostics
 * Owns filename identity discovery across prioritized recipe roots
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import * as CommandTemplates from "./command-templates.ts";
import type { RegisteredTool } from "./config.ts";
import type { RecipeResolutionContext } from "./recipes-context.ts";
import type { TemplateRecipeConfig } from "./recipes-references.ts";
import * as RecipesReferences from "./recipes-references.ts";
import * as Schema from "./schema.ts";

export interface DiscoveredRecipe {
  id: string;
  path: string;
  root: string;
  priority: number;
  config?: TemplateRecipeConfig;
  active: boolean;
  shadowed: boolean;
  invalid: boolean;
  disabled: boolean;
  tool: boolean;
  userRegistry: boolean;
  resolutionContext?: RecipeResolutionContext;
  diagnostics: string[];
  riskLabels: CommandTemplates.CommandTemplateRiskLabel[];
  shadows: string[];
}

export interface RecipesDiscoveryResult {
  active: Map<string, DiscoveredRecipe>;
  entries: DiscoveredRecipe[];
  diagnostics: string[];
}

export interface RecipesDiscoverySource {
  root?: string;
  file?: string;
  defaultTool?: boolean;
  userRegistry?: boolean;
  resolutionContext?: RecipeResolutionContext;
}

export interface UserRecipeAdmission {
  args?: string[];
  argTypes?: RegisteredTool["argTypes"];
  artifacts?: Record<string, string>;
  async?: boolean;
  control?: string[];
  defaults?: Record<string, unknown>;
  diagnostics: string[];
  effectiveRecipe?: TemplateRecipeConfig;
  identity: string;
  sourcePath: string;
  tool?: RegisteredTool;
  validated: boolean;
}

function assertToolSafeRepeatConfig(
  config: unknown,
  argTypes: Record<string, { kind: string }>,
  defaults: Record<string, unknown>,
): void {
  if (typeof config === "string" || config === undefined || config === null)
    return;
  if (Array.isArray(config)) {
    for (const step of config)
      assertToolSafeRepeatConfig(step, argTypes, defaults);
    return;
  }
  if (typeof config !== "object") return;
  const node = config as {
    repeat?: unknown;
    template?: unknown;
    recover?: unknown;
  };
  if (node.repeat && typeof node.repeat === "object") {
    for (const source of Object.values(node.repeat)) {
      if (typeof source !== "string" || argTypes[source]?.kind !== "array")
        throw new Error("Parallel repeat requires declared array arguments.");
    }
  }
  if (typeof node.repeat === "string") {
    const trimmed = node.repeat.trim();
    if (!/^\d+$/.test(trimmed)) {
      const match = trimmed.match(/^\{?([A-Za-z_][A-Za-z0-9_-]*)\.length\}?$/);
      if (
        !match ||
        (argTypes[match[1]]?.kind !== "array" &&
          !Array.isArray(defaults[match[1]]))
      )
        throw new Error(
          "Command template repeat must be a positive integer or {array.length} with an array argument/default.",
        );
    }
  }
  assertToolSafeRepeatConfig(node.template, argTypes, defaults);
  assertToolSafeRepeatConfig(node.recover, argTypes, defaults);
}

function listRecipeFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith(".json") || entry.name.endsWith(".md")),
    )
    .map((entry) => join(root, entry.name))
    .sort(
      (a, b) =>
        a
          .replace(/\.md$/, ".json")
          .localeCompare(b.replace(/\.md$/, ".json")) ||
        (a.endsWith(".json") ? -1 : 1),
    );
}

function getRecipeCommandTemplateConfig(
  config: TemplateRecipeConfig,
): CommandTemplates.CommandTemplateConfig {
  return (typeof config.template === "object" && config.template !== null
    ? config.template
    : config) as CommandTemplates.CommandTemplateConfig;
}

function getRecipeDiagnosticTemplateConfig(
  config: TemplateRecipeConfig,
): CommandTemplates.CommandTemplateObjectConfig {
  const templateConfig = getRecipeCommandTemplateConfig(config);
  return typeof templateConfig === "object" && !Array.isArray(templateConfig)
    ? {
        ...templateConfig,
        defaults: {
          ...(templateConfig.defaults ?? {}),
          ...(config.defaults ?? {}),
          ...(config.values ?? {}),
        },
      }
    : {
        defaults: { ...(config.defaults ?? {}), ...(config.values ?? {}) },
        template: templateConfig,
      };
}

function getRecipeConfigDiagnostics(
  file: string,
  config: TemplateRecipeConfig | undefined,
): string[] {
  if (!config) {
    const reason = RecipesReferences.diagnoseRawRecipeConfigFailure(file);
    return [`Invalid recipe: ${file}${reason ? `: ${reason}` : ""}`];
  }
  return CommandTemplates.getCommandTemplateWarnings(
    getRecipeDiagnosticTemplateConfig(config),
  ).map((warning) => `Recipe ${file}: ${warning}`);
}

function getRecipeRiskLabels(
  config: TemplateRecipeConfig | undefined,
): CommandTemplates.CommandTemplateRiskLabel[] {
  if (!config) return [];
  const labels = new Set(
    CommandTemplates.getCommandTemplateRiskLabels(
      getRecipeDiagnosticTemplateConfig(config),
    ),
  );
  if (config.async === true) labels.add("risk.long_running");
  return [
    "risk.shell",
    "risk.eval",
    "risk.destructive_fs",
    "risk.broad_fs_write",
    "risk.external_side_effect",
    "risk.secret_touching",
    "risk.network",
    "risk.long_running",
    "risk.platform_specific",
  ].filter((label): label is CommandTemplates.CommandTemplateRiskLabel =>
    labels.has(label as CommandTemplates.CommandTemplateRiskLabel),
  );
}

function readDiscoveredRecipe(
  root: string,
  file: string,
  priority: number,
  defaultTool = false,
  userRegistry = false,
  resolutionContext?: RecipeResolutionContext,
): DiscoveredRecipe {
  const id = RecipesReferences.getRecipeIdFromPath(file);
  try {
    const config = RecipesReferences.readResolvedRecipeConfig(file, [], {
      ...(userRegistry ? { recipeRoot: root } : {}),
      skillContext: resolutionContext?.activeSkills,
    });
    if ((userRegistry || defaultTool) && config) assertUserToolAllowed(config);
    const invalid = !config;
    const disabled = config?.disabled === true;
    return {
      id,
      path: file,
      root,
      priority,
      config,
      active: false,
      shadowed: false,
      invalid,
      disabled,
      tool: defaultTool && !disabled && !invalid,
      userRegistry,
      resolutionContext,
      diagnostics: getRecipeConfigDiagnostics(file, config),
      riskLabels: getRecipeRiskLabels(config),
      shadows: [],
    };
  } catch (error) {
    return {
      id,
      path: file,
      root,
      priority,
      active: false,
      shadowed: false,
      invalid: true,
      disabled: false,
      tool: false,
      userRegistry,
      resolutionContext,
      diagnostics: [
        `Recipe ${id} rejected: ${error instanceof Error ? error.message : String(error)}`,
      ],
      riskLabels: [],
      shadows: [],
    };
  }
}

function filesForSource(source: RecipesDiscoverySource): Array<{
  root: string;
  file: string;
  defaultTool: boolean;
  userRegistry: boolean;
  resolutionContext?: RecipeResolutionContext;
}> {
  const defaultTool = source.defaultTool === true;
  const userRegistry = source.userRegistry === true;
  if (source.file)
    return [
      {
        root: source.root ?? source.file,
        file: source.file,
        defaultTool,
        userRegistry,
        resolutionContext: source.resolutionContext,
      },
    ];
  return source.root
    ? listRecipeFiles(source.root).map((file) => ({
        root: source.root!,
        file,
        defaultTool,
        userRegistry,
        resolutionContext: source.resolutionContext,
      }))
    : [];
}

const WINDOWS_BROAD_WRITE_PRINCIPALS = [
  "Everyone",
  "BUILTIN\\Users",
  "Authenticated Users",
  "S-1-1-0",
  "S-1-5-11",
  "S-1-5-32-545",
];

const WINDOWS_WRITE_ACL_PATTERN = /\((?:[^)]*,)?(?:F|M|W|WD|AD|DC|GA|GW)(?:,[^)]*)?\)/i;

export function hasBroadWindowsWriteAcl(icaclsOutput: string): boolean {
  return icaclsOutput
    .split(/\r?\n/)
    .some((line) =>
      WINDOWS_BROAD_WRITE_PRINCIPALS.some((principal) =>
        line.includes(principal),
      ) && WINDOWS_WRITE_ACL_PATTERN.test(line),
    );
}

function getWindowsRecipeRootDiagnostics(root: string): string[] {
  try {
    const output = execFileSync("icacls", [root], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (!hasBroadWindowsWriteAcl(output)) return [];
    return [
      `Recipe root grants write access to broad Windows principals; review ACLs: ${root}`,
    ];
  } catch (error) {
    return [
      `Failed to inspect Windows ACL for recipe root ${root}: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
}

function getPosixRecipeRootDiagnostics(root: string): string[] {
  const diagnostics: string[] = [];
  const stat = statSync(root);
  if ((stat.mode & 0o002) !== 0) {
    diagnostics.push(
      `Recipe root is world-writable; review permissions: ${root}`,
    );
  }
  if ((stat.mode & 0o020) !== 0) {
    diagnostics.push(
      `Recipe root is group-writable; review ownership and permissions: ${root}`,
    );
  }
  return diagnostics;
}

function getRecipeRootDiagnostics(sources: RecipesDiscoverySource[]): string[] {
  const diagnostics: string[] = [];
  const roots = new Set(
    sources
      .map((source) => source.root)
      .filter((root): root is string => typeof root === "string"),
  );
  for (const root of roots) {
    try {
      if (!existsSync(root)) continue;
      diagnostics.push(
        ...(process.platform === "win32"
          ? getWindowsRecipeRootDiagnostics(root)
          : getPosixRecipeRootDiagnostics(root)),
      );
    } catch (error) {
      diagnostics.push(
        `Failed to inspect recipe root ${root}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return diagnostics;
}

export function discoverRecipeSources(
  sources: RecipesDiscoverySource[],
): RecipesDiscoveryResult {
  const entries = sources.flatMap((source, priority) =>
    filesForSource(source).map(
      ({ root, file, defaultTool, userRegistry, resolutionContext }) =>
        readDiscoveredRecipe(
          root,
          file,
          priority,
          defaultTool,
          userRegistry,
          resolutionContext,
        ),
    ),
  );
  const byId = new Map<string, DiscoveredRecipe[]>();
  for (const entry of entries) {
    const bucket = byId.get(entry.id) ?? [];
    bucket.push(entry);
    byId.set(entry.id, bucket);
  }

  const active = new Map<string, DiscoveredRecipe>();
  const diagnostics: string[] = getRecipeRootDiagnostics(sources);
  for (const [id, bucket] of byId) {
    bucket.sort(
      (a, b) =>
        a.priority - b.priority ||
        a.path
          .replace(/\.md$/, ".json")
          .localeCompare(b.path.replace(/\.md$/, ".json")) ||
        (a.path.endsWith(".json") ? -1 : 1),
    );
    const winner = bucket[0];
    winner.active = true;
    winner.shadows = bucket.slice(1).map((entry) => entry.path);
    active.set(id, winner);
    for (const shadow of bucket.slice(1)) {
      shadow.shadowed = true;
      if (winner.path.endsWith(".json") && shadow.path.endsWith(".md"))
        shadow.diagnostics.push(
          `Markdown recipe ${shadow.path} is shadowed by JSON recipe ${winner.path}`,
        );
    }
    if (winner.invalid)
      diagnostics.push(
        `Recipe ${id} is invalid and blocks lower-priority recipes`,
      );
    if (winner.disabled)
      diagnostics.push(
        `Recipe ${id} is disabled and blocks lower-priority recipes`,
      );
    if (winner.shadows.length > 0)
      diagnostics.push(
        `Recipe ${id} shadows ${winner.shadows.length} lower-priority recipe(s)`,
      );
    diagnostics.push(...winner.diagnostics);
  }

  return { active, entries, diagnostics };
}

function assertUserToolAllowed(cfg: TemplateRecipeConfig): void {
  if (cfg.native && cfg.native.operation !== "notify") throw new Error("Protected core Recipes cannot be registered as user tools");
}

function projectRegisteredTool(
  identity: string,
  path: string,
  cfg: TemplateRecipeConfig,
  userRegistry: boolean,
): RegisteredTool {
  assertUserToolAllowed(cfg);
  const description = cfg.description ?? `Execute template recipe: ${identity}`;
  const argTemplateConfig = Schema.toolArgumentTemplate(cfg.template, cfg.args, cfg.defaults);
  const explicitArgTypes = Object.fromEntries(
    (cfg.args ?? []).map((arg) => {
      const parsed = Schema.parseToolArgToken(String(arg));
      return [parsed.arg, parsed.type];
    }),
  );
  assertToolSafeRepeatConfig(
    argTemplateConfig,
    explicitArgTypes,
    { ...(cfg.defaults ?? {}), ...(cfg.values ?? {}) },
  );
  const inferredArgTypes = Schema.getTemplateArgTypes(argTemplateConfig);
  Schema.assertCompatibleToolArgTypes(explicitArgTypes, inferredArgTypes);
  const effectiveArgTypes = { ...inferredArgTypes, ...explicitArgTypes };
  const args = Schema.getToolArgNames(argTemplateConfig).filter(
    (arg) => !RecipesReferences.isRuntimeOwnedRecipeInput(arg),
  );
  const callerArgSet = new Set(args);
  const argTypes = Object.fromEntries(
    Object.entries(effectiveArgTypes).filter(([arg]) => callerArgSet.has(arg)),
  );
  const defaults = Object.fromEntries(
    Object.entries(cfg.defaults ?? {}).filter(([arg]) => callerArgSet.has(arg))
      .map(([key, value]) => [key, Array.isArray(value) ? JSON.stringify(value) : value] as const),
  );
  const storedArgs = cfg.args?.filter((arg) =>
    callerArgSet.has(Schema.parseToolArgToken(String(arg)).arg),
  );
  // Classify implicit parameters before activation, not while rendering a receipt
  // after effects. Keep per-use defaults on their leaves, not in tool.defaults.
  const inferredRequired = storedArgs === undefined && args.length
    ? Schema.getRequiredToolArgNames({ ...argTemplateConfig, args })
    : undefined;
  return {
    name: identity,
    description,
    template: path,
    ...(inferredRequired ? { inferredOptionalArgs: new Set(args.filter(arg => !inferredRequired.has(arg))) } : {}),
    recipe: cfg,
    args,
    defaults: Object.fromEntries(
      Object.entries(defaults).map(([key, value]) => [key, String(value)]),
    ),
    ...(Object.keys(argTypes).length > 0 ? { argTypes } : {}),
    ...(userRegistry ? { sourcePath: path } : {}),
    ...(storedArgs ? { storedArgs } : {}),
    ...(Object.keys(defaults).length > 0
      ? {
          storedDefaults: Object.fromEntries(
            Object.entries(defaults).map(([key, value]) => [
              key,
              String(value),
            ]),
          ),
        }
      : {}),
  };
}

export function summarizeRegisteredToolArgs(tool: RegisteredTool): {
  optional: string[];
  required: string[];
} {
  const publicArgs = tool.args.filter(
    (arg) => !RecipesReferences.isRuntimeOwnedRecipeInput(arg),
  );
  const inlineDefaults = Schema.getExplicitToolArgDefaults(tool.recipe?.args);
  const recipe = tool.recipe;
  const required = publicArgs.filter(
    (arg) =>
      !Object.hasOwn(tool.defaults, arg) &&
      !Object.hasOwn(recipe?.values ?? {}, arg) &&
      !Object.hasOwn(inlineDefaults, arg) &&
      !tool.inferredOptionalArgs?.has(arg),
  );
  const requiredSet = new Set(required);
  const optional = publicArgs.filter((arg) => !requiredSet.has(arg));
  if (recipe?.native?.operation === "notify") return { required: ["prompt"], optional: publicArgs.filter(arg => arg !== "prompt") };
  if (recipe?.async === true) {
    if (recipe.singleton !== true) optional.push("run_id");
    optional.push("transport_context");
  }
  return { optional, required };
}

function boundedAdmissionDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length <= 4096 ? message : `${message.slice(0, 4095)}…`;
}

export function admitUserRecipe(
  sourcePath: string,
  resolutionContext: RecipeResolutionContext,
  authoredRecipe?: Record<string, unknown>,
  userRegistry = true,
): UserRecipeAdmission {
  const identity = RecipesReferences.getRecipeIdFromPath(sourcePath);
  try {
    const effectiveRecipe = RecipesReferences.readResolvedRecipeConfig(
      sourcePath,
      [],
      {
        ...(authoredRecipe
          ? { authoredEntry: { path: sourcePath, recipe: authoredRecipe } }
          : {}),
        ...(userRegistry ? { recipeRoot: dirname(sourcePath) } : {}),
        skillContext: resolutionContext.activeSkills,
      },
    );
    if (!effectiveRecipe) {
      return {
        diagnostics: [
          authoredRecipe
            ? "Recipe must define a valid template."
            : RecipesReferences.diagnoseRawRecipeConfigFailure(sourcePath) ??
              "Recipe must define a valid template.",
        ],
        identity,
        sourcePath,
        validated: false,
      };
    }
    if (effectiveRecipe.disabled === true) {
      return {
        diagnostics: ["Recipe is disabled."],
        effectiveRecipe,
        identity,
        sourcePath,
        validated: false,
      };
    }
    const tool = projectRegisteredTool(
      identity,
      sourcePath,
      effectiveRecipe,
      userRegistry,
    );
    return {
      args: tool.args,
      argTypes: tool.argTypes,
      artifacts: effectiveRecipe.artifacts,
      async: effectiveRecipe.async === true,
      control: effectiveRecipe.control,
      defaults: effectiveRecipe.defaults,
      diagnostics: [],
      effectiveRecipe,
      identity,
      sourcePath,
      tool,
      validated: true,
    };
  } catch (error) {
    return {
      diagnostics: [boundedAdmissionDiagnostic(error)],
      identity,
      sourcePath,
      validated: false,
    };
  }
}

export function toRegisteredTool(
  entry: DiscoveredRecipe,
): RegisteredTool | undefined {
  if (!entry.tool || entry.invalid || entry.disabled || !entry.config)
    return undefined;
  if (entry.resolutionContext) {
    return admitUserRecipe(
      entry.path,
      entry.resolutionContext,
      undefined,
      entry.userRegistry,
    ).tool;
  }
  return projectRegisteredTool(
    entry.id,
    entry.path,
    entry.config,
    entry.userRegistry,
  );
}
