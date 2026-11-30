/**
 * Async run state-directory ownership.
 * Owns: marker proof for lifecycle/retention and bounded physical directory observations.
 */
import { directRunSessionPaths } from "./paths.ts";
export declare const RUN_STATE_OWNERSHIP_FILE = ".run-state.json";
type DirectSessionPaths = NonNullable<ReturnType<typeof directRunSessionPaths>>;
type DirectSessionDirectoryUnavailable = {
    readonly state: "unavailable";
    readonly reason: "session_unavailable" | "directory_unavailable" | "observation_changed";
};
export type DirectRunSessionDirectoryObservation = DirectSessionDirectoryUnavailable | {
    readonly state: "observed";
    readonly paths: DirectSessionPaths;
    unchanged(): boolean;
};
/** One existing canonical directory frame; the caller must separately anchor its parent and logical owner. */
export declare function observeDirectDirectoryFrame(path: string): Readonly<{
    unchanged(): boolean;
}> | undefined;
/** Existing directory frames only. The caller must still admit its session lifetime and each selected state record. */
export declare function observeDirectRunSessionDirectories(root: string, ownerId: unknown): Readonly<DirectRunSessionDirectoryObservation>;
type DirectRunSessionVacancy = DirectSessionDirectoryUnavailable | {
    readonly state: "occupied";
} | {
    readonly state: "absent";
    readonly paths: DirectSessionPaths;
    unchanged(): boolean;
};
/** Observe only a vacant immediate slot in one retained root. Not an SDK admission, reservation or mkdir receipt. */
export declare function observeDirectRunSessionVacancy(root: string, ownerId: unknown): Readonly<DirectRunSessionVacancy>;
/** Exclusive fresh child claim for an already-observed session parent, under the caller's lifecycle lock. */
export declare function claimFreshDirectRunDirectory(stateDir: string, run: string, assertSession: () => void): () => boolean;
/** Observe an existing owned directory and marker without writing or admitting lifecycle effects. */
export declare function observeOwnedRunStateDirectory(stateDir: string, run: string, assertSession: () => void): () => boolean;
/** Read only the public marker identity, never its private ownership token. */
export declare function readOwnedRunStateDirectory(stateDir: string, options?: {
    maxBytes?: number;
}): {
    run: string;
    stateDir: string;
};
export declare function assertOwnedRunStateDirectory(stateDir: string, run: string): string;
export {};
