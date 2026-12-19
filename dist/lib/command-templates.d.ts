/**
 * Command-template execution standard.
 * Zones: shell-free command parsing, placeholder expansion, local process execution, composition semantics
 * Owns portable command-template parsing, expansion, risk checks, retries, timeouts, and direct execution.
 */
import { type ChildProcess } from "node:child_process";
export type CommandTemplateFailureScope = "continue" | "branch" | "root";
export interface CommandTemplateActorRecipeContext {
    alias?: string;
    file?: string;
    name?: string;
    path?: string;
    role?: string;
}
/** Non-executing actor metadata: harness/model provenance for inspection and risk labeling, never execution authority. */
export interface CommandTemplateActorProfile {
    kind: "external_harness" | "builtin";
    harness: string;
    binary?: string;
    harness_version?: string;
    model?: string;
    reasoning?: string;
    capabilities?: string[];
    isolation?: string;
    auth_mode?: "native";
    check_command?: string;
    supports_tools_allowlist?: boolean;
}
/** Declarative extraction of one leaf command's final answer from its stream or a written file. */
export interface CommandTemplateResultExtract {
    from: "stdout" | "file";
    path?: string;
    format?: "text" | "json";
    text_path?: string;
    status_path?: string;
    ok_values?: string[];
    error_path?: string;
}
export interface CommandTemplateObjectConfig {
    actorRecipeContext?: CommandTemplateActorRecipeContext;
    label?: string;
    parallel?: boolean;
    concurrency?: number | string;
    min_successful?: number | string;
    when?: boolean | string;
    template?: CommandTemplateValue;
    args?: string[];
    defaults?: Record<string, unknown>;
    timeout?: number | string;
    delay?: number | string;
    accept_output?: "review_evidence" | "preflight";
    output?: string;
    retry?: number | string;
    failure?: CommandTemplateFailureScope;
    recover?: CommandTemplateValue;
    repeat?: number | string | Record<string, string>;
    pipeline_prompt?: "stdin" | "argv";
    tools_default?: "none";
    /** Resolved import enum, retained separately from the outer role args. */
    profileBinding?: {
        ids: string[];
        acceptsModel: boolean;
    };
    cwd?: string;
    stdin?: string;
    env?: Record<string, string | null>;
    result_extract?: CommandTemplateResultExtract;
    profile?: CommandTemplateActorProfile;
}
export type CommandTemplateValue = string | CommandTemplateConfig[] | CommandTemplateObjectConfig;
export type CommandTemplateConfig = string | CommandTemplateObjectConfig;
export interface CommandTemplateLeafConfig extends CommandTemplateObjectConfig {
    template: string;
}
export interface CommandTemplateInvocation {
    command: string;
    args: string[];
    promptIndex?: number;
}
export interface CommandTemplateExecOptions {
    /** Kernel-only synchronous admission around each native spawn, including retries. */
    admitSpawn?: (start: () => ChildProcess) => ChildProcess;
    /** Kernel observation of settled attempts only; no receipt exists for a denied spawn. */
    onAttemptComplete?: (receipt: CommandTemplateAttemptReceipt) => void;
    cwd?: string;
    timeout?: number;
    signal?: AbortSignal;
    stdin?: string;
    killGrace?: number;
    retry?: number;
    /** Lazy spill only, not a request to persist small streams. */
    createToolOutputDirectory?: () => string;
    captureDir?: string;
    /** Flat naming inside `captureDir`: `<name>.stdout.txt`, with `.retry-<n>` before the stream for later attempts. */
    captureName?: string;
    captureLimitBytes?: number;
    env?: Record<string, string | null>;
}
export interface CommandTemplateExecResult {
    stdout: string;
    stderr: string;
    code: number;
    killed: boolean;
    stdoutBytes?: number;
    stderrBytes?: number;
    stdoutFile?: string;
    stderrFile?: string;
    stdoutTruncated?: boolean;
    stderrTruncated?: boolean;
    stdoutCaptureIncomplete?: true;
    stderrCaptureIncomplete?: true;
    stdoutFileBytes?: number;
    stderrFileBytes?: number;
}
export interface CommandTemplateAttemptReceipt {
    readonly attempt: number;
    readonly result: Readonly<CommandTemplateExecResult>;
    readonly nativeExitCode?: number | null;
    readonly nativeSignal?: NodeJS.Signals | null;
}
export type CommandTemplateRiskLabel = "risk.shell" | "risk.eval" | "risk.broad_fs_write" | "risk.destructive_fs" | "risk.network" | "risk.external_side_effect" | "risk.long_running" | "risk.platform_specific" | "risk.secret_touching";
/** Kernel delivery-lineage variables a Recipe `env` overlay may never set or unset. */
export declare const PROTECTED_DELIVERY_ENV_KEYS: ReadonlySet<string>;
/**
 * Pure validator for declarative child-environment overlays: `string` sets a variable,
 * `null` unsets it. Rejects non-plain objects, invalid variable names, protected kernel
 * lineage keys, and values that are neither `string` nor `null`.
 */
