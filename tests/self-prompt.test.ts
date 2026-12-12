import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createSelfPromptDelivery } from "../lib/self-prompt.ts";
import { getAgentDir, getExtensionTmpDir } from "../lib/paths.ts";
import { createActiveSkillRecipeContext } from "../lib/recipes-references.ts";
import { createRecipeResolutionContext } from "../lib/recipes-context.ts";
import { admitUserRecipe, summarizeRegisteredToolArgs } from "../lib/recipes-discovery.ts";
import { createRuntimeToolDefinition } from "../lib/tools-local.ts";

const boundary = { entries: [{ type: "custom", customType: "prior" }], outcome: "completed", context: { pendingMessages: [] } };
const next = { delivery: "followUp", prompt: "Check the remaining examples" } as const;

test("self-prompt: waits for settlement, restarts the full idle delay and consumes the slot once", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const messages: string[] = [];
  const slot = createSelfPromptDelivery(message => messages.push(message.content), () => false);
  const ctx = { isIdle: () => true, hasPendingMessages: () => false } as never;
  assert.deepEqual(slot.accept(next, () => true), { accepted: true, delivery: "followUp", delay_ms: 3000, replaced: false, requires: "Pi >=1.1.0: agent_settled.aborted=false" });
  t.mock.timers.tick(5000);
  assert.equal(messages.length, 0);
  assert.equal(slot.accept({ ...next, prompt: "replacement" }, () => true).replaced, true);
  for (const delay of [0, 2999, 3000.5, NaN, Infinity, 3600001]) assert.throws(() => slot.accept({ ...next, delay }, () => true));
  assert.throws(() => slot.accept({ ...next, prompt: " " }, () => true));
  slot.onSettled(ctx, false);
  t.mock.timers.tick(2999);
  slot.onBusy();
  t.mock.timers.tick(5000);
  slot.onSettled(ctx, false);
  t.mock.timers.tick(2999);
  assert.equal(messages.length, 0);
  t.mock.timers.tick(1);
  slot.onSettled(ctx, false);
  t.mock.timers.tick(5000);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /not user input.*\nreplacement$/);
});

test("self-prompt: stale scope, abort, higher priority delivery, input or cancellation suppress the wake", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of ["stale", "abort", "completion", "input", "cancel", "settled-busy"]) {
    let changed = false;
    const ctx = { isIdle: () => true, hasPendingMessages: () => changed && action === "input" } as never;
    const slot = createSelfPromptDelivery(() => assert.fail(action), () => action === "completion");
    slot.accept(next, () => !changed || action !== "stale");
    if (action === "abort") slot.observeTurn({ ...boundary, outcome: "aborted" } as never, ctx);
    slot.onSettled(ctx, action === "settled-busy");
    changed = true;
    if (action === "cancel") slot.cancel();
    t.mock.timers.tick(3000);
    assert.equal(slot.accept(next, () => true).replaced, false, action);
  }
});

test("Only a matching follow-up start commits the streak and session total", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const displays: unknown[] = [], sent: unknown[] = [];
  const slot = createSelfPromptDelivery(m => sent.push(m.details), () => false, s => displays.push(s));
  const ctx = { isIdle: () => true, hasPendingMessages: () => false } as never;
  const check = (phase: string, streak: number, total: number) =>
    assert.deepEqual(displays.at(-1), { phase, streak, total });
  const accept = () => slot.accept(next, () => true);
  const wake = () => {
    slot.onSettled(ctx, false);
    t.mock.timers.tick(3000);
    slot.onBusy();
  };
  accept();
  accept();
  check("waiting", 1, 1);
  wake();
  check("waiting", 1, 1);
  slot.onSelfPromptStart({ wakeId: "unrelated" });
  check("waiting", 1, 1);
  slot.onSelfPromptStart(sent[0]);
  slot.onSelfPromptStart(sent[0]);
  slot.observeTurn({ ...boundary, outcome: "error" } as never, ctx);
  slot.onBusy(); // retry is not a new continuation
  check("running", 1, 1);
  accept();
  check("waiting", 2, 2);
  wake();
  slot.onSelfPromptStart(sent[0]);
  check("waiting", 2, 2);
  slot.onSelfPromptStart(sent[1]);
  check("running", 2, 2);
  slot.onSettled(ctx, false);
  assert.equal(displays.at(-1), undefined);
  accept();
  check("waiting", 1, 3);
  slot.cancel();
  accept();
  wake();
  slot.cancel();
  slot.onSelfPromptStart(sent[2]);
  assert.equal(displays.at(-1), undefined);
  accept();
  check("waiting", 1, 3);
  slot.reset();
  accept();
  check("waiting", 1, 1);
});

