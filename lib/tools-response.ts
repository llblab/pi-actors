/**
 * Shared response formatting.
 * Zones: compact text summaries, snapshot/literal rendering, JSON switching, next-action rendering.
 * Owns model-facing formatting shared by tool and coordinator delivery paths.
 * Excludes: evidence reads/admission, source visibility, clock measurement and lifecycle/delivery authority.
 */

import { Document, isScalar, visit, type DocumentOptions, type SchemaOptions } from "yaml";
import * as Limits from "./limits.ts";

export type YamlMetadataRendering =
  | { readonly state: "available"; readonly text: string }
  | { readonly state: "unavailable"; readonly reason: "budget_invalid" | "metadata_invalid" | "metadata_too_large" };

type MetadataYamlSchema = DocumentOptions & SchemaOptions;
const completionCoreV1Schema: MetadataYamlSchema = { version: "1.2", schema: "core" };
const responseMetadataSchema: MetadataYamlSchema = { ...completionCoreV1Schema, compat: "yaml-1.1" };

const yamlCompatibilityCharacters = /[\u007f-\u009f\u2028\u2029\ufffe\uffff]/gu;

/** For fresh metadata only, after each affected scalar is double-quoted. Never pass authored body text. */
export function escapeQuotedYamlMetadata(text: string): string {
  return text.replace(yamlCompatibilityCharacters, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function yamlMetadataText(value: unknown, schema: MetadataYamlSchema, defaultStringType: "PLAIN" | "QUOTE_DOUBLE" = "QUOTE_DOUBLE"): string {
  const document = new Document(value, { ...schema, aliasDuplicateObjects: false });
  const fresh = schema === responseMetadataSchema;
  visit(document, {
    Pair(_key, pair) {
      // yaml's plain-key preference otherwise treats a leading BOM as document whitespace.
      if (isScalar(pair.key) && typeof pair.key.value === "string" && pair.key.value.includes("\uFEFF")) pair.key.type = "QUOTE_DOUBLE";
    },
    Scalar: fresh ? (_key, scalar) => {
      if (typeof scalar.value === "string" && scalar.value.search(yamlCompatibilityCharacters) >= 0) scalar.type = "QUOTE_DOUBLE";
    } : undefined,
  });
  const text = document.toString({ collectionStyle: "block", indent: 2, lineWidth: 0, directives: false,
    defaultKeyType: "PLAIN", defaultStringType, doubleQuotedAsJSON: true });
  return fresh ? escapeQuotedYamlMetadata(text) : text;
}

/** Serialize already selected fresh metadata, without imposing a tool or carrier policy. */
export function formatSelectedYamlMetadata(value: unknown, defaultStringType: "PLAIN" | "QUOTE_DOUBLE" = "QUOTE_DOUBLE"): string {
  return yamlMetadataText(value, responseMetadataSchema, defaultStringType);
}

/** Pure fresh response formatting, not admission or authority. */
export function renderYamlMetadata(value: unknown, byteBudget: number): YamlMetadataRendering {
  return renderBoundedYamlMetadata(value, byteBudget, formatSelectedYamlMetadata);
}

/** Exact metadata spelling for the existing completion carrier, including canonical replay checks. */
export function renderCompletionCoreV1Metadata(value: unknown, byteBudget: number): YamlMetadataRendering {
  return renderBoundedYamlMetadata(value, byteBudget, selected => yamlMetadataText(selected, completionCoreV1Schema));
}

function renderBoundedYamlMetadata(value: unknown, byteBudget: number, render: (selected: unknown) => string): YamlMetadataRendering {
  // Execution ceiling, not a caller allowance. The caller still owns its smaller policy budget.
  if (!Number.isSafeInteger(byteBudget) || byteBudget <= 0 || byteBudget > 49152) return { state: "unavailable", reason: "budget_invalid" };
  let remaining = byteBudget;
  let reason: "metadata_invalid" | "metadata_too_large" = "metadata_invalid";
  const active = new Set<object>();
  const charge = (bytes: number): boolean => {
    remaining -= bytes;
    if (remaining >= 0) return true;
    reason = "metadata_too_large";
    return false;
  };
  const string = (text: string): boolean => {
    if (text.length > remaining) { reason = "metadata_too_large"; return false; }
    return text.isWellFormed() && charge(Buffer.byteLength(text, "utf8"));
  };
  const copy = (input: unknown, depth: number): { value: unknown } | undefined => {
    if (!charge(1)) return undefined;
    if (typeof input === "string") return string(input) ? { value: input } : undefined;
    if (input === null || typeof input === "boolean") return { value: input };
    // Refuse -0 explicitly: default YAML numeric serialization would erase its sign.
    if (typeof input === "number") return Number.isFinite(input) && !Object.is(input, -0) ? { value: input } : undefined;
    if (!input || typeof input !== "object") return undefined;
    // Small explicit supported-input ceiling protects the library's recursive AST/stringifier.
    if (depth > 64 || active.has(input)) return undefined;
    const array = Array.isArray(input), prototype = Object.getPrototypeOf(input);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) return undefined;
    active.add(input);
    const result: unknown[] | Record<string, unknown> = array ? [] : Object.create(null);
    const length = array ? Object.getOwnPropertyDescriptor(input, "length") : undefined;
    if (array && (!length || !Object.hasOwn(length, "value") || !Number.isSafeInteger(length.value) || length.value < 0)) return undefined;
    if (array && length!.value > remaining) { reason = "metadata_too_large"; return undefined; }
    let count = 0;
    // ownKeys is necessarily atomic reflection; descriptor/value walks stop at the budget.
    for (const key of Reflect.ownKeys(input)) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || (array && key !== String(count))) return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value") || !descriptor.enumerable) return undefined;
      if (!array && !string(key)) return undefined;
      const child = copy(descriptor.value, depth + 1);
      if (!child) return undefined;
      Object.defineProperty(result, key, { value: child.value, enumerable: true, configurable: true, writable: true });
      count++;
    }
    if (array && count !== length!.value) return undefined;
    active.delete(input);
    return { value: result };
  };
  try {
    if (!value || typeof value !== "object") return { state: "unavailable", reason: "metadata_invalid" };
    const copied = copy(value, 0);
    if (!copied) return { state: "unavailable", reason };
    const text = render(copied.value);
    return Buffer.byteLength(text, "utf8") <= byteBudget ? { state: "available", text } : { state: "unavailable", reason: "metadata_too_large" };
  } catch {
    return { state: "unavailable", reason: "metadata_invalid" };
  }
}

