# Vision: Skills as applications, pi-actors as its own first user

**Every public tool should come from a Recipe. Not every Recipe should become a tool.**

This is the design direction, not a claim about what is installed today. For working syntax see [Recipes](template-recipes.md), for current exposure see [Tool Registry](tool-registry.md), and for outstanding decisions and acceptance tests see [the backlog](../BACKLOG.md#8-self-hosting-and-portable-agent-applications).

A **Recursive Harness** lets agents use existing capabilities to build, test and improve others. Self-hosting is one example: the registration tool itself comes from a Recipe. Composition can expand what an agent knows how to do, never what it is authorized to do.

## Start with the smallest useful capability

A Skill can teach judgement without running anything. When a step becomes deterministic, put it in a standalone script or use a command that already exists. The script owns the domain logic. A Recipe makes the operation discoverable, parameterizable and reusable. Binding the Recipe gives the agent a named tool. Only operations that depend on the coordinator itself need the kernel.

These are independent choices, not a maturity ladder:

- Need judgement? Write instructions. Move infrequent detail to references.
- Need a repeatable transformation? Prefer a small program with a documented CLI, inputs, outputs, errors and exit status. It should work outside Pi if the job does not require Pi.
- Need typed inputs, defaults, composition or a portable invocation? Add a Recipe beside the Skill. Use `{skill_dir}` for local helpers. Do not copy their implementation into the Recipe.
- Need repeated access by name? Bind the Recipe. A one-off command does not need permanent registration.
- Need execution beyond this turn, retained evidence, cancellation or service Control? Use a Run. A tool call need not create a Run, and a Run need not install a tool.
- Need a human interface too? A separate view can use the same domain program. Neither view should need the other to function.
- Need new coordinator semantics? First show why a script, composition or specialization cannot preserve the required authority, lifetime and observable result. Only then add a native operation.

An **agent application** is a useful outcome of these choices. It is not a new file format, persistent object, background service or package manager.

## One program, independent interfaces

Consider a Skill with `scripts/convert.py`, a CLI that accepts two paths and creates a PDF. Its arguments, exit code and output are testable without an agent. Its optional `recipes/convert.json` could be:

```json
{
  "description": "Convert a document to a PDF at the requested path.",
  "args": ["source:path", "output:path"],
  "template": "python3 {skill_dir}/scripts/convert.py {source} {output}"
}
```

With a compatible executor and the Skill active, `actors_tool_register name=document_convert from=document-converter/convert` installs a thin delegation. A pipeline can import the same component. A human-facing app could invoke the same program without constructing an agent session. The standalone script requires its own dependencies; a Recipe needs a compatible executor; a bound Pi tool needs the host. Do not impose the last dependency on the first two.

Real examples range from [a system command](../skills/actors/recipes/jsonl-tail.json) to [a script-backed pipeline step](../skills/actors/recipes/file-write.json) and [a composed subagent](../skills/swarm/recipes/subagent.json). The [music player](../skills/music-player/SKILL.md) illustrates separate agent and human controls sharing domain behavior. A view is not a second service owner.

The [save-message example](../skills/actors/references/recipes.md#named-import-composition) exercises these boundaries with real files. Its [journey test](../tests/agent-journeys.test.ts) copies only the writer into a scratch directory, feeds it the same bytes the pipeline sends on stdin (including the evidence reference), then compares the CLI result with a one-off Recipe and a registered tool. Both agent paths import the same writer. All three must agree on the file, byte count and refusal to overwrite. Registration adds a name, not a second implementation.

An experiment may become a reviewed draft, a user tool, a maintained Skill component and eventually a default. Promotion is an explicit decision at each boundary, not a usage counter or a model-driven background process. A portable script remains useful even if no promotion ever happens.

## Compact intent across turns

A Skill composition compresses a procedure, not the evidence needed to resume it. Keep the goal, verified checkpoint, next check and limits in the handoff. Use the [Actors handoff guidance](../skills/actors/SKILL.md#compact-handoffs) when both sides know the vocabulary. Otherwise state the next step directly. The receiving agent can change its method if new evidence warrants it, but a callback cannot expand the task.

There are three independent decisions: a method determines what useful work remains, a loop decides whether to request another pass, and the host decides whether it can deliver that request. A completed Run already has a completion channel. Adding a timer for the same result creates two competing reasons to resume. Keep [Notify](template-recipes.md#native-self-prompt) for a justified next turn, not for watching a Run.

The same separation applies to delegation. A [registered profile](subagent-composition.md#bind-the-launch-policy-once) can narrow the choices exposed by one tool. A default is a preference, not enforcement. Never treat a narrower interface as proof of narrower authority elsewhere.

## Self-hosting without recursion

Native operations own semantics. Recipes define capabilities. Tools expose a selected capability to an agent.

```text
protected package Recipe ─┐
                          ├─ resolve → validate → bind → project → host tool
user Recipe ──────────────┘                    │
  └─ may delegate to an active Skill           ├─ command or command graph
                                               └─ closed native operation
```

Self-hosting means the extension uses its own Recipe machinery to construct its public tools. It does not call an agent, launch a process or invoke a public registration tool to initialize that machinery. The registration operation persists a requested user definition and uses the same lower-level projection as bootstrap. The lower layer never calls registration back.

Keep three identities separate: a native operation such as `inspect`, a Recipe such as `actors/inspect`, and the protected public name `actors_inspect`. A familiar string is not proof of ownership. Existing legacy call names remain compatibility dispatchers to the canonical definitions, not another set of advertised Recipes.

## One contract, two lifetimes

**Protected core.** During extension initialization, load the canonical definitions for registration, spawn, inspection and Control from the extension's own package, independently of the active Skill snapshot and user registry. Use the same source and packaged layout relative to the owning module. Verify the expected operation before binding the existing executor. A missing, malformed or mismatched definition must not resolve through a user file, an ambient Skill, another operation or a command fallback. Keep names reserved and host restrictions authoritative. Internal loading must not reactivate a filtered Skill.

**User-owned defaults.** At the active Skill boundary, seed only explicitly selected starters such as `subagent` and `actors_notify`. Use the existing locked, non-overwriting publication and normal admission, collision checks and activation. Existing user choices win. A disabled starter stays off. Missing, stale or ambiguous Skill identities must not gain an alternate resolution path. A starter does not execute its capability. No third state between draft and installed tool.

A Recipe's presence alone never requests installation. Keep the small explicit starter list while it suffices. If independent distribution earns a defaults directory, its entries should be ordinary initial user definitions, never a second registry or fallback. Do not let arbitrary Skills auto-enroll simply by declaring a flag.

## The native boundary

Use a static object selector, for example `{"template":{"native":"inspect"}}`. Prefer one closed vocabulary over a flag per operation, a command-string prefix, arbitrary JavaScript or a handler path. The selector names semantics; it grants no authority. The earlier `{"notify":true}` template spelling should normalize to the same Notify operation without rewriting saved Recipes.

The target set is small:

| Operation | Obligation that stays native |
| --- | --- |
| `register` | List, validate, persist, activate and report partial effects without recursive bootstrap. |
| `spawn` | Admit one Run or forward a nested request to its coordinator. Preserve draft and launch identity. |
| `inspect` | Return only checked current-session inventory or one owned generation. |
| `control` | Recheck ownership, generation and declared action; delivery does not prove handling. |
| `notify` | Request one visible coordinator self-prompt at an eligible boundary without a Run. |

`subagent` is intentionally absent: it is already expressed through command composition. A new named tool should normally need no kernel change.

### Contract ownership

1. The operation owns the supported input types, cross-field checks, runtime-only origins, result semantics and effects. The Recipe owns purpose and allowed specialization. Do not restate a complex native schema in JSON.
2. Resolve a static operation and check its shape before any effect. Resolve direct delegation by logical identity. Keep placeholder expansion out of literal prompt text and internal identifiers.
3. Derive the public schema and execution binding from the same effective contract. A default is overridable. A fixed input must be absent from the public schema **and** refused if supplied directly. Do not reinterpret existing `values` or model a permission restriction with `defaults`.
4. Bind only the narrow runtime ports required by the executor. The composition root supplies live authority; resolvers and validators do not import the runtime or perform effects. Keep the module graph acyclic.
5. Preserve evidence distinctions: registered versus callable, accepted versus delivered, launch versus result, queued versus handled, attempted stop versus termination. Reuse [AX](agent-experience.md) and existing bounded results.

### Compose effects deliberately

Command graphs may use pipes, imports, recovery, repetition and parallel execution. Native operations are standalone by default. A command wrapper must never turn a coordinator effect into a retryable command. Reject unsupported placement, flags, dynamic selectors and unknown operations before launch or mutation. Retain Notify's direct delegation, timing and one-slot replacement rules.

For protected operations, start with the canonical binding only. Do not infer permission to create new aliases from the ability to read a Recipe. A future `music_inspect` query needs live session evidence, not just access to files. A future `music_pause()` would require an immutable target and action, enforcement against extra inputs and a fresh generation check. A narrow tool does not restrict an agent that also has the general tool. If the host cannot enforce equivalent authority, do not expose the specialization.

## How to judge progress

Compare identical tasks on source and packed installations. Preserve public names, parameter schemas, descriptions, activation boundaries, command semantics, cancellation, legacy calls and result evidence. Exercise first launch without user files, filtered Skills, collisions, disabled and invalid definitions, reload and a restricted host. Measure startup work, model-visible context, independent registration paths and the changes needed for one new specialization. Compare with a script alone.

A useful milestone removes a duplicate mechanism or enables a previously unavailable, testable capability. Moving text into JSON alone is not success. Stop generalizing when the next operation would require weakening a guarantee or inventing a consumer. A smaller kernel is valuable only while the same obligations remain met.
