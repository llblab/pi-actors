/**
 * Zones: session-local notification, agent turn boundaries
 * Owns one ephemeral self-prompt, not Run delivery, user input or task selection.
 */
import type { ExtensionContext, TurnEndEvent, TurnEndEventResult } from "./pi.ts";
export declare const MIN_IDLE_MS = 3000;
export declare const MAX_IDLE_MS = 3600000;
export declare function assertIdleDelay(ms: unknown): asserts ms is number;
export type SelfPrompt = {
    prompt: string;
    delivery: "steer" | "followUp";
    delay?: number;
};
export type SelfPromptReceipt = {
    accepted: true;
    delivery: SelfPrompt["delivery"];
    replaced: boolean;
    delay_ms?: number;
};
declare function entry(prompt: string): {
    type: "custom_message";
    customType: string;
    display: boolean;
    content: string;
};
/** A turn may request one successor. A later valid request replaces it, never queues another. */
export declare function createSelfPromptDelivery(send: (message: ReturnType<typeof entry>) => void, flushHigherPriority: (ctx: ExtensionContext) => boolean): {
    accept: (request: SelfPrompt, current: () => boolean) => SelfPromptReceipt;
    cancel: () => void;
    onBusy: () => void;
    observeTurn: (event: TurnEndEvent, ctx: ExtensionContext) => void;
    onVacantTurn: (event: TurnEndEvent, ctx: ExtensionContext) => TurnEndEventResult | undefined;
    onSettled: (ctx: ExtensionContext, blocked: boolean) => void;
};
export {};
