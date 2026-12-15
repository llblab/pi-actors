import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";

import type { CommandTemplateExecResult } from "../lib/command-templates.ts";
import { getRunStatus } from "../lib/async-runs.ts";
import { readNamedDirectRunSummary } from "../lib/inspector.ts";
import { directRunSessionPaths } from "../lib/paths.ts";
import {
  createRecipeResolutionContext,
} from "../lib/recipes-context.ts";
import {
  createActiveSkillRecipeContext,
} from "../lib/recipes-references.ts";
import { readDirectRunDisplayInventory } from "../lib/runs-index.ts";
import { isDirectRunName } from "../lib/runs-naming.ts";
import { executeRegisterTool } from "../lib/registry.ts";
import { createAutoToolsRuntime } from "../lib/runtime.ts";
import { createInspectToolDefinition } from "../lib/tools-inspect.ts";
import { createControlToolDefinition } from "../lib/tools-message.ts";
import { createSpawnToolDefinition } from "../lib/tools-spawn.ts";
import { fixtureFlatLaunchContext } from "./fixtures/flat-launch.ts";
import { bindFixtureBirth, captureFixtureBirths, joinFixtureRunners, requireFreshFixtureAbsence, throwFixtureErrors, type FixtureBirth } from "./fixtures/runner-completion.ts";

const exec = async (): Promise<CommandTemplateExecResult> => ({
  code: 0,
  killed: false,
  stderr: "",
  stdout: "ok",
});

async function journeyFixture() {
  const root = await mkdtemp(join(tmpdir(), "pi-actors-agent-journey-"));
  const media = join(root, "skills", "music-player");
  const stale = join(root, "skills", "stale");
  const recipeRoot = join(root, "recipes");
  await mkdir(join(media, "recipes"), { recursive: true });
  await mkdir(join(stale, "recipes"), { recursive: true });
  await mkdir(recipeRoot, { recursive: true });
  await writeFile(join(media, "SKILL.md"), "---\nname: music-player\ndescription: Use for media.\n---\n");
  await writeFile(join(stale, "SKILL.md"), "---\nname: stale\ndescription: Stale fixture.\n---\n");
  await writeFile(
    join(media, "recipes", "playback.json"),
    JSON.stringify({
      async: true,
      args: [
        "command:enum(play,status)",
        "source:path",
        "state_dir:path",
      ],
      control: ["play", "status"],
      defaults: { command: "play" },
      description: "Maintained media player fixture.",
      template: `${process.execPath} -e "console.log('media-ready')"`,
    }),
  );
  const stalePath = join(stale, "recipes", "broken.json");
  await writeFile(
    stalePath,
    JSON.stringify({ name: "removed", template: "echo stale" }),
  );
  const skillContext = createActiveSkillRecipeContext([
    { name: "music-player", baseDir: media },
    { name: "stale", baseDir: stale },
  ]);
  return {
    context: createRecipeResolutionContext("agent-journey", root, skillContext),
    media,
    recipeRoot,
    root,
    skillContext,
    stalePath,
  };
}

test("Agent Journeys A-D preserve one-off, persistent, degraded, and unavailable paths", async t => {
  const fixture = await journeyFixture();
  const oneOffRun = `journey-one-off-${process.pid}-${Date.now()}`;
  const toolRun = `journey-tool-${process.pid}-${Date.now()}`;
  const launchRoot = join(fixture.root, "runs-flat");
  const launch = { ...fixtureFlatLaunchContext(launchRoot, "agent-journey"), cwd: fixture.root, recipeResolutionContext: fixture.context };
  const capture = captureFixtureBirths(t), entries: { birth: FixtureBirth; path: string }[] = [];
  const errors: unknown[] = [];
  const retain = (meta: { state_dir: string; pid: number }) =>
    entries.push({ path: join(meta.state_dir, "result.json"), birth: bindFixtureBirth(capture.births, meta.pid) });
  try {
    // Journey A: the maintained capability is spawned once; no persistent tool appears.
    const spawn = createSpawnToolDefinition();
    const oneOff = await spawn.execute(
      "journey-a",
      {
        as: `run:${oneOffRun}`,
        recipe: "music-player/playback",
        values: { command: "status", source: "~/Music/1MIX" },
      },
      undefined,
      undefined,
      launch,
    );
    retain(oneOff.details);
    assert.equal(oneOff.details.launch_kind, "spawn");
    assert.equal(
      oneOff.details.recipe_file,
      join(fixture.media, "recipes", "playback.json"),
    );
    assert.deepEqual(await readdir(fixture.recipeRoot), []);
    await joinFixtureRunners(entries);

    // Journeys B and C: exact valid resolution survives unrelated catalog damage,
    // registration activates the compact specialization, and the generated tool is called.
    const staleBefore = await readFile(fixture.stalePath, "utf8");
    const definitions = new Map<string, any>();
    let activeTools: string[] = [];
    const runtime = createAutoToolsRuntime({
      configPath: join(fixture.root, "tool-registry.json"),
      exec,
      getActiveTools: () => activeTools,
      getAllTools: () => [...definitions.values()],
      recipeRoot: fixture.recipeRoot,
      registerTool: (definition) => definitions.set(definition.name, definition),
      reservedToolNames: new Set(),
      setActiveTools: (names) => {
        activeTools = [...names];
      },
    });
    const registration = await executeRegisterTool(
      {
        defaults: { source: "~/Music/1MIX" },
        from: "music-player/playback",
        name: "music_player",
      },
      { recipeResolutionContext: fixture.context },
      {
        configPath: join(fixture.root, "tool-registry.json"),
        getActiveTools: () => activeTools,
        getToolNameBlocker: runtime.getToolNameBlocker,
        getTools: runtime.getTools,
        notify: () => undefined,
        recipeRoot: fixture.recipeRoot,
        registerRuntimeTool: runtime.registerRuntimeTool,
        reservedToolNames: new Set(),
        setActiveTools: (names) => {
          activeTools = [...names];
        },
      },
    );
    assert.equal(registration.details.source, "music-player/playback");
    assert.equal(registration.details.callable_now, true);
    assert.deepEqual(registration.details.next_actions?.[0], "If execution was requested, call tool music_player.");
    assert.deepEqual(
      JSON.parse(await readFile(join(fixture.recipeRoot, "music_player.json"), "utf8")),
      { defaults: { source: "~/Music/1MIX" }, template: "music-player/playback" },
    );
    const musicPlayer = definitions.get("music_player");
    assert.ok(musicPlayer);
    const invocation = await musicPlayer.execute(
      "journey-b-tool-call",
      { command: "status", run_id: toolRun },
      undefined,
      undefined,
      launch,
    );
    retain(invocation.details);
    assert.equal(invocation.details.launch_kind, "tool");

    assert.equal(runtime.getToolStatus("music_player")?.callable_now, true);
    assert.deepEqual(runtime.getToolStatus("music_player")?.next_actions, registration.details.next_actions);
    assert.equal(await readFile(fixture.stalePath, "utf8"), staleBefore);

    // Journey D: inactive ownership stops at a focused public diagnostic.
    const inactive = createRecipeResolutionContext(
      "agent-journey-inactive",
      fixture.root,
      createActiveSkillRecipeContext([]),
    );
    await assert.rejects(
      spawn.execute(
        "journey-d",
        { recipe: "music-player/playback", values: { source: "~/Music/1MIX" } },
        undefined,
        undefined,
        { ...fixtureFlatLaunchContext(launchRoot, "agent-journey-inactive", fixture.root), recipeResolutionContext: inactive },
      ),
      /Owning Skill "music-player" is not active.*Activate Skill music-player\./s,
    );
    await assert.rejects(
      executeRegisterTool(
        { from: "music-player/playback", name: "inactive_player" },
        { recipeResolutionContext: inactive },
        {
          configPath: join(fixture.root, "tool-registry.json"),
          getActiveTools: () => activeTools,
          getToolNameBlocker: runtime.getToolNameBlocker,
          getTools: runtime.getTools,
          notify: () => undefined,
          recipeRoot: fixture.recipeRoot,
          registerRuntimeTool: runtime.registerRuntimeTool,
          reservedToolNames: new Set(),
          setActiveTools: (names) => {
            activeTools = [...names];
          },
        },
      ),
      /music-player\/playback.*validation failed.*Owning Skill \\"music-player\\" is not active/s,
    );
    assert.equal(existsSync(join(fixture.recipeRoot, "inactive_playback.json")), false);
  } catch (error) { errors.push(error); }
  finally {
    let settled = false;
    try {
      assert.equal(entries.length, capture.births.length, "Unbound runner; retain fixture roots");
      await joinFixtureRunners(entries);
      settled = true;
    } catch (error) { errors.push(error); }
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (settled) try {
      for (const { birth } of entries) requireFreshFixtureAbsence(birth);
      await rm(fixture.root, { force: true, recursive: true });
    } catch (error) { errors.push(error); }
  }
  throwFixtureErrors(errors);
});

