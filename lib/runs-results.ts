/**
 * Run result-producer admission and natural terminal publication.
 * Owns: producer authority, work/scoped evidence admission and first-result source bindings.
 * Excludes: workload execution, process/tree proof, and delivery.
 */

import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { types as UtilTypes } from "node:util";

import { writeJsonAtomic } from "./file-state.ts";
import { readRunNaturalOutcome, RUN_OUTCOME_PROTOCOL, RUN_PRIMARY_TEXT_PROTOCOL, decodeRunPrimaryTextBinding, type RunPrimaryTextBinding } from "./runs-outcomes.ts";
import { assertOwnedRunStateDirectory, readOwnedRunStateDirectory } from "./runs-ownership.ts";
import { runProcessIdentityDigest, verifyRunProcessIdentity, type RunProcessIdentity } from "./runs-process.ts";
import { acquireStateStartLock } from "./runs-start.ts";
import { appendRunTraceEvent, type AppendTraceEventInput } from "./runs-trace.ts";

export interface RunResultProducer {
  readonly run: string;
  readonly runInstanceId: string;
  readonly ownerId?: string;
  readonly pid: number;
  readonly processIdentityDigest?: string;
}

const admittedProducers = new WeakSet<RunResultProducer>();

export interface RunProducerCleanupFailure {
  readonly status: "release_unproven";
  readonly error_code: string;
}

const cleanupFailures = new WeakMap<RunResultProducer, RunProducerCleanupFailure>();

function requireProducerCleanupAvailable(producer: RunResultProducer): void {
  if (cleanupFailures.has(producer)) throw new Error("Run producer lifecycle cleanup remains unproven.");
}

function retainProducerCleanupFailure(producer: RunResultProducer, error: unknown): void {
  if (cleanupFailures.has(producer)) return;
  let code = "UNKNOWN";
  try {
    const value = (error as NodeJS.ErrnoException)?.code;
    if (typeof value === "string" && /^[A-Z0-9_]{1,64}$/.exec(value)?.[0] === value) code = value;
  } catch { /* An error getter must not replace the protected factory outcome. */ }
  cleanupFailures.set(producer, Object.freeze({ status: "release_unproven", error_code: code }));
  try { console.error("Run producer lifecycle cleanup failed; release remains unproven and further producer operations are fenced."); }
  catch { /* Diagnostics must not replace the protected factory outcome. */ }
}

/** Refuse deferred kernel completions without awaiting or reading custom then/catch properties. */
function requireSynchronousResultCallback(value: unknown, message: string): void {
  if (UtilTypes.isPromise(value)) {
    void Promise.prototype.then.call(value, undefined, () => {});
    throw new Error(message);
  }
  if (value && (typeof value === "object" || typeof value === "function") && "then" in value) throw new Error(message);
}

export interface RunResultPublicationOptions {
  /** Invocation-local trusted kernel port; source preparation/publication must already be complete. */
  primaryText?: () => Readonly<RunPrimaryTextBinding>;
  /** Synchronous evidence updates, only after producer and first-result admission. */
  prepare?: () => void;
  trace?: AppendTraceEventInput;
  /** Contention instrumentation must not mutate Run state before revalidation. */
  onLockContention?: () => void;
}

function requireIdentity(identity: RunResultProducer): void {
  if (!identity || typeof identity.run !== "string" || !identity.run ||
    typeof identity.runInstanceId !== "string" || !identity.runInstanceId) {
    throw new Error("Run result publication requires a captured Run and generation.");
  }
}

function requireNoNativeProducerContradiction(meta: Record<string, unknown>): void {
  const proof = verifyRunProcessIdentity(process.pid, meta.process_identity as RunProcessIdentity | undefined);
  if (proof.status === "owner_mismatch" || proof.status === "dead_pid") {
    throw new Error("Run result producer process identity changed.");
  }
  // Unavailable native proof preserves exact self-PID legacy binding, never forced-stop authority.
}

