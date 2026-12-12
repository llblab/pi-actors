/**
 * Registration-truth journey regression.
 * Proves the 0.46.0 live-context disagreement remains closed.
 */

import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { RegisteredTool } from "../lib/config.ts";
import { createRecipeResolutionContext } from "../lib/recipes-context.ts";
import { executeRegisterTool } from "../lib/registry.ts";
import {
  createActiveSkillRecipeContext,
  readResolvedRecipeConfig,
} from "../lib/recipes-references.ts";
import {
  admitUserRecipe,
  discoverRecipeSources,
  toRegisteredTool,
} from "../lib/recipes-discovery.ts";
import {
  createAutoToolsRuntime,
  createRecipeToolReloadWatcher,
} from "../lib/runtime.ts";
import { createRuntimeToolDefinition } from "../lib/tools-local.ts";
import { createSpawnToolDefinition } from "../lib/tools-spawn.ts";
import { fixtureFlatLaunchContext } from "./fixtures/flat-launch.ts";
import { observeFixtureBirth, captureFixtureBirths, bindFixtureBirth, joinFixtureRunners, requireFreshFixtureAbsence, throwFixtureErrors, type FixtureBirth } from "./fixtures/runner-completion.ts";

test("Normalized foreign host collisions refuse registration, update and discovery without migrating saved Recipe identities", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-tool-names-"));
  const recipeRoot = join(root, "recipes"); await mkdir(recipeRoot);
  const host = new Map<string, { name: string; sourceInfo: { path: string } }>();
  let active: string[] = [];
  const runtime = createAutoToolsRuntime({ configPath: join(root, "config.json"), recipeRoot,
    exec: async () => { throw new Error("No command execution belongs to this admission test"); },
    getAllTools: () => [...host.values()], getActiveTools: () => active,
    setActiveTools: names => { active = names; }, reservedToolNames: new Set(["actors_inspect"]),
    registerTool: definition => { host.set(definition.name, { name: definition.name, sourceInfo: { path: "actors" } }); },
  });
  const ctx = { cwd: root, hasUI: false, ui: { notify() {} } };
  const deps = { configPath: join(root, "config.json"), recipeRoot,
    getRecipeResolutionContext: () => createRecipeResolutionContext("names", root, createActiveSkillRecipeContext([])),
    getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; },
    getTools: runtime.getTools, getToolNameBlocker: runtime.getToolNameBlocker,
    registerRuntimeTool: runtime.registerRuntimeTool, notify: runtime.notify,
    reservedToolNames: new Set<string>(),
  };
  const definition = JSON.stringify({ description: "Saved identity", template: "echo saved" });
  try {
    for (const [foreign, requested] of [["Audio-Transcribe", "audio_transcribe"], ["audio_transcribe", "Audio Transcribe"], ["x".repeat(65), "x".repeat(64)]]) {
      host.clear(); host.set(foreign, { name: foreign, sourceInfo: { path: "foreign-extension" } });
      assert.match(runtime.getToolNameBlocker(requested)!, /Host tool name collision/);
      for (const update of [false, true]) await assert.rejects(async () => executeRegisterTool({ name: requested, update,
        description: "Refused", template: "echo refused" }, ctx, deps), /Host tool name collision/);
      assert.deepEqual(await import("node:fs/promises").then(fs => fs.readdir(recipeRoot)), []);
      assert.deepEqual(active, []); assert.equal(host.size, 1);
    }
    host.clear(); host.set("Audio-Transcribe", { name: "Audio-Transcribe", sourceInfo: { path: "foreign-extension" } });
    const path = join(recipeRoot, "audio_transcribe.json"); await writeFile(path, definition);
    runtime.loadTools(ctx, deps.getRecipeResolutionContext());
    assert.equal(runtime.getTools().has("audio_transcribe"), false); assert.equal(runtime.getToolStatus("audio_transcribe"), undefined);
    assert.equal(await readFile(path, "utf8"), definition); assert.deepEqual(active, []);
    assert.match(runtime.getToolNameBlocker("Actors Inspect")!, /Reserved/);
    host.clear(); await writeFile(join(recipeRoot, "legacy.json"), definition);
    runtime.loadTools(ctx, deps.getRecipeResolutionContext());
    assert.equal(runtime.getToolStatus("legacy")?.callable_now, true);
    runtime.loadTools(ctx, deps.getRecipeResolutionContext()); // Owned registrations are not foreign collisions on reload.
    assert.equal(runtime.getToolStatus("legacy")?.callable_now, true);
    host.set("legacy", { name: "legacy", sourceInfo: { path: "replacement-extension" } });
    assert.match(runtime.getToolNameBlocker("legacy")!, /Host tool name collision/);
    assert.equal(runtime.getToolStatus("legacy"), undefined);
    assert.equal(await readFile(join(recipeRoot, "legacy.json"), "utf8"), definition);
    await assert.rejects(async () => executeRegisterTool({ name: "legacy", template: null }, ctx, deps), /Host tool name collision/);
    assert.equal(await readFile(join(recipeRoot, "legacy.json"), "utf8"), definition);
    await rm(join(recipeRoot, "legacy.json"));
    runtime.loadTools(ctx, deps.getRecipeResolutionContext());
    assert.equal((active as string[]).includes("legacy"), true, "Removing an old Recipe must not deactivate the foreign replacement");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Retained host declarations allow Recipe restoration after discovery loss but never foreign replacement", async () => {
  for (const loss of ["delete", "remove", "disable", "invalidate"] as const) {
    for (const replacement of ["owned", "foreign_exact", "foreign_normalized"] as const) {
      const root = await mkdtemp(join(tmpdir(), "pi-actors-tool-restoration-"));
      const recipeRoot = join(root, "recipes"); await mkdir(recipeRoot);
      const host = new Map<string, { name: string; sourceInfo: { path: string } }>();
      let active: string[] = [], registrations = 0;
      const runtime = createAutoToolsRuntime({ configPath: join(root, "config.json"), recipeRoot,
        exec: async () => { throw new Error("Restoration must not execute work"); },
        getAllTools: () => [...host.values()], getActiveTools: () => active,
        setActiveTools: names => { active = names; }, reservedToolNames: new Set(),
        registerTool: definition => {
          registrations++;
          host.set(definition.name, { name: definition.name, sourceInfo: { path: "actors" } });
        },
      });
      const ctx = { cwd: root, hasUI: false, ui: { notify() {} } };
      const deps = { configPath: join(root, "config.json"), recipeRoot,
        getRecipeResolutionContext: () => createRecipeResolutionContext("restoration", root, createActiveSkillRecipeContext([])),
        getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; },
        getTools: runtime.getTools, getToolNameBlocker: runtime.getToolNameBlocker,
        registerRuntimeTool: runtime.registerRuntimeTool, notify: runtime.notify,
        reservedToolNames: new Set<string>(),
      };
      const path = join(recipeRoot, "legacy.json");
      const saved = { description: "Saved logical identity", template: "echo saved" };
      const scan = () => runtime.loadTools(ctx, deps.getRecipeResolutionContext());
      try {
        await executeRegisterTool({ name: "legacy", ...saved }, ctx, deps);
        const bytes = await readFile(path, "utf8");
        assert.equal(runtime.getToolStatus("legacy")?.callable_now, true);
        if (loss === "delete") await executeRegisterTool({ name: "legacy", template: null }, ctx, deps);
        else if (loss === "remove") await rm(path);
        else await writeFile(path, loss === "disable" ? JSON.stringify({ ...saved, disabled: true }) : "{");
        scan(); scan();
        assert.equal(runtime.getToolStatus("legacy"), undefined, loss);
        assert.deepEqual(active, [], loss);
        assert.equal(host.has("legacy"), true, "Deactivation is not complete host unregister");
        assert.equal(runtime.getToolNameBlocker("legacy"), undefined, "Own inactive declaration retains provenance");
        if (replacement !== "owned") {
          host.clear();
          const name = replacement === "foreign_exact" ? "legacy" : "Legacy";
          host.set(name, { name, sourceInfo: { path: "foreign-extension" } });
          assert.match(runtime.getToolNameBlocker("legacy")!, /Host tool name collision/);
          for (const update of [false, true]) await assert.rejects(
            executeRegisterTool({ name: "legacy", update, ...saved }, ctx, deps), /Host tool name collision/);
        }
        if (loss === "delete" && replacement === "owned") {
          await executeRegisterTool({ name: "legacy", ...saved }, ctx, deps);
        } else await writeFile(path, bytes);
        scan(); scan();
        assert.equal(await readFile(path, "utf8"), bytes, "Saved name and definition remain exact");
        if (replacement === "owned") {
          assert.equal(registrations, 2, "Restoration refreshes the declaration once");
          assert.equal(runtime.getToolStatus("legacy")?.activation, "current_session");
          assert.equal(runtime.getToolStatus("legacy")?.callable_now, true);
          assert.deepEqual(active, ["legacy"]);
          active = [];
          assert.equal(runtime.getToolStatus("legacy")?.callable_now, false, "Ownership is not activation proof");
        } else {
          assert.equal(registrations, 1, "Foreign replacement must not be overwritten");
          assert.equal(runtime.getToolStatus("legacy"), undefined);
          assert.equal(runtime.getTools().has("legacy"), false);
          assert.deepEqual(active, [], "Inactive foreign declarations still block restoration");
          const foreign = [...host.keys()][0]; active = [foreign];
          await rm(path); scan();
          assert.deepEqual(active, [foreign], "Discovery loss must not deactivate a foreign replacement");
        }
      } finally { await rm(root, { recursive: true, force: true }); }
    }
  }
});

