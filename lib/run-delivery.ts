/**
 * Coordinator delivery persistence.
 * Zones: owner-scoped completion batches and urgent steers, delivery phase fencing, bounded receipts
 * Owns immutable member snapshots, the completion card and its bounded projections; excludes logical-session admission, Run discovery, primary authorization and Pi scheduling.
 */

import { createHash, randomUUID } from "node:crypto";
import { types as utilTypes } from "node:util";
import { parseDocument } from "yaml";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";

import { withFileMutationLock, writeTextAtomic } from "./file-state.ts";
import * as Limits from "./limits.ts";
import { decodeRunDirectoryNavigation, type RunDirectoryNavigation, type RunNavigationFile } from "./runs-index.ts";
import { renderCompletionCoreV1Metadata } from "./tools-response.ts";
import { decodeRunCompletionText, projectRunCompletionText, type RunCompletionText, decodeRunPrimaryTextBinding, type RunPrimaryTextBinding, type RunPrimaryTextOutput } from "./runs-outcomes.ts";
import { directRunSessionPaths, directRunSessionSupportPaths, isDirectRunSessionKey } from "./paths.ts";
import { isDirectRunName, RUN_NAME_MAX_LENGTH } from "./runs-naming.ts";
import { observeDirectRunSessionDirectories } from "./runs-ownership.ts";
import { observeOptionalStateJson, observeStateJson } from "./state-readers.ts";

export type RunCompletionDeliveryStatus = "done" | "failed" | "killed" | "exited";
export type RunDeliveryPhase = "pending" | "queued" | "presented";

export interface RunCompletionBatchMember {
  artifacts?: Record<string, string>;
  /** Exit code of a Run that did not finish successfully. */
  exit_code?: number;
  /** Declared artifacts left out of `artifacts`. */
  artifacts_omitted?: number;
  output?: string;
  primary_text?: Readonly<RunPrimaryTextBinding>;
  completion_text?: Readonly<RunCompletionText>;
  run: string;
  run_instance_id: string;
  state_dir: string;
  status: RunCompletionDeliveryStatus;
  summary: string;
  terminal_at: string;
}

export interface RunCompletionInventorySource {
  readonly path: string;
  readonly sha256: string;
  readonly bytes_total: number;
  readonly members_total: number;
}

export interface RunCompletionFileNavigation {
  readonly member_index: number;
  readonly locations: Readonly<RunDirectoryNavigation>;
}

export interface RunCompletionBatch {
  attempts?: number;
  readonly file_navigation?: readonly Readonly<RunCompletionFileNavigation>[];
  /** Captured display choices; absence preserves the bytes of older pending cards. */
  readonly compact_artifact_names?: true;
  readonly stream_files_first?: true;
  readonly text_budget?: number;
  readonly inventory_source?: Readonly<RunCompletionInventorySource>;
  batch_id: string;
  created_at: string;
  last_error?: string;
  last_failed_at?: string;
  members: readonly RunCompletionBatchMember[];
  phase: RunDeliveryPhase;
  presented_at?: string;
  queued_at?: string;
}

export interface RunSteerEnvelope {
  attempts?: number;
  content: string;
  created_at: string;
  event_id: string;
  kind: string;
  last_error?: string;
  last_failed_at?: string;
  level: "info" | "warning" | "error";
  occurred_at: string;
  phase: RunDeliveryPhase;
  presented_at?: string;
  queued_at?: string;
  run: string;
  run_instance_id: string;
  state_dir: string;
  steer_id: string;
}

export interface RunDeliveryReceipt {
  delivery_id: string;
  kind: "completion_batch" | "urgent_steer";
  presented_at: string;
}

export interface RunDeliveryJournal {
  completion_batch?: RunCompletionBatch;
  owner_id: string;
  receipts: RunDeliveryReceipt[];
  schema: "run-delivery-v1";
  steers: RunSteerEnvelope[];
}

export interface AdmitRunCompletionBatchInput {
  batchId?: string;
  fileNavigation?: readonly Readonly<RunCompletionFileNavigation>[];
  members: readonly RunCompletionBatchMember[];
  now?: Date;
  ownerId: string;
  tempDir: string;
}

export interface RunDeliveryTransitionInput {
  batchId: string;
  now?: Date;
  ownerId: string;
  tempDir: string;
}

export interface AdmitRunSteerEnvelopeInput {
  content: string;
  eventId: string;
  kind: string;
  level: "info" | "warning" | "error";
  now?: Date;
  occurredAt: string;
  ownerId: string;
  run: string;
  runInstanceId: string;
  stateDir: string;
  steerId?: string;
  tempDir: string;
}

export interface RunSteerTransitionInput {
  now?: Date;
  ownerId: string;
  steerId: string;
  tempDir: string;
}

const RUN_DELIVERY_SCHEMA = "run-delivery-v1";
const MEMBER_FIELDS = new Set([
  "artifacts",
  "output",
  "primary_text",
  "completion_text",
  "exit_code",
  "artifacts_omitted",
  "run",
  "run_instance_id",
  "state_dir",
  "status",
  "summary",
  "terminal_at",
]);
const BATCH_FIELDS = new Set([
  "attempts",
  "file_navigation",
  "compact_artifact_names",
  "stream_files_first",
  "text_budget",
  "inventory_source",
  "batch_id",
  "created_at",
  "last_error",
  "last_failed_at",
  "members",
  "phase",
  "presented_at",
  "queued_at",
]);
const JOURNAL_FIELDS = new Set([
  "completion_batch",
  "owner_id",
  "receipts",
  "schema",
  "steers",
]);
const RECEIPT_FIELDS = new Set([
  "delivery_id",
  "kind",
  "presented_at",
]);
const STEER_FIELDS = new Set([
  "attempts",
  "content",
  "created_at",
  "event_id",
  "kind",
  "last_error",
  "last_failed_at",
  "level",
  "occurred_at",
  "phase",
  "presented_at",
  "queued_at",
  "run",
  "run_instance_id",
  "state_dir",
  "steer_id",
]);

