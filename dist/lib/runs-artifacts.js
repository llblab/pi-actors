/**
 * Owns: Run-root collision names, artifact path expansion and checked body-free reference observation.
 * Excludes: generation admission, export publication, directory scans and production/immutable-content proof.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { substituteCommandTemplateToken } from "./command-templates.js";
/** Files a Run owns at its root; a declared output may not impersonate one of them. */
export const RUN_CANONICAL_ROOT_FILES = [
    ".run-state.json",
    "controls.jsonl",
    "endpoint.json",
    "steps.json",
    "result.json",
    "run.json",
    "stderr.txt",
    "stdout.txt",
    "terminal-handled.json",
    "trace.jsonl",
];
/** Per-step captures and prompts the runner writes at the Run root. */
const RUN_STEP_FILE = /^step-[1-9][0-9]*(?:(?:\.retry-[1-9][0-9]*)?\.(?:stdout|stderr)\.txt|\.prompt\.md)$/u;
export function isRunStepFile(name) {
    return RUN_STEP_FILE.test(name);
}
const RUN_LAUNCH_REQUEST_PREFIX = "launch-request-";
export function runLaunchRequestFileName(id) {
    return `${RUN_LAUNCH_REQUEST_PREFIX}${id}.json`;
}
export function isRunLaunchRequestFile(name) {
    return name.startsWith(RUN_LAUNCH_REQUEST_PREFIX) && /^[0-9a-f]{16}\.json$/u.test(name.slice(RUN_LAUNCH_REQUEST_PREFIX.length));
}
/** One declaration may name an external output or its own subdirectory, never a canonical record. */
export function shadowsCanonicalRunFile(path, stateDir, cwd) {
    // Windows and macOS default to case-insensitive filesystems, where `Result.json` is the canonical record too.
    const fold = (value) => process.platform === "win32" || process.platform === "darwin" ? value.toLowerCase() : value;
    const declared = fold(resolve(cwd, path));
    return RUN_CANONICAL_ROOT_FILES.some(name => declared === fold(resolve(stateDir, name))) ||
        (dirname(declared) === fold(resolve(stateDir)) &&
            (isRunStepFile(basename(declared)) || isRunLaunchRequestFile(basename(declared))));
}
/** Captured paths only: no placeholder/environment expansion, directory discovery or fallback to this process's cwd. */
export function describeRunArtifactReferences(artifacts, cwd) {
    if (artifacts === undefined)
        return Object.freeze({ state: "available", references: Object.freeze([]) });
    const invalid = () => Object.freeze({ state: "unavailable", reason: "artifact_declarations_invalid" });
    if (!artifacts || typeof artifacts !== "object" || Array.isArray(artifacts))
        return invalid();
    const references = [];
    for (const [name, value] of Object.entries(artifacts)) {
        if (!name.trim() || /[\u0000-\u001f\u007f]/u.test(name))
            return invalid();
        const declaration = typeof value === "string" ? { path: value } : value;
        if (!declaration || typeof declaration !== "object" || Array.isArray(declaration))
            return invalid();
        const item = declaration;
        if (Object.keys(item).some(key => !["path", "kind", "media_type", "required"].includes(key)) || !Object.hasOwn(item, "path") ||
            typeof item.path !== "string" || !item.path || /[\u0000-\u001f\u007f]/u.test(item.path) ||
            (item.kind !== undefined && typeof item.kind !== "string") || (item.media_type !== undefined && typeof item.media_type !== "string") ||
            (item.required !== undefined && typeof item.required !== "boolean"))
            return invalid();
        if (!isAbsolute(item.path) && (typeof cwd !== "string" || !isAbsolute(cwd) || /[\u0000-\u001f\u007f]/u.test(cwd))) {
            return Object.freeze({ state: "unavailable", reason: "artifact_base_unavailable" });
        }
        // Lexical normalization can retarget symlink/.. references; anchor cwd without rewriting the declared path.
        const path = isAbsolute(item.path) ? item.path : `${cwd}${cwd.endsWith(sep) ? "" : sep}${item.path}`;
        references.push(Object.freeze({ name, path,
            ...(typeof item.kind === "string" ? { kind: item.kind } : {}),
            ...(typeof item.media_type === "string" ? { media_type: item.media_type } : {}),
            ...(typeof item.required === "boolean" ? { required: item.required } : {}) }));
    }
    return Object.freeze({ state: "available", references: Object.freeze(references) });
}
function artifactUnavailable(reference, reason) {
    return Object.freeze({ ...reference, availability: "unavailable", reason });
}
function sampleArtifact(reference) {
    const unavailable = (reason) => ({ value: artifactUnavailable(reference, reason) });
    let observed = false;
    try {
        const before = lstatSync(reference.path, { bigint: true });
        observed = true;
        if (!before.isFile() || before.ino === 0n)
            return unavailable("artifact_not_regular");
        const same = (right) => right.isFile() && before.dev === right.dev && before.ino === right.ino &&
            before.size === right.size && before.mtimeNs === right.mtimeNs && before.ctimeNs === right.ctimeNs && before.birthtimeNs === right.birthtimeNs;
        const fd = openSync(reference.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        try {
            if (!same(fstatSync(fd, { bigint: true })))
                return unavailable("artifact_changed");
            if (before.size < 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER))
                return unavailable("artifact_size_unavailable");
            if (!same(fstatSync(fd, { bigint: true })) || !same(lstatSync(reference.path, { bigint: true })))
                return unavailable("artifact_changed");
            const value = Object.freeze({ ...reference, availability: "available", bytes_total: Number(before.size), modified_at: before.mtime.toISOString() });
            return { value, unchanged() {
                    try {
                        return same(lstatSync(reference.path, { bigint: true }));
                    }
                    catch {
                        return false;
                    }
                } };
        }
        finally {
            closeSync(fd);
        }
    }
    catch (error) {
        const code = error?.code;
        if (code === "ENOENT") {
            if (observed)
                return unavailable("artifact_changed");
            const value = Object.freeze({ ...reference, availability: "missing" });
            return { value, unchanged() {
                    try {
                        lstatSync(reference.path, { bigint: true });
                        return false;
                    }
                    catch (again) {
                        return again?.code === "ENOENT";
                    }
                } };
        }
        return unavailable("artifact_unreadable");
    }
}
/** Recheck a selected target's original stamp or first absence; never take a second sample to replace it. */
export function observeCheckedRunArtifactReference(reference) {
    const sample = sampleArtifact(reference);
    return () => !sample.unchanged || sample.unchanged() ? sample.value : artifactUnavailable(reference, "artifact_changed");
}
export function resolveArtifactPaths(artifacts, values) {
    if (!artifacts)
        return undefined;
    const resolved = {};
    for (const [key, value] of Object.entries(artifacts)) {
        if (!key.trim())
            continue;
        if (typeof value === "string") {
            resolved[key] = substituteCommandTemplateToken(value, values, `recipe artifacts.${key}`);
        }
        else if (value &&
            typeof value === "object" &&
            typeof value.path === "string") {
            resolved[key] = {
                ...value,
                path: substituteCommandTemplateToken(value.path, values, `recipe artifacts.${key}.path`),
            };
        }
    }
    return Object.keys(resolved).length > 0 ? resolved : undefined;
}
