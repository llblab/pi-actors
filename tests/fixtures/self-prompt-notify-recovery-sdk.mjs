// Real Pi SDK same-session reload witness: unrecorded completion-send fault leaves a
// pending batch, a fresh lifetime inherits no Notify slot, and exact present evidence
// finalizes without duplicating completion delivery. No network, no live operator reload.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, VERSION,
} from "@earendil-works/pi-coding-agent";

const [packageDir, agentDir, layout = "source"] = process.argv.slice(2);
assert.ok(layout === "source" || layout === "packed");
const [major, minor] = VERSION.split(".").map(Number);
assert.ok(major > 1 || (major === 1 && minor >= 1), `R1.3 witness requires supported Pi >=1.1, found ${VERSION}`);
const lineageKeys = [
  "PI_ACTORS_DELIVERY_OWNER_ID", "PI_ACTORS_DELIVERY_PARENT_RUN",
  "PI_ACTORS_DELIVERY_PARENT_INSTANCE", "PI_ACTORS_DELIVERY_PARENT_STATE_DIR",
];
for (const key of lineageKeys) assert.equal(process.env[key], undefined, `${key} must be cleared for this fixture`);
mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;

const loadOwner = name => import(pathToFileURL(join(packageDir, layout === "source" ? `lib/${name}.ts` : `dist/lib/${name}.js`)).href);
const { directRunSessionPaths, getRunStateRoot } = await loadOwner("paths");
const delivery = await loadOwner("run-delivery");
const extensionRuntime = await loadOwner("extension-runtime");
const { planDirectRunSessionSeed } = await loadOwner("async-runs");
const ownership = await loadOwner("runs-ownership");
const { RUN_OUTCOME_PROTOCOL } = await loadOwner("runs-outcomes");
const skill = join(packageDir, layout === "source" ? "skills" : "dist/skills", "actors/SKILL.md");