/** Pure whole-capture arithmetic, not a reservation; commit with the packet under its owner lock. */
function assertExactFields(
  value: Record<string, unknown>,
  fields: Set<string>,
  label: string,
): void {
  const unknown = Object.keys(value).find((key) => !fields.has(key));
  if (unknown) throw new Error(`${label} has unknown field: ${unknown}`);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function boundedString(
  value: unknown,
  label: string,
  maxLength: number,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (value.length > maxLength) {
    throw new Error(`${label} exceeds ${maxLength} characters`);
  }
  return value;
}

function timestamp(value: unknown, label: string): string {
  const text = boundedString(value, label, 64);
  if (Number.isNaN(Date.parse(text))) throw new Error(`${label} must be a timestamp`);
  return text;
}

function completionStatus(value: unknown): RunCompletionDeliveryStatus {
  if (value === "done" || value === "failed" || value === "killed" || value === "exited") {
    return value;
  }
  throw new Error("Completion batch member status is invalid");
}

function artifacts(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const record = asRecord(value, "Completion batch member artifacts");
  const entries = Object.entries(record);
  if (entries.length > Limits.RUN_COMPLETION_MEMBER_MAX_ARTIFACTS) throw new Error("Completion batch member has too many artifacts");
  return Object.fromEntries(entries.map(([name, path]) => [
    boundedString(name, "Completion batch artifact name", 120),
    boundedString(path, "Completion batch artifact path", 4_096),
  ]));
}

function parseMember(value: unknown): RunCompletionBatchMember {
  const record = asRecord(value, "Completion batch member");
  assertExactFields(record, MEMBER_FIELDS, "Completion batch member");
  const parsedArtifacts = artifacts(record.artifacts);
  const output = record.output === undefined
    ? undefined
    : boundedString(record.output, "Completion batch member output", 4_000);
  const stateDir = boundedString(record.state_dir, "Completion batch member state_dir", 4_096);
  const generation = boundedString(record.run_instance_id, "Completion batch member run_instance_id", 256);
  const primary = record.primary_text === undefined ? undefined : decodeRunPrimaryTextBinding(stateDir, generation, record.primary_text);
  if (primary?.output && output) throw new Error("Completion primary text cannot also carry a legacy display.");
  if (record.exit_code !== undefined && !Number.isSafeInteger(record.exit_code)) throw new Error("Completion batch member exit_code is invalid.");
  if (record.artifacts_omitted !== undefined && !(Number.isSafeInteger(record.artifacts_omitted) && Number(record.artifacts_omitted) > 0)) {
    throw new Error("Completion batch member artifacts_omitted is invalid.");
  }
  return Object.freeze({
    ...(record.exit_code === undefined ? {} : { exit_code: record.exit_code as number }),
    ...(record.artifacts_omitted === undefined ? {} : { artifacts_omitted: record.artifacts_omitted as number }),
    ...(parsedArtifacts ? { artifacts: Object.freeze(parsedArtifacts) } : {}),
    ...(primary ? { primary_text: primary } : {}),
    ...(record.completion_text === undefined ? {} : { completion_text: decodeRunCompletionText(primary, record.completion_text) }),
    ...(output ? { output } : {}),
    run: boundedString(record.run, "Completion batch member run", RUN_NAME_MAX_LENGTH),
    run_instance_id: generation,
    state_dir: stateDir,
    status: completionStatus(record.status),
    summary: boundedString(record.summary, "Completion batch member summary", 1_000),
    terminal_at: timestamp(record.terminal_at, "Completion batch member terminal_at"),
  });
}

// Only already admitted source bindings cross this boundary; private locations and diagnostics do not.
function completionInventoryText(batch: Pick<RunCompletionBatch, "batch_id" | "created_at" | "members">): string {
  return `${JSON.stringify({
    schema: "run-completion-inventory-v1", batch_id: batch.batch_id, created_at: batch.created_at,
    scope: "captured_completion_members", members_total: batch.members.length,
    artifacts: "not_included", diagnostics: "not_included", private_locations: "not_included",
    members: batch.members.map(member => ({
      run: member.run, run_instance_id: member.run_instance_id, status: member.status, terminal_at: member.terminal_at,
      ...(member.primary_text ? { primary_text: member.primary_text } : {}),
    })),
  }, null, 2)}\n`;
}

function parseInventorySource(value: unknown, batch: RunCompletionBatch): Readonly<RunCompletionInventorySource> {
  const record = asRecord(value, "Completion inventory source");
  assertExactFields(record, new Set(["path", "sha256", "bytes_total", "members_total"]), "Completion inventory source");
  const content = completionInventoryText(batch); const sha256 = createHash("sha256").update(content).digest("hex");
  const path = boundedString(record.path, "Completion inventory source path", 4_096);
  if (!isAbsolute(path) || normalize(path) !== path || basename(path) !== `inventory-${sha256}.json` ||
    record.sha256 !== sha256 || record.bytes_total !== Buffer.byteLength(content) || record.members_total !== batch.members.length) {
    throw new Error("Completion inventory source binding is invalid");
  }
  return Object.freeze({ path, sha256, bytes_total: record.bytes_total as number, members_total: batch.members.length });
}

const DELIVERY_ATTEMPT_LIMIT = 1_000_000;
const DELIVERY_FAILURE_TEXT_LIMIT = 4_096;

type DeliveryRecordKind = "Completion batch" | "Urgent steer";

function readDeliveryTimestamps(record: Record<string, unknown>, kind: DeliveryRecordKind):
  { phase: RunDeliveryPhase; queuedAt: string | undefined; presentedAt: string | undefined } {
  const phase = record.phase;
  if (phase !== "pending" && phase !== "queued" && phase !== "presented") {
    throw new Error(`${kind} phase is invalid`);
  }
  const queuedAt = record.queued_at === undefined ? undefined : timestamp(record.queued_at, `${kind} queued_at`);
  const presentedAt = record.presented_at === undefined ? undefined : timestamp(record.presented_at, `${kind} presented_at`);
  return { phase, queuedAt, presentedAt };
}

function checkDeliveryTimestamps({ phase, queuedAt, presentedAt }: ReturnType<typeof readDeliveryTimestamps>, kind: DeliveryRecordKind): void {
  const name = kind === "Completion batch" ? "completion batch" : "urgent steer";
  if (phase === "pending" && (queuedAt || presentedAt)) {
    throw new Error(`Pending ${name} cannot have delivery timestamps`);
  }
  if (phase === "queued" && (!queuedAt || presentedAt)) {
    throw new Error(`Queued ${name} must have only queued_at`);
  }
  if (phase === "presented" && (!queuedAt || !presentedAt)) {
    throw new Error(`Presented ${name} requires queued_at and presented_at`);
  }
}

function readDeliveryFailure(record: Record<string, unknown>, kind: DeliveryRecordKind) {
  const attempts = record.attempts;
  if (attempts !== undefined &&
      (typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0 || attempts > DELIVERY_ATTEMPT_LIMIT)) {
    throw new Error(`${kind} attempts are invalid`);
  }
  const lastError = record.last_error === undefined ? undefined : boundedString(record.last_error, `${kind} last_error`, DELIVERY_FAILURE_TEXT_LIMIT);
  const lastFailedAt = record.last_failed_at === undefined ? undefined : timestamp(record.last_failed_at, `${kind} last_failed_at`);
  if (Boolean(lastError) !== Boolean(lastFailedAt)) {
    throw new Error(`${kind} failure evidence is incomplete`);
  }
  return { attempts, lastError, lastFailedAt };
}

function parseBatch(value: unknown): RunCompletionBatch {
  const record = asRecord(value, "Completion batch");
  assertExactFields(record, BATCH_FIELDS, "Completion batch");
  if (!Array.isArray(record.members) || record.members.length === 0) {
    throw new Error("Completion batch members must be a non-empty array");
  }
  if (record.members.length > Limits.RUN_DELIVERY_BATCH_MAX_MEMBERS) {
    throw new Error("Completion batch exceeds the member limit");
  }
  const members = record.members.map(parseMember);
  const artifactNames = Object.getOwnPropertyDescriptor(record, "compact_artifact_names");
  if (artifactNames && (!artifactNames.enumerable || artifactNames.value !== true)) {
    throw new Error("Completion artifact name projection is invalid");
  }
  const streamOrder = Object.getOwnPropertyDescriptor(record, "stream_files_first");
  if (streamOrder && (!streamOrder.enumerable || streamOrder.value !== true)) {
    throw new Error("Completion file order projection is invalid");
  }
  const budgetDescriptor = Object.getOwnPropertyDescriptor(record, "text_budget");
  if (budgetDescriptor && (!Object.hasOwn(budgetDescriptor, "value") || !budgetDescriptor.enumerable ||
      (budgetDescriptor.value !== undefined && (!Number.isSafeInteger(budgetDescriptor.value) || budgetDescriptor.value < 0 ||
        budgetDescriptor.value > Math.floor(Limits.RUN_COMPLETION_MODEL_MAX_BYTES / Math.min(members.length, Limits.RUN_DELIVERY_MODEL_MAX_MEMBERS)))))) {
    throw new Error("Completion shared text budget is invalid");
  }
  const identities = new Set<string>();
  for (const member of members) {
    const identity = `${member.state_dir}\0${member.run_instance_id}`;
    if (identities.has(identity)) throw new Error("Completion batch has duplicate generation members");
    identities.add(identity);
  }
  const timing = readDeliveryTimestamps(record, "Completion batch");
  const { phase, queuedAt, presentedAt } = timing;
  // Completion checks failure fields before phase/timestamp consistency; urgent steer does the reverse.
  const { attempts, lastError, lastFailedAt } = readDeliveryFailure(record, "Completion batch");
  checkDeliveryTimestamps(timing, "Completion batch");
  const navigation = record.file_navigation;
  let fileNavigation: readonly Readonly<RunCompletionFileNavigation>[] | undefined;
  if (navigation !== undefined) {
    if (!Array.isArray(navigation) || navigation.length > members.length || Object.keys(navigation).length !== navigation.length) throw new Error("Completion file navigation is invalid");
    const selected = new Set<number>();
    fileNavigation = Object.freeze(Array.from({ length: navigation.length }, (_, slot) => {
      const entry = Object.getOwnPropertyDescriptor(navigation, String(slot));
      if (!entry || !Object.hasOwn(entry, "value")) throw new Error("Completion file navigation is invalid");
      const row = asRecord(entry.value, "Completion file navigation");
      assertExactFields(row, new Set(["member_index", "locations"]), "Completion file navigation");
      const descriptors = Object.getOwnPropertyDescriptors(row);
      if (!descriptors.member_index || !descriptors.locations || !Object.hasOwn(descriptors.member_index, "value") || !Object.hasOwn(descriptors.locations, "value")) throw new Error("Completion file navigation is invalid");
      const index = descriptors.member_index.value;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= members.length || selected.has(index)) throw new Error("Completion file navigation member is invalid");
      selected.add(index);
      const locations = decodeRunDirectoryNavigation(descriptors.locations.value), member = members[index];
      if (locations.state === "available" && (locations.run !== member.run || locations.run_instance_id !== member.run_instance_id || locations.directory !== member.state_dir)) throw new Error("Completion file navigation identity mismatch");
      return Object.freeze({ member_index: index, locations });
    }));
    if (Buffer.byteLength(JSON.stringify(fileNavigation), "utf8") > Limits.RUN_DELIVERY_MODEL_MAX_BYTES) throw new Error("Completion file navigation exceeds byte limit");
  }
  const batch: RunCompletionBatch = {
    ...(artifactNames ? { compact_artifact_names: true } : {}),
    ...(streamOrder ? { stream_files_first: true } : {}),
    ...(budgetDescriptor?.value === undefined ? {} : { text_budget: budgetDescriptor.value as number }),
    ...(attempts !== undefined ? { attempts } : {}),
    ...(fileNavigation ? { file_navigation: fileNavigation } : {}),
    batch_id: boundedString(record.batch_id, "Completion batch id", 128),
    created_at: timestamp(record.created_at, "Completion batch created_at"),
    ...(lastError ? { last_error: lastError } : {}),
    ...(lastFailedAt ? { last_failed_at: lastFailedAt } : {}),
    members: Object.freeze(members),
    phase,
    ...(queuedAt ? { queued_at: queuedAt } : {}),
    ...(presentedAt ? { presented_at: presentedAt } : {}),
  };
  return record.inventory_source === undefined ? batch : { ...batch, inventory_source: parseInventorySource(record.inventory_source, batch) };
}

