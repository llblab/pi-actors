import type { ExtensionContext, TurnEndEvent, TurnEndEventResult } from "./pi.ts";
export declare const SELF_PROMPT_CUSTOM_TYPE = "pi-actors-notify";
export declare function isSelfPromptCustomType(customType: unknown): boolean;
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
    requires?: string;
};
export type SelfPromptActivity = {
    phase: "waiting" | "running";
    streak: number;
    total: number;
} | {
    phase: "countdown";
    deadline: number;
};
export type SelfPromptHigherPriority = "delivered" | "none" | "completion-send-failed";
export type SelfPromptStatus = {
    phase: "pending";
    delivery: SelfPrompt["delivery"];
} | {
    phase: "countdown";
    delivery: "followUp";
    remaining_ms: number;
} | {
    phase: "awaiting_start";
} | {
    phase: "running";
};
declare function entry(prompt: string, wakeId?: string): {
    type: "custom_message";
    customType: string;
    details?: {
        wakeId: string;
    } | undefined;
    display: boolean;
    content: string;
};
/** A turn may request one successor. A later valid request replaces it, never queues another. */
export declare function createSelfPromptDelivery(send: (message: ReturnType<typeof entry>) => void, flushHigherPriority: (ctx: ExtensionContext) => SelfPromptHigherPriority, show?: (activity?: SelfPromptActivity) => void): {
    accept: (request: SelfPrompt, current: () => boolean) => SelfPromptReceipt;
    cancel: () => void;
    reset: () => void;
    onBusy: () => void;
    onSelfPromptStart: (details: unknown) => void;
    observeTurn: (event: TurnEndEvent, ctx: ExtensionContext) => void;
    onVacantTurn: (event: TurnEndEvent, ctx: ExtensionContext) => TurnEndEventResult | undefined;
    onPriorityDelivery: (kind: "completion" | "steer") => void;
    onSettlementFault: (ctx: ExtensionContext) => void;
    onSettled: (ctx: ExtensionContext, suppressed: boolean) => void;
    status: () => SelfPromptStatus | undefined;
};
export {};
