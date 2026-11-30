/**
 * Async run state-directory ownership.
 * Owns: marker proof for lifecycle/retention and bounded physical directory observations.
 */

import { lstatSync, mkdirSync, readFileSync, realpathSync, type BigIntStats } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import { writeTextAtomic } from "./file-state.ts";
import { directRunSessionPaths } from "./paths.ts";
import { readJsonFileResilient } from "./state-readers.ts";

export const RUN_STATE_OWNERSHIP_FILE = ".run-state.json";

interface RunStateOwnershipMarker {
  created_at: string;
  ownership_token: string;
  run: string;
  state_dir: string;
  version: 1;
}

function markerPath(stateDir: string): string {
  return join(stateDir, RUN_STATE_OWNERSHIP_FILE);
}

function comparablePath(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSystemTempRootAlias(resolved: string, canonical: string): boolean {
  const tempRoot = resolve(tmpdir());
  const relativeStateDir = relative(tempRoot, resolved);
  if (
    relativeStateDir === ".." ||
    relativeStateDir.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) ||
    isAbsolute(relativeStateDir)
  ) {
    return false;
  }
  const canonicalTempRoot = realpathSync.native(tempRoot);
  const expectedCanonical = resolve(canonicalTempRoot, relativeStateDir);
  return comparablePath(canonical) === comparablePath(expectedCanonical);
}

function assertCanonicalDirectoryPath(resolved: string): void {
  const canonical = realpathSync.native(resolved);
  if (
    comparablePath(canonical) !== comparablePath(resolved) &&
    !isSystemTempRootAlias(resolved, canonical)
  ) {
    throw new Error(`Run state directory has an ambiguous symlink alias: ${resolved}`);
  }
}

function assertCanonicalDirectory(stateDir: string): string {
  const resolved = resolve(stateDir);
  if (lstatSync(resolved).isSymbolicLink()) {
    throw new Error(`Run state directory cannot be a symlink: ${resolved}`);
  }
  assertCanonicalDirectoryPath(resolved);
  return resolved;
}

type DirectSessionPaths = NonNullable<ReturnType<typeof directRunSessionPaths>>;
type DirectSessionDirectoryUnavailable = { readonly state: "unavailable";
  readonly reason: "session_unavailable" | "directory_unavailable" | "observation_changed" };

export type DirectRunSessionDirectoryObservation = DirectSessionDirectoryUnavailable
  | { readonly state: "observed"; readonly paths: DirectSessionPaths; unchanged(): boolean };

function selectDirectSessionPaths(root: string, ownerId: unknown): DirectSessionPaths | undefined {
  return isAbsolute(root) && resolve(root) === root ? directRunSessionPaths(root, ownerId) : undefined;
}

function directDirectoryStamp(path: string): BigIntStats {
  const stamp = lstatSync(path, { bigint: true });
  if (!stamp.isDirectory() || stamp.ino === 0n) throw new Error("Direct session directory has no usable physical identity");
  assertCanonicalDirectoryPath(path);
  return stamp;
}

