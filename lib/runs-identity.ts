/**
 * Owns: bounded Run owner and generation observations.
 * Excludes: evidence access, model exposure authorization, lifecycle admission and native authority.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { RUN_RECORD_READ_MAX_BYTES } from "./limits.ts";
import { readOwnedRunStateDirectory, RUN_STATE_OWNERSHIP_FILE } from "./runs-ownership.ts";

const IDENTITY_MARKER_READ_MAX_BYTES = 16 * 1024;
const IDENTITY_FIELD_MAX_CODE_UNITS = 16 * 1024;

export interface RunRecordIdentity {
  readonly run: string;
  readonly run_instance_id: string;
  readonly ownerId?: string;
}
export type RunIdentityReading =
  | { readonly state: "available"; readonly identity: Readonly<RunRecordIdentity>;
      readonly local_path: string; readonly unchanged: () => boolean; readonly direct_attention?: "normal" | "silent";
      readonly direct_inspectable?: true }
  | { readonly state: "unavailable"; readonly reason: "identity_unavailable" | "identity_mismatch" | "observation_changed" };

type IdentityUnavailable = Extract<RunIdentityReading, { state: "unavailable" }>;
function unavailable(reason: IdentityUnavailable["reason"]): IdentityUnavailable {
  return Object.freeze({ state: "unavailable", reason });
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
function own(value: Record<string, unknown> | undefined, key: string): unknown {
  return value && Object.hasOwn(value, key) ? value[key] : undefined;
}
function text(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= IDENTITY_FIELD_MAX_CODE_UNITS;
}
function identity(value: unknown): RunRecordIdentity | undefined {
  const source = object(value);
  const run = own(source, "run");
  const generation = own(source, "run_instance_id");
  if (!text(run) || /[^A-Za-z0-9_.-]/u.test(run) || !text(generation)) return undefined;
  if (source && Object.hasOwn(source, "ownerId")) {
    return text(source.ownerId) ? { run, run_instance_id: generation, ownerId: source.ownerId } : undefined;
  }
  return source?.ownerId === undefined ? { run, run_instance_id: generation } : undefined;
}
function sameObject(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}
function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return right.isFile() && right.nlink === 1n && right.ino !== 0n && sameObject(left, right) &&
    left.birthtimeNs === right.birthtimeNs && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

/** Retain the opened object for one bounded JSON read. */
function inspectFile(path: string, metadataMaxBytes: number): { stamp: BigIntStats; value: unknown } | undefined {
  let fd: number | undefined;
  try {
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.ino === 0n || before.size > BigInt(metadataMaxBytes)) return undefined;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd, { bigint: true });
    if (!sameFile(before, opened)) return undefined;
    let value: unknown;
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!read) break;
      offset += read;
    }
    if (offset !== bytes.length) return undefined;
    try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { value = undefined; }
    if (!sameFile(opened, fstatSync(fd, { bigint: true })) || !sameFile(opened, lstatSync(path, { bigint: true }))) return undefined;
    return { stamp: opened, value };
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

interface RunRecordObservation {
  root: string;
  directory: BigIntStats;
  marker: BigIntStats;
  meta: BigIntStats;
}

type RunIdentityRequest = Omit<RunRecordIdentity, "run_instance_id"> & { readonly run_instance_id?: string };

type RunIdentityAdmission = { state: "available"; owner: RunRecordObservation; identity: RunRecordIdentity;
  directAttention?: "normal" | "silent"; directInspectable?: true };

