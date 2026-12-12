# Controlled services

Use a controlled service when a foreground helper must stay alive and accept commands after launch. Follow [Recipe authoring](./recipes.md#write-and-prove-a-recipe) for the definition and [Run Control](./runs.md#control) for sending actions. `actors/resource-locker` is a maintained implementation to study; invoke it by Recipe identity rather than running its helper yourself.

## Implement the listener and handler

1. In the Recipe's `control` list, use `{"action":"stop","input":"none"}` for no input or `{"action":"claim","input":"required"}` for non-null JSON. These opt into Inspector Actions when the listener is ready. Keep a plain lowercase name for unspecified or optional input (no Inspector button). Then set `async: true`, and pass the runtime's `{state_dir}` to the foreground helper. Capture `run_instance_id` from that directory's `run.json` once at startup. Do not switch a running helper to a new generation.
2. Open the listener before atomically publishing `endpoint.json`. Record `path`, `type` (`fifo` on Unix or `named-pipe` on Windows), and the captured `run_instance_id`. For Inspector readiness, also record `readiness: listener_open_v1` and `ready_at` from `new Date().toISOString()` after opening the listener. Keep a FIFO reader open across writers; on Windows wait for the server's listen callback. The record says the listener opened, not that it is still reachable or that anyone may send.
3. Treat each newline-delimited wire record as a wake-up for its `id`, not as authority to execute its payload. Claim that exact journal record for the captured generation; ignore an unclaimable request. Validate the **claimed** action and input, run it once, and finalize that record as `handled` or `failed`. The bundled locker uses `claimRunControlByIdInStateDir` and `updateRunControlStatusInStateDir` from its packaged runtime. These are maintained implementation examples, not a public extension SDK. Do not hand-edit `controls.jsonl` or substitute a second journal for canonical stage recording. A request may be `handled` even when the service reports a valid negative outcome, such as a denied lease.
4. Use the canonical Trace writer (`appendRunTraceEvent` in the bundled implementation) for service facts. Write a specific `kind`, a short `summary`, and only useful nonsecret `data`. Omit `attention` for routine history; choose an [attention kind](./runs.md#wait) only when the coordinator needs to see or act on the checkpoint. Record the outcome of the operation, not a promise that the notice arrived. Do not append to `trace.jsonl` yourself.
5. Exercise one successful action, invalid action input, and a normal stop. Check the original generation's endpoint record, exact Control handling, Trace and workload state separately. Check recorded readiness in Inspector without probing the listener. After a failure, check what happened before resending.

## Resource locker

`actors/resource-locker` coordinates a small queue and time-limited leases over caller-chosen resource labels such as `file:report.md`. These are advisory labels, not OS file locks. `lease_ms` sets the lease lifetime. Use one agreed locker Run and worker labels; the service does not authenticate workers by those labels.

| Action | Input fields | Effect to verify |
| --- | --- | --- |
| `enqueue` | `id`, `task`, `resources` (list) | Adds a task. |
| `claim` | `owner` | Takes the first task with free resources and leases them; else `lock.empty`. |
| `acquire` | `resource`, `owner` | Leases a free resource, or reports `lock.denied`. |
| `renew` | `resource`, `owner` | Extends an existing lease for its current owner, or reports `lock.denied`. |
| `release` | `resource` | Removes the lease by resource alone, without checking an owner. |
| `complete` / `fail` | `id`, optional bounded details | Records the task outcome without releasing leases. |
| `stop` | none | Stops the locker without deleting queue or journal state. |

Supply a unique task `id`; if omitted, the locker uses a timestamp-based label. `resources` defaults to `[]`. Release leases separately after reporting an outcome, and only when authorized.

Confirm assignments and grants in Trace or a snapshot, not from delivery or handling alone. For `actors/resource-locker-snapshot`, pass `locker_dir` from the exact caller-approved locker Run directory, not the snapshot Run's directory. The snapshot shows the queue, unexpired leases and selected journal tail without creating or updating the target. Omitted expired leases are not release events; an empty/default result proves neither existence nor readiness.