export type YamlPart = { full: Record<string, unknown>; selected: Record<string, unknown> };

/** One selected metadata node, kept whole or covered by a field/group omission. */
export function selectYamlNode(key: string, value: unknown, byteBudget: number, total = 1): YamlPart {
  const full = { [key]: value };
  const complete = renderYamlMetadata(full, byteBudget);
  const invalid = complete.state === "unavailable" && complete.reason === "metadata_invalid";
  const omitted = { [key]: invalid ? "[unavailable]" : "[omitted]",
    [key + "_omission"]: { reason: invalid ? "invalid_selected_metadata" : "response_too_large", shown: 0, omitted: total, total } };
  const fallback = renderYamlMetadata(omitted, byteBudget);
  // Seed the shorter complete-or-omitted form: omission scaffolding must never manufacture overflow.
  const selected = complete.state === "available" && fallback.state === "available" &&
    Buffer.byteLength(complete.text) <= Buffer.byteLength(fallback.text) ? full : omitted;
  return { full: invalid ? omitted : full, selected };
}

/** Opaque selected text or string sequence; malformed selections stay unavailable without repair. */
export function selectYamlField(key: string, value: string | readonly string[], byteBudget: number): YamlPart {
  const values = typeof value === "string" ? [value] : value;
  if (values.every(item => item.isWellFormed()))
    return selectYamlNode(key, typeof value === "string" ? value : [...value], byteBudget, typeof value === "string" ? 1 : value.length);
  const total = typeof value === "string" ? 1 : value.length;
  const omitted = { [key]: "[unavailable]",
    [key + "_omission"]: { reason: "malformed_selected_text", shown: 0, omitted: total, total } };
  return { full: omitted, selected: omitted };
}

