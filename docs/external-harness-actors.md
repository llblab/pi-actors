# External Harness Actors

Status: Shipped in `2.1.0`. Implemented: Recipe/Template Recipe fields `cwd`, `stdin`, `env`, `when` equality, `result_extract`, `profile`, the `actors_tool_register` `disabled` toggle, Active Recipe Memory (`description` → `promptSnippet` projection into `<tools>`), automatic seeding of `~/.pi/agent/recipes/subagent.json` from the logical `swarm/subagent` component, `swarm`/`actors` Skill integration, deterministic source/packed stub-harness journeys, and live Antigravity `agy` JSON-envelope verification.

Shipped follow-up (`2.2.0`): [subagent-composition.md](./subagent-composition.md) adds the multi-level composable subagent DSL (`imports` in `actors_tool_register`, bounded-default `swarm/harness-*` primitives, thin `subagent.json`, `supports_tools_allowlist` guard, and unified `user/subagent` routing across `swarm/*`).

## Concept and Architectural Thesis

An **Actor** in `pi-actors` is an abstraction over a runnable local execution environment, not exclusively over a Pi session or model:

```text
Recipe --spawn--> Run
Run = Recipe + Trace + Control
```

Today, Pi subagents are already ordinary Recipes (`skills/swarm/recipes/subagent-*.json`) invoking `pi -p`. All Pi-specific runtime behavior (`inheritPiModelArgs`, `appendRecipeContextToPiArgs`, `attachPiSessionDir`, `materializePiPrintPromptArg`, `piPrintResponseMode`) is isolated behind one predicate (`lib/recipes-context.ts:isPiCommand`) and one classification seam in `scripts/async-runner.mjs`.

**Core design decision:** Do not build a parallel external-subagent runtime, a second actor registry, or hardcoded per-harness TypeScript providers. Instead, expose **one unified persistent top-level Recipe tool: `~/.pi/agent/recipes/subagent.json` (`subagent`)**, seeded directly from the bundled Skill Recipe **`swarm/subagent`** by logical Skill identity (never by hardcoded filesystem path) during extension initialization when `swarm/subagent` is active and `~/.pi/agent/recipes/subagent.json` does not yet exist, and maintained/extended through the **`swarm` Skill** via `actors_tool_register`.

This also exercises and validates direct Skill-to-tool installation (`from: "swarm/subagent"`) on initialization using the same locked admission, foreign-collision guard, and activation pipeline as manual `actors_tool_register`. Existing user-modified or `disabled: true` `subagent.json` files are never overwritten. When the user later enrolls external harnesses, `~/.pi/agent/recipes/subagent.json` composes `swarm/subagent` via `imports` for the `pi` branch rather than copying Pi command flags.

`~/.pi/agent/recipes/subagent.json` is simultaneously:
- the **single machine-readable configurator** declaring which harnesses, models, reasoning levels, permission flags, timeouts, and result extractors are explicitly enrolled and permitted;
- the **strict runtime schema contract** (`profile:enum(pi, ...)`), ensuring the main agent can delegate autonomously only to enrolled profiles without widening authority, switching models, or triggering paid API fallback;
- and the **callable cross-session Pi tool `subagent`**, automatically loaded by `lib/runtime.ts` at every session start.

### Why One Unified `subagent` Recipe Tool (`~/.pi/agent/recipes/subagent.json`)

