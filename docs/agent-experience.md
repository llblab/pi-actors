# Agent Experience (AX)

| Item | Value |
| --- | --- |
| Status | Adopted project-wide design standard |
| Version | r3, 2026-11-20 |
| Scope | Presentation only: no new machine protocol, Recipe schema, source permission or release claim |
| Rollout and acceptance work | [BACKLOG.md](../BACKLOG.md) |

This document is the normative presentation standard. Source and tests establish implemented behavior; the backlog tracks remaining acceptance. Design adoption is not runtime delivery.

**The rule in one line:** structured inputs stay JSON; runtime-authored output metadata is block YAML; authored text stays unchanged Markdown outside that metadata.

## One observable contract

**One meaning, one representation. One responsibility, one owner. Different mechanisms, one observable contract.**

- Put selection guidance in the tool description, argument constraints in the schema and operating steps in the owning Skill. Link to evidence rather than copying it into every layer.
- Compare transports by running the same role. Preserve the authored answer and distinguish success from partial output, refusal and cancellation. If a transport cannot enforce a required restriction, refuse rather than silently relaxing it. Do not invent a shared cause from an exit code.
- Name the clock and its owner: delay postpones a start, timeout bounds execution, a deadline marks a cutoff, and an observer's wait limits observation only. Show units. Never infer that work stopped because observation ended.

Use these checks for new surfaces and changes. Equivalent meaning does not require identical wire formats or rewriting saved history.

## Delivery symmetry

The user and agent must see the same delivered message. Transport is not its co-author. Keep provenance and authority structural, not hidden instructions or added prose. A scheduling receipt is not delivery.

### Notify host requirements

For every registration of `actors/notify`, require an own `prompt: string | null` before coercion. Reject missing, undefined, empty and whitespace-only input. Preserve all other strings exactly, including "null". Primitive null is a contentless continuation, displayed as literal null under the existing source label, never model text. Use one immutable event for history, provider projection and TUI. Preserve countdown and scheduling.

Pi 1.10.0 cannot implement this through ordinary custom messages. Both the steer boundary entry and followUp wake use `lib/self-prompt.ts`'s entry builder. Pi's `core/messages.d.ts` excludes null; `core/messages.js` converts custom messages to user input without customType or details. The interactive custom-message renderer sees the original type, not provider acceptance. The extension sendMessage binding in `core/agent-session.js` reports asynchronous errors separately. Neither a rendered entry nor a send return proves model delivery. For string prompts, loss of model-side provenance is an accepted tradeoff: preserve the Pi source label and history metadata, but send no substitute text. This does not confer authority or solve contentless continuation and delivery confirmation.

The Pi 1.10.0 `pi-ai` validator coerces before execution. Offline `validateToolArguments` probes with a required string turned null into "null". A string/null union preserved both and the empty string, but converted numbers and booleans to strings. Adding a nonblank pattern to the string branch of `anyOf` turned an empty string into null. Validate raw presence, type and blankness before coercion; never infer the original value from the executor input. `convertToLlm` preserved Unicode and whitespace but dropped provenance; forcing null or an empty array through it still produced a user role, not a supported continuation.

The agent loop calls `prepareArguments` before `validateToolArguments`; this is the raw-input guard point, not delivery evidence. `before_provider_request` can replace an opaque payload but cannot introduce a portable non-user role. `after_provider_response` reports HTTP status and headers even on errors and retries, before stream consumption, with transport-dependent coverage. Neither hook acknowledges an individual wake. Do not match events by prompt text or fabricate tool results.

Minimum host capability: a correlated, cancellable self-event with non-user origin and no authority preserved through provider conversion and replay, plus a text-free wake for null. Commit the visible history entry only on confirmed inclusion in the model turn; suppress cancelled, superseded or rejected events, and do not replay uncertain sends. Unsupported adapters must refuse before scheduling. A renderer, empty text array or details-only flag cannot establish these properties. Keep prior history unchanged.

## Purpose

AX means **Agent Experience**: give an agent enough structured, visible context to understand what happened and choose its next step, in a form a person can read at a glance. One projection serves both audiences. The agent should not have to reconstruct meaning from a raw dump, and the human should not get decorative prose that hides the facts.