test("Recipe authoring example saves the message with evidence and refuses overwrite", { timeout: 30_000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-authoring-")));
  const actors = fileURLToPath(new URL("../skills/actors/", import.meta.url));
  const capture = captureFixtureBirths(t), entries: { birth: FixtureBirth; path: string }[] = [];
  const errors: unknown[] = [];
  try {
    const guide = await readFile(join(actors, "references", "recipes.md"), "utf8");
    const recipe = /\x60\x60\x60json\r?\n([\s\S]+?)\r?\n\x60\x60\x60/.exec(guide)?.[1];
    const invocation = /^actors_spawn recipe=(\.\/save-message\.json) values=({[^\r\n]*})\r?$/m.exec(guide);
    assert.ok(recipe && invocation, "Replay the guide's actual example, not a second definition");
    await writeFile(join(root, invocation[1]), recipe);
    const values = JSON.parse(invocation[2]);
    const owner = "authoring-journey";
    const context = { ...fixtureFlatLaunchContext(join(root, "runs"), owner, root),
      recipeResolutionContext: createRecipeResolutionContext(owner, root, createActiveSkillRecipeContext([{ name: "actors", baseDir: actors }])) };
    const spawn = createSpawnToolDefinition();
    const recipePath = invocation[1];
    async function launch(id: string, expectedCode: number, inputs = values, bound?: ReturnType<typeof createSpawnToolDefinition>) {
      const receipt = bound
        ? await bound.execute(id, inputs, undefined, undefined, context)
        : await spawn.execute(id, { recipe: recipePath, values: inputs }, undefined, undefined, context);
      assert.equal(receipt.details.launch_kind, bound ? "tool" : "spawn");
      const path = join(receipt.details.state_dir, "result.json");
      const entry = { path, birth: bindFixtureBirth(capture.births, receipt.details.pid) };
      entries.push(entry);
      await entry.birth.closed;
      assert.deepEqual(entry.birth.close, { code: expectedCode, signal: null }, "original runner close");
      requireFreshFixtureAbsence(entry.birth);
      const result = JSON.parse(await readFile(path, "utf8"));
      assert.equal(result.run_instance_id, receipt.details.run_instance_id);
      assert.equal(result.terminal_acceptance, "natural");
      assert.equal(result.code, expectedCode, "accepted Recipe outcome");
      return receipt.details.state_dir;
    }
    const target = join(root, values.report);
    const expected = "Hello from a Recipe.\nACTOR_EVIDENCE_REF: steps.json#command-001";
    // Replay the exact bytes that the named import receives, including Run evidence.
    // The isolated CLI has no Skill, package imports, registry or inherited Node loader.
    const script = join(root, "standalone.mjs");
    await writeFile(script, await readFile(join(actors, "scripts", "file-write.mjs")));
    const cli = (input: string) => spawnSync(process.execPath, [script, values.report], {
      cwd: root, input, encoding: "utf8", env: { SystemRoot: process.env.SystemRoot },
    });
    const direct = cli(expected);
    assert.equal(direct.status, 0, direct.stderr);
    const output = JSON.parse(direct.stdout);
    assert.deepEqual(output, { path: target, mode: "create", bytes: Buffer.byteLength(expected), written: true });
    const duplicate = cli("Do not overwrite.");
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /File already exists:/);
    assert.equal(await readFile(target, "utf8"), expected);
    await rm(target);
    const recipeRoot = join(root, "recipes");
    await mkdir(recipeRoot);
    const first = await launch("first", 0);
    assert.deepEqual(JSON.parse(await readFile(join(first, "stdout.txt"), "utf8")), output);
    assert.deepEqual(await readdir(recipeRoot), []);
    assert.equal(await readFile(target, "utf8"), expected);
    const failed = await launch("duplicate", 1, { ...values, text: "Do not overwrite." });
    assert.ok((await readFile(join(failed, "stderr.txt"), "utf8")).includes(duplicate.stderr.trim()));
    assert.equal(await readFile(target, "utf8"), expected);
    await rm(target);

    const definitions = new Map<string, any>();
    let active: string[] = [];
    const host = { configPath: join(root, "registry.json"), recipeRoot, reservedToolNames: new Set<string>(),
      getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; } };
    const runtime = createAutoToolsRuntime({ ...host, getAllTools: () => [...definitions.values()],
      registerTool: tool => definitions.set(tool.name, tool),
      exec: async () => { throw new Error("The bound pipeline must run asynchronously"); } });
    const registered = await executeRegisterTool({ name: "save_message", from: recipePath }, context, {
      ...host, notify() {}, getToolNameBlocker: runtime.getToolNameBlocker, getTools: runtime.getTools,
      registerRuntimeTool: runtime.registerRuntimeTool,
    });
    assert.equal(registered.details.callable_now, true);
    const tool = definitions.get("save_message");
    assert.ok(tool);
    const saved = await launch("bound", 0, values, tool);
    assert.deepEqual(JSON.parse(await readFile(join(saved, "stdout.txt"), "utf8")), output);
    const refused = await launch("refused", 1, { ...values, text: "Do not overwrite." }, tool);
    assert.ok((await readFile(join(refused, "stderr.txt"), "utf8")).includes(duplicate.stderr.trim()));
    assert.equal(await readFile(target, "utf8"), expected);
  } catch (error) { errors.push(error); }
  finally {
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (!errors.length) try {
      assert.equal(entries.length, capture.births.length);
      for (const { birth } of entries) requireFreshFixtureAbsence(birth);
      await rm(root, { force: true, recursive: true });
    } catch (error) { errors.push(error); }
    if (errors.length) t.diagnostic(`Recipe authoring fixture retained: ${root}`);
  }
  throwFixtureErrors(errors);
});

