import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { createSelfPromptDelivery, isSelfPromptCustomType } from "../lib/self-prompt.ts";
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
  const slot = createSelfPromptDelivery(message => messages.push(message.content), () => "none");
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
  assert.equal(messages[0], "Self-prompt · not from the user · no new authority\n\nreplacement");
});

test("self-prompt: compact label preserves identity and the authored body unchanged", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: any[] = [];
  const slot = createSelfPromptDelivery(message => sent.push(message), () => "none");
  const ctx = { isIdle: () => true, hasPendingMessages: () => false } as never;
  const authored = "  ## Checkpoint\n\n- next: verify the import\n- limit: no push  ";
  slot.accept({ delivery: "followUp", prompt: authored }, () => true);
  slot.onSettled(ctx, false);
  t.mock.timers.tick(3000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].customType, "pi-actors-notify");
  assert.equal(sent[0].display, true);
  assert.equal(sent[0].content,
    "Self-prompt · not from the user · no new authority\n\n" + authored);
  assert.match(sent[0].content, /^Self-prompt · not from the user · no new authority\n\n/);
  assert.doesNotMatch(sent[0].content, /\[pi-actors-(?:notify|self-prompt)\]/);
  for (const customType of ["pi-actors-notify", "pi-actors-self-prompt"])
    assert.equal(isSelfPromptCustomType(customType), true, customType);
  assert.equal(isSelfPromptCustomType("pi-actors-run-batch"), false);
});

test("self-prompt: stale scope, abort, higher priority delivery, input or cancellation suppress the wake", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const action of ["stale", "abort", "completion", "input", "cancel", "settled-busy"]) {
    let changed = false;
    const ctx = { isIdle: () => true, hasPendingMessages: () => changed && action === "input" } as never;
    const slot = createSelfPromptDelivery(() => assert.fail(action), () => action === "completion" ? "delivered" : "none");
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
  const slot = createSelfPromptDelivery(m => sent.push(m.details), () => "none", s => displays.push(s));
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

test("self-prompt: pending steer hides the follow-up counter without changing accepted counts", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const displays: unknown[] = [], sent: any[] = [];
  const slot = createSelfPromptDelivery(m => sent.push(m.details), () => "none", activity => displays.push(activity));
  const ctx = { isIdle: () => true, hasPendingMessages: () => false } as never;
  slot.accept(next, () => true);
  slot.onSettled(ctx, false);
  t.mock.timers.tick(3000);
  slot.onBusy();
  slot.onSelfPromptStart(sent[0]);
  assert.deepEqual(displays.at(-1), { phase: "running", streak: 1, total: 1 });
  slot.accept({ delivery: "steer", prompt: "urgent checkpoint" }, () => true);
  assert.equal(displays.at(-1), undefined, "pending steer must not borrow or show the followUp streak");
  assert.throws(() => slot.accept({ delivery: "steer", prompt: "invalid", delay: 3000 }, () => true), /steer/);
  assert.equal(displays.at(-1), undefined);
  const delivered = slot.onVacantTurn({ ...boundary, outcome: "completed" } as never,
    { isIdle: () => false, hasPendingMessages: () => false } as never);
  assert.equal(delivered?.continue, true);
  const entry = delivered?.entries?.at(-1) as { content?: string } | undefined;
  assert.match(entry?.content ?? "", /urgent checkpoint$/);
  slot.accept(next, () => true);
  assert.deepEqual(displays.at(-1), { phase: "waiting", streak: 2, total: 2 });
  slot.onSettled(ctx, false);
  t.mock.timers.tick(3000);
  slot.onBusy();
  slot.onSelfPromptStart(sent[1]);
  assert.deepEqual(displays.at(-1), { phase: "running", streak: 2, total: 2 });
});

