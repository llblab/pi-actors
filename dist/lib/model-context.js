/**
 * Current model/thinking propagation helpers
 * Zones: pi session context, recipe inheritance
 * Owns current model/thinking extraction from Pi tool contexts and implicit command-template values.
 */
import { selectRepeatInput, resolveInheritedDefaultReferences, resolveProfilePlaceholders, scopeNestedTemplateParams, shouldRunCommandTemplateNode, } from "./command-templates.js";
export const CURRENT_MODEL_VALUE_KEY = "current_model";
export const CURRENT_THINKING_VALUE_KEY = "current_thinking";
export function getCurrentModelPattern(ctx) {
    const provider = ctx?.model?.provider;
    const id = ctx?.model?.id ?? ctx?.model?.modelId;
    if (typeof provider !== "string" || !provider.trim())
        return undefined;
    if (typeof id !== "string" || !id.trim())
        return undefined;
    return `${provider.trim()}/${id.trim()}`;
}
function normalizeThinkingLevel(value) {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
function getSessionThinkingLevel(ctx) {
    const branch = ctx?.sessionManager?.getBranch?.();
    if (!Array.isArray(branch))
        return undefined;
    for (const entry of [...branch].reverse()) {
        if (!entry || typeof entry !== "object")
            continue;
        const record = entry;
        if (record.type !== "thinking_level_change")
            continue;
        const level = normalizeThinkingLevel(record.thinkingLevel);
        if (level)
            return level;
    }
    return undefined;
}
export function getCurrentThinkingLevel(ctx) {
    return (normalizeThinkingLevel(ctx?.currentThinking) ??
        normalizeThinkingLevel(ctx?.thinkingLevel) ??
        normalizeThinkingLevel(ctx?.getThinkingLevel?.()) ??
        getSessionThinkingLevel(ctx));
}
export function withCurrentModelValues(values, ctx) {
    const currentModel = getCurrentModelPattern(ctx);
    const currentThinking = getCurrentThinkingLevel(ctx);
    if (!currentModel && !currentThinking)
        return values;
    return {
        ...values,
        ...(currentModel ? { [CURRENT_MODEL_VALUE_KEY]: currentModel } : {}),
        ...(currentThinking
            ? { [CURRENT_THINKING_VALUE_KEY]: currentThinking }
            : {}),
    };
}
function isRecord(value) {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function stringReferencesPlaceholder(value, placeholder) {
    return new RegExp(`\\{\\s*${placeholder}\\s*\\}`).test(value);
}
function modelPolicyKeyMatches(key) {
    return /(^|_)models?$/.test(key);
}
function thinkingPolicyKeyMatches(key) {
    return /(^|_)(thinking|thinking_level)$/.test(key);
}
function extractPlaceholderNames(source, names) {
    for (const match of source.matchAll(/\{([^{}]+)\}/g)) {
        const content = match[1].trim();
        if (!content || content.startsWith("_("))
            continue;
        const base = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(content);
        if (base?.[1])
            names.add(base[1]);
    }
}
/** Prune `when`-inactive branches using resolved launch values while preserving active node defaults and profiles. */
export function pruneActiveTemplateNodes(value, scopeValues) {
    if (typeof value === "string")
        return value;
    if (Array.isArray(value)) {
        return value
            .map((item) => pruneActiveTemplateNodes(item, scopeValues))
            .filter((item) => item !== undefined);
    }
    if (!isRecord(value))
        return undefined;
    const rawNodeDefaults = isRecord(value.defaults) ? value.defaults : undefined;
    const resolvedNodeDefaults = resolveInheritedDefaultReferences(rawNodeDefaults, undefined, scopeValues);
    const guardValues = {
        ...(resolvedNodeDefaults ?? {}),
        ...scopeValues,
    };
    if ((typeof value.when === "boolean" || typeof value.when === "string") &&
        !shouldRunCommandTemplateNode(value.when, guardValues)) {
        return undefined;
    }
    if (isRecord(value.repeat)) {
        const { key, items } = selectRepeatInput(value.repeat, guardValues, value.template);
        // Inspect distinct bindings, not the default member repeated N times.
        return [...new Set(items)].map(item => pruneActiveTemplateNodes(value.template, { ...guardValues, [key]: item }));
    }
    const nodeArgs = Array.isArray(value.args)
        ? value.args.map(String)
        : undefined;
    const scopedParams = value.repeat === undefined
        ? scopeNestedTemplateParams(scopeValues, nodeArgs, rawNodeDefaults, resolvedNodeDefaults)
        : scopeValues;
    const nodeValues = {
        ...(resolvedNodeDefaults ?? {}),
        ...scopedParams,
    };
    const pruned = { ...value };
    if (isRecord(value.profile) &&
        (value.profile.kind === "builtin" ||
            value.profile.kind === "external_harness") &&
        typeof value.profile.harness === "string" &&
        value.profile.harness.trim()) {
        pruned.profile = resolveProfilePlaceholders(value.profile, nodeValues);
    }
    if (Object.hasOwn(value, "template")) {
        const nextTemplate = pruneActiveTemplateNodes(value.template, nodeValues);
        if (nextTemplate === undefined ||
            (Array.isArray(value.template) &&
                value.template.length > 0 &&
                Array.isArray(nextTemplate) &&
                nextTemplate.length === 0)) {
            return undefined;
        }
        pruned.template = nextTemplate;
    }
    if (Object.hasOwn(value, "recover") && value.recover !== undefined) {
        const nextRecover = pruneActiveTemplateNodes(value.recover, nodeValues);
        if (nextRecover === undefined)
            delete pruned.recover;
        else
            pruned.recover = nextRecover;
    }
    return pruned;
}
function collectDefaultMaps(value, maps = []) {
    if (Array.isArray(value)) {
        for (const item of value)
            collectDefaultMaps(item, maps);
        return maps;
    }
    if (!isRecord(value))
        return maps;
    if (isRecord(value.defaults))
        maps.push(value.defaults);
    for (const [key, child] of Object.entries(value)) {
        if (key === "defaults" || key === "profile")
            continue;
        collectDefaultMaps(child, maps);
    }
    return maps;
}
function collectDirectPlaceholderNames(value, names = new Set()) {
    if (typeof value === "string") {
        extractPlaceholderNames(value, names);
        return names;
    }
    if (Array.isArray(value)) {
        for (const item of value)
            collectDirectPlaceholderNames(item, names);
        return names;
    }
    if (!isRecord(value))
        return names;
    for (const [key, child] of Object.entries(value)) {
        if (key === "defaults" || key === "profile" || key === "when")
            continue;
        collectDirectPlaceholderNames(child, names);
    }
    return names;
}
function collectConcreteBoundKeys(value, bound = new Set()) {
    if (Array.isArray(value)) {
        for (const item of value)
            collectConcreteBoundKeys(item, bound);
        return bound;
    }
    if (!isRecord(value))
        return bound;
    if (isRecord(value.defaults)) {
        for (const [key, entry] of Object.entries(value.defaults)) {
            if (typeof entry === "string" && entry.trim() && !/\{[^{}]+\}/.test(entry)) {
                bound.add(key);
            }
        }
    }
    for (const [key, child] of Object.entries(value)) {
        if (key === "defaults" || key === "profile")
            continue;
        collectConcreteBoundKeys(child, bound);
    }
    return bound;
}
/** Fixed-point placeholder names reachable from active template nodes through visible defaults. */
export function collectReferencedPlaceholderNames(activeTemplate, topDefaults) {
    const names = collectDirectPlaceholderNames(activeTemplate);
    const locallyBound = collectConcreteBoundKeys(activeTemplate);
    for (const key of locallyBound)
        names.delete(key);
    const defaultMaps = [
        ...(topDefaults ? [topDefaults] : []),
        ...collectDefaultMaps(activeTemplate),
    ];
    const expanded = new Set();
    const queue = [...names];
    while (queue.length > 0) {
        const key = queue.pop();
        if (expanded.has(key))
            continue;
        expanded.add(key);
        for (const map of defaultMaps) {
            if (!Object.hasOwn(map, key))
                continue;
            const entry = map[key];
            if (typeof entry !== "string")
                continue;
            const next = new Set();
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
function collectActiveProfiles(value, profiles = []) {
    if (Array.isArray(value)) {
        for (const item of value)
            collectActiveProfiles(item, profiles);
        return profiles;
    }
    if (!isRecord(value))
        return profiles;
    if (isRecord(value.profile) &&
        (value.profile.kind === "builtin" ||
            value.profile.kind === "external_harness") &&
        typeof value.profile.harness === "string" &&
        value.profile.harness.trim()) {
        profiles.push(value.profile);
    }
    for (const [key, child] of Object.entries(value)) {
        if (key === "defaults" || key === "profile")
            continue;
        collectActiveProfiles(child, profiles);
    }
    return profiles;
}
function distinctNonEmptyStrings(values) {
    return [
        ...new Set(values
            .filter((value) => typeof value === "string")
            .map((value) => value.trim())
            .filter((value) => Boolean(value) && !/\{[^{}]+\}/.test(value))),
    ];
}
/** Return the single active actor profile declared on the active `when`-pruned branch, if unambiguous. */
export function describeActiveActorProfile(input) {
    const scopeValues = {
        ...(input.defaults ?? {}),
        ...(input.values ?? {}),
    };
    const activeTemplate = pruneActiveTemplateNodes(input.template, scopeValues);
    const profiles = collectActiveProfiles(activeTemplate);
    if (profiles.length === 0)
        return undefined;
    const serialized = new Set(profiles.map((item) => JSON.stringify(item)));
    return serialized.size === 1 ? { ...profiles[0] } : undefined;
}
function collectPolicyDefaults(value, placeholder, referencedNames, path = "template", keys = new Set()) {
    if (Array.isArray(value)) {
        value.forEach((item, index) => collectPolicyDefaults(item, placeholder, referencedNames, `${path}[${index}]`, keys));
        return keys;
    }
    if (!isRecord(value))
        return keys;
    for (const [key, child] of Object.entries(value)) {
        if (key === "defaults" && isRecord(child)) {
            for (const [defaultKey, defaultValue] of Object.entries(child)) {
                if (referencedNames && !referencedNames.has(defaultKey))
                    continue;
                if (typeof defaultValue === "string" &&
                    stringReferencesPlaceholder(defaultValue, placeholder)) {
                    keys.add(defaultKey);
                }
            }
            continue;
        }
        if (key === "profile")
            continue;
        collectPolicyDefaults(child, placeholder, referencedNames, `${path}.${key}`, keys);
    }
    return keys;
}
function collectPolicyDirectRefs(value, placeholder, path = "template", refs = new Set()) {
    if (typeof value === "string") {
        if (stringReferencesPlaceholder(value, placeholder))
            refs.add(path);
        return refs;
    }
    if (Array.isArray(value)) {
        value.forEach((item, index) => collectPolicyDirectRefs(item, placeholder, `${path}[${index}]`, refs));
        return refs;
    }
    if (!isRecord(value))
        return refs;
    for (const [key, child] of Object.entries(value)) {
        if (key === "defaults" || key === "profile")
            continue;
        collectPolicyDirectRefs(child, placeholder, `${path}.${key}`, refs);
    }
    return refs;
}
function summarizePolicyAxis(input) {
    const explicitKeys = Object.keys(input.explicitValues)
        .filter((key) => key !== CURRENT_MODEL_VALUE_KEY &&
        key !== CURRENT_THINKING_VALUE_KEY &&
        input.explicitKeyMatches(key) &&
        (!input.referencedNames || input.referencedNames.has(key)))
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
    const source = unresolvedKeys.length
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
function collectPolicyDefaultsAcross(items, placeholder, referencedNames) {
    return items.reduce((keys, item) => collectPolicyDefaults(item, placeholder, referencedNames, "template", keys), new Set());
}
function collectPolicyDirectRefsAcross(items, placeholder) {
    return items.reduce((refs, item) => collectPolicyDirectRefs(item, placeholder, "template", refs), new Set());
}
export function describeCurrentPolicyProvenance(input) {
    const explicitValues = input.values ?? {};
    const scopeValues = input.resolvedValues ?? {
        ...(input.defaults ?? {}),
        ...explicitValues,
    };
    const activeTemplate = pruneActiveTemplateNodes(input.template, scopeValues);
    const referencedNames = collectReferencedPlaceholderNames(activeTemplate, input.defaults);
    const activeProfiles = collectActiveProfiles(activeTemplate);
    const pinnedModels = distinctNonEmptyStrings(activeProfiles.map((profile) => profile.model));
    const pinnedReasonings = distinctNonEmptyStrings(activeProfiles.map((profile) => profile.reasoning));
    const defaultsEnvelope = input.defaults ? { defaults: input.defaults } : {};
    const templateAndDefaults = [defaultsEnvelope, activeTemplate];
    return {
        model: summarizePolicyAxis({
            currentValue: typeof explicitValues[CURRENT_MODEL_VALUE_KEY] === "string"
                ? String(explicitValues[CURRENT_MODEL_VALUE_KEY])
                : undefined,
            directRefKey: CURRENT_MODEL_VALUE_KEY,
            directRefs: collectPolicyDirectRefsAcross(templateAndDefaults, "current_model"),
            explicitKeyMatches: modelPolicyKeyMatches,
            explicitValues,
            inheritedDefaultKeys: collectPolicyDefaultsAcross(templateAndDefaults, "current_model", referencedNames),
            pinnedProfileValues: pinnedModels,
            referencedNames,
        }),
        thinking: summarizePolicyAxis({
            currentValue: typeof explicitValues[CURRENT_THINKING_VALUE_KEY] === "string"
                ? String(explicitValues[CURRENT_THINKING_VALUE_KEY])
                : undefined,
            directRefKey: CURRENT_THINKING_VALUE_KEY,
            directRefs: collectPolicyDirectRefsAcross(templateAndDefaults, "current_thinking"),
            explicitKeyMatches: thinkingPolicyKeyMatches,
            explicitValues,
            inheritedDefaultKeys: collectPolicyDefaultsAcross(templateAndDefaults, "current_thinking", referencedNames),
            pinnedProfileValues: pinnedReasonings,
            referencedNames,
        }),
    };
}