function parseSteer(value: unknown): RunSteerEnvelope {
  const record = asRecord(value, "Urgent steer envelope");
  assertExactFields(record, STEER_FIELDS, "Urgent steer envelope");
  const timing = readDeliveryTimestamps(record, "Urgent steer");
  const { phase, queuedAt, presentedAt } = timing;
  checkDeliveryTimestamps(timing, "Urgent steer");
  const { attempts, lastError, lastFailedAt } = readDeliveryFailure(record, "Urgent steer");
  const content = boundedString(
    record.content,
    "Urgent steer content",
    Limits.RUN_DELIVERY_STEER_MAX_BYTES,
  );
  if (Buffer.byteLength(content, "utf8") > Limits.RUN_DELIVERY_STEER_MAX_BYTES) {
    throw new Error("Urgent steer content exceeds the byte limit");
  }
  const level = record.level;
  if (level !== "info" && level !== "warning" && level !== "error") {
    throw new Error("Urgent steer level is invalid");
  }
  return {
    ...(attempts !== undefined ? { attempts } : {}),
    content,
    created_at: timestamp(record.created_at, "Urgent steer created_at"),
    event_id: boundedString(record.event_id, "Urgent steer event_id", 256),
    kind: boundedString(record.kind, "Urgent steer kind", 256),
    ...(lastError ? { last_error: lastError } : {}),
    ...(lastFailedAt ? { last_failed_at: lastFailedAt } : {}),
    level,
    occurred_at: timestamp(record.occurred_at, "Urgent steer occurred_at"),
    phase,
    ...(presentedAt ? { presented_at: presentedAt } : {}),
    ...(queuedAt ? { queued_at: queuedAt } : {}),
    run: boundedString(record.run, "Urgent steer run", RUN_NAME_MAX_LENGTH),
    run_instance_id: boundedString(
      record.run_instance_id,
      "Urgent steer run_instance_id",
      256,
    ),
    state_dir: boundedString(record.state_dir, "Urgent steer state_dir", 4_096),
    steer_id: boundedString(record.steer_id, "Urgent steer id", 128),
  };
}

function parseReceipt(value: unknown): RunDeliveryReceipt {
  const record = asRecord(value, "Run delivery receipt");
  assertExactFields(record, RECEIPT_FIELDS, "Run delivery receipt");
  if (record.kind !== "completion_batch" && record.kind !== "urgent_steer") {
    throw new Error("Run delivery receipt kind is invalid");
  }
  return {
    delivery_id: boundedString(record.delivery_id, "Run delivery receipt id", 128),
    kind: record.kind,
    presented_at: timestamp(record.presented_at, "Run delivery receipt presented_at"),
  };
}

function emptyJournal(ownerId: string): RunDeliveryJournal {
  return {
    owner_id: ownerId,
    receipts: [],
    schema: RUN_DELIVERY_SCHEMA,
    steers: [],
  };
}

function deliveryInventoryPath(journalPath: string, digest: string): string {
  return resolve(join(dirname(journalPath), ".inventories"), `inventory-${digest}.json`);
}

function parseJournal(value: unknown, ownerId: string, path: string): RunDeliveryJournal {
  const record = asRecord(value, "Run delivery journal");
  assertExactFields(record, JOURNAL_FIELDS, "Run delivery journal");
  if (record.schema !== RUN_DELIVERY_SCHEMA) {
    throw new Error("Run delivery journal schema is invalid");
  }
  if (record.owner_id !== ownerId) {
    throw new Error("Run delivery journal owner does not match the active owner");
  }
  if (!Array.isArray(record.receipts) || record.receipts.length > Limits.RUN_DELIVERY_RECEIPT_LIMIT) {
    throw new Error("Run delivery journal receipts are invalid");
  }
  const receipts = record.receipts.map(parseReceipt);
  if (new Set(receipts.map((receipt) =>
    `${receipt.kind}\0${receipt.delivery_id}`)).size !== receipts.length) {
    throw new Error("Run delivery journal has duplicate receipts");
  }
  const rawSteers = record.steers === undefined ? [] : record.steers;
  if (
    !Array.isArray(rawSteers) ||
    rawSteers.length > Limits.RUN_DELIVERY_STEER_MAX_ENVELOPES
  ) throw new Error("Run delivery journal urgent steers are invalid");
  const steers = rawSteers.map(parseSteer);
  if (new Set(steers.map((steer) => steer.steer_id)).size !== steers.length) {
    throw new Error("Run delivery journal has duplicate urgent steer ids");
  }
  for (const steer of steers) assertDirectSteerPlacement(steer, dirname(path));
  const batch = record.completion_batch === undefined ? undefined : parseBatch(record.completion_batch);
  if (batch && batch.text_budget === undefined) throw new Error("Captured completion shared text budget is unavailable");
  if (batch?.inventory_source && batch.inventory_source.path !== deliveryInventoryPath(path, batch.inventory_source.sha256)) {
    throw new Error("Completion inventory source belongs to another delivery location");
  }
  return {
    ...(batch ? { completion_batch: batch } : {}),
    owner_id: ownerId,
    receipts,
    schema: RUN_DELIVERY_SCHEMA,
    steers,
  };
}

function directDeliveryDirectories(root: string, ownerId: string) {
  const directories = observeDirectRunSessionDirectories(root, ownerId);
  if (directories.state !== "observed") throw new Error("Direct Run delivery session directories are unavailable");
  return directories;
}

type DirectDeliveryFence = () => boolean;

function assertDirectDeliveryFence(fence?: DirectDeliveryFence): void {
  if (fence && fence() !== true) throw new Error("Direct Run delivery admission changed");
}

function observeDirectDeliveryJournal(directories: ReturnType<typeof directDeliveryDirectories>, ownerId: string, fence?: DirectDeliveryFence) {
  const path = directories.paths.deliveryPath;
  assertDirectDeliveryFence(fence);
  if (!directories.unchanged()) throw new Error("Direct Run delivery session changed during observation");
  const leaf = observeStateJson(path, Limits.RUN_DELIVERY_JOURNAL_MAX_BYTES, { requireSingleLink: true });
  const journal = parseJournal(leaf.value, ownerId, path);
  const recheck = () => {
    assertDirectDeliveryFence(fence);
    if (!directories.unchanged()) throw new Error("Direct Run delivery session changed during observation");
    if (!leaf.unchanged()) throw new Error("Direct Run delivery journal changed during observation");
  };
  recheck();
  return { journal, recheck };
}

/** One owned journal observation, not a grant of SDK lifetime or delivery authority. */
export function observeDirectRunDeliveryJournal(root: string, ownerId: string, fence?: DirectDeliveryFence) {
  assertDirectDeliveryFence(fence);
  const { journal, recheck } = observeDirectDeliveryJournal(directDeliveryDirectories(root, ownerId), ownerId, fence);
  return { journal, unchanged: () => { try { recheck(); return true; } catch { return false; } } };
}

function hasLocalCompletionMembers(journal: RunDeliveryJournal, directory: string): boolean {
  return !journal.completion_batch?.members.some(member =>
    !isDirectRunName(member.run) || member.state_dir !== join(directory, member.run));
}

/** Ordinary flat scheduling rejects members not located at exact owner-local slots. */
export function observeDirectOrdinaryRunDeliveryJournal(root: string, ownerId: string, fence: DirectDeliveryFence) {
  const paths = directRunSessionPaths(root, ownerId);
  if (!paths) return undefined;
  const read = observeDirectRunDeliveryJournal(root, ownerId, fence);
  return hasLocalCompletionMembers(read.journal, paths.directory) && read.unchanged() ? read : undefined;
}

/** Retention already selected the physical session. Read only its canonical leaf, without granting delivery authority. */
export function observeRunDeliveryRetention(root: string, directory: string, fence: DirectDeliveryFence):
  Readonly<{ path: string; held: ReadonlySet<string>; unchanged(): boolean }> | undefined {
  try {
    if (dirname(directory) !== root || !isDirectRunSessionKey(basename(directory)) || !fence()) return undefined;
    const { deliveryPath: path } = directRunSessionSupportPaths(directory);
    const leaf = observeOptionalStateJson(path, Limits.RUN_DELIVERY_JOURNAL_MAX_BYTES);
    let held = new Set<string>();
    if (leaf.state === "observed") {
      const ownerId = asRecord(leaf.value, "Run delivery journal").owner_id;
      if (typeof ownerId !== "string" || directRunSessionPaths(root, ownerId)?.directory !== directory) return undefined;
      const journal = parseJournal(leaf.value, ownerId, path);
      if (!hasLocalCompletionMembers(journal, directory)) return undefined;
      held = new Set(journal.steers.map(steer => steer.state_dir));
    }
    let revoked = false;
    const unchanged = () => {
      if (!revoked) {
        try { revoked = !fence() || !leaf.unchanged(); }
        catch { revoked = true; }
      }
      return !revoked;
    };
    return unchanged() ? Object.freeze({ path, held, unchanged }) : undefined;
  } catch { return undefined; }
}

function journalText(journal: RunDeliveryJournal): string {
  const content = `${JSON.stringify(journal, null, 2)}\n`;
  if (Buffer.byteLength(content, "utf8") > Limits.RUN_DELIVERY_JOURNAL_MAX_BYTES) {
    throw new Error("Run delivery journal exceeds the byte limit");
  }
  return content;
}

/** Encode only the initial journal; this does not admit an owner or initialize storage. */
export function encodeEmptyRunDeliveryJournal(ownerId: string): string {
  return journalText(emptyJournal(ownerId));
}

interface DirectDeliveryMutation {
  path: string;
  retainInventory(path: string, content: string): void;
}

function mutateDirectJournal<T>(root: string, ownerId: string, mutate: (journal: RunDeliveryJournal, direct: DirectDeliveryMutation) => T, fence?: DirectDeliveryFence): T {
  assertDirectDeliveryFence(fence);
  const directories = directDeliveryDirectories(root, ownerId);
  const path = directories.paths.deliveryPath;
  return withFileMutationLock(path, () => {
    const { journal, recheck } = observeDirectDeliveryJournal(directories, ownerId, fence);
    let checkInventory: (() => void) | undefined;
    const result = mutate(journal, { path, retainInventory(inventoryPath, content) {
      recheck();
      checkInventory = retainDirectDeliveryInventory(inventoryPath, content, recheck);
    } });
    const check = () => { recheck(); checkInventory?.(); };
    const text = journalText(parseJournal(journal, ownerId, path));
    check();
    writeTextAtomic(path, text, { createParent: false, onBeforeReplace: check });
    return result;
  });
}

