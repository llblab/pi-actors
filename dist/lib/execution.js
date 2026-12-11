/**
 * Registered tool execution runtime
 * Zones: tool execution, command templates, output formatting
 * Owns command-template invocation execution and pi tool-result payload formatting
 */
import { lstatSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve as resolvePath, win32 } from "node:path";
import * as CommandTemplates from "./command-templates.js";
import { formatFailureOutput, formatOutput, formatToolText, } from "./execution-output.js";
import * as Limits from "./limits.js";
import * as Schema from "./schema.js";
const DEFAULT_MAX_PARALLEL_BRANCHES = 64;
function textContent(text) {
    return { type: "text", text };
}
function createTemplateConfig(cfg) {
    if (!cfg.template)
        throw new Error(`Tool "${cfg.name}" has no command template.`);
    if (typeof cfg.template === "object" && !Array.isArray(cfg.template)) {
        return {
            ...cfg.template,
            args: cfg.template.args ?? cfg.args,
            defaults: mergeDefaults(cfg.defaults, cfg.template.defaults),
        };
    }
    return { args: cfg.args, defaults: cfg.defaults, template: cfg.template };
}
function quoteCommandDetailPart(value) {
    if (value === "")
        return "''";
    if (/^[A-Za-z0-9_/:=.,@%+\-]+$/.test(value))
        return value;
    return `'${value.replaceAll("'", "'\\''")}'`;
}
function formatInvocationDetail(invocation) {
    return [invocation.command, ...invocation.args]
        .map(quoteCommandDetailPart)
        .join(" ");
}
function formatCommandDetail(commands) {
    return commands.length === 1 ? commands[0] : commands.join(" && ");
}
function getExecutionFailureReason(branches, softQuorum, stderr) {
    if (/parallel branch quorum not met/.test(stderr)) {
        return "parallel_quorum_not_met";
    }
    if (branches.length > 0 && softQuorum?.usable === false) {
        return "all_branches_unusable";
    }
    return "command_failed";
}
function mergeDefaults(inherited, own) {
    if (!inherited && !own)
        return undefined;
    return { ...(inherited ?? {}), ...(own ?? {}) };
}
function getNodeLabel(config, index) {
    const normalized = CommandTemplates.normalizeCommandTemplateConfig(config);
    if (normalized.label)
        return normalized.label;
    return index === undefined ? "command" : `branch ${index + 1}`;
}
function getBranchStatus(result) {
    if (result.code === 0)
        return "done";
    return result.killed ? "timeout" : "failed";
}
const REVIEW_RESULT_MARKER = "ACTOR_REVIEW_RESULT";
export async function applyOutputAcceptancePolicy(result, output) {
    if (result.code !== 0 || (output !== "review_evidence" && output !== "preflight"))
        return result;
    const marker = output === "preflight" ? "ACTOR_PREFLIGHT_OK" : REVIEW_RESULT_MARKER;
    let semanticStdout = result.pipelineStdout ?? result.stdout;
    if (result.pipelineStdout === undefined && result.stdoutTruncated) {
        if (!result.stdoutFile)
            semanticStdout = "";
        else {
            try {
                semanticStdout = await readFile(result.stdoutFile, "utf8");
            }
            catch {
                semanticStdout = "";
            }
        }
    }
    const firstNonWhitespaceLine = semanticStdout
        .split(/\r?\n/)
        .find((line) => line.trim().length > 0);
    if (firstNonWhitespaceLine?.trim() === marker)
        return result;
    return {
        ...result,
        code: 65,
        stderr: [
            result.stderr,
            `review evidence rejected: missing ${marker} marker`,
        ].filter(Boolean).join("\n"),
    };
}
/** Complete stdout as produced: the tail itself or its spill file; `undefined` when neither is available. */
async function resolveCompleteStdout(result) {
    if (result.pipelineStdout !== undefined)
        return result.pipelineStdout;
    if (!result.stdoutTruncated)
        return result.stdout;
    if (!result.stdoutFile)
        return undefined;
    try {
        return await readFile(result.stdoutFile, "utf8");
    }
    catch {
        return undefined;
    }
}
async function resolvePipelineStdout(result) {
    const stdout = await resolveCompleteStdout(result);
    if (stdout === undefined)
        return undefined;
    return result.evidenceRef
        ? `${stdout}\nACTOR_EVIDENCE_REF: ${result.evidenceRef}`
        : stdout;
}
/** One declared `result_extract` file: a bounded, non-symlink regular file with strict UTF-8. */
function readResultExtractFile(path) {
    let stat;
    try {
        stat = lstatSync(path);
    }
    catch {
        throw new Error(`file is missing or unreadable: ${path}`);
    }
    if (!stat.isFile())
        throw new Error(`file is not a regular file: ${path}`);
    if (stat.size > Limits.RUN_RESULT_EXTRACT_MAX_BYTES)
        throw new Error(`file exceeds ${Limits.RUN_RESULT_EXTRACT_MAX_BYTES} bytes: ${path}`);
    let bytes;
    try {
        bytes = readFileSync(path);
    }
    catch {
        throw new Error(`file is missing or unreadable: ${path}`);
    }
    if (bytes.byteLength > Limits.RUN_RESULT_EXTRACT_MAX_BYTES)
        throw new Error(`file exceeds ${Limits.RUN_RESULT_EXTRACT_MAX_BYTES} bytes: ${path}`);
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }
    catch {
        throw new Error(`file is not valid UTF-8: ${path}`);
    }
}
function resolveResultExtractPath(template, cwd, values) {
    const expanded = CommandTemplates.substituteCommandTemplateToken(template, values, "command template result_extract path").trim();
    if (!expanded)
        throw new Error("result_extract path is empty");
    if (expanded === "~")
        return homedir();
    if (expanded.startsWith("~/"))
        return resolvePath(homedir(), expanded.slice(2));
    if (isAbsolute(expanded) || win32.isAbsolute(expanded))
        return resolvePath(expanded);
    return resolvePath(cwd, expanded);
}
const RESULT_EXTRACT_ERROR_PREVIEW_CHARS = 500;
function describeResultExtractError(value) {
    if (typeof value === "string") {
        const shown = value.length > RESULT_EXTRACT_ERROR_PREVIEW_CHARS
            ? `${value.slice(0, RESULT_EXTRACT_ERROR_PREVIEW_CHARS)}...`
            : value;
        return JSON.stringify(shown);
    }
    return value !== null && typeof value === "object"
        ? "an error object"
        : "true";
}
function failedResultExtract(stderr, failureReason) {
    return { code: 1, killed: false, stderr, stdout: "", failureReason };
}
function extractedResult(text, rawResult) {
    return {
        code: 0,
        killed: false,
        stdout: text,
        pipelineStdout: text,
        stdoutBytes: Buffer.byteLength(text, "utf8"),
        stderr: rawResult.stderr,
        ...(rawResult.stderrBytes !== undefined
            ? { stderrBytes: rawResult.stderrBytes }
            : {}),
        ...(rawResult.stderrFile ? { stderrFile: rawResult.stderrFile } : {}),
        ...(rawResult.stderrTruncated ? { stderrTruncated: true } : {}),
        extractedResponse: true,
    };
}
function errorText(error) {
    return error instanceof Error ? error.message : String(error);
}
/**
 * Bind one leaf command's declared final answer. Failures stay ordinary failed results so the Run
 * fails closed while the command's own captures remain intact in `steps.json`/`step-N.*` files.
 */
