/**
 * Recipe Control contract.
 * Zones: actor-local action declarations, normalization, reserved-action fencing
 * Owns pure Recipe control validation; Recipe loading and Run capture stay in recipe/run domains.
 */

import * as Control from "./control.ts";
import * as Limits from "./limits.ts";

const RUNTIME_RUN_ACTIONS = new Set(["kill"]);

export function normalizeRecipeControl(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error("recipe.control must be an array of action strings");
  }
  const actions: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error("recipe.control actions must be non-empty strings");
    }
    const action = raw.trim();
    if (!Control.isControlAction(action)) {
      throw new Error(`invalid recipe.control action: ${action}`);
    }
    if (action.length > Limits.CONTROL_ACTION_MAX_LENGTH) {
      throw new Error(
        `recipe.control action exceeds ${Limits.CONTROL_ACTION_MAX_LENGTH} ASCII characters: ${action}`,
      );
    }
    if (RUNTIME_RUN_ACTIONS.has(action)) {
      throw new Error(
        `recipe.control action is runtime-reserved and must not be declared: ${action}`,
      );
    }
    if (seen.has(action)) {
      throw new Error(`duplicate recipe.control action: ${action}`);
    }
    seen.add(action);
    actions.push(action);
  }
  return actions;
}

/** Only explicit input declarations opt a Recipe action into interactive use.
 * Keep persisted control names and their strict reader backwards compatible. */
export type ControlInputMode = "none" | "required";
export type ControlInputs = Record<string, ControlInputMode>;

export function resolveRecipeControl(value: unknown): { control?: string[]; control_inputs?: ControlInputs } {
  if (!Array.isArray(value)) {
    if (value === undefined) return {};
    throw new Error("recipe.control must be an array of action strings or declarations");
  }
  const inputs: ControlInputs = {};
  const names = value.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    if (Object.keys(item).length !== 2 || !Object.hasOwn(item, "action") || !Object.hasOwn(item, "input") ||
        typeof item.action !== "string" || (item.input !== "none" && item.input !== "required"))
      throw new Error("recipe.control requires { action, input: none | required }");
    inputs[item.action.trim()] = item.input;
    return item.action;
  });
  const control = normalizeRecipeControl(names);
  return { control, ...(Object.keys(inputs).length ? { control_inputs: inputs } : {}) };
}

export function assertRecipeHasNoMailbox(recipe: Record<string, unknown>): void {
  if (Object.hasOwn(recipe, "mailbox")) {
    throw new Error(
      "recipe.mailbox was removed; replace it with control: [\"action\"] for actor-local inputs and emit Trace events for outputs",
    );
  }
}
