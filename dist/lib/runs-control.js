/**
 * Async run process control primitives.
 * Owns: platform signalling, evidence-only member/preparation recovery, and terminal control markers.
 * Excludes: proof of complete owned-scope termination.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { writeJsonAtomic, writeTextAtomic } from "./file-state.js";
import { verifyRunProcessIdentity } from "./runs-process.js";
export function getRunProcessSignalPlan(pid, signal, runtimePlatform = process.platform) {
    if (runtimePlatform === "win32") {
        return {
            args: [
                "/PID",
                String(pid),
                "/T",
                ...(signal === "SIGKILL" ? ["/F"] : []),
            ],
            command: "taskkill",
            signalTarget: "processTree",
        };
    }
    return { signalTarget: "processGroup" };
}
export function signalOwnedRunProcess(pid, signal, expectedIdentity, deps = {}) {
    const runtimePlatform = deps.runtimePlatform ?? process.platform;
    if (expectedIdentity) {
        const proof = (deps.verifyIdentity ?? verifyRunProcessIdentity)(pid, expectedIdentity, runtimePlatform);
        if (!proof.valid) {
            throw new Error(`Run process identity changed before signaling: ${proof.status.replaceAll("_", " ")}`);
        }
    }
    const plan = getRunProcessSignalPlan(pid, signal, runtimePlatform);
    if (plan.command && plan.args) {
        const spawnProcess = deps.spawnProcess ?? spawnSync;
        deps.beforeDispatch?.();
        let result = spawnProcess(plan.command, plan.args, { encoding: "utf8" });
        if (runtimePlatform === "win32" &&
            result.status !== 0 &&
            !plan.args.includes("/F")) {
            deps.beforeDispatch?.();
            result = spawnProcess(plan.command, [...plan.args, "/F"], {
                encoding: "utf8",
            });
        }
        if (result.status !== 0) {
            if (expectedIdentity) {
                const finalProof = (deps.verifyIdentity ?? verifyRunProcessIdentity)(pid, expectedIdentity, runtimePlatform);
                if (finalProof.status === "dead_pid")
                    return plan;
            }
            throw new Error(result.stderr?.trim() ||
                result.stdout?.trim() ||
                `${plan.command} failed`);
        }
        return plan;
    }
    const killProcess = deps.killProcess ?? process.kill.bind(process);
    // A refusal here is not ESRCH from the transport and must not trigger PID fallback.
    deps.beforeDispatch?.();
    try {
        killProcess(-pid, signal);
        return { signalTarget: "processGroup" };
    }
    catch (error) {
        let code;
        try {
            code = error?.code;
        }
        catch (observationError) {
            throw new AggregateError([error, observationError], "Run process-group signal failed and fallback-code inspection also failed; effects may already exist.", { cause: error });
        }
        if (code !== "ESRCH")
            throw error;
        if (expectedIdentity) {
            const fallbackProof = (deps.verifyIdentity ?? verifyRunProcessIdentity)(pid, expectedIdentity, runtimePlatform);
            if (!fallbackProof.valid) {
                throw new Error(`Run process identity changed before pid fallback: ${fallbackProof.status.replaceAll("_", " ")}`);
            }
        }
        deps.beforeDispatch?.();
        killProcess(pid, signal);
        return { signalTarget: "process" };
    }
}
/** Checked control evidence publication; these observations are not an OS-level conditional rename. */
export function writeCheckedRunControlEvidence(path, value, isCurrent, leafUnchanged) {
    const check = () => {
        if (isCurrent() !== true || (leafUnchanged && !leafUnchanged()))
            throw new Error("Run control evidence admission changed");
    };
    check();
    writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`, { createParent: false, retryReplacement: false,
        stagingParentUnchanged: isCurrent, onBeforeReplace: check });
}
export function markTerminalHandled(stateDir, details, isCurrent) {
    const path = join(stateDir, "terminal-handled.json");
    const receipt = { ...details, ts: new Date().toISOString() };
    if (!isCurrent) {
        writeJsonAtomic(path, receipt);
        return;
    }
    writeCheckedRunControlEvidence(path, receipt, isCurrent);
}
