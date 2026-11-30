/**
 * Owns: immediate session Run discovery, exact-slot selection, natural-outcome inventory and per-Run file locations.
 * Excludes: launch wiring, model delivery, work/native authority, and retained-generation storage.
 */
import { type RunRecordIdentity } from "./runs-identity.ts";
import { type AsyncRunStatus } from "./runs-status.ts";
export interface RunStateDiscoveryIssue {
    path: string;
    reason: "depth_truncated" | "unreadable";
}
export interface DirectRunDirectoryDiscovery {
    readonly issues: readonly RunStateDiscoveryIssue[];
    readonly runs: readonly Readonly<Pick<RunRecordIdentity, "run" | "run_instance_id"> & {
        state_dir: string;
        direct_attention?: "normal" | "silent";
        direct_inspectable?: true;
        unchanged(): boolean;
    }>[];
    unchanged(): boolean;
}
/** Select one immediate ordinary slot, or a singleton for read-only summary. The fence checks physical frames only. */
export declare function observeNamedDirectRunSlot(root: string, ownerId: string, run: string, current: () => boolean, mode?: "include_singleton"): DirectRunDirectoryDiscovery["runs"][number] | undefined;
/** Flat discovery: exact owner, immediate Run slots, no status probes or catalogue access. */
export declare function discoverDirectRunSessionDirs(root: string, ownerId: string): Readonly<DirectRunDirectoryDiscovery>;
export type DirectRunInventoryFilter = "done" | "failed";
export type DirectRunInventory = {
    readonly state: "available";
    readonly coverage: "observed" | "partial";
    readonly runs: readonly Readonly<{
        run: string;
        run_instance_id: string;
        state_dir: string;
        ownerId: string;
        status: AsyncRunStatus | "unproven";
    }>[];
} | {
    readonly state: "unavailable";
    readonly reason: "session_unavailable" | "inventory_unavailable" | "unsupported_status_filter";
};
/** Current-slot inventory with only natural outcome labels; no process/Trace probes. */
export declare function readDirectRunInventory(root: string, ownerId: string, isCurrent: () => boolean, filter?: string): Readonly<DirectRunInventory>;
/** Public display inventory: sample status inside the original per-row and SDK fences, before formatting. */
export declare function readDirectRunDisplayInventory(root: string, ownerId: string, isCurrent: () => boolean): Readonly<DirectRunInventory>;
export interface RunNavigationFile {
    readonly role: string;
    readonly format_hint: "json" | "jsonl" | "text";
    readonly state: "present" | "missing" | "unavailable";
    readonly path: string | null;
    readonly bytes_total?: number;
    readonly mutable: true;
}
export type RunDirectoryNavigation = {
    readonly state: "unavailable";
    readonly reason: "session_unavailable" | "session_mismatch" | "session_changed" | "identity_unavailable" | "identity_mismatch" | "observation_changed" | "navigation_unavailable" | "response_too_large";
} | {
    readonly state: "available";
    readonly content_scope: "file_locations_only";
    readonly file_inventory_scope: "canonical_starting_locations";
    readonly run: string;
    readonly run_instance_id: string;
    readonly directory: string;
    readonly files: readonly Readonly<RunNavigationFile>[];
};
/** Pure data decoder for frozen location packets; schema validity never grants read/publication/work authority. */
export declare function decodeRunDirectoryNavigation(value: unknown): Readonly<RunDirectoryNavigation>;
/** One exact current-session Run's physical starting locations; no catalog/body reads or authority recovery. */
export declare function readRunDirectoryNavigation(stateDir: string, expected: unknown, sessionId: string | undefined): Readonly<RunDirectoryNavigation>;