test("Capability guidance separates execution mode, Recipe location and tool registration", () => {
  const actors = readFileSync("skills/actors/SKILL.md", "utf8");
  const persistent = readFileSync("skills/actors/references/persistent-tools.md", "utf8");
  assert.match(actors, /Sync\/async is an execution contract, not a usefulness or tool-exposure rule/);
  assert.ok(actors.indexOf("## Choose the operation") < actors.indexOf("## Run workflow"));
  assert.match(actors, /actors_tool_register \{\}.*registered_tools.*not callability/);
  assert.match(actors, /Singleton service.*no completion.*readiness/);
  assert.match(actors, /installation alone is not a request to invoke it/);
  assert.match(actors, /run=tests-0.*target=run:tests-0/);
  assert.match(persistent, /Both sync and async Recipes can be tools/);
  assert.match(persistent, /async invocation returns a launch receipt and the eventual result arrives separately/);
  assert.match(persistent, /Synchronous tools execute inline; non-singleton async calls launch Run executions, while singleton attachment follows its existing compatibility contract/);
  assert.match(actors, /subagent-backed tool is a capability launcher, not a persisted live subagent/);
  assert.match(actors, /A file in its `drafts\/` folder \| A draft, not yet a tool/);
  assert.match(actors, /A valid Recipe file directly in `~\/\.pi\/agent\/recipes\/` \| A persistent tool/);
  assert.match(actors, /An inline spawn saves its template in `drafts\/` and reports `draft_recipe`/);
  assert.match(actors, /`actors_tool_register name=<tool> draft=<draft-path>`.*leaves the draft alone/s);
  assert.match(actors, /When tool exposure was requested, stop if registration persists but is not callable/);
  assert.match(persistent, /Existing explicit `actors_tool_register` works for both modes/);
  for (const guidance of [actors, persistent]) assert.doesNotMatch(guidance, /retain|expose=false|recipes\/library/i);
});

test("Music Player routes Telegram control intent to its maintained Generative App", () => {
  const music = readFileSync("skills/music-player/SKILL.md", "utf8");

  assert.match(
    music,
    /Telegram-originated turn.*prefer the maintained Telegram view.*one-shot prompt buttons/s,
  );
  assert.match(
    music,
    /`telegram_bind` is available.*operating guidance that owns Generative Apps.*capability-owned adapter/s,
  );
  assert.match(music, /do not re-author it or move playback authority into the view/);
});

test("Agent Journeys E-G route multi-actor, project, and file intent to owning Skills", () => {
  const prompt = readFileSync("lib/prompts.ts", "utf8");
  const actors = readFileSync("skills/actors/SKILL.md", "utf8");
  const swarm = readFileSync("skills/swarm/SKILL.md", "utf8");
  const project = readFileSync("skills/project-work/SKILL.md", "utf8");
  const composition = readFileSync("skills/actors/references/recipes.md", "utf8");

  assert.match(prompt, /multiple actors or subagents.*swarm Skill/s);
  assert.match(actors, /Coordinate several independent actors or subagents.*read the swarm Skill/s);
  assert.match(swarm, /Read `actors` first for generic Recipe, spawn, Run, Trace, Control, artifact, and lifecycle operation/);
  assert.match(swarm, /swarm\/lens-review/);
  assert.doesNotMatch(swarm, /room:|task tree|task-tree/i);
  assert.match(swarm, /Coordinator checkpoints are bounded decision requests, not free-form actor chat/);

  assert.match(project, /project-work\/repo-health/);
  assert.match(project, /project-work\/release-readiness.*gathers changelog, package and Skill evidence.*runs the selected validation command/s);
  assert.match(project, /scoped ship claim without that release prelude, use `swarm\/review-readiness`/);
  assert.match(swarm, /swarm\/review-readiness.*scope and ship claim are the inputs\. It has no built-in release evidence collection/s);
  assert.match(project, /Readiness only; does not publish/);

  assert.match(project, /These workflows write no files.*actors\/file-write/);
  assert.match(actors, /file-write/);
  assert.match(composition, /"save": "actors\/file-write"/);
});

