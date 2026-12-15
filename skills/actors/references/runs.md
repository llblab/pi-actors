# Runs

Use a Run when execution may outlive the current turn, needs declared Control, produces retained files, fans out, or must stay inspectable.

## Launch

The Pi starter inherits coordinator policy. For enrolled profiles use the `swarm` Skill; pinned bindings are internal, not extra tool arguments. `user/subagent` names the user Recipe, not a second tool invocation.

```text
actors_spawn recipe=<skill>/<recipe> values={...} [as=run:<name>]
```

The owning capability Skill chooses the Recipe and its values. Keep the returned Run name.

- Names belong to the current Pi session. Without `as`, the runtime gives `<recipe>-<ordinal>` from zero per Recipe; numbers may have gaps and are never reused.
- `as=run:<name>` takes that exact name once. A second launch with it is refused; choose another name.
- A `singleton: true` Recipe gives one live copy at a permanent address, `run:<skill-name>`. Launching it again is safe: while it runs, the same session gets it back (`existing Run reused`) and another session is refused; once it has ended, the launch restarts it in place. The previous execution's output and evidence are replaced; files the service keeps in its Run directory carry over. A singleton sends no completion, so check it with `actors_inspect`.
- Only a coordinator session [launches](../SKILL.md#launches-from-inside-an-actor), so there is no tree of nested deliveries.

## Deadlines and interruptions

Before launch, distinguish the command’s timeout, any enclosing Recipe or harness limit, and the observer’s wait window. Size the work to the shortest limit that can **stop execution**. Leave time to check the result and save a handoff. Asking a worker to wait longer cannot extend its enclosing deadline. If the limit is unknown, start with a small independently verifiable step.

When a Run stops without a usable result, inspect it once and answer three questions:

1. **What stopped?** A monitor can exit while a remote job continues. Check the original job ID and revision. A termination signal alone does not identify the cause.
2. **What changed?** Check for a live writer before assigning a replacement. Inspect the actual diff, retained outputs and native exit status. A patch can survive a lost report; a passing command may still have produced the wrong artifact.
3. **What remains safe to do?** Verify uncertain steps without repeating them. Resume only work confirmed to be missing and no longer in progress. If a publish request lost its reply, check the destination for the exact version and content before doing anything else. If the outcome is still uncertain, retain the evidence and stop that operation. Do not send it again to find out.

## Wait

For ordinary finite Runs, results arrive on their own: at the next step boundary while Pi is busy, or as a follow-up when idle. Silent Runs do not send a completion. Do not poll. In the Pi terminal, `▶` / `▷` show observed running Runs in this session, including singleton services. The optional prefix `∞7/42` is Notify’s current streak/session total (warning color previews the next start); `!3.0s` counts down to its delivery attempt. These are activity hints, not Run readiness or time to completion.

Run attention is distinct from [Notify self-prompts](../SKILL.md#install-notify). A Run can raise attention before it finishes: `notify` is a visible status, `followup` asks you to look at a checkpoint, `steer` asks for a decision at the next safe step. A visible notice does not prove it reached the model.

## Look

```text
actors_inspect run=<name>
actors_inspect
```

Without a name, `actors_inspect` lists the current session's Runs, including singleton services but not past generations. If `partial: true`, do not infer absence from the list: a changing Run can be withheld. `runs_omitted` counts checked rows that did not fit. Use `run=<name>` or the paths already in a launch or completion to investigate a particular Run.

A Run summary shows one generation's status, recent events, actions available while it runs, pending Controls, and paths to its directory, Recipe, result, `steps.json` and output. A Run replaced during inspection is refused. If evidence changes while the Run stays the same, the summary can keep stable facts and show `unknown` status or unavailable events. Each checked file comes with `bytes` and, up to 4 MiB, `lines`: check them before reading, and read a large file in parts. Unavailable files are omitted. If `stdout.txt` does not yet exist, a single command's capture can stand in for it. `files.recipe` points to the Recipe file passed at launch. `files.draft` points to the current editable draft from an inline spawn and is marked `mutable: true`; it is not evidence of the template used by that Run. Use the Run's `run.json` for the recorded launch template. Read those files with ordinary file tools when you need more; they are the Run's own records, not a curated or complete report. `stdout.txt` is the output exactly as printed, so treat any secret in it as exposed to you. `stderr.txt` exists only when something was written to it. A multi-step Run also keeps `step-<N>.stdout.txt` / `.stderr.txt` per step; `steps.json` names each step's files, and the step whose text is the Run's output points at `stdout.txt`. Open only the step you need.

## Control

```text
actors_control_apply target=run:<name> action=<declared-action> input={...}
actors_control_apply target=run:<name> action=kill
```

Control reaches only a Run of the current session, and only with `kill` or an action its Recipe declares. A foreign, missing or replaced Run is refused before anything is sent.

Read the receipt for its stage: queued or delivered leaves handling unconfirmed, and a kill attempt leaves full termination unconfirmed. If a call fails, effects may already exist: look at the Run before repeating it. Control is not actor chat, peer routing, or a task inbox. Put large data in a file and send a short reference.

## Reading completions

A completion has a short header and then the text itself:

- `state`, plus `exit_code` when the Run did not succeed;
- `files`: paths grouped by `root`. The shown text's file comes first: `stdout.txt`, or `stderr.txt` for a failed Run that wrote errors. In fresh cards the other nonempty stream comes before declarations in the Run's group;
- the body: that file's text as printed. A Run of Pi subagents shows the final answer.

Declared artifacts are listed by path, with a name only when it adds information beyond the filename. Their existence is not checked. `artifacts_omitted` counts declarations left off the list, not missing labels; `run.json` has all declarations. `result_state: "not captured"` means no text could be shown, so open the listed files.

Cut text ends with `[Read from line N]` and the first file entry carries `continue_from_line: N`; read from that line, repeating a partial line. `[N characters omitted]` marks a cut that has no line to continue from. `text_warnings` says when the text may be incomplete before it reached the Run. If reading again returns the same beginning, report where it stalled; do not skip ahead.

## Session end

Quit, reload, new, resume and fork stop this session's running Runs. After `/reload`, use the newly loaded extension to launch or inspect; a captured pre-reload context is stale. A teardown message reports attempts, not proof that every child process ended. A crashed or hung Pi may leave processes behind.

## Retention

Session start cleans up finished Runs whose files have not changed for 28 days. A published Run record with a missing or invalid PID is retained. Old session directories are removed only once they have no Runs left. A pending urgent steer holds its Run and session; an unreadable or invalid delivery journal holds the whole session and its Runs. There is no archive or prune. Copy anything that must survive out of the Run directory.

## Safety

Operate only on Runs of this session. Never edit Run files to force an outcome, signal processes directly, or bypass identity checks.
