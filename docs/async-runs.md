# Runs

A Run is one detached execution instance:

```text
Recipe --spawn--> Run
Run = Recipe + Trace + Control
```

[Future Run supervision](./run-supervision.md) describes optional diagnostics and deadlines, a shared snapshot and caller-bound Kill generations. Those proposals are not current APIs. Today's [same-session file investigation](./run-supervision.md#same-session-file-investigation) uses per-Run starting locations.

## Creation

`actors_spawn` accepts a Recipe/file or inline command template and optional values, Run id, transport context, and artifact declarations. The runtime resolves the Recipe, validates typed values and current policy placeholders, claims the state directory, creates a new immutable `run_instance_id`, captures process identity, starts the runner, and appends `run.start` Trace.

Public spawn and registered async tools require the original SDK-bound flat session under `tmp/pi-actors/<session-hash>/`. Without that admission, the tool refuses rather than launching through a fallback route. A public exact name is single-use within its session; a compatible singleton attachment returns the existing generation without starting another Run. Only singleton services re-enter an existing slot.

Default compact receipts for `actors_spawn` and asynchronous registered tools report launch facts as framed block YAML with nested observed file locations, with an optional same-session inspection hint only when a complete location row is not shown. The response keeps one leading separator LF for host invocation spacing; no `---` or whole-object JSON fence is added. Compact singleton and silent Run receipts flag the absence of an automatic completion. For a service, check readiness using its own status action or `actors_inspect`. A launch receipt is not completion or service-readiness proof; eligible finite outcomes still arrive through the root coordinator completion path. Explicit `actors_spawn verbose=true` presents full launch metadata as YAML, including its expert `next_actions`; structured details retain their existing machine shape. Manual inspection and targeted diagnostic guidance remain available; neither a quiet receipt nor metadata alone promises delivery for silent policies.

A fresh `pi -p` may inherit the coordinator's model and thinking in the runner without listing them in the launch receipt, whether the input is inline text, `@file`, or stdin. That receipt describes the template's declared policy, not the arguments of each command or the model Pi ultimately resolves. To make the coordinator values part of the declared policy, use `pi -p --model {current_model} --thinking {current_thinking} <prompt>`. Do not read a composition's policy as a single effective model.

## Identity and Ownership

Each Run persists:

- safe Run id and state path;
- current Pi owner id;
- immutable `run_instance_id`;
- process id plus captured process identity;
- launch source and tool-call provenance;
- captured Recipe/template/values;
- model and thinking provenance for declared values and placeholder references.

Inspection, Control, cancellation, kill, and teardown filter by owner. `actors_inspect` and `actors_control_apply` require a current coordinator session whose id exactly matches the persisted non-empty owner; possession of `run:<id>` alone grants no access. A Run directory is `tmp/pi-actors/<session-hash>/<run>`, so a bare `run:<name>` resolves only inside the caller's session — the runtime never scans other sessions to disambiguate a remembered name, and a name that two sessions share is not addressable without that session. Missing coordinator identity, ownerless state, and cross-owner state fail closed. `actors_inspect` without arguments lists only the current session's Runs and is the supported diagnostic when a remembered Run is inaccessible. Lifecycle mutations additionally revalidate generation, state, and process identity under the canonical lock.

## State Files