test("Retained tool closures refuse stale bindings before command, launch or Notify dispatch", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-retained-tool-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const recipeRoot = join(root, "recipes"), source = join(root, "publisher");
  await mkdir(recipeRoot);
  await mkdir(join(source, "recipes"), { recursive: true });
  const path = join(recipeRoot, "check.json");
  const component = join(source, "recipes", "check.json");
  const host = new Map<string, any>();
  const calls: string[] = [];
  let active: string[] = [], snapshots = 0;
  const runtime = createAutoToolsRuntime({
    configPath: join(root, "config.json"), recipeRoot, reservedToolNames: new Set(),
    getAllTools: () => { snapshots++; return [...host.values()]; }, getActiveTools: () => active,
    setActiveTools: names => { active = names; },
    registerTool: definition => host.set(definition.name, { ...definition, sourceInfo: { path: "actors" } }),
    exec: async command => { calls.push(command); return { stdout: "ok", stderr: "", code: 0, killed: false }; },
  });
  const skills = [{ name: "publisher", baseDir: source }];
  const context = (sources = skills) => createRecipeResolutionContext("retained", root, createActiveSkillRecipeContext(sources));
  const ctx = { cwd: root, hasUI: false, ui: { notify() {} }, recipeResolutionContext: context(),
    requestSelfPrompt() { calls.push("notify"); }, launchRun() { calls.push("launch"); } };
  const load = () => runtime.loadTools(ctx, ctx.recipeResolutionContext);
  const invoke = (tool: any) => tool.execute("retained", Object.hasOwn(tool.parameters.properties, "prompt") ? { prompt: "probe" } : {}, undefined, undefined, ctx);
  const saved = JSON.stringify({ template: "publisher/check" });
  await writeFile(component, JSON.stringify({ template: "first" }));
  await writeFile(path, saved);
  load();
  const first = host.get("check");
  snapshots = 0;
  load();
  const scanReads = snapshots;
  snapshots = 0;
  assert.equal(first, host.get("check"), "a stable scan must not re-register");
  await invoke(first);
  const callReads = snapshots;
  snapshots = 0;
  assert.equal(runtime.getToolStatus("check")?.callable_now, true);
  assert.deepEqual([scanReads, callReads, snapshots], [1, 1, 1], "one host inventory per stable scan, call and status");
  await writeFile(path, JSON.stringify({ template: "publisher/check", disabled: true }));
  await assert.rejects(invoke(first), /disabled|inactive|changed/i, "before the watcher scan");
  await writeFile(path, saved);
  await writeFile(component, JSON.stringify({ template: "second" }));
  await assert.rejects(invoke(first), /changed|stale/i, "changed dependency before the scan");
  load();
  const second = host.get("check");
  await assert.rejects(invoke(first), /changed|stale/i);
  await invoke(second);
  active = [];
  await assert.rejects(invoke(second), /inactive|stale/i);
  for (const unavailable of [[], [...skills, { name: "publisher", baseDir: join(root, "shadow") }]]) {
    ctx.recipeResolutionContext = context(unavailable);
    load();
    assert.ok(!active.includes("check"));
    await assert.rejects(invoke(second), /inactive|stale/i);
    ctx.recipeResolutionContext = context();
    load();
    await assert.rejects(invoke(second), /stale/i, "an older handle cannot revive with the same fingerprint");
  }
  await invoke(host.get("check"));
  for (const raw of [{ template: { native: "notify" } }, { async: true, template: "launch" }]) {
    await writeFile(path, JSON.stringify(raw));
    load();
    const old = host.get("check");
    await writeFile(path, JSON.stringify({ template: "different" }));
    await assert.rejects(invoke(old), /changed|stale/i);
    load();
    await assert.rejects(invoke(old), /changed|stale/i);
  }
  const beforeDisable = host.get("check");
  const mutation = { ...ctx, recipeResolutionContext: context() };
  const registry = { configPath: join(root, "config.json"), recipeRoot, reservedToolNames: new Set<string>(),
    getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; },
    getToolNameBlocker: runtime.getToolNameBlocker, getTools: runtime.getTools, registerRuntimeTool: runtime.registerRuntimeTool,
    notify() {} };
  const toggle = (disabled: boolean) => executeRegisterTool({ name: "check", update: true, disabled }, mutation, registry);
  await toggle(true);
  await assert.rejects(invoke(beforeDisable), /disabled|inactive|stale/i);
  await toggle(false);
  await assert.rejects(invoke(beforeDisable), /stale/i, "immediate re-enable without a scan must not revive the old handler");
  const last = host.get("check");
  host.set("check", { name: "check", sourceInfo: { path: "foreign" } });
  await assert.rejects(invoke(last), /inactive|stale|collision/i);
  assert.deepEqual(calls, ["first", "second", "second"]);
});