/** Grow whole selected fields in priority order while the complete document still fits. */
export function growYamlDocument(
  render: () => Record<string, unknown>,
  order: readonly YamlPart[],
  byteBudget: number,
): string {
  const fits = () => renderYamlMetadata(render(), byteBudget).state === "available";
  for (const part of order) {
    if (part.selected === part.full) continue;
    const previous = part.selected;
    part.selected = part.full;
    if (!fits()) part.selected = previous;
  }
  const rendered = renderYamlMetadata(render(), byteBudget);
  if (rendered.state !== "available")
    throw new Error("Selected YAML metadata document is unavailable: " + rendered.reason);
  return rendered.text;
}

/** Uncapped UI-only flat metadata; never borrow a model-output allowance for notices. */
export function formatYamlNotice(value: Record<string, string | number | boolean>): string {
  const selected: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (typeof field === "string" && !field.isWellFormed()) {
      selected[key] = "[unavailable]";
      selected[key + "_omission"] = { reason: "malformed_selected_text", shown: 0, omitted: 1, total: 1 };
    } else selected[key] = field;
  }
  return formatSelectedYamlMetadata(selected).replace(/\n$/u, "");
}

/** Close one rendered YAML header; only an opaque body follows the closing marker. */
export function frameMetadataDocument(header: string, body?: string): string {
  return `---\n${header}---${body === undefined ? "" : "\n" + body}`;
}

export function formatMarkdownField(key: string, value: string, depth = 0): string {
  const indent = "  ".repeat(depth);
  return /[\r\n]/u.test(value)
    ? `${indent}- ${key}:\n${indent}  ${value.replaceAll(/\r\n|\r|\n/gu, newline => `${newline}${indent}  `)}`
    : `${indent}- ${key}: ${value}`;
}

