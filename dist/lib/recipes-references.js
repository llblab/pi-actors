/**
 * Template recipe reference helpers
 * Zones: registry config, async runs, path resolution
 * Owns detection, loading, and recipe-layer expansion for template recipe files
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import * as CommandTemplates from "./command-templates.js";
import * as Paths from "./paths.js";
import * as RecipeControl from "./recipe-control.js";
import * as Schema from "./schema.js";
import { assertIdleDelay, MIN_IDLE_MS } from "./self-prompt.js";
export const MAX_RECIPE_FILE_BYTES = 1024 * 1024;
const MAX_RECIPE_IMPORT_DEPTH = 32;
/** The selector describes semantics, never registration authority. */
export const CORE_RECIPE_TOOLS = Object.freeze({
    register: "actors_tool_register",
    spawn: "actors_spawn",
    control: "actors_control_apply",
    inspect: "actors_inspect",
});
const RESERVED_AUTHORED_RECIPE_VALUE_NAMES = new Set([
    "recipe_dir",
    "skill_dir",
]);
export const RUNTIME_OWNED_RECIPE_INPUT_NAMES = Object.freeze([
    "owner_id",
    "recipe_dir",
    "run_instance_id",
    "runtime_state_root",
    "session_id",
    "skill_dir",
    "state_dir",
    "trace_file",
]);
const RUNTIME_OWNED_RECIPE_INPUT_SET = new Set(RUNTIME_OWNED_RECIPE_INPUT_NAMES);
export function isRuntimeOwnedRecipeInput(name) {
    return RUNTIME_OWNED_RECIPE_INPUT_SET.has(name);
}
export function createActiveSkillRecipeContext(skills) {
    const rootsByName = new Map();
    for (const skill of skills) {
        const name = skill.name.trim();
        const skillDir = skill.baseDir
            ? resolve(skill.baseDir)
            : skill.filePath
                ? dirname(resolve(skill.filePath))
                : undefined;
        if (!name || !skillDir)
            continue;
        const roots = rootsByName.get(name) ?? new Set();
        roots.add(resolve(skillDir, "recipes"));
        rootsByName.set(name, roots);
    }
    const namespaces = Object.fromEntries([...rootsByName.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, roots]) => [name, Object.freeze([...roots].sort())]));
    return Object.freeze({ namespaces: Object.freeze(namespaces) });
}
export const EMPTY_ACTIVE_SKILL_RECIPE_CONTEXT = createActiveSkillRecipeContext([]);
export function getActiveSkillRecipeNamespaces(context) {
    return Object.fromEntries(Object.entries(context.namespaces).map(([name, roots]) => [
        name,
        [...roots],
    ]));
}
const SKILL_RECIPE_REFERENCE = /^([a-z][a-z0-9]*(?:-[a-z0-9]+)*)\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)$/;
function qualifiedRecipeNameForFile(file, context) {
    const path = resolve(file);
    for (const [skillName, roots] of Object.entries(context.namespaces)) {
        if (roots.length !== 1)
            continue;
        const root = roots[0];
        const relation = relative(root, path);
        if (relation &&
            dirname(relation) === "." &&
            !relation.startsWith("..") &&
            !isAbsolute(relation)) {
            return `${skillName}/${basename(relation, extname(relation))}`;
        }
    }
    return undefined;
}
function assertRecipeReferencePrefixWasNotRemoved(value) {
    if (value.startsWith("std:")) {
        throw new Error("std: Recipe references were removed in pi-actors 0.46. Use <skill>/<recipe> or an explicit .json/.md file path.");
    }
    if (value.startsWith("skill:")) {
        const identity = value.slice("skill:".length);
        throw new Error(`skill: Recipe references were removed in pi-actors 0.46. Use ${identity} without a prefix.`);
    }
}
function skillRecipeCandidates(value, context) {
    const match = SKILL_RECIPE_REFERENCE.exec(value);
    if (!match)
        return undefined;
    const [, skillName, recipeName] = match;
    const roots = [...(context.namespaces[skillName] ?? [])];
    if (roots.length === 0)
        throw new Error(`Active Skill Recipe not found: ${skillName}/${recipeName}. Owning Skill "${skillName}" is not active. Activate Skill ${skillName}.`);
    if (roots.length > 1)
        throw new Error(`Duplicate active Skill identity ${skillName} (${roots.length} active definitions); ${skillName}/${recipeName} cannot resolve unambiguously. Keep one active definition of this Skill.`);
    const root = roots[0];
    const candidates = ["json", "md"].map((extension) => resolve(root, `${recipeName}.${extension}`));
    const existing = candidates.filter((candidate) => existsSync(candidate));
    if (existing.length === 0) {
        throw new Error(`Skill Recipe component not found: ${skillName}/${recipeName}; owning Skill "${skillName}" is active. Check the Recipe name in that Skill.`);
    }
    if (existing.length > 1) {
        throw new Error(`Skill Recipe stem collision: ${skillName}/${recipeName} has both .json and .md files`);
    }
    return candidates;
}
const USER_RECIPE_REFERENCE = /^user\/([^/:\\]+)$/;
function userRecipeCandidates(value, recipeRoot) {
    const match = USER_RECIPE_REFERENCE.exec(value);
    if (!match)
        return undefined;
    const stem = match[1];
    if (!stem || stem === "." || stem === "..") {
        throw new Error(`Invalid user Recipe reference: ${value}`);
    }
    const candidates = ["json", "md"].map((extension) => resolve(recipeRoot, `${stem}.${extension}`));
    const existing = candidates.filter((candidate) => existsSync(candidate));
    if (existing.length > 1) {
        throw new Error(`User Recipe stem collision: user/${stem} has both .json and .md files`);
    }
    return { candidates, existing, stem };
}
function recipeReferenceCandidates(value, baseDir, context, recipeRoot = Paths.getRecipeRoot()) {
    const trimmed = value.trim();
    if (!trimmed)
        return undefined;
    assertRecipeReferencePrefixWasNotRemoved(trimmed);
    const userRef = userRecipeCandidates(trimmed, recipeRoot);
    if (userRef) {
        return userRef.existing.length > 0 ? userRef.existing : undefined;
    }
    if (trimmed.endsWith(".json") || trimmed.endsWith(".md")) {
        return [resolve(baseDir, trimmed)];
    }
    return skillRecipeCandidates(trimmed, context);
}
function findOwningSkillDir(recipeFile) {
    let current = dirname(recipeFile);
    while (true) {
        if (existsSync(resolve(current, "SKILL.md")))
            return current;
        const parent = dirname(current);
        if (parent === current)
            return undefined;
        current = parent;
    }
}
function assertRecipeHasNoDeclaredName(raw) {
    if (!Object.hasOwn(raw, "name"))
        return;
    throw new Error('Recipe.name was removed in pi-actors 0.46. The filename defines the Recipe identity. Next: remove the name field and keep the intended filename stem. To validate the file without running it, use actors_spawn recipe=actors/recipe-validate values={"target":"<file-path>"}.');
}
function assertRuntimeRecipeValuesNotDeclared(raw) {
    const args = Array.isArray(raw.args)
        ? Schema.getExplicitToolArgNames(raw.args.map(String))
        : [];
    for (const name of RESERVED_AUTHORED_RECIPE_VALUE_NAMES) {
        if (args.includes(name) ||
            (isRecord(raw.defaults) && Object.hasOwn(raw.defaults, name)) ||
            (isRecord(raw.values) && Object.hasOwn(raw.values, name))) {
            throw new Error(`Recipe runtime value is reserved: ${name}`);
        }
    }
}
export function resolveRecipePath(value, baseDir = Paths.getRecipeRoot()) {
    const candidates = recipeReferenceCandidates(value, baseDir, EMPTY_ACTIVE_SKILL_RECIPE_CONTEXT);
    if (!candidates || candidates.length !== 1) {
        throw new Error(`Recipe file reference must be an explicit .json or .md path: ${value}`);
    }
    return candidates[0];
}
function resolveRecipeImportPath(value, recipeDir, context, recipeRoot = Paths.getRecipeRoot()) {
    const trimmed = value.trim();
    const userRef = userRecipeCandidates(trimmed, recipeRoot);
    if (userRef) {
        if (userRef.existing.length === 0) {
            throw new Error(`User Recipe not found: user/${userRef.stem}. Register it with actors_tool_register or declare an explicit fallback on the import binding.`);
        }
        return userRef.existing[0];
    }
    const candidates = recipeReferenceCandidates(trimmed, recipeDir, context, recipeRoot);
    if (!candidates) {
        throw new Error(`Recipe import must use <skill>/<recipe>, user/<recipe>, or an explicit .json/.md file path: ${value}`);
    }
    return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}
