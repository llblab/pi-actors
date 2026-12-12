/** Pi-facing kernel tool contract tests. */

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { observeFixtureBirth, captureFixtureBirths, bindFixtureBirth, joinFixtureRunners, requireFreshFixtureAbsence, throwFixtureErrors } from "./fixtures/runner-completion.ts";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { fixtureFlatLaunchContext } from "./fixtures/flat-launch.ts";
import type { RegisteredTool } from "../lib/config.ts";
import { directRunSessionPaths, getRecipeDraftRoot, getRecipeRoot, getRunStateRoot } from "../lib/paths.ts";
import { createAutoToolsRuntime } from "../lib/runtime.ts";
import { createRecipeResolutionContext } from "../lib/recipes-context.ts";
import { createRegisterToolDefinition } from "../lib/tools-register.ts";
import { createCoreActorToolDefinitions, createLegacyActorToolDefinitions, LEGACY_TOOL_NAMES, RESERVED_TOOL_NAMES } from "../lib/tools.ts";
import { createRuntimeToolDefinition } from "../lib/tools-local.ts";
import { createSpawnToolDefinition } from "../lib/tools-spawn.ts";
import { createActiveSkillRecipeContext } from "../lib/recipes-references.ts";

test("Canonical actor tools have one explicit compatible dispatch map and unchanged contracts", () => {
  const registry = createRegistryDeps();
  const definitions = createCoreActorToolDefinitions({
    ...registry, getRecipeResolutionContext: () => undefined,
    registryRuntime: registry,
  });
  assert.deepEqual(definitions.map(tool => tool.name), Object.values(LEGACY_TOOL_NAMES));
  const legacy = createLegacyActorToolDefinitions(definitions);
  for (const tool of legacy) {
    const canonical = definitions.find(item => item.name === LEGACY_TOOL_NAMES[tool.name as keyof typeof LEGACY_TOOL_NAMES])!;
    assert.equal(tool.parameters, canonical.parameters);
    assert.equal(tool.execute, canonical.execute);
    assert.equal(tool.exposure, "deferred");
    assert.equal(tool.promptSnippet, undefined); assert.equal(tool.promptGuidelines, undefined);
    assert.deepEqual((tool.prepareLoadout as () => unknown)(), { hiddenDeclarations: Object.keys(LEGACY_TOOL_NAMES) });
    assert.ok(RESERVED_TOOL_NAMES.has(tool.name)); assert.ok(RESERVED_TOOL_NAMES.has(canonical.name));
  }
  assert.match(String(definitions[2].description), /to a Run: kill.*not chat/);
  assert.throws(() => createLegacyActorToolDefinitions([]), /Missing canonical/);
});

test("Protected registration works before Skill discovery and survives a damaged user registry", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-core-"));
  try {
    const configPath = join(root, "config.json");
    const recipeRoot = join(root, "recipes");
    await mkdir(recipeRoot);
    const broken = join(recipeRoot, "actors_tool_register.json");
    await writeFile(broken, "{broken");
    const host = new Map<string, any>();
    let active: string[] = [];
    const context = createRecipeResolutionContext("core", root, createActiveSkillRecipeContext([]));
    const ports = {
      configPath, getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; },
      getRecipeResolutionContext: () => context,
    };
    const registryRuntime = createAutoToolsRuntime({
      ...ports, recipeRoot, reservedToolNames: RESERVED_TOOL_NAMES,
      registerTool: tool => { host.set(tool.name, tool); }, getAllTools: () => [...host.values()],
      exec: async () => assert.fail("registration must not run a command"),
    });
    const ctx = { cwd: root, hasUI: false, ui: { notify() {} }, recipeResolutionContext: context };
    const definitions = createCoreActorToolDefinitions<typeof ctx>({ ...ports, registryRuntime });
    for (const tool of definitions) host.set(tool.name, tool);
    active = [...host.keys()];
    registryRuntime.loadTools(ctx, context);
    const register = host.get("actors_tool_register");
    const call = (input: unknown) => register.execute("no-skills", input, undefined, undefined, ctx);
    assert.match((await call({})).content[0].text, /registered_tools/);
    const result = await call({ name: "example_echo", description: "Echo", template: "echo example" });
    assert.equal(result.details.callable_now, true);
    for (const tool of definitions) {
      await assert.rejects(call({ name: tool.name, update: true, template: null }), /[Rr]eserved/);
      assert.equal(host.get(tool.name), tool);
    }
    assert.equal(await readFile(broken, "utf8"), "{broken");
  } finally { await rm(root, { recursive: true, force: true }); }
});

function createRegistryDeps() {
  return {
    configPath: "/tmp/tool-registry.json",
    getActiveTools: () => [],
    getToolNameBlocker: () => undefined,
    getTools: () => new Map<string, RegisteredTool>(),
    notify: () => undefined,
    registerRuntimeTool: () => undefined,
    reservedToolNames: new Set<string>(),
    setActiveTools: () => undefined,
  };
}

