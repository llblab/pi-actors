function entry(prompt) {
    return {
        type: "custom_message",
        customType: "pi-actors-self-prompt",
        display: true,
        content: `Agent self-prompt (not user input; no new authority):\n${prompt}`,
    };
}
/** A turn may request one successor. A later valid request replaces it, never queues another. */
export function createSelfPromptDelivery(send, flushHigherPriority) {
    let pending;
    function cancel() {
        if (pending?.timer)
            clearTimeout(pending.timer);
        pending = undefined;
    }
    function accept(request, current) {
        const { prompt, delivery, after_seconds } = request;
        if (typeof prompt !== "string" || !prompt.trim())
            throw new Error("notify requires a nonblank prompt");
        if (delivery !== "steer" && delivery !== "followUp")
            throw new Error("Invalid notification delivery");
        if (after_seconds !== undefined && (delivery !== "followUp" || !Number.isFinite(after_seconds) || after_seconds < 3 || after_seconds > 3600)) {
            throw new Error("after_seconds requires followUp and a delay of 3–3600 seconds");
        }
        if (!current())
            throw new Error("Notification session is unavailable");
        const replaced = !!pending;
        cancel();
        pending = { request: { prompt, delivery, after_seconds }, current };
        return { accepted: true, delivery, replaced, ...(delivery === "followUp" ? { after_seconds: after_seconds ?? 3 } : {}) };
    }
    function onTurnEnd(event, ctx, higherPriority) {
        const slot = pending;
        if (!slot)
            return;
        if (event.outcome !== "completed" || ctx.signal?.aborted || ctx.hasPendingMessages() || event.context.pendingMessages.length || !slot.current()) {
            cancel();
            return;
        }
        if (slot.request.delivery !== "steer" || higherPriority || ctx.isIdle())
            return;
        cancel();
        return { entries: [...event.entries, entry(slot.request.prompt)], continue: true };
    }
    function onSettled(ctx, blocked) {
        const slot = pending;
        if (!slot)
            return;
        if (blocked || !slot.current() || slot.request.delivery !== "followUp" || ctx.hasPendingMessages() || ctx.signal?.aborted) {
            cancel();
            return;
        }
        if (slot.timer || !ctx.isIdle())
            return;
        slot.timer = setTimeout(() => {
            if (pending !== slot)
                return;
            try {
                if (!slot.current() || ctx.hasPendingMessages() || !ctx.isIdle() || flushHigherPriority(ctx) ||
                    !slot.current() || !ctx.isIdle() || ctx.hasPendingMessages() || pending !== slot)
                    return;
                cancel(); // Consume before crossing the host boundary, including ambiguous sends.
                send(entry(slot.request.prompt));
            }
            catch {
                if (slot.current())
                    ctx.ui.notify("Self-prompt delivery unconfirmed; not retried.", "warning");
            }
            finally {
                if (pending === slot)
                    cancel();
            }
        }, (slot.request.after_seconds ?? 3) * 1000);
        slot.timer.unref?.();
    }
    function onBusy() {
        if (pending?.timer) {
            clearTimeout(pending.timer);
            pending.timer = undefined;
        }
    }
    return { accept, cancel, onBusy, onTurnEnd, onSettled };
}
