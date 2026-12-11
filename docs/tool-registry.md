# Tool Registry

`pi-actors` persists trusted local capabilities as Recipe files under:

```text
~/.pi/agent/recipes/*.json
```

Each valid Recipe admitted against the current session context can become an agent-callable tool. `actors_tool_register` creates, updates, promotes, or deletes these files through fenced mutation paths and reports the resulting activation state.

## Public names and compatible dispatch

The advertised tools are `actors_tool_register`, `actors_spawn`, `actors_control_apply`, and `actors_inspect`. Explicit old `register_tool` / `spawn` / `message` / `inspect` calls dispatch through the same schemas and executors. Legacy entries are deferred and active for saved native calls, with their declarations hidden through Pi's loadout hook; normal callable listings omit deferred entries, while explicit search and host registered/active inventories can still expose compatibility metadata. A deliberately restricted host loadout/permission policy remains authoritative. No saved definition, call, Recipe filename/logical reference, launch kind or completion packet is rewritten. An already loaded host is not automatically reloaded.

New configurable tools use their functional owner's namespace in snake_case, for example `audio_transcribe`, `music_player`, or `repo_check`. This agent-facing naming guidance is not runtime ownership inference and does not impose a new Recipe field or reject/migrate legacy unprefixed names. Runtime admission refuses normalized collisions against all foreign host tools, including inactive tools; `update=true` does not override foreign ownership. Discovery leaves a colliding persisted Recipe intact but does not admit its exposure or report the foreign tool as that Recipe's callable activation.

Control applies Run/runtime actions, not agent chat. All existing envelopes, activation proof and Run semantics remain unchanged.

## Registration

Register a command template:

```text
actors_tool_register name=repo_check template="make check" description="Run repository checks"
```

Specialize a maintained Recipe without copying its contract:

```text
actors_tool_register name=music_player from=music-player/playback defaults={"source":"~/Music/1MIX"}
```

`from`, `template`, and `draft` are distinct source modes. `from` accepts exact `<skill>/<recipe>` identity or an explicit `.json` / `.md` path and inherits async behavior, args/types, source defaults, artifacts, Control, and runtime-owned origins. `defaults` may set only effective caller-owned args and must satisfy their types. `template` is only for trusted command definitions; specialization accepts caller `defaults`, while authored composition values belong in a Recipe file.

Promote an immutable captured draft only with its draft path and explicit target name:

```text
actors_tool_register name=repo_check draft=~/.pi/agent/recipes/drafts/<captured-recipe>.json
```

Delete a persisted definition through the same fenced mutation path:

```text
actors_tool_register name=repo_check template=null
```

An empty `template` string is the equivalent deletion form. Do not delete registry files manually. Host-visible dynamic definitions may remain visible until reload because Pi cannot unregister them, but extension-local lookup rejects the deleted definition immediately. The runtime retains its observed host-declaration name/source-path provenance separately from active Recipe membership, allowing same-name recreation or restoration after temporary discovery loss. A different source-path replacement or normalized foreign name still blocks exposure, even inactive; namespacing is not ownership proof. This host metadata check cannot distinguish replacements with identical name/source metadata. `update=true` permits replacing an existing Recipe, never a foreign host tool. Invalid content fails before active mutation.

Disable and re-enable a persisted definition without deleting it:

```text
actors_tool_register name=repo_check update=true disabled=true
actors_tool_register name=repo_check update=true disabled=false
```

A disabled Recipe stays persisted, leaves the active tool set, and refuses `actors_spawn`. The toggle keeps the same locking, rollback and receipt semantics as any other update; do not edit the file by hand.

A registered Recipe with an authored `description` projects that description into the host tool context as its `promptSnippet`, condensed to one line. Only when the description is absent or empty does the generic `Start async template recipe: <name>` form appear. This is presentation of the Recipe's own description, not a second registry or extra authority.

## Bundled Skill bootstrap

