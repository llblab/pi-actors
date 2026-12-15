// Cold process, empty agent, no external model. Observe what reaches the provider,
// not just what the extension registers. Never export prompt text or user paths.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSessionServices, createAgentSessionFromServices, createAgentSessionRuntime,
  SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";

const [pkg, agent, layout, mode] = process.argv.slice(2);
const packageDir = realpathSync(pkg), agentDir = realpathSync(agent);
assert.ok(["source", "packed"].includes(layout));
assert.ok(["default", "inspect-only", "no-skills"].includes(mode));
assert.deepEqual(readdirSync(agentDir), []);
process.env.PI_CODING_AGENT_DIR = agentDir;
const base = layout === "source" ? packageDir : join(packageDir, "dist");
const entry = join(base, layout === "source" ? "index.ts" : "pi-actors/index.js");
const skills = join(base, "skills");
const core = ["actors_control_apply", "actors_inspect", "actors_spawn", "actors_tool_register"];
const expected = mode === "inspect-only" ? ["actors_inspect"] :
  mode === "no-skills" ? core : [...core, "actors_notify", "subagent"].sort();
const model = {
  id: "surface", name: "Local fixture", api: "surface", provider: "surface", baseUrl: "https://unused.invalid",
  reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 128,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
const errors = [], observations = [];
const digest = value => createHash("sha256").update(value).digest("hex");
let calls = 0, failure;

function respond(context) {
  const request = calls++;
  if (request % 2 === 0) {
    const processMs = Math.round(process.uptime() * 1000);
    const system = context.messages.filter(message => message.role === "system");
    assert.equal(system.length, 1, "Pi projects the forced prompt and current tools into one head");
    const declarations = system[0].toolsAdded ?? [];
    const names = declarations.map(tool => tool.name);
    assert.equal(new Set(names).size, names.length, "no duplicate declarations");
    assert.deepEqual(names.filter(n => n.startsWith("actors_") || n === "subagent").sort(), expected);
    if (mode === "inspect-only") assert.deepEqual(names, expected);
    if (mode === "default") {
      for (const [name, intent] of [["subagent", "Launch an enrolled subagent"], ["actors_notify", "Coordinator only: request one visible self-prompt"]]) {
        const tool = declarations.find(item => item.name === name);
        assert.ok(tool.description.includes(intent), name);
        assert.ok(!system[0].content.includes(intent), name + " repeats its description in system text");
      }
    }
    assert.ok(!names.some(n => ["inspect", "message", "spawn", "register_tool"].includes(n)));
    // Pi renders cwd with forward slashes even on Windows.
    let prompt = system[0].content;
    for (const [path, token] of [[skills, "<skills>"], [agentDir, "<agent>"]]) {
      prompt = prompt.replaceAll(path, token).replaceAll(path.replaceAll("\\", "/"), token);
    }
    const tools = JSON.stringify(declarations);
    observations.push({ processMs, names, rawPromptBytes: Buffer.byteLength(system[0].content), promptBytes: Buffer.byteLength(prompt), toolsBytes: Buffer.byteLength(tools),
      promptHash: digest(prompt), toolsHash: digest(tools) });
    return [{ type: "toolCall", id: "inspect-" + request, name: "actors_inspect", arguments: {} }];
  }
  const last = context.messages.at(-1);
  assert.equal(last.role, "toolResult");
  assert.equal(last.toolName, "actors_inspect");
  assert.equal(last.isError, false);
  assert.match(JSON.stringify(last.content), /runs.*\[\]/);
  return [{ type: "text", text: "Inspection confirmed" }];
}

const factory = async ({ sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd: agentDir, agentDir, settingsManager,
    resourceLoaderOptions: { noExtensions: true, additionalExtensionPaths: [entry],
      noSkills: true, additionalSkillPaths: mode === "no-skills" ? [] : [skills],
      noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: [pi => pi.registerProvider(model.provider, {
        api: model.api, apiKey: "synthetic-fixture-only", baseUrl: model.baseUrl, models: [model],
        streamSimple: (_model, context) => {
          const result = Promise.resolve().then(() => {
            const content = respond(context);
            return { role: "assistant", api: model.api, provider: model.provider, model: model.id, content,
              stopReason: content[0].type === "toolCall" ? "toolUse" : "stop", timestamp: Date.now(),
              usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: model.cost } };
          }).catch(error => { failure ??= error; throw error; });
          return { async *[Symbol.asyncIterator]() { const message = await result; yield { type: "done", reason: message.stopReason, message }; }, result: () => result };
        },
      })] } });
  assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
  const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, thinkingLevel: "off",
    ...(mode === "inspect-only" ? { tools: ["actors_inspect"] } : {}) });
  return { ...created, services, diagnostics: services.diagnostics };
};
const runtime = await createAgentSessionRuntime(factory, { cwd: agentDir, agentDir,
  sessionManager: SessionManager.create(agentDir, join(agentDir, "sessions")) });
try {
  const { session } = runtime;
  await session.bindExtensions({ onError: error => errors.push(error.error) });
  for (const phase of ["first", "reload"]) {
    if (phase === "reload") {
      // Supply invalid user state only after the clean first request. Neither
      // protected names nor disguised core operations may add a new tool.
      const root = join(agentDir, "recipes");
      mkdirSync(root, { recursive: true });
      const invalid = {
        "actors_inspect.json": "{broken",
        "actors_shadow.json": JSON.stringify({ template: "actors/inspect" }),
        "actors_inactive.json": JSON.stringify({ template: "unavailable/query" }),
      };
      for (const [file, bytes] of Object.entries(invalid)) writeFileSync(join(root, file), bytes, { flag: "wx" });
      await session.reload();
      for (const [file, bytes] of Object.entries(invalid)) assert.equal(readFileSync(join(root, file), "utf8"), bytes);
    }
    await session.prompt("List this session's Runs.");
    if (failure) throw failure;
    assert.equal(session.getLastAssistantText(), "Inspection confirmed");
    assert.deepEqual(errors, []);
  }
  assert.equal(calls, 4);
  const surface = ({ processMs, ...contract }) => contract;
  assert.deepEqual(surface(observations[0]), surface(observations[1]), "reload must preserve the effective tool surface");
  console.log(JSON.stringify({ layout, mode, observations }));
} finally { await runtime.dispose(); }
