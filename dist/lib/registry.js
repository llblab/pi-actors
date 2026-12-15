/**
 * Registry mutation use-cases
 * Zones: registry mutations, persistence, runtime activation
 * Owns register/update/delete validation, persistence, runtime side effects, and result payloads
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import * as CommandTemplates from "./command-templates.js";
import * as Config from "./config.js";
import * as ExecutionOutput from "./execution-output.js";
import { withFileMutationLock, writeJsonAtomic, writeTextAtomic, } from "./file-state.js";
import * as Identity from "./identity.js";
import * as Paths from "./paths.js";
import { registrationNextActions } from "./prompts.js";
import * as RecipesContext from "./recipes-context.js";
import * as RecipesDiscovery from "./recipes-discovery.js";
import * as RecipesReferences from "./recipes-references.js";
import * as Schema from "./schema.js";
import * as ToolsResponse from "./tools-response.js";
function textContent(text) {
    return { type: "text", text };
}
function registryListText(rows) {
    const budget = ToolsResponse.TOOL_HEADER_BUDGET;
    const coverage = (shown, reason) => ({ ...(reason ? { reason } : {}), shown, omitted: rows.length - shown, total: rows.length });
    const malformed = rows.some(row => !row.isWellFormed());
    if (!malformed) {
        // Remove only the compiler prefix after the original key coercion and join.
        const complete = ToolsResponse.renderYamlMetadata({ registered_tools: rows.map(row => row.slice(2)), registered_tools_coverage: coverage(rows.length) }, budget);
        if (complete.state === "available")
            return ToolsResponse.frameMetadataDocument(complete.text);
    }
    const fallback = ToolsResponse.renderYamlMetadata({ registered_tools: malformed ? "[unavailable]" : "[omitted]", registered_tools_coverage: coverage(0, malformed ? "malformed_selected_text" : "response_too_large") }, budget);
    // Fixed keys/reasons and finite array-length counts are bounded far below budget.
    return ToolsResponse.frameMetadataDocument(fallback.text);
}
function listTools(deps) {
    const names = [...deps.getTools().keys()].sort();
    const rows = names.length > 0 ? names.map((name) => `- ${name}`) : [];
    // Retain the original conditional map/join observations before read-time projection.
    void (names.length > 0 ? `Registered tools:\n${rows.join("\n")}` : "No registered tools.");
    return {
        content: [
            textContent(ExecutionOutput.formatToolText(registryListText(rows))),
        ],
        details: { tool: "actors_tool_register" },
    };
}
function getRecipeRoot(deps) {
    return deps.recipeRoot ?? Paths.getRecipeRoot(dirname(deps.configPath));
}
function getToolRecipePath(deps, name) {
    return join(getRecipeRoot(deps), `${name}.json`);
}
function activationBoundary(activation) {
    if (activation?.callable_now)
        return "current_session";
    if (!activation)
        return "session_activation_unverified";
    if (!activation.host_registered)
        return "host_registration";
    if (!activation.active_tool)
        return "active_tool_set";
    return "callability_verification";
}
const REGISTRY_METADATA_BUDGET = ToolsResponse.TOOL_HEADER_BUDGET;
/** Bare block-YAML registry document; builders own whole-value/omission policy and the byte budget. */
function registryMetadataText(value) {
    return ToolsResponse.frameMetadataDocument(ToolsResponse.renderYamlMetadata(value, REGISTRY_METADATA_BUDGET).text);
}
/** One opaque selected scalar as a whole value or an explicit whole-field omission, never a clip. */
function registrySelected(key, value) {
    return ToolsResponse.selectYamlField(key, value, REGISTRY_METADATA_BUDGET);
}
/** Grow whole selected fields in priority order while the complete document still fits. */
function growRegistryDocument(render, order) {
    return ToolsResponse.frameMetadataDocument(ToolsResponse.growYamlDocument(render, order, REGISTRY_METADATA_BUDGET));
}
/** Read-time text only: callers supply the original post-activation selections, not live ports. */
function registrationReceiptText(data) {
    const budget = ToolsResponse.TOOL_HEADER_BUDGET;
    const renderPart = (value) => ToolsResponse.renderYamlMetadata(value, budget);
    const omission = (key, count, malformed) => ({
        [key]: malformed ? "[unavailable]" : "[omitted]",
        [key + "_omission"]: { reason: malformed ? "malformed_selected_text" : "response_too_large", shown: 0, omitted: count, total: count },
    });
    const part = (full, omitted) => {
        const complete = renderPart(full), fallback = renderPart(omitted);
        return { full, selected: complete.state === "available" && fallback.state === "available" && Buffer.byteLength(complete.text) <= Buffer.byteLength(fallback.text) ? full : omitted };
    };
    const scalar = (key, value) => {
        const wellFormed = value.isWellFormed();
        const omitted = omission(key, 1, !wellFormed);
        return part(wellFormed ? { [key]: value } : omitted, omitted);
    };
    const sequence = (key, values) => {
        const rows = [];
        let malformed = false;
        for (let index = 0; index < values.length; index++) {
            const value = values[index];
            if (typeof value !== "string" || !value.isWellFormed()) {
                malformed = true;
                break;
            }
            rows.push(value);
        }
        const omitted = omission(key, values.length, malformed);
        return part(malformed ? omitted : { [key]: rows }, omitted);
    };
    const tool = scalar("tool", data.tool);
    const source = scalar("source", data.source);
    const required = sequence("required_args", data.required), optional = sequence("optional_args", data.optional);
    const warnings = data.warnings.length ? sequence("warnings", data.warnings) : undefined;
    const nextWellFormed = data.next.isWellFormed();
    const omittedNext = omission("next_action", 1, !nextWellFormed);
    const next = part(nextWellFormed ? { instruction: data.next } : omittedNext, omittedNext);
    const render = () => renderPart({ ...tool.selected, result: data.result, ...source.selected, callable_now: data.callable,
        ...(data.boundary === undefined ? {} : { activation_boundary: data.boundary }), ...required.selected, ...optional.selected,
        ...(warnings ? warnings.selected : {}), ...next.selected });
    // Preserve complete safety notes before large argument lists; all seeds are monotone.
    for (const current of [...(warnings ? [warnings] : []), tool, source, next, required, optional]) {
        if (current.selected === current.full)
            continue;
        const previous = current.selected;
        current.selected = current.full;
        if (render().state !== "available")
            current.selected = previous;
    }
    return ToolsResponse.frameMetadataDocument(render().text);
}
function registryNoticeText(kind, name) {
    const report = { activated: "Tool activated", promoted: "Promoted draft recipe", deleted: "Deleted tool", disabled: "Tool disabled" }[kind];
    const selected = name.isWellFormed() ? ToolsResponse.formatMarkdownField("tool", name)
        : "- tool: [unavailable]\n- tool_omission:\n  - reason: malformed_selected_text\n  - shown: 0\n  - omitted: 1\n  - total: 1";
    return ToolsResponse.formatMarkdownField("report", report) + "\n" + selected;
}
function registrationTransactionFailureText(stage, generation, summary, error) {
    const selectedGeneration = registrySelected("resolution_generation", generation);
    const selectedSummary = registrySelected("active_skills_summary", summary);
    const selectedError = registrySelected("error", error);
    const render = () => ({ result: "Tool registration transaction failed.", stage,
        ...selectedGeneration.selected, ...selectedSummary.selected, ...selectedError.selected });
    // Keep a fitting surfaced error before large optional resolution metadata.
    return growRegistryDocument(render, [selectedError, selectedGeneration, selectedSummary]);
}
function candidateAdmissionFailureText(data) {
    const diagnostics = registrySelected("diagnostics_summary", data.diagnostics);
    const source = data.kind === "source" ? registrySelected("source", data.source) : undefined;
    const summary = data.kind === "source" ? registrySelected("active_skills_summary", data.summary) : undefined;
    const render = () => ({ field: "recipe", ...(source ? source.selected : {}),
        result: data.kind === "source" ? "Recipe source validation failed." : "Tool recipe validation failed.",
        ...diagnostics.selected, ...(summary ? summary.selected : {}) });
    // Preserve fitting diagnostics before large optional source/context/advice fields.
    return growRegistryDocument(render, [diagnostics, ...(source ? [source] : []), ...(summary ? [summary] : [])]);
}
function sourceNormalizationFailureText(source, reason, summary) {
    const selectedSource = registrySelected("source", source);
    const selectedReason = registrySelected("reason", reason);
    const selectedSummary = registrySelected("active_skills_summary", summary);
    const render = () => ({ field: "from", ...selectedSource.selected, result: "Recipe source is invalid.",
        ...selectedReason.selected, ...selectedSummary.selected });
    return growRegistryDocument(render, [selectedSource, selectedReason, selectedSummary]);
}
function activeSkillSummary(resolutionContext) {
    const names = Object.keys(RecipesReferences.getActiveSkillRecipeNamespaces(resolutionContext.activeSkills))
        .sort()
        .slice(0, 20);
    return names.length > 0 ? names.join(", ") : "<none>";
}
function draftPathFailureText(kind, reference) {
    const selected = registrySelected(kind === "root" ? "allowed_root" : "path", reference);
    const render = () => ({ field: "draft", ...selected.selected,
        result: kind === "root" ? "Draft must be under the allowed root." : "Draft not found." });
    return growRegistryDocument(render, [selected]);
}
function assertDraftPath(deps, draft) {
    const draftRoot = resolve(getRecipeRoot(deps), "drafts");
    const path = resolve(draft);
    const relation = relative(draftRoot, path);
    if (relation === "" ||
        relation.startsWith("..") ||
        resolve(relation) === relation) {
        throw new Error(ExecutionOutput.formatToolText(draftPathFailureText("root", `${draftRoot}`)));
    }
    if (!existsSync(path)) {
        throw new Error(ExecutionOutput.formatToolText(draftPathFailureText("missing", `${path}`)));
    }
    return path;
}
function draftReceiptText(result, tool, callable, next) {
    const budget = ToolsResponse.TOOL_HEADER_BUDGET;
    const renderPart = (value) => ToolsResponse.renderYamlMetadata(value, budget);
    const part = (key, value, rendered) => {
        const wellFormed = value.isWellFormed();
        const omitted = { [key]: wellFormed ? "[omitted]" : "[unavailable]",
            [key + "_omission"]: { reason: wellFormed ? "response_too_large" : "malformed_selected_text", shown: 0, omitted: 1, total: 1 } };
        const full = wellFormed ? rendered : omitted;
        const complete = renderPart(full), fallback = renderPart(omitted);
        return { full, selected: complete.state === "available" && fallback.state === "available" && Buffer.byteLength(complete.text) <= Buffer.byteLength(fallback.text) ? full : omitted };
    };
    const identity = part("tool", tool, { tool });
    const flag = part("callable_now", callable, { callable_now: callable });
    const hint = part("next_action", next, { instruction: next });
    const render = () => renderPart({ ...identity.selected, result, source: "draft", ...flag.selected, ...hint.selected });
    for (const current of [identity, flag, hint]) {
        if (current.selected === current.full)
            continue;
        const previous = current.selected;
        current.selected = current.full;
        if (render().state !== "available")
            current.selected = previous;
    }
    return ToolsResponse.frameMetadataDocument(render().text);
}
function duplicateRegistrationText(value) {
    const selected = registrySelected("value", value);
    const render = () => ({ field: "name", ...selected.selected,
        result: "Tool already registered.", instruction: "Check the existing tool first. Use update=true only for intentional changes." });
    return growRegistryDocument(render, [selected]);
}
function disabledToolReceiptText(tool, next) {
    const selectedTool = registrySelected("tool", tool);
    const selectedNext = registrySelected("next_action", next);
    const render = () => ({ ...selectedTool.selected, outcome: "disabled",
        disabled: true, callable_now: false, ...selectedNext.selected });
    // Keep a fitting tool identity before the advisory re-enable hint; both seeds are monotone.
    return growRegistryDocument(render, [selectedTool, selectedNext]);
}
function draftRecipeFailureText(key, value) {
    const selected = value === undefined ? undefined : registrySelected(key, value);
    const render = () => ({ field: "draft", result: "Draft recipe is invalid.", ...(selected ? selected.selected : {}) });
    return growRegistryDocument(render, selected ? [selected] : []);
}
function promoteDraftRecipe(name, input, ctx, deps) {
    const draftPath = assertDraftPath(deps, String(input.draft ?? ""));
    const targetPath = getToolRecipePath(deps, name);
    const tools = deps.getTools();
    const existing = tools.get(name);
    const blocker = deps.getToolNameBlocker(name);
    if (blocker)
        throw new Error(ExecutionOutput.formatToolText(blocker));
    if ((existing || existsSync(targetPath)) && !input.update) {
        throw new Error(ExecutionOutput.formatToolText(duplicateRegistrationText(`${name}`)));
    }
    const raw = RecipesReferences.readRawRecipeConfig(draftPath);
    if (!raw) {
        const reason = RecipesReferences.diagnoseRawRecipeConfigFailure(draftPath);
        throw new Error(ExecutionOutput.formatToolText(draftRecipeFailureText("reason", reason ? `${reason}` : undefined)));
    }
    const authoredRecipe = buildAuthoredRecipe({
        ...input,
        description: input.description ??
            (typeof raw.description === "string" ? raw.description : undefined),
    }, existing, raw);
    const resolutionContext = getRegistrationResolutionContext(ctx, deps);
    if (input.disabled === true) {
        // A disabled promotion persists the draft shape without activation; admission
        // validates the enabled recipe because disabled Recipes fail tool admission.
        const { disabled: _omitted, ...validationRecipe } = authoredRecipe;
        const disabledCandidate = RecipesDiscovery.admitUserRecipe(targetPath, resolutionContext, validationRecipe);
        if (!disabledCandidate.validated || !disabledCandidate.tool) {
            throw new Error(ExecutionOutput.formatToolText(draftRecipeFailureText("diagnostics_summary", `${disabledCandidate.diagnostics.join("; ")}`)));
        }
        const disabledRecipe = { ...authoredRecipe, disabled: true };
        mkdirSync(dirname(targetPath), { recursive: true });
        writeJsonAtomic(targetPath, disabledRecipe);
        tools.delete(name);
        deps.setActiveTools(deps.getActiveTools().filter((toolName) => toolName !== name));
        deps.notify(ctx, registryNoticeText("disabled", `${name}`), "info");
        return {
            content: [
                textContent(ExecutionOutput.formatToolText(disabledToolReceiptText(`${name}`, `actors_tool_register name=${name} update=true disabled=false`))),
            ],
            details: {
                callable_now: false,
                disabled: true,
                persisted: true,
                promoted: true,
                source: "draft",
                tool: name,
            },
        };
    }
    if (input.disabled === false && Object.hasOwn(authoredRecipe, "disabled"))
        delete authoredRecipe.disabled;
    const candidate = RecipesDiscovery.admitUserRecipe(targetPath, resolutionContext, authoredRecipe);
    if (!candidate.validated || !candidate.tool) {
        throw new Error(ExecutionOutput.formatToolText(draftRecipeFailureText("diagnostics_summary", `${candidate.diagnostics.join("; ")}`)));
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeJsonAtomic(targetPath, authoredRecipe);
    const promoted = RecipesDiscovery.admitUserRecipe(targetPath, resolutionContext).tool;
    tools.set(name, promoted);
    const activation = deps.registerRuntimeTool(promoted) ?? undefined;
    const argSummary = RecipesDiscovery.summarizeRegisteredToolArgs(promoted);
    const callableNow = activation?.callable_now ?? false;
    const nextActions = registrationNextActions(name, callableNow);
    deps.notify(ctx, registryNoticeText("promoted", `${name}`), "info");
    return {
        content: [
            textContent(ExecutionOutput.formatToolText(
            // Preserve the old name→flag→hint template conversions here, after notify.
            draftReceiptText(existing ? "updated" : "registered", `${name}`, `${callableNow}`, `${nextActions[0]}`))),
        ],
        details: {
            active_tool: activation?.active_tool ?? false,
            activation: activation?.activation ?? "unverified",
            activation_boundary: activationBoundary(activation),
            args: promoted.args,
            callable_now: callableNow,
            defaults: promoted.defaults,
            host_registered: activation?.host_registered ?? false,
            next_actions: nextActions,
            optional_args: argSummary.optional,
            persisted: true,
            promoted: true,
            registry_active: tools.get(name) === promoted,
            required_args: argSummary.required,
            resolved: true,
            source: "draft",
            tool: name,
            validated: true,
        },
    };
}
function persistToolRecipe(deps, name, recipe) {
    const path = getToolRecipePath(deps, name);
    mkdirSync(dirname(path), { recursive: true });
    writeJsonAtomic(path, recipe);
    return path;
}
/**
 * Disable a persisted tool Recipe without deleting it. A pure toggle keeps the
 * existing persisted JSON fields and only sets `disabled: true`; a call with a
 * source persists that authored shape disabled. Admission validates the enabled
 * recipe because disabled Recipes fail tool admission by design, and no
 * activation is attempted: the tool leaves the active registry.
 */
function disablePersistedTool(name, input, ctx, deps, observation) {
    const recipePath = getToolRecipePath(deps, name);
    const resolutionContext = getRegistrationResolutionContext(ctx, deps);
    const toggleWithoutSource = observation.template === undefined &&
        !input.from &&
        observation.normalizedImports === undefined;
    const persistedRecipe = observation.authoritative.recipe;
    const recipeToPersist = toggleWithoutSource && persistedRecipe
        ? { ...persistedRecipe, disabled: true }
        : {
            ...buildAuthoredRecipe(input, observation.existing, persistedRecipe, observation.normalizedImports),
            disabled: true,
        };
    const { disabled: _omitted, ...validationRecipe } = recipeToPersist;
    const candidate = RecipesDiscovery.admitUserRecipe(recipePath, resolutionContext, validationRecipe);
    if (!candidate.validated || !candidate.tool) {
        const sourceDiagnostic = observation.source
            ? candidateAdmissionFailureText({ kind: "source", source: `${observation.source}`, diagnostics: `${candidate.diagnostics.join("; ")}`, summary: `${activeSkillSummary(resolutionContext)}` })
            : candidateAdmissionFailureText({ kind: "recipe", diagnostics: `${candidate.diagnostics.join("; ")}` });
        throw new Error(ExecutionOutput.formatToolText(sourceDiagnostic));
    }
    persistToolRecipe(deps, name, recipeToPersist);
    const tools = deps.getTools();
    tools.delete(name);
    deps.setActiveTools(deps.getActiveTools().filter((toolName) => toolName !== name));
    deps.notify(ctx, registryNoticeText("disabled", `${name}`), "info");
    return {
        content: [
            textContent(ExecutionOutput.formatToolText(disabledToolReceiptText(`${name}`, `actors_tool_register name=${name} update=true disabled=false`))),
        ],
        details: {
            callable_now: false,
            disabled: true,
            persisted: true,
            source: observation.source ?? "template",
            tool: name,
        },
    };
}
function registryDeletionText(name, result) {
    const budget = ToolsResponse.TOOL_HEADER_BUDGET;
    const facts = { result, ...(result === "deleted" ? { instruction: "Reload to remove it from the complete registry." } : {}) };
    const wellFormed = name.isWellFormed();
    if (wellFormed) {
        const complete = ToolsResponse.renderYamlMetadata({ tool: name, ...facts }, budget);
        if (complete.state === "available")
            return ToolsResponse.frameMetadataDocument(complete.text);
    }
    const fallback = ToolsResponse.renderYamlMetadata({ tool: wellFormed ? "[omitted]" : "[unavailable]", tool_omission: { reason: wellFormed ? "response_too_large" : "malformed_selected_text", shown: 0, omitted: 1, total: 1 }, ...facts }, budget);
    // Fixed metadata is well formed and bounded far below budget.
    return ToolsResponse.frameMetadataDocument(fallback.text);
}
function deleteTool(name, ctx, deps) {
    const tools = deps.getTools();
    if (!tools.has(name)) {
        return {
            content: [
                textContent(ExecutionOutput.formatToolText(registryDeletionText(`${name}`, "not found"))),
            ],
            details: { tool: name },
        };
    }
    const blocker = deps.getToolNameBlocker(name);
    if (blocker)
        throw new Error(ExecutionOutput.formatToolText(blocker));
    const recipePath = getToolRecipePath(deps, name);
    if (existsSync(recipePath))
        unlinkSync(recipePath);
    tools.delete(name);
    deps.setActiveTools(deps.getActiveTools().filter((toolName) => toolName !== name));
    deps.notify(ctx, registryNoticeText("deleted", `${name}`), "info");
    return {
        content: [
            textContent(ExecutionOutput.formatToolText(registryDeletionText(`${name}`, "deleted"))),
        ],
        details: { tool: name },
    };
}
function readAuthoritativeStoredTool(deps, name) {
    const path = getToolRecipePath(deps, name);
    if (!existsSync(path))
        return { exists: false };
    try {
        const bytes = readFileSync(path, "utf8");
        const recipe = JSON.parse(bytes);
        const normalized = Config.normalizeStoredTool(name, recipe, deps.reservedToolNames);
        if (!normalized.cfg)
            return { bytes, exists: true, recipe };
        return {
            bytes,
            exists: true,
            recipe,
            tool: { ...normalized.cfg, sourcePath: path },
        };
    }
    catch {
        return { exists: true };
    }
}
function looksLikeRecipeReference(value) {
    const trimmed = value.trim();
    return (trimmed.endsWith(".json") ||
        trimmed.endsWith(".md") ||
        /^[^/:\\]+\/[^/:\\]+$/.test(trimmed));
}
function assertTemplateIsNotNestedRecipe(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        return;
    const record = value;
    if (typeof record.template === "string" &&
        looksLikeRecipeReference(record.template) &&
        (Object.keys(record).length === 1 ||
            ["artifacts", "async", "control", "description", "imports", "values"].some((key) => Object.hasOwn(record, key)))) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "template",
            result: "Nested Recipe-shaped templates are not a actors_tool_register source mode.",
            instruction: "retry with from=<skill>/<recipe> and defaults={...}." })));
    }
}
function getInputTemplate(value, hasImports = false) {
    assertTemplateIsNotNestedRecipe(value);
    if (typeof value === "string")
        return value.trim();
    if (value === null || value === undefined)
        return value;
    if (Array.isArray(value)) {
        if (hasImports) {
            if (value.length === 0)
                throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "template", result: "Tool template sequence is empty." })));
            if (!RecipesReferences.isValidRecipeTemplateValue(value)) {
                throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "template", result: "Tool template sequence contains an invalid node." })));
            }
            return value;
        }
        const steps = CommandTemplates.expandCommandTemplateConfigs({
            template: value,
        });
        if (steps.length === 0)
            throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "template", result: "Tool template sequence is empty." })));
        return value;
    }
    if (value && typeof value === "object") {
        if (hasImports) {
            if (!RecipesReferences.isValidRecipeTemplateValue(value)) {
                throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "template", result: "Tool template object is invalid." })));
            }
            return value;
        }
        CommandTemplates.expandCommandTemplateConfigs(value);
        return value;
    }
    throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "template", result: "unsupported template type",
        supported_types: ["string", "object", "sequence"] })));
}
function getRegistrationResolutionContext(ctx, deps) {
    const runtimeContext = deps.getRecipeResolutionContext?.();
    if (runtimeContext)
        return runtimeContext;
    if (ctx && typeof ctx === "object" && "recipeResolutionContext" in ctx) {
        const resolutionContext = ctx.recipeResolutionContext;
        if (resolutionContext)
            return resolutionContext;
    }
    return RecipesContext.createEmptyRecipeResolutionContext("offline-register-tool", getRecipeRoot(deps));
}
function normalizeDefaults(value) {
    if (value === undefined)
        return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "defaults", result: "Tool defaults must be an object." })));
    }
    return { ...value };
}
function normalizeFromReference(value, resolutionContext) {
    const trimmed = value.trim();
    if (!trimmed) {
        throw new Error(ExecutionOutput.formatToolText("Tool from must be a non-empty Recipe reference. Next: retry actors_tool_register with from=<skill>/<recipe> or an explicit .json/.md path."));
    }
    if (trimmed.startsWith("std:")) {
        throw new Error(ExecutionOutput.formatToolText("std: Recipe references were removed; use <skill>/<recipe> or an explicit .json/.md file path."));
    }
    if (trimmed.startsWith("skill:")) {
        throw new Error(ExecutionOutput.formatToolText(`skill: Recipe references were removed; use ${trimmed.slice("skill:".length)} without a prefix.`));
    }
    if (trimmed.endsWith(".json") || trimmed.endsWith(".md")) {
        return resolve(resolutionContext.cwd, trimmed);
    }
    if (!looksLikeRecipeReference(trimmed)) {
        throw new Error(ExecutionOutput.formatToolText("Tool from must use <skill>/<recipe> or an explicit .json/.md file path."));
    }
    return trimmed;
}
function normalizeImports(value, resolutionContext) {
    if (value === undefined)
        return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({
            field: "imports",
            result: "Tool imports must be a non-empty object mapping aliases to Recipe references.",
        })));
    }
    const entries = Object.entries(value);
    if (entries.length === 0) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({
            field: "imports",
            result: "Tool imports must declare at least one import alias.",
        })));
    }
    const normalized = {};
    for (const [alias, binding] of entries) {
        if (!/^[A-Za-z0-9_.-]+$/.test(alias)) {
            throw new Error(ExecutionOutput.formatToolText(registryMetadataText({
                field: "imports",
                ...registrySelected("alias", alias).selected,
                result: "Invalid recipe import alias.",
            })));
        }
        if (typeof binding === "string") {
            normalized[alias] = normalizeFromReference(binding, resolutionContext);
            continue;
        }
        if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
            throw new Error(ExecutionOutput.formatToolText(registryMetadataText({
                field: "imports",
                ...registrySelected("alias", alias).selected,
                result: "Recipe import entry must be a string reference or an object with from.",
            })));
        }
        const record = binding;
        if (typeof record.from !== "string" || !record.from.trim()) {
            throw new Error(ExecutionOutput.formatToolText(registryMetadataText({
                field: "imports",
                ...registrySelected("alias", alias).selected,
                result: "Recipe import object must define a non-empty from reference.",
            })));
        }
        const from = normalizeFromReference(record.from, resolutionContext);
        let fallback;
        if (record.fallback !== undefined) {
            if (typeof record.fallback !== "string" || !record.fallback.trim()) {
                throw new Error(ExecutionOutput.formatToolText(registryMetadataText({
                    field: "imports",
                    ...registrySelected("alias", alias).selected,
                    result: "Recipe import fallback must be a non-empty string reference.",
                })));
            }
            fallback = normalizeFromReference(record.fallback, resolutionContext);
        }
        const defaults = normalizeDefaults(record.defaults);
        const values = record.values === undefined
            ? undefined
            : normalizeDefaults(record.values);
        normalized[alias] = {
            from,
            ...(fallback ? { fallback } : {}),
            ...(defaults ? { defaults } : {}),
            ...(values ? { values } : {}),
        };
    }
    return normalized;
}
function buildAuthoredRecipe(input, existing, existingRecipe, normalizedImports) {
    const explicitArgs = input.args === undefined
        ? undefined
        : Schema.parseToolArgDeclarations(input.args);
    if (explicitArgs?.error)
        throw new Error(ExecutionOutput.formatToolText(explicitArgs.error));
    const from = typeof input.from === "string" ? input.from.trim() : "";
    const description = (input.description ?? existing?.description ?? "").trim();
    if (!description && !from) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "description",
            result: "Tool description is required for command-template registration." })));
    }
    const inputDefaults = normalizeDefaults(input.defaults);
    if (from) {
        const runtimeOwnedDefault = Object.keys(inputDefaults ?? {}).find((key) => RecipesReferences.isRuntimeOwnedRecipeInput(key));
        if (runtimeOwnedDefault) {
            throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "defaults",
                ...registrySelected("key", runtimeOwnedDefault).selected,
                result: "Tool defaults cannot set runtime-owned input.",
                instruction: "remove that default and retry actors_tool_register; the runtime supplies it." })));
        }
        const authored = {
            ...(description ? { description } : {}),
            template: from,
        };
        const retainedDefaults = inputDefaults ??
            (existingRecipe?.defaults && typeof existingRecipe.defaults === "object"
                ? existingRecipe.defaults
                : undefined);
        if (retainedDefaults && Object.keys(retainedDefaults).length > 0)
            authored.defaults = retainedDefaults;
        return authored;
    }
    const rawTemplate = input.template;
    const hasImports = Boolean(normalizedImports ??
        (rawTemplate === undefined ? existingRecipe?.imports : undefined));
    const template = getInputTemplate(rawTemplate, hasImports);
    if (template === null) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "template", result: "Tool template cannot be null here." })));
    }
    const finalTemplate = template === undefined || template === ""
        ? existingRecipe?.template ?? existing?.template
        : template;
    if (!finalTemplate) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "template", result: "Tool template is required." })));
    }
    const authored = {
        ...(existingRecipe ?? {}),
        description,
        template: finalTemplate,
    };
    if (normalizedImports !== undefined) {
        authored.imports = normalizedImports;
    }
    else if (rawTemplate !== undefined) {
        delete authored.imports;
    }
    if (typeof input.async === "boolean")
        authored.async = input.async;
    if (explicitArgs) {
        authored.args = explicitArgs.declarations;
        const defaults = { ...explicitArgs.defaults, ...(inputDefaults ?? {}) };
        if (Object.keys(defaults).length > 0)
            authored.defaults = defaults;
        else
            delete authored.defaults;
    }
    else if (inputDefaults !== undefined) {
        if (Object.keys(inputDefaults).length > 0)
            authored.defaults = inputDefaults;
        else
            delete authored.defaults;
    }
    return authored;
}
function assertRegisterToolInputModes(input) {
    const record = input;
    if (Object.hasOwn(record, "values")) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "values", result: "actors_tool_register values was removed.",
            replacement_fields: ["defaults", "from"],
            instruction: "retry actors_tool_register with defaults for caller inputs, or use from=<skill>/<recipe> for maintained composition." })));
    }
    const fromProvided = Object.hasOwn(record, "from");
    if (fromProvided &&
        (typeof input.from !== "string" || input.from.trim().length === 0)) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "from",
            result: "Tool from must be a non-empty Recipe reference.",
            reference_forms: ["<skill>/<recipe>", "explicit .json path", "explicit .md path"],
            instruction: "retry actors_tool_register with from=<skill>/<recipe> or an explicit .json/.md path." })));
    }
    const draftProvided = typeof input.draft === "string" && input.draft.trim().length > 0;
    const templateProvided = Object.hasOwn(record, "template");
    const modeCount = Number(fromProvided) + Number(draftProvided) + Number(templateProvided);
    if (modeCount > 1) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ result: "Use exactly one actors_tool_register source mode.",
            source_modes: ["from", "template", "draft"],
            instruction: "remove the extra source fields and retry actors_tool_register." })));
    }
    if (fromProvided &&
        (Object.hasOwn(record, "args") || Object.hasOwn(record, "async"))) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "from",
            result: "actors_tool_register from inherits args and async behavior.",
            inherited_fields: ["args", "async"],
            instruction: "retry actors_tool_register with from and optional defaults only; omit args and async." })));
    }
    if (fromProvided && Object.hasOwn(record, "imports")) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "imports",
            result: "actors_tool_register from cannot be combined with imports.",
            instruction: "retry actors_tool_register with from and optional defaults only, or use template with imports for multi-node composition." })));
    }
    if (draftProvided && Object.hasOwn(record, "imports")) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "imports",
            result: "actors_tool_register imports cannot be combined with draft promotion.",
            instruction: "retry actors_tool_register with template and imports, or promote the draft alone." })));
    }
}
function reservedRegistrationNameText(value) {
    const selected = registrySelected("value", value);
    const render = () => ({ field: "name", ...selected.selected, result: "Reserved tool name." });
    return growRegistryDocument(render, [selected]);
}
function executeRegisterToolUnlocked(params, ctx, deps) {
    const rawInput = params && typeof params === "object"
        ? params
        : {};
    assertRegisterToolInputModes(rawInput);
    let input = rawInput;
    if (!input.name)
        return listTools(deps);
    const name = Identity.normalizeToolName(input.name);
    if (!name)
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ field: "name", result: "Invalid tool name." })));
    if (deps.reservedToolNames.has(name)) {
        throw new Error(ExecutionOutput.formatToolText(reservedRegistrationNameText(`${name}`)));
    }
    const disabledFlag = Object.hasOwn(input, "disabled")
        ? input.disabled
        : undefined;
    if (disabledFlag !== undefined && typeof disabledFlag !== "boolean") {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({
            field: "disabled",
            result: "Tool disabled flag must be a boolean.",
        })));
    }
    if (typeof input.draft === "string" && input.draft.trim()) {
        return promoteDraftRecipe(name, input, ctx, deps);
    }
    const resolutionContext = getRegistrationResolutionContext(ctx, deps);
    const requestedSource = typeof rawInput.from === "string" ? rawInput.from.trim() : undefined;
    if (typeof input.from === "string") {
        try {
            input = {
                ...input,
                from: normalizeFromReference(input.from, resolutionContext),
            };
        }
        catch (error) {
            const reason = error instanceof Error ? error.message.trim() : String(error);
            throw new Error(ExecutionOutput.formatToolText(sourceNormalizationFailureText(`${requestedSource}`, `${reason}`, `${activeSkillSummary(resolutionContext)}`)));
        }
    }
    const normalizedImports = Object.hasOwn(input, "imports")
        ? normalizeImports(input.imports, resolutionContext)
        : undefined;
    const templateProvided = Object.hasOwn(input, "template");
    const template = getInputTemplate(input.template, normalizedImports !== undefined);
    if (templateProvided && (template === null || template === ""))
        return deleteTool(name, ctx, deps);
    const tools = deps.getTools();
    const authoritative = readAuthoritativeStoredTool(deps, name);
    const existing = authoritative.tool ?? tools.get(name);
    const blocker = deps.getToolNameBlocker(name);
    if (blocker)
        throw new Error(ExecutionOutput.formatToolText(blocker));
    if ((authoritative.exists || existing) && !input.update) {
        throw new Error(ExecutionOutput.formatToolText(duplicateRegistrationText(`${name}`)));
    }
    if (template === undefined && !input.from && !existing) {
        throw new Error(ExecutionOutput.formatToolText(registryMetadataText({ result: "New registration requires exactly one source mode.",
            source_modes: ["from", "template", "draft"],
            instruction: "retry actors_tool_register with one source field." })));
    }
    if (disabledFlag === true) {
        return disablePersistedTool(name, input, ctx, deps, {
            source: requestedSource,
            template,
            existing,
            authoritative,
            normalizedImports,
        });
    }
    const recipePath = getToolRecipePath(deps, name);
    const authoredRecipe = buildAuthoredRecipe(input, existing, authoritative.recipe, normalizedImports);
    if (disabledFlag === false && Object.hasOwn(authoredRecipe, "disabled"))
        delete authoredRecipe.disabled;
    const candidate = RecipesDiscovery.admitUserRecipe(recipePath, resolutionContext, authoredRecipe);
    if (!candidate.validated || !candidate.tool) {
        const sourceDiagnostic = requestedSource
            ? candidateAdmissionFailureText({ kind: "source", source: `${requestedSource}`, diagnostics: `${candidate.diagnostics.join("; ")}`, summary: `${activeSkillSummary(resolutionContext)}` })
            : candidateAdmissionFailureText({ kind: "recipe", diagnostics: `${candidate.diagnostics.join("; ")}` });
        throw new Error(ExecutionOutput.formatToolText(sourceDiagnostic));
    }
    const activeBefore = deps.getActiveTools();
    // A disabled persisted Recipe is not an active tool: a failed re-enable must not re-register its shape.
    const rollbackEntry = authoritative.recipe?.disabled === true ? tools.get(name) : existing;
    let persisted = false;
    let activation;
    let cfg;
    let transactionStage = "persist";
    try {
        persistToolRecipe(deps, name, authoredRecipe);
        persisted = true;
        transactionStage = "persisted_admission";
        const admitted = RecipesDiscovery.admitUserRecipe(recipePath, resolutionContext);
        if (!admitted.validated || !admitted.tool) {
            throw new Error(`Persisted tool recipe admission failed: ${admitted.diagnostics.join("; ")}`);
        }
        cfg = admitted.tool;
        tools.set(name, cfg);
        transactionStage = "runtime_activation";
        activation = deps.registerRuntimeTool(cfg) ?? undefined;
        if (activation &&
            (!activation.host_registered ||
                !activation.active_tool ||
                !activation.callable_now)) {
            throw new Error(`Tool "${name}" activation failed at ${activationBoundary(activation)}; host_registered=${activation.host_registered}, active_tool=${activation.active_tool}, callable_now=${activation.callable_now}. Registration was rolled back. Do not use spawn as proof of tool invocation.`);
        }
    }
    catch (error) {
        if (persisted) {
            if (authoritative.bytes !== undefined)
                writeTextAtomic(recipePath, authoritative.bytes);
            else if (existsSync(recipePath))
                unlinkSync(recipePath);
        }
        if (rollbackEntry) {
            tools.set(name, rollbackEntry);
            deps.registerRuntimeTool(rollbackEntry);
        }
        else {
            tools.delete(name);
        }
        deps.setActiveTools(activeBefore);
        throw new Error(ExecutionOutput.formatToolText(registrationTransactionFailureText(`${transactionStage}`, `${resolutionContext.generation}`, `${activeSkillSummary(resolutionContext)}`, `${error instanceof Error ? error.message : String(error)}`)));
    }
    deps.notify(ctx, registryNoticeText("activated", `${name}`), "info");
    const templateWarnings = CommandTemplates.getCommandTemplateWarnings(typeof cfg.recipe?.template === "object" && !Array.isArray(cfg.recipe.template)
        ? cfg.recipe.template
        : { template: cfg.recipe?.template ?? cfg.template });
    const warningText = templateWarnings.length > 0
        ? `\nWarnings:\n${templateWarnings.map((warning) => `- ${warning}`).join("\n")}`
        : "";
    const callableNow = activation?.callable_now ?? false;
    const source = requestedSource ?? "template";
    const argSummary = RecipesDiscovery.summarizeRegisteredToolArgs(cfg);
    const nextActions = registrationNextActions(name, callableNow);
    let displayBoundary;
    const outcomeText = callableNow
        ? `${existing ? "Updated" : "Registered"} tool "${name}" from ${source}; callable_now=true`
        : `Persisted tool "${name}" from ${source}; callable_now=false; activation_boundary=${displayBoundary = activationBoundary(activation)}`;
    // Keep original fallible advisory evaluation/order after effects, before the new text.
    void `${outcomeText}; required=${Schema.formatToolArgs(argSummary.required)}; optional=${Schema.formatToolArgs(argSummary.optional)}; next=${nextActions[0]}.${warningText}`;
    return {
        content: [
            textContent(ExecutionOutput.formatToolText(registrationReceiptText({ tool: name, result: callableNow ? existing ? "updated" : "registered" : "persisted",
                source, callable: Boolean(callableNow), boundary: displayBoundary, required: argSummary.required,
                optional: argSummary.optional, warnings: templateWarnings, next: nextActions[0] }))),
        ],
        details: {
            active_tool: activation?.active_tool ?? false,
            activation: activation?.activation ?? "unverified",
            activation_boundary: activationBoundary(activation),
            args: cfg.args,
            callable_now: callableNow,
            defaults: cfg.defaults,
            host_registered: activation?.host_registered ?? false,
            next_actions: nextActions,
            optional_args: argSummary.optional,
            persisted: true,
            registry_active: tools.get(name) === cfg,
            required_args: argSummary.required,
            resolved: true,
            source,
            ...(cfg.recipe?.async !== undefined ? { async: cfg.recipe.async } : {}),
            ...(templateWarnings.length > 0 ? { templateWarnings } : {}),
            tool: name,
            validated: true,
        },
    };
}
export async function executeRegisterTool(params, ctx, deps) {
    const input = params;
    if (!input.name)
        return executeRegisterToolUnlocked(params, ctx, deps);
    const name = Identity.normalizeToolName(input.name);
    return !name ? executeRegisterToolUnlocked(params, ctx, deps)
        : withFileMutationLock(getToolRecipePath(deps, name), () => executeRegisterToolUnlocked(params, ctx, deps));
}
