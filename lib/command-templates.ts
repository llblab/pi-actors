/**
 * Command-template execution standard.
 * Zones: shell-free command parsing, placeholder expansion, local process execution, composition semantics
 * Owns portable command-template parsing, expansion, risk checks, retries, timeouts, and direct execution.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { accessSync, appendFileSync, closeSync, openSync, constants, lstatSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, resolve as resolvePath } from "node:path";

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
  profileBinding?: { ids: string[]; acceptsModel: boolean };
  cwd?: string;
  stdin?: string;
  env?: Record<string, string | null>;
  result_extract?: CommandTemplateResultExtract;
  profile?: CommandTemplateActorProfile;
}

export type CommandTemplateValue =
  | string
  | CommandTemplateConfig[]
  | CommandTemplateObjectConfig;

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

export type CommandTemplateRiskLabel =
  | "risk.shell"
  | "risk.eval"
  | "risk.broad_fs_write"
  | "risk.destructive_fs"
  | "risk.network"
  | "risk.external_side_effect"
  | "risk.long_running"
  | "risk.platform_specific"
  | "risk.secret_touching";

const DEFAULT_COMMAND_CAPTURE_LIMIT_BYTES = 1024 * 1024;

/** Kernel delivery-lineage variables a Recipe `env` overlay may never set or unset. */
export const PROTECTED_DELIVERY_ENV_KEYS: ReadonlySet<string> = new Set([
  "PI_ACTORS_DELIVERY_OWNER_ID",
  "PI_ACTORS_DELIVERY_PARENT_RUN",
  "PI_ACTORS_DELIVERY_PARENT_INSTANCE",
  "PI_ACTORS_DELIVERY_PARENT_STATE_DIR",
]);

function isProtectedDeliveryEnvKey(key: string): boolean {
  if (PROTECTED_DELIVERY_ENV_KEYS.has(key)) return true;
  // Windows child environments are case-insensitive; a case variant would still override lineage.
  if (process.platform !== "win32") return false;
  const lower = key.toLowerCase();
  for (const name of PROTECTED_DELIVERY_ENV_KEYS)
    if (name.toLowerCase() === lower) return true;
  return false;
}

/**
 * Pure validator for declarative child-environment overlays: `string` sets a variable,
 * `null` unsets it. Rejects non-plain objects, invalid variable names, protected kernel
 * lineage keys, and values that are neither `string` nor `null`.
 */
export function assertValidCommandTemplateEnv(
  env: unknown,
): Record<string, string | null> {
  if (!env || typeof env !== "object" || Array.isArray(env)) {
    throw new Error(
      "Command template env must be a plain object of string values or null unsets.",
    );
  }
  const result: Record<string, string | null> = {};
  for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
    if (
      !key ||
      key === "__proto__" ||
      key.includes("=") ||
      key.includes("\0")
    ) {
      throw new Error(
        `Invalid command template env variable name: ${JSON.stringify(key)}`,
      );
    }
    if (isProtectedDeliveryEnvKey(key)) {
      throw new Error(
        `Command template env cannot override kernel delivery lineage: ${key}`,
      );
    }
    if (value !== null && typeof value !== "string") {
      throw new Error(
        `Command template env value must be a string or null (unset): ${key}`,
      );
    }
    result[key] = value;
  }
  return result;
}

const COMMAND_TEMPLATE_RESULT_EXTRACT_KEYS: ReadonlySet<string> = new Set([
  "from",
  "path",
  "format",
  "text_path",
  "status_path",
  "ok_values",
  "error_path",
]);

/** Dot-path segments that would reach a prototype object rather than recorded data. */
const UNSAFE_RESULT_PATH_SEGMENTS: ReadonlySet<string> = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);

/** One dot-path grammar for both admission and lookup: no empty or prototype-mutating segments. */
function parseCommandTemplateResultPath(
  value: string,
): string[] | undefined {
  const segments = value.split(".");
  return segments.every(
    (segment) =>
      segment.length > 0 && !UNSAFE_RESULT_PATH_SEGMENTS.has(segment),
  )
    ? segments
    : undefined;
}

