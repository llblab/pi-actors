/**
 * Execution-file layout and metadata observation beneath a caller-admitted Run state root.
 * Owns: capture/session/canonical-runner stream layout, metadata and bounded strict text inputs through a checked descriptor.
 * Excludes: Run/generation admission, unrestricted body exposure, discovery, privacy projection, historical-content or native authority.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, win32 } from "node:path";
import { SESSION_EVIDENCE_MAX_BYTES } from "./limits.js";
export const RUN_STREAM_SOURCE_MAX_BYTES = 4 * 1024 * 1024;
export const EXECUTION_RUNNER_STREAMS = Object.freeze(["stdout", "stderr"]);
function unavailable(reason) { return Object.freeze({ availability: "unavailable", reason }); }
function sameObject(left, right) { return left.dev === right.dev && left.ino === right.ino; }
function sameFile(left, right) {
    return right.isFile() && sameObject(left, right) && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}
function sameStrictFile(left, right) {
    return sameFile(left, right) && right.nlink === 1n && left.birthtimeNs === right.birthtimeNs;
}
/** Measures one already-selected absolute path without returning its bytes; caller owns selection and scope. */
export function observeExecutionFileMeasurement(path, isCurrent, options) {
    const unavailable = { state: "unavailable" };
    if (!isAbsolute(path))
        return unavailable;
    try {
        if (!isCurrent())
            return unavailable;
        const parent = dirname(path);
        const directory = lstatSync(parent, { bigint: true });
        if (!directory.isDirectory() || directory.ino === 0n)
            return unavailable;
        const parentUnchanged = () => {
            const current = lstatSync(parent, { bigint: true });
            return current.isDirectory() && sameObject(directory, current) && directory.birthtimeNs === current.birthtimeNs;
        };
        let before;
        try {
            before = lstatSync(path, { bigint: true });
        }
        catch (error) {
            if (error?.code !== "ENOENT" || !parentUnchanged() || !isCurrent())
                return unavailable;
            return Object.freeze({ state: "absent", unchanged() {
                    try {
                        lstatSync(path);
                        return false;
                    }
                    catch (error) {
                        try {
                            return error?.code === "ENOENT" && parentUnchanged() && isCurrent();
                        }
                        catch {
                            return false;
                        }
                    }
                } });
        }
        if (!before.isFile() || before.ino === 0n || before.nlink !== 1n || before.size < 0n ||
            before.size > BigInt(Number.MAX_SAFE_INTEGER) || !parentUnchanged())
            return unavailable;
        const unchanged = () => {
            try {
                return sameStrictFile(before, lstatSync(path, { bigint: true })) && parentUnchanged() && isCurrent();
            }
            catch {
                return false;
            }
        };
        const bytes = Number(before.size);
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        let lines;
        try {
            if (!sameStrictFile(before, fstatSync(fd, { bigint: true })) || !unchanged())
                return unavailable;
            if (options?.countLines !== false && bytes <= RUN_STREAM_SOURCE_MAX_BYTES) {
                const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, bytes));
                let offset = 0, last = 10;
                lines = 0;
                while (offset < bytes) {
                    const count = readSync(fd, chunk, 0, Math.min(chunk.length, bytes - offset), offset);
                    if (count === 0)
                        return unavailable;
                    for (let at = 0; at < count; at++)
                        if (chunk[at] === 10)
                            lines++;
                    last = chunk[count - 1];
                    offset += count;
                }
                if (last !== 10)
                    lines++;
            }
            if (!sameStrictFile(before, fstatSync(fd, { bigint: true })))
                return unavailable;
        }
        finally {
            closeSync(fd);
        }
        return unchanged() ? Object.freeze({ state: "observed", file: Object.freeze({ path, bytes, ...(lines === undefined ? {} : { lines }) }),
            unchanged }) : unavailable;
    }
    catch {
        return unavailable;
    }
}
function referencePath(request) {
    if (!request || typeof request !== "object" || Array.isArray(request))
        return undefined;
    const kind = Object.getOwnPropertyDescriptor(request, "kind")?.value;
    const path = Object.getOwnPropertyDescriptor(request, "path")?.value;
    if ((kind !== "session" && kind !== "capture" && kind !== "runner_stream") || typeof path !== "string" || !path || isAbsolute(path) || win32.isAbsolute(path) ||
        /[\\\u0000-\u001f\u007f]/u.test(path) || (process.platform === "win32" && path.includes(":")))
        return undefined;
    const parts = path.split("/");
    if (parts.some(part => !part || part === "." || part === ".."))
        return undefined;
    if (kind === "runner_stream")
        return path === "stdout.txt" || path === "stderr.txt" ? path : undefined;
    if (kind === "session")
        return parts[0] === "sessions" && parts.length >= 2 && parts.at(-1).endsWith(".jsonl") ? path : undefined;
    const capture = /^step-([1-9][0-9]*)(?:\.retry-([1-9][0-9]*))?\.(?:stdout|stderr)\.txt$/u.exec(path);
    return capture && capture.slice(1, 3).every(number => number === undefined || Number.isSafeInteger(Number(number))) ? path : undefined;
}
function finishCheckedText(reading, isCurrent) {
    // A successful descriptor read is not proof that close preserved the selected frame.
    try {
        return reading.availability !== "available" || (isCurrent() === true && reading.reference.unchanged())
            ? reading : unavailable("reference_changed");
    }
    catch {
        return unavailable("reference_changed");
    }
}
function inspectExecutionFile(stateDir, request, mode) {
    const runnerMetadata = typeof mode === "string";
    const selected = typeof mode === "object" ? mode : undefined;
    const strictFrame = runnerMetadata || selected !== undefined;
    const maxTextBytes = selected?.maxBytes ?? (typeof mode === "number" ? mode : undefined);
    const failure = (reason) => runnerMetadata ? { state: "unavailable" } : unavailable(reason);
    const selectionCurrent = () => !selected || (selected.isCurrent() === true && (selected.kind !== "selected_runner" || selected.unchanged()));
    const relative = referencePath(request);
    if (!relative)
        return failure("invalid_reference");
    try {
        if (!selectionCurrent())
            return failure("reference_changed");
        const requestedRoot = resolve(stateDir);
        const root = lstatSync(requestedRoot, { bigint: true });
        if (!root.isDirectory() || root.isSymbolicLink())
            return failure("reference_unavailable");
        const canonicalRoot = realpathSync(requestedRoot);
        const canonical = lstatSync(canonicalRoot, { bigint: true });
        if (!canonical.isDirectory() || !sameObject(root, canonical))
            return failure("reference_changed");
        const directories = [{ path: requestedRoot, stamp: root }, { path: canonicalRoot, stamp: canonical }];
        const parts = relative.split("/");
        let directory = canonicalRoot;
        for (const part of parts.slice(0, -1)) {
            directory = join(directory, part);
            const stamp = lstatSync(directory, { bigint: true });
            if (!stamp.isDirectory() || stamp.isSymbolicLink())
                return failure("reference_unavailable");
            directories.push({ path: directory, stamp });
        }
        const parentsUnchanged = () => directories.every(dir => {
            const current = lstatSync(dir.path, { bigint: true });
            return current.isDirectory() && sameObject(dir.stamp, current) && (!strictFrame ||
                (dir.stamp.ino !== 0n && dir.stamp.birthtimeNs === current.birthtimeNs));
        });
        const path = join(canonicalRoot, ...parts);
        let before;
        try {
            before = lstatSync(path, { bigint: true });
        }
        catch (error) {
            if (!runnerMetadata || error?.code !== "ENOENT")
                throw error;
            const unchanged = () => {
                try {
                    if (!parentsUnchanged())
                        return false;
                    try {
                        lstatSync(path, { bigint: true });
                        return false;
                    }
                    catch (again) {
                        return again?.code === "ENOENT" && parentsUnchanged();
                    }
                }
                catch {
                    return false;
                }
            };
            return Object.freeze({ state: "absent", unchanged });
        }
        if (!before.isFile() || (strictFrame && (before.ino === 0n || before.nlink !== 1n)))
            return failure("reference_unavailable");
        if (before.size < 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER))
            return failure("reference_size_unrepresentable");
        if (maxTextBytes !== undefined && before.size > BigInt(maxTextBytes))
            return Object.freeze({ availability: "unavailable", reason: "reference_too_large" });
        const sameLeaf = strictFrame ? sameStrictFile : sameFile;
        if (selected?.kind === "selected_runner" && (path !== selected.path || !sameLeaf(selected.stamp, before)))
            return failure("reference_changed");
        if (!selectionCurrent())
            return failure("reference_changed");
        // Nonblocking/nofollow flags avoid waiting on a leaf replaced with a FIFO or following a leaf alias when supported.
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            const opened = fstatSync(fd, { bigint: true });
            if (!sameLeaf(before, opened) || !selectionCurrent() || (strictFrame && !parentsUnchanged()))
                return failure("reference_changed");
            const unchanged = () => {
                try {
                    return parentsUnchanged() && sameLeaf(opened, lstatSync(path, { bigint: true }));
                }
                catch {
                    return false;
                }
            };
            let text;
            if (maxTextBytes !== undefined) {
                const bytes = Buffer.alloc(Number(opened.size));
                let offset = 0;
                while (offset < bytes.length) {
                    const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
                    if (!count)
                        return failure("reference_changed");
                    offset += count;
                }
                try {
                    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: !relative.startsWith("sessions/") }).decode(bytes);
                }
                catch {
                    return Object.freeze({ availability: "unavailable", reason: "reference_invalid_text" });
                }
            }
            if (!selectionCurrent() || !sameLeaf(opened, fstatSync(fd, { bigint: true })) || !unchanged())
                return failure("reference_changed");
            if (runnerMetadata)
                return Object.freeze({ state: "observed", unchanged,
                    metadata: Object.freeze({ bytes_total: Number(opened.size), modified_at: opened.mtime.toISOString() }),
                    readText(isCurrent) {
                        const reading = inspectExecutionFile(stateDir, request, { kind: "selected_runner", path, stamp: opened,
                            unchanged, isCurrent, maxBytes: RUN_STREAM_SOURCE_MAX_BYTES });
                        return finishCheckedText(reading, () => isCurrent() === true && unchanged());
                    } });
            const reference = Object.freeze({ availability: "available", path: relative, local_path: path, bytes_total: Number(opened.size), mutable: true, unchanged });
            return text === undefined ? reference : Object.freeze({ availability: "available", reference, text });
        }
        finally {
            closeSync(fd);
        }
    }
    catch (error) {
        return failure(error.code === "ENOENT" ? "reference_missing" : "reference_unavailable");
    }
}
/** Metadata-only: never reads body bytes, regardless of file size. */
export function observeExecutionFileReference(stateDir, request) {
    return inspectExecutionFile(stateDir, request);
}
/** Already selected by a recorded manifest and caller lifetime; no discovery or body visibility. */
export function readRecordedExecutionSessionText(stateDir, path, maxBytes, isCurrent) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > SESSION_EVIDENCE_MAX_BYTES)
        return unavailable("invalid_reference");
    const reading = inspectExecutionFile(stateDir, { kind: "session", path }, { kind: "recorded_session", maxBytes, isCurrent });
    return finishCheckedText(reading, isCurrent);
}
/** Metadata only; caller fences Run ownership and lifetime. Late loss is not absence. */
export function observeExecutionRunnerStream(stateDir, stream) {
    if (stream !== "stdout" && stream !== "stderr")
        return { state: "unavailable" };
    const observed = inspectExecutionFile(stateDir, { kind: "runner_stream", path: `${stream}.txt` }, "runner_metadata");
    return observed.state === "unavailable" || observed.unchanged() ? observed : { state: "unavailable" };
}