- **Compact means selected meaning**, not the fewest lines. Two or more useful lines are normal; do not clip a short complete phrase to keep a record on one line.
- **Truth over polish.** Real uncertainty, loss and refusal stay visible. A cleaner answer must never claim readiness, completion, delivery or "no effects" that is not established.
- **Responsive, not chatty.** Reuse the current admitted snapshot on the hot path instead of rereading bodies, and keep explanations in detail views rather than standing hints on the first screen. Caching follows its owner's refresh and invalidation policy; it does not invent freshness or immutability. Inspector notifications live in overlay chrome, never as rows inserted among source data: showing or dismissing feedback must not shift the document, selection or stripes.

## Scope

Apply this standard when creating or changing:

- public tool launch, success, refusal and error text;
- agent-bound completion, attention, diagnostic and other contextual messages;
- Actor Inspector lists, detail documents, notices and actionable explanations;
- human-facing examples of those surfaces and the checks that preserve them.

Facts, field meanings, ordering priorities, uncertainty and omission semantics stay consistent across surfaces; layout and exact bytes may differ between a terminal, a tool result and a phone. Source permissions and recipient ownership stay authoritative everywhere, including verbose and detail views.

Out of scope: machine JSON, canonical journals, SDK DTOs, parameter schemas, native wire formats and literal source text. They keep their own contracts and are never rewritten into this presentation because the default view changes.

## JSON Input, YAML Output, Opaque Content

- **Structured inputs.** Tool arguments and SDK parameter schemas remain JSON machine contracts. JSON and supported Markdown Recipe definitions remain inputs; this rule authorizes no Recipe-schema or container migration.
- **Runtime-authored outputs.** Launch and attachment receipts, registration, status, Control, inspect, notices, refusals, diagnostics and completion metadata use one YAML presentation for agent and human. A verbose view adds admitted information in that same presentation; it is not a licence to dump internal JSON into readable text. Machine `details`, journals and stored artifacts keep their own formats and authority.
- **Authored content.** The selected Actor or producer text keeps its original format, usually Markdown: outside the metadata, at the left margin, with no `answer:`/`output:` scalar, universal body fence, JSON escaping or per-line list marker. Existing privacy, source selection and admitted clipping still apply; this is not permission to recover discarded text or widen retention.
- **Literal source.** An explicitly requested Recipe, file, code or JSON source may stay literal. That literal is not a second output mode; never disguise a generated object dump as source text.
- **One metadata language.** Structured runtime fields are native YAML nodes, never a JSON string inside YAML or a nested JSON fence. Authored bodies are never parsed and reserialized to conform.

## Document Envelope and YAML Syntax

Framing depends on which parts the runtime actually selected:

- **Metadata only** — fresh tool responses put one `---` line above and below the YAML. These are frontmatter boundaries, not two YAML documents. Parse only the enclosed mapping or use structured details. Count both markers and the public separator in the response budget. Saved cards and standalone UI notices keep their own contracts.
- **Metadata plus body** — exactly one `---` line above and below the YAML header, then the selected text at the left margin. The delimiters separate two languages; the body is neither a YAML scalar nor fenced.
- **Body only** — emit the selected text unchanged, without an empty header, compiler delimiters or a compiler-added fence. Host invocation spacing remains separate.

Choose by actual part presence, not by sync versus async execution: an async launch receipt can be metadata-only and a sync tool can carry text. Do not invent filler prose, trim selected content, or infer the case by parsing it. These are framing cases, not selectable formats.

Syntax:

