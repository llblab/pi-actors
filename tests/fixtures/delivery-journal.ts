/**
 * Fixture-only shorthand over the session delivery journal: it initializes the owner's
 * session journal on first use, which the product does at session start.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";

import { directRunSessionPaths } from "../../lib/paths.ts";
import {
  admitDirectRunCompletionBatch,
  admitDirectRunSteerEnvelope,
  advanceDirectRunCompletionBatch,
  advanceDirectRunSteer,
  encodeEmptyRunDeliveryJournal,
  observeDirectRunDeliveryJournal,
  type AdmitRunCompletionBatchInput,
  type AdmitRunSteerEnvelopeInput,
  type RunDeliveryJournal,
  type RunDeliveryTransitionInput,
  type RunSteerTransitionInput,
} from "../../lib/run-delivery.ts";

const current = () => true;

export function getRunDeliveryJournalPath(root: string, ownerId: string): string {
  return directRunSessionPaths(root, ownerId)!.deliveryPath;
}

export function ensureRunDeliveryJournal(root: string, ownerId: string): string {
  const paths = directRunSessionPaths(root, ownerId)!;
  if (!existsSync(paths.deliveryPath)) {
    mkdirSync(paths.directory, { recursive: true });
    writeFileSync(paths.deliveryPath, encodeEmptyRunDeliveryJournal(ownerId), { flag: "wx" });
  }
  return paths.deliveryPath;
}

export function readRunDeliveryJournal(root: string, ownerId: string): RunDeliveryJournal {
  return existsSync(getRunDeliveryJournalPath(root, ownerId))
    ? observeDirectRunDeliveryJournal(root, ownerId).journal
    : JSON.parse(encodeEmptyRunDeliveryJournal(ownerId)) as RunDeliveryJournal;
}

export function admitRunCompletionBatch(input: AdmitRunCompletionBatchInput) {
  ensureRunDeliveryJournal(input.tempDir, input.ownerId);
  return admitDirectRunCompletionBatch(input);
}

function advanceBatch(input: RunDeliveryTransitionInput, transition: Parameters<typeof advanceDirectRunCompletionBatch>[1]): boolean {
  ensureRunDeliveryJournal(input.tempDir, input.ownerId);
  return advanceDirectRunCompletionBatch(input, transition);
}
export const markRunCompletionBatchQueued = (input: RunDeliveryTransitionInput) => advanceBatch(input, { kind: "queued" });
export const markRunCompletionBatchPresented = (input: RunDeliveryTransitionInput) => advanceBatch(input, { kind: "presented" });
export const finalizeRunCompletionBatch = (input: RunDeliveryTransitionInput) => advanceBatch(input, { kind: "finalize" });
export const recordRunCompletionBatchDeliveryFailure = (input: RunDeliveryTransitionInput & { error: unknown }) =>
  advanceBatch(input, { kind: "failure", error: input.error });

export function admitRunSteerEnvelope(input: AdmitRunSteerEnvelopeInput) {
  ensureRunDeliveryJournal(input.tempDir, input.ownerId);
  return admitDirectRunSteerEnvelope(input, current);
}

function advanceSteer(input: RunSteerTransitionInput, transition: Parameters<typeof advanceDirectRunSteer>[1]): boolean {
  ensureRunDeliveryJournal(input.tempDir, input.ownerId);
  return advanceDirectRunSteer(input, transition, current);
}
export const markRunSteerQueued = (input: RunSteerTransitionInput) => advanceSteer(input, { kind: "queued" });
export const resetRunSteerPending = (input: RunSteerTransitionInput) => advanceSteer(input, { kind: "pending" });
export const markRunSteerPresented = (input: RunSteerTransitionInput) => advanceSteer(input, { kind: "presented" });
export const finalizeRunSteer = (input: RunSteerTransitionInput) => advanceSteer(input, { kind: "finalize" });
export const recordRunSteerDeliveryFailure = (input: RunSteerTransitionInput & { error: unknown }) =>
  advanceSteer(input, { kind: "failure", error: input.error });