1. **Single source of truth without tool-list explosion or memory duplication.** One top-level Recipe holds every enrolled subagent profile (Pi and any explicitly enrolled external harnesses) as conditional `when: "profile == <id>"` branches. Its `description` is projected directly into Pi's tool `promptSnippet` (`<tools>` system-prompt block), mirroring how Skill `description` works in `<available_skills>`: every new session automatically sees `subagent` and its enrolled profiles/boundaries in context without duplicating config into external agent memory. No second registry is created, and adding profiles does not clutter the host with N separate tool definitions.
2. **Authority boundary by construction.** Fixed CLI flags (`--model`, `--effort`, `--sandbox`, permission mode, `--output-format`) live in each branch's pinned `template`, not in caller-exposed `args`. Because `command-templates.ts` executes with `shell: false`, the main coordinator delegates autonomously within enrolled boundaries and cannot inject flags, escalate permissions, change models, or trigger a paid fallback at call time.
3. **Zero external harnesses before enrollment.** The starter `skills/swarm/recipes/subagent.json` contains only the default Pi profile (`profile:enum(pi)=pi`). No external harnesses are auto-discovered or auto-registered; each external profile is added to `~/.pi/agent/recipes/subagent.json` strictly on explicit user instruction.
4. **Full kernel reuse.** Every `subagent` invocation automatically inherits flat session-scoped Run storage (`tmp/pi-actors/<session-hash>/<run>/`), immutable `run_instance_id` fencing, process-tree timeout/kill (`SIGTERM` → `SIGKILL`), byte-exact stream captures (`stdout.txt`/`stderr.txt`), bounded completion cards, `trace.jsonl`, `actors_inspect`, `/actor-inspector`, `actors_control_apply action=kill`, session-shutdown teardown, `PI_ACTORS_DELIVERY_*` recursion fencing, and 28-day retention cleanup.
5. **Harness agnosticism.** Onboarding any future compliant CLI harness requires zero changes to `pi-actors` source code — only adding/updating a declarative branch inside `~/.pi/agent/recipes/subagent.json` via `actors_tool_register`. Standalone per-harness Recipes remain equally supported by the same generic primitives whenever explicitly desired.

## Minimal Evolutionary Changes to `pi-actors`

Empirical inspection of five installed CLIs (`agy` 1.5.27, `claude` 2.1.339, `codex` 0.174.0, `opencode` 2.4.1, `pi` 1.9.0) alongside the `pi-actors` codebase shows that external harness CLIs already execute as Recipes today, with four small, harness-agnostic gaps. Every addition below is additive, backward-compatible, and useful for ordinary Recipes as well.

### 1. Declarative Execution Context on Command-Template Nodes (`cwd`, `stdin`, `env`)

Added to `CommandTemplateObjectConfig` (`lib/command-templates.ts`), preserved in `lib/recipes-references.ts`, and threaded through `lib/execution.ts`:

- **`cwd?: string`** — placeholder-expanded working directory for the node (resolved against launch `cwd` when relative; fails closed if absent or not a directory). Required because `agy`, `claude`, and `pi` have no working-directory CLI flag and inherit process `cwd`; also enables parallel write isolation in separate worktrees or directories without shell wrappers.
- **`stdin?: string`** — explicit UTF-8 input template for a leaf command (e.g., `"{prompt}"`). When set, feeds that string directly to child stdin instead of ignoring stdin; when omitted, existing sequence-pipe semantics stay unchanged. Avoids OS per-argument length limits (Linux `MAX_ARG_STRLEN` = 128 KiB) for stdin-capable harnesses (`claude -p`, `codex exec -`, `agy --input-format stream-json`) and supports optional spill/recording (`step-N.stdin.txt`) in `steps.json`.
- **`env?: Record<string, string | null>`** — declarative child-environment overlay:
  - `string` value sets a placeholder-expanded operational variable (for example `"NO_COLOR": "1"`, `"CI": "1"`).
  - `null` value **unsets** that variable from the inherited child environment.
  - **Immutable kernel fencing:** `PI_ACTORS_DELIVERY_*` variables cannot be unset or overridden by Recipe `env` (rejected at admission and re-applied last by the runner).
  - **Anti-paid-fallback guard:** Unsetting ambient API keys (`"GEMINI_API_KEY": null`, `"GOOGLE_API_KEY": null`, `"ANTHROPIC_API_KEY": null`, `"OPENAI_API_KEY": null`) enforces native subscription authentication and prevents silent fallback to paid API billing.
  - **No secrets in Recipes:** `recipes:qa` and `recipe-projection.ts` warn/redact non-null credential-looking literals in `env`; `null` unsets are always clean.

