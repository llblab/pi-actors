/**
 * Current model/thinking propagation helpers
 * Zones: pi session context, recipe inheritance
 * Owns current model/thinking extraction from Pi tool contexts and implicit command-template values.
 */

import {
  selectRepeatInput,
  resolveInheritedDefaultReferences,
  resolveProfilePlaceholders,
  scopeNestedTemplateParams,
  shouldRunCommandTemplateNode,
  type CommandTemplateActorProfile,
  type CommandTemplateValue,
} from "./command-templates.ts";

export interface CurrentModelContext {
  currentThinking?: unknown;
  getThinkingLevel?: () => unknown;
  model?: {
    id?: unknown;
    modelId?: unknown;
    provider?: unknown;
  };
  sessionManager?: {
    getBranch?: () => unknown[];
    getSessionId?: () => string;
  };
  thinkingLevel?: unknown;
}

export const CURRENT_MODEL_VALUE_KEY = "current_model";
export const CURRENT_THINKING_VALUE_KEY = "current_thinking";

export type CurrentPolicySource =
  | "explicit"
  | "inherited"
  | "mixed"
  | "unresolved"
  | "unused";

export interface CurrentPolicyAxisProvenance {
  explicit_keys?: string[];
  inherited_keys?: string[];
  source: CurrentPolicySource;
  unresolved_keys?: string[];
  value?: string;
}

export interface CurrentPolicyProvenance {
  model: CurrentPolicyAxisProvenance;
  thinking: CurrentPolicyAxisProvenance;
}

export function getCurrentModelPattern(
  ctx: CurrentModelContext | undefined,
): string | undefined {
  const provider = ctx?.model?.provider;
  const id = ctx?.model?.id ?? ctx?.model?.modelId;
  if (typeof provider !== "string" || !provider.trim()) return undefined;
  if (typeof id !== "string" || !id.trim()) return undefined;
  return `${provider.trim()}/${id.trim()}`;
}

function normalizeThinkingLevel(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function getSessionThinkingLevel(
  ctx: CurrentModelContext | undefined,
): string | undefined {
  const branch = ctx?.sessionManager?.getBranch?.();
  if (!Array.isArray(branch)) return undefined;
  for (const entry of [...branch].reverse()) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (record.type !== "thinking_level_change") continue;
    const level = normalizeThinkingLevel(record.thinkingLevel);
    if (level) return level;
  }
  return undefined;
}

export function getCurrentThinkingLevel(
  ctx: CurrentModelContext | undefined,
): string | undefined {
  return (
    normalizeThinkingLevel(ctx?.currentThinking) ??
    normalizeThinkingLevel(ctx?.thinkingLevel) ??
    normalizeThinkingLevel(ctx?.getThinkingLevel?.()) ??
    getSessionThinkingLevel(ctx)
  );
}

