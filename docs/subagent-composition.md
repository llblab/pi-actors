# Subagent and Swarm Composition

Status: Shipped in `2.2.0`. Implemented: `imports` in `actors_tool_register`, deep `profile` merge and placeholder resolution across `imports`, bounded-default `swarm/harness-*` primitives (`harness-pi`, `harness-agy`, `harness-claude`, `harness-codex`, `harness-opencode`), thin `swarm/subagent`, explicit `user/<stem>` resolution with optional absent-only `fallback` and fail-closed `disabled`/cycle guards, `profile.supports_tools_allowlist` fail-closed enforcement, and unified `user/subagent` + `profile` routing across `swarm/subagent-*` roles and swarm topologies.

Related adopted baseline: [external-harness-actors.md](./external-harness-actors.md), [template-recipes.md](./template-recipes.md), [tool-registry.md](./tool-registry.md), [recipe-library.md](./recipe-library.md).

## Problem Statement

`2.1.0` established `~/.pi/agent/recipes/subagent.json` as the single persistent configurator and callable `subagent` tool, and intended user configurations to compose maintained Skill Recipes via `imports` instead of copying CLI flags. Three structural gaps currently prevent full composition in practice:

1. **`actors_tool_register` has no `imports` parameter.** Updating `subagent` through `actors_tool_register` forces inline `template` arrays with duplicated argv strings, `env` scrubs, `result_extract`, `timeout`, and `profile` metadata.
2. **No reusable harness-primitive layer in `skills/swarm/recipes/`.** `swarm/subagent` is a monolithic starter and ~17 `swarm/subagent-*.json` role Recipes hardcode `pi -p --model {model} --thinking {thinking} ...` directly.
3. **One-way resolution disconnects `swarm/*` from `~/.pi/agent/recipes/subagent.json`.** Skill Recipes can only reference `<skill>/<recipe>` or relative files; they cannot reference the user's configured `subagent` tool, so `swarm/lens-review`, `swarm/quorum-review`, `swarm/architect`, and sibling topologies bypass enrolled profiles, rate-limit rules, and external harnesses.

## Architectural Thesis: Progressive Multi-Level Abstraction

Composition must support reuse or override at **any** level of granularity rather than forcing a single rigid layer. Bundled primitives provide **bounded defaults**, not mandatory wrappers:

```text
Level 3 — Swarm Roles & Topologies (skills/swarm/recipes/)
  lens-review, quorum-review, architect, development-tasking,
  research-synthesis, review-readiness, subagent-review, subagent-preflight...
        │  imports: { "runner": "user/subagent" }
        │  passes semantic inputs only: profile, prompt, cwd, tools
        ▼
Level 2 — User Profile Configurator (~/.pi/agent/recipes/subagent.json)
  thin profile:enum(...) authority boundary, description/rate-limit notes,
  when-dispatched branches mixing Level-1 imports and/or Level-0 custom branches
        │  imports: { "pi": "swarm/harness-pi", ... }   (optional per branch)
        ▼
Level 1 — Bundled Harness Primitives (skills/swarm/recipes/harness-*.json)
  bounded defaults for compliant CLIs: mechanism only (argv, env scrub,
  result_extract, timeout, failure: "root", base profile metadata)
        │  (or bypassed completely)
        ▼
Level 0 — Raw Inline Branch / Custom User Recipe
  authored from scratch for custom, experimental, or flag-drifted CLIs
```

This forms a strict acyclic DAG (`Level 3 → Level 2 → Level 1`):

- **Zero policy in Level 1:** Bundled harness Recipes know *how* to invoke a CLI safely, never which models, providers, or quotas a user permits.
- **Zero CLI boilerplate in Level 2 (by default):** Users who want standard harnesses import Level-1 primitives and declare only profile IDs, pinned model/reasoning values, and operational limits in `description`. Users with custom CLIs or upstream flag changes can drop down to Level 0 for any individual branch without waiting for a `pi-actors` release.
- **Single authority boundary across single calls and swarms:** Updating `~/.pi/agent/recipes/subagent.json` immediately governs both direct `subagent(...)` tool calls and multi-actor `swarm/*` runs.

## Layer Contracts

### Level 1: Bundled Harness Primitives (`skills/swarm/recipes/harness-*.json`)

