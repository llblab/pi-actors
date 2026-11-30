/**
 * Owns: Run status and progress derivation.
 * Excludes: export publication, scheduling and native scope closure.
 */

import { join } from "node:path";

import { classifyObservedNaturalStatus, readRunNaturalOutcomeSnapshot } from "./runs-outcomes.ts";
import { verifyRunProcessIdentity, type RunProcessIdentity, type RunProcessIdentityResult } from "./runs-process.ts";
import { readJsonlFileResilient } from "./state-readers.ts";

export type AsyncRunStatus =
  | "running"
  | "done"
  | "failed"
  | "exited"
  | "cancelled"
  | "killed";

type RunJsonReader = (path: string) => Record<string, unknown> | undefined;

export function classifyRunInterruption(events: readonly Readonly<{ kind?: unknown }>[]): "cancelled" | "killed" | undefined {
  for (let index = events.length - 1; index >= Math.max(0, events.length - 200); index--) {
    const kind = events[index]!.kind;
    if (kind === "run.kill") return "killed";
    if (kind === "run.cancel") return "cancelled";
  }
  return undefined;
}

function observeRunner(meta: Record<string, unknown>, observeIdentity: typeof verifyRunProcessIdentity) {
  const pid = Number(meta.pid || 0);
  const identity = observeIdentity(pid, meta.process_identity as RunProcessIdentity | undefined);
  return { identity, alive: Boolean(pid && (identity.valid || identity.status === "unsupported_proof")) };
}

function statusFromEvidence(natural: "done" | "failed" | undefined, result: Record<string, unknown> | undefined,
  alive: boolean, interrupted: () => "cancelled" | "killed" | undefined): AsyncRunStatus {
  return natural ?? (result ? (Number(result.code ?? 0) === 0 ? "done" : "failed")
    : alive ? "running" : interrupted() ?? "exited");
}

/** Display status from the caller's checked result and Trace; only the runner identity is sampled here. */
export function projectObservedRunStatus(meta: Record<string, unknown>, result: Record<string, unknown> | undefined,
  interrupted: () => "cancelled" | "killed" | undefined): AsyncRunStatus {
  return statusFromEvidence(classifyObservedNaturalStatus(meta, result), result, observeRunner(meta, verifyRunProcessIdentity).alive, interrupted);
}

export function buildRunStatus(stateDir: string, meta: Record<string, unknown>, readJson: RunJsonReader,
  interruption?: "none"): Record<string, unknown> {
  return deriveRunStatus(stateDir, meta, readJson, verifyRunProcessIdentity, interruption);
}

/** Progress facts recorded in the steps file, in the shape status consumers read. */
export function projectRunProgress(steps: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!steps || typeof steps !== "object" || Array.isArray(steps) || typeof steps.status !== "string") return null;
  return {
    phase: steps.status,
    ...(typeof steps.updated_at === "string" ? { updatedAt: steps.updated_at } : {}),
    ...(steps.model_policy ? { model_policy: steps.model_policy } : {}),
    ...(typeof steps.completed === "number" ? { completed: steps.completed } : {}),
    ...(Array.isArray(steps.failures) ? { failures: steps.failures } : {}),
    ...(typeof steps.failure_reason === "string" ? { failureReason: steps.failure_reason } : {}),
    ...(Number(steps.active_subagents) > 0 ? { activeSubagents: steps.active_subagents } : {}),
  };
}

function deriveRunStatus(stateDir: string, meta: Record<string, unknown>, readJson: RunJsonReader,
  observeIdentity: (pid: number, expected: RunProcessIdentity | undefined) => RunProcessIdentityResult,
  interruption?: "none"): Record<string, unknown> {
  const snapshot = readRunNaturalOutcomeSnapshot(stateDir, meta, readJson);
  const rawResult = snapshot.result;
  const staleResult = rawResult?.run_instance_id !== undefined && rawResult.run_instance_id !== meta.run_instance_id;
  const result = staleResult ? undefined : rawResult;
  const natural = snapshot.outcome;
  const runner = observeRunner(meta, observeIdentity);
  const status = statusFromEvidence(natural.state === "accepted" ? natural.status : undefined, result, runner.alive,
    () => interruption === "none" ? undefined : classifyRunInterruption(
      readJsonlFileResilient<Record<string, unknown>>(join(stateDir, "trace.jsonl")).records));
  const terminalHandled = readJson(join(stateDir, "terminal-handled.json"));
  return {
    ...meta,
    traceFile: join(stateDir, "trace.jsonl"),
    executionFile: join(stateDir, "steps.json"),
    process_identity_status: runner.identity.status,
    ...(staleResult ? { result_error: "generation_mismatch" } : {}),
    progress: projectRunProgress(readJson(join(stateDir, "steps.json"))),
    result: result || null,
    ...(terminalHandled ? { terminal_handled: terminalHandled } : {}),
    state_dir: String(meta.state_dir ?? stateDir),
    stderrLog: join(stateDir, "stderr.txt"),
    stdoutLog: join(stateDir, "stdout.txt"),
    status,
  };
}
