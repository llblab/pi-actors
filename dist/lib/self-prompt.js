/**
 * Zones: session-local notification, agent turn boundaries
 * Owns one ephemeral self-prompt, not Run delivery, user input or task selection.
 */
import { randomUUID } from "node:crypto";
import { formatYamlNotice } from "./tools-response.js";
const SELF_PROMPT_LABEL = "Self-prompt · not from the user · no new authority";
const SELF_PROMPT_CUSTOM_TYPE = "pi-actors-notify";
const LEGACY_SELF_PROMPT_CUSTOM_TYPE = "pi-actors-self-prompt";
export function isSelfPromptCustomType(customType) {
    return customType === SELF_PROMPT_CUSTOM_TYPE || customType === LEGACY_SELF_PROMPT_CUSTOM_TYPE;
}
export const MIN_IDLE_MS = 3000;
export const MAX_IDLE_MS = 3_600_000;
export function assertIdleDelay(ms) {
    if (typeof ms !== "number" || !Number.isInteger(ms) || ms < MIN_IDLE_MS || ms > MAX_IDLE_MS) {
        throw new Error(`notify delay must be an integer from ${MIN_IDLE_MS} to ${MAX_IDLE_MS} milliseconds`);
    }
}
function entry(prompt, wakeId) {
    return {
        type: "custom_message",
        customType: SELF_PROMPT_CUSTOM_TYPE,
        ...(wakeId ? { details: { wakeId } } : {}),
        display: true,
        content: `${SELF_PROMPT_LABEL}\n\n${prompt}`,
    };
}
// Fixed stage-specific diagnostics: thrown values are never traversed, coerced or displayed.
const PRE_DELIVERY_FAILURE_DIAGNOSTIC = formatYamlNotice({
    event: "self-prompt",
    stage: "pre-delivery",
    result: "suppressed; no self-prompt sent",
    reason: "pre-delivery check or higher-priority delivery failed",
});
const SEND_FAILURE_DIAGNOSTIC = formatYamlNotice({
    event: "self-prompt",
    stage: "send",
    result: "delivery unconfirmed; not retried",
});
const SETTLEMENT_FAULT_DIAGNOSTIC = formatYamlNotice({
    event: "self-prompt",
    stage: "pre-delivery",
    result: "pending; waiting for next clean settlement",
    reason: "higher-priority delivery outcome was not recorded",
});
/** A turn may request one successor. A later valid request replaces it, never queues another. */
export function createSelfPromptDelivery(send, flushHigherPriority, show) {
    let pending;
    let wake;
    let streak = 0, total = 0;
    function refresh() {
        if (!show)
            return;
        try {
            if (pending) {
                if (pending.deadline !== undefined)
                    show({ phase: "countdown", deadline: pending.deadline });
                else if (pending.request.delivery === "followUp")
                    show({ phase: "waiting", streak: streak + 1, total: total + 1 });
                // Pending steer does not own the followUp streak or preview its next start.
                else
                    show();
            }
            else if (wake)
                show({ phase: "waiting", streak: streak + 1, total: total + 1 });
            else if (streak)
                show({ phase: "running", streak, total });
            else
                show();
        }
        catch { /* Status is never a delivery gate. */ }
    }
    function discardSlot() {
        if (pending?.timer)
            clearTimeout(pending.timer);
        pending = undefined;
    }
    function cancel() {
        if (!pending && !wake && !streak)
            return;
        discardSlot();
        wake = undefined;
        streak = 0;
        refresh();
    }
    function reset() {
        total = 0;
        cancel();
    }
    // An accepted send is not a started turn. Only count the matching new
    // custom message, never a restored transcript, retry or unrelated Run wake.
    function onSelfPromptStart(details) {
        if (!wake?.started || !details || typeof details !== "object" ||
            !("wakeId" in details) || details.wakeId !== wake.id)
            return;
        wake = undefined;
        streak++;
        total++;
        refresh();
    }
    function status() {
        if (pending) {
            if (pending.deadline !== undefined) {
                const remaining = pending.deadline - performance.now();
                return { phase: "countdown", delivery: "followUp", remaining_ms: Number.isFinite(remaining) ? Math.max(0, Math.ceil(remaining)) : 0 };
            }
            return { phase: "pending", delivery: pending.request.delivery };
        }
        if (wake)
            return { phase: "awaiting_start" };
        return streak ? { phase: "running" } : undefined;
    }
    function accept(request, current) {
        const { prompt, delivery, delay } = request;
        if (typeof prompt !== "string" || !prompt.trim())
            throw new Error("notify requires a nonblank prompt");
        if (delivery !== "steer" && delivery !== "followUp")
            throw new Error("Invalid notification delivery");
        if (delay !== undefined && delivery !== "followUp")
            throw new Error("steer does not accept a delay");
        if (delay !== undefined)
            assertIdleDelay(delay);
        if (!current())
            throw new Error("Notification session is unavailable");
        const replaced = !!pending;
        discardSlot();
        pending = { request: { prompt, delivery, delay }, current };
        refresh();
        return { accepted: true, delivery, replaced, ...(delivery === "followUp" ? { delay_ms: delay ?? MIN_IDLE_MS, requires: "Pi >=1.1.0: agent_settled.aborted=false" } : {}) };
    }
    function observeTurn(event, ctx) {
        // A retry can follow an error boundary. Keep an already running indicator
        // until settlement, but never carry a pending request through a failed turn.
        if (pending && (event.outcome !== "completed" || ctx.signal?.aborted || ctx.hasPendingMessages() ||
            event.context.pendingMessages.length || !pending.current()))
            cancel();
    }
    function onVacantTurn(event, ctx) {
        const slot = pending;
        if (!slot || slot.request.delivery !== "steer" || !slot.current() || ctx.signal?.aborted ||
            ctx.isIdle() || ctx.hasPendingMessages() || pending !== slot)
            return;
        discardSlot();
        return { entries: [...event.entries, entry(slot.request.prompt)], continue: true };
    }
    // Actual Run delivery takes precedence: steer cancels, completion defers the pending followUp
    // across its completion turn. Unknown or blocked delivery never reaches this callback.
    function onPriorityDelivery(kind) {
        const slot = pending;
        if (!slot)
            return;
        if (kind === "steer" || slot.request.delivery !== "followUp") {
            cancel();
            return;
        }
        if (slot.timer) {
            clearTimeout(slot.timer);
            slot.timer = undefined;
        }
        slot.deadline = undefined;
        slot.deferred = true;
        refresh();
    }
    // Suppress only for actual higher-priority delivery or abort, never blocked/unknown Run state.
    function onSettled(ctx, suppressed) {
        const slot = pending;
        if (!slot) {
            cancel();
            return;
        }
        if (!slot.current() || slot.request.delivery !== "followUp" || ctx.hasPendingMessages() || ctx.signal?.aborted) {
            cancel();
            return;
        }
        if (suppressed) {
            if (!slot.deferred) {
                cancel();
                return;
            }
            slot.deferred = false;
            return;
        }
        slot.deferred = false;
        if (slot.timer || !ctx.isIdle())
            return;
        const delay = slot.request.delay ?? MIN_IDLE_MS;
        slot.deadline = performance.now() + delay;
        slot.timer = setTimeout(() => {
            if (pending !== slot)
                return;
            try {
                let higherPriority = "none";
                try {
                    if (!slot.current() || ctx.hasPendingMessages() || !ctx.isIdle())
                        return;
                    higherPriority = flushHigherPriority(ctx);
                    if (higherPriority === "delivered")
                        return;
                    // Only "none" or a recorded "completion-send-failed" reaches the post-flush guards;
                    // every other higher-priority fault is reported below and suppresses this timer.
                    if (!slot.current() || !ctx.isIdle() || ctx.hasPendingMessages() || pending !== slot)
                        return;
                }
                catch {
                    // No self-prompt send was attempted: report only the fixed pre-delivery stage diagnostic.
                    try {
                        if (slot.current()) {
                            ctx.ui.notify(PRE_DELIVERY_FAILURE_DIAGNOSTIC, "error");
                        }
                    }
                    catch { /* diagnostic failure cannot replace the primary fault */ }
                    return;
                }
                const id = randomUUID();
                discardSlot(); // Consume before crossing the host boundary, including ambiguous sends.
                wake = { id, started: false };
                try {
                    send(entry(slot.request.prompt, id));
                    if (wake?.id === id)
                        refresh();
                }
                catch {
                    if (wake && !pending)
                        cancel();
                    try {
                        if (slot.current()) {
                            ctx.ui.notify(SEND_FAILURE_DIAGNOSTIC, "warning");
                        }
                    }
                    catch { /* the send is already consumed; no retry authority */ }
                }
            }
            finally {
                // A delivered completion defers this slot across its turn; everything else consumes it.
                if (pending === slot && !slot.deferred)
                    cancel();
            }
        }, delay);
        slot.timer.unref?.();
        refresh();
    }
    // A higher-priority settlement fault is not a countdown or a retry authority:
    // keep the pending followUp recoverable for the next clean settlement.
    function onSettlementFault(ctx) {
        const slot = pending;
        if (!slot)
            return;
        if (slot.timer)
            clearTimeout(slot.timer);
        slot.timer = undefined;
        slot.deadline = undefined;
        slot.deferred = false;
        if (slot.request.delivery !== "followUp" || !slot.current() || pending !== slot) {
            if (pending === slot)
                cancel();
            return;
        }
        let abortedOrInput = false;
        try {
            abortedOrInput = Boolean(ctx.signal?.aborted || ctx.hasPendingMessages());
        }
        catch {
            return; /* uncertain predicates preserve the pending slot for the next clean settlement */
        }
        if (abortedOrInput) {
            if (pending === slot)
                cancel();
            return;
        }
        refresh();
        try {
            if (pending === slot && slot.current())
                ctx.ui.notify(SETTLEMENT_FAULT_DIAGNOSTIC, "warning");
        }
        catch { /* a diagnostic failure cannot mask the original settlement fault */ }
    }
    function onBusy() {
        if (wake)
            wake.started = true;
        if (pending?.timer) {
            clearTimeout(pending.timer);
            pending.timer = undefined;
            pending.deadline = undefined;
            refresh();
        }
    }
    return { accept, cancel, reset, onBusy, onSelfPromptStart, observeTurn, onVacantTurn, onPriorityDelivery, onSettlementFault, onSettled, status };
}