When the `swarm` Skill is active and `~/.pi/agent/recipes/subagent.json` does not exist, extension initialization seeds it as `{ "template": "swarm/subagent" }` through the same locked admission path as a manual registration. The seeded file then behaves like any other user Recipe: it resolves the bundled component by logical Skill identity, never by a filesystem path, and becomes the callable `subagent` tool for that session.

The seed never overwrites an existing file — a customized, disabled or externally enrolled one stays untouched — and it skips the name when a host tool already claims it or the `swarm` Skill is inactive. There is no second registry entry and no hidden state: deleting the file re-seeds the starter at the next session start, so `disabled: true` is the durable off switch. Enrolling additional profiles into that file belongs to the `swarm` Skill.

Ordinary tool registration resolves the effective delegated contract before persistence, then reports logical `source`, effective `required_args` / `optional_args`, and distinct `persisted`, `registry_active`, `host_registered`, `active_tool`, and `callable_now` states. A callable result points to the actual generated tool as the next action. An uncallable result names its `activation_boundary` and does not suggest spawn as a substitute. Treat the tool as callable in the current session only when `callable_now` is true; persistence alone is not activation proof. Ordinary tool-registration results omit raw persisted paths and executable template/config payloads; retained receipts deliberately return the reusable file path, never an executable body.

## Resolution

User Recipes are the only file-discovered tool source. Invalid or disabled user entries fail closed. Active Skill Recipes remain exact components outside tool discovery. Spawn, registration, registry admission, schema derivation, and live inspection resolve against one immutable session context containing the current working directory and active Skills. Runtime reload watches the user Recipe root using that current context and converges after atomic changes; stale watcher generations cannot replace current registration state.

Skill component resolution is fail-soft: an exact valid identity resolves even when an unrelated component is invalid, and a failing resolution states why.

The registration receipt reports whether the tool is callable and at which boundary it stopped, and a failing call states its reason. There is no separate registry inspection tool.

`actors_spawn recipe=<name>` executes a Recipe. Its structured details retain `launch_kind: "spawn"`, which the compact receipt does not repeat. This does not prove that a registered tool was exposed or invoked. Registered-tool execution still reports `launch_kind: "tool"` in the compact receipt.

Async registered tools add runtime-owned optional invocation parameters after resolving the Recipe contract:

| Parameter | Availability | Purpose |
| --- | --- | --- |
| `run_id` | non-singleton async tools | Overrides the generated logical Run id for this invocation |
| `transport_context` | all async tools | Preserves an originating transport route for detached terminal follow-up |

These parameters are not Recipe-authored args. Singleton tools do not expose `run_id` because their canonical Run identity is owned by the Skill Recipe.

## Specializing Existing Recipes

Use `actors_tool_register from=<skill>/<recipe> defaults={...}` for one maintained capability under a persistent name or narrower defaults. Pi supplies one authoritative active-session Skill snapshot across global, project, package, settings, CLI, and extension-contributed locations. Registration resolves the source from that snapshot, stores only the logical direct-delegation reference plus caller specialization, and activates the tool from the already-resolved effective contract without ambient re-resolution. It does not copy async, args/types, Control, artifacts, helpers, or runtime-owned `{recipe_dir}`/`{skill_dir}`; symlinks and absolute helper paths are not substitutes. Named imports remain for multi-node Recipe composition, not one-source specialization. Skill Recipes remain components and are never exposed merely because their Skill is active. Install only specific capabilities.

## Safety

- Built-in/core names cannot be shadowed.
- Extension-authored mutation uses canonical per-path locks and atomic writes.
- Symlink substitution and paths outside trusted roots fail closed.
- Registry output stays bounded and redacted.
- Host registrations may remain visible because Pi cannot unregister dynamic definitions, but extension-local lookup consults the current active registry before execution.

## Related

- [Template Recipes](./template-recipes.md)
- [Recipe library](./recipe-library.md)
- [Runs](./async-runs.md)
- [Subagent and Swarm Composition](./subagent-composition.md)