test("Unified subagent tool journeys enroll, dispatch and retire stub harness profiles", { timeout: 120_000 }, async t => {
  const execFileAsync = promisify(execFile);
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-subagent-journey-")));
  const skillsRoot = fileURLToPath(new URL("../skills/", import.meta.url));
  const swarmSkill = join(skillsRoot, "swarm");
  const recipeRoot = join(root, "recipes");
  const stubs = join(root, "stubs");
  const launchRoot = join(root, "flat");
  const ownerId = "subagent-journey";
  const subagentJson = join(recipeRoot, "subagent.json");
  const piStub = join(stubs, "pi-stub.mjs");
  const agyStub = join(stubs, "agy-stub.mjs");
  const claudeStub = join(stubs, "claude-stub.mjs");
  const codexStub = join(stubs, "codex-stub.mjs");
  const workdirs = ["work-agy", "work-claude", "work-codex", "work-pi", "work-kill"];
  // Portable stub executables: plain Node .mjs invoked via process.execPath, never a POSIX-only shebang.
  const piStubBody = [
    "const fs = await import('node:fs');",
    "const owner = process.env.PI_ACTORS_DELIVERY_OWNER_ID ?? 'MISSING';",
    "fs.writeFileSync('pi-cwd-probe.txt', process.cwd() + String.fromCharCode(10));",
    "process.stdout.write('PI_STUB_OK owner=' + owner + String.fromCharCode(10) +",
    "  'cwd=' + process.cwd() + String.fromCharCode(10) +",
    "  'prompt=' + (process.argv[2] ?? '') + String.fromCharCode(10));",
  ].join("\n") + "\n";
  const agyStubBody = [
    "const fs = await import('node:fs');",
    "const args = process.argv.slice(2);",
    "if (args[0] !== '-p' || args.length < 2) {",
    "  process.stderr.write('agy: the prompt must be the -p flag value; positional prompts are rejected' + String.fromCharCode(10));",
    "  process.exit(2);",
    "}",
    "const prompt = args[1];",
    "if (prompt.startsWith('HANG:')) {",
    "  fs.writeFileSync('hang-ready.txt', process.pid + String.fromCharCode(10));",
    "  setTimeout(() => {}, 60000);",
    "} else if (prompt.startsWith('TIMEOUT:')) {",
    "  process.stdout.write(JSON.stringify({ status: 'TIMEOUT', response: 'partial', duration_seconds: 30 }));",
    "} else {",
    "  const keyUnset = Object.hasOwn(process.env, 'GEMINI_API_KEY') ? 0 : 1;",
    "  const owner = process.env.PI_ACTORS_DELIVERY_OWNER_ID ?? 'MISSING';",
    "  fs.writeFileSync('agy-cwd-probe.txt', process.cwd() + String.fromCharCode(10));",
    "  process.stdout.write(JSON.stringify({",
    "    status: 'SUCCESS',",
    "    response: 'AGY_OK keyunset=' + keyUnset + ' owner=' + owner,",
    "    usage: { total_tokens: 7 },",
    "  }));",
    "}",
  ].join("\n") + "\n";
  const claudeStubBody = [
    "let input = '';",
    "for await (const chunk of process.stdin) input += chunk;",
    "if (input.includes('FORCE_ERROR')) {",
    "  process.stdout.write(JSON.stringify({ result: 'boom', is_error: true }));",
    "} else {",
    "  process.stdout.write(JSON.stringify({ result: 'CLAUDE_OK len=' + Buffer.byteLength(input), is_error: false }));",
    "}",
  ].join("\n") + "\n";
  const codexStubBody = [
    "const fs = await import('node:fs');",
    "const args = process.argv.slice(2);",
    "const outIndex = args.indexOf('-o');",
    "if (outIndex === -1 || outIndex + 1 >= args.length) {",
    "  process.stderr.write('codex: -o <file> is required' + String.fromCharCode(10));",
    "  process.exit(2);",
    "}",
    "let input = '';",
    "for await (const chunk of process.stdin) input += chunk;",
    "process.stdout.write('[codex] starting session' + String.fromCharCode(10) + '[codex] running tools: read, grep' + String.fromCharCode(10) + '[codex] progress 50%' + String.fromCharCode(10));",
    "fs.writeFileSync(args[outIndex + 1], 'CODEX_FINAL len=' + Buffer.byteLength(input) + String.fromCharCode(10));",
    "process.stdout.write('[codex] finished' + String.fromCharCode(10));",
  ].join("\n") + "\n";
  const capture = captureFixtureBirths(t), entries: { birth: FixtureBirth; path: string }[] = [];
  const errors: unknown[] = [];
  const hadGemini = Object.hasOwn(process.env, "GEMINI_API_KEY");
  const priorGemini = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "pi-actors-stub-ambient";
  try {
    await mkdir(recipeRoot, { recursive: true });
    await mkdir(stubs, { recursive: true });
    await mkdir(launchRoot, { recursive: true });
    await Promise.all(workdirs.map(name => mkdir(join(root, name))));
    await writeFile(piStub, piStubBody);
    await writeFile(agyStub, agyStubBody);
    await writeFile(claudeStub, claudeStubBody);
    await writeFile(codexStub, codexStubBody);
    const context = createRecipeResolutionContext(ownerId, root,
      createActiveSkillRecipeContext([{ name: "swarm", baseDir: swarmSkill }]));
    const definitions = new Map<string, any>();
    let activeTools: string[] = [];
    const runtime = createAutoToolsRuntime({
      configPath: join(root, "tool-registry.json"),
      exec,
      getActiveTools: () => activeTools,
      getAllTools: () => [...definitions.values()],
      recipeRoot,
      registerTool: (definition) => definitions.set(definition.name, definition),
      reservedToolNames: new Set<string>(),
      setActiveTools: (names) => { activeTools = [...names]; },
    });
    const runtimeCtx = { hasUI: false, ui: { notify: () => undefined } };
    const registerDeps = {
      configPath: join(root, "tool-registry.json"),
      getActiveTools: () => activeTools,
      getToolNameBlocker: runtime.getToolNameBlocker,
      getTools: runtime.getTools,
      notify: () => undefined,
      recipeRoot,
      registerRuntimeTool: runtime.registerRuntimeTool,
      reservedToolNames: new Set<string>(),
      setActiveTools: (names: string[]) => { activeTools = [...names]; },
    };
    const registerCtx = { recipeResolutionContext: context };
    const launch = {
      ...fixtureFlatLaunchContext(launchRoot, ownerId, root),
      recipeResolutionContext: context,
      readDirectInventory: () => readDirectRunDisplayInventory(launchRoot, ownerId, () => true),
      readDirectSummary: (run: string) => readNamedDirectRunSummary(launchRoot, ownerId, run, () => true),
      directControlTarget: (run: string) => {
        const directory = directRunSessionPaths(launchRoot, ownerId)?.directory;
        if (!directory || typeof run !== "string" || !isDirectRunName(run)) return undefined;
        const stateDir = join(directory, run);
        try {
          return { stateDir, status: getRunStatus(stateDir) };
        } catch { return undefined; }
      },
    };

    // Journey a: the active swarm Skill auto-bootstraps the unified persistent subagent tool.
    runtime.ensureDefaultSkillTools(context);
    assert.deepEqual(JSON.parse(await readFile(subagentJson, "utf8")), { template: "swarm/subagent" });
    runtime.loadTools(runtimeCtx, context);
    let subagent = definitions.get("subagent");
    assert.ok(subagent, "Auto-bootstrap registers the seeded subagent tool");
    assert.equal(runtime.getToolStatus("subagent")?.callable_now, true);
    assert.match(String(subagent.description), /Launch an enrolled subagent/);
    assert.match(String(subagent.description), /Launch an enrolled subagent/);
    const starter = runtime.getTools().get("subagent")!;
    assert.equal(starter.defaults.profile, "pi");
    assert.equal(starter.defaults.model, "{current_model}");
    assert.equal(starter.defaults.thinking, "{current_thinking}");
    for (const [id, thinking] of [["first", "low"], ["second", "high"]]) {
      const captured = new Error("captured before launch");
      let values: any;
      await assert.rejects(subagent.execute("inherit", { prompt: "probe" }, undefined, undefined, {
        ...launch, model: { provider: "fixture", id }, getThinkingLevel: () => thinking,
        launchRun(params: any) { values = params.values; throw captured; },
      }), error => error === captured);
      assert.equal(values.profile, "pi");
      assert.equal(values.current_model, "fixture/" + id);
      assert.equal(values.current_thinking, thinking);
    }
    const seededBytes = await readFile(subagentJson, "utf8");
    runtime.loadTools(runtimeCtx, context);
    assert.equal(await readFile(subagentJson, "utf8"), seededBytes, "A reload persists the seeded Recipe unchanged");
    assert.equal(runtime.getToolStatus("subagent")?.callable_now, true);

    // The agy stub interface itself: a positional prompt is rejected with exit 2.
    await assert.rejects(execFileAsync(process.execPath, [agyStub, "positional-prompt"]),
      (error: unknown) => (error as { code?: unknown }).code === 2, "agy stub must reject positional prompts");

    // Journey b: enroll the multi-profile configurator through actors_tool_register update=true.
    const node = JSON.stringify(process.execPath);
    const piBranch = {
      label: "pi",
      when: "profile == pi",
      cwd: "{cwd}",
      failure: "root",
      template: `${node} ${JSON.stringify(piStub)} {prompt}`,
      profile: {
        kind: "builtin" as const,
        harness: "pi",
        binary: "pi",
        capabilities: ["research", "review"],
        auth_mode: "native" as const,
      },
    };
    const updated = await executeRegisterTool({
      name: "subagent",
      update: true,
      description: "Unified subagent configurator with enrolled stub harness profiles agy-neon-high, claude-ro and codex-high plus the default pi profile.",
      async: true,
      args: "profile:enum(pi,agy-neon-high,claude-ro,codex-high)=pi,prompt:string,cwd:path=.",
      template: [
        piBranch,
        {
          label: "agy-neon-high",
          when: "profile == agy-neon-high",
          cwd: "{cwd}",
          failure: "root",
          timeout: 60000,
          env: {
            NO_COLOR: "1",
            GEMINI_API_KEY: null,
            GOOGLE_API_KEY: null,
            ANTHROPIC_API_KEY: null,
            OPENAI_API_KEY: null,
          },
          template: `${node} ${JSON.stringify(agyStub)} -p {prompt} --model gemini-4-neon-high --effort high --sandbox --disable-slash-commands --output-format json`,
          result_extract: {
            from: "stdout",
            format: "json",
            text_path: "response",
            status_path: "status",
            ok_values: ["SUCCESS"],
          },
          profile: {
            kind: "external_harness" as const,
            harness: "antigravity",
            binary: "agy",
            model: "gemini-4-neon-high",
            reasoning: "high",
            capabilities: ["research"],
            isolation: "sandbox",
            auth_mode: "native" as const,
          },
        },
        {
          label: "claude-ro",
          when: "profile == claude-ro",
          cwd: "{cwd}",
          failure: "root",
          timeout: 60000,
          stdin: "{prompt}",
          env: { ANTHROPIC_API_KEY: null },
          template: `${node} ${JSON.stringify(claudeStub)} -p --model opus --permission-mode read-only --no-session-persistence --output-format json`,
          result_extract: {
            from: "stdout",
            format: "json",
            text_path: "result",
            error_path: "is_error",
          },
          profile: {
            kind: "external_harness" as const,
            harness: "claude",
            binary: "claude",
            model: "opus",
            capabilities: ["review"],
            auth_mode: "native" as const,
          },
        },
        {
          label: "codex-high",
          when: "profile == codex-high",
          cwd: "{cwd}",
          failure: "root",
          timeout: 60000,
          stdin: "{prompt}",
          env: { OPENAI_API_KEY: null },
          template: `${node} ${JSON.stringify(codexStub)} exec - --model gpt-5 -c model_reasoning_effort=high -o {state_dir}/final.md`,
          result_extract: {
            from: "file",
            path: "{state_dir}/final.md",
            format: "text",
          },
          profile: {
            kind: "external_harness" as const,
            harness: "codex",
            binary: "codex",
            model: "gpt-5",
            reasoning: "high",
            auth_mode: "native" as const,
          },
        },
      ],
    }, registerCtx, registerDeps);
    assert.equal(updated.details.callable_now, true);
    assert.deepEqual(updated.details.args, ["profile", "prompt", "cwd"]);
    assert.deepEqual(updated.details.defaults, { profile: "pi", cwd: "." });
    assert.deepEqual(updated.details.required_args, ["prompt"]);
    assert.equal(updated.details.async, true);
    subagent = definitions.get("subagent");
    assert.ok(subagent);
    assert.match(String(subagent.description), /enrolled stub harness profiles/);
    for (const key of ["model", "thinking", "tools"]) {
      assert.equal(Object.hasOwn(subagent.parameters.properties, key), false);
      await assert.rejects(subagent.execute("override", { prompt: "probe", [key]: "other" }, undefined, undefined,
        { ...launch, launchRun() { throw new Error("unexpected launch"); } }), /Unexpected tool input/);
    }
    const enrolledRecipe = JSON.parse(await readFile(subagentJson, "utf8"));
    assert.deepEqual(enrolledRecipe.args, ["profile:enum(pi,agy-neon-high,claude-ro,codex-high)", "prompt", "cwd:path"]);
    assert.deepEqual(enrolledRecipe.defaults, { profile: "pi", cwd: "." });
    assert.equal(enrolledRecipe.async, true);

    // Journey c: dispatch every profile through the live subagent tool.
    const launchSubagent = async (id: string, params: Record<string, unknown>) => {
      const receipt = await subagent!.execute(id, params, undefined, undefined, launch);
      const birth = bindFixtureBirth(capture.births, receipt.details.pid);
      entries.push({ birth, path: join(receipt.details.state_dir, "result.json") });
      assert.equal(receipt.details.launch_kind, "tool");
      assert.equal(receipt.details.tool, "subagent");
      return { birth, details: receipt.details as Record<string, any> };
    };
    const settleSubagent = async (launched: { birth: FixtureBirth; details: Record<string, any> }) => {
      await launched.birth.closed;
      requireFreshFixtureAbsence(launched.birth);
      return JSON.parse(await readFile(join(launched.details.state_dir, "result.json"), "utf8")) as Record<string, any>;
    };
    const readSteps = async (stateDir: string) =>
      JSON.parse(await readFile(join(stateDir, "steps.json"), "utf8")) as Record<string, any>;

    const agyOk = await launchSubagent("stub-agy-ok", {
      profile: "agy-neon-high", prompt: "Summarize the stub harness contract.", cwd: "work-agy", run_id: "stub-agy-ok",
    });
    const agyOkResult = await settleSubagent(agyOk);
    assert.deepEqual(agyOk.birth.close, { code: 0, signal: null });
    assert.equal(agyOkResult.run_instance_id, agyOk.details.run_instance_id);
    assert.equal(agyOkResult.terminal_acceptance, "natural");
    assert.equal(agyOkResult.code, 0);
    assert.equal(agyOkResult.output.text_basis, "actor_response");
    assert.equal(agyOkResult.output.upstream_truncated, false);
    assert.equal(await readFile(join(agyOk.details.state_dir, "stdout.txt"), "utf8"), `AGY_OK keyunset=1 owner=${ownerId}`);
    assert.match(await readFile(join(agyOk.details.state_dir, "step-1.stdout.txt"), "utf8"), /"status":"SUCCESS"/);
    assert.equal(existsSync(join(root, "work-agy", "agy-cwd-probe.txt")), true);
    assert.equal(existsSync(join(root, "agy-cwd-probe.txt")), false, "The agy profile ran in its requested workdir");
    const agyOkSteps = await readSteps(agyOk.details.state_dir);
    assert.equal(agyOkSteps.status, "done");
    assert.equal(agyOkSteps.commands[0].attempts.at(-1).stdout.path, "step-1.stdout.txt");
    assert.deepEqual(agyOk.details.model_policy, {
      model: { source: "explicit", value: "gemini-4-neon-high" },
      thinking: { source: "explicit", value: "high" },
    });
    assert.deepEqual(agyOkSteps.model_policy, agyOk.details.model_policy);
    assert.equal(agyOkSteps.profile?.harness, "antigravity");
    assert.equal(agyOkSteps.profile?.model, "gemini-4-neon-high");
    assert.equal(agyOkSteps.profile?.reasoning, "high");

    // An exit-0 TIMEOUT envelope fails the Run closed while the raw JSON stays inspectable.
    const agyTimeout = await launchSubagent("stub-agy-timeout", {
      profile: "agy-neon-high", prompt: "TIMEOUT: forced envelope check", cwd: "work-agy", run_id: "stub-agy-timeout",
    });
    const agyTimeoutResult = await settleSubagent(agyTimeout);
    assert.deepEqual(agyTimeout.birth.close, { code: 1, signal: null });
    assert.equal(agyTimeoutResult.terminal_acceptance, "natural");
    assert.equal(agyTimeoutResult.code, 1);
    assert.equal(agyTimeoutResult.failure_reason, "result_extract_status");
    assert.match(await readFile(join(agyTimeout.details.state_dir, "step-1.stdout.txt"), "utf8"), /"status":"TIMEOUT"/);
    assert.match(await readFile(join(agyTimeout.details.state_dir, "stderr.txt"), "utf8"), /result_extract failed: status "TIMEOUT"/);
    const agyTimeoutSteps = await readSteps(agyTimeout.details.state_dir);
    assert.equal(agyTimeoutSteps.status, "failed");
    assert.equal(agyTimeoutSteps.failure_reason, "result_extract_status");

    // A >128 KiB prompt travels over stdin and only the extracted result is published.
    const claudePrompt = "CLAUDE_PROMPT:" + "x".repeat(150_000);
    assert.ok(Buffer.byteLength(claudePrompt) > 128 * 1024);
    const claudeOk = await launchSubagent("stub-claude-ok", {
      profile: "claude-ro", prompt: claudePrompt, cwd: "work-claude", run_id: "stub-claude-ok",
    });
    const claudeOkResult = await settleSubagent(claudeOk);
    assert.deepEqual(claudeOk.birth.close, { code: 0, signal: null });
    assert.equal(claudeOkResult.code, 0);
    assert.equal(claudeOkResult.output.text_basis, "actor_response");
    assert.equal(await readFile(join(claudeOk.details.state_dir, "stdout.txt"), "utf8"),
      `CLAUDE_OK len=${Buffer.byteLength(claudePrompt)}`);
    assert.deepEqual(claudeOk.details.model_policy, {
      model: { source: "explicit", value: "opus" },
      thinking: { source: "unused" },
    });

    const claudeError = await launchSubagent("stub-claude-error", {
      profile: "claude-ro", prompt: "FORCE_ERROR claude envelope check", cwd: "work-claude", run_id: "stub-claude-error",
    });
    const claudeErrorResult = await settleSubagent(claudeError);
    assert.deepEqual(claudeError.birth.close, { code: 1, signal: null });
    assert.equal(claudeErrorResult.code, 1);
    assert.equal(claudeErrorResult.failure_reason, "result_extract_error");
    assert.match(await readFile(join(claudeError.details.state_dir, "step-1.stdout.txt"), "utf8"), /"result":"boom","is_error":true/);
    assert.match(await readFile(join(claudeError.details.state_dir, "stderr.txt"), "utf8"), /error_path "is_error" reported true/);

    // The codex profile answers through -o {state_dir}/final.md while noisy logs stay in the step capture.
    const codexPrompt = "Write the final answer file.";
    const codexOk = await launchSubagent("stub-codex-ok", {
      profile: "codex-high", prompt: codexPrompt, cwd: "work-codex", run_id: "stub-codex-ok",
    });
    const codexOkResult = await settleSubagent(codexOk);
    assert.deepEqual(codexOk.birth.close, { code: 0, signal: null });
    assert.equal(codexOkResult.code, 0);
    assert.equal(codexOkResult.output.text_basis, "actor_response");
    const codexFinal = `CODEX_FINAL len=${Buffer.byteLength(codexPrompt)}\n`;
    assert.equal(await readFile(join(codexOk.details.state_dir, "stdout.txt"), "utf8"), codexFinal);
    assert.equal(await readFile(join(codexOk.details.state_dir, "final.md"), "utf8"), codexFinal);
    const codexNoise = await readFile(join(codexOk.details.state_dir, "step-1.stdout.txt"), "utf8");
    assert.match(codexNoise, /\[codex\] progress 50%/);
    assert.doesNotMatch(codexNoise, /CODEX_FINAL/);
    assert.deepEqual(codexOk.details.model_policy, {
      model: { source: "explicit", value: "gpt-5" },
      thinking: { source: "explicit", value: "high" },
    });

    // The default pi profile keeps the plain stdout capture and the delivery owner env intact.
    const piOk = await launchSubagent("stub-pi-ok", {
      profile: "pi", prompt: "Standard pi subagent check.", cwd: "work-pi", run_id: "stub-pi-ok",
    });
    const piOkResult = await settleSubagent(piOk);
    assert.deepEqual(piOk.birth.close, { code: 0, signal: null });
    assert.equal(piOkResult.code, 0);
    // Branch-array Recipes never select a primary command, so the moved capture is the actor response.
    assert.equal(piOkResult.output.text_basis, "actor_response");
    assert.equal(piOkResult.output.upstream_truncated, false);
    const piStdout = await readFile(join(piOk.details.state_dir, "stdout.txt"), "utf8");
    assert.ok(piStdout.includes(`PI_STUB_OK owner=${ownerId}`), "PI_ACTORS_DELIVERY_OWNER_ID stayed intact for the child");
    assert.ok(piStdout.includes("prompt=Standard pi subagent check."));
    assert.equal(existsSync(join(root, "work-pi", "pi-cwd-probe.txt")), true);
    const piOkSteps = await readSteps(piOk.details.state_dir);
    assert.equal(piOkSteps.commands[0].attempts.at(-1).stdout.path, "stdout.txt");

    // Journey d: actors_inspect summarizes settled Runs and a live Run can be stopped through Control.
    const inspect = createInspectToolDefinition();
    const okView = await inspect.execute("inspect-ok", { run: "stub-agy-ok" }, undefined, undefined, launch);
    assert.equal(okView.details.status, "done");
    assert.equal(okView.details.exit_code, 0);
    assert.equal(okView.details.profile?.harness, "antigravity");
    assert.equal(okView.details.profile?.model, "gemini-4-neon-high");
    assert.equal(okView.details.profile?.reasoning, "high");
    assert.equal(okView.details.profile?.isolation, "sandbox");
    assert.equal(okView.details.files.stdout?.path, join(agyOk.details.state_dir, "stdout.txt"));
    assert.equal(okView.details.files.result?.path, join(agyOk.details.state_dir, "result.json"));
    assert.equal(okView.details.files.steps?.path, join(agyOk.details.state_dir, "steps.json"));
    const failedView = await inspect.execute("inspect-failed", { run: "stub-agy-timeout" }, undefined, undefined, launch);
    assert.equal(failedView.details.status, "failed");
    assert.equal(failedView.details.exit_code, 1);
    const list = await inspect.execute("inspect-list", {}, undefined, undefined, launch);
    const rows = list.details.runs as Array<Record<string, unknown>>;
    assert.ok(rows.some(row => row.run === "stub-agy-ok" && row.status === "done"));
    assert.ok(rows.some(row => row.run === "stub-agy-timeout" && row.status === "failed"));
    assert.ok(rows.some(row => row.run === "stub-claude-ok" && row.status === "done"));

    const hang = await launchSubagent("stub-kill", {
      profile: "agy-neon-high", prompt: "HANG: wait for the coordinator kill", cwd: "work-kill", run_id: "stub-kill-hang",
    });
    const marker = join(root, "work-kill", "hang-ready.txt");
    for (let attempt = 0; attempt < 400 && !existsSync(marker); attempt++)
      await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(existsSync(marker), "The hang stub never reported readiness");
    const live = await inspect.execute("inspect-live", { run: "stub-kill-hang" }, undefined, undefined, launch);
    assert.equal(live.details.status, "running");
    assert.deepEqual(live.details.actions, ["kill"]);
    const control = createControlToolDefinition();
    const kill = await control.execute("kill-hang", { target: "run:stub-kill-hang", action: "kill" }, undefined, undefined, launch);
    assert.match(kill.content[0].text, /kill attempted/);
    assert.equal(kill.details.result.stopped, true);
    assert.equal(kill.details.result.killed, true);
    await hang.birth.closed;
    requireFreshFixtureAbsence(hang.birth);
    assert.equal(existsSync(join(hang.details.state_dir, "result.json")), false, "A killed Run never publishes a result");
    const killedList = await inspect.execute("inspect-killed-list", {}, undefined, undefined, launch);
    const killedRow = (killedList.details.runs as Array<Record<string, unknown>>).find(row => row.run === "stub-kill-hang");
    assert.ok(killedRow);
    assert.equal(killedRow!.status, "killed");

    // Journey e: disable keeps the persisted Recipe, refuses spawn, stops re-seeding; re-enable restores callability.
    const disabled = await executeRegisterTool({ name: "subagent", update: true, disabled: true }, registerCtx, registerDeps);
    assert.equal(disabled.details.disabled, true);
    assert.equal(disabled.details.callable_now, false);
    const disabledRecipe = JSON.parse(await readFile(subagentJson, "utf8"));
    assert.equal(disabledRecipe.disabled, true);
    assert.deepEqual(disabledRecipe.args, enrolledRecipe.args);
    runtime.ensureDefaultSkillTools(context);
    assert.equal(JSON.parse(await readFile(subagentJson, "utf8")).disabled, true, "Bootstrap never re-seeds over a disabled Recipe");
    assert.equal(runtime.getToolStatus("subagent"), undefined);
    const spawn = createSpawnToolDefinition();
    await assert.rejects(
      spawn.execute("disabled-spawn", { recipe: subagentJson, values: { prompt: "refused" } }, undefined, undefined, launch),
      /Template recipe is disabled/u,
    );
    const reenabled = await executeRegisterTool({ name: "subagent", update: true, disabled: false }, registerCtx, registerDeps);
    assert.equal(reenabled.details.callable_now, true);
    assert.equal(JSON.parse(await readFile(subagentJson, "utf8")).disabled, undefined);
    assert.equal(runtime.getToolStatus("subagent")?.callable_now, true);

    // Profile removal through update=true leaves a callable pi-only configurator.
    const removal = await executeRegisterTool({
      name: "subagent",
      update: true,
      description: "Unified subagent configurator reduced to the default pi profile after external profile removal.",
      async: true,
      args: "profile:enum(pi)=pi,prompt:string,cwd:path=.",
      template: [piBranch],
    }, registerCtx, registerDeps);
    assert.equal(removal.details.callable_now, true);
    const removedRecipe = JSON.parse(await readFile(subagentJson, "utf8"));
    assert.deepEqual(removedRecipe.args, ["profile:enum(pi)", "prompt", "cwd:path"]);
    assert.deepEqual(removedRecipe.defaults, { profile: "pi", cwd: "." });
    assert.equal(removedRecipe.disabled, undefined);
    subagent = definitions.get("subagent");
    assert.ok(subagent);
    assert.match(String(subagent.description), /reduced to the default pi profile/);
  } catch (error) {
    errors.push(error);
  } finally {
    if (hadGemini) process.env.GEMINI_API_KEY = priorGemini;
    else delete process.env.GEMINI_API_KEY;
    // A closed runner's PID may be occupied again during the remaining journeys.
    // Wait concurrently on disposable observations; never signal or trust historical absence.
    const settlementModule = "./fixtures/sdk-runner-settlement.mjs";
    const settled = await Promise.allSettled(entries.map(async ({ birth }) => {
      await birth.closed;
      const { settleCapturedRunner } = await import(settlementModule);
      await settleCapturedRunner({ pid: birth.pid }, () => {});
    }));
    for (const result of settled) if (result.status === "rejected") errors.push(result.reason);
    try { capture.restore(); } catch (error) { errors.push(error); }
    if (!errors.length) {
      try {
        assert.equal(entries.length, capture.births.length, "Unbound runner births; retaining fixture root");
        for (const { birth } of entries) requireFreshFixtureAbsence(birth);
        await rm(root, { force: true, recursive: true });
      } catch (error) { errors.push(error); }
    }
    if (errors.length) t.diagnostic(`Subagent journey fixture retained: ${root}`);
  }
  throwFixtureErrors(errors);
});

