/**
 * Generation-bound Run outcome and output.
 * Owns: canonical result classification, the descriptor of a Run's own output file, its binding schemas and the
 * checked read that fills a completion with a prefix of that file.
 * Excludes: lock acquisition, result publication, signals, exit proof and delivery.
 */

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { RUN_STREAM_SOURCE_MAX_BYTES } from "./execution-files.ts";
import { COMPACT_PREVIEW_CHARS, RUN_COMPLETION_MODEL_MAX_BYTES, RUN_DELIVERY_MODEL_MAX_BYTES, RUN_RECORD_READ_MAX_BYTES } from "./limits.ts";
import { readRunIdentity, type RunRecordIdentity } from "./runs-identity.ts";
import { observeOptionalStateJson, readJsonFileResilient } from "./state-readers.ts";

export const RUN_PRIMARY_TEXT_PROTOCOL = "run-primary-text-v1";
/** The Run's published output and error files, relative to its Run directory. */
export const RUN_PRIMARY_SOURCE_FILE = "stdout.txt";
export const RUN_ERROR_SOURCE_FILE = "stderr.txt";
function isPrimarySource(stateDir: string, path: string): boolean {
  return path === join(stateDir, RUN_PRIMARY_SOURCE_FILE) || path === join(stateDir, RUN_ERROR_SOURCE_FILE);
}

export interface RunPrimaryTextOutput {
  readonly text_basis?: "actor_response";
  readonly upstream_truncated?: boolean;
  readonly source: { readonly path: string; readonly run_instance_id: string; readonly sha256: string };
  readonly bytes_total: number;
  readonly shown_bytes: { readonly start: number; readonly end: number };
  readonly chars_total: number;
  readonly chars_shown: number;
  readonly chars_omitted: number;
  readonly preview: string;
  readonly truncated: boolean;
  readonly redacted: boolean;
}
/** Completion-only admitted source text; this data is not an independent publication or read grant. */
export interface RunCompletionText {
  readonly text: string;
  readonly shown_bytes: Readonly<{ start: number; end: number }>;
}

/** Prefix presentation only; preserve Unicode scalars and never split an admitted CRLF. */
export function projectRunCompletionText(text: string, maxBytes: number): Readonly<RunCompletionText> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > RUN_COMPLETION_MODEL_MAX_BYTES ||
      Buffer.from(text).toString("utf8") !== text) throw new Error("Completion text prefix is invalid.");
  const bytes = Buffer.from(text); let end = Math.min(bytes.length, maxBytes);
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  if (end < bytes.length && bytes[end - 1] === 13 && bytes[end] === 10) end--;
  return Object.freeze({ text: bytes.subarray(0, end).toString("utf8"), shown_bytes: Object.freeze({ start: 0, end }) });
}

export function decodeRunCompletionText(primary: Readonly<RunPrimaryTextBinding> | undefined, value: unknown): Readonly<RunCompletionText> {
  const data = primaryData(value), range = primaryData(data?.shown_bytes), output = primary?.output;
  if (!data || Object.keys(data).some(key => key !== "text" && key !== "shown_bytes") || !range ||
      Object.keys(range).some(key => key !== "start" && key !== "end") || !output || typeof data.text !== "string" ||
      range.start !== 0 || !Number.isSafeInteger(range.end) || Number(range.end) < 0 ||
      Number(range.end) > Math.min(output.bytes_total, RUN_COMPLETION_MODEL_MAX_BYTES) ||
      Buffer.byteLength(data.text) !== range.end || Buffer.from(data.text).toString("utf8") !== data.text ||
      [...data.text].length > output.chars_total ||
      (range.end === output.bytes_total && (createHash("sha256").update(data.text).digest("hex") !== output.source.sha256 ||
        [...data.text].length !== output.chars_total))) throw new Error("Completion source text is invalid.");
  const end = Math.min(Number(range.end), output.shown_bytes.end), start = output.shown_bytes.start;
  if (end > start && !Buffer.from(data.text).subarray(start, end).equals(Buffer.from(output.preview).subarray(0, end - start))) {
    throw new Error("Completion source text does not match its recorded preview.");
  }
  return Object.freeze({ text: data.text, shown_bytes: Object.freeze({ start: 0, end: Number(range.end) }) });
}

