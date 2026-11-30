/**
 * Generation-bound Run outcome and output.
 * Owns: canonical result classification, the descriptor of a Run's own output file, its binding schemas and the
 * checked read that fills a completion with a prefix of that file.
 * Excludes: lock acquisition, result publication, signals, exit proof and delivery.
 */
import { type RunRecordIdentity } from "./runs-identity.ts";
export declare const RUN_PRIMARY_TEXT_PROTOCOL = "run-primary-text-v1";
/** The Run's published output and error files, relative to its Run directory. */
export declare const RUN_PRIMARY_SOURCE_FILE = "stdout.txt";
export declare const RUN_ERROR_SOURCE_FILE = "stderr.txt";
export interface RunPrimaryTextOutput {
    readonly text_basis?: "actor_response";
    readonly upstream_truncated?: boolean;
    readonly source: {
        readonly path: string;
        readonly run_instance_id: string;
        readonly sha256: string;
    };
    readonly bytes_total: number;
    readonly shown_bytes: {
        readonly start: number;
        readonly end: number;
    };
    readonly chars_total: number;
    readonly chars_shown: number;
    readonly chars_omitted: number;
    readonly preview: string;
    readonly truncated: boolean;
    readonly redacted: boolean;
}
/** Completion-only admitted source text; this data is not an independent publication or read grant. */
export interface RunCompletionText {
    readonly text: string;
    readonly shown_bytes: Readonly<{
        start: number;
        end: number;
    }>;
}
/** Prefix presentation only; preserve Unicode scalars and never split an admitted CRLF. */
export declare function projectRunCompletionText(text: string, maxBytes: number): Readonly<RunCompletionText>;
export declare function decodeRunCompletionText(primary: Readonly<RunPrimaryTextBinding> | undefined, value: unknown): Readonly<RunCompletionText>;
export type RunPrimaryTextBinding = {
    readonly output: Readonly<RunPrimaryTextOutput>;
} | {
    readonly output: null;
    readonly output_unavailable: string;
};
/** Curated JSON-data schema only; neither decoding nor a protocol marker admits a body, producer or work. */
export declare function decodeRunPrimaryTextBinding(stateDir: string, generation: string, value: unknown): Readonly<RunPrimaryTextBinding>;
export declare const RUN_OUTCOME_PROTOCOL: "run-outcome-v1";
export type RunNaturalOutcomeReading = {
    state: "absent" | "invalid";
} | {
    state: "accepted";
    status: "done" | "failed";
};
export interface RunNaturalOutcomeSnapshot {
    readonly result: Record<string, unknown> | undefined;
    readonly outcome: RunNaturalOutcomeReading;
}
/** Select a natural status from the caller's already observed result; never reopen the source. */
export declare function classifyObservedNaturalStatus(meta: Record<string, unknown>, result: unknown): "done" | "failed" | undefined;
type BoundRunResult = {
    state: "absent";
    unchanged(): boolean;
} | {
    state: "unavailable";
} | {
    state: "observed";
    result: Record<string, unknown> | undefined;
    unchanged(): boolean;
};
/** Checked result for internal status/metadata readers. Retain the leaf fence even when its value is not bound. */
export declare function observeBoundRunResult(stateDir: string, runInstanceId: string, maxBytes: number): Readonly<BoundRunResult>;
export type RunOutcomeMetadata = Readonly<{
    code: number;
    recorded_at: string;
    terminal_status: "done" | "failed";
}>;
type RunOutcomeMetadataObservation = {
    state: "absent";
    unchanged(): boolean;
} | {
    state: "unavailable";
} | {
    state: "observed";
    outcome: RunOutcomeMetadata;
    unchanged(): boolean;
};
/** Fixed checked result leaf. The caller must fence the original directory and owner; no raw result fields escape. */
export declare function observeRunOutcomeMetadata(stateDir: string, runInstanceId: string, maxBytes: number): Readonly<RunOutcomeMetadataObservation>;
/** Read one regular-file result snapshot for both precedence and rendering; data never grants work/stop authority. */
export declare function readRunNaturalOutcomeSnapshot(stateDir: string, meta: Record<string, unknown>, readResult?: (path: string) => unknown): Readonly<RunNaturalOutcomeSnapshot>;
/** Result bodies remain in their existing canonical file; this is admission, not a second store. */
export declare function readRunNaturalOutcome(stateDir: string, meta: Record<string, unknown>): RunNaturalOutcomeReading;
/**
 * Describe an output file exactly as it is on disk: nothing is rewritten or masked, so a completion prefix and
 * its continuation line refer to the same bytes the reader opens.
 */
export declare function describeRunOutput(path: string, generation: string, response?: Readonly<{
    upstream_truncated: boolean;
}>): Readonly<RunPrimaryTextBinding>;
export type RunCompletionOutputReading = {
    readonly state: "available";
    readonly output: Readonly<RunPrimaryTextOutput>;
    readonly original_output: Readonly<RunPrimaryTextOutput>;
    readonly unchanged: () => boolean;
} | {
    readonly state: "unavailable";
    readonly reason: string;
    readonly output_unavailable?: string;
};
/**
 * Eligible completion only: the canonical result's own binding, verified against the file it names. `output`
 * carries the bounded prefix selected from that same verified read; `original_output` is the recorded binding.
 */
export declare function readRunCompletionOutput(stateDir: string, expected: Readonly<RunRecordIdentity>): Readonly<RunCompletionOutputReading>;
export {};