function retainDirectDeliveryInventory(path: string, content: string, recheckJournal: () => void): () => void {
  const directory = dirname(path);
  try { mkdirSync(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error; }
  const parent = lstatSync(directory, { bigint: true });
  if (!parent.isDirectory() || parent.ino === 0n) throw new Error("Completion inventory directory is invalid");
  recheckJournal();
  const fd = openSync(path, "wx", 0o600);
  let failed = false, failure: unknown;
  let source;
  try {
    writeFileSync(fd, content, "utf8");
    source = fstatSync(fd, { bigint: true });
  } catch (error) { failed = true; failure = error; throw error; }
  finally {
    try { closeSync(fd); }
    catch (error) {
      if (failed) throw new AggregateError([failure, error], "Completion inventory write and close failed", { cause: failure });
      throw error;
    }
  }
  const expectedBytes = BigInt(Buffer.byteLength(content));
  // Last-write timestamps can settle at close. Bind the post-close file to the exclusive descriptor first.
  const published = lstatSync(path, { bigint: true });
  if (!source.isFile() || published.dev !== source.dev || published.ino !== source.ino || published.birthtimeNs !== source.birthtimeNs) {
    throw new Error("Completion inventory source binding changed during retention");
  }
  const check = () => {
    const dir = lstatSync(directory, { bigint: true }), file = lstatSync(path, { bigint: true });
    if (!dir.isDirectory() || dir.dev !== parent.dev || dir.ino !== parent.ino || dir.birthtimeNs !== parent.birthtimeNs ||
        !file.isFile() || file.ino === 0n || file.dev !== source.dev || file.ino !== source.ino || file.birthtimeNs !== source.birthtimeNs ||
        file.ctimeNs !== published.ctimeNs || file.mtimeNs !== published.mtimeNs || file.size !== expectedBytes) {
      throw new Error("Completion inventory source binding changed during retention");
    }
  };
  check();
  return check;
}

/** Fresh capture; requires an already established owner journal. */
export function admitDirectRunCompletionBatch(input: AdmitRunCompletionBatchInput, fence?: DirectDeliveryFence): RunCompletionBatch {
  const now = (input.now ?? new Date()).toISOString();
  const draft = parseBatch({
    ...(input.fileNavigation === undefined ? {} : { file_navigation: input.fileNavigation }),
    compact_artifact_names: true,
    stream_files_first: true,
    batch_id: input.batchId ?? randomUUID(),
    created_at: now,
    members: input.members,
    phase: "pending",
  });
  return mutateDirectJournal(input.tempDir, input.ownerId, (journal, location) => {
    let batch = draft;
    if (journal.completion_batch) {
      throw new Error("Run delivery journal already has an active completion batch");
    }
    if (journal.receipts.some((receipt) => receipt.delivery_id === batch.batch_id)) {
      throw new Error("Run delivery batch id already has a presented receipt");
    }
    const { membersShown, textBudget } = projectCompletionRecords(batch);
    if (membersShown === batch.members.length) {
      batch = retainSharedCompletionTexts(batch, textBudget);
      journal.completion_batch = batch;
      return batch;
    }
    const content = completionInventoryText(batch);
    const sha256 = createHash("sha256").update(content).digest("hex");
    const path = deliveryInventoryPath(location.path, sha256);
    const retained = retainSharedCompletionTexts(parseBatch({ ...batch, inventory_source: { path, sha256, bytes_total: Buffer.byteLength(content), members_total: batch.members.length } }));
    journal.completion_batch = retained;
    // Refuse known journal overflow before a separate source effect. Never overwrite/reuse an orphan.
    journalText(parseJournal(journal, input.ownerId, location.path));
    location.retainInventory(path, content);
    return retained;
  }, fence);
}

// Completion and steer share phase fields, not selection, correlation or receipt admission.
type DeliveryPhaseFields = Pick<RunCompletionBatch, "phase" | "queued_at" | "presented_at" | "attempts" | "last_error" | "last_failed_at">;

function queueDelivery(record: DeliveryPhaseFields, now: string): boolean {
  if (record.phase === "queued" || record.phase === "presented") return true;
  record.phase = "queued";
  record.queued_at = now;
  return true;
}

function resetDelivery(record: DeliveryPhaseFields): boolean {
  if (record.phase === "presented") return false;
  if (record.phase === "pending") return true;
  record.phase = "pending";
  delete record.queued_at;
  return true;
}

function presentDelivery(record: DeliveryPhaseFields, now: string): boolean {
  if (record.phase === "pending") return false;
  if (record.phase === "presented") return true;
  record.phase = "presented";
  record.presented_at = now;
  return true;
}

function deliveryFailureText(input: { error: unknown }, fallback: string): string {
  const raw = input.error instanceof Error ? input.error.message : String(input.error);
  return raw.replaceAll(/\s+/g, " ").trim().slice(0, DELIVERY_FAILURE_TEXT_LIMIT) || fallback;
}

function recordDeliveryFailure(record: DeliveryPhaseFields, now: string, error: string): boolean {
  if (record.phase !== "pending") return false;
  record.attempts = Math.min((record.attempts ?? 0) + 1, DELIVERY_ATTEMPT_LIMIT);
  record.last_error = error;
  record.last_failed_at = now;
  return true;
}

function mutateCompletionPhase(input: RunDeliveryTransitionInput, mutate: (batch: RunCompletionBatch) => boolean,
  fence?: DirectDeliveryFence): boolean {
  return mutateDirectJournal(input.tempDir, input.ownerId, (journal) => {
    const batch = journal.completion_batch;
    return batch && batch.batch_id === input.batchId ? mutate(batch) : false;
  }, fence);
}

function queueCompletionBatch(input: RunDeliveryTransitionInput, fence?: DirectDeliveryFence): boolean {
  const now = (input.now ?? new Date()).toISOString();
  return mutateCompletionPhase(input, batch => queueDelivery(batch, now), fence);
}

function recordCompletionBatchFailure(input: RunDeliveryTransitionInput & { error: unknown }, fence?: DirectDeliveryFence): boolean {
  const now = (input.now ?? new Date()).toISOString();
  const error = deliveryFailureText(input, "Unknown completion delivery failure");
  return mutateCompletionPhase(input, batch => recordDeliveryFailure(batch, now, error), fence);
}

function presentCompletionBatch(input: RunDeliveryTransitionInput, fence?: DirectDeliveryFence): boolean {
  const now = (input.now ?? new Date()).toISOString();
  return mutateCompletionPhase(input, batch => presentDelivery(batch, now), fence);
}

function finalizeCompletionBatch(input: Omit<RunDeliveryTransitionInput, "now">, fence?: DirectDeliveryFence): boolean {
  return mutateDirectJournal(input.tempDir, input.ownerId, (journal) => {
    const batch = journal.completion_batch;
    if (!batch || batch.batch_id !== input.batchId) {
      return journal.receipts.some((receipt) => receipt.delivery_id === input.batchId);
    }
    if (batch.phase !== "presented" || !batch.presented_at) return false;
    journal.receipts = [
      ...journal.receipts.filter((receipt) => receipt.delivery_id !== batch.batch_id),
      {
        delivery_id: batch.batch_id,
        kind: "completion_batch",
        presented_at: batch.presented_at,
      } satisfies RunDeliveryReceipt,
    ].slice(-Limits.RUN_DELIVERY_RECEIPT_LIMIT);
    delete journal.completion_batch;
    return true;
  }, fence);
}

/** Flat ordinary transitions; the caller separately proves actual delivery acceptance. */
export function advanceDirectRunCompletionBatch(
  input: RunDeliveryTransitionInput,
  transition: { kind: "queued" | "pending" | "presented" | "finalize" } | { kind: "failure"; error: unknown },
  fence?: DirectDeliveryFence,
): boolean {
  switch (transition.kind) {
    case "queued": return queueCompletionBatch(input, fence);
    case "pending": return mutateCompletionPhase(input, resetDelivery, fence);
    case "presented": return presentCompletionBatch(input, fence);
    case "finalize": return finalizeCompletionBatch(input, fence);
    case "failure": return recordCompletionBatchFailure({ ...input, error: transition.error }, fence);
  }
}

export function getRunSteerDeliveryId(input: {
  eventId: string;
  runInstanceId: string;
  stateDir: string;
}): string {
  return createHash("sha256").update(JSON.stringify([
    input.stateDir,
    input.runInstanceId,
    input.eventId,
  ])).digest("hex");
}

function assertDirectSteerPlacement(steer: RunSteerEnvelope, directory: string): void {
  if (!isDirectRunName(steer.run) || steer.state_dir !== join(directory, steer.run) ||
      steer.steer_id !== getRunSteerDeliveryId({ stateDir: steer.state_dir, runInstanceId: steer.run_instance_id, eventId: steer.event_id })) {
    throw new Error("Direct urgent steer does not match its session Run location and correlation");
  }
}

function requireDirectSteerFence(fence: DirectDeliveryFence): DirectDeliveryFence {
  if (typeof fence !== "function") throw new Error("Direct urgent steer requires a current admission fence");
  return fence;
}

/** Storage only. The caller must retain the admitted SDK/Run and event observation. */
export function admitDirectRunSteerEnvelope(input: AdmitRunSteerEnvelopeInput, fence: DirectDeliveryFence): RunSteerEnvelope | undefined {
  requireDirectSteerFence(fence);
  const steer = parseSteer({
    content: input.content,
    created_at: (input.now ?? new Date()).toISOString(),
    event_id: input.eventId,
    kind: input.kind,
    level: input.level,
    occurred_at: input.occurredAt,
    phase: "pending",
    run: input.run,
    run_instance_id: input.runInstanceId,
    state_dir: input.stateDir,
    steer_id: input.steerId ?? getRunSteerDeliveryId(input),
  });
  return mutateDirectJournal(input.tempDir, input.ownerId, (journal, location) => {
    assertDirectSteerPlacement(steer, dirname(location.path));
    const existing = journal.steers.find((item) => item.steer_id === steer.steer_id);
    if (existing) {
      if (
        existing.content !== steer.content ||
        existing.event_id !== steer.event_id ||
        existing.run_instance_id !== steer.run_instance_id ||
        existing.state_dir !== steer.state_dir
      ) throw new Error("Urgent steer id conflicts with a different envelope");
      return existing;
    }
    if (journal.receipts.some((receipt) =>
      receipt.kind === "urgent_steer" && receipt.delivery_id === steer.steer_id)) {
      return undefined;
    }
    if (journal.steers.length >= Limits.RUN_DELIVERY_STEER_MAX_ENVELOPES) {
      throw Object.assign(new Error("Run delivery urgent steer capacity is full"), {
        code: "RUN_STEER_CAPACITY",
      });
    }
    journal.steers.push(steer);
    return steer;
  }, fence);
}

function mutateSteer(
  input: RunSteerTransitionInput,
  mutate: (steer: RunSteerEnvelope) => boolean,
  fence: DirectDeliveryFence,
): boolean {
  return mutateDirectJournal(input.tempDir, input.ownerId, (journal) => {
    const steer = journal.steers.find((item) => item.steer_id === input.steerId);
    return steer ? mutate(steer) : false;
  }, fence);
}

function queueSteer(input: RunSteerTransitionInput, fence: DirectDeliveryFence): boolean {
  const now = (input.now ?? new Date()).toISOString();
  return mutateSteer(input, steer => queueDelivery(steer, now), fence);
}

function resetSteer(input: Omit<RunSteerTransitionInput, "now">, fence: DirectDeliveryFence): boolean {
  return mutateSteer(input, resetDelivery, fence);
}

function recordSteerFailure(input: RunSteerTransitionInput & { error: unknown }, fence: DirectDeliveryFence): boolean {
  const now = (input.now ?? new Date()).toISOString();
  const error = deliveryFailureText(input, "Unknown urgent steer delivery failure");
  return mutateSteer(input, steer => recordDeliveryFailure(steer, now, error), fence);
}

function presentSteer(input: RunSteerTransitionInput, fence: DirectDeliveryFence): boolean {
  const now = (input.now ?? new Date()).toISOString();
  return mutateSteer(input, steer => presentDelivery(steer, now), fence);
}

function finalizeSteer(input: Omit<RunSteerTransitionInput, "now">, fence: DirectDeliveryFence): boolean {
  return mutateDirectJournal(input.tempDir, input.ownerId, (journal) => {
    const index = journal.steers.findIndex((item) => item.steer_id === input.steerId);
    if (index < 0) return journal.receipts.some((receipt) =>
      receipt.kind === "urgent_steer" && receipt.delivery_id === input.steerId);
    const steer = journal.steers[index]!;
    if (steer.phase !== "presented" || !steer.presented_at) return false;
    journal.steers.splice(index, 1);
    journal.receipts = [
      ...journal.receipts.filter((receipt) =>
        receipt.kind !== "urgent_steer" || receipt.delivery_id !== steer.steer_id),
      {
        delivery_id: steer.steer_id,
        kind: "urgent_steer",
        presented_at: steer.presented_at,
      } satisfies RunDeliveryReceipt,
    ].slice(-Limits.RUN_DELIVERY_RECEIPT_LIMIT);
    return true;
  }, fence);
}

/** Journal phase mutation only; this does not authorize send, Pi acceptance or a Run-local Trace marker. */
export function advanceDirectRunSteer(
  input: RunSteerTransitionInput,
  transition: { kind: "queued" | "pending" | "presented" | "finalize" } | { kind: "failure"; error: unknown },
  fence: DirectDeliveryFence,
): boolean {
  const direct = requireDirectSteerFence(fence);
  switch (transition.kind) {
    case "queued": return queueSteer(input, direct);
    case "pending": return resetSteer(input, direct);
    case "presented": return presentSteer(input, direct);
    case "finalize": return finalizeSteer(input, direct);
    case "failure": return recordSteerFailure({ ...input, error: transition.error }, direct);
  }
}

type CompletionEntry = Record<string, CompletionYamlData>;
type CompletionRow = {
  /** Header fields in display order; values are selected metadata, never parsed from bodies. */
  fields: Array<readonly [string, string]>;
  /** Opaque text blocks that follow the header. */
  blocks: Array<readonly [kind: "body" | "marker", text: string]>;
  primarySource?: Readonly<RunPrimaryTextOutput>["source"];
  artifacts: ReadonlyArray<readonly [name: string, path: string]>;
  /** LF-delimited file line where a clipped prefix of the output file stops. */
  continuationLine?: number;
};

function isRoutineCompletionSummary(member: RunCompletionBatchMember): boolean {
  return member.summary === (member.status === "done" ? "Run completed." : `Run ${member.status}.`);
}

function completionRecordRow(member: RunCompletionBatchMember, textBudget: number): CompletionRow {
  const run = member.run.startsWith("run:") ? member.run.slice(4) : member.run;
  const fields: CompletionRow["fields"] = [["run", run], ["state", member.status]];
  const blocks: CompletionRow["blocks"] = [];
  if (member.exit_code !== undefined) fields.push(["exit_code", String(member.exit_code)]);
  if (member.artifacts_omitted !== undefined) fields.push(["artifacts_omitted", String(member.artifacts_omitted)]);
  let primary = member.primary_text?.output;
  if (primary) {
    const captured = member.completion_text;
    const selected = projectRunCompletionText(captured?.text ?? primary.preview, textBudget);
    const start = captured ? 0 : primary.shown_bytes.start, shown = [...selected.text].length;
    primary = { ...primary, preview: selected.text, shown_bytes: { start, end: start + selected.shown_bytes.end },
      chars_shown: shown, chars_omitted: primary.chars_total - shown, truncated: shown < primary.chars_total };
  }
  // LF-delimited file lines, not terminal wrapping; a partial final line must be read again.
  const continuationLine = primary && primary.chars_omitted > 0 && primary.shown_bytes.start === 0
    ? primary.preview.split("\n").length : undefined;
  const boilerplate = isRoutineCompletionSummary(member);
  if (!boilerplate) {
    let end = Math.min(member.summary.length, 200);
    if (member.summary.length > 200) {
      end = 199;
      if (/[\uD800-\uDBFF]/u.test(member.summary[end - 1]!) && /[\uDC00-\uDFFF]/u.test(member.summary[end]!)) end--;
    }
    const summary = member.summary.slice(0, end);
    blocks.push(["body", Buffer.from(summary).toString("utf8") === summary ? summary : "Summary unavailable (malformed retained text)"]);
  }
  const errorText = member.output && Buffer.from(member.output).toString("utf8") === member.output
    ? projectRunCompletionText(member.output, textBudget).text : member.output;
  const value = primary?.preview ?? errorText;
  if (value !== undefined && (primary || member.output)) {
    if (Buffer.from(value).toString("utf8") !== value) blocks.push(["marker", "[omitted: unknown] (malformed retained text)"]);
    else {
      if (primary && primary.shown_bytes.start > 0) blocks.push(["marker", "[omitted: unknown] (retained excerpt starts after the source boundary)"]);
      blocks.push(["body", value]);
      if (primary && primary.chars_omitted > 0) blocks.push(["marker", continuationLine === undefined
        ? `[${primary.chars_omitted} characters omitted]` : `[Read from line ${continuationLine}]`]);
    }
    if (primary?.redacted) fields.push(["redacted", "true"]);
    if (primary?.upstream_truncated) blocks.push(["marker", "[omitted: unknown] (upstream completeness unproven)"]);
  } else fields.push(["result_state", "not captured"]);
  if (member.primary_text && !member.primary_text.output) fields.push(["primary_unavailable", member.primary_text.output_unavailable]);
  // A summary or recorded error text is not the Run's own output: say that its completeness is unproven.
  if (member.output || !boilerplate) blocks.push(["marker", "[omitted: unknown] (summary/fallback text: original completeness/privacy unproven)"]);
  return { fields, blocks, ...(primary ? { primarySource: primary.source } : {}), artifacts: Object.entries(member.artifacts ?? {}),
    ...(continuationLine === undefined ? {} : { continuationLine }) };
}

// Only invoked at known metadata string slots; never on body text or arbitrary user objects.
function completionYamlString(value: string): CompletionYamlData {
  if (value.isWellFormed()) return value;
  return { utf16_code_units: Array.from({ length: value.length }, (_, index) => value.charCodeAt(index).toString(16).padStart(4, "0")).join(" ") };
}

function isWindowsCompletionPath(path: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])/u.test(path);
}