test("notify guidance aligns deferred-loop followUp defaults and urgent steer wording", async () => {
  const recipe = JSON.parse(readFileSync(resolve("skills/actors/recipes/notify.json"), "utf8"));
  const skill = readFileSync(resolve("skills/actors/SKILL.md"), "utf8");
  const guidance = skill.split("### Request one visible self-prompt")[1]?.split("\n### ")[0] ?? "";
  for (const text of [recipe.description, guidance]) {
    assert.match(text, /Deferred loops use `?followUp`?/i);
    assert.match(text, /urgent checkpoints during active work/i);
    assert.match(text, /rejects an explicit `?delay`?/i);
  }
  // The inherited bundled description must stay neutral about defaults a
  // specialization can change; each effective default lives in dynamic tool wording.
  assert.doesNotMatch(recipe.description, /default when `?delivery`? is omitted/i);
  assert.doesNotMatch(recipe.description, /3000 ms by default/i);
  assert.match(guidance, /default when `?delivery`? is omitted/i);
  assert.match(guidance, /3000 ms by default after settlement/i);
  const active = createActiveSkillRecipeContext([{ name: "actors", baseDir: resolve("skills/actors") }]);
  const ctx = createRecipeResolutionContext("notification", process.cwd(), active);
  const make = (raw: Record<string, unknown>) => {
    const admitted = admitUserRecipe(resolve("example.json"), ctx, raw, false);
    assert.ok(admitted.tool, admitted.diagnostics.join(" "));
    return createRuntimeToolDefinition(admitted.tool, () => assert.fail("not a command"));
  };
  const cases = [
    { label: "bundled", raw: { template: "actors/notify" }, delivery: "followUp", delay: 3000 },
    { label: "steer default", raw: { template: "actors/notify", defaults: { delivery: "steer" } }, delivery: "steer", delay: 3000 },
    { label: "delay default", raw: { template: "actors/notify", defaults: { delay: 60000 } }, delivery: "followUp", delay: 60000 },
  ] as const;
  for (const item of cases) {
    const tool = make(item.raw);
    const delivery = tool.parameters.properties.delivery;
    const delay = tool.parameters.properties.delay;
    const deliveryDefault = `${item.delivery} is the default when delivery is omitted`;
    for (const text of [tool.description, delivery.description])
      assert.ok(text.toLowerCase().includes(deliveryDefault.toLowerCase()), item.label);
    assert.equal(delivery.default, item.delivery, item.label);
    assert.match(delivery.description, /deferred loops/i);
    assert.match(delivery.description, /urgent checkpoints/i);
    assert.match(tool.description, new RegExp(`followUp: delay in milliseconds after settlement \\(3000–3600000, default ${item.delay}\\)`), item.label);
    assert.match(delay.description, new RegExp(`default ${item.delay}`), item.label);
    if (item.delay !== 3000) {
      assert.doesNotMatch(tool.description, /default 3000/, item.label);
      assert.doesNotMatch(tool.description, /default 3000/, item.label);
      assert.doesNotMatch(delay.description, /default 3000/, item.label);
    }
    assert.equal(delay.default, undefined, item.label);
    assert.match(delay.description, /rejected with steer/);
    assert.doesNotMatch(delay.description, /omit for steer/);
    const slot = createSelfPromptDelivery(() => assert.fail("not a command"), () => "none");
    const result = await tool.execute("test", { prompt: "checkpoint" }, undefined, undefined, {
      requestSelfPrompt: (request: typeof next) => slot.accept(request, () => true),
    });
    assert.equal(result.details.accepted, true, item.label);
    assert.equal(result.details.delivery, item.delivery, item.label);
    if (item.delivery === "followUp") assert.equal(result.details.delay_ms, item.delay, item.label);
    else assert.equal(result.details.delay_ms, undefined, item.label);
  }
  const authored = make({ description: "Authored custom sender", template: "actors/notify", defaults: { delivery: "steer" } });
  assert.ok(authored.description.startsWith("Authored custom sender"), authored.description);
  assert.doesNotMatch(authored.description, /Coordinator only/);
  assert.ok(authored.description.includes("steer is the default when delivery is omitted."));
  const fixed = make({ template: { native: "notify" }, delay: 60000 });
  assert.match(fixed.parameters.properties.delivery.description, /60000 ms after settlement/);
  assert.match(fixed.parameters.properties.delivery.description, /followUp is the default when delivery is omitted/i);
});

test("self-prompt: an uncertain send is not retried", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0, warnings = 0;
  const ctx = { isIdle: () => true, hasPendingMessages: () => false, ui: { notify: () => warnings++ } } as never;
  const slot = createSelfPromptDelivery(() => { attempts++; throw Error("uncertain"); }, () => "none",
    () => { throw Error("status unavailable"); });
  slot.accept(next, () => true);
  for (let i = 0; i < 2; i++) { slot.onSettled(ctx, false); t.mock.timers.tick(3000); }
  assert.deepEqual([attempts, warnings], [1, 1]);
});

