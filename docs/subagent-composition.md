# Composing subagents with Recipes

A Recipe is a small declarative program. An author can write a command from scratch, import an existing harness, bind a profile or combine whole roles. These are levels of reuse, not mandatory layers. Imports expand inside one Run; they do not call host tools or launch another coordinator.

```text
project-work/release-readiness
  → swarm/subagent-review-coordinator
    → swarm/subagent-review (role, prompt and answer contract)
      → user/subagent (enrolled profile)
        → swarm/harness-pi (command and transport)
```

## Bind the launch policy once

`~/.pi/agent/recipes/subagent.json` is both the persistent tool definition and the policy used by bundled roles. This example shows the authored file shape. Replace the model placeholders with authorized IDs before registration.

```json
{
  "description": "Delegate to worker (default) or reviewer.",
  "async": true,
  "imports": { "pi": "swarm/harness-pi" },
  "args": ["profile:enum(worker,reviewer)=worker", "prompt:string", "cwd:path=.", "tools:string="],
  "template": [
    {
      "name": "pi", "when": "profile == worker", "failure": "branch",
      "values": { "model": "<worker-model>", "thinking": "low", "prompt": "{prompt}", "cwd": "{cwd}", "tools": "{tools}" }
    },
    {
      "name": "pi", "when": "profile == reviewer", "failure": "branch",
      "values": { "model": "<review-model>", "thinking": "high", "prompt": "{prompt}", "cwd": "{cwd}", "tools": "{tools}" }
    }
  ]
}
```

Register with `actors_tool_register` using `name`, `description`, `async`, a comma-separated `args` string, `imports` and `template`. Use `update=true` for a replacement. Registration keeps the references; only free arguments and explicit declarations become public. For this example the caller must supply `prompt`; `model`, `thinking` and `no_tools` belong to the implementation. A metadata-only edit retains imports. Replacing the template without its imports removes them. Confirm `callable_now` and test the registered tool itself.

The starter `swarm/subagent` inherits the coordinator's model and effort. Startup seeds a missing tool without replacing customized or disabled files. Roles import `user/subagent` with an explicit fallback to the starter **only if absent**. Disable rather than delete to stop delegation. Invalid, disabled, ambiguous and cyclic targets are errors.

## Compose voters and synthesis

With the example above, these are inputs to `swarm/quorum-review`:

```json
{
  "prompt": "Assess the same proposed change against the supplied constraints.",
  "profiles": ["worker", "reviewer"],
  "merger_profile": "worker",
  "judge_profile": "reviewer"
}
```

Each entry is a separate vote. The merger and judge have independent routes; normalization follows the merger. `swarm/subagent-quorum` returns just the votes. Supply exactly one nonempty list: `profiles` or, for a runner exposing model selection, `models`. Never count repetitions of a pinned profile as different models. Quota notes in the tool description guide the coordinator; they are not a rate limiter.

`swarm/lens-review` takes one `profile`. `swarm/review-readiness` and `project-work/release-readiness` accept `reviewer_profile`, `verifier_profile`, `merger_profile` and `judge_profile`. The other agent-backed project workflows take `profile`. Deterministic validation commands are independent of subagent permissions.

## Tools and answers

Direct Pi calls keep default tools when the list is omitted. Preflight, merge, judge and normalization default to no tools. Supply a supported allowlist to override this default, or `tools: "none"` to require denial. A harness unable to enforce the request must not run with a broader set. A preflight marker confirms an answer, not tool access or sandbox enforcement.

The [harness components](./recipe-library.md#subagents-and-external-harnesses) are reusable defaults, not automatic enrollment. Pi uses its normal pipeline and materialized prompt. External components explicitly select stdin or argv for combined prompts. Raw captures stay distinct from extracted answers. Review markers apply to the selected answer; downstream stages receive pipeline data and retained evidence references. A missing citation cannot justify a complete report. See [command templates](./command-templates.md) for transport and acceptance semantics and [external harnesses](./external-harness-actors.md) for enrollment constraints.
