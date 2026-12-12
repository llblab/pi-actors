/**
 * Prompt and schema copy helpers
 * Zones: prompts, onboarding, tool schema copy
 * Owns LLM-facing descriptions, prompt snippets, guidelines, and parameter descriptions
 */

/** Advice for a known registration, never permission to invoke or re-register it. */
export function registrationNextActions(tool: string, callableNow: boolean): string[] {
  return [callableNow
    ? `If execution was requested, call tool ${tool}.`
    : `Check session activation for ${tool}; do not overwrite or spawn.`];
}

export const REGISTER_TOOL_DESCRIPTION =
  "List registered names with {} or register a persistent custom tool with name and one source: from, template or draft. " +
  "The list is not proof of callability. Registration reports activation separately.";

export const REGISTER_TOOL_PROMPT_SNIPPET =
  "List registered names with {} or persist Recipes, command templates or drafts as tools";

export const REGISTER_TOOL_GUIDELINES = [
  "Use actors_tool_register name=<tool> from=<skill>/<recipe> with optional defaults. Do not copy its contract.",
  "Use actors_tool_register template for trusted commands or composition with imports; draft for a reviewed capture.",
  "For requested tool exposure, check actors_tool_register callable_now. If false, diagnose activation; do not overwrite to test it.",
  "For actors_tool_register, update=true changes an existing definition; template=null or an empty string deletes it.",
];

export const ONBOARDING_SYSTEM_PROMPT = `pi-actors Skill routing:
- Treat active bundled Skills as the operating authority.
- For non-trivial pi-actors operation, diagnosis, or development, load and read the actors Skill first. Use actors_spawn, actors_tool_register, actors_inspect and actors_control_apply for new calls.
- For multiple actors or subagents, additionally read the swarm Skill. For capability-specific selection or constraints, read the owning capability Skill.
- actors owns generic mechanics; swarm owns multi-actor methodology. If a capability Skill conflicts with actors on mechanics, follow actors and report stale capability guidance.
- Keep a Skill Recipe distinct from a registered tool, a Recipe spawn distinct from registered-tool invocation, and persistence or registration as distinct from current callability.
- On failure or disagreement, preserve the logical Recipe identity, stop, and follow actors diagnosis; never bypass it with copied contracts, helper paths, shell evaluation, or background-process workarounds.
- README and docs are human-facing references, not the normal agent operating path. AGENTS, source, and tests are implementation protocol and evidence for development.`;

export const REGISTER_TOOL_PARAM_DESCRIPTIONS = {
  name: "Required for changes. Use owner-prefixed snake_case (e.g. audio_transcribe); keep existing names. Send {} to list names.",
  description:
    "Required for a new command template. Omit with from to inherit the Recipe description; updates keep the existing description unless replaced.",
  from:
    "Recipe to specialize by canonical <skill>/<recipe> identity or explicit .json/.md path. Inherits async, args/types, source defaults, artifacts, Control, and runtime origins.",
  imports:
    "Optional named Recipe import map ({ alias: '<skill>/<recipe>' | 'user/<recipe>' | explicit .json/.md path | { from, fallback?, defaults?, values? } }) for multi-node template composition. Valid only with template; do not combine with from or draft.",
  defaults:
    "Optional caller-owned defaults. Keys and values must satisfy the effective source or command-template argument contract.",
  draft:
    "Promote a captured draft Recipe path from ~/.pi/agent/recipes/drafts. This is a source mode; do not combine it with from or template.",
  async:
    "Set true for a co-located async template recipe. Omit for ordinary command templates or file-backed recipe references.",
  template:
    "Trusted command template with {arg} or {arg=default} placeholders. To specialize a Recipe, use from instead. Omitted updates keep the old template; empty string deletes the tool.",
  templateArray:
    "Sequential command-template composition array. Leaves may be strings or objects with template/defaults/timeout/retry/failure/recover.",
  templateNull: "Delete the tool when template is null.",
  args: "Optional comma-separated placeholder declarations. Usually omit because args are derived from template placeholders. Interactive shorthand defaults are accepted and normalized. Example: file,lang,mode=fast",
  update: "Set to true to overwrite an existing tool registration.",
  disabled:
    "Set true with update=true to disable a persisted tool without deleting its Recipe, or false with update=true to re-enable it.",
} as const;

export function formatRegisteredToolPromptSnippet(template: unknown): string {
  const rendered =
    typeof template === "string" ? template : JSON.stringify(template);
  return `Execute command template: ${rendered}`;
}

export function formatRecipeToolPromptSnippet(
  recipe: string,
  asyncRecipe: boolean,
): string {
  return asyncRecipe
    ? `Start async template recipe: ${recipe}`
    : `Execute template recipe: ${recipe}`;
}

/**
 * Authored Recipe description projected into Pi <tools>: one collapsed single-line
 * snippet bounded at 2048 characters, with the generic recipe/command-template
 * snippet only as fallback when the description is absent or whitespace-only.
 */
export function formatToolPromptSnippet(
  description: string | undefined,
  fallback: () => string,
): string {
  if (typeof description === "string") {
    const collapsed = description.replace(/\s+/gu, " ").trim();
    if (collapsed) {
      if (collapsed.length > 2048) {
        let cut = 2047;
        if (collapsed.charCodeAt(cut) >= 0xdc00 && collapsed.charCodeAt(cut) <= 0xdfff)
          cut -= 1;
        return collapsed.slice(0, cut) + "…";
      }
      return collapsed;
    }
  }
  return fallback();
}
