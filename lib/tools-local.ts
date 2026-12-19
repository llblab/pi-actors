/**
 * Local tool definition behavior
 * Zones: user recipe tools, generated schemas, async recipe launch
 * Owns wrapping saved local capabilities as executable pi tools
 */

import type * as AsyncRuns from "./async-runs.ts";
import * as CommandTemplates from "./command-templates.ts";
import * as Limits from "./limits.ts";
import * as ModelContext from "./model-context.ts";
import type { RegisteredTool } from "./config.ts";
import * as Execution from "./execution.ts";
import * as RecipesContext from "./recipes-context.ts";
import { summarizeRegisteredToolArgs } from "./recipes-discovery.ts";
import * as RecipesReferences from "./recipes-references.ts";
import * as Schema from "./schema.ts";
import * as ToolsResponse from "./tools-response.ts";
import { forwardToolRunRequest, launchToolRun, readRunFileNavigationForContext, type ToolRunLaunchContext } from "./tools-access.ts";

import { assertIdleDelay, MAX_IDLE_MS, MIN_IDLE_MS, type SelfPrompt, type SelfPromptReceipt } from "./self-prompt.ts";

type JsonSchema = Schema.JsonSchema;

export type RuntimeToolContext = ToolRunLaunchContext & {
  createToolOutputDirectory?: () => string;
  requestSelfPrompt?: (request: SelfPrompt) => SelfPromptReceipt;
};

function typedArgSchema(
  arg: string,
  type: Schema.ToolArgType | undefined,
): JsonSchema {
  const description =
    !type || type.kind === "string"
      ? `Argument: ${arg}`
      : type.kind === "path"
        ? `Path argument: ${arg}`
        : `${type.kind[0].toUpperCase()}${type.kind.slice(1)} argument: ${arg}`;
  return Schema.typedArgSchema(description, type);
}

function sampleValueForArg(
  arg: string,
  type: Schema.ToolArgType | undefined,
  defaults: Record<string, unknown>,
): unknown {
  if (Object.hasOwn(defaults, arg)) return defaults[arg];
  if (!type || type.kind === "string") return `<${arg}>`;
  if (type.kind === "path") return `./${arg}`;
  if (type.kind === "int") return 1;
  if (type.kind === "number") return 1.5;
  if (type.kind === "bool") return true;
  if (type.kind === "array") return [`<${arg}>`];
  return type.values[0] ?? `<${arg}>`;
}

function shouldAddRuntimeToolUsageHint(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /^Argument \S+ must /.test(message) || /^Missing .* value: /.test(message)
  );
}

/** Owned usage facts only; the JSON invocation example stays unparsed instructional body text. */
function runtimeToolUsageMetadata(
  cfg: RegisteredTool,
  required: string[],
  includeRunId: boolean,
): string {
  const optional = cfg.args.filter(
    (arg) =>
      !RecipesReferences.isRuntimeOwnedRecipeInput(arg) &&
      !required.includes(arg),
  );
  const budget = Limits.RUN_DELIVERY_MODEL_MAX_BYTES;
  const tool = ToolsResponse.selectYamlField("tool", cfg.name, budget);
  const requiredPart = ToolsResponse.selectYamlField("required", required, budget);
  const optionalPart = ToolsResponse.selectYamlField("optional", [...optional, ...(includeRunId ? ["run_id"] : [])], budget);
  return ToolsResponse.growYamlDocument(() => ({ ...tool.selected, ...requiredPart.selected, ...optionalPart.selected }),
    [tool, requiredPart, optionalPart], budget);
}

function formatRuntimeToolUsageHint(
  cfg: RegisteredTool,
  required: string[],
  includeRunId: boolean,
): string {
  const optional = cfg.args.filter(
    (arg) =>
      !RecipesReferences.isRuntimeOwnedRecipeInput(arg) &&
      !required.includes(arg),
  );
  const exampleDefaults = {
    ...Schema.getExplicitToolArgDefaults(cfg.recipe?.args),
    ...cfg.defaults,
    ...(cfg.recipe?.values ?? {}),
  };
  const example: Record<string, unknown> = {};
  for (const arg of required)
    example[arg] = sampleValueForArg(arg, cfg.argTypes?.[arg], exampleDefaults);
  for (const arg of optional)
    example[arg] = sampleValueForArg(arg, cfg.argTypes?.[arg], exampleDefaults);
  if (includeRunId) example.run_id = `${cfg.name}-1`;
  return [
    `Expected call shape for ${cfg.name}:`,
    `${cfg.name}(${JSON.stringify(example, null, 2)})`,
  ].join("\n");
}

