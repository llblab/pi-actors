/**
 * Async run process control primitives.
 * Owns: platform signalling, evidence-only member/preparation recovery, and terminal control markers.
 * Excludes: proof of complete owned-scope termination.
 */
import { spawnSync } from "node:child_process";
import { type RunProcessIdentity, type RunProcessIdentityResult } from "./runs-process.ts";
export interface RunProcessSignalPlan {
    args?: string[];
    command?: string;
    signalTarget: "processGroup" | "process" | "processTree";
}
export declare function getRunProcessSignalPlan(pid: number, signal: NodeJS.Signals, runtimePlatform?: NodeJS.Platform): RunProcessSignalPlan;
export interface DirectRunStopTarget {
    readonly stateDir: string;
    readonly run: string;
    readonly ownerId: string;
    readonly runInstanceId: string;
    unchanged(): boolean;
}
export interface RunProcessSignalDeps {
    /** Internal selection check after native proof and immediately before each dispatch. */
    beforeDispatch?(): void;
    killProcess?: typeof process.kill;
    runtimePlatform?: NodeJS.Platform;
    spawnProcess?: typeof spawnSync;
    verifyIdentity?: (pid: number, expected: RunProcessIdentity, runtimePlatform: NodeJS.Platform) => RunProcessIdentityResult;
}
export declare function signalOwnedRunProcess(pid: number, signal: NodeJS.Signals, expectedIdentity?: RunProcessIdentity, deps?: RunProcessSignalDeps): RunProcessSignalPlan;
/** Checked control evidence publication; these observations are not an OS-level conditional rename. */
export declare function writeCheckedRunControlEvidence(path: string, value: unknown, isCurrent: () => boolean, leafUnchanged?: () => boolean): void;
export declare function markTerminalHandled(stateDir: string, details: Record<string, unknown>, isCurrent?: () => boolean): void;