export type RunPrimaryTextBinding =
  | { readonly output: Readonly<RunPrimaryTextOutput> }
  | { readonly output: null; readonly output_unavailable: string };

function primaryData(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Object.values(descriptors).every(field => Object.hasOwn(field, "value"))
    ? Object.fromEntries(Object.entries(descriptors).map(([key, field]) => [key, field.value])) : undefined;
}

/** Curated JSON-data schema only; neither decoding nor a protocol marker admits a body, producer or work. */
export function decodeRunPrimaryTextBinding(stateDir: string, generation: string, value: unknown): Readonly<RunPrimaryTextBinding> {
  const input = primaryData(value);
  if (input?.output === null && typeof input.output_unavailable === "string" && /^[a-z_]{1,80}$/.exec(input.output_unavailable)?.[0] === input.output_unavailable) {
    return Object.freeze({ output: null, output_unavailable: input.output_unavailable });
  }
  const output = primaryData(input?.output);
  if (!output || typeof output !== "object") throw new Error("Run primary text binding is invalid.");
  const source = primaryData(output.source); const range = primaryData(output.shown_bytes);
  const { preview, bytes_total: bytes, chars_total: total, chars_shown: shown, chars_omitted: omitted } = output;
  if ((output.text_basis !== undefined && output.text_basis !== "actor_response") ||
    (output.text_basis === "actor_response" ? typeof output.upstream_truncated !== "boolean" : output.upstream_truncated !== undefined) ||
    !source || typeof source.path !== "string" || !isAbsolute(source.path) || resolve(source.path) !== source.path ||
    !isPrimarySource(stateDir, source.path) || source.run_instance_id !== generation ||
    typeof source.sha256 !== "string" || source.sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(source.sha256) || !range ||
    ![bytes, total, shown, omitted, range.start, range.end].every(number => typeof number === "number" && Number.isSafeInteger(number) && number >= 0) ||
    Number(range.start) > Number(range.end) || Number(range.end) > Number(bytes) || typeof preview !== "string" || Buffer.byteLength(preview) !== Number(range.end) - Number(range.start) ||
    Buffer.from(preview).toString("utf8") !== preview || [...preview].length !== shown || Number(shown) + Number(omitted) !== total || Number(total) > Number(bytes) || typeof output.redacted !== "boolean" || output.truncated !== (Number(omitted) > 0)) {
    throw new Error("Run primary text binding is invalid.");
  }
  const binding = { output: { ...(output.text_basis === "actor_response" ? { text_basis: "actor_response" as const, upstream_truncated: output.upstream_truncated as boolean } : {}),
    source: Object.freeze({ path: source.path, run_instance_id: generation, sha256: source.sha256 }),
    bytes_total: Number(bytes), shown_bytes: Object.freeze({ start: Number(range.start), end: Number(range.end) }), chars_total: Number(total), chars_shown: Number(shown), chars_omitted: Number(omitted),
    preview, truncated: output.truncated, redacted: output.redacted } };
  if (Buffer.byteLength(JSON.stringify(binding)) > RUN_DELIVERY_MODEL_MAX_BYTES) throw new Error("Run primary text binding is too large.");
  return Object.freeze({ output: Object.freeze(binding.output) });
}

export const RUN_OUTCOME_PROTOCOL = "run-outcome-v1" as const;


function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isSafeInteger(time) && new Date(time).toISOString() === value;
}

export type RunNaturalOutcomeReading =
  | { state: "absent" | "invalid" }
  | { state: "accepted"; status: "done" | "failed" };

