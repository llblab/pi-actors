---
name: actors
description: Use for pi-actors operation, diagnosis, or development involving Recipes, persistent tool setup and activation, Notify self-prompts, Run launch and inspection, Trace, Control, or capability specialization.
---

# Actors

Four tools:

| Tool | Use |
| --- | --- |
| `actors_spawn` | Run a Recipe or an inline command template once |
| `actors_tool_register` | Keep a capability as a tool you can call by name |
| `actors_control_apply` | Send a declared action to a running Run, or `kill` it |
| `actors_inspect` | Look at one Run, or list this session's Runs |

Use these names for new calls. The old `register_tool`, `spawn`, `message`, and `inspect` names only dispatch saved calls.

## The normal flow

```text
launch → the result arrives on its own → act on it
```

Do not poll. After a launch, finish what you can and wait: a completed Run reports back, at the next step boundary while Pi is busy or as a follow-up when idle. Open `actors_inspect` only when something failed, a Run raised attention, a Run seems overdue, or the user asks.

```text
actors_inspect run=<name>
actors_inspect
```

The first returns one generation's summary: status, recent events, available actions and checked file paths, including the Recipe file or current editable draft when available. The second lists Runs with their state. For anything deeper, read the listed files with ordinary file tools.

## Where Recipes live

| Recipe | What it is |
| --- | --- |
| In a Skill, named `<skill>/<recipe>` | A part of that Skill, run by name |
| A valid Recipe file directly in `~/.pi/agent/recipes/` | A persistent tool, named by its filename |
| A file in its `drafts/` folder | A draft, not yet a tool |
| Written on the fly | Passed straight to spawn as `template` |

An inline spawn saves its template in `drafts/` and reports `draft_recipe`. An explicit `as=run:<name>` can replace `<name>.json` in `drafts/` on a new launch if that file records the same exact Run name. If a legacy file or another spelling occupies the path, keep it and choose a different name. Automatic Run names always take a free draft filename. This never updates an existing tool. To make a reviewed draft a tool, pass that path to `actors_tool_register name=<tool> draft=<draft-path>`. Registration writes a new file directly in `recipes/` and leaves the draft alone. There is no separate `tools/` directory or third class of saved Recipes. Check `callable_now` before calling the new tool.

## Choose the operation

```text
Install a one-shot self-prompt tool
→ see “Install Notify” below; never spawn actors/notify

Run a command Recipe once
→ actors_spawn recipe=<skill>/<recipe>

Run something new once
→ actors_spawn template="..."

Make a maintained capability a persistent tool
→ actors_tool_register from=<skill>/<recipe>

Keep the same capability with narrower defaults
→ actors_tool_register from=<skill>/<recipe> defaults={...}

Register a trusted command or compose named Recipe steps
→ actors_tool_register template="..." or template=[...] imports={...}

Promote a reviewed draft
→ actors_tool_register draft=<draft-path>

Write or compose a reusable capability
→ see Recipes; for a controlled service, also see Services

Coordinate several independent actors or subagents
→ also read the swarm Skill

Configure subagent profiles or enroll an external CLI harness
→ read the swarm Skill

Choose capability-specific behavior
→ read the owning capability Skill
```

Detail, only when the operation needs it: [persistent tools](./references/persistent-tools.md), [Recipes](./references/recipes.md), [services](./references/services.md), [Runs](./references/runs.md), [diagnostics](./references/diagnostics.md).

## Core distinctions

```text
Skill Recipe ≠ registered tool
spawn ≠ registered-tool invocation
persisted ≠ callable
direct delegation ≠ named import composition
Run Control ≠ actor chat
```

Sync/async is an execution contract, not a usefulness or tool-exposure rule. A subagent-backed tool is a capability launcher, not a persisted live subagent.

## Persistent capability workflow

To make `music-player/playback` callable as `music_player` with a default source:

```text
actors_tool_register
  name=music_player
  from=music-player/playback
  defaults={"source":"~/Music/1MIX"}
```

Then:

1. The receipt must say the tool is callable (`callable_now: true`). If not, stop at the reported boundary and fix the source; do not substitute a spawn.
2. Call `music_player` itself. A spawn is not a tool call; a real call reports `launch_kind: "tool"`.

Name a tool after what owns the behavior (`audio_transcribe`, `repo_check`). Keep existing names. A name already used by another tool is refused, and `update=true` does not override it.

## Install Notify

`actors/notify` is a maintained Skill Recipe, not a built-in tool. Reuse an active installation. To install it on request, make sure the `actors` Skill is active and call:

```text
actors_tool_register name=actors_notify from=actors/notify
```

