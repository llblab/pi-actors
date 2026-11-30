/**
 * Owns: immediate session Run discovery, exact-slot selection, natural-outcome inventory and per-Run file locations.
 * Excludes: launch wiring, model delivery, work/native authority, and retained-generation storage.
 */
import { readdirSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { RUN_DELIVERY_MODEL_MAX_BYTES, RUN_RECORD_READ_MAX_BYTES } from "./limits.js";
import { observeNamedRunIdentity, readRunIdentity } from "./runs-identity.js";
import { isDirectRunName } from "./runs-naming.js";
import { classifyObservedNaturalStatus, observeBoundRunResult, RUN_OUTCOME_PROTOCOL } from "./runs-outcomes.js";
import { observeDirectRunSessionDirectories } from "./runs-ownership.js";
import { classifyRunInterruption, projectObservedRunStatus } from "./runs-status.js";
import { observeRunTraceJournal } from "./runs-trace.js";
import { observeStateJson } from "./state-readers.js";
/** Select one immediate ordinary slot, or a singleton for read-only summary. The fence checks physical frames only. */
export function observeNamedDirectRunSlot(root, ownerId, run, current, mode) {
    if (typeof run !== "string" || !isDirectRunName(run))
        return undefined;
    try {
        if (current() !== true)
            return undefined;
        const session = observeDirectRunSessionDirectories(root, ownerId);
        if (session.state !== "observed" || current() !== true || !session.unchanged())
            return undefined;
        const state_dir = join(session.paths.directory, run);
        const identity = observeNamedRunIdentity(state_dir, run, ownerId);
        if (identity.state !== "available" ||
            !(mode === "include_singleton" ? identity.direct_inspectable : identity.direct_attention))
            return undefined;
        let revoked = false;
        const unchanged = () => {
            if (!revoked)
                revoked = !session.unchanged() || !identity.unchanged();
            return !revoked;
        };
        if (current() !== true || !unchanged())
            return undefined;
        return Object.freeze({ run, state_dir, run_instance_id: identity.identity.run_instance_id,
            direct_attention: identity.direct_attention, unchanged });
    }
    catch {
        return undefined;
    }
}
/** Flat discovery: exact owner, immediate Run slots, no status probes or catalogue access. */
export function discoverDirectRunSessionDirs(root, ownerId) {
    const session = observeDirectRunSessionDirectories(root, ownerId);
    const unavailable = (path) => Object.freeze({ issues: Object.freeze([Object.freeze({ path, reason: "unreadable" })]), runs: Object.freeze([]), unchanged: () => false });
    if (session.state !== "observed")
        return unavailable(root);
    const parent = session.paths.directory;
    let entries;
    try {
        entries = readdirSync(parent, { withFileTypes: true });
    }
    catch {
        return unavailable(parent);
    }
    if (!session.unchanged())
        return unavailable(parent);
    const issues = [];
    const runs = [];
    for (const entry of entries) {
        if (!entry.isDirectory() || !isDirectRunName(entry.name))
            continue;
        if (!session.unchanged())
            return unavailable(parent);
        const path = join(parent, entry.name);
        try {
            try {
                lstatSync(join(path, "run.json"));
            }
            catch (error) {
                if (error?.code === "ENOENT")
                    continue;
                throw error;
            }
            const identity = observeNamedRunIdentity(path, entry.name, ownerId);
            if (identity.state === "unavailable" && identity.reason === "identity_mismatch")
                continue;
            if (identity.state !== "available")
                throw new Error("Run identity unavailable");
            const unchanged = () => session.unchanged() && identity.unchanged() && session.unchanged();
            if (!unchanged())
                throw new Error("Run directory changed");
            runs.push(Object.freeze({ run: entry.name, run_instance_id: identity.identity.run_instance_id, state_dir: path, unchanged,
                ...(identity.direct_attention ? { direct_attention: identity.direct_attention } : {}),
                ...(identity.direct_inspectable ? { direct_inspectable: true } : {}) }));
        }
        catch {
            issues.push(Object.freeze({ path, reason: "unreadable" }));
        }
    }
    if (!session.unchanged())
        return unavailable(parent);
    return Object.freeze({ issues: Object.freeze(issues), runs: Object.freeze(runs), unchanged: session.unchanged });
}
function directInventoryLifetime(isCurrent) {
    let revoked = false;
    return () => {
        if (!revoked) {
            try {
                revoked = isCurrent() !== true;
            }
            catch {
                revoked = true;
            }
        }
        return !revoked;
    };
}
/** Keep slot and outcome observations separate; neither can be rebuilt from the inventory DTO. */
function observeDirectInventoryRows(root, ownerId, current, display) {
    const discovery = discoverDirectRunSessionDirs(root, ownerId);
    const observed = [];
    let partial = discovery.issues.length > 0;
    for (const row of discovery.runs) {
        if (!current() || !discovery.unchanged())
            return undefined;
        if (row.direct_inspectable !== true)
            continue;
        try {
            if (!row.unchanged()) {
                partial = true;
                continue;
            }
            const { value, unchanged: metadataUnchanged } = observeStateJson(join(row.state_dir, "run.json"), RUN_RECORD_READ_MAX_BYTES, { requireSingleLink: true });
            const meta = value;
            const unchanged = () => row.unchanged() && metadataUnchanged();
            if (!unchanged() || meta?.ownerId !== ownerId || meta.run !== row.run || meta.run_instance_id !== row.run_instance_id ||
                meta.state_dir !== row.state_dir) {
                partial = true;
                continue;
            }
            if (!current())
                return undefined;
            if (!unchanged()) {
                partial = true;
                continue;
            }
            const source = display || meta.outcome_protocol === RUN_OUTCOME_PROTOCOL
                ? observeBoundRunResult(row.state_dir, row.run_instance_id, RUN_RECORD_READ_MAX_BYTES) : undefined;
            const result = source?.state === "observed" ? source.result : undefined;
            const natural = classifyObservedNaturalStatus(meta, result);
            let trace;
            let status = natural ?? "unproven";
            if (display && !natural) {
                if (!current())
                    return undefined;
                if (!unchanged()) {
                    partial = true;
                    continue;
                }
                status = projectObservedRunStatus(meta, result, () => {
                    if (!current() || !unchanged())
                        return undefined;
                    trace = observeRunTraceJournal(row.state_dir, unchanged);
                    return trace.state === "observed" ? classifyRunInterruption(trace.read.events.map(({ event }) => event)) : undefined;
                });
                if (trace?.state === "unavailable")
                    status = "unproven";
            }
            const item = Object.freeze({ run: row.run, run_instance_id: row.run_instance_id, state_dir: row.state_dir, ownerId, status });
            // Carry only the necessary checks, not every selected result or Trace body.
            const resultFence = source?.state === "absent" || (source?.state === "observed" && (display || natural)) ? source.unchanged : undefined;
            const traceFence = trace?.state !== "unavailable" ? trace?.unchanged : undefined;
            observed.push({ item, frame: unchanged, evidenceUnchanged: () => (!resultFence || resultFence()) && (!traceFence || traceFence()) });
        }
        catch {
            partial = true;
        }
    }
    return { discovery, observed, partial };
}
/** Current-slot inventory with only natural outcome labels; no process/Trace probes. */
export function readDirectRunInventory(root, ownerId, isCurrent, filter) {
    return readInventory(root, ownerId, isCurrent, false, filter);
}
/** Public display inventory: sample status inside the original per-row and SDK fences, before formatting. */
export function readDirectRunDisplayInventory(root, ownerId, isCurrent) {
    return readInventory(root, ownerId, isCurrent, true);
}
function readInventory(root, ownerId, isCurrent, display, filter) {
    const current = directInventoryLifetime(isCurrent);
    const unavailable = Object.freeze({ state: "unavailable", reason: "inventory_unavailable" });
    if (!current())
        return Object.freeze({ state: "unavailable", reason: "session_unavailable" });
    if (filter !== undefined && filter !== "done" && filter !== "failed") {
        return Object.freeze({ state: "unavailable", reason: "unsupported_status_filter" });
    }
    const selectedRows = observeDirectInventoryRows(root, ownerId, current, display);
    if (!selectedRows || !current() || !selectedRows.discovery.unchanged())
        return unavailable;
    const { discovery, observed } = selectedRows;
    let { partial } = selectedRows;
    const unchanged = (row) => row.frame() && row.evidenceUnchanged();
    const selected = observed.filter(row => {
        if (!unchanged(row)) {
            partial = true;
            return false;
        }
        return filter === undefined || row.item.status === filter;
    });
    const confirmed = selected.filter(unchanged);
    if (confirmed.length !== selected.length) {
        if (!display)
            return unavailable;
        partial = true;
    }
    const runs = Object.freeze(confirmed.map(row => row.item));
    return discovery.unchanged()
        ? Object.freeze({ state: "available", coverage: partial ? "partial" : "observed", runs })
        : unavailable;
}
const NAVIGATION_SLOTS = [
    ["result", "result.json", "json"], ["metadata", "run.json", "json"], ["execution", "steps.json", "json"],
    ["trace", "trace.jsonl", "jsonl"], ["control", "controls.jsonl", "jsonl"],
    ["stdout", "stdout.txt", "text"], ["stderr", "stderr.txt", "text"],
];
// Earlier frozen packets can still name the retired files; never probe those roles on fresh reads.
const RETAINED_CONTEXT_NAVIGATION_SLOTS = [["context_index", "context-index.json", "json"], ...NAVIGATION_SLOTS];
const RETAINED_EXPORT_NAVIGATION_SLOTS = [...RETAINED_CONTEXT_NAVIGATION_SLOTS.slice(0, 4),
    ["published_sessions", "evidence/sessions.json", "json"], ...RETAINED_CONTEXT_NAVIGATION_SLOTS.slice(4)];
function navigationFiles(directory) {
    return Object.freeze(NAVIGATION_SLOTS.map(([role, leaf, format_hint]) => {
        const path = join(directory, leaf);
        try {
            const observed = lstatSync(path);
            if (!observed.isFile() || !Number.isSafeInteger(observed.size) || observed.size < 0) {
                return Object.freeze({ role, format_hint, state: "unavailable", path: null, mutable: true });
            }
            return Object.freeze({ role, format_hint, state: "present", path, bytes_total: observed.size, mutable: true });
        }
        catch (error) {
            return Object.freeze({ role, format_hint, state: error.code === "ENOENT" ? "missing" : "unavailable",
                path: null, mutable: true });
        }
    }));
}
/** Pure data decoder for frozen location packets; schema validity never grants read/publication/work authority. */
export function decodeRunDirectoryNavigation(value) {
    const invalid = () => { throw new Error("Run file navigation data is invalid"); };
    const record = (value, fields) => {
        if (!value || typeof value !== "object" || Array.isArray(value))
            return invalid();
        const descriptors = Object.getOwnPropertyDescriptors(value), result = {};
        for (const key of Object.keys(descriptors)) {
            if (!fields.includes(key) || !Object.hasOwn(descriptors[key], "value"))
                return invalid();
            result[key] = descriptors[key].value;
        }
        return result;
    };
    const string = (value) => typeof value === "string" && value.length > 0 && value.length <= 4096 && Buffer.from(value).toString("utf8") === value;
    const base = record(value, ["state", "reason", "run", "run_instance_id", "directory", "content_scope", "file_inventory_scope", "files"]);
    if (base.state === "unavailable") {
        const reasons = ["session_unavailable", "session_mismatch", "session_changed", "identity_unavailable", "identity_mismatch", "observation_changed", "navigation_unavailable", "response_too_large"];
        if (Object.keys(base).length !== 2 || !reasons.includes(base.reason))
            return invalid();
        return Object.freeze({ state: "unavailable", reason: base.reason });
    }
    if (base.state !== "available" || Object.keys(base).length !== 7 || !string(base.run) || !string(base.run_instance_id) || !string(base.directory) ||
        base.directory !== resolve(base.directory) || base.content_scope !== "file_locations_only" ||
        base.file_inventory_scope !== "canonical_starting_locations" || !Array.isArray(base.files))
        return invalid();
    const count = base.files.length;
    const slots = [NAVIGATION_SLOTS, RETAINED_CONTEXT_NAVIGATION_SLOTS, RETAINED_EXPORT_NAVIGATION_SLOTS].find(layout => layout.length === count);
    if (!slots || Object.keys(base.files).length !== slots.length)
        return invalid();
    const directory = base.directory, sourceFiles = base.files;
    const files = slots.map(([role, leaf, format], index) => {
        const descriptor = Object.getOwnPropertyDescriptor(sourceFiles, String(index));
        if (!descriptor || !Object.hasOwn(descriptor, "value"))
            return invalid();
        const file = record(descriptor.value, ["role", "format_hint", "state", "path", "bytes_total", "mutable"]);
        if (file.role !== role || file.format_hint !== format || file.mutable !== true)
            return invalid();
        if (file.state === "present") {
            if (file.path !== join(directory, leaf) || typeof file.bytes_total !== "number" || !Number.isSafeInteger(file.bytes_total) || file.bytes_total < 0)
                return invalid();
            return Object.freeze({ role, format_hint: format, state: "present", path: file.path, bytes_total: file.bytes_total, mutable: true });
        }
        if ((file.state !== "missing" && file.state !== "unavailable") || file.path !== null || file.bytes_total !== undefined)
            return invalid();
        return Object.freeze({ role, format_hint: format, state: file.state, path: null, mutable: true });
    });
    const answer = Object.freeze({ state: "available", content_scope: "file_locations_only",
        file_inventory_scope: "canonical_starting_locations", run: base.run, run_instance_id: base.run_instance_id,
        directory, files: Object.freeze(files) });
    return Buffer.byteLength(JSON.stringify(answer), "utf8") <= RUN_DELIVERY_MODEL_MAX_BYTES ? answer : invalid();
}
/** One exact current-session Run's physical starting locations; no catalog/body reads or authority recovery. */
export function readRunDirectoryNavigation(stateDir, expected, sessionId) {
    const unavailable = (reason) => Object.freeze({ state: "unavailable", reason });
    if (typeof sessionId !== "string" || !sessionId)
        return unavailable("session_unavailable");
    const owner = expected && typeof expected === "object" ? Object.getOwnPropertyDescriptor(expected, "ownerId") : undefined;
    if (!owner || !Object.hasOwn(owner, "value") || owner.value !== sessionId)
        return unavailable("session_mismatch");
    const identity = readRunIdentity(stateDir, expected);
    if (identity.state !== "available")
        return unavailable(identity.reason);
    const files = navigationFiles(identity.local_path);
    const value = Object.freeze({ state: "available", content_scope: "file_locations_only",
        file_inventory_scope: "canonical_starting_locations", run: identity.identity.run,
        run_instance_id: identity.identity.run_instance_id, directory: identity.local_path, files });
    if (!identity.unchanged())
        return unavailable("observation_changed");
    return Buffer.byteLength(JSON.stringify(value), "utf8") <= RUN_DELIVERY_MODEL_MAX_BYTES ? value : unavailable("response_too_large");
}
