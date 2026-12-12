# Recipes

A Recipe is a reusable executable definition. Address a maintained component as `<active-skill>/<direct-filename-stem>` or use an explicit `.json` / `.md` path. Recipe files do not declare their own top-level `name`.

## Write and prove a Recipe

These steps apply to command Recipes. A `template.native` selector is a standalone operation, not a command, import or Run. Use `actors_tool_register`, `actors_spawn`, `actors_inspect` and `actors_control_apply` directly; their package Recipes are protected. [Notify](../SKILL.md#install-notify) is the user-specializable exception: delegate with `from=actors/notify`.

1. Name the reusable outcome and its caller inputs. Put the definition in an explicit project file while testing; move it into the owning Skill's `recipes/` only if the Skill should ship it. A JSON Recipe holds the definition directly. A Markdown Recipe can put fields in YAML frontmatter and the command in a `template` fence.
2. Give it a short `description`, typed `args` such as `text:string` and `report:path`, and `defaults` only for declared inputs. Use placeholders for values, not shell interpolation: commands run without a shell. Start with one command; use an ordered array for a pipeline and named imports for maintained steps. Use `{skill_dir}` for a helper shipped by the owning Skill, not an installed absolute path.
3. Choose the execution boundary. `actors_spawn` runs either kind as a Run. Set `async: true` when a future registered tool needs to return a Run receipt rather than wait inline. Declare `artifacts` only for files the workload is meant to write; a declaration alone does not create one. Give outputs their own path, not a runtime record such as `steps.json`, `endpoint.json`, `controls.jsonl` or `launch-request-<digest>.json` at the Run root.
4. To check a definition without executing its workload, use `actors_spawn recipe=actors/recipe-validate values={"target":"./example.json"}`. Check the report for the intended file.
5. Spawn the explicit file with small inputs and a disposable output path. Read the completion, then verify the artifact or refusal you expected. A validation pass alone does not execute the workload. Register or publish only if requested.

## Actor profile metadata

A Recipe or template node may declare a non-executing `profile` block (`kind`, `harness`, `binary`, `harness_version`, `model`, `reasoning`, `capabilities`, `isolation`, `auth_mode`, `check_command`, `supports_tools_allowlist`) as machine-readable actor provenance for inspection and risk labeling; the runtime never executes it. An `external_harness` profile must declare an explicit `timeout` on its node or an enclosing node, allows `auth_mode: "native"` only, and adds `risk.network` / `risk.external_side_effect` labels to the Recipe. Imported harness primitives deep-merge their base `profile` with caller branch overrides and resolve `{placeholder}` fields against bound values. When a profile declares `supports_tools_allowlist: false`, passing a non-empty `tools` allowlist fails closed at admission and execution. `actors_inspect` and Skill Recipe QA project it read-only under the existing privacy rules.

## Execution context and dispatch

A command-template node may also declare:

- `cwd` — working directory for that command, placeholder-expanded; a relative value resolves against the launch cwd, and a missing or non-directory target fails closed. Needed for harnesses without a working-directory flag and for parallel write isolation.
- `stdin` — UTF-8 text template fed to the command's stdin, for example `"{prompt}"`. Without it, a leaf still ignores stdin and sequence piping is unchanged. Use it when a prompt is too large for argv limits or the tool reads stdin natively.
- `env` — child-environment overlay. A string sets a placeholder-expanded variable; `null` unsets an inherited one, which is how ambient provider API keys are removed so only native auth can answer. The runtime's own `PI_ACTORS_DELIVERY_*` lineage is immutable: admission rejects setting or unsetting it, and the runner re-applies it last.
- `when` — run or skip the node. A placeholder is truthy/falsy, or compare exactly: `"profile == agy-high"`, `"{profile} != pi"`, with optional single or double quotes on the right literal. A skipped step emits no command and does not hand later steps an empty stdin.
- `result_extract` — select the Run's final answer: `from: "stdout" | "file"` (`path` required for `file`), `format: "text" | "json"`, `text_path` as a dot path, and optional `status_path` + `ok_values` and/or `error_path`. The extracted text is published as the Run output with `actor_response` basis while raw step output stays in its own capture. A missing file, invalid JSON, missing string field, or error/non-OK status fails the Run instead of publishing a partial answer.

QA rejects unknown Recipe or node keys, so a misspelled declaration fails instead of silently doing nothing.

- `pipeline_prompt` — opt into appending pipeline data to `stdin: "{prompt}"` or one literal `{prompt}` argv slot with `"stdin"` or `"argv"` respectively. Ordinary stdin replacement is unchanged.
- `accept_output` — `review_evidence` and `preflight` check the first nonblank answer line after extraction, not the envelope.
- A parallel node can bind one child argument per item with `repeat: { profile: "profiles", model: "models" }`. Declare both sources as arrays with empty defaults and pass exactly one nonempty list.

## Direct delegation

Use direct delegation when the root remains fundamentally the same capability under a different persistent name, description, or caller default:

```text
music-player/playback
→ music_player with a default source
```

For agent-facing persistent specialization, use:

```text
actors_tool_register from=music-player/playback name=music_player defaults={"source":"~/Music/1MIX"}
```

The delegated root inherits async behavior, args and types, defaults, artifacts, Control, and runtime-owned origins. Do not copy those fields into the wrapper.

## Named import composition

Use imports when authoring a graph with reusable named steps. In a sequence, a step can read the preceding step's output on stdin. The Run can also pass evidence references with that text. Save this example as `save-message.json` in a scratch directory; it needs Node.js and the active `actors` Skill but no model call.

```json
{
  "description": "Save a message and its Run evidence reference to a new file",
  "async": true,
  "imports": { "save": "actors/file-write" },
  "args": ["text:string", "report:path"],
  "defaults": { "text": "Hello from a Recipe." },
  "artifacts": { "report": "{report}" },
  "template": [
    "node -e \"process.stdout.write(process.argv[1])\" {text}",
    { "name": "save", "failure": "root", "values": { "path": "{report}" } }
  ]
}
```

```text
actors_spawn recipe=./save-message.json values={"report":"./message.txt"}
```

Wait for successful completion and check `message.txt` for `Hello from a Recipe.` followed by a line starting with `ACTOR_EVIDENCE_REF:` naming the source step in this Run's `steps.json`. A second call with the same path must fail without replacing the file: `failure: "root"` makes this required step's refusal fail the whole Run.

`actors/file-write` writes its stdin as received, in `create` (default; fails if the file exists), `overwrite` or `append` mode, creates parent directories and prints the path and byte count, which becomes the Run's output. Use it for a file that must live at your path or outlast the Run; every Run already keeps its own output.

Imports are local definitions inside one execution graph. Targets may use `<skill>/<recipe>`, explicit `.json`/`.md` paths, or `user/<stem>` (resolving `<recipeRoot>/<stem>.json` with an optional explicit `fallback` used only when the user file is absent; `disabled: true`, invalid files, and cycles always fail closed). An imported child does not automatically make its Control contract the root Run's Control contract. Do not use imports merely to wrap one Recipe with defaults.

## Caller and runtime ownership

Callers provide only the effective public args. The runtime owns Recipe/Skill location, Run state, Trace, generation, owner/session, and related execution origins. Never declare, default, or override runtime-owned inputs.

Default every `model` and `thinking` argument to `{current_model}` and `{current_thinking}` so a launch uses the coordinator's own unless told otherwise; a `pi -p` command that names neither gets them too. Implicit flags are added per command, including print input from `@file` or stdin, and need not appear in the launch receipt. For a plain print command whose inherited settings should be visible in the receipt, declare them with `--model {current_model} --thinking {current_thinking}`. Keep mission, concurrency, quorum, and timeout caller-owned unless the capability Skill documents stable policy.

A word that expands to empty is omitted from argv, even when quoted. Put optional positional values last or give them nonempty defaults. Use `{all?--all:}` for a standalone optional flag; `--name {value}` leaves `--name` behind if `value` is empty.

For a long-lived helper that consumes Controls, use [controlled-service authoring](./services.md). Omit Control for one-shot Runs.

For Run diagnostics, use the maintained `actors/run-summary`, `actors/run-state-files`, or `actors/run-ops-snapshot` Recipe. Pass the intended `state_root` when not using the Recipe default. For the two reports, this is the **parent of session directories**: they select `<state_root>/<session>/<run>/run.json`, not root-level or pre-session records. These reports cover the supplied tree, not the current Pi session; supplying a session directory does not change their two-level selection. The default names `~/.pi/agent/tmp/pi-actors`, not a host-selected custom root. `run-state-files` is a recursive filename search, not an ownership check; supply an absolute `state_root` rather than relying on shell expansion. For same-session evidence, use `actors_inspect` and ordinary file reads. In `run-ops-snapshot`, use an exact `<session>/<run>` label or a unique bare name from that report. `trace_unavailable` means the report could not select a row, not that the Trace was empty or the Run does not exist. A selector is not a Trace file path. Treat report recommendations as observations from that tree: `running-stale` means an old selected timestamp with reported running status, not confirmed activity, stale Control, or permission to act. Recheck the exact owned Run with `actors_inspect` before using a recommendation.

## Resolution behavior

Exact resolution uses the current immutable session Skill context. An invalid unrelated component never blocks an exact valid identity. A disabled, missing, ambiguous, or changed target fails closed without ambient fallback.

If direct spawn and persistent admission disagree for the same identity, stop and diagnose. Do not switch to an absolute helper path, copy the source contract, or execute the helper directly.
