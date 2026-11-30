/**
 * Run-owned execution session evidence.
 * Zones: manifest selection, checked session observations, exact turn correlation
 * Owns the recorded session bindings; Trace and TUI projection stay in their adapters.
 */
import { type ExecutionTextReading } from "./execution-files.ts";
import * as SessionEvidence from "./session-evidence.ts";
export declare const EXECUTION_CHRONOLOGY: unique symbol;
export interface ExecutionChronologyEntry extends SessionEvidence.SessionChronologyEntry {
    commandId: string;
    sessionFile: string;
    sessionOrdinal: number;
}
export type ExecutionChronology = Readonly<{
    basis: "recorded_execution_metadata";
    entries: readonly Readonly<ExecutionChronologyEntry>[];
} & ({
    state: "available";
} | {
    state: "unavailable";
    reason: SessionEvidence.SessionChronologyReason | "source_unavailable" | "source_changed" | "namespace_unavailable";
})>;
export type RecordedAgentTurnReading = ReturnType<typeof SessionEvidence.projectRecordedAgentTurn> | Readonly<{
    state: "unavailable";
    reason: "privacy_unavailable" | Extract<ExecutionTextReading, {
        availability: "unavailable";
    }>["reason"];
}>;
type RecordedExecutionAgentReading = Readonly<{
    state: "absent" | "unavailable";
} | {
    state: "observed";
    recordedFiles: number;
    observedFiles: number;
    assistantTurns: number;
    turns: readonly Readonly<ExecutionChronologyEntry>[];
    [EXECUTION_CHRONOLOGY]?: ExecutionChronology;
    readTurn(turn: Readonly<ExecutionChronologyEntry>, policy: SessionEvidence.RecordedTurnProjectionPolicy): RecordedAgentTurnReading | undefined;
}>;
type RecordedSessionPrivacy = Readonly<{
    unchanged(): boolean;
    metadataUnredacted(selected: object): boolean;
}>;
/** Captures only recorded v3 assistant metadata; the final observation rechecks stamps without reopening session bodies. */
export declare function observeRecordedExecutionAgents(stateDir: string, expected: {
    run: string;
    run_instance_id: string;
}, isCurrent: () => boolean, observePrivacy: () => RecordedSessionPrivacy | undefined): () => RecordedExecutionAgentReading;
export {};