test("self-prompt: an uncertain send is not retried", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0, warnings = 0;
  const ctx = { isIdle: () => true, hasPendingMessages: () => false, ui: { notify: () => warnings++ } } as never;
  const slot = createSelfPromptDelivery(() => { attempts++; throw Error("uncertain"); }, () => false,
    () => { throw Error("status unavailable"); });
  slot.accept(next, () => true);
  for (let i = 0; i < 2; i++) { slot.onSettled(ctx, false); t.mock.timers.tick(3000); }
  assert.deepEqual([attempts, warnings], [1, 1]);
});

test("self-prompt: native delegation rejects Run flags, imports, graph nesting and unknown defaults", () => {
  const active = createActiveSkillRecipeContext([{ name: "actors", baseDir: resolve("skills/actors") }]);
  const ctx = createRecipeResolutionContext("notification", process.cwd(), active);
  for (const raw of [
    { template: { native: "notify", notify: true } }, { template: { native: "{operation}" } },
    { template: { native: "not-an-operation" } }, { template: { native: "notify", template: "echo ignored" } },
    { template: { native: "notify" }, retry: 2 }, { template: { native: "notify" }, imports: {} },
    { template: [{ native: "notify", template: "echo no" }] },
    { template: "echo outer", recover: { native: "notify", template: "echo no" } },
    { description: "Not trusted", template: { native: "inspect" } },
    { template: "actors/inspect" }, { template: ["actors/inspect", "echo no"] },
    { imports: { nested: "actors/inspect" }, template: { name: "nested" } },
    { template: "actors/notify", async: true }, { template: "actors/notify", defaults: { other: true } },
    { template: "actors/notify", defaults: { delivery: "later" } }, { template: { notify: true, repeat: 2 } },
    { template: ["actors/notify", "echo test"] }, { imports: { nested: "actors/notify" }, template: { name: "nested" } },
  ]) assert.equal(admitUserRecipe(resolve("example.json"), ctx, raw).validated, false, JSON.stringify(raw));
});

