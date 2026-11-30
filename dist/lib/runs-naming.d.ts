/**
 * Session-scoped Run naming and name reservation.
 * Zones: session namespaces, recipe-derived name stems, ordinal allocation
 * Owns: launch name normalization, flat name admission, stem derivation and reservation ledger.
 * Excludes: session identity, Run lifecycle, launching, directory preparation, retention and Control.
 */
export declare const DIRECT_RUN_NAME_LEDGER_SCHEMA = "run-names-v2";
/** One Run name bound shared by allocation, lookup and every delivery record that carries a Run name. */
export declare const RUN_NAME_MAX_LENGTH = 200;
export type RunNameRequest = {
    readonly kind: "auto";
    readonly stem?: string;
} | {
    readonly kind: "explicit";
    readonly name: string;
};
export type RunNameRefusalReason = "ledger_invalid" | "name_invalid" | "name_space_exhausted" | "run_name_taken" | "session_unavailable";
export type RunNameReservation = {
    readonly state: "reserved";
    readonly name: string;
    readonly ordinal?: number;
    readonly recipe: string;
    readonly session: string;
    readonly state_dir: string;
} | {
    readonly state: "refused";
    readonly reason: RunNameRefusalReason;
};
type LedgerNames = Record<string, {
    readonly ordinal?: number;
    readonly recipe: string;
    readonly reserved_at: string;
}>;
/** Early syntax check on the normalized launch candidate; this does not admit a flat address. */
export declare function assertLaunchRunNameSyntax(value: string | undefined): void;
/** A stored name may not take a session support slot, end in a dot, or use a device alias. */
export declare function isDirectRunName(value: string): boolean;
/** Recipe-derived stem: the Recipe's own name, never a caller path or a generated timestamp. */
export declare function recipeStem(identity: string | undefined): string;
/** Direct naming codec; producing empty bytes neither creates nor resets a ledger. */
export declare function encodeDirectRunNameLedger(ownerId: string, names?: Readonly<LedgerNames>): string;
/** Existing ledger bytes only; the caller must bind the enclosing session. */
export declare function observeDirectRunNameLedger(path: string, ownerId: string): {
    names: Readonly<LedgerNames>;
    keys: ReadonlySet<string>;
    unchanged(): boolean;
} | undefined;
/** The caller admits the exact live session; reservation consumes its existing, owner-bound ledger only. */
export declare function reserveDirectRunName(root: string, ownerId: string, recipe: string, request: RunNameRequest | {
    readonly kind: "reenter";
    readonly name: string;
}, options?: {
    readonly now?: () => Date;
    readonly sessionIsCurrent?: () => boolean;
}): RunNameReservation;
export {};