- **Mandatory core:** `swarm/harness-pi` — encapsulates `pi -p`, pinned `--model`, `--thinking`, optional `--tools` allowlist (`{tools?--tools:} {tools}`), `cwd`, `NO_COLOR`, `timeout`, `failure: "root"`, and base `profile` metadata (`kind: "builtin"`, `harness: "pi"`, `binary: "pi"`, `auth_mode: "native"`).
- **Optional bounded-default external primitives:** Un-enrolled, pure-mechanism Recipes for well-known compliant headless CLIs (such as `swarm/harness-agy`, `swarm/harness-claude`, `swarm/harness-codex`, `swarm/harness-opencode`), encapsulating verified argv order, paid-API-key `env` unsets, `stdin` transport where needed, `result_extract`, explicit `timeout`, `failure: "root"`, and base `profile` (`kind: "external_harness"`, `auth_mode: "native"`).
- **Enrollment invariant preserved:** Bundled Level-1 Recipes are **never** auto-registered as tools and never callable as subagents until the user explicitly imports and binds them in `~/.pi/agent/recipes/subagent.json`.
- **Replaceability:** Every Level-1 primitive is a bounded default; callers may override fields on the import node or bypass Level 1 with a Level-0 inline branch at any time.

### Level 2: Thin User Configurator (`~/.pi/agent/recipes/subagent.json`)

- Seeded from `swarm/subagent` on startup when absent (unchanged bootstrap contract). `swarm/subagent` itself composes `swarm/harness-pi` with `{current_model}` and `{current_thinking}`, preserving zero-config out-of-the-box behavior.
- Custom user configurations declare `imports` plus concise `when`-dispatched branches:

```json
{
  "description": "Launch an enrolled subagent. Active profiles: fast-worker (default), deep-reviewer (strict rate limits; avoid high fanout), external-sandbox.",
  "async": true,
  "imports": {
    "pi": "swarm/harness-pi",
    "ext": "swarm/harness-agy"
  },
  "args": [
    "profile:enum(fast-worker,deep-reviewer,external-sandbox)=fast-worker",
    "prompt:string",
    "cwd:path",
    "tools:string"
  ],
  "defaults": {
    "cwd": ".",
    "tools": ""
  },
  "template": [
    {
      "label": "fast-worker",
      "when": "profile == fast-worker",
      "name": "pi",
      "values": {
        "model": "<provider>/<fast-model>",
        "thinking": "high",
        "prompt": "{prompt}",
        "cwd": "{cwd}",
        "tools": "{tools}"
      }
    },
    {
      "label": "deep-reviewer",
      "when": "profile == deep-reviewer",
      "name": "pi",
      "values": {
        "model": "<provider>/<deep-model>",
        "thinking": "high",
        "prompt": "{prompt}",
        "cwd": "{cwd}",
        "tools": "{tools}"
      }
    },
    {
      "label": "external-sandbox",
      "when": "profile == external-sandbox",
      "name": "ext",
      "values": {
        "model": "<external-model-id>",
        "prompt": "{prompt}",
        "cwd": "{cwd}"
      }
    }
  ]
}
```

### Level 3: Swarm Roles and Topologies (`skills/swarm/recipes/`)

- Role Recipes (`subagent-prompt`, `subagent-review`, `subagent-merge`, `subagent-judge`, `subagent-critic`, `subagent-verify`, `subagent-plan`, `subagent-evidence-map`, `subagent-contradiction-map`, `subagent-task-card`, `subagent-checkpoint`, `subagent-followup`, `subagent-normalize`, `subagent-artifact`, `subagent-conflict-report`, `subagent-tools`, `subagent-preflight`) stop embedding raw `pi -p` commands.
- Instead, each role Recipe imports `user/subagent` and owns only its prompt framing, output format, and acceptance contract (`ACTOR_REVIEW_RESULT`, lens/evidence/risk policy).
- Topologies (`lens-review`, `quorum-review`, `architect`, `development-tasking`, `research-synthesis`, `review-readiness`) route roles by `profile` (e.g. `profile`, `reviewer_profile`, `verifier_profile`, `merger_profile`, `judge_profile`; empty default inherits the default profile declared in `subagent.json`) rather than exposing raw `model`/`thinking` overrides that could bypass enrolled policy.
- `swarm/subagent-preflight` validates the selected `profile` through the same `user/subagent` boundary instead of assuming a Pi-only backend.

## Minimal Kernel Changes Required

### 1. `imports` Support in `actors_tool_register`

- Extend `actors_tool_register` (`lib/tools-register.ts`, `lib/registry.ts`) with an optional `imports: Record<string, string>` parameter alongside `template`.
- Keep source-mode exclusivity: `imports` is valid only with `template` (rejected with `from` or `draft`).
- Validate every import target through the existing recipe-resolution pipeline on admission and persist `imports` verbatim in the saved Recipe JSON rather than flattening imported templates inline.

