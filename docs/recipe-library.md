# Skill-Owned Recipe Components

Active Skills provide maintained execution graphs and service definitions. Skill Recipe identity is `<active Skill name>/<Recipe filename stem>`. Recipe files have no top-level `name`; `SKILL.md` `name` remains Pi host metadata matching the Skill directory, and pi-actors introduces no additional Skill identity field. Skill components are outside user Recipe discovery and never become tools merely because a Skill is active.

The four [protected native Recipes](tool-registry.md#protected-core-recipes) are package inputs to bootstrap. They are listed for QA and provenance, not as reusable command components.

## Recommended Entry Points

### Repository and delivery

`actors/notify` supplies the default `actors_notify` tool, a [registered-only self-prompt](template-recipes.md#native-self-prompt), not a command graph or a spawn target.

- `project-work/repo-health` — repository status, recent history, docs surface, trusted validation, and bounded report content.
- `project-work/docs-maintenance` — documentation consistency evidence and a maintenance plan; it does not edit documentation.
- `project-work/release-readiness` — gathers evidence for a release version, runs the selected validation command and reviews the results. It does not publish.
- `project-work/release-summary` — evidence-only release summary and PR-body draft with no external release side effect.
- `project-work/run-ops` — read-only report over existing Run state; it does not send Control. Use `actors_inspect` for the current session's Runs.
- `swarm/development-tasking` — bounded task-card and scope-critique pipeline.

### Review and synthesis

- `swarm/quorum-review` — parallel reviewers with quorum-oriented synthesis.
- `swarm/review-readiness` — independent lenses review a scoped ship claim without the release evidence and validation prelude.
- `swarm/research-synthesis` — evidence map, contradiction analysis, and risk-first research synthesis.
- `swarm/lens-review` — different independent risk lenses for breadth.
- `swarm/architect` — competing architecture directions and one validated smallest next slice.
- `swarm/subagent-review-coordinator` — lower-level review/verify/merge/judge composition.

Choose enrolled profiles for pinned runners; the Pi starter also accepts model and thinking overrides. Callers own concurrency, quorum and mission policy. The review coordinator checks each stage's response before reviewer fanout.

### Subagents and external harnesses

- `swarm/subagent` — the starter behind the persistent `subagent` tool, composing `swarm/harness-pi` with one `profile:enum(...)` boundary. See [external harness actors](./external-harness-actors.md) and [subagent composition](./subagent-composition.md).
- `swarm/harness-pi`, `swarm/harness-agy`, `swarm/harness-claude`, `swarm/harness-codex`, `swarm/harness-opencode` — un-enrolled bounded-default Level-1 harness primitives composed via `imports` (or bypassed with Level-0 custom inline branches).
- `swarm/subagent-tools` and sibling `swarm/subagent-*` roles — maintained composition cells that import `user/subagent` (explicit fallback `swarm/subagent` only when absent) and route through enrolled `profile` entries.

### Files

- `actors/file-write` — writes the previous step's output to a caller-chosen path in `create`, `overwrite` or `append` mode. Every Run already keeps its output, so use it only for a file that must live elsewhere.

### Music playback and controlled services

- `music-player/playback` — singleton playback service that resolves files, directories, URLs, explicit lists, and playlist files into one persistent queue; it exposes declared playback Controls including arbitrary absolute `volume` percentages, a generation-bound record of listener open, structured status, a player-owned continuity checkpoint, and playback Trace. Player selection is `player:enum(auto,mpv,afplay,ffplay,cvlc,play,wmp)=auto`. The single `skills/music-player/scripts/playback.mjs` executable also supports standalone foreground `serve` and `control <state-dir> <action> [percent]`; control observes the existing owner, using canonical Control records for Actors and generation-fenced RPC for standalone playback. The maintained Generative App uses that same control entrypoint for Actor-owned playback.
- `actors/resource-locker` — optional queue/lease-lock service with explicit owner/resource input, lock Trace, and a 512-record/1 MiB atomically retained journal. `actors/resource-locker-snapshot` reads the explicit `locker_dir` without creating or updating it; it omits expired leases from the view without performing service cleanup.

These Recipes declare actor-local Control. Ordinary one-shot Recipes omit it. Helper-backed Skill Recipes self-locate through runtime-owned `{skill_dir}`; callers do not pass package installation roots.

## Component Recipes

Subagent components provide reusable command-template cells for normalization, planning, evidence mapping, contradiction analysis, criticism, review, verification, merging, judging, quorum work, task cards, checkpoint prompts, and artifact generation.

Imports compose these definitions inside one parent Run. They are not independently addressable peers. Parent template flags control sequencing, parallelism, retries, failure scope, recovery, and repeated execution.

Recipes bundled under a Pi-active Skill are selected as `<skill-name>/<recipe-stem>` and receive runtime-owned `{skill_dir}` plus `{recipe_dir}`. Explicit `.json` / `.md` paths select exact files: entry paths are based at invocation `cwd`, while relative imports are based at the importing Recipe's directory. Active Skill components are library entries, never automatic tools; expose one intentionally through a user Recipe wrapper when a direct tool is desired.

## Utility Recipes

Utilities wrap deterministic local capabilities such as:

- package and skill summaries;
- writes to caller-selected paths;
- validation commands;
- Run operations snapshots;
- Recipe validation.

Use utilities as imported cells or registered tools where their contract fits.

## Selection Guidance

1. Prefer the highest-level maintained pipeline matching the task.
2. Use component Recipes when building a new stable pipeline.
3. Use inline templates for genuinely one-off trusted work.
4. Declare artifacts for outputs that callers must retain.
5. Declare Control only when a service process actually consumes it.
6. Keep large semantic evidence in artifacts or execution captures, not Trace summaries; Trace/Control quotas do not bound user artifacts or actor-owned workload state.

## Installation Safety

Do not bulk-copy bundled Recipes into the user Recipe root. Register or wrap only the specific public capability you intend to use.

## Validation

```bash
npm run recipes:qa
```

Recipe QA recursively inventories direct Skill components and validates filesystem identity, syntax, imports, Control declarations, origin ownership, portable artifact paths, and `{skill_dir}` helper references. Nested files and JSON/Markdown stem collisions fail precisely. Recipe descriptions remain optional; QA requires zero capability diagnostics and zero warnings without enforcing style, documentation quotas, or architecture policy. `mailbox` is not part of the current Recipe contract and fails validation.

## Related

- [Template Recipes](./template-recipes.md)
- [Command templates](./command-templates.md)
- [Runs](./async-runs.md)