test("Registration, status and host schema agree on free inputs with inferred, explicit and mixed defaults", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-inputs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, "config.json"), recipeRoot = join(root, "recipes");
  const ctx = { cwd: root, hasUI: false, ui: { notify() {} },
    recipeResolutionContext: createRecipeResolutionContext("free-args", root, createActiveSkillRecipeContext([])) };
  let active: string[] = [];
  const host = new Map<string, any>();
  const calls: string[][] = [];
  const ports = { configPath, recipeRoot, reservedToolNames: new Set<string>(),
    getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; } };
  const runtime = createAutoToolsRuntime({
    ...ports, getAllTools: () => [...host.values()],
    registerTool: definition => host.set(definition.name, definition),
    exec: async (_command, args) => {
      calls.push(args);
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    },
  });
  const deps = { ...ports, getTools: runtime.getTools, registerRuntimeTool: runtime.registerRuntimeTool,
    getToolNameBlocker: runtime.getToolNameBlocker, notify: runtime.notify };
  for (const [name, source, required, optional] of [
    ["inline", { template: "echo {file} {lang=ru}" }, ["file"], ["lang"]],
    ["explicit", { template: "echo {file} {lang}", args: "file,lang=ru" }, ["file"], ["lang"]],
    ["mixed", { template: ["echo {lang=ru}", "echo {lang} {file}"] }, ["lang", "file"], []],
    ["detached", { async: true, template: "echo {file} {lang=ru}" }, ["file"], ["lang", "run_id", "transport_context"]],
  ] as const) {
    const registered = await executeRegisterTool({ name, description: "Input projection", ...source }, ctx, deps);
    assert.equal(registered.details.callable_now, true);
    for (const receipt of [registered.details, runtime.getToolStatus(name)]) {
      assert.deepEqual(receipt?.required_args, required, name);
      assert.deepEqual(receipt?.optional_args, optional, name);
    }
    const schema = host.get(name).parameters;
    assert.deepEqual(schema.required, required, name);
    assert.deepEqual(Object.keys(schema.properties).filter(key => !schema.required.includes(key)), optional, name);
  }
  runtime.loadTools(ctx, ctx.recipeResolutionContext);
  assert.deepEqual(runtime.getToolStatus("inline")?.optional_args, ["lang"]);
  await host.get("inline").execute("no-lang", { file: "doc" }, undefined, undefined, ctx);
  await host.get("inline").execute("override", { file: "doc", lang: "fr" }, undefined, undefined, ctx);
  assert.deepEqual(calls, [["doc", "ru"], ["doc", "fr"]]);
  assert.deepEqual(JSON.parse(await readFile(join(recipeRoot, "inline.json"), "utf8")),
    { description: "Input projection", template: "echo {file} {lang=ru}" });
});

