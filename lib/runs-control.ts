/**
 * Async run process control primitives.
 * Owns: platform signalling, evidence-only member/preparation recovery, and terminal control markers.
 * Excludes: proof of complete owned-scope termination.
 */

import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { writeJsonAtomic, writeTextAtomic } from "./file-state.ts";
import { verifyRunProcessIdentity, type RunProcessIdentity, type RunProcessIdentityResult } from "./runs-process.ts";

export interface RunProcessSignalPlan {
  args?: string[];
  command?: string;
  signalTarget: "processGroup" | "process" | "processTree";
}

export function getRunProcessSignalPlan(
  pid: number,
  signal: NodeJS.Signals,
  runtimePlatform: NodeJS.Platform = process.platform,
): RunProcessSignalPlan {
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
  verifyIdentity?: (
    pid: number,
    expected: RunProcessIdentity,
    runtimePlatform: NodeJS.Platform,
  ) => RunProcessIdentityResult;
}

export function signalOwnedRunProcess(
  pid: number,
  signal: NodeJS.Signals,
  expectedIdentity?: RunProcessIdentity,
  deps: RunProcessSignalDeps = {},
): RunProcessSignalPlan {
  const runtimePlatform = deps.runtimePlatform ?? process.platform;
  if (expectedIdentity) {
    const proof = (deps.verifyIdentity ?? verifyRunProcessIdentity)(
      pid,
      expectedIdentity,
      runtimePlatform,
    );
    if (!proof.valid) {
      throw new Error(
        `Run process identity changed before signaling: ${proof.status.replaceAll("_", " ")}`,
      );
    }
  }
  const plan = getRunProcessSignalPlan(pid, signal, runtimePlatform);
  if (plan.command && plan.args) {
    const spawnProcess = deps.spawnProcess ?? spawnSync;
    deps.beforeDispatch?.();
    let result = spawnProcess(plan.command, plan.args, { encoding: "utf8" });
    if (
      runtimePlatform === "win32" &&
      result.status !== 0 &&
      !plan.args.includes("/F")
    ) {
      deps.beforeDispatch?.();
      result = spawnProcess(plan.command, [...plan.args, "/F"], {
        encoding: "utf8",
      });
    }
    if (result.status !== 0) {
      if (expectedIdentity) {
        const finalProof = (deps.verifyIdentity ?? verifyRunProcessIdentity)(
          pid,
          expectedIdentity,
          runtimePlatform,
        );
        if (finalProof.status === "dead_pid") return plan;
      }
      throw new Error(
        result.stderr?.trim() ||
          result.stdout?.trim() ||
          `${plan.command} failed`,
      );
    }
    return plan;
  }
  const killProcess = deps.killProcess ?? process.kill.bind(process);
  // A refusal here is not ESRCH from the transport and must not trigger PID fallback.
  deps.beforeDispatch?.();
  try {
    killProcess(-pid, signal);
    return { signalTarget: "processGroup" };
  } catch (error) {
    let code: unknown;
    try { code = (error as NodeJS.ErrnoException | null | undefined)?.code; }
    catch (observationError) {
      throw new AggregateError([error, observationError],
        "Run process-group signal failed and fallback-code inspection also failed; effects may already exist.", { cause: error });
    }
    if (code !== "ESRCH") throw error;
    if (expectedIdentity) {
      const fallbackProof = (deps.verifyIdentity ?? verifyRunProcessIdentity)(
        pid,
        expectedIdentity,
        runtimePlatform,
      );
      if (!fallbackProof.valid) {
        throw new Error(
          `Run process identity changed before pid fallback: ${fallbackProof.status.replaceAll("_", " ")}`,
        );
      }
    }
    deps.beforeDispatch?.();
    killProcess(pid, signal);
    return { signalTarget: "process" };
  }
}

/** Checked control evidence publication; these observations are not an OS-level conditional rename. */
export function writeCheckedRunControlEvidence(path: string, value: unknown, isCurrent: () => boolean,
  leafUnchanged?: () => boolean): void {
  const check = () => {
    if (isCurrent() !== true || (leafUnchanged && !leafUnchanged())) throw new Error("Run control evidence admission changed");
  };
  check();
  writeTextAtomic(path, `${JSON.stringify(value, null, 2)}\n`, { createParent: false, retryReplacement: false,
    stagingParentUnchanged: isCurrent, onBeforeReplace: check });
}

export function markTerminalHandled(
  stateDir: string,
  details: Record<string, unknown>,
  isCurrent?: () => boolean,
): void {
  const path = join(stateDir, "terminal-handled.json");
  const receipt = { ...details, ts: new Date().toISOString() };
  if (!isCurrent) { writeJsonAtomic(path, receipt); return; }
  writeCheckedRunControlEvidence(path, receipt, isCurrent);
}