### 2. Declarative Branch Dispatch (`when` equality) and Result Extraction (`result_extract`)

- **Exact string comparison in `when`** (`lib/command-templates.ts:shouldRunCommandTemplateNode`, `lib/schema.ts:collectWhenDeclarations`, `lib/execution.ts`):
  - Extend `when` beyond bare boolean truthiness to support exact `==` and `!=` comparisons (for example `"profile == agy-neon-high"` or `"{profile} == pi"`, with optional single/double quotes on the right-hand literal).
  - Preserve `stdin: undefined` when a `when`-skipped sequence step emits no command so downstream branches that do not declare `stdin` keep `stdio: ["ignore", ...]` cleanly instead of receiving an empty piped stdin.
  - This allows a single Recipe (`~/.pi/agent/recipes/subagent.json`) to dispatch across any number of enrolled harness profiles declaratively with zero code changes.

- **Declarative result extraction (`result_extract`)** added to `CommandTemplateObjectConfig` / `TemplateRecipeDefinition` and executed at the existing `publishCommandStreams` / `describeRunOutput` seam in `scripts/async-runner.mjs`:

```json
"result_extract": {
  "from": "stdout",
  "format": "json",
  "text_path": "response",
  "status_path": "status",
  "ok_values": ["SUCCESS"],
  "error_path": "is_error"
}
```

Supported modes:

- `from: "stdout" | "file"` (`path` required for `"file"`, placeholder-expanded such as `"{state_dir}/final.md"`, bounded by existing path/containment rules).
- `format: "text" | "json"` (default `"text"`).
- `text_path`: dot-path to the final string response in a JSON object (e.g., `"response"` for `agy`, `"result"` for `claude`).
- Optional `status_path` + `ok_values` and/or `error_path` (truthy boolean or non-empty error string): fail closed (`failed`) even when the CLI exits `0` (critical for harnesses that return exit `0` with error envelopes or partial timeouts).

Semantics:

- Raw process stdout remains preserved in `step-N.stdout.txt` (keeping usage stats, session IDs, and diagnostics inspectable).
- Extracted final text is written to root `stdout.txt` and bound with `text_basis: "actor_response"` through `runs-outcomes.ts:describeRunOutput`, matching Pi subagent completion cards.
- Missing files, invalid JSON, missing string fields, or error/non-OK status fail the Run closed rather than publishing corrupted output as `done`.

### 3. Declarative Actor Metadata (`profile`), Tool Enable/Disable (`disabled`), and `description` → `promptSnippet` Context Injection

- **Recipe `description` injected into `<tools>` via `promptSnippet`:** `lib/tools-local.ts:createRuntimeToolDefinition` projects an authored Recipe `description` as the tool's `promptSnippet` (condensed to one line), falling back to the generic `Start async template recipe: <name>` string only when the description is absent or empty. Registered Recipe tools are therefore self-describing in Pi's system prompt exactly like Skill `description` entries in `<available_skills>`, without duplicating actor catalogs into external memory.
- **Atomic disable/enable via `actors_tool_register`:** `TemplateRecipeDefinition.disabled` already exists in `recipes-references.ts`, `recipes-discovery.ts`, and `async-runs.ts` (disabled Recipes remain persisted, are excluded from active tools, and refuse `actors_spawn`). Expose optional `disabled?: boolean` on `actors_tool_register` (with `update=true`) so agents can disable, re-enable, update, and delete enrolled actors atomically without editing Recipe files directly. Surface disabled Recipes distinctly in registry inspection without altering existing active-tool listing compatibility.
- **Optional non-executing `profile` block on `TemplateRecipeDefinition`:** Machine-readable metadata separated from semantic model prose (`description`), validated at admission, projected read-only in Actor Inspector and `actors_inspect` (through existing privacy/redaction rules), and never used as execution authority:

```json
"profile": {
  "kind": "external_harness",
  "harness": "antigravity",
  "binary": "agy",
  "harness_version": "1.5.27",
  "model": "gemini-4-neon-high",
  "reasoning": "high",
  "capabilities": ["research", "execution"],
  "isolation": "sandbox",
  "auth_mode": "native",
  "check_command": "agy usage --output-format json"
}
```

  `profile` enables:
  1. Auditable inspection of enrolled actors' harness, model, reasoning, isolation, and optional read-only quota/health check command without scraping `description` text.
  2. Accurate risk labeling (`risk.network`, `risk.external_side_effect`) in `command-templates.ts:getLeafCommandTemplateRiskLabels`.
  3. Targeted QA validation in `validate-recipe.mjs` (requiring explicit `timeout`, forbidding `auth_mode` outside `"native"`, flagging non-null secret-like `env` literals).

### 4. Unknown-Field Diagnostics

`readResolvedRecipeConfig` ignores unrecognized keys for backward compatibility; `skills/actors/scripts/validate-recipe.mjs` QA therefore reports unknown Recipe and command-template keys explicitly, so a misspelled declarative key (`working_dir`, `env_vars`, `extract_result`) fails validation instead of silently doing nothing.

## Declarative Contract Coverage Matrix

| Contract requirement | Mechanism in `pi-actors` (`2.1.0`) |
| --- | --- |
| Actor ID | Persistent Recipe filename / tool name in `~/.pi/agent/recipes/<id>.json` |
| Harness & CLI interface | Shell-free `template` argv + optional `profile.{harness,binary,harness_version}` |
| Model & reasoning profile | Pinned CLI flags in `template` (non-overridable at call time) + `profile.{model,reasoning}` |
| Purpose & capabilities | Model-facing `description` + `profile.capabilities` |
| Launch rules | `async: true`, `args`, `defaults`, `template`, `cwd`, `stdin`, `env` |
| Task transport | Argv `{prompt}`, `stdin: "{prompt}"`, or file reference for large task cards |
| Result retrieval | Raw `stdout.txt`, `result_extract` (`stdout` or `file`, `text` or `json`), declared `artifacts` |
| Working directory & context | Node `cwd` + declared `artifacts` + task card context |
| Authority constraints | Pinned sandbox/permission/tool flags in `template`; fixed non-caller flags; `env` key unsets |
| Timeout & cancellation | Authoritative `pi-actors` node `timeout` (`SIGTERM` → `SIGKILL` process tree) + `actors_control_apply action=kill` + session-shutdown kill |
| Completion rules | Existing `async-runner.mjs` + `runs-outcomes.ts` + fail-closed `result_extract` + completion cards |
| Optional quota monitoring | Optional read-only `profile.check_command` (or companion read-only check Recipe) |
| Disable / update / delete | `actors_tool_register` (`disabled`, `update=true`, `template=null`) |

## Empirical 5-Harness CLI Baseline

Observed strictly read-only (`--version`, `--help`, subcommand `--help`, and documented read-only metadata commands; zero agent inference, zero auth file access):