function readProducerMeta(stateDir: string, run: string): Record<string, unknown> {
  const canonical = assertOwnedRunStateDirectory(stateDir, run);
  const path = join(canonical, "run.json");
  let meta: unknown;
  try {
    if (!lstatSync(path).isFile()) throw new Error("Not a regular metadata file.");
    meta = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Run result producer metadata is unavailable or invalid.");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) {
    throw new Error("Run result producer metadata is unavailable or invalid.");
  }
  const record = meta as Record<string, unknown>;
  if (record.run !== run || record.state_dir !== canonical) {
    throw new Error("Run result producer state identity changed.");
  }
  if (typeof record.run_instance_id !== "string" || !record.run_instance_id ||
    !Number.isSafeInteger(record.pid) || Number(record.pid) <= 0 ||
    (record.ownerId !== undefined && (typeof record.ownerId !== "string" || !record.ownerId))) {
    throw new Error("Run result producer identity is unavailable or invalid.");
  }
  return record;
}

function readCapturedProducerMeta(stateDir: string, producer: RunResultProducer): Record<string, unknown> {
  const meta = readProducerMeta(stateDir, producer.run);
  if (meta.run_instance_id !== producer.runInstanceId) throw new Error("Run result producer generation changed.");
  if (meta.ownerId !== producer.ownerId) throw new Error("Run result producer owner changed.");
  if (meta.pid !== producer.pid || producer.pid !== process.pid) {
    throw new Error("Run result producer process changed.");
  }
  if (runProcessIdentityDigest(meta.process_identity) !== producer.processIdentityDigest) {
    throw new Error("Run result producer process identity changed.");
  }
  if (meta.outcome_protocol !== RUN_OUTCOME_PROTOCOL) throw new Error("Run outcome protocol changed.");
  return meta;
}