function resolveRecipeToolValues(
  cfg: RegisteredTool,
  callerValues: Record<string, unknown>,
  ctx: RuntimeToolContext,
): Record<string, unknown> {
  const recipeRuntimeValues = {
    ...(cfg.recipe?.recipe_dir
      ? { recipe_dir: cfg.recipe.recipe_dir }
      : {}),
    ...(cfg.recipe?.skill_dir ? { skill_dir: cfg.recipe.skill_dir } : {}),
  };
  return Schema.normalizeRuntimeValues(
    ModelContext.withCurrentModelValues(
      {
        ...Schema.getExplicitToolArgDefaults(cfg.recipe?.args),
        ...cfg.defaults,
        ...(cfg.recipe?.values ?? {}),
        ...callerValues,
        ...recipeRuntimeValues,
      },
      ctx,
    ),
    cfg.argTypes,
  );
}

function formatRuntimeToolArgumentError(
  cfg: RegisteredTool,
  error: unknown,
  required: string[],
  includeRunId: boolean,
): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (!shouldAddRuntimeToolUsageHint(error))
    return error instanceof Error ? error : new Error(message);
  // Whole usage groups fit the header budget or carry explicit omission; the JSON example stays opaque.
  const header = runtimeToolUsageMetadata(cfg, required, includeRunId);
  return new Error(ToolsResponse.withLeadingLineBreak(ToolsResponse.frameMetadataDocument(header,
    `Invalid arguments for tool "${cfg.name}": ${message}\n\n${formatRuntimeToolUsageHint(cfg, required, includeRunId)}`)));
}