test("self-prompt: a higher-priority fault yields a fixed pre-delivery diagnostic and never sends", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const notices: Array<[string, string]> = [];
  const cause = new Error("PRIVATE_NESTED_PRIORITY_CAUSE");
  const fault = new Error("PRIVATE_HIGHER_PRIORITY_FAULT", { cause });
  const ctx = { isIdle: () => true, hasPendingMessages: () => false,
    ui: { notify: (message: string, level: string) => notices.push([message, level]) } } as never;
  const slot = createSelfPromptDelivery(() => { attempts++; }, () => { throw fault; });
  slot.accept(next, () => true);
  slot.onSettled(ctx, false);
  t.mock.timers.tick(3000);
  assert.equal(attempts, 0);
  assert.equal(notices.length, 1);
  const [message, level] = notices[0]!;
  assert.equal(level, "error");
  assert.ok(message.includes('stage: "pre-delivery"'));
  assert.ok(message.includes('result: "suppressed; no self-prompt sent"'));
  assert.ok(message.includes('reason: "pre-delivery check or higher-priority delivery failed"'));
  assert.equal(message.includes("PRIVATE_"), false);
  assert.doesNotMatch(message, /unconfirmed/);
  t.mock.timers.tick(10000);
  assert.equal(attempts, 0);
});

test("self-prompt: a pre-send predicate fault is not reported as send uncertainty", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const notices: Array<[string, string]> = [];
  const cause = new Error("PRIVATE_PREDICATE_CAUSE");
  const fault = new Error("PRIVATE_PREDICATE_FAULT", { cause });
  let fail = false;
  const ctx = { isIdle: () => true, hasPendingMessages: () => { if (fail) throw fault; return false; },
    ui: { notify: (message: string, level: string) => notices.push([message, level]) } } as never;
  const slot = createSelfPromptDelivery(() => { attempts++; }, () => "none");
  slot.accept(next, () => true);
  slot.onSettled(ctx, false);
  fail = true;
  t.mock.timers.tick(3000);
  assert.equal(attempts, 0);
  assert.equal(notices.length, 1);
  const [message, level] = notices[0]!;
  assert.equal(level, "error");
  assert.ok(message.includes('stage: "pre-delivery"'));
  assert.ok(message.includes('result: "suppressed; no self-prompt sent"'));
  assert.equal(message.includes("PRIVATE_"), false);
  assert.doesNotMatch(message, /unconfirmed/);
  t.mock.timers.tick(10000);
  assert.equal(attempts, 0);
});

test("self-prompt: hostile thrown values are never coerced and their getters never run", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0, attempts = 0;
  const secret = "PRIVATE_HOSTILE_SECRET";
  const hostile = Object.create(Error.prototype, {
    message: { get() { reads++; return secret; } },
    cause: { get() { reads++; return new Error(secret); } },
    errors: { get() { reads++; throw new Error("getter must not run"); } },
    toString: { get() { reads++; return () => secret; } },
    valueOf: { get() { reads++; return () => secret; } },
  });
  const notices: Array<[string, string]> = [];
  const ctx = { isIdle: () => true, hasPendingMessages: () => false,
    ui: { notify: (message: string, level: string) => notices.push([message, level]) } } as never;
  const pre = createSelfPromptDelivery(() => { attempts++; }, () => { throw hostile; });
  pre.accept(next, () => true);
  pre.onSettled(ctx, false);
  t.mock.timers.tick(3000);
  assert.equal(attempts, 0);
  assert.equal(reads, 0);
  assert.equal(notices.length, 1);
  assert.ok(notices[0]![0].includes('stage: "pre-delivery"'));
  assert.equal(notices[0]![0].includes(secret), false);
  const send = createSelfPromptDelivery(() => { attempts++; throw hostile; }, () => "none");
  send.accept(next, () => true);
  send.onSettled(ctx, false);
  t.mock.timers.tick(3000);
  assert.equal(attempts, 1);
  assert.equal(reads, 0);
  assert.equal(notices.length, 2);
  const [message, level] = notices[1]!;
  assert.equal(level, "warning");
  assert.ok(message.includes('stage: "send"'));
  assert.ok(message.includes('result: "delivery unconfirmed; not retried"'));
  assert.equal(message.includes(secret), false);
  t.mock.timers.tick(10000);
  assert.equal(attempts, 1);
  assert.equal(reads, 0);
});

test("self-prompt: only a recorded completion send failure yields to the timer", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  const ctx = { isIdle: () => true, hasPendingMessages: () => false, ui: { notify: () => undefined } } as never;
  const slot = createSelfPromptDelivery(() => { attempts++; }, () => "completion-send-failed");
  slot.accept(next, () => true);
  slot.onSettled(ctx, false);
  t.mock.timers.tick(3000);
  assert.equal(attempts, 1);
});

