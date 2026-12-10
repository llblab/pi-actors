/**
 * Shared output, preview, and Control envelope limits.
 * Zones: output governance, Trace previews, Inspect defaults, Control portability
 */
export declare const DEFAULT_INSPECT_LINES = 40;
export declare const TOOL_OUTPUT_MAX_BYTES: number;
export declare const TOOL_OUTPUT_MAX_LINES = 2000;
export declare const COMPACT_PREVIEW_CHARS = 160;
export declare const CONTROL_ACTION_MAX_LENGTH = 64;
export declare const CONTROL_INPUT_MAX_BYTES = 380;
export declare const CONTROL_WIRE_MAX_BYTES = 512;
export declare const INSPECTOR_BODY_PREVIEW_CHARS = 320;
export declare const SESSION_EVIDENCE_MAX_BYTES: number;
export declare const SESSION_EVIDENCE_MAX_TURNS = 100;
export declare const SESSION_EVIDENCE_TEXT_CHARS = 4000;
export declare const SESSION_EVIDENCE_MAX_TOOL_CALLS = 100;
/** Shared bound for checked reads of Run metadata, result records, and execution manifests; not a write quota. */
export declare const RUN_RECORD_READ_MAX_BYTES: number;
/** Bounded read of one declared `result_extract` file; larger answers belong in declared artifacts. */
export declare const RUN_RESULT_EXTRACT_MAX_BYTES: number;
export declare const TRACE_EVENT_MAX_BYTES: number;
export declare const TRACE_EVENT_MAX_READ = 200;
export declare const TRACE_JOURNAL_MAX_EVENTS = 2048;
export declare const TRACE_JOURNAL_TARGET_EVENTS = 1536;
export declare const TRACE_JOURNAL_MAX_BYTES: number;
export declare const TRACE_JOURNAL_TARGET_BYTES: number;
export declare const RUN_CONTROL_PENDING_LIMIT = 64;
export declare const RUN_CONTROL_TERMINAL_LIMIT = 128;
export declare const RUN_CONTROL_ERROR_MAX_BYTES: number;
export declare const RUN_CONTROL_JOURNAL_MAX_BYTES: number;
export declare const RUN_DELIVERY_BATCH_MAX_MEMBERS = 256;
export declare const RUN_DELIVERY_MODEL_MAX_MEMBERS = 64;
export declare const RUN_DELIVERY_MODEL_MAX_BYTES: number;
/** Declared artifact paths one completion row lists. */
export declare const RUN_COMPLETION_MEMBER_MAX_ARTIFACTS = 16;
export declare const RUN_COMPLETION_MODEL_MAX_BYTES: number;
export declare const RUN_DELIVERY_RECEIPT_LIMIT = 128;
export declare const RUN_DELIVERY_SESSION_MAX_ENTRIES = 256;
export declare const RUN_DELIVERY_SESSION_MAX_BYTES: number;
export declare const RUN_DELIVERY_STEER_MAX_ENVELOPES = 64;
export declare const RUN_DELIVERY_STEER_MAX_BYTES: number;
/** Distinct launch requests one Actor Run may pass to its coordinator, and the request text shown with each. */
export declare const RUN_LAUNCH_REQUEST_MAX = 8;
export declare const RUN_LAUNCH_REQUEST_BODY_MAX_BYTES: number;
export declare const RUN_DELIVERY_JOURNAL_MAX_BYTES: number;
