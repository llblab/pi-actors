/**
 * Zones: session-local notification, agent turn boundaries
 * Owns one ephemeral self-prompt, not Run delivery, user input or task selection.
 */
import type { ExtensionContext, TurnEndEvent, TurnEndEventResult } from "./pi.ts";

export const MIN_IDLE_MS = 3000;
export const MAX_IDLE_MS = 3_600_000;

export function assertIdleDelay(ms: unknown): asserts ms is number {
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < MIN_IDLE_MS || ms > MAX_IDLE_MS) {
    throw new Error(`notify delay must be an integer from ${MIN_IDLE_MS} to ${MAX_IDLE_MS} milliseconds`);
  }
}

export type SelfPrompt = { prompt: string; delivery: "steer" | "followUp"; delay?: number };
export type SelfPromptReceipt = { accepted: true; delivery: SelfPrompt["delivery"]; replaced: boolean; delay_ms?: number };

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
    const { prompt, delivery, delay } = request;
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("notify requires a nonblank prompt");
    if (delivery !== "steer" && delivery !== "followUp") throw new Error("Invalid notification delivery");
    if (delay !== undefined && delivery !== "followUp") throw new Error("steer does not accept a delay");
    if (delay !== undefined) assertIdleDelay(delay);
    if (!current()) throw new Error("Notification session is unavailable");
    const replaced = !!pending;
    cancel();
    pending = { request: { prompt, delivery, delay }, current };
    return { accepted: true, delivery, replaced, ...(delivery === "followUp" ? { delay_ms: delay ?? MIN_IDLE_MS } : {}) };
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
    }, slot.request.delay ?? MIN_IDLE_MS);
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
