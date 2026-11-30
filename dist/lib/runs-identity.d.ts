/**
 * Owns: bounded Run owner and generation observations.
 * Excludes: evidence access, model exposure authorization, lifecycle admission and native authority.
 */
export interface RunRecordIdentity {
    readonly run: string;
    readonly run_instance_id: string;
    readonly ownerId?: string;
}
export type RunIdentityReading = {
    readonly state: "available";
    readonly identity: Readonly<RunRecordIdentity>;
    readonly local_path: string;
    readonly unchanged: () => boolean;
    readonly direct_attention?: "normal" | "silent";
    readonly direct_inspectable?: true;
} | {
    readonly state: "unavailable";
    readonly reason: "identity_unavailable" | "identity_mismatch" | "observation_changed";
};
/** Check the expected Run, owner and generation against the marker and metadata; grant no body/work authority. */
export declare function readRunIdentity(stateDir: string, expected: unknown): Readonly<RunIdentityReading>;
/** Discovery learns the generation of one exact owner/name; it does not replace generation-bound consumers. */
export declare function observeNamedRunIdentity(stateDir: string, run: string, ownerId: string): Readonly<RunIdentityReading>;