export function withCurrentModelValues<T extends Record<string, unknown>>(
  values: T,
  ctx: CurrentModelContext | undefined,
): T & Record<string, unknown> {
  const currentModel = getCurrentModelPattern(ctx);
  const currentThinking = getCurrentThinkingLevel(ctx);
  if (!currentModel && !currentThinking) return values;
  return {
    ...values,
    ...(currentModel ? { [CURRENT_MODEL_VALUE_KEY]: currentModel } : {}),
    ...(currentThinking
      ? { [CURRENT_THINKING_VALUE_KEY]: currentThinking }
      : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function stringReferencesPlaceholder(
  value: string,
  placeholder: string,
): boolean {
  return new RegExp(`\\{\\s*${placeholder}\\s*\\}`).test(value);
}

function modelPolicyKeyMatches(key: string): boolean {
  return /(^|_)models?$/.test(key);
}

function thinkingPolicyKeyMatches(key: string): boolean {
  return /(^|_)(thinking|thinking_level)$/.test(key);
}

function extractPlaceholderNames(source: string, names: Set<string>): void {
  for (const match of source.matchAll(/\{([^{}]+)\}/g)) {
    const content = match[1]!.trim();
    if (!content || content.startsWith("_(")) continue;
    const base = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(content);
    if (base?.[1]) names.add(base[1]);
  }
}

/** Prune `when`-inactive branches using resolved launch values while preserving active node defaults and profiles. */
export function pruneActiveTemplateNodes(
  value: unknown,
  scopeValues: Record<string, unknown>,
): unknown {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((item) => pruneActiveTemplateNodes(item, scopeValues))
      .filter((item) => item !== undefined);
  }
  if (!isRecord(value)) return undefined;
  const rawNodeDefaults = isRecord(value.defaults) ? value.defaults : undefined;
  const resolvedNodeDefaults = resolveInheritedDefaultReferences(
    rawNodeDefaults,
    undefined,
    scopeValues,
  );
  const guardValues = {
    ...(resolvedNodeDefaults ?? {}),
    ...scopeValues,
  };
  if (
    (typeof value.when === "boolean" || typeof value.when === "string") &&
    !shouldRunCommandTemplateNode(value.when, guardValues)
  ) {
    return undefined;
  }
  if (isRecord(value.repeat)) {
    const { key, items } = selectRepeatInput(value.repeat as Record<string, string>, guardValues,
      value.template as CommandTemplateValue);
    // Inspect distinct bindings, not the default member repeated N times.
    return [...new Set(items)].map(item =>
      pruneActiveTemplateNodes(value.template, { ...guardValues, [key]: item }));
  }
  const nodeArgs = Array.isArray(value.args)
    ? value.args.map(String)
    : undefined;
  const scopedParams =
    value.repeat === undefined
      ? scopeNestedTemplateParams(
          scopeValues,
          nodeArgs,
          rawNodeDefaults,
          resolvedNodeDefaults,
        )
      : scopeValues;
  const nodeValues = {
    ...(resolvedNodeDefaults ?? {}),
    ...scopedParams,
  };
  const pruned: Record<string, unknown> = { ...value };
  if (
    isRecord(value.profile) &&
    (value.profile.kind === "builtin" ||
      value.profile.kind === "external_harness") &&
    typeof value.profile.harness === "string" &&
    value.profile.harness.trim()
  ) {
    pruned.profile = resolveProfilePlaceholders(
      value.profile as unknown as CommandTemplateActorProfile,
      nodeValues,
    );
  }
  if (Object.hasOwn(value, "template")) {
    const nextTemplate = pruneActiveTemplateNodes(value.template, nodeValues);
    if (
      nextTemplate === undefined ||
      (Array.isArray(value.template) &&
        value.template.length > 0 &&
        Array.isArray(nextTemplate) &&
        nextTemplate.length === 0)
    ) {
      return undefined;
    }
    pruned.template = nextTemplate;
  }
  if (Object.hasOwn(value, "recover") && value.recover !== undefined) {
    const nextRecover = pruneActiveTemplateNodes(value.recover, nodeValues);
    if (nextRecover === undefined) delete pruned.recover;
    else pruned.recover = nextRecover;
  }
  return pruned;
}

function collectDefaultMaps(
  value: unknown,
  maps: Record<string, unknown>[] = [],
): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    for (const item of value) collectDefaultMaps(item, maps);
    return maps;
  }
  if (!isRecord(value)) return maps;
  if (isRecord(value.defaults)) maps.push(value.defaults);
  for (const [key, child] of Object.entries(value)) {
    if (key === "defaults" || key === "profile") continue;
    collectDefaultMaps(child, maps);
  }
  return maps;
}

function collectDirectPlaceholderNames(
  value: unknown,
  names = new Set<string>(),
): Set<string> {
  if (typeof value === "string") {
    extractPlaceholderNames(value, names);
    return names;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDirectPlaceholderNames(item, names);
    return names;
  }
  if (!isRecord(value)) return names;
  for (const [key, child] of Object.entries(value)) {
    if (key === "defaults" || key === "profile" || key === "when") continue;
    collectDirectPlaceholderNames(child, names);
  }
  return names;
}

function collectConcreteBoundKeys(
  value: unknown,
  bound = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectConcreteBoundKeys(item, bound);
    return bound;
  }
  if (!isRecord(value)) return bound;
  if (isRecord(value.defaults)) {
    for (const [key, entry] of Object.entries(value.defaults)) {
      if (typeof entry === "string" && entry.trim() && !/\{[^{}]+\}/.test(entry)) {
        bound.add(key);
      }
    }
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "defaults" || key === "profile") continue;
    collectConcreteBoundKeys(child, bound);
  }
  return bound;
}

/** Fixed-point placeholder names reachable from active template nodes through visible defaults. */
export function collectReferencedPlaceholderNames(
  activeTemplate: unknown,
  topDefaults?: Record<string, unknown>,
): Set<string> {
  const names = collectDirectPlaceholderNames(activeTemplate);
  const locallyBound = collectConcreteBoundKeys(activeTemplate);
  for (const key of locallyBound) names.delete(key);
  const defaultMaps = [
    ...(topDefaults ? [topDefaults] : []),
    ...collectDefaultMaps(activeTemplate),
  ];
  const expanded = new Set<string>();
  const queue = [...names];
  while (queue.length > 0) {
    const key = queue.pop()!;
    if (expanded.has(key)) continue;
    expanded.add(key);
    for (const map of defaultMaps) {
      if (!Object.hasOwn(map, key)) continue;
      const entry = map[key];
      if (typeof entry !== "string") continue;
      const next = new Set<string>();
      extractPlaceholderNames(entry, next);
      for (const referenced of next) {
        if (!locallyBound.has(referenced) && !names.has(referenced)) {
          names.add(referenced);
          queue.push(referenced);
        }
      }
    }
  }
  return names;
}

