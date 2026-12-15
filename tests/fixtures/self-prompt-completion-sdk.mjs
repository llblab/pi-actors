// Real coordinator lifecycle and scripted provider for a pending followUp that
// coincides with an actual Run completion delivered on settlement. No network.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSessionFromServices, createAgentSessionRuntime, createAgentSessionServices,
  SessionManager, SettingsManager, VERSION,
} from "@earendil-works/pi-coding-agent";
import { settleCapturedRunner } from "./sdk-runner-settlement.mjs";

const [packageDir, agentDir, layout] = process.argv.slice(2);
assert.ok(layout === "source" || layout === "packed");
const [major, minor] = VERSION.split(".").map(Number);
assert.ok(major > 1 || (major === 1 && minor >= 1), `R1.2 regression requires supported Pi >=1.1, found ${VERSION}`);
const lineageKeys = [
  "PI_ACTORS_DELIVERY_OWNER_ID", "PI_ACTORS_DELIVERY_PARENT_RUN",
  "PI_ACTORS_DELIVERY_PARENT_INSTANCE", "PI_ACTORS_DELIVERY_PARENT_STATE_DIR",
];
for (const key of lineageKeys) assert.equal(process.env[key], undefined, `${key} must be cleared for this fixture`);
mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;

const entrypoint = join(packageDir, layout === "source" ? "index.ts" : "dist/pi-actors/index.js");
const skill = join(packageDir, layout === "source" ? "skills" : "dist/skills", "actors/SKILL.md");
const readyFile = join(agentDir, "completion-wake.ready.json");
const gateFile = join(agentDir, "completion-wake.release");
const runScript = join(agentDir, "completion-wake.cjs");
const manifestPath = join(agentDir, "fixture-processes.json");
const DELAY_MS = 3000;
const PROMPT = "autonomous loop checkpoint";
const LABEL = "Self-prompt · not from the user · no new authority";
const model = {
  id: "self-prompt-completion-fixture", name: "Self-prompt completion fixture",
  api: "self-prompt-completion-fixture", provider: "self-prompt-completion-fixture",
  baseUrl: "https://unused.invalid", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 256,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
writeFileSync(runScript, `const fs = require("node:fs");
const ready = ${JSON.stringify(readyFile)}, gate = ${JSON.stringify(gateFile)};
fs.writeFileSync(ready + ".tmp", JSON.stringify({ pid: process.pid }));
fs.renameSync(ready + ".tmp", ready);
const until = Date.now() + 90000;
const timer = setInterval(() => {
  if (fs.existsSync(gate)) { clearInterval(timer); process.stdout.write("actual Run completion for R1.2"); }
  else if (Date.now() >= until) { clearInterval(timer); process.exitCode = 1; }
}, 10);`);

const captured = [], births = [];
let captureOrder = 0;
const persistCapture = () => {
  const complete = captured.length >= 2 && captured.every(row => row.settled === true);
  const stage = `${manifestPath}.tmp`;
  writeFileSync(stage, JSON.stringify({ schema: "self-prompt-completion-fixture-v1", complete, captured }, null, 2));
  renameSync(stage, manifestPath);
};
persistCapture();

const nativeSpawn = childProcess.spawn;
const spawnHook = function (...args) {
  const child = Reflect.apply(nativeSpawn, childProcess, args);
  if (args[0] === process.execPath && Array.isArray(args[1]) &&
      args[1].some(arg => typeof arg === "string" && basename(arg) === "async-runner.mjs")) {
    assert.equal(births.some(row => row.role === "runner"), false, "Fixture expects one runner birth");
    let resolveClosed;
    const closed = new Promise(resolve => { resolveClosed = resolve; });
    const row = { pid: child.pid, role: "runner", settled: false, captured_order: ++captureOrder };
    births.push({ row, child, closed, role: "runner" });
    captured.push(row);
    persistCapture();
    assert.ok(Number.isSafeInteger(row.pid) && row.pid > 0, "Captured runner PID unavailable");
    child.once("close", (code, signal) => {
      row.close = { code, signal };
      persistCapture();
      resolveClosed();
    });
    child.once("error", error => {
      row.error = String(error?.message ?? error);
      persistCapture();
      resolveClosed();
    });
  }
  return child;
};
childProcess.spawn = spawnHook;
syncBuiltinESMExports();
const restoreSpawn = () => { childProcess.spawn = nativeSpawn; syncBuiltinESMExports(); };

const runnerBirth = () => births.find(birth => birth.row.role === "runner");
const workloadBirth = () => births.find(birth => birth.row.role === "workload");
const waitFor = async (predicate, timeoutMs, label) => {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`Timed out after ${timeoutMs}ms: ${label}`);
};
const waitForReady = () => waitFor(() => existsSync(readyFile) ? JSON.parse(readFileSync(readyFile, "utf8")) : undefined,
  5000, "workload ready file");
