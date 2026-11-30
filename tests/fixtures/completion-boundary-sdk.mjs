/**
 * Zones: source/packed extension, public Pi SDK lifecycle evidence.
 * Owns isolated public and flat SDK/provider probes and durable exit evidence; no network.
 */
import assert from "node:assert/strict";
import { Document, parseDocument, isScalar, visit } from "yaml";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { settleCapturedRunner, readSettlementFailureWitness } from "./sdk-runner-settlement.mjs";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { lstat, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createAgentSession, CustomMessageComponent, DefaultResourceLoader, initTheme, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";

const [packageDir, agentDir, layout = "packed", profile] = process.argv.slice(2);
assert.ok(layout === "source" || layout === "packed");
assert.equal(profile, "yaml-candidate");
const loadOwner = name => import(pathToFileURL(join(packageDir, layout === "source" ? `lib/${name}.ts` : `dist/lib/${name}.js`)).href);
const { directRunSessionPaths, getRunStateRoot } = await loadOwner("paths");
const delivery = await loadOwner("run-delivery");
const extensionRuntime = await loadOwner("extension-runtime");
// Privileged fixture compositions, explicitly NOT the unchanged default entrypoint.
function fixtureActors(pi, flatRoot, observeProposal) {
  const runtime = extensionRuntime.createActorExtensionRuntime(pi, flatRoot);
  pi.on("session_start", (event, ctx) => runtime.onSessionStart(ctx, event));
  pi.on("turn_end", (event, ctx) => {
    const proposal = runtime.onTurnEnd(event, ctx);
    if (proposal && observeProposal) observeProposal(proposal);
    return proposal;
  });
  pi.on("agent_settled", (_event, ctx) => runtime.onAgentSettled(ctx));
  pi.on("context", (event, ctx) => ({ messages: runtime.onContext(event.messages, ctx) }));
  pi.on("session_shutdown", (event, ctx) => runtime.onSessionShutdown(event.reason, ctx));
  pi.on("before_agent_start", (event, ctx) => runtime.beforeAgentStart(event.systemPrompt, event.systemPromptOptions.skills ?? [], ctx));
  runtime.registerCoreTools();
  return runtime;
}
const manifestPath = join(agentDir, "fixture-processes.json");
const captured = [], terminalReads = [];
let launching = false;
const persistCapture = () => writeFile(manifestPath, JSON.stringify({ schema: "primary-sdk-fixture-v1", complete: !launching && captured.every(run => run.settled), launching, captured, terminal_reads: terminalReads }));
await mkdir(agentDir, { recursive: true });
await persistCapture();
const model = {
  id: "boundary-fixture", name: "Boundary Fixture", api: "boundary-fixture", provider: "boundary-fixture",
  baseUrl: "https://unused.invalid", reasoning: false, input: ["text"], contextWindow: 200_000, maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
function failureContext(stage, run, result, evidence) {
  const text = JSON.stringify({ schema: "sdk-fixture-failure-v1", stage, mode: run.mode, request: run.request, index: run.index,
    run: run.run, run_instance_id: run.run_instance_id, pid: run.pid, state_dir: run.state_dir,
    terminal_acceptance: result?.terminal_acceptance, code: result?.code, signal: result?.signal,
    failure_reason: result?.failure_reason,
    failure_evidence: evidence,
  }, (_key, value) => typeof value === "string" && value.length > 2048 ? "[whole field omitted: size limit]" : value);
  return Buffer.byteLength(text, "utf8") <= 8192 ? text : JSON.stringify({ schema: "sdk-fixture-failure-v1",
    stage: "diagnostic_omission", details: "whole record omitted: diagnostic byte bound" });
}
function reportFailure(stage, run, result) {
  // Diagnostic I/O must not replace the exact original rejection, including falsy values.
  try { console.error(failureContext(stage, run, result)); } catch {}
}
async function settle(run) {
  try {
    await settleCapturedRunner(run, persistCapture);
  } catch (error) {
    try {
      const evidence = { settlement: readSettlementFailureWitness(error), outcome: await observeFailureOutcome(run) };
      console.error(failureContext("settle", run, undefined, evidence));
    } catch (later) { throw new AggregateError([error, later], "SDK settlement diagnostic failed; retaining state"); }
    throw error;
  }
}
function failureFileStamp(stat) { return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs]; }
function sameFailureFile(a, b) { return failureFileStamp(a).every((value, index) => value === failureFileStamp(b)[index]); }
function unavailableFailureFileError(error) {
  if (error === null || !["object", "function"].includes(typeof error)) return false;
  let property;
  try { property = Object.getOwnPropertyDescriptor(error, "code"); }
  catch (later) { throw new AggregateError([error, later], "Failure snapshot error inspection failed"); }
  return property && "value" in property && ["ENOENT", "EACCES", "EPERM", "ELOOP", "ENOTDIR", "ERR_ENCODING_INVALID_ENCODED_DATA"].includes(property.value);
}
async function readFailureJson(path) {
  try {
    const pathBefore = await lstat(path);
    if (!pathBefore.isFile() || pathBefore.size > 65536) return undefined;
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let failed = false, original;
    try {
      const before = await file.stat();
      if (!before.isFile() || !sameFailureFile(pathBefore, before)) return undefined;
      const bytes = Buffer.alloc(before.size + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== before.size || !sameFailureFile(before, await file.stat()) || !sameFailureFile(before, await lstat(path))) return undefined;
      let value;
      // Malformed/incomplete source is unavailable; never retain a parser error containing body bytes.
      try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead))); }
      catch (error) { if (error instanceof SyntaxError || unavailableFailureFileError(error)) return undefined; throw error; }
      return { path, stamp: before, value };
    } catch (error) { failed = true; original = error; throw error; }
    finally {
      try { await file.close(); }
      catch (error) { if (failed) throw new AggregateError([original, error], "Failure snapshot read and close failed"); throw error; }
    }
  } catch (error) {
    if (unavailableFailureFileError(error)) return undefined;
    throw error;
  }
}
async function failureJsonUnchanged(snapshot) {
  try { return sameFailureFile(snapshot.stamp, await lstat(snapshot.path)); }
  catch (error) { if (unavailableFailureFileError(error)) return false; throw error; }
}
async function observeFailureOutcome(run, read = readFailureJson, unchanged = failureJsonUnchanged) {
  const scope = "generation-correlated observation only; not ownership, native identity or exit proof";
  const unavailable = reason => ({ state: "unavailable", reason, scope });
  const expected = { run: run.run, pid: run.pid, run_instance_id: run.run_instance_id, state_dir: run.state_dir };
  if (!Number.isSafeInteger(expected.pid) || expected.pid <= 0 || typeof expected.run !== "string" || !expected.run ||
    typeof expected.run_instance_id !== "string" || !expected.run_instance_id || expected.run_instance_id.length > 128 ||
    typeof expected.state_dir !== "string" || !expected.state_dir || expected.state_dir.length > 2048) return unavailable("invalid_capture");
  const metadata = await read(join(expected.state_dir, "run.json"));
  if (!metadata) return unavailable("metadata_source_unavailable");
  const meta = metadata.value;
  if (meta?.run !== expected.run || meta?.run_instance_id !== expected.run_instance_id || meta?.pid !== expected.pid || meta?.state_dir !== expected.state_dir)
    return unavailable("metadata_mismatch");
  const result = await read(join(expected.state_dir, "result.json"));
  if (!(await unchanged(metadata))) return unavailable("metadata_changed");
  let outcome;
  if (!result) outcome = unavailable("result_source_unavailable");
  else if (result.value?.run_instance_id !== expected.run_instance_id) outcome = unavailable("result_mismatch");
  else if (!(await unchanged(result))) outcome = unavailable("result_changed");
  else outcome = { state: "observed", scope,
    terminal_acceptance: ["natural", "stop", "cancelled"].includes(result.value.terminal_acceptance) ? result.value.terminal_acceptance : "unavailable",
    code: Number.isSafeInteger(result.value.code) ? result.value.code : "unavailable" };
  if (Object.keys(expected).some(key => run[key] !== expected[key])) return unavailable("capture_changed");
  return outcome;
}
const workReadinessFrames = new WeakMap();
function captureWorkFrame(run, ownerId) {
  workReadinessFrames.set(run, Object.freeze({ run: run.run, run_instance_id: run.run_instance_id, pid: run.pid,
    state_dir: run.state_dir, mode: run.mode, ownerId }));
}
function workFileMissing(error) {
  if (error === null || !["object", "function"].includes(typeof error)) return false;
  let descriptor;
  try { descriptor = Object.getOwnPropertyDescriptor(error, "code"); }
  catch (later) { throw new AggregateError([error, later], "Work readiness error inspection failed"); }
  return descriptor && "value" in descriptor && descriptor.value === "ENOENT";
}
async function readWorkJson(path, missing = false, maxBytes = 65536) {
  let pathBefore;
  try { pathBefore = await lstat(path); }
  catch (error) { if (missing && workFileMissing(error)) return undefined; throw error; }
  assert.ok(pathBefore.isFile() && pathBefore.size <= maxBytes, "Unusable work readiness source");
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let failed = false, original;
  try {
    const before = await file.stat();
    assert.ok(before.isFile() && sameFailureFile(pathBefore, before), "Work readiness source changed");
    const bytes = Buffer.alloc(before.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    assert.ok(bytesRead === before.size && sameFailureFile(before, await file.stat()) && sameFailureFile(before, await lstat(path)), "Work readiness source changed");
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead)));
    assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), "Invalid work readiness record");
    return { path, stamp: before, value };
  } catch (error) { failed = true; original = error; throw error; }
  finally {
    try { await file.close(); }
    catch (error) { if (failed) throw new AggregateError([original, error], "Work readiness read and close failed"); throw error; }
  }
}
async function waitForWorkReadiness(run, ownerId, expectedCode, {
  read = readWorkJson,
  stat = lstat,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  // Readonly functional readiness; only the existing whole-layout watchdog bounds this wait.
  const capturedFrame = workReadinessFrames.get(run);
  assert.ok(capturedFrame && capturedFrame.ownerId === ownerId, "Work readiness original owner unavailable");
  const { ownerId: _owner, ...expected } = capturedFrame;
  assert.ok(Object.keys(expected).every(key => run[key] === expected[key]), "Work readiness capture changed");
  assert.ok(typeof ownerId === "string" && ownerId && [0, 7].includes(expectedCode));
  assert.ok(typeof expected.run === "string" && expected.run && typeof expected.run_instance_id === "string" && expected.run_instance_id &&
    Number.isSafeInteger(expected.pid) && expected.pid > 0 && typeof expected.state_dir === "string" && expected.state_dir);
  const directory = await stat(expected.state_dir);
  assert.ok(directory.isDirectory(), "Invalid work readiness directory");
  const fence = async snapshot => {
    assert.ok(Object.keys(expected).every(key => run[key] === expected[key]), "Work readiness capture changed");
    const current = await stat(expected.state_dir);
    assert.ok(current.isDirectory() && current.dev === directory.dev && current.ino === directory.ino, "Work readiness directory changed");
    if (snapshot) assert.ok(sameFailureFile(snapshot.stamp, await stat(snapshot.path)), "Work readiness source changed");
  };
  const metadata = await read(join(expected.state_dir, "run.json"), false, 1024 * 1024);
  const meta = metadata.value;
  const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
  assert.ok(meta.run === expected.run && meta.run_instance_id === expected.run_instance_id && meta.pid === expected.pid &&
    meta.state_dir === expected.state_dir && meta.ownerId === ownerId && meta.outcome_protocol === "run-outcome-v1" &&
    typeof meta.cwd === "string" && meta.cwd && timestamp(meta.createdAt), "Unsupported work readiness metadata");
  for (;;) {
    await fence(metadata);
    const result = await read(join(expected.state_dir, "result.json"), true, 65536);
    await fence(metadata);
    if (result) {
      const value = result.value;
      assert.ok(value.run_instance_id === expected.run_instance_id && value.terminal_acceptance === "natural" &&
        value.code === expectedCode && timestamp(value.completedAt) &&
        (value.signal === undefined || value.signal === null) && value.killed === false &&
        (expectedCode === 7 ? typeof value.error === "string" : value.error === undefined && value.failure_reason === undefined) &&
        value.primary_text_protocol === "run-primary-text-v1", "Unsupported work readiness outcome");
      await fence(result); await fence(metadata);
      return;
    }
    await sleep(25);
  }
}
async function readRetainedText(reference, bytesTotal) {
  const file = await open(reference.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await file.stat();
    assert.ok(before.isFile() && before.size === bytesTotal && before.size <= 4 * 1024 * 1024);
    const chunks = []; let offset = 0;
    while (offset < before.size) {
      const chunk = Buffer.alloc(Math.min(8192, before.size - offset));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
      assert.ok(bytesRead > 0, "Retained source ended before the bounded read completed");
      chunks.push(chunk.subarray(0, bytesRead)); offset += bytesRead;
    }
    const after = await file.stat();
    assert.equal(after.dev, before.dev); assert.equal(after.ino, before.ino); assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs); assert.equal(after.ctimeMs, before.ctimeMs);
    const bytes = Buffer.concat(chunks); const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), reference.sha256);
    return body;
  } finally { await file.close(); }
}
async function readSource(reference, expected) {
  assert.deepEqual(reference, expected.source, "Read only the exact reference delivered to model context");
  const body = await readRetainedText(reference, expected.bytes_total);
  assert.equal([...body].length, expected.chars_total);
  assert.equal([...expected.preview].length, expected.chars_shown);
  assert.equal(expected.chars_shown + expected.chars_omitted, expected.chars_total);
  assert.equal(expected.truncated, expected.chars_omitted > 0);
  assert.equal(Buffer.from(body).subarray(expected.shown_bytes.start, expected.shown_bytes.end).toString("utf8"), expected.preview);
  return body;
}
// Independent oracle for byte-exact compiler headers, never the product decoder.
function oracleYaml(value) {
  const document = new Document(value, { version: "1.2", schema: "core", aliasDuplicateObjects: false });
  visit(document, { Pair(_key, pair) {
    if (isScalar(pair.key) && typeof pair.key.value === "string" && pair.key.value.includes("\uFEFF")) pair.key.type = "QUOTE_DOUBLE";
  } });
  return document.toString({ collectionStyle: "block", indent: 2, lineWidth: 0, directives: false,
    defaultKeyType: "PLAIN", defaultStringType: "QUOTE_DOUBLE", doubleQuotedAsJSON: true });
}
// Independent reconstruction of selected source bindings from explicit header roots.
// No body parsing, cwd lookup, product projector or evidence refresh participates.
// Fixture-held canonical bindings are NOT reconstructed public fields. Exact displayed paths
// select admitted bindings for source/hash/read checks; raw-header checks separately prove compaction.
const canonicalSourceFacts = new Map();
let fixtureFrame = () => undefined;
function rootedTechnical(header) {
  assert.ok(Array.isArray(header.files));
  const entries = header.files.flatMap(group => group.entries.map(entry => ({ ...entry,
    path: typeof group.root === "string" && typeof entry.path === "string" ? join(group.root, entry.path) : entry.path })));
  assert.ok(entries.every(entry => !Object.hasOwn(entry, "role") && !Object.hasOwn(entry, "recorded_fields_not_shown")));
  const references = { ...header.files_notes };
  for (const entry of entries) {
    const source = canonicalSourceFacts.get(entry.path);
    if (source) references.primary = { status: entry.status, source };
  }
  const frame = fixtureFrame(header.run);
  const leaves = new Map([["context-index.json", "context_index"], ["result.json", "result"], ["steps.json", "execution"], ["run.json", "metadata"]]);
  const selected = entries.filter(entry => typeof entry.path === "string" && leaves.has(basename(entry.path)) &&
    frame && dirname(entry.path) === frame.state_dir);
  let runFiles;
  if (selected.length) runFiles = { run: header.run, run_instance_id: frame.run_instance_id,
    locations: { state: "available", directory: frame.state_dir,
      files: selected.map(entry => ({ role: leaves.get(basename(entry.path)), state: "present", path: entry.path })) } };
  else if (typeof header.files_status === "string" && header.files_status.startsWith("Run locations unavailable: "))
    runFiles = { run: header.run, run_instance_id: frame?.run_instance_id,
      locations: { state: "unavailable", reason: header.files_status.slice("Run locations unavailable: ".length) } };
  return { references, runFiles };
}

