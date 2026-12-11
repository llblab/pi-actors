---
name: project-work
description: Use for repository health inspection, project summaries, documentation maintenance, release-readiness evidence, or bounded run-operation reports.
---

# Project Work

Use this Skill to produce bounded project evidence and plans. For generic Recipe execution, Run lifecycle, persistence, or multi-actor methodology, follow `actors` and, when applicable, `swarm`; this Skill only selects project workflows.

## Choose the primary workflow

| Intended result | Recipe | Boundary |
| --- | --- | --- |
| Repository status, recent history, docs surface, validation, and risks | `project-work/repo-health` | Runs the caller-supplied trusted validation command |
| Documentation consistency review and maintenance plan | `project-work/docs-maintenance` | Evidence and plan only; does not edit documentation |
| Multi-lens release verdict with blockers and degraded-confidence evidence | `project-work/release-readiness` | Readiness only; does not publish |
| Evidence-only release summary and PR-body draft | `project-work/release-summary` | No commit, PR, merge, tag, publish, or external release action |
| Bounded report over existing actor Run state | `project-work/run-ops` | Read-only report; pass `run` to include one Run's recent Trace; does not send Control or mutate Runs. To override `state_root`, follow the `actors` Skill's `run-ops-snapshot` root contract under Caller and runtime ownership. |
| Quietly wait for GitHub PR checks | `project-work/gh-pr-watch` | Suppresses intermediate `--watch` refresh ticks and prints only the final `gh pr checks` summary with the watch exit code |
| Quietly wait for a GitHub Actions workflow run | `project-work/gh-run-watch` | Suppresses intermediate `gh run watch` ticks and prints only the final `gh run view` summary with the watch exit code |

Choose `project-work/release-readiness` for a repository and release version: it gathers changelog, package and Skill evidence, runs the selected validation command, then reviews that evidence. For independent review of an already scoped ship claim without that release prelude, use `swarm/review-readiness`. Choose `release-summary` when you need a concise summary rather than independent review. For recurring use, follow the persistent-capability workflow in `actors`; do not copy the composition.

## Inputs and evidence

- Scope every workflow to the caller-selected repository, docs directory, or Run state. Release workflows require the `version` they check.
- The five workflows with agent stages use `user/subagent` through their imported roles. Use `profile` for a single route. For release readiness set `reviewer_profile`, `verifier_profile`, `merger_profile` and `judge_profile` separately. Omission uses the enrolled default. These choices do not change deterministic steps.
- Treat `validation_command` as trusted executable input. Do not invent or broaden it.
- Each workflow's report is the Run's output: it arrives with the completion and stays in `stdout.txt`. These workflows write no files; to keep a report at your own path, save it yourself or compose the workflow with `actors/file-write`.
- Preserve degraded or insufficient evidence. Never turn partial reviewer output into consensus or an unavailable `run-ops` Trace selection into an empty history.
- Release outputs are evidence, not publication authority.

## Supporting Recipes

`git-status`, `git-log`, `changelog-head`, `changelog-section`, `markdown-index`, `package-summary`, and `skill-summary` support the primary workflows. Use one directly only when its narrow deterministic output is the requested result; otherwise start from a primary workflow and avoid rebuilding its composition manually.

## Stop rules

Stop when repository scope, version, validation command, or model policy is ambiguous. Do not edit docs from a `docs-maintenance` plan, publish from release evidence, or send Run Controls from `run-ops`. Hand those operations to their owning protocol after explicit authorization.