test("actors_tool_register persists imports-based subagent composition and routes swarm/subagent-review through user/subagent with fail-closed tools guard", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-actors-dsl-journey-")));
  const recipeRoot = join(root, "recipes");
  const launchRoot = join(root, "runs");
  const binDir = join(root, "bin");
  const packageSkills = fileURLToPath(new URL("../skills/", import.meta.url));
  const capture = captureFixtureBirths(t);
  const entries: Array<{ birth: FixtureBirth; path: string }> = [];
  const errors: unknown[] = [];
  const priorPath = process.env.PATH;
  try {
    await mkdir(recipeRoot, { recursive: true });
    await mkdir(binDir, { recursive: true });
    const acpScript = join(binDir, "fake-acp.mjs");
    await writeFile(acpScript, `
import { createInterface } from "node:readline";
const send = data => console.log(JSON.stringify({jsonrpc:"2.0", ...data}));
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  if (method === "initialize") send({id,result:{protocolVersion:1}});
  else if (method === "session/new") send({id,result:{sessionId:"review"}});
  else if (method === "session/prompt" && params.sessionId === "review" && params.prompt[0].text.includes("Review lib/registry.ts")) {
    for (const text of ["ACTOR_REVIEW_RESULT", "\\nπ"]) send({method:"session/update",params:{sessionId:"review",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
    const prompt = params.prompt[0].text;
    if (prompt.includes("early-case")) { process.stdin.destroy(); break; }
    if (prompt.includes("malformed-case")) console.log("{broken");
    else if (prompt.includes("overflow-case")) process.stdout.write("x".repeat(4194305));
    else if (prompt.includes("permission-case")) send({id:99,method:"session/request_permission",params:{sessionId:"review"}});
    else send({id:prompt.includes("wrong-id-case") ? 42 : id,result:{stopReason:prompt.includes("cancel-case") ? "cancelled" : "end_turn"}});
  } else if (id === 99 && JSON.parse(line).result?.outcome?.outcome === "cancelled") {
    globalThis.denied = true;
  } else if (method === "session/cancel" && params.sessionId === "review" && globalThis.denied) {
    (await import("node:fs")).writeFileSync(process.argv[2], "denied then cancelled");
  } else throw Error("unexpected request");
}`);
    const fakePiScript = join(binDir, "fake-pi.mjs");
    await writeFile(
      fakePiScript,
      [
        'import { readFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        'const modelIdx = args.indexOf("--model");',
        'const thinkingIdx = args.indexOf("--thinking");',
        'const toolsIdx = args.indexOf("--tools");',
        'const model = modelIdx >= 0 ? args[modelIdx + 1] : "";',
        'const thinking = thinkingIdx >= 0 ? args[thinkingIdx + 1] : "";',
        'const tools = toolsIdx >= 0 ? args[toolsIdx + 1] : "";',
        'const promptArg = args.at(-1) || "";',
        'const prompt = promptArg.startsWith("@") ? readFileSync(promptArg.slice(1), "utf8") : promptArg;',
        'process.stdout.write(`ACTOR_REVIEW_RESULT\\nmodel=${model} thinking=${thinking} tools=${tools}\\n${prompt.slice(0, 60)}\\n`);',
      ].join("\n"),
      "utf8",
    );
    if (process.platform !== "win32") {
      const fakePi = join(binDir, "pi");
      await writeFile(
        fakePi,
        `#!/bin/sh\nexec "${process.execPath}" "${fakePiScript}" "$@"\n`,
        "utf8",
      );
      await chmod(fakePi, 0o755);
      process.env.PATH = `${binDir}:${priorPath ?? ""}`;
    }

    const activeSkills = createActiveSkillRecipeContext([
      { name: "actors", baseDir: join(packageSkills, "actors") },
      { name: "swarm", baseDir: join(packageSkills, "swarm") },
    ]);
    const context = createRecipeResolutionContext(
      "dsl-journey-session",
      root,
      activeSkills,
    );
    const definitions = new Map<string, any>();
    let activeTools = ["actors_tool_register", "actors_spawn"];
    const runtime = createAutoToolsRuntime({
      configPath: join(root, "tool-registry.json"),
      exec,
      getActiveTools: () => activeTools,
      getAllTools: () => [...definitions.keys()].map((name) => ({ name })),
      recipeRoot,
      registerTool: (definition) => {
        definitions.set(definition.name, definition);
      },
      reservedToolNames: new Set(["actors_tool_register", "actors_spawn", "actors_inspect", "actors_control_apply"]),
      setActiveTools: (names) => {
        activeTools = [...names];
      },
    });
    const registerDeps = {
      configPath: join(root, "tool-registry.json"),
      getActiveTools: () => activeTools,
      getToolNameBlocker: runtime.getToolNameBlocker,
      getTools: runtime.getTools,
      notify: () => undefined,
      recipeRoot,
      registerRuntimeTool: runtime.registerRuntimeTool,
      reservedToolNames: new Set(["actors_tool_register", "actors_spawn", "actors_inspect", "actors_control_apply"]),
      setActiveTools: (names: string[]) => {
        activeTools = [...names];
      },
    };
    const registerCtx = { recipeResolutionContext: context };
    const ownerId = "dsl-journey-session";
    const baseLaunch = fixtureFlatLaunchContext(launchRoot, ownerId, root);
    const launch = {
      ...baseLaunch,
      recipeResolutionContext: context,
      launchRun: (params: any, cwd: string, options: any) =>
        baseLaunch.launchRun(params, cwd, { ...options, recipeRoot }),
    };

    await assert.rejects(
      () =>
        executeRegisterTool(
          {
            name: "bad_combo",
            from: "swarm/subagent",
            imports: { pi: "swarm/harness-pi" },
          },
          registerCtx,
          registerDeps,
        ),
      /cannot be combined with imports/,
    );

    const node = JSON.stringify(process.execPath);
    const registered = await executeRegisterTool(
      {
        name: "subagent",
        async: true,
        description: "Thin DSL subagent configurator over swarm/harness-pi and swarm/harness-agy.",
        imports: {
          pi: "swarm/harness-pi",
          ext: "swarm/harness-agy",
          acp: "swarm/harness-acp",
        },
        args: "profile:enum(worker-a,worker-node,ext-no-tools,local-acp)=worker-a,prompt:string,cwd:path=.,tools:string=",
        template: [
          {
            label: "worker-a",
            when: "profile == worker-a",
            failure: "branch",
            name: "pi",
            values: {
              model: "vendor-a/pinned-model",
              thinking: "high",
              prompt: "{prompt}",
              cwd: "{cwd}",
              tools: "{tools}",
            },
          },
          {
            label: "worker-node",
            when: "profile == worker-node",
            cwd: "{cwd}",
            failure: "branch",
            timeout: 60000,
            template: `${node} ${JSON.stringify(fakePiScript)} --model vendor-a/pinned-model --thinking high {tools?--tools:} {tools} {prompt}`,
            profile: {
              kind: "builtin" as const,
              harness: "pi",
              binary: "node",
              model: "vendor-a/pinned-model",
              reasoning: "high",
              auth_mode: "native" as const,
              supports_tools_allowlist: true,
            },
          },
          {
            label: "local-acp", when: "profile == local-acp", name: "acp",
            values: { binary: process.execPath, argv: JSON.stringify([acpScript, join(binDir, "permission receipt")]), prompt: "{prompt}", cwd: "{cwd}", tools: "{tools}" },
          },
          {
            label: "ext-no-tools",
            when: "profile == ext-no-tools",
            failure: "branch",
            name: "ext",
            values: {
              model_id: "ext-model-high",
              prompt: "{prompt}",
              cwd: "{cwd}",
            },
          },
        ],
      },
      registerCtx,
      registerDeps,
    );
    assert.equal(registered.details.callable_now, true);
    assert.deepEqual(registered.details.args, ["profile", "prompt", "cwd", "tools"]);
    assert.deepEqual(registered.details.required_args, ["prompt"]);
    const saved = JSON.parse(await readFile(join(recipeRoot, "subagent.json"), "utf8"));
    assert.deepEqual(saved.imports, {
      acp: "swarm/harness-acp",
      pi: "swarm/harness-pi",
      ext: "swarm/harness-agy",
    });

    assert.equal(definitions.get("subagent")?.description, saved.description);
    const guidance = "Delegate a review. worker-a: scoped tools; local-acp: external review without tool restrictions.";
    const metaUpdated = await executeRegisterTool(
      {
        name: "subagent",
        update: true,
        description: guidance,
      },
      registerCtx,
      registerDeps,
    );
    assert.equal(metaUpdated.details.callable_now, true);
    const afterMeta = JSON.parse(await readFile(join(recipeRoot, "subagent.json"), "utf8"));
    assert.deepEqual(afterMeta.imports, {
      acp: "swarm/harness-acp",
      pi: "swarm/harness-pi",
      ext: "swarm/harness-agy",
    });

    const subagentTool = definitions.get("subagent");
    assert.ok(subagentTool);
    assert.equal(afterMeta.description, guidance);
    assert.equal(subagentTool.description, guidance);
    assert.equal(subagentTool.promptSnippet, undefined);
    const publicSchema = JSON.stringify(subagentTool.parameters);
    assert.doesNotMatch(publicSchema, /fake-acp|permission receipt|vendor-a\/pinned-model|harness-acp/);
    assert.ok(publicSchema.includes("local-acp"));
    await assert.rejects(
      () =>
        subagentTool.execute(
          "fail-tools",
          { profile: "ext-no-tools", prompt: "Inspect", tools: "read,grep" },
          undefined,
          undefined,
          launch,
        ),
      /does not support a tools allowlist/,
    );

    const spawnTool = createSpawnToolDefinition();
    // On POSIX, exercise the Level-1 swarm/harness-pi branch (worker-a) via the fake `pi` binary;
    // on Windows (where shell:false cannot execute .cmd shims), exercise the portable Level-0 node branch (worker-node) in the same user/subagent configurator.
    const spawnReceipt = await spawnTool.execute(
      "dsl-swarm-review",
      {
        recipe: "swarm/subagent-review",
        as: "run:dsl-swarm-review",
        values: {
          ...(process.platform === "win32" ? { profile: "worker-node" } : {}),
          scope: "lib/registry.ts",
          lens: "correctness",
          model: "outer/should-not-override",
          thinking: "low",
          tools: "read",
          current_model: "coord/model",
          current_thinking: "medium",
        },
      },
      undefined,
      undefined,
      launch,
    );
    const spawnDetails = spawnReceipt.details as Record<string, any>;
    const birth = bindFixtureBirth(capture.births, spawnDetails.pid);
    entries.push({ birth, path: join(spawnDetails.state_dir, "result.json") });
    await birth.closed;
    requireFreshFixtureAbsence(birth);
    const result = JSON.parse(await readFile(join(spawnDetails.state_dir, "result.json"), "utf8"));
    const stdout = await readFile(join(spawnDetails.state_dir, "stdout.txt"), "utf8");
    assert.equal(result.code, 0, stdout);
    assert.match(stdout, /ACTOR_REVIEW_RESULT/);
    assert.match(stdout, /model=vendor-a\/pinned-model thinking=high tools=read/);
    assert.equal(spawnDetails.model_policy?.model.source, "explicit");
    assert.equal(spawnDetails.model_policy?.model.value, "vendor-a/pinned-model");
    for (const mode of ["ok", "cancel", "wrong-id", "permission", "early", "malformed", "overflow"]) {
      const acp = (await spawnTool.execute("dsl-acp", {
        recipe: "swarm/subagent-review", as: "run:dsl-acp-" + mode,
        values: { profile: "local-acp", scope: "lib/registry.ts", lens: mode + "-case" },
      }, undefined, undefined, launch)).details as Record<string, any>;
      const peer = bindFixtureBirth(capture.births, acp.pid);
      entries.push({ birth: peer, path: join(acp.state_dir, "result.json") });
      await peer.closed;
      requireFreshFixtureAbsence(peer);
      const outcome = JSON.parse(await readFile(join(acp.state_dir, "result.json"), "utf8"));
      const output = join(acp.state_dir, "stdout.txt");
      if (mode === "ok") {
        assert.equal(outcome.code, 0);
        assert.equal(await readFile(output, "utf8"), "ACTOR_REVIEW_RESULT\nπ");
      } else {
        assert.notEqual(outcome.code, 0, mode);
        await assert.rejects(readFile(output), { code: "ENOENT" });
      }
    }
    assert.equal(await readFile(join(binDir, "permission receipt"), "utf8"), "denied then cancelled");

    await executeRegisterTool(
      { name: "subagent", update: true, disabled: true },
      registerCtx,
      registerDeps,
    );
    await assert.rejects(
      () =>
        spawnTool.execute(
          "dsl-disabled-fail",
          {
            recipe: "swarm/subagent-review",
            as: "run:dsl-disabled-fail",
            values: { scope: "lib/registry.ts" },
          },
          undefined,
          undefined,
          launch,
        ),
      /Imported or delegated Recipe is disabled/,
    );
  } catch (error) {
    errors.push(error);
  } finally {
    process.env.PATH = priorPath;
    const settleErrors: unknown[] = [];
    await Promise.allSettled(
      entries.map(async ({ birth }) => {
        await birth.closed;
        try {
          requireFreshFixtureAbsence(birth);
        } catch (error) {
          settleErrors.push(error);
        }
      }),
    );
    try {
      capture.restore();
    } catch (error) {
      errors.push(error);
    }
    if (!errors.length && !settleErrors.length) {
      try {
        assert.equal(entries.length, capture.births.length, "Unbound runner births");
        await rm(root, { force: true, recursive: true });
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length || settleErrors.length) t.diagnostic(`DSL journey fixture retained: ${root}`);
    errors.push(...settleErrors);
  }
  throwFixtureErrors(errors);
});
