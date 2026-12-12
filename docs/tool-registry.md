# Tool Registry

`pi-actors` persists trusted local capabilities as Recipe files under:

```text
~/.pi/agent/recipes/*.json
```

Each valid Recipe admitted against the current session context can become an agent-callable tool. `actors_tool_register` creates, updates, promotes, or deletes these files through fenced mutation paths and reports the resulting activation state.

## Public names and compatible dispatch

The four core tools are `actors_tool_register`, `actors_spawn`, `actors_control_apply`, and `actors_inspect`. [Default Recipe tools](#bundled-skill-bootstrap) use the same registry as user specializations. Explicit old `register_tool` / `spawn` / `message` / `inspect` calls dispatch through the same schemas and executors. Legacy entries are deferred and active for saved native calls, with their declarations hidden through Pi's loadout hook; normal callable listings omit deferred entries, while explicit search and host registered/active inventories can still expose compatibility metadata. A deliberately restricted host loadout/permission policy remains authoritative. No saved definition, call, Recipe filename/logical reference, launch kind or completion packet is rewritten. An already loaded host is not automatically reloaded.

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

## Protected core Recipes

Before the first Skill snapshot, the extension reads four [native definitions](template-recipes.md#native-operations) from its own package, relative to the loaded module. In the source checkout this is `skills/actors/recipes/`; the compiled package uses `dist/skills/actors/recipes/`. No lookup in the working directory, active Skills or user registry substitutes for those files.

| Definition | Protected tool |
| --- | --- |
| `register.json` | `actors_tool_register` |
| `spawn.json` | `actors_spawn` |
| `control.json` | `actors_control_apply` |
| `inspect.json` | `actors_inspect` |

The resolver checks the selector against the expected operation and projects the protected name and authored description. Core and user tools share one session-bound host adapter, but protected schemas stay with their operation and are not inferred from command placeholders. The corresponding typed factory still owns its schema, executor, host hints and runtime checks. Bootstrap constructs the whole set before publishing any tools. A missing or mismatched package definition fails construction: repair the package, not the user registry. These definitions are not copied into user storage, do not appear in the user tool list and cannot be captured by a same-named Skill. Pi still controls exposure.

## Bundled Skill bootstrap

At `before_agent_start`, the extension uses the current active Skill snapshot to seed two ordinary user Recipes. It does not scan all Skill components for tools. The short list in `lib/runtime.ts` selects starters; it is not a second registry.

| Active Skill | File under `~/.pi/agent/recipes/` | Initial definition |
| --- | --- | --- |
| `swarm` | `subagent.json` | `{"template":"swarm/subagent"}` |
| `actors` | `actors_notify.json` | `{"template":"actors/notify"}` |

Each starter resolves independently. A missing or ambiguous source, a reserved or foreign tool name, or an existing same-stem JSON or Markdown file prevents seeding. Customized, disabled and invalid files stay untouched. Under the existing mutation lock, bootstrap validates the wrapper and publishes a complete file exclusively. Normal discovery, admission and host activation then apply. A starter does not run its workload or queue a message.

Use `actors_tool_register name=actors_notify update=true disabled=true` to keep Notify off. Deleting a starter is temporary: it can return at the next agent start. An inactive Skill leaves its wrapper on disk but cannot supply that capability. An existing alias is independent of the default name. Enrolling subagent profiles belongs to the `swarm` Skill.

### Choosing a binding

Separate the reusable interface from the operation it invokes. A default is justified when it gives agents a broadly useful capability with a stable contract, no effect at installation, and a user-owned off switch. Tools for a specific workflow stay in the owning Skill until selected. New defaults should delegate by logical identity rather than copying parameters or implementing a second execution path.

- **Register:** bootstrap `actors_tool_register` independently of user Recipes. Listing names and managing user definitions must not require a working Recipe for the registry itself. A Recipe that could replace its own recovery path would weaken that guarantee.
- **Spawn:** keep `actors_spawn` for one-off commands, drafts and Runs. For a reusable launcher, specialize an async Recipe. Both use the same launch and coordinator-forwarding paths; nesting a second spawn adds no execution capability.
- **Inspect:** keep `actors_inspect` for the current session’s checked inventory and exact-generation evidence. Use report Recipes for explicit file trees; those reports cannot establish live ownership. A narrower read-only projection is worth adding only for a repeated query that needs the same live evidence.
- **Control:** keep `actors_control_apply` for a declared action or kill against a live, owned generation. A default target or action can be overridden. It is not a permission boundary. A specialized control would need fixed bindings and fresh owner, generation and action checks at invocation.
- **Subagent and Notify:** the former composes command Recipes; the latter delegates a coordinator-only effect. Both share installation, specialization and activation. Only command graphs support imports, Run execution and Control. A self-prompt must not become an unattended side effect of a command graph.

### Registration receipts

When the Recipe omits `args`, registration and host exposure use the same inferred requirements. In `echo {file} {lang=ru}`, only `file` is required. If a second step also reads `{lang}` without a fallback, `lang` is required. The registry does not promote a step-local fallback to a global default or rewrite the saved Recipe.

Ordinary tool registration resolves the effective delegated contract before persistence, then reports logical `source`, effective `required_args` / `optional_args`, and distinct `persisted`, `registry_active`, `host_registered`, `active_tool`, and `callable_now` states. A callable result identifies the tool to use if execution was requested. An uncallable result names its `activation_boundary` and does not suggest spawn as a substitute. Treat the tool as callable in the current session only when `callable_now` is true; persistence alone is not activation proof. Ordinary tool-registration results omit raw persisted paths and executable template/config payloads; retained receipts deliberately return the reusable file path, never an executable body.

## Resolution

User Recipes are the only file-discovered tool source. Invalid or disabled user entries fail closed. Active Skill Recipes remain exact components outside tool discovery. Spawn, registration, registry admission, schema derivation, and live inspection resolve against one immutable session context containing the current working directory and active Skills. Runtime reload watches the user Recipe root using that current context and converges after atomic changes; stale watcher generations cannot replace current registration state.

A host declaration can outlive its binding. Before dispatch, a registered tool checks that its binding is current and active, then compares the effective Recipe under the invocation’s Skill snapshot with the registered contract. A changed or disabled definition is refused, not silently substituted. Re-registration and session replacement invalidate saved handlers even when the same definition returns. This check covers command execution, Run requests (including forwarding) and Notify; it does not cancel work already admitted or lock files against subsequent edits.

Skill component resolution is fail-soft: an exact valid identity resolves even when an unrelated component is invalid, and a failing resolution states why.

The registration receipt reports whether the tool is callable and at which boundary it stopped, and a failing call states its reason. There is no separate registry inspection tool.

`actors_spawn recipe=<skill>/<recipe>` executes a command Recipe. Its structured details retain `launch_kind: "spawn"`, which the compact receipt does not repeat. This does not prove that a registered tool was exposed or invoked. Runs launched by registered tools report `launch_kind: "tool"` in the compact receipt. Inline results and self-prompt acknowledgements are not Run receipts.

Async registered tools add runtime-owned optional invocation parameters after resolving the Recipe contract:

| Parameter | Availability | Purpose |
| --- | --- | --- |
| `run_id` | non-singleton async tools | Overrides the generated logical Run id for this invocation |
| `transport_context` | all async tools | Preserves an originating transport route for detached terminal follow-up |

These parameters are not Recipe-authored args. Singleton tools do not expose `run_id` because their canonical Run identity is owned by the Skill Recipe.

## Specializing Existing Recipes

Use `actors_tool_register name=<tool> from=<skill>/<recipe> defaults={...}` for one maintained capability under a persistent name or narrower defaults. Pi supplies one authoritative active-session Skill snapshot across global, project, package, settings, CLI, and extension-contributed locations. Registration resolves the source from that snapshot, stores only the logical direct-delegation reference plus caller specialization, and activates the tool from the already-resolved effective contract without ambient re-resolution. It does not copy async, args/types, Control, artifacts, helpers, or runtime-owned `{recipe_dir}`/`{skill_dir}`; symlinks and absolute helper paths are not substitutes. Named imports remain for multi-node Recipe composition, not one-source specialization. Skill Recipes remain components and are never exposed merely because their Skill is active. Install only specific capabilities.

### Specializing a read-only query

For `actors/jsonl-tail`, setting `file` through wrapper `defaults` or Recipe `values` makes it optional, not private. A caller can still choose another file. To expose only a line count on a registered command tool, keep the file inside the imported step:

```json
{
  "args": ["lines:int"],
  "imports": { "log": { "from": "actors/jsonl-tail", "values": { "file": "events.jsonl" } } },
  "template": [{ "name": "log" }]
}
```

The tool requires `lines` and rejects a caller-supplied `file` before dispatch, including on direct handler calls. The path is relative to the execution directory. This narrows one tool's inputs, not access to other tools, direct Recipe execution or the filesystem. It introduces no immutable-value syntax and grants no Control rights.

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
