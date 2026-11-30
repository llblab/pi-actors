/**
 * Run retention
 * Zones: age cleanup of finished Runs and empty session directories
 * Owns the only automatic removal of Run state; manual archive and prune do not exist.
 */
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mutationLockPath, withFileMutationLock } from "./file-state.js";
import { directRunSessionSupportPaths, isDirectRunSessionKey, runSessionDirectoryKey } from "./paths.js";
import { observeRunDeliveryRetention } from "./run-delivery.js";
import { isDirectRunName } from "./runs-naming.js";
import { observeDirectDirectoryFrame, observeOwnedRunStateDirectory } from "./runs-ownership.js";
import { readProcessLiveness } from "./runs-process.js";
import { acquireStateStartLock, runLifecycleLockTarget } from "./runs-start.js";
import { observeOptionalStateJson } from "./state-readers.js";
export const RUN_MAX_AGE_MS = 28 * 24 * 60 * 60 * 1000;
const METADATA_MAX_BYTES = 4 * 1024 * 1024;
/** Newest modification at or below a path, descending at most `depth` levels and never through links. */
function newestMtime(path, depth) {
    const info = lstatSync(path);
    if (!info.isDirectory() || depth <= 0)
        return info.mtimeMs;
    return readdirSync(path).reduce((newest, name) => Math.max(newest, newestMtime(join(path, name), depth - 1)), info.mtimeMs);
}
/** Keep the originally selected slot, marker and metadata (or its absence) through an expiry recheck. */
function observeExpiredRun(stateDir, run, sessionKey, maxAgeMs, now, assertSession) {
    try {
        const oldEnough = () => now - newestMtime(stateDir, 1) > maxAgeMs;
        if (!isDirectRunName(run) || !oldEnough())
            return undefined;
        const owned = observeOwnedRunStateDirectory(stateDir, run, assertSession);
        const record = observeOptionalStateJson(join(stateDir, "run.json"), METADATA_MAX_BYTES);
        let pid = 0;
        if (record.state === "observed") {
            const meta = record.value;
            if (!meta || meta.run !== run || typeof meta.ownerId !== "string" || runSessionDirectoryKey(meta.ownerId) !== sessionKey)
                return undefined;
            const recordedPid = meta.pid;
            if (typeof recordedPid !== "number" || !Number.isSafeInteger(recordedPid) || recordedPid < 0)
                return undefined;
            pid = recordedPid;
        }
        const current = () => owned() && record.unchanged();
        const expired = () => current() && (pid === 0 || readProcessLiveness(pid) === "dead") && oldEnough() && current();
        return expired() ? expired : undefined;
    }
    catch {
        return undefined;
    }
}
function removeRun(stateDir, run, sessionKey, maxAgeMs, now, assertSession, delivery) {
    const expired = observeExpiredRun(stateDir, run, sessionKey, maxAgeMs, now, assertSession);
    if (!expired)
        return false;
    const release = acquireStateStartLock(stateDir, { expectedLockPath: mutationLockPath(runLifecycleLockTarget(stateDir)) });
    try {
        const expectedLockPath = supportLockPath(delivery.path);
        if (!expectedLockPath || !delivery.unchanged())
            return false;
        return withFileMutationLock(delivery.path, () => {
            if (!delivery.unchanged() || !expired() || !delivery.unchanged())
                return false;
            rmSync(stateDir, { recursive: true, force: true });
            return true;
        }, { expectedLockPath });
    }
    finally {
        release();
    }
}
function supportLockPath(path) {
    const expected = mutationLockPath(path);
    try {
        return lstatSync(path).isFile() ? expected : undefined;
    }
    catch (error) {
        return error?.code === "ENOENT" ? expected : undefined;
    }
}
function removeEmptySession(root, session, maxAgeMs, now, removedRun, assertSession, delivery) {
    const emptyAndOld = () => {
        assertSession();
        const support = readdirSync(session);
        if (support.some(name => !name.startsWith(".")))
            return false;
        // An expired child removed here touches the parent. A supportless session needs no further age check in that case.
        if (!support.length)
            return removedRun || now - lstatSync(session).mtimeMs > maxAgeMs;
        return now - Math.max(...support.map(name => newestMtime(join(session, name), 3))) > maxAgeMs;
    };
    if (!emptyAndOld())
        return false;
    const { ledgerPath } = directRunSessionSupportPaths(session), deliveryPath = delivery.path;
    // The root lock excludes fresh child claims and session bootstrap. Support writers use their own locks.
    // Nothing in this section acquires a Run lifecycle lock.
    return withFileMutationLock(root, () => {
        assertSession();
        const ledgerLock = supportLockPath(ledgerPath), deliveryLock = supportLockPath(deliveryPath);
        if (!ledgerLock || !deliveryLock)
            return false;
        return withFileMutationLock(ledgerPath, () => withFileMutationLock(deliveryPath, () => {
            if (!emptyAndOld() || !delivery.unchanged())
                return false;
            rmSync(session, { recursive: true, force: true });
            return true;
        }, { expectedLockPath: deliveryLock }), { expectedLockPath: ledgerLock });
    }, { expectedLockPath: mutationLockPath(root) });
}
/**
 * Remove expired Runs individually. Only an empty non-calling session with old support and no delivery hold can expire.
 */
export function cleanupExpiredRuns(root, currentOwnerId, options = {}) {
    const maxAgeMs = options.maxAgeMs ?? RUN_MAX_AGE_MS, now = options.now ?? Date.now();
    const current = runSessionDirectoryKey(currentOwnerId);
    let runs = 0, sessions = 0;
    let keys;
    try {
        keys = readdirSync(root).filter(isDirectRunSessionKey);
    }
    catch {
        return { runs, sessions };
    }
    for (const key of keys) {
        const session = join(root, key);
        try {
            const frame = observeDirectDirectoryFrame(session);
            if (!frame)
                continue;
            const assertSession = () => { if (!frame.unchanged())
                throw new Error("Run cleanup session changed"); };
            const visible = readdirSync(session).filter(name => !name.startsWith("."));
            const delivery = observeRunDeliveryRetention(root, session, frame.unchanged);
            if (!delivery)
                continue;
            const before = runs;
            for (const name of visible) {
                const stateDir = join(session, name);
                try {
                    if (!delivery.held.has(stateDir) && removeRun(stateDir, name, key, maxAgeMs, now, assertSession, delivery))
                        runs++;
                }
                catch { /* Contended or unreadable Runs stay for a later start. */ }
            }
            if (key !== current && delivery.held.size === 0 &&
                removeEmptySession(root, session, maxAgeMs, now, runs > before, assertSession, delivery))
                sessions++;
        }
        catch {
            // An unreadable or changing session stays for a later start.
        }
    }
    return { runs, sessions };
}