test("Read-only tail bindings distinguish caller fallbacks from private import inputs", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-tail-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skills = createActiveSkillRecipeContext([{ name: "actors", baseDir: join(process.cwd(), "skills/actors") }]);
  const ctx = { cwd: root, recipeResolutionContext: createRecipeResolutionContext("tail", root, skills) };
  const query = "actors/jsonl-tail", file = "events.jsonl";
  for (const [name, recipe, free] of [
    ["fallback", { template: query, defaults: { file } }, true],
    ["value", { template: query, values: { file } }, true],
    ["imported", { args: ["lines:int"], imports: { log: { from: query, values: { file } } },
      template: [{ name: "log" }] }, false],
  ] as const) {
    const path = join(root, name + ".json");
    await writeFile(path, JSON.stringify(recipe));
    const { tool, diagnostics } = admitUserRecipe(path, ctx.recipeResolutionContext);
    assert.ok(tool, diagnostics.join("; "));
    const calls: string[][] = [];
    const definition = createRuntimeToolDefinition(tool, async (command, args) => {
      calls.push([command, ...args]);
      return { stdout: "ok", stderr: "", code: 0, killed: false };
    });
    const invoke = (input: object) => definition.execute(name, input, undefined, undefined, ctx);
    assert.deepEqual(Object.keys(definition.parameters.properties), free ? ["file", "lines"] : ["lines"]);
    assert.deepEqual(definition.parameters.required, free ? [] : ["lines"]);
    assert.equal(definition.parameters.additionalProperties, false);
    await invoke({ lines: 3 });
    assert.deepEqual(calls, [["tail", "-n", "3", file]]);
    const override = { lines: 3, file: "other.jsonl" };
    if (free) {
      await invoke(override);
      assert.deepEqual(calls[1], ["tail", "-n", "3", override.file]);
    } else {
      await assert.rejects(invoke(override), /Unexpected tool input/);
      await assert.rejects(invoke({}), /Missing/);
    }
    await assert.rejects(invoke({ lines: 3, extra: "unused" }), /Unexpected tool input/);
    assert.equal(calls.length, free ? 2 : 1);
    if (!free) {
      let launches = 0;
      const detached = createRuntimeToolDefinition({ ...tool, recipe: { ...tool.recipe!, async: true } },
        async () => { throw new Error("unexpected inline execution"); });
      assert.deepEqual(Object.keys(detached.parameters.properties), ["lines", "run_id", "transport_context"]);
      await assert.rejects(detached.execute(name, override, undefined, undefined, { ...ctx,
        launchRun() { launches++; throw new Error("unexpected launch"); } }), /Unexpected tool input/);
      assert.equal(launches, 0);
    }
  }
});