function captureWorkload(ready) {
  assert.ok(ready && Number.isSafeInteger(ready.pid) && ready.pid > 0, "Captured workload PID unavailable");
  assert.equal(workloadBirth(), undefined, "Fixture expects one workload birth");
  const row = { pid: ready.pid, role: "workload", settled: false, captured_order: ++captureOrder };
  captured.push(row);
  births.push({ row, role: "workload", closed: Promise.resolve() });
  persistCapture();
  return row;
}

let requests = 0, starts = 0, settlements = 0, failure, providerError;
let spawnReceipt, spawnReceiptError;
let runCompleted = false, gateReleased = false;
let completionTurnRequestAt, completionTurnSettledAt, selfPromptRequestAt, selfPromptRequests = 0;
const completionRequests = [];
const abortFlags = [];
const textOf = message => typeof message.content === "string" ? message.content
  : Array.isArray(message.content) ? message.content.map(part => typeof part?.text === "string" ? part.text : "").join("")
  : "";
const isCompletionBatch = message => message.customType === "pi-actors-run-batch" ||
  (message.role === "user" && /^---\nrun: "completion-wake"\nstate: "done"/u.test(textOf(message)) &&
    textOf(message).includes('_completion:\n  codec: "completion_yaml_core_v1"'));
const isSelfPrompt = message => message.customType === "pi-actors-notify" ||
  (message.role === "user" && textOf(message).startsWith(LABEL + "\n\n"));
const errors = [];

