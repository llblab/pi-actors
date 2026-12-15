/**
 * Public inspect tool behavior.
 * Zones: current-session Run list and one-Run summary
 * Owns presentation of already admitted Run facts; evidence admission and privacy stay in domain readers.
 */

import type { DirectRunSummary } from "./inspector.ts";
import { RUN_DELIVERY_MODEL_MAX_BYTES } from "./limits.ts";
import type { DirectRunInventory } from "./runs-index.ts";
import { readCoreToolRecipe } from "./recipes-references.ts";
import type { CompletionRecoveryDiagnostic } from "./run-ui-runtime.ts";
import type { SelfPromptStatus } from "./self-prompt.ts";
import * as Schema from "./schema.ts";
import * as ToolsAccess from "./tools-access.ts";
import * as ToolsResponse from "./tools-response.ts";

const asRecord = ToolsResponse.asRecord;

const EVENT_SUMMARY_LIMIT = 200;

/** Kernel-supplied ports bound to the original session; an absent port means unavailable, never another route. */
export interface InspectRunPorts {
  readDirectInventory?(): Readonly<DirectRunInventory>;
  readDirectSummary?(run: string): DirectRunSummary | undefined;
  readSelfPromptStatus?(): SelfPromptStatus | undefined;
  readCompletionRecovery?(): CompletionRecoveryDiagnostic | undefined;
}

function failure(fields: Record<string, unknown>): Error {
  const rendered = ToolsResponse.renderYamlMetadata(fields, 4096);
  return new Error(rendered.state === "available" ? rendered.text.replace(/\n$/u, "") : String(fields.result));
}

function clip(text: string): string {
  if (!text.isWellFormed()) return "[unavailable]";
  if (text.length <= EVENT_SUMMARY_LIMIT) return text;
  // Never split a surrogate pair at the cut.
  const end = /[\ud800-\udbff]/u.test(text[EVENT_SUMMARY_LIMIT - 1]!) ? EVENT_SUMMARY_LIMIT - 1 : EVENT_SUMMARY_LIMIT;
  return `${text.slice(0, end)}…`;
}

function listRuns(ports: InspectRunPorts) {
  const observed = ports.readDirectInventory?.();
  if (!observed || observed.state !== "available") throw failure({ result: "Runs are unavailable for this session" });
  const notify = ports.readSelfPromptStatus?.();
  const recovery = ports.readCompletionRecovery?.();
  const runs = observed.runs.map(row => ({
    run: row.run, status: row.status === "unproven" ? "unknown" : row.status, directory: row.state_dir,
  }));
  const render = (count: number) => {
    const omitted = runs.length - count;
    const details = { runs: omitted ? runs.slice(0, count) : runs,
      ...(notify === undefined ? {} : { notify }),
      // Separate exact diagnostic for a confirmed blocked completion; never a delivery or Notify authority.
      ...(recovery === undefined ? {} : { completion_recovery: {
        batch: recovery.batch, evidence: recovery.evidence, reason: recovery.reason, notify_affected: false } }),
      ...(observed.coverage === "partial" || omitted > 0 ? { partial: true } : {}),
      ...(omitted > 0 ? { runs_omitted: omitted } : {}) };
    const rendered = ToolsResponse.renderYamlMetadata(details, RUN_DELIVERY_MODEL_MAX_BYTES);
    // The encoded terminal LF is replaced by the one public leading LF; the byte count is unchanged.
    return rendered.state === "available"
      ? { content: [{ type: "text" as const, text: `\n${rendered.text.slice(0, -1)}` }], details } : undefined;
  };
  const full = render(runs.length);
  if (full) return full;
  // Full success is tested separately: omission fields disappear there. Among proper prefixes,
  // each added row costs more than a dropped decimal digit in the count, so fit is monotone.
  let low = 0, high = runs.length, best = render(0);
  if (!best) throw failure({ result: "Run list is unavailable" });
  while (low + 1 < high) {
    const mid = low + Math.floor((high - low) / 2);
    const candidate = render(mid);
    if (candidate) { low = mid; best = candidate; }
    else high = mid;
  }
  return best;
}

function summarizeRun(run: string, ports: InspectRunPorts, context: unknown): Record<string, unknown> {
  const selected = ports.readDirectSummary?.(run);
  if (!selected) {
    throw failure({ run, result: "Run not found in this session", next: { tool: "actors_inspect" } });
  }
  ToolsAccess.assertRunStatusAccessibleToContext(run, selected, context);
  const { status, started_at, finished_at, exit_code, files, trace, control } = selected;
  const pending = control?.capacity.pending ?? 0;
  return {
    run,
    status,
    ...(selected.recipe === undefined ? {} : { recipe: selected.recipe }),
    ...(selected.profile === undefined ? {} : { profile: selected.profile }),
    ...(started_at !== undefined ? { started_at } : {}),
    ...(finished_at !== undefined ? { finished_at } : {}),
    ...(exit_code !== undefined ? { exit_code } : {}),
    // Recent events read oldest to newest.
    events: trace?.state === "observed"
      ? [...trace.items].reverse().map(item => ({ at: item.ts, kind: item.kind, summary: clip(String(item.summary ?? item.kind)),
        ...(item.level && item.level !== "info" ? { level: item.level } : {}) }))
      : "unavailable",
    ...(status === "running" ? { actions: ["kill", ...(control?.actions ?? [])] } : {}),
    ...(pending > 0 ? { pending_controls: pending } : {}),
    files,
  };
}

export function createInspectToolDefinition<TContext = unknown>(): any {
  return {
    ...readCoreToolRecipe("inspect"),
    label: "Inspect",
    parameters: Schema.objectSchema(
      { run: Schema.stringSchema("Run name from a launch receipt. Omit to list this session's Runs.") },
      [],
    ),
    async execute(
      _toolCallId: string,
      params: unknown,
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: TContext,
    ) {
      const input = asRecord(params);
      const ports = (ctx ?? {}) as InspectRunPorts;
      // Control addresses Runs as run:<name>, so the same spelling is accepted here.
      const run = input.run === undefined || input.run === "" ? undefined : String(input.run).replace(/^run:/u, "");
      if (run === undefined) return listRuns(ports);
      const details = summarizeRun(run, ports, ctx);
      return {
        content: [{ type: "text" as const, text: ToolsResponse.compactYamlDocument(details) }],
        details,
      };
    },
  };
}