| Capability | `agy` 1.5.27 | `claude` 2.1.339 | `codex` 0.174.0 | `opencode` 2.4.1 | `pi` 1.9.0 |
| --- | --- | --- | --- | --- | --- |
| Headless command | `agy -p "<prompt>"` (`-p` takes value) | `claude -p "<prompt>"` (`-p` boolean) | `codex exec "<prompt>"` | `opencode run "<msg>"` | `pi -p "<prompt>"` |
| Prompt via argv | Flag value `-p`/`--print`/`--prompt` (positional rejected, exit 2) | Positional | Positional (`-` = stdin) | Positional | Positional / `@file` |
| Prompt via stdin | Implicit when no flag, or `--input-format stream-json` (`-p -` is not stdin) | Yes (`-p` reads stdin) | Yes (or `-`) | Undocumented | Undocumented |
| Model / reasoning | `--model`, `--effort none\|low\|medium\|high\|xhigh\|max` | `--model`, `--effort` | `-m`, `-c model_reasoning_effort=…` | `-m provider/model#variant` | `--model`, `--thinking` |
| Tool / permission bounds | `--sandbox`, `--disable-slash-commands`, `--settings`, `--dangerously-skip-permissions` (no `--tools` allowlist) | `--tools`, `--allowedTools`, `--disallowedTools`, `--permission-mode` | `-s read-only\|workspace-write\|danger-full-access` | `--auto` | `--tools`, `--no-tools`, `--exclude-tools` |
| Working directory | Inherits `cwd` (`--add-dir` expands workspace) | Inherits `cwd` (`--add-dir`) | `-C/--cd <DIR>` | Inherits `cwd` | Inherits `cwd` |
| Structured output | `--output-format text\|json\|stream-json`, `--json-schema` | `--output-format text\|json\|stream-json`, `--json-schema` | `--json` (JSONL), `-o <FILE>`, `--output-schema` | `--format default\|json` | `--mode text\|json\|rpc` |
| Ephemeral session | None (writes conversation history) | `--no-session-persistence` | `--ephemeral` | `--archived` | `--no-session` |
| Read-only status / quota | `agy usage --output-format json`, `agy models` | `claude auth status`, `claude doctor` | `codex doctor` | `opencode auth list`, `opencode models` | `pi auth check`, `pi --list-models` |

## Practical Case Study: Antigravity (`agy` 1.5.27)

### Compliance and Official Interface

- Installed binary: `/home/llb/.local/bin/agy` (`1.5.27`), standalone official Antigravity CLI with headless `-p` / `--print` / `--prompt` mode.
- Vendor policy (Antigravity Terms Section 6): invoking `agy -p` as a subprocess/subagent from a local orchestration harness using the user's native Antigravity login is permitted; extracting or reusing OAuth tokens, proxying models, or sharing subscriptions is forbidden.
- Auth check: native Google OAuth managed strictly by `agy`; `pi-actors` and its Skills never read `~/.config/antigravity` or credentials.

### Observed Quirks Handled Without Harness-Specific Code

1. **`-p` requires the prompt as its value; positional prompt fails with exit `2`.** Handled by `"template": "agy -p {prompt} ..."`.
2. **No `--cwd` flag.** Handled by universal `"cwd": "{cwd}"`.
3. **`--print-timeout` exits `0` with partial output on timeout.** Do not rely on `--print-timeout`; enforce wall-clock limits through `pi-actors`'s node `timeout`, which kills the process tree and reliably reports failure.
4. **JSON envelope (`{ status, response, usage, conversation_id, duration_seconds }`).** Handled by universal `result_extract` (`text_path: "response"`, `status_path: "status"`, `ok_values: ["SUCCESS"]`), failing closed if `status !== "SUCCESS"` even on exit `0`.
5. **No `--tools` allowlist; print mode soft-denies unapproved interactive tool prompts.** Research actors enroll with `--sandbox --disable-slash-commands`. If the user requests non-interactive execution/write authority, the enrollment flow must disclose the trade-off and obtain explicit user authorization for the chosen permission mode (`--sandbox` + `--settings` vs `--dangerously-skip-permissions`) — never enabling bypass flags silently.
6. **No ephemeral flag.** Print runs persist conversation history in Antigravity's store; disclose this at enrollment (users may clean manually via `agy conversations clean`).
7. **Ambient API-key fallback guard.** Set `env` unsets (`"GEMINI_API_KEY": null`, `"GOOGLE_API_KEY": null`, `"GOOGLE_AI_API_KEY": null`, `"ANTHROPIC_API_KEY": null`, `"OPENAI_API_KEY": null`) so `agy` cannot silently fall back to ambient paid API keys.
8. **Model verification & quota check.** Enrollment runs read-only `agy models` (verified models include `gemini-4-neon-{low,medium,high,xhigh}` — note that effort-suffixed model IDs already encode reasoning effort and reject a conflicting `--effort` flag) and records optional `agy usage --output-format json` as `profile.check_command`. Verified live on `agy` 1.5.27: `agy -p ... --model gemini-4-neon-high --sandbox --disable-slash-commands --output-format json` returns `{"conversation_id":"...","status":"SUCCESS","response":"...","duration_seconds":...,"num_turns":1,"usage":{...}}` (and `"error"` on failure).
9. **Large prompts & background daemons.** Keep inline `-p` prompts well below Linux's 128 KiB `MAX_ARG_STRLEN` (write large briefs to a file in the workspace and pass a concise prompt pointing to it). Note in the task contract that Antigravity background tasks (such as dev servers) can outlive a turn and must not be left running; `pi-actors` process-tree cleanup remains cooperative until C1–C3 OS-sealed scope closure ships.