This creates the user Recipe `~/.pi/agent/recipes/actors_notify.json`:

```json
{"template":"actors/notify"}
```

The filename gives the tool its name (`actors_notify`). Its `template` delegates to the Skill Recipe, which owns the inputs and delivery behavior. To set a one-minute default at installation, add `defaults={"delay":60000}` to the same registration. Only that override is added to the file. Do not copy the source, use named imports or spawn a Run.

Check `callable_now: true` before using `actors_notify`. If false, stop at the reported activation boundary. Installation does not schedule a message.

### Request one visible self-prompt

Call the installed tool with literal `prompt` text for this coordinator. `followUp` waits for settlement, then uninterrupted idle time (`delay` in milliseconds, 3000–3600000, normally 3000). Check `delay_ms` in the receipt. For `steer`, omit the delay: it targets the next eligible active boundary.

A new accepted request replaces the pending one. Input or shutdown cancels it. Acceptance does not prove delivery, permit replay or authorize new work. Do not rely on precedence over a transport’s private queue.

## Run workflow

1. Spawn with the exact Recipe name and the values you own. Only a coordinator session launches: see [launches from inside an Actor](#launches-from-inside-an-actor).
2. Keep the returned Run name. Names are `<recipe>-<number>` unless `as` asks for an exact one, and an exact name works once per session.
3. Wait for the result.
4. Send `actors_control_apply target=run:<name> action=<action>` only for an action that Run declares. `action=kill` stops it. Queued or delivered does not mean handled.
5. Prove completion from the result and the declared files, not from a launch receipt.

Quitting, reloading or replacing the session stops this session's Runs. See [retention](./references/runs.md#retention) before relying on Run files long-term.

The Pi starter inherits coordinator policy. For enrolled profiles use the `swarm` Skill; pinned bindings are internal, not extra tool arguments. `user/subagent` names the user Recipe, not a second tool invocation.

A completion shows the Run's output; a failed Run shows its errors and `exit_code`. When the text is cut at `[Read from line N]`, continue in the first listed file, only if you need the rest.

An urgent checkpoint (`attention: "steer"`) reaches you at the next safe step and asks for a decision; the Run's final result still arrives later.

## Launches from inside an Actor

An Actor cannot start Runs. Its `actors_spawn` or async-tool call is passed to the coordinator instead, and the receipt says `launched: false`:

- As the Actor: nothing is running for you. Do not wait for or repeat the request; finish your own task and report. A refusal means the request was not passed on, so put the needed work in your report.
- As the coordinator: the request arrives as an urgent checkpoint from the asking Run. Decide whether it serves the task, and launch it yourself only if it does; `run_files` holds the whole request. A launch you start reports to you, not to the Actor that asked.

A Run passes on at most 8 different requests.

## Capability map

Recipes stay with the Skill that owns their behavior. Load that Skill for selection and inputs.

| Owner | Recipe families |
| --- | --- |
| `actors` | [`notify`](#install-notify) (registered tool only), `command-validate`, [`file-write`](./references/recipes.md#named-import-composition), `recipe-validate`, `jsonl-tail`, `run-summary`, `run-state-files`, `run-ops-snapshot`, [`resource-locker` and `resource-locker-snapshot`](./references/services.md#resource-locker) |
| `swarm` | Lens and quorum reviews, research synthesis, architecture, development tasking, readiness, and supporting `subagent-*` components |
| `project-work` | Repository health, docs maintenance, release readiness/summary, Run reports, and supporting deterministic snapshots |
| `music-player` | The controlled `playback` singleton |

## Delegation boundary

You keep the user's authority and own the final result. Keep short single-step work inline when delegating adds nothing. For several participants, reasoning allocation, quorum, or integration, read `swarm`.

## Diagnosis and stop rules

When an operation fails:

1. Keep the intended Recipe or tool name.
2. Read the error: it states the reason. For a Run, use `actors_inspect run=<name>`.
3. Retry only after the cause is fixed.

Stop if spawn and registration resolve the same Recipe differently. When tool exposure was requested, stop if registration persists but is not callable. Stop if success cannot be shown by a result or receipt.

Never recover by copying maintained Recipe args, defaults, Control, artifacts, or helper commands. Never hard-code a `{skill_dir}` path. Never introduce `bash -lc`, `eval`, direct bundled-helper execution, or shell backgrounding to get around resolution. Never call `actors_spawn` and claim a tool call.

## When to read another Skill

- Read the owning capability Skill when choosing or operating that capability pack.
- Read `swarm` for multi-actor or subagent methodology, or to enroll and update the `subagent` tool's profiles.