/** Own-property dot-path lookup over recorded data; absent paths stay `undefined` and never throw. */
export function readCommandTemplateResultPath(
  source: unknown,
  dotPath: string,
): unknown {
  let current = source;
  for (const segment of parseCommandTemplateResultPath(dotPath) ?? []) {
    if (
      !current ||
      typeof current !== "object" ||
      !Object.hasOwn(current, segment)
    )
      return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function assertResultExtractDotPath(field: string, value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(
      `Command template result_extract.${field} must be a non-empty dot path.`,
    );
  if (!parseCommandTemplateResultPath(value))
    throw new Error(
      `Command template result_extract.${field} must use non-empty data path segments.`,
    );
  return value;
}

/**
 * Pure validator for declarative result extraction: an explicit source, one text format,
 * and an explicit status contract so an exit-0 error envelope still fails the Run closed.
 */
export function assertValidCommandTemplateResultExtract(
  value: unknown,
): CommandTemplateResultExtract {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(
      "Command template result_extract must be a plain object.",
    );
  const node = value as Record<string, unknown>;
  for (const key of Object.keys(node)) {
    if (!COMMAND_TEMPLATE_RESULT_EXTRACT_KEYS.has(key))
      throw new Error(
        `Unknown command template result_extract key: ${JSON.stringify(key)}`,
      );
  }
  if (node.from !== "stdout" && node.from !== "file")
    throw new Error(
      'Command template result_extract.from must be "stdout" or "file".',
    );
  const from = node.from;
  if (from === "file") {
    if (typeof node.path !== "string" || !node.path.trim())
      throw new Error(
        'Command template result_extract.path is required for from: "file".',
      );
  } else if (node.path !== undefined) {
    throw new Error(
      'Command template result_extract.path is only valid for from: "file".',
    );
  }
  const format = node.format ?? "text";
  if (format !== "text" && format !== "json")
    throw new Error(
      'Command template result_extract.format must be "text" or "json".',
    );
  if (format !== "json") {
    for (const field of ["text_path", "status_path", "ok_values", "error_path"])
      if (node[field] !== undefined)
        throw new Error(
          `Command template result_extract.${field} requires format: "json".`,
        );
    return { from, ...(from === "file" ? { path: node.path as string } : {}), format };
  }
  const textPath = assertResultExtractDotPath("text_path", node.text_path);
  if (node.status_path !== undefined)
    assertResultExtractDotPath("status_path", node.status_path);
  if (node.ok_values !== undefined) {
    if (node.status_path === undefined)
      throw new Error(
        "Command template result_extract.ok_values requires status_path.",
      );
    if (
      !Array.isArray(node.ok_values) ||
      node.ok_values.length === 0 ||
      !node.ok_values.every((item) => typeof item === "string")
    )
      throw new Error(
        "Command template result_extract.ok_values must be a non-empty array of strings.",
      );
  } else if (node.status_path !== undefined) {
    throw new Error(
      "Command template result_extract.status_path requires ok_values.",
    );
  }
  if (node.error_path !== undefined)
    assertResultExtractDotPath("error_path", node.error_path);
  return {
    from,
    ...(from === "file" ? { path: node.path as string } : {}),
    format,
    text_path: textPath,
    ...(node.status_path !== undefined
      ? { status_path: node.status_path as string }
      : {}),
    ...(node.ok_values !== undefined
      ? { ok_values: [...(node.ok_values as string[])] }
      : {}),
    ...(node.error_path !== undefined
      ? { error_path: node.error_path as string }
      : {}),
  };
}

const COMMAND_TEMPLATE_PROFILE_KEYS: ReadonlySet<string> = new Set([
  "kind",
  "harness",
  "binary",
  "harness_version",
  "model",
  "reasoning",
  "capabilities",
  "isolation",
  "auth_mode",
  "check_command",
  "supports_tools_allowlist",
]);

/**
 * Pure validator for non-executing actor profile metadata. Rejects unknown keys,
 * enforces the two profile kinds, non-empty scalar fields, real capability
 * sequences, and fails closed on any auth_mode other than "native".
 */
export function assertValidCommandTemplateProfile(
  value: unknown,
): CommandTemplateActorProfile {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Command template profile must be a plain object.");
  const node = value as Record<string, unknown>;
  for (const key of Object.keys(node)) {
    if (!COMMAND_TEMPLATE_PROFILE_KEYS.has(key))
      throw new Error(
        `Unknown command template profile key: ${JSON.stringify(key)}`,
      );
  }
  if (node.kind !== "external_harness" && node.kind !== "builtin")
    throw new Error(
      'Command template profile.kind must be "external_harness" or "builtin".',
    );
  if (typeof node.harness !== "string" || !node.harness.trim())
    throw new Error(
      "Command template profile.harness must be a non-empty string.",
    );
  for (const key of [
    "binary",
    "harness_version",
    "model",
    "reasoning",
    "isolation",
    "check_command",
  ]) {
    if (
      node[key] !== undefined &&
      (typeof node[key] !== "string" || !(node[key] as string).trim())
    )
      throw new Error(
        `Command template profile.${key} must be a non-empty string when present.`,
      );
  }
  if (node.capabilities !== undefined) {
    if (
      !Array.isArray(node.capabilities) ||
      node.capabilities.length === 0 ||
      !node.capabilities.every(
        (item) => typeof item === "string" && item.trim(),
      )
    )
      throw new Error(
        "Command template profile.capabilities must be a non-empty array of non-empty strings.",
      );
  }
  if (node.auth_mode !== undefined && node.auth_mode !== "native")
    throw new Error('Command template profile.auth_mode must be "native".');
  if (
    node.supports_tools_allowlist !== undefined &&
    typeof node.supports_tools_allowlist !== "boolean"
  )
    throw new Error(
      "Command template profile.supports_tools_allowlist must be a boolean when present.",
    );
  return node as unknown as CommandTemplateActorProfile;
}

const PROFILE_SUBSTITUTABLE_SCALAR_KEYS = [
  "binary",
  "harness_version",
  "model",
  "reasoning",
  "isolation",
  "check_command",
] as const;

/** Resolve `{placeholder}` tokens inside scalar profile fields against concrete non-empty values. */
export function resolveProfilePlaceholders(
  profile: CommandTemplateActorProfile,
  values: Record<string, unknown>,
): CommandTemplateActorProfile {
  let changed = false;
  const resolved: Record<string, unknown> = { ...profile };
  for (const key of PROFILE_SUBSTITUTABLE_SCALAR_KEYS) {
    const raw = profile[key];
    if (typeof raw !== "string" || !raw.includes("{")) continue;
    const next = raw.replaceAll(/\{([A-Za-z_][A-Za-z0-9_-]*)\}/g, (token, name) => {
      if (!Object.hasOwn(values, name)) return token;
      const replacement = values[name];
      if (typeof replacement !== "string") return token;
      const trimmed = replacement.trim();
      if (!trimmed || /\{[^{}]+\}/.test(trimmed)) return token;
      return trimmed;
    });
    if (next !== raw) {
      resolved[key] = next;
      changed = true;
    }
  }
  return changed ? (resolved as unknown as CommandTemplateActorProfile) : profile;
}

/** Fail closed when a non-empty `tools` allowlist targets a harness that cannot restrict tools. */
export function assertProfileToolsAllowlistSupported(
  profile: CommandTemplateActorProfile | undefined,
  values: Record<string, unknown>,
  label?: string,
): void {
  if (profile?.supports_tools_allowlist !== false) return;
  const tools = values.tools;
  if (typeof tools !== "string" || !tools.trim()) return;
  const target = label?.trim() || profile.harness;
  throw new Error(
    `Profile "${target}" (harness "${profile.harness}") does not support a tools allowlist, but non-empty tools "${tools.trim()}" was requested. Omit tools or select a profile whose harness enforces tool restrictions.`,
  );
}

const COMMAND_TEMPLATE_RISK_LABEL_ORDER: CommandTemplateRiskLabel[] = [
  "risk.shell",
  "risk.eval",
  "risk.destructive_fs",
  "risk.broad_fs_write",
  "risk.external_side_effect",
  "risk.secret_touching",
  "risk.network",
  "risk.long_running",
  "risk.platform_specific",
];

function normalizeCommandTemplateArgs(value: string[] | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(String).map((item) => item.trim());
}

export function normalizeCommandTemplateConfig(
  config: CommandTemplateConfig,
): CommandTemplateObjectConfig {
  return typeof config === "string" ? { template: config } : config;
}

function normalizeRecoverConfig(
  config: CommandTemplateValue | undefined,
): CommandTemplateConfig | undefined {
  if (config === undefined) return undefined;
  return Array.isArray(config) ? { template: config } : config;
}

function normalizeCommandTemplateDefaults(
  defaults: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!defaults) return undefined;
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(defaults)) {
    normalized[key] = Array.isArray(value)
      ? value
      : value === undefined || value === null
        ? ""
        : String(value);
  }
  return normalized;
}

export function resolveInheritedDefaultReferences(
  ownDefaults: Record<string, unknown> | undefined,
  inheritedDefaults: Record<string, unknown> | undefined,
  runtimeValues: Record<string, unknown> = {},
): Record<string, unknown> | undefined {
  if (!ownDefaults) return ownDefaults;
  const resolved = { ...ownDefaults };
  const values = { ...(inheritedDefaults ?? {}), ...runtimeValues };
  for (const [key, value] of Object.entries(ownDefaults)) {
    if (typeof value !== "string") continue;
    const exact = /^\{([A-Za-z_][A-Za-z0-9_-]*)\}$/.exec(value);
    if (exact && Object.hasOwn(values, exact[1])) {
      resolved[key] = values[exact[1]];
      continue;
    }
    const indexed = value.match(
      /^\{([A-Za-z_][A-Za-z0-9_-]*)\[([A-Za-z_][A-Za-z0-9_-]*|\d+)\]\}$/,
    );
    if (indexed) {
      const source = values[indexed[1]];
      const indexValue = /^\d+$/.test(indexed[2])
        ? indexed[2]
        : values[indexed[2]];
      const index = Number(indexValue);
      if (
        Array.isArray(source) &&
        Number.isInteger(index) &&
        index >= 0 &&
        index < source.length
      ) {
        resolved[key] = source[index] ?? "";
      }
      continue;
    }
    if (value.includes("{")) {
      resolved[key] = value.replaceAll(
        /\{([A-Za-z_][A-Za-z0-9_-]*)\}/g,
        (token, name) => {
          if (!Object.hasOwn(values, name)) return token;
          const replacement = values[name];
          if (replacement === undefined || replacement === null) return "";
          return typeof replacement === "string"
            ? replacement
            : Array.isArray(replacement)
              ? replacement.join(", ")
              : String(replacement);
        },
      );
    }
  }
  return resolved;
}

