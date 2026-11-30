/**
 * Session-scoped Run naming and name reservation.
 * Zones: session namespaces, recipe-derived name stems, ordinal allocation
 * Owns: launch name normalization, flat name admission, stem derivation and reservation ledger.
 * Excludes: session identity, Run lifecycle, launching, directory preparation, retention and Control.
 */

import { basename, join } from "node:path";

import { withFileMutationLock, writeTextAtomic } from "./file-state.ts";
import { observeDirectRunSessionDirectories } from "./runs-ownership.ts";
import { observeStateJson } from "./state-readers.ts";
export const DIRECT_RUN_NAME_LEDGER_SCHEMA = "run-names-v2";
/** One Run name bound shared by allocation, lookup and every delivery record that carries a Run name. */
export const RUN_NAME_MAX_LENGTH = 200;
const MAX_STEM_LENGTH = 48;
const MAX_ALLOCATION_ATTEMPTS = 1_000;
const MAX_LEDGER_ENTRIES = 50_000;
const MAX_DIRECT_LEDGER_BYTES = 32 * 1024 * 1024;

export type RunNameRequest =
  | { readonly kind: "auto"; readonly stem?: string }
  | { readonly kind: "explicit"; readonly name: string };

export type RunNameRefusalReason =
  | "ledger_invalid"
  | "name_invalid"
  | "name_space_exhausted"
  | "run_name_taken"
  | "session_unavailable";

export type RunNameReservation =
  | { readonly state: "reserved"; readonly name: string; readonly ordinal?: number;
      readonly recipe: string; readonly session: string; readonly state_dir: string }
  | { readonly state: "refused"; readonly reason: RunNameRefusalReason };

type LedgerNames = Record<string, { readonly ordinal?: number; readonly recipe: string; readonly reserved_at: string }>;
/** Windows device aliases are not portable path components, with or without an extension. */
const DEVICE_ALIAS = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/iu;

const RUN_NAME_SYNTAX = /^[A-Za-z0-9_.-]+$/u;

/** Early syntax check on the normalized launch candidate; this does not admit a flat address. */
export function assertLaunchRunNameSyntax(value: string | undefined): void {
  const run = (value || `run-${Date.now()}`).trim();
  if (!RUN_NAME_SYNTAX.test(run)) {
    throw new Error("Run id may contain only letters, numbers, dot, underscore, and dash.");
  }
}

/** A stored name may not take a session support slot, end in a dot, or use a device alias. */
export function isDirectRunName(value: string): boolean {
  return value.length > 0 && value.length <= RUN_NAME_MAX_LENGTH && RUN_NAME_SYNTAX.test(value) &&
    !value.startsWith(".") && !value.endsWith(".") && !DEVICE_ALIAS.test(value);
}

/** Recipe-derived stem: the Recipe's own name, never a caller path or a generated timestamp. */
export function recipeStem(identity: string | undefined): string {
  if (typeof identity !== "string") return "run";
  const tail = identity.includes("/") ? identity.slice(identity.lastIndexOf("/") + 1) : identity;
  const stripped = basename(tail.trim(), tail.trim().endsWith(".md") ? ".md" : ".json");
  const sanitized = stripped.replace(/[^A-Za-z0-9_.-]+/gu, "-").replace(/^[.-]+/u, "").replace(/[.-]+$/u, "");
  if (!sanitized) return "run";
  return sanitized.length > MAX_STEM_LENGTH ? sanitized.slice(0, MAX_STEM_LENGTH) : sanitized;
}

