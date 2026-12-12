# Release Operations

Stable releases use one immutable tag workflow. The workflow runs normal product validation on Ubuntu, macOS, and Windows plus the dependency audit before any publication, publishes and verifies the exact npm package through Trusted Publisher, then creates or converges the GitHub Release from the matching changelog section. Architecture review uses the project-local Domain DAG Skill during architecture-affecting development; release automation does not run policy, line-count, source-style, or Domain DAG gates.

## CI Trigger Boundary

- **Ordinary branch push (`dev`, feature branches, or `main`):** No standalone validation or publication workflow. Updating an open PR emits its PR event, which owns the development checks.
- **Pull request:** One validation workflow runs the complete Ubuntu/macOS/Windows product matrix and one Ubuntu dependency audit. A branch push must not start a second copy of these checks.
- **Version-tag push (`v*.*.*`):** Only the release workflow starts. It invokes reusable validation once for the immutable tagged commit, then performs exact-tag/package preflight, npm publication/verification and GitHub Release convergence. This explicit pre-publication gate is retained; no standalone push-validation workflow runs alongside it.
- **`workflow_call`:** Reuses the validation implementation for that release gate; it is not an independent push trigger. The release and PR paths share the same platform/audit contract, not copied job definitions.

## Product Test Shards

The adopted CI layout has three isolated test jobs on each supported OS: `installed` runs the heavy `installed.scripts.test.ts` package/SDK owner; `owners-a` and `owners-b` receive alternating entries from the sorted discovery of every other top-level `*.test.ts` file. New test files join automatically. The partition must be exhaustive and non-overlapping; do not split or filter assertions inside an owner, omit platform cases, or change fixture/SDK watchdogs.

Each job uses a separate checkout and test-agent state, Node24 and the existing single-worker/preload flags. Package validation (types, Recipe QA, committed build parity and extension import) plus dry-pack runs once per OS on `installed`, not on every shard. Local `npm test` and `npm run validate` remain complete unsharded entrypoints. The reusable workflow must wait for all nine test jobs and the single dependency audit before release publication; one successful shard never substitutes for the full gate. This layout reduces aggregate critical-path pressure, not the cost or correctness obligations of an individual native test.

Simple tools/registration and installed-runner fixtures bind original runner births and actual `close`, then validate canonical success and fresh ESRCH again at deletion. Their joint acceptance phase has one10-second watchdog, replacing the old short result/exit polling assumptions; this is a fixture allowance, not a product/SDK/workload deadline. Missing post-close results fail promptly; uncertainty retains roots without signals or automatic wait inflation.

Implementation and native CI acceptance are tracked in BACKLOG until the complete sharded candidate passes.

## Local Validation

Run `npm run validate` and `npm run audit:dependencies` with Node24 selected, including after any login-shell setup. When launching validation from an Actor, clear `PI_ACTORS_DELIVERY_OWNER_ID`, `PI_ACTORS_DELIVERY_PARENT_RUN`, `PI_ACTORS_DELIVERY_PARENT_INSTANCE` and `PI_ACTORS_DELIVERY_PARENT_STATE_DIR` only in the test workload's environment. Otherwise independent SDK fixture coordinators may inherit the validation Actor's completion lineage and wait for the wrong coordinator. Keep the launcher's own lineage intact; this isolation changes neither product defaults nor test cases, the standard agent-directory preload or watchdogs.

### First request and reload

The installed test “first provider request and post-reload Inspect” runs the source entrypoint and an installed npm archive in fresh Node processes and empty agent directories. Its scripted provider observes the actual system message and tool declarations, then requests `actors_inspect {}` before and after SDK reload. It checks ordinary, Inspect-only and no-Skill configurations. This tests exposure and dispatch, not a model's unprompted tool selection.

Compare like-for-like host versions. The fixture reports UTF-8 bytes and SHA-256 for the prompt (only agent and Skill roots normalized) and the serialized tool declarations. `rawPromptBytes` includes local path lengths. Only the first `processMs` measures Node process start through first provider entry, including Pi initialization. Use alternating fresh processes on one machine; caches may be warm. Neither timing nor a machine-specific digest is a CI threshold.

Run the installed suite’s `^self-prompt: .* SDK` cases on both locked Pi 1.0.0 and an isolated checkout with matching Pi SDK/TUI ≥1.1.0 peers. The baseline must discard follow-ups without an abort flag; the newer host must wake once after threshold compaction. Both must suppress stale requests across retry and cancellation inside `agent_before_settle`. These scripted-provider tests do not observe private transport queues.

