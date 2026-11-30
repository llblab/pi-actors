/**
 * Public inspect tool behavior.
 * Zones: current-session Run list and one-Run summary
 * Owns presentation of already admitted Run facts; evidence admission and privacy stay in domain readers.
 */
import type { DirectRunSummary } from "./inspector.ts";
import type { DirectRunInventory } from "./runs-index.ts";
/** Kernel-supplied ports bound to the original session; an absent port means unavailable, never another route. */
export interface InspectRunPorts {
    readDirectInventory?(): Readonly<DirectRunInventory>;
    readDirectSummary?(run: string): DirectRunSummary | undefined;
}
export declare function createInspectToolDefinition<TContext = unknown>(): any;