test("Synthetic runner completion gates require original close, canonical zero and fresh dead under one watchdog", async () => {
  for (const outcome of ["success", "missing", "malformed", "nonzero", "bad-close", "signal", "alive", "unknown", "timeout"] as const) {
    const child = Object.assign(new EventEmitter(), { pid: 123 });
    const birth = observeFixtureBirth(child);
    let reads = 0, probes = 0, canceled = 0, expire!: () => void;
    const missing = Object.assign(new Error("missing canonical result"), { code: "ENOENT" });
    const joined = joinFixtureRunners([{ birth, path: "synthetic/result.json" }], {
      async read() {
        reads++;
        if (outcome === "missing") throw missing;
        return outcome === "malformed" ? "{" : JSON.stringify({ code: outcome === "nonzero" ? 7 : 0 });
      },
      liveness() { probes++; return outcome === "alive" ? "alive" : outcome === "unknown" ? "unknown" : "dead"; },
      watchdog(callback, ms) { assert.equal(ms, 10_000); expire = callback; return () => { canceled++; }; },
    });
    // A readable result alone cannot admit; no result read occurs before close.
    await Promise.resolve();
    assert.equal(reads, 0); assert.equal(probes, 0);
    let admitted = false;
    const settled = joined.then(() => { admitted = true; return { ok: true as const }; }, (error: unknown) => ({ ok: false as const, error }));
    if (outcome === "timeout") expire();
    else child.emit("close", outcome === "bad-close" ? 1 : 0, outcome === "signal" ? "SIGTERM" : null);
    const result = await settled;
    assert.equal(admitted, outcome === "success");
    assert.equal(result.ok, outcome === "success");
    assert.equal(canceled, 1);
    if (outcome === "timeout") {
      if (!result.ok) assert.deepEqual(JSON.parse((result.error as Error).message.split("entries_at_join=")[1]),
        [{ path: "synthetic/result.json", pid: 123 }]);
      assert.equal(birth.close, undefined); assert.equal(reads, 0);
      child.emit("close", 0, null); await Promise.resolve();
      assert.equal(reads, 0); // Expiry cannot later admit or read a result.
    } else assert.equal(reads, outcome === "bad-close" || outcome === "signal" ? 0 : 1); // Missing/invalid after close is a prompt failure, not readiness polling.
    if (!result.ok && outcome === "missing") assert.equal(result.error, missing);
    if (outcome === "success") {
      assert.equal(probes, 1);
      assert.throws(() => requireFreshFixtureAbsence(birth, () => "alive"));
      requireFreshFixtureAbsence(birth, () => "dead");
    }
    assert.throws(() => bindFixtureBirth([], 123));
    assert.throws(() => bindFixtureBirth([birth, birth], 123));
    assert.equal(bindFixtureBirth([birth], 123), birth);
  }
  const child = Object.assign(new EventEmitter(), { pid: 456 }), birth = observeFixtureBirth(child);
  let releaseRead!: (text: string) => void, expire!: () => void, probes = 0;
  const joined = joinFixtureRunners([{ birth, path: "synthetic/deferred-result.json" }], {
    read: () => new Promise<string>(resolve => { releaseRead = resolve; }),
    liveness: () => { probes++; return "dead"; },
    watchdog: callback => { expire = callback; return () => undefined; },
  });
  const rejected = assert.rejects(joined, /watchdog expired/);
  child.emit("close", 0, null); await Promise.resolve();
  assert.equal(typeof releaseRead, "function");
  expire(); await rejected;
  releaseRead(JSON.stringify({ code: 0 })); await Promise.resolve();
  assert.equal(probes, 0, "A read resolving after expiry cannot admit or probe liveness");
});

test("Register tool definition exposes an optional exact schema", () => {
  const definition = createRegisterToolDefinition(createRegistryDeps());
  assert.equal(definition.name, "actors_tool_register");
  assert.deepEqual(definition.parameters.required, []);
  const properties = definition.parameters.properties as Record<string, { type?: string }>;
  assert.equal(properties.name.type, "string");
  assert.equal(properties.from.type, "string");
  assert.equal(properties.defaults.type, "object");
  assert.equal(properties.template.type, undefined);
  assert.equal(properties.update.type, "boolean");
  assert.equal(properties.values, undefined);
});

test("Spawn tool definition exposes Run creation without communication fields", () => {
  const definition = createSpawnToolDefinition();
  const properties = definition.parameters.properties as Record<string, unknown>;
  assert.equal(definition.name, "actors_spawn");
  assert.deepEqual(definition.parameters.required, []);
  assert.deepEqual(properties.verbose, { type: "boolean", description: "Return full YAML instead of compact text." });
  assert.ok(properties.recipe);
  assert.ok(properties.template);
  assert.ok(properties.values);
  assert.equal(properties.correlation_id, undefined);
  assert.ok(properties.transport_context);
});