export declare function assertValidCommandTemplateEnv(env: unknown): Record<string, string | null>;
/** Own-property dot-path lookup over recorded data; absent paths stay `undefined` and never throw. */
export declare function readCommandTemplateResultPath(source: unknown, dotPath: string): unknown;
/**
 * Pure validator for declarative result extraction: an explicit source, one text format,
 * and an explicit status contract so an exit-0 error envelope still fails the Run closed.
 */
export declare function assertValidCommandTemplateResultExtract(value: unknown): CommandTemplateResultExtract;
/**
 * Pure validator for non-executing actor profile metadata. Rejects unknown keys,
 * enforces the two profile kinds, non-empty scalar fields, real capability
 * sequences, and fails closed on any auth_mode other than "native".
 */
export declare function assertValidCommandTemplateProfile(value: unknown): CommandTemplateActorProfile;
/** Resolve `{placeholder}` tokens inside scalar profile fields against concrete non-empty values. */
export declare function resolveProfilePlaceholders(profile: CommandTemplateActorProfile, values: Record<string, unknown>): CommandTemplateActorProfile;
/** Fail closed when a non-empty `tools` allowlist targets a harness that cannot restrict tools. */
export declare function assertProfileToolsAllowlistSupported(profile: CommandTemplateActorProfile | undefined, values: Record<string, unknown>, label?: string): void;
export declare function normalizeCommandTemplateConfig(config: CommandTemplateConfig): CommandTemplateObjectConfig;
export declare function resolveInheritedDefaultReferences(ownDefaults: Record<string, unknown> | undefined, inheritedDefaults: Record<string, unknown> | undefined, runtimeValues?: Record<string, unknown>): Record<string, unknown> | undefined;
/**
 * Scope outer runtime `params` when entering a nested imported Recipe node:
 * 1. Keep only keys declared in the imported node's `args` (plus runtime/repeat keys),
 *    preventing outer caller args such as `model` from leaking past a profile-pinned subagent.
 * 2. When the node's own `defaults` bound a placeholder expression (such as `prompt: "Review {scope}..."`),
 *    let that resolved binding shadow any same-named outer param.
 */
export declare function scopeNestedTemplateParams(params: Record<string, unknown>, nodeArgs: string[] | undefined, rawNodeDefaults: Record<string, unknown> | undefined, resolvedNodeDefaults: Record<string, unknown> | undefined, pinStaticLiterals?: boolean): Record<string, unknown>;
export declare function assertSelectedProfile(options: string[] | undefined, id: unknown): void;
/** Choose a single nonempty source for a parallel repeat. Only declared
 * child arguments can be bound; never allow a repeat to write runtime keys. */
export declare function selectRepeatInput(repeat: Record<string, string>, values: Record<string, unknown>, child: CommandTemplateValue | undefined): {
    key: string;
    items: string[];
};
export declare function resolveCommandTemplateRepeat(value: number | string | undefined, values?: Record<string, unknown>): number | undefined;
export declare function isCommandTemplateRepeatPlaceholder(name: string): boolean;
export declare function getCommandTemplateRepeatDefaults(index: number, repeat: number): Record<string, string>;
export declare function expandCommandTemplateConfigs(config: CommandTemplateConfig, inherited?: Pick<CommandTemplateObjectConfig, "args" | "defaults">): CommandTemplateLeafConfig[];
export declare function getCommandTemplateWarnings(config: CommandTemplateConfig): string[];
export declare function getCommandTemplateRiskLabels(config: CommandTemplateConfig): CommandTemplateRiskLabel[];
export declare function getCommandTemplateDefaults(config: CommandTemplateConfig | undefined): Record<string, string>;
export declare function splitCommandTemplate(input: string): string[];
export declare function expandCommandTemplateExecutable(command: string, cwd: string): string;
export type CommandTemplateExecutableResolver = (name: string) => string | undefined;
export declare function resolveCommandTemplateScriptInvocation(invocation: CommandTemplateInvocation, resolveExecutable?: CommandTemplateExecutableResolver): CommandTemplateInvocation;
export declare function shouldRunCommandTemplateNode(value: boolean | string | undefined, values: Record<string, unknown>): boolean;
/** Shared binding only. The caller owns when (and whether) to wait. */
export declare function resolveNumericControlField(value: number | string | undefined, values: Record<string, unknown>, label: string): number | undefined;
export declare function substituteCommandTemplateToken(token: string, values: Record<string, unknown>, missingLabel?: string, depth?: number): string;
export declare function execCommandTemplate(command: string, args: string[], options?: CommandTemplateExecOptions): Promise<CommandTemplateExecResult>;
export declare function buildCommandTemplateInvocation(config: CommandTemplateConfig, values: Record<string, unknown>, cwd: string, options?: {
    emptyMessage?: string;
    missingLabel?: string;
}): CommandTemplateInvocation;
