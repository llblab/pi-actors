/**
 * Resilient state readers.
 * Zones: file-backed actor state, JSON/JSONL diagnostics, inspect safety
 * Owns best-effort JSON and JSONL parsing helpers for operator-facing state reads.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, } from "node:fs";
function isEnoent(error) {
    return error.code === "ENOENT";
}
function diagnosticMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function sameRegularFile(before, current, requireSingleLink = false) {
    return current.isFile() && (!requireSingleLink || current.nlink === 1n) &&
        before.dev === current.dev && before.ino === current.ino && before.birthtimeNs === current.birthtimeNs &&
        before.size === current.size && before.mtimeNs === current.mtimeNs && before.ctimeNs === current.ctimeNs;
}
function readFileCapped(path, maxBytes, strict, decode, expected) {
    const limit = Math.max(0, Math.floor(maxBytes));
    const fd = openSync(path, strict ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) : "r");
    try {
        const opened = expected === undefined ? fstatSync(fd) : fstatSync(fd, { bigint: true });
        if (expected && !sameRegularFile(expected.stamp, opened, expected.requireSingleLink))
            throw new Error("State file changed during observation");
        if (strict && !opened.isFile())
            throw new Error("bounded strict read requires a regular file");
        const size = Number(opened.size);
        if (size > limit) {
            throw Object.assign(new Error(`file exceeds bounded read limit (${size} > ${limit} bytes)`), { code: "EFBIG" });
        }
        const content = Buffer.allocUnsafe(size);
        let offset = 0;
        while (offset < size) {
            const bytesRead = readSync(fd, content, offset, size - offset, offset);
            if (bytesRead === 0)
                break;
            offset += bytesRead;
        }
        if (strict && offset !== size)
            throw new Error("file ended before its bounded strict read completed");
        if (expected && (!sameRegularFile(expected.stamp, fstatSync(fd, { bigint: true }), expected.requireSingleLink) ||
            !sameRegularFile(expected.stamp, lstatSync(path, { bigint: true }), expected.requireSingleLink))) {
            throw new Error("State file changed during observation");
        }
        return decode(content.subarray(0, offset));
    }
    finally {
        closeSync(fd);
    }
}
function strictUtf8Text(bytes) {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}
function readTextFileCapped(path, maxBytes, strictUtf8 = false) {
    if (maxBytes === undefined)
        return strictUtf8 ? new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)) : readFileSync(path, "utf8");
    return readFileCapped(path, maxBytes, strictUtf8, strictUtf8 ? strictUtf8Text : bytes => bytes.toString("utf8"));
}
function observeStateLeaf(path, maxBytes, before, decode, requireSingleLink) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !before.isFile() || before.ino === 0n || before.size > BigInt(maxBytes) ||
        (requireSingleLink && before.nlink !== 1n)) {
        throw new Error("State file is not a bounded regular file");
    }
    const value = readFileCapped(path, maxBytes, true, decode, { stamp: before, requireSingleLink });
    const unchanged = () => {
        try {
            return sameRegularFile(before, lstatSync(path, { bigint: true }), requireSingleLink);
        }
        catch {
            return false;
        }
    };
    return { value, unchanged };
}
/** A bounded leaf observation, not its owner or parents. */
export function observeStateJson(path, maxBytes, options = {}) {
    const { value, unchanged } = observeStateLeaf(path, maxBytes, lstatSync(path, { bigint: true }), strictUtf8Text, options.requireSingleLink);
    return Object.freeze({ value: JSON.parse(value), unchanged });
}
function observeOptionalState(path, maxBytes, decode) {
    let before;
    try {
        before = lstatSync(path, { bigint: true });
    }
    catch (error) {
        if (error?.code !== "ENOENT")
            throw error;
        const unchanged = () => {
            try {
                lstatSync(path, { bigint: true });
                return false;
            }
            catch (error) {
                return error?.code === "ENOENT";
            }
        };
        return Object.freeze({ state: "absent", unchanged });
    }
    const { value, unchanged } = observeStateLeaf(path, maxBytes, before, strictUtf8Text, true);
    return Object.freeze({ state: "observed", value: decode(value), bytes: Number(before.size), unchanged });
}
/** Checked single-link observation, including first-lstat absence. Caller owns parent/lifetime fences. */
export function observeOptionalStateJson(path, maxBytes) {
    return observeOptionalState(path, maxBytes, JSON.parse);
}
/** Same leaf contract as JSON; malformed lines remain explicit selected diagnostics. */
export function observeOptionalStateJsonl(path, maxBytes) {
    return observeOptionalState(path, maxBytes, text => decodeJsonl(path, text));
}
export function readJsonFileResilient(path, fallback, options = {}) {
    try {
        return {
            diagnostics: [],
            value: JSON.parse(readTextFileCapped(path, options.maxBytes, options.strictUtf8)),
        };
    }
    catch (error) {
        if (isEnoent(error))
            return { diagnostics: [], value: fallback };
        return {
            diagnostics: [
                {
                    message: diagnosticMessage(error),
                    path,
                },
            ],
            value: fallback,
        };
    }
}
function decodeJsonl(path, text) {
    const records = [];
    const diagnostics = [];
    for (const [index, line] of text.split("\n").entries()) {
        if (!line.trim())
            continue;
        try {
            records.push(JSON.parse(line));
        }
        catch (error) {
            diagnostics.push({ line: index + 1, message: diagnosticMessage(error), path });
        }
    }
    return { diagnostics, records };
}
export function readJsonlFileResilient(path, options = {}) {
    try {
        return decodeJsonl(path, readTextFileCapped(path, options.maxBytes));
    }
    catch (error) {
        if (isEnoent(error))
            return { diagnostics: [], records: [] };
        return {
            diagnostics: [
                {
                    message: diagnosticMessage(error),
                    path,
                },
            ],
            records: [],
            ...(error.code === "EFBIG"
                ? { truncated: true }
                : {}),
        };
    }
}
