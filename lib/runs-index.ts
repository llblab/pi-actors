/**
 * Owns: immediate session Run discovery, exact-slot selection, natural-outcome inventory and per-Run file locations.
 * Excludes: launch wiring, model delivery, work/native authority, and retained-generation storage.
 */

import { readdirSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";

import { RUN_DELIVERY_MODEL_MAX_BYTES, RUN_RECORD_READ_MAX_BYTES } from "./limits.ts";
import { observeNamedRunIdentity, readRunIdentity, type RunRecordIdentity } from "./runs-identity.ts";
import { isDirectRunName } from "./runs-naming.ts";
import { classifyObservedNaturalStatus, observeBoundRunResult, RUN_OUTCOME_PROTOCOL } from "./runs-outcomes.ts";
import { observeDirectRunSessionDirectories } from "./runs-ownership.ts";
import { classifyRunInterruption, projectObservedRunStatus, type AsyncRunStatus } from "./runs-status.ts";
import { observeRunTraceJournal } from "./runs-trace.ts";
import { observeStateJson } from "./state-readers.ts";

export interface RunStateDiscoveryIssue {
  path: string;
  reason: "depth_truncated" | "unreadable";
}

export interface DirectRunDirectoryDiscovery {
  readonly issues: readonly RunStateDiscoveryIssue[];
  readonly runs: readonly Readonly<Pick<RunRecordIdentity, "run" | "run_instance_id"> & {
    state_dir: string; direct_attention?: "normal" | "silent"; direct_inspectable?: true; unchanged(): boolean;
  }>[];
  unchanged(): boolean;
}

/** Select one immediate ordinary slot, or a singleton for read-only summary. The fence checks physical frames only. */
export function observeNamedDirectRunSlot(root: string, ownerId: string, run: string, current: () => boolean,
  mode?: "include_singleton"): DirectRunDirectoryDiscovery["runs"][number] | undefined {
  if (typeof run !== "string" || !isDirectRunName(run)) return undefined;
  try {
    if (current() !== true) return undefined;
    const session = observeDirectRunSessionDirectories(root, ownerId);
    if (session.state !== "observed" || current() !== true || !session.unchanged()) return undefined;
    const state_dir = join(session.paths.directory, run);
    const identity = observeNamedRunIdentity(state_dir, run, ownerId);
    if (identity.state !== "available" ||
        !(mode === "include_singleton" ? identity.direct_inspectable : identity.direct_attention)) return undefined;
    let revoked = false;
    const unchanged = () => {
      if (!revoked) revoked = !session.unchanged() || !identity.unchanged();
      return !revoked;
    };
    if (current() !== true || !unchanged()) return undefined;
    return Object.freeze({ run, state_dir, run_instance_id: identity.identity.run_instance_id,
      direct_attention: identity.direct_attention, unchanged });
  } catch { return undefined; }
}

/** Flat discovery: exact owner, immediate Run slots, no status probes or catalogue access. */
export function discoverDirectRunSessionDirs(root: string, ownerId: string): Readonly<DirectRunDirectoryDiscovery> {
  const session = observeDirectRunSessionDirectories(root, ownerId);
  const unavailable = (path: string): Readonly<DirectRunDirectoryDiscovery> =>
    Object.freeze({ issues: Object.freeze([Object.freeze({ path, reason: "unreadable" as const })]), runs: Object.freeze([]), unchanged: () => false });
  if (session.state !== "observed") return unavailable(root);
  const parent = session.paths.directory;
  let entries: import("node:fs").Dirent[];
  try { entries = readdirSync(parent, { withFileTypes: true }); }
  catch { return unavailable(parent); }
  if (!session.unchanged()) return unavailable(parent);
  const issues: RunStateDiscoveryIssue[] = [];
  const runs: DirectRunDirectoryDiscovery["runs"][number][] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isDirectRunName(entry.name)) continue;
    if (!session.unchanged()) return unavailable(parent);
    const path = join(parent, entry.name);
    try {
      try { lstatSync(join(path, "run.json")); }
      catch (error) { if ((error as NodeJS.ErrnoException)?.code === "ENOENT") continue; throw error; }
      const identity = observeNamedRunIdentity(path, entry.name, ownerId);
      if (identity.state === "unavailable" && identity.reason === "identity_mismatch") continue;
      if (identity.state !== "available") throw new Error("Run identity unavailable");
      const unchanged = () => session.unchanged() && identity.unchanged() && session.unchanged();
      if (!unchanged()) throw new Error("Run directory changed");
      runs.push(Object.freeze({ run: entry.name, run_instance_id: identity.identity.run_instance_id, state_dir: path, unchanged,
        ...(identity.direct_attention ? { direct_attention: identity.direct_attention } : {}),
        ...(identity.direct_inspectable ? { direct_inspectable: true } : {}) }));
    } catch { issues.push(Object.freeze({ path, reason: "unreadable" })); }
  }
  if (!session.unchanged()) return unavailable(parent);
  return Object.freeze({ issues: Object.freeze(issues), runs: Object.freeze(runs), unchanged: session.unchanged });
}