### 2. Deep `profile` Merge and Placeholder Resolution on Import Expansion

- In `lib/recipes-references.ts` (`expandImportNodes` / `applyDefaultsToTemplate`) and `lib/model-context.ts`:
  - Merge `profile` metadata objects cleanly across imported base primitives and caller branch overrides (preserving `kind`, `harness`, `binary`, `auth_mode`, `isolation`, `capabilities` from Level 1 while adding/overriding `model`, `reasoning`, `check_command` from Level 2).
  - Resolve placeholder-bound `profile` fields (such as `model: "{model}"`, `reasoning: "{thinking}"`) against resolved branch values so active-branch `model_policy`, launch receipts, `steps.json`, and `/actor-inspector` report truthful provenance.
  - Retain all fail-closed checks on `external_harness` (`timeout` required, `auth_mode: "native"` only).

### 3. Explicit `user/<name>` Reference Namespace

- Add an explicit `user/<stem>` reference form in `lib/recipes-references.ts` resolving to `<recipeRoot>/<stem>.json` (unambiguously separated from `<skill>/<recipe>` and relative `.json`/`.md` paths).
- **Fail-closed safety rules:**
  - If `<recipeRoot>/<stem>.json` exists with `disabled: true`, admission MUST fail closed (`swarm/*` cannot bypass a disabled `subagent`).
  - If `<recipeRoot>/<stem>.json` exists and is invalid, admission MUST fail closed with diagnostics.
  - Resolution cycles (e.g. `user/subagent → swarm/subagent-review → user/subagent`) MUST fail closed via the existing resolution `stack`.
  - If `<recipeRoot>/subagent.json` has not been seeded yet, behavior must be explicit (either fail-closed until seeded or explicit fallback only where declared — never silent ambient substitution).

### 4. Fail-Closed `tools` Allowlist Guard for Harnesses Without Allowlists

- When a caller or Level-3 swarm role passes a non-empty `tools` allowlist (for example, a read-only review allowlist) to a profile whose harness does not support tool restriction, execution MUST **fail closed** at admission/preflight rather than silently dropping `tools` and running with broader permissions.
- Harnesses declare allowlist capability explicitly (either via template/arg contract or `profile` capability metadata) so read-only isolation guarantees are never fabricated.

## Rollout Slices and Validation

### Slice 1 — Composable `subagent.json` and Level-1 Harness Primitives

- Add `imports` to `actors_tool_register` (`lib/tools-register.ts`, `lib/registry.ts`).
- Add `profile` deep-merge and placeholder resolution in `lib/recipes-references.ts` and `lib/model-context.ts`.
- Add `swarm/harness-pi` and bounded-default un-enrolled external harness primitives (`swarm/harness-*`) in `skills/swarm/recipes/`.
- Refactor `skills/swarm/recipes/subagent.json` to compose `swarm/harness-pi`; update `skills/swarm/references/subagent-harnesses.md` and `skills/actors/references/persistent-tools.md`.
- **Verify:** `recipes-references`, `tools-register`, `model-context`, and `agent-journeys` test suites, Skill Recipe QA (`validate-recipe`), and live `subagent` smoke tests on thin `imports`-based `subagent.json`.

### Slice 2 — Unified `user/subagent` Routing Across `swarm/*`

- Add `user/<name>` resolution in `lib/recipes-references.ts` with fail-closed `disabled: true`, invalid-file, and cycle-detection coverage.
- Enforce fail-closed handling when non-empty `tools` targets a harness without allowlist support.
- Refactor `skills/swarm/recipes/subagent-*.json` and top-level swarm topologies (`lens-review`, `quorum-review`, `architect`, `development-tasking`, `research-synthesis`, `review-readiness`) to import `user/subagent` and route via `profile`.
- Align `swarm/subagent-preflight` with profile-based routing.
- **Verify:** Resolver/cycle/disabled/tools-refusal tests, full Skill Recipe QA across all bundled Skills, and end-to-end swarm review execution routed through user-enrolled `subagent.json` profiles.

## Non-Goals

- Outside the `2.0.0` release gate (`K.8`, `F1.7`, `U1`).
- No auto-discovery or auto-enrollment of installed external CLIs.
- No hardcoded per-vendor TypeScript providers or SDK dependencies in `pi-actors`.
- No second actor or profile registry outside `~/.pi/agent/recipes/`.
