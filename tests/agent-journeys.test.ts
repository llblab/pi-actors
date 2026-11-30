import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import type { CommandTemplateExecResult } from "../lib/command-templates.ts";
import {
  createRecipeResolutionContext,
} from "../lib/recipes-context.ts";
import {
  createActiveSkillRecipeContext,
} from "../lib/recipes-references.ts";
import { executeRegisterTool } from "../lib/registry.ts";
import { createAutoToolsRuntime } from "../lib/runtime.ts";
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
    assert.deepEqual(registration.details.next_actions?.[0], "call tool music_player");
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

test("Recipe authoring example saves the message with evidence and refuses overwrite", { timeout: 10_000 }, async t => {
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
    async function launch(id: string, expectedCode: number, inputs = values) {
      const receipt = await spawn.execute(id, { recipe: recipePath, values: inputs }, undefined, undefined, context);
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
    await launch("first", 0);
    const target = join(root, values.report);
    const expected = "Hello from a Recipe.\nACTOR_EVIDENCE_REF: steps.json#command-001";
    assert.equal(await readFile(target, "utf8"), expected);
    const failed = await launch("duplicate", 1, { ...values, text: "Do not overwrite." });
    assert.match(await readFile(join(failed, "stderr.txt"), "utf8"), /File already exists:/);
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