/** Split selected paths without normalize/resolve/relative: dot and symlink routes must not be rewritten. */
function rootedCompletionPath(path: CompletionYamlData, runRoot?: string): { root: string; path: string } | undefined {
  if (typeof path !== "string" || !path.isWellFormed()) return undefined;
  const windows = isWindowsCompletionPath(path);
  const separator = windows ? /[\\/]/u : /\//u;
  if (!windows && !path.startsWith("/")) return undefined;
  if (path.split(separator).some(part => part === "." || part === "..")) return undefined;
  if (runRoot && path.startsWith(runRoot)) {
    const tail = path.slice(runRoot.length);
    if (separator.test(runRoot.slice(-1)) ? tail.length > 0 : separator.test(tail[0] ?? "")) {
      const relative = separator.test(runRoot.slice(-1)) ? tail : tail.slice(1);
      if (relative && !separator.test(relative[0]!)) return { root: runRoot, path: relative };
    }
  }
  let split = -1;
  for (let i = 0; i < path.length; i++) if (separator.test(path[i]!)) split = i;
  if (split < 0 || split === path.length - 1) return undefined;
  const end = split === 0 || (windows && split === 2 && path[1] === ":") ? split + 1 : split;
  return { root: path.slice(0, end), path: path.slice(split + 1) };
}