### Illustrative Unified `subagent` Configurator Profile (Target `2.1.0` Schema)

Not registered automatically; illustrates how `~/.pi/agent/recipes/subagent.json` serves as both the live tool and declarative configurator for Pi plus explicitly enrolled external harnesses (Antigravity, Claude Code, Codex CLI, OpenCode) with zero harness-specific code:

```json
{
  "description": "Launch an enrolled subagent (Pi or explicitly enrolled external harness). Active profiles: pi (default Pi subagent via swarm/subagent), agy-neon-high (Antigravity gemini-4-neon-high, high effort, sandboxed research & execution, native auth, no paid fallback).",
  "async": true,
  "imports": {
    "pi_subagent": "swarm/subagent"
  },
  "args": [
    "profile:enum(pi,agy-neon-high)=pi",
    "prompt:string",
    "cwd:path=.",
    "tools:string="
  ],
  "cwd": "{cwd}",
  "template": [
    {
      "name": "pi_subagent",
      "when": "profile == pi",
      "failure": "root",
      "values": {
        "prompt": "{prompt}",
        "tools": "{tools}"
      }
    },
    {
      "label": "agy-neon-high",
      "when": "profile == agy-neon-high",
      "failure": "root",
      "timeout": 600000,
      "env": {
        "NO_COLOR": "1",
        "GEMINI_API_KEY": null,
        "GOOGLE_API_KEY": null,
        "GOOGLE_AI_API_KEY": null,
        "ANTHROPIC_API_KEY": null,
        "OPENAI_API_KEY": null
      },
      "template": "agy -p {prompt} --model gemini-4-neon-high --sandbox --disable-slash-commands --output-format json",
      "result_extract": {
        "from": "stdout",
        "format": "json",
        "text_path": "response",
        "status_path": "status",
        "ok_values": ["SUCCESS"],
        "error_path": "error"
      },
      "profile": {
        "kind": "external_harness",
        "harness": "antigravity",
        "binary": "agy",
        "harness_version": "1.5.27",
        "model": "gemini-4-neon-high",
        "reasoning": "high",
        "capabilities": ["research", "execution"],
        "isolation": "sandbox",
        "auth_mode": "native",
        "check_command": "agy usage --output-format json"
      }
    }
  ]
}
```

Additional enrolled profiles simply append another `when: "profile == <id>"` branch and add `<id>` to `profile:enum(...)`:

- **Claude Code branch:** `when: "profile == claude-opus-ro"`, `stdin: "{prompt}"`, `env: { "ANTHROPIC_API_KEY": null }`, `template: "claude -p --model opus --effort high --no-session-persistence --tools Read,Grep,Glob --output-format json"`, `result_extract: { "from": "stdout", "format": "json", "text_path": "result", "error_path": "is_error" }`.
- **Codex CLI branch:** `when: "profile == codex-high"`, `stdin: "{prompt}"`, `env: { "OPENAI_API_KEY": null }`, `template: "codex exec - --model gpt-5 -c model_reasoning_effort=high -s workspace-write --ephemeral -o {state_dir}/final.md"`, `result_extract: { "from": "file", "path": "{state_dir}/final.md", "format": "text" }`.
- **OpenCode branch:** `when: "profile == opencode-high"`, `template: "opencode run --model provider/model#high {prompt}"`, `result_extract: { "from": "stdout", "format": "text" }`.