export interface RunNaturalOutcomeSnapshot {
  readonly result: Record<string, unknown> | undefined;
  readonly outcome: RunNaturalOutcomeReading;
}

function classifyNaturalOutcome(result: Record<string, unknown>, meta: Record<string, unknown>): RunNaturalOutcomeReading {
  if (typeof meta.run_instance_id !== "string" || !meta.run_instance_id || !Object.hasOwn(result, "code") ||
    result.run_instance_id !== meta.run_instance_id || !Number.isSafeInteger(result.code) ||
    !isCanonicalTimestamp(result.completedAt)) return { state: "invalid" };
  if (result.terminal_acceptance !== "natural") return { state: "invalid" };
  return { state: "accepted", status: result.code === 0 ? "done" : "failed" };
}

/** Select a natural status from the caller's already observed result; never reopen the source. */
export function classifyObservedNaturalStatus(meta: Record<string, unknown>, result: unknown): "done" | "failed" | undefined {
  if (meta.outcome_protocol !== RUN_OUTCOME_PROTOCOL || !result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const outcome = classifyNaturalOutcome(result as Record<string, unknown>, meta);
  return outcome.state === "accepted" ? outcome.status : undefined;
}

type BoundRunResult =
  | { state: "absent"; unchanged(): boolean }
  | { state: "unavailable" }
  | { state: "observed"; result: Record<string, unknown> | undefined; unchanged(): boolean };

/** Checked result for internal status/metadata readers. Retain the leaf fence even when its value is not bound. */
export function observeBoundRunResult(stateDir: string, runInstanceId: string, maxBytes: number): Readonly<BoundRunResult> {
  try {
    const source = observeOptionalStateJson(join(stateDir, "result.json"), maxBytes);
    if (source.state === "absent") return source;
    const value = source.value;
    const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    return Object.freeze({ state: "observed", result: record?.run_instance_id === runInstanceId ? record : undefined, unchanged: source.unchanged });
  } catch { return { state: "unavailable" }; }
}

export type RunOutcomeMetadata = Readonly<{ code: number; recorded_at: string; terminal_status: "done" | "failed" }>;

type RunOutcomeMetadataObservation =
  | { state: "absent"; unchanged(): boolean }
  | { state: "unavailable" }
  | { state: "observed"; outcome: RunOutcomeMetadata; unchanged(): boolean };

/** Fixed checked result leaf. The caller must fence the original directory and owner; no raw result fields escape. */
export function observeRunOutcomeMetadata(stateDir: string, runInstanceId: string, maxBytes: number): Readonly<RunOutcomeMetadataObservation> {
  try {
    const source = observeBoundRunResult(stateDir, runInstanceId, maxBytes);
    if (source.state !== "observed") return source;
    const { result } = source;
    if (!result || !source.unchanged()) return { state: "unavailable" };
    const classification = classifyNaturalOutcome(result, { run_instance_id: runInstanceId });
    if (classification.state !== "accepted") return { state: "unavailable" };
    const outcome: RunOutcomeMetadata = Object.freeze({ code: result.code as number, recorded_at: result.completedAt as string,
      terminal_status: classification.status });
    return Object.freeze({ state: "observed", outcome, unchanged: source.unchanged });
  } catch { return { state: "unavailable" }; }
}

function readResultJson(path: string): unknown {
  const read = readJsonFileResilient<unknown>(path, undefined);
  return read.diagnostics.length ? undefined : read.value;
}

/** Read one regular-file result snapshot for both precedence and rendering; data never grants work/stop authority. */
export function readRunNaturalOutcomeSnapshot(
  stateDir: string,
  meta: Record<string, unknown>,
  readResult: (path: string) => unknown = readResultJson,
): Readonly<RunNaturalOutcomeSnapshot> {
  const path = join(stateDir, "result.json");
  try {
    if (!lstatSync(path).isFile()) return Object.freeze<RunNaturalOutcomeSnapshot>({ result: undefined, outcome: { state: "invalid" } });
  } catch (error) {
    return Object.freeze<RunNaturalOutcomeSnapshot>({ result: undefined,
      outcome: { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "invalid" } });
  }
  const value = readResult(path);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return Object.freeze<RunNaturalOutcomeSnapshot>({ result: undefined, outcome: { state: "invalid" } });
  }
  const result = value as Record<string, unknown>;
  return Object.freeze({ result, outcome: classifyNaturalOutcome(result, meta) });
}

