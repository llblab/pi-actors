# Subagent Harnesses

`subagent` is the one persistent subagent tool and the one machine-readable configuration of which harnesses and model profiles may be delegated to. It lives at `~/.pi/agent/recipes/subagent.json` and is seeded from the bundled `swarm/subagent` Recipe while the `swarm` Skill is active and that file is absent.

The bundled `swarm/subagent` is the reusable capability. Its starter runs in the coordinator's harness (Pi), resolving `{current_model}` and `{current_thinking}` at each launch, not at registration. It does not infer a different CLI from a model provider. A fresh registration delegates to this Recipe; it does not snapshot local preferences.

The registered `user/subagent` owns local policy. Use `defaults` for overridable preferences. For restrictions, expose only the free inputs, enumerate authorized profiles and pin the remaining arguments in each branch. Use the registered tool for delegation; never fall back to the starter to evade a restriction.

- Keep the starter’s DO / DO NOT / STOP contract in `description` when enrolling, changing or removing profiles. For a wider view, add one short distinction per selectable profile, e.g. `fast: triage; deep: independent review`. The enum already lists names. Do not paste imported descriptions, commands, credentials or local paths. Update this text when removing a choice; it does not enforce policy.
- `profile:enum(<ids>)` is the complete set of delegable profiles. A pinned profile omits model, reasoning and permission flags from public inputs. The uncustomized Pi starter instead exposes `model`, `thinking` and `tools` as overrides.
- Each branch is selected by `when: "profile == <id>"`. One Recipe therefore dispatches to Pi itself and to any explicitly enrolled harness without kernel or Skill changes.
- A `disabled: true` file stays persisted but exposes no tool. Deleting the file re-seeds the Pi-only starter at the next session start, so `disabled: true` is the durable off switch.

Change this file through registration (`actors_tool_register name=subagent update=true ...`), not by hand while a session runs; the registry watcher reloads it and the tool follows the new schema.

## Enrollment gate

Enroll a harness only on explicit user instruction that states all of:

1. the harness and its CLI binary,
2. the model (or the explicit absence of a model choice),
3. reasoning or effort level where the harness exposes one,
4. the purpose and the permitted capability set (research, execution, review),
5. the permission and isolation mode.

Never auto-discover or auto-register an installed CLI because it happens to be present. Missing user intent is a question, not a default. Treat the enrollment as authority for those exact profiles only: a new model, effort level or permission mode inside an enrolled harness needs its own user instruction.

## Read-only discovery and compliance audit

Stay read-only while learning an interface:

- `--version`, `--help`, subcommand `--help`, and the vendor's official documentation.
- Read-only metadata commands such as `agy models`, `agy usage --output-format json`, `claude auth status`, `codex doctor`, `opencode auth list`, `pi --list-models`.
- Never read or copy credential files, tokens or provider sessions.

Refuse, and report honestly, when a harness needs unofficial OAuth adapters, token extraction, private inference endpoints, subscription workarounds, silent paid API fallback, or an unapproved permission-bypass flag. Native authentication managed by the CLI itself is the only supported mode.

Dangerous bypass flags (for example `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`) demand explicit approval at enrollment time and must never be reachable as caller arguments.

## Turning a harness into a profile

Move what memory or prose used to say into the configurator itself:

- Every profile names its `harness` explicitly, so `pi` models never share a branch with an external binary.
- Model, reasoning, sandbox, permission and output-format flags are pinned in the branch `template`, in the order the CLI expects.
- Caller-exposed arguments stay semantic: `prompt`, `tools`, `cwd`. Anything else is caller input only if the user enrolled it.
- One `when: "profile == <id>"` branch per profile plus `<id>` in the `profile:enum(...)` list.

Register the whole configurator in one call using `imports` to compose bounded-default harness primitives (`swarm/harness-pi`, and un-enrolled external primitives `swarm/harness-agy`, `swarm/harness-claude`, `swarm/harness-codex`, `swarm/harness-opencode`) or Level-0 raw inline branches for custom CLIs:

```text
actors_tool_register name=subagent update=true async=true
  description="Launch an enrolled subagent. Every prompt MUST specify DO (goal, scope, deliverable and checks), DO NOT (exclusions, protected resources and forbidden effects), and STOP (completion, escalation and handoff). Active profiles: fast-worker, ext-sandbox."
  imports={ "pi": "swarm/harness-pi", "ext": "swarm/harness-agy" }
  args="profile:enum(fast-worker,ext-sandbox)=fast-worker,prompt:string,cwd:path=.,tools:string="
  defaults={ "cwd": ".", "tools": "" }
  template=[
    { "label": "fast-worker", "when": "profile == fast-worker", "failure": "branch", "name": "pi", "values": { "model": "<provider>/<model>", "thinking": "high", "prompt": "{prompt}", "cwd": "{cwd}", "tools": "{tools}" } },
    { "label": "ext-sandbox", "when": "profile == ext-sandbox", "failure": "branch", "name": "ext", "values": { "model_id": "<model-id>", "prompt": "{prompt}", "cwd": "{cwd}" } }
  ]
```

Every Level-1 `swarm/harness-*` primitive is a bounded default: drop to a raw Level-0 inline branch whenever a custom CLI or upstream flag change requires it. All `swarm/subagent-*` roles and swarm topologies (`lens-review`, `quorum-review`, `architect`, `development-tasking`, `research-synthesis`, `review-readiness`) import `user/subagent` (with explicit fallback `swarm/subagent` only when absent) and route through these enrolled profiles automatically. Harnesses that declare `profile.supports_tools_allowlist: false` fail closed when a non-empty `tools` allowlist is requested.

`args` is a comma-separated declaration string, so defaults that themselves contain commas (a tools allowlist, a sentence) belong in the `defaults` object, never inline in `args`.

Fields worth pinning per external branch:

| Field | Use |
| --- | --- |
| `template` | Shell-free argv: binary, pinned model/effort/permission flags, then `{prompt}` where the CLI accepts it positionally. |
| `stdin: "{prompt}"` | Prompt transport when the CLI reads stdin cleanly; avoids argv length limits for large briefs. |
| `cwd: "{cwd}"` | Per-call working directory for harnesses that inherit the process cwd; the isolation boundary for parallel writers. |
| `env` | `"NO_COLOR": "1"` style sets, and `null` unsets that remove ambient paid API keys so only native auth can answer. |
| `failure: "root"` | Explicit fail-closed failure propagation on every profile branch so a non-zero exit, quota error, or `result_extract` error always fails the Run instead of continuing a multi-branch sequence. |
| `timeout` | Authoritative wall-clock bound in milliseconds; the kernel kills the process tree. Ignore harness-internal timeout flags that exit `0` on expiry. |
| `result_extract` | Final answer selection from `stdout` or a file: `format: "text" \| "json"`, `text_path`, optional `status_path` + `ok_values`, optional `error_path`. Missing file, invalid JSON or a failed status fails the launch instead of publishing a partial answer. |
| `profile` | Non-executing metadata: `kind: "external_harness"`, `harness`, `binary`, `harness_version`, `model`, `reasoning`, `capabilities`, `isolation`, `auth_mode: "native"`, optional read-only `check_command`. |

A registered Recipe carries its `imports` verbatim on disk without flattening imported harness primitives inline; both Level-1 `imports` and Level-0 raw inline branches coexist inside one `subagent` tool and one `profile:enum(...)` list. Use `failure: "branch"` on profile branches so direct `subagent` calls fail closed while degraded parallel review fanouts (`min_successful_reviewers`) still respect branch-scoped failure. Immutable delivery-lineage variables are rejected in `env` and cannot be unset or overridden.

## Local ACP profile

For a trusted, already authenticated ACP v1 stdio agent, add `"acp": "swarm/harness-acp"` to the imports and a matching profile enum choice. Keep the role unchanged. In the configurator, bind the approved executable and JSON argument array as constants, never as free caller arguments. Example branch (replace the illustrative path and flags with verified native settings):

```json
{
  "when": "profile == local-review",
  "name": "acp",
  "values": {
    "binary": "/opt/example/bin/agent",
    "argv": "[\"--stdio\"]",
    "prompt": "{prompt}",
    "cwd": "{cwd}",
    "tools": "{tools}"
  }
}
```

Choose CLI instead if a tool allowlist is required. Empty `tools` does not sandbox the agent: it can still use its own credentials and native capabilities. The client offers no filesystem or terminal services and cancels on permission requests. Never use this profile for a no-tools stage unless the agent independently enforces that restriction.

