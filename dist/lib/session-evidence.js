/**
 * Pi session evidence.
 * Zones: recorded assistant anchors, selected turn projection, active-branch acceptance evidence
 * Owns session selection and shared evidence redaction; file admission belongs to the caller.
 */
import * as Limits from "./limits.js";
export const SESSION_EVIDENCE_CHRONOLOGY = Symbol("session-evidence-chronology");
const SENSITIVE_KEY = /(?:^|[_-])(?:api[-_]?key|authorization|cookie|credential|password|private[-_]?key|secret|secret[-_]?access[-_]?key|token)$|^(?:access|refresh|auth|api)Token$|^(?:clientSecret|privateKey|secretAccessKey)$/i;
/**
 * Inspect the host-materialized active branch from leaf to root. Only entry
 * identity and caller-selected fields are read; bodies are never parsed,
 * serialized or copied, and long sessions are not truncated to a fixed window.
 */
export function inspectActiveSessionEntries(input) {
    const entries = input.entries;
    if (!Array.isArray(entries)) {
        return { examinedEntries: 0, reason: "active session branch is unavailable", status: "unknown" };
    }
    const visited = new Set();
    let examinedEntries = 0;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
        const current = entries[index];
        if (!current || typeof current !== "object" || Array.isArray(current)) {
            return { examinedEntries, reason: "active session entry is malformed", status: "unknown" };
        }
        const entry = current;
        if (typeof entry.id !== "string" || !entry.id) {
            return { examinedEntries, reason: "active session entry id is malformed", status: "unknown" };
        }
        if (visited.has(entry.id)) {
            return { examinedEntries, reason: "active session entry cycle detected", status: "unknown" };
        }
        visited.add(entry.id);
        if (index > 0) {
            const previous = entries[index - 1];
            if (!previous || typeof previous !== "object" || Array.isArray(previous) ||
                typeof previous.id !== "string" ||
                entry.parentId !== previous.id) {
                return {
                    examinedEntries,
                    reason: typeof entry.parentId === "string" && entry.parentId
                        ? "active session parent chain is inconsistent" : "active session parent is malformed",
                    status: "unknown",
                };
            }
        }
        else if (entry.parentId !== null) {
            return {
                examinedEntries,
                reason: typeof entry.parentId === "string" && entry.parentId
                    ? "active session parent is unavailable" : "active session parent is malformed",
                status: "unknown",
            };
        }
        examinedEntries += 1;
        const matched = input.match(entry);
        if (matched)
            return { examinedEntries, status: matched };
    }
    return { examinedEntries, status: "absent" };
}
const SENSITIVE_TEXT = /(bearer\s+)[A-Za-z0-9._~+/=-]+|["']?\b(api[-_]?key|authorization|clientSecret|cookie|password|private[-_]?key|privateKey|secret|secretAccessKey|token)["']?(\s*[:=]\s*)["']?([^\s,;"'}]+)/gi;
function asRecord(value) {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value
        : {};
}
/** Retract a UTF-16 cut only when it would bisect a pair; do not repair source text. */
export function scalarAlignedPrefixLength(text, end) {
    const last = text.charCodeAt(end - 1), next = text.charCodeAt(end);
    return last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? end - 1 : end;
}
function clipEvidenceText(text, maxChars) {
    return text.length > maxChars
        ? `${text.slice(0, scalarAlignedPrefixLength(text, Math.max(0, maxChars - 1)))}…`
        : text;
}
function boundedText(value, maxChars) {
    if (typeof value !== "string")
        return undefined;
    if (/^\s*[\[{]/.test(value)) {
        try {
            return clipEvidenceText(JSON.stringify(redactSessionEvidenceValue(JSON.parse(value), maxChars)), maxChars);
        }
        catch {
            // Fall through to bounded text redaction.
        }
    }
    const redacted = value.replaceAll(SENSITIVE_TEXT, (_match, bearer, key, separator) => bearer ? `${bearer}[REDACTED]` : `${key}${separator}[REDACTED]`);
    return clipEvidenceText(redacted, maxChars);
}
export function redactSessionEvidenceValue(value, maxTextChars = Limits.SESSION_EVIDENCE_TEXT_CHARS, seen = new WeakSet()) {
    if (typeof value === "string")
        return boundedText(value, maxTextChars);
    if (!value || typeof value !== "object")
        return value;
    if (seen.has(value))
        return "[CIRCULAR]";
    seen.add(value);
    if (Array.isArray(value)) {
        return value.map((item) => redactSessionEvidenceValue(item, maxTextChars, seen));
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key,
        // A null under a sensitive key is an explicit unset, not a secret value; preserve it.
        SENSITIVE_KEY.test(key)
            ? item === null
                ? null
                : "[REDACTED]"
            : redactSessionEvidenceValue(item, maxTextChars, seen),
    ]));
}
function contentBlocks(message) {
    return Array.isArray(message.content)
        ? message.content.map(asRecord)
        : typeof message.content === "string"
            ? [{ type: "text", text: message.content }]
            : [];
}
function recordedContentText(message, type) {
    return contentBlocks(message).filter((block) => block.type === type && typeof block[type] === "string")
        .map((block) => String(block[type])).join("\n");
}
/** Select the physical last leaf's strict v3 ancestry, not the current active SessionManager branch. */
function parseRecordedSessionBranch(source) {
    let rows;
    try {
        const parsed = source.split("\n").filter(line => line.trim()).map(line => JSON.parse(line));
        if (!parsed.length || parsed.some(value => !value || typeof value !== "object" || Array.isArray(value)))
            return undefined;
        rows = parsed;
    }
    catch {
        return undefined;
    }
    const header = rows[0];
    if (header.type !== "session" || header.version !== 3 || typeof header.id !== "string" || !header.id)
        return undefined;
    const byId = new Map();
    let leaf;
    for (const row of rows.slice(1)) {
        if (row.type === "session" || typeof row.type !== "string" || !row.type || typeof row.id !== "string" || !row.id || byId.has(row.id) ||
            !(row.parentId === null || typeof row.parentId === "string"))
            return undefined;
        byId.set(row.id, row);
        leaf = row;
    }
    const branch = [], visited = new Set();
    while (leaf) {
        if (visited.has(leaf))
            return undefined;
        visited.add(leaf);
        branch.push(leaf);
        if (leaf.parentId === null)
            break;
        leaf = byId.get(leaf.parentId);
        if (!leaf)
            return undefined;
    }
    return { sessionId: header.id, branch: branch.reverse() };
}
function canonicalTurnTimestamp(timestamp) {
    return typeof timestamp === "string" && timestamp.length === 24 && Number.isFinite(Date.parse(timestamp)) &&
        new Date(timestamp).toISOString() === timestamp;
}
const SESSION_CHRONOLOGY_BASIS = "recorded_branch_metadata";
function unavailableSessionChronology(reason) {
    return Object.freeze({ state: "unavailable", basis: SESSION_CHRONOLOGY_BASIS, reason, entries: Object.freeze([]) });
}
function collectSessionChronology() {
    const entries = [];
    let bytes = Buffer.byteLength(JSON.stringify({ state: "available", basis: SESSION_CHRONOLOGY_BASIS, entries: [] }));
    let refusal;
    const refuse = (reason) => { refusal ??= reason; entries.length = 0; };
    return {
        refuse,
        add(entry) {
            if (refusal)
                return false;
            bytes += Buffer.byteLength(JSON.stringify(entry)) + Number(entries.length > 0);
            if (bytes > Limits.SESSION_EVIDENCE_MAX_BYTES) {
                refuse("metadata_too_large");
                return false;
            }
            entries.push(entry);
            return true;
        },
        finish() {
            return refusal ? unavailableSessionChronology(refusal)
                : Object.freeze({ state: "available", basis: SESSION_CHRONOLOGY_BASIS, entries: Object.freeze(entries) });
        },
    };
}
/** Select assistant-turn anchors only; no content, provider payload or pending user branch is projected. */
export function projectRecordedAgentMetadata(source, metadataUnredacted) {
    const recorded = parseRecordedSessionBranch(source);
    if (!recorded)
        return undefined;
    const { sessionId, branch } = recorded;
    if (sessionId.length > Limits.COMPACT_PREVIEW_CHARS || !sessionId.isWellFormed())
        return undefined;
    const turns = [];
    const chronology = collectSessionChronology();
    let assistantTurns = 0;
    for (const entry of branch) {
        if (entry.type !== "message" || asRecord(entry.message).role !== "assistant")
            continue;
        assistantTurns++;
        const entryId = entry.id, timestamp = entry.timestamp;
        if (entryId.length > Limits.COMPACT_PREVIEW_CHARS || !entryId.isWellFormed()) {
            chronology.refuse("identity_unavailable");
            continue;
        }
        if (!canonicalTurnTimestamp(timestamp)) {
            chronology.refuse("timestamp_unavailable");
            continue;
        }
        if (!metadataUnredacted({ sessionId, entryId, timestamp })) {
            chronology.refuse("identity_unavailable");
            continue;
        }
        const turn = Object.freeze({ ordinal: assistantTurns, timestamp, identity: Object.freeze({ basis: "entry", sessionId, entryId, role: "assistant" }) });
        chronology.add(turn);
        turns.push(turn);
        if (turns.length > Limits.SESSION_EVIDENCE_MAX_TURNS)
            turns.shift();
    }
    const projection = { assistantTurns, turns: Object.freeze(turns.filter(turn => turn.ordinal > assistantTurns - Limits.SESSION_EVIDENCE_MAX_TURNS)) };
    Object.defineProperty(projection, SESSION_EVIDENCE_CHRONOLOGY, { value: chronology.finish() });
    return Object.freeze(projection);
}
const RECORDED_TURN_RESULT_BLOCK_LIMIT = 100;
function freezeWellFormedData(value) {
    if (typeof value === "string")
        return value.isWellFormed();
    if (typeof value === "number")
        return Number.isFinite(value);
    if (value === null || typeof value === "boolean")
        return true;
    if (!value || typeof value !== "object")
        return false;
    if (!Object.entries(value).every(([key, child]) => key.isWellFormed() && freezeWellFormedData(child)))
        return false;
    Object.freeze(value);
    return true;
}
/** Explicit detail for one previously admitted assistant anchor. Never projects sibling turns or native provider payloads. */
export function projectRecordedAgentTurn(source, anchor, policy) {
    const unavailable = (reason) => Object.freeze({ state: "unavailable", reason });
    const recorded = parseRecordedSessionBranch(source), identity = anchor.identity;
    if (!recorded || identity.basis !== "entry" || identity.role !== "assistant" || identity.sessionId !== recorded.sessionId)
        return unavailable("turn_unavailable");
    const { branch } = recorded;
    let user, assistant;
    let ordinal = 0, at = -1;
    for (const [index, entry] of branch.entries()) {
        if (entry.type !== "message")
            continue;
        const message = asRecord(entry.message);
        if (message.role === "user")
            user = message;
        else if (message.role === "assistant") {
            ordinal++;
            if (ordinal === anchor.ordinal) {
                if (entry.id !== identity.entryId || entry.timestamp !== anchor.timestamp)
                    return unavailable("turn_unavailable");
                assistant = message;
                at = index;
                break;
            }
            user = undefined;
        }
    }
    if (!assistant)
        return unavailable("turn_unavailable");
    const coverage = [];
    const redactText = (raw, field) => {
        const text = policy.redactText(raw);
        if (!text.isWellFormed()) {
            coverage.push(Object.freeze({ field: Object.freeze(field), state: "unavailable" }));
            return undefined;
        }
        if (text.length <= Limits.SESSION_EVIDENCE_TEXT_CHARS)
            return text;
        let end = scalarAlignedPrefixLength(text, Limits.SESSION_EVIDENCE_TEXT_CHARS);
        if (text[end - 1] === "\r" && text[end] === "\n")
            end--;
        let omitted = 0;
        for (let index = end; index < text.length; index++, omitted++)
            if (text.codePointAt(index) > 0xffff)
                index++;
        coverage.push(Object.freeze({ field: Object.freeze(field), state: "clipped", omitted_chars: omitted }));
        return text.slice(0, end);
    };
    const body = (message, kind, field) => {
        const raw = message && recordedContentText(message, kind);
        return raw ? redactText(raw, [field]) : undefined;
    };
    const assistantText = body(assistant, "text", "assistantText"), userText = body(user, "text", "userText"), thinking = body(assistant, "thinking", "thinking");
    const error = typeof assistant.errorMessage === "string" ? redactText(assistant.errorMessage, ["error"]) : undefined;
    const calls = contentBlocks(assistant).filter(block => block.type === "toolCall");
    const counts = new Map();
    for (const call of calls)
        counts.set(call.id, (counts.get(call.id) ?? 0) + 1);
    const selected = calls.slice(0, Limits.SESSION_EVIDENCE_MAX_TOOL_CALLS).flatMap(call => typeof call.id === "string" && !!call.id && typeof call.name === "string" && !!call.name && counts.get(call.id) === 1 &&
        [call.id, call.name].every(value => value.length <= Limits.COMPACT_PREVIEW_CHARS && value.isWellFormed()) &&
        policy.metadataUnredacted({ id: call.id, name: call.name }) ? [{ id: call.id, name: call.name, args: call.arguments }] : []);
    const ids = new Set(selected.map(call => call.id));
    const results = new Map();
    let unmatched = 0;
    for (let index = at + 1; index < branch.length; index++) {
        const entry = branch[index];
        if (entry.type !== "message")
            continue;
        const message = asRecord(entry.message);
        if (message.role === "user" || message.role === "assistant")
            break;
        if (message.role !== "toolResult")
            continue;
        const id = message.toolCallId;
        if (typeof id !== "string" || !ids.has(id)) {
            unmatched++;
            continue;
        }
        results.set(id, results.has(id) ? null : message);
    }
    const toolCalls = selected.map(({ id, name, args }, index) => {
        const projected = {};
        if (args !== undefined) {
            const value = policy.redactData(args);
            const field = Object.freeze(["toolCalls", index, "arguments"]);
            if (!freezeWellFormedData(value))
                coverage.push(Object.freeze({ field, state: "unavailable" }));
            else if (Buffer.byteLength(JSON.stringify(value)) > Limits.SESSION_EVIDENCE_TEXT_CHARS * 4)
                coverage.push(Object.freeze({ field, state: "omitted" }));
            else
                projected.arguments = value;
        }
        const response = results.get(id), field = ["toolCalls", index, "result"];
        if (response === null)
            projected.result_state = "ambiguous";
        else if (response) {
            projected.resultError = response.isError === true;
            if (typeof response.content === "string") {
                const text = redactText(response.content, field);
                if (text !== undefined)
                    projected.result = text;
            }
            else if (Array.isArray(response.content)) {
                const blocks = [];
                for (const raw of response.content.slice(0, RECORDED_TURN_RESULT_BLOCK_LIMIT)) {
                    const block = asRecord(raw);
                    if (block.type !== "text" || typeof block.text !== "string")
                        continue;
                    const text = redactText(block.text, [...field, blocks.length, "text"]);
                    if (text !== undefined)
                        blocks.push(Object.freeze({ type: "text", text }));
                }
                if (blocks.length)
                    projected.result = Object.freeze(blocks);
                if (response.content.length > blocks.length)
                    projected.omitted_result_blocks = response.content.length - blocks.length;
            }
        }
        return Object.freeze({ id, name, ...projected });
    });
    const detail = Object.freeze({ content_scope: "selected_recorded_turn", privacy_basis: "observed_run_metadata",
        ...(assistantText !== undefined ? { assistantText } : {}), ...(userText !== undefined ? { userText } : {}),
        ...(thinking !== undefined ? { thinking } : {}), ...(error !== undefined ? { error } : {}),
        toolCalls: Object.freeze(toolCalls), unmatchedToolResults: unmatched,
        ...(calls.length > toolCalls.length ? { omitted_tool_calls: calls.length - toolCalls.length } : {}),
        ...(coverage.length ? { coverage: Object.freeze(coverage) } : {}) });
    return Buffer.byteLength(JSON.stringify(detail)) <= Limits.SESSION_EVIDENCE_MAX_BYTES
        ? Object.freeze({ state: "available", detail }) : unavailable("detail_too_large");
}
