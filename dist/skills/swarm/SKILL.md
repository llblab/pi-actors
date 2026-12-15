---
name: swarm
description: Use when work needs multiple actors or subagents for independent implementation, artifact generation, review, delegated audit, research, or coordinated decomposition and integration.
---

# Swarm

Before adding a participant, ask: **What decision could this result change?** Use a command for a known check and one worker for a bounded task. Use multi-actor execution only when independent work or judgement justifies the cost. Prefer completion events to paying a model to wait. If the design is unsettled, compare alternatives before assigning implementation.

Read `actors` first for generic Recipe, spawn, Run, Trace, Control, artifact, and lifecycle operation. This Skill owns only multi-actor methodology: decomposition, scope ownership, independence, synthesis, integration, and completion proof.

## Coordinator and participants

The coordinator owns decomposition, shared contracts, integration order, and final validation. Participants own bounded tasks or evidence lenses. Keep the coordinator available for decisions instead of duplicating participant implementation; use `actors` for launch, observation, and lifecycle mechanics. Participants never start Runs themselves; a launch one asks for reaches the coordinator as a request (`actors`, "Launches from inside an Actor"), so give each task card all the help it needs up front.

## Reasoning allocation

Follow the `actors` Run workflow for launch defaults. Allocate reasoning by role instead of making one long thread implement and judge itself, and set `thinking` on the launch when a role calls for a different level:

- Bounded implementation/authorship participants usually need reasoning off when the task card fixes scope, invariants, checks, and escalation. Enable reasoning only when unresolved diagnosis or local design judgement is part of their assignment.
- Reviewers usually need independent medium reasoning and clean context. For consequential work, several reviewers with distinct lenses or repeated independent judgement usually provide better error discovery than increasing one author's reasoning and relying on self-review.
- Synthesizers and integrators usually need medium reasoning because they reconcile evidence, conflicts, shared contracts, and retained state.
- The coordinator decides whether review fanout is worth its cost, preserves dissent, and never treats reviewer count as evidence quality by itself.

Do not change a running participant's profile merely because policy changed. Replace or add a later independent review only when fresh evidence is still needed.

## Choose the shape

| Need | Shape | Primary Recipe |
| --- | --- | --- |
| Different risk lenses on one target | Lens swarm | `swarm/lens-review` |
| Independent judges for one exact claim | Quorum | `swarm/quorum-review` |
| Evidence map plus contradiction-preserving synthesis | Research swarm | `swarm/research-synthesis` |
| Competing architecture directions and one smallest next slice | Architecture swarm | `swarm/architect` |
| Bounded implementation assignment with scope critique | Development tasking | `swarm/development-tasking` |
| Multi-lens verdict on a caller-scoped ship claim | Readiness review | `swarm/review-readiness` |

Use `swarm/review-readiness` when the scope and ship claim are the inputs. It has no built-in release evidence collection or validation command step. If those are part of the request, use the `project-work` Skill instead.

Use different lenses for breadth and repeated independent judges for confidence. Combine both only for high-stakes work where the added cost is justified. `swarm/subagent-*` Recipes are maintained composition components; start from a primary Recipe unless building an intentional custom composition.

## Subagent tool and external harnesses

The bundled `swarm/subagent` defaults to Pi with the coordinator’s current model and thinking at launch. Keep local defaults and restrictions in the registered tool, not in the shared Recipe. `subagent` is both the persistent subagent tool and its configurator: the `description` and `profile:enum(...)` declare every enrolled Pi and external-harness profile, and the pinned flags in each `when` branch decide what one delegation may do. Keep it the single source of truth instead of repeating model or harness rules elsewhere, and prefer it over ad-hoc command strings when the profile set matters.