Each call opens one fresh session. Keep the prompt and total incoming protocol stream within 4 MiB each and plan for less than 590 seconds. Only a nonblank text answer with `end_turn` and a clean process exit is returned. On refusal, interruption or missing output, check prior effects before any further delegation; never switch transports automatically.

## Tool policy and stage inputs

`tools: "none"` disables Pi tools. An empty or omitted list keeps the harness default for direct calls; preflight, merger, judge and normalizer default to denial. An explicit allowlist overrides that default. If a harness cannot enforce a requested restriction, stop rather than broadening permissions. Preflight requires `ACTOR_PREFLIGHT_OK` alone on the first nonblank line of the selected answer; it proves a response, not actual tool access.

For external pipelines, retain the primitive's `pipeline_prompt` binding. It carries previous output and review references into stdin (Claude, Codex) or a single prompt argument (agy, OpenCode). Argument size limits still apply. Use only inputs approved for that harness. Check the selected response, not just the raw JSON or process exit.

## Smoke test

Before trusting a profile:

1. Register it and confirm the receipt reports `callable_now: true`.
2. Launch a trivial, non-mutating prompt through that profile only.
3. Read the completion: extracted answer present, unenrolled fields absent, exit status successful.
4. On failure inspect the raw step streams for the harness's own diagnostic instead of retrying with wider flags.

A response is not proof that the harness honored the sandbox, the model or the tool allowlist; check the recorded argv and the harness output when that distinction matters.

## Lifecycle

- **Update a profile:** re-register with `update=true` and the complete new branch plus its `enum` entry; the call replaces the file atomically.
- **Remove a profile:** re-register without its branch and drop its id from `profile:enum(...)`. Callers can no longer select it.
- **Disable / re-enable:** `actors_tool_register name=subagent update=true disabled=true` (or `false`). The Recipe and its branches stay saved.
- **Delete:** `actors_tool_register name=subagent template=null`. The Pi starter is seeded again at the next session start if `swarm` stays active.
- **Quota or health:** run the optional `check_command` yourself, read-only, and never make it part of a delegation.
- **Parallel writes:** give each writer its own `cwd` (worktree or directory) or an artifact path the coordinator integrates; readers may share one stable directory.
- **Recursion:** an actor launched by this tool cannot launch further actors; delivery lineage blocks it. Constrain external harnesses from recursive external delegation in the task card and bound every branch with `timeout`.
- **Degradation:** a missing binary, expired native login, exhausted quota or malformed envelope fails the launch closed with diagnostics. Report it; do not silently fall back to a paid API key or an unenrolled profile.

## Reference patterns

Illustrative, not a closed list. Verify flags against the installed version before enrolling.

Antigravity, `agy` 1.5.27 — `-p` takes the prompt as its value, JSON envelope on stdout, exit `0` even on internal failure:

```json
{
  "label": "agy-neon-high",
  "when": "profile == agy-neon-high",
  "cwd": "{cwd}",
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
```

`agy` has no working-directory flag (use `cwd: "{cwd}"`), no tool allowlist (soft-denies interactive tool prompts in print mode), no ephemeral flag (history persists), and its own print timeout exits `0`, so keep only the kernel `timeout`. Effort-suffixed model IDs such as `gemini-4-neon-high` already fix reasoning effort (passing a conflicting `--effort` fails).

Claude Code — `-p` is boolean and reads stdin:

```text
"stdin": "{prompt}", "template": "claude -p --model opus --effort high --no-session-persistence --tools Read,Grep,Glob --output-format json",
"result_extract": { "from": "stdout", "format": "json", "text_path": "result", "error_path": "is_error" }, "env": { "ANTHROPIC_API_KEY": null }
```

Codex CLI — `exec` takes the prompt positionally or `-` for stdin, and `-o` writes the final message:

```text
"stdin": "{prompt}", "template": "codex exec - --model gpt-5 -c model_reasoning_effort=high -s workspace-write --ephemeral -o {state_dir}/final.md",
"result_extract": { "from": "file", "path": "{state_dir}/final.md", "format": "text" }, "env": { "OPENAI_API_KEY": null }
```

OpenCode — plain text result:

```text
"template": "opencode run --model provider/model#high {prompt}",
"result_extract": { "from": "stdout", "format": "text" }
```

Enrolled external profiles take part in ordinary single delegations and in multi-actor swarms under the same rules as Pi profiles: disjoint scopes, one writer per scope, isolated `cwd` for parallel writers, and one named integrator for synthesis.