The [Run record layout](./run-record-and-completion.md#disk-layout-and-ownership) lists current files and separates them from session support. `run.json` carries `state_schema: "run-kernel-v1"`; `steps.json` locates individual step captures, retries and recorded Pi sessions. Delivery acceptance has a Run-local handled marker and a session journal, not a separate terminal, notification or diagnostics stream.

## Trace

Trace records strict bounded events:

```json
{"id":"…","ts":"…","kind":"command.done","summary":"Command completed","data":{"code":0},"level":"info"}
{"id":"…","ts":"…","kind":"checkpoint.ready","summary":"Review needs a decision","level":"info","attention":"followup"}
{"id":"…","ts":"…","kind":"checkpoint.blocked","summary":"Approval required before migration","level":"warning","attention":"steer"}
```

Required fields: `id`, `ts`, `kind`. Optional fields: `summary`, `data`, `level`, `attention`. Trace rejects addressed-envelope fields and malformed or oversized data. It retains a recent suffix within 2,048 events and 4 MiB. When either bound would be exceeded, the canonical lock atomically keeps a newest suffix near the lower targets, the new event, and one cumulative warning-only `runtime.trace_compacted` marker. The marker means older history was discarded; it reports cumulative drop evidence and never requests attention.

Runtime lifecycle, runner progress, command completion, cancellation, kill, parent teardown, and controlled-service observations use Trace. Generic command lifecycle is Trace-only: runner-owned `command.done` records the command ID, exit facts and bounded capture metadata, never artifact inventory, capture paths or attention. `steps.json` maps command IDs to captures and session provenance. An event does not certify result acceptance or artifact production. No Recipe field configures command-completion delivery. Semantic checkpoints opt in explicitly: `attention: "notify"` is visible status, `attention: "followup"` supplies ordinary checkpoint context, and `attention: "steer"` requests urgent delivery at Pi's next safe assistant/tool boundary. Steer is never inferred from exit status; its exact Run generation and event id enter the bounded owner journal before Pi delivery, recover through owned session evidence, and require exact model-bound context acknowledgment. Presentation appends a generation-fenced non-attention `delivery.steer_presented` Trace marker so historical retained steer events cannot replay after bounded owner receipts rotate. The eventual root terminal remains independently eligible for its completion batch. Bounded reads admit a regular single-link journal, preserve complete UTF-8 lines, disclose omitted prefixes, and keep a missing journal distinct from an unavailable one. The Actor Inspector projects events with Controls, owned Pi turns, logs, results and artifacts; `actors_inspect` returns only the latest lifecycle and runtime events. Equal timestamps use same-source physical order, then fixed source rank and stable id without claiming cross-source causality. Compacted Trace does not change `result.json`, `steps.json`, or artifact files.

## Control

A Recipe declares actor-local actions only when its process consumes them:

```json
{"control":["pause","resume","stop"]}
```

Public request:

```json
{"target":"run:player","action":"pause","input":{"reason":"operator"},"verbose":false}
```

The runtime:

1. acquires the lifecycle lock;
2. revalidates owner, `run_instance_id`, running state, and process identity;
3. appends a queued generation-bound record to `controls.jsonl`;
4. resolves the recorded endpoint for the matching generation from `endpoint.json`;
5. writes the exact `{id, action, input?}` wire document to FIFO or named pipe;
6. records delivered or failed outcome.

Unix services may publish a FIFO; native Windows services publish a Windows named pipe. Native Windows FIFO delivery fails before transport rather than degrading to another protocol. Both transports admit the same portable envelope: action is at most 64 lowercase ASCII characters, serialized JSON input is at most 380 bytes, and the newline-terminated wire record is at most 512 bytes. Invalid envelopes fail before journal admission or transport. Put larger data in a declared artifact/path and send only a bounded reference or instruction through Control.

A service exact-id claims queued or transport-delivered Controls and records handled/failed outcomes through the canonical Control journal authority. Admission performs one locked read, integrity/generation check, terminal-tail compaction, capacity decision, and atomic write. The 65th pending Control and a rewrite exceeding 1 MiB fail as bounded `control_backpressure` before admission; malformed, unreadable, oversized, or stale-generation journals fail with an integrity reason and no rejected record. The Actor Inspector shows recorded declarations, endpoint metadata, journal pressure and recent requests; `actors_inspect` reports only the actions and queued count. Every transition uses the same lock, expected-state fence, 128-terminal compaction, and atomic bounded rewrite; persisted errors truncate inside the string at 4 KiB. Admitted nonterminal Controls never expire automatically. Delivery failure evidence cannot regress a Control already claimed or completed by a fast consumer. Services capture their startup generation, so stale-generation Controls never execute.

Lifecycle `kill` is runtime-owned rather than Recipe-declared. Invoke it through the public tool:

```text
actors_control_apply target=run:<id> action=kill
```

Kill accepts only a running owned generation and is the recovery path for a stuck saturated Run: it bypasses actor-local Control capacity and creates no synthetic Control. Runtime actions are refused, and there is no manual archive or removal; see [Retention](#retention). A singleton restart clears the canonical generation-local evidence before starting a new generation; service-owned files stay in the slot.

## Execution Evidence

`steps.json` stores the Run phase, progress counts, failures and general command/session provenance. The runner keeps command captures as files; a bounded tail in memory or in a response does not truncate what a later pipeline step receives. Pi commands record owned session provenance for Trace and review. Inspector rejects session sources larger than 4 MiB before parsing. Inspector checks declared artifact metadata without reading or hashing their bodies; the separate digest in `result.json` binds the Run's primary output file. Trace and Control quotas do not constrain declared user artifacts, repositories or media sources, complete execution captures, or actor-owned queue/workload state; each remains governed by its own lifecycle and policy.

Review acceptance remains a command-stage concern. General execution evidence does not imply review approval.

## Status and Terminal Reconciliation

In the Pi terminal, `▶` / `▷` show the last observed count of identity-verified, running Runs in the current session, including singleton services. The highlight moves once per second; more than eight Runs show a `+N` suffix. Watcher updates and reconciliation refresh the count; animation does not scan Runs. The triangles disappear when the count reaches zero. They do not count descendants or certify readiness.

A [Notify follow-up](template-recipes.md#native-self-prompt) shares this terminal status, to the left of the triangles. Either part can appear alone. The whole status clears when neither is active or the session closes. No footer is written in JSON, print or RPC modes.

- `∞7/42  ▷ ▶ ▷` — the seventh consecutive follow-up in this chain and the 42nd in the current loaded session. A dim number is running. A warning-colored number previews the next start; replacing or cancelling a pending request never increments either counter.
- `!3.0s  ▷ ▶ ▷` — after settlement, time to the next delivery attempt, not a delivery guarantee. The default is three seconds. Tenths update independently of the one-second blink. Renewed work restarts the full idle delay.
- Only a matching follow-up message starting in the new agent run counts. Input or ending without a successor breaks the chain. Steer, Run completion and retries do not add starts. Counters live in memory and reset on session replacement or reload.

Statuses include `running`, `done`, `failed`, `exited`, `cancelled`, and `killed`. Status resolution combines persisted metadata, result/terminal evidence, and verified process state.

Scoped watchers and periodic reconciliation observe results and Trace. Ordinary `notify`/`followup` prime retained IDs at startup without replay; compaction may lose older hints, so persist recovery state before emitting them. Urgent steer and completion use the session journal instead; pending urgent steers take precedence over completion dispatch.

Ordinary finite Runs project terminal results through one coordinator completion scheduler. Only a coordinator session launches Runs: a launch asked for inside an Actor process (inherited parent lineage) starts nothing and reaches the coordinator as an urgent checkpoint, and a Pi session running inside an Actor never schedules completion delivery. At an active completed `turn_end`, the coordinator snapshots all ready completions into one owner-fenced immutable batch of at most 256 exact generations, preserves preceding boundary entries, and returns one visible `custom_message` plus `continue: true`. The full tool batch finishes before insertion, and the next model request receives fresh results within the same agent run without using native steering or follow-up queues. Aborted/error boundaries and pending native input defer insertion. Already-idle Pi still wakes through `agent_settled`, session recovery, or a short idle debounce. One batch renders one gray operator card and exposes at most 64 bounded rows with semantic outputs.

Boundary proposals remain pending until exact model context or active-branch entry evidence proves the entry was committed; returning a draft never marks member terminals handled. An idle send finalizes immediately on Pi acceptance, and durable queued phase also proves acceptance. Recovery retries a pending batch only after proving absence from the active session branch; incomplete or conflicting evidence stays pending with diagnostics. Exact acceptance marks the member generations handled and releases the next epoch without depending on one later context callback. Pending send failures retain bounded retry evidence. Duplicate exact context envelopes collapse before presentation. See [Coordinator Delivery](./coordinator-delivery.md) for scheduling and recovery details.

Sequence, parallel, repeat, and imported branches are internal execution topology and never own branch-level turns. Each separately launched Run owns its own generation and terminal lifecycle; compatible singleton reuse is not a new launch. Explicit semantic attention may intentionally add a checkpoint turn; Runs marked silent and synchronously acknowledged stop outcomes suppress automatic projection. Large semantic results stay outside compact completion rows and remain available in structured details, execution captures, or artifacts.

## Cancellation and Kill

Cancellation and kill use canonical lifecycle control:

- acquire the state lock;
- validate owner and optional generation fence;
- verify process identity;
- signal the owned process or process group/tree;
- persist lifecycle evidence and Trace;
- finalize in-flight execution and progress.

Shutdown and parent teardown kill only exact owned generations. A stale pid or replacement generation fails closed.

The existing parent-session shutdown route applies to trusted SDK quit, reload, new, resume and fork events, not only OS-process exit. The coordinator now binds the current original sessionManager/lifetime instead of relying on the event-wrapper object: fresh matching wrappers reach teardown once, while stale/replaced/retired lifetimes cannot stop a replacement with the same logical session ID. UI callback failure does not erase this shutdown binding. Unknown invalidated wrappers and reused retired managers refuse rather than guessing an owner.

A controlled Linux source/npm SDK witness now keeps one genuine command Run live through quit: the actual default entrypoint routes Kill, the captured runner closes with SIGKILL, and fresh ESRCH confirms that runner and the captured direct workload are absent while its release gate stays closed. A second genuine Run with a different logical owner remains live with unchanged process identities, then finishes naturally after its own gate release. The parent separately captures SDK-host close and rechecks all captured PID absence before deleting successful fixture state; failures retain evidence. This is a concrete ordinary-command witness, not a complete descendant/platform guarantee. The same maintained test is now enabled for actual Linux, macOS and Windows CI runners: required identity fields stay strict, cwd is checked only where the OS reader supplies it, POSIX preserves actual SIGKILL close, and Windows records its actual close status plus the taskkill /T /F request rather than inventing a POSIX signal or137. No macOS/Windows result has been obtained locally. Only this isolated native fixture has a90s safety watchdog/180s host bound to accommodate external identity probes; product runtime budgets,8s absence observations and the original20s natural-work fixture remain unchanged.

This restores routing into the existing exact-owner/generation Kill path; it does not prove native scope closure or add a crash/hung-host orphan reaper. Runs remain owned by the logical parent session: concurrent hosts using that same ID are not independently PID-bound by this fix. AgentSessionRuntime emits shutdown before invalidation; bare AgentSession.dispose alone does not. No new background watcher, native backend, platform requirement or completion-stream activation follows.

The awaited `sendRunControl` facade preserves its surfaced admission/delivery rejection if lifecycle-lock release also fails: ordered non-enumerable `AggregateError.errors` holds the exact original and release values, with `cause` fixed to the original, including undefined. Neither the original aggregate nor its details/cause is flattened or coerced. A single rejection and a release-only fault after a successful return stay exact. Already admitted/handled journal facts survive, and a release error creates no synthetic success/failure receipt, missing Control id or rollback. This retains the existing `return await` and full lifecycle-lock interval across transport; it does not implement the gated unlocked transport protocol, establish kill independence, native closure or original reply-scope authority. The generic synchronous locked-mutation wrapper now also preserves its surfaced callback rejection if release fails, with exact original/later values and unchanged returns, tokens/reclaim and lock interval. It does not inspect returned thenables, retry callbacks, undo bytes or prove cleanup/host/native exit. Atomic JSON/text replacement now separately keeps its exact surfaced rejection, including null/undefined, and any later retry-code accessor failure as ordered private original/observation causes. Ordinary EPERM/EBUSY retries retain their existing 20 attempts / 19×50ms waits without redoing onBeforeReplace; unclassified/failed code observation never adds a retry. Failure can follow committed bytes. Unsurfaced best-effort cleanup and errors already discarded below these boundaries remain separate; no rollback or power-loss guarantee is added.

## Retention

Session start is the only automatic removal and there is no manual archive or prune. The owner is `runs-retention.ts`:

- A Run is removed when nothing in its directory (the directory and its direct entries) has changed for 28 days, it belongs to the session directory it sits in, and its recorded runner process is gone. A launch that never published metadata, or still records numeric PID `0`, ages out the same way. Missing or invalid PID values in a published record keep the Run.
- A live or unrecognized Run is kept. A pending urgent steer keeps its Run and session, but other expired Runs in that session can still be removed. If the delivery journal is unreadable, fails canonical validation, or changes before removal, cleanup keeps the affected state. A genuinely absent journal can occur in an abandoned partial session and does not by itself hold it.
- A session directory can expire only after individual Run removal has left no visible entries, the session's support files are old enough, and there is no delivery hold. The final empty check is serialized with fresh slot creation and support writes. A singleton's direct service files count toward its Run's age. The calling session's directory always stays. A resumed session whose directory was removed starts Run names from zero again.
- Oversized synchronous tool results and command spills live in `<session>/.outputs/`. They are session support, not Runs: their age counts toward session expiry, not individual Run expiry. The former global `outputs/` receives no new writes; startup can remove it after 24 hours without a directory modification.
- Only 16-hex session directories under the flat root are considered. The old `runs/` store and other entries are never touched.

Individual Run removal rechecks the originally selected slot and record, age, and runner absence under the lifecycle lock. Cleanup is best effort and cooperative: it checks the recorded runner, not every process a Run may have left behind.

## Service Recipes

Packaged controlled services demonstrate the endpoint protocol:

- `music-player/playback` consumes playback Controls and emits playback Trace;
- `actors/resource-locker` consumes queue/lease actions, emits lock Trace, and atomically retains at most 512 valid journal records within 1 MiB.

After opening the FIFO reader or entering the named-pipe listen callback, these services publish `endpoint.json` with `readiness: listener_open_v1` and a canonical UTC `ready_at` timestamp alongside the endpoint and `run_instance_id`. A timestamp from an older record without the marker is not readiness evidence. The Inspector checks the record for the shown generation without connecting. This records a past open, not current reachability, health, producer authentication or permission to send. Control delivery does not use the marker as authority.

Filesystem watchers and bounded reconciliation observe authoritative state directly.

One-shot pipelines omit Control and terminate through their command graph.

## Inspection

```text
actors_inspect run=<id>
actors_inspect
```

See [Inspection](./inspection.md) for the current-session list and exact-Run summary, the only two forms of `actors_inspect`. Use [`/actor-inspector`](./actor-inspector.md) for the separate Recipe, Trace and Status tabs. Neither offers runtime-wide, registry, or tool views.