export function createRuntimeToolDefinition(
  cfg: RegisteredTool,
  exec: Execution.RegisteredToolExec,
  assertCurrent?: (context: RecipesContext.RecipeResolutionContext | undefined, source?: Record<string, unknown>) => void,
): any {
  let description = cfg.description;
  const paramSchema: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const isRecipe = RecipesReferences.isRecipeTool(cfg.template, cfg.recipe);
  const isAsyncRecipe = cfg.recipe
    ? cfg.recipe.async === true
    : RecipesReferences.isAsyncRecipeReference(cfg.template);
  const isSingletonRecipe = cfg.recipe?.singleton === true;
  const recipeTemplate =
    cfg.recipe?.template ?? RecipesReferences.getRecipeTemplate(cfg.template);
  const requiredArgs = isRecipe && (cfg.storedArgs !== undefined || cfg.inferredOptionalArgs !== undefined)
    ? new Set(summarizeRegisteredToolArgs(cfg).required)
    : !cfg.recipe && isRecipe && !recipeTemplate
      ? new Set(cfg.args.filter(arg => !Object.hasOwn(cfg.defaults, arg)))
      : Schema.getRequiredToolArgNames(Schema.toolArgumentTemplate(recipeTemplate ?? cfg.template, cfg.args, cfg.defaults));
  for (const arg of cfg.args) {
    if (RecipesReferences.isRuntimeOwnedRecipeInput(arg)) continue;
    paramSchema[arg] = typedArgSchema(arg, cfg.argTypes?.[arg]);
    if (requiredArgs.has(arg)) required.push(arg);
  }
  if (cfg.recipe?.native && cfg.recipe.native.operation !== "notify") throw new Error("Protected core Recipe requires bootstrap");
  if (cfg.recipe?.native?.operation === "notify") {
    paramSchema.prompt = Schema.stringSchema("Nonblank text for this session; not user input or a slash command.");
    const defaultDelivery = cfg.defaults.delivery === "steer" ? "steer" : "followUp";
    const deliveryDefault = `${defaultDelivery} is the default when delivery is omitted.`;
    const modeGuidance = "Use followUp for deferred loops after settlement and steer for urgent checkpoints during active work.";
    const { argument, delay } = cfg.recipe.native;
    const delayGuidance = argument
      ? `followUp: ${argument} in milliseconds after settlement (${MIN_IDLE_MS}–${MAX_IDLE_MS}, ${cfg.defaults[argument] === undefined ? "required" : `default ${cfg.defaults[argument]}`}).`
      : `followUp: fixed ${delay} idle milliseconds after settlement.`;
    description += ` ${deliveryDefault} ${delayGuidance}`;
    paramSchema.delivery = { ...paramSchema.delivery,
      description: `${deliveryDefault} ${argument ? modeGuidance : `Use followUp for deferred loops (${delay} ms after settlement) and steer for urgent checkpoints during active work.`}`,
      default: cfg.defaults.delivery };
    if (argument) {
      const ms = cfg.defaults[argument];
      // A schema default could be injected into a steer request by the host.
      paramSchema[argument] = { type: "integer", minimum: MIN_IDLE_MS, maximum: MAX_IDLE_MS,
        description: ms === undefined
          ? `followUp idle delay in milliseconds (${MIN_IDLE_MS}–${MAX_IDLE_MS}); required for followUp, rejected with steer.`
          : `followUp idle delay in milliseconds (${MIN_IDLE_MS}–${MAX_IDLE_MS}; default ${ms}); rejected with steer.` };
    }
  }
  if (isAsyncRecipe && !isSingletonRecipe)
    paramSchema.run_id = Schema.stringSchema(
      "Optional exact Run name, single-use within this session; omit it to get <recipe>-<ordinal>.",
    );
  if (isAsyncRecipe) {
    paramSchema.transport_context = Schema.looseObjectSchema(
      "Optional originating transport route preserved for detached terminal follow-up.",
    );
  }
  return {
    name: cfg.name,
    label: cfg.name,
    description,
    parameters: Schema.objectSchema(paramSchema, required),
    ...(cfg.recipe?.native?.operation === "notify" ? {
      prepareArguments(args: unknown) {
        const prompt = args && typeof args === "object"
          ? Object.getOwnPropertyDescriptor(args, "prompt")?.value : undefined;
        if (typeof prompt !== "string" || !prompt.trim()) throw new Error("notify requires a nonblank prompt");
        return args;
      },
    } : {}),
    async execute(
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: RuntimeToolContext,
    ) {
      let dispatchEntered = false;
      const execute: Execution.RegisteredToolExec = (...args) => {
        dispatchEntered = true;
        return exec(...args);
      };
      try {
        const requireReadableSource = () => {
          if (!cfg.sourcePath) return;
          const source = RecipesReferences.readRawRecipeConfig(cfg.sourcePath);
          if (!source || Array.isArray(source)) {
            throw new Error(
              `Recipe launch rejected because its source is missing or invalid: ${cfg.sourcePath}. Reload recipe tools after correcting the source.`,
            );
          }
          if (source.disabled === true) throw new Error("Recipe tool is disabled.");
          return source;
        };
        if (assertCurrent) assertCurrent(ctx.recipeResolutionContext, requireReadableSource());
        else if (!isAsyncRecipe) requireReadableSource();
        if (cfg.recipe?.native?.operation === "notify") {
          if (signal?.aborted || !ctx.requestSelfPrompt) throw new Error("Self-prompt delivery unavailable");
          const input = params as Record<string, unknown>;
          const { delay, argument } = cfg.recipe.native;
          if (Object.hasOwn(input, "after_seconds")) throw new Error("Replace after_seconds with delay in milliseconds (seconds × 1000)");
          if (Object.keys(input).some(key => !cfg.args.includes(key))) throw new Error("Unexpected notify input");
          const delivery = input.delivery === undefined ? cfg.defaults.delivery : input.delivery;
          if (delivery !== "steer" && delivery !== "followUp") throw new Error("Invalid notify delivery");
          if (typeof input.prompt !== "string" || !input.prompt.trim()) throw new Error("notify requires a nonblank prompt");
          if (argument && Object.hasOwn(input, argument)) {
            if (delivery === "steer") throw new Error("steer does not accept a delay");
            assertIdleDelay(input[argument]);
          }
          const ms = delivery === "followUp"
            ? CommandTemplates.resolveNumericControlField(delay, { ...cfg.defaults, ...input }, "delay")
            : undefined;
          if (delivery === "followUp") assertIdleDelay(ms);
          const details = ctx.requestSelfPrompt({ prompt: input.prompt, delivery, delay: ms });
          return { content: [{ type: "text", text: ToolsResponse.compactYamlDocument(details) }], details };
        }
        // A direct handler call need not pass through Pi's JSON Schema validator.
        // Never let extra caller keys enter an imported step's private bindings.
        if (!params || typeof params !== "object" || Array.isArray(params) ||
            Object.keys(params).some(key => !Object.hasOwn(paramSchema, key)))
          throw new Error("Unexpected tool input; use only the declared arguments.");
        const missing = cfg.sourcePath && required.find(key => !Object.hasOwn(params, key));
        if (missing) throw new Error("Missing tool argument value: " + missing);
        if (isAsyncRecipe) {
          const input = params as Record<string, unknown>;
          const { run_id, transport_context, ...values } = input;
          const base = cfg.recipe ? cfg.recipe : { file: String(cfg.template) };
          // Without an explicit run_id the session allocator names the Run `<recipe>-<ordinal>`, exactly as a direct spawn.
          const runId = isSingletonRecipe
            ? undefined
            : typeof run_id === "string" && run_id.trim()
              ? run_id.trim()
              : undefined;
          const startParams: AsyncRuns.AsyncRunStartParams = {
            ...base,
            launch_source: "tool",
            launch_correlation: { tool_call_id: toolCallId },
            ...(transport_context &&
            typeof transport_context === "object" &&
            !Array.isArray(transport_context)
              ? {
                  transport_context: transport_context as Record<string, unknown>,
                } : {}),
            ownerId: ctx.sessionManager?.getSessionId?.(),
            run_id: runId,
            tool: cfg.name,
            policy_values: ModelContext.withCurrentModelValues(
              { ...(cfg.recipe?.values ?? {}), ...values },
              ctx,
            ),
            values: resolveRecipeToolValues(cfg, values, ctx),
          };
          dispatchEntered = true;
          const forwarded = forwardToolRunRequest(startParams, ctx, values);
          if (forwarded) return ToolsResponse.nestedLaunchResult(forwarded);
          if (!assertCurrent) requireReadableSource();
          const meta = launchToolRun(startParams, ctx);
          const details = { ...meta, file_navigation: readRunFileNavigationForContext(meta, ctx) };
          return {
            content: [
              {
                type: "text" as const,
                text: ToolsResponse.compactAsyncRunStatus(details),
              },
            ],
            details,
          };
        }
        const current = ModelContext.withCurrentModelValues({}, ctx);
        const output = { createToolOutputDirectory: ctx.createToolOutputDirectory };
        const inheriting: typeof execute = (command, args, options) =>
          execute(command, RecipesContext.inheritPiModelArgs(command, args, current), { ...options, ...output });
        if (isRecipe && recipeTemplate) {
          return await Execution.executeRegisteredTool(
            { ...cfg, template: recipeTemplate },
            resolveRecipeToolValues(
              cfg,
              params as Record<string, unknown>,
              ctx,
            ),
            inheriting,
            ctx.cwd,
            signal,
            output,
          );
        }
        return await Execution.executeRegisteredTool(
          cfg,
          Schema.normalizeRuntimeValues(
            ModelContext.withCurrentModelValues(
              params as Record<string, unknown>,
              ctx,
            ),
            cfg.argTypes,
          ),
          inheriting,
          ctx.cwd,
          signal,
          output,
        );
      } catch (error) {
        // Dispatch entry is not effect/closure proof; matching error text cannot justify argument repair or retry.
        if (dispatchEntered) throw error;
        throw formatRuntimeToolArgumentError(
          cfg,
          error,
          required,
          isAsyncRecipe && !isSingletonRecipe,
        );
      }
    },
  };
}
