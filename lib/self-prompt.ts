/**
 * Zones: session-local notification, agent turn boundaries
 * Owns one ephemeral self-prompt, not Run delivery, user input or task selection.
 */
import type { ExtensionContext, TurnEndEvent, TurnEndEventResult } from "./pi.ts";

export type SelfPrompt = { prompt: string; delivery: "steer" | "followUp"; after_seconds?: number };
export type SelfPromptReceipt = { accepted: true; delivery: SelfPrompt["delivery"]; replaced: boolean; after_seconds?: number };

type Pending = { request: SelfPrompt; current: () => boolean; timer?: ReturnType<typeof setTimeout> };

function entry(prompt: string) {
  return {
    type: "custom_message" as const,
    customType: "pi-actors-self-prompt",
    display: true,
    content: `Agent self-prompt (not user input; no new authority):\n${prompt}`,
  };
}

/** A turn may request one successor. A later valid request replaces it, never queues another. */
export function createSelfPromptDelivery(
  send: (message: ReturnType<typeof entry>) => void,
  flushHigherPriority: (ctx: ExtensionContext) => boolean,
) {
  let pending: Pending | undefined;
  function cancel() {
    if (pending?.timer) clearTimeout(pending.timer);
    pending = undefined;
  }
  function accept(request: SelfPrompt, current: () => boolean): SelfPromptReceipt {
    const { prompt, delivery, after_seconds } = request;
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("notify requires a nonblank prompt");
    if (delivery !== "steer" && delivery !== "followUp") throw new Error("Invalid notification delivery");
    if (after_seconds !== undefined && (delivery !== "followUp" || !Number.isFinite(after_seconds) || after_seconds < 3 || after_seconds > 3600)) {
      throw new Error("after_seconds requires followUp and a delay of 3–3600 seconds");
    }
    if (!current()) throw new Error("Notification session is unavailable");
    const replaced = !!pending;
    cancel();
    pending = { request: { prompt, delivery, after_seconds }, current };
    return { accepted: true, delivery, replaced, ...(delivery === "followUp" ? { after_seconds: after_seconds ?? 3 } : {}) };
  }
  function observeTurn(event: TurnEndEvent, ctx: ExtensionContext) {
    if (pending && (event.outcome !== "completed" || ctx.signal?.aborted || ctx.hasPendingMessages() ||
        event.context.pendingMessages.length || !pending.current())) cancel();
  }
  function onVacantTurn(event: TurnEndEvent, ctx: ExtensionContext): TurnEndEventResult | undefined {
    const slot = pending;
    if (!slot || slot.request.delivery !== "steer" || !slot.current() || ctx.signal?.aborted ||
        ctx.isIdle() || ctx.hasPendingMessages() || pending !== slot) return;
    cancel();
    return { entries: [...event.entries, entry(slot.request.prompt)], continue: true };
  }
  function onSettled(ctx: ExtensionContext, blocked: boolean) {
    const slot = pending;
    if (!slot) return;
    if (blocked || !slot.current() || slot.request.delivery !== "followUp" || ctx.hasPendingMessages() || ctx.signal?.aborted) {
      cancel();
      return;
    }
    if (slot.timer || !ctx.isIdle()) return;
    slot.timer = setTimeout(() => {
      if (pending !== slot) return;
      try {
        if (!slot.current() || ctx.hasPendingMessages() || !ctx.isIdle() || flushHigherPriority(ctx) ||
            !slot.current() || !ctx.isIdle() || ctx.hasPendingMessages() || pending !== slot) return;
        cancel(); // Consume before crossing the host boundary, including ambiguous sends.
        send(entry(slot.request.prompt));
      } catch {
        if (slot.current()) ctx.ui.notify("Self-prompt delivery unconfirmed; not retried.", "warning");
      } finally {
        if (pending === slot) cancel();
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
  return { accept, cancel, onBusy, observeTurn, onVacantTurn, onSettled };
}