/** Result bodies remain in their existing canonical file; this is admission, not a second store. */
export function readRunNaturalOutcome(
  stateDir: string,
  meta: Record<string, unknown>,
): RunNaturalOutcomeReading {
  return readRunNaturalOutcomeSnapshot(stateDir, meta).outcome;
}

type OutputRefusal = "response_too_large" | "output_not_text" | "source_unavailable" | "source_changed";
class OutputUnreadable extends Error {
  readonly reason: OutputRefusal;
  constructor(reason: OutputRefusal) { super(reason); this.reason = reason; }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return right.isFile() && left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

/** The whole bounded regular file as strict UTF-8, with the stamp it was read from. */
function readOutputText(path: string): { text: string; stamp: BigIntStats } {
  const stamp = lstatSync(path, { bigint: true });
  if (!stamp.isFile()) throw new OutputUnreadable("source_unavailable");
  if (stamp.size > BigInt(RUN_STREAM_SOURCE_MAX_BYTES)) throw new OutputUnreadable("response_too_large");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameFile(stamp, fstatSync(fd, { bigint: true }))) throw new OutputUnreadable("source_changed");
    const bytes = Buffer.alloc(Number(stamp.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new OutputUnreadable("source_changed");
      offset += count;
    }
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { throw new OutputUnreadable("output_not_text"); }
    if (!sameFile(stamp, fstatSync(fd, { bigint: true })) || !sameFile(stamp, lstatSync(path, { bigint: true }))) {
      throw new OutputUnreadable("source_changed");
    }
    return { text, stamp };
  } finally { closeSync(fd); }
}

const characters = (text: string): number => { let total = 0; for (const _point of text) total++; return total; };
const unavailable = (reason: string): Readonly<RunPrimaryTextBinding> => Object.freeze({ output: null, output_unavailable: reason });

/**
 * Describe an output file exactly as it is on disk: nothing is rewritten or masked, so a completion prefix and
 * its continuation line refer to the same bytes the reader opens.
 */