function collectActiveProfiles(
  value: unknown,
  profiles: CommandTemplateActorProfile[] = [],
): CommandTemplateActorProfile[] {
  if (Array.isArray(value)) {
    for (const item of value) collectActiveProfiles(item, profiles);
    return profiles;
  }
  if (!isRecord(value)) return profiles;
  if (
    isRecord(value.profile) &&
    (value.profile.kind === "builtin" ||
      value.profile.kind === "external_harness") &&
    typeof value.profile.harness === "string" &&
    value.profile.harness.trim()
  ) {
    profiles.push(value.profile as unknown as CommandTemplateActorProfile);
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "defaults" || key === "profile") continue;
    collectActiveProfiles(child, profiles);
  }
  return profiles;
}

function distinctNonEmptyStrings(values: Array<string | undefined>): string[] {
  return [
    ...new Set(
      values
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter((value) => Boolean(value) && !/\{[^{}]+\}/.test(value)),
    ),
  ];
}

/** Return the single active actor profile declared on the active `when`-pruned branch, if unambiguous. */
export function describeActiveActorProfile(input: {
  defaults?: Record<string, unknown>;
  template: unknown;
  values?: Record<string, unknown>;
}): CommandTemplateActorProfile | undefined {
  const scopeValues = {
    ...(input.defaults ?? {}),
    ...(input.values ?? {}),
  };
  const activeTemplate = pruneActiveTemplateNodes(input.template, scopeValues);
  const profiles = collectActiveProfiles(activeTemplate);
  if (profiles.length === 0) return undefined;
  const serialized = new Set(profiles.map((item) => JSON.stringify(item)));
  return serialized.size === 1 ? { ...profiles[0]! } : undefined;
}

function collectPolicyDefaults(
  value: unknown,
  placeholder: string,
  referencedNames?: Set<string>,
  path = "template",
  keys = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      collectPolicyDefaults(
        item,
        placeholder,
        referencedNames,
        `${path}[${index}]`,
        keys,
      ),
    );
    return keys;
  }
  if (!isRecord(value)) return keys;
  for (const [key, child] of Object.entries(value)) {
    if (key === "defaults" && isRecord(child)) {
      for (const [defaultKey, defaultValue] of Object.entries(child)) {
        if (referencedNames && !referencedNames.has(defaultKey)) continue;
        if (
          typeof defaultValue === "string" &&
          stringReferencesPlaceholder(defaultValue, placeholder)
        ) {
          keys.add(defaultKey);
        }
      }
      continue;
    }
    if (key === "profile") continue;
    collectPolicyDefaults(
      child,
      placeholder,
      referencedNames,
      `${path}.${key}`,
      keys,
    );
  }
  return keys;
}

function collectPolicyDirectRefs(
  value: unknown,
  placeholder: string,
  path = "template",
  refs = new Set<string>(),
): Set<string> {
  if (typeof value === "string") {
    if (stringReferencesPlaceholder(value, placeholder)) refs.add(path);
    return refs;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      collectPolicyDirectRefs(item, placeholder, `${path}[${index}]`, refs),
    );
    return refs;
  }
  if (!isRecord(value)) return refs;
  for (const [key, child] of Object.entries(value)) {
    if (key === "defaults" || key === "profile") continue;
    collectPolicyDirectRefs(child, placeholder, `${path}.${key}`, refs);
  }
  return refs;
}