function assertRunWorkAdmitted(stateDir: string): void {
  try {
    lstatSync(join(stateDir, "result.json"));
    throw new Error("Run work admission is terminal or unproven.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function admitRunResultProducer(
  stateDir: string,
): { meta: Record<string, unknown>; producer: RunResultProducer } {
  const release = acquireStateStartLock(stateDir);
  try {
    const owned = readOwnedRunStateDirectory(stateDir);
    const meta = readProducerMeta(owned.stateDir, owned.run);
    if (meta.pid !== process.pid) throw new Error("Run result producer process changed.");
    requireNoNativeProducerContradiction(meta);
    assertRunWorkAdmitted(owned.stateDir);
    if (meta.outcome_protocol === undefined) {
      // A cached host may use the unchanged CLI; bind the protocol before any workload starts.
      meta.outcome_protocol = RUN_OUTCOME_PROTOCOL;
      writeJsonAtomic(join(owned.stateDir, "run.json"), meta);
    }
    if (meta.outcome_protocol !== RUN_OUTCOME_PROTOCOL) throw new Error("Run outcome protocol is unsupported.");
    const processIdentityDigest = runProcessIdentityDigest(meta.process_identity);
    const producer = Object.freeze({
      run: owned.run,
      runInstanceId: String(meta.run_instance_id),
      ...(typeof meta.ownerId === "string" ? { ownerId: meta.ownerId } : {}),
      pid: process.pid,
      ...(processIdentityDigest ? { processIdentityDigest } : {}),
    });
    admittedProducers.add(producer);
    return { meta, producer };
  } finally {
    release();
  }
}

function withAdmittedProducer<T>(
  stateDir: string,
  producer: RunResultProducer,
  action: (meta: Record<string, unknown>) => T,
  options: Pick<RunResultPublicationOptions, "onLockContention">,
): T {
  requireIdentity(producer);
  if (!admittedProducers.has(producer)) throw new Error("Run producer requires an identity admitted by this runtime.");
  requireProducerCleanupAvailable(producer);
  const release = acquireStateStartLock(stateDir, { onContention: options.onLockContention });
  try {
    return action(readCapturedProducerMeta(stateDir, producer));
  } finally {
    try { release(); }
    catch (error) { retainProducerCleanupFailure(producer, error); }
  }
}

/**
 * Synchronous kernel preparation/native launch only. Never await workload or inference under this lock.
 * Runtime-local authority retains its native fingerprint without OS reprobes; a live self-PID cannot recycle.
 * Separate child-Run admission and complete owned-scope receipts remain with their lifecycle owners.
 */
export function withRunWorkAdmission<T>(
  stateDir: string,
  producer: RunResultProducer,
  admit: () => T,
  options: Pick<RunResultPublicationOptions, "onLockContention"> = {},
): T {
  return withAdmittedProducer(stateDir, producer, () => {
    assertRunWorkAdmitted(stateDir);
    return admit();
  }, options);
}

function readProducerEvidenceStatus(stateDir: string, meta: Record<string, unknown>): "running" | "done" | "failed" {
  const outcome = readRunNaturalOutcome(stateDir, meta);
  if (outcome.state === "invalid") throw new Error("Run evidence state is unavailable or invalid.");
  return outcome.state === "accepted" ? outcome.status : "running";
}

/** Synchronous evidence writes only; this never grants work or terminal authority. */
export function withRunProducerEvidence<T>(
  stateDir: string,
  producer: RunResultProducer,
  record: (context: { readonly status: "running" | "done" | "failed" }) => T,
  options: Pick<RunResultPublicationOptions, "onLockContention"> = {},
): T {
  return withAdmittedProducer(stateDir, producer, (meta) => {
    return record(Object.freeze({ status: readProducerEvidenceStatus(stateDir, meta) }));
  }, options);
}

export function publishRunResult(
  stateDir: string,
  producer: RunResultProducer,
  result: Record<string, unknown>,
  options: RunResultPublicationOptions = {},
): boolean {
  requireIdentity(producer);
  if (!admittedProducers.has(producer)) throw new Error("Run producer requires an identity admitted by this runtime.");
  requireProducerCleanupAvailable(producer);
  const code = result && typeof result === "object" ? Object.getOwnPropertyDescriptor(result, "code")?.value : undefined;
  if (!result || typeof result !== "object" || Array.isArray(result) || !Number.isSafeInteger(code)) {
    throw new Error("Run result code must be a safe integer.");
  }
  const release = acquireStateStartLock(stateDir, { onContention: options.onLockContention });
  try {
    const meta = readCapturedProducerMeta(stateDir, producer);
    requireNoNativeProducerContradiction(meta);
    const path = join(stateDir, "result.json");
    try {
      if (!lstatSync(path).isFile()) throw new Error("Run result path is not a regular file.");
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const descriptors = Object.getOwnPropertyDescriptors(result);
    if (Object.values(descriptors).some(field => field.enumerable && !Object.hasOwn(field, "value"))) throw new Error("Run result fields must be data properties.");
    const input = Object.fromEntries(Object.entries(descriptors).filter(([, field]) => field.enumerable).map(([key, field]) => [key, field.value]));
    if (typeof input.toJSON === "function") throw new Error("Run result serialization must preserve its data fields.");
    const { terminal_acceptance: _acceptance, output: _output, output_unavailable: _unavailable, primary_text_protocol: _primaryProtocol, ...fields } = input;
    const capture: Readonly<Record<string, unknown>> = Object.freeze({ ...fields, code });
    if (options.prepare) {
      requireSynchronousResultCallback(options.prepare(), "Run result preparation must complete synchronously.");
      requireNoNativeProducerContradiction(readCapturedProducerMeta(stateDir, producer));
    }
    let primary: Readonly<RunPrimaryTextBinding> | undefined;
    if (options.primaryText) {
      const value = options.primaryText();
      requireSynchronousResultCallback(value, "Run primary text binding must complete synchronously.");
      requireNoNativeProducerContradiction(readCapturedProducerMeta(stateDir, producer));
      primary = decodeRunPrimaryTextBinding(stateDir, producer.runInstanceId, value);
    }
    if (options.prepare || options.primaryText) requireNoNativeProducerContradiction(readCapturedProducerMeta(stateDir, producer));
    const completedAt = new Date().toISOString();
    writeJsonAtomic(path, {
      ...capture,
      ...primary,
      ...(primary ? { primary_text_protocol: RUN_PRIMARY_TEXT_PROTOCOL } : {}),
      run_instance_id: producer.runInstanceId,
      completedAt,
      terminal_acceptance: "natural",
    });
    if (options.trace) appendRunTraceEvent(stateDir, options.trace);
    return true;
  } finally {
    try { release(); } catch (error) { retainProducerCleanupFailure(producer, error); }
  }
}
