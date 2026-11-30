/**
 * Owns: Run status and progress derivation.
 * Excludes: export publication, scheduling and native scope closure.
 */
export type AsyncRunStatus = "running" | "done" | "failed" | "exited" | "cancelled" | "killed";
type RunJsonReader = (path: string) => Record<string, unknown> | undefined;
export declare function classifyRunInterruption(events: readonly Readonly<{
    kind?: unknown;
}>[]): "cancelled" | "killed" | undefined;
/** Display status from the caller's checked result and Trace; only the runner identity is sampled here. */
export declare function projectObservedRunStatus(meta: Record<string, unknown>, result: Record<string, unknown> | undefined, interrupted: () => "cancelled" | "killed" | undefined): AsyncRunStatus;
export declare function buildRunStatus(stateDir: string, meta: Record<string, unknown>, readJson: RunJsonReader, interruption?: "none"): Record<string, unknown>;
/** Progress facts recorded in the steps file, in the shape status consumers read. */
export declare function projectRunProgress(steps: Record<string, unknown> | undefined): Record<string, unknown> | null;
export {};