test("self-prompt: completion defers pending followUp until next settlement with full delay and one wake", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: string[] = [];
  const slot = createSelfPromptDelivery(m => sent.push(m.content), () => "none");
  const ctx = { isIdle: () => true, hasPendingMessages: () => false } as never;
  slot.accept(next, () => true);
  slot.onPriorityDelivery("completion");
  slot.onSettled(ctx, true);
  t.mock.timers.tick(5000);
  assert.equal(sent.length, 0, "no timer during deferred completion turn");
  slot.onSettled(ctx, false);
  t.mock.timers.tick(2999);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /Check the remaining examples$/);
  t.mock.timers.tick(5000);
  assert.equal(sent.length, 1, "exactly one wake");
});

test("self-prompt: steer delivery cancels followUp; completion cancels pending steer", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let sends = 0;
  const ctx = { isIdle: () => true, hasPendingMessages: () => false } as never;
  const slot = createSelfPromptDelivery(() => sends++, () => "none");
  slot.accept(next, () => true);
  slot.onPriorityDelivery("steer");
  slot.onSettled(ctx, true);
  t.mock.timers.tick(5000);
  assert.equal(slot.accept(next, () => true).replaced, false);
  assert.equal(sends, 0);
  slot.accept({ delivery: "steer", prompt: "urgent" }, () => true);
  slot.onPriorityDelivery("completion");
  slot.onSettled(ctx, true);
  assert.equal(slot.accept(next, () => true).replaced, false);
});

test("self-prompt: abort, input, stale scope and unsupported settlement defeat a deferred followUp", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let sends = 0;
  for (const action of ["abort", "input", "stale", "settled-busy", "unsupported"] as const) {
    let changed = false;
    const localCtx = { isIdle: () => true, hasPendingMessages: () => changed && action === "input" } as never;
    const slot = createSelfPromptDelivery(() => sends++, () => "none");
    slot.accept(next, () => !changed || action !== "stale");
    if (action === "abort" || action === "input" || action === "stale") {
      slot.onPriorityDelivery("completion");
    }
    if (action === "abort") slot.observeTurn({ ...boundary, outcome: "aborted" } as never, localCtx);
    changed = true;
    if (action === "settled-busy") slot.onSettled(localCtx, true);
    else if (action === "unsupported") slot.onSettled(localCtx, true);
    else if (action === "input") slot.onSettled(localCtx, false);
    else slot.onSettled(localCtx, true);
    assert.equal(slot.accept(next, () => true).replaced, false, action);
    t.mock.timers.tick(4000);
  }
  assert.equal(sends, 0);
});

test("self-prompt: replacement during deferred turn uses new prompt and fresh delay", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: string[] = [];
  const ctx = { isIdle: () => true, hasPendingMessages: () => false } as never;
  const slot = createSelfPromptDelivery(m => sent.push(m.content), () => "none");
  slot.accept(next, () => true);
  slot.onPriorityDelivery("completion");
  slot.onSettled(ctx, true);
  const replacement = slot.accept({ delivery: "followUp", prompt: "replacement", delay: 4000 }, () => true);
  assert.equal(replacement.replaced, true);
  slot.onSettled(ctx, false);
  t.mock.timers.tick(3999);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /replacement$/);
});