test("Spawn launches a qualified active-Skill Recipe", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-spawn-skill-"));
  const skillDir = join(root, "skill");
  const recipeDir = join(skillDir, "recipes");
  const runId = `spawn-skill-${process.pid}-${Date.now()}`;
  let stateDir = "";
  const capture = captureFixtureBirths(t); let dispatched = false, accepted = false;
  const errors: unknown[] = [];
  try {
    await mkdir(recipeDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), "# Skill\n");
    await writeFile(
      join(recipeDir, "task.json"),
      JSON.stringify({
        template: `${JSON.stringify(process.execPath)} -e "console.log(process.argv[1])" {skill_dir}`,
      }),
    );
    const activeSkillRecipeContext = createActiveSkillRecipeContext([
      { name: "sample", baseDir: skillDir },
    ]);
    const recipeResolutionContext = createRecipeResolutionContext(
      "spawn-tool-session",
      process.cwd(),
      activeSkillRecipeContext,
    );
    const spawn = createSpawnToolDefinition();
    dispatched = true;
    const result = await spawn.execute(
      "call-skill-spawn",
      { as: `run:${runId}`, recipe: "sample/task" },
      undefined,
      undefined,
      { ...fixtureFlatLaunchContext(join(root, "runs-flat"), "spawn-tool-session", process.cwd()), recipeResolutionContext },
    );
    stateDir = String(result.details.state_dir);
    assert.equal(result.details.launch_kind, "spawn");
    assert.equal(result.details.recipe_file, join(recipeDir, "task.json"));
    assert.equal(result.details.values.skill_dir, skillDir);
    assert.equal(capture.births.length, 1); assert.equal(capture.births[0].pid, result.details.pid);
    await joinFixtureRunners([{ path: join(stateDir, "result.json"), birth: bindFixtureBirth(capture.births, result.details.pid) }]);
    assert.equal(JSON.parse(await readFile(join(stateDir, "result.json"), "utf8")).code, 0);
    assert.deepEqual(capture.births[0].close, { code: 0, signal: null }); accepted = true;
    assert.doesNotMatch(result.content[0].text, /^launch_kind:/m);
  } catch (error) { errors.push(error); }
  finally {
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (errors.length === 0) try {
      if (accepted) {
        requireFreshFixtureAbsence(capture.births[0]);
        await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        requireFreshFixtureAbsence(capture.births[0]);
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } else if (!dispatched) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) { errors.push(error); }
    // Failed/unknown launches retain both state and Skill files.
  }
  throwFixtureErrors(errors);
});