test("Published role and project wrappers expose no internal bindings or placeholder types", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-role-schema-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const skills = createActiveSkillRecipeContext(["actors", "swarm", "project-work"].map(name =>
    ({ name, baseDir: join(process.cwd(), "skills", name) })));
  const ctx = createRecipeResolutionContext("role-schemas", root, skills);
  for (const [source, expected] of [
    ["swarm/quorum-review", ["prompt"]], ["swarm/subagent-preflight", []],
    ["swarm/lens-review", ["scope"]], ["project-work/release-readiness", ["version"]],
    ["project-work/repo-health", []],
  ] as const) {
    const admitted = admitUserRecipe(join(root, "workflow.json"), ctx, { template: source });
    assert.ok(admitted.tool, admitted.diagnostics.join("; "));
    const tool = admitted.tool;
    assert.deepEqual(tool.args.filter(key => !Object.hasOwn(tool.defaults, key)), expected, source);
    assert.ok(!tool.args.includes("no_tools"));
    if (source === "swarm/quorum-review") {
      assert.deepEqual(JSON.parse(tool.defaults.profiles), []);
      assert.deepEqual(tool.argTypes?.profiles, { kind: "array" });
    }
  }
});

const playerRecipe = {
  async: true,
  description: "Control local music.",
  args: [
    "command:enum(play,pause,status)",
    "source:path",
    "loop:bool",
    "volume:int",
    "state_dir:path",
  ],
  defaults: { command: "play", loop: "true", volume: "70" },
  control: ["play", { action: "pause", input: "none" }, "status"],
  template: `${JSON.stringify(process.execPath)} -e "console.log(process.argv.slice(1).join(' '))" {skill_dir} {command} {source} {loop} {volume} {state_dir}`,
};

async function writeSkillRecipe(
  skillsRoot: string,
  skill: string,
  stem: string,
  recipe: Record<string, unknown>,
): Promise<string> {
  const skillDir = join(skillsRoot, skill);
  const recipesDir = join(skillDir, "recipes");
  await mkdir(recipesDir, { recursive: true });
  await writeFile(join(skillDir, "SKILL.md"), `---\nname: ${skill}\n---\n`);
  await writeFile(join(recipesDir, `${stem}.json`), JSON.stringify(recipe));
  return skillDir;
}