test("self-prompt: timer-time completion defers instead of cancelling followUp", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sent: string[] = [];
  let first = true;
  let slot: ReturnType<typeof createSelfPromptDelivery>;
  const ctx = { isIdle: () => true, hasPendingMessages: () => false } as never;
  slot = createSelfPromptDelivery(m => sent.push(m.content), () => {
    if (!first) return "none";
    first = false;
    slot.onPriorityDelivery("completion");
    return "delivered";
  });
  slot.accept(next, () => true);
  slot.onSettled(ctx, false);
  t.mock.timers.tick(3000);
  assert.equal(sent.length, 0);
  slot.onSettled(ctx, false);
  t.mock.timers.tick(2999);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  assert.equal(sent.length, 1);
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
  const slot = createSelfPromptDelivery(() => assert.fail(), () => "none");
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
      assert.match(tools.get("actors_notify").description, /self-prompt/);
      assert.equal(tools.has(name), false);
      const registration = await call("actors_tool_register", { name, from: "actors/notify" });
      assert.equal(registration.details.callable_now, true);
      assert.deepEqual(registration.details.required_args, ["prompt"]);
      assert.deepEqual(tools.get(name).parameters.required, ["prompt"]);
      assert.match(tools.get(name).description, /self-prompt/);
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
      for (const id of ["actors_notify", name, alias]) {
        const { prepareArguments } = tools.get(id);
        for (const bad of [{}, ...[undefined, null, false, 3, "", "  "].map(prompt => ({ prompt }))])
          assert.throws(() => prepareArguments(bad), /nonblank prompt/);
        for (const prompt of ["null", "  π\n"]) {
          const args = { prompt };
          assert.equal(prepareArguments(args), args);
        }
      }
      assert.match(tools.get(alias).description, /default 60000/);
      assert.doesNotMatch(tools.get(alias).description, /default 3000/);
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
      const deferred = await call(name, { prompt: "no abort evidence" });
      for (const receipt of [result, deferred]) {
        assert.match(receipt.content[0].text, /^\n---\naccepted: true\n[\s\S]+\n---$/u);
      }
      idle = true;
      await fire("agent_settled");
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 0);
      assert.equal(statuses.at(-1), undefined);
      idle = false;
      await call(name, { prompt: "cancel me" });
      assert.equal(statuses.at(-1), "warning:∞1/1");
      idle = true;
      await fire("agent_settled", { aborted: false });
      assert.equal(statuses.at(-1), "dim:!3.0s");
      fire("input", { source: "extension", text: "stop" });
      assert.equal(statuses.at(-1), undefined);
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 0);
      idle = false;
      assert.equal((await call(alias, { prompt: "one wake" })).details.delay_ms, 60000);
      await assert.rejects(call(name, { prompt: "invalid", delay: 60 }), /milliseconds/);
      idle = true;
      await fire("agent_settled", { aborted: false });
      assert.equal(statuses.at(-1), "dim:!60.0s");
      t.mock.timers.tick(59999);
      assert.equal(sent.length, 0);
      t.mock.timers.tick(1);
      assert.equal(sent.length, 1);
      assert.deepEqual(sent[0].options, { deliverAs: "followUp", triggerTurn: true });
      assert.equal(sent[0].message.display, true);
      assert.match(sent[0].message.content, /one wake$/);
      assert.equal(statuses.at(-1), "warning:∞1/1");
      idle = false;
      fire("agent_start");
      fire("message_start", { message: { role: "custom", ...sent[0].message } });
      assert.equal(statuses.at(-1), "dim:∞1/1");
      idle = true;
      await fire("agent_settled", { aborted: false });
      assert.equal(statuses.at(-1), undefined);
      idle = false;
      await call(name, { prompt: "legacy saved identity" });
      idle = true;
      await fire("agent_settled", { aborted: false });
      t.mock.timers.tick(3000);
      assert.equal(sent.length, 2);
      assert.equal(sent[1].message.customType, "pi-actors-notify");
      assert.ok(sent[1].message.content.endsWith("legacy saved identity"));
      assert.equal(statuses.at(-1), "warning:∞1/2");
      idle = false;
      fire("agent_start");
      fire("message_start", { message: { role: "custom", customType: "pi-actors-self-prompt",
        details: { wakeId: "unrelated" }, display: true, content: "unrelated" } });
      assert.equal(statuses.at(-1), "warning:∞1/2");
      fire("message_start", { message: { role: "custom", customType: "pi-actors-self-prompt",
        details: sent[1].message.details, display: true, content: sent[1].message.content } });
      assert.equal(statuses.at(-1), "dim:∞1/2");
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
        assert.equal(sent.length, 2, outcome);
      }
      idle = false;
      await call(name, { prompt: "cancel at settlement" });
      assert.equal(statuses.at(-1), "warning:∞1/3");
      idle = true;
      await fire("agent_settled", { aborted: true });
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 2);
      idle = false;
      await call(name, { prompt: "belongs to old session" });
      idle = true;
      await fire("agent_settled", { aborted: false });
      const replacement = { ...ctx, sessionManager: { getSessionId: () => `new-${variant}` } };
      const previous = tools.get(alias);
      await handlers.get("session_start")!({ reason: "new" }, replacement);
      try {
        t.mock.timers.tick(3001);
        assert.equal(sent.length, 2);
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
        assert.equal(statuses.at(-1), "warning:∞1/1");
        idle = true;
        await handlers.get("agent_settled")!({ aborted: false }, replacement);
      } finally { await handlers.get("session_shutdown")!({ reason: "quit" }, replacement); }
      t.mock.timers.tick(3001);
      assert.equal(sent.length, 2);
    } finally { await fire("session_shutdown", { reason: "quit" }); }
  });
}