function decodeLedgerNames(names: unknown, entries: LedgerNames, admitName: (name: string) => boolean): Readonly<LedgerNames> | undefined {
  if (!names || typeof names !== "object" || Array.isArray(names)) return undefined;
  for (const [name, value] of Object.entries(names as Record<string, unknown>)) {
    if (!admitName(name) || !value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const item = value as Record<string, unknown>;
    if (Object.keys(item).some(key => !["ordinal", "recipe", "reserved_at"].includes(key))) return undefined;
    if (typeof item.recipe !== "string" || typeof item.reserved_at !== "string" ||
      (item.ordinal !== undefined && (!Number.isSafeInteger(item.ordinal) || (item.ordinal as number) < 0))) return undefined;
    entries[name] = { ...(item.ordinal === undefined ? {} : { ordinal: item.ordinal as number }), recipe: item.recipe, reserved_at: item.reserved_at };
  }
  return Object.freeze(entries);
}

function selectUnusedName(choice: "explicit" | "auto", requested: string, stem: string,
  isName: (name: string) => boolean, isTaken: (name: string) => boolean): RunNameRefusalReason | { name: string; ordinal?: number } {
  if (choice === "explicit") return isTaken(requested) ? "run_name_taken" : { name: requested };
  for (let ordinal = 0; ordinal < MAX_ALLOCATION_ATTEMPTS; ordinal++) {
    const name = `${stem}-${ordinal}`;
    if (!isName(name)) return "name_invalid";
    if (!isTaken(name)) return { name, ordinal };
  }
  return "name_space_exhausted";
}

/** Direct naming codec; producing empty bytes neither creates nor resets a ledger. */
export function encodeDirectRunNameLedger(ownerId: string, names: Readonly<LedgerNames> = {}): string {
  return `${JSON.stringify({ schema: DIRECT_RUN_NAME_LEDGER_SCHEMA, owner_id: ownerId, names }, null, 2)}\n`;
}

/** Existing ledger bytes only; the caller must bind the enclosing session. */
export function observeDirectRunNameLedger(path: string, ownerId: string): { names: Readonly<LedgerNames>; keys: ReadonlySet<string>; unchanged(): boolean } | undefined {
  let leaf: ReturnType<typeof observeStateJson>;
  try { leaf = observeStateJson(path, MAX_DIRECT_LEDGER_BYTES, { requireSingleLink: true }); } catch { return undefined; }
  const { value, unchanged } = leaf;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.schema !== DIRECT_RUN_NAME_LEDGER_SCHEMA || record.owner_id !== ownerId || Object.keys(record).length !== 3 || !Object.hasOwn(record, "names")) return undefined;
  const keys = new Set<string>();
  const names = decodeLedgerNames(record.names, Object.create(null), name => {
    if (!isDirectRunName(name) || keys.size >= MAX_LEDGER_ENTRIES) return false;
    const folded = name.toLowerCase();
    if (keys.has(folded)) return false;
    keys.add(folded);
    return true;
  });
  if (!names) return undefined;
  return unchanged() ? { names, keys, unchanged } : undefined;
}

/** The caller admits the exact live session; reservation consumes its existing, owner-bound ledger only. */
export function reserveDirectRunName(root: string, ownerId: string, recipe: string,
  request: RunNameRequest | { readonly kind: "reenter"; readonly name: string },
  options: { readonly now?: () => Date; readonly sessionIsCurrent?: () => boolean } = {}): RunNameReservation {
  const refused = (reason: RunNameRefusalReason): RunNameReservation => Object.freeze({ state: "refused", reason });
  const current = () => options.sessionIsCurrent === undefined || options.sessionIsCurrent() === true;
  if (!current()) return refused("session_unavailable");
  if (typeof recipe !== "string" || recipe.length === 0) return refused("name_invalid");
  const { kind } = request;
  const requested = kind === "auto" ? "" : request.name;
  if (kind !== "auto" && !isDirectRunName(requested)) return refused("name_invalid");
  const stem = kind === "auto" ? recipeStem(request.stem ?? recipe) : "";
  const observed = observeDirectRunSessionDirectories(root, ownerId);
  if (observed.state !== "observed") return refused("session_unavailable");
  const { directory, ledgerPath } = observed.paths;
  if (!current()) return refused("session_unavailable");
  return withFileMutationLock(ledgerPath, () => {
    if (!current()) return refused("session_unavailable");
    if (!observed.unchanged()) return refused("ledger_invalid");
    const ledger = observeDirectRunNameLedger(ledgerPath, ownerId);
    if (!current()) return refused("session_unavailable");
    if (!ledger || !observed.unchanged()) return refused("ledger_invalid");
    const retained = kind === "reenter" && Object.hasOwn(ledger.names, requested);
    const selection = retained ? { name: requested }
      : selectUnusedName(kind === "reenter" ? "explicit" : kind, requested, stem, isDirectRunName, name => ledger.keys.has(name.toLowerCase()));
    if (typeof selection === "string") return refused(selection);
    const { name, ordinal } = selection;
    if (!retained) {
      if (ledger.keys.size >= MAX_LEDGER_ENTRIES) return refused("name_space_exhausted");
      const reservedAt = (options.now ?? (() => new Date()))().toISOString();
      const text = encodeDirectRunNameLedger(ownerId,
        { ...ledger.names, [name]: { ...(ordinal === undefined ? {} : { ordinal }), recipe, reserved_at: reservedAt } });
      if (Buffer.byteLength(text, "utf8") > MAX_DIRECT_LEDGER_BYTES) return refused("name_space_exhausted");
      const recheck = () => {
        if (!current()) throw new Error("Direct Run session changed before name publication");
        if (!observed.unchanged() || !ledger.unchanged()) throw new Error("Direct Run name ledger changed before publication");
      };
      recheck();
      writeTextAtomic(ledgerPath, text, { createParent: false, onBeforeReplace: recheck });
    } else if (!observed.unchanged() || !ledger.unchanged()) return refused("ledger_invalid");
    return Object.freeze({ state: "reserved", ...selection, recipe, session: ownerId, state_dir: join(directory, name) });
  });
}
