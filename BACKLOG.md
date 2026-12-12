# Project Backlog

Canonical open work: `BACKLOG.md`. Contracts and durable constraints live in `AGENTS.md` and indexed `docs/`; investigation history stays in Git and the referenced evidence, not inside open tasks.

Task IDs name bounded work, not execution order. The operator authorizes autonomous selection and execution of open pi-actors work in Grow Loop: choose dependency-ready high-value cohorts across this backlog without repeated routine permission questions. Dependencies, factual acceptance and specific safety/authority boundaries remain explicit; a gated task is not completed merely because another cohort can proceed. Completing a child does not complete its checkpoint.

## Next bounded work

- **Self-hosting first:** [section 8](#8-self-hosting-and-portable-agent-applications) is the active development plan. Release is paused. F1.7 and U1 supply loaded-host evidence; F1.8 tracks completion-scalar compatibility separately.
- **Delivery acceptance:** [N1 — `notify` and context inversion](#7-context-inversion-via-notify) still needs host and transport evidence before relying on late cancellation or private-queue priority.
- **Explicit gates:** U1 requires authorized loaded-host observation/reload. Original-clock/native-scope, macOS research and composition decisions retain their own B/C/T gates. Existing release permission does not adopt them.
- **Evidence reuse:** Reuse the accepted three-OS SOURCE/PACKED quit witnesses for B2.4; extend only the missing descendants/triggers/same-ID/crash cases.

## 1. Release verification — on hold

Preserve the following verification gates for the next authorized release. Verified intermediate development commits on `dev` are permitted. Push, release commit, tag, publication and live reload require explicit permission.

- [ ] **K.8 — Release verification.**
  - [ ] Verify the Windows fixture corrections from PR #151 in all three native Windows jobs on the updated head: intentional session-directory moves (owners-a and installed replay), exact recorded artifact spelling and decoded steer references (owners-b). Keep all witnesses enabled.
  - [ ] Obtain clean CI on Linux, macOS and Windows for the exact candidate, including actual SDK reload, platform draft filename semantics, current-session inventory and exact-Run file locations. Any push requires explicit approval.
  - [ ] Verify the loaded host after an authorized reload (F1.7, U1), including two-session isolation, matching Pi's dim footer color for `▶` / `▷`, animation and clearing.
    - [ ] **Live Run root disappearance:** On the previous Pi lifetime, the configured `tmp/pi-actors` root was absent when launch and Inspect refused. An operator restart restored launch, Inspect, disposable-service Control, and accepted Telegram completion (`c8aae8dd-0874-48d6-839b-ff01d042b656`). If absence recurs, capture startup and filesystem evidence to distinguish failed initialization from later removal; do not recreate the root manually or remint a frame in the same lifetime.
  - [ ] With separate authorization, make the release commit and tag, and publish through the sole release workflow.

## 2. Uniform runtime presentation — adopted, expectations owned; acceptance pending

Outcome: JSON structured inputs, block-YAML runtime-output metadata and unchanged selected authored text/Markdown, as defined by [the AX contract](docs/agent-experience.md#json-input-yaml-output-opaque-content). This includes tool/spawn receipts, not only Actor results. The migrated projections predate the AX r3 checks below; adoption does not imply r3 conformance, loaded-host acceptance, package publication or a service-carrier change. Registry notice text and runtime startup warnings retain their earlier flat layout. Existing machine/input/source/history contracts remain separate.

### F1 — One readable output contract

Exit: New owned runtime projections use YAML without pseudo-records or serialized JSON objects: bare when metadata-only, a `---`-delimited header when both parts are present, and unchanged text when body-only. Literal content, meaning, source/privacy bounds and saved messages remain intact. Service-carrier adoption has its own evidence gate; do not delete current framing to simulate completion.

- [ ] **F1.7 — Accept the rollout on a loaded host.** Loaded acceptance still needs the permitted terminal/phone observation of one rollout candidate, including compact selected launch paths and direct files-group completion references/status, conditional Read first plus exact file-line continuation and no post-Markdown runtime footer. Use the same separate authorization as U1; keep capture codecs and live claims distinct and claim no automatic default activation.
- [ ] **F1.8 — Verify r3 scalar interoperability.** Resolve the remaining [r3 scalar boundary](docs/agent-experience.md#document-envelope-and-yaml-syntax) in completion. Approve an explicit fresh-only policy for incompatible paths. Whole-reference unavailability must remove the dependent file-line directive, retain exact known text-loss disclosure, and explicitly report when the omitted-row inventory locator is lost. A distinct canonical spelling must preserve both paths and prove fresh fitting, strict decoding, compact display, and stripped-details recovery. Never accept alternate spellings for or rewrite retained core-v1 packets.

### U1 — Loaded UI/AX acceptance

Exit: Real loaded rendering is checked separately from source/headless/native proofs. This is independent follow-up, not a claim that the already merged release received loaded-host acceptance. Reload and an operator Run require their own authorization; do not start one merely to manufacture a live Kill case.

- [ ] **U1.1 — Retest fresh completion packets and expansion.** After authorized reload, inspect actual singleton/multiple/omitted-row packets: run/state YAML/kind with packet-local indices only for multiple shown results, left-edge independent Markdown, literal unfinished blocks, exact primary-file continuation/diagnostic cut markers, direct files-group paths/status without role/field-inventory noise, blank separation and no routine top-level completion caption/toast. Expansion and historical fallback must preserve the saved text. Verify: actual terminal/phone observation plus existing delivery/Pi owners.
- [ ] **U1.2 — Retest the Run dropdown.** Check shifted compact placement, independent stripes/right padding, narrow/medium/wide layout and unchanged selection/source detail. Preserve the accepted navigation and refresh behavior; do not invent a performance cause or change freshness speculatively. Verify: real Inspector plus existing overlay/Inspector properties.
- [ ] **U1.3 — Retest notification and Kill modals.** Check complete selected notification text, no prefix/reader indirection, Esc-only dismissal and scrolling only on physical overflow; check centered compact Kill, default backgrounds/insets, frozen underlay and no key leakage. Cancel returns to the same Inspector without Notice; success relies on selected status and failures remain visible. Verify: actual permitted modal cases, without claiming Kill is scope closure.
- [ ] **U1.4 — Retest Inspector chronology.** Check newest-higher numbering across 100→101/102, filter gaps without renumbering, scrolling/detail provenance and visible `#?` for unavailable history. Do not promise permanent lifetime ordinals or reconstruct missing offsets. Verify: [chronology contract](docs/actor-inspector.md#chronological-numbering-requested-replacement) on loaded terminal/phone.
- [ ] **U1.5 — Retest loaded Inspector YAML documents.** After separately authorized reload, verify real block YAML in Recipe, Control, non-agent Trace detail (including process.stderr) and captured Kill fields, with actual sequence shapes, preserved log scalars and independent exact agent Markdown. Check narrow/wide wrapping, stripes, scrolling and unchanged actions on terminal/phone. Source, compiled and independent-review evidence is not already-loaded-host acceptance.
- [ ] **U1.6 — Retest loaded read-only Control utility.** After separately authorized reload, verify recorded readiness/actions/queue diagnostics, status-first request rows and Enter→redacted YAML on terminal/phone. Check empty/partial history, the20-parsed-record suffix, narrow/low viewports, refresh selection and generation replacement without new Trace reads or actions. Preserve actual status/timestamps and existing Kill guards. Source/compiled/review acceptance is not already-loaded-host proof; no command submission, automatic replay or new protocol.

### Future Inspector actions — not release work

- [ ] Consider buttons for actor-declared actions only after Recipes can declare which actions require input. Until then Status and request browsing do not submit actor-local Controls.

## 3. Session-wide completion index — future

Not release work. If adopted, recover any useful groundwork from Git history.

Outcome: Consecutive indices across batches in one logical Pi session; reload/resume/replay preserves allocated numbers. No renderer-local `index++`, silent existing-session bootstrap or historical renumbering.

### S1 — Coupled session-stream activation

Exit: Persistence, trusted lifecycle binding, allocation/capture/recovery and presentation agree under the [adopted stream contract](docs/coordinator-delivery.md#completion-streams-adopted-contract).

Not release work. If adopted, recover the allocator and layout from Git history and the design record; re-verify them.

- [ ] **S1.1 — Finish bootstrap/start/status admission.** Positively establish non-connection and trusted first connection; implement the admitted session-level start/status path. Missing/corrupt state is unavailable, not off or permission to restart at zero. Verify: delivery journal and runtime admission properties.
- [ ] **S1.2 — Admit continuation and wire the default runtime.** The 1.0.0 runtime bridge was removed with its route; rebuild the binding on the flat session (flat stream capture adapter included), keeping the refusals recorded in AGENTS.md. Resolve startup/reload/resume against the original manager/current generation; preserve pending targets, unresolved-packet barriers and `/tree`-independent counters. Establish restore versus independent-copy semantics for imports retaining an ID/reason=resume, and fork/clone isolation. Verify: run-ui/extension-runtime and real source/packed session journeys.
- [ ] **S1.3 — Preserve immutable numbering/provenance.** Use the kernel allocator's saved whole range/member order and session+stream+index identity; retain unavailable `?`, first-stream boundary and full technical provenance. Projection never reads the mutable current counter, restyles old packets or reconstructs an unknown counter. Verify: run-delivery/Pi/native renderer and installed properties within unchanged budgets.
- [ ] **S1.4 — Accept continuous delivery and loaded display.** Prove multiple batches advance, replay/recovery does not allocate twice, same-session reload/resume does not reset, and new fork/clone does not inherit numbering. Check actual loaded packets only after authorized reload; source success does not activate the already running host. Verify: ordinary source/packed lifecycle plus permitted UI observation.

## 4. Future supervision and self-contained outcomes

Not release work. If adopted, recover useful groundwork from Git history and re-verify it.

Outcome: Complete [A/B/C and the SUP-01–SUP-17 matrix](docs/run-supervision.md), then D. No future version/release or default activation is implied. Keep unchanged credentials, strict Linux/macOS/Windows authority and positive native-closure requirements. Removal of `inspect` remains a separately gated scope, not an implied task here. A can progress without a production scope backend; A4 needs B1's clock, real enforcement needs B and C. The N1 MI reader supplies identity observation, not protected scope/owner-loss authority.

### A0 — Remaining first-layer AX and partial-failure presentation

Exit: Existing owned surfaces are compact, truthful and selectively recoverable. Included loaded UI is owned by U1; session numbering by S1, not duplicate checkboxes here.

- [ ] **A0.2 — Resolve recipient-bound Control enrichment.** Gate richer id/generation/drill-down on a reviewed original-recipient publication contract across tool call, normalization, hooks and final routing. Current conservative unknown-effects errors/private causes remain valid; manager equality, copied context/IDs or saved errors do not authorize publication. Reopen only on changed host-contract evidence; this optional enrichment does not block the conservative layer. Verify: [recipient-bound preparation](docs/run-supervision.md#recipient-bound-correlation-preparation).
- [ ] **A0.3 — Integrate authoritative partial-stop facts.** Depend on B2/C/D1 for richer legacy stop receipts and finalization. No missing Trace/handled/progress record proves inaction, and no error grants automatic retry. Verify: [existing-fact reconciliation](docs/run-supervision.md#control-partial-failure-evidence-existing-facts-not-a-new-receipt-contract) and stop/control owners.

### A1 — Shared snapshot/read-model integration

Exit: A single admitted compositor supplies bounded manual/default/timed observations without fabricated timing, permission or native authority. Existing metadata-only default stays until gates pass.

- [ ] **A1.1 — Join supported lifetime and original-origin facts.** Depend on B1.1/B1.2/B1.3; consume original time/reference capabilities, not saved DTOs, PID/wall timestamps or later replacement samples. Keep ordinary missing first-natural time unproven. Verify: snapshot/supervision/status admission properties.
- [ ] **A1.2 — Wire shared projection routes.** After A1.1, use one compositor/renderer for default/manual/status/timed routes; preserve source/lifetime fences, null/redacted cwd, explicit location unavailability, secret masking, metadata-only artifact observations and selective navigation. No second status implementation, source read, ACK, lifecycle or actuation side effect. Verify: snapshot/observability/inspect-security families (`SUP-05`, `SUP-14`).
- [ ] **A1.3 — Join forced-stop projection only from authority.** Gate confirmed stop/closure display on C and B2 facts; unknown lifecycle/timing remains explicit. Verify: stop/snapshot classification, not rejection-only native support.

### A3 — Source selection, recoverability and clipping

Exit: Only explicitly admitted sources/retention cross evidence → projection → delivery; first result/unavailability and saved packets stay immutable. The accepted logical-session file-navigation route remains separate and already supplies ordinary location research.

- [ ] **A3.2 — Decide summary/diagnostic retention.** Approve source-kind/privacy/storage/replay boundaries before retaining more than fixed fields or pre-record Trace text. Resolve collector1000/display200 and failure-journal4096 UTF-16 losses without split scalars, guessed counts, raw/private disclosure, malformed repair or changed packet text. Verify: [legacy disclosure boundary](docs/run-supervision.md#legacy-completion-disclosure-boundary).
- [ ] **A3.3 — Integrate only approved source branches.** After the corresponding decision, prove full authorized retention before formatting, exact ranges/Unicode counts, whole-row omission and immutable provenance/unavailability through existing evidence/delivery/render owners. Executor-final-response capture is bounded retained text, not expanded raw-stream permission. Verify: ordinary source/packed recovery (`SUP-11–12`, `SUP-14–16`); reuse unchanged primary/artifact/diagnostic witnesses.

### A4 — Latest-only diagnostics and context

Exit: Reporting uses A1, the accepted session-owned navigation and B1's admitted clock, with descendants quiet and default reporting disabled.

- [ ] **A4.1 — Implement root cooldown/coalescing.** Coalesce only unadmitted observations; freeze admitted packets and honor `RUN_DIAGNOSTIC_MIN_INTERVAL_MS` at actual accepted delivery. Manual/terminal/urgent bypass stays independent. Verify: delivery/runtime clock-boundary fixtures (`SUP-06–08`, `SUP-17`).
- [ ] **A4.2 — Fold only obsolete automatic context.** Preserve native/foreign/manual history, mixed terminal members and acceptance evidence; do not rewrite stored packets or widen source permissions. Verify: session-evidence/context-recovery fixtures (`SUP-13`).

### B1 — Original clock, host lifetime and controller ownership

Exit: Supported coordinator/independent-supervisor lifetimes retain original origins without new allowance; same-runtime claims do not masquerade as cross-process authority.

- [ ] **B1.1 — Resolve the live-origin carrier contract.** The carrier proposal is unadopted. Establish clock-domain/epoch/platform, issuer/bootstrap/return, bounded nonblocking relay and cleanup, then obtain approval before kernel-interface work. No channel/nonce/DTO, late sample or passive historical receipt reconstructs an origin. Verify: explicit [carrier gate](docs/run-supervision.md) and first-natural semantics.
- [ ] **B1.2 — Establish host shutdown-before-invalidation.** Resolve bare `AgentSession.dispose` coverage with trusted shutdown, not copied IDs or inferred revocation. Integrate supported original-manager lifetimes while preserving singleton clocks and existing retained capabilities. Verify: real SDK lifecycle plus replacement/revocation fixtures.
- [ ] **B1.3 — Integrate ordinary first-natural timing and controller authority.** After B1.1/B1.2, carry the original one-shot capture into ordinary runner/supervisor lifetimes; preserve pending/failed publication and post-stop uncertainty. Resolve ownership across distinct origins/runtimes/processes, not only cooperative same-origin claims. No cross-process/model await under lifecycle admission or relocated canonical T0. Verify: supervision/time/long-workload families (`SUP-03–04`).
- [ ] **B1.4 — Admit restart recovery without renewal.** Missing clock/origin stays unavailable; saved start/clock metadata cannot grant a fresh allowance, launched-Run fact or terminal timing. Verify: restart/overdue/provider-fault and singleton witnesses.

### B2 — Existing stop protocol and parent-stop integration

Exit: A request/ACK/signal is not terminal handling or whole-scope closure. Actual native actuation remains C-gated.

- [ ] **B2.1 — Remove stalled-transport lock coupling safely.** Replace lifecycle admission held across awaited `sendRunControl` transport only after an equivalent generation/endpoint fencing contract exists. Do not merely remove `await` and open a replacement race. Verify: transport saturation, release faults and same-ID replacement.
- [ ] **B2.2 — Join claims/work/captures to confirmed stop.** Keep durable first cause and natural-result precedence; replace immediate handled/progress/terminal finalization after signaling with confirmed supported scope termination. Verify: control/lifecycle/native-authority boundary families (`SUP-09–10`).
- [ ] **B2.3 — Reconcile every terminal reader and retention path.** Keep nonterminal request ACKs, `timed_out`, pending captures and exact generation consistent across status/collector/retention. Verify: status/outcome/retirement owners without fabricated closure.
- [ ] **B2.4 — Extend the accepted portable quit evidence.** The ordinary SOURCE/PACKED graceful-quit case already passed exact-candidate Linux/macOS/Windows CI with actual runner close, direct-workload fresh absence and a surviving foreign owner; retain that evidence rather than replaying it as missing. Remaining work is descendants, other triggers, concurrent same-ID hosts, crash/hung-host and original owner-instance lifetime. These extensions require their corresponding B/C authority; the existing case proves neither sealed membership nor full closure. Verify: native shutdown and parent-stop families for only the newly admitted cases.

### B3 — Deterministic controller integration

Exit: Controlled drivers prove controller behavior, not OS termination or platform support.

- [ ] **B3.1 — Join admission and stop races.** Exercise canonical state/lifecycle-lock contention, deadline/manual/natural ordering, replacement and unavailable scope authority across B1/B2. Verify: explicit controller drivers (`SUP-03–04`, `SUP-08–10`).
- [ ] **B3.2 — Preserve long-timer/provider-fault behavior.** Integrate existing wake-plan, overflow and fault witnesses without fresh allowance, fake authority or native-support claims. Verify: deterministic supervision/time properties before native integration.

### C1 — Three-platform protected scope and owner-loss authority

Exit: Approved native scope identity/issuer/compatibility and positive evidence for Linux/macOS/Windows under unchanged credentials. Heartbeat loss and runner PID are not owner-death authority; namespace/group-mapping variants remain parked.

- [ ] **C1.1 — Review exact native bootstrap/setup contracts.** Review protected cgroup-v2/pidfd, Windows HANDLE/Job and the admitted macOS candidate with original host lifetime, session epoch and Run generation before work. Backend implementation remains gated on the macOS feasibility in C1.3/C1.4. Record concrete setup/rights/containment requirements for separate approval before performing them. No second registry, journal-reconstructed grant, privilege escalation or Linux-only substitution. Verify: [owner-loss mechanism gate](docs/run-supervision.md#owner-loss-termination-approved-outcome-and-mechanism-gate).
- [ ] **C1.2 — Bind the separately permitted macOS inventory operation.** The workflow is no longer in the release tree. Select an approved clean GitHub commit from the [research archive](docs/run-supervision.md#macos-spi-and-ci-feasibility-plan) or separately reviewed equivalent, and bind the exact inventory-only envelope before using the previous single inventory-only permission: `inventory_only=true`, `execute_pilot_a=false`, empty reviewed-profile JSON/digest. Current release authority permits neither dispatch nor pilot A; inventory cannot approve a profile.
- [ ] **C1.3 — Admit and execute macOS observational profile A.** Select the exact reviewed tooling from the research archive or a separately approved equivalent, then obtain the v2 profile/`transport_sha256` and native-execution approval. Prove ABI, identities, fork/setsid observations and actual cleanup for macos-15/arm64 Xcode16.4 SDK15.5 under unchanged credentials; then separately review macos-26/arm64 and macos-15-intel. Local/mock/19-case C-core evidence is not native PASS_A, C1 or B authority.
- [ ] **C1.4 — Prove macOS issuer/bootstrap and complete closure feasibility.** Establish one authenticated issuer, exclusive pre-work binding, retained lifetime, sealed membership/emptiness/recovery and supported profile/setup. Exercise real own/foreign, ingress/escape/stop, owner/controller loss and partial faults. Keep B blocked if unavailable; no guessed SPI authority, coalition/accounting requirement, registration or speculative adapter.
- [ ] **C1.5 — Verify cross-platform compatibility and authority.** After mechanism feasibility, prove no breakaway/migration, correct original-instance authority, handle/controller loss and compatibility with existing host containment. Retain every uncertain/non-pass result. Verify: agreed native profiles, not labels, metrics, helper exit or rejection-only tests.

### C2 — Authenticated live membership before work

Exit: Scope membership is authoritative and generation-bound, not copied preparation data or directory ancestry.

- [ ] **C2.1 — Bind the actual spawning member and parent.** Extend private intent/preparation evidence with authenticated native scope identity and live membership before work. No actor scope path, delivery environment, owner discovery or index lineage supplies that authority. Verify: admission/missing/foreign/replaced membership families (`SUP-02`, `SUP-09–10`).
- [ ] **C2.2 — Serialize ingress with parent stop.** Cover fork/setsid and separately spawned cross-owner Runs, parent/child admission contention, migration/descriptor/namespace egress and nested scopes. Preserve independent child policies within the parent scope and original parent clock. Verify: real native ingress/escape plus controlled races.

### C3 — Positive closure, recovery and retirement

Exit: Only sealed complete scope identity/emptiness plus recursive exact-generation child closure permits finalization or guard release.

- [ ] **C3.1 — Compose complete native/child closure.** Retain escalation policy and authoritative original-scope evidence; all recorded members settling is not complete membership or closure. Wire ordinary native/child starts only after C2 and closure integration. Verify: positive native stop/escape/descendant witnesses.
- [ ] **C3.2 — Recover uncertain preparations without inventing work.** Handle producer loss, staged-only/incomplete records, malformed/legacy/replaced proof and runtime-local cleanup quarantine. No identity backfill, reconstructed authority, fabricated exits or metadata-to-work promotion. Verify: real crash/replacement/recovery and retirement guards (`SUP-09–10`).

### D — Future integrated supervision acceptance and release

Exit: One candidate supports the complete SUP-01–SUP-17 claim set. A/B readiness does not replace C, and unsupported/unproven or rejection-only behavior is not positive enforcement support. No future version is authorized yet.

- [ ] **D1 — Wire admitted public ingress.** After readiness, integrate Recipe/spawn literals, delegation/async inheritance and synchronous-path refusal; keep ordinary arguments/singleton compatibility. Expose the admitted generation and require top-level kill preconditions, exact terminal ACKs, consistent readers and kill independence from actor Control saturation. Verify: Recipe/tools/Control/source-packed journeys (`SUP-01–02`, `SUP-09–10`, `SUP-13`).
- [ ] **D2 — Prove positive deadline/manual/natural outcomes.** Join B/C through actual public launches on the agreed native platform set: membership before work, independent expiry, sealed admission, owned-scope termination and only then `timed_out`. Cover descendants, replacement, producer loss/recovery and event ordering. Reject unsupported limits before work; rejection alone is not acceptance (`SUP-03–04`, `SUP-08–10`).
- [ ] **D3 — Validate one future candidate.** Only after A/B/C and live/native acceptance, select an eligible minor version, consolidate outcome notes and align API/Skills/package/lock/dist. Bind the complete evidence matrix, normal validation, source/packed parity, native checks, dependency audit and context checks. Equivalent-input reuse is allowed; mocks/skips do not replace native proof.
- [ ] **D4 — Perform the separately admitted release handoff.** Follow refreshed ADMIN/fork/dev-route/remote/version/tag eligibility and sole workflow ownership. This future epic grants no reset/rebase/force-push/intermediate publish/tag reuse. Close only after immutable-tag automation and exact npm/GitHub verification; keep MPRIS separate.

## 5. Future Linux MPRIS integration

Outcome: One optional MPRIS2 surface for the existing `music-player/playback` singleton, not a second playback authority. No current release activation.

### M1 — Generation-fenced bus surface

- [ ] **M1.1 — Define bus lifetime and availability.** Use one stable session-scoped identity, withdraw it on stop/replacement and fail soft without user D-Bus. Verify: deterministic ownership/generation/bus-loss properties.
- [ ] **M1.2 — Publish truthful media state.** Supply playback status, metadata, duration, read-time position, volume and capabilities from existing playback facts; do not edit Run truth or signal the backend. Verify: MPRIS property/position contract.
- [ ] **M1.3 — Route controls through existing Control.** Map Play/Pause/PlayPause/Next/Previous/Stop and Seek/SetPosition/Volume into the generation-fenced helper contract. Verify: deterministic delivery/refusal and replacement races, preserving backend independence.
- [ ] **M1.4 — Accept the live GNOME surface.** Check media presence, metadata, progress, volume and controls against the owned Actor; retain missing-environment evidence rather than claiming a smoke pass. Verify: separately authorized live session.

## 6. Composition transport and optional CodeMode

Outcome: Refine the [recorded design intake](docs/composition-transport.md) separately from 0.56.0. Illustrative APIs are not adoption or a new runtime requirement.

### T1 — Bundle contract and resolver integration

- [ ] **T1.1 — Decide the portability boundary.** Resolve recipes-only versus scripts/assets, external dependencies, export privacy, source provenance and aggregate limits before claiming self-contained portability. Keep container IDs distinct from Recipe names/global Skill identity/Run authority. Verify: contract review.
- [ ] **T1.2 — Specify and validate JSONL grammar.** Define manifest/entry/record/local-ID/reference rules and refusal for duplicates, missing IDs, cycles, truncation and malformed input. Verify: bounded parser/preflight properties after T1.1.
- [ ] **T1.3 — Integrate lossless pack/load.** Reuse current resolution/composition, preserving args/defaults/Control/async/artifacts/runtime origins/relative paths/source privacy. No second runtime or registry. Verify: relocation and source/packed parity after T1.2.

### T2 — Agent operating patterns and interoperability

- [ ] **T2.1 — Update actual owning Skills.** Teach optional preflight/conditional chains, bounded awaited fan-out, real-completion fan-in and selective result reading with omission counts. actors owns shared lifecycle mechanics; swarm owns independence/scopes/dissent/integration. Include benefit/overhead/contracts/failure/cancellation and ordinary-tool fallback; docs alone do not complete delivery.
- [ ] **T2.2 — Validate real host interoperability.** Exercise actual spawn/active registered-tool calls through CodeMode with awaited receipt, independent outcome delivery, context/generation, cancellation before/after materialization and partial effects. Preserve failure/source/omission semantics; no polling, new wait service, abandoned Promise, raised Pi floor or implicit JS Recipe backend. Verify: source/packed host-capability journeys.

## 7. Context inversion via `notify`

Scope: `actors/notify` provides visible session-local delivery, independent of domain scheduling. The remaining work addresses host evidence, interoperability and a separate investigation of ephemeral execution.

### N1 — Delivery contract and acceptance

- [ ] **N1.2 — Close the remaining delivery gates.** Retain the [native self-prompt](docs/template-recipes.md#native-self-prompt) source/packed SDK probes for automatic retry, threshold compaction and late cancellation as permanent regression coverage. Resolve the reproduced baseline gap before relying on late cancellation: Pi 1.0.0 emits no abort flag when interrupted in `agent_before_settle` and the deferred prompt can still fire. Require an observable host signal or an explicit capability restriction; never infer a successful cancellation from idle state.
- [ ] **N1.2a — Verify private transport priority before adoption.** The current `pi-telegram` public contract keeps queue admission and dispatch gates private. A Pi input hook sees dispatched messages, not work still waiting inside the bridge. Establish an owner-supported coordination boundary before claiming priority over such work. Exercise queued and interrupted turns including slow reply finalization, with no duplicate, stale or misrouted wake or reply. Live Telegram checks and reload require separate authorization.
- [ ] **N1.3 — Investigate ephemeral execution separately (research only).** Determine whether workloads beyond in-memory notification need asynchronous execution without per-Run files. Compare existing inline tools and durable Runs for cancellation, bounded output, inspection, recovery and explicit artifacts. Report trade-offs and a concrete use case or recommend no change. Do not select a flag, change defaults or make this a prerequisite for `notify`.

### N2 — Optional provider interoperability

- [ ] **N2.1 — Verify unforced tool discovery.** Compare the default `actors_notify`, a renamed specialization, an inactive tool and competing capabilities using ordinary prompts, not forced invocation. Check correct timing, cancellation, receipt interpretation and no routine provider onboarding. Keep delivery independent of the consuming Skill and avoid duplicate registrations.
- [ ] **N2.2 — Verify independent installation.** `@llblab/pi-grow-loop` owns `loop`, `while-true`, `grow` and `drying` and only exposes Skills. Check that the four remain usable without a self-prompt provider, that an available provider can deliver one justified successor, and that `pi-actors` works without those Skills. In `pi-kit` verify one owner per Skill, no legacy scheduler and no duplicate tools. Do not treat delivery support as authority to schedule work.

## 8. Self-hosting and portable agent applications

Outcome: [VISION.md](docs/VISION.md) defines the direction. Let Skills ship useful applications without requiring the kernel for standalone work. Let pi-actors construct its own tool surface through Recipes. Keep host policy and execution semantics native. Existing [registration](docs/tool-registry.md) and [input contracts](docs/template-recipes.md) remain authoritative until each change is verified.

### H1 — Prove two different native operations

Exit: the same static native selector supports a user-owned notification and protected inspection, without expanding authority or changing either result.

- [ ] **H1.1 — Normalize Notify.** Accept the existing standalone spelling and `template.native` through one resolver. Preserve direct delegation, schema/defaults, one-slot timing, legacy errors and no Run. Reject mixed selectors, dynamic names, command flags, nested nodes and imports. Verify with self-prompt, resolver and Recipe QA tests.
- [ ] **H1.2 — Bind protected Inspect.** Resolve the bundled definition before Skill discovery, retain checked session/generation ports and existing public and saved-call schemas. Reject substitution by user files, aliases, command execution or a same-named Skill. Verify source/packed SDK with exclusions, unavailable scope and foreign-name collisions.

### H2 — Project the protected core

Exit: core and user definitions share contract resolution and projection without coupling registration to a healthy user registry.

- [ ] **H2.1 — Freeze compatibility evidence.** Compare against `1e7ceee` on a clean agent root. Record core names, schemas, snippets, legacy dispatch, filtered loadouts, receipt shapes, prompt bytes and startup cost. Use tool-names SDK, registration-truth, tools and installed-package journeys. Separate measured changes from model usability claims.
- [ ] **H2.2 — Consolidate projection.** Reuse the effective Recipe bindings for schema, activation and execution; bind executors at the composition root. Remove duplicate native selection, not operation-specific validation. Verify unknown/mismatched operations, no import cycle, no ambient fallback, source/packed parity and no double registration.
- [ ] **H2.3 — Self-host Register.** Bootstrap the protected `actors_tool_register` without invoking itself. Keep listing, source modes, collision rules, disabled state, partial-effect diagnostics and rollback. Prove recovery with an invalid user Recipe and no active Skills using registry, runtime and installed tests.
- [ ] **H2.4 — Bind Spawn.** Preserve exact-name allocation, draft capture, correlation, launch receipts, nested forwarding and cancellation. Verify tools-spawn, async-runs and real SDK lifecycle fixtures; no nested execution authority.
- [ ] **H2.5 — Bind Control.** Keep target normalization, ownership, generation, declared actions, delivery uncertainty and kill semantics. Replay tools-message, runs-control-delivery and installed tests. Reject rebinding through an untrusted wrapper or stale host handle.

### H3 — Earn composition through applications

- [ ] **H3.1 — Standalone Skill proof.** Use an existing script-backed Skill to demonstrate CLI without Pi, a one-off Recipe, a bound tool and use as a component. Compare outputs and refusal behavior on identical disposable inputs. Verify no script dependency on the registry, no extra model, no installation needed for one-off use. Keep the optional human view independent.
- [ ] **H3.2 — Specialization inquiry.** Compare existing `args`, `defaults`, `values` and import binding on a real recurring read-only query. Prove public free inputs equal accepted inputs including direct calls. Do not change global precedence. Reject or defer fixed binding if it cannot be enforced without a new contract.
- [ ] **H3.3 — Control specialization gate.** Only after H3.2 and a concrete service need, review a fixed action against target substitution, generation replacement, host exclusion and partial effects. No action alias, new graph effect or authority expansion without explicit adoption and negative SDK evidence.
- [ ] **H3.4 — Installation policy.** Compare the existing starter list with ordinary distribution-owned wrapper files only if an independent consumer needs them. Preserve user ownership, filtered Skills and one registry. Reject a second discovery/fallback mechanism.

### H4 — Convergence and version decision

- [ ] **H4.1 — Remove superseded paths.** Compare H2.1 before and after; retain rollback and legacy witnesses. Measure context, startup work and the implementation cost of a new specialization. Check graph ownership, package inclusion, `npm run validate` and dependency audit.
- [ ] **H4.2 — Decide the release line.** Evaluate **3.0.0** against the public compatibility diff, including host and Recipe behavior. Document migration and rollback for any break; retain a compatible minor option otherwise. Do not bump solely for an internal refactor. Section 1 owns release checks and separate approval.

## Evidence and scope notes

The committed baseline of the former backlog is retained in Git at `16a3417`; later operational evidence is linked from the owning design and CI runs. Old candidate logs, review hashes and investigation iterations are evidence, not additional open work. Do not infer completed functionality from a closed author/reviewer process or infer publication/activation from a prototype PASS.
