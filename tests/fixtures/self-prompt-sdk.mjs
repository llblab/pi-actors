// Real coordinator lifecycle, scripted provider, no network or Actor workloads.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSessionServices, createAgentSessionFromServices, createAgentSessionRuntime,
  SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";

const [packageDir, agentDir, layout] = process.argv.slice(2);
assert.ok(layout === "source" || layout === "packed");
process.env.PI_CODING_AGENT_DIR = agentDir;
const entrypoint = join(packageDir, layout === "source" ? "index.ts" : "dist/pi-actors/index.js");
const skill = join(packageDir, layout === "source" ? "skills" : "dist/skills", "actors/SKILL.md");
const model = { id: "self-prompt-fixture", name: "Self-prompt fixture", api: "self-prompt-fixture", provider: "self-prompt-fixture",
  baseUrl: "https://unused.invalid", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 256,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
const name = "fixture_resume";
let starts = 0, settlements = 0, failure, step = 0, sendOperatorInput;
const errors = [], observations = [], statuses = [];
const actions = [
  ["actors_notify", { prompt: "/literal", delivery: "steer" }],
  ["actors_tool_register", { name, from: "actors/notify" }],
  [name, { prompt: "stale" }],
  ["actors_notify", { prompt: "fresh", delay: 3100 }],
  "first answer",
  "resumed answer",
  [name, { prompt: "cancelled" }],
  "second answer",
  "operator wins",
  [name, { prompt: "must not survive reload" }],
  "reload pending",
];
const waiters = new Map();
function afterSettlement(count) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(failure ?? new Error(`Missing settlement ${count}: ${JSON.stringify(errors)}`)), 12000);
    waiters.set(count, () => { clearTimeout(timeout); setImmediate(resolve); });
  });
}
const factory = async ({ sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd: agentDir, agentDir, settingsManager: settings,
    resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [entrypoint], additionalSkillPaths: [skill],
      noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [pi => {
        sendOperatorInput = text => pi.sendUserMessage(text, { deliverAs: "followUp" });
        pi.on("agent_start", () => { starts++; });
        pi.on("agent_settled", () => { waiters.get(++settlements)?.(); });
        pi.on("context", event => {
          observations.push(event.messages.filter(message => message.customType === "pi-actors-self-prompt")
            .map(message => ({ role: message.role, display: message.display, content: message.content })));
        });
        pi.registerProvider(model.provider, { api: model.api, apiKey: "synthetic-fixture-only", baseUrl: model.baseUrl, models: [model],
          streamSimple: (_model, context) => {
            const result = (async () => {
              if (step === 0) {
                const declarations = context.messages.flatMap(m => m.role === "system" ? m.toolsAdded ?? [] : []);
                const defaults = declarations.filter(tool => tool.name === "actors_notify");
                assert.equal(defaults.length, 1, "the first request already advertises Notify without registration");
                assert.match(defaults[0].description, /self-prompt/);
                assert.deepEqual(JSON.parse(readFileSync(join(agentDir, "recipes", "actors_notify.json"), "utf8")),
                  { template: "actors/notify" });
              }
              const action = actions[step++];
              assert.ok(action, "unexpected extra model step");
              const last = context.messages.findLast(message => message.role === "toolResult");
              if (last) assert.equal(last.isError, false, JSON.stringify({ step, errors, content: last.content }));
              if (step === 2) assert.match(JSON.stringify(context.messages), /Agent self-prompt.*literal/);
              if (step === 3) assert.match(JSON.stringify(last.content), /callable_now.*true/);
              if (step === 5) assert.match(JSON.stringify(last.content), /delay_ms.*3100/);
              if (step === 6) assert.match(JSON.stringify(context.messages), /Agent self-prompt.*fresh/);
              const tool = Array.isArray(action);
              return { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
                content: tool ? [{ type: "toolCall", id: `step-${step}`, name: action[0], arguments: action[1] }] : [{ type: "text", text: action }],
                stopReason: tool ? "toolUse" : "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
                  totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
            })().catch(error => { failure ??= error; throw error; });
            return { async *[Symbol.asyncIterator]() { const message = await result; yield { type: "done", reason: message.stopReason, message }; }, result: () => result };
          } });
      }] } });
  assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
  const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, thinkingLevel: "off" });
  return { ...created, services, diagnostics: services.diagnostics };
};
const runtime = await createAgentSessionRuntime(factory, { cwd: agentDir, agentDir, sessionManager: SessionManager.create(agentDir, join(agentDir, "sessions")) });
try {
  const { session } = runtime;
  await session.bindExtensions({ onError: error => errors.push(error.error), mode: "tui", uiContext: {
    setStatus(key, value) { if (key === "zz-pi-actors-runs") statuses.push(value); },
    theme: { fg: (tone, text) => tone + ":" + text }, setWidget() {}, notify() {},
  } });
  assert.ok(!session.getActiveToolNames().includes(name));
  const inventory = () => readdirSync(join(agentDir, "tmp", "pi-actors"), { recursive: true }).sort();
  const initial = inventory();
  await session.prompt("Use default Notify, then register an alias and replace its deferred message.");
  if (failure) throw failure;
  assert.deepEqual([starts, settlements, step], [1, 1, 5]);
  await afterSettlement(2);
  if (failure) throw failure;
  assert.deepEqual([starts, settlements, step], [2, 2, 6]);
  assert.equal(session.getLastAssistantText(), "resumed answer");
  assert.ok(statuses.includes("warning:∞1/1"), JSON.stringify(statuses));
  assert.ok(statuses.some(s => s?.startsWith("dim:!")), JSON.stringify(statuses));
  assert.ok(statuses.includes("dim:∞1/1"), JSON.stringify(statuses));
  assert.equal(statuses.at(-1), undefined);
  assert.equal(observations[1].length, 1);
  assert.equal(observations[2].length, 1);
  assert.equal(observations[4].length, 1);
  assert.deepEqual(observations[5].map(message => [message.role, message.display, message.content.split("\n").at(-1)]),
    [["custom", true, "/literal"], ["custom", true, "fresh"]]);
  await session.prompt("Request a cancellable follow-up.");
  assert.ok(statuses.includes("warning:∞1/2"));
  const interrupted = afterSettlement(4);
  sendOperatorInput("Stop: do not continue");
  await interrupted;
  await delay(3200);
  if (failure) throw failure;
  assert.deepEqual([starts, settlements, step], [4, 4, 9]);
  assert.equal(session.getLastAssistantText(), "operator wins");
  assert.equal(statuses.at(-1), undefined);
  assert.ok(!statuses.includes("dim:∞1/2"));
  assert.equal(observations.at(-1).length, 2);
  assert.deepEqual(inventory(), initial);
  await session.prompt("Request a message before reload.");
  await session.reload();
  await delay(3200);
  if (failure) throw failure;
  assert.deepEqual([starts, settlements, step], [5, 5, 11]);
  assert.equal(statuses.at(-1), undefined);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ layout, starts, settlements, step }));
} finally { await runtime.dispose(); }
