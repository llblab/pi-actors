/**
 * Run-owned execution session evidence.
 * Zones: manifest selection, checked session observations, exact turn correlation
 * Owns the recorded session bindings; Trace and TUI projection stay in their adapters.
 */
import * as path from "node:path";
import { observeExecutionFileReference, readRecordedExecutionSessionText } from "./execution-files.js";
import * as SessionEvidence from "./session-evidence.js";
import * as Limits from "./limits.js";
import { observeOptionalStateJson } from "./state-readers.js";
export const EXECUTION_CHRONOLOGY = Symbol("execution-session-chronology");
function unavailableExecutionChronology(reason) {
    return Object.freeze({ state: "unavailable", basis: "recorded_execution_metadata", reason, entries: Object.freeze([]) });
}
function collectExecutionChronology() {
    const basis = "recorded_execution_metadata";
    let reason;
    const metadata = [];
    let metadataBytes = Buffer.byteLength(JSON.stringify({ state: "available", basis, entries: [] }));
    const refuse = (next) => { reason ??= next; metadata.length = 0; };
    const collect = (commandId, sessionFile, frame) => {
        if (reason)
            return;
        if (!frame || frame.state !== "available") {
            refuse(frame?.state === "unavailable" ? frame.reason : "source_unavailable");
            return;
        }
        if (SessionEvidence.redactSessionEvidenceValue(commandId) !== commandId || SessionEvidence.redactSessionEvidenceValue(sessionFile) !== sessionFile) {
            refuse("namespace_unavailable");
            return;
        }
        for (const item of frame.entries) {
            const entry = Object.freeze({ ...item, commandId, sessionFile, sessionOrdinal: item.ordinal, ordinal: metadata.length + 1 });
            metadataBytes += Buffer.byteLength(JSON.stringify(entry)) + Number(metadata.length > 0);
            if (metadataBytes > Limits.SESSION_EVIDENCE_MAX_BYTES) {
                refuse("metadata_too_large");
                return;
            }
            metadata.push(entry);
        }
    };
    return { collect, refuse, finish() {
            return reason ? unavailableExecutionChronology(reason)
                : Object.freeze({ state: "available", basis, entries: Object.freeze(metadata) });
        } };
}
const RECORDED_AGENT_MAX_FILES = 64;
function recordedSessionSelections(value, expected) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return undefined;
    const record = value;
    if (record.version !== 1 || record.run !== expected.run || record.run_instance_id !== expected.run_instance_id || !Array.isArray(record.commands))
        return undefined;
    const ids = new Set(), files = new Set();
    const selected = [];
    for (const command of record.commands) {
        if (!command || typeof command !== "object" || Array.isArray(command))
            return undefined;
        const id = command.id;
        if (typeof id !== "string" || !/^command-[0-9]{3,}$/u.test(id) || !Number.isSafeInteger(Number(id.slice(8))) ||
            Number(id.slice(8)) === 0 || id.trimEnd() !== id || ids.has(id))
            return undefined;
        ids.add(id);
        if (command.session_files === undefined)
            continue;
        if (!Array.isArray(command.session_files))
            return undefined;
        for (const file of command.session_files) {
            if (typeof file !== "string" || !file.isWellFormed() || !file.startsWith(`sessions/${id}/`) || files.has(file))
                return undefined;
            files.add(file);
            selected.push({ commandId: id, sessionFile: file });
        }
    }
    return selected;
}
/** Captures only recorded v3 assistant metadata; the final observation rechecks stamps without reopening session bodies. */
export function observeRecordedExecutionAgents(stateDir, expected, isCurrent, observePrivacy) {
    const unavailable = () => ({ state: "unavailable" });
    try {
        if (isCurrent() !== true)
            return unavailable;
        const manifest = observeOptionalStateJson(path.join(stateDir, "steps.json"), Limits.RUN_RECORD_READ_MAX_BYTES);
        if (manifest.state === "absent")
            return () => manifest.unchanged() ? { state: "absent" } : unavailable();
        const selections = recordedSessionSelections(manifest.value, expected);
        if (!selections)
            return unavailable;
        if (isCurrent() !== true || !manifest.unchanged())
            return unavailable;
        const privacy = selections.length ? observePrivacy() : undefined;
        if (selections.length && !privacy)
            return unavailable;
        const sourcesUnchanged = () => manifest.unchanged() && (!privacy || privacy.unchanged());
        const current = () => isCurrent() === true && sourcesUnchanged();
        const retained = [];
        const chronology = collectExecutionChronology();
        let bytesLeft = Limits.SESSION_EVIDENCE_MAX_BYTES;
        for (const selection of selections.slice(-RECORDED_AGENT_MAX_FILES)) {
            if (!current())
                return unavailable;
            if (!privacy?.metadataUnredacted(selection))
                continue;
            const request = { kind: "session", path: selection.sessionFile };
            const reference = observeExecutionFileReference(stateDir, request);
            if (reference.availability !== "available" || reference.bytes_total > bytesLeft)
                continue;
            bytesLeft -= reference.bytes_total; // Charge attempted reads, even when their source or parse later fails.
            const reading = readRecordedExecutionSessionText(stateDir, selection.sessionFile, reference.bytes_total, () => current() && reference.unchanged());
            if (reading.availability !== "available")
                continue;
            const data = SessionEvidence.projectRecordedAgentMetadata(reading.text, privacy.metadataUnredacted);
            if (!data)
                continue;
            const frame = data[SessionEvidence.SESSION_EVIDENCE_CHRONOLOGY];
            if (frame?.state === "available" && frame.entries.length !== data.assistantTurns)
                chronology.refuse("source_unavailable");
            else
                chronology.collect(selection.commandId, selection.sessionFile, frame);
            const sourceUnchanged = reading.reference.unchanged;
            let changed = false;
            retained.push({ ...selection, bytes: reference.bytes_total, assistantTurns: data.assistantTurns, turns: data.turns, unchanged: () => {
                    changed ||= !reference.unchanged() || !sourceUnchanged();
                    return !changed;
                } });
        }
        if (!current())
            return unavailable;
        if (retained.length !== selections.length)
            chronology.refuse("source_unavailable");
        const complete = chronology.finish();
        return () => {
            if (!sourcesUnchanged())
                return unavailable();
            let assistantTurns = 0, observedFiles = 0;
            const turns = [];
            const selected = new Map();
            for (const session of retained) {
                if (!session.unchanged())
                    continue;
                observedFiles++;
                for (const anchor of session.turns) {
                    const turn = Object.freeze({ ...anchor, commandId: session.commandId, sessionFile: session.sessionFile,
                        sessionOrdinal: anchor.ordinal, ordinal: assistantTurns + anchor.ordinal });
                    turns.push(turn);
                    selected.set(turn, { session, anchor });
                }
                assistantTurns += session.assistantTurns;
            }
            if (!sourcesUnchanged())
                return unavailable();
            const result = { state: "observed", recordedFiles: selections.length, observedFiles, assistantTurns, turns: Object.freeze(turns),
                readTurn(turn, policy) {
                    const binding = selected.get(turn);
                    if (!binding)
                        return undefined;
                    const { session, anchor } = binding;
                    const available = () => current() && session.unchanged();
                    const changed = () => Object.freeze({ state: "unavailable", reason: "reference_changed" });
                    if (!available())
                        return changed();
                    const reading = readRecordedExecutionSessionText(stateDir, session.sessionFile, session.bytes, available);
                    if (reading.availability === "unavailable")
                        return available()
                            ? Object.freeze({ state: "unavailable", reason: reading.reason }) : changed();
                    let projected;
                    try {
                        projected = SessionEvidence.projectRecordedAgentTurn(reading.text, anchor, policy);
                    }
                    catch {
                        projected = Object.freeze({ state: "unavailable", reason: "privacy_unavailable" });
                    }
                    return available() && reading.reference.unchanged() ? projected : changed();
                },
            };
            Object.defineProperty(result, "readTurn", { enumerable: false });
            Object.defineProperty(result, EXECUTION_CHRONOLOGY, { value: complete.state === "available" && observedFiles !== retained.length
                    ? unavailableExecutionChronology("source_changed") : complete });
            return Object.freeze(result);
        };
    }
    catch {
        return unavailable;
    }
}
