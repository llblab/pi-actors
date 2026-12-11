# Command Template Standard

Command templates are the portable integration format for deterministic local automation.

**Meta-contract:** transportable (bit-for-bit identical across projects), high-density (zero fluff), constant (evolve by crystallizing, not speculating), optimal minimum (add only when it hurts).

**Scope:** portable synchronous command execution format — shell-free exec, composition/pipes, optional timeout, delay-before-start, bounded retry, failure propagation, recover cleanup, output artifact selection, and handler-level fallback. Single JSON standard; no platform lock-in.

---

Extensions may choose their own config files, selectors, placeholder sources, and examples, but should preserve this core contract.

Layer boundary: command templates own only the synchronous execution graph. Recipe imports, import-reference expressions, Recipe lookup, `async: true`, Run ids, state dirs, Control, and Trace are host/Recipe/Run layers, not portable command-template syntax.

## Layer Ownership

Command-template standard owns:

- Command string splitting, portable script-interpreter inference, and direct argv execution.
- Placeholder resolution, typed public args, defaults, `??`, ternary string selection, and array-index placeholders.
- Synchronous graph shape: sequence, `parallel`, `when`, `repeat`, stdin flow, stdout joins, and output selection.
- Per-node execution controls: `timeout`, `delay`, `retry`, `failure`, and `recover`.

Command-template standard does not own:

- Where templates are stored or how they are named.
- Recipe imports, import references, or file lookup.
- Detached lifecycle, Run ids, state dirs, logs, cancellation, Control, or Trace.
- Registry metadata such as tool descriptions, package install paths, or operator policy.

## Shape

A command template is a command-line string, an ordered array of command-template nodes, or an object that applies execution fields to a nested `template`:

```json
{
  "template": "/path/to/stt --file {file} --lang {lang=ru}"
}
```

When the surrounding schema already implies a command template, the compact string form is equivalent:

```json
"/path/to/stt --file {file} --lang {lang=ru}"
```

There is no portable `command` field. The command is derived from `template`: after splitting, the first word is the executable and the remaining words are argv args. Templates do not infer flags: a nonempty `{file}` is one positional arg; `--file {file}` is two independent words.

Common object fields:

- `label`: Optional human label for diagnostics and parallel branch reports.
- `parallel`: Optional boolean for array templates. Default is `false` for sequence; `true` runs children concurrently.
- `concurrency`: Optional positive integer cap for a `parallel: true` node. Omit it to launch all children at once.
- `min_successful`: Optional non-negative integer evidence threshold for a `parallel: true` node. Usable branches are successful branches with non-empty stdout; joins include a `parallel_status` header when this is set.
- `when`: Optional node guard. A false guard skips the node; strings may be `flag`, `!flag`, or `{flag?yes:no}` style expressions, or an exact comparison such as `mode == fast`, `{mode} == fast`, or `mode != slow` with an optional quoted right-hand literal.
- `args`: Optional placeholder declarations. Untyped names remain valid; compact typed forms such as `file:path`, `request_timeout:int`, `speed:number`, `dry_run:bool`, `prompts:array`, and `mode:enum(check,fix)` are valid when the host supports typed tool schemas. `name:type=value` is an optional argument with an inline fallback. Hosts reject duplicate names and conflicting declared/placeholder types rather than selecting one silently.
- `defaults`: Placeholder default values by name.
- `timeout`: Optional execution timeout in milliseconds. Omit it, or set `0`, to leave the command unbounded. Set an explicit positive timeout when a tool must fail closed instead of waiting indefinitely. Numeric control fields may be literal numbers or placeholders such as `"{timeout_ms}"`.
- `delay`: Optional wait in milliseconds before starting this node. Default is no delay. It may be a literal number or placeholder.
- `accept_output`: After result extraction, require an exact first nonblank line: `ACTOR_REVIEW_RESULT` for `review_evidence`, `ACTOR_PREFLIGHT_OK` for `preflight`. A missing marker turns success into code 65. Raw step captures remain separate.
- `tools_default: "none"`: A role with no explicit tool list requests tool denial. See [subagent policy](subagent-composition.md).
- `pipeline_prompt`: Opt in to forwarding data after the prompt via `"stdin"` (requires `stdin: "{prompt}"`) or `"argv"` (one standalone `{prompt}`). Supplied text is appended as data after expansion, not reparsed. The argv form remains subject to OS limits.
- `output`: Optional result selector. Default is `"stdout"`; runtime values such as `"ogg"` are valid.
- `cwd`: Optional working directory for this command. It is placeholder-expanded; a relative value resolves against the launch cwd, and a missing or non-directory target fails closed. Use it for tools without a working-directory flag and for parallel write isolation.
- `stdin`: Optional UTF-8 text template fed to this command's stdin, for example `"{prompt}"`. Without it, a leaf ignores stdin and sequence piping is unchanged. It bypasses argv length limits for large inputs.
- `env`: Optional child-environment overlay. A string sets a placeholder-expanded variable; `null` unsets an inherited variable, for example an ambient provider API key so only native login can answer. The runtime's own `PI_ACTORS_DELIVERY_*` lineage is immutable: admission rejects setting or unsetting it, and the runner re-applies it last.
- `result_extract`: Optional fail-closed selection of the final text result; see [Result extraction](#result-extraction).
- `profile`: Optional non-executing actor metadata for inspection and risk labels. The runtime never executes it; see the [Template Recipe Standard](./template-recipes.md#actor-profile-metadata).
- `retry`: Optional max attempts including the first. Default is `1`.
- `failure`: Optional failure propagation scope: `continue`, `branch`, or `root`. Default is `continue`.
- `recover`: Optional command template run between failed retry attempts. Recovery output is ignored; recovery failure stops retries.
- `repeat`: Optional non-negative expansion count or supported length expression. Repeated nodes receive generated zero-based index placeholders.
- `template`: Required nested command string, ordered composition array, or command-template object.

For object form, write `template` last. Read the node flags first, then the executable content. Storage paths, labels, selectors, descriptions, and registry-specific metadata belong to each extension's local schema.

## Execution

A runtime must:

1. Split the template into shell-like words with simple single quotes, double quotes, and backslash escapes
2. Substitute placeholders inside each split word and drop empty parameter words before execution
3. Infer a first-word `.js` or `.mjs` script through the first available `node`, `bun`, or `deno run` runtime, infer `.sh` through `bash`, and otherwise execute command + args directly; explicit interpreters remain unchanged and no shell evaluates the resulting argv
4. Treat exit code `0` as success and non-zero as failure
5. Use stdout as the default result channel and stderr only for diagnostics

Implementations may expand `~` in command position and may resolve relative command paths against the caller cwd.

## Placeholders

Supported forms:

| Form               | Meaning                                          |
| --- | --- |
| `{name}`           | Required value from runtime values or `defaults` |
| `{name=default}`   | Inline default when no value is provided         |
| `{name??fallback}` | Fallback when value is missing, null, or empty   |
| `{name?yes:no}`    | Ternary string selected by truthiness of `name`  |
| `{items[index]}`   | Array item selected by literal or repeat index   |

Resolution order is runtime values → `defaults` → inline default → error. Nullish coalescing and ternary conditions treat missing, empty, `false`, `0`, and `no` as false. Use `??` for value fallback and ternaries for small string selection such as optional CLI flags; larger policy branches should stay in recipes, scripts, or separate template nodes. Default values that are themselves a single placeholder, such as `{prompt}` resolving to `{prompts[index]}`, are resolved recursively with a small depth guard. A repeat node may set `repeat` to `{items.length}` when an array arg should determine fanout width.

```json
{
  "template": "/path/to/tts --text {text} --lang {lang=ru} --rate {rate=+30%}"
}
```

With runtime values `{ "text": "hello" }`, argv is:

```text
["--text", "hello", "--lang", "ru", "--rate", "+30%"]
```

Use `defaults` for visible fallback configuration, `values` for composition binding, and inline defaults for compact local literals. Named resolution uses caller values before composition values, explicit defaults, and inline defaults; the final selected value is type/enum validated. Prefer flag-style examples such as `/path/to/tool --file {file} --lang {lang=ru}` for readability, but positional forms such as `/path/to/tool {file} {lang=ru}` are valid when the invoked script defines that CLI contract.

Use `{env??dev}` for a nonempty fallback and `{all?--all:}` to omit a standalone flag when false. An empty word contributes no argv slot, even if quoted. Put optional positional arguments last or give them nonempty defaults; otherwise later arguments shift left. `--name={value}` stays one argument even when `value` is empty. In `--name {value}`, an empty `value` drops only the value, not the flag.

Typed declarations annotate the public tool interface, not the shell command. They may live in `args` or inline placeholders such as `{request_timeout:int=60000}` and `{mode:enum(check,fix)=check}`. Use metadata-first authoring (`args` plus `defaults`) when long templates should stay visually short; use inline-first authoring when one self-contained `template` property is clearer. They do not sandbox or reinterpret the executable; they only let the host generate narrower input schemas and normalize runtime values before placeholder substitution. Untyped `args` and untyped placeholders continue to work unchanged.

Node control fields can also read public args, for example `"timeout": "{timeout_ms}"`; use distinct names so execution controls stay visually separate from public inputs.

## Quoting

Placeholder values are not shell-escaped because no shell is used. A value containing spaces remains one argv item when it replaces one split word:

```text
template="echo {text}"
text="hello world"
args=["hello world"]
```

A placeholder may also be embedded inside one word:

```text
template="/path/to/tool --file={file}"
file="/tmp/a b.ogg"
args=["--file=/tmp/a b.ogg"]
```

Use quotes only for literal template words that should contain spaces before placeholder substitution:

```text
template="echo 'literal words' {text}"
```

## Composition

Shell syntax warning: command-template placeholder parsing still sees braces inside shell snippets. Avoid inline Bash parameter expansion such as `${file%.md}` or `${name}` in recipe/template strings because `{file...}` can be parsed as a pi-actors placeholder. For non-trivial shell loops or parameter expansion, put the shell logic in a small trusted script and call that script from the template; keep the command template as the launch boundary.

`template: [...]` means sequential composition by default; each leaf is a command template executed with one shared runtime value map:

```json
{
  "template": [
    "/path/to/tts --text {text} --lang {lang=ru} --out {mp3}",
    "ffmpeg -y -i {mp3} -c:a libopus {ogg}"
  ],
  "output": "ogg"
}
```

Composition rules:

- Execute leaves in order when `parallel` is omitted or `false`
- Execute child templates concurrently when `parallel` is `true`
- Parallel composition uses soft-quorum semantics by default: failed children are reported as degraded branches unless failure propagation escalates
- Non-critical failures are recorded and execution continues, while `failure: "branch"` stops the current branch and `failure: "root"` aborts the root composition
- Treat the whole composition as one handler for selector matching and fallback
- Top-level `args` and `defaults` apply to every leaf unless the leaf defines private values
- Leaf `args` replace inherited `args`; leaf `defaults` merge over inherited defaults; `timeout` and `output` are not inherited into leaves
- Timeout is disabled by default; configure a positive `timeout` for bounded commands that should fail closed
- Child stdout and stderr are captured as raw bytes with independent bounded in-memory tails; streams that exceed the capture limit spill completely to byte-exact diagnostic files and return byte counts, truncation flags, and spill paths. Text tails align their start to a UTF-8 code-point boundary so chunking or truncation does not corrupt valid multibyte output. Async runs persist complete streams even below the capture limit under command- and retry-specific run-state paths
- Each sequence leaf receives the previous leaf's complete stdout on stdin by default, reading the byte-complete spill when the model-facing capture is truncated; the final leaf stdout remains the bounded default composition result. Parallel joins likewise use complete branch spills for downstream stdin while branch details and returned output stay bounded. If a declared spill is unavailable, the pipeline fails closed instead of forwarding a partial tail. In a Run, pipeline text can include the prior step's `ACTOR_EVIDENCE_REF` in addition to its stdout
- Skipped nodes preserve current stdin/stdout flow and do not execute commands
- Each parallel child receives the same stdin, and child stdout values are joined in stable array order before flowing to the next sequence leaf
- Parallel branch joins include branch label and status, and tool details include branch metadata plus coverage summary
- `min_successful` adds a join header with `complete`, `degraded`, or `insufficient_data`; with `failure: "branch"` or `"root"`, an unmet threshold fails at that scope
- Each leaf still applies its own inline defaults

`output` selects the primary result channel. Omitted `output` means `"stdout"`, and explicitly writing `"output": "stdout"` is valid standard syntax. Artifact-producing handlers may instead name a runtime value or placeholder path, e.g. `"ogg"` or `"{ogg}"`. Do not use `artifacts` in command-template nodes; named artifact declarations belong to the template-recipe layer.

### Repeat

`repeat` expands one command-template node N times before execution. It works with both sequence and parallel nodes and is useful when many branches differ only by a number.

```json
{
  "parallel": true,
  "repeat": 8,
  "template": "render page{_(index+1)}.html --prev page{_(prev+1)}.html --next page{_(next+1)}.html --zero page{_index}.html"
}
```

For a parallel node with one argument-declaring child, `"repeat": {"profile":"profiles","model":"models"}` selects exactly one nonempty array of nonblank strings. Each item binds the corresponding child argument for that branch only. Declare the input arrays with empty defaults. The usual branch limit, ordering and concurrency controls apply.

Reserved repeat placeholders are injected into each repeated node:

- `{index}`: current zero-based index, `0..repeat-1`
- `{prev}` / `{next}`: wrapped zero-based neighbors
- `{repeat}`: total repeat count

Human 1-based numbering is intentionally expressed as limited arithmetic: `{index+1}`, `{prev+1}`, `{next+1}`.

Leading underscores on repeat placeholders request zero padding. One underscore means width 2, two underscores mean width 3, and so on:

```text
{_index}      → 00, 01, ...
{_(index+1)}  → 01, 02, ...
{__(index+1)} → 001, 002, ...
{_(prev+1)}   → wrapped previous page number, padded to width 2
{_(next+1)}   → wrapped next page number, padded to width 2
```

Repeat expressions support only integers, `index`, `prev`, `next`, `repeat`, parentheses, and `+`, `-`, `*`, `/`, `%`. They are not JavaScript and cannot call functions or access properties.

Repeat placeholders are local generated values. Call-time args should not use these reserved names to override the repeat index.

Parallel children use the same object shape: flags come first and `template` stays last. A join remains usable when at least one branch succeeds and reports each branch label/status. The portable composition field is always `template`.

## Failure Propagation

By default, failed steps use `failure: "continue"`: record the failure, clear stdout for that step, and continue the current sequence. This preserves the fail-open profile. Two cases fail closed unless `failure: "continue"` is explicitly set: a root sequence that executes only one non-skipped step (such as a `when`-dispatched profile branch), and a declared `result_extract` failure (`result_extract_*`).

Use `failure` when a node should stop more aggressively:

- `"continue"`: record the failure and continue the current sequence.
- `"branch"`: stop the current sequence/subtree and return a failed branch to the nearest parent. In a parallel node, sibling branches keep running and the join becomes degraded. At the root, branch failure is still a tool failure.
- `"root"`: abort the outermost composition.

A branch failure skips the remainder of that branch while parallel siblings can finish; their join reports degraded coverage.

## Retry

Set `retry: N` to attempt execution up to `N` times including the first. The first successful attempt stops the retry loop.

On leaf commands, retry repeats that command. On sequence or parallel nodes, retry repeats the whole node. A retried group only retries when the group returns a failure, so validator checkpoints normally pair group retry with `failure: "branch"` or `failure: "root"`.

```json
{
  "failure": "branch",
  "retry": 3,
  "template": ["implement {scope}", "npm test", "git diff --check"]
}
```

Here the whole group runs again when a validator fails. Without `failure: "branch"`, the failed validator would be logged and the group would continue by default.

## Recover

Set `recover` on a retried node to run cleanup after a failed attempt and before the next attempt. `recover` is another command template: it can be a string command, sequence, or parallel tree. Its output is ignored and the next retry receives the original stdin.

```json
{
  "failure": "branch",
  "retry": 3,
  "recover": "git -C {work_dir} reset --hard HEAD",
  "template": ["pi -p --tools read,edit,bash {scope_file}", "npm test"]
}
```

`recover` is not a fallback success path. It is cleanup between attempts. Practical uses include resetting a worktree, removing temp files, clearing generated output, releasing a local lock, or stopping a helper process before trying the node again. If recovery fails, retries stop and the recovery failure is returned. Recovery uses fail-closed semantics by default; set an explicit `failure` inside a recover template only when a softer cleanup failure is intentional.

## Conditional Nodes

Set `when` to skip a node unless a boolean condition is true. This is node-level branching, not placeholder text selection. It is useful for optional validation, artifact, or reporting steps.

```json
{
  "template": [
    "prepare {target}",
    { "when": "run_tests", "template": "npm test" },
    { "when": "!run_tests", "template": "echo tests skipped" }
  ]
}
```

Falsy values are missing, empty, `false`, `0`, and `no`. In a sequence, a skipped node preserves the previous stdout for the next step. In a parallel branch, a skipped node succeeds with empty branch output.

A guard can also compare exactly, which is how one Recipe dispatches between profiles without extra branches:

```json
{
  "template": [
    { "when": "profile == pi", "template": "pi -p {prompt}" },
    { "when": "{profile} == agy-high", "template": "agy -p {prompt} --effort high" },
    { "when": "profile != pi", "template": "echo external profile" }
  ]
}
```

## Execution Context

`cwd`, `stdin`, and `env` describe how a command starts; they do not change argv or add shell behavior.

```json
{
  "cwd": "{workdir}",
  "stdin": "{prompt}",
  "env": { "NO_COLOR": "1", "GEMINI_API_KEY": null },
  "template": "agy -p --output-format json"
}
```

- `cwd` resolves against the launch cwd when relative and fails closed when the target is missing or not a directory.
- `stdin` replaces implicit stdin for that leaf. A skipped node therefore keeps later steps from inheriting an empty piped stdin.
- `env` layers over the inherited child environment: strings set, `null` unsets. Lineage variables that fence nested launches cannot be set or unset.

## Result Extraction

`result_extract` turns one command's raw stream into the Run's final answer. It is fail-closed: an unreadable source, invalid JSON, or a missing string field fails the Run instead of publishing a partial result.

```json
{
  "timeout": 600000,
  "template": "agy -p {prompt} --output-format json",
  "result_extract": {
    "from": "stdout",
    "format": "json",
    "text_path": "response",
    "status_path": "status",
    "ok_values": ["SUCCESS"],
    "error_path": "is_error"
  }
}
```

- `from`: `stdout` or `file`. `file` requires `path`, placeholder-expanded and containment-checked.
- `format`: `text` (default) or `json`.
- `text_path`: dot path to the final string in a JSON object.
- `status_path` with `ok_values`, and/or `error_path`, fail the Run even when the process exited `0`.

The raw stream stays in its own step capture, so usage and diagnostics remain inspectable.

## Delay

Set `delay` to wait before starting a node. The value is milliseconds. Delay is not inherited into child nodes, just like `timeout`.

```json
{
  "template": [
    "prepare {scope}",
    { "delay": 1000, "template": "review {scope}" }
  ]
}
```

On a sequence node, `delay` waits before the sequence begins. On a parallel node, `delay` waits before launching its children. On a branch, `delay` waits before that branch starts, without blocking sibling branches.

Use `delay` only for explicit backoff, rate pacing, or staged launch. Do not use it as a scheduler.

## Progressive Disclosure

The standard uses a single `template` field that grows with the user's needs:

```text
string           → leaf command
string[]         → sequential composition
{ template }     → leaf command object
{ parallel, template } → sequence or parallel subtree
{ parallel, concurrency, min_successful, when, args, defaults, delay, retry, failure, recover, accept_output, output, cwd, stdin, env, result_extract, profile, template } → full node
```

Start with a string. Add composition when needed. Add `parallel: true` when independent work can run concurrently. Add `when` when a node is conditional. Add delay when launch pacing matters. Add retry when flaky. Add `failure` when propagation scope matters. Add `recover` when a retried node needs cleanup before another attempt. Same contract, growing capability, no dead weight.

`parallel: true` is the synchronous fanout shape. Saved JSON belongs to the separate [Template Recipe Standard](./template-recipes.md); detached lifecycle, logs, cancellation, and durable state belong to the separate [Async Run Standard](./async-runs.md).

## Trust Boundary

Command templates avoid shell interpolation by splitting the template into argv first and substituting placeholders per arg. A placeholder value containing spaces remains one argv value, not a shell fragment.

This is not a sandbox. The executable still runs with the same user permissions as the host agent. Shells, interpreter eval modes, destructive filesystem commands, and local scripts remain trusted code. Examples that deserve extra operator attention:

- `bash`, `sh`, `zsh`, or `fish`, especially with `-c`.
- `node -e`, `python -c`, `ruby -e`, `perl -e`, or similar eval modes.
- `rm`, `mv`, `cp`, or `rsync` over broad paths or placeholder-derived paths.

Hosts may surface lightweight warnings for these obvious high-risk shapes. Warnings should inform review without blocking existing tools, because many trusted local wrappers intentionally use shells or filesystem mutation.

## Tool Boundary

Agent tools are a separate abstraction. A tool name is not a portable command template because the pi extension API exposes tool registration metadata, not a public extension-to-extension `executeTool(name, args)` contract. Until such an API exists, extensions should use command templates for deterministic local automation.

## Compatibility

Consumers should share this contract, not private registry fields or implementation details from any specific extension.
