/**
 * Shared output, preview, and Control envelope limits.
 * Zones: output governance, Trace previews, Inspect defaults, Control portability
 */

export const DEFAULT_INSPECT_LINES = 40;
export const TOOL_OUTPUT_MAX_BYTES = 50 * 1024;
export const TOOL_OUTPUT_MAX_LINES = 2_000;
export const COMPACT_PREVIEW_CHARS = 160;
export const CONTROL_ACTION_MAX_LENGTH = 64;
export const CONTROL_INPUT_MAX_BYTES = 380;
export const CONTROL_WIRE_MAX_BYTES = 512;
export const INSPECTOR_BODY_PREVIEW_CHARS = 320;
export const SESSION_EVIDENCE_MAX_BYTES = 4 * 1024 * 1024;
export const SESSION_EVIDENCE_MAX_TURNS = 100;
export const SESSION_EVIDENCE_TEXT_CHARS = 4_000;
export const SESSION_EVIDENCE_MAX_TOOL_CALLS = 100;
/** Shared bound for checked reads of Run metadata, result records, and execution manifests; not a write quota. */
export const RUN_RECORD_READ_MAX_BYTES = 1024 * 1024;
/** Bounded read of one declared `result_extract` file; larger answers belong in declared artifacts. */
export const RUN_RESULT_EXTRACT_MAX_BYTES = 1024 * 1024;
export const TRACE_EVENT_MAX_BYTES = 64 * 1024;
export const TRACE_EVENT_MAX_READ = 200;
export const TRACE_JOURNAL_MAX_EVENTS = 2_048;
export const TRACE_JOURNAL_TARGET_EVENTS = 1_536;
export const TRACE_JOURNAL_MAX_BYTES = 4 * 1024 * 1024;
export const TRACE_JOURNAL_TARGET_BYTES = 3 * 1024 * 1024;
export const RUN_CONTROL_PENDING_LIMIT = 64;
export const RUN_CONTROL_TERMINAL_LIMIT = 128;
export const RUN_CONTROL_ERROR_MAX_BYTES = 4 * 1024;
export const RUN_CONTROL_JOURNAL_MAX_BYTES = 1024 * 1024;
export const RUN_DELIVERY_BATCH_MAX_MEMBERS = 256;
export const RUN_DELIVERY_MODEL_MAX_MEMBERS = 64;
export const RUN_DELIVERY_MODEL_MAX_BYTES = 16 * 1024;
/** Declared artifact paths one completion row lists. */
export const RUN_COMPLETION_MEMBER_MAX_ARTIFACTS = 16;
export const RUN_COMPLETION_MODEL_MAX_BYTES = 48 * 1024;
export const RUN_DELIVERY_RECEIPT_LIMIT = 128;
export const RUN_DELIVERY_SESSION_MAX_ENTRIES = 256;
export const RUN_DELIVERY_SESSION_MAX_BYTES = 1024 * 1024;
export const RUN_DELIVERY_STEER_MAX_ENVELOPES = 64;
export const RUN_DELIVERY_STEER_MAX_BYTES = 16 * 1024;
/** Distinct launch requests one Actor Run may pass to its coordinator, and the request text shown with each. */
export const RUN_LAUNCH_REQUEST_MAX = 8;
export const RUN_LAUNCH_REQUEST_BODY_MAX_BYTES = 8 * 1024;
export const RUN_DELIVERY_JOURNAL_MAX_BYTES = 1024 * 1024;
