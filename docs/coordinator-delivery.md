# Coordinator Delivery Scheduler

This is the current coordinator-delivery contract. [Completion cards](./agent-experience.md#completion-cards) own presentation: block-YAML metadata, unchanged selected body, and packet-local numbering only. Current admission and recovery use the YAML core with no compiler HTML tail. The adopted session-wide [completion-stream design](#completion-streams-adopted-contract) is not implemented.

[Future supervision](./run-supervision.md) is gated separately. [Ordinary same-session investigation](./run-supervision.md#same-session-file-investigation) uses the selected Run's starting locations, not a session-wide map. It grants no authority over delivery, another session or native lifecycle.

## Goal

Separate durable Run completion truth from the scheduling of model turns:

```text
one Run generation -> one terminal record
ready completions of one bounded epoch -> one coordinator model step
```

Only a coordinator session launches Runs, so ordinary terminals accumulate as its own Runs finish, and concurrently completed ones reach it in one bounded batch. A Pi session running inside an Actor never schedules delivery. During active work, a public `turn_end` overlay supplies fresh results to the next model request after the full tool batch, without waiting for idle or using native steering. Already-idle Pi retains debounced follow-up wakeups. Explicit actor-authored urgent semantic checkpoints remain a separate native-steer delivery class.

## Non-Goals

- Do not interrupt generation mid-token.
- Do not stream generic progress or Command lifecycle into model context.
- Do not infer urgency from exit codes, failure status, artifacts, branch position, or active subagent counts.
- Do not change Run, Recipe, Trace, Control, artifact, generation, ownership, or Inspect authority.
- Do not add transport-specific behavior or restore Recipe-level Command delivery grammar.

## Delivery Classes

- Generic Trace and runner-owned `command.done` remain Trace-only.
- `attention: "notify"` remains visible UI status without a model turn.
- `attention: "followup"` retains its existing explicit semantic follow-up behavior.
- `attention: "steer"` requests urgent semantic delivery at Pi's next safe assistant/tool boundary.
- Only the owning coordinator session batches ready completions into a model-step overlay or an already-idle follow-up, never one turn per Run.

`command.done` remains non-projectable even if malformed or legacy Trace attaches any attention value.

## Ownership

- Eligible completions need an exact accepted natural outcome. The handled marker prevents repeat delivery; its absence alone does not make a Run eligible.
- `runs-trace.ts` owns admission of canonical Trace, including explicit `steer`.
- `observability.ts` discovers terminal candidates and explicit semantic attention without deciding Pi delivery timing.
- `run-delivery.ts` owns the journal, frozen packet projections, bounds, phases, recovery and acknowledgements.
- `run-ui-runtime.ts` owns active model-step boundaries, idle detection, debounce, reconciliation, flushing, and stale-context containment.
- `extension-runtime.ts` admits and binds the SDK lifetime; `index.ts` wires the Pi events.
- `pi.ts` exposes narrow ports for batched follow-up and urgent steer delivery.

The local TypeScript dependency graph must remain acyclic. No public tool, target, view, Recipe field, or transport contract is added by default.

## Windows Process Observations

Completion discovery and kernel natural-outcome inventory require no batch CIM query. Direct status and lifecycle operations that need native identity continue to take their own fresh scalar observation. Missing or unreadable CIM data is not evidence of process absence.

## Durable Delivery State

Each coordinator session keeps one journal beside its Runs, in the session directory derived from a safe owner hash:

```text
<extension-temp>/<session-hash>/.delivery.json
```

The journal records the exact internal owner and contains at most one active completion batch plus a bounded set of unpresented urgent steer envelopes.

The journal's `run-delivery-v1` envelope owns `owner_id`, receipts, steer state and the optional `completion_batch`. A batch owns its ID, creation time, phase, frozen display budget and the exact captured members. These are internal records, not a public input or a live status API.

Phases are monotonic:

1. `pending`: The exact member snapshot is durable but Pi acceptance is unproven. Returning a boundary draft does not advance this phase.
2. `queued`: Pi accepted a custom message carrying the exact batch or steer ID.
3. `presented`: Exact completion acceptance is proven, or a Pi `context` event observed the urgent-steer ID in messages being supplied to an LLM call.

Every journal mutation uses the canonical token-owned lock, expected-phase fencing, owner and generation validation, and atomic replacement. Repeated transitions are idempotent. Corrupt, oversized, foreign-owner, or stale-generation state fails closed with bounded diagnostics.

Completion admission has one card layout and a frozen `text_budget`, with no public selector. Unsupported journal schemas or fields refuse. Captures in the supported schema replay with their original display choices, including file order and which artifact labels were shown. Presentation hints carry the core format and whole-content digest; the validated YAML core carries only packet identity and relative body/marker lengths, from which boundaries are derived. It adds no fresh HTML tail or duplicate coordinate table. These are consistency facts, not source or acceptance authority.

Only `pi-actors-run-batch` messages receive this completion renderer; customType, routing, timing and acceptance stay unchanged. Invalid or missing hints reveal the full original text, and an older card in resumed history stays plain text.

### Output sources

The runner binds one file per result: `stdout.txt` for a successful Run, and `stderr.txt` for a failed one, or `stdout.txt` when it printed no error. The binding holds the path, generation, SHA-256, byte and character counts and a short preview. Eligible completion collection reads that exact file once, verifies it against the binding and freezes the packet's prefix. A missing, changed, oversized or non-text file becomes explicit unavailability; no other file substitutes for it. Without a binding only the runner's recorded error is shown, never an unverified stream.

Steer envelopes already store complete content. Both attention and steer now have one canonical new-message formatter with no presentation selector; the redundant legacy formatting branches/path/body helpers are removed where no retained-data consumer needs them. Existing steer identity is reused before formatting and saved content bypasses the formatter in every pending/queued/presented recovery path.

Completion and steer acknowledgments intentionally differ. An active completion overlay remains pending until exact model context or active-branch entry evidence proves its committed entry. Successful idle `sendMessage()` acceptance finalizes an ordinary completion batch immediately; durable queued phase also proves acceptance. Both paths mark members through the existing terminal-handled authority, so a missed context callback cannot block every later epoch. Urgent steer still requires exact model-context presentation. After acceptance, a missing member does not invalidate acceptance or authorize a Run-local marker on a replacement generation.

## Completion Streams: Adopted Contract

Status: design record. There is no session-wide completion numbering: the earlier kernel allocation path was never activated and has been removed. A packet numbers its results locally. The contract below is what a future implementation must satisfy.

### Scope and ownership

- Apply persistent numbering only to newly captured completion elements, not Trace, notify/followup checkpoints, urgent steer or Control.
- The full element key is session_id + stream_id + index. A bare number is not unique across streams or sessions. Use the actual verified logical Pi session, not an actor-supplied owner, current context window, Run generation or Trace rank.
- Keep one active stream and at most one pending fresh target per logical session. Full IDs belong in service data. No global cross-session counter, second registry, presentation selector or numbered AX product mode is introduced.
- run-delivery.ts owns the persistent state, immutable numbering snapshot and bounded projection. file-state.ts owns the existing lock/replacement mechanism; run-ui-runtime.ts owns capture/delivery reconciliation and the switch barrier; extension-runtime.ts and index.ts bind fresh SDK lifecycle/command contexts. pi.ts owns envelope/correlation adaptation. The completion renderer owns only display.
- Store the verified session binding, active full stream ID and next counter or explicit counter-unavailable state, optional pending full target ID, and the current packet's delivery ID, numbering kind/scope, fixed per-element indices or unavailability, sources/bindings and phase.
- Retain active counter and pending target for the logical session lifetime, independently of packet finalization, receipt rotation, Run retirement and model-context cleanup. Deleting that state is a separate explicit decision.

### Explicit creation and the switch barrier

- The first stream and each subsequent stream require an explicit session-level “Start a new stream” action (“Начать новый поток”). Starting a new or forked session must not automatically activate a stream. Provide read-only status separately from that action.
- Before connection, retain packet-local indices only when non-connection is positively established. Missing/unknown state is not “off” and never permits silent initialization from zero.
- Persist one fresh pending target. A repeated action shows/reuses that target rather than silently regenerating or replacing it. The minimal contract has no cancel, replace or old-ID reactivation operation.
- An unresolved current packet remains in its original numbering scope. A requested target waits; requesting a switch does not change its text, sources, indices, phase or delivery ID.
- Confirmed acceptance resolves the old delivery epoch. Proven absence may permit exact replay of the same packet. Unknown/conflicting evidence permits neither blind replay nor bypass.
- Activate the pending target only with its first newly captured packet, starting at zero, in the same atomic commit. Do not create a separate active-but-empty stream or emit an early stream boundary.
- An explicit fresh stream may start after the old packet is resolved even when the old counter is unavailable.

### Assignment, atomicity and replay

- Fix the captured element order once and assign indices to every captured member, including members omitted by the model byte/row budget. Do not derive persistent indices from render position, completion time or file-navigation member_index.
- Under the existing owner lock, atomically save one state containing the packet, all fixed indices and the advanced counter. For a transition, also save activation and removal of the pending target in that same commit.
- Sending, inventory creation and other file effects are outside that transaction. An uncertain write or lock-release outcome requires reconciliation of the exact saved state, never blind reallocation/publication or an assumption that nothing happened.
- Replay/resume reuses the saved delivery ID, scope, indices, text, sources and terminal marker without new allocations. Resuming the same logical session continues active and pending state; completing/cleaning its current packet must not erase the counter.
- Every numeric index is an exact JS safe integer in 0…2^53−2; the next counter is at most 2^53−1. Validate the complete capture range and next value before commit.
- If the complete range cannot fit, issue no numeric indices to that packet: freeze #? with a reason, without partial numeric issuance, rounding, wraparound, reset or automatic creation of another stream. The pure range projection is not a durable allocation; only the owner-locked packet commit assigns numbers.

### Missing counters and recovery

- Never reconstruct a counter from zero, a visible maximum, model history or an unproven older backup. Recovery needs saved evidence proving the upper boundary and the absence of later allocations.
- If only the index is unavailable and all other journal/session/source/delivery checks pass, capture #? with its reason. A later restored counter must not rewrite that packet.
- A valid previously numbered packet replays its fixed numbers even when the current counter is unavailable. #? cannot bypass a corrupt journal, foreign session, invalid source binding or uncertain delivery identity.
- Reject or retain uncertainty for mixed packet stream scopes, active B with an unresolved A packet, a counter not above assigned packet indices, foreign session scope, target equal to active, or activation without the first-packet atomic commit. Never repair these from visible history.

### Session boundaries and presentation

- A genuinely new logical session, including native fork/clone, has its own scope and inherits neither active nor pending state. Copied history keeps original scope/text/numbers, or explicitly unknown provenance, without transferring permissions. Resume is not interchangeable with creating an independent copy.
- Keep index-first frontmatter blocks, separately framed body Markdown and blank separators; retain old #N blocks only for their saved layouts. The first saved delivery of a new stream contains one visible start boundary, for example “— Новый поток a7f2 · отсчёт с #0 —”.
- Derive that boundary only from the captured new-stream snapshot containing its fixed zero-index element, even when that element is omitted from the displayed rows. An authored #0, old local index or current mutable active-stream state is not sufficient.
- Preserve the same boundary during replay. Make compact provenance accessible for isolated views/search/import when the boundary is offscreen; a human reference may use a7f2/#0, while cross-session references also need session scope. Full IDs remain available; extend short labels when ambiguous.
- Preserve one complete model content and its compact/expanded views. Service data still consumes the shared budget. Keep48KiB UTF-8 for fresh captures (16KiB for retained codecs) /64 shown /256 captured members, whole references, source/privacy/generation fences, closed delivery correlation and full-text fallback for bad hints.
- Every older saved packet retains exact bytes and layout hints. Old local #N values never become stream history; do not migrate/relabel packets or scan operator journals for this change.
- Derive transitions from saved active/pending/packet facts rather than adding switching, switched, first_message_sent, counter_initialized or duplicate last_index/next_index flags.

## Completion Collection

Reconciliation admits unhandled terminal generations with status `done`, `failed`, `killed`, or `exited` that belong to the active root delivery owner. `done` and `failed` require the selected generation's accepted natural result. `exited` and Trace-reported `killed` are notices, not natural outcome, native exit or whole-scope closure evidence. Flat acknowledgement rechecks its original generation and the Trace-only status; a delivery receipt is not a stop receipt.

It excludes:

- Runs with silent notification policy;
- synchronous stop or cancel outcomes already acknowledged by their caller;
- handled terminal generations;
- internal composition branches;
- every Command lifecycle event.

Candidates sort by terminal timestamp, then stable Run identity, then `run_instance_id`. Replacement generations with the same logical Run id remain distinct internal members.

While Pi is active, candidates remain durable until the next completed `turn_end`; watchers do not enqueue ordinary terminal follow-ups into the native message queue and do not admit a pending batch that cannot be delivered while the run is active. The boundary itself reads current Run state, so a missed watcher cannot make the next step stale. A flush snapshots eligible candidates into one immutable batch. While acceptance is pending, newer terminals stay unhandled for the next bounded completion epoch.

## Batch Flush

Flush one batch when:

1. A completed active `turn_end` reaches the exact root owner without an aborted signal or native pending input;
2. `agent_settled` fires for the still-active owner and `ctx.isIdle()` remains true;
3. Terminals arrive while Pi is already idle and survive the 100 ms default debounce window;
4. Session restoration discovers unhandled terminal generations or recoverable delivery state.

Active delivery returns `{ entries: [...event.entries, entry], continue: true }`, where `entry` is one `custom_message` with `customType: "pi-actors-run-batch"` and `display: true`. It preserves previous extensions' boundary entries and requests one next model step in the same agent run after the entire tool batch. Aborted/error boundaries, queued native input, and outstanding urgent steer defer the overlay. It never uses `sendMessage(..., { deliverAs: "steer" })` or a native follow-up queue for active completion delivery.

Already-idle delivery uses the same custom message with `deliverAs: "followUp"` and `triggerTurn: true` to wake Pi. Both paths use the same immutable card content for the operator and model. The YAML core carries exact batch identity for correlation when Pi strips private details. Per-Run outcomes, useful file locations, source warnings and relevant omissions are presented under the [card contract](./agent-experience.md#completion-cards), not a copied status window or a hierarchy of Run parents.

The journal may retain at most 256 members and 1 MiB. Model-facing content lists at most 64 exact rows within the centralized model-output bound. For newly admitted row-overflow packets, additional captured members remain recoverable from the inventory reference in the message, not only through Inspect. Legacy packets without that reference explicitly disclose its absence. More than 256 unhandled generations form a later batch rather than being discarded.

Completion member details must exclude raw model policy, secrets and private original Recipe/source paths; this is an exposure requirement, not a whole-envelope certificate from a saved binding. File references are included in full, not clipped. Output bindings come from generation/owner-admitted reads only for eligible completion members; ambient candidate checks are metadata-only. Curated members, artifacts, bindings and member arrays freeze at packet admission. Reload, phase changes and rendering use that captured packet without source rereads or availability repair; metadata, paths and protocol flags alone cannot authorize raw body exposure.

### Result-First Completion Content

A record shows the Run's output: the single command's stream, or the executor's final answer for compositions, retries and Pi text-print replies; a failed Run shows its errors. Output is not redacted. The whole packet shares 48 KiB UTF-8: one candidate can use nearly all of it, two have at most 24 KiB each, and so on for at most 64 candidate rows. Service fields, indentation, source references, inventory and the closing marker consume the same budget. There is no fixed per-result ceiling, and unused shares are not redistributed. A cut body keeps the selected scalar/CRLF-safe prefix with its exact continuation line.

`text_basis: actor_response` with `upstream_truncated` distinguishes a final answer from a complete command stream; observed earlier clipping is disclosed as an unknown loss, and `false` certifies nothing about earlier transformations. Pi JSON, RPC and interactive streams are not offered as a body. Missing, empty, oversized or non-text output stays explicit rather than guessed from another file. The 4 MiB source ceiling applies.

Collection selects up to 48 KiB through the same verified read, without a second body read. Recorded bindings keep their 160-code-point preview. The journal stores only the chosen per-member prefixes and the frozen shared budget. Replay, rendering and phase changes never reopen sources or recompute the allocation. Whole-record omission with an inventory remains the fallback when mandatory metadata alone cannot fit or the 64-row cap applies. Saved layouts keep their exact old text, hints and accepted snapshots.

### Captured-Member Inventory

When whole member rows would exceed the shared byte/row budget, admission retains `.inventories/inventory-<content-sha256>.json` in the session directory before publishing the batch journal binding. The pretty-printed `run-completion-inventory-v1` document fixes batch id/time, all captured member identities/statuses/times and already admitted primary output bindings. Its coverage is only `captured_completion_members`: it omits private member state paths, owner identity, steers, summaries, error bodies and declaration lists. Absence of a primary binding is not proof that no work output exists. This is a complete list of this snapshot's members, not all unhandled Runs or all artifacts/results.

The message carries the full path, SHA-256, UTF-8 byte count and exact member count before allocating row space. Ordinary authorized file reads can follow that exact file, verify bytes/hash and recover an omitted member's existing primary source reference; do not open the entire mutable owner journal or guess sibling files. Inventory retention grants no new primary-body permission. Reference metadata is frozen with captured membership and checked against its canonical projection and owner directory on journal reads. Phase transitions, finalization and rendering do not reread or recreate the source, repair availability or manufacture acceptance. The label is retained **at capture**, not a promise of perpetual readability or filesystem immutability. Finalizing a batch does not delete its retained inventory; normal workspace removal may remove it.

Known journal capacity is checked before source creation. Source creation is exclusive and nonoverwriting; write/close or journal publication failure preserves the original error and any unpublished partial/orphan file. A failed source does not publish a batch binding or ACK, and a retained orphan alone is not delivery evidence. Reusing the same identity cannot overwrite/reuse that orphan. Source and journal are not a multi-file transaction, rollback, fsync or power-loss guarantee. These owning publication/projection/phase properties are tested.

### Declared artifacts

Capture copies the declared names and paths without reading their targets. The [card file-list rules](./agent-experience.md#rooted-completion-files) govern display and omission; a declaration proves neither existence nor production.

## Acceptance, Presentation, And Recovery

Returning boundary drafts is a proposal, not an SDK receipt. An active completion batch advances through queued acceptance to finalization only when exact model-bound `context` or an active-branch entry read proves the committed entry. If another extension replaces or invalidates the proposed draft chain, the absent batch remains pending and can retry with the same identity. Idle delivery advances immediately after `sendMessage()` returns. Acceptance marks every still-present member generation terminal-handled and retains a bounded owner receipt. The `context` lifecycle adapter also deduplicates completion envelopes and handles exact urgent-steer presentation; presented steer writes `delivery.steer_presented` in the exact Run generation.

The generation-fenced Trace marker prevents a retained historical steer from replaying after bounded owner receipts rotate: suffix compaction cannot retain the older steer while discarding its newer presentation marker. A missing or replaced Run cannot replay the original generation, and no marker is written into its replacement.

Recovery rules:

- Send failure: keep `pending` with failure evidence. Retry only when the recovery rules establish absence.
- Pending batch after a boundary attempt or restart: inspect the host-materialized active Pi session branch for the exact batch ID and content. Proven presence finalizes; proven absence permits retry; incomplete or conflicting evidence stays pending with a diagnostic.
- Completion send accepted: finalize immediately and release the next epoch.
- Crash leaves a queued completion: queued itself proves `sendMessage()` acceptance, so finalize without resend or content reformatting.
- Presented urgent steer: never resend.
- Session or context replacement: close timers and callbacks; never deliver through stale context.
- Owner mismatch: do not inspect, acknowledge, or deliver the envelope.

`created_at` is the batch capture time, distinct from each member's terminal timestamp. A recovered pending batch keeps its saved identity, frozen content and capture timestamp unchanged even when a reload surfaces it later; recovery applies no age threshold, staleness annotation or extra notice, does not merge the batch with a newer completion epoch and does not discard it. Capture age grants no expiry, retry or supersession authority, so replay bytes and exact-once acceptance stay identical across lifetimes.

Session evidence inspection reuses the owned active-branch entry reader from leaf to root, checking only entry identity and caller-selected fields; it never parses session files or serializes or copies entry bodies, so a long session remains resolvable without a fixed history window.

## Explicit Urgent Steer

Extend canonical Trace attention with `"steer"`:

```json
{
  "kind": "checkpoint.blocked",
  "summary": "Approval required before destructive migration",
  "attention": "steer"
}
```

A steer event is:

- explicit and actor-authored;
- admitted to the durable owner delivery journal before Pi delivery;
- sent through `deliverAs: "steer"` with `triggerTurn: true`;
- presented only when its exact event ID appears in model-bound `context`;
- retried after delivery failure without duplicate presentation;
- independent from the eventual root-terminal batch.

Pi steering is a safe-boundary continuation, not token-level interruption: while streaming, Pi delivers it after the current assistant turn finishes its tool calls and before the next LLM call. If Pi is idle, it triggers a new turn immediately.

Fresh urgent-steer text uses observability's single AX formatter after the runtime's exact retained event lookup. There is no omitted-selector compatibility branch for new messages; saved envelope.content is replayed directly. Fresh ordinary notify/followup uses its one AX formatter at the existing sink, sharing only the pure checkpoint/body/literal-group projection: first-eight-slot reference coverage is unchanged, and no urgent16KiB shared limit/reservation is added to ordinary delivery. Source run/checkpoint metadata is block YAML, bare without a selected body and delimited before a raw zero-added-indent body when present. Only a [launch request](../skills/actors/SKILL.md#launches-from-inside-an-actor) has a body: at most 8 KiB of the request, captured with its Trace event with an exact omitted count. Typed whole-reference sequences retain first-eight unique-slot selection, Artifacts-before-Run-files order, honest shown/omitted/total coverage and later-group reservation under the same16KiB COMPLETE serialized message bound. Raw malformed or overlarge essentials refuse before reference reads; unfit minimum coverage also refuses before admission. Ordinary delivery inherits no compact48KiB/depth ceiling. No next action is guessed from body text.

Envelope.content is itself the captured presentation, so no extra journal field or retroactive formatting aspect is required: pending/queued/presented recovery replays that exact string. Existing identity must be checked before formatting, including when current source text would fail new formatting. The source and installed owners preserve that behavior with malformed current summaries and older partial-reference content. Ordinary routing remains one visible notification per event and only followup's non-displayed pi-actors-run-trace message with the same content/original event details. Physical order, source/seen-id/startup priming and sink throw semantics remain unchanged; already committed strings are not regenerated. Pi details/IDs/acceptance, completion batching, delivery diagnostics, source and native permissions remain separate.

New urgent diagnostics are fresh UI projections, not rewrites of envelope.content or a saved formatting version. Event/attention/stage records keep missing-generation or failed admission retryable; they do not assert that no journal effect occurred or instruct workload replay. Failed send requests leave delivery/presentation unconfirmed. Unknown/conflicting recovery keeps the exact queued envelope and evidence status/reason without a forced resend. Raw diagnostic Markdown/CRLF stays opaque under the existing240UTF-16 source allowance; pair-safe clipping uses boundary …/[omitted: unknown], malformed visible text is unavailable, and exact private-tail counts are never inferred. The journal's separately normalized/trimmed4096-unit last_error, attempt/failure facts, original Error/cause, recipient/generation checks, wake/retry policy and safe-boundary delivery remain unchanged.

Locally owned core runtime notices now also use AX fields without changing when they occur: callback failures preserve original error forwarding and opaque diagnostics; completion recovery starts with one newline so the SDK's Warning: heading stays above the AX fields, keeping the same batch/evidence/pending/reason and dedup/no-resend behavior; idle completion delivery says accepted only after the existing durable acceptance, not confirmed model handling. Shutdown counts and whole literal summary path explicitly carry teardown-report basis, never positive native scope closure. Notification severity/no-throw/stale-context containment, stored packets, source fields and stop/teardown behavior are unchanged. Watcher messages pass through untouched; whole literal paths, opaque diagnostics, deduplication and rearming stay with their observation owner. There are no automatic retirement notices.

Urgent steer capacity is bounded to 64 unpresented envelopes within the same 1 MiB owner journal. Capacity pressure remains visible and retryable; it never degrades into generic follow-up or drops an admitted envelope silently.

## Settled Lifecycle Ordering

`onAgentSettled` must use this order:

```text
active-context and exact-owner check
-> completion flush
```

Another extension may start work during `agent_settled`; recheck `ctx.isIdle()` immediately before sending. A completion/settled race places each generation in either the current immutable batch or the next batch, never both.

## Validation Contract

Implementation is complete only when source and packed-extension tests prove:

1. Multiple Runs finishing during active work produce one boundary entry and one next model request before idle, after all tools in the current batch finish; no native steering/follow-up enqueue occurs.
2. Idle completions inside the debounce window form one batch.
3. Completion/settled races project every generation exactly once.
4. Send failure and restart before queueing retry without a handled marker.
5. Restart in the narrow queue-acceptance/finalization boundary neither loses nor duplicates the batch.
6. Boundary proposals do not acknowledge terminals early. Exact committed-entry evidence or idle send acceptance authorizes generation-fenced, idempotent acknowledgement; urgent steer still requires exact `context` presentation.
7. Replacement generations sharing a Run id remain distinct.
8. Silent, stopped, cancelled, handled, and foreign-owner Runs remain excluded.
9. Legacy or malformed `command.done` attention, including `steer`, remains non-projectable.
10. Explicit steer reaches the next safe Pi boundary once and root terminal still batches later.
11. Overflow, corruption, journal backpressure, disappeared state and stale contexts fail safely.
12. Pi 1.0.0 is the minimum source and packed lifecycle baseline; coding-agent and TUI peers share that floor.
13. The isolated source/packed SDK completion-and-reopen witness preserves boundary entries, provider context, exact card and generation, and does not resend. It is separate from public bootstrap, default launch and loaded-host acceptance.

Focused observability and delivery tests precede TypeScript/build/import checks. The acceptance checkpoint then runs full product validation, dependency audit, package dry-run, and ABCd context validation.

## Product Boundaries

Active overlays and idle follow-ups share the same batch identity, bounds, lineage, terminal authority, and acceptance journal. They differ only in the Pi scheduling port and its acceptance evidence. Urgent semantic steer remains independent; completion status never implies urgency. The extension has no dependency on Telegram and does not modify Telegram reply or preview ownership.
