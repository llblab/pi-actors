/**
 * File state persistence helpers
 * Zones: file persistence, atomic writes, runtime state support
 * Owns generic durable JSON file writes shared by registry config and async run state.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, resolve } from "node:path";
const FILE_MUTATION_LOCK_TIMEOUT_MS = process.platform === "win32" ? 30000 : 15000;
const FILE_MUTATION_LOCK_STALE_MS = 30000;
const FILE_MUTATION_LOCK_RECLAIM_POLL_MS = 100;
const FILE_MUTATION_LOCK_REMOVAL_GRACE_MS = 250;
const FILE_MUTATION_LOCK_MAX_WAIT_MS = 50;
const FILE_MUTATION_LOCK_ROOT = join(tmpdir(), "pi-actors-file-locks");
function canonicalMutationPath(path) {
    const absolute = resolve(path);
    try {
        if (lstatSync(absolute).isSymbolicLink()) {
            const target = realpathSync.native(absolute);
            return process.platform === "win32" ? target.toLowerCase() : target;
        }
    }
    catch {
        /* Materialization may race lock-key derivation; canonicalize through the parent. */
    }
    const suffix = [basename(absolute)];
    let existing = dirname(absolute);
    while (!existsSync(existing)) {
        const parent = dirname(existing);
        if (parent === existing || existing === parse(existing).root)
            break;
        suffix.unshift(basename(existing));
        existing = parent;
    }
    const canonicalAncestor = existsSync(existing)
        ? realpathSync.native(existing)
        : existing;
    const canonical = resolve(canonicalAncestor, ...suffix);
    return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}
