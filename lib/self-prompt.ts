/**
 * Zones: session-local notification, agent turn boundaries
 * Owns one ephemeral self-prompt, not Run delivery, user input or task selection.
 */
import { randomUUID } from "node:crypto";
import type { ExtensionContext, TurnEndEvent, TurnEndEventResult } from "./pi.ts";

export const MIN_IDLE_MS = 3000;
export const MAX_IDLE_MS = 3_600_000;

export function assertIdleDelay(ms: unknown): asserts ms is number {
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < MIN_IDLE_MS || ms > MAX_IDLE_MS) {
    throw new Error(`notify delay must be an integer from ${MIN_IDLE_MS} to ${MAX_IDLE_MS} milliseconds`);
  }
}

export type SelfPrompt = { prompt: string; delivery: "steer" | "followUp"; delay?: number };
export type SelfPromptReceipt = { accepted: true; delivery: SelfPrompt["delivery"]; replaced: boolean; delay_ms?: number; requires?: string };

export type SelfPromptActivity =
  | { phase: "waiting" | "running"; streak: number; total: number }
  | { phase: "countdown"; deadline: number };

type Pending = { request: SelfPrompt; current: () => boolean; timer?: ReturnType<typeof setTimeout>; deadline?: number };

function entry(prompt: string, wakeId?: string) {
  return {
    type: "custom_message" as const,
    customType: "pi-actors-self-prompt",
    ...(wakeId ? { details: { wakeId } } : {}),
    display: true,
    content: `Agent self-prompt (not user input; no new authority):\n${prompt}`,
  };
}

/** A turn may request one successor. A later valid request replaces it, never queues another. */
export function createSelfPromptDelivery(
  send: (message: ReturnType<typeof entry>) => void,
  flushHigherPriority: (ctx: ExtensionContext) => boolean,
  show?: (activity?: SelfPromptActivity) => void,
) {
  let pending: Pending | undefined;
  let wake: { id: string; started: boolean } | undefined;
  let streak = 0, total = 0;
  function refresh() {
    if (!show) return;
    try {
      if (pending?.deadline !== undefined) show({ phase: "countdown", deadline: pending.deadline });
      else if (pending?.request.delivery === "followUp" || wake) show({ phase: "waiting", streak: streak + 1, total: total + 1 });
      else if (streak) show({ phase: "running", streak, total });
      else show();
    } catch { /* Status is never a delivery gate. */ }
  }
  function discardSlot() {
    if (pending?.timer) clearTimeout(pending.timer);
    pending = undefined;
  }
  function cancel() {
    if (!pending && !wake && !streak) return;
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
  function onSelfPromptStart(details: unknown) {
    if (!wake?.started || !details || typeof details !== "object" ||
        !("wakeId" in details) || details.wakeId !== wake.id) return;
    wake = undefined;
    streak++;
    total++;
    refresh();
  }
  function accept(request: SelfPrompt, current: () => boolean): SelfPromptReceipt {
    const { prompt, delivery, delay } = request;
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("notify requires a nonblank prompt");
    if (delivery !== "steer" && delivery !== "followUp") throw new Error("Invalid notification delivery");
    if (delay !== undefined && delivery !== "followUp") throw new Error("steer does not accept a delay");
    if (delay !== undefined) assertIdleDelay(delay);
    if (!current()) throw new Error("Notification session is unavailable");
    const replaced = !!pending;
    discardSlot();
    pending = { request: { prompt, delivery, delay }, current };
    refresh();
    return { accepted: true, delivery, replaced, ...(delivery === "followUp" ? { delay_ms: delay ?? MIN_IDLE_MS, requires: "Pi >=1.1.0: agent_settled.aborted=false" } : {}) };
  }
  function observeTurn(event: TurnEndEvent, ctx: ExtensionContext) {
    // A retry can follow an error boundary. Keep an already running indicator
    // until settlement, but never carry a pending request through a failed turn.
    if (pending && (event.outcome !== "completed" || ctx.signal?.aborted || ctx.hasPendingMessages() ||
        event.context.pendingMessages.length || !pending.current())) cancel();
  }
  function onVacantTurn(event: TurnEndEvent, ctx: ExtensionContext): TurnEndEventResult | undefined {
    const slot = pending;
    if (!slot || slot.request.delivery !== "steer" || !slot.current() || ctx.signal?.aborted ||
        ctx.isIdle() || ctx.hasPendingMessages() || pending !== slot) return;
    discardSlot();
    return { entries: [...event.entries, entry(slot.request.prompt)], continue: true };
  }
  function onSettled(ctx: ExtensionContext, blocked: boolean) {
    const slot = pending;
    if (!slot) { cancel(); return; }
    if (blocked || !slot.current() || slot.request.delivery !== "followUp" || ctx.hasPendingMessages() || ctx.signal?.aborted) {
      cancel();
      return;
    }
    if (slot.timer || !ctx.isIdle()) return;
    const delay = slot.request.delay ?? MIN_IDLE_MS;
    slot.deadline = performance.now() + delay;
    slot.timer = setTimeout(() => {
      if (pending !== slot) return;
      try {
        if (!slot.current() || ctx.hasPendingMessages() || !ctx.isIdle() || flushHigherPriority(ctx) ||
            !slot.current() || !ctx.isIdle() || ctx.hasPendingMessages() || pending !== slot) return;
        const id = randomUUID();
        discardSlot(); // Consume before crossing the host boundary, including ambiguous sends.
        wake = { id, started: false };
        send(entry(slot.request.prompt, id));
        if (wake?.id === id) refresh();
      } catch {
        if (wake && !pending) cancel();
        if (slot.current()) ctx.ui.notify("Self-prompt delivery unconfirmed; not retried.", "warning");
      } finally {
        if (pending === slot) cancel();
      }
    }, delay);
    slot.timer.unref?.();
    refresh();
  }
  function onBusy() {
    if (wake) wake.started = true;
    if (pending?.timer) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
      pending.deadline = undefined;
      refresh();
    }
  }
  return { accept, cancel, reset, onBusy, onSelfPromptStart, observeTurn, onVacantTurn, onSettled };
}