/** Compare filename tokens, not fuzzy similarity. Never use the comparison form as a path or label. */
function repeatsCompletionFilename(name: string, path: string): boolean {
  if (!name.isWellFormed() || !path.isWellFormed()) return false;
  const filename = path.split(isWindowsCompletionPath(path) ? /[\\/]/u : "/").at(-1)!;
  if (!filename || filename === "." || filename === "..") return false;
  const stem = filename.replace(/^(.+)\.[A-Za-z0-9]+$/u, "$1");
  const words = (value: string) => /^[A-Za-z0-9]+(?:[ ._-]+[A-Za-z0-9]+)*$/u.test(value)
    ? value.toLowerCase().replace(/[ ._-]+/gu, " ") : value;
  return words(name) === words(filename) || words(name) === words(stem);
}

/** Body-free, read-free navigation over already selected references. Roots are presentation bases, not containment proof. */
function completionRootedFiles(row: CompletionRow, member: RunCompletionBatchMember,
  display: Pick<RunCompletionBatch, "compact_artifact_names" | "stream_files_first">,
  locations?: RunDirectoryNavigation): { files?: CompletionYamlData; files_status?: string } {
  const status: string[] = [];
  const groups: Array<{ root: CompletionYamlData; entries: CompletionEntry[] }> = [];
  const runRoot = locations?.state === "available" ? locations.directory : undefined;
  const add = (path: CompletionYamlData, entry: CompletionEntry, base?: string, continuationLine?: number): void => {
    const selected = rootedCompletionPath(path, runRoot);
    const root = selected?.root ?? (base === undefined ? null : completionYamlString(base));
    let group = groups.find(item => item.root === root);
    if (!group) groups.push(group = { root, entries: [] });
    group.entries.push({ ...entry, path: selected?.path ?? path,
      ...(!selected && base === undefined ? { path_basis: "as_recorded", base_unavailable: true } : {}),
      ...(selected && continuationLine !== undefined ? { continue_from_line: continuationLine } : {}) });
  };
  const addArtifacts = () => {
    for (const [name, path] of row.artifacts) {
      add(completionYamlString(path), display.compact_artifact_names && repeatsCompletionFilename(name, path) ? {} : { name: completionYamlString(name) });
    }
  };
  const isStream = (item: Readonly<RunNavigationFile>) => item.role === "stdout" || item.role === "stderr";
  let useful: Readonly<RunNavigationFile>[] = [];
  if (locations?.state === "available") {
    const { files } = locations;
    const unavailable = files.filter(item => item.state === "unavailable").map(item => item.role);
    if (unavailable.length) status.push(`Unavailable locations: ${unavailable.join(", ")}`);
    if (files.some(item => item.role === "result" && item.state === "missing")) status.push("Recorded result location missing");
    // Keep context_index for frozen location layouts only; fresh observations never supply it.
    const wanted = ["stderr", "stdout", "context_index", "result", "execution"];
    useful = files.filter(item => item.state === "present" && wanted.includes(item.role) &&
      (!isStream(item) || Number(item.bytes_total) > 0 && item.path !== member.primary_text?.output?.source.path))
      .sort((left, right) => wanted.indexOf(left.role) - wanted.indexOf(right.role));
    if (!useful.length) useful = files.filter(item => item.state === "present" && item.role === "metadata");
  } else if (locations) status.push(`Run locations unavailable: ${locations.reason}`);

  const addLocation = (item: Readonly<RunNavigationFile>) =>
    add(typeof item.path === "string" ? completionYamlString(item.path) : null, {}, runRoot);
  if (row.primarySource) add(completionYamlString(row.primarySource.path), {}, undefined, row.continuationLine);
  // Both orders use the same captured file selection. Retained batches without the flag keep their original order.
  if (!display.stream_files_first) addArtifacts();
  for (const item of useful) if (isStream(item)) addLocation(item);
  if (display.stream_files_first) addArtifacts();
  for (const item of useful) if (!isStream(item)) addLocation(item);
  return { ...(groups.length ? { files: groups } : {}), ...(status.length ? { files_status: status.join("; ") } : {}) };
}

class CompletionYamlProjectionRefusal extends Error {
  readonly reason: "unsupported_selected_data" | "overbudget" | "compatibility_refused";
  constructor(reason: CompletionYamlProjectionRefusal["reason"]) { super(reason); this.reason = reason; }
}

type CompletionRecordSelection = { row: CompletionRow; navigation?: RunCompletionFileNavigation["locations"] };
type PreparedCompletionYamlProjection =
  | { state: "unsupported" }
  | { state: "overbudget" }
  | { state: "prepared"; bytes: number; chunks: string[]; packet: CompletionYamlPacket };

function prepareCompletionYamlProjection(safe: RunCompletionBatch, candidates: readonly CompletionRecordSelection[],
  references: ReadonlySet<number>, ordered: readonly RunCompletionBatchMember[]): PreparedCompletionYamlProjection {
  const packet: CompletionYamlPacket = { batchId: safe.batch_id, records: [] };
  if (!safe.batch_id.isWellFormed()) return { state: "unsupported" };
  for (const [index, { row, navigation }] of candidates.entries()) {
    const member = ordered[index]!;
    // A single shown result needs no display index.
    const metadata: Record<string, CompletionYamlData> = candidates.length === 1 ? {} : { index };
    for (const [key, value] of row.fields) {
      if (key === "run" || key === "state") {
        if (!value.isWellFormed() || !value.length) return { state: "unsupported" };
        metadata[key] = value;
      } else if (key === "redacted") metadata[key] = true;
      else if (key === "exit_code" || key === "artifacts_omitted") metadata[key] = member[key]!;
      else metadata[key] = completionYamlString(value);
    }
    if (navigation?.state === "unavailable") metadata.run_files_unavailable = completionYamlString(navigation.reason);
    Object.assign(metadata, completionRootedFiles(row, member, safe, references.has(index) ? navigation : undefined));
    const parts: CompletionYamlPart[] = [];
    const add = (part: CompletionYamlPart) => { if (parts.length) parts.push({ marker: "\n" }); parts.push(part); };
    for (const [kind, text] of row.blocks) {
      if (!text.isWellFormed()) return { state: "unsupported" };
      // Only exact cut markers follow a body; every other warning is header metadata.
      if (kind === "marker" && !/^\[[0-9]+ characters omitted\]$/u.test(text) &&
          !(row.continuationLine !== undefined && text === `[Read from line ${row.continuationLine}]`)) {
        metadata.text_warnings ??= [];
        (metadata.text_warnings as CompletionYamlData[]).push(text);
      } else add(kind === "body" ? { body: text } : { marker: text });
    }
    if (safe.file_navigation !== undefined && !references.has(index)) {
      metadata.run_files_omission = { reason: "packet_byte_limit", shown: 0, omitted: 1, total: 1 };
    }
    packet.records.push({ metadata, parts });
  }
  const service: Record<string, CompletionYamlData> = { header_layout: completionYamlHeaderLayout };
  const omitted = safe.members.length - candidates.length;
  if (omitted) {
    service.omitted_results = omitted;
    const states: Record<string, CompletionYamlData> = {};
    for (const status of ["failed", "killed", "exited"] as const) {
      const count = ordered.slice(candidates.length).filter(member => member.status === status).length;
      if (count) states[status] = count;
    }
    if (Object.keys(states).length) service.omitted_states = states;
    if (!safe.inventory_source) service.inventory_warning = "No inventory reference is retained in this packet.";
  }
  if (safe.inventory_source) {
    const path = rootedCompletionPath(safe.inventory_source.path);
    service.result_inventory = { ...safe.inventory_source,
      ...(path ? { root: path.root, path: path.path } : { path: completionYamlString(safe.inventory_source.path) }) };
  }
  packet.service = service;
  const chunks: string[] = [];
  let bytes = 0;
  for (let index = 0; index < Math.max(1, packet.records.length); index++) {
    const row = packet.records[index];
    const bookkeeping: Record<string, CompletionYamlData> = index === 0
      ? { codec: completionYamlCodec, batch_id: packet.batchId, service } : {};
    if (row?.parts.length) bookkeeping.parts = row.parts.map((part): CompletionYamlData => "body" in part ? { body: part.body.length } : { marker: part.marker.length });
    const header = { ...row?.metadata, ...(Object.keys(bookkeeping).length ? { _completion: bookkeeping } : {}) };
    const rendered = renderCompletionCoreV1Metadata(header, completionYamlMaxBytes);
    if (rendered.state !== "available") return { state: rendered.reason === "metadata_too_large" ? "overbudget" : "unsupported" };
    if (rendered.text.includes("\n\n")) return { state: "unsupported" };
    const framed = !!row?.parts.length;
    chunks.push(framed ? `---\n${rendered.text}---\n` : rendered.text);
    for (const part of row?.parts ?? []) chunks.push("body" in part ? part.body : part.marker);
    if (index + 1 < packet.records.length) chunks.push(framed ? "\n\n" : "\n");
  }
  for (const chunk of chunks) bytes += Buffer.byteLength(chunk, "utf8");
  return bytes > completionYamlMaxBytes ? { state: "overbudget" } : { state: "prepared", bytes, chunks, packet };
}

function materializeCompletionYamlProjection(prepared: PreparedCompletionYamlProjection) {
  if (prepared.state !== "prepared") throw new CompletionYamlProjectionRefusal(prepared.state === "overbudget" ? "overbudget" : "unsupported_selected_data");
  const message = prepared.chunks.join("");
  const encoded = encodeCompletionYamlCarrier(prepared.packet);
  if (encoded.state !== "available" || encoded.text !== message || readCompletionYamlCarrier(message).state !== "available") {
    throw new CompletionYamlProjectionRefusal("compatibility_refused");
  }
  return { message, membersShown: prepared.packet.records.length };
}

