# Template Recipe Standard

A Recipe is a reusable definition with a file identity. Command Recipes add typed inputs, composition, optional detached execution, artifacts, Control and provenance to the portable [Command Template Standard](./command-templates.md). [Native Recipes](#native-operations) select a coordinator operation instead of a command.

## Mental Model

A command Recipe has three layers:

1. **Recipe contract**: identity, description, arguments, defaults, imports, lifecycle, artifacts, and Control.
2. **Command-template graph**: the executable string, sequence, parallel fanout, conditions, retry, and output behavior stored in `template`.
3. **Run projection**: detached process state, Trace, artifacts, inspection and optional Control when launched as a Run.

Use a Recipe when a command graph should be named, validated, reused, imported, registered as a tool, or launched as a Run. Use an inline command template when file identity and Recipe metadata add no value.

## File Formats

Recipes may be authored as JSON or Markdown. Both formats compile to the same Recipe contract.

### JSON

JSON is the most direct form for structured composition:

```json
{
  "description": "Review a repository and report findings",
  "args": ["repo:path", "model:string"],
  "defaults": { "model": "{current_model}" },
  "async": true,
  "template": "pi -p --model {model} Review the repository at {repo} and report findings."
}
```

For shell-free Windows child Pi execution, use the Node executable followed immediately by the current Pi SDK's resolved `dist/bundle/cli.js` (or unbundled `dist/cli.js`) as its first argument. This exact SDK CLI form retains managed session placement, prompt materialization, Recipe context and text-print response selection; JSON/RPC/interactive streams remain withheld. An arbitrary script named `cli.js` is not recognized, and `.cmd` wrappers are not implicitly executed through a shell.

### Markdown

Markdown uses YAML frontmatter for the Recipe contract and one executable fence for `template`:

````markdown
---
description: Summarize one file
args:
  - file:path
---

Human-facing notes may explain intent and usage.

```template
summarize {file}
```
````

Executable fences may be marked `template`, `command-template`, `json`, or `recipe`. Narrative Markdown outside the executable fence is advisory and is not executed.

Choose JSON for dense machine-oriented graphs. Choose Markdown when a short executable definition benefits from nearby human guidance.

## Identity and Placement

Recipe identity comes from its location and filename, never from a top-level `name` field.

| Placement | Identity | Typical use |
| --- | --- | --- |
| Direct file under an active Skill's `recipes/` directory | `<skill>/<filename-stem>` | Maintained Skill capability |
| Explicit `.json` or `.md` path | Resolved file path with filename-stem evidence | Local or project-specific composition |
| File under `~/.pi/agent/recipes` | Registered user tool identity | User-maintained reusable tool |

A Skill Recipe is one direct file under `<skill>/recipes/`. Nested files are not Skill components. The Skill name comes from its active `SKILL.md`; the Recipe stem comes from the direct filename.

A Recipe file must not declare top-level `name`. Within a command-template graph, a node-level `name` has a different purpose: it invokes an alias declared in `imports`.

## Recipe Field Reference

The following fields belong to the file-level Recipe contract. Unless noted otherwise, each field is optional.

Planned, not implemented: additional root Run policy fields are specified in [Run supervision and self-contained outcomes](./run-supervision.md#exact-launch-api). They are not supported fields in the current table below.

| Field | Type | Default | Contract |
| --- | --- | --- | --- |
| `description` | string | none | Human-facing purpose used by discovery and tool surfaces. Describe the outcome, not implementation history. |
| `disabled` | boolean | `false` | Prevents launch and import when `true`. Use it to make an authored Recipe intentionally unavailable without deleting the file. |
| `args` | string[] | inferred/untyped placeholders | Declares public inputs. Entries may be untyped (`input`), typed (`file:path`), enum-constrained (`mode:enum(check,fix)`), or include an inline default (`limit:int=10`). Names must be unique and agree with placeholder types. |
| `defaults` | object | `{}` | Supplies fallback values for declared inputs. A default may reference another placeholder and is resolved recursively with a depth bound. Every authored default must correspond to a declared argument. |
| `values` | object | `{}` | Binds composition values before executing the Recipe graph. Use for authored wiring between wrapper/import context and template nodes, not for caller-owned configuration. |
| `imports` | object | `{}` | Maps local aliases to other Recipes. Each value is a canonical Skill reference, explicit file path, or binding object with `from`, `defaults`, and/or `values`. Imports are resolved and validated before launch. |
| `template` | string, array or object | required | Command graph, direct delegation or static native selector. |
| `async` | boolean | `false` | Selects detached execution when called as a registered tool. See [execution modes](#async-runs-and-singleton-services). |
| `singleton` | boolean | `false` | Gives one async Skill Recipe a stable `run:<skill>` service slot. Valid only with `async: true`; at most one singleton Recipe may belong to a Skill. |
| `artifacts` | map of names to paths or descriptors | `{}` | Declares intended outputs; see [Artifacts](#artifacts) for observed and protected paths. |
| `control` | array | `[]` | Declare each actor-local action once as a name (unspecified input) or an object such as `{"action":"pause","input":"none"}` or `{"action":"seek","input":"required"}`. Names remain non-reserved lowercase ASCII, at most 64 characters. `none` requires omission; `required` requires non-null JSON (including `false` or `0`). The service still validates domain values. |
| `retire_when` | `"children_terminal"` | none | A new execution is refused when this legacy field is set; there is no automatic stop screen. Direct Recipe delegation still inherits the field; an ordinary import does not. |
| `actor_context` | boolean or `"off"` | enabled | Controls injection of Recipe composition context into compatible child-agent prompts. Use `false` or `"off"` only when a deliberately minimal child prompt is required. |

### Value Resolution

For a declared name, effective values resolve in this order:

```text
caller values
→ node/import/Recipe values
→ defaults
→ inline argument default
→ missing-value error
```

The selected value is then validated against its declared type or enum. Runtime-provided origin values such as `{recipe_dir}` and `{skill_dir}` are immutable and cannot be declared or overridden through `args`, `defaults`, or `values`.

## Command-Template Fields

A Recipe may place command-template execution fields beside `template`, and any object node inside the graph may use the same fields. Their execution semantics are defined by the [Command Template Standard](./command-templates.md).

| Field | Type | Default | Purpose |
| --- | --- | --- | --- |
| `label` | string | none | Human-readable node label for diagnostics and branch reports. |
| `parallel` | boolean | `false` | Runs an array node concurrently instead of sequentially. |
| `concurrency` | positive integer or placeholder | unlimited | Caps simultaneous children of a parallel node. |
| `min_successful` | non-negative integer or placeholder | none | Requires a minimum count of successful branches with non-empty stdout. |
| `when` | boolean or expression | `true` | Skips the node when its guard resolves false; exact `==` / `!=` comparisons are supported. |
| `timeout` | milliseconds or placeholder | `0` / unbounded | Terminates an execution attempt after a positive duration. |
| `delay` | milliseconds or placeholder | `0` | Waits before starting the node. |
| `retry` | positive integer or placeholder | `1` | Sets total attempts, including the first attempt. |
| `failure` | `continue`, `branch`, or `root` | `continue` | Selects how a node failure propagates through composition. |
| `recover` | command template | none | Runs cleanup between failed attempts; a recovery failure ends retry. |
| `repeat` | non-negative integer or expression | none | Repeats a node, exposing the current index to placeholders. |
| `accept_output` | supported semantic contract | none | Applies fail-closed semantic validation to otherwise successful stdout. |
| `output` | string selector | `stdout` | Selects the result channel returned by the graph. |
| `cwd` | path or placeholder | launch cwd | Working directory for the node; a relative value resolves against the launch cwd and a missing or non-directory target fails closed. |
| `stdin` | string | none | UTF-8 input template fed to the node's stdin. Omitted keeps implicit sequence piping and ignores stdin for a leaf. |
| `env` | map of string or `null` | `{}` | Child-environment overlay: a string sets, `null` unsets. Runtime lineage variables cannot be set or unset. |
| `result_extract` | extraction descriptor | none | Fail-closed selection of the final text result from `stdout` or a declared file; see [Result extraction](./command-templates.md#result-extraction). |
| `profile` | object | none | Non-executing actor provenance for inspection and risk labels; see [Actor profile metadata](#actor-profile-metadata). |

An unknown Recipe or node key is a validation error, so a misspelled field such as `working_dir` or `extract_result` fails instead of silently doing nothing.

### Actor Profile Metadata

A Recipe or node may carry a non-executing `profile` block (`kind`, `harness`, `binary`, `harness_version`, `model`, `reasoning`, `capabilities`, `isolation`, `auth_mode`, `check_command`). It is validated at admission, projected read-only by inspection, and never executed. An `external_harness` profile requires an explicit `timeout`, allows `auth_mode: "native"` only, and adds network / external-side-effect risk labels. See [external harness actors](./external-harness-actors.md).

Keep Recipe metadata at the file level and execution behavior near the node it controls. For object form, place `template` last so readers encounter contract and execution flags before executable content.

## Imports and Composition

Imports are local aliases within one resolved execution graph:

```json
{
  "description": "Review and format one report",
  "args": ["input:string", "profiles:array", "thinking:string"],
  "defaults": { "thinking": "{current_thinking}" },
  "imports": {
    "review": "swarm/quorum-review",
    "format": {
      "from": "../shared/report.md",
      "defaults": {
        "thinking": "{thinking}"
      }
    }
  },
  "template": [
    {
      "name": "review",
      "values": {
        "prompt": "{input}",
        "profiles": "{profiles}"
      }
    },
    {
      "name": "format",
      "values": {
        "input": "Use prior output"
      }
    }
  ]
}
```

### Accepted References

An import `from` value accepts exactly one of these forms:

| Form | Resolution |
| --- | --- |
| `<skill>/<recipe>` | One direct filename stem under the exact active Skill |
| `user/<stem>` | User Recipe root. An explicit `fallback` applies only when missing, never on a disabled or broken target. |
| `./file.json` or `../file.md` | Relative to the importing Recipe's directory |
| `/absolute/path/to/file.json` | Exact absolute file |

An entry Recipe path resolves from invocation `cwd`. A relative import resolves from the importing Recipe, not from invocation `cwd`. Bare ambient names and implicit fallback search are not part of the contract.

Duplicate active Skill names, duplicate JSON/Markdown stems, missing references, disabled targets, import cycles, and excessive import depth fail closed. A launched Run captures the resolved graph; later catalog changes affect future launches only.

### Import Bindings

A string import uses the target as authored:

```json
{ "review": "swarm/quorum-review" }
```

An object binding can supply alias-local defaults or values:

```json
{
  "review": {
    "from": "swarm/quorum-review",
    "defaults": { "merge_mode": "risk-first" },
    "values": { "profiles": "{profiles}" }
  }
}
```

Use `defaults` when callers may override the value. Use `values` for authored composition wiring subject to the normal resolution order.

### Direct Delegation

A Recipe may use another Recipe as its entire template. The delegated Recipe remains authoritative while the wrapper may narrow public arguments, defaults, or selected lifecycle metadata. Singleton Run and Recipe identities remain owned by the delegated singleton; wrappers cannot create alternate service identities.

## Native operations

A native selector occupies the entire root `template`. Its identifier is static, not a placeholder, path or extension hook. It selects a contract; it does not grant access. Do not mix selectors, supply a command alongside one, or place a native effect inside a command sequence, recovery step or named import. Native definitions are not Run targets.

- `register`, `spawn`, `inspect` and `control` are [protected package definitions](tool-registry.md#protected-core-recipes). Their only fields are a nonblank `description` and the selector. They cannot be registered, specialized, disabled or replaced through user Recipes. Use the existing canonical tool names.
- `notify` supports direct delegation through the user registry. Its input, timing and replacement rules are below.

## Native self-prompt

The root template `{"native":"notify"}` declares a registered-tool effect. Existing `{"notify":true}` templates resolve identically without rewriting user files. The [standard bootstrap](tool-registry.md#bundled-skill-bootstrap) exposes `actors/notify` as `actors_notify` by default when permitted. A separate direct specialization can set a different idle delay. Direct wrappers may specialize `description`, `disabled` and `defaults`. Define `delay` and any associated `args` on the native Recipe itself. No Run launch, named imports, child nodes, Control, files, shell expansion or background service. This does not change ordinary Run delivery or Trace attention.

- The tool requires an explicit nonblank `prompt` string before Pi coerces arguments. The string `"null"` is literal text; primitive null is rejected. See the [contentless continuation proposal](agent-experience.md#notify-host-requirements). It appends a visible custom message whose fixed `Self-prompt · not from the user · no new authority` label precedes the unchanged authored prompt; the content marks it as agent-originated context, not from the user and no new authority, never a user command, new permission or external notification. The custom type is `pi-actors-notify`; saved `pi-actors-self-prompt` messages keep their identity and remain recognized for wake correlation. No bracketed custom-type prefix is added to the visible text.
- `followUp` accepts immediately and waits for full settlement, then 3000–3600000 uninterrupted idle milliseconds (integer, default 3000). The receipt reports `delay_ms`. Renewed work resets the delay. `steer` uses the next eligible completed active turn boundary, ignores follow-up defaults and rejects an explicit delay. It never wakes an idle session.
- Use `delay` in milliseconds on the bundled tool. Migrate calls and saved defaults from `after_seconds: 60` to `delay: 60000`. The old field and mixed units are refused; invalid requests do not replace a pending message.
- Accept only during active coordinator work without pending input. One in-memory slot per session; a valid later request replaces it. Observed input or abort, scope loss, shutdown or reload discards pending work. A pending `steer` or `followUp` never yields to a blocked, conflicting or unknown completion batch or a completion flush merely deferred until idle; an actually delivered Run steer cancels it, an actually delivered Run completion cancels a pending `steer` and defers a pending `followUp` across that completion turn, starting its full idle delay at the next non-aborted settlement after the turn. A follow-up starts its countdown only on explicit `agent_settled.aborted === false` (Pi ≥1.1.0). Pi 1.0.x cannot distinguish a late abort from success, so it discards even accepted follow-ups at settlement. `steer` remains available for active work, not as a substitute for deferred delivery. An `accepted` receipt proves only that the slot was set, not presentation or eventual delivery. Do not retry an uncertain send. A completion settlement fault that cannot be recorded still throws the exact original error; the pending `followUp` keeps its slot without a countdown, emits one fixed pre-delivery diagnostic saying it waits for the next clean settlement, and never retries an unknown completion send.
- Native idle and pending checks cannot see a transport's private queue. In particular, `pi-telegram` activity callbacks are observations, not a reservation against new input between the check and delivery. Do not assume precedence over queued Telegram work or replace an existing scheduler on this evidence alone.

Like [command nodes](command-templates.md), notifications resolve a literal or bound duration. Only commands wait before starting. For a fixed minute with no public delay input:

```json
{"delay":60000,"template":{"native":"notify"}}
```

For a configurable minute, use a single numeric placeholder:

```json
{"args":["wait_ms:number=60000"],"delay":"{wait_ms}","template":{"native":"notify"}}
```

The caller's `wait_ms` overrides a wrapper default, then the Recipe default. Without a default, the binding is required for `followUp` only. No placeholders are expanded in `prompt`.

## Async Runs and Singleton Services

`actors_spawn` runs a command Recipe detached whether or not it declares `async: true`. That flag changes invocation of the Recipe as a registered tool: return a Run receipt instead of waiting for an inline result. A detached Run owns its state, output, Trace, and generation-bound terminal evidence.

A singleton Recipe additionally follows these rules:

- it must be a direct Recipe owned by one active Skill;
- it must declare `async: true`;
- one Skill may declare at most one singleton Recipe;
- its logical address is `run:<skill>`;
- a compatible repeated launch reuses the healthy active generation;
- conflicting Recipe identity, owner, startup values, or Control contract fails closed;
- terminal generations are never reused;
- singleton identity alone does not restore workload state after restart.

Use singleton only for a genuine long-lived Skill service. Ordinary jobs should remain non-singleton Runs.

## Control

Declare Control only when the launched process consumes actor-local input:

```json
{
  "description": "Run a controllable service",
  "async": true,
  "control": ["pause", "resume", "stop"],
  "template": "{skill_dir}/scripts/service.mjs --state-dir {state_dir}"
}
```

Control action names are lowercase ASCII, unique, non-reserved, and at most 64 characters. Serialized Control input is limited to 380 bytes so admitted wire records remain within 512 bytes on FIFO and named pipe transports.

Do not use Control as a general data channel. Large inputs belong in declared files or artifacts; outputs belong in Trace, artifacts, execution evidence, or the command result.

## Artifacts

Declare deterministic outputs by stable name:

```json
{
  "artifacts": {
    "report": "{state_dir}/report.md"
  },
  "template": "generate-report --output {state_dir}/report.md"
}
```

A declaration can be a path string or an object with `path` and optional `kind`, `media_type` and `required`. Declarations do not create files. The workload writes them and decides how to handle write failure. Paths expand placeholders but may not shadow [protected Run files](./run-record-and-completion.md#one-canonical-outcome). The Actor Inspector can check availability and size without hashing or opening an artifact body; a completion lists declarations without checking production. The public Run summary is not an artifact inventory.

## Runtime Origins

Every file-backed Recipe receives immutable `{recipe_dir}`, the directory containing the Recipe file. A Recipe directly owned by an active Skill also receives `{skill_dir}`, the directory containing that Skill's `SKILL.md`.

| Placeholder | Availability | Meaning |
| --- | --- | --- |
| `{recipe_dir}` | every file-backed Recipe | Stable origin for Recipe-relative helpers and assets |
| `{skill_dir}` | active Skill-owned Recipe only | Stable origin for Skill-owned helpers and assets |
| `{state_dir}` | async Run context | Generation-local durable Run state directory |
| `{current_model}` | when current Pi policy is available | Current model inherited as an explicit resolved value |
| `{current_thinking}` | when current Pi policy is available | Current thinking policy inherited as an explicit resolved value |

Origin and policy placeholders expand through templates, recursive defaults/values, imports, and artifacts where applicable. Resolution fails before launch when a required runtime value is unavailable.

Example policy inheritance:

```json
{
  "args": ["model:string", "thinking:string"],
  "defaults": {
    "model": "{current_model}",
    "thinking": "{current_thinking}"
  },
  "template": "pi -p inspect --model {model} --thinking {thinking}"
}
```

## Context and Provenance

A file-backed launch captures generation-local records for the entry Recipe and every resolved import. Records include role, filename stem, logical reference, Skill identity when applicable, and import alias ancestry.

Logical identities are exposed to Inspector and child-agent context. Machine-local physical paths remain local execution provenance and are not promoted into model-facing launch values.

`actor_context` controls only compatible child-prompt injection:

```json
{
  "actor_context": false,
  "template": "pi -p minimal-task"
}
```

Disabling injected context does not remove Run provenance or change the authored task prompt.

## Authoring Checklist

1. Choose a direct Skill identity or explicit file location.
2. When useful, add one outcome-oriented `description`; descriptions are optional.
3. Declare every public input in `args`, including types where useful.
4. Put overridable fallback configuration in `defaults`.
5. Add imports only when composition earns a stable local alias.
6. Keep execution flags on the node they govern.
7. Use `async` only when detached lifecycle or durable evidence is required.
8. Declare `control` only for actions the process actually consumes.
9. Declare deterministic artifact paths before writing them.
10. Validate exact references, portable paths, and platform assumptions.

## Validation

Validate one Recipe:

```bash
node skills/actors/scripts/validate-recipe.mjs path/to/recipe.json --qa
```

Validate all maintained Skill Recipes:

```bash
node skills/actors/scripts/validate-recipe.mjs skills --skills --qa --summary
```

Validation checks file size, filename identity, JSON/Markdown compilation, argument contracts, imports, cycles and depth, runtime origins, Control, artifacts, portable paths, helper targets, platform notes, and unknown Recipe or command-template keys. Recipe files larger than 1 MiB and import graphs deeper than 32 levels fail closed.

## Related

- [Command templates](./command-templates.md)
- [Runs](./async-runs.md)
- [Recipe library](./recipe-library.md)
- [Tool registry](./tool-registry.md)
