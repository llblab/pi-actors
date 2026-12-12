/**
 * Public actors_tool_register behavior
 * Zones: runtime tool registration, tool registry mutation, actors_tool_register schema
 * Owns the public actors_tool_register definition that persists local agent capabilities
 */

import * as Prompts from "./prompts.ts";
import * as Registry from "./registry.ts";
import { readCoreToolRecipe } from "./recipes-references.ts";
import * as Schema from "./schema.ts";
export type RegisterToolRuntimeDeps<TContext> =
  Registry.RegisterToolRuntimeDeps<TContext>;

const stringSchema = Schema.stringSchema;
const booleanSchema = Schema.booleanSchema;
const nullSchema = Schema.nullSchema;
const arraySchema = Schema.arraySchema;
const unionSchema = Schema.unionSchema;
const objectSchema = Schema.objectSchema;
const looseObjectSchema = Schema.looseObjectSchema;

export function createRegisterToolDefinition<TContext>(
  deps: RegisterToolRuntimeDeps<TContext>,
) {
  return {
    ...readCoreToolRecipe("register"),
    label: "Register Tool",
    promptSnippet: Prompts.REGISTER_TOOL_PROMPT_SNIPPET,
    promptGuidelines: Prompts.REGISTER_TOOL_GUIDELINES,
    parameters: objectSchema(
      {
        args: stringSchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.args),
        async: booleanSchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.async),
        description: stringSchema(
          Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.description,
        ),
        defaults: looseObjectSchema(
          Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.defaults,
        ),
        disabled: booleanSchema(
          Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.disabled,
        ),
        draft: stringSchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.draft),
        from: stringSchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.from),
        imports: looseObjectSchema(
          Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.imports,
        ),
        name: stringSchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.name),
        template: unionSchema([
          stringSchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.template),
          looseObjectSchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.template),
          arraySchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.templateArray),
          nullSchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.templateNull),
        ]),
        update: booleanSchema(Prompts.REGISTER_TOOL_PARAM_DESCRIPTIONS.update),
      },
      [],
    ),
    execute: async (
      _toolCallId: string,
      params: unknown,
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: TContext,
    ) => Registry.executeRegisterTool(params, ctx, deps),
  };
}