function projectCompletionRecords(safe: RunCompletionBatch): { message: string; membersShown: number; textBudget: number } {
  const maxBytes = Limits.RUN_COMPLETION_MODEL_MAX_BYTES;
  const ordered = safe.members;
  const locations = new Map(safe.file_navigation?.map(item => [safe.members[item.member_index], item.locations]));
  const makeCandidates = (quota: number): CompletionRecordSelection[] => ordered.slice(0, Limits.RUN_DELIVERY_MODEL_MAX_MEMBERS)
    .map(member => ({ row: completionRecordRow(member, quota), navigation: locations.get(member) }));
  let candidates = makeCandidates(safe.text_budget ?? 0);
  const prepare = (count: number, refs: ReadonlySet<number>) => prepareCompletionYamlProjection(safe, candidates.slice(0, count), refs, ordered);
  const measure = (count: number, refs: ReadonlySet<number>): number => {
    const prepared = prepare(count, refs);
    if (prepared.state === "unsupported") throw new CompletionYamlProjectionRefusal("unsupported_selected_data");
    return prepared.state === "overbudget" ? Infinity : prepared.bytes;
  };
  // Validate selected facts even in rows that fitting may later omit.
  for (const [index, candidate] of candidates.entries()) {
    if (prepareCompletionYamlProjection(safe, [candidate], new Set([0]), [ordered[index]!]).state === "unsupported") {
      throw new CompletionYamlProjectionRefusal("unsupported_selected_data");
    }
  }
  let shown = 0, textBudget = safe.text_budget;
  let references = new Set<number>();
  const fitPrefix = (): void => {
    for (let count = 1; count <= candidates.length; count++) {
      if (count > shown && measure(count, references) <= maxBytes) shown = count;
    }
  };
  fitPrefix();
  if (textBudget === undefined) {
    const maximum = Math.floor(maxBytes / Math.max(1, candidates.length));
    const boundaries = [...new Set(ordered.slice(0, candidates.length).flatMap(member => {
      const output = member.primary_text?.output;
      const text = member.completion_text?.text ?? output?.preview ?? member.output;
      const size = output?.bytes_total ?? (text === undefined ? undefined : Buffer.byteLength(text));
      const points = size !== undefined && size <= maximum ? [size] : [];
      // Two displayed omitted counts can shrink together at decimal boundaries.
      // Their scalar positions need byte coordinates, including a possible CRLF retraction.
      if (output && text !== undefined) for (let power = 10; power <= output.chars_total; power *= 10) {
        const count = output.chars_total - power + 1;
        if (count <= 0 || count > text.length) continue;
        const scalars = [...text]; if (count > scalars.length) continue;
        const end = Buffer.byteLength(scalars.slice(0, count).join("")) + (scalars[count - 1] === "\r" && scalars[count] === "\n" ? 1 : 0);
        if (end <= maximum) points.push(end);
      }
      return points;
    }))].sort((a, b) => a - b);
    // Completing a value removes omission scaffolding: check those discontinuities before omitting rows.
    for (const point of boundaries) {
      if (shown === candidates.length) break;
      candidates = makeCandidates(point); fitPrefix();
    }
    const fits = (quota: number): boolean => {
      candidates = makeCandidates(quota);
      return measure(shown, references) <= maxBytes;
    };
    let low = 0, high = maximum, best = 0;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (fits(middle)) { best = middle; low = middle + 1; } else high = middle - 1;
    }
    // Cost is monotone between these count/scaffolding discontinuities, not across them.
    for (let index = 0; index < boundaries.length; index++) {
      const point = boundaries[index]!;
      if (point <= best || !fits(point)) continue;
      best = point; low = point + 1; high = (boundaries[index + 1] ?? maximum + 1) - 1;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        if (fits(middle)) { best = middle; low = middle + 1; } else high = middle - 1;
      }
    }
    textBudget = best; candidates = makeCandidates(best);
  }
  // Outcome rows have priority. References of wholly omitted results remain covered by their result omission/inventory.
  for (const item of safe.file_navigation ?? []) {
    const index = ordered.indexOf(safe.members[item.member_index]!);
    if (index >= shown) continue;
    const next = new Set(references); next.add(index);
    if (measure(shown, next) > maxBytes) break;
    references = next;
  }
  const result = materializeCompletionYamlProjection(prepare(shown, references));
  if (Buffer.byteLength(result.message, "utf8") > maxBytes) throw new Error("Run completion batch header exceeds the model byte limit");
  return { ...result, textBudget };
}

/** Freeze the share and selected text, not 64 independent 48KiB copies in the journal. */
function retainSharedCompletionTexts(batch: RunCompletionBatch, budget?: number): RunCompletionBatch {
  const textBudget = budget ?? projectCompletionRecords({ ...batch, text_budget: undefined }).textBudget;
  const selected = new Set(batch.members.slice(0, Limits.RUN_DELIVERY_MODEL_MAX_MEMBERS));
  return parseBatch({ ...batch, text_budget: textBudget, members: batch.members.map(member => {
    const { completion_text, ...rest } = member;
    return completion_text && selected.has(member)
      ? { ...rest, completion_text: projectRunCompletionText(completion_text.text, textBudget) } : rest;
  }) });
}

export function formatRunCompletionBatchMessage(batch: RunCompletionBatch): string {
  return projectCompletionRecords(parseBatch(batch)).message;
}

export interface RunCompletionPresentation {
  readonly format: typeof completionYamlCodec;
  readonly content_sha256: string;
}

export function projectRunCompletionBatchPresentation(batch: RunCompletionBatch): { content: string; presentation: RunCompletionPresentation } {
  const content = formatRunCompletionBatchMessage(batch);
  return { content, presentation: Object.freeze({ format: completionYamlCodec,
    content_sha256: createHash("sha256").update(content).digest("hex") }) };
}

export interface RunCompletionPresentationView {
  text: string;
  compact: boolean;
  segments?: readonly Readonly<{ kind: "header" | "body" | "marker" | "separator"; text: string }>[];
}

/** An invalid or missing hint reveals all content; other messages keep the host renderer. */
export function readRunCompletionPresentation(content: string, value: unknown): RunCompletionPresentationView | undefined {
  const core = readCompletionYamlCarrier(content);
  let declared = false;
  if (value !== null && typeof value === "object" && !utilTypes.isProxy(value)) {
    try { declared = Object.getOwnPropertyDescriptor(value, "format")?.value === completionYamlCodec; } catch { /* Not own data. */ }
  }
  if (core.state !== "available" && !declared) return undefined;
  const full: RunCompletionPresentationView = { text: content, compact: false };
  const hint = copyCompletionYamlData(value);
  if (core.state !== "available" || !completionYamlMapping(hint) ||
      !completionYamlKeys(hint, ["format", "content_sha256"]) || hint.format !== completionYamlCodec ||
      hint.content_sha256 !== createHash("sha256").update(content).digest("hex")) return full;
  const segments: NonNullable<RunCompletionPresentationView["segments"]>[number][] = [];
  // Packet facts are shown in the first header; the codec bookkeeping and layout marker stay hidden.
  const facts = Object.fromEntries(Object.entries(core.packet.service ?? {}).filter(([key]) => key !== "header_layout"));
  const header = (metadata: Record<string, CompletionYamlData>, framed: boolean): boolean => {
    const rendered = renderCompletionCoreV1Metadata(metadata, completionYamlMaxBytes);
    if (rendered.state !== "available") return false;
    segments.push({ kind: "header", text: framed ? `---\n${rendered.text}---` : rendered.text.replace(/\n$/u, "") });
    return true;
  };
  for (const [index, record] of core.packet.records.entries()) {
    if (index) segments.push({ kind: "separator", text: "\n" });
    const metadata = index === 0 && Object.keys(facts).length ? { ...record.metadata, delivery: facts } : record.metadata;
    if (!header(metadata, record.parts.length > 0)) return full;
    for (const part of record.parts) segments.push("body" in part ? { kind: "body", text: part.body } : { kind: "marker", text: part.marker });
  }
  if (!core.packet.records.length && !header(facts, false)) return full;
  return { text: segments.map(segment => segment.text).join("\n"), compact: true,
    segments: Object.freeze(segments.map(segment => Object.freeze(segment))) };
}

export type CompletionYamlData = null | boolean | number | string | CompletionYamlData[] | { [key: string]: CompletionYamlData };
export type CompletionYamlPart = { body: string } | { marker: string };
export interface CompletionYamlPacket {
  batchId: string;
  records: { metadata: Record<string, CompletionYamlData>; parts: CompletionYamlPart[] }[];
  service?: Record<string, CompletionYamlData>;
}
export interface CompletionYamlBlock {
  kind: "header" | "body" | "marker" | "separator";
  start: number;
  end: number;
  record: number;
  part?: number;
}
type CompletionYamlUnavailable = { state: "unavailable" };
const completionYamlCodec = "completion_yaml_core_v1";
/** Names the card layout inside the packet. */
const completionYamlHeaderLayout = "rooted_files_v4";
const completionYamlServiceKey = "_completion";
const completionYamlMaxBytes = 49152;

