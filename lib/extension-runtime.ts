/**
 * Pi actor extension runtime coordinator.
 * Zones: extension session lifecycle, host tool adaptation, runtime service composition
 * Owns low-level Pi lifecycle effects and tool wrapping without owning event registration.
 */

import { join } from "node:path";
import * as CommandTemplates from "./command-templates.ts";
import { observeDirectActorInspectorList, readNamedDirectRunEvidence, readNamedDirectRunSummary, type DirectActorInspectorAccess, type DirectRunEvidenceRequest } from "./inspector.ts";
import * as Paths from "./paths.ts";
import { isDirectRunName } from "./runs-naming.ts";
import * as Pi from "./pi.ts";
import * as Prompts from "./prompts.ts";
import * as RecipeResolution from "./recipes-context.ts";
import * as RecipesReferences from "./recipes-references.ts";
import * as RunUiRuntime from "./run-ui-runtime.ts";
import * as RunsRetention from "./runs-retention.ts";
import * as Runtime from "./runtime.ts";
import { createSelfPromptDelivery, type SelfPrompt } from "./self-prompt.ts";
import { getProcessDeliveryOwnerId } from "./run-delivery-lineage.ts";
import * as Temp from "./temp.ts";
import { readDirectRunDisplayInventory, readDirectRunInventory, type DirectRunInventory, type DirectRunInventoryFilter } from "./runs-index.ts";
import * as Tools from "./tools.ts";
import * as ToolsResponse from "./tools-response.ts";
import { admitDirectRunSession, getRunStatus, killDirectRun, sendRunControl, startDirectSessionRun, teardownDirectSessionRuns, type AsyncRunMeta, type AsyncRunStartOptions, type AsyncRunStartParams } from "./async-runs.ts";

