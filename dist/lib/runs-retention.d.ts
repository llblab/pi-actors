/**
 * Run retention
 * Zones: age cleanup of finished Runs and empty session directories
 * Owns the only automatic removal of Run state; manual archive and prune do not exist.
 */
export declare const RUN_MAX_AGE_MS: number;
export interface RunCleanupResult {
    readonly runs: number;
    readonly sessions: number;
}
/**
 * Remove expired Runs individually. Only an empty non-calling session with old support and no delivery hold can expire.
 */
export declare function cleanupExpiredRuns(root: string, currentOwnerId: string, options?: {
    maxAgeMs?: number;
    now?: number;
}): RunCleanupResult;
