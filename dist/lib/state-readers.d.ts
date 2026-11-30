/**
 * Resilient state readers.
 * Zones: file-backed actor state, JSON/JSONL diagnostics, inspect safety
 * Owns best-effort JSON and JSONL parsing helpers for operator-facing state reads.
 */
export interface StateReadDiagnostic {
    line?: number;
    message: string;
    path: string;
}
export interface JsonReadResult<T> {
    diagnostics: StateReadDiagnostic[];
    value: T;
}
export interface JsonlReadResult<T> {
    diagnostics: StateReadDiagnostic[];
    records: T[];
    truncated?: boolean;
}
export interface JsonlReadOptions {
    maxBytes?: number;
}
/** A bounded leaf observation, not its owner or parents. */
export declare function observeStateJson(path: string, maxBytes: number, options?: {
    requireSingleLink?: true;
}): Readonly<{
    value: unknown;
    unchanged(): boolean;
}>;
type OptionalStateObservation<T> = Readonly<({
    state: "absent";
} | {
    state: "observed";
    value: T;
    bytes: number;
}) & {
    unchanged(): boolean;
}>;
/** Checked single-link observation, including first-lstat absence. Caller owns parent/lifetime fences. */
export declare function observeOptionalStateJson(path: string, maxBytes: number): OptionalStateObservation<unknown>;
/** Same leaf contract as JSON; malformed lines remain explicit selected diagnostics. */
export declare function observeOptionalStateJsonl(path: string, maxBytes: number): OptionalStateObservation<JsonlReadResult<unknown>>;
export declare function readJsonFileResilient<T>(path: string, fallback: T, options?: {
    maxBytes?: number;
    strictUtf8?: boolean;
}): JsonReadResult<T>;
export declare function readJsonlFileResilient<T>(path: string, options?: JsonlReadOptions): JsonlReadResult<T>;
export {};