const factory = async ({ sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd: agentDir, agentDir, settingsManager: settings,
    resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [entrypoint], additionalSkillPaths: [skill],
      noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [pi => {
        pi.on("agent_start", () => { starts++; });
        pi.on("agent_settled", event => {
          abortFlags.push(event.aborted);
          settlements++;
          if (settlements === 2) {
            completionTurnSettledAt = performance.now();
            assert.equal(selfPromptRequestAt, undefined, "Self-prompt woke before the completion turn settled");
            assert.equal(starts, 2, "Self-prompt turn started before the completion turn settled");
          }
        });
        pi.on("agent_before_settle", async () => {
          if (runCompleted || !spawnReceipt) return;
          assert.equal(spawnReceiptError, undefined, spawnReceiptError);
          const runner = runnerBirth();
          assert.ok(runner, "Captured runner birth is missing before settlement");
          const ready = await waitForReady();
          captureWorkload(ready);
          if (!gateReleased) { gateReleased = true; writeFileSync(gateFile, "release\n"); }
          await settleCapturedRunner(workloadBirth().row, persistCapture);
          let timeout;
          try {
            await Promise.race([
              runner.closed,
              new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("Timed out waiting for runner close")), 8000); }),
            ]);
          } finally { clearTimeout(timeout); }
          assert.equal(runner.row.error, undefined, "Captured runner reported a spawn error");
          assert.deepEqual(runner.row.close, { code: 0, signal: null }, "Runner must exit naturally");
          await settleCapturedRunner(runner.row, persistCapture);
          const result = JSON.parse(readFileSync(join(spawnReceipt.state_dir, "result.json"), "utf8"));
          assert.equal(result.run_instance_id, spawnReceipt.run_instance_id);
          assert.equal(result.terminal_acceptance, "natural");
          assert.equal(result.code, 0);
          assert.equal(runCompleted, false, "Actual Run must complete exactly once");
          runCompleted = true;
        });
        pi.registerProvider(model.provider, { api: model.api, apiKey: "synthetic-fixture-only", baseUrl: model.baseUrl, models: [model],
          streamSimple: (_model, context) => {
            const result = (async () => {
              requests++;
              const last = context.messages.findLast(message => message.role === "toolResult");
              if (last) assert.equal(last.isError, false, JSON.stringify({ requests, errors, content: last.content }));
              const batches = context.messages.filter(isCompletionBatch);
              const selfPrompts = context.messages.filter(isSelfPrompt);
              let action;
              if (requests === 1) {
                assert.equal(batches.length + selfPrompts.length, 0);
                const declarations = context.messages.flatMap(message => message.role === "system" ? message.toolsAdded ?? [] : []);
                assert.ok(declarations.some(tool => tool.name === "actors_notify"), "Notify must be declared");
                assert.ok(declarations.some(tool => tool.name === "actors_spawn"), "Spawn must be declared");
                action = ["actors_notify", { prompt: PROMPT, delivery: "followUp", delay: DELAY_MS }];
              } else if (requests === 2) {
                assert.ok(last, "Notify tool result is required");
                assert.match(JSON.stringify(last.content), /delay_ms.*3000/);
                action = ["actors_spawn", { as: "run:completion-wake", template: "{node} {script}",
                  values: { node: process.execPath, script: runScript } }];
              } else if (requests === 3) {
                assert.ok(last, "Spawn tool result is required");
                assert.equal(batches.length + selfPrompts.length, 0, "Completion must not race into the active turn");
                assert.equal(runCompleted, false, "Run must still be waiting at turn end");
                action = "initial turn complete";
              } else if (requests === 4) {
                assert.equal(batches.length, 1, "Completion turn must receive the delivered Run batch once");
                assert.equal(selfPrompts.length, 0, "Pending followUp must not wake before the completion turn settles");
                assert.ok(runCompleted, "Completion turn must follow actual Run settlement");
                completionRequests.push(batches[0]);
                completionTurnRequestAt = performance.now();
                await delay(250);
                action = "completion turn complete";
              } else if (requests === 5) {
                assert.equal(batches.length, 1, "Completion batch must still appear exactly once");
                assert.equal(selfPrompts.length, 1, "Self-prompt must appear exactly once after the completion turn");
                assert.equal(textOf(selfPrompts[0]), `${LABEL}\n\n${PROMPT}`);
                selfPromptRequests++;
                selfPromptRequestAt = performance.now();
                action = "self-prompt turn complete";
              } else assert.fail(`Unexpected extra model step ${requests}`);
              const tool = Array.isArray(action);
              return { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
                content: tool ? [{ type: "toolCall", id: `step-${requests}`, name: action[0], arguments: action[1] }]
                  : [{ type: "text", text: action }],
                stopReason: tool ? "toolUse" : "stop",
                usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
            })().catch(error => { failure ??= error; throw error; });
            return { async *[Symbol.asyncIterator]() {
              const message = await result;
              yield { type: "done", reason: message.stopReason, message };
            }, result: () => result };
          } });
      }] } });
  assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
  const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, thinkingLevel: "off" });
  return { ...created, services, diagnostics: services.diagnostics };
};
const runtime = await createAgentSessionRuntime(factory, {
  cwd: agentDir, agentDir, sessionManager: SessionManager.create(agentDir, join(agentDir, "sessions")),
});
let unlisten = () => {};
try {
  const { session } = runtime;
  await session.bindExtensions({ onError: error => errors.push(error.error), mode: "tui", uiContext: {
    setStatus() {}, setWidget() {}, notify() {}, theme: { fg: (tone, text) => tone + ":" + text },
  } });
  unlisten = session.subscribe(event => {
    if (event.type !== "tool_execution_end" || event.toolName !== "actors_spawn") return;
    try {
      assert.equal(event.isError, false, "Spawn tool failed");
      const details = event.result?.details;
      assert.ok(details && typeof details === "object", "Spawn receipt details unavailable");
      spawnReceipt = details;
      const runner = runnerBirth();
      assert.ok(runner, "Spawn receipt has no captured runner birth");
      assert.equal(details.pid, runner.row.pid, "Spawn receipt must bind the captured runner PID");
      Object.assign(runner.row, { run: details.run, run_instance_id: details.run_instance_id, state_dir: details.state_dir });
      persistCapture();
    } catch (error) { spawnReceiptError = error; }
  });
  await session.prompt("Exercise a pending followUp across an actual Run completion turn.");
  if (failure) throw failure;
  if (providerError) throw providerError;
  if (spawnReceiptError) throw spawnReceiptError;
  if (errors.length) throw errors[0];
  assert.equal(runCompleted, true, "Actual Run completion must be proven naturally settled");
  assert.equal(requests, 4);
  assert.equal(starts, 2);
  assert.equal(settlements, 2);
  assert.equal(completionRequests.length, 1);
  const initialBranch = session.sessionManager.getBranch();
  assert.equal(initialBranch.filter(entry => entry.type === "custom_message" && entry.customType === "pi-actors-run-batch").length, 1);
  assert.equal(initialBranch.filter(entry => entry.type === "custom_message" && entry.customType === "pi-actors-notify").length, 0);

  const wakeDeadline = performance.now() + DELAY_MS + 2000;
  while (performance.now() < wakeDeadline && selfPromptRequestAt === undefined) {
    if (failure) throw failure;
    await delay(20);
  }
  if (failure) throw failure;
  if (selfPromptRequestAt === undefined) {
    const branch = session.sessionManager.getBranch();
    const batches = branch.filter(entry => entry.type === "custom_message" && entry.customType === "pi-actors-run-batch");
    const wakes = branch.filter(entry => entry.type === "custom_message" && entry.customType === "pi-actors-notify");
    assert.equal(batches.length, 1, "Fixture setup: actual Run completion batch was delivered once");
    assert.equal(starts, 2, "Fixture setup: completion turn started");
    assert.equal(settlements, 2, "Fixture setup: completion turn settled");
    assert.equal(wakes.length, 1,
      `lost wake: pending followUp self-prompt did not survive the actual Run completion turn (wakes=${wakes.length}, starts=${starts}, settlements=${settlements})`);
  }
  await waitFor(() => settlements >= 3, 5000, "self-prompt turn settlement");
  if (failure) throw failure;
  assert.equal(requests, 5);
  assert.equal(starts, 3);
  assert.equal(settlements, 3);
  assert.equal(selfPromptRequests, 1);
  assert.ok(Number.isFinite(completionTurnSettledAt), "Completion turn second settlement time was not recorded");
  const freshDelayMs = selfPromptRequestAt - completionTurnSettledAt;
  assert.ok(freshDelayMs >= DELAY_MS,
    `followUp must restart the full ${DELAY_MS}ms delay after the completion turn settles; observed ${Math.round(freshDelayMs)}ms from the completion settlement (${Math.round(completionTurnRequestAt - completionTurnSettledAt)}ms before it)`);

  await delay(DELAY_MS + 300);
  if (failure) throw failure;
  assert.equal(requests, 5, "No duplicate model step after the wake");
  assert.equal(starts, 3, "No duplicate turn after the wake");
  assert.equal(settlements, 3, "No duplicate settlement after the wake");
  assert.equal(selfPromptRequests, 1, "The followUp wake must be delivered exactly once");
  const branch = session.sessionManager.getBranch();
  const batches = branch.filter(entry => entry.type === "custom_message" && entry.customType === "pi-actors-run-batch");
  const wakes = branch.filter(entry => entry.type === "custom_message" && entry.customType === "pi-actors-notify");
  assert.equal(batches.length, 1);
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].content, `${LABEL}\n\n${PROMPT}`);
  assert.equal(wakes[0].display, true);
  assert.equal(typeof wakes[0].details?.wakeId, "string");
  assert.match(batches[0].content, /completion-wake/u);
  const handled = JSON.parse(readFileSync(join(spawnReceipt.state_dir, "terminal-handled.json"), "utf8"));
  assert.equal(handled.run_instance_id, spawnReceipt.run_instance_id);
  assert.deepEqual(errors, []);
  assert.ok(abortFlags.every(value => value === false), JSON.stringify(abortFlags));
  assert.equal(runnerBirth().row.settled, true);
  assert.equal(workloadBirth().row.settled, true);
  console.log(JSON.stringify({ schema: "self-prompt-completion-sdk-v1", layout, pi: VERSION,
    requests, starts, settlements, self_prompt_deliveries: 1, completion_batch_deliveries: 1,
    configured_delay_ms: DELAY_MS, observed_from_completion_settlement_ms: Math.round(freshDelayMs),
    runner: { pid: runnerBirth().row.pid, settled: true, close: runnerBirth().row.close },
    workload: { pid: workloadBirth().row.pid, settled: true },
    run: spawnReceipt.run, run_instance_id: spawnReceipt.run_instance_id }));
} catch (error) {
  providerError = error;
  throw error;
} finally {
  const cleanupErrors = [];
  try {
    if (gateReleased === false) { gateReleased = true; writeFileSync(gateFile, "release\n"); }
    if (!workloadBirth() && runnerBirth()) {
      try { captureWorkload(await waitForReady()); } catch { /* Runner failed before workload readiness. */ }
    }
    const cleanupBirths = [...births].sort((left, right) =>
      (left.row.role === "workload" ? 0 : 1) - (right.row.role === "workload" ? 0 : 1));
    for (const birth of cleanupBirths) {
      const { row } = birth;
      if (row.settled) continue;
      try {
        if (row.role === "runner") {
          await waitFor(() => birth.row.close !== undefined || birth.row.error !== undefined, 8000, "runner close during cleanup");
        }
        await settleCapturedRunner(row, persistCapture);
      } catch (error) { cleanupErrors.push(error); }
    }
  } catch (error) { cleanupErrors.push(error); }
  try { unlisten(); } catch (error) { cleanupErrors.push(error); }
  try { await runtime.dispose(); } catch (error) { cleanupErrors.push(error); }
  try { restoreSpawn(); } catch (error) { cleanupErrors.push(error); }
  try { persistCapture(); } catch (error) { cleanupErrors.push(error); }
  if (cleanupErrors.length) {
    throw new AggregateError([...(providerError ? [providerError] : []), ...cleanupErrors],
      `Captured fixture producer exit remains unproven; retaining state: ${agentDir}`);
  }
}