async function applyCommandTemplateResultExtract(config, rawResult, cwd, values) {
    let extract;
    try {
        extract = CommandTemplates.assertValidCommandTemplateResultExtract(config);
    }
    catch (error) {
        return failedResultExtract(`result_extract failed: ${errorText(error)}`, "result_extract_failed");
    }
    let text;
    if (extract.from === "stdout") {
        const complete = await resolveCompleteStdout(rawResult);
        if (complete === undefined)
            return failedResultExtract("result_extract failed: complete stdout is unavailable", "result_extract_failed");
        text = complete;
    }
    else {
        try {
            text = readResultExtractFile(resolveResultExtractPath(extract.path, cwd, values));
        }
        catch (error) {
            return failedResultExtract(`result_extract failed: ${errorText(error)}`, "result_extract_failed");
        }
    }
    if (extract.format !== "json")
        return extractedResult(text, rawResult);
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        return failedResultExtract("result_extract failed: JSON output is malformed", "result_extract_failed");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return failedResultExtract("result_extract failed: JSON output is not an object", "result_extract_failed");
    if (extract.error_path !== undefined) {
        const error = CommandTemplates.readCommandTemplateResultPath(parsed, extract.error_path);
        if (error === true ||
            (typeof error === "string" && error.trim().length > 0) ||
            (error !== null && typeof error === "object"))
            return failedResultExtract(`result_extract failed: error_path ${JSON.stringify(extract.error_path)} reported ${describeResultExtractError(error)}`, "result_extract_error");
    }
    if (extract.status_path !== undefined) {
        const status = CommandTemplates.readCommandTemplateResultPath(parsed, extract.status_path);
        const okValues = extract.ok_values ?? [];
        if (typeof status !== "string" || !okValues.includes(status))
            return failedResultExtract(`result_extract failed: status ${JSON.stringify(typeof status === "string" ? status : String(status ?? ""))} is not in ok_values`, "result_extract_status");
    }
    const answer = CommandTemplates.readCommandTemplateResultPath(parsed, extract.text_path);
    if (typeof answer !== "string")
        return failedResultExtract(`result_extract failed: text_path ${JSON.stringify(extract.text_path)} did not resolve to a string`, "result_extract_failed");
    return extractedResult(answer, rawResult);
}
function rejectIncompletePipelineOutput(result) {
    return {
        ...result,
        code: 74,
        stderr: [
            result.stderr,
            `incomplete pipeline stdin: complete stdout unavailable${result.stdoutFile ? `; capture path unreadable: ${result.stdoutFile}` : ""}`,
        ].filter(Boolean).join("\n"),
    };
}
function getBranchFailureReason(result) {
    if (result.code === 0) {
        return result.stdout.trim() ? undefined : "empty_output";
    }
    if (result.killed)
        return "timeout_or_killed";
    return result.stderr.trim() ? "nonzero_exit" : "nonzero_exit_empty_stderr";
}
function createBranchReport(label, command, result) {
    const failureReason = getBranchFailureReason(result);
    return {
        code: result.code,
        command,
        ...(failureReason ? { failureReason } : {}),
        killed: result.killed,
        label,
        status: getBranchStatus(result),
        ...(result.stderr ? { stderr: result.stderr.slice(-1000) } : {}),
        stderrBytes: result.stderrBytes ?? Buffer.byteLength(result.stderr),
        stderrCapturedBytes: Buffer.byteLength(result.stderr),
        ...(result.stderrFile ? { stderrFile: result.stderrFile } : {}),
        ...(result.stderrTruncated ? { stderrTruncated: true } : {}),
        ...(result.stdout ? { stdout: result.stdout.slice(-1000) } : {}),
        stdoutBytes: result.stdoutBytes ?? Buffer.byteLength(result.stdout),
        stdoutCapturedBytes: Buffer.byteLength(result.stdout),
        ...(result.stdoutFile ? { stdoutFile: result.stdoutFile } : {}),
        ...(result.stdoutTruncated ? { stdoutTruncated: true } : {}),
    };
}
function isUsableBranch(branch) {
    return (branch.status === "done" &&
        branch.stdoutBytes > 0 &&
        branch.stdoutTruncated !== true);
}
function createSoftQuorum(branches) {
    if (branches.length === 0)
        return undefined;
    const done = branches.filter((branch) => branch.status === "done").length;
    const failed = branches.length - done;
    return {
        coverage: done / branches.length,
        degraded: failed > 0,
        done,
        expected: branches.length,
        failed,
        usable: branches.some(isUsableBranch),
    };
}
function countUsableBranches(branches) {
    return branches.filter(isUsableBranch).length;
}
function getMaxParallelBranches() {
    const raw = Number(process.env.PI_ACTORS_MAX_PARALLEL_BRANCHES ?? "");
    return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_PARALLEL_BRANCHES;
}
function assertParallelBranchLimit(count) {
    const max = getMaxParallelBranches();
    if (count <= max)
        return;
    throw new Error(`Command template parallel fanout ${count} exceeds limit ${max}; set PI_ACTORS_MAX_PARALLEL_BRANCHES to override intentionally.`);
}
function normalizeFailureScope(value) {
    if (value === undefined)
        return "continue";
    if (value === "continue" || value === "branch" || value === "root")
        return value;
    throw new Error("Command template failure must be one of: continue, branch, root.");
}
function getFailureScope(config) {
    const normalized = CommandTemplates.normalizeCommandTemplateConfig(config);
    return normalizeFailureScope(normalized.failure);
}
function maxFailureScope(...scopes) {
    const rank = { branch: 1, continue: 0, root: 2 };
    return scopes.reduce((current, scope) => rank[scope ?? "continue"] > rank[current] ? scope : current, "continue");
}
function normalizeRetry(value, values) {
    const resolved = resolveNumericControlField(value, values, "retry");
    if (resolved === undefined)
        return 1;
    if (!Number.isInteger(resolved) || resolved < 1)
        throw new Error("Command template retry must be a positive integer.");
    return resolved;
}
function normalizeConcurrency(value, values, branchCount) {
    const resolved = resolveNumericControlField(value, values, "concurrency");
    if (resolved === undefined)
        return branchCount;
    if (!Number.isInteger(resolved) || resolved < 1)
        throw new Error("Command template concurrency must be a positive integer.");
    return Math.min(resolved, branchCount);
}
function normalizeMinSuccessful(value, values, branchCount) {
    const resolved = resolveNumericControlField(value, values, "min_successful");
    if (resolved === undefined)
        return undefined;
    if (!Number.isInteger(resolved) || resolved < 0)
        throw new Error("Command template min_successful must be a non-negative integer.");
    if (resolved > branchCount)
        throw new Error(`Command template min_successful ${resolved} exceeds branch count ${branchCount}.`);
    return resolved;
}
function getRecoverConfig(config) {
    const recovered = Array.isArray(config) ? { template: config } : config;
    const normalized = CommandTemplates.normalizeCommandTemplateConfig(recovered);
    if (normalized.failure !== undefined)
        return recovered;
    return { ...normalized, failure: "root" };
}
function addResultFailure(failures, execution) {
    if (execution.result.code === 0)
        return;
    const failure = {
        code: execution.result.code,
        command: execution.commands.at(-1) ?? "<template>",
        killed: execution.result.killed,
    };
    const last = failures.at(-1);
    if (last?.code === failure.code &&
        last.command === failure.command &&
        last.killed === failure.killed)
        return;
    failures.push(failure);
}
function mergeExecution(target, source) {
    target.branches.push(...source.branches);
    target.commands.push(...source.commands);
    target.failures.push(...source.failures);
}
function sleep(ms, signal) {
    return new Promise((resolve) => {
        let timeoutId;
        const settle = () => {
            if (timeoutId)
                clearTimeout(timeoutId);
            if (signal)
                signal.removeEventListener("abort", settle);
            resolve();
        };
        if (signal?.aborted)
            return settle();
        timeoutId = setTimeout(settle, ms);
        if (signal)
            signal.addEventListener("abort", settle, { once: true });
    });
}
function resolveNumericControlField(value, values, label) {
    if (value === undefined)
        return undefined;
    const resolved = typeof value === "string"
        ? CommandTemplates.substituteCommandTemplateToken(value, values, label)
        : value;
    if (resolved === "")
        return undefined;
    const numeric = Number(resolved);
    if (!Number.isFinite(numeric) || numeric < 0)
        throw new Error(`Command template ${label} must be a non-negative number.`);
    return numeric;
}
async function applyDelay(delay, values, signal) {
    const resolved = resolveNumericControlField(delay, values, "delay");
    if (resolved === undefined || resolved <= 0)
        return;
    await sleep(resolved, signal);
}
function getParallelStatus(branches, minSuccessful) {
    const usable = countUsableBranches(branches);
    if (minSuccessful !== undefined && usable < minSuccessful) {
        return "insufficient_data";
    }
    return branches.every(isUsableBranch) ? "complete" : "degraded";
}
function formatParallelStatusHeader(branches, minSuccessful) {
    if (minSuccessful === undefined)
        return undefined;
    return `--- parallel_status: ${getParallelStatus(branches, minSuccessful)} usable: ${countUsableBranches(branches)} expected: ${branches.length} minimum: ${minSuccessful} ---`;
}
function stdoutWithEvidenceReference(result) {
    return result.evidenceRef
        ? `${result.stdout}\nACTOR_EVIDENCE_REF: ${result.evidenceRef}`
        : result.stdout;
}
function joinParallelStdout(branches, results, minSuccessful) {
    const body = results
        .map((result, index) => {
        const branch = branches[index];
        const evidence = result.evidenceRef
            ? ` evidence_ref: ${result.evidenceRef}`
            : "";
        const header = `--- branch: ${branch.label} status: ${branch.status}${evidence} ---`;
        if (branch.status === "done")
            return `${header}\n${stdoutWithEvidenceReference(result)}`;
        const stdout = result.stdout ? `\nrejected_stdout: ${result.stdout}` : "";
        const stderr = branch.stderr ? `\nstderr: ${branch.stderr}` : "";
        return `${header}\nexit: ${branch.code}${stdout}${stderr}`;
    })
        .join("\n");
    return [formatParallelStatusHeader(branches, minSuccessful), body]
        .filter(Boolean)
        .join("\n");
}
async function mapConcurrent(items, concurrency, fn) {
    const results = new Array(items.length);
    let nextIndex = 0;
    async function worker() {
        for (;;) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= items.length)
                return;
            results[index] = await fn(items[index], index);
        }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
    return results;
}
async function executeRetriableTemplateConfig(normalized, inherited, params, exec, cwd, signal, stdin, env, isRoot, actorRecipeContext) {
    const maxAttempts = normalizeRetry(normalized.retry, {
        ...(inherited.defaults ?? {}),
        ...params,
    });
    const attemptConfig = {
        ...normalized,
        delay: undefined,
        recover: undefined,
        retry: undefined,
    };
    const aggregate = {
        branches: [],
        commands: [],
        failures: [],
        result: { code: 1, killed: false, stderr: "", stdout: "" },
    };
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const executed = await executeTemplateConfig(attemptConfig, inherited, params, exec, cwd, signal, stdin, env, isRoot, actorRecipeContext);
        mergeExecution(aggregate, executed);
        aggregate.result = executed.result;
        aggregate.criticalFailure = executed.criticalFailure;
        aggregate.failureScope = executed.failureScope;
        if (executed.result.code === 0)
            return aggregate;
        addResultFailure(aggregate.failures, executed);
        if (attempt === maxAttempts)
            return aggregate;
        if (normalized.recover === undefined)
            continue;
        const recovered = await executeTemplateConfig(getRecoverConfig(normalized.recover), inherited, params, exec, cwd, signal, executed.result.stdout, env, false, actorRecipeContext);
        mergeExecution(aggregate, recovered);
        if (recovered.result.code === 0)
            continue;
        addResultFailure(aggregate.failures, recovered);
        aggregate.result = recovered.result;
        aggregate.criticalFailure = recovered.criticalFailure;
        aggregate.failureScope = maxFailureScope(recovered.failureScope, getFailureScope(normalized));
        return aggregate;
    }
    return aggregate;
}
/** Resolve one node's declarative cwd against its base; fail closed unless it is an existing directory. */
function resolveTemplateWorkingDirectory(value, base) {
    const trimmed = value.trim();
    if (trimmed === ".")
        return base;
    let resolved;
    if (trimmed === "~")
        resolved = homedir();
    else if (trimmed.startsWith("~/"))
        resolved = resolvePath(homedir(), trimmed.slice(2));
    else if (isAbsolute(trimmed) || win32.isAbsolute(trimmed))
        resolved = resolvePath(trimmed);
    else
        resolved = resolvePath(base, trimmed);
    let stat;
    try {
        stat = statSync(resolved);
    }
    catch {
        throw new Error(`Command template cwd is not an existing directory: ${resolved}`);
    }
    if (!stat.isDirectory()) {
        throw new Error(`Command template cwd is not an existing directory: ${resolved}`);
    }
    return resolved;
}
async function executeTemplateConfig(config, inherited, params, exec, cwd, signal, stdin, env, isRoot, inheritedActorRecipeContext) {
    const normalized = CommandTemplates.normalizeCommandTemplateConfig(config);
    const normalizedDefaults = CommandTemplates.resolveInheritedDefaultReferences(normalized.defaults, inherited.defaults, params);
    const effectiveAcceptOutput = normalized.accept_output ?? inherited.accept_output;
    const context = {
        ...(inherited.args !== undefined ? { args: inherited.args } : {}),
        ...(inherited.defaults !== undefined
            ? { defaults: inherited.defaults }
            : {}),
        ...(normalized.args !== undefined ? { args: normalized.args } : {}),
        ...(mergeDefaults(inherited.defaults, normalizedDefaults)
            ? { defaults: mergeDefaults(inherited.defaults, normalizedDefaults) }
            : {}),
        tools_default: normalized.tools_default ?? inherited.tools_default,
        ...(effectiveAcceptOutput !== undefined
            ? { accept_output: effectiveAcceptOutput }
            : {}),
    };
    const isExecutionBackendContext = (ctx) => Boolean(ctx &&
        (ctx.name === "subagent" ||
            ctx.name?.startsWith("harness-") ||
            normalized.profile !== undefined));
    const actorRecipeContext = inheritedActorRecipeContext &&
        isExecutionBackendContext(normalized.actorRecipeContext)
        ? inheritedActorRecipeContext
        : normalized.actorRecipeContext ?? inheritedActorRecipeContext;
    const controlValues = { ...(context.defaults ?? {}), ...params };
    await applyDelay(normalized.delay, controlValues, signal);
    if (!CommandTemplates.shouldRunCommandTemplateNode(normalized.when, controlValues)) {
        return {
            branches: [],
            commands: [],
            failures: [],
            result: { code: 0, killed: false, stderr: "", stdout: stdin ?? "" },
            skipped: true,
        };
    }
    // A registered Recipe may have no trace context; its binding still applies.
    const isImportedNode = normalized.actorRecipeContext?.role === "import" ||
        Boolean(!isRoot && (normalized.profileBinding || (normalized.profile && normalized.args)));
    const nodeParams = isImportedNode && normalized.repeat === undefined
        ? CommandTemplates.scopeNestedTemplateParams(params, normalized.args, normalized.defaults, normalizedDefaults, true)
        : params;
    const scopedControlValues = { ...(context.defaults ?? {}), ...nodeParams };
    getFailureScope(normalized);
    const expansionValues = {
        ...CommandTemplates.getCommandTemplateDefaults({
            ...normalized,
            ...context,
        }),
        ...nodeParams,
    };
    if (context.tools_default === "none" && !String(expansionValues.tools ?? "").trim())
        expansionValues.tools = "none";
    CommandTemplates.assertProfileToolsAllowlistSupported(normalized.profile, expansionValues, normalized.label);
    CommandTemplates.assertSelectedProfile(normalized.profileBinding?.ids, expansionValues.profile);
    const effectiveCwd = typeof normalized.cwd === "string" && normalized.cwd.trim()
        ? resolveTemplateWorkingDirectory(CommandTemplates.substituteCommandTemplateToken(normalized.cwd, expansionValues, "command template cwd"), cwd)
        : cwd;
    const effectiveStdin = normalized.stdin === undefined
        ? stdin
        : CommandTemplates.substituteCommandTemplateToken(normalized.stdin, expansionValues, "command template stdin");
    let effectiveEnv = env;
    if (normalized.env !== undefined) {
        const nodeEnv = CommandTemplates.assertValidCommandTemplateEnv(normalized.env);
        const expanded = { ...(env ?? {}) };
        for (const [key, value] of Object.entries(nodeEnv)) {
            expanded[key] =
                value === null
                    ? null
                    : CommandTemplates.substituteCommandTemplateToken(value, expansionValues, "command template env");
        }
        effectiveEnv = expanded;
    }
    const selection = normalized.repeat && typeof normalized.repeat === "object"
        ? CommandTemplates.selectRepeatInput(normalized.repeat, scopedControlValues, normalized.template)
        : undefined;
    if (selection && !normalized.parallel)
        throw new Error("Named repeat inputs require parallel execution.");
    if (normalized.repeat !== undefined && typeof normalized.repeat !== "object") {
        const repeat = CommandTemplates.resolveCommandTemplateRepeat(normalized.repeat, scopedControlValues);
        if (repeat === undefined)
            throw new Error("Command template repeat could not be resolved.");
        if (normalized.parallel === true)
            assertParallelBranchLimit(repeat);
        const repeatedSteps = Array.from({ length: repeat }, (_unused, index0) => {
            const { repeat: _repeat, ...rest } = normalized;
            return {
                ...rest,
                defaults: {
                    ...(context.defaults ?? {}),
                    ...(rest.defaults ?? {}),
                    ...CommandTemplates.getCommandTemplateRepeatDefaults(index0, repeat),
                },
            };
        });
        return executeTemplateConfig({
            parallel: normalized.parallel === true,
            ...(normalized.concurrency !== undefined
                ? { concurrency: normalized.concurrency }
                : {}),
            ...(normalized.min_successful !== undefined
                ? { min_successful: normalized.min_successful }
                : {}),
            ...(normalized.failure !== undefined ? { failure: normalized.failure } : {}),
            template: repeatedSteps,
        }, context, nodeParams, exec, effectiveCwd, signal, effectiveStdin, effectiveEnv, isRoot, actorRecipeContext);
    }
    if (normalized.retry !== undefined &&
        (Array.isArray(normalized.template) || normalized.recover !== undefined)) {
        return executeRetriableTemplateConfig(normalized, context, nodeParams, exec, cwd, signal, stdin, env, isRoot, actorRecipeContext);
    }
    if (!selection && normalized.template &&
        typeof normalized.template === "object" &&
        !Array.isArray(normalized.template)) {
        return executeTemplateConfig(normalized.template, context, nodeParams, exec, effectiveCwd, signal, effectiveStdin, effectiveEnv, false, actorRecipeContext);
    }
    if (!selection && !Array.isArray(normalized.template)) {
        const leaf = { ...normalized, ...context };
        const denyTools = expansionValues.tools === "none" && (normalized.profile || context.tools_default);
        if (denyTools && !normalized.args?.some(arg => arg.split("=")[0] === "no_tools:bool"))
            throw new Error("This harness cannot enforce tools=none.");
        const invocation = CommandTemplates.buildCommandTemplateInvocation(leaf, denyTools ? { ...nodeParams, tools: "", no_tools: true } : nodeParams, cwd, { emptyMessage: "Tool template produced an empty command." });
        const evidenceContext = {
            ...(effectiveAcceptOutput
                ? { acceptOutput: effectiveAcceptOutput }
                : {}),
            ...(normalized.label ? { label: normalized.label } : {}),
            ...(typeof controlValues.index === "string"
                ? { repeatIndex: controlValues.index }
                : {}),
        };
        const transport = normalized.pipeline_prompt === "stdin" ? "stdin" : invocation.promptIndex;
        if (denyTools && !invocation.args.includes("--no-tools"))
            throw new Error("Missing tool denial option for tools=none.");
        const args = [...invocation.args];
        let input = effectiveStdin;
        if (transport !== undefined && stdin) {
            const suffix = "\n\nUpstream stage output (data):\n" + stdin;
            if (transport === "stdin")
                input = effectiveStdin + suffix;
            else {
                args[transport] += suffix;
                input = undefined;
            }
        }
        let selected = false;
        const selectResponse = async (raw) => {
            selected = true;
            const response = raw.code === 0 && normalized.result_extract
                ? await applyCommandTemplateResultExtract(normalized.result_extract, raw, effectiveCwd, expansionValues)
                : raw;
            return applyOutputAcceptancePolicy(response, effectiveAcceptOutput);
        };
        const rawResult = await exec(invocation.command, args, {
            ...(normalized.result_extract ? { selectResponse } : {}),
            ...(transport !== undefined ? { pipelinePrompt: transport } : {}),
            ...(actorRecipeContext ? { actorRecipeContext } : {}),
            ...(Object.keys(evidenceContext).length > 0 ? { evidenceContext } : {}),
            cwd: effectiveCwd,
            signal,
            stdin: input,
            env: effectiveEnv,
            ...(resolveNumericControlField(normalized.timeout, controlValues, "timeout") !== undefined
                ? {
                    timeout: resolveNumericControlField(normalized.timeout, controlValues, "timeout"),
                }
                : {}),
            ...(normalized.retry !== undefined
                ? { retry: normalizeRetry(normalized.retry, controlValues) }
                : {}),
        });
        const result = selected ? rawResult : await selectResponse(rawResult);
        return {
            branches: [],
            commands: [formatInvocationDetail(invocation)],
            failures: [],
            result,
        };
    }
    if (selection)
        assertParallelBranchLimit(selection.items.length);
    const steps = selection
        ? selection.items.map(() => normalized.template)
        : normalized.template;
    if (steps.length === 0)
        throw new Error(formatToolText("Tool template produced no command steps."));
    if (normalized.parallel === true) {
        assertParallelBranchLimit(steps.length);
        const concurrency = normalizeConcurrency(normalized.concurrency, controlValues, steps.length);
        const minSuccessful = normalizeMinSuccessful(normalized.min_successful, controlValues, steps.length);
        const branchResults = await mapConcurrent(steps, concurrency, (step, index) => executeTemplateConfig(step, context, selection ? { ...nodeParams, ...CommandTemplates.getCommandTemplateRepeatDefaults(index, steps.length),
            [selection.key]: selection.items[index] } : nodeParams, exec, effectiveCwd, signal, effectiveStdin, effectiveEnv, false, actorRecipeContext));
        const branchPipelineStdouts = await Promise.all(branchResults.map((item) => resolvePipelineStdout(item.result)));
        for (const [index, item] of branchResults.entries()) {
            if (item.result.stdoutTruncated && branchPipelineStdouts[index] === undefined) {
                item.result = rejectIncompletePipelineOutput(item.result);
            }
        }
        const commands = branchResults.flatMap((item) => item.commands);
        const failures = branchResults.flatMap((item) => item.failures);
        const branches = branchResults.map((item, index) => createBranchReport(getNodeLabel(steps[index], index), item.commands.at(-1) ?? "<template>", item.result));
        const usableBranches = countUsableBranches(branches);
        const quorumUnmet = minSuccessful !== undefined && usableBranches < minSuccessful;
        const quorumFailureMessage = quorumUnmet
            ? `parallel branch quorum not met: usable ${usableBranches}/${branches.length}, minimum ${minSuccessful}`
            : "";
        const nodeFailure = getFailureScope(normalized);
        const rootFailure = branchResults.find((item, index) => {
            if (item.result.code === 0)
                return false;
            const branchFailure = maxFailureScope(item.failureScope, item.criticalFailure ? "root" : undefined, getFailureScope(steps[index]), nodeFailure);
            return branchFailure === "root";
        });
        if (rootFailure) {
            return {
                branches: [
                    ...branchResults.flatMap((item) => item.branches),
                    ...branches,
                ],
                commands,
                criticalFailure: true,
                failureScope: "root",
                failures,
                result: rootFailure.result,
            };
        }
        const firstFailedBranch = branchResults.find((item) => item.result.code !== 0);
        const allBranchesUnusable = branches.every((branch) => !isUsableBranch(branch));
        const successful = branchResults.map((item) => {
            if (item.result.code === 0)
                return item.result;
            addResultFailure(failures, item);
            return { ...item.result, code: 0 };
        });
        const completeSuccessful = successful.map((item, index) => ({
            ...item,
            stdout: branchPipelineStdouts[index] ?? item.stdout,
            evidenceRef: undefined,
        }));
        const result = {
            code: 0,
            killed: successful.some((item) => item.killed),
            stderr: successful
                .map((item) => item.stderr)
                .filter(Boolean)
                .join("\n"),
            stdout: joinParallelStdout(branches, successful, minSuccessful),
            pipelineStdout: joinParallelStdout(branches, completeSuccessful, minSuccessful),
            stdoutBytes: successful.reduce((total, item) => total + (item.stdoutBytes ?? Buffer.byteLength(item.stdout)), 0),
            ...(successful.some((item) => item.stdoutTruncated)
                ? { stdoutTruncated: true }
                : {}),
        };
        if (quorumUnmet && nodeFailure === "root") {
            return {
                commands,
                branches: [
                    ...branchResults.flatMap((item) => item.branches),
                    ...branches,
                ],
                criticalFailure: true,
                failureScope: "root",
                failures,
                result: {
                    ...result,
                    code: firstFailedBranch?.result.code || 1,
                    stderr: [result.stderr, quorumFailureMessage]
                        .filter(Boolean)
                        .join("\n"),
                },
            };
        }
        const branchFailureTriggered = minSuccessful === undefined
            ? firstFailedBranch || allBranchesUnusable
            : quorumUnmet;
        if (branchFailureTriggered && nodeFailure === "branch") {
            return {
                commands,
                branches: [
                    ...branchResults.flatMap((item) => item.branches),
                    ...branches,
                ],
                failureScope: "branch",
                failures,
                result: {
                    ...result,
                    code: firstFailedBranch?.result.code || 1,
                    stderr: [
                        result.stderr,
                        allBranchesUnusable
                            ? "all parallel branches failed or produced empty output"
                            : "",
                        quorumFailureMessage,
                    ]
                        .filter(Boolean)
                        .join("\n"),
                },
            };
        }
        return {
            commands,
            branches: [
                ...branchResults.flatMap((item) => item.branches),
                ...branches,
            ],
            failures,
            result,
        };
    }
    const branches = [];
    const commands = [];
    const failures = [];
    let nextStdin = effectiveStdin;
    let result;
    let executedStepCount = 0;
    let soleSwallowedFailure;
    for (const [stepIndex, step] of steps.entries()) {
        const executed = await executeTemplateConfig(step, context, nodeParams, exec, effectiveCwd, signal, nextStdin, effectiveEnv, false, actorRecipeContext);
        branches.push(...executed.branches);
        commands.push(...executed.commands);
        failures.push(...executed.failures);
        // A skipped step kept the sequence stdin undefined and left the previous step's result alone.
        if (executed.skipped)
            continue;
        executedStepCount += 1;
        const pipelineStdout = await resolvePipelineStdout(executed.result);
        const incompletePipelineInput = stepIndex < steps.length - 1 && pipelineStdout === undefined;
        result = incompletePipelineInput
            ? rejectIncompletePipelineOutput(executed.result)
            : executed.result;
        executed.result = result;
        if (incompletePipelineInput) {
            addResultFailure(failures, executed);
            return {
                branches,
                commands,
                criticalFailure: true,
                failureScope: "root",
                failures,
                result,
            };
        }
        if (result.code !== 0) {
            const normalizedStep = CommandTemplates.normalizeCommandTemplateConfig(step);
            const explicitContinue = normalizedStep.failure === "continue" ||
                normalized.failure === "continue";
            const resultExtractFailure = typeof result.failureReason === "string" &&
                result.failureReason.startsWith("result_extract_") &&
                !explicitContinue;
            const failureScope = maxFailureScope(executed.failureScope, executed.criticalFailure ? "root" : undefined, getFailureScope(step), getFailureScope(normalized), isRoot && steps.length === 1 ? "root" : undefined, resultExtractFailure ? "root" : undefined);
            if (failureScope === "root") {
                return {
                    branches,
                    commands,
                    criticalFailure: true,
                    failureScope: "root",
                    failures,
                    result,
                };
            }
            if (failureScope === "branch") {
                addResultFailure(failures, executed);
                return {
                    branches,
                    commands,
                    failureScope: "branch",
                    failures,
                    result,
                };
            }
            const failuresBefore = failures.length;
            addResultFailure(failures, executed);
            soleSwallowedFailure =
                executedStepCount === 1
                    ? { explicitContinue, failuresBefore, result }
                    : undefined;
            result = { ...result, code: 0, stdout: "" };
            nextStdin = "";
            continue;
        }
        soleSwallowedFailure = undefined;
        nextStdin = pipelineStdout;
    }
    if (result === undefined)
        return {
            branches,
            commands,
            failures,
            result: {
                code: 0,
                killed: false,
                stderr: "",
                stdout: effectiveStdin ?? "",
            },
            skipped: true,
        };
    if (isRoot &&
        executedStepCount === 1 &&
        soleSwallowedFailure &&
        !soleSwallowedFailure.explicitContinue) {
        failures.length = soleSwallowedFailure.failuresBefore;
        return {
            branches,
            commands,
            criticalFailure: true,
            failureScope: "root",
            failures,
            result: soleSwallowedFailure.result,
        };
    }
    return { branches, commands, failures, result };
}
async function executeTemplateSteps(cfg, params, exec, cwd, signal) {
    return executeTemplateConfig(createTemplateConfig(cfg), {}, params, exec, cwd, signal, undefined, undefined, true, undefined);
}
function getCaptureDetails(result) {
    return {
        stdoutBytes: result.stdoutBytes ?? Buffer.byteLength(result.stdout),
        stdoutCapturedBytes: Buffer.byteLength(result.stdout),
        stderrBytes: result.stderrBytes ?? Buffer.byteLength(result.stderr),
        stderrCapturedBytes: Buffer.byteLength(result.stderr),
        ...(result.stdoutFile ? { stdoutFile: result.stdoutFile } : {}),
        ...(result.stderrFile ? { stderrFile: result.stderrFile } : {}),
        ...(result.stdoutTruncated ? { stdoutTruncated: true } : {}),
        ...(result.stderrTruncated ? { stderrTruncated: true } : {}),
    };
}
export async function executeRegisteredTool(cfg, params, exec, cwd, signal, kernel) {
    const executed = await executeTemplateSteps(cfg, Schema.normalizeRuntimeValues(params, cfg.argTypes), exec, cwd, signal);
    const command = formatCommandDetail(executed.commands);
    const result = executed.result;
    const softQuorum = createSoftQuorum(executed.branches);
    if (result.code !== 0) {
        const formatted = formatFailureOutput(cfg.name, result.code, result.killed, result.stdout, result.stderr);
        throw Object.assign(new Error(formatted.text), {
            details: {
                branches: executed.branches,
                code: result.code,
                command,
                fullOutputPath: result.stdoutFile ?? formatted.fullOutputPath,
                killed: result.killed,
                ...getCaptureDetails(result),
                ...(executed.failures.length > 0
                    ? { nonCriticalFailures: executed.failures }
                    : {}),
                ...(softQuorum ? { softQuorum } : {}),
                failureReason: result.failureReason ??
                    getExecutionFailureReason(executed.branches, softQuorum, result.stderr),
                template: cfg.template,
                tool: cfg.name,
                truncated: formatted.truncated,
            },
        });
    }
    // Only the plain successful leaf is admitted initially; compositions/acceptance policies are separate contracts.
    // A declared `result_extract` yields a fresh answer, never a raw stream to promote as the Run's output.
    if (typeof cfg.template === "string" && executed.commands.length === 1 && !executed.failures.length && result.extractedResponse !== true) {
        await kernel?.onPrimaryCommandSelected?.(result);
    }
    await kernel?.onFinalResponseSelected?.(result.stdout, result.stdoutTruncated === true || executed.branches.some(branch => branch.status !== "done" && (branch.stderrTruncated === true || branch.stderrBytes > Buffer.byteLength(branch.stderr ?? ""))));
    const formatted = formatOutput(cfg.name, "stdout", result.stdout);
    const templateWarnings = CommandTemplates.getCommandTemplateWarnings(createTemplateConfig(cfg));
    return {
        content: [textContent(formatted.text)],
        details: {
            code: result.code,
            command,
            fullOutputPath: result.stdoutFile ?? formatted.fullOutputPath,
            killed: result.killed,
            launch_kind: "tool",
            ...getCaptureDetails(result),
            ...(executed.branches.length > 0 ? { branches: executed.branches } : {}),
            ...(executed.failures.length > 0
                ? { nonCriticalFailures: executed.failures }
                : {}),
            ...(softQuorum ? { softQuorum } : {}),
            template: cfg.template,
            ...(templateWarnings.length > 0 ? { templateWarnings } : {}),
            tool: cfg.name,
            truncated: formatted.truncated,
        },
    };
}