const LEXICAL_SCOPE_PASSTHROUGH_KEYS = new Set([
  "count",
  "current_model",
  "current_thinking",
  "index",
  "index0",
  "owner_id",
  "recipe_dir",
  "run_instance_id",
  "runtime_state_root",
  "session_id",
  "skill_dir",
  "state_dir",
  "trace_file",
]);

/**
 * Scope outer runtime `params` when entering a nested imported Recipe node:
 * 1. Keep only keys declared in the imported node's `args` (plus runtime/repeat keys),
 *    preventing outer caller args such as `model` from leaking past a profile-pinned subagent.
 * 2. When the node's own `defaults` bound a placeholder expression (such as `prompt: "Review {scope}..."`),
 *    let that resolved binding shadow any same-named outer param.
 */
export function scopeNestedTemplateParams(
  params: Record<string, unknown>,
  nodeArgs: string[] | undefined,
  rawNodeDefaults: Record<string, unknown> | undefined,
  resolvedNodeDefaults: Record<string, unknown> | undefined,
  pinStaticLiterals = false,
): Record<string, unknown> {
  let declaredNames: Set<string> | undefined;
  if (Array.isArray(nodeArgs) && nodeArgs.length > 0) {
    declaredNames = new Set(
      nodeArgs
        .map((decl) => decl.split(/[=:]/, 1)[0]?.trim() ?? "")
        .filter(Boolean),
    );
  }
  const scoped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (
      declaredNames &&
      !declaredNames.has(key) &&
      !LEXICAL_SCOPE_PASSTHROUGH_KEYS.has(key)
    ) {
      continue;
    }
    scoped[key] = value;
  }
  if (rawNodeDefaults && resolvedNodeDefaults) {
    for (const [key, rawValue] of Object.entries(rawNodeDefaults)) {
      if (!Object.hasOwn(resolvedNodeDefaults, key)) continue;
      const resolvedValue = resolvedNodeDefaults[key];
      if (typeof rawValue === "string" && rawValue.includes("{")) {
        if (typeof resolvedValue !== "string" || resolvedValue !== rawValue) {
          scoped[key] = resolvedValue;
        }
        continue;
      }
      if (pinStaticLiterals && typeof rawValue === "string" && rawValue.trim()) {
        scoped[key] = resolvedValue;
      }
    }
  }
  return scoped;
}

export function assertSelectedProfile(options: string[] | undefined, id: unknown): void {
  if (options && (typeof id !== "string" || !options.includes(id)))
    throw new Error(`Unknown profile. Select one of: ${options.join(", ")}.`);
}

/** Choose a single nonempty source for a parallel repeat. Only declared
 * child arguments can be bound; never allow a repeat to write runtime keys. */
export function selectRepeatInput(
  repeat: Record<string, string>,
  values: Record<string, unknown>,
  child: CommandTemplateValue | undefined,
): { key: string; items: string[] } {
  const sources = Object.entries(repeat);
  const targetArgs = child && typeof child === "object" && !Array.isArray(child) ? child.args : undefined;
  let selected: { key: string; items: string[] } | undefined;
  for (const [key, source] of sources) {
    if (!targetArgs?.some(arg => arg.split(/[=:]/, 1)[0] === key) ||
      LEXICAL_SCOPE_PASSTHROUGH_KEYS.has(key) || key === "run_id" ||
      typeof source !== "string" || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(source))
      throw new Error("Parallel repeat must bind a declared child argument to an array input.");
    const items = values[source];
    if (items === undefined || (Array.isArray(items) && !items.length)) continue;
    if (!Array.isArray(items) || items.some(item => typeof item !== "string" || !item.trim()))
      throw new Error(`Invalid repeat list: ${source} must contain non-empty strings.`);
    if (selected) throw new Error("Supply exactly one non-empty repeat list.");
    if (child && typeof child === "object" && !Array.isArray(child) && child.profileBinding) {
      if (key === "profile")
        for (const id of items) assertSelectedProfile(child.profileBinding.ids, id);
      if (key === "model" && !child.profileBinding.acceptsModel)
        throw new Error("This runner pins its models. Supply profiles instead of models.");
    }
    selected = { key, items };
  }
  if (!selected) throw new Error(`Supply exactly one non-empty repeat list: ${Object.values(repeat).join(", ")}.`);
  return selected;
}

export function resolveCommandTemplateRepeat(
  value: number | string | undefined,
  values: Record<string, unknown> = {},
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 1)
      throw new Error("Command template repeat must be a positive integer.");
    return value;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const lengthMatch = trimmed.match(
    /^\{?([A-Za-z_][A-Za-z0-9_-]*)\.length\}?$/,
  );
  if (lengthMatch) {
    const source = values[lengthMatch[1]];
    if (Array.isArray(source)) return source.length;
    if (source === undefined) return undefined;
  }
  throw new Error(
    "Command template repeat must be a positive integer or {array.length}.",
  );
}

function getExecutableName(command: string | undefined): string {
  if (!command) return "";
  return command.split(/[\\/]/).pop()?.toLowerCase() ?? "";
}

function matchesFlag(arg: string, flag: string): boolean {
  if (arg === flag) return true;
  if (/^-[A-Za-z]$/.test(flag) && /^-[A-Za-z]+$/.test(arg))
    return arg.slice(1).includes(flag.slice(1));
  return false;
}

function hasAnyFlag(args: string[], flags: string[]): boolean {
  return args.some((arg) => flags.some((flag) => matchesFlag(arg, flag)));
}

function hasRiskyPathArg(args: string[]): boolean {
  return args.some(
    (arg) =>
      arg === "/" ||
      arg === "~" ||
      arg === "./" ||
      arg === "../" ||
      arg.includes("{") ||
      arg.startsWith("~/") ||
      arg.startsWith("/"),
  );
}

function sortRiskLabels(
  labels: Iterable<CommandTemplateRiskLabel>,
): CommandTemplateRiskLabel[] {
  const unique = new Set(labels);
  return COMMAND_TEMPLATE_RISK_LABEL_ORDER.filter((label) => unique.has(label));
}

function hasAnyArg(args: string[], values: string[]): boolean {
  return args.some((arg) => values.includes(arg.toLowerCase()));
}