export function mutationLockPath(path) {
    const key = createHash("sha256")
        .update(canonicalMutationPath(path))
        .digest("hex");
    return join(FILE_MUTATION_LOCK_ROOT, `${key}.lock`);
}
function isZombieProcess(pid) {
    if (process.platform === "linux")
        try {
            const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
            return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ");
        }
        catch {
            return false;
        }
    if (process.platform !== "darwin")
        return false;
    const result = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
    return result.status === 0 && result.stdout.trim().startsWith("Z");
}
function lockOwnerStatus(lockPath) {
    try {
        const owner = JSON.parse(readFileSync(join(lockPath, "owner.json"), "utf8"));
        const pid = Number(owner.pid);
        if (!Number.isInteger(pid) || pid <= 0)
            return "unknown";
        try {
            process.kill(pid, 0);
            if (Date.now() - statSync(lockPath).mtimeMs > FILE_MUTATION_LOCK_REMOVAL_GRACE_MS &&
                isZombieProcess(pid))
                return "dead";
            return "alive";
        }
        catch (error) {
            return error.code === "ESRCH"
                ? "dead"
                : "unknown";
        }
    }
    catch {
        return "unknown";
    }
}
function readLockToken(lockPath) {
    try {
        const owner = JSON.parse(readFileSync(join(lockPath, "owner.json"), "utf8"));
        return typeof owner.token === "string" ? owner.token : undefined;
    }
    catch {
        return undefined;
    }
}
function prepareLockBoundary(lockPath, token, onBeforePublish) {
    const pendingPath = `${lockPath}.${process.pid}.${token}.pending`;
    try {
        mkdirSync(pendingPath);
        writeFileSync(join(pendingPath, "owner.json"), `${JSON.stringify({ pid: process.pid, token, acquired_at: new Date().toISOString() })}\n`, "utf8");
        onBeforePublish?.();
        return pendingPath;
    }
    catch (error) {
        try {
            rmSync(pendingPath, { recursive: true, force: true });
        }
        catch { }
        throw error;
    }
}
function removeLockBoundary(lockPath, token) {
    if (readLockToken(lockPath) !== token)
        return false;
    if (process.platform === "win32")
        try {
            rmSync(lockPath, { recursive: true, force: true, maxRetries: 20, retryDelay: 5 });
            return true;
        }
        catch {
            return false;
        }
    const removingPath = `${lockPath}.${process.pid}.${randomUUID()}.removing`;
    try {
        renameSync(lockPath, removingPath);
    }
    catch {
        return false;
    }
    try {
        rmSync(removingPath, { recursive: true, force: true });
    }
    catch { }
    return true;
}
function tryReclaimRemovalBoundary(reclaimPath) {
    if (!existsSync(reclaimPath))
        return;
    try {
        const age = Date.now() - statSync(reclaimPath).mtimeMs;
        if (age <= FILE_MUTATION_LOCK_REMOVAL_GRACE_MS)
            return;
        const inspectedToken = readLockToken(reclaimPath);
        const ownerStatus = lockOwnerStatus(reclaimPath);
        if ((ownerStatus === "dead" ||
            (ownerStatus === "unknown" && age > FILE_MUTATION_LOCK_STALE_MS)) &&
            readLockToken(reclaimPath) === inspectedToken) {
            removeLockBoundary(reclaimPath, inspectedToken);
        }
    }
    catch {
        /* another contender changed the boundary */
    }
}
function withRemovalBoundary(lockPath, action) {
    const reclaimPath = `${lockPath}.reclaim`;
    const token = randomUUID();
    const pendingPath = prepareLockBoundary(reclaimPath, token);
    try {
        try {
            renameSync(pendingPath, reclaimPath);
        }
        catch {
            tryReclaimRemovalBoundary(reclaimPath);
            return false;
        }
        try {
            action();
            return true;
        }
        finally {
            removeLockBoundary(reclaimPath, token);
        }
    }
    finally {
        try {
            rmSync(pendingPath, { recursive: true, force: true });
        }
        catch { }
    }
}
function tryReclaimMutationLock(lockPath, options) {
    let reclaimed = false;
    if (!withRemovalBoundary(lockPath, () => {
        if (!existsSync(lockPath)) {
            reclaimed = true;
            return;
        }
        const inspectedToken = readLockToken(lockPath);
        const age = Date.now() - statSync(lockPath).mtimeMs;
        const ownerStatus = lockOwnerStatus(lockPath);
        if ((ownerStatus === "dead" ||
            (ownerStatus === "unknown" && age > FILE_MUTATION_LOCK_STALE_MS)) &&
            readLockToken(lockPath) === inspectedToken) {
            options.onBeforeReclaimRemove?.();
            reclaimed = removeLockBoundary(lockPath, inspectedToken);
        }
    })) {
        return false;
    }
    return reclaimed;
}
export function acquireFileMutationLock(path, options = {}) {
    mkdirSync(FILE_MUTATION_LOCK_ROOT, { recursive: true });
    const lockPath = mutationLockPath(path);
    const expectedLockPath = options.expectedLockPath;
    if (expectedLockPath !== undefined && expectedLockPath !== lockPath) {
        throw new Error("File mutation lock address changed before acquisition.");
    }
    const deadline = Date.now() + FILE_MUTATION_LOCK_TIMEOUT_MS;
    const token = randomUUID();
    const pendingPath = prepareLockBoundary(lockPath, token, options.onBeforeLockPublish);
    let contentionReported = false;
    let nextReclaimAt = 0;
    let waitMs = 10;
    try {
        for (;;) {
            try {
                renameSync(pendingPath, lockPath);
                break;
            }
            catch (error) {
                if (!contentionReported) {
                    contentionReported = true;
                    options.onContention?.();
                }
                const now = Date.now();
                if (now >= nextReclaimAt) {
                    nextReclaimAt = now + FILE_MUTATION_LOCK_RECLAIM_POLL_MS;
                    if (tryReclaimMutationLock(lockPath, options)) {
                        waitMs = 10;
                        continue;
                    }
                }
                if (now >= deadline) {
                    throw new Error(`Timed out waiting for file mutation lock: ${canonicalMutationPath(path)}`, {
                        cause: error,
                    });
                }
                const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(waitMs / 2)));
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs + jitter);
                waitMs = Math.min(FILE_MUTATION_LOCK_MAX_WAIT_MS, waitMs + 5);
            }
        }
    }
    finally {
        try {
            rmSync(pendingPath, { recursive: true, force: true });
        }
        catch { }
    }
    let released = false;
    return () => {
        if (released)
            return;
        released = true;
        const deadline = Date.now() + FILE_MUTATION_LOCK_TIMEOUT_MS;
        let removalContentionReported = false;
        while (!withRemovalBoundary(lockPath, () => {
            removeLockBoundary(lockPath, token);
        })) {
            if (!removalContentionReported) {
                removalContentionReported = true;
                options.onRemovalContention?.();
            }
            if (Date.now() >= deadline)
                return;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
    };
}
export function withFileMutationLock(path, mutate, options = {}) {
    const release = acquireFileMutationLock(path, options);
    let mutationFailed = false, mutationFailure;
    try {
        return mutate();
    }
    catch (error) {
        mutationFailed = true;
        mutationFailure = error;
        throw error;
    }
    finally {
        try {
            release();
        }
        catch (releaseError) {
            if (mutationFailed)
                throw new AggregateError([mutationFailure, releaseError], "File mutation callback and lock release failed; effects may already exist.", { cause: mutationFailure });
            throw releaseError;
        }
    }
}
function replaceFileWithRetry(source, target) {
    for (let attempt = 0;; attempt += 1) {
        try {
            renameSync(source, target);
            return;
        }
        catch (error) {
            let code;
            try {
                code = error?.code;
            }
            catch (observationError) {
                throw new AggregateError([error, observationError], "File replacement failed and retry-code inspection also failed; effects may already exist.", { cause: error });
            }
            if ((code !== "EPERM" && code !== "EBUSY") || attempt >= 19)
                throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        }
    }
}
export function writeTextAtomic(path, content, options = {}) {
    if (options.createParent !== false)
        mkdirSync(dirname(path), { recursive: true });
    const parentUnchanged = options.stagingParentUnchanged;
    if (parentUnchanged && parentUnchanged() !== true)
        throw new Error("Atomic write staging parent changed.");
    // Stage beside the target without overflowing a common filesystem component limit.
    const suffix = `.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
    const tempPath = Buffer.byteLength(basename(path) + suffix) <= 255 ? path + suffix : join(dirname(path), suffix);
    try {
        writeFileSync(tempPath, content, "utf8");
        options.onBeforeReplace?.();
        if (options.exclusive === true) {
            // Publish a complete new file atomically without clobbering an uncooperative creator.
            linkSync(tempPath, path);
            unlinkSync(tempPath);
        }
        else if (options.retryReplacement === false)
            renameSync(tempPath, path);
        else
            replaceFileWithRetry(tempPath, path);
    }
    catch (error) {
        try {
            // Do not unlink through a known replacement of the originally selected parent.
            if (!parentUnchanged || parentUnchanged() === true)
                unlinkSync(tempPath);
        }
        catch {
            /* best effort */
        }
        throw error;
    }
}
export function writeJsonAtomic(path, value) {
    writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}