## Skill Architecture Decision

**Decision (operator-approved): Integrate directly into the existing bundled Skills (`swarm` and `actors`); do not create a separate `external-actors` Skill.**

| Skill | Responsibility | What changes |
| --- | --- | --- |
| `swarm` (existing) | Owns subagent topology, the unified `subagent` Recipe tool/configurator (`skills/swarm/recipes/subagent.json` → `~/.pi/agent/recipes/subagent.json`), and the SXC external-harness enrollment, audit, smoke-test, lifecycle, and delegation workflow | Adds maintained starter `skills/swarm/recipes/subagent.json` (Pi-only default), operational reference `skills/swarm/references/subagent-harnesses.md` (discovery, compliance, enrollment into `subagent`, smoke test, disable/remove, optional quota check, optional memory routing pointer), and concise integration in `skills/swarm/SKILL.md` |
| `actors` (existing) | Generic `pi-actors` mechanics: Recipes, persistent tools, Run lifecycle, Trace, Control, inspection | Documents the generic Recipe fields (`cwd`, `stdin`, `env`, `when ==/!=`, `result_extract`, `profile`) and `actors_tool_register` `disabled` in `skills/actors/references/recipes.md` and `persistent-tools.md`, plus one routing pointer to `swarm` for the `subagent` tool and external-harness enrollment |

Rationale:

- `actors` stays generic (spawning and managing arbitrary actors/services/tools).
- `swarm` naturally owns subagent topology, coordinator/subagent delegation, and therefore installing and configuring the unified `~/.pi/agent/recipes/subagent.json` tool/configurator.
- Preserves the lean four-Skill structure (`actors`, `swarm`, `music-player`, `project-work`) with zero duplicate Skills ("one entity, one place").
- Once `subagent` is installed/updated, it appears natively as a callable Pi tool in every future session with its live `profile:enum(...)` contract; an optional concise note in agent memory (when the host supports memory) can point to `subagent` without duplicating profile definitions.

## Compliance, Isolation, and Graceful Degradation

- **Explicit enrollment only:** Never auto-discover or auto-register installed CLIs. Enrollment requires an explicit user request specifying harness, model, reasoning profile (if applicable), purpose, and permission level.
- **Official interfaces & native auth only:** Refuse unofficial OAuth adapters, token extraction, private inference endpoints, subscription workarounds, or silent paid API fallback. Report incompatibility or missing headless support honestly rather than working around it.
- **No silent privilege escalation:** Dangerous permission-bypass flags (e.g., `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`) must never be added without explicit user approval during enrollment, and must never be exposed as caller-overridable args.
- **Parallel write isolation:** Parallel read/research external actors may share a stable directory; parallel writers must receive disjoint `cwd` worktrees/directories or emit patch/artifact outputs integrated by the coordinator.
- **Recursion guard:** Immutable `PI_ACTORS_DELIVERY_*` lineage blocks nested `pi-actors` spawns; Recipes and task cards constrain external harnesses from recursive external delegation and enforce bounded `timeout`.
- **Graceful degradation:** Missing binaries, expired native auth, quota exhaustion, or malformed JSON responses fail the Run closed with actionable diagnostics (`actors_inspect` / `stderr.txt` / optional `check_command`) without silent paid fallback or automatic retries that widen scope.

## Non-Goals

- No hardcoded harness providers or vendor SDK dependencies in `pi-actors`.
- No MCP bridge, background daemon, or external gateway.
- No second actor registry outside `~/.pi/agent/recipes/`.
- No changes to the `2.0.0` release gate or to C1–C3 OS-sealed supervision authority.
