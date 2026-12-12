/**
 * Recipe Control contract.
 * Zones: actor-local action declarations, normalization, reserved-action fencing
 * Owns pure Recipe control validation; Recipe loading and Run capture stay in recipe/run domains.
 */
export declare function normalizeRecipeControl(value: unknown): string[] | undefined;
/** Only explicit input declarations opt a Recipe action into interactive use.
 * Keep persisted control names and their strict reader backwards compatible. */
export type ControlInputMode = "none" | "required";
export type ControlInputs = Record<string, ControlInputMode>;
export declare function resolveRecipeControl(value: unknown): {
    control?: string[];
    control_inputs?: ControlInputs;
};
/** Persisted names remain authoritative. Input metadata can only narrow them. */
export declare function readControlInputs(actions: readonly string[], raw: unknown): Readonly<ControlInputs>;
export declare function controlInputMismatch(mode: ControlInputMode | undefined, input: unknown): "Control action requires input" | "Control action takes no input" | undefined;
export declare function assertRecipeHasNoMailbox(recipe: Record<string, unknown>): void;