export function formatLiteralBlock(value: string): string {
  let length = 3;
  for (const run of value.matchAll(/`+/gu)) length = Math.max(length, run[0].length + 1);
  const fence = "`".repeat(length);
  return `${fence}text\n${value}\n${fence}`;
}

export function withLeadingLineBreak(text: string): string {
  return `\n${text.replace(/^\n+/, "")}`;
}

export function spaceToolResult<T>(result: T): T {
  if (!result || typeof result !== "object") return result;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return result;
  return {
    ...result,
    content: content.map((item) =>
      item &&
      typeof item === "object" &&
      (item as { type?: unknown }).type === "text" &&
      typeof (item as { text?: unknown }).text === "string"
        ? {
            ...item,
            text: withLeadingLineBreak((item as { text: string }).text),
          }
        : item,
    ),
  };
}

export function spaceToolError(error: unknown): unknown {
  if (error instanceof Error) {
    error.message = withLeadingLineBreak(error.message);
    return error;
  }
  return new Error(withLeadingLineBreak(String(error)));
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function jsonText(value: unknown): string {
  return `\n${JSON.stringify(value, null, 2)}`;
}

function formatFailureCount(value: unknown): number | undefined {
  return Array.isArray(value) ? value.length : undefined;
}

function launchModelPolicy(value: unknown): Record<string, unknown> {
  const policy = asRecord(value), fields: Record<string, unknown> = {};
  for (const key of ["model", "thinking"]) {
    const axis = asRecord(policy[key]);
    if (typeof axis.source !== "string" || !axis.source || axis.source === "unused") continue;
    const source = axis.source;
    // Retain legacy coercion/error behavior for unstable getter-produced values.
    formatMarkdownField("source", source as string, 1);
    const selected: Record<string, unknown> = { source };
    if (typeof axis.value === "string" && axis.value.trim()) {
      const text = axis.value.trim();
      formatMarkdownField("value", text, 1);
      selected.value = text;
    }
    fields[key] = Object.values(selected).every(field => typeof field === "string" && field.isWellFormed())
      ? selected : { state: "unavailable", reason: "metadata_invalid" };
  }
  return fields;
}

export function runNextActions(run: unknown): string[] {
  const id = String(run ?? "").trim();
  if (!id) return [];
  return [`actors_inspect run=${id}`];
}

/** Read-free projection of already selected location facts; never a complete inventory or body certificate. */
function compactRunFileNavigation(value: unknown, terminal: boolean): unknown {
  const navigation = asRecord(value);
  if (navigation.state !== "available") return value;
  if (!Array.isArray(navigation.files)) return value;
  const paths: Record<string, unknown> = {};
  const unavailable: string[] = [];
  const selected = ["result", "execution", "metadata"];
  for (const file of navigation.files) {
    const item = asRecord(file);
    if (item.state === "unavailable") unavailable.push(String(item.role));
    if (item.state === "present" && selected.includes(String(item.role))) paths[String(item.role)] = item.path;
  }
  const facts = [
    ...(unavailable.length ? [`Unavailable locations: ${unavailable.join(", ")}`] : []),
    ...(terminal && navigation.files.some(file => asRecord(file).role === "result" && asRecord(file).state === "missing") ? ["Recorded result location missing"] : []),
  ];
  return { directory: navigation.directory, ...paths, ...(facts.length ? { status: facts.join("; ") } : {}) };
}

export function compactAsyncRunStatus(value: unknown): string {
  const status = asRecord(value), progress = asRecord(status.progress), result = asRecord(status.result);
  const run = String(status.run ?? "<unknown>"), displayRun = run.startsWith("run:") ? run.slice(4) : run;
  const core: Record<string, unknown> = { run: displayRun, state: String(status.status ?? "unknown") };
  if (status.launch_kind) {
    const kind = String(status.launch_kind);
    if (kind !== "spawn") core.launch_kind = kind;
  }
  if (status.reused === true) core.launch = "existing Run reused";
  if (status.singleton === true) core.service = "No completion. Check readiness with actors_inspect or the service status action.";
  else if (status.notification_policy === "silent") core.delivery = "Silent Run. Do not wait for a completion.";
  const fields: Record<string, unknown> = { ...core, ...launchModelPolicy(status.model_policy ?? progress.model_policy) };
  for (const key of ["tool", "recipe", "retire_when"]) if (status[key]) fields[key] = String(status[key]);
  if (Number(status.pid) > 0) fields.pid = Number(status.pid);
  if (progress.phase && progress.phase !== status.status) fields.phase = String(progress.phase);
  if (Number(progress.activeSubagents) > 0) fields.active_subagents = Number(progress.activeSubagents);
  if (Number(progress.completed) > 0) fields.completed = Number(progress.completed);
  const failures = formatFailureCount(progress.failures);
  if (failures !== undefined && failures > 0) fields.failures = failures;
  if (result.code !== undefined) {
    const code = result.code, text = String(code);
    fields.code = typeof code === "number" || typeof code === "boolean" ? code : text;
  }
  if (result.killed === true) fields.killed = true;
  if (status.draft_recipe) fields.draft_recipe = String(status.draft_recipe);
  // Name the Run only when the whole name can travel with the hint; otherwise point at the Run list.
  const named = displayRun !== "<unknown>" && displayRun.isWellFormed() && displayRun.length > 0 && displayRun.length <= 256;
  const hint = { file_investigation: "optional; current session", next: { tool: "actors_inspect", ...(named ? { run: displayRun } : {}) } };
  const hasNavigation = Object.hasOwn(status, "file_navigation");
  let navigation: unknown;
  if (hasNavigation) {
    // Preserve the original JSON selection (including hooks and thrown errors), once only.
    const json = JSON.stringify(status.file_navigation ?? { state: "unavailable", reason: "navigation_unavailable" });
    if (json === undefined) formatLiteralBlock(json!);
    navigation = JSON.parse(json!);
  }
  const direct = hasNavigation && asRecord(status.file_navigation).state === "available" && asRecord(navigation).state === "available";
  const budget = TOOL_HEADER_BUDGET;
  const render = (metadata: Record<string, unknown>): string | undefined => {
    const rendered = renderYamlMetadata(metadata, budget);
    return rendered.state === "available" ? frameToolHeader(rendered.text) : undefined;
  };
  // Invalid selected scalars are unavailable whole values, never repaired strings/paths.
  for (const group of [core, fields]) {
    for (const key of Object.keys(group)) {
      const field = group[key];
      if ((typeof field === "string" && !field.isWellFormed()) ||
        (typeof field === "number" && (!Number.isFinite(field) || Object.is(field, -0)))) {
        group[key] = { state: "unavailable", reason: "metadata_invalid" };
      }
    }
  }
  // Validate only runtime-selected JSON facts, never walk the original navigation again.
  const navigationRendering = hasNavigation ? renderYamlMetadata({ run_files: navigation }, budget) : undefined;
  const invalidNavigation = navigationRendering?.state === "unavailable" && navigationRendering.reason === "metadata_invalid";
  const locations = !hasNavigation ? {} : { run_files: invalidNavigation
    ? { state: "unavailable", reason: "metadata_invalid" } : compactRunFileNavigation(navigation, ["done", "failed", "killed", "exited"].includes(String(core.state))) };
  const full = render({ ...fields, ...locations, ...(direct && !invalidNavigation ? {} : hint) });
  if (full !== undefined) return full;
  const omitted = !hasNavigation ? {} : { run_files: { state: "omitted", reason: "response_too_large", shown: 0, omitted: 1, total: 1 } };
  const withoutRow = render({ ...fields, ...omitted, ...hint });
  if (withoutRow !== undefined) return withoutRow;
  // Keep the original fallback observation order; no rereads on successful full receipts.
  const fallback = { ...core };
  if (typeof status.run_instance_id === "string") {
    const generation = status.run_instance_id;
    formatMarkdownField("run_instance_id", generation as string);
    fallback.run_instance_id = typeof generation === "string" && generation.isWellFormed()
      ? generation : { state: "unavailable", reason: "metadata_invalid" };
  }
  if (Number(status.pid) > 0) {
    const pid = Number(status.pid);
    fallback.pid = Number.isFinite(pid) && !Object.is(pid, -0) ? pid : { state: "unavailable", reason: "metadata_invalid" };
  }
  const omission = { launch_fields: "omitted", launch_omission: "response_too_large" };
  return render({ ...omission, ...fallback, ...omitted, ...hint }) ??
    render({ ...omission, ...omitted, ...hint })!;
}

function unavailableSpawnProjection(reason: "malformed_selected_text" | "yaml_projection_failed"): string {
  return `projection: unavailable\nreason: ${reason}\nwarning: "Full metadata is not shown. Launch or attachment processing preceded this projection; this is not a workload-failure or no-effects receipt. Do not repeat automatically."\n`;
}

/** Full spawn metadata retains legacy JSON selection; projection is not launch or source authority. */
export function spawnMetadataText(value: unknown, verbose: boolean | undefined, compact: string): string {
  if (!verbose) return compact;
  // Original selection faults remain exact, outside the recoverable projection boundary.
  const selected = JSON.stringify(value, null, 2);
  if (selected === undefined) return frameToolHeader(unavailableSpawnProjection("yaml_projection_failed"));
  try {
    const clone: unknown = JSON.parse(selected), pending: unknown[] = [clone];
    // Only the JSON clone is walked; full metadata borrows no bounded emitter allowance.
    while (pending.length) {
      const current = pending.pop();
      if (typeof current === "string" && !current.isWellFormed()) return frameToolHeader(unavailableSpawnProjection("malformed_selected_text"));
      if (current && typeof current === "object") for (const [key, child] of Object.entries(current)) {
        if (!key.isWellFormed()) return frameToolHeader(unavailableSpawnProjection("malformed_selected_text"));
        pending.push(child);
      }
    }
    return frameToolHeader(formatSelectedYamlMetadata(clone));
  } catch {
    return frameToolHeader(unavailableSpawnProjection("yaml_projection_failed"));
  }
}

/** An Actor's launch became a request to its coordinator: neither a launch receipt nor an error. */
export function nestedLaunchResult(receipt: { result: string; launched: false; request: string }) {
  const text = formatSelectedYamlMetadata({ ...receipt,
    instruction: "The coordinator decides whether to launch it and receives any result. Nothing is running for you: " +
      "do not wait for or expect a result. Finish your own task and report." }, "PLAIN").replace(/\n$/u, "");
  return { content: [{ type: "text" as const, text }], details: { ...receipt } };
}

/** Compact metadata-only document text: one leading LF, no trailing LF, shared emitter budget. */
// Frontmatter is a presentation envelope, not a YAML multi-document stream.
// The encoder's terminal LF becomes the separator before the closing marker.
export const TOOL_HEADER_BUDGET = Limits.RUN_DELIVERY_MODEL_MAX_BYTES - Buffer.byteLength("\n---\n---");

export function frameToolHeader(header: string): string {
  return withLeadingLineBreak(frameMetadataDocument(header));
}

export function compactYamlDocument(value: Record<string, unknown>): string {
  return frameToolHeader(growYamlDocument(() => value, [], TOOL_HEADER_BUDGET));
}
