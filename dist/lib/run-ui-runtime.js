/**
 * Ambient run observability runtime.
 * Zones: run watcher lifecycle, terminal reconciliation, owned-session delivery and terminal activity
 * Owns the Run UI for one admitted session and its callback-generation fences; excludes actor execution semantics and numbered streams.
 */
import { isDeepStrictEqual } from "node:util";
import { Box, Container, Markdown, Spacer, Text, stripTerminalSequences } from "@earendil-works/pi-tui";
import * as AsyncRuns from "./async-runs.js";
import * as Limits from "./limits.js";
import * as Observability from "./observability.js";
import * as Pi from "./pi.js";
import * as RunDelivery from "./run-delivery.js";
import * as RunDeliveryLineage from "./run-delivery-lineage.js";
import { observeNamedRunIdentity } from "./runs-identity.js";
import * as RunIndex from "./runs-index.js";
import { formatYamlNotice } from "./tools-response.js";
import { SELF_PROMPT_CUSTOM_TYPE } from "./self-prompt.js";
function sameDeliveryCapture(left, right) {
    const capture = ({ phase: _phase, queued_at: _queued, presented_at: _presented, attempts: _attempts, last_error: _error, last_failed_at: _failed, ...facts }) => facts;
    return isDeepStrictEqual(capture(left), capture(right));
}
function formatSteerDiagnosticMessage(eventId, stage, message) {
    let end = Math.min(message.length, 240);
    const last = message.charCodeAt(end - 1), next = message.charCodeAt(end);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff)
        end -= 1;
    const preview = message.slice(0, end), clipped = end < message.length;
    // The 240-pair-aligned preview and its explicit unknown-loss marker are unchanged; only metadata is YAML.
    const diagnostic = Buffer.from(preview).toString("utf8") !== preview
        ? { diagnostic: "unavailable", diagnostic_reason: "malformed legacy preview", diagnostic_omission: "[omitted: unknown]" }
        : { diagnostic: preview + (clipped ? "…" : ""), ...(clipped ? { diagnostic_omission: "[omitted: unknown]" } : {}) };
    return formatYamlNotice({ event: eventId, attention: "steer", stage,
        result: stage === "admission" ? "remains retryable" : "request failed",
        ...(stage === "delivery" ? { delivery: "unconfirmed", presentation: "unconfirmed" } : {}),
        ...diagnostic });
}
/** Transcript-only view of the exact delivered content; never re-read a Run or infer body labels. */
export function registerTranscriptRenderers(pi) {
    pi.registerMessageRenderer(SELF_PROMPT_CUSTOM_TYPE, (message, { outputPad }, theme) => {
        if (typeof message.content !== "string")
            return undefined;
        const box = new Box(outputPad, 1, line => theme.bg("customMessageBg", line));
        box.addChild(new Text(theme.fg("customMessageLabel", theme.bold("[actors-notify]")), 0, 0));
        box.addChild(new Spacer(1));
        box.addChild(new Markdown(message.content, 0, 0, Pi.getMarkdownTheme(), {
            color: line => theme.fg("customMessageText", line),
        }));
        return box;
    });
    pi.registerMessageRenderer(Pi.RUN_COMPLETION_BATCH_CUSTOM_TYPE, (message, { expanded, outputPad }, theme) => {
        if (typeof message.content !== "string")
            return undefined;
        let presentation;
        try {
            presentation = Object.getOwnPropertyDescriptor(message.details, "pi_actors_presentation")?.value;
        }
        catch { /* no layout hint */ }
        const view = RunDelivery.readRunCompletionPresentation(message.content, presentation);
        if (!view)
            return undefined;
        if (!expanded && view.segments) {
            const component = new Container(), markdownTheme = { ...Pi.getMarkdownTheme(), codeBlockIndent: "" };
            component.addChild(new Spacer(1));
            const addPiece = (body, text, color) => component.addChild(body
                ? new Markdown(text, outputPad, 0, markdownTheme, { color: value => theme.fg("customMessageText", value) })
                : new Text(theme.fg(color, text), outputPad, 0));
            let pieces = 0;
            for (const segment of view.segments) {
                // Only compiler separator/marker chunks drive spacing; whitespace bodies remain Markdown.
                if (segment.kind === "separator" || (segment.kind === "marker" && /^\n+$/u.test(segment.text)))
                    continue;
                if (pieces++)
                    component.addChild(new Spacer(1));
                addPiece(segment.kind === "body", stripTerminalSequences(segment.text).replaceAll(/\r\n|\r/gu, "\n"), "muted");
            }
            component.addChild(new Spacer(1));
            return component;
        }
        const text = expanded ? message.content : view.text;
        return new Text(theme.fg("customMessageText", stripTerminalSequences(text).replaceAll(/\r\n|\r/gu, "\n")), outputPad, 1);
    });
}
export function createRunUiRuntime(deps) {
    let directSession;
    let directAttention;
    let directSteerSends = new Set();
    let activeContext;
    let activeOwnerId;
    let sessionTicket;
    let sessionManager;
    const contextTickets = new WeakMap();
    const seenManagers = new WeakSet();
    let deliveryTimeout;
    let notifyTimeout;
    let recoverQueuedSteers = false;
    // One proposal emitted by this lifetime's onTurnEnd; cleared on close, start and acceptance.
    let outstandingDraftBatchId;
    // Set only by a confirmed conflict/unknown recovery observation; cleared on acceptance or lifetime reset.
    let completionRecovery;
    let running = false;
    let lastWatcherDiagnosticId = 0;
    const deliveryObservation = Observability.createRunUiObservationState();
    let watcher;
    let reconciliation;
    let activityDisplay;
    const clearActivity = (display = activityDisplay) => {
        if (!display || display !== activityDisplay)
            return;
        activityDisplay = undefined;
        if (display.blink)
            clearInterval(display.blink);
        if (display.countdown)
            clearInterval(display.countdown);
        try {
            if (display.ctx.hasUI && display.ctx.mode === "tui")
                display.ctx.ui.setStatus("zz-pi-actors-runs", undefined);
        }
        catch { /* stale or unavailable terminal UI */ }
    };
    // Only the one-second blink advances the markers. The countdown paints
    // from a monotonic deadline, never from tick counts or a second wake timer.
    const paintActivity = (display, tick = false) => {
        if (activityDisplay !== display)
            return;
        try {
            const current = tick ? () => isCurrentOwner(display.ctx) && display.ctx.hasUI && display.ctx.mode === "tui" : display.current;
            if (!current()) {
                clearActivity(display);
                return;
            }
            const { ui } = display.ctx;
            const parts = [];
            const prompt = display.prompt;
            if (prompt?.phase === "countdown") {
                const tenths = Math.max(0, Math.ceil((prompt.deadline - performance.now()) / 100));
                parts.push(ui.theme.fg("dim", `!${(tenths / 10).toFixed(1)}s`));
            }
            else if (prompt) {
                parts.push(ui.theme.fg(prompt.phase === "waiting" ? "warning" : "dim", `∞${prompt.streak}/${prompt.total}`));
            }
            if (display.count) {
                const shown = Math.min(display.count, 8);
                const markers = Array.from({ length: shown }, (_, index) => index === display.frame ? "▶" : "▷").join(" ");
                parts.push(ui.theme.fg("dim", markers + (display.count > shown ? ` +${display.count - shown}` : "")));
            }
            if (activityDisplay !== display)
                return;
            if (!current()) {
                clearActivity(display);
                return;
            }
            ui.setStatus("zz-pi-actors-runs", parts.join("  "));
        }
        catch {
            clearActivity(display);
        } // Rendering cannot stop delivery or teardown.
    };
    const showActivity = (ctx, count, current, prompt) => {
        if ((!count && !prompt) || !current()) {
            clearActivity();
            return;
        }
        if (activityDisplay?.ctx !== ctx) {
            clearActivity();
            if (!current())
                return;
            activityDisplay = { ctx, count: 0, frame: 0, current };
        }
        const display = activityDisplay;
        display.current = current;
        if (display.count === count && display.prompt === prompt)
            return;
        if (count !== display.count) {
            display.count = count;
            display.frame = 0;
            if (!count && display.blink) {
                clearInterval(display.blink);
                display.blink = undefined;
            }
            else if (count && !display.blink) {
                display.blink = setInterval(() => {
                    display.frame = (display.frame + 1) % (display.count === 1 ? 2 : Math.min(display.count, 8));
                    paintActivity(display);
                }, 1_000);
                display.blink.unref?.();
            }
        }
        if (display.prompt !== prompt) {
            display.prompt = prompt;
            if (display.countdown)
                clearInterval(display.countdown);
            display.countdown = prompt?.phase === "countdown" ? setInterval(() => paintActivity(display, true), 100) : undefined;
            display.countdown?.unref?.();
        }
        paintActivity(display);
    };
    const steerDiagnostics = new Set();
    const completionDiagnostics = new Set();
    const notifySteerOnce = (ctx, key, message) => {
        if (steerDiagnostics.has(key))
            return;
        steerDiagnostics.add(key);
        ctx.ui.notify(message(), "warning");
    };
    const reportSteerRecovery = (ctx, steer, evidence, phase) => {
        const key = `${steer.steer_id}:${evidence.status}:${evidence.reason ?? ""}`;
        notifySteerOnce(ctx, key, () => formatYamlNotice({ event: steer.event_id, attention: "steer", stage: "recovery",
            evidence: evidence.status, phase: phase ?? steer.phase, reason: evidence.reason ?? "conflicting session evidence" }));
    };
    const close = () => {
        running = false;
        sessionTicket = undefined;
        sessionManager = undefined;
        directSession = undefined;
        directAttention = undefined;
        directSteerSends = new Set();
        outstandingDraftBatchId = undefined;
        activeContext = undefined;
        activeOwnerId = undefined;
        try {
            watcher?.close();
        }
        catch {
            /* cleanup must not escape a host callback */
        }
        try {
            reconciliation?.close();
        }
        catch {
            /* cleanup must not escape a host callback */
        }
        if (notifyTimeout)
            clearTimeout(notifyTimeout);
        notifyTimeout = undefined;
        if (deliveryTimeout)
            clearTimeout(deliveryTimeout);
        deliveryTimeout = undefined;
        recoverQueuedSteers = false;
        steerDiagnostics.clear();
        completionDiagnostics.clear();
        completionRecovery = undefined;
        if (!running)
            clearActivity();
    };
    const stopAfterCallbackFailure = (label, error, expectedContext) => {
        if (activeContext !== expectedContext)
            return;
        close();
        try {
            deps.onCallbackError?.(error);
        }
        catch {
            /* host callback containment must remain no-throw */
        }
        const message = error instanceof Error ? error.message : String(error);
        try {
            expectedContext.ui.notify(formatYamlNotice({ callback: label, result: "failed", diagnostic: message }), "error");
        }
        catch {
            /* stale context or unavailable UI */
        }
    };
    const runActiveCallback = (label, callback, expectedTicket) => {
        if (expectedTicket !== sessionTicket || !running || !activeContext || !activeOwnerId)
            return;
        const ctx = activeContext;
        try {
            if (deps.getActiveContext() !== ctx)
                return;
            callback(ctx, activeOwnerId);
        }
        catch (error) {
            if (expectedTicket === sessionTicket)
                stopAfterCallbackFailure(label, error, ctx);
        }
    };
    const observeDirectScope = (ownerId) => {
        const scope = directSession, ctx = activeContext;
        if (!scope || !ctx)
            return undefined;
        const current = () => {
            try {
                if (directSession !== scope || ownerId !== activeOwnerId || !isCurrentOwner(ctx))
                    return false;
                const lineage = RunDeliveryLineage.inheritedRunDeliveryLineage(ownerId);
                return lineage?.delivery_owner_id === ownerId && !lineage.delivery_parent && scope.isCurrent() &&
                    directSession === scope && isCurrentOwner(ctx);
            }
            catch {
                return false;
            }
        };
        return current() ? { root: scope.root, current } : undefined;
    };
    const observeActivityScope = (ctx, ownerId) => {
        try {
            if (!ctx.hasUI || ctx.mode !== "tui")
                return undefined;
            const scope = observeDirectScope(ownerId);
            return scope && { root: scope.root, current: () => ctx.hasUI && ctx.mode === "tui" && scope.current() };
        }
        catch {
            return undefined;
        }
    };
    const refreshActivity = (ctx, ownerId, ticket, scope, sampledCount) => {
        if (ticket !== sessionTicket)
            return;
        if (!scope) {
            clearActivity();
            return;
        }
        try {
            const count = sampledCount ?? Observability.readDirectRunActivity(scope.root, ownerId, scope.current);
            if (ticket === sessionTicket)
                showActivity(ctx, count ?? 0, scope.current, activityDisplay?.prompt);
        }
        catch {
            if (ticket === sessionTicket)
                clearActivity();
        }
    };
    const observeDirectAttention = (ctx, ownerId, mode) => {
        const state = directAttention, scope = observeDirectScope(ownerId);
        if (!state || !scope || !isCurrentOwner(ctx))
            return;
        const current = () => directAttention === state && isCurrentOwner(ctx) && scope.current();
        const sink = Pi.createNotificationSink(deps.pi, ctx);
        Observability.observeDirectRunAttention(state, scope.root, ownerId, current, mode === "prime" ? undefined : {
            ...(mode === "both" ? { ordinary: (event, unchanged) => Observability.deliverRunAttentionNotifications([event], sink, unchanged) } : {}),
            steer: (event, unchanged) => admitDirectSteerEvent(ctx, ownerId, scope.root, event, unchanged),
        });
    };
    const directJournal = (ownerId) => {
        const scope = observeDirectScope(ownerId);
        if (!scope)
            return undefined;
        try {
            return RunDelivery.observeDirectOrdinaryRunDeliveryJournal(scope.root, ownerId, scope.current);
        }
        catch {
            return undefined;
        }
    };
    const admitDirectSteerEvent = (ctx, ownerId, root, event, unchanged) => {
        const read = directJournal(ownerId), generation = event.runInstanceId;
        if (!read || !generation)
            return;
        const steerId = RunDelivery.getRunSteerDeliveryId({ stateDir: event.stateDir, runInstanceId: generation, eventId: event.id });
        if (read.journal.steers.some(steer => steer.steer_id === steerId ||
            (steer.state_dir === event.stateDir && steer.run_instance_id !== generation)) ||
            read.journal.receipts.some(receipt => receipt.kind === "urgent_steer" && receipt.delivery_id === steerId))
            return;
        const current = () => isCurrentOwner(ctx) && unchanged() && read.unchanged();
        if (!current())
            return;
        try {
            RunDelivery.admitDirectRunSteerEnvelope({ content: Observability.formatRunSteerMessage(event), eventId: event.id,
                kind: event.kind, level: event.level, occurredAt: event.ts, ownerId, run: event.run, runInstanceId: generation,
                stateDir: event.stateDir, tempDir: root }, current);
        }
        catch (error) {
            if (!isCurrentOwner(ctx) || !unchanged())
                return;
            const message = error instanceof Error ? error.message : String(error), key = `${steerId}:admission:${message}`;
            notifySteerOnce(ctx, key, () => formatSteerDiagnosticMessage(event.id, "admission", message));
        }
    };
    const directSteerTransition = (ownerId, read, steer, transition, additional) => {
        const scope = directSession;
        const current = () => read.unchanged() && (!additional || additional()) && read.unchanged();
        return Boolean(scope && current() && RunDelivery.advanceDirectRunSteer({ ownerId, tempDir: scope.root, steerId: steer.steer_id }, transition, current));
    };
    const readDirectSteerPhase = (ownerId, expected, phase) => {
        const read = directJournal(ownerId);
        const steer = read?.journal.steers.find(item => item.steer_id === expected.steer_id);
        return read && steer?.phase === phase && sameDeliveryCapture(steer, expected) ? { read, steer } : undefined;
    };
    const directSteerIdentity = (ownerId, steer) => {
        const identity = observeNamedRunIdentity(steer.state_dir, steer.run, ownerId);
        return identity.state === "available" && identity.identity.run_instance_id === steer.run_instance_id ? identity : undefined;
    };
    const finishDirectSteer = (ctx, ownerId, read, steer) => {
        const current = () => isCurrentOwner(ctx) && read.unchanged();
        if (steer.phase !== "presented" || !current())
            return false;
        const identity = directSteerIdentity(ownerId, steer);
        if (identity) {
            try {
                if (!AsyncRuns.markRunSteerPresentationHandled(steer.state_dir, steer.run_instance_id, steer.event_id, steer.steer_id, { run: steer.run, ownerId, isCurrent: () => current() && identity.unchanged() && current() }))
                    return false;
            }
            catch (error) {
                if (current()) {
                    const message = error instanceof Error ? error.message : String(error), key = `${steer.steer_id}:marker:${message}`;
                    notifySteerOnce(ctx, key, () => formatYamlNotice({ event: steer.event_id, attention: "steer", stage: "presentation recording",
                        phase: "presented", result: "Trace acknowledgement unconfirmed" }));
                }
                return false;
            }
        }
        return directSteerTransition(ownerId, read, steer, { kind: "finalize" }, current);
    };
    const directTransition = (ownerId, read, transition) => {
        const scope = directSession, batch = read.journal.completion_batch;
        if (!scope || !batch || !read.unchanged())
            return false;
        return RunDelivery.advanceDirectRunCompletionBatch({ batchId: batch.batch_id, ownerId, tempDir: scope.root }, transition, read.unchanged);
    };
    const acceptDirectBatch = (ownerId, observed) => {
        const expected = observed.journal.completion_batch;
        if (!expected || !observed.unchanged())
            return false;
        outstandingDraftBatchId = undefined;
        let read = observed;
        for (const [from, to] of [["pending", "queued"], ["queued", "presented"]]) {
            if (read.journal.completion_batch?.phase !== from)
                continue;
            if (!directTransition(ownerId, read, { kind: to }))
                return false;
            const next = directJournal(ownerId), batch = next?.journal.completion_batch;
            if (!next || !batch || batch.phase !== to || !sameDeliveryCapture(batch, expected))
                return false;
            read = next;
        }
        if (read.journal.completion_batch?.phase !== "presented")
            return false;
        for (const member of expected.members) {
            if (!read.unchanged())
                return false;
            const identity = observeNamedRunIdentity(member.state_dir, member.run, ownerId);
            if (identity.state !== "available" || identity.identity.run_instance_id !== member.run_instance_id)
                continue;
            AsyncRuns.markRunTerminalNotificationHandled(member.state_dir, member.status, member.run_instance_id, {
                ownerId, isCurrent: () => read.unchanged() && identity.unchanged() && read.unchanged(),
            });
        }
        const finalized = directTransition(ownerId, read, { kind: "finalize" });
        if (finalized)
            completionRecovery = undefined;
        return finalized;
    };
    const reportCompletionRecovery = (ctx, batchId, evidence) => {
        const key = `${batchId}:${evidence.status}:${evidence.reason ?? ""}`;
        if (evidence.status === "conflict" || evidence.status === "unknown") {
            completionRecovery = { batch: batchId, evidence: evidence.status, reason: evidence.reason ?? "conflicting session evidence" };
        }
        if (completionDiagnostics.has(key))
            return;
        completionDiagnostics.add(key);
        ctx.ui.notify("\n" + formatYamlNotice({ batch: batchId, stage: "completion recovery",
            evidence: evidence.status, phase: "pending", reason: evidence.reason ?? "conflicting session evidence" }), "warning");
    };
    const captureDirectCompletion = (ctx, ownerId, read, selection) => {
        const scope = directSession, snapshot = selection.snapshot;
        if (!scope || !read.unchanged() || !isCurrentOwner(ctx))
            return undefined;
        const members = Observability.collectRunCompletionBatchMembers(snapshot.transitions).slice(0, Limits.RUN_DELIVERY_BATCH_MAX_MEMBERS);
        if (members.length === 0 || !isCurrentOwner(ctx) || !read.unchanged() || !selection.unchanged(members))
            return undefined;
        const fileNavigation = [];
        for (const member of members) {
            let locations;
            try {
                const observed = snapshot.summary.runs.find(run => run.run === member.run && run.runInstanceId === member.run_instance_id && run.stateDir === member.state_dir);
                locations = !observed ? Object.freeze({ state: "unavailable", reason: "identity_unavailable" })
                    : observed.ownerId !== ownerId ? Object.freeze({ state: "unavailable", reason: "session_mismatch" })
                        : RunIndex.readRunDirectoryNavigation(member.state_dir, { run: member.run, run_instance_id: member.run_instance_id, ownerId: observed.ownerId }, Pi.getSessionId(ctx));
            }
            catch {
                locations = Object.freeze({ state: "unavailable", reason: "navigation_unavailable" });
            }
            fileNavigation.push({ member_index: members.indexOf(member), locations });
            if (Buffer.byteLength(JSON.stringify(fileNavigation), "utf8") > Limits.RUN_DELIVERY_MODEL_MAX_BYTES) {
                fileNavigation.pop();
                break;
            }
        }
        const current = () => directSession === scope && isCurrentOwner(ctx) &&
            read.unchanged() && selection.unchanged(members) && read.unchanged();
        if (!current())
            return undefined;
        return RunDelivery.admitDirectRunCompletionBatch({ members, fileNavigation, ownerId, tempDir: scope.root }, current);
    };
    /** Blocked/uncertain evidence never authorizes new delivery; accepted means an existing batch finalized without becoming fresh priority delivery. */
    const selectDirectCompletion = (ctx, ownerId) => {
        const scope = directSession, read = directJournal(ownerId);
        if (!scope || !read || !isCurrentOwner(ctx) || read.journal.steers.length)
            return { kind: "blocked" };
        const batch = read.journal.completion_batch;
        if (!batch) {
            // No pending batch is no current completion blockage; drop any historical observation.
            completionRecovery = undefined;
            const selection = Observability.readDirectRunDeliverySnapshot(deliveryObservation, scope.root, ownerId, read.unchanged);
            if (!selection)
                return { kind: "blocked" };
            const captured = captureDirectCompletion(ctx, ownerId, read, selection);
            Observability.pruneRunUiObservationState(deliveryObservation, selection.snapshot);
            if (!captured)
                return Observability.hasRunCompletionBatchMembers(selection.snapshot.transitions)
                    ? { kind: "blocked" } : { kind: "empty" };
            const next = directJournal(ownerId), selected = next?.journal.completion_batch;
            return next && !next.journal.steers.length && selected?.phase === "pending" && sameDeliveryCapture(captured, selected)
                ? { kind: "ready", read: next } : { kind: "blocked" };
        }
        if (batch.phase === "pending") {
            const evidence = Pi.inspectRunCompletionBatchSessionEvidence(ctx, { batchId: batch.batch_id,
                content: RunDelivery.formatRunCompletionBatchMessage(batch) });
            if (!isCurrentOwner(ctx) || !read.unchanged())
                return { kind: "blocked" };
            if (evidence.status === "absent") {
                completionRecovery = undefined;
                return { kind: "ready", read };
            }
            if (evidence.status !== "present") {
                reportCompletionRecovery(ctx, batch.batch_id, evidence);
                return { kind: "blocked" };
            }
            // The pending batch's evidence resolved; any earlier conflict/unknown observation is historical.
            completionRecovery = undefined;
        }
        else {
            completionRecovery = undefined;
        }
        return acceptDirectBatch(ownerId, read) ? { kind: "accepted" } : { kind: "blocked" };
    };
    const isCurrentOwner = (ctx) => {
        if (!running || !activeOwnerId)
            return false;
        const ticket = sessionTicket, ownerId = activeOwnerId, known = contextTickets.get(ctx);
        if (!ticket || (known && known !== ticket))
            return false;
        try {
            if (deps.getActiveContext() !== activeContext)
                return false;
            const manager = ctx.sessionManager;
            if (manager !== sessionManager || manager.getSessionId() !== ownerId || ticket !== sessionTicket || !running)
                return false;
            contextTickets.set(ctx, ticket);
            return true;
        }
        catch {
            return false;
        }
    };
    const isIdle = (ctx) => typeof ctx.isIdle !== "function" || ctx.isIdle();
    const isDeliveryRoot = (ownerId) => {
        const inheritedOwner = RunDeliveryLineage.getProcessDeliveryOwnerId();
        return inheritedOwner === undefined || inheritedOwner === ownerId;
    };
    const notifyPriorityDelivery = (kind) => {
        try {
            deps.onPriorityDelivery?.(kind);
        }
        catch { /* Precedence observation cannot affect Run delivery. */ }
    };
    const flushDirectSteers = (ctx, ownerId) => {
        const initial = directJournal(ownerId);
        if (!initial)
            return { gated: false, delivered: false };
        const recovery = recoverQueuedSteers, submitted = directSteerSends;
        recoverQueuedSteers = false;
        let delivered = false;
        const ids = new Set(initial.journal.steers.map(steer => steer.steer_id));
        for (const id of submitted)
            if (!ids.has(id))
                submitted.delete(id);
        for (const expected of initial.journal.steers) {
            const selected = readDirectSteerPhase(ownerId, expected, expected.phase);
            if (!selected || !isCurrentOwner(ctx))
                continue;
            let { read, steer } = selected;
            if (steer.phase === "presented") {
                finishDirectSteer(ctx, ownerId, read, steer);
                continue;
            }
            if (submitted.has(steer.steer_id) || (steer.phase === "queued" && !recovery))
                continue;
            const identity = directSteerIdentity(ownerId, steer);
            if (identity?.direct_attention !== "normal")
                continue;
            const current = () => isCurrentOwner(ctx) && read.unchanged() && identity.unchanged() && read.unchanged();
            if (!current())
                continue;
            const evidence = Pi.inspectRunSteerSessionEvidence(ctx, { content: steer.content, eventId: steer.event_id, steerId: steer.steer_id }, true);
            if (!current())
                continue;
            if (evidence.status !== "absent") {
                if (evidence.status !== "present")
                    reportSteerRecovery(ctx, steer, evidence);
                continue;
            }
            // Do not use an empty durable branch as absence from the host's pending input queue.
            if ((steer.phase === "queued" || steer.attempts) && ctx.hasPendingMessages?.() !== false)
                continue;
            if (steer.phase === "queued") {
                if (!current() || !directSteerTransition(ownerId, read, steer, { kind: "pending" }, current))
                    continue;
                const next = readDirectSteerPhase(ownerId, steer, "pending");
                if (!next)
                    continue;
                ({ read, steer } = next);
            }
            if (!current() || submitted.has(steer.steer_id))
                continue;
            submitted.add(steer.steer_id);
            try {
                Pi.sendRunSteer(deps.pi, { content: steer.content, eventId: steer.event_id, steerId: steer.steer_id });
            }
            catch (error) {
                if (!current())
                    continue;
                if (directSteerTransition(ownerId, read, steer, { kind: "failure", error }, current))
                    submitted.delete(steer.steer_id);
                if (isCurrentOwner(ctx))
                    ctx.ui.notify(formatSteerDiagnosticMessage(steer.event_id, "delivery", error instanceof Error ? error.message : String(error)), "error");
                continue;
            }
            delivered = true;
            if (current())
                directSteerTransition(ownerId, read, steer, { kind: "queued" }, current);
        }
        const remaining = directJournal(ownerId);
        if (delivered)
            notifyPriorityDelivery("steer");
        return { gated: !remaining || remaining.journal.steers.length > 0, delivered };
    };
    const projectDirectSteerContext = (messages, ctx, ownerId) => {
        // Retry duplicates collapse even after their envelope has left the journal.
        const projected = Pi.dedupeRunSteerContext(messages);
        let context = projected.messages;
        const initial = directJournal(ownerId);
        if (!initial?.journal.steers.length)
            return context;
        for (const expected of initial.journal.steers) {
            const selected = readDirectSteerPhase(ownerId, expected, expected.phase);
            if (!selected || !isCurrentOwner(ctx))
                return messages;
            let { read, steer } = selected;
            const present = projected.steers.get(steer.steer_id);
            const identity = directSteerIdentity(ownerId, steer);
            if (present?.eventId !== steer.event_id || present.content !== steer.content || identity?.direct_attention !== "normal") {
                context = Pi.removeRunSteerFromContext(context, steer.steer_id);
                continue;
            }
            const current = () => isCurrentOwner(ctx) && identity.unchanged() && read.unchanged();
            if (!current())
                return messages;
            for (const [from, to] of [["pending", "queued"], ["queued", "presented"]]) {
                if (steer.phase !== from)
                    continue;
                if (!directSteerTransition(ownerId, read, steer, { kind: to }, current))
                    break;
                const next = readDirectSteerPhase(ownerId, steer, to);
                if (!next)
                    return messages;
                ({ read, steer } = next);
            }
            if (current())
                finishDirectSteer(ctx, ownerId, read, steer);
        }
        return isCurrentOwner(ctx) ? context : messages;
    };
    const scheduleCompletionFlush = () => {
        if (!running)
            return;
        const ticket = sessionTicket;
        if (deliveryTimeout)
            clearTimeout(deliveryTimeout);
        deliveryTimeout = setTimeout(() => {
            if (ticket !== sessionTicket)
                return;
            deliveryTimeout = undefined;
            runActiveCallback("completion delivery callback", (ctx) => {
                flushCompletionBatch(ctx);
            }, ticket);
        }, deps.deliveryDebounceMs ?? 100);
        deliveryTimeout.unref?.();
    };
    const update = (ctx, ownerId, prime = false) => {
        const ticket = sessionTicket, scope = directSession;
        if (!scope || !isCurrentOwner(ctx) || !isDeliveryRoot(ownerId))
            return;
        const activityScope = observeActivityScope(ctx, ownerId);
        const read = directJournal(ownerId);
        const projected = read && !read.journal.completion_batch ?
            Observability.readDirectRunDeliverySnapshot(deliveryObservation, scope.root, ownerId, read.unchanged, !!activityScope) : undefined;
        const snapshot = projected?.snapshot;
        const pending = Boolean(read?.journal.completion_batch) || Boolean(snapshot &&
            Observability.hasRunCompletionBatchMembers(snapshot.transitions));
        if (snapshot)
            Observability.pruneRunUiObservationState(deliveryObservation, snapshot);
        if (ticket !== sessionTicket)
            return;
        observeDirectAttention(ctx, ownerId, prime ? "prime" : "both");
        if (ticket !== sessionTicket || !isCurrentOwner(ctx))
            return;
        const hasSteers = flushDirectSteers(ctx, ownerId).gated;
        if (!hasSteers && pending && ticket === sessionTicket && read?.unchanged() && isIdle(ctx))
            scheduleCompletionFlush();
        refreshActivity(ctx, ownerId, ticket, activityScope, projected?.runningCount);
    };
    const reportDiagnostics = (ctx) => {
        const ticket = sessionTicket;
        for (const diagnostic of watcher?.getDiagnostics() ?? []) {
            if (ticket !== sessionTicket || !activeOwnerId || !observeDirectScope(activeOwnerId))
                return;
            if (diagnostic.id <= lastWatcherDiagnosticId)
                continue;
            lastWatcherDiagnosticId = diagnostic.id;
            ctx.ui.notify(diagnostic.message, diagnostic.code === "rearmed" ? "info" : "warning");
        }
    };
    const scheduleUpdate = (ticket, sourceCurrent) => {
        if (ticket !== sessionTicket || !running || (sourceCurrent && !sourceCurrent()) || ticket !== sessionTicket)
            return;
        if (notifyTimeout)
            clearTimeout(notifyTimeout);
        notifyTimeout = setTimeout(() => {
            if (ticket !== sessionTicket)
                return;
            runActiveCallback("Run watcher callback", (ctx, ownerId) => {
                if (sourceCurrent && !sourceCurrent())
                    return;
                if (ticket !== sessionTicket)
                    return;
                watcher?.refresh();
                if (ticket !== sessionTicket || (sourceCurrent && !sourceCurrent()))
                    return;
                update(ctx, ownerId);
                if (ticket !== sessionTicket)
                    return;
                if (ticket === sessionTicket)
                    reportDiagnostics(ctx);
            }, ticket);
        }, deps.notificationDelayMs ?? 50);
        notifyTimeout.unref?.();
    };
    const createWatcher = (ticket, direct, ownerId) => {
        const current = () => ticket === sessionTicket && directSession === direct &&
            !!observeDirectScope(ownerId) && ticket === sessionTicket;
        return (deps.createRunStateWatcher ?? Observability.createRunStateWatcher)({
            direct: { root: direct.root, ownerId, isCurrent: current,
                onChange: (isCurrent) => scheduleUpdate(ticket, isCurrent) },
        });
    };
    const createReconciliation = (ticket) => (deps.createRunTerminalReconciliationLoop ??
        Observability.createRunTerminalReconciliationLoop)({
        onError: (error) => {
            if (ticket !== sessionTicket || !running || !activeContext)
                return;
            stopAfterCallbackFailure("terminal reconciliation callback", error, activeContext);
        },
        reconcile: () => {
            runActiveCallback("terminal reconciliation callback", (ctx, ownerId) => {
                update(ctx, ownerId);
                if (ticket === sessionTicket)
                    reportDiagnostics(ctx);
            }, ticket);
        },
        refreshWatcher: () => {
            if (ticket === sessionTicket && running)
                watcher?.refresh();
        },
    });
    /** Gated preserves the old flush outcome; delivered ignores blocked/uncertain or deferred flushes. */
    function flushPriorityDeliveryOutcome(ctx) {
        const ownerId = activeOwnerId;
        if (!ownerId || !isCurrentOwner(ctx) || !isDeliveryRoot(ownerId))
            return { gated: false, delivered: false };
        const ticket = sessionTicket;
        observeDirectAttention(ctx, ownerId, "steer");
        if (ticket !== sessionTicket || !isCurrentOwner(ctx))
            return { gated: true, delivered: false };
        const steers = flushDirectSteers(ctx, ownerId);
        if (ticket !== sessionTicket)
            return { gated: true, delivered: steers.delivered };
        if (steers.gated)
            return { gated: true, delivered: steers.delivered };
        if (!isIdle(ctx) && !directJournal(ownerId)?.journal.completion_batch)
            return { gated: true, delivered: steers.delivered };
        const selection = selectDirectCompletion(ctx, ownerId);
        if (selection.kind === "blocked")
            return { gated: true, delivered: steers.delivered };
        if (selection.kind === "empty")
            return { gated: false, delivered: steers.delivered };
        if (selection.kind === "accepted")
            return { gated: true, delivered: steers.delivered };
        const read = selection.read, batch = read.journal.completion_batch;
        if (!batch)
            return { gated: true, delivered: steers.delivered };
        if (!isIdle(ctx))
            return { gated: true, delivered: steers.delivered };
        const projected = RunDelivery.projectRunCompletionBatchPresentation(batch);
        if (!isIdle(ctx) || !isCurrentOwner(ctx) || !read.unchanged())
            return { gated: true, delivered: steers.delivered };
        try {
            Pi.sendRunCompletionBatch(deps.pi, batch.batch_id, projected.content, projected.presentation);
        }
        catch (error) {
            let recorded = false;
            if (isCurrentOwner(ctx) && read.unchanged()) {
                try {
                    recorded = directTransition(ownerId, read, { kind: "failure", error });
                }
                catch (recordError) {
                    throw new AggregateError([error, recordError], "Direct completion send and failure recording failed", { cause: error });
                }
            }
            // Only a failure durably recorded in the journal may yield to the self-prompt timer.
            if (recorded)
                return { gated: true, delivered: steers.delivered, completionSendFailure: { error } };
            throw error;
        }
        notifyPriorityDelivery("completion");
        if (isCurrentOwner(ctx) && read.unchanged())
            acceptDirectBatch(ownerId, read);
        return { gated: true, delivered: true };
    }
    function flushCompletionBatch(ctx) {
        const outcome = flushPriorityDeliveryOutcome(ctx);
        if (outcome.completionSendFailure)
            throw outcome.completionSendFailure.error;
        return outcome.gated;
    }
    function flushPriorityDelivery(ctx) {
        const outcome = flushPriorityDeliveryOutcome(ctx);
        return outcome.completionSendFailure
            ? { delivered: outcome.delivered, completionSendFailure: outcome.completionSendFailure }
            : { delivered: outcome.delivered };
    }
    return {
        close,
        isCurrentSessionContext: isCurrentOwner,
        setSelfPromptActivity(prompt) {
            const ctx = activeContext, owner = activeOwnerId, ticket = sessionTicket;
            if (!ctx || !owner || (!prompt && !activityDisplay?.prompt))
                return;
            const scope = observeActivityScope(ctx, owner);
            if (ticket !== sessionTicket)
                return;
            if (scope)
                showActivity(ctx, activityDisplay?.count ?? 0, scope.current, prompt);
            else
                clearActivity();
        },
        flushCompletionBatch,
        flushPriorityDelivery,
        completionRecovery: () => completionRecovery,
        primeDirectAttention(ctx) {
            const ownerId = activeOwnerId;
            if (!directSession || !ownerId || !isCurrentOwner(ctx))
                return;
            const ticket = sessionTicket;
            observeDirectAttention(ctx, ownerId, "prime");
            if (ticket === sessionTicket && isCurrentOwner(ctx))
                watcher?.refresh();
            if (ticket === sessionTicket)
                refreshActivity(ctx, ownerId, ticket, observeActivityScope(ctx, ownerId));
        },
        onTurnEnd(event, ctx) {
            const ownerId = activeOwnerId, direct = directSession;
            if (!ownerId || !isCurrentOwner(ctx) || !isDeliveryRoot(ownerId) ||
                event.outcome !== "completed" || isIdle(ctx) || ctx.signal?.aborted ||
                ctx.hasPendingMessages?.() || event.context.pendingMessages.length > 0 || direct !== directSession)
                return undefined;
            const ticket = sessionTicket;
            observeDirectAttention(ctx, ownerId, "steer");
            if (ticket !== sessionTicket || !isCurrentOwner(ctx))
                return undefined;
            if (flushDirectSteers(ctx, ownerId).delivered || ticket !== sessionTicket)
                return undefined;
            const selection = selectDirectCompletion(ctx, ownerId);
            if (ticket !== sessionTicket || !isCurrentOwner(ctx))
                return undefined;
            if (selection.kind === "ready") {
                const read = selection.read, batch = read.journal.completion_batch;
                if (!batch)
                    return undefined;
                const projected = RunDelivery.projectRunCompletionBatchPresentation(batch);
                const entry = Pi.createRunCompletionBatchEntry(batch.batch_id, projected.content, projected.presentation);
                if (!isCurrentOwner(ctx) || !read.unchanged())
                    return undefined;
                // A boundary draft is only a proposal; priority follows exact accepted context evidence.
                outstandingDraftBatchId = batch.batch_id;
                return { entries: [...event.entries, entry], continue: true };
            }
            // Blocked, conflicting or unknown Run delivery cannot suppress a lower-priority self-prompt.
            return deps.onVacantTurn?.(event, ctx);
        },
        projectContext(messages, ctx) {
            const ownerId = activeOwnerId;
            if (!ownerId || !isCurrentOwner(ctx) || !isDeliveryRoot(ownerId))
                return messages;
            const ticket = sessionTicket;
            const context = projectDirectSteerContext(messages, ctx, ownerId);
            if (ticket !== sessionTicket || !isCurrentOwner(ctx))
                return messages;
            const projected = Pi.dedupeRunCompletionBatchContext(context);
            const read = directJournal(ownerId), batch = read?.journal.completion_batch;
            if (!read || !batch)
                return projected.messages;
            if (!isCurrentOwner(ctx) || !read.unchanged())
                return context;
            if (projected.batches.get(batch.batch_id) !== RunDelivery.formatRunCompletionBatchMessage(batch)) {
                return Pi.removeRunCompletionBatchFromContext(projected.messages, batch.batch_id);
            }
            const freshProposal = outstandingDraftBatchId === batch.batch_id;
            // Recovery of a historical or partially accepted batch finalizes old evidence; only this lifetime's proposal takes priority.
            if (acceptDirectBatch(ownerId, read) && freshProposal)
                notifyPriorityDelivery("completion");
            return projected.messages;
        },
        shutdown(eventReason, ctx, teardown) {
            const report = teardown({ trigger: `session_shutdown:${eventReason}` });
            if (report.failed === 0)
                return;
            try {
                ctx.ui.notify(formatYamlNotice({ stage: "shutdown teardown", killed: report.killed,
                    failed: report.failed, skipped: report.skipped, discovery_failed: report.discoveryFailed,
                    basis: "teardown report; not scope closure" }), "warning");
            }
            catch {
                /* stale shutdown context */
            }
        },
        start(ctx, ownerId, direct) {
            close();
            outstandingDraftBatchId = undefined;
            // The caller supplies the admitted lifetime; host event reasons never admit it.
            directSession = direct;
            directAttention = Observability.createDirectRunAttentionState();
            const ticket = {};
            sessionTicket = ticket;
            activeContext = ctx;
            activeOwnerId = ownerId;
            recoverQueuedSteers = true;
            running = true;
            try {
                sessionManager = ctx.sessionManager;
                const fresh = !seenManagers.has(sessionManager) && !contextTickets.has(ctx);
                seenManagers.add(sessionManager);
                if (!contextTickets.has(ctx))
                    contextTickets.set(ctx, ticket);
                if (!fresh)
                    sessionManager = undefined;
                if (ticket !== sessionTicket)
                    return;
                watcher = createWatcher(ticket, direct, ownerId);
                lastWatcherDiagnosticId = 0;
                reconciliation = createReconciliation(ticket);
                update(ctx, ownerId, true);
                if (ticket !== sessionTicket)
                    return;
                watcher.refresh();
                if (ticket !== sessionTicket)
                    return;
                reconciliation.start();
            }
            catch (error) {
                close();
                throw error;
            }
        },
    };
}