function readRecordIdentity(stateDir: string, request: RunIdentityRequest): RunIdentityAdmission | IdentityUnavailable {
  try {
    const root = resolve(stateDir);
    const directory = lstatSync(root, { bigint: true });
    const marker = lstatSync(join(root, RUN_STATE_OWNERSHIP_FILE), { bigint: true });
    if (!directory.isDirectory() || (request.run_instance_id === undefined && directory.ino === 0n) ||
        !marker.isFile() || marker.nlink !== 1n || marker.ino === 0n || marker.size > BigInt(IDENTITY_MARKER_READ_MAX_BYTES)) {
      return unavailable("identity_unavailable");
    }
    const owned = readOwnedRunStateDirectory(root, { maxBytes: IDENTITY_MARKER_READ_MAX_BYTES });
    if (owned.run !== request.run) return unavailable("identity_mismatch");
    const meta = inspectFile(join(owned.stateDir, "run.json"), RUN_RECORD_READ_MAX_BYTES);
    const value = object(meta?.value);
    const actual = identity(value);
    if (!meta || !value || !actual) return unavailable("identity_unavailable");
    if (request.run !== actual.run || request.ownerId !== actual.ownerId ||
        (request.run_instance_id !== undefined && request.run_instance_id !== actual.run_instance_id) ||
        own(value, "state_dir") !== owned.stateDir) return unavailable("identity_mismatch");
    const policy = own(value, "notification_policy");
    // Obsolete ancestry stays outside direct inspection and delivery. A local singleton is inspectable but silent.
    const direct = request.run_instance_id === undefined && actual.ownerId !== undefined &&
      own(value, "delivery_owner_id") === actual.ownerId && !Object.hasOwn(value, "delivery_parent") &&
      !Object.hasOwn(value, "retire_when") && (policy === undefined || policy === "normal" || policy === "silent");
    const singleton = own(value, "singleton") === true;
    return { state: "available", identity: actual, owner: { root: owned.stateDir, directory, marker, meta: meta.stamp },
      ...(direct ? { directInspectable: true, ...(singleton ? {} : { directAttention: policy ?? "normal" }) } : {}) };
  } catch { return unavailable("identity_unavailable"); }
}

function ownerUnchanged(owner: RunRecordObservation): boolean {
  const current = lstatSync(owner.root, { bigint: true });
  return current.isDirectory() && sameObject(owner.directory, current) &&
    sameFile(owner.marker, lstatSync(join(owner.root, RUN_STATE_OWNERSHIP_FILE), { bigint: true })) &&
    sameFile(owner.meta, lstatSync(join(owner.root, "run.json"), { bigint: true }));
}

function observeIdentity(stateDir: string, request: RunIdentityRequest): Readonly<RunIdentityReading> {
  const admission = readRecordIdentity(stateDir, request);
  if (admission.state === "unavailable") return admission;
  return finishIdentityObservation(admission);
}

function finishIdentityObservation(admission: RunIdentityAdmission): Readonly<RunIdentityReading> {
  const unchanged = (): boolean => { try { return ownerUnchanged(admission.owner); } catch { return false; } };
  if (!unchanged()) return Object.freeze({ state: "unavailable", reason: "observation_changed" });
  return Object.freeze({ state: "available", identity: Object.freeze(admission.identity), local_path: admission.owner.root, unchanged,
    ...(admission.directAttention ? { direct_attention: admission.directAttention } : {}),
    ...(admission.directInspectable ? { direct_inspectable: true } : {}) });
}

/** Check the expected Run, owner and generation against the marker and metadata; grant no body/work authority. */
export function readRunIdentity(stateDir: string, expected: unknown): Readonly<RunIdentityReading> {
  const request = identity(expected);
  if (!request || !isAbsolute(stateDir)) return Object.freeze({ state: "unavailable", reason: "identity_unavailable" });
  return observeIdentity(stateDir, request);
}

function namedIdentityRequest(stateDir: string, run: string, ownerId: string): RunIdentityRequest | undefined {
  return isAbsolute(stateDir) && text(run) && !/[^A-Za-z0-9_.-]/u.test(run) && text(ownerId) ? { run, ownerId } : undefined;
}

/** Discovery learns the generation of one exact owner/name; it does not replace generation-bound consumers. */
export function observeNamedRunIdentity(stateDir: string, run: string, ownerId: string): Readonly<RunIdentityReading> {
  const request = namedIdentityRequest(stateDir, run, ownerId);
  return request ? observeIdentity(stateDir, request) : Object.freeze({ state: "unavailable", reason: "identity_unavailable" });
}