// Compare physical identity only; callers separately admit the kind and any mutable file fields.
function sameDirectObject(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function observeDirectDirectoryFrames(locations: readonly string[]): (() => boolean) | undefined {
  let frames: BigIntStats[];
  try { frames = locations.map(directDirectoryStamp); } catch { return undefined; }
  let revoked = false;
  const unchanged = (): boolean => {
    if (revoked) return false;
    try {
      revoked = !locations.every((path, index) => sameDirectObject(frames[index]!, directDirectoryStamp(path)));
    } catch { revoked = true; }
    return !revoked;
  };
  return unchanged;
}

/** One existing canonical directory frame; the caller must separately anchor its parent and logical owner. */
export function observeDirectDirectoryFrame(path: string): Readonly<{ unchanged(): boolean }> | undefined {
  if (!isAbsolute(path) || resolve(path) !== path) return undefined;
  const unchanged = observeDirectDirectoryFrames([path]);
  return unchanged?.() ? Object.freeze({ unchanged }) : undefined;
}

/** Existing directory frames only. The caller must still admit its session lifetime and each selected state record. */
export function observeDirectRunSessionDirectories(root: string, ownerId: unknown): Readonly<DirectRunSessionDirectoryObservation> {
  const paths = selectDirectSessionPaths(root, ownerId);
  if (!paths) return Object.freeze({ state: "unavailable", reason: "session_unavailable" });
  const unchanged = observeDirectDirectoryFrames([root, paths.directory]);
  if (!unchanged) return Object.freeze({ state: "unavailable", reason: "directory_unavailable" });
  if (!unchanged()) return Object.freeze({ state: "unavailable", reason: "observation_changed" });
  return Object.freeze({ state: "observed", paths, unchanged });
}

type DirectRunSessionVacancy = DirectSessionDirectoryUnavailable | { readonly state: "occupied" }
  | { readonly state: "absent"; readonly paths: DirectSessionPaths; unchanged(): boolean };

/** Observe only a vacant immediate slot in one retained root. Not an SDK admission, reservation or mkdir receipt. */
export function observeDirectRunSessionVacancy(root: string, ownerId: unknown): Readonly<DirectRunSessionVacancy> {
  const paths = selectDirectSessionPaths(root, ownerId);
  if (!paths) return Object.freeze({ state: "unavailable", reason: "session_unavailable" });
  const parent = observeDirectDirectoryFrame(root);
  if (!parent) return Object.freeze({ state: "unavailable", reason: "directory_unavailable" });
  const slotState = () => {
    try { lstatSync(paths.directory); return "occupied" as const; }
    catch (error) { return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "absent" as const : "unavailable" as const; }
  };
  const state = slotState();
  if (!parent.unchanged()) return Object.freeze({ state: "unavailable", reason: "observation_changed" });
  if (state === "occupied") return Object.freeze({ state });
  if (state === "unavailable") return Object.freeze({ state, reason: "directory_unavailable" });
  let revoked = false;
  const unchanged = () => {
    if (!revoked) revoked = !(parent.unchanged() && slotState() === "absent" && parent.unchanged());
    return !revoked;
  };
  return Object.freeze({ state, paths, unchanged });
}

function readMarker(stateDir: string, maxBytes?: number): RunStateOwnershipMarker | undefined {
  try {
    const path = markerPath(stateDir);
    if (!lstatSync(path).isFile()) return undefined;
    const value = maxBytes === undefined
      ? JSON.parse(readFileSync(path, "utf8")) as Partial<RunStateOwnershipMarker>
      : readJsonFileResilient<Partial<RunStateOwnershipMarker> | undefined>(path, undefined, { maxBytes, strictUtf8: true }).value;
    if (
      !value || value.version !== 1 ||
      typeof value.run !== "string" ||
      typeof value.state_dir !== "string" ||
      typeof value.ownership_token !== "string" ||
      !value.ownership_token
    ) {
      return undefined;
    }
    return value as RunStateOwnershipMarker;
  } catch {
    return undefined;
  }
}

function assertMarkerMatches(
  marker: RunStateOwnershipMarker | undefined,
  stateDir: string,
  run: string,
): RunStateOwnershipMarker {
  if (!marker) {
    throw new Error(`Run state ownership marker is missing or invalid: ${stateDir}`);
  }
  if (marker.state_dir !== stateDir || marker.run !== run) {
    throw new Error(`Run state ownership marker does not match run ${run}: ${stateDir}`);
  }
  return marker;
}

function createRunStateMarker(stateDir: string, run: string): RunStateOwnershipMarker {
  return { created_at: new Date().toISOString(), ownership_token: randomUUID(), run, state_dir: stateDir, version: 1 };
}

/** Exclusive fresh child claim for an already-observed session parent, under the caller's lifecycle lock. */
export function claimFreshDirectRunDirectory(stateDir: string, run: string, assertSession: () => void): () => boolean {
  assertSession();
  mkdirSync(stateDir);
  const assertDirectory = directDirectoryAssertion(stateDir, assertSession);
  const expected = createRunStateMarker(stateDir, run);
  const content = `${JSON.stringify(expected, null, 2)}\n`;
  assertDirectory();
  writeTextAtomic(markerPath(stateDir), content, { createParent: false, exclusive: true, onBeforeReplace: assertDirectory });
  const unchanged = directMarkerObservation(stateDir, assertDirectory);
  const observed = assertMarkerMatches(readMarker(stateDir, Buffer.byteLength(content)), stateDir, run);
  if (observed.ownership_token !== expected.ownership_token) throw new Error("Fresh flat Run ownership changed during claim");
  if (!unchanged()) throw new Error("Fresh flat Run directory changed during claim");
  return unchanged;
}

/** Observe an existing owned directory and marker without writing or admitting lifecycle effects. */
export function observeOwnedRunStateDirectory(stateDir: string, run: string, assertSession: () => void): () => boolean {
  assertSession();
  const assertDirectory = directDirectoryAssertion(stateDir, assertSession);
  const unchanged = directMarkerObservation(stateDir, assertDirectory);
  assertMarkerMatches(readMarker(stateDir), stateDir, run);
  if (!unchanged()) throw new Error("Flat Run directory changed during claim");
  return unchanged;
}

function directDirectoryAssertion(stateDir: string, assertSession: () => void): () => void {
  const directory = directDirectoryStamp(stateDir);
  return () => {
    assertSession();
    if (!sameDirectObject(directDirectoryStamp(stateDir), directory)) {
      throw new Error("Flat Run directory changed during claim");
    }
  };
}

function directMarkerObservation(stateDir: string, assertDirectory: () => void): () => boolean {
  const marker = lstatSync(markerPath(stateDir), { bigint: true });
  return () => {
    try {
      assertDirectory();
      const evidence = lstatSync(markerPath(stateDir), { bigint: true });
      return evidence.isFile() && evidence.ino !== 0n && sameDirectObject(evidence, marker) &&
        evidence.size === marker.size && evidence.ctimeNs === marker.ctimeNs && evidence.mtimeNs === marker.mtimeNs;
    } catch { return false; }
  };
}

/** Read only the public marker identity, never its private ownership token. */
export function readOwnedRunStateDirectory(
  stateDir: string,
  options: { maxBytes?: number } = {},
): { run: string; stateDir: string } {
  if (options.maxBytes !== undefined && (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 0)) {
    throw new Error("Run state ownership read budget must be a nonnegative safe integer.");
  }
  const canonical = assertCanonicalDirectory(stateDir);
  const marker = readMarker(canonical, options.maxBytes);
  const checked = assertMarkerMatches(marker, canonical, marker?.run ?? "");
  return { run: checked.run, stateDir: canonical };
}

export function assertOwnedRunStateDirectory(
  stateDir: string,
  run: string,
): string {
  const canonical = assertCanonicalDirectory(stateDir);
  assertMarkerMatches(readMarker(canonical), canonical, run);
  return canonical;
}
