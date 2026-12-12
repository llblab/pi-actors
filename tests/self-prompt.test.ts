import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createSelfPromptDelivery } from "../lib/self-prompt.ts";
import { getAgentDir, getExtensionTmpDir } from "../lib/paths.ts";
import { createActiveSkillRecipeContext } from "../lib/recipes-references.ts";
import { createRecipeResolutionContext } from "../lib/recipes-context.ts";
import { admitUserRecipe } from "../lib/recipes-discovery.ts";

const boundary = { entries: [{ type: "custom", customType: "prior" }], outcome: "completed", context: { pendingMessages: [] } };
const next = { delivery: "followUp", prompt: "Check the remaining examples" } as const;

test("self-prompt: waits for settlement, restarts the full idle delay and consumes the slot once", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const messages: string[] = [];
  const slot = createSelfPromptDelivery(message => messages.push(message.content), () => false);
  const ctx = { isIdle: () => true, hasPendingMessages: () => false } as never;
  assert.deepEqual(slot.accept(next, () => true), { accepted: true, delivery: "followUp", after_seconds: 3, replaced: false });
  t.mock.timers.tick(5000);
  assert.equal(messages.length, 0);
  assert.equal(slot.accept({ ...next, prompt: "replacement" }, () => true).replaced, true);
  for (const delay of [0, 2.9, NaN, 3601]) assert.throws(() => slot.accept({ ...next, after_seconds: delay }, () => true));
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

test("self-prompt: an uncertain send is not retried", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0, warnings = 0;
  const ctx = { isIdle: () => true, hasPendingMessages: () => false, ui: { notify: () => warnings++ } } as never;
  const slot = createSelfPromptDelivery(() => { attempts++; throw Error("uncertain"); }, () => false);
  slot.accept(next, () => true);
  for (let i = 0; i < 2; i++) { slot.onSettled(ctx, false); t.mock.timers.tick(3000); }
  assert.deepEqual([attempts, warnings], [1, 1]);
});

test("self-prompt: native delegation rejects Run flags, imports, graph nesting and unknown defaults", () => {
  const active = createActiveSkillRecipeContext([{ name: "actors", baseDir: resolve("skills/actors") }]);
  const ctx = createRecipeResolutionContext("notification", process.cwd(), active);
  for (const raw of [
    { template: "actors/notify", async: true }, { template: "actors/notify", defaults: { other: true } },
    { template: "actors/notify", defaults: { delivery: "later" } }, { template: { notify: true, repeat: 2 } },
    { template: ["actors/notify", "echo test"] }, { imports: { nested: "actors/notify" }, template: { name: "nested" } },
  ]) assert.equal(admitUserRecipe(resolve("example.json"), ctx, raw).validated, false, JSON.stringify(raw));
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
    const ctx = { cwd: root, sessionManager: { getSessionId: () => `notify-${variant}` },
      ui: { setStatus() {}, setWidget() {}, notify() {} }, hasPendingMessages: () => false, isIdle: () => idle };
    const fire = (name: string, event: unknown = {}) => handlers.get(name)!(event, ctx);
    await fire("session_start", { reason: "startup" });
    try {
      fire("before_agent_start", { systemPrompt: "fixture", systemPromptOptions: { skills: [
        { name: "actors", filePath: resolve(dir, "skills/actors/SKILL.md") },
      ] } });
      const name = `fixture_${variant}`;
      const call = (tool: string, values: object) => tools.get(tool).execute("test", values, undefined, undefined, ctx);
      assert.equal(tools.has(name), false);
      const registration = await call("actors_tool_register", { name, from: "actors/notify" });
      assert.equal(registration.details.callable_now, true);
      assert.deepEqual(registration.details.required_args, ["prompt"]);
      assert.deepEqual(tools.get(name).parameters.required, ["prompt"]);
      assert.match(tools.get(name).promptSnippet, /self-prompt/);
      const inventory = () => readdirSync(getExtensionTmpDir(), { recursive: true }).sort();
      const before = inventory();
      await assert.rejects(call("actors_spawn", { recipe: "actors/notify" }), /registered tool/);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const result = await call(name, { prompt: "/not-a-command", delivery: "steer" });
      assert.equal(result.details.accepted, true);
      const steer = fire("turn_end", boundary);
      assert.equal(steer.continue, true);
      assert.equal(steer.entries[0], boundary.entries[0]);
      assert.equal(steer.entries[1].type, "custom_message");
      assert.match(steer.entries[1].content, /\/not-a-command$/);
      assert.equal(fire("turn_end", boundary), undefined);
      await call(name, { prompt: "cancel me" });
      idle = true;
      await fire("agent_settled");
      fire("input", { source: "extension", text: "stop" });
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 0);
      idle = false;
      await call(name, { prompt: "one wake" });
      idle = true;
      await fire("agent_settled");
      t.mock.timers.tick(3000);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].options, { deliverAs: "followUp", triggerTurn: true });
      assert.equal(sent[0].message.display, true);
      assert.match(sent[0].message.content, /one wake$/);
      assert.deepEqual(inventory(), before);
      await assert.rejects(call(name, { prompt: "idle" }), /active work/);
      for (const outcome of ["aborted", "error"]) {
        idle = false;
        await call(name, { prompt: outcome });
        fire("turn_end", { ...boundary, outcome });
        idle = true;
        await fire("agent_settled");
        t.mock.timers.tick(3001);
        assert.equal(sent.length, 1, outcome);
      }
      idle = false;
      await call(name, { prompt: "cancel at settlement" });
      idle = true;
      await fire("agent_settled", { aborted: true });
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 1);
      idle = false;
      await call(name, { prompt: "belongs to old session" });
      idle = true;
      await fire("agent_settled");
      const replacement = { ...ctx, sessionManager: { getSessionId: () => `new-${variant}` } };
      await handlers.get("session_start")!({ reason: "new" }, replacement);
      try {
        t.mock.timers.tick(3001);
        assert.equal(sent.length, 1);
        idle = false;
        await tools.get(name).execute("new-request", { prompt: "pending at quit" }, undefined, undefined, replacement);
        idle = true;
        await handlers.get("agent_settled")!({}, replacement);
      } finally { await handlers.get("session_shutdown")!({ reason: "quit" }, replacement); }
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 1);
    } finally { await fire("session_shutdown", { reason: "quit" }); }
  });
}
