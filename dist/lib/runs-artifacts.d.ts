/**
 * Owns: Run-root collision names, artifact path expansion and checked body-free reference observation.
 * Excludes: generation admission, export publication, directory scans and production/immutable-content proof.
 */
/** Files a Run owns at its root; a declared output may not impersonate one of them. */
export declare const RUN_CANONICAL_ROOT_FILES: readonly [".run-state.json", "controls.jsonl", "endpoint.json", "steps.json", "result.json", "run.json", "stderr.txt", "stdout.txt", "terminal-handled.json", "trace.jsonl"];
export declare function isRunStepFile(name: string): boolean;
export declare function runLaunchRequestFileName(id: string): string;
export declare function isRunLaunchRequestFile(name: string): boolean;
/** One declaration may name an external output or its own subdirectory, never a canonical record. */
export declare function shadowsCanonicalRunFile(path: string, stateDir: string, cwd: string): boolean;
export type RunArtifactDeclaration = string | {
    path: string;
    kind?: string;
    media_type?: string;
    required?: boolean;
};
export interface RunArtifactReference {
    readonly name: string;
    readonly path: string;
    readonly kind?: string;
    readonly media_type?: string;
    readonly required?: boolean;
}
export type RunArtifactReferencesReading = {
    readonly state: "available";
    readonly references: readonly Readonly<RunArtifactReference>[];
} | {
    readonly state: "unavailable";
    readonly reason: "artifact_declarations_invalid" | "artifact_base_unavailable";
};
export type RunArtifactObservation = Readonly<RunArtifactReference & {
    availability: "available" | "missing" | "unavailable";
    bytes_total?: number;
    modified_at?: string;
    reason?: "artifact_not_regular" | "artifact_changed" | "artifact_unreadable" | "artifact_size_unavailable";
}>;
/** Captured paths only: no placeholder/environment expansion, directory discovery or fallback to this process's cwd. */
export declare function describeRunArtifactReferences(artifacts: unknown, cwd: unknown): RunArtifactReferencesReading;
/** Recheck a selected target's original stamp or first absence; never take a second sample to replace it. */
export declare function observeCheckedRunArtifactReference(reference: Readonly<RunArtifactReference>): () => RunArtifactObservation;
export declare function resolveArtifactPaths(artifacts: Record<string, RunArtifactDeclaration> | undefined, values: Record<string, unknown>): Record<string, RunArtifactDeclaration> | undefined;