test("0.46.1 registration truth journey closes the live Skill-wrapper contradiction", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-registration-truth-"));
  const errors: unknown[] = [];
  const capture = captureFixtureBirths(t);
  const joins: { birth: FixtureBirth; path: string }[] = [];
  const runId = `registration-truth-${process.pid}-${Date.now()}`;
  const wrapperRunId = `${runId}-wrapper`;
  const toolRunId = `${runId}-tool`;
  /** Session-scoped directories come from the launch itself; a test must not re-derive the layout. */
  const launchDirs: string[] = [];
  let dispatchEntered = false, cleanupProven = false;
  try {
    const skillsRoot = join(root, "skills");
    const recipeRoot = join(root, "user-recipes");
    const mediaDir = await writeSkillRecipe(
      skillsRoot,
      "music-player",
      "playback",
      playerRecipe,
    );
    const staleDir = await writeSkillRecipe(skillsRoot, "stale", "broken", {
      name: "removed-identity",
      template: "echo broken",
    });
    const skillContext = createActiveSkillRecipeContext([
      { name: "music-player", baseDir: mediaDir },
      { name: "stale", baseDir: staleDir },
    ]);
    const qa = spawnSync(
      process.execPath,
      [
        join(process.cwd(), "skills", "actors", "scripts", "validate-recipe.mjs"),
        join(mediaDir, "recipes", "playback.json"),
        "--summary",
      ],
      { encoding: "utf8" },
    );
    assert.equal(qa.status, 0, qa.stderr || qa.stdout);

    const recipeResolutionContext = createRecipeResolutionContext(
      "registration-truth-session",
      root,
      skillContext,
    );
    const launch = { ...fixtureFlatLaunchContext(join(root, "runs-flat"), "registration-truth-session", root), recipeResolutionContext };
    dispatchEntered = true;
    const spawnResult = await createSpawnToolDefinition().execute(
      "registration-truth-spawn",
      {
        as: `run:${runId}`,
        recipe: "music-player/playback",
        values: { source: "fixture-library" },
      },
      undefined,
      undefined,
      launch,
    );
    launchDirs.push(String(spawnResult.details.state_dir));
    joins.push({ birth: bindFixtureBirth(capture.births, spawnResult.details.pid), path: join(String(spawnResult.details.state_dir), "result.json") });
    assert.equal(spawnResult.details.recipe_file, join(mediaDir, "recipes", "playback.json"));
    const tools = new Map<string, RegisteredTool>();
    const registered: RegisteredTool[] = [];
    const registration = await executeRegisterTool(
      {
        defaults: { source: "~/Music/1MIX" },
        from: "music-player/playback",
        name: "music_player",
      },
      {},
      {
        configPath: join(root, "registry.json"),
        recipeRoot,
        getActiveTools: () => [],
        getToolNameBlocker: () => undefined,
        getTools: () => tools,
        getRecipeResolutionContext: () => recipeResolutionContext,
        notify: () => undefined,
        registerRuntimeTool: (tool) => {
          registered.push(tool);
          return {
            active_tool: true,
            activation: "current_session",
            callable_now: true,
            host_registered: true,
          };
        },
        reservedToolNames: new Set(),
        setActiveTools: () => undefined,
      },
    );
    assert.deepEqual(registration.details.args, [
      "command",
      "source",
      "loop",
      "volume",
    ]);
    assert.deepEqual(
      {
        active_tool: registration.details.active_tool,
        activation: registration.details.activation,
        callable_now: registration.details.callable_now,
        host_registered: registration.details.host_registered,
        persisted: registration.details.persisted,
        registry_active: registration.details.registry_active,
        resolved: registration.details.resolved,
        validated: registration.details.validated,
      },
      {
        active_tool: true,
        activation: "current_session",
        callable_now: true,
        host_registered: true,
        persisted: true,
        registry_active: true,
        resolved: true,
        validated: true,
      },
    );
    assert.equal(registration.details.source, "music-player/playback");
    assert.equal(registration.details.activation_boundary, "current_session");
    assert.deepEqual(registration.details.required_args, []);
    assert.deepEqual(registration.details.optional_args, [
      "command",
      "source",
      "loop",
      "volume",
      "run_id",
      "transport_context",
    ]);
    assert.deepEqual(registration.details.next_actions, [
      "If execution was requested, call tool music_player.",
    ]);
    assert.equal("config" in registration.details, false);
    assert.equal("template" in registration.details, false);
    const wrapperPath = join(recipeRoot, "music_player.json");
    const authoredWrapper = JSON.parse(await readFile(wrapperPath, "utf8"));
    assert.equal(authoredWrapper.template, "music-player/playback");
    assert.equal(authoredWrapper.description, undefined);
    assert.equal(authoredWrapper.async, undefined);
    assert.equal(authoredWrapper.args, undefined);
    assert.deepEqual(authoredWrapper.defaults, {
      source: "~/Music/1MIX",
    });
    const candidateAdmission = admitUserRecipe(
      wrapperPath,
      recipeResolutionContext,
      authoredWrapper,
    );
    const persistedAdmission = admitUserRecipe(
      wrapperPath,
      recipeResolutionContext,
    );
    assert.equal(candidateAdmission.validated, true);
    assert.deepEqual(candidateAdmission.tool, persistedAdmission.tool);

    const effective = readResolvedRecipeConfig(wrapperPath, [], { skillContext });
    assert.equal(effective?.async, true);
    assert.deepEqual(effective?.args, playerRecipe.args);
    assert.deepEqual(effective?.control, ["play", "pause", "status"]);

    const discovered = discoverRecipeSources([
      {
        root: recipeRoot,
        defaultTool: true,
        userRegistry: true,
        resolutionContext: recipeResolutionContext,
      },
    ]);
    const discoveredWrapper = discovered.active.get("music_player")!;
    const discoveredTool = toRegisteredTool(discoveredWrapper)!;
    assert.equal(discoveredWrapper.invalid, false);
    assert.equal(discoveredTool.description, playerRecipe.description);
    assert.deepEqual(discoveredTool.args, registration.details.args);
    assert.deepEqual(discoveredTool.argTypes, registered[0].argTypes);
    assert.equal(discoveredTool.recipe?.async, true);
    assert.deepEqual(discoveredTool.recipe?.control, effective?.control);
    const toolDefinition = createRuntimeToolDefinition(
      discoveredTool,
      async () => ({ code: 0, killed: false, stderr: "", stdout: "" }),
    );
    const properties = toolDefinition.parameters.properties as Record<
      string,
      Record<string, unknown>
    >;
    assert.deepEqual(Object.keys(properties).sort(), [
      "command",
      "loop",
      "run_id",
      "source",
      "transport_context",
      "volume",
    ]);
    assert.deepEqual(properties.command.enum, ["play", "pause", "status"]);
    assert.equal(properties.source.type, "string");
    assert.equal(properties.loop.type, "boolean");
    assert.equal(properties.volume.type, "integer");
    assert.equal(properties.state_dir, undefined);
    assert.equal(properties.skill_dir, undefined);
    const wrapperSpawn = await createSpawnToolDefinition().execute(
      "registration-truth-wrapper-spawn",
      {
        as: `run:${wrapperRunId}`,
        recipe: wrapperPath,
        values: { command: "status" },
      },
      undefined,
      undefined,
      launch,
    );
    launchDirs.push(String(wrapperSpawn.details.state_dir));
    joins.push({ birth: bindFixtureBirth(capture.births, wrapperSpawn.details.pid), path: join(String(wrapperSpawn.details.state_dir), "result.json") });
    const toolInvocation = await toolDefinition.execute(
      "registration-truth-tool-call",
      { command: "status", run_id: toolRunId },
      undefined,
      undefined,
      launch,
    );
    launchDirs.push(String(toolInvocation.details.state_dir));
    joins.push({ birth: bindFixtureBirth(capture.births, toolInvocation.details.pid), path: join(String(toolInvocation.details.state_dir), "result.json") });
    assert.equal(capture.births.length, 3);
    assert.equal(new Set(joins.map(({ birth }) => birth)).size, 3);
    assert.equal(wrapperSpawn.details.launch_kind, "spawn");
    assert.equal(toolInvocation.details.launch_kind, "tool");
    for (const dir of launchDirs) {
      const captured = JSON.parse(await readFile(join(dir, "run.json"), "utf8"));
      assert.deepEqual(captured.control, ["play", "pause", "status"]);
      assert.deepEqual(captured.control_inputs, { pause: "none" });
    }
    await assert.rejects(
      executeRegisterTool(
        {
          from: "missing/task",
          name: "missing_tool",
        },
        { recipeResolutionContext },
        {
          configPath: join(root, "registry.json"),
          recipeRoot,
          getActiveTools: () => [],
          getToolNameBlocker: () => undefined,
          getTools: () => tools,
          notify: () => undefined,
          registerRuntimeTool: (tool) => {
            registered.push(tool);
          },
          reservedToolNames: new Set(),
          setActiveTools: () => undefined,
        },
      ),
      /missing\/task.*validation failed.*diagnostics_summary: "Active Skill Recipe not found: missing\/task.*active_skills_summary: "music-player, stale"/s,
    );
    await assert.rejects(
      readFile(join(recipeRoot, "missing_tool.json"), "utf8"),
    );

    assert.equal(
      readResolvedRecipeConfig(join(mediaDir, "recipes", "playback.json"), [], {
        skillContext,
      })?.async,
      true,
    );
    assert.equal(registered.length, 1);
  } catch (error) { errors.push(error); }
  finally {
    // Birth-time listeners record close during the independent journey. All joins
    // now share one deliberately amended 10s acceptance-phase watchdog.
    try { await joinFixtureRunners(joins); cleanupProven = joins.length === 3; } catch (error) { errors.push(error); }
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (errors.length === 0 && (!dispatchEntered || cleanupProven)) {
      try {
        for (const [index, { birth }] of joins.entries()) {
          requireFreshFixtureAbsence(birth);
          await rm(launchDirs[index]!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
        for (const { birth } of joins) requireFreshFixtureAbsence(birth);
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch (error) { errors.push(error); }
    }
  }
  throwFixtureErrors(errors);
});

test("Synthetic registration joins preserve launch-order causes, falsy originals and restoration after failure", async (t) => {
  const originalSpawn = childProcess.spawn;
  const fake = t.mock.method(childProcess, "spawn", () => Object.assign(new EventEmitter(), { pid: 321 }) as unknown as childProcess.ChildProcess);
  syncBuiltinESMExports();
  const capture = captureFixtureBirths(t);
  const later = new Error("third result invalid"), restoration = new Error("restoration fault");
  const causes: unknown[] = [undefined, 0, later];
  const children = causes.map((_, index) => Object.assign(new EventEmitter(), { pid: 100 + index }));
  const entries = children.map((child, index) => ({ birth: observeFixtureBirth(child), path: String(index) }));
  let expire!: () => void, timers = 0, canceled = 0, retained = true;
  const joined = joinFixtureRunners(entries, {
    async read(path) { throw causes[Number(path)]; },
    liveness: () => "dead",
    watchdog(callback, ms) { timers++; assert.equal(ms, 10_000); expire = callback; return () => { canceled++; }; },
  });
  const errors: unknown[] = [false]; // A falsy original launch/assertion rejection is still primary.
  try {
    // Driver-spawned runners only: exclude unrelated children from capture.
    childProcess.spawn(process.execPath, ["unrelated.mjs"]);
    childProcess.spawn(process.execPath, ["async-runner.mjs"]);
    assert.equal(capture.births.length, 1);
    children[2].emit("close", 0, null); children[0].emit("close", 0, null);
    children[1].emit("close", 0, null);
    try { await joined; retained = false; } catch (error) {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, causes);
      assert.equal(error.cause, undefined);
      errors.push(error);
    }
  } finally {
    try { capture.restore(); } finally { fake.mock.restore(); syncBuiltinESMExports(); }
  }
  assert.equal(childProcess.spawn, originalSpawn);
  assert.equal(timers, 1); assert.equal(canceled, 1); assert.equal(retained, true);
  assert.equal(typeof expire, "function");
  errors.push(restoration);
  try { throwFixtureErrors(errors); assert.fail("must reject"); } catch (error) {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors[0], false); assert.equal(error.errors[2], restoration);
    assert.equal(error.cause, false);
    assert.equal(Object.getOwnPropertyDescriptor(error, "errors")?.enumerable, false);
    assert.equal(Object.getOwnPropertyDescriptor(error, "cause")?.enumerable, false);
  }
  let timeout!: () => void, reads = 0;
  const pending = children.map((_, index) => {
    const child = Object.assign(new EventEmitter(), { pid: 200 + index });
    return { birth: observeFixtureBirth(child), path: String(index) };
  });
  const expired = joinFixtureRunners(pending, {
    async read() { reads++; return '{"code":0}'; }, liveness: () => "dead",
    watchdog(callback, ms) { assert.equal(ms, 10_000); timeout = callback; return () => { throw restoration; }; },
  });
  timeout();
  try { await expired; assert.fail("must retain timed-out roots"); } catch (error) {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors.length, 4);
    assert.equal(error.errors[3], restoration);
    for (const cause of error.errors.slice(0, 3)) assert.match(cause.message, /watchdog expired/);
  }
  assert.equal(reads, 0); assert.ok(pending.every(({ birth }) => birth.close === undefined));
  for (const original of [undefined, null, false, 0, later]) {
    let caught = false;
    try { throwFixtureErrors([original]); } catch (error) { caught = true; assert.equal(error, original); }
    assert.equal(caught, true);
  }
});

