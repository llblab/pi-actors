# Documentation Index

Living index of all documentation in the `/docs` directory.

## Documents

- [VISION.md](./VISION.md) — Skills as standalone applications, Recipe binding, self-hosting and the native boundary
- [agent-experience.md](./agent-experience.md) — Adopted project-wide AX standard: JSON structured inputs, block-YAML runtime-output metadata and unchanged authored text/Markdown; tool receipts and outcomes share the direction, while history/service framing and pending rollout remain explicit
- [command-templates.md](./command-templates.md) — Portable synchronous command execution standard
- [template-recipes.md](./template-recipes.md) — Saved JSON/Markdown recipe standard, imports, and reusable command-template graph composition
- [async-runs.md](./async-runs.md) — Run lifecycle, state, Control, Trace, cancellation, and terminal reconciliation
- [run-record-and-completion.md](./run-record-and-completion.md) — Session-local naming, Run storage, canonical records, completion file locations and upgrade behavior
- [coordinator-delivery.md](./coordinator-delivery.md) — Active model-step completion overlays, idle batching, durable acceptance and urgent Pi steering; session-wide completion streams are design only
- [actor-inspector.md](./actor-inspector.md) — Owner-filtered actor-instance navigation through Recipe, Trace, and Status
- [inspection.md](./inspection.md) — `actors_inspect`: the Run list, one Run's summary, authorization and failures
- [capability-memory.md](./capability-memory.md) — Where Recipes live: Skill component, agent tool, draft or inline template
- [tool-registry.md](./tool-registry.md) — Default Recipe tools, core tool boundaries, local `pi-actors` registry storage, Active Recipe Memory (`description` → `promptSnippet`), `disabled` lifecycle, and `actors_tool_register` adaptation
- [external-harness-actors.md](./external-harness-actors.md) — Unified `subagent` top-level Recipe tool/configurator (`~/.pi/agent/recipes/subagent.json`), harness-agnostic Recipe primitives (`cwd`, `stdin`, `env`, `when ==/!=`, `result_extract`, `profile`, `disabled`), and Antigravity (`agy`) case study
- [subagent-composition.md](./subagent-composition.md) — Composable subagent DSL: `imports` in `actors_tool_register`, bounded-default `swarm/harness-*` primitives, thin `~/.pi/agent/recipes/subagent.json` profile configurator, `user/<stem>` resolution, `supports_tools_allowlist` guard, and unified `user/subagent` routing across `swarm/*` topologies
- [recipe-library.md](./recipe-library.md) — Packaged standard recipe library such as async subagents, coordinator pipelines, utilities, and music playback
- [releasing.md](./releasing.md) — Guarded tag validation, npm Trusted Publisher setup, registry verification, and GitHub Release convergence

## Planned Contracts

- [run-supervision.md](./run-supervision.md) — Future supervision design and historical evidence; also owns the current same-session file-investigation contract
- [composition-transport.md](./composition-transport.md) — Recorded design intake: portable JSONL Recipe bundles and optional host CodeMode orchestration, with launch/outcome separation; bundle grammar and asset scope remain unadopted and outside the current UX/AX release

## Historical evidence

- [output-projection-map.md](./output-projection-map.md) — Git archive pointer for the earlier AX projection audit and interoperability evidence

## Project Surfaces

- [Human product entrypoint](../README.md)
- [Implementation protocol](../AGENTS.md)
- [Future work](../BACKLOG.md)
- [Completed delivery history](../CHANGELOG.md)