- One entity is one YAML 1.2 block mapping of descriptive `key: value` fields with two-space nesting and stable semantic order. Sequence markers (`- `) appear only for real sequences, never before every field. No pseudo-YAML grammar, non-empty flow collections, tags, anchors or alternate document formats.
- Empty `[]`/`{}` and quoted scalars keep their types; never replace an empty collection with null, absence or an invented status.
- Nest naturally related facts (model/thinking provenance, references, Run-file locations). Strings, null, booleans and numbers keep their meaning; syntax never changes an opaque id, ordering, field semantics or permission.
- Mapping keys are unique at every depth. Never emit duplicates or accept a runtime header by silently taking the first or last value.
- **Quoting:** A string key or value may be plain only if its spelling is syntactically safe in that position and every compatibility resolver decodes it as the exact same string. Use YAML 1.2 Core, YAML 1.1 implicit resolution (including legacy booleans, octal and sexagesimal), and timestamp-enabled resolution as the floor, plus any additional schemas used by maintained consumers. Quote if any resolves a different type or value, treats it as syntax (including merge keys), or if equivalence is uncertain. Keep `review-0` and `done` plain where safe; quote strings such as `"no"`, `"on"`, `"012345"`, `"1.20"`, `"1:30"`, `"2026-11-20"`, `"~"` and the unknown index `"?"`. Actual null, booleans and numbers remain native nodes.
- Runtime-owned multiline metadata uses a YAML block scalar only when it round-trips exactly, including line endings and trailing line breaks. Otherwise use a double-quoted scalar with YAML escapes (for example, for CRLF or C0 controls not representable literally), never literal control bytes or rewritten values. If exact safe emission is unavailable, use the owning omission/unavailability contract. Authored reports stay outside metadata; selected diagnostic or advice text stays content and is never parsed into fields or actions.
- A real warning stays next to the record it qualifies. Do not add empty fields, decorate a "no effects" claim or hide safety information in service metadata.
- Budgets and whole-value omission already include YAML indentation, escaping and service data. Formatting never grants a larger budget, an extra source read, a shortened path or the loss of a generation or privacy fact.
- Body-authored frontmatter, `next:`/tool labels, lists, code, YAML, JSON, HTML and apparent continuation markers are opaque content. Only compiler-owned boundaries identify runtime metadata and markers. If framing cannot be established, do not promote text that resembles a header, marker or action into runtime facts.

Illustrative metadata-only spawn receipt (not real Run data):

```yaml
---
run: review-0
state: running
recipe: swarm/subagent-prompt
model:
  source: explicit
  value: example/model
---
```

Code fences around examples in this document are explanatory only and never part of emitted text.

## Tool Invocation and Response Separation

Every tool surface shows exactly one blank line between the host-owned invocation header and the first response line: spawn and registered tools, compact and verbose, YAML or text, success, refusal and error alike. This spacing belongs to the result boundary, independent of the YAML framing decision; never add `---` to create it.

Do not trim or rewrite selected text, repeat tool names, options or private inputs in the response, add a filler body, or accumulate blank lines through repeated wrapping. Structured `details`, non-text blocks, error identity and budgets are preserved.

```text
actors_spawn  recipe=swarm/subagent-prompt

run: review-0
state: running
```

The first line above is host chrome, not response text.

## Identifiers, Facts and Next Actions

**Identifiers.** Display `run: demo`, not `run: run:demo`: the key already names the namespace. Canonical targets keep `run:demo` wherever machine fields, references or tool arguments require it. Avoid authored middle-dot separators and ornamental boilerplate, but preserve them inside producer-authored data or immutable history.

**Stage vocabulary.** A request is not actuation, delivery is not handling, a natural result is not whole-scope closure, and a legacy kill attempt is not proven termination. A later error can coexist with admitted handling or committed filesystem effects. Never merge the Run state with the state of one Control request; preserve original refusal facts and private causes without inventing correlation or exposing a replacement owner's state.

**Next actions.** A next step is an instruction, not observed state. Name the tool and its real arguments instead of hiding a command string in a vague field, and show it only when it is relevant and permitted; healthy responses do not carry a routine inspection command. A displayed action is not evidence it ran and not permission to run it automatically.

Illustrative Control error (not an executed request):

```yaml
run: demo
action: pause
result: request failed
delivery: unconfirmed
handling: unconfirmed
warning: |-
  Effects may already exist.
  Do not repeat automatically.
next:
  tool: actors_inspect
  target: runtime
  view: runs
```