function deliveredBody(record, full) {
  assert.ok(full.isWellFormed());
  const bodies = record.blocks.filter(block => block.kind === "body");
  assert.equal(bodies.length, 1, "Selected producer body is one part, including selected empty body0");
  const body = bodies[0].text, shown = [...body].length, total = [...full].length;
  assert.equal(body, [...full].slice(0, shown).join(""), "Actual independently recovered producer/postprivacy source prefix");
  assert.ok(shown <= total);
  assert.ok(!(full[body.length - 1] === "\r" && full[body.length] === "\n"), "Source prefix must not split an original CRLF pair");
  const omission = total - shown, cut = record.blocks.indexOf(bodies[0]);
  const line = 1 + (body.match(/\n/gu) ?? []).length;
  const fileContinuation = Array.isArray(record.header.files) && record.header.state === "done";
  const marker = fileContinuation ? `[Read from line ${line}]` : `[${omission} characters omitted]`;
  const known = record.blocks.filter(block => block.kind === "marker" && /^\[(?:\d+ characters omitted|Read from line \d+)\]$/u.test(block.text));
  assert.deepEqual(known.map(block => block.text), omission ? [marker] : []);
  if (fileContinuation) {
    const recommended = record.header.files.flatMap(group => group.entries).filter(entry => entry.continue_from_line !== undefined);
    assert.equal(recommended.length, omission ? 1 : 0);
    if (omission) assert.equal(recommended[0].continue_from_line, line);
  }
  if (omission) {
    assert.equal(record.blocks[cut + 1]?.kind, "marker"); assert.equal(record.blocks[cut + 1]?.text, "\n");
    assert.equal(record.blocks[cut + 2]?.kind, "marker"); assert.equal(record.blocks[cut + 2]?.text, marker);
  }
  return body;
}
function candidateRecord(text, batchId) {
  assert.equal(typeof text, "string");
  assert.ok(text.isWellFormed() && Buffer.byteLength(text, "utf8") <= 49152);
  assert.ok(text.startsWith("---\nrun: "));
  // This search is ONLY in the compiler header; consume body bytes by declared lengths.
  const end = text.indexOf("\n---\n", 4); assert.ok(end > 4);
  const yaml = text.slice(4, end + 1); assert.ok(!yaml.includes("\n\n"));
  const document = parseDocument(yaml, { version: "1.2", schema: "core", uniqueKeys: true });
  assert.deepEqual(document.errors, []); assert.deepEqual(document.warnings, []);
  const header = document.toJS({ maxAliasCount: 0 }), keys = Object.keys(header);
  assert.equal(oracleYaml(header), yaml, "Canonical compiler header only; no YAML/body normalization");
  assert.deepEqual(keys.slice(0, 3), ["run", "state", "files"]);
  assert.equal(typeof header.run, "string"); assert.ok(header.run.length > 0);
  assert.equal(header.state, "done");
  const allowed = ["run", "state", "files", "files_status", "files_notes", "run_files_unavailable",
    "run_files_omission", "redacted", "text_warnings", "_completion"];
  assert.ok(keys.every(key => allowed.includes(key)), "No index, body-coverage metadata or legacy facade fields");
  if (Object.hasOwn(header, "redacted")) assert.equal(header.redacted, true);
  const core = header._completion;
  assert.deepEqual(Object.keys(core), ["codec", "batch_id", "service", "parts"]);
  assert.deepEqual(core.service, { header_layout: "rooted_files_v4" });
  assert.equal(core.codec, "completion_yaml_core_v1"); assert.equal(core.batch_id, batchId);
  assert.equal(typeof core.batch_id, "string"); assert.ok(core.batch_id.trim() && core.batch_id.length <= 128);
  assert.ok(Array.isArray(core.parts) && core.parts.length > 0);
  const blocks = []; let cursor = end + 5;
  for (const part of core.parts) {
    const keys = Object.keys(part); assert.equal(keys.length, 1);
    const kind = keys[0], length = part[kind];
    assert.ok(["body", "marker"].includes(kind) && Number.isSafeInteger(length) && length >= 0 && length <= text.length - cursor);
    const value = text.slice(cursor, cursor + length); assert.equal(value.length, length); assert.ok(value.isWellFormed());
    blocks.push({ kind, text: value }); cursor += length;
  }
  assert.ok(blocks.some(block => block.kind === "body"), "A framed result must select its actual body");
  assert.equal(cursor, text.length, "Whole packet consumed: no extra compiler HTML tail or unadmitted bytes");
  const restored = rootedTechnical(header);
  Object.defineProperty(header, "references", { value: restored.references });
  if (restored.runFiles) Object.defineProperty(header, "run_files", { value: restored.runFiles });
  for (const ref of [header.references?.primary, header.references?.diagnostic_metadata].filter(Boolean)) {
    for (const key of ["state", "chars_shown", "chars_total", "chars_omitted", "utf8_range", "shown_bytes", "truncated", "upstream_truncated"])
      assert.equal(Object.hasOwn(ref, key), false, `No YAML body coverage: ${key}`);
  }
  assert.match(yaml, /files:\n/u); assert.match(yaml, /_completion:\n  codec:/u);
  const decoded = delivery.readCompletionYamlCarrier(text); assert.equal(decoded.state, "available");
  assert.equal(decoded.packet.batchId, batchId); // Auxiliary consistency, NOT the expected body/source oracle.
  return { header, blocks };
}
const digest = value => createHash("sha256").update(value).digest("hex");
const reports = [];
{
  const mode = "tools", completionRequest = 2;
  let manager = SessionManager.create(agentDir, join(agentDir, "sessions"));
  const candidateCaptures = [], candidateContexts = [], candidateProviders = [];
  let candidateText, candidateEvidence;
  const ownerId = manager.getSessionId();
  const flatRoot = dirname(getRunStateRoot(agentDir));
  const flat = directRunSessionPaths(flatRoot, ownerId);
  const launchToolName = "fixture_spawn_flat", runName = "tools-first";
  let flatRuntime;
  const { planDirectRunSessionSeed } = await loadOwner("async-runs");
  const seed = planDirectRunSessionSeed(flatRoot, ownerId);
  assert.equal(seed.directory, flat.directory);
  await mkdir(flatRoot, { recursive: true });
  await mkdir(seed.directory);
  for (const { path, text } of seed.files) await writeFile(path, text, { flag: "wx" });
  const requests = [], errors = [];
  fixtureFrame = run => currentRun?.run === run ? currentRun : undefined;
  let toolExecutions = 0, starts = 0, settled = 0, sends = 0, spawnCalls = 0;
  let shutdown, startContext, primary, currentRun, providerError, providerFailed = false;
  const primaryText = " \r\n\uFEFF🌍 ````` exact  \r\nBearer hidden-prefix-sdk-token\n" + "x".repeat(2 * 1024 * 1024) + "\nBearer hidden-sdk-source-token\nTAIL🌈";
  const script = join(agentDir, "tools-emit.cjs");
  await writeFile(script, `process.stdout.write(${JSON.stringify(primaryText)});`);
  const artifactDeclarations = Object.fromEntries(Array.from({ length: 5 }, (_, i) =>
    [`declared-${i}`, join(agentDir, `never-created-${i}.bin`)]));
  const spawnArgs = { as: `run:${runName}`, template: "{node} {script}", values: { node: process.execPath, script }, artifacts: artifactDeclarations };
  const readOutcome = async run => {
    let result;
    try {
      result = JSON.parse(await readFile(join(run.state_dir, "result.json"), "utf8"));
      assert.equal(result.terminal_acceptance, "natural");
      assert.equal(result.code, 0, failureContext("readOutcome", run, result));
      assert.equal(result.primary_text_protocol, "run-primary-text-v1");
      for (const removed of ["artifact_inventory", "artifact_inventory_protocol", "result_diagnostics", "result_diagnostics_protocol"]) {
        assert.equal(Object.hasOwn(result, removed), false, removed);
      }
      primary = { output: result.output }; assert.ok(primary.output);
      canonicalSourceFacts.set(primary.output.source.path, primary.output.source);
      const execution = JSON.parse(await readFile(join(run.state_dir, "steps.json"), "utf8"));
      assert.equal(execution.commands[0].stdout_truncated, true);
      assert.doesNotMatch(JSON.stringify(execution), /stdoutSha256/); assert.doesNotMatch(JSON.stringify(result), /stdoutSha256/);
    } catch (error) { reportFailure("readOutcome", run, result); throw error; }
  };
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({
    cwd: agentDir, agentDir, settingsManager: settings, noExtensions: true,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [(pi) => {
      pi.registerProvider(model.provider, {
        api: model.api, apiKey: "synthetic-fixture-only", baseUrl: model.baseUrl, models: [model],
        streamSimple: (_model, context) => {
          const request = requests.length + 1;
          assert.ok(request <= 3, "Completion continuation must terminate");
          requests.push(context.messages);
          const result = (async () => {
            if (request >= 2) {
              const observed = candidateContexts.at(-1); assert.ok(observed);
              const parts = context.messages.flatMap(message => typeof message.content === "string" ? [message.content]
                : (message.content ?? []).flatMap(part => part.type === "text" ? [part.text] : []));
              const matches = parts.filter(text => text === observed.content); assert.equal(matches.length, 1);
              candidateProviders.push({ content_sha256: digest(matches[0]), messages: context.messages.length });
              const converted = context.messages.filter(message => (typeof message.content === "string" ? message.content === observed.content
                : message.content?.some(part => part.type === "text" && part.text === observed.content)));
              assert.equal(converted.length, 1); assert.equal(converted[0].role, "user");
              assert.equal(Object.hasOwn(converted[0], "customType"), false); assert.equal(Object.hasOwn(converted[0], "details"), false);
              assert.equal(candidateCaptures.length, 1, "No recapture on continuation/reopen");
              const { journal: capturedJournal } = candidateCaptures[0], batch = capturedJournal.completion_batch;
              assert.equal(capturedJournal.owner_id, ownerId); assert.equal(batch.phase, "pending");
              assert.equal(batch.members.length, 1); assert.equal(batch.members[0].run, currentRun.run);
              assert.equal(batch.members[0].state_dir, currentRun.state_dir);
              assert.equal(batch.members[0].run_instance_id, currentRun.run_instance_id);
              const record = candidateRecord(matches[0], batch.batch_id);
              assert.equal(record.header.run, currentRun.run);
              assert.deepEqual(batch.members[0].primary_text, primary);
              assert.deepEqual(batch.members[0].artifacts, artifactDeclarations);
              for (const [name, path] of Object.entries(artifactDeclarations)) {
                assert.ok(record.header.files.some(group => group.entries.some(entry => entry.name === name && join(group.root, entry.path) === path)), name);
              }
              assert.deepEqual(record.header.references.primary.source, primary.output.source);
              if (record.header.run_files) {
                assert.equal(record.header.run_files.run_instance_id, currentRun.run_instance_id);
                assert.equal(record.header.run_files.locations.directory, currentRun.state_dir);
              } else assert.equal(record.header.run_files_omission?.omitted, 1);
              assert.equal(record.header.references.diagnostic_metadata, undefined);
              const full = await readSource(record.header.references.primary.source, primary.output);
              assert.ok(full.startsWith(" \r\n\uFEFF🌍 ````` exact  \r\n")); assert.ok(full.endsWith("TAIL🌈"));
              assert.equal(full, primaryText, "Output is published exactly as printed");
              deliveredBody(record, full);
              const body = record.blocks.filter(block => block.kind === "body").map(block => block.text).join("");
              assert.ok(body.length > 0); assert.equal(body, [...full].slice(0, [...body].length).join(""));
              const omitted = [...full].length - [...body].length;
              const bodyIndex = record.blocks.findIndex(block => block.kind === "body");
              assert.ok(omitted > 0);
              assert.deepEqual(record.blocks.slice(bodyIndex + 1, bodyIndex + 3), [
                { kind: "marker", text: "\n" }, { kind: "marker", text: `[Read from line ${body.split("\n").length}]` },
              ], "Known loss immediately follows the raw prefix through the compiler newline part");
              assert.ok(Buffer.byteLength(matches[0]) <= 49152);
              if (request === 2) candidateText = matches[0]; else assert.equal(matches[0], candidateText);
              candidateEvidence = { batch_id: batch.batch_id, content_sha256: digest(matches[0]), source_sha256: digest(full),
                body_sha256: digest(body), source_bytes: Buffer.byteLength(full), shown_chars: [...body].length,
                journal_path: flat.deliveryPath };
            }
            const tools = request === 1;
            return {
              role: "assistant", api: model.api, provider: model.provider, model: model.id,
              content: tools ? [{ type: "toolCall", id: "fixture-spawn-1", name: launchToolName, arguments: spawnArgs }]
                : [{ type: "text", text: "Completion results integrated" }],
              stopReason: tools ? "toolUse" : "stop", timestamp: Date.now(),
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            };
          })().catch(error => { if (!providerFailed) { providerError = error; providerFailed = true; } throw error; });
          return { async *[Symbol.asyncIterator]() { const message = await result; yield { type: "done", reason: message.stopReason, message }; }, result: () => result };
        },
      });
      pi.on("turn_end", event => ({ entries: [...event.entries, { type: "custom", customType: "fixture-before-actors" }] }));
      flatRuntime = fixtureActors({ ...pi,
        registerTool: original => {
          if (original.name !== "actors_spawn") return pi.registerTool(original);
          const definition = { ...original, name: launchToolName, execute: (_id, params, _signal, _update, ctx) => {
            assert.deepEqual(params, spawnArgs);
            const launch = flatRuntime.getDirectRunLauncher(ctx); assert.ok(launch, "Actual SDK lifetime must be admitted before launch");
            const details = launch({ run_id: runName, template: params.template, values: params.values, artifacts: params.artifacts });
            return { content: [{ type: "text", text: "Started through the isolated fixture port" }], details };
          } };
          const spawnTool = { ...definition, execute: async (...args) => {
            assert.equal(launching, false, "This fixture issues one launch per model request, never overlapping captures");
            launching = true; await persistCapture();
            const reply = await definition.execute(...args);
            // Capture the real launch receipt before assertions or any awaited fixture operation.
            const run = { pid: reply.details?.pid, state_dir: reply.details?.state_dir, run: reply.details?.run,
              run_instance_id: reply.details?.run_instance_id, settled: false, mode, request: requests.length, index: spawnCalls };
            captureWorkFrame(run, ownerId);
            captured.push(run); currentRun = run; launching = false; await persistCapture();
            assert.ok(Number.isSafeInteger(run.pid) && run.pid > 0 && typeof run.state_dir === "string" && typeof run.run_instance_id === "string");
            spawnCalls++;
            assert.equal(reply.details.ownerId, ownerId);
            assert.equal(run.state_dir, join(flat.directory, runName));
            assert.equal(reply.details.catalog_registration, undefined);
            await waitForWorkReadiness(run, ownerId, 0);
            await settle(run);
            await readOutcome(run);
            toolExecutions++;
            return reply;
          } };
          return pi.registerTool(spawnTool);
        },
        on: (name, handler) => {
          if (name === "session_shutdown") shutdown = handler;
          return pi.on(name, (event, ctx) => { if (name === "session_start") startContext = ctx; return handler(event, ctx); });
        },
        sendMessage: (...args) => { sends++; return pi.sendMessage(...args); },
      }, flatRoot, proposal => {
        const entry = proposal.entries?.find(value => value.customType === "pi-actors-run-batch");
        assert.ok(entry);
        const reading = delivery.observeDirectRunDeliveryJournal(flatRoot, ownerId);
        candidateRecord(entry.content, reading.journal.completion_batch?.batch_id);
        const journalDigest = digest(readFileSync(flat.deliveryPath));
        assert.equal(reading.unchanged(), true);
        candidateCaptures.push({ journal: reading.journal, journalDigest });
      });
      pi.on("context", event => {
        for (const message of event.messages) if (message.customType === "pi-actors-run-batch") candidateContexts.push(structuredClone(message));
      }); // Passive observer AFTER actors, with no replacement return.
      pi.on("turn_end", event => { assert.ok(event.entries.some(entry => entry.customType === "fixture-before-actors")); });
      pi.on("agent_start", () => { starts++; }); pi.on("agent_settled", () => { settled++; });
    }],
  });
  await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
  let { session } = await createAgentSession({ cwd: agentDir, agentDir, resourceLoader: loader, settingsManager: settings,
    sessionManager: manager, model, thinkingLevel: "off" });
  let primaryError; let primaryFailed = false;
  let unlisten = session.subscribe(event => {
    if (event.type === "tool_execution_start" && event.toolName === "read") {
      terminalReads.push({ mode, owner: manager.getSessionId(), args: structuredClone(event.args) });
    }
  });
  try {
    await session.bindExtensions({ onError: error => errors.push(error.error) });
    session.setActiveToolsByName([launchToolName, "read"]);
    try {
      await session.prompt("Launch the completion-boundary fixture. Do not read files, poll or inspect status.");
    } catch (error) { if (providerFailed) throw providerError; throw error; }
    if (providerFailed) throw providerError;
    assert.deepEqual(errors, []);
    assert.equal(requests.length, completionRequest, JSON.stringify({ mode, toolExecutions, spawnCalls,
      captures: captured.map(run => ({ settled: run.settled, pid: run.pid })) }));
    assert.equal(starts, 1); assert.equal(settled, 1);
    assert.equal(sends, 0, "Active completion delivery must not use native sendMessage queues");
    const batches = manager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "pi-actors-run-batch");
    assert.equal(batches.length, 1); assert.equal(session.getLastAssistantText(), "Completion results integrated");
    assert.equal(terminalReads.length, 0);
    const entry = batches[0], file = manager.getSessionFile(); assert.ok(file);
    assert.equal(entry.content, candidateText); assert.deepEqual(entry.details, candidateContexts.at(-1).details);
    assert.deepEqual(entry.details.pi_actors_presentation, { format: "completion_yaml_core_v1", content_sha256: digest(candidateText) });
    assert.equal(entry.details.pi_actors_delivery.batch_id, candidateEvidence.batch_id);
    const diskEntries = (await readFile(file, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    const disk = diskEntries.filter(row => row.type === "custom_message" && row.customType === entry.customType);
    assert.deepEqual(disk, [entry], "Actual SDK disk content AND details, not a manually appended source");
    const journalBefore = await readFile(flat.deliveryPath);
    const { journal } = delivery.observeDirectRunDeliveryJournal(flatRoot, ownerId);
    assert.equal(journal.owner_id, ownerId);
    assert.equal(journal.completion_batch, undefined);
    assert.deepEqual(journal.receipts.map(row => [row.kind, row.delivery_id]), [["completion_batch", candidateEvidence.batch_id]]);
    assert.equal(typeof journal.receipts[0].presented_at, "string");
    const handledPath = join(currentRun.state_dir, "terminal-handled.json"), handledBefore = await readFile(handledPath);
    assert.equal(JSON.parse(handledBefore).run_instance_id, currentRun.run_instance_id);
    assert.equal(candidateCaptures.length, 1);
    assert.equal(candidateContexts.length, 1); assert.equal(candidateProviders.length, 1);
    initTheme("dark");
    const renderer = session.extensionRunner.getMessageRenderer(entry.customType); assert.equal(typeof renderer, "function");
    const rendererInputs = [], rendererObservations = [];
    const descendants = value => [value, ...(value.children ?? []).flatMap(descendants)];
    const record = candidateRecord(entry.content, candidateEvidence.batch_id);
    const expectedBody = record.blocks.filter(block => block.kind === "body").map(block => block.text).join("").replaceAll(/\r\n|\r/gu, "\n");
    const component = new CustomMessageComponent(entry, (message, options, theme) => {
      rendererInputs.push(structuredClone(message));
      const original = renderer(message, options, theme);
      // Diagnostic native descendants, not a public SDK introspection contract.
      const nodes = descendants(original), markdown = nodes.filter(node => node.constructor.name === "Markdown");
      rendererObservations.push({ expanded: options.expanded, markdown_bodies: markdown.length,
        text_nodes: nodes.filter(node => node.constructor.name === "Text").length,
        body_sha256: markdown.length === 1 ? digest(markdown[0].text) : null,
        expanded_text_sha256: options.expanded && original.constructor.name === "Text" ? digest(stripTerminalSequences(original.text)) : null });
      return original; // NEVER replace the actual registered native component.
    });
    const cutLines = component.render(72).map(stripTerminalSequences).filter(line => line.trim());
    const cut = record.blocks.at(-1);
    assert.equal(cut?.kind, "marker"); assert.match(cut.text, /^\[Read from line \d+\]$/u);
    assert.equal(cutLines.at(-1)?.trim(), cut.text, "The real cut marker ends the compact card");
    component.invalidate(); assert.ok(component.render(52).length);
    component.setExpanded(true); assert.ok(component.render(52).length);
    assert.ok(rendererInputs.length > 0); assert.equal(rendererInputs[0].content, entry.content);
    assert.deepEqual(rendererInputs[0].details, entry.details);
    // Assert OUTSIDE the SDK callback: its native fallback catches renderer throws.
    assert.deepEqual(rendererObservations.map(row => row.expanded), [false, false, true]);
    assert.deepEqual(rendererObservations.map(row => row.markdown_bodies), [1, 1, 0]);
    assert.deepEqual(rendererObservations.map(row => row.body_sha256), [digest(expectedBody), digest(expectedBody), null]);
    assert.ok(rendererObservations.every(row => row.text_nodes > 0));
    assert.equal(rendererObservations[2].expanded_text_sha256, digest(entry.content.replaceAll(/\r\n|\r/gu, "\n")));
    // Synthetic complete card through the same loaded renderer; no additional Run, send or saved entry.
    const complete = delivery.encodeCompletionYamlCarrier({ batchId: "complete-display-check",
      records: [{ metadata: { run: "complete", state: "done" }, parts: [{ body: "**COMPLETE_BODY**" }] }],
      service: { header_layout: "rooted_files_v4" } });
    assert.equal(complete.state, "available");
    const completeView = new CustomMessageComponent({ ...entry, content: complete.text,
      details: { pi_actors_presentation: { format: "completion_yaml_core_v1", content_sha256: digest(complete.text) } } }, renderer);
    const completeLines = completeView.render(52).map(stripTerminalSequences).filter(line => line.trim());
    assert.equal(completeLines.at(-1)?.trim(), "COMPLETE_BODY");
    assert.doesNotMatch(completeLines.join("\n"), /Expand message|_completion/u);
    const originalManager = manager, originalContext = startContext;
    await shutdown({ type: "session_shutdown", reason: "quit" }, startContext);
    session.dispose(); unlisten(); unlisten = () => {};
    manager = SessionManager.open(file); assert.equal(manager.getSessionId(), ownerId); assert.notEqual(manager, originalManager);
    assert.deepEqual(manager.getBranch().filter(row => row.type === "custom_message" && row.customType === entry.customType), [entry]);
    await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
    ({ session } = await createAgentSession({ cwd: agentDir, agentDir, resourceLoader: loader, settingsManager: settings,
      sessionManager: manager, model, thinkingLevel: "off" }));
    await session.bindExtensions({ onError: error => errors.push(error.error) });
    assert.equal(typeof flatRuntime.getDirectRunLauncher(startContext), "function", "Saved owner admitted through a new SDK lifetime");
    assert.equal(flatRuntime.getDirectRunLauncher(originalContext), undefined);
    session.setActiveToolsByName([]);
    try { await session.prompt("Continue from the saved completion without launching or reading anything."); }
    catch (error) { if (providerFailed) throw providerError; throw error; }
    assert.deepEqual(errors, []); assert.equal(requests.length, 3); assert.equal(spawnCalls, 1);
    assert.equal(candidateCaptures.length, 1); assert.equal(candidateContexts.length, 2); assert.equal(candidateProviders.length, 2);
    assert.equal(candidateContexts[1].content, entry.content); assert.deepEqual(candidateContexts[1].details, entry.details);
    assert.equal(sends, 0); assert.deepEqual(await readFile(flat.deliveryPath), journalBefore);
    assert.deepEqual(await readFile(handledPath), handledBefore);
    assert.deepEqual(manager.getBranch().filter(row => row.type === "custom_message" && row.customType === entry.customType), [entry]);
    candidateEvidence = { ...candidateEvidence, layout, profile, composition: "isolated-flat-proposal-observer-not-default-entrypoint",
      owner: ownerId, session_file: file, native_entry_sha256: digest(JSON.stringify(entry)), session_file_sha256: digest(await readFile(file)),
      capture_count: candidateCaptures.length, native_entries: disk.length, context_count: candidateContexts.length,
      provider_count: candidateProviders.length, renderer_calls: rendererInputs.length, renderer_observations: rendererObservations,
      reopened: true, journal_sha256: digest(journalBefore), capture_journal_sha256: candidateCaptures[0].journalDigest,
      component: "public-manual-native-not-interactive", frame: { ...currentRun } };
    await writeFile(join(agentDir, "candidate-witness.json"), JSON.stringify(candidateEvidence));
    reports.push({ mode, requests: requests.length, starts, settled, batches: batches.length, nativeSends: sends, toolExecutions,
      publicSpawns: 0, isolatedFlatSpawns: spawnCalls, candidate: candidateEvidence });
  } catch (error) { primaryError = error; primaryFailed = true; throw error; }
  finally {
    const cleanupErrors = [];
    for (const run of captured) { try { await settle(run); } catch (error) { cleanupErrors.push(error); } }
    try { if (shutdown && startContext) await shutdown({ type: "session_shutdown", reason: "quit" }, startContext); }
    catch (error) { cleanupErrors.push(error); }
    try { session.dispose(); } catch (error) { cleanupErrors.push(error); }
    try { unlisten(); } catch (error) { cleanupErrors.push(error); }
    try { await persistCapture(); } catch (error) { cleanupErrors.push(error); }
    if (launching || captured.some(run => !run.settled)) {
      throw new AggregateError([...(primaryFailed ? [primaryError] : []), ...cleanupErrors], "Captured fixture runner exit remains unproven; retaining state");
    }
    if (cleanupErrors.length) throw new AggregateError([...(primaryFailed ? [primaryError] : []), ...cleanupErrors], "Fixture shutdown failed after proven producer exit");
  }
}
console.log(JSON.stringify(reports));