test("notify binds only the selected millisecond input and leaves prompts opaque", async () => {
  const active = createActiveSkillRecipeContext([{ name: "actors", baseDir: resolve("skills/actors") }]);
  const ctx = createRecipeResolutionContext("notification", process.cwd(), active);
  const admit = (raw: Record<string, unknown>) => admitUserRecipe(resolve("example.json"), ctx, raw, false);
  const template = { native: "notify" };
  const legacy = admit({ template: { notify: true } });
  assert.equal(legacy.validated, true);
  assert.deepEqual(admit({ template }).effectiveRecipe, legacy.effectiveRecipe);
  assert.equal(admit({ template }).validated, true);
  for (const raw of [
    { template, delay: "{wait_ms}", args: ["other:number"] },
    { template, delay: "{prompt}" }, { template, delay: "{delivery}" },
    { template, delay: "{after_seconds}" }, { template, delay: "{wait_ms}", args: ["wait_ms:bool"] },
    { template, delay: "{wait_ms}", args: ["wait_ms:number=60"] },
    { template, delay: 60000, defaults: { delay: 3000 } },
    ...[null, true, 0, 2999, 3600001, NaN, Infinity, "60000", "{wait_ms}000"].map(delay => ({ template, delay })),
  ]) assert.equal(admit(raw).validated, false, JSON.stringify(raw));
  for (const defaults of [{ after_seconds: 60 }, { delay: 60000, after_seconds: 60 }]) {
    assert.match(admit({ template: "actors/notify", defaults }).diagnostics.join(" "), /after_seconds.*milliseconds/);
  }
  const slot = createSelfPromptDelivery(() => assert.fail(), () => false);
  const make = (raw: Record<string, unknown>) => {
    const result = admit(raw);
    assert.ok(result.tool, result.diagnostics.join(" "));
    const tool = createRuntimeToolDefinition(result.tool, () => assert.fail("not a command"));
    const call = async (input = {}) => (await tool.execute("test", { prompt: "{wait_ms}", ...input }, undefined,
      undefined, { requestSelfPrompt: (request: typeof next) => {
        assert.equal(request.prompt, "{wait_ms}");
        return slot.accept(request, () => true);
      } })).details;
    return { call, properties: tool.parameters.properties, summary: summarizeRegisteredToolArgs(result.tool) };
  };
  const literal = make({ template, delay: 60000 });
  assert.deepEqual(literal.summary, { required: ["prompt"], optional: ["delivery"] });
  assert.deepEqual(Object.keys(literal.properties), ["prompt", "delivery"]);
  assert.equal((await literal.call()).delay_ms, 60000);
  await assert.rejects(literal.call({ delay: 3000 }), /Unexpected notify/);
  const bound = make({ template, delay: "{wait_ms}", args: ["wait_ms:number=60000"] });
  assert.deepEqual(bound.summary.optional, ["delivery", "wait_ms"]);
  assert.match(bound.properties.wait_ms.description, /milliseconds.*60000/);
  assert.equal((await bound.call()).delay_ms, 60000);
  const required = make({ template, delay: "{wait_ms}" });
  await assert.rejects(required.call(), /Missing delay/);
  assert.equal((await required.call({ delivery: "steer" })).delay_ms, undefined);
  const alias = make({ template: "actors/notify", defaults: { delay: 60000 } });
  assert.equal((await alias.call()).delay_ms, 60000);
  for (const delay of [3000, 3600000]) assert.equal((await alias.call({ delay })).delay_ms, delay);
  for (const delay of [0, 60, 2999, 3600001, NaN, Infinity, null, "60000"]) await assert.rejects(alias.call({ delay }), /delay/);
  await assert.rejects(alias.call({ delivery: "steer", delay: 3000 }), /steer/);
  await assert.rejects(alias.call({ after_seconds: 60, delay: 60000 }), /after_seconds.*milliseconds/);
  assert.equal((await alias.call({ delivery: "steer" })).replaced, true);
});