export interface ActorExtensionRuntime {
  beforeAgentStart(
    systemPrompt: string,
    skills: RecipesReferences.ActiveSkillRecipeSource[],
    ctx: Pi.ExtensionContext,
  ): { systemPrompt: string };
  discoverResources(metaUrl: string): { skillPaths: string[] } | undefined;
  getRunOwnerId(ctx: Pi.ExtensionContext): string;
  onInput(ctx: Pi.ExtensionContext): void;
  onAgentStart(ctx: Pi.ExtensionContext): void;
  onSelfPromptStart(details: unknown, ctx: Pi.ExtensionContext): void;
  onAgentSettled(ctx: Pi.ExtensionContext, aborted?: unknown): void;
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

export function createActorExtensionRuntime(
  pi: Pi.ExtensionAPI,
  directRunSessionRoot: string,
): ActorExtensionRuntime {
  let activeRunContext: Pi.ExtensionContext | undefined;
  let activeRunOwnerId: string | undefined;
  let sessionStartTicket: object | undefined;
  type ParentSession = {
    ownerId: string;
    sessionManager: Pi.ExtensionContext["sessionManager"];
    shutdownAdmitted: boolean;
    directTeardownFrame?: () => boolean;
  };
  let parentSession: ParentSession | undefined;
  const parentSessionsByContext = new WeakMap<Pi.ExtensionContext, ParentSession>();
  const seenParentManagers = new WeakSet<Pi.ExtensionContext["sessionManager"]>();
  const recipeResolutionContextsBySession = new Map<
    string,
    RecipeResolution.RecipeResolutionContext
  >();
  const getRunOwnerId = Pi.getSessionId;
  const getRecipeResolutionContext = (ctx: Pi.ExtensionContext) => {
    const sessionId = getRunOwnerId(ctx);
    const resolutionContext = recipeResolutionContextsBySession.get(sessionId);
    if (!resolutionContext) {
      throw new Error(
        `Recipe resolution context is unavailable for session ${sessionId}.`,
      );
    }
    return resolutionContext;
  };
  const directSessionContext = (ctx: Pi.ExtensionContext) => {
    const scope = parentSession, root = directRunSessionRoot, frame = scope?.directTeardownFrame;
    if (!scope || !frame) return undefined;
    const current = () => parentSession === scope && scope.shutdownAdmitted && activeRunOwnerId === scope.ownerId;
    const sessionIsCurrent = () => {
      if (!current()) return false;
      try {
        const known = parentSessionsByContext.get(ctx);
        return (!known || known === scope) && ctx.sessionManager === scope.sessionManager &&
          scope.sessionManager.getSessionId() === scope.ownerId && frame() && current();
      } catch { return false; }
    };
    return sessionIsCurrent() ? { root, ownerId: scope.ownerId, sessionIsCurrent } : undefined;
  };
  const observeDirectInventory = (binding: ReturnType<typeof directSessionContext>, filter?: string): Readonly<DirectRunInventory> =>
    binding ? readDirectRunInventory(binding.root, binding.ownerId, binding.sessionIsCurrent, filter)
      : Object.freeze({ state: "unavailable", reason: "session_unavailable" });
  let recipeReload: Runtime.RecipeToolReloadWatcher | undefined;
  let runUiRuntime: RunUiRuntime.RunUiRuntime;
  const selfPrompt = createSelfPromptDelivery(
    ({ customType, content, display, details }) => pi.sendMessage({ customType, content, display, details }, { deliverAs: "followUp", triggerTurn: true }),
    ctx => {
      const outcome = runUiRuntime.flushPriorityDelivery(ctx);
      if (outcome.delivered) return "delivered";
      return outcome.completionSendFailure ? "completion-send-failed" : "none";
    },
    activity => runUiRuntime.setSelfPromptActivity(activity),
  );
  const closeActiveSessionRuntimes = (): void => {
    runtime.revokeUserTools();
    selfPrompt.reset();
    const ownerId = activeRunOwnerId;
    activeRunContext = undefined;
    activeRunOwnerId = undefined;
    sessionStartTicket = undefined;
    runUiRuntime?.close();
    recipeReload?.close();
    if (ownerId) recipeResolutionContextsBySession.delete(ownerId);
  };
  RunUiRuntime.registerTranscriptRenderers(pi);
  runUiRuntime = RunUiRuntime.createRunUiRuntime({
    getActiveContext: () => activeRunContext,
    onCallbackError: closeActiveSessionRuntimes,
    onPriorityDelivery: kind => selfPrompt.onPriorityDelivery(kind),
    onVacantTurn: selfPrompt.onVacantTurn,
    pi,
  });
  const withCurrentThinkingContext = <T extends Tools.ActorToolDefinition>(
    definition: T,
  ): T => {
    if (typeof definition.execute !== "function") return definition;
    const execute = definition.execute as (...args: unknown[]) => unknown;
    return {
      ...definition,
      execute: async (...args: unknown[]) => {
        const nextArgs = [...args];
        const ctx = nextArgs[4];
        if (ctx && typeof ctx === "object") {
          const original = ctx as Pi.ExtensionContext;
          const direct = directSessionContext(original);
          const forwarded: Record<string, unknown> = {
            ...(ctx as Record<string, unknown>),
            recipeResolutionContext: getRecipeResolutionContext(original),
            getThinkingLevel: () => pi.getThinkingLevel(),
            requestSelfPrompt: (request: SelfPrompt) => {
              if (!direct || !runUiRuntime.isCurrentSessionContext(original)) throw new Error("Self-prompt session unavailable");
              if (getProcessDeliveryOwnerId()) throw new Error("Self-prompts require the coordinator");
              if (original.isIdle() || original.signal?.aborted) throw new Error("Self-prompts require active work");
              if (original.hasPendingMessages()) throw new Error("Pending input takes precedence over self-prompts");
              return selfPrompt.accept(request, direct.sessionIsCurrent);
            },
            // Route choice is made by the kernel, never by copied context data or a tool argument.
            launchRun: (params: AsyncRunStartParams, cwd: string, options: AsyncRunStartOptions) => {
              if (!direct) throw new Error("Flat Run launch session is unavailable or changed");
              return startDirectSessionRun(params, cwd, direct, options);
            },
            readDirectInventory: (): Readonly<DirectRunInventory> => direct
              ? readDirectRunDisplayInventory(direct.root, direct.ownerId, direct.sessionIsCurrent)
              : { state: "unavailable", reason: "session_unavailable" },
            // Exact-name selection in the bound session only; not a scan or replacement for owner/generation checks.
            directControlTarget: (run: string) => {
              const directory = direct && direct.sessionIsCurrent() === true ? Paths.directRunSessionPaths(direct.root, direct.ownerId)?.directory : undefined;
              if (!directory || typeof run !== "string" || !isDirectRunName(run)) return undefined;
              const stateDir = join(directory, run);
              try {
                const status = getRunStatus(stateDir);
                return direct!.sessionIsCurrent() === true ? { stateDir, status } : undefined;
              } catch { return undefined; }
            },
            readDirectSummary: (run: string) =>
              direct && readNamedDirectRunSummary(direct.root, direct.ownerId, run, direct.sessionIsCurrent),
            readSelfPromptStatus: () => direct && direct.sessionIsCurrent() ? selfPrompt.status() : undefined,
            readCompletionRecovery: () => direct && direct.sessionIsCurrent() ? runUiRuntime.completionRecovery() : undefined,
            createToolOutputDirectory: () => Temp.createToolOutputDirectory(direct),
            readRunReceiptSession: () => direct?.sessionIsCurrent() ? direct.ownerId : undefined,
          };
          nextArgs[4] = forwarded;
        }
        try {
          return ToolsResponse.spaceToolResult(await execute(...nextArgs));
        } catch (error) {
          throw ToolsResponse.spaceToolError(error);
        }
      },
    } as T;
  };
  // Bind both lifetimes to the same host context. The registry tracks ownership;
  // the extension must not keep another copy of a removed user tool.
  const registerTools = (definitions: Tools.ActorToolDefinition[]) =>
    Pi.registerToolDefinitions(pi, definitions.map(withCurrentThinkingContext));
  const runtime = Runtime.createAutoToolsRuntime({
    configPath: Paths.EXTENSION_RUNTIME_PATHS.configPath,
    exec: CommandTemplates.execCommandTemplate,
    getActiveTools: () => pi.getActiveTools(),
    getAllTools: () => pi.getAllTools(),
    registerTool: definition => registerTools([definition]),
    reservedToolNames: Tools.RESERVED_TOOL_NAMES,
    setActiveTools: (toolNames) => pi.setActiveTools(toolNames),
  });
  recipeReload = Runtime.createRecipeToolReloadWatcher(runtime, {
    getResolutionContext: () =>
      activeRunContext
        ? getRecipeResolutionContext(activeRunContext)
        : undefined,
    onCallbackError: closeActiveSessionRuntimes,
  });
  return {
    beforeAgentStart(systemPrompt, skills, ctx) {
      const sessionId = getRunOwnerId(ctx);
      const resolutionContext = RecipeResolution.createRecipeResolutionContext(
        sessionId,
        ctx.cwd,
        RecipesReferences.createActiveSkillRecipeContext(skills),
      );
      recipeResolutionContextsBySession.set(sessionId, resolutionContext);
      runtime.ensureDefaultSkillTools(resolutionContext);
      runtime.loadTools(ctx, resolutionContext);
      return {
        systemPrompt: `${systemPrompt}\n\n${Prompts.ONBOARDING_SYSTEM_PROMPT}`,
      };
    },
    discoverResources(metaUrl) {
      const skillPaths = Paths.getExistingExtensionSkillPaths(metaUrl);
      return skillPaths.length > 0 ? { skillPaths } : undefined;
    },
    getRunOwnerId,
    getDirectRunLauncher(ctx) {
      const binding = directSessionContext(ctx);
      if (!binding) return undefined;
      return params => {
        if (!binding.sessionIsCurrent()) throw new Error("Flat Run launch session is unavailable or changed");
        const skillContext = getRecipeResolutionContext(ctx).activeSkills;
        return startDirectSessionRun(params, ctx.cwd, binding, { skillContext });
      };
    },
    readDirectRunInventory(ctx, filter) {
      return observeDirectInventory(directSessionContext(ctx), filter);
    },
    readDirectRunEvidence(ctx, run, request) {
      const binding = directSessionContext(ctx);
      return binding && readNamedDirectRunEvidence(binding.root, binding.ownerId, run, binding.sessionIsCurrent, request);
    },
    getDirectRunInspector(ctx) {
        const binding = directSessionContext(ctx);
        if (!binding) return undefined;
        let revoked = false;
        const isCurrent = () => {
          if (!revoked) revoked = !binding.sessionIsCurrent();
          return !revoked;
        };
        return Object.freeze({ isCurrent,
          observeList: () => observeDirectActorInspectorList(binding.root, binding.ownerId, isCurrent, killDirectRun, sendRunControl) });
    },
    onInput(ctx) {
      if (runUiRuntime.isCurrentSessionContext(ctx)) selfPrompt.cancel();
    },
    onAgentStart(ctx) {
      if (runUiRuntime.isCurrentSessionContext(ctx)) selfPrompt.onBusy();
    },
    onSelfPromptStart(details, ctx) {
      if (runUiRuntime.isCurrentSessionContext(ctx)) selfPrompt.onSelfPromptStart(details);
    },
    onAgentSettled(ctx, aborted) {
      if (!runUiRuntime.isCurrentSessionContext(ctx)) return;
      if (aborted !== false) selfPrompt.cancel();
      const reportSettlementFault = () => {
        if (aborted !== false) return;
        try {
          if (runUiRuntime.isCurrentSessionContext(ctx)) selfPrompt.onSettlementFault(ctx);
        } catch { /* the original settlement fault remains exact */ }
      };
      let outcome: RunUiRuntime.PriorityDeliveryResult;
      try {
        outcome = runUiRuntime.flushPriorityDelivery(ctx);
      } catch (error) {
        reportSettlementFault();
        throw error;
      }
      if (outcome.completionSendFailure) {
        reportSettlementFault();
        throw outcome.completionSendFailure.error;
      }
      selfPrompt.onSettled(ctx, outcome.delivered || aborted !== false);
    },
    onTurnEnd(event, ctx) {
      if (runUiRuntime.isCurrentSessionContext(ctx)) selfPrompt.observeTurn(event, ctx);
      return runUiRuntime.onTurnEnd(event, ctx);
    },
    onContext(messages, ctx) {
      return runUiRuntime.projectContext(messages, ctx);
    },
    onSessionShutdown(reason, ctx) {
      const scope = parentSession;
      if (!scope?.shutdownAdmitted) return;
      const known = parentSessionsByContext.get(ctx);
      if (known && known !== scope) return;
      if (!known) {
        try {
          if (ctx.sessionManager !== scope.sessionManager || scope.sessionManager.getSessionId() !== scope.ownerId) return;
        } catch { return; /* Unknown invalidated wrappers cannot identify this lifetime. */ }
      }
      if (parentSession !== scope) return;
      // Consume before cleanup/teardown: stale or reentrant callbacks cannot stop a replacement.
      scope.shutdownAdmitted = false;
      parentSessionsByContext.set(ctx, scope);
      closeActiveSessionRuntimes();
      if (parentSession !== scope) return;
      recipeResolutionContextsBySession.delete(scope.ownerId);
      const frame = scope.directTeardownFrame;
      if (frame) {
        runUiRuntime.shutdown(reason, ctx, options =>
          teardownDirectSessionRuns(directRunSessionRoot, scope.ownerId, () => parentSession === scope && frame() && parentSession === scope, options));
      }
    },
    async onSessionStart(ctx, event) {
      runtime.revokeUserTools();
      selfPrompt.reset();
      const ticket = {};
      sessionStartTicket = ticket;
      parentSession = undefined;
      const sessionManager = ctx.sessionManager;
      const sessionId = sessionManager.getSessionId();
      if (sessionStartTicket !== ticket) return;
      const scopeBinding: ParentSession = { ownerId: sessionId, sessionManager,
        shutdownAdmitted: !seenParentManagers.has(sessionManager) && !parentSessionsByContext.has(ctx) };
      seenParentManagers.add(sessionManager);
      if (!parentSessionsByContext.has(ctx)) parentSessionsByContext.set(ctx, scopeBinding);
      parentSession = scopeBinding;
      recipeResolutionContextsBySession.set(
        sessionId,
        RecipeResolution.createEmptyRecipeResolutionContext(sessionId, ctx.cwd),
      );
      // Deferred compatibility dispatch needs activation only after the host binds its ports.
      // Its loadout hook hides declarations; explicit later loadout restrictions still win.
      pi.setActiveTools([...new Set([...pi.getActiveTools(), ...Object.keys(Tools.LEGACY_TOOL_NAMES)])]);
      ctx.ui.setWidget("zz-pi-actors-comms", undefined);
      activeRunContext = ctx;
      activeRunOwnerId = sessionId;
      runUiRuntime.close();
      recipeReload.close();
      await Temp.prepareExtensionTempDir(Paths.EXTENSION_RUNTIME_PATHS.tempDir);
      if (sessionStartTicket !== ticket || activeRunContext !== ctx || activeRunOwnerId !== sessionId) return;
      RunsRetention.cleanupExpiredRuns(directRunSessionRoot, sessionId);
      const current = () => parentSession === scopeBinding && sessionStartTicket === ticket && scopeBinding.shutdownAdmitted &&
        activeRunContext === ctx && activeRunOwnerId === sessionId;
      const reason = event?.reason;
      const retained = reason === "startup" || reason === "reload" || reason === "resume" || reason === "new" || reason === "fork"
        ? admitDirectRunSession(directRunSessionRoot, sessionId, () => current() &&
          ctx.sessionManager === sessionManager && sessionManager.getSessionId() === sessionId && current()) : undefined;
      if (retained && current()) runUiRuntime.start(ctx, sessionId, { root: directRunSessionRoot,
        isCurrent: () => current() && scopeBinding.directTeardownFrame?.() === true && current() });
      recipeReload.watch(ctx);
      if (!retained || !current()) return;
      if (!retained.unchanged()) { if (current()) runUiRuntime.close(); return; }
      if (!current()) return;
      scopeBinding.directTeardownFrame = retained.frame;
      runUiRuntime.primeDirectAttention(ctx);
    },
    registerCoreTools() {
      const definitions = Tools.createCoreActorToolDefinitions<Pi.ExtensionContext>({
          configPath: Paths.EXTENSION_RUNTIME_PATHS.configPath,
          getActiveTools: () => pi.getActiveTools(),
          getRecipeResolutionContext: () =>
            activeRunContext
              ? getRecipeResolutionContext(activeRunContext)
              : undefined,
          registryRuntime: runtime,
          setActiveTools: (toolNames) => pi.setActiveTools(toolNames),
        });
      const legacy = Tools.createLegacyActorToolDefinitions(definitions);
      registerTools([...definitions, ...legacy]);
    },
  };
}
