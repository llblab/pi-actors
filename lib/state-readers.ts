/**
 * Resilient state readers.
 * Zones: file-backed actor state, JSON/JSONL diagnostics, inspect safety
 * Owns best-effort JSON and JSONL parsing helpers for operator-facing state reads.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  type BigIntStats,
} from "node:fs";

export interface StateReadDiagnostic {
  line?: number;
  message: string;
  path: string;
}

export interface JsonReadResult<T> {
  diagnostics: StateReadDiagnostic[];
  value: T;
}

export interface JsonlReadResult<T> {
  diagnostics: StateReadDiagnostic[];
  records: T[];
  truncated?: boolean;
}

export interface JsonlReadOptions {
  maxBytes?: number;
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function diagnosticMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sameRegularFile(before: BigIntStats, current: BigIntStats, requireSingleLink = false): boolean {
  return current.isFile() && (!requireSingleLink || current.nlink === 1n) &&
    before.dev === current.dev && before.ino === current.ino && before.birthtimeNs === current.birthtimeNs &&
    before.size === current.size && before.mtimeNs === current.mtimeNs && before.ctimeNs === current.ctimeNs;
}

function readFileCapped<T>(path: string, maxBytes: number, strict: boolean, decode: (bytes: Buffer) => T,
  expected?: { stamp: BigIntStats; requireSingleLink?: true }): T {
  const limit = Math.max(0, Math.floor(maxBytes));
  const fd = openSync(path, strict ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) : "r");
  try {
    const opened = expected === undefined ? fstatSync(fd) : fstatSync(fd, { bigint: true });
    if (expected && !sameRegularFile(expected.stamp, opened as BigIntStats, expected.requireSingleLink)) throw new Error("State file changed during observation");
    if (strict && !opened.isFile()) throw new Error("bounded strict read requires a regular file");
    const size = Number(opened.size);
    if (size > limit) {
      throw Object.assign(
        new Error(`file exceeds bounded read limit (${size} > ${limit} bytes)`),
        { code: "EFBIG" },
      );
    }
    const content = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const bytesRead = readSync(fd, content, offset, size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (strict && offset !== size) throw new Error("file ended before its bounded strict read completed");
    if (expected && (!sameRegularFile(expected.stamp, fstatSync(fd, { bigint: true }), expected.requireSingleLink) ||
        !sameRegularFile(expected.stamp, lstatSync(path, { bigint: true }), expected.requireSingleLink))) {
      throw new Error("State file changed during observation");
    }
    return decode(content.subarray(0, offset));
  } finally {
    closeSync(fd);
  }
}

function strictUtf8Text(bytes: Buffer): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function readTextFileCapped(path: string, maxBytes: number | undefined, strictUtf8 = false): string {
  if (maxBytes === undefined) return strictUtf8 ? new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)) : readFileSync(path, "utf8");
  return readFileCapped(path, maxBytes, strictUtf8, strictUtf8 ? strictUtf8Text : bytes => bytes.toString("utf8"));
}

function observeStateLeaf<T>(path: string, maxBytes: number, before: BigIntStats, decode: (bytes: Buffer) => T, requireSingleLink?: true) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || !before.isFile() || before.ino === 0n || before.size > BigInt(maxBytes) ||
      (requireSingleLink && before.nlink !== 1n)) {
    throw new Error("State file is not a bounded regular file");
  }
  const value = readFileCapped(path, maxBytes, true, decode, { stamp: before, requireSingleLink });
  const unchanged = () => {
    try { return sameRegularFile(before, lstatSync(path, { bigint: true }), requireSingleLink); }
    catch { return false; }
  };
  return { value, unchanged };
}

/** A bounded leaf observation, not its owner or parents. */
export function observeStateJson(path: string, maxBytes: number, options: { requireSingleLink?: true } = {}):
  Readonly<{ value: unknown; unchanged(): boolean }> {
  const { value, unchanged } = observeStateLeaf(path, maxBytes, lstatSync(path, { bigint: true }), strictUtf8Text, options.requireSingleLink);
  return Object.freeze({ value: JSON.parse(value) as unknown, unchanged });
}

type OptionalStateObservation<T> = Readonly<({ state: "absent" } | { state: "observed"; value: T; bytes: number }) & { unchanged(): boolean }>;

function observeOptionalState<T>(path: string, maxBytes: number, decode: (text: string) => T): OptionalStateObservation<T> {
  let before;
  try { before = lstatSync(path, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    const unchanged = () => {
      try { lstatSync(path, { bigint: true }); return false; }
      catch (error) { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }
    };
    return Object.freeze({ state: "absent", unchanged });
  }
  const { value, unchanged } = observeStateLeaf(path, maxBytes, before, strictUtf8Text, true);
  return Object.freeze({ state: "observed", value: decode(value), bytes: Number(before.size), unchanged });
}

/** Checked single-link observation, including first-lstat absence. Caller owns parent/lifetime fences. */
export function observeOptionalStateJson(path: string, maxBytes: number): OptionalStateObservation<unknown> {
  return observeOptionalState(path, maxBytes, JSON.parse as (text: string) => unknown);
}

/** Same leaf contract as JSON; malformed lines remain explicit selected diagnostics. */
export function observeOptionalStateJsonl(path: string, maxBytes: number): OptionalStateObservation<JsonlReadResult<unknown>> {
  return observeOptionalState(path, maxBytes, text => decodeJsonl(path, text));
}

export function readJsonFileResilient<T>(
  path: string,
  fallback: T,
  options: { maxBytes?: number; strictUtf8?: boolean } = {},
): JsonReadResult<T> {
  try {
    return {
      diagnostics: [],
      value: JSON.parse(readTextFileCapped(path, options.maxBytes, options.strictUtf8)) as T,
    };
  } catch (error) {
    if (isEnoent(error)) return { diagnostics: [], value: fallback };
    return {
      diagnostics: [
        {
          message: diagnosticMessage(error),
          path,
        },
      ],
      value: fallback,
    };
  }
}

function decodeJsonl<T>(path: string, text: string): JsonlReadResult<T> {
  const records: T[] = [];
  const diagnostics: StateReadDiagnostic[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line) as T); }
    catch (error) { diagnostics.push({ line: index + 1, message: diagnosticMessage(error), path }); }
  }
  return { diagnostics, records };
}

export function readJsonlFileResilient<T>(
  path: string,
  options: JsonlReadOptions = {},
): JsonlReadResult<T> {
  try {
    return decodeJsonl(path, readTextFileCapped(path, options.maxBytes));
  } catch (error) {
    if (isEnoent(error)) return { diagnostics: [], records: [] };
    return {
      diagnostics: [
        {
          message: diagnosticMessage(error),
          path,
        },
      ],
      records: [],
      ...((error as NodeJS.ErrnoException).code === "EFBIG"
        ? { truncated: true }
        : {}),
    };
  }
}