function hasSecretTouchingText(parts: string[]): boolean {
  return parts.some((part) =>
    /(^|[{}._\-\s/])(?:secret|token|password|passwd|credential|api[_-]?key|private[_-]?key|\.env|ssh[_-]?key)(?:[{}._\-\s/]|$)/i.test(
      part,
    ),
  );
}

function getLeafCommandTemplateRiskLabels(
  config: CommandTemplateLeafConfig,
): CommandTemplateRiskLabel[] {
  const parts = splitCommandTemplate(config.template);
  const command = getExecutableName(parts[0]);
  const args = parts.slice(1);
  const labels = new Set<CommandTemplateRiskLabel>();
  if (config.profile?.kind === "external_harness") {
    labels.add("risk.network");
    labels.add("risk.external_side_effect");
  }
  if (["bash", "sh", "zsh", "fish"].includes(command) || command.endsWith(".sh")) {
    labels.add("risk.shell");
    if (hasAnyFlag(args, ["-c"])) labels.add("risk.eval");
  }
  if (
    ["node", "deno", "bun"].includes(command) &&
    hasAnyFlag(args, ["-e", "--eval"])
  ) {
    labels.add("risk.eval");
  }
  if (
    ["python", "python3", "perl", "ruby"].includes(command) &&
    hasAnyFlag(args, ["-c", "-e"])
  ) {
    labels.add("risk.eval");
  }
  if (
    command === "rm" &&
    (args.some((arg) => /^-[^-]*r/.test(arg) || /^-[^-]*f/.test(arg)) ||
      hasRiskyPathArg(args))
  ) {
    labels.add("risk.destructive_fs");
  }
  if (["mv", "cp", "rsync"].includes(command) && hasRiskyPathArg(args)) {
    labels.add("risk.broad_fs_write");
  }
  if (
    ["curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "ncat", "telnet", "ftp"].includes(
      command,
    ) ||
    (command === "git" &&
      hasAnyArg(args, ["clone", "fetch", "pull", "push", "ls-remote"])) ||
    ["npm", "pnpm", "yarn", "pip", "cargo"].includes(command)
  ) {
    labels.add("risk.network");
  }
  if (
    ["gh", "glab", "hub", "kubectl", "terraform"].includes(command) ||
    (command === "git" && hasAnyArg(args, ["push"])) ||
    (["npm", "pnpm", "yarn"].includes(command) &&
      hasAnyArg(args, ["publish", "login", "logout", "deprecate"]))
  ) {
    labels.add("risk.external_side_effect");
  }
  if (
    command === "sleep" ||
    command === "watch" ||
    (command === "tail" && hasAnyFlag(args, ["-f"])) ||
    hasAnyArg(args, ["--watch", "--serve", "serve"])
  ) {
    labels.add("risk.long_running");
  }
  if (
    ["systemctl", "launchctl", "osascript", "open", "xdg-open", "powershell", "pwsh", "cmd.exe", "apt", "apt-get", "dnf", "yum", "brew", "pacman", "apk", "xclip", "wl-copy"].includes(
      command,
    )
  ) {
    labels.add("risk.platform_specific");
  }
  if (["pass", "gpg", "ssh-add"].includes(command) || hasSecretTouchingText(parts)) {
    labels.add("risk.secret_touching");
  }
  if (
    config.env &&
    Object.entries(config.env).some(
      ([key, value]) =>
        typeof value === "string" && hasSecretTouchingText([key, value]),
    )
  ) {
    labels.add("risk.secret_touching");
  }
  return sortRiskLabels(labels);
}

function getLeafCommandTemplateWarnings(
  config: CommandTemplateLeafConfig,
): string[] {
  const parts = splitCommandTemplate(config.template);
  const command = getExecutableName(parts[0]);
  const args = parts.slice(1);
  const warnings: string[] = [];
  if (["bash", "sh", "zsh", "fish"].includes(command)) {
    const shellContent = hasAnyFlag(args, ["-c"])
      ? "shell command strings"
      : "shell scripts";
    warnings.push(
      `${config.label ?? command}: invokes ${command}; ${shellContent} are trusted executable content and are not sandboxed by command-template argv splitting. Mitigation: keep scripts local, reviewed, and parameterized with explicit placeholders.`,
    );
  }
  if (
    ["node", "deno", "bun"].includes(command) &&
    hasAnyFlag(args, ["-e", "--eval"])
  ) {
    warnings.push(
      `${config.label ?? command}: invokes ${command} eval mode; code strings are trusted executable content and are not sandboxed. Mitigation: prefer a checked-in script file or keep eval input fixed and reviewed.`,
    );
  }
  if (
    ["python", "python3", "perl", "ruby"].includes(command) &&
    hasAnyFlag(args, ["-c", "-e"])
  ) {
    warnings.push(
      `${config.label ?? command}: invokes ${command} code-eval mode; code strings are trusted executable content and are not sandboxed. Mitigation: prefer a checked-in script file or keep eval input fixed and reviewed.`,
    );
  }
  if (
    command === "rm" &&
    (args.some((arg) => /^-[^-]*r/.test(arg) || /^-[^-]*f/.test(arg)) ||
      hasRiskyPathArg(args))
  ) {
    warnings.push(
      `${config.label ?? command}: removes filesystem paths; verify placeholders and paths before running trusted destructive commands. Mitigation: constrain path placeholders and consider dry-run or explicit confirmation.`,
    );
  }
  if (["mv", "cp", "rsync"].includes(command) && hasRiskyPathArg(args)) {
    warnings.push(
      `${config.label ?? command}: mutates broad filesystem paths; verify placeholders and paths before running trusted commands. Mitigation: constrain path placeholders and prefer narrow source/destination paths.`,
    );
  }
  return warnings;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

export function isCommandTemplateRepeatPlaceholder(name: string): boolean {
  return /^_{0,6}(?:index|prev|next|repeat)$/.test(name);
}

export function getCommandTemplateRepeatDefaults(
  index: number,
  repeat: number,
): Record<string, string> {
  const prev = (index - 1 + repeat) % repeat;
  const next = (index + 1) % repeat;
  const values: Record<string, string> = {
    index: String(index),
    next: String(next),
    prev: String(prev),
    repeat: String(repeat),
  };
  for (const name of ["index", "prev", "next", "repeat"]) {
    const numeric = Number(values[name]);
    for (let underscores = 1; underscores <= 6; underscores += 1) {
      values[`${"_".repeat(underscores)}${name}`] = pad(
        numeric,
        underscores + 1,
      );
    }
  }
  return values;
}

function expandRepeatConfig(
  config: CommandTemplateObjectConfig,
  context: Pick<CommandTemplateObjectConfig, "args" | "defaults">,
): CommandTemplateObjectConfig[] | undefined {
  // Inspect the body once; per-member dispatch needs launch values.
  if (typeof config.repeat === "object") return undefined;
  const repeat = resolveCommandTemplateRepeat(
    config.repeat,
    context.defaults ?? {},
  );
  if (repeat === undefined) return undefined;
  return Array.from({ length: repeat }, (_unused, index0) => {
    const { repeat: _repeat, ...rest } = config;
    return {
      ...rest,
      defaults: {
        ...(context.defaults ?? {}),
        ...(rest.defaults ?? {}),
        ...getCommandTemplateRepeatDefaults(index0, repeat),
      },
    };
  });
}

export function expandCommandTemplateConfigs(
  config: CommandTemplateConfig,
  inherited: Pick<CommandTemplateObjectConfig, "args" | "defaults"> = {},
): CommandTemplateLeafConfig[] {
  const normalizedConfig = normalizeCommandTemplateConfig(config);
  const inheritedDefaults = normalizeCommandTemplateDefaults(
    inherited.defaults,
  );
  const ownDefaults = resolveInheritedDefaultReferences(
    normalizeCommandTemplateDefaults(normalizedConfig.defaults),
    inheritedDefaults,
  );
  const context = {
    ...(inherited.args !== undefined ? { args: inherited.args } : {}),
    ...(inheritedDefaults ? { defaults: inheritedDefaults } : {}),
    ...(normalizedConfig.args !== undefined
      ? { args: normalizedConfig.args }
      : {}),
    ...(ownDefaults
      ? { defaults: { ...(inheritedDefaults ?? {}), ...ownDefaults } }
      : {}),
  };
  const repeated = expandRepeatConfig(normalizedConfig, context);
  if (repeated) {
    return repeated.flatMap((step) =>
      expandCommandTemplateConfigs(step, context),
    );
  }
  const recoverConfig = normalizeRecoverConfig(normalizedConfig.recover);
  const recoverSteps = recoverConfig
    ? expandCommandTemplateConfigs(recoverConfig, context)
    : [];
  if (Array.isArray(normalizedConfig.template)) {
    return [
      ...normalizedConfig.template.flatMap((step) =>
        expandCommandTemplateConfigs(step, context),
      ),
      ...recoverSteps,
    ];
  }
  if (typeof normalizedConfig.template !== "string") return recoverSteps;
  return [
    {
      ...normalizedConfig,
      ...context,
      template: normalizedConfig.template,
      retry: normalizedConfig.retry,
    },
    ...recoverSteps,
  ];
}

export function getCommandTemplateWarnings(
  config: CommandTemplateConfig,
): string[] {
  return [
    ...new Set(
      expandCommandTemplateConfigs(config).flatMap((leaf) =>
        getLeafCommandTemplateWarnings(leaf),
      ),
    ),
  ];
}

export function getCommandTemplateRiskLabels(
  config: CommandTemplateConfig,
): CommandTemplateRiskLabel[] {
  return sortRiskLabels(
    expandCommandTemplateConfigs(config).flatMap((leaf) =>
      getLeafCommandTemplateRiskLabels(leaf),
    ),
  );
}

function parseCommandTemplateArgToken(value: string): {
  name: string;
  defaultValue?: string;
} {
  const separatorIndex = value.indexOf("=");
  const rawName =
    separatorIndex === -1 ? value : value.slice(0, separatorIndex);
  const colonIndex = rawName.indexOf(":");
  return {
    name: (colonIndex === -1 ? rawName : rawName.slice(0, colonIndex)).trim(),
    ...(separatorIndex === -1
      ? {}
      : { defaultValue: value.slice(separatorIndex + 1).trim() }),
  };
}

function parseCommandTemplatePlaceholderContent(
  content: string,
): { name: string; inlineDefault?: string } | undefined {
  const match = content.match(
    /^([A-Za-z_][A-Za-z0-9_-]*)(?::(?:string|path|int|number|bool|array|enum\([^)]*\)))?(?:=([^}]*))?$/,
  );
  if (!match) return undefined;
  return {
    name: match[1],
    ...(match[2] !== undefined ? { inlineDefault: match[2] } : {}),
  };
}

