/**
 * Zones: real public SDK lifecycle through the unchanged extension entrypoint, source/packed shutdown evidence.
 * Owns finite isolated fixture workloads and durable PID capture; not supervision or native closure.
 */
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";

const [packageDir, agentDir, layout, scenario] = process.argv.slice(2);
assert.equal(scenario, "shutdown");
fs.mkdirSync(agentDir, { recursive: true });
fs.writeFileSync(join(agentDir, "fixture-host.json"), JSON.stringify({ pid: process.pid, agent_dir: agentDir, layout, host_exit: "not_asserted" }));
assert.ok(layout === "source" || layout === "packed");
process.env.PI_CODING_AGENT_DIR = agentDir;
const modulePath = name => pathToFileURL(join(packageDir, layout === "source" ? "lib" : "dist/lib", `${name}.${layout === "source" ? "ts" : "js"}`)).href;
const entrypointPath = join(packageDir, layout === "source" ? "index.ts" : JSON.parse(fs.readFileSync(join(packageDir, "package.json"), "utf8")).pi.extensions[0]);
const actorsSkill = join(packageDir, layout === "source" ? "skills" : "dist/skills", "actors", "SKILL.md");
const { getExtensionTmpDir, directRunSessionPaths } = await import(modulePath("paths"));
const { readProcessIdentity } = await import(modulePath("runs-process"));
fs.mkdirSync(agentDir, { recursive: true });
const manifestPath = join(agentDir, "fixture-processes.json");
const captured = [], runtimes = [], specs = [], publicLaunches = [], scopes = new WeakMap();
const settledPids = new WeakMap();
let launching = false, complete = false, providerError, publicBirthSpec, observationOrder = 0;
const nativeSpawn = childProcess.spawn;
// A loader may retain this function after builtin restoration; only the current tool-start window can arm it.
const publicBirthObserver = (...args) => {
  const child = nativeSpawn(...args), spec = publicBirthSpec;
  if (!spec) return child;
  publicBirthSpec = undefined;
  try { return captureRunner(spec, child); }
  finally { childProcess.spawn = nativeSpawn; syncBuiltinESMExports(); }
};
const persist = () => {
  const stage = `${manifestPath}.tmp`;
  fs.writeFileSync(stage, JSON.stringify({ schema: "coordinator-sdk-fixture-v1", scenario, launching, complete, captured, public_launches: publicLaunches }));
  fs.renameSync(stage, manifestPath);
};
persist();
const pause = () => new Promise(resolve => setTimeout(resolve, 25));
const absent = pid => { try { process.kill(pid, 0); return false; } catch (error) { if (error.code === "ESRCH") return true; throw error; } };
async function settlePid(row) {
  assert.ok(Number.isSafeInteger(row.pid) && row.pid > 0, "Captured fixture PID is unavailable; retaining state");
  // Repeated finally settlement retains this exact row/PID's observation, not a fresh cleanup grant.
  if (settledPids.get(row) === row.pid) return;
  const until = performance.now() + 8000;
  // ESRCH does not dispatch Node's close callback. Require both observations
  // for a runner whose actual ChildProcess close is captured by this fixture.
  while (!absent(row.pid) || (scenario === "shutdown" && row.role === "runner" && !row.close)) {
    if (performance.now() >= until) throw Error(`Captured fixture ${row.role} exit remains unproven; retaining state`);
    await pause();
  }
  row.settled_order = ++observationOrder;
  row.settled = true; settledPids.set(row, row.pid); persist();
}
function captureRunner(spec, child) {
  const row = { pid: child.pid, role: "runner", run: spec.run, ownerId: spec.ownerId, state_dir: spec.stateDir, settled: false, captured_order: ++observationOrder };
  captured.push(row); spec.runner = row; persist(); // Positive actual birth before assertions/source reads/await.
  row.run_instance_id = JSON.parse(fs.readFileSync(join(spec.stateDir, "run.json"), "utf8")).run_instance_id; persist();
  child.once("close", (code, signal) => { row.close = { code, signal }; persist(); });
  child.once("error", () => undefined); return child;
}
function captureWork(spec) {
  if (spec.workloads.length) return true;
  let data;
  try { data = JSON.parse(fs.readFileSync(`${spec.command.ready}.1`, "utf8")); } catch (error) { if (error.code === "ENOENT") return false; throw error; }
  const row = { pid: data.pid, command: data.command, attempt: data.attempt, role: "workload", run: spec.run, run_instance_id: spec.runner.run_instance_id, ownerId: spec.ownerId, state_dir: spec.stateDir, settled: false, captured_order: ++observationOrder };
  captured.push(row); spec.workloads.push(row); persist();
  assert.ok(Number.isSafeInteger(row.pid) && row.pid > 0, "Captured fixture workload PID unavailable; retaining state");
  assert.equal(row.command, 1); assert.equal(row.attempt, 1);
  return true;
}
async function ready(spec) {
  const until = performance.now() + 5000;
  while (!captureWork(spec)) {
    if (performance.now() >= until) throw Error("Captured fixture workload PID unavailable; retaining state");
    await pause();
  }
}
async function finish(spec) {
  await ready(spec); // Capture the actual workload birth before permitting it to finish.
  fs.writeFileSync(`${spec.command.gate}.1`, "release");
  await settlePid(spec.workloads[0]);
  await settlePid(spec.runner);
  const result = JSON.parse(fs.readFileSync(join(spec.stateDir, "result.json"), "utf8"));
  assert.equal(result.terminal_acceptance, "natural"); assert.equal(result.code, 0, "Fixture root code differs; retaining state");
  const execution = JSON.parse(fs.readFileSync(join(spec.stateDir, "steps.json"), "utf8"));
  assert.equal(execution.run_instance_id, spec.runner.run_instance_id); assert.equal(execution.commands.length, 1);
  assert.deepEqual(execution.commands[0].attempts.map(attempt => [attempt.attempt, attempt.code, attempt.native_exit_code]), [[1, 0, 0]]);
}
function makeSpec(run) {
  // A Run directory belongs to its logical session; the owner is known when the session is created.
  const spec = { run, workloads: [] };
  let stateDirOverride;
  Object.defineProperty(spec, "stateDir", { enumerable: true,
    get: () => stateDirOverride ?? join(directRunSessionPaths(getExtensionTmpDir(), spec.ownerId).directory, run),
    set: value => { stateDirOverride = value; } });
  specs.push(spec);
  const base = join(agentDir, `${run}.command-1`), command = { ordinal: 1, script: `${base}.cjs`, gate: `${base}.release`, ready: `${base}.ready.json` };
  spec.command = command; spec.script = command.script;
  fs.writeFileSync(command.script, `const fs = require('node:fs');
    const ready = ${JSON.stringify(command.ready + ".1")}, gate = ${JSON.stringify(command.gate + ".1")};
    fs.writeFileSync(ready + '.tmp', JSON.stringify({pid:process.pid, command:1, attempt:1})); fs.renameSync(ready + '.tmp', ready);
    const until = Date.now() + 90000; const timer = setInterval(() => {
      if (fs.existsSync(gate)) { clearInterval(timer); process.stdout.write('finite SDK entrypoint launch fixture'); }
      else if (Date.now() >= until) { clearInterval(timer); process.exitCode = 1; }
    }, 10);`);
  spec.values = { node: process.execPath, script: spec.script };
  spec.template = "{node} {script}";
  return spec;
}
const model = { id: "coordinator-lifetime-fixture", name: "Coordinator lifetime fixture", api: "coordinator-lifetime-fixture", provider: "coordinator-lifetime-fixture",
  baseUrl: "https://unused.invalid", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
let nextSpec;
const factory = async ({ cwd, sessionManager, sessionStartEvent }) => {
  const spec = nextSpec; nextSpec = undefined;
  assert.ok(spec, "Every fixture session owns one finite launch");
  spec.ownerId = sessionManager.getSessionId();
  const scope = { spec, requests: 0, errors: [] };
  const services = await createAgentSessionServices({ cwd, agentDir,
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
    resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [entrypointPath],
      noSkills: false, additionalSkillPaths: [actorsSkill], noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => {
        pi.registerProvider(model.provider, { api: model.api, apiKey: "synthetic-fixture-only", baseUrl: model.baseUrl, models: [model],
          streamSimple: (_model, context) => {
            const result = (async () => {
              const failure = context.messages.find(message => message.role === "toolResult" && message.isError);
              assert.equal(failure, undefined, JSON.stringify(failure));
              scope.requests++; assert.ok(scope.requests <= 8, "Synthetic SDK provider must terminate");
              let call;
              if (scope.requests === 1) call = { name: "read", arguments: { path: actorsSkill } };
              else if (!spec.runner) {
                const latest = [...context.messages].reverse().find(message => message.role === "toolResult");
                assert.equal(latest.toolName, "read"); assert.match(JSON.stringify(latest.content), /Run workflow/);
                scope.launch.skill_read = true; persist();
                call = { name: "spawn", arguments: { as: `run:${spec.run}`,
                  template: spec.template, values: spec.values, artifacts: { declared_only: join(agentDir, "not-produced.txt") } } };
              } else if (!spec.finished) {
                await ready(spec);
                assert.equal(scope.session.isStreaming, true);
                if (scope.finishing) { await finish(spec); spec.finished = true; }
              }
              return { role: "assistant", api: model.api, provider: model.provider, model: model.id,
                content: call ? [{ type: "toolCall", id: `lifetime-${scope.requests}`, ...call }] : [{ type: "text", text: "Finite lifetime fixture observed" }],
                stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
            })().catch(error => { providerError ??= error; throw error; });
            return { async *[Symbol.asyncIterator]() { const message = await result; yield { type: "done", reason: message.stopReason, message }; }, result: () => result };
          } });
        // The real SDK-loaded extension owns tools and lifecycle; this factory instruments the provider only.
      }] } });
  const loaded = services.resourceLoader.getExtensions(), entry = loaded.extensions.find(extension => extension.path === entrypointPath);
  scope.launch = { run: spec.run, owner: sessionManager.getSessionId(), session_file: sessionManager.getSessionFile(), loaded_path: entry?.path ?? null,
    resolved_path: entry?.resolvedPath ?? null, registered_tools: entry ? [...entry.tools.keys()].sort() : [], handlers: entry ? [...entry.handlers.keys()].sort() : [],
    other_spawn_providers: loaded.extensions.filter(extension => extension !== entry && extension.tools.has("spawn")).map(extension => extension.path),
    events: [], skill_read: false, private_observer: "not_installed", runtime_disposed: false };
  spec.launch = scope.launch; publicLaunches.push(scope.launch); persist();
  assert.deepEqual(loaded.errors, []); assert.ok(entry?.tools.has("spawn")); assert.deepEqual(scope.launch.other_spawn_providers, []);
  assert.ok(services.resourceLoader.getSkills().skills.some(skill => skill.filePath === actorsSkill));
  for (const event of ["session_start", "session_shutdown", "before_agent_start", "context", "turn_end", "agent_settled"]) assert.ok(entry.handlers.has(event));
  const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, thinkingLevel: "off" });
  scope.session = result.session;
  scopes.set(result.session, scope);
  return { ...result, services, diagnostics: services.diagnostics };
};
async function bind(runtime) {
  const scope = scopes.get(runtime.session); await runtime.session.bindExtensions({ onError: error => scope.errors.push(error.error) });
  runtime.session.setActiveToolsByName(["read", "spawn"]); return scope;
}
async function launchJourney(runtime, scope, spec) {
  let restore = () => {};
  const unlisten = runtime.session.subscribe(event => {
    if (!["tool_execution_start", "tool_execution_end"].includes(event.type)) return;
    const row = { type: event.type, name: event.toolName, id: event.toolCallId,
      ...(event.type === "tool_execution_start" && event.toolName === "read" ? { path: event.args?.path } : {}),
      ...(event.type === "tool_execution_start" && event.toolName === "spawn" ? { template: structuredClone(event.args?.template) } : {}),
      ...(event.type === "tool_execution_end" ? { is_error: event.isError === true } : {}) };
    scope.launch.events.push(row); persist();
    if (event.type === "tool_execution_start" && event.toolName === "spawn") {
      launching = true; persist();
      assert.equal(publicBirthSpec, undefined); publicBirthSpec = spec;
      restore = () => { publicBirthSpec = undefined; childProcess.spawn = nativeSpawn; syncBuiltinESMExports(); };
      childProcess.spawn = publicBirthObserver; syncBuiltinESMExports();
    } else if (event.type === "tool_execution_end" && event.toolName === "spawn") {
      restore(); scope.publicReceipt = event.result?.details;
      const details = scope.publicReceipt;
      scope.launch.receipt = { run: details?.run, run_instance_id: details?.run_instance_id, pid: details?.pid,
        ownerId: details?.ownerId, state_dir: details?.state_dir, launch_kind: details?.launch_kind };
      // The receipt is the only truthful source for a session-scoped directory.
      if (typeof details?.state_dir === "string") { spec.stateDir = details.state_dir; if (spec.runner) spec.runner.state_dir = details.state_dir; }
      launching = false; persist();
    }
  });
  try {
    await runtime.session.prompt("Read the active Actors Skill, then launch the finite public entrypoint fixture."); if (providerError) throw providerError;
    const receipt = scope.publicReceipt;
    assert.equal(receipt.pid, spec.runner.pid); assert.equal(receipt.run_instance_id, spec.runner.run_instance_id); assert.equal(receipt.launch_kind, "spawn");
    for (const key of ["origin", "snapshot_references", "catalog_registration_error", "catalog_registration"]) assert.equal(Object.hasOwn(receipt, key), false);
    const { directory } = directRunSessionPaths(getExtensionTmpDir(), spec.ownerId);
    assert.equal(spec.stateDir, join(directory, spec.run));
    const row = JSON.parse(fs.readFileSync(join(spec.stateDir, "run.json"), "utf8"));
    assert.equal(row.state_dir, spec.stateDir); assert.equal(row.run, spec.run);
    assert.equal(row.run_instance_id, spec.runner.run_instance_id); assert.equal(row.ownerId, spec.ownerId);
    assert.equal(fs.existsSync(join(directory, ".index.json")), false, "Launch does not create a session catalogue");
    assert.equal(scope.session.isStreaming, false); await ready(spec);
  } finally { restore(); unlisten(); }
}
function shutdownLiveFrame(spec) {
  const meta = JSON.parse(fs.readFileSync(join(spec.stateDir, "run.json"), "utf8"));
  assert.equal(meta.pid, spec.runner.pid); assert.equal(meta.run_instance_id, spec.runner.run_instance_id);
  assert.equal(meta.ownerId, spec.ownerId);
  return [spec.runner, ...spec.workloads].map(row => {
    process.kill(row.pid, 0);
    const identity = readProcessIdentity(row.pid);
    assert.ok(identity); assert.equal(identity.platform, process.platform);
    if (process.platform === "linux" || identity.cwd !== undefined) assert.equal(identity.cwd, agentDir);
    assert.ok(identity.command.includes(row.role === "runner" ? "async-runner" : spec.script));
    if (row.role === "runner") assert.deepEqual(identity, meta.process_identity);
    return { pid: row.pid, role: row.role, identity };
  });
}
async function shutdownJourney() {
  assert.ok(["linux", "darwin", "win32"].includes(process.platform), "Run this witness only on an actual supported CI operating system");
  const owned = makeSpec("sdk-shutdown-owned"); nextSpec = owned;
  const ownerRuntime = await createAgentSessionRuntime(factory, { cwd: agentDir, agentDir,
    sessionManager: SessionManager.create(agentDir, join(agentDir, "shutdown-owner-sessions")) });
  runtimes.push(ownerRuntime);
  const ownerScope = await bind(ownerRuntime);
  await launchJourney(ownerRuntime, ownerScope, owned);
  const foreign = makeSpec("sdk-shutdown-foreign"); nextSpec = foreign;
  const foreignRuntime = await createAgentSessionRuntime(factory, { cwd: agentDir, agentDir,
    sessionManager: SessionManager.create(agentDir, join(agentDir, "shutdown-foreign-sessions")) });
  runtimes.push(foreignRuntime);
  const foreignScope = await bind(foreignRuntime);
  await launchJourney(foreignRuntime, foreignScope, foreign);
  assert.notEqual(owned.ownerId, foreign.ownerId);
  const before = { owned: shutdownLiveFrame(owned), foreign: shutdownLiveFrame(foreign) };
  assert.equal(owned.workloads.length, 1); assert.equal(foreign.workloads.length, 1);
  const gate = owned.command.gate + ".1";
  assert.equal(fs.existsSync(gate), false);
  const metadata = fs.readFileSync(join(owned.stateDir, "run.json"));
  owned.shutdownAttempted = true; persist();
  // Dispose is one-shot even on partial failure; cleanup may release fixture gates, never retry Kill.
  runtimes.splice(runtimes.indexOf(ownerRuntime), 1);
  await ownerRuntime.dispose();
  owned.launch.runtime_disposed = true; persist();
  assert.deepEqual(ownerScope.errors, []);
  // The flat shutdown keeps its report in the canonical Run Trace (asserted below), not in a root-level summary file.
  const started = performance.now();
  await settlePid(owned.runner);
  await settlePid(owned.workloads[0]);
  const observationMs = performance.now() - started;
  assert.ok(owned.runner.close, "Actual runner close must be observed, not inferred from a status");
  if (process.platform === "win32") {
    assert.equal(owned.runner.close.signal, null);
    assert.ok(Number.isSafeInteger(owned.runner.close.code), "Windows reports its actual exit status, not a POSIX signal");
  } else assert.deepEqual(owned.runner.close, { code: null, signal: "SIGKILL" });
  assert.equal(fs.existsSync(gate), false, "Workload release gate stays closed through native absence observation");
  assert.deepEqual(fs.readFileSync(join(owned.stateDir, "run.json")), metadata);
  const killEvents = fs.readFileSync(join(owned.stateDir, "trace.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(item => item.kind === "run.kill");
  assert.equal(killEvents.length, 1); assert.equal(killEvents[0].data.pid, owned.runner.pid);
  assert.equal(killEvents[0].data.signal, "SIGKILL");
  const signalPlan = killEvents[0].data;
  assert.equal(signalPlan.signalTarget, process.platform === "win32" ? "processTree" : "processGroup");
  if (process.platform === "win32") {
    assert.equal(signalPlan.command, "taskkill");
    assert.deepEqual(signalPlan.args, ["/PID", String(owned.runner.pid), "/T", "/F"]);
  }
  const foreignAfter = shutdownLiveFrame(foreign);
  assert.deepEqual(foreignAfter, before.foreign, "Another logical owner survives the first SDK shutdown unchanged");
  assert.equal(fs.existsSync(foreign.command.gate + ".1"), false);
  owned.shutdownVerified = true; persist();
  foreignScope.finishing = true;
  await foreignRuntime.session.prompt("Finish only the foreign controlled fixture naturally."); if (providerError) throw providerError;
  assert.equal(foreign.finished, true); assert.deepEqual(foreignScope.errors, []);
  runtimes.splice(runtimes.indexOf(foreignRuntime), 1);
  await foreignRuntime.dispose(); foreign.launch.runtime_disposed = true; persist();
  assert.deepEqual(foreignScope.errors, []);
  console.log(JSON.stringify({ layout, scenario, platform: process.platform, before, foreign_after_owned_shutdown: foreignAfter,
    requested_signal: "SIGKILL", signal_plan: signalPlan,
    runner_close: owned.runner.close, observation_ms: observationMs, fixture_watchdog_ms: 90000,
    owned: { run: owned.run, owner: owned.ownerId, generation: owned.runner.run_instance_id, state_dir: owned.stateDir,
      gate, gate_released: false, observed_workload_exit: "verified_absence_only" },
    foreign: { run: foreign.run, owner: foreign.ownerId, generation: foreign.runner.run_instance_id,
      terminal_acceptance: "natural", code: 0 },
    launches: publicLaunches, capturedPids: captured.length, whole_scope_closure: "not_asserted", crash_supervision: "not_asserted" }));
}
let primaryError;
try {
  await shutdownJourney();
} catch (error) { primaryError = error; }
finally {
  const cleanupErrors = [];
  for (const spec of specs) {
    try {
      if (spec.shutdownAttempted) {
        if (!spec.shutdownVerified) fs.writeFileSync(spec.command.gate + ".1", "fixture failure cleanup");
        for (const row of [...spec.workloads, spec.runner]) await settlePid(row);
      } else if (spec.runner) await finish(spec);
    } catch (error) { cleanupErrors.push(error); }
  }
  // No teardown is invoked with fixture process absence still unproven.
  if (!cleanupErrors.length) for (const runtime of runtimes) { try { await runtime.dispose(); } catch (error) { cleanupErrors.push(error); } }
  complete = !launching && cleanupErrors.length === 0 && captured.every(row => row.settled === true); persist();
  if (cleanupErrors.length) throw new AggregateError([...(primaryError ? [primaryError] : []), ...cleanupErrors], "Captured fixture runner exit remains unproven; retaining state");
}
if (primaryError) throw primaryError;