export type DirectRunInventoryFilter = "done" | "failed";
export type DirectRunInventory =
  | { readonly state: "available"; readonly coverage: "observed" | "partial";
      readonly runs: readonly Readonly<{ run: string; run_instance_id: string; state_dir: string; ownerId: string;
        status: AsyncRunStatus | "unproven" }>[] }
  | { readonly state: "unavailable"; readonly reason: "session_unavailable" | "inventory_unavailable" | "unsupported_status_filter" };

function directInventoryLifetime(isCurrent: () => boolean): () => boolean {
  let revoked = false;
  return () => {
    if (!revoked) {
      try { revoked = isCurrent() !== true; } catch { revoked = true; }
    }
    return !revoked;
  };
}

/** Keep slot and outcome observations separate; neither can be rebuilt from the inventory DTO. */
function observeDirectInventoryRows(root: string, ownerId: string, current: () => boolean, display: boolean) {
  const discovery = discoverDirectRunSessionDirs(root, ownerId);
  type Item = Extract<DirectRunInventory, { state: "available" }>["runs"][number];
  const observed: { item: Item; frame(): boolean; evidenceUnchanged(): boolean }[] = [];
  let partial = discovery.issues.length > 0;
  for (const row of discovery.runs) {
    if (!current() || !discovery.unchanged()) return undefined;
    if (row.direct_inspectable !== true) continue;
    try {
      if (!row.unchanged()) { partial = true; continue; }
      const { value, unchanged: metadataUnchanged } = observeStateJson(join(row.state_dir, "run.json"), RUN_RECORD_READ_MAX_BYTES, { requireSingleLink: true });
      const meta = value as Record<string, unknown> | null;
      const unchanged = () => row.unchanged() && metadataUnchanged();
      if (!unchanged() || meta?.ownerId !== ownerId || meta.run !== row.run || meta.run_instance_id !== row.run_instance_id ||
          meta.state_dir !== row.state_dir) { partial = true; continue; }
      if (!current()) return undefined;
      if (!unchanged()) { partial = true; continue; }
      const source = display || meta.outcome_protocol === RUN_OUTCOME_PROTOCOL
        ? observeBoundRunResult(row.state_dir, row.run_instance_id, RUN_RECORD_READ_MAX_BYTES) : undefined;
      const result = source?.state === "observed" ? source.result : undefined;
      const natural = classifyObservedNaturalStatus(meta, result);
      let trace: ReturnType<typeof observeRunTraceJournal> | undefined;
      let status: Item["status"] = natural ?? "unproven";
      if (display && !natural) {
        if (!current()) return undefined;
        if (!unchanged()) { partial = true; continue; }
        status = projectObservedRunStatus(meta, result, () => {
          if (!current() || !unchanged()) return undefined;
          trace = observeRunTraceJournal(row.state_dir, unchanged);
          return trace.state === "observed" ? classifyRunInterruption(trace.read.events.map(({ event }) => event)) : undefined;
        });
        if (trace?.state === "unavailable") status = "unproven";
      }
      const item: Item = Object.freeze({ run: row.run, run_instance_id: row.run_instance_id, state_dir: row.state_dir, ownerId, status });
      // Carry only the necessary checks, not every selected result or Trace body.
      const resultFence = source?.state === "absent" || (source?.state === "observed" && (display || natural)) ? source.unchanged : undefined;
      const traceFence = trace?.state !== "unavailable" ? trace?.unchanged : undefined;
      observed.push({ item, frame: unchanged, evidenceUnchanged: () => (!resultFence || resultFence()) && (!traceFence || traceFence()) });
    } catch { partial = true; }
  }
  return { discovery, observed, partial };
}

/** Current-slot inventory with only natural outcome labels; no process/Trace probes. */
export function readDirectRunInventory(root: string, ownerId: string, isCurrent: () => boolean,
  filter?: string): Readonly<DirectRunInventory> {
  return readInventory(root, ownerId, isCurrent, false, filter);
}

