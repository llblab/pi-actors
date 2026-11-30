/**
 * Coordinator delivery persistence.
 * Zones: owner-scoped completion batches and urgent steers, delivery phase fencing, bounded receipts
 * Owns immutable member snapshots, the completion card and its bounded projections; excludes logical-session admission, Run discovery, primary authorization and Pi scheduling.
 */
import { type RunDirectoryNavigation } from "./runs-index.ts";
import { type RunCompletionText, type RunPrimaryTextBinding } from "./runs-outcomes.ts";
export type RunCompletionDeliveryStatus = "done" | "failed" | "killed" | "exited";
export type RunDeliveryPhase = "pending" | "queued" | "presented";
export interface RunCompletionBatchMember {
    artifacts?: Record<string, string>;
    /** Exit code of a Run that did not finish successfully. */
    exit_code?: number;
    /** Declared artifacts left out of `artifacts`. */
    artifacts_omitted?: number;
    output?: string;
    primary_text?: Readonly<RunPrimaryTextBinding>;
    completion_text?: Readonly<RunCompletionText>;
    run: string;
    run_instance_id: string;
    state_dir: string;
    status: RunCompletionDeliveryStatus;
    summary: string;
    terminal_at: string;
}
export interface RunCompletionInventorySource {
    readonly path: string;
    readonly sha256: string;
    readonly bytes_total: number;
    readonly members_total: number;
}
export interface RunCompletionFileNavigation {
    readonly member_index: number;
    readonly locations: Readonly<RunDirectoryNavigation>;
}
export interface RunCompletionBatch {
    attempts?: number;
    readonly file_navigation?: readonly Readonly<RunCompletionFileNavigation>[];
    /** Captured display choices; absence preserves the bytes of older pending cards. */
    readonly compact_artifact_names?: true;
    readonly stream_files_first?: true;
    readonly text_budget?: number;
    readonly inventory_source?: Readonly<RunCompletionInventorySource>;
    batch_id: string;
    created_at: string;
    last_error?: string;
    last_failed_at?: string;
    members: readonly RunCompletionBatchMember[];
    phase: RunDeliveryPhase;
    presented_at?: string;
    queued_at?: string;
}
export interface RunSteerEnvelope {
    attempts?: number;
    content: string;
    created_at: string;
    event_id: string;
    kind: string;
    last_error?: string;
    last_failed_at?: string;
    level: "info" | "warning" | "error";
    occurred_at: string;
    phase: RunDeliveryPhase;
    presented_at?: string;
    queued_at?: string;
    run: string;
    run_instance_id: string;
    state_dir: string;
    steer_id: string;
}
export interface RunDeliveryReceipt {
    delivery_id: string;
    kind: "completion_batch" | "urgent_steer";
    presented_at: string;
}
export interface RunDeliveryJournal {
    completion_batch?: RunCompletionBatch;
    owner_id: string;
    receipts: RunDeliveryReceipt[];
    schema: "run-delivery-v1";
    steers: RunSteerEnvelope[];
}
export interface AdmitRunCompletionBatchInput {
    batchId?: string;
    fileNavigation?: readonly Readonly<RunCompletionFileNavigation>[];
    members: readonly RunCompletionBatchMember[];
    now?: Date;
    ownerId: string;
    tempDir: string;
}
export interface RunDeliveryTransitionInput {
    batchId: string;
    now?: Date;
    ownerId: string;
    tempDir: string;
}
export interface AdmitRunSteerEnvelopeInput {
    content: string;
    eventId: string;
    kind: string;
    level: "info" | "warning" | "error";
    now?: Date;
    occurredAt: string;
    ownerId: string;
    run: string;
    runInstanceId: string;
    stateDir: string;
    steerId?: string;
    tempDir: string;
}
export interface RunSteerTransitionInput {
    now?: Date;
    ownerId: string;
    steerId: string;
    tempDir: string;
}
type DirectDeliveryFence = () => boolean;
/** One owned journal observation, not a grant of SDK lifetime or delivery authority. */
export declare function observeDirectRunDeliveryJournal(root: string, ownerId: string, fence?: DirectDeliveryFence): {
    journal: RunDeliveryJournal;
    unchanged: () => boolean;
};
/** Ordinary flat scheduling rejects members not located at exact owner-local slots. */
export declare function observeDirectOrdinaryRunDeliveryJournal(root: string, ownerId: string, fence: DirectDeliveryFence): {
    journal: RunDeliveryJournal;
    unchanged: () => boolean;
} | undefined;
/** Retention already selected the physical session. Read only its canonical leaf, without granting delivery authority. */
export declare function observeRunDeliveryRetention(root: string, directory: string, fence: DirectDeliveryFence): Readonly<{
    path: string;
    held: ReadonlySet<string>;
    unchanged(): boolean;
}> | undefined;
/** Encode only the initial journal; this does not admit an owner or initialize storage. */
export declare function encodeEmptyRunDeliveryJournal(ownerId: string): string;
/** Fresh capture; requires an already established owner journal. */
export declare function admitDirectRunCompletionBatch(input: AdmitRunCompletionBatchInput, fence?: DirectDeliveryFence): RunCompletionBatch;
/** Flat ordinary transitions; the caller separately proves actual delivery acceptance. */
export declare function advanceDirectRunCompletionBatch(input: RunDeliveryTransitionInput, transition: {
    kind: "queued" | "pending" | "presented" | "finalize";
} | {
    kind: "failure";
    error: unknown;
}, fence?: DirectDeliveryFence): boolean;
export declare function getRunSteerDeliveryId(input: {
    eventId: string;
    runInstanceId: string;
    stateDir: string;
}): string;
/** Storage only. The caller must retain the admitted SDK/Run and event observation. */
export declare function admitDirectRunSteerEnvelope(input: AdmitRunSteerEnvelopeInput, fence: DirectDeliveryFence): RunSteerEnvelope | undefined;
/** Journal phase mutation only; this does not authorize send, Pi acceptance or a Run-local Trace marker. */
export declare function advanceDirectRunSteer(input: RunSteerTransitionInput, transition: {
    kind: "queued" | "pending" | "presented" | "finalize";
} | {
    kind: "failure";
    error: unknown;
}, fence: DirectDeliveryFence): boolean;
export declare function formatRunCompletionBatchMessage(batch: RunCompletionBatch): string;
export interface RunCompletionPresentation {
    readonly format: typeof completionYamlCodec;
    readonly content_sha256: string;
}
export declare function projectRunCompletionBatchPresentation(batch: RunCompletionBatch): {
    content: string;
    presentation: RunCompletionPresentation;
};
export interface RunCompletionPresentationView {
    text: string;
    compact: boolean;
    segments?: readonly Readonly<{
        kind: "header" | "body" | "marker" | "separator";
        text: string;
    }>[];
}
/** An invalid or missing hint reveals all content; other messages keep the host renderer. */
export declare function readRunCompletionPresentation(content: string, value: unknown): RunCompletionPresentationView | undefined;
export type CompletionYamlData = null | boolean | number | string | CompletionYamlData[] | {
    [key: string]: CompletionYamlData;
};
export type CompletionYamlPart = {
    body: string;
} | {
    marker: string;
};
export interface CompletionYamlPacket {
    batchId: string;
    records: {
        metadata: Record<string, CompletionYamlData>;
        parts: CompletionYamlPart[];
    }[];
    service?: Record<string, CompletionYamlData>;
}
export interface CompletionYamlBlock {
    kind: "header" | "body" | "marker" | "separator";
    start: number;
    end: number;
    record: number;
    part?: number;
}
type CompletionYamlUnavailable = {
    state: "unavailable";
};
declare const completionYamlCodec = "completion_yaml_core_v1";
/**
 * Data-only completion carrier, not source/privacy/identity/acceptance authority.
 * Grammar: canonical YAML headers, no physical blank lines. Bare headers end LF;
 * another record adds LF. Body headers are --- LF / YAML / --- LF then raw parts;
 * another record adds LF LF, independently of authored trailing CR/LF. Parts are
 * ordered single-key body/marker UTF-16 lengths, never offsets. Only the first
 * _completion carries codec/batch_id/service. Absent body is DTO parts:[] (no
 * wire parts); selected empty body is body:0 and has a closed header. Zero rows
 * is one bare service-only header requiring nonempty selected service facts.
 * Capture calls this after fitting; the carrier itself does not clip, fit, read sources or admit work.
 */
export declare function encodeCompletionYamlCarrier(input: unknown): {
    state: "available";
    text: string;
} | CompletionYamlUnavailable;
/** Strict whole-carrier decoder. Derived ranges are consistency data, never authenticity. */
export declare function readCompletionYamlCarrier(input: unknown): {
    state: "available";
    packet: CompletionYamlPacket;
    blocks: CompletionYamlBlock[];
} | CompletionYamlUnavailable;
export {};
