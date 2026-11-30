/**
 * Public tool access and ownership checks
 * Zones: session ownership, run launch and visibility guards, tool authorization errors
 * Owns the public tool handoff to kernel Run access and launch
 */
import * as AsyncRuns from "./async-runs.js";
import * as RunIndex from "./runs-index.js";
/** Argument selection and receipt handling stay in each adapter. */
export function launchToolRun(params, ctx, captureDraftRecipe) {
    const cwd = ctx.cwd;
    const options = { skillContext: ctx.recipeResolutionContext?.activeSkills, ...(captureDraftRecipe ? { captureDraftRecipe } : {}) };
    const launch = ctx.launchRun;
    if (launch == null)
        throw new Error("Flat Run launch session is unavailable or changed");
    return launch(params, cwd, options);
}
/** Inside an Actor a launch becomes a request to its coordinator; `undefined` means launch normally. */
export function forwardToolRunRequest(params, ctx, toolValues) {
    return AsyncRuns.forwardNestedLaunchRequest(getContextSessionId(ctx), params, ctx.cwd, { skillContext: ctx.recipeResolutionContext?.activeSkills }, toolValues);
}
export function getContextSessionId(ctx) {
    return ctx?.sessionManager?.getSessionId?.();
}
/** Optional post-launch navigation never fails or rolls back work already admitted by the launch owner. */
export function readRunFileNavigationForContext(status, ctx) {
    try {
        const readSession = ctx?.readRunReceiptSession;
        if (!readSession)
            return Object.freeze({ state: "unavailable", reason: "session_unavailable" });
        const sessionId = readSession();
        const changed = () => Object.freeze({ state: "unavailable", reason: "session_changed" });
        if (sessionId === undefined)
            return changed();
        const directory = Object.getOwnPropertyDescriptor(status, "state_dir");
        const navigation = RunIndex.readRunDirectoryNavigation(typeof directory?.value === "string" ? directory.value : "", status, sessionId);
        return readSession() === sessionId ? navigation : changed();
    }
    catch {
        return Object.freeze({ state: "unavailable", reason: "navigation_unavailable" });
    }
}
export function requireContextSessionId(ctx, actor) {
    const sessionId = getContextSessionId(ctx);
    if (!sessionId) {
        throw Object.assign(new Error(`${actor} reason=session_unavailable requires a current coordinator session; retry from an active coordinator session.`), { reason: "session_unavailable" });
    }
    return sessionId;
}
export function sessionMismatchError(input) {
    const ownerSession = input.expectedSession ?? "none";
    const currentSession = input.currentSession ?? "none";
    const actor = input.run ? `run:${input.run}` : (input.target ?? "session");
    return Object.assign(new Error(`${actor} reason=session_mismatch owner_session=${ownerSession} current_session=${currentSession} hint=actors_inspect`), {
        current_session: input.currentSession,
        hint: "actors_inspect",
        owner_session: input.expectedSession,
        reason: "session_mismatch",
        run: input.run,
        target: input.target,
    });
}
export function assertRunStatusAccessibleToContext(runId, status, ctx) {
    const sessionId = requireContextSessionId(ctx, `run:${runId}`);
    const ownerId = typeof status.ownerId === "string" && status.ownerId
        ? status.ownerId
        : undefined;
    if (ownerId !== sessionId) {
        throw sessionMismatchError({
            currentSession: sessionId,
            expectedSession: ownerId,
            run: runId,
        });
    }
    return status;
}