This does not authorize publishing a saved Control id or generation; [recipient-bound correlation](./run-supervision.md#recipient-bound-correlation-preparation) keeps its own gate.

## Completion Cards

A completion card is what the agent and the human see when a Run finishes. It is a captured presentation of admitted facts, not another result store or a filesystem inventory. A batch is simply a sequence of per-Run cards, not a container with members.

### Card shape

Each card's metadata begins `run`, `state`, then `exit_code` for a Run that did not succeed and `artifacts_omitted` when declarations were left off. The header never classifies the body: its first listed file says where the text comes from.

The body is the Run's own output. A successful Run shows `stdout.txt`; a failed Run shows `stderr.txt`, or `stdout.txt` when it printed no error. Pi subagent Runs show the final answer, which is what their `stdout.txt` holds; Pi JSON, RPC and interactive streams are not offered as a body. Output is shown as printed, without redaction, so the shown text is an exact prefix of the file. Without a recorded output binding only the runner's recorded error is shown, never a substitute file. Missing text stays explicit (`result_state: "not captured"`). A launch receipt never invents a completion index or a final output.

When a card has a body, it follows the closed header at the left margin: no `#N` heading, no `result:`/`preview:` wrapper, no whole-body fence. Between cards, the compiler contributes the separator for one blank line: two LFs after a framed card's final body/marker, or one LF after bare metadata's own terminating LF. Additional visible blank lines from selected body bytes stay intact. Never trim the body to enforce a visual line count.

**Display index.** Prepend a packet-local `index` only when two or more cards are shown. A single shown card has no index, even when other results were omitted. An unavailable index is the string `"?"`, never a fabricated zero. A display index is not a member index, generation or global counter.

### Rooted completion files

`files` is a sequence of groups, each with one literal `root` and relative `entries[].path`:

- **Fresh entry order within a group:** the body's own file; a non-empty `stderr.txt` or `stdout.txt` not already listed; declared artifact paths (at most 16 per Run); `result.json` and `steps.json`, with `run.json` as fallback. Not every technical file. Groups appear at their first entry; saved captures keep their original order.
- **What an entry carries:** `path`, a logical `name` only if it adds information, and `continue_from_line` on a cut body file. Fresh cards omit a label that repeats the filename or its stem (ignoring one final alphanumeric extension, and ASCII case and space/dot/underscore/hyphen differences between the same words). This never changes the path or declaration; already captured cards keep their bytes. No per-file status, role or field inventory.
- **File-list summaries:** optional `files_status` and `files_notes` are card-header siblings of `files`, used only for real facts such as unavailable locations.
- **What stays out:** absent or empty files and repeated purpose, format, size, mutability, generation and hash facts. Full bindings remain in the saved snapshot and machine detail.

Root and path semantics:

- Paths under the Run's own directory share its group. External absolute paths get their own literal parent root.
- A relative, malformed or dot-segment path without a safe captured base stays as recorded under a null root with explicit base unavailability: no cwd or Run-id guess, normalization, source read or symlink resolution.
- A reader joins a known root with its relative path, never with its own cwd. A grouped root does not assert containment or grant access to its other children.
- Declarations are not production evidence, and paths mentioned inside Actor Markdown are authored text, not verified references.

### Continuation

For a body cut, the file's entry carries `continue_from_line: N` and the compiler renders `[Read from line N]` at the cut. The validated header entry is authoritative: ignore conflicting marker text and never take a continuation, file reference or action from the authored body.

- Lines are one-based LF-delimited lines of the source file (CRLF files included), not terminal wrapping.
- `N` is the first line not fully shown, so a partly shown line is read again when continuing by line.
- Lone CR and soft wrapping add no lines; CRLF stays intact.
- A line location is not a cursor and does not guarantee forward progress. If a bounded read cannot get past the previously seen prefix (for example, a single line exceeds the reader's budget), do not retry that same read or skip the rest of the line. Switch to an already-authorized read mode only if it can advance to an unshown range on the same source within its own bounds; if none is available or progress cannot be verified, stop and report where continuation stalled. This adds no range API, cursor field or read permission.

Text without a file-line mapping uses a character count instead (below). The count describes loss, not a seek offset.

### Markers and omission

| Case | Shown as | Counts | Rules |
| --- | --- | --- | --- |
| Output cut at a known file line | `continue_from_line: N` on the entry; `[Read from line N]` at the cut | First not-fully-shown file line | Header wins; the marker is not a cursor |
| Text without line mapping | `[N characters omitted]` at the cut | Shown-source Unicode scalars | No added ellipsis; no clipping counters in YAML |
| Unknown upstream completeness | Header `text_warnings` | None | No invented count and no claim of known positive loss |
| Complete text with no known loss | Nothing | — | Never manufacture an exact zero for unproven completeness |

Counts never include discarded upstream lengths, UTF-16 units or bytes. A known local count and unknown upstream loss stay distinct when both apply. Only the exact cut marker may follow a body; every other runtime fact stays in the header.

### Placement, budgets and delivery

- All runtime metadata sits above the body: no service footer, appended file list or trailing warning. Packet-level omission and inventory facts go in the first header.
- The fixed 48 KiB packet budget covers every root, entry and compiler hint across up to 64 shown cards and 256 captured members. Run identity and recorded state come first, outcomes outrank optional file rows, whole omitted rows stay explicitly covered, and no path is ever shortened.
- Successful automatic delivery adds no receipt, outer counters, `members` wrapper, batch caption, time window, status copies or standing "full map" instruction. Real failures stay reportable.
- Fresh packets carry only a minimal packet identity and relative body/marker lengths in YAML metadata, with no compiler HTML tail. That data is display and correlation consistency, not authenticity, read permission or acceptance.

### Rendering

The compact TUI renders compiler headers and markers as literal text and each body as independent native Markdown, so an unfinished fence, list or quote in one body cannot consume the next card. The compact card has no expansion footer. Expansion, or an invalid or missing hint, reveals the original full text. Rendering never rewrites source bodies or retained coverage facts.

### Example

Illustrative two-card packet (not real Run data):

```text
---
index: 0
run: review-0
state: done
files:
  - root: /home/user/.pi/agent/tmp/pi-actors/0123456789abcdef/review-0
    entries:
      - path: stdout.txt
        continue_from_line: 143
      - path: report.md
      - path: result.json
      - path: steps.json
---

## Review

The package is ready. The report covers the two remaining warnings.
[Read from line 143]

---
index: 1
run: build-0
state: failed
exit_code: 3
files:
  - root: /home/user/.pi/agent/tmp/pi-actors/0123456789abcdef/build-0
    entries:
      - path: stderr.txt
      - path: stdout.txt
      - path: result.json
      - path: steps.json
---

Module was not found.
```

## Text, Clipping and Omission Elsewhere

Outside completion cards, previews follow their existing owners:

- A new derived preview with a structured known omission fact uses YAML `omitted_chars: 120` (a non-negative integer), counting Unicode code points removed from already-authorized, privacy-projected source at the declared stage. Unknown loss stays separate; never encode it as zero. A legacy `omitted: "120 chars"` string is retained for exact replay, not emitted as the new field shape. This rule does not add YAML clipping counters to completion cards.
- Inline annotations, where an owner uses them, read `[omitted: N chars]` or `[omitted: unknown]`.
- Where an owner already uses gap ellipses, U+2026 marks the cut boundary: after a retained prefix, before a retained suffix, on both sides of a removed interior gap, or at both ends of a middle excerpt. A combined count means the total omitted content, not a count repeated per end.

These are presentation patterns, not permission to select a suffix or middle the owner does not admit. An authored ellipsis or replacement character is not a loss flag; U+2026 is one code point but three UTF-8 bytes, so budgets stay explicit. Annotations live outside the literal retained bytes and inside the shared output bound. Actionable paths and references stay whole or are explicitly omitted, never cut for width.

## Service Framing Is Not Authored Content

Fresh readable output carries no pi-actors HTML-comment transport framing. Service data that must travel in content is reduced to its proven minimum (one packet identity plus the relative body/marker segmentation needed to keep opaque content separate) and placed in the YAML header. Do not carry duplicate block tables, derived range tables or prefix digests.

Never strip authored markup by regex, infer authenticity from a hash, erase Actor-authored HTML, move warnings out of view, or rewrite historical messages. A replacement carrier ships only after replay, model-context recovery, full-content binding, independent boundaries, fallback and fixed budgets are proven equivalent.

## Compatibility and Trust Boundaries

- **Adoption is not conformance.** Current source, compiled and loaded-host behavior must stay distinguishable from this target.
- **Saved history is immutable.** Captured completion and steer packets are never rewritten; steer envelopes replay their saved content directly. Only the supported completion format gets the structured renderer; unrecognized cards in resumed history stay plain text.
- **New captures need their own path.** A fresh read-time projection over admitted data may update its current summary without changing canonical fields; a new capture layout needs a distinct admitted path in its owner. Old strings cannot supply original counts or a privacy certificate ([legacy disclosure boundary](./run-supervision.md#legacy-completion-disclosure-boundary)).
- **Formatting grants nothing.** Privacy, ownership, generation fencing, source selection and native or clock authority are separate from presentation. A DTO, path or readable old manager is not permission. Verbose output is recipient-scoped, not a raw-data escape hatch, and rendering a nicer record never enables a policy, retry, source read or refresh.

## Implementation Owners

Each projection stays with its cohesive owner. See the [implementation protocol](../AGENTS.md#key-domains) for current owner boundaries.

- `tools-message.ts` — Control receipts, refusals and conservative public errors.
- `tools-response.ts`, `tools-spawn.ts`, `tools-local.ts` — shared response primitives, launch and runtime-tool presentation. `renderYamlMetadata` is the bounded block-YAML foundation (49,152-byte ceiling, at most 64 nesting levels); those limits are not caller allowances.
- `tools-inspect.ts`, `inspector.ts`, `inspector-overlay.ts` — public inspection and Inspector presentation, preserving ranks, ids, source order, selection and focus.
- `observability.ts`, `run-delivery.ts`, `run-ui-runtime.ts` — observed outcomes and attention, versioned packet projection, active-context delivery. Formatting owns neither scheduling nor acceptance.
- `trace-projection.ts` and the admitted source owners — truthful bounded summaries on their existing privacy and count basis.

Do not add a generic presentation authority, lifetime registry or second status implementation; earn a shared primitive through real reuse. Agent Skills describe implemented behavior as slices land and never depend on these human docs as their operating protocol.

## Acceptance

For each implementation slice:

- Compare the same admitted facts in tool text, Inspector and agent context; presentation differences must not change meaning or permission.
- Cover the three framing cases, flat records, justified nesting, literal code, long and empty values, absent optional facts and complete references. Exercise quote-sensitive string keys and values alongside native numbers, booleans, null and empty collections. For the actual emitter, parse the header alone with every maintained consumer parser/configuration and exercise the compatibility resolver floor above. Assert typed deep equality with the selected metadata, including exact strings, C0 escapes, CRLF and trailing line breaks. Check keys as typed nodes or map keys before any object-key coercion; verify duplicate keys cannot create a first- or last-wins header. Header round-trip is a separate property from unchanged body/source bytes.
- Use adversarial bodies with a line exactly `---`, setext headings, horizontal rules, fake `next:` fields, future-looking read/cut markers and lookalike HTML compiler frames. Check validated segmentation and expanded bytes, that only actual compiler fields/markers inform continuation and action selection, and that invalid framing does not turn authored lookalikes into fallback authority.
- Check exact and unknown omission classes, Unicode boundaries, unchanged source bytes and byte-exact old-format replay under the real budget. Include an over-budget LF/CRLF line: repeated partial data must lead to a verified advancing read on the same source or an explicit stop, not repetition or a skipped suffix. Exercise a saturated packet at the 64-candidate boundary with long valid literal roots: verify the complete 48 KiB UTF-8 bound, whole paths or explicit omission, preserved outcome priority and inventory recovery. Include a mixed admitted outcome and a file list with both observed locations and unverified declarations. Test separator bytes independently of authored trailing blank lines.
- Preserve owning scenarios, assertions and teardown, and replay the same properties against source and the npm-packed package rather than a duplicate harness.
- Verify keys, indentation, table fallback, focus, scroll, selection and safety notices at narrow, medium and wide widths. Authorized terminal and phone observation stays separate from headless checks.
- Reconcile implementation notes, agent-facing Skills, human references and the backlog without presenting design adoption as runtime delivery.

Feature contracts and evidence stay with [run supervision](./run-supervision.md), the [Actor Inspector](./actor-inspector.md), [management inspection](./inspection.md) and [coordinator delivery](./coordinator-delivery.md).
