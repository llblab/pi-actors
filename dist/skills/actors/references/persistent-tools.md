# Persistent Tools

Use a persistent tool when the agent should call a trusted capability by name across turns or sessions. Use `actors_spawn` instead for one-off command execution. [Install Notify](../SKILL.md#install-notify) by direct delegation only. Calling the installed tool requests a self-prompt without launching a Run.

## Select the capability, not the execution mode

Both sync and async Recipes can be tools. Sync invocation awaits the result; async invocation returns a launch receipt and the eventual result arrives separately. Neither synchrony nor a model-backed implementation establishes usefulness. A subagent-backed tool launches a capability, not a saved live subagent. Synchronous tools execute inline; non-singleton async calls launch Run executions, while singleton attachment follows its existing compatibility contract. Existing explicit `actors_tool_register` works for both modes.

Prefer a stable purpose/name, caller-owned parameterized inputs, a clear result/acceptance boundary, understood effects and failure/cancellation limits, and meaningful leverage over existing tools or one-off `actors_spawn`. Do not register every transient mission or a generic arbitrary-prompt alias merely to add a name. A successful registration is not permission for new effects, and a launch receipt is not successful task completion.

See [where Recipes live](../SKILL.md#where-recipes-live) for the discovery and draft rules. Skill Recipes do not become tools by themselves: register one when you want to call it by name.

## Names and ownership

Name new exposed tools under the functional owner, for example `audio_transcribe` or `repo_check`. Preserve already persisted names instead of silently prefixing them. The namespace is a caller naming rule, not a Recipe field or identity migration. A normalized collision against any foreign host tool, even an inactive one, refuses exposure/update; `update=true` never authorizes a foreign overwrite. Stop rather than choosing a misleading generic alias to bypass that refusal.

## Choose one source mode

```text
Maintained or explicit-file Recipe
→ actors_tool_register from=<skill>/<recipe|path.json|path.md>

Trusted command template (with optional `imports` map for multi-node composition)
→ actors_tool_register template="..." [imports={...}]

Reviewed captured draft
→ actors_tool_register draft=<draft-path>
```

Do not mix source modes.

## Specialize a maintained Recipe

```text
actors_tool_register
  name=music_player
  from=music-player/playback
  defaults={"source":"~/Music/1MIX"}
```

`from` means logical direct delegation. The source remains authoritative for async behavior, caller args and types, source defaults, artifacts, Control, and runtime-owned origins. The persistent user Recipe stores only the compact specialization; do not copy inherited fields.

Resolution uses Pi's authoritative active-session Skill snapshot across every Skill location Pi admits. Registration resolves and validates the maintained source, persists only its logical `<skill>/<recipe>` reference plus caller specialization, and projects the already-resolved effective contract into the runtime tool. Never replace this composition with a copied Recipe, absolute helper path, symlink, or ambient runtime re-resolution.

Use `description` to narrow agent-facing intent when useful. Every supplied default must name a caller-owned source arg and satisfy its type or enum. Never default runtime-owned origins.

## Prove registration

When tool exposure was requested, read registration as a state transition, not one success word:

```text
resolved
→ validated
→ persisted
→ registry_active
→ host_registered
→ active_tool
→ callable_now
```

When `callable_now` is true, call the generated tool itself and check `launch_kind: "tool"` when it matters where the call came from. When it is false, stop at the reported activation boundary and fix the cause named in the receipt. Running the Recipe with `actors_spawn` is not an activation test or a substitute for the tool call.

## Command templates and composite imports

Use `template` only for a trusted command definition or a multi-branch/multi-step composition, not to make the agent guess whether a string is command text or single-Recipe delegation. Supply `imports: { alias: "<skill>/<recipe>" | "user/<recipe>" | "./path.json" | { from, fallback?, defaults?, values? } }` alongside `template` to compose maintained building blocks without copying their internals (mutually exclusive with `from` and `draft`); `imports` persists verbatim in the saved Recipe JSON. Give raw command tools an agent-facing description and declare or infer only caller-owned args. Use a Recipe file when reusable composition or lifecycle policy is needed.

## Updates and deletion

Use `update=true` only for an intentional replacement. Preserve the existing capability when candidate resolution, validation, persistence, or activation fails. Use the compact deletion form documented by the live `actors_tool_register` schema; do not create a second deletion mechanism.

## Disable and re-enable

`disabled=true` with `update=true` keeps the persisted Recipe file and removes the tool from the active registry: the receipt reports `callable_now: false`, and `actors_spawn` then refuses the disabled Recipe at admission. Re-enable with `disabled=false, update=true`; the persisted file drops its `disabled` field and re-enters the normal admission and activation path with rollback on failure. A Recipe registered with `disabled: true` (new name, or with `from`/`template`/`draft`) persists without activation. Do not edit the Recipe file by hand to toggle this.

## Description becomes the tool snippet

The registered tool's `description` is projected into Pi's tool list for the calling model; write it as concise agent-facing intent, not as a log. Without one, a generic recipe/command-template snippet is used.

## Stop rules

Stop rather than:

- copying source Recipe args, defaults, artifacts, Control, or helper command;
- invoking a Skill helper by installation path;
- using `actors_spawn` and claiming the tool was called;
- treating persistence as callability;
- adding shell evaluation or backgrounding to bypass registration;
- editing an unrelated rejected Skill component unless that repair is explicitly requested.