Registry recheck at `d4f428c` against the same `1e7ceee` archive (Pi 1.0.0, Node 24.21.0, Linux): the normalized default prompt stayed at 6,142 bytes with the same hash. Tool declarations grew by 38 bytes to 10,841 for the Notify settlement requirement. Inspect-only and no-Skills prompt and tool hashes stayed unchanged. Six alternating-order pairs gave median process times of 872.5 vs 863.5 ms (836–910 vs 830–934); no startup speedup inferred. The registry fixture separately counts host inventories for one unchanged tool: scan, invocation and status each read once, previously three, two and two times. An imported read-only query needs one Recipe and no runtime edits; see [specialization](tool-registry.md#specializing-a-read-only-query).

Optional composition check (Pi SDK 1.0.0, Linux, Node 24.21.0; compiled checkouts `pi-actors@25d57db` and `pi-grow-loop@6883672`): repeat the surface fixture in empty profiles with each extension and its Skill root separately, then both. For the Skills-only host inspect system sections rather than empty content; skip the Inspect call there. At startup and reload, each of the four Grow Loop Skill names appeared exactly once when present, no legacy scheduler appeared, and adding Grow Loop left the Actors tool declarations identical (10,865 bytes). Actors alone retained the 6,142-byte normalized prompt. This checks advertised capabilities, not Pi Kit packaging, unforced routing or cross-session UI behavior.

Reference comparison: `1e7ceee` vs `36bcc6e`, archived builds with identical dependencies, Linux, Node 24.21.0, Pi SDK 1.0.0. All three profiles matched by normalized prompt and declaration hash across revisions and reload. The default profile measured 6,142 normalized prompt bytes and 10,803 tool bytes. Six interleaved pairs gave medians of 883 and 899.5 ms respectively (ranges 860–931 and 860–969 ms). This small sample does not establish a performance change.

## One-time npm Trusted Publisher setup

Configure the existing public package `@llblab/pi-actors` on npmjs.com with a GitHub Actions Trusted Publisher using these exact values:

- **Owner:** `llblab`
- **Repository:** `pi-actors`
- **Workflow filename:** `release.yml`
- **Environment:** Leave empty unless the workflow and npm configuration later adopt the same named GitHub environment in one reviewed change.

The binding must target `.github/workflows/release.yml`; npm asks for the filename rather than the repository-relative path. npm does not verify this identity when the setting is saved, so the first tagged publication provides the decisive proof.

Do not create `NPM_TOKEN`, `NODE_AUTH_TOKEN`, or another long-lived npm publish secret. The publication job runs on a GitHub-hosted Ubuntu runner with `id-token: write`, Node 24, npm 11.5.1 or newer, the public npm registry, and package-manager caching disabled at the credential-bearing boundary.

## Release sequence

1. Merge the validated release tree through the repository's guarded `dev` to `main` flow.
2. Create one immutable `v<package.version>` tag on the verified `main` commit.
3. Let `.github/workflows/release.yml` invoke the reusable complete product-validation and dependency-audit workflow.
4. Let the publication job verify the tag commit, package manifests, and non-empty changelog section.
5. Publish the exact public npm package through OIDC when the version does not exist.
6. Verify npm version, `gitHead`, Pi extension/skill metadata, and packed runtime manifests.
7. Create or update the GitHub Release only after npm verification succeeds.

A rerun skips `npm publish` only when the exact existing version reports the same tagged `gitHead`; contradictory identity fails closed because npm versions are immutable. After npm accepts publication, public metadata and the tarball may remain unavailable while the registry processes the package. Verification waits up to ten minutes, checks online metadata and tarball availability every ten seconds, and bounds each npm command by the remaining deadline. Exact version, `gitHead`, Pi metadata, or packed-manifest mismatches fail immediately once both registry reads succeed; availability retries never relax identity checks or repeat publication. A verification timeout leaves publication accepted but not yet verified: do not republish or move the tag. Wait for the exact public version and `gitHead`, then rerun the failed publication job so it skips the existing package and finishes GitHub Release convergence. A missing or mismatched Trusted Publisher usually surfaces as npm authentication or not-found failure and must be corrected in npm package settings—never by adding a token fallback.