test("Inline Pi print flags reach the child without claiming undeclared receipt policy", {
  skip: process.platform === "win32" ? "uses a POSIX fake Pi executable" : false,
}, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pa-inline-pi-")));
  const capture = captureFixtureBirths(t), errors: unknown[] = [];
  let accepted = false;
  try {
    const fakePi = join(root, "pi");
    await writeFile(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const option = name => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1]; };
const file = args.find(arg => arg.startsWith('@'));
const input = file ? fs.readFileSync(file.slice(1), 'utf8') : fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ model: option('--model'), thinking: option('--thinking'), input }));
`);
    await chmod(fakePi, 0o755);
    await writeFile(join(root, "task.md"), "File prompt\n");
    const context = { ...fixtureFlatLaunchContext(join(root, "runs"), "inline-pi-owner", root),
      model: { provider: "fixture", id: "coordinator" }, getThinkingLevel: () => "medium" };
    const spawn = createSpawnToolDefinition();
    const print = `${JSON.stringify(fakePi)} -p`;
    for (const [name, template, source, input] of [
      ["implicit", `${print} Fixture prompt`, "unused", "Fixture prompt"],
      ["declared", `${print} --model {current_model} --thinking {current_thinking} Fixture prompt`, "inherited", "Fixture prompt"],
      ["file", `${print} @task.md`, "unused", "File prompt\n"],
      ["stdin", [`${JSON.stringify(process.execPath)} -e "console.log('Piped prompt')"`, print], "unused", "Piped prompt\n\nACTOR_EVIDENCE_REF: steps.json#command-001"],
    ] as const) {
      const reply = await spawn.execute(`call-inline-${name}`,
        { template }, undefined, undefined, context);
      const stateDir = String(reply.details.state_dir);
      const birth = bindFixtureBirth(capture.births, reply.details.pid);
      await joinFixtureRunners([{ path: join(stateDir, "result.json"), birth }]);
      assert.deepEqual(birth.close, { code: 0, signal: null });
      assert.equal(JSON.parse(await readFile(join(stateDir, "result.json"), "utf8")).code, 0);
      assert.deepEqual(JSON.parse(await readFile(join(stateDir, "stdout.txt"), "utf8")),
        { model: "fixture/coordinator", thinking: "medium", input });
      for (const [axis, value] of [["model", "fixture/coordinator"], ["thinking", "medium"]] as const) {
        assert.equal(reply.details.model_policy[axis].source, source);
        const text = reply.content[0].text;
        if (source === "unused") {
          assert.equal(reply.details.model_policy[axis].value, undefined);
          assert.doesNotMatch(text, new RegExp(`^${axis}:`, "m"));
        } else {
          assert.equal(reply.details.model_policy[axis].value, value);
          assert.match(text, new RegExp(`^${axis}:\\n  source: "inherited"\\n  value: "${value}"$`, "m"));
        }
      }
    }
    assert.equal(capture.births.length, 4);
    accepted = true;
  } catch (error) { errors.push(error); }
  finally {
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (accepted && errors.length === 0) try {
      for (const birth of capture.births) requireFreshFixtureAbsence(birth);
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) { errors.push(error); }
    if (errors.length) t.diagnostic(`Inline Pi fixture retained: ${root}`);
  }
  throwFixtureErrors(errors);
});

test("Inline spawns in two sessions keep separate drafts when their allocated Run names coincide", async (t) => {
  const previous = process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST;
  process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST = "1";
  const drafts = getRecipeDraftRoot();
  const root = await mkdtemp(join(tmpdir(), "pa-drafts-"));
  const capture = captureFixtureBirths(t); let accepted = false;
  const errors: unknown[] = [], stateDirs: string[] = [];
  try {
    const spawn = createSpawnToolDefinition();
    const template = `${JSON.stringify(process.execPath)} -e "console.log('draft')"`;
    const launch = (session: string) => spawn.execute(`draft-${session}`, { template }, undefined, undefined,
      fixtureFlatLaunchContext(root, session, process.cwd()));
    const first = await launch("draft-session-a"), second = await launch("draft-session-b");
    stateDirs.push(String(first.details.state_dir), String(second.details.state_dir));
    // Both sessions allocate the same first name; neither the launch nor its draft may collide.
    assert.equal(first.details.run, second.details.run);
    assert.notEqual(first.details.state_dir, second.details.state_dir);
    assert.equal(first.details.draft_recipe, join(drafts, `${String(first.details.run)}.json`));
    assert.equal(second.details.draft_recipe, join(drafts, `${String(second.details.run)}-2.json`));
    assert.match(JSON.parse(await readFile(String(first.details.draft_recipe), "utf8")).description, /spawn run run-0/u);
    // Each Run records its own draft, so a later look can find the definition without the launch receipt.
    for (const result of [first, second])
      assert.equal(JSON.parse(await readFile(join(String(result.details.state_dir), "run.json"), "utf8")).draft_recipe, result.details.draft_recipe);
    await joinFixtureRunners([first, second].map(result => ({ path: join(String(result.details.state_dir), "result.json"),
      birth: bindFixtureBirth(capture.births, result.details.pid) })));
    accepted = true;
  } catch (error) { errors.push(error); }
  finally {
    if (previous === undefined) delete process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST;
    else process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST = previous;
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (errors.length === 0 && accepted) try {
      for (const birth of capture.births) requireFreshFixtureAbsence(birth);
      for (const stateDir of stateDirs) await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      await rm(drafts, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) { errors.push(error); }
  }
  throwFixtureErrors(errors);
});

test("Inline spawns with an explicit name replace only the current draft", async (t) => {
  const previous = process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST;
  const root = await realpath(await mkdtemp(join(tmpdir(), "pa-draft-replace-")));
  const draftRoot = getRecipeDraftRoot(), name = "named_draft", draft = join(draftRoot, name + ".json");
  const tool = join(getRecipeRoot(), name + ".json");
  const capture = captureFixtureBirths(t);
  const entries: Parameters<typeof joinFixtureRunners>[0] = [], errors: unknown[] = [];
  let separateCaseDraft = false;
  process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST = "1";
  try {
    await mkdir(draftRoot, { recursive: true });
    const registered = '{"template":"echo registered"}';
    await writeFile(tool, registered, { flag: "wx" });
    const spawn = createSpawnToolDefinition();
    const launch = async (session: string, text: string, run = name) => {
      const result = await spawn.execute(session, {
        as: `run:${run}`, template: `${JSON.stringify(process.execPath)} -e "console.log('${text}')"`,
      }, undefined, undefined, fixtureFlatLaunchContext(root, session, process.cwd()));
      const directory = String(result.details.state_dir);
      entries.push({ birth: bindFixtureBirth(capture.births, result.details.pid), path: join(directory, "result.json") });
      assert.equal(result.details.draft_recipe, join(draftRoot, run + ".json"));
      return directory;
    };
    const first = await launch("before", "original");
    const firstRecord = await readFile(join(first, "run.json"), "utf8");
    assert.match(await readFile(draft, "utf8"), /original/u);
    const second = await launch("after", "replacement");
    assert.match(await readFile(draft, "utf8"), /replacement/u);
    assert.equal(await readFile(join(first, "run.json"), "utf8"), firstRecord);
    assert.equal(await readFile(tool, "utf8"), registered);
    const distinctName = `-${name}-`, distinctDraft = join(draftRoot, distinctName + ".json");
    const distinct = await launch("distinct", "distinct output", distinctName);
    assert.match(await readFile(distinctDraft, "utf8"), /distinct output/u);
    const aliases = [["legacy_alias", "-legacy_alias-"], ["run-0-2", "run-0"]] as const;
    for (const [requested, recorded] of aliases) {
      const path = join(draftRoot, requested + ".json");
      const bytes = JSON.stringify({ description: `Draft recipe captured from spawn run ${recorded}`, template: "echo keep" });
      await writeFile(path, bytes);
      await assert.rejects(launch(requested, "not admitted", requested), /Draft does not record the same Run name/u);
      assert.equal(await readFile(path, "utf8"), bytes);
    }
    const upper = join(draftRoot, "CASE_ALIAS.json");
    const upperBytes = JSON.stringify({ description: "Draft recipe captured from spawn run CASE_ALIAS", template: "echo keep" });
    await writeFile(upper, upperBytes);
    // Probe actual volume behavior, not the operating-system name.
    separateCaseDraft = await access(join(draftRoot, "case_alias.json")).then(() => false, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return true;
    });
    if (separateCaseDraft) await launch("case-sensitive", "different spelling", "case_alias");
    else await assert.rejects(launch("case-insensitive", "not admitted", "case_alias"), /Draft does not record the same Run name/u);
    assert.equal(await readFile(upper, "utf8"), upperBytes);
    await assert.rejects(launch("after", "same-session-refusal"));
    assert.match(await readFile(draft, "utf8"), /replacement/u);
    const obstruction = join(draftRoot, "obstructed.json");
    await mkdir(obstruction);
    await writeFile(join(obstruction, "keep"), "untouched");
    await assert.rejects(launch("blocked", "not-run", "obstructed"), /Cannot replace a draft/u);
    assert.equal(await readFile(join(obstruction, "keep"), "utf8"), "untouched");
    await rm(obstruction, { recursive: true });
    assert.deepEqual((await readdir(draftRoot)).filter(file => file.startsWith(name)), [name + ".json"]);
    await joinFixtureRunners(entries);
    assert.equal(await readFile(join(first, "stdout.txt"), "utf8"), "original\n");
    assert.equal(await readFile(join(second, "stdout.txt"), "utf8"), "replacement\n");
    assert.equal(await readFile(join(distinct, "stdout.txt"), "utf8"), "distinct output\n");
  } catch (error) { errors.push(error); }
  finally {
    if (previous === undefined) delete process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST;
    else process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST = previous;
    if (errors.length) try { await joinFixtureRunners(entries); } catch (error) { errors.push(error); }
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (!errors.length) try {
      assert.equal(entries.length, separateCaseDraft ? 4 : 3);
      assert.equal(capture.births.length, entries.length);
      for (const birth of capture.births) requireFreshFixtureAbsence(birth);
      await rm(root, { recursive: true, force: true });
      for (const name of ["named_draft", "-named_draft-", "legacy_alias", "run-0-2", "CASE_ALIAS", ...(separateCaseDraft ? ["case_alias"] : [])])
        await rm(join(draftRoot, name + ".json"));
      await rm(tool);
    } catch (error) { errors.push(error); }
    if (errors.length) t.diagnostic(`Draft replacement fixture retained: ${root}; drafts: ${draftRoot}`);
  }
  throwFixtureErrors(errors);
});

test("Inline drafts promote and run under the same name without using a Recipe usage ledger", async (t) => {
  const previous = process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST;
  const recipeRoot = getRecipeRoot();
  const usage = join(recipeRoot, ".usage"), library = join(recipeRoot, "library");
  const root = await realpath(await mkdtemp(join(tmpdir(), "pa-promote-")));
  const capture = captureFixtureBirths(t);
  const entries: Parameters<typeof joinFixtureRunners>[0] = [], errors: unknown[] = [];
  const retain = (details: Record<string, unknown>) => entries.push({
    birth: bindFixtureBirth(capture.births, details.pid), path: join(String(details.state_dir), "result.json"),
  });
  process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST = "1";
  try {
    for (const mode of ["fresh", "legacy"] as const) {
      const name = `promote_${mode}`;
      const legacyDraft = `drafts/${name}.json`;
      const index = JSON.stringify({ paths: { [legacyDraft]: name } });
      const ledger = JSON.stringify({ lineage_name: name, lifetime_calls: 4 });
      if (mode === "legacy") {
        await mkdir(join(usage, "recipes"), { recursive: true });
        await writeFile(join(usage, "index.json"), index);
        await writeFile(join(usage, "recipes", `${name}.json`), ledger);
        await mkdir(library);
        await writeFile(join(library, "retired_tool.json"), '{"template":"echo retired"}');
      }
      const configPath = join(root, "registry.json");
      const definitions = new Map<string, ReturnType<typeof createRuntimeToolDefinition>>();
      let active: string[] = [];
      const host = { configPath, recipeRoot, reservedToolNames: new Set<string>(),
        getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; } };
      const runtime = createAutoToolsRuntime({ ...host, getAllTools: () => [...definitions.values()],
        registerTool: (definition) => definitions.set(definition.name, definition),
        exec: async () => { throw new Error("The promoted async Recipe must launch its own runner"); } });
      const register = createRegisterToolDefinition({ ...host, getToolNameBlocker: runtime.getToolNameBlocker,
        getTools: runtime.getTools, registerRuntimeTool: runtime.registerRuntimeTool, notify: () => undefined });
      const cwd = process.cwd();
      const launch = fixtureFlatLaunchContext(root, `owner-${mode}`, cwd);
      const ctx = { ...launch, hasUI: false, ui: { notify: () => undefined } };
      const result = await createSpawnToolDefinition().execute("inline", {
        as: `run:${name}`, template: `${JSON.stringify(process.execPath)} -e "console.log('promotion')"`,
      }, undefined, undefined, launch);
      retain(result.details);
      const draft = join(getRecipeDraftRoot(), `${name}.json`);
      assert.equal(result.details.draft_recipe, draft);
      const draftBytes = await readFile(draft, "utf8");
      runtime.loadTools(ctx);
      assert.equal(definitions.has(name), false, "A draft must not become a tool by discovery");
      assert.equal(definitions.has("retired_tool"), false);
      const registration = await register.execute("promote", { name, draft }, undefined, undefined, ctx);
      assert.equal(registration.details.callable_now, true);
      const tool = definitions.get(name)!;
      const invocation = await tool.execute("actual-tool", { run_id: `${name}-tool` }, undefined, undefined, launch);
      retain(invocation.details);
      assert.equal(invocation.details.launch_kind, "tool");
      const saved = join(recipeRoot, `${name}.json`);
      const savedBytes = await readFile(saved, "utf8");
      assert.equal(JSON.parse(savedBytes).async, true);
      const direct = await createSpawnToolDefinition().execute("explicit-recipe", {
        as: `run:${name}-explicit`, recipe: saved,
      }, undefined, undefined, launch);
      retain(direct.details);
      assert.equal(direct.details.launch_kind, "spawn");
      assert.equal(await readFile(saved, "utf8"), savedBytes);
      assert.equal(await readFile(draft, "utf8"), draftBytes);
      assert.equal(runtime.getToolStatus(name)?.callable_now, true);
      if (mode === "fresh") {
        assert.equal((await readdir(recipeRoot)).includes(".usage"), false);
      } else {
        assert.deepEqual((await readdir(usage)).sort(), ["index.json", "recipes"]);
        assert.deepEqual(await readdir(join(usage, "recipes")), [`${name}.json`]);
        assert.equal(await readFile(join(usage, "index.json"), "utf8"), index);
        assert.equal(await readFile(join(usage, "recipes", `${name}.json`), "utf8"), ledger);
        assert.equal(await readFile(join(library, "retired_tool.json"), "utf8"), '{"template":"echo retired"}');
      }
    }
  } catch (error) { errors.push(error); }
  finally {
    if (previous === undefined) delete process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST;
    else process.env.PI_ACTORS_ENABLE_SPAWN_DRAFTS_IN_TEST = previous;
    try { await joinFixtureRunners(entries); } catch (error) { errors.push(error); }
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (!errors.length) try {
      assert.equal(entries.length, 6);
      for (const { path } of entries) assert.equal(await readFile(join(dirname(path), "stdout.txt"), "utf8"), "promotion\n");
      assert.equal(capture.births.length, entries.length);
      for (const birth of capture.births) requireFreshFixtureAbsence(birth);
      for (const mode of ["fresh", "legacy"] as const) {
        const file = `promote_${mode}.json`;
        await rm(join(getRecipeDraftRoot(), file));
        await rm(join(recipeRoot, file));
      }
      for (const path of [usage, library, root]) await rm(path, { recursive: true, force: true });
    } catch (error) { errors.push(error); }
    if (errors.length) t.diagnostic(`Promotion fixture retained: ${root}; Recipes: ${recipeRoot}`);
  }
  throwFixtureErrors(errors);
});

test("A registered async Recipe tool and a direct spawn share one session allocator", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-tool-allocator-"));
  const capture = captureFixtureBirths(t); let accepted = false;
  const errors: unknown[] = [], stateDirs: string[] = [];
  try {
    const file = join(root, "review.json"), template = `${JSON.stringify(process.execPath)} -e "0"`;
    await writeFile(file, JSON.stringify({ async: true, template }));
    const tool = createRuntimeToolDefinition({ name: "review_run", args: [], defaults: {}, recipe: { async: true, file }, template } as any,
      async () => ({ stdout: "", stderr: "", code: 0, killed: false }));
    const ownerId = "allocator-session", paths = directRunSessionPaths(root, ownerId)!;
    const ctx = fixtureFlatLaunchContext(root, ownerId, process.cwd());
    const viaTool = await tool.execute("tool-0", {}, undefined, undefined, ctx);
    const viaSpawn = await createSpawnToolDefinition().execute("spawn-1", { recipe: file }, undefined, undefined, ctx);
    const exact = await tool.execute("tool-exact", { run_id: "nightly" }, undefined, undefined, ctx);
    const results = [viaTool, viaSpawn, exact];
    stateDirs.push(...results.map(result => String(result.details.state_dir)));
    assert.deepEqual(results.map(result => result.details.run), ["review-0", "review-1", "nightly"]);
    assert.equal(viaTool.details.state_dir, join(paths.directory, "review-0"));
    await joinFixtureRunners(results.map(result => ({ path: join(String(result.details.state_dir), "result.json"),
      birth: bindFixtureBirth(capture.births, result.details.pid) })));
    assert.deepEqual(results.map(({ details }) => [details.launch_source, details.launch_correlation.tool_call_id]),
      [["tool", "tool-0"], ["spawn", "spawn-1"], ["tool", "tool-exact"]]);
    assert.ok(results.every(({ details }) => details.ownerId === ownerId && details.file_navigation.state === "available"));
    for (const { details } of results) {
      assert.equal(details.file_navigation.directory, details.state_dir);
      assert.equal(details.file_navigation.run_instance_id, details.run_instance_id);
    }
    const exactMetadata = join(exact.details.state_dir, "run.json"), before = await readFile(exactMetadata);
    const taken = /Run name run:nightly was already used in this session; choose another name or omit it\./u;
    await assert.rejects(tool.execute("tool-repeat", { run_id: "nightly" }, undefined, undefined, ctx), taken);
    await assert.rejects(createSpawnToolDefinition().execute("spawn-repeat", { as: "run:nightly", recipe: file }, undefined, undefined, ctx), taken);
    assert.equal(capture.births.length, 3);
    assert.deepEqual(await readFile(exactMetadata), before);
    accepted = true;
  } catch (error) { errors.push(error); }
  finally {
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (errors.length === 0 && accepted) try {
      for (const birth of capture.births) requireFreshFixtureAbsence(birth);
      for (const stateDir of stateDirs) await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) { errors.push(error); }
  }
  throwFixtureErrors(errors);
});

test("Runtime async Recipe tools expose optional run_id", () => {
  const definition = createRuntimeToolDefinition(
    {
      args: ["scope"],
      defaults: {},
      description: "Start review Run",
      recipe: { async: true, name: "review", template: "review {scope}" },
      name: "review_run",
      template: "review {scope}",
    },
    async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
  );
  const properties = definition.parameters.properties as Record<string, { type?: string }>;
  assert.deepEqual(definition.parameters.required, ["scope"]);
  assert.equal(properties.run_id.type, "string");
  assert.equal(definition.promptSnippet, "Start review Run");
});

test("Runtime sync delegated Recipe tools use the resolved contract without ambient Skill lookup", () => {
  const definition = createRuntimeToolDefinition(
    {
      args: ["path"],
      defaults: { path: "." },
      description: "Validate context",
      recipe: {
        args: ["path:path=."],
        defaults: { path: "." },
        name: "validate_context",
        template: "validate {path}",
      },
      name: "validate_context",
      template: "abcd-context/validate-context",
    },
    async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
  );
  assert.deepEqual(definition.parameters.required, []);
  assert.equal(definition.parameters.properties.run_id, undefined);
  assert.equal(definition.promptSnippet, "Validate context");
});

test("Runtime tool prompt snippets fall back without an authored description", () => {
  for (const description of [undefined, "", " \t\r\n "] as (string | undefined)[]) {
    const asyncRecipe = createRuntimeToolDefinition(
      {
        args: ["scope"],
        defaults: {},
        description: description as string,
        recipe: { async: true, name: "review", template: "review {scope}" },
        name: "review_run",
        template: "review {scope}",
      },
      async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
    );
    assert.equal(asyncRecipe.promptSnippet, "Start async template recipe: review");
    const syncRecipe = createRuntimeToolDefinition(
      {
        args: ["path"],
        defaults: { path: "." },
        description: description as string,
        recipe: { name: "validate_context", template: "validate {path}" },
        name: "validate_context",
        template: "abcd-context/validate-context",
      },
      async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
    );
    assert.equal(syncRecipe.promptSnippet, "Execute template recipe: validate_context");
    const command = createRuntimeToolDefinition(
      {
        args: ["file"],
        defaults: {},
        description: description as string,
        name: "literal_tool",
        template: "tool {file}",
      },
      async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
    );
    assert.equal(command.promptSnippet, "Execute command template: tool {file}");
  }
});

test("Runtime async tools persist inherited policy provenance", async (t) => {
  const definition = createRuntimeToolDefinition(
    {
      args: ["model", "thinking"],
      defaults: { model: "{current_model}", thinking: "{current_thinking}" },
      description: "Start policy Run",
      recipe: {
        async: true,
        args: ["model:string", "thinking:string"],
        defaults: { model: "{current_model}", thinking: "{current_thinking}" },
        name: "policy",
        template: `${JSON.stringify(process.execPath)} -e "console.log(process.argv[1], process.argv[2])" {model} {thinking}`,
      },
      name: "policy_run",
      template: "policy",
    },
    async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
  );
  const runId = `runtime-policy-${process.pid}-${Date.now()}`;
  const root = await mkdtemp(join(tmpdir(), "pa-policy-"));
  let stateDir = "";
  const capture = captureFixtureBirths(t); let accepted = false;
  const errors: unknown[] = [];
  try {
    const result = await definition.execute(
      "call-runtime-current-policy",
      { run_id: runId },
      undefined,
      undefined,
      {
        ...fixtureFlatLaunchContext(root, "runtime-policy-owner", process.cwd()),
        getThinkingLevel: () => "medium",
        model: { provider: "test-provider", id: "test-model" },
      },
    );
    stateDir = String(result.details.state_dir);
    const runMeta = JSON.parse(await readFile(join(stateDir, "run.json"), "utf8"));
    assert.deepEqual(runMeta.launch_correlation, {
      tool_call_id: "call-runtime-current-policy",
    });
    assert.equal(result.details.launch_kind, "tool");
    assert.equal(result.details.model_policy.model.source, "inherited");
    assert.equal(result.details.model_policy.thinking.source, "inherited");
    assert.equal(capture.births.length, 1); assert.equal(capture.births[0].pid, result.details.pid);
    await joinFixtureRunners([{ path: join(stateDir, "result.json"), birth: bindFixtureBirth(capture.births, result.details.pid) }]);
    assert.equal(JSON.parse(await readFile(join(stateDir, "result.json"), "utf8")).code, 0);
    assert.deepEqual(capture.births[0].close, { code: 0, signal: null }); accepted = true;
    assert.match(result.content[0].text, /^launch_kind: "tool"$/m);
  } catch (error) { errors.push(error); }
  finally {
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (errors.length === 0 && accepted) try {
      requireFreshFixtureAbsence(capture.births[0]);
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    } catch (error) { errors.push(error); }
  }
  throwFixtureErrors(errors);
});

test("Runtime tool definition exposes typed arg schemas", () => {
  const definition = createRuntimeToolDefinition(
    {
      argTypes: {
        dry_run: { kind: "bool" },
        mode: { kind: "enum", values: ["check", "fix"] },
        prompts: { kind: "array" },
        speed: { kind: "number" },
        request_timeout: { kind: "int" },
        state_dir: { kind: "path" },
      },
      args: [
        "file",
        "request_timeout",
        "speed",
        "dry_run",
        "mode",
        "prompts",
        "state_dir",
      ],
      defaults: { dry_run: "true", mode: "check" },
      description: "Run checker",
      name: "check_tool",
      template: "check {file} {request_timeout} {speed} {dry_run} {mode} {prompts} {state_dir}",
    },
    async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
  );
  const properties = definition.parameters.properties as Record<string, any>;
  assert.equal(properties.request_timeout.type, "integer");
  assert.equal(properties.speed.type, "number");
  assert.equal(properties.dry_run.type, "boolean");
  assert.deepEqual(properties.mode.enum, ["check", "fix"]);
  assert.equal(properties.prompts.type, "array");
  assert.equal(properties.state_dir, undefined);
  assert.deepEqual(definition.parameters.required, ["file", "request_timeout", "speed", "prompts"]);
});

test("Runtime tool argument errors include compact usage hints", async () => {
  const definition = createRuntimeToolDefinition(
    {
      argTypes: { mode: { kind: "enum", values: ["check", "fix"] } },
      args: ["file", "mode"],
      defaults: { mode: "check" },
      description: "Run checker",
      name: "check_tool",
      template: "check {file} {mode}",
    },
    async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
  );
  await assert.rejects(
    definition.execute("call", { file: "README.md", mode: "delete" }, undefined, undefined, { cwd: "/work" }),
    /Argument mode must be one of: check, fix[\s\S]*Expected call shape/,
  );
});

test("Runtime inline defaults remain optional", () => {
  const definition = createRuntimeToolDefinition(
    {
      args: ["text", "lang"],
      defaults: {},
      description: "Speak text",
      name: "speak",
      template: "speak --text {text} --lang {lang=ru}",
    },
    async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
  );
  assert.deepEqual(definition.parameters.required, ["text"]);
});

test("Runtime Recipe arg declaration defaults remain optional", () => {
  for (const async of [false, true]) {
    const definition = createRuntimeToolDefinition(
      {
        args: ["text", "lang"],
        defaults: {},
        description: "Speak text",
        name: async ? "speak_run" : "speak",
        recipe: {
          async,
          args: ["text", "lang=ru"],
          template: "speak --text {text} --lang {lang}",
        },
        storedArgs: ["text", "lang"],
        template: "speak.json",
      },
      async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
    );
    assert.deepEqual(definition.parameters.required, ["text"]);
  }
});

test("Runtime Recipe values follow caller then values then defaults then inline precedence", async () => {
  const seen: string[][] = [];
  const definition = createRuntimeToolDefinition(
    {
      argTypes: { mode: { kind: "enum", values: ["inline", "default", "bound", "caller"] } },
      args: ["mode"],
      defaults: { mode: "default" },
      description: "Resolve mode",
      name: "resolve_mode",
      recipe: {
        args: ["mode:enum(inline,default,bound,caller)=inline"],
        defaults: { mode: "default" },
        values: { mode: "bound" },
        template: "resolve {mode}",
      },
      storedArgs: ["mode:enum(inline,default,bound,caller)"],
      template: "resolve.json",
    },
    async (command, args) => {
      seen.push([command, ...args]);
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
  );
  await definition.execute("bound", {}, undefined, undefined, { cwd: "/work" });
  await definition.execute("caller", { mode: "caller" }, undefined, undefined, { cwd: "/work" });
  assert.deepEqual(seen.map((command) => command.at(-1)), ["bound", "caller"]);
});

test("Runtime async Recipe validates the selected bound enum value", async () => {
  const definition = createRuntimeToolDefinition(
    {
      argTypes: { mode: { kind: "enum", values: ["check", "fix"] } },
      args: ["mode"],
      defaults: { mode: "check" },
      description: "Resolve mode",
      name: "resolve_mode_run",
      recipe: {
        async: true,
        args: ["mode:enum(check,fix)=check"],
        values: { mode: "delete" },
        template: "resolve {mode}",
      },
      storedArgs: ["mode:enum(check,fix)"],
      template: "resolve.json",
    },
    async () => ({ stdout: "ok", stderr: "", code: 0, killed: false }),
  );
  await mkdir(getRunStateRoot(), { recursive: true });
  await assert.rejects(
    definition.execute("invalid", {}, undefined, undefined, { cwd: "/work" }),
    /Argument mode must be one of: check, fix/,
  );
});