Enroll, migrate, update, audit, smoke-test or disable a profile inside this Skill: see [subagent harnesses](./references/subagent-harnesses.md), including [local ACP](./references/subagent-harnesses.md#local-acp-profile). Enroll an external harness only on explicit user instruction that names the harness, model, reasoning level, purpose and permission limits.

Enrolled external profiles join single delegations and multi-actor or quorum swarms under the same rules as Pi profiles: disjoint scopes, one writer per scope, isolated `cwd` for parallel writers, and coordinator-owned synthesis.

Roles import `user/subagent` (starter only if absent). Compose `swarm/harness-*` via `imports` or author a custom branch. Choose `profiles` for quorum voters, not a list of model overrides on a pinned runner. Preflight, merge, judge and normalization default to no tools; request an explicit allowlist only where necessary. A failed preflight stops fanout.

## Coordinator protocol

The coordinator owns the user’s outcome, not just the task list. Turn it into an observable acceptance check. For example, “the tab disappears after forwarding without another click” rules out a test that calls cleanup itself.

1. State the goal, non-goals, evidence standard, integration owner, and stop condition.
2. Partition work into disjoint read or write scopes. Give shared contracts one owner.
3. Before every delegation, including a single worker or retry, give the participant a bounded task card. **DO:** specify the goal, permitted scope, deliverable and verification. **DO NOT:** name excluded work, protected resources and forbidden side effects. **STOP:** define completion, when to escalate and what evidence to return. These are semantic requirements, not mandatory literal headings. Leave tactics to the participant within those boundaries.
4. Assign each participant an explicit execution profile and isolation mode under the reasoning-allocation contract.
5. Preflight required model/tool access before expensive fanout.
6. Launch independent work without cross-contaminating lenses. Do not let participants silently expand scope.
7. Retain failures, disagreements and partial results. Never duplicate an active owner’s work.
8. Merge through one named synthesizer or integrator. Resolve conflicts from explicit intent and invariants, not textual convenience.
9. Run fresh integrated validation and, for consequential outputs, an independent post-merge review.
10. Report complete, degraded, or insufficient-data status. Combine routine updates; surface material changes, unresolved risks and decisions the user actually needs to make.

## When a worker stalls

A blocked worker need not block the project. Follow `actors` to reconcile interrupted work first. Then change the next assignment based on the evidence:

- **Time ran out:** separate the surviving patch from its validation. Split long checks into independently reportable parts and verify their combined coverage.
- **Workers disagree:** find the smallest observation that distinguishes their explanations. If a mock passes, check whether it bypasses a production callback, guard or failure path. Do not settle a factual dispute by adding votes.
- **Capacity is scarce:** reduce concurrency, reuse verified results for unchanged inputs and reserve budget for integration. Do not assume a quota balance you cannot observe.
- **Authority or evidence is missing:** stop that operation. Advance independent work within scope; escalate only the decision you cannot safely make.

Keep one owner for each external action. Judge a change of tactics by verified progress, elapsed time and observable cost, not by launch count. Stop adding reviews once the agreed checks are met and no material contradiction remains.

For a handoff across sessions, retain the original acceptance check, the last verified result, any unresolved effects and the next decision. Name the artifact or revision a successor can check. A remembered result is a starting point for verification, not fresh authority to act. Link to retained evidence instead of copying a transcript.

## Scope and coordination rules

- One writable scope has one owner. Parallel readers may share a stable target.
- Public contracts, schemas, central configuration, and integration surfaces require exclusive ownership.
- Concurrent writers use disjoint paths, isolated worktrees, or declared patch/artifact outputs.
- Shared ledgers, lockfiles, generated contracts, metadata, schemas, release surfaces, and cross-domain configuration belong to one named integrator unless a task card transfers one surface to another exclusive owner.
- Participants record shared-surface and other out-of-scope needs in handoff instead of editing them opportunistically.
- Reasoning and model profiles are task-card inputs, not implicit properties of the whole swarm.
- Coordinator checkpoints are bounded decision requests, not free-form actor chat.
- Locks support scope ownership but do not replace coordinator judgement. Every lock must be bounded and releasable.
- One integrator owns merge order, conflict resolution, and final validation.
- A zero-conflict merge is not proof of semantic compatibility.

## Evidence and quorum rules

- Every material finding traces to inspected evidence or explicit uncertainty.
- Preserve minority high-impact findings and contradictions; consensus does not erase them.
- Keep reviewer evidence separate from merger findings.
- If successful evidence is below the requested threshold, return degraded or insufficient data instead of inventing quorum.
- Use a clean-context merger for serious quorum work. Use a fresh post-merge reviewer when the result drives code, security, architecture, money, governance, migrations, or release decisions.

See [review swarms](./references/review-swarms.md) for lens, quorum, synthesis, and conflict-evidence detail. See [development swarms](./references/development-swarm.md) for task cards, write ownership, handoffs, conflict reports, and integration.

## Stop rules

Stop or replan when scopes overlap, a participant needs an undeclared shared contract, evidence cannot meet the threshold, provider/tool preflight fails, conflict changes the architecture, no integrator owns the result, or integrated validation is unavailable. Do not compensate with extra agents, repeated blind retries, shared mutable work, or coordinator-written consensus unsupported by participant evidence.
