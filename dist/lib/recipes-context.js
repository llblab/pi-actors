/**
 * Recipe context contracts and prompt assembly.
 * Zones: live session resolution, async runner prompt context, recipe provenance, LLM child launches
 * Owns the immutable live Recipe environment and compact actor context appended to child-agent prompts.
 */
import { CURRENT_MODEL_VALUE_KEY, CURRENT_THINKING_VALUE_KEY } from "./model-context.js";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as RecipesReferences from "./recipes-references.js";
export function createRecipeResolutionContext(sessionId, cwd, activeSkills) {
    const normalizedSessionId = sessionId.trim();
    if (!normalizedSessionId)
        throw new Error("Recipe resolution session id is required.");
    const normalizedCwd = resolve(cwd);
    const generation = createHash("sha256")
        .update(JSON.stringify({
        activeSkills: RecipesReferences.getActiveSkillRecipeNamespaces(activeSkills),
        cwd: normalizedCwd,
        sessionId: normalizedSessionId,
    }))
        .digest("hex");
    return Object.freeze({
        activeSkills,
        cwd: normalizedCwd,
        generation,
        sessionId: normalizedSessionId,
    });
}
export function createEmptyRecipeResolutionContext(sessionId, cwd) {
    return createRecipeResolutionContext(sessionId, cwd, RecipesReferences.EMPTY_ACTIVE_SKILL_RECIPE_CONTEXT);
}
function commandName(command) {
    return basename(command).toLowerCase();
}
function isPiCommand(command, args) {
    const name = commandName(command);
    if (name === "pi")
        return true;
    if (name !== "node" && name !== "node.exe")
        return false;
    let sdkEntry;
    try {
        // Host-provided SDK imports need not have a filesystem package beside the extension.
        sdkEntry = import.meta.resolve("@earendil-works/pi-coding-agent");
    }
    catch (error) {
        const code = error?.code;
        if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND")
            return false;
        throw error;
    }
    return ["./bundle/cli.js", "./cli.js"].some(path => fileURLToPath(new URL(path, sdkEntry)) === args[0]);
}
const PI_PRINT_FLAGS = new Set(["-p", "--print"]);
const PI_VALUE_OPTIONS = new Set([
    "--api-key",
    "--append-system-prompt",
    "--exclude-tools",
    "--extension",
    "--fork",
    "--mode",
    "--model",
    "--models",
    "--name",
    "--prompt-template",
    "--provider",
    "--session",
    "--session-dir",
    "--skill",
    "--system-prompt",
    "--theme",
    "--thinking",
    "--tools",
]);
const PI_SHORT_VALUE_OPTIONS = new Set(["-e", "-n", "-t", "-xt"]);
function isPiPrintFlag(arg) {
    return PI_PRINT_FLAGS.has(arg);
}
function isPiOption(arg) {
    return arg.startsWith("-") && arg !== "-";
}
function piOptionConsumesNextArg(arg) {
    if (arg.includes("="))
        return false;
    return PI_VALUE_OPTIONS.has(arg) || PI_SHORT_VALUE_OPTIONS.has(arg);
}
function isPiFileArgument(arg) {
    return arg.startsWith("@") && arg.length > 1;
}
function findPiPrintPromptIndexes(args) {
    let printMode = false;
    let positionalOnly = false;
    const promptIndexes = [];
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (!positionalOnly && arg === "--") {
            positionalOnly = true;
            continue;
        }
        if (!positionalOnly && isPiPrintFlag(arg)) {
            printMode = true;
            continue;
        }
        if (!positionalOnly && isPiOption(arg)) {
            if (piOptionConsumesNextArg(arg))
                index += 1;
            continue;
        }
        if (!printMode || isPiFileArgument(arg))
            continue;
        promptIndexes.push(index);
    }
    return promptIndexes;
}
export function findPiPrintPromptIndex(args) {
    return findPiPrintPromptIndexes(args).at(-1);
}
/** Pi text-print stdout (direct or resolved SDK CLI via Node) is the reply; JSON/RPC/interactive output is not. */
export function piPrintResponseMode(command, args) {
    if (!isPiCommand(command, args))
        return undefined;
    let print = false, mode = "text";
    for (let index = 0; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--")
            break;
        if (isPiPrintFlag(arg))
            print = true;
        else if (arg === "--mode")
            mode = args[++index] ?? "";
        else if (arg.startsWith("--mode="))
            mode = arg.slice(7);
        else if (piOptionConsumesNextArg(arg))
            index++;
    }
    return print && mode === "text" ? "text" : "unsupported";
}
function matchesActorContext(record, context) {
    if (!context)
        return record.role === "entry";
    if (context.file && context.file === record.source_file)
        return true;
    if (context.name && context.name === record.name)
        return true;
    if (context.alias && context.alias === record.alias)
        return true;
    return false;
}
function contextPath(record, context) {
    return record.import_path.join(".") || context?.path || record.name;
}
export function markRecipeContextRecords(records, context) {
    let marked = false;
    const result = records.map((record) => {
        if (marked || !matchesActorContext(record, context))
            return record;
        marked = true;
        return {
            ...record,
            you_are_here: true,
            you_are_here_path: contextPath(record, context),
        };
    });
    return result;
}
export function formatRecipeContextJsonl(records, context) {
    return markRecipeContextRecords(records, context)
        .map(({ source_file: _sourceFile, ...record }) => JSON.stringify(record))
        .join("\n");
}
export function buildRecipeContextPromptBlock(records, context) {
    const jsonl = formatRecipeContextJsonl(records, context);
    if (!jsonl)
        return "";
    return [
        "Actor recipe context bundle follows as JSONL.",
        'Each line is one recipe/context record; `"you_are_here": true` marks the recipe node that launched this actor.',
        "Use this as workflow/composition context, while the task prompt remains authoritative.",
        "```jsonl",
        jsonl,
        "```",
    ].join("\n");
}
/** Options that reopen a conversation, which keeps its own model and thinking level. */
const PI_RESUMED_SESSION_FLAGS = ["--continue", "--fork", "--resume", "--session", "-c", "-r"];
const PI_THINKING_SUFFIX = /:(off|minimal|low|medium|high|xhigh|max)$/u;
/**
 * A Pi print launch that names no model or thinking level runs on the coordinator's current ones.
 * Anything the command names itself stays as written.
 */