export function getCommandTemplateDefaults(
  config: CommandTemplateConfig | undefined,
): Record<string, string> {
  const normalizedConfig = config
    ? normalizeCommandTemplateConfig(config)
    : undefined;
  const defaults: Record<string, string> = {};
  for (const item of normalizeCommandTemplateArgs(normalizedConfig?.args)) {
    if (!item) continue;
    const parsed = parseCommandTemplateArgToken(item);
    if (!parsed.name || parsed.defaultValue === undefined) continue;
    defaults[parsed.name] = parsed.defaultValue;
  }
  for (const [key, value] of Object.entries(normalizedConfig?.defaults ?? {})) {
    defaults[key] = value === undefined || value === null ? "" : String(value);
  }
  return defaults;
}

export function splitCommandTemplate(input: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  let active = false;
  for (const char of input) {
    if (escaped) {
      current += /[\s'"\\]/u.test(char) ? char : `\\${char}`;
      escaped = false;
      active = true;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaped = true;
      active = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
      active = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      active = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (active) words.push(current);
      if (active) current = "";
      active = false;
      continue;
    }
    current += char;
    active = true;
  }
  if (escaped) current += "\\";
  if (active || current) words.push(current);
  return words;
}

export function expandCommandTemplateExecutable(
  command: string,
  cwd: string,
): string {
  if (command === "~") return homedir();
  if (command.startsWith("~/")) return resolvePath(homedir(), command.slice(2));
  if (command.includes("/") && !isAbsolute(command))
    return resolvePath(cwd, command);
  return command;
}

export type CommandTemplateExecutableResolver = (name: string) => string | undefined;

function resolveExecutableOnPath(name: string): string | undefined {
  if (name === "node" && /^node(?:\.exe)?$/i.test(basename(process.execPath)))
    return process.execPath;
  const pathValue = Object.entries(process.env)
    .find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  const suffixes = process.platform === "win32" ? [".exe", ".com"] : [""];
  for (const entry of pathValue.split(delimiter).filter(Boolean)) {
    const directory = entry.replace(/^"|"$/g, "");
    for (const suffix of suffixes) {
      const candidate = join(directory, `${name}${suffix}`);
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return undefined;
}

export function resolveCommandTemplateScriptInvocation(
  invocation: CommandTemplateInvocation,
  resolveExecutable: CommandTemplateExecutableResolver = resolveExecutableOnPath,
): CommandTemplateInvocation {
  const extension = extname(invocation.command).toLowerCase();
  const interpreters = extension === ".js" || extension === ".mjs"
    ? [["node"], ["bun"], ["deno", "run"]]
    : extension === ".sh" ? [["bash"]] : [];
  if (interpreters.length === 0) return invocation;
  for (const [name, ...prefix] of interpreters) {
    const executable = resolveExecutable(name);
    if (executable)
      return { command: executable, args: [...prefix, invocation.command, ...invocation.args] };
  }
  throw new Error(
    `No interpreter available for command-template ${extension} script; tried ${interpreters.map(([name]) => name).join(", ")}.`,
  );
}

function evaluateCommandTemplateExpression(
  expression: string,
  values: Record<string, unknown>,
): number {
  let index = 0;
  const source = expression.replace(/\s+/g, "");
  function peek(): string | undefined {
    return source[index];
  }
  function consume(char: string): boolean {
    if (peek() !== char) return false;
    index += 1;
    return true;
  }
  function parsePrimary(): number {
    if (consume("(")) {
      const value = parseExpression();
      if (!consume(")"))
        throw new Error(`Invalid command template expression: ${expression}`);
      return value;
    }
    const numberMatch = source.slice(index).match(/^\d+/);
    if (numberMatch) {
      index += numberMatch[0].length;
      return Number(numberMatch[0]);
    }
    const nameMatch = source.slice(index).match(/^[A-Za-z_][A-Za-z0-9_-]*/);
    if (nameMatch) {
      index += nameMatch[0].length;
      const value = values[nameMatch[0]];
      if (value === undefined || !/^-?\d+$/.test(String(value)))
        throw new Error(
          `Invalid command template expression variable: ${nameMatch[0]}`,
        );
      return Number(value);
    }
    throw new Error(`Invalid command template expression: ${expression}`);
  }
  function parseTerm(): number {
    let value = parsePrimary();
    while (true) {
      if (consume("*")) value *= parsePrimary();
      else if (consume("/")) value = Math.trunc(value / parsePrimary());
      else if (consume("%")) value %= parsePrimary();
      else return value;
    }
  }
  function parseExpression(): number {
    let value = parseTerm();
    while (true) {
      if (consume("+")) value += parseTerm();
      else if (consume("-")) value -= parseTerm();
      else return value;
    }
  }
  const value = parseExpression();
  if (index !== source.length)
    throw new Error(`Invalid command template expression: ${expression}`);
  return value;
}

function substituteCommandTemplateExpression(
  content: string,
  values: Record<string, unknown>,
): string | undefined {
  const padded = content.match(/^(_{1,6})\((.+)\)$/);
  if (padded) {
    return pad(
      evaluateCommandTemplateExpression(padded[2], values),
      padded[1].length + 1,
    );
  }
  if (!/[()+\-*\/%]/.test(content)) return undefined;
  return String(evaluateCommandTemplateExpression(content, values));
}

function shouldResolveEmbeddedCommandTemplateToken(
  token: string,
  values: Record<string, unknown>,
): boolean {
  const matches = [...token.matchAll(/\{([^{}]+)\}/g)];
  if (matches.length === 0) return false;
  return matches.every((match) => {
    const content = match[1];
    if (resolveCommandTemplateNullish(content, values) !== undefined)
      return true;
    if (resolveCommandTemplateTernary(content, values) !== undefined)
      return true;
    const indexed = content.match(
      /^([A-Za-z_][A-Za-z0-9_-]*)\[([A-Za-z_][A-Za-z0-9_-]*|\d+)\]$/,
    );
    if (indexed) return Object.hasOwn(values, indexed[1]);
    const simple = parseCommandTemplatePlaceholderContent(content);
    if (simple)
      return (
        Object.hasOwn(values, simple.name) || simple.inlineDefault !== undefined
      );
    try {
      return substituteCommandTemplateExpression(content, values) !== undefined;
    } catch {
      return false;
    }
  });
}

function isFalsyCommandTemplateValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return true;
  const normalized = String(value).trim().toLowerCase();
  return (
    normalized === "" ||
    normalized === "0" ||
    normalized === "false" ||
    normalized === "no"
  );
}

function resolveCommandTemplateCondition(
  condition: string,
  values: Record<string, unknown>,
): unknown {
  const trimmed = condition.trim();
  const negated = trimmed.startsWith("!");
  const name = negated ? trimmed.slice(1).trim() : trimmed;
  const value = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)
    ? values[name]
    : undefined;
  return negated ? isFalsyCommandTemplateValue(value) : value;
}

const COMMAND_TEMPLATE_COMPARISON = /^(.*?)\s*(==|!=)\s*(.*)$/;

function resolveCommandTemplateQuotedLiteral(token: string): string | undefined {
  const quoted = token.match(/^(?:"([^"]*)"|'([^']*)')$/);
  return quoted ? (quoted[1] ?? quoted[2] ?? "") : undefined;
}

/**
 * One compared operand: a quoted literal, `{placeholder}`, or the bare token itself. A bare left
 * operand names a declared argument; a bare right operand is the literal text it is compared with.
 */
function resolveCommandTemplateComparisonOperand(
  raw: string,
  values: Record<string, unknown>,
  bareIsArg: boolean,
): string {
  const token = raw.trim();
  const literal = resolveCommandTemplateQuotedLiteral(token);
  if (literal !== undefined) return literal;
  const placeholder = /^\{([^{}]+)\}$/.exec(token);
  if (placeholder)
    return (
      resolveCommandTemplateValue(
        placeholder[1],
        values,
        "command template when",
      ) ?? ""
    );
  if (bareIsArg && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(token))
    return String(values[token] ?? "");
  return token;
}

export function shouldRunCommandTemplateNode(
  value: boolean | string | undefined,
  values: Record<string, unknown>,
): boolean {
  if (value === undefined) return true;
  if (typeof value === "boolean") return value;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const comparison = COMMAND_TEMPLATE_COMPARISON.exec(trimmed);
  if (comparison) {
    const equal =
      resolveCommandTemplateComparisonOperand(comparison[1], values, true) ===
      resolveCommandTemplateComparisonOperand(comparison[3], values, false);
    return comparison[2] === "==" ? equal : !equal;
  }
  const exact = /^\{([^{}]+)\}$/.exec(trimmed);
  const resolved = exact
    ? resolveCommandTemplateValue(exact[1], values, "command template when")
    : resolveCommandTemplateCondition(trimmed, values);
  return !isFalsyCommandTemplateValue(resolved);
}

function resolveCommandTemplateNullish(
  content: string,
  values: Record<string, unknown>,
): string | undefined {
  const coalescing = content.match(/^([A-Za-z_][A-Za-z0-9_-]*)\?\?(.*)$/);
  if (!coalescing) return undefined;
  const value = values[coalescing[1]];
  return isFalsyCommandTemplateValue(value) ? coalescing[2] : String(value);
}

function resolveCommandTemplateTernary(
  content: string,
  values: Record<string, unknown>,
): string | undefined {
  const ternary = content.match(/^([^?:]+)\?([^:]*):(.*)$/);
  if (!ternary) return undefined;
  const condition = resolveCommandTemplateCondition(ternary[1], values);
  return isFalsyCommandTemplateValue(condition) ? ternary[3] : ternary[2];
}

function resolveCommandTemplateValue(
  content: string,
  values: Record<string, unknown>,
  missingLabel: string,
  depth = 0,
): string | undefined {
  if (depth > 5)
    throw new Error(`Command template value recursion exceeded: ${content}`);
  const nullish = resolveCommandTemplateNullish(content, values);
  if (nullish !== undefined) return nullish;
  const ternary = resolveCommandTemplateTernary(content, values);
  if (ternary !== undefined) return ternary;
  const indexed = content.match(
    /^([A-Za-z_][A-Za-z0-9_-]*)\[([A-Za-z_][A-Za-z0-9_-]*|\d+)\]$/,
  );
  if (indexed) {
    const source = values[indexed[1]];
    const indexValue = /^\d+$/.test(indexed[2])
      ? indexed[2]
      : values[indexed[2]];
    const index = Number(indexValue);
    if (
      !Array.isArray(source) ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= source.length
    ) {
      throw new Error(`Missing ${missingLabel} value: ${content}`);
    }
    return String(source[index] ?? "");
  }
  const simple = parseCommandTemplatePlaceholderContent(content);
  if (simple) {
    if (Object.hasOwn(values, simple.name)) {
      const raw = values[simple.name] ?? "";
      if (
        typeof raw === "string" &&
        shouldResolveEmbeddedCommandTemplateToken(raw, values)
      ) {
        return substituteCommandTemplateToken(
          raw,
          values,
          missingLabel,
          depth + 1,
        );
      }
      return Array.isArray(raw) ? JSON.stringify(raw) : String(raw);
    }
    if (simple.inlineDefault !== undefined) return simple.inlineDefault;
  }
  const expression = substituteCommandTemplateExpression(content, values);
  if (expression !== undefined) return expression;
  return undefined;
}

/** Shared binding only. The caller owns when (and whether) to wait. */
export function resolveNumericControlField(
  value: number | string | undefined,
  values: Record<string, unknown>,
  label: string,
): number | undefined {
  if (value === undefined) return undefined;
  const resolved =
    typeof value === "string"
      ? substituteCommandTemplateToken(value, values, label)
      : value;
  if (resolved === "") return undefined;
  const numeric = Number(resolved);
  if (!Number.isFinite(numeric) || numeric < 0)
    throw new Error(`Command template ${label} must be a non-negative number.`);
  return numeric;
}

export function substituteCommandTemplateToken(
  token: string,
  values: Record<string, unknown>,
  missingLabel = "command template",
  depth = 0,
): string {
  return token.replace(/\{([^{}]+)\}/g, (_match, content: string) => {
    const resolved = resolveCommandTemplateValue(
      content,
      values,
      missingLabel,
      depth,
    );
    if (resolved !== undefined) return resolved;
    throw new Error(`Missing ${missingLabel} value: ${content}`);
  });
}

export async function execCommandTemplate(
  command: string,
  args: string[],
  options: CommandTemplateExecOptions = {},
): Promise<CommandTemplateExecResult> {
  const maxAttempts = options.retry ?? 1;
  let lastResult: CommandTemplateExecResult = {
    stdout: "",
    stderr: "",
    code: 1,
    killed: false,
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptOptions = options.captureDir && options.captureName === undefined
      ? {
          ...options,
          captureDir: join(
            options.captureDir,
            `attempt-${String(attempt).padStart(3, "0")}`,
          ),
        }
      : options;
    const result = await execCommandTemplateOnce(command, args, attemptOptions, attempt);
    if (result.code === 0) return result;
    lastResult = result;
  }
  return lastResult;
}

interface BoundedCommandCapture {
  append(value: Buffer | string): void;
  result(): {
    bytes: number;
    content: string;
    file?: string;
    fileBytes?: number;
    incomplete?: boolean;
    truncated: boolean;
  };
}

function trimCaptureTail(value: Buffer, limit: number): Buffer {
  if (value.length <= limit) return value;
  let start = value.length - limit;
  while (start < value.length && (value[start]! & 0xc0) === 0x80) start += 1;
  return value.subarray(start);
}

function createBoundedCommandCapture(
  fileName: string,
  limit: number,
  getCaptureDir: () => string,
  persistCompleteStream: boolean,
  onFailure: (error: unknown) => void,
): BoundedCommandCapture {
  let bytes = 0;
  let content: Buffer = Buffer.alloc(0);
  let file = persistCompleteStream
    ? join(getCaptureDir(), fileName)
    : undefined;
  if (file) writeFileSync(file, Buffer.alloc(0));
  let truncated = false;
  let incomplete = false;
  let spillFd: number | undefined;
  return {
    append(value) {
      const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
      bytes += chunk.length;
      if (bytes > limit) truncated = true;
      const previous = content;
      content = trimCaptureTail(Buffer.concat([content, chunk]), limit);
      if (!file && bytes <= limit) return;
      if (incomplete) return;
      try {
        if (!file) {
          const path = join(getCaptureDir(), fileName);
          spillFd = openSync(path, "wx", 0o600);
          file = path;
          writeFileSync(spillFd, previous);
        }
        appendFileSync(spillFd ?? file, chunk);
      } catch (error) {
        incomplete = true;
        onFailure(error);
      }
    },
    result() {
      if (spillFd !== undefined) {
        try { closeSync(spillFd); } catch (error) { incomplete = true; onFailure(error); }
      }
      let retainedFile = file;
      let fileBytes: number | undefined;
      if (incomplete && file) {
        try {
          const stat = lstatSync(file);
          if (stat.isFile()) fileBytes = stat.size;
          else retainedFile = undefined;
        } catch { retainedFile = undefined; }
      }
      return {
        bytes,
        content: content.toString("utf8"),
        ...(retainedFile ? { file: retainedFile } : {}),
        ...(incomplete ? { incomplete: true, ...(fileBytes === undefined ? {} : { fileBytes }) } : {}),
        truncated,
      };
    },
  };
}

function execCommandTemplateOnce(
  command: string,
  args: string[],
  options: CommandTemplateExecOptions,
  attempt: number,
): Promise<CommandTemplateExecResult> {
  return new Promise((resolve, reject) => {
    let failure: { error: unknown } | undefined;
    let managed: ChildProcess | undefined;
    let invoked = false;
    let admissionOpen = true;
    const rememberFailure = (error: unknown): void => { failure ??= { error }; };
    const start = (): ChildProcess => {
      if (!admissionOpen) throw new Error("Native spawn admission window is closed.");
      if (invoked) throw new Error("Native spawn factory may be invoked only once per attempt.");
      invoked = true;
      const captureLimit = Math.max(
        1,
        options.captureLimitBytes ?? DEFAULT_COMMAND_CAPTURE_LIMIT_BYTES,
      );
      let captureDir: string | undefined;
      const getCaptureDir = (): string => {
        // Each late spill must still belong to the original live session.
        if (!options.captureDir && options.createToolOutputDirectory) return options.createToolOutputDirectory();
        if (captureDir) return captureDir;
        captureDir = options.captureDir
          ? resolvePath(options.captureDir)
          : mkdtempSync(join(tmpdir(), "pi-actors-command-"));
        mkdirSync(captureDir, { recursive: true });
        return captureDir;
      };
      const persistCompleteStreams = options.captureDir !== undefined;
      const captureFile = (stream: "stdout" | "stderr"): string => options.captureName === undefined ? `${stream}.log`
        : `${options.captureName}${attempt > 1 ? `.retry-${attempt - 1}` : ""}.${stream}.txt`;
      const stdoutCapture = createBoundedCommandCapture(
        captureFile("stdout"),
        captureLimit,
        getCaptureDir,
        persistCompleteStreams,
        rememberFailure,
      );
      const stderrCapture = createBoundedCommandCapture(
        captureFile("stderr"),
        captureLimit,
        getCaptureDir,
        persistCompleteStreams,
        rememberFailure,
      );
      let killed = false;
      let settled = false;
      let timeoutId: NodeJS.Timeout | undefined;
      let killTimeoutId: NodeJS.Timeout | undefined;
      const signalProcessTree = (signal: NodeJS.Signals): void => {
        if (proc.pid === undefined) return;
        if (process.platform === "win32") {
          spawnSync("taskkill", [
            "/PID",
            String(proc.pid),
            "/T",
            ...(signal === "SIGKILL" ? ["/F"] : []),
          ]);
          return;
        }
        const snapshot = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
        const children = new Map<number, number[]>();
        for (const line of snapshot.stdout?.split(/\r?\n/u) ?? []) {
          const [pidText, parentText] = line.trim().split(/\s+/u);
          const pid = Number(pidText);
          const parent = Number(parentText);
          if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parent)) continue;
          const siblings = children.get(parent) ?? [];
          siblings.push(pid);
          children.set(parent, siblings);
        }
        const descendants: number[] = [];
        const collect = (parent: number): void => {
          for (const child of children.get(parent) ?? []) {
            collect(child);
            descendants.push(child);
          }
        };
        collect(proc.pid);
        for (const pid of [...descendants, proc.pid]) {
          try {
            process.kill(pid, signal);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
      };
      const killProcess = (): void => {
        if (killed) return;
        killed = true;
        signalProcessTree("SIGTERM");
        killTimeoutId = setTimeout(() => {
          if (!settled) signalProcessTree("SIGKILL");
        }, options.killGrace ?? 5000);
      };
      const settle = (code: number, nativeExitCode?: number | null, nativeSignal?: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        if (timeoutId) clearTimeout(timeoutId);
        if (killTimeoutId) clearTimeout(killTimeoutId);
        if (options.signal)
          options.signal.removeEventListener("abort", killProcess);
        const stdout = stdoutCapture.result();
        const stderr = stderrCapture.result();
        const result = {
          stdout: stdout.content,
          stderr: stderr.content,
          code,
          killed,
          stdoutBytes: stdout.bytes,
          stderrBytes: stderr.bytes,
          ...(stdout.file ? { stdoutFile: stdout.file } : {}),
          ...(stderr.file ? { stderrFile: stderr.file } : {}),
          ...(stdout.truncated ? { stdoutTruncated: true } : {}),
          ...(stderr.truncated ? { stderrTruncated: true } : {}),
          ...(stdout.incomplete ? { stdoutCaptureIncomplete: true as const, ...(stdout.fileBytes === undefined ? {} : { stdoutFileBytes: stdout.fileBytes }) } : {}),
          ...(stderr.incomplete ? { stderrCaptureIncomplete: true as const, ...(stderr.fileBytes === undefined ? {} : { stderrFileBytes: stderr.fileBytes }) } : {}),
        };
        try {
          if (options.onAttemptComplete) {
            const receipt = Object.freeze({
              attempt, result: Object.freeze({ ...result }),
              ...(nativeExitCode !== undefined ? { nativeExitCode } : {}),
              ...(nativeSignal !== undefined ? { nativeSignal } : {}),
            });
            options.onAttemptComplete(receipt);
          }
        } catch (error) { rememberFailure(error); }
        if (failure) reject(failure.error);
        else resolve(result);
      };
      const childEnv = options.env === undefined ? undefined : (() => {
        const validated = assertValidCommandTemplateEnv(options.env);
        const merged: NodeJS.ProcessEnv = { ...process.env };
        for (const [key, value] of Object.entries(validated)) {
          if (value === null) delete merged[key];
          else merged[key] = value;
        }
        return merged;
      })();
      const proc = spawn(command, args, {
        cwd: options.cwd,
        ...(childEnv !== undefined ? { env: childEnv } : {}),
        shell: false,
        stdio: [options.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      proc.stdout?.on("data", (data: Buffer) => {
        stdoutCapture.append(data);
      });
      proc.stderr?.on("data", (data: Buffer) => {
        stderrCapture.append(data);
      });
      proc.stdin?.on("error", () => {});
      proc.on("error", (error) => {
        const liveHandle = Number.isSafeInteger(proc.pid) && Number(proc.pid) > 0;
        if (liveHandle) rememberFailure(error);
        stderrCapture.append(error instanceof Error ? error.message : String(error));
        if (!liveHandle) settle(1);
      });
      proc.on("close", (code, signal) => {
        settle(code ?? 1, code, signal);
      });
      managed = proc;
      try {
        if (options.signal) {
          if (options.signal.aborted) killProcess();
          else
            options.signal.addEventListener("abort", killProcess, { once: true });
        }
        if (options.timeout !== undefined && options.timeout > 0)
          timeoutId = setTimeout(killProcess, options.timeout);
        if (options.stdin !== undefined) proc.stdin?.end(options.stdin);
      } catch (error) { rememberFailure(error); }
      return proc;
    };
    try {
      const proc = options.admitSpawn ? options.admitSpawn(start) : start();
      if (!managed) throw new Error("Native spawn admission must invoke its managed factory.");
      if (proc !== managed) throw new Error("Native spawn admission must return its managed process.");
    } catch (error) {
      if (managed) rememberFailure(error);
      else reject(error);
    } finally { admissionOpen = false; }
  });
}

export function buildCommandTemplateInvocation(
  config: CommandTemplateConfig,
  values: Record<string, unknown>,
  cwd: string,
  options: { emptyMessage?: string; missingLabel?: string } = {},
): CommandTemplateInvocation {
  const normalizedConfig = normalizeCommandTemplateConfig(config);
  if (Array.isArray(normalizedConfig.template)) {
    throw new Error(
      options.emptyMessage ??
        "Command template sequence cannot be executed as one command",
    );
  }
  if (!normalizedConfig.template)
    throw new Error(options.emptyMessage ?? "Command template is required");
  if (typeof normalizedConfig.template !== "string") {
    throw new Error(
      options.emptyMessage ??
        "Command template object cannot be executed as one command",
    );
  }
  const parts = splitCommandTemplate(normalizedConfig.template);
  const commandPart = parts[0];
  if (!commandPart)
    throw new Error(options.emptyMessage ?? "Command template is empty");
  const resolvedValues = {
    ...getCommandTemplateDefaults(normalizedConfig),
    ...values,
  };
  const command = expandCommandTemplateExecutable(
    substituteCommandTemplateToken(
      commandPart,
      resolvedValues,
      options.missingLabel,
    ),
    cwd,
  );
  const args: string[] = [];
  let promptIndex: number | undefined;
  for (const part of parts.slice(1)) {
    const value = substituteCommandTemplateToken(part, resolvedValues, options.missingLabel);
    if (normalizedConfig.pipeline_prompt === "argv" && part === "{prompt}") {
      if (!value || promptIndex !== undefined) throw new Error("Expected one nonempty prompt argument.");
      promptIndex = args.length;
    }
    if (value !== "") args.push(value);
  }
  const invocation = resolveCommandTemplateScriptInvocation({ command, args });
  if (promptIndex !== undefined) invocation.promptIndex = promptIndex + invocation.args.length - args.length;
  return invocation;
}
