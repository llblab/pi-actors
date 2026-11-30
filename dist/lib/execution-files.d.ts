export type ExecutionFileReferenceReading = {
    readonly availability: "available";
    readonly path: string;
    readonly local_path: string;
    readonly bytes_total: number;
    readonly mutable: true;
    readonly unchanged: () => boolean;
} | {
    readonly availability: "unavailable";
    readonly reason: "invalid_reference" | "reference_missing" | "reference_unavailable" | "reference_changed" | "reference_size_unrepresentable";
};
export declare const RUN_STREAM_SOURCE_MAX_BYTES: number;
export type ExecutionTextReading = {
    readonly availability: "available";
    readonly reference: Extract<ExecutionFileReferenceReading, {
        availability: "available";
    }>;
    readonly text: string;
} | {
    readonly availability: "unavailable";
    readonly reason: Extract<ExecutionFileReferenceReading, {
        availability: "unavailable";
    }>["reason"] | "reference_too_large" | "reference_invalid_text";
};
export declare const EXECUTION_RUNNER_STREAMS: readonly ["stdout", "stderr"];
export type ExecutionRunnerStream = typeof EXECUTION_RUNNER_STREAMS[number];
export type ExecutionRunnerStreamMetadata = Readonly<{
    bytes_total: number;
    modified_at: string;
}>;
export type ExecutionRunnerStreamObservation = Readonly<{
    state: "absent";
    unchanged(): boolean;
} | {
    state: "unavailable";
} | {
    state: "observed";
    metadata: ExecutionRunnerStreamMetadata;
    unchanged(): boolean;
    readText(isCurrent: () => boolean): Readonly<ExecutionTextReading>;
}>;
export type ExecutionFileMeasurement = Readonly<{
    path: string;
    bytes: number;
    lines?: number;
}>;
type FileMeasurement = Readonly<{
    state: "unavailable";
} | {
    state: "absent";
    unchanged(): boolean;
} | {
    state: "observed";
    file: ExecutionFileMeasurement;
    unchanged(): boolean;
}>;
/** Measures one already-selected absolute path without returning its bytes; caller owns selection and scope. */
export declare function observeExecutionFileMeasurement(path: string, isCurrent: () => boolean, options?: {
    countLines: false;
}): FileMeasurement;
/** Metadata-only: never reads body bytes, regardless of file size. */
export declare function observeExecutionFileReference(stateDir: string, request: unknown): Readonly<ExecutionFileReferenceReading>;
/** Already selected by a recorded manifest and caller lifetime; no discovery or body visibility. */
export declare function readRecordedExecutionSessionText(stateDir: string, path: string, maxBytes: number, isCurrent: () => boolean): Readonly<ExecutionTextReading>;
/** Metadata only; caller fences Run ownership and lifetime. Late loss is not absence. */
export declare function observeExecutionRunnerStream(stateDir: string, stream: ExecutionRunnerStream): ExecutionRunnerStreamObservation;
export {};
