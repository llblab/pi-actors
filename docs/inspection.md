# Inspection

`actors_inspect` answers one question: what is happening with a Run. Results arrive on their own, so it is for diagnosis, overdue Runs and user requests.

```text
actors_inspect run=demo-0
actors_inspect
```

`run` is the only argument. `run:demo-0`, the spelling `actors_control_apply` uses, is accepted too. The output is bare block YAML, and the same object is returned as structured details.

## Run list

Without `run`, the current session's Runs, including singleton services: name, status and directory. The response keeps a prefix of whole rows within 16 KiB. `partial: true` means some slots could not be checked or some rows did not fit; `runs_omitted` counts only admitted rows left out of the response. A known name can still be inspected directly. Each row's status comes from the same Run generation. A replaced row is omitted, and an unproven status can be `unknown` without implying a terminal outcome. A session that is not admitted gets `Runs are unavailable for this session`.

## Run summary

| Field | Meaning |
| --- | --- |
| `status` | `running`, `done`, `failed`, `killed`, `cancelled`, `exited` without a recorded outcome, or `unknown` when the evidence does not establish status |
| `recipe` | Logical Recipe reference, when recorded |
| `started_at`, `finished_at`, `exit_code` | Recorded lifecycle facts, when present |
| `events` | The last five lifecycle and runtime Trace events, oldest first, summaries clipped at 200 characters; `unavailable` when the journal cannot be read |
| `actions` | `kill` and declared actor-local actions, only while running |
| `pending_controls` | Queued Controls, when any |
| `files` | Run directory and available Recipe, result, steps and output files; `files.draft` is a mutable location, not the recorded launch template |

Events pass the same privacy projection as the Actor Inspector. The summary uses one admitted Run generation, including for a singleton. If a result or Trace changes during inspection, only facts that depended on it are withheld. File entries give a path, bytes and, for files up to 4 MiB, an LF line count. Aliased or changed files are omitted. A single capture can stand in for a stream that is genuinely absent, not one that could not be checked. Paths are starting points for ordinary reading, not curated or complete output.

## Authorization and failures

The Run must belong to the calling session. An unknown, foreign or replaced Run answers `Run not found in this session` and points to the list. Inspection never changes a Run, and a summary is not a delivery receipt or proof that every process ended.

Problems with Recipes, tools and registration are reported by the failing call itself; there are no separate diagnostic views. The [Actor Inspector](actor-inspector.md) remains the interface for people.