function summarizePolicyAxis(input: {
  currentValue?: string;
  directRefKey: string;
  explicitKeyMatches: (key: string) => boolean;
  explicitValues: Record<string, unknown>;
  inheritedDefaultKeys: Set<string>;
  directRefs: Set<string>;
  pinnedProfileValues?: string[];
  referencedNames?: Set<string>;
}): CurrentPolicyAxisProvenance {
  const explicitKeys = Object.keys(input.explicitValues)
    .filter(
      (key) =>
        key !== CURRENT_MODEL_VALUE_KEY &&
        key !== CURRENT_THINKING_VALUE_KEY &&
        input.explicitKeyMatches(key) &&
        (!input.referencedNames || input.referencedNames.has(key)),
    )
    .sort();
  const inheritedKeys = [...input.inheritedDefaultKeys]
    .filter((key) => !Object.hasOwn(input.explicitValues, key))
    .sort();
  const directRefs = [...input.directRefs].length > 0 ? [input.directRefKey] : [];
  const inheritedOrDirect = [...new Set([...inheritedKeys, ...directRefs])].sort();
  const unresolvedKeys = input.currentValue ? [] : inheritedOrDirect;
  const inheritedResolvedKeys = input.currentValue ? inheritedOrDirect : [];
  const hasExplicit = explicitKeys.length > 0;
  const hasInherited = inheritedResolvedKeys.length > 0;
  const pinnedValues = input.pinnedProfileValues ?? [];
  if (!unresolvedKeys.length && !hasExplicit && !hasInherited && pinnedValues.length > 0) {
    return pinnedValues.length === 1
      ? { source: "explicit", value: pinnedValues[0] }
      : { source: "explicit" };
  }
  const source: CurrentPolicySource = unresolvedKeys.length
    ? "unresolved"
    : hasExplicit && hasInherited
      ? "mixed"
      : hasExplicit
        ? "explicit"
        : hasInherited
          ? "inherited"
          : "unused";
  const explicitValue = explicitKeys
    .map((key) => input.explicitValues[key])
    .find((value) => typeof value === "string" && value.trim());
  const value = hasInherited
    ? input.currentValue
    : typeof explicitValue === "string"
      ? explicitValue
      : undefined;
  return {
    ...(explicitKeys.length ? { explicit_keys: explicitKeys } : {}),
    ...(inheritedResolvedKeys.length
      ? { inherited_keys: inheritedResolvedKeys }
      : {}),
    source,
    ...(unresolvedKeys.length ? { unresolved_keys: unresolvedKeys } : {}),
    ...(value ? { value } : {}),
  };
}

function collectPolicyDefaultsAcross(
  items: unknown[],
  placeholder: string,
  referencedNames?: Set<string>,
): Set<string> {
  return items.reduce<Set<string>>(
    (keys, item) =>
      collectPolicyDefaults(item, placeholder, referencedNames, "template", keys),
    new Set<string>(),
  );
}

function collectPolicyDirectRefsAcross(
  items: unknown[],
  placeholder: string,
): Set<string> {
  return items.reduce<Set<string>>(
    (refs, item) => collectPolicyDirectRefs(item, placeholder, "template", refs),
    new Set<string>(),
  );
}

export function describeCurrentPolicyProvenance(input: {
  defaults?: Record<string, unknown>;
  resolvedValues?: Record<string, unknown>;
  template: unknown;
  values?: Record<string, unknown>;
}): CurrentPolicyProvenance {
  const explicitValues = input.values ?? {};
  const scopeValues = input.resolvedValues ?? {
    ...(input.defaults ?? {}),
    ...explicitValues,
  };
  const activeTemplate = pruneActiveTemplateNodes(input.template, scopeValues);
  const referencedNames = collectReferencedPlaceholderNames(
    activeTemplate,
    input.defaults,
  );
  const activeProfiles = collectActiveProfiles(activeTemplate);
  const pinnedModels = distinctNonEmptyStrings(
    activeProfiles.map((profile) => profile.model),
  );
  const pinnedReasonings = distinctNonEmptyStrings(
    activeProfiles.map((profile) => profile.reasoning),
  );
  const defaultsEnvelope = input.defaults ? { defaults: input.defaults } : {};
  const templateAndDefaults = [defaultsEnvelope, activeTemplate];
  return {
    model: summarizePolicyAxis({
      currentValue:
        typeof explicitValues[CURRENT_MODEL_VALUE_KEY] === "string"
          ? String(explicitValues[CURRENT_MODEL_VALUE_KEY])
          : undefined,
      directRefKey: CURRENT_MODEL_VALUE_KEY,
      directRefs: collectPolicyDirectRefsAcross(
        templateAndDefaults,
        "current_model",
      ),
      explicitKeyMatches: modelPolicyKeyMatches,
      explicitValues,
      inheritedDefaultKeys: collectPolicyDefaultsAcross(
        templateAndDefaults,
        "current_model",
        referencedNames,
      ),
      pinnedProfileValues: pinnedModels,
      referencedNames,
    }),
    thinking: summarizePolicyAxis({
      currentValue:
        typeof explicitValues[CURRENT_THINKING_VALUE_KEY] === "string"
          ? String(explicitValues[CURRENT_THINKING_VALUE_KEY])
          : undefined,
      directRefKey: CURRENT_THINKING_VALUE_KEY,
      directRefs: collectPolicyDirectRefsAcross(
        templateAndDefaults,
        "current_thinking",
      ),
      explicitKeyMatches: thinkingPolicyKeyMatches,
      explicitValues,
      inheritedDefaultKeys: collectPolicyDefaultsAcross(
        templateAndDefaults,
        "current_thinking",
        referencedNames,
      ),
      pinnedProfileValues: pinnedReasonings,
      referencedNames,
    }),
  };
}