/** Public display inventory: sample status inside the original per-row and SDK fences, before formatting. */
export function readDirectRunDisplayInventory(root: string, ownerId: string, isCurrent: () => boolean): Readonly<DirectRunInventory> {
  return readInventory(root, ownerId, isCurrent, true);
}

function readInventory(root: string, ownerId: string, isCurrent: () => boolean, display: boolean, filter?: string): Readonly<DirectRunInventory> {
  const current = directInventoryLifetime(isCurrent);
  const unavailable = Object.freeze({ state: "unavailable", reason: "inventory_unavailable" } as const);
  if (!current()) return Object.freeze({ state: "unavailable", reason: "session_unavailable" });
  if (filter !== undefined && filter !== "done" && filter !== "failed") {
    return Object.freeze({ state: "unavailable", reason: "unsupported_status_filter" });
  }
  const selectedRows = observeDirectInventoryRows(root, ownerId, current, display);
  if (!selectedRows || !current() || !selectedRows.discovery.unchanged()) return unavailable;
  const { discovery, observed } = selectedRows;
  let { partial } = selectedRows;
  const unchanged = (row: (typeof observed)[number]) => row.frame() && row.evidenceUnchanged();
  const selected = observed.filter(row => {
    if (!unchanged(row)) { partial = true; return false; }
    return filter === undefined || row.item.status === filter;
  });
  const confirmed = selected.filter(unchanged);
  if (confirmed.length !== selected.length) {
    if (!display) return unavailable;
    partial = true;
  }
  const runs = Object.freeze(confirmed.map(row => row.item));
  return discovery.unchanged()
    ? Object.freeze({ state: "available", coverage: partial ? "partial" : "observed", runs })
    : unavailable;
}

export interface RunNavigationFile {
  readonly role: string;
  readonly format_hint: "json" | "jsonl" | "text";
  readonly state: "present" | "missing" | "unavailable";
  readonly path: string | null;
  readonly bytes_total?: number;
  readonly mutable: true;
}

export type RunDirectoryNavigation =
  | { readonly state: "unavailable"; readonly reason: "session_unavailable" | "session_mismatch" | "session_changed" |
      "identity_unavailable" | "identity_mismatch" | "observation_changed" | "navigation_unavailable" | "response_too_large" }
  | { readonly state: "available"; readonly content_scope: "file_locations_only";
      readonly file_inventory_scope: "canonical_starting_locations"; readonly run: string; readonly run_instance_id: string;
      readonly directory: string; readonly files: readonly Readonly<RunNavigationFile>[] };

const NAVIGATION_SLOTS = [
  ["result", "result.json", "json"], ["metadata", "run.json", "json"], ["execution", "steps.json", "json"],
  ["trace", "trace.jsonl", "jsonl"], ["control", "controls.jsonl", "jsonl"],
  ["stdout", "stdout.txt", "text"], ["stderr", "stderr.txt", "text"],
] as const;
// Earlier frozen packets can still name the retired files; never probe those roles on fresh reads.
const RETAINED_CONTEXT_NAVIGATION_SLOTS = [["context_index", "context-index.json", "json"] as const, ...NAVIGATION_SLOTS];
const RETAINED_EXPORT_NAVIGATION_SLOTS = [...RETAINED_CONTEXT_NAVIGATION_SLOTS.slice(0, 4),
  ["published_sessions", "evidence/sessions.json", "json"] as const, ...RETAINED_CONTEXT_NAVIGATION_SLOTS.slice(4)];

function navigationFiles(directory: string): readonly Readonly<RunNavigationFile>[] {
  return Object.freeze(NAVIGATION_SLOTS.map(([role, leaf, format_hint]): Readonly<RunNavigationFile> => {
    const path = join(directory, leaf);
    try {
      const observed = lstatSync(path);
      if (!observed.isFile() || !Number.isSafeInteger(observed.size) || observed.size < 0) {
        return Object.freeze({ role, format_hint, state: "unavailable" as const, path: null, mutable: true as const });
      }
      return Object.freeze({ role, format_hint, state: "present" as const, path, bytes_total: observed.size, mutable: true as const });
    } catch (error) {
      return Object.freeze({ role, format_hint, state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" as const : "unavailable" as const,
        path: null, mutable: true as const });
    }
  }));
}

