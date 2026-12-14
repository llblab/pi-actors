/**
 * Pi session evidence.
 * Zones: recorded assistant anchors, selected turn projection, active-branch acceptance evidence
 * Owns session selection and shared evidence redaction; file admission belongs to the caller.
 */
export declare const SESSION_EVIDENCE_CHRONOLOGY: unique symbol;
export interface SessionChronologyEntry {
    ordinal: number;
    timestamp: string;
    identity: Readonly<{
        basis: "entry";
        entryId: string;
        sessionId: string;
        role: "assistant";
    }>;
}
export type SessionChronologyReason = "identity_unavailable" | "timestamp_unavailable" | "metadata_too_large";
export type SessionChronology = Readonly<{
    basis: "recorded_branch_metadata";
    entries: readonly Readonly<SessionChronologyEntry>[];
} & ({
    state: "available";
} | {
    state: "unavailable";
    reason: SessionChronologyReason;
})>;
export type ActiveSessionEntryMatch = "present" | "conflict" | undefined;
export interface ActiveSessionEntryEvidence {
    examinedEntries: number;
    reason?: string;
    status: "present" | "absent" | "conflict" | "unknown";
}
export interface ActiveSessionEntryEvidenceInput {
    entries: readonly unknown[];
    match(entry: Record<string, unknown>): ActiveSessionEntryMatch;
}
/**
 * Inspect the host-materialized active branch from leaf to root. Only entry
 * identity and caller-selected fields are read; bodies are never parsed,
 * serialized or copied, and long sessions are not truncated to a fixed window.
 */
export declare function inspectActiveSessionEntries(input: ActiveSessionEntryEvidenceInput): ActiveSessionEntryEvidence;
/** Retract a UTF-16 cut only when it would bisect a pair; do not repair source text. */
export declare function scalarAlignedPrefixLength(text: string, end: number): number;
export declare function redactSessionEvidenceValue(value: unknown, maxTextChars?: number, seen?: WeakSet<object>): unknown;
type RecordedAgentMetadata = Readonly<{
    assistantTurns: number;
    turns: readonly Readonly<SessionChronologyEntry>[];
    [SESSION_EVIDENCE_CHRONOLOGY]?: SessionChronology;
}>;
/** Select assistant-turn anchors only; no content, provider payload or pending user branch is projected. */
export declare function projectRecordedAgentMetadata(source: string, metadataUnredacted: (selected: object) => boolean): RecordedAgentMetadata | undefined;
export interface RecordedTurnProjectionPolicy {
    metadataUnredacted(selected: object): boolean;
    redactText(text: string): string;
    redactData(value: unknown): unknown;
}
type TurnDetailPath = readonly (string | number)[];
type TurnDetailCoverage = Readonly<{
    field: TurnDetailPath;
} & ({
    state: "clipped";
    omitted_chars: number;
} | {
    state: "omitted" | "unavailable";
})>;
/** Explicit detail for one previously admitted assistant anchor. Never projects sibling turns or native provider payloads. */
export declare function projectRecordedAgentTurn(source: string, anchor: Readonly<SessionChronologyEntry>, policy: RecordedTurnProjectionPolicy): Readonly<{
    state: "unavailable";
    reason: "detail_too_large" | "turn_unavailable";
}> | Readonly<{
    state: "available";
    detail: Readonly<{
        content_scope: "selected_recorded_turn";
        privacy_basis: "observed_run_metadata";
        assistantText?: string | undefined;
        userText?: string | undefined;
        thinking?: string | undefined;
        error?: string | undefined;
        toolCalls: readonly Readonly<{
            name: string;
            id: string;
            arguments?: unknown;
            resultError?: boolean;
            result?: string | readonly Readonly<{
                type: "text";
                text: string;
            }>[];
            omitted_result_blocks?: number;
            result_state?: "ambiguous";
        }>[];
        unmatchedToolResults: number;
        omitted_tool_calls?: number | undefined;
        coverage?: readonly TurnDetailCoverage[] | undefined;
    }>;
}>;
export {};