for (const variant of ["source", "compiled"]) {
  test(`self-prompt: ${variant} extension registers a renamed tool and delivers without a Run`, async t => {
    const root = getAgentDir();
    assert.match(root, /pi-actors-test-agent-/);
    const dir = variant === "source" ? "." : "dist";
    const { default: extension } = await import(variant === "source" ? "../index.ts" : "../dist/pi-actors/index.js");
    const handlers = new Map<string, Function>(), tools = new Map<string, any>();
    const sent: any[] = [];
    let active: string[] = [], idle = false;
    extension({
      on: (name: string, handler: Function) => handlers.set(name, handler),
      registerTool: (tool: any) => tools.set(tool.name, tool), registerCommand() {}, registerMessageRenderer() {},
      getThinkingLevel: () => "off", getAllTools: () => [...tools.values()], getActiveTools: () => active,
      setActiveTools: (names: string[]) => { active = names; },
      sendMessage: (message: unknown, options: unknown) => sent.push({ message, options }),
    } as never);
    const statuses: Array<string | undefined> = [];
    const ctx = { cwd: root, sessionManager: { getSessionId: () => `notify-${variant}` },
      hasUI: true, mode: "tui",
      ui: { theme: { fg: (tone: string, text: string) => tone + ":" + text },
        setStatus(key: string, text?: string) { if (key === "zz-pi-actors-runs") statuses.push(text); },
        setWidget() {}, notify() {} }, hasPendingMessages: () => false, isIdle: () => idle };
    const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);
    await fire("session_start", { reason: "startup" });
    try {
      fire("before_agent_start", { systemPrompt: "fixture", systemPromptOptions: { skills: [
        { name: "actors", filePath: resolve(dir, "skills/actors/SKILL.md") },
      ] } });
      const name = `fixture_${variant}`;
      const call = (tool: string, values: object) => tools.get(tool).execute("test", values, undefined, undefined, ctx);
      assert.ok(active.includes("actors_notify"));
      assert.match(tools.get("actors_notify").promptSnippet, /self-prompt/);
      assert.equal(tools.has(name), false);
      const registration = await call("actors_tool_register", { name, from: "actors/notify" });
      assert.equal(registration.details.callable_now, true);
      assert.deepEqual(registration.details.required_args, ["prompt"]);
      assert.deepEqual(tools.get(name).parameters.required, ["prompt"]);
      assert.match(tools.get(name).promptSnippet, /self-prompt/);
      const schema = tools.get(name).parameters.properties.delay;
      assert.deepEqual([schema.type, schema.minimum, schema.maximum], ["integer", 3000, 3600000]);
      const alias = name + "_slow";
      const slow = await call("actors_tool_register", { name: alias, from: "actors/notify", defaults: { delay: 60000 } });
      assert.equal(slow.details.callable_now, true);
      const saved = (id: string) => JSON.parse(readFileSync(join(root, "recipes", id + ".json"), "utf8"));
      const skill = readFileSync(resolve(dir, "skills/actors/SKILL.md"), "utf8");
      const install = skill.split("## Install Notify")[1]?.split("\n## ")[0] ?? "";
      assert.ok(install.includes("actors_notify") && install.includes("by default"));
      assert.ok(install.includes("~/.pi/agent/recipes/actors_notify.json"));
      const example = install.match(/```json\s+([^\x60]+)```/);
      assert.ok(example, "Include the persisted Notify Recipe in the installation instructions");
      assert.deepEqual(JSON.parse(example[1]), saved("actors_notify"));
      assert.deepEqual(saved("actors_notify"), saved(name));
      assert.deepEqual(saved(alias), { template: "actors/notify", defaults: { delay: 60000 } });
      assert.match(tools.get(alias).parameters.properties.delay.description, /60000/);
      assert.match(tools.get(alias).promptSnippet, /default 60000/);
      assert.doesNotMatch(tools.get(alias).promptSnippet, /default 3000/);
      const inventory = () => readdirSync(getExtensionTmpDir(), { recursive: true }).sort();
      const before = inventory();
      await assert.rejects(call("actors_spawn", { recipe: "actors/notify" }), /registered tool/);
      for (const native of ["register", "spawn", "control", "inspect"]) {
        const recipe = "actors/" + native;
        const id = name + "_" + native;
        await assert.rejects(call("actors_spawn", { recipe }), /protected|core/i);
        await assert.rejects(call("actors_spawn", { template: { native, template: "echo no" } }), /native/i);
        await assert.rejects(call("actors_tool_register", { name: id, from: recipe }), /protected|core/i);
        assert.equal(tools.has(id), false);
      }
      assert.deepEqual(inventory(), before);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const result = await call("actors_notify", { prompt: "/not-a-command", delivery: "steer" });
      assert.equal(result.details.accepted, true);
      const steer = fire("turn_end", boundary);
      assert.equal(steer.continue, true);
      assert.equal(steer.entries[0], boundary.entries[0]);
      assert.equal(steer.entries[1].type, "custom_message");
      assert.match(steer.entries[1].content, /\/not-a-command$/);
      assert.equal(fire("turn_end", boundary), undefined);
      assert.equal(statuses.length, 0, "steer is not a new automatic turn");
      await call(name, { prompt: "no abort evidence" });
      idle = true;
      await fire("agent_settled");
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 0);
      assert.equal(statuses.at(-1), undefined);
      idle = false;
      await call(name, { prompt: "cancel me" });
      assert.equal(statuses.at(-1), "dim:│warning:∞1/1dim:│");
      idle = true;
      await fire("agent_settled", { aborted: false });
      assert.equal(statuses.at(-1), "dim:│dim:!3.0sdim:│");
      fire("input", { source: "extension", text: "stop" });
      assert.equal(statuses.at(-1), undefined);
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 0);
      idle = false;
      assert.equal((await call(alias, { prompt: "one wake" })).details.delay_ms, 60000);
      await assert.rejects(call(name, { prompt: "invalid", delay: 60 }), /milliseconds/);
      idle = true;
      await fire("agent_settled", { aborted: false });
      assert.equal(statuses.at(-1), "dim:│dim:!60.0sdim:│");
      t.mock.timers.tick(59999);
      assert.equal(sent.length, 0);
      t.mock.timers.tick(1);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].options, { deliverAs: "followUp", triggerTurn: true });
      assert.equal(sent[0].message.display, true);
      assert.match(sent[0].message.content, /one wake$/);
      assert.equal(statuses.at(-1), "dim:│warning:∞1/1dim:│");
      idle = false;
      fire("agent_start");
      fire("message_start", { message: { role: "custom", ...sent[0].message } });
      assert.equal(statuses.at(-1), "dim:│dim:∞1/1dim:│");
      idle = true;
      await fire("agent_settled", { aborted: false });
      assert.equal(statuses.at(-1), undefined);
      assert.deepEqual(inventory(), before);
      await assert.rejects(call(name, { prompt: "idle" }), /active work/);
      for (const outcome of ["aborted", "error"]) {
        idle = false;
        await call(name, { prompt: outcome });
        fire("turn_end", { ...boundary, outcome });
        idle = true;
        await fire("agent_settled", { aborted: false });
        t.mock.timers.tick(3001);
        assert.equal(sent.length, 1, outcome);
      }
      idle = false;
      await call(name, { prompt: "cancel at settlement" });
      assert.equal(statuses.at(-1), "dim:│warning:∞1/2dim:│");
      idle = true;
      await fire("agent_settled", { aborted: true });
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 1);
      idle = false;
      await call(name, { prompt: "belongs to old session" });
      idle = true;
      await fire("agent_settled", { aborted: false });
      const replacement = { ...ctx, sessionManager: { getSessionId: () => `new-${variant}` } };
      const previous = tools.get(alias);
      await handlers.get("session_start")!({ reason: "new" }, replacement);
      try {
        t.mock.timers.tick(3001);
        assert.equal(sent.length, 1);
        idle = false;
        const staleCall = () => previous.execute("old", { prompt: "not current" }, undefined, undefined, replacement);
        await assert.rejects(staleCall(), /inactive|stale/i);
        handlers.get("before_agent_start")!({ systemPrompt: "new", systemPromptOptions: { skills: [
          { name: "actors", filePath: resolve(dir, "skills/actors/SKILL.md") },
        ] } }, replacement);
        await assert.rejects(staleCall(), /stale/i);
        const reloaded = await tools.get(alias).execute("reload", { prompt: "still specialized" }, undefined, undefined, replacement);
        assert.equal(reloaded.details.delay_ms, 60000);
        await tools.get(name).execute("new-request", { prompt: "pending at quit" }, undefined, undefined, replacement);
        assert.equal(statuses.at(-1), "dim:│warning:∞1/1dim:│");
        idle = true;
        await handlers.get("agent_settled")!({ aborted: false }, replacement);
      } finally { await handlers.get("session_shutdown")!({ reason: "quit" }, replacement); }
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 1);
    } finally { await fire("session_shutdown", { reason: "quit" }); }
  });
}