test("registration truth rejects inactive, malformed, mistyped, and ambiguous wrappers", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-registration-negative-"));
  try {
    const firstMedia = await writeSkillRecipe(
      join(root, "first-skills"),
      "music-player",
      "playback",
      playerRecipe,
    );
    const secondMedia = await writeSkillRecipe(
      join(root, "second-skills"),
      "music-player",
      "playback",
      playerRecipe,
    );
    const wrapperPath = join(root, "recipes", "music_player.json");
    const wrapper = {
      description: "Music wrapper",
      template: "music-player/playback",
    };
    const inactive = admitUserRecipe(
      wrapperPath,
      createRecipeResolutionContext(
        "inactive-session",
        root,
        createActiveSkillRecipeContext([]),
      ),
      wrapper,
    );
    assert.equal(inactive.validated, false);
    assert.match(
      inactive.diagnostics[0],
      /Active Skill Recipe not found: music-player\/playback.*Owning Skill "music-player" is not active.*Activate Skill music-player\./s,
    );

    const liveContext = createRecipeResolutionContext(
      "live-session",
      root,
      createActiveSkillRecipeContext([{ name: "music-player", baseDir: firstMedia }]),
    );
    const malformed = admitUserRecipe(wrapperPath, liveContext, {
      description: "Malformed wrapper",
      template: 42,
    });
    assert.equal(malformed.validated, false);
    assert.match(malformed.diagnostics[0], /template/i);
    const mistyped = admitUserRecipe(wrapperPath, liveContext, {
      description: "Mistyped wrapper",
      defaults: { volume: "loud" },
      template: "music-player/playback",
    });
    assert.equal(mistyped.validated, false);
    assert.match(mistyped.diagnostics[0], /volume.*integer/i);

    const ambiguous = admitUserRecipe(
      wrapperPath,
      createRecipeResolutionContext(
        "ambiguous-session",
        root,
        createActiveSkillRecipeContext([
          { name: "music-player", baseDir: firstMedia },
          { name: "music-player", baseDir: secondMedia },
        ]),
      ),
      wrapper,
    );
    assert.equal(ambiguous.validated, false);
    assert.match(
      ambiguous.diagnostics[0],
      /Duplicate active Skill identity music-player \(2 active definitions\).*Keep one active definition/s,
    );
    assert.doesNotMatch(ambiguous.diagnostics[0], new RegExp(root));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test(
  "registration truth watcher admits a repaired delegated wrapper",
  {
    skip:
      process.platform === "win32"
        ? "Node's Windows fs watcher asserts when its watched directory is removed"
        : process.platform === "darwin"
          ? "macOS fs watcher delivery is nondeterministic"
          : false,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-actors-registration-watch-"));
    const recipeRoot = join(root, "recipes");
    let watcher: ReturnType<typeof createRecipeToolReloadWatcher> | undefined;
    try {
      const mediaDir = await writeSkillRecipe(
        join(root, "skills"),
        "music-player",
        "playback",
        playerRecipe,
      );
      await mkdir(recipeRoot, { recursive: true });
      const wrapperPath = join(recipeRoot, "music_player.json");
      await writeFile(
        wrapperPath,
        JSON.stringify({
          description: "Broken wrapper",
          name: "removed-identity",
          template: "music-player/playback",
        }),
      );
      const resolutionContext = createRecipeResolutionContext(
        "watch-session",
        root,
        createActiveSkillRecipeContext([{ name: "music-player", baseDir: mediaDir }]),
      );
      const definitions = new Map<string, { name: string }>();
      let activeTools: string[] = [];
      const runtime = createAutoToolsRuntime({
        configPath: join(root, "registry.json"),
        exec: async () => ({ code: 0, killed: false, stderr: "", stdout: "" }),
        getActiveTools: () => activeTools,
        getAllTools: () => [...definitions.values()],
        recipeRoot,
        registerTool: (definition) => definitions.set(definition.name, definition),
        reservedToolNames: new Set(),
        setActiveTools: (names) => {
          activeTools = names;
        },
      });
      const ctx = { hasUI: false, ui: { notify() {} } };
      runtime.loadTools(ctx, resolutionContext);
      assert.equal(runtime.getTools().has("music_player"), false);
      watcher = createRecipeToolReloadWatcher(runtime, {
        getResolutionContext: () => resolutionContext,
        recipeRoot,
      });
      watcher.watch(ctx);
      await writeFile(
        wrapperPath,
        JSON.stringify({
          description: "Repaired wrapper",
          defaults: { source: "~/Music/1MIX" },
          template: "music-player/playback",
        }),
      );
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (runtime.getTools().has("music_player")) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(runtime.getTools().has("music_player"), true);
      assert.equal(runtime.getToolStatus("music_player")?.callable_now, true);
      assert.equal(runtime.getStatus().resolution_generation, resolutionContext.generation);
    } finally {
      watcher?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  },
);