export function describeRunOutput(
  path: string,
  generation: string,
  response?: Readonly<{ upstream_truncated: boolean }>,
): Readonly<RunPrimaryTextBinding> {
  let text: string;
  try { text = readOutputText(path).text; }
  catch (error) {
    // An absent file is an empty stream: the runner keeps no empty output files.
    return unavailable(error instanceof OutputUnreadable ? error.reason
      : (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "no_primary_text" : "source_unavailable");
  }
  if (!text) return unavailable("no_primary_text");
  let preview = "", shown = 0, total = 0;
  for (const point of text) {
    total++;
    if (shown < COMPACT_PREVIEW_CHARS) { preview += point; shown++; }
  }
  return Object.freeze({ output: Object.freeze({
    source: Object.freeze({ path, run_instance_id: generation, sha256: createHash("sha256").update(text).digest("hex") }),
    bytes_total: Buffer.byteLength(text), shown_bytes: Object.freeze({ start: 0, end: Buffer.byteLength(preview) }),
    chars_total: total, chars_shown: shown, chars_omitted: total - shown, preview, truncated: shown < total, redacted: false,
    ...(response ? { text_basis: "actor_response" as const, upstream_truncated: response.upstream_truncated } : {}),
  }) });
}

export type RunCompletionOutputReading =
  | { readonly state: "available"; readonly output: Readonly<RunPrimaryTextOutput>;
      readonly original_output: Readonly<RunPrimaryTextOutput>; readonly unchanged: () => boolean }
  | { readonly state: "unavailable"; readonly reason: string; readonly output_unavailable?: string };

/**
 * Eligible completion only: the canonical result's own binding, verified against the file it names. `output`
 * carries the bounded prefix selected from that same verified read; `original_output` is the recorded binding.
 */
export function readRunCompletionOutput(
  stateDir: string,
  expected: Readonly<RunRecordIdentity>,
): Readonly<RunCompletionOutputReading> {
  const refused = (reason: string, saved?: string): Readonly<RunCompletionOutputReading> =>
    Object.freeze({ state: "unavailable", reason, ...(saved === undefined ? {} : { output_unavailable: saved }) });
  const owner = readRunIdentity(stateDir, expected);
  if (owner.state !== "available") return refused(owner.reason);
  try {
    const root = owner.local_path, metaPath = join(root, "run.json"), resultPath = join(root, "result.json");
    const metaStamp = lstatSync(metaPath, { bigint: true }), resultStamp = lstatSync(resultPath, { bigint: true });
    const read = (path: string) => {
      const reading = readJsonFileResilient<Record<string, unknown> | undefined>(path, undefined,
        { maxBytes: RUN_RECORD_READ_MAX_BYTES, strictUtf8: true });
      return reading.diagnostics.length ? undefined : reading.value;
    };
    const meta = read(metaPath);
    if (!meta) return refused("publication_unavailable");
    const snapshot = readRunNaturalOutcomeSnapshot(root, meta, read);
    const { result, outcome } = snapshot;
    if (!result || outcome.state !== "accepted") return refused("result_unavailable");
    if (result.primary_text_protocol !== RUN_PRIMARY_TEXT_PROTOCOL) return refused("publication_unavailable");
    let binding: Readonly<RunPrimaryTextBinding>;
    try { binding = decodeRunPrimaryTextBinding(root, owner.identity.run_instance_id, result); }
    catch { return refused("binding_invalid"); }
    if (!binding.output) return refused("output_unavailable", binding.output_unavailable);
    const output = binding.output;
    const source = readOutputText(output.source.path), bytes = Buffer.from(source.text);
    // A byte offset must not split a scalar value.
    const boundary = (offset: number) => offset <= bytes.length && (offset === bytes.length || (bytes[offset]! & 0xc0) !== 0x80);
    const recorded = output.shown_bytes;
    if (bytes.length !== output.bytes_total || characters(source.text) !== output.chars_total ||
      createHash("sha256").update(bytes).digest("hex") !== output.source.sha256 || !boundary(recorded.start) || !boundary(recorded.end) ||
      bytes.subarray(recorded.start, recorded.end).toString("utf8") !== output.preview) return refused("source_invalid");
    const unchanged = (): boolean => {
      try {
        return owner.unchanged() && sameFile(metaStamp, lstatSync(metaPath, { bigint: true })) &&
          sameFile(resultStamp, lstatSync(resultPath, { bigint: true })) &&
          sameFile(source.stamp, lstatSync(output.source.path, { bigint: true }));
      } catch { return false; }
    };
    let end = Math.min(bytes.length, RUN_COMPLETION_MODEL_MAX_BYTES);
    while (!boundary(end)) end--;
    // Never leave half of a CRLF at the cut.
    if (end < bytes.length && bytes[end - 1] === 13 && bytes[end] === 10) end--;
    const preview = bytes.subarray(0, end).toString("utf8"), shown = characters(preview);
    const selected = Object.freeze({ ...output, shown_bytes: Object.freeze({ start: 0, end }), preview, chars_shown: shown,
      chars_omitted: output.chars_total - shown, truncated: shown < output.chars_total });
    if (!unchanged()) return refused("observation_changed");
    return Object.freeze({ state: "available",
      output: selected, original_output: output, unchanged });
  } catch (error) {
    return refused(error instanceof OutputUnreadable ? error.reason : "source_unavailable");
  }
}
