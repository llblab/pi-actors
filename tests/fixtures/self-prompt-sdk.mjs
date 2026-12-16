// Real coordinator lifecycle, scripted provider, no network or Actor workloads.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  createAgentSessionServices, createAgentSessionFromServices, createAgentSessionRuntime,
  SessionManager, SettingsManager, VERSION,
} from "@earendil-works/pi-coding-agent";

const [packageDir, agentDir, layout] = process.argv.slice(2);
assert.ok(layout === "source" || layout === "packed");
process.env.PI_CODING_AGENT_DIR = agentDir;
const entrypoint = join(packageDir, layout === "source" ? "index.ts" : "dist/pi-actors/index.js");
const skill = join(packageDir, layout === "source" ? "skills" : "dist/skills", "actors/SKILL.md");
const model = { id: "self-prompt-fixture", name: "Self-prompt fixture", api: "self-prompt-fixture", provider: "self-prompt-fixture",
  baseUrl: "https://unused.invalid", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 256,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const supported = !/^1\.0\./.test(VERSION);
const settings = SettingsManager.inMemory({ compaction: { enabled: true, keepRecentTokens: 30, reserveTokens: 10000 },
  retry: { enabled: true, maxRetries: 1, baseDelayMs: 20 } });
const events = [], abortFlags = [];
let cancelAtBoundary, aborting;
const name = "fixture_resume";
let starts = 0, settlements = 0, failure, step = 0, sendOperatorInput;
const errors = [], observations = [], statuses = [];
const actions = [
  ["actors_notify", { prompt: "/literal\n  π 🌍  ", delivery: "steer" }],
  ["actors_tool_register", { name, from: "actors/notify" }],
  [name, { prompt: "stale" }],
  ["actors_notify", { prompt: "  fresh\n**β**  ", delay: 3100 }],
  "first answer",
  ...(supported ? ["resumed answer"] : []),
  [name, { prompt: "cancelled" }],
  "second answer",
  "operator wins",
  [name, { prompt: "must not survive reload" }],
  "reload pending",
  [name, { prompt: "retry stale" }], "retry", "recovered",
  [name, { prompt: "compacted" }], "threshold", ...(supported ? ["after compaction"] : []),
  [name, { prompt: "late abort" }], "last answer",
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
        pi.on("agent_before_settle", () => {
          if (cancelAtBoundary) { cancelAtBoundary = false; aborting = runtime.session.abort(); }
        });
        pi.on("session_before_compact", event => {
          events.push("beforeCompact:" + event.reason);
          const { firstKeptEntryId, tokensBefore } = event.preparation;
          return { compaction: { summary: "summarized", firstKeptEntryId, tokensBefore } };
        });
        pi.on("session_compact", () => { events.push("compacted"); });
        pi.on("agent_settled", event => { abortFlags.push(event.aborted); waiters.get(++settlements)?.(); });
        pi.on("context", event => {
          observations.push(event.messages.filter(message => message.customType === "pi-actors-notify")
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
              if (actions[step - 2]?.[2] === "invalid") {
                assert.equal(last?.isError, true);
                assert.match(JSON.stringify(last.content), /nonblank prompt/);
              } else if (last) assert.equal(last.isError, false, JSON.stringify({ step, errors, content: last.content }));
              if (step === 2) assert.ok(context.messages.some(m => m.role === "user" && (typeof m.content === "string" ? m.content : m.content?.length === 1 && m.content[0].text) === "/literal\n  π 🌍  "), "missing exact wake");
              if (step === 3) assert.match(JSON.stringify(last.content), /callable_now.*true/);
              if (step === 5) assert.match(JSON.stringify(last.content), /delay_ms.*3100/);
              if (action === "resumed answer") assert.ok(context.messages.some(m => m.role === "user" && (typeof m.content === "string" ? m.content : m.content?.length === 1 && m.content[0].text) === "  fresh\n**β**  "), "missing exact wake");
              if (action === "after compaction") assert.ok(context.messages.some(m => m.role === "user" && (typeof m.content === "string" ? m.content : m.content?.length === 1 && m.content[0].text) === "compacted"), "missing exact wake");
              const tool = Array.isArray(action), input = action === "threshold" ? 198000 : 0;
              return { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
                content: tool ? [{ type: "toolCall", id: `step-${step}`, name: action[0], arguments: action[1] }] : [{ type: "text", text: action }],
                stopReason: action === "retry" ? "error" : tool ? "toolUse" : "stop",
                ...(action === "retry" ? { errorMessage: "503 Service Unavailable" } : {}),
                usage: { input, output: 0, cacheRead: 0, cacheWrite: 0,
                  totalTokens: input, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
            })().catch(error => { failure ??= error; throw error; });
            return { async *[Symbol.asyncIterator]() { const message = await result; yield message.stopReason === "error" ? { type: "error", reason: "error", error: message } : { type: "done", reason: message.stopReason, message }; }, result: () => result };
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
  if (supported) {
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
    assert.deepEqual(observations[5].map(message => [message.role, message.display, message.content]),
    [["custom", true, "/literal\n  π 🌍  "], ["custom", true, "  fresh\n**β**  "]]);
  } else {
    await delay(3300);
    assert.deepEqual([starts, settlements, step], [1, 1, 5]);
    assert.ok(!statuses.some(s => s?.startsWith("dim:!")));
  }
  assert.equal(abortFlags[0], supported ? false : undefined);
  const resumed = Number(supported);
  await session.prompt("Request a cancellable follow-up.");
  if (supported) assert.ok(statuses.includes("warning:∞1/2"));
  const interrupted = afterSettlement(3 + resumed);
  sendOperatorInput("Stop: do not continue");
  await interrupted;
  await delay(3200);
  if (failure) throw failure;
  assert.deepEqual([starts, settlements, step], [3 + resumed, 3 + resumed, 8 + resumed]);
  assert.equal(session.getLastAssistantText(), "operator wins");
  assert.equal(statuses.at(-1), undefined);
  assert.ok(!statuses.includes("dim:∞1/2"));
  assert.equal(observations.at(-1).length, 1 + resumed);
  assert.deepEqual(inventory(), initial);
  await session.prompt("Request a message before reload.");
  await session.reload();
  await delay(3200);
  if (failure) throw failure;
  assert.deepEqual([starts, settlements, step], [4 + resumed, 4 + resumed, 10 + resumed]);
  assert.equal(statuses.at(-1), undefined);
  assert.deepEqual(errors, []);
  session.subscribe(event => { if (event.type.startsWith("auto_retry")) events.push(event.type); });
  await session.prompt("Arm and retry");
  await delay(3200);
  if (failure) throw failure;
  assert.equal(step, 13 + resumed);
  assert.equal(session.getLastAssistantText(), "recovered");
  assert.deepEqual(events, ["auto_retry_start", "auto_retry_end"]);
  const before = settlements;
  await session.prompt("Arm and compact");
  if (supported) await afterSettlement(before + 2);
  else await delay(3200);
  if (failure) throw failure;
  assert.deepEqual(events.slice(2), ["beforeCompact:threshold", "compacted"]);
  assert.equal(step, 15 + 2 * resumed);
  cancelAtBoundary = true;
  await session.prompt("Cancel during settlement");
  assert.ok(aborting);
  await aborting;
  await delay(3200);
  if (failure) throw failure;
  assert.equal(abortFlags.at(-1), supported ? true : undefined);
  assert.equal(step, actions.length);
  assert.equal(statuses.at(-1), undefined);
  assert.deepEqual(errors, []);
  const prior = observations.at(-1);
  actions.push(["actors_notify", { prompt: null, delivery: "steer" }, "invalid"],
    [name, { prompt: false, delivery: "steer" }, "invalid"], "guard checked");
  await session.prompt("Reject non-string prompts before coercion");
  if (failure) throw failure;
  assert.equal(step, actions.length);
  assert.deepEqual(observations.at(-1), prior);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ layout, supported, starts, settlements, step }));
} finally { await runtime.dispose(); }
