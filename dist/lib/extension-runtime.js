/**
 * Pi actor extension runtime coordinator.
 * Zones: extension session lifecycle, host tool adaptation, runtime service composition
 * Owns low-level Pi lifecycle effects and tool wrapping without owning event registration.
 */
import { join } from "node:path";
import * as CommandTemplates from "./command-templates.js";
import { observeDirectActorInspectorList, readNamedDirectRunEvidence, readNamedDirectRunSummary } from "./inspector.js";
import * as Paths from "./paths.js";
import { isDirectRunName } from "./runs-naming.js";
import * as Pi from "./pi.js";
import * as Prompts from "./prompts.js";
import * as RecipeResolution from "./recipes-context.js";
import * as RecipesReferences from "./recipes-references.js";
import * as RunUiRuntime from "./run-ui-runtime.js";
import * as RunsRetention from "./runs-retention.js";
import * as Runtime from "./runtime.js";
import { createSelfPromptDelivery } from "./self-prompt.js";
import { getProcessDeliveryOwnerId } from "./run-delivery-lineage.js";
import * as Temp from "./temp.js";
import { readDirectRunDisplayInventory, readDirectRunInventory } from "./runs-index.js";
import * as Tools from "./tools.js";
import * as ToolsResponse from "./tools-response.js";
import { admitDirectRunSession, getRunStatus, killDirectRun, sendRunControl, startDirectSessionRun, teardownDirectSessionRuns } from "./async-runs.js";
export function createActorExtensionRuntime(pi, directRunSessionRoot) {
    let activeRunContext;
    let activeRunOwnerId;
    let sessionStartTicket;
    let parentSession;
    const parentSessionsByContext = new WeakMap();
    const seenParentManagers = new WeakSet();
    const recipeResolutionContextsBySession = new Map();
    const getRunOwnerId = Pi.getSessionId;
    const getRecipeResolutionContext = (ctx) => {
        const sessionId = getRunOwnerId(ctx);
        const resolutionContext = recipeResolutionContextsBySession.get(sessionId);
        if (!resolutionContext) {
            throw new Error(`Recipe resolution context is unavailable for session ${sessionId}.`);
        }
        return resolutionContext;
    };
    const directSessionContext = (ctx) => {
        const scope = parentSession, root = directRunSessionRoot, frame = scope?.directTeardownFrame;
        if (!scope || !frame)
            return undefined;
        const current = () => parentSession === scope && scope.shutdownAdmitted && activeRunOwnerId === scope.ownerId;
        const sessionIsCurrent = () => {
            if (!current())
                return false;
            try {
                const known = parentSessionsByContext.get(ctx);
                return (!known || known === scope) && ctx.sessionManager === scope.sessionManager &&
                    scope.sessionManager.getSessionId() === scope.ownerId && frame() && current();
            }
            catch {
                return false;
            }
        };
        return sessionIsCurrent() ? { root, ownerId: scope.ownerId, sessionIsCurrent } : undefined;
    };
    const observeDirectInventory = (binding, filter) => binding ? readDirectRunInventory(binding.root, binding.ownerId, binding.sessionIsCurrent, filter)
        : Object.freeze({ state: "unavailable", reason: "session_unavailable" });
    let recipeReload;
    let runUiRuntime;
    const selfPrompt = createSelfPromptDelivery(({ customType, content, display, details }) => pi.sendMessage({ customType, content, display, details }, { deliverAs: "followUp", triggerTurn: true }), ctx => {
        const outcome = runUiRuntime.flushPriorityDelivery(ctx);
        if (outcome.delivered)
            return "delivered";
        return outcome.completionSendFailure ? "completion-send-failed" : "none";
    }, activity => runUiRuntime.setSelfPromptActivity(activity));
    const closeActiveSessionRuntimes = () => {
        runtime.revokeUserTools();
        selfPrompt.reset();
        const ownerId = activeRunOwnerId;
        activeRunContext = undefined;
        activeRunOwnerId = undefined;
        sessionStartTicket = undefined;
        runUiRuntime?.close();
        recipeReload?.close();
        if (ownerId)
            recipeResolutionContextsBySession.delete(ownerId);
    };
    RunUiRuntime.registerTranscriptRenderers(pi);
    runUiRuntime = RunUiRuntime.createRunUiRuntime({
        getActiveContext: () => activeRunContext,
        onCallbackError: closeActiveSessionRuntimes,
        onPriorityDelivery: kind => selfPrompt.onPriorityDelivery(kind),
        onVacantTurn: selfPrompt.onVacantTurn,
        pi,
    });
    const withCurrentThinkingContext = (definition) => {
        if (typeof definition.execute !== "function")
            return definition;
        const execute = definition.execute;
        return {
            ...definition,
            execute: async (...args) => {
                const nextArgs = [...args];
                const ctx = nextArgs[4];
                if (ctx && typeof ctx === "object") {
                    const original = ctx;
                    const direct = directSessionContext(original);
                    const forwarded = {
                        ...ctx,
                        recipeResolutionContext: getRecipeResolutionContext(original),
                        getThinkingLevel: () => pi.getThinkingLevel(),
                        requestSelfPrompt: (request) => {
                            if (!direct || !runUiRuntime.isCurrentSessionContext(original))
                                throw new Error("Self-prompt session unavailable");
                            if (getProcessDeliveryOwnerId())
                                throw new Error("Self-prompts require the coordinator");
                            if (original.isIdle() || original.signal?.aborted)
                                throw new Error("Self-prompts require active work");
                            if (original.hasPendingMessages())
                                throw new Error("Pending input takes precedence over self-prompts");
                            return selfPrompt.accept(request, direct.sessionIsCurrent);
                        },
                        // Route choice is made by the kernel, never by copied context data or a tool argument.
                        launchRun: (params, cwd, options) => {
                            if (!direct)
                                throw new Error("Flat Run launch session is unavailable or changed");
                            return startDirectSessionRun(params, cwd, direct, options);
                        },
                        readDirectInventory: () => direct
                            ? readDirectRunDisplayInventory(direct.root, direct.ownerId, direct.sessionIsCurrent)
                            : { state: "unavailable", reason: "session_unavailable" },
                        // Exact-name selection in the bound session only; not a scan or replacement for owner/generation checks.
                        directControlTarget: (run) => {
                            const directory = direct && direct.sessionIsCurrent() === true ? Paths.directRunSessionPaths(direct.root, direct.ownerId)?.directory : undefined;
                            if (!directory || typeof run !== "string" || !isDirectRunName(run))
                                return undefined;
                            const stateDir = join(directory, run);
                            try {
                                const status = getRunStatus(stateDir);
                                return direct.sessionIsCurrent() === true ? { stateDir, status } : undefined;
                            }
                            catch {
                                return undefined;
                            }
                        },
                        readDirectSummary: (run) => direct && readNamedDirectRunSummary(direct.root, direct.ownerId, run, direct.sessionIsCurrent),
                        readSelfPromptStatus: () => direct && direct.sessionIsCurrent() ? selfPrompt.status() : undefined,
                        readCompletionRecovery: () => direct && direct.sessionIsCurrent() ? runUiRuntime.completionRecovery() : undefined,
                        createToolOutputDirectory: () => Temp.createToolOutputDirectory(direct),
                        readRunReceiptSession: () => direct?.sessionIsCurrent() ? direct.ownerId : undefined,
                    };
                    nextArgs[4] = forwarded;
                }
                try {
                    return ToolsResponse.spaceToolResult(await execute(...nextArgs));
                }
                catch (error) {
                    throw ToolsResponse.spaceToolError(error);
                }
            },
        };
    };
    // Bind both lifetimes to the same host context. The registry tracks ownership;
    // the extension must not keep another copy of a removed user tool.
    const registerTools = (definitions) => Pi.registerToolDefinitions(pi, definitions.map(withCurrentThinkingContext));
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
        getResolutionContext: () => activeRunContext
            ? getRecipeResolutionContext(activeRunContext)
            : undefined,
        onCallbackError: closeActiveSessionRuntimes,
    });
    return {
        beforeAgentStart(systemPrompt, skills, ctx) {
            const sessionId = getRunOwnerId(ctx);
            const resolutionContext = RecipeResolution.createRecipeResolutionContext(sessionId, ctx.cwd, RecipesReferences.createActiveSkillRecipeContext(skills));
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
            if (!binding)
                return undefined;
            return params => {
                if (!binding.sessionIsCurrent())
                    throw new Error("Flat Run launch session is unavailable or changed");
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
            if (!binding)
                return undefined;
            let revoked = false;
            const isCurrent = () => {
                if (!revoked)
                    revoked = !binding.sessionIsCurrent();
                return !revoked;
            };
            return Object.freeze({ isCurrent,
                observeList: () => observeDirectActorInspectorList(binding.root, binding.ownerId, isCurrent, killDirectRun, sendRunControl) });
        },
        onInput(ctx) {
            if (runUiRuntime.isCurrentSessionContext(ctx))
                selfPrompt.cancel();
        },
        onAgentStart(ctx) {
            if (runUiRuntime.isCurrentSessionContext(ctx))
                selfPrompt.onBusy();
        },
        onSelfPromptStart(details, ctx) {
            if (runUiRuntime.isCurrentSessionContext(ctx))
                selfPrompt.onSelfPromptStart(details);
        },
        onAgentSettled(ctx, aborted) {
            if (!runUiRuntime.isCurrentSessionContext(ctx))
                return;
            if (aborted !== false)
                selfPrompt.cancel();
            const reportSettlementFault = () => {
                if (aborted !== false)
                    return;
                try {
                    if (runUiRuntime.isCurrentSessionContext(ctx))
                        selfPrompt.onSettlementFault(ctx);
                }
                catch { /* the original settlement fault remains exact */ }
            };
            let outcome;
            try {
                outcome = runUiRuntime.flushPriorityDelivery(ctx);
            }
            catch (error) {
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
            if (runUiRuntime.isCurrentSessionContext(ctx))
                selfPrompt.observeTurn(event, ctx);
            return runUiRuntime.onTurnEnd(event, ctx);
        },
        onContext(messages, ctx) {
            return runUiRuntime.projectContext(messages, ctx);
        },
        onSessionShutdown(reason, ctx) {
            const scope = parentSession;
            if (!scope?.shutdownAdmitted)
                return;
            const known = parentSessionsByContext.get(ctx);
            if (known && known !== scope)
                return;
            if (!known) {
                try {
                    if (ctx.sessionManager !== scope.sessionManager || scope.sessionManager.getSessionId() !== scope.ownerId)
                        return;
                }
                catch {
                    return; /* Unknown invalidated wrappers cannot identify this lifetime. */
                }
            }
            if (parentSession !== scope)
                return;
            // Consume before cleanup/teardown: stale or reentrant callbacks cannot stop a replacement.
            scope.shutdownAdmitted = false;
            parentSessionsByContext.set(ctx, scope);
            closeActiveSessionRuntimes();
            if (parentSession !== scope)
                return;
            recipeResolutionContextsBySession.delete(scope.ownerId);
            const frame = scope.directTeardownFrame;
            if (frame) {
                runUiRuntime.shutdown(reason, ctx, options => teardownDirectSessionRuns(directRunSessionRoot, scope.ownerId, () => parentSession === scope && frame() && parentSession === scope, options));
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
            if (sessionStartTicket !== ticket)
                return;
            const scopeBinding = { ownerId: sessionId, sessionManager,
                shutdownAdmitted: !seenParentManagers.has(sessionManager) && !parentSessionsByContext.has(ctx) };
            seenParentManagers.add(sessionManager);
            if (!parentSessionsByContext.has(ctx))
                parentSessionsByContext.set(ctx, scopeBinding);
            parentSession = scopeBinding;
            recipeResolutionContextsBySession.set(sessionId, RecipeResolution.createEmptyRecipeResolutionContext(sessionId, ctx.cwd));
            // Deferred compatibility dispatch needs activation only after the host binds its ports.
            // Its loadout hook hides declarations; explicit later loadout restrictions still win.
            pi.setActiveTools([...new Set([...pi.getActiveTools(), ...Object.keys(Tools.LEGACY_TOOL_NAMES)])]);
            ctx.ui.setWidget("zz-pi-actors-comms", undefined);
            activeRunContext = ctx;
            activeRunOwnerId = sessionId;
            runUiRuntime.close();
            recipeReload.close();
            await Temp.prepareExtensionTempDir(Paths.EXTENSION_RUNTIME_PATHS.tempDir);
            if (sessionStartTicket !== ticket || activeRunContext !== ctx || activeRunOwnerId !== sessionId)
                return;
            RunsRetention.cleanupExpiredRuns(directRunSessionRoot, sessionId);
            const current = () => parentSession === scopeBinding && sessionStartTicket === ticket && scopeBinding.shutdownAdmitted &&
                activeRunContext === ctx && activeRunOwnerId === sessionId;
            const reason = event?.reason;
            const retained = reason === "startup" || reason === "reload" || reason === "resume" || reason === "new" || reason === "fork"
                ? admitDirectRunSession(directRunSessionRoot, sessionId, () => current() &&
                    ctx.sessionManager === sessionManager && sessionManager.getSessionId() === sessionId && current()) : undefined;
            if (retained && current())
                runUiRuntime.start(ctx, sessionId, { root: directRunSessionRoot,
                    isCurrent: () => current() && scopeBinding.directTeardownFrame?.() === true && current() });
            recipeReload.watch(ctx);
            if (!retained || !current())
                return;
            if (!retained.unchanged()) {
                if (current())
                    runUiRuntime.close();
                return;
            }
            if (!current())
                return;
            scopeBinding.directTeardownFrame = retained.frame;
            runUiRuntime.primeDirectAttention(ctx);
        },
        registerCoreTools() {
            const definitions = Tools.createCoreActorToolDefinitions({
                configPath: Paths.EXTENSION_RUNTIME_PATHS.configPath,
                getActiveTools: () => pi.getActiveTools(),
                getRecipeResolutionContext: () => activeRunContext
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