/** Pure data decoder for frozen location packets; schema validity never grants read/publication/work authority. */
export function decodeRunDirectoryNavigation(value: unknown): Readonly<RunDirectoryNavigation> {
  const invalid = (): never => { throw new Error("Run file navigation data is invalid"); };
  const record = (value: unknown, fields: readonly string[]): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
    const descriptors = Object.getOwnPropertyDescriptors(value), result: Record<string, unknown> = {};
    for (const key of Object.keys(descriptors)) {
      if (!fields.includes(key) || !Object.hasOwn(descriptors[key], "value")) return invalid();
      result[key] = descriptors[key].value;
    }
    return result;
  };
  const string = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 4096 && Buffer.from(value).toString("utf8") === value;
  const base = record(value, ["state", "reason", "run", "run_instance_id", "directory", "content_scope", "file_inventory_scope", "files"]);
  if (base.state === "unavailable") {
    const reasons = ["session_unavailable", "session_mismatch", "session_changed", "identity_unavailable", "identity_mismatch", "observation_changed", "navigation_unavailable", "response_too_large"];
    if (Object.keys(base).length !== 2 || !reasons.includes(base.reason as string)) return invalid();
    return Object.freeze({ state: "unavailable", reason: base.reason as Extract<RunDirectoryNavigation, { state: "unavailable" }>["reason"] });
  }
  if (base.state !== "available" || Object.keys(base).length !== 7 || !string(base.run) || !string(base.run_instance_id) || !string(base.directory) ||
    base.directory !== resolve(base.directory) || base.content_scope !== "file_locations_only" ||
    base.file_inventory_scope !== "canonical_starting_locations" || !Array.isArray(base.files)) return invalid();
  const count = base.files.length;
  const slots = [NAVIGATION_SLOTS, RETAINED_CONTEXT_NAVIGATION_SLOTS, RETAINED_EXPORT_NAVIGATION_SLOTS].find(layout => layout.length === count);
  if (!slots || Object.keys(base.files).length !== slots.length) return invalid();
  const directory = base.directory, sourceFiles = base.files;
  const files = slots.map(([role, leaf, format], index): Readonly<RunNavigationFile> => {
    const descriptor = Object.getOwnPropertyDescriptor(sourceFiles, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, "value")) return invalid();
    const file = record(descriptor.value, ["role", "format_hint", "state", "path", "bytes_total", "mutable"]);
    if (file.role !== role || file.format_hint !== format || file.mutable !== true) return invalid();
    if (file.state === "present") {
      if (file.path !== join(directory, leaf) || typeof file.bytes_total !== "number" || !Number.isSafeInteger(file.bytes_total) || file.bytes_total < 0) return invalid();
      return Object.freeze({ role, format_hint: format, state: "present", path: file.path as string, bytes_total: file.bytes_total, mutable: true });
    }
    if ((file.state !== "missing" && file.state !== "unavailable") || file.path !== null || file.bytes_total !== undefined) return invalid();
    return Object.freeze({ role, format_hint: format, state: file.state, path: null, mutable: true });
  });
  const answer = Object.freeze({ state: "available" as const, content_scope: "file_locations_only" as const,
    file_inventory_scope: "canonical_starting_locations" as const, run: base.run, run_instance_id: base.run_instance_id,
    directory, files: Object.freeze(files) });
  return Buffer.byteLength(JSON.stringify(answer), "utf8") <= RUN_DELIVERY_MODEL_MAX_BYTES ? answer : invalid();
}

/** One exact current-session Run's physical starting locations; no catalog/body reads or authority recovery. */
export function readRunDirectoryNavigation(stateDir: string, expected: unknown, sessionId: string | undefined): Readonly<RunDirectoryNavigation> {
  const unavailable = (reason: Extract<RunDirectoryNavigation, { state: "unavailable" }>["reason"]): Readonly<RunDirectoryNavigation> =>
    Object.freeze({ state: "unavailable", reason });
  if (typeof sessionId !== "string" || !sessionId) return unavailable("session_unavailable");
  const owner = expected && typeof expected === "object" ? Object.getOwnPropertyDescriptor(expected, "ownerId") : undefined;
  if (!owner || !Object.hasOwn(owner, "value") || owner.value !== sessionId) return unavailable("session_mismatch");
  const identity = readRunIdentity(stateDir, expected);
  if (identity.state !== "available") return unavailable(identity.reason);
  const files = navigationFiles(identity.local_path);
  const value = Object.freeze({ state: "available" as const, content_scope: "file_locations_only" as const,
    file_inventory_scope: "canonical_starting_locations" as const, run: identity.identity.run,
    run_instance_id: identity.identity.run_instance_id, directory: identity.local_path, files });
  if (!identity.unchanged()) return unavailable("observation_changed");
  return Buffer.byteLength(JSON.stringify(value), "utf8") <= RUN_DELIVERY_MODEL_MAX_BYTES ? value : unavailable("response_too_large");
}