function resolveRecipeImportBinding(binding, recipeDir, context, recipeRoot = Paths.getRecipeRoot()) {
    const target = getImportFrom(binding).trim();
    const fallback = typeof binding === "string" ? undefined : binding.fallback?.trim();
    const userRef = userRecipeCandidates(target, recipeRoot);
    if (userRef) {
        if (userRef.existing.length > 0)
            return userRef.existing[0];
        if (fallback) {
            return resolveRecipeImportPath(fallback, recipeDir, context, recipeRoot);
        }
        throw new Error(`User Recipe not found: user/${userRef.stem}. Register it with actors_tool_register or declare an explicit fallback on the import binding.`);
    }
    return resolveRecipeImportPath(target, recipeDir, context, recipeRoot);
}
export function resolveRecipeReferencePath(value, baseDir = Paths.getRecipeRoot(), context = EMPTY_ACTIVE_SKILL_RECIPE_CONTEXT, recipeRoot = Paths.getRecipeRoot()) {
    if (typeof value !== "string")
        return undefined;
    const candidates = recipeReferenceCandidates(value, baseDir, context, recipeRoot);
    return candidates?.find((candidate) => existsSync(candidate));
}
export function getRecipePath(value, baseDir = Paths.getRecipeRoot(), context = EMPTY_ACTIVE_SKILL_RECIPE_CONTEXT) {
    return resolveRecipeReferencePath(value, baseDir, context);
}
function isImportNode(value) {
    if (!isRecord(value) || Object.hasOwn(value, "template"))
        return false;
    return typeof value.name === "string";
}
function isValidRecipeTemplateNode(value) {
    if (isImportNode(value))
        return true;
    if (isRecord(value)) {
        if (isImportNode(value.template))
            return true;
        if (Array.isArray(value.template))
            return isValidRecipeTemplateArray(value.template);
    }
    return (CommandTemplates.expandCommandTemplateConfigs(value).length > 0);
}
function isValidRecipeTemplateArray(value) {
    return (value.length > 0 && value.every((item) => isValidRecipeTemplateNode(item)));
}
export function isValidRecipeTemplateValue(value) {
    if (typeof value === "string")
        return value.trim().length > 0;
    if (Array.isArray(value))
        return isValidRecipeTemplateArray(value);
    return isValidRecipeTemplateNode(value);
}
function normalizeRecipeTemplate(value) {
    if (typeof value === "string")
        return value.trim() || undefined;
    if (Array.isArray(value)) {
        const template = value;
        return isValidRecipeTemplateArray(template) ? template : undefined;
    }
    if (isImportNode(value))
        return value;
    if (value && typeof value === "object") {
        const template = value;
        if (Array.isArray(template.template) &&
            isValidRecipeTemplateArray(template.template))
            return template;
        if (isImportNode(template.template))
            return template;
        return CommandTemplates.expandCommandTemplateConfigs(template).length > 0
            ? template
            : undefined;
    }
    return undefined;
}
function getRecipeCommandTemplate(raw) {
    const template = raw.template;
    const envelope = {};
    for (const key of [
        "args",
        "defaults",
        "parallel",
        "concurrency",
        "min_successful",
        "label",
        "when",
        "timeout",
        "delay",
        "accept_output",
        "output",
        "retry",
        "failure",
        "recover",
        "repeat",
        "profile",
        "cwd",
        "stdin",
        "env",
        "result_extract",
    ]) {
        if (raw[key] !== undefined)
            envelope[key] = raw[key];
    }
    if (Object.keys(envelope).length === 0)
        return normalizeRecipeTemplate(template);
    if (template && typeof template === "object" && !Array.isArray(template)) {
        return normalizeRecipeTemplate({
            ...envelope,
            ...template,
        });
    }
    return normalizeRecipeTemplate({ ...envelope, template });
}
/** Fail closed on invalid declarative execution context anywhere in the resolved Recipe tree. */
function validateRecipeExecutionContext(value) {
    if (typeof value === "string")
        return;
    if (Array.isArray(value)) {
        for (const item of value)
            validateRecipeExecutionContext(item);
        return;
    }
    if (!isRecord(value))
        return;
    const node = value;
    if (hasNativeSelector(node))
        throw new Error("Native effects require a standalone Recipe");
    if (node.cwd !== undefined && typeof node.cwd !== "string")
        throw new Error("Recipe cwd must be a string.");
    if (node.stdin !== undefined && typeof node.stdin !== "string")
        throw new Error("Recipe stdin must be a string.");
    if (node.tools_default !== undefined && node.tools_default !== "none")
        throw new Error("tools_default must be none.");
    if (node.pipeline_prompt !== undefined &&
        (typeof node.template !== "string" ||
            !(node.pipeline_prompt === "argv" ? !node.stdin && CommandTemplates.splitCommandTemplate(node.template).filter(word => word === "{prompt}").length === 1
                : node.pipeline_prompt === "stdin" && node.stdin === "{prompt}")))
        throw new Error("pipeline_prompt requires a single {prompt} argument or stdin binding.");
    if (node.env !== undefined)
        CommandTemplates.assertValidCommandTemplateEnv(node.env);
    if (node.profile !== undefined)
        CommandTemplates.assertValidCommandTemplateProfile(node.profile);
    if (node.result_extract !== undefined)
        CommandTemplates.assertValidCommandTemplateResultExtract(node.result_extract);
    if (node.template !== undefined)
        validateRecipeExecutionContext(node.template);
    if (node.recover !== undefined)
        validateRecipeExecutionContext(node.recover);
}
function parseMarkdownScalar(value) {
    const trimmed = value.trim();
    if (!trimmed)
        return "";
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
        (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
        try {
            return JSON.parse(trimmed);
        }
        catch {
            return trimmed;
        }
    }
    const quoted = trimmed.match(/^(?:"([^"]*)"|'([^']*)')$/);
    if (quoted)
        return quoted[1] ?? quoted[2] ?? "";
    if (trimmed === "true")
        return true;
    if (trimmed === "false")
        return false;
    if (trimmed === "null")
        return null;
    if (/^-?\d+(?:\.\d+)?$/.test(trimmed))
        return Number(trimmed);
    return trimmed;
}
function parseMarkdownFrontmatterObject(lines) {
    if (lines.every((line) => /^\s*-\s+/.test(line))) {
        return lines.map((line) => parseMarkdownScalar(line.replace(/^\s*-\s+/, "")));
    }
    const result = {};
    for (let index = 0; index < lines.length; index += 1) {
        const match = lines[index].match(/^\s{2}([A-Za-z_][A-Za-z0-9_.-]*):\s*(.*)$/);
        if (!match)
            continue;
        if (match[2]) {
            result[match[1]] = parseMarkdownScalar(match[2]);
            continue;
        }
        const nested = [];
        while (index + 1 < lines.length && /^\s{4}/.test(lines[index + 1])) {
            index += 1;
            nested.push(lines[index].slice(2));
        }
        result[match[1]] = parseMarkdownFrontmatterObject(nested);
    }
    return result;
}
function normalizeMarkdownFrontmatterField(key, value) {
    if (key === "args" && typeof value === "string") {
        return value
            .split(",")
            .map((item) => item.trim())
            .filter(Boolean);
    }
    if (key === "defaults" && Array.isArray(value)) {
        return Object.fromEntries(value
            .filter((item) => typeof item === "string")
            .map((item) => {
            const separator = item.indexOf(":");
            return separator < 0
                ? [item.trim(), ""]
                : [
                    item.slice(0, separator).trim(),
                    parseMarkdownScalar(item.slice(separator + 1)),
                ];
        })
            .filter(([name]) => Boolean(name)));
    }
    return value;
}
function parseMarkdownFrontmatter(value) {
    const result = {};
    const lines = value.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (!line.trim() || line.trim().startsWith("#"))
            continue;
        const match = line.match(/^([A-Za-z_][A-Za-z0-9_.-]*):\s*(.*)$/);
        if (!match)
            continue;
        if (match[2]) {
            result[match[1]] = normalizeMarkdownFrontmatterField(match[1], parseMarkdownScalar(match[2]));
            continue;
        }
        const nested = [];
        while (index + 1 < lines.length && /^\s+/.test(lines[index + 1])) {
            index += 1;
            nested.push(lines[index]);
        }
        result[match[1]] = normalizeMarkdownFrontmatterField(match[1], parseMarkdownFrontmatterObject(nested));
    }
    return result;
}
function findMarkdownRecipeFence(body) {
    const pattern = /```([^\n`]*)\n([\s\S]*?)```/g;
    for (const match of body.matchAll(pattern)) {
        const info = match[1].trim().toLowerCase();
        if (info.includes("recipe") ||
            info.includes("template") ||
            info.includes("command") ||
            info.includes("json")) {
            return { info, body: match[2].trim() };
        }
    }
    return undefined;
}
function parseMarkdownRecipeConfig(content) {
    const lines = content.split(/\r?\n/);
    if (lines[0]?.trim() !== "---")
        return undefined;
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
    if (end === -1)
        return undefined;
    const frontmatter = parseMarkdownFrontmatter(lines.slice(1, end).join("\n"));
    const fence = findMarkdownRecipeFence(lines.slice(end + 1).join("\n"));
    if (!fence)
        return Object.hasOwn(frontmatter, "template") ? frontmatter : undefined;
    const text = fence.body.trim();
    if (!text)
        return undefined;
    if (fence.info.includes("json") ||
        fence.info.includes("recipe") ||
        text.startsWith("{") ||
        text.startsWith("[") ||
        text.startsWith('"')) {
        try {
            const parsed = JSON.parse(text);
            if (isRecord(parsed) && Object.hasOwn(parsed, "template"))
                return { ...frontmatter, ...parsed };
            return { ...frontmatter, template: parsed };
        }
        catch {
            if (fence.info.includes("json") || fence.info.includes("recipe"))
                return undefined;
        }
    }
    return { ...frontmatter, template: text };
}
export function diagnoseRawRecipeConfigFailure(path) {
    if (!existsSync(path))
        return "file does not exist";
    const size = statSync(path).size;
    if (size > MAX_RECIPE_FILE_BYTES) {
        return `file exceeds size limit ${MAX_RECIPE_FILE_BYTES} bytes`;
    }
    try {
        const content = readFileSync(path, "utf8");
        if (path.endsWith(".md")) {
            const lines = content.split(/\r?\n/);
            if (lines[0]?.trim() !== "---") {
                return "Markdown recipe must start with frontmatter";
            }
            const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
            if (end === -1)
                return "Markdown recipe frontmatter is not closed";
            const parsed = parseMarkdownRecipeConfig(content);
            if (!parsed)
                return "Markdown recipe has no executable recipe/template fence";
            if (!Object.hasOwn(parsed, "template"))
                return "recipe must define template";
            return undefined;
        }
        const raw = JSON.parse(content);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            return "JSON recipe must be an object";
        }
        if (!Object.hasOwn(raw, "template"))
            return "recipe must define template";
        return undefined;
    }
    catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
}
/** Decode already selected text with the raw Recipe grammar; performs no path lookup or admission. */
export function parseRawRecipeConfigText(path, content) {
    if (path.endsWith(".md"))
        return parseMarkdownRecipeConfig(content);
    const raw = JSON.parse(content);
    return raw && typeof raw === "object" ? raw : undefined;
}
export function readRawRecipeConfig(path) {
    if (!existsSync(path))
        return undefined;
    const size = statSync(path).size;
    if (size > MAX_RECIPE_FILE_BYTES) {
        throw new Error(`Recipe file exceeds size limit ${MAX_RECIPE_FILE_BYTES} bytes: ${path}`);
    }
    try {
        return parseRawRecipeConfigText(path, readFileSync(path, "utf8"));
    }
    catch {
        return undefined;
    }
}
export function getRecipeIdFromPath(file) {
    return basename(file, extname(file));
}
function readRecipeConfig(value) {
    const path = resolveRecipeReferencePath(value);
    return path ? readResolvedRecipeConfig(path) : undefined;
}
function isRecord(value) {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
function getRecipeImports(raw) {
    if (!isRecord(raw.imports))
        return {};
    const result = {};
    for (const [alias, value] of Object.entries(raw.imports)) {
        if (!/^[A-Za-z0-9_.-]+$/.test(alias))
            throw new Error(`Invalid recipe import alias: ${alias}`);
        if (typeof value === "string") {
            result[alias] = value;
            continue;
        }
        if (!isRecord(value))
            throw new Error(`Recipe import must be a string or object: ${alias}`);
        const from = typeof value.from === "string" ? value.from.trim() : "";
        if (!from)
            throw new Error(`Recipe import must define from: ${alias}`);
        const fallback = typeof value.fallback === "string" ? value.fallback.trim() : undefined;
        if (value.fallback !== undefined &&
            (typeof value.fallback !== "string" || !fallback)) {
            throw new Error(`Recipe import fallback must be a non-empty string: ${alias}`);
        }
        result[alias] = {
            from,
            ...(fallback ? { fallback } : {}),
            ...(isRecord(value.defaults) ? { defaults: value.defaults } : {}),
            ...(isRecord(value.values) ? { values: value.values } : {}),
        };
    }
    return result;
}
function getImportFrom(value) {
    return typeof value === "string" ? value : (value.from ?? "");
}
function getPathValue(source, path) {
    if (!path)
        return source;
    let current = source;
    for (const key of path.split(".")) {
        if (!key)
            continue;
        if (!isRecord(current) || !Object.hasOwn(current, key))
            return undefined;
        current = current[key];
    }
    return current;
}
function resolveImportRef(ref, imports, allowMissing = false) {
    for (const [alias, imported] of Object.entries(imports)) {
        const prefix = `${alias}.`;
        if (!ref.startsWith(prefix))
            continue;
        const rest = ref.slice(prefix.length);
        const match = /^(name|file|defaults|values)(?:\.(.+))?$/.exec(rest);
        if (!match)
            return { matched: false, value: undefined };
        const section = match[1];
        if (section === "name")
            return { matched: true, value: imported.name };
        if (section === "file")
            return { matched: true, value: imported.file };
        const value = section === "defaults" ? imported.defaults : imported.values;
        const resolved = getPathValue(value, match[2]);
        if (resolved === undefined && !allowMissing)
            throw new Error(`Unknown recipe import reference: ${ref}`);
        return { matched: true, value: resolved };
    }
    return { matched: false, value: undefined };
}
function isFalsyImportValue(value) {
    return (value === undefined ||
        value === null ||
        value === false ||
        value === 0 ||
        value === "");
}
function parseImportLiteral(value, imports) {
    const trimmed = value.trim();
    const quoted = trimmed.match(/^(["'])(.*)\1$/);
    if (quoted)
        return quoted[2];
    const resolved = resolveImportRef(trimmed, imports, true);
    return resolved.matched ? resolved.value : trimmed;
}
function evaluateImportExpression(content, imports) {
    const trimmed = content.trim();
    const ternary = trimmed.match(/^(.+?)\?([^:]*):(.*)$/);
    if (ternary) {
        const condition = resolveImportRef(ternary[1].trim(), imports, true);
        if (!condition.matched)
            return { matched: false, value: undefined };
        return {
            matched: true,
            value: parseImportLiteral(isFalsyImportValue(condition.value) ? ternary[3] : ternary[2], imports),
        };
    }
    const fallback = trimmed.match(/^([^=]+)=(.*)$/);
    if (fallback) {
        const resolved = resolveImportRef(fallback[1].trim(), imports, true);
        if (!resolved.matched)
            return { matched: false, value: undefined };
        return {
            matched: true,
            value: resolved.value === undefined || resolved.value === null
                ? parseImportLiteral(fallback[2], imports)
                : resolved.value,
        };
    }
    return resolveImportRef(trimmed, imports);
}
function substituteImportRefs(value, imports) {
    if (typeof value === "string") {
        const exact = /^\{([^{}]+)\}$/.exec(value);
        if (exact) {
            const resolved = evaluateImportExpression(exact[1], imports);
            if (resolved.matched)
                return resolved.value;
        }
        return value.replaceAll(/\{([^{}]+)\}/g, (token, ref) => {
            const resolved = evaluateImportExpression(String(ref), imports);
            return resolved.matched ? String(resolved.value ?? "") : token;
        });
    }
    if (Array.isArray(value))
        return value.map((item) => substituteImportRefs(item, imports));
    if (isRecord(value)) {
        const result = {};
        for (const [key, child] of Object.entries(value))
            result[key] = substituteImportRefs(child, imports);
        return result;
    }
    return value;
}
function mergeDefaults(...items) {
    const merged = Object.assign({}, ...items.filter(Boolean));
    return Object.keys(merged).length > 0 ? merged : undefined;
}
function assertRecipeDefaultsDeclared(args, defaults, label) {
    const spec = Schema.parseToolArgDeclarationList(args ?? []);
    if (spec.error)
        throw new Error(spec.error);
    if (spec.args.length === 0)
        return;
    const declared = new Set(spec.args);
    for (const key of Object.keys(defaults ?? {})) {
        if (!declared.has(key))
            throw new Error(`Unknown ${label} argument: ${key}`);
    }
}
function assertRecipeArgumentContract(config, label = "Recipe default") {
    assertRecipeDefaultsDeclared(config.args, config.defaults, label);
    const spec = Schema.parseToolArgDeclarationList(config.args ?? []);
    if (spec.error)
        throw new Error(spec.error);
    Schema.assertCompatibleToolArgTypes(spec.argTypes, Schema.getTemplateArgTypes(config));
    const staticValues = Object.fromEntries(Object.entries({ ...config.defaults, ...config.values }).filter(([, value]) => typeof value !== "string" || !/\{[^{}]+\}/.test(value)));
    Schema.normalizeRuntimeValues(staticValues, spec.argTypes);
}
function resolveRecipeValueLayers(args, ...layers) {
    const spec = Schema.parseToolArgDeclarationList(args ?? []);
    if (spec.error)
        throw new Error(spec.error);
    const merged = mergeDefaults(spec.defaults, ...layers);
    if (!merged)
        return undefined;
    const staticValues = Object.fromEntries(Object.entries(merged).filter(([, value]) => typeof value !== "string" || !/\{[^{}]+\}/.test(value)));
    return {
        ...merged,
        ...Schema.normalizeRuntimeValues(staticValues, spec.argTypes),
    };
}
function mergeProfiles(baseProfile, templateProfile, overrideProfile, resolutionValues) {
    const hasOverride = overrideProfile !== undefined;
    if (hasOverride && !isRecord(overrideProfile)) {
        CommandTemplates.assertValidCommandTemplateProfile(overrideProfile);
    }
    const hasAny = Boolean(baseProfile || templateProfile || hasOverride);
    if (!hasAny)
        return undefined;
    const merged = {
        ...(baseProfile ?? {}),
        ...(templateProfile ?? {}),
        ...(isRecord(overrideProfile) ? overrideProfile : {}),
    };
    const validated = CommandTemplates.assertValidCommandTemplateProfile(merged);
    return resolutionValues
        ? CommandTemplates.resolveProfilePlaceholders(validated, resolutionValues)
        : validated;
}
function applyDefaultsToTemplate(template, defaults, overrides, baseProfile, importedArgs) {
    const cleanOverrides = { ...overrides };
    delete cleanOverrides.name;
    delete cleanOverrides.template;
    delete cleanOverrides.values;
    delete cleanOverrides.defaults;
    delete cleanOverrides.profile;
    if (typeof template === "object" && !Array.isArray(template)) {
        const mergedDefaults = mergeDefaults(template.defaults, defaults);
        const mergedProfile = mergeProfiles(baseProfile, template.profile, overrides.profile, mergedDefaults);
        return {
            ...template,
            ...cleanOverrides,
            ...(importedArgs && !template.args ? { args: importedArgs } : {}),
            ...(mergedProfile ? { profile: mergedProfile } : {}),
            ...(mergedDefaults ? { defaults: mergedDefaults } : {}),
        };
    }
    const mergedProfile = mergeProfiles(baseProfile, undefined, overrides.profile, defaults);
    return {
        ...cleanOverrides,
        ...(importedArgs ? { args: importedArgs } : {}),
        ...(mergedProfile ? { profile: mergedProfile } : {}),
        ...(defaults ? { defaults } : {}),
        template,
    };
}
function withActorRecipeContext(value, context) {
    if (typeof value === "object" && !Array.isArray(value)) {
        return { ...value, actorRecipeContext: context };
    }
    return { actorRecipeContext: context, template: value };
}
function loadDelegatedRecipe(value, currentRecipeFile, stack, options) {
    const path = resolveRecipeReferencePath(value, dirname(currentRecipeFile), options.skillContext, options.recipeRoot);
    if (!path)
        return undefined;
    const config = readResolvedRecipeConfig(path, [...stack, currentRecipeFile], options);
    if (!config)
        throw new Error(`Template recipe must define template: ${path}`);
    if (config.disabled === true)
        throw new Error(`Template recipe is disabled: ${path}`);
    return config;
}
function applyDelegatedRecipeToNode(delegated, overrides = {}) {
    if (delegated.native)
        throw new Error("Native effects cannot be embedded in a command graph");
    const nodeDefaults = isRecord(overrides.defaults)
        ? overrides.defaults
        : undefined;
    const nodeValues = isRecord(overrides.values) ? overrides.values : undefined;
    const values = resolveRecipeValueLayers(delegated.args, delegated.defaults, delegated.values, nodeDefaults, nodeValues, {
        ...(delegated.recipe_dir ? { recipe_dir: delegated.recipe_dir } : {}),
        ...(delegated.skill_dir ? { skill_dir: delegated.skill_dir } : {}),
    });
    return applyDefaultsToTemplate(delegated.template, values, overrides);
}
function expandRecipeDelegations(value, currentRecipeFile, stack, options = {}) {
    if (typeof value === "string") {
        const delegated = loadDelegatedRecipe(value, currentRecipeFile, stack, options);
        return delegated ? applyDelegatedRecipeToNode(delegated) : value;
    }
    if (Array.isArray(value)) {
        return value.map((item) => expandRecipeDelegations(item, currentRecipeFile, stack, options));
    }
    const record = value;
    if (typeof record.template === "string") {
        const delegated = loadDelegatedRecipe(record.template, currentRecipeFile, stack, options);
        if (delegated)
            return applyDelegatedRecipeToNode(delegated, record);
    }
    if (Array.isArray(record.template)) {
        return {
            ...record,
            template: record.template.map((item) => expandRecipeDelegations(item, currentRecipeFile, stack, options)),
        };
    }
    if (record.template && typeof record.template === "object") {
        return {
            ...record,
            template: expandRecipeDelegations(record.template, currentRecipeFile, stack, options),
        };
    }
    return value;
}
function getDirectDelegatedRecipe(value, currentRecipeFile, stack, options = {}) {
    if (typeof value === "string")
        return loadDelegatedRecipe(value, currentRecipeFile, stack, options);
    if (!Array.isArray(value) && typeof value.template === "string") {
        return loadDelegatedRecipe(value.template, currentRecipeFile, stack, options);
    }
    return undefined;
}
function resolveDirectDelegationArgs(delegated, wrapperArgs, wrapperDefaults) {
    if (!Array.isArray(delegated.args))
        return Array.isArray(wrapperArgs) ? wrapperArgs.map(String) : undefined;
    const delegatedSpec = Schema.parseToolArgDeclarationList(delegated.args);
    if (delegatedSpec.error)
        throw new Error(delegatedSpec.error);
    const wrapperDeclarations = Array.isArray(wrapperArgs)
        ? wrapperArgs.map(String)
        : [];
    const wrapperSpec = Schema.parseToolArgDeclarationList(wrapperDeclarations);
    if (wrapperSpec.error)
        throw new Error(wrapperSpec.error);
    const declared = new Set(delegatedSpec.args);
    for (const arg of wrapperSpec.args) {
        if (!declared.has(arg))
            throw new Error(`Unknown delegated Recipe argument: ${arg}`);
    }
    Schema.assertCompatibleToolArgTypes(delegatedSpec.argTypes, wrapperSpec.argTypes);
    assertRecipeDefaultsDeclared(delegated.args, wrapperDefaults, "delegated Recipe default");
    Schema.normalizeRuntimeValues(Object.fromEntries(Object.entries(wrapperDefaults ?? {}).filter(([, value]) => typeof value !== "string" || !/\{[^{}]+\}/.test(value))), delegatedSpec.argTypes);
    return delegated.args;
}
function expandImportNodes(value, imports, options = {}) {
    if (typeof value === "string")
        return value;
    if (Array.isArray(value)) {
        return value.map((item) => expandImportNodes(item, imports, options));
    }
    const record = value;
    const importAlias = !Object.hasOwn(record, "template") && typeof record.name === "string"
        ? record.name
        : undefined;
    if (importAlias) {
        const imported = imports[importAlias];
        if (!imported)
            throw new Error(`Unknown recipe import: ${importAlias}`);
        const nodeDefaults = isRecord(record.defaults)
            ? record.defaults
            : undefined;
        const rawNodeValues = isRecord(record.values) ? record.values : undefined;
        const importedArgNames = Array.isArray(imported.config.args) && imported.config.args.length > 0
            ? new Set(Schema.getExplicitToolArgNames(imported.config.args))
            : undefined;
        const nodeValues = rawNodeValues && importedArgNames
            ? Object.fromEntries(Object.entries(rawNodeValues).filter(([key]) => importedArgNames.has(key)))
            : rawNodeValues;
        const defaults = resolveRecipeValueLayers(imported.config.args, imported.defaults, imported.values, nodeDefaults, nodeValues);
        const expanded = applyDefaultsToTemplate(imported.config.template, defaults, record, imported.config.profile, imported.config.args);
        // Preserve the imported dispatch contract even when the role supplies
        // its own wider args. Dynamic members must be checked before fanout.
        const profileType = Schema.parseToolArgDeclarationList(imported.config.args ?? []).argTypes.profile;
        if (profileType?.kind === "enum" && typeof expanded === "object" && !Array.isArray(expanded))
            expanded.profileBinding = { ids: profileType.values, acceptsModel: importedArgNames?.has("model") === true };
        return options.includeActorRecipeContext
            ? withActorRecipeContext(expanded, {
                alias: imported.alias,
                file: imported.file,
                name: imported.name,
                path: imported.alias,
                role: "import",
            })
            : expanded;
    }
    if (Array.isArray(record.template)) {
        return {
            ...record,
            template: record.template.map((item) => expandImportNodes(item, imports, options)),
        };
    }
    if (record.template && typeof record.template === "object") {
        return {
            ...record,
            template: expandImportNodes(record.template, imports, options),
        };
    }
    return value;
}
function hasNativeSelector(node) {
    return Object.hasOwn(node, "native") || Object.hasOwn(node, "notify");
}
/** Examine only executable positions, never arbitrary argument data. */
export function assertCommandGraph(value) {
    if (Array.isArray(value)) {
        for (const step of value)
            assertCommandGraph(step);
    }
    else if (isRecord(value)) {
        if (hasNativeSelector(value))
            throw new Error("Native effects require a standalone Recipe");
        assertCommandGraph(value.template);
        assertCommandGraph(value.recover);
    }
}
function resolveNativeRecipe(raw, path) {
    const selector = raw.template;
    if (!isRecord(selector) || Object.keys(selector).length !== 1)
        throw new Error("Expected one static native operation");
    // Only the original standalone Notify spelling is a compatibility alias.
    const operation = Object.hasOwn(selector, "native") ? selector.native :
        Object.hasOwn(selector, "notify") && selector.notify === true ? "notify" : undefined;
    if (operation === "notify")
        return notificationRecipe(raw, path);
    if (typeof operation !== "string" || !Object.hasOwn(CORE_RECIPE_TOOLS, operation))
        throw new Error("Unknown or dynamic native operation");
    if (getRecipeIdFromPath(path) !== operation)
        throw new Error("Protected core Recipe name must match its operation");
    if (Object.keys(raw).some(key => key !== "description" && key !== "template") ||
        typeof raw.description !== "string" || !raw.description.trim())
        throw new Error("Protected core Recipes require only a description and a native selector");
    return {
        name: getRecipeIdFromPath(path), recipe_dir: dirname(path), description: raw.description.trim(),
        native: { operation: operation }, template: {},
    };
}
/** Bootstrap never consults an active Skill, a user registry or an import for a core definition. */
export function readCoreToolRecipe(operation) {
    if (!Object.hasOwn(CORE_RECIPE_TOOLS, operation))
        throw new Error("Unknown core operation");
    const path = fileURLToPath(new URL(`../skills/actors/recipes/${operation}.json`, import.meta.url));
    const raw = readRawRecipeConfig(path);
    const recipe = raw && resolveNativeRecipe(raw, path);
    if (recipe?.native?.operation !== operation || !recipe.description)
        throw new Error(`Missing or mismatched protected core Recipe: ${operation}`);
    return { name: CORE_RECIPE_TOOLS[operation], description: recipe.description };
}
function notificationRecipe(raw, path, parent) {
    const allowed = ["description", "defaults", "disabled", "template"];
    if (!parent)
        allowed.push("delay", "args");
    if (Object.keys(raw).some(key => !allowed.includes(key)) || (parent && typeof raw.template !== "string"))
        throw new Error("notify requires a standalone native template or direct delegation, not Run or command options");
    const delay = parent?.native?.operation === "notify" ? parent.native.delay :
        raw.delay === undefined ? MIN_IDLE_MS : raw.delay;
    let argument;
    if (typeof delay === "string") {
        const names = Schema.getTemplatePlaceholderNames({ delay, template: "" });
        argument = names[0];
        if (!argument || delay !== `{${argument}}`)
            throw new Error("notify delay requires one numeric placeholder");
        if (isRuntimeOwnedRecipeInput(argument) || ["prompt", "delivery", "after_seconds", "current_model", "current_thinking"].includes(argument) ||
            argument in Object.prototype || CommandTemplates.isCommandTemplateRepeatPlaceholder(argument)) {
            throw new Error("Reserved notify delay argument");
        }
    }
    else {
        assertIdleDelay(delay);
    }
    const declarations = raw.args ?? [];
    if (!Array.isArray(declarations))
        throw new Error("notify args must be an array");
    const spec = Schema.parseToolArgDeclarationList(declarations);
    if (spec.error || (declarations.length && (declarations.length !== 1 || spec.args[0] !== argument ||
        !argument || spec.argTypes[argument]?.kind !== "number"))) {
        throw new Error("Only the bound notify delay argument may be declared, with type number");
    }
    const defaults = raw.defaults === undefined ? {} : raw.defaults;
    if (!isRecord(defaults))
        throw new Error("Invalid notify defaults");
    if (Object.hasOwn(defaults, "after_seconds"))
        throw new Error("Replace after_seconds with delay in milliseconds (seconds × 1000)");
    if (Object.keys(defaults).some(key => key !== "delivery" && key !== argument))
        throw new Error("Unknown notify default");
    const args = ["prompt:string", "delivery:enum(followUp,steer)"];
    if (argument)
        args.push(`${argument}:number`);
    const merged = resolveRecipeValueLayers(args, { delivery: "followUp" }, spec.defaults, parent?.defaults, defaults);
    if (merged.delivery !== "followUp" && merged.delivery !== "steer")
        throw new Error("Invalid notify delivery");
    if (argument && Object.hasOwn(merged, argument))
        assertIdleDelay(Number(merged[argument]));
    return {
        name: getRecipeIdFromPath(path), recipe_dir: dirname(path), native: { operation: "notify", delay, argument },
        description: typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : parent?.description,
        disabled: raw.disabled === true, args, defaults: merged, template: { args },
    };
}
export function readResolvedRecipeConfig(file, stack = [], options = {}) {
    const path = resolveRecipePath(file, stack.length > 0 ? dirname(stack.at(-1)) : Paths.getRecipeRoot());
    if (stack.includes(path)) {
        throw new Error(`Cyclic recipe import: ${[...stack, path].join(" -> ")}`);
    }
    if (stack.length >= MAX_RECIPE_IMPORT_DEPTH) {
        throw new Error(`Recipe import depth exceeds limit ${MAX_RECIPE_IMPORT_DEPTH}: ${[...stack, path].join(" -> ")}`);
    }
    const raw = options.authoredEntry?.path === path
        ? options.authoredEntry.recipe
        : readRawRecipeConfig(path);
    if (!raw || !Object.hasOwn(raw, "template"))
        return undefined;
    if (raw.disabled === true && stack.length > 0) {
        throw new Error(`Imported or delegated Recipe is disabled: ${path}. Re-enable it via actors_tool_register before invoking dependent Recipes.`);
    }
    assertRecipeHasNoDeclaredName(raw);
    RecipeControl.assertRecipeHasNoMailbox(raw);
    assertRuntimeRecipeValuesNotDeclared(raw);
    if (isRecord(raw.template) && hasNativeSelector(raw.template))
        return resolveNativeRecipe(raw, path);
    assertCommandGraph(raw);
    assertRecipeArgumentContract(raw);
    if (raw.profile !== undefined)
        CommandTemplates.assertValidCommandTemplateProfile(raw.profile);
    const effectiveRecipeRoot = options.recipeRoot ?? Paths.getRecipeRoot();
    const imports = {};
    for (const [alias, binding] of Object.entries(getRecipeImports(raw))) {
        const importPath = resolveRecipeImportBinding(binding, dirname(path), options.skillContext ?? EMPTY_ACTIVE_SKILL_RECIPE_CONTEXT, effectiveRecipeRoot);
        const config = readResolvedRecipeConfig(importPath, [...stack, path], options);
        if (!config)
            throw new Error(`Recipe import not found: ${alias}`);
        if (config.native)
            throw new Error("Native effects cannot be imported into a command graph");
        const bindingDefaults = typeof binding === "string" ? undefined : binding.defaults;
        const bindingValues = typeof binding === "string" ? undefined : binding.values;
        assertRecipeDefaultsDeclared(config.args, bindingDefaults, `Recipe import ${alias} default`);
        const argDefaults = Schema.parseToolArgDeclarationList(config.args ?? []).defaults;
        imports[alias] = {
            alias,
            file: importPath,
            name: getRecipeIdFromPath(importPath),
            config,
            defaults: {
                ...argDefaults,
                ...(config.defaults ?? {}),
                ...(bindingDefaults ?? {}),
            },
            values: {
                ...(bindingValues ?? {}),
                ...(config.recipe_dir ? { recipe_dir: config.recipe_dir } : {}),
                ...(config.skill_dir ? { skill_dir: config.skill_dir } : {}),
            },
        };
    }
    const substituted = substituteImportRefs(raw, imports);
    const template = getRecipeCommandTemplate(substituted);
    if (!template)
        return undefined;
    const expandedImportsTemplate = expandImportNodes(template, imports, options);
    const delegated = getDirectDelegatedRecipe(expandedImportsTemplate, path, stack, options);
    if (delegated?.native) {
        if (delegated.native.operation !== "notify")
            throw new Error("Protected core Recipes cannot be delegated");
        return notificationRecipe(raw, path, delegated);
    }
    const expandedTemplate = delegated
        ? applyDelegatedRecipeToNode(delegated, typeof expandedImportsTemplate === "object" &&
            !Array.isArray(expandedImportsTemplate)
            ? expandedImportsTemplate
            : {})
        : expandRecipeDelegations(expandedImportsTemplate, path, stack, options);
    validateRecipeExecutionContext(expandedTemplate);
    const recipeName = getRecipeIdFromPath(path);
    const recipeDir = dirname(path);
    const skillDir = findOwningSkillDir(path);
    if (!skillDir &&
        JSON.stringify({
            artifacts: substituted.artifacts,
            cwd: substituted.cwd,
            defaults: substituted.defaults,
            env: substituted.env,
            result_extract: substituted.result_extract,
            stdin: substituted.stdin,
            template: substituted.template,
            values: substituted.values,
        }).includes("{skill_dir}")) {
        throw new Error(`Recipe uses {skill_dir} outside an owning Skill directory: ${path}`);
    }
    const templateWithContext = options.includeActorRecipeContext
        ? withActorRecipeContext(expandedTemplate, {
            file: path,
            name: recipeName,
            path: recipeName,
            role: stack.length > 0 ? "import" : "entry",
        })
        : expandedTemplate;
    const wrapperDefaults = isRecord(substituted.defaults)
        ? substituted.defaults
        : undefined;
    const mergedDefaults = mergeDefaults(delegated?.defaults, wrapperDefaults);
    const effectiveArgs = delegated
        ? resolveDirectDelegationArgs(delegated, substituted.args, wrapperDefaults)
        : Array.isArray(substituted.args)
            ? substituted.args
            : undefined;
    const artifactSource = isRecord(substituted.artifacts)
        ? substituted.artifacts
        : delegated?.artifacts;
    if (Object.hasOwn(substituted, "control_inputs"))
        throw new Error("control_inputs is derived from recipe.control");
    const { control, control_inputs } = Object.hasOwn(substituted, "control")
        ? RecipeControl.resolveRecipeControl(substituted.control)
        : delegated ?? {};
    return {
        name: recipeName,
        recipe_dir: recipeDir,
        ...(skillDir ? { skill_dir: skillDir } : {}),
        ...(typeof substituted.description === "string" &&
            substituted.description.trim()
            ? { description: substituted.description.trim() }
            : typeof delegated?.description === "string"
                ? { description: delegated.description }
                : {}),
        ...(substituted.profile !== undefined
            ? {
                profile: CommandTemplates.assertValidCommandTemplateProfile(substituted.profile),
            }
            : {}),
        ...(typeof substituted.disabled === "boolean"
            ? { disabled: substituted.disabled }
            : typeof delegated?.disabled === "boolean"
                ? { disabled: delegated.disabled }
                : {}),
        ...(substituted.async === true
            ? { async: true }
            : substituted.async === false
                ? { async: false }
                : delegated?.async === true
                    ? { async: true }
                    : delegated?.async === false
                        ? { async: false }
                        : {}),
        ...(substituted.singleton === true || delegated?.singleton === true
            ? {
                singleton: true,
                singleton_run_id: delegated?.singleton === true
                    ? delegated.singleton_run_id
                    : skillDir
                        ? basename(skillDir)
                        : undefined,
                singleton_recipe_id: delegated?.singleton === true
                    ? delegated.singleton_recipe_id
                    : skillDir
                        ? `${basename(skillDir)}/${recipeName}`
                        : undefined,
            }
            : {}),
        ...(Object.keys(imports).length > 0
            ? { imports: getRecipeImports(raw) }
            : {}),
        template: templateWithContext,
        ...(effectiveArgs ? { args: effectiveArgs } : {}),
        ...(mergedDefaults ? { defaults: mergedDefaults } : {}),
        ...(typeof substituted.parallel === "boolean"
            ? { parallel: substituted.parallel }
            : {}),
        ...(typeof substituted.concurrency === "number" ||
            typeof substituted.concurrency === "string"
            ? { concurrency: substituted.concurrency }
            : {}),
        ...(typeof substituted.min_successful === "number" ||
            typeof substituted.min_successful === "string"
            ? { min_successful: substituted.min_successful }
            : {}),
        ...(typeof substituted.label === "string"
            ? { label: substituted.label }
            : {}),
        ...(typeof substituted.when === "string" ||
            typeof substituted.when === "boolean"
            ? { when: substituted.when }
            : {}),
        ...(typeof substituted.timeout === "number" ||
            typeof substituted.timeout === "string"
            ? { timeout: substituted.timeout }
            : {}),
        ...(typeof substituted.delay === "number" ||
            typeof substituted.delay === "string"
            ? { delay: substituted.delay }
            : {}),
        ...(substituted.accept_output === "review_evidence" || substituted.accept_output === "preflight"
            ? { accept_output: substituted.accept_output }
            : {}),
        ...(typeof substituted.output === "string"
            ? { output: substituted.output }
            : {}),
        ...(typeof substituted.cwd === "string"
            ? { cwd: substituted.cwd }
            : {}),
        ...(typeof substituted.stdin === "string"
            ? { stdin: substituted.stdin }
            : {}),
        ...(isRecord(substituted.env)
            ? { env: substituted.env }
            : {}),
        ...(isRecord(substituted.result_extract)
            ? {
                result_extract: CommandTemplates.assertValidCommandTemplateResultExtract(substituted.result_extract),
            }
            : {}),
        ...(isRecord(artifactSource)
            ? {
                artifacts: Object.fromEntries(Object.entries(artifactSource).filter((entry) => typeof entry[1] === "string")),
            }
            : {}),
        ...(control !== undefined ? { control } : {}),
        ...(control_inputs ? { control_inputs } : {}),
        ...(substituted.retire_when === "children_terminal" ||
            delegated?.retire_when === "children_terminal"
            ? { retire_when: "children_terminal" }
            : {}),
        ...(typeof substituted.retry === "number" ||
            typeof substituted.retry === "string"
            ? { retry: substituted.retry }
            : {}),
        ...(substituted.failure === "continue" ||
            substituted.failure === "branch" ||
            substituted.failure === "root"
            ? { failure: substituted.failure }
            : {}),
        ...(substituted.recover !== undefined
            ? { recover: substituted.recover }
            : {}),
        ...(typeof substituted.repeat === "number"
            ? { repeat: substituted.repeat }
            : {}),
        values: {
            ...(isRecord(substituted.values) ? substituted.values : {}),
            recipe_dir: recipeDir,
            ...(skillDir ? { skill_dir: skillDir } : {}),
        },
    };
}
function collectRecipeContextRecords(file, stack, importPath, context, alias, recipeRoot = Paths.getRecipeRoot()) {
    const path = resolveRecipePath(file, stack.length > 0 ? dirname(stack.at(-1)) : recipeRoot);
    if (stack.includes(path)) {
        throw new Error(`Cyclic recipe import: ${[...stack, path].join(" -> ")}`);
    }
    if (stack.length >= MAX_RECIPE_IMPORT_DEPTH) {
        throw new Error(`Recipe import depth exceeds limit ${MAX_RECIPE_IMPORT_DEPTH}: ${[...stack, path].join(" -> ")}`);
    }
    const raw = readRawRecipeConfig(path);
    if (!raw || !Object.hasOwn(raw, "template"))
        return [];
    assertRecipeHasNoDeclaredName(raw);
    const qualifiedName = qualifiedRecipeNameForFile(path, context);
    const skill = qualifiedName?.split("/", 1)[0];
    const resolvedRoot = resolve(recipeRoot);
    const isUserRegistry = !qualifiedName && dirname(path) === resolvedRoot;
    const stem = getRecipeIdFromPath(path);
    const record = {
        ...(alias ? { alias } : {}),
        depth: stack.length,
        import_path: importPath,
        logical_reference: qualifiedName ?? (isUserRegistry ? `user/${stem}` : basename(path)),
        name: stem,
        recipe: raw,
        role: stack.length === 0 ? "entry" : "import",
        ...(skill ? { skill } : {}),
        source_file: path,
        source_kind: qualifiedName
            ? "active_skill_component"
            : isUserRegistry
                ? "user_registry_capability"
                : "explicit_file_recipe",
    };
    const imports = getRecipeImports(raw);
    const children = Object.entries(imports).flatMap(([childAlias, binding]) => {
        const importFile = resolveRecipeImportBinding(binding, dirname(path), context, recipeRoot);
        return collectRecipeContextRecords(importFile, [...stack, path], [...importPath, childAlias], context, childAlias, recipeRoot);
    });
    return [record, ...children];
}
export function buildRecipeContextRecords(file, context = EMPTY_ACTIVE_SKILL_RECIPE_CONTEXT, recipeRoot = Paths.getRecipeRoot()) {
    return collectRecipeContextRecords(file, [], [], context, undefined, recipeRoot);
}
export function getRecipeTemplate(value) {
    const config = readRecipeConfig(value);
    if (config?.native)
        throw new Error("Native effects cannot be used as command templates");
    return config?.template;
}
export function isRecipeReference(value) {
    return getRecipePath(value) !== undefined;
}
export function isAsyncRecipeReference(value) {
    return readRecipeConfig(value)?.async === true;
}
export function isRecipeTool(template, recipe) {
    return recipe !== undefined || isRecipeReference(template);
}
