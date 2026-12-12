/**
 * Public spawn tool behavior
 * Zones: actor launch, draft recipe capture, launch diagnostics
 * Owns the public spawn execution path for run-backed actors
 */

import { existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type * as AsyncRuns from "./async-runs.ts";
import { withFileMutationLock, writeTextAtomic } from "./file-state.ts";
import * as Limits from "./limits.ts";
import * as ModelContext from "./model-context.ts";
import * as Paths from "./paths.ts";
import { MAX_RECIPE_FILE_BYTES } from "./recipes-references.ts";
import * as Schema from "./schema.ts";
import { observeOptionalStateJson } from "./state-readers.ts";
import * as ToolsResponse from "./tools-response.ts";
import { forwardToolRunRequest, launchToolRun, readRunFileNavigationForContext, type ToolRunLaunchContext } from "./tools-access.ts";

export type SpawnToolContext = ToolRunLaunchContext;

const asRecord = ToolsResponse.asRecord;
const spawnMetadataText = ToolsResponse.spawnMetadataText;

/** Automatic Run names repeat across sessions; keep their drafts separate. */
const MAX_DRAFT_NAME_ATTEMPTS = 1_000;

function draftRecipeDefaults(
  values: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const ignored = new Set(["run_id", "state_dir", "trace_file"]);
  const defaults = Object.fromEntries(
    Object.entries(values).filter(([key]) => !ignored.has(key)),
  );
  return Object.keys(defaults).length > 0 ? defaults : undefined;
}

/** The caller holds the draft-directory lock for filename selection. */
function replaceNamedDraft(root: string, file: string, recipe: { description: string }): string {
  return withFileMutationLock(file, () => {
    const parent = lstatSync(root, { bigint: true });
    if (!parent.isDirectory() || parent.ino === 0n) throw new Error("Draft directory identity is unavailable.");
    const parentUnchanged = () => {
      const current = lstatSync(root, { bigint: true, throwIfNoEntry: false });
      return current?.isDirectory() === true && current.dev === parent.dev &&
        current.ino === parent.ino && current.birthtimeNs === parent.birthtimeNs;
    };
    const original = (() => {
      try { return observeOptionalStateJson(file, MAX_RECIPE_FILE_BYTES); }
      catch (cause) { throw new Error("Cannot replace a draft unless it is a readable, regular, unaliased Recipe file.", { cause }); }
    })();
    // Older spelling and numeric suffixes can make this pathname a different Run's draft.
    // The exact recorded name also refuses differently-cased aliases on insensitive filesystems.
    if (original.state === "observed" && asRecord(original.value).description !== recipe.description)
      throw new Error("Draft does not record the same Run name. Choose another explicit Run name or preserve the existing draft separately.");
    writeTextAtomic(file, `${JSON.stringify(recipe, null, 2)}\n`, {
      createParent: false, exclusive: original.state === "absent", retryReplacement: false,
      stagingParentUnchanged: parentUnchanged, onBeforeReplace() {
        if (!parentUnchanged()) throw new Error("Draft directory changed before publication.");
        if (!original.unchanged()) throw new Error("Draft changed before publication.");
      },
    });
    return file;
  });
}

/** An inline template is saved as a draft Recipe; a named Recipe already has its own file. */
function spawnDraftCapture(input: Record<string, unknown>, replace: boolean): AsyncRuns.AsyncRunStartOptions["captureDraftRecipe"] {
  if (
    process.env.NODE_TEST_CONTEXT &&
    process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST !== "1"
  )
    return undefined;
  if (
    input.template === undefined ||
    input.recipe !== undefined
  )
    return undefined;
  return ({ run, values, artifacts }) => {
    const root = Paths.getRecipeDraftRoot();
    mkdirSync(root, { recursive: true });
    const defaults = draftRecipeDefaults(values);
    const recipe = {
      async: true,
      description: `Draft recipe captured from spawn run ${run}`,
      ...(artifacts ? { artifacts } : {}),
      ...(defaults ? { defaults } : {}),
      template: input.template,
    };
    return withFileMutationLock(root, () => {
      if (replace) return replaceNamedDraft(root, join(root, `${run}.json`), recipe);
      for (let attempt = 1; attempt <= MAX_DRAFT_NAME_ATTEMPTS; attempt += 1) {
        const candidate = join(root, `${run}${attempt === 1 ? "" : `-${attempt}`}.json`);
        if (existsSync(candidate)) continue;
        withFileMutationLock(candidate, () =>
          writeFileSync(candidate, `${JSON.stringify(recipe, null, 2)}\n`, { flag: "wx" }),
        );
        return candidate;
      }
      throw new Error(`Draft recipe names for ${run} are exhausted; prune unused drafts.`);
    });
  };
}

/** Compiler-owned pre-launch diagnostics only; selected caller values are not admitted Run ids. */
function spawnGuardText(kind: "state_dir" | "namespace" | "id", value?: string): string {
  const facts = kind === "state_dir"
    ? { result: "unsupported field", reason: "Run state is runtime-owned; run:<id> remains addressable and retention-safe." }
    : { result: kind === "namespace" ? "unsupported Run target" : "invalid Run target", accepted_format: "run:<id>",
        ...(kind === "id" ? { id_rule: "nonempty ASCII letters, digits, underscore, dot or hyphen" } : {}) };
  // Measure the shared emitter's own projection: an unfit selected value must become an omission, not a clip.
  const render = (selected?: Record<string, unknown>): string | undefined => {
    const rendered = ToolsResponse.renderYamlMetadata({ field: kind === "state_dir" ? "state_dir" : "as", ...(selected ?? {}), ...facts },
      Limits.RUN_DELIVERY_MODEL_MAX_BYTES);
    return rendered.state === "available"
      ? ToolsResponse.withLeadingLineBreak(ToolsResponse.frameMetadataDocument(rendered.text))
      : undefined;
  };
  const required = (selected?: Record<string, unknown>) => render(selected) ?? render()!;
  const wellFormed = value !== undefined && value.isWellFormed();
  if (value !== undefined && wellFormed) {
    const complete = render({ value });
    if (complete !== undefined && Buffer.byteLength(complete) <= Limits.RUN_DELIVERY_MODEL_MAX_BYTES) return complete;
  }
  if (value === undefined) return required();
  const reason = wellFormed ? "response_too_large" : "malformed_selected_text";
  return required({ value: reason === "response_too_large" ? "[omitted]" : "[unavailable]",
    value_omission: { reason, shown: 0, omitted: 1, total: 1 } });
}

function runIdFromTarget(target: string | undefined): string | undefined {
  if (!target) return undefined;
  if (!target.startsWith("run:")) {
    throw new Error(spawnGuardText("namespace", `${target}`));
  }
  const run = target.slice(4);
  if (!run || !/^[A-Za-z0-9_.-]+$/.test(run)) {
    throw new Error(spawnGuardText("id", `${target}`));
  }
  return run;
}

export function createSpawnToolDefinition<
  TContext extends SpawnToolContext,
>(): any {
  return {
    name: "actors_spawn",
    label: "Spawn",
    description:
      "Start one Run from a command Recipe or inline template. Finite Runs normally report back; do not poll. Singleton services need a readiness check.",
    parameters: Schema.objectSchema(
      {
        artifacts: Schema.looseObjectSchema(
          "Optional named artifact paths for the spawned Run.",
        ),
        as: Schema.stringSchema(
          "Optional exact run:<id>. Omit for automatic naming; ordinary names are single-use per session.",
        ),
        recipe: Schema.stringSchema(
          "Recipe as <skill>/<recipe> or an explicit .json/.md path. Give this or template.",
        ),
        template: Schema.unionSchema([
          Schema.stringSchema("Executable and arguments, without a shell"),
          Schema.arraySchema(
            "Inline command-template sequence or parallel tree",
          ),
          Schema.looseObjectSchema(
            "Inline command-template object with flags such as parallel, repeat, retry, failure, and nested template.",
          ),
        ]),
        values: Schema.looseObjectSchema(
          "Runtime placeholder values passed to the actor.",
        ),
        transport_context: Schema.looseObjectSchema(
          "Optional originating transport route preserved for detached terminal follow-up, e.g. Telegram chat_id and thread_id.",
        ),
        verbose: Schema.booleanSchema(
          "Return full YAML instead of compact text.",
        ),
      },
      [],
    ),
    async execute(
      toolCallId: string,
      params: unknown,
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: TContext,
    ) {
      const input = asRecord(params);
      if (input.state_dir !== undefined) {
        throw new Error(spawnGuardText("state_dir"));
      }
      const runId = runIdFromTarget(
        typeof input.as === "string" ? input.as : undefined,
      );
      const recipe = typeof input.recipe === "string" ? input.recipe : undefined;
      const startParams: AsyncRuns.AsyncRunStartParams = {
        file: recipe,
        launch_source: "spawn",
        launch_correlation: { tool_call_id: toolCallId },
        ownerId: ctx.sessionManager?.getSessionId?.(),
        ...(input.transport_context
          ? { transport_context: asRecord(input.transport_context) } : {}),
        run_id: runId,
        ...(input.template !== undefined
          ? {
              template:
                input.template as AsyncRuns.AsyncRunStartParams["template"],
            }
          : {}),
        values: ModelContext.withCurrentModelValues(
          asRecord(input.values),
          ctx,
        ),
        ...(input.artifacts &&
        typeof input.artifacts === "object" &&
        !Array.isArray(input.artifacts)
          ? {
              artifacts: input.artifacts as Record<
                string,
                AsyncRuns.RunArtifactDeclaration
              >,
            }
          : {}),
      };
      const forwarded = forwardToolRunRequest(startParams, ctx);
      if (forwarded) return ToolsResponse.nestedLaunchResult(forwarded);
      const meta = launchToolRun(startParams, ctx, spawnDraftCapture(input, runId !== undefined));
      const nextActions = ToolsResponse.runNextActions(meta.run);
      const details = {
        ...meta,
        file_navigation: readRunFileNavigationForContext(meta, ctx),
        next_actions: nextActions,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: spawnMetadataText(
              details,
              input.verbose === true,
              ToolsResponse.compactAsyncRunStatus(details),
            ),
          },
        ],
        details,
      };
    },
  };
}
