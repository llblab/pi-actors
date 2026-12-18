---
name: actors
description: Use for pi-actors operation, diagnosis, or development involving Recipes, persistent tool setup and activation, Notify self-prompts, Run launch and inspection, Trace, Control, or capability specialization.
---

# Actors

## Choose the operation

Keep short, single-step work inline. Start with the outcome, not the Recipe format.

| I need to… | First step |
| --- | --- |
| Use an existing tool | Call it by name. If unsure, [check the registry](#persistent-capability-workflow). |
| Run a command once | `actors_spawn recipe=<skill>/<recipe> values={...}` or `actors_spawn template="..."` |
| Make a capability reusable | `actors_tool_register from=<skill>/<recipe> name=<tool>` |
| Return to this session later | Use [Notify](#install-notify) if available. |
| Check a Run or find its actions | `actors_inspect run=<name>`; omit `run` for this session’s list. |
| Control a running task | `actors_control_apply target=run:<name> action=<action>` |
| Coordinate several independent actors or subagents | For delegation and profiles, also read the swarm Skill. |
| Resume after a worker or observer disappeared | [Check what stopped and what survived](./references/runs.md#deadlines-and-interruptions) before assigning a successor. |

To select Recipes and inputs, read the owning capability Skill. Use the four tool names above for new calls. The old `register_tool`, `spawn`, `message` and `inspect` names only dispatch saved calls.

## Run workflow

For example, to check a project with an existing npm test script:

```text
actors_spawn template="npm test"
```

Use a trusted executable and arguments, not shell syntax. Put placeholder inputs in `values`, not at the top level. For long work, [check which deadline ends the work](./references/runs.md#deadlines-and-interruptions). Keep the returned `run` name. A launch is not a result. If the receipt says `launched: false`, [do not wait](#launches-from-inside-an-actor).

- **Finite Run:** finish independent work, then wait. Do not poll. The coordinator normally receives the result at a step boundary or when idle. Check the outcome and required artifacts. For clipped text, continue in the first listed file at `[Read from line N]` only if needed.
- **Silent Run:** no completion is expected. Use its recorded files or inspect when you need the outcome.
- **Singleton service:** no completion arrives. Check the service’s readiness evidence with `actors_inspect` or the owning Skill’s status action. An existing Run may be reused. A PID alone does not prove readiness.
- **Failure, attention, overdue result or user request:** inspect that Run. Use its status, events and checked file paths. A `steer` checkpoint asks for a decision, not a second launch.
- **Control:** use an action the Run declares or `kill`. Queued or delivered does not mean handled. A kill attempt does not prove termination. Check the effect before considering a retry.

For `run: tests-0` in a receipt, inspect with `run=tests-0` and address Control with `target=run:tests-0`. Ordinary names are session-local and single-use; omit `as` for an automatic name. Quitting, reloading or replacing the session stops its Runs. See [Runs](./references/runs.md) for lifecycle, files and retention.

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

Check the active tools first. If you need registry names, call `actors_tool_register {}` with no arguments. `registered_tools` lists names, not callability. Check `registered_tools_coverage` before inferring absence. A missing name does not rule out a disabled file or a host name collision.

Choose one source when installation is requested:

| Source | Registration |
| --- | --- |
| One maintained Recipe | Use `from` with optional caller `defaults`. Inherit the rest. |
| Several steps | Use `template`, a description and [named imports](./references/recipes.md#named-import-composition). |
| A new trusted command | Supply `name`, `description` and `template`. |
| A reviewed draft | `actors_tool_register name=<tool> draft=<draft-path>` leaves the draft alone. |

Example: `actors_tool_register name=music_player from=music-player/playback defaults={"source":"~/Music/1MIX"}` installs a shortcut without starting playback.

Name new tools for their owner (`audio_transcribe`, `repo_check`). Keep existing names. Use `update=true` only for intentional changes, never to bypass a foreign name collision.

Read the receipt. If `callable_now: true`, the tool is available; **installation alone is not a request to invoke it**. When execution is requested, call the tool itself. A Run it launches reports `launch_kind: "tool"`; inline tools return their own results. If activation failed or is unverified, [diagnose the boundary](./references/diagnostics.md#a-tool-is-not-callable) instead of spawning or overwriting.

## Where Recipes live

| Recipe | What it is |
| --- | --- |
| In a Skill, named `<skill>/<recipe>` | A part of that Skill, run by name |
| A valid Recipe file directly in `~/.pi/agent/recipes/` | A persistent tool, named by its filename |
| A file in its `drafts/` folder | A draft, not yet a tool |
| Written on the fly | Passed straight to spawn as `template` |

An inline spawn saves its template in `drafts/` and reports `draft_recipe`. Review the current file before promotion. See [persistent tools](./references/persistent-tools.md) for draft replacement, updates and disabling, [Recipes](./references/recipes.md) for authoring and [services](./references/services.md) for controlled workloads.

## Install Notify

`actors_notify` is available by default with the active `actors` Skill, subject to host policy. Use the active tool directly; do not register it on each use. Like `subagent`, it starts as a user Recipe, not a built-in tool. The extension seeds `~/.pi/agent/recipes/actors_notify.json` when absent:

```json
{"template":"actors/notify"}
```

The Skill Recipe owns the behavior. For a separate one-minute default on request, use `actors_tool_register name=actors_notify_slow from=actors/notify defaults={"delay":60000}` and check `callable_now`. Never spawn Notify or embed it in a command graph.

Existing recipes win. To keep a default off, use [disable](./references/persistent-tools.md#disable-and-re-enable), not deletion: a missing starter can return before the next turn. If unavailable, respect the restriction; never create an alias to bypass it. Availability is not permission to schedule work.

### Request one visible self-prompt

Only the coordinator can schedule a wake during active work. Use `followUp` for two cases:

- **Continue a loop.** If the authorized task needs another iteration, schedule it before ending this one.
- **Wait without blocking.** Prefer a completion event for a managed Run. For external work without one, set `delay` instead of blocking with `sleep`. For example: `{"prompt":"Check CI #159","delay":300000}`. Each request wakes you at most once. If CI is still running, schedule another check only if useful.

Leave a short note for the next step. Refer to existing context instead of repeating it. Supply a nonblank `prompt` string, never null. Pi displays `[actors-notify]` in the terminal but may send the text verbatim to the model as user input without its origin. A wake grants no new authority.

`followUp` is the default when `delivery` is omitted. It requires Pi ≥1.1.0 and starts the uninterrupted idle delay only after confirmed non-aborted settlement (`delay` in milliseconds, 3000–3600000, 3000 ms by default after settlement unless a specialized tool sets another default). Check `delay_ms` in the YAML receipt. On older hosts leave a checkpoint without claiming continuation.

Reserve `steer` for urgent checkpoints during active work: it targets the next eligible active boundary, never wakes idle and rejects an explicit `delay`.

A new accepted request replaces the pending one. Observed input or shutdown cancels it. Blocked, conflicting or unknown Run completion state, or a completion flush deferred until idle, does not cancel it; an actually delivered Run steer cancels it, while a delivered Run completion cancels a pending steer and defers a followUp until its completion turn settles, then starts its full delay. Without an explicit non-aborted settlement, the host cannot trigger a follow-up. Acceptance does not prove delivery, permit replay or authorize new work. An unrecorded completion-send fault at settlement leaves the pending `followUp` waiting for the next clean settlement with a diagnostic, not a countdown or retry. `actors_inspect` without `run` shows the current session’s live `notify` phase (`pending`, `countdown` with `remaining_ms`, `awaiting_start`, or `running`) without its prompt or wake id; a `run=<name>` summary does not carry it. A confirmed conflict/unknown completion block appears there as `completion_recovery` (exact batch id, evidence `conflict` or `unknown`, closed reason, `notify_affected: false`); it does not suppress Notify and clears when the batch resolves or the session lifetime ends. Do not rely on precedence over a transport’s private queue.

### Compact handoffs

When the recipient has the relevant pi-grow-loop Skills, prefer their vocabulary for change requests, delegation and Notify checkpoints. For one pass: `while true grow + drying — simplify the importer and support CSV; preserve JSON; run importer tests; report and stop.` For a Notify checkpoint: `Check duplicate parsing in the importer.`

For delegation, keep the target, verified progress, next check and limits explicit. Without those Skills, describe the work directly.

## Launches from inside an Actor

An Actor cannot start Runs. Its `actors_spawn` or async-tool call is passed to the coordinator instead, and the receipt says `launched: false`:

- As the Actor: nothing is running for you. Do not wait for or repeat the request; finish your own task and report. A refusal means the request was not passed on, so put the needed work in your report.
- As the coordinator: the request arrives as an urgent checkpoint from the asking Run. Decide whether it serves the task, and launch it yourself only if it does; `run_files` holds the whole request. A launch you start reports to you, not to the Actor that asked.

A Run passes on at most 8 different requests.

## Capability map

Use the owner’s Skill to choose inputs. Address each Recipe as `<skill>/<recipe>`.

- `actors` core: `register`, `spawn`, `inspect`, `control` define the four tools above. Call their public names; do not spawn, import or re-register these protected Recipes.
- `actors`: [`notify`](#install-notify) (registered tool only), `command-validate`, `recipe-validate`, [`file-write`](./references/recipes.md#named-import-composition), `jsonl-tail`.
- `actors` reports: `run-summary`, `run-state-files`, `run-ops-snapshot`. For one Run here, use `actors_inspect` first.
- `actors` services: [`resource-locker` and `resource-locker-snapshot`](./references/services.md#resource-locker).
- `swarm`: lens and quorum reviews, research synthesis, architecture, development tasking, readiness, `subagent-*` components and harness enrollment.
- `project-work`: repository health, docs maintenance, release readiness/summary, Run reports and deterministic snapshots.
- `music-player`: the controlled `playback` singleton.

## Diagnosis and stop rules

When an operation fails:

1. Keep the intended Recipe or tool name.
2. Read the error: it states the reason. For a Run, use `actors_inspect run=<name>`.
3. [Reconcile prior effects](./references/runs.md#deadlines-and-interruptions) before retrying. Retry only if safe and the cause is fixed.

Stop if spawn and registration resolve the same Recipe differently. When tool exposure was requested, stop if registration persists but is not callable. Stop if success cannot be shown by a result or receipt.

Never recover by copying maintained Recipe args, defaults, Control, artifacts, or helper commands. Never hard-code a `{skill_dir}` path. Never introduce `bash -lc`, `eval`, direct bundled-helper execution, or shell backgrounding to get around resolution. Never call `actors_spawn` and claim a tool call.

You keep the user's authority and own the final result. For specific failures see [diagnostics](./references/diagnostics.md).
