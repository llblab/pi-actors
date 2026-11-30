/**
 * Run result-producer admission and natural terminal publication.
 * Owns: producer authority, work/scoped evidence admission and first-result source bindings.
 * Excludes: workload execution, process/tree proof, and delivery.
 */
import { type RunPrimaryTextBinding } from "./runs-outcomes.ts";
import { type AppendTraceEventInput } from "./runs-trace.ts";
export interface RunResultProducer {
    readonly run: string;
    readonly runInstanceId: string;
    readonly ownerId?: string;
    readonly pid: number;
    readonly processIdentityDigest?: string;
}
export interface RunProducerCleanupFailure {
    readonly status: "release_unproven";
    readonly error_code: string;
}
export interface RunResultPublicationOptions {
    /** Invocation-local trusted kernel port; source preparation/publication must already be complete. */
    primaryText?: () => Readonly<RunPrimaryTextBinding>;
    /** Synchronous evidence updates, only after producer and first-result admission. */
    prepare?: () => void;
    trace?: AppendTraceEventInput;
    /** Contention instrumentation must not mutate Run state before revalidation. */
    onLockContention?: () => void;
}
export declare function admitRunResultProducer(stateDir: string): {
    meta: Record<string, unknown>;
    producer: RunResultProducer;
};
/**
 * Synchronous kernel preparation/native launch only. Never await workload or inference under this lock.
 * Runtime-local authority retains its native fingerprint without OS reprobes; a live self-PID cannot recycle.
 * Separate child-Run admission and complete owned-scope receipts remain with their lifecycle owners.
 */
export declare function withRunWorkAdmission<T>(stateDir: string, producer: RunResultProducer, admit: () => T, options?: Pick<RunResultPublicationOptions, "onLockContention">): T;
/** Synchronous evidence writes only; this never grants work or terminal authority. */
export declare function withRunProducerEvidence<T>(stateDir: string, producer: RunResultProducer, record: (context: {
    readonly status: "running" | "done" | "failed";
}) => T, options?: Pick<RunResultPublicationOptions, "onLockContention">): T;
export declare function publishRunResult(stateDir: string, producer: RunResultProducer, result: Record<string, unknown>, options?: RunResultPublicationOptions): boolean;