// Snapshot only own data: never coerce or invoke caller accessors/serialization hooks.
function copyCompletionYamlData(input: unknown): CompletionYamlData | undefined {
  let remaining = completionYamlMaxBytes;
  const active = new Set<object>();
  const copy = (value: unknown, depth: number): CompletionYamlData | undefined => {
    if (--remaining < 0 || depth > 64) return undefined;
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0) ? value : undefined;
    if (typeof value === "string") {
      remaining -= Buffer.byteLength(value, "utf8");
      return remaining >= 0 && value.isWellFormed() ? value : undefined;
    }
    if (!value || typeof value !== "object" || utilTypes.isProxy(value) || active.has(value)) return undefined;
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return undefined;
    const output: CompletionYamlData[] | Record<string, CompletionYamlData> = array ? [] : {};
    const length = array ? Object.getOwnPropertyDescriptor(value, "length")?.value : undefined;
    if (array && (!Number.isSafeInteger(length) || length < 0 || length > remaining)) return undefined;
    active.add(value);
    let count = 0;
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || !key.isWellFormed() || (array && key !== String(count))) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) return undefined;
      remaining -= Buffer.byteLength(key, "utf8");
      const child = copy(descriptor.value, depth + 1);
      if (child === undefined) return undefined;
      Object.defineProperty(output, key, { value: child, enumerable: true, writable: true, configurable: true });
      count++;
    }
    active.delete(value);
    return array && count !== length ? undefined : output;
  };
  try { return copy(input, 0); } catch { return undefined; }
}

function completionYamlMapping(value: unknown): value is Record<string, CompletionYamlData> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function completionYamlKeys(value: Record<string, CompletionYamlData>, required: string[], optional: string[] = []): boolean {
  return required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

/**
 * Data-only completion carrier, not source/privacy/identity/acceptance authority.
 * Grammar: canonical YAML headers, no physical blank lines. Bare headers end LF;
 * another record adds LF. Body headers are --- LF / YAML / --- LF then raw parts;
 * another record adds LF LF, independently of authored trailing CR/LF. Parts are
 * ordered single-key body/marker UTF-16 lengths, never offsets. Only the first
 * _completion carries codec/batch_id/service. Absent body is DTO parts:[] (no
 * wire parts); selected empty body is body:0 and has a closed header. Zero rows
 * is one bare service-only header requiring nonempty selected service facts.
 * Capture calls this after fitting; the carrier itself does not clip, fit, read sources or admit work.
 */
export function encodeCompletionYamlCarrier(input: unknown): { state: "available"; text: string } | CompletionYamlUnavailable {
  const unavailable: CompletionYamlUnavailable = { state: "unavailable" };
  const packet = copyCompletionYamlData(input);
  if (!completionYamlMapping(packet) || !completionYamlKeys(packet, ["batchId", "records"], ["service"]) ||
      typeof packet.batchId !== "string" || !packet.batchId.length || !Array.isArray(packet.records) || packet.records.length > 64 ||
      (Object.hasOwn(packet, "service") && (!completionYamlMapping(packet.service) || !Object.keys(packet.service).length)) ||
      (!packet.records.length && !Object.hasOwn(packet, "service"))) return unavailable;
  const localSingleton = packet.records.length === 1 && completionYamlMapping(packet.service) && packet.service.header_layout === completionYamlHeaderLayout;
  const rows: string[] = [];
  for (let index = 0; index < Math.max(1, packet.records.length); index++) {
    const row: CompletionYamlData | undefined = packet.records[index];
    const header: Record<string, CompletionYamlData> = {};
    const service: Record<string, CompletionYamlData> = {};
    if (index === 0) {
      service.codec = completionYamlCodec;
      service.batch_id = packet.batchId;
      if (Object.hasOwn(packet, "service")) service.service = packet.service!;
    }
    const raw: string[] = [], lengths: CompletionYamlData[] = [];
    if (packet.records.length) {
      if (!completionYamlMapping(row) || !completionYamlKeys(row, ["metadata", "parts"]) ||
          !completionYamlMapping(row.metadata) || !Array.isArray(row.parts)) return unavailable;
      const meta = row.metadata;
      const validIndex = localSingleton ? !Object.hasOwn(meta, "index")
        : typeof meta.index === "number" && Number.isSafeInteger(meta.index) && meta.index >= 0;
      if (!validIndex ||
          typeof meta.run !== "string" || !meta.run.length || typeof meta.state !== "string" || !meta.state.length ||
          Object.hasOwn(meta, completionYamlServiceKey) ||
          // JS enumerates array-index keys before semantic core fields; do not silently reorder the header.
          Object.keys(meta).some(key => /^(0|[1-9]\d*)$/u.test(key) && Number(key) < 4294967295)) return unavailable;
      for (const key of [...(localSingleton ? [] : ["index"]), "run", "state", ...Object.keys(meta).filter(key => !["index", "run", "state"].includes(key))]) {
        Object.defineProperty(header, key, { value: meta[key]!, enumerable: true });
      }
      let hasBody = false;
      for (const part of row.parts) {
        if (!completionYamlMapping(part) || Object.keys(part).length !== 1) return unavailable;
        const key = Object.keys(part)[0]!;
        if ((key !== "body" && key !== "marker") || typeof part[key] !== "string") return unavailable;
        if (key === "body") hasBody = true;
        lengths.push({ [key]: part[key].length });
        raw.push(part[key]);
      }
      // An explicit selected empty body is real; empty markers alone cannot justify a wrapper.
      if (lengths.length && !hasBody && raw.every(text => text.length === 0)) return unavailable;
      if (lengths.length) service.parts = lengths;
    }
    if (Object.keys(service).length) header[completionYamlServiceKey] = service;
    const rendered = renderCompletionCoreV1Metadata(header, completionYamlMaxBytes);
    if (rendered.state !== "available" || rendered.text.includes("\n\n")) return unavailable;
    const text = lengths.length ? `---\n${rendered.text}---\n${raw.join("")}` : rendered.text;
    rows.push(text + (index + 1 < packet.records.length ? (lengths.length ? "\n\n" : "\n") : ""));
  }
  const text = rows.join("");
  return Buffer.byteLength(text, "utf8") <= completionYamlMaxBytes ? { state: "available", text } : unavailable;
}

/** Strict whole-carrier decoder. Derived ranges are consistency data, never authenticity. */
export function readCompletionYamlCarrier(input: unknown):
  { state: "available"; packet: CompletionYamlPacket; blocks: CompletionYamlBlock[] } | CompletionYamlUnavailable {
  const unavailable: CompletionYamlUnavailable = { state: "unavailable" };
  if (typeof input !== "string" || !input.isWellFormed() || !input.length || Buffer.byteLength(input, "utf8") > completionYamlMaxBytes) return unavailable;
  try {
    let cursor = 0;
    const packet: CompletionYamlPacket = { batchId: "", records: [] };
    const blocks: CompletionYamlBlock[] = [];
    while (cursor < input.length) {
      if (packet.records.length >= 64) return unavailable;
      const record = packet.records.length, start = cursor, framed = input.startsWith("---\n", cursor);
      let yaml: string;
      if (framed) {
        const close = input.indexOf("\n---\n", cursor + 4);
        if (close < 0) return unavailable;
        yaml = input.slice(cursor + 4, close + 1);
        cursor = close + 5;
      } else {
        const close = input.indexOf("\n\n", cursor);
        cursor = close < 0 ? input.length : close + 1;
        yaml = input.slice(start, cursor);
      }
      const document = parseDocument(yaml, { version: "1.2", schema: "core", uniqueKeys: true });
      if (document.errors.length || document.warnings.length) return unavailable;
      const header: unknown = document.toJS({ maxAliasCount: 0 });
      if (!completionYamlMapping(header)) return unavailable;
      const canonical = renderCompletionCoreV1Metadata(header, completionYamlMaxBytes);
      if (canonical.state !== "available" || canonical.text !== yaml) return unavailable;
      const service = header[completionYamlServiceKey];
      if (record === 0) {
        if (!completionYamlMapping(service) || !completionYamlKeys(service, ["codec", "batch_id"], ["parts", "service"]) ||
            service.codec !== completionYamlCodec || typeof service.batch_id !== "string" || !service.batch_id.length) return unavailable;
        packet.batchId = service.batch_id;
        if (Object.hasOwn(service, "service")) {
          if (!completionYamlMapping(service.service) || !Object.keys(service.service).length) return unavailable;
          packet.service = service.service;
        }
      } else if (service !== undefined && (!completionYamlMapping(service) || !completionYamlKeys(service, ["parts"]))) return unavailable;
      blocks.push({ kind: "header", start, end: cursor, record });
      delete header[completionYamlServiceKey];
      const lengths = completionYamlMapping(service) ? service.parts : undefined;
      if (framed ? !Array.isArray(lengths) || !lengths.length : lengths !== undefined) return unavailable;
      const parts: CompletionYamlPart[] = [];
      if (Array.isArray(lengths)) {
        for (const descriptor of lengths) {
          if (!completionYamlMapping(descriptor) || Object.keys(descriptor).length !== 1) return unavailable;
          const key = Object.keys(descriptor)[0]!;
          const length = descriptor[key];
          if ((key !== "body" && key !== "marker") || typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > input.length - cursor) return unavailable;
          const text = input.slice(cursor, cursor + length);
          if (!text.isWellFormed()) return unavailable;
          parts.push(key === "body" ? { body: text } : { marker: text });
          blocks.push({ kind: key, start: cursor, end: cursor + length, record, part: parts.length - 1 });
          cursor += length;
        }
      }
      if (!Object.keys(header).length) {
        if (record !== 0 || framed || !packet.service || cursor !== input.length) return unavailable;
      } else packet.records.push({ metadata: header, parts });
      if (cursor < input.length) {
        const gap = framed ? "\n\n" : "\n";
        if (!input.startsWith(gap, cursor)) return unavailable;
        blocks.push({ kind: "separator", start: cursor, end: cursor + gap.length, record });
        cursor += gap.length;
        if (cursor === input.length) return unavailable;
      }
    }
    const encoded = encodeCompletionYamlCarrier(packet);
    return encoded.state === "available" && encoded.text === input ? { state: "available", packet, blocks } : unavailable;
  } catch { return unavailable; }
}