export function inheritPiModelArgs(command, args, current) {
    if (!isPiCommand(command, args))
        return args;
    let print = false;
    const prefix = commandName(command) === "pi" ? 0 : 1;
    const named = new Map();
    for (let index = prefix; index < args.length; index++) {
        const arg = args[index];
        if (arg === "--")
            break;
        if (!isPiOption(arg))
            continue;
        if (isPiPrintFlag(arg))
            print = true;
        const at = arg.indexOf("=");
        if (at > 0)
            named.set(arg.slice(0, at), arg.slice(at + 1));
        else
            named.set(arg, piOptionConsumesNextArg(arg) ? args[++index] ?? "" : "");
    }
    // File and stdin inputs need policy too; only context injection needs an inline prompt index.
    if (!print || PI_RESUMED_SESSION_FLAGS.some((flag) => named.has(flag)) || named.has("--models"))
        return args;
    const added = [];
    const model = current?.[CURRENT_MODEL_VALUE_KEY];
    if (!named.has("--model") && !named.has("--provider") && typeof model === "string" && model)
        added.push("--model", model);
    const thinking = current?.[CURRENT_THINKING_VALUE_KEY];
    if (!named.has("--thinking") && !PI_THINKING_SUFFIX.test(named.get("--model") ?? "") && typeof thinking === "string" && thinking) {
        added.push("--thinking", thinking);
    }
    return added.length ? [...args.slice(0, prefix), ...added, ...args.slice(prefix)] : args;
}
export function appendRecipeContextToPiArgs(command, args, records, context) {
    if (!records || records.length === 0 || !isPiCommand(command, args))
        return args;
    const promptIndex = findPiPrintPromptIndex(args);
    if (promptIndex === undefined)
        return args;
    const block = buildRecipeContextPromptBlock(records, context);
    if (!block)
        return args;
    const next = [...args];
    next[promptIndex] = `${next[promptIndex]}\n\n${block}`;
    return next;
}
const PI_SESSION_POLICY_FLAGS = new Set([
    "--fork",
    "--no-session",
    "--session",
    "--session-dir",
    "--session-id",
]);
export function attachPiSessionDir(command, args, sessionDir) {
    if (!isPiCommand(command, args) || findPiPrintPromptIndex(args) === undefined) {
        return { args };
    }
    if (args.some((arg) => PI_SESSION_POLICY_FLAGS.has(arg)))
        return { args };
    const prefix = commandName(command) === "pi" ? 0 : 1;
    return { args: [...args.slice(0, prefix), "--session-dir", sessionDir, ...args.slice(prefix)], sessionDir };
}
export function materializePiPrintPromptArg(command, args, promptFile) {
    if (!isPiCommand(command, args))
        return { args };
    const promptIndexes = findPiPrintPromptIndexes(args);
    if (promptIndexes.length === 0)
        return { args };
    const prompt = promptIndexes.map((index) => args[index]).join(" ");
    const path = typeof promptFile === "function" ? promptFile() : promptFile;
    writeFileSync(path, prompt, "utf8");
    const promptIndexSet = new Set(promptIndexes);
    const firstPromptIndex = promptIndexes[0];
    const next = args.flatMap((arg, index) => {
        if (index === firstPromptIndex)
            return [`@${path}`];
        return promptIndexSet.has(index) ? [] : [arg];
    });
    return {
        args: next,
        promptBytes: Buffer.byteLength(prompt),
        promptFile: path,
    };
}