const model = {
  id: "self-prompt-notify-recovery-fixture", name: "Self-prompt notify recovery fixture",
  api: "self-prompt-notify-recovery-fixture", provider: "self-prompt-notify-recovery-fixture",
  baseUrl: "https://unused.invalid", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 256,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
const manager = SessionManager.create(agentDir, join(agentDir, "sessions"));
const ownerId = manager.getSessionId();
const flatRoot = dirname(getRunStateRoot(agentDir));
const flat = directRunSessionPaths(flatRoot, ownerId);
assert.ok(flat, "Fixture could not resolve its flat session paths");
const seed = planDirectRunSessionSeed(flatRoot, ownerId);
assert.equal(seed.directory, flat.directory);
mkdirSync(flatRoot, { recursive: true });
mkdirSync(seed.directory);
for (const { path, text } of seed.files) writeFileSync(path, text, { flag: "wx" });

const run = "completion-wake", generation = "recovery-generation";
const runDir = join(flat.directory, run);
ownership.claimFreshDirectRunDirectory(runDir, run, () => undefined);
const terminalAt = "2026-12-15T00:01:00.000Z";
let runTerminalized = false, armedForSettlement = false, reloaded = false;
const terminalizeRun = () => {
  if (runTerminalized) return;
  runTerminalized = true;
  writeFileSync(join(runDir, "run.json"), JSON.stringify({
    createdAt: "2026-12-15T00:00:00.000Z", cwd: agentDir, delivery_owner_id: ownerId, ownerId,
    pid: 999_999_999, run, run_instance_id: generation, state_dir: runDir,
    outcome_protocol: RUN_OUTCOME_PROTOCOL,
  }));
  writeFileSync(join(runDir, "steps.json"), JSON.stringify({ status: "done", completed: 1, failures: [], updated_at: terminalAt }));
  writeFileSync(join(runDir, "result.json"), JSON.stringify({
    code: 0, completedAt: terminalAt, terminal_acceptance: "natural", run_instance_id: generation,
  }));
};

const originalFault = new Error("PRIVATE_UNRECORDED_COMPLETION_FAULT");
const errors = [], notifications = [], sends = [];
let lifetimeIndex = 0, requests = 0, providerError, failure, attemptedBatch, pendingBatchId;
let providerFailed = false;

const factory = (pi) => {
  const lifetime = lifetimeIndex++;
  let faulted = false;
  const actorPi = { ...pi,
    sendMessage: (message, options) => {
      sends.push({ lifetime, message, options });
      if (lifetime === 0 && message?.customType === "pi-actors-run-batch" && !faulted) {
        faulted = true;
        attemptedBatch = structuredClone(message);
        // Stale the observed journal leaf so the failure transition cannot commit.
        const value = JSON.parse(readFileSync(flat.deliveryPath, "utf8"));
        const tmp = `${flat.deliveryPath}.fixture.tmp`;
        writeFileSync(tmp, JSON.stringify(value));
        renameSync(tmp, flat.deliveryPath);
        throw originalFault;
      }
      return pi.sendMessage(message, options);
    },
    registerTool: definition => pi.registerTool(definition),
    on: (name, handler) => pi.on(name, handler),
  };
  const runtime = extensionRuntime.createActorExtensionRuntime(actorPi, flatRoot);
  runtime.registerCoreTools();
  pi.on("agent_settled", async () => { if (lifetime === 0 && armedForSettlement) terminalizeRun(); });
  pi.on("session_start", async (event, ctx) => runtime.onSessionStart(ctx, event));
  pi.on("turn_end", (event, ctx) => runtime.onTurnEnd(event, ctx));
  pi.on("input", (_event, ctx) => runtime.onInput(ctx));
  pi.on("agent_start", (_event, ctx) => runtime.onAgentStart(ctx));
  pi.on("message_start", ({ message }, ctx) => {
    if (message.role === "custom" && (message.customType === "pi-actors-notify" || message.customType === "pi-actors-self-prompt"))
      runtime.onSelfPromptStart(message.details, ctx);
  });
  pi.on("agent_settled", async (event, ctx) => runtime.onAgentSettled(ctx, "aborted" in event ? event.aborted : undefined));
  pi.on("context", async (event, ctx) => ({ messages: runtime.onContext(event.messages, ctx) }));
  pi.on("session_shutdown", async (event, ctx) => runtime.onSessionShutdown(event.reason, ctx));
  pi.on("before_agent_start", async (event, ctx) =>
    runtime.beforeAgentStart(event.systemPrompt, event.systemPromptOptions.skills ?? [], ctx));
  pi.registerProvider(model.provider, {
    api: model.api, apiKey: "synthetic-fixture-only", baseUrl: model.baseUrl, models: [model],
    streamSimple: (_model, context) => {
      const result = (async () => {
        requests++;
        const last = context.messages.findLast(message => message.role === "toolResult");
        if (last) assert.equal(last.isError, false, JSON.stringify({ requests, errors, content: last.content }));
        const completionBatches = context.messages.filter(message =>
          message.customType === "pi-actors-run-batch" ||
          (typeof message.content === "string" && message.content.includes("run: \"completion-wake\"")));
        let action;
        if (requests === 1) {
          assert.equal(last, undefined);
          action = ["actors_notify", { prompt: "recovery probe", delivery: "followUp", delay: 3000 }];
        } else if (requests === 2) {
          assert.ok(last, "Notify tool result is required");
          assert.match(JSON.stringify(last.content), /delay_ms.*3000/);
          armedForSettlement = true;
          action = "initial turn complete";
        } else if (requests === 3) {
          assert.equal(reloaded, true, "Third request must be in the fresh reload lifetime");
          const text = message => typeof message.content === "string" ? message.content
            : (message.content ?? []).map(part => typeof part?.text === "string" ? part.text : "").join("");
          const present = context.messages.filter(message => message.role === "user" && text(message).includes('run: "completion-wake"'));
          assert.equal(present.length, 1, `Exact present completion evidence must be visible once (got ${present.length})`);
          action = "recovered after reload";
        } else assert.fail(`Unexpected extra model step ${requests}`);
        const tool = Array.isArray(action);
        return { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          content: tool ? [{ type: "toolCall", id: `step-${requests}`, name: action[0], arguments: action[1] }]
            : [{ type: "text", text: action }],
          stopReason: tool ? "toolUse" : "stop",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      })().catch(error => { if (!providerFailed) { providerError = error; providerFailed = true; } throw error; });
      return { async *[Symbol.asyncIterator]() {
        const message = await result;
        yield { type: "done", reason: message.stopReason, message };
      }, result: () => result };
    },
  });
  pi.on("resources_discover", async () => (existsSync(skill) ? { skillPaths: [skill] } : undefined));
};
const loader = new DefaultResourceLoader({
  cwd: agentDir, agentDir, settingsManager: settings,
  noExtensions: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  additionalSkillPaths: [skill],
  extensionFactories: [factory],
});
await loader.reload();
assert.deepEqual(loader.getExtensions().errors, []);
const { session } = await createAgentSession({
  cwd: agentDir, agentDir, resourceLoader: loader, settingsManager: settings,
  sessionManager: manager, model, thinkingLevel: "off",
});
const ui = {
  setStatus() {}, setWidget() {},
  notify(message, level) { notifications.push({ lifetime: lifetimeIndex - 1, message, level }); },
  theme: { fg: (tone, text) => tone + ":" + text },
};
try {
  await session.bindExtensions({
    onError: error => errors.push(error?.error?.message ?? error?.error ?? error?.message ?? String(error)),
    mode: "tui", uiContext: ui,
  });
  await session.prompt("Exercise pending Notify and an actual terminal Run during settlement.");
  if (providerError) throw providerError;
  assert.equal(requests, 2, "First lifetime must end after the initial turn");
  assert.equal(runTerminalized, true, "Fixture Run terminal evidence must exist");
  assert.equal(sends.filter(item => item.message?.customType === "pi-actors-run-batch").length, 1,
    "Unrecorded send fault must be attempted exactly once in the first lifetime");
  assert.equal(sends.some(item => item.message?.customType === "pi-actors-notify"), false,
    "Pending Notify must not wake during the faulted settlement");
  assert.ok(errors.includes(originalFault.message),
    `The exact unrecorded completion-send fault must surface in the first lifetime: ${JSON.stringify(errors)}`);
  const firstJournal = delivery.observeDirectRunDeliveryJournal(flatRoot, ownerId).journal;
  const pending = firstJournal.completion_batch;
  assert.ok(pending, "Unrecorded fault must leave the completion batch pending");
  pendingBatchId = pending.batch_id;
  assert.equal(pending.phase, "pending");
  assert.equal(pending.attempts ?? 0, 0, "The fault must remain unrecorded in the journal");
  assert.equal(firstJournal.receipts.some(row => row.delivery_id === pendingBatchId), false);
  assert.equal(existsSync(join(runDir, "terminal-handled.json")), false);
  assert.ok(attemptedBatch, "Attempted batch message must be captured for exact present evidence");
  assert.equal(manager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === "pi-actors-run-batch").length, 0);

  // The host may have committed the exact message even though the send call threw.
  manager.appendCustomMessageEntry(attemptedBatch.customType, attemptedBatch.content, attemptedBatch.display, attemptedBatch.details);
  assert.equal(manager.getBranch().filter(entry => entry.type === "custom_message" && entry.customType === attemptedBatch.customType).length, 1);

  const lifetimesBeforeReload = lifetimeIndex, sendsBeforeReload = sends.length, notificationsBeforeReload = notifications.length;
  reloaded = true;
  await session.reload();
  if (providerError) throw providerError;
  assert.ok(lifetimeIndex > lifetimesBeforeReload, "Reload must construct a fresh extension runtime lifetime");
  await session.prompt("Recover the pending completion from exact present session evidence.");
  if (providerError) throw providerError;
  assert.equal(requests, 3, "Recovery must not trigger a duplicate completion turn");
  await delay(3400);
  if (providerError) throw providerError;
  assert.equal(requests, 3, "No delayed duplicate model step after reload");
  assert.equal(sends.length, sendsBeforeReload,
    "Fresh lifetime must not resend the completion or inherit the Notify slot");
  assert.equal(sends.filter(item => item.message?.customType === "pi-actors-run-batch").length, 1,
    "Completion delivery must not be duplicated after reload");
  assert.equal(notifications.slice(notificationsBeforeReload)
    .some(item => item.lifetime >= lifetimesBeforeReload && /self-prompt|stage: "send"/i.test(String(item.message))), false);
  const finalJournal = delivery.observeDirectRunDeliveryJournal(flatRoot, ownerId).journal;
  assert.equal(finalJournal.completion_batch, undefined, "Exact present evidence finalizes the pending batch");
  assert.ok(finalJournal.receipts.some(row => row.delivery_id === pendingBatchId));
  assert.equal(JSON.parse(readFileSync(join(runDir, "terminal-handled.json"), "utf8")).run_instance_id, generation);
  const branch = manager.getBranch();
  assert.equal(branch.filter(entry => entry.type === "custom_message" && entry.customType === attemptedBatch.customType).length, 1,
    "Session branch must contain exactly one completion batch entry");
  assert.equal(branch.filter(entry => entry.type === "custom_message" &&
    (entry.customType === "pi-actors-notify" || entry.customType === "pi-actors-self-prompt")).length, 0,
    "Fresh lifetime must inherit no pending Notify wake");
  const newErrors = errors.filter(error => error !== originalFault.message);
  assert.deepEqual(newErrors, [], `Reload lifetime reported extension errors: ${JSON.stringify(newErrors)}`);
  assert.deepEqual(providerError, undefined);
  console.log(JSON.stringify({
    schema: "self-prompt-notify-recovery-sdk-v1", layout, pi: VERSION,
    requests, lifetimes: lifetimeIndex, completion_send_attempts: 1,
    pending_batch_before_reload: { phase: "pending", attempts: 0 },
    inherited_notify: false, duplicate_completion: false, exact_present_finalized: true,
    run, run_instance_id: generation,
  }));
} catch (error) {
  if (failure === undefined) failure = error;
  throw error;
} finally {
  try { await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }); }
  catch (error) { if (failure === undefined) failure = error; }
  try { session.dispose(); } catch (error) { if (failure === undefined) failure = error; }
}
