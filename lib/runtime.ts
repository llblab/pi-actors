/**
 * Tool registry runtime coordinator
 * Zones: runtime coordination, registry loading, pi tools
 * Owns persisted tool loading, reserved-name guards, runtime registration, and warning notification
 */

import { existsSync, mkdirSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join } from "node:path";

import * as Config from "./config.ts";
import { withFileMutationLock, writeTextAtomic } from "./file-state.ts";
import * as Identity from "./identity.ts";
import type { RegisteredToolExec } from "./execution.ts";
import * as Paths from "./paths.ts";
import { registrationNextActions } from "./prompts.ts";
import type { RecipeResolutionContext } from "./recipes-context.ts";
import * as RecipesDiscovery from "./recipes-discovery.ts";
import * as RecipesReferences from "./recipes-references.ts";
import * as ToolsLocal from "./tools-local.ts";
import * as ToolsResponse from "./tools-response.ts";

export interface RuntimeContext {
  hasUI: boolean;
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

/** Bundled logical Skill Recipes seeded as persistent user tools when absent. */
export const DEFAULT_SKILL_TOOLS = Object.freeze([
  Object.freeze({ from: "swarm/subagent", name: "subagent" }),
  Object.freeze({ from: "actors/notify", name: "actors_notify" }),
]);

export interface RuntimeToolActivation {
  active_tool: boolean;
  activation: "current_session" | "unverified";
  callable_now: boolean;
  host_registered: boolean;
}

type HostTools = Array<{ name: string; sourceInfo?: { path: string } }>;

export interface ToolRegistryRuntimeDeps {
  configPath: string;
  exec: RegisteredToolExec;
  recipeRoot?: string;
  getActiveTools?: () => string[];
  getAllTools?: () => HostTools;
  registerTool: (
    definition: ReturnType<typeof ToolsLocal.createRuntimeToolDefinition>,
  ) => void;
  reservedToolNames: Set<string>;
  setActiveTools?: (toolNames: string[]) => void;
}

export interface RecipeRegistryStatus {
  active_tool_count: number;
  last_scan_counts: { active: number; rejected: number; scanned: number };
  last_scan_at?: string;
  registry_generation: number;
  resolution_generation?: string;
  watch_status: "closed" | "failed" | "watching_parent" | "watching_root";
  watched_root: string;
}

export interface ToolRegistryRuntime {
  revokeUserTools(): void;
  ensureDefaultSkillTools(resolutionContext?: RecipeResolutionContext): void;
  getStatus(): RecipeRegistryStatus;
  getToolStatus(name: string): Record<string, unknown> | undefined;
  getToolNameBlocker(name: string): string | undefined;
  getTools(): Map<string, Config.RegisteredTool>;
  loadTools(
    ctx: RuntimeContext,
    resolutionContext?: RecipeResolutionContext,
  ): void;
  notify(
    ctx: RuntimeContext,
    message: string,
    type: "info" | "warning" | "error",
  ): void;
  registerRuntimeTool(cfg: Config.RegisteredTool): RuntimeToolActivation;
  setWatchStatus(status: RecipeRegistryStatus["watch_status"]): void;
}

export interface RecipeToolReloadWatcher {
  close(): void;
  watch(ctx: RuntimeContext): void;
}

export function createAutoToolsRuntime(
  deps: ToolRegistryRuntimeDeps,
): ToolRegistryRuntime {
  const tools = new Map<string, Config.RegisteredTool>();
  // A fresh object fences A → B → A. Revoked names remain until discovery
  // can deactivate only the declarations that the host still attributes to us.
  const bindings = new Map<string, { fingerprint: string } | undefined>();
  // Host declarations survive deactivation; retain their observed provenance separately.
  const runtimeToolSources = new Map<string, string | undefined>();
  const recipeRoot = deps.recipeRoot ?? Paths.getRecipeRoot();
  const status: RecipeRegistryStatus = {
    active_tool_count: 0,
    last_scan_counts: { active: 0, rejected: 0, scanned: 0 },
    registry_generation: 0,
    watch_status: "closed",
    watched_root: recipeRoot,
  };
  function notify(
    ctx: RuntimeContext,
    message: string,
    type: "info" | "warning" | "error",
  ) {
    if (ctx.hasUI) ctx.ui.notify(message, type);
  }
  function getToolNameBlocker(name: string, hostTools?: HostTools): string | undefined {
    const normalized = Identity.normalizeToolName(name);
    if ([...deps.reservedToolNames].some((reserved) => Identity.normalizeToolName(reserved) === normalized))
      return `Reserved tool name: ${name}`;
    const foreign = (hostTools ?? deps.getAllTools?.())?.find((tool) =>
      Identity.normalizeToolName(tool.name) === normalized &&
      !(tool.name === name && runtimeToolSources.has(name) &&
        tool.sourceInfo?.path === runtimeToolSources.get(name)));
    return foreign ? `Host tool name collision: ${name} conflicts with ${foreign.name}` : undefined;
  }
  function getToolFingerprint(cfg: Config.RegisteredTool): string {
    return JSON.stringify({
      args: cfg.args,
      argTypes: cfg.argTypes,
      defaults: cfg.defaults,
      description: cfg.description,
      recipe: cfg.recipe,
      template: cfg.template,
    });
  }
  function registeredToolSource(cfg: Config.RegisteredTool): string {
    const raw = cfg.sourcePath
      ? RecipesReferences.readRawRecipeConfig(cfg.sourcePath)
      : undefined;
    const template = raw?.template;
    if (
      typeof template === "string" &&
      /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(template)
    ) {
      return template;
    }
    if (
      typeof template === "string" &&
      (template.endsWith(".json") || template.endsWith(".md"))
    ) {
      return `<explicit-file:${basename(template)}>`;
    }
    return "template";
  }
  function deactivateMissingRuntimeTools(): void {
    const stale = [...bindings.keys()].filter((name) => !tools.has(name));
    if (stale.length === 0) return;
    const hostTools = deps.getAllTools?.();
    const staleOwned = stale.filter((name) => !hostTools || hostTools.some((tool) =>
      tool.name === name && tool.sourceInfo?.path === runtimeToolSources.get(name)));
    for (const name of stale) bindings.delete(name);
    if (!deps.getActiveTools || !deps.setActiveTools) return;
    const staleSet = new Set(staleOwned);
    deps.setActiveTools(
      deps.getActiveTools().filter((name) => !staleSet.has(name)),
    );
  }
  function activationFor(name: string, hostTools = deps.getAllTools?.()): RuntimeToolActivation {
    const hostRegistered = hostTools?.some((tool) => tool.name === name) ?? false;
    const activeTool = deps.getActiveTools?.().includes(name) ?? false;
    return {
      active_tool: activeTool,
      activation:
        hostRegistered && activeTool ? "current_session" : "unverified",
      callable_now: hostRegistered && activeTool,
      host_registered: hostRegistered,
    };
  }
  function ownedActivation(name: string) {
    const hostTools = deps.getAllTools?.();
    return getToolNameBlocker(name, hostTools) ? undefined : activationFor(name, hostTools);
  }
  function bindTool(cfg: Config.RegisteredTool, reuse: boolean): void {
    const fingerprint = getToolFingerprint(cfg);
    const name = cfg.name;
    // Only an uninterrupted discovery pass can reuse a declaration. Explicit
    // re-registration (including a re-enable or rollback) gets a fresh handle.
    if (!reuse || bindings.get(name)?.fingerprint !== fingerprint) {
      const binding = { fingerprint };
      const assertCurrent = (context: RecipeResolutionContext | undefined, source?: Record<string, unknown>) => {
        const current = () => bindings.get(name) === binding && tools.has(name);
        if (!current()) throw new Error("Stale Recipe tool binding.");
        const activation = ownedActivation(name);
        if (!activation || (deps.getAllTools && !activation.host_registered) || (deps.getActiveTools && !activation.active_tool))
          throw new Error("Recipe tool is inactive or stale; check the current session's tools.");
        // Compare, never substitute: the original schema and executor are inseparable.
        // Reuse the invocation's Skill snapshot and the already-read wrapper, not ambient discovery.
        if (cfg.sourcePath && context && source) {
          const observed = RecipesDiscovery.admitUserRecipe(cfg.sourcePath, context, source);
          if (!observed.tool || getToolFingerprint(observed.tool) !== fingerprint)
            throw new Error("Recipe tool changed or is unavailable; check the active definition before calling again.");
        }
        if (!current()) throw new Error("Stale Recipe tool binding.");
      };
      deps.registerTool(ToolsLocal.createRuntimeToolDefinition(cfg, deps.exec, assertCurrent));
      runtimeToolSources.set(name, deps.getAllTools?.().find(tool => tool.name === name)?.sourceInfo?.path);
      bindings.set(name, binding);
    }
    if (deps.getActiveTools && deps.setActiveTools) {
      deps.setActiveTools([
        ...new Set([...deps.getActiveTools(), cfg.name]),
      ]);
    }
  }
  function isStartupActionableRegistryWarning(warning: string): boolean {
    if (warning.includes(" shadows ")) return false;
    if (
      warning.includes("invokes bash;") &&
      warning.includes("trusted executable content")
    )
      return false;
    if (
      warning.includes("invokes bash;") &&
      warning.includes("shell scripts are trusted executable content")
    )
      return false;
    return true;
  }

  function formatRecipeToolWarnings(warnings: string[]): string {
    const shadowed = warnings.filter((warning) =>
      warning.includes(" shadows "),
    );
    const skipped = warnings.filter((warning) =>
      warning.includes(" could not be exposed as a tool:"),
    );
    const other = warnings.filter(
      (warning) => !shadowed.includes(warning) && !skipped.includes(warning),
    );
    const lines = ["pi-actors recipe registry warning"];
    const groups: Array<[string, number, number]> = [];
    if (shadowed.length > 0) {
      lines.push("User recipes shadow lower-priority user sources:");
      const start = lines.length;
      lines.push(...shadowed.map((warning) => `• ${warning}`));
      groups[groups.length] = ["shadowed_sources", start, lines.length];
    }
    if (skipped.length > 0) {
      lines.push("Recipes skipped from tool exposure:");
      const start = lines.length;
      lines.push(...skipped.map((warning) => `• ${warning}`));
      groups[groups.length] = ["skipped_tool_exposure", start, lines.length];
    }
    if (other.length > 0) {
      lines.push("Other registry diagnostics:");
      const start = lines.length;
      lines.push(...other.map((warning) => `• ${warning}`));
      groups[groups.length] = ["other_diagnostics", start, lines.length];
    }
    lines.push("Next: fix or remove the listed Recipe files.");
    // Preserve the original layout join/coercion and its faults before projecting owned warning slots.
    void `${lines.join("\n")}\n`;
    let text = ToolsResponse.formatMarkdownField("report", "pi-actors recipe registry warning");
    for (const [key, start, end] of groups) {
      text += `\n- ${key}:`;
      for (let index = start; index < end; index++) {
        const value = lines[index].slice(2);
        text += "\n" + (value.isWellFormed() ? ToolsResponse.formatMarkdownField("warning", value, 1)
          : "  - warning:\n    - result: unavailable\n    - reason: malformed_selected_text");
      }
    }
    return text + "\n" + ToolsResponse.formatMarkdownField("instruction", "Next: fix or remove the listed Recipe files.") + "\n";
  }
  /**
   * Seeds persistent user tools from bundled logical Skill Recipes.
   * Never overwrites an existing file (customized, disabled, or enrolled profiles) and
   * never touches a name the host or kernel already claims. Best effort: loadTools
   * remains the one owner of admission results and warnings.
   */
  function ensureDefaultSkillTools(resolutionContext?: RecipeResolutionContext): void {
    if (!resolutionContext) return;
    for (const entry of DEFAULT_SKILL_TOOLS) {
      try {
        if (!RecipesReferences.resolveRecipeReferencePath(
          entry.from,
          recipeRoot,
          resolutionContext.activeSkills,
        )) continue;
        if (getToolNameBlocker(entry.name)) continue;
        const targetPath = join(recipeRoot, `${entry.name}.json`);
        // Discovery prefers JSON; seeding it over an existing Markdown Recipe would shadow the user's choice.
        const occupied = () => existsSync(targetPath) || existsSync(join(recipeRoot, `${entry.name}.md`));
        if (occupied()) continue;
        const authored = { template: entry.from };
        mkdirSync(recipeRoot, { recursive: true });
        withFileMutationLock(targetPath, () => {
          if (occupied()) return;
          const candidate = RecipesDiscovery.admitUserRecipe(targetPath, resolutionContext, authored);
          if (candidate.validated && candidate.tool) {
            writeTextAtomic(targetPath, `${JSON.stringify(authored, null, 2)}\n`, { exclusive: true });
          }
        });
      } catch {
        /* Bootstrap is best effort; the next before_agent_start retries from the observed tool state. */
      }
    }
  }
  function loadTools(
    ctx: RuntimeContext,
    resolutionContext?: RecipeResolutionContext,
  ) {
    const warnings: string[] = [];
    const discovered = RecipesDiscovery.discoverRecipeSources([
      {
        root: recipeRoot,
        defaultTool: true,
        userRegistry: true,
        resolutionContext,
      },
    ]);
    warnings.push(...discovered.diagnostics);
    const previous = new Set(tools.keys());
    tools.clear();
    for (const entry of discovered.active.values()) {
      try {
        const cfg = RecipesDiscovery.toRegisteredTool(entry);
        if (cfg) tools.set(cfg.name, cfg);
      } catch (error) {
        warnings.push(
          `Recipe ${entry.id} could not be exposed as a tool: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    deactivateMissingRuntimeTools();
    for (const cfg of tools.values()) {
      const blocker = getToolNameBlocker(cfg.name);
      if (blocker) {
        warnings.push(blocker);
        tools.delete(cfg.name);
        bindings.delete(cfg.name);
        continue;
      }
      bindTool(cfg, previous.has(cfg.name));
    }
    status.active_tool_count = tools.size;
    status.last_scan_at = new Date().toISOString();
    status.last_scan_counts = {
      active: tools.size,
      rejected: discovered.entries.filter((entry) => entry.invalid).length,
      scanned: discovered.entries.length,
    };
    status.registry_generation += 1;
    status.resolution_generation = resolutionContext?.generation;
    const startupWarnings = warnings.filter(isStartupActionableRegistryWarning);
    if (startupWarnings.length > 0) {
      notify(ctx, formatRecipeToolWarnings(startupWarnings), "warning");
    }
  }
  return {
    revokeUserTools() {
      tools.clear();
      for (const name of bindings.keys()) bindings.set(name, undefined);
    },
    ensureDefaultSkillTools,
    getStatus: () => ({
      ...status,
      last_scan_counts: { ...status.last_scan_counts },
    }),
    getToolStatus: (name) => {
      const cfg = tools.get(name);
      const activation = cfg && ownedActivation(name);
      if (!cfg || !activation) return undefined;
      const args = RecipesDiscovery.summarizeRegisteredToolArgs(cfg);
      return {
        ...activation,
        activation_boundary: activation.callable_now
          ? "current_session"
          : !activation.host_registered
            ? "host_registration"
            : "active_tool_set",
        persisted: Boolean(cfg.sourcePath),
        registry_active: true,
        source: registeredToolSource(cfg),
        required_args: args.required,
        optional_args: args.optional,
        next_actions: registrationNextActions(name, activation.callable_now),
      };
    },
    getToolNameBlocker,
    getTools: () => tools,
    loadTools,
    notify,
    registerRuntimeTool(cfg) {
      const blocker = getToolNameBlocker(cfg.name);
      if (blocker) throw new Error(blocker);
      bindTool(cfg, false);
      return activationFor(cfg.name);
    },
    setWatchStatus: (watchStatus) => {
      status.watch_status = watchStatus;
    },
  };
}

export interface RecipeToolReloadWatcherDeps {
  exists?: (path: string) => boolean;
  getResolutionContext?: () => RecipeResolutionContext | undefined;
  onCallbackError?: (error: unknown) => void;
  recipeRoot?: string;
  reloadDelayMs?: number;
  watchPath?: typeof watch;
}

export function createRecipeToolReloadWatcher(
  runtime: Pick<ToolRegistryRuntime, "loadTools"> &
    Partial<Pick<ToolRegistryRuntime, "setWatchStatus">>,
  deps: RecipeToolReloadWatcherDeps = {},
): RecipeToolReloadWatcher {
  const pathExists = deps.exists ?? existsSync;
  const watchPath = deps.watchPath ?? watch;
  let reloadTimeout: NodeJS.Timeout | undefined;
  let rootWatcher: FSWatcher | undefined;
  let parentWatcher: FSWatcher | undefined;
  let failureNotified = false;
  let notifyAfterReload = false;
  const setWatchStatus = (watchStatus: RecipeRegistryStatus["watch_status"]): void =>
    runtime.setWatchStatus?.(watchStatus);
  const close = (): void => {
    const closingRoot = rootWatcher;
    rootWatcher = undefined;
    closingRoot?.close();
    const closingParent = parentWatcher;
    parentWatcher = undefined;
    closingParent?.close();
    if (reloadTimeout) clearTimeout(reloadTimeout);
    reloadTimeout = undefined;
    notifyAfterReload = false;
    setWatchStatus("closed");
  };
  const reportCallbackError = (error: unknown): void => {
    try {
      deps.onCallbackError?.(error);
    } catch {
      /* host callback containment must remain no-throw */
    }
  };
  const notifyFailure = (ctx: RuntimeContext): void => {
    if (failureNotified) return;
    failureNotified = true;
    setWatchStatus("failed");
    try {
      ctx.ui.notify(
        "- report: Recipe live reload watcher failed\n- instruction: restart the session or use actors_tool_register again to refresh recipe tools.",
        "warning",
      );
    } catch (error) {
      reportCallbackError(error);
    }
  };
  const scheduleReload = (
    ctx: RuntimeContext,
    notifyActiveChange = false,
  ): void => {
    failureNotified = false;
    notifyAfterReload ||= notifyActiveChange;
    if (reloadTimeout) clearTimeout(reloadTimeout);
    reloadTimeout = setTimeout(() => {
      reloadTimeout = undefined;
      try {
        runtime.loadTools(ctx, deps.getResolutionContext?.());
        if (notifyAfterReload) {
          ctx.ui.notify("- report: Recipe tools refreshed from ~/.pi/agent/recipes", "info");
        }
        notifyAfterReload = false;
      } catch (error) {
        notifyFailure(ctx);
        reportCallbackError(error);
      }
    }, deps.reloadDelayMs ?? 150);
    reloadTimeout.unref?.();
  };
  const watchParent = (ctx: RuntimeContext, recipeRoot: string): void => {
    if (parentWatcher || rootWatcher) return;
    const parent = dirname(recipeRoot);
    if (!pathExists(parent)) {
      notifyFailure(ctx);
      return;
    }
    try {
      const watcher = watchPath(parent, (_event, changedFile) => {
        if (parentWatcher !== watcher) return;
        if (
          changedFile &&
          String(changedFile) !== basename(recipeRoot) &&
          !pathExists(recipeRoot)
        ) {
          return;
        }
        if (!pathExists(recipeRoot)) return;
        parentWatcher = undefined;
        watcher.close();
        watchRoot(ctx, recipeRoot);
        scheduleReload(ctx, true);
      });
      parentWatcher = watcher;
      setWatchStatus("watching_parent");
      watcher.on("error", () => {
        if (parentWatcher !== watcher) return;
        parentWatcher = undefined;
        watcher.close();
        notifyFailure(ctx);
      });
    } catch {
      notifyFailure(ctx);
    }
  };
  const watchRoot = (ctx: RuntimeContext, recipeRoot: string): void => {
    if (rootWatcher) return;
    if (!pathExists(recipeRoot)) {
      watchParent(ctx, recipeRoot);
      return;
    }
    try {
      const watcher = watchPath(recipeRoot, (_event, changedFile) => {
        if (rootWatcher !== watcher) return;
        if (!pathExists(recipeRoot)) {
          rootWatcher = undefined;
          watcher.close();
          scheduleReload(ctx, true);
          watchParent(ctx, recipeRoot);
          return;
        }
        const relativeChange = changedFile ? String(changedFile) : "";
        const firstSegment = relativeChange.split(/[\\/]/u)[0];
        scheduleReload(ctx, Boolean(relativeChange) && firstSegment !== "drafts");
      });
      rootWatcher = watcher;
      setWatchStatus("watching_root");
      watcher.on("error", () => {
        if (rootWatcher !== watcher) return;
        rootWatcher = undefined;
        watcher.close();
        if (pathExists(recipeRoot)) notifyFailure(ctx);
        else watchParent(ctx, recipeRoot);
      });
    } catch {
      notifyFailure(ctx);
    }
  };
  return {
    close,
    watch(ctx: RuntimeContext): void {
      if (rootWatcher || parentWatcher) return;
      watchRoot(ctx, deps.recipeRoot ?? Paths.getRecipeRoot());
    },
  };
}
